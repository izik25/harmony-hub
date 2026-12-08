import type { PitchProfile, PitchStrength } from "./pitch-correct";
import type { SongAnalysis } from "./song-analysis";
import { compressionGrDb, deEssGrDb, levelerGrDb, type MixSettings } from "./vocal-chain";

/**
 * AI mastering's decisions, as pure functions of what was measured — Studio runs the analysis,
 * pitch correction and renders, these decide the numbers. Every range below is the standard
 * lead-vocal starting point from mixing references (cited per stage); the measurements decide
 * where inside that range this take lands, and anything that measured fine is left alone.
 *
 * Spectral comparisons are spectral-density differences (dB per FFT bin) against the vocal's own
 * 500Hz-2kHz body, with targets calibrated on real phone takes from this app (mud ≈ +8-11,
 * presence ≈ −13, air ≈ −13-19 on these scales).
 */

export type ReportLine = { key: string; values?: Record<string, string | number> };

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const round1 = (v: number) => Math.round(v * 10) / 10;

/** Every sung take is tuned phrase by phrase ("auto", see autoStrengthCurve in pitch-correct.ts):
 * each phrase gets its own strength by how much of it is off the note, from a light touch on the
 * lines sung on pitch to a firmer one where it wanders — never one number for the whole song,
 * which the owner heard as either not tuning or too much (2026-11-30, 12-01). Only a take with
 * little sustained pitch (spoken word, rap) is left alone. */
export function pitchStrengthFor(pitch: PitchProfile): PitchStrength {
  if (pitch.voicedRatio < 0.15 || pitch.noteCount < 3) return 0;
  return "auto";
}

