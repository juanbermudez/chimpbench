import * as T from 'three/webgpu';
import { attribute, dFdx, dFdy, int, mix, positionWorld, texture, uv, varying, vec2, vec3, vec4 } from 'three/tsl';
import type { AssetHandle } from '../assets/types';
import type { PatchOptions } from '../env/shared';
import type { F, V2, V3 } from './tsl-env';

export type ArrayMap = T.DataArrayTexture | T.CompressedArrayTexture;
/** `scan` marks the 2K pack: colour in `ah`, and normal XY, height and roughness in `nr`, with occlusion in the colour. */
export type ArrayPair = { readonly ah: ArrayMap; readonly nr: ArrayMap; readonly scan?: boolean };
type Request<Map> = (id: string) => Pick<AssetHandle<Map>, 'value'>;

export interface KibaleMaterialSet {
  readonly generation: number;
  readonly ground?: ArrayPair;
  readonly wood?: ArrayPair;
  readonly leaves?: { readonly ac: T.Texture; readonly nt: T.Texture; readonly scan?: boolean };
}

function arrayPair(ah: ArrayMap | null, nr: ArrayMap | null, layers: number, previous?: ArrayPair) {
  if (ah?.image.depth !== layers || nr?.image.depth !== layers) return;
  return previous?.ah === ah && previous.nr === nr ? previous : { ah, nr };
}

function is2D(map: T.Texture | null): map is T.Texture {
  return !!map && !map.isArrayTexture && !(map instanceof T.DataArrayTexture) &&
    !(map instanceof T.CompressedArrayTexture) && !(map instanceof T.Data3DTexture) && !(map instanceof T.CubeTexture);
}

/** Request once per manager. Read once at a frame boundary and retain the snapshot through a whole window build. */
export function createKibaleMaterials(array: Request<ArrayMap>, single: Request<T.Texture>) {
  const groundAH = array('kibale/ground_512_ah'), groundNR = array('kibale/ground_256_nr');
  const woodAH = array('kibale/woodstone_512_ah'), woodNR = array('kibale/woodstone_256_nr');
  const leafAC = single('kibale/leaf_1k_ac'), leafNT = single('kibale/leaf_512_nt');
  let set: KibaleMaterialSet = { generation: 0 };
  return (): KibaleMaterialSet => {
    const ground = arrayPair(groundAH.value,groundNR.value,7,set.ground);
    const wood = arrayPair(woodAH.value,woodNR.value,4,set.wood);
    const ac = leafAC.value, nt = leafNT.value;
    const leaves = is2D(ac) && is2D(nt) ? (set.leaves?.ac === ac && set.leaves.nt === nt ? set.leaves : { ac, nt }) : undefined;
    if (ground !== set.ground || wood !== set.wood || leaves !== set.leaves) {
      set = { generation: set.generation + 1, ground, wood, leaves };
    }
    return set;
  };
}

// Layer, repeat in metres, dry and wet roughness from kibale.surfaces.json.
const recipes = {
  litter: [0,.70,.85,.45], humus: [1,.68,.90,.40], laterite: [2,.70,.80,.30],
  moss: [3,.56,.75,.50], mud: [4,.64,.70,.15], gravel: [5,.70,.80,.20], roots: [6,.70,.79,.35],
  pale: [0,.65,.78,.43], fissured: [1,.70,.84,.40], rotten: [2,.65,.90,.51], mineral: [3,.70,.78,.22],
} as const;

// The 2K bark is one whole wrap, about 1.1 m, so its V repeat matches.
const scanRepeat: Partial<Record<keyof typeof recipes, number>> = { pale: 1.1, fissured: 1.1, rotten: 1.1, mineral: 1.7 };

type Layer = { ah: T.Node<'vec4'>; nr: T.Node<'vec4'> };
export function kibaleLayer(pair: ArrayPair, name: keyof typeof recipes, metres: V2, wet: F): Layer {
  const [layer,scaled,dry,soaked] = recipes[name], repeat = pair.scan ? scanRepeat[name] ?? 2 : scaled;
  // Bole U already counts whole turns so the seam closes at any radius.
  const q = name === 'pale' || name === 'fissured' ? vec2(metres.x,metres.y.div(repeat)) : metres.div(repeat);
  const dx = dFdx(q), dy = dFdy(q);
  // Both delivery paths can return clamp samplers. Wrap only after computing the footprint.
  const tap = (map: ArrayMap) => texture(map,pair.scan ? q : q.fract()).depth(int(layer)).grad(dx,dy);
  const ah = tap(pair.ah), nr = tap(pair.nr);
  if (pair.scan) return { ah: vec4(ah.rgb,nr.b), nr: vec4(nr.rg,nr.a.add(wet.mul(soaked-dry)).clamp(.04,1),1) };
  const rough = nr.b.add(wet.mul(soaked-dry)).clamp(.04,1);
  return { ah, nr: vec4(nr.rg,rough,nr.a) };
}

export function blendLayer(a: Layer, b: Layer, mask: F): Layer {
  const edge = mask.mul(mask.oneMinus());
  const w = mask.add(edge.mul(b.ah.a.sub(a.ah.a)));
  return { ah: mix(a.ah,b.ah,w), nr: mix(a.nr,b.nr,w) };
}

