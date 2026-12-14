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

type BoughSpray = [station: number, azimuth: number, rise: number, length: number, width: number,
  fold: number, atlasWidth: number];

// Envelope sprays fitted to the phyllotactic L0 meshes against raw and alpha-tested
// projected area. Each variant lists L1 followed by L2, in boughSpecies order.
const boughSprays: readonly (readonly [BoughSpray[], BoughSpray[]])[][] = [
  [
    [ // Ficus 0
      [
        [0.117841, 1.613555, 0.425837, 0.428888, 0.113562, 0.350894, 0.801461],
        [0.234377, 2.738421, 0.157151, 0.38573, 0.240168, 0.04, 0.810575],
        [0.552573, 4.87268, 0.384617, 0.36604, 0.406889, 0.402197, 0.693304],
        [0.886583, 7.510452, 0.613507, 0.246609, 0.317041, 0.391225, 0.760078],
        [0.132845, 2.040549, 0.269007, 0.214004, 0.154128, 0.234856, 0.979772],
        [0.722884, 3.696409, 0.05, 0.142782, 0.065, 0.741111, 0.686448],
      ],
      [
        [0.02, 1.499883, 0.304935, 0.393206, 0.23738, 0.32089, 0.957329],
        [0.276687, 2.882012, 0.153212, 0.398366, 0.257305, 0.381058, 1],
        [0.512554, 4.754579, 0.380581, 0.386007, 0.368304, 0.458997, 1],
        [0.89, 7.563739, 0.461008, 0.418631, 0.264781, 0.379596, 1],
      ],
    ],
    [ // Ficus 1
      [
        [0.217021, 0.664424, 0.248689, 0.269051, 0.190654, 0.698447, 0.638429],
        [0.2096, 1.926427, 0.405488, 0.278964, 0.337063, 0.386076, 0.750076],
        [0.554731, 4.862866, 0.426442, 0.259353, 0.189734, 0.369978, 0.543442],
        [0.432013, 7.95849, 0.065273, 0.245981, 0.179537, 0.715177, 0.53],
        [0.569245, 9.151466, 0.262661, 0.273267, 0.25151, 0.66785, 0.805078],
        [0.774512, 12.315517, 0.380907, 0.275974, 0.209023, 0.077894, 0.813555],
      ],
      [
        [0.252588, 0.257465, 0.05, 0.356219, 0.301488, 0.347192, 1],
        [0.389381, 2.285618, 0.071723, 0.394059, 0.264915, 0.596296, 0.983747],
        [0.504141, 4.472454, 0.221286, 0.4393, 0.268352, 0.638478, 0.686966],
        [0.880551, 7.391698, 0.540742, 0.337439, 0.272866, 0.339029, 0.994446],
      ],
    ],
    [ // Ficus 2
      [
        [0.1277, 0.288183, 0.091712, 0.411466, 0.262222, 0.338325, 0.83914],
        [0.24279, 1.786874, 0.05, 0.35382, 0.299776, 0.244787, 0.750526],
        [0.381801, 4.155799, 0.384392, 0.277406, 0.30336, 0.382204, 0.609342],
        [0.65692, 6.807172, 0.569408, 0.364782, 0.327524, 0.361465, 0.636154],
        [0.036037, 1.346757, 0.444182, 0.182465, 0.137783, 0.518134, 0.975136],
        [0.833413, 3.681864, 0.134174, 0.141194, 0.120437, 0.77, 0.795312],
      ],
      [
        [0.021153, 0.502351, 0.05, 0.42733, 0.2632, 0.283308, 0.982426],
        [0.354849, 2.323659, 0.05, 0.39056, 0.322144, 0.359249, 0.925651],
        [0.394922, 4.588966, 0.477243, 0.335027, 0.278686, 0.633183, 1],
        [0.750751, 7.183842, 0.494816, 0.480084, 0.333609, 0.432744, 0.993907],
      ],
    ],
    [ // Ficus 3
      [
        [0.139679, 0.913406, 0.05, 0.337651, 0.271685, 0.207771, 0.854656],
        [0.195018, 3.196351, 0.05, 0.326703, 0.457798, 0.275021, 0.581447],
        [0.630026, 5.319622, 0.372756, 0.267942, 0.276211, 0.444438, 0.597396],
        [0.52293, 7.866513, 0.486128, 0.407498, 0.332099, 0.603371, 0.748363],
        [0.164536, 2.286475, 0.677012, 0.174849, 0.174308, 0.380252, 0.869607],
        [0.674761, 4.864766, 0.644843, 0.12, 0.067717, 0.254783, 0.927068],
      ],
      [
        [0.074231, 0.799626, 0.05626, 0.404991, 0.2375, 0.371953, 0.914052],
        [0.169691, 2.974748, 0.05, 0.395004, 0.450339, 0.332747, 1],
        [0.652449, 5.140123, 0.391635, 0.288773, 0.329506, 0.454317, 0.993155],
        [0.553622, 7.884523, 0.468528, 0.523936, 0.335783, 0.546722, 0.965426],
      ],
    ],
  ],
  [
    [ // Mimusops 0
      [
        [0.095925, 0.085726, 0.22633, 0.208746, 0.065, 0.243835, 0.724093],
        [0.0524, 2.528065, 0.153108, 0.248938, 0.142955, 0.434151, 0.798184],
        [0.243701, 3.868192, 0.27092, 0.23298, 0.129474, 0.304819, 0.65127],
        [0.412673, 7.906307, 0.219752, 0.181941, 0.112658, 0.065856, 0.761681],
        [0.421422, 9.840604, 0.516036, 0.258313, 0.118315, 0.211781, 0.723829],
        [0.528834, 12.296862, 0.634001, 0.214222, 0.115876, 0.170273, 0.742196],
        [0.747623, 14.471214, 0.647422, 0.20866, 0.11867, 0.04, 0.657772],
      ],
      [
        [0.291425, 0.204619, 0.05, 0.394722, 0.133608, 0.591098, 0.88634],
        [0.3592, 3.150308, 0.411408, 0.315191, 0.128791, 0.293481, 0.963838],
        [0.45558, 5.24807, 0.251743, 0.329752, 0.166172, 0.600985, 0.987493],
        [0.866595, 7.222269, 0.209092, 0.380433, 0.134207, 0.266162, 1],
      ],
    ],
    [ // Mimusops 1
      [
        [0.041311, 0.689657, 0.408943, 0.250675, 0.122618, 0.294896, 0.833382],
        [0.087524, 2.698163, 0.366094, 0.212017, 0.119309, 0.292269, 0.76346],
        [0.434101, 4.816272, 0.07399, 0.250339, 0.138204, 0.364184, 0.593467],
        [0.475798, 7.691054, 0.05, 0.243846, 0.159688, 0.154654, 0.859896],
        [0.627707, 9.503024, 0.332374, 0.245335, 0.132333, 0.634318, 0.808948],
        [0.631519, 11.726448, 0.477682, 0.261612, 0.118868, 0.118923, 0.690362],
      ],
      [
        [0.02, 0.773367, 0.05, 0.388536, 0.117488, 0.319264, 0.904115],
        [0.151837, 2.700558, 0.05, 0.394694, 0.155267, 0.353694, 0.987089],
        [0.421697, 4.84806, 0.312759, 0.352278, 0.135461, 0.551797, 1],
        [0.848191, 7.526039, 0.358187, 0.43195, 0.145483, 0.414951, 1],
      ],
    ],
    [ // Mimusops 2
      [
        [0.209408, 0.065155, 0.471288, 0.364416, 0.157347, 0.560181, 0.74498],
        [0.214772, 2.159383, 0.053264, 0.307956, 0.132925, 0.412854, 0.942733],
        [0.615385, 4.246726, 0.532977, 0.259984, 0.072377, 0.653229, 0.927271],
        [0.752673, 7.100971, 0.05, 0.364172, 0.144309, 0.380649, 0.591957],
        [0.18722, 1.712823, 0.198883, 0.254952, 0.081141, 0.77, 0.646554],
        [0.45093, 3.102966, 0.11463, 0.20075, 0.069534, 0.417285, 0.997632],
      ],
      [
        [0.15089, 0.000273, 0.346125, 0.373478, 0.16644, 0.598842, 0.996132],
        [0.278517, 2.102746, 0.05, 0.331054, 0.189159, 0.519714, 1],
        [0.545039, 4.21905, 0.406227, 0.279684, 0.144476, 0.529956, 0.857011],
        [0.89, 7.354273, 0.214352, 0.454317, 0.151057, 0.424664, 0.988344],
      ],
    ],
    [ // Mimusops 3
      [
        [0.169226, 0.745094, 0.41045, 0.250969, 0.139089, 0.28646, 0.930776],
        [0.165965, 2.418042, 0.32561, 0.229332, 0.212489, 0.410025, 0.715886],
        [0.173794, 4.802245, 0.510991, 0.398128, 0.167416, 0.511395, 0.733697],
        [0.554143, 6.067311, 0.071669, 0.169464, 0.262768, 0.042562, 0.933016],
        [0.163604, 1.263847, 0.311281, 0.23464, 0.19953, 0.263525, 0.646486],
        [0.75632, 3.345001, 0.576769, 0.224782, 0.093529, 0.186141, 0.668343],
      ],
      [
        [0.180402, 0.164873, 0.460603, 0.306135, 0.165892, 0.352335, 0.941823],
        [0.198432, 2.662855, 0.402635, 0.350362, 0.217491, 0.411467, 1],
        [0.268099, 4.908236, 0.442693, 0.460404, 0.167921, 0.532901, 0.97892],
        [0.653156, 6.00559, 0.05, 0.310791, 0.242616, 0.098884, 0.931542],
      ],
    ],
  ],
  [
    [ // Secondary 0
      [
        [0.256652, 0.256976, 0.058683, 0.173811, 0.065, 0.095896, 0.797245],
        [0.446619, 3.118154, 0.390001, 0.301457, 0.138194, 0.140304, 0.851651],
        [0.506159, 3.697958, 0.196103, 0.12, 0.074088, 0.710751, 0.775458],
        [0.836377, 6.52384, 0.433309, 0.394474, 0.074259, 0.476992, 0.672406],
        [0.171692, 1.242717, 0.308292, 0.164391, 0.101009, 0.14743, 0.555071],
        [0.866727, 3.940366, 0.321992, 0.200713, 0.067123, 0.163463, 0.874324],
      ],
      [
        [0.121281, 0.388806, 0.303545, 0.289179, 0.116901, 0.246073, 1],
        [0.405933, 3.160765, 0.330698, 0.358217, 0.124469, 0.290528, 0.958858],
        [0.506127, 4.649056, 0.346721, 0.209421, 0.122014, 0.476448, 0.960752],
        [0.83568, 7.367619, 0.296049, 0.452945, 0.074129, 0.381859, 1],
      ],
    ],
    [ // Secondary 1
      [
        [0.260156, 0.46744, 0.222458, 0.352873, 0.13077, 0.349411, 0.749263],
        [0.326431, 2.966771, 0.269182, 0.226528, 0.108651, 0.360897, 0.925023],
        [0.818884, 4.728192, 0.924707, 0.128352, 0.168313, 0.340371, 0.796871],
        [0.78108, 7.545059, 0.404962, 0.408832, 0.065, 0.702273, 0.675583],
        [0.141578, 1.961061, 0.05, 0.158646, 0.107713, 0.765444, 0.766124],
        [0.790424, 2.916554, 0.215156, 0.12, 0.074098, 0.056613, 0.561181],
      ],
      [
        [0.20626, 0.302876, 0.21611, 0.373798, 0.136462, 0.471412, 0.991775],
        [0.249796, 2.933747, 0.265708, 0.338227, 0.14309, 0.32322, 0.996344],
        [0.690083, 5.066735, 0.457688, 0.302489, 0.143167, 0.53736, 0.982107],
        [0.735412, 7.966744, 0.536492, 0.366925, 0.065, 0.77, 0.980555],
      ],
    ],
    [ // Secondary 2
      [
        [0.174305, 2.077128, 0.100017, 0.467702, 0.119934, 0.04, 0.744229],
        [0.561284, 2.96194, 0.151841, 0.18678, 0.086856, 0.722837, 0.823067],
        [0.564011, 4.489477, 0.05, 0.282568, 0.155512, 0.358938, 0.810015],
        [0.816198, 7.782435, 0.903331, 0.222912, 0.065, 0.497053, 0.877683],
        [0.229684, 1.411712, 0.186172, 0.175657, 0.065, 0.67376, 0.594318],
        [0.733929, 3.684555, 0.174641, 0.208207, 0.107505, 0.59466, 0.571182],
      ],
      [
        [0.037317, 1.300824, 0.05, 0.477047, 0.120311, 0.257887, 1],
        [0.572523, 3.498019, 0.05, 0.354344, 0.149736, 0.434268, 0.979256],
        [0.562676, 5.254877, 0.05, 0.284692, 0.185133, 0.422721, 0.976144],
        [0.89, 7.50037, 0.461487, 0.376898, 0.067595, 0.626143, 0.969581],
      ],
    ],
  ],
];

