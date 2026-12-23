import { generateImpulseResponse } from "./impulse-response";
import type { ScaleMap } from "./pitch-correct";

/**
 * The live monitor's voice effects: what the singer hears in their headphones while they record —
 * real-time pitch correction toward the song's notes, a studio EQ lift and a plate — the way a
 * vocal app lets you sing *into* the sound instead of hearing a dry phone mic. Only the monitor
 * gets this; the take itself is always recorded clean (the mic the recorder uses is a separate
 * capture), and Studio processes it offline afterwards.
 *
 * Latency is the whole game here, so the pitch correction is built for it: an AudioWorklet that
 * detects the voice's pitch (YIN on a 12kHz copy, every 8ms) and shifts it with a delay-line
 * shifter whose read head runs a little faster or slower than the write head and, when it drifts
 * too far, jumps by exactly one pitch period under a short crossfade — a splice a periodic voice
 * can't hear. That costs a couple of milliseconds plus up to a pitch period (1-9ms for most
 * voices), where a window-based shifter would cost 30-60ms.
 *
 * Only Hard Tune runs it. On wired headphones the owner still heard themselves late while singing
 * (2026-12-23), and Studio — the default — added those 1-9ms the moment the song started (its
 * tuning waits for the music). Natural and Studio are now EQ and plate only, both plain IIR filters
 * on the direct voice, so they're as fast as Dry; the take is tuned in Studio afterwards anyway.
 * Hard Tune keeps it: the robot sound is something the singer has to hear to perform.
 */

export type LiveFxId = "off" | "natural" | "studio" | "hard";
export const LIVE_FX_IDS: readonly LiveFxId[] = ["off", "natural", "studio", "hard"];

type FxParams = {
  /** Share of the distance to the target note that's corrected, 0-1. */
  tune: number;
  /** How fast a note is pulled onto its target, seconds — slow keeps vibrato and slides, ~0 is
   * the stepped "hard tune" sound. */
  retune: number;
  /** Plate return level, and its decay. */
  reverb: number;
  rt60: number;
  presenceDb: number;
  airDb: number;
};

export const LIVE_FX: Record<LiveFxId, FxParams> = {
  off: { tune: 0, retune: 0.05, reverb: 0, rt60: 1.2, presenceDb: 0, airDb: 0 },
  // No tuning (see above): the voice reaches the ears without passing the shifter.
  natural: { tune: 0, retune: 0.08, reverb: 0.16, rt60: 1.3, presenceDb: 1, airDb: 1 },
  studio: { tune: 0, retune: 0.025, reverb: 0.26, rt60: 1.7, presenceDb: 2.5, airDb: 2.5 },
  hard: { tune: 1, retune: 0.001, reverb: 0.2, rt60: 1.4, presenceDb: 2, airDb: 2 },
};

/** The notes to tune toward: pitch classes (C = 0) in use right now, or null for every semitone;
 * and the A4 the music is tuned to. `idle`: no music is playing (the stage before a take, a count-in,
 * a pause) — there's nothing to be in tune with, so the voice isn't pitch-corrected at all then,
 * only coloured by the effect's EQ and plate. Pulling a speaking or warming-up voice onto notes
 * that aren't sounding was heard as the voice being bent out of shape before the song even began. */
export type LiveTuning = { pcs: readonly number[] | null; a4: number; idle?: boolean };

