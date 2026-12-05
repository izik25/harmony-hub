import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { measureSongScale, type SongScale } from "../lib/song-scale";

const run = promisify(execFile);
const SAMPLE_RATE = 22050;

/** A karaoke file's notes and tuning (song-scale.ts), read from its audio via ffmpeg (mono,
 * 22.05kHz — notes live well under that). null when ffmpeg can't read it or there's too little
 * tonal music to tell. */
export async function measureFileScale(file: string): Promise<SongScale | null> {
  let pcm: Buffer;
  try {
    ({ stdout: pcm } = await run(
      "ffmpeg",
      ["-v", "error", "-i", file, "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "f32le", "-"],
      { encoding: "buffer", maxBuffer: 1 << 30 },
    ));
  } catch {
    return null;
  }
  const samples = new Float32Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 4));
  const measured = measureSongScale(samples, SAMPLE_RATE);
  if (!measured) return null;
  const { presence: _presence, ...scale } = measured;
  return scale;
}
