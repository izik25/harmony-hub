import { useTranslation } from "react-i18next";
import { Music } from "lucide-react";
import { Segmented } from "@/components/Segmented";
import { NOTE_NAMES } from "@/lib/song-analysis";
import { cn } from "@/lib/utils";
import type { ScaleChoice, ScaleMode } from "@/lib/scale-choice";

/**
 * The key the autotune pulls notes into, at the top of Studio's manual mix: automatic — the
 * playback's own notes, or the nearest note on a song of your own — or a key picked by hand.
 */
export function ScalePicker({
  value,
  onChange,
  songKey,
  hasSongScale,
  autotuneOn,
  disabled,
}: {
  value: ScaleChoice;
  onChange: (choice: ScaleChoice) => void;
  /** The song's key as stored or detected — where a hand pick starts. */
  songKey: { tonic: number; mode: ScaleMode } | null;
  /** The playback's notes are stored, so automatic follows them. */
  hasSongScale: boolean;
  /** The autotune is above 0 — otherwise a key changes nothing yet. */
  autotuneOn: boolean;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const keyName = (k: { tonic: number; mode: ScaleMode }) =>
    `${NOTE_NAMES[k.tonic]} ${t(k.mode === "major" ? "proStudio.scaleMajor" : "proStudio.scaleMinor")}`;

  return (
    <div className="rounded-2xl border border-border bg-[var(--surface-sunken)] p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-sm font-semibold">
          <Music className="h-4 w-4 text-brand-gold" />
          {t("proStudio.scaleTitle")}
        </span>
        <bdi className="text-xs font-semibold text-brand-gold">
          {value ? keyName(value) : t("proStudio.scaleAuto")}
        </bdi>
      </div>

      <Segmented
        compact
        className="mt-3"
        ariaLabel={t("proStudio.scaleTitle")}
        value={value ? value.mode : "auto"}
        onChange={(mode) => {
          if (disabled) return;
          onChange(mode === "auto" ? null : { tonic: value?.tonic ?? songKey?.tonic ?? 0, mode });
        }}
        options={[
          { value: "auto", label: t("proStudio.scaleAuto") },
          { value: "major", label: t("proStudio.scaleMajor") },
          { value: "minor", label: t("proStudio.scaleMinor") },
        ]}
      />

      {value && (
        // Note names read left to right in every language, like a keyboard.
        <div
          dir="ltr"
          role="radiogroup"
          aria-label={t("proStudio.scaleTitle")}
          className="mt-2 grid grid-cols-6 gap-1.5"
        >
          {NOTE_NAMES.map((name, tonic) => {
            const on = value.tonic === tonic;
            return (
              <button
                key={name}
                type="button"
                role="radio"
                aria-checked={on}
                disabled={disabled}
                onClick={() => onChange({ tonic, mode: value.mode })}
                className={cn(
                  "h-11 rounded-xl text-sm font-semibold transition-colors disabled:opacity-50",
                  on
                    ? "bg-brand-coral text-white"
                    : name.includes("#")
                      ? "bg-black/40 text-muted-foreground hover:text-foreground"
                      : "bg-muted text-foreground hover:bg-muted/70",
                )}
              >
                {name}
              </button>
            );
          })}
        </div>
      )}

      <p className="mt-2 text-xs leading-snug text-muted-foreground" aria-live="polite">
        {value
          ? t("proStudio.scalePicked")
          : hasSongScale
            ? t("proStudio.scaleAutoSong")
            : t("proStudio.scaleAutoNone")}
        {songKey && !value && <> {t("proStudio.scaleDetected", { key: keyName(songKey) })}</>}
        {!autotuneOn && <> {t("proStudio.scaleNeedsTune")}</>}
      </p>
    </div>
  );
}
