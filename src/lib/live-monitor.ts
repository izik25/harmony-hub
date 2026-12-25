/**
 * The live "hear yourself" monitor — shared by the record page and Studio's vocal-layer recorder.
 *
 * Nothing processes the voice on its way to the ears: no effects, no tuning, no noise cleanup, no
 * filters. The owner still heard themselves late on wired headphones (2026-12-23), so every live
 * stage came out — the noise-cleanup AudioWorklet, the rumble filter and the voice effects
 * (live tuning, EQ, plate). The mic goes straight to a volume and a delay-free safety limiter.
 * The take was always recorded clean on its own capture; all the processing happens after the
 * recording, in Studio.
 *
 * The monitor is rendered through a raw Web Audio graph (source -> gain -> ctx.destination)
 * rather than an <audio> element. HTMLMediaElement playback runs through a separate, much more
 * heavily buffered rendering pipeline (built for smooth *network* playback), which is where most
 * of "hearing myself a beat late" was actually coming from — the capture's `latency: 0` only
 * shortens the *capture* side. `latencyHint: 0` asks the output side for the shortest buffer it
 * can manage too, so both ends of the loop are tuned for immediacy.
 *
 * Why the delay used to *grow*: Chrome hands mic audio to Web Audio through a FIFO inside each
 * MediaStreamAudioSourceNode, and that FIFO only ever drops on overflow — it never drains a
 * backlog. Any hiccup (the context starting after the mic already runs, the video seek and
 * recorder start on tapping record, the background segmenter loading the CPU) stalls the render
 * thread for a moment, the mic keeps pushing, and from then on the voice plays back late by that
 * backlog for the rest of the session. A fresh source node starts with an empty FIFO, so the
 * monitor keeps swapping one in — crossfaded over 8ms, only while the singer is quiet between
 * phrases — which throws any backlog away the moment it's safe to. And if the output side's own
 * buffer grows after underruns (AAudio enlarges it and never shrinks it back), the whole context
 * is rebuilt.
 */

import { pageAudioReport } from "@/lib/page-audio";
import {
  hasNativeMonitor,
  NativeAudio,
  nativeEngineVersion,
  sendAudioDiagnostics,
} from "@/lib/native-audio";

export { hasNativeMonitor };

// How loud the monitor feeds your voice into the headphones. Fixed, with no settings to dial in:
// the monitor just works as soon as headphones are on. A version that added +10dB of makeup gain
// on top of this distorted and brought the room's hiss up with the voice, and 0.55 on the raw
// (unprocessed) mic was still too loud in the ears — so was 0.4.
const MONITOR_GAIN = 0.28;
// The app's engine levels the voice itself (audio_engine.cpp: the phone's built-in mic, through
// Android's live-monitoring source, comes in at its own level), so the page passes it no gain.
const NATIVE_MONITOR_GAIN = 1;
// Ceiling for the monitor's soft limiter (see monitorLimiterCurve): below this the voice passes
// untouched, above it a shout or a plosive is rounded off instead of blasting the headphones.
const MONITOR_CEILING = 0.35;
// Below this RMS the singer is between phrases — the moment the monitor can swap in a fresh mic
// source without it being heard.
const MONITOR_QUIET_RMS = 0.012;

/**
 * A WaveShaper curve that's a straight line (no change at all) up to half the ceiling, then bends
 * smoothly into MONITOR_CEILING. A WaveShaperNode with no oversampling is a per-sample lookup —
 * no lookahead and no buffering, unlike DynamicsCompressorNode, which delays the signal by ~6ms
 * to see peaks coming — so it caps the monitor's loudness without adding any delay.
 */
function monitorLimiterCurve(): Float32Array<ArrayBuffer> {
  const knee = MONITOR_CEILING / 2;
  const n = 2049;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const a = Math.abs(x);
    const y =
      a <= knee
        ? a
        : knee + (MONITOR_CEILING - knee) * Math.tanh((a - knee) / (MONITOR_CEILING - knee));
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}

