import { audioBufferToWavBlob } from "./wav-encoder";
import { shiftPitchSemitones } from "./pitch-correct";
import { estimateBleedDelaySeconds } from "./bleed-align";
import { reduceNoiseOffThread } from "./noise-reduction";
import { fetchMedia } from "./media-cache";

const RENDER_TIMEOUT_MS = 20_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export type SignalProfile = {
  noiseFloorDb: number;
  vocalLevelDb: number;
  /** Relative high-frequency energy of the take's voiced (non-noise) windows, from a simple
   * first-difference proxy — roughly 0 (dull/muffled) to 0.5+ (bright/airy). Not a real spectral
   * analysis, just enough signal to tell a dull take from a bright one. */
  brightness: number;
};

/**
 * Measures this specific take's actual noise floor, typical singing level, and rough tonal
 * brightness from real short-window data, instead of assuming every recording behaves the same.
 * The gate's threshold and the auto-leveling gain in processRecording, and Studio's "Auto Master"
 * preset, are all derived from these numbers — so a quiet room and a noisy one, or a soft singer
 * and a loud one, each get treated for what they actually are rather than run through one fixed
 * setting regardless of content.
 */
export function analyzeSignal(buffer: AudioBuffer): SignalProfile {
  const data = buffer.getChannelData(0);
  const windowSize = Math.max(1, Math.floor(buffer.sampleRate * 0.02)); // 20ms windows
  const windowDb: number[] = [];
  const windowBrightness: number[] = [];
  for (let i = 0; i < data.length; i += windowSize) {
    const end = Math.min(data.length, i + windowSize);
    let sumSquares = 0;
    let diffSumSquares = 0;
    for (let j = i; j < end; j++) {
      sumSquares += data[j] * data[j];
      if (j > i) {
        const d = data[j] - data[j - 1];
        diffSumSquares += d * d;
      }
    }
    const rms = Math.sqrt(sumSquares / (end - i));
    windowDb.push(rms > 0 ? 20 * Math.log10(rms) : -100);
    // A sample-to-sample difference is a crude high-pass — energy in the diff relative to energy
    // in the raw window is a cheap stand-in for "how much high end is actually in here."
    windowBrightness.push(sumSquares > 0 ? diffSumSquares / sumSquares : 0);
  }
  const sortedDb = [...windowDb].sort((a, b) => a - b);
  const percentile = (p: number) => sortedDb[Math.floor(p * (sortedDb.length - 1))] ?? -100;
  const noiseFloorDb = percentile(0.1); // quietest tenth of the take — the room/hiss floor between phrases
  const vocalLevelDb = percentile(0.85); // near the loud end without being skewed by rare transient peaks

  // Brightness only means something on windows that are actually voice, not silence/hiss —
  // averaging just the loud-enough ones keeps a quiet room's noise character from skewing it.
  const activeBrightness = windowDb
    .map((db, i) => (db >= noiseFloorDb + 6 ? windowBrightness[i] : null))
    .filter((v): v is number => v != null);
  const brightness =
    activeBrightness.length > 0
      ? activeBrightness.reduce((a, b) => a + b, 0) / activeBrightness.length
      : 0.3;

  return { noiseFloorDb, vocalLevelDb, brightness };
}

/**
 * Where the gate in applyNoiseGate kicks in, derived from a take's own measured noise floor
 * rather than one fixed number — clamped so a very noisy room doesn't push the threshold up into
 * the vocal itself, and a very quiet one doesn't leave it so low the gate never engages. Shared by
 * processRecording (below) and Studio's "AI Mastering" so both land on the same threshold for the
 * same take.
 */
export function noiseGateThresholdFor(profile: SignalProfile): number {
  return Math.min(-25, Math.max(-55, profile.noiseFloorDb + 8));
}

/**
 * Attenuates (not silences — a hard cut sounds choppier than a gentle dip) whatever's below the
 * threshold, with a short attack and a slower release so it doesn't chop the tails off words.
 * On phones especially, the backing track playing out of the speaker leaks straight into the
 * mic — that bleed sits in the gaps between phrases, and this is what actually cleans those up.
 * Nothing here can remove bleed that overlaps the voice itself; see the volume ducking and
 * headphone hint in record.tsx for that half of the fix.
 */
