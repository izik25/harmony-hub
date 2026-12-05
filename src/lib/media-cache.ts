/**
 * Media the app already has, kept for the next screen instead of downloaded twice: the take just
 * recorded (record → Studio), and the backing track, which starts downloading the moment a take
 * is finished so Studio doesn't wait for a whole video after it opens. In memory for this page
 * load only, a few files at most.
 */

const MAX_ENTRIES = 4;
/** A download that gets nowhere for this long is given up on (and can be tried again). */
const STALL_MS = 30_000;

const entries = new Map<string, Promise<Blob>>();

function keep(url: string, value: Promise<Blob>) {
  entries.delete(url);
  entries.set(url, value);
  while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value!);
}

/** Bytes the caller already holds for `url` (e.g. the take it just uploaded there). */
export function rememberMedia(url: string, blob: Blob) {
  keep(url, Promise.resolve(blob));
}

async function download(url: string): Promise<Blob> {
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), STALL_MS);
  const nudge = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), STALL_MS);
  };
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok || !res.body) throw new Error(`fetch ${res.status}`);
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      nudge();
    }
    return new Blob(parts as BlobPart[], { type: res.headers.get("content-type") ?? "" });
  } finally {
    clearTimeout(timer);
  }
}

/** `url`'s bytes — from memory when already held or on the way, otherwise downloaded (and kept).
 * Only a download that stalls fails; a failed one isn't kept, so the next call tries again. */
export function fetchMedia(url: string): Promise<Blob> {
  const held = entries.get(url);
  if (held) {
    keep(url, held);
    return held;
  }
  const pending = download(url);
  keep(url, pending);
  pending.catch(() => {
    if (entries.get(url) === pending) entries.delete(url);
  });
  return pending;
}

/** Starts fetchMedia in the background; the result waits in memory for whoever asks next. */
export function prefetchMedia(url: string) {
  fetchMedia(url).catch(() => {});
}
