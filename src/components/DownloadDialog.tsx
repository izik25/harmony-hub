import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Check, Film, FileAudio, Loader2, Music2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { useCurrentUser } from "@/hooks/use-current-user";
import { purchaseExport } from "@/functions/export-audio";
import { renderCoverVideo } from "@/lib/video-synthesis";
import {
  buildMp3,
  buildWav,
  downloadBlob,
  fetchBlob,
  finishVideo,
  mediaDuration,
  safeFileName,
  timedProgress,
  videoExtension,
  type ExportFormat,
  type TrackMeta,
} from "@/lib/track-export";

/** Where the files come from: a published post, or Studio's live mix before publishing. */
export type DownloadSource = {
  meta: TrackMeta;
  /** The finished mix, and the URL it came from when there is one (to keep its format). */
  getAudio: (signal: AbortSignal) => Promise<{ blob: Blob; url?: string }>;
  /** "filmed": the singer's own video; "cover": the cover picture with the song under it. */
  videoKind: "filmed" | "cover";
  /** True when the video has to be played through to be made, taking about the song's length. */
  videoInRealTime: boolean;
  getVideo: (opts: {
    signal: AbortSignal;
    onProgress: (p: number) => void;
  }) => Promise<{ blob: Blob; url?: string }>;
  /** Seconds, for the size and wait estimates; unknown is fine. */
  durationSeconds?: number;
  /** Runs before any file is handed over (export-audio.ts's purchase, when downloads cost coins). */
  beforeDownload?: () => Promise<unknown>;
};

type Busy =
  | { stage: "preparing" }
  | { stage: "encoding"; progress: number }
  | { stage: "rendering"; progress: number };