export function applyNoiseGate(
  buffer: AudioBuffer,
  thresholdDb: number,
  attackMs = 4,
  releaseMs = 180,
  // -24dB rather than the old -18.4dB (0.12): gated gaps were still audibly noisy at 0.12 with
  // backing-track bleed. Still a dip rather than a mute — a hard cut chops word tails choppier
  // than a deeper-but-gentle one.
  floorGain = 0.06,
): void {
  const thresholdLinear = 10 ** (thresholdDb / 20);
  const sampleRate = buffer.sampleRate;
  const attackSamples = Math.max(1, Math.floor((attackMs / 1000) * sampleRate));
  const releaseSamples = Math.max(1, Math.floor((releaseMs / 1000) * sampleRate));
  const windowSize = Math.max(1, Math.floor(sampleRate * 0.02)); // 20ms short-time RMS window

  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    const n = data.length;
    let sumSquares = 0;
    let currentGain = 1;
    for (let i = 0; i < n; i++) {
      const sample = data[i];
      sumSquares += sample * sample;
      if (i >= windowSize) sumSquares -= data[i - windowSize] * data[i - windowSize];
      const rms = Math.sqrt(sumSquares / Math.min(i + 1, windowSize));

      const targetGain = rms >= thresholdLinear ? 1 : floorGain;
      const step = targetGain > currentGain ? attackSamples : releaseSamples;
      currentGain += (targetGain - currentGain) / step;
      data[i] = sample * currentGain;
    }
  }
}

export type MixLevels = {
  /** Multiplier on the vocal's post-compression makeup gain. 1.4 (the default) is the baseline
   * "studio" loudness the chain was tuned around; callers can scale it up/down from a UI slider. */
  vocalGain?: number;
  /** Multiplier on the backing track's level under the vocal. 0.65 is the default balance. */
  backingGain?: number;
  /** Semitones to transpose the backing track by (a manual key change made live while recording —
   * see the pitch rail control in record.tsx) so the exported mix matches the key the vocal was
   * actually sung against, not the track's original key. 0 (the default) leaves it untouched. */
  backingPitchSemitones?: number;
  /** Where in the backing track the vocal actually started (KaraokeSegmentPicker's "choose a
   * part" start, in seconds) — the take was sung against the backing track playing from this
   * point, not from 0:00, so the backing track mixed in here has to start from the same point or
   * it lands seconds (sometimes minutes) out of sync with the vocal. 0 (the default) is "whole
   * song," which needs no offset. */
  backingStartOffsetSeconds?: number;
  /** How late the take runs behind the backing, as measured while recording (see
   * measureRecordLatency in record.tsx) — the fallback alignment for takes with no bleed in them
   * to measure it from (headphones), and the center of the bleed search for those that have. */
  recordLatencySeconds?: number;
  /** Run the fixed finishing chain (gate, EQ, de-ess, compression, limiter) on the vocal. true (the
   * default) for the one-shot mixes record.tsx and Fix a Section upload. Studio passes false: its
   * own chain (vocal-chain.ts) is then the only processing the voice gets — running both stacked
   * two compressors, two de-essers and two EQs on every take, and the first one's limiter had
   * already flattened the dynamics Studio's measurements were supposed to read. */
  finish?: boolean;
};

export type Stems = {
  /** The finished vocal on its own — gated, EQ'd, de-essed, compressed and limited, mono, the
   * same length as the raw take. */
  vocal: AudioBuffer;
  /** The backing track already lined up sample-for-sample with `vocal` (index 0 = the moment the
   * take started, bleed delay compensated — see alignBacking), the same length, unity gain. null
   * for an a-cappella take or when the backing track couldn't be fetched. */
  backing: AudioBuffer | null;
  /** How late the backing reached the mic, seconds, when its bleed was found in the take (and so
   * aligned the backing exactly); null when there was none to find and the record page's own
   * measurement did. Studio learns this phone's latency correction from it (latency-calibration.ts). */
  bleedSeconds: number | null;
};

