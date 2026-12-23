/**
 * Lines a camera take's video up with the vocal the Android app recorded natively.
 *
 * In the app a camera take is two recordings: the page's MediaRecorder films the selfie (with the
 * browser's own capture of the mic as its sound) and the native engine records the vocal that's
 * actually used (native-audio.ts). Studio plays the two on one timeline, so they have to start at
 * the same instant, and they don't quite: each starts from its own call, tens of milliseconds
 * apart. Both hold the same voice from the same mic, though, so the offset is found exactly by
 * cross-correlating them (GCC-PHAT), and the vocal is shifted onto the video's timeline.
 */
import { audioBufferToWavBlob } from "@/lib/wav-encoder";

const RATE = 8000;
const WINDOW_SECONDS = 30;
const MAX_LAG_SECONDS = 1;

async function decodeMono(blob: Blob, rate: number): Promise<Float32Array> {
  const ctx = new OfflineAudioContext(1, 1, rate);
  const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
  const n = Math.min(buf.length, Math.round(WINDOW_SECONDS * rate));
  const out = new Float32Array(n);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < n; i++) out[i] += d[i] / buf.numberOfChannels;
  }
  return out;
}

function fft(re: Float64Array, im: Float64Array, inverse: boolean) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cRe = 1;
      let cIm = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const bRe = re[b] * cRe - im[b] * cIm;
        const bIm = re[b] * cIm + im[b] * cRe;
        re[b] = re[a] - bRe;
        im[b] = im[a] - bIm;
        re[a] += bRe;
        im[a] += bIm;
        const next = cRe * wRe - cIm * wIm;
        cIm = cRe * wIm + cIm * wRe;
        cRe = next;
      }
    }
  }
}

/**
 * Seconds by which the vocal starts ahead of the video (its first `d` seconds come before the
 * video's first frame; negative: it starts after). Null when the two don't line up with
 * confidence (the video's own sound was silent, say).
 */
export async function measureVocalLead(video: Blob, vocal: Blob): Promise<number | null> {
  const [x, y] = await Promise.all([decodeMono(video, RATE), decodeMono(vocal, RATE)]);
  const len = Math.min(x.length, y.length);
  if (len < RATE * 2) return null;
  let n = 1;
  while (n < 2 * len) n <<= 1;
  const xRe = new Float64Array(n);
  const xIm = new Float64Array(n);
  const yRe = new Float64Array(n);
  const yIm = new Float64Array(n);
  for (let i = 0; i < len; i++) {
    xRe[i] = x[i];
    yRe[i] = y[i];
  }
  fft(xRe, xIm, false);
  fft(yRe, yIm, false);
  // conj(X) * Y, whitened (PHAT): only the phase is kept, so the peak is sharp whatever the two
  // captures' levels and tone.
  for (let k = 0; k < n; k++) {
    const re = xRe[k] * yRe[k] + xIm[k] * yIm[k];
    const im = xRe[k] * yIm[k] - xIm[k] * yRe[k];
    const mag = Math.hypot(re, im) || 1;
    xRe[k] = re / mag;
    xIm[k] = im / mag;
  }
  fft(xRe, xIm, true);
  // r[k] peaks where y[t + k] = x[t]: the vocal holds k extra samples before the video's start.
  const maxLag = Math.round(MAX_LAG_SECONDS * RATE);
  let best = 0;
  let bestLag = 0;
  let sum = 0;
  let count = 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const v = xRe[(lag + n) % n];
    sum += v * v;
    count++;
    if (v > best) {
      best = v;
      bestLag = lag;
    }
  }
  const rms = Math.sqrt(sum / count) || 1;
  if (best < 8 * rms) return null;
  return bestLag / RATE;
}

/** The vocal with its first `seconds` dropped (or, negative, that much silence put in front). */
export async function shiftVocal(vocal: Blob, seconds: number): Promise<Blob> {
  const ctx = new OfflineAudioContext(1, 1, 48000);
  const src = await ctx.decodeAudioData(await vocal.arrayBuffer());
  const rate = src.sampleRate;
  const shift = Math.round(seconds * rate);
  const length = Math.max(1, src.length - shift);
  const out = new AudioBuffer({ length, numberOfChannels: 1, sampleRate: rate });
  const from = src.getChannelData(0);
  const to = out.getChannelData(0);
  if (shift >= 0) to.set(from.subarray(shift));
  else to.set(from.subarray(0, length + shift), -shift);
  return audioBufferToWavBlob(out, 16);
}
