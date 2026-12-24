import { pickSupportedMimeType, SEEKABLE_KEYFRAMES } from "./video-synthesis";

/**
 * Opens the user-facing selfie camera — a small picture-in-picture self-view over whatever else
 * is on screen (karaoke video during recording, the raw take during a Fix a Section punch-in),
 * not the main subject, hence the modest requested resolution.
 */
export async function openSelfieCamera(): Promise<MediaStream> {
  return navigator.mediaDevices.getUserMedia({
    video: { facingMode: "user", width: { ideal: 480 } },
  });
}

/**
 * Combines a mic-only audio stream (record.tsx's/FixSectionEditor's own getUserMedia capture)
 * with a camera video stream into one MediaRecorder, using whichever video mimetype/codec this
 * browser actually supports (see pickSupportedMimeType, shared with video-synthesis.ts).
 *
 * `pictureOnly`: the camera alone, no audio track. For a take the Android app's engine records
 * (the vocal comes from there): the page's silent stand-in track came from an AudioContext the
 * WebView left suspended, it never delivered a sample, and the MP4 recorder, waiting on it, stopped
 * writing the picture ~2.5s in (takes of 9s and 43s came out with 2.4s and 2.9s of video, frozen
 * after that in Studio, 2026-12-24).
 */
export function buildCombinedRecorder(
  micStream: MediaStream,
  camStream: MediaStream,
  options: { pictureOnly?: boolean } = {},
): { recorder: MediaRecorder; mimeType: string } {
  if (options.pictureOnly) {
    const mimeType = pickPictureOnlyMimeType();
    const recorder = new MediaRecorder(new MediaStream(camStream.getVideoTracks()), {
      ...SEEKABLE_KEYFRAMES,
      mimeType,
      videoBitsPerSecond: 2_500_000,
    });
    return { recorder, mimeType };
  }
  const combined = new MediaStream([...camStream.getVideoTracks(), ...micStream.getAudioTracks()]);
  const mimeType = pickSupportedMimeType();
  const recorder = new MediaRecorder(combined, {
    ...SEEKABLE_KEYFRAMES,
    mimeType,
    videoBitsPerSecond: 2_500_000,
    audioBitsPerSecond: 128_000,
  });
  return { recorder, mimeType };
}

/** For a recording with no sound at all: the same containers, with no audio codec named. */
function pickPictureOnlyMimeType(): string {
  const candidates = [
    "video/mp4;codecs=avc1.42E01E",
    "video/mp4",
    "video/webm;codecs=vp9",
    "video/webm;codecs=vp8",
    "video/webm",
  ];
  for (const c of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(c)) return c;
  }
  return "video/webm";
}
