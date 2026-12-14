// GPU frame timer: for each frame serial, the GPU time from its first command to its last, and the time of each pass
// that is timed on its own. Results come back through mapped buffers some frames later; nothing in a frame waits on
// them.
//
// What a timestamp means depends on the GPU. A tile-based one (Apple's) runs the vertex work of every render pass
// early, pixel work and compute work side by side, and passes that do not depend on each other in any order.
// Measured on it:
//  - a pass with no draw and no dispatch records nothing (zero),
//  - the start of a render pass is the start of its vertex work, long before its pixels,
//  - a compute pass starts when everything it reads is finished, and ends when it really ends,
//  - a render pass ends when its last pixel is written, which is after everything it reads.
// So the timer takes the end of render passes and both ends of compute passes, carried by the caller's own passes
// (stamp), and never assumes that marks come back in the order they were encoded:
//  - the frame is the span from its earliest mark to its latest,
//  - walking the marks in encoding order, a stamped pass is charged the time by which it moved the latest mark so
//    far. Work that overlaps earlier work is free, so the scopes of a frame never add up to more than the frame.
// A frame's last pass must be stamped: a marker submitted after it would not wait for it.
//
// Without the timestamp-query feature there is no GPU clock: `supported` is false, every call is a no-op and the
// status reads UNVERIFIED. Wall-clock numbers must not be reported as GPU percentiles in that case.
import type { GpuLedger } from './ledger';

export const TIMER_SCOPES = ['skin', 'taau', 'exposure', 'bloom', 'present'] as const;
export type TimerScope = (typeof TIMER_SCOPES)[number];
/** Frames kept: both the GPU query ring and the resolved results. */
export const FRAME_TIMER_RING = 240;
/** Timestamps per serial: the begin and end markers and fourteen for stamped passes (one per render pass, two per compute pass). */
const MARKS = 16, MARK_BYTES = MARKS * 8, POOL = 4, START = 253, BEGIN = 254, END = 255;

export interface FrameTimer {
  /** False without timestamp-query: GPU percentiles are UNVERIFIED. */
  readonly supported: boolean;
  readonly status: 'timestamp-query' | 'UNVERIFIED';
  /** Before the first pass of the serial. */
  begin(serial: number): void;
  /** After the last pass of the serial has been submitted. Starts the readback; never waits for it. */
  end(serial: number): void;
  /**
   * Times the pass the caller is about to begin as part of `name`: put the result in that pass descriptor's
   * `timestampWrites`. `compute` says which kind of pass it is. Stamp the last pass of a scope that spans several.
   * Undefined without the feature or when the frame has no mark left: begin the pass without.
   */
  stamp(name: TimerScope, serial: number, compute?: boolean): GPURenderPassTimestampWrites | undefined;
  /**
   * Copies resolved whole-frame ranges, oldest first, into `out` (ms) and `serials`; returns how many. Each result is
   * handed out once. With `scopes` (5 per frame, in TIMER_SCOPES order) the per-scope ms too, NaN where unmarked.
   */
  drain(out: Float64Array, serials: Uint32Array, scopes?: Float64Array): number;
  /** Frames whose timing was lost: no free readback buffer, a rewound clock, a marker that recorded nothing, or a stamp past the last mark. */
  readonly dropped: number;
  dispose(): void;
}

const NONE: FrameTimer = {
  supported: false, status: 'UNVERIFIED', dropped: 0,
  begin() {}, end() {}, stamp: () => undefined, drain: () => 0, dispose() {},
};

/** Bytes the timer holds on the GPU: the query set, one frame of resolved marks and the readback pool. */
export const FRAME_TIMER_BYTES = FRAME_TIMER_RING * MARK_BYTES + MARK_BYTES + POOL * MARK_BYTES;

