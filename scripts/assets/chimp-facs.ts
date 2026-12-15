import { B, FACS_NAMES, joint } from '../../src/render/creatures/rig.ts';
import { EYE, HERO_SCULPT } from '../../src/render/creatures/body.ts';
import { interiorCrossings, separation } from './chimp-contact.ts';
import { type Part, attachmentMask } from './chimp-geometry.ts';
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
  ...pair([.035, 1.091, .137], [.024, .027, .035], 9,
    ([x,y])=>[.86,.32*smooth((x-.026)/.015)*smooth((lipY-y)/.010),-.45*smooth((x-.018)/.015)]),
  ...pair([.017, 1.084, .146], [.027, .014, .026], 8, fixed(.10, -1, .08)),
  { centre: [0, 1.071, .136], radius: [.038, .023, .029], mm: 5, direction: fixed(0, 1, .25) },
  { centre: [0, lipY, .145], radius: [.052, .032, .041], mm: 14, direction: mouth },
  { centre: [0, lipY, .149], radius: [.046, .015, .030], mm: 3,
    direction: ([, y]) => [0, -.8 * lipSide(y), -.6] },
  { centre: [0, lipY, .149], radius: [.046, .020, .035], mm: 5,
    direction: ([, y]) => [0,-1,y>=lipY ? .12 : .84] },
  { centre: [0, lipY, .127], radius: [.069, .048, .060], mm: 12,
    direction: ([x, y]) => [-x * 9,y>=lipY ? -.33 : -1,y>=lipY ? .20 : .88] },
  { centre: [0, lipY, .149], radius: [.043, .018, .027], mm: 6,
    direction: ([, y]) => [0, -.23 * lipSide(y), -1] },
  { centre: [0, 1.084, .147], radius: [.036, .014, .027], mm: 10, direction: fixed(0, -.8, .6) },
  ...pair([.0265, 1.161, .121], [.019, .017, .023], 9.5,
    ([, y]) => [0, y > 1.1575 ? -1 : .158, 0]),
  ...pair([.0265, 1.164, .122], [.018, .012, .021], 5, fixed(0, -1, 0)),
  { centre: [0, lipY, .148], radius: [.044, .024, .030], mm: 8, direction: ([,y])=>[0,y<lipY?1:-.22,.08] },
  { centre: [0, lipY, .146], radius: [.049, .033, .044], mm: 8, direction: ([x,y])=>[-.3*x/.04,y<lipY?.82:-.44,.48] },
  { centre: [.034, lipY, .137], radius: [.027, .023, .033], mm: 6, pair: true,
    direction: ([, y]) => [.8, .62 * lipSide(y), -.31] },
];

const zero: Vec3 = [0, 0, 0];
const smooth = (t: number) => { const x = clamp(t); return x * x * (3 - 2 * x); };

function facialDelta(v: Vertex, r: Region, channel: number): Vec3 {
  if (v.part & attachmentMask) return zero;
  if (channel>=17&&channel<=20) return lidDelta(v,r.side!,channel);
  const side = r.side ?? (r.pair && v.p[0] < 0 ? -1 : 1);
  const [x,y,z]=v.p;
  const p: Vec3 = [x*side,y,z];
  const w = clamp(1 - Math.hypot(...p.map((value, i) => (value - r.centre[i]) / r.radius[i])) ** 2);
  const blend = r.side ? smooth((p[0] + .006) / .012) : 1;
  const directionPoint: Vec3 = [...p];
  if (v.lipSide && Math.abs(p[0]) < .027) {
    directionPoint[1] = lipY + v.lipSide*.005;
  }
  const d = r.direction(directionPoint);
  // Compression moves the tissue into the mouth along a closed seal. The
  // upper and lower sheets cannot push vertically through each other there.
  if (channel===10||channel===12) d[1]*=v.lipSide ? 0 : smooth(Math.abs(y-lipY)/.005);
  const corner = smooth((.051-Math.abs(p[0]))/.025);
  const rim = v.lipSide !== undefined;
  const magnitude = r.mm / 1000 * w * w * blend * (rim ? corner : 1);
  const amplitude = Math.min(1, Math.hypot(...d));
  return mul(unit([side*d[0],d[1],d[2]]),magnitude*amplitude);
}

