import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Minus, Plus, RotateCcw, ScrollText } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { saveDraftLyrics } from "@/functions/posts";
import { translateServerError } from "@/lib/i18n";
import {
  hasLyrics,
  LYRICS_MAX_CHARS,
  LYRICS_SPEEDS,
  lyricsSpeedPx,
  normalizeLyrics,
  parseLyricLines,
  type Lyrics,
} from "@/lib/lyrics";
import { cn } from "@/lib/utils";

/**
 * The lyrics pad (lyrics.ts): a window to write the words in, and the prompter that scrolls them
 * in front of the singer — on the record stage over their own beat, and in Studio while a layer
 * records or a section is fixed.
 */

/** Where the line being sung sits in the prompter, as a share of its height from the top. */
const READING_LINE = 0.3;
/** How far ahead of the last clock reading the scroll may run between readings — a media element's
 * clock moves in steps on some phones; the prompter glides between them. */
const MAX_GLIDE_SECONDS = 0.25;
/** Any clock change bigger than this is a seek (a rewind, a scrub) and is followed at once. */
const SEEK_SECONDS = 0.6;

export function LyricsPrompter({
  lyrics,
  onChange,
  getTime,
  live,
  variant,
  className,
}: {
  lyrics: Lyrics;
  /** Speed and alignment changes made in the prompter (the buttons, dragging the words). */
  onChange: (patch: Partial<Lyrics>) => void;
  /** Where the song is now, in seconds — read every frame. */
  getTime: () => number;
  /** The song is running (recording, or playing back). While it isn't, dragging only browses the
   * words; while it is, a drag re-aligns them to the song and is kept. */
  live: boolean;
  /** "stage": white over the dark record stage. "card": inside a Studio card. */
  variant: "stage" | "card";
  className?: string;
}) {
  const { t } = useTranslation();
  const lines = useMemo(() => parseLyricLines(lyrics.text), [lyrics.text]);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const colRef = useRef<HTMLDivElement | null>(null);
  const lineEls = useRef<Array<HTMLElement | null>>([]);
  // Only this many entries of lineEls are lines now — a removed line's element is never counted.
  const lineCountRef = useRef(lines.length);
  lineCountRef.current = lines.length;
  const kindsRef = useRef(lines.map((l) => l.kind));
  kindsRef.current = lines.map((l) => l.kind);
  const firstLineRef = useRef(0);
  firstLineRef.current = Math.max(
    0,
    lines.findIndex((l) => l.kind === "line"),
  );
  const [active, setActive] = useState(0);
  const activeRef = useRef(0);

  // Read by the frame loop, so it always has this render's values without restarting.
  const getTimeRef = useRef(getTime);
  getTimeRef.current = getTime;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const liveRef = useRef(live);
  liveRef.current = live;
  const startRef = useRef(lyrics.startSeconds);
  const speedRef = useRef(lyrics.speed);
  useEffect(() => {
    startRef.current = lyrics.startSeconds;
  }, [lyrics.startSeconds]);
  useEffect(() => {
    speedRef.current = lyrics.speed;
  }, [lyrics.speed]);

  /** Where the words were left by hand while the song stood still; null = follow the song. */
  const browseRef = useRef<number | null>(null);
  useEffect(() => {
    if (live) browseRef.current = null;
  }, [live]);
  const dragRef = useRef<{
    id: number;
    y0: number;
    pos0: number;
    pos: number;
    moved: boolean;
  } | null>(null);
  const posRef = useRef(0);
  const clockRef = useRef({ read: -1, wall: 0, shown: 0 });

  /** The song's time, smoothed: follows every seek, but between clock readings glides forward
   * instead of standing still and jumping. */
  const songTime = useCallback(() => {
    const read = getTimeRef.current();
    const now = performance.now();
    const c = clockRef.current;
    if (!liveRef.current) {
      c.read = read;
      c.wall = now;
      c.shown = read;
      return read;
    }
    if (read !== c.read) {
      if (Math.abs(read - c.shown) > SEEK_SECONDS) c.shown = read;
      c.read = read;
      c.wall = now;
    }
    c.shown = Math.max(c.shown, c.read + Math.min(MAX_GLIDE_SECONDS, (now - c.wall) / 1000));
    return c.shown;
  }, []);

  // Wheel and drag alignments are saved once the hand stops, not on every pixel.
  const commitTimer = useRef<number | undefined>(undefined);
  const commitStart = useCallback((delay: number) => {
    window.clearTimeout(commitTimer.current);
    commitTimer.current = window.setTimeout(() => {
      commitTimer.current = undefined;
      onChangeRef.current({ startSeconds: startRef.current });
    }, delay);
  }, []);
  useEffect(
    () => () => {
      if (commitTimer.current !== undefined) {
        window.clearTimeout(commitTimer.current);
        onChangeRef.current({ startSeconds: startRef.current });
      }
    },
    [],
  );

  /** Puts the words at `pos` by hand: re-aligned to the song while it runs, browsed while not. */
  const placeAt = useCallback(
    (pos: number, delay: number) => {
      if (liveRef.current) {
        startRef.current = songTime() - pos / lyricsSpeedPx(speedRef.current);
        commitStart(delay);
      } else {
        browseRef.current = pos;
      }
    },
    [commitStart, songTime],
  );

  useEffect(() => {
    let frame = 0;
    const step = () => {
      frame = requestAnimationFrame(step);
      const box = boxRef.current;
      const col = colRef.current;
      if (!box || !col) return;
      const els = lineEls.current;
      const count = Math.min(els.length, lineCountRef.current);
      let lastTop = 0;
      for (let i = count - 1; i >= 0; i--) {
        if (els[i]) {
          lastTop = els[i]!.offsetTop;
          break;
        }
      }
      const fromSong = (songTime() - startRef.current) * lyricsSpeedPx(speedRef.current);
      const wanted = dragRef.current?.pos ?? browseRef.current ?? fromSong;
      const pos = Math.min(lastTop, Math.max(0, wanted));
      posRef.current = pos;
      col.style.transform = `translate3d(0, ${Math.round(box.clientHeight * READING_LINE - pos)}px, 0)`;
      // The line at the reading line is the one being sung — a section name never is: before the
      // first line arrives, the first line is next up and lit.
      let current = firstLineRef.current;
      for (let i = 0; i < count; i++) {
        const el = els[i];
        if (el && kindsRef.current[i] === "line" && el.offsetTop <= pos + 6) current = i;
      }
      if (current !== activeRef.current) {
        activeRef.current = current;
        setActive(current);
      }
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [songTime]);

  const changeSpeed = (delta: number) => {
    const next = Math.min(LYRICS_SPEEDS.length, Math.max(1, speedRef.current + delta));
    if (next === speedRef.current) return;
    // The words stay where they are; only how fast they move from here changes.
    const now = songTime();
    const travelled = (now - startRef.current) * lyricsSpeedPx(speedRef.current);
    startRef.current = now - travelled / lyricsSpeedPx(next);
    speedRef.current = next;
    window.clearTimeout(commitTimer.current);
    commitTimer.current = undefined;
    onChange({ speed: next, startSeconds: startRef.current });
  };

  // While the song runs: the first line comes to the reading line now (after an intro). While it
  // stands still: back to wherever the song is.
  const restart = () => {
    if (liveRef.current) {
      startRef.current = songTime();
      commitStart(0);
    } else {
      browseRef.current = null;
    }
  };

  const stage = variant === "stage";

  return (
    <div className={cn("relative flex flex-col", className)}>
      <div
        ref={boxRef}
        role="region"
        aria-label={t("lyrics.title")}
        className="relative min-h-0 flex-1 cursor-grab touch-none select-none overflow-hidden [mask-image:linear-gradient(to_bottom,transparent,#000_16%,#000_72%,transparent)] active:cursor-grabbing"
        onPointerDown={(e) => {
          if (e.button > 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = {
            id: e.pointerId,
            y0: e.clientY,
            pos0: posRef.current,
            pos: posRef.current,
            moved: false,
          };
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current;
          if (!drag || drag.id !== e.pointerId) return;
          const dy = e.clientY - drag.y0;
          if (Math.abs(dy) > 4) drag.moved = true;
          drag.pos = Math.max(0, drag.pos0 - dy);
        }}
        onPointerUp={(e) => {
          const drag = dragRef.current;
          if (!drag || drag.id !== e.pointerId) return;
          dragRef.current = null;
          if (drag.moved) placeAt(drag.pos, 0);
        }}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
        onWheel={(e) => placeAt(Math.max(0, posRef.current + e.deltaY * 0.5), 600)}
      >
        <div ref={colRef} className="relative px-2 will-change-transform">
          {lines.map((line, i) =>
            line.kind === "break" ? (
              <div
                key={i}
                aria-hidden
                className="h-5"
                ref={() => {
                  lineEls.current[i] = null;
                }}
              />
            ) : line.kind === "tag" ? (
              <p
                key={i}
                dir="auto"
                ref={(el) => {
                  lineEls.current[i] = el;
                }}
                className="mb-2 text-center text-[11px] font-bold uppercase tracking-[0.18em] text-brand-coral"
              >
                {line.text}
              </p>
            ) : (
              <p
                key={i}
                dir="auto"
                ref={(el) => {
                  lineEls.current[i] = el;
                }}
                className={cn(
                  "mb-2 text-center text-[22px] font-bold leading-snug transition-[color,opacity] duration-200",
                  stage ? "text-white [text-shadow:0_2px_14px_rgb(0_0_0/0.65)]" : "text-foreground",
                  i === active ? "opacity-100" : i < active ? "opacity-30" : "opacity-55",
                )}
              >
                {line.text}
              </p>
            ),
          )}
        </div>
      </div>

      <div
        className={cn(
          "mt-1 flex items-center justify-center gap-1 self-center rounded-full p-1",
          stage ? "bg-black/45 text-white backdrop-blur-sm" : "border border-border bg-card",
        )}
      >
        <button
          type="button"
          onClick={() => changeSpeed(-1)}
          disabled={lyrics.speed <= 1}
          aria-label={t("lyrics.slower")}
          className="grid h-9 w-9 place-items-center rounded-full transition-colors hover:bg-white/10 disabled:opacity-35"
        >
          <Minus className="h-4 w-4" />
        </button>
        <span className="min-w-[4.5rem] text-center text-xs font-semibold tabular-nums">
          {t("lyrics.speed", { value: lyrics.speed })}
        </span>
        <button
          type="button"
          onClick={() => changeSpeed(1)}
          disabled={lyrics.speed >= LYRICS_SPEEDS.length}
          aria-label={t("lyrics.faster")}
          className="grid h-9 w-9 place-items-center rounded-full transition-colors hover:bg-white/10 disabled:opacity-35"
        >
          <Plus className="h-4 w-4" />
        </button>
        <span aria-hidden className={cn("mx-0.5 h-5 w-px", stage ? "bg-white/20" : "bg-border")} />
        <button
          type="button"
          onClick={restart}
          aria-label={live ? t("lyrics.startHere") : t("lyrics.backToSong")}
          title={live ? t("lyrics.startHere") : t("lyrics.backToSong")}
          className="grid h-9 w-9 place-items-center rounded-full transition-colors hover:bg-white/10"
        >
          <RotateCcw className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

/** The window the words are written or pasted in. */
export function LyricsEditor({
  open,
  onOpenChange,
  text,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  text: string;
  onSave: (text: string) => void;
}) {
  const { t } = useTranslation();
  const [value, setValue] = useState(text);
  useEffect(() => {
    if (open) setValue(text);
  }, [open, text]);
  const lineCount = parseLyricLines(value).filter((l) => l.kind === "line").length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(92dvh-var(--safe-top)-var(--safe-bottom))] gap-3 overflow-y-auto p-5">
        <DialogHeader className="pe-8">
          <DialogTitle>{t("lyrics.editTitle")}</DialogTitle>
          <DialogDescription>{t("lyrics.editHint")}</DialogDescription>
        </DialogHeader>
        <Textarea
          dir="auto"
          value={value}
          onChange={(e) => setValue(e.target.value.slice(0, LYRICS_MAX_CHARS))}
          placeholder={t("lyrics.placeholder")}
          aria-label={t("lyrics.title")}
          className="h-[40dvh] min-h-[12rem] resize-none rounded-xl bg-[var(--surface-sunken)] px-4 py-3 text-base leading-relaxed md:text-base"
        />
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{t("lyrics.lineCount", { count: lineCount })}</span>
          <span dir="ltr" className="tabular-nums">
            {value.length}/{LYRICS_MAX_CHARS}
          </span>
        </div>
        <DialogFooter className="gap-2 sm:gap-2">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="press-scale h-11 rounded-full border border-border px-5 text-sm font-semibold"
          >
            {t("lyrics.cancel")}
          </button>
          <button
            type="button"
            onClick={() => {
              onSave(value);
              onOpenChange(false);
            }}
            className="press-scale h-11 rounded-full bg-brand-coral px-6 text-sm font-bold text-white shadow-pop-coral"
          >
            {t("lyrics.save")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Studio's lyrics card: what's written, and the way into the editor. */
export function LyricsCard({ lyrics, onEdit }: { lyrics: Lyrics; onEdit: () => void }) {
  const { t } = useTranslation();
  const written = hasLyrics(lyrics);
  const preview = parseLyricLines(lyrics.text)
    .filter((l) => l.kind === "line")
    .slice(0, 3);
  return (
    <section className="mt-3 rounded-[22px] border border-border bg-card p-4 shadow-pop">
      <h2 className="flex items-center gap-2 text-base">
        <span className="grid h-8 w-8 place-items-center rounded-lg bg-brand-indigo/15 text-brand-indigo">
          <ScrollText className="h-4 w-4" />
        </span>
        {t("lyrics.title")}
      </h2>
      {written ? (
        <div className="mt-3 rounded-xl bg-[var(--surface-sunken)] px-4 py-3">
          {preview.map((l, i) => (
            <p key={i} dir="auto" className="truncate text-sm font-semibold">
              {l.kind === "line" ? l.text : ""}
            </p>
          ))}
        </div>
      ) : null}
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
        {written ? t("lyrics.cardNote") : t("lyrics.cardEmpty")}
      </p>
      <button
        type="button"
        onClick={onEdit}
        className="press-scale mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-border text-sm font-semibold transition-colors hover:bg-muted"
      >
        <ScrollText className="h-4 w-4" />
        {written ? t("lyrics.edit") : t("lyrics.write")}
      </button>
    </section>
  );
}

/** A Studio draft's lyrics: shown at once on every change, saved to the draft a moment later (the
 * prompter's speed and alignment change in small steps). */
export function useDraftLyrics(draftId: string | undefined, saved: unknown) {
  const queryClient = useQueryClient();
  const [lyrics, setLyrics] = useState<Lyrics>(() => normalizeLyrics(saved));
  const lyricsRef = useRef(lyrics);
  const loadedFor = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (saved === undefined || loadedFor.current === draftId) return;
    loadedFor.current = draftId;
    const next = normalizeLyrics(saved);
    lyricsRef.current = next;
    setLyrics(next);
  }, [draftId, saved]);

  const timer = useRef<number | undefined>(undefined);
  const save = useCallback(() => {
    timer.current = undefined;
    if (!draftId) return;
    const id = draftId;
    saveDraftLyrics({ data: { id, lyrics: lyricsRef.current } })
      .then((stored) =>
        queryClient.setQueryData<Record<string, unknown>>(["draft", id], (old) =>
          old ? { ...old, lyrics: stored } : old,
        ),
      )
      .catch((e: Error) => toast.error(translateServerError(e.message)));
  }, [draftId, queryClient]);
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(
    () => () => {
      if (timer.current !== undefined) {
        window.clearTimeout(timer.current);
        saveRef.current();
      }
    },
    [],
  );

  const update = useCallback((patch: Partial<Lyrics>) => {
    const next = normalizeLyrics({ ...lyricsRef.current, ...patch });
    lyricsRef.current = next;
    setLyrics(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => saveRef.current(), patch.text !== undefined ? 0 : 800);
  }, []);
  return [lyrics, update] as const;
}
