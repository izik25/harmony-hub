import { randomUUID } from "node:crypto";
import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { liveRooms, liveRoomGuests, livePkBattles, users } from "@/db/schema";
import { requireUserId, getSessionUser } from "./auth";
import { insertNotification } from "./notifications";
import {
  isLiveKitConfigured,
  getLiveKitRoomService,
  createLiveKitToken,
  pushLiveData,
} from "@/lib/livekit-server";
import {
  ROUND_SECONDS,
  type Battle,
  addPoints,
  closeBattle,
  currentBattleFor,
  pushAllowed,
  pushToBattle,
  sideFor,
  topSupporters,
} from "@/lib/battle-server";

// Max simultaneous on-stage guests (host doesn't count against this) — a real limit rather than
// an unbounded roster, matching what a phone screen can actually lay tiles out for.
const MAX_LIVE_GUESTS = 4;

type UserBrief = { id: string; name: string; handle: string; avatarUrl: string };

async function getUserBrief(userId: string): Promise<UserBrief | null> {
  const [row] = await db
    .select({ id: users.id, name: users.name, handle: users.handle, avatarUrl: users.avatarUrl })
    .from(users)
    .where(eq(users.id, userId));
  return row ?? null;
}

// The livekitRoomName of whatever room this user is currently live in themselves (as host or an
// already-seated guest), if any — used to deliver a real-time popup (invite, PK challenge, ...)
// into the room they're actually connected to right now, since pushing into a *different* room
// they haven't joined would just be a no-op. Returns null if they're not currently live anywhere,
// which is the common case and not an error — callers fall back to the DB notification alone.
async function findLiveRoomFor(userId: string): Promise<string | null> {
  const [asHost] = await db
    .select({ livekitRoomName: liveRooms.livekitRoomName })
    .from(liveRooms)
    .where(and(eq(liveRooms.hostId, userId), eq(liveRooms.status, "live")));
  if (asHost) return asHost.livekitRoomName;

  const [asGuest] = await db
    .select({ livekitRoomName: liveRooms.livekitRoomName })
    .from(liveRoomGuests)
    .innerJoin(liveRooms, eq(liveRooms.id, liveRoomGuests.roomId))
    .where(
      and(
        eq(liveRoomGuests.userId, userId),
        eq(liveRoomGuests.status, "live"),
        eq(liveRooms.status, "live"),
      ),
    );
  return asGuest?.livekitRoomName ?? null;
}

export const isLiveConfigured = createServerFn({ method: "GET" }).handler(async () => {
  return isLiveKitConfigured();
});

export const listLiveRooms = createServerFn({ method: "GET" }).handler(async () => {
  return db
    .select({
      id: liveRooms.id,
      title: liveRooms.title,
      type: liveRooms.type,
      createdAt: liveRooms.createdAt,
      host: { id: users.id, name: users.name, handle: users.handle, avatarUrl: users.avatarUrl },
    })
    .from(liveRooms)
    .innerJoin(users, eq(users.id, liveRooms.hostId))
    .where(eq(liveRooms.status, "live"))
    .orderBy(desc(liveRooms.createdAt));
});

export const startRoom = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { title: string; type: string })
  .handler(async ({ data }) => {
    if (!isLiveKitConfigured()) throw new Error("liveNotConfigured");
    const userId = await requireUserId();
    const me = await getSessionUser();
    const livekitRoomName = `sona-${randomUUID()}`;

    await getLiveKitRoomService().createRoom({
      name: livekitRoomName,
      emptyTimeout: 300,
      maxParticipants: 200,
    });
    const [room] = await db
      .insert(liveRooms)
      .values({
        hostId: userId,
        title: data.title || "Live session",
        type: data.type,
        livekitRoomName,
      })
      .returning();

    const token = await createLiveKitToken(userId, me!.name, livekitRoomName, true);
    const host = await getUserBrief(userId);
    return { room, token, livekitUrl: process.env.LIVEKIT_URL, role: "host" as const, host };
  });

