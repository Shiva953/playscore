/*
 * Interface sounds, synthesised with the Web Audio API (no files, no dependencies).
 *
 * Adapted from Bencho sounds (https://bencho.dev/sounds, github.com/cabralorenzo/bencho),
 * MIT © 2026 Lorenzo Cabra. Beacon is rebuilt there from cuelume by Daniel Belyi (MIT, © 2026 Daniel Belyi).
 *
 * Four sounds, each with one meaning (like the colours):
 *   fill    your order went through (Bencho "Paid")
 *   payout  money arrives: a bond you were in, dividends at full time (Bencho "Landed")
 *   alert   something happened to a player you hold, or a resting order filled (Bencho "Beacon")
 *   fail    an order you sent did not go through (Bencho "Buzz")
 * They play only in answer to something that already happened; never on hover, never on navigation.
 * Browsers start audio only after a user gesture, so the first sound of a visit follows a click or key.
 */

type Note = {
  hz: number;
  to?: number;
  ms: number;
  gain?: number;
  wave?: OscillatorType;
  cut?: number;
  at?: number;
  atk?: number;
  noise?: "bandpass" | "lowpass";
  q?: number;
};

const SOUNDS = {
  fill: [
    { hz: 587, ms: 170, gain: 0.05, wave: "sine", cut: 2600, atk: 5 },
    { hz: 880, ms: 460, gain: 0.046, wave: "sine", cut: 2800, atk: 6, at: 95 },
    { hz: 1760, ms: 300, gain: 0.009, wave: "sine", atk: 8, at: 100 },
  ],
  payout: [
    { hz: 330, to: 620, ms: 120, gain: 0.018, wave: "triangle", cut: 1400, atk: 30 },
    { hz: 784, ms: 120, gain: 0.04, wave: "sine", cut: 2600, atk: 4, at: 70 },
    { hz: 1047, ms: 130, gain: 0.04, wave: "sine", cut: 2800, atk: 4, at: 140 },
    { hz: 1319, ms: 520, gain: 0.044, wave: "sine", cut: 3000, atk: 5, at: 210 },
    { hz: 2638, ms: 320, gain: 0.007, wave: "sine", atk: 8, at: 215 },
  ],
  alert: [
    { hz: 2500, ms: 5, gain: 0.029, noise: "lowpass", q: -3, atk: 1 },
    { hz: 880, ms: 602, gain: 0.026, atk: 3 },
    { hz: 2428.8, ms: 283, gain: 0.0077, atk: 3 },
    { hz: 4752, ms: 172, gain: 0.0026, atk: 3 },
    { hz: 882, ms: 573, gain: 0.014, atk: 3 },
    { hz: 1318.51, ms: 562, gain: 0.02, atk: 3 },
    { hz: 3639.1, ms: 264, gain: 0.0059, atk: 3 },
  ],
  fail: [{ hz: 344, to: 239, ms: 24, gain: 0.048, wave: "triangle", cut: 1100, atk: 7 }],
} satisfies Record<string, Note[]>;

export type SoundName = keyof typeof SOUNDS;

let ctx: AudioContext | null = null;
let noise: AudioBuffer | null = null;
let enabled = true;

/** The listener's switch (the status bar's speaker), mirrored here so callers outside React can check it. */
export function setSoundEnabled(on: boolean) {
  enabled = on;
}

function noiseFor(c: BaseAudioContext) {
  if (!noise) {
    noise = c.createBuffer(1, Math.floor(c.sampleRate * 2), c.sampleRate);
    const d = noise.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  return noise;
}

function schedule(c: AudioContext, notes: readonly Note[], when: number, volume: number) {
  for (const n of notes) {
    const t0 = when + (n.at ?? 0) / 1000;
    const t1 = t0 + n.ms / 1000;
    let src: AudioScheduledSourceNode;
    let head: AudioNode;
    if (n.noise) {
      const s = c.createBufferSource();
      s.buffer = noiseFor(c);
      s.loop = true;
      const f = c.createBiquadFilter();
      f.type = n.noise;
      f.frequency.setValueAtTime(n.hz, t0);
      if (n.q !== undefined) f.Q.value = n.q;
      s.connect(f);
      src = s;
      head = f;
    } else {
      const o = c.createOscillator();
      o.type = n.wave ?? "sine";
      o.frequency.setValueAtTime(n.hz, t0);
      if (n.to) o.frequency.exponentialRampToValueAtTime(n.to, t1);
      src = o;
      head = o;
    }
    // Nothing starts at full gain: that would click.
    const g = c.createGain();
    const atk = Math.min((n.atk ?? 4) / 1000, (n.ms / 1000) * 0.6);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime((n.gain ?? 0.05) * volume, t0 + atk);
    g.gain.exponentialRampToValueAtTime(0.0001, t1);
    let tail: AudioNode = head;
    if (n.cut) {
      const f = c.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.value = n.cut;
      head.connect(f);
      tail = f;
    }
    tail.connect(g).connect(c.destination);
    if (n.noise) (src as AudioBufferSourceNode).start(t0, Math.random() * 1.5);
    else src.start(t0);
    src.stop(t1 + 0.02);
  }
}

/** Play one of the four sounds now, if sound is on. Never throws: a blocked AudioContext is silence. */
export function play(name: SoundName, volume = 1) {
  if (!enabled || typeof window === "undefined" || typeof AudioContext === "undefined") return;
  try {
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") void ctx.resume();
    schedule(ctx, SOUNDS[name], ctx.currentTime + 0.005, volume);
  } catch {
    // no audio here
  }
}
