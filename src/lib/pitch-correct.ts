// Real pitch detection + correction — the engine behind studio.tsx's "Autotune" slider and AI
// mastering's automatic tuning. A live Tone.PitchShift can only apply one fixed shift to the whole
// signal, so this works offline on the loaded buffer instead: track the sung pitch (YIN), split it
// into notes the way a pitch editor does, move each note's center toward its target and pull in
// slow drift while leaving vibrato and note attacks as sung — or, at the top of the slider, snap
// everything flat for the robotic hard-tune effect (see shiftTrack) — then resynthesize with
// TD-PSOLA, which shifts pitch without moving the voice's formants (see psola). Only what was
// actually moved is resynthesized; everything else is the original signal, untouched. Studio bakes
// it in a beat after the slider stops moving, or immediately when AI mastering decides a take
// needs it.

import { shiftChannelsSemitones } from "./key-shift";

const MIN_HZ = 75; // under a low male singer's E2 (82Hz)
const MAX_HZ = 1000; // over a high soprano/falsetto's B5 (988Hz)
// YIN (de Cheveigné & Kawahara, 2002): the first lag whose normalized difference dips under this is
// the period — taking the first dip rather than the deepest is what keeps it from locking onto
// two or three periods (an octave or more too low).
const YIN_THRESHOLD = 0.15;
// No dip this deep anywhere: breath, a consonant or noise, not a note — left unvoiced rather than
// guessed at, since a wrong pitch there is what feeds a correction a bogus target.
const YIN_UNVOICED = 0.3;
// The coarse lag search runs on a 4x-decimated copy (sung pitch lives well under its Nyquist once
// low-passed), then only the lags around the winner are refined at full rate.
const DECIM = 4;

function hannWindow(size: number): Float32Array {
  // Periodic (denominator = size, not size-1) form: overlap-adding this at hop = size/2 sums to an
  // exact constant, so the reconstruction below never needs a separate normalization pass.
  const w = new Float32Array(size);
  for (let i = 0; i < size; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  return w;
}

/** Two cascaded one-pole low-passes. Detection runs on this copy: with the formants and sibilance
 * rolled off, a period's waveform repeats cleanly and its pitch-mark peaks don't jump between
 * formant ripples from one cycle to the next. */
function lowpass(data: Float32Array, sampleRate: number, hz: number): Float32Array {
  const a = 1 - Math.exp((-2 * Math.PI * hz) / sampleRate);
  const out = Float32Array.from(data);
  for (let pass = 0; pass < 2; pass++) {
    let y = 0;
    for (let i = 0; i < out.length; i++) {
      y += (out[i] - y) * a;
      out[i] = y;
    }
  }
  return out;
}

/**
 * Where a sung frequency should be pulled to. Without a scale, the nearest chromatic note. With
 * the song's scale (pitch classes, C = 0 — see song-analysis.ts), a frame whose nearest semitone
 * falls outside it is pulled to the closer note inside it, the way a key-set Auto-Tune or Voloco
 * does. The scale is the playback's own notes at that moment, chromatic extras included (see
 * below), so a note outside it is one the music isn't playing: an out-of-key semitone sung squarely
 * used to be kept as a "deliberate" chromatic note, but on a pitchy take that kept (and even
 * created) clashes — on the owner's 2026-12-23 take, 19% of the raw singing sat on out-of-key
 * semitones and the tuning raised it to 26%. Pulled into the scale, 5-6%.
 *
 * The scale is the playback's own notes at that point in the song (ScaleMap, measured once per
 * karaoke track by song-scale.ts), never a major/minor template guessed from the take: the songs
 * sung here (Mizrahi, Israeli pop) are full of notes outside major/minor — on the owner's takes a
 * quarter of the notes sat outside even the best-fitting one — and the template sent 8-14% of
 * notes a semitone away from what was sung (2026-12-03). Without a map (an original song over a
 * beat of the singer's own) it's the nearest semitone.
 */
export function targetNoteFreq(freq: number, scale?: readonly number[], referenceA4 = 440): number {
  const semitones = 12 * Math.log2(freq / referenceA4);
  const nearest = Math.round(semitones);
  const pitchClass = (n: number) => (((n + 9) % 12) + 12) % 12; // semitones from A4 → C = 0
  if (!scale || scale.includes(pitchClass(nearest))) {
    return referenceA4 * 2 ** (nearest / 12);
  }
  const candidates = [nearest - 1, nearest + 1].filter((n) => scale.includes(pitchClass(n)));
  if (candidates.length === 0) return referenceA4 * 2 ** (nearest / 12);
  const best = candidates.reduce((a, b) =>
    Math.abs(semitones - a) <= Math.abs(semitones - b) ? a : b,
  );
  return referenceA4 * 2 ** (best / 12);
}

function frameSizeFor(sampleRate: number): number {
  return Math.max(512, Math.floor(sampleRate * 0.023)); // ~23ms — a couple of periods even at 80Hz
}

/**
 * Silence floor for detection, relative to the take's own loud passages (20 dB under its
 * 90th-percentile frame RMS) instead of one absolute level — a model-cleaned or quietly recorded
 * take spends much of its singing under −40 dBFS and would otherwise read as unvoiced.
 */
function silenceFloorFor(data: Float32Array, frameSize: number, hop: number): number {
  const levels: number[] = [];
  for (let pos = 0; pos + frameSize <= data.length; pos += hop * 4) {
    let sum = 0;
    for (let i = pos; i < pos + frameSize; i++) sum += data[i] * data[i];
    levels.push(Math.sqrt(sum / frameSize));
  }
  levels.sort((a, b) => a - b);
  const loud = levels[Math.floor(0.9 * (levels.length - 1))] ?? 0;
  return Math.max(1e-4, loud * 0.1);
}

/**
 * YIN pitch track over the whole take. Per frame: the squared-difference function of the frame
 * against itself at every candidate lag, normalized by its own running mean (the "cumulative mean
 * normalized difference"), and the first lag that dips under YIN_THRESHOLD is the period — refined
 * at full resolution and to a fraction of a sample by parabolic interpolation. Accurate to well
 * under a cent on a steady note, which correction needs: it decides how far off each note is.
 */
function detectPitchTrack(
  raw: Float32Array,
  filtered: Float32Array,
  sampleRate: number,
  frameSize: number,
  hop: number,
): (number | null)[] {
  const silenceRms = silenceFloorFor(raw, frameSize, hop);
  const minLag = Math.max(2, Math.floor(sampleRate / MAX_HZ));
  const maxLag = Math.ceil(sampleRate / MIN_HZ);
  const fullWindow = frameSize - maxLag;
  const decMinLag = Math.max(2, Math.floor(minLag / DECIM));
  const decMaxLag = Math.ceil(maxLag / DECIM);
  const decWindow = Math.floor(frameSize / DECIM) - decMaxLag;

  const decimated = new Float32Array(Math.floor(filtered.length / DECIM));
  for (let k = 0; k < decimated.length; k++) {
    let sum = 0;
    for (let j = 0; j < DECIM; j++) sum += filtered[k * DECIM + j];
    decimated[k] = sum / DECIM;
  }

  const diff = new Float64Array(decMaxLag + 1);
  const fullDiffAt = (pos: number, lag: number) => {
    let d = 0;
    for (let j = 0; j < fullWindow; j++) {
      const delta = filtered[pos + j] - filtered[pos + j + lag];
      d += delta * delta;
    }
    return d;
  };

  const track: (number | null)[] = [];
  for (let pos = 0; pos + frameSize <= raw.length; pos += hop) {
    let energy = 0;
    for (let i = pos; i < pos + frameSize; i++) energy += raw[i] * raw[i];
    if (Math.sqrt(energy / frameSize) < silenceRms) {
      track.push(null); // breath/room noise, not a note
      continue;
    }

    const d0 = Math.floor(pos / DECIM);
    let running = 0;
    let picked = -1;
    let bestTau = -1;
    let bestCmnd = Infinity;
    const cmnd = (tau: number) => (running > 0 ? (diff[tau] * tau) / running : 1);
    for (let tau = 1; tau <= decMaxLag; tau++) {
      let d = 0;
      for (let j = 0; j < decWindow; j++) {
        const delta = decimated[d0 + j] - decimated[d0 + j + tau];
        d += delta * delta;
      }
      diff[tau] = d;
      running += d;
      if (tau < decMinLag) continue;
      const v = cmnd(tau);
      if (v < bestCmnd) {
        bestCmnd = v;
        bestTau = tau;
      }
      if (picked < 0 && v < YIN_THRESHOLD) picked = tau;
      // Inside the first dip: keep walking down it to its bottom, then stop.
      if (picked >= 0 && tau > picked) {
        const prevRunning = running - d;
        const prev = prevRunning > 0 ? (diff[tau - 1] * (tau - 1)) / prevRunning : 1;
        if (v >= prev) {
          picked = tau - 1;
          break;
        }
        picked = tau;
      }
    }
    if (picked < 0) {
      if (bestCmnd > YIN_UNVOICED) {
        track.push(null);
        continue;
      }
      picked = bestTau;
    }

    // Full-resolution refinement around the coarse winner, then sub-sample parabolic vertex.
    const lo = Math.max(minLag, picked * DECIM - DECIM - 2);
    const hi = Math.min(maxLag, picked * DECIM + DECIM + 2);
    let bestLag = lo;
    let bestD = Infinity;
    for (let lag = lo; lag <= hi; lag++) {
      const d = fullDiffAt(pos, lag);
      if (d < bestD) {
        bestD = d;
        bestLag = lag;
      }
    }
    let refined = bestLag;
    if (bestLag > minLag && bestLag < maxLag) {
      const left = fullDiffAt(pos, bestLag - 1);
      const right = fullDiffAt(pos, bestLag + 1);
      const denom = left - 2 * bestD + right;
      if (denom > 0) refined += Math.max(-1, Math.min(1, (0.5 * (left - right)) / denom));
    }
    track.push(sampleRate / refined);
  }
  return track;
}

/**
 * Median-of-up-to-5 filter over a raw pitch track. Rejects a single frame locking onto half or
 * double the true period (an octave error) as the outlier it is, rather than as real pitch
 * content that the correction below would otherwise try to snap toward a wildly wrong note. A
 * position only gets a filtered value when at least 3 of its (up to 5) neighbors are voiced;
 * thin/isolated voiced blips stay null rather than getting invented pitch content.
 */
function medianFilterPitch(track: (number | null)[]): (number | null)[] {
  const n = track.length;
  const out: (number | null)[] = new Array(n).fill(null);
  const radius = 2;
  for (let i = 0; i < n; i++) {
    const windowVals: number[] = [];
    for (let j = Math.max(0, i - radius); j <= Math.min(n - 1, i + radius); j++) {
      const v = track[j];
      if (v != null) windowVals.push(v);
    }
    if (windowVals.length < 3) continue;
    windowVals.sort((a, b) => a - b);
    out[i] = windowVals[Math.floor(windowVals.length / 2)];
  }
  return out;
}

type PitchTrack = {
  frameSize: number;
  hop: number;
  /** Median-filtered f0 per frame (Hz), null where unvoiced. Frame i is centered on
   * i * hop + frameSize / 2. */
  f0: (number | null)[];
  /** The low-passed signal detection ran on — pitch marks are placed on it too. */
  filtered: Float32Array;
};

/** 40ms frames (YIN needs a couple of periods of the lowest note plus the lag range on top) on a
 * 10ms hop: fine enough to follow vibrato (~17 points per 6Hz cycle) and note onsets, which the
 * per-note correction below has to tell apart. */
function trackPitch(data: Float32Array, sampleRate: number): PitchTrack {
  const frameSize = Math.floor(sampleRate * 0.04);
  const hop = Math.floor(frameSize / 4);
  const filtered = lowpass(data, sampleRate, 1200);
  return {
    frameSize,
    hop,
    f0: medianFilterPitch(detectPitchTrack(data, filtered, sampleRate, frameSize, hop)),
    filtered,
  };
}

const toSemis = (hz: number, referenceA4: number) => 12 * Math.log2(hz / referenceA4);
/** Semitones from A4 → pitch class, C = 0. */
const pitchClassOf = (semis: number) => (((Math.round(semis) + 9) % 12) + 12) % 12;

/**
 * The notes the playback is built on over the take — measured once per karaoke track
 * (song-scale.ts) and moved onto the take's own timeline by the caller. Each entry's pitch classes
 * (C = 0) hold from `start`, seconds into the take, until the next entry's.
 */
export type ScaleMap = readonly { start: number; scale: readonly number[] }[];
/** The pitch classes a frame is tuned within; undefined means the nearest semitone. */
type ScaleAt = (frame: number) => readonly number[] | undefined;
const NO_SCALE: ScaleAt = () => undefined;
/** Around a section change both sections' notes count: the take only lines up with the playback
 * to within a few hundred ms (its record latency), and a note sung across the change belongs to
 * either side. */
const SCALE_BOUNDARY_SEC = 0.75;
/** Notes this close to a semitone (after the singer's steady offset) were sung on purpose — what
 * the share of singing outside the playback's notes is measured on. Semitones. */
const SCALE_FIT_SURE = 0.25;

/** How the playback's notes sat against a take: the share of confidently sung singing outside
 * them. null only when no map was given and the take is tuned to the nearest semitone. */
export type ScaleFit = { miss: number } | null;

/** Per-frame pitch classes from a ScaleMap, both sides of a section change counted near it
 * (SCALE_BOUNDARY_SEC). */
function scaleResolver(map: ScaleMap, track: PitchTrack, sampleRate: number): ScaleAt {
  const n = track.f0.length;
  const perFrame: (readonly number[])[] = new Array(n);
  const shared = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const t = (i * track.hop + track.frameSize / 2) / sampleRate;
    const set = new Set<number>();
    for (let k = 0; k < map.length; k++) {
      const start = k === 0 ? -Infinity : map[k].start;
      const end = k + 1 < map.length ? map[k + 1].start : Infinity;
      if (end < t - SCALE_BOUNDARY_SEC || start > t + SCALE_BOUNDARY_SEC) continue;
      for (const pc of map[k].scale) set.add(pc);
    }
    const scale = [...set].sort((a, b) => a - b);
    const key = scale.join();
    perFrame[i] = shared.get(key) ?? (shared.set(key, scale), scale);
  }
  return (frame) => perFrame[Math.min(n - 1, Math.max(0, frame))];
}

