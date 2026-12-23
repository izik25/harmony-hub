import { createServerFn } from "@tanstack/react-start";
import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { posts, users, likes, follows, comments, karaokeTracks, karaokeArtists } from "@/db/schema";
import { requireUserId } from "./auth";
import { insertNotification } from "./notifications";
import { rankFeed, recordAuthorSignal, recordPostSignal } from "./recommendations";
import { SIGNAL } from "@/lib/feed-ranking";
import { sanitizeLayers } from "@/lib/vocal-layer-types";
import { isVocalStyle } from "@/lib/vocal-styles";
import { normalizeTakeEdit } from "@/lib/take-edit";
import { normalizeLyrics } from "@/lib/lyrics";
import { del } from "@vercel/blob";
import { draftCutoff } from "@/lib/drafts";

export type FeedPostDTO = {
  id: string;
  type: string;
  title: string;
  song: string;
  hue: number;
  coverUrl: string;
  audioUrl: string;
  videoUrl: string;
  karaokeTrackId: string | null;
  user: { id: string; name: string; handle: string; verified: boolean; avatar: string };
  likes: number;
  comments: number;
  shares: number;
  gifts: number;
  credits: { performer: string; writer: string; composer: string; producer: string };
  likedByMe: boolean;
  followingAuthor: boolean;
};

async function hydrateFeed(
  rows: Array<typeof posts.$inferSelect & { author: typeof users.$inferSelect }>,
  viewerId: string | null,
): Promise<FeedPostDTO[]> {
  if (rows.length === 0) return [];
  const postIds = rows.map((r) => r.id);
  const authorIds = [...new Set(rows.map((r) => r.author.id))];

  const [likedRows, followedRows] = viewerId
    ? await Promise.all([
        db
          .select({ postId: likes.postId })
          .from(likes)
          .where(and(eq(likes.userId, viewerId), inArray(likes.postId, postIds))),
        db
          .select({ followeeId: follows.followeeId })
          .from(follows)
          .where(and(eq(follows.followerId, viewerId), inArray(follows.followeeId, authorIds))),
      ])
    : [[], []];
  const likedSet = new Set(likedRows.map((r) => r.postId));
  const followedSet = new Set(followedRows.map((r) => r.followeeId));

  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    title: r.title,
    song: r.songTitle,
    hue: r.hue,
    coverUrl: r.coverUrl,
    audioUrl: r.audioUrl,
    videoUrl: r.videoUrl,
    karaokeTrackId: r.karaokeTrackId,
    user: {
      id: r.author.id,
      name: r.author.name,
      handle: r.author.handle,
      verified: r.author.verified,
      avatar: r.author.avatarUrl,
    },
    likes: r.likesCount,
    comments: r.commentsCount,
    shares: r.sharesCount,
    gifts: r.giftsCount,
    credits: r.credits,
    likedByMe: likedSet.has(r.id),
    followingAuthor: followedSet.has(r.author.id),
  }));
}

const FEED_PAGE_SIZE = 12;

async function loadFeedPosts(ids: string[], viewerId: string | null): Promise<FeedPostDTO[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select()
    .from(posts)
    .innerJoin(users, eq(users.id, posts.userId))
    .where(inArray(posts.id, ids));
  const byId = new Map(rows.map((r) => [r.posts.id, { ...r.posts, author: r.users }]));
  const ordered = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  return hydrateFeed(ordered, viewerId);
}

function parseExcludeIds(input: unknown): string[] {
  const ids = (input as { excludeIds?: unknown } | undefined)?.excludeIds;
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : [];
}

// The personalized "For You" wall — one page at a time, ranked against the viewer's interest
// profile (see functions/recommendations.ts + lib/feed-ranking.ts). `excludeIds` are the posts
// the client already has, so each next page is fresh content. POST rather than GET only because
// that list can get long for a query string.
export const listFeed = createServerFn({ method: "POST" })
  .validator((input: unknown) => ({ excludeIds: parseExcludeIds(input) }))
  .handler(async ({ data }): Promise<FeedPostDTO[]> => {
    const userId = await requireUserId();
    const ids = await rankFeed(userId, data.excludeIds, FEED_PAGE_SIZE);
    return loadFeedPosts(ids, userId);
  });

// Unauthenticated preview of the feed (the welcome screen) — same published/public posts, ranked
// without a profile (quality + freshness), no per-viewer like/follow state.
export const listPublicFeed = createServerFn({ method: "GET" }).handler(
  async (): Promise<FeedPostDTO[]> => {
    const ids = await rankFeed(null, [], 20);
    return loadFeedPosts(ids, null);
  },
);

