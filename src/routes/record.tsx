import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Mic,
  Music2,
  ChevronRight,
  Search,
  X,
  Check,
  Play,
  Pause,
  Loader2,
  Headphones,
  Scissors,
  ArrowLeft,
  User,
  Video,
  Sparkles,
  PartyPopper,
  Upload,
  ChevronUp,
  ChevronDown,
  ChevronsUpDown,
  RotateCcw,
  Wand2,
  Crown,
  VolumeX,
  ScrollText,
} from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import * as Tone from "tone";
import i18n, { translateServerError } from "@/lib/i18n";
import { AppShell } from "@/components/AppShell";
import { TopBar } from "@/components/TopBar";
import { LogoPulse } from "@/components/LogoPulse";
import { LevelMeter } from "@/components/LevelMeter";
import { BeatDoor, BeatStage, type PickedBeat } from "@/components/BeatImport";
import { VocalRemoverDoor } from "@/components/VocalRemover";
import { LyricsEditor, LyricsPrompter } from "@/components/LyricsPad";
import {
  beatLyricsKey,
  EMPTY_LYRICS,
  hasLyrics,
  normalizeLyrics,
  recallBeatLyrics,
  rememberBeatLyrics,
  type Lyrics,
} from "@/lib/lyrics";
import { KaraokeLanguageTabs } from "@/components/KaraokeLanguageTabs";
import { useKaraokeLanguage } from "@/hooks/use-karaoke-language";
import { BackgroundPicker } from "@/components/BackgroundPicker";
import { LookPicker } from "@/components/LookPicker";
import { OverlayPicker } from "@/components/OverlayPicker";
import { FilterShop, type FilterGift } from "@/components/FilterShop";
import { FaceFilterOverlay, FaceFxDebug } from "@/components/FaceFilterOverlay";
import type { FilterKind } from "@/lib/face-filters";
import { LOOK_BEAUTY, type LookId } from "@/lib/video-filters";
import { startCameraEffects, type CameraEffectsComposer } from "@/lib/camera-effects";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { smartUploadMedia } from "@/lib/blob-upload";
import { createDraft } from "@/functions/posts";
import { listGiftCatalog, buyFilterForSelf } from "@/functions/wallet";
import { listKaraokeArtists, listKaraokeTracks, getKaraokeTrack } from "@/functions/karaoke";
import { prefetchMedia, rememberMedia } from "@/lib/media-cache";
import { commitCheckpoint, trimCheckpoint } from "@/lib/audio-splice";
import * as videoSplice from "@/lib/video-splice";
import { openSelfieCamera, buildCombinedRecorder } from "@/lib/camera-capture";
import {
  startVirtualBackground,
  DEFAULT_BACKGROUND,
  MIC_BACKGROUNDS,
  type BackgroundId,
  type VirtualBackgroundComposer,
} from "@/lib/virtual-background";
import { findHeadphones } from "@/lib/audio-output";
import {
  currentRoute,
  latencyCorrection,
  rememberTake,
  type ListenRoute,
} from "@/lib/latency-calibration";
import { openLiveMonitor, type LiveMonitor } from "@/lib/live-monitor";
import { outputLatencySeconds } from "@/lib/vocal-chain";
import { hushPageAudio } from "@/lib/page-audio";
import {
  hasNativeEngine,
  hasNativeMonitor,
  monotonicOffset,
  NativeAudio,
  nativeOwnsMic,
  readNativeTake,
  sendAudioDiagnostics,
  type NativeTake,
} from "@/lib/native-audio";
import { measureVocalLead, shiftVocal } from "@/lib/take-sync";

export const Route = createFileRoute("/record")({
  // A song page's "Use this sound" button lands here with the track already picked, so recording
  // can start straight into the full-screen stage instead of routing back through the artist/track
  // picker — same shortcut TikTok's "Use this sound" gives you.
  validateSearch: (search: Record<string, unknown>): { trackId?: string } => ({
    trackId: typeof search.trackId === "string" ? search.trackId : undefined,
  }),
  component: RecordPage,
});

type KaraokeTrack = Awaited<ReturnType<typeof listKaraokeTracks>>[number];
type KaraokeArtist = Awaited<ReturnType<typeof listKaraokeArtists>>[number];
/** What the stage plays: a karaoke track, or a beat of the singer's own (BeatImport.tsx) dressed
 * the same way — its videoUrl the local file until it's uploaded. */
type StageTrack = Pick<KaraokeTrack, "id" | "title" | "artist" | "videoUrl">;

// Legacy Chromium-only constraint names ("goog*") aren't in the standard MediaTrackConstraints
// type, but are still honored today — and the plain boolean flags alone don't switch off every
// stage of Chromium's voice processing, so both are set.
type ChromeAudioConstraints = MediaTrackConstraints & {
  googEchoCancellation?: boolean;
  googEchoCancellation2?: boolean;
  googAutoGainControl?: boolean;
  googAutoGainControl2?: boolean;
  googNoiseSuppression?: boolean;
  googNoiseSuppression2?: boolean;
  googHighpassFilter?: boolean;
  googTypingNoiseDetection?: boolean;
};

// echoCancellation is deliberately off (it was on before). On Android, requesting it makes
// Chromium open the mic on the platform's VOICE_COMMUNICATION audio source instead of a plain
// MIC source — that's the only way to get the phone's own hardware AEC, but that audio source
// forces Android into a "call" audio session, and that session is what silently routes playback
// through the phone's built-in earpiece/speaker instead of a connected Bluetooth headset, even
// though the headset stays genuinely connected. What we lose by dropping AEC is its help with
// backing-track bleed into the mic — already covered by ducking the karaoke video to 35% volume
// during recording (below) and by the noise gate in mix-recording.ts, so this isn't relying on
// AEC as the only line of defense against that.
//
// Noise suppression and AGC are off too: the take is captured clean, like a studio mic, and the
// noise comes out afterward (noise-reduction.ts, run from prepareStems). The browser's suppressor
// is built for calls — on sung notes it leaves the voice watery — and AGC turned the gain up every
// time the singer stopped, which is what made the room come up loud between phrases. Both also
// change from moment to moment, which is exactly what the offline noise reduction can't follow:
// it learns the room from the whole take, so the room has to stay the same all the way through.
// Kept in sync with FixSectionEditor.tsx's copy, so a re-recorded section matches the take.
//
// `latency: 0` (the shortest capture buffering the device allows) isn't for the take — it's
// there because the live monitor below asks for these exact settings, and Chrome serves
// both captures from one open mic. Whichever opens first sets that mic's buffering, and it's
// usually this one, so asking only on the monitor's side left it on the default buffer. It
// changes nothing in the recorded audio, and the take's own sync reads the real value back from
// the track (measureRecordLatency).
const MIC_CONSTRAINTS: ChromeAudioConstraints & { latency?: ConstrainDouble } = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  sampleRate: { ideal: 48000 },
  channelCount: { ideal: 1 },
  latency: { ideal: 0 },
  googEchoCancellation: false,
  googEchoCancellation2: false,
  googAutoGainControl: false,
  googAutoGainControl2: false,
  googNoiseSuppression: false,
  googNoiseSuppression2: false,
  googHighpassFilter: false,
  googTypingNoiseDetection: false,
};

// The live monitor's capture: the exact settings the take itself uses — every bit of browser
// voice processing off, shortest buffering. The singer hears exactly what's being recorded, with
// nothing cleaned up. Noise suppression used to run here (with a mode switch to turn it off), but
// Chromium's processing works in 10ms frames with its own buffering on top, and that delay was
// what threw singers off the beat. With nothing switched on, Chrome skips that whole stage and
// hands the mic's samples straight to Web Audio. Matching MIC_CONSTRAINTS also lets Chrome serve
// both captures from the one open device instead of a second, differently-configured one.
const MONITOR_CONSTRAINTS = MIC_CONSTRAINTS;

/**
 * Measures how far behind the backing track a fresh take runs, from the moment the recorder
 * started. With headphones there's no backing-track bleed in the take for prepareStems to measure
 * this from afterward, so it's taken here, live, or the take lands off the beat by all of it:
 *
 * - the backing's own late start: the video is re-seeked to the segment start as the recorder
 *   starts, and is only audible again once that seek lands — commonly 100-300ms on a phone. Read
 *   from the video's playhead against the clock: where it was at the recorder's start is its
 *   position now minus the time since. The browser's playhead is the audible position (it's what
 *   video frames are synced to), so this already includes the output latency, Bluetooth included —
 *   except once the element is routed through Web Audio for a key change (`webAudioSeconds`);
 * - the mic's capture latency, from the track's own settings.
 *
 * The singer sang to what they heard, so the take runs late by exactly the sum. Reports the
 * running median after every sample, so a take finished before the probe is done still has one.
 */
function measureRecordLatency(
  video: HTMLVideoElement,
  expectedStart: number,
  recorderStartedAt: number,
  inputSeconds: number,
  webAudioSeconds: () => number,
  report: (seconds: number) => void,
): () => void {
  const samples: number[] = [];
  let last = -1;
  const timer = setInterval(() => {
    const elapsed = (performance.now() - recorderStartedAt) / 1000;
    if (elapsed > 4) {
      clearInterval(timer);
      return;
    }
    // Skips the stretch where the seek hasn't landed yet: the playhead has to actually be moving.
    if (elapsed < 0.3 || video.paused || video.seeking || video.currentTime === last) return;
    last = video.currentTime;
    const startedAt = video.currentTime - elapsed * video.playbackRate;
    samples.push(expectedStart - startedAt);
    const sorted = [...samples].sort((a, b) => a - b);
    const lag = sorted[Math.floor(sorted.length / 2)];
    report(Math.min(1.5, Math.max(-0.5, lag + inputSeconds + webAudioSeconds())));
  }, 100);
  return () => clearInterval(timer);
}

/** `active`: the recording mic is open (count-in and take). `monitor`: the live monitor runs — on
 * its own capture, so it can already be on before the take, from the moment the stage opens.
 * `nativeMic`: inside the Android app, on a take its engine records (native-audio.ts nativeOwnsMic):
 * the page opens no mic at all then. A second capture next to the engine's can cost it Android's
 * fast exclusive mic path, which is delay in the singer's ears. MediaRecorder still gets a track, a
 * silent one, so the page's take machinery (pauses, cuts, the camera's picture) runs as always;
 * the vocal comes from the engine. */
function useMicCapture(active: boolean, monitor: boolean, nativeMic: boolean) {
  const streamRef = useRef<MediaStream | null>(null);
  // Kept so resumeAudio() can wake the monitor from inside a tap — a phone suspends (iOS:
  // "interrupted") a page's AudioContexts while it's backgrounded, and one left suspended stops
  // the monitor after resuming a paused take.
  const monitorRef = useRef<LiveMonitor | null>(null);
  // Bumped whenever the OS kills a mic track out from under us (app backgrounded mid-pause, an
  // incoming call) so both captures below reopen instead of a resumed take recording a dead track.
  const [restartKey, setRestartKey] = useState(0);
  // Whether the recording mic is open right now — the point from which device labels are readable,
  // so headphone detection knows when to look again.
  const [micOpen, setMicOpen] = useState(false);

  // The stream MediaRecorder actually records from — nothing else ever touches this track.
  const silentCtxRef = useRef<AudioContext | null>(null);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    if (nativeMic) {
      // The engine opens the phone's mic itself; Android's permission has to be there first.
      NativeAudio.ensureMic()
        .then(({ granted }) => {
          if (cancelled) return;
          if (!granted) {
            toast.error(i18n.t("record.micDenied"));
            return;
          }
          // On no output device: a context that plays into the headphones (even silence) holds
          // the USB headset open, and Android then can't give the engine its direct fast path
          // to it: mic-to-ears 35ms instead of 11ms on the owner's phone (2026-12-24). Browsers
          // without sink options ignore the field (or refuse it) and open the default output.
          let ctx: AudioContext;
          try {
            ctx = new AudioContext({
              latencyHint: "playback",
              sinkId: { type: "none" },
            } as AudioContextOptions);
          } catch {
            ctx = new AudioContext({ latencyHint: "playback" });
          }
          silentCtxRef.current = ctx;
          // Held until the record press (resumeAudio): a running context can still open the
          // headphones where sink options aren't supported, right when the engine is asking for
          // the direct path. Its silent track has nothing to give before the take anyway.
          ctx.suspend().catch(() => {});
          streamRef.current = ctx.createMediaStreamDestination().stream;
          setMicOpen(true);
        })
        .catch(() => toast.error(i18n.t("record.micDenied")));
      return () => {
        cancelled = true;
        streamRef.current = null;
        silentCtxRef.current?.close().catch(() => {});
        silentCtxRef.current = null;
        setMicOpen(false);
      };
    }

    navigator.mediaDevices
      .getUserMedia({ audio: MIC_CONSTRAINTS })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        setMicOpen(true);
        stream.getAudioTracks()[0]?.addEventListener("ended", () => {
          if (!cancelled) setRestartKey((k) => k + 1);
        });
        // Nothing else reads this capture: a level meter used to run here, its own AudioContext
        // and an analyser redrawn every animation frame, re-rendering this whole page ~60 times
        // a second through every take while nothing showed the levels. That was a second
        // real-time audio thread and constant CPU load beside the live monitor; gone (2026-12-23).
      })
      .catch(() => toast.error(i18n.t("record.micDenied")));

    return () => {
      cancelled = true;
      streamRef.current?.getTracks().forEach((t) => t.stop());
      // Cleared so the recorder-setup effect waits for the reopened stream rather than starting
      // on the one just stopped.
      streamRef.current = null;
      setMicOpen(false);
    };
  }, [active, restartKey, nativeMic]);

  // Live monitor ("Hear Yourself") gets its own, fully independent mic capture — a second
  // getUserMedia() call, its own MediaStreamTrack, opened only while monitoring is actually on.
  // It is never the same track object MediaRecorder above is recording. Two earlier attempts
  // shared the recording track itself (first straight into ctx.destination, then through a
  // second <audio> element) — attaching a second live consumer to a track that already has
  // echoCancellation running on it changes what the browser's echo canceller treats as its own
  // reference signal, which can corrupt the actual recorded audio (duplicated/phased-sounding
  // takes) independently of whether the monitor was even audible. A second, unrelated capture
  // can't do that — whatever happens to it has no path back into the track being recorded.
  //
  // The monitor itself — its low-latency context and backlog draining, or the native one inside
  // the Android app — lives in live-monitor.ts, shared with Studio's vocal-layer recorder.
  useEffect(() => {
    if (!monitor) return;
    let cancelled = false;
    let handle: LiveMonitor | undefined;

    (async () => {
      // Inside the app nothing of the page's may play into the headphones while the engine asks
      // Android for their direct path (page-audio.ts): it is refused for as long as anything does.
      if (hasNativeMonitor()) await hushPageAudio();
      const opened = await openLiveMonitor(
        MONITOR_CONSTRAINTS,
        () => {
          if (!cancelled) setRestartKey((k) => k + 1);
        },
        { stage: true },
      );
      if (cancelled) {
        opened.dispose();
        return;
      }
      handle = opened;
      monitorRef.current = handle;
      // The mic permission just granted above is what makes real device labels available. Not
      // awaited, so the hint never holds up the monitor itself.
      findHeadphones().then((headphone) => {
        if (!cancelled && headphone && /bluetooth/i.test(headphone.label)) {
          toast.info(i18n.t("record.monitorBluetoothLatency"));
        }
      });
    })().catch(() => {}); // monitor is optional — a failure here shouldn't interrupt recording

    return () => {
      cancelled = true;
      if (monitorRef.current === handle) monitorRef.current = null;
      handle?.dispose();
    };
  }, [monitor, restartKey]);

  const resumeAudio = () => {
    monitorRef.current?.resume();
    silentCtxRef.current?.resume().catch(() => {});
  };

  return {
    stream: streamRef,
    resumeAudio,
    micOpen,
  };
}

