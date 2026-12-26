import * as THREE from 'three';
import { EYE } from './body';
import { adultHeroParts, HERO_ABI, HERO_BOUNDS, type AdultHeroParts } from './hero-gltf';
import { BONES, FACS_NAMES } from './rig';

export const ADULT_HERO_ID = 'chimp/adult-male/lod3';
type Part = keyof AdultHeroParts['parts'];
// Low byte of _PART. The upper bits mark sides and chart seams.
const surfaces: Record<Part, readonly number[]> = {
  body: [0, 1], face: [2], 'eye-pair': [3, 4], oral: [5, 6, 7, 8], groom: [9],
};

function blinkTarget(face: THREE.SkinnedMesh, name: 'LID_blink_L' | 'LID_blink_R') {
  const index = face.morphTargetDictionary?.[name];
  const g = face.geometry;
  if (!g.morphTargetsRelative || index === undefined || FACS_NAMES[index] !== name ||
      g.morphAttributes.position?.[index]?.count !== g.attributes.position.count ||
      g.morphAttributes.position[index].itemSize !== 3) throw new Error(`invalid ${name} morph`);
  return g.morphAttributes.position[index];
}

const { smoothstep } = THREE.MathUtils;

// From the tear line to the socket in mm. Depth follows the globe on the inner
// loops and interpolates between brow, cheek, temple and bridge farther out.
const lidLoops = [
  // width, upper, lower, radius or four depths, blink fraction, ambient occlusion
  [11.1, 4.9, 4.25, 12, 1, 0.28],
  [11.5, 5.3, 4.6, 13.9, 1, 0.52],
  [12.1, 6.6, 5.8, 14.4, 0.92, 0.8],
  [13.5, 8.5, 7.8, [12, 12.6, 6.4, 13], 0.56, 0.73],
  [15, 10.6, 10.7, [11.5, 11.6, 5.8, 13.8], 0.22, 0.58],
  [17.5, 15.5, 15, [18.5, 12.3, 2.8, 15.4], 0.05, 0.84],
  [20.5, 21.2, 21, [19.5, 17.5, -6, 17], 0, 0.95],
] as const;

/** The recovered face wraps two thick lobes around each eye. Replace their triangles
 * inside the socket, keeping the original bridge, cheek and forehead at its border. */
