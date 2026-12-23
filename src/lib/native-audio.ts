/**
 * The Android app's native audio engine (android/app/src/main/cpp/audio_engine.cpp), seen from the
 * page. Only exists inside the app (capacitor.config.ts); in a browser every check here is false
 * and the page records the way it always has.
 *
 * What the engine does for a take: it plays the karaoke track's sound itself (the page's <video>
 * goes muted and only shows the picture) and records the mic on the same audio stream, so the take
 * is placed against the song from the stream's own timestamps instead of from the browser's
 * guesses, which ran ~220ms short on the owner's Samsung.
 */
import { Capacitor, registerPlugin } from "@capacitor/core";

export type NativeInfo = {
  engine?: number;
  inputLatencyMs: number;
  outputLatencyMs: number;
  sampleRate: number;
  inputExclusive: boolean;
  outputExclusive: boolean;
};

/** A finished native take: a 16-bit mono WAV in the app's cache. */
export type NativeTake = {
  path: string;
  durationSeconds: number;
  /** The song second the take's first sample lines up with. */
  heardStartSeconds: number;
  /** The first segment's mic-to-ears latency, for the logs. */
  latencySeconds: number;
  sampleRate: number;
  droppedFrames: number;
};

type NativeAudioPlugin = {
  start(options: { gain: number }): Promise<NativeInfo>;
  stop(): Promise<void>;
  getInfo(): Promise<NativeInfo>;
  loadBacking(options: { url: string }): Promise<{ durationSeconds: number }>;
  unloadBacking(): Promise<void>;
  setBackingGain(options: { gain: number }): Promise<void>;
  position(): Promise<{ seconds: number; playing: boolean }>;
  recordStart(options: { fromSeconds?: number; backingGain: number }): Promise<void>;
  recordStop(): Promise<{ segmentSeconds: number; latencySeconds: number | null }>;
  takeTrim(options: { seconds: number }): Promise<void>;
  takeDiscard(): Promise<void>;
  takeFinish(): Promise<NativeTake | { empty: true }>;
  readFileChunk(options: {
    path: string;
    offset: number;
    length: number;
  }): Promise<{ data: string; size: number }>;
};

/** Registered under the plugin's first name, from when it was only the monitor. */
export const NativeAudio = registerPlugin<NativeAudioPlugin>("NativeMonitor");

/** Inside the Android app, with at least the native monitor. */
export function hasNativeMonitor(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("NativeMonitor");
}

let enginePromise: Promise<boolean> | null = null;
/** Inside an app new enough to play the backing and record the take natively (engine 2+). An app
 * installed before that only has the monitor. */
export function hasNativeEngine(): Promise<boolean> {
  if (!hasNativeMonitor()) return Promise.resolve(false);
  enginePromise ??= NativeAudio.getInfo()
    .then((info) => (info.engine ?? 1) >= 2)
    .catch(() => false);
  return enginePromise;
}

/** The take's WAV as a Blob: from the app's local file route, or read through the plugin in
 * chunks if that route isn't reachable from the page. */
export async function readNativeTake(take: NativeTake): Promise<Blob> {
  try {
    const res = await fetch(Capacitor.convertFileSrc(take.path));
    if (res.ok) {
      const blob = await res.blob();
      if (blob.size > 44) return new Blob([blob], { type: "audio/wav" });
    }
  } catch {
    // fall through to the chunked read
  }
  const parts: BlobPart[] = [];
  const CHUNK = 1 << 20;
  let offset = 0;
  for (;;) {
    const { data, size } = await NativeAudio.readFileChunk({
      path: take.path,
      offset,
      length: CHUNK,
    });
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    parts.push(bytes);
    offset += bytes.length;
    if (!bytes.length || offset >= size) break;
  }
  return new Blob(parts, { type: "audio/wav" });
}