function lidDelta(v:Vertex,side:number,channel:number):Vec3 {
  const eye:Vec3=[side*EYE.c[0],EYE.c[1],EYE.c[2]];
  const [px,y,pz]=sub(v.p,eye), yaw=side*HERO_SCULPT.eyeYaw;
  const cos=Math.cos(yaw),sin=Math.sin(yaw);
  const x=cos*px-sin*pz,z=sin*px+cos*pz;
  const r=Math.hypot(y,z), radial=Math.hypot(x,y,z);
  // The orbital socket inside the eyeball stays fixed. The visible panel
  // begins outside the entire swept corneal envelope, including its bulge.
  const outerArc=smooth((Math.abs(x)-.003)/.007);
  const clearance=.01358-.00012*outerArc;
  const socketDepth=.005-.002*outerArc;
  if (radial<clearance||z<socketDepth) return zero;
  const lateral=smooth((.019-Math.abs(x))/.005);
  const vertical=smooth((.023-Math.abs(y))/.014);
  const front=smooth((z-socketDepth)/(.004-.0015*outerArc));
  const mobility=lateral*vertical*front*smooth((radial-clearance)/(.0007-.00035*outerArc));
  // Both lid margins approach the equator of the same eye-local sphere.
  // Retain the excursion at the canthi, then fade into the adjacent skin.
  const excursion=(channel<19?.0054:.0050)+.0030*outerArc;
  const closing=channel<19?1:.52+.06*outerArc;
  const shift=mobility*closing*Math.min(Math.abs(y)*.985,excursion);
  const height=y-Math.sign(y)*shift;
  const minimum=Math.sqrt(Math.max(0,.0151**2-x*x));
  const radius=r+Math.max(0,minimum-r)*mobility;
  const depth=Math.sqrt(Math.max(0,radius*radius-height*height));
  const dz=depth-z;
  const delta:Vec3=[sin*dz,height-y,cos*dz];
  return constrainLid(sub(v.p,eye),delta,morphBound('face',channel));
}

function constrainLid(origin:Vec3,delta:Vec3,cap:number):Vec3 {
  const target=add(origin,delta);
  const radius=Math.hypot(...origin), requested=Math.hypot(...target);
  const minimum=Math.min(radius,.0151);
  const limit=(t:number)=>{
    const direction=unit(add(mul(origin,1-t),mul(target,t)));
    return sub(mul(direction,radius+t*(Math.max(minimum,requested)-radius)),origin);
  };
  const full=limit(1);
  if (Math.hypot(...full)<=cap) return full;
  let low=0,high=1;
  for (let i=0;i<12;i++) {
    const middle=(low+high)*.5;
    if (Math.hypot(...limit(middle))<=cap) low=middle;
    else high=middle;
  }
  return limit(low);
}

export const facePoseRows: readonly (readonly [string, number, Record<number, number>])[] = [
  ['neutral',0,{}], ['playRelaxed',.45,{13:.60,6:.35,7:.35,16:.40}],
  ['playFull',.80,{14:.50,13:1,6:.50,7:.50}], ['hootBuild',.25,{11:.80,13:.30}],
  ['hootClimax',.90,{14:.80,13:1,11:.20,6:.30,7:.30}],
  ['scream',.85,{4:.9,5:.9,6:.9,7:.9,8:.8,9:.8,13:1,14:1}],
  ['baredTeeth',.08,{4:.9,5:.9,6:.8,7:.8,8:.7,9:.7,13:1}],
  ['displayPressed',0,{12:.90,10:.50}], ['pout',0,{11:.90,13:.20}],
  ['yawn',1,{14:1,13:1,17:.6,18:.6}], ['blink',0,{17:1,18:1}],
  ['drowsy',0,{19:1,20:1}], ['tongue',.30,{13:.6,21:1}], ['grin',1,{0:1,6:1,7:1,13:1}],
];

