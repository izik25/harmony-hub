import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AnimatePresence, motion } from "framer-motion";
import {
  Layers,
  Mic,
  Square,
  Play,
  Pause,
  Check,
  X,
  Trash2,
  Volume2,
  VolumeX,
  Headphones,
  Loader2,
  AlertCircle,
} from "lucide-react";
import { saveDraftLayers } from "@/functions/posts";
import { smartUploadMedia } from "@/lib/blob-upload";
import { fetchMedia } from "@/lib/media-cache";
import { MIC_CONSTRAINTS, startLayerCapture, type LayerCapture } from "@/lib/layer-capture";
import { startLiveMonitor, type LiveMonitor } from "@/lib/live-monitor";
import { liveTuningFromMap, type LiveTuning } from "@/lib/live-voice-fx";
import { findHeadphones } from "@/lib/audio-output";
import {
  alignToLead,
  captureToTakeTimeline,
  placeLayer,
  processLayer,
  type ProcessedLayer,
} from "@/lib/vocal-layers";
import {
  defaultLayerMix,
  LAYER_KINDS,
  LAYER_VOLUME_MAX,
  MAX_LAYERS,
  type LayerKind,
  type VocalLayer,
} from "@/lib/vocal-layer-types";
import {
  outputLatencySeconds,
  removeLayerVoice,
  setLayerMix,
  setLayerVoice,
  type MixSettings,
  type RenderLayer,
  type VocalChain,
} from "@/lib/vocal-chain";
import { analyzePitchOffThread, type ScaleMap } from "@/lib/pitch-correct";
import { audioBufferToWavBlob } from "@/lib/wav-encoder";
import { translateServerError } from "@/lib/i18n";
import { ScrollSafeRange } from "@/components/ScrollSafeRange";
import { Segmented } from "@/components/Segmented";
import { LogoPulse } from "@/components/LogoPulse";
import { LiveFxPicker, useLiveFxPreference } from "@/components/LiveFxPicker";
import { LyricsPrompter } from "@/components/LyricsPad";
import type { Lyrics } from "@/lib/lyrics";

/** Seconds of the take played before the layer's start point, so the singer comes in on time. */
const PREROLL_SECONDS = 2;
const MIN_LAYER_SECONDS = 0.5;
const SAVE_DEBOUNCE_MS = 600;

export type LayerPhase = "idle" | "arming" | "recording" | "processing" | "review";
type LayerStatus = "loading" | "ready" | "failed";

/** Studio's playback, as the layer recorder drives it. */
export type LayerTransport = {
  /** Starts the take from `from` (stopping it first if it's playing); resolves to the context time
   * it starts at, or null when the take isn't loaded. */
  playFrom: (from: number) => Promise<number | null>;
  stop: () => void;
  seek: (position: number) => void;
  /** While a layer records, the take plays at normal speed whatever the Speed slider says — the
   * layer is sung to the take's own timeline. */
  setForceNormalSpeed: (on: boolean) => void;
  position: () => number;
};

const sourceKey = (layer: VocalLayer) => layer.url || `pending:${layer.id}`;
const mixOf = (layer: VocalLayer) => ({
  kind: layer.kind,
  volume: layer.volume,
  pan: layer.pan,
  muted: layer.muted,
});

/**
 * Vocal layers in Studio: the saved list, each one processed (vocal-layers.ts) and live on the
 * chain, and the record → review → keep flow for a new one. The take's chain is rebuilt whenever
 * its sources change (a Fix a Section save, the AI-cleaned vocal coming in), and every layer is put
 * back on the new one — processed once per recording and kept in memory, so that's only placement.
 */
