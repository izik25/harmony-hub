import { createServerFn } from "@tanstack/react-start";
import { and, asc, desc, eq, getTableColumns, ilike, ne, or, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { karaokeArtists, karaokeTracks, posts, users } from "@/db/schema";
import { languageFromScript } from "@/lib/karaoke-language";
import { requireUserId } from "./auth";

export const listKaraokeArtists = createServerFn({ method: "GET" }).handler(async () => {
  await requireUserId();
  const [artists, trackLanguages] = await Promise.all([
    db
      .select({
        id: karaokeArtists.id,
        name: karaokeArtists.name,
        imageUrl: karaokeArtists.imageUrl,
        language: karaokeArtists.language,
        trackCount: sql<number>`count(${karaokeTracks.id})`.mapWith(Number),
      })
      .from(karaokeArtists)
      .leftJoin(karaokeTracks, eq(karaokeTracks.artist, karaokeArtists.name))
      .groupBy(karaokeArtists.id)
      .orderBy(asc(karaokeArtists.position), asc(karaokeArtists.name)),
    db
      .select({
        artist: karaokeTracks.artist,
        language: karaokeTracks.language,
        n: sql<number>`count(*)`.mapWith(Number),
      })
      .from(karaokeTracks)
      .where(ne(karaokeTracks.language, ""))
      .groupBy(karaokeTracks.artist, karaokeTracks.language),
  ]);

  // The language most of each artist's songs are in.
  const mainTrackLanguage = new Map<string, { language: string; n: number }>();
  for (const row of trackLanguages) {
    const best = mainTrackLanguage.get(row.artist);
    if (!best || row.n > best.n) mainTrackLanguage.set(row.artist, row);
  }

  // Which language tab a singer sits under: their own setting if the roster gives one, else what
  // their songs are sung in, else their name's alphabet. Latin-script names with neither fall to
  // English — give those a language in seed-karaoke-artists.ts.
  return artists.map((a) => ({
    ...a,
    language:
      a.language || mainTrackLanguage.get(a.name)?.language || languageFromScript(a.name) || "en",
  }));
});

export const listKaraokeTracks = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { query?: string; artist?: string })
  .handler(async ({ data }) => {
    await requireUserId();
    const q = data.query?.trim();
    const conditions = [
      data.artist ? eq(karaokeTracks.artist, data.artist) : undefined,
      q
        ? or(ilike(karaokeTracks.title, `%${q}%`), ilike(karaokeTracks.artist, `%${q}%`))
        : undefined,
    ].filter(Boolean);
    // Every column but musicScale: the picker never needs a track's notes (Studio gets them with
    // the draft), and they'd add a few KB per track to every list.
    const { musicScale: _musicScale, ...columns } = getTableColumns(karaokeTracks);
    return db
      .select(columns)
      .from(karaokeTracks)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(karaokeTracks.createdAt));
  });

// A track's stored notes (song-scale.ts) — what the record page's live pitch correction tunes the
// singer's headphone monitor toward. Null for a track not measured yet.
export const getKaraokeTrackScale = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { id: string })
  .handler(async ({ data }) => {
    await requireUserId();
    const [row] = await db
      .select({ musicScale: karaokeTracks.musicScale })
      .from(karaokeTracks)
      .where(eq(karaokeTracks.id, data.id));
    return row?.musicScale ?? null;
  });

// The "sound page" a tapped song in the feed opens — the track itself plus how many published
// posts were recorded over it, mirroring TikTok's sound-detail screen (see listKaraokeTrackPosts
// below for the actual videos grid, kept as a separate call so this one stays cheap for the
// "Use this sound" deep link into /record, which only needs the track row).
export const getKaraokeTrack = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { id: string })
  .handler(async ({ data }) => {
    await requireUserId();
    const [row] = await db
      .select({
        id: karaokeTracks.id,
        title: karaokeTracks.title,
        artist: karaokeTracks.artist,
        videoUrl: karaokeTracks.videoUrl,
        language: karaokeTracks.language,
        durationSeconds: karaokeTracks.durationSeconds,
        introSkipSeconds: karaokeTracks.introSkipSeconds,
        createdAt: karaokeTracks.createdAt,
        artistImageUrl: sql<string>`coalesce(${karaokeArtists.imageUrl}, '')`,
        usageCount: sql<number>`(
          select count(*) from ${posts}
          where ${posts.karaokeTrackId} = ${karaokeTracks.id}
            and ${posts.status} = 'published'
            and ${posts.visibility} = 'public'
        )`.mapWith(Number),
      })
      .from(karaokeTracks)
      .leftJoin(karaokeArtists, eq(karaokeArtists.name, karaokeTracks.artist))
      .where(eq(karaokeTracks.id, data.id));
    if (!row) throw new Error("karaokeTrackNotFound");
    return row;
  });

// The grid of published performances recorded over a given karaoke track — what the sound page
// shows below the "Use this sound" button.
export const listKaraokeTrackPosts = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { karaokeTrackId: string })
  .handler(async ({ data }) => {
    await requireUserId();
    const rows = await db
      .select({
        id: posts.id,
        hue: posts.hue,
        coverUrl: posts.coverUrl,
        videoUrl: posts.videoUrl,
        audioUrl: posts.audioUrl,
        likesCount: posts.likesCount,
        user: { id: users.id, name: users.name, handle: users.handle, avatarUrl: users.avatarUrl },
      })
      .from(posts)
      .innerJoin(users, eq(users.id, posts.userId))
      .where(
        and(
          eq(posts.karaokeTrackId, data.karaokeTrackId),
          eq(posts.status, "published"),
          eq(posts.visibility, "public"),
        ),
      )
      .orderBy(desc(posts.createdAt))
      .limit(60);
    return rows;
  });
