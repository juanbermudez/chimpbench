import { EYE, EAR, HERO_SCULPT, chimpField, fieldDistance, polygonize, shadeChimpMesh,
  type ChimpField } from '../../src/render/creatures/body.ts';
import { B, abductArm, joint } from '../../src/render/creatures/rig.ts';
// @ts-expect-error The r186 bundled simplifier has no declaration in @types/three.
import { MeshoptSimplifier } from 'three/addons/libs/meshopt_simplifier.module.js';
import { invariant } from './canonical.ts';
import { add, clamp, cross, dot, mul, sub, unit, type Vec3 } from './pack-glb.ts';
import { type Family, type Vertex, type UV, normalizedWeights, rigid, round, skinWeights } from './chimp-rig.ts';
import { projectSurface } from './chimp-surface-bake.ts';
import { injectiveCharts } from './chimp-charts.ts';
import { atlas, faceUv, snapChart, type Rect } from './chimp-uv.ts';

export interface Part { name: string; vertices: Vertex[]; indices: number[] }
export const seamFlag = 0x200;
const leftFlag = 0x100;
const lipY = 1.0905;
const spacing = .006;

function trace(field: ChimpField, seed: Vec3, direction: Vec3) {
  let before = seed;
  for (let d = .001; d <= .5; d += .001) {
    let after = add(seed, mul(direction, d));
    if (fieldDistance(field, ...after) <= 0) {
      for (let i = 0; i < 16; i++) {
        const mid = mul(add(before, after), .5);
        if (fieldDistance(field, ...mid) > 0) before = mid;
        else after = mid;
      }
      return after;
    }
    before = after;
  }
  throw new Error(`No landmark surface at ${seed.join(',')}`);
}

export function landmarks(field: ChimpField, family: Family) {
  const front = (x: number, y: number) => trace(field, [x, y, .4], [0, 0, -1]);
  const rear = (x: number, y: number) => add(trace(field, [x, y, -.4], [0, 0, 1]), [0, 0, .006]);
  // The geometric corner seed can graze air on the sculpted lip groove. Trace at the
  // anatomical corner x, just above the groove, to record the upper commissure.
  const lowerLip = front(0, 1.0895);
  const base = {
    eyeL: EYE.c, earL: EAR.c, lipMidU: front(0, 1.0915), lipMidL: lowerLip,
    lipCornerL: front(HERO_SCULPT.lipSeam.x, 1.092),
    incisorL: [0, lipY, lowerLip[2] - .010] as Vec3,
    incisorU: [0, lipY, lowerLip[2] - .008] as Vec3,
    jawJoint: joint('jaw'), nasion: front(0, 1.160), browMid: front(0, 1.186),
    acromionL: rear(.168, 1.028), spineRootL: rear(.058, .990),
    superiorAngleL: rear(.084, 1.032), inferiorAngleL: rear(.092, .846), glenoidL: joint('uarmL'),
    knuckleL: trace(field, abductArm([.244, HERO_SCULPT.walkPad.y, .20]), [0, 0, -1]),
    heelL: trace(field, [joint('footL')[0], -.04, -.059], [0, 1, 0]),
    toeTipL: trace(field, [joint('toeL')[0], .026, .24], [0, 0, -1]),
    ...(family.id === 1 ? { swellCentre: trace(field, [0, .56, -.4], [0, 0, 1]) } : {}),
  };
  const result: Record<string, number | number[]> = { eyeRadius: EYE.r, eyeYaw: HERO_SCULPT.eyeYaw };
  for (const [name, point] of Object.entries(base)) {
    const p = sculptPoint(point, family);
    result[name] = p.map(round);
    if (name.endsWith('L') && name !== 'lipMidL' && name !== 'incisorL') {
      result[name.slice(0, -1) + 'R'] = [-p[0], p[1], p[2]].map(round);
    }
  }
  return result;
}

const smooth = (x: number) => { const t = clamp(x); return t * t * (3 - 2 * t); };

function sculptPoint(p: Vec3, family: Family): Vec3 {
  const [x, y, z] = p;
  const young = [0, 0, .42, .75][family.id];
  // After the reference rig scale, young families have a fuller vault and a shorter muzzle.
  // This residual sculpt works on the surface (and hence on both sides of the face seam).
  const vault = smooth((y - 1.174) / .053);
  const muzzle = smooth((z - .09) / .053) * smooth((1.148 - y) / .034) * smooth((y - 1.043) / .030);
  const torso = smooth((y - .55) / .16) * smooth((1.06 - y) / .12) * smooth((.19 - Math.abs(x)) / .06);
  return [x * (1 + .09 * young * vault - (family.id === 1 ? .032 * torso : 0)),
    y + young * vault * .016, z - young * muzzle * .016];
}

function frontMask([x, y, z]: Vec3) {
  return z > .046 && Math.hypot(x / .077, (y - 1.137) / .091) < 1;
}

export function compact(part: Part): Part {
  const remap = new Map<number, number>();
  const vertices: Vertex[] = [];
  const indices = part.indices.map(index => {
    const old = remap.get(index);
    if (old !== undefined) return old;
    const next = vertices.length;
    vertices.push(part.vertices[index]);
    remap.set(index, next);
    return next;
  });
  return { name: part.name, vertices, indices };
}

