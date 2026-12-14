import * as T from 'three';
import type { EnvWindow, FieldEnv } from './field-env';
import { Owner, surfaceOptions } from './shared';
import { sweepDescriptor } from './vegetation';
import { waterInputs } from './water';

/** The subset of C1's ledger needed here. C1 fences replacements and releases. */
export interface EnvLedger {
  reserve(name: string, bytes: number, owner: 'core' | 'char' | 'env'): boolean;
  release(name: string): void;
  own?(name: string, owner: 'env', ...objects: object[]): void;
}

export const WATER_RECORDS = 40;
const align4 = (n: number) => 4 * Math.ceil(n / 4);

// E1 uses uncompressed 2D maps. Manual mip lists include the base image.
export function textureBytes(tex: T.Texture, baseOnly = false): number {
  if (!tex.image) return 0;
  let { width, height } = tex.image as { width: number; height: number };
  const channels = tex.format === T.RedFormat || tex instanceof T.DepthTexture ? 1 : tex.format === T.RGFormat ? 2 : 4;
  const bytes = tex.type === T.HalfFloatType ? 2 : tex.type === T.UnsignedByteType ? 1 : 4;
  const levels = baseOnly ? 1 : tex.mipmaps.length ||
    (tex.generateMipmaps ? 1 + Math.floor(Math.log2(Math.max(width,height))) : 1);
  let pixels = 0;
  for (let i=0; i<levels; i++) {
    pixels += width * height;
    width = Math.max(1,width >> 1); height = Math.max(1,height >> 1);
  }
  return pixels * channels * bytes;
}

/** Identities match three's attribute cache. In particular, a shadow twin
 * reuses vertex attributes but owns its instance streams. Count capacity,
 * never the current culled draw count. */
export class GpuInventory {
  private readonly seen = new Set<object>();
  readonly foliage = new Set<T.Texture>();
  bytes = 0;
  constructor(private readonly shared?: GpuInventory) {}

  /** Bind precisely the objects counted here. In particular, neither kit
   * objects nor the separately tiered foliage belong to a field window. */
  claim(ledger: EnvLedger | undefined, name: string) {
    if (!ledger?.own) return;
    for (const object of this.seen) {
      if (object instanceof T.Texture && this.foliage.has(object)) continue;
      ledger.own(name,'env',object);
      // Three wraps instance colours and vertex streams using the same array.
      if (object instanceof T.InstancedBufferAttribute) ledger.own(name,'env',object.array);
    }
  }

  private add(key: object, bytes: number) {
    if (this.seen.has(key) || this.shared?.seen.has(key)) return;
    this.seen.add(key);
    this.bytes += bytes;
  }

  separateFoliage(m: T.Material) {
    const opts = surfaceOptions.get(m);
    if (!opts?.leafDetail) return;
    for (const tex of [(m as T.MeshStandardMaterial).map,opts.leafDetail]) {
      if (tex && tex.mipmaps.length > 1 && !this.shared?.seen.has(tex)) {
        this.foliage.add(tex);
        this.add(tex,0);
      }
    }
  }

  texture(tex?: T.Texture | null, baseOnly = false) {
    if (tex) this.add(tex, textureBytes(tex,baseOnly));
  }

  compactSweep(tex: T.DataTexture) {
    this.add(tex,tex.image.width * tex.image.height * 8);
  }

  attribute(a?: T.BufferAttribute | T.InterleavedBufferAttribute | null) {
    if (!a) return;
    if ('isInterleavedBufferAttribute' in a) {
      this.add(a.data,align4(a.data.array.byteLength));
      return;
    }
    // WebGPUAttributeUtils widens non-normalized 8/16-bit integers,
    // including uint16 indices, and aligns vertex strides to four bytes.
    const bytes = a.normalized ? a.array.BYTES_PER_ELEMENT : Math.max(4,a.array.BYTES_PER_ELEMENT);
    const stride = bytes * a.itemSize;
    this.add(a,align4(a.count * (a.itemSize > 1 ? align4(stride) : stride)));
  }

  geometry(g: T.BufferGeometry) {
    this.attribute(g.index);
    for (const attr of Object.values(g.attributes)) this.attribute(attr);
    this.texture(sweepDescriptor(g)?.texture);
  }

  material(m: T.Material) {
    const src = m as T.MeshStandardMaterial;
    const opts = surfaceOptions.get(m);
    this.texture(src.map); this.texture(src.normalMap);
    this.texture(opts?.crop?.map); this.texture(opts?.leafDetail);
    this.texture(opts?.litter?.albedo); this.texture(opts?.litter?.normal); this.texture(opts?.litter?.rainAtlas);
  }

  tree(root: T.Object3D) {
    root.traverse(o => {
      if (!(o instanceof T.Mesh || o instanceof T.Line || o instanceof T.Points)) return;
      this.geometry(o.geometry);
      if (o instanceof T.InstancedMesh) {
        this.attribute(o.instanceMatrix);
        this.attribute(o.instanceColor);
      }
      if (Array.isArray(o.material)) o.material.forEach(m => this.material(m));
      else this.material(o.material);
    });
  }
}

// Capture shader-only maps (glyphs, fireflies, cloud clone, etc.) at the
// point of ownership. TSL graphs do not expose them as material.map.
export class EnvOwner extends Owner {
  readonly maps: T.Texture[] = [];
  readonly geometries: T.BufferGeometry[] = [];
  override own<A extends { dispose(): void }>(item: A): A {
    if (item instanceof T.Texture) this.maps.push(item);
    if (item instanceof T.BufferGeometry) this.geometries.push(item);
    return super.own(item);
  }
  override dispose() {
    super.dispose();
    this.maps.length = this.geometries.length = 0;
  }
}

