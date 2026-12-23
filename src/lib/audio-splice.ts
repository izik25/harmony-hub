import { audioBufferToWavBlob } from "./wav-encoder";

/**
 * Sample-accurate editing for the record screen's rewind-and-punch-in flow: folding a newly
 * captured segment onto whatever was already committed, or cutting a committed take back to an
 * earlier point. Both go through decode → edit → re-encode as WAV rather than touching the raw
 * WebM bytes, because a MediaRecorder chunk stream can only be decoded from a fresh recorder
 * instance — there's no way to splice two independently-muxed WebM blobs together directly. The
 * mic is always requested mono (see record.tsx), so this only ever needs to handle 1 channel.
 */

async function decodeBlob(blob: Blob): Promise<AudioBuffer> {
  const ctx = new AudioContext();
  try {
    return await ctx.decodeAudioData(await blob.arrayBuffer());
  } finally {
    await ctx.close();
  }
}

function sliceBuffer(buffer: AudioBuffer, toSeconds: number): AudioBuffer {
  const frames = Math.max(1, Math.min(buffer.length, Math.round(toSeconds * buffer.sampleRate)));
  const out = new AudioBuffer({
    length: frames,
    numberOfChannels: 1,
    sampleRate: buffer.sampleRate,
  });
  out.copyToChannel(buffer.getChannelData(0).subarray(0, frames), 0);
  return out;
}

function concatBuffers(a: AudioBuffer | null, b: AudioBuffer): AudioBuffer {
  if (!a) return b;
  const out = new AudioBuffer({
    length: a.length + b.length,
    numberOfChannels: 1,
    sampleRate: a.sampleRate,
  });
  const data = out.getChannelData(0);
  data.set(a.getChannelData(0), 0);
  data.set(b.getChannelData(0), a.length);
  return out;
}

/**
 * Folds `newBlob` onto the end of `baseBlob` (or just decodes it if there's no base yet) and
 * re-encodes the result as one WAV. Used every time the live recorder is stopped to freeze a
 * checkpoint — pausing, scrubbing, or finishing all go through this.
 */
export async function commitCheckpoint(
  baseBlob: Blob | null,
  newBlob: Blob,
): Promise<{ blob: Blob; seconds: number }> {
  const newBuffer = await decodeBlob(newBlob);
  const baseBuffer = baseBlob ? await decodeBlob(baseBlob) : null;
  const combined = concatBuffers(baseBuffer, newBuffer);
  return { blob: audioBufferToWavBlob(combined), seconds: combined.duration };
}

/** Cuts a committed take back to `toSeconds`, discarding everything after it. */
export async function trimCheckpoint(
  baseBlob: Blob,
  toSeconds: number,
): Promise<{ blob: Blob; seconds: number }> {
  const buffer = await decodeBlob(baseBlob);
  const trimmed = sliceBuffer(buffer, toSeconds);
  return { blob: audioBufferToWavBlob(trimmed), seconds: trimmed.duration };
}

/** Fade length at each edge of a replaced window, so the cut never clicks. Seconds. */
const SPLICE_FADE_SECONDS = 0.005;

/**
 * Replaces the [startSeconds, endSeconds) window of an already-finished take with part of a freshly
 * recorded segment, keeping everything before and after untouched, the "punch in and fix just
 * this part" flow (Studio's Fix a Section), as opposed to commitCheckpoint/trimCheckpoint which
 * only ever grow or cut a take from its live end.
 *
 * The take keeps its exact length and timeline: the window is filled from `segmentOffsetSeconds`
 * into the segment (where the take's startSeconds falls in the new recording, measured by the
 * caller) for exactly the window's length. An earlier version dropped the whole segment in and
 * moved the rest of the take to fit it; the segment ran however long the singer kept recording,
 * so everything after a fix played that much late against the music (the owner heard a second's
 * delay, 2026-12-23). A segment that stops before the window's end only replaces what it covers;
 * the original stays after that. Returns how many seconds of the window were replaced.
 */
export async function replaceSegment(
  baseBlob: Blob,
  startSeconds: number,
  endSeconds: number,
  segmentBlob: Blob,
  segmentOffsetSeconds = 0,
): Promise<{ blob: Blob; seconds: number; replacedSeconds: number }> {
  const baseBuffer = await decodeBlob(baseBlob);
  const segmentBuffer = await decodeBlob(segmentBlob);
  const sampleRate = baseBuffer.sampleRate;
  const startFrame = Math.max(
    0,
    Math.min(baseBuffer.length, Math.round(startSeconds * sampleRate)),
  );
  const endFrame = Math.max(
    startFrame,
    Math.min(baseBuffer.length, Math.round(endSeconds * sampleRate)),
  );
  const segmentData = segmentBuffer.getChannelData(0);
  const offsetFrame = Math.max(0, Math.round(segmentOffsetSeconds * segmentBuffer.sampleRate));
  const frames = Math.max(0, Math.min(endFrame - startFrame, segmentData.length - offsetFrame));

  const out = new AudioBuffer({ length: baseBuffer.length, numberOfChannels: 1, sampleRate });
  const outData = out.getChannelData(0);
  const baseData = baseBuffer.getChannelData(0);
  outData.set(baseData, 0);
  const fade = Math.min(Math.round(SPLICE_FADE_SECONDS * sampleRate), Math.floor(frames / 2));
  for (let i = 0; i < frames; i++) {
    const fresh = segmentData[offsetFrame + i];
    // Crossfades over `fade` frames at both edges; the new take alone in between.
    const w = fade > 0 ? Math.min(1, (i + 0.5) / fade, (frames - i - 0.5) / fade) : 1;
    outData[startFrame + i] = w * fresh + (1 - w) * baseData[startFrame + i];
  }

  return {
    blob: audioBufferToWavBlob(out),
    seconds: out.duration,
    replacedSeconds: frames / sampleRate,
  };
}
