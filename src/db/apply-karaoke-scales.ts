import "dotenv/config";
import { eq } from "drizzle-orm";
import { db } from "./client";
import { karaokeTracks } from "./schema";
import { scaleFor } from "./karaoke-scales";

// Writes karaoke-scales.ts onto existing karaoke_tracks rows and nothing else — like
// db:karaoke-intro-skips it never uploads, inserts or deletes, so it's safe to point at prod.
// Rows are matched on "Artist - Title", the same filename sync-karaoke parsed them from.
async function main() {
  const rows = await db
    .select({
      id: karaokeTracks.id,
      title: karaokeTracks.title,
      artist: karaokeTracks.artist,
      musicScale: karaokeTracks.musicScale,
    })
    .from(karaokeTracks);

  let changed = 0;
  const missing: string[] = [];
  for (const row of rows) {
    const name = row.artist ? `${row.artist} - ${row.title}` : row.title;
    const scale = scaleFor(name);
    if (!scale) {
      missing.push(name);
      continue;
    }
    if (JSON.stringify(scale) === JSON.stringify(row.musicScale)) continue;
    await db.update(karaokeTracks).set({ musicScale: scale }).where(eq(karaokeTracks.id, row.id));
    changed++;
    console.log(`~ ${name}`);
  }
  for (const name of missing) console.log(`? ${name}: not in karaoke-scales.ts`);
  console.log(`\nDone. ${changed} of ${rows.length} tracks updated.`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
