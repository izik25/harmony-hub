import * as Tone from "tone";
import { generateImpulseResponse } from "./impulse-response";
import { phraseEndEnvelope } from "./vocal-prep";
import type { LayerKind } from "./vocal-layer-types";

/**
 * Studio's vocal chain — one standard lead-vocal chain in the usual order, every stage set from
 * published engineering practice rather than taste:
 *
 *   trim (to −18 dBFS) → high-pass 24dB/oct → mud cut → de-esser (split-band) → compressor
 *   (3.5:1, fast) → leveler (3:1, slow) → presence → air shelf → saturation → trim back → dry
 *   + plate reverb send + delay send + doubler send + delay-throw send → vocal level ─┐
 *   backing → backing level ─┴→ master gain → limiter (−1 dB ceiling)
 *
 * Gain staging matters more than any single knob: the compressor and de-esser thresholds below are
 * defined relative to −18 dBFS, so the trim brings every take there first (whatever level it was
 * recorded at) and the output trim hands the same level back — those stages then do what their
 * settings say on a quiet take and a hot one alike.
 */

/** Everything the Studio sliders and AI mastering control. */
export type MixSettings = {
  /** Playback speed, %. */
  speed: number;
  /** Gain-staging trim (dB) that brings the take's loud passages to −18 dBFS — measured on load. */
  inputTrimDb: number;
  /** 0-100 → high-pass at 50-150Hz. */
  lowCut: number;
  /** dB cut at ~300Hz, 0-6. */
  mudCutDb: number;
  /** 0-100 → 0-8 dB of gain reduction on the loudest "s" sounds. */
  deEss: number;
  /** Level (dBFS, before the trim) of the take's loudest sibilance — what deEss is relative to. */
  deEssRefDb: number;
  /** De-esser crossover, Hz. */
  deEssHz: number;
  /** 0-100 → 0-9 dB of gain reduction on loud phrases, at 3.5:1. */
  compression: number;
  /** 0-100 → 0-6 dB of gain reduction from a second, slow compressor after the first — the
   * two-stage "fast catches the peaks, slow evens out the phrases" chain of a pop lead (an 1176
   * into an LA-2A, classically). */
  leveler: number;
  /** dB at ~3.2kHz, −6..6. */
  presenceDb: number;
  /** dB high shelf from 10kHz, −6..6. */
  airDb: number;
  /** 0-100 → the voice band-limited to an old radio's 350-3400Hz (crossfaded in, so 0 is the
   * untouched voice) — the Lo-Fi vocal style. */
  lofi: number;
  /** 0-100 → parallel soft saturation blend. */
  warmth: number;
  /** 0-100 → reverb send. */
  reverb: number;
  /** 0-100 → plate RT60 0.6-2.4s (see reverbTailSeconds). */
  reverbSize: number;
  /** Reverb pre-delay, seconds. */
  preDelay: number;
  /** 0-100 → delay send. */
  delay: number;
  /** Delay time, seconds — a dotted eighth of the song's tempo when AI mastering found one. */
  delayTime: number;
  /** 0-100 → doubler send: two copies of the voice micro-pitched ±7 cents and ~15-22ms late,
   * panned left and right — the classic "micro-shift" that makes a lead sound wide and expensive
   * without reading as an effect. */
  width: number;
  /** 0-100 → delay-throw send: an echo caught only on the last word of each sung line (see
   * phraseEndEnvelope), repeating into the pause after it. */
  throws: number;
  /** Delay-throw time, seconds — a quarter note of the song's tempo when AI mastering found one. */
  throwTime: number;
  /** Master gain into the limiter, dB. */
  gainDb: number;
  /** Mix balance, %. */
  vocalVolume: number;
  playbackVolume: number;
};

export const DEFAULT_MIX: MixSettings = {
  speed: 100,
  inputTrimDb: 0,
  lowCut: 30,
  mudCutDb: 0,
  deEss: 0,
  deEssRefDb: -30,
  deEssHz: 6500,
  compression: 35,
  presenceDb: 0,
  airDb: 0,
  lofi: 0,
  warmth: 0,
  // A light touch by default; AI mastering sets the real amount from the song.
  reverb: 15,
  reverbSize: 30,
  preDelay: 0.03,
  delay: 0,
  delayTime: 0.375,
  // Off until AI mastering (or the user) turns them on, so a take that hasn't been mastered
  // sounds exactly as before.
  leveler: 0,
  width: 0,
  throws: 0,
  throwTime: 0.5,
  gainDb: 0,
  // 115/95 match record.tsx's initial auto-mix.
  vocalVolume: 115,
  playbackVolume: 95,
};

export const reverbTailSeconds = (size: number) => 0.6 + (size / 100) * 1.8;
export const compressionGrDb = (compression: number) => (compression / 100) * 9;
export const levelerGrDb = (leveler: number) => (leveler / 100) * 6;
export const deEssGrDb = (deEss: number) => (deEss / 100) * 8;

