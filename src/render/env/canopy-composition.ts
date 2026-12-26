import * as THREE from 'three';
import { simplex2d } from 'math/noise';
import type { Tree, World } from '../../types';
import type { ArtAssetManager, Compression } from '../assets/types';
import { FIELD_TILE, tileSeed } from './field';
import { rng } from './shared';
import type { RiverInfo } from './terrain';

// Layer order, width and leaf tint match the shipped crown bake and vegetation.ts.
const profiles = [
  ['ficus-mucuso', /ficus mucuso/i, 1.35, 0x8dbb62],
  ['ficus', /ficus/i, 1.15, 0x78a955],
  ['uvariopsis', /uvariopsis/i, .8, 0x5f8c4b],
  ['pseudospondias', /pseudospondias/i, 1.15, 0x94c066],
  ['chrysophyllum', /chrysophyllum/i, .95, 0x84ae5a],
  ['pterygota', /pterygota/i, 1.25, 0xa3c86e],
  ['mimusops', /mimusops/i, 1, 0x5f8a48],
  ['celtis', /celtis/i, .95, 0x86b15c],
  ['column', null, .9, 0x7aa452],
  ['narrow', null, .8, 0x557f42],
  ['dome', null, 1, 0x688f47],
  ['spread', null, 1.15, 0x96bd66],
] as const;

export interface CanopyCrown {
  x: number; z: number; height: number; radius: number; yaw: number; tint: number;
  layer: number; tree: Tree | null;
}

export function treeCrown(seed: number, tree: Tree): CanopyCrown {
  const index = profiles.findIndex(([,match]) => match?.test(tree.species));
  const layer = index < 0 ? 10 : index;
  const [,, width, tint] = profiles[layer];
  return { tree, layer, x: tree.position[0], z: tree.position[2], height: Math.max(5,tree.height),
    radius: Math.max(1.8,tree.canopy * width), yaw: rng(tileSeed(seed,tree.id,7,21))() * Math.PI * 2, tint };
}

type Stand = Pick<World, 'seed' | 'trees' | 'size'>;
type Stream = Pick<RiverInfo, 'points' | 'tangents' | 'halfWidth' | 'width'>;

// Sweep the whole stand once, before clipping any windows. Only the current and
// preceding tile rows of filler stems can still exclude another candidate.
function visitStand(world: Stand, bank: (x: number, z: number) => boolean, emit: (c: CanopyCrown) => void) {
  const { seed, size } = world, half = size / 2;
  const bin = 16, stride = Math.ceil(size / bin) + 2;
  const stems: ({ x: number; z: number; r: number }[] | undefined)[] = new Array(stride * stride);
  const cell = (v: number) => 1 + Math.floor((v + half) / bin);
  function add(x: number, z: number, r: number) {
    const i = cell(z) * stride + cell(x);
    (stems[i] ??= []).push({ x, z, r });
  }
  function occupied(x: number, z: number, r: number) {
    const i = cell(z) * stride + cell(x);
    for (let j = i - stride; j <= i + stride; j += stride) for (let k = j-1; k <= j+1; k++) {
      const list = stems[k];
      if (list) for (const s of list) if ((s.x-x)**2 + (s.z-z)**2 <= (s.r+r)**2) return true;
    }
    return false;
  }
  for (const tree of world.trees) {
    const c = treeCrown(seed,tree);
    add(c.x,c.z,Math.max(2,c.radius * .6));
    emit(c);
  }

  const habitat = simplex2d.create(seed + 3571);
  const end = Math.ceil(half / FIELD_TILE);
  for (let tz = -end; tz < end; tz++) {
    for (let tx = -end; tx < end; tx++) for (let i = 0; i < 56; i++) {
      // Same candidate stream as vegetationSteps, including its first lean angle.
      const roll = rng(tileSeed(seed,tx * 4096 + i,tz,22));
      const x = (tx + roll()) * FIELD_TILE, z = (tz + roll()) * FIELD_TILE;
      if (Math.abs(x) >= half || Math.abs(z) >= half || bank(x,z)) continue;
      const low = roll() < .65, layer = 8 + Math.floor(roll()*4);
      const height = low ? 6 + roll()*9 : 14 + roll()*12;
      const base = low ? 2 + roll()*2 : 3.5 + roll()*3.5;
      const yaw = roll()*Math.PI*2;
      const gap = simplex2d.sample(habitat,x*.008,z*.008);
      if (roll() < THREE.MathUtils.smoothstep(gap,.28,.72) || occupied(x,z,base*.5)) continue;
      add(x,z,base*.5);
      const [,,width,tint] = profiles[layer];
      emit({ tree:null, layer, x, z, height, radius:Math.max(1.8,base*width), yaw, tint });
    }
    const past = cell(tz * FIELD_TILE) - 1;
    if (past > 0) stems.fill(undefined, Math.max(0,past - FIELD_TILE/bin) * stride, past * stride);
  }
}