export function planProcessing({
  song,
  pitch,
  isClean,
  noiseFloorDb,
  base,
}: {
  song: SongAnalysis;
  pitch: PitchProfile;
  /** The take came back from the Replicate cleanup (dry, de-noised). */
  isClean: boolean;
  noiseFloorDb: number;
  base: MixSettings;
}): {
  settings: MixSettings;
  report: ReportLine[];
  /** Where the reverb should sit under the dry voice, LU. */
  reverbTargetLu: number;
  reverbReport: (lu: number) => ReportLine;
  /** Where the echo should sit under the dry voice, LU. */
  delayTargetLu: number;
  delayReport: (lu: number) => ReportLine;
} {
  const v = song.vocal.bands;
  const density = song.backing?.density ?? 0.5;
  const report: ReportLine[] = [];

  // High-pass: 70-90Hz for low voices, higher for high ones — always under the lowest note
  // actually sung (60% of it), so it takes rumble and plosive thump, never the voice's chest. A raw
  // take in a noisy room leans on it harder, still never above 75% of that lowest note. (Was 65%
  // and 80%: the owner heard a touch less low cut as better, 2026-12-01.)
  const lowHz = pitch.lowHz;
  let hpfHz = lowHz ? clamp(lowHz * 0.6, 65, 140) : 85;
  if (!isClean && lowHz) {
    const roomHz = 50 + clamp(((noiseFloorDb + 55) / 30) * 100, 0, 100);
    hpfHz = clamp(Math.max(hpfHz, Math.min(roomHz, lowHz * 0.75)), 50, 140);
  }
  hpfHz = Math.round(hpfHz);
  report.push({ key: "studio.reportLowCut", values: { hz: hpfHz } });

  // Mud (200-500Hz): always a light 1.5dB clean-up — a phone take sits close to the mic, and
  // proximity alone thickens the low-mids (the owner heard a little more mud taken out as better,
  // 2026-12-01) — plus a narrow cut of the excess over a full-but-clear low-mid, up to 5dB.
  const mudCutDb = round1(clamp(1.5 + Math.max(0, v.mud - v.body - 8) * 0.6, 1.5, 5));
  if (mudCutDb >= 1) report.push({ key: "studio.reportMud", values: { db: mudCutDb } });

  // De-esser: split-band, a few dB off the loudest "s" — always a little, since compression and
  // the air shelf below both lift sibilance; more on a take that's already sibilant. Crossover
  // lower for low voices (sibilance ~5-7kHz), higher for high ones (7-10kHz).
  const sibilanceExcess = v.sibilance - v.presence + 5;
  const deEssGr = clamp(3 + sibilanceExcess * 0.8, 2, 6);
  const deEssHz = lowHz && lowHz > 165 ? 7500 : 6000;
  report.push({ key: "studio.reportDeEss", values: { hz: deEssHz, db: round1(deEssGr) } });

  // Compression in two stages, the way a pop lead is compressed: a fast 3.5:1 for 4-6dB on the
  // loud phrases (more the more unevenly the take was sung), then a slow opto-style leveler for a
  // steady ~3dB more that evens out whole phrases — two moderate stages sound smoother than one
  // working hard. The phrase riding in vocal prep (vocal-prep.ts) has already closed part of the
  // gap between soft and loud lines before either.
  const compGr = clamp(4 + (song.vocal.phraseSpreadDb - 8) * 0.2, 4, 6);
  report.push({ key: "studio.reportComp", values: { db: round1(compGr) } });
  const levelerGr = 3;
  report.push({ key: "studio.reportLeveler", values: { db: levelerGr } });

  // Presence (~3kHz): the forward, "in the speakers" lift every produced pop lead has — a +1.5dB
  // baseline, more (up to +4) where the voice lacks it or where the arrangement is itself
  // presence-heavy relative to the voice (that's where it would cover the words). Only an
  // already-sharp take gets less.
  const presenceTilt = -11 - (v.presence - v.body);
  const maskShape = song.backing
    ? song.backing.bands.presence - song.backing.bands.body - (v.presence - v.body)
    : 0;
  const presenceDb = round1(
    clamp(1.5 + presenceTilt * 0.4 + clamp(maskShape * 0.15, 0, 1.5), -1.5, 4),
  );
  if (presenceDb >= 0.5) {
    report.push({
      key: maskShape > 2 ? "studio.reportMasking" : "studio.reportPresence",
      values: { db: presenceDb },
    });
  } else if (presenceDb <= -0.5) {
    report.push({ key: "studio.reportPresenceCut", values: { db: -presenceDb } });
  }

  // Air (10kHz+ shelf): the expensive-mic sheen of a studio vocal — +2dB baseline, up to +4 on a
  // dull take (the de-esser in front keeps it from turning into "s" sounds); only +1 on an
  // already-sibilant take.
  let airDb = clamp(2 + (-12 - (v.air - v.presence)) * 0.4, -2, 4);
  if (sibilanceExcess > 2) airDb = Math.min(airDb, 1);
  airDb = round1(airDb);
  if (airDb >= 0.5) report.push({ key: "studio.reportAir", values: { db: airDb } });
  else if (airDb <= -0.5) report.push({ key: "studio.reportDarken", values: { db: -airDb } });

  // Saturation: parallel tanh for density and warmth — the analog-chain glue that keeps a clean
  // take from sounding thin and flat. Lower on a raw take, where it also brings up the room.
  const warmth = isClean ? 30 : 18;
  report.push({ key: "studio.reportWarmth" });

  // Plate reverb: ≈2.0s for a slow song down to 1.3s for a fast one — the usual pop vocal plate —
  // with a 1/32-note pre-delay (50-90ms), so each word and each note of a run starts dry and the
  // plate blooms just behind it: at the old 20-40ms the tail landed on the notes themselves, part
  // of the smear the owner heard on small runs (2026-12-08). How much is not guessed from a dial position:
  // Studio renders the take with and without it and sets the send so the reverb lands at a fixed
  // loudness under the dry voice (see reverbSendFor).
  const bpm = song.tempoBpm;
  const tail = bpm ? clamp(2.0 - (bpm - 75) * 0.015, 1.3, 2.0) : 1.6;
  const preDelay = bpm ? clamp(60 / bpm / 8, 0.05, 0.09) : 0.07;
  // Audible on purpose: at −25 LU the owner heard no effect at all — "flat, nothing studio on the
  // voice" (2026-11-30). Listening tests have favored reverb as loud as ~9 LU under the dry voice;
  // this lands it at −18 LU over a dense arrangement up to −15 over a sparse one, where it's most
  // exposed yet also most needed to fill the gaps. The decorrelated stereo plate spreads to the
  // sides around the voice instead of over it, so the words stay clear. A raw take already carries
  // its own room, so it gets less.
  const reverbTargetLu = isClean ? -18 + (1 - density) * 3 : -24;
  const tailText = tail.toFixed(1);
  const preMs = Math.round(preDelay * 1000);
  const reverbReport = (lu: number): ReportLine => {
    const values = { tail: tailText, pre: preMs, lu: Math.round(-lu) };
    if (!isClean) return { key: "studio.reportReverbRaw", values };
    return bpm
      ? { key: "studio.reportReverbTempo", values: { ...values, bpm: Math.round(bpm) } }
      : { key: "studio.reportReverb", values };
  };

  // Echo: the general studio echo around the voice — the dark stereo ping-pong in the chain
  // (vocal-chain.ts), a dotted eighth of the tempo so its repeats land on the groove, measured in
  // like the reverb (−24 LU under the voice over a dense arrangement up to −21 over a sparse one;
  // a raw take, which already carries its own room, −29). No delay throws on line ends and no
  // doubler: the throws came back as a late repeat of each word's end, and the doubler's 15-22ms
  // copies blurred consonants (2026-11-27). The throw time is still set to the tempo, so turning
  // them up by hand lands on the beat.
  const delayTime = bpm ? clamp((60 / bpm) * 0.75, 0.25, 0.6) : base.delayTime;
  const throwTime = bpm ? clamp(60 / bpm, 0.3, 0.8) : base.throwTime;
  const delayTargetLu = isClean ? -24 + (1 - density) * 3 : -29;
  const delayMs = Math.round(delayTime * 1000);
  const delayReport = (lu: number): ReportLine => ({
    key: "studio.reportDelay",
    values: { ms: delayMs, lu: Math.round(-lu) },
  });

  return {
    settings: {
      ...base,
      lowCut: hpfHz - 50,
      mudCutDb,
      deEss: Math.round((deEssGr / deEssGrDb(100)) * 100),
      // +3: the compressor reacts to the envelope's peaks, which ride a few dB over the frame
      // level measured here. Floored 28dB under the take's loud passages, so a take with almost no
      // sibilance can't put the threshold where it would squash every high in the voice.
      deEssRefDb: Math.max(song.vocal.sibilancePeakDb + 3, -18 - base.inputTrimDb - 28),
      deEssHz,
      compression: Math.round((compGr / compressionGrDb(100)) * 100),
      leveler: Math.round((levelerGr / levelerGrDb(100)) * 100),
      presenceDb,
      airDb,
      warmth,
      // A probe level; the real send is measured in (reverbSendFor).
      reverb: REVERB_PROBE,
      reverbSize: Math.round(((tail - 0.6) / 1.8) * 100),
      preDelay: Math.round(preDelay * 1000) / 1000,
      // A probe level; the real send is measured in (reverbSendFor).
      delay: REVERB_PROBE,
      delayTime: Math.round(delayTime * 1000) / 1000,
      width: 0,
      throws: 0,
      throwTime: Math.round(throwTime * 1000) / 1000,
    },
    report,
    reverbTargetLu,
    reverbReport,
    delayTargetLu,
    delayReport,
  };
}

