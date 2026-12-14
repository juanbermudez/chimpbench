import { B, FACS_NAMES, joint } from '../../src/render/creatures/rig.ts';
import { type Part, seamFlag } from './chimp-geometry.ts';
import { add, clamp, cross, dot, mul, sub, unit, type Vec3 } from './pack-glb.ts';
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
const lipSide = (y: number) => clamp((y-lipY)/.005,-1,1);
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
  { centre: [0, lipY, .149], radius: [.046, .020, .035], mm: 3.1,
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
  const directionPoint: Vec3 = [...p];
  if (v.lipSide && Math.abs(p[0]) < .027) {
    directionPoint[1] = lipY + v.lipSide*.005;
  }
  const d = r.direction(directionPoint);
  const corner = smooth((.045-Math.abs(p[0]))/.021);
  const rim = v.lipSide !== undefined;
  const magnitude = r.mm / 1000 * w * w * blend * (rim ? corner : 1);
  // Blink intentionally moves the lower lid through only 1.5 mm.
  const amplitude = Math.min(1, Math.hypot(...d));
  return mul(unit([side * d[0], d[1], d[2]]), magnitude * amplitude);
}

export const facePoseRows: readonly (readonly [string, number, Record<number, number>])[] = [
  ['neutral',0,{}], ['playRelaxed',.45,{13:.60,6:.35,7:.35,16:.40}],
  ['playFull',.80,{14:.50,13:1,6:.50,7:.50}], ['hootBuild',.25,{11:.80,13:.30}],
  ['hootClimax',.90,{14:.80,13:1,11:.20,6:.30,7:.30}],
  ['scream',.85,{4:.9,5:.9,6:.9,7:.9,8:.8,9:.8,13:1,14:1}],
  ['baredTeeth',.08,{4:.9,5:.9,6:.8,7:.8,8:.7,9:.7,13:1}],
  ['displayPressed',0,{12:.90,10:.50}], ['pout',0,{11:.90,13:.20}],
  ['yawn',1,{14:1,13:1,17:.6,18:.6}], ['blink',0,{17:1,18:1}],
  ['drowsy',0,{19:1,20:1}], ['tongue',.30,{13:.6}], ['grin',1,{0:1,6:1,7:1,13:1}],
];

export function poseMorphWeights(jaw: number, weights: Readonly<Record<number, number>>) {
  const [funnel,left,right,part,stretch] = [11,6,7,13,14].map(i=>weights[i] ?? 0);
  const terms: [number,number][] = Object.entries(weights).map(([key,value])=>[Number(key),value]);
  terms.push([21,jaw*(1-clamp(part+stretch))],[22,funnel*clamp(jaw+stretch)],[23,.5*(left+right)*stretch]);
  return terms.filter(([,weight])=>weight>0);
}

type Target = { name: string; delta: Vec3[] };
const pivot = joint('jaw');
const transform = (c: number, s: number, [x,y,z]: Vec3): Vec3 => [x,c*y-s*z,s*y+c*z];

