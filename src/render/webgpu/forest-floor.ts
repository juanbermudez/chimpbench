// The living forest floor for close views: scanned plants and curled dead leaves scattered around the camera.
// Placement is a pure function of world position and seed, so a glade is the same glade on every visit. Everything
// here is drawing only: it reads the terrain and never writes to the world.
import * as T from 'three/webgpu';
import type { EnvWindow } from '../env/field-env';
import type { ContactSurface } from '../env/env-contract';
import { WATER_LEVEL, surfaceOptions } from '../env/shared';
import { boxInFrustum } from '../env/cells';
import { LITTER_LAYER, SPRAY_LAYER } from './forest-materials';

interface LodRow { vertices: number; triangles: number; position: number; normal: number; uv: number; layer: number; index: number }
interface PlantRow { species: string; name: string; box: number[]; lods: LodRow[] }

/** How each scan is used: share of its patch, size range, and the patch it grows in. */
const HABIT = {
  fern_02: { patch: 0, share: 1, scale: [1.0, 1.9], sway: 1 },
  calathea_orbifolia_01: { patch: 1, share: 0.55, scale: [1.3, 2.3], sway: 1 },
  anthurium_botany_01: { patch: 1, share: 0.45, scale: [0.8, 1.5], sway: 1 },
  pachira_aquatica_01: { patch: 2, share: 1, scale: [0.7, 1.35], sway: 1 },
  weed_plant_02: { patch: 3, share: 1, scale: [2.4, 4.6], sway: 1 },
  nettle_plant: { patch: 4, share: 1, scale: [3.2, 5.6], sway: 1 },
} as const;
const SPECIES = Object.keys(HABIT) as (keyof typeof HABIT)[];

export const FLOOR = { cell: 8, reach: 46, grid: 4.2, leaves: 15, lod: [8.5, 21], shade: 15 } as const;
const STRIDE = 14;   // x y z scale | qx qy qz qw | r g b | mesh | radius | height
const CLUSTERS = 3, CLUSTER_LEAVES = 18;
const NESTS = 64, NEST_REACH = 90;

