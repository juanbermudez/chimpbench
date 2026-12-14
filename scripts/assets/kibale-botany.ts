import { invariant } from './canonical.ts';
import { add, clamp, cross, dot, lerp, mix, mul, sub, unit, type MeshRange, type Vec3, type Vertex } from './pack-glb.ts';

export type MeshRecipe = [id: string, group: string, variants: number, tri0: number, tri1: number,
  tri2: number, material: string, pivot: string, sizeRule: string];

export const tau = 2 * Math.PI;
const up: Vec3 = [0, 1, 0];

export function seeded(id: string, variant: number, part: string): () => number {
  let state = 2166136261;
  for (const byte of Buffer.from(`kibale/v1/48/${id}/${variant}/${part}`)) state = Math.imul(state ^ byte, 16777619) >>> 0;
  state ||= 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

export function basis(direction: Vec3): [Vec3, Vec3] {
  const a = unit(cross(Math.abs(direction[1]) > 0.9 ? [0, 0, 1] : up, direction));
  return [a, unit(cross(direction, a))];
}

export class Shape {
  readonly vertices: Vertex[] = [];
  readonly indices: number[] = [];
  readonly charts = new Map<number, { uv: [number, number]; normal?: Vec3 }>();
  supportTriangles = 0;

  vertex(p: Vec3, uv: [number, number], slot: number, arc = 0, flutter = 0, transfer = 0, ao = 1): number {
    const crown = transfer ? unit([p[0] / 0.16, (p[1] - 0.37) / 0.38, p[2] / 0.16]) : up;
    this.vertices.push({
      p, uv, slot, arc, flutter, transfer, crown: dot(crown, crown) ? crown : up, ao,
      n: [0, 0, 0], tangent: [0, 0, 0], sign: 1,
    });
    return this.vertices.length - 1;
  }

  tri(a: number, b: number, c: number): void { this.indices.push(a, b, c); }
  quad(a: number, b: number, c: number, d: number): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  seam(start: number, vertex: number, uv: [number, number]) {
    for (let corner = start; corner < this.indices.length; corner++) {
      if (this.indices[corner] === vertex) this.charts.set(corner, { uv });
    }
  }

  planar(start: number, crease = true) {
    const points = this.indices.slice(start).map(index => this.vertices[index].p);
    const n = unit(cross(sub(points[1],points[0]),sub(points[2],points[0])));
    const [u,v] = basis(n);
    const coords = points.map(p => [dot(p,u), dot(p,v)]);
    const lo = [Math.min(...coords.map(p=>p[0])), Math.min(...coords.map(p=>p[1]))];
    const hi = [Math.max(...coords.map(p=>p[0])), Math.max(...coords.map(p=>p[1]))];
    for (const [i,p] of coords.entries()) this.charts.set(start+i, {
      uv: [(p[0]-lo[0])/(hi[0]-lo[0]),(p[1]-lo[1])/(hi[1]-lo[1])],
      ...(crease ? { normal: n } : {}),
    });
  }

  finish(name: string, slot: number, scale: Vec3, wind: number): MeshRange {
    for (let i = 0; i < this.indices.length; i += 3) {
      const ids = this.indices.slice(i,i+3);
      const [a,b,c] = ids.map(index => this.vertices[index]);
      const normal = cross(sub(b.p,a.p),sub(c.p,a.p));
      invariant(dot(normal,normal) > 1e-20,`Degenerate triangle in ${name}`);
      for (const id of ids) this.vertices[id].n = add(this.vertices[id].n,normal);
    }
    for (const vertex of this.vertices) {
      vertex.n = unit(vertex.n);
      invariant(dot(vertex.n,vertex.n) > .9,`Undefined normal in ${name}`);
    }
    bakeVisibility(this.vertices, this.indices, scale);
    return { name, slot, vertices: this.vertices, indices: this.indices, charts: this.charts,
      supportTriangles: this.supportTriangles, wind, scale };
  }
}

interface OccluderTriangle {
  indexes: number[];
  p: Vec3;
  u: Vec3;
  v: Vec3;
  min: Vec3;
  max: Vec3;
}
interface VisibilityTree {
  min: Vec3;
  max: Vec3;
  children?: [VisibilityTree, VisibilityTree];
  triangles?: OccluderTriangle[];
}

function treeFor(triangles: OccluderTriangle[]): VisibilityTree {
  const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const triangle of triangles) for (let axis = 0; axis < 3; axis++) {
    min[axis] = Math.min(min[axis], triangle.min[axis]);
    max[axis] = Math.max(max[axis], triangle.max[axis]);
  }
  if (triangles.length <= 8) return { min, max, triangles };
  const extent = sub(max, min);
  const axis = extent.indexOf(Math.max(...extent));
  const ordered = triangles.slice().sort((a, b) => (a.min[axis] + a.max[axis]) - (b.min[axis] + b.max[axis]));
  const middle = Math.floor(ordered.length / 2);
  return { min, max, children: [treeFor(ordered.slice(0, middle)), treeFor(ordered.slice(middle))] };
}

