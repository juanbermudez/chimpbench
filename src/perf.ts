// Opt-in frame profiler (?perf=1). Off by default: every probe point is one
// boolean check. When on, each phase's measurements are summed per
// frame into a ring buffer that scripts/perf-probe.mjs reads through
// window.__MGOGO_PERF__. Rendering and UI code call it; the simulation never does.

export const PHASES = ['frame', 'pump', 'sim', 'env', 'creatures', 'anim', 'overlays', 'labels', 'render', 'ui', 'ticks', 'gpu', 'audio', 'gpuq'] as const;
export type Phase = typeof PHASES[number];
const P = Object.fromEntries(PHASES.map((p, i) => [p, i])) as Record<Phase, number>;
const N = PHASES.length;
const CAPACITY = 36_000; // 10 minutes at 60 fps

export const perf = { on: false, gpu: false, gpuq: false };
const current = new Float64Array(N);
const ring = new Float32Array(CAPACITY * N);
const stamps = new Float64Array(CAPACITY);
let count = 0;
// Several completions can land in one rAF. Preserve the individual intervals, including zeros.
const gpuqSamples = new Float64Array(CAPACITY);
let gpuqCount = 0, generation = 0;

export function perfNow(): number { return perf.on ? performance.now() : 0; }
/** Adds the time since t0 (from perfNow) to a phase of the current frame. */
export function perfEnd(phase: Phase, t0: number): void { if (perf.on) current[P[phase]] += performance.now() - t0; }
export function perfAdd(phase: Phase, value: number): void { if (perf.on) current[P[phase]] += value; }
/** Closes the current frame record, stamped with the rAF timestamp. */
export function perfFrame(stamp: number): void {
  if (!perf.on) return;
  const k = count % CAPACITY;
  stamps[k] = stamp;
  for (let i = 0; i < N; i++) { ring[k * N + i] = current[i]; current[i] = 0; }
  count++;
}
export function perfReset(): void { count = gpuqCount = 0; generation++; current.fill(0); }
/** Plain copy of the recorded frames (oldest first) for the probe. */
export function perfDump(): { phases: readonly string[]; stamps: number[]; data: number[][]; gpuqSamples: number[] } {
  const n = Math.min(count, CAPACITY), start = count - n;
  const out: number[][] = PHASES.map(() => new Array<number>(n));
  const st = new Array<number>(n);
  for (let j = 0; j < n; j++) {
    const k = (start + j) % CAPACITY;
    st[j] = stamps[k];
    for (let i = 0; i < N; i++) out[i][j] = ring[k * N + i];
  }
  const samples = new Array<number>(Math.min(gpuqCount, CAPACITY));
  for (let i = 0; i < samples.length; i++) samples[i] = gpuqSamples[(gpuqCount - samples.length + i) % CAPACITY];
  return { phases: PHASES, stamps: st, data: out, gpuqSamples: samples };
}

/**
 * Legacy ?perf=gpu measures submit time. In Chromium WebGL2 gl.finish() acts as a
 * client flush, so it cannot establish GPU completion. Use ?perf=gpuq for fence timing.
 */
export function createGpuTimer(gl: WebGL2RenderingContext) {
  let t0 = 0;
  return {
    begin() { if (!perf.gpu) return; gl.finish(); t0 = performance.now(); },
    end() { if (!perf.gpu) return; gl.finish(); perfAdd('gpu', performance.now() - t0); },
  };
}

/**
 * Estimate GPU throughput from observed completion intervals, only while work
 * overlaps. A lone fence supplies no timing evidence across an idle gap.
 */
export function createGpuFenceMeter(gl: WebGL2RenderingContext) {
  const queue = Array.from({ length: 64 }, () => ({ sync: null as WebGLSync | null, enqueuedAt: 0, seq: 0 }));
  const channel = new MessageChannel();
  let head = 0, depth = 0, seq = 0, epoch = generation;
  let prevSeq = -1, prevSignaledAt = 0;
  let scheduled = false, disposed = false, started = false;

  function removeHead() {
    const slot = queue[head];
    gl.deleteSync(slot.sync);
    slot.sync = null;
    head = (head + 1) % queue.length;
    depth--;
  }

  function clear() {
    while (depth) removeHead();
    prevSeq = -1;
    epoch = generation;
  }

  function schedule() {
    if (!scheduled && depth) {
      scheduled = true;
      channel.port2.postMessage(0);
    }
  }

  // Repost immediately while pending (target <= 0.5 ms, subject to event-loop
  // latency). A new task also gives WebGL a chance to expose completed syncs.
  channel.port1.onmessage = () => {
    scheduled = false;
    if (disposed) return;
    if (epoch !== generation || gl.isContextLost()) { clear(); return; }
    while (depth) {
      const slot = queue[head];
      const status = gl.clientWaitSync(slot.sync!, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) break;
      if (status !== gl.ALREADY_SIGNALED && status !== gl.CONDITION_SATISFIED) {
        clear(); // WAIT_FAILED: discard the broken chain.
        return;
      }
      const now = performance.now();
      if (slot.seq === prevSeq + 1) {
        const delta = Math.max(0, now - prevSignaledAt);
        gpuqSamples[gpuqCount++ % CAPACITY] = delta;
        perfAdd('gpuq', delta);
      }
      // The next fence must already be queued when this one signals.
      prevSeq = depth >= 2 ? slot.seq : -1;
      prevSignaledAt = now;
      removeHead();
    }
    schedule();
  };

  return {
    beginFrame() {
      if (disposed) return;
      if (epoch !== generation) clear();
      started = true;
    },
    endFrame() {
      if (disposed || !started) return;
      started = false;
      if (epoch !== generation || gl.isContextLost()) { clear(); return; }
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!sync) { clear(); return; }
      if (depth === queue.length) removeHead();
      const slot = queue[(head + depth) % queue.length];
      slot.sync = sync;
      slot.enqueuedAt = performance.now();
      slot.seq = ++seq;
      depth++;
      gl.flush();
      schedule();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clear();
      channel.port1.onmessage = null;
      channel.port1.close();
      channel.port2.close();
    },
  };
}

/** Uncapped throughput including CPU submission and a single final GPU drain. */
export async function measureGpuBatchMean(gl: WebGL2RenderingContext, renderOnce: () => void, n = 240) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new RangeError('Expected a positive integer frame count');
  const pixel = new Uint8Array(4);
  const start = performance.now();
  for (let i = 0; i < n; i++) renderOnce();
  let drained = false;
  try {
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    drained = true;
  } catch {
    // A failed read cannot certify completion of the batch.
  }
  const totalMs = performance.now() - start;
  // Validation may itself require a round trip. Keep it outside the timing.
  const valid = drained && gl.getError() === gl.NO_ERROR && !gl.isContextLost();
  return { frames: n, totalMs, meanMs: totalMs / n, valid };
}

export function probeDisjointTimer(gl: WebGL2RenderingContext): { supported: boolean; ext: object | null; note: string } {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) return { supported: false, ext: null, note: 'Timer query extension unavailable' };
  if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
    return { supported: false, ext: null, note: 'GPU clock disjoint, discard timer queries' };
  }
  return { supported: true, ext, note: 'Timer queries available, verify scaling before use' };
}

export function validateProportionality(baseMs: number, doubledMs: number): boolean {
  return baseMs > 0.25 && Number.isFinite(doubledMs) && doubledMs >= baseMs * 1.25;
}
