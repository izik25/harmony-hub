import { randomUUID } from "node:crypto";
import { createServerFn } from "@tanstack/react-start";
import { and, count, desc, eq, gt, inArray } from "drizzle-orm";
import { del } from "@vercel/blob";
import { db } from "@/db/client";
import { instrumentals, posts } from "@/db/schema";
import { requireUserId } from "./auth";
import { storeMediaBuffer } from "./uploads";
import { toSafeError } from "./safe-error";
import {
  downloadOutput,
  publicInputUrl,
  replicateFetch,
  replicateToken,
  type Prediction,
  type ReplicateErrors,
} from "./replicate";

/**
 * "Remove the vocals": a song the user picked goes through a stem-separation model on Replicate
 * (Demucs v4, htdemucs) and comes back as its instrumental, which the record page then plays as
 * a beat of the singer's own (BeatImport.tsx) — same stage, take, Studio and publish.
 *
 * Async like vocal cleanup: start returns at once with a row id and the page polls, which collects
 * the result once Replicate reports it done. The instrumental is copied into our own storage and
 * kept, so the same song can be sung over again without paying for the separation twice; the
 * uploaded song itself is deleted as soon as it's no longer needed.
 */

const ERRORS: ReplicateErrors = {
  notConfigured: "vocalRemoverNotConfigured",
  noCredits: "vocalRemoverNoCredits",
  failed: "vocalRemoverFailed",
};

/** ryan5453/demucs, pinned — community models run by version. Overridable without a deploy. */
const DEFAULT_VERSION = "ff5ad47d2685b27c0f820ee134c4394140804f08fa755cb20c846459faa4b337";
/** Each run is a paid GPU job; a day's worth is plenty for singing, not for bulk ripping. */
const DAILY_LIMIT = 5;
/** The song, as the record page uploads it: a "song-" file of its own (the server deletes it once
 * it's done), or a local dev upload (never deleted). Anything else in storage — a post's media,
 * someone's beat — can't be passed in to be sent off and deleted. */
const SONG_URL =
  /^(https:\/\/[\w-]+\.public\.blob\.vercel-storage\.com\/song-|\/uploads\/)[\w.-]+$/;
const MIN_SECONDS = 15;
const MAX_SECONDS = 10 * 60;

type DemucsOutput = { no_vocals?: string | null; vocals?: string | null } | null;

export type InstrumentalDTO = {
  id: string;
  title: string;
  status: "processing" | "done" | "failed";
  instrumentalUrl: string;
  durationSeconds: number;
};

const toDTO = (row: typeof instrumentals.$inferSelect): InstrumentalDTO => ({
  id: row.id,
  title: row.title,
  status: row.status as InstrumentalDTO["status"],
  instrumentalUrl: row.instrumentalUrl,
  durationSeconds: row.durationSeconds,
});

/** Best effort: a file left behind only costs storage. Local dev files stay (public/uploads). */
async function deleteBlob(url: string) {
  if (!url.startsWith("https://") || !process.env.BLOB_READ_WRITE_TOKEN) return;
  await del(url).catch((err) => console.error("instrumental blob delete failed", err));
}

async function ownedRow(id: string) {
  const userId = await requireUserId();
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id))
    throw new Error("instrumentalNotFound");
  const [row] = await db
    .select()
    .from(instrumentals)
    .where(and(eq(instrumentals.id, id), eq(instrumentals.userId, userId)));
  if (!row) throw new Error("instrumentalNotFound");
  return row;
}