export function createFrameTimer(device: GPUDevice | null | undefined, ledger?: GpuLedger | null): FrameTimer {
  if (!device || !device.features.has('timestamp-query')) return NONE;
  if (ledger && !ledger.reserve('frame-timer', FRAME_TIMER_BYTES, 'core')) return NONE;
  const querySet = device.createQuerySet({ type: 'timestamp', count: FRAME_TIMER_RING * MARKS });
  // One frame of resolved marks, always at offset 0 (a resolve offset must be a multiple of 256): each frame's copy
  // into its readback buffer is encoded right after its resolve, so the next frame is free to overwrite it.
  const resolve = device.createBuffer({ size: MARK_BYTES, usage: 0x0200 | 0x0004 }); // QUERY_RESOLVE | COPY_SRC
  // The begin and end markers dispatch one invocation of nothing: a pass that does no work records no time.
  const marker = device.createComputePipeline({ layout: 'auto', compute: { module: device.createShaderModule({ code: '@compute @workgroup_size(1) fn main() {}' }), entryPoint: 'main' } });
  // Per ring slot: which serial it holds, how many marks were claimed and what each mark is.
  const slotSerial = new Float64Array(FRAME_TIMER_RING).fill(-1), slotMarks = new Uint8Array(FRAME_TIMER_RING);
  const kinds = new Uint8Array(FRAME_TIMER_RING * MARKS);
  // Resolved results, a ring of the same length.
  const frameMs = new Float64Array(FRAME_TIMER_RING), frameSerial = new Uint32Array(FRAME_TIMER_RING);
  const scopeMs = new Float64Array(FRAME_TIMER_RING * TIMER_SCOPES.length);
  let head = 0, count = 0, slot = -1, dropped = 0, disposed = false;

  const write = { querySet, beginningOfPassWriteIndex: 0 };
  const pass = { timestampWrites: write };
  // One descriptor per mark of a frame and per kind of pass, so several passes of one encoder can each carry theirs.
  const renderStamps = Array.from({ length: MARKS }, () => ({ querySet, endOfPassWriteIndex: 0 }));
  const computeStamps = Array.from({ length: MARKS }, () => ({ querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 0 }));
  /** Claims the next `n` queries of the frame, the last of them of `kind`; -1 when the frame is not open or is full. */
  function claim(kind: number, serial: number, n: number): number {
    if (slot < 0 || slotSerial[slot] !== serial) return -1;
    const at = slotMarks[slot], base = slot * MARKS;
    // The last query of a slot is kept for the end marker, and a frame is closed once it has one.
    if (at + n > (kind === END ? MARKS : MARKS - 1) || (at > 0 && kinds[base + at - 1] === END)) return -1;
    for (let i = 0; i < n - 1; i++) kinds[base + at + i] = START;
    kinds[base + at + n - 1] = kind;
    slotMarks[slot] = at + n;
    return at;
  }
  function mark(kind: number, serial: number): GPUCommandEncoder | null {
    const at = claim(kind, serial, 1);
    if (at < 0) return null;
    write.beginningOfPassWriteIndex = slot * MARKS + at;
    const encoder = device!.createCommandEncoder();
    const p = encoder.beginComputePass(pass);
    p.setPipeline(marker); p.dispatchWorkgroups(1); p.end();
    return encoder;
  }

  const pool = Array.from({ length: POOL }, () => {
    const buffer = device.createBuffer({ size: MARK_BYTES, usage: 0x0001 | 0x0008 }); // MAP_READ | COPY_DST
    const entry = { buffer, busy: false, slot: 0, serial: 0, marks: 0,
      mapped() {
        if (disposed) return;
        const n = entry.marks, at = entry.slot * MARKS;
        const t = new BigUint64Array(entry.buffer.getMappedRange(0, n * 8));
        const first = t[0], last = t[n - 1];
        // A marker that recorded nothing, or a clock a device reset rewound: such a frame has no meaning.
        if (first === 0n || last === 0n || last < first) dropped++;
        else {
          const w = (head + count) % FRAME_TIMER_RING;
          if (count < FRAME_TIMER_RING) count++; else head = (head + 1) % FRAME_TIMER_RING;
          const row = w * TIMER_SCOPES.length;
          scopeMs.fill(NaN, row, row + TIMER_SCOPES.length);
          let lo = first, hi = first;
          for (let k = 1; k < n; k++) {
            const v = t[k], kind = kinds[at + k];
            // A stamp whose pass was never begun, or did no work.
            if (v === 0n) continue;
            if (v < lo) lo = v;
            if (kind < TIMER_SCOPES.length) {
              // A scope stamped twice in one frame is the sum of its two stretches.
              const ms = v > hi ? Number(v - hi) / 1e6 : 0;
              scopeMs[row + kind] = Number.isNaN(scopeMs[row + kind]) ? ms : scopeMs[row + kind] + ms;
            }
            if (v > hi) hi = v;
          }
          frameMs[w] = Number(hi - lo) / 1e6;
          frameSerial[w] = entry.serial;
        }
        entry.buffer.unmap();
        entry.busy = false;
      },
      failed() { entry.busy = false; dropped++; },
    };
    return entry;
  });

  return {
    supported: true, status: 'timestamp-query',
    get dropped() { return dropped; },
    begin(serial) {
      if (disposed) return;
      slot = (slot + 1) % FRAME_TIMER_RING;
      slotSerial[slot] = serial; slotMarks[slot] = 0;
      const encoder = mark(BEGIN, serial);
      if (encoder) device.queue.submit([encoder.finish()]);
    },
    stamp(name, serial, compute = false) {
      if (disposed) return undefined;
      const at = claim(TIMER_SCOPES.indexOf(name), serial, compute ? 2 : 1);
      if (at < 0) { if (slot >= 0 && slotSerial[slot] === serial) dropped++; return undefined; }
      const index = slot * MARKS + at;
      if (!compute) { renderStamps[at].endOfPassWriteIndex = index; return renderStamps[at]; }
      computeStamps[at].beginningOfPassWriteIndex = index; computeStamps[at].endOfPassWriteIndex = index + 1;
      return computeStamps[at];
    },
    end(serial) {
      if (disposed) return;
      const encoder = mark(END, serial);
      if (!encoder) return;
      const free = pool.find(p => !p.busy), n = slotMarks[slot];
      if (!free) { device.queue.submit([encoder.finish()]); dropped++; return; }
      encoder.resolveQuerySet(querySet, slot * MARKS, n, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, free.buffer, 0, n * 8);
      device.queue.submit([encoder.finish()]);
      free.busy = true; free.slot = slot; free.serial = serial; free.marks = n;
      free.buffer.mapAsync(0x0001, 0, n * 8).then(free.mapped, free.failed);
    },
    drain(out, serials, scopes) {
      const n = Math.min(count, out.length, serials.length, scopes ? Math.floor(scopes.length / TIMER_SCOPES.length) : count);
      for (let i = 0; i < n; i++) {
        const r = (head + i) % FRAME_TIMER_RING;
        out[i] = frameMs[r]; serials[i] = frameSerial[r];
        if (scopes) for (let j = 0; j < TIMER_SCOPES.length; j++) scopes[i * TIMER_SCOPES.length + j] = scopeMs[r * TIMER_SCOPES.length + j];
      }
      head = (head + n) % FRAME_TIMER_RING; count -= n;
      return n;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      querySet.destroy(); resolve.destroy();
      for (const p of pool) p.buffer.destroy();
      ledger?.release('frame-timer');
    },
  };
}

/** Nearest-rank percentile of the first `n` values (sorts that prefix of `values` in place). NaN for n = 0. */
export function percentile(values: Float64Array, n: number, p: number): number {
  if (n <= 0) return NaN;
  const sorted = values.subarray(0, n).sort();
  return sorted[Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1))];
}