function fitSocket(g: THREE.BufferGeometry, first: number, end: number, side: number) {
  const { position: p, normal, aRegA, aRegB, aRegC } = g.attributes;
  const [cx, cy, cz] = EYE.c;
  const index = g.index!.array;
  const xAt = (i: number) => (side * p.getX(i) - cx) / 0.023;
  const yAt = (i: number) => (p.getY(i) - cy) / 0.029;
  const inside = (i: number) => p.getZ(i) > 0.084 && xAt(i) ** 2 + yAt(i) ** 2 < 1;
  const slots: number[] = [], available = new Set<number>(), border = new Map<string, number>();
  for (let t = first; t < end; t += 3) {
    if (!inside(index[t]) && !inside(index[t + 1]) && !inside(index[t + 2])) continue;
    slots.push(t);
    for (let k = t; k < t + 3; k++) {
      const i = index[k];
      if (inside(i)) available.add(i);
      else border.set(`${p.getX(i)},${p.getY(i)},${p.getZ(i)}`, i); // weld chart seams
    }
  }
  const count = 32, step = 2 * Math.PI / count;
  // Only this cut of the recovered mesh has this topology. Preserve other exports' authored lids.
  if (border.size !== 38 || slots.length !== border.size + count * (2 * lidLoops.length - 1) ||
      available.size < count * lidLoops.length) return;
  const vertices = [...available].slice(0, count * lidLoops.length);
  const at = (ring: number, j: number) => vertices[ring * count + (j + count) % count];
  const shell = (r: number, x: number, y: number) => Math.sqrt(r * r - x * x - y * y);
  for (let ring = 0; ring < lidLoops.length; ring++) {
    const [width, top, bottom, depth, follow, ao] = lidLoops[ring];
    for (let j = 0; j < count; j++) {
      const i = at(ring, j), u = Math.cos(j * step), v = Math.sin(j * step);
      const x = width * u, seam = 0.8 * u - 1.65 * v * v;
      const y = 0.8 * u + (v > 0 ? top : bottom) * v * (0.72 + 0.28 * Math.abs(v) - 0.08 * u);
      const closed = y + (seam - y) * follow;
      // The inner edge turns under the globe. Both lids meet on the same arc.
      const z = typeof depth === 'number' ? shell(depth, x, y)
        : depth[v > 0 ? 0 : 1] * v * v + depth[u > 0 ? 2 : 3] * u * u;
      const dz = typeof depth === 'number' ? shell(depth, x, closed) - z : follow * (v > 0 ? 3 : 1) * v * v;
      p.setXYZ(i, side * (cx + x / 1000), cy + y / 1000, cz + z / 1000);
      aRegA.setXYZW(i, 1 - headCoat(p.getX(i), p.getY(i), p.getZ(i)), ring <= 1 ? 1 : 0, 0, 0);
      aRegB.setXYZW(i, 0, 0, 0, ao);
      aRegC.setXYZW(i, 0, (closed - y) / 1000, dz / 1000, -2);
      normal.setXYZ(i, 0, 0, 0);
    }
  }

  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const delta = new THREE.Vector3();
  const point = (out: THREE.Vector3, i: number, closed: boolean) => {
    out.fromBufferAttribute(p, i);
    return closed ? out.add(delta.fromBufferAttribute(aRegC, i)) : out;
  };
  const emit = (i: number, j: number, k: number) => {
    const t = slots.pop()!;
    index[t] = i; index[t + 1] = side > 0 ? j : k; index[t + 2] = side > 0 ? k : j;
    // Accumulate smooth normals in both poses. The lid has no use for the coat channels in aRegB.
    for (const dst of [normal, aRegB]) {
      const closed = dst === aRegB;
      point(a, i, closed);
      point(b, j, closed).sub(a);
      point(c, k, closed).sub(a);
      b.cross(c).normalize().multiplyScalar(side);
      for (const h of [i, j, k]) if (available.has(h)) {
        dst.setXYZ(h, dst.getX(h) + b.x, dst.getY(h) + b.y, dst.getZ(h) + b.z);
      }
    }
  };

  const outer = lidLoops.length - 1;
  for (let r = 0; r < outer; r++) for (let j = 0; j < count; j++) {
    emit(at(r, j), at(r + 1, j), at(r + 1, j + 1));
    emit(at(r, j), at(r + 1, j + 1), at(r, j + 1));
  }
  // Stitch each irregular border edge to the nearest spoke of the outer loop.
  const angle = (i: number) => Math.atan2(yAt(i), xAt(i)) / step;
  const edge = [...border.values()].sort((a, b) => angle(a) - angle(b));
  let spoke = Math.round((angle(edge[0]) + angle(edge.at(-1)!) - count) / 2);
  for (let k = 0; k < edge.length; k++) {
    const i = edge[k], j = edge[(k + 1) % edge.length];
    const next = Math.round((angle(i) + angle(j) + (k === edge.length - 1 ? count : 0)) / 2);
    for (; spoke < next; spoke++) emit(at(outer, spoke), i, at(outer, spoke + 1));
    emit(at(outer, spoke), i, j);
  }
  for (const i of vertices) {
    a.fromBufferAttribute(normal, i).normalize();
    normal.setXYZ(i, a.x, a.y, a.z);
    b.fromBufferAttribute(aRegB, i).normalize().sub(a);
    aRegB.setXYZ(i, b.x, b.y, b.z);
  }
}

// The face chart cuts through the hairline at the crown and in front of the ears.
function headCoat(x: number, y: number, z: number) {
  const crown = smoothstep(y, 1.177, 1.207) * (1 - smoothstep(z, 0.109, 0.137));
  const cheek = smoothstep(Math.abs(x), 0.027, 0.057) * (1 - smoothstep(Math.abs(x), 0.07, 0.081))
    * smoothstep(y, 1.024, 1.08) * (1 - smoothstep(z, 0.084, 0.117)) * smoothstep(z, 0.023, 0.05);
  return Math.max(crown, cheek);
}

