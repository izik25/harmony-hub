/**
 * Fragmented MP4 → a plain "fast start" MP4, without re-encoding a single sample.
 *
 * MediaRecorder (camera takes, the published performance video, cover videos) writes fragmented
 * MP4: an empty sample table up front, then the media in a few dozen moof+mdat pieces. Played from
 * a URL, the browser has to walk every one of those fragments — one ranged request each — before
 * it knows the file well enough to start; measured on a 19MB feed video with Blob storage's
 * request latency, 13s to first frame, against 0.8s for the same samples laid out as an ordinary
 * MP4 with its index (moov) at the front. That was the feed taking half a minute to start.
 *
 * This rebuilds the ordinary layout: every fragment's run of samples becomes one chunk of a
 * single mdat, and the sample tables (stts/ctts/stsz/stsc/stco/stss) and durations are written
 * into the moov from the fragments' own run headers. A file that isn't fragmented comes back
 * untouched, and so does anything this doesn't understand — it never makes a file worse.
 */

type Box = { type: string; start: number; size: number; headerSize: number };

function readBoxes(view: DataView, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = view.getUint32(pos);
    const type = String.fromCharCode(
      view.getUint8(pos + 4),
      view.getUint8(pos + 5),
      view.getUint8(pos + 6),
      view.getUint8(pos + 7),
    );
    let headerSize = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(pos + 8));
      headerSize = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < headerSize || pos + size > end) break;
    boxes.push({ type, start: pos, size, headerSize });
    pos += size;
  }
  return boxes;
}

const child = (view: DataView, box: Box, type: string) =>
  readBoxes(view, box.start + box.headerSize, box.start + box.size).find((b) => b.type === type);

type Sample = { size: number; duration: number; flags: number; cto: number };
/** `baseTime`: the run's first decode time (tfdt), in the track's timescale — the real timeline,
 * which the last sample's duration in each fragment only estimates. null without a tfdt. */
type Run = { trackId: number; dataOffset: number; samples: Sample[]; baseTime: number | null };
type TrackDefaults = { duration: number; size: number; flags: number; descIndex: number };

/** Every trun of every moof, in file order, resolved to absolute data offsets. */
function readRuns(view: DataView, top: Box[], trex: Map<number, TrackDefaults>): Run[] | null {
  const runs: Run[] = [];
  for (const moof of top.filter((b) => b.type === "moof")) {
    for (const traf of readBoxes(view, moof.start + 8, moof.start + moof.size)) {
      if (traf.type !== "traf") continue;
      const tfhd = child(view, traf, "tfhd");
      if (!tfhd) return null;
      let p = tfhd.start + 8;
      const tfFlags = view.getUint32(p) & 0xffffff;
      const trackId = view.getUint32(p + 4);
      p += 8;
      const def = trex.get(trackId) ?? { duration: 0, size: 0, flags: 0, descIndex: 1 };
      let base = moof.start; // default-base-is-moof (what MediaRecorder writes) or no base given
      if (tfFlags & 0x1) {
        base = Number(view.getBigUint64(p));
        p += 8;
      }
      if (tfFlags & 0x2) p += 4; // sample description index — one description per track here
      let defDuration = def.duration;
      let defSize = def.size;
      let defFlags = def.flags;
      if (tfFlags & 0x8) {
        defDuration = view.getUint32(p);
        p += 4;
      }
      if (tfFlags & 0x10) {
        defSize = view.getUint32(p);
        p += 4;
      }
      if (tfFlags & 0x20) {
        defFlags = view.getUint32(p);
        p += 4;
      }
      const tfdt = child(view, traf, "tfdt");
      let time: number | null = tfdt
        ? view.getUint8(tfdt.start + 8) === 1
          ? Number(view.getBigUint64(tfdt.start + 12))
          : view.getUint32(tfdt.start + 12)
        : null;
      let next = base;
      for (const trun of readBoxes(view, traf.start + 8, traf.start + traf.size)) {
        if (trun.type !== "trun") continue;
        let q = trun.start + 8;
        const version = view.getUint8(q);
        const flags = view.getUint32(q) & 0xffffff;
        const count = view.getUint32(q + 4);
        q += 8;
        let dataOffset = next;
        if (flags & 0x1) {
          dataOffset = base + view.getInt32(q);
          q += 4;
        }
        let firstFlags: number | null = null;
        if (flags & 0x4) {
          firstFlags = view.getUint32(q);
          q += 4;
        }
        const samples: Sample[] = [];
        let bytes = 0;
        for (let i = 0; i < count; i++) {
          const duration = flags & 0x100 ? view.getUint32(q) : defDuration;
          if (flags & 0x100) q += 4;
          const size = flags & 0x200 ? view.getUint32(q) : defSize;
          if (flags & 0x200) q += 4;
          let sampleFlags = flags & 0x400 ? view.getUint32(q) : defFlags;
          if (flags & 0x400) q += 4;
          if (i === 0 && firstFlags != null) sampleFlags = firstFlags;
          let cto = 0;
          if (flags & 0x800) {
            cto = version === 0 ? view.getUint32(q) : view.getInt32(q);
            q += 4;
          }
          samples.push({ size, duration, flags: sampleFlags, cto });
          bytes += size;
        }
        if (dataOffset + bytes > view.byteLength) return null;
        runs.push({ trackId, dataOffset, samples, baseTime: time });
        if (time != null) time += samples.reduce((n, s) => n + s.duration, 0);
        next = dataOffset + bytes;
      }
    }
  }
  return runs;
}

