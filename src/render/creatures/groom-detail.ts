import * as T from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const RECOVERED_GROOM_TRIANGLES = 1536;
const CARDS = 1800;
const STRIPS = 3;
const VERTICES = 2 * (STRIPS + 1);

/** Comb extra guard hairs on the recovered adult only. Roots are sampled in
 * bind space and inherit the body's skinning. The exported groom stays editable. */
export function closeAdultGroom(body: T.BufferGeometry, authored: T.BufferGeometry): T.BufferGeometry {
  if (authored.index?.count !== RECOVERED_GROOM_TRIANGLES * 3) return authored;
  const { position, normal, aSkinIndex, aSkinWeight, aRegA, aRegB, aRegC } = body.attributes;
  const index = body.index!;
  const triangles: { offset: number; area: number }[] = [];
  const a = new T.Vector3(), b = new T.Vector3(), c = new T.Vector3();
  let total = 0;
  for (let i = 0; i < index.count; i += 3) {
    const x = index.getX(i), y = index.getX(i + 1), z = index.getX(i + 2);
    if (Math.min(position.getY(x), position.getY(y), position.getY(z)) < 0.76) continue;
    const coat = 1 - Math.max(aRegA.getX(x), aRegA.getX(y), aRegA.getX(z));
    if (coat < 0.6 || aSkinIndex.getX(x) !== aSkinIndex.getX(y) || aSkinIndex.getX(x) !== aSkinIndex.getX(z)) continue;
    if (Math.min(aRegC.getW(x), aRegC.getW(y), aRegC.getW(z)) < -2) continue;
    a.fromBufferAttribute(position, x);
    b.fromBufferAttribute(position, y).sub(a);
    c.fromBufferAttribute(position, z).sub(a);
    const area = b.cross(c).length() * coat * (a.y > 1.09 ? 3 : 1);
    if (area <= 1e-9) continue;
    total += area;
    triangles.push({ offset: i, area: total });
  }
  if (!triangles.length) return authored;

  const detail = new T.BufferGeometry();
  function attribute(name: string, size: number) {
    const out = new T.Float32BufferAttribute(new Float32Array(CARDS * VERTICES * size), size);
    detail.setAttribute(name, out);
    return out;
  }
  const points = attribute('position', 3), normals = attribute('normal', 3);
  const joints = attribute('aSkinIndex', 4), weights = attribute('aSkinWeight', 4);
  const region = attribute('aRegA', 4), occ = attribute('aRegB', 4), fibres = attribute('aRegC', 4);
  const indices = [];
  const root = new T.Vector3(), n = new T.Vector3(), direction = new T.Vector3();
  const widthAxis = new T.Vector3(), tip = new T.Vector3(), p = new T.Vector3();
  const joint = new T.Vector4(), weight = new T.Vector4();
  let state = 7;
  function random() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  }
  // Stratifying by area avoids empty patches while keeping the pattern fixed
  // across frames, machines and reloads.
  let triangle = 0;
  for (let card = 0; card < CARDS; card++) {
    const area = (card + random()) * total / CARDS;
    while (triangles[triangle].area < area) triangle++;
    const i = triangles[triangle].offset;
    const vertices = [index.getX(i), index.getX(i + 1), index.getX(i + 2)];
    const s = Math.sqrt(random()), t = random();
    const bary = [1 - s, s * (1 - t), s * t];
    root.set(0, 0, 0); n.set(0, 0, 0);
    let anchor = 0;
    for (let corner = 0; corner < 3; corner++) {
      root.addScaledVector(a.fromBufferAttribute(position, vertices[corner]), bary[corner]);
      n.addScaledVector(a.fromBufferAttribute(normal, vertices[corner]), bary[corner]);
      if (bary[corner] > bary[anchor]) anchor = corner;
    }
    n.normalize();
    anchor = vertices[anchor];
    const crown = T.MathUtils.smoothstep(root.y, 1.105, 1.17);
    direction.set(0, crown - 1, -crown);
    direction.addScaledVector(n, -direction.dot(n));
    if (direction.lengthSq() < 1e-5) direction.set(0, 0, -1).addScaledVector(n, n.z);
    direction.normalize().applyAxisAngle(n, (random() - 0.5) * 0.52);
    widthAxis.crossVectors(n, direction).normalize();
    const seed = random();
    const length = (root.y > 1.09 ? 0.019 : 0.032) * (0.64 + 0.76 * random());
    const width = (root.y > 1.09 ? 0.0075 : 0.012) * (0.65 + 0.55 * random());
    const lift = length * (0.33 + 0.28 * random());
    joint.set(aSkinIndex.getX(anchor), aSkinIndex.getY(anchor), aSkinIndex.getZ(anchor), aSkinIndex.getW(anchor));
    weight.set(aSkinWeight.getX(anchor), aSkinWeight.getY(anchor), aSkinWeight.getZ(anchor), aSkinWeight.getW(anchor));
    for (let row = 0; row <= STRIPS; row++) {
      const u = row / STRIPS;
      const loft = lift * u * (1 - 0.36 * u);
      tip.copy(root).addScaledVector(direction, length * u).addScaledVector(n, loft - 0.001);
      const k = card * VERTICES + row * 2;
      for (const side of [0, 1]) {
        const v = k + side;
        p.copy(tip).addScaledVector(widthAxis, width * (side - 0.5) * (1 - 0.45 * u));
        points.setXYZ(v, p.x, p.y, p.z);
        normals.setXYZ(v, n.x, n.y, n.z);
        joints.setXYZW(v, joint.x, joint.y, joint.z, joint.w);
        weights.setXYZW(v, weight.x, weight.y, weight.z, weight.w);
        region.setXYZW(v, aRegA.getX(anchor), aRegC.getY(anchor), 0, 0);
        occ.setXYZW(v, loft, aRegB.getY(anchor), 0, aRegB.getW(anchor));
        fibres.setXYZW(v, side, seed, 1 - u, -9);
      }
      if (row < STRIPS) indices.push(k, k+1, k+2, k+1, k+3, k+2, k, k+2, k+1, k+1, k+2, k+3);
    }
  }
  detail.setIndex(indices);
  // The body packer consumes the region and skin attributes. UVs are only
  // needed in the source asset review and were already decoded by the loader.
  const source = new T.BufferGeometry().setIndex(authored.index);
  for (const name of Object.keys(detail.attributes)) source.setAttribute(name, authored.attributes[name]);
  const merged = mergeGeometries([source, detail]);
  detail.dispose();
  if (!merged) return authored;
  merged.computeBoundingSphere();
  return merged;
}