/**
 * The playback's notes, exactly as stored with the track and moved by the take's own stored key
 * change (takeScaleMap in studio.tsx): the playback is what the voice is heard against, so its
 * notes are the targets, however much a pitchy take misses them. This used to guess a key change
 * from the singing too (a shifted scale whenever 20% missed and one shift fit) for takes from before
 * the record page stored it; now that every take carries it, that guess could only aim a take at
 * the wrong key, so it's gone (2026-12-23). Dropping the map for a pitchy take, as this did until
 * earlier that day, left the nearest semitone, a coin toss on every note sung between two.
 */
function fitScale(scaleAt: ScaleAt, notes: Note[], bias: number): ScaleFit {
  if (scaleAt === NO_SCALE) return null;
  let misses = 0;
  let sure = 0;
  for (const note of notes) {
    const meant = note.centerSemis - bias;
    if (Math.abs(meant - Math.round(meant)) > SCALE_FIT_SURE) continue;
    const length = note.end - note.start;
    sure += length;
    if (!(scaleAt((note.start + note.end) >> 1) ?? []).includes(pitchClassOf(meant))) {
      misses += length;
    }
  }
  return { miss: sure > 0 ? misses / sure : 0 };
}

type Note = {
  /** Frame range [start, end). */
  start: number;
  end: number;
  /** Sung pitch per frame (detection jitter smoothed out, see JITTER_RADIUS_SEC), semitones from
   * A4. */
  semis: number[];
  /** Median sung pitch over the note, semitones from A4. */
  centerSemis: number;
  /** Where the note should be (see targetNoteFreq), semitones from A4. */
  targetSemis: number;
  /** How far the note sits from its target once the singer's own steady offset is taken out
   * (see retargetForSinger), semitones — near ±0.5 it's a coin toss which note was meant. */
  residual: number;
  /** 0.3-1: how sure the target is the note that was meant (see AMBIGUOUS_FROM). */
  confidence: number;
};

/** Frame-to-frame detection jitter on a phone take runs ~30-40 cents per 10ms frame at the 90th
 * percentile — far faster than any voice actually moves (a wide vibrato peaks around 10). A ±30ms
 * triangular smoothing takes it out while passing a 5-6Hz vibrato at over 90%. */
const JITTER_RADIUS_SEC = 0.03;
/** A run shorter than this is a passing pitch (a glide through it, a scoop), not a note. */
const MIN_NOTE_SEC = 0.06;

/** Moving average over ±radius, clipped at the ends. */
function boxSmooth(values: ArrayLike<number>, radius: number): Float64Array {
  const n = values.length;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + values[i];
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(n, i + radius + 1);
    out[i] = (prefix[hi] - prefix[lo]) / (hi - lo);
  }
  return out;
}

const median = (values: readonly number[]) => {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.floor(sorted.length / 2)];
};

/** An ornament inside a note (see splitOrnaments): a stretch at least ORNAMENT_MIN_SEC long that
 * leaves the note's center by more than ORNAMENT_FROM semitones, reaches ORNAMENT_PEAK, and holds
 * a level of its own (ORNAMENT_MIN_SEC of it within ±ORNAMENT_FLAT of its median). */
const ORNAMENT_FROM = 0.6;
const ORNAMENT_PEAK = 0.95;
const ORNAMENT_FLAT = 0.35;
const ORNAMENT_MIN_SEC = 0.05;

/**
 * Splits a note around the ornaments sung inside it: the neighbor notes of a turn or a run (a
 * semitone or a tone up and back, 60-150ms each), which come and go too smoothly for the note
 * splitting above to catch them. Left inside the note, its drift correction and lock pulled them
 * onto the note's center: on the owner's takes, a held upper neighbor (+1.3 semitones for 140ms)
 * and the top of a turn (+1.4) came out flat on the main note, and the correction had to swing
 * the voice a semitone and more within a few tens of ms each way. The owner heard that as a smear
 * on small runs and drawn-out notes (2026-12-08). Split out, each ornament is a short note of its
 * own, tuned to its own note with its shape kept, and the frames between are glided across like
 * any passing pitch.
 *
 * Vibrato isn't an ornament: it swings both ways around the center, peaks under a semitone even
 * when wide (±0.7-0.8 on these takes), and never holds a level. A scoop into a note doesn't hold
 * one either. Returns [start, end) frame ranges, in order; pieces under MIN_NOTE_SEC are dropped
 * by the caller as passing pitches.
 */
function splitOrnaments(
  smooth: Float64Array,
  start: number,
  end: number,
  frameSec: number,
): [number, number][] {
  const minFrames = Math.ceil(ORNAMENT_MIN_SEC / frameSec);
  const center = median(Array.from(smooth.subarray(start, end)));
  for (let i = start; i < end;) {
    const dev = smooth[i] - center;
    if (Math.abs(dev) <= ORNAMENT_FROM) {
      i++;
      continue;
    }
    const side = Math.sign(dev);
    let j = i;
    while (j < end && (smooth[j] - center) * side > ORNAMENT_FROM) j++;
    const stretch = Array.from(smooth.subarray(i, j));
    const level = median(stretch);
    const peak = Math.max(...stretch.map((v) => (v - center) * side));
    const flat = stretch.filter((v) => Math.abs(v - level) <= ORNAMENT_FLAT).length;
    if (j - i >= minFrames && peak >= ORNAMENT_PEAK && flat >= minFrames) {
      // The ornament runs from where the voice crosses halfway to its level, both ways.
      const half = (level - center) / 2;
      let s = i;
      while (s > start && (smooth[s - 1] - center) * side > Math.abs(half)) s--;
      let e = j;
      while (e < end && (smooth[e] - center) * side > Math.abs(half)) e++;
      // The rest is split again — a run has more than one neighbor note.
      return [
        ...(s > start ? splitOrnaments(smooth, start, s, frameSec) : []),
        [s, e],
        ...(e < end ? splitOrnaments(smooth, e, end, frameSec) : []),
      ];
    }
    i = j;
  }
  return [[start, end]];
}

