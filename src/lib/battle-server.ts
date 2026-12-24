// Server-only battle rules shared by functions/live.ts (start, rematch, close) and
// functions/wallet.ts (a gift scoring a side). A battle is one row of livePkBattles: either two
// rooms linked side by side (mode "pk") or the host against a guest on their own stage
// (mode "duet"). Rounds run on the clock alone; there's no cron, so a round whose time is up is
// settled by whichever request touches the battle first (finishRoundIfDue), and the conditional
// update makes sure only one of them settles it and pushes the result.
import { and, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { giftEvents, liveRooms, livePkBattles, users } from "@/db/schema";
import { pushLiveData } from "@/lib/livekit-server";

export const ROUND_SECONDS = 180;
// How long a finished round stays on screen (result, MVP, rematch button) before the two sides
// unlink on their own if nobody taps rematch or close.
export const RESULT_HOLD_MS = 2 * 60 * 1000;
// An invite nobody answered stops blocking both rooms after this long.
export const INVITE_TIMEOUT_MS = 60 * 1000;

export type Battle = typeof livePkBattles.$inferSelect;
export type Side = "A" | "B";

export function winnerSide(b: Pick<Battle, "scoreA" | "scoreB">): Side | null {
  if (b.scoreA === b.scoreB) return null;
  return b.scoreA > b.scoreB ? "A" : "B";
}

async function roomNamesOf(b: Pick<Battle, "roomAId" | "roomBId">): Promise<string[]> {
  const ids = b.roomAId === b.roomBId ? [b.roomAId] : [b.roomAId, b.roomBId];
  const rows = await db
    .select({ name: liveRooms.livekitRoomName })
    .from(liveRooms)
    .where(inArray(liveRooms.id, ids));
  return rows.map((r) => r.name);
}

export async function pushToBattle(
  b: Pick<Battle, "roomAId" | "roomBId">,
  payload: Record<string, unknown>,
) {
  const names = await roomNamesOf(b);
  await Promise.all(names.map((n) => pushLiveData(n, payload)));
}

// Settles a round whose clock ran out. Returns the row as it stands afterwards.
export async function finishRoundIfDue(b: Battle): Promise<Battle> {
  if (b.status !== "active" || !b.endsAt || b.endsAt.getTime() > Date.now()) return b;
  return settleRound(b);
}

// Ends the running round now with its current scores (clock out, or a host closing early).
async function settleRound(b: Battle): Promise<Battle> {
  const [fresh] = await db.select().from(livePkBattles).where(eq(livePkBattles.id, b.id));
  if (!fresh || fresh.status !== "active") return fresh ?? b;
  const win = winnerSide(fresh);
  const [settled] = await db
    .update(livePkBattles)
    .set({
      status: "ended",
      endedAt: new Date(),
      winnerRoomId: win === "A" ? fresh.roomAId : win === "B" ? fresh.roomBId : null,
      ...(win === "A" ? { winsA: sql`${livePkBattles.winsA} + 1` } : {}),
      ...(win === "B" ? { winsB: sql`${livePkBattles.winsB} + 1` } : {}),
    })
    .where(and(eq(livePkBattles.id, fresh.id), eq(livePkBattles.status, "active")))
    .returning();
  if (!settled) {
    const [now] = await db.select().from(livePkBattles).where(eq(livePkBattles.id, b.id));
    return now ?? fresh;
  }
  await pushToBattle(settled, {
    kind: "pk_ended",
    battleId: settled.id,
    round: settled.round,
    scoreA: settled.scoreA,
    scoreB: settled.scoreB,
    winner: win,
  });
  return settled;
}

// Unlinks the two sides for good. A round still running is settled first with the scores it has.
export async function closeBattle(b: Battle): Promise<void> {
  let current = b;
  if (current.status === "active") current = await settleRound(current);
  const next = current.status === "pending" ? "declined" : "closed";
  const [done] = await db
    .update(livePkBattles)
    .set({ status: next, endedAt: current.endedAt ?? new Date() })
    .where(
      and(
        eq(livePkBattles.id, current.id),
        inArray(livePkBattles.status, ["pending", "active", "ended"]),
      ),
    )
    .returning();
  if (done) {
    await pushToBattle(done, {
      kind: next === "declined" ? "pk_declined" : "pk_closed",
      battleId: done.id,
    });
  }
}

// The battle a room is part of right now, if any — pending, a round running, or a finished round
// still on screen. Stale invites and results left on screen too long are closed on the way.
export async function currentBattleFor(roomId: string): Promise<Battle | null> {
  const [b] = await db
    .select()
    .from(livePkBattles)
    .where(
      and(
        or(eq(livePkBattles.roomAId, roomId), eq(livePkBattles.roomBId, roomId)),
        inArray(livePkBattles.status, ["pending", "active", "ended"]),
      ),
    )
    .orderBy(desc(livePkBattles.createdAt))
    .limit(1);
  if (!b) return null;
  const now = Date.now();
  if (b.status === "pending" && now - b.createdAt.getTime() > INVITE_TIMEOUT_MS) {
    await closeBattle(b);
    return null;
  }
  const settled = await finishRoundIfDue(b);
  if (
    settled.status === "ended" &&
    settled.endedAt &&
    now - settled.endedAt.getTime() > RESULT_HOLD_MS
  ) {
    await closeBattle(settled);
    return null;
  }
  return settled.status === "pending" || settled.status === "active" || settled.status === "ended"
    ? settled
    : null;
}

// Which side a gift or a heart tap counts for: by room in a pk (whoever you're watching), by
// recipient in a duet (both singers share one stage).
export function sideFor(b: Battle, roomId: string, toUserId?: string | null): Side | null {
  if (b.mode === "duet") {
    if (toUserId && toUserId === b.userBId) return "B";
    if (!toUserId || toUserId === b.userAId) return "A";
    return null;
  }
  if (roomId === b.roomAId) return "A";
  if (roomId === b.roomBId) return "B";
  return null;
}

// Adds points to a side only while its round is actually running (status active, clock not out),
// so a gift that lands a second after the bell can't flip a settled result.
export async function addPoints(
  battleId: string,
  side: Side,
  points: number,
  tx: Pick<typeof db, "update"> = db,
): Promise<Pick<Battle, "scoreA" | "scoreB" | "round"> | null> {
  const [row] = await tx
    .update(livePkBattles)
    .set(
      side === "A"
        ? { scoreA: sql`${livePkBattles.scoreA} + ${points}` }
        : { scoreB: sql`${livePkBattles.scoreB} + ${points}` },
    )
    .where(
      and(
        eq(livePkBattles.id, battleId),
        eq(livePkBattles.status, "active"),
        gt(livePkBattles.endsAt, sql`now()`),
      ),
    )
    .returning({
      scoreA: livePkBattles.scoreA,
      scoreB: livePkBattles.scoreB,
      round: livePkBattles.round,
    });
  return row ?? null;
}

export type Supporter = { userId: string; name: string; avatarUrl: string; coins: number };

// Top gifters of each side in the current round — the avatars under each half and the round MVP.
export async function topSupporters(b: Battle): Promise<{ A: Supporter[]; B: Supporter[] }> {
  if (!b.startedAt) return { A: [], B: [] };
  const roomIds = b.roomAId === b.roomBId ? [b.roomAId] : [b.roomAId, b.roomBId];
  const until = b.endsAt ?? new Date();
  const rows = await db
    .select({
      userId: giftEvents.fromUserId,
      roomId: giftEvents.roomId,
      toUserId: giftEvents.toUserId,
      coins: sql<number>`sum(${giftEvents.coins})::int`,
      name: users.name,
      avatarUrl: users.avatarUrl,
    })
    .from(giftEvents)
    .innerJoin(users, eq(users.id, giftEvents.fromUserId))
    .where(
      and(
        inArray(giftEvents.roomId, roomIds),
        sql`${giftEvents.createdAt} >= ${b.startedAt}`,
        sql`${giftEvents.createdAt} <= ${until}`,
      ),
    )
    .groupBy(
      giftEvents.fromUserId,
      giftEvents.roomId,
      giftEvents.toUserId,
      users.name,
      users.avatarUrl,
    );

  const bySide: Record<Side, Map<string, Supporter>> = { A: new Map(), B: new Map() };
  for (const r of rows) {
    const side = sideFor(b, r.roomId ?? "", r.toUserId);
    if (!side) continue;
    const prev = bySide[side].get(r.userId);
    bySide[side].set(r.userId, {
      userId: r.userId,
      name: r.name,
      avatarUrl: r.avatarUrl,
      coins: (prev?.coins ?? 0) + Number(r.coins),
    });
  }
  const top = (m: Map<string, Supporter>) =>
    [...m.values()].sort((x, y) => y.coins - x.coins).slice(0, 3);
  return { A: top(bySide.A), B: top(bySide.B) };
}

// Pushes are cheap for one gift but a room full of people tapping hearts would mean one LiveKit
// API call per tapper per second; these keep score/heart pushes to about one a second per battle
// or room. Per server instance — a few extra pushes across instances are harmless.
const lastPush = new Map<string, number>();
export function pushAllowed(key: string, everyMs: number): boolean {
  const now = Date.now();
  const last = lastPush.get(key) ?? 0;
  if (now - last < everyMs) return false;
  lastPush.set(key, now);
  if (lastPush.size > 5000) lastPush.clear();
  return true;
}
