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
//
// Cancelling: a swap is dropped when the camera wants another window, the tier changes or the scene ends. A window
// that is being built or bound is discarded there and then. One whose warm-up is compiling cannot be: the compile
// goes on after its next wait and would meet a disposed window. The warm-up is told it is cancelled, so it starts
// no further root, and the window keeps its row and everything it owns until the compile that had started settles,
// resolved or rejected. Then it is discarded, once, and its row released. `draining` is true meanwhile: the caller
// must not lower the cap, replace the targets the compile draws into or destroy the device before it is false.
//
// Uploads: the window's instance streams are most of what a frame could upload. uploadOnChange keeps three from
// sending them again on every pass.
import { DynamicDrawUsage } from 'three/webgpu';
import type { GpuLedger } from './ledger';

/** Per-frame slice in milliseconds: High and Smooth. */
export const FIELD_SWAP_BUDGET_MS = { high: 2.0, smooth: 1.0 } as const;

export interface FieldSwap<W> {
  /** A swap is under way (building, binding, compiling, or held for memory). */
  readonly pending: boolean;
  /** True while the swap waits for GPU memory. */
  readonly held: boolean;
  /** Origin of the window being prepared, or null when none is. The same array every time: read it, do not keep it. */
  readonly target: readonly [number, number] | null;
  /** How many times the window on screen had to leave before the next one could be reserved. */
  readonly vacates: number;
  /** A cancelled warm-up is still compiling: its window is disposed when it settles (see the file comment). */
  readonly draining: boolean;
  /** Resolves when no cancelled warm-up is compiling any more. */
  drained(): Promise<void>;
  /**
   * Origin of the window to build, and the tier it is built for (any string: a window is bound to the tier's
   * materials). A request for a different origin or tier cancels the one in flight and starts over.
   */
  request(x: number, z: number, tier?: string): void;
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
  /** Extra bytes kept free beside an overlapping shown window for unclaimed compile/bind buffers (default 0). */
  compileHeadroom?: number;
}