function triangleQuality(a: Vec3, b: Vec3, c: Vec3) {
  const ab = sub(b, a), ac = sub(c, a), bc = sub(c, b);
  const normal = cross(ab, ac);
  const area = Math.hypot(...normal);
  return { normal, ratio: Math.max(dot(ab, ab), dot(ac, ac), dot(bc, bc)) / Math.max(1e-18, area) };
}

/** Collapse the same boundary edge on both sides of the attachment. */
function reduceSeam(parts: [Part, Part], target: number): [Part, Part] {
  const vertices = parts[0].vertices;
  const index = parts.map(part => part.indices.slice());
  let count = vertices.reduce((n, v) => n + Number(Boolean(v.part & seamFlag)), 0);
  while (count > target) {
    const adjacency = new Map<number, Set<number>>();
    const around = new Map<number, number[][]>();
    const onFace = new Set<number[]>();
    const neighbours = (v: number) => {
      const list = adjacency.get(v) ?? new Set<number>();
      adjacency.set(v, list);
      return list;
    };
    for (const mesh of index) for (let step = 0; step < mesh.length; step += 3) {
      const tri = mesh.slice(step, step + 3);
      if (mesh === index[1]) onFace.add(tri);
      for (const v of tri) {
        if (!(vertices[v].part & seamFlag)) continue;
        const list = around.get(v) ?? [];
        around.set(v, list);
        list.push(tri);
        for (const next of tri) if (next !== v) neighbours(v).add(next);
      }
    }
    let best = Infinity, drop = -1, keep = -1;
    for (const [a, triangles] of around) for (const b of neighbours(a)) {
      if (!(vertices[b].part & seamFlag)) continue;
      const attached = triangles.filter(t => t.includes(b));
      if (attached.length !== 2 || onFace.has(attached[0]) === onFace.has(attached[1]) || [...neighbours(a)].filter(v => neighbours(b).has(v)).length !== 2) continue;
      // Preserve local orientation and avoid creating slivers at a ring corner.
      let score = 480 * Math.hypot(...sub(vertices[b].p, vertices[a].p));
      for (const t of triangles) {
        if (t.includes(b)) continue;
        const before = triangleQuality(...t.map(i => vertices[i].p) as [Vec3, Vec3, Vec3]);
        const after = triangleQuality(...t.map(i => vertices[i === a ? b : i].p) as [Vec3, Vec3, Vec3]);
        if (dot(before.normal, after.normal) <= 0) { score = Infinity; break; }
        score = Math.max(score, after.ratio / Math.max(6, before.ratio));
      }
      if (score < best) { best = score; drop = a; keep = b; }
    }
    invariant(drop >= 0, `Cannot preserve the face ring at ${count} vertices`);
    for (const mesh of index) {
      let write = 0;
      for (let i = 0; i < mesh.length; i += 3) {
        const a = mesh[i] === drop ? keep : mesh[i];
        const b = mesh[i + 1] === drop ? keep : mesh[i + 1];
        const c = mesh[i + 2] === drop ? keep : mesh[i + 2];
        if (a === b || b === c || c === a) continue;
        mesh[write++] = a;
        mesh[write++] = b;
        mesh[write++] = c;
      }
      mesh.length = write;
    }
    count--;
  }
  return [{ ...parts[0], indices: index[0] }, { ...parts[1], indices: index[1] }];
}

/** Intrinsic diagonal flips preserve locked seams and the source-field vertices. */
function improveDiagonals(part: Part, limit: number) {
  const index = part.indices.slice(), { vertices } = part;
  const next = (i: number) => i % 3 === 2 ? i - 2 : i + 1;
  const key = (a: number, b: number) => Math.min(a, b) * vertices.length + Math.max(a, b);
  for (let pass = 0; pass < 6; pass++) {
    const edges = new Map<number, number[]>();
    const changed = new Uint8Array(index.length / 3);
    for (const [corner, a] of index.entries()) {
      const edge = key(a, index[next(corner)]);
      const incident = edges.get(edge) ?? [];
      edges.set(edge, incident);
      incident.push(corner);
    }
    let flips = 0;
    for (const incident of edges.values()) {
      if (incident.length !== 2) continue;
      const [i,j] = incident;
      const faceI = Math.floor(i / 3), faceJ = Math.floor(j / 3);
      if (changed[faceI] || changed[faceJ]) continue;
      const a = index[i], b = index[next(i)], c = index[next(next(i))], d = index[next(next(j))];
      if (index[j] !== b || index[next(j)] !== a || c === d || edges.has(key(c,d))) continue;
      const [pa,pb,pc,pd] = [a,b,c,d].map(v => vertices[v].p);
      const beforeA = triangleQuality(pa,pb,pc), beforeB = triangleQuality(pb,pa,pd);
      const before = Math.max(beforeA.ratio,beforeB.ratio);
      if (before <= limit) continue;
      const afterA = triangleQuality(pc,pd,pb), afterB = triangleQuality(pd,pc,pa);
      if (Math.max(afterA.ratio,afterB.ratio) >= .92 * before ||
        dot(add(beforeA.normal,beforeB.normal),afterA.normal) <= 0 ||
        dot(add(beforeA.normal,beforeB.normal),afterB.normal) <= 0 ||
        dot(beforeA.normal,beforeB.normal) < .38 * Math.hypot(...beforeA.normal) * Math.hypot(...beforeB.normal)) continue;
      index[3 * faceI] = c; index[3 * faceI+1] = d; index[3 * faceI+2] = b;
      index[3 * faceJ] = d; index[3 * faceJ+1] = c; index[3 * faceJ+2] = a;
      edges.set(key(c,d), []);
      changed[faceI] = changed[faceJ] = 1;
      flips++;
    }
    if (!flips) break;
  }
  return { ...part, indices: index };
}

