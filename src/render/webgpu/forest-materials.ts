// The scanned forest pack: 2K colour arrays with normal, height and roughness packed beside them, and one foliage
// array for the forest floor, the crowns and the dead leaves. scripts/assets/forest-bake.ts writes the files.
import * as T from 'three/webgpu';
import { attribute, dFdx, dFdy, float, sampler, texture, uv, varying, vec2, vec4, wgslFn } from 'three/tsl';
import type { AssetHandle } from '../assets/types';
import type { ArrayMap, ArrayPair, KibaleMaterialSet } from './kibale-materials';
import type { F, V2, V3 } from './tsl-env';

export const SPRAY_LAYER = 6, LITTER_LAYER = 7;
/** The pack's textures, which Smooth takes at half detail. */
export const FOREST_TEXTURES = ['ground_2k_c', 'ground_1k_nhr', 'wood_2k_c', 'wood_1k_nhr', 'foliage_2k_c', 'foliage_1k_nta'].map(name => `forest/${name}`);
type Request = (id: string) => Pick<AssetHandle<ArrayMap>, 'value' | 'state'>;

/**
 * The scan pack where the device has it, piece by piece as each pair arrives. The older set is asked for only when a
 * piece cannot be had, so a healthy load holds one copy of each surface.
 */
export function createForestMaterials(array: Request, older: () => () => KibaleMaterialSet) {
  const pair = (color: string, data: string, layers: number) => {
    const c = array(color), d = array(data);
    let made: ArrayPair | undefined;
    return {
      get failed() { return c.state === 'failed' || d.state === 'failed'; },
      read() {
        const ah = c.value, nr = d.value;
        if (ah?.image.depth !== layers || nr?.image.depth !== layers) return;
        if (made?.ah === ah && made.nr === nr) return made;
        for (const map of [ah, nr]) { map.wrapS = map.wrapT = T.RepeatWrapping; map.anisotropy = 8; }
        return made = { ah, nr, scan: true };
      },
    };
  };
  const ground = pair('forest/ground_2k_c', 'forest/ground_1k_nhr', 7);
  const wood = pair('forest/wood_2k_c', 'forest/wood_1k_nhr', 4);
  const foliage = pair('forest/foliage_2k_c', 'forest/foliage_1k_nta', 8);
  let fallback: (() => KibaleMaterialSet) | undefined, set: KibaleMaterialSet = { generation: 0 };
  return (): KibaleMaterialSet => {
    if (ground.failed || wood.failed || foliage.failed) fallback ??= older();
    const base = fallback?.(), leaf = foliage.read();
    const next = {
      ground: ground.read() ?? (ground.failed ? base?.ground : undefined),
      wood: wood.read() ?? (wood.failed ? base?.wood : undefined),
      leaves: leaf ? (set.leaves?.ac === leaf.ah ? set.leaves : { ac: leaf.ah, nt: leaf.nr, scan: true }) : foliage.failed ? base?.leaves : undefined,
    };
    if (next.ground !== set.ground || next.wood !== set.wood || next.leaves !== set.leaves) set = { generation: set.generation + 1, ...next };
    return set;
  };
}

