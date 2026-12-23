// Seconds to skip at the head of each karaoke video — the channel's own branding/ad (the
// "קריוקי פסנתר" ~12s pitch, the Piano Nati ~4s sting, Sing King's logo + silence…) before the
// song's music starts. Keyed by the .mp4 filename without extension, exactly as it sits in
// public/karaoke/<lang>/.
//
// Measured 2026-12-01: each file's first 48s as one frame per second, plus loudness every 50ms;
// files from the same channel share a byte-identical intro jingle, so cross-correlating against
// one reference copy shows where the jingle ends, and the skip is the first second of music after
// it, rounded down so no music is ever lost. Files whose music starts right at 0:00 (Karafun,
// שרים קריוקי — their logo sits on top of the song itself) aren't listed and skip nothing.
//
// Applied by `npm run db:karaoke-intro-skips` (rows only — safe against prod) and by
// db:sync-karaoke for newly added files. Drop entries once clean playbacks replace these.
export const KARAOKE_INTRO_SKIPS: Record<string, number> = {
  // Sing King: logo sting, then ~6s of silence
  "Billie Eilish - lovely": 10,
  // קריוקי פסנתר (kpsanter): "don't support piracy" + subscribe animation
  "אופק אדנק - נתתי לך בית": 12,
  "איתי לוי - בשעות הבודדות": 12,
  "איתי לוי - שקרים יפים": 12,
  "איתי לוי - קריוקי פסנתר 06": 13,
  "נדב חנציס - אהבה ראשונה": 11,
  "עדן חסון - שקיעות אדומות": 9,
  "פאר טסי - המדומיין": 5,
  "פאר טסי - מה יהיה מחר": 12,
  "רואי אדם - אבי הטחול": 14,
  "ששון שאולוב - נווה הדרים": 13,
  "ששון שאולוב - סתם": 12,
  // Piano Nati title sting
  "אייל גולן - מתגעגע": 4,
  "איתי לוי - קריוקי פסנתר בנים 08": 4,
  "נינט טייב - היא יודעת": 4,
  // בר קריוקי logo
  "בר צברי - ילדה מטורפת": 4,
  // בר קריוקי logo, then the title card over ~5s of silence
  "מור - מטריקס": 9,
  // שרים קריוקי logo + credits over a near-silent bed
  "נסרין קדרי - לומדת ללכת": 6,
  // leading silence only
  "סטטיק ובן אל תבורי - כביש החוף": 3,
  "עדן בן זקן - רולקס וקסקט": 1,
  "עומר אדם - מלכת הדור": 1,
  "עופר לוי - מאוהב בגשם": 1,
  "קובי פרץ - אני זקוק לך": 1,
};

export function introSkipFor(filename: string): number {
  return KARAOKE_INTRO_SKIPS[filename.replace(/\.mp4$/i, "")] ?? 0;
}