/** Collapse only interior links with two incident triangles and a valid vertex link. */
function collapseSlivers(part: Part, limit: number): Part {
  const { vertices } = part;
  let { indices } = part;
  for (let pass = 0; pass < 8; pass++) {
    const count = vertices.length;
    const rings = Array.from({length:count}, () => new Set<number>());
    const incident = Array.from({length:count}, () => [] as number[]);
    const edgeCounts = new Map<number, number>();
    const key = (a:number,b:number) => Math.min(a,b)*count+Math.max(a,b);
    const quality: number[] = [];
    for (let i = 0; i < indices.length; i += 3) {
      const [a,b,c] = [indices[i],indices[i+1],indices[i+2]];
      quality.push(triangleQuality(vertices[a].p,vertices[b].p,vertices[c].p).ratio);
      for (const [j,k] of [[a,b],[b,c],[c,a]]) {
        incident[j].push(i);
        rings[j].add(k);
        rings[k].add(j);
        edgeCounts.set(key(j,k),(edgeCounts.get(key(j,k)) ?? 0)+1);
      }
    }
    const locked = Uint8Array.from(vertices, v=>Number(Boolean(v.part&seamFlag)));
    for (const [edge, degree] of edgeCounts) if (degree !== 2) {
      locked[Math.floor(edge/count)] = locked[edge%count] = 1;
    }
    const busy = new Uint8Array(count), replacements = new Map<number,number>();
    const bad = quality.map((value,i)=>({ value, i:i*3 })).filter(face=>face.value>limit).sort((a,b)=>b.value-a.value || a.i-b.i);
    for (const {i} of bad) {
      const tri = indices.slice(i,i+3);
      if (tri.some(v=>busy[v])) continue;
      const options = tri.flatMap((a,j)=>tri.filter((_,k)=>k!==j).map(b=>[a,b] as const));
      let best = Infinity, drop = -1, keep = -1;
      for (const [a,b] of options) {
        if (locked[a] || locked[b] || edgeCounts.get(key(a,b)) !== 2 ||
          [...rings[a]].filter(v=>rings[b].has(v)).length !== 2) continue;
        let worst = 0, before = 0, after = 0, valid = true;
        for (const face of incident[a]) {
          const [x,y,z] = [indices[face],indices[face+1],indices[face+2]];
          before += Number(quality[face/3]>limit);
          if (x === b || y === b || z === b) continue;
          const prior = triangleQuality(vertices[x].p,vertices[y].p,vertices[z].p);
          const next = triangleQuality(...[x,y,z].map(v=>vertices[v===a ? b : v].p) as [Vec3,Vec3,Vec3]);
          if (dot(prior.normal,next.normal) <= .24 * dot(prior.normal,prior.normal)) { valid = false; break; }
          worst = Math.max(worst,next.ratio);
          after += Number(next.ratio>limit);
        }
        const score = worst + 25 * after;
        if (valid && after < before && worst <= Math.max(12,quality[i/3]) && score < best) {
          best = score; drop = a; keep = b;
        }
      }
      if (drop < 0) continue;
      replacements.set(drop,keep);
      busy[drop] = busy[keep] = 1;
      for (const neighbor of rings[drop]) busy[neighbor] = 1;
      for (const neighbor of rings[keep]) busy[neighbor] = 1;
    }
    if (!replacements.size) break;
    const next: number[] = [];
    for (let i=0; i<indices.length; i+=3) {
      const [a,b,c] = indices.slice(i,i+3).map(v=>replacements.get(v) ?? v);
      if (a!==b && b!==c && c!==a) next.push(a,b,c);
    }
    indices = next;
  }
  return compact({ ...part, indices });
}

function simplify(part: Part, cap: number, error: number, keepSeam = false): Part {
  if (part.indices.length <= cap * 3) return compact(part);
  const positions = Float32Array.from(part.vertices.flatMap(vertex => vertex.p));
  const normals = Float32Array.from(part.vertices.flatMap(vertex => vertex.n));
  const locked = keepSeam ? Uint8Array.from(part.vertices, v => Number(Boolean(v.part & seamFlag))) : null;
  const [indices] = MeshoptSimplifier.simplifyWithAttributes(
    Uint32Array.from(part.indices), positions, 3, normals, 3, [.08, .08, .08], locked, cap * 3, error,
    keepSeam ? ['LockBorder'] : [],
  ) as [Uint32Array, number];
  return compact({ ...part, indices: [...indices] });
}

