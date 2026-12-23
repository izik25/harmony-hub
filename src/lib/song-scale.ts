/**
 * The notes a playback is built on, measured once per karaoke track (scripts/measure-karaoke-keys.ts)
 * and stored with it, so pitch correction always knows where to aim instead of guessing a key from
 * the backing every time a take is mastered.
 *
 * Not a major/minor template: the songs here (Mizrahi, Israeli pop) lean on notes outside those —
 * a raised 7th, a raised 3rd over the dominant, Hijaz turns — and a template sent 8-14% of sung
 * notes a semitone away from what was sung (see targetNoteFreq). Instead it reads which pitch
 * classes the music actually plays: the song's core (the notes it keeps returning to) everywhere,
 * plus whatever else the music plays in each stretch, section by section.
 *
 * Pure (no AudioBuffer, no DOM), so it runs the same in Node and in the browser.
 */
import { fft, hann, NOTE_NAMES } from "./song-analysis";

export type SongScale = {
  /** The playback's tuning against A440, cents (−50..50). */
  tuningCents: number;
  /** For display only — the key name a musician would give it (Krumhansl-Kessler fit). */
  tonic: number;
  mode: "major" | "minor";
  /** Pitch classes (C = 0) the song is built on, played through most of it. */
  scale: number[];
  /** [start, pitch classes] in playback seconds: the core plus what the music plays in that
   * stretch. Sorted by start; the first starts at 0 and each runs until the next. */
  sections: [number, number[]][];
};

/** Blocks the song is read in, seconds — about a bar. */
const BLOCK_SEC = 2;
/** A pitch class counts as played in a block from this share of the block's strongest one. */
const IN_USE_OF_MAX = 0.3;
/** A pitch class played in at least this share of the song's blocks is part of its core. Checked
 * against what's actually sung (2026-12-23): on the 29 takes in production, 92% of steadily sung
 * notes sit in the core and its sections, and what's left is scattered from take to take (missed
 * notes), not one note the melody keeps using. Notes under this line (a piano playback's 15-18%)
 * were barely sung, so letting them in would only give a note sung between two a wrong target. */
const CORE_PRESENCE = 0.2;
/** A note outside the core joins a stretch only when the music plays it this strongly there
 * (share of the block's strongest pitch class) and in a neighboring block too, a chord held for
 * more than a bar. At IN_USE_OF_MAX with no hold, passing tones, slides and overtones let 9-12
 * notes into whole stretches of some songs (39% of one), where tuning is then barely more than
 * the nearest semitone. */
const EXTRA_OF_MAX = 0.5;
/** Peaks further than this from the playback's own semitone grid are drums, noise or slides, not
 * notes. Semitones. */
const MAX_PEAK_DEVIATION = 0.3;
/** Harmonic numbers whose pitch class differs from the fundamental's — 3 and 6 land a fifth up,
 * 5 and 10 a major third, 7 a flat seventh, 9 a whole tone. A peak at one of those over a lower
 * note's peak is mostly that note's overtone, not a note of its own. */
const OVERTONES = [3, 5, 6, 7, 9, 10];
const OVERTONE_WEIGHT = 0.25;

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

type Peak = { hz: number; mag: number };

