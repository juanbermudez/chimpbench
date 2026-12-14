// GPU frame timer: for each frame serial, the GPU time from the start of its first pass to the end of its last, how
// much of that the GPU spent in passes, and the time of each group of passes (a scope). Results come back through
// mapped buffers some frames later; nothing in a frame waits on them.
//
// The timer submits no pass of its own. Every mark rides on a pass the frame draws anyway (stamp), so a frame begins
// with its first real GPU work. A marker pass submitted ahead of the frame would run at once, while the CPU is still
// encoding the frame's commands, and that wait would be counted as GPU time.
//
// What a timestamp means depends on the GPU. A tile-based one (Apple's) runs the vertex work of every render pass
// early, pixel work and compute work side by side, and passes that do not depend on each other in any order.
// Measured on it:
//  - a pass with no draw and no dispatch records nothing: its queries keep what an older frame left in them,
//  - the start of a render pass is the start of its vertex work, long before its pixels,
//  - a compute pass starts when everything it reads is finished, and ends when it really ends,
//  - a render pass ends when its last pixel is written, which is after everything it reads.
// So a pass is stamped at both ends where its start means something (a frame's first passes, and compute passes) and
// at its end alone otherwise, and marks are never assumed to come back in the order they were encoded:
//  - the frame is the span from its earliest mark to its latest,
//  - passes are walked by the time they ended. Each is charged the time it added after everything that ended before
//    it, counted from its own start when that is known and later. Work that overlaps earlier work is free, so the
//    scopes of a frame add up to its busy time and never to more than the frame,
//  - what is left of the span is the gap: the GPU had nothing stamped to run. Between two submissions of one frame
//    that is the time the CPU took to hand over the next one.
//
// Without the timestamp-query feature there is no GPU clock: `supported` is false, every call is a no-op and the
// status reads UNVERIFIED. Wall-clock numbers must not be reported as GPU percentiles in that case.
import type { GpuLedger } from './ledger';

/**
 * env: the environment's compute passes. shadow: shadow maps. scene: the scene slot. skin: the creature layer's own
 * GPU work. The last four are the post chain.
 */
export const TIMER_SCOPES = ['env', 'shadow', 'scene', 'skin', 'taau', 'exposure', 'bloom', 'present'] as const;
export type TimerScope = (typeof TIMER_SCOPES)[number];
/** The post chain's scopes: their sum per frame is what the post budget is held to. */
export const POST_SCOPES: readonly TimerScope[] = ['taau', 'exposure', 'bloom', 'present'];
/** Resolved frames kept until they are drained. */
export const FRAME_TIMER_RING = 240;
/** Timestamps a frame may claim (two for a pass stamped at both ends), and frames whose queries exist at once. */
export const FRAME_TIMER_MARKS = 64;
/** What a mark is when it is the start of a pass (its end is the next mark): FrameTimer.last. */
export const TIMER_START = 255;
const MARKS = FRAME_TIMER_MARKS, SLOTS = 64, MARK_BYTES = MARKS * 8, POOL = 4, START = TIMER_START;
/** A span longer than this is a stall or a clock that was reset, not a frame time: the frame is counted as dropped. */
const LONGEST_NS = 1e9;

/** Resolved frames, as parallel arrays: createTimerFrames makes them, FrameTimer.drain fills them. */
export interface TimerFrames {
  readonly serial: Uint32Array;
  /** First mark to last, in ms. */
  readonly ms: Float64Array;
  /** The part of it spent in stamped passes, in ms. `ms - busy` is the gap. */
  readonly busy: Float64Array;
  /** First and last mark on the GPU's clock, in ms from the timer's first mark: frames of one timer can be compared. */
  readonly start: Float64Array;
  readonly end: Float64Array;
  /** TIMER_SCOPES.length values per frame, in ms; NaN where the frame stamped nothing of that scope. */
  readonly scopes: Float64Array;
}
export function createTimerFrames(capacity: number): TimerFrames {
  return {
    serial: new Uint32Array(capacity), ms: new Float64Array(capacity), busy: new Float64Array(capacity),
    start: new Float64Array(capacity), end: new Float64Array(capacity), scopes: new Float64Array(capacity * TIMER_SCOPES.length),
  };
}