export function floorHash(x: number, z: number, k: number): number {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(z, 0x165667b1) ^ Math.imul(k + 1, 0x9e3779b9);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
/** Smooth value noise in 0..1 with features `size` metres wide. */
function patchNoise(x: number, z: number, size: number, k: number) {
  const u = x / size, v = z / size, i = Math.floor(u), j = Math.floor(v), f = u - i, g = v - j;
  const a = f * f * (3 - 2 * f), b = g * g * (3 - 2 * g);
  return (floorHash(i, j, k) * (1 - a) + floorHash(i + 1, j, k) * a) * (1 - b) + (floorHash(i, j + 1, k) * (1 - a) + floorHash(i + 1, j + 1, k) * a) * b;
}
const step = T.MathUtils.smoothstep;

export type FloorTerrain = Pick<EnvWindow['terrain'], 'height' | 'riverDistance' | 'trailAt' | 'coverAt' | 'poolDistance'> & Partial<Pick<EnvWindow['terrain'], 'contactSurface'>> & { river: { width: number } };
export interface FloorVariant { mesh: number; species: number; radius: number; height: number }

/** One 8 m cell: the plants first, then the dead-leaf clusters. Returns STRIDE floats for each. */
export function scatterCell(terrain: FloorTerrain, seed: number, cx: number, cz: number, variants: readonly FloorVariant[], clusterMesh: number) {
  const out: number[] = [], spec = SPECIES.map((_, k) => variants.filter(v => v.species === k));
  const up = new T.Vector3(0, 1, 0), n = new T.Vector3(), q = new T.Quaternion(), yaw = new T.Quaternion(), salt = seed * 131;
  const seat = (x: number, z: number, lean: number, turn: number) => {
    const y = terrain.height(x, z), e = 0.35;
    n.set(terrain.height(x - e, z) - terrain.height(x + e, z), 2 * e, terrain.height(x, z - e) - terrain.height(x, z + e)).normalize().lerp(up, 1 - lean).normalize();
    q.setFromUnitVectors(up, n).multiply(yaw.setFromAxisAngle(up, turn));
    return y;
  };
  // What stands on the soil here: 2 a rock, 3 a fallen trunk. Rocks stay bare, and trunks carry small plants on top.
  const spot = { y: 0, solidY: 0, nx: 0, ny: 1, nz: 0, kind: 0, objectId: -1, waterY: -Infinity } as ContactSurface;
  const host = (x: number, z: number) => terrain.contactSurface?.(x, z, spot) ? spot.kind : 0;
  const put = (x: number, y: number, z: number, s: number, r: number, g: number, b: number, mesh: number, radius: number, height: number) =>
    out.push(x, y, z, s, q.x, q.y, q.z, q.w, r, g, b, mesh, radius * s, height * s);
  const each = (perMetre: number, kind: number, fn: (x: number, z: number, h: (k: number) => number) => void) => {
    const side = Math.round(FLOOR.cell * Math.sqrt(perMetre)), pitch = FLOOR.cell / side;
    for (let j = 0; j < side; j++) for (let i = 0; i < side; i++) {
      const a = cx * side + i, b = cz * side + j, h = (k: number) => floorHash(a, b, salt + kind * 64 + k);
      fn((a + h(0)) * pitch, (b + h(1)) * pitch, h);
    }
  };
  each(FLOOR.grid, 1, (x, z, h) => {
    const river = terrain.riverDistance(x, z) - terrain.river.width, trail = terrain.trailAt(x, z);
    if (river < 1.2 || trail > 0.35 || terrain.poolDistance(x, z) < 0.5) return;
    const moist = 1 - step(river, 2, 14), light = 1 - terrain.coverAt(x, z), edge = 1 - trail / 0.35;
    // Each patch has its own slow map. Bare litter wins where none of them is strong, so the floor keeps clearings.
    const fern = 0.12 + step(patchNoise(x, z, 9, salt + 1), 0.40, 0.70) * (1.1 + moist), broad = step(patchNoise(x, z, 7, salt + 2), 0.52, 0.78) * (0.8 + 0.7 * moist);
    const sapling = 0.05 + 0.13 * step(patchNoise(x, z, 13, salt + 3), 0.5, 0.8) + 0.06 * light;
    const herb = 0.22 + 0.95 * step(patchNoise(x, z, 5, salt + 4), 0.38, 0.7), nettle = step(patchNoise(x, z, 8, salt + 5), 0.56, 0.78) * (0.7 + 0.9 * light);
    const sum = fern + broad + sapling + herb + nettle, cover = Math.min(0.96, 0.22 + 0.40 * sum) * (0.25 + 0.75 * edge);
    const stand = host(x, z);
    if (stand === 1 || stand === 2 || (stand === 3 && spot.ny < 0.72)) return;
    if (h(2) > (stand === 3 ? 0.8 : cover)) return;
    let roll = h(3) * sum, patch = 0;
    for (const w of [fern, broad, sapling, herb, nettle]) { if (roll < w) break; roll -= w; patch++; }
    if (stand === 3 && patch !== 1) patch = 0;
    let share = h(4), species = 0;
    for (let k = 0; k < SPECIES.length; k++) {
      const habit = HABIT[SPECIES[k]];
      if (habit.patch !== patch) continue;
      species = k;
      if (share < habit.share) break;
      share -= habit.share;
    }
    const set = spec[species];
    if (!set.length) return;
    const v = set[Math.floor(h(5) * set.length)], [lo, hi] = HABIT[SPECIES[species]].scale;
    // Many young, few old. Plants at the trail's edge stay small.
    const s = (lo + (hi - lo) * h(6) ** 1.7) * (stand === 3 ? 0.5 : 0.6 + 0.4 * edge);
    const soil = seat(x, z, 0.45, h(7) * Math.PI * 2), y = stand === 3 ? spot.y - 0.02 : soil, age = 0.80 + 0.36 * h(8), warm = (h(9) - 0.5) * 0.16;
    put(x, y - 0.015 * s, z, s, age * (1 + warm), age, age * (0.94 - warm), v.mesh, v.radius, v.height);
  });
  each(3.4, 2, (x, z, h) => {
    const river = terrain.riverDistance(x, z) - terrain.river.width, trail = terrain.trailAt(x, z);
    if (river < 0.6 || terrain.poolDistance(x, z) < 0.4 || terrain.height(x, z) < WATER_LEVEL + 0.1) return;
    if (h(2) > (0.35 + 0.65 * patchNoise(x, z, 4, salt + 6)) * (1 - 0.75 * trail)) return;
    if (host(x, z)) return;
    const y = seat(x, z, 1, h(7) * Math.PI * 2), tone = 0.5 + 0.55 * h(8);
    put(x, y + 0.004, z, 0.8 + 0.5 * h(6), tone, tone * (0.92 + 0.1 * h(9)), tone * 0.9, clusterMesh + Math.floor(h(5) * CLUSTERS), 0.6, 0.08);
  });
  return new Float32Array(out);
}

/** Dead leaves lying at all angles over half a metre, each cupped and curled its own way. */
function leafCluster(seed: number): T.BufferGeometry {
  const position: number[] = [], normal: number[] = [], uvs: number[] = [], layer: number[] = [], index: number[] = [];
  const m = new T.Matrix4(), e = new T.Euler(), p = new T.Vector3(), n = new T.Vector3();
  for (let i = 0; i < CLUSTER_LEAVES; i++) {
    const h = (k: number) => floorHash(i, seed, 900 + k), cell = Math.floor(h(0) * 15), size = 0.075 + 0.075 * h(1);
    const a = h(2) * Math.PI * 2, r = 0.52 * Math.sqrt(h(3)), curl = (h(4) - 0.25) * 1.5, first = position.length / 3;
    m.makeRotationFromEuler(e.set((h(5) - 0.5) * 0.7, h(6) * Math.PI * 2, (h(7) - 0.5) * 0.8, 'YXZ')).setPosition(Math.cos(a) * r, 0.008 + 0.02 * h(8), Math.sin(a) * r);
    for (let row = 0; row < 4; row++) for (let col = 0; col < 3; col++) {
      const v = row / 3 - 0.5, u = col / 2 - 0.5, bend = curl * v * v * size * 1.6 + u * u * size * (0.5 + 0.9 * h(9));
      p.set(u * size, bend, v * size).applyMatrix4(m); p.y = Math.max(p.y, 0.003);
      n.set(-2 * u * (0.5 + 0.9 * h(9)), 1, -2 * v * curl * 1.6).normalize().transformDirection(m);
      position.push(p.x, p.y, p.z); normal.push(n.x, n.y, n.z);
      uvs.push((cell % 4 + 0.03 + 0.94 * (u + 0.5)) / 4, (Math.floor(cell / 4) + 0.03 + 0.94 * (v + 0.5)) / 4);
      layer.push(LITTER_LAYER, 205 + Math.floor(50 * h(8)), 0, 0);
    }
    for (let row = 0; row < 3; row++) for (let col = 0; col < 2; col++) { const k = first + row * 3 + col; index.push(k, k + 3, k + 1, k + 1, k + 3, k + 4); }
  }
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute(position, 3));
  g.setAttribute('normal', new T.Float32BufferAttribute(normal, 3));
  g.setAttribute('uv', new T.Float32BufferAttribute(uvs, 2));
  g.setAttribute('aLayer', new T.BufferAttribute(new Uint8Array(layer), 4, true));
  g.setIndex(index);
  return g;
}