function pearson(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

/** Spectral peaks of every frame, 70Hz-2.1kHz (where notes' fundamentals and low harmonics sit). */
function framePeaks(data: Float32Array, sampleRate: number) {
  let size = 1024;
  while (size < sampleRate * 0.37) size <<= 1; // ~370ms: a bin is under a semitone at 70Hz
  const hop = size >> 2;
  const window = hann(size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const mag = new Float64Array(size >> 1);
  const binHz = sampleRate / size;
  const lo = Math.max(3, Math.floor(70 / binHz));
  const hi = Math.min((size >> 1) - 3, Math.ceil(2100 / binHz));
  const frames: { time: number; energy: number; peaks: Peak[] }[] = [];
  for (let start = 0; start + size <= data.length; start += hop) {
    let energy = 0;
    for (let i = 0; i < size; i++) {
      const v = data[start + i];
      energy += v * v;
      re[i] = v * window[i];
      im[i] = 0;
    }
    fft(re, im);
    let max = 0;
    for (let k = 0; k < mag.length; k++) {
      mag[k] = Math.hypot(re[k], im[k]);
      if (k >= lo && k <= hi && mag[k] > max) max = mag[k];
    }
    const peaks: Peak[] = [];
    if (max > 0) {
      for (let k = lo; k <= hi; k++) {
        const m = mag[k];
        if (m < max * 0.02 || m <= mag[k - 1] || m < mag[k + 1] || m < mag[k - 2] || m < mag[k + 2])
          continue;
        // Stands out from its neighborhood (about a semitone each side) — not just a ripple on a
        // broad hump of noise.
        const w = Math.max(3, Math.round(k * 0.06));
        let sum = 0;
        let count = 0;
        for (let j = Math.max(1, k - w); j <= Math.min(mag.length - 1, k + w); j++) {
          sum += mag[j];
          count++;
        }
        if (m < 2 * (sum / count)) continue;
        const a = Math.log(mag[k - 1] + 1e-12);
        const b = Math.log(m + 1e-12);
        const c = Math.log(mag[k + 1] + 1e-12);
        const denom = a - 2 * b + c;
        const delta = denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / denom)) : 0;
        peaks.push({ hz: (k + delta) * binHz, mag: m });
      }
    }
    frames.push({ time: (start + size / 2) / sampleRate, energy: energy / size, peaks });
  }
  return frames;
}

/** Where the music sits against the A440 grid: every peak's distance from its nearest semitone,
 * averaged on a circle (+49 and −49 cents are 2 cents apart), weighted by magnitude. */
function tuningOf(frames: { peaks: Peak[] }[]): number {
  let sin = 0;
  let cos = 0;
  for (const frame of frames) {
    for (const p of frame.peaks) {
      const semis = 12 * Math.log2(p.hz / 440);
      const angle = 2 * Math.PI * (semis - Math.round(semis));
      sin += p.mag * Math.sin(angle);
      cos += p.mag * Math.cos(angle);
    }
  }
  return sin === 0 && cos === 0 ? 0 : (Math.atan2(sin, cos) / (2 * Math.PI)) * 100;
}

/** What each pitch class weighs in one frame: peaks on the playback's grid, overtones of a lower
 * note's peak mostly discounted, amplitude compressed so a loud bass doesn't drown the melody. */
function frameChroma(peaks: Peak[], referenceA4: number, out: Float64Array) {
  for (const p of peaks) {
    const semis = 12 * Math.log2(p.hz / referenceA4);
    const nearest = Math.round(semis);
    if (Math.abs(semis - nearest) > MAX_PEAK_DEVIATION) continue;
    let weight = Math.sqrt(p.mag);
    for (const q of peaks) {
      if (q.hz >= p.hz) break; // peaks are in ascending frequency
      if (q.mag < 0.3 * p.mag) continue;
      const ratio = p.hz / q.hz;
      if (OVERTONES.some((h) => Math.abs(12 * Math.log2(ratio / h)) < 0.3)) {
        weight *= OVERTONE_WEIGHT;
        break;
      }
    }
    out[(((nearest + 9) % 12) + 12) % 12] += weight;
  }
}

export type ScaleMeasurement = SongScale & {
  /** Per pitch class: share of the song's blocks it's played in — for checking a result by eye. */
  presence: number[];
};

