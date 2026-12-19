import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ChevronRight, Loader2, Play, Trash2, Wand2 } from "lucide-react";
import {
  deleteInstrumental,
  getVocalRemoval,
  listInstrumentals,
  startVocalRemoval,
  type InstrumentalDTO,
} from "@/functions/vocal-remover";
import { smartUploadMedia } from "@/lib/blob-upload";
import { translateServerError } from "@/lib/i18n";
import { AUDIO_ACCEPT, checkAudioFile, type PickedBeat } from "@/lib/picked-audio";

/**
 * The record screen's "remove the vocals from a song" door: a song from the phone goes up, a
 * stem-separation model takes the voice out (functions/vocal-remover.ts), and the instrumental
 * goes on the stage as a beat of the singer's own. Finished instrumentals stay listed under the
 * door to sing over again; one still being made keeps going if the page is left, and shows here.
 */

const QUERY_KEY = ["instrumentals"] as const;
const POLL_MS = 3000;

type Stage = "idle" | "checking" | "uploading" | "separating";

const formatLength = (seconds: number) =>
  `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;

const asBeat = (item: InstrumentalDTO): PickedBeat => ({
  file: null,
  url: item.instrumentalUrl,
  title: item.title,
  ext: "mp3",
  duration: item.durationSeconds,
});

export function VocalRemoverDoor({
  onReady,
  className,
}: {
  onReady: (beat: PickedBeat) => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const [stage, setStage] = useState<Stage>("idle");
  const [warming, setWarming] = useState(false);
  // The job started from this visit: it goes straight onto the stage when it's done. One left
  // running from an earlier visit just turns up in the list.
  const waitingForRef = useRef<string | null>(null);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  const { data: items = [] } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => listInstrumentals(),
    retry: false,
    staleTime: 30_000,
  });
  const processing = items.filter((i) => i.status === "processing");
  const processingKey = processing.map((i) => i.id).join(",");

  // Poll every job still running; each poll is also what collects a finished one.
  useEffect(() => {
    if (!processingKey) return;
    let cancelled = false;
    const ids = processingKey.split(",");
    const tick = async () => {
      const results = await Promise.all(
        ids.map((id) => getVocalRemoval({ data: { id } }).catch(() => null)),
      );
      if (cancelled) return;
      for (const result of results) {
        if (!result || result.status === "processing") {
          if (result && result.id === waitingForRef.current) {
            setWarming("replicateStatus" in result && result.replicateStatus === "starting");
          }
          continue;
        }
        queryClient.setQueryData<InstrumentalDTO[]>(QUERY_KEY, (old) =>
          (old ?? [])
            .map((i) => (i.id === result.id ? { ...result } : i))
            .filter((i) => i.status !== "failed"),
        );
        if (result.id !== waitingForRef.current) continue;
        waitingForRef.current = null;
        setStage("idle");
        setWarming(false);
        if (result.status === "done") onReadyRef.current(asBeat(result));
        else toast.error(t("remover.failed"));
      }
    };
    const timer = window.setInterval(() => void tick(), POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [processingKey, queryClient, t]);

  const start = async (file: File) => {
    setStage("checking");
    const picked = await checkAudioFile(file, t);
    if (!picked) {
      setStage("idle");
      return;
    }
    URL.revokeObjectURL(picked.url);
    try {
      setStage("uploading");
      const { url } = await smartUploadMedia(file, `song-${Date.now()}.${picked.ext}`);
      setStage("separating");
      const row = await startVocalRemoval({
        data: { sourceUrl: url, title: picked.title, duration: picked.duration },
      });
      waitingForRef.current = row.id;
      queryClient.setQueryData<InstrumentalDTO[]>(QUERY_KEY, (old) => [row, ...(old ?? [])]);
    } catch (e) {
      setStage("idle");
      toast.error(translateServerError((e as Error).message));
    }
  };

  const remove = async (item: InstrumentalDTO) => {
    queryClient.setQueryData<InstrumentalDTO[]>(QUERY_KEY, (old) =>
      (old ?? []).filter((i) => i.id !== item.id),
    );
    try {
      await deleteInstrumental({ data: { id: item.id } });
    } catch (e) {
      toast.error(translateServerError((e as Error).message));
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY });
    }
  };

  const busy = stage !== "idle";
  const status =
    stage === "checking"
      ? t("beat.checking")
      : stage === "uploading"
        ? t("remover.uploading")
        : stage === "separating"
          ? t(warming ? "remover.warming" : "remover.separating")
          : null;
  const finished = items.filter((i) => i.status === "done");
  // A job from an earlier visit, still running.
  const background = processing.filter((i) => i.id !== waitingForRef.current);

  return (
    <div className={className}>
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        aria-busy={busy}
        className="group flex w-full items-center gap-4 rounded-[18px] border border-border px-4 py-3.5 text-start outline-none transition-colors hover:bg-card focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-muted text-brand-gold">
          {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <Wand2 className="h-5 w-5" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold">{t("remover.title")}</span>
          <span className="line-clamp-2 block text-xs text-muted-foreground" aria-live="polite">
            {status ?? t("remover.desc")}
          </span>
        </span>
        <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
      </button>
      {stage === "separating" && (
        <p className="mt-1.5 px-1 text-[11px] leading-snug text-muted-foreground">
          {t("remover.leaveNote")}
        </p>
      )}
      <input
        ref={inputRef}
        type="file"
        accept={AUDIO_ACCEPT}
        className="hidden"
        tabIndex={-1}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void start(file);
        }}
      />

      {(finished.length > 0 || background.length > 0) && (
        <div className="mt-2 rounded-[18px] border border-border px-2 py-1.5">
          <p className="px-2 pb-1 pt-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            {t("remover.yours")}
          </p>
          <ul>
            {background.map((item) => (
              <li key={item.id} className="flex min-h-11 items-center gap-3 px-2">
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-sm">{item.title}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t("remover.inProgress")}
                </span>
              </li>
            ))}
            {finished.map((item) => (
              <li key={item.id} className="flex min-h-11 items-center gap-1">
                <button
                  type="button"
                  onClick={() => onReady(asBeat(item))}
                  disabled={busy}
                  aria-label={t("remover.sing", { title: item.title })}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-xl px-2 text-start outline-none transition-colors hover:bg-card focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                >
                  <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full bg-brand-gold/15 text-brand-gold">
                    <Play className="h-3.5 w-3.5 fill-current" />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm">{item.title}</span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground" dir="ltr">
                    {formatLength(item.durationSeconds)}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void remove(item)}
                  aria-label={t("remover.delete", { title: item.title })}
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-xl text-muted-foreground outline-none transition-colors hover:text-danger focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