/** Constrain authored targets on the skinned mesh, prioritizing the corrective bank. */
function fitFacePoses(part: Part, targets: Target[]) {
  const points: Vertex[] = [], source: number[] = [];
  const keys = new Map<string,number>();
  const remap = part.vertices.map((v,i) => {
    const key = [...v.p.map(k=>Math.round(k*1e8)),v.lipSide ?? 0].join('/');
    const old = keys.get(key);
    if (old !== undefined) return old;
    keys.set(key,points.length);
    points.push(v);
    source.push(i);
    return points.length-1;
  });
  const rest = [];
  for (let i=0; i<part.indices.length; i+=3) {
    const [a,b,c] = part.indices.slice(i,i+3).map(v=>remap[v]);
    const ab = sub(points[b].p,points[a].p), ac = sub(points[c].p,points[a].p);
    const normal = cross(ab,ac), area = Math.hypot(...normal);
    if (area >= 1e-10) rest.push({ triangle:[a,b,c], normal:mul(normal,1/area), area,
      lengths:[Math.hypot(...ab),Math.hypot(...ac),Math.hypot(...sub(ac,ab))] });
  }
  const offsets = targets.map(t=>source.map(i=>[...t.delta[i]] as Vec3));
  const jaw = points.map(v=>v.joints.reduce((sum,bone,i)=>sum+(bone===B.jaw ? v.weights[i]/255 : 0),0));
  const flexible = points.map(v=>!(v.part&seamFlag) && v.p[1]<1.208);
  for (let pass=0; pass<52; pass++) {
    let constraints = 0;
    for (const [,open,weights] of facePoseRows) {
      const active = poseMorphWeights(open,weights).map(([k,w])=>({k,w,fit:k>=21 ? 1.7 : .48}));
      if (!active.length) continue;
      const angle = .335*open;
      const cs = jaw.map(w=>1-w+w*Math.cos(angle)), ss = jaw.map(w=>w*Math.sin(angle));
      const sum = active.reduce((a,{w,fit})=>a+w*w*fit,0);
      const pose = points.map(({p},i)=>{
        let q = sub(p,pivot);
        for (const {k,w} of active) q = add(q,mul(offsets[k][i],w));
        return add(pivot,transform(cs[i],ss[i],q));
      });
      const change = (i:number, gradient:Vec3, step:number) => {
        if (!flexible[i]) return;
        const delta = transform(cs[i],-ss[i],mul(gradient,step));
        let actual: Vec3 = [0,0,0];
        for (const {k,w,fit} of active) {
          const prior = offsets[k][i];
          let next = add(prior,mul(delta,w*fit));
          const length = Math.hypot(...next), max = regions[k].mm*.001;
          if (length > max) next = mul(next,max/length);
          offsets[k][i] = next;
          actual = add(actual,mul(sub(next,prior),w));
        }
        pose[i] = add(pose[i],transform(cs[i],ss[i],actual));
      };
      for (const {triangle,normal,area,lengths} of rest) {
        const [a,b,c] = triangle, p = pose[a], q = pose[b], r = pose[c];
        const current = dot(normal,cross(sub(q,p),sub(r,p)));
        const floor = area*.35;
        if (current < floor) {
          const g = [cross(sub(q,r),normal),cross(sub(r,p),normal),cross(sub(p,q),normal)];
          const mass = g.reduce((v,d,i)=>v+(flexible[triangle[i]] ? dot(d,d) : 0),0);
          if (mass > 1e-16) {
            const step = (floor-current)/(mass*sum);
            triangle.forEach((vertex,i)=>change(vertex,g[i],step));
            constraints++;
          }
        }
        for (const [k,[from,to]] of [[a,b],[a,c],[b,c]].entries()) {
          const edge = sub(pose[from],pose[to]), length = Math.hypot(...edge), cap = lengths[k]*2.06;
          const movable = Number(flexible[from])+Number(flexible[to]);
          if (length <= cap || !movable) continue;
          const correction = mul(edge,(length-cap)/(length*movable*sum));
          change(from,correction,-1); change(to,correction,1);
          constraints++;
        }
      }
    }
    if (!constraints) break;
  }
  return targets.map(({name},k)=>({name,delta:remap.map(index=>offsets[k][index])}));
}

export function morphTargets(part: Part, swelling: boolean) {
  if (part.name === 'face') return fitFacePoses(part,faceTargets.map((name,i)=>({name,delta:part.vertices.map(v=>facialDelta(v,regions[i]))})));
  if (part.name === 'oral') {
    return [{ name: FACS_NAMES[21], delta: part.vertices.map((v): Vec3 =>
      (v.part & 255) === 7 ? [0, 0, .014 * smooth((v.p[2] - .085) / .048)] : zero) }];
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