export const startVocalRemoval = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const data = input as { sourceUrl?: unknown; title?: unknown; duration?: unknown };
    const sourceUrl = typeof data.sourceUrl === "string" ? data.sourceUrl : "";
    const local = sourceUrl.startsWith("/");
    // Local paths only where uploads are local files (dev, no Blob store).
    if (!SONG_URL.test(sourceUrl) || (local && process.env.BLOB_READ_WRITE_TOKEN)) {
      throw new Error("vocalRemoverFailed");
    }
    const title =
      (typeof data.title === "string" ? data.title : "").replace(/\s+/g, " ").trim().slice(0, 80) ||
      "Instrumental";
    const duration = typeof data.duration === "number" ? Math.round(data.duration) : 0;
    if (!(duration >= MIN_SECONDS && duration <= MAX_SECONDS))
      throw new Error("vocalRemoverFailed");
    return { sourceUrl, title, duration };
  })
  .handler(async ({ data }) => {
    try {
      const userId = await requireUserId();
      const [{ value: today }] = await db
        .select({ value: count() })
        .from(instrumentals)
        .where(
          and(
            eq(instrumentals.userId, userId),
            gt(instrumentals.createdAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
          ),
        );
      if (today >= DAILY_LIMIT) throw new Error("vocalRemoverDailyLimit");

      const token = replicateToken(ERRORS);
      const version = process.env.REPLICATE_VOCAL_REMOVER_VERSION?.trim() || DEFAULT_VERSION;
      const prediction = (await replicateFetch(token, "/predictions", ERRORS, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          version,
          input: {
            audio: await publicInputUrl(token, data.sourceUrl, ERRORS),
            // Two stems: the vocals and everything else (no_vocals) — the one we keep.
            isolate_stem: "vocals",
            format: "mp3",
          },
        }),
      })) as Prediction<DemucsOutput>;

      const [row] = await db
        .insert(instrumentals)
        .values({
          userId,
          title: data.title,
          sourceUrl: data.sourceUrl,
          job: prediction.id,
          durationSeconds: data.duration,
        })
        .returning();
      console.log("Vocal removal prediction started", prediction.id, "for", row.id);
      return toDTO(row);
    } catch (error) {
      throw toSafeError(error);
    }
  });

export const getVocalRemoval = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { id: string })
  .handler(async ({ data }) => {
    try {
      const row = await ownedRow(data.id);
      if (row.status !== "processing" || !row.job) return { ...toDTO(row) };

      const token = replicateToken(ERRORS);
      const job = row.job;
      const prediction = (await replicateFetch(
        token,
        `/predictions/${job}`,
        ERRORS,
      )) as Prediction<DemucsOutput>;

      if (prediction.status === "failed" || prediction.status === "canceled") {
        console.error("Vocal removal prediction failed", job, prediction.error);
        await db
          .update(instrumentals)
          .set({ status: "failed", job: "", sourceUrl: "" })
          .where(and(eq(instrumentals.id, row.id), eq(instrumentals.job, job)));
        await deleteBlob(row.sourceUrl);
        return { ...toDTO(row), status: "failed" as const };
      }
      // "starting" is a GPU cold boot, which on its own can run a minute or more.
      if (prediction.status !== "succeeded") {
        return { ...toDTO(row), replicateStatus: prediction.status };
      }

      const outputUrl = prediction.output?.no_vocals;
      if (!outputUrl) throw new Error(ERRORS.failed);
      const buffer = await downloadOutput(outputUrl, ERRORS);
      const instrumentalUrl = await storeMediaBuffer(
        buffer,
        `instrumental-${randomUUID()}.mp3`,
        "audio/mpeg",
      );
      const landed = await db
        .update(instrumentals)
        .set({ status: "done", instrumentalUrl, job: "", sourceUrl: "" })
        .where(and(eq(instrumentals.id, row.id), eq(instrumentals.job, job)))
        .returning();
      if (landed.length === 0) {
        // An overlapping poll stored it first — report that one and drop this copy.
        await deleteBlob(instrumentalUrl);
        return toDTO(await ownedRow(row.id));
      }
      await deleteBlob(row.sourceUrl);
      console.log(
        "Vocal removal done",
        row.id,
        "predict seconds",
        prediction.metrics?.predict_time ?? null,
      );
      return toDTO(landed[0]);
    } catch (error) {
      throw toSafeError(error);
    }
  });

/** The singer's instrumentals — finished ones to sing over again, and any still being made. */
export const listInstrumentals = createServerFn({ method: "GET" }).handler(async () => {
  try {
    const userId = await requireUserId();
    const rows = await db
      .select()
      .from(instrumentals)
      .where(
        and(
          eq(instrumentals.userId, userId),
          inArray(instrumentals.status, ["processing", "done"]),
        ),
      )
      .orderBy(desc(instrumentals.createdAt))
      .limit(6);
    return rows.map(toDTO);
  } catch (error) {
    throw toSafeError(error);
  }
});

export const deleteInstrumental = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { id: string })
  .handler(async ({ data }) => {
    try {
      const row = await ownedRow(data.id);
      await db.delete(instrumentals).where(eq(instrumentals.id, row.id));
      // Takes sung over it keep it as their backing track — the file stays while any does.
      if (row.instrumentalUrl) {
        const [{ value: used }] = await db
          .select({ value: count() })
          .from(posts)
          .where(eq(posts.backingTrackUrl, row.instrumentalUrl));
        if (used === 0) await deleteBlob(row.instrumentalUrl);
      }
      await deleteBlob(row.sourceUrl);
      return { ok: true };
    } catch (error) {
      throw toSafeError(error);
    }
  });