/**
 * At a closed saddle, separate the paired sheets along their shared edge.
 * Each pair gets its own midpoint, so its two original triangles remain joined.
 */
function splitSaddles(part: Part, packedChart = false): Part {
  const next = (i: number) => i % 3 === 2 ? i - 2 : i + 1;
  const third = (i: number) => next(next(i));
  const edges = new Map<number, number[]>();
  const count = part.vertices.length;
  const vertices = part.vertices.slice();
  const index = part.indices;
  const vertex = (corner: number) => part.vertices[index[corner]];
  const shared = new Map<string,number>();
  const weld = vertices.map(({p}) => {
    const key = p.map(value=>Math.round(value*(packedChart ? 40_000 : 100_000))).join(',');
    let id = shared.get(key);
    if (id === undefined) { id = shared.size; shared.set(key,id); }
    return id;
  });
  const normal = (corner: number) => {
    const a = vertex(corner).p, b = vertex(next(corner)).p, c = vertex(third(corner)).p;
    return unit(cross(sub(b, a), sub(c, a)));
  };
  for (const [i, a] of index.entries()) {
    const x = weld[a], y = weld[index[next(i)]], key = Math.min(x,y)*count + Math.max(x,y);
    const incident = edges.get(key) ?? [];
    incident.push(i);
    edges.set(key, incident);
  }
  const insert = new Map<number, number>();
  for (const incident of edges.values()) {
    if (incident.length < 3) continue;
    const pending = new Set(incident);
    let pair = 0;
    const first = incident[0];
    const axis = unit(sub(vertex(next(first)).p,vertex(first).p));
    const separator = unit(cross(axis,normal(first)));
    while (pending.size > 1) {
      const first = pending.values().next().value!;
      const a = vertex(first), b = vertex(next(first)), n = normal(first);
      pending.delete(first);
      let match = -1, agreement = -Infinity;
      for (const corner of pending) {
        if (weld[index[first]] !== weld[index[next(corner)]]) continue;
        const score = dot(n, normal(corner));
        if (score > agreement) { match = corner; agreement = score; }
      }
      if (match < 0) continue;
      pending.delete(match);
      const p = add(mul(add(a.p, b.p), .5), mul(separator, pair++ % 2 ? -.00012 : .00012));
      const influences: [number, number][] = a.joints.map((bone, i) => [bone, a.weights[i]]);
      for (const [i, bone] of b.joints.entries()) {
        const existing = influences.find(influence => influence[0] === bone);
        if (existing) existing[1] += b.weights[i];
        else influences.push([bone, b.weights[i]]);
      }
      const midpoint = vertices.length;
      const uvMid = (a: Vertex,b: Vertex): UV => [(a.uv[0]+b.uv[0])*.5,(a.uv[1]+b.uv[1])*.5];
      const stitched: Vertex = { ...a, p, n: unit(add(a.n, b.n)), uv: packedChart ? uvMid(a,b) : faceUv(p),
        ...normalizedWeights(influences), ao: (a.ao + b.ao) * .5 };
      vertices.push(stitched);
      insert.set(first, midpoint);
      if (packedChart) {
        insert.set(match,vertices.length);
        vertices.push({...stitched,uv:uvMid(vertex(match),vertex(next(match)))});
      } else insert.set(match, midpoint);
    }
  }
  const indices: number[] = [];
  for (let i = 0; i < index.length; i += 3) {
    const middle = [insert.get(i), insert.get(i + 1), insert.get(i + 2)];
    if (!middle.some(x => x !== undefined)) { indices.push(index[i], index[i + 1], index[i + 2]); continue; }
    const start = middle.findIndex(x => x !== undefined);
    const a = index[i + start], b = index[i + (start + 1) % 3], c = index[i + (start + 2) % 3];
    const m = middle[start]!, bc = middle[(start + 1) % 3], ca = middle[(start + 2) % 3];
    if (ca !== undefined) indices.push(a, m, ca, ca, m, c);
    else indices.push(a, m, c);
    if (bc !== undefined) indices.push(m, b, bc, m, bc, c);
    else indices.push(m, b, c);
  }
  return { ...part, vertices, indices };
}

