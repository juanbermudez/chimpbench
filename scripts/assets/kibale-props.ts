import { invariant } from './canonical.ts';
import { blade, seeded, Shape, tau, tube } from './kibale-botany.ts';
import { add, clamp, mix, type Vec3 } from './pack-glb.ts';

export const fruitColors = ['#e0582a', '#d94a2c', '#e97c2a', '#4d2350', '#e7ab35', '#7a5a38', '#eb9d2e', '#c9a13b', '#d99a35'];

const power = (x: number, exponent: number) => Math.sign(x) * Math.abs(x) ** exponent;
const ringsAt = (steps: number) => Array.from({ length: steps }, (_, i) => i / steps * tau);

function connect(shape: Shape, a: number[], b: number[]): void {
  invariant(a.length === b.length, 'Loft ring counts differ');
  for (let i = 0; i < a.length; i++) {
    const j = (i + 1) % a.length;
    shape.quad(a[i], a[j], b[j], b[i]);
  }
}

function fan(shape: Shape, center: number, ring: number[], reverse: boolean): void {
  for (let i = 0; i < ring.length; i++) {
    const j = (i + 1) % ring.length;
    if (reverse) shape.tri(center, ring[j], ring[i]);
    else shape.tri(center, ring[i], ring[j]);
  }
}

function mineral(shape: Shape, variant: number, lod: number, ford: boolean, slot: number): void {
  const sides = ford ? 8 : 10;
  const parameters = ringsAt(sides);
  const rng = seeded(ford ? 'ford-stone' : 'boulder', variant, 'surface');
  const phases = [rng() * tau, rng() * tau];
  const width = ford ? 1 : [1, 0.83, 0.94, 0.92, 0.46, 0.88][variant];
  const exponent = ford ? [0.35, 0.39, 0.43, 0.47, 0.51, 0.55][variant] : [0.61, 0.70, 0.35, 0.77, 0.59, 0.94][variant];
  const tilt = ford ? Math.tan([0, 3, -5, 7, -9, 12][variant] * Math.PI / 180) : [0.06, 0.32, 0.01, 0.05, 0.02, -0.11][variant];
  const top = ford ? 0.79 : [0.54, 0.72, 0.87, 0.61, 0.48, 0.94][variant];
  const patch = (x: number, z: number) => top + tilt * x + (!ford && variant === 3 ? 0.22 * Math.abs(z) : 0);
  const ring = (height: number, span: number, topRing = false) => parameters.map((angle, i) => {
    const noise = ford ? 1 : 1 + 0.055 * Math.sin(3 * angle + phases[0]) + 0.035 * Math.cos(5 * angle + phases[1]);
    const x = span * power(Math.cos(angle), exponent) * noise;
    const z = span * power(Math.sin(angle), exponent) * width * noise;
    const y = topRing ? patch(x, z) : height + (ford ? 0.03 : 0.085) * Math.cos(3 * angle + phases[0]);
    return shape.vertex([x, y, z], [i / sides, topRing ? 0 : (0.5 - height * 0.3)], slot, 0, 0, 0, mix(0.55, 1, clamp(y + 0.15)));
  });
  let previous = ring(0, ford ? 0.64 : 0.66, true);
  fan(shape, shape.vertex([0, patch(0, 0), 0], [0.5, 0], slot), previous, true);
  shape.supportTriangles = sides;
  const profile: [number, number][] = lod === 0
    ? [[top * 0.71, 0.88], [top * 0.21, 0.99], [-0.24, 0.9], [-0.56, 0.70]]
    : lod === 1 ? [[top * 0.22, 0.99], [-0.49, 0.79]] : [[-0.21, 0.91]];
  for (const [height, span] of profile) {
    const next = ring(height, span);
    connect(shape, previous, next);
    previous = next;
  }
  fan(shape, shape.vertex([0, -0.76, 0], [0.5, 1], slot, 0, 0, 0, 0.55), previous, false);
}

