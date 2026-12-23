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
//
// A reservation is a forecast. What the device really makes is reported by gpu-tap.ts from the descriptor of every
// createTexture and createBuffer (created / destroyed), into the row of the object it is made for (own), of the
// code that makes it (within), or into UNCLAIMED_ROW. A row then counts the larger of its forecast and what exists
// of it, so used() is never below the bytes that are live on the device, and what nobody forecast is counted too.
//
// A row can also be reserved by name alone, with nothing said about which objects it stands for (the environment
// passes do: EnvOptions.ledger is reserve and release). What the device makes for it then arrives unclaimed. The
// two are one thing counted from both ends, so they are pooled: the rows reserved by name alone and UNCLAIMED_ROW
// together count for the larger of the two sums (pooled() is what that takes off). Still never below what is live.

import { historyBytes, previousZBytes } from './traa';

export type LedgerOwner = 'core' | 'char' | 'env';

/**
 * Peak GPU bytes per shipping tier at 1440 x 900, device ratio 2: 304 MiB in High, 200 MiB in Smooth. The tiers had
 * 210 and 140 MiB before the scanned forest pack, which is 76 MiB of block compressed textures in High and 19 MiB at
 * half detail in Smooth. Measured on the field map at that size: 268 MiB in High and 163 MiB in Smooth. Both leave
 * room for the next field window (some 20 MiB) beside the one on screen.
 */
export const LEDGER_CAP = { high: 318_767_104, smooth: 209_715_200 } as const;

/** The sizes a picture is drawn and shown at (outputSizes). */
export interface PictureSizes { internalW: number; internalH: number; nativeW: number; nativeH: number }
/** What grows with the picture: the scene's targets, two banks of history and the previous depth. */
function pictureBytes(s: PictureSizes): number {
  return s.internalW * s.internalH * 20 + historyBytes(s.nativeW, s.nativeH) + previousZBytes(s.internalW, s.internalH);
}
const MEASURED_AT = {
  high: { internalW: 1920, internalH: 1200, nativeW: 2880, nativeH: 1800 },
  smooth: { internalW: 1440, internalH: 900, nativeW: 2880, nativeH: 1800 },
} as const;
/**
 * The tier's cap for a picture of this size. A larger picture brings its own bytes. Taken out of the fixed budget
 * they left no room for the next field window: the camera arrived where there was no ground.
 */
export function ledgerCap(smooth: boolean, sizes: PictureSizes): number {
  const tier = smooth ? 'smooth' : 'high';
  return LEDGER_CAP[tier] + Math.max(0, pictureBytes(sizes) - pictureBytes(MEASURED_AT[tier]));
}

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
  /**
   * Gives `objects` (three textures, buffer attributes, interleaved buffers, typed arrays) their row: whatever the
   * device makes for one of them is counted there. An object keeps its row for as long as the row is reserved, so
   * what two windows share is counted once, with the one that brought it; after that the next to claim it has it.
   */
  own(name: string, owner: LedgerOwner, ...objects: (object | null | undefined)[]): void;
  /** The row `object` was given. */
  rowOf(object: object): LedgerScope | undefined;
  /** Runs `fn` with `name` as the row of everything the device makes meanwhile for an object without a row. */
  within<T>(name: string, owner: LedgerOwner, fn: () => T): T;
  /** The row within() is in, if any. */
  scope(): LedgerScope | null;
  /**
   * The device is making a resource of `bytes` for row `name`, and for `object` if it has one. Never refuses: three
   * cannot be told no in the middle of a draw. The shortfall listeners hear when it takes the total past the cap.
   * Returns the ticket destroyed() takes.
   */
  created(name: string, owner: LedgerOwner, bytes: number, object?: object | null): number;
  /** That resource is gone. Its bytes stay counted until the frames submitted so far have finished. */
  destroyed(ticket: number): void;
  /** Whether the device holds a resource made for `object`. */
  resident(object: object): boolean;
  /** Bytes of everything created and not destroyed. */
  live(): number;
  /** Every row: what was reserved for it and what exists of it. */
  table(): LedgerLine[];
  /**
   * The forecast of `name` was `bytes` too high: that much of what it stood for will not be made after all (a buffer
   * no material reads, vertex data that was packed into another row). Unlike a smaller reserve(), nothing replaces
   * anything, so there is nothing to refuse.
   */
  trim(name: string, bytes: number): void;
  /** Bytes of unclaimed resources taken to be what rows reserved by name alone stand for: counted once, in those rows. */
  pooled(): number;
}
export interface LedgerScope { name: string; owner: LedgerOwner }
export interface LedgerLine { name: string; owner: LedgerOwner; reserved: number; created: number }
/** The row of what the device makes that no code reserved and no object claims: three's own uniform buffers and defaults. */
export const UNCLAIMED_ROW = 'unclaimed';
/** In table(): what rows that were released still have on the device, until it is destroyed. */
export const RELEASED_ROW = 'released';

