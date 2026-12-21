import * as THREE from 'three';
import { simplex2d } from 'math/noise';
import type { Tree, World } from '../../types';
import { FIELD_TILE, tileSeed } from './field';
import { rng } from './shared';
import type { RiverInfo } from './terrain';

// Layer order, width and leaf tint match the shipped crown bake and vegetation.ts.
const profiles = [
  [/ficus mucuso/i, 1.35, 0x8dbb62], [/ficus/i, 1.15, 0x78a955],
  [/uvariopsis/i, .8, 0x5f8c4b], [/pseudospondias/i, 1.15, 0x94c066],
  [/chrysophyllum/i, .95, 0x84ae5a], [/pterygota/i, 1.25, 0xa3c86e],
  [/mimusops/i, 1, 0x5f8a48], [/celtis/i, .95, 0x86b15c],
  [null, .9, 0x7aa452], [null, .8, 0x557f42], [null, 1, 0x688f47], [null, 1.15, 0x96bd66],
] as const;

export interface CanopyCrown {
  x: number; z: number; height: number; radius: number; yaw: number; tint: number;
  layer: number; tree: Tree | null;
}

export function treeCrown(seed: number, tree: Tree): CanopyCrown {
  const index = profiles.findIndex(([match]) => match?.test(tree.species));
  const layer = index < 0 ? 10 : index;
  const [, width, tint] = profiles[layer];
  return { tree, layer, x: tree.position[0], z: tree.position[2], height: Math.max(5,tree.height),
    radius: Math.max(1.8,tree.canopy * width), yaw: rng(tileSeed(seed,tree.id,7,21))() * Math.PI * 2, tint };
}

type Stand = Pick<World, 'seed' | 'trees' | 'size'>;
type Stream = Pick<RiverInfo, 'points' | 'halfWidth' | 'width'>;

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
      const [,width,tint] = profiles[layer];
      emit({ tree:null, layer, x, z, height, radius:Math.max(1.8,base*width), yaw, tint });
    }
    const past = cell(tz * FIELD_TILE) - 1;
    if (past > 0) stems.fill(undefined, Math.max(0,past - FIELD_TILE/bin) * stride, past * stride);
  }
}

// One mipmapped, scene-owned RGBA8 map. R is crown height / 40 m, G is
// fractional cover, B is leaf palette and A is the open stream corridor.
export function createCanopyComposition(world: Stand, river: Stream) {
  const size = world.size, side = Math.min(640, Math.ceil(size / 8)), step = size / side;
  const pixels = new Uint8Array(4 * side * side);
  const coord = (v: number) => v / step + (side - 1) / 2;
  const index = (i: number, j: number) => 4 * (j * side + i);
  for (let k = 0; k < river.points.length; k++) {
    const p = river.points[k], x = coord(p.x), z = coord(p.z);
    const radius = (river.halfWidth[k] ?? river.width) + 4, extent = radius/step + 1;
    for (let j = Math.max(0,Math.ceil(z-extent)); j <= Math.min(side-1,z+extent); j++)
      for (let i = Math.max(0,Math.ceil(x-extent)); i <= Math.min(side-1,x+extent); i++) {
        const d = Math.sqrt((i-x)**2+(j-z)**2)*step;
        const a = index(i,j)+3;
        pixels[a] = Math.max(pixels[a],Math.round(255*(1-THREE.MathUtils.smoothstep(d,radius,radius+step))));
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
          pixels[k+2] = palette;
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
