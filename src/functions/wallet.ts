import { createServerFn } from "@tanstack/react-start";
import { desc, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { users, walletTransactions, giftsCatalog, giftEvents, posts, liveRooms } from "@/db/schema";
import { requireUserId } from "./auth";
import { insertNotification } from "./notifications";
import { recordPostSignal } from "./recommendations";
import { SIGNAL } from "@/lib/feed-ranking";
import { pushLiveData } from "@/lib/livekit-server";
import { addPoints, currentBattleFor, pushToBattle, sideFor } from "@/lib/battle-server";

export const COIN_PACKAGES = [
  { id: "p1", coins: 1000 },
  { id: "p2", coins: 5000 },
  { id: "p3", coins: 12000 },
] as const;

export const PRO_PRICE_COINS = 4000;

export const listGiftCatalog = createServerFn({ method: "GET" }).handler(async () => {
  return db.select().from(giftsCatalog);
});

export const getWallet = createServerFn({ method: "GET" }).handler(async () => {
  const userId = await requireUserId();
  const [user] = await db
    .select({ coinsBalance: users.coinsBalance })
    .from(users)
    .where(eq(users.id, userId));
  const history = await db
    .select()
    .from(walletTransactions)
    .where(eq(walletTransactions.userId, userId))
    .orderBy(desc(walletTransactions.createdAt))
    .limit(50);
  return { balance: user?.coinsBalance ?? 0, history };
});

export const buyCoins = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { packageId: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const pkg = COIN_PACKAGES.find((p) => p.id === data.packageId);
    if (!pkg) throw new Error("unknownPackage");

    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ coinsBalance: sql`${users.coinsBalance} + ${pkg.coins}` })
        .where(eq(users.id, userId));
      await tx
        .insert(walletTransactions)
        .values({ userId, kind: "topup", coins: pkg.coins, description: "" });
    });
    return { ok: true };
  });

export const purchasePro = createServerFn({ method: "POST" }).handler(async () => {
  const userId = await requireUserId();
  const [user] = await db
    .select({ coinsBalance: users.coinsBalance, isPro: users.isPro })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) throw new Error("unauthorized");
  if (user.isPro) throw new Error("alreadyPro");
  if (user.coinsBalance < PRO_PRICE_COINS) throw new Error("notEnoughCoins");

  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ coinsBalance: sql`${users.coinsBalance} - ${PRO_PRICE_COINS}`, isPro: true })
      .where(eq(users.id, userId));
    await tx.insert(walletTransactions).values({
      userId,
      kind: "pro_purchase",
      coins: -PRO_PRICE_COINS,
      description: "",
    });
  });
  return { ok: true };
});

export const withdraw = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { amount: number })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const amount = Math.floor(data.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("invalidAmount");

    const [user] = await db
      .select({ coinsBalance: users.coinsBalance })
      .from(users)
      .where(eq(users.id, userId));
    if (!user || user.coinsBalance < amount) throw new Error("insufficientBalance");

    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ coinsBalance: sql`${users.coinsBalance} - ${amount}` })
        .where(eq(users.id, userId));
      await tx.insert(walletTransactions).values({
        userId,
        kind: "withdraw",
        coins: -amount,
        description: "",
      });
    });
    return { ok: true };
  });

// "Buy for yourself" for a filter gift (party hat, sunglasses, ...) — a flat self-deduction like
// purchasePro above, not a sendGift transfer: there's no recipient, so cantGiftSelf doesn't apply
// here the way it does to sendGift. Only usable on catalog rows that actually have a filterKind;
// plain coin-value gifts (rose, mic, ...) have no visual effect to trigger for yourself.
export const buyFilterForSelf = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { giftId: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const [gift] = await db.select().from(giftsCatalog).where(eq(giftsCatalog.id, data.giftId));
    if (!gift) throw new Error("unknownGift");
    if (!gift.filterKind) throw new Error("unknownGift");

    const [user] = await db
      .select({ coinsBalance: users.coinsBalance })
      .from(users)
      .where(eq(users.id, userId));
    if (!user || user.coinsBalance < gift.coins) throw new Error("notEnoughCoins");

    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ coinsBalance: sql`${users.coinsBalance} - ${gift.coins}` })
        .where(eq(users.id, userId));
      await tx.insert(walletTransactions).values({
        userId,
        kind: "filter_purchase",
        coins: -gift.coins,
        description: gift.key,
      });
    });
    return { ok: true, filterKind: gift.filterKind };
  });