/** UV1 points to the body vertex the exporter rooted each lock on. Keep the
 * skinning, shorten the locks near the scalp and tuck the base under the coat. */
function combCards(parts: AdultHeroParts['parts'], body: THREE.BufferGeometry, groom: THREE.BufferGeometry) {
  const { position, normal, uv1, aRegA, aRegC } = groom.attributes;
  const skin = body.attributes, uv = parts.body.geometry.attributes.uv;
  const roots = new Map<number, number>();
  const key = (u: number, v: number) => u * 65536 + v; // quantized UVs
  for (let i = 0; i < uv.count; i++) roots.set(key(uv.getX(i), uv.getY(i)), i);
  const root = new THREE.Vector3(), point = new THREE.Vector3(), n = new THREE.Vector3();
  for (let i = 0; i < position.count; i++) {
    const k = roots.get(key(uv1.getX(i), uv1.getY(i)));
    if (k === undefined) continue; // bare face
    root.fromBufferAttribute(skin.position, k);
    n.fromBufferAttribute(normal, i);
    const seed = aRegC.getY(i);
    const length = (0.44 + 0.21 * seed) * (1 - 0.34 * smoothstep(root.y, 1.08, 1.21));
    point.fromBufferAttribute(position, i).sub(root).multiplyScalar(length).add(root).addScaledVector(n, -0.0015);
    position.setXYZ(i, point.x, point.y, point.z);
    aRegA.setXY(i, skin.aRegA.getX(k), skin.aRegC.getY(k));
  }
}

/**
 * Keep the current packed body layout. On separate surfaces aRegC.w is the negative
 * surface number (the old lip coordinate is always nonnegative). Bare eyelids use
 * xyz for the blink delta in metres, aRegB.xyz for the normal delta and aRegA.y
 * for the tear line. Cards carry local UV, a root-stable seed and coat lift in aRegA.y.
 */