// Challenge a specific user to a live duet battle: starts a "battle" room the challenger
// immediately hosts (same as startRoom), seats the invited user as the room's first guest (see
// liveRoomGuests), and notifies them so they can jump straight into the room as a co-publisher —
// see joinRoom's role resolution below.
export const challengeToDuet = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { opponentId: string; title?: string })
  .handler(async ({ data }) => {
    if (!isLiveKitConfigured()) throw new Error("liveNotConfigured");
    const userId = await requireUserId();
    if (userId === data.opponentId) throw new Error("cantChallengeSelf");
    const me = await getSessionUser();
    const opponent = await getUserBrief(data.opponentId);
    if (!opponent) throw new Error("userNotFound");

    const livekitRoomName = `sona-${randomUUID()}`;
    await getLiveKitRoomService().createRoom({
      name: livekitRoomName,
      emptyTimeout: 300,
      maxParticipants: 200,
    });
    const [room] = await db
      .insert(liveRooms)
      .values({
        hostId: userId,
        title: data.title || `${me!.name} vs ${opponent.name}`,
        type: "battle",
        livekitRoomName,
      })
      .returning();
    await db.insert(liveRoomGuests).values({ roomId: room.id, userId: data.opponentId });

    const token = await createLiveKitToken(userId, me!.name, livekitRoomName, true);
    await insertNotification({
      userId: data.opponentId,
      actorId: userId,
      type: "duet_challenge",
      extra: { roomId: room.id },
    });
    const host = await getUserBrief(userId);
    return {
      room,
      token,
      livekitUrl: process.env.LIVEKIT_URL,
      role: "host" as const,
      opponent,
      host,
    };
  });

// Host invites someone else to join the broadcast on stage — either at room creation time
// (challengeToDuet above, seating its one opponent the same way) or any time mid-stream, up to
// MAX_LIVE_GUESTS at once. Always sends a durable DB notification; if the invitee happens to be
// live themselves right now (hosting or guesting somewhere else), also pushes a real-time popup
// into *their* current room over LiveKit's data channel — sending it into the inviting room would
// be a no-op, since the invitee isn't connected there yet.
export const inviteGuest = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { roomId: string; userId: string })
  .handler(async ({ data }) => {
    if (!isLiveKitConfigured()) throw new Error("liveNotConfigured");
    const hostUserId = await requireUserId();
    const me = await getSessionUser();
    if (hostUserId === data.userId) throw new Error("cantInviteSelf");
    const [room] = await db
      .select()
      .from(liveRooms)
      .where(and(eq(liveRooms.id, data.roomId), eq(liveRooms.status, "live")));
    if (!room) throw new Error("roomEnded");
    if (room.hostId !== hostUserId) throw new Error("hostOnly");

    const invitee = await getUserBrief(data.userId);
    if (!invitee) throw new Error("userNotFound");

    const activeGuests = await db
      .select()
      .from(liveRoomGuests)
      .where(
        and(
          eq(liveRoomGuests.roomId, room.id),
          inArray(liveRoomGuests.status, ["invited", "live"]),
        ),
      );
    if (activeGuests.some((g) => g.userId === data.userId)) throw new Error("alreadyInvited");
    if (activeGuests.length >= MAX_LIVE_GUESTS) throw new Error("guestSlotsFull");

    await db.insert(liveRoomGuests).values({ roomId: room.id, userId: data.userId });
    await insertNotification({
      userId: data.userId,
      actorId: hostUserId,
      type: "live_guest_invite",
      extra: { roomId: room.id },
    });
    const inviteeCurrentRoom = await findLiveRoomFor(data.userId);
    if (inviteeCurrentRoom) {
      await pushLiveData(
        inviteeCurrentRoom,
        { kind: "guest_invite", roomId: room.id, from: me!.name },
        [data.userId],
      );
    }
    return { ok: true, invitee };
  });