export function poseMorphWeights(jaw: number, weights: Readonly<Record<number, number>>) {
  const [funnel,left,right,part,stretch] = [11,6,7,13,14].map(i=>weights[i] ?? 0);
  const terms: [number,number][] = Object.entries(weights).filter(([key])=>Number(key)<=20).map(([key,value])=>[Number(key),value]);
  terms.push([21,jaw*(1-clamp(part+stretch))],[22,funnel*clamp(jaw+stretch)],[23,.5*(left+right)*stretch]);
  return terms.filter(([,weight])=>weight>0);
}

type Target = { name: string; delta: Vec3[] };
const pivot = joint('jaw');
const transform = (c: number, s: number, [x,y,z]: Vec3): Vec3 => [x,c*y-s*z,s*y+c*z];
export const faceFractions = [.20,.12,.12,.12,.14,.14,.16,.16,.14,.14,.14,.30,.18,.18,.55,.18,.16,.06,.06,.06,.06,.22,.30,.18];
const faceMaxMm = [4,3,3,2.5,7,7,9,9,8,8,5,14,3,5,12,6,10,9.5,9.5,5,5,8,8,6];
const unilateral = new Map([[1,2],[4,5],[6,7],[8,9],[17,18],[19,20]]);
const reverseUnilateral = new Map([...unilateral].map(([a,b])=>[b,a]));
const partner = (i:number) => unilateral.get(i)??reverseUnilateral.get(i)??i;
const mirror = ([x,y,z]: Vec3): Vec3 => [-x,y,z];

export function morphBound(part:string,index:number) {
  return (part==='face' ? faceMaxMm[index] : part==='oral' ? 30 : index===0 ? 22 : 48)*.001;
}