function log(shape: Shape, variant: number, lod: number, slot: number): void {
  const through = variant === 5;
  const phase = seeded('nurse-log', variant, 'spine')() * tau;
  // A fixed ridge and diagonals form the support surface for all three LODs.
  const rails = [-0.34, 0, 0.34];
  const top = (x: number, z: number) => (z === 0 ? 0.98 : 0.92) +
    (through ? 0 : 0.017 * Math.sin(x * tau + phase));
  const xs = [-0.5, -0.25, 0, 0.25, 0.5];
  const patch = xs.map(x => rails.map(z => shape.vertex([x, top(x, z), z],
    [x + 0.5, 0.25 + z * 0.5], slot)));
  for (let i = 0; i < patch.length - 1; i++) {
    for (let j = 0; j < rails.length - 1; j++) shape.quad(patch[i][j], patch[i][j + 1], patch[i + 1][j + 1], patch[i + 1][j]);
  }
  shape.supportTriangles = shape.indices.length / 3;
  const sides = [11, 7, 4][lod];
  const shoulder = Math.asin(0.34 / 0.98);
  const rings = xs.map((x, row) => {
    const ring = [patch[row][2]];
    for (let i = 1; i < sides; i++) {
      const t = i / sides;
      const angle = mix(shoulder, tau - shoulder, t);
      const roughness = 1 + 0.027 * Math.sin(variant + angle * 7 + x * 12);
      const y = Math.cos(angle) * roughness;
      const z = Math.sin(angle) * roughness;
      ring.push(shape.vertex([x, y, z], [x + 0.5, t], slot, 0, 0, 0, mix(0.54, 1, clamp(y + 0.4))));
    }
    ring.push(patch[row][0], patch[row][1]);
    return ring;
  });
  for (let i = 0; i < rings.length - 1; i++) {
    for (let j = 0; j < sides; j++) shape.quad(rings[i][j], rings[i][j + 1], rings[i + 1][j + 1], rings[i + 1][j]);
  }
  for (const end of [0, rings.length - 1]) {
    const ring = rings[end];
    if (through) {
      fan(shape, shape.vertex([xs[end], 0, 0], [0.5, 0.5], slot), ring, end === 0);
      continue;
    }
    const inset = ring.map(index => {
      const [x, y, z] = shape.vertices[index].p;
      const radius = 0.47 + 0.065 * (variant % 4);
      return shape.vertex([x + (end === 0 ? 0.07 : -0.07), y * radius, z * radius],
        [0.5 + z * 0.3, 0.5 + y * 0.3], slot, 0, 0, 0, 0.47);
    });
    if (end === 0) connect(shape, inset, ring);
    else connect(shape, ring, inset);
    fan(shape, shape.vertex([xs[end] * 0.61, -0.04, 0], [0.5, 0.5], slot, 0, 0, 0, 0.35), inset, end === 0);
  }
  if (lod === 0 && (variant === 2 || variant === 3)) {
    for (let i = 0; i < 3 + variant; i++) {
      const x = mix(-0.4, 0.39, i / (2 + variant));
      tube(shape, { path: t => [x + 0.025 * t, mix(-0.27, -0.19, t), (i % 2 ? 1 : -1) * mix(0.80, 1.02, t)],
        radius: t => mix(0.017, 0.049, t), squash: 0.5, sides: 5, steps: 1, slot });
    }
  }
}

function plank(shape: Shape, variant: number, lod: number, slot: number): void {
  const segments = [10, 4, 1][lod];
  const points = lod === 2 ? 4 : lod === 1 ? 6 : 8;
  const rings = Array.from({ length: segments + 1 }, (_, i) => {
    const t = i / segments;
    const crest = 0.08 + (1 - t) ** 1.6;
    const bend = variant * 0.105 * Math.sin(Math.PI * t) * Math.sin(tau * t + 0.8);
    return ringsAt(points).map((theta, j) => shape.vertex([t, -0.11 + crest * (0.5 + 0.5 * Math.cos(theta)),
      bend + mix(0.095, 0.016, t) * Math.sin(theta) * (1 + 0.11 * Math.cos(theta * 3 + t * 7))],
    [t, j / points], slot));
  });
  for (let i = 0; i < segments; i++) connect(shape, rings[i], rings[i + 1]);
  fan(shape, shape.vertex([0, 0.36, 0], [0, 0.5], slot), rings[0], true);
  fan(shape, shape.vertex([1, -0.07, 0], [1, 0.5], slot), rings[segments], false);
}

