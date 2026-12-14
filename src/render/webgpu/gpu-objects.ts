// What the device will hold for a part of the scene, object by object, before three has made any of it: the buffers
// of its geometries and instances and the textures on its materials, with the bytes three will ask the device for.
// The keys are the objects three's backend creates a resource for, which is what GpuLedger.own takes.

import * as T from 'three/webgpu';
import { textureBytes } from './ledger';

const CHANNELS: Partial<Record<T.AnyPixelFormat, number>> = {
  [T.RedFormat]: 1, [T.RedIntegerFormat]: 1, [T.AlphaFormat]: 1, [T.RGFormat]: 2, [T.RGIntegerFormat]: 2,
  // The device has no three-channel formats: three stores RGB as RGBA.
  [T.RGBFormat]: 4, [T.RGBAFormat]: 4, [T.RGBAIntegerFormat]: 4,
};
const CHANNEL_BYTES: Partial<Record<T.TextureDataType, number>> = {
  [T.UnsignedByteType]: 1, [T.ByteType]: 1, [T.HalfFloatType]: 2, [T.UnsignedShortType]: 2, [T.ShortType]: 2,
  [T.FloatType]: 4, [T.UnsignedIntType]: 4, [T.IntType]: 4,
};

/** A buffer's size is a multiple of four. */
const padded = (bytes: number): number => (bytes + 3) & ~3;
type Narrow = Int8Array | Uint8Array | Int16Array | Uint16Array;
const isNarrow = (array: ArrayLike<number>): array is Narrow =>
  array instanceof Int8Array || array instanceof Uint8Array || array instanceof Int16Array || array instanceof Uint16Array;

/**
 * Bytes of the buffer three makes for an attribute, an index or an interleaved buffer (WebGPUAttributeUtils.js
 * createAttribute): 8 and 16 bit integers that are not normalized are widened to 32 bits, an item whose bytes are
 * not a multiple of four is padded to one, and the whole is rounded up to four. An interleaved buffer goes as it is.
 */
export function attributeBytes(a: T.BufferAttribute | T.InterleavedBuffer | T.InterleavedBufferAttribute): number {
  const interleaved = (a as T.InterleavedBufferAttribute).isInterleavedBufferAttribute ? (a as T.InterleavedBufferAttribute).data
    : (a as T.InterleavedBuffer).isInterleavedBuffer ? a as T.InterleavedBuffer : null;
  if (interleaved) return padded((interleaved.array as ArrayBufferView).byteLength);
  const attribute = a as T.BufferAttribute, array = attribute.array as ArrayLike<number> & ArrayBufferView & { BYTES_PER_ELEMENT: number };
  const element = !attribute.normalized && isNarrow(array) ? 4 : array.BYTES_PER_ELEMENT;
  const item = attribute.itemSize, stride = item * element;
  // A storage buffer cannot hold packed vec3: three stores each as a vec4.
  const storage = (attribute as { isStorageBufferAttribute?: boolean }).isStorageBufferAttribute || (attribute as { isStorageInstancedBufferAttribute?: boolean }).isStorageInstancedBufferAttribute;
  if (storage && item === 3) return padded(attribute.count * 4 * element);
  if (item > 1 && stride % 4 !== 0) return padded(attribute.count * Math.ceil(stride / 4) * 4);
  return padded(array.length * element);
}

/**
 * Bytes of the texture three makes for `texture`: every level three asks for (its own mipmaps if it has them, a full
 * chain if it generates them, else one), every layer, at the texel size of its format and type. A compressed
 * texture is the sum of the levels it carries. Zero while it has no image.
 */
export function threeTextureBytes(texture: T.Texture): number {
  const image = texture.image as { width?: number; height?: number; depth?: number } | null | undefined;
  const w = image?.width ?? 0, h = image?.height ?? 0;
  if (!(w > 0) || !(h > 0)) return 0;
  const layers = (texture as T.CubeTexture).isCubeTexture ? 6 : image?.depth ?? 1, own = texture.mipmaps?.length ?? 0;
  if ((texture as T.CompressedTexture).isCompressedTexture) {
    let bytes = 0;
    for (const level of texture.mipmaps as { data?: ArrayBufferView }[]) bytes += level.data?.byteLength ?? 0;
    return bytes;
  }
  const packed = texture.type === T.UnsignedInt5999Type || texture.type === T.UnsignedInt101111Type || texture.format === T.DepthFormat;
  const texel = packed ? 4 : texture.format === T.DepthStencilFormat ? 8 : (CHANNELS[texture.format] ?? 4) * (CHANNEL_BYTES[texture.type] ?? 1);
  const levels = own > 0 ? own : texture.generateMipmaps ? Math.floor(Math.log2(Math.max(w, h))) + 1 : 1;
  return textureBytes(w, h, layers, 1, 1, texel, levels);
}