const COMP_RATIO = 3.5;
const LEVEL_RATIO = 3;
const LEVEL_KNEE = 10;
const DE_ESS_RATIO = 4;
const STAGED_LEVEL_DB = -18;
// The compressor's detector follows the signal's peaks, which on a staged vocal's loud phrases ride
// about 3dB over the −18 RMS level — measured: thresholds set from −18 itself took ~2dB more than
// asked. Thresholds are set from this so the dial's gain reduction is what actually happens.
const DETECTOR_LEVEL_DB = STAGED_LEVEL_DB + 3;
// Two Web Audio DynamicsCompressorNode behaviors every compressor here has to account for, both
// measured in Chromium:
//  - a fixed 6ms lookahead (truncated to whole samples) — the de-esser's untouched low band and
//    the backing are delayed to match, so nothing smears or drifts off the beat;
//  - built-in makeup gain, (1 / full-range gain)^0.6 per the spec — e.g. +8dB at a −22dB
//    threshold — applied to everything, quiet signals included. Left in, it makes the compressor
//    slider a volume knob and turns the de-esser into a treble boost; makeupDb models it
//    (within ~0.1dB above a −5dB threshold) so each compressor's output is trimmed back by it.
const compressorLatency = (sampleRate: number) => Math.floor(0.006 * sampleRate) / sampleRate;
const makeupDb = (threshold: number, ratio: number, knee: number) =>
  Math.max(0, 0.6 * (1 - 1 / ratio) * (-threshold - 0.43 * knee));
const COMP_KNEE = 6;
const DE_ESS_KNEE = 3;
const LIMITER_THRESHOLD = -1;
// Web Audio's high/low-pass Q is resonance in dB; −3.01 dB is Butterworth, and two cascaded
// Butterworth stages at the same frequency make a Linkwitz-Riley crossover whose low and high
// halves sum back flat. Built from Tone.BiquadFilter, which passes Q straight to the native node —
// Tone.Filter only accepts a positive Q.
const BUTTERWORTH_Q_DB = -3.0103;
const butterworth = (type: "lowpass" | "highpass") =>
  new Tone.BiquadFilter({ type, frequency: 1000, Q: BUTTERWORTH_Q_DB });

/** Echo ducking (see buildChain): dB the repeats go down while the voice sings. */
const DELAY_DUCK_DB = 8;
/** Plate ducking, the same way but lighter: the reverb stays around the voice while it sings and
 * opens up in the gaps. */
const REVERB_DUCK_DB = 4;
/** The voice's rectified level at `air` (staged loud passages ≈ 0.11) where the echo starts
 * ducking (−40 dBFS, under any sung note) and where it's ducked in full (~7dB under a loud
 * passage, so a soft note ducks it too). */
const DUCK_FROM = 0.01;
const DUCK_FULL = 0.05;
/** Envelope smoothing, Hz. */
const DUCK_SMOOTH_HZ = 4;
/** Scales the envelope into the shaper's −1..1 input, where its curve has the resolution. */
const DUCK_SCALE = 8;
const smoothstep = (lo: number, hi: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};

type Doubler = {
  send: Tone.Gain;
  highpass: Tone.Filter;
  left: Tone.PitchShift;
  right: Tone.PitchShift;
  panLeft: Tone.Panner;
  panRight: Tone.Panner;
  wet: Tone.Gain;
};

/** Doubler: ±7 cents (0.07 semitones), each on a 30ms pitch-shift window, so the copies run ~15ms
 * (left) and ~22ms (right) behind the voice — inside classic ADT's 10-25ms, short of where they'd
 * read as a slap. High-passed so the doubles add width, not low-end mud. */
function buildDoubler(): Doubler {
  const send = new Tone.Gain(0);
  const highpass = new Tone.Filter({ type: "highpass", frequency: 250 });
  const left = new Tone.PitchShift({ pitch: 0.07, windowSize: 0.03, delayTime: 0, wet: 1 });
  const right = new Tone.PitchShift({ pitch: -0.07, windowSize: 0.03, delayTime: 0.007, wet: 1 });
  const panLeft = new Tone.Panner(-0.7);
  const panRight = new Tone.Panner(0.7);
  const wet = new Tone.Gain(1);
  send.connect(highpass);
  highpass.fan(left, right);
  left.chain(panLeft, wet);
  right.chain(panRight, wet);
  return { send, highpass, left, right, panLeft, panRight, wet };
}

type ThrowFx = {
  /** Plays phraseEndEnvelope on the vocal's timeline, into the send's gain. */
  envelope: Tone.Player;
  level: Tone.Gain;
  send: Tone.Gain;
  highpass: Tone.Filter;
  lowpass: Tone.Filter;
  delay: Tone.FeedbackDelay;
  toReverb: Tone.Gain;
};

/** Delay throw: the send's gain is 0 except where the envelope player opens it (the end of each
 * line). Dark and band-limited like a tape echo, with more feedback than the ambience delay so the
 * word repeats into the pause; a little of it goes into the plate so the repeats sit in the same
 * space as the voice. */
function buildThrowFx(): ThrowFx {
  const envelope = new Tone.Player();
  const level = new Tone.Gain(0);
  const send = new Tone.Gain(0);
  const highpass = new Tone.Filter({ type: "highpass", frequency: 300 });
  const lowpass = new Tone.Filter({ type: "lowpass", frequency: 3500 });
  const delay = new Tone.FeedbackDelay({ delayTime: 0.5, feedback: 0.35, maxDelay: 2, wet: 1 });
  const toReverb = new Tone.Gain(0.3);
  envelope.connect(level);
  level.connect(send.gain);
  send.chain(highpass, lowpass, delay, toReverb);
  return { envelope, level, send, highpass, lowpass, delay, toReverb };
}

/** One vocal layer's mix (vocal-layer-types.ts): its level relative to the lead, its place in the
 * stereo field, and its kind, which sets how it's processed. */
