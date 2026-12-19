import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import {
  Bot,
  Loader2,
  Mic,
  Moon,
  Palette,
  Radio,
  Sparkles,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { VOCAL_STYLES, type VocalStyle } from "@/lib/vocal-styles";
import { cn } from "@/lib/utils";

const ICON: Record<VocalStyle, LucideIcon> = {
  natural: Mic,
  pop: Sparkles,
  hardtune: Bot,
  rap: Zap,
  ballad: Moon,
  lofi: Radio,
};

/** The sound the take is finished in (vocal-styles.ts). Studio re-finishes the mix on a pick once
 * mastering has run; before that the pick is what mastering will use. */
export function VocalStylePicker({
  value,
  onChange,
  disabled,
  busy,
  pending,
}: {
  value: VocalStyle;
  onChange: (style: VocalStyle) => void;
  disabled: boolean;
  /** Re-finishing the mix in the new style. */
  busy: boolean;
  /** Mastering hasn't run on this take yet. */
  pending: boolean;
}) {
  const { t } = useTranslation();
  return (
    <section className="mt-3 rounded-[22px] border border-border bg-card p-4 shadow-pop">
      <h2 className="flex items-center gap-2 text-base">
        <span className="grid h-8 w-8 place-items-center rounded-lg bg-brand-coral/15 text-brand-coral">
          <Palette className="h-4 w-4" />
        </span>
        {t("styles.title")}
        {busy && (
          <Loader2
            className="ms-auto h-4 w-4 animate-spin text-muted-foreground"
            aria-label={t("styles.applying")}
          />
        )}
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{t("styles.desc")}</p>
      <div role="radiogroup" aria-label={t("styles.title")} className="mt-3 grid grid-cols-3 gap-2">
        {VOCAL_STYLES.map((style) => {
          const Icon = ICON[style];
          const active = style === value;
          const off = disabled || busy;
          return (
            <motion.button
              key={style}
              type="button"
              role="radio"
              aria-checked={active}
              disabled={off}
              onClick={() => onChange(style)}
              whileTap={off ? undefined : { scale: 0.95 }}
              transition={{ type: "spring", stiffness: 450, damping: 28 }}
              className={cn(
                "flex min-h-16 flex-col items-center justify-center gap-1.5 rounded-xl border px-1 py-2 text-xs font-semibold leading-tight outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
                active
                  ? "border-brand-coral bg-brand-coral/12 text-foreground"
                  : "border-border bg-muted/50 text-muted-foreground hover:text-foreground",
              )}
            >
              <Icon className={cn("h-5 w-5", active && "text-brand-coral")} aria-hidden />
              {t(`styles.${style}`)}
            </motion.button>
          );
        })}
      </div>
      <p className="mt-3 text-xs leading-snug text-muted-foreground" aria-live="polite">
        {busy ? t("styles.applying") : t(`styles.${value}Hint`)}
        {!busy && pending && <> {t("styles.pendingNote")}</>}
      </p>
    </section>
  );
}
