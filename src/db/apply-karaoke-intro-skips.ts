import "dotenv/config";
import { db } from "./client";
import { karaokeTracks } from "./schema";
import { eq } from "drizzle-orm";
import { introSkipFor } from "./karaoke-intro-skips";

// Writes karaoke-intro-skips.ts onto existing karaoke_tracks rows and nothing else — unlike
// db:sync-karaoke it never uploads, inserts or deletes, so it's safe to point at prod.
// Rows are matched on "Artist - Title", the same filename sync-karaoke parsed them from.
async function main() {
  const rows = await db
    .select({
      id: karaokeTracks.id,
      title: karaokeTracks.title,
      artist: karaokeTracks.artist,
      introSkipSeconds: karaokeTracks.introSkipSeconds,
    })
    .from(karaokeTracks);

  let changed = 0;
  for (const row of rows) {
    const name = row.artist ? `${row.artist} - ${row.title}` : row.title;
    const skip = introSkipFor(name);
    if (skip === row.introSkipSeconds) continue;
    await db
      .update(karaokeTracks)
      .set({ introSkipSeconds: skip })
      .where(eq(karaokeTracks.id, row.id));
    changed++;
    console.log(`~ ${name}: ${row.introSkipSeconds}s → ${skip}s`);
  }
  console.log(`\nDone. ${changed} of ${rows.length} tracks updated.`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
