import { useCallback, useEffect, useRef, useState } from "react";
import { synthDrum } from "../../audio/synth";

const STORAGE_KEY = "chimpbench.guide.sound";
const AMBIENCE = "bed-dawn";
const BED_GAIN = 0.42;
const BED_XF = 4;
const FADE_IN = 3;
const FADE_OUT = 0.4;
const FADE_HIDE = 0.25;
const GAP: [number, number] = [45, 90];

const KINDS: readonly [string, number][] = [
  ["pant-hoot", 0.5],
  ["drum", 0.2],
  ["scream", 0.15],
  ["alarm-hoo", 0.15],
];

const DIST = [
  { name: "near", p: 0.12, gain: 0.34, cutoff: 12000, send: 0.08, pan: 0.55 },
  { name: "mid", p: 0.48, gain: 0.16, cutoff: 4200, send: 0.2, pan: 0.8 },
  { name: "far", p: 0.4, gain: 0.085, cutoff: 1500, send: 0.34, pan: 0.95 },
] as const;

interface ManifestClip {
  id: string;
  role: string;
  kind: string;
  species: string;
  optional?: boolean;
  file: string;
}

function readStoredMute(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === "off";
  } catch {
    return true;
  }
}

function writeStoredMute(muted: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, muted ? "off" : "on");
  } catch {
    /* ignore blocked storage */
  }
}

