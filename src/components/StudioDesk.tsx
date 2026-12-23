import { useEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "framer-motion";
import { Loader2, Pause, Play, Plus, SkipBack, Volume2, VolumeX } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type DeskTool = "style" | "fix" | "layers" | "trim" | "mix" | "lyrics";

export type DeskToolButton = {
  id: DeskTool;
  icon: LucideIcon;
  label: string;
  disabled?: boolean;
  /** Something has been done with it on this take. */
  marked?: boolean;
};

/** One row of the arrangement: the lead take, the music under it, or a vocal layer. */
export type DeskLane = {
  id: string;
  label: string;
  /** Under the name: a state ("loading", "waiting for you"…) when there is one. */
  note?: string;
  /** Fill for the clip and its waveform. */
  tone: "coral" | "beat" | "teal" | "indigo" | "gold" | "rec";
  /** Peaks over the whole take timeline (0..1), or null while they load. */
  peaks: number[] | null;
  /** Where the clip sits on the take timeline, seconds. */
  start: number;
  end: number;
  muted?: boolean;
  dashed?: boolean;
  busy?: boolean;
  onToggleMute?: () => void;
  onSelect?: () => void;
};

const TONE: Record<DeskLane["tone"], { clip: string; bar: string; strip: string }> = {
  coral: { clip: "bg-brand-coral/20", bar: "bg-brand-coral", strip: "bg-brand-coral" },
  beat: { clip: "bg-white/[0.07]", bar: "bg-white/45", strip: "bg-white/50" },
  teal: { clip: "bg-brand-teal/20", bar: "bg-brand-teal", strip: "bg-brand-teal" },
  indigo: { clip: "bg-brand-indigo/35", bar: "bg-[var(--indigo-text)]", strip: "bg-brand-indigo" },
  gold: { clip: "bg-brand-gold/15", bar: "bg-brand-gold", strip: "bg-brand-gold" },
  rec: { clip: "bg-destructive/30", bar: "bg-destructive", strip: "bg-destructive" },
};

/** Ruler step: a label roughly every fifth of a phone-width timeline. */
function tickStep(duration: number) {
  if (duration <= 20) return 2;
  if (duration <= 45) return 5;
  if (duration <= 100) return 10;
  if (duration <= 240) return 30;
  return 60;
}

function clock(s: number, tenths = false) {
  const m = Math.floor(s / 60);
  const sec = s - m * 60;
  return tenths
    ? `${String(m).padStart(2, "0")}:${sec.toFixed(1).padStart(4, "0")}`
    : `${m}:${String(Math.floor(sec)).padStart(2, "0")}`;
}

/**
 * Studio, the editing view: a small arrangement in the spirit of a desktop DAW, cut down to what a
 * phone needs. On top, the take's picture (or its cover) with the tools floating down its side,
 * the way the feed's actions float; under it, one row per recording — the lead, the music, every
 * vocal layer — on a shared ruler with the playhead and the trim; under that, whichever tool is
 * open. Tapping a row or the ruler moves the playhead there.
 */
export function StudioDesk({
  monitor,
  tools,
  activeTool,
  onTool,
  panel,
  lanes,
  duration,
  currentTime,
  playing,
  ready,
  transportDisabled,
  trim,
  onTogglePlay,
  onSeek,
  onAddLayer,
  addLayerDisabled,
}: {
  monitor: ReactNode;
  tools: DeskToolButton[];
  activeTool: DeskTool | null;
  onTool: (tool: DeskTool | null) => void;
  /** The open tool's controls. */
  panel: ReactNode;
  lanes: DeskLane[];
  duration: number;
  currentTime: number;
  playing: boolean;
  ready: boolean;
  transportDisabled: boolean;
  trim: { start: number; end: number };
  onTogglePlay: () => void;
  onSeek: (seconds: number) => void;
  onAddLayer?: () => void;
  addLayerDisabled?: boolean;
}) {
  const { t } = useTranslation();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const frac = (s: number) => (duration > 0 ? Math.min(1, Math.max(0, s / duration)) : 0);
  const head = frac(currentTime);

  // A tool picked from the rail comes into view under the arrangement.
  useEffect(() => {
    if (activeTool) panelRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [activeTool]);

  const seekAt = (e: React.PointerEvent<HTMLElement>) => {
    if (!ready || transportDisabled || duration <= 0) return;
    const box = e.currentTarget.getBoundingClientRect();
    onSeek(((e.clientX - box.left) / box.width) * duration);
  };

  const step = tickStep(duration);
  const ticks =
    duration > 0 ? Array.from({ length: Math.floor(duration / step) + 1 }, (_, i) => i * step) : [];

  // What every lane body draws behind its clip: the bar lines, the trimmed-away ends, the playhead.
  const laneUnderlay = (
    <>
      {ticks.map((s) => (
        <span
          key={s}
          aria-hidden
          className="absolute inset-y-0 w-px bg-white/[0.05]"
          style={{ left: `${frac(s) * 100}%` }}
        />
      ))}
    </>
  );
  const laneOverlay = (
    <>
      {trim.start > 0 && (
        <span
          aria-hidden
          className="absolute inset-y-0 left-0 bg-black/55"
          style={{ width: `${frac(trim.start) * 100}%` }}
        />
      )}
      {trim.end < duration && (
        <span
          aria-hidden
          className="absolute inset-y-0 right-0 bg-black/55"
          style={{ width: `${(1 - frac(trim.end)) * 100}%` }}
        />
      )}
      <span
        aria-hidden
        className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-brand-coral"
        style={{ left: `${head * 100}%` }}
      />
    </>
  );

  return (
    <>
      {/* The monitor: the take's picture, with the tools floating down its side. */}
      <section className="relative mt-4 h-[52vh] max-h-[480px] min-h-[400px] overflow-hidden rounded-[22px] border border-border bg-black shadow-pop">
        <button
          type="button"
          onClick={onTogglePlay}
          disabled={!ready || transportDisabled}
          aria-label={playing ? t("common.pause") : t("record.previewPlay")}
          className="absolute inset-0 block h-full w-full"
        >
          {monitor}
        </button>

        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-28 bg-gradient-to-t from-black/75 to-transparent" />

        <nav
          aria-label={t("proStudio.toolsLabel")}
          className="absolute end-2.5 top-1/2 z-10 flex -translate-y-1/2 flex-col items-center gap-2"
        >
          {tools.map(({ id, icon: Icon, label, disabled, marked }) => {
            const on = activeTool === id;
            return (
              <motion.button
                key={id}
                type="button"
                onClick={() => onTool(on ? null : id)}
                disabled={disabled}
                whileTap={disabled ? undefined : { scale: 0.88 }}
                aria-pressed={on}
                className="flex w-14 flex-col items-center gap-0.5 text-white disabled:opacity-40"
              >
                <span
                  className={cn(
                    "relative grid h-10 w-10 place-items-center rounded-full transition-colors",
                    on ? "bg-brand-coral shadow-pop-coral" : "glass",
                  )}
                >
                  <Icon className="h-[18px] w-[18px]" />
                  {marked && !on && (
                    <span className="absolute end-0.5 top-0.5 h-2 w-2 rounded-full bg-brand-gold ring-2 ring-black/40" />
                  )}
                </span>
                <span className="text-[10px] font-semibold leading-tight drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)]">
                  {label}
                </span>
              </motion.button>
            );
          })}
        </nav>

        {/* Transport, at the foot of the picture. */}
        <div className="absolute bottom-3 start-3 z-10 flex items-center gap-2">
          <motion.button
            type="button"
            onClick={onTogglePlay}
            disabled={!ready || transportDisabled}
            whileTap={{ scale: 0.9 }}
            aria-label={playing ? t("common.pause") : t("record.previewPlay")}
            className="grid h-12 w-12 place-items-center rounded-full bg-foreground text-background disabled:opacity-40"
          >
            {!ready ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : playing ? (
              <Pause className="h-5 w-5 fill-current" />
            ) : (
              <Play className="h-5 w-5 translate-x-px fill-current" />
            )}
          </motion.button>
          <button
            type="button"
            onClick={() => onSeek(trim.start)}
            disabled={!ready || transportDisabled}
            aria-label={t("proStudio.toStart")}
            className="grid h-10 w-10 place-items-center rounded-full text-white glass disabled:opacity-40"
          >
            <SkipBack className="h-4 w-4 fill-current ltr:-scale-x-100 rtl:scale-x-100" />
          </button>
          <span dir="ltr" className="ms-1 font-mono text-white drop-shadow">
            <span className="text-lg font-bold tabular-nums">{clock(currentTime, true)}</span>
            <span className="text-xs text-white/60"> / {clock(duration)}</span>
          </span>
        </div>
      </section>

      {/* The arrangement: one row per recording on a shared ruler. Time runs left to right in
          every language; the track names sit on the reading side. */}
      <section
        aria-label={t("proStudio.arrangement")}
        className="mt-3 overflow-hidden rounded-[22px] border border-border bg-card shadow-pop"
      >
        <div className="flex border-b border-border">
          <div className="w-[88px] shrink-0 border-e border-border" />
          <div
            dir="ltr"
            role="slider"
            aria-label={t("record.seekBar")}
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(currentTime)}
            aria-valuetext={clock(currentTime)}
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight") onSeek(Math.min(duration, currentTime + step / 2));
              if (e.key === "ArrowLeft") onSeek(Math.max(0, currentTime - step / 2));
            }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              seekAt(e);
            }}
            onPointerMove={(e) => {
              if (e.currentTarget.hasPointerCapture(e.pointerId)) seekAt(e);
            }}
            className="relative h-7 flex-1 cursor-pointer touch-none select-none bg-[var(--surface-sunken)] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {ticks.map((s) => (
              <span
                key={s}
                className="absolute bottom-0 flex h-full items-end"
                style={{ left: `${frac(s) * 100}%` }}
              >
                <span className="h-2 w-px bg-white/30" />
                {/* No label so close to the end that it would run past it. */}
                {frac(s) < 0.92 && (
                  <span className="mb-2.5 ms-1 font-mono text-[10px] text-muted-foreground">
                    {clock(s)}
                  </span>
                )}
              </span>
            ))}
            {/* The playhead's flag. */}
            <span
              aria-hidden
              className="absolute bottom-0 h-3 w-3 -translate-x-1/2 rotate-45 translate-y-1/2 rounded-[2px] bg-brand-coral"
              style={{ left: `${head * 100}%` }}
            />
          </div>
        </div>

        <ul>
          <AnimatePresence initial={false}>
            {lanes.map((lane) => {
              const tone = TONE[lane.tone];
              const clipStart = frac(lane.start);
              const clipEnd = Math.max(clipStart, frac(lane.end));
              const bars = lane.peaks ?? [];
              return (
                <motion.li
                  key={lane.id}
                  layout
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  exit={{ opacity: 0, height: 0 }}
                  className="flex border-b border-border"
                >
                  <div className="relative flex w-[88px] shrink-0 items-center gap-1 border-e border-border py-1.5 pe-1 ps-2.5">
                    <span
                      aria-hidden
                      className={cn("absolute inset-y-1.5 start-0 w-1 rounded-e-full", tone.strip)}
                    />
                    <button
                      type="button"
                      onClick={lane.onSelect}
                      disabled={!lane.onSelect}
                      className="min-w-0 flex-1 text-start"
                    >
                      <span className="block truncate text-xs font-semibold">{lane.label}</span>
                      {lane.note && (
                        <span className="block truncate text-[10px] text-muted-foreground">
                          {lane.note}
                        </span>
                      )}
                    </button>
                    {lane.busy ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                    ) : (
                      lane.onToggleMute && (
                        <button
                          type="button"
                          onClick={lane.onToggleMute}
                          aria-label={t(lane.muted ? "layers.unmute" : "layers.mute")}
                          aria-pressed={lane.muted}
                          className="-me-1 grid h-8 w-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          {lane.muted ? (
                            <VolumeX className="h-3.5 w-3.5" />
                          ) : (
                            <Volume2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )
                    )}
                  </div>
                  <div
                    dir="ltr"
                    onPointerUp={seekAt}
                    className="relative h-14 flex-1 cursor-pointer overflow-hidden bg-[var(--surface-sunken)]"
                  >
                    {laneUnderlay}
                    {clipEnd > clipStart && (
                      <div
                        className={cn(
                          "absolute inset-y-1.5 overflow-hidden rounded-md",
                          tone.clip,
                          lane.dashed && "border border-dashed border-white/40",
                          lane.muted && "opacity-35",
                        )}
                        style={{
                          left: `${clipStart * 100}%`,
                          width: `${(clipEnd - clipStart) * 100}%`,
                        }}
                      />
                    )}
                    {bars.length > 0 && (
                      <div
                        aria-hidden
                        className={cn(
                          "absolute inset-x-0 inset-y-2.5 flex items-center gap-px",
                          lane.muted && "opacity-35",
                        )}
                      >
                        {bars.map((p, i) => {
                          const at = ((i + 0.5) / bars.length) * duration;
                          const inside = at >= lane.start && at <= lane.end;
                          return (
                            <span
                              key={i}
                              className={cn(
                                "flex-1 rounded-full",
                                inside ? tone.bar : "bg-transparent",
                              )}
                              style={{ height: `${Math.max(inside ? 6 : 0, p * 100)}%` }}
                            />
                          );
                        })}
                      </div>
                    )}
                    {laneOverlay}
                  </div>
                </motion.li>
              );
            })}
          </AnimatePresence>
          {onAddLayer && (
            <li>
              <button
                type="button"
                onClick={onAddLayer}
                disabled={addLayerDisabled}
                className="flex h-11 w-full items-center gap-2 px-3 text-xs font-semibold text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground disabled:opacity-40"
              >
                <span className="grid h-6 w-6 place-items-center rounded-full border border-dashed border-[var(--hairline-strong)]">
                  <Plus className="h-3.5 w-3.5" />
                </span>
                {t("proStudio.addLayer")}
              </button>
            </li>
          )}
        </ul>
      </section>

      <div ref={panelRef} className="scroll-mt-20">
        {panel}
      </div>
    </>
  );
}
