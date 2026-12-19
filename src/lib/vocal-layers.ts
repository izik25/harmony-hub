import {
  analyzeSignal,
  applyNoiseGate,
  noiseGateThresholdFor,
  prepareStems,
} from "./mix-recording";
import {
  analyzePitchOffThread,
  applyPitchCorrectionOffThread,
  type ScaleMap,
} from "./pitch-correct";
import { pitchStrengthFor } from "./auto-master";
import type { CapturedLayer } from "./layer-capture";

/**
 * Turning a raw vocal layer (vocal-layer-types.ts) into what Studio mixes: the same cleanup the
 * lead take gets, tuned to the same song, placed on the take's timeline.
 */

export type ProcessedLayer = {
  /** Mono, on the layer's own timeline (sample 0 = the layer's startSeconds). */
  audio: AudioBuffer;
  /** Gain-staging trim to −18 dBFS on its loud passages (see vocal-chain.ts). */
  trimDb: number;
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

async function resample(buffer: AudioBuffer, sampleRate: number): Promise<AudioBuffer> {
  if (buffer.sampleRate === sampleRate) return buffer;
  const length = Math.max(1, Math.round((buffer.length * sampleRate) / buffer.sampleRate));
  const ctx = new OfflineAudioContext(1, length, sampleRate);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  source.start(0);
  return ctx.startRendering();
}

/** The take's song notes (takeScaleMap in studio.tsx) moved onto a layer's own timeline. */
function shiftScaleMap(map: ScaleMap | undefined, startSeconds: number): ScaleMap | undefined {
  return map?.map(({ start, scale }) => ({ start: start - startSeconds, scale }));
}

/**
 * Cleans and tunes a raw layer recording: the room taken out from under the voice (the same
 * band-limit and spectral noise reduction as the lead, prepareStems), the gaps gated unless the
 * recording is already studio-quiet, and every note tuned phrase by phrase to the song's own
 * scale — the lead's "auto" strength, which leaves a take with little sustained pitch (spoken
 * ad-libs, shouts) untouched. Stacked voices make every one of these problems add up, so a layer
 * gets them all, always.
 */
export async function processLayer(
  blob: Blob,
  {
    sampleRate,
    startSeconds,
    scaleMap,
    referenceA4,
  }: { sampleRate: number; startSeconds: number; scaleMap?: ScaleMap; referenceA4: number },
): Promise<ProcessedLayer> {
  const { vocal } = await prepareStems(blob, null, { finish: false });
  const audio = await resample(vocal, sampleRate);
  const before = analyzeSignal(audio);
  const quiet = before.noiseFloorDb <= -42 && before.vocalLevelDb - before.noiseFloorDb >= 20;
  if (!quiet) applyNoiseGate(audio, noiseGateThresholdFor(before));
  const map = shiftScaleMap(scaleMap, startSeconds);
  const strength = pitchStrengthFor(await analyzePitchOffThread(audio, map, referenceA4));
  if (strength !== 0) await applyPitchCorrectionOffThread(audio, strength, map, referenceA4);
  const trimDb = Math.round(clamp(-18 - analyzeSignal(audio).vocalLevelDb, -24, 24) * 10) / 10;
  return { audio, trimDb };
}

/** The layer on the take's timeline: `takeLength` samples, the layer from startSeconds on, silence
 * around it (anything before the take's start or past its end is cut). */
export function placeLayer(audio: AudioBuffer, startSeconds: number, takeLength: number) {
  const placed = new AudioBuffer({
    length: Math.max(1, takeLength),
    numberOfChannels: 1,
    sampleRate: audio.sampleRate,
  });
  const offset = Math.round(startSeconds * audio.sampleRate);
  const src = audio.getChannelData(0);
  const from = Math.max(0, -offset);
  const to = Math.min(src.length, takeLength - offset);
  if (to > from) placed.getChannelData(0).set(src.subarray(from, to), offset + from);
  return placed;
}

const HOP_SECONDS = 0.005;
const MAX_SHIFT_SECONDS = 0.25;
/** Below this the two onset patterns don't match well enough to trust (an ad-lib-like part, or
 * the lead silent there) — the layer then stays where the measured latency put it. */
const MIN_CORRELATION = 0.3;

/** Where sung syllables start: the rise in log energy every 5ms, with anything 50dB under the
 * loudest frame treated as silence so room noise doesn't vote. */
function onsetEnvelope(data: Float32Array, from: number, frames: number, hop: number) {
  const win = hop * 4;
  const energy = new Float64Array(frames);
  let peak = -200;
  for (let k = 0; k < frames; k++) {
    const s0 = from + k * hop;
    let sum = 0;
    let n = 0;
    for (let i = s0; i < s0 + win; i++) {
      if (i >= 0 && i < data.length) sum += data[i] * data[i];
      n++;
    }
    energy[k] = 10 * Math.log10(sum / n + 1e-12);
    if (energy[k] > peak) peak = energy[k];
  }
  const onset = new Float64Array(frames);
  for (let k = 1; k < frames; k++) {
    const a = Math.max(energy[k - 1], peak - 50);
    const b = Math.max(energy[k], peak - 50);
    onset[k] = Math.max(0, b - a);
  }
  return onset;
}

/**
 * How much later (seconds, negative = earlier) a double or harmony should sit to land on the lead:
 * the layer's syllable onsets cross-correlated against the lead's over ±250ms. It's sung to the
 * same words in the same rhythm, so the onsets line up at one clear lag — whatever the measured
 * latency got wrong (Bluetooth headphones misreport theirs) comes out here. 0 when the match isn't
 * clear.
 */
export function alignToLead(
  layer: Float32Array,
  lead: Float32Array,
  startSeconds: number,
  sampleRate: number,
): number {
  const hop = Math.max(1, Math.round(sampleRate * HOP_SECONDS));
  const maxLag = Math.round(MAX_SHIFT_SECONDS / HOP_SECONDS);
  const frames = Math.floor(layer.length / hop);
  if (frames < 2 * maxLag) return 0;
  const layerOnsets = onsetEnvelope(layer, 0, frames, hop);
  const leadStart = Math.round(startSeconds * sampleRate) - maxLag * hop;
  const leadOnsets = onsetEnvelope(lead, leadStart, frames + 2 * maxLag, hop);

  const correlationAt = (lag: number) => {
    let sab = 0;
    let saa = 0;
    let sbb = 0;
    let sa = 0;
    let sb = 0;
    for (let k = 0; k < frames; k++) {
      const a = layerOnsets[k];
      const b = leadOnsets[k + lag + maxLag];
      sab += a * b;
      saa += a * a;
      sbb += b * b;
      sa += a;
      sb += b;
    }
    const cov = sab - (sa * sb) / frames;
    const va = saa - (sa * sa) / frames;
    const vb = sbb - (sb * sb) / frames;
    return va > 0 && vb > 0 ? cov / Math.sqrt(va * vb) : 0;
  };
  const curve: number[] = [];
  let best = 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const r = correlationAt(lag);
    curve.push(r);
    if (r > curve[best]) best = curve.length - 1;
  }
  if (curve[best] < MIN_CORRELATION) return 0;
  // Parabolic interpolation between the frames around the peak, for sub-5ms placement.
  let fine = best;
  if (best > 0 && best < curve.length - 1) {
    const [l, c, r] = [curve[best - 1], curve[best], curve[best + 1]];
    const denom = l - 2 * c + r;
    if (denom < 0) fine = best + clamp((0.5 * (l - r)) / denom, -0.5, 0.5);
  }
  return ((fine - maxLag) * hop) / sampleRate;
}

/**
 * Turns a mic capture into a layer recording on the take's timeline. `playStart` is the context
 * time the take started playing from `fromSeconds` (at normal speed): a sample captured at context
 * time T was sung to what left the speaker outputLatency earlier, and reached the capture
 * inputLatency after it was sung. Everything before the playback started is dropped.
 */
export function captureToTakeTimeline(
  capture: CapturedLayer,
  {
    playStart,
    fromSeconds,
    outputLatency,
  }: {
    playStart: number;
    fromSeconds: number;
    outputLatency: number;
  },
): { data: Float32Array<ArrayBuffer>; startSeconds: number } {
  const takeTimeOfFirst =
    fromSeconds + (capture.startTime - playStart) - outputLatency - capture.inputLatency;
  const skip = Math.max(0, Math.round((fromSeconds - takeTimeOfFirst) * capture.sampleRate));
  return {
    data: capture.data.slice(Math.min(skip, capture.data.length)),
    startSeconds: takeTimeOfFirst + skip / capture.sampleRate,
  };
}