const WORKLET_SOURCE = `
class LiveTuneProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.N = 16384;
    this.mask = this.N - 1;
    this.buf = new Float32Array(this.N);
    this.w = 0;
    this.minGap = 64;
    this.r = -this.minGap;
    this.r2 = 0;
    this.xfPos = -1;
    this.xfLen = 0;
    this.ratio = 1;
    this.targetRatio = 1;
    this.ratioCoef = 1 - Math.exp(-1 / (sampleRate * 0.002));
    // Detection runs on a low-passed, decimated copy at ~12kHz.
    this.D = Math.max(1, Math.round(sampleRate / 12000));
    this.dsr = sampleRate / this.D;
    this.dN = 4096;
    this.dmask = this.dN - 1;
    this.dbuf = new Float32Array(this.dN);
    this.dw = 0;
    this.acc = 0;
    this.accN = 0;
    this.lp1 = 0;
    this.lp2 = 0;
    this.lpA = 1 - Math.exp((-2 * Math.PI * 3000) / sampleRate);
    this.W = Math.round(this.dsr * 0.03);
    this.tauMin = Math.max(2, Math.floor(this.dsr / 1100));
    this.tauMax = Math.ceil(this.dsr / 70);
    this.x = new Float32Array(this.W + this.tauMax + 2);
    this.d = new Float32Array(this.tauMax + 2);
    this.hopLen = Math.round(sampleRate * 0.008);
    this.hop = 0;
    this.period = 0;
    this.lastPeriod = Math.round(sampleRate / 200);
    this.hist = [0, 0, 0];
    this.target = -1;
    this.shift = 0;
    this.amount = 0;
    this.retune = 0.05;
    this.pcs = null;
    this.a4 = 440;
    this.active = false;
    this.port.onmessage = (e) => {
      const p = e.data;
      if (p.type !== "params") return;
      this.amount = p.amount;
      this.retune = Math.max(0.001, p.retune);
      this.a4 = p.a4;
      this.active = p.active;
      if (p.pcs) {
        this.pcs = new Array(12).fill(false);
        for (const pc of p.pcs) this.pcs[((pc % 12) + 12) % 12] = true;
      } else this.pcs = null;
    };
  }
  read(p) {
    const i = Math.floor(p);
    const f = p - i;
    const m = this.mask;
    const b = this.buf;
    const y0 = b[(i - 1) & m], y1 = b[i & m], y2 = b[(i + 1) & m], y3 = b[(i + 2) & m];
    const c1 = 0.5 * (y2 - y0);
    const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
    const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    return ((c3 * f + c2) * f + c1) * f + y1;
  }
  // YIN (cumulative mean normalized difference) over the last 30ms; the period in input samples,
  // or 0 when there's no clear pitch.
  detect() {
    const L = this.W + this.tauMax;
    if (this.dw < L) return 0;
    const x = this.x;
    const start = this.dw - L;
    for (let i = 0; i < L; i++) x[i] = this.dbuf[(start + i) & this.dmask];
    let energy = 0;
    for (let i = 0; i < this.W; i++) energy += x[i] * x[i];
    if (Math.sqrt(energy / this.W) < 0.004) return 0;
    const d = this.d;
    let running = 0;
    d[0] = 1;
    for (let tau = 1; tau <= this.tauMax; tau++) {
      let s = 0;
      for (let j = 0; j < this.W; j++) {
        const df = x[j] - x[j + tau];
        s += df * df;
      }
      running += s;
      d[tau] = running > 0 ? (s * tau) / running : 1;
    }
    let best = -1;
    for (let tau = this.tauMin; tau < this.tauMax; tau++) {
      if (d[tau] < 0.15) {
        while (tau + 1 < this.tauMax && d[tau + 1] < d[tau]) tau++;
        best = tau;
        break;
      }
    }
    if (best < 1) return 0;
    const a = d[best - 1], b = d[best], c = d[best + 1];
    const den = a - 2 * b + c;
    const off = den > 0 ? (0.5 * (a - c)) / den : 0;
    return (best + Math.max(-0.5, Math.min(0.5, off))) * this.D;
  }
  allowed(n) {
    return !this.pcs || this.pcs[((n % 12) + 12) % 12];
  }
  analyze() {
    const P = this.detect();
    this.hist.shift();
    this.hist.push(P);
    const sorted = this.hist.slice().sort((a, b) => a - b);
    const med = sorted[1];
    const hopSec = this.hopLen / sampleRate;
    if (P > 0 && med > 0) {
      // A detection far from its neighbours is an octave slip, not a new note.
      const per = Math.abs(P - med) / med < 0.15 ? P : med;
      this.period = per;
      this.lastPeriod = per;
      const midi = 69 + 12 * Math.log2(sampleRate / per / this.a4);
      if (!(this.target >= 0 && this.allowed(this.target) && Math.abs(midi - this.target) < 0.6)) {
        let bestN = -1, bestDist = 99;
        const base = Math.round(midi);
        for (let n = base - 2; n <= base + 2; n++) {
          if (!this.allowed(n)) continue;
          const dist = Math.abs(n - midi);
          if (dist < bestDist) { bestDist = dist; bestN = n; }
        }
        this.target = bestN;
      }
      const desired = this.target >= 0
        ? Math.max(-2, Math.min(2, (this.target - midi) * this.amount))
        : 0;
      this.shift += (desired - this.shift) * (1 - Math.exp(-hopSec / this.retune));
    } else {
      this.period = 0;
      this.target = -1;
      this.shift += (0 - this.shift) * (1 - Math.exp(-hopSec / 0.06));
    }
    this.targetRatio = Math.pow(2, this.shift / 12);
  }
  startXf(delta, P) {
    this.r2 = this.r + delta;
    this.xfLen = Math.max(32, Math.min(256, Math.round(P / 2)));
    this.xfPos = 0;
  }
  process(inputs, outputs) {
    const inp = inputs[0] && inputs[0][0];
    const outs = outputs[0];
    if (!outs || !outs[0]) return true;
    const out = outs[0];
    for (let i = 0; i < out.length; i++) {
      const x = inp ? inp[i] : 0;
      this.buf[this.w & this.mask] = x;
      this.w++;
      if (this.active) {
        this.lp1 += (x - this.lp1) * this.lpA;
        this.lp2 += (this.lp1 - this.lp2) * this.lpA;
        this.acc += this.lp2;
        if (++this.accN === this.D) {
          this.dbuf[this.dw & this.dmask] = this.acc / this.D;
          this.dw++;
          this.acc = 0;
          this.accN = 0;
        }
        if (++this.hop >= this.hopLen) {
          this.hop = 0;
          this.analyze();
        }
      } else {
        this.targetRatio = 1;
        this.shift = 0;
        this.period = 0;
      }
      this.ratio += (this.targetRatio - this.ratio) * this.ratioCoef;
      let y = this.read(this.r);
      if (this.xfPos >= 0) {
        const g = 0.5 - 0.5 * Math.cos((Math.PI * this.xfPos) / this.xfLen);
        y = y * (1 - g) + this.read(this.r2) * g;
      }
      out[i] = y;
      this.r += this.ratio;
      if (this.xfPos >= 0) {
        this.r2 += this.ratio;
        if (++this.xfPos >= this.xfLen) {
          this.r = this.r2;
          this.xfPos = -1;
        }
      } else {
        const gap = this.w - this.r;
        const P = this.period > 0 ? this.period : this.lastPeriod;
        if (gap < this.minGap) {
          this.startXf(-Math.max(1, Math.ceil((this.minGap - gap) / P)) * P, P);
        } else if (this.period > 0 && gap > this.minGap + P + 32) {
          this.startXf(Math.floor((gap - this.minGap) / P) * P, P);
        } else if (this.period === 0 && gap > this.minGap + 96) {
          // Between notes there's no period to keep, so the delay goes straight back to its
          // minimum: the next note starts with the least latency there is.
          this.startXf(gap - this.minGap, 256);
        }
      }
    }
    for (let ch = 1; ch < outs.length; ch++) outs[ch].set(out);
    return true;
  }
}
registerProcessor("live-tune", LiveTuneProcessor);
`;

