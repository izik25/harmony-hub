/**
 * Moves a whole backing track to another key, same tempo: a WSOLA time-stretch by the pitch ratio,
 * then a resample back to the original length (the method SoundTouch uses).
 *
 * The plain grain shifter this replaces read every grain from the source at the grain's own
 * position. Whatever the ratio, that puts out the source's own frequencies plus copies a grain
 * rate apart — f + m/hop — so anything below ~f·(r−1) < 1/(2·hop) kept its pitch: at +2 semitones
 * with 23ms grains that was everything under ~360Hz, the bass and the chords that say which key
 * the song is in. A take sung in the new key came out over a backing still in the old one.
 *
 * WSOLA instead copies the source in sequences of ~40ms, each started where the waveform best
 * continues the one before it (found by cross-correlation), with only a short crossfade at each
 * seam — so the stretched audio stays continuous and periodic at every frequency, and a drum hit
 * is copied once instead of being smeared across overlapping grains. Resampling then moves every
 * frequency by exactly the ratio.
 */

// Tuned on a drum-and-bass beat at +2 and −3 semitones (2026-12-17): every bass note lands on its
// new note, and the hits stay within ~5ms of where they were. Longer sequences or a wider seek
// let the seams drift the beat by up to 35ms going down in key.
/** A sequence copied as is: a couple of periods of a low bass note, short enough to keep the hits
 * on time. */
const SEQUENCE_SECONDS = 0.04;
/** The crossfade at each seam. */
const OVERLAP_SECONDS = 0.008;
/** How far a sequence may move from its nominal place to line up with the previous one. */
const SEEK_SECONDS = 0.006;
/** The seam search runs on a ~6kHz copy (bass to the low mids is what has to line up). */
const GUIDE_RATE = 6000;

type Plan = { points: Int32Array; sequence: number; overlap: number; step: number };

/** Where each sequence is read from for a stretch by `stretch` (output ≈ input × stretch), chosen
 * on the mono sum so every channel is cut at the same places. */
function plan(channels: Float32Array[], sampleRate: number, stretch: number): Plan {
  const n = channels[0].length;
  const sequence = Math.round(sampleRate * SEQUENCE_SECONDS);
  const overlap = Math.round(sampleRate * OVERLAP_SECONDS);
  const step = sequence - overlap;
  const D = Math.max(1, Math.round(sampleRate / GUIDE_RATE));
  const guideLen = Math.ceil(n / D);
  const guide = new Float32Array(guideLen);
  for (let i = 0; i < guideLen; i++) {
    let s = 0;
    const end = Math.min(n, (i + 1) * D);
    for (let j = i * D; j < end; j++) for (const ch of channels) s += ch[j];
    guide[i] = s;
  }
  const mono = (i: number) => {
    let s = 0;
    for (const ch of channels) s += ch[i];
    return s;
  };
  const gSeek = Math.max(1, Math.floor(Math.round(sampleRate * SEEK_SECONDS) / D));
  const gLen = Math.max(8, Math.floor(overlap / D));
  const count = Math.max(1, Math.ceil((n * stretch) / step) + 1);
  const points = new Int32Array(count);
  let prev = 0;
  for (let k = 1; k < count; k++) {
    const nominal = Math.round((k * step) / stretch);
    // What the previous sequence fades out with: the seam should continue it.
    const target = prev + step;
    let best = Math.min(nominal, Math.max(0, n - 1));
    if (target + overlap < n && nominal + sequence < n) {
      const gt = Math.floor(target / D);
      let tEnergy = 0;
      for (let j = 0; j < gLen; j++) tEnergy += guide[gt + j] * guide[gt + j];
      if (tEnergy > 1e-9) {
        // Coarse search on the guide…
        const gNom = Math.floor(nominal / D);
        let bestScore = -Infinity;
        let bestG = gNom;
        for (let d = -gSeek; d <= gSeek; d++) {
          const c = gNom + d;
          if (c < 0 || c + gLen >= guideLen) continue;
          let dot = 0;
          let e = 0;
          for (let j = 0; j < gLen; j++) {
            const v = guide[c + j];
            dot += guide[gt + j] * v;
            e += v * v;
          }
          const score = dot / Math.sqrt(e + 1e-12);
          if (score > bestScore) {
            bestScore = score;
            bestG = c;
          }
        }
        // …then to the sample at full rate, around it.
        best = bestG * D;
        let fineScore = -Infinity;
        for (let d = -D; d <= D; d++) {
          const c = bestG * D + d;
          if (c < 0 || c + overlap >= n) continue;
          let dot = 0;
          let e = 0;
          for (let j = 0; j < overlap; j += 2) {
            const v = mono(c + j);
            dot += mono(target + j) * v;
            e += v * v;
          }
          const score = dot / Math.sqrt(e + 1e-12);
          if (score > fineScore) {
            fineScore = score;
            best = c;
          }
        }
      }
    }
    points[k] = best;
    prev = best;
  }
  return { points, sequence, overlap, step };
}