export function useVocalLayers({
  draftId,
  initialLayers,
  chainRef,
  chainKey,
  ready,
  playing,
  mixRef,
  scaleMap,
  referenceA4,
  transport,
}: {
  draftId: string | undefined;
  initialLayers: VocalLayer[] | undefined;
  chainRef: MutableRefObject<VocalChain | null>;
  /** Changes every time a new chain finishes loading. */
  chainKey: number;
  ready: boolean;
  playing: boolean;
  mixRef: MutableRefObject<MixSettings>;
  scaleMap: ScaleMap | undefined;
  referenceA4: number;
  transport: LayerTransport;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [layers, setLayers] = useState<VocalLayer[]>([]);
  const [pending, setPending] = useState<VocalLayer | null>(null);
  const [status, setStatus] = useState<Record<string, LayerStatus>>({});
  const [phase, setPhase] = useState<LayerPhase>("idle");
  const [level, setLevel] = useState(0);
  const [recordFrom, setRecordFrom] = useState<number | null>(null);
  const [keeping, setKeeping] = useState(false);
  // Each layer's recorded length (seconds), for its span on the timeline.
  const [lengths, setLengths] = useState<Record<string, number>>({});

  const layersRef = useRef(layers);
  layersRef.current = layers;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const transportRef = useRef(transport);
  transportRef.current = transport;
  // Processed audio per recording (sourceKey), shared by every chain the take goes through.
  const processedRef = useRef(new Map<string, Promise<ProcessedLayer>>());
  // What each layer voice on the current chain was built from — a different source, start or chain
  // means it has to be placed again.
  const voiceKeysRef = useRef(new Map<string, string>());
  const recordingRef = useRef<{
    capture: LayerCapture;
    playStart: number;
    from: number;
    kind: LayerKind;
  } | null>(null);
  const pendingBlobRef = useRef<Blob | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const loadedForRef = useRef<string | undefined>(undefined);

  // The saved list, once per draft.
  useEffect(() => {
    if (!draftId || !initialLayers || loadedForRef.current === draftId) return;
    loadedForRef.current = draftId;
    setLayers(initialLayers);
  }, [draftId, initialLayers]);

  const scaleRef = useRef({ scaleMap, referenceA4 });
  scaleRef.current = { scaleMap, referenceA4 };
  const processedFor = useCallback(
    (layer: VocalLayer, blob?: Blob) => {
      const key = sourceKey(layer);
      let job = processedRef.current.get(key);
      if (!job) {
        const chain = chainRef.current;
        const sampleRate = chain?.player.buffer.sampleRate ?? 48000;
        job = (blob ? Promise.resolve(blob) : fetchMedia(layer.url)).then((b) =>
          processLayer(b, {
            sampleRate,
            startSeconds: layer.startSeconds,
            scaleMap: scaleRef.current.scaleMap,
            referenceA4: scaleRef.current.referenceA4,
          }),
        );
        job.catch(() => processedRef.current.delete(key));
        processedRef.current.set(key, job);
      }
      return job;
    },
    [chainRef],
  );

  // Keeps the chain's layer voices matching the list (plus a layer under review).
  useEffect(() => {
    const chain = chainRef.current;
    if (!ready || !chain) return;
    const wanted = pending ? [...layers, pending] : layers;
    const wantedIds = new Set(wanted.map((l) => l.id));
    for (const id of [...chain.layers.keys()]) {
      if (!wantedIds.has(id)) {
        removeLayerVoice(chain, id);
        voiceKeysRef.current.delete(id);
      }
    }
    const takeLength = chain.player.buffer.length;
    for (const layer of wanted) {
      const key = `${chainKey}|${sourceKey(layer)}|${layer.startSeconds}`;
      if (voiceKeysRef.current.get(layer.id) === key && chain.layers.has(layer.id)) {
        setLayerMix(chain, layer.id, mixOf(layer), mixRef.current);
        continue;
      }
      voiceKeysRef.current.set(layer.id, key);
      setStatus((s) =>
        s[layer.id] === "ready" && chain.layers.has(layer.id) ? s : { ...s, [layer.id]: "loading" },
      );
      processedFor(layer)
        .then(({ audio, trimDb }) => {
          if (chainRef.current !== chain || voiceKeysRef.current.get(layer.id) !== key) return;
          const current =
            layersRef.current.find((l) => l.id === layer.id) ??
            (pendingRef.current?.id === layer.id ? pendingRef.current : null);
          if (!current) return;
          setLayerVoice(
            chain,
            layer.id,
            placeLayer(audio, current.startSeconds, takeLength),
            mixOf(current),
            trimDb,
            mixRef.current,
          );
          setStatus((s) => ({ ...s, [layer.id]: "ready" }));
          setLengths((l) => ({ ...l, [layer.id]: audio.duration }));
        })
        .catch((err) => {
          console.error(err);
          if (voiceKeysRef.current.get(layer.id) === key) {
            setStatus((s) => ({ ...s, [layer.id]: "failed" }));
          }
        });
    }
  }, [ready, chainKey, layers, pending, chainRef, mixRef, processedFor]);

  const persist = useCallback(
    async (next: VocalLayer[]) => {
      if (!draftId) return;
      await saveDraftLayers({ data: { id: draftId, layers: next } });
      queryClient.setQueryData<{ vocalLayers?: VocalLayer[] }>(["draft", draftId], (old) =>
        old ? { ...old, vocalLayers: next } : old,
      );
    },
    [draftId, queryClient],
  );
  const scheduleSave = (next: VocalLayer[]) => {
    if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      persist(next).catch((e: Error) =>
        toast.error(t("layers.saveFailed"), { description: translateServerError(e.message) }),
      );
    }, SAVE_DEBOUNCE_MS);
  };
  useEffect(
    () => () => {
      if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current);
      recordingRef.current?.capture.cancel();
    },
    [],
  );

  const updateLayer = (
    id: string,
    patch: Partial<Pick<VocalLayer, "volume" | "pan" | "muted">>,
  ) => {
    if (pending?.id === id) {
      setPending({ ...pending, ...patch });
      return;
    }
    const next = layers.map((l) => (l.id === id ? { ...l, ...patch } : l));
    setLayers(next);
    scheduleSave(next);
  };

  const deleteLayer = (id: string) => {
    const next = layers.filter((l) => l.id !== id);
    const removed = layers.find((l) => l.id === id);
    setLayers(next);
    if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current);
    persist(next)
      .then(() => {
        if (removed) processedRef.current.delete(sourceKey(removed));
      })
      .catch((e: Error) => {
        toast.error(t("layers.saveFailed"), { description: translateServerError(e.message) });
        setLayers(
          layersRef.current.some((l) => l.id === id) || !removed
            ? layersRef.current
            : [...layersRef.current, removed],
        );
      });
  };

  // Hearing yourself while a layer records, through the same live monitor and voice effects as the
  // record page (live-monitor.ts) — only with headphones, where it can't feed back, and not when
  // the singer switched monitoring off there (the same stored choice).
  const [liveFx, setLiveFx] = useLiveFxPreference();
  const [headphones, setHeadphones] = useState(false);
  const [monitorAllowed, setMonitorAllowed] = useState(true);
  useEffect(() => {
    setMonitorAllowed(localStorage.getItem("hh:monitorEnabled") !== "0");
  }, []);
  const chooseLiveFx = (id: Parameters<typeof setLiveFx>[0]) => {
    setLiveFx(id);
    // Picking how your voice sounds means wanting to hear it.
    localStorage.setItem("hh:monitorEnabled", "1");
    setMonitorAllowed(true);
  };
  // Device names only show once the mic's been allowed, so this looks again when a recording has
  // the mic open.
  const micOpen = phase === "recording";
  useEffect(() => {
    let cancelled = false;
    const check = () =>
      findHeadphones().then((found) => {
        if (!cancelled) setHeadphones(!!found);
      });
    check();
    navigator.mediaDevices?.addEventListener?.("devicechange", check);
    return () => {
      cancelled = true;
      navigator.mediaDevices?.removeEventListener?.("devicechange", check);
    };
  }, [micOpen]);

  // The key the take was actually sung in relative to the playback's notes (a key change while
  // recording moves them) — measured once per draft from the lead, in the background, the same
  // fit Studio's own tuning uses. Until it's known the live tune aims at every semitone.
  const keyFitRef = useRef<{ draftId: string; shift: number | null } | null>(null);
  useEffect(() => {
    if (!ready || !headphones || !draftId || !scaleMap || keyFitRef.current?.draftId === draftId) {
      return;
    }
    const lead = chainRef.current?.player.buffer.get();
    if (!lead) return;
    const fit = { draftId, shift: null as number | null };
    keyFitRef.current = fit;
    analyzePitchOffThread(lead, scaleMap, referenceA4)
      .then((profile) => {
        fit.shift = profile.scaleFit ? profile.scaleFit.shift : null;
      })
      .catch(() => {});
  }, [ready, headphones, draftId, scaleMap, referenceA4, chainRef]);

  const monitorOn = (phase === "arming" || phase === "recording") && headphones && monitorAllowed;
  const monitorRef = useRef<LiveMonitor | null>(null);
  const liveFxRef = useRef(liveFx);
  liveFxRef.current = liveFx;
  const phaseNowRef = useRef(phase);
  phaseNowRef.current = phase;
  useEffect(() => {
    if (!monitorOn) return;
    let cancelled = false;
    let stream: MediaStream | undefined;
    let handle: LiveMonitor | undefined;
    let last = "";
    const tuningNow = (): LiveTuning => ({
      ...liveTuningFromMap(
        scaleRef.current.scaleMap,
        transportRef.current.position(),
        keyFitRef.current?.shift ?? null,
        scaleRef.current.referenceA4,
      ),
      // Pitch correction only while the song plays under the layer (see LiveTuning).
      idle: phaseNowRef.current !== "recording",
    });
    (async () => {
      const s = await navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS });
      if (cancelled) {
        s.getTracks().forEach((track) => track.stop());
        return;
      }
      stream = s;
      handle = startLiveMonitor(s, { fx: liveFxRef.current, tuning: tuningNow() });
      monitorRef.current = handle;
      handle.resume();
    })().catch(() => {}); // the monitor is optional: the layer records either way
    const id = window.setInterval(() => {
      const tuning = tuningNow();
      const key = `${tuning.a4}|${tuning.idle}|${tuning.pcs?.join() ?? "all"}`;
      if (key === last) return;
      last = key;
      handle?.setTuning(tuning);
    }, 400);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      if (monitorRef.current === handle) monitorRef.current = null;
      handle?.dispose();
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [monitorOn]);
  useEffect(() => {
    monitorRef.current?.setFx(liveFx);
  }, [liveFx]);

  const startRecording = async (kind: LayerKind) => {
    if (phase !== "idle" || !ready || layers.length >= MAX_LAYERS) return;
    const chain = chainRef.current;
    if (!chain) return;
    setPhase("arming");
    let capture: LayerCapture;
    try {
      capture = await startLayerCapture((peak) => setLevel(peak));
    } catch {
      toast.error(t("record.micDenied"));
      setPhase("idle");
      return;
    }
    const duration = chain.player.buffer.duration;
    const position = transportRef.current.position();
    const at = position >= duration - 1 ? 0 : position;
    const from = Math.max(0, at - PREROLL_SECONDS);
    transportRef.current.setForceNormalSpeed(true);
    const playStart = await transportRef.current.playFrom(from);
    if (playStart == null) {
      capture.cancel();
      transportRef.current.setForceNormalSpeed(false);
      setPhase("idle");
      return;
    }
    recordingRef.current = { capture, playStart, from, kind };
    setRecordFrom(from);
    setPhase("recording");
  };

  const cancelRecording = () => {
    const rec = recordingRef.current;
    recordingRef.current = null;
    rec?.capture.cancel();
    transportRef.current.stop();
    transportRef.current.setForceNormalSpeed(false);
    setLevel(0);
    setRecordFrom(null);
    setPhase("idle");
  };

  const stopRecording = async () => {
    const rec = recordingRef.current;
    const chain = chainRef.current;
    if (!rec || phase !== "recording") return;
    recordingRef.current = null;
    setPhase("processing");
    transportRef.current.stop();
    const outputLatency = outputLatencySeconds();
    const captured = await rec.capture.stop();
    transportRef.current.setForceNormalSpeed(false);
    setLevel(0);
    setRecordFrom(null);
    try {
      if (!captured || !chain) throw new Error("tooShort");
      const { data, startSeconds } = captureToTakeTimeline(captured, {
        playStart: rec.playStart,
        fromSeconds: rec.from,
        outputLatency,
      });
      if (data.length < MIN_LAYER_SECONDS * captured.sampleRate) throw new Error("tooShort");
      const raw = new AudioBuffer({
        length: data.length,
        numberOfChannels: 1,
        sampleRate: captured.sampleRate,
      });
      raw.copyToChannel(data, 0);
      const blob = audioBufferToWavBlob(raw, 16);
      const draftLayer: VocalLayer = {
        id: crypto.randomUUID(),
        url: "",
        kind: rec.kind,
        startSeconds,
        ...defaultLayerMix(rec.kind, layersRef.current),
        muted: false,
      };
      const processed = await processedFor(draftLayer, blob);
      // A double or harmony is sung to the same words as the lead: its syllables say exactly
      // where it belongs, whatever the latency measurement missed.
      let aligned = startSeconds;
      const lead = chain.player.buffer.get();
      if (rec.kind !== "adlib" && lead) {
        aligned += alignToLead(
          processed.audio.getChannelData(0),
          lead.getChannelData(0),
          startSeconds,
          processed.audio.sampleRate,
        );
      }
      pendingBlobRef.current = blob;
      setPending({ ...draftLayer, startSeconds: Math.round(aligned * 10000) / 10000 });
      transportRef.current.seek(Math.max(0, rec.from));
      setPhase("review");
    } catch (err) {
      if ((err as Error).message === "tooShort") toast.error(t("layers.tooShort"));
      else {
        console.error(err);
        toast.error(t("layers.processFailed"));
      }
      setPhase("idle");
    }
  };

  // The take reached its end (or was stopped some other way) while recording: that's the end of
  // the layer.
  useEffect(() => {
    if (phase === "recording" && !playing && recordingRef.current) void stopRecording();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, phase]);

  const previewPending = async () => {
    if (!pending) return;
    if (playing) {
      transportRef.current.stop();
      return;
    }
    await transportRef.current.playFrom(Math.max(0, pending.startSeconds - 0.5));
  };

  const discardPending = () => {
    transportRef.current.stop();
    if (pending) processedRef.current.delete(sourceKey(pending));
    pendingBlobRef.current = null;
    setPending(null);
    setPhase("idle");
  };

  const keepPending = async () => {
    const layer = pending;
    const blob = pendingBlobRef.current;
    if (!layer || !blob || !draftId) return;
    setKeeping(true);
    try {
      const { url } = await smartUploadMedia(blob, `layer-${Date.now()}.wav`);
      const kept: VocalLayer = { ...layer, url };
      const job = processedRef.current.get(sourceKey(layer));
      if (job) processedRef.current.set(url, job);
      // Same audio, same place — the voice already on the chain stays as it is.
      const key = voiceKeysRef.current.get(layer.id);
      if (key) voiceKeysRef.current.set(layer.id, `${chainKey}|${url}|${kept.startSeconds}`);
      const next = [...layersRef.current, kept];
      if (saveTimerRef.current != null) window.clearTimeout(saveTimerRef.current);
      await persist(next);
      processedRef.current.delete(sourceKey(layer));
      pendingBlobRef.current = null;
      setLayers(next);
      setPending(null);
      setPhase("idle");
      toast.success(t("layers.addedToast"));
    } catch (e) {
      toast.error(t("layers.saveFailed"), {
        description: translateServerError((e as Error).message),
      });
    } finally {
      setKeeping(false);
    }
  };

  /** The saved, ready layers as publish and AI mastering render them. */
  const renderLayers = (): RenderLayer[] => {
    const chain = chainRef.current;
    if (!chain) return [];
    return layers.flatMap((l) => {
      const voice = chain.layers.get(l.id);
      const buffer = voice?.player.loaded ? voice.player.buffer.get() : undefined;
      return voice && buffer ? [{ buffer, mix: mixOf(l), trimDb: voice.trimDb }] : [];
    });
  };

  const loading = layers.some((l) => status[l.id] === "loading");

  return {
    layers,
    pending,
    status,
    lengths,
    phase,
    level,
    recordFrom,
    keeping,
    loading,
    startRecording,
    stopRecording,
    cancelRecording,
    previewPending,
    discardPending,
    keepPending,
    updateLayer,
    deleteLayer,
    renderLayers,
    headphones,
    liveFx,
    chooseLiveFx,
  };
}