export function useForestSound() {
  const [supported] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return Boolean(
      window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext
    );
  });

  const [isPlaying, setIsPlaying] = useState(false);

  const engineRef = useRef<{
    muted: boolean;
    started: boolean;
    ctx: AudioContext | null;
    out: GainNode | null;
    mix: GainNode | null;
    reverb: ConvolverNode | null;
    clips: Record<string, ManifestClip[]> | null;
    buffers: Map<string, Promise<AudioBuffer>>;
    timer: number;
    interval: number;
    bed: {
      els: HTMLAudioElement[];
      xf: GainNode[];
      active: number;
      xfading: boolean;
      xfadeEnd: number;
    };
  }>({
    muted: readStoredMute(),
    started: false,
    ctx: null,
    out: null,
    mix: null,
    reverb: null,
    clips: null,
    buffers: new Map(),
    timer: 0,
    interval: 0,
    bed: { els: [], xf: [], active: 0, xfading: false, xfadeEnd: 0 },
  });

  const fade = useCallback((to: number, secs: number) => {
    const eng = engineRef.current;
    if (!eng.ctx || !eng.out) return;
    const g = eng.out.gain;
    const t = eng.ctx.currentTime;
    const gWithHold = g as AudioParam & {
      cancelAndHoldAtTime?: (time: number) => AudioParam;
    };
    if (gWithHold.cancelAndHoldAtTime) {
      gWithHold.cancelAndHoldAtTime(t);
    } else {
      g.cancelScheduledValues(t);
      g.setValueAtTime(g.value, t);
    }
    const from = g.value;
    const curve = new Float32Array(64);
    for (let i = 0; i < 64; i++) {
      curve[i] = from + ((to - from) * (1 - Math.cos((Math.PI * i) / 63))) / 2;
    }
    g.setValueCurveAtTime(curve, t + 0.01, secs);
  }, []);

  const silence = useCallback(
    (secs: number, thenSuspend: boolean) => {
      const eng = engineRef.current;
      window.clearTimeout(eng.timer);
      eng.timer = 0;
      if (!eng.ctx) return;
      fade(0, secs);
      window.setTimeout(() => {
        if (eng.muted || document.hidden) {
          eng.bed.els.forEach((el) => el.pause());
          if (thenSuspend) eng.ctx?.suspend().catch(() => {});
        }
      }, secs * 1000 + 30);
    },
    [fade]
  );

  const start = useCallback(
    (fadeSecs: number) => {
      const eng = engineRef.current;
      const AC =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AC) return;

      const base = new URL("/audio/", window.location.href).href;

      if (!eng.ctx) {
        const ctx = new AC();
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -6;
        limiter.knee.value = 3;
        limiter.ratio.value = 12;
        limiter.attack.value = 0.003;
        limiter.release.value = 0.25;

        const out = ctx.createGain();
        out.gain.value = 0;
        const trim = ctx.createGain();
        trim.gain.value = 0.67;
        const mix = ctx.createGain();
        mix.connect(limiter).connect(trim).connect(out).connect(ctx.destination);

        const reverb = ctx.createConvolver();
        const n = Math.floor(ctx.sampleRate * 1.8);
        const ir = ctx.createBuffer(2, n, ctx.sampleRate);
        for (let c = 0; c < 2; c++) {
          const d = ir.getChannelData(c);
          for (let i = 0; i < n; i++) {
            d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / n, 3);
          }
        }
        reverb.buffer = ir;
        const wet = ctx.createGain();
        wet.gain.value = 0.5;
        reverb.connect(wet).connect(mix);

        const bedLevel = ctx.createGain();
        bedLevel.gain.value = BED_GAIN;
        bedLevel.connect(mix);

        for (let i = 0; i < 2; i++) {
          const el = new Audio(`${base}bed/${AMBIENCE}.m4a`);
          el.preload = "auto";
          el.loop = false;
          const g = ctx.createGain();
          g.gain.value = i ? 0 : 1;
          ctx.createMediaElementSource(el).connect(g).connect(bedLevel);
          el.addEventListener("ended", () => {
            if (
              el === eng.bed.els[eng.bed.active] &&
              !eng.bed.xfading &&
              !eng.muted &&
              !document.hidden
            ) {
              el.currentTime = 0;
              el.play().catch(() => {});
            }
          });
          eng.bed.els.push(el);
          eng.bed.xf.push(g);
        }

        eng.ctx = ctx;
        eng.out = out;
        eng.mix = mix;
        eng.reverb = reverb;
      }

      const first = !eng.started;
      eng.started = true;
      eng.ctx.resume().catch(() => {});

      const loadManifest = async () => {
        if (eng.clips) return eng.clips;
        const res = await fetch(`${base}manifest.json`);
        if (!res.ok) throw new Error(`manifest ${res.status}`);
        const json = (await res.json()) as { clips: ManifestClip[] };
        const pools: Record<string, ManifestClip[]> = {};
        for (const [kind] of KINDS) {
          pools[kind] = json.clips.filter(
            (c) =>
              c.role === "voice" &&
              c.kind === kind &&
              c.species === "chimpanzee" &&
              !c.optional
          );
        }
        eng.clips = pools;
        return pools;
      };

      const scheduleCall = () => {
        window.clearTimeout(eng.timer);
        if (eng.muted || document.hidden || !eng.started) return;
        const waitMs = (GAP[0] + Math.random() * (GAP[1] - GAP[0])) * 1000;
        eng.timer = window.setTimeout(async () => {
          eng.timer = 0;
          if (eng.muted || document.hidden || !eng.ctx || !eng.mix || !eng.reverb) {
            return;
          }
          try {
            const totalW = KINDS.reduce((s, [, w]) => s + w, 0);
            let r = Math.random() * totalW;
            let kind = KINDS[0][0];
            for (const [k, w] of KINDS) {
              if (r < w) {
                kind = k;
                break;
              }
              r -= w;
            }
            let buf: AudioBuffer;
            if (kind === "drum") {
              const data = synthDrum(
                eng.ctx.sampleRate,
                Math.floor(Math.random() * 2 ** 31)
              );
              buf = eng.ctx.createBuffer(1, data.length, eng.ctx.sampleRate);
              buf.copyToChannel(new Float32Array(data), 0);
            } else {
              const pools = await loadManifest();
              const pool = pools[kind]?.length ? pools[kind] : pools["pant-hoot"];
              if (!pool || pool.length === 0) {
                scheduleCall();
                return;
              }
              const clip = pool[Math.floor(Math.random() * pool.length)];
              if (!eng.buffers.has(clip.id)) {
                const ctx = eng.ctx;
                eng.buffers.set(
                  clip.id,
                  fetch(`${base}${clip.file}`)
                    .then((res) => {
                      if (!res.ok) throw new Error(clip.file);
                      return res.arrayBuffer();
                    })
                    .then((ab) => ctx.decodeAudioData(ab))
                );
              }
              buf = await eng.buffers.get(clip.id)!;
            }

            let u = Math.random();
            let d: (typeof DIST)[number] = DIST[DIST.length - 1];
            for (const item of DIST) {
              if (u < item.p) {
                d = item;
                break;
              }
              u -= item.p;
            }

            const t = eng.ctx.currentTime + 0.05;
            const jitter = 0.85 + Math.random() * 0.3;
            const src = eng.ctx.createBufferSource();
            src.buffer = buf;
            const lp = eng.ctx.createBiquadFilter();
            lp.type = "lowpass";
            lp.frequency.value = d.cutoff;
            lp.Q.value = 0.5;
            const g = eng.ctx.createGain();
            g.gain.value = d.gain * jitter * (kind === "drum" ? 0.8 : 1);
            const pan = eng.ctx.createStereoPanner();
            pan.pan.value = (Math.random() * 2 - 1) * d.pan;
            const send = eng.ctx.createGain();
            send.gain.value = d.send;

            src.connect(lp).connect(g).connect(pan).connect(eng.mix);
            g.connect(send).connect(eng.reverb);
            src.start(t);
          } catch {
            /* audio files may be absent in isolated previews */
          }
          scheduleCall();
        }, waitMs);
      };

      if (first) {
        const up = new Float32Array(33);
        const down = new Float32Array(33);
        for (let i = 0; i <= 32; i++) {
          up[i] = Math.sin((i / 32) * (Math.PI / 2));
          down[i] = Math.cos((i / 32) * (Math.PI / 2));
        }
        eng.interval = window.setInterval(() => {
          if (!eng.ctx || eng.muted || document.hidden) return;
          const t = eng.ctx.currentTime;
          const a = eng.bed.els[eng.bed.active];
          const b = eng.bed.els[1 - eng.bed.active];
          if (!a || !b) return;
          if (eng.bed.xfading) {
            if (t >= eng.bed.xfadeEnd) {
              a.pause();
              eng.bed.active = 1 - eng.bed.active;
              eng.bed.xfading = false;
            }
            return;
          }
          const dur = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : 76;
          if (a.currentTime < dur - BED_XF - 0.2) return;
          try {
            b.currentTime = 0;
          } catch {
            /* ignore */
          }
          b.play().catch(() => {});
          const ga = eng.bed.xf[eng.bed.active].gain;
          const gb = eng.bed.xf[1 - eng.bed.active].gain;
          ga.cancelScheduledValues(t);
          gb.cancelScheduledValues(t);
          ga.setValueCurveAtTime(down, t, BED_XF);
          gb.setValueCurveAtTime(up, t, BED_XF);
          eng.bed.xfading = true;
          eng.bed.xfadeEnd = t + BED_XF + 0.05;
        }, 250);
        loadManifest().catch(() => {});
      }

      const activeEl = eng.bed.els[eng.bed.active];
      activeEl?.play().catch(() => {});
      if (eng.bed.xfading) {
        eng.bed.els[1 - eng.bed.active]?.play().catch(() => {});
      }
      fade(1, fadeSecs);
      scheduleCall();
      setIsPlaying(!eng.muted);
    },
    [fade]
  );

  const toggle = useCallback(() => {
    const eng = engineRef.current;
    if (eng.started && !eng.muted) {
      eng.muted = true;
      writeStoredMute(true);
      silence(FADE_OUT, true);
      setIsPlaying(false);
    } else {
      eng.muted = false;
      writeStoredMute(false);
      start(FADE_IN);
      setIsPlaying(true);
    }
  }, [silence, start]);

  useEffect(() => {
    const onVis = () => {
      const eng = engineRef.current;
      if (!eng.started || eng.muted) return;
      if (document.hidden) silence(FADE_HIDE, true);
      else start(FADE_IN);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      const eng = engineRef.current;
      window.clearTimeout(eng.timer);
      window.clearInterval(eng.interval);
      eng.bed.els.forEach((el) => el.pause());
      eng.ctx?.close().catch(() => {});
    };
  }, [silence, start]);

  return { supported, isPlaying, toggle };
}
