/**
 * Keeps a muted <video> (the camera take) on the sound's timeline, one call per animation frame.
 *
 * Camera takes from MediaRecorder carry a keyframe only every 3–7 seconds, so a seek into the
 * middle of the take makes the browser decode everything since the last keyframe first. On a phone
 * that takes longer than the sound needs to run past the spot again. Seeking to "where the sound
 * is now" then lands behind, the next frame seeks again, and the picture never moves (Studio
 * 2026-12-24: one scrub froze it for good, through mastering and everything).
 *
 * So a jump goes a little ahead of the sound, by what a seek costs on this device (learned from
 * every seek it makes), and the picture waits on that frame for the sound to arrive, then plays.
 * Small drift is steered with the playback rate, never by seeking.
 */
export type VideoFollower = {
  /** Seconds of media a seek is sent ahead of the sound. Grows when a seek lands late. */
  lead: number;
  /** The seek being waited on — this follower's own or the scrubber's — and when it was seen
   * starting (performance time), to learn what a seek costs here. */
  pending: { sentAt: number } | null;
};

export function createVideoFollower(): VideoFollower {
  return { lead: 0.35, pending: null };
}

const MIN_LEAD = 0.15;
const MAX_LEAD = 4;
// Further apart than this while playing and the picture jumps instead of being steered.
const JUMP_DRIFT = 0.5;
// A held frame this close to the sound (or a little behind it) starts playing; steering takes the rest.
const START_WINDOW = 0.03;
const LATE_LIMIT = 0.25;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * `heard`: where the sound coming out of the speaker is, in take seconds. `rate`: the playback
 * speed the sound runs at.
 */
export function followVideo(
  video: HTMLVideoElement,
  follower: VideoFollower,
  heard: number,
  rate: number,
  now = performance.now(),
): void {
  // A seek in flight — ours or the scrubber's — is waited out; seeking again would start it over.
  if (video.seeking) {
    follower.pending ??= { sentAt: now };
    return;
  }
  const pending = follower.pending;
  if (pending) {
    follower.pending = null;
    // How long the seek really took, in media seconds the sound covered meanwhile, with a margin.
    const cost = ((now - pending.sentAt) / 1000) * rate;
    const wanted = clamp(cost * 1.4 + 0.08, MIN_LEAD, MAX_LEAD);
    follower.lead = wanted > follower.lead ? wanted : follower.lead * 0.7 + wanted * 0.3;
  }
  const duration = Number.isFinite(video.duration) ? video.duration : Infinity;
  // A picture shorter than the sound stays on its last frame.
  if (heard >= duration - 0.05) {
    if (!video.paused) video.pause();
    return;
  }
  const drift = video.currentTime - heard;
  if (video.paused) {
    if (drift > START_WINDOW) {
      // Ahead: hold this frame until the sound gets here — unless it's far off (a fresh element).
      if (drift > MAX_LEAD + 1) jumpAhead(video, follower, heard, rate, duration, now);
      return;
    }
    if (drift >= -LATE_LIMIT) {
      video.playbackRate = rate;
      video.play().catch(() => {});
      return;
    }
    // Landed behind the sound: the seek was slower than allowed for (the lead has just grown to
    // what it really cost). Go again.
    jumpAhead(video, follower, heard, rate, duration, now);
    return;
  }
  if (Math.abs(drift) > JUMP_DRIFT) {
    jumpAhead(video, follower, heard, rate, duration, now);
    return;
  }
  const steer = Math.abs(drift) > 0.02 ? clamp(1 - drift * 1.5, 0.75, 1.3) : 1;
  const next = rate * steer;
  if (Math.abs(video.playbackRate - next) > 0.005) video.playbackRate = next;
}

function jumpAhead(
  video: HTMLVideoElement,
  follower: VideoFollower,
  heard: number,
  rate: number,
  duration: number,
  now: number,
) {
  video.pause();
  video.currentTime = Math.min(heard + follower.lead * rate, Math.max(0, duration - 0.1));
  follower.pending = { sentAt: now };
}