// Host removes a guest from the stage — flips their roster row and actually disconnects them from
// LiveKit immediately (marking the DB row alone would leave them visibly on camera until they
// happened to reconnect/refresh).
export const removeGuest = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { roomId: string; userId: string })
  .handler(async ({ data }) => {
    const hostUserId = await requireUserId();
    const [room] = await db.select().from(liveRooms).where(eq(liveRooms.id, data.roomId));
    if (!room) throw new Error("roomNotFound");
    if (room.hostId !== hostUserId) throw new Error("hostOnly");

    await db
      .update(liveRoomGuests)
      .set({ status: "removed", removedAt: new Date() })
      .where(and(eq(liveRoomGuests.roomId, room.id), eq(liveRoomGuests.userId, data.userId)));
    const battle = await currentBattleFor(room.id);
    if (battle?.mode === "duet" && battle.userBId === data.userId) await closeBattle(battle);
    if (isLiveKitConfigured()) {
      await getLiveKitRoomService()
        .removeParticipant(room.livekitRoomName, data.userId)
        .catch(() => {});
    }
    return { ok: true };
  });

// The room's current on-stage roster (host is returned separately by joinRoom/session state —
// this is guests only), for the room page's tile strip and the host's "who's already up here"
// check before opening the invite picker.
export const listLiveRoomGuests = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { roomId: string })
  .handler(async ({ data }) => {
    const rows = await db
      .select({
        id: liveRoomGuests.id,
        userId: liveRoomGuests.userId,
        status: liveRoomGuests.status,
        user: { id: users.id, name: users.name, handle: users.handle, avatarUrl: users.avatarUrl },
      })
      .from(liveRoomGuests)
      .innerJoin(users, eq(users.id, liveRoomGuests.userId))
      .where(
        and(
          eq(liveRoomGuests.roomId, data.roomId),
          inArray(liveRoomGuests.status, ["invited", "live"]),
        ),
      );
    return rows;
  });

export const joinRoom = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { roomId: string })
  .handler(async ({ data }) => {
    if (!isLiveKitConfigured()) throw new Error("liveNotConfigured");
    const userId = await requireUserId();
    const me = await getSessionUser();
    const [room] = await db
      .select()
      .from(liveRooms)
      .where(and(eq(liveRooms.id, data.roomId), eq(liveRooms.status, "live")));
    if (!room) throw new Error("roomEnded");

    let role: "host" | "guest" | "viewer" = "viewer";
    if (room.hostId === userId) {
      role = "host";
    } else {
      const [guestRow] = await db
        .select()
        .from(liveRoomGuests)
        .where(and(eq(liveRoomGuests.roomId, room.id), eq(liveRoomGuests.userId, userId)));
      if (guestRow && guestRow.status !== "removed") {
        role = "guest";
        if (guestRow.status === "invited") {
          await db
            .update(liveRoomGuests)
            .set({ status: "live", joinedAt: new Date() })
            .where(eq(liveRoomGuests.id, guestRow.id));
        }
      }
    }

    const token = await createLiveKitToken(
      userId,
      me!.name,
      room.livekitRoomName,
      role !== "viewer",
    );
    const host = await getUserBrief(room.hostId);
    const guests = await db
      .select({
        userId: liveRoomGuests.userId,
        user: { id: users.id, name: users.name, handle: users.handle, avatarUrl: users.avatarUrl },
      })
      .from(liveRoomGuests)
      .innerJoin(users, eq(users.id, liveRoomGuests.userId))
      .where(and(eq(liveRoomGuests.roomId, room.id), eq(liveRoomGuests.status, "live")));
    return {
      room,
      token,
      livekitUrl: process.env.LIVEKIT_URL,
      role,
      host,
      guests: guests.map((g) => g.user),
    };
  });