export const toggleLike = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { postId: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const [existing] = await db
      .select()
      .from(likes)
      .where(and(eq(likes.userId, userId), eq(likes.postId, data.postId)));

    if (existing) {
      await db.transaction(async (tx) => {
        await tx.delete(likes).where(eq(likes.id, existing.id));
        await tx
          .update(posts)
          .set({ likesCount: sql`${posts.likesCount} - 1` })
          .where(eq(posts.id, data.postId));
      });
      await recordPostSignal(userId, data.postId, SIGNAL.unlike);
      return { liked: false };
    }

    const [post] = await db.select().from(posts).where(eq(posts.id, data.postId));
    if (!post) throw new Error("postNotFound");

    await db.transaction(async (tx) => {
      await tx.insert(likes).values({ userId, postId: data.postId });
      await tx
        .update(posts)
        .set({ likesCount: sql`${posts.likesCount} + 1` })
        .where(eq(posts.id, data.postId));
    });
    await insertNotification({
      userId: post.userId,
      actorId: userId,
      type: "like",
      postId: post.id,
    });
    await recordPostSignal(userId, post.id, SIGNAL.like);
    return { liked: true };
  });

export const toggleFollow = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { userId: string })
  .handler(async ({ data }) => {
    const followerId = await requireUserId();
    if (followerId === data.userId) throw new Error("cantFollowSelf");

    const [existing] = await db
      .select()
      .from(follows)
      .where(and(eq(follows.followerId, followerId), eq(follows.followeeId, data.userId)));

    if (existing) {
      await db.delete(follows).where(eq(follows.id, existing.id));
      await recordAuthorSignal(followerId, data.userId, SIGNAL.unfollow);
      return { following: false };
    }

    await db.insert(follows).values({ followerId, followeeId: data.userId });
    await insertNotification({ userId: data.userId, actorId: followerId, type: "follow" });
    await recordAuthorSignal(followerId, data.userId, SIGNAL.follow);
    return { following: true };
  });

export const sharePost = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { postId: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    await db
      .update(posts)
      .set({ sharesCount: sql`${posts.sharesCount} + 1` })
      .where(eq(posts.id, data.postId));
    await recordPostSignal(userId, data.postId, SIGNAL.share);
    return { ok: true };
  });

export const listComments = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { postId: string })
  .handler(async ({ data }) => {
    await requireUserId();
    const rows = await db
      .select({
        id: comments.id,
        body: comments.body,
        createdAt: comments.createdAt,
        user: { id: users.id, name: users.name, handle: users.handle, avatar: users.avatarUrl },
      })
      .from(comments)
      .innerJoin(users, eq(users.id, comments.userId))
      .where(eq(comments.postId, data.postId))
      .orderBy(desc(comments.createdAt));
    return rows;
  });

export const createDraft = createServerFn({ method: "POST" })
  .validator(
    (input: unknown) =>
      input as {
        audioUrl: string;
        title?: string;
        type?: string;
        rawVocalUrl?: string;
        backingTrackUrl?: string;
        backingStartOffsetSeconds?: number;
        recordLatencyMs?: number;
        backingPitchSemitones?: number;
        vocalStyle?: string;
        videoUrl?: string;
        karaokeTrackId?: string;
        lyrics?: unknown;
      },
  )
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const [draft] = await db
      .insert(posts)
      .values({
        userId,
        type: data.type ?? "original",
        title: data.title ?? "Untitled recording",
        audioUrl: data.audioUrl,
        rawVocalUrl: data.rawVocalUrl ?? "",
        backingTrackUrl: data.backingTrackUrl ?? "",
        backingStartOffsetSeconds: Math.max(0, Math.round(data.backingStartOffsetSeconds ?? 0)),
        recordLatencyMs: Number.isFinite(data.recordLatencyMs)
          ? Math.round(Math.min(1500, Math.max(-500, data.recordLatencyMs!)))
          : 0,
        backingPitchSemitones: Number.isFinite(data.backingPitchSemitones)
          ? Math.round(Math.min(12, Math.max(-12, data.backingPitchSemitones!)))
          : 0,
        vocalStyle: isVocalStyle(data.vocalStyle) ? data.vocalStyle : "natural",
        videoUrl: data.videoUrl ?? "",
        karaokeTrackId: data.karaokeTrackId ?? null,
        ...(data.lyrics !== undefined ? { lyrics: normalizeLyrics(data.lyrics) } : {}),
        hue: Math.floor(Math.random() * 360),
        credits: { performer: "", writer: "", composer: "", producer: "" },
        status: "draft",
      })
      .returning();
    return draft;
  });