function blocked(tree: VisibilityTree, point: Vec3, ray: Vec3, inverse: Vec3, vertex: number): boolean {
  let near = 0, far = 0.20;
  for (let axis = 0; axis < 3; axis++) {
    if (Math.abs(ray[axis]) < 1e-12) {
      if (point[axis] < tree.min[axis] || point[axis] > tree.max[axis]) return false;
      continue;
    }
    const a = (tree.min[axis] - point[axis]) * inverse[axis];
    const b = (tree.max[axis] - point[axis]) * inverse[axis];
    near = Math.max(near, Math.min(a, b));
    far = Math.min(far, Math.max(a, b));
    if (far < near) return false;
  }
  if (tree.children) return tree.children.some(child => blocked(child, point, ray, inverse, vertex));
  for (const triangle of tree.triangles!) {
    const h = cross(ray, triangle.v);
    const det = dot(triangle.u, h);
    if (Math.abs(det) < 1e-12 || triangle.indexes.includes(vertex)) continue;
    const delta = sub(point, triangle.p);
    const u = dot(delta, h) / det;
    if (u < 0 || u > 1) continue;
    const q = cross(delta, triangle.u);
    const v = dot(ray, q) / det;
    if (v < 0 || u + v > 1) continue;
    const distance = dot(triangle.v, q) / det;
    if (distance > 0 && distance <= 0.20) return true;
  }
  return false;
}

function bakeVisibility(vertices: Vertex[], indices: number[], scale: Vec3): void {
  const world = vertices.map(({ p }) => [p[0] * scale[0], p[1] * scale[1], p[2] * scale[2]] as Vec3);
  const triangles: OccluderTriangle[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    const indexes = indices.slice(i, i + 3);
    const [p, q, r] = indexes.map(index => world[index]);
    triangles.push({ indexes, p, u: sub(q, p), v: sub(r, p),
      min: [Math.min(p[0], q[0], r[0]), Math.min(p[1], q[1], r[1]), Math.min(p[2], q[2], r[2])],
      max: [Math.max(p[0], q[0], r[0]), Math.max(p[1], q[1], r[1]), Math.max(p[2], q[2], r[2])],
    });
  }
  const tree = treeFor(triangles);
  for (const [index, vertex] of vertices.entries()) {
    const n = unit([vertex.n[0] / scale[0], vertex.n[1] / scale[1], vertex.n[2] / scale[2]]);
    const [x, y] = basis(n);
    const origin = add(world[index], mul(n, 0.001));
    let open = 0;
    for (let i = 0; i < 32; i++) {
      const u = (i + 0.5) / 32;
      const phi = i * 2.399963229728653;
      const ray = add(mul(n, Math.sqrt(1 - u)),
        add(mul(x, Math.sqrt(u) * Math.cos(phi)), mul(y, Math.sqrt(u) * Math.sin(phi))));
      if (!blocked(tree, origin, ray, [1 / ray[0], 1 / ray[1], 1 / ray[2]], index)) open++;
    }
    vertex.ao = Math.max(0.35, open / 32);
  }
}