const registered = new WeakMap<BaseAudioContext, Promise<void>>();
function ensureModule(ctx: BaseAudioContext): Promise<void> {
  let pending = registered.get(ctx);
  if (!pending) {
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
    pending = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    pending.catch(() => registered.delete(ctx));
    registered.set(ctx, pending);
  }
  return pending;
}

export type LiveVoiceFx = {
  setFx: (id: LiveFxId) => void;
  setTuning: (tuning: LiveTuning) => void;
  dispose: () => void;
};

const XFADE = 0.02;

/**
 * Puts the effects between `input` and `output` on a live context. Until the worklet has loaded
 * (and for good if it can't), the voice passes straight through.
 */
export function createLiveVoiceFx(
  ctx: AudioContext,
  input: AudioNode,
  output: AudioNode,
  initial: LiveFxId,
  initialTuning: LiveTuning = { pcs: null, a4: 440 },
): LiveVoiceFx {
  let fx = initial;
  let tuning = initialTuning;
  let disposed = false;
  const dry = ctx.createGain();
  dry.gain.value = 1;
  input.connect(dry).connect(output);

  let graph: {
    tune: AudioWorkletNode;
    /** The voice into the EQ straight, or through the shifter — one of the two is open. */
    direct: GainNode;
    tuned: GainNode;
    presence: BiquadFilterNode;
    air: BiquadFilterNode;
    wetDry: GainNode;
    send: GainNode;
    sendHighpass: BiquadFilterNode;
    convolver: ConvolverNode;
    rt60: number;
  } | null = null;

  const post = () => {
    if (!graph) return;
    const p = LIVE_FX[fx];
    graph.tune.port.postMessage({
      type: "params",
      amount: p.tune,
      retune: p.retune,
      pcs: tuning.pcs,
      a4: tuning.a4,
      active: fx !== "off" && p.tune > 0 && !tuning.idle,
    });
  };

  const apply = () => {
    const t = ctx.currentTime;
    const on = fx !== "off" && !!graph;
    dry.gain.setTargetAtTime(on ? 0 : 1, t, XFADE / 3);
    if (!graph) return;
    const p = LIVE_FX[fx];
    const tuneOn = on && p.tune > 0;
    graph.direct.gain.setTargetAtTime(tuneOn ? 0 : 1, t, XFADE / 3);
    graph.tuned.gain.setTargetAtTime(tuneOn ? 1 : 0, t, XFADE / 3);
    graph.wetDry.gain.setTargetAtTime(on ? 1 : 0, t, XFADE / 3);
    graph.presence.gain.setTargetAtTime(p.presenceDb, t, XFADE);
    graph.air.gain.setTargetAtTime(p.airDb, t, XFADE);
    graph.send.gain.setTargetAtTime(on ? p.reverb : 0, t, XFADE);
    if (on && Math.abs(graph.rt60 - p.rt60) > 0.01) {
      graph.convolver.buffer = generateImpulseResponse(ctx, p.rt60, 0.03);
      graph.rt60 = p.rt60;
    }
    post();
  };

  ensureModule(ctx)
    .then(() => {
      if (disposed) return;
      const tune = new AudioWorkletNode(ctx, "live-tune", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
      });
      // Plain IIR biquads: sample by sample, no added delay.
      const presence = ctx.createBiquadFilter();
      presence.type = "peaking";
      presence.frequency.value = 3200;
      presence.Q.value = 0.9;
      const air = ctx.createBiquadFilter();
      air.type = "highshelf";
      air.frequency.value = 10000;
      const wetDry = ctx.createGain();
      wetDry.gain.value = 0;
      // The plate is fed from the tuned voice, so the tail is in tune too.
      const send = ctx.createGain();
      send.gain.value = 0;
      const sendHighpass = ctx.createBiquadFilter();
      sendHighpass.type = "highpass";
      sendHighpass.frequency.value = 400;
      const convolver = ctx.createConvolver();
      const rt60 = LIVE_FX[fx === "off" ? "studio" : fx].rt60;
      convolver.buffer = generateImpulseResponse(ctx, rt60, 0.03);
      const tuneOn = LIVE_FX[fx].tune > 0;
      const direct = ctx.createGain();
      direct.gain.value = tuneOn ? 0 : 1;
      const tuned = ctx.createGain();
      tuned.gain.value = tuneOn ? 1 : 0;
      input.connect(direct).connect(presence);
      input.connect(tune).connect(tuned).connect(presence);
      presence.connect(air);
      air.connect(wetDry).connect(output);
      air.connect(send).connect(sendHighpass).connect(convolver).connect(wetDry);
      graph = { tune, direct, tuned, presence, air, wetDry, send, sendHighpass, convolver, rt60 };
      apply();
    })
    .catch(() => {
      // No AudioWorklet: the monitor stays dry, exactly as it was.
    });

  return {
    setFx: (id) => {
      fx = id;
      apply();
    },
    setTuning: (next) => {
      tuning = next;
      post();
    },
    dispose: () => {
      disposed = true;
      try {
        input.disconnect(dry);
        dry.disconnect();
        if (graph) {
          input.disconnect(graph.tune);
          input.disconnect(graph.direct);
          for (const node of Object.values(graph)) {
            if (node instanceof AudioNode) node.disconnect();
          }
        }
      } catch {
        // already torn down with the context
      }
    },
  };
}