function boughSpine(id: string, variant: number) {
  const rng = seeded(id, variant, 'spine');
  const lean = mix(.085, .17, rng()) * (variant % 2 === 0 ? 1 : -1);
  const yaw = rng() * tau;
  const path = (s: number): Vec3 => {
    const bend = .009 * Math.sin(Math.PI*s);
    return [lean*s*Math.cos(yaw)-bend*Math.sin(yaw),s,lean*s*Math.sin(yaw)+bend*Math.cos(yaw)];
  };
  const center = (station: number) => {
    const interval = Math.min(3,Math.floor(station*4));
    return lerp(path(interval/4),path((interval+1)/4),station*4-interval);
  };
  return {path,center,yaw};
}

function envelopeBough(shape: Shape, id: string, variant: number, lod: number, slot: number, sprays: BoughSpray[]) {
  const {path,center,yaw}=boughSpine(id,variant);
  const tip=shape.vertex(path(1),[.5,0],9,1);
  const base=[0,1,2].map(i=>{
    const a=Math.PI/6+i*tau/3;
    return shape.vertex([.017*Math.cos(a),0,.017*Math.sin(a)],[i*.38+.12,1],9);
  });
  const cap=shape.indices.length;
  shape.tri(base[0],base[1],base[2]);
  shape.planar(cap);
  for(let j=0;j<3;j++) shape.tri(base[(j+1)%3],base[j],tip);
  for(const [t,azimuth,rise,length,width,fold,atlasWidth] of sprays){
    const angle=yaw+azimuth;
    blade(shape,{root:center(t),along:[Math.cos(angle),rise,Math.sin(angle)],crosswise:[-Math.sin(angle),0,Math.cos(angle)],
      length,width,fold,bow:.12,twist:.12,joints:lod===2?1:2,slot,arc:t,transfer:lod===2?.82:.70,atlasWidth});
  }
}