// ---- writing ----

const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));

function box(type: string, ...parts: (Uint8Array | number[])[]): Uint8Array {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  out.set([...u32(size), ...ascii(type)], 0);
  let pos = 8;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

const fullBox = (type: string, version: number, flags: number, body: number[]) =>
  box(type, [version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], body);

/** Rewrites a container box: children of the given types are replaced (null drops them), the
 * rest are copied as they are. */
function rebuild(
  bytes: Uint8Array,
  view: DataView,
  container: Box,
  replace: (b: Box) => Uint8Array | null | undefined,
): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const b of readBoxes(
    view,
    container.start + container.headerSize,
    container.start + container.size,
  )) {
    const r = replace(b);
    if (r === null) continue;
    parts.push(r ?? bytes.subarray(b.start, b.start + b.size));
  }
  return box(container.type, ...parts);
}

/** A copy of a mvhd/tkhd/mdhd box with its duration field set. */
function withDuration(bytes: Uint8Array, b: Box, duration: number): Uint8Array {
  const copy = bytes.slice(b.start, b.start + b.size);
  const v = new DataView(copy.buffer);
  const version = copy[8];
  // version 1: created(8) modified(8) [tkhd: trackId(4) reserved(4) | others: timescale(4)] duration(8)
  // version 0: created(4) modified(4) [tkhd: trackId(4) reserved(4) | others: timescale(4)] duration(4)
  const isTkhd = b.type === "tkhd";
  if (version === 1) v.setBigUint64(12 + 16 + (isTkhd ? 8 : 4), BigInt(Math.round(duration)));
  else v.setUint32(12 + 8 + (isTkhd ? 8 : 4), Math.min(0xffffffff, Math.round(duration)));
  return copy;
}

function timescaleOf(view: DataView, b: Box): number {
  // mvhd/mdhd: version(1) flags(3) created modified timescale
  return view.getUint32(b.start + 8 + 4 + (view.getUint8(b.start + 8) === 1 ? 16 : 8));
}