function vine(shape: Shape, variant: number, lod: number, slot: number): void {
  const count = lod === 2 ? 1 : variant + 1;
  const strands = Array.from({ length: count }, (_, i) => (t: number): Vec3 => {
    const angle = t * tau * (variant + 1) + i / count * tau;
    const wrap = count > 1 ? mix(0.009, 0.035, t) : 0;
    return [0.12 * t * Math.sin(Math.PI * t) + wrap * Math.cos(angle), -t, wrap * Math.sin(angle)];
  });
  for (const path of strands) tube(shape, { path, radius: t => mix(lod === 2 ? 0.029 : 0.022, 0.008, t),
    sides: lod === 2 ? 3 : variant === 2 ? 5 : 6, steps: lod === 0 ? [18, 16, 14][variant] : lod === 1 ? 3 : 4,
    slot, bends: true });
}

function fruit(shape: Shape, center: Vec3, dimensions: Vec3, variant: number, lod: number, slot: number): void {
  const sides = [8, 5, 4][lod];
  const sweeps = [4, 2, 1][lod];
  let previous: number[] | undefined;
  for (let i = 1; i <= sweeps; i++) {
    const t = i / (sweeps + 1);
    const reach = Math.sin(Math.PI * t) * (variant === 1 ? 1.30 - 0.60 * t : 1);
    const ring = ringsAt(sides).map((angle, j) => {
      const ribs = 1 + (variant === 4 || variant === 5 ? 0.12 : 0.035) * Math.cos(angle * (variant === 4 ? 5 : 4));
      return shape.vertex(add(center, [dimensions[0] * reach * Math.cos(angle) * ribs,
        dimensions[1] * -Math.cos(Math.PI * t), dimensions[2] * reach * Math.sin(angle) * ribs]), [j / sides, 1 - t], slot);
    });
    if (previous) connect(shape, ring, previous);
    else fan(shape, shape.vertex(add(center, [0, -dimensions[1], 0]), [0.5, 1], slot), ring, false);
    previous = ring;
  }
  invariant(previous, 'Fruit requires a ring');
  fan(shape, shape.vertex(add(center, [0, dimensions[1] * 0.94, 0]), [0.5, 0], slot), previous, true);
}