export const endRoom = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { roomId: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const [room] = await db
      .select()
      .from(liveRooms)
      .where(and(eq(liveRooms.id, data.roomId), eq(liveRooms.hostId, userId)));
    if (!room) throw new Error("roomNotFound");

    await db
      .update(liveRooms)
      .set({ status: "ended", endedAt: new Date() })
      .where(eq(liveRooms.id, room.id));
    await resolveActiveBattleFor(room.id);
    if (isLiveKitConfigured()) {
      await getLiveKitRoomService()
        .deleteRoom(room.livekitRoomName)
        .catch(() => {});
    }
    return { ok: true };
  });

// --- Battles: TikTok-style live battles, scored by gifts (their coins) and heart taps (a point
// each). Two shapes share one row type (livePkBattles) and one set of rules (lib/battle-server.ts):
//   pk   — two independently-hosted live rooms linked side by side (invite → accept);
//   duet — the host against a guest already on their own stage, both in one room.
// Rounds run ROUND_SECONDS; after each one the result stays up and either singer can start the
// next round (rematch) — wins carry over, scores reset — or close the battle.

async function resolveActiveBattleFor(roomId: string) {
  const battle = await currentBattleFor(roomId);
  if (battle) await closeBattle(battle);
}

async function battleById(battleId: string) {
  const [battle] = await db.select().from(livePkBattles).where(eq(livePkBattles.id, battleId));
  return battle ?? null;
}

// Host of `roomId` challenges another currently-live room to a PK battle. Guards: both rooms live,
// neither already mid-battle, can't challenge your own room.
export const invitePkBattle = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { roomId: string; targetRoomId: string })
  .handler(async ({ data }) => {
    const hostUserId = await requireUserId();
    const me = await getSessionUser();
    if (data.roomId === data.targetRoomId) throw new Error("cantBattleSelf");
    const [roomA] = await db
      .select()
      .from(liveRooms)
      .where(and(eq(liveRooms.id, data.roomId), eq(liveRooms.status, "live")));
    if (!roomA) throw new Error("roomEnded");
    if (roomA.hostId !== hostUserId) throw new Error("hostOnly");
    const [roomB] = await db
      .select()
      .from(liveRooms)
      .where(and(eq(liveRooms.id, data.targetRoomId), eq(liveRooms.status, "live")));
    if (!roomB) throw new Error("roomEnded");

    if ((await currentBattleFor(roomA.id)) || (await currentBattleFor(roomB.id))) {
      throw new Error("alreadyInBattle");
    }

    const [battle] = await db
      .insert(livePkBattles)
      .values({
        mode: "pk",
        roomAId: roomA.id,
        roomBId: roomB.id,
        userAId: roomA.hostId,
        userBId: roomB.hostId,
        durationSeconds: ROUND_SECONDS,
      })
      .returning();

    await insertNotification({
      userId: roomB.hostId,
      actorId: hostUserId,
      type: "pk_challenge",
      extra: { battleId: battle.id, roomId: roomB.id },
    });
    await pushLiveData(
      roomB.livekitRoomName,
      { kind: "pk_challenge", battleId: battle.id, roomId: roomA.id, from: me!.name },
      [roomB.hostId],
    );
    return { battle };
  });

