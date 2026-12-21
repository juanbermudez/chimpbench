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

/**
 * Keep the current packed body layout. On separate surfaces aRegC.w is the negative
 * surface number (the old lip coordinate is always nonnegative). Bare eyelids use
 * xyz for the blink delta in metres. Cards carry local UV and a root-stable seed.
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
      // The face chart includes the crown but the exporter zeroes its fur channel.
      const crown = THREE.MathUtils.smoothstep(p.y, 1.193, 1.215) * (1 - THREE.MathUtils.smoothstep(p.z, 0.075, 0.110));
      const skin = part === 9 ? 0 : 1 - Math.max(crown, Math.min(1, fur / 0.82));
      const lip = part === 2 ? 1 - THREE.MathUtils.smoothstep(Math.hypot((u - 0.25) / 0.11, (t - 0.375) / 0.033), 0.7, 1) : 0;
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
    if (name === 'groom') {
      out.setAttribute('uv', a.uv);
      out.setAttribute('uv1', a.uv1);
    }
    start += count;
    first += src.count;
  }
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.computeBoundingSphere();
  return out;
}

export function adultHeroGeometry(scene: THREE.Object3D, bytes?: number) {
  const asset = adultHeroParts(scene, bytes);
  const body = assemble(asset, HERO_ABI[2].parts.filter(name => name !== 'groom'));
  const groom = assemble(asset, ['groom']);
  return { body, groom };
}