/** Leafy branches bent over a nest's rim, and a pressed lining, in the nest's own space (bowl radius about 0.7). */
function nestLeaves(): T.BufferGeometry {
  const position: number[] = [], normal: number[] = [], uvs: number[] = [], layer: number[] = [], index: number[] = [];
  const m = new T.Matrix4(), e = new T.Euler(), p = new T.Vector3(), n = new T.Vector3();
  const add = (yaw: number, from: number, y: number, size: number, lift: number, droop: number, roll: number, h: number) => {
    const first = position.length / 3, col = h < 0.6 ? 0 : 1, row = Math.floor(h * 17) & 1;
    m.makeRotationFromEuler(e.set(0, yaw, roll, 'YXZ'));
    for (let i = 0; i < 4; i++) for (let j = 0; j < 2; j++) {
      const v = i / 3, r = from + v * size * 0.95, top = y + lift * v - droop * v * v;
      p.set((j - 0.5) * size * 0.85, top, r).applyMatrix4(m);
      n.set((j - 0.5) * 0.5, 1, -(lift - 2 * droop * v) / size).normalize().transformDirection(m);
      position.push(p.x, p.y, p.z); normal.push(n.x, n.y, n.z);
      uvs.push((col + 0.01 + 0.98 * j) / 2, (row + 0.99 - 0.98 * v) / 2);
      layer.push(SPRAY_LAYER, Math.round(255 * (0.5 + 0.5 * Math.min(1, r / 0.8))), 0, 0);
    }
    for (let i = 0; i < 3; i++) { const k = first + i * 2; index.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
  };
  const h = (i: number, k: number) => floorHash(i, k, 1700);
  for (let i = 0; i < 38; i++) add((i + h(i, 0) * 0.8) / 38 * Math.PI * 2, 0.30 + 0.22 * h(i, 1), 0.12 + 0.16 * h(i, 2), 0.42 + 0.30 * h(i, 3), 0.18 + 0.16 * h(i, 4), 0.10 + 0.24 * h(i, 5), (h(i, 6) - 0.5) * 0.7, h(i, 7));
  for (let i = 38; i < 54; i++) add(h(i, 0) * Math.PI * 2, -0.45 + 0.35 * h(i, 1), 0.05 + 0.03 * h(i, 2), 0.55, 0.05, 0.02, (h(i, 6) - 0.5) * 0.25, h(i, 7));
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute(position, 3));
  g.setAttribute('normal', new T.Float32BufferAttribute(normal, 3));
  g.setAttribute('uv', new T.Float32BufferAttribute(uvs, 2));
  g.setAttribute('aLayer', new T.BufferAttribute(new Uint8Array(layer), 4, true));
  g.setIndex(index);
  return g;
}