// Derive the frame from the actual deformed surface. Stored rows run down, OpenGL normal Y points up.
export function kibaleNormal(n: V3, coord: V2, rg: V2, strength: F) {
  const dx = dFdx(coord), dy = dFdy(coord), px = dFdx(positionWorld), py = dFdy(positionWorld);
  const det = dx.x.mul(dy.y).sub(dx.y.mul(dy.x));
  const axis = px.mul(dy.y).sub(py.mul(dx.y)).mul(det.sign());
  const tangent = axis.sub(n.mul(n.dot(axis)));
  const t = tangent.div(tangent.length().max(1e-8)), b = n.cross(t);
  const handed = b.dot(px.mul(dy.x).sub(py.mul(dx.x))).mul(det.sign()).sign();
  const xy = rg.mul(2).sub(1);
  const z = xy.dot(xy).oneMinus().max(0).sqrt();
  const mapped = t.mul(xy.x).add(b.mul(handed).mul(xy.y)).add(n.mul(z));
  return mix(n,mapped,strength.mul(handed.abs())).normalize();
}

// These meshes have no UVs. Both side projections run along the log's local X axis.
export function kibaleProjection(pair: ArrayPair, name: 'rotten'|'mineral'|'fissured', p: V3, axis: V3, n: V3, wet: F, strength: F) {
  const plane = (q: V2) => {
    const layer = kibaleLayer(pair,name,q,wet);
    return { ...layer, normal: kibaleNormal(n,q,layer.nr.rg,strength) };
  };
  const x = plane(p.yz), y = plane(p.zx), z = plane(p.yx);
  const w = axis.abs().pow(4).mul(vec3(x.ah.a,y.ah.a,z.ah.a).add(.5));
  const k = w.div(w.x.add(w.y).add(w.z).max(1e-6));
  return {
    color: x.ah.rgb.mul(k.x).add(y.ah.rgb.mul(k.y)).add(z.ah.rgb.mul(k.z)),
    normal: x.normal.mul(k.x).add(y.normal.mul(k.y)).add(z.normal.mul(k.z)).normalize(),
    rough: vec3(x.nr.b,y.nr.b,z.nr.b).dot(k),
    ao: vec3(x.nr.a,y.nr.a,z.nr.a).dot(k),
    height: vec3(x.ah.a,y.ah.a,z.ah.a).dot(k),
  };
}

// One source cell per geometry, including shadow lobes. UVs at .5 belong to both adjacent
// cells, so choose the source once for the mesh, never by flooring a vertex or fragment.
export function kibaleLeafLayout(geometry: T.BufferGeometry, o: PatchOptions) {
  if (!o.foliage && !o.a2c) return;
  const attr = geometry.getAttribute('uv');
  if (!attr?.count) return;
  const bounds = new T.Box2(), point = new T.Vector2();
  for (let i=0; i<attr.count; i++) bounds.expandByPoint(point.set(attr.getX(i),attr.getY(i)));
  const column = bounds.max.x <= .5 ? 0 : 1;
  let cell: number;
  if (o.wind === 'crown') {
    cell = o.keep ? 2 : column; // ficus, mimusops, secondary shrub
    // A trimmed shoot hull still uses a full half-cell of the old atlas.
    bounds.min.set(column*.5,.5);
    bounds.max.set(column*.5+.5,1);
  } else if (o.plantProfile) {
    cell = column === 0 ? 3 : 4; // fern, or the first of the three broad plant variants
  } else {
    cell = 7; // Both litter batches use a cropped spray, not a full source cell.
  }
  const size = bounds.getSize(new T.Vector2());
  if (!size.x || !size.y) return;
  const scale = new T.Vector2(.25/size.x,-.5/size.y);
  const offset = new T.Vector2((cell%4)*.25,Math.floor(cell/4)*.5+.5).sub(bounds.min.multiply(scale));
  return { cell, scale, offset };
}

export function kibaleLeaf(maps: NonNullable<KibaleMaterialSet['leaves']>, geometry: T.BufferGeometry,
                           o: PatchOptions, center: V3) {
  const layout = kibaleLeafLayout(geometry,o);
  if (!layout) return;
  const { cell, scale, offset } = layout;
  let shift: V2 = vec2(0);
  if (cell === 4) {
    // Keep all three blades of a tuft together through wind, tile wraps and instance repacking.
    const seed = o.nearField ? attribute('aSeed','vec4').w : center.xz.dot(vec2(.7548777,.5698403)).fract();
    shift = vec2(seed.mul(3).floor().min(2).mul(.25),0);
  }
  const coord = varying(uv().mul(vec2(scale)).add(vec2(offset)).add(shift));
  const origin = varying(vec2((cell%4)*.25,Math.floor(cell/4)*.5).add(shift));
  const dx = dFdx(coord), dy = dFdy(coord);
  // The bake preserves coverage down to eight texels across a cell. Keep trilinear footprints
  // inside the cell on both the native pyramid and the smaller WebP fallback.
  const footprint = dx.length().max(dy.length());
  const limit = footprint.mul(32).max(1);
  const tap = (map: T.Texture) => {
    const width = (map.image as {width: number}).width;
    const guard = footprint.max(1/width).min(1/32);
    const q = coord.max(origin.add(guard)).min(origin.add(vec2(.25,.5)).sub(guard));
    return texture(map,q).grad(dx.div(limit),dy.div(limit));
  };
  return { coord, ac: tap(maps.ac), nt: tap(maps.nt) };
}