export function fieldInventory(field: FieldEnv) {
  const kit = new GpuInventory();
  kit.separateFoliage(field.vegetationKit.leafMaterial);
  for (const part of [field.terrainKit,field.vegetationKit]) {
    for (const item of Object.values(part)) {
      if (item instanceof T.BufferGeometry) kit.geometry(item);
      if (item instanceof T.Material) kit.material(item);
      if (item instanceof T.Texture) kit.texture(item);
    }
  }
  for (const g of field.vegetationKit.crownGeometries) kit.geometry(g);
  const near = field.vegetationKit.near;
  if (near) for (const mesh of [...near.meshes,near.litter]) kit.tree(mesh);
  kit.attribute(field.terrainKit.groundIndex);
  return kit;
}

/** Called on the CPU descriptors before the material conversion. The height
 * and ground lookups use textureLoad at level 0 and never allocate a pyramid. */
export function windowInventory(win: EnvWindow, shared?: GpuInventory, compact = false) {
  const local = new GpuInventory(shared);
  if (compact) {
    const knees = kneeTexture(win);
    if (knees) local.compactSweep(knees);
    win.vegetation.group.traverse(o => {
      if (o instanceof T.Mesh && !Array.isArray(o.material)) local.separateFoliage(o.material);
    });
  }
  local.texture(win.terrain.heightTexture,true);
  local.texture(win.terrain.groundTexture,true);
  const water = waterInputs.get(win.water.mesh);
  local.texture(water?.slopes); local.texture(water?.rainAtlas);
  local.tree(win.terrain.group); local.tree(win.vegetation.group); local.tree(win.water.mesh);
  local.bytes += WATER_RECORDS * 4 * 4;
  return local;
}

export class Reservations {
  private readonly rows = new Map<string, number>();
  constructor(private readonly ledger?: EnvLedger) {}

  claim(name: string, texture: T.Texture) {
    this.ledger?.own?.(name,'env',texture);
  }

  reserve(name: string, bytes: number) {
    if (!this.ledger || this.rows.get(name) === bytes) return true;
    if (!this.ledger.reserve(name,bytes,'env')) return false;
    this.rows.set(name,bytes);
    return true;
  }

  require(name: string, bytes: number) {
    if (!this.reserve(name,bytes)) throw new RangeError(`Environment GPU budget refused ${name} (${bytes} B)`);
  }

  release(name: string) {
    if (this.rows.delete(name)) this.ledger!.release(name);
  }

  dispose() {
    for (const name of this.rows.keys()) this.release(name);
  }
}

function kneeTexture(win: EnvWindow) {
  const mesh = win.vegetation.group.getObjectByName('knees') as T.Mesh | undefined;
  return mesh && sweepDescriptor(mesh.geometry)?.texture;
}

// Only the short, normalized knee sweeps are compacted. Leave tall boles,
// their grip envelope and the WebGL2 generator in full precision. This runs
// on the detached CPU window, before any upload or material construction.
export function* packKnees(win: EnvWindow) {
  const tex = kneeTexture(win);
  if (!tex || tex.type !== T.FloatType) return;
  const source = tex.image.data as Float32Array;
  // Native conversion on Chrome. On older runtimes choose the nearer
  // neighbor of three's truncating half conversion, including subnormals.
  const Half = (globalThis as { Float16Array?: new (buffer: ArrayBuffer) => {
    set(source: Float32Array, offset: number): void;
  } }).Float16Array;
  const half = new Uint16Array(source.length);
  const target = Half && new Half(half.buffer);
  // Conversion of a whole knee atlas can take several ms even in native
  // code. Fill the final backing store in chunks and publish it only once.
  const stride = target ? 32768 : 2048;
  for (let first=0; first<source.length; first+=stride) {
    const end = Math.min(first+stride,source.length);
    if (target) target.set(source.subarray(first,end),first);
    else for (let i=first; i<end; i++) {
      const v = source[i], bits = T.DataUtils.toHalfFloat(v);
      const a = T.DataUtils.fromHalfFloat(bits), b = T.DataUtils.fromHalfFloat(bits+1);
      half[i] = Math.abs(v-b) < Math.abs(v-a) ? bits+1 : bits;
    }
    yield;
  }
  tex.image.data = half;
  tex.type = T.HalfFloatType;
  tex.needsUpdate = true;
}

// Preserve the hand-filtered alpha/normal pyramids. The top mip of each
// atlas is optional. Switch the image on the same texture identity so all
// windows and both depth and colour continue to use the same bindings.
export class FoliageTier {
  private readonly levels;
  private first = -1;
  constructor(readonly texture: T.Texture, readonly name: string, private readonly rows: Reservations) {
    this.levels = texture.mipmaps;
  }

  retireHigh() {
    if (this.first === 0) this.release();
  }

  release() {
    if (this.first < 0) return;
    this.texture.dispose();
    this.rows.release(this.name);
    this.texture.image = this.levels[0];
    this.texture.mipmaps = this.levels;
    this.first = -1;
  }

  set(smooth: boolean) {
    const first = smooth ? 1 : 0;
    if (first === this.first) return true;
    const levels = this.levels.slice(first);
    const bytes = levels.reduce((sum,level) => sum + level.width*level.height*4,0);
    // An optional upgrade can be denied. Keep the resident compact pyramid.
    if (!this.rows.reserve(this.name,bytes)) return !smooth && this.first === 1;
    this.rows.claim(this.name,this.texture);
    if (this.first >= 0) this.texture.dispose();
    this.texture.image = levels[0];
    this.texture.mipmaps = levels;
    this.texture.needsUpdate = true;
    this.first = first;
    return true;
  }
}