export type LayerMix = { kind: LayerKind; volume: number; pan: number; muted: boolean };

/** A vocal layer's own short chain, the usual background-vocal treatment: gain-staged like the
 * lead, high-passed well above the lead's low cut and with its "s" sounds pulled down (stacked
 * voices pile up low-mid mud and sibilance faster than anything else in a mix), compressed harder
 * than the lead so it sits still underneath it, then panned. It shares the lead's plate, a bit
 * wetter, so every voice sounds like it's in the same room, and joins the vocal bus, so Vocal
 * Volume moves the lead and its layers together. */
export type LayerVoice = {
  player: Tone.Player;
  trim: Tone.Gain;
  highpass: Tone.Filter;
  sibilance: Tone.Filter;
  compressor: Tone.Compressor;
  makeup: Tone.Gain;
  align: Tone.Delay;
  panner: Tone.Panner;
  level: Tone.Gain;
  reverbSend: Tone.Gain;
  mix: LayerMix;
  /** Gain-staging trim (dB) bringing this layer's loud passages to −18 dBFS, like the lead's. */
  trimDb: number;
};

const LAYER_COMP_RATIO = 4;
const LAYER_COMP_KNEE = 6;
/** dB of gain reduction on the layer's loud phrases — firmer than the lead's default. */
const LAYER_COMP_GR_DB = 6;
/** How much wetter than the lead a layer sits in the shared plate. */
const LAYER_REVERB_SEND = 1.4;

function buildLayerVoice(
  chain: VocalChain,
  buffer: Tone.ToneAudioBuffer,
  mix: LayerMix,
  trimDb: number,
) {
  const latency = compressorLatency(Tone.getContext().sampleRate);
  const player = new Tone.Player(buffer);
  const trim = new Tone.Gain(Tone.dbToGain(trimDb));
  const highpass = new Tone.Filter({ type: "highpass", frequency: 150, rolloff: -24 });
  const sibilance = new Tone.Filter({ type: "highshelf", frequency: 6500, gain: -6 });
  const threshold = DETECTOR_LEVEL_DB - LAYER_COMP_GR_DB / (1 - 1 / LAYER_COMP_RATIO);
  const compressor = new Tone.Compressor({
    ratio: LAYER_COMP_RATIO,
    attack: 0.005,
    release: 0.1,
    knee: LAYER_COMP_KNEE,
    threshold,
  });
  const makeup = new Tone.Gain(
    Tone.dbToGain(LAYER_COMP_GR_DB - makeupDb(threshold, LAYER_COMP_RATIO, LAYER_COMP_KNEE)),
  );
  // The lead runs through three compressors' lookahead, this through one: the difference keeps
  // the layer exactly where it was placed against the lead.
  const align = new Tone.Delay(latency * 2);
  const panner = new Tone.Panner(0);
  const level = new Tone.Gain(0);
  const reverbSend = new Tone.Gain(0);
  player.chain(trim, highpass, sibilance, compressor, makeup, align);
  align.fan(panner, reverbSend);
  panner.chain(level, chain.layerBus);
  reverbSend.connect(chain.reverbSendHighpass);
  const voice: LayerVoice = {
    player,
    trim,
    highpass,
    sibilance,
    compressor,
    makeup,
    align,
    panner,
    level,
    reverbSend,
    mix,
    trimDb,
  };
  return voice;
}

/** Sets one layer's processing and level. `leadTrimDb` is the lead's own gain-staging trim: the
 * lead leaves its chain back at the level it was recorded at, so a layer at volume 100 is put at
 * that same level — as loud as the lead's loud phrases. */
function applyLayer(voice: LayerVoice, s: MixSettings) {
  const { mix } = voice;
  voice.player.playbackRate = s.speed / 100;
  voice.trim.gain.value = Tone.dbToGain(voice.trimDb);
  // Ad-libs are lead-like lines of their own and keep more body and bite; doubles and harmonies
  // are thinned out to sit behind the lead.
  voice.highpass.frequency.value = mix.kind === "adlib" ? 110 : 160;
  voice.sibilance.gain.value = mix.kind === "adlib" ? -3 : -6;
  voice.panner.pan.value = Math.max(-1, Math.min(1, mix.pan / 100));
  const gain = mix.muted ? 0 : (mix.volume / 100) * Tone.dbToGain(-s.inputTrimDb);
  voice.level.gain.value = gain;
  voice.reverbSend.gain.value = gain * LAYER_REVERB_SEND;
}

/** Adds (or replaces) a layer on the chain. `buffer` is the processed layer, already placed on the
 * take's timeline (vocal-layers.ts) — so it starts, stops and seeks with the lead. */
export function setLayerVoice(
  chain: VocalChain,
  id: string,
  buffer: AudioBuffer | Tone.ToneAudioBuffer,
  mix: LayerMix,
  trimDb: number,
  settings: MixSettings,
) {
  removeLayerVoice(chain, id);
  const toneBuffer =
    buffer instanceof Tone.ToneAudioBuffer ? buffer : new Tone.ToneAudioBuffer(buffer);
  const voice = buildLayerVoice(chain, toneBuffer, mix, trimDb);
  chain.layers.set(id, voice);
  applyLayer(voice, settings);
  return voice;
}