export type VocalLayersState = ReturnType<typeof useVocalLayers>;

function formatTime(s: number) {
  const v = Math.max(0, s);
  return `${String(Math.floor(v / 60)).padStart(2, "0")}:${String(Math.floor(v % 60)).padStart(2, "0")}`;
}

const KIND_STYLE: Record<LayerKind, { text: string; fill: string; chip: string }> = {
  double: { text: "text-brand-teal", fill: "bg-brand-teal", chip: "bg-brand-teal/15" },
  harmony: { text: "text-brand-indigo", fill: "bg-brand-indigo", chip: "bg-brand-indigo/25" },
  adlib: { text: "text-accent", fill: "bg-accent", chip: "bg-accent/15" },
};

const KIND_LABEL: Record<LayerKind, string> = {
  double: "layers.kindDouble",
  harmony: "layers.kindHarmony",
  adlib: "layers.kindAdlib",
};
const KIND_HINT: Record<LayerKind, string> = {
  double: "layers.kindDoubleHint",
  harmony: "layers.kindHarmonyHint",
  adlib: "layers.kindAdlibHint",
};

/** Where on the take a layer sings: its stretch of the timeline, lit in its kind's color. */
function LayerSpan({
  start,
  length,
  duration,
  kind,
  muted,
}: {
  start: number;
  length: number;
  duration: number;
  kind: LayerKind;
  muted: boolean;
}) {
  const from = duration > 0 ? Math.max(0, start / duration) : 0;
  const to = duration > 0 ? Math.min(1, (start + length) / duration) : 0;
  return (
    <div
      dir="ltr"
      className="relative h-1.5 w-full overflow-hidden rounded-full bg-[var(--surface-sunken)]"
    >
      <div
        className={`absolute inset-y-0 rounded-full ${KIND_STYLE[kind].fill} ${muted ? "opacity-30" : ""}`}
        style={{ left: `${from * 100}%`, width: `${Math.max(0.01, to - from) * 100}%` }}
      />
    </div>
  );
}