interface TubeOptions {
  path: (s: number) => Vec3;
  radius: (s: number) => number;
  sides: number;
  steps: number;
  slot: number;
  bends?: boolean;
  squash?: number;
  openEnds?: boolean;
}

export function tube(shape: Shape, options: TubeOptions): void {
  const { path, radius, sides, steps, slot, bends = false, squash = 1 } = options;
  const rings: number[][] = [];
  const centers = Array.from({ length: steps + 1 }, (_, i) => path(i / steps));
  const lengths = [0];
  for (let i = 1; i <= steps; i++) lengths.push(lengths[i - 1] + Math.hypot(...sub(centers[i], centers[i - 1])));
  let radial: Vec3 | undefined;
  for (let i = 0; i <= steps; i++) {
    const s = i / steps;
    const tangent = unit(sub(centers[Math.min(i + 1, steps)], centers[Math.max(i - 1, 0)]));
    radial = radial ? unit(sub(radial, mul(tangent, dot(radial, tangent)))) : basis(tangent)[0];
    if (dot(radial, radial) < 0.9) radial = basis(tangent)[0];
    const side = unit(cross(tangent, radial));
    const arc = bends ? lengths[i] / lengths[steps] : 0;
    const ring: number[] = [];
    for (let j = 0; j < sides; j++) {
      const angle = j / sides * tau;
      const p = add(centers[i], mul(add(mul(radial, Math.cos(angle)), mul(side, Math.sin(angle) * squash)), radius(s)));
      ring.push(shape.vertex(p, [j / sides, s], slot, arc));
    }
    rings.push(ring);
  }
  for (let i = 0; i < steps; i++) {
    for (let j = 0; j < sides; j++) {
      const k = (j + 1) % sides;
      const start = shape.indices.length;
      shape.quad(rings[i][j], rings[i][k], rings[i + 1][k], rings[i + 1][j]);
      if (k === 0) {
        shape.seam(start, rings[i][0], [1, i/steps]);
        shape.seam(start, rings[i+1][0], [1, (i+1)/steps]);
      }
    }
  }
  if (options.openEnds) return;
  for (const end of [0, steps]) {
    const start = shape.indices.length;
    const apex = shape.vertex(centers[end], [0.5, end / steps], slot, bends ? end / steps : 0);
    for (let j = 0; j < sides; j++) {
      const a = rings[end][j], b = rings[end][(j + 1) % sides];
      if (end === 0) shape.tri(apex, b, a);
      else shape.tri(apex, a, b);
    }
    shape.planar(start);
  }
}

interface BladeOptions {
  root: Vec3;
  along: Vec3;
  crosswise: Vec3;
  length: number;
  width: number;
  fold: number;
  bow: number;
  twist: number;
  joints: number;
  slot: number;
  arc: number;
  transfer?: number;
  rigid?: boolean;
  ribbon?: boolean;
  atlasWidth?: number;
  shapeEdge?: (along: number, side: number) => number;
}

