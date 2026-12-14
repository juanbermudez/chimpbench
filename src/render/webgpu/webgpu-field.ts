// Time-sliced field window swap for the WebGPU scene.
//
// A field map is drawn as a window of detailed forest around the camera focus. When the focus leaves the window a new
// one is built, bound to its materials, compiled and only then shown. Each of those steps used to run to completion
// inside one frame. Here they advance a few milliseconds per frame, and the finished window is handed over once, to be
// committed on a single frame. The warm-up starts in a slice of its own, the frame after the binding ends: what it
// does before it first waits cannot be cut short, and it used to be added to the last binding step.
//
// Memory: the new window's GPU bytes are reserved before anything of it reaches the GPU. If they do not fit, the
// caller's evict() frees what it can and the reservation is tried once more. If the two windows can never be resident
// together under the cap, and the new one fits once the old one is gone, the caller's vacate() takes the window on
// screen off the GPU first: the new one is prepared when the frames that drew the old one have finished, and the
// caller keeps its last picture up meanwhile. In every other case the swap holds (the old window stays on screen)
// until the ledger has room. The previous window's row is released when the next one is handed over, and the ledger
// keeps counting it until the frames that drew it have finished.
import type { GpuLedger } from './ledger';

/** Per-frame slice in milliseconds: High and Smooth. */
export const FIELD_SWAP_BUDGET_MS = { high: 2.0, smooth: 1.0 } as const;

export interface FieldSwap<W> {
  /** A swap is under way (building, binding, compiling, or held for memory). */
  readonly pending: boolean;
  /** True while the swap waits for GPU memory. */
  readonly held: boolean;
  /** How many times the window on screen had to leave before the next one could be reserved. */
  readonly vacates: number;
  /** Origin of the window to build. A request for a different origin cancels the one in flight. */
  request(x: number, z: number): void;
  /** Advances the swap for at most `budgetMs`. Returns the finished window exactly once, on the frame to commit it. */
  step(budgetMs: number): W | null;
  cancel(): void;
  /** Registers a window that was built outside the swap (the first one), so its memory is counted. */
  adopt(win: W): void;
  /** Longest single slice so far, in milliseconds. A generator step cannot be interrupted, so this can exceed the budget. */
  readonly maxSliceMs: number;
  /** The longest single step of each phase so far, in milliseconds: the window's own build generator, the memory
   * reservation, the binding to this renderer's materials, and what the warm-up does before it first waits. Says
   * whose step it is that overruns a slice. */
  readonly longestStepMs: Readonly<{ build: number; reserve: number; mount: number; warm: number }>;
}

export interface FieldSwapOptions<W> {
  now?: () => number;
  /** GPU bytes a window will occupy. Default 0 (nothing reserved). */
  bytes?: (win: W) => number;
  /** A window's bytes have been reserved as row `row`: the caller ties the window's resources to it. */
  claimed?: (win: W, row: string) => void;
  /** Frees GPU memory that can be rebuilt (caches). Called once when the new window does not fit. */
  evict?: () => void;
  /**
   * Takes the window on screen off the GPU, now. Called when the next window cannot be resident beside it and fits
   * without it. The caller must create nothing else on the GPU until the next window is handed over: the room is
   * promised to it.
   */
  vacate?: () => void;
  /** Disposes a window that was built and will never be shown. */
  discard?: (win: W) => void;
}