// Seven ground layers: litter, humus, laterite, moss, mud, gravel, dark litter. Two offset copies of each layer cross
// over along a noise contour, so the 2 m tile never lines up with itself. Layers without weight are not sampled. Near
// the eye the ray is walked through the strongest layer's height, which gives leaves and stones real parallax.
const ground = wgslFn(`
fn forestGround(cm: texture_2d_array<f32>, cs: sampler, dm: texture_2d_array<f32>, ds: sampler, w0: vec4f, w1: vec4f,
                m: vec2f, dx: vec2f, dy: vec2f, ray: vec3f, pick: f32, relief: f32) -> mat4x4f {
  var rep=array<f32,7>(1.7,2.1,1.6,2.6,1.5,1.3,1.9);
  var deep=array<f32,7>(.024,.014,.008,.026,.010,.034,.022);
  var w=array<f32,7>(w0.x,w0.y,w0.z,w0.w,w1.x,w1.y,w1.z);
  let l=pick*9.;
  let i=floor(l);
  let f=l-i;
  let oa=sin(vec2f(3.1,7.3)*i);
  let ob=sin(vec2f(3.1,7.3)*(i+1.));
  var p=m;
  var walked=1.;
  if(relief>.01) {
    var top=0; var first=0.; var second=0.;
    for(var k=0;k<7;k++) {
      if(w[k]>first) { second=first; first=w[k]; top=k; } else { second=max(second,w[k]); }
    }
    let gain=relief*smoothstep(.10,.24,abs(f-.5))*smoothstep(.04,.3,first-second);
    let slide=ray.xz/max(ray.y,.42*length(ray))*deep[top]*gain;
    let o=select(oa,ob,f>.5);
    let r=rep[top];
    var last=1.; var above=1.;
    for(var s=0;s<18;s++) {
      let z=1.-f32(s)/18.;
      let q=m-slide*(.6-z);
      let h=textureSampleGrad(dm,ds,q/r+o,top,dx/r,dy/r).b;
      if(h>=z) {
        let a=h-z; let b=max(last,0.);
        p=m-slide*(.6-mix(z,min(z+1./18.,1.),a/max(a+b,1e-4)));
        break;
      }
      last=z-h; above=z; p=q;
    }
  }
  var C=array<vec4f,7>();
  var D=array<vec4f,7>();
  var top=0.;
  for(var k=0;k<7;k++) {
    if(w[k]<.015) { continue; }
    let r=rep[k];
    let ca=textureSampleGrad(cm,cs,p/r+oa,k,dx/r,dy/r).rgb;
    let cb=textureSampleGrad(cm,cs,p/r+ob,k,dx/r,dy/r).rgb;
    let b=smoothstep(.40,.60,f-.8*dot(ca-cb,vec3f(1)));
    C[k]=vec4f(mix(ca,cb,b),1.);
    D[k]=mix(textureSampleGrad(dm,ds,p/r+oa,k,dx/r,dy/r),textureSampleGrad(dm,ds,p/r+ob,k,dx/r,dy/r),b);
    w[k]=w[k]*(.35+D[k].b)+w[k]*w[k]*.6;
    top=max(top,w[k]);
  }
  var c=vec4f(0); var d=vec4f(0); var sum=0.;
  for(var k=0;k<7;k++) {
    let g=max(w[k]-top*.55,0.);
    if(g<=0.) { continue; }
    c+=C[k]*g; d+=D[k]*g; sum+=g;
  }
  return mat4x4f(c/max(sum,1e-5),d/max(sum,1e-5),vec4f(p-m,0,0),vec4f(0));
}`);

/** Weights in layer order. `metres` is world XZ, `pick` a slow noise in 0..1, `relief` how much parallax to walk. */
export function forestGround(maps: ArrayPair, w0: T.Node<'vec4'>, w1: T.Node<'vec4'>, metres: V2, ray: V3, pick: F, relief: F) {
  const c = texture(maps.ah), d = texture(maps.nr);
  const m = ground(c, sampler(c), d, sampler(d), w0, w1, metres, dFdx(metres), dFdy(metres), ray, pick, relief) as T.Node<'mat4'>;
  const all = m.toVar();
  const row = (k: number) => all.mul(vec4(+(k === 0), +(k === 1), +(k === 2), 0));
  return { color: row(0).rgb, data: row(1), shift: row(2).xy };
}

/** `shade` darkens the inner end of a crown spray, where its neighbours overlap it. */
export interface ScanLeaf { coord: V2; ac: T.Node<'vec4'>; nt: T.Node<'vec4'>; shade?: F }
type Leaves = NonNullable<KibaleMaterialSet['leaves']>;
const LEAF_ROUGH = 0.58;
function leafTaps(maps: Leaves, coord: V2, layer: F, shadow: boolean): ScanLeaf {
  // The layer is constant across a triangle; round it because it travels as a varying.
  const k = layer.add(.5).floor().toInt(), dx = dFdx(coord), dy = dFdy(coord);
  const data = texture(maps.nt, coord).depth(k).grad(dx, dy);
  if (shadow) return { coord, ac: vec4(0, 0, 0, data.a), nt: data };
  // Half a level sharper: the temporal pass resolves what a still frame would show as grain.
  const color = texture(maps.ac, coord).depth(k).grad(dx.mul(.7), dy.mul(.7));
  return { coord, ac: vec4(color.rgb, data.a), nt: vec4(data.rgb, LEAF_ROUGH) };
}

