import { useState } from "react";
import { useTranslation } from "react-i18next";
import * as SliderPrimitive from "@radix-ui/react-slider";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ChevronUp,
  Play,
  RotateCcw,
  Scissors,
} from "lucide-react";
import { MAX_VOCAL_OFFSET_MS, MIN_TRIMMED_MS, type TakeEdit } from "@/lib/take-edit";
import { cn } from "@/lib/utils";

/** Seconds as m:ss.t — a trim point is set to a tenth of a second. */
function formatPoint(seconds: number) {
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

/** How long the "hear the ending" preview plays before the end point. */
const ENDING_PREVIEW_SECONDS = 4;

/**
 * Studio's "Trim & timing" card: where the finished song starts and ends, and the voice nudged
 * against the music (take-edit.ts). Collapsed by default — the automatic alignment and the whole
 * take are right for most songs.
 */
export function TakeEditor({
  edit,
  duration,
  peaks,
  disabled,
  hasBacking,
  onTrimChange,
  onNudge,
  onResetTiming,
  onPreview,
  defaultOpen = false,
}: {
  edit: TakeEdit;
  duration: number;
  peaks: number[] | null;
  disabled: boolean;
  /** Timing only means something with music under the voice. */
  hasBacking: boolean;
  /** Seconds; end === duration means no end trim. */
  onTrimChange: (start: number, end: number) => void;
  onNudge: (deltaMs: number) => void;
  onResetTiming: () => void;
  /** Plays the take from a point (seconds). */
  onPreview: (from: number) => void;
  /** Opened as Studio's active tool: no point making the user expand it again. */
  defaultOpen?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  const start = Math.min(edit.trimStartMs / 1000, duration);
  const end = edit.trimEndMs > 0 ? Math.min(edit.trimEndMs / 1000, duration) : duration;
  const trimmed = start > 0 || end < duration;
  const offset = edit.vocalOffsetMs;
  const minLength = MIN_TRIMMED_MS / 1000;

  const timingLabel =
    offset === 0
      ? t("edit.inSync")
      : t(offset > 0 ? "edit.voiceLater" : "edit.voiceEarlier", { ms: Math.abs(offset) });

  const nudgeButton = (delta: number, label: string, Icon: typeof ChevronLeft) => {
    const next = offset + delta;
    const out = Math.abs(next) > MAX_VOCAL_OFFSET_MS;
    return (
      <button
        type="button"
        onClick={() => onNudge(delta)}
        disabled={disabled || out}
        aria-label={label}
        className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-muted text-foreground outline-none transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
      >
        {/* Earlier/later run along the timeline, which is LTR in every language. */}
        <Icon className="h-4 w-4" aria-hidden />
      </button>
    );
  };

  return (
    <section className="mt-3 rounded-[22px] border border-border bg-card px-4 shadow-pop">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex min-h-14 w-full items-center justify-between gap-3 text-base font-semibold"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-brand-teal/15 text-brand-teal">
            <Scissors className="h-4 w-4" />
          </span>
          <span className="truncate">{t("edit.title")}</span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          {(trimmed || offset !== 0) && !open && (
            <span className="rounded-full bg-brand-teal/15 px-2 py-0.5 text-[11px] font-semibold text-brand-teal">
              {t("edit.edited")}
            </span>
          )}
          {open ? (
            <ChevronUp className="h-4 w-4 text-muted-foreground" />
          ) : (
            <ChevronDown className="h-4 w-4 text-muted-foreground" />
          )}
        </span>
      </button>

      {open && (
        <div className="border-t border-border pb-4 pt-3">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold">{t("edit.trim")}</h3>
            <span className="text-xs tabular-nums text-muted-foreground" dir="ltr">
              {formatPoint(Math.max(0, end - start))}
            </span>
          </div>
          <p className="mt-1 text-xs leading-snug text-muted-foreground">{t("edit.trimHint")}</p>

          {/* The take's envelope with what's cut away dimmed; the handles sit on top of it. Time
              runs LTR in every language, like Studio's own scrubber. */}
          <div dir="ltr" className="relative mt-3 h-16">
            <div aria-hidden className="absolute inset-x-2 inset-y-1 flex items-center gap-[2px]">
              {(peaks ?? []).map((peak, i, all) => {
                const at = ((i + 0.5) / all.length) * duration;
                const kept = at >= start && at <= end;
                return (
                  <span
                    key={i}
                    className={cn(
                      "flex-1 rounded-full transition-colors",
                      kept ? "bg-brand-teal/70" : "bg-white/10",
                    )}
                    style={{ height: `${Math.max(6, peak * 100)}%` }}
                  />
                );
              })}
            </div>
            <SliderPrimitive.Root
              value={[start, end]}
              min={0}
              max={Math.max(duration, minLength)}
              step={0.1}
              minStepsBetweenThumbs={minLength / 0.1}
              disabled={disabled || duration < minLength * 2}
              onValueChange={([s, e]) => onTrimChange(s, e)}
              className="absolute inset-0 flex touch-none select-none items-center"
            >
              <SliderPrimitive.Track className="relative h-full w-full grow">
                <SliderPrimitive.Range className="absolute h-full rounded-lg border-y-2 border-brand-teal" />
              </SliderPrimitive.Track>
              {[t("edit.startPoint"), t("edit.endPoint")].map((label) => (
                <SliderPrimitive.Thumb
                  key={label}
                  aria-label={label}
                  className="block h-16 w-3 rounded-md bg-brand-teal shadow outline-none focus-visible:ring-2 focus-visible:ring-white disabled:opacity-50"
                />
              ))}
            </SliderPrimitive.Root>
          </div>

          <div
            className="mt-2 flex items-center justify-between text-xs tabular-nums text-muted-foreground"
            dir="ltr"
          >
            <span>{formatPoint(start)}</span>
            <span>{formatPoint(end)}</span>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => onPreview(start)}
              disabled={disabled}
              className="flex min-h-10 items-center gap-1.5 rounded-xl bg-muted px-3 text-xs font-semibold outline-none transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
            >
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden /> {t("edit.hearStart")}
            </button>
            <button
              type="button"
              onClick={() => onPreview(Math.max(start, end - ENDING_PREVIEW_SECONDS))}
              disabled={disabled}
              className="flex min-h-10 items-center gap-1.5 rounded-xl bg-muted px-3 text-xs font-semibold outline-none transition-colors hover:bg-muted/70 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
            >
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden /> {t("edit.hearEnd")}
            </button>
            {trimmed && (
              <button
                type="button"
                onClick={() => onTrimChange(0, duration)}
                disabled={disabled}
                className="flex min-h-10 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden /> {t("edit.resetTrim")}
              </button>
            )}
          </div>

          {hasBacking && (
            <div className="mt-5 border-t border-border pt-4">
              <h3 className="text-sm font-semibold">{t("edit.timing")}</h3>
              <p className="mt-1 text-xs leading-snug text-muted-foreground">
                {t("edit.timingHint")}
              </p>
              <div dir="ltr" className="mt-3 flex items-center gap-1.5">
                {nudgeButton(-50, t("edit.earlierBy", { ms: 50 }), ChevronsLeft)}
                {nudgeButton(-10, t("edit.earlierBy", { ms: 10 }), ChevronLeft)}
                <p
                  className="min-w-0 flex-1 text-center text-sm font-semibold tabular-nums"
                  aria-live="polite"
                >
                  {timingLabel}
                </p>
                {nudgeButton(10, t("edit.laterBy", { ms: 10 }), ChevronRight)}
                {nudgeButton(50, t("edit.laterBy", { ms: 50 }), ChevronsRight)}
              </div>
              {offset !== 0 && (
                <button
                  type="button"
                  onClick={onResetTiming}
                  disabled={disabled}
                  className="mx-auto mt-2 flex min-h-10 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden /> {t("edit.resetTiming")}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