// Host starts a battle against a guest who's already on their stage — the "challenge to duet"
// room (ProfileView's ⚔️) or anyone invited up mid-stream. The guest already chose to come on
// stage, so the round starts right away instead of waiting for a second accept.
export const startDuetBattle = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { roomId: string; guestUserId: string })
  .handler(async ({ data }) => {
    const hostUserId = await requireUserId();
    const [room] = await db
      .select()
      .from(liveRooms)
      .where(and(eq(liveRooms.id, data.roomId), eq(liveRooms.status, "live")));
    if (!room) throw new Error("roomEnded");
    if (room.hostId !== hostUserId) throw new Error("hostOnly");
    const [guest] = await db
      .select()
      .from(liveRoomGuests)
      .where(
        and(
          eq(liveRoomGuests.roomId, room.id),
          eq(liveRoomGuests.userId, data.guestUserId),
          eq(liveRoomGuests.status, "live"),
        ),
      );
    if (!guest) throw new Error("guestNotOnStage");
    if (await currentBattleFor(room.id)) throw new Error("alreadyInBattle");

    const startedAt = new Date();
    const endsAt = new Date(startedAt.getTime() + ROUND_SECONDS * 1000);
    const [battle] = await db
      .insert(livePkBattles)
      .values({
        mode: "duet",
        roomAId: room.id,
        roomBId: room.id,
        userAId: room.hostId,
        userBId: data.guestUserId,
        status: "active",
        durationSeconds: ROUND_SECONDS,
        startedAt,
        endsAt,
      })
      .returning();
    await pushToBattle(battle, {
      kind: "pk_started",
      battleId: battle.id,
      round: 1,
      endsAt: endsAt.toISOString(),
    });
    return { battle };
  });

// Target host accepts or declines. Accepting starts the clock and tells both rooms' viewers to
// switch into split-screen at the same moment.
export const respondToPkBattle = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { battleId: string; accept: boolean })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const battle = await battleById(data.battleId);
    if (!battle || battle.status !== "pending") throw new Error("battleNotFound");
    const [roomB] = await db.select().from(liveRooms).where(eq(liveRooms.id, battle.roomBId));
    if (!roomB || roomB.hostId !== userId) throw new Error("hostOnly");
    const [roomA] = await db
      .select()
      .from(liveRooms)
      .where(and(eq(liveRooms.id, battle.roomAId), eq(liveRooms.status, "live")));
    if (!roomA) {
      await closeBattle(battle);
      throw new Error("roomEnded");
    }

    if (!data.accept) {
      await closeBattle(battle);
      return { ok: true, accepted: false };
    }

    const startedAt = new Date();
    const endsAt = new Date(startedAt.getTime() + battle.durationSeconds * 1000);
    const [updated] = await db
      .update(livePkBattles)
      .set({ status: "active", startedAt, endsAt })
      .where(and(eq(livePkBattles.id, battle.id), eq(livePkBattles.status, "pending")))
      .returning();
    if (!updated) throw new Error("battleNotFound");
    await pushToBattle(updated, {
      kind: "pk_started",
      battleId: updated.id,
      round: updated.round,
      endsAt: endsAt.toISOString(),
    });
    return { ok: true, accepted: true, battle: updated };
  });

async function assertSinger(battle: Battle, userId: string) {
  if (battle.userAId === userId || battle.userBId === userId) return;
  const [roomA] = await db.select().from(liveRooms).where(eq(liveRooms.id, battle.roomAId));
  const [roomB] = await db.select().from(liveRooms).where(eq(liveRooms.id, battle.roomBId));
  if (roomA?.hostId !== userId && roomB?.hostId !== userId) throw new Error("hostOnly");
}

// Next round after a finished one: scores back to zero, wins kept, clock restarted.
export const rematchPkBattle = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { battleId: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const battle = await battleById(data.battleId);
    if (!battle || battle.status !== "ended") throw new Error("battleNotFound");
    await assertSinger(battle, userId);

    const startedAt = new Date();
    const endsAt = new Date(startedAt.getTime() + battle.durationSeconds * 1000);
    const [updated] = await db
      .update(livePkBattles)
      .set({
        status: "active",
        round: battle.round + 1,
        scoreA: 0,
        scoreB: 0,
        startedAt,
        endsAt,
        endedAt: null,
        winnerRoomId: null,
      })
      .where(and(eq(livePkBattles.id, battle.id), eq(livePkBattles.status, "ended")))
      .returning();
    if (!updated) throw new Error("battleNotFound");
    await pushToBattle(updated, {
      kind: "pk_started",
      battleId: updated.id,
      round: updated.round,
      endsAt: endsAt.toISOString(),
    });
    return { ok: true, battle: updated };
  });