/** Split the welded procedural muzzle along its anatomical lip seam. */
function openLipRim(part: Part): Part {
  const vertices = part.vertices.slice(), indices: number[] = [];
  const splits = new Map<string, number>();
  const half = HERO_SCULPT.lipSeam.x;
  const crossing = (a: number, b: number, side: number) => {
    const aa = Math.min(a, b), bb = Math.max(a, b);
    const q = vertices[aa], r = vertices[bb];
    const t = (lipY - q.p[1]) / (r.p[1] - q.p[1]);
    const p = add(q.p, mul(sub(r.p, q.p), t));
    const split = Math.abs(p[0]) < half && p[2] > .122;
    const key = [aa, bb, split ? side : 0].join('/');
    const existing = splits.get(key);
    if (existing !== undefined) return existing;
    const skin = new Map<number, number>();
    const bone = side > 0 ? B.head : B.jaw;
    const lip = split ? smooth((half - Math.abs(p[0])) / .012) : 0;
    for (const [v, scale] of [[q, 1 - t], [r, t]] as const) {
      for (let i = 0; i < 4; i++) skin.set(v.joints[i], (skin.get(v.joints[i]) ?? 0) + scale * v.weights[i] * (1 - lip));
    }
    if (split) skin.set(bone, (skin.get(bone) ?? 0) + lip * 255);
    p[1] = lipY;
    const index = vertices.length;
    vertices.push({ p, n: unit(add(mul(q.n, 1 - t), mul(r.n, t))), uv: [q.uv[0] + (r.uv[0]-q.uv[0])*t, q.uv[1] + (r.uv[1]-q.uv[1])*t],
      part: 2 | (p[0] > 0 ? leftFlag : 0), fur: 0, ao: q.ao * (1 - t) + r.ao * t,
      ...(split ? { lipSide: side } : {}), ...normalizedWeights([...skin.entries()]) });
    splits.set(key, index);
    return index;
  };
  const eligible = (tri: number[]) => tri.every(id => !(vertices[id].part & seamFlag)) &&
    tri.some(id => vertices[id].p[2] > .118 && Math.abs(vertices[id].p[0]) < half + .009);
  const isAbove = (id: number) => vertices[id].p[1] >= lipY;
  const edgeKey = (a: number, b: number) => Math.min(a,b) * part.vertices.length + Math.max(a,b);
  const cutEdges = new Set<number>();
  for (let i = 0; i < part.indices.length; i += 3) {
    const tri = part.indices.slice(i, i + 3);
    if (!eligible(tri)) continue;
    for (let k = 0; k < 3; k++) {
      const a = tri[k], b = tri[(k + 1) % 3];
      if (isAbove(a) !== isAbove(b)) cutEdges.add(edgeKey(a,b));
    }
  }
  for (let i = 0; i < part.indices.length; i += 3) {
    const tri = part.indices.slice(i, i + 3);
    const above = tri.map(isAbove);
    if (!eligible(tri) && !above.every(value => value === above[0])) {
      const [a,b,c] = tri;
      const split = [cutEdges.has(edgeKey(a,b)),cutEdges.has(edgeKey(b,c)),cutEdges.has(edgeKey(c,a))];
      const start = split.indexOf(true);
      if (start < 0) { indices.push(...tri); continue; }
      if (split.filter(Boolean).length === 1) {
        const p = tri[start], q = tri[(start + 1) % 3], r = tri[(start + 2) % 3];
        const cut = crossing(p,q,isAbove(p) ? 1 : -1);
        indices.push(p,cut,r,cut,q,r);
        continue;
      }
    }
    if (above.every(value => value === above[0]) || !tri.some((a,k) => cutEdges.has(edgeKey(a,tri[(k+1)%3])))) { indices.push(...tri); continue; }
    for (const upper of [true, false]) {
      const polygon: number[] = [];
      for (let edge = 0; edge < 3; edge++) {
        const next = (edge + 1) % 3;
        if (above[edge] === upper) polygon.push(tri[edge]);
        if (above[edge] !== above[next]) polygon.push(crossing(tri[edge], tri[next], upper ? 1 : -1));
      }
      for (let edge = 1; edge + 1 < polygon.length; edge++) {
        const [a, b, c] = [polygon[0], polygon[edge], polygon[edge + 1]];
        if (Math.hypot(...cross(sub(vertices[b].p, vertices[a].p), sub(vertices[c].p, vertices[a].p))) > 2e-10) {
          indices.push(a, b, c);
        }
      }
    }
  }
  return compact({ ...part, vertices, indices });
}

/**
 * Surface nets can share an edge across two separate sheets at a saddle.
 * Pair oppositely wound half-edges by normal continuity, then split each
 * vertex into the triangle fans implied by those pairs.
 */
