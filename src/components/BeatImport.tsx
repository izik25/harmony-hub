import { useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronRight, Disc3, Loader2 } from "lucide-react";
import { LevelMeter } from "@/components/LevelMeter";
import { cn } from "@/lib/utils";
import { AUDIO_ACCEPT, checkAudioFile, type PickedBeat } from "@/lib/picked-audio";

export type { PickedBeat };

/**
 * Singing over a beat of your own: an instrumental picked from the phone takes the karaoke video's
 * place on the record stage — played by the same element, timed, recorded and handed to Studio
 * exactly like a karaoke track (it goes up as the draft's backing track). Only what's on screen
 * differs, since a beat has no lyrics video.
 */

/** The record screen's "sing over your own beat" door: picks the file and checks it can be played,
 * is a song's length and fits the upload. */
export function BeatDoor({
  onPicked,
  className,
}: {
  onPicked: (beat: PickedBeat) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [checking, setChecking] = useState(false);

  const check = async (file: File) => {
    setChecking(true);
    const picked = await checkAudioFile(file, t);
    setChecking(false);
    if (picked) onPicked(picked);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={checking}
        aria-busy={checking}
        className={cn(
          "group flex w-full items-center gap-4 rounded-[18px] border border-border px-4 py-3.5 text-start outline-none transition-colors hover:bg-card focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-muted text-brand-indigo">
          {checking ? <Loader2 className="h-5 w-5 animate-spin" /> : <Disc3 className="h-5 w-5" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold">{t("beat.title")}</span>
          <span className="line-clamp-2 block text-xs text-muted-foreground">
            {checking ? t("beat.checking") : t("beat.desc")}
          </span>
        </span>
        <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={AUDIO_ACCEPT}
        className="hidden"
        tabIndex={-1}
        onChange={(e) => {
          const file = e.target.files?.[0];
          // Cleared so picking the same file again (after backing out) still fires.
          e.target.value = "";
          if (file) void check(file);
        }}
      />
    </>
  );
}

/** What the stage shows behind the controls for a beat, where a karaoke track has its lyrics
 * video: a record that turns while the take runs, over the app's stage-light glow. With lyrics
 * written (LyricsPad.tsx) the words take the middle of the stage and only the glow stays; `action`
 * is a button shown under the record (the way into the lyrics pad). */
export function BeatStage({
  live,
  withLyrics = false,
  action,
}: {
  live: boolean;
  withLyrics?: boolean;
  action?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden bg-black">
      <div
        aria-hidden
        className="absolute -start-24 top-[18%] h-72 w-72 rounded-full bg-brand-coral/25 blur-3xl"
      />
      <div
        aria-hidden
        className="absolute -end-24 top-[34%] h-72 w-72 rounded-full bg-brand-indigo/25 blur-3xl"
      />
      {!withLyrics && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-5 pb-44">
          <div
            aria-hidden
            className={cn(
              "relative grid h-56 w-56 place-items-center rounded-full shadow-2xl ring-1 ring-white/10",
              "bg-[repeating-radial-gradient(circle_at_center,#17171c_0,#17171c_2px,#0c0c10_3px,#0c0c10_5px)]",
              live && "animate-[spin_5s_linear_infinite] motion-reduce:animate-none",
            )}
          >
            <div className="absolute inset-0 rounded-full bg-[conic-gradient(from_40deg,transparent_0deg,rgba(255,255,255,0.09)_40deg,transparent_90deg,transparent_180deg,rgba(255,255,255,0.06)_220deg,transparent_270deg)]" />
            <div className="relative grid h-20 w-20 place-items-center rounded-full bg-brand-coral">
              <div className="h-3 w-3 rounded-full bg-black" />
            </div>
          </div>
          <p aria-hidden className="text-xs font-semibold uppercase tracking-[0.2em] text-white/70">
            {t("beat.stageLabel")}
          </p>
          <div aria-hidden>
            <LevelMeter live={live} resting={!live} bars={24} className="h-12 w-48" />
          </div>
          {action && <div className="pointer-events-auto">{action}</div>}
        </div>
      )}
    </div>
  );
}
