import { useEffect, useRef, useState } from "react";
import * as Tone from "tone";
import { useTranslation } from "react-i18next";
import { useMutation } from "@tanstack/react-query";
import { toast } from "sonner";
import { Wand2, Play, Pause, Mic, Square, Loader2, Check, X, Scissors } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { smartUploadMedia } from "@/lib/blob-upload";
import { updateDraftAudio } from "@/functions/posts";
import { processRecording } from "@/lib/mix-recording";
import { replaceSegment } from "@/lib/audio-splice";
import * as videoSplice from "@/lib/video-splice";
import { openSelfieCamera, buildCombinedRecorder } from "@/lib/camera-capture";
import { MIC_CONSTRAINTS } from "@/lib/layer-capture";
import { outputLatencySeconds } from "@/lib/vocal-chain";
import { translateServerError } from "@/lib/i18n";
import { LogoPulse } from "@/components/LogoPulse";
import { ScrollSafeRange } from "@/components/ScrollSafeRange";
import { LyricsPrompter } from "@/components/LyricsPad";
import type { Lyrics } from "@/lib/lyrics";

// The mic is opened with the take's own settings (MIC_CONSTRAINTS, the same as record.tsx's): AEC
// off (it forces a different, speaker-routing audio session on Android), NS/AGC off (the noise
// comes out offline instead — see noise-reduction.ts), mono, 48kHz — so a re-recorded section
// doesn't sound like it came from a different mic setup than the rest of the take.

// A key-changed backing plays through Tone's granular pitch shifter, which sounds about this late
// (half its 100ms window) — it's started this much earlier so it's heard on time, the same
// allowance record.tsx makes for it.
const PITCH_SHIFT_DELAY_SECONDS = 0.05;

// How far before the marked start point playback cues from, so punching in lands where the
// original phrase actually picks up instead of starting cold with no sense of tempo/pitch.
const PREROLL_SECONDS = 2;

function formatTime(s: number) {
  const m = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(Math.floor(s % 60)).padStart(2, "0");
  return `${m}:${ss}`;
}

type Phase = "marking" | "cueing" | "recording" | "splicing" | "reviewing";

