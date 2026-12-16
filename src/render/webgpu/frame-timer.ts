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
//  - the busy time is the union of the passes' stretches: a pass runs from its start to its end, and one stamped at
//    its end alone is taken to start where the pass that ended before it ended (its true start cannot be told),
//  - passes are walked by the time they ended. Each is charged the part of its stretch that no pass ending before it
//    covers. Work that overlaps earlier work is free, so the scopes of a frame add up to its busy time and never to
//    more than the frame,
//  - what is left of the span is the gap: the GPU had nothing stamped to run. Between two submissions of one frame
//    that is the time the CPU took to hand over the next one. A stretch a later-ending pass covers is no gap.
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
/** A readback: its map is on its way, has come back, or was refused. */
const WAITING = 0, MAPPED = 1, FAILED = 2;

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
  /** Per-cause breakdown of `dropped` (additive read-only counters, zero per-frame allocations). */
  readonly droppedBy?: Readonly<{ span: number; noOpen: number; short: number; poolFull: number; mapFail: number }>;
  /** Copies the serials of the frames dropped since the last call into `out`, oldest first (the last 64 at most); returns how many. */
  drainDropped(out: Uint32Array): number;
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
  supported: false, status: 'UNVERIFIED', dropped: 0,
  droppedBy: { span: 0, noOpen: 0, short: 0, poolFull: 0, mapFail: 0 },
  last: { serial: -1, marks: 0, kinds: new Uint8Array(0), at: new Float64Array(0) },
  begin() {}, end() {}, stamp: () => undefined, drain: () => 0, drainDropped: () => 0, dispose() {},
};

/** Bytes the timer holds on the GPU: the query set, one frame of resolved marks and the readback pool. */
export const FRAME_TIMER_BYTES = SLOTS * MARK_BYTES + MARK_BYTES + POOL * MARK_BYTES;
export function frameTimerBytes(poolSize = POOL): number {
  return SLOTS * MARK_BYTES + MARK_BYTES + Math.max(1, Math.floor(poolSize)) * MARK_BYTES;
}

