import { toast } from "sonner";

/**
 * A song or beat picked from the phone (BeatImport.tsx's beat door, VocalRemover.tsx's song door):
 * the checks it has to pass before it goes on the stage or up to storage.
 */

const BEAT_EXTENSIONS = ["mp3", "wav", "m4a", "aac", "ogg", "flac"];
const EXT_FOR_MIME: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};
/** The upload limit (server.ts / functions/uploads.ts). */
const MAX_BYTES = 100 * 1024 * 1024;
const MIN_SECONDS = 15;
/** Studio decodes the whole backing into memory next to the take — a phone has room for a song,
 * not an hour-long mix. */
const MAX_SECONDS = 10 * 60;

export type PickedBeat = {
  /** The file picked from the phone — null for an instrumental already in storage (VocalRemover). */
  file: File | null;
  /** Object URL the stage plays it from until it's uploaded, or the stored file's own URL. */
  url: string;
  title: string;
  /** File extension it's uploaded under. */
  ext: string;
  duration: number;
};

/** The file's length, read from its metadata alone (no full decode) — null when this browser
 * can't play it at all. */
function readDuration(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const audio = new Audio();
    audio.preload = "metadata";
    const done = (value: number | null) => {
      window.clearTimeout(timer);
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.removeAttribute("src");
      audio.load();
      resolve(value);
    };
    const timer = window.setTimeout(() => done(null), 15000);
    audio.onloadedmetadata = () =>
      done(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null);
    audio.onerror = () => done(null);
    audio.src = url;
  });
}

/** Checks a song or beat picked from the phone: audio, fits the upload, a song's length and
 * playable here. Toasts what's wrong and returns null, or the file with an object URL to play. */
export async function checkAudioFile(
  file: File,
  t: (key: string) => string,
): Promise<(PickedBeat & { file: File }) | null> {
  const named = file.name.split(".").pop()?.toLowerCase() ?? "";
  const ext = BEAT_EXTENSIONS.includes(named) ? named : EXT_FOR_MIME[file.type];
  if (!ext && !file.type.startsWith("audio/")) {
    toast.error(t("beat.notAudio"));
    return null;
  }
  if (file.size > MAX_BYTES) {
    toast.error(t("beat.tooBig"));
    return null;
  }
  const url = URL.createObjectURL(file);
  const duration = await readDuration(url);
  const reject = (key: string) => {
    URL.revokeObjectURL(url);
    toast.error(t(key));
    return null;
  };
  if (duration == null) return reject("beat.unreadable");
  if (duration < MIN_SECONDS) return reject("beat.tooShort");
  if (duration > MAX_SECONDS) return reject("beat.tooLong");
  const title =
    file.name
      .replace(/\.[^.]+$/, "")
      .replace(/[_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80) || t("beat.untitled");
  return { file, url, title, ext: ext ?? "mp3", duration };
}

/** The accept list for a song or beat file input. */
export const AUDIO_ACCEPT = "audio/*,.mp3,.wav,.m4a,.aac,.ogg,.flac";
