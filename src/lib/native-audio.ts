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
import { reportAudioDiagnostics } from "@/functions/diagnostics";

export type AudioRoute = {
  headphones: boolean;
  type: "wired" | "usb" | "bluetooth" | "speaker";
  name: string;
};

export type NativeInfo = {
  engine?: number;
  inputLatencyMs: number;
  outputLatencyMs: number;
  sampleRate: number;
  inputExclusive: boolean;
  outputExclusive: boolean;
  /** Engine 3+: the real mic-to-ears delay, from both streams' timestamps. */
  monitorLatencyMs?: number;
  [key: string]: unknown;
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
  /** CLOCK_MONOTONIC second the take's first sample was captured (engine 3+). */
  startMonotonicSeconds?: number;
};

type NativeAudioPlugin = {
  /** `stage`: the record stage, where the app's engine plays the song itself: other apps lose
   * audio focus (pause) so nothing else holds the headphones (engine 12+). */
  start(options: { gain: number; stage?: boolean }): Promise<NativeInfo>;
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
  audioRoute(): Promise<AudioRoute>;
  ensureMic(): Promise<{ granted: boolean }>;
  clock(): Promise<{ seconds: number }>;
  lastExit(): Promise<{ reason?: number; timestamp?: number; [key: string]: unknown }>;
  addListener(event: "routeChange", cb: (route: AudioRoute) => void): Promise<unknown>;
};

/** Registered under the plugin's first name, from when it was only the monitor. */
export const NativeAudio = registerPlugin<NativeAudioPlugin>("NativeMonitor");

/** Inside the Android app, with at least the native monitor. */
export function hasNativeMonitor(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable("NativeMonitor");
}

let versionPromise: Promise<number> | null = null;
/** The app's engine version: 0 in a browser, 1 for an app with only the monitor, 2 with native
 * takes, 3 with native headphone detection and the page's own mic capture left out, 4 with the
 * steered monitor buffer and the voice leveller, 5 retrying for the fast output path, 6 reporting
 * its own crashes. */
export function nativeEngineVersion(): Promise<number> {
  if (!hasNativeMonitor()) return Promise.resolve(0);
  versionPromise ??= NativeAudio.getInfo()
    .then((info) => info.engine ?? 1)
    .catch(() => 0);
  return versionPromise;
}

/** Inside an app new enough to play the backing and record the take natively (engine 2+). */
export async function hasNativeEngine(): Promise<boolean> {
  return (await nativeEngineVersion()) >= 2;
}

/**
 * Inside an app whose engine owns the mic outright (engine 3+): the page opens no mic capture of
 * its own there. A second capture beside the engine's (Chrome's, inside the app) can cost the
 * engine Android's fast exclusive mic path, which is delay straight into the singer's ears.
 */
export async function nativeOwnsMic(): Promise<boolean> {
  return (await nativeEngineVersion()) >= 3;
}

/** Engine 3+: the phone's audio route, from Android itself. The page can't read device names
 * without opening the mic, which it no longer does inside the app. */
export async function nativeAudioRoute(): Promise<AudioRoute | null> {
  if (!(await nativeOwnsMic())) return null;
  return NativeAudio.audioRoute().catch(() => null);
}

// A crash or ANR of the app's last run (Android keeps the reason and trace) goes to the server log
// once, on the next start: the phone isn't on a cable, so this is the only way to see one.
const CRASH_REASONS = new Set([4, 5, 6]); // ApplicationExitInfo REASON_CRASH, _CRASH_NATIVE, _ANR
const EXIT_SEEN_KEY = "studio26.lastExitReported";
if (typeof window !== "undefined" && hasNativeMonitor()) {
  nativeEngineVersion().then(async (version) => {
    if (version < 6) return;
    const exit = await NativeAudio.lastExit().catch(() => null);
    if (!exit?.timestamp || !CRASH_REASONS.has(exit.reason ?? -1)) return;
    const seen = Number(localStorage.getItem(EXIT_SEEN_KEY) ?? 0);
    if (exit.timestamp <= seen) return;
    localStorage.setItem(EXIT_SEEN_KEY, String(exit.timestamp));
    await sendAudioDiagnostics("exit", { exit });
  });
}

// Plugging or pulling headphones reaches the page as the devicechange it already listens for.
if (typeof window !== "undefined" && hasNativeMonitor()) {
  nativeOwnsMic().then((owns) => {
    if (!owns) return;
    NativeAudio.addListener("routeChange", () => {
      navigator.mediaDevices?.dispatchEvent(new Event("devicechange"));
    }).catch(() => {});
  });
}

/**
 * The offset from the page's clock (performance.now, in seconds) to CLOCK_MONOTONIC, the clock the
 * engine's timestamps are on: the reading with the shortest round trip of a few, its midpoint.
 */
export async function monotonicOffset(): Promise<number | null> {
  let best: { rtt: number; offset: number } | null = null;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const { seconds } = await NativeAudio.clock();
    const t1 = performance.now();
    const rtt = t1 - t0;
    if (!best || rtt < best.rtt) best = { rtt, offset: seconds - (t0 + t1) / 2000 };
  }
  return best && best.rtt < 40 ? best.offset : null;
}

/** Sends what the engine got from the phone to the server log (functions/diagnostics.ts). */
export async function sendAudioDiagnostics(stage: string, extra?: Record<string, unknown>) {
  try {
    const info = await NativeAudio.getInfo();
    console.info("[audio-diag]", stage, info, extra);
    await reportAudioDiagnostics({ data: { stage, ...info, ...extra } });
  } catch {
    // diagnostics only
  }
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