/** Choose MP3, WAV or MP4 and get the file. Everything is made on the device. */
export function DownloadDialog({
  open,
  onOpenChange,
  source,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: DownloadSource | null;
}) {
  const { t } = useTranslation();
  const [format, setFormat] = useState<ExportFormat>("mp3");
  const [busy, setBusy] = useState<Busy | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Closing the window stops whatever is still being made.
  useEffect(() => {
    if (!open) abortRef.current?.abort();
  }, [open]);
  useEffect(() => () => abortRef.current?.abort(), []);

  const start = async () => {
    if (!source || busy) return;
    const controller = new AbortController();
    abortRef.current = controller;
    const { signal } = controller;
    const name = safeFileName(source.meta.title);
    setBusy({ stage: "preparing" });
    try {
      await source.beforeDownload?.();
      if (format === "mp4") {
        setBusy({ stage: "rendering", progress: 0 });
        const { blob, url } = await source.getVideo({
          signal,
          onProgress: (progress) => setBusy({ stage: "rendering", progress }),
        });
        const video = await finishVideo(blob);
        if (signal.aborted) return;
        downloadBlob(video, `${name}.${videoExtension(video, url)}`);
      } else {
        const { blob, url } = await source.getAudio(signal);
        if (signal.aborted) return;
        if (format === "mp3") {
          setBusy({ stage: "encoding", progress: 0 });
          const mp3 = await buildMp3(blob, source.meta, {
            signal,
            onProgress: (progress) => setBusy({ stage: "encoding", progress }),
          });
          if (signal.aborted) return;
          downloadBlob(mp3, `${name}.mp3`);
        } else {
          const wav = await buildWav(blob, url);
          if (signal.aborted) return;
          downloadBlob(wav, `${name}.wav`);
          // WAV has no place for a picture that players read: the cover comes beside it. A short
          // gap keeps the browser from blocking the second download as a popup.
          if (source.meta.coverUrl) {
            const cover = await fetchBlob(source.meta.coverUrl, signal).catch(() => null);
            await new Promise((r) => setTimeout(r, 400));
            if (cover && !signal.aborted) {
              const ext = /png/i.test(cover.type)
                ? "png"
                : /webp/i.test(cover.type)
                  ? "webp"
                  : "jpg";
              downloadBlob(cover, `${name} - cover.${ext}`);
            }
          }
        }
      }
      toast.success(t("download.done"));
      onOpenChange(false);
    } catch (e) {
      if (signal.aborted) return;
      console.error(e);
      toast.error(t("download.failed"));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setBusy(null);
    }
  };

  const cancel = () => {
    abortRef.current?.abort();
    setBusy(null);
  };

  const duration = source?.durationSeconds;
  const sizeMb = (bytesPerSecond: number) =>
    duration ? Math.max(1, Math.round((duration * bytesPerSecond) / 1_000_000)) : null;
  const options: {
    id: ExportFormat;
    icon: typeof Music2;
    label: string;
    desc: string;
    note: string | null;
  }[] = [
    {
      id: "mp3",
      icon: Music2,
      label: t("download.mp3"),
      desc: t("download.mp3Desc"),
      note: sizeMb(40_000) ? t("download.size", { size: sizeMb(40_000) }) : null,
    },
    {
      id: "wav",
      icon: FileAudio,
      label: t("download.wav"),
      desc: t("download.wavDesc"),
      note: sizeMb(176_400) ? t("download.size", { size: sizeMb(176_400) }) : null,
    },
    {
      id: "mp4",
      icon: Film,
      label: t("download.mp4"),
      desc:
        source?.videoKind === "filmed" ? t("download.mp4FilmedDesc") : t("download.mp4CoverDesc"),
      note:
        source?.videoInRealTime && duration
          ? t("download.realTime", { time: clock(duration) })
          : null,
    },
  ];

  const percent = busy && busy.stage !== "preparing" ? Math.round(busy.progress * 100) : null;
  const status =
    busy?.stage === "encoding"
      ? t("download.encoding", { percent })
      : busy?.stage === "rendering"
        ? t("download.rendering", { percent })
        : t("download.preparing");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(92dvh-var(--safe-top)-var(--safe-bottom))] gap-3 overflow-y-auto p-5">
        <DialogHeader className="pe-8">
          <DialogTitle>{t("download.title")}</DialogTitle>
          <DialogDescription>{t("download.hint")}</DialogDescription>
        </DialogHeader>

        <div role="radiogroup" aria-label={t("download.title")} className="space-y-2">
          {options.map((o) => {
            const selected = format === o.id;
            const Icon = o.icon;
            return (
              <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={!!busy}
                onClick={() => setFormat(o.id)}
                className={cn(
                  "press-scale flex w-full items-start gap-3 rounded-2xl border p-3 text-start transition-colors disabled:opacity-60",
                  selected
                    ? "border-brand-coral/70 bg-brand-coral/10"
                    : "border-border bg-[var(--surface-sunken)] hover:bg-card",
                )}
              >
                <span
                  className={cn(
                    "grid h-10 w-10 shrink-0 place-items-center rounded-full",
                    selected ? "bg-brand-coral text-white" : "bg-card text-muted-foreground",
                  )}
                >
                  <Icon className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="text-sm font-bold">{o.label}</span>
                    {o.note && <span className="text-[11px] text-muted-foreground">{o.note}</span>}
                  </span>
                  <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
                    {o.desc}
                  </span>
                </span>
                <span
                  aria-hidden
                  className={cn(
                    "mt-2 grid h-5 w-5 shrink-0 place-items-center rounded-full border",
                    selected ? "border-brand-coral bg-brand-coral text-white" : "border-border",
                  )}
                >
                  {selected && <Check className="h-3 w-3" />}
                </span>
              </button>
            );
          })}
        </div>

        {busy && (
          <div role="status" aria-live="polite" className="space-y-1.5 pt-1">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{status}</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-[var(--surface-sunken)]">
              <div
                className={cn(
                  "h-full rounded-full bg-brand-coral transition-[width] duration-300",
                  percent == null && "w-1/3 animate-pulse",
                )}
                style={percent != null ? { width: `${Math.max(3, percent)}%` } : undefined}
              />
            </div>
            {busy.stage === "rendering" && source?.videoInRealTime && (
              <p className="text-xs text-muted-foreground">{t("download.keepOpen")}</p>
            )}
          </div>
        )}

        <DialogFooter className="gap-2 sm:gap-2">
          <button
            type="button"
            onClick={busy ? cancel : () => onOpenChange(false)}
            className="press-scale h-11 rounded-full border border-border px-5 text-sm font-semibold"
          >
            {t("download.cancel")}
          </button>
          <button
            type="button"
            onClick={start}
            disabled={!source || !!busy}
            className="press-scale h-11 rounded-full bg-brand-coral px-6 text-sm font-bold text-white shadow-pop-coral disabled:opacity-50"
          >
            {t("download.start")}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function clock(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

type DownloadablePost = {
  title: string;
  songTitle?: string | null;
  audioUrl: string;
  videoUrl?: string | null;
  coverUrl: string;
  hue: number;
};

/** The download window for one of your published posts: its mix, and its video or, without one,
 * a video of its cover. */
export function PostDownloadDialog({
  open,
  onOpenChange,
  post,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  post: DownloadablePost | null | undefined;
}) {
  const { data: currentUser } = useCurrentUser();
  const [duration, setDuration] = useState<number | undefined>();
  const audioUrl = post?.audioUrl;
  useEffect(() => {
    if (!open || !audioUrl) return;
    let live = true;
    void mediaDuration(audioUrl).then((d) => live && setDuration(d));
    return () => {
      live = false;
    };
  }, [open, audioUrl]);

  const artist = currentUser?.name ?? "";
  const source = useMemo<DownloadSource | null>(() => {
    if (!post) return null;
    const title = post.songTitle || post.title;
    return {
      meta: { title, artist, coverUrl: post.coverUrl },
      getAudio: async (signal) => ({
        blob: await fetchBlob(post.audioUrl, signal),
        url: post.audioUrl,
      }),
      videoKind: post.videoUrl ? "filmed" : "cover",
      videoInRealTime: !post.videoUrl,
      getVideo: async ({ signal, onProgress }) => {
        if (post.videoUrl) {
          return { blob: await fetchBlob(post.videoUrl, signal), url: post.videoUrl };
        }
        const stop = timedProgress(duration, onProgress);
        try {
          const { blob } = await renderCoverVideo({
            audioUrl: post.audioUrl,
            coverUrl: post.coverUrl,
            title,
            hue: post.hue,
            signal,
          });
          return { blob };
        } finally {
          stop();
        }
      },
      durationSeconds: duration,
      beforeDownload: () => purchaseExport(),
    };
  }, [post, artist, duration]);

  return <DownloadDialog open={open} onOpenChange={onOpenChange} source={source} />;
}
