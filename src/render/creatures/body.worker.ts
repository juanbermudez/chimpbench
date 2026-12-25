// Builds finer chimpanzee LOD meshes off the main thread (the SDF polygonizer takes ~100–200 ms per level), and grows
// the coats that stand on them. Replies with the geometry's typed arrays, transferred, for createCreatures to wrap in
// a BufferGeometry.
import type { BufferGeometry } from 'three';
import { buildChimpGeometry, buildPortraitGeometry } from './body';
import { COAT, growCoat, type CoatLevel } from './coat';

export interface BodyRequest { level: number; h: number; lo: boolean; /** With the skull the coat is grown on. */ vault?: boolean; coats?: CoatLevel[]; /** Level 0 or 3 with the finer head, hands and feet. */ portrait?: boolean }
export interface BodyReply {
  level: number; coat?: CoatLevel;
  attributes: Record<string, { array: Float32Array; itemSize: number }>; index: Uint16Array | Uint32Array;
}
function reply(geometry: BufferGeometry, level: number, coat?: CoatLevel) {
  const attributes: BodyReply['attributes'] = {};
  const transfer: ArrayBuffer[] = [];
  for (const [name, attr] of Object.entries(geometry.attributes)) {
    const array = attr.array as Float32Array;
    attributes[name] = { array, itemSize: attr.itemSize };
    transfer.push(array.buffer as ArrayBuffer);
  }
  const index = geometry.getIndex()!.array as Uint16Array | Uint32Array;
  transfer.push(index.buffer as ArrayBuffer);
  (self as unknown as Worker).postMessage({ level, coat, attributes, index } satisfies BodyReply, transfer);
}
self.onmessage = (event: MessageEvent<BodyRequest>) => {
  const { level, h, lo, vault = false, coats = [], portrait } = event.data;
  const geometry = portrait && (level === 0 || level === 3) ? buildPortraitGeometry(level) : buildChimpGeometry(h, lo, vault).geometry;
  // The reply takes the arrays with it, so a body that still has hair to grow is copied first.
  const roots = coats.length ? geometry.clone() : null;
  reply(geometry, level);
  if (roots) for (const coat of coats) reply(growCoat(roots, COAT[coat]), level, coat);
};