export function blade(shape: Shape, options: BladeOptions): void {
  const { root, along, crosswise, length, width, fold, bow, twist, joints, slot, arc, transfer = 0, rigid = false } = options;
  const axis = unit(along);
  const side = unit(sub(crosswise, mul(axis, dot(crosswise, axis))));
  const dorsal = unit(cross(side, axis));
  const ridge = (t: number) => add(add(root, mul(axis, length * t)), mul(dorsal, -bow * length * t * t));
  const start = shape.vertex(root, [0.5, 1], slot, arc, 0, transfer);
  if (options.ribbon) {
    const mid = ridge(.44);
    const bend = rigid ? 0 : mix(arc, 1, .44), flutter = rigid ? 0 : .45;
    const a = shape.vertex(add(mid,mul(side,-width/2)),[0,.56],slot,bend,flutter,transfer);
    const b = shape.vertex(add(add(mid,mul(side,width/2)),mul(dorsal,fold*width)),[1,.56],slot,bend,flutter,transfer);
    const tip = shape.vertex(ridge(1),[.5,0],slot,rigid ? 0 : 1,rigid ? 0 : 1,transfer);
    shape.tri(start,b,a);
    shape.tri(a,b,tip);
    return;
  }
  let prev: number[] | undefined;
  for (let i = 1; i <= joints; i++) {
    const t = i / (joints + 1);
    const extent = width * 0.5 * Math.pow(Math.sin(Math.PI * t), 0.83);
    const mid = ridge(t);
    const ring = [-1, 0, 1].map(j => {
      const edge = extent * (options.shapeEdge?.(t,j) ?? 1);
      const p = add(add(mid, mul(side, j * edge)),
        mul(dorsal, -Math.abs(j) * edge * fold + j * edge * twist * t));
      return shape.vertex(p, [0.5 + j * 0.5 * (options.atlasWidth ?? 1), 1 - t],
        slot, rigid ? 0 : mix(arc, 1, t), rigid ? 0 : Math.abs(j) * t, transfer);
    });
    if (prev) {
      shape.quad(prev[0], prev[1], ring[1], ring[0]);
      shape.quad(prev[1], prev[2], ring[2], ring[1]);
    } else {
      shape.tri(start, ring[1], ring[0]);
      shape.tri(start, ring[2], ring[1]);
    }
    prev = ring;
  }
  const tip = shape.vertex(ridge(1), [0.5, 0], slot, rigid ? 0 : 1, rigid ? 0 : 1, transfer);
  invariant(prev, 'Blade requires an interior joint');
  shape.tri(prev[0], prev[1], tip);
  shape.tri(prev[1], prev[2], tip);
}

const rank = (count: number, kept: number) => Array.from({ length: kept }, (_, i) =>
  kept === 1 ? Math.floor(count / 2) : Math.round(i * (count - 1) / (kept - 1)));

export const boughSpecies = [
  { length: [.14, .32], width: [.45, .68], count: 16 },
  { length: [.12, .25], width: [.28, .46], count: 18 },
  { length: [.09, .23], width: [.32, .60], count: 14 },
] as const;