// Opens the raw selfie camera and, whenever a virtual background is chosen, layers a live
// segment→composite loop (virtual-background.ts) on top of it — the returned stream is always
// what should actually be shown/recorded, whether that's the plain camera feed ("none") or the
// background-replaced one. Keeping preview and recording on the exact same stream means what you
// see while framing the shot is exactly what ends up in the take.
//
// `mirrored` says whether the returned stream is already flipped (the background composer draws
// the singer mirrored so scene text like the logo reads correctly) — the preview only applies its
// own CSS mirror when it isn't.
function useSelfieCameraStream(
  enabled: boolean,
  backgroundId: BackgroundId,
  onDenied: () => void,
): { stream: MediaStream | null; mirrored: boolean } {
  const [rawStream, setRawStream] = useState<MediaStream | null>(null);
  const [outputStream, setOutputStream] = useState<MediaStream | null>(null);
  const composerRef = useRef<VirtualBackgroundComposer | null>(null);
  const sourceVideoRef = useRef<HTMLVideoElement | null>(null);
  // Bumped when the OS ends the camera track (app backgrounded while a take sits paused, another
  // app grabbing the camera) so the selfie reopens on its own rather than resuming the take on a
  // dead track — black/frozen video from that point on.
  const [reopenKey, setReopenKey] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setRawStream(null);
      return;
    }
    let cancelled = false;
    openSelfieCamera()
      .then((camStream) => {
        if (cancelled) {
          camStream.getTracks().forEach((t) => t.stop());
          return;
        }
        camStream.getVideoTracks()[0]?.addEventListener("ended", () => {
          if (cancelled) return;
          // Dropping the dead stream right away (rather than leaving it in place until the new
          // one opens) is what makes record.tsx's recorder setup wait for the reopened camera.
          setRawStream(null);
          setReopenKey((k) => k + 1);
        });
        setRawStream(camStream);
      })
      .catch(() => onDenied());
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, reopenKey]);

  // A hidden <video> (never attached to the DOM, same technique video-splice.ts uses for its own
  // offscreen decoding) plays the raw stream purely as a frame source for the segmenter — the
  // visible preview is driven by `outputStream` instead, so it can be swapped to the composited
  // canvas stream without the raw feed itself ever needing to change.
  useEffect(() => {
    if (!rawStream) {
      sourceVideoRef.current = null;
      return;
    }
    const source = document.createElement("video");
    source.muted = true;
    source.playsInline = true;
    source.srcObject = rawStream;
    source.play().catch(() => {});
    sourceVideoRef.current = source;
    // Browsers pause media elements while the page is hidden; without this the composer would
    // keep drawing the one frame it had when the app was backgrounded.
    const replay = () => {
      if (!document.hidden) source.play().catch(() => {});
    };
    document.addEventListener("visibilitychange", replay);
    return () => {
      document.removeEventListener("visibilitychange", replay);
      rawStream.getTracks().forEach((t) => t.stop());
      source.pause();
      source.srcObject = null;
      if (sourceVideoRef.current === source) sourceVideoRef.current = null;
    };
  }, [rawStream]);

  // Tears down whatever composer belongs to this camera session the moment that session ends
  // (a new rawStream, camera turned off, or unmount) — kept separate from the retarget effect
  // below so switching between backgrounds mid-session doesn't trip this cleanup.
  useEffect(() => {
    return () => {
      composerRef.current?.stop();
      composerRef.current = null;
    };
  }, [rawStream]);

  useEffect(() => {
    if (!rawStream) {
      setOutputStream(null);
      return;
    }
    if (backgroundId === "none") {
      composerRef.current?.stop();
      composerRef.current = null;
      setOutputStream(rawStream);
      return;
    }
    // Already running for this session — just retarget it at the newly picked background instead
    // of tearing down and reloading the segmentation model again.
    if (composerRef.current) {
      composerRef.current.setBackground(backgroundId);
      return;
    }
    let cancelled = false;
    const source = sourceVideoRef.current;
    if (!source) return;
    const begin = () => {
      startVirtualBackground(source, backgroundId)
        .then((composer) => {
          if (cancelled) {
            composer.stop();
            return;
          }
          composerRef.current = composer;
          setOutputStream(composer.stream);
        })
        .catch((err) => {
          console.error(err);
          setOutputStream(rawStream); // fall back to the plain feed rather than a stuck preview
        });
    };
    if (source.readyState >= 2) begin();
    else source.addEventListener("loadeddata", begin, { once: true });
    return () => {
      cancelled = true;
      source.removeEventListener("loadeddata", begin);
    };
  }, [rawStream, backgroundId]);

  return { stream: outputStream, mirrored: !!outputStream && outputStream !== rawStream };
}

// Second compositing stage, chained after useSelfieCameraStream's own output: bakes a whole-frame
// "look" grade and/or a persistent face-tracked overlay prop into `baseStream` (see
// camera-effects.ts). Mirrors useSelfieCameraStream's own structure (hidden source <video>,
// composer ref torn down on stream change, retarget-in-place when only the look/overlay changes)
// so the two stages stay easy to reason about side by side. Stays on the zero-overhead passthrough
// path — baseStream itself, no extra canvas — whenever neither a look nor an overlay is active,
// same as the background stage skips its own canvas pass for backgroundId "none".
function useCameraEffectsStream(
  baseStream: MediaStream | null,
  lookId: LookId,
  overlayKind: FilterKind | null,
) {
  const [outputStream, setOutputStream] = useState<MediaStream | null>(null);
  const composerRef = useRef<CameraEffectsComposer | null>(null);
  const sourceVideoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (!baseStream) {
      sourceVideoRef.current = null;
      return;
    }
    const source = document.createElement("video");
    source.muted = true;
    source.playsInline = true;
    source.srcObject = baseStream;
    source.play().catch(() => {});
    sourceVideoRef.current = source;
    const replay = () => {
      if (!document.hidden) source.play().catch(() => {});
    };
    document.addEventListener("visibilitychange", replay);
    return () => {
      document.removeEventListener("visibilitychange", replay);
      source.pause();
      source.srcObject = null;
      if (sourceVideoRef.current === source) sourceVideoRef.current = null;
    };
  }, [baseStream]);

  useEffect(() => {
    return () => {
      composerRef.current?.stop();
      composerRef.current = null;
    };
  }, [baseStream]);

  useEffect(() => {
    if (!baseStream) {
      setOutputStream(null);
      return;
    }
    if (lookId === "none" && !overlayKind) {
      composerRef.current?.stop();
      composerRef.current = null;
      setOutputStream(baseStream);
      return;
    }
    if (composerRef.current) {
      composerRef.current.setLook(lookId);
      composerRef.current.setOverlay(overlayKind);
      return;
    }
    let cancelled = false;
    const source = sourceVideoRef.current;
    if (!source) return;
    const begin = () => {
      startCameraEffects(source, { lookId, overlayKind })
        .then((composer) => {
          if (cancelled) {
            composer.stop();
            return;
          }
          composerRef.current = composer;
          setOutputStream(composer.stream);
        })
        .catch((err) => {
          console.error(err);
          setOutputStream(baseStream);
        });
    };
    if (source.readyState >= 2) begin();
    else source.addEventListener("loadeddata", begin, { once: true });
    return () => {
      cancelled = true;
      source.removeEventListener("loadeddata", begin);
    };
  }, [baseStream, lookId, overlayKind]);

  return outputStream;
}

function formatTime(s: number) {
  const m = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(Math.floor(s % 60)).padStart(2, "0");
  return `${m}:${ss}`;
}

// Spaces the scrub bar's time markers so a short freestyle take and a five-minute one both end up
// with a readable handful of ticks instead of either one bare line or an illegible comb.
function pickTickInterval(totalSeconds: number): number {
  if (totalSeconds <= 15) return 2;
  if (totalSeconds <= 40) return 5;
  if (totalSeconds <= 90) return 10;
  if (totalSeconds <= 240) return 30;
  return 60;
}

type Phase = "idle" | "recording" | "paused" | "finished";

// Flat brand colors rotated across same-purpose elements (avatar rings, icon badges, level-meter
// bars) so a grid, list, or equalizer reads as lively rather than monotonous, without ever
// blending two into a gradient on a single element.
const BRAND_COLOR_ROTATION = [
  "bg-brand-coral",
  "bg-brand-indigo",
  "bg-brand-gold",
  "bg-brand-teal",
];
/** A take shorter than this, left behind, is a false start — not kept as a draft. Seconds. */
const MIN_DRAFT_SECONDS = 3;

function RecordPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<Phase>("idle");
  const [seconds, setSeconds] = useState(0);
  // True the instant Finish is tapped, well before finishMutation.isPending flips (which only
  // happens once its .mutate() call actually fires) — see finishRecording below. For a camera
  // take, stopping the recorder can itself trigger a slow real-time video-splice re-encode
  // (commitCheckpoint, when there's a prior pause/rewind checkpoint to fold in) before the
  // mutation ever starts, and that gap used to show nothing but the frozen/still-live camera
  // preview with no indication anything had happened. This flag drives the processing overlay for
  // that entire window instead, so it appears with zero perceived delay.
  const [finishing, setFinishing] = useState(false);
  const [karaokeOpen, setKaraokeOpen] = useState(false);
  const [selectedTrack, setSelectedTrack] = useState<StageTrack | null>(null);
  // Set when the stage is playing the singer's own beat rather than a karaoke track. It's uploaded
  // as soon as it's picked, alongside the take, so finishing doesn't wait on it; a failed upload
  // is tried again when the take is saved.
  const [beat, setBeat] = useState<PickedBeat | null>(null);
  const beatUploadRef = useRef<Promise<string> | null>(null);
  // The lyrics pad (lyrics.ts) for a beat: kept on the phone under the beat until the take is
  // saved, then sent up with the draft.
  const [lyrics, setLyrics] = useState<Lyrics>(EMPTY_LYRICS);
  const lyricsKeyRef = useRef<string | null>(null);
  const [lyricsEditorOpen, setLyricsEditorOpen] = useState(false);
  const updateLyrics = (patch: Partial<Lyrics>) =>
    setLyrics((prev) => {
      const next = normalizeLyrics({ ...prev, ...patch });
      if (lyricsKeyRef.current) rememberBeatLyrics(lyricsKeyRef.current, next);
      return next;
    });
  useEffect(() => {
    if (!beat?.file) return;
    const url = beat.url;
    return () => URL.revokeObjectURL(url);
  }, [beat]);
  const uploadBeat = (picked: PickedBeat) => {
    const file = picked.file;
    // An instrumental from the vocal remover is already in storage.
    if (!file) {
      beatUploadRef.current = Promise.resolve(picked.url);
      return beatUploadRef.current;
    }
    const pending = smartUploadMedia(file, `beat-${Date.now()}.${picked.ext}`).then(({ url }) => {
      // Studio opens on this backing — hand it the bytes instead of downloading them back.
      rememberMedia(url, file);
      return url;
    });
    beatUploadRef.current = pending;
    pending.catch(() => {
      if (beatUploadRef.current === pending) beatUploadRef.current = null;
    });
    return pending;
  };
  // A track that's been picked (from the browser, or a "Use this sound" deep link) but hasn't
  // been confirmed into `selectedTrack` yet — while this is set, KaraokeSegmentPicker shows
  // instead of the full recording stage, so every path into a song stops at "whole song or just a
  // part?" before the camera/mic ever come up.
  const [pendingTrack, setPendingTrack] = useState<KaraokeTrack | null>(null);
  // Where in the song the recording's playback should start, chosen on the segment picker —
  // 0 for "full song", or wherever the user trimmed the range to for "choose a part". Reset
  // alongside selectedTrack whenever the user backs out of the recording stage.
  const [segmentStart, setSegmentStart] = useState(0);
  // Where a "choose a part" take ends on the song's timeline — recording stops itself there.
  // null for the whole song, which instead stops when the backing video runs out.
  const [segmentEnd, setSegmentEnd] = useState<number | null>(null);
  const search = Route.useSearch();
  // A sound page's "Use this sound" button (see routes/sound_.$id.tsx) sends the user here with
  // ?trackId=... instead of a full track object — fetch it once and drop straight into the
  // full-screen stage the same way picking it from the artist/track browser would.
  const { data: deepLinkedTrack } = useQuery({
    queryKey: ["karaokeTrack", search.trackId],
    queryFn: () => getKaraokeTrack({ data: { id: search.trackId! } }),
    enabled: !!search.trackId,
  });
  // Only auto-select once, the moment the deep-linked track first loads — otherwise tapping the
  // clear-track (X) button would immediately re-select it, since that also sets selectedTrack back
  // to null and this effect would fire again.
  const appliedDeepLinkRef = useRef(false);
  useEffect(() => {
    if (deepLinkedTrack && !appliedDeepLinkRef.current) {
      appliedDeepLinkRef.current = true;
      setPendingTrack(deepLinkedTrack);
    }
  }, [deepLinkedTrack]);
  // Defaults to on — hearing yourself as you sing is the point, so it should just work the
  // moment you start recording rather than requiring a tap to discover. localStorage still lets
  // an explicit "no" from a previous session stick.
  const [monitorEnabled, setMonitorEnabled] = useState(true);
  // Rewind-and-punch-in: previewSeconds tracks the live drag position while the user is
  // scrubbing the timeline backward; cutConfirm holds the target once they release, gating the
  // "delete back to here and re-record?" dialog.
  const [previewSeconds, setPreviewSeconds] = useState<number | null>(null);
  const [cutConfirm, setCutConfirm] = useState<number | null>(null);
  // Records the user's own camera alongside the mic, composited as a small self-preview over the
  // karaoke video, so the resulting take is an actual performance video (see finishMutation)
  // instead of audio-only. Pause/rewind-fix work exactly like the audio-only flow (same
  // baseBlobRef/checkpoint architecture below) — the only difference is which splice
  // implementation the checkpoint/cut call sites use: audio-splice.ts (instant, in-memory buffer
  // slicing) when !cameraEnabled, video-splice.ts (plays segments through a canvas + MediaRecorder
  // re-encode — see that file) when cameraEnabled.
  const [cameraEnabled, setCameraEnabled] = useState(false);
  // Which virtual background (if any) replaces whatever's actually behind the singer. Every camera
  // opens on the branded Studio 26 backdrop (DEFAULT_BACKGROUND) until the user picks something
  // else — "none" keeps the real camera feed. Not persisted across visits: the Studio 26 backdrop
  // is always the first thing a new session sees.
  const [backgroundId, setBackgroundId] = useState<BackgroundId>(DEFAULT_BACKGROUND);
  // A face-filter gift (party hat, sunglasses, ...) currently playing over the camera preview —
  // see FaceFilterOverlay.tsx. Unlike backgroundId this is transient: it's cleared automatically
  // a few seconds after being set, by the overlay's own onDone callback, not by the user.
  const [activeFilter, setActiveFilter] = useState<FilterKind | null>(null);
  // Whole-frame "look" grade (video-filters.ts) — Photoshop/Instagram-style filters (HD, vivid,
  // black & white...), as opposed to backgroundId's scene replacement. Persisted the same way.
  const [lookId, setLookId] = useState<LookId>("none");
  // A face-tracked overlay prop (hat, mask, crown, mic...) pinned on for the whole take — the
  // permanent counterpart to activeFilter's few-seconds gift, picked from OverlayPicker instead of
  // bought from FilterShop. Not persisted: every visit opens with no prop.
  const [stickyOverlay, setStickyOverlay] = useState<FilterKind | null>(null);
  // Which floating tray (if any) is open over the immersive full-screen stage below — the
  // TikTok-style icon rail opens one of these instead of the settings-card rows the idle/no-track
  // page still uses.
  // Tap the selfie to blow it up — the corner thumbnail is far too small to judge eye color or a
  // lip tint on. Also opens big on its own when a face filter is picked, and shrinks back when a
  // take starts so it never sits over the lyrics while singing.
  const [selfieExpanded, setSelfieExpanded] = useState(false);
  const [openPanel, setOpenPanel] = useState<
    "background" | "filters" | "pitch" | "looks" | "overlay" | null
  >(null);
  // Manual key change for the backing track (± semitones), set live from the pitch rail control
  // below. Real pitch shifting, not a playbackRate trick — see pitchGraphRef/applyLivePitch: a
  // Tone.PitchShift node is spliced into the video's Web Audio graph on demand, and the same
  // fixed-ratio shift (shiftPitchSemitones in pitch-correct.ts) is re-applied to the backing
  // track's audio when the take is mixed down in finishMutation, so the exported take matches the
  // key the vocal was actually sung against.
  const [pitchSemitones, setPitchSemitones] = useState(0);
  const camVideoRef = useRef<HTMLVideoElement | null>(null);
  // The stream actually shown in camVideoRef and fed to the recorder — the plain camera feed, or
  // the live background-replaced one from useSelfieCameraStream once a background is picked. Kept
  // in a ref (in addition to the hook's own state) so the recording-start effect below, which
  // polls on an interval rather than re-running per render, always reads the latest value.
  const effectiveCamStreamRef = useRef<MediaStream | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // The video element's Web Audio graph, built lazily the first time the pitch control is actually
  // used — see ensurePitchGraph/applyLivePitch below. Left untouched (native <video> playback,
  // videoSourceRef/pitchShiftRef stay null) for anyone who never touches pitch, so there's zero
  // latency or quality cost for the common case.
  const videoSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const pitchShiftRef = useRef<Tone.PitchShift | null>(null);
  // How late this take runs behind the backing — see measureRecordLatency. Seconds. Stored with
  // the take: the measurement plus what this phone's measurements have been found to miss on the
  // way the singer is listening (latency-calibration.ts).
  const recordLatencyRef = useRef(0);
  // The measurement alone and the route it was taken on, for Studio to learn that correction from
  // when it finds the take's bleed.
  const measuredLatencyRef = useRef(0);
  const latencyRouteRef = useRef<ListenRoute | null>(null);
  // Inside the Android app a take is recorded by the native engine (native-audio.ts): it plays the
  // karaoke track's sound itself, the <video> goes muted and only shows the picture, and the mic is
  // recorded on the same audio stream, so the take is placed against the song from the stream's
  // own timestamps. The browser recording still runs alongside, as it always has: it's the camera
  // take's picture, and the fallback if anything native fails. Decided per take, at its start: the
  // track's sound has to be loaded natively by then, and a key change keeps the browser path (the
  // engine has no pitch shifter).
  const [nativeBackingUrl, setNativeBackingUrl] = useState<string | null>(null);
  const nativeTakeRef = useRef(false);
  // Set when a native call fails mid-take: that take is saved from the browser recording.
  const nativeFailedRef = useRef(false);
  // The page recorded only silence on this take (the engine owns the mic): no browser fallback.
  const nativeSilentRef = useRef(false);
  // A camera take with the engine owning the mic has no voice in its video to line the vocal up
  // by, so it's lined up by clock: when the video started (performance.now), the page clock's
  // offset to the engine's (CLOCK_MONOTONIC), and the camera's own delay from capture to recorder.
  const nativeVideoStartRef = useRef<number | null>(null);
  const nativeClockOffsetRef = useRef<number | null>(null);
  const cameraDelayRef = useRef(0);
  // Where the backing resumes after a cut; a plain resume carries on from where it paused.
  const nativeFromRef = useRef<number | null>(null);
  const nativeFinishRef = useRef<Promise<NativeTake | null> | null>(null);
  // Ends the native take and writes it out; null if there's nothing usable.
  const finishNativeTake = (): Promise<NativeTake | null> =>
    NativeAudio.takeFinish()
      .then((r) => ("empty" in r ? null : r))
      .catch((err) => {
        console.warn("[native] take not written", err);
        return null;
      });
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  // Everything committed before the currently-live MediaRecorder segment — every pause, scrub
  // checkpoint, or confirmed cut folds the live segment into this (see audio-splice.ts) and
  // throws the MediaRecorder instance away, rather than trying to pause/resume one continuous
  // recorder. That's what makes an arbitrary mid-recording cut possible: a WebM chunk stream can
  // only be decoded from its own start, so there's no way to snip a "resumed" recorder's stream
  // in the middle — but decoding, slicing and re-concatenating whole takes works from any blob.
  const baseBlobRef = useRef<Blob | null>(null);
  // Which splice implementation baseBlobRef's contents actually need (audio-splice.ts vs
  // video-splice.ts) — set alongside baseBlobRef every time a recorder is (re)created, and read
  // by confirmCut, which runs outside that effect.
  const spliceRef = useRef<{
    commitCheckpoint: typeof commitCheckpoint;
    trimCheckpoint: typeof trimCheckpoint;
  }>({ commitCheckpoint, trimCheckpoint });
  // Resolves once a live recorder's audio has been folded into baseBlobRef; awaited before
  // anything (finish, a new scrub) reads baseBlobRef so it never races an in-flight checkpoint.
  const checkpointPromiseRef = useRef<Promise<void>>(Promise.resolve());
  // Every recorder's fold-into-baseBlobRef runs on this one queue, in stop order. A camera take's
  // commit is a real-time re-encode (video-splice.ts) that can easily outlast a short pause, and
  // without the queue a quick pause → continue → pause would start a second commit from the
  // still-stale baseBlobRef and the later finisher would silently drop the earlier segment.
  const commitChainRef = useRef<Promise<void>>(Promise.resolve());
  // The backing video's exact position when a scrub began — where "no real rewind" snaps it back
  // to. `seconds` is only a whole-second ticker, so snapping to it could leave the backing up to
  // a second out of step with what was actually recorded.
  const scrubOriginRef = useRef<number | null>(null);
  const checkpointResolveRef = useRef<(() => void) | null>(null);
  const stopModeRef = useRef<"checkpoint" | "finish">("checkpoint");
  // Bumped whenever a take is thrown away (backing out of the stage). Each recorder remembers the
  // value it started under, and a stop that lands after the bump is dropped — otherwise a stale
  // segment could fold itself into the next song's take, still in flight from the abandoned one.
  const takeRef = useRef(0);
  // Takes left behind mid-way that are being saved as drafts (keepUnfinishedTake): take → its
  // audio committed so far. A checkpoint still in flight when the take was left lands here
  // instead of in baseBlobRef, which by then belongs to the next take.
  const keptTakesRef = useRef(new Map<number, Blob | null>());
  // Recorders whose stop has already been handled — one not in here still has its whole take
  // coming (MediaRecorder hands over every chunk at stop), so keepUnfinishedTake can claim it.
  const deliveredRecordersRef = useRef(new WeakSet<MediaRecorder>());
  // The sticky "couldn't save — try again" toast, dismissed once a new take or another song
  // makes the failed take moot.
  const saveErrorToastRef = useRef<string | number | undefined>(undefined);
  const dismissSaveError = () => {
    if (saveErrorToastRef.current !== undefined) toast.dismiss(saveErrorToastRef.current);
    saveErrorToastRef.current = undefined;
  };
  // Whether recording was actively running when a scrub gesture began, so releasing without a
  // real rewind (or answering "no" to the cut prompt) knows whether to resume or stay paused.
  const wasRecordingRef = useRef(false);
  const recording = phase === "recording";
  // 3-2-1 pre-roll before a fresh take (null when not counting). The mic opens as soon as the
  // countdown starts, so the stream is already live by "go" and the recorder starts instantly.
  const [countdown, setCountdown] = useState<number | null>(null);
  // Hearing yourself only ever runs through headphones — out of a phone speaker it just feeds
  // back into the mic — so without them it stays off and its rail button isn't shown at all.
  const [headphonesOn, setHeadphonesOn] = useState(false);
  // For the recorder-setup effect, which doesn't re-run when headphones come and go.
  const headphonesOnRef = useRef(false);
  headphonesOnRef.current = headphonesOn;
  const monitorActive = phase === "recording" || phase === "paused" || countdown !== null;
  const monitorOn = monitorEnabled && headphonesOn;
  // With headphones on, hearing yourself starts as soon as the stage is up — the moment its button
  // shows — not only once a take starts; off again while a finished take plays back.
  const stageOpen = !!selectedTrack && !pendingTrack && phase !== "finished";
  const monitorLive = monitorOn && (stageOpen || monitorActive);
  // A take the app's engine will record: the track's sound is loaded natively and there's no key
  // change (the engine has no pitch shifter). Same rule startOrResume decides the take by.
  const nativeEligible =
    !!nativeBackingUrl &&
    nativeBackingUrl === selectedTrack?.videoUrl &&
    !beat &&
    pitchSemitones === 0;
  const [nativeOwns, setNativeOwns] = useState(false);
  useEffect(() => {
    nativeOwnsMic().then(setNativeOwns);
  }, []);
  const { stream, resumeAudio, micOpen } = useMicCapture(
    monitorActive,
    monitorLive,
    nativeOwns && nativeEligible,
  );

  // Remember the monitor preference across visits, same as any other studio setting — but only
  // once someone's actually made a choice. No stored value yet means "first time here," which
  // keeps the on-by-default above rather than snapping it back off.
  useEffect(() => {
    const stored = localStorage.getItem("hh:monitorEnabled");
    if (stored != null) setMonitorEnabled(stored === "1");
    // The old monitor-mode switch is gone; drop its leftover preference.
    localStorage.removeItem("hh:monitorDirect");
  }, []);

  // Headphones turn monitoring on by themselves — the one setup where hearing yourself can't feed
  // back. Only when they're first seen (on this visit, or plugged in later), so switching it off
  // with the rail button sticks until the headphones are actually reconnected. Device labels need
  // mic permission, so this looks again the moment the recording mic is actually open — a fixed
  // retry a second after tapping record missed it whenever the permission prompt took longer.
  const headphonesSeenRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    const check = () =>
      findHeadphones().then((headphone) => {
        if (cancelled) return;
        if (headphone && !headphonesSeenRef.current) setMonitorEnabled(true);
        headphonesSeenRef.current = !!headphone;
        setHeadphonesOn(!!headphone);
      });
    check();
    navigator.mediaDevices?.addEventListener?.("devicechange", check);
    return () => {
      cancelled = true;
      navigator.mediaDevices?.removeEventListener?.("devicechange", check);
    };
  }, [micOpen]);

  const toggleMonitor = () => {
    setMonitorEnabled((prev) => {
      const next = !prev;
      localStorage.setItem("hh:monitorEnabled", next ? "1" : "0");
      return next;
    });
  };

  // Opens (or tears down) the camera as soon as the toggle changes — independent of `phase` —
  // so the self-preview is already framed and ready before the user taps record, the same way
  // the mic-level meter is already live before recording starts. Background replacement (if any)
  // is layered on top by the hook itself; the effect below just mirrors whichever stream comes
  // back into the preview element and the ref the recorder reads from.
  const { stream: backgroundStream, mirrored: selfieMirrored } = useSelfieCameraStream(
    cameraEnabled,
    backgroundId,
    () => {
      toast.error(t("record.cameraDenied"));
      setCameraEnabled(false);
    },
  );
  // Second stage on top of the background composer's own output — bakes the look grade and any
  // pinned overlay prop in, so the preview and the recorded stream stay identical the same way
  // backgroundId's replacement already does (see useCameraEffectsStream above).
  const selfieStream = useCameraEffectsStream(backgroundStream, lookId, stickyOverlay);
  useEffect(() => {
    effectiveCamStreamRef.current = selfieStream;
    if (camVideoRef.current) camVideoRef.current.srcObject = selfieStream;
  }, [selfieStream]);
  // Same reason as the hidden source videos inside the camera hooks: coming back to the app after
  // a pause, the self-preview should be live again, not frozen on its last frame.
  useEffect(() => {
    const replay = () => {
      if (!document.hidden) camVideoRef.current?.play().catch(() => {});
    };
    document.addEventListener("visibilitychange", replay);
    return () => document.removeEventListener("visibilitychange", replay);
  }, []);

  // Remembers the last look/overlay pick across visits, same pattern as monitorEnabled above. The
  // background is deliberately NOT restored: every visit opens on the Studio 26 backdrop
  // (DEFAULT_BACKGROUND), and the old saved pick is cleared so it can't come back.
  useEffect(() => {
    localStorage.removeItem("hh:backgroundId");
    // A prop is a per-take choice, not a setting: every visit opens with none, and an old saved
    // pick is cleared so it can't come back.
    localStorage.removeItem("hh:stickyOverlay");
    const storedLook = localStorage.getItem("hh:lookId");
    if (storedLook) setLookId(storedLook as LookId);
  }, []);
  const chooseBackground = (id: BackgroundId) => {
    setBackgroundId(id);
    if (MIC_BACKGROUNDS.has(id)) toast.info(t("record.bg.micHint"));
  };
  const chooseLook = (id: LookId) => {
    setLookId(id);
    if (LOOK_BEAUTY[id]) setSelfieExpanded(true);
    localStorage.setItem("hh:lookId", id);
  };
  const chooseOverlay = (kind: FilterKind | null) => {
    setStickyOverlay(kind);
  };

  // Splices the video element into a Web Audio graph the first time it's needed, via a native
  // MediaElementAudioSourceNode feeding a real Tone.PitchShift node (a granular pitch shifter —
  // the same "resample + overlap-add" technique pitch-correct.ts already uses for Autotune, not a
  // playbackRate trick, so the key actually changes without changing tempo). Building this once
  // and reusing it across pitch changes is required by the Web Audio spec anyway: an
  // HTMLMediaElement can only ever have one MediaElementAudioSourceNode created from it.
  const ensurePitchGraph = async () => {
    if (pitchShiftRef.current || !videoRef.current) return;
    await Tone.start();
    const rawContext = Tone.getContext().rawContext as unknown as AudioContext;
    const source = rawContext.createMediaElementSource(videoRef.current);
    const pitchShift = new Tone.PitchShift({ pitch: 0, windowSize: 0.1 });
    videoSourceRef.current = source;
    pitchShiftRef.current = pitchShift;
    // Starts bypassed — connected straight to the speakers rather than through pitchShift — so a
    // take stays at perfectly native quality/sync until the singer actually asks for a key change.
    Tone.connect(source, Tone.getDestination());
  };

  // Rewires the graph between "straight to speakers" and "through the pitch shifter" so a shift
  // back to 0 semitones is bit-for-bit native playback again, not just a pitchShift node parked at
  // a no-op ratio — that would keep paying its ~100ms grain latency (a visible lip-sync drift
  // against the lyrics) even when the singer isn't actually changing key.
  const applyLivePitch = async (semitones: number) => {
    await ensurePitchGraph();
    const source = videoSourceRef.current;
    const pitchShift = pitchShiftRef.current;
    if (!source || !pitchShift) return;
    Tone.disconnect(source);
    pitchShift.disconnect();
    if (semitones === 0) {
      Tone.connect(source, Tone.getDestination());
    } else {
      pitchShift.pitch = semitones;
      Tone.connect(source, pitchShift);
      pitchShift.connect(Tone.getDestination());
    }
  };

  const PITCH_LIMIT_SEMITONES = 6;
  const adjustPitch = (delta: number) => {
    const next = Math.min(
      PITCH_LIMIT_SEMITONES,
      Math.max(-PITCH_LIMIT_SEMITONES, pitchSemitones + delta),
    );
    if (next === pitchSemitones) return;
    setPitchSemitones(next);
    applyLivePitch(next).catch(() => {});
  };

  // Belt-and-suspenders cleanup for the pitch graph on a full unmount (navigating away mid-take,
  // not just backToTrackPicker's "pick a different song") — otherwise the Tone.PitchShift node's
  // internal delay lines/processing keep running after the component using them is gone.
  useEffect(() => {
    return () => {
      pitchShiftRef.current?.dispose();
      pitchShiftRef.current = null;
      videoSourceRef.current = null;
    };
  }, []);

  // Same catalog the feed's "send a gift" sheet uses (GiftSheet in routes/index.tsx) — filter
  // gifts (filterKind set) show up here as things you can buy for yourself; the exact same rows
  // work as ordinary gifts to send to someone else from the feed.
  const { data: giftCatalog } = useQuery({
    queryKey: ["giftCatalog"],
    queryFn: () => listGiftCatalog(),
    enabled: cameraEnabled,
  });
  const filterGifts: FilterGift[] = (giftCatalog ?? []).filter((g) => g.filterKind);
  const filterMutation = useMutation({
    mutationFn: (giftId: string) => buyFilterForSelf({ data: { giftId } }),
    onSuccess: (res) => {
      setActiveFilter(res.filterKind as FilterKind);
      queryClient.invalidateQueries({ queryKey: ["currentUser"] });
      queryClient.invalidateQueries({ queryKey: ["wallet"] });
    },
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });

  useEffect(() => {
    if (phase === "recording") {
      timerRef.current = setInterval(() => setSeconds((s) => s + 1), 1000);
    } else {
      clearInterval(timerRef.current);
    }
    return () => clearInterval(timerRef.current);
  }, [phase]);

  // On a phone especially, the backing track plays out of the speaker right next to the mic and
  // bleeds straight into the recording. Ducking playback while actively recording (still clearly
  // audible to follow along, just quieter) cuts down how much of that bleed reaches the mic in
  // the first place — Studio's cleanup only has to deal with what's left over.
  //
  // With headphones there's no speaker for the backing to bleed from, so it stays at full volume:
  // ducking it there only dropped the beat in the singer's ears the moment recording started and
  // left their own (monitored) voice sitting on top of it, which made any delay in that voice
  // stand out and made it harder to stay on the beat.
  useEffect(() => {
    const gain = phase === "recording" && !headphonesOn ? 0.35 : 1;
    if (videoRef.current) videoRef.current.volume = gain;
    if (nativeTakeRef.current) NativeAudio.setBackingGain({ gain }).catch(() => {});
  }, [phase, selectedTrack, headphonesOn]);

  // Turns a finished take straight into a Studio session: uploads the raw take, creates the draft
  // and lands on Studio — no separate "Save" tap in between. No mixdown here: Studio rebuilds the
  // vocal and backing stems from the raw take itself (prepareStems) and renders the final mix on
  // publish, so a mix made here was never heard. Making it anyway meant downloading the whole
  // backing video, cleaning and rendering the take on the phone before Studio could even open —
  // on a phone that ran past its 30s limit (2026-12-05) and the take was saved unprocessed.
  // Until Studio publishes, the draft's audioUrl is the raw take.
  //
  // saveTakeDraft is the upload-and-store half, shared with an unfinished take left behind
  // (keepUnfinishedTake), which waits in Drafts instead of being lost.
  const saveTakeDraft = async (rawBlob: Blob, nativeTake?: Promise<NativeTake | null> | null) => {
    const native = nativeTake ? await nativeTake : null;
    if (native) {
      try {
        return await saveNativeTakeDraft(rawBlob, native);
      } catch (err) {
        // The browser's own recording of the same take is right here: save that instead.
        console.warn("[native] saving the native take failed; using the browser recording", err);
        if (nativeSilentRef.current) throw err;
      }
    } else if (nativeTake && nativeSilentRef.current) {
      // The page only recorded silence beside the engine: there's nothing else to save.
      throw new Error("The recording didn't come through. Try the take again.");
    }
    // rawBlob is WAV whenever an audio-only take went through a rewind/cut checkpoint (see
    // audio-splice.ts), a video file for a camera take, and plain WebM otherwise — name it to
    // match what it actually is. A camera take's video track rides along; Studio and
    // decodeAudioData read just its audio.
    const rawExt = rawBlob.type.includes("wav")
      ? "wav"
      : rawBlob.type.includes("mp4")
        ? "mp4"
        : "webm";
    const [raw, beatUrl] = await Promise.all([
      smartUploadMedia(rawBlob, `recording-raw-${Date.now()}.${rawExt}`),
      beat ? (beatUploadRef.current ?? uploadBeat(beat)) : undefined,
    ]);
    // Studio opens on this same take — hand it the bytes so it doesn't download them again.
    rememberMedia(raw.url, rawBlob);
    if (latencyRouteRef.current) {
      rememberTake(raw.url, latencyRouteRef.current, measuredLatencyRef.current);
    }
    return createDraft({
      data: {
        audioUrl: raw.url,
        rawVocalUrl: raw.url,
        videoUrl: cameraEnabled ? raw.url : undefined,
        backingTrackUrl: beat ? beatUrl : selectedTrack?.videoUrl,
        backingStartOffsetSeconds: segmentStart,
        recordLatencyMs: Math.round(recordLatencyRef.current * 1000),
        // Studio plays the backing in the key it was sung over (dropped by mistake 2026-12-06,
        // which left every key-changed take clashing with its backing in Studio).
        backingPitchSemitones: pitchSemitones,
        karaokeTrackId: beat ? undefined : selectedTrack?.id,
        lyrics: beat && hasLyrics(lyrics) ? lyrics : undefined,
        title: selectedTrack
          ? [selectedTrack.artist, selectedTrack.title].filter(Boolean).join(" — ")
          : undefined,
      },
    });
  };
  // A take the app recorded natively: its vocal is the engine's WAV, placed against the song from
  // the audio stream's timestamps (native-audio.ts), so no latency guess or per-phone correction
  // goes on top. A camera take keeps the browser's recording for its picture, and the vocal is
  // shifted onto that video's timeline (take-sync.ts), since Studio plays the two together.
  const saveNativeTakeDraft = async (rawBlob: Blob, native: NativeTake) => {
    let vocal = await readNativeTake(native);
    let latency = segmentStart - native.heardStartSeconds;
    const filmed = cameraEnabled && rawBlob.type.startsWith("video");
    let lead: number | null = null;
    let leadBy = "none";
    if (filmed) {
      // The video's own sound is the voice unless the engine owned the mic; then it's silent and
      // the clock lines them up instead.
      if (!nativeSilentRef.current) {
        lead = await measureVocalLead(rawBlob, vocal).catch(() => null);
        if (lead != null) leadBy = "voice";
      }
      const offset = nativeClockOffsetRef.current;
      const videoStart = nativeVideoStartRef.current;
      if (lead == null && offset != null && videoStart != null && native.startMonotonicSeconds) {
        const videoCapture = videoStart / 1000 + offset - cameraDelayRef.current;
        lead = videoCapture - native.startMonotonicSeconds;
        leadBy = "clock";
      }
      if (lead != null && Math.abs(lead) < 2) {
        vocal = await shiftVocal(vocal, lead);
        latency -= lead;
      }
    }
    void sendAudioDiagnostics("take", {
      takeLatencyMs: Math.round(native.latencySeconds * 1000),
      recordLatencyMs: Math.round(latency * 1000),
      videoLeadMs: lead == null ? null : Math.round(lead * 1000),
      leadBy,
      cameraDelayMs: Math.round(cameraDelayRef.current * 1000),
      droppedFrames: native.droppedFrames,
      silentPage: nativeSilentRef.current,
    });
    const rawExt = rawBlob.type.includes("mp4") ? "mp4" : "webm";
    const [vocalUp, videoUp, beatUrl] = await Promise.all([
      smartUploadMedia(vocal, `recording-raw-${Date.now()}.wav`),
      filmed ? smartUploadMedia(rawBlob, `recording-video-${Date.now()}.${rawExt}`) : undefined,
      beat ? (beatUploadRef.current ?? uploadBeat(beat)) : undefined,
    ]);
    rememberMedia(vocalUp.url, vocal);
    if (videoUp) rememberMedia(videoUp.url, rawBlob);
    return createDraft({
      data: {
        audioUrl: vocalUp.url,
        rawVocalUrl: vocalUp.url,
        videoUrl: videoUp?.url,
        backingTrackUrl: beat ? beatUrl : selectedTrack?.videoUrl,
        backingStartOffsetSeconds: segmentStart,
        recordLatencyMs: Math.round(latency * 1000),
        backingPitchSemitones: pitchSemitones,
        karaokeTrackId: beat ? undefined : selectedTrack?.id,
        lyrics: beat && hasLyrics(lyrics) ? lyrics : undefined,
        title: selectedTrack
          ? [selectedTrack.artist, selectedTrack.title].filter(Boolean).join(" — ")
          : undefined,
      },
    });
  };
  const saveTakeDraftRef = useRef(saveTakeDraft);
  saveTakeDraftRef.current = saveTakeDraft;

  const finishMutation = useMutation({
    mutationFn: async (rawBlob: Blob) => {
      // Studio needs the whole backing track first thing; start pulling it now, alongside the
      // upload, instead of after Studio opens.
      if (selectedTrack?.videoUrl && !beat) prefetchMedia(selectedTrack.videoUrl);
      if (nativeSilentRef.current && (nativeFailedRef.current || !nativeFinishRef.current)) {
        throw new Error("The recording didn't come through. Try the take again.");
      }
      return saveTakeDraft(rawBlob, nativeFailedRef.current ? null : nativeFinishRef.current);
    },
    onSuccess: (draft) => navigate({ to: "/studio", search: { draftId: draft.id } }),
    onError: (e: Error, rawBlob) => {
      // The take itself is still right here — keep it on a "try again" action instead of making
      // the singer record the whole thing over because one upload failed.
      saveErrorToastRef.current = toast.error(translateServerError(e.message), {
        duration: Infinity,
        action: {
          label: t("error.tryAgain"),
          onClick: () => {
            saveErrorToastRef.current = undefined;
            setFinishing(true);
            finishMutation.mutate(rawBlob);
          },
        },
      });
      // Lets the processing overlay clear so a failed take can be retried instead of staying
      // stuck behind it.
      setFinishing(false);
    },
  });

  useEffect(() => {
    if (phase !== "recording") return;

    // Every entry into "recording" starts a brand-new MediaRecorder appended after whatever's
    // already in baseBlobRef — there's no browser-level pause()/resume() here (see baseBlobRef's
    // comment above for why). Wait for the mic stream to be ready, then create the recorder. The
    // mic is recorded on its own, clean — the karaoke backing track (if any) gets blended in
    // afterward via an offline render (finishMutation), not mixed live while recording.
    let cancelled = false;
    let started = false;
    let stopLatencyProbe: (() => void) | undefined;
    const tryStart = () => {
      if (cancelled || started) return;
      if (!stream.current) return;
      // A camera take also waits for a live selfie stream — right after resuming from a pause the
      // camera may still be reopening (see useSelfieCameraStream), and starting without it would
      // drop video from the rest of the take.
      if (cameraEnabled && !effectiveCamStreamRef.current) return;
      started = true;
      clearInterval(waitForStream);
      const chunks: BlobPart[] = [];
      if (videoRef.current) {
        // Only rewind the backing video to the top of the chosen segment for a genuinely fresh
        // take — resuming after a pause/scrub checkpoint should carry on from wherever it
        // already is.
        if (!baseBlobRef.current) videoRef.current.currentTime = segmentStart;
        videoRef.current.play().catch(() => {});
      }
      // Explicit bitrate — MediaRecorder's default Opus encoding is conservative enough that
      // the raw capture itself can come out sounding thin/"voice memo"-like before any
      // cleanup even runs. 128kbps is comfortably high quality for a mono voice track.
      // The raw, unprocessed mic stream — no live gate: a gate pumping the room up and down
      // would break the noise reduction afterward, which needs the room to stay steady.
      const recordingStream = stream.current;
      const usingCamera = cameraEnabled && !!effectiveCamStreamRef.current;
      const recorder = usingCamera
        ? buildCombinedRecorder(recordingStream, effectiveCamStreamRef.current!, {
            // A native take's vocal is the engine's; the page's own audio is a silent stand-in.
            pictureOnly: nativeSilentRef.current,
          }).recorder
        : new MediaRecorder(recordingStream, { audioBitsPerSecond: 128_000 });
      // Which splice implementation folds/cuts this take's checkpoints — audio-splice.ts's
      // in-memory buffer slicing for a normal take, video-splice.ts's canvas re-encode for a
      // camera one (see that file). Captured once per recorder since cameraEnabled can't
      // change mid-take (the toggle is disabled once recording starts).
      const splice = usingCamera ? videoSplice : { commitCheckpoint, trimCheckpoint };
      const take = takeRef.current;
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = () => {
        deliveredRecordersRef.current.add(recorder);
        const newBlob = new Blob(chunks, {
          type: recorder.mimeType || (usingCamera ? "video/webm" : "audio/webm"),
        });
        const mode = stopModeRef.current;
        const resolveCheckpoint = checkpointResolveRef.current;
        checkpointResolveRef.current = null;

        // Queued behind any earlier commit still in flight (see commitChainRef), so
        // baseBlobRef is read only once every earlier segment has been folded into it.
        commitChainRef.current = commitChainRef.current.then(async () => {
          // This take was discarded — drop its audio rather than leaking it into the next one. A
          // take left behind to be kept as a draft (keepUnfinishedTake) folds into its own slot.
          const kept = keptTakesRef.current;
          const current = takeRef.current === take;
          if (!current && !kept.has(take)) return;
          if (mode === "finish" && current) {
            if (baseBlobRef.current) {
              try {
                const { blob } = await splice.commitCheckpoint(baseBlobRef.current, newBlob);
                finishMutation.mutate(blob);
              } catch (err) {
                console.error(err);
                finishMutation.mutate(newBlob); // keep the last segment rather than losing the take
              }
            } else {
              finishMutation.mutate(newBlob);
            }
            resolveCheckpoint?.();
            return;
          }

          // Checkpoint: fold whatever was just captured into the running base so a pause or a
          // scrub never loses audio, even though the MediaRecorder instance itself is discarded.
          if (newBlob.size > 0) {
            try {
              const base = current ? baseBlobRef.current : (kept.get(take) ?? null);
              const { blob } = await splice.commitCheckpoint(base, newBlob);
              if (takeRef.current === take) baseBlobRef.current = blob;
              else if (kept.has(take)) kept.set(take, blob);
            } catch (err) {
              console.error(err); // keep the previous checkpoint rather than losing the take
            }
          }
          resolveCheckpoint?.();
        });
      };
      // Measured on a fresh take only — a resume carries on from the same backing it was
      // already in step with.
      const fresh = !baseBlobRef.current;
      if (fresh) {
        recordLatencyRef.current = 0;
        measuredLatencyRef.current = 0;
        latencyRouteRef.current = null;
      }
      recorder.onstart = (e) => {
        const video = videoRef.current;
        if (!fresh || !video || cancelled || nativeTakeRef.current) return;
        currentRoute()
          .then((route) => {
            latencyRouteRef.current = route;
            recordLatencyRef.current = measuredLatencyRef.current + latencyCorrection(route);
          })
          .catch(() => {});
        const settings = recordingStream.getAudioTracks()[0]?.getSettings() as
          (MediaTrackSettings & { latency?: number }) | undefined;
        stopLatencyProbe = measureRecordLatency(
          video,
          segmentStart,
          e.timeStamp,
          settings?.latency ?? 0,
          () => {
            if (!videoSourceRef.current) return 0;
            // A key change runs the backing through Tone's context and its pitch shifter, whose
            // grains sit about half a window behind.
            return outputLatencySeconds() + (pitchShiftRef.current?.pitch ? 0.05 : 0);
          },
          (seconds) => {
            measuredLatencyRef.current = seconds;
            const route = latencyRouteRef.current;
            recordLatencyRef.current = seconds + (route ? latencyCorrection(route) : 0);
          },
        );
      };
      const startedAt = performance.now();
      recorder.start();
      mediaRecorderRef.current = recorder;
      spliceRef.current = splice;
      if (nativeTakeRef.current && fresh) {
        nativeVideoStartRef.current = startedAt;
        nativeClockOffsetRef.current = null;
        monotonicOffset()
          .then((offset) => {
            nativeClockOffsetRef.current = offset;
          })
          .catch(() => {});
        const cam = camVideoRef.current as
          | (HTMLVideoElement & {
              requestVideoFrameCallback?: (
                cb: (
                  now: number,
                  meta: { captureTime?: number; presentationTime?: number },
                ) => void,
              ) => number;
            })
          | null;
        cameraDelayRef.current = 0;
        cam?.requestVideoFrameCallback?.((now, meta) => {
          if (meta.captureTime == null) return;
          const delay = ((meta.presentationTime ?? now) - meta.captureTime) / 1000;
          cameraDelayRef.current = Math.min(0.2, Math.max(0, delay));
        });
      }
      if (nativeTakeRef.current) {
        // A fresh take starts the song at the chosen start, a cut at the cut, a resume where the
        // backing paused.
        const from = fresh ? segmentStart : (nativeFromRef.current ?? undefined);
        nativeFromRef.current = null;
        NativeAudio.recordStart({
          fromSeconds: from,
          backingGain: headphonesOnRef.current ? 1 : 0.35,
        }).catch((err) => {
          console.warn("[native] take segment not started", err);
          nativeFailedRef.current = true;
          if (videoRef.current) videoRef.current.muted = false;
          // Nothing else is recording the voice on this take.
          if (nativeSilentRef.current) toast.error(i18n.t("record.micDenied"));
        });
      }
    };
    const waitForStream = setInterval(tryStart, 100);
    // Checked right away too, not just on the first 100ms tick: on a resume the mic is already
    // open, and the backing video started playing back in startOrResume's tap — every
    // millisecond until the recorder starts would otherwise land as vocal-vs-backing drift,
    // stacking up with every pause.
    tryStart();
    return () => {
      cancelled = true;
      clearInterval(waitForStream);
      stopLatencyProbe?.();
    };
    // finishMutation intentionally excluded: this effect only sets up recording start/resume, and
    // onstop always reads the latest mutate function from the closure — including it here would
    // restart the whole recorder setup whenever unrelated state it depends on changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, stream, selectedTrack, segmentStart, t]);

  const startOrResume = () => {
    const fresh = phase !== "paused";
    if (fresh) {
      setSeconds(0);
      baseBlobRef.current = null; // a genuinely fresh take, not a continue-after-checkpoint
      nativeTakeRef.current = nativeEligible;
      nativeSilentRef.current = nativeOwns && nativeEligible;
      nativeFailedRef.current = false;
      nativeFromRef.current = null;
      nativeFinishRef.current = null;
      if (nativeTakeRef.current) NativeAudio.takeDiscard().catch(() => {});
    }
    // A native take's sound comes from the app; the video only shows the picture.
    if (videoRef.current)
      videoRef.current.muted = nativeTakeRef.current && !nativeFailedRef.current;
    // Kicked off synchronously, right inside this click handler, rather than left to the
    // recorder-setup effect below (which only runs once the mic stream is ready, a beat later on
    // its own polling interval). Playing a <video> WITH sound has to happen inside the actual user
    // gesture or browsers — iOS Safari in particular — silently drop the audio half of playback
    // (the video still visibly plays) once it's kicked off from an async callback instead. That's
    // what read as "I only hear myself, never the backing track": the mic recorded fine, the
    // karaoke video just never got permission to make sound. The effect's own play() call below
    // becomes a harmless no-op once this has already started it.
    if (videoRef.current) {
      if (fresh) videoRef.current.currentTime = segmentStart;
      videoRef.current.play().catch(() => {});
    }
    // Also inside the tap for the same reason: a phone that backgrounded the app during a pause
    // suspends its AudioContexts (mic gate/monitor, and the pitch graph the backing track plays
    // through once a key change was used), and only a user gesture can reliably wake them.
    resumeAudio();
    if (pitchShiftRef.current)
      Tone.getContext()
        .resume()
        .catch(() => {});
    camVideoRef.current?.play().catch(() => {});
    setPhase("recording");
    setOpenPanel(null); // don't leave a background/filter tray crowding the controls mid-take
    setSelfieExpanded(false);
  };

  // The big record button: a fresh take gets a full-screen 3-2-1 first. startOrResume() then runs
  // from a timer, outside the tap — so everything that needs a real user gesture (the backing
  // video's sound on iOS, waking suspended AudioContexts) is unlocked right here in the tap. A
  // play() immediately followed by pause() "blesses" the element for later scripted playback
  // without letting any audio out, and the seek shows the take's first frame behind the count.
  const beginCountdown = () => {
    dismissSaveError();
    const video = videoRef.current;
    if (video) {
      video.currentTime = segmentStart;
      // A native take's song comes from the app: this play() mustn't reach the headphones and
      // take their direct path from the engine while it is still asking for it.
      if (nativeEligible) video.muted = true;
      video.play().catch(() => {});
      video.pause();
    }
    resumeAudio();
    if (pitchShiftRef.current)
      Tone.getContext()
        .resume()
        .catch(() => {});
    setOpenPanel(null);
    setCountdown(3);
  };

  useEffect(() => {
    if (countdown === null) return;
    navigator.vibrate?.(countdown > 1 ? 30 : 60);
    const id = setTimeout(() => {
      if (countdown > 1) {
        setCountdown(countdown - 1);
      } else {
        setCountdown(null);
        startOrResume();
      }
    }, 1000);
    return () => clearTimeout(id);
    // startOrResume is recreated every render; the closure from the render that scheduled this
    // tick is current enough, and depending on it would restart the second on every re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [countdown]);

  // Stops the live recorder (if any) and folds its audio into baseBlobRef, in `mode`. Resolves
  // once that fold-in has finished — callers that need baseBlobRef to be current (finishing,
  // starting a new scrub) await this instead of racing the async decode/encode.
  const stopRecorder = (mode: "checkpoint" | "finish"): Promise<void> => {
    // The native segment ends (and the app's backing stops) in the same moment.
    if (nativeTakeRef.current) NativeAudio.recordStop().catch(() => {});
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state !== "recording") return commitChainRef.current;
    const promise = new Promise<void>((resolve) => {
      checkpointResolveRef.current = resolve;
    });
    stopModeRef.current = mode;
    recorder.stop();
    return promise;
  };

  const pauseRecording = () => {
    videoRef.current?.pause();
    checkpointPromiseRef.current = stopRecorder("checkpoint");
    setPhase("paused");
  };

  const finishRecording = async () => {
    setFinishing(true);
    videoRef.current?.pause();
    if (nativeTakeRef.current) NativeAudio.recordStop().catch(() => {});
    if (nativeTakeRef.current && !nativeFailedRef.current) {
      nativeFinishRef.current = finishNativeTake();
    }
    if (mediaRecorderRef.current?.state === "recording") {
      // Stopped right away rather than after awaiting an earlier pause's commit — onstop's
      // commitChainRef queue already orders it after that, and waiting first kept recording a
      // tail past where the backing video had just stopped.
      await stopRecorder("finish"); // onstop calls finishMutation.mutate itself
    } else {
      await commitChainRef.current;
      if (baseBlobRef.current) finishMutation.mutate(baseBlobRef.current);
    }
    setPhase("finished");
  };

  // The take ends itself where the song (or the chosen part of it) ends, the same as tapping ✓ —
  // before, a "choose a part" take ran right on past its end, and a whole-song take kept recording
  // silence after the backing video had finished.
  const finishRecordingRef = useRef(finishRecording);
  finishRecordingRef.current = finishRecording;
  useEffect(() => {
    const video = videoRef.current;
    if (phase !== "recording" || !video) return;
    let done = false;
    const check = () => {
      if (done) return;
      const reachedEnd = segmentEnd != null ? video.currentTime >= segmentEnd : video.ended;
      if (!reachedEnd) return;
      done = true;
      finishRecordingRef.current();
    };
    // Polled as well as on timeupdate, which some browsers only fire every ~250ms — the take
    // shouldn't record a noticeable tail past the chosen end.
    const id = setInterval(check, 50);
    video.addEventListener("timeupdate", check);
    video.addEventListener("ended", check);
    return () => {
      done = true;
      clearInterval(id);
      video.removeEventListener("timeupdate", check);
      video.removeEventListener("ended", check);
    };
  }, [phase, segmentEnd, selectedTrack]);

  const resumeIfWasRecording = () => {
    if (wasRecordingRef.current) startOrResume();
  };

  // Drag start: freeze the timeline at its current length (stopping the 1s ticker by flipping to
  // "paused") and, if we were actively recording, checkpoint the in-flight segment so
  // baseBlobRef reflects "now" exactly — the point the user is about to rewind from.
  const handleScrubStart = () => {
    if (finishing || seconds < 1) return;
    wasRecordingRef.current = phase === "recording";
    scrubOriginRef.current = videoRef.current?.currentTime ?? null;
    setPreviewSeconds(seconds);
    if (wasRecordingRef.current) {
      videoRef.current?.pause();
      checkpointPromiseRef.current = stopRecorder("checkpoint");
      // Flips the 1s ticker off (it only runs while phase === "recording") so the timeline's
      // length stays put for the rest of the gesture instead of growing while the user drags.
      setPhase("paused");
    }
  };

  const restoreScrubOrigin = () => {
    if (!videoRef.current) return;
    videoRef.current.currentTime = scrubOriginRef.current ?? segmentStart + seconds;
  };

  const handleScrubMove = (value: number) => {
    setPreviewSeconds(value);
    // Scrubs the karaoke video/lyrics along with the drag — seeing exactly what was on screen at
    // the point you're dragging to is a much clearer reference than a bare number. Elapsed
    // recording seconds are 0-based from when the take started, which is segmentStart on the
    // song's own timeline, not 0:00 — so every absolute video position here is offset by it.
    if (videoRef.current) videoRef.current.currentTime = segmentStart + value;
  };

  const handleScrubEnd = async (value: number) => {
    setPreviewSeconds(null);
    await checkpointPromiseRef.current;
    if (value >= seconds) {
      // No real rewind — a tap, or released right back where it started. Snap the video back to
      // "now" in case the drag scrubbed it away from that.
      restoreScrubOrigin();
      resumeIfWasRecording();
      return;
    }
    setCutConfirm(value);
  };

  const cancelCut = () => {
    setCutConfirm(null);
    restoreScrubOrigin();
    resumeIfWasRecording();
  };

  const confirmCut = async () => {
    const target = cutConfirm;
    setCutConfirm(null);
    if (target == null || !baseBlobRef.current) {
      resumeIfWasRecording();
      return;
    }
    try {
      const { blob, seconds: exact } = await spliceRef.current.trimCheckpoint(
        baseBlobRef.current,
        target,
      );
      baseBlobRef.current = blob;
      setSeconds(Math.round(exact));
      if (videoRef.current) videoRef.current.currentTime = segmentStart + target;
      if (nativeTakeRef.current) {
        NativeAudio.takeTrim({ seconds: target }).catch(() => {});
        nativeFromRef.current = segmentStart + target;
      }
    } catch (err) {
      console.error(err);
      toast.error(t("record.cutFailed"));
    }
    // Always punch back in after a confirmed cut — that's the point of the gesture.
    startOrResume();
  };

  const mm = String(Math.floor(seconds / 60)).padStart(2, "0");
  const ss = String(seconds % 60).padStart(2, "0");

  // Throws the current take away completely: stops a live recorder (its audio is dropped via the
  // takeRef check in onstop), clears everything already committed, and puts the stage back to
  // "never recorded". Without this, backing out mid-take left phase on "recording"/"paused" — so
  // picking a song again started recording on its own, with the old recorder still running
  // underneath and the first song's audio still sitting in baseBlobRef to be appended to.
  const discardTake = () => {
    takeRef.current += 1;
    if (nativeTakeRef.current) NativeAudio.takeDiscard().catch(() => {});
    nativeTakeRef.current = false;
    nativeFinishRef.current = null;
    if (videoRef.current) videoRef.current.muted = false;
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    checkpointResolveRef.current?.();
    checkpointResolveRef.current = null;
    baseBlobRef.current = null;
    commitChainRef.current = Promise.resolve();
    checkpointPromiseRef.current = Promise.resolve();
    videoRef.current?.pause();
    setPhase("idle");
    setSeconds(0);
    setPreviewSeconds(null);
    setCutConfirm(null);
  };

  // A take left behind mid-way — back to the song list, or off the page altogether — is kept as a
  // draft (30 days, see lib/drafts.ts) rather than thrown away: the live segment is claimed from
  // its recorder, folded onto what was already committed, uploaded and stored in the background,
  // and the take opens in Studio from Drafts. Call it before discardTake. A take under
  // MIN_DRAFT_SECONDS is a false start, not something to come back to.
  const keepUnfinishedTake = () => {
    if (finishing || (phase !== "recording" && phase !== "paused") || seconds < MIN_DRAFT_SECONDS)
      return;
    const take = takeRef.current;
    const kept = keptTakesRef.current;
    kept.set(take, baseBlobRef.current);
    // Written out now, before discardTake clears the engine's take.
    const nativeTake =
      nativeTakeRef.current && !nativeFailedRef.current ? finishNativeTake() : null;
    // Only silence was recorded by the page: without the engine's take there's nothing to keep.
    if (nativeSilentRef.current && !nativeTake) {
      kept.delete(take);
      return;
    }
    // No longer the stage's take: a checkpoint still in flight lands in `kept` from here on.
    takeRef.current += 1;
    // Checkpoints already queued for this take; nothing joins the queue for it after this.
    const pending = commitChainRef.current;
    const splice = spliceRef.current;
    const recorder = mediaRecorderRef.current;
    let tail: Promise<Blob | null> = Promise.resolve(null);
    if (recorder && !deliveredRecordersRef.current.has(recorder)) {
      // Its own onstop would fold the segment into a take that's about to be discarded.
      mediaRecorderRef.current = null;
      deliveredRecordersRef.current.add(recorder);
      tail = new Promise((resolve) => {
        const chunks: BlobPart[] = [];
        recorder.ondataavailable = (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        };
        recorder.onstop = () =>
          resolve(chunks.length ? new Blob(chunks, { type: recorder.mimeType }) : null);
      });
      if (recorder.state !== "inactive") recorder.stop();
    }
    const save = saveTakeDraftRef.current;
    void (async () => {
      try {
        const last = await tail;
        await pending;
        let blob = kept.get(take) ?? null;
        if (last) blob = (await splice.commitCheckpoint(blob, last)).blob;
        if (!blob) return;
        const draft = await save(blob, nativeTake);
        queryClient.invalidateQueries({ queryKey: ["myDrafts"] });
        toast.success(t("record.takeKeptAsDraft"), {
          action: {
            label: t("record.openDraft"),
            onClick: () => navigate({ to: "/studio", search: { draftId: draft.id, edit: 1 } }),
          },
        });
      } catch (err) {
        console.error("keeping an unfinished take failed", err);
        toast.error(t("record.takeKeepFailed"));
      } finally {
        kept.delete(take);
      }
    })();
  };
  // Leaving the page mid-take keeps it too. The latest render's function, since the unmount
  // cleanup only sees the first one.
  const keepUnfinishedTakeRef = useRef(keepUnfinishedTake);
  keepUnfinishedTakeRef.current = keepUnfinishedTake;
  useEffect(() => () => keepUnfinishedTakeRef.current(), []);

  // Inside the app, the stage's karaoke track is decoded into the native engine as soon as the
  // stage opens, so it's ready by the time the 3-2-1 ends. Declared after the unmount effect
  // above on purpose: leaving the page keeps an unfinished take first, then this unloads.
  const stageTrackUrl =
    selectedTrack && !beat && !pendingTrack && /^https?:/.test(selectedTrack.videoUrl ?? "")
      ? selectedTrack.videoUrl
      : null;
  useEffect(() => {
    if (!stageTrackUrl) return;
    let cancelled = false;
    hasNativeEngine().then(async (ok) => {
      if (!ok || cancelled) return;
      await hushPageAudio(); // as the monitor does: the engine opens with the song loaded
      if (cancelled) return;
      NativeAudio.loadBacking({ url: stageTrackUrl })
        .then(({ durationSeconds }) => {
          console.info("[native] backing loaded", durationSeconds);
          if (!cancelled) setNativeBackingUrl(stageTrackUrl);
        })
        .catch((err) => console.warn("[native] backing not loaded", err));
    });
    return () => {
      cancelled = true;
      setNativeBackingUrl(null);
      hasNativeEngine().then((ok) => {
        if (ok) NativeAudio.unloadBacking().catch(() => {});
      });
    };
  }, [stageTrackUrl]);

  // A native take's picture follows the app's sound: the muted video is nudged back whenever it
  // drifts from where the backing actually is.
  useEffect(() => {
    if (phase !== "recording" || !nativeTakeRef.current) return;
    const id = setInterval(() => {
      if (nativeFailedRef.current) return;
      NativeAudio.position()
        .then(({ seconds, playing }) => {
          const video = videoRef.current;
          if (!video || !playing || video.seeking) return;
          if (Math.abs(video.currentTime - seconds) > 0.15) video.currentTime = seconds;
        })
        .catch(() => {});
    }, 300);
    return () => clearInterval(id);
  }, [phase]);

  const keepAfterSegmentStart = (e: React.SyntheticEvent<HTMLVideoElement>) => {
    const v = e.currentTarget;
    if (v.currentTime < segmentStart - 0.25) v.currentTime = segmentStart;
  };

  const backToTrackPicker = () => {
    keepUnfinishedTake();
    discardTake();
    dismissSaveError();
    setCountdown(null);
    setSelectedTrack(null);
    setBeat(null);
    beatUploadRef.current = null;
    lyricsKeyRef.current = null;
    setLyrics(EMPTY_LYRICS);
    setLyricsEditorOpen(false);
    setSegmentStart(0);
    setSegmentEnd(null);
    setCameraEnabled(false);
    setOpenPanel(null);
    // The <video> element itself gets torn down and recreated for the next track (a fresh
    // MediaElementAudioSourceNode would be needed anyway — the spec only allows one per element),
    // so the old pitch graph is just dead weight; dispose it and reset the key change.
    pitchShiftRef.current?.dispose();
    pitchShiftRef.current = null;
    videoSourceRef.current = null;
    setPitchSemitones(0);
  };

  // A beat of your own goes straight onto the stage, the whole of it — "whole song or a part?" is
  // about a karaoke track's intro and a favourite chorus, not an instrumental you chose yourself.
  const startBeat = (picked: PickedBeat) => {
    setBeat(picked);
    uploadBeat(picked).catch(() => {}); // retried on save
    lyricsKeyRef.current = beatLyricsKey(picked);
    setLyrics(recallBeatLyrics(lyricsKeyRef.current));
    setSegmentStart(0);
    setSegmentEnd(null);
    setSelectedTrack({
      id: `beat-${Date.now()}`,
      title: picked.title,
      artist: "",
      videoUrl: picked.url,
    });
    setCameraEnabled(true);
    if (!headphonesOn) toast.info(t("record.headphonesHint"));
  };

  // Tapping the background/filters rail icon while the camera's still off turns it on for you
  // instead of doing nothing — one tap to "add yourself, then pick a look" instead of forcing a
  // trip to a separate camera toggle first.
  const openTray = (panel: "background" | "filters" | "looks" | "overlay") => {
    if (!cameraEnabled) setCameraEnabled(true);
    setOpenPanel((p) => (p === panel ? null : panel));
  };

  return (
    <AppShell hideNav={!!selectedTrack || !!pendingTrack || karaokeOpen}>
      {!selectedTrack && !pendingTrack && <TopBar />}
      {pendingTrack ? (
        <KaraokeSegmentPicker
          // Its trim window and intro skip are per track — a different track starts fresh.
          key={pendingTrack.id}
          track={pendingTrack}
          onBack={() => setPendingTrack(null)}
          onConfirm={(startSeconds, endSeconds) => {
            setSegmentStart(startSeconds);
            setSegmentEnd(endSeconds);
            setSelectedTrack(pendingTrack);
            setPendingTrack(null);
            // The selfie camera opens with the stage; the rail's camera icon turns it off.
            setCameraEnabled(true);
            // One headphones nudge per stage entry, only when there aren't any plugged in.
            if (!headphonesOn) toast.info(t("record.headphonesHint"));
          }}
        />
      ) : selectedTrack ? (
        // Full-screen, TikTok-style capture stage: the karaoke video (lyrics baked in) fills the
        // entire viewport, and every control is a small floating icon over it rather than a
        // scrolling settings page — chosen once here (backgroundId/monitorEnabled/etc. all still
        // live in this component's own state, untouched by this branch) and never blocking the
        // lyrics, which always stay centered and readable.
        <div className="safe-frame fixed inset-0 z-40 mx-auto flex max-w-[520px] flex-col bg-black">
          {/* These karaoke clips are 640x360 (16:9) — object-cover on a tall phone screen scales
              by height and crops nearly 75% off the sides, which was slicing most of every lyric
              line in half since the text runs almost the full width of the frame. object-contain
              fixes that (the whole clip, every word, always visible) but leaves real letterboxing
              above/below on a portrait screen; BlurredVideoBackdrop fills that space with a
              softened, scaled-up copy of the same live video (sampled from this exact element, so
              it can never drift out of sync) instead of leaving it flat black. */}
          {beat ? (
            <BeatStage
              live={phase === "recording"}
              withLyrics={hasLyrics(lyrics)}
              action={
                !recording && phase !== "paused" ? (
                  <button
                    type="button"
                    onClick={() => setLyricsEditorOpen(true)}
                    className="press-scale flex h-11 items-center gap-2 rounded-full bg-white/12 px-5 text-sm font-semibold text-white ring-1 ring-white/20 backdrop-blur-sm transition-colors hover:bg-white/20"
                  >
                    <ScrollText className="h-4 w-4" />
                    {t("lyrics.addOnStage")}
                  </button>
                ) : undefined
              }
            />
          ) : (
            <BlurredVideoBackdrop videoRef={videoRef} />
          )}
          <video
            key={selectedTrack.id}
            ref={videoRef}
            src={selectedTrack.videoUrl}
            // A beat is sound only: the same element plays it, with nothing to show.
            className={beat ? "hidden" : "absolute inset-0 h-full w-full object-contain"}
            playsInline
            preload="auto"
            muted={false}
            // Nothing before the chosen start (the channel's ad intro) ever plays: a seek made
            // before the video had loaded can be dropped, so it's made again as soon as it can be.
            onLoadedMetadata={keepAfterSegmentStart}
            onPlaying={keepAfterSegmentStart}
          />

          {/* A beat has no lyrics video: the singer's own words scroll here instead, between the
              selfie and the record controls, clear of the rail. */}
          {beat && hasLyrics(lyrics) && (
            <LyricsPrompter
              lyrics={lyrics}
              onChange={updateLyrics}
              getTime={() => videoRef.current?.currentTime ?? 0}
              live={recording || phase === "paused"}
              variant="stage"
              className={`absolute bottom-36 start-3 end-20 z-10 ${
                !cameraEnabled
                  ? "top-20"
                  : MIC_BACKGROUNDS.has(backgroundId)
                    ? "top-[19.5rem]"
                    : "top-64"
              }`}
            />
          )}
          {beat && (
            <LyricsEditor
              open={lyricsEditorOpen}
              onOpenChange={setLyricsEditorOpen}
              text={lyrics.text}
              onSave={(text) => updateLyrics({ text })}
            />
          )}

          <div className="pointer-events-none absolute inset-x-0 top-0 z-20 flex items-center gap-3 bg-gradient-to-b from-black/70 via-black/25 to-transparent px-3 pb-10 pt-4">
            <motion.button
              onClick={backToTrackPicker}
              whileTap={{ scale: 0.9 }}
              aria-label={t("record.clearTrack")}
              className="pointer-events-auto grid h-10 w-10 shrink-0 place-items-center rounded-full bg-black/40 text-white backdrop-blur-sm"
            >
              <X className="h-4 w-4" />
            </motion.button>
            <p className="line-clamp-1 min-w-0 flex-1 text-center text-sm font-semibold text-white drop-shadow">
              {[selectedTrack.artist, selectedTrack.title].filter(Boolean).join(" — ")}
            </p>
            <div className="h-10 w-10 shrink-0" aria-hidden />
          </div>

          {/* Self-preview picture-in-picture, in the top corner opposite the icon rail (so the
              rail never covers it), rather than the bottom corner the compact/idle stage below
              still uses, since the bottom edge is busy with record controls and the scrub bar. FaceFilterOverlay draws a bought/
              gifted filter's few-second effect on top of it — a live show effect only, never
              baked into the actual take. */}
          {cameraEnabled && (
            // A mic scene needs you to line your mouth up with the mic, so the preview grows a
            // size while one is picked — big enough to actually frame against.
            <button
              type="button"
              onClick={() => setSelfieExpanded((v) => !v)}
              aria-label={t("record.selfieCameraLabel")}
              aria-expanded={selfieExpanded}
              className={`absolute top-20 start-3 z-20 overflow-hidden rounded-2xl border-2 border-white shadow-lg transition-[width,height] duration-300 ${
                selfieExpanded
                  ? "h-[min(60dvh,30rem)] w-[min(68vw,22.5rem)]"
                  : MIC_BACKGROUNDS.has(backgroundId)
                    ? "h-56 w-42"
                    : "h-40 w-30"
              }`}
            >
              {/* Mirrored like every selfie camera preview on social apps today (Instagram, TikTok,
                  Snapchat) so it reads as a mirror rather than the "backwards" feel of the raw,
                  unflipped feed. (Skipped when the background composer already mirrored the
                  stream itself — see useSelfieCameraStream.) The video and its face-filter overlay are flipped together as one
                  box — FaceFilterOverlay still tracks/anchors against the real, unmirrored video
                  pixels, so flipping the pair post-render keeps the filter aligned with the face. */}
              <div className={selfieMirrored ? "h-full w-full" : "h-full w-full -scale-x-100"}>
                <video
                  ref={camVideoRef}
                  muted
                  autoPlay
                  playsInline
                  className="h-full w-full object-cover"
                />
                <FaceFilterOverlay
                  videoRef={camVideoRef}
                  kind={activeFilter}
                  onDone={() => setActiveFilter(null)}
                />
              </div>
            </button>
          )}

          {cameraEnabled && <FaceFxDebug />}

          {recording && (
            <span className="absolute left-1/2 top-20 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-black/60 px-2.5 py-1 text-[11px] font-bold text-white backdrop-blur-sm">
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full animate-ring-pulse rounded-full bg-white" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-white" />
              </span>
              {mm}:{ss}
            </span>
          )}

          {/* The TikTok-style control column — a toggle/trigger icon per feature instead of the
              named settings-card rows the pre-selection page above still uses. Every icon keeps its
              caption so it's always clear what each one does. */}
          <div className="absolute top-1/2 end-3 z-20 flex -translate-y-1/2 flex-col items-center gap-2.5">
            <RailControl
              icon={<Video className="h-5 w-5" />}
              label={t("record.selfieCameraLabel")}
              onClick={() => {
                setCameraEnabled((v) => !v);
              }}
              disabled={recording || phase === "paused"}
              active={cameraEnabled}
            />
            <RailControl
              icon={<Sparkles className="h-5 w-5" />}
              label={t("record.backgroundLabel")}
              onClick={() => {
                openTray("background");
              }}
              disabled={recording || phase === "paused"}
              active={openPanel === "background" || backgroundId !== "none"}
            />
            <RailControl
              icon={<Wand2 className="h-5 w-5" />}
              label={t("record.looksLabel")}
              onClick={() => {
                openTray("looks");
              }}
              disabled={recording || phase === "paused"}
              active={openPanel === "looks" || lookId !== "none"}
            />
            <RailControl
              icon={<Crown className="h-5 w-5" />}
              label={t("record.overlayLabel")}
              onClick={() => {
                openTray("overlay");
              }}
              disabled={recording || phase === "paused"}
              active={openPanel === "overlay" || !!stickyOverlay}
            />
            {filterGifts.length > 0 && (
              <RailControl
                icon={<PartyPopper className="h-5 w-5" />}
                label={t("record.filterShopLabel")}
                onClick={() => {
                  openTray("filters");
                }}
                disabled={recording || phase === "paused"}
                active={openPanel === "filters"}
              />
            )}
            {/* Only with headphones: through the phone speaker, hearing yourself just feeds back. */}
            {headphonesOn && (
              <RailControl
                icon={<Headphones className="h-5 w-5" />}
                label={t("record.monitorOn")}
                onClick={toggleMonitor}
                active={monitorEnabled}
              />
            )}
            {beat && (
              <RailControl
                icon={<ScrollText className="h-5 w-5" />}
                label={t("lyrics.title")}
                onClick={() => {
                  setOpenPanel(null);
                  setLyricsEditorOpen(true);
                }}
                active={lyricsEditorOpen || hasLyrics(lyrics)}
              />
            )}
            <RailControl
              icon={<ChevronsUpDown className="h-5 w-5" />}
              label={t("record.pitchLabel")}
              onClick={() => {
                setOpenPanel((p) => (p === "pitch" ? null : "pitch"));
              }}
              disabled={recording || phase === "paused"}
              active={openPanel === "pitch" || pitchSemitones !== 0}
            />
          </div>

          {/* Slide-up tray for whichever rail icon above was tapped — floats just above the
              record controls so it never covers the lyrics sitting in the middle of the frame. */}
          <AnimatePresence>
            {openPanel && (
              <motion.div
                initial={{ y: 24, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                exit={{ y: 24, opacity: 0 }}
                transition={{ duration: 0.2 }}
                className="pointer-events-auto absolute inset-x-3 bottom-32 z-20 rounded-2xl bg-black/70 p-3 backdrop-blur-md"
              >
                {openPanel === "background" ? (
                  <BackgroundPicker
                    value={backgroundId}
                    onChange={(id) => {
                      chooseBackground(id);
                      setOpenPanel(null);
                    }}
                    disabled={recording || phase === "paused"}
                  />
                ) : openPanel === "pitch" ? (
                  <PitchTray
                    value={pitchSemitones}
                    limit={PITCH_LIMIT_SEMITONES}
                    onAdjust={adjustPitch}
                    onReset={() => adjustPitch(-pitchSemitones)}
                    disabled={recording || phase === "paused"}
                  />
                ) : openPanel === "looks" ? (
                  <LookPicker
                    value={lookId}
                    onChange={(id) => {
                      chooseLook(id);
                      setOpenPanel(null);
                    }}
                    disabled={recording || phase === "paused"}
                  />
                ) : openPanel === "overlay" ? (
                  <OverlayPicker
                    value={stickyOverlay}
                    onChange={(kind) => {
                      chooseOverlay(kind);
                      setOpenPanel(null);
                    }}
                    disabled={recording || phase === "paused"}
                  />
                ) : (
                  <FilterShop
                    items={filterGifts}
                    pendingId={filterMutation.isPending ? (filterMutation.variables ?? null) : null}
                    playingKind={activeFilter}
                    onBuy={(item) => {
                      filterMutation.mutate(item.id);
                      setOpenPanel(null);
                    }}
                    disabled={recording || phase === "paused"}
                  />
                )}
              </motion.div>
            )}
          </AnimatePresence>

          <AnimatePresence>
            {countdown !== null && (
              <CountdownOverlay value={countdown} onCancel={() => setCountdown(null)} />
            )}
          </AnimatePresence>

          {finishing && (
            <div className="absolute inset-0 z-30 flex items-center justify-center bg-black/75 backdrop-blur-sm">
              <LogoPulse label={t("record.processingOverlay")} labelClassName="text-white" />
            </div>
          )}

          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/80 via-black/35 to-transparent px-4 pb-8 pt-10">
            {(phase === "recording" || phase === "paused") && seconds > 0 && (
              <div className="pointer-events-auto mb-3">
                <ScrubBar
                  totalSeconds={seconds}
                  previewSeconds={previewSeconds}
                  onDragStart={handleScrubStart}
                  onDragMove={handleScrubMove}
                  onDragEnd={handleScrubEnd}
                />
                <div className="mt-1 flex items-center justify-between text-[11px] text-white/80">
                  <span>{t("record.scrubHint")}</span>
                  <span className="flex items-center gap-1.5">
                    {phase === "recording" ? t("record.rec") : t("record.paused")}{" "}
                    {formatTime(previewSeconds ?? seconds)}
                  </span>
                </div>
              </div>
            )}
            <div className="pointer-events-auto flex items-center justify-center gap-3">
              {phase === "paused" ? (
                <>
                  <ControlButton
                    onClick={startOrResume}
                    icon={<Mic className="h-5 w-5" />}
                    label={t("record.continueRecording")}
                    variant="primary"
                  />
                  <ControlButton
                    onClick={finishRecording}
                    icon={<Check className="h-5 w-5" />}
                    label={t("record.finishRecording")}
                    variant="accent"
                  />
                </>
              ) : recording ? (
                <>
                  <ControlButton
                    onClick={pauseRecording}
                    icon={<Pause className="h-5 w-5" />}
                    label={t("common.pause")}
                    variant="glass"
                  />
                  <ControlButton
                    onClick={finishRecording}
                    icon={<Check className="h-5 w-5" />}
                    label={t("record.finishRecording")}
                    variant="accent"
                  />
                </>
              ) : (
                <div className="relative">
                  {!finishing && (
                    <>
                      <motion.span
                        aria-hidden
                        className="absolute inset-0 -z-10 rounded-full bg-brand-coral"
                        animate={{ scale: [1, 1.9], opacity: [0.4, 0] }}
                        transition={{ duration: 1.8, repeat: Infinity, ease: "easeOut" }}
                      />
                      <motion.span
                        aria-hidden
                        className="absolute inset-0 -z-10 rounded-full bg-brand-coral"
                        animate={{ scale: [1, 1.9], opacity: [0.4, 0] }}
                        transition={{
                          duration: 1.8,
                          repeat: Infinity,
                          ease: "easeOut",
                          delay: 0.9,
                        }}
                      />
                    </>
                  )}
                  <ControlButton
                    onClick={beginCountdown}
                    icon={
                      finishing ? (
                        <Loader2 className="h-5 w-5 animate-spin" />
                      ) : (
                        <Mic className="h-5 w-5" />
                      )
                    }
                    label={phase === "finished" ? t("record.reRecord") : t("common.record")}
                    variant="primary"
                    disabled={finishing}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      ) : (
        // A plain two-way chooser — nothing to configure here, nothing recording yet. The old
        // freestyle "just record over a mic, no song" stage used to live on this screen too, but
        // it had nothing to do with either path below, so it's gone: every take now starts from
        // one of these two doors, straight into the full-screen stage or into /upload.
        <div className="flex flex-col px-4 pb-8 pt-6 lg:pt-12">
          <header className="animate-fade-up">
            <h1 className="page-title">{t("record.title")}</h1>
            <p className="mt-1 text-sm text-muted-foreground">{t("record.chooserSubtitle")}</p>
          </header>

          {/* The main door is a stage, not a list row: karaoke is how most takes start. */}
          <motion.button
            onClick={() => setKaraokeOpen(true)}
            whileTap={{ scale: 0.985 }}
            className="group relative mt-6 flex min-h-[18rem] flex-col overflow-hidden rounded-[22px] border border-border bg-card text-start shadow-pop outline-none transition-colors hover:border-[var(--hairline-strong)] focus-visible:ring-2 focus-visible:ring-ring animate-fade-up stagger-1"
          >
            <div className="relative flex-1 bg-[var(--surface-sunken)] px-5 pt-5">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-brand-coral/15 px-2.5 py-1 text-xs font-semibold text-brand-coral">
                <span className="h-1.5 w-1.5 rounded-full bg-brand-coral" />
                {t("common.record")}
              </span>
              <LevelMeter live className="absolute inset-x-5 bottom-0 h-[62%] opacity-90" />
            </div>
            <div className="flex items-center gap-4 border-t border-border p-5">
              <div className="min-w-0 flex-1">
                <p className="text-xl font-bold">{t("record.karaoke")}</p>
                <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
                  {t("record.karaokeDesc")}
                </p>
              </div>
              <span className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-brand-coral text-white shadow-pop-coral transition-transform duration-200 ease-(--ease-snappy) group-hover:scale-105">
                <Mic className="h-5 w-5" />
              </span>
            </div>
          </motion.button>

          <BeatDoor onPicked={startBeat} className="mt-3 animate-fade-up stagger-2" />

          <VocalRemoverDoor onReady={startBeat} className="mt-3 animate-fade-up stagger-3" />

          <Link
            to="/upload"
            search={{}}
            className="group mt-3 flex items-center gap-4 rounded-[18px] border border-border px-4 py-3.5 transition-colors hover:bg-card focus-visible:ring-2 focus-visible:ring-ring outline-none animate-fade-up stagger-4"
          >
            <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-muted text-brand-teal">
              <Upload className="h-5 w-5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold">{t("upload.title")}</span>
              <span className="block truncate text-xs text-muted-foreground">
                {t("record.uploadDesc")}
              </span>
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 rtl:rotate-180 rtl:group-hover:-translate-x-0.5" />
          </Link>
        </div>
      )}

      <KaraokePickerFullScreen
        open={karaokeOpen}
        onClose={() => setKaraokeOpen(false)}
        onSelect={(track) => {
          setPendingTrack(track);
          setKaraokeOpen(false);
        }}
      />

      <AlertDialog open={cutConfirm != null} onOpenChange={(open) => !open && cancelCut()}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("record.cutConfirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("record.cutConfirmBody", { time: formatTime(cutConfirm ?? 0) })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <Button variant="outline" onClick={cancelCut}>
              {t("common.cancel")}
            </Button>
            <Button variant="destructive" onClick={confirmCut}>
              {t("record.cutConfirmAction")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AppShell>
  );
}

/**
 * Horizontal timeline scrubber for rewinding into an already-recorded take. Always rendered LTR
 * regardless of the app's language direction — audio timelines read left(start)→right(now) the
 * same way voice-message scrubbers do in RTL apps, so the drag gesture stays predictable instead
 * of flipping meaning with the UI language. Dragging left of "now" previews an earlier point (the
 * region between the preview and "now" is highlighted as what would be deleted); releasing there
 * hands the target back to the caller, which decides whether that's a real rewind worth
 * confirming.
 */
function ScrubBar({
  totalSeconds,
  previewSeconds,
  onDragStart,
  onDragMove,
  onDragEnd,
}: {
  totalSeconds: number;
  previewSeconds: number | null;
  onDragStart: () => void;
  onDragMove: (seconds: number) => void;
  onDragEnd: (seconds: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(false);
  const pendingRef = useRef<{ id: number; x: number; y: number } | null>(null);

  const seekFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el || totalSeconds <= 0) return totalSeconds;
    const rect = el.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return Math.round(fraction * totalSeconds);
  };

  const position = previewSeconds ?? totalSeconds;
  const fraction = totalSeconds > 0 ? position / totalSeconds : 1;
  const dragging = previewSeconds != null;

  const tickInterval = pickTickInterval(totalSeconds);
  const ticks: number[] = [];
  for (let s = 0; s <= totalSeconds; s += tickInterval) ticks.push(s);
  if (ticks[ticks.length - 1] !== totalSeconds) ticks.push(totalSeconds);

  return (
    <div dir="ltr" className="select-none">
      <div
        ref={trackRef}
        onPointerDown={(e) => {
          if (totalSeconds < 1) return;
          // A finger only becomes a rewind once it clearly moves sideways — otherwise a scroll
          // that happens to start on the bar would pause the take and offer to cut it.
          if (e.pointerType !== "mouse") {
            pendingRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
            return;
          }
          e.currentTarget.setPointerCapture(e.pointerId);
          draggingRef.current = true;
          onDragStart();
          onDragMove(seekFromClientX(e.clientX));
        }}
        onPointerMove={(e) => {
          const pending = pendingRef.current;
          if (pending && pending.id === e.pointerId) {
            const dx = e.clientX - pending.x;
            const dy = e.clientY - pending.y;
            if (Math.abs(dx) >= 8 && Math.abs(dx) > Math.abs(dy) * 1.2) {
              pendingRef.current = null;
              try {
                if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.setPointerCapture(e.pointerId);
                }
              } catch {
                /* pointer already gone */
              }
              draggingRef.current = true;
              onDragStart();
            } else if (Math.abs(dy) >= 8) {
              pendingRef.current = null;
              return;
            } else {
              return;
            }
          }
          if (!draggingRef.current) return;
          onDragMove(seekFromClientX(e.clientX));
        }}
        onPointerUp={(e) => {
          pendingRef.current = null;
          if (!draggingRef.current) return;
          draggingRef.current = false;
          onDragEnd(seekFromClientX(e.clientX));
        }}
        // The OS can yank the pointer mid-drag (a notification, a system gesture, an incoming
        // call) — treat that as an aborted gesture rather than a cut. Ending at totalSeconds is
        // the caller's "no real rewind" case, so it snaps back to "now" and resumes recording if
        // it was running, instead of leaving the bar stuck mid-drag with the take paused.
        onPointerCancel={() => {
          pendingRef.current = null;
          if (!draggingRef.current) return;
          draggingRef.current = false;
          onDragEnd(totalSeconds);
        }}
        className="relative h-8 w-full touch-pan-y"
      >
        {/* Floating readout above the drag point — the exact time being previewed, plus a
            scissors cue so the gesture reads as "cut here" rather than an ordinary seek. */}
        {dragging && (
          <div
            className="pointer-events-none absolute -top-8 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-md bg-destructive px-2 py-1 text-[11px] font-bold text-destructive-foreground shadow-lg"
            style={{ left: `${Math.min(92, Math.max(8, fraction * 100))}%` }}
          >
            <Scissors className="h-3 w-3" />
            {formatTime(position)}
          </div>
        )}

        {/* Fixed time markers along the take, so a drag position always reads against real
            elapsed time instead of a bare, unlabeled bar. */}
        {ticks.map((s) => (
          <div
            key={s}
            className="absolute top-0 h-1.5 w-px bg-muted-foreground/40"
            style={{ left: `${(s / totalSeconds) * 100}%` }}
          />
        ))}

        <div className="absolute inset-x-0 top-3 h-1.5 rounded-full bg-muted/50" />
        <div
          className="absolute top-3 h-1.5 rounded-full bg-primary/70"
          style={{ left: 0, width: `${fraction * 100}%` }}
        />
        {dragging && (
          <div
            className="absolute top-3 h-1.5 overflow-hidden rounded-r-full bg-destructive/25"
            style={{ left: `${fraction * 100}%`, right: 0 }}
          >
            <div
              className="h-full w-full opacity-70"
              style={{
                backgroundImage:
                  "repeating-linear-gradient(-45deg, var(--destructive) 0 3px, transparent 3px 6px)",
              }}
            />
          </div>
        )}

        <div
          className="absolute top-3 h-4 w-4 -translate-x-1/2 -translate-y-1/4 rounded-full border-2 border-white bg-primary shadow"
          style={{ left: `${fraction * 100}%` }}
        />
      </div>

      <div className="relative h-3.5 text-[9px] text-muted-foreground">
        {ticks.map((s, i) => {
          // The first/last labels pin to the track's own edges (0% / 100% by definition) rather
          // than center-anchoring on a computed percentage, so they never clip outside the bar.
          if (i === 0)
            return (
              <span key={s} className="absolute left-0">
                {formatTime(s)}
              </span>
            );
          if (i === ticks.length - 1)
            return (
              <span key={s} className="absolute right-0">
                {formatTime(s)}
              </span>
            );
          return (
            <span
              key={s}
              className="absolute -translate-x-1/2"
              style={{ left: `${(s / totalSeconds) * 100}%` }}
            >
              {formatTime(s)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

// Entry point for "Choose Karaoke": lands on a photo grid of artists first, and only drops into
// that artist's own track list once one is tapped — browsing 2M+ tracks by scrolling a flat list
// was the thing this replaced. `artist` (not just a boolean) drives which screen is showing, so
// the track list can scope its header/query to that artist and the back arrow can return to the
// grid without closing the picker. Full-screen (not a bottom sheet) so picking a track flows
// straight into the immersive recording stage below without a jarring size change in between —
// the whole "record" experience, picker included, stays edge-to-edge from the moment it opens.
function KaraokePickerFullScreen({
  open,
  onClose,
  onSelect,
}: {
  open: boolean;
  onClose: () => void;
  onSelect: (track: KaraokeTrack) => void;
}) {
  const { t } = useTranslation();
  const [artist, setArtist] = useState<KaraokeArtist | null>(null);

  // Reset back to the artist grid every time the picker is (re)opened, so closing mid-browse and
  // reopening later doesn't strand the user on a stale track list.
  useEffect(() => {
    if (open) setArtist(null);
  }, [open]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: 24 }}
          transition={{ duration: 0.22 }}
          className="safe-frame fixed inset-0 z-40 mx-auto flex max-w-[520px] flex-col bg-background [--safe-frame-color:var(--background)]"
        >
          <div className="flex items-center gap-3 border-b border-border px-4 py-3">
            {artist ? (
              <button
                onClick={() => setArtist(null)}
                className="flex items-center gap-1.5 text-sm text-muted-foreground"
              >
                <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
                {t("record.backToArtists")}
              </button>
            ) : (
              <h2 className="text-lg font-semibold">{t("record.chooseArtist")}</h2>
            )}
            <div className="flex-1" />
            <button
              onClick={onClose}
              aria-label={t("common.cancel")}
              className="rounded-full p-1.5 text-muted-foreground hover:text-foreground"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
          <div className="flex flex-1 flex-col overflow-hidden px-4 pb-4 pt-3">
            {artist ? (
              <KaraokeTrackList artist={artist} onSelect={onSelect} />
            ) : (
              <KaraokeArtistGrid open={open} onSelect={setArtist} />
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function KaraokeArtistGrid({
  open,
  onSelect,
}: {
  open: boolean;
  onSelect: (artist: KaraokeArtist) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const { data: artists } = useQuery({
    queryKey: ["karaokeArtists"],
    queryFn: () => listKaraokeArtists(),
    enabled: open,
  });
  const language = useKaraokeLanguage(artists);
  const q = query.trim().toLowerCase();
  // Browsing shows one language's singers; a search looks across every language, since someone
  // typing a name already knows who they want.
  const filtered = artists?.filter((a) =>
    q ? a.name.toLowerCase().includes(q) : a.language === language.active,
  );

  return (
    <>
      <label className="flex items-center gap-2 rounded-full bg-muted/60 px-4 py-2.5 ring-1 ring-border">
        <Search className="h-4 w-4 text-muted-foreground" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("record.karaokeSearchPlaceholder")}
          className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
      </label>
      {!q && (
        <KaraokeLanguageTabs
          languages={language.available}
          value={language.active}
          onChange={language.setActive}
        />
      )}
      <div className="mt-3 flex-1 overflow-y-auto">
        {filtered?.length === 0 && (
          <div className="p-4 text-center text-sm text-muted-foreground">
            <p>{t("record.noArtists")}</p>
          </div>
        )}
        <div className="grid grid-cols-3 gap-x-3 gap-y-6">
          {filtered?.map((a, i) => (
            <button
              key={a.id}
              onClick={() => onSelect(a)}
              className="press-scale flex flex-col items-center gap-2 rounded-2xl p-1 text-center"
            >
              <div
                className={`animate-float-avatar grid aspect-square w-full place-items-center rounded-full p-[2px] shadow-pop ${
                  BRAND_COLOR_ROTATION[i % BRAND_COLOR_ROTATION.length]
                }`}
                style={{ animationDelay: `${(i % 6) * 0.35}s` }}
              >
                <div className="grid h-full w-full place-items-center overflow-hidden rounded-full bg-card ring-2 ring-background">
                  {a.imageUrl ? (
                    <img
                      src={a.imageUrl}
                      alt={a.name}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <User className="h-6 w-6 text-muted-foreground" />
                  )}
                </div>
              </div>
              <p className="line-clamp-1 text-xs font-semibold">{a.name}</p>
              <p className="text-[10px] text-muted-foreground">
                {t("record.songsCount", { count: a.trackCount })}
              </p>
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

function KaraokeTrackList({
  artist,
  onSelect,
}: {
  artist: KaraokeArtist;
  onSelect: (track: KaraokeTrack) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const { data: tracks } = useQuery({
    queryKey: ["karaokeTracks", artist.name, query],
    queryFn: () => listKaraokeTracks({ data: { artist: artist.name, query } }),
  });

  return (
    <>
      <p className="mb-2 text-lg font-semibold">{artist.name}</p>
      <label className="flex items-center gap-2 rounded-full bg-muted/60 px-4 py-2.5 ring-1 ring-border">
        <Search className="h-4 w-4 text-muted-foreground" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("record.karaokeSearchPlaceholder")}
          className="w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
        />
      </label>
      <div className="mt-3 flex-1 space-y-2 overflow-y-auto">
        {tracks?.length === 0 && (
          <div className="p-4 text-center text-sm text-muted-foreground">
            <p>{t("record.noTracksForArtist")}</p>
            <p className="mt-2 text-[11px]">{t("record.noKaraokeTracksHint")}</p>
          </div>
        )}
        {tracks?.map((track, i) => (
          <button
            key={track.id}
            onClick={() => onSelect(track)}
            className="press-scale flex w-full items-center gap-3 rounded-2xl border border-border bg-card/60 p-3 text-start hover:border-primary/50"
          >
            <div
              className={`grid h-11 w-11 shrink-0 place-items-center rounded-xl ${
                i % 2 === 0 ? "bg-brand-teal" : "bg-brand-gold"
              }`}
            >
              <Music2 className="h-5 w-5 text-white" />
            </div>
            <div className="flex-1 overflow-hidden">
              <p className="line-clamp-1 text-sm font-semibold">{track.title}</p>
              {track.artist && (
                <p className="line-clamp-1 text-xs text-muted-foreground">{track.artist}</p>
              )}
            </div>
          </button>
        ))}
      </div>
    </>
  );
}

// Shown after a track is picked — from the artist/track browser above, or a "Use this sound"
// deep link from the sound page — and before the full-screen recording stage. Mirrors Instagram's
// "use this audio" picker: whole song, or drag a trimmed range and hear exactly that window loop
// while you decide. Confirming hands the chosen start back to RecordPage as `segmentStart`, which
// is where the recording stage's playback (and the actual take) begins instead of 0:00.
function KaraokeSegmentPicker({
  track,
  onBack,
  onConfirm,
}: {
  track: KaraokeTrack;
  onBack: () => void;
  onConfirm: (startSeconds: number, endSeconds: number | null) => void;
}) {
  const { t } = useTranslation();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [mode, setMode] = useState<"full" | "part">("full");
  const [duration, setDuration] = useState(track.durationSeconds || 0);
  // The channel's ad/logo at the head of the video (karaoke_tracks.intro_skip_seconds): "whole
  // song" starts after it, and a trimmed range can't reach back into it.
  const introSkip = Math.max(0, track.introSkipSeconds ?? 0);
  const [rangeStart, setRangeStart] = useState(introSkip);
  const [rangeEnd, setRangeEnd] = useState(() =>
    Math.min(introSkip + 30, track.durationSeconds || introSkip + 30),
  );
  const [playing, setPlaying] = useState(false);

  // The track row's own durationSeconds can be missing or stale — once the element itself loads
  // metadata, that's the real number, and the default trim window resizes to fit it. Also parks
  // the paused preview on the first frame of the song rather than the channel's ad.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onLoaded = () => {
      const d = v.duration;
      if (Number.isFinite(d) && d > 0) {
        setDuration(d);
        setRangeEnd((prev) => Math.min(prev || introSkip + 30, d));
      }
      if (v.currentTime < introSkip) v.currentTime = introSkip;
    };
    v.addEventListener("loadedmetadata", onLoaded);
    // A video already in the browser's cache (a track opened before) can have its metadata
    // before this effect runs — the event has come and gone, so read it now.
    if (v.readyState >= HTMLMediaElement.HAVE_METADATA) onLoaded();
    return () => v.removeEventListener("loadedmetadata", onLoaded);
  }, [introSkip]);

  const windowStart = mode === "full" ? introSkip : rangeStart;
  const windowEnd = mode === "full" ? duration : rangeEnd;

  // Loops playback across exactly the selected window while previewing, so "whole song" vs. a
  // trimmed range is something the user hears change, not just a number on a bar.
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !playing) return;
    // Before the metadata is in, windowEnd may still be 0 — play from the start of the window
    // and leave the end check until the real duration is known.
    const end = windowEnd > windowStart ? windowEnd : Infinity;
    if (v.currentTime < windowStart || v.currentTime >= end) v.currentTime = windowStart;
    v.play().catch(() => {});
    const onTime = () => {
      // Never the channel's ad: whatever moved playback before the window (a seek that landed
      // before the metadata did), it goes back to the window's start.
      if (v.currentTime < windowStart - 0.25) v.currentTime = windowStart;
      else if (v.currentTime >= end - 0.05) {
        v.currentTime = windowStart;
        v.play().catch(() => {});
      }
    };
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("playing", onTime);
    return () => {
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("playing", onTime);
    };
  }, [playing, windowStart, windowEnd]);

  useEffect(() => {
    if (!playing) videoRef.current?.pause();
  }, [playing]);

  // Switching modes always restarts the preview from the new window's start rather than leaving
  // playback wherever it happened to land in the old one.
  const selectMode = (next: "full" | "part") => {
    setMode(next);
    if (videoRef.current) videoRef.current.currentTime = next === "full" ? introSkip : rangeStart;
  };

  return (
    <div className="safe-frame fixed inset-0 z-40 mx-auto flex max-w-[520px] flex-col bg-background [--safe-frame-color:var(--background)]">
      <div className="flex items-center gap-3 border-b border-border px-4 py-3">
        <button
          onClick={onBack}
          className="flex items-center gap-1.5 text-sm text-muted-foreground"
        >
          <ArrowLeft className="h-4 w-4 rtl:rotate-180" />
          {t("common.cancel")}
        </button>
      </div>

      <div className="flex flex-1 flex-col overflow-y-auto px-4 pb-4 pt-3">
        <p className="line-clamp-1 text-lg font-semibold">{track.title}</p>
        {track.artist && (
          <p className="line-clamp-1 text-sm text-muted-foreground">{track.artist}</p>
        )}

        <div className="relative mt-4 aspect-video w-full shrink-0 overflow-hidden rounded-2xl bg-black">
          <video
            ref={videoRef}
            src={track.videoUrl}
            className="h-full w-full object-contain"
            playsInline
            preload="auto"
            muted={false}
          />
          <button
            onClick={() => setPlaying((p) => !p)}
            aria-label={playing ? t("common.pause") : t("record.previewPlay")}
            className="absolute inset-0 grid place-items-center bg-black/10"
          >
            <span className="grid h-14 w-14 place-items-center rounded-full bg-black/50 text-white backdrop-blur-sm">
              {playing ? (
                <Pause className="h-6 w-6 fill-white" />
              ) : (
                <Play className="h-6 w-6 fill-white" />
              )}
            </span>
          </button>
        </div>

        <section className="mt-5 shrink-0 overflow-hidden rounded-3xl border border-border bg-card p-4 shadow-pop">
          <div className="flex items-center gap-2.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl bg-brand-coral/15 text-brand-coral">
              <Mic className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h2 className="text-base font-bold leading-tight">{t("record.segmentTitle")}</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">{t("record.segmentSubtitle")}</p>
            </div>
          </div>

          <div role="radiogroup" className="mt-4 grid grid-cols-2 gap-2.5">
            {(
              [
                {
                  value: "full",
                  icon: Music2,
                  label: t("record.fullSong"),
                  desc: t("record.fullSongDesc"),
                },
                {
                  value: "part",
                  icon: Scissors,
                  label: t("record.selectPart"),
                  desc: t("record.selectPartDesc"),
                },
              ] as const
            ).map(({ value, icon: Icon, label, desc }) => {
              const active = mode === value;
              return (
                <button
                  key={value}
                  role="radio"
                  aria-checked={active}
                  onClick={() => selectMode(value)}
                  className={`relative flex flex-col items-start gap-2 rounded-2xl border p-3 text-start transition-colors press-scale ${
                    active
                      ? "border-[var(--coral-text)] bg-brand-coral/10 ring-4 ring-brand-coral/15"
                      : "border-border bg-[var(--surface-sunken)] hover:border-[var(--hairline-strong)]"
                  }`}
                >
                  <span
                    className={`grid h-9 w-9 place-items-center rounded-full ${
                      active ? "bg-brand-coral text-white" : "bg-muted text-muted-foreground"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                  </span>
                  <span className="text-sm font-bold">{label}</span>
                  <span className="text-[11px] leading-snug text-muted-foreground">{desc}</span>
                  <span
                    aria-hidden
                    className={`absolute end-3 top-3 grid h-5 w-5 place-items-center rounded-full border ${
                      active
                        ? "border-transparent bg-brand-coral text-white"
                        : "border-[var(--hairline-strong)]"
                    }`}
                  >
                    {active && <Check className="h-3 w-3" strokeWidth={3} />}
                  </span>
                </button>
              );
            })}
          </div>

          <AnimatePresence initial={false}>
            {mode === "part" && duration > 0 && (
              <motion.div
                key="range"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.25, ease: "easeOut" }}
                className="overflow-hidden"
              >
                <div className="mt-4 border-t border-border pt-4">
                  <RangeScrubber
                    duration={duration}
                    start={rangeStart}
                    end={rangeEnd}
                    onChange={(rawStart, nextEnd) => {
                      const nextStart = Math.max(introSkip, rawStart);
                      setRangeStart(nextStart);
                      setRangeEnd(nextEnd);
                      if (videoRef.current) videoRef.current.currentTime = nextStart;
                    }}
                  />
                  <p className="mt-2 text-center text-xs text-muted-foreground">
                    {t("record.dragToSelect")}
                  </p>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </section>

        <div className="min-h-5 flex-1" />
        <button
          onClick={() =>
            mode === "part" ? onConfirm(rangeStart, rangeEnd) : onConfirm(introSkip, null)
          }
          className="flex w-full shrink-0 items-center justify-center gap-2 rounded-full bg-brand-coral py-3 text-sm font-bold text-white shadow-pop-coral press-scale"
        >
          <Mic className="h-4 w-4" />
          {t("record.continueToRecord")}
        </button>
      </div>
    </div>
  );
}

// Full-screen 3-2-1 before a fresh take: a dimmed, blurred stage with a coral glow, one big
// numeral per second inside a ring that drains with it, and the two things that matter most for a
// clean take (headphones, a quiet room) as a last reminder. The mic is already open underneath.
function CountdownOverlay({ value, onCancel }: { value: number; onCancel: () => void }) {
  const { t } = useTranslation();
  const R = 92;
  const C = 2 * Math.PI * R;

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.35 } }}
      className="absolute inset-0 z-50 flex flex-col items-center justify-center overflow-hidden bg-black/75 px-6 text-white backdrop-blur-md"
      role="timer"
      aria-live="assertive"
    >
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/2 h-[34rem] w-[34rem] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-60 blur-3xl"
        style={{
          background:
            "radial-gradient(circle, oklch(0.57 0.2 25 / 0.55) 0%, oklch(0.38 0.13 275 / 0.35) 45%, transparent 70%)",
        }}
      />

      <motion.p
        initial={{ y: -8, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ delay: 0.1 }}
        className="relative text-sm font-semibold tracking-wide text-white/80"
      >
        {t("record.countdownTitle")}
      </motion.p>

      <div className="relative mt-6 grid h-60 w-60 place-items-center">
        {/* Sonar rings, one per beat */}
        <motion.span
          key={`wave-${value}`}
          aria-hidden
          className="absolute inset-6 rounded-full border-2 border-[var(--coral-text)]"
          initial={{ scale: 0.85, opacity: 0.7 }}
          animate={{ scale: 1.45, opacity: 0 }}
          transition={{ duration: 1, ease: "easeOut" }}
        />
        <svg viewBox="0 0 200 200" className="absolute inset-0 h-full w-full -rotate-90">
          <circle
            cx="100"
            cy="100"
            r={R}
            fill="none"
            stroke="oklch(1 0 0 / 0.12)"
            strokeWidth="4"
          />
          <motion.circle
            key={`ring-${value}`}
            cx="100"
            cy="100"
            r={R}
            fill="none"
            stroke="var(--coral-text)"
            strokeWidth="5"
            strokeLinecap="round"
            strokeDasharray={C}
            initial={{ strokeDashoffset: 0 }}
            animate={{ strokeDashoffset: C }}
            transition={{ duration: 1, ease: "linear" }}
          />
        </svg>
        <AnimatePresence mode="popLayout">
          <motion.span
            key={value}
            initial={{ scale: 1.8, opacity: 0, filter: "blur(12px)" }}
            animate={{ scale: 1, opacity: 1, filter: "blur(0px)" }}
            exit={{ scale: 0.5, opacity: 0, filter: "blur(8px)" }}
            transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
            className="font-numeric text-[7.5rem] font-extrabold leading-none drop-shadow-[0_0_30px_oklch(0.57_0.2_25/0.6)]"
          >
            {value}
          </motion.span>
        </AnimatePresence>
      </div>

      <motion.p
        initial={{ y: 8, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ delay: 0.2 }}
        className="relative mt-6 text-center text-lg font-bold"
      >
        {t("record.countdownHint")}
      </motion.p>

      <motion.div
        initial={{ y: 8, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ delay: 0.3 }}
        className="relative mt-4 flex flex-wrap items-center justify-center gap-2"
      >
        <span className="flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-medium text-white/90">
          <Headphones className="h-3.5 w-3.5" />
          {t("record.countdownChipHeadphones")}
        </span>
        <span className="flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-medium text-white/90">
          <VolumeX className="h-3.5 w-3.5" />
          {t("record.countdownChipQuiet")}
        </span>
      </motion.div>

      <button
        onClick={onCancel}
        className="absolute bottom-8 left-1/2 -translate-x-1/2 rounded-full px-5 py-2 text-sm text-white/70 transition-colors hover:text-white"
      >
        {t("record.countdownCancel")}
      </button>
    </motion.div>
  );
}

// Dual-handle trim bar for picking a start/end window out of the full song — the "choose a part"
// counterpart to ScrubBar above, but bounded by the song's total length instead of how much has
// been recorded so far, and both ends move independently instead of only rewinding from "now".
function RangeScrubber({
  duration,
  start,
  end,
  onChange,
}: {
  duration: number;
  start: number;
  end: number;
  onChange: (start: number, end: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<"start" | "end" | null>(null);
  // Never let the two handles collapse into a zero-length (or near-zero) window.
  const minGap = Math.min(3, duration);

  const clamp = (v: number) => Math.min(duration, Math.max(0, v));
  const valueFromClientX = (clientX: number) => {
    const el = trackRef.current;
    if (!el || duration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return fraction * duration;
  };

  const startDrag = (handle: "start" | "end") => (e: React.PointerEvent) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    draggingRef.current = handle;
  };
  const move = (e: React.PointerEvent) => {
    const handle = draggingRef.current;
    if (!handle) return;
    const value = valueFromClientX(e.clientX);
    if (handle === "start") onChange(clamp(Math.min(value, end - minGap)), end);
    else onChange(start, clamp(Math.max(value, start + minGap)));
  };
  const endDrag = () => {
    draggingRef.current = null;
  };

  const startFraction = duration > 0 ? start / duration : 0;
  const endFraction = duration > 0 ? end / duration : 1;

  const tickInterval = pickTickInterval(duration);
  const ticks: number[] = [];
  for (let s = 0; s <= duration; s += tickInterval) ticks.push(s);
  if (ticks[ticks.length - 1] !== duration) ticks.push(duration);

  return (
    <div dir="ltr" className="select-none">
      <div
        ref={trackRef}
        onPointerMove={move}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="relative h-8 w-full touch-none"
      >
        {ticks.map((s) => (
          <div
            key={s}
            className="absolute top-0 h-1.5 w-px bg-muted-foreground/40"
            style={{ left: `${(s / duration) * 100}%` }}
          />
        ))}
        <div className="absolute inset-x-0 top-3 h-1.5 rounded-full bg-muted/50" />
        <div
          className="absolute top-3 h-1.5 rounded-full bg-brand-coral"
          style={{
            left: `${startFraction * 100}%`,
            width: `${(endFraction - startFraction) * 100}%`,
          }}
        />
        <div
          onPointerDown={startDrag("start")}
          className="absolute top-3 h-5 w-5 -translate-x-1/2 -translate-y-1/2 touch-none rounded-full border-2 border-white bg-brand-coral shadow"
          style={{ left: `${startFraction * 100}%` }}
        />
        <div
          onPointerDown={startDrag("end")}
          className="absolute top-3 h-5 w-5 -translate-x-1/2 -translate-y-1/2 touch-none rounded-full border-2 border-white bg-brand-coral shadow"
          style={{ left: `${endFraction * 100}%` }}
        />
      </div>
      <div className="relative h-3.5 text-[9px] text-muted-foreground">
        {ticks.map((s, i) => {
          if (i === 0)
            return (
              <span key={s} className="absolute left-0">
                {formatTime(s)}
              </span>
            );
          if (i === ticks.length - 1)
            return (
              <span key={s} className="absolute right-0">
                {formatTime(s)}
              </span>
            );
          return (
            <span
              key={s}
              className="absolute -translate-x-1/2"
              style={{ left: `${(s / duration) * 100}%` }}
            >
              {formatTime(s)}
            </span>
          );
        })}
      </div>
      <p className="mt-1 text-center text-xs font-semibold text-foreground">
        {formatTime(start)} – {formatTime(end)}
      </p>
    </div>
  );
}

// Fills the letterboxing around an object-contain karaoke video with a softened, scaled-up copy
// of the same live frame instead of leaving it flat black — samples directly from the real
// `<video>` element every tick (via drawImage), so unlike a second video element it can never
// drift out of sync with whatever the real one is currently doing (playing, paused, mid-scrub).
// Throttled well below the visible video's own frame rate since it's purely decorative.
function BlurredVideoBackdrop({
  videoRef,
}: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;

    let raf = 0;
    let lastDrawAt = 0;
    const FRAME_INTERVAL = 1000 / 12;

    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (now - lastDrawAt < FRAME_INTERVAL) return;
      lastDrawAt = now;

      const video = videoRef.current;
      if (!video || video.readyState < 2 || !video.videoWidth) return;

      // Full screen resolution through a 36px canvas blur. A 2026-12-23 attempt drew it 24px wide
      // and stretched it to save phone CPU for the monitor; it looked worse and did nothing for
      // the latency, so it's back as it was.
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(1, Math.round(rect.width * dpr));
      const h = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }

      const scale = Math.max(w / video.videoWidth, h / video.videoHeight);
      const dw = video.videoWidth * scale;
      const dh = video.videoHeight * scale;
      ctx.filter = "blur(36px)";
      ctx.drawImage(video, (w - dw) / 2, (h - dh) / 2, dw, dh);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [videoRef]);

  return (
    <canvas ref={canvasRef} aria-hidden className="absolute inset-0 h-full w-full opacity-70" />
  );
}

// The pitch rail's tray content: a real key change (± semitones, tap twice for a whole tone), not
// just a display — every tap drives ensurePitchGraph/applyLivePitch in RecordPage, which actually
// re-pitches the backing track's live audio via a Tone.PitchShift node.
function PitchTray({
  value,
  limit,
  onAdjust,
  onReset,
  disabled,
}: {
  value: number;
  limit: number;
  onAdjust: (delta: number) => void;
  onReset: () => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col items-center gap-2 px-2 py-1">
      <p className="text-center text-[11px] text-white/70">{t("record.pitchHint")}</p>
      <div className="flex items-center gap-5">
        <motion.button
          type="button"
          onClick={() => onAdjust(-1)}
          disabled={disabled || value <= -limit}
          whileTap={disabled ? undefined : { scale: 0.9 }}
          aria-label="-1"
          className="grid h-11 w-11 place-items-center rounded-full bg-white/15 text-white disabled:opacity-30"
        >
          <ChevronDown className="h-5 w-5" />
        </motion.button>
        <button
          type="button"
          onClick={onReset}
          disabled={disabled || value === 0}
          className="flex w-16 flex-col items-center disabled:opacity-60"
        >
          <span className="text-xl font-bold tabular-nums text-white">
            {value > 0 ? `+${value}` : value}
          </span>
          <span className="flex items-center gap-0.5 text-[10px] text-white/60">
            {value === 0 ? (
              t("record.pitchInKey")
            ) : (
              <>
                <RotateCcw className="h-2.5 w-2.5" />
                {t("record.pitchReset")}
              </>
            )}
          </span>
        </button>
        <motion.button
          type="button"
          onClick={() => onAdjust(1)}
          disabled={disabled || value >= limit}
          whileTap={disabled ? undefined : { scale: 0.9 }}
          aria-label="+1"
          className="grid h-11 w-11 place-items-center rounded-full bg-white/15 text-white disabled:opacity-30"
        >
          <ChevronUp className="h-5 w-5" />
        </motion.button>
      </div>
    </div>
  );
}

// The immersive stage's icon-rail button: same circular glass icon as ControlButton, with a small
// caption under it that's always shown, so it's never a guess what an icon does. Capped in width
// (wrapping to a second line if needed) so a long caption can't push past the screen edge.
function RailControl({
  icon,
  label,
  onClick,
  disabled,
  active,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
}) {
  return (
    <div className="flex flex-col items-center gap-1">
      <ControlButton
        icon={icon}
        label={label}
        onClick={onClick}
        disabled={disabled}
        active={active}
        variant="glass"
      />
      <span className="max-w-[4.25rem] rounded-lg bg-black/70 px-1.5 py-0.5 text-center text-[10px] font-semibold leading-tight text-white ring-1 ring-white/15 backdrop-blur-sm">
        {label}
      </span>
    </div>
  );
}

function ControlButton({
  icon,
  label,
  onClick,
  variant = "glass",
  disabled,
  active,
  size = "md",
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  variant?: "primary" | "accent" | "glass";
  disabled?: boolean;
  // Highlights the button (a bright ring) to mark an on/open toggle state — used by the
  // immersive stage's icon rail (camera/background/filters/monitor), which are all persistent
  // toggles rather than one-off actions like the record/pause/finish buttons this was built for.
  active?: boolean;
  size?: "sm" | "md";
}) {
  const variantClass =
    variant === "primary"
      ? "bg-brand-coral text-white shadow-pop-coral"
      : variant === "accent"
        ? "border border-accent bg-accent/20 text-accent"
        : "glass text-foreground";
  const sizeClass = size === "sm" ? "h-11 w-11" : "h-12 w-12";
  return (
    <motion.button
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      whileTap={disabled ? undefined : { scale: 0.9 }}
      whileHover={disabled ? undefined : { scale: 1.05 }}
      transition={{ type: "spring", stiffness: 450, damping: 25 }}
      className={`grid ${sizeClass} shrink-0 place-items-center rounded-full disabled:opacity-50 ${variantClass} ${
        active ? "ring-2 ring-white" : ""
      }`}
    >
      {icon}
    </motion.button>
  );
}