export function createFieldSwap<W>(
  build: (x: number, z: number) => Generator<void, W, void>,
  mount: (win: W) => Generator<void, void, void>,
  warm: (win: W) => Promise<void>,
  ledger: GpuLedger | null,
  options: FieldSwapOptions<W> = {},
): FieldSwap<W> {
  const now = options.now ?? (() => performance.now());
  // 'bound': the binding is done and the warm-up starts with the next slice.
  type Phase = 'idle' | 'build' | 'reserve' | 'mount' | 'bound' | 'warm' | 'ready';
  let phase: Phase = 'idle', token = 0, rows = 0;
  let building: Generator<void, W, void> | null = null, mounting: Generator<void, void, void> | null = null;
  let win: W | null = null, row = '', shownRow = '';
  let tx = NaN, tz = NaN, held = false, evicted = false, heldUsed = -1, heldCap = 0, maxSliceMs = 0, vacates = 0;
  const longestStepMs = { build: 0, reserve: 0, mount: 0, warm: 0 };

  function drop() {
    token++;
    building?.return(undefined as never);
    mounting?.return();
    if (win !== null) {
      if (row) ledger?.release(row);
      options.discard?.(win);
    }
    building = mounting = null; win = null; row = ''; phase = 'idle'; held = evicted = false; heldUsed = -1; tx = tz = NaN;
  }
  /** Reserves the built window. False: it does not fit yet. */
  function reserve() {
    const bytes = options.bytes?.(win as W) ?? 0;
    if (!ledger || bytes <= 0) return true;
    // Tried again only when the ledger has moved since the last refusal.
    if (heldUsed >= 0 && ledger.used() >= heldUsed && ledger.capBytes === heldCap) return false;
    const name = `field-window#${rows + 1}`;
    // A claimed window is wholly additional. Plan the eviction before requesting
    // its row, rather than signalling a budget failure to the other producers.
    const attempt = () => (!options.claimed || ledger.used() + bytes <= ledger.capBytes) && ledger.reserve(name, bytes, 'env');
    let ok = attempt();
    if (!ok && !evicted && options.evict) { evicted = true; options.evict(); ok = attempt(); }
    if (!ok && options.vacate && shownRow) {
      // What stays counted once the frames in flight are done. Waiting is enough when the two windows fit then.
      const settled = ledger.used() - ledger.pending(), shown = ledger.rows().get(shownRow) ?? 0;
      if (shown > 0 && settled + bytes > ledger.capBytes && settled - shown + bytes <= ledger.capBytes) {
        options.vacate();
        ledger.release(shownRow);
        shownRow = ''; vacates++;
        ok = attempt();
      }
    }
    if (!ok) { held = true; heldUsed = ledger.used(); heldCap = ledger.capBytes; return false; }
    rows++; row = name; held = false; heldUsed = -1;
    options.claimed?.(win as W, name);
    return true;
  }

  return {
    get pending() { return phase !== 'idle'; },
    get held() { return held; },
    get vacates() { return vacates; },
    get maxSliceMs() { return maxSliceMs; },
    longestStepMs,
    request(x, z) {
      if (phase !== 'idle' && x === tx && z === tz) return;
      drop();
      tx = x; tz = z;
      building = build(x, z);
      phase = 'build';
    },
    step(budgetMs) {
      if (phase === 'idle' || phase === 'warm') return null;
      if (phase === 'ready') {
        const out = win as W;
        if (shownRow) ledger?.release(shownRow);
        shownRow = row;
        win = null; row = ''; phase = 'idle'; tx = tz = NaN; evicted = false;
        return out;
      }
      const start = now(), until = start + budgetMs;
      let t = start, last = false;
      while (t < until && !last) {
        const stepped = phase === 'bound' ? 'warm' : phase as 'build' | 'reserve' | 'mount';
        if (phase === 'build') {
          const r = building!.next();
          if (r.done) { win = r.value; building = null; phase = 'reserve'; }
        } else if (phase === 'reserve') {
          if (!reserve()) break;
          mounting = mount(win as W);
          phase = 'mount';
        } else if (phase === 'mount') {
          if (mounting!.next().done) { mounting = null; phase = 'bound'; last = true; }
        } else if (phase === 'bound') {
          phase = 'warm';
          const mine = token;
          // Compiling is asynchronous on the GPU process: nothing to slice, only to wait for. A failed compile still
          // shows the window; its programs then compile on first draw.
          const done = () => { if (mine === token && phase === 'warm') phase = 'ready'; };
          // Whatever warm does before it first waits runs here, alone in its slice, and is timed as the warm step.
          warm(win as W).then(done, done);
          last = true;
        } else break;
        const after = now();
        if (after - t > maxSliceMs) maxSliceMs = after - t;
        if (after - t > longestStepMs[stepped]) longestStepMs[stepped] = after - t;
        t = after;
      }
      return null;
    },
    cancel: drop,
    adopt(first) {
      const bytes = options.bytes?.(first) ?? 0;
      if (!ledger || bytes <= 0) return;
      const name = `field-window#${++rows}`;
      if (ledger.reserve(name, bytes, 'env')) { shownRow = name; options.claimed?.(first, name); }
    },
  };
}