/** Updates a layer's level, pan, mute and kind without touching its audio. */
export function setLayerMix(chain: VocalChain, id: string, mix: LayerMix, settings: MixSettings) {
  const voice = chain.layers.get(id);
  if (!voice) return;
  voice.mix = mix;
  applyLayer(voice, settings);
}

function disposeLayerVoice(voice: LayerVoice) {
  for (const value of Object.values(voice)) {
    if (value instanceof Tone.ToneAudioNode) value.dispose();
  }
}

export function removeLayerVoice(chain: VocalChain, id: string) {
  const voice = chain.layers.get(id);
  if (!voice) return;
  chain.layers.delete(id);
  disposeLayerVoice(voice);
}

export type VocalChain = {
  player: Tone.Player;
  backingPlayer: Tone.Player;
  inputTrim: Tone.Gain;
  highpass: Tone.BiquadFilter;
  highpass2: Tone.BiquadFilter;
  mud: Tone.Filter;
  deEssLow: Tone.BiquadFilter;
  deEssLow2: Tone.BiquadFilter;
  deEssLowDelay: Tone.Delay;
  deEssHigh: Tone.BiquadFilter;
  deEssHigh2: Tone.BiquadFilter;
  deEssComp: Tone.Compressor;
  deEssMakeupTrim: Tone.Gain;
  deEssSum: Tone.Gain;
  compressor: Tone.Compressor;
  compMakeup: Tone.Gain;
  leveler: Tone.Compressor;
  levelerMakeup: Tone.Gain;
  lofiDry: Tone.Gain;
  lofiWet: Tone.Gain;
  lofiHighpass: Tone.Filter;
  lofiLowpass: Tone.Filter;
  presence: Tone.Filter;
  air: Tone.Filter;
  saturator: Tone.WaveShaper;
  saturationWet: Tone.Gain;
  saturationDry: Tone.Gain;
  outputTrim: Tone.Gain;
  reverbSendHighpass: Tone.Filter;
  reverbSendLowpass: Tone.Filter;
  reverbConvolver: Tone.Convolver;
  reverbWet: Tone.Gain;
  delaySend: Tone.Gain;
  delayHighpass: Tone.Filter;
  delayLowpass: Tone.Filter;
  delay: Tone.PingPongDelay;
  delayToReverb: Tone.Gain;
  duckDetector: Tone.WaveShaper;
  duckSmooth: Tone.BiquadFilter;
  duckScale: Tone.Gain;
  duckCurve: Tone.WaveShaper;
  /** How far the echo ducks (1 − its gain at full duck); 0 renders it unducked. */
  duckDepth: Tone.Gain;
  delayDuck: Tone.Gain;
  /** The same for the plate's return. */
  reverbDuckDepth: Tone.Gain;
  reverbDuck: Tone.Gain;
  /** null when built without it — see buildChain. */
  doubler: Doubler | null;
  throwFx: ThrowFx | null;
  vocalBus: Tone.Gain;
  /** Where every vocal layer joins the lead (see LayerVoice). */
  layerBus: Tone.Gain;
  layers: Map<string, LayerVoice>;
  vocalLevel: Tone.Gain;
  backingDelay: Tone.Delay;
  backingLevel: Tone.Gain;
  masterGain: Tone.Gain;
  limiter: Tone.Compressor;
  limiterTrim: Tone.Gain;
};

// Which impulse response each chain's convolver currently holds — not a field on VocalChain
// itself, since disposeChain disposes every field.
const impulseKeys = new WeakMap<VocalChain, string>();