/**
 * Cuts the backing track down to exactly the stretch the take was sung over: starting at
 * backingStartOffsetSeconds, shifted later by the bleed delay estimateBleedDelaySeconds measured
 * (or not at all when it found none), and padded/cut to the take's own length. Doing this once
 * here means every consumer — the offline mix below, and Studio's separate vocal/backing players —
 * can just play both from 0 together and be in sync, instead of each re-deriving offsets.
 */
function alignBacking(
  backing: AudioBuffer,
  length: number,
  offsetSeconds: number,
  delaySeconds: number,
): AudioBuffer {
  const out = new AudioBuffer({
    length,
    numberOfChannels: backing.numberOfChannels,
    sampleRate: backing.sampleRate,
  });
  const shift = Math.round((offsetSeconds - delaySeconds) * backing.sampleRate);
  for (let ch = 0; ch < backing.numberOfChannels; ch++) {
    const src = backing.getChannelData(ch);
    const dst = out.getChannelData(ch);
    const from = Math.max(0, -shift);
    const to = Math.min(length, src.length - shift);
    if (to > from) dst.set(src.subarray(from + shift, to + shift), from);
  }
  return out;
}

/** Catches anything the makeup gain pushes over 0dB so loudness never turns into hard digital
 * clipping. Release stays at 100ms — anything under ~50ms tracks the waveform itself rather than
 * its envelope and reads as distortion. */
function createLimiter(ctx: BaseAudioContext): DynamicsCompressorNode {
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -1;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.001;
  limiter.release.value = 0.1;
  return limiter;
}

const BAND_LOW_HZ = 80;
const BAND_HIGH_HZ = 18_000;
// Web Audio's high/low-pass Q is resonance in dB; −3.01 dB is Butterworth (flat, no bump at the
// corner) — see vocal-chain.ts.
const BUTTERWORTH_Q_DB = -3.0103;

/**
 * Trims the take to 80Hz-18kHz before anything else touches it. Below 80Hz a phone take holds
 * only rumble, handling thumps and AC hum; above 18kHz only hiss and codec debris — neither is
 * voice, and left in, both feed the noise profile, the gate's level reading and the compressor.
 * One Butterworth stage (12dB/oct) per edge, not a steeper cascade: a low E2 (82Hz) loses ~3dB
 * as it is, and the voice-specific low cut later (70-150Hz, under the singer's lowest note)
 * does the real shaping. Biquads add no delay, so the take stays aligned with the backing.
 */
async function bandLimitVocal(buffer: AudioBuffer): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(buffer.numberOfChannels, buffer.length, buffer.sampleRate);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = BAND_LOW_HZ;
  highpass.Q.value = BUTTERWORTH_Q_DB;
  let tail: AudioNode = source.connect(highpass);
  // At a sample rate whose Nyquist is at or under 18kHz there's nothing up there to cut.
  if (buffer.sampleRate / 2 > BAND_HIGH_HZ) {
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = "lowpass";
    lowpass.frequency.value = BAND_HIGH_HZ;
    lowpass.Q.value = BUTTERWORTH_Q_DB;
    tail = tail.connect(lowpass);
  }
  tail.connect(ctx.destination);
  source.start(0);
  return withTimeout(ctx.startRendering(), RENDER_TIMEOUT_MS, "Band-limit render");
}

