import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import { ChevronLeft, Layers, Palette, Scissors, SlidersHorizontal, Wand2 } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { DeskTool } from "@/components/StudioDesk";
import { cn } from "@/lib/utils";

type Tool = {
  id: DeskTool;
  icon: LucideIcon;
  label: string;
  /** What's been done with it on this take, or what it's for when nothing has. */
  note: string;
  active: boolean;
};

/**
 * The door from the clean post-take screen (mastering and publish) into Studio's editing view:
 * every hands-on tool behind one card, each showing at a glance whether it's been used on this
 * take. A tile opens Studio on that tool; the button opens it as it was.
 */
export function StudioDoor({
  styleLabel,
  styled,
  canFixSection,
  layerCount,
  layerWaiting,
  edited,
  disabled,
  onOpen,
}: {
  /** The vocal style the take is finished in. */
  styleLabel: string;
  /** A style other than the natural default is picked. */
  styled: boolean;
  /** Fix a Section needs the raw take; an uploaded, already-mixed file has none. */
  canFixSection: boolean;
  layerCount: number;
  /** A layer was recorded and is still waiting to be kept or dropped. */
  layerWaiting: boolean;
  /** Trim or the voice/music timing has been changed by hand. */
  edited: boolean;
  disabled?: boolean;
  onOpen: (tool?: DeskTool) => void;
}) {
  const { t } = useTranslation();
  const tools: Tool[] = [
    {
      id: "style",
      icon: Palette,
      label: t("styles.title"),
      note: styleLabel,
      active: styled,
    },
    ...(canFixSection
      ? [
          {
            id: "fix" as const,
            icon: Wand2,
            label: t("proStudio.toolFix"),
            note: t("proStudio.toolFixHint"),
            active: false,
          },
        ]
      : []),
    {
      id: "layers",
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
      id: "trim",
      icon: Scissors,
      label: t("proStudio.toolTrim"),
      note: edited ? t("proStudio.trimEdited") : t("proStudio.toolTrimHint"),
      active: edited,
    },
    {
      id: "mix",
      icon: SlidersHorizontal,
      label: t("proStudio.toolMix"),
      note: t("proStudio.toolMixHint"),
      active: false,
    },
  ];
  // An odd count leaves the first tile (the style) the whole row.
  const wideFirst = tools.length % 2 === 1;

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
          {tools.map(({ id, icon: Icon, label, note, active }, i) => (
            <li key={id} className={cn(wideFirst && i === 0 && "col-span-2")}>
              <button
                type="button"
                onClick={() => onOpen(id)}
                disabled={disabled}
                className={cn(
                  "h-full w-full rounded-2xl border p-3 text-start transition-colors disabled:opacity-50",
                  active
                    ? "border-[color-mix(in_oklab,var(--brand-gold)_40%,transparent)] bg-brand-gold/[0.07] hover:bg-brand-gold/[0.12]"
                    : "border-border bg-[var(--surface-sunken)] hover:bg-muted/50",
                )}
              >
                <Icon
                  className={cn("h-4 w-4", active ? "text-brand-gold" : "text-muted-foreground")}
                />
                <span className="mt-2 block text-sm font-semibold leading-tight">{label}</span>
                <span
                  className={cn(
                    "mt-0.5 line-clamp-2 block text-xs leading-snug",
                    active ? "font-semibold text-brand-gold" : "text-muted-foreground",
                  )}
                >
                  {note}
                </span>
              </button>
            </li>
          ))}
        </ul>

        <motion.button
          onClick={() => onOpen()}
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