/**
 * Splits the pitch track into notes the way a pitch editor's "blobs" do: a run of voiced frames
 * that stays near its own center. Vibrato (a fast swing of up to about a semitone around the
 * note) stays inside one note; a jump to a new pitch (over half a semitone in one frame), or
 * drifting more than ~0.9 semitone from where the run has been, starts the next one. That's read
 * on the pitch with detection jitter smoothed out (see JITTER_RADIUS_SEC) — on the raw track,
 * jitter alone crossed the half-semitone line often enough to cut a phone take's singing into
 * ~130ms pieces, too short for any correction to settle on. Runs under MIN_NOTE_SEC are passing
 * pitches, not notes.
 */
function segmentNotes(
  track: PitchTrack,
  sampleRate: number,
  scaleMap: ScaleMap | undefined,
  referenceA4: number,
): { notes: Note[]; bias: number; scaleAt: ScaleAt; fit: ScaleFit } {
  const frameSec = track.hop / sampleRate;
  const jitterRadius = Math.max(1, Math.round(JITTER_RADIUS_SEC / frameSec));
  const minFrames = Math.ceil(MIN_NOTE_SEC / frameSec);
  const notes: Note[] = [];
  const n = track.f0.length;
  for (let a = 0; a < n;) {
    if (track.f0[a] == null) {
      a++;
      continue;
    }
    let b = a;
    while (b < n && track.f0[b] != null) b++;
    const raw = track.f0.slice(a, b).map((f) => toSemis(f as number, referenceA4));
    // Triangular = a box of a box.
    const half = Math.max(1, Math.round(jitterRadius / 2));
    const smooth = boxSmooth(boxSmooth(raw, half), half);
    let runStart = 0;
    let runSum = 0;
    for (let k = 0; k <= smooth.length; k++) {
      const ends =
        k === smooth.length ||
        (k > runStart &&
          (Math.abs(smooth[k] - smooth[k - 1]) > 0.5 ||
            Math.abs(smooth[k] - runSum / (k - runStart)) > 0.9));
      if (ends) {
        if (k - runStart >= minFrames) {
          const pieces = splitOrnaments(smooth, runStart, k, frameSec).flatMap(([s, e]) =>
            splitPlateaus(smooth, s, e, minFrames),
          );
          for (const piece of pieces) {
            const [s, e] = trimTransitions(smooth, piece[0], piece[1], minFrames);
            if (e - s < minFrames) continue;
            const semis = Array.from(smooth.subarray(s, e));
            notes.push({
              start: a + s,
              end: a + e,
              semis,
              centerSemis: median(semis),
              targetSemis: 0,
              residual: 0,
              confidence: 1,
            });
          }
        }
        runStart = k;
        runSum = 0;
      }
      if (k < smooth.length) runSum += smooth[k];
    }
    a = b;
  }
  const scaleAt =
    scaleMap && scaleMap.length > 0 ? scaleResolver(scaleMap, track, sampleRate) : NO_SCALE;
  const bias = scaleAt === NO_SCALE ? singerOffset(notes) : scaleOffset(notes, scaleAt);
  const fit = fitScale(scaleAt, notes, bias);
  retargetForSinger(notes, bias, scaleAt, referenceA4);
  keepOrnaments(notes, bias, frameSec);
  return { notes, bias, scaleAt, fit };
}

/** Semitones: a note that holds two levels this far apart (see splitPlateaus) is two notes. */
const PLATEAU_APART = 0.7;
/** Semitones: each of those levels holds within this (its 10th to 90th percentile), its edge
 * toward the other one left out — a vibrato or a slide holds no level, so it's never cut. */
const PLATEAU_FLAT = 0.8;

/**
 * Splits a note that holds two levels — a step inside one word (E then F#, sung legato, with no
 * jump big enough to end the note), which the note splitting above reads as one note whose median
 * sits between the two. Tuned as one, the whole word was moved by the distance from that median to
 * one note: the half sung on a note was pulled off it, the other dragged toward it (2026-12-24, the
 * owner's "it pulls the word instead of the run"; on the six takes of קריוקי פסנתר 06, over a third
 * of the frames the tuning sent off a note they were sung on). Cut at the point where the two sides'
 * medians are furthest apart, when they're PLATEAU_APART apart and each holds level
 * (PLATEAU_FLAT); then each side is checked again, so a run of three or four notes on one vowel
 * comes apart note by note. Pieces under `minFrames` are never made.
 */
function splitPlateaus(
  smooth: Float64Array,
  start: number,
  end: number,
  minFrames: number,
): [number, number][] {
  if (end - start < 2 * minFrames) return [[start, end]];
  let cut = -1;
  let apart = 0;
  for (let k = start + minFrames; k <= end - minFrames; k++) {
    const d = Math.abs(
      median(Array.from(smooth.subarray(start, k))) - median(Array.from(smooth.subarray(k, end))),
    );
    if (d > apart) {
      apart = d;
      cut = k;
    }
  }
  if (cut < 0 || apart < PLATEAU_APART) return [[start, end]];
  const spread = (a: number, b: number) => {
    const v = Array.from(smooth.subarray(a, b)).sort((x, y) => x - y);
    return v[Math.floor(v.length * 0.9)] - v[Math.floor(v.length * 0.1)];
  };
  const edge = Math.max(1, Math.floor(minFrames / 2));
  if (spread(start, cut - edge) > PLATEAU_FLAT || spread(cut + edge, end) > PLATEAU_FLAT) {
    return [[start, end]];
  }
  return [
    ...splitPlateaus(smooth, start, cut, minFrames),
    ...splitPlateaus(smooth, cut, end, minFrames),
  ];
}

/** Semitones from the note's median past which its first and last frames are the voice still
 * arriving or already leaving (see trimTransitions). */
const TRANSITION_FROM = 0.35;

/**
 * Takes the frames at each end of a note that are still on the way in or already on the way out
 * (further than TRANSITION_FROM from its median) off the note. Left on, they took the note's own
 * shift: a voice that had already reached the next note, on pitch, was moved by this note's
 * correction, and arriving from the last one it was moved the same way — half of what the tuning
 * sent off a note it was sung on, measured on the owner's takes, sat in a note's first or last
 * 40ms. Off the note, those frames are glided across from one note's shift to the next, like
 * any passing pitch. A note is never trimmed under `minFrames`.
 */
function trimTransitions(
  smooth: Float64Array,
  start: number,
  end: number,
  minFrames: number,
): [number, number] {
  if (end - start <= minFrames) return [start, end];
  const center = median(Array.from(smooth.subarray(start, end)));
  let s = start;
  let e = end;
  while (e - s > minFrames && Math.abs(smooth[s] - center) > TRANSITION_FROM) s++;
  while (e - s > minFrames && Math.abs(smooth[e - 1] - center) > TRANSITION_FROM) e--;
  return [s, e];
}

/** A note this short (seconds) between two others is an ornament or a run note, not a held one. */
const ORNAMENT_NOTE_SEC = 0.2;

/**
 * An ornament split out as a note of its own (see splitOrnaments, splitPlateaus) whose target is
 * the very note it ornaments — a chromatic neighbor (D, D#, D) whose nearest note in the scale is
 * the D it left — would be tuned straight back onto it and vanish: the run erased, the word held
 * flat. Such a note, under ORNAMENT_NOTE_SEC and touching the note it would fold onto, keeps its
 * own semitone instead. On the owner's takes (with the splits above in place), quick turns kept in
 * full went from 65% to 73%, and ones erased (under half their size left) from 47 to 32 of 347.
 */
function keepOrnaments(notes: Note[], bias: number, frameSec: number) {
  const maxFrames = ORNAMENT_NOTE_SEC / frameSec;
  const touching = (earlier: Note, later: Note) => later.start - earlier.end <= 0.04 / frameSec;
  const targets = notes.map((note) => Math.round(note.targetSemis));
  for (const [k, note] of notes.entries()) {
    if (note.end - note.start > maxFrames) continue;
    const meant = note.centerSemis - bias;
    if (Math.abs(meant - targets[k]) < 0.5) continue;
    const prev = notes[k - 1];
    const next = notes[k + 1];
    const folds =
      (prev && touching(prev, note) && targets[k - 1] === targets[k]) ||
      (next && touching(note, next) && targets[k + 1] === targets[k]);
    if (!folds) continue;
    note.targetSemis = Math.round(meant);
    note.residual = meant - note.targetSemis;
  }
}

/** Agreement (0-1, the circular mean's length) the singer's note offsets need before their mean
 * counts as a steady offset rather than notes just landing all over. */
const BIAS_MIN_AGREEMENT = 0.2;
/** A note this close to halfway between two notes (after the singer's offset), semitones, starts
 * losing confidence; by 0.48 it keeps only 30% of that part of its correction. */
const AMBIGUOUS_FROM = 0.32;

