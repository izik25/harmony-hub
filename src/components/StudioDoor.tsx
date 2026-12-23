import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import { ChevronLeft, Layers, Scissors, SlidersHorizontal, Wand2 } from "lucide-react";
import type { LucideIcon } from "lucide-react";

type Tool = {
  icon: LucideIcon;
  label: string;
  /** What's been done with it on this take, or what it's for when nothing has. */
  note: string;
  active: boolean;
};

/**
 * The door from the clean post-take screen (mastering, style, publish) into Studio's editing view:
 * every hands-on tool behind one card, each showing at a glance whether it's been used on this
 * take, and one button in.
 */
export function StudioDoor({
  canFixSection,
  layerCount,
  layerWaiting,
  edited,
  disabled,
  onOpen,
}: {
  /** Fix a Section needs the raw take; an uploaded, already-mixed file has none. */
  canFixSection: boolean;
  layerCount: number;
  /** A layer was recorded and is still waiting to be kept or dropped. */
  layerWaiting: boolean;
  /** Trim or the voice/music timing has been changed by hand. */
  edited: boolean;
  disabled?: boolean;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const tools: Tool[] = [
    ...(canFixSection
      ? [
          {
            icon: Wand2,
            label: t("proStudio.toolFix"),
            note: t("proStudio.toolFixHint"),
            active: false,
          },
        ]
      : []),
    {
      icon: Layers,
      label: t("proStudio.toolLayers"),
      note: layerWaiting
        ? t("proStudio.layerWaiting")
        : layerCount === 1
          ? t("proStudio.layersOne")
          : layerCount > 1
            ? t("proStudio.layersMany", { n: layerCount })
            : t("proStudio.toolLayersHint"),
      active: layerWaiting || layerCount > 0,
    },
    {
      icon: Scissors,
      label: t("proStudio.toolTrim"),
      note: edited ? t("proStudio.trimEdited") : t("proStudio.toolTrimHint"),
      active: edited,
    },
    {
      icon: SlidersHorizontal,
      label: t("proStudio.toolMix"),
      note: t("proStudio.toolMixHint"),
      active: false,
    },
  ];

  return (
    <section className="relative mt-3 overflow-hidden rounded-[22px] border border-border bg-card p-4 shadow-pop">
      {/* A low stage light behind the header — the one card on this screen that leads somewhere. */}
      <div
        aria-hidden
        className="pointer-events-none absolute -top-20 start-1/2 h-40 w-72 -translate-x-1/2 rounded-full bg-brand-indigo/25 blur-3xl rtl:translate-x-1/2"
      />
      <div className="relative">
        <h2 className="flex items-center gap-2 text-base">
          <span className="grid h-8 w-8 place-items-center rounded-lg bg-brand-indigo/20 text-brand-indigo">
            <SlidersHorizontal className="h-4 w-4" />
          </span>
          <span className="flex flex-col leading-tight">
            {t("proStudio.title")}
            <span className="text-xs font-normal text-muted-foreground">
              {t("proStudio.cardSubtitle")}
            </span>
          </span>
        </h2>

        <ul className="mt-4 grid grid-cols-2 gap-2">
          {tools.map(({ icon: Icon, label, note, active }) => (
            <li
              key={label}
              className={`rounded-2xl border p-3 ${
                active
                  ? "border-[color-mix(in_oklab,var(--brand-gold)_40%,transparent)] bg-brand-gold/[0.07]"
                  : "border-border bg-[var(--surface-sunken)]"
              }`}
            >
              <Icon className={`h-4 w-4 ${active ? "text-brand-gold" : "text-muted-foreground"}`} />
              <p className="mt-2 text-sm font-semibold leading-tight">{label}</p>
              <p
                className={`mt-0.5 line-clamp-2 text-xs leading-snug ${
                  active ? "font-semibold text-brand-gold" : "text-muted-foreground"
                }`}
              >
                {note}
              </p>
            </li>
          ))}
        </ul>

        <motion.button
          onClick={onOpen}
          disabled={disabled}
          whileTap={disabled ? undefined : { scale: 0.97 }}
          transition={{ type: "spring", stiffness: 450, damping: 28 }}
          className="mt-4 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-brand-indigo text-sm font-bold text-white transition-[filter] hover:brightness-110 disabled:opacity-50"
        >
          <SlidersHorizontal className="h-4 w-4" />
          {t("proStudio.open")}
          <ChevronLeft className="h-4 w-4 ltr:-scale-x-100" />
        </motion.button>
      </div>
    </section>
  );
}
