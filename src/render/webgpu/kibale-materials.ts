import * as T from 'three/webgpu';
import { dFdx, dFdy, int, mix, positionWorld, texture, vec2, vec4 } from 'three/tsl';
import type { AssetHandle } from '../assets/types';
import type { F, V2, V3 } from './tsl-env';

type ArrayMap = T.DataArrayTexture | T.CompressedArrayTexture;
type ArrayPair = { readonly ah: ArrayMap; readonly nr: ArrayMap };
type Request<Map> = (id: string) => Pick<AssetHandle<Map>, 'value'>;

export interface KibaleMaterialSet {
  readonly generation: number;
  readonly ground?: ArrayPair;
  readonly wood?: ArrayPair;
  readonly leaves?: { readonly ac: T.Texture; readonly nt: T.Texture };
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

type Layer = { ah: T.Node<'vec4'>; nr: T.Node<'vec4'> };
export function kibaleLayer(pair: ArrayPair, name: keyof typeof recipes, metres: V2, wet: F): Layer {
  const [layer,repeat,dry,soaked] = recipes[name];
  // Bole U already counts whole turns so the seam closes at any radius.
  const q = name === 'pale' || name === 'fissured' ? vec2(metres.x,metres.y.div(repeat)) : metres.div(repeat);
  const dx = dFdx(q), dy = dFdy(q);
  // Both delivery paths can return clamp samplers. Wrap only after computing the footprint.
  const tap = (map: ArrayMap) => texture(map,q.fract()).depth(int(layer)).grad(dx,dy);
  const ah = tap(pair.ah), nr = tap(pair.nr);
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