export function buildChain(options: { doubler?: boolean; throws?: boolean } = {}): VocalChain {
  const latency = compressorLatency(Tone.getContext().sampleRate);
  const player = new Tone.Player();
  const backingPlayer = new Tone.Player();
  const inputTrim = new Tone.Gain(1);
  // 24dB/oct: two Butterworth stages.
  const highpass = butterworth("highpass");
  const highpass2 = butterworth("highpass");
  const mud = new Tone.Filter({ type: "peaking", frequency: 300, Q: 1.4, gain: 0 });

  // Split-band de-esser: only the band above the crossover is compressed, so taming "s" sounds
  // never dulls the rest of the voice the way a full-band de-esser or a static cut would.
  const deEssLow = butterworth("lowpass");
  const deEssLow2 = butterworth("lowpass");
  const deEssLowDelay = new Tone.Delay(latency);
  const deEssHigh = butterworth("highpass");
  const deEssHigh2 = butterworth("highpass");
  const deEssComp = new Tone.Compressor({
    ratio: DE_ESS_RATIO,
    attack: 0.001,
    release: 0.05,
    knee: DE_ESS_KNEE,
    threshold: 0,
  });
  const deEssMakeupTrim = new Tone.Gain(1);
  const deEssSum = new Tone.Gain(1);

  // Medium attack lets each word's consonant through before the compressor grabs it (keeps the
  // vocal articulate); a short release recovers between syllables instead of pumping.
  const compressor = new Tone.Compressor({
    ratio: COMP_RATIO,
    attack: 0.01,
    release: 0.08,
    knee: COMP_KNEE,
    threshold: 0,
  });
  const compMakeup = new Tone.Gain(1);
  // The slow stage: an opto-style leveler — a 30ms attack leaves transients to the fast compressor
  // above, a 500ms release rides the phrase rather than the syllable, and a wide knee keeps it
  // gentle.
  const leveler = new Tone.Compressor({
    ratio: LEVEL_RATIO,
    attack: 0.03,
    release: 0.5,
    knee: LEVEL_KNEE,
    threshold: 0,
  });
  const levelerMakeup = new Tone.Gain(1);
  // Lo-Fi: the voice through an old radio's band, crossfaded against itself untouched (at 0 the
  // filtered path is silent, so the voice is exactly as before).
  const lofiDry = new Tone.Gain(1);
  const lofiWet = new Tone.Gain(0);
  const lofiHighpass = new Tone.Filter({ type: "highpass", frequency: 350, rolloff: -24 });
  const lofiLowpass = new Tone.Filter({ type: "lowpass", frequency: 3400, rolloff: -24 });
  const presence = new Tone.Filter({ type: "peaking", frequency: 3200, Q: 0.9, gain: 0 });
  const air = new Tone.Filter({ type: "highshelf", frequency: 10000, gain: 0 });

  // Parallel soft saturation: odd harmonics from a tanh curve with unity small-signal gain, blended
  // under the clean signal — density and warmth without audible distortion.
  const drive = 3;
  const saturator = new Tone.WaveShaper((x) => Math.tanh(drive * x) / drive, 4096);
  const saturationWet = new Tone.Gain(0);
  const saturationDry = new Tone.Gain(1);
  const outputTrim = new Tone.Gain(1);

  // Sends, filtered on the way in: no lows (muddy, boomy tails) and no top end (sibilance smeared
  // into the tail). Plate reverb 600Hz-8kHz, cut steeply (24dB/oct) below. A low voice's body sits
  // at 150-600Hz with its harmonics closely spaced, so any tail there, left over from the notes
  // before, lands between them and beats against a held note. The owner heard that as a smear on
  // the low notes as they were held (2026-12-06). Measured on that take: the old gentle 400Hz
  // cuts took a held low note's harmonic-to-in-between energy 4.6dB down. This cut, the echo's
  // cut and ducking below, and the plate's damped lows (impulse-response.ts) bring that to 2.2dB,
  // with the plate's loudness and the echo's level in the gaps unchanged.
  const rawContext = Tone.getContext().rawContext as unknown as BaseAudioContext;
  const reverbSendHighpass = new Tone.Filter({ type: "highpass", frequency: 600, rolloff: -24 });
  const reverbSendLowpass = new Tone.Filter({ type: "lowpass", frequency: 8000 });
  const reverbConvolver = new Tone.Convolver(generateImpulseResponse(rawContext));
  const reverbWet = new Tone.Gain(0);
  // Echo as a studio space, not a repeat of the words: a ping-pong delay whose repeats alternate
  // left and right (never on the centered voice), band-limited to 800Hz-2.5kHz so they carry the
  // vowels' color but none of the consonants that make a repeat read as the word again, and fed
  // into the plate too, so each repeat blurs into the room. The bright, centered mono echo this
  // replaces was heard as "a late repeat at the end of every word". Of the two sends, the echo
  // smeared held notes more: its repeats are earlier notes at other pitches. So its low cut sits
  // higher, and steep, above a low voice's body (see the plate's).
  const delaySend = new Tone.Gain(0);
  const delayHighpass = new Tone.Filter({ type: "highpass", frequency: 800, rolloff: -24 });
  const delayLowpass = new Tone.Filter({ type: "lowpass", frequency: 2500, rolloff: -24 });
  const delay = new Tone.PingPongDelay({ delayTime: 0.375, feedback: 0.3, maxDelay: 2, wet: 1 });
  const delayToReverb = new Tone.Gain(0.5);
  // Ducked echo: the repeats are turned down by DELAY_DUCK_DB while the voice sings and come back
  // in the gaps, the usual way a pop lead's echo is set. Under a held note, a repeat is an earlier
  // note at another pitch, and that was most of the smear on the held low notes (see the plate's
  // send above). The detector reads the voice at `air`, where it's staged to −18 dBFS whatever
  // level the take was recorded at: rectified, then smoothed by a 4Hz low-pass (~80ms, no
  // flutter between syllables). The shaper maps that to how far down the repeats go: none under
  // DUCK_FROM, all of DELAY_DUCK_DB from DUCK_FULL. AI mastering measures the echo unducked (see
  // renderMix), so its level in the gaps stays where the measured target puts it.
  const duckDetector = new Tone.WaveShaper((x) => Math.abs(x), 1024);
  const duckSmooth = butterworth("lowpass");
  duckSmooth.frequency.value = DUCK_SMOOTH_HZ;
  const duckScale = new Tone.Gain(DUCK_SCALE);
  const duckCurve = new Tone.WaveShaper(
    (x) => -smoothstep(DUCK_FROM * DUCK_SCALE, DUCK_FULL * DUCK_SCALE, x),
    1024,
  );
  const duckDepth = new Tone.Gain(1 - Tone.dbToGain(-DELAY_DUCK_DB));
  const delayDuck = new Tone.Gain(1);
  // The plate's return ducks off the same detector, by REVERB_DUCK_DB: in a run, each note's tail
  // otherwise lands on the next notes, at their neighbors' pitches, and blurs them together — the
  // smear the owner still heard on small runs and drawn-out notes after the low-note fix
  // (2026-12-08). Measured unducked like the echo, so its level in the gaps is unchanged.
  const reverbDuckDepth = new Tone.Gain(1 - Tone.dbToGain(-REVERB_DUCK_DB));
  const reverbDuck = new Tone.Gain(1);

  // The doubler and throws run nodes (pitch-shift LFOs, a feedback delay) even with their sends at
  // zero — over twice the render time on its own — so an offline render that doesn't use them
  // leaves them out. The live chain always has them, for the sliders.
  const doubler = options.doubler === false ? null : buildDoubler();
  const throwFx = options.throws === false ? null : buildThrowFx();

  const vocalBus = new Tone.Gain(1);
  const layerBus = new Tone.Gain(1);
  const vocalLevel = new Tone.Gain(1);
  // The vocal path runs through three compressors' lookahead (de-esser, compressor, leveler);
  // delaying the backing by the same keeps the take exactly on the beat it was sung to.
  const backingDelay = new Tone.Delay(latency * 3);
  const backingLevel = new Tone.Gain(1);
  const masterGain = new Tone.Gain(1);
  // A hard-knee limiter with a 100ms release. Tone's own Limiter hardcodes a 10ms release (tracks
  // the waveform → distortion), and Compressor's default 30dB knee would start squashing the
  // whole mix some 15dB below the ceiling.
  const limiter = new Tone.Compressor({
    ratio: 20,
    attack: 0.002,
    release: 0.1,
    knee: 0,
    threshold: LIMITER_THRESHOLD,
  });
  // Takes the limiter's own makeup back off, so the ceiling really is −1dB.
  const limiterTrim = new Tone.Gain(
    Tone.dbToGain(-makeupDb(LIMITER_THRESHOLD, 20, 0)),
  ).toDestination();

  player.chain(inputTrim, highpass, highpass2, mud);
  mud.fan(deEssLow, deEssHigh);
  deEssLow.chain(deEssLow2, deEssLowDelay, deEssSum);
  deEssHigh.chain(deEssHigh2, deEssComp, deEssMakeupTrim, deEssSum);
  deEssSum.chain(compressor, compMakeup, leveler, levelerMakeup);
  levelerMakeup.fan(lofiDry, lofiHighpass);
  lofiHighpass.chain(lofiLowpass, lofiWet);
  lofiDry.connect(presence);
  lofiWet.connect(presence);
  presence.connect(air);
  air.fan(saturationDry, saturator);
  saturator.connect(saturationWet);
  saturationDry.connect(outputTrim);
  saturationWet.connect(outputTrim);
  outputTrim.fan(vocalBus, reverbSendHighpass, delaySend);
  reverbSendHighpass.chain(reverbSendLowpass, reverbConvolver, reverbWet, reverbDuck, vocalBus);
  delaySend.chain(delayHighpass, delayLowpass, delay, delayDuck, vocalBus);
  delayDuck.chain(delayToReverb, reverbSendHighpass);
  air.chain(duckDetector, duckSmooth, duckScale, duckCurve, duckDepth);
  duckDepth.connect(delayDuck.gain);
  duckCurve.connect(reverbDuckDepth);
  reverbDuckDepth.connect(reverbDuck.gain);
  if (doubler) {
    outputTrim.connect(doubler.send);
    doubler.wet.connect(vocalBus);
  }
  if (throwFx) {
    outputTrim.connect(throwFx.send);
    throwFx.delay.connect(vocalBus);
    throwFx.toReverb.connect(reverbSendHighpass);
  }
  layerBus.connect(vocalBus);
  vocalBus.chain(vocalLevel, masterGain);
  backingPlayer.chain(backingDelay, backingLevel, masterGain);
  masterGain.chain(limiter, limiterTrim);

  return {
    player,
    backingPlayer,
    inputTrim,
    highpass,
    highpass2,
    mud,
    deEssLow,
    deEssLow2,
    deEssLowDelay,
    deEssHigh,
    deEssHigh2,
    deEssComp,
    deEssMakeupTrim,
    deEssSum,
    compressor,
    compMakeup,
    leveler,
    levelerMakeup,
    lofiDry,
    lofiWet,
    lofiHighpass,
    lofiLowpass,
    presence,
    air,
    saturator,
    saturationWet,
    saturationDry,
    outputTrim,
    reverbSendHighpass,
    reverbSendLowpass,
    reverbConvolver,
    reverbWet,
    delaySend,
    delayHighpass,
    delayLowpass,
    delay,
    delayToReverb,
    duckDetector,
    duckSmooth,
    duckScale,
    duckCurve,
    duckDepth,
    delayDuck,
    reverbDuckDepth,
    reverbDuck,
    doubler,
    throwFx,
    vocalBus,
    layerBus,
    layers: new Map(),
    vocalLevel,
    backingDelay,
    backingLevel,
    masterGain,
    limiter,
    limiterTrim,
  };
}