/**
 * Turns a raw mic recording into a clean, studio-style vocal instead of the thin, boxy, dead-dry
 * sound of a phone voice memo: analyzes the actual take first (analyzeSignal) so the noise gate's
 * threshold and the auto-leveling gain both reflect what's really in this specific recording
 * rather than one fixed setting applied to everything, then runs spectral noise reduction
 * (noise-reduction.ts — the room removed from under the voice, not just between phrases), noise
 * gate, rumble cut, warmth +
 * presence EQ, a de-harshing high-shelf, a de-esser, compression + makeup gain, and a limiter.
 * Deliberately no reverb/room send — a phone take already carries the room it was sung in, and
 * anything added on top here reads as echo; Studio has a manual (filtered, short) reverb for
 * anyone who wants some on purpose.
 *
 * Returns the vocal and the (aligned) backing track as separate stems rather than one mix, so
 * Studio can keep processing the voice on its own — every effect there used to land on the whole
 * mixed song, drums and all. processRecording below sums them for anything that needs one file.
 *
 * Everything renders offline (OfflineAudioContext) from decoded buffers rather than mixing live
 * streams in real time — live mixing of independently-clocked sources (mic + a playing <video>) is
 * exactly what produces clicks at buffer boundaries; offline it's deterministic and glitch-free.
 * A backing-track download that stalls and a render that runs too long both give up rather than
 * leave the caller waiting forever (Save staying disabled indefinitely looks, to the user, like
 * "it won't let me save").
 */