/** A forest floor vertex names its own layer. */
export function scanPlant(maps: Leaves, shadow: boolean): ScanLeaf {
  return leafTaps(maps, varying(uv()) as V2, varying(attribute('aLayer', 'vec4').x.mul(255)) as F, shadow);
}

/** Old crown UVs: X picks the leaf shape, the upper and lower half of Y one of its two sprays, base down. */
export function scanSpray(maps: Leaves, shadow: boolean): ScanLeaf {
  const st = uv(), row = st.y.greaterThanEqual(.5).select(float(1), float(0));
  const along = st.y.mul(2).sub(row), coord = varying(vec2(st.x, row.add(1).sub(along).mul(.5))) as V2;
  return { ...leafTaps(maps, coord, float(SPRAY_LAYER), shadow), shade: varying(along.mul(.62).add(.45)) as F };
}

// Strategy views keep the older light plant meshes. Each wears one whole leaf: layer, then left, top, right, bottom.
const CUTS = {
  frond: [0, .005, .015, .135, .985], blade: [1, .005, .02, .43, .47], litter: [LITTER_LAYER, .25, .5, .5, .75],
} as const;
export function scanCut(maps: Leaves, geometry: T.BufferGeometry, kind: keyof typeof CUTS, shadow: boolean): ScanLeaf {
  const [layer, x0, y0, x1, y1] = CUTS[kind], at = geometry.getAttribute('uv'), box = new T.Box2(), point = new T.Vector2();
  for (let i = 0; i < at.count; i++) box.expandByPoint(point.set(at.getX(i), at.getY(i)));
  const size = box.getSize(new T.Vector2()), scale = new T.Vector2((x1 - x0) / size.x, (y0 - y1) / size.y);
  const offset = new T.Vector2(x0 - box.min.x * scale.x, y1 - box.min.y * scale.y);
  return leafTaps(maps, varying(uv().mul(vec2(scale)).add(vec2(offset))) as V2, float(layer), shadow);
}

/**
 * A crown clump of many small arched sprays in place of five wide flat cards: leaves come out hand-sized, not
 * arm-sized, for about the same covered area. Local +Y is the shoot and +Z points out of the crown.
 */
export function sprayClump(cell: number, seed: number, sprays = 18): T.BufferGeometry {
  let s = Math.imul(seed ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  const r = () => { s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0; return ((s ^ (s >>> 13)) >>> 0) / 4294967296; };
  const position: number[] = [], normal: number[] = [], uvs: number[] = [], index: number[] = [];
  const m = new T.Matrix4(), e = new T.Euler(), p = new T.Vector3(), n = new T.Vector3();
  for (let i = 0; i < sprays; i++) {
    // Even spread over the shoot's half-disc; the middle ones stand out of the shell, the outer ones hug it.
    const fan = ((i * 0.618034 + r() * 0.15) % 1) * 2 - 1, out = i % 3 === 0 ? 0.55 + r() * 0.5 : r() * 0.4 - 0.15;
    const size = 0.62 + r() * 0.22, base = new T.Vector3(fan * 0.16 + (r() - 0.5) * 0.55, -0.5 + r() * 0.62, (r() - 0.5) * 0.6);
    m.makeRotationFromEuler(e.set(out, (r() - 0.5) * 1.9, -fan * 1.45, 'ZYX'));
    const side = i & 1, first = position.length / 3, arch = 0.16 + r() * 0.16;
    n.set(0, 0, 1).transformDirection(m);
    for (let row = 0; row < 3; row++) for (let col = 0; col < 2; col++) {
      const v = row / 2, x = (col - 0.5) * size, cup = 0;
      p.set(x, v * size * 0.97, -arch * v * v * size + cup).applyMatrix4(m).add(base);
      position.push(p.x, p.y, p.z); normal.push(n.x, n.y, n.z);
      uvs.push((cell + 0.004 + 0.992 * col) * 0.5, (side + 0.004 + 0.992 * v) * 0.5);
    }
    for (let row = 0; row < 2; row++) { const k = first + row * 2; index.push(k, k + 1, k + 2, k + 2, k + 1, k + 3); }
  }
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute(position, 3));
  g.setAttribute('normal', new T.Float32BufferAttribute(normal, 3));
  g.setAttribute('uv', new T.Float32BufferAttribute(uvs, 2));
  g.setIndex(index);
  return g;
}

