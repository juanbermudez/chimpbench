// GPU frame timer: one timestamp pair per frame serial (first command to last), plus a start mark for each pass that
// is timed on its own. Results come back through mapped buffers some frames later; nothing in a frame waits on them.
//
// A mark is an empty compute pass that writes one timestamp at its start, submitted on its own. Command buffers run in
// submission order, so the difference between two marks is the GPU time of everything submitted between them. A scope
// runs from its mark to the next mark of the same serial.
//
// Without the timestamp-query feature there is no GPU clock: `supported` is false, every call is a no-op and the
// status reads UNVERIFIED. Wall-clock numbers must not be reported as GPU percentiles in that case.
import type { GpuLedger } from './ledger';

export const TIMER_SCOPES = ['skin', 'taau', 'exposure', 'bloom', 'present'] as const;
export type TimerScope = (typeof TIMER_SCOPES)[number];
/** Frames kept: both the GPU query ring and the resolved results. */
export const FRAME_TIMER_RING = 240;
/** Timestamps per serial: begin, end and up to six scope starts. */
const MARKS = 8, MARK_BYTES = MARKS * 8, POOL = 4, BEGIN = 254, END = 255;

export interface FrameTimer {
  /** False without timestamp-query: GPU percentiles are UNVERIFIED. */
  readonly supported: boolean;
  readonly status: 'timestamp-query' | 'UNVERIFIED';
  /** Before the first pass of the serial. */
  begin(serial: number): void;
  /** After the last pass of the serial. Starts the readback; never waits for it. */
  end(serial: number): void;
  /** The passes from here to the next mark of this serial are `name`. */
  scope(name: TimerScope, serial: number): void;
  /**
   * Copies resolved whole-frame ranges, oldest first, into `out` (ms) and `serials`; returns how many. Each result is
   * handed out once. With `scopes` (5 per frame, in TIMER_SCOPES order) the per-scope ms too, NaN where unmarked.
   */
  drain(out: Float64Array, serials: Uint32Array, scopes?: Float64Array): number;
  /** Frames whose timing was lost: no free readback buffer, a rewound clock, or a mark past the eighth. */
  readonly dropped: number;
  dispose(): void;
}

const NONE: FrameTimer = {
  supported: false, status: 'UNVERIFIED', dropped: 0,
  begin() {}, end() {}, scope() {}, drain: () => 0, dispose() {},
};

/** Bytes the timer holds on the GPU: the query set, its resolve buffer and the readback pool. */
export const FRAME_TIMER_BYTES = FRAME_TIMER_RING * MARK_BYTES * 2 + POOL * MARK_BYTES;

export function createFrameTimer(device: GPUDevice | null | undefined, ledger?: GpuLedger | null): FrameTimer {
  if (!device || !device.features.has('timestamp-query')) return NONE;
  if (ledger && !ledger.reserve('frame-timer', FRAME_TIMER_BYTES, 'core')) return NONE;
  const querySet = device.createQuerySet({ type: 'timestamp', count: FRAME_TIMER_RING * MARKS });
  const resolve = device.createBuffer({ size: FRAME_TIMER_RING * MARK_BYTES, usage: 0x0200 | 0x0004 }); // QUERY_RESOLVE | COPY_SRC
  // Per ring slot: which serial it holds, how many marks were written and what each mark is.
  const slotSerial = new Float64Array(FRAME_TIMER_RING).fill(-1), slotMarks = new Uint8Array(FRAME_TIMER_RING);
  const kinds = new Uint8Array(FRAME_TIMER_RING * MARKS);
  // Resolved results, a ring of the same length.
  const frameMs = new Float64Array(FRAME_TIMER_RING), frameSerial = new Uint32Array(FRAME_TIMER_RING);
  const scopeMs = new Float64Array(FRAME_TIMER_RING * TIMER_SCOPES.length);
  let head = 0, count = 0, slot = -1, dropped = 0, disposed = false;

  const write = { querySet, beginningOfPassWriteIndex: 0 };
  const pass = { timestampWrites: write };
  function mark(kind: number, serial: number): GPUCommandEncoder | null {
    if (slot < 0 || slotSerial[slot] !== serial) return null;
    const n = slotMarks[slot];
    // The last query of a slot is kept for the end mark, and a frame is closed once it has one.
    if (n >= (kind === END ? MARKS : MARKS - 1) || (n > 0 && kinds[slot * MARKS + n - 1] === END)) return null;
    kinds[slot * MARKS + n] = kind;
    slotMarks[slot] = n + 1;
    write.beginningOfPassWriteIndex = slot * MARKS + n;
    const encoder = device!.createCommandEncoder();
    encoder.beginComputePass(pass).end();
    return encoder;
  }

  const pool = Array.from({ length: POOL }, () => {
    const buffer = device.createBuffer({ size: MARK_BYTES, usage: 0x0001 | 0x0008 }); // MAP_READ | COPY_DST
    const entry = { buffer, busy: false, slot: 0, serial: 0, marks: 0,
      mapped() {
        if (disposed) return;
        const t = new BigUint64Array(entry.buffer.getMappedRange());
        const n = entry.marks, at = entry.slot * MARKS, last = t[n - 1], first = t[0];
        // A device reset can rewind the clock: such a frame has no meaning.
        if (last < first) dropped++;
        else {
          const w = (head + count) % FRAME_TIMER_RING;
          if (count < FRAME_TIMER_RING) count++; else head = (head + 1) % FRAME_TIMER_RING;
          frameMs[w] = Number(last - first) / 1e6;
          frameSerial[w] = entry.serial;
          const row = w * TIMER_SCOPES.length;
          scopeMs.fill(NaN, row, row + TIMER_SCOPES.length);
          // A scope marked twice in one frame is the sum of its two stretches.
          for (let k = 1; k < n - 1; k++) {
            const j = row + kinds[at + k], ms = Number(t[k + 1] - t[k]) / 1e6;
            scopeMs[j] = Number.isNaN(scopeMs[j]) ? ms : scopeMs[j] + ms;
          }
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
    scope(name, serial) {
      if (disposed) return;
      const encoder = mark(TIMER_SCOPES.indexOf(name), serial);
      if (encoder) device.queue.submit([encoder.finish()]);
      else if (slot >= 0 && slotSerial[slot] === serial) dropped++;
    },
    end(serial) {
      if (disposed) return;
      const encoder = mark(END, serial);
      if (!encoder) return;
      const free = pool.find(p => !p.busy), n = slotMarks[slot];
      if (!free) { device.queue.submit([encoder.finish()]); dropped++; return; }
      encoder.resolveQuerySet(querySet, slot * MARKS, n, resolve, slot * MARK_BYTES);
      encoder.copyBufferToBuffer(resolve, slot * MARK_BYTES, free.buffer, 0, n * 8);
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