/** Measures a playback (mono samples). null when there's too little tonal music to tell. */
export function measureSongScale(data: Float32Array, sampleRate: number): ScaleMeasurement | null {
  const frames = framePeaks(data, sampleRate);
  if (frames.length === 0) return null;
  const tuningCents = tuningOf(frames);
  const referenceA4 = 440 * 2 ** (tuningCents / 1200);

  // Frames well below the song's loud passages are intro silence, fades and gaps.
  const energies = frames.map((f) => f.energy).sort((a, b) => a - b);
  const loud = energies[Math.floor(energies.length * 0.9)];
  const blockCount = Math.ceil(frames[frames.length - 1].time / BLOCK_SEC) + 1;
  const blocks = Array.from({ length: blockCount }, () => new Float64Array(12));
  const blockFrames = new Int32Array(blockCount);
  for (const frame of frames) {
    if (frame.energy < loud * 1e-3) continue; // −30dB under the loud passages
    const b = Math.floor(frame.time / BLOCK_SEC);
    frameChroma(frame.peaks, referenceA4, blocks[b]);
    blockFrames[b]++;
  }

  // Which pitch classes each block plays.
  const inUse: (Set<number> | null)[] = blocks.map((chroma, b) => {
    const max = Math.max(...chroma);
    if (blockFrames[b] < 3 || max <= 0) return null;
    const set = new Set<number>();
    for (let pc = 0; pc < 12; pc++) if (chroma[pc] >= IN_USE_OF_MAX * max) set.add(pc);
    return set;
  });
  const active = inUse.filter((s): s is Set<number> => s != null);
  if (active.length < 5) return null;
  const presence = Array.from(
    { length: 12 },
    (_, pc) => active.filter((s) => s.has(pc)).length / active.length,
  );
  const core = presence.flatMap((p, pc) => (p >= CORE_PRESENCE ? [pc] : []));

  // Notes outside the core a block plays strongly (EXTRA_OF_MAX) and that its neighbor plays too.
  const extras = blocks.map((chroma, b) => {
    const set = new Set<number>();
    const max = Math.max(...chroma);
    if (!inUse[b] || max <= 0) return set;
    for (let pc = 0; pc < 12; pc++) {
      if (core.includes(pc) || chroma[pc] < EXTRA_OF_MAX * max) continue;
      if (inUse[b - 1]?.has(pc) || inUse[b + 1]?.has(pc)) set.add(pc);
    }
    return set;
  });
  // Each block's notes: the core plus those extras from it or a neighbor (a bar either side — a
  // chord's notes are sung around it, not just under it).
  const blockScales = inUse.map((_, b) => {
    const set = new Set(core);
    for (let j = Math.max(0, b - 1); j <= Math.min(blockCount - 1, b + 1); j++) {
      for (const pc of extras[j]) set.add(pc);
    }
    return [...set].sort((x, y) => x - y);
  });
  const sections: [number, number[]][] = [];
  for (const [b, scale] of blockScales.entries()) {
    const last = sections[sections.length - 1];
    if (last && last[1].join() === scale.join()) continue;
    sections.push([b * BLOCK_SEC, scale]);
  }

  const total = new Float64Array(12);
  for (const chroma of blocks) {
    const sum = chroma.reduce((a, v) => a + v, 0);
    if (sum > 0) for (let pc = 0; pc < 12; pc++) total[pc] += chroma[pc] / sum;
  }
  // The key name, for display only: the Krumhansl-Kessler fit names the note the song centers on.
  // Checked against the notes (2026-12-23): a song centered on G with A♭ in it is G Phrygian, which
  // is how much of this music goes, so "G minor" is the right name and not a contradiction.
  let best = { tonic: 0, mode: "major" as "major" | "minor", r: -Infinity };
  for (let tonic = 0; tonic < 12; tonic++) {
    const rotated = Array.from({ length: 12 }, (_, i) => total[(i + tonic) % 12]);
    const major = pearson(rotated, MAJOR_PROFILE);
    const minor = pearson(rotated, MINOR_PROFILE);
    if (major > best.r) best = { tonic, mode: "major", r: major };
    if (minor > best.r) best = { tonic, mode: "minor", r: minor };
  }

  return {
    tuningCents: Math.round(tuningCents * 10) / 10,
    tonic: best.tonic,
    mode: best.mode,
    scale: core,
    sections,
    presence: presence.map((p) => Math.round(p * 100) / 100),
  };
}

export function scaleNames(scale: readonly number[]): string {
  return scale.map((pc) => NOTE_NAMES[pc]).join(" ");
}