/** Distance along a root toe, then its crest, sideways bend and half-width, as the foot supports know it. */
const TOE = [
  [0, 1, -0.005, 0.27], [0.21, 0.91, 0.009, 0.245], [0.4, 0.81, 0.026, 0.22], [0.54, 0.77, 0.012, 0.19],
  [0.67, 0.72, -0.027, 0.17], [0.83, 0.56, -0.04, 0.105], [0.93, 0.35, -0.02, 0.055], [1, -2, 0, 0.018],
] as const;
/** The same root toe with a rounded back in place of the five-sided wedge. The outline and the crest are unchanged. */
export function roundToe(): T.BufferGeometry {
  const position: number[] = [], uvs: number[] = [], index: number[] = [], across = 13, sections: number[][] = [];
  for (let i = 0; i + 1 < TOE.length; i++) for (let k = 0; k < 3; k++) {
    const t = k / 3, a = TOE[Math.max(0, i - 1)], b = TOE[i], c = TOE[i + 1], d = TOE[Math.min(TOE.length - 1, i + 2)];
    // The last span dives into the soil; a spline would overshoot there.
    sections.push(b.map((v, j) => i + 2 >= TOE.length ? v + (c[j] - v) * t
      : 0.5 * (2 * v + (c[j] - a[j]) * t + (2 * a[j] - 5 * v + 4 * c[j] - d[j]) * t * t + (3 * v - a[j] - 3 * c[j] + d[j]) * t * t * t)));
  }
  sections.push([...TOE[TOE.length - 1]]);
  for (const [i, [x, height, bend, width]] of sections.entries()) {
    const shoulder = Math.min(0.45, height), skirt = -0.5 - 1.5 * x;
    for (let j = 0; j < across; j++) {
      const s = j / (across - 1) * 2 - 1, edge = Math.abs(s) === 1, a = Math.min(1, Math.abs(s) / 0.86) * Math.PI / 2;
      const knot = 1 + 0.05 * Math.sin(x * 17 + s * 5) + 0.035 * Math.sin(x * 31 - s * 11);
      position.push(x, edge ? skirt : shoulder + (height - shoulder) * Math.cos(a) ** 0.8, bend + Math.sign(s) * Math.sin(a) ** 0.85 * width * knot);
      uvs.push(0.5 + s * 0.32, x);
      const k = i * across + j;
      if (i && j) index.push(k - across - 1, k - across, k - 1, k - across, k, k - 1);
    }
  }
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute(position, 3));
  g.setAttribute('uv', new T.Float32BufferAttribute(uvs, 2));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}

/**
 * A fallen trunk one unit long and one unit in radius, as the terrain places it: fluted and knotted, with snapped
 * branch stubs and torn ends that open into dark, hollow heartwood. It keeps the taper the log supports know.
 */
