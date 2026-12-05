import path from "node:path";
import { readdir } from "node:fs/promises";
import { isKaraokeLanguage, languageFromScript } from "../lib/karaoke-language";

export const KARAOKE_DIR = path.join(process.cwd(), "public", "karaoke");

// One .mp4 to sync. `file` is the bare filename (what the served name is hashed from, so moving a
// file into a language folder keeps its URL and its row); `source` is where it actually sits.
export type KaraokeSource = { file: string; source: string; language: string };

// public/karaoke/<lang>/*.mp4 is sung in <lang>. Files loose in public/karaoke/ predate the
// folders: their language comes from the name's script (Hebrew letters → "he"), and Latin-script
// names default to English. Other subfolders (files/, _duplicates/) are never read.
export async function collectSources(): Promise<Array<KaraokeSource>> {
  const isMp4 = (name: string) => name.toLowerCase().endsWith(".mp4");
  const sources: Array<KaraokeSource> = [];
  for (const entry of await readdir(KARAOKE_DIR, { withFileTypes: true })) {
    if (entry.isFile() && isMp4(entry.name)) {
      sources.push({
        file: entry.name,
        source: path.join(KARAOKE_DIR, entry.name),
        language: languageFromScript(entry.name) ?? "en",
      });
    } else if (entry.isDirectory() && isKaraokeLanguage(entry.name)) {
      const dir = path.join(KARAOKE_DIR, entry.name);
      for (const inner of await readdir(dir, { withFileTypes: true })) {
        if (!inner.isFile() || !isMp4(inner.name)) continue;
        sources.push({
          file: inner.name,
          source: path.join(dir, inner.name),
          language: entry.name,
        });
      }
    }
  }
  return sources;
}