/** `stems`: whether the vocal and backing are separate — on an already-mixed file the balance
 * sliders don't apply and the mix passes through at unity. */
export function applyMix(chain: VocalChain, s: MixSettings, stems: boolean) {
  chain.player.playbackRate = s.speed / 100;
  chain.backingPlayer.playbackRate = s.speed / 100;
  if (chain.throwFx) chain.throwFx.envelope.playbackRate = s.speed / 100;
  chain.inputTrim.gain.value = Tone.dbToGain(s.inputTrimDb);
  chain.highpass.frequency.value = 50 + s.lowCut;
  chain.highpass2.frequency.value = 50 + s.lowCut;
  chain.mud.gain.value = -s.mudCutDb;

  for (const f of [chain.deEssLow, chain.deEssLow2, chain.deEssHigh, chain.deEssHigh2]) {
    f.frequency.value = s.deEssHz;
  }
  const deEssGr = deEssGrDb(s.deEss);
  // Gain reduction GR on a peak at level L above threshold T at ratio R: GR = (L − T)(1 − 1/R).
  const deEssThreshold =
    deEssGr > 0 ? s.deEssRefDb + s.inputTrimDb - deEssGr / (1 - 1 / DE_ESS_RATIO) : 0;
  chain.deEssComp.threshold.value = deEssThreshold;
  chain.deEssMakeupTrim.gain.value = Tone.dbToGain(
    -makeupDb(deEssThreshold, DE_ESS_RATIO, DE_ESS_KNEE),
  );

  const compGr = compressionGrDb(s.compression);
  const compThreshold = compGr > 0 ? DETECTOR_LEVEL_DB - compGr / (1 - 1 / COMP_RATIO) : 0;
  chain.compressor.threshold.value = compThreshold;
  // Make back the loud-phrase reduction ("add back what you took off") — in place of the node's
  // own, much larger, built-in makeup.
  chain.compMakeup.gain.value = Tone.dbToGain(
    compGr - makeupDb(compThreshold, COMP_RATIO, COMP_KNEE),
  );
  const levelGr = levelerGrDb(s.leveler);
  const levelThreshold = levelGr > 0 ? DETECTOR_LEVEL_DB - levelGr / (1 - 1 / LEVEL_RATIO) : 0;
  chain.leveler.threshold.value = levelThreshold;
  chain.levelerMakeup.gain.value = Tone.dbToGain(
    levelGr - makeupDb(levelThreshold, LEVEL_RATIO, LEVEL_KNEE),
  );
  const lofi = Math.min(1, Math.max(0, (s.lofi ?? 0) / 100));
  chain.lofiWet.gain.value = lofi;
  chain.lofiDry.gain.value = 1 - lofi;
  chain.presence.gain.value = s.presenceDb;
  chain.air.gain.value = s.airDb;
  const sat = (s.warmth / 100) * 0.35;
  chain.saturationWet.gain.value = sat;
  chain.saturationDry.gain.value = 1 - sat * 0.5;
  chain.outputTrim.gain.value = Tone.dbToGain(-s.inputTrimDb);

  chain.reverbWet.gain.value = (s.reverb / 100) * 0.5;
  // Regenerated only when size/pre-delay actually change — and in whatever context is current,
  // so Tone.Offline's render builds its own instead of borrowing the live context's buffer.
  const irKey = `${s.reverbSize}|${s.preDelay}`;
  if (impulseKeys.get(chain) !== irKey) {
    impulseKeys.set(chain, irKey);
    const context = Tone.getContext().rawContext as unknown as BaseAudioContext;
    chain.reverbConvolver.buffer = new Tone.ToneAudioBuffer(
      generateImpulseResponse(context, reverbTailSeconds(s.reverbSize), s.preDelay),
    );
  }
  chain.delaySend.gain.value = (s.delay / 100) * 0.5;
  chain.delay.delayTime.value = s.delayTime;
  if (chain.doubler) chain.doubler.send.gain.value = (s.width / 100) * 0.5;
  if (chain.throwFx) {
    chain.throwFx.level.gain.value = (s.throws / 100) * 0.6;
    chain.throwFx.delay.delayTime.value = s.throwTime;
  }

  for (const voice of chain.layers.values()) applyLayer(voice, s);

  chain.vocalLevel.gain.value = stems ? s.vocalVolume / 100 : 1;
  chain.backingLevel.gain.value = s.playbackVolume / 100;
  chain.masterGain.gain.value = Tone.dbToGain(s.gainDb);
}