function splitSurfaceFans(pos: Float32Array, nrm: Float32Array, source: number[]) {
  const point = (i: number): Vec3 => [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]];
  const cornerNext = (i: number) => i % 3 === 2 ? i - 2 : i + 1;
  const triangleNormal: Vec3[] = [];
  const edges = new Map<number, { forward: number[]; reverse: number[] }>();
  const corners: number[][] = Array.from({ length: pos.length / 3 }, () => []);
  const neighbors: number[][] = source.map(() => []);
  for (let i = 0; i < source.length; i += 3) {
    const a = point(source[i]), b = point(source[i + 1]), c = point(source[i + 2]);
    triangleNormal.push(unit(cross(sub(b, a), sub(c, a))));
  }
  for (const [i, a] of source.entries()) {
    corners[a].push(i);
    const b = source[cornerNext(i)];
    const key = Math.min(a, b) * corners.length + Math.max(a, b);
    const edge = edges.get(key) ?? { forward: [], reverse: [] };
    (a < b ? edge.forward : edge.reverse).push(i);
    edges.set(key, edge);
  }
  for (const edge of edges.values()) {
    const left = new Set(edge.forward), right = new Set(edge.reverse);
    while (left.size && right.size) {
      let best = -Infinity, a = -1, b = -1;
      for (const i of left) for (const j of right) {
        const agreement = dot(triangleNormal[Math.floor(i / 3)], triangleNormal[Math.floor(j / 3)]);
        if (agreement > best) { best = agreement; a = i; b = j; }
      }
      left.delete(a);
      right.delete(b);
      const an = cornerNext(a), bn = cornerNext(b);
      neighbors[a].push(bn);
      neighbors[bn].push(a);
      neighbors[b].push(an);
      neighbors[an].push(b);
    }
  }
  const index = source.slice(), positions = Array.from(pos), normals = Array.from(nrm);
  const seen = new Uint8Array(source.length);
  for (const [v, incident] of corners.entries()) {
    let fan = 0;
    for (const first of incident) {
      if (seen[first]) continue;
      const fanCorners = [first];
      seen[first] = 1;
      for (let i = 0; i < fanCorners.length; i++) for (const adjacent of neighbors[fanCorners[i]]) {
        if (!seen[adjacent]) {
          seen[adjacent] = 1;
          fanCorners.push(adjacent);
        }
      }
      if (fan++) {
        const average = unit(fanCorners.map(c => triangleNormal[Math.floor(c / 3)]).reduce(add));
        const next = positions.length / 3;
        // A displacement below 0.1 mm keeps separate sheets distinct after quantization.
        positions.push(...add(point(v), mul(average, .000081)));
        normals.push(...average);
        for (const corner of fanCorners) index[corner] = next;
      }
    }
  }
  return { pos: Float32Array.from(positions), nrm: Float32Array.from(normals), index };
}

function faceWeights([x,y,z]: Vec3) {
  const jaw = smooth((z-.103)/.042)*smooth((.065-Math.abs(x))/.038)*smooth((lipY+.006-y)/.028);
  return normalizedWeights([[B.head,1-jaw],[B.jaw,jaw]]);
}

function surfaceSource() {
  const field = chimpField(spacing, false, true);
  // The existing shell uses eyeball primitives for its procedural shader. The
  // v2 orbital socket keeps the sculpted lids and uses an independent eyeball mesh.
  field.prims = field.prims.filter(primitive => primitive.eye === 0);
  const raw = polygonize(field, spacing);
  const { pos, nrm, index } = splitSurfaceFans(raw.pos, raw.nrm, raw.index);
  const shaded = shadeChimpMesh(field, pos.slice(), nrm, index);
  const skin = shaded.getAttribute('aRegA'), occlusion = shaded.getAttribute('aRegB');
  const joints = shaded.getAttribute('aSkinIndex').array, weights = shaded.getAttribute('aSkinWeight').array;
  const point = (array: Float32Array, i: number): Vec3 => [array[i * 3], array[i * 3 + 1], array[i * 3 + 2]];
  const faceUse = new Uint8Array(pos.length / 3), bodyUse = faceUse.slice();
  const face: number[] = [], body: number[] = [];
  for (let i = 0; i < index.length; i += 3) {
    const tri = index.slice(i, i + 3), [a, b, c] = tri.map(v => point(pos, v));
    if (Math.hypot(...cross(sub(b, a), sub(c, a))) < 2e-10) continue;
    const isFace = frontMask(mul(add(add(a, b), c), 1 / 3));
    (isFace ? face : body).push(...tri);
    for (const v of tri) (isFace ? faceUse : bodyUse)[v] = 1;
  }
  const vertices: Vertex[] = Array.from(faceUse, (onFace, i) => {
    const p = point(pos, i);
    const seam = onFace && bodyUse[i] ? seamFlag : 0;
    const bare = skin.getX(i);
    return { p, n: point(nrm, i), uv: faceUv(p), part: (p[0] > 0 ? leftFlag : 0) | seam | (onFace ? 2 : Number(bare > .65)),
      fur: onFace ? 0 : (1 - bare) * .82, ao: occlusion.getW(i),
      ...(onFace ? faceWeights(p) :
        skinWeights(p, Array.from(joints.slice(i * 4, i * 4 + 4)), Array.from(weights.slice(i * 4, i * 4 + 4)), false)),
    };
  });
  shaded.dispose();
  const parts: [Part, Part] = [{ name: 'body', vertices, indices: body }, { name: 'face', vertices, indices: face }];
  return { field, parts, rings: [96,88,80].map(target => reduceSeam(parts, target)) };
}

export async function makeSurface() {
  await MeshoptSimplifier.ready;
  return surfaceSource();
}

