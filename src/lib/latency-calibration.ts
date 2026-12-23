import { findHeadphones } from "./audio-output";

/**
 * Learns, per phone and per way of listening, how far the record page's latency measurement
 * (record.tsx's measureRecordLatency) is from the truth, and corrects later takes by it.
 *
 * The measurement reads the backing video's playhead, which a browser is meant to keep on the
 * audible position. On the owner's Samsung it doesn't: over a month of takes with headphone bleed
 * in them, the bleed (the backing as it actually reached the mic) ran 150-230ms later than the
 * measurement on wired headphones and 400-670ms later over Bluetooth (2026-12-23). Studio aligns a
 * take by its bleed when it finds some (bleed-align.ts), so those were right; a take with no bleed
 * fell back on the measurement and played with the voice that much behind the beat.
 *
 * So whenever Studio finds bleed in a take recorded on this phone, the gap between the two is
 * kept for that route, and the record page adds the median of the last few to what it measures
 * (until there are some, a prior measured on Android — see ANDROID_PRIOR).
 * Stored in localStorage: it belongs to this phone, its browser and its headphones.
 */

export type ListenRoute = "bluetooth" | "wired" | "speaker";

const TAKES_KEY = "hh:takeLatency";
const correctionKey = (route: ListenRoute) => `hh:latencyCorrection:${route}`;
/** Corrections kept per route; the median of these is applied. */
const KEEP = 5;
/** Takes remembered for Studio to match its bleed against. */
const KEEP_TAKES = 40;
/** A gap past this is a misread (a wrong bleed peak), not latency. Seconds. */
const MAX_CORRECTION = 1.2;

type TakeEntry = { url: string; route: ListenRoute; measured: number };

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked: the take just isn't calibrated by it.
  }
}

/** How the singer is listening right now, from the device names (readable once the mic is open). */
export async function currentRoute(): Promise<ListenRoute> {
  const headphone = await findHeadphones();
  if (!headphone) return "speaker";
  return /bluetooth/i.test(headphone.label) ? "bluetooth" : "wired";
}

/**
 * What an Android phone's measurement misses before it has learned its own, seconds: on the
 * owner's Samsung the bleed-verified wired takes missed by 224, 226 and 227ms, Bluetooth ones by
 * 520-670ms (2026-12-23). Learning alone wasn't enough: with wired headphones that don't leak,
 * Studio never finds bleed to learn from, and every take stayed that far behind the beat. A
 * speaker plays out through the same media path as wired. Elsewhere (iPhone, desktop) nothing was
 * measured, so nothing is assumed.
 */
const ANDROID_PRIOR: Record<ListenRoute, number> = { wired: 0.225, speaker: 0.225, bluetooth: 0.6 };

function priorCorrection(route: ListenRoute): number {
  const android = typeof navigator !== "undefined" && /android/i.test(navigator.userAgent);
  return android ? ANDROID_PRIOR[route] : 0;
}

/** The correction for `route`, seconds: the median of what Studio learned from bleed on this
 * phone, or until it has, the Android prior above. */
export function latencyCorrection(route: ListenRoute): number {
  const list = read<number[]>(correctionKey(route), []);
  if (list.length === 0) return priorCorrection(route);
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

/** Called once a take is uploaded: what the record page measured for it (before any correction),
 * and how the singer was listening. */
export function rememberTake(url: string, route: ListenRoute, measuredSeconds: number) {
  const takes = read<TakeEntry[]>(TAKES_KEY, []).filter((t) => t.url !== url);
  takes.push({ url, route, measured: measuredSeconds });
  write(TAKES_KEY, takes.slice(-KEEP_TAKES));
}

/** Called by Studio when it found the take's bleed: `bleedSeconds` is how late the backing really
 * reached the mic. Takes recorded on another phone aren't in this phone's list and teach nothing. */
export function learnFromBleed(url: string, bleedSeconds: number) {
  const takes = read<TakeEntry[]>(TAKES_KEY, []);
  const take = takes.find((t) => t.url === url);
  if (!take) return;
  // Once per take: Studio re-derives the stems every time it opens one.
  write(
    TAKES_KEY,
    takes.filter((t) => t !== take),
  );
  const gap = bleedSeconds - take.measured;
  if (!Number.isFinite(gap) || Math.abs(gap) > MAX_CORRECTION) return;
  const list = read<number[]>(correctionKey(take.route), []);
  list.push(gap);
  write(correctionKey(take.route), list.slice(-KEEP));
}