function sampleTables(runs: Run[], chunkOffsets: number[]): Uint8Array[] {
  const samples = runs.flatMap((r) => r.samples);
  const stts: number[] = [];
  let entries = 0;
  for (let i = 0; i < samples.length;) {
    let j = i;
    while (j < samples.length && samples[j].duration === samples[i].duration) j++;
    stts.push(...u32(j - i), ...u32(samples[i].duration));
    entries++;
    i = j;
  }
  const out = [fullBox("stts", 0, 0, [...u32(entries), ...stts])];

  if (samples.some((s) => s.cto !== 0)) {
    const ctts: number[] = [];
    let n = 0;
    const negative = samples.some((s) => s.cto < 0);
    for (let i = 0; i < samples.length;) {
      let j = i;
      while (j < samples.length && samples[j].cto === samples[i].cto) j++;
      ctts.push(...u32(j - i), ...u32(samples[i].cto >>> 0));
      n++;
      i = j;
    }
    out.push(fullBox("ctts", negative ? 1 : 0, 0, [...u32(n), ...ctts]));
  }

  // Sync samples: those without sample_is_non_sync_sample. All of them (audio) → no stss at all.
  const sync = samples.flatMap((s, i) => ((s.flags & 0x10000) === 0 ? [i + 1] : []));
  if (sync.length < samples.length) {
    out.push(fullBox("stss", 0, 0, [...u32(sync.length), ...sync.flatMap(u32)]));
  }

  const stsc: number[] = [];
  let stscEntries = 0;
  runs.forEach((r, i) => {
    if (i > 0 && runs[i - 1].samples.length === r.samples.length) return;
    stsc.push(...u32(i + 1), ...u32(r.samples.length), ...u32(1));
    stscEntries++;
  });
  out.push(fullBox("stsc", 0, 0, [...u32(stscEntries), ...stsc]));
  out.push(
    fullBox("stsz", 0, 0, [
      ...u32(0),
      ...u32(samples.length),
      ...samples.flatMap((s) => u32(s.size)),
    ]),
  );
  out.push(fullBox("stco", 0, 0, [...u32(chunkOffsets.length), ...chunkOffsets.flatMap(u32)]));
  return out;
}

