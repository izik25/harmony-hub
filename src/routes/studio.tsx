import { createFileRoute, Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import {
  Sliders,
  SlidersHorizontal,
  Palette,
  Layers,
  Scissors,
  ScrollText,
  Trophy,
  Wand2,
  Send,
  Download,
  Play,
  Pause,
  Loader2,
  Sparkles,
  Check,
  ChevronRight,
  Image as ImageIcon,
  X,
  Mic,
  Upload,
} from "lucide-react";
import { DownloadDialog, type DownloadSource } from "@/components/DownloadDialog";
import { purchaseExport } from "@/functions/export-audio";
import { useCurrentUser } from "@/hooks/use-current-user";
import { fetchBlob, timedProgress } from "@/lib/track-export";
import { renderCoverVideo } from "@/lib/video-synthesis";
import { renderPerformanceVideo } from "@/lib/video-splice";
import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import * as Tone from "tone";
import { motion } from "framer-motion";
import { AppShell } from "@/components/AppShell";
import { TopBar } from "@/components/TopBar";
import { EmptyState } from "@/components/EmptyState";
import { ScrollSafeRange } from "@/components/ScrollSafeRange";
import { getDraft, saveDraftEdit, saveDraftStyle, updateDraftAudio } from "@/functions/posts";
import { getVocalCleanupStatus, startVocalCleanup } from "@/functions/vocal-cleanup";
import { smartUploadMedia } from "@/lib/blob-upload";
import { fetchMedia } from "@/lib/media-cache";
import {
  prepareStems,
  analyzeSignal,
  applyNoiseGate,
  noiseGateThresholdFor,
} from "@/lib/mix-recording";
import { learnFromBleed } from "@/lib/latency-calibration";
import {
  analyzePitchOffThread,
  applyPitchCorrectionOffThread,
  type PitchStrength,
  type ScaleMap,
} from "@/lib/pitch-correct";
import { applyStyle, isVocalStyle, styleTuning, type VocalStyle } from "@/lib/vocal-styles";
import { analyzeSong, measureLoudness, momentaryLoudness, NOTE_NAMES } from "@/lib/song-analysis";
import { applyVocalPrep } from "@/lib/vocal-prep";
import {
  applyMix,
  buildChain,
  DEFAULT_MIX,
  disposeChain,
  outputLatencySeconds,
  renderMix,
  seekChain,
  setThrowEnvelope,
  startChain,
  stopChain,
  type MixSettings,
  type VocalChain,
} from "@/lib/vocal-chain";
import {
  pitchStrengthFor,
  planLevels,
  planProcessing,
  REVERB_PROBE,
  reverbSendFor,
  startingBalance,
  TARGET_LUFS,
  type ReportLine,
} from "@/lib/auto-master";
import { audioBufferToWavBlob } from "@/lib/wav-encoder";
import { translateServerError } from "@/lib/i18n";
import { FixSectionEditor } from "@/components/FixSectionEditor";
import { CoverImagePicker } from "@/components/CoverImagePicker";
import {
  KIND_LABEL,
  useVocalLayers,
  VocalLayersPanel,
  type LayerTransport,
} from "@/components/VocalLayers";
import {
  StudioDesk,
  type DeskLane,
  type DeskTool,
  type DeskToolButton,
} from "@/components/StudioDesk";
import { PostCoverBg } from "@/components/PostCoverBg";
import type { LayerKind } from "@/lib/vocal-layer-types";
import { VocalStylePicker } from "@/components/VocalStylePicker";
import { TakeEditor } from "@/components/TakeEditor";
import { StudioDoor } from "@/components/StudioDoor";
import { LyricsCard, LyricsEditor, useDraftLyrics } from "@/components/LyricsPad";
import { hasLyrics } from "@/lib/lyrics";
import { ScalePicker } from "@/components/ScalePicker";
import { isScaleChoice, scaleOf, type ScaleChoice, type ScaleMode } from "@/lib/scale-choice";
import {
  MAX_VOCAL_OFFSET_MS,
  normalizeTakeEdit,
  shiftedBacking,
  trimRange,
  trimRender,
  type TakeEdit,
} from "@/lib/take-edit";

interface StudioSearch {
  draftId?: string;
  /** 1 = Studio, the editing view (Fix a Section, layers, trim & timing, the manual mix);
   * otherwise the clean screen: mastering, style and publish. Drafts open straight into it. */
  edit?: 1;
}

// Flat brand colors rotated across the decorative waveform bars — same idiom as the equalizer
// bars on the landing page — so the strip reads as a lively flat-color equalizer instead of the
// old neon rainbow gradient sweep.
const WAVE_BARS = 72;

/** Bars per row in Studio's arrangement. */
const LANE_BARS = 96;
const lanePeakCache = new WeakMap<AudioBuffer, { seconds: number; peaks: number[] }>();
/** Peaks of a buffer laid on the take's timeline, 0..seconds, LANE_BARS of them — a backing that
 * runs past the take or a layer shorter than it lands where it actually plays. Cached per
 * buffer: the arrangement re-renders on every tick. */
function lanePeaks(buf: AudioBuffer | null | undefined, seconds: number): number[] | null {
  if (!buf || seconds <= 0) return null;
  const hit = lanePeakCache.get(buf);
  if (hit && hit.seconds === seconds) return hit.peaks;
  const data = buf.getChannelData(0);
  const perBar = (seconds * buf.sampleRate) / LANE_BARS;
  const peaks: number[] = [];
  for (let b = 0; b < LANE_BARS; b++) {
    let max = 0;
    const from = Math.floor(b * perBar);
    const to = Math.min(data.length, Math.floor((b + 1) * perBar));
    for (let i = from; i < to; i += 16) {
      const v = Math.abs(data[i]);
      if (v > max) max = v;
    }
    peaks.push(max);
  }
  const top = Math.max(...peaks, 1e-6);
  const result = peaks.map((p) => p / top);
  lanePeakCache.set(buf, { seconds, peaks: result });
  return result;
}

const KIND_TONE: Record<LayerKind, DeskLane["tone"]> = {
  double: "teal",
  harmony: "indigo",
  adlib: "gold",
};

/** Peak amplitude per bucket, normalised to the loudest bucket (0..1). */
function computePeaks(buf: AudioBuffer, bars: number): number[] {
  const data = buf.getChannelData(0);
  const size = Math.max(1, Math.floor(data.length / bars));
  const peaks: number[] = [];
  for (let b = 0; b < bars; b++) {
    let max = 0;
    const end = Math.min(data.length, (b + 1) * size);
    // Stride through the bucket: exact peaks don't matter at this resolution, speed does.
    for (let i = b * size; i < end; i += 16) {
      const v = Math.abs(data[i]);
      if (v > max) max = v;
    }
    peaks.push(max);
  }
  const top = Math.max(...peaks, 1e-6);
  return peaks.map((p) => p / top);
}

// Sample peak, not RMS — vocal takes routinely have a 10dB+ crest factor, so loudness alone says
// nothing about how hard a gain change would hit the limiter.
function peakDbOf(buffer: AudioBuffer): number {
  let peak = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      const abs = Math.abs(data[i]);
      if (abs > peak) peak = abs;
    }
  }
  return peak > 0 ? 20 * Math.log10(peak) : -100;
}

// peakDbOf for what actually reaches the limiter once the vocal and backing stems are summed at
// their current levels — the vocal's own peak alone says nothing about the headroom left after
// the backing track lands on top of it. Per channel, like the stereo export.
function peakDbOfMix(
  vocal: AudioBuffer,
  vocalLevel: number,
  backing: AudioBuffer | null,
  backingLevel: number,
): number {
  if (!backing) return peakDbOf(vocal) + 20 * Math.log10(vocalLevel || 1e-6);
  let peak = 0;
  for (let ch = 0; ch < 2; ch++) {
    const v = vocal.getChannelData(Math.min(ch, vocal.numberOfChannels - 1));
    const b = backing.getChannelData(Math.min(ch, backing.numberOfChannels - 1));
    const n = Math.min(v.length, b.length);
    for (let i = 0; i < n; i++) {
      const abs = Math.abs(v[i] * vocalLevel + b[i] * backingLevel);
      if (abs > peak) peak = abs;
    }
  }
  return peak > 0 ? 20 * Math.log10(peak) : -100;
}

function formatTime(s: number) {
  const m = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(Math.floor(s % 60)).padStart(2, "0");
  return `${m}:${ss}`;
}

export const Route = createFileRoute("/studio")({
  validateSearch: (search: Record<string, unknown>): StudioSearch => ({
    draftId: typeof search.draftId === "string" ? search.draftId : undefined,
    edit: search.edit === 1 || search.edit === "1" ? 1 : undefined,
  }),
  component: StudioPage,
});

type DraftDTO = Awaited<ReturnType<typeof getDraft>>;

/** Under this many cents a playback's tuning is left at A440: nobody hears the difference, and it
 * keeps a marginal measurement from moving anything. */
const MIN_TUNING_CENTS = 3;

/**
 * The notes of the playback this take was sung over (stored per karaoke track, song-scale.ts),
 * moved onto the take's own timeline: take second 0 was sung against the playback at the point
 * the take started in it, heard late by the record latency. Undefined for an original song, an
 * upload, or a track not measured yet — tuned to the nearest semitone then.
 */
function takeScaleMap(draft: DraftDTO | undefined, vocalOffsetMs = 0): ScaleMap | undefined {
  const song = draft?.trackScale;
  if (!song) return undefined;
  // A voice nudged later (take-edit.ts) has the music running that much earlier under it.
  const lead =
    draft.backingStartOffsetSeconds - draft.recordLatencyMs / 1000 + vocalOffsetMs / 1000;
  // Sung over the playback in another key (the record page's key change): its notes move with it.
  const key = draft.backingPitchSemitones ?? 0;
  return song.sections.map(([start, scale]) => ({
    start: start - lead,
    scale: key === 0 ? scale : scale.map((pc) => (((pc + key) % 12) + 12) % 12),
  }));
}

/** The playback's own A4 as stored with its notes — 440 when not stored or within
 * MIN_TUNING_CENTS. */
function storedReferenceA4(draft: DraftDTO | undefined): number {
  const cents = draft?.trackScale?.tuningCents ?? 0;
  return Math.abs(cents) >= MIN_TUNING_CENTS ? 440 * 2 ** (cents / 1200) : 440;
}

/** What the chain plays: separate vocal/backing stems when the draft has its raw take, or just the
 * already-mixed audioUrl (uploaded files, drafts from before stems existed) as the "vocal". */
type Sources = {
  vocalUrl: string;
  backingUrl: string | null;
  stems: boolean;
  /** The vocal is the Replicate-cleaned take (functions/vocal-cleanup.ts), not the raw one. */
  cleanVocal: boolean;
};

type MasterStage = "idle" | "analyzing" | "tuning" | "mastering" | "verifying" | "done";
const MASTER_STEPS = ["analyzing", "tuning", "mastering", "verifying"] as const;
const MASTER_STEP_LABELS: Record<(typeof MASTER_STEPS)[number], string> = {
  analyzing: "studio.stageAnalyze",
  tuning: "studio.stageTune",
  mastering: "studio.stageMaster",
  verifying: "studio.stageVerify",
};

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const channelsOf = (buffer: AudioBuffer) =>
  Array.from({ length: buffer.numberOfChannels }, (_, ch) => buffer.getChannelData(ch));
/** Every send off — the dry processed voice AI mastering measures each send against. */
const NO_SENDS = { reverb: 0, delay: 0, width: 0, throws: 0 } satisfies Partial<MixSettings>;

/** Loudness as it's actually heard on two speakers — a mono buffer plays in both. */
function loudnessOf(buffer: AudioBuffer) {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, ch) =>
    buffer.getChannelData(ch),
  );
  return measureLoudness(
    channels.length === 1 ? [channels[0], channels[0]] : channels,
    buffer.sampleRate,
  );
}

/** Momentary loudness every 100ms (see momentaryLoudness), as heard — a mono buffer in both. */
function momentaryOf(buffer: AudioBuffer) {
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, ch) =>
    buffer.getChannelData(ch),
  );
  return momentaryLoudness(
    channels.length === 1 ? [channels[0], channels[0]] : channels,
    buffer.sampleRate,
  );
}

function StudioPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const search = Route.useSearch();
  const draftId = search.draftId;

  // Strength (0-100) of the pitch correction baked into the loaded buffer — the real engine in
  // pitch-correct.ts (per-note correction + PSOLA resynthesis). Dragging the slider bakes it in a
  // beat after it stops moving (see runPitchCorrection) rather than live, since per-note pitch
  // tracking can't run inside a live Web Audio graph. AI mastering sets it too.
  const [autotune, setA] = useState(0);
  // A key picked by hand for the autotune (ScalePicker), kept on this phone per draft; null = the
  // playback's own notes (takeScaleMap).
  const [scaleChoice, setScaleChoice] = useState<ScaleChoice>(null);
  const scaleChoiceRef = useRef<ScaleChoice>(null);
  // The key mastering's analysis heard, for a song with none stored.
  const [detectedKey, setDetectedKey] = useState<{ tonic: number; mode: ScaleMode } | null>(null);
  // Every other knob — see MixSettings in vocal-chain.ts. Live: changes apply to the chain as you
  // drag, and publish renders exactly these values.
  const [mix, setMix] = useState<MixSettings>(DEFAULT_MIX);
  const setMixValue =
    <K extends keyof MixSettings>(key: K) =>
    (value: MixSettings[K]) =>
      setMix((m) => ({ ...m, [key]: value }));
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [cleanupDescOpen, setCleanupDescOpen] = useState(false);
  // Whether AI mastering's noise gate is baked into the loaded buffer — runPitchCorrection
  // re-applies it after restoring the original, since gating changes what pitch detection sees.
  const gateAppliedRef = useRef(false);
  // Whether AI mastering's vocal prep (phrase riding + breath softening, vocal-prep.ts) is baked
  // in — like the gate, re-applied after every rebuild from the original, after pitch correction
  // (it rides the level of what's actually heard).
  const prepAppliedRef = useRef(false);
  // The backing track's own A4 (stored with the playback's notes, or analyzeSong's tuningCents) —
  // notes are tuned to the music, not to a standard the music may not be at.
  const referenceA4Ref = useRef(440);
  // The playback's notes on this take's timeline (takeScaleMap) — what every tuning pass aims at.
  const scaleMapRef = useRef<ScaleMap | undefined>(undefined);
  const [fixSectionOpen, setFixSectionOpen] = useState(false);
  // Bumped each time a freshly built chain finishes loading — vocal layers go back onto it.
  const [chainKey, setChainKey] = useState(0);
  // While a vocal layer records, the take plays at normal speed whatever the Speed slider says
  // (see VocalLayers.tsx's LayerTransport).
  const forceNormalSpeedRef = useRef(false);
  // Whether the "replace video with a cover image" picker is expanded — see replaceCoverMutation.
  const [replacingCover, setReplacingCover] = useState(false);

  const chainRef = useRef<VocalChain | null>(null);
  // The camera take's own video, when present — muted, and driven entirely by the Tone chain's
  // play/pause/seek below rather than its own <audio> track, so the take reads as one finished
  // video+audio product on one shared timeline instead of two separate, unsynced players (a plain
  // video with its own controls sitting above an unrelated audio scrubber).
  const draftVideoRef = useRef<HTMLVideoElement | null>(null);
  // Playback position bookkeeping for the scrubber — Tone.Player has no native currentTime/
  // timeupdate the way <audio> does, so position is hand-tracked: positionRef is the source of
  // truth (in buffer seconds), advanced each animation frame by the AudioContext's own elapsed
  // time scaled by the live playback rate, and written to directly on seek so dragging and
  // playback never fight. audioClockRef is the context time positionRef is accounted up to — set
  // to the scheduled start on play/seek, so the position only moves once the stems actually do.
  const positionRef = useRef(0);
  const durationRef = useRef(0);
  const audioClockRef = useRef<number | null>(null);
  // Context time the stems (re)start at, until the camera video has been started to match them —
  // see tick. null once it's running.
  const heardFromRef = useRef<number | null>(null);
  const rafIdRef = useRef<number | null>(null);
  // Untouched copy of the currently-loaded take's channel data, captured once right after decode
  // (see the load effect below) — every destructive pass (runPitchCorrection, applyMaster)
  // restores from this first, so repeated adjustments always derive fresh from the same clean
  // source instead of compounding correction on top of correction.
  const originalChannelsRef = useRef<Float32Array[] | null>(null);
  // Debounce handle for committing the Autotune slider's drag into the buffer — see
  // runPitchCorrection and the comment by the autotune state above.
  const autotuneCommitTimer = useRef<number | null>(null);
  // Pitch correction runs on a worker (see applyPitchCorrectionOffThread). Every new pass — a
  // newer slider value, AI mastering, a different take — bumps this, so an older pass still in
  // flight is dropped instead of landing on top; pitchPendingRef is the newest one, awaited by
  // publish so the upload never misses a correction that's still being computed.
  const pitchRunRef = useRef(0);
  const pitchPendingRef = useRef<Promise<unknown> | null>(null);
  // What the chain is playing — see the stems effect below. null while stems are being prepared.
  const [sources, setSources] = useState<Sources | null>(null);
  const stems = sources?.stems ?? false;
  // The take's real envelope (vocal stem), drawn as the player's waveform.
  const [wavePeaks, setWavePeaks] = useState<number[] | null>(null);
  // Mirrors the settings without being a dependency of the chain-(re)build effect below — a Fix a
  // Section save swaps the stems and rebuilds the chain, which should keep the current settings.
  const mixRef = useRef<MixSettings>(mix);
  useEffect(() => {
    mixRef.current = mix;
  });

  // Restores the currently-loaded buffer to the untouched take before (re-)applying destructive
  // correction — see originalChannelsRef above.
  const restoreOriginalBuffer = (buffer: AudioBuffer) => {
    const original = originalChannelsRef.current;
    if (!original) return;
    for (let ch = 0; ch < buffer.numberOfChannels && ch < original.length; ch++) {
      buffer.getChannelData(ch).set(original[ch]);
    }
  };

  // The real "autotune" engine (pitch-correct.ts), shared by the manual slider and AI Mastering —
  // always restores the clean original first (see restoreOriginalBuffer) so this is idempotent
  // regardless of how many times or in what order it's called, reapplies the noise gate if one was
  // already baked in (gating changes the signal pitch-correction analyzes, so order matters), then
  // applies pitch correction at the given strength.
  const runPitchCorrection = (strength: number) => {
    const chain = chainRef.current;
    const buffer = chain?.player.buffer.get();
    if (!chain || !buffer || !originalChannelsRef.current) return;
    const run = ++pitchRunRef.current;
    restoreOriginalBuffer(buffer);
    if (gateAppliedRef.current) {
      applyNoiseGate(buffer, noiseGateThresholdFor(analyzeSignal(buffer)));
    }
    const clamped = Math.min(1, Math.max(0, strength));
    const current = () => run === pitchRunRef.current && chainRef.current === chain;
    const prep = () => {
      if (prepAppliedRef.current) applyVocalPrep(channelsOf(buffer), buffer.sampleRate);
    };
    if (clamped > 0) {
      pitchPendingRef.current = applyPitchCorrectionOffThread(
        buffer,
        clamped,
        scaleMapRef.current,
        referenceA4Ref.current,
        current,
      ).then((used) => {
        if (used != null && current()) prep();
        return used;
      });
    } else {
      prep();
    }
  };

  // Autotune slider onChange: keeps the number responsive while dragging, but only bakes the
  // (relatively costly, and audibly disruptive mid-drag) correction pass in ~300ms after the user
  // stops moving it, not on every intermediate value.
  const handleAutotuneChange = (n: number) => {
    setA(n);
    if (autotuneCommitTimer.current != null) window.clearTimeout(autotuneCommitTimer.current);
    autotuneCommitTimer.current = window.setTimeout(() => runPitchCorrection(n / 100), 300);
  };

  // What every tuning pass aims at: the key picked by hand, or the playback's own notes.
  const effectiveScaleMap = (vocalOffsetMs: number): ScaleMap | undefined => {
    const choice = scaleChoiceRef.current;
    return choice ? [{ start: 0, scale: scaleOf(choice) }] : takeScaleMap(draft, vocalOffsetMs);
  };
  const pickScale = (choice: ScaleChoice) => {
    setScaleChoice(choice);
    scaleChoiceRef.current = choice;
    if (draftId) {
      try {
        if (choice) localStorage.setItem(`hh:scale:${draftId}`, JSON.stringify(choice));
        else localStorage.removeItem(`hh:scale:${draftId}`);
      } catch {
        // Storage full or blocked: the pick still holds for this visit.
      }
    }
    scaleMapRef.current = effectiveScaleMap(editRef.current.vocalOffsetMs);
    // Re-tuned to the new key at the strength already set.
    if (autotune > 0) runPitchCorrection(autotune / 100);
  };

  const { data: draft } = useQuery({
    queryKey: ["draft", draftId],
    queryFn: () => getDraft({ data: { id: draftId! } }),
    enabled: !!draftId,
  });
  // The lyrics pad (lyrics.ts) — for a song of your own; a karaoke take has its lyrics in the
  // video. They scroll in front of the singer while a layer records or a section is fixed.
  const [lyrics, updateLyrics] = useDraftLyrics(draftId, draft?.lyrics);
  const [lyricsEditorOpen, setLyricsEditorOpen] = useState(false);
  const [downloadOpen, setDownloadOpen] = useState(false);
  const { data: currentUser } = useCurrentUser();
  const ownSong = !!draft && !draft.karaokeTrackId;
  const prompterLyrics = ownSong && hasLyrics(lyrics) ? lyrics : null;
  // The saved style, once per draft (a pick made here since is already in styleRef).
  const styleLoadedForRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!draft || styleLoadedForRef.current === draft.id) return;
    styleLoadedForRef.current = draft.id;
    const saved = isVocalStyle(draft.vocalStyle) ? draft.vocalStyle : "natural";
    setVocalStyle(saved);
    styleRef.current = saved;
    let savedScale: ScaleChoice = null;
    try {
      const raw = JSON.parse(localStorage.getItem(`hh:scale:${draft.id}`) ?? "null");
      savedScale = isScaleChoice(raw) ? raw : null;
    } catch {
      // A broken entry is just no pick.
    }
    setScaleChoice(savedScale);
    scaleChoiceRef.current = savedScale;
    if (savedScale) scaleMapRef.current = [{ start: 0, scale: scaleOf(savedScale) }];
    const savedEdit = normalizeTakeEdit(draft);
    setEdit(savedEdit);
    editRef.current = savedEdit;
  }, [draft]);

  const stopTicking = () => {
    if (rafIdRef.current != null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    audioClockRef.current = null;
    heardFromRef.current = null;
  };

  // Playing/ticking state is managed entirely from here rather than Tone.Player's `onstop`
  // callback — that callback also fires as a side effect of a seek's stop-and-restart (Web Audio
  // has no live-seek primitive), which would otherwise be indistinguishable from a real stop and
  // kill the tick loop mid-scrub.
  const tick = () => {
    const now = Tone.getContext().currentTime;
    const rate = forceNormalSpeedRef.current ? 1 : mixRef.current.speed / 100;
    const from = audioClockRef.current ?? now;
    if (now > from) {
      positionRef.current = Math.min(
        positionRef.current + (now - from) * rate,
        durationRef.current,
      );
      audioClockRef.current = now;
    }
    setCurrentTime(positionRef.current);
    // The camera video follows what's actually coming out of the speaker — the stems' position
    // minus the output latency — rather than running on its own clock: started only once the
    // stems are audible, hard-seeked on a big jump, and steered by playback rate on small drift
    // so lips and voice stay together without the picture stuttering.
    const video = draftVideoRef.current;
    if (video) {
      const latency = outputLatencySeconds();
      const heard = Math.max(0, positionRef.current - latency * rate);
      const heardFrom = heardFromRef.current;
      if (heardFrom != null) {
        if (now >= heardFrom + latency) {
          heardFromRef.current = null;
          video.currentTime = heard;
          video.play().catch(() => {});
        }
      } else if (video.paused && !video.seeking && !video.ended && video.readyState >= 2) {
        // A fresh element (the picture moved between the clean screen and Studio) joins in.
        video.currentTime = heard;
        video.play().catch(() => {});
      } else if (!video.paused && !video.seeking) {
        const drift = video.currentTime - heard;
        if (Math.abs(drift) > 0.3) {
          video.currentTime = heard;
        } else {
          const steer = Math.abs(drift) > 0.02 ? clamp(1 - drift * 2, 0.9, 1.1) : 1;
          video.playbackRate = rate * steer;
        }
      }
    }
    const stopAt = trimPlaybackRef.current
      ? trimRange(editRef.current, durationRef.current).end
      : durationRef.current;
    if (positionRef.current >= stopAt) {
      if (chainRef.current) stopChain(chainRef.current);
      video?.pause();
      setPlaying(false);
      stopTicking();
      return;
    }
    rafIdRef.current = requestAnimationFrame(tick);
  };

  // Re-derives the vocal and backing stems from the raw take (prepareStems) instead of loading the
  // pre-mixed audioUrl, so every knob below processes the voice alone and the backing comes back
  // in clean underneath it — and drafts recorded before the bleed-delay alignment existed get it
  // retroactively, since it's measured fresh from the raw take every time. The vocal stem is
  // rendered at unity gain; the Mix Balance sliders apply the actual levels live. Drafts with no
  // raw take (uploads) — or a raw take that fails to process — fall back to the mixed file.
  //
  // AI Vocal Cleanup (functions/vocal-cleanup.ts) swaps in the model-cleaned take as the vocal
  // source once it exists — on by default, with the toggle there for an honest before/after.
  const cleanupStatus = useQuery({
    queryKey: ["vocalCleanup", draftId],
    queryFn: () => getVocalCleanupStatus({ data: { draftId: draftId! } }),
    enabled: !!draftId && !!draft?.rawVocalUrl,
    refetchInterval: (query) => (query.state.data?.status === "processing" ? 4000 : false),
  });
  // "AI Cleanup & Mastering" is one action: the take goes to Replicate first, and once the cleaned
  // vocal is loaded into the chain applyMaster runs on it automatically (see the load effect
  // below). This flag is what tells that load "the user just asked for this — announce it", and
  // is mirrored into a ref because the load effect's promise outlives the render that started it.
  const [awaitingMaster, setAwaitingMasterState] = useState(false);
  // Where the mastering half is — shown step by step, with the analysis's real progress.
  const [masterStage, setMasterStage] = useState<MasterStage>("idle");
  const [analysisProgress, setAnalysisProgress] = useState(0);
  // What the analysis found and what was changed because of it, one line each.
  const [masterReport, setMasterReport] = useState<string[]>([]);
  // The vocal style the take is finished in (vocal-styles.ts), saved with the draft.
  const [vocalStyle, setVocalStyle] = useState<VocalStyle>("natural");
  const styleRef = useRef<VocalStyle>("natural");
  const [styleBusy, setStyleBusy] = useState(false);
  // What mastering measured on the current chain — kept so a style change only re-finishes the
  // mix (re-tuning first when the tuning differs) instead of analyzing the song all over again.
  const masteredRef = useRef<{
    chain: VocalChain;
    /** Mastering's settings, sends included, before any style. */
    spaced: MixSettings;
    /** Mastering's own tuning choice, and what's baked into the buffer now. */
    strength: PitchStrength;
    applied: PitchStrength;
    density: number;
    backingBuffer: AudioBuffer | null;
    /** The report up to the style, balance and loudness lines. */
    lines: ReportLine[];
    /** The take's pitch before tuning, to rewrite the tuning line when a style re-tunes. */
    pitch: Awaited<ReturnType<typeof analyzePitchOffThread>>;
    scaleMap: ScaleMap | undefined;
    referenceA4: number;
  } | null>(null);
  const [mastered, setMastered] = useState(false);
  // Hand edits to the take's timing (take-edit.ts), saved with the draft.
  const [edit, setEdit] = useState<TakeEdit>({ vocalOffsetMs: 0, trimStartMs: 0, trimEndMs: 0 });
  const editRef = useRef(edit);
  // The backing as prepareStems aligned it — what the voice nudge shifts from.
  const alignedBackingRef = useRef<AudioBuffer | null>(null);
  // Plain playback stops at the trim's end; the layer recorder plays the whole take.
  const trimPlaybackRef = useRef(false);
  const editSaveTimer = useRef<number | null>(null);
  // Bumped per mastering run and per take load, so a run that's still analyzing when the take
  // changes (or a newer run starts) drops its result instead of applying it to the wrong buffer.
  const masterRunRef = useRef(0);
  const awaitingMasterRef = useRef(false);
  const setAwaitingMaster = (v: boolean) => {
    awaitingMasterRef.current = v;
    setAwaitingMasterState(v);
  };
  // Why the cleanup couldn't start (not configured, out of credits…), kept on screen. There's
  // deliberately no silent fallback to mastering the raw take: that made a cleanup that never
  // reached Replicate look exactly like one that had.
  const [cleanupError, setCleanupError] = useState("");
  // Wall-clock time since the cleanup was sent, ticking while it's in flight.
  const [cleanupStartedAt, setCleanupStartedAt] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const cleanupMutation = useMutation({
    mutationFn: () => startVocalCleanup({ data: { draftId: draftId! } }),
    onMutate: () => {
      setCleanupError("");
      setCleanupStartedAt(Date.now());
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["vocalCleanup", draftId] }),
    onError: (e: Error) => {
      setAwaitingMaster(false);
      setCleanupError(translateServerError(e.message));
    },
  });
  const cleanupState = cleanupStatus.data?.status;
  useEffect(() => {
    if (cleanupState === "failed") setAwaitingMaster(false);
  }, [cleanupState]);
  useEffect(() => {
    if (cleanupState !== "processing" && !cleanupMutation.isPending) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [cleanupState, cleanupMutation.isPending]);
  // Evidence the take really went through Replicate: the job id and the GPU time Replicate
  // reported, from the poll that collected the result.
  const replicateProof =
    cleanupStatus.data?.status === "succeeded" && "predictionId" in cleanupStatus.data
      ? cleanupStatus.data
      : null;
  const cleanVocalUrl =
    cleanupStatus.data?.status === "succeeded"
      ? cleanupStatus.data.cleanVocalUrl
      : (draft?.cleanVocalUrl ?? "");
  const [useCleanVocal, setUseCleanVocal] = useState(true);
  const activeCleanVocalUrl = useCleanVocal ? cleanVocalUrl : "";
  const stemSourceKey = draft
    ? draft.rawVocalUrl
      ? `stems|${draft.rawVocalUrl}|${activeCleanVocalUrl}|${draft.backingTrackUrl ?? ""}|${draft.backingStartOffsetSeconds ?? 0}|${draft.backingPitchSemitones ?? 0}`
      : `mix|${draft.audioUrl ?? ""}`
    : null;
  useEffect(() => {
    if (!draft || !stemSourceKey) return;
    let cancelled = false;
    const objectUrls: string[] = [];
    const fallback = (): Sources | null =>
      draft.audioUrl
        ? { vocalUrl: draft.audioUrl, backingUrl: null, stems: false, cleanVocal: false }
        : null;
    setSources(null);
    setReady(false);
    if (!draft.rawVocalUrl) {
      setSources(fallback());
      return;
    }
    (async () => {
      const [raw, clean] = await Promise.all([
        // Straight from memory when Studio was opened right after recording (media-cache.ts).
        fetchMedia(draft.rawVocalUrl!),
        activeCleanVocalUrl ? fetchMedia(activeCleanVocalUrl) : undefined,
      ]);
      const { vocal, backing, bleedSeconds } = await prepareStems(
        raw,
        draft.backingTrackUrl || undefined,
        {
          backingStartOffsetSeconds: draft.backingStartOffsetSeconds,
          recordLatencySeconds: draft.recordLatencyMs / 1000,
          backingPitchSemitones: draft.backingPitchSemitones,
          finish: false,
        },
        clean,
      );
      // The bleed placed the backing exactly: what this phone's measurement missed on that take
      // corrects its next takes, the ones with no bleed to go by (latency-calibration.ts).
      if (bleedSeconds != null) learnFromBleed(draft.rawVocalUrl!, bleedSeconds);
      const toUrl = (buffer: AudioBuffer) => {
        const url = URL.createObjectURL(audioBufferToWavBlob(buffer));
        objectUrls.push(url);
        return url;
      };
      const next = { vocalUrl: toUrl(vocal), backingUrl: backing ? toUrl(backing) : null };
      if (!cancelled) setSources({ ...next, stems: true, cleanVocal: !!clean });
    })().catch((err) => {
      console.error(err);
      if (!cancelled) setSources(fallback());
    });
    return () => {
      cancelled = true;
      for (const url of objectUrls) URL.revokeObjectURL(url);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stemSourceKey]);

  useEffect(() => {
    if (!sources) return;
    let disposed = false;
    stopTicking();
    setPlaying(false);
    positionRef.current = 0;
    setCurrentTime(0);
    if (draftVideoRef.current) {
      draftVideoRef.current.pause();
      draftVideoRef.current.currentTime = 0;
    }
    const chain = buildChain();
    chainRef.current = chain;
    gateAppliedRef.current = false;
    prepAppliedRef.current = false;
    referenceA4Ref.current = storedReferenceA4(draft);
    scaleMapRef.current = effectiveScaleMap(editRef.current.vocalOffsetMs);
    alignedBackingRef.current = null;
    masterRunRef.current++;
    setMasterStage("idle");
    setMasterReport([]);
    originalChannelsRef.current = null;
    setMix((m) => ({ ...m, gainDb: 0 }));
    mixRef.current = { ...mixRef.current, gainDb: 0 };
    setA(0);
    setReady(false);
    const loadWithRetry = async (player: Tone.Player, url: string, attempts = 4): Promise<void> => {
      for (let i = 0; i < attempts; i++) {
        try {
          await player.load(url);
          return;
        } catch (err) {
          if (i === attempts - 1) throw err;
          await new Promise((r) => setTimeout(r, 400));
        }
      }
    };
    Promise.all([
      loadWithRetry(chain.player, sources.vocalUrl),
      sources.backingUrl ? loadWithRetry(chain.backingPlayer, sources.backingUrl) : null,
    ])
      .then(() => {
        if (disposed) return;
        const aligned = sources.backingUrl ? (chain.backingPlayer.buffer.get() ?? null) : null;
        alignedBackingRef.current = aligned;
        if (aligned && sources.stems && editRef.current.vocalOffsetMs !== 0) {
          chain.backingPlayer.buffer = new Tone.ToneAudioBuffer(
            shiftedBacking(aligned, editRef.current.vocalOffsetMs),
          );
        }
        const buf = chain.player.buffer.get();
        if (buf) {
          originalChannelsRef.current = Array.from({ length: buf.numberOfChannels }, (_, ch) =>
            buf.getChannelData(ch).slice(),
          );
          setWavePeaks(computePeaks(buf, WAVE_BARS));
          setThrowEnvelope(chain, buf);
        }
        // Gain staging: the take's loud passages to −18 dBFS before the chain (see vocal-chain.ts).
        const inputTrimDb = buf
          ? Math.round(clamp(-18 - analyzeSignal(buf).vocalLevelDb, -24, 24) * 10) / 10
          : 0;
        // Opening balance, measured: the voice clearly over the playback (see startingBalance).
        const backingBuf = sources.backingUrl ? chain.backingPlayer.buffer.get() : undefined;
        const balance =
          buf && backingBuf && sources.stems
            ? startingBalance(momentaryOf(buf), momentaryOf(backingBuf))
            : {};
        mixRef.current = { ...mixRef.current, inputTrimDb, ...balance };
        setMix((m) => ({ ...m, inputTrimDb, ...balance }));
        applyMix(chain, mixRef.current, sources.stems);
        const dur = chain.player.buffer.duration || 0;
        durationRef.current = dur;
        setDuration(dur);
        setChainKey((k) => k + 1);
        setReady(true);
        // A cleaned vocal is never handed over raw: our own analysis decides gate, EQ,
        // compression, reverb, vocal/playback balance and loudness on top of it right away, so
        // the user lands on a finished track. Manual Mastering can still override any of it.
        // Also runs when a requested cleanup couldn't load as stems and fell back to the mix —
        // the user still asked for a mastered track.
        if (sources.cleanVocal || awaitingMasterRef.current) {
          applyMasterRef.current({ announce: awaitingMasterRef.current });
          setAwaitingMaster(false);
        }
      })
      .catch((err) => {
        if (!disposed) toast.error(t("studio.couldNotLoad"));
        setAwaitingMaster(false);
        console.error(err);
      });
    return () => {
      disposed = true;
      stopTicking();
      if (autotuneCommitTimer.current != null) {
        window.clearTimeout(autotuneCommitTimer.current);
        autotuneCommitTimer.current = null;
      }
      // The next chain only exists once the next stems are ready — until then, nothing (slider
      // effects, AI Mastering, play) should touch this disposed one.
      if (chainRef.current === chain) chainRef.current = null;
      disposeChain(chain);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources]);

  useEffect(() => {
    if (!chainRef.current) return;
    const speed = forceNormalSpeedRef.current ? 100 : mix.speed;
    applyMix(chainRef.current, { ...mix, speed }, stems);
    if (draftVideoRef.current) draftVideoRef.current.playbackRate = speed / 100;
  }, [mix, stems]);

  const togglePlay = async () => {
    const chain = chainRef.current;
    if (!chain || !ready) return;
    await Tone.start();
    const video = draftVideoRef.current;
    if (playing) {
      stopChain(chain);
      video?.pause();
      setPlaying(false);
      stopTicking();
    } else {
      // Playback is the finished song: from the trim's start, to its end.
      const { start, end } = trimRange(editRef.current, durationRef.current);
      if (positionRef.current < start || positionRef.current >= end - 0.05) {
        positionRef.current = start;
        setCurrentTime(start);
      }
      trimPlaybackRef.current = true;
      const at = startChain(chain, positionRef.current);
      audioClockRef.current = at;
      heardFromRef.current = at;
      // Held paused at the start point until the stems are audible — tick starts it.
      if (video) video.currentTime = positionRef.current;
      setPlaying(true);
      rafIdRef.current = requestAnimationFrame(tick);
    }
  };

  // Lets the scrubber move playback to any point without restarting from the top — the whole
  // point being that after tweaking a slider or re-recording a section, you can jump straight
  // back to that spot instead of listening through the entire take again. Seeks the video (when
  // present) to the same point so it never falls out of sync with the audio being dragged.
  const handleSeek = (value: number) => {
    const chain = chainRef.current;
    if (!chain || !ready) return;
    const clamped = Math.min(Math.max(value, 0), durationRef.current);
    positionRef.current = clamped;
    setCurrentTime(clamped);
    const video = draftVideoRef.current;
    if (playing) {
      const at = seekChain(chain, clamped);
      audioClockRef.current = at;
      heardFromRef.current = at;
      // Waits at the new spot for the stems to get there, same as on play — see tick.
      video?.pause();
    }
    if (video) video.currentTime = clamped;
  };

  const playingRef = useRef(playing);
  playingRef.current = playing;
  const stopPlayback = () => {
    const chain = chainRef.current;
    if (chain) stopChain(chain);
    draftVideoRef.current?.pause();
    setPlaying(false);
    stopTicking();
  };
  // Trim & timing (TakeEditor): every change lands at once in what's heard, and is saved with the
  // draft a moment after the last one.
  const saveEdit = (next: TakeEdit) => {
    setEdit(next);
    editRef.current = next;
    if (editSaveTimer.current != null) window.clearTimeout(editSaveTimer.current);
    if (!draftId) return;
    editSaveTimer.current = window.setTimeout(() => {
      editSaveTimer.current = null;
      saveDraftEdit({ data: { id: draftId, edit: next } })
        .then((saved) =>
          queryClient.setQueryData<DraftDTO>(["draft", draftId], (old) =>
            old ? { ...old, ...saved } : old,
          ),
        )
        .catch((e: Error) => toast.error(translateServerError(e.message)));
    }, 600);
  };
  const setVocalOffset = (ms: number) => {
    const vocalOffsetMs = clamp(ms, -MAX_VOCAL_OFFSET_MS, MAX_VOCAL_OFFSET_MS);
    saveEdit({ ...editRef.current, vocalOffsetMs });
    // Tuning aims at the music's notes, which move with it.
    scaleMapRef.current = effectiveScaleMap(vocalOffsetMs);
    const chain = chainRef.current;
    const aligned = alignedBackingRef.current;
    if (!chain || !aligned) return;
    chain.backingPlayer.buffer = new Tone.ToneAudioBuffer(
      vocalOffsetMs === 0 ? aligned : shiftedBacking(aligned, vocalOffsetMs),
    );
    // A playing source keeps the buffer it started with — restart it where it is.
    if (playingRef.current) handleSeek(positionRef.current);
  };
  const setTrim = (start: number, end: number) => {
    const atEnd = end >= durationRef.current - 0.05;
    saveEdit({
      ...editRef.current,
      trimStartMs: Math.round(start * 1000),
      trimEndMs: atEnd ? 0 : Math.round(end * 1000),
    });
  };
  const previewFrom = async (from: number) => {
    const chain = chainRef.current;
    if (!chain || !ready) return;
    await Tone.start();
    if (playingRef.current) stopPlayback();
    const clamped = Math.min(Math.max(from, 0), durationRef.current);
    positionRef.current = clamped;
    setCurrentTime(clamped);
    trimPlaybackRef.current = true;
    const at = startChain(chain, clamped);
    audioClockRef.current = at;
    heardFromRef.current = at;
    const video = draftVideoRef.current;
    if (video) {
      video.pause();
      video.currentTime = clamped;
    }
    setPlaying(true);
    rafIdRef.current = requestAnimationFrame(tick);
  };

  const layerTransport: LayerTransport = {
    playFrom: async (from) => {
      const chain = chainRef.current;
      if (!chain || !ready) return null;
      await Tone.start();
      if (playingRef.current) stopPlayback();
      trimPlaybackRef.current = false;
      const clamped = Math.min(Math.max(from, 0), durationRef.current);
      positionRef.current = clamped;
      setCurrentTime(clamped);
      const at = startChain(chain, clamped);
      audioClockRef.current = at;
      heardFromRef.current = at;
      const video = draftVideoRef.current;
      if (video) {
        video.pause();
        video.currentTime = clamped;
      }
      setPlaying(true);
      rafIdRef.current = requestAnimationFrame(tick);
      return at;
    },
    stop: () => {
      if (playingRef.current) stopPlayback();
    },
    seek: (position) => handleSeek(position),
    setForceNormalSpeed: (on) => {
      forceNormalSpeedRef.current = on;
      const chain = chainRef.current;
      if (!chain) return;
      const speed = on ? 100 : mixRef.current.speed;
      applyMix(chain, { ...mixRef.current, speed }, stems);
      if (draftVideoRef.current) draftVideoRef.current.playbackRate = speed / 100;
    },
    position: () => positionRef.current,
  };
  const vocalLayers = useVocalLayers({
    draftId,
    initialLayers: draft?.vocalLayers,
    chainRef,
    chainKey,
    ready,
    playing,
    mixRef,
    scaleMap: scaleChoice ? [{ start: 0, scale: scaleOf(scaleChoice) }] : takeScaleMap(draft),
    referenceA4: storedReferenceA4(draft),
    transport: layerTransport,
  });
  // A layer being recorded or prepared owns playback (and the mic) until it's done.
  const layerBusy = vocalLayers.phase !== "idle" && vocalLayers.phase !== "review";

  // Studio — the editing view — is this same screen with the hands-on tools in place of
  // mastering and publish: one take, one player and one audio chain, so nothing reloads going in
  // or out. It's its own history entry, so the phone's back gesture leaves it.
  const editing = !!draftId && search.edit === 1;
  const enteredStudioHereRef = useRef(false);
  // The tool open under Studio's arrangement (StudioDesk), picked from the floating rail.
  const [activeTool, setActiveTool] = useState<DeskTool | null>(null);
  const openStudio = (tool?: DeskTool) => {
    if (!draftId) return;
    enteredStudioHereRef.current = true;
    if (tool) pickToolRef.current(tool);
    navigate({ to: "/studio", search: { draftId, edit: 1 } });
  };
  const closeStudio = () => {
    if (!draftId) return;
    if (enteredStudioHereRef.current) {
      enteredStudioHereRef.current = false;
      router.history.back();
    } else {
      // Came straight in from Drafts: the clean screen takes Studio's place in history.
      navigate({ to: "/studio", search: { draftId }, replace: true });
    }
  };
  const editingRef = useRef(editing);
  useEffect(() => {
    if (editingRef.current === editing) return;
    editingRef.current = editing;
    window.scrollTo({ top: 0 });
    if (editing) return;
    // Left by the back gesture mid-edit: a fix being set up or a layer being sung is dropped, as
    // a back out of it would. A layer already recorded keeps waiting (the Studio card says so).
    enteredStudioHereRef.current = false;
    setFixSectionOpen(false);
    setActiveTool(null);
    if (vocalLayers.phase === "arming" || vocalLayers.phase === "recording")
      vocalLayers.cancelRecording();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing]);

  useEffect(() => {
    if (vocalLayers.phase !== "idle") setActiveTool("layers");
  }, [vocalLayers.phase]);

  // The picture in Studio is a new element: it starts where the take is, not at 0.
  const attachDeskVideo = useCallback((el: HTMLVideoElement | null) => {
    draftVideoRef.current = el;
    if (el) el.currentTime = positionRef.current;
  }, []);

  // Stops the main preview before opening Fix a Section — two audio sources (this one plus its
  // own internal <audio> for the raw vocal) shouldn't ever play at once — and hands it the
  // scrubber's current position so the fix's start marker is already sitting where you were
  // listening instead of at 0.
  const openFixSection = () => {
    const chain = chainRef.current;
    if (chain && playing) {
      stopChain(chain);
      draftVideoRef.current?.pause();
      setPlaying(false);
      stopTicking();
    }
    setFixSectionOpen(true);
  };

  const pickTool = (tool: DeskTool | null) => {
    if (tool === "fix") openFixSection();
    else if (activeTool === "fix") setFixSectionOpen(false);
    setActiveTool(tool);
  };
  const pickToolRef = useRef(pickTool);
  pickToolRef.current = pickTool;

  // Publish renders the live buffers — gated and pitch-corrected exactly as heard — through the
  // same chain settings, so what you hear in Studio is what gets uploaded.
  const renderProcessed = async (): Promise<Blob> => {
    const chain = chainRef.current;
    const vocal = chain?.player.buffer.get();
    if (!chain || !ready || !vocal) throw new Error(t("studio.loadTrackFirst"));
    // A slider correction still computing on the worker should be in what gets published.
    await pitchPendingRef.current;
    const backing = chain.backingPlayer.loaded ? (chain.backingPlayer.buffer.get() ?? null) : null;
    try {
      const render = await renderMix(vocal, backing, mix, stems, {
        layers: vocalLayers.renderLayers(),
      });
      return audioBufferToWavBlob(
        trimRender(render, editRef.current, vocal.duration, mix.speed / 100),
        16,
      );
    } catch {
      throw new Error(t("studio.exportFailed"));
    }
  };

  const publishMutation = useMutation({
    mutationFn: async (forCompetition: boolean) => {
      if (!draftId) throw new Error(t("studio.nothingToPublish"));
      // A trim made a moment ago is saved first — the publish screen cuts a camera video by it.
      if (editSaveTimer.current != null) {
        window.clearTimeout(editSaveTimer.current);
        editSaveTimer.current = null;
        const saved = await saveDraftEdit({ data: { id: draftId, edit: editRef.current } });
        queryClient.setQueryData<DraftDTO>(["draft", draftId], (old) =>
          old ? { ...old, ...saved } : old,
        );
      }
      const blob = await renderProcessed();
      const { url } = await smartUploadMedia(blob, `studio-${Date.now()}.wav`);
      await updateDraftAudio({ data: { id: draftId, audioUrl: url } });
      return { id: draftId, forCompetition };
    },
    onSuccess: ({ id, forCompetition }) =>
      navigate({
        to: "/upload",
        search: forCompetition ? { draftId: id, forCompetition: 1 } : { draftId: id },
      }),
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });

  // Swaps a camera take's performance video for a still cover image (AI-generated or manually
  // uploaded) — or for a different video, mirroring the publish screen's own cover picker, which
  // accepts either. Doesn't touch audioUrl/rawVocalUrl, so DSP/Mastering/Fix a Section keep
  // working on the same underlying take either way.
  const replaceCoverMutation = useMutation({
    mutationFn: async (result: { url: string; isVideo: boolean }) => {
      if (!draftId || !draft?.audioUrl) throw new Error(t("studio.nothingToPublish"));
      await updateDraftAudio({
        data: {
          id: draftId,
          audioUrl: draft.audioUrl,
          videoUrl: result.isVideo ? result.url : "",
          coverUrl: result.isVideo ? draft.coverUrl : result.url,
        },
      });
      return result;
    },
    onSuccess: (result) => {
      queryClient.setQueryData<DraftDTO>(["draft", draftId], (old) =>
        old
          ? {
              ...old,
              videoUrl: result.isVideo ? result.url : "",
              coverUrl: result.isVideo ? old.coverUrl : result.url,
            }
          : old,
      );
      setReplacingCover(false);
      toast.success(t("studio.coverReplacedToast"));
    },
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });

  // The tuning line of the report: how far off the notes were, and where tuning left them.
  const pitchFixedLine = (
    before: Awaited<ReturnType<typeof analyzePitchOffThread>>,
    used: { average: number; low: number; high: number },
    after: Awaited<ReturnType<typeof analyzePitchOffThread>>,
  ): ReportLine => {
    const low = Math.round(used.low * 100);
    const high = Math.round(used.high * 100);
    return {
      key: "studio.reportPitchFixed",
      values: {
        off: before.offNotes,
        notes: before.noteCount,
        before: Math.round(before.avgAbsCents),
        after: Math.round(after.avgAbsCents),
        pct: Math.round(used.average * 100),
        range: low === high ? `${low}%` : `${low}%-${high}%`,
        offPct: Math.round(before.offRatio * 100),
      },
    };
  };

  // The end of mastering, shared with a style change: the style leans mastering's settings, then
  // the balance against the backing and the loudness are measured on the result — so a style
  // never comes out louder or quieter than the natural mix. `dryRender`: the processed voice
  // rendered dry, when it's already at hand for these settings.
  const finishMix = async ({
    buffer,
    backingBuffer,
    base,
    style,
    density,
    dryRender: renderedDry,
    stale,
  }: {
    buffer: AudioBuffer;
    backingBuffer: AudioBuffer | null;
    base: MixSettings;
    style: VocalStyle;
    density: number;
    dryRender?: AudioBuffer;
    stale: () => boolean;
  }): Promise<{ final: MixSettings; lines: ReportLine[] } | null> => {
    const styled = applyStyle(base, style);
    const lines: ReportLine[] = [];
    if (style !== "natural") {
      lines.push({ key: "studio.reportStyle", values: { style: t(`styles.${style}`) } });
    }
    const dryRender =
      style === "natural" && renderedDry
        ? renderedDry
        : await renderMix(buffer, null, { ...styled, ...NO_SENDS, vocalVolume: 100 }, false);
    if (stale()) return null;
    const vocalLufs = loudnessOf(dryRender).lufs;
    const backingLufs = backingBuffer ? loudnessOf(backingBuffer).lufs : null;
    const { settings: leveled, gapDb } = planLevels({
      vocalLufs,
      backingLufs,
      density,
      base: styled,
      mixPeakDbAt: (vl, bl) => peakDbOfMix(dryRender, vl, backingBuffer, bl),
    });
    if (gapDb != null) {
      lines.push({
        key: "studio.reportBalance",
        values: {
          db: gapDb.toFixed(1),
          arrangement: t(density >= 0.6 ? "studio.reportDense" : "studio.reportSparse"),
        },
      });
    }

    // Final check: the whole mix, rendered and measured. The limiter shaves a little off any
    // estimate, so one correction pass lands it — boosts capped at +2dB so the fix never comes
    // from pushing the limiter harder.
    // Measured with the vocal layers in: they add to the loudness the limiter sees.
    const layers = vocalLayers.renderLayers();
    let final = leveled;
    let measured = loudnessOf(await renderMix(buffer, backingBuffer, final, stems, { layers }));
    if (stale()) return null;
    const miss = TARGET_LUFS - measured.lufs;
    if (Math.abs(miss) > 0.5) {
      final = {
        ...final,
        gainDb: Math.round(clamp(final.gainDb + Math.min(miss, 2), -12, 9) * 10) / 10,
      };
      measured = loudnessOf(await renderMix(buffer, backingBuffer, final, stems, { layers }));
      if (stale()) return null;
    }
    lines.push({
      key: "studio.reportLoudnessFinal",
      values: { lufs: measured.lufs.toFixed(1), peak: measured.peakDb.toFixed(1) },
    });
    return { final, lines };
  };

  // AI mastering, run on the cleaned take: measure the song, retune the voice, set each stage of
  // the vocal chain from what was measured (planProcessing — standard engineering ranges, placed
  // by the analysis), then render the result and measure it: balance and loudness come from that
  // render, and a final render checks the mix actually lands on the streaming target. Every
  // decision becomes a line in masterReport.
  const applyMaster = async ({ announce }: { announce: boolean }) => {
    const chain = chainRef.current;
    const buffer = chain?.player.buffer.get();
    if (!chain || !buffer) {
      toast.error(t("studio.loadTrackFirst"));
      return;
    }
    const run = ++masterRunRef.current;
    // Mastering restores the original take and re-tunes it itself, so any slider pass still on the
    // worker is now stale — this drops it.
    const pitchRun = ++pitchRunRef.current;
    const stale = () =>
      run !== masterRunRef.current ||
      chainRef.current !== chain ||
      pitchRun !== pitchRunRef.current;
    const step = async (stage: MasterStage) => {
      setMasterStage(stage);
      // Let the step list repaint before the next (synchronous, heavy) stage.
      await new Promise((r) => setTimeout(r, 0));
      return !stale();
    };
    if (autotuneCommitTimer.current != null) {
      window.clearTimeout(autotuneCommitTimer.current);
      autotuneCommitTimer.current = null;
    }
    setAnalysisProgress(0);
    setMasterReport([]);
    setMasterStage("analyzing");
    masteredRef.current = null;
    setMastered(false);
    const style = styleRef.current;
    restoreOriginalBuffer(buffer);
    prepAppliedRef.current = false;
    const isClean = !!sources?.cleanVocal;
    const lines: ReportLine[] = [];

    try {
      // The model already took the noise out of a cleaned take; a raw one gets the same gate
      // processRecording uses, unless it's already studio-quiet.
      const before = analyzeSignal(buffer);
      const gate =
        !isClean &&
        !(before.noiseFloorDb <= -42 && before.vocalLevelDb - before.noiseFloorDb >= 20);
      if (gate) {
        applyNoiseGate(buffer, noiseGateThresholdFor(before));
        lines.push({ key: "studio.reportGate" });
      }
      gateAppliedRef.current = gate;
      const noiseFloorDb = gate ? analyzeSignal(buffer).noiseFloorDb : before.noiseFloorDb;
      const backingBuffer =
        stems && chain.backingPlayer.loaded ? (chain.backingPlayer.buffer.get() ?? null) : null;

      const song = await analyzeSong(buffer, backingBuffer, (f) => {
        if (!stale()) setAnalysisProgress(f);
      });
      if (!(await step("tuning"))) return;

      // Notes are aimed at the playback's own notes, stored with the track (takeScaleMap) — never a
      // key guessed from this take: a major/minor guess moved 8-14% of notes on these songs a
      // semitone off what was sung (see targetNoteFreq). Its tuning is stored too; the live
      // measurement is only for tracks without one.
      const scaleMap = scaleMapRef.current;
      const stored = draft?.trackScale ?? null;
      const measuredCents = stored ? stored.tuningCents : song.tuningCents;
      const tuning =
        measuredCents != null && Math.abs(measuredCents) >= MIN_TUNING_CENTS ? measuredCents : 0;
      const referenceA4 = 440 * 2 ** (tuning / 1200);
      referenceA4Ref.current = referenceA4;
      const pitchBefore = await analyzePitchOffThread(buffer, scaleMap, referenceA4);
      if (stale()) return;
      const fit = pitchBefore.scaleFit;
      const keyLabel = (tonic: number, mode: "major" | "minor") =>
        `${NOTE_NAMES[((tonic % 12) + 12) % 12]} ${t(mode === "major" ? "studio.modeMajor" : "studio.modeMinor")}`;
      if (stored && fit) {
        const key = keyLabel(stored.tonic + (draft?.backingPitchSemitones ?? 0), stored.mode);
        lines.push({ key: "studio.reportKeySong", values: { key } });
      } else if (song.key) {
        setDetectedKey(song.key);
        lines.push({
          key: "studio.reportKey",
          values: { key: keyLabel(song.key.tonic, song.key.mode) },
        });
      }
      if (tuning !== 0) {
        lines.push({ key: "studio.reportTuning", values: { cents: Math.round(Math.abs(tuning)) } });
      }
      const masteredStrength = pitchStrengthFor(pitchBefore);
      const strength = styleTuning(style, masteredStrength);
      let tunedAt = 0;
      if (strength !== 0) {
        const tuned = applyPitchCorrectionOffThread(
          buffer,
          strength,
          scaleMap,
          referenceA4,
          () => !stale(),
        );
        pitchPendingRef.current = tuned;
        const used = await tuned;
        if (used == null) return;
        tunedAt = used.average;
        const pitchAfter = await analyzePitchOffThread(buffer, scaleMap, referenceA4);
        if (stale()) return;
        lines.push(pitchFixedLine(pitchBefore, used, pitchAfter));
      } else if (pitchBefore.voicedRatio >= 0.15) {
        lines.push({ key: "studio.reportPitchOk" });
      }
      setA(Math.round(tunedAt * 100));

      // Vocal prep on the tuned take, before the chain: phrase riding, then breaths turned down.
      const prepped = applyVocalPrep(channelsOf(buffer), buffer.sampleRate);
      prepAppliedRef.current = true;
      if (prepped.rideDb >= 1) {
        lines.push({ key: "studio.reportRide", values: { db: prepped.rideDb } });
      }
      if (prepped.breaths > 0) {
        lines.push({ key: "studio.reportBreaths", values: { count: prepped.breaths } });
      }
      if (!(await step("mastering"))) return;

      const {
        settings: processed,
        report,
        reverbTargetLu,
        reverbReport,
        delayTargetLu,
        delayReport,
      } = planProcessing({
        song,
        pitch: pitchBefore,
        isClean,
        noiseFloorDb,
        base: { ...mixRef.current, speed: 100, gainDb: 0 },
      });
      lines.push(...report);
      if (!(await step("verifying"))) return;

      // Measure instead of guessing: the processed voice rendered dry, then with the reverb (and,
      // separately, the echo) at a probe level — each difference is that send alone, so it can be
      // set to land at its target under this voice. The echo is measured unducked (see renderMix):
      // its target is its level in the gaps, and it ducks under the singing on top of that.
      const dryRender = await renderMix(
        buffer,
        null,
        { ...processed, ...NO_SENDS, vocalVolume: 100 },
        false,
      );
      if (stale()) return;
      const vocalLufs = loudnessOf(dryRender).lufs;
      const sendLu = async (probe: Partial<MixSettings>) => {
        const render = await renderMix(
          buffer,
          null,
          { ...processed, ...NO_SENDS, vocalVolume: 100, ...probe },
          false,
          { unducked: true },
        );
        const sendOnly = [0, 1].map((ch) => {
          const dry = dryRender.getChannelData(ch);
          return render.getChannelData(ch).map((x, i) => x - (dry[i] ?? 0));
        });
        return measureLoudness(sendOnly, dryRender.sampleRate).lufs - vocalLufs;
      };
      const landedLu = (probeLu: number, send: number) =>
        send > 0 ? probeLu + 20 * Math.log10(send / REVERB_PROBE) : -99;
      const probeLu = await sendLu({ reverb: REVERB_PROBE });
      if (stale()) return;
      const reverb = reverbSendFor(probeLu, reverbTargetLu);
      lines.push(reverbReport(landedLu(probeLu, reverb)));
      const delayProbeLu = await sendLu({ delay: REVERB_PROBE });
      if (stale()) return;
      const delay = reverbSendFor(delayProbeLu, delayTargetLu);
      lines.push(delayReport(landedLu(delayProbeLu, delay)));
      const spaced = { ...processed, reverb, delay };
      const density = song.backing?.density ?? 0.5;
      const finished = await finishMix({
        buffer,
        backingBuffer,
        base: spaced,
        style,
        density,
        dryRender,
        stale,
      });
      if (!finished) return;
      masteredRef.current = {
        chain,
        spaced,
        strength: masteredStrength,
        applied: strength,
        density,
        backingBuffer,
        lines: [...lines],
        pitch: pitchBefore,
        scaleMap,
        referenceA4,
      };
      setMastered(true);
      lines.push(...finished.lines);
      setMix({ ...finished.final, speed: mixRef.current.speed });
      setMasterReport(lines.map((line) => t(line.key, line.values)));
      setMasterStage("done");
      if (announce)
        toast.success(t(isClean ? "studio.cleanupDoneToast" : "studio.masterDoneToast"));
    } catch (err) {
      console.error(err);
      if (stale()) return;
      setMasterStage("idle");
      toast.error(t("studio.masterFailed"));
    }
  };
  const applyMasterRef = useRef(applyMaster);
  applyMasterRef.current = applyMaster;

  // Picking a style: saved with the draft, and — once mastering has run on this take — the mix
  // re-finished in it right away. Before that it's simply what mastering will use.
  const restyle = async (next: VocalStyle) => {
    if (next === styleRef.current || styleBusy) return;
    const previous = styleRef.current;
    styleRef.current = next;
    setVocalStyle(next);
    if (draftId) {
      saveDraftStyle({ data: { id: draftId, style: next } })
        .then(() =>
          queryClient.setQueryData<DraftDTO>(["draft", draftId], (old) =>
            old ? { ...old, vocalStyle: next } : old,
          ),
        )
        .catch((e: Error) => toast.error(translateServerError(e.message)));
    }
    const base = masteredRef.current;
    const chain = chainRef.current;
    const buffer = chain?.player.buffer.get();
    if (!base || !chain || !buffer || base.chain !== chain) return;
    const run = ++masterRunRef.current;
    const pitchRun = ++pitchRunRef.current;
    const stale = () =>
      run !== masterRunRef.current ||
      chainRef.current !== chain ||
      pitchRun !== pitchRunRef.current;
    if (autotuneCommitTimer.current != null) {
      window.clearTimeout(autotuneCommitTimer.current);
      autotuneCommitTimer.current = null;
    }
    setStyleBusy(true);
    try {
      const tuning = styleTuning(next, base.strength);
      if (tuning !== base.applied) {
        // Re-tuned from the untouched take, the way mastering did it: gate, tune, then prep.
        restoreOriginalBuffer(buffer);
        prepAppliedRef.current = false;
        if (gateAppliedRef.current) {
          applyNoiseGate(buffer, noiseGateThresholdFor(analyzeSignal(buffer)));
        }
        let tunedAt = 0;
        let line: ReportLine | null =
          base.pitch.voicedRatio >= 0.15 ? { key: "studio.reportPitchOk" } : null;
        if (tuning !== 0) {
          const tuned = applyPitchCorrectionOffThread(
            buffer,
            tuning,
            base.scaleMap,
            base.referenceA4,
            () => !stale(),
          );
          pitchPendingRef.current = tuned;
          const used = await tuned;
          if (used == null || stale()) return;
          tunedAt = used.average;
          const after = await analyzePitchOffThread(buffer, base.scaleMap, base.referenceA4);
          if (stale()) return;
          line = pitchFixedLine(base.pitch, used, after);
        }
        applyVocalPrep(channelsOf(buffer), buffer.sampleRate);
        prepAppliedRef.current = true;
        base.applied = tuning;
        const at = base.lines.findIndex(
          (l) => l.key === "studio.reportPitchFixed" || l.key === "studio.reportPitchOk",
        );
        if (at >= 0) base.lines = base.lines.filter((_, i) => i !== at);
        if (line) base.lines.splice(at >= 0 ? at : base.lines.length, 0, line);
        setA(Math.round(tunedAt * 100));
      }
      const finished = await finishMix({
        buffer,
        backingBuffer: base.backingBuffer,
        base: base.spaced,
        style: next,
        density: base.density,
        stale,
      });
      if (!finished) return;
      setMix({ ...finished.final, speed: mixRef.current.speed });
      setMasterReport([...base.lines, ...finished.lines].map((line) => t(line.key, line.values)));
    } catch (err) {
      console.error(err);
      if (!stale()) {
        toast.error(t("styles.failed"));
        styleRef.current = previous;
        setVocalStyle(previous);
      }
    } finally {
      if (run === masterRunRef.current) setStyleBusy(false);
    }
  };

  // The one "AI Cleanup & Mastering" button. With a raw take, it goes through Replicate first and
  // the load effect masters the result once it's in; switching back from Original re-masters the
  // same way. Uploads (no raw take to clean) go straight to our own mastering pass.
  const runAiMaster = () => {
    if (draft?.rawVocalUrl && !cleanVocalUrl) {
      setAwaitingMaster(true);
      cleanupMutation.mutate();
    } else if (cleanVocalUrl && !useCleanVocal) {
      setAwaitingMaster(true);
      setUseCleanVocal(true);
    } else {
      void applyMaster({ announce: true });
    }
  };
  // A sung take is cleaned and mastered as soon as Studio opens: the finished sound is the
  // product, and nobody should have to find a button to hear it. Waits for the raw take to load
  // (ready), because that load masters the raw take whenever a cleanup is pending, and starting
  // the cleanup earlier would master it twice. Runs once per raw take. A Fix a Section save
  // replaces the raw take and clears the clean one, so it runs again; a failed or unconfigured
  // cleanup stays on screen and is not retried in a loop. Uploads (no raw take) are left as they
  // are, because they may already be a produced mix.
  const autoCleanupForRef = useRef<string | null>(null);
  useEffect(() => {
    const raw = draft?.rawVocalUrl;
    if (!raw || !ready || cleanVocalUrl || autoCleanupForRef.current === raw) return;
    if (cleanupStatus.data?.status !== "idle" || cleanupMutation.isPending) return;
    autoCleanupForRef.current = raw;
    setAwaitingMaster(true);
    cleanupMutation.mutate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft?.rawVocalUrl, ready, cleanVocalUrl, cleanupStatus.data?.status]);
  const cleaningNow = cleanupMutation.isPending || cleanupState === "processing";
  const aiMasterBusy =
    awaitingMaster ||
    cleaningNow ||
    MASTER_STEPS.includes(masterStage as (typeof MASTER_STEPS)[number]);
  type StepState = "pending" | "active" | "done";
  const replicateStatus =
    cleanupStatus.data?.status === "processing" && "replicateStatus" in cleanupStatus.data
      ? cleanupStatus.data.replicateStatus
      : null;
  const masterStepIndex = MASTER_STEPS.indexOf(masterStage as (typeof MASTER_STEPS)[number]);
  const steps: { label: string; state: StepState; progress?: number; detail?: string }[] = [
    ...(draft?.rawVocalUrl
      ? [
          {
            label: t("studio.stageClean"),
            state: (cleaningNow ? "active" : cleanVocalUrl ? "done" : "pending") as StepState,
            detail: cleaningNow
              ? [
                  replicateStatus === "starting"
                    ? t("studio.replicateStarting")
                    : replicateStatus
                      ? t("studio.replicateProcessing")
                      : t("studio.replicateSending"),
                  cleanupStartedAt ? formatTime(Math.max(0, (now - cleanupStartedAt) / 1000)) : "",
                ]
                  .filter(Boolean)
                  .join(" · ")
              : undefined,
          },
        ]
      : []),
    ...MASTER_STEPS.map((stage, i) => ({
      label: t(MASTER_STEP_LABELS[stage]),
      state: (masterStepIndex === i
        ? "active"
        : masterStepIndex > i
          ? "done"
          : "pending") as StepState,
      progress: stage === "analyzing" && masterStepIndex === 0 ? analysisProgress : undefined,
    })),
  ];

  // Publish renders the layers too: not while one is still loading, being recorded or reviewed.
  const trim = trimRange(edit, duration);

  // Download takes the mix as it sounds right now, without publishing (DownloadDialog.tsx). The
  // video is made the way publishing makes it: the camera take under the finished mix, or the
  // cover with the song when there was no camera.
  const downloadSeconds = (trim.end - trim.start) / (mix.speed / 100);
  const downloadSource: DownloadSource | null = draft
    ? {
        meta: {
          title: draft.songTitle || draft.title || t("upload.untitled"),
          artist: currentUser?.name ?? "",
          coverUrl: draft.coverUrl,
        },
        getAudio: async () => ({ blob: await renderProcessed() }),
        videoKind: draft.videoUrl ? "filmed" : "cover",
        videoInRealTime: true,
        getVideo: async ({ signal, onProgress }) => {
          const title = draft.songTitle || draft.title || t("upload.untitled");
          if (draft.videoUrl) {
            const [cameraBlob, mixedAudioBlob] = await Promise.all([
              fetchBlob(draft.videoUrl, signal),
              renderProcessed(),
            ]);
            const stop = timedProgress(downloadSeconds, onProgress);
            try {
              const blob = await renderPerformanceVideo({
                cameraBlob,
                mixedAudioBlob,
                startSeconds: editRef.current.trimStartMs / 1000,
                signal,
              });
              return { blob };
            } finally {
              stop();
            }
          }
          const audioUrl = URL.createObjectURL(await renderProcessed());
          const stop = timedProgress(downloadSeconds, onProgress);
          try {
            const { blob } = await renderCoverVideo({
              audioUrl,
              coverUrl: draft.coverUrl,
              title,
              hue: draft.hue,
              signal,
            });
            return { blob };
          } finally {
            stop();
            URL.revokeObjectURL(audioUrl);
          }
        },
        durationSeconds: downloadSeconds > 0 ? downloadSeconds : undefined,
        beforeDownload: () => purchaseExport(),
      }
    : null;
  const canPublish =
    ready &&
    !publishMutation.isPending &&
    !styleBusy &&
    vocalLayers.phase === "idle" &&
    !vocalLayers.loading;

  // ---- Studio (the editing view): its tools, its rows, the open tool's controls.
  const toolsLocked = layerBusy || fixSectionOpen;
  const layerTally = new Map<LayerKind, number>();
  const layerName = (kind: LayerKind) => {
    const n = (layerTally.get(kind) ?? 0) + 1;
    layerTally.set(kind, n);
    return `${t(KIND_LABEL[kind])} ${n}`;
  };
  const deskTools: DeskToolButton[] = (
    [
      {
        id: "style",
        icon: Palette,
        label: t("proStudio.railStyle"),
        marked: vocalStyle !== "natural",
      },
      ...(draft?.rawVocalUrl
        ? [{ id: "fix" as const, icon: Wand2, label: t("proStudio.railFix") }]
        : []),
      {
        id: "layers",
        icon: Layers,
        label: t("proStudio.railLayers"),
        marked: vocalLayers.layers.length > 0 || vocalLayers.phase === "review",
      },
      {
        id: "trim",
        icon: Scissors,
        label: t("proStudio.railTrim"),
        marked: edit.vocalOffsetMs !== 0 || edit.trimStartMs > 0 || edit.trimEndMs > 0,
      },
      { id: "mix", icon: SlidersHorizontal, label: t("proStudio.railMix") },
      ...(ownSong
        ? [
            {
              id: "lyrics" as const,
              icon: ScrollText,
              label: t("proStudio.railLyrics"),
              marked: hasLyrics(lyrics),
            },
          ]
        : []),
    ] satisfies DeskToolButton[]
  ).map((tool) => ({ ...tool, disabled: toolsLocked && tool.id !== activeTool }));

  const chainNow = chainRef.current;
  const backingBuffer =
    editing && ready && stems && sources?.backingUrl && chainNow?.backingPlayer.loaded
      ? chainNow.backingPlayer.buffer.get()
      : null;
  const layerLane = (
    layer: (typeof vocalLayers.layers)[number],
    extra: Partial<DeskLane> = {},
  ): DeskLane => {
    const voice = editing ? chainNow?.layers.get(layer.id) : undefined;
    const buffer = voice?.player.loaded ? voice.player.buffer.get() : null;
    const st = vocalLayers.status[layer.id];
    return {
      id: layer.id,
      label: layerName(layer.kind),
      note: st === "failed" ? t("layers.loadFailed") : undefined,
      tone: KIND_TONE[layer.kind],
      peaks: lanePeaks(buffer, duration),
      start: Math.max(0, layer.startSeconds),
      end: layer.startSeconds + (vocalLayers.lengths[layer.id] ?? 0),
      muted: layer.muted,
      busy: st === "loading",
      onToggleMute: toolsLocked
        ? undefined
        : () => vocalLayers.updateLayer(layer.id, { muted: !layer.muted }),
      onSelect: toolsLocked ? undefined : () => pickTool("layers"),
      ...extra,
    };
  };
  const deskLanes: DeskLane[] = editing
    ? [
        {
          id: "lead",
          label: t("proStudio.laneVocal"),
          tone: "coral",
          peaks: wavePeaks,
          start: 0,
          end: duration,
        },
        ...(stems && sources?.backingUrl
          ? [
              {
                id: "beat",
                label: draft?.karaokeTrackId
                  ? t("proStudio.lanePlayback")
                  : t("proStudio.laneBeat"),
                tone: "beat" as const,
                peaks: lanePeaks(backingBuffer, duration),
                start: 0,
                end: backingBuffer ? Math.min(duration, backingBuffer.duration) : duration,
              },
            ]
          : []),
        ...vocalLayers.layers.map((layer) => layerLane(layer)),
        ...(vocalLayers.phase === "review" && vocalLayers.pending
          ? [
              layerLane(vocalLayers.pending, {
                note: t("proStudio.laneWaiting"),
                dashed: true,
                onToggleMute: undefined,
                onSelect: () => pickTool("layers"),
              }),
            ]
          : []),
        ...(vocalLayers.phase === "recording" && vocalLayers.recordFrom != null
          ? [
              {
                id: "recording",
                label: t("proStudio.laneRecording"),
                tone: "rec" as const,
                peaks: null,
                start: vocalLayers.recordFrom,
                end: Math.max(vocalLayers.recordFrom, currentTime),
              },
            ]
          : []),
      ]
    : [];

  const deskMonitor = draft?.videoUrl ? (
    <video
      ref={attachDeskVideo}
      src={draft.videoUrl}
      muted
      playsInline
      className="h-full w-full bg-black object-contain"
    />
  ) : (
    <span className="relative block h-full w-full">
      <PostCoverBg
        hue={draft?.hue ?? 300}
        seed={draftId ?? "studio"}
        imageUrl={draft?.coverUrl || undefined}
      />
      <span className="absolute inset-0 bg-black/45" />
      {/* The take's envelope across the picture, the played part lit. */}
      <span
        dir="ltr"
        aria-hidden
        className="absolute inset-x-6 top-1/2 flex h-24 -translate-y-1/2 items-center gap-[2px] pe-16"
      >
        {(wavePeaks ?? Array.from({ length: WAVE_BARS }, () => 0.12)).map((peak, i) => {
          const played = duration > 0 && (i + 0.5) / WAVE_BARS <= currentTime / duration;
          return (
            <span
              key={i}
              className={`flex-1 rounded-full ${played ? "bg-brand-coral" : "bg-white/35"}`}
              style={{ height: `${Math.max(5, peak * 100)}%` }}
            />
          );
        })}
      </span>
    </span>
  );

  const toolPanel =
    activeTool === "style" ? (
      <VocalStylePicker
        value={vocalStyle}
        onChange={restyle}
        disabled={!ready || aiMasterBusy || vocalLayers.phase !== "idle"}
        busy={styleBusy}
        pending={!mastered}
      />
    ) : activeTool === "fix" && fixSectionOpen && draft?.rawVocalUrl ? (
      <FixSectionEditor
        draftId={draftId!}
        rawVocalUrl={draft.rawVocalUrl}
        backingTrackUrl={draft.backingTrackUrl}
        backingStartOffsetSeconds={draft.backingStartOffsetSeconds}
        recordLatencySeconds={draft.recordLatencyMs / 1000}
        backingPitchSemitones={draft.backingPitchSemitones}
        backingIsVideo={!!draft.karaokeTrackId}
        vocalOffsetSeconds={edit.vocalOffsetMs / 1000}
        videoUrl={draft.videoUrl || undefined}
        vocalGain={mix.vocalVolume / 100}
        backingGain={mix.playbackVolume / 100}
        initialStartFraction={duration > 0 ? currentTime / duration : 0}
        lyrics={prompterLyrics}
        onLyricsChange={updateLyrics}
        onClose={() => {
          setFixSectionOpen(false);
          setActiveTool(null);
        }}
        onSaved={(urls) => {
          queryClient.setQueryData<DraftDTO>(["draft", draftId], (old) =>
            old ? { ...old, ...urls } : old,
          );
          setFixSectionOpen(false);
          setActiveTool(null);
        }}
      />
    ) : activeTool === "layers" ? (
      <VocalLayersPanel
        state={vocalLayers}
        duration={duration}
        currentTime={currentTime}
        ready={ready}
        playing={playing}
        disabled={fixSectionOpen}
        karaoke={
          draft?.karaokeTrackId && draft.backingTrackUrl
            ? {
                url: draft.backingTrackUrl,
                offsetSeconds: draft.backingStartOffsetSeconds - draft.recordLatencyMs / 1000,
              }
            : null
        }
        lyrics={prompterLyrics}
        onLyricsChange={updateLyrics}
      />
    ) : activeTool === "trim" ? (
      <TakeEditor
        defaultOpen
        edit={edit}
        duration={duration}
        peaks={wavePeaks}
        disabled={!ready || vocalLayers.phase !== "idle"}
        hasBacking={stems && !!sources?.backingUrl}
        onTrimChange={setTrim}
        onNudge={(delta) => setVocalOffset(edit.vocalOffsetMs + delta)}
        onResetTiming={() => setVocalOffset(0)}
        onPreview={(from) => void previewFrom(from)}
      />
    ) : activeTool === "mix" ? (
      <section className="mt-3 rounded-[22px] border border-border bg-card p-4 shadow-pop">
        <h2 className="flex items-center gap-2 text-base">
          <span className="grid h-8 w-8 place-items-center rounded-lg bg-muted text-foreground">
            <Sliders className="h-4 w-4" />
          </span>
          {t("record.manualEdit")}
        </h2>
        <div className="mt-3">
          <ScalePicker
            value={scaleChoice}
            onChange={pickScale}
            songKey={
              draft?.trackScale
                ? {
                    tonic:
                      (((draft.trackScale.tonic + (draft.backingPitchSemitones ?? 0)) % 12) + 12) %
                      12,
                    mode: draft.trackScale.mode,
                  }
                : detectedKey
            }
            hasSongScale={!!draft?.trackScale}
            autotuneOn={autotune > 0}
            disabled={!ready || aiMasterBusy}
          />
        </div>
        <div className="mt-2 pb-1">
          {/* Live levels on the separate stems — what you hear is what publish renders.
                      On an already-mixed file there's nothing separate to balance. */}
          {stems && (
            <Slider
              label={t("record.vocalVolume")}
              v={mix.vocalVolume}
              onChange={setMixValue("vocalVolume")}
              min={50}
              max={200}
            />
          )}
          {stems && sources?.backingUrl && (
            <Slider
              label={t("record.playbackVolume")}
              v={mix.playbackVolume}
              onChange={setMixValue("playbackVolume")}
              min={0}
              max={150}
            />
          )}
          <Slider label={t("record.autotune")} v={autotune} onChange={handleAutotuneChange} />
          <Slider
            label={t("record.noise")}
            v={mix.lowCut + 50}
            onChange={(hz) => setMixValue("lowCut")(hz - 50)}
            min={50}
            max={150}
            suffix=" Hz"
          />
          <Slider
            label={t("record.mudCut")}
            v={mix.mudCutDb}
            onChange={setMixValue("mudCutDb")}
            max={6}
            step={0.5}
            suffix=" dB"
          />
          <Slider label={t("record.deEsser")} v={mix.deEss} onChange={setMixValue("deEss")} />
          <Slider
            label={t("record.compression")}
            v={mix.compression}
            onChange={setMixValue("compression")}
          />
          <Slider label={t("record.leveler")} v={mix.leveler} onChange={setMixValue("leveler")} />
          <Slider
            label={t("record.presence")}
            v={mix.presenceDb}
            onChange={setMixValue("presenceDb")}
            min={-6}
            max={6}
            step={0.5}
            suffix=" dB"
          />
          <Slider
            label={t("record.eq")}
            v={mix.airDb}
            onChange={setMixValue("airDb")}
            min={-6}
            max={6}
            step={0.5}
            suffix=" dB"
          />
          <Slider label={t("record.warmth")} v={mix.warmth} onChange={setMixValue("warmth")} />
          <Slider label={t("record.reverb")} v={mix.reverb} onChange={setMixValue("reverb")} />
          <Slider
            label={t("record.reverbSize")}
            v={mix.reverbSize}
            onChange={setMixValue("reverbSize")}
          />
          <Slider label={t("record.delay")} v={mix.delay} onChange={setMixValue("delay")} />
          <Slider label={t("record.throws")} v={mix.throws} onChange={setMixValue("throws")} />
          <Slider label={t("record.width")} v={mix.width} onChange={setMixValue("width")} />
          <Slider
            label={t("record.speed")}
            v={mix.speed}
            onChange={setMixValue("speed")}
            min={50}
            max={150}
            suffix="%"
          />
        </div>
      </section>
    ) : activeTool === "lyrics" && ownSong ? (
      <LyricsCard lyrics={lyrics} onEdit={() => setLyricsEditorOpen(true)} />
    ) : null;

  return (
    <AppShell>
      <TopBar />
      <div className="px-4 pb-8 pt-6">
        {editing ? (
          <div className="flex items-center gap-2">
            <button
              onClick={closeStudio}
              disabled={layerBusy || fixSectionOpen}
              aria-label={t("proStudio.back")}
              className="press-scale -ms-2 grid h-11 w-11 shrink-0 place-items-center rounded-full transition-colors hover:bg-muted disabled:opacity-40"
            >
              <ChevronRight className="h-5 w-5 ltr:rotate-180" />
            </button>
            <div className="min-w-0">
              <h1 className="page-title">{t("proStudio.title")}</h1>
              {draft && (
                <p className="bidi-auto line-clamp-1 text-sm text-muted-foreground">
                  {draft.songTitle ||
                    (draft.title && draft.title !== "Untitled recording"
                      ? draft.title
                      : t("profile.untitledDraft"))}
                </p>
              )}
            </div>
          </div>
        ) : (
          <h1 className="page-title">{t("studio.title")}</h1>
        )}

        {!draftId ? (
          <EmptyState
            icon={Wand2}
            title={t("studio.noTrack")}
            className="mt-6"
            action={
              <div className="flex gap-2">
                <Link
                  to="/record"
                  className="flex items-center gap-1.5 rounded-full bg-brand-coral px-5 py-2.5 text-sm font-bold text-white shadow-pop-coral press-scale"
                >
                  <Mic className="h-4 w-4" />
                  {t("studio.record")}
                </Link>
                <Link
                  to="/upload"
                  search={{}}
                  className="flex items-center gap-1.5 rounded-full border border-border px-5 py-2.5 text-sm font-semibold press-scale"
                >
                  <Upload className="h-4 w-4" />
                  {t("studio.upload")}
                </Link>
              </div>
            }
          />
        ) : (
          <>
            {/* One shared player for the whole take: when a camera video is attached, it's the
                visual (muted — audio comes from the Tone chain below, driven by the same
                play/scrub controls), otherwise the usual bar visualizer. Either way, this is a
                single finished product on one timeline — drag to scrub, tap to play, and the
                video and the (possibly DSP-processed) audio always move together — rather than a
                video with its own controls sitting above an unrelated, separately-scrubbed audio
                player. The underlying take still carries a normal audioUrl/rawVocalUrl (see
                finishMutation in record.tsx and the video-aware Fix a Section save below), so the
                full DSP/Mastering/Fix-a-Section UI further down applies to it exactly like any
                audio-only draft. */}
            {!editing && (
              <section className="mt-5 overflow-hidden rounded-[22px] border border-border bg-card shadow-pop">
                <div
                  className={`relative bg-[var(--surface-sunken)] ${draft?.videoUrl ? "mx-auto aspect-[9/16] max-h-[68vh]" : "h-32"}`}
                >
                  {draft?.videoUrl ? (
                    <video
                      ref={draftVideoRef}
                      src={draft.videoUrl}
                      muted
                      playsInline
                      className="h-full w-full bg-black object-contain"
                    />
                  ) : (
                    // The take's own envelope; the played part lights up coral. Time runs LTR in
                    // every language, like the scrubber under it.
                    <div
                      dir="ltr"
                      aria-hidden
                      className="absolute inset-x-4 inset-y-5 flex items-center gap-[2px]"
                    >
                      {(wavePeaks ?? Array.from({ length: WAVE_BARS }, () => 0.12)).map(
                        (peak, i) => {
                          const played =
                            duration > 0 && (i + 0.5) / WAVE_BARS <= currentTime / duration;
                          const at = ((i + 0.5) / WAVE_BARS) * duration;
                          const cut = duration > 0 && (at < trim.start || at > trim.end);
                          return (
                            <span
                              key={i}
                              className={`flex-1 rounded-full transition-colors duration-150 ${
                                cut ? "bg-white/[0.07]" : played ? "bg-brand-coral" : "bg-white/20"
                              } ${wavePeaks ? "" : "animate-pulse"}`}
                              style={{ height: `${Math.max(5, peak * 100)}%` }}
                            />
                          );
                        },
                      )}
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-3 border-t border-border px-4 py-3">
                  <motion.button
                    onClick={togglePlay}
                    disabled={!ready || layerBusy}
                    aria-label={playing ? t("common.pause") : t("record.previewPlay")}
                    whileTap={{ scale: 0.92 }}
                    transition={{ type: "spring", stiffness: 450, damping: 25 }}
                    className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-foreground text-background transition-opacity disabled:opacity-40"
                  >
                    {ready ? (
                      playing ? (
                        <Pause className="h-5 w-5 fill-current" />
                      ) : (
                        <Play className="h-5 w-5 translate-x-px fill-current" />
                      )
                    ) : (
                      <Loader2 className="h-5 w-5 animate-spin" />
                    )}
                  </motion.button>
                  <div dir="ltr" className="min-w-0 flex-1">
                    <ScrollSafeRange
                      value={currentTime}
                      min={0}
                      max={duration || 0}
                      step={0.05}
                      onChange={handleSeek}
                      disabled={!ready || layerBusy}
                      tapToJump
                      ariaLabel={t("record.seekBar")}
                      ariaValueText={formatTime(currentTime)}
                      className="h-7"
                      trackClassName="h-1.5"
                      thumbClassName="[--thumb:14px]"
                    />
                    <div className="flex justify-between font-mono text-xs text-muted-foreground">
                      <span>{ready ? formatTime(currentTime) : t("studio.loading")}</span>
                      <span>{ready ? formatTime(duration) : ""}</span>
                    </div>
                  </div>
                </div>

                {draft?.videoUrl && (
                  <div className="border-t border-border p-3">
                    {replacingCover ? (
                      <div className="space-y-2">
                        <CoverImagePicker
                          coverUrl={draft.coverUrl}
                          coverSubject={draft.songTitle || draft.title}
                          category={draft.category}
                          seed={draftId ?? "video"}
                          onCoverGenerated={(url) =>
                            replaceCoverMutation.mutate({ url, isVideo: false })
                          }
                          onFileUploaded={(result) => replaceCoverMutation.mutate(result)}
                        />
                        <button
                          onClick={() => setReplacingCover(false)}
                          disabled={replaceCoverMutation.isPending}
                          className="press-scale flex w-full items-center justify-center gap-2 rounded-full border border-border px-4 py-2 text-xs font-semibold text-muted-foreground disabled:opacity-40"
                        >
                          <X className="h-3.5 w-3.5" /> {t("common.cancel")}
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => setReplacingCover(true)}
                        className="press-scale flex w-full items-center justify-center gap-2 rounded-full border border-border bg-card/60 px-4 py-2.5 text-sm font-semibold"
                      >
                        <ImageIcon className="h-4 w-4" /> {t("studio.replaceVideoWithCover")}
                      </button>
                    )}
                  </div>
                )}
              </section>
            )}

            {editing && (
              <>
                <StudioDesk
                  monitor={deskMonitor}
                  tools={deskTools}
                  activeTool={activeTool}
                  onTool={pickTool}
                  panel={toolPanel}
                  lanes={deskLanes}
                  duration={duration}
                  currentTime={currentTime}
                  playing={playing}
                  ready={ready}
                  transportDisabled={layerBusy || fixSectionOpen}
                  trim={trim}
                  onTogglePlay={() => void togglePlay()}
                  onSeek={handleSeek}
                  onAddLayer={() => pickTool("layers")}
                  addLayerDisabled={toolsLocked}
                />
                {ownSong && (
                  <LyricsEditor
                    open={lyricsEditorOpen}
                    onOpenChange={setLyricsEditorOpen}
                    text={lyrics.text}
                    onSave={(text) => updateLyrics({ text })}
                  />
                )}

                {/* Studio's one way out: back to mastering and publish, with every edit kept. */}
                <motion.button
                  onClick={closeStudio}
                  disabled={layerBusy || fixSectionOpen}
                  whileTap={layerBusy || fixSectionOpen ? undefined : { scale: 0.97 }}
                  transition={{ type: "spring", stiffness: 450, damping: 28 }}
                  className="mt-6 flex h-14 w-full items-center justify-center gap-2 rounded-xl bg-brand-coral text-base font-bold text-white shadow-pop-coral transition-[filter] hover:brightness-110 disabled:opacity-50"
                >
                  <Check className="h-5 w-5" />
                  {t("proStudio.done")}
                </motion.button>
              </>
            )}

            {!editing && (
              <>
                {/* One action for a finished track: Replicate cleans the take, then our own analysis
                masters it (reverb, balance, loudness…) — see runAiMaster. Manual Mastering below
                is where anything it decided can be overridden by hand. */}
                <section className="mt-5 rounded-[22px] border border-border bg-card p-4 shadow-pop">
                  <h2 className="flex items-center gap-2 text-base">
                    <span className="grid h-8 w-8 place-items-center rounded-lg bg-brand-gold/15 text-brand-gold">
                      <Sparkles className="h-4 w-4" />
                    </span>
                    {t("studio.cleanupTitle")}
                  </h2>
                  {/* The full explanation is long; three lines say enough until someone asks for more. */}
                  <p
                    className={`mt-2 text-sm leading-relaxed text-muted-foreground ${cleanupDescOpen ? "" : "line-clamp-3"}`}
                  >
                    {t("studio.cleanupDesc")}
                  </p>
                  {!cleanupDescOpen && (
                    <button
                      onClick={() => setCleanupDescOpen(true)}
                      className="mt-1 text-xs font-semibold text-brand-gold hover:underline"
                    >
                      {t("nav.more")}
                    </button>
                  )}
                  {aiMasterBusy ? (
                    <ol className="mt-3 space-y-2 rounded-2xl border border-border bg-card/60 p-3">
                      {steps.map((step) => (
                        <li key={step.label}>
                          <div className="flex items-center gap-2 text-sm">
                            {step.state === "done" ? (
                              <Check className="h-4 w-4 shrink-0 text-accent" />
                            ) : step.state === "active" ? (
                              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
                            ) : (
                              <span className="h-4 w-4 shrink-0 rounded-full border border-border" />
                            )}
                            <span
                              className={step.state === "pending" ? "text-muted-foreground" : ""}
                            >
                              {step.label}
                            </span>
                            {step.progress != null && (
                              <span className="ms-auto font-mono text-xs text-accent">
                                {Math.round(step.progress * 100)}%
                              </span>
                            )}
                          </div>
                          {step.detail && (
                            <p className="ms-6 mt-0.5 text-xs text-muted-foreground">
                              {step.detail}
                            </p>
                          )}
                        </li>
                      ))}
                    </ol>
                  ) : (
                    masterReport.length > 0 && (
                      <div className="mt-3 rounded-2xl border border-border bg-card/60 p-3">
                        <p className="text-xs font-semibold text-accent">
                          {t("studio.reportTitle")}
                        </p>
                        <ul className="mt-2 space-y-1.5 text-xs text-muted-foreground">
                          {masterReport.map((line) => (
                            <li key={line} className="flex gap-2">
                              <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
                              <span>
                                <NumbersLtr text={line} />
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )
                  )}
                  {aiMasterBusy ? null : cleanVocalUrl ? (
                    <>
                      {useCleanVocal && (
                        <p className="mt-3 text-xs font-semibold text-accent">
                          {t("studio.cleanupReady")}
                        </p>
                      )}
                      {replicateProof && (
                        <p className="mt-1 font-mono text-[11px] text-muted-foreground">
                          {t("studio.replicateDone", {
                            seconds:
                              replicateProof.predictSeconds != null
                                ? Math.round(replicateProof.predictSeconds)
                                : "?",
                            id: replicateProof.predictionId,
                          })}
                        </p>
                      )}
                      {/* Before/after, not just "on": the only honest way to judge the result on a
                      given take is to flip between the two at the same spot. */}
                      <div className="mt-3 grid grid-cols-2 gap-1 rounded-full bg-muted p-1 text-xs font-semibold">
                        {[
                          { on: true, label: t("studio.cleanupUseClean") },
                          { on: false, label: t("studio.cleanupUseOriginal") },
                        ].map((opt) => (
                          <button
                            key={String(opt.on)}
                            onClick={() => (opt.on ? runAiMaster() : setUseCleanVocal(false))}
                            disabled={!ready}
                            className={`rounded-full px-3 py-2 transition-colors disabled:opacity-50 ${
                              useCleanVocal === opt.on
                                ? "bg-brand-coral text-white shadow-pop-coral"
                                : "text-muted-foreground"
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </>
                  ) : (
                    <>
                      {cleanupError ? (
                        <p className="mt-2 text-xs text-danger">{cleanupError}</p>
                      ) : (
                        cleanupState === "failed" && (
                          <p className="mt-2 text-xs text-danger">{t("studio.cleanupFailed")}</p>
                        )
                      )}
                      <motion.button
                        onClick={runAiMaster}
                        disabled={!ready}
                        whileTap={ready ? { scale: 0.97 } : undefined}
                        transition={{ type: "spring", stiffness: 450, damping: 28 }}
                        className="mt-4 flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-[color-mix(in_oklab,var(--brand-gold)_45%,transparent)] bg-brand-gold/12 text-sm font-bold text-brand-gold transition-colors hover:bg-brand-gold/20 disabled:opacity-50"
                      >
                        <Sparkles className="h-4 w-4" /> {t("studio.cleanupStart")}
                      </motion.button>
                    </>
                  )}
                </section>

                <StudioDoor
                  styleLabel={t(`styles.${vocalStyle}`)}
                  styled={vocalStyle !== "natural"}
                  canFixSection={!!draft?.rawVocalUrl}
                  layerCount={vocalLayers.layers.length}
                  layerWaiting={vocalLayers.phase === "review"}
                  edited={edit.vocalOffsetMs !== 0 || edit.trimStartMs > 0 || edit.trimEndMs > 0}
                  disabled={!draft}
                  onOpen={openStudio}
                />
              </>
            )}

            {!editing && (
              <>
                {/* The screen's one coral action. Competition entry is the quieter alternative. */}
                <div className="mt-6 flex gap-2">
                  <motion.button
                    onClick={() => publishMutation.mutate(false)}
                    disabled={!canPublish}
                    whileTap={canPublish ? { scale: 0.97 } : undefined}
                    transition={{ type: "spring", stiffness: 450, damping: 28 }}
                    className="flex h-14 flex-[1.6] items-center justify-center gap-2 rounded-xl bg-brand-coral text-base font-bold text-white shadow-pop-coral transition-[filter] hover:brightness-110 disabled:opacity-50"
                  >
                    {publishMutation.isPending ? (
                      <Loader2 className="h-5 w-5 animate-spin" />
                    ) : (
                      <Send className="h-5 w-5 rtl:-scale-x-100" />
                    )}
                    {t("common.continueToPublish")}
                  </motion.button>
                  <button
                    onClick={() => publishMutation.mutate(true)}
                    disabled={!canPublish}
                    className="press-scale flex h-14 flex-1 items-center justify-center gap-2 rounded-xl border border-[var(--hairline-strong)] px-3 text-sm font-semibold transition-colors hover:bg-card disabled:opacity-50"
                  >
                    <Trophy className="h-4 w-4 shrink-0 text-brand-gold" />
                    <span className="truncate">{t("record.sendComp")}</span>
                  </button>
                </div>
                <button
                  onClick={() => setDownloadOpen(true)}
                  disabled={!canPublish}
                  className="press-scale mt-2 flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-[var(--hairline-strong)] px-3 text-sm font-semibold transition-colors hover:bg-card disabled:opacity-50"
                >
                  <Download className="h-4 w-4 shrink-0" />
                  <span>{t("download.button")}</span>
                  <span dir="ltr" className="text-xs font-normal text-muted-foreground">
                    {t("download.formats")}
                  </span>
                </button>
                <DownloadDialog
                  open={downloadOpen}
                  onOpenChange={setDownloadOpen}
                  source={downloadSource}
                />
              </>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}

// A number with its sign, range and unit ("-26.1 LUFS", "3.5:1", "20%-60%", "+1.6dB"). A sign
// right after a letter is a Hebrew prefix's hyphen ("ל-82 BPM"), not a minus, so it stays out.
const LTR_NUMBER =
  /(?:(?<!\p{L})[-−+])?\d[\d.,:]*(?:%?\s?[-–]\s?\d[\d.,:]*)?(?:\s?(?:kHz|Hz|dB|LUFS|LU|ms|BPM|%))?/gu;
/** A mastering report line with each number in its own left-to-right span. Inside a Hebrew or
 * Arabic sentence the bidi algorithm otherwise moves the minus sign and the unit to the wrong side
 * ("LUFS 26.1-" for −26.1 LUFS). Spans rather than the U+2066/U+2069 isolate characters, which
 * some fonts draw as a visible dash. In a left-to-right language it changes nothing. */
function NumbersLtr({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(LTR_NUMBER)) {
    parts.push(text.slice(last, m.index));
    parts.push(
      <bdi key={m.index} dir="ltr">
        {m[0]}
      </bdi>,
    );
    last = m.index + m[0].length;
  }
  parts.push(text.slice(last));
  return <>{parts}</>;
}

function Slider({
  label,
  v,
  onChange,
  min = 0,
  max = 100,
  step = 1,
  suffix = "%",
}: {
  label: string;
  v: number;
  onChange: (n: number) => void;
  min?: number;
  max?: number;
  step?: number;
  suffix?: string;
}) {
  return (
    <div className="mb-2">
      <div className="flex justify-between text-xs">
        <span>{label}</span>
        {/* ltr: in Hebrew and Arabic the unit and minus sign otherwise land on the wrong side
            ("Hz 140", "dB 0.2-"). */}
        <span dir="ltr" className="font-mono tabular-nums text-accent">
          {v}
          {suffix}
        </span>
      </div>
      {/* Tall hit row, thin visible track: easy to grab on purpose, impossible to change by
          scrolling past it (see ScrollSafeRange). */}
      <ScrollSafeRange
        value={v}
        min={min}
        max={max}
        step={step}
        onChange={onChange}
        ariaLabel={label}
        ariaValueText={`${v}${suffix}`}
        className="h-9"
        trackClassName="h-1.5"
      />
    </div>
  );
}
