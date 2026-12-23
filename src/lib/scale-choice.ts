// A key picked by hand for Studio's autotune (ScalePicker.tsx), as pitch classes for
// pitch-correct.ts's ScaleMap.

export type ScaleMode = "major" | "minor";
/** A key picked by hand for the autotune; null = automatic (the playback's own notes). */
export type ScaleChoice = { tonic: number; mode: ScaleMode } | null;

const STEPS: Record<ScaleMode, readonly number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
};

/** The pitch classes (C = 0) of a picked key, for pitch-correct.ts's ScaleMap. */
export function scaleOf(choice: { tonic: number; mode: ScaleMode }): number[] {
  return STEPS[choice.mode].map((s) => (choice.tonic + s) % 12).sort((a, b) => a - b);
}

export function isScaleChoice(v: unknown): v is NonNullable<ScaleChoice> {
  const c = v as { tonic?: unknown; mode?: unknown } | null;
  return (
    !!c &&
    Number.isInteger(c.tonic) &&
    (c.tonic as number) >= 0 &&
    (c.tonic as number) < 12 &&
    (c.mode === "major" || c.mode === "minor")
  );
}