function assemble({ parts, scale, offset }: AdultHeroParts, names: readonly Part[]): THREE.BufferGeometry {
  let vertices = 0, indices = 0;
  for (const name of names) {
    const g = parts[name].geometry;
    vertices += g.attributes.position.count;
    indices += g.index!.count;
  }
  const out = new THREE.BufferGeometry();
  const attr = (name: string, size: number) => {
    const a = new THREE.Float32BufferAttribute(vertices * size, size);
    out.setAttribute(name, a);
    return a;
  };
  const pos = attr('position', 3), normal = attr('normal', 3);
  const joints = attr('aSkinIndex', 4), weights = attr('aSkinWeight', 4);
  const regA = attr('aRegA', 4), regB = attr('aRegB', 4), regC = attr('aRegC', 4);
  const index = new Uint16Array(indices);
  out.setIndex(new THREE.BufferAttribute(index, 1));
  const bounds = new THREE.Box3(new THREE.Vector3(...HERO_BOUNDS.min), new THREE.Vector3(...HERO_BOUNDS.max));
  const p = new THREE.Vector3(), n = new THREE.Vector3(), delta = new THREE.Vector3();
  let start = 0, first = 0;
  for (const name of names) {
    const mesh = parts[name], g = mesh.geometry, a = g.attributes, src = g.index!;
    const count = a.position.count, seen = new Set<number>();
    const left = name === 'face' ? blinkTarget(mesh, 'LID_blink_L') : null;
    const right = name === 'face' ? blinkTarget(mesh, 'LID_blink_R') : null;
    for (let i = 0; i < src.count; i++) {
      const k = src.getX(i);
      if (!Number.isInteger(k) || k < 0 || k >= count) throw new Error(`${name} invalid index`);
      index[first + i] = start + k;
    }
    for (let i = 0; i < count; i++) {
      const v = start + i, raw = a._part.getX(i), part = raw & 255;
      if (!Number.isInteger(raw) || !surfaces[name].includes(part)) throw new Error(`${name} unexpected surface ${part}`);
      seen.add(part);
      p.fromBufferAttribute(a.position, i).multiplyScalar(scale);
      p.x += offset[0]; p.y += offset[1]; p.z += offset[2];
      n.fromBufferAttribute(a.normal, i);
      if (!bounds.containsPoint(p) || !(Math.abs(n.lengthSq() - 1) < 0.05)) throw new Error(`${name} invalid bind position or normal`);
      if (part === 3 && Math.abs(Math.hypot(Math.abs(p.x) - EYE.c[0], p.y - EYE.c[1], p.z - EYE.c[2]) - EYE.r) > 0.0011)
        throw new Error('eye outside socket');
      pos.setXYZ(v, p.x, p.y, p.z);
      n.normalize();
      normal.setXYZ(v, n.x, n.y, n.z);
      let sum = 0;
      for (let j = 0; j < 4; j++) {
        const b = a.skinIndex.getComponent(i, j), w = a.skinWeight.getComponent(i, j);
        if (!Number.isInteger(b) || b < 0 || b >= BONES.length || !(w >= 0 && w <= 1)) throw new Error(`${name} invalid skin`);
        joints.setComponent(v, j, b);
        weights.setComponent(v, j, w);
        sum += w;
      }
      if (Math.abs(sum - 1) > 0.005) throw new Error(`${name} invalid weight sum`);
      const u = a.uv.getX(i), t = a.uv.getY(i), fur = a._furlen.getX(i), ao = a._aux?.getZ(i) ?? 1;
      if (!(u >= 0 && u <= 1 && t >= 0 && t <= 1 && fur >= 0 && fur <= 1 && ao >= 0 && ao <= 1))
        throw new Error(`${name} invalid surface data`);
      const skin = 1 - Math.max(part <= 2 ? headCoat(p.x, p.y, p.z) : 0, Math.min(1, fur / 0.82));
      // The brow and mouth overlap in the UV atlas.
      const lip = part === 2 && p.z > 0.126
        ? (1 - smoothstep(Math.abs(p.x), 0.024, 0.041)) * (1 - smoothstep(Math.abs(p.y - 1.0905), 0.0005, 0.004)) : 0;
      regA.setXYZW(v, skin, 0, lip, 0);
      regB.setXYZW(v, 0, 0, 0, Math.max(0.25, ao));
      if (left && right) {
        delta.fromBufferAttribute(p.x > 0 ? left : right, i).multiplyScalar(scale);
        if (!(delta.lengthSq() <= 0.012 ** 2)) throw new Error('invalid lid displacement');
        regC.setXYZW(v, delta.x, delta.y, delta.z, -part);
      } else if (part === 9) {
        const x = a.uv1.getX(i), y = a.uv1.getY(i);
        if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) throw new Error('invalid groom root');
        // The atlas has two columns and four rows with a 0.006 inset on each edge.
        regC.setXYZW(v, (u % 0.5 - 0.006) / 0.488, (x * 71 + y * 37) % 1, (t % 0.25 - 0.006) / 0.238, -part);
      } else {
        const back = a._aux.getY(i);
        if (!(back >= 0 && back <= 1)) throw new Error('invalid coat mask');
        regC.setXYZW(v, 0, back, 0, part <= 1 ? 0.5 : -part);
      }
    }
    if (seen.size !== surfaces[name].length) throw new Error(`${name} missing surface`);
    if (name === 'face') for (const side of [-1, 1]) fitSocket(out, first, first + src.count, side);
    if (name === 'groom') {
      out.setAttribute('uv', a.uv);
      out.setAttribute('uv1', a.uv1);
    }
    start += count;
    first += src.count;
  }
  return out;
}

export function adultHeroGeometry(scene: THREE.Object3D, bytes?: number) {
  const asset = adultHeroParts(scene, bytes);
  const body = assemble(asset, HERO_ABI[2].parts.filter(name => name !== 'groom'));
  const groom = assemble(asset, ['groom']);
  combCards(asset.parts, body, groom);
  body.computeBoundingSphere();
  groom.computeBoundingSphere();
  return { body, groom };
}