export function createFrameTimer(device: GPUDevice | null | undefined, ledger?: GpuLedger | null, poolSize = POOL): FrameTimer {
  if (!device || !device.features.has('timestamp-query')) return NONE;
  const poolCount = Math.max(1, Math.floor(poolSize));
  if (ledger && !ledger.reserve('frame-timer', frameTimerBytes(poolCount), 'core')) return NONE;
  const make = (descriptor: GPUBufferDescriptor) => (ledger ? ledger.within('frame-timer', 'core', () => device.createBuffer(descriptor)) : device.createBuffer(descriptor));
  // Everything the timer holds on the GPU is made here, before anything else. A device that refuses one of them
  // throws: what was made up to there is destroyed and the row given back, since no timer is returned to dispose of.
  const made: { destroy(): void }[] = [], readbacks: GPUBuffer[] = [];
  let querySet: GPUQuerySet, resolve: GPUBuffer;
  try {
    made.push(querySet = device.createQuerySet({ type: 'timestamp', count: SLOTS * MARKS }));
    // One frame of resolved marks, always at offset 0 (a resolve offset must be a multiple of 256): each frame's copy
    // into its readback buffer is encoded right after its resolve, so the next frame is free to overwrite it.
    made.push(resolve = make({ size: MARK_BYTES, usage: 0x0200 | 0x0004 })); // QUERY_RESOLVE | COPY_SRC
    for (let i = 0; i < poolCount; i++) { const buffer = make({ size: MARK_BYTES, usage: 0x0001 | 0x0008 }); made.push(buffer); readbacks.push(buffer); } // MAP_READ | COPY_DST
  } catch (error) {
    for (const object of made) object.destroy();
    ledger?.release('frame-timer');
    throw error;
  }
  // The open slot: which serial it holds, how many marks were claimed, what each mark is, and whether a pass went
  // without.
  const kinds = new Uint8Array(MARKS);
  let slot = -1, open = -1, marks = 0, short = false;
  // Resolved results.
  const frames = createTimerFrames(FRAME_TIMER_RING);
  let head = 0, count = 0, dropped = 0, disposed = false, epoch = -1;
  const last = { serial: -1, marks: 0, kinds: new Uint8Array(MARKS), at: new Float64Array(MARKS) };
  // Start of the last frame that was read. A mark from before it is not this frame's: it is what a pass that did no
  // work left untouched in a query an older frame wrote.
  let floor = 0;
  // Readbacks are read in the order their frames were submitted, whatever order their maps come back in: the floor
  // is the frame before, so a frame read ahead of an older one would put the older one's marks below it, and that
  // frame would be taken for a clock that went back. `sent` numbers the readbacks, `due` is the next one to read.
  let sent = 0, due = 0;
  // Which frames were dropped, for whoever keeps a record by serial (drainDropped), and per-cause counters.
  const lost = new Uint32Array(SLOTS);
  const droppedBy = { span: 0, noOpen: 0, short: 0, poolFull: 0, mapFail: 0 };
  let lostHead = 0, lostCount = 0;
  function drop(serial: number, cause: keyof typeof droppedBy) {
    dropped++;
    droppedBy[cause]++;
    lost[(lostHead + lostCount) % SLOTS] = serial;
    if (lostCount < SLOTS) lostCount++; else lostHead = (lostHead + 1) % SLOTS;
  }

  // One descriptor per mark of a frame and per kind of stamp, so several passes of one encoder can each carry theirs.
  const ends = Array.from({ length: MARKS }, () => ({ querySet, endOfPassWriteIndex: 0 }));
  const pairs = Array.from({ length: MARKS }, () => ({ querySet, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 0 }));
  // Scratch of one resolve: the passes of the frame, and the order they ended in.
  const begun = new Float64Array(MARKS), ended = new Float64Array(MARKS), scope = new Uint8Array(MARKS), order = new Uint8Array(MARKS);
  // The stretches covered so far while a frame's passes are walked: apart from each other, in order.
  const coverLo = new Float64Array(MARKS), coverHi = new Float64Array(MARKS);

  const pool = readbacks.map(buffer => {
    const entry = { buffer, busy: false, serial: 0, marks: 0, kinds: new Uint8Array(MARKS), order: 0, state: WAITING,
      mapped() { entry.state = MAPPED; settle(); },
      failed() { entry.state = FAILED; settle(); },
      /** The mapped marks become the frame's result, or the frame is dropped. */
      read() {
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
          drop(entry.serial, hi === 0 || !opened ? 'noOpen' : 'span');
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
          let before = lo, busy = 0, covered = 0;
          for (let i = 0; i < passes; i++) {
            const p = order[i], end = ended[p];
            // A pass stamped at its end alone starts where the pass that ended before it ended.
            const start = begun[p] > 0 && begun[p] <= end ? begun[p] : before;
            // What of [start, end] no earlier-ending pass covers. Every stretch covered so far ends at or before
            // `end`, so the ones this pass reaches are the last ones, and it joins them into one.
            let own = end - start, from = start;
            while (covered > 0 && coverHi[covered - 1] >= start) {
              covered--;
              own -= coverHi[covered] - Math.max(coverLo[covered], start);
              if (coverLo[covered] < from) from = coverLo[covered];
            }
            coverLo[covered] = from; coverHi[covered] = end; covered++;
            // A scope stamped twice in one frame is the sum of its stretches.
            const added = own / 1e6, cell = row + scope[p];
            frames.scopes[cell] = Number.isNaN(frames.scopes[cell]) ? added : frames.scopes[cell] + added;
            busy += added;
            before = end;
          }
          frames.serial[w] = entry.serial; frames.ms[w] = (hi - lo) / 1e6; frames.busy[w] = busy;
          frames.start[w] = (lo - epoch) / 1e6; frames.end[w] = (hi - epoch) / 1e6;
        }
        entry.buffer.unmap();
      },
    };
    return entry;
  });
  /**
   * Reads every readback that is due: the oldest one submitted, while its map has come back. One whose map failed is
   * dropped and the next is due. One that came back ahead of an older one stays mapped until that one has settled.
   */
  function settle() {
    if (disposed) return;
    for (let entry = oldest(); entry && entry.state !== WAITING; entry = oldest()) {
      if (entry.state === MAPPED) entry.read(); else drop(entry.serial, 'mapFail');
      entry.busy = false;
      due++;
    }
  }
  /** The readback that is due, if there is one. */
  function oldest() {
    for (let i = 0; i < pool.length; i++) if (pool[i].busy && pool[i].order === due) return pool[i];
    return null;
  }

  return {
    supported: true, status: 'timestamp-query', last, droppedBy,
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
      // A pass went without its mark, or all readbacks are still on their way: this frame is not measured.
      if (!free) { drop(serial, short ? 'short' : 'poolFull'); return; }
      const encoder = device.createCommandEncoder();
      encoder.resolveQuerySet(querySet, slot * MARKS, n, resolve, 0);
      encoder.copyBufferToBuffer(resolve, 0, free.buffer, 0, n * 8);
      device.queue.submit([encoder.finish()]);
      free.busy = true; free.serial = serial; free.marks = n; free.kinds.set(kinds); free.order = sent++; free.state = WAITING;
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
    drainDropped(out) {
      const n = Math.min(lostCount, out.length);
      for (let i = 0; i < n; i++) out[i] = lost[(lostHead + i) % SLOTS];
      lostHead = (lostHead + n) % SLOTS; lostCount -= n;
      return n;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const object of made) object.destroy();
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

// ---------------------------------------------------------------------------------------------------------------
// A probe's record of GPU frames: every timed frame handed over between start() and stop(), by serial.

/** What a record holds of one kind of frame: handed over, timed, and lost by the timer. */
export interface GpuLogCount { opened: number; timed: number; dropped: number }
export interface GpuLogResult {
  status: FrameTimer['status'];
  /** The record's serials: the first handed over after start(), and the last before stop(). */
  from: number; to: number;
  /** Frames of the record: handed over, timed, and dropped by the timer. `by` has the same for each kind of frame. */
  opened: number; timed: number; dropped: number;
  by: Record<string, GpuLogCount>;
  /** Serials that had neither come back nor been dropped when stop() gave up waiting. Empty when the record is whole. */
  unresolved: number[];
  /** The timed frames, in the order they came back. */
  serial: number[]; tier: string[]; kind: string[]; ms: number[]; busy: number[]; cpu: number[];
  scopes: Record<TimerScope, number[]>;
}
export interface GpuLog {
  /** Opens a record whose first frame is `from`. A record that is still closing goes on to its own end. */
  start(from: number): void;
  /**
   * Closes the record at serial `to`, the last frame handed over, and waits for its frames. The first call fixes
   * the record; every later call returns the same result until the next start(). Null when nothing was started.
   */
  stop(to: number): Promise<GpuLogResult | null>;
  /** A timed frame was handed over. */
  opened(serial: number, kind: string, tier: string): void;
  /** Its time came back: `scopes` holds TIMER_SCOPES.length values from `at`. */
  frame(serial: number, ms: number, busy: number, cpu: number, scopes: Float64Array, at: number): void;
  /** The timer dropped it. */
  lost(serial: number): void;
}
export interface GpuLogOptions {
  status: FrameTimer['status'];
  /** Brings in what has come back since the last call: frame() for each timed frame, lost() for each dropped one. */
  collect(): void;
  /** Resolves when the GPU has finished everything handed over so far. */
  fence(): Promise<unknown>;
  /** Waits between two looks at what has come back. Default: a timer. */
  wait?(ms: number): Promise<void>;
}
/** stop() looks this many times, GPU_LOG_WAIT_MS apart, before it reports what has not come back as unresolved. */
export const GPU_LOG_WAITS = 25, GPU_LOG_WAIT_MS = 10;

/**
 * Frames are counted by serial, in the record whose serials they are: a frame handed over after stop(), or dropped
 * by the timer for a reason that has nothing to do with the record, changes nothing in it. A record with no frame
 * of its own reads 0 handed over, 0 timed, 0 dropped whatever else is submitted.
 */
export function createGpuLog(options: GpuLogOptions): GpuLog {
  type Sent = { kind: string; tier: string };
  type Rec = { result: GpuLogResult; waiting: Map<number, Sent> };
  const wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  // The record frames are being handed over into, the ones that wait for their last frames, and what stop() returned.
  let open: Rec | null = null, last: Promise<GpuLogResult | null> | null = null;
  const closing: Rec[] = [];
  /** The record `serial` is waiting in, if any. */
  function recordOf(serial: number): Rec | null {
    if (open?.waiting.has(serial)) return open;
    for (const rec of closing) if (rec.waiting.has(serial)) return rec;
    return null;
  }
  return {
    start(from) {
      const scopes = Object.fromEntries(TIMER_SCOPES.map(name => [name, [] as number[]])) as Record<TimerScope, number[]>;
      open = { waiting: new Map(), result: { status: options.status, from, to: Infinity, opened: 0, timed: 0, dropped: 0, by: {}, unresolved: [],
        serial: [], tier: [], kind: [], ms: [], busy: [], cpu: [], scopes } };
      last = null;
    },
    stop(to) {
      if (last) return last;
      const rec = open;
      if (!rec) return Promise.resolve(null);
      open = null;
      rec.result.to = to;
      closing.push(rec);
      return last = (async () => {
        await options.fence();
        options.collect();
        // The readbacks land a little after the work they read.
        for (let waits = 0; waits < GPU_LOG_WAITS && rec.waiting.size > 0; waits++) {
          await wait(GPU_LOG_WAIT_MS);
          options.collect();
        }
        closing.splice(closing.indexOf(rec), 1);
        rec.result.unresolved = [...rec.waiting.keys()];
        return rec.result;
      })();
    },
    opened(serial, kind, tier) {
      if (!open || serial < open.result.from) return;
      open.waiting.set(serial, { kind, tier });
      open.result.opened++;
      (open.result.by[kind] ??= { opened: 0, timed: 0, dropped: 0 }).opened++;
    },
    frame(serial, ms, busy, cpu, scopes, at) {
      const rec = recordOf(serial);
      if (!rec) return;
      const r = rec.result, sent = rec.waiting.get(serial)!;
      rec.waiting.delete(serial);
      r.timed++; r.by[sent.kind].timed++;
      r.serial.push(serial); r.tier.push(sent.tier); r.kind.push(sent.kind); r.ms.push(ms); r.busy.push(busy); r.cpu.push(cpu);
      for (let j = 0; j < TIMER_SCOPES.length; j++) r.scopes[TIMER_SCOPES[j]].push(scopes[at + j]);
    },
    lost(serial) {
      const rec = recordOf(serial);
      if (!rec) return;
      const sent = rec.waiting.get(serial)!;
      rec.waiting.delete(serial);
      rec.result.dropped++; rec.result.by[sent.kind].dropped++;
    },
  };
}
