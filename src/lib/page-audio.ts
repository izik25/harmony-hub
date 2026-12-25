/**
 * Everything the page itself plays, so the Android app can hush it before its native engine asks
 * for the headphones' direct path.
 *
 * A USB headset takes one stream at a time: while anything plays into it through Android's mixer,
 * or for a few seconds after, the engine's direct (exclusive) output is refused, and the singer
 * hears themselves ~40ms late instead of ~10ms (2026-12-25: 10ms at 11:51, 41ms at 12:09 after a
 * 10s wait). The page's own Web Audio contexts are the usual suspects: Tone's global context (the
 * Studio, a key change) keeps playing silence long after its last sound, and Chrome only lets go
 * of the output once it has been quiet for a while.
 *
 * PAGE_AUDIO_SCRIPT runs inline in <head> (see __root.tsx), before any module, and only inside the
 * app's WebView: it notes every AudioContext that touches its output or connects a node.
 */

export const PAGE_AUDIO_SCRIPT = `(function(){try{
if(!/; wv\\)/.test(navigator.userAgent))return;
var B=window.BaseAudioContext,A=window.AudioContext;
if(!B||!A||!window.WeakRef||window.__pageAudio)return;
var list=[],seen=new WeakSet();window.__pageAudio=list;
function note(c){if(c instanceof A&&!seen.has(c)){seen.add(c);list.push(new WeakRef(c));}}
var d=Object.getOwnPropertyDescriptor(B.prototype,"destination");
if(d&&d.get){var g=d.get;Object.defineProperty(B.prototype,"destination",{configurable:true,enumerable:d.enumerable,get:function(){note(this);return g.call(this);}});}
var C=AudioNode.prototype.connect;AudioNode.prototype.connect=function(){note(this.context);return C.apply(this,arguments);};
var R=A.prototype.resume;A.prototype.resume=function(){note(this);return R.apply(this,arguments);};
}catch(e){}})();`;

type Tracked = AudioContext & { __keepRunning?: boolean };

function contexts(): Tracked[] {
  const list = (window as unknown as { __pageAudio?: WeakRef<Tracked>[] }).__pageAudio;
  if (!list) return [];
  const live: Tracked[] = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const ctx = list[i].deref();
    if (!ctx || ctx.state === "closed") list.splice(i, 1);
    else live.push(ctx);
  }
  return live;
}

/** What the page plays right now, for the audio diagnostics. */
export function pageAudioReport() {
  if (typeof document === "undefined") return {};
  const media = [...document.querySelectorAll<HTMLMediaElement>("video, audio")]
    .filter((m) => !m.srcObject)
    .map((m) => ({
      tag: m.tagName.toLowerCase(),
      playing: !m.paused,
      muted: m.muted,
      src: (m.currentSrc || m.src || "").split("/").pop()?.slice(0, 40) ?? "",
    }));
  return {
    pageContexts: contexts().map((c) => `${c.state}${c.__keepRunning ? "*" : ""}@${c.sampleRate}`),
    pageMedia: media,
  };
}

/**
 * Suspends every running context of the page's and pauses every element playing with sound (the
 * camera preview, a live stream, is left alone). Whoever needs one again resumes it as it always
 * does (Tone.start(), the record press's resumeAudio(), play()). Contexts marked __keepRunning (a
 * video being rendered) are left alone too.
 */
export async function hushPageAudio() {
  if (typeof document === "undefined") return { contexts: 0, media: 0 };
  let hushed = 0;
  await Promise.all(
    contexts()
      .filter((c) => c.state === "running" && !c.__keepRunning)
      .map((c) => {
        hushed++;
        return c.suspend().catch(() => {});
      }),
  );
  let paused = 0;
  document.querySelectorAll<HTMLMediaElement>("video, audio").forEach((m) => {
    if (!m.srcObject && !m.paused && !m.muted) {
      m.pause();
      paused++;
    }
  });
  return { contexts: hushed, media: paused };
}