export const REVERB_PROBE = 30;

/** The reverb send that puts the reverb at `targetLu` relative to the dry voice, given that the
 * send at REVERB_PROBE measured `probeLu` — the send is linear, so loudness moves 20·log10 with it. */
export function reverbSendFor(probeLu: number, targetLu: number): number {
  return Math.round(clamp(REVERB_PROBE * 10 ** ((targetLu - probeLu) / 20), 0, 100));
}

/** Streaming services normalize to about −14 LUFS with true peak under −1dB; mastering to that
 * keeps every post equally loud in the feed without crushing it. */
export const TARGET_LUFS = -14;

/**
 * Vocal/playback balance and master gain from rendered measurements: the processed vocal's
 * loudness (LUFS, rendered dry and alone through the chain) against the backing's. Pop leads sit
 * above the music — about +1dB on average on commercial records, but this is a singer showcasing a
 * performance over a full produced instrumental, where being heard clearly wins — so this aims for
 * +3 LU over a sparse arrangement up to +4.5 LU over a dense one (the owner heard the earlier
 * +4-5.5 as the playback a little too low, 2026-11-30; the reverb and echo, measured off the dry
 * voice, add to it). Master gain then takes
 * the sum to the target, capped so the limiter never has to take more than ~3dB off a peak (more
 * than that is where a limiter starts to audibly distort).
 */