export function prop(shape: Shape, id: string, variant: number, lod: number, slot: number): [Vec3, number] {
  switch (id) {
    case 'plank':
      plank(shape, variant, lod, slot);
      return [[0.90 + variant * 0.65, 1.25 + variant * 0.50, 1], 0];
    case 'liana':
      vine(shape, variant, lod, slot);
      return [[1, 3 + variant * 3, 1], 0.29];
    case 'nurse-log':
      log(shape, variant, lod, slot);
      return [[4 + variant * 1.55, 0.36, 0.36], 0];
    case 'boulder':
    case 'ford-stone':
      mineral(shape, variant, lod, id === 'ford-stone', slot);
      return id === 'ford-stone' ? [[0.564, 0.2115, 0.47], 0] : [[0.50 + variant * 0.16, 0.50 + variant * 0.16, 0.50 + variant * 0.16], 0];
    case 'nest': {
      const strands = [7 + variant, 4, 2][lod];
      const rng = seeded(id, variant, 'spine');
      for (let i = 0; i < strands; i++) {
        const phase = rng() * tau, height = i / strands;
        tube(shape, { path: s => {
          const a = phase + s * (tau - 0.36);
          const radius = mix(0.19, 0.54, height) + 0.019 * Math.sin(a * 5 + i);
          return [radius * Math.cos(a), 0.035 + 0.23 * height ** 2 + 0.018 * Math.sin(a * 5), radius * 0.82 * Math.sin(a)];
        }, sides: lod === 0 ? 4 : 3, steps: [7, 7, 3][lod], radius: s => mix(0.023, 0.012, s), slot });
      }
      return [[1, 1, 1], 0];
    }
    case 'fruit-cluster': {
      const rng = seeded(id, variant, 'spine');
      const count = [4 + variant % 3, 3, 1][lod];
      if (lod < 2) tube(shape, { path: t => [0, -0.16 * t, 0], sides: 3, steps: 1,
        radius: t => mix(0.004, 0.002, t), slot: 9 });
      for (let i = 0; i < count; i++) {
        const t = (i + 0.7) / count;
        const a = i * 2.4;
        const spread = lod === 2 ? 0 : mix(0.054, 0.016, t);
        fruit(shape, [spread * Math.cos(a), -0.04 - 0.11 * t, spread * Math.sin(a)],
          [mix(0.025, 0.037, rng()), lod === 2 ? 0.074 : mix(0.024, 0.052, rng()), mix(0.025, 0.039, rng())],
          variant, lod === 0 ? 1 : 2, slot);
      }
      return [[1, 1, 1], 0];
    }
    case 'fallen-fruit': {
      const r = mix(0.013, 0.039, variant / 8);
      fruit(shape, [0, 0, 0], [r, r * (variant === 5 ? 1.8 : 1.13), r * 0.84], variant, lod, slot);
      return [[1, 1, 1], 0];
    }
    case 'twig': {
      const r = 0.095 + variant * 0.06;
      if (lod === 2) {
        const a = shape.vertex([-r / 2, 0.003, 0], [0, 1], slot);
        const b = shape.vertex([r / 2, 0, 0], [1, 1], slot);
        const c = shape.vertex([-r / 2, 0, 0.003], [0, 0], slot);
        const d = shape.vertex([0, -0.003, -0.003], [0.5, 0.5], slot);
        shape.tri(a, b, c);
        shape.tri(a, d, b);
        shape.tri(a, c, d);
        shape.tri(b, d, c);
      } else {
        tube(shape, { path: t => [r * (t - 0.5), 0.018 * Math.sin(Math.PI * t), t * variant * 0.006],
          sides: 3, steps: lod === 0 ? 3 : 1, radius: t => mix(0.009, 0.003, t), slot });
        if (lod === 0 && variant > 0) tube(shape, { path: t => [r * t * 0.25, mix(0.018, 0.048, t), t * r * 0.30],
          sides: 3, steps: 1, radius: t => mix(0.006, 0.002, t), slot });
      }
      return [[1, 1, 1], 0];
    }
    case 'pod':
      fruit(shape, [0, 0, 0], [0.034 + variant * 0.013, 0.018, 0.017], 5, lod === 0 ? 1 : lod, slot);
      return [[1, 1, 1], 0];
    case 'cast-leaf': {
      const length = 0.075 + variant * 0.048;
      blade(shape, { root: [-length / 2, 0, 0], along: [1, 0.1 + 0.025 * variant, 0],
        crosswise: [0, 0, -1], length, width: length * (0.38 + 0.028 * variant),
        fold: 0.20 + variant * 0.105, bow: 0.10 + variant * 0.05, twist: 0.10 * variant,
        joints: [3, 2, 1][lod], slot, arc: 0 });
      for (const vertex of shape.vertices) {
        vertex.arc = 0;
        vertex.flutter = 0;
      }
      return [[1, 1, 1], 0];
    }
    case 'pebble': {
      const radius = 0.010 + variant * 0.008;
      fruit(shape, [0, 0, 0], [radius, radius * 0.64, radius * 0.82], variant, lod === 0 ? 1 : 2, slot);
      return [[1, 1, 1], 0];
    }
    default:
      throw new Error(`Unknown mesh recipe ${id}`);
  }
}