/**
 * Picks each note's target the way an engineer does — from the note the singer meant, not the
 * one nearest on the grid. Amateur singers often sit a steady amount flat or sharp of the track
 * (measured on real takes here: a whole song ~45 cents flat, against a backing at A440). Rounding
 * each note to the nearest semitone then flips a coin on every note near the halfway point —
 * some pulled up, some down to the wrong note — which is exactly the "pulled", wrongly corrected
 * words that sounded worse than no tuning. So the take's steady offset is measured first (the
 * circular mean of every note's distance from the grid, length-weighted), each note's intended
 * note is chosen with it taken out, and the target is that note on the track's own grid — the
 * whole voice moves onto the track, each note to the note it was going for.
 *
 * Without the song's scale, what's left after the offset (`residual`) still says how sure that
 * choice is: a note sitting near halfway on the singer's own grid could have been meant either
 * way, so that part of its correction is mostly held back (see `confidence`). The offset comes
 * from scaleOffset when the playback's notes are known, singerOffset when they aren't.
 */
function retargetForSinger(notes: Note[], bias: number, scaleAt: ScaleAt, referenceA4: number) {
  for (const note of notes) {
    const scale = scaleAt((note.start + note.end) >> 1);
    const meant = note.centerSemis - bias;
    const intended = toSemis(
      targetNoteFreq(referenceA4 * 2 ** (meant / 12), scale, referenceA4),
      referenceA4,
    );
    note.targetSemis = intended;
    note.residual = meant - intended;
    // With the song's scale known, every note is tuned in full: one sung between two of its notes
    // sits on a note the music isn't playing (the scale's notes are a tone or a semitone apart),
    // and held back there it was the clash the owner heard as tuning that pulls wrong (2026-12-23).
    // Without a scale, a note near halfway between two semitones could have been meant either
    // way, and correcting it the wrong way is the worst thing tuning can do, so most of it is
    // held back.
    note.confidence = scale
      ? 1
      : 1 - 0.7 * smoothstep(AMBIGUOUS_FROM, 0.48, Math.abs(note.residual));
  }
}

/** The take's steady offset from the grid, semitones (see retargetForSinger): the circular mean of
 * every note's distance from its nearest semitone, length-weighted — 0 when they don't agree. */
function singerOffset(notes: Note[]): number {
  let sin = 0;
  let cos = 0;
  let weight = 0;
  for (const note of notes) {
    const offset = note.centerSemis - Math.round(note.centerSemis);
    const w = note.end - note.start;
    sin += w * Math.sin(2 * Math.PI * offset);
    cos += w * Math.cos(2 * Math.PI * offset);
    weight += w;
  }
  const agreement = weight > 0 ? Math.hypot(sin, cos) / weight : 0;
  return agreement >= BIAS_MIN_AGREEMENT ? Math.atan2(sin, cos) / (2 * Math.PI) : 0;
}

/** Semitones: how close a note center has to sit to one of the playback's notes to count as on it
 * when the singer's offset is measured (the width of scaleOffset's Gaussian). */
const OFFSET_FIT_WIDTH = 0.15;
/** How much better an offset has to fit the singing onto the playback's notes than none at all
 * before it's taken out — 25% more. */
const OFFSET_MIN_GAIN = 1.25;

/**
 * The singer's steady offset (see retargetForSinger) measured against the playback's own notes:
 * the offset, ±50 cents in 1-cent steps, that puts the most of the singing (length-weighted) on
 * notes the music is playing. singerOffset reads it against the bare semitone grid, where a
 * pitchy take's notes land all around the circle and the agreement sits right at its
 * BIAS_MIN_AGREEMENT line: two of the owner's six takes of one song, sung 34 and 48 cents sharp
 * all the way through, read 0.18-0.19 and got no offset at all, so every one of their notes sat
 * near halfway between two and was pulled up or down at random — the owner's "close, then
 * suddenly a little toward a note that isn't right" (2026-12-24). Against the playback's notes
 * the same takes fit twice as well with the offset out (0.39 vs 0.17, 0.42 vs 0.24) and there's
 * no doubt left; the grid's ±50-cent ambiguity is gone too, since a semitone up or down lands on
 * different notes of the scale. An offset that fits less than OFFSET_MIN_GAIN better than none
 * isn't one (checked on 26 takes of three songs: the clear ones match singerOffset to within
 * 3 cents, its doubtful 7-15 cent ones come out 0). On synthetic singing with a known melody, an
 * offset of 0 to ±48 cents, held notes landing a semitone off went from 9.3% to 4.1%.
 */
function scaleOffset(notes: Note[], scaleAt: ScaleAt): number {
  const fitAt = (offset: number) => {
    let sum = 0;
    let weight = 0;
    for (const note of notes) {
      const scale = scaleAt((note.start + note.end) >> 1) ?? [];
      const x = note.centerSemis - offset;
      let distance = Infinity;
      for (let k = Math.floor(x) - 2; k <= Math.ceil(x) + 2; k++) {
        if (scale.includes(pitchClassOf(k))) distance = Math.min(distance, Math.abs(x - k));
      }
      const length = note.end - note.start;
      sum += length * Math.exp(-0.5 * (distance / OFFSET_FIT_WIDTH) ** 2);
      weight += length;
    }
    return weight > 0 ? sum / weight : 0;
  };
  const none = fitAt(0);
  let best = 0;
  let bestFit = none;
  for (let cents = -50; cents <= 50; cents++) {
    const fit = fitAt(cents / 100);
    if (fit > bestFit) {
      bestFit = fit;
      best = cents / 100;
    }
  }
  return bestFit >= none * OFFSET_MIN_GAIN ? best : 0;
}

export type PitchProfile = {
  /** Fraction of analyzed frames that carried a confident, median-filtered pitch — low for
   * spoken-word or mostly-consonant takes, where there's little sustained pitch worth correcting. */
  voicedRatio: number;
  /** How far sung notes sit from where they should be (see targetNoteFreq), in cents — measured on
   * each note's center, length-weighted, so vibrato around a correctly-centered note doesn't
   * count as being off. */
  avgAbsCents: number;
  /** Notes found, and how many sat more than 20 cents off — the threshold where a note starts to
   * read as out of tune to most listeners. */
  noteCount: number;
  offNotes: number;
  /** Fraction of the voiced singing (every frame, scoops, glides and note ends included) more than
   * 20 cents from the note it was going for, the singer's own steady offset taken out (see
   * retargetForSinger): how much tuning this singer needs. Measured on the owner's takes, ~0.2-0.3
   * for a steady singer, ~0.5-0.6 for a pitchy one. */
  offRatio: number;
  /** The low end of the sung range (10th percentile of voiced pitch), Hz — null with too little
   * sustained singing to tell. Anything filtered out below this would be the voice itself. */
  lowHz: number | null;
  /** How the playback's notes were applied (see fitScale) — null when the take is tuned to the
   * nearest semitone. */
  scaleFit: ScaleFit;
};

/** Detection only — what applyPitchCorrection would work with, without changing anything. */
export function analyzePitch(
  buffer: AudioBuffer,
  scaleMap?: ScaleMap,
  referenceA4 = 440,
): PitchProfile {
  return analyzePitchData(buffer.getChannelData(0), buffer.sampleRate, scaleMap, referenceA4);
}

/** analyzePitch on one raw channel — the form a worker can run (no AudioBuffer there). */
export function analyzePitchData(
  data: Float32Array,
  sampleRate: number,
  scaleMap?: ScaleMap,
  referenceA4 = 440,
): PitchProfile {
  const track = trackPitch(data, sampleRate);
  const { notes, bias, scaleAt, fit } = segmentNotes(track, sampleRate, scaleMap, referenceA4);
  let offFrames = 0;
  track.f0.forEach((f, i) => {
    if (f != null && offNote(f, bias, scaleAt(i), referenceA4)) offFrames++;
  });
  const voicedHz = track.f0.filter((f): f is number => f != null).sort((a, b) => a - b);
  let weighted = 0;
  let frames = 0;
  let offNotes = 0;
  for (const note of notes) {
    const cents = Math.abs(note.targetSemis - note.centerSemis) * 100;
    weighted += cents * (note.end - note.start);
    frames += note.end - note.start;
    if (cents > 20) offNotes++;
  }
  return {
    voicedRatio: track.f0.length > 0 ? voicedHz.length / track.f0.length : 0,
    avgAbsCents: frames > 0 ? weighted / frames : 0,
    noteCount: notes.length,
    offNotes,
    offRatio: voicedHz.length > 0 ? offFrames / voicedHz.length : 0,
    lowHz: voicedHz.length >= 40 ? voicedHz[Math.floor(voicedHz.length * 0.1)] : null,
    scaleFit: fit,
  };
}

function sampleAt(data: Float32Array, x: number): number {
  if (x < 0 || x >= data.length) return 0;
  const i0 = Math.floor(x);
  if (i0 >= data.length - 1) return data[i0];
  const frac = x - i0;
  return data[i0] * (1 - frac) + data[i0 + 1] * frac;
}

const smoothstep = (lo: number, hi: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};

/** A fixed 0-1 strength (the manual slider), or "auto": AI mastering's phrase-by-phrase strength
 * (see autoStrengthCurve). */
export type PitchStrength = number | "auto";
/** The strength a pass actually tuned at, over the sung notes — one number for a slider value, a
 * range phrase by phrase for "auto". All 0 when nothing was moved. */
export type TunedStrength = { average: number; low: number; high: number };
const UNTOUCHED: TunedStrength = { average: 0, low: 0, high: 0 };

/** Notes closer than this belong to one phrase (a breath between lines is longer). */
const PHRASE_GAP_SEC = 0.3;
/** AI mastering's strength range, phrase by phrase: a phrase sung on pitch gets a light touch
 * (AUTO_MIN: centers on the note, drift mostly pulled in, vibrato kept), one that wanders the most
 * gets AUTO_MAX (vibrato mostly narrowed, notes starting to lock). A single strength for the whole
 * take was always wrong somewhere — the owner heard 93% as not tuning, 92-97% as too much
 * (2026-11-30, 12-01), on takes whose phrases range from well in tune to far off. */