export function planLevels({
  vocalLufs,
  backingLufs,
  density,
  base,
  mixPeakDbAt,
}: {
  vocalLufs: number;
  backingLufs: number | null;
  density: number;
  base: MixSettings;
  /** Peak (dBFS) of vocal·vocalLevel + backing·backingLevel, before master gain. */
  mixPeakDbAt: (vocalLevel: number, backingLevel: number) => number;
}): { settings: MixSettings; gapDb: number | null } {
  let vocalPct = base.vocalVolume;
  let playbackPct = base.playbackVolume;
  let gapDb: number | null = null;
  if (backingLufs != null) {
    gapDb = round1(3 + density * 1.5);
    const ratio = 10 ** ((gapDb - (vocalLufs - backingLufs)) / 20);
    // Vocal capped at 160% so the slider keeps headroom for a manual push; past that the
    // playback comes down instead.
    vocalPct = Math.round(clamp(95 * ratio, 50, 160));
    playbackPct = Math.round(clamp(vocalPct / ratio, 0, 150));
  }
  const vl = backingLufs != null ? vocalPct / 100 : 1;
  const bl = playbackPct / 100;
  const vocalAt = vocalLufs + 20 * Math.log10(vl);
  const mixLufs =
    backingLufs != null
      ? 10 *
        Math.log10(
          10 ** (vocalAt / 10) + 10 ** ((backingLufs + 20 * Math.log10(Math.max(bl, 1e-3))) / 10),
        )
      : vocalAt;
  const peakCap = -1 + 3 - mixPeakDbAt(vl, backingLufs != null ? bl : 0);
  const gainDb = round1(clamp(Math.min(TARGET_LUFS - mixLufs, peakCap), -12, 9));
  return {
    settings: { ...base, vocalVolume: vocalPct, playbackVolume: playbackPct, gainDb },
    gapDb,
  };
}

/**
 * The vocal/playback balance a take opens with, before any mastering: the voice STARTING_GAP_LU
 * over the backing, read the way it's heard — the median, over the blocks where the voice sings, of
 * the voice's momentary loudness (400ms, see momentaryLoudness) against the backing's at that same
 * moment. Integrated loudness was the wrong yardstick for a raw take: it leans on the loud phrases,
 * and an unprocessed voice spends most of its time well under them. Measured on the owner's take
 * (2026-12-08), +4 LU integrated put the raw voice at a median +2.8 over the playback, against +4.0
 * in the mastered mix, and the owner heard the playback very loud and the voice low until
 * mastering. This aims higher than mastering's balance on purpose: the raw take has no compression
 * or presence lift yet, and the owner wants the voice clearly on top from the first play. Half the
 * correction raises the voice, half lowers the playback.
 */
const STARTING_GAP_LU = 6;
export function startingBalance(
  vocalBlocks: readonly number[],
  backingBlocks: readonly number[],
): { vocalVolume: number; playbackVolume: number } {
  const n = Math.min(vocalBlocks.length, backingBlocks.length);
  const sung = vocalBlocks.slice(0, n).filter((v) => v > -70);
  const top = [...sung].sort((a, b) => a - b)[Math.floor(sung.length * 0.95)] ?? -70;
  const gaps: number[] = [];
  for (let k = 0; k < n; k++) {
    if (vocalBlocks[k] > -70 && vocalBlocks[k] >= top - 20 && backingBlocks[k] > -70) {
      gaps.push(vocalBlocks[k] - backingBlocks[k]);
    }
  }
  if (gaps.length === 0) return { vocalVolume: 115, playbackVolume: 95 };
  gaps.sort((a, b) => a - b);
  const gap = gaps[Math.floor(gaps.length / 2)];
  const ratio = 10 ** ((STARTING_GAP_LU - gap) / 20);
  const vocalVolume = Math.round(clamp(115 * Math.sqrt(ratio), 60, 200));
  const playbackVolume = Math.round(clamp(vocalVolume / ratio, 20, 120));
  return { vocalVolume, playbackVolume };
}