/** 4th-order Butterworth low-pass, in place — keeps what resampling up in pitch would fold back
 * from above the new Nyquist. */
function lowpassInPlace(x: Float32Array, sampleRate: number, cutoff: number): void {
  for (const q of [0.5412, 1.3066]) {
    const w0 = (2 * Math.PI * cutoff) / sampleRate;
    const alpha = Math.sin(w0) / (2 * q);
    const cos = Math.cos(w0);
    const a0 = 1 + alpha;
    const b0 = (1 - cos) / 2 / a0;
    const b1 = (1 - cos) / a0;
    const b2 = b0;
    const a1 = (-2 * cos) / a0;
    const a2 = (1 - alpha) / a0;
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const x0 = x[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x0;
      y2 = y1;
      y1 = y0;
      x[i] = y0;
    }
  }
}

/** Every channel moved by `semitones`, same length and tempo. */
export function shiftChannelsSemitones(
  channels: Float32Array[],
  sampleRate: number,
  semitones: number,
): Float32Array[] {
  if (semitones === 0 || channels.length === 0 || channels[0].length === 0) return channels;
  const ratio = 2 ** (semitones / 12);
  const n = channels[0].length;
  const { points, sequence, overlap, step } = plan(channels, sampleRate, ratio);
  const stretchedLen = points.length * step + overlap;
  return channels.map((input) => {
    const stretched = new Float32Array(stretchedLen);
    for (let k = 0; k < points.length; k++) {
      const src = points[k];
      const out = k * step;
      for (let j = 0; j < sequence; j++) {
        const i = src + j;
        if (i >= n) break;
        // Linear crossfades at the seams sum to exactly 1 with the neighbour's.
        const g =
          j < overlap && k > 0
            ? (j + 0.5) / overlap
            : j >= sequence - overlap
              ? (sequence - j - 0.5) / overlap
              : 1;
        stretched[out + j] += input[i] * g;
      }
    }
    if (ratio > 1) lowpassInPlace(stretched, sampleRate, (0.92 * sampleRate) / (2 * ratio));
    // Read back at `ratio` speed: the stretched copy back to the original length, every frequency
    // moved by the ratio. Cubic (Catmull-Rom) interpolation.
    const output = new Float32Array(n);
    const last = stretchedLen - 1;
    for (let i = 0; i < n; i++) {
      const x = i * ratio;
      const i1 = Math.floor(x);
      const f = x - i1;
      const y0 = stretched[Math.max(0, i1 - 1)];
      const y1 = stretched[Math.min(last, i1)];
      const y2 = stretched[Math.min(last, i1 + 1)];
      const y3 = stretched[Math.min(last, i1 + 2)];
      output[i] =
        y1 +
        0.5 * f * (y2 - y0 + f * (2 * y0 - 5 * y1 + 4 * y2 - y3 + f * (3 * (y1 - y2) + y3 - y0)));
    }
    return output;
  });
}