function bough(shape: Shape, id: string, variant: number, lod: number, slot: number): void {
  const rng = seeded(id, variant, 'spine');
  const lean = mix(.085, .17, rng()) * (variant % 2 === 0 ? 1 : -1);
  const yaw = rng() * tau;
  const path = (s: number): Vec3 => {
    const bend = .009 * Math.sin(Math.PI*s);
    return [lean*s*Math.cos(yaw)-bend*Math.sin(yaw),s,lean*s*Math.sin(yaw)+bend*Math.cos(yaw)];
  };
  const { length, width, count } = boughSpecies[slot];
  const transfer = [.55, .70, .82][lod];
  // The four spray axes and their silhouette blades are shared landmarks at every LOD.
  // The source blades sit behind the envelope blade in each spray. Overlap is local to
  // an individual spray and leaves the gaps between the four axes open.
  const total = count + 2 * variant;
  if (lod === 0) {
    tube(shape,{path, radius:s=>mix(.012,.003,s), sides:6, steps:4,slot:9,bends:true});
  } else {
    const tip = shape.vertex(path(1), [.5,0], 9, 1);
    const radius = .017;
    const base = [0,1,2].map(i => {
      const a = Math.PI / 6 + i * tau / 3;
      return shape.vertex([radius*Math.cos(a),0,radius*Math.sin(a)], [i*.38+.12,1], 9);
    });
    const cap = shape.indices.length;
    shape.tri(base[0],base[1],base[2]);
    shape.planar(cap);
    for (let j=0;j<3;j++) shape.tri(base[(j+1)%3],base[j],tip);
  }
  for (let group = 0; group < 4; group++) {
    const random = seeded(id, variant, `spray/${group}`);
    const t = .18 + group * .238 + .025 * (random()-.5);
    const angle = yaw + group * (137.5 / 180 * Math.PI) + mix(-.10,.10,random());
    const along: Vec3 = [Math.cos(angle), mix(.22,.57,t), Math.sin(angle)];
    const side: Vec3 = [-Math.sin(angle),.1,Math.cos(angle)];
    const span = mix(length[0]*1.22,length[1],.89-.52*t);
    const fitted = lod ? (slot === 1 ? 1.24 : slot === 2 ? (variant===1?1.215:1.19) : 1.14) : 1;
    const breadth = span * mix(width[0],width[1],.66) * fitted;
    const fold = mix(.19,.38,random()), bow = mix(.08,.14,random()), twist = mix(-.23,.23,random());
    const twig = (s: number) => {
      const interval=Math.min(3,Math.floor(s*4));
      return lerp(path(interval/4),path((interval+1)/4),s*4-interval);
    };
    const firstOrdinal=group*Math.floor(total/4)+Math.min(group,total%4);
    const phaseAt=(leaf:number,jitter:number)=>yaw+(firstOrdinal+leaf)*137.5*Math.PI/180+jitter;
    const rootPhase=phaseAt(0,mix(-9,9,random())*Math.PI/180);
    const root = add(twig(t),[.0018*Math.cos(rootPhase),0,.0018*Math.sin(rootPhase)]);
    const fittedLength=lod ? (slot === 1 ? 1.055 : 1.035) : 1;
    const atlasWidth=lod ? (slot===1?.86:slot===2?.93:.96) : 1;
    blade(shape,{root,along,crosswise:side,length:span*fittedLength,width:breadth,fold,bow,twist,joints:1,slot,arc:t,transfer,atlasWidth});
    const members = Math.floor(total / 4) + Number(group < total % 4);
    const axis = unit(along);
    const dorsal = unit(cross(side,axis));
    for (let j = 1; j < (lod === 0 ? members : lod === 1 ? 2 : 1); j++) {
      const r = seeded(id,variant,`spray/${group}/leaf/${j}`);
      const subLength = Math.max(length[0], span * mix(.78,.88,r()));
      const phase=phaseAt(j,mix(-9,9,r())*Math.PI/180);
      const station = lod === 0 ? t + ((j+.5)/members-.5)*.016 : t;
      const basePoint = twig(station);
      // The petiole emerges at its own phyllotactic angle. The lamina turns
      // toward the same canopy opening as the other members of this spray.
      const offset = add(mul(axis,(span-subLength)*.43),[.007*Math.cos(phase),.0004*j,.007*Math.sin(phase)]);
      const direction = add(along,mul(side,.135*Math.sin(phase-angle)));
      const subWidth = subLength * mix(width[0],width[1],.49);
      const attachment = add(basePoint,offset);
      const first = shape.vertex(basePoint,[0,0],9,station);
      const last = shape.vertex(attachment,[1,0],9,t);
      const mid = lerp(basePoint,attachment,.45);
      const ridge = shape.vertex(add(mid,mul(dorsal,.0012)),[.5,1],9,t);
      const rib = shape.vertex(add(mid,mul(side,.001)),[.5,.5],9,t);
      shape.tri(first,last,ridge);
      shape.tri(first,rib,last);
      shape.tri(first,ridge,rib);
      shape.tri(last,rib,ridge);
      blade(shape,{root:attachment,along:direction,crosswise:side,length:subLength,width:subWidth,
        fold,bow,twist,joints:1,slot,arc:t,transfer});
    }
  }
}

function frond(shape: Shape, id: string, variant: number, lod: number, slot: number, origin: Vec3, angle: number, index: number): void {
  const palm = slot === 6;
  const random = seeded(id, variant, `spine/${index}`);
  const r: Vec3 = [Math.cos(angle), 0, Math.sin(angle)];
  const side: Vec3 = [-r[2], 0, r[0]];
  const length = palm ? mix(0.8, 1.55, random()) : mix(0.6, 1.4, random());
  const path = (s: number): Vec3 => add(origin, add(mul(r, length * (palm ? s : s ** 1.5 * 0.76)),
    [0, length * (palm ? 0.50 : 0.78) * Math.sin(s * (palm ? 2.6 : 2.0)), 0]));
  const count = palm ? 10 + 2 * variant : 14 + 2 * variant;
  const steps = lod === 0 ? (palm ? 2 : 16) : lod === 1 ? 2 : 1;
  tube(shape, { path, sides: lod === 0 && !palm ? 4 : 3, steps,
    radius: s => mix(palm ? 0.018 : 0.007, 0.002, s), slot: 9, bends: true });
  const retained = lod === 0 ? count : lod === 1 ? 4 : 2;
  for (const i of rank(count, retained)) {
    const t = mix(0.19, 0.96, (i + 1) / count);
    for (const sign of [-1, 1]) {
      const extent = (palm ? 0.28 : 0.138) * Math.sin(Math.PI * t) ** 0.65 + 0.02;
      const segment = Math.min(steps-1,Math.floor(t*steps));
      const root = lerp(path(segment/steps),path((segment+1)/steps),t*steps-segment);
      blade(shape, { root, along: add(mul(side, sign), add(mul(r, 0.42), [0, -0.15, 0])),
        crosswise: r, length: extent, width: extent * (palm ? 0.22 : 0.48), fold: 0.28, bow: 0.15,
        twist: sign * 0.18, joints: 1, slot, arc: t, ribbon: palm });
    }
  }
}