type Drawn = T.Object3D & {
  geometry?: T.BufferGeometry; material?: T.Material | T.Material[];
  instanceMatrix?: T.BufferAttribute; instanceColor?: T.BufferAttribute | null;
};

/**
 * The buffers under `roots` that will not reach the device after all: those of a geometry that is being drawn (one
 * of its buffers is `resident`) which are not there themselves, because no material drawn so far reads them. Each
 * once, with the bytes it was listed for.
 */
export function eachUnread(roots: Iterable<T.Object3D>, resident: (object: object) => boolean, visit: (buffer: object, bytes: number) => void): void {
  const seen = new Set<object>();
  for (const root of roots) root.traverse(object => {
    const geometry = (object as Drawn).geometry;
    if (!geometry || seen.has(geometry)) return;
    seen.add(geometry);
    const held: (T.BufferAttribute | T.InterleavedBuffer)[] = [];
    for (const name in geometry.attributes) {
      const a = geometry.attributes[name] as T.BufferAttribute | T.InterleavedBufferAttribute;
      held.push((a as T.InterleavedBufferAttribute).isInterleavedBufferAttribute ? (a as T.InterleavedBufferAttribute).data : a as T.BufferAttribute);
    }
    if (geometry.index) held.push(geometry.index);
    if (!held.some(resident)) return;
    for (const buffer of held) {
      if (seen.has(buffer) || resident(buffer)) continue;
      seen.add(buffer);
      visit(buffer, attributeBytes(buffer));
    }
  });
}

type GraphNode = { isNode?: boolean; isTextureNode?: boolean; value?: unknown; traverse?(visit: (node: GraphNode) => void): void };

/**
 * The objects three will make a GPU resource for under `roots`, and `textures` besides, each with the bytes the
 * device will hold for it. Adds to `into`.
 *
 *  - every buffer attribute and index once, an interleaved attribute by its buffer;
 *  - an instanced mesh's matrices and colours by their arrays: three never uploads those two attributes
 *    themselves, it wraps their arrays in buffers of its own (nodes/accessors/Instance.js);
 *  - every texture a material holds in a property of its own, or samples from one of its node graphs.
 *
 * An attribute no material reads is listed and never uploaded, so the sum can be a little over what arrives.
 */
export function gpuObjects(roots: Iterable<T.Object3D>, textures: Iterable<T.Texture | null | undefined> = [], into = new Map<object, number>()): Map<object, number> {
  const attribute = (a: T.BufferAttribute | T.InterleavedBufferAttribute | null | undefined) => {
    if (!a) return;
    const held = (a as T.InterleavedBufferAttribute).isInterleavedBufferAttribute ? (a as T.InterleavedBufferAttribute).data : a as T.BufferAttribute;
    if (!into.has(held)) into.set(held, attributeBytes(held));
  };
  const instances = (a: T.BufferAttribute | null | undefined) => {
    const array = a?.array as ArrayBufferView | undefined;
    if (array && !into.has(array)) into.set(array, padded(array.byteLength));
  };
  const texture = (t: unknown) => {
    const tex = t as T.Texture | null | undefined;
    if (tex?.isTexture && !into.has(tex)) into.set(tex, threeTextureBytes(tex));
  };
  const sampled = (node: GraphNode) => { if (node.isTextureNode) texture(node.value); };
  const materials = new Set<T.Material>();
  for (const root of roots) root.traverse(object => {
    const drawn = object as Drawn;
    if (drawn.geometry) {
      for (const name in drawn.geometry.attributes) attribute(drawn.geometry.attributes[name]);
      attribute(drawn.geometry.index);
    }
    instances(drawn.instanceMatrix); instances(drawn.instanceColor);
    for (const material of Array.isArray(drawn.material) ? drawn.material : drawn.material ? [drawn.material] : []) {
      if (materials.has(material)) continue;
      materials.add(material);
      const fields = material as unknown as Record<string, unknown>;
      for (const key in fields) {
        const value = fields[key] as GraphNode | null | undefined;
        if (value?.isNode && typeof value.traverse === 'function') value.traverse(sampled);
        else texture(value);
      }
    }
  });
  for (const t of textures) texture(t);
  return into;
}