export interface FrameTimer {
  /** False without timestamp-query: GPU percentiles are UNVERIFIED. */
  readonly supported: boolean;
  readonly status: 'timestamp-query' | 'UNVERIFIED';
  /** Opens the serial for marks. Submits nothing. */
  begin(serial: number): void;
  /** After the last pass of the serial has been submitted. Starts the readback; never waits for it. */
  end(serial: number): void;
  /**
   * Times the pass the caller is about to begin as part of `name`: put the result in that pass descriptor's
   * `timestampWrites`. `both` stamps the start of the pass as well as its end: for a compute pass, and for a render
   * pass that may be the first work of the frame. Stamp the last pass of a scope that spans several.
   * Undefined without the feature, for a serial that is not open, or when the frame has no mark left: begin the pass
   * without.
   */
  stamp(name: TimerScope, serial: number, both?: boolean): GPURenderPassTimestampWrites | undefined;
  /** Copies resolved frames, oldest first, into `out`; returns how many. Each result is handed out once. */
  drain(out: TimerFrames): number;
  /**
   * Frames that were opened and stamped and whose timing was lost: no free readback buffer, more passes than marks,
   * no mark of its own, no start (its first work was stamped at the end only), or a span past one second.
   */
  readonly dropped: number;
  /**
   * Probe: the marks of the frame that resolved last, in the order its passes were encoded. `kinds` says what each
   * is: a TIMER_SCOPES index for the end of a pass, TIMER_START for the start of the pass whose end follows. `at` is
   * when, in ms from the frame's first mark (NaN for a pass that did no work). Shows where in a frame the GPU had
   * nothing to run.
   */
  readonly last: Readonly<{ serial: number; marks: number; kinds: Uint8Array; at: Float64Array }>;
  dispose(): void;
}

const NONE: FrameTimer = {
  supported: false, status: 'UNVERIFIED', dropped: 0, last: { serial: -1, marks: 0, kinds: new Uint8Array(0), at: new Float64Array(0) },
  begin() {}, end() {}, stamp: () => undefined, drain: () => 0, dispose() {},
};

/** Bytes the timer holds on the GPU: the query set, one frame of resolved marks and the readback pool. */
export const FRAME_TIMER_BYTES = SLOTS * MARK_BYTES + MARK_BYTES + POOL * MARK_BYTES;