export type LiveMonitor = {
  /** Wakes the context from inside a tap (a phone suspends a backgrounded page's contexts). */
  resume: () => void;
  dispose: () => void;
};

/**
 * Opens the monitor wherever it runs best. Inside the Android app: the native one
 * (android/app/src/main/cpp/native_monitor.cpp), mic straight to the headphones through Oboe/AAudio,
 * with no Chrome audio pipeline in between, the only way the delay got short enough on the owner's
 * Samsung (2026-12-23). In a browser: its own getUserMedia capture (never the recorder's track,
 * see record.tsx) into startLiveMonitor below. dispose() also releases that capture.
 * `onEnded` fires if the OS kills the browser capture (a call, the app backgrounded).
 */
export async function openLiveMonitor(
  constraints: MediaTrackConstraints,
  onEnded?: () => void,
  options?: { stage?: boolean },
): Promise<LiveMonitor> {
  if (hasNativeMonitor()) {
    // An older app (engine 3) has no leveller: it still gets the fixed gain.
    const levelled = (await nativeEngineVersion()) >= 4;
    await NativeAudio.start({
      gain: levelled ? NATIVE_MONITOR_GAIN : MONITOR_GAIN,
      stage: options?.stage,
    });
    // Once the streams have settled, what the phone gave the monitor (stream modes, the measured
    // mic-to-ears delay) goes to the server log, so a delay is diagnosed from real numbers; and
    // again when it closes, with the whole session's counts and the mic's level while singing.
    // The engine may first wait in silence for the direct path to the headphones
    // (audio_engine.cpp waitForDirectLocked). Still waiting at 2s: a "monitor-waiting" report
    // with everything playing on the phone and in the page right then, i.e. who holds the
    // headset. The "monitor" report goes once the engine has opened (directWaitMs set).
    const opened = Date.now();
    let checks = 0;
    let waitingSent = false;
    const report = setInterval(() => {
      checks++;
      NativeAudio.getInfo()
        .then((info) => {
          const waited = Number(info.directWaitMs ?? 0);
          if (waited < 0) {
            if (!waitingSent && checks >= 2) {
              waitingSent = true;
              sendAudioDiagnostics("monitor-waiting", pageAudioReport());
            }
            if (checks < 40) return;
          } else if (checks < 3) {
            return; // the streams' figures settle in their first seconds
          }
          clearInterval(report);
          sendAudioDiagnostics("monitor", pageAudioReport());
        })
        .catch(() => clearInterval(report));
    }, 1000);
    let stopped = false;
    return {
      resume: () => {},
      dispose: () => {
        if (stopped) return;
        stopped = true;
        clearInterval(report);
        const seconds = Math.round((Date.now() - opened) / 1000);
        const last =
          seconds > 5 ? sendAudioDiagnostics("monitor-end", { seconds }) : Promise.resolve();
        last.finally(() => NativeAudio.stop().catch(() => {}));
      },
    };
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: constraints });
  const track = stream.getAudioTracks()[0];
  if (onEnded) track?.addEventListener("ended", onEnded);
  const monitor = startLiveMonitor(stream);
  return {
    resume: monitor.resume,
    dispose: () => {
      if (onEnded) track?.removeEventListener("ended", onEnded);
      monitor.dispose();
      stream.getTracks().forEach((t) => t.stop());
    },
  };
}

/** Starts monitoring `stream` (a capture of its own, never the recorder's track — see record.tsx)
 * into the headphones. The caller owns the stream and stops it after dispose(). */