export function readPlants(file: ArrayBuffer): { row: PlantRow; geometries: T.BufferGeometry[] }[] {
  const size = new DataView(file).getUint32(0, true), base = 4 + size;
  const head = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 4, size))) as { version: number; variants: PlantRow[] };
  if (head.version !== 1) throw new Error(`Forest plants version ${head.version} is not 1`);
  return head.variants.map(row => ({ row, geometries: row.lods.map(l => {
    const g = new T.BufferGeometry(), position = new Float32Array(file.slice(base + l.position, base + l.position + l.vertices * 12));
    const layer = new Uint8Array(file.slice(base + l.layer, base + l.layer + l.vertices * 4));
    const packed = new Int8Array(file, base + l.normal, l.vertices * 4), normal = new Float32Array(l.vertices * 3);
    const wide = Math.max(row.box[3] - row.box[0], row.box[5] - row.box[2]) / 2, tall = Math.max(row.box[4], 1e-3);
    for (let i = 0; i < l.vertices; i++) {
      for (let c = 0; c < 3; c++) normal[i * 3 + c] = packed[i * 4 + c] / 127;
      // Light reaches the top and the rim first. The heart of the plant stays dark.
      const out = Math.min(1, Math.hypot(position[i * 3], position[i * 3 + 2]) / wide), up = T.MathUtils.clamp(position[i * 3 + 1] / tall, 0, 1);
      layer[i * 4 + 1] = Math.round(255 * Math.min(1, 0.30 + 0.45 * Math.sqrt(up) + 0.35 * out));
    }
    g.setAttribute('position', new T.BufferAttribute(position, 3));
    g.setAttribute('normal', new T.BufferAttribute(normal, 3));
    g.setAttribute('uv', new T.BufferAttribute(new Uint16Array(file.slice(base + l.uv, base + l.uv + l.vertices * 4)), 2, true));
    g.setAttribute('aLayer', new T.BufferAttribute(layer, 4, true));
    g.setIndex(new T.BufferAttribute(new Uint16Array(file.slice(base + l.index, base + l.index + l.triangles * 6)), 1));
    return g;
  }) }));
}