/** The notes of a karaoke track's playback (song-scale.ts) at `songSeconds`, moved by the live
 * key change — null when the track has none stored (every semitone is a target then). */
export function liveTuningAt(
  scale: { tuningCents: number; sections: [number, number[]][] } | null | undefined,
  songSeconds: number,
  keyShiftSemitones: number,
): LiveTuning {
  if (!scale || scale.sections.length === 0) return { pcs: null, a4: 440 };
  let pcs = scale.sections[0][1];
  for (const [start, section] of scale.sections) {
    if (start <= songSeconds) pcs = section;
    else break;
  }
  const cents = Math.abs(scale.tuningCents) >= 3 ? scale.tuningCents : 0;
  return {
    pcs: pcs.map((pc) => (((pc + keyShiftSemitones) % 12) + 12) % 12),
    a4: 440 * 2 ** (cents / 1200),
  };
}

/** The same for Studio, on the take's own timeline: its ScaleMap (the playback's notes moved onto
 * the take, see studio.tsx's takeScaleMap) at `takeSeconds`, moved by the key change the take was
 * found to be sung in. Every semitone while that isn't known — an unknown key change would pull the
 * voice off the song. */
export function liveTuningFromMap(
  map: ScaleMap | undefined,
  takeSeconds: number,
  shift: number | null,
  a4: number,
): LiveTuning {
  if (!map || map.length === 0 || shift == null) return { pcs: null, a4 };
  let scale = map[0].scale;
  for (const section of map) {
    if (section.start <= takeSeconds) scale = section.scale;
    else break;
  }
  return { pcs: scale.map((pc) => (((pc + shift) % 12) + 12) % 12), a4 };
}
