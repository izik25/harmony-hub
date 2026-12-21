/**
 * The lyrics pad: words of a song of your own (sung over your own beat or an instrumental from the
 * vocal remover), written in the app and scrolled in front of the singer like a teleprompter while
 * they sing — on the record stage, and again in Studio when a layer is recorded or a section fixed.
 *
 * The scroll is tied to the song's clock, not to a free-running timer: the lyrics stand still while
 * the take is paused and go back when it's rewound. `speed` is how fast they move; `startSeconds` is
 * where in the song they set off — dragging them by hand moves it, so an intro the singer waits
 * through, or lyrics running ahead, is corrected once and stays corrected.
 */

export type Lyrics = {
  text: string;
  /** 1-based level into LYRICS_SPEEDS. */
  speed: number;
  /** The point of the song (seconds) at which the first line sits at the reading line. Negative:
   * the lyrics start already scrolled in. */
  startSeconds: number;
};

/** Scroll speed per level, in px of the prompter's text per second of song. At the prompter's
 * 22px text a single line is ~40px with its gap: level 3 moves a line about every 2.7s. */
export const LYRICS_SPEEDS = [8, 11, 15, 20, 26] as const;
export const DEFAULT_LYRICS_SPEED = 3;
export const LYRICS_MAX_CHARS = 8000;
const MAX_START_SECONDS = 600;

export const EMPTY_LYRICS: Lyrics = { text: "", speed: DEFAULT_LYRICS_SPEED, startSeconds: 0 };

export function lyricsSpeedPx(speed: number): number {
  return LYRICS_SPEEDS[clampSpeed(speed) - 1];
}

function clampSpeed(speed: unknown): number {
  const n = typeof speed === "number" && Number.isFinite(speed) ? Math.round(speed) : NaN;
  return Number.isNaN(n) ? DEFAULT_LYRICS_SPEED : Math.min(LYRICS_SPEEDS.length, Math.max(1, n));
}

/** Anything from the client or an old row, made safe to store and to show. */
export function normalizeLyrics(input: unknown): Lyrics {
  const raw = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const text =
    typeof raw.text === "string"
      ? raw.text
          .replace(/\r\n?/g, "\n")
          // Tabs and other control characters out; line breaks stay, they're the lines.
          // eslint-disable-next-line no-control-regex
          .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ")
          .slice(0, LYRICS_MAX_CHARS)
      : "";
  const start =
    typeof raw.startSeconds === "number" && Number.isFinite(raw.startSeconds)
      ? Math.round(
          Math.min(MAX_START_SECONDS, Math.max(-MAX_START_SECONDS, raw.startSeconds)) * 100,
        ) / 100
      : 0;
  return { text, speed: clampSpeed(raw.speed), startSeconds: start };
}

export function hasLyrics(lyrics: Lyrics | null | undefined): lyrics is Lyrics {
  return !!lyrics && lyrics.text.trim().length > 0;
}

export type LyricLine =
  | { kind: "line"; text: string }
  /** "[Chorus]", "[Verse 2]" — a section name, shown small. */
  | { kind: "tag"; text: string }
  /** One or more empty lines between verses. */
  | { kind: "break" };

export function parseLyricLines(text: string): LyricLine[] {
  const out: LyricLine[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) {
      if (out.length > 0 && out[out.length - 1].kind !== "break") out.push({ kind: "break" });
      continue;
    }
    const tag = /^\[(.+)\]$/.exec(line);
    out.push(tag ? { kind: "tag", text: tag[1].trim() } : { kind: "line", text: line });
  }
  while (out.length > 0 && out[out.length - 1].kind === "break") out.pop();
  return out;
}

// The record page has no draft yet while the singer writes, so what they wrote is kept on the
// phone, keyed by the beat: picking the same beat again tomorrow brings the same words back.
const STORE_KEY = "hh:lyrics";
const STORE_MAX = 30;

type Stored = Record<string, Lyrics & { at: number }>;

function readStore(): Stored {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Stored) : {};
  } catch {
    return {};
  }
}

/** Which beat the words belong to: its title (the file name, or the song the vocal remover took
 * the voice out of) and its length. */
export function beatLyricsKey(beat: { title: string; duration: number }): string {
  return `${beat.title}|${Math.round(beat.duration)}`;
}

export function recallBeatLyrics(key: string): Lyrics {
  if (typeof window === "undefined") return EMPTY_LYRICS;
  const found = readStore()[key];
  return found ? normalizeLyrics(found) : EMPTY_LYRICS;
}

export function rememberBeatLyrics(key: string, lyrics: Lyrics) {
  if (typeof window === "undefined") return;
  try {
    const store = readStore();
    if (hasLyrics(lyrics)) store[key] = { ...normalizeLyrics(lyrics), at: Date.now() };
    else delete store[key];
    const kept = Object.entries(store)
      .sort((a, b) => (b[1].at ?? 0) - (a[1].at ?? 0))
      .slice(0, STORE_MAX);
    localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Storage full or blocked: the words still go up with the take, only the memory is lost.
  }
}