export async function prepareStems(
  micBlob: Blob,
  backingTrackUrl?: string | null,
  levels: Omit<MixLevels, "backingGain"> = {},
  /** The AI-cleaned version of micBlob (functions/vocal-cleanup.ts) — same timeline, room and
   * bleed already removed. When given, it's what gets processed into the vocal stem; micBlob is
   * still decoded, but only to measure the bleed delay, since the bleed lives in the raw take. */
  cleanVocalBlob?: Blob,
): Promise<Stems> {
  const vocalGain = levels.vocalGain ?? 1.4;
  const backingPitchSemitones = levels.backingPitchSemitones ?? 0;
  const backingStartOffsetSeconds = Math.max(0, levels.backingStartOffsetSeconds ?? 0);
  const decodeCtx = new AudioContext();
  let micBuffer: AudioBuffer;
  let backingBuffer: AudioBuffer | null = null;
  let cleanBuffer: AudioBuffer | null = null;
  try {
    micBuffer = await decodeCtx.decodeAudioData(await micBlob.arrayBuffer());
    if (cleanVocalBlob) {
      cleanBuffer = await decodeCtx
        .decodeAudioData(await cleanVocalBlob.arrayBuffer())
        .catch(() => null); // fall back to the raw take rather than failing the session
    }
    if (backingTrackUrl) {
      try {
        // Usually already downloaded, or on its way, since the take was finished (media-cache.ts).
        // Only a download that stalls fails — a whole video on a phone connection can take far
        // longer than a fixed limit, and cutting it off left Studio with no playback at all.
        const blob = await fetchMedia(backingTrackUrl);
        backingBuffer = await decodeCtx.decodeAudioData(await blob.arrayBuffer());
        if (backingBuffer && backingPitchSemitones !== 0) {
          shiftPitchSemitones(backingBuffer, backingPitchSemitones);
        }
      } catch {
        backingBuffer = null; // proceed vocal-only rather than failing the whole recording
      }
    }
  } finally {
    await decodeCtx.close();
  }

  // Measured on the raw take, before the gate below thins out the bleed it's looking for. The
  // search is centered on the latency measured while recording, so it only has to find what that
  // measurement missed; with no bleed to find (headphones) the measurement is the alignment.
  const recordLatencySeconds = levels.recordLatencySeconds ?? 0;
  const bleedExtra = backingBuffer
    ? estimateBleedDelaySeconds(
        micBuffer.getChannelData(0),
        micBuffer.sampleRate,
        backingBuffer.getChannelData(0),
        backingBuffer.sampleRate,
        backingStartOffsetSeconds - recordLatencySeconds,
      )
    : null;
  const bleedDelaySeconds = backingBuffer ? recordLatencySeconds + (bleedExtra ?? 0) : 0;
  const bleedSeconds = bleedExtra == null ? null : bleedDelaySeconds;
  if (cleanBuffer) micBuffer = cleanBuffer;
  micBuffer = await bandLimitVocal(micBuffer);
  if (!cleanBuffer) {
    // The room comes out from under the voice itself, not just the gaps — see noise-reduction.ts.
    // The model-cleaned take above is already dry and quiet, so it skips this.
    for (let ch = 0; ch < micBuffer.numberOfChannels; ch++) {
      const reduced = await reduceNoiseOffThread(micBuffer.getChannelData(ch));
      micBuffer.copyToChannel(reduced, ch);
    }
  }

  if (levels.finish === false) {
    // Mono, unity gain, otherwise untouched — Studio gain-stages it and decides the rest.
    const vocal = new AudioBuffer({
      length: micBuffer.length,
      numberOfChannels: 1,
      sampleRate: micBuffer.sampleRate,
    });
    const out = vocal.getChannelData(0);
    for (let ch = 0; ch < micBuffer.numberOfChannels; ch++) {
      const data = micBuffer.getChannelData(ch);
      for (let i = 0; i < out.length; i++) out[i] += data[i] / micBuffer.numberOfChannels;
    }
    const backing = backingBuffer
      ? alignBacking(backingBuffer, vocal.length, backingStartOffsetSeconds, bleedDelaySeconds)
      : null;
    return { vocal, backing, bleedSeconds };
  }

  // Analyze this take before touching it — the gate threshold and the auto-leveling gain below
  // both come from what's actually in the recording, not a fixed guess.
  const profile = analyzeSignal(micBuffer);
  applyNoiseGate(micBuffer, noiseGateThresholdFor(profile));

  // Levels the take toward the compressor's own threshold before the caller's vocalGain
  // multiplier goes on top, so a naturally soft take and a naturally hot one both land in the
  // same ballpark instead of the same fixed multiplier under- or over-driving one of them.
  const targetVocalDb = -20;
  const autoGainDb = Math.min(12, Math.max(-6, targetVocalDb - profile.vocalLevelDb));
  const autoGainLinear = 10 ** (autoGainDb / 20);

  // Mono output — the source is a solo voice take (getUserMedia requests channelCount: 1), so
  // rendering to stereo would just duplicate identical samples into a second channel, doubling
  // the WAV's byte size for zero audible benefit.
  const offlineCtx = new OfflineAudioContext(1, micBuffer.length, micBuffer.sampleRate);

  const micSource = offlineCtx.createBufferSource();
  micSource.buffer = micBuffer;

  const highpass = offlineCtx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = 100; // cuts rumble/hum without touching the voice

  // Take-specific auto-leveling from analyzeSignal above — runs before the EQ/compressor so the
  // rest of the chain always sees a consistently-leveled signal regardless of how hot or quiet
  // the raw capture came in.
  const autoGain = offlineCtx.createGain();
  autoGain.gain.value = autoGainLinear;

  // A phone mic recording on its own is thin and boxy, which is exactly what makes it read as "a
  // voice message" instead of a vocal take: warmth adds a little body back in, presence lifts
  // clarity. Kept deliberately light — warmth's low-mid boost and airRolloff's high cut both read
  // as "muffled" if pushed too far, and stack with whatever the browser's own noise suppression
  // already darkened.
  const warmth = offlineCtx.createBiquadFilter();
  warmth.type = "lowshelf";
  warmth.frequency.value = 200;
  warmth.gain.value = 1.3;

  // Duller takes get more presence lift and a gentler high cut, brighter takes get less lift and
  // more high cut — pushing a bright take by the same amount that helps a dull one just turns it
  // harsh/sibilant. profile.brightness: 0 = dull, 0.5+ = airy (see analyzeSignal).
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const presenceDb = clamp(4.5 - profile.brightness * 6, 1.5, 4.5);
  const airRolloffDb = clamp(-1 - profile.brightness * 4, -5, -1);

  const presence = offlineCtx.createBiquadFilter();
  presence.type = "peaking";
  presence.frequency.value = 3000;
  presence.Q.value = 1;
  presence.gain.value = presenceDb; // gentle clarity/intelligibility lift, not a full EQ makeover

  const airRolloff = offlineCtx.createBiquadFilter();
  airRolloff.type = "highshelf";
  airRolloff.frequency.value = 10_000;
  airRolloff.gain.value = airRolloffDb; // takes the edge off sibilance, not the sparkle

  // De-esser: a phone mic's sibilant peaks (5-9kHz "s"/"t" sounds) are exactly what reads as
  // harsh/lo-fi even after everything else is clean, and a blanket high-shelf cut (airRolloff
  // above) can't tame just the sibilant spikes without also dulling the rest of the top end.
  // Splitting into two bands and compressing only the sibilant one hard/fast — then summing back
  // with the untouched low band — ducks harsh S's without touching normal high-frequency detail.
  const deEssSplitHz = 6000;
  const deEssLow = offlineCtx.createBiquadFilter();
  deEssLow.type = "lowpass";
  deEssLow.frequency.value = deEssSplitHz;
  const deEssHigh = offlineCtx.createBiquadFilter();
  deEssHigh.type = "highpass";
  deEssHigh.frequency.value = deEssSplitHz;
  const deEsser = offlineCtx.createDynamicsCompressor();
  deEsser.threshold.value = -34; // sibilant band sits well above normal voiced energy, so this
  // mostly leaves speech alone and only grabs the spikes
  deEsser.knee.value = 6;
  deEsser.ratio.value = 6;
  deEsser.attack.value = 0.001; // fast enough to catch a sibilant transient before it registers
  deEsser.release.value = 0.05;
  const deEssSum = offlineCtx.createGain();

  const compressor = offlineCtx.createDynamicsCompressor();
  compressor.threshold.value = -20;
  compressor.knee.value = 12;
  compressor.ratio.value = 4;
  compressor.attack.value = 0.003;
  compressor.release.value = 0.25;

  const makeupGain = offlineCtx.createGain();
  makeupGain.gain.value = vocalGain;

  micSource
    .connect(highpass)
    .connect(autoGain)
    .connect(warmth)
    .connect(presence)
    .connect(airRolloff);
  airRolloff.connect(deEssLow).connect(deEssSum);
  airRolloff.connect(deEssHigh).connect(deEsser).connect(deEssSum);
  deEssSum.connect(compressor).connect(makeupGain);
  makeupGain.connect(createLimiter(offlineCtx)).connect(offlineCtx.destination);
  micSource.start(0);

  const vocal = await withTimeout(offlineCtx.startRendering(), RENDER_TIMEOUT_MS, "Offline render");
  const backing = backingBuffer
    ? alignBacking(backingBuffer, vocal.length, backingStartOffsetSeconds, bleedDelaySeconds)
    : null;
  return { vocal, backing, bleedSeconds };
}