/** The fast-start layout of `input`, or null when it isn't a fragmented MP4 this can rebuild. */
export function defragmentMp4(input: ArrayBuffer): Uint8Array | null {
  const bytes = new Uint8Array(input);
  const view = new DataView(input);
  const top = readBoxes(view, 0, bytes.length);
  const ftyp = top.find((b) => b.type === "ftyp");
  const moov = top.find((b) => b.type === "moov");
  if (!ftyp || !moov || !top.some((b) => b.type === "moof")) return null;

  const trex = new Map<number, TrackDefaults>();
  const mvex = child(view, moov, "mvex");
  if (mvex) {
    for (const b of readBoxes(view, mvex.start + 8, mvex.start + mvex.size)) {
      if (b.type !== "trex") continue;
      const p = b.start + 12;
      trex.set(view.getUint32(p), {
        descIndex: view.getUint32(p + 4),
        duration: view.getUint32(p + 8),
        size: view.getUint32(p + 12),
        flags: view.getUint32(p + 16),
      });
    }
  }
  const runs = readRuns(view, top, trex);
  if (!runs || runs.length === 0) return null;
  // MediaRecorder writes each fragment's last sample with a placeholder duration; the next
  // fragment's decode time says how long it really lasted. Without this the rebuilt timeline
  // drifts a few ms per fragment and ends up with duplicate timestamps.
  const byTrack = new Map<number, Run[]>();
  for (const r of runs) byTrack.set(r.trackId, [...(byTrack.get(r.trackId) ?? []), r]);
  for (const trackRuns of byTrack.values()) {
    for (let k = 0; k + 1 < trackRuns.length; k++) {
      const run = trackRuns[k];
      const nextTime = trackRuns[k + 1].baseTime;
      if (run.baseTime == null || nextTime == null || run.samples.length === 0) continue;
      const last = run.samples[run.samples.length - 1];
      const before = run.samples.reduce((n, s) => n + s.duration, 0) - last.duration;
      last.duration = Math.max(1, nextTime - (run.baseTime + before));
    }
  }

  const traks = readBoxes(view, moov.start + 8, moov.start + moov.size).filter(
    (b) => b.type === "trak",
  );
  const trackIdOf = (trak: Box) => {
    const tkhd = child(view, trak, "tkhd")!;
    return view.getUint32(tkhd.start + 8 + 4 + (view.getUint8(tkhd.start + 8) === 1 ? 16 : 8));
  };
  const mvhd = child(view, moov, "mvhd");
  if (!mvhd) return null;
  const movieScale = timescaleOf(view, mvhd);
  if (traks.some((t) => !child(view, t, "tkhd") || !child(view, t, "mdia"))) return null;

  // Output order: runs exactly as they sat in the file, so sample data is one straight copy.
  const mediaBytes = runs.reduce((n, r) => n + r.samples.reduce((m, s) => m + s.size, 0), 0);

  const buildMoov = (mdatDataStart: number) => {
    const offsets = new Map<number, number[]>();
    let pos = mdatDataStart;
    for (const r of runs) {
      if (!offsets.has(r.trackId)) offsets.set(r.trackId, []);
      offsets.get(r.trackId)!.push(pos);
      pos += r.samples.reduce((m, s) => m + s.size, 0);
    }
    let movieDuration = 0;
    const newTraks = new Map<number, Uint8Array>();
    for (const trak of traks) {
      const id = trackIdOf(trak);
      const trackRuns = runs.filter((r) => r.trackId === id);
      const mdia = child(view, trak, "mdia")!;
      const mdhd = child(view, mdia, "mdhd")!;
      const mediaScale = timescaleOf(view, mdhd);
      const mediaDuration = trackRuns.reduce(
        (n, r) => n + r.samples.reduce((m, s) => m + s.duration, 0),
        0,
      );
      const trackDuration = (mediaDuration / mediaScale) * movieScale;
      movieDuration = Math.max(movieDuration, trackDuration);
      const tables = sampleTables(trackRuns, offsets.get(id) ?? []);
      newTraks.set(
        id,
        rebuild(bytes, view, trak, (b) => {
          if (b.type === "tkhd") return withDuration(bytes, b, trackDuration);
          if (b.type !== "mdia") return undefined;
          return rebuild(bytes, view, b, (m) => {
            if (m.type === "mdhd") return withDuration(bytes, m, mediaDuration);
            if (m.type !== "minf") return undefined;
            return rebuild(bytes, view, m, (s) => {
              if (s.type !== "stbl") return undefined;
              const stsd = child(view, s, "stsd");
              if (!stsd) return undefined;
              return box("stbl", bytes.subarray(stsd.start, stsd.start + stsd.size), ...tables);
            });
          });
        }),
      );
    }
    return rebuild(bytes, view, moov, (b) => {
      if (b.type === "mvex") return null;
      if (b.type === "mvhd") return withDuration(bytes, b, movieDuration);
      if (b.type === "trak") return newTraks.get(trackIdOf(b));
      return undefined;
    });
  };

  const ftypBytes = bytes.subarray(ftyp.start, ftyp.start + ftyp.size);
  const bigMdat = mediaBytes + 8 > 0xffffffff;
  const mdatHeader = bigMdat ? 16 : 8;
  // stco holds 32-bit offsets — fine for anything recorded on a phone; bail rather than truncate.
  const probe = buildMoov(0);
  const dataStart = ftypBytes.length + probe.length + mdatHeader;
  if (dataStart + mediaBytes > 0xffffffff) return null;
  const moovBytes = buildMoov(dataStart);

  const out = new Uint8Array(dataStart + mediaBytes);
  out.set(ftypBytes, 0);
  out.set(moovBytes, ftypBytes.length);
  const mdatAt = ftypBytes.length + moovBytes.length;
  const mv = new DataView(out.buffer);
  if (bigMdat) {
    mv.setUint32(mdatAt, 1);
    out.set(ascii("mdat"), mdatAt + 4);
    mv.setBigUint64(mdatAt + 8, BigInt(mediaBytes + 16));
  } else {
    mv.setUint32(mdatAt, mediaBytes + 8);
    out.set(ascii("mdat"), mdatAt + 4);
  }
  let pos = dataStart;
  for (const r of runs) {
    const len = r.samples.reduce((m, s) => m + s.size, 0);
    out.set(bytes.subarray(r.dataOffset, r.dataOffset + len), pos);
    pos += len;
  }
  return out;
}

/** An MP4 blob in fast-start layout (see defragmentMp4); anything else, or anything that fails,
 * comes back as the same blob. */
export async function fastStartMp4(blob: Blob): Promise<Blob> {
  if (!/mp4|quicktime/i.test(blob.type)) return blob;
  try {
    const out = defragmentMp4(await blob.arrayBuffer());
    return out ? new Blob([out as Uint8Array<ArrayBuffer>], { type: blob.type }) : blob;
  } catch {
    return blob;
  }
}