const AUTO_MIN = 0.5;
const AUTO_MAX = 0.88;
/** Off-note share (see PitchProfile.offRatio) at which a phrase starts getting more than
 * AUTO_MIN, and where it reaches AUTO_MAX. */
const AUTO_NEED_FROM = 0.1;
const AUTO_NEED_FULL = 0.65;
/** The strength glides between phrases over about this long, so no line changes character at
 * once. */
const AUTO_GLIDE_SEC = 0.15;

/** Whether a voiced frame is more than 20 cents from the note it was going for, the singer's own
 * steady offset taken out (see retargetForSinger). */
function offNote(
  f0: number,
  bias: number,
  scale: readonly number[] | undefined,
  referenceA4: number,
): boolean {
  const meant = toSemis(f0, referenceA4) - bias;
  const intended = toSemis(
    targetNoteFreq(referenceA4 * 2 ** (meant / 12), scale, referenceA4),
    referenceA4,
  );
  return Math.abs(meant - intended) > 0.2;
}

/**
 * AI mastering's strength, frame by frame: each phrase (notes with no breath between them) is
 * tuned by how much of it is off the note — scoops, note ends and glides included — from
 * AUTO_MIN for a phrase that's on pitch to AUTO_MAX for one that wanders, gliding between
 * phrases over AUTO_GLIDE_SEC.
 */
function autoStrengthCurve(
  track: PitchTrack,
  notes: Note[],
  bias: number,
  sampleRate: number,
  scaleAt: ScaleAt,
  referenceA4: number,
): Float32Array {
  const n = track.f0.length;
  const frameSec = track.hop / sampleRate;
  const gap = PHRASE_GAP_SEC / frameSec;
  const spans: { start: number; end: number; strength: number }[] = [];
  for (let k = 0; k < notes.length;) {
    let j = k;
    while (j + 1 < notes.length && notes[j + 1].start - notes[j].end <= gap) j++;
    const start = notes[k].start;
    const end = notes[j].end;
    let voiced = 0;
    let off = 0;
    for (let i = start; i < end; i++) {
      const f0 = track.f0[i];
      if (f0 == null) continue;
      voiced++;
      if (offNote(f0, bias, scaleAt(i), referenceA4)) off++;
    }
    const need = voiced > 0 ? off / voiced : 0;
    spans.push({
      start,
      end,
      strength: AUTO_MIN + (AUTO_MAX - AUTO_MIN) * smoothstep(AUTO_NEED_FROM, AUTO_NEED_FULL, need),
    });
    k = j + 1;
  }
  const curve = new Float32Array(n);
  for (let p = 0; p < spans.length; p++) {
    const { start, end, strength } = spans[p];
    curve.fill(strength, start, end);
    const next = spans[p + 1];
    if (p === 0) curve.fill(strength, 0, start);
    if (!next) curve.fill(strength, end, n);
    else
      for (let i = end; i < next.start; i++)
        curve[i] = strength + ((next.strength - strength) * (i - end)) / (next.start - end);
  }
  const glide = Math.max(1, Math.round(AUTO_GLIDE_SEC / frameSec / 2));
  return Float32Array.from(boxSmooth(boxSmooth(curve, glide), glide));
}

/**
 * Per-frame pitch shift (semitones) for a take — the tight, polished tuning of a modern pop lead
 * (an Auto-Tune retune speed of ~10ms with most of the vibrato taken out, or Melodyne with pitch
 * center at 100% and drift pulled in), not "snap every frame to the grid," which is the robotic
 * effect:
 *  - each note's center is moved onto its target — all the way from FULL_CENTER_AT strength up,
 *    proportionally below it — phased in from ~1 cent off, fully by ~5, so every take comes out on
 *    the grid;
 *  - short notes (runs, melisma, ~60-150ms) get 75-100%: a fast passage left out of tune is what
 *    kept a phone take sounding untuned;
 *  - slow wandering within a note (drift, smoothed over ±60ms) is pulled back toward the note's
 *    center (up to DRIFT_MAX);
 *  - what's faster than that — vibrato, wobble — is narrowed by TIGHT_MAX (the "locked" sound of a
 *    tuned pop vocal) but kept, so the voice still moves like a voice;
 *  - from 0.85 strength up, each note is also locked: every frame pulled part way onto the note
 *    itself (LOCK_MAX), the steady sound of tuned pop, eased over LOCK_RAMP_SEC at its ends;
 *  - drift and narrowing are eased in over each note's first ATTACK_SEC (shortened toward
 *    ATTACK_MIN_SEC at the top of the range), the scoop into it;
 *  - a quick ornament inside a note (a grace note, a turn — see ornamentGuard) is left out of the
 *    drift, narrowing and lock, and moves with its note, shape kept;
 *  - voiced frames between notes in one phrase (glides, passing pitches) take a shift interpolated
 *    from the notes either side, and the ends of a phrase hold its nearest note's — so a phrase
 *    is moved as one continuous line, with no jump back to the untouched voice mid-word;
 *  - the shift moves between notes with a retune-speed time constant (~8ms at 0.88, the top of AI
 *    mastering's range, slower below), so note changes are quick but still glide, and the correction
 *    never moves faster than MAX_SHIFT_RATE, so no note lets go of the voice in one jump.
 * A phrase whose shift never reaches MIN_CORRECTION isn't touched at all. `active` marks the
 * frames being moved.
 *
 * Over the top of the slider (HARD_TUNE_FROM → 1) all of that crossfades into hard-tune, the
 * deliberate robotic effect: every voiced frame — vibrato, scoops, glides, short notes, notes
 * already in tune — is snapped to its own note, and the retune speed drops to zero so note changes
 * jump instead of gliding. At 1 the output pitch is flat on the grid, stepping between notes.
 */