export function fallenTrunk(): T.BufferGeometry {
  const position: number[] = [], color: number[] = [], index: number[] = [], sides = 26;
  const wave = (a: number, x: number) => 0.045 * Math.sin(3 * a + 7 * x + 0.6) + 0.030 * Math.sin(5 * a - 13 * x) + 0.022 * Math.sin(9 * a + 5 * x + 2) + 0.03 * Math.sin(23 * x + 2 * a);
  const knots = [[-0.31, 0.7, 0.16], [-0.12, 2.6, 0.13], [0.09, 1.3, 0.15], [0.24, 5.3, 0.12], [0.36, 2.0, 0.13]];
  const bulge = (a: number, x: number) => knots.reduce((sum, [kx, ka, size]) => {
    const da = Math.atan2(Math.sin(a - ka), Math.cos(a - ka));
    return sum + size * Math.exp(-(((x - kx) / 0.022) ** 2) - (da / 0.34) ** 2);
  }, 0);
  const put = (x: number, a: number, r: number, light: number) => { position.push(x, r * Math.cos(a), r * Math.sin(a)); color.push(light, light, light); };
  const stitch = (a: number, b: number, around: number) => { for (let i = 0; i < around; i++) { const j = (i + 1) % around; index.push(a + i, a + j, b + i, b + i, a + j, b + j); } };
  const splinter = (i: number, end: number) => 0.448 + 0.052 * Math.abs(Math.sin(i * 2.39 + end * 1.7) * Math.cos(i * 0.83 + end));
  const rings: number[] = [];
  const ring = (at: (i: number) => [number, number, number]) => { rings.push(position.length / 3); for (let i = 0; i < sides; i++) { const [x, r, light] = at(i); put(x, i / sides * Math.PI * 2, r, light); } };
  // Heart, hollow wall and torn lip of one end, the barrel, then the other end the same way outward.
  const end = (sign: number) => {
    const lip = (i: number, inset: number, r: number, light: number) => [sign * (splinter(i, sign) - inset), r * (1 + 0.10 * Math.sin(i * 1.9)), light] as [number, number, number];
    const wall = [() => ring(i => lip(i, 0.075, 0.30, 0.10)), () => ring(i => lip(i, 0.030, 0.52, 0.34)), () => ring(i => lip(i, 0.006, 0.70, 0.95)), () => ring(i => lip(i, 0, 0.82, 1.15))];
    for (const step of sign < 0 ? wall : wall.reverse()) step();
  };
  end(-1);
  for (let k = 0; k <= 30; k++) { const x = -0.44 + 0.88 * k / 30; ring(i => { const a = i / sides * Math.PI * 2; return [x, 1 - Math.abs(x) * 0.25 + wave(a, x) + bulge(a, x), 1]; }); }
  end(1);
  for (let k = 1; k < rings.length; k++) stitch(rings[k - 1], rings[k], sides);
  for (const [first, sign] of [[rings[0], -1], [rings[rings.length - 1], 1]]) {
    const heart = position.length / 3; put(sign * 0.33, 0, 0.05, 0.05);
    for (let i = 0; i < sides; i++) { const j = (i + 1) % sides; if (sign < 0) index.push(heart, first + j, first + i); else index.push(heart, first + i, first + j); }
  }
  // Snapped stubs on the knots. X is stretched by the trunk's length, so their width there is a small share of a unit.
  for (const [k, [kx, ka]] of knots.entries()) {
    const long = 0.55 + 0.5 * (k * 0.618 % 1), around = 8, hoops: number[] = [];
    for (const [t, w] of [[0, 1], [0.45, 0.78], [1, 0.62]]) {
      hoops.push(position.length / 3);
      for (let i = 0; i < around; i++) {
        const b = -i / around * Math.PI * 2, tear = t === 1 ? 0.22 * Math.sin(i * 2.3 + k) : 0, r = 0.8 + t * long + tear, side = Math.sin(b) * 0.21 * w;
        position.push(kx + Math.cos(b) * 0.013 * w + t * 0.022, r * Math.cos(ka) - side * Math.sin(ka), r * Math.sin(ka) + side * Math.cos(ka));
        color.push(1, 1, 1);
      }
    }
    stitch(hoops[0], hoops[1], around); stitch(hoops[1], hoops[2], around);
    const tip = position.length / 3, r = 0.8 + long * 0.86;
    position.push(kx + 0.02, r * Math.cos(ka), r * Math.sin(ka)); color.push(0.5, 0.5, 0.5);
    for (let i = 0; i < around; i++) index.push(tip, hoops[2] + i, hoops[2] + (i + 1) % around);
  }
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute(position, 3));
  g.setAttribute('color', new T.Float32BufferAttribute(color, 3));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}