export const sendGift = createServerFn({ method: "POST" })
  .validator(
    (input: unknown) =>
      input as { toUserId: string; giftId: string; postId?: string; roomId?: string },
  )
  .handler(async ({ data }) => {
    const fromUserId = await requireUserId();
    if (fromUserId === data.toUserId) throw new Error("cantGiftSelf");

    const [gift] = await db.select().from(giftsCatalog).where(eq(giftsCatalog.id, data.giftId));
    if (!gift) throw new Error("unknownGift");

    const [sender] = await db
      .select({ coinsBalance: users.coinsBalance })
      .from(users)
      .where(eq(users.id, fromUserId));
    if (!sender || sender.coinsBalance < gift.coins) throw new Error("notEnoughCoins");

    // A gift sent while watching a live room can also be scoring a battle that room is in — the
    // side is resolved up front (a read) so the points go in the same transaction as the gift.
    const [room] = data.roomId
      ? await db.select().from(liveRooms).where(eq(liveRooms.id, data.roomId))
      : [];
    const battle = room ? await currentBattleFor(room.id) : null;
    const side =
      room && battle?.status === "active" ? sideFor(battle, room.id, data.toUserId) : null;
    const pk = battle && side ? { battle, side } : null;

    const scores = await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ coinsBalance: sql`${users.coinsBalance} - ${gift.coins}` })
        .where(eq(users.id, fromUserId));
      await tx
        .update(users)
        .set({ coinsBalance: sql`${users.coinsBalance} + ${gift.coins}` })
        .where(eq(users.id, data.toUserId));
      await tx.insert(walletTransactions).values({
        userId: fromUserId,
        kind: "gift_sent",
        coins: -gift.coins,
        description: gift.key,
      });
      await tx.insert(walletTransactions).values({
        userId: data.toUserId,
        kind: "gift_received",
        coins: gift.coins,
        description: gift.key,
      });
      await tx.insert(giftEvents).values({
        fromUserId,
        toUserId: data.toUserId,
        postId: data.postId,
        roomId: data.roomId,
        giftId: gift.id,
        coins: gift.coins,
      });
      if (data.postId) {
        await tx
          .update(posts)
          .set({ giftsCount: sql`${posts.giftsCount} + 1` })
          .where(eq(posts.id, data.postId));
      }
      return pk ? addPoints(pk.battle.id, pk.side, gift.coins, tx) : null;
    });
    await insertNotification({
      userId: data.toUserId,
      actorId: fromUserId,
      type: "gift",
      postId: data.postId,
      extra: { giftKey: gift.key, giftEmoji: gift.emoji, coins: gift.coins },
    });
    if (data.postId) await recordPostSignal(fromUserId, data.postId, SIGNAL.gift);

    // Everyone watching sees the gift land (and, in a battle, both rooms see it and the bar move).
    if (room && room.status === "live") {
      const [from] = await db
        .select({ name: users.name, avatarUrl: users.avatarUrl })
        .from(users)
        .where(eq(users.id, fromUserId));
      const payload = {
        kind: "gift",
        from: from ?? { name: "", avatarUrl: "" },
        fromUserId,
        toUserId: data.toUserId,
        giftKey: gift.key,
        emoji: gift.emoji,
        coins: gift.coins,
        side: pk?.side ?? null,
        ...(pk && scores ? { battleId: pk.battle.id, ...scores } : {}),
      };
      if (pk) await pushToBattle(pk.battle, payload);
      else await pushLiveData(room.livekitRoomName, payload);
    }
    return { ok: true };
  });
