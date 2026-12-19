import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import { LIVE_FX_IDS, type LiveFxId } from "@/lib/live-voice-fx";
import { cn } from "@/lib/utils";
import { Segmented } from "@/components/Segmented";

const STORAGE_KEY = "hh:liveFx";
/** Singing into a finished-sounding voice is the point, so a first visit starts there. */
const DEFAULT_FX: LiveFxId = "studio";

/** The singer's live voice effect, remembered across visits and shared by every place that
 * monitors the mic (the record page, Studio's layer recorder). */
export function useLiveFxPreference(): [LiveFxId, (id: LiveFxId) => void] {
  const [fx, setFx] = useState<LiveFxId>(DEFAULT_FX);
  useEffect(() => {
    const stored = localStorage.getItem(STORAGE_KEY) as LiveFxId | null;
    if (stored && LIVE_FX_IDS.includes(stored)) setFx(stored);
  }, []);
  const choose = useCallback((id: LiveFxId) => {
    setFx(id);
    localStorage.setItem(STORAGE_KEY, id);
  }, []);
  return [fx, choose];
}

const LABEL: Record<LiveFxId, string> = {
  off: "liveFx.off",
  natural: "liveFx.natural",
  studio: "liveFx.studio",
  hard: "liveFx.hard",
};
const HINT: Record<LiveFxId, string> = {
  off: "liveFx.offHint",
  natural: "liveFx.naturalHint",
  studio: "liveFx.studioHint",
  hard: "liveFx.hardHint",
};

/** Picks the live voice effect. `glass` sits on the record stage's dark tray; `card` in Studio,
 * where it's the same segmented control as the rest of the page. */
export function LiveFxPicker({
  value,
  onChange,
  variant,
}: {
  value: LiveFxId;
  onChange: (id: LiveFxId) => void;
  variant: "glass" | "card";
}) {
  const { t } = useTranslation();
  const hint = (
    <p
      className={cn(
        "text-[11px] leading-snug",
        variant === "glass" ? "text-center text-white/75" : "text-muted-foreground",
      )}
    >
      {t(HINT[value])} {t("liveFx.cleanNote")}
    </p>
  );
  if (variant === "card") {
    return (
      <div className="flex flex-col gap-2">
        <Segmented
          value={value}
          onChange={onChange}
          ariaLabel={t("liveFx.label")}
          compact
          options={LIVE_FX_IDS.map((id) => ({ value: id, label: t(LABEL[id]) }))}
        />
        {hint}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <div role="radiogroup" aria-label={t("liveFx.label")} className="grid grid-cols-4 gap-1.5">
        {LIVE_FX_IDS.map((id) => {
          const active = id === value;
          return (
            <motion.button
              key={id}
              type="button"
              role="radio"
              aria-checked={active}
              onClick={() => onChange(id)}
              whileTap={{ scale: 0.95 }}
              className={cn(
                "min-h-10 rounded-xl px-1.5 py-2 text-xs font-semibold leading-tight outline-none transition-colors focus-visible:ring-2 focus-visible:ring-white",
                active ? "bg-white text-black" : "bg-white/15 text-white",
              )}
            >
              {t(LABEL[id])}
            </motion.button>
          );
        })}
      </div>
      {hint}
    </div>
  );
}
