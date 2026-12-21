/**
 * Turns a finished track into the file the singer takes home (the download dialog,
 * DownloadDialog.tsx): an MP3 with its title, artist and cover inside, a WAV, or an MP4.
 *
 * Everything happens on the device. The MP3 encoder is LAME compiled to WebAssembly
 * (wasm-media-encoders, ~130KB), fetched only when someone asks for an MP3.
 */
import { audioBufferToWavBlob } from "./wav-encoder";
import { fastStartMp4 } from "./mp4-faststart";
import { throwIfAborted } from "./video-synthesis";

export type ExportFormat = "mp3" | "wav" | "mp4";

export type TrackMeta = {
  title: string;
  artist: string;
  /** Empty for a post that shows the app's colour gradient instead of a picture. */
  coverUrl: string;
};

const MP3_SAMPLE_RATE = 44100;
const MP3_BITRATE = 320;

/** A name that every phone and computer accepts: no path or reserved characters, never empty. */
export function safeFileName(name: string): string {
  const clean = Array.from(name, (c) => (c.charCodeAt(0) < 32 ? " " : c))
    .join("")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .replace(/[. ]+$/, "");
  return clean || "Studio26";
}

export function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoking right away can cancel the download before the browser has read the blob.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function fetchBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`fetch ${res.status}`);
  return res.blob();
}

function isWav(blob: Blob, url?: string): boolean {
  return /wav/i.test(blob.type) || /\.wav(?:\?|$)/i.test(url ?? "");
}

async function decode(blob: Blob, sampleRate?: number): Promise<AudioBuffer> {
  const bytes = await blob.arrayBuffer();
  // An offline context decodes without waking the audio hardware, and resamples to its own rate.
  const ctx = new OfflineAudioContext(2, 1, sampleRate ?? 48000);
  return ctx.decodeAudioData(bytes);
}

const nextTask = () => new Promise<void>((r) => setTimeout(r, 0));

/** A 320kbps stereo MP3. Encodes in slices with a breath between them, so the page stays
 * responsive and `onProgress` (0..1) can move a bar. */
export async function encodeMp3(
  audio: Blob,
  opts: { onProgress?: (p: number) => void; signal?: AbortSignal } = {},
): Promise<Uint8Array> {
  const [{ createEncoder }, { default: wasmUrl }, buffer] = await Promise.all([
    import("wasm-media-encoders"),
    import("wasm-media-encoders/wasm/mp3?url"),
    decode(audio, MP3_SAMPLE_RATE),
  ]);
  throwIfAborted(opts.signal);
  const encoder = await createEncoder("audio/mpeg", wasmUrl);
  const channels = buffer.numberOfChannels >= 2 ? 2 : 1;
  encoder.configure({ channels, sampleRate: buffer.sampleRate, bitrate: MP3_BITRATE });

  const data = Array.from({ length: channels }, (_, ch) => buffer.getChannelData(ch));
  const parts: Uint8Array[] = [];
  const slice = 1152 * 128; // ~3.3s of audio per step
  for (let start = 0; start < buffer.length; start += slice) {
    const end = Math.min(buffer.length, start + slice);
    // The encoder reuses its output memory on every call: keep a copy.
    parts.push(encoder.encode(data.map((d) => d.subarray(start, end))).slice());
    opts.onProgress?.(end / buffer.length);
    await nextTask();
    throwIfAborted(opts.signal);
  }
  parts.push(encoder.finalize().slice());
  return concat(parts);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/** The cover as a JPEG of at most 1000px — what music players show. Null when there is none or
 * it can't be loaded; the file is still made, just without the picture. */
export async function coverJpeg(coverUrl: string): Promise<Uint8Array | null> {
  if (!coverUrl) return null;
  try {
    const bitmap = await createImageBitmap(await fetchBlob(coverUrl));
    const scale = Math.min(1, 1000 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const jpeg = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.9));
    return jpeg ? new Uint8Array(await jpeg.arrayBuffer()) : null;
  } catch {
    return null;
  }
}

/** An ID3v2.3 tag (the version every player reads): title and artist in UTF-16, so Hebrew and
 * every other script show right, and the cover as the front picture. */