function shiftTrack(
  track: PitchTrack,
  notes: Note[],
  /** Per frame — constant for a slider value, phrase by phrase for AI mastering (see
   * autoStrengthCurve). */
  strengthAt: Float32Array,
  sampleRate: number,
  scaleAt: ScaleAt,
  referenceA4: number,
  bias: number,
) {
  const n = track.f0.length;
  // `raw`: each note's center shift (and the fill between notes), which the retune speed below
  // glides between. `detail`: the in-note drift/narrowing, added after — already smooth, and
  // running it through the retune smoothing too delayed it by a good part of a vibrato cycle, so
  // it landed late and narrowed far less than it should.
  const raw = new Float32Array(n).fill(NaN);
  const detail = new Float32Array(n);
  // 0-1 per frame: how wide the movement inside its note is (see WIDE_FROM).
  const wide = new Float32Array(n);
  // 0-1 per frame: how much of it is a quick ornament left as sung (see ornamentGuard).
  const ornament = new Float32Array(n);
  const active = new Uint8Array(n);
  const frameSec = track.hop / sampleRate;
  const driftRadius = Math.max(1, Math.round(DRIFT_RADIUS_SEC / frameSec));
  const wideRadius = Math.max(1, Math.round(WIDE_RADIUS_SEC / frameSec));
  // The higher the strength, the faster a note's scoop and its tail are pulled onto it:
  // ATTACK_SEC at 0.85, ATTACK_MIN_SEC from 0.95.
  const attackFramesFor = (strength: number) =>
    (ATTACK_SEC - (ATTACK_SEC - ATTACK_MIN_SEC) * smoothstep(0.85, 0.95, strength)) / frameSec;
  const noteStrength = (note: Note) => strengthAt[(note.start + note.end) >> 1];
  // Where each note's center is moved to (see centerShift) — what the lock below pulls onto. Not
  // straight to targetSemis: a note held back for being ambiguous would be dragged toward a note
  // the singer may not have meant.
  const landSemis = new Float32Array(notes.length);

  for (const [index, note] of notes.entries()) {
    const { semis } = note;
    const strength = noteStrength(note);
    const attackFrames = attackFramesFor(strength);
    const centerAmount = Math.min(1, strength / FULL_CENTER_AT);
    const driftAmount = DRIFT_MAX * Math.min(1, strength / FULL_DRIFT_AT);
    const tight = TIGHT_MAX * Math.min(1, Math.max(0, (strength - 0.4) / 0.55));
    const error = note.targetSemis - note.centerSemis;
    const lengthScale = 0.75 + 0.25 * smoothstep(0.06, 0.15, semis.length * frameSec);
    // An uncertain note keeps the singer's steady offset correction but only part of the rest.
    const sureError = error + (1 - note.confidence) * note.residual;
    const centerShift =
      sureError * centerAmount * lengthScale * smoothstep(0.01, 0.05, Math.abs(sureError));
    landSemis[index] = note.centerSemis + centerShift;
    const slow = boxSmooth(semis, driftRadius);
    const width = localWidth(semis, wideRadius);
    const sung = Array.from({ length: semis.length }, (_, k) =>
      toSemis(track.f0[note.start + k] as number, referenceA4),
    );
    const guard = ornamentGuard(boxSmooth(sung, 1), note.centerSemis, frameSec);
    for (let i = 0; i < semis.length; i++) {
      const wander = slow[i] - note.centerSemis;
      const drift = wander * smoothstep(0.03, 0.08, Math.abs(wander));
      const fast = semis[i] - slow[i];
      const attack = smoothstep(0, attackFrames, i);
      // Eased back out over the note's last ~30ms, so the shift doesn't step where it ends.
      const release = smoothstep(0, attackFrames * 0.6, semis.length - 1 - i);
      const keep = smoothstep(WIDE_FROM, WIDE_FULL, width[i]);
      wide[note.start + i] = keep;
      ornament[note.start + i] = guard[i];
      raw[note.start + i] = centerShift;
      detail[note.start + i] =
        -(drift * driftAmount + fast * tight) *
        lengthScale *
        attack *
        release *
        (1 - WIDE_KEEP * keep) *
        (1 - guard[i]);
    }
  }

  const inNote = new Uint8Array(n);
  for (const note of notes) inNote.fill(1, note.start, note.end);
  // Fill each voiced phrase between and around its notes (see above); phrases with nothing to
  // move stay untouched.
  for (let a = 0; a < n;) {
    if (track.f0[a] == null) {
      raw[a] = 0;
      a++;
      continue;
    }
    let b = a;
    while (b < n && track.f0[b] != null) b++;
    let prev = -1;
    let largest = 0;
    for (let i = a; i < b; i++) {
      if (Number.isNaN(raw[i])) continue;
      largest = Math.max(largest, Math.abs(raw[i]), Math.abs(detail[i]));
      if (prev < 0) raw.fill(raw[i], a, i);
      else
        for (let k = prev + 1; k < i; k++)
          raw[k] = raw[prev] + ((raw[i] - raw[prev]) * (k - prev)) / (i - prev);
      prev = i;
    }
    if (prev < 0 || largest < MIN_CORRECTION) {
      raw.fill(0, a, b);
      detail.fill(0, a, b);
    } else {
      raw.fill(raw[prev], prev + 1, b);
      active.fill(1, a, b);
    }
    a = b;
  }

  // ...but only near a note: further than ~40ms from one, the filled shift fades out by ~100ms, so
  // a long glide or a stretch the notes don't explain isn't dragged along with the nearest note.
  const distance = new Float64Array(n).fill(Infinity);
  for (let i = 0, last = -Infinity; i < n; i++) {
    if (inNote[i]) last = i;
    distance[i] = i - last;
  }
  for (let i = n - 1, next = Infinity; i >= 0; i--) {
    if (inNote[i]) next = i;
    distance[i] = Math.min(distance[i], next - i);
  }
  const fadeFrom = 0.04 / frameSec;
  const fadeTo = 0.1 / frameSec;
  for (let i = 0; i < n; i++)
    if (!inNote[i]) raw[i] *= 1 - smoothstep(fadeFrom, fadeTo, distance[i]);

  const hardAt = strengthAt.map((v) => smoothstep(HARD_TUNE_FROM, 1, v));
  if (hardAt.some((h) => h > 0)) {
    // Inside a note, the snap target is the note's own — a wide vibrato swings past the halfway
    // point to the next semitone, and following it frame by frame would warble between the two.
    // Between notes (glides, scoops, blips too short to be one), each frame snaps on its own, held
    // until another note is clearly closer.
    const noteTarget = new Float32Array(n).fill(NaN);
    for (const note of notes) noteTarget.fill(note.targetSemis, note.start, note.end);
    let held: number | null = null;
    for (let i = 0; i < n; i++) {
      const f0 = track.f0[i];
      if (f0 == null) {
        held = null;
        continue;
      }
      const s = toSemis(f0, referenceA4);
      const candidate = Number.isNaN(noteTarget[i])
        ? toSemis(targetNoteFreq(f0 * 2 ** (-bias / 12), scaleAt(i), referenceA4), referenceA4)
        : noteTarget[i];
      if (
        held == null ||
        !Number.isNaN(noteTarget[i]) ||
        Math.abs(s - candidate) < Math.abs(s - held) - HARD_TUNE_HYSTERESIS
      ) {
        held = candidate;
      }
      if (hardAt[i] <= 0) continue;
      raw[i] += (held - s - raw[i]) * hardAt[i];
      active[i] = 1;
    }
  }

  const shifts = new Float32Array(n);
  let state = 0;
  for (let i = 0; i < n; i++) {
    const hard = hardAt[i];
    const retuneMs = (48 - 45 * strengthAt[i]) * (1 - hard) + 0.5 * hard;
    state += (raw[i] - state) * (1 - Math.exp(-(frameSec * 1000) / retuneMs));
    shifts[i] = state + detail[i] * (1 - hard);
    if (!active[i] && i > 0 && active[i - 1] && Math.abs(state) > 0.002) active[i] = 1;
  }
  // No step faster than a voice moves (see MAX_SHIFT_RATE): where a note ends mid-slide, its
  // drift correction let go within one frame and the voice dropped 30-50 cents at once — a jump
  // that wasn't sung. Limited forward, then backward, so it's spread evenly around where it was.
  // Hard-tune's deliberate note-to-note steps are exempt in proportion.
  const maxStep = (i: number) => (MAX_SHIFT_RATE * frameSec) / Math.max(1e-3, 1 - hardAt[i]);
  for (let i = 1; i < n; i++)
    shifts[i] = Math.min(
      shifts[i - 1] + maxStep(i),
      Math.max(shifts[i - 1] - maxStep(i), shifts[i]),
    );
  for (let i = n - 2; i >= 0; i--)
    shifts[i] = Math.min(
      shifts[i + 1] + maxStep(i),
      Math.max(shifts[i + 1] - maxStep(i), shifts[i]),
    );
  // Note lock: inside each note, every frame pulled onto the note itself by `lock` — the voice's
  // own fast wobble (real: the detector reads a steady tone to 0.1 cent) taken out, the steady,
  // tuned sound. Only inside notes, eased in over the attack and out over the tail like the rest,
  // so it never makes the robotic part of hard-tune: the instant jump from note to note and the
  // stair-steps through a slide between them.
  const lockRamp = LOCK_RAMP_SEC / frameSec;
  for (const [index, note] of notes.entries()) {
    const strength = noteStrength(note);
    const lock =
      LOCK_MAX * smoothstep(0.85, 0.95, strength) * (1 - smoothstep(HARD_TUNE_FROM, 1, strength));
    if (lock <= 0) continue;
    const len = note.end - note.start;
    for (let k = 0; k < len; k++) {
      const i = note.start + k;
      const f0 = track.f0[i];
      if (f0 == null) continue;
      const w =
        lock *
        smoothstep(0, lockRamp, k) *
        smoothstep(0, lockRamp, len - 1 - k) *
        (1 - wide[i]) *
        (1 - ornament[i]);
      shifts[i] += (landSemis[index] - toSemis(f0, referenceA4) - shifts[i]) * w;
    }
  }
  for (let i = 1; i < n; i++) if (!active[i] && Math.abs(shifts[i]) > 0.002) active[i] = 1;
  return { shifts, active };
}

/** Semitones per second: the fastest the correction itself may move. A wide vibrato peaks around
 * 19 (±50 cents at 6Hz), so narrowing one is untouched; a release or hand-off faster than this
 * reads as a jump in the voice. */
const MAX_SHIFT_RATE = 25;
/** Semitones (2 cents): a note that would move less than this anywhere is left as sung — nobody
 * hears it, and resynthesizing it would only cost naturalness. */
const MIN_CORRECTION = 0.02;

/** Strength at which each note's center lands fully on its target (see shiftTrack). Under it the
 * center is moved proportionally. Tuning a note's center all the way is not what makes a voice
 * robotic — flattening its vibrato and snapping between notes is — and stopping short of it is
 * what left notes audibly off: a note sung 40 cents flat that still lands 15-20 off sounds just as
 * out of tune to a listener, so the correction never registered. */
const FULL_CENTER_AT = 0.7;
/** Drift: how much of a note's slow wander away from its center is pulled back (DRIFT_MAX, reached
 * at FULL_DRIFT_AT strength), smoothed over ±60ms — what's slower than about one vibrato cycle is
 * pulled back in full, what's faster is the vibrato TIGHT_MAX handles. */
const DRIFT_MAX = 1;
const FULL_DRIFT_AT = 0.8;
const DRIFT_RADIUS_SEC = 0.06;
/** How much of a note's fast movement (vibrato, wobble — what's left after drift) is taken out,
 * reached at 0.95 strength and scaled down below it (from 0.4). A fixed 0.3 left the tuning
 * inaudible to the owner (2026-11-30); at the top, notes sit locked on pitch while a trace of
 * vibrato keeps it a voice — short of 1, the flat, robotic hard-tune at the top of the slider.
 * (The "pulled" words once blamed on narrowing were notes aimed at the wrong target — fixed by the
 * singer offset.) */
const TIGHT_MAX = 0.85;
/** Wide movement inside a note — a trill between two notes, or a vibrato swinging well over a
 * semitone, both part of the Mizrahi style on the owner's takes — is the singer's ornament, not
 * wobble to take out. Narrowed like a normal vibrato, 1.4-1.6 semitones of it came out a straight
 * line, and that took a correction swinging ±0.7 semitone five times a second, which the owner
 * heard as a smear (2026-12-08). Measured over ±WIDE_RADIUS_SEC (about one cycle): from WIDE_FROM
 * semitones peak to peak, the drift/narrowing eases off, to WIDE_KEEP less of it (and no lock) from
 * WIDE_FULL. The note's center is still tuned in full, and a normal vibrato (±0.3-0.5) is narrowed
 * as before. */
const WIDE_RADIUS_SEC = 0.1;
const WIDE_FROM = 0.9;
const WIDE_FULL = 1.4;
const WIDE_KEEP = 0.6;

/** Peak-to-peak of `values` over ±radius around each point. */
function localWidth(values: readonly number[], radius: number): Float64Array {
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) {
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = Math.max(0, i - radius); k <= Math.min(values.length - 1, i + radius); k++) {
      lo = Math.min(lo, values[k]);
      hi = Math.max(hi, values[k]);
    }
    out[i] = hi - lo;
  }
  return out;
}

/** A quick ornament inside a note (see ornamentGuard): the voice leaves the note's center past
 * ORNAMENT_GUARD_EDGE semitones to one side, reaches ORNAMENT_GUARD_PEAK, and is back within
 * ORNAMENT_GUARD_SEC, while within ORNAMENT_GUARD_AROUND_SEC either side it never swings even
 * half as far the other way (a vibrato does). */