/**
 * Deletes this user's drafts older than DRAFT_TTL_DAYS (lib/drafts.ts), and the recordings only
 * they held. Run whenever the drafts are listed or one is opened, so an expired draft is never
 * shown. A playback or beat the take was sung over is left alone — other takes use it too.
 */
async function purgeExpiredDrafts(userId: string) {
  const expired = await db
    .delete(posts)
    .where(
      and(eq(posts.userId, userId), eq(posts.status, "draft"), lt(posts.createdAt, draftCutoff())),
    )
    .returning({
      audioUrl: posts.audioUrl,
      rawVocalUrl: posts.rawVocalUrl,
      videoUrl: posts.videoUrl,
      cleanVocalUrl: posts.cleanVocalUrl,
      vocalLayers: posts.vocalLayers,
    });
  if (expired.length === 0 || !process.env.BLOB_READ_WRITE_TOKEN) return;
  const urls = [
    ...new Set(
      expired
        .flatMap((d) => [
          d.audioUrl,
          d.rawVocalUrl,
          d.videoUrl,
          d.cleanVocalUrl,
          ...(d.vocalLayers ?? []).map((l) => l.url),
        ])
        .filter((url) => url.startsWith("https://")),
    ),
  ];
  if (urls.length === 0) return;
  // Never a file some other post still plays.
  const inUse = await db
    .select({ a: posts.audioUrl, r: posts.rawVocalUrl, v: posts.videoUrl })
    .from(posts)
    .where(
      or(
        inArray(posts.audioUrl, urls),
        inArray(posts.rawVocalUrl, urls),
        inArray(posts.videoUrl, urls),
      ),
    );
  const keep = new Set(inUse.flatMap((p) => [p.a, p.r, p.v]));
  const removable = urls.filter((url) => !keep.has(url));
  if (removable.length > 0) {
    // Best effort: a file left behind only costs storage.
    await del(removable).catch((err) => console.error("expired draft blob delete failed", err));
  }
}

export const getDraft = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { id: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    await purgeExpiredDrafts(userId);
    const [row] = await db
      .select({ draft: posts, trackScale: karaokeTracks.musicScale })
      .from(posts)
      .leftJoin(karaokeTracks, eq(karaokeTracks.id, posts.karaokeTrackId))
      .where(and(eq(posts.id, data.id), eq(posts.userId, userId)));
    if (!row) throw new Error("draftNotFound");
    // The notes of the playback it was sung over (song-scale.ts) — what Studio's pitch correction
    // aims at. Null for original songs and tracks not measured yet.
    return { ...row.draft, trackScale: row.trackScale ?? null };
  });

export const updateDraftAudio = createServerFn({ method: "POST" })
  .validator(
    (input: unknown) =>
      input as {
        id: string;
        audioUrl: string;
        rawVocalUrl?: string;
        // Distinguished from "not passed" (`undefined`, left untouched) so a caller can
        // explicitly clear either one — e.g. Studio's "replace video with cover image" sends
        // `videoUrl: ""` to drop the video and `coverUrl` to set the new image.
        videoUrl?: string;
        coverUrl?: string;
      },
  )
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    await db
      .update(posts)
      .set({
        audioUrl: data.audioUrl,
        // A new raw take invalidates any AI-cleaned version of the old one (see vocal-cleanup.ts).
        ...(data.rawVocalUrl
          ? { rawVocalUrl: data.rawVocalUrl, cleanVocalUrl: "", vocalCleanupJob: "" }
          : {}),
        ...(data.videoUrl !== undefined ? { videoUrl: data.videoUrl } : {}),
        ...(data.coverUrl !== undefined ? { coverUrl: data.coverUrl } : {}),
      })
      .where(and(eq(posts.id, data.id), eq(posts.userId, userId)));
    return { ok: true };
  });

