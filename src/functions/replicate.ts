/**
 * The Replicate API, shared by the GPU jobs that run there: AI vocal cleanup (vocal-cleanup.ts)
 * and vocal removal (vocal-remover.ts). Plain helpers, server-only — node modules are imported
 * dynamically so nothing here lands in the client bundle.
 */

const REPLICATE_API = "https://api.replicate.com/v1";

export type Prediction<Output = string | string[] | null> = {
  id: string;
  status: "starting" | "processing" | "succeeded" | "failed" | "canceled";
  output?: Output;
  error?: string | null;
  /** predict_time: GPU seconds Replicate itself measured for the run. */
  metrics?: { predict_time?: number } | null;
};

/** The error codes a job reports (translated client-side via serverError.*). */
export type ReplicateErrors = { notConfigured: string; noCredits: string; failed: string };

export function replicateToken(errors: ReplicateErrors): string {
  // Trimmed: values piped into `vercel env add` from a shell can pick up a trailing newline, which
  // would otherwise silently corrupt the Authorization header.
  const token = process.env.REPLICATE_API_TOKEN?.trim();
  if (!token) throw new Error(errors.notConfigured);
  return token;
}

export async function replicateFetch(
  token: string,
  path: string,
  errors: ReplicateErrors,
  init: RequestInit = {},
) {
  const res = await fetch(`${REPLICATE_API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...init.headers },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("Replicate request failed", path, res.status, body);
    if (res.status === 402 || body.includes("billing")) throw new Error(errors.noCredits);
    throw new Error(errors.failed);
  }
  return res.json();
}

/**
 * Replicate fetches inputs by URL, which works as-is for Vercel Blob (public https). Local dev
 * stores uploads under /public/uploads with a relative URL Replicate can't reach, so those get
 * pushed through Replicate's own file upload first.
 */
export async function publicInputUrl(
  token: string,
  url: string,
  errors: ReplicateErrors,
): Promise<string> {
  if (/^https:\/\//i.test(url)) return url;
  const [{ readFile }, path] = await Promise.all([import("node:fs/promises"), import("node:path")]);
  const local = path.join(
    process.cwd(),
    "public",
    decodeURIComponent(new URL(url, "http://x").pathname),
  );
  const form = new FormData();
  form.append("content", new Blob([await readFile(local)]), path.basename(local));
  const file = (await replicateFetch(token, "/files", errors, {
    method: "POST",
    body: form,
  })) as { urls: { get: string } };
  return file.urls.get;
}

/** A prediction's output file — an https link, or a data: URL some models return small files as
 * (fetch reads both). Copied right away: Replicate deletes prediction files after an hour. */
export async function downloadOutput(url: string, errors: ReplicateErrors): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(errors.failed);
  return Buffer.from(await res.arrayBuffer());
}