export function botany(shape: Shape, id: string, variant: number, lod: number, slot: number): [Vec3, number] {
  if (id.endsWith('-bough')) {
    bough(shape, id, variant, lod, slot);
    return [[1, 1, 1], 0.23];
  }
  if (id === 'fern') {
    frond(shape, id, variant, lod, slot, [0, 0, 0], 0, 0);
    return [[1, 1, 1], 0.15];
  }
  if (id === 'palm') {
    const trunk = (s: number): Vec3 => [variant * Math.tan(Math.PI / 10) * 1.66 * s * s, s * (1.4 + variant * 0.26), 0];
    tube(shape, { path: trunk, sides: [8, 6, 3][lod], steps: [8, 3, 1][lod],
      radius: s => mix(0.076, 0.045, s) * (1 + 0.065 * Math.cos(s * 60)), slot: 9 });
    const count = 6 + variant * 2;
    for (const i of rank(count, [count, 5, 3][lod])) {
      const angle = i / count * tau;
      if (lod === 2) {
        blade(shape, { root: trunk(1), along: [Math.cos(angle), 0.25, Math.sin(angle)],
          crosswise: [-Math.sin(angle), 0, Math.cos(angle)], length: 1.12, width: 0.42,
          fold: 0.36, bow: 0.35, twist: 0.22, joints: 2, slot, arc: 0 });
      } else frond(shape, id, variant, lod, slot, trunk(1), angle, i);
    }
    return [[1, 1, 1], 0.32];
  }
  const epiphyte = id === 'epiphyte';
  const count = epiphyte ? 5 + variant * 2 : (id === 'marantaceae' ? 4 : 5) + variant;
  for (const i of rank(count, [count, 3, 3][lod])) {
    const random = seeded(id, variant, `blade/${i}`);
    const angle = i * 2.39996 + 0.5 * random();
    const outward: Vec3 = [Math.cos(angle), 0, Math.sin(angle)];
    const tip = add(mul(outward, epiphyte ? 0.055 : 0.12 + i * 0.025), [0, epiphyte ? 0.12 : 0.21 + i * 0.09, 0]);
    const length = epiphyte ? mix(0.18, 0.35, random()) : mix(0.33, 0.60, random());
    if (lod < 2) tube(shape, { path: s => lerp([0, 0, 0], tip, s), radius: s => mix(0.005, 0.002, s),
      sides: lod === 0 && !epiphyte ? 4 : 3, steps: 1, slot: 9, bends: true, openEnds: lod === 0 && !epiphyte });
    blade(shape, { root: lod === 2 ? [0, 0, 0] : tip, along: add(outward, [0, 0.8 + 0.4 * random(), 0]),
      crosswise: [-outward[2], 0, outward[0]], length: lod === 2 ? length + tip[1] * 0.5 : length,
      width: length * (id === 'aframomum' ? 0.3 : 0.5), fold: 0.4, bow: 0.13, twist: mix(-0.28, 0.28, random()),
      joints: lod === 0 ? (epiphyte ? 2 : 3) : 1, slot, arc: lod === 2 ? 0 : clamp(tip[1], 0.15, 0.55) });
  }
  return [[1, 1, 1], epiphyte ? 0.09 : 0.23];
}
