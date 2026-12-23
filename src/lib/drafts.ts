// How long an unpublished take waits in Drafts. Counted from when it was recorded; once it runs
// out the draft and its recordings are deleted (functions/posts.ts purgeExpiredDrafts).
export const DRAFT_TTL_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export function draftExpiresAt(createdAt: Date | string): Date {
  return new Date(new Date(createdAt).getTime() + DRAFT_TTL_DAYS * DAY_MS);
}

/** Whole days left before the draft is deleted — 1 on its last day, 0 once it has expired. */
export function draftDaysLeft(createdAt: Date | string, now = Date.now()): number {
  const left = draftExpiresAt(createdAt).getTime() - now;
  return left <= 0 ? 0 : Math.ceil(left / DAY_MS);
}

/** The oldest creation time a draft can have and still be kept. */
export function draftCutoff(now = Date.now()): Date {
  return new Date(now - DRAFT_TTL_DAYS * DAY_MS);
}
