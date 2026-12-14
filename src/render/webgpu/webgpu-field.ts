// Time-sliced field window swap for the WebGPU scene.
//
// A field map is drawn as a window of detailed forest around the camera focus. When the focus leaves the window a new
// one is built, bound to its materials, compiled and only then shown. Each of those steps used to run to completion
// inside one frame. Here they advance a few milliseconds per frame, and the finished window is handed over once, to be
// committed on a single frame.
//
// Memory: the new window's GPU bytes are reserved before anything of it reaches the GPU. If they do not fit, the
// caller's evict() frees what it can and the reservation is tried once more; after that the swap holds (the old window
// stays on screen) until the ledger has room. The previous window's row is released when the next one is handed over,
// and the ledger keeps counting it until the frames that drew it have finished.
import type { GpuLedger } from './ledger';

/** Per-frame slice in milliseconds: High and Smooth. */
export const FIELD_SWAP_BUDGET_MS = { high: 2.0, smooth: 1.0 } as const;

export interface FieldSwap<W> {
  /** A swap is under way (building, binding, compiling, or held for memory). */
  readonly pending: boolean;
  /** True while the swap waits for GPU memory. */
  readonly held: boolean;
  /** Origin of the window to build. A request for a different origin cancels the one in flight. */
  request(x: number, z: number): void;
  /** Advances the swap for at most `budgetMs`. Returns the finished window exactly once, on the frame to commit it. */
  step(budgetMs: number): W | null;
  cancel(): void;
  /** Registers a window that was built outside the swap (the first one), so its memory is counted. */
  adopt(win: W): void;
  /** Longest single slice so far, in milliseconds. A generator step cannot be interrupted, so this can exceed the budget. */
  readonly maxSliceMs: number;
}

export interface FieldSwapOptions<W> {
  now?: () => number;
  /** GPU bytes a window will occupy. Default 0 (nothing reserved). */
  bytes?: (win: W) => number;
  /** Frees GPU memory that can be rebuilt (caches). Called once when the new window does not fit. */
  evict?: () => void;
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
  type Phase = 'idle' | 'build' | 'reserve' | 'mount' | 'warm' | 'ready';
  let phase: Phase = 'idle', token = 0, rows = 0;
  let building: Generator<void, W, void> | null = null, mounting: Generator<void, void, void> | null = null;
  let win: W | null = null, row = '', shownRow = '';
  let tx = NaN, tz = NaN, held = false, evicted = false, heldUsed = -1, heldCap = 0, maxSliceMs = 0;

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
    let ok = ledger.reserve(name, bytes, 'env');
    if (!ok && !evicted && options.evict) { evicted = true; options.evict(); ok = ledger.reserve(name, bytes, 'env'); }
    if (!ok) { held = true; heldUsed = ledger.used(); heldCap = ledger.capBytes; return false; }
    rows++; row = name; held = false; heldUsed = -1;
    return true;
  }

  return {
    get pending() { return phase !== 'idle'; },
    get held() { return held; },
    get maxSliceMs() { return maxSliceMs; },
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
      let t = start;
      while (t < until) {
        if (phase === 'build') {
          const r = building!.next();
          if (r.done) { win = r.value; building = null; phase = 'reserve'; }
        } else if (phase === 'reserve') {
          if (!reserve()) break;
          mounting = mount(win as W);
          phase = 'mount';
        } else if (phase === 'mount') {
          if (mounting!.next().done) {
            mounting = null; phase = 'warm';
            const mine = token;
            // Compiling is asynchronous on the GPU process: nothing to slice, only to wait for. A failed compile still
            // shows the window; its programs then compile on first draw.
            const done = () => { if (mine === token && phase === 'warm') phase = 'ready'; };
            warm(win as W).then(done, done);
            break;
          }
        } else break;
        const after = now();
        if (after - t > maxSliceMs) maxSliceMs = after - t;
        t = after;
      }
      return null;
    },
    cancel: drop,
    adopt(first) {
      const bytes = options.bytes?.(first) ?? 0;
      if (!ledger || bytes <= 0) return;
      const name = `field-window#${++rows}`;
      if (ledger.reserve(name, bytes, 'env')) shownRow = name;
    },
  };
}