export function FixSectionEditor({
  draftId,
  rawVocalUrl,
  backingTrackUrl,
  backingStartOffsetSeconds,
  // The original take's measured latency (see record.tsx's measureRecordLatency) — the spliced
  // take is still mostly that recording, so it's aligned the same way.
  recordLatencySeconds,
  // The key the take was sung in (record.tsx's pitch control): the backing plays at it here too.
  backingPitchSemitones = 0,
  // A karaoke video has its lyrics on screen; a beat of your own is audio only, nothing to show.
  backingIsVideo = true,
  // Studio's hand nudge of the voice against the music (take-edit.ts): later voice, earlier music.
  vocalOffsetSeconds = 0,
  vocalGain,
  backingGain,
  // Seeds the start marker from wherever the caller was already listening (the main Studio
  // scrubber's position), expressed as a 0-1 fraction of that scrubber's own duration rather than
  // raw seconds — this raw take and the mixed audioUrl aren't guaranteed to be exactly the same
  // length (padding/trimming can drift them apart), so mapping proportionally is the only way a
  // position scrubbed to on the mixed track reliably lands on the same audible moment here. Lets
  // you scrub to the spot you want fixed, open this panel, and only have to mark the end instead
  // of re-finding the start from scratch.
  initialStartFraction,
  // When set, this draft has a performance video — the re-recorded punch-in also captures the
  // selfie camera, and saving splices both the audio (rawVocalUrl, unchanged path) and this video
  // in lockstep (see video-splice.ts) so the fix shows up in both.
  videoUrl,
  // A song of your own's words (LyricsPad.tsx), scrolled at the point being fixed — where a karaoke
  // take shows its video.
  lyrics,
  onLyricsChange,
  onSaved,
  onClose,
}: {
  draftId: string;
  rawVocalUrl: string;
  backingTrackUrl?: string | null;
  backingStartOffsetSeconds?: number;
  recordLatencySeconds?: number;
  backingPitchSemitones?: number;
  backingIsVideo?: boolean;
  vocalOffsetSeconds?: number;
  vocalGain: number;
  backingGain: number;
  initialStartFraction?: number;
  videoUrl?: string;
  lyrics?: Lyrics | null;
  onLyricsChange?: (patch: Partial<Lyrics>) => void;
  onSaved: (urls: { audioUrl: string; rawVocalUrl: string; videoUrl?: string }) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<Phase>("marking");
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [start, setStart] = useState<number | null>(null);
  const [end, setEnd] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewVideoUrl, setPreviewVideoUrl] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const backingRef = useRef<HTMLVideoElement | null>(null);
  const camStreamRef = useRef<MediaStream | null>(null);
  const camVideoRef = useRef<HTMLVideoElement | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Array<BlobPart>>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const pendingBlobRef = useRef<Blob | null>(null);
  const pendingVideoBlobRef = useRef<Blob | null>(null);
  // Guards the timeupdate listener that watches for the pre-roll cue crossing `start` — without
  // it, a stray timeupdate firing after the phase has already moved on (e.g. user cancels mid-cue)
  // could kick off a recording nobody asked for anymore.
  const cueingRef = useRef(false);
  // Where the marked start lands in the new recording — what the splice cuts it at. The recorder
  // runs from the start of the pre-roll, with the backing playing straight through it, so these
  // are read off the backing's own clock (see the probe in startFix).
  const recorderStartRef = useRef(0);
  const backingStartedAtRef = useRef<number | null>(null);
  const inputLatencyRef = useRef(0);
  const stopProbeRef = useRef<(() => void) | null>(null);
  // Fallback with no backing to measure against: when the cue crossed the start, and where.
  const crossRef = useRef<{ wall: number; take: number } | null>(null);

  // Where the backing is at a point of the take: the take's 0 sits backingStartOffsetSeconds into
  // it (the skipped intro, or a "choose a part" start), and the take runs recordLatencySeconds
  // behind what the singer heard. Seeking the backing to the take's own time played a different
  // part of the song (and the lyrics for it) than the one being fixed.
  // `takeToBacking`: the backing point heard with a point of the take. `backingLead` adds what a
  // key-changed backing needs to start early to be heard at that point.
  const takeToBacking =
    (backingStartOffsetSeconds ?? 0) - (recordLatencySeconds ?? 0) + vocalOffsetSeconds;
  const backingLead = takeToBacking + (backingPitchSemitones !== 0 ? PITCH_SHIFT_DELAY_SECONDS : 0);
  const backingAt = (takeSeconds: number) => Math.max(0, takeSeconds + backingLead);

  // Where the take is, for the lyrics: the take's own player while marking and cueing; once the
  // mic is open that player is stopped, so the backing's clock (or, with no backing, the time
  // since recording began).
  const recordWallRef = useRef(0);
  const showLyrics =
    !!lyrics &&
    !!onLyricsChange &&
    !backingIsVideo &&
    (phase === "marking" || phase === "cueing" || phase === "recording");
  const lyricsTime = () => {
    if (phase === "recording") {
      const backing = backingRef.current;
      if (backingTrackUrl && backing && !backing.paused) return backing.currentTime - backingLead;
      return (start ?? 0) + (performance.now() - recordWallRef.current) / 1000;
    }
    return audioRef.current?.currentTime ?? currentTime;
  };

  // The backing in the take's key. Built once (an element can only ever get one
  // MediaElementAudioSourceNode) and only for a key-changed take — anything else plays natively.
  useEffect(() => {
    const video = backingRef.current;
    if (!video || backingPitchSemitones === 0) return;
    let source: MediaElementAudioSourceNode | undefined;
    let shifter: Tone.PitchShift | undefined;
    let disposed = false;
    Tone.start()
      .then(() => {
        if (disposed) return;
        const raw = Tone.getContext().rawContext as unknown as AudioContext;
        source = raw.createMediaElementSource(video);
        shifter = new Tone.PitchShift({ pitch: backingPitchSemitones, windowSize: 0.1 });
        Tone.connect(source, shifter);
        shifter.toDestination();
      })
      .catch(() => {});
    return () => {
      disposed = true;
      source?.disconnect();
      shifter?.dispose();
    };
    // The element and the key are fixed for this editor's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    return () => {
      clearInterval(elapsedTimerRef.current);
      stopProbeRef.current?.();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Opens the selfie camera for the whole time this panel is open (not just while actually
  // recording the punch-in) — same reasoning as record.tsx: framed and ready before the user taps
  // record, and doubles as a live self-preview throughout.
  useEffect(() => {
    if (!videoUrl) return;
    let cancelled = false;
    openSelfieCamera()
      .then((camStream) => {
        if (cancelled) {
          camStream.getTracks().forEach((tr) => tr.stop());
          return;
        }
        camStreamRef.current = camStream;
        if (camVideoRef.current) camVideoRef.current.srcObject = camStream;
      })
      .catch(() => toast.error(t("record.cameraDenied")));
    return () => {
      cancelled = true;
      camStreamRef.current?.getTracks().forEach((tr) => tr.stop());
      camStreamRef.current = null;
    };
  }, [videoUrl, t]);

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (playing) {
      audio.pause();
      backingRef.current?.pause();
    } else {
      // Defensive resync before playing — this and the backing video are two independently
      // driven media elements, so re-assert both against the position shown in the UI rather than
      // trusting whatever currentTime a previous seek left them at.
      audio.currentTime = currentTime;
      if (backingRef.current) backingRef.current.currentTime = backingAt(currentTime);
      audio.play().catch(() => {});
      backingRef.current?.play().catch(() => {});
    }
  };

  const markStart = () => {
    const t = currentTime;
    setStart(t);
    if (end != null && end <= t) setEnd(null);
  };

  const markEnd = () => {
    if (start == null) return;
    if (currentTime <= start) {
      toast.error(t("studio.fixInvalidRange"));
      return;
    }
    setEnd(currentTime);
  };

  const cleanupStream = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  /**
   * Punches in. The mic opens and the recorder starts *before* the cue, and the backing plays
   * straight through from the pre-roll into the fix: nothing is opened, seeked or restarted at the
   * marked point itself. An earlier version opened the mic only once the cue reached the start (up
   * to a second on a phone, with the music running on meanwhile) and then jumped the backing back
   * to the start point, so the singer came in off the beat, and nothing measured how late the new
   * recording ran. Now the splice cuts the recording where the take's start actually falls, read
   * off the backing's clock the same way record.tsx's measureRecordLatency measures a take.
   */
  const startFix = async () => {
    if (start == null || end == null || end <= start) {
      toast.error(t("studio.fixInvalidRange"));
      return;
    }
    const audio = audioRef.current;
    if (!audio) return;
    setPhase("cueing");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: MIC_CONSTRAINTS });
    } catch {
      toast.error(t("studio.fixMicDenied"));
      setPhase("marking");
      return;
    }
    streamRef.current = stream;
    chunksRef.current = [];
    const recorder =
      videoUrl && camStreamRef.current
        ? buildCombinedRecorder(stream, camStreamRef.current).recorder
        : new MediaRecorder(stream, { audioBitsPerSecond: 128_000 });
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };
    mediaRecorderRef.current = recorder;
    const settings = stream.getAudioTracks()[0]?.getSettings() as
      (MediaTrackSettings & { latency?: number }) | undefined;
    inputLatencyRef.current = settings?.latency ?? 0;
    backingStartedAtRef.current = null;
    crossRef.current = null;

    const preroll = Math.max(0, start - PREROLL_SECONDS);
    const backing = backingTrackUrl ? backingRef.current : null;
    if (backing) {
      backing.currentTime = backingAt(preroll);
      // Ducked for the whole punch-in (pre-roll included), so less of it leaks into the mic.
      backing.volume = 0.35;
    }
    recorder.onstart = (e) => {
      recorderStartRef.current = e.timeStamp;
      if (!backing) return;
      // Where the backing was when the recorder started, as heard: its playhead now minus the time
      // since, sampled once it's actually moving and kept as a running median. A key-changed
      // backing plays through Web Audio, which its playhead runs ahead of by the output latency
      // and the shifter's delay.
      const samples: number[] = [];
      let last = -1;
      const timer = setInterval(() => {
        const elapsed = (performance.now() - e.timeStamp) / 1000;
        if (elapsed > 4) return clearInterval(timer);
        if (elapsed < 0.2 || backing.paused || backing.seeking || backing.currentTime === last) {
          return;
        }
        last = backing.currentTime;
        const heardLag =
          backingPitchSemitones !== 0 ? outputLatencySeconds() + PITCH_SHIFT_DELAY_SECONDS : 0;
        samples.push(backing.currentTime - elapsed * backing.playbackRate - heardLag);
        const sorted = [...samples].sort((x, y) => x - y);
        backingStartedAtRef.current = sorted[Math.floor(sorted.length / 2)];
      }, 100);
      stopProbeRef.current = () => clearInterval(timer);
    };
    recorder.start();
    audio.currentTime = preroll;
    backing?.play().catch(() => {});
    cueingRef.current = true;
    audio.play().catch(() => {
      // No cue to play (the take can't play here): straight into the fix.
      cueingRef.current = false;
      enterRecording(start);
    });
  };

  const enterRecording = (takeTime: number) => {
    crossRef.current = { wall: performance.now(), take: takeTime };
    recordWallRef.current = performance.now();
    setPhase("recording");
    setElapsed(0);
    elapsedTimerRef.current = setInterval(() => setElapsed((s) => s + 1), 1000);
  };

  // Fires continuously while the pre-roll cue plays; as playback nears the marked start point, the
  // old take stops (a little early, so what's still in the output buffer is gone before the start
  // and doesn't bleed into the new take on a speaker). The recorder and the backing keep running.
  const handleCueTimeUpdate = () => {
    if (!cueingRef.current || start == null) return;
    const audio = audioRef.current;
    if (!audio || audio.currentTime < start - 0.25) return;
    cueingRef.current = false;
    const at = audio.currentTime;
    audio.pause();
    enterRecording(at);
  };

  /** Where the take's marked start falls in the new recording, seconds. */
  const segmentOffset = (takeStart: number) => {
    const startedAt = backingStartedAtRef.current;
    if (startedAt != null) {
      // A sample recorded at r was sung to the backing heard at startedAt + r - input latency,
      // which is take time (that - takeToBacking).
      return takeStart + takeToBacking - startedAt + inputLatencyRef.current;
    }
    // No backing: by the clock, from where the cue crossed the start.
    const cross = crossRef.current;
    if (!cross) return 0;
    return (cross.wall - recorderStartRef.current) / 1000 + (takeStart - cross.take);
  };

  const stopRecording = () => {
    clearInterval(elapsedTimerRef.current);
    stopProbeRef.current?.();
    backingRef.current?.pause();
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state !== "recording") return;
    recorder.onstop = async () => {
      cleanupStream();
      const newBlob = new Blob(chunksRef.current, {
        type: recorder.mimeType || (videoUrl ? "video/webm" : "audio/webm"),
      });
      chunksRef.current = [];
      if (newBlob.size === 0 || start == null || end == null) {
        setPhase("marking");
        return;
      }
      setPhase("splicing");
      try {
        // audio-splice.ts's decodeAudioData transparently extracts just the audio track even
        // when newBlob is actually a video file (verified against a real recorded take) — so the
        // audio side of the fix needs no special-casing here at all.
        const audioBase = await fetch(rawVocalUrl).then((r) => r.blob());
        const offset = Math.max(0, segmentOffset(start));
        const audioResult = await replaceSegment(audioBase, start, end, newBlob, offset);
        const videoResult = videoUrl
          ? await fetch(videoUrl)
              .then((r) => r.blob())
              .then((videoBase) =>
                videoSplice.replaceSegment(
                  videoBase,
                  start,
                  start + audioResult.replacedSeconds,
                  newBlob,
                  offset,
                ),
              )
          : null;
        pendingBlobRef.current = audioResult.blob;
        setPreviewUrl(URL.createObjectURL(audioResult.blob));
        if (videoResult) {
          pendingVideoBlobRef.current = videoResult.blob;
          setPreviewVideoUrl(URL.createObjectURL(videoResult.blob));
        }
        setPhase("reviewing");
      } catch (err) {
        console.error(err);
        toast.error(t("studio.fixSpliceFailed"));
        setPhase("marking");
      }
    };
    recorder.stop();
  };

  const discardFix = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    if (previewVideoUrl) URL.revokeObjectURL(previewVideoUrl);
    setPreviewUrl(null);
    setPreviewVideoUrl(null);
    pendingBlobRef.current = null;
    pendingVideoBlobRef.current = null;
    setPhase("marking");
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      const raw = pendingBlobRef.current;
      if (!raw) throw new Error(t("studio.fixSaveFailed"));
      const mixed = await processRecording(raw, backingTrackUrl || undefined, {
        vocalGain,
        backingGain,
        backingStartOffsetSeconds,
        recordLatencySeconds,
        backingPitchSemitones,
      });
      const videoBlob = pendingVideoBlobRef.current;
      const [rawUp, mixedUp, videoUp] = await Promise.all([
        smartUploadMedia(raw, `fix-raw-${Date.now()}.wav`),
        smartUploadMedia(mixed, `fix-mixed-${Date.now()}.wav`),
        videoBlob
          ? smartUploadMedia(
              videoBlob,
              `fix-video-${Date.now()}.${videoBlob.type.includes("mp4") ? "mp4" : "webm"}`,
            )
          : Promise.resolve(null),
      ]);
      await updateDraftAudio({
        data: {
          id: draftId,
          audioUrl: mixedUp.url,
          rawVocalUrl: rawUp.url,
          ...(videoUp ? { videoUrl: videoUp.url } : {}),
        },
      });
      return { audioUrl: mixedUp.url, rawVocalUrl: rawUp.url, videoUrl: videoUp?.url };
    },
    onSuccess: (urls) => {
      toast.success(t("studio.fixSavedToast"));
      if (previewUrl) URL.revokeObjectURL(previewUrl);
      if (previewVideoUrl) URL.revokeObjectURL(previewVideoUrl);
      onSaved(urls);
    },
    onError: (e: Error) => toast.error(translateServerError(e.message)),
  });

  const cancelPanel = () => {
    clearInterval(elapsedTimerRef.current);
    stopProbeRef.current?.();
    cueingRef.current = false;
    audioRef.current?.pause();
    backingRef.current?.pause();
    if (mediaRecorderRef.current?.state === "recording") {
      mediaRecorderRef.current.onstop = null;
      mediaRecorderRef.current.stop();
    }
    cleanupStream();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    if (previewVideoUrl) URL.revokeObjectURL(previewVideoUrl);
    onClose();
  };

  const startFraction = start != null && duration > 0 ? start / duration : 0;
  const endFraction = end != null && duration > 0 ? end / duration : startFraction;
  const canPunchIn = start != null && end != null && end > start;

  return (
    <section className="mt-5 rounded-3xl border border-accent/40 bg-accent/5 p-4">
      <div className="flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-accent">
          <Scissors className="h-4 w-4" /> {t("studio.fixSection")}
        </h2>
        <button
          onClick={cancelPanel}
          aria-label={t("studio.fixCancel")}
          className="grid h-7 w-7 place-items-center rounded-full text-muted-foreground hover:bg-black/5"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {(showLyrics || backingTrackUrl || videoUrl) && (
        <div className="relative">
          {showLyrics && (
            // The selfie preview below sits in this box's corner, beside the speed buttons.
            <LyricsPrompter
              lyrics={lyrics}
              onChange={onLyricsChange}
              getTime={lyricsTime}
              live={playing || phase === "cueing" || phase === "recording"}
              variant="card"
              className="mt-2 h-72 rounded-xl bg-[var(--surface-sunken)] pb-2 pt-1"
            />
          )}
          {backingTrackUrl && (
            // Visible (and synced to the vocal) during marking/cueing/recording so the karaoke
            // lyrics baked into this video are on screen at the exact point being fixed. Heard
            // from the pre-roll on, so the singer has the beat before the punch-in, and it plays
            // straight through into the fix; muted while marking, where it's only a visual
            // reference, not something to hear alongside the vocal preview.
            <video
              ref={backingRef}
              src={backingTrackUrl}
              className={
                backingIsVideo &&
                (phase === "marking" || phase === "cueing" || phase === "recording")
                  ? "mt-1 aspect-video w-full rounded-xl bg-black object-contain"
                  : "hidden"
              }
              playsInline
              muted={phase !== "cueing" && phase !== "recording"}
            />
          )}
          {videoUrl && (
            // Same visibility window as the backing video above — its underlying camera stream
            // stays open (so it's instantly ready for the next punch-in) but hidden once actually
            // recording is over, rather than floating a live self-preview bubble over nothing
            // while splicing/reviewing is going on, which read as "did this even stop?".
            // Mirrored (-scale-x-100), same as record.tsx's own self-preview, so it reads as a
            // normal selfie-camera mirror instead of the raw, backwards-feeling feed.
            <video
              ref={camVideoRef}
              muted
              autoPlay
              playsInline
              className={
                phase === "marking" || phase === "cueing" || phase === "recording"
                  ? "absolute bottom-2 end-2 h-16 w-12 -scale-x-100 rounded-lg border-2 border-white object-cover shadow-lg"
                  : "hidden"
              }
            />
          )}
        </div>
      )}
      <audio
        ref={audioRef}
        src={rawVocalUrl}
        onLoadedMetadata={(e) => {
          const dur = e.currentTarget.duration || 0;
          setDuration(dur);
          if (initialStartFraction != null) {
            const seeded = Math.min(Math.max(initialStartFraction, 0), 1) * dur;
            e.currentTarget.currentTime = seeded;
            if (backingRef.current) backingRef.current.currentTime = backingAt(seeded);
            setCurrentTime(seeded);
            setStart(seeded);
          }
        }}
        onTimeUpdate={(e) => {
          setCurrentTime(e.currentTarget.currentTime);
          handleCueTimeUpdate();
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      />

      <AnimatePresence mode="wait">
        {(phase === "marking" || phase === "cueing") && (
          <motion.div
            key="marking"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            <p className="mt-1 text-xs text-muted-foreground">{t("studio.fixSectionDesc")}</p>

            <div className="mt-3 flex items-center gap-3">
              <button
                onClick={togglePlay}
                disabled={phase === "cueing" || duration === 0}
                className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-brand-coral text-white shadow-pop-coral disabled:opacity-50"
              >
                {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              </button>
              <div dir="ltr" className="flex-1">
                <ScrollSafeRange
                  value={currentTime}
                  min={0}
                  max={duration || 0}
                  step={0.05}
                  disabled={phase === "cueing"}
                  tapToJump
                  onChange={(v) => {
                    if (audioRef.current) audioRef.current.currentTime = v;
                    if (backingRef.current) backingRef.current.currentTime = backingAt(v);
                    setCurrentTime(v);
                  }}
                  ariaLabel={t("record.seekBar")}
                  ariaValueText={formatTime(currentTime)}
                  className="h-8"
                  trackClassName="h-2 bg-muted/60"
                  fillClassName="bg-primary/70"
                  thumbClassName="[--thumb:14px]"
                >
                  {canPunchIn ? (
                    <div
                      className="absolute top-0 h-2 rounded-full bg-destructive/40"
                      style={{
                        left: `${startFraction * 100}%`,
                        width: `${Math.max(0, endFraction - startFraction) * 100}%`,
                      }}
                    />
                  ) : (
                    start != null && (
                      // A pin marking the start point on its own — e.g. right after opening this
                      // panel already scrubbed to it — so it stays visible while you scrub ahead
                      // to find the end, instead of only appearing once both ends are marked.
                      <div
                        className="absolute top-0 h-2 w-1 rounded-full bg-destructive"
                        style={{ left: `${startFraction * 100}%` }}
                      />
                    )
                  )}
                </ScrollSafeRange>
              </div>
              <span className="w-10 shrink-0 text-end text-[11px] font-mono text-muted-foreground">
                {formatTime(currentTime)}
              </span>
            </div>

            <div className="mt-3 flex items-center gap-2">
              <button
                onClick={markStart}
                disabled={phase === "cueing" || duration === 0}
                className="press-scale flex-1 rounded-full border border-border bg-card px-3 py-2 text-xs font-semibold disabled:opacity-50"
              >
                {t("studio.fixMarkStart")}
              </button>
              <button
                onClick={markEnd}
                disabled={phase === "cueing" || start == null}
                className="press-scale flex-1 rounded-full border border-border bg-card px-3 py-2 text-xs font-semibold disabled:opacity-50"
              >
                {t("studio.fixMarkEnd")}
              </button>
            </div>

            <p className="mt-2 text-center text-[11px] text-muted-foreground">
              {canPunchIn
                ? t("studio.fixSelected", {
                    start: formatTime(start!),
                    end: formatTime(end!),
                    dur: formatTime(end! - start!),
                  })
                : start != null
                  ? t("studio.fixStartMarked", { start: formatTime(start) })
                  : t("studio.fixNoSelection")}
            </p>

            <motion.button
              onClick={startFix}
              disabled={!canPunchIn || phase === "cueing"}
              whileTap={{ scale: 0.97 }}
              className="press-scale mt-3 flex w-full items-center justify-center gap-2 rounded-full bg-brand-coral py-2.5 text-sm font-bold text-white shadow-pop-coral disabled:opacity-40"
            >
              {phase === "cueing" ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> {t("studio.fixCueing")}
                </>
              ) : (
                <>
                  <Mic className="h-4 w-4" /> {t("studio.fixStartOver")}
                </>
              )}
            </motion.button>
          </motion.div>
        )}

        {phase === "recording" && (
          <motion.div
            key="recording"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="mt-3 flex flex-col items-center gap-3"
          >
            <span className="flex items-center gap-1.5 rounded-full bg-destructive/10 px-3 py-1 text-xs font-bold text-danger">
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute inline-flex h-full w-full animate-ring-pulse rounded-full bg-destructive" />
                <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-destructive" />
              </span>
              {t("studio.fixRecording")} {formatTime(elapsed)}
            </span>
            <motion.button
              onClick={stopRecording}
              whileTap={{ scale: 0.92 }}
              className="grid h-14 w-14 place-items-center rounded-full bg-brand-coral text-white shadow-pop-coral"
              aria-label={t("studio.fixStop")}
            >
              <Square className="h-5 w-5" />
            </motion.button>
          </motion.div>
        )}

        {phase === "splicing" && (
          <motion.div
            key="splicing"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="mt-4 flex flex-col items-center justify-center gap-2 py-4"
          >
            <LogoPulse label={t("studio.fixSplicing")} size={48} />
          </motion.div>
        )}

        {phase === "reviewing" && previewUrl && (
          <motion.div
            key="reviewing"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="mt-3"
          >
            <p className="mb-2 text-xs font-semibold text-muted-foreground">
              {t("studio.fixPreviewTitle")}
            </p>
            {previewVideoUrl ? (
              <video controls src={previewVideoUrl} className="w-full rounded-xl" />
            ) : (
              <audio controls src={previewUrl} className="w-full" />
            )}
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                onClick={discardFix}
                disabled={saveMutation.isPending}
                className="press-scale rounded-full border border-border bg-card px-3 py-2.5 text-sm font-semibold disabled:opacity-50"
              >
                {t("studio.fixDiscard")}
              </button>
              <button
                onClick={() => saveMutation.mutate()}
                disabled={saveMutation.isPending}
                className="press-scale flex items-center justify-center gap-1.5 rounded-full bg-brand-coral px-3 py-2.5 text-sm font-bold text-white shadow-pop-coral disabled:opacity-50"
              >
                {saveMutation.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Check className="h-4 w-4" />
                )}
                {t("studio.fixKeep")}
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

export function FixSectionToggle({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      onClick={onClick}
      className="press-scale flex h-12 w-full items-center justify-center gap-2 rounded-xl border border-border text-sm font-semibold transition-colors hover:bg-card"
    >
      <Wand2 className="h-4 w-4 text-brand-gold" />
      {t("studio.fixSection")}
    </button>
  );
}