export function VocalLayersPanel({
  state,
  duration,
  currentTime,
  ready,
  playing,
  disabled,
  karaoke,
  lyrics,
  onLyricsChange,
}: {
  state: VocalLayersState;
  duration: number;
  currentTime: number;
  ready: boolean;
  playing: boolean;
  /** Another tool (Fix a Section) has the mic. */
  disabled: boolean;
  /** The karaoke video the take was sung over and where the take's 0 sits in it — shown muted
   * while a layer records, for the lyrics. */
  karaoke: { url: string; offsetSeconds: number } | null;
  /** A song of your own's words (LyricsPad.tsx), scrolled while a layer records — where a karaoke
   * take shows its video. */
  lyrics?: Lyrics | null;
  onLyricsChange?: (patch: Partial<Lyrics>) => void;
}) {
  const { t } = useTranslation();
  const [kind, setKind] = useState<LayerKind>("double");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const lyricsRef = useRef<HTMLVideoElement | null>(null);
  const { phase, layers, pending, lengths } = state;
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  const full = layers.length >= MAX_LAYERS;

  // The lyrics follow the take while a layer records.
  useEffect(() => {
    const video = lyricsRef.current;
    if (!video || !karaoke || phase !== "recording") {
      video?.pause();
      return;
    }
    const target = () => currentTimeRef.current + karaoke.offsetSeconds;
    video.currentTime = Math.max(0, target());
    video.play().catch(() => {});
    const id = window.setInterval(() => {
      if (Math.abs(video.currentTime - target()) > 0.25) video.currentTime = Math.max(0, target());
    }, 500);
    return () => window.clearInterval(id);
  }, [phase, karaoke]);

  const busy = phase !== "idle" && phase !== "review";
  const recordAt = currentTime >= duration - 1 ? 0 : currentTime;

  return (
    <section className="mt-3 rounded-[22px] border border-border bg-card p-4 shadow-pop">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-base">
          <span className="grid h-8 w-8 place-items-center rounded-lg bg-brand-teal/15 text-brand-teal">
            <Layers className="h-4 w-4" />
          </span>
          {t("layers.title")}
        </h2>
        <span dir="ltr" className="font-mono text-xs text-muted-foreground">
          {layers.length}/{MAX_LAYERS}
        </span>
      </div>
      <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{t("layers.desc")}</p>

      {layers.length > 0 && (
        <ul className="mt-3 list-group">
          {layers.map((layer) => {
            const n = layers.filter((l) => l.kind === layer.kind).indexOf(layer) + 1;
            const st = state.status[layer.id];
            return (
              <li key={layer.id} className="px-3 py-3">
                <div className="flex items-center gap-2">
                  <span
                    className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${KIND_STYLE[layer.kind].chip} ${KIND_STYLE[layer.kind].text}`}
                  >
                    {t(KIND_LABEL[layer.kind])} {n}
                  </span>
                  <div className="min-w-0 flex-1">
                    <LayerSpan
                      start={layer.startSeconds}
                      length={lengths[layer.id] ?? 0}
                      duration={duration}
                      kind={layer.kind}
                      muted={layer.muted}
                    />
                  </div>
                  {st === "loading" && (
                    <Loader2
                      className="h-4 w-4 shrink-0 animate-spin text-muted-foreground"
                      aria-label={t("layers.loading")}
                    />
                  )}
                  {st === "failed" && (
                    <AlertCircle
                      className="h-4 w-4 shrink-0 text-danger"
                      aria-label={t("layers.loadFailed")}
                    />
                  )}
                  <button
                    onClick={() => state.updateLayer(layer.id, { muted: !layer.muted })}
                    disabled={busy}
                    aria-label={t(layer.muted ? "layers.unmute" : "layers.mute")}
                    aria-pressed={layer.muted}
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-40"
                  >
                    {layer.muted ? (
                      <VolumeX className="h-4 w-4" />
                    ) : (
                      <Volume2 className="h-4 w-4" />
                    )}
                  </button>
                  <button
                    onClick={() => setConfirmDelete(layer.id)}
                    disabled={busy}
                    aria-label={t("layers.delete")}
                    className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-danger disabled:opacity-40"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
                {confirmDelete === layer.id ? (
                  <div className="mt-2 flex items-center gap-2 rounded-xl bg-[var(--surface-sunken)] p-2">
                    <span className="flex-1 ps-1 text-xs">{t("layers.deleteConfirm")}</span>
                    <button
                      onClick={() => setConfirmDelete(null)}
                      className="press-scale rounded-full border border-border px-3 py-1.5 text-xs font-semibold"
                    >
                      {t("layers.deleteNo")}
                    </button>
                    <button
                      onClick={() => {
                        setConfirmDelete(null);
                        state.deleteLayer(layer.id);
                      }}
                      className="press-scale rounded-full bg-destructive px-3 py-1.5 text-xs font-bold text-white"
                    >
                      {t("layers.deleteYes")}
                    </button>
                  </div>
                ) : (
                  <LayerControls
                    layer={layer}
                    disabled={busy}
                    onChange={(p) => state.updateLayer(layer.id, p)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!karaoke && lyrics && onLyricsChange && (phase === "arming" || phase === "recording") && (
        <LyricsPrompter
          lyrics={lyrics}
          onChange={onLyricsChange}
          getTime={() => currentTimeRef.current}
          live={phase === "recording"}
          variant="card"
          className="mt-3 h-64 rounded-xl bg-[var(--surface-sunken)] pb-2 pt-1"
        />
      )}

      {karaoke && (
        <video
          ref={lyricsRef}
          src={karaoke.url}
          muted
          playsInline
          preload="metadata"
          className={
            phase === "recording"
              ? "mt-3 aspect-video w-full rounded-xl bg-black object-contain"
              : "hidden"
          }
        />
      )}

      <AnimatePresence mode="wait" initial={false}>
        {(phase === "idle" || phase === "arming") && (
          <motion.div
            key="add"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            {full ? (
              <p className="mt-3 text-xs text-muted-foreground">{t("layers.full")}</p>
            ) : (
              <>
                <Segmented
                  className="mt-4"
                  value={kind}
                  onChange={setKind}
                  ariaLabel={t("layers.kindLabel")}
                  options={LAYER_KINDS.map((k) => ({ value: k, label: t(KIND_LABEL[k]) }))}
                />
                <p className="mt-2 min-h-[2.5rem] text-xs leading-relaxed text-muted-foreground">
                  {t(KIND_HINT[kind])}
                </p>
                {state.headphones ? (
                  <div className="mt-2 flex flex-col gap-2">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <Headphones className="h-3.5 w-3.5 shrink-0 text-brand-teal" />
                      {t("liveFx.label")}
                    </p>
                    <LiveFxPicker
                      value={state.liveFx}
                      onChange={state.chooseLiveFx}
                      variant="card"
                    />
                  </div>
                ) : (
                  <p className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Headphones className="h-3.5 w-3.5 shrink-0 text-brand-teal" />
                    {t("layers.headphones")}
                  </p>
                )}
                <motion.button
                  onClick={() => state.startRecording(kind)}
                  disabled={!ready || disabled || phase === "arming"}
                  whileTap={{ scale: 0.97 }}
                  className="press-scale mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-brand-coral text-sm font-bold text-white shadow-pop-coral disabled:opacity-40"
                >
                  {phase === "arming" ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Mic className="h-4 w-4" />
                  )}
                  <span>
                    {t("layers.recordFrom", {
                      kind: t(KIND_LABEL[kind]),
                      time: formatTime(Math.max(0, recordAt - PREROLL_SECONDS)),
                    })}
                  </span>
                </motion.button>
              </>
            )}
          </motion.div>
        )}

        {phase === "recording" && (
          <motion.div
            key="recording"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="mt-4 flex flex-col items-center gap-3"
          >
            <span className="flex items-center gap-1.5 rounded-full bg-destructive/10 px-3 py-1 text-xs font-bold text-danger">
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full animate-ring-pulse rounded-full bg-destructive" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-destructive" />
              </span>
              {t("layers.recording")}{" "}
              <bdi dir="ltr" className="font-mono">
                {formatTime(currentTime)}
              </bdi>
            </span>
            {/* The mic's level, so a silent or clipping mic shows before the layer is wasted. */}
            <div
              dir="ltr"
              className="h-1.5 w-40 overflow-hidden rounded-full bg-[var(--surface-sunken)]"
              aria-hidden
            >
              <div
                className={`h-full rounded-full transition-[width] duration-75 ${state.level > 0.9 ? "bg-destructive" : "bg-brand-teal"}`}
                style={{ width: `${Math.min(100, Math.sqrt(state.level) * 100)}%` }}
              />
            </div>
            <div className="flex items-center gap-4">
              <button
                onClick={state.cancelRecording}
                aria-label={t("layers.cancel")}
                className="grid h-11 w-11 place-items-center rounded-full border border-border text-muted-foreground"
              >
                <X className="h-4 w-4" />
              </button>
              <motion.button
                onClick={() => void state.stopRecording()}
                whileTap={{ scale: 0.92 }}
                aria-label={t("layers.stop")}
                className="grid h-14 w-14 place-items-center rounded-full bg-brand-coral text-white shadow-pop-coral"
              >
                <Square className="h-5 w-5 fill-current" />
              </motion.button>
              <span className="h-11 w-11" aria-hidden />
            </div>
          </motion.div>
        )}

        {phase === "processing" && (
          <motion.div
            key="processing"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="mt-4 flex flex-col items-center gap-2 py-3"
          >
            <LogoPulse label={t("layers.processing")} size={44} />
          </motion.div>
        )}

        {phase === "review" && pending && (
          <motion.div
            key="review"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="mt-4"
          >
            <div className="rounded-2xl border border-[var(--hairline-strong)] bg-[var(--surface-sunken)] p-3">
              <div className="flex items-center gap-2">
                <span
                  className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold ${KIND_STYLE[pending.kind].chip} ${KIND_STYLE[pending.kind].text}`}
                >
                  {t(KIND_LABEL[pending.kind])}
                </span>
                <p className="flex-1 text-xs text-muted-foreground">{t("layers.reviewTitle")}</p>
                <button
                  onClick={() => void state.previewPending()}
                  aria-label={playing ? t("common.pause") : t("record.previewPlay")}
                  className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-foreground text-background"
                >
                  {playing ? (
                    <Pause className="h-4 w-4 fill-current" />
                  ) : (
                    <Play className="h-4 w-4 translate-x-px fill-current" />
                  )}
                </button>
              </div>
              <div className="mt-3">
                <LayerSpan
                  start={pending.startSeconds}
                  length={lengths[pending.id] ?? 0}
                  duration={duration}
                  kind={pending.kind}
                  muted={pending.muted}
                />
              </div>
              <LayerControls
                layer={pending}
                disabled={state.keeping}
                onChange={(p) => state.updateLayer(pending.id, p)}
              />
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                onClick={state.discardPending}
                disabled={state.keeping}
                className="press-scale rounded-full border border-border bg-card px-3 py-2.5 text-sm font-semibold disabled:opacity-50"
              >
                {t("layers.discard")}
              </button>
              <button
                onClick={() => void state.keepPending()}
                disabled={state.keeping}
                className="press-scale flex items-center justify-center gap-1.5 rounded-full bg-brand-coral px-3 py-2.5 text-sm font-bold text-white shadow-pop-coral disabled:opacity-50"
              >
                {state.keeping ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Check className="h-4 w-4" />
                )}
                {t("layers.keep")}
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

/** A layer's level and its place between the speakers. */
function LayerControls({
  layer,
  disabled,
  onChange,
}: {
  layer: VocalLayer;
  disabled: boolean;
  onChange: (patch: Partial<Pick<VocalLayer, "volume" | "pan">>) => void;
}) {
  const { t } = useTranslation();
  const panText =
    layer.pan === 0
      ? t("layers.panCenter")
      : `${layer.pan < 0 ? t("layers.panLeft") : t("layers.panRight")} ${Math.abs(layer.pan)}`;
  return (
    <div className="mt-2 grid grid-cols-2 gap-x-4">
      <div>
        <div className="flex justify-between text-xs">
          <span>{t("layers.volume")}</span>
          <span dir="ltr" className="font-mono tabular-nums text-accent">
            {layer.volume}%
          </span>
        </div>
        <ScrollSafeRange
          value={layer.volume}
          min={0}
          max={LAYER_VOLUME_MAX}
          onChange={(v) => onChange({ volume: v })}
          disabled={disabled}
          ariaLabel={t("layers.volume")}
          ariaValueText={`${layer.volume}%`}
          className="h-9"
          trackClassName="h-1.5"
        />
      </div>
      <div>
        <div className="flex justify-between text-xs">
          <span>{t("layers.pan")}</span>
          <span className="font-mono tabular-nums text-accent">{panText}</span>
        </div>
        {/* Left is left on every screen: the stereo field doesn't mirror in RTL. */}
        <div dir="ltr">
          <ScrollSafeRange
            value={layer.pan}
            min={-100}
            max={100}
            step={5}
            onChange={(v) => onChange({ pan: v })}
            disabled={disabled}
            ariaLabel={t("layers.pan")}
            ariaValueText={panText}
            className="h-9"
            trackClassName="h-1.5"
          />
        </div>
      </div>
    </div>
  );
}