export function createFrameTimer(device: GPUDevice | null | undefined, ledger?: GpuLedger | null): FrameTimer {
  if (!device || !device.features.has('timestamp-query')) return NONE;
  if (ledger && !ledger.reserve('frame-timer', FRAME_TIMER_BYTES, 'core')) return NONE;
  const querySet = device.createQuerySet({ type: 'timestamp', count: SLOTS * MARKS });
  // One frame of resolved marks, always at offset 0 (a resolve offset must be a multiple of 256): each frame's copy
  // into its readback buffer is encoded right after its resolve, so the next frame is free to overwrite it.
  const make = (descriptor: GPUBufferDescriptor) => (ledger ? ledger.within('frame-timer', 'core', () => device.createBuffer(descriptor)) : device.createBuffer(descriptor));
  const resolve = make({ size: MARK_BYTES, usage: 0x0200 | 0x0004 }); // QUERY_RESOLVE | COPY_SRC
  // The open slot: which serial it holds, how many marks were claimed, what each mark is, and whether a pass went
  // without.
  const kinds = new Uint8Array(MARKS);
  let slot = -1, open = -1, marks = 0, short = false;
  // Resolved results.
  const frames = createTimerFrames(FRAME_TIMER_RING);
  let head = 0, count = 0, dropped = 0, disposed = false, epoch = -1;
  const last = { serial: -1, marks: 0, kinds: new Uint8Array(MARKS), at: new Float64Array(MARKS) };
  // Start of the last frame that resolved. A mark from before it is not this frame's: it is what a pass that did no
  // work left untouched in a query an older frame wrote.
  let floor = 0;

  // One descriptor per mark of a frame and per kind of stamp, so several passes of one encoder can each carry theirs.
  const ends = Array.from({ length: MARKS }, () => ({ querySet, endOfPassWriteIndex: 0 }));
  const pairs = Array.from({ length: MARKS }, () => ({ querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 0 }));
  // Scratch of one resolve: the passes of the frame, and the order they ended in.
  const begun = new Float64Array(MARKS), ended = new Float64Array(MARKS), scope = new Uint8Array(MARKS), order = new Uint8Array(MARKS);

  const pool = Array.from({ length: POOL }, () => {
    const buffer = make({ size: MARK_BYTES, usage: 0x0001 | 0x0008 }); // MAP_READ | COPY_DST
    const entry = { buffer, busy: false, serial: 0, marks: 0, kinds: new Uint8Array(MARKS),
      mapped() {
        if (disposed) return;
        const n = entry.marks;
        // Nanoseconds as two words each: a double holds them exactly, and no BigInt is made per mark.
        const words = new Uint32Array(entry.buffer.getMappedRange(0, n * 8));
        const at = (k: number) => words[k * 2 + 1] * 4294967296 + words[k * 2];
        let lo = Infinity, hi = 0, passes = 0, any = false, opened = false;
        for (let k = 0; k < n; k++) {
          const v = at(k);
          if (v > 0) any = true;
          if (v <= floor) continue;
          // The frame starts at its earliest mark, and only the start of a pass says when work began.
          if (v < lo) { lo = v; opened = entry.kinds[k] === START; }
          else if (v === lo && entry.kinds[k] === START) opened = true;
          if (v > hi) hi = v;
          if (entry.kinds[k] === START) continue;
          // A pass that recorded its end did its work. Its start counts when it was stamped and is this frame's.
          const b = k > 0 && entry.kinds[k - 1] === START ? at(k - 1) : 0;
          begun[passes] = b > floor ? b : 0; ended[passes] = v; scope[passes] = entry.kinds[k];
          // Insertion by end time: a frame has a few dozen passes at most.
          let i = passes++;
          for (; i > 0 && ended[order[i - 1]] > v; i--) order[i] = order[i - 1];
          order[i] = passes - 1;
        }
        if (hi === 0 || !opened || hi - lo > LONGEST_NS) {
          dropped++;
          // Marks, and none of them after the last frame: the clock went back (a device reset). Start over from it.
          if (any) floor = 0;
        } else {
          last.serial = entry.serial; last.marks = n; last.kinds.set(entry.kinds);
          for (let k = 0; k < n; k++) { const v = at(k); last.at[k] = v > floor ? (v - lo) / 1e6 : NaN; }
          floor = lo;
          if (epoch < 0) epoch = lo;
          const w = (head + count) % FRAME_TIMER_RING;
          if (count < FRAME_TIMER_RING) count++; else head = (head + 1) % FRAME_TIMER_RING;
          const row = w * TIMER_SCOPES.length;
          frames.scopes.fill(NaN, row, row + TIMER_SCOPES.length);
          let done = lo, busy = 0;
          for (let i = 0; i < passes; i++) {
            const p = order[i];
            if (begun[p] > done) done = begun[p];
            // A scope stamped twice in one frame is the sum of its stretches.
            const added = ended[p] > done ? (ended[p] - done) / 1e6 : 0, cell = row + scope[p];
            frames.scopes[cell] = Number.isNaN(frames.scopes[cell]) ? added : frames.scopes[cell] + added;
            busy += added;
            if (ended[p] > done) done = ended[p];
          }
          frames.serial[w] = entry.serial; frames.ms[w] = (hi - lo) / 1e6; frames.busy[w] = busy;
          frames.start[w] = (lo - epoch) / 1e6; frames.end[w] = (hi - epoch) / 1e6;
        }
        entry.buffer.unmap();
        entry.busy = false;
      },
      failed() { entry.busy = false; dropped++; },
    };
    return entry;
  });

  return {
    supported: true, status: 'timestamp-query', last,
    get dropped() { return dropped; },
    begin(serial) {
      if (disposed) return;
      slot = (slot + 1) % SLOTS;
      open = serial; marks = 0; short = false;
    },
    stamp(name, serial, both = false) {
      if (disposed || serial !== open) return undefined;
      const n = both ? 2 : 1, at = marks;
      if (at + n > MARKS) { short = true; return undefined; }
      if (both) kinds[at] = START;
      kinds[at + n - 1] = TIMER_SCOPES.indexOf(name);
      marks = at + n;
      const index = slot * MARKS + at;
      if (!both) { ends[at].endOfPassWriteIndex = index; return ends[at]; }
      pairs[at].beginningOfPassWriteIndex = index; pairs[at].endOfPassWriteIndex = index + 1;
      return pairs[at];
    },
    end(serial) {
      if (disposed || serial !== open) return;
      open = -1;
      // A frame that stamped nothing has nothing to measure.
      if (marks === 0) return;
      const free = short ? undefined : pool.find(p => !p.busy), n = marks;
      // A pass went without its mark, or four readbacks are still on their way: this frame is not measured.
      if (!free) { dropped++; return; }
      const encoder = device.createCommandEncoder();
      encoder.resolveQuerySet(querySet, slot * MARKS, n, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, free.buffer, 0, n * 8);
      device.queue.submit([encoder.finish()]);
      free.busy = true; free.serial = serial; free.marks = n; free.kinds.set(kinds);
      free.buffer.mapAsync(0x0001, 0, n * 8).then(free.mapped, free.failed);
    },
    drain(out) {
      const n = Math.min(count, out.serial.length), S = TIMER_SCOPES.length;
      for (let i = 0; i < n; i++) {
        const r = (head + i) % FRAME_TIMER_RING;
        out.serial[i] = frames.serial[r]; out.ms[i] = frames.ms[r]; out.busy[i] = frames.busy[r];
        out.start[i] = frames.start[r]; out.end[i] = frames.end[r];
        for (let j = 0; j < S; j++) out.scopes[i * S + j] = frames.scopes[r * S + j];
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