// Either singer closes the battle (a running round is settled with its current scores first), or
// the inviting host withdraws an invite nobody answered yet.
export const endPkBattle = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { battleId: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const battle = await battleById(data.battleId);
    if (!battle || !["pending", "active", "ended"].includes(battle.status)) {
      throw new Error("battleNotFound");
    }
    await assertSinger(battle, userId);
    await closeBattle(battle);
    return { ok: true };
  });

// The caller's room's current battle (if any) with everything the stage draws: both singers, the
// round's top supporters per side, the server clock (so a phone whose clock is off still counts
// down right) and, for a pk, a subscribe-only token for the *other* room — the room page opens a
// second, read-only LiveKit connection to show and play the opposing host alongside its own.
export const getPkBattle = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { roomId: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const me = await getSessionUser();
    const battle = await currentBattleFor(data.roomId);
    if (!battle) return null;

    const [userA, userB] = await Promise.all([
      battle.userAId ? getUserBrief(battle.userAId) : null,
      battle.userBId ? getUserBrief(battle.userBId) : null,
    ]);
    const supporters = battle.status === "pending" ? { A: [], B: [] } : await topSupporters(battle);

    let otherRoom: { id: string; livekitRoomName: string; host: UserBrief | null } | null = null;
    let viewToken: string | null = null;
    if (battle.mode === "pk") {
      const otherRoomId = battle.roomAId === data.roomId ? battle.roomBId : battle.roomAId;
      const [row] = await db.select().from(liveRooms).where(eq(liveRooms.id, otherRoomId));
      if (row) {
        otherRoom = {
          id: row.id,
          livekitRoomName: row.livekitRoomName,
          host: await getUserBrief(row.hostId),
        };
        if (isLiveKitConfigured() && battle.status !== "pending") {
          viewToken = await createLiveKitToken(userId, me!.name, row.livekitRoomName, false);
        }
      }
    }

    return {
      battle,
      mode: battle.mode as "pk" | "duet",
      mySide:
        battle.mode === "pk" && battle.roomBId === data.roomId ? ("B" as const) : ("A" as const),
      sides: { A: userA, B: userB },
      supporters,
      otherRoom,
      livekitUrl: process.env.LIVEKIT_URL,
      viewToken,
      serverNow: Date.now(),
    };
  });

// A viewer's heart taps, sent in batches about once a second. Each tap is one point for the side
// being tapped while a round is running; outside a battle they're just hearts the room sees.
const lastTapAt = new Map<string, number>();
const MAX_TAPS_PER_BATCH = 20;

export const sendTaps = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { roomId: string; count: number; toUserId?: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const count = Math.min(MAX_TAPS_PER_BATCH, Math.max(0, Math.floor(Number(data.count) || 0)));
    if (!count) return { ok: true };
    // Soft flood guard: batches closer together than the client ever sends them are dropped.
    const now = Date.now();
    if (now - (lastTapAt.get(userId) ?? 0) < 700) return { ok: true };
    lastTapAt.set(userId, now);
    if (lastTapAt.size > 20000) lastTapAt.clear();

    const [room] = await db
      .select()
      .from(liveRooms)
      .where(and(eq(liveRooms.id, data.roomId), eq(liveRooms.status, "live")));
    if (!room) return { ok: true };

    const battle = await currentBattleFor(room.id);
    const side =
      battle && battle.status === "active" ? sideFor(battle, room.id, data.toUserId) : null;
    if (battle && side && battle.userAId !== userId && battle.userBId !== userId) {
      const scores = await addPoints(battle.id, side, count);
      if (scores && pushAllowed(`score:${battle.id}`, 1000)) {
        await pushToBattle(battle, { kind: "pk_score", battleId: battle.id, ...scores });
      }
    }
    if (pushAllowed(`hearts:${room.id}`, 1000)) {
      await pushLiveData(room.livekitRoomName, { kind: "hearts", count, side });
    }
    return { ok: true };
  });