// Replaces a draft's vocal layers (vocal-layer-types.ts) — the whole list at once, so adding,
// deleting, muting and moving a slider are all one call. A layer's recording that's no longer in
// the list is deleted from storage: only ones this draft itself held, never a URL the client sent.
export const saveDraftLayers = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const data = input as { id?: unknown; layers?: unknown };
    if (typeof data?.id !== "string") throw new Error("invalidLayers");
    return { id: data.id, layers: sanitizeLayers(data.layers) };
  })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const [row] = await db
      .select({ vocalLayers: posts.vocalLayers })
      .from(posts)
      .where(and(eq(posts.id, data.id), eq(posts.userId, userId)));
    if (!row) throw new Error("draftNotFound");
    await db
      .update(posts)
      .set({ vocalLayers: data.layers })
      .where(and(eq(posts.id, data.id), eq(posts.userId, userId)));
    const kept = new Set(data.layers.map((l) => l.url));
    const removed = (row.vocalLayers ?? [])
      .map((l) => l.url)
      .filter((url) => !kept.has(url) && url.startsWith("https://"));
    if (removed.length > 0 && process.env.BLOB_READ_WRITE_TOKEN) {
      // Best effort: a file left behind only costs storage, never breaks the draft.
      await del(removed).catch((err) => console.error("layer blob delete failed", err));
    }
    return { ok: true };
  });

export const saveDraftStyle = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const data = input as { id?: unknown; style?: unknown };
    if (typeof data?.id !== "string" || !isVocalStyle(data.style)) throw new Error("invalidStyle");
    return { id: data.id, style: data.style };
  })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const updated = await db
      .update(posts)
      .set({ vocalStyle: data.style })
      .where(and(eq(posts.id, data.id), eq(posts.userId, userId)))
      .returning({ id: posts.id });
    if (updated.length === 0) throw new Error("draftNotFound");
    return { ok: true };
  });

// The lyrics pad (lyrics.ts): the words, their scroll speed and where in the song they set off.
export const saveDraftLyrics = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const data = input as { id?: unknown; lyrics?: unknown };
    if (typeof data?.id !== "string") throw new Error("draftNotFound");
    return { id: data.id, lyrics: normalizeLyrics(data.lyrics) };
  })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const updated = await db
      .update(posts)
      .set({ lyrics: data.lyrics })
      .where(and(eq(posts.id, data.id), eq(posts.userId, userId)))
      .returning({ id: posts.id });
    if (updated.length === 0) throw new Error("draftNotFound");
    return data.lyrics;
  });

export const saveDraftEdit = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const data = input as { id?: unknown; edit?: unknown };
    if (typeof data?.id !== "string" || !data.edit || typeof data.edit !== "object") {
      throw new Error("draftNotFound");
    }
    return { id: data.id, edit: normalizeTakeEdit(data.edit as Record<string, unknown>) };
  })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const updated = await db
      .update(posts)
      .set(data.edit)
      .where(and(eq(posts.id, data.id), eq(posts.userId, userId)))
      .returning({ id: posts.id });
    if (updated.length === 0) throw new Error("draftNotFound");
    return data.edit;
  });

export const publishPost = createServerFn({ method: "POST" })
  .validator(
    (input: unknown) =>
      input as {
        draftId?: string;
        audioUrl?: string;
        videoUrl?: string;
        coverUrl?: string;
        type: string;
        title: string;
        songTitle?: string;
        category?: string;
        tags?: Array<string>;
        credits: { performer: string; writer: string; composer: string; producer: string };
        visibility: "public" | "private";
      },
  )
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const common = {
      type: data.type,
      title: data.title,
      songTitle: data.songTitle ?? "",
      category: data.category ?? "",
      tags: data.tags ?? [],
      credits: data.credits,
      visibility: data.visibility,
      status: "published" as const,
      ...(data.coverUrl ? { coverUrl: data.coverUrl } : {}),
    };

    if (data.draftId) {
      const [draft] = await db
        .select()
        .from(posts)
        .where(and(eq(posts.id, data.draftId), eq(posts.userId, userId)));
      if (!draft) throw new Error("draftNotFound");
      const [updated] = await db
        .update(posts)
        .set({
          ...common,
          audioUrl: data.audioUrl ?? draft.audioUrl,
          videoUrl: data.videoUrl ?? draft.videoUrl,
        })
        .where(eq(posts.id, data.draftId))
        .returning();
      return updated;
    }

    if (!data.audioUrl && !data.videoUrl) throw new Error("noMediaToPublish");
    const [created] = await db
      .insert(posts)
      .values({
        userId,
        hue: Math.floor(Math.random() * 360),
        audioUrl: data.audioUrl ?? "",
        videoUrl: data.videoUrl ?? "",
        ...common,
      })
      .returning();
    return created;
  });

export const listMyPublishedPosts = createServerFn({ method: "GET" }).handler(async () => {
  const userId = await requireUserId();
  return db
    .select()
    .from(posts)
    .where(and(eq(posts.userId, userId), eq(posts.status, "published")))
    .orderBy(desc(posts.createdAt));
});

