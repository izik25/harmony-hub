/**
 * Studio's hand edits to a take's timing (TakeEditor.tsx): where the finished song starts and
 * ends, and a nudge of the voice against the music for when the automatic alignment (the latency
 * measured while recording, plus the bleed match in prepareStems) still sounds off.
 *
 * Both are stored with the draft as plain numbers and applied non-destructively: the nudge moves
 * the backing under the voice (the voice, tuned and processed, is never touched); the trim is cut
 * out of the final render only, so it can always be undone.
 */

/** How far the voice can be moved either way — enough for any alignment the measurement missed,
 * not so far that it becomes "sing it a beat late on purpose". */
export const MAX_VOCAL_OFFSET_MS = 300;
/** The shortest song a trim can leave. */
export const MIN_TRIMMED_MS = 5000;
/** Fades at a trimmed edge: in short enough to keep a sung onset's attack, out long enough not to
 * cut a held note or the reverb dead. */
const FADE_IN_SECONDS = 0.012;
const FADE_OUT_SECONDS = 0.35;

export type TakeEdit = {
  /** Positive: the voice lands later against the music. */
  vocalOffsetMs: number;
  trimStartMs: number;
  /** 0: to the end of the take. */
  trimEndMs: number;
};

/** A stored edit, made safe: clamped, rounded, and a trim that leaves too little is dropped. */
export function normalizeTakeEdit(raw: Partial<Record<keyof TakeEdit, unknown>>): TakeEdit {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : 0);
  const vocalOffsetMs = Math.max(
    -MAX_VOCAL_OFFSET_MS,
    Math.min(MAX_VOCAL_OFFSET_MS, num(raw.vocalOffsetMs)),
  );
  let trimStartMs = Math.max(0, num(raw.trimStartMs));
  let trimEndMs = Math.max(0, num(raw.trimEndMs));
  if (trimEndMs > 0 && trimEndMs - trimStartMs < MIN_TRIMMED_MS) {
    trimStartMs = 0;
    trimEndMs = 0;
  }
  return { vocalOffsetMs, trimStartMs, trimEndMs };
}

/**
 * The backing as heard with the voice moved `vocalOffsetMs` later: the music then runs that much
 * earlier under the same voice — sample i plays what was at i + offset. A new buffer, padded with
 * silence where the shift runs past either end.
 */
export function shiftedBacking(backing: AudioBuffer, vocalOffsetMs: number): AudioBuffer {
  const out = new AudioBuffer({
    length: backing.length,
    numberOfChannels: backing.numberOfChannels,
    sampleRate: backing.sampleRate,
  });
  const shift = Math.round((vocalOffsetMs / 1000) * backing.sampleRate);
  for (let ch = 0; ch < backing.numberOfChannels; ch++) {
    const src = backing.getChannelData(ch);
    const dst = out.getChannelData(ch);
    if (shift >= 0) dst.set(src.subarray(shift));
    else dst.set(src.subarray(0, src.length + shift), -shift);
  }
  return out;
}

/** The trim's range in seconds on a take of `duration` — the whole take when there's no trim. */
export function trimRange(edit: TakeEdit, duration: number): { start: number; end: number } {
  const start = Math.min(edit.trimStartMs / 1000, duration);
  const end = edit.trimEndMs > 0 ? Math.min(edit.trimEndMs / 1000, duration) : duration;
  return end - start >= MIN_TRIMMED_MS / 1000 ? { start, end } : { start: 0, end: duration };
}

/**
 * The finished render cut to the trim, faded at each edge that was cut. `playbackRate` maps the
 * take's seconds onto the render's (Studio's speed control renders faster or slower than the
 * take); the render's own tail past the take's end — the reverb ringing out — is kept when the
 * end isn't trimmed.
 */
export function trimRender(
  render: AudioBuffer,
  edit: TakeEdit,
  takeDuration: number,
  playbackRate = 1,
): AudioBuffer {
  const { start, end } = trimRange(edit, takeDuration);
  const trimsEnd = end < takeDuration;
  if (start <= 0 && !trimsEnd) return render;
  const sr = render.sampleRate;
  const from = Math.round((start / playbackRate) * sr);
  const to = trimsEnd
    ? Math.min(render.length, Math.round((end / playbackRate) * sr))
    : render.length;
  const out = new AudioBuffer({
    length: Math.max(1, to - from),
    numberOfChannels: render.numberOfChannels,
    sampleRate: sr,
  });
  const fadeIn = start > 0 ? Math.round(FADE_IN_SECONDS * sr) : 0;
  const fadeOut = trimsEnd ? Math.min(Math.round(FADE_OUT_SECONDS * sr), out.length) : 0;
  for (let ch = 0; ch < render.numberOfChannels; ch++) {
    const data = out.getChannelData(ch);
    data.set(render.getChannelData(ch).subarray(from, to));
    for (let i = 0; i < fadeIn && i < data.length; i++) data[i] *= i / fadeIn;
    for (let i = 0; i < fadeOut; i++) {
      // Equal-power-ish: a cosine to zero, gentler than a straight line on a held note.
      data[data.length - 1 - i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeOut);
    }
  }
  return out;
}
