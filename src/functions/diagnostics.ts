import { createServerFn } from "@tanstack/react-start";

/**
 * What the Android app's audio engine got from the phone (stream modes, buffer sizes, the measured
 * mic-to-ears delay; see native-audio.ts reportAudioDiagnostics), written to the server log so a
 * monitor delay can be diagnosed from real numbers: `vercel logs --since 1h --query audio-diag`.
 * Nothing about the person is sent or stored, only the device model and audio figures.
 */
export const reportAudioDiagnostics = createServerFn({ method: "POST" })
  .validator((input: unknown) => {
    const text = JSON.stringify(input ?? null);
    return { text: text.length > 4000 ? text.slice(0, 4000) : text };
  })
  .handler(async ({ data }) => {
    console.info(`[audio-diag] ${data.text}`);
    return { ok: true };
  });
