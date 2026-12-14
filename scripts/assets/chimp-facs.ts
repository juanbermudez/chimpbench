import { FACS_NAMES } from '../../src/render/creatures/rig.ts';
import { type Part, seamFlag } from './chimp-geometry.ts';
import { clamp, cross, dot, mul, sub, unit, type Vec3 } from './pack-glb.ts';
import type { Vertex } from './chimp-rig.ts';

const lipY = 1.0905;
const correctives = ['CORR_jawOpenLipSeal', 'CORR_funnelJawOpen', 'CORR_screamCorners'] as const;
export const faceTargets = [...FACS_NAMES.slice(0, 21), ...correctives];

interface Region {
  centre: Vec3;
  radius: Vec3;
  mm: number;
  direction: (p: Vec3) => Vec3;
  side?: 1 | -1;
  pair?: boolean;
}

const pair = (centre: Vec3, radius: Vec3, mm: number, direction: Region['direction']): Region[] =>
  ([1, -1] as const).map(side => ({ centre, radius, mm, direction, side }));
const fixed = (x: number, y: number, z: number) => (): Vec3 => [x, y, z];
const lipSide = (y: number) => y >= lipY ? 1 : -1;
const mouth = ([x, y]: Vec3): Vec3 => [-.4 * x / .04, -.3 * (y - lipY) / .018, 1];

const regions: Region[] = [
  { centre: [0, 1.188, .124], radius: [.073, .025, .069], mm: 4, direction: fixed(0, 1, -.28) },
  ...pair([.035, 1.14, .108], [.033, .023, .043], 3, fixed(-.05, 1, .1)),
  { centre: [0, 1.135, .140], radius: [.026, .023, .034], mm: 2.5, direction: fixed(0, 1, .26) },
  ...pair([.018, 1.099, .147], [.028, .015, .026], 7, fixed(.12, 1, -.10)),
  ...pair([.035, 1.091, .137], [.024, .027, .035], 9, fixed(.86, .32, -.45)),
  ...pair([.017, 1.084, .146], [.027, .014, .026], 8, fixed(.10, -1, .08)),
  { centre: [0, 1.071, .136], radius: [.038, .023, .029], mm: 5, direction: fixed(0, 1, .25) },
  { centre: [0, lipY, .145], radius: [.052, .032, .041], mm: 14, direction: mouth },
  { centre: [0, lipY, .149], radius: [.046, .015, .030], mm: 3,
    direction: ([, y]) => [0, -.8 * lipSide(y), -.6] },
  { centre: [0, lipY, .149], radius: [.045, .018, .028], mm: 2.5,
    direction: ([, y]) => [0, lipSide(y), .10] },
  { centre: [0, lipY, .127], radius: [.069, .048, .060], mm: 12,
    direction: ([x, y]) => [-x * 9, lipSide(y), .28] },
  { centre: [0, lipY, .149], radius: [.043, .018, .027], mm: 6,
    direction: ([, y]) => [0, -.23 * lipSide(y), -1] },
  { centre: [0, 1.084, .147], radius: [.036, .014, .027], mm: 10, direction: fixed(0, -.8, .6) },
  ...pair([.0265, 1.161, .121], [.019, .017, .023], 9.5,
    ([, y]) => [0, y > 1.1575 ? -1 : .158, 0]),
  ...pair([.0265, 1.164, .122], [.018, .012, .021], 5, fixed(0, -1, 0)),
  { centre: [0, lipY, .148], radius: [.044, .024, .030], mm: 8, direction: fixed(0, 1, .04) },
  { centre: [0, lipY, .146], radius: [.049, .033, .044], mm: 8, direction: mouth },
  { centre: [.034, lipY, .137], radius: [.027, .023, .033], mm: 6, pair: true,
    direction: ([, y]) => [.8, .62 * lipSide(y), -.31] },
];

const zero: Vec3 = [0, 0, 0];
const smooth = (t: number) => { const x = clamp(t); return x * x * (3 - 2 * x); };

function facialDelta(v: Vertex, r: Region): Vec3 {
  if (v.part & seamFlag) return zero;
  const side = r.side ?? (r.pair && v.p[0] < 0 ? -1 : 1);
  const p: Vec3 = [v.p[0] * side, v.p[1], v.p[2]];
  const w = clamp(1 - Math.hypot(...p.map((value, i) => (value - r.centre[i]) / r.radius[i])) ** 2);
  const blend = r.side ? smooth((p[0] + .006) / .012) : 1;
  const d = r.direction(p);
  const magnitude = r.mm / 1000 * w * w * blend;
  // Blink intentionally moves the lower lid through only 1.5 mm.
  const amplitude = Math.min(1, Math.hypot(...d));
  return mul(unit([side * d[0], d[1], d[2]]), magnitude * amplitude);
}

export function morphTargets(part: Part, swelling: boolean) {
  if (part.name === 'face') return faceTargets.map((name, i) => ({ name, delta: part.vertices.map(v => facialDelta(v, regions[i])) }));
  if (part.name === 'oral') {
    return [{ name: FACS_NAMES[21], delta: part.vertices.map((v): Vec3 =>
      (v.part & 255) === 7 ? [0, -.001 * clamp((v.p[2] - .08) / .04), .030 * smooth((v.p[2] - .075) / .060)] : zero) }];
  }
  if (swelling && part.name === 'body') {
    return ['SWELL_MID', 'SWELL_PEAK'].map((name, i) => ({ name, delta: part.vertices.map((v): Vec3 => {
      const [x, y, z] = v.p;
      const mask = smooth(1 - Math.hypot(x / .061, (y - .55) / .061, (z + .119) / .052));
      return mul(unit([x * 6, (y - .55) * 4, -1]), mask * (i ? .048 : .022));
    }) }));
  }
  return [];
}

export function morphNormals(part: Part, delta: Vec3[]): Vec3[] {
  const changes = part.vertices.map((): Vec3 => [0, 0, 0]);
  for (let i = 0; i < part.indices.length; i += 3) {
    const [ia, ib, ic] = part.indices.slice(i, i + 3);
    if ([ia, ib, ic].every(index => delta[index].every(value => value === 0))) continue;
    const a = part.vertices[ia].p, b = part.vertices[ib].p, c = part.vertices[ic].p;
    const ab = sub(b, a), ac = sub(c, a);
    const before = cross(ab, ac);
    const after = cross(sub(ab, sub(delta[ia], delta[ib])), sub(ac, sub(delta[ia], delta[ic])));
    const diff = sub(after, before);
    const area = Math.hypot(...before);
    if (area < 1e-10) continue;
    for (const index of [ia, ib, ic]) {
      if (delta[index].every(n => n === 0)) continue;
      for (let axis = 0; axis < 3; axis++) changes[index][axis] += .35 * diff[axis] / area;
    }
  }
  return changes.map((change, i) => {
    const n = part.vertices[i].n;
    const tangent = sub(change, mul(n, dot(change, n)));
    return sub(unit([n[0] + tangent[0], n[1] + tangent[1], n[2] + tangent[2]]), n);
  });
}