export function createFieldSwap<W>(
  build: (x: number, z: number) => Generator<void, W, void>,
  mount: (win: W) => Generator<void, void, void>,
  /** Compiles the window's programs. `cancelled` turns true when the window is no longer wanted: start nothing more. */
  warm: (win: W, cancelled: () => boolean) => Promise<void>,
  ledger: GpuLedger | null,
  options: FieldSwapOptions<W> = {},
): FieldSwap<W> {
  const now = options.now ?? (() => performance.now());
  // 'bound': the binding is done and the warm-up starts with the next slice.
  type Phase = 'idle' | 'build' | 'reserve' | 'mount' | 'bound' | 'warm' | 'ready';
  let phase: Phase = 'idle', token = 0, rows = 0;
  let building: Generator<void, W, void> | null = null, mounting: Generator<void, void, void> | null = null;
  let win: W | null = null, row = '', shownRow = '';
  let tx = NaN, tz = NaN, tier = '', held = false, evicted = false, heldUsed = -1, heldCap = 0, maxSliceMs = 0, vacates = 0;
  const longestStepMs = { build: 0, reserve: 0, mount: 0, warm: 0 };
  // The warm-up of the window being prepared, while its compile has not settled; cancelled ones that have not, and
  // who waits for them.
  let warming: { cancelled: boolean } | null = null, draining = 0;
  const waiters: (() => void)[] = [], target: [number, number] = [NaN, NaN];

  function drop() {
    token++;
    building?.return(undefined as never);
    mounting?.return();
    if (warming) {
      // Its compile is still running: the window is discarded when that settles (the 'bound' step below).
      warming.cancelled = true;
      warming = null;
      draining++;
    } else if (win !== null) {
      if (row) ledger?.release(row);
      options.discard?.(win);
    }
    building = mounting = null; win = null; row = ''; phase = 'idle'; held = evicted = false; heldUsed = -1; tx = tz = NaN; tier = '';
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
    const headroom = Math.max(0, options.compileHeadroom ?? 0);
    const fits = () => ledger.used() + bytes + headroom <= ledger.capBytes;
    const attempt = () => ((!options.claimed && headroom === 0) || fits()) && ledger.reserve(name, bytes, 'env');
    let ok = attempt();
    if (!ok && !evicted && options.evict) { evicted = true; options.evict(); ok = attempt(); }
    if (!ok && options.vacate && shownRow) {
      // What stays counted once the frames in flight are done. Waiting is enough when the two windows fit then.
      const settled = ledger.used() - ledger.pending(), shown = ledger.rows().get(shownRow) ?? 0;
      if (shown > 0 && settled + bytes + headroom > ledger.capBytes && settled - shown + bytes + headroom <= ledger.capBytes) {
        // Release the outgoing row before vacate() destroys its tapped GPU resources so
        // ledger.used() never momentarily double-counts reserved + pending bytes.
        ledger.release(shownRow);
        shownRow = ''; vacates++;
        options.vacate();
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
    get target() { return phase === 'idle' ? null : target; },
    get vacates() { return vacates; },
    get maxSliceMs() { return maxSliceMs; },
    longestStepMs,
    get draining() { return draining > 0; },
    drained: () => (draining > 0 ? new Promise<void>(resolve => { waiters.push(resolve); }) : Promise.resolve()),
    request(x, z, wanted = '') {
      if (phase !== 'idle' && x === tx && z === tz && wanted === tier) return;
      drop();
      tx = target[0] = x; tz = target[1] = z; tier = wanted;
      building = build(x, z);
      phase = 'build';
    },
    step(budgetMs) {
      if (phase === 'idle' || phase === 'warm') return null;
      if (phase === 'ready') {
        const out = win as W;
        if (shownRow) ledger?.release(shownRow);
        shownRow = row;
        win = null; row = ''; phase = 'idle'; tx = tz = NaN; tier = ''; evicted = false;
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
          const headroom = Math.max(0, options.compileHeadroom ?? 0);
          if (ledger && headroom > 0 && ledger.used() + headroom > ledger.capBytes) {
            held = true; heldUsed = ledger.used(); heldCap = ledger.capBytes;
            break;
          }
          held = false; heldUsed = -1;
          phase = 'warm';
          const op = warming = { cancelled: false }, mine = win as W, mineRow = row;
          // Compiling is asynchronous on the GPU process: nothing to slice, only to wait for. A failed compile still
          // shows the window; its programs then compile on first draw. A warm-up that was cancelled meanwhile has
          // touched the window for the last time: only now is it discarded and its row released.
          const settled = () => {
            if (!op.cancelled) { warming = null; phase = 'ready'; return; }
            if (mineRow) ledger?.release(mineRow);
            options.discard?.(mine);
            if (--draining === 0) for (const resolve of waiters.splice(0)) resolve();
          };
          // Whatever warm does before it first waits runs here, alone in its slice, and is timed as the warm step.
          let compiled: Promise<void>;
          try { compiled = warm(mine, () => op.cancelled); } catch (error) { compiled = Promise.reject(error); }
          compiled.then(settled, settled);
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

/**
 * Collects unique drawable leaf objects to compile during window warm-up, skipping shadow-only proxies
 * (drawn with a shared depth-only override material) and deduplicating meshes that share both material
 * and geometry so distinct geometries sharing a pooled material (e.g. far-ground and ground) both warm.
 */
export function collectWarmTargets<O extends {
  traverse?(cb: (node: O) => void): void;
  isMesh?: boolean;
  isLine?: boolean;
  isPoints?: boolean;
  layers?: { mask: number };
  userData?: { shadowOnly?: boolean };
  material?: unknown;
  geometry?: unknown;
}>(roots: readonly O[]): O[] {
  const out: O[] = [];
  const seen = new Map<unknown, Set<unknown>>();
  const visit = (node: O) => {
    if ((!node.isMesh && !node.isLine && !node.isPoints) || node.layers?.mask === 0 || node.userData?.shadowOnly) return;
    const mat = Array.isArray(node.material) ? node.material[0] : node.material;
    if (!mat) return;
    const geo = node.geometry ?? node;
    let geos = seen.get(mat);
    if (!geos) {
      geos = new Set<unknown>();
      seen.set(mat, geos);
    }
    if (geos.has(geo)) return;
    geos.add(geo);
    out.push(node);
  };
  for (const root of roots) {
    if (typeof root.traverse === 'function') root.traverse(visit);
    else visit(root);
  }
  return out;
}

/**
 * Warms a window item by item. Once the window is cancelled no further item is started: the one that is compiling
 * finishes (a compile cannot be interrupted), and the caller's promise settles with it. When `yieldTurn` is given,
 * each item runs in its own macrotask so shader AST construction never chains in a single `RunMicrotasks` stall.
 */
export async function warmRoots<R>(
  roots: readonly R[],
  compile: (root: R) => Promise<unknown>,
  cancelled: () => boolean,
  yieldTurn?: () => Promise<void>,
): Promise<void> {
  for (const root of roots) {
    if (cancelled()) return;
    if (yieldTurn) {
      await yieldTurn();
      if (cancelled()) return;
    }
    await compile(root);
  }
}

/** The scene's rule for where a window belongs (scene-state.ts): false when a focus at (x, z) is at home in the window at `origin`, else true with the origin it wants in `out`. */
export type NextOrigin = (origin: readonly [number, number], x: number, z: number, out: [number, number]) => boolean;
const wantedOrigin: [number, number] = [0, 0];

/**
 * One frame of the camera's intent, before the swap is stepped: where the focus (x, z) wants its window now decides
 * what the swap prepares, so a window that stopped being wanted is never handed over.
 *
 * With a window on screen, at `shown`: while the focus is at home in it nothing else is prepared, and a swap in
 * flight is cancelled (a focus that came back does not get the window it left for). Otherwise the swap is asked for
 * the origin the focus wants.
 *
 * With none (`vacant`: the window left to make room, `shown` is where it was): the focus is judged against the window
 * on its way. It stays the one while the focus is at home in it and is replaced when the focus has gone elsewhere.
 * There is always a request, so the scene is never left without a window coming.
 *
 * `tier` is what the window is bound for: a swap in flight for another tier starts over for this one.
 */
export function steerSwap<W>(swap: FieldSwap<W>, shown: readonly [number, number], vacant: boolean, x: number, z: number, next: NextOrigin, tier = ''): void {
  const base = vacant ? swap.target ?? shown : shown;
  const wanted = next(base, x, z, wantedOrigin) ? wantedOrigin : base;
  if (!vacant && wanted[0] === shown[0] && wanted[1] === shown[1]) { if (swap.pending) swap.cancel(); return; }
  swap.request(wanted[0], wanted[1], tier);
}

/**
 * What a window is bound for, as the swap's tier: the Smooth switch and the quality its binding is given. Both are
 * in it. Under Smooth the picture's size does not follow the quality, but the stand-in still binds a window to it,
 * so a quality that changes while a window is prepared has to start that window over like any other tier change.
 */
export function bindingTier(smooth: boolean, quality: 'low' | 'medium' | 'high'): string { return BINDING_TIERS[quality][smooth ? 1 : 0]; }
// Made once: the scene asks every frame.
const BINDING_TIERS = { low: ['low', 'smooth low'], medium: ['medium', 'smooth medium'], high: ['high', 'smooth high'] } as const;

/**
 * Before the scene's targets, tier or cap change. three compiles a window's warm-up against the scene targets as
 * they are and goes on with it over several waits of its own, so nothing a compile draws into may be resized or
 * destroyed under it: not on the way down, not on the way up, not for a resize within a tier, and not when the new
 * size happens to fit beside the old. A window being prepared goes (it was built for the old picture), and one whose
 * compile is still running is waited for. True when nothing compiles any more and the change may be made.
 */
export function settleSwap<W>(swap: FieldSwap<W> | null): boolean {
  if (swap?.pending) swap.cancel();
  return !swap?.draining;
}

/** What a window's arrival hides and shows: an object's layers, as three has them. */
export interface Parked { layers: { mask: number } }
export interface Arrival<O extends Parked> {
  /** A window is arriving: its frames are drawn and not shown. */
  readonly hidden: boolean;
  /** The frame before has not left the GPU: no frame is drawn yet. */
  readonly busy: boolean;
  /** A cut or a history reset that no shown frame has carried yet. */
  readonly owed: boolean;
  /** Nothing is arriving and nothing is owed: the state on screen can be drawn again as it is (a replay). */
  readonly settled: boolean;
  /** Probe: the last arrival, as frames that were not shown and the longest of them on the main thread, in ms. */
  readonly stats: { frames: number; longestMs: number };
  /** What this frame is drawn with, set by frame(). */
  readonly cut: boolean;
  readonly reset: boolean;
  /** A window was committed: `objects` wait on no layer, where no camera draws them. `weight` is what one counts for. */
  start(objects: readonly O[], weight: (object: O) => number): void;
  /** Lets what is left of an arriving window be drawn at once: it is leaving, or another has come. */
  cancel(): void;
  /**
   * Before a frame, with the cut and the history reset it would make on its own. A frame that is not shown cuts
   * nothing (its own reset still reaches what it draws); both are kept for the first frame that is shown.
   */
  frame(cut: boolean, reset: boolean): void;
  /** Before an arriving window's frame is drawn: the objects it draws for the first time. */
  reveal(): void;
  /** After it: `ms` it took, and `fence` resolves when the GPU has finished it. The next waits for that. */
  revealed(ms: number, fence: Promise<unknown>): void;
  /** A frame went to the canvas through the post chain: what was owed has been carried. */
  shown(): void;
}

/**
 * A committed window's first frames (the caller says what they cost and why). It is drawn in parts over `frames`
 * frames that are not shown. The first draws none of it; each one after lets the next share in, by weight, and waits
 * for the GPU to finish the frame before. The cut the commit makes is owed until a frame is shown: while it is, the
 * post chain's history is the old window's, and nothing may be drawn that would use it.
 */
export function createArrival<O extends Parked>(frames: number): Arrival<O> {
  type Run = { parked: { object: O; mask: number; weight: number }[]; next: number; share: number; drawn: number; busy: boolean };
  let run: Run | null = null, owedCut = false, owedReset = false, cut = false, reset = false;
  const stats = { frames: 0, longestMs: 0 };
  function cancel() {
    if (!run) return;
    for (let i = run.next; i < run.parked.length; i++) run.parked[i].object.layers.mask = run.parked[i].mask;
    run = null;
  }
  return {
    get hidden() { return run !== null; },
    get busy() { return run?.busy === true; },
    get owed() { return owedCut || owedReset; },
    get settled() { return run === null && !owedCut && !owedReset; },
    stats,
    get cut() { return cut; },
    get reset() { return reset; },
    start(objects, weight) {
      cancel();
      const parked: Run['parked'] = [];
      let total = 0;
      for (const object of objects) {
        const w = weight(object);
        parked.push({ object, mask: object.layers.mask, weight: w });
        total += w;
        object.layers.mask = 0;
      }
      run = { parked, next: 0, share: Math.ceil(total / Math.max(1, frames - 1)), drawn: 0, busy: false };
      stats.frames = 0; stats.longestMs = 0;
    },
    cancel,
    frame(wantsCut, wantsReset) {
      owedCut ||= wantsCut; owedReset ||= wantsCut || wantsReset;
      if (run) { cut = false; reset = wantsReset; } else { cut = owedCut; reset = owedReset; }
    },
    reveal() {
      const a = run;
      if (!a || a.drawn++ === 0) return;
      for (let left = a.share; a.next < a.parked.length && left > 0; a.next++) {
        const p = a.parked[a.next];
        p.object.layers.mask = p.mask;
        left -= p.weight;
      }
    },
    revealed(ms, fence) {
      const a = run;
      if (!a) return;
      const last = a.next >= a.parked.length;
      stats.frames++; stats.longestMs = Math.max(stats.longestMs, ms);
      a.busy = true;
      const free = () => { if (run !== a) return; if (last) run = null; else a.busy = false; };
      void fence.then(free, free);
    },
    shown() { owedCut = owedReset = false; },
  };
}

/** The buffer an interleaved attribute is a view of. */
export interface UploadBuffer { version: number; usage: number; clearUpdateRanges?(): void }
/** A vertex attribute as three's cache judges it: an interleaved attribute by the buffer it is a view of. */
export interface UploadSource { isInterleavedBufferAttribute?: boolean; data?: UploadBuffer; version?: number; usage?: number }
/** What is used here of three's attribute cache (renderers/common/Attributes.js). */
export interface AttributeCache {
  /** The record of an attribute, made on first sight. `version` is the one three last stamped, undefined before the first. */
  get(attribute: object): { version?: number };
  update(attribute: UploadSource, type: number): void;
  /** Destroys the attribute's GPU buffer, which for a view is the buffer every view of its data shares. Null: it had none. */
  delete?(attribute: UploadSource): unknown;
  /**
   * three's backend. `get` is what it keeps for an object (for a buffer, the GPU buffer) and `delete` drops that;
   * `createAttribute` makes a vertex attribute's buffer, mapped; `destroyAttribute` destroys the buffer an attribute
   * is in and drops what is kept for the attribute.
   */
  backend?: {
    get?(object: object): { buffer?: unknown } | undefined;
    delete?(object: object): unknown;
    createAttribute?(attribute: UploadSource): void;
    destroyAttribute?(attribute: UploadSource): void;
  };
}
/** Held by a shared buffer that was destroyed with one of its views: the next draw makes it again. */
const DESTROYED = -1;
/**
 * Makes three's WebGPU attribute cache send a DynamicDrawUsage attribute only when its version has moved.
 *
 * As shipped (r186) the cache sends one on every update() call, changed or not: once for each render object in each
 * pass, and the whole array when no update range is set. The vegetation's instance streams are dynamic and are drawn
 * by the shadow pass and by the scene pass, so a frame in which nothing moved sent about 16 MB again (Smooth, hero
 * view), and frames drawn back to back went at the speed of those copies and not of the GPU. Every writer here
 * marks what it changes (needsUpdate), which is all the WebGL2 renderer has ever uploaded on, and three carries the
 * version on to the wrappers it makes for instance matrices and colours.
 *
 * A view of an interleaved buffer is judged by what the buffer's GPU copy holds, kept here for each buffer, and not
 * by the view's own record. three stamps a view it has not seen with the buffer's version without sending anything
 * when the buffer already exists (a second material on one mesh makes new views of the same instance matrices), so a
 * record can claim a version the GPU never received. Such a view is registered and then sent, on its first draw.
 *
 * Deleting one view destroys the buffer under all of them, and three goes on keeping the destroyed buffer for the
 * data: it would make no new one for a later view, and every send would go to the dead one. So the next draw of any
 * view of that data drops what three keeps for it and has the buffer made again, from the data as it is then. When
 * that fails (the device refuses the allocation) three keeps no buffer at all for the data until a draw succeeds,
 * and deleting a further view meanwhile, as a teardown does, must not ask three to destroy one.
 */
export function uploadOnChange(cache: AttributeCache): void {
  const update = cache.update, remove = cache.delete, backend = cache.backend, destroy = backend?.destroyAttribute;
  const held = new WeakMap<object, number>();
  cache.update = function (attribute, type) {
    if (!attribute.isInterleavedBufferAttribute) {
      if (attribute.usage === DynamicDrawUsage) {
        const sent = cache.get(attribute).version;
        if (sent !== undefined && sent >= attribute.version!) return;
      }
      update.call(cache, attribute, type);
      return;
    }
    const source = attribute.data!;
    if (source.usage !== DynamicDrawUsage) { update.call(cache, attribute, type); return; }
    const record = cache.get(attribute), version = source.version, last = held.get(source);
    if (last === DESTROYED) { remake(attribute, type, source, record); return; }
    if (record.version === undefined) {
      // three registers the view, and creates the buffer from the data as it is now if no view had one made.
      update.call(cache, attribute, type);
      if (last === undefined) { held.set(source, version); return; }
      if (last >= version) return;
      record.version = last;
    } else if (last !== undefined && last >= version) {
      record.version = version;
      return;
    }
    update.call(cache, attribute, type);
    held.set(source, version);
  };
  /** A new buffer for data whose buffer was destroyed. Nothing is recorded until it exists, so a failure is retried. */
  function remake(attribute: UploadSource, type: number, source: UploadBuffer, record: { version?: number }) {
    const version = source.version;
    // Not at the deletion: three reads the entry again for each further view of the data that is deleted.
    backend?.delete?.(source);
    if (record.version !== undefined && backend?.createAttribute) backend.createAttribute(attribute);
    else {
      // A view three has no record of is registered by three, which makes the buffer as it does for any first view.
      const stamped = record.version;
      record.version = undefined;
      try { update.call(cache, attribute, type); } catch (error) { record.version = stamped; throw error; }
    }
    record.version = version;
    held.set(source, version);
    // Made mapped, the buffer holds everything: the ranges that were waiting to be sent are in it.
    source.clearUpdateRanges?.();
  }
  if (backend?.get && backend.delete && destroy) backend.destroyAttribute = function (attribute) {
    // three reads the buffer it keeps for the data and throws when there is none, before it has finished deleting
    // the view. Only what it keeps for the view is left to drop; the data stays marked, for the draw that retries.
    if (attribute.isInterleavedBufferAttribute && held.get(attribute.data!) === DESTROYED && backend.get!(attribute.data!)?.buffer === undefined) {
      backend.delete!(attribute);
      return;
    }
    return destroy.call(this, attribute);
  };
  if (!remove) return;
  cache.delete = function (attribute) {
    const source = attribute.isInterleavedBufferAttribute ? attribute.data : undefined;
    const prior = source === undefined ? undefined : held.get(source);
    if (source === undefined || prior === undefined) return remove.call(cache, attribute);
    // Before the call: the buffer may be gone even when the call throws.
    held.set(source, DESTROYED);
    const removed = remove.call(cache, attribute);
    // A view three had no record of had no buffer destroyed for it.
    if (removed === null) held.set(source, prior);
    return removed;
  };
}
