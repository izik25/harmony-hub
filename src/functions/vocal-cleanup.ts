import { randomUUID } from "node:crypto";
import { createServerFn } from "@tanstack/react-start";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { posts } from "@/db/schema";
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
 * AI Vocal Cleanup — runs a draft's raw take through the vocal-isolation + de-reverb model
 * (ml/vocal-cleanup, deployed to Replicate) and stores the dry result as cleanVocalUrl, which
 * Studio then uses in place of the raw take. This is the part browser DSP can't do: room
 * reflections and backing-track bleed share the voice's frequencies and timing, so only a model
 * trained to tell them apart can take them out.
 *
 * Async by design: a GPU job (plus a possible cold boot) can run well past a serverless request's
 * time limit, so start returns right away with a prediction id, and Studio polls status, which
 * collects the result once Replicate reports it done. The output is copied into our own storage
 * immediately — Replicate deletes prediction files after an hour.
 */

const ERRORS: ReplicateErrors = {
  notConfigured: "vocalCleanupNotConfigured",
  noCredits: "vocalCleanupNoCredits",
  failed: "vocalCleanupFailed",
};

function replicateConfig() {
  const token = replicateToken(ERRORS);
  // The 64-char version id `cog push` prints — community models can only be run by version.
  const version = process.env.REPLICATE_VOCAL_CLEANUP_VERSION?.trim();
  if (!version) throw new Error(ERRORS.notConfigured);
  return { token, version };
}

async function ownedDraft(id: string) {
  const userId = await requireUserId();
  const [draft] = await db
    .select()
    .from(posts)
    .where(and(eq(posts.id, id), eq(posts.userId, userId)));
  if (!draft) throw new Error("draftNotFound");
  return draft;
}

export const startVocalCleanup = createServerFn({ method: "POST" })
  .validator((input: unknown) => input as { draftId: string })
  .handler(async ({ data }) => {
    try {
      const draft = await ownedDraft(data.draftId);
      if (!draft.rawVocalUrl) throw new Error("vocalCleanupNoRawTake");
      if (draft.cleanVocalUrl) return { status: "succeeded" as const };
      if (draft.vocalCleanupJob) return { status: "processing" as const };

      const { token, version } = replicateConfig();
      const prediction = (await replicateFetch(token, "/predictions", ERRORS, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          version,
          input: {
            audio: await publicInputUrl(token, draft.rawVocalUrl, ERRORS),
            reverb_removal: "normal",
            isolate_vocals: true,
          },
        }),
      })) as Prediction;

      console.log("Vocal cleanup prediction started", prediction.id, "for draft", draft.id);
      await db.update(posts).set({ vocalCleanupJob: prediction.id }).where(eq(posts.id, draft.id));
      return { status: "processing" as const };
    } catch (error) {
      throw toSafeError(error);
    }
  });

export const getVocalCleanupStatus = createServerFn({ method: "GET" })
  .validator((input: unknown) => input as { draftId: string })
  .handler(async ({ data }) => {
    try {
      const draft = await ownedDraft(data.draftId);
      if (draft.cleanVocalUrl) {
        return { status: "succeeded" as const, cleanVocalUrl: draft.cleanVocalUrl };
      }
      if (!draft.vocalCleanupJob) return { status: "idle" as const };

      const { token } = replicateConfig();
      const job = draft.vocalCleanupJob;
      const prediction = (await replicateFetch(token, `/predictions/${job}`, ERRORS)) as Prediction;

      if (prediction.status === "failed" || prediction.status === "canceled") {
        console.error("Vocal cleanup prediction failed", job, prediction.error);
        await db.update(posts).set({ vocalCleanupJob: "" }).where(eq(posts.id, draft.id));
        return { status: "failed" as const };
      }
      // Passed through so Studio can show what Replicate is actually doing — "starting" is a GPU
      // cold boot, which on its own can run a few minutes.
      if (prediction.status !== "succeeded") {
        return {
          status: "processing" as const,
          predictionId: job,
          replicateStatus: prediction.status,
        };
      }

      const outputUrl = Array.isArray(prediction.output) ? prediction.output[0] : prediction.output;
      if (!outputUrl) throw new Error("vocalCleanupFailed");
      const buffer = await downloadOutput(outputUrl, ERRORS);
      const cleanVocalUrl = await storeMediaBuffer(
        buffer,
        `clean-vocal-${randomUUID()}.flac`,
        "audio/flac",
      );

      // Only lands if this is still the job for the current take — a Fix a Section save in the
      // meantime clears vocalCleanupJob, and this result would no longer match the raw take.
      const landed = await db
        .update(posts)
        .set({ cleanVocalUrl, vocalCleanupJob: "" })
        .where(and(eq(posts.id, draft.id), eq(posts.vocalCleanupJob, job)))
        .returning({ id: posts.id });
      if (landed.length > 0) {
        return {
          status: "succeeded" as const,
          cleanVocalUrl,
          predictionId: job,
          predictSeconds: prediction.metrics?.predict_time ?? null,
        };
      }
      // Either an overlapping poll already stored it (fine — report that one) or the take changed.
      const current = await ownedDraft(data.draftId);
      return current.cleanVocalUrl
        ? { status: "succeeded" as const, cleanVocalUrl: current.cleanVocalUrl }
        : { status: "idle" as const };
    } catch (error) {
      throw toSafeError(error);
    }
  });