export function shell(source: ReturnType<typeof surfaceSource>, family: Family, lod: 0 | 3) {
  const budgets = lod === 3 ? [family.bodyTriangles, family.faceTriangles] :
    [Math.floor(family.lod0Triangles * .83), Math.ceil(family.lod0Triangles * .17)];
  const ring = family.id < 2 ? 0 : family.id - 1;
  return source.rings[ring].map((part, i) => {
    const limit = 7;
    const reduced = improveDiagonals(collapseSlivers(improveDiagonals(
      simplify(part, budgets[i], lod === 3 ? .008 : .035, true),limit),limit),limit);
    if (i === 1 && lod === 3) {
      // Ring vertices are already direct samples of the shared field.
      reduced.vertices = reduced.vertices.map(vertex => vertex.part&seamFlag ? vertex :
        {...vertex,p:projectSurface(source.field,vertex.p,.0011)});
    }
    const patched = i === 0 ? reduced : splitSaddles(reduced);
    const rims = i === 1 && lod === 3 ? openLipRim(patched) : patched;
    const charted = injectiveCharts(rims,i===1);
    const sculpted = { ...charted, vertices: charted.vertices.map(v => ({ ...v, p: sculptPoint(v.p, family) })) };
    const stitched = lod === 0 && i === 1 ? splitSaddles(sculpted,true) : sculpted;
    return { ...stitched, vertices: snapChart(stitched.vertices,stitched.indices) };
  });
}

/** UV sphere with explicit poles. Rims never contain zero-area triangles. */
function ellipsoid(part: Part, centre: Vec3, radius: Vec3, bone: number, id: number, rings: number, sides: number,
  uv: (s: number, t: number) => UV, yaw = 0, eye = false) {
  const start = part.vertices.length;
  const addVertex = (s: number, t: number) => {
    const phi = s * 2 * Math.PI, theta = t * Math.PI;
    const raw: Vec3 = [Math.sin(theta) * Math.cos(phi), Math.sin(theta) * Math.sin(phi), Math.cos(theta)];
    const rotate = ([x, y, z]: Vec3): Vec3 => [Math.cos(yaw) * x + Math.sin(yaw) * z, y, -Math.sin(yaw) * x + Math.cos(yaw) * z];
    const offset = raw.map((value, i) => value * radius[i]) as Vec3;
    if (eye) offset[2] += .001 * smooth((raw[2] - .83) / .17);
    part.vertices.push({ p: add(centre, rotate(offset)), n: unit(rotate(raw.map((v, i) => v / radius[i]) as Vec3)),
      part: id, fur: 0, ao: 1, uv: uv(s, t), ...rigid(bone) });
  };
  addVertex(0, 0);
  for (let row = 1; row < rings; row++) for (let col = 0; col <= sides; col++) addVertex(col / sides, row / rings);
  addVertex(0, 1);
  const bottom = part.vertices.length - 1;
  for (let col = 0; col < sides; col++) {
    part.indices.push(start, start + 1 + col, start + 2 + col);
    for (let row = 1; row < rings - 1; row++) {
      const a = start + 1 + (row - 1) * (sides + 1) + col, b = a + sides + 1;
      part.indices.push(a, b, a + 1, a + 1, b, b + 1);
    }
    part.indices.push(bottom - (sides + 1) + col + 1, bottom - (sides + 1) + col, bottom);
  }
}

export function eyes(lod: 0 | 3): Part {
  const part: Part = { name: 'eye-pair', vertices: [], indices: [] };
  for (const [i, sign] of [1, -1].entries()) {
    const centre: Vec3 = [sign * EYE.c[0], EYE.c[1], EYE.c[2]];
    const eyeUv = (s: number, t: number) => atlas([i * .25, 0, .25, .25],
      .5 + t * .5 * Math.cos(s * 2 * Math.PI), .5 - t * .5 * Math.sin(s * 2 * Math.PI));
    ellipsoid(part, centre, [EYE.r, EYE.r, EYE.r], B.head, 3 | (i ? 0 : leftFlag),
      lod === 3 ? 12 : 6, lod === 3 ? 24 : 12, eyeUv, sign * HERO_SCULPT.eyeYaw, true);
    if (lod === 3) {
      const start = part.vertices.length;
      const sections = 11;
      for (let j = 0; j < sections; j++) {
        const t = j / (sections - 1), x = (t - .5) * EYE.r * 1.67;
        const y = -.0042 - .0015 * Math.sin(Math.PI * t);
        for (const rim of [0, 1]) {
          const yy = y - rim * .00045;
          const z = Math.sqrt(Math.max(.000001, EYE.r ** 2 - x * x - yy * yy)) + .00055;
          const radial: Vec3 = [x, yy, z];
          part.vertices.push({ p: add(centre, radial), n: unit(radial), uv: atlas([.5, 0, .5, .25], t, .5 + rim * .15),
            part: 4 | (i ? 0 : leftFlag), fur: 0, ao: 1, ...rigid(B.head) });
        }
        if (j > 0) {
          const a = start + j * 2;
          part.indices.push(a - 2, a - 1, a, a, a - 1, a + 1);
        }
      }
    }
  }
  return part;
}