const ORNAMENT_GUARD_EDGE = 0.25;
const ORNAMENT_GUARD_PEAK = 0.5;
const ORNAMENT_GUARD_SEC = 0.2;
const ORNAMENT_GUARD_AROUND_SEC = 0.1;

/**
 * 0-1 per frame of a note: how much of it is a quick ornament — a grace note, a turn, a flick up to
 * the next note and back, 40-150ms, too short or too smooth to be split out as a note of its own
 * (splitOrnaments needs 50ms held within ±0.35 of a level). Inside the note, its drift correction,
 * narrowing and lock read the ornament as wobble and pulled it onto the note's center: on the
 * owner's takes, 31 of 347 such turns lost more than half of their size (2026-12-24, "it pulls the
 * word instead of the run"). Guarded, the ornament keeps its shape and moves with its note, so it
 * lands on pitch wherever the note does. Read on the pitch track lightly smoothed (±10ms), not on
 * the note's ±40ms-smoothed `semis`, which flattens a 60ms flick to half its size. Edges eased over
 * ±20ms. On synthetic singing with a known melody, ornaments landing on their own note went from
 * 61% to 70%.
 */
function ornamentGuard(sung: ArrayLike<number>, center: number, frameSec: number): Float32Array {
  const n = sung.length;
  const mask = new Float32Array(n);
  const around = Math.max(1, Math.round(ORNAMENT_GUARD_AROUND_SEC / frameSec));
  for (let i = 0; i < n;) {
    const side = Math.sign(sung[i] - center);
    if (Math.abs(sung[i] - center) <= ORNAMENT_GUARD_EDGE) {
      i++;
      continue;
    }
    let j = i;
    let peak = 0;
    while (j < n && (sung[j] - center) * side > ORNAMENT_GUARD_EDGE) {
      peak = Math.max(peak, (sung[j] - center) * side);
      j++;
    }
    if (peak >= ORNAMENT_GUARD_PEAK && (j - i) * frameSec <= ORNAMENT_GUARD_SEC) {
      let opposite = 0;
      for (let k = Math.max(0, i - around); k < Math.min(n, j + around); k++) {
        opposite = Math.max(opposite, (center - sung[k]) * side);
      }
      if (opposite < 0.5 * peak) mask.fill(1, i, j);
    }
    i = j;
  }
  const ease = Math.max(1, Math.round(0.02 / frameSec));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let m = 0;
    for (let k = Math.max(0, i - ease); k <= Math.min(n - 1, i + ease); k++) {
      m = Math.max(m, mask[k] * (1 - Math.abs(k - i) / (ease + 1)));
    }
    out[i] = m;
  }
  return out;
}

/** Note lock (see shiftTrack): how much of each frame inside a note is pulled onto the note itself
 * — the voice's own fast wobble taken out — reached at 0.95. It's what made the tuning audible:
 * hard-tune's frame-by-frame lock at the old 93-97% put 84-97% of each note within 15 cents of it,
 * but it came with instant jumps from note to note and stair-steps through slides, which the owner
 * heard as robotic and as a flutter (2026-11-30). The lock alone, eased over LOCK_RAMP_SEC at each
 * end of a note, gets 76-91% with a third fewer added steps and no stairs. */
const LOCK_MAX = 0.6;
const LOCK_RAMP_SEC = 0.06;
/** Drift and narrowing ease in over a note's first 50ms — its scoop/attack, the singer's own. */
const ATTACK_SEC = 0.05;
const ATTACK_MIN_SEC = 0.035;

/** Strength where hard-tune starts fading in (see shiftTrack) — well above AI mastering's range
 * (AUTO_MAX), so the instant note-to-note jumps and stair-stepped slides stay the slider's
 * deliberate effect. */
const HARD_TUNE_FROM = 0.96;
/** Semitones: in hard-tune, how much closer another note must be before the snap moves to it. */
const HARD_TUNE_HYSTERESIS = 0.2;

/**
 * TD-PSOLA (pitch-synchronous overlap-add) resynthesis. The voice is cut into two-period grains
 * centered on its own pitch pulses, and the grains are laid back down closer together (higher
 * pitch) or further apart (lower) — each grain itself is never resampled, so the vocal tract's
 * formants stay where they are and a shifted note still sounds like the same singer, without the
 * phasey warble of plain grain resampling. Outside the stretches being moved (`activeAt`), and
 * through unvoiced ones, each grain goes back exactly where it came from, which reconstructs the
 * original — and puts the output back in phase with it at the start of every corrected note, so
 * applyPitchCorrection can crossfade between the two.
 */
function psola(
  input: Float32Array,
  marks: Int32Array,
  periods: Float32Array,
  voiced: Uint8Array,
  shiftAt: (sample: number) => number,
  activeAt: (sample: number) => boolean,
): Float32Array {
  const n = input.length;
  const out = new Float32Array(n);
  const weight = new Float32Array(n);
  let k = 0;
  let ts = marks.length > 0 ? marks[0] : 0;
  let wasResync = true;
  while (ts < n && marks.length > 0) {
    while (k + 1 < marks.length && Math.abs(marks[k + 1] - ts) <= Math.abs(marks[k] - ts)) k++;
    const m = marks[k];
    const period = periods[k];
    const half = Math.max(2, Math.round(period));
    const resync = !voiced[k] || !activeAt(Math.round(ts));
    // Entering a moved stretch: start on the pulse itself. Coming out of the ~6ms unvoiced steps,
    // `ts` lands anywhere up to a period from the first voiced mark; that offset then rode along
    // the whole stretch, leaving `ts` near halfway between pulses, where the nearest-mark pick
    // flipped back and forth — a cycle repeated here, one skipped there, heard as little jumps and
    // octave blips even with no shift at all (only 83-91% of frames within 10 cents of the input
    // at a shift of 0, measured on real takes; 99-100% with this and the spacing below).
    if (!resync && wasResync) ts = m;
    wasResync = resync;
    const shift = resync ? 0 : shiftAt(Math.round(ts));
    const dst = resync ? m : Math.round(ts);
    for (let j = -half; j <= half; j++) {
      const src = m + j;
      const d = dst + j;
      if (src < 0 || src >= n || d < 0 || d >= n) continue;
      const w = 0.5 + 0.5 * Math.cos((Math.PI * j) / half);
      out[d] += input[src] * w;
      weight[d] += w;
    }
    // Each grain is followed by the next one at its own pulse's real distance to the next pulse,
    // scaled — the voice's own cycle-to-cycle timing, so with no shift every grain goes back
    // where it came from, and a mark placed a little off its pulse is cancelled by its own grain
    // instead of being written into the output. The smoothed period stands in at a slipped mark.
    const spacing =
      !resync &&
      k + 1 < marks.length &&
      voiced[k + 1] &&
      Math.abs((marks[k + 1] - m) / period - 1) < 0.2
        ? marks[k + 1] - m
        : period;
    const next = (resync ? m : ts) + (resync ? period : spacing / 2 ** (shift / 12));
    // Always move forward, even through a run of marks bunched closer than a period.
    ts = Math.max(next, ts + 1);
  }
  for (let i = 0; i < n; i++) out[i] = weight[i] > 1e-3 ? out[i] / Math.max(weight[i], 0.25) : 0;
  return out;
}

/**
 * Pitch marks: one per glottal pulse through voiced stretches, and a fixed ~6ms step through
 * unvoiced ones. The first pulse of a stretch is the low-passed waveform's peak within one period;
 * each one after is wherever the waveform best matches the previous pulse's (normalized
 * cross-correlation, searched a quarter period either side of one period on) — so every grain is
 * cut at the same point of its cycle. Picking the highest peak there instead, as this used to, let
 * marks hop between the near-equal peaks a voice's harmonics put in each period, and each hop came
 * out as a jolt in the resynthesized pitch.
 *
 * The period each mark carries — what PSOLA spaces the output grains by — is the marks' own local
 * spacing (over ±MARK_PERIOD_SPAN pulses), not the pitch track's frame estimate: that estimate
 * jitters by tens of cents frame to frame on a phone take, and spacing grains by it wrote the
 * jitter into the output as a rough warble on every corrected note. Measured on real phone takes
 * shifted by a constant 30 cents: frames landing within ±10 cents of the shift went from 49-65% to
 * 81-89%. (psola itself now steps grain to grain by the marks' real spacing; this smoothed period
 * sizes the grains and stands in where a mark slipped.)
 */
const MARK_PERIOD_SPAN = 2;

function pitchMarks(data: Float32Array, sampleRate: number, track: PitchTrack) {
  const marks: number[] = [];
  const periods: number[] = [];
  const voiced: number[] = [];
  const unvoicedStep = Math.round(sampleRate * 0.006);
  const periodAt = (t: number) => {
    const frame = Math.round((t - track.frameSize / 2) / track.hop);
    const f0 = track.f0[Math.min(track.f0.length - 1, Math.max(0, frame))];
    return f0 ? sampleRate / f0 : null;
  };
  const n = data.length;
  let t = 0;
  let lastVoiced = false;
  while (t < n) {
    const period = periodAt(t);
    if (period == null) {
      marks.push(t);
      periods.push(unvoicedStep);
      voiced.push(0);
      t += unvoicedStep;
      lastVoiced = false;
      continue;
    }
    let mark: number;
    if (!lastVoiced) {
      const hi = Math.min(n - 1, Math.round(t + period));
      mark = t;
      for (let i = t; i <= hi; i++) if (data[i] > data[mark]) mark = i;
    } else {
      const prev = marks[marks.length - 1];
      const half = Math.round(period / 2);
      const lo = Math.max(prev + 1, Math.round(t - period / 4));
      const hi = Math.min(n - 1 - half, Math.round(t + period / 4));
      mark = Math.max(lo, Math.min(t, hi));
      let best = -Infinity;
      for (let c = lo; c <= hi; c++) {
        let xy = 0;
        let yy = 0;
        for (let j = -half; j <= half; j++) {
          const p = prev + j;
          const x = p >= 0 ? data[p] : 0;
          const y = data[c + j] ?? 0;
          xy += x * y;
          yy += y * y;
        }
        const score = yy > 0 ? xy / Math.sqrt(yy) : -Infinity;
        if (score > best) {
          best = score;
          mark = c;
        }
      }
    }
    if (marks.length > 0 && mark <= marks[marks.length - 1]) mark = marks[marks.length - 1] + 1;
    marks.push(mark);
    periods.push(period);
    voiced.push(1);
    lastVoiced = true;
    t = mark + Math.round(period);
  }

  const span = MARK_PERIOD_SPAN;
  const trackPeriods = periods.slice();
  for (let k = span; k + span < marks.length; k++) {
    let allVoiced = true;
    for (let j = k - span; j <= k + span; j++) if (!voiced[j]) allVoiced = false;
    if (!allVoiced) continue;
    const local = (marks[k + span] - marks[k - span]) / (2 * span);
    // A mark that slipped a whole period (a missed or doubled pulse) would make this wildly off;
    // the track's estimate stands in there.
    if (Math.abs(local / trackPeriods[k] - 1) < 0.2) periods[k] = local;
  }
  return {
    marks: Int32Array.from(marks),
    periods: Float32Array.from(periods),
    voiced: Uint8Array.from(voiced),
  };
}