export function startLiveMonitor(stream: MediaStream): LiveMonitor {
  let disposed = false;
  let ctx: AudioContext | undefined;
  let watch: ReturnType<typeof setInterval> | undefined;

  const build = () => {
    // `latencyHint: "interactive"` is a broadly-safe preset the browser picks to cover any kind
    // of app; passing an explicit `0` instead is the spec's own escape hatch for exactly this case
    // — it asks the platform for the smallest render buffer it's actually willing to hand a page,
    // not a generic safety margin, and on Chrome/Android in particular that's a materially smaller
    // buffer than "interactive" lands on.
    //
    // No explicit sampleRate either: the context then runs at the native rate of the device it
    // plays through. An earlier version matched the context to the mic track's rate instead, which
    // moved the resample to the output side wherever the two differ — and on Android a stream
    // that isn't at the device's native rate can't use the low-latency fast-mixer path at all,
    // which costs far more than the few-sample converter Web Audio runs on the input side instead.
    //
    // Deliberately no sinkId/setSinkId: the output stays on the system's default media route,
    // which already is the plugged-in headphones. The named devices Chrome for Android lists
    // ("Wired headset", "Bluetooth", ...) are its *call* routes; pinning the monitor to one (tried
    // twice) didn't shorten the delay at all, and put playback on the phone-call path — call
    // volume, voice processing, and narrowband SCO audio on Bluetooth.
    if (watch) clearInterval(watch);
    ctx?.close().catch(() => {});
    const c = new AudioContext({ latencyHint: 0 });
    ctx = c;
    c.resume().catch(() => {});
    // [fresh mic source -> 8ms fade] -> volume -> soft limiter -> headphones. Nothing else: the
    // voice isn't processed live at all (see the top of this file). The limiter is a per-sample
    // lookup with no buffering, so the path adds no delay of its own.
    const gain = c.createGain();
    gain.gain.value = MONITOR_GAIN;
    const limiter = c.createWaveShaper();
    limiter.curve = monitorLimiterCurve();
    limiter.oversample = "none";
    gain.connect(limiter).connect(c.destination);
    const meter = c.createAnalyser();
    meter.fftSize = 512;
    const buf = new Float32Array(meter.fftSize);

    let current: { src: MediaStreamAudioSourceNode; fade: GainNode } | undefined;
    const swapSource = () => {
      const src = c.createMediaStreamSource(stream);
      const fade = c.createGain();
      const t = c.currentTime;
      fade.gain.setValueAtTime(current ? 0 : 1, t);
      if (current) fade.gain.linearRampToValueAtTime(1, t + 0.008);
      src.connect(fade).connect(gain);
      src.connect(meter);
      const old = current;
      current = { src, fade };
      if (old) {
        old.fade.gain.setValueAtTime(1, t);
        old.fade.gain.linearRampToValueAtTime(0, t + 0.008);
        setTimeout(() => {
          old.src.disconnect();
          old.fade.disconnect();
        }, 60);
      }
    };
    swapSource();

    // Lowest output latency this context has reported; growth past it means the platform
    // enlarged the output buffer after underruns.
    let bestOut = Infinity;
    let grownChecks = 0;
    let quietMs = 0;
    let lastSwap = performance.now();
    let swappedSinceRunning = false;
    // A rebuild at most every 10s, so a jittery latency estimate can't keep tearing it down.
    const builtAt = performance.now();
    watch = setInterval(() => {
      if (disposed || c.state !== "running") return;
      // The first source was created before the context was running, so its FIFO may have
      // filled while nothing pulled — swap it out as soon as the output is actually playing.
      if (!swappedSinceRunning) {
        swappedSinceRunning = true;
        swapSource();
        lastSwap = performance.now();
        return;
      }
      meter.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      quietMs = Math.sqrt(sum / buf.length) < MONITOR_QUIET_RMS ? quietMs + 100 : 0;
      const now = performance.now();
      if (quietMs >= 200 && now - lastSwap > 1500) {
        swapSource();
        lastSwap = now;
      }
      const out = c.baseLatency + (c.outputLatency || 0);
      if (out > 0) {
        bestOut = Math.min(bestOut, out);
        grownChecks = out > bestOut + 0.012 ? grownChecks + 1 : 0;
        // Rebuild only while quiet, too — a fresh context costs ~100ms of silence to start.
        if (grownChecks >= 5 && quietMs >= 200 && now - builtAt > 10000) build();
      }
    }, 100);
  };

  build();

  return {
    resume: () => {
      ctx?.resume().catch(() => {});
    },
    dispose: () => {
      disposed = true;
      if (watch) clearInterval(watch);
      ctx?.close().catch(() => {});
    },
  };
}