/** prepareStems, summed into the one finished file record.tsx and Fix a Section upload. */
export async function processRecording(
  micBlob: Blob,
  backingTrackUrl?: string | null,
  levels: MixLevels = {},
): Promise<Blob> {
  const { vocal, backing } = await prepareStems(micBlob, backingTrackUrl, levels);
  if (!backing) return audioBufferToWavBlob(vocal, 16);

  // Stereo whenever the backing is: the mono vocal sits in the center and the arrangement keeps
  // its width — folding a produced instrumental to mono is a big part of what made exports sound
  // like a phone recording instead of a record.
  const offlineCtx = new OfflineAudioContext(
    backing.numberOfChannels > 1 ? 2 : 1,
    vocal.length,
    vocal.sampleRate,
  );
  const limiter = createLimiter(offlineCtx);
  limiter.connect(offlineCtx.destination);
  const vocalSource = offlineCtx.createBufferSource();
  vocalSource.buffer = vocal;
  vocalSource.connect(limiter);
  const backingSource = offlineCtx.createBufferSource();
  backingSource.buffer = backing;
  const backingGain = offlineCtx.createGain();
  backingGain.gain.value = levels.backingGain ?? 0.65; // sits under the vocal, not over it
  backingSource.connect(backingGain).connect(limiter);
  vocalSource.start(0);
  backingSource.start(0);

  const rendered = await withTimeout(
    offlineCtx.startRendering(),
    RENDER_TIMEOUT_MS,
    "Offline render",
  );
  return audioBufferToWavBlob(rendered, 16);
}