interface Batch { mesh: T.Mesh; geometry: T.InstancedBufferGeometry; place: T.InstancedBufferAttribute; turn: T.InstancedBufferAttribute; tint: T.InstancedBufferAttribute; room: number; count: number }
interface Cell { cx: number; cz: number; data: Float32Array; low: number; high: number }
export interface ForestFloor {
  readonly group: T.Group;
  readonly bytes: number;
  /** True once every cell in reach has been planted. */
  readonly planted: boolean;
  readonly stats: { plants: number; triangles: number; cells: number };
  update(win: EnvWindow, camera: T.Camera, cut: boolean, nests?: T.InstancedMesh): void;
  dispose(): void;
}

export function createForestFloor(file: ArrayBuffer, seed: number, bind: (mesh: T.Mesh, src: T.MeshStandardMaterial) => T.Material): ForestFloor {
  const group = new T.Group(), plants = readPlants(file).filter(p => p.row.species in HABIT);
  group.name = 'forest-floor';
  const variants: FloorVariant[] = plants.map((p, mesh) => ({
    mesh, species: SPECIES.indexOf(p.row.species as keyof typeof HABIT), height: p.row.box[4],
    radius: Math.max(-p.row.box[0], p.row.box[3], -p.row.box[2], p.row.box[5]),
  }));
  const src = new T.MeshStandardMaterial({ alphaTest: 0.5, side: T.DoubleSide, roughness: 0.6 });
  surfaceOptions.set(src, { scan: true, wind: 'plant', plantHeight: 1.1, keep: 0.5, far: FLOOR.reach, wet: 0.8, cloud: true, forestAO: true, a2c: true, bend: true });
  // Nest leaves stay put beside the animal: no keep-clear, no far limit, and only a breath of wind.
  const nestSrc = new T.MeshStandardMaterial({ alphaTest: 0.5, side: T.DoubleSide, roughness: 0.6 });
  surfaceOptions.set(nestSrc, { scan: true, wind: 'plant', plantHeight: 5, wet: 0.8, cloud: true, a2c: true });
  let bytes = 0;
  const owned: { dispose(): void }[] = [src, nestSrc];
  let paint: T.Material | undefined, shade: T.Material | undefined;
  function batch(shape: T.BufferGeometry, room: number, name: string, caster: boolean, source = src): Batch {
    const geometry = new T.InstancedBufferGeometry();
    geometry.setIndex(shape.index);
    for (const key of Object.keys(shape.attributes)) geometry.setAttribute(key, shape.attributes[key]);
    const place = new T.InstancedBufferAttribute(new Float32Array(room * 4), 4), turn = new T.InstancedBufferAttribute(new Float32Array(room * 4), 4);
    const tint = new T.InstancedBufferAttribute(new Uint8Array(room * 4), 4, true);
    for (const [key, at] of [['aPlace', place], ['aTurn', turn], ['aTint', tint]] as const) { at.setUsage(T.DynamicDrawUsage); geometry.setAttribute(key, at); bytes += at.array.byteLength; }
    geometry.instanceCount = 0;
    const mesh: T.Mesh = new T.Mesh(geometry, source);
    mesh.name = name; mesh.frustumCulled = false; mesh.visible = false; mesh.renderOrder = 1;
    if (caster) { mesh.userData.shadowOnly = true; mesh.castShadow = true; mesh.layers.set(1); mesh.onBeforeRender = mesh.onAfterRender = () => {}; }
    else mesh.receiveShadow = true;
    mesh.material = source !== src ? bind(mesh, source) : caster ? shade ??= bind(mesh, src) : paint ??= bind(mesh, src);
    group.add(mesh);
    owned.push(geometry);
    return { mesh, geometry, place, turn, tint, room, count: 0 };
  }
  const weigh = (g: T.BufferGeometry) => { for (const key of Object.keys(g.attributes)) bytes += (g.attributes[key] as T.BufferAttribute).array.byteLength; bytes += g.index!.array.byteLength; owned.push(g); };
  const batches: Batch[][] = plants.map(p => {
    p.geometries.forEach(weigh);
    return [batch(p.geometries[0], 48, `floor-${p.row.name}-0`, false), batch(p.geometries[1], 160, `floor-${p.row.name}-1`, false), batch(p.geometries[2], 640, `floor-${p.row.name}-2`, false),
      batch(p.geometries[1], 128, `floor-${p.row.name}-shadow`, true)];
  });
  for (let k = 0; k < CLUSTERS; k++) {
    const g = leafCluster(k + 1);
    weigh(g);
    batches.push([batch(g, 640, `floor-leaves-${k}`, false)]);
  }
  const nestShape = nestLeaves();
  weigh(nestShape);
  const nestBatch = batch(nestShape, NESTS, 'nest-leaves', false, nestSrc), M = new T.Matrix4(), P = new T.Vector3(), Q = new T.Quaternion(), S = new T.Vector3(), C = new T.Color();
  let dressed: T.InstancedMesh | undefined, nestVersion = -1, nestX = Infinity, nestZ = Infinity;
  const publish = (b: Batch) => {
    b.mesh.visible = b.count > 0;
    b.geometry.instanceCount = b.count;
    if (b.count) for (const at of [b.place, b.turn, b.tint]) { at.clearUpdateRanges(); at.addUpdateRange(0, b.count * 4); at.needsUpdate = true; }
  };
  /** Follows the creature layer's nests: same place, turn, size and browning. */
  function dress(nests: T.InstancedMesh, x: number, z: number) {
    const start = nests.geometry.userData.leafStart as number | undefined;
    if (start === undefined) return;
    if (nests.geometry.drawRange.count !== start) nests.geometry.setDrawRange(0, start);
    dressed = nests;
    if (nests.instanceMatrix.version === nestVersion && Math.hypot(x - nestX, z - nestZ) < 4) return;
    nestVersion = nests.instanceMatrix.version; nestX = x; nestZ = z;
    const b = nestBatch, tint = b.tint.array as Uint8Array;
    b.count = 0;
    for (let i = 0; i < nests.count && b.count < b.room; i++) {
      nests.getMatrixAt(i, M); M.decompose(P, Q, S);
      if (Math.hypot(P.x - x, P.z - z) > NEST_REACH) continue;
      const k = b.count++ * 4;
      P.toArray(b.place.array, k); b.place.array[k + 3] = S.x; Q.toArray(b.turn.array, k);
      if (nests.instanceColor) nests.getColorAt(i, C); else C.set(1, 1, 1);
      tint[k] = 127 * Math.min(1.9, C.r * 0.95); tint[k + 1] = 127 * C.g; tint[k + 2] = 127 * C.b; tint[k + 3] = 255;
    }
    publish(b);
  }
  const cells = new Map<number, Cell>(), key = (cx: number, cz: number) => (cx + 4096) * 8192 + cz + 4096;
  let home: EnvWindow | null = null, dirty = true, planted = false;
  const stats = { plants: 0, triangles: 0, cells: 0 };
  const eye = new T.Vector3(Infinity, 0, 0), aim = new T.Quaternion(), vp = new T.Matrix4(), planes = new Float32Array(24), rings: [number, number][] = [];
  const span = Math.ceil(FLOOR.reach / FLOOR.cell);
  for (let z = -span; z <= span; z++) for (let x = -span; x <= span; x++) if (Math.hypot(x, z) <= span + 0.5) rings.push([x, z]);
  rings.sort((a, b) => a[0] ** 2 + a[1] ** 2 - b[0] ** 2 - b[1] ** 2);
  function plant(cx: number, cz: number) {
    const data = scatterCell(home!.terrain, seed, cx, cz, variants, plants.length);
    let low = Infinity, high = -Infinity;
    for (let i = 0; i < data.length; i += STRIDE) { low = Math.min(low, data[i + 1]); high = Math.max(high, data[i + 1] + data[i + 13]); }
    cells.set(key(cx, cz), { cx, cz, data, low, high });
  }
  function add(b: Batch, d: Float32Array, i: number) {
    if (b.count >= b.room) return;
    const k = b.count++ * 4, p = b.place.array as Float32Array, t = b.turn.array as Float32Array, c = b.tint.array as Uint8Array;
    for (let j = 0; j < 4; j++) { p[k + j] = d[i + j]; t[k + j] = d[i + 4 + j]; }
    for (let j = 0; j < 3; j++) c[k + j] = Math.min(255, d[i + 8 + j] * 127.5);
    c[k + 3] = 255;
  }
  return {
    group, stats, get bytes() { return bytes; }, get planted() { return planted; },
    update(win, camera, cut, nests) {
      if (win !== home) { home = win; cells.clear(); dirty = true; planted = false; }
      const x = camera.position.x, z = camera.position.z, hx = Math.floor(x / FLOOR.cell), hz = Math.floor(z / FLOOR.cell);
      if (nests) dress(nests, x, z);
      // Nearest cells first: enough each frame to outrun a walk, and the first two rings at once after a cut.
      let budget = cut ? 26 : 5;
      planted = true;
      for (const [dx, dz] of rings) {
        if (cells.has(key(hx + dx, hz + dz))) continue;
        if (!budget--) { planted = false; break; }
        plant(hx + dx, hz + dz); dirty = true;
      }
      if (cells.size > rings.length * 2) for (const [k, c] of cells) if (Math.hypot(c.cx - hx, c.cz - hz) > span + 3) cells.delete(k);
      if (!dirty && eye.distanceToSquared(camera.position) < 0.09 && aim.angleTo(camera.quaternion) < 0.02) return;
      eye.copy(camera.position); aim.copy(camera.quaternion); dirty = false;
      camera.updateMatrixWorld();
      vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      const e = vp.elements;
      for (let k = 0; k < 6; k++) {
        const row = k >> 1, sign = k & 1 ? -1 : 1;
        let nx = e[3] + sign * e[row], ny = e[7] + sign * e[4 + row], nz = e[11] + sign * e[8 + row], w = e[15] + sign * e[12 + row];
        // Depth range differs by backend and may run to infinity: only the four sides cull, distance does the rest.
        if (row === 2) { nx = ny = nz = 0; w = 1; } else { const l = Math.hypot(nx, ny, nz) || 1; nx /= l; ny /= l; nz /= l; w /= l; }
        planes[k * 4] = nx; planes[k * 4 + 1] = ny; planes[k * 4 + 2] = nz; planes[k * 4 + 3] = w;
      }
      for (const set of batches) for (const b of set) b.count = 0;
      stats.plants = stats.triangles = stats.cells = 0;
      const [near, mid] = FLOOR.lod;
      for (const c of cells.values()) {
        const x0 = c.cx * FLOOR.cell, z0 = c.cz * FLOOR.cell, dx = Math.max(x0 - x, 0, x - x0 - FLOOR.cell), dz = Math.max(z0 - z, 0, z - z0 - FLOOR.cell), gap = Math.hypot(dx, dz);
        if (gap > FLOOR.reach) continue;
        const seen = boxInFrustum(planes, x0, c.low, z0, x0 + FLOOR.cell, c.high, z0 + FLOOR.cell, 2.2);
        if (!seen && gap > FLOOR.shade) continue;
        stats.cells++;
        const d = c.data;
        for (let i = 0; i < d.length; i += STRIDE) {
          const far = Math.hypot(d[i] - x, d[i + 1] - camera.position.y, d[i + 2] - z), set = batches[d[i + 11]];
          if (set.length === 1) { if (seen && far < FLOOR.leaves) add(set[0], d, i); continue; }
          if (far < FLOOR.shade && d[i + 13] > 0.3) add(set[3], d, i);
          if (!seen || far > FLOOR.reach) continue;
          // Larger plants keep their detail farther out.
          const size = Math.max(0.6, Math.min(1.5, d[i + 12] * 1.4));
          add(set[far < near * size ? 0 : far < mid * size ? 1 : 2], d, i);
        }
      }
      for (const set of batches) for (const b of set) {
        publish(b);
        if (b.count && !b.mesh.userData.shadowOnly) { stats.plants += b.count; stats.triangles += b.count * b.geometry.index!.count / 3; }
      }
    },
    dispose() { dressed?.geometry.setDrawRange(0, Infinity); group.removeFromParent(); for (const o of owned) o.dispose(); cells.clear(); },
  };
}