// One mipmapped, scene-owned RGBA8 map. R is crown height / 40 m, G is
// fractional cover and A is the open stream corridor. Inside that corridor
// B stores signed distance in stream half-widths in place of the leaf palette.
export const STREAM_DISTANCE_RANGE = 12;
export function createCanopyComposition(world: Stand, river: Stream) {
  const size = world.size, side = Math.min(640, Math.ceil(size / 8)), step = size / side;
  const pixels = new Uint8Array(4 * side * side);
  const coord = (v: number) => v / step + (side - 1) / 2;
  const index = (i: number, j: number) => 4 * (j * side + i);
  for (let k = 0; k < river.points.length; k++) {
    const p = river.points[k], x = coord(p.x), z = coord(p.z);
    const tangent = river.tangents[k], width = river.halfWidth[k] ?? river.width;
    const radius = width + 4, extent = radius/step + 1;
    for (let j = Math.max(0,Math.ceil(z-extent)); j <= Math.min(side-1,z+extent); j++)
      for (let i = Math.max(0,Math.ceil(x-extent)); i <= Math.min(side-1,x+extent); i++) {
        const d = Math.sqrt((i-x)**2+(j-z)**2)*step;
        const a = index(i,j)+3;
        const margin = Math.round(255*(1-THREE.MathUtils.smoothstep(d,radius,radius+step)));
        if (margin <= pixels[a]) continue;
        const signed = ((j-z)*tangent.x - (i-x)*tangent.z)*step/width;
        pixels[a] = margin;
        pixels[a-1] = Math.round(255*THREE.MathUtils.clamp(.5+signed/(2*STREAM_DISTANCE_RANGE),0,1));
      }
  }
  const bank = (x: number, z: number) => pixels[index(Math.round(coord(x)),Math.round(coord(z)))+3] >= 192;
  visitStand(world,bank,c => {
    const x = coord(c.x), z = coord(c.z), r = c.radius / step;
    const reach = r + .7, cs = Math.cos(c.yaw), sn = Math.sin(c.yaw);
    const palette = ((c.tint >> 8 & 255) - 120) * 3;
    for (let j = Math.max(0,Math.ceil(z-reach)); j <= Math.min(side-1,z+reach); j++)
      for (let i = Math.max(0,Math.ceil(x-reach)); i <= Math.min(side-1,x+reach); i++) {
        const k = index(i,j), dx = i-x, dz = j-z;
        const d = Math.sqrt((dx*cs+dz*sn)**2 + 1.45*(dz*cs-dx*sn)**2);
        const cover = THREE.MathUtils.clamp(r+.7-d,0,1) * (1-pixels[k+3]/255);
        if (cover <= 0) continue;
        const h = Math.min(255,Math.round(255 * c.height/40 * Math.min(1,cover*1.6)));
        if (h > pixels[k]) {
          pixels[k] = h;
          if (!pixels[k+3]) pixels[k+2] = palette;
        }
        pixels[k+1] += Math.round((255-pixels[k+1])*cover);
      }
  });
  const texture = new THREE.DataTexture(pixels,side,side);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return { texture, size };
}

interface CrownLayer {
  id: string;
  center: [number, number, number];
  radius: number;
}
export interface Crown192 {
  readonly ac: THREE.CompressedArrayTexture;
  readonly nd: THREE.CompressedArrayTexture;
  readonly layers: readonly CrownLayer[];
}

function crownLayers(bytes: ArrayBuffer): CrownLayer[] | null {
  try {
    const crown = JSON.parse(new TextDecoder().decode(bytes)).crown;
    if (crown?.orientation !== 'rd' || crown.maxMip !== 3 || !Array.isArray(crown.atlas) || crown.atlas.length !== 2 ||
        crown.atlas[0] !== 8 || crown.atlas[1] !== 8 ||
        !Array.isArray(crown.layers) || crown.layers.length !== profiles.length) return null;
    return crown.layers.every((l: CrownLayer,i: number) => l?.id === profiles[i][0] &&
      Array.isArray(l.center) && l.center.length === 3 && l.center.every(Number.isFinite) &&
      Number.isFinite(l.radius) && l.radius > 0) ? crown.layers : null;
  } catch {
    return null;
  }
}

function validCrownArray(tex: unknown, color: boolean): tex is THREE.CompressedArrayTexture {
  if (!(tex instanceof THREE.CompressedArrayTexture) || tex.image.width !== 192 || tex.image.height !== 192 ||
      tex.image.depth !== profiles.length || tex.mipmaps.length !== 4 || tex.flipY ||
      tex.colorSpace !== (color ? THREE.SRGBColorSpace : THREE.NoColorSpace)) return false;
  for (let i=0; i<4; i++) {
    const m = tex.mipmaps[i];
    if (m?.width !== (192 >> i) || m.height !== m.width ||
        m.data?.byteLength !== m.width * m.height * profiles.length) return false;
  }
  return true;
}

// Call after adapter negotiation. Poll after the manager pump at frame boundaries.
// Assets owns all three handles, including their cancellation on a scene change.
export function requestCrown192(assets: Pick<ArtAssetManager,'request'>, compression: Compression, priority: number): () => Crown192 | null {
  if (!compression.bc && !compression.etc2) return () => null;
  const ac = assets.request('kibale/crown_192_ac',priority);
  const nd = assets.request('kibale/crown_192_nd',priority);
  const metadata = assets.request<ArrayBuffer>('kibale/kibale-materials',priority);
  let current: { ac: unknown; nd: unknown; source: ArrayBuffer; pack: Crown192 | null } | undefined;
  return () => {
    if (ac.state !== 'ready' || nd.state !== 'ready' || metadata.state !== 'ready' || !metadata.value) {
      current = undefined;
      return null;
    }
    if (current && current.ac === ac.value && current.nd === nd.value && current.source === metadata.value)
      return current.pack;
    const layers = crownLayers(metadata.value);
    const pack = layers && validCrownArray(ac.value,true) && validCrownArray(nd.value,false)
      ? { ac:ac.value, nd:nd.value, layers } : null;
    current = { ac:ac.value, nd:nd.value, source:metadata.value, pack };
    return pack;
  };
}