export function id3Tag(meta: { title: string; artist: string; cover: Uint8Array | null }) {
  const frames: Uint8Array[] = [];
  const text = (id: string, value: string) => {
    if (!value) return;
    const body = new Uint8Array(3 + value.length * 2);
    body[0] = 1; // UTF-16 with a byte-order mark
    body[1] = 0xff;
    body[2] = 0xfe;
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      body[3 + i * 2] = c & 0xff;
      body[4 + i * 2] = c >> 8;
    }
    frames.push(frame(id, body));
  };
  text("TIT2", meta.title);
  text("TPE1", meta.artist);
  if (meta.cover) {
    const mime = ascii("image/jpeg");
    const body = new Uint8Array(1 + mime.length + 1 + 1 + 1 + meta.cover.length);
    let o = 0;
    body[o++] = 0; // Latin-1 description
    body.set(mime, o);
    o += mime.length + 1; // + the mime's terminating zero
    body[o++] = 3; // front cover
    body[o++] = 0; // empty description
    body.set(meta.cover, o);
    frames.push(frame("APIC", body));
  }
  const content = concat(frames);
  const header = new Uint8Array(10);
  header.set(ascii("ID3"), 0);
  header[3] = 3; // v2.3.0
  const size = content.length; // syncsafe: 7 bits per byte
  header[6] = (size >> 21) & 0x7f;
  header[7] = (size >> 14) & 0x7f;
  header[8] = (size >> 7) & 0x7f;
  header[9] = size & 0x7f;
  return concat([header, content]);
}

function frame(id: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(10 + body.length);
  out.set(ascii(id), 0);
  new DataView(out.buffer).setUint32(4, body.length); // v2.3 frame sizes are plain big-endian
  out.set(body, 10);
  return out;
}

function ascii(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

export async function buildMp3(
  audio: Blob,
  meta: TrackMeta,
  opts: { onProgress?: (p: number) => void; signal?: AbortSignal } = {},
): Promise<Blob> {
  const [mp3, cover] = await Promise.all([encodeMp3(audio, opts), coverJpeg(meta.coverUrl)]);
  const tag = id3Tag({ title: meta.title, artist: meta.artist, cover });
  return new Blob([tag as BlobPart, mp3 as BlobPart], { type: "audio/mpeg" });
}

/** The mix as 16-bit WAV; a finished Studio mix already is one and passes through untouched. */
export async function buildWav(audio: Blob, sourceUrl?: string): Promise<Blob> {
  if (isWav(audio, sourceUrl)) return new Blob([audio], { type: "audio/wav" });
  return audioBufferToWavBlob(await decode(audio), 16);
}

/** A recorded video laid out to start at once in any player (mp4-faststart.ts); other formats
 * pass through. */
export async function finishVideo(video: Blob): Promise<Blob> {
  return /mp4/i.test(video.type) ? fastStartMp4(video) : video;
}

export function videoExtension(video: Blob, url?: string): string {
  if (/mp4/i.test(video.type) || /\.mp4(?:\?|$)/i.test(url ?? "")) return "mp4";
  if (/webm/i.test(video.type) || /\.webm(?:\?|$)/i.test(url ?? "")) return "webm";
  return "mp4";
}

/** Progress of a real-time render: elapsed time over the song's length, held under 100% until
 * the file is actually done. Returns a stop function. */
export function timedProgress(seconds: number | undefined, onProgress: (p: number) => void) {
  if (!seconds) return () => {};
  const started = performance.now();
  const id = window.setInterval(() => {
    onProgress(Math.min(0.99, (performance.now() - started) / 1000 / seconds));
  }, 250);
  return () => window.clearInterval(id);
}

/** How long a song file plays, from its metadata; undefined when the browser can't tell. */
export function mediaDuration(url: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    const audio = new Audio();
    audio.preload = "metadata";
    const done = (v: number | undefined) => {
      audio.removeAttribute("src");
      resolve(v);
    };
    audio.addEventListener(
      "loadedmetadata",
      () => done(Number.isFinite(audio.duration) ? audio.duration : undefined),
      { once: true },
    );
    audio.addEventListener("error", () => done(undefined), { once: true });
    audio.src = url;
  });
}