// Both stems always start/stop/seek together on one shared timestamp — they're the same length
// and already aligned (prepareStems), so a single position drives both. Start and seek return
// that timestamp (AudioContext time): when `offset` starts playing, outputLatencySeconds() before
// it reaches the speaker.
export function startChain(chain: VocalChain, offset: number): number {
  const at = Tone.now() + 0.02;
  chain.player.start(at, offset);
  if (chain.backingPlayer.loaded) chain.backingPlayer.start(at, offset);
  if (chain.throwFx?.envelope.loaded) chain.throwFx.envelope.start(at, offset);
  for (const voice of chain.layers.values()) startLayer(voice, at, offset);
  return at;
}

/** A layer's buffer is the take's length, but a Fix a Section save can leave the take a little
 * longer than the layer was placed on — past its end there's nothing to start. */
function startLayer(voice: LayerVoice, at: number, offset: number) {
  if (voice.player.loaded && offset < voice.player.buffer.duration) voice.player.start(at, offset);
}

export function stopChain(chain: VocalChain) {
  chain.player.stop();
  if (chain.backingPlayer.loaded) chain.backingPlayer.stop();
  if (chain.throwFx?.envelope.loaded) chain.throwFx.envelope.stop();
  for (const voice of chain.layers.values()) if (voice.player.loaded) voice.player.stop();
}

/** Envelope sample rate: the envelope only moves over tens of milliseconds, so a low rate keeps a
 * 3-minute take's envelope a few MB instead of tens. */
const ENVELOPE_RATE = 8000;

/** Loads the delay-throw envelope (see phraseEndEnvelope) for `vocal` into the chain — on its own
 * player, which startChain/seekChain keep on the vocal's timeline. */