export function oral(family: Family, points: ReturnType<typeof landmarks>, lod: 0 | 3): Part {
  const part: Part = { name: 'oral', vertices: [], indices: [] };
  const box = (p: Vec3, radius: Vec3, bone: number, id: number, rect: Rect, rings: number, sides: number) =>
    ellipsoid(part, p, radius, bone, id, rings, sides, (s, t) => atlas(rect, s, t, .5 / 1024));
  const [, , front] = points.incisorU as Vec3;
  for (const upper of [true, false]) {
    const bone = upper ? B.head : B.jaw;
    const z = upper ? front - .015 : front - .007;
    const tip = upper ? -1 : 1;
    for (const sign of [1, -1]) for (let i = 0; i < (lod === 3 ? family.teeth / 4 : 2); i++) {
      const canine = i === 2;
      const adultCanine = family.id === 0 ? .021 : .014;
      const length = canine ? (upper && family.id < 2 ? adultCanine : .011) : i < 2 ? .008 : .006;
      const x = sign * (.0044 + .008 * Math.min(3, i) + .001 * Math.max(0, i - 3));
      const toothZ = z - .0012 * i - .007 * Math.max(0, i - 2);
      box([x, lipY - tip * (length / 2 - Number(canine) * .004) + (upper ? .0035 : -.0015), toothZ],
        [i < 3 ? .0039 : .0045, length / 2, i < 2 ? .0025 : .004], bone, 5,
        [(upper ? 0 : .5) + (sign < 0 ? .25 : 0) + i / 32, .25, 1 / 32, .25], 3, 6);
    }
    box([0, lipY - tip * .007, z - .022], [.032, .0045, .025], bone, 6,
      [upper ? 0 : .25, .5, .25, .5], 4, 12);
  }
  box([0, lipY - .007, front - .026], [.0185, .0048, .022], B.jaw, 7, [.5, .5, .5, .375], 6, 12);
  box([0, lipY, front - .037], [.028, .017, .018], B.jaw, 8, [.5, .875, .5, .125], 4, 12);
  return part;
}

export function groom(body: Part, face: Part, count: number): Part {
  const part: Part = { name: 'groom', vertices: [], indices: [] };
  const candidates = [...body.vertices, ...face.vertices].filter(v => !(v.part & seamFlag) &&
    (v.fur > .28 && v.p[1] > .53 || v.p[1] > 1.164 && v.p[1] < 1.196 && v.p[2] > .103 && Math.abs(v.p[0]) < .055));
  const nearest = new Float64Array(candidates.length).fill(Infinity);
  let next = Math.floor(candidates.length / 2);
  for (let i = 0; i < count; i++) {
    invariant(next >= 0, 'Insufficient sampled groom roots');
    const root = candidates[next];
    nearest[next] = -1;
    const along = unit(sub([root.p[0] * 1.2, -.73, -.21], mul(root.n, dot([root.p[0] * 1.2, -.73, -.21], root.n))));
    const lateral = unit(cross(along, root.n));
    const length = root.fur > 0 ? .018 + .034 * root.fur : .009;
    const start = part.vertices.length;
    for (let j = 0; j < 4; j++) for (const side of [-1, 1]) {
      const t = j / 3;
      const p = add(root.p, add(mul(root.n, -.001 + length * (.55 * t - .22 * t * t)),
        add(mul(along, t * length), mul(lateral, side * length * (.20 - .13 * t)))));
      part.vertices.push({ ...root, p, n: root.n, part: (root.part & leftFlag) | 9,
        uv: atlas([i % 2 * .5, ((i >> 1) % 4) * .25, .5, .25], (side + 1) / 2, 1 - t, .006),
        uvRoot: root.uv, tangent: [...along, 1] });
    }
    for (let j = 0; j < 6; j += 2) part.indices.push(start + j, start + j + 1, start + j + 2,
      start + j + 2, start + j + 1, start + j + 3);
    let largest = -1;
    next = -1;
    for (const [k, v] of candidates.entries()) {
      const d = sub(v.p, root.p);
      nearest[k] = Math.min(nearest[k], dot(d, d));
      if (nearest[k] > largest) { largest = nearest[k]; next = k; }
    }
  }
  return part;
}

export function combine(parts: Part[]) {
  const vertices: Vertex[] = [], indices: number[] = [];
  for (const part of parts) {
    const offset = vertices.length;
    vertices.push(...part.vertices);
    indices.push(...part.indices.map(i => i + offset));
  }
  return { name: 'body', vertices, indices };
}

export function lod0Ranges(part: Part) {
  const runs: number[][] = [[], [], [], []];
  for (let i = 0; i < part.indices.length; i += 3) {
    const tri = part.indices.slice(i, i + 3);
    const [x, y, z] = mul(tri.map(j => part.vertices[j].p).reduce(add), 1 / 3);
    const bust = y > .965 || (y > .902 && z > -.065 && Math.abs(x) < .13);
    const ruff = y > .853 && y < 1.09 && (z < .02 || Math.abs(x) > .11);
    runs[bust ? Number(ruff) : ruff ? 2 : 3].push(...tri);
  }
  const [a, b, c] = runs.map(run => run.length);
  const mesh = compact({ ...part, indices: runs.flat() });
  const bustIndices = mesh.indices.slice(0, a + b);
  const bustVertices = new Set(bustIndices).size;
  return { mesh, bust: { ...mesh, vertices: mesh.vertices.slice(0, bustVertices), indices: bustIndices },
    ranges: { bust: { firstIndex: 0, indexCount: a + b, vertexCount: bustVertices },
      ruff: { firstIndex: a, indexCount: b + c, vertexCount: new Set(mesh.indices.slice(a, a + b + c)).size } } };
}