function bough(shape: Shape, id: string, variant: number, lod: number, slot: number): void {
  const {path,center,yaw}=boughSpine(id,variant);
  const species=boughSpecies[slot], total=species.count+2*variant;
  if(lod!==0){
    envelopeBough(shape,id,variant,lod,slot,boughSprays[slot][variant][lod-1]);
    return;
  }
  tube(shape,{path,radius:s=>mix(.012,.003,s),sides:6,steps:4,slot:9,bends:true});
  for(let ordinal=0;ordinal<total;ordinal++){
    const rng=seeded(id,variant,`leaf/${ordinal}`);
    const t=mix(.085,.88,(ordinal+.18+.64*rng())/total);
    const angle=yaw+ordinal*137.5*Math.PI/180+mix(-9,9,rng())*Math.PI/180;
    const radial:Vec3=[Math.cos(angle),0,Math.sin(angle)], side:Vec3=[-radial[2],0,radial[0]];
    const root=add(center(t),mul(radial,mix(.008,.0025,t)));
    const length=mix(species.length[0],species.length[1],(.32+.53*rng())*(1-.38*t));
    const width=length*mix(species.width[0],species.width[1],.28+.5*rng());
    blade(shape,{root,along:add(radial,[0,mix(.15,.53,rng()),0]),crosswise:side,length,width,
      fold:mix(.19,.38,rng()),bow:mix(.08,.14,rng()),twist:mix(-.23,.23,rng()),joints:1,slot,arc:t,transfer:.55});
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