// The takes waiting in Drafts, newest first — each opens in Studio until it's published or its
// DRAFT_TTL_DAYS run out.
export const listMyDrafts = createServerFn({ method: "GET" }).handler(async () => {
  const userId = await requireUserId();
  await purgeExpiredDrafts(userId);
  return db
    .select({
      id: posts.id,
      title: posts.title,
      songTitle: posts.songTitle,
      coverUrl: posts.coverUrl,
      videoUrl: posts.videoUrl,
      hue: posts.hue,
      createdAt: posts.createdAt,
      // The singer's photo for a karaoke take, which has no cover of its own until published.
      artistImageUrl: karaokeArtists.imageUrl,
    })
    .from(posts)
    .leftJoin(karaokeTracks, eq(karaokeTracks.id, posts.karaokeTrackId))
    .leftJoin(karaokeArtists, eq(karaokeArtists.name, karaokeTracks.artist))
    .where(
      and(eq(posts.userId, userId), eq(posts.status, "draft"), gte(posts.createdAt, draftCutoff())),
    )
    .orderBy(desc(posts.createdAt));
});

export const addComment = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { postId: string; body: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const body = data.body.trim();
    if (!body) throw new Error("commentEmpty");

    const [post] = await db.select().from(posts).where(eq(posts.id, data.postId));
    if (!post) throw new Error("postNotFound");

    await db.transaction(async (tx) => {
      await tx.insert(comments).values({ postId: data.postId, userId, body });
      await tx
        .update(posts)
        .set({ commentsCount: sql`${posts.commentsCount} + 1` })
        .where(eq(posts.id, data.postId));
    });
    await insertNotification({
      userId: post.userId,
      actorId: userId,
      type: "comment",
      postId: post.id,
    });
    await recordPostSignal(userId, post.id, SIGNAL.comment);
    return { ok: true };
  });

export const deleteComment = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { id: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const [row] = await db
      .select({
        postId: comments.postId,
        authorId: comments.userId,
        postOwnerId: posts.userId,
      })
      .from(comments)
      .innerJoin(posts, eq(posts.id, comments.postId))
      .where(eq(comments.id, data.id));
    if (!row) throw new Error("commentNotFound");
    // Either the person who wrote it, or the owner of the post it's on (moderation) — same as
    // every other TikTok-style platform's comment permissions.
    if (row.authorId !== userId && row.postOwnerId !== userId) throw new Error("cantDeleteComment");

    await db.transaction(async (tx) => {
      await tx.delete(comments).where(eq(comments.id, data.id));
      await tx
        .update(posts)
        .set({ commentsCount: sql`greatest(${posts.commentsCount} - 1, 0)` })
        .where(eq(posts.id, row.postId));
    });
    return { ok: true };
  });

// Metadata-only edit for an already-published post — caption/category/tags/credits/visibility/
// cover, deliberately never audioUrl. Re-mastering the actual audio already has its own path
// (Studio, via a draftId), which re-encodes the take through the full DSP chain; routing a simple
// caption fix through that would silently reprocess audio nobody asked to touch.
export const updatePost = createServerFn({ method: "POST" })
  .validator(
    (input: unknown) =>
      input as {
        id: string;
        title: string;
        songTitle?: string;
        category?: string;
        tags?: Array<string>;
        credits: { performer: string; writer: string; composer: string; producer: string };
        visibility: "public" | "private";
        coverUrl?: string;
      },
  )
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const [existing] = await db
      .select({ id: posts.id })
      .from(posts)
      .where(and(eq(posts.id, data.id), eq(posts.userId, userId)));
    if (!existing) throw new Error("postNotFound");

    const [updated] = await db
      .update(posts)
      .set({
        title: data.title.trim() || "Untitled",
        songTitle: data.songTitle?.trim() ?? "",
        category: data.category ?? "",
        tags: data.tags ?? [],
        credits: data.credits,
        visibility: data.visibility,
        ...(data.coverUrl ? { coverUrl: data.coverUrl } : {}),
      })
      .where(eq(posts.id, data.id))
      .returning();
    return updated;
  });

export const deletePost = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { id: string })
  .handler(async ({ data }) => {
    const userId = await requireUserId();
    const deleted = await db
      .delete(posts)
      .where(and(eq(posts.id, data.id), eq(posts.userId, userId)))
      .returning({ id: posts.id });
    if (deleted.length === 0) throw new Error("postNotFound");
    return { ok: true };
  });
