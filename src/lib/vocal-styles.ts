import type { MixSettings } from "./vocal-chain";
import type { PitchStrength } from "./pitch-correct";

/**
 * Vocal styles: the creative sound a take is finished in, on top of what AI mastering measured.
 * Mastering still sets every stage from the voice and the song (levels, EQ, how loud each send
 * lands under the voice); a style then leans the result one way — tuning snapped to the grid,
 * a big hall, a dry upfront rap vocal, an old radio — and the mix is balanced and brought to
 * loudness again around it, so a style never comes out louder or quieter than the natural mix.
 */

export type VocalStyle = "natural" | "pop" | "hardtune" | "rap" | "ballad" | "lofi";
export const VOCAL_STYLES: readonly VocalStyle[] = [
  "natural",
  "pop",
  "hardtune",
  "rap",
  "ballad",
  "lofi",
];

export function isVocalStyle(value: unknown): value is VocalStyle {
  return typeof value === "string" && (VOCAL_STYLES as readonly string[]).includes(value);
}

/** How hard the voice is tuned in this style: mastering's own phrase-by-phrase choice, except for
 * hard tune, which is the top of the scale — every frame snapped, note changes stepping. */
export function styleTuning(style: VocalStyle, mastered: PitchStrength): PitchStrength {
  return style === "hardtune" ? 1 : mastered;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const pct = (v: number) => clamp(Math.round(v), 0, 100);
const db6 = (v: number) => clamp(Math.round(v * 10) / 10, -6, 6);

/** Mastering's settings leaned toward `style`. Sends are scaled from what mastering measured, so
 * they stay in proportion to this voice and song. */
export function applyStyle(s: MixSettings, style: VocalStyle): MixSettings {
  switch (style) {
    case "natural":
      return s;
    // Radio pop: a touch brighter and more forward, wider, the ends of lines thrown into the gaps.
    case "pop":
      return {
        ...s,
        presenceDb: db6(s.presenceDb + 1),
        airDb: db6(s.airDb + 1.5),
        compression: pct(s.compression + 10),
        leveler: Math.max(s.leveler, 30),
        width: Math.max(s.width, 40),
        throws: Math.max(s.throws, 20),
        reverb: pct(s.reverb * 1.1),
      };
    // The robotic, stepped autotune sound (tuning: styleTuning), bright, wide, echoes on the
    // line ends.
    case "hardtune":
      return {
        ...s,
        airDb: db6(s.airDb + 1.5),
        width: Math.max(s.width, 35),
        throws: Math.max(s.throws, 45),
        delay: pct(s.delay * 1.25),
        reverb: pct(s.reverb * 0.9),
      };
    // Dry and in your face: little room, firm compression, presence for the words, throws for
    // the punchlines.
    case "rap":
      return {
        ...s,
        presenceDb: db6(s.presenceDb + 2),
        compression: pct(s.compression + 20),
        deEss: pct(s.deEss + 10),
        reverb: pct(s.reverb * 0.35),
        delay: pct(s.delay * 0.5),
        width: Math.min(s.width, 20),
        throws: Math.max(s.throws, 30),
      };
    // A long, open hall, a gentler hand on the dynamics.
    case "ballad":
      return {
        ...s,
        reverb: pct(s.reverb * 1.5),
        reverbSize: Math.max(s.reverbSize, 75),
        preDelay: Math.max(s.preDelay, 0.05),
        compression: pct(s.compression - 10),
        delay: pct(s.delay * 0.7),
        throws: pct(s.throws * 0.5),
        width: Math.max(s.width, 30),
      };
    // An old radio: the voice band-limited and driven, a small room, nothing wide.
    case "lofi":
      return {
        ...s,
        lofi: 100,
        warmth: Math.max(s.warmth, 70),
        presenceDb: db6(s.presenceDb + 1),
        airDb: Math.min(s.airDb, 0),
        reverb: pct(s.reverb * 0.6),
        reverbSize: Math.min(s.reverbSize, 30),
        delay: pct(s.delay * 0.8),
        width: 0,
        throws: 0,
      };
  }
}
