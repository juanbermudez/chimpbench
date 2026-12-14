// GPU memory ledger: every texture and buffer the WebGPU path creates is reserved here by name before it exists, so
// the peak is known ahead of the allocation instead of discovered by the driver.
//
// Two rules make the number a peak and not an average:
//  - reserve() runs before creation and refuses (false, and the shortfall listeners hear about it) when the row would
//    take the total past the cap. The caller then keeps what it has (a lower tier, the procedural look, no portrait).
//  - release() does not hand the bytes back at once. A frame already submitted may still read the resource, so the
//    row stays counted until the GPU has finished the last frame submitted while it was alive (submit / retire).
//    Reserving a live name again with a different size keeps the old size counted the same way: during a resize both
//    textures really are resident.

import { historyBytes, previousZBytes } from './traa';

export type LedgerOwner = 'core' | 'char' | 'env';

/** Peak GPU bytes per shipping tier: 210 MiB in High, 140 MiB in Smooth. */
export const LEDGER_CAP = { high: 220_200_960, smooth: 146_800_640 } as const;

export interface GpuLedger {
  readonly capBytes: number;
  /** Before creating the resource. False when it does not fit: do not create it. */
  reserve(name: string, bytes: number, owner: LedgerOwner): boolean;
  /** After the last use. The bytes return once the last frame submitted so far has finished on the GPU. */
  release(name: string): void;
  used(): number;
  usedBy(owner: LedgerOwner): number;
  /** Live rows by name (released rows waiting for their fence are counted in used() and not listed). */
  rows(): ReadonlyMap<string, number>;
  onShortfall(fn: (name: string, bytes: number) => void): () => void;
  /** Frame `serial` has been handed to the GPU queue. Serials only grow. */
  submit(serial: number): void;
  /** The GPU has finished every frame up to `serial`: rows released before then are free. */
  retire(serial: number): void;
  /** Bytes released and still counted. Zero means nothing is waiting on a fence. */
  pending(): number;
  /** Moves the cap (a tier change). Rows already held stay; only later reservations see the new cap. */
  setCap(bytes: number): void;
}

/** Bytes of a texture: sum over mips of ceil(w / blockW) * ceil(h / blockH) * blockBytes * layers, sizes halving (floor, at least 1). */
export function textureBytes(w: number, h: number, layers: number, blockW: number, blockH: number, blockBytes: number, mips: number): number {
  let total = 0;
  for (let i = 0; i < mips; i++) {
    total += Math.ceil(w / blockW) * Math.ceil(h / blockH) * blockBytes * layers;
    w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
  }
  return total;
}

/** Pixels of a mip chain whose levels halve rounding up, as a conservative depth hierarchy or a bloom pyramid needs. */
export function chainPixels(w: number, h: number, levels: number): number {
  let total = 0;
  for (let i = 0; i < levels; i++) { total += w * h; w = Math.max(1, (w + 1) >> 1); h = Math.max(1, (h + 1) >> 1); }
  return total;
}

/**
 * The core rows of the frame for one tier, in bytes, from the internal size (the scene draws at it) and the output
 * size (history and the swapchain). These are the reservations scene-webgpu.ts makes, by name.
 *
 *  scene      two rgba16float attachments and depth32float: 20 B per internal pixel, one slot (no previous scene MRT)
 *  history    two images of 4 B per output pixel: the rgb9e5ufloat texture that is read and the buffer of words that
 *             is written, its rows padded to 64 pixels (or two rg11b10ufloat targets: the same bytes at 2880 wide)
 *  previousZ  last frame's positive view Z as fp16, two pixels of a row per u32, rows padded to an even width
 *  hiZ        r32float at half internal size, 5 levels, High only
 *  bloom      rgba16float, 5 levels from a quarter of the internal size, High only
 *  metering   the 64-bin histogram and the 16 B exposure record
 */
export function coreRows(internalW: number, internalH: number, outputW: number, outputH: number, smooth: boolean) {
  const internal = internalW * internalH;
  const scene = internal * 20, history = historyBytes(outputW, outputH), previousZ = previousZBytes(internalW, internalH);
  return {
    scene, history, previousZ, temporalCore: scene + history + previousZ,
    hiZ: smooth ? 0 : chainPixels(internalW >> 1, internalH >> 1, 5) * 4,
    bloom: smooth ? 0 : chainPixels(internalW >> 2, internalH >> 2, 5) * 8,
    metering: 64 * 4 + 16,
  };
}

interface Row { bytes: number; owner: LedgerOwner }
interface Released { bytes: number; owner: LedgerOwner; fence: number }

export function createGpuLedger(capBytes: number): GpuLedger {
  if (!Number.isSafeInteger(capBytes) || capBytes <= 0) throw new RangeError(`ledger cap ${capBytes} is not a positive byte count`);
  const live = new Map<string, Row>(), sizes = new Map<string, number>();
  const waiting: Released[] = [], listeners = new Set<(name: string, bytes: number) => void>();
  const byOwner: Record<LedgerOwner, number> = { core: 0, char: 0, env: 0 };
  let cap = capBytes, total = 0, held = 0, submitted = -1, retired = -1;

  function drop(row: Row) {
    // Nothing submitted since the last retire: no frame can still read it.
    if (submitted <= retired) { total -= row.bytes; byOwner[row.owner] -= row.bytes; return; }
    waiting.push({ bytes: row.bytes, owner: row.owner, fence: submitted });
    held += row.bytes;
  }
  return {
    get capBytes() { return cap; },
    reserve(name, bytes, owner) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError(`ledger row ${name}: ${bytes} is not a byte count`);
      const old = live.get(name);
      if (old && old.bytes === bytes && old.owner === owner) return true;
      if (total + bytes > cap) {
        for (const fn of listeners) fn(name, bytes);
        return false;
      }
      if (old) drop(old);
      live.set(name, { bytes, owner }); sizes.set(name, bytes);
      total += bytes; byOwner[owner] += bytes;
      return true;
    },
    release(name) {
      const row = live.get(name);
      if (!row) return;
      live.delete(name); sizes.delete(name);
      drop(row);
    },
    used: () => total,
    usedBy: owner => byOwner[owner],
    rows: () => sizes,
    onShortfall(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    submit(serial) { if (serial > submitted) submitted = serial; },
    retire(serial) {
      if (serial > retired) retired = Math.min(serial, submitted);
      let kept = 0;
      for (let i = 0; i < waiting.length; i++) {
        const w = waiting[i];
        if (w.fence <= retired) { total -= w.bytes; byOwner[w.owner] -= w.bytes; held -= w.bytes; }
        else waiting[kept++] = w;
      }
      waiting.length = kept;
    },
    pending: () => held,
    setCap(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new RangeError(`ledger cap ${bytes} is not a positive byte count`);
      cap = bytes;
    },
  };
}