/**
 * Destructively retunes the buffer: track the sung pitch, split it into notes, decide a per-frame
 * shift (see shiftTrack), and resynthesize with PSOLA. `strength` is 0-1 (the slider), or
 * "auto" — AI mastering's phrase-by-phrase strength (see autoStrengthCurve); 1 is hard-tune.
 * Notes are aimed at the song's scale when one is given (see targetNoteFreq), on the backing
 * track's own tuning (`referenceA4`, see song-analysis.ts's tuningCents). Only the stretches
 * actually being moved come from the resynthesis, crossfaded in and out over ~10ms; the rest of
 * the take stays the original samples. Pitch marks come from channel 0 and are applied to every
 * channel, so a stereo take stays phase-coherent.
 */
export function applyPitchCorrection(
  buffer: AudioBuffer,
  strength: PitchStrength,
  scaleMap?: ScaleMap,
  referenceA4 = 440,
): TunedStrength {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, ch) =>
    buffer.getChannelData(ch),
  );
  return correctPitchChannels(channels, buffer.sampleRate, strength, scaleMap, referenceA4);
}

/** applyPitchCorrection on raw channels, in place — the form a worker can run. Returns the
 * strength it tuned at (see TunedStrength). */
export function correctPitchChannels(
  channels: Float32Array[],
  sampleRate: number,
  strength: PitchStrength,
  scaleMap?: ScaleMap,
  referenceA4 = 440,
): TunedStrength {
  const fixed = strength === "auto" ? null : Math.min(1, Math.max(0, strength));
  if (fixed === 0 || channels.length === 0) return UNTOUCHED;
  const data = channels[0];
  const track = trackPitch(data, sampleRate);
  const { notes, bias, scaleAt } = segmentNotes(track, sampleRate, scaleMap, referenceA4);
  if (notes.length === 0) return UNTOUCHED;
  const strengthAt =
    fixed == null
      ? autoStrengthCurve(track, notes, bias, sampleRate, scaleAt, referenceA4)
      : new Float32Array(track.f0.length).fill(fixed);
  let sum = 0;
  let frames = 0;
  let low = Infinity;
  let high = 0;
  for (const note of notes) {
    const at = strengthAt[(note.start + note.end) >> 1];
    sum += at * (note.end - note.start);
    frames += note.end - note.start;
    low = Math.min(low, at);
    high = Math.max(high, at);
  }
  const tuned = { average: sum / frames, low, high };
  const { shifts, active } = shiftTrack(
    track,
    notes,
    strengthAt,
    sampleRate,
    scaleAt,
    referenceA4,
    bias,
  );
  if (!active.includes(1)) return UNTOUCHED;
  const frameOf = (sample: number) =>
    Math.min(
      shifts.length - 1,
      Math.max(0, Math.round((sample - track.frameSize / 2) / track.hop)),
    );
  const shiftAt = (sample: number) => shifts[frameOf(sample)];
  const activeAt = (sample: number) => active[frameOf(sample)] === 1;
  const { marks, periods, voiced } = pitchMarks(track.filtered, sampleRate, track);

  // How much of each sample comes from the resynthesis: the active mask, edges ramped over ±5ms
  // (a moving average over prefix sums).
  const n = data.length;
  const radius = Math.round(0.005 * sampleRate);
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + active[frameOf(i)];
  const mixAt = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - radius);
    const hi = Math.min(n, i + radius + 1);
    mixAt[i] = (prefix[hi] - prefix[lo]) / (hi - lo);
  }
  for (const channel of channels) {
    const shifted = psola(channel, marks, periods, voiced, shiftAt, activeAt);
    for (let i = 0; i < n; i++) channel[i] += (shifted[i] - channel[i]) * mixAt[i];
  }
  return tuned;
}

/**
 * Fixed-ratio, duration-preserving pitch shift of a whole buffer, in place — a manual key change
 * of a backing track (see key-shift.ts for how, and why the grain shifter that used to be here
 * left the bass and chords in the old key).
 */
export function shiftPitchSemitones(buffer: AudioBuffer, semitones: number): void {
  if (semitones === 0) return;
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, ch) =>
    buffer.getChannelData(ch),
  );
  const shifted = shiftChannelsSemitones(channels, buffer.sampleRate, semitones);
  shifted.forEach((data, ch) => buffer.getChannelData(ch).set(data));
}

// ---- Off the main thread -----------------------------------------------------------------------
// Detection + PSOLA is plain number crunching over the whole take: on a 3-minute stereo take it's
// about a second per pass on a laptop and several on a phone, and AI mastering runs three passes
// back to back. On the main thread that froze the whole Studio (buttons, playback position, the
// step list) for that long. A GPU wouldn't buy much here — YIN's per-frame lag search and PSOLA's
// pitch-synchronous grains are sequential, data-dependent loops, not the wide uniform math a
// shader wants — so the win is a worker: same code, same result, the page stays responsive.

type PitchJob =
  | {
      op: "analyze";
      data: Float32Array;
      sampleRate: number;
      scaleMap?: ScaleMap;
      referenceA4: number;
    }
  | {
      op: "correct";
      channels: Float32Array[];
      sampleRate: number;
      strength: PitchStrength;
      scaleMap?: ScaleMap;
      referenceA4: number;
    };

/** Worker side: runs one job and posts the result back (channels transferred, not copied). */
export function runPitchJob(job: PitchJob): { result: unknown; transfer: Transferable[] } {
  if (job.op === "analyze") {
    return {
      result: analyzePitchData(job.data, job.sampleRate, job.scaleMap, job.referenceA4),
      transfer: [],
    };
  }
  const used = correctPitchChannels(
    job.channels,
    job.sampleRate,
    job.strength,
    job.scaleMap,
    job.referenceA4,
  );
  return { result: { channels: job.channels, used }, transfer: job.channels.map((c) => c.buffer) };
}

function runOffThread<T>(job: PitchJob, transfer: Transferable[], fallback: () => T): Promise<T> {
  let worker: Worker;
  try {
    worker = new Worker(new URL("./pitch-correct.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return Promise.resolve(fallback());
  }
  return new Promise<T>((resolve) => {
    worker.onmessage = (e: MessageEvent<T>) => {
      worker.terminate();
      resolve(e.data);
    };
    worker.onerror = () => {
      worker.terminate();
      resolve(fallback());
    };
    worker.postMessage(job, transfer);
  });
}

/** analyzePitch on a worker thread (a copy of channel 0 goes over; `buffer` isn't touched). */
export function analyzePitchOffThread(
  buffer: AudioBuffer,
  scaleMap?: ScaleMap,
  referenceA4 = 440,
): Promise<PitchProfile> {
  const data = buffer.getChannelData(0).slice();
  return runOffThread<PitchProfile>(
    {
      op: "analyze",
      data,
      sampleRate: buffer.sampleRate,
      scaleMap,
      referenceA4,
    },
    [data.buffer],
    () => analyzePitch(buffer, scaleMap, referenceA4),
  );
}

/**
 * applyPitchCorrection on a worker thread. Works on copies and writes the corrected channels back
 * into `buffer` only if `commit()` (checked on arrival) still says yes — so a result that's been
 * overtaken (a newer slider value, AI mastering restarting, a different take loaded) never lands
 * on top of newer audio. Resolves to the strength it tuned at (see correctPitchChannels) when it
 * wrote, null when it didn't.
 */
export async function applyPitchCorrectionOffThread(
  buffer: AudioBuffer,
  strength: PitchStrength,
  scaleMap?: ScaleMap,
  referenceA4 = 440,
  commit: () => boolean = () => true,
): Promise<TunedStrength | null> {
  if (strength !== "auto" && Math.min(1, Math.max(0, strength)) <= 0) {
    return commit() ? UNTOUCHED : null;
  }
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, ch) =>
    buffer.getChannelData(ch).slice(),
  );
  const { channels: corrected, used } = await runOffThread<{
    channels: Float32Array[];
    used: TunedStrength;
  }>(
    {
      op: "correct",
      channels,
      sampleRate: buffer.sampleRate,
      strength,
      scaleMap,
      referenceA4,
    },
    channels.map((c) => c.buffer),
    () => {
      const local = Array.from({ length: buffer.numberOfChannels }, (_, ch) =>
        buffer.getChannelData(ch).slice(),
      );
      return {
        channels: local,
        used: correctPitchChannels(local, buffer.sampleRate, strength, scaleMap, referenceA4),
      };
    },
  );
  if (!commit()) return null;
  corrected.forEach((c, ch) => buffer.getChannelData(ch).set(c));
  return used;
}