/** Constrain authored targets on the skinned mesh, prioritizing the corrective bank. */
function fitFacePoses(part: Part, targets: Target[]) {
  const points: Vertex[] = [], source: number[] = [];
  const keys = new Map<string,number>();
  const keyFor = (v:Vertex,sign=1) => [Math.round(sign*v.p[0]*1e8),Math.round(v.p[1]*1e8),
    Math.round(v.p[2]*1e8),v.lipSide??0].join('/');
  const remap = part.vertices.map((v,i) => {
    const key = keyFor(v);
    const old = keys.get(key);
    if (old !== undefined) return old;
    keys.set(key,points.length);
    points.push(v);
    source.push(i);
    return points.length-1;
  });
  const copies=new Uint16Array(points.length);
  for (const index of remap) copies[index]++;
  const reflected=points.map(v=>keys.get(keyFor(v,-1))??-1);
  const lips=points.flatMap((v,i)=>{
    if (v.lipSide!==1) return [];
    const low=keys.get(keyFor({...v,lipSide:-1}));
    return low===undefined ? [] : [[i,low] as const];
  });
  const rest: { triangle:[number,number,number]; normal:Vec3; area:number; lengths:number[] }[] = [];
  for (let i=0; i<part.indices.length; i+=3) {
    const [a,b,c] = part.indices.slice(i,i+3).map(v=>remap[v]);
    const ab = sub(points[b].p,points[a].p), ac = sub(points[c].p,points[a].p);
    const normal = cross(ab,ac), area = Math.hypot(...normal);
    if (area >= 1e-10) rest.push({ triangle:[a,b,c], normal:mul(normal,1/area), area,
      lengths:[Math.hypot(...ab),Math.hypot(...ac),Math.hypot(...sub(ac,ab))] });
  }
  const triangles=rest.flatMap(({triangle})=>triangle);
  const offsets = targets.map(t=>source.map(i=>[...t.delta[i]] as Vec3));
  const allowed=targets.map(()=>new Uint8Array(points.length));
  for (const k of [13,...offsets.map((_,i)=>i).filter(i=>i!==13)]) {
    const shape=offsets[k];
    const other=partner(k);
    if (other<k) continue;
    const ranking=points.map((v,i)=>({i,amp:Math.hypot(...shape[i]),p:v.p}))
      .filter(({i,amp})=>(amp>1e-8||k===11&&allowed[13][i])&&reflected[i]>=0&&(other!==k||points[i].p[0]>=0))
      .sort((a,b)=>(k===11?allowed[13][b.i]-allowed[13][a.i]:0)||
        b.amp-a.amp||
        Math.abs(a.p[0])-Math.abs(b.p[0])||a.p[1]-b.p[1]||a.p[2]-b.p[2]);
    const limit=Math.floor(faceFractions[k]*part.vertices.length);
    let used=0, paired=0;
    for (const {i} of ranking) {
      const j=reflected[i];
      const both=other===k&&i!==j ? copies[j] : 0;
      if (used+copies[i]+both>limit||other!==k&&paired+copies[j]>limit) continue;
      allowed[k][i]=allowed[other][j]=1;
      used+=copies[i]+both;
      paired+=copies[j];
      offsets[other][j]=mirror(shape[i]);
      if (other===k&&i===j) shape[i][0]=0;
    }
    for (const index of new Set([k,other])) for (let i=0;i<points.length;i++) {
      if (!allowed[index][i]) offsets[index][i]=zero;
    }
  }
  // Pout is a continuous skin deformation across the paired rest seam.
  // Offset the contribution from lips-parting before authoring the purse.
  for (const [i,{p:[x,y,z]}] of points.entries()) {
    if (!allowed[11][i]) continue;
    const weight=smooth(1-Math.hypot(x/.047,(y-lipY)/.031,(z-.151)/.032));
    const purse:Vec3=[-.07*x*weight,-.06*(y-lipY)*weight,.0085*weight];
    offsets[11][i]=mul(sub(purse,mul(offsets[13][i],.2)),1/.9);
  }
  const jaw = points.map(v=>v.joints.reduce((sum,bone,i)=>sum+(bone===B.jaw ? v.weights[i]/255 : 0),0));
  const flexible = points.map(v=>!(v.part&attachmentMask) && v.p[1]<1.208);
  for (let pass=0; pass<156; pass++) {
    let constraints = 0;
    for (const [name,open,weights] of facePoseRows) {
      const terms=poseMorphWeights(open,weights);
      const funnel=terms.find(([k])=>k===11)?.[1]??0;
      // The funnel target compensates AU25 at the pout weight. Fit that
      // coupled motion directly so closing the seam cannot undo other poses.
      const active=terms.filter(([k])=>k!==11).map(([k,w])=>({
        k,w:k===13 ? w-2/9*funnel : w, fit:k>=21 ? (name==='hootBuild' ? 4 : 1.7) : .48,
      })).filter(({w})=>Math.abs(w)>1e-10);
      if (!active.length) continue;
      const angle = .335*open;
      const cs = jaw.map(w=>1-w+w*Math.cos(angle)), ss = jaw.map(w=>w*Math.sin(angle));
      const response=points.map((_,i)=>active.reduce((a,{k,w,fit})=>a+(allowed[k][i] ? w*w*fit : 0),0));
      const pose = points.map(({p},i)=>{
        let q = sub(p,pivot);
        for (const [k,w] of terms) q = add(q,mul(offsets[k][i],w));
        return add(pivot,transform(cs[i],ss[i],q));
      });
      const change = (i:number, gradient:Vec3, step:number, only?:number) => {
        if (!flexible[i]) return;
        const delta = transform(cs[i],-ss[i],mul(gradient,step));
        let actual: Vec3 = [0,0,0];
        for (const {k,w,fit} of active) {
          if (!allowed[k][i]||only!==undefined&&k!==only) continue;
          const prior = offsets[k][i];
          let next = add(prior,mul(delta,w*fit));
          const max = morphBound('face',k);
          if (k>=17&&k<=20) {
            const eye:Vec3=[regions[k].side!*EYE.c[0],EYE.c[1],EYE.c[2]];
            next=constrainLid(sub(points[i].p,eye),next,max);
          } else {
            const length=Math.hypot(...next);
            if (length>max) next=mul(next,max/length);
          }
          const increment=sub(next,prior);
          offsets[k][i] = next;
          if(k===13) offsets[11][i]=add(offsets[11][i],mul(increment,-2/9));
          actual = add(actual,mul(increment,w));
        }
        pose[i] = add(pose[i],transform(cs[i],ss[i],actual));
      };
      for (const {triangle,normal,area,lengths} of rest) {
        const [a,b,c] = triangle, p = pose[a], q = pose[b], r = pose[c];
        const current = dot(normal,cross(sub(q,p),sub(r,p)));
        const floor = area*.35;
        if (current < floor) {
          const g = [cross(sub(q,r),normal),cross(sub(r,p),normal),cross(sub(p,q),normal)];
          const mass = g.reduce((v,d,i)=>v+(flexible[triangle[i]] ? dot(d,d)*response[triangle[i]] : 0),0);
          if (mass > 1e-16) {
            const step = (floor-current)/mass;
            triangle.forEach((vertex,i)=>change(vertex,g[i],step));
            constraints++;
          }
        }
        for (const [k,[from,to]] of [[a,b],[a,c],[b,c]].entries()) {
          const edge = sub(pose[from],pose[to]), length = Math.hypot(...edge), cap = lengths[k]*(name==='baredTeeth'?1.84:name==='hootBuild'?1.88:2.01);
          const movable = (flexible[from] ? response[from] : 0)+(flexible[to] ? response[to] : 0);
          if (length <= cap || !movable) continue;
          const correction = mul(edge,(length-cap)/(length*movable));
          change(from,correction,-1); change(to,correction,1);
          constraints++;
        }
      }
      for (const [upper,lower] of lips) {
        const seal:Vec3=name==='hootBuild' ? zero : [0,.000008,0];
        const gap=sub(sub(pose[upper],pose[lower]),seal);
        const responsePair=response[upper]+response[lower];
        if ((name==='pout'||name==='hootBuild'||name==='displayPressed')&&responsePair>0&&Math.hypot(...gap)>.000003) {
          const correction=mul(gap,.9/responsePair);
          change(upper,correction,-1);
          change(lower,correction,1);
          constraints++;
        }
        if (pass<94&&(name==='playRelaxed'||name==='playFull'||name==='tongue')) {
          const drape=pose[upper][1]-points[upper].p[1]+.0065;
          if (response[upper]>0&&drape>0) {
            change(upper,[0,1,-.55],-.34*drape/response[upper]);
            constraints++;
          }
          const excess=pose[upper][1]-pose[lower][1]-.0016;
          if (responsePair>0&&excess>0) {
            const step=.57*excess/responsePair;
            change(upper,[0,1,0],-step);
            change(lower,[0,1,.48],step);
            constraints++;
          }
          const depth=pose[upper][2]-pose[lower][2]+.0038;
          if (responsePair>0&&depth>0) {
            const step=.65*depth/responsePair;
            change(upper,[0,0,1],-step);
            change(lower,[0,0,1],step);
            constraints++;
          }
        }
        if(pass<96&&name==='hootClimax'&&allowed[22][lower]) {
          const gap=pose[upper][1]-pose[lower][1];
          const term=active.find(({k})=>k===22);
          if(term&&gap<.008) {
            change(lower,[0,-1,-.30],.25*(.008-gap)/(term.w*term.w*term.fit),22);
            constraints++;
          }
        }
        const shut=name==='pout'||name==='hootBuild'||name==='displayPressed';
        const opening=(name==='baredTeeth'||name==='scream') ? .005 : shut ? seal[1] : .00022;
        if (responsePair>0&&pose[upper][1]-pose[lower][1]<opening) {
          const step=(opening-pose[upper][1]+pose[lower][1])*.65/responsePair;
          change(upper,[0,1,0],step);
          change(lower,[0,1,0],-step);
          constraints++;
        }
      }
      if (pass>=44&&pass%3===0) for (const [i,j] of interiorCrossings(pose,triangles)) {
        const a=rest[i].triangle,b=rest[j].triangle;
        const contact=separation(a.map(v=>pose[v]) as [Vec3,Vec3,Vec3],b.map(v=>pose[v]) as [Vec3,Vec3,Vec3]);
        if (!contact) continue;
        const sides=[a.filter(v=>!b.includes(v)&&response[v]>0),b.filter(v=>!a.includes(v)&&response[v]>0)];
        const moving=sides.filter(side=>side.length).length;
        if (!moving) continue;
        const depth=Math.min(.00032,contact.distance+.00006)/moving;
        for (const [side,ids] of sides.entries()) for (const vertex of ids) {
          change(vertex,contact.axis,depth*(side===0?1:-1)/response[vertex]);
        }
        constraints++;
      }
    }
    for (const [k, shape] of offsets.entries()) {
      const other=partner(k);
      if (other<k) continue;
      for (let i=0;i<points.length;i++) {
        const j=reflected[i];
        if (!allowed[k][i]||other===k&&j<i) continue;
        const average=mul(add(shape[i],mirror(offsets[other][j])),.5);
        shape[i]=average;
        offsets[other][j]=mirror(average);
      }
    }
    if (!constraints) break;
  }
  return targets.map(({name},k)=>({name,delta:remap.map(index=>offsets[k][index])}));
}