/** Bytes of a texture: sum over mips of ceil(w / blockW) * ceil(h / blockH) * blockBytes * layers, sizes halving (floor, at least 1). */
export function textureBytes(w: number, h: number, layers: number, blockW: number, blockH: number, blockBytes: number, mips: number): number {
  let total = 0;
  for (let i = 0; i < mips; i++) {
    total += Math.ceil(w / blockW) * Math.ceil(h / blockH) * blockBytes * layers;
    w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
  }
  return total;
}

const TEXEL_BYTES: Record<string, number> = {
  r8unorm: 1, r8snorm: 1, r8uint: 1, r8sint: 1, stencil8: 1,
  rg8unorm: 2, rg8snorm: 2, rg8uint: 2, rg8sint: 2, r16uint: 2, r16sint: 2, r16float: 2, r16unorm: 2, r16snorm: 2, depth16unorm: 2,
  rgba8unorm: 4, 'rgba8unorm-srgb': 4, rgba8snorm: 4, rgba8uint: 4, rgba8sint: 4, bgra8unorm: 4, 'bgra8unorm-srgb': 4,
  rg16uint: 4, rg16sint: 4, rg16float: 4, rg16unorm: 4, rg16snorm: 4, r32uint: 4, r32sint: 4, r32float: 4,
  rgb9e5ufloat: 4, rg11b10ufloat: 4, rgb10a2unorm: 4, rgb10a2uint: 4, depth24plus: 4, depth32float: 4,
  rg32uint: 8, rg32sint: 8, rg32float: 8, rgba16uint: 8, rgba16sint: 8, rgba16float: 8, rgba16unorm: 8, rgba16snorm: 8,
  'depth24plus-stencil8': 8, 'depth32float-stencil8': 8,
  rgba32uint: 16, rgba32sint: 16, rgba32float: 16,
};
/** Bytes of one 4×4 block of the block-compressed formats, by the start of their name. */
const BLOCK_BYTES: [string, number][] = [
  ['bc1-', 8], ['bc4-', 8], ['bc2-', 16], ['bc3-', 16], ['bc5-', 16], ['bc6h-', 16], ['bc7-', 16],
  ['etc2-rgb8unorm', 8], ['etc2-rgb8a1unorm', 8], ['etc2-rgba8unorm', 16], ['eac-r11', 8], ['eac-rg11', 16],
];
/**
 * The block of a GPUTextureFormat: its width, its height and its bytes. depth24plus counts as the 4 B Metal and
 * Vulkan store it in, and the two depth-stencil formats as 8. A format this table does not know counts as 4 B a
 * texel: too much for one byte formats, never nothing.
 */
