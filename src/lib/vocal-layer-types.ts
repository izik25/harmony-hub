/**
 * Vocal layers: extra vocal recordings stacked over a draft's lead take in Studio — a double of the
 * same line, a harmony, or ad-libs. Each is its own raw recording, stored as-is and placed on the
 * take's timeline; Studio cleans, tunes and mixes it every time it loads (vocal-layers.ts), the
 * same way the lead take is re-derived from its raw recording instead of baked once.
 *
 * Kept free of any browser or server dependency: the DB schema and the server functions import it
 * too.
 */

export type LayerKind = "double" | "harmony" | "adlib";

export const LAYER_KINDS: readonly LayerKind[] = ["double", "harmony", "adlib"];

export type VocalLayer = {
  id: string;
  /** The raw recording (mono WAV), as captured. */
  url: string;
  kind: LayerKind;
  /** Where the recording's first sample lands on the take's timeline, in seconds — the playback
   * and mic latency are already taken out, and for a double or harmony so is whatever timing
   * offset was left against the lead (see alignToLead). Negative when the recording started a
   * little before the take did. */
  startSeconds: number;
  /** Level relative to the lead vocal, %: 100 is as loud as the lead. */
  volume: number;
  /** −100 (left) … 100 (right). */
  pan: number;
  muted: boolean;
};

export const MAX_LAYERS = 8;
export const LAYER_VOLUME_MAX = 120;

/** Where a fresh layer of each kind starts: background parts sit under the lead and off to the
 * sides, where a mix engineer would put them, and alternate sides as more of the same kind go on
 * so a pair of doubles or harmonies spreads into a stereo pair by itself. */
export function defaultLayerMix(
  kind: LayerKind,
  existing: readonly VocalLayer[],
): Pick<VocalLayer, "volume" | "pan"> {
  const sameKind = existing.filter((l) => l.kind === kind).length;
  const side = sameKind % 2 === 0 ? -1 : 1;
  switch (kind) {
    case "double":
      return { volume: 55, pan: side * 70 };
    case "harmony":
      return { volume: 50, pan: side * 40 };
    case "adlib":
      return { volume: 65, pan: sameKind === 0 ? 0 : side * 25 };
  }
}

const clampNum = (v: unknown, lo: number, hi: number, fallback: number) => {
  const n = typeof v === "number" && Number.isFinite(v) ? v : fallback;
  return Math.min(hi, Math.max(lo, n));
};

/** Validates layers coming from the client before they're stored: shape, ranges, count, and
 * that each url is one of ours (a Blob storage URL, or the local-dev uploads folder). Throws
 * "invalidLayers" on anything that doesn't fit. */
export function sanitizeLayers(input: unknown): VocalLayer[] {
  if (!Array.isArray(input) || input.length > MAX_LAYERS) throw new Error("invalidLayers");
  const ids = new Set<string>();
  return input.map((raw) => {
    if (!raw || typeof raw !== "object") throw new Error("invalidLayers");
    const l = raw as Record<string, unknown>;
    const id = typeof l.id === "string" ? l.id : "";
    const url = typeof l.url === "string" ? l.url : "";
    const kind = l.kind as LayerKind;
    if (!/^[\w-]{8,64}$/.test(id) || ids.has(id)) throw new Error("invalidLayers");
    ids.add(id);
    if (!/^(https:\/\/[\w.-]+\.blob\.vercel-storage\.com\/|\/uploads\/)[\w./-]+$/.test(url)) {
      throw new Error("invalidLayers");
    }
    if (!LAYER_KINDS.includes(kind)) throw new Error("invalidLayers");
    return {
      id,
      url,
      kind,
      startSeconds: clampNum(l.startSeconds, -5, 3600, 0),
      volume: Math.round(clampNum(l.volume, 0, LAYER_VOLUME_MAX, 60)),
      pan: Math.round(clampNum(l.pan, -100, 100, 0)),
      muted: l.muted === true,
    };
  });
}