export function setThrowEnvelope(chain: VocalChain, vocal: AudioBuffer) {
  if (!chain.throwFx) return;
  const { envelope } = phraseEndEnvelope(vocal.getChannelData(0), vocal.sampleRate, ENVELOPE_RATE);
  const context = Tone.getContext().rawContext as unknown as BaseAudioContext;
  let buffer: AudioBuffer;
  try {
    buffer = context.createBuffer(1, envelope.length, ENVELOPE_RATE);
    buffer.getChannelData(0).set(envelope);
  } catch {
    // A browser that won't make a buffer this far under its own rate: hold each value up to it.
    const rate = context.sampleRate;
    const length = Math.ceil((envelope.length / ENVELOPE_RATE) * rate);
    buffer = context.createBuffer(1, length, rate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = envelope[Math.min(envelope.length - 1, Math.floor((i / rate) * ENVELOPE_RATE))];
    }
  }
  chain.throwFx.envelope.buffer = new Tone.ToneAudioBuffer(buffer);
}

/** A seek is a stop and a fresh start at the same instant, not Tone.Player.seek: that swaps the
 * source but leaves the player's original end time in its state timeline, so after scrubbing back
 * the player reports "stopped" once that time passes while it's still sounding — later seeks and
 * stops are then silently ignored, and the next play starts a second copy over the first. Only
 * for a chain that's playing — a paused one just starts from the new position on play. */
export function seekChain(chain: VocalChain, offset: number): number {
  const at = Tone.now() + 0.02;
  for (const player of [chain.player, chain.backingPlayer, chain.throwFx?.envelope]) {
    if (!player?.loaded) continue;
    player.stop(at);
    player.start(at, offset);
  }
  for (const voice of chain.layers.values()) {
    if (!voice.player.loaded) continue;
    voice.player.stop(at);
    startLayer(voice, at, offset);
  }
  return at;
}

/** Seconds between the context scheduling a sample and it leaving the speaker. */
export function outputLatencySeconds(): number {
  const raw = Tone.getContext().rawContext as unknown as {
    baseLatency?: number;
    outputLatency?: number;
  };
  return (raw.baseLatency ?? 0) + (raw.outputLatency ?? 0);
}

export function disposeChain(chain: VocalChain) {
  for (const value of Object.values(chain)) {
    if (value instanceof Tone.ToneAudioNode) value.dispose();
    else if (value instanceof Map) for (const voice of value.values()) disposeLayerVoice(voice);
    else if (value) for (const node of Object.values(value)) node.dispose();
  }
  chain.layers.clear();
}

const channelsOf = (buffer: AudioBuffer) =>
  Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch));

/** A vocal layer as renderMix takes it: its processed audio on the take's timeline and its mix. */
export type RenderLayer = { buffer: AudioBuffer; mix: LayerMix; trimDb: number };

/**
 * Renders the chain offline — what publish uploads, and what AI mastering measures to check its
 * own result. Works from the live buffers' samples (already gated/pitch-corrected), copied into
 * buffers the offline context owns: Chromium can silently stall an OfflineAudioContext whose
 * source references an AudioBuffer from a different context. Stereo, exactly as Studio plays it
 * live: the voice in the center, the plate spread across both sides, the backing at its own width.
 * `unducked` renders the echo and the plate without their ducking: AI mastering measures their
 * levels that way, so the targets it sets are their levels in the gaps, where ducking doesn't reach.
 */
export async function renderMix(
  vocal: AudioBuffer,
  backing: AudioBuffer | null,
  settings: MixSettings,
  stems: boolean,
  { unducked = false, layers = [] }: { unducked?: boolean; layers?: readonly RenderLayer[] } = {},
): Promise<AudioBuffer> {
  const vocalData = channelsOf(vocal);
  const layerData = layers
    .filter((l) => !l.mix.muted && l.mix.volume > 0)
    .map((l) => ({ ...l, data: channelsOf(l.buffer)[0] }));
  const backingData = backing ? channelsOf(backing) : null;
  const duration = vocal.duration / (settings.speed / 100) + 0.3;
  const rendered = await Tone.Offline(
    () => {
      const chain = buildChain({ doubler: settings.width > 0, throws: settings.throws > 0 });
      chain.player.buffer = Tone.ToneAudioBuffer.fromArray(
        vocalData.length === 1 ? vocalData[0] : vocalData,
      );
      if (backingData) {
        chain.backingPlayer.buffer = Tone.ToneAudioBuffer.fromArray(
          backingData.length === 1 ? backingData[0] : backingData,
        );
      }
      const vocalBuffer = chain.player.buffer.get();
      if (vocalBuffer) setThrowEnvelope(chain, vocalBuffer);
      for (const [i, layer] of layerData.entries()) {
        setLayerVoice(
          chain,
          String(i),
          Tone.ToneAudioBuffer.fromArray(layer.data),
          layer.mix,
          layer.trimDb,
          settings,
        );
      }
      applyMix(chain, settings, stems);
      for (const voice of chain.layers.values()) voice.player.start(0);
      if (unducked) {
        chain.duckDepth.gain.value = 0;
        chain.reverbDuckDepth.gain.value = 0;
      }
      chain.player.start(0);
      if (backingData) chain.backingPlayer.start(0);
      if (chain.throwFx?.envelope.loaded) chain.throwFx.envelope.start(0);
    },
    duration,
    2,
    vocal.sampleRate,
  );
  const out = rendered.get();
  if (!out) throw new Error("renderFailed");
  return out;
}