export function formatBlock(format: string): [number, number, number] {
  const texel = TEXEL_BYTES[format];
  if (texel) return [1, 1, texel];
  const astc = /^astc-(\d+)x(\d+)-/.exec(format);
  if (astc) return [Number(astc[1]), Number(astc[2]), 16];
  for (const [prefix, bytes] of BLOCK_BYTES) if (format.startsWith(prefix)) return [4, 4, bytes];
  return [1, 1, 4];
}
/** What createTexture is given, as far as its size goes. */
export interface TextureShape {
  size: Iterable<number> | { width: number; height?: number; depthOrArrayLayers?: number };
  format: string; mipLevelCount?: number; sampleCount?: number; dimension?: string;
}
/** Bytes of the texture a descriptor asks for: every mip, layer and sample. A 3D texture's depth halves with its mips. */
export function textureDescriptorBytes(d: TextureShape): number {
  const size = d.size as { width: number; height?: number; depthOrArrayLayers?: number };
  const [w0, h0 = 1, l0 = 1] = Symbol.iterator in d.size ? [...(d.size as Iterable<number>)] : [size.width, size.height, size.depthOrArrayLayers];
  const [blockW, blockH, blockBytes] = formatBlock(d.format), mips = d.mipLevelCount ?? 1, samples = d.sampleCount ?? 1;
  if (d.dimension !== '3d') return textureBytes(w0, h0, l0, blockW, blockH, blockBytes, mips) * samples;
  let total = 0;
  for (let i = 0, w = w0, h = h0, l = l0; i < mips; i++, w = Math.max(1, w >> 1), h = Math.max(1, h >> 1), l = Math.max(1, l >> 1)) {
    total += Math.ceil(w / blockW) * Math.ceil(h / blockH) * blockBytes * l;
  }
  return total * samples;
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
 *  history    two images of 4 B per output pixel: the buffer of RGB9E5 words that is read and the one that is
 *             written, rows end to end (or two rg11b10ufloat targets: the same bytes)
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

/**
 * `bytes` is the reservation (0 and `reserved` false: nobody reserved it), `made` what the device holds of it. A row
 * the tap has reported into is `tapped`: its reservation stands for nothing that exists beyond `made`. `gone` rows
 * were released or replaced and only carry what is still on the device.
 */
interface Row { name: string; bytes: number; owner: LedgerOwner; made: number; reserved: boolean; tapped: boolean; gone: boolean }
interface Released { bytes: number; owner: LedgerOwner; fence: number }
interface Ticket { row: Row; bytes: number; object: WeakRef<object> | null }

export function createGpuLedger(capBytes: number): GpuLedger {
  if (!Number.isSafeInteger(capBytes) || capBytes <= 0) throw new RangeError(`ledger cap ${capBytes} is not a positive byte count`);
  const live = new Map<string, Row>(), sizes = new Map<string, number>();
  const waiting: Released[] = [], listeners = new Set<(name: string, bytes: number) => void>();
  const byOwner: Record<LedgerOwner, number> = { core: 0, char: 0, env: 0 };
  const owned = new WeakMap<object, LedgerScope>(), residents = new WeakMap<object, number>(), tickets = new Map<number, Ticket>();
  let cap = capBytes, total = 0, held = 0, submitted = -1, retired = -1, scope: LedgerScope | null = null, made = 0, nextTicket = 1;
  // `loose`: bytes of the rows reserved by name alone (reserved, nothing of them seen on the device). `tap`: a
  // device tap reports here, so what exists is known and a reservation never stands for more than a forecast.
  let loose = 0, tap = false;
  /** Bytes counted twice in `sum`: unclaimed resources that are what `forecast` bytes of name-only rows stand for. */
  const overlap = (forecast: number) => Math.min(forecast, live.get(UNCLAIMED_ROW)?.made ?? 0);

  /** What a row counts for: the larger of its forecast and what exists, or only what exists once it is gone. */
  const charge = (row: Row) => (row.gone ? row.made : Math.max(row.bytes, row.made));
  function count(owner: LedgerOwner, bytes: number) { total += bytes; byOwner[owner] += bytes; }
  /** Bytes that left a row: free if no submitted frame can still read them, else counted until that frame is done. */
  function fence(bytes: number, owner: LedgerOwner) {
    if (bytes <= 0 || submitted <= retired) return;
    count(owner, bytes);
    waiting.push({ bytes, owner, fence: submitted });
    held += bytes;
  }
  /** Takes a row out of the table. What the device still holds of it stays counted until it is destroyed. */
  function retireRow(row: Row) {
    count(row.owner, -charge(row));
    row.gone = true;
    count(row.owner, row.made);
    if (row.tapped || !row.reserved) return;
    loose -= row.bytes;
    // Without a tap the reservation is all that is known, and a frame may still read what it stood for. With one,
    // what it stood for is fenced when the device destroys it.
    if (!tap) fence(row.bytes, row.owner);
  }
  return {
    get capBytes() { return cap; },
    reserve(name, bytes, owner) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError(`ledger row ${name}: ${bytes} is not a byte count`);
      const old = live.get(name);
      if (old && old.reserved && old.bytes === bytes && old.owner === owner) return true;
      // What exists of the row is taken to be replaced, as in a resize: it stays resident beside the new size. A
      // row reserved by name alone has nothing known to exist; without a tap its old size is fenced, so it stays.
      const nameOnly = old && old.reserved && !old.tapped ? old.bytes : 0;
      const after = old && old.tapped ? total - charge(old) + old.made + bytes - overlap(loose)
        : total + bytes - (tap ? nameOnly : 0) - overlap(loose - nameOnly + bytes);
      if (after > cap) {
        for (const fn of listeners) fn(name, bytes);
        return false;
      }
      if (old && old.tapped && old.owner === owner) {
        // Same row, new forecast: what the device holds of it stays in it until three replaces it.
        count(owner, -charge(old));
        old.bytes = bytes; old.reserved = true;
        count(owner, charge(old));
      } else {
        if (old) retireRow(old);
        live.set(name, { name, bytes, owner, made: 0, reserved: true, tapped: false, gone: false });
        count(owner, bytes);
        loose += bytes;
      }
      sizes.set(name, bytes);
      return true;
    },
    release(name) {
      const row = live.get(name);
      if (!row || !row.reserved) return;
      live.delete(name); sizes.delete(name);
      retireRow(row);
    },
    trim(name, bytes) {
      const row = live.get(name);
      if (!row || !row.reserved || bytes <= 0) return;
      const before = charge(row), cut = Math.min(bytes, row.bytes);
      row.bytes -= cut;
      if (!row.tapped) loose -= cut;
      count(row.owner, charge(row) - before);
      sizes.set(name, row.bytes);
    },
    own(name, owner, ...objects) {
      for (const object of objects) {
        if (!object) continue;
        const has = owned.get(object);
        if (!has || !live.get(has.name)?.reserved) owned.set(object, { name, owner });
      }
    },
    rowOf: object => owned.get(object),
    within(name, owner, fn) {
      const outer = scope;
      scope = { name, owner };
      try { return fn(); } finally { scope = outer; }
    },
    scope: () => scope,
    created(name, owner, bytes, object = null) {
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError(`ledger row ${name}: ${bytes} is not a byte count`);
      let row = live.get(name);
      if (!row) live.set(name, row = { name, bytes: 0, owner, made: 0, reserved: false, tapped: true, gone: false });
      const before = charge(row);
      if (!row.tapped && row.reserved) loose -= row.bytes;
      row.made += bytes; row.tapped = true; made += bytes; tap = true;
      count(row.owner, charge(row) - before);
      if (object) residents.set(object, (residents.get(object) ?? 0) + 1);
      const ticket = nextTicket++;
      tickets.set(ticket, { row, bytes, object: object ? new WeakRef(object) : null });
      if (total - overlap(loose) > cap && charge(row) > before) for (const fn of listeners) fn(name, bytes);
      return ticket;
    },
    destroyed(ticket) {
      const t = tickets.get(ticket);
      if (!t) return;
      tickets.delete(ticket);
      const row = t.row, before = charge(row);
      row.made -= t.bytes; made -= t.bytes;
      count(row.owner, charge(row) - before);
      fence(t.bytes, row.owner);
      if (!row.gone && !row.reserved && row.made === 0 && live.get(row.name) === row) live.delete(row.name);
      const object = t.object?.deref();
      if (object) { const n = (residents.get(object) ?? 1) - 1; if (n > 0) residents.set(object, n); else residents.delete(object); }
    },
    resident: object => (residents.get(object) ?? 0) > 0,
    live: () => made,
    table() {
      const lines: LedgerLine[] = [];
      for (const row of live.values()) lines.push({ name: row.name, owner: row.owner, reserved: row.reserved ? row.bytes : 0, created: row.made });
      // What released rows still have on the device, by owner.
      const left: Record<LedgerOwner, number> = { core: 0, char: 0, env: 0 };
      for (const t of tickets.values()) if (t.row.gone) left[t.row.owner] += t.bytes;
      for (const owner of ['core', 'char', 'env'] as const) if (left[owner] > 0) lines.push({ name: RELEASED_ROW, owner, reserved: 0, created: left[owner] });
      return lines;
    },
    used: () => total - overlap(loose),
    // The pooled bytes are counted with the rows that reserved them, not with the unclaimed row, which is 'core'.
    usedBy: owner => byOwner[owner] - (owner === 'core' ? overlap(loose) : 0),
    pooled: () => overlap(loose),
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