export function morphTargets(part: Part, swelling: boolean) {
  if (part.name==='face') {
    return fitFacePoses(part,faceTargets.map((name,i)=>({name,delta:part.vertices.map(v=>facialDelta(v,regions[i],i))})));
  }
  if (part.name === 'oral') {
    const tip=Math.max(...part.vertices.filter(v=>(v.part&255)===7).map(v=>v.p[2]));
    return [{ name: FACS_NAMES[21], delta: part.vertices.map((v): Vec3 =>
      (v.part & 255) === 7 ? mul([0,.014,.023],smooth((v.p[2]-tip+.035)/.035)) : zero) }];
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

/** Keep the paired lip edge sealed after signed-short packing. */
export function polishLipSeals(part:Part,deltas:Vec3[][],step:number) {
  const groups=new Map<string,number[]>();
  const key=(v:Vertex,side=v.lipSide,sign=1)=>[sign*v.p[0],v.p[1],v.p[2],side].join('/');
  for(const [i,v] of part.vertices.entries()) if(v.lipSide) {
    const id=key(v), list=groups.get(id)??[];
    list.push(i);
    groups.set(id,list);
  }
  const enabled=(shape:Vec3)=>shape.some(Boolean);
  const cap=(k:number)=>morphBound('face',k)/step;
  const fits=(shape:Vec3,k:number)=>Math.hypot(...shape)<=cap(k);
  const write=(slots:number[],other:number[]|undefined,k:number,shape:Vec3)=>{
    for(const i of slots)deltas[k][i]=shape;
    if(other&&other!==slots)for(const i of other)deltas[k][i]=mirror(shape);
  };
  const pairShape=(a:Vec3,b:Vec3,difference:Vec3,k:number):[Vec3,Vec3]|undefined=>{
    const zeroA=!enabled(a), zeroB=!enabled(b);
    const middle=mul(add(a,b),.5);
    for(const blend of [1,.997,.985,.94,.82,.65,.4,0]) {
      const upper=zeroA?zero:zeroB?difference:middle.map((x,i)=>Math.round(x*blend+difference[i]*.5)) as Vec3;
      const lower=sub(upper,difference);
      if((!zeroB||!enabled(lower))&&fits(upper,k)&&fits(lower,k))return [upper,lower];
    }
  };
  for(const upper of groups.values()){
    const a=part.vertices[upper[0]];
    if(a.lipSide!==1||a.p[0]<0)continue;
    const lower=groups.get(key(a,-1));
    if(!lower)continue;
    const slots=[upper,lower], other=[groups.get(key(a,1,-1)),groups.get(key(a,-1,-1))];
    const ends=[upper[0],lower[0]];
    const parting=ends.map(i=>deltas[13][i]) as [Vec3,Vec3];
    const funnel=ends.map(i=>deltas[11][i]) as [Vec3,Vec3];
    // With weights .2 and .9 the integer difference in AU25 must be a
    // multiple of nine so its counterpart in AU22 is exactly representable.
    const delta=sub(...parting);
    for(const rounding of [Math.round,Math.trunc]) {
      const difference=delta.map(x=>9*rounding(x/9)) as Vec3;
      const q=pairShape(...parting,difference,13);
      const p=pairShape(...funnel,mul(difference,-2/9).map(Math.round) as Vec3,11);
      if(!q||!p)continue;
      for (const side of [0,1]) {
        write(slots[side],other[side],13,q[side]);
        write(slots[side],other[side],11,p[side]);
      }
      break;
    }
    const angle=.25*.335;
    const jawWeights=ends.map(i=>{
      const v=part.vertices[i];
      return v.joints.reduce((sum,bone,k)=>sum+(bone===B.jaw?v.weights[k]/255:0),0);
    });
    // Fit the common rim first. Then fit the 10-micron depth separation
    // from the resulting quantized pose where the two sheets skin separately.
    for (const depth of [0,.00001]) {
      if (depth && Math.abs(jawWeights[0]-jawWeights[1])<=.003) break;
      const skin=ends.map((i,side)=>{
        const v=part.vertices[i];
        const jaw=jawWeights[side];
        const cos=1-jaw+jaw*Math.cos(angle),sin=jaw*Math.sin(angle);
        const base=add(sub(v.p,pivot),mul(add(mul(deltas[11][i],.8),mul(deltas[13][i],.3)),step));
        const corrective=mul(add(mul(deltas[21][i],.175),mul(deltas[22][i],.20)),step);
        return {base,cos,sin,point:transform(cos,sin,add(base,corrective))};
      });
      const middle=mul(add(skin[0].point,skin[1].point),.5);
      for (const [side,{base,cos,sin}] of skin.entries()) {
        const i=ends[side], a21=deltas[21][i], a22=deltas[22][i];
        const allow21=enabled(a21),allow22=enabled(a22);
        if(!allow21&&!allow22)continue;
        const target=add(middle,[0,0,depth*(side===0?-.5:.5)]);
        const [x,y,z]=transform(cos,-sin,target);
        const determinant=cos*cos+sin*sin;
        const exact=sub([x,y/determinant,z/determinant],base);
        const lattice=exact.map(x=>Math.round(40*x/step));
        for(const factor of [1,.992,.975,.93,.83,.65,.4,0]){
          const q21:Vec3=[0,0,0],q22:Vec3=[0,0,0];
          for(let k=0;k<3;k++){
            const n=lattice[k];
            if(allow21&&allow22){
              const residue=((-n%8)+8)%8;
              q21[k]=residue+8*Math.round((factor*a21[k]-residue)/8);
              q22[k]=(n-7*q21[k])/8;
            }else if(allow21) q21[k]=Math.round(n/7);
            else q22[k]=Math.round(n/8);
          }
          if(!fits(q21,21)||!fits(q22,22))continue;
          write(slots[side],other[side],21,q21);
          write(slots[side],other[side],22,q22);
          break;
        }
      }
    }
  }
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
