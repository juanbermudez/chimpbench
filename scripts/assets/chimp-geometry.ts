import { EYE, EAR, HERO_SCULPT, chimpField, fieldDistance, polygonize, shadeChimpMesh,
  type ChimpField } from '../../src/render/creatures/body.ts';
import { B, BONES, abductArm, joint } from '../../src/render/creatures/rig.ts';
// @ts-expect-error The r186 bundled simplifier has no declaration in @types/three.
import { MeshoptSimplifier } from 'three/addons/libs/meshopt_simplifier.module.js';
import { invariant } from './canonical.ts';
import { add, clamp, cross, dot, mul, sub, unit, type Vec3 } from './pack-glb.ts';
import { type Family, type Vertex, type UV, normalizedWeights, rigid, round, skinWeights } from './chimp-rig.ts';
import { projectSurface } from './chimp-surface-bake.ts';
import { injectiveCharts } from './chimp-charts.ts';
import { repairPackedAngles, separateFans } from './chimp-contact.ts';
import { atlas, faceUv, snapChart, type Rect } from './chimp-uv.ts';

export interface Part { name: string; vertices: Vertex[]; indices: number[] }
export const seamFlag = 0x200;
const stitchFlag = 0x400;
export const attachmentMask = seamFlag | stitchFlag;
const transitionFlag = 0x800;
const attachmentSupport = attachmentMask | transitionFlag;
export const attachmentSpacing = .004;
const stitchSpacing = .00375;
const leftFlag = 0x100;
const lipY = 1.0905;
const bodySpacing = .0025;
export const faceSpacing = .00125;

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

export function sculptPoint(p: Vec3, family: Family): Vec3 {
  const [x, y, z] = p;
  const young = [0,0,.24,.34][family.id];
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
  const e=dot(ab,ab),f=dot(ac,ac),g=dot(bc,bc);
  return { normal, ratio: Math.max(e,f,g)/Math.max(1e-18,area), angleCost:Math.sqrt(Math.max(e*f,e*g,f*g))/Math.max(1e-18,area) };
}

const shapeCost = (quality:ReturnType<typeof triangleQuality>,limit:number) =>
  Math.max(quality.ratio,limit*quality.angleCost*Math.sin(8.5*Math.PI/180));

const mirrorBone = BONES.map((name,index)=>{
  const swapped = name.replace(/[LR]$/,side=>side==='L' ? 'R' : 'L');
  return BONES.findIndex(bone=>bone===swapped)>=0 ? BONES.findIndex(bone=>bone===swapped) : index;
});

/** Cut both parts against the same plane, using a single intersection per edge. */
function halfShell(parts: [Part,Part]): [Part,Part] {
  const vertices = parts[0].vertices.slice();
  const intersections = new Map<string,number>();
  const cut = (a:number,b:number) => {
    if (vertices[a].p[0]===0) return a;
    if (vertices[b].p[0]===0) return b;
    const key = [Math.min(a,b),Math.max(a,b)].join('/');
    const prior = intersections.get(key);
    if (prior!==undefined) return prior;
    const u=vertices[a], v=vertices[b], t=u.p[0]/(u.p[0]-v.p[0]);
    const p=add(mul(u.p,1-t),mul(v.p,t));
    p[0]=0;
    const n=unit([0,(1-t)*u.n[1]+t*v.n[1],(1-t)*u.n[2]+t*v.n[2]]);
    const weight = new Map<number,number>();
    for (const [vertex,factor] of [[u,1-t],[v,t]] as const) for (let i=0;i<4;i++) {
      weight.set(vertex.joints[i],(weight.get(vertex.joints[i])??0)+vertex.weights[i]*factor);
    }
    const seam = (u.part&v.part)&seamFlag;
    const index=vertices.length;
    vertices.push({p,n,uv:faceUv(p),part:seam|(u.part&255),fur:(1-t)*u.fur+t*v.fur,ao:(1-t)*u.ao+t*v.ao,
      ...(seam || (u.part&255)===2 ? faceWeights(p) : normalizedWeights([...weight]))});
    intersections.set(key,index);
    return index;
  };
  const index = parts.map(part=>{
    const output:number[]=[];
    for (let i=0;i<part.indices.length;i+=3) {
      const tri=part.indices.slice(i,i+3), clipped:number[]=[];
      for (let j=0;j<3;j++) {
        const a=tri[j],b=tri[(j+1)%3];
        if (vertices[a].p[0]>=0) clipped.push(a);
        if (vertices[a].p[0]*vertices[b].p[0]<0) clipped.push(cut(a,b));
      }
      for (let j=1;j+1<clipped.length;j++) output.push(clipped[0],clipped[j],clipped[j+1]);
    }
    return output;
  });
  const use = new Uint8Array(vertices.length);
  for (const [part,triangles] of index.entries()) for (const id of triangles) use[id]|=1<<part;
  for (const [i,v] of vertices.entries()) {
    const onSeam=use[i]===3;
    if (onSeam!==Boolean(v.part&seamFlag)) {
      vertices[i]={...v,part:onSeam?v.part|seamFlag:v.part&~seamFlag,
        ...(onSeam?faceWeights(v.p):{})};
    }
  }
  return [{...parts[0],vertices,indices:index[0]},{...parts[1],vertices,indices:index[1]}];
}

function reflectPart(part: Part): Part {
  const vertices=part.vertices.slice(), indices=part.indices.slice();
  const partners=part.vertices.map(v=> {
    if (v.p[0]===0) return -1;
    const p: Vec3=[-v.p[0],v.p[1],v.p[2]], n:Vec3=[-v.n[0],v.n[1],v.n[2]];
    const index=vertices.length;
    vertices.push({...v,p,n,part:v.part&~leftFlag,uv:faceUv(p),joints:v.joints.map(bone=>mirrorBone[bone])});
    return index;
  });
  const mirror=(id:number)=>partners[id]<0 ? id : partners[id];
  for (let i=0;i<part.indices.length;i+=3) {
    const [a,b,c]=part.indices.slice(i,i+3);
    if (partners[a]>=0||partners[b]>=0||partners[c]>=0) indices.push(mirror(a),mirror(c),mirror(b));
  }
  return {...part,vertices,indices};
}

/** Collapse the same boundary edge on both sides of the attachment. */
function reduceSeam(parts: [Part, Part], target: number): [Part, Part] {
  const vertices = parts[0].vertices;
  const index = parts.map(part=>{
    const rim:number[]=[];
    for (let i=0;i<part.indices.length;i+=3) {
      const triangle=part.indices.slice(i,i+3);
      if (triangle.some(v=>vertices[v].part&seamFlag)) rim.push(...triangle);
    }
    return rim;
  });
  const replacement = new Map<number,number>();
  const midline = vertices.filter(v=>(v.part&seamFlag)&&v.p[0]===0).length;
  invariant((target+midline)%2===0, 'Unpaired face seam midline');
  const halfTarget=(target+midline)/2;
  let count = vertices.reduce((n, v) => n + Number(Boolean(v.part & seamFlag)), 0);
  while (count > halfTarget) {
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
      if (!(vertices[b].part & seamFlag) || vertices[a].p[0]===0 || vertices[b].p[0]===0) continue;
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
    replacement.set(drop,keep);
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
  const collapse=(part:Part):Part=>{
    const indices:number[]=[];
    const kept=(vertex:number)=>{
      let next=replacement.get(vertex);
      while (next!==undefined) {vertex=next;next=replacement.get(vertex);}
      return vertex;
    };
    for (let i=0;i<part.indices.length;i+=3) {
      const a=kept(part.indices[i]),b=kept(part.indices[i+1]),c=kept(part.indices[i+2]);
      if (a!==b&&b!==c&&c!==a) indices.push(a,b,c);
    }
    return {...part,indices};
  };
  return [collapse(parts[0]),collapse(parts[1])];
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
      if ((vertices[c].part|vertices[d].part)&attachmentMask &&
        Math.hypot(...sub(pc,pd))>stitchSpacing) continue;
      const beforeA = triangleQuality(pa,pb,pc), beforeB = triangleQuality(pb,pa,pd);
      const before = Math.max(shapeCost(beforeA,limit),shapeCost(beforeB,limit));
      if (before <= limit) continue;
      const afterA = triangleQuality(pc,pd,pb), afterB = triangleQuality(pd,pc,pa);
      const seamEar = Boolean(vertices[a].part&vertices[b].part&(vertices[c].part|vertices[d].part)&seamFlag);
      if (Math.max(shapeCost(afterA,limit),shapeCost(afterB,limit)) >= .92 * before ||
        dot(add(beforeA.normal,beforeB.normal),afterA.normal) <= 0 ||
        dot(add(beforeA.normal,beforeB.normal),afterB.normal) <= 0 ||
        !seamEar && dot(beforeA.normal,beforeB.normal) < .38 * Math.hypot(...beforeA.normal) * Math.hypot(...beforeB.normal)) continue;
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
  for (let pass = 0; pass < 22; pass++) {
    const count = vertices.length;
    const rings = Array.from({length:count}, () => new Set<number>());
    const incident = Array.from({length:count}, () => [] as number[]);
    const edgeCounts = new Map<number, number>();
    const key = (a:number,b:number) => Math.min(a,b)*count+Math.max(a,b);
    const quality: number[] = [];
    for (let i = 0; i < indices.length; i += 3) {
      const [a,b,c] = [indices[i],indices[i+1],indices[i+2]];
      quality.push(shapeCost(triangleQuality(vertices[a].p,vertices[b].p,vertices[c].p),limit));
      for (const [j,k] of [[a,b],[b,c],[c,a]]) {
        incident[j].push(i);
        rings[j].add(k);
        rings[k].add(j);
        edgeCounts.set(key(j,k),(edgeCounts.get(key(j,k)) ?? 0)+1);
      }
    }
    const locked = Uint8Array.from(vertices, v=>Number(Boolean(v.part&attachmentSupport)));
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
        const degrees=edgeCounts.get(key(a,b));
        const short=Math.hypot(...sub(vertices[a].p,vertices[b].p))<.00008;
        const midline=vertices[a].p[0]===0&&vertices[b].p[0]===0;
        const planeEdge=midline&&!vertices[a].lipSide&&!vertices[b].lipSide;
        if (vertices[a].part&attachmentSupport || locked[a]&&!planeEdge ||
          (degrees!==2&&!(degrees===1&&(short||planeEdge))) ||
          [...rings[a]].filter(v=>rings[b].has(v)).length !== degrees) continue;
        let worst = 0, priorWorst=0,before = 0, after = 0, valid = true;
        for (const face of incident[a]) {
          const [x,y,z] = [indices[face],indices[face+1],indices[face+2]];
          before += Number(quality[face/3]>limit);
          priorWorst=Math.max(priorWorst,quality[face/3]);
          if (x === b || y === b || z === b) continue;
          const prior = triangleQuality(vertices[x].p,vertices[y].p,vertices[z].p);
          const next = triangleQuality(...[x,y,z].map(v=>vertices[v===a ? b : v].p) as [Vec3,Vec3,Vec3]);
          if (dot(prior.normal,next.normal) <= .24 * dot(prior.normal,prior.normal)) { valid = false; break; }
          const score=shapeCost(next,limit);
          worst = Math.max(worst,score);
          after += Number(score>limit);
        }
        const score = worst + 25 * after;
        if (valid && (after<before||after===before&&worst<.80*priorWorst) && worst<=Math.max(12,priorWorst) && score<best) {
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

/** Improve angles on the final half shell without moving attachments or either lip rim. */
function relaxSlivers(part: Part,field: ChimpField,limit: number): Part {
  const vertices=part.vertices.slice(), index=part.indices;
  const neighbors=vertices.map(()=>new Set<number>()), incident=vertices.map(()=>[] as number[]);
  for (let i=0;i<index.length;i+=3) {
    const tri=index.slice(i,i+3);
    for (const a of tri) {
      incident[a].push(i);
      for (const b of tri) if (a!==b) neighbors[a].add(b);
    }
  }
  const movable=vertices.map(v=>v.p[0]>.00008&&!(v.part&attachmentMask)&&!v.lipSide);
  const cost=(scores:ReturnType<typeof triangleQuality>[])=>scores.reduce((acc,q)=>{
    const violation=Math.max(0,shapeCost(q,limit)/limit-1);
    return acc+violation*violation;
  },0);
  for (let pass=0;pass<12;pass++) {
    let changes=0;
    for (let v=0;v<vertices.length;v++) {
      if (!movable[v]||neighbors[v].size<3) continue;
      const triangles=incident[v].map(i=>index.slice(i,i+3).map(j=>vertices[j].p) as [Vec3,Vec3,Vec3]);
      const quality=triangles.map(tri=>triangleQuality(...tri));
      let best=cost(quality);
      if (best===0) continue;
      const p=vertices[v].p;
      const centre=mul([...neighbors[v]].map(i=>vertices[i].p).reduce(add),1/neighbors[v].size);
      let chosen=p;
      for (const weight of [.25,.55,.85]) {
        const trial=projectSurface(field,add(p,mul(sub(centre,p),weight)),.002);
        if (trial[0]<=.00004||[...neighbors[v]].some(j=>(vertices[j].part&attachmentMask)&&
          Math.hypot(...sub(trial,vertices[j].p))>stitchSpacing)) continue;
        const next=triangles.map(tri=>triangleQuality(...tri.map(q=>q===p ? trial : q) as [Vec3,Vec3,Vec3]));
        if (next.some((q,i)=>{
          const normal=quality[i].normal, floor=dot(normal,normal);
          if(floor<4e-20) return dot(q.normal,vertices[v].n)<=0;
          return dot(q.normal,normal)<.16*floor;
        })) continue;
        const score=cost(next);
        if (score<best*.98) {best=score;chosen=trial;}
      }
      if (chosen!==p) {vertices[v]={...vertices[v],p:chosen};changes++;}
    }
    if (!changes) break;
  }
  return {...part,vertices};
}

/** Split the long edge of a sliver on both of its incident triangles. */
function resampleSlivers(part:Part,field:ChimpField,limit:number,refineCollar=false): Part {
  const vertices=part.vertices.slice();
  let indices=part.indices.slice();
  for (let pass=0;pass<6;pass++) {
    const faces=new Map<string,number[]>(), quality:number[]=[], spans:number[]=[];
    const attached=(a:number,b:number)=>((vertices[a].part|vertices[b].part)&attachmentMask)
      ?Math.hypot(...sub(vertices[a].p,vertices[b].p)):0;
    const key=(a:number,b:number)=>Math.min(a,b)+'/'+Math.max(a,b);
    for (let i=0;i<indices.length;i+=3) {
      const tri=indices.slice(i,i+3);
      const span=Math.max(...tri.map((a,k)=>attached(a,tri[(k+1)%3])));
      spans.push(refineCollar?span:0);
      quality.push(Math.max(shapeCost(triangleQuality(...tri.map(v=>vertices[v].p) as [Vec3,Vec3,Vec3]),limit),
        refineCollar&&span>attachmentSpacing?limit*(1+span/attachmentSpacing):0));
      for (let side=0;side<3;side++) {
        const id=key(tri[side],tri[(side+1)%3]), adjacent=faces.get(id)??[];
        adjacent.push(i);
        faces.set(id,adjacent);
      }
    }
    const bad=quality.map((value,i)=>({value,i:i*3})).filter(face=>face.value>limit).sort((a,b)=>b.value-a.value||a.i-b.i);
    const splits=new Map<number,{a:number;b:number;point:number}>();
    for (const {i,value} of bad) {
      if (splits.has(i)) continue;
      const tri=indices.slice(i,i+3);
      let best:{p:Vec3;a:number;b:number;adjacent:number[];t:number;score:number}|undefined;
      for (const [side,a] of tri.entries()) {
        const b=tri[(side+1)%3], c=tri[(side+2)%3], v=vertices[a],w=vertices[b];
        const adjacent=faces.get(key(a,b))!;
        if (adjacent.length!==2||adjacent.some(j=>splits.has(j))) continue;
        if (refineCollar ? Boolean(v.lipSide&&w.lipSide) : Boolean((v.part|w.part)&attachmentMask||v.lipSide||w.lipSide)) continue;
        if(refineCollar&&!adjacent.some(j=>indices.slice(j,j+3).some(id=>vertices[id].part&attachmentSupport)))continue;
        if (spans[i/3]>attachmentSpacing&&attached(a,b)<=attachmentSpacing) continue;
        const delta=sub(w.p,v.p),length2=dot(delta,delta);
        if (length2<.0008**2) continue;
        const along=clamp(dot(sub(vertices[c].p,v.p),delta)/length2,.25,.75);
        for (const t of [.5,along]) {
          const p=projectSurface(field,add(v.p,mul(delta,t)),.0015);
          if (p[0]<=0) continue;
          let allowed=true,score=0;
          for (const j of adjacent) {
            const source=indices.slice(j,j+3);
            const edge=source.findIndex((f,k)=>key(f,source[(k+1)%3])===key(a,b));
            const [x,y,z]=[0,1,2].map(k=>vertices[source[(edge+k)%3]].p);
            const old=triangleQuality(x,y,z), one=triangleQuality(x,p,z), two=triangleQuality(p,y,z);
            if (dot(old.normal,one.normal)<=0||dot(old.normal,two.normal)<=0) {allowed=false;break;}
            const next=Math.max(shapeCost(one,limit),shapeCost(two,limit));
            if (next>Math.max(limit,shapeCost(old,limit))*.98) {allowed=false;break;}
            score=Math.max(score,next);
          }
          if (allowed&&score<value*.92&&(!best||score<best.score)) best={p,a,b,adjacent,t,score};
        }
      }
      if (!best) continue;
      const {p,a,b,adjacent,t}=best,v=vertices[a],w=vertices[b];
      const weight=new Map<number,number>();
      for (const [vertex,factor] of [[v,1-t],[w,t]] as const) for (let k=0;k<4;k++) {
        weight.set(vertex.joints[k],(weight.get(vertex.joints[k])??0)+vertex.weights[k]*factor);
      }
      const point=vertices.length;
      const n=unit(add(mul(v.n,1-t),mul(w.n,t)));
      vertices.push({...v,p,n,lipSide:undefined,part:(v.part&~attachmentMask)|((refineCollar&&((v.part|w.part)&attachmentMask))?transitionFlag:0),
        uv:faceUv(p),fur:(1-t)*v.fur+t*w.fur,ao:(1-t)*v.ao+t*w.ao,
        ...normalizedWeights([...weight])});
      for (const j of adjacent) splits.set(j,{a,b,point});
    }
    if (!splits.size) break;
    const rebuilt:number[]=[];
    for (let i=0;i<indices.length;i+=3) {
      const tri=indices.slice(i,i+3), split=splits.get(i);
      if (!split) {rebuilt.push(...tri);continue;}
      const k=tri.findIndex((a,j)=>key(a,tri[(j+1)%3])===key(split.a,split.b));
      const a=tri[k],b=tri[(k+1)%3],c=tri[(k+2)%3];
      rebuilt.push(a,split.point,c,split.point,b,c);
    }
    indices=rebuilt;
  }
  return {...part,vertices,indices};
}

/** Replace skinny attachment ears without relocating either side of the ring. */
function fillSeamEars(part:Part,limit:number,field:ChimpField): Part {
  const vertices=part.vertices.slice(), indices=part.indices.slice();
  const key=(a:number,b:number)=>Math.min(a,b)+'/'+Math.max(a,b);
  const adjacent=new Map<string,number[]>();
  for (let i=0;i<indices.length;i+=3) for (let k=0;k<3;k++) {
    const id=key(indices[i+k],indices[i+(k+1)%3]), list=adjacent.get(id)??[];
    list.push(i);
    adjacent.set(id,list);
  }
  const used=new Set<number>();
  const extra:number[]=[];
  for (let i=0;i<indices.length;i+=3) {
    const tri=indices.slice(i,i+3);
    if (used.has(i)||!tri.every(v=>vertices[v].part&attachmentMask)) continue;
    const before=triangleQuality(...tri.map(v=>vertices[v].p) as [Vec3,Vec3,Vec3]);
    if (shapeCost(before,limit)<=limit) continue;
    for (let k=0;k<3;k++) {
      const a=tri[k], b=tri[(k+1)%3], c=tri[(k+2)%3];
      const link=adjacent.get(key(a,b))!;
      if (link.length!==2) continue;
      const j=link[0]===i?link[1]:link[0];
      if (used.has(j)) continue;
      const other=indices.slice(j,j+3), d=other.find(v=>v!==a&&v!==b)!;
      const pa=vertices[a].p,pb=vertices[b].p,pc=vertices[c].p,pd=vertices[d].p;
      const reference=add(before.normal,triangleQuality(pb,pa,pd).normal);
      let point:Vec3|undefined,best=limit;
      for (const t of [.16,.28,.42,.50,.60,.75,.86]) for (const u of [0,.18,.32,.52]) {
        const first=add(mul(pc,1-t),mul(pd,t)), opposite=mul(add(pa,pb),.5);
        const q=projectSurface(field,add(mul(first,1-u),mul(opposite,u)),.00055);
        const fan:[Vec3,Vec3,Vec3][]=[[pa,q,pc],[pc,q,pb],[pb,q,pd],[pd,q,pa]];
        if ([pa,pb,pc,pd].some((p,k)=>(vertices[[a,b,c,d][k]].part&attachmentMask)&&
          Math.hypot(...sub(p,q))>stitchSpacing)) continue;
        const score=Math.max(...fan.map(points=>{
          const quality=triangleQuality(...points);
          return dot(reference,quality.normal)>0?shapeCost(quality,limit):Infinity;
        }));
        if (score<best) {point=q;best=score;}
      }
      if (!point) continue;
      const n=vertices.length;
      vertices.push({...vertices[d],p:point,uv:faceUv(point),part:vertices[d].part&~attachmentMask});
      indices.splice(i,3,a,n,c);
      indices.splice(j,3,c,n,b);
      extra.push(b,n,d,d,n,a);
      used.add(i);used.add(j);
      break;
    }
  }
  return {...part,vertices,indices:[...indices,...extra]};
}

function simplify(part: Part, cap: number): Part {
  if (part.indices.length <= cap * 3) return compact(part);
  const positions = Float32Array.from(part.vertices.flatMap(vertex => vertex.p));
  const attributes = Float32Array.from(part.vertices.flatMap(vertex => vertex.n));
  const locked = Uint8Array.from(part.vertices, v => Number(Boolean(v.part & attachmentSupport)));
  const [indices] = MeshoptSimplifier.simplifyWithAttributes(
    Uint32Array.from(part.indices),positions,3,attributes,3,[.08,.08,.08],
    locked,cap*3,.008,['LockBorder','RegularizeLight'],
  ) as [Uint32Array, number];
  return compact({ ...part, indices: [...indices] });
}

/** Collapse a surface edge and every matching copy of it in the UV charts. */
function simplifyCharted(part:Part,cap:number,reference:Part,retarget:boolean): Part {
  const {vertices}=part;
  let indices=part.indices;
  const uv=vertices.map(v=>v.uv.map(x=>Math.round(x*65535)));
  const referenceTangents=new Map<UV,Vec3>();
  for (const v of reference.vertices) if (v.tangent&&!referenceTangents.has(v.uv)) {
    referenceTangents.set(v.uv,[v.tangent[0],v.tangent[1],v.tangent[2]]);
  }
  const tangents=vertices.map(v=>referenceTangents.get(v.uv)!);
  const det=(a:number,b:number,c:number)=>(uv[b][0]-uv[a][0])*(uv[c][1]-uv[a][1])-(uv[b][1]-uv[a][1])*(uv[c][0]-uv[a][0]);
  const tangentAgreement=([a,b,c]:[number,number,number])=>{
    const [p,q,r]=[a,b,c].map(i=>vertices[i].p);
    const fromTriangle=unit(mul(sub(mul(sub(q,p),uv[c][1]-uv[a][1]),mul(sub(r,p),uv[b][1]-uv[a][1])),Math.sign(det(a,b,c))));
    const fromLOD3=unit(add(add(tangents[a],tangents[b]),tangents[c]));
    return dot(fromTriangle,fromLOD3);
  };
  const tangentThreshold=Math.cos(11*Math.PI/180);
  const positions=new Map<string,number>();
  const weld=vertices.map(v=>{
    const key=[...v.p.map(x=>Math.round(x*1e8)),v.lipSide??0].join('/');
    if (!positions.has(key)) positions.set(key,positions.size);
    return positions.get(key)!;
  });
  const groups=positions.size,key=(a:number,b:number)=>Math.min(a,b)*groups+Math.max(a,b);
  const joined=part.name==='shell';
  const locked=new Uint8Array(groups), attachment=new Uint8Array(groups);
  for (const [i,v] of vertices.entries()) {
    attachment[weld[i]]|=Number(Boolean(v.part&attachmentMask));
    if (v.part&(joined?seamFlag:attachmentMask)||v.lipSide) locked[weld[i]]=1;
  }
  type UvTriangle=[number,number,number];
  const isFace=(tri:UvTriangle)=>part.name==='face'||joined&&tri.every(i=>uv[i][0]<32768&&uv[i][1]<32768);
  const limitFor=(tri:UvTriangle)=>isFace(tri)?7.75:11.75;
  const uvOverlap=(a:UvTriangle,b:UvTriangle)=>{
    for (const tri of [a,b]) for (let i=0;i<3;i++) {
      const [x,y]=uv[tri[i]],[u,v]=uv[tri[(i+1)%3]], ax=v-y,ay=x-u;
      const L=a.map(i=>ax*uv[i][0]+ay*uv[i][1]),R=b.map(i=>ax*uv[i][0]+ay*uv[i][1]);
      if (Math.min(...L)>=Math.max(...R)||Math.min(...R)>=Math.max(...L)) return false;
    }
    return true;
  };
  const cells=(tri:UvTriangle)=>{
    const grid=tri.map(i=>[uv[i][0]>>10,uv[i][1]>>10]);
    const x=grid.map(p=>p[0]),y=grid.map(p=>p[1]), result:number[]=[];
    for(let i=Math.min(...x);i<=Math.max(...x);i++) for(let j=Math.min(...y);j<=Math.max(...y);j++) result.push(j*64+i);
    return result;
  };
  const highCharts=new Map<number,UvTriangle[]>();
  for (let i=0;i<indices.length;i+=3) {
    const triangle=indices.slice(i,i+3) as UvTriangle;
    for (const cell of cells(triangle)) {
      const entries=highCharts.get(cell)??[];
      entries.push(triangle);
      highCharts.set(cell,entries);
    }
  }
  const fineTangent=([a,b,c]:UvTriangle) => {
    const x=(uv[a][0]+uv[b][0]+uv[c][0])/3, y=(uv[a][1]+uv[b][1]+uv[c][1])/3;
    for (const [r,s,t] of highCharts.get((y>>10)*64+(x>>10))??[]) {
      const [ox,oy]=uv[r], sx=uv[s][0]-ox, sy=uv[s][1]-oy, tx=uv[t][0]-ox, ty=uv[t][1]-oy;
      const d=sx*ty-sy*tx, u=((x-ox)*ty-(y-oy)*tx)/d, v=(sx*(y-oy)-sy*(x-ox))/d;
      if (u>=-1e-8&&v>=-1e-8&&u+v<=1+1e-8) {
        return unit(add(add(mul(tangents[r],1-u-v),mul(tangents[s],u)),mul(tangents[t],v)));
      }
    }
  };
  const frameLoss=(tri:UvTriangle,point=(v:number)=>vertices[v].p):[number,number] => {
    const fine=fineTangent(tri);
    if (!fine) return [.18,.18];
    const [a,b,c]=tri;
    const tangent=unit(add(add(tangents[a],tangents[b]),tangents[c]));
    const [pa,pb,pc]=tri.map(point);
    const triangleTangent=mul(sub(mul(sub(pb,pa),uv[c][1]-uv[a][1]),mul(sub(pc,pa),uv[b][1]-uv[a][1])),Math.sign(det(a,b,c)));
    const normal=unit(add(add(vertices[a].n,vertices[b].n),vertices[c].n));
    const derivative=unit(sub(triangleTangent,mul(normal,dot(normal,triangleTangent))));
    return [Math.max(0,1-dot(fine,tangent)),Math.max(0,1-dot(fine,derivative))];
  };
  const maxFrameLoss=1-Math.cos(11.5*Math.PI/180);
  for (let pass=0;pass<42&&indices.length>cap*3;pass++) {
    const edges=new Map<number,[number,number][]>(), incident=Array.from({length:groups},()=>[] as number[]);
    const adjacent=incident.map(()=>new Set<number>()), areas:number[]=[], normals:Vec3[]=[], agreements:number[]=[], losses:[number,number][]=[];
    const grid=new Map<number,{id:number;tri:UvTriangle}[]>();
    const register=(tri:UvTriangle,id:number)=>{
      for (const cell of cells(tri)) {
        const records=grid.get(cell)??[];
        records.push({id,tri});grid.set(cell,records);
      }
    };
    const overlaps=(tri:UvTriangle,removed:Set<number>,inactive:Set<number>)=>
      cells(tri).some(cell=>grid.get(cell)?.some(old=>!removed.has(old.id)&&!inactive.has(old.id)&&uvOverlap(tri,old.tri)));
    const inactive=new Set<number>();
    for (let i=0;i<indices.length;i+=3) {
      const tri=indices.slice(i,i+3) as [number,number,number];
      areas[i/3]=det(...tri);
      normals[i/3]=triangleQuality(...tri.map(j=>vertices[j].p) as [Vec3,Vec3,Vec3]).normal;
      agreements[i/3]=tangentAgreement(tri);
      losses[i/3]=frameLoss(tri);
      register(tri,i);
      for (let k=0;k<3;k++) {
        const source=tri[k],target=tri[(k+1)%3],a=weld[source],b=weld[target], id=key(a,b);
        incident[a].push(i);
        adjacent[a].add(b); adjacent[b].add(a);
        const copies=edges.get(id)??[];
        copies.push(a<b?[source,target]:[target,source]);
        edges.set(id,copies);
      }
    }
    const chartBoundary=new Uint8Array(groups);
    for (const [edge,pairs] of edges) {
      if (pairs.length===2&&pairs[0][0]===pairs[1][0]&&pairs[0][1]===pairs[1][1]) continue;
      chartBoundary[Math.floor(edge/groups)]=chartBoundary[edge%groups]=1;
    }
    const options:{a:number;b:number;score:number;stored:number;derived:number;copies:Map<number,number>;faces:UvTriangle[]}[]=[];
    for (const [edge,pairs] of edges) {
      if (pairs.length!==2) continue;
      const x=Math.floor(edge/groups),y=edge%groups;
      if (locked[x]&&locked[y]||[...adjacent[x]].filter(i=>adjacent[y].has(i)).length!==2) continue;
      const distance=Math.hypot(...sub(vertices[pairs[0][0]].p,vertices[pairs[0][1]].p));
      if (distance>(joined?.075:.049)) continue;
      for (const side of [0,1]) {
        const a=side===0?x:y, b=side===0?y:x;
        if (locked[a]||attachment[a]&&!attachment[b]) continue;
        const copies=new Map(pairs.map(pair=>[pair[side],pair[1-side]]));
        if (pairs.some(pair=>copies.get(pair[side])!==pair[1-side])) continue;
        let allowed=true,cost=0,tangentGain=0,frameCost=0,stored=0,derived=0;
        const faces:UvTriangle[]=[], removed=new Set(incident[a]);
        for (const i of incident[a]) {
          const tri=indices.slice(i,i+3) as UvTriangle;
          const before=agreements[i/3];
          tangentGain+=Number(before<tangentThreshold);
          stored-=Number(losses[i/3][0]>maxFrameLoss);
          derived-=Number(losses[i/3][1]>maxFrameLoss);
          if (tri.some(v=>weld[v]===b)) continue;
          if (tri.some(v=>weld[v]===a&&!copies.has(v))) {allowed=false;break;}
          const next=tri.map(v=>copies.get(v)??v) as [number,number,number];
          const change=det(...next)/areas[i/3];
          const q=triangleQuality(...next.map(j=>vertices[j].p) as [Vec3,Vec3,Vec3]);
          const prior=normals[i/3];
          if (!(change>.10)||dot(q.normal,prior)<.55*Math.hypot(...q.normal)*Math.hypot(...prior)) {allowed=false;break;}
          const agreement=tangentAgreement(next);
          tangentGain-=Number(agreement<tangentThreshold);
          const [encoded,angular]=frameLoss(next);
          stored+=Number(encoded>maxFrameLoss);
          derived+=Number(angular>maxFrameLoss);
          frameCost=Math.max(frameCost,2*encoded+angular);
          const limit=limitFor(next);
          const local=shapeCost(q,limit);
          if (local>limit) {
            const before=triangleQuality(...tri.map(j=>vertices[j].p) as [Vec3,Vec3,Vec3]);
            if (local>=shapeCost(before,limit)*.95) {allowed=false;break;}
          }
          // The signed-area check preserves an interior chart's coverage.
          // Moving a boundary changes its footprint and needs the atlas test.
          if (chartBoundary[a]) {
            if (overlaps(next,removed,inactive)||faces.some(tri=>uvOverlap(next,tri))) {allowed=false;break;}
            faces.push(next);
          }
          cost=Math.max(cost,local);
        }
        if (allowed) options.push({a,b,score:distance*(1+.055*cost+160*frameCost+Math.max(0,stored)*2)/(1+2*tangentGain),stored,derived,copies,faces});
      }
    }
    options.sort((a,b)=>a.score-b.score||a.a-b.a||a.b-b.b);
    const replaced=new Map<number,number>(), busy=new Set<number>();
    const target=Math.max(1,Math.floor((indices.length/3-cap)/2));
    let collapsed=0;
    let badStored=losses.filter(([loss])=>loss>maxFrameLoss).length;
    let badDerived=losses.filter(([,loss])=>loss>maxFrameLoss).length;
    let synthetic=-1;
    for (const {a,b,stored,derived,copies,faces} of options) {
      if (busy.has(a)||busy.has(b)) continue;
      const remaining=indices.length/3-2*(collapsed+1);
      if (stored>0&&badStored+stored>Math.floor(.039*remaining)) continue;
      if (derived>0&&badDerived+derived>Math.floor((retarget?.036:.098)*remaining)) continue;
      const removed=new Set(incident[a]);
      if (faces.some(tri=>overlaps(tri,removed,inactive))) continue;
      for (const [from,to] of copies) replaced.set(from,to);
      if (chartBoundary[a]) {
        for (const id of removed) inactive.add(id);
        for (const tri of faces) register(tri,synthetic--);
      }
      busy.add(a);busy.add(b);
      for (const v of adjacent[a]) busy.add(v);
      for (const v of adjacent[b]) busy.add(v);
      badStored+=stored;
      badDerived+=derived;
      if (++collapsed>=target) break;
    }
    if (!collapsed) break;
    const next:number[]=[];
    for (let i=0;i<indices.length;i+=3) {
      const [a,b,c]=indices.slice(i,i+3).map(v=>replaced.get(v)??v);
      if (weld[a]!==weld[b]&&weld[b]!==weld[c]&&weld[c]!==weld[a]) next.push(a,b,c);
    }
    indices=next;
  }
  // Retriangulate inside an atlas chart without moving the shared chart vertices.
  for (let pass=0;pass<8;pass++) {
    const edges=new Map<number,number[]>(), faces=indices.length/3;
    for (let i=0;i<indices.length;i++) {
      const first=i-i%3, a=indices[i], b=indices[first+(i+1)%3];
      const edge=key(weld[a],weld[b]), uses=edges.get(edge)??[];
      uses.push(i);
      edges.set(edge,uses);
    }
    const used=new Uint8Array(faces);
    let changed=0;
    for (const incident of edges.values()) {
      if (incident.length!==2) continue;
      const [i,j]=incident,A=i-i%3,B=j-j%3;
      if (used[A/3]||used[B/3]) continue;
      const a=indices[i], b=indices[A+(i+1)%3], c=indices[A+(i+2)%3], d=indices[B+(j+2)%3];
      if (a!==indices[B+(j+1)%3]||b!==indices[j]||edges.has(key(weld[c],weld[d]))) continue;
      if ([a,b,c,d].some(v=>locked[weld[v]])) continue;
      const old:[[number,number,number],[number,number,number]]=[[a,b,c],[b,a,d]];
      const next:typeof old=[[c,d,b],[d,c,a]];
      if (next.some((t,k)=>det(...t)*det(...old[k])<=0)) continue;
      const original=old.map(t=>triangleQuality(...t.map(v=>vertices[v].p) as [Vec3,Vec3,Vec3]));
      const replaced=next.map(t=>triangleQuality(...t.map(v=>vertices[v].p) as [Vec3,Vec3,Vec3]));
      const limit=limitFor(next[0]);
      const normal=add(original[0].normal,original[1].normal);
      if (replaced.some(q=>shapeCost(q,limit)>limit||dot(q.normal,normal)<.75*Math.hypot(...q.normal)*Math.hypot(...normal))) continue;
      const cost=(pair:typeof old)=>pair.reduce((sum,t)=>{
        const [encoded,derived]=frameLoss(t);
        return sum+3*Number(encoded>maxFrameLoss)+Number(derived>maxFrameLoss)+encoded+derived;
      },0);
      if (cost(next)>=cost(old)-.00001) continue;
      for (let k=0;k<3;k++) {indices[A+k]=next[0][k];indices[B+k]=next[1][k];}
      used[A/3]=used[B/3]=1;
      changed++;
    }
    if (!changed) break;
  }
  if (retarget) {
    // Correct the UV differential in welded position space. Auxiliary stitches
    // can slide on the collar while primary anchors and chart UVs stay fixed.
    const source=Array.from({length:groups},():Vertex|undefined=>undefined);
    const incident=source.map(()=>[] as number[]);
    const fitTriangles:{sites:UvTriangle;axis:Vec3;along:Vec3;coefficients:number[];normal:Vec3;limit:number}[]=[];
    for (let i=0;i<indices.length;i+=3) {
      const ids=indices.slice(i,i+3) as UvTriangle;
      const sites=ids.map(v=>weld[v]) as UvTriangle;
      for(const [k,site] of sites.entries()) {
        source[site]??=vertices[ids[k]];
        incident[site].push(fitTriangles.length);
      }
      const normal=triangleQuality(...ids.map(v=>vertices[v].p) as [Vec3,Vec3,Vec3]).normal;
      const fine=fineTangent(ids);
      const n=unit(ids.map(v=>vertices[v].n).reduce(add));
      const axis=fine?unit(cross(n,fine)):[0,0,0] as Vec3;
      const [a,b,c]=ids.map(v=>uv[v][1]);
      const weights=[b-c,c-a,a-b], d=Math.hypot(...weights);
      const coefficients=d>0?weights.map(x=>x/d):[0,0,0];
      fitTriangles.push({sites,axis,along:unit(cross(axis,n)),coefficients,normal,limit:limitFor(ids)});
    }
    const points=source.map(v=>v?.p);
    const constrained=(site:number,q:Vec3)=>{
      return incident[site].every(id=>{
        const {sites,normal,limit}=fitTriangles[id];
        const p=sites.map(v=>v===site?q:points[v]!) as [Vec3,Vec3,Vec3];
        const quality=triangleQuality(...p), cost=shapeCost(quality,limit);
        if(dot(quality.normal,normal)<=.5*dot(normal,normal))return false;
        if(cost<=limit)return true;
        const original=sites.map(v=>points[v]!) as [Vec3,Vec3,Vec3];
        return cost<shapeCost(triangleQuality(...original),limit)*.997;
      });
    };
    for(let pass=0;pass<80;pass++) for(const {sites,axis,along,coefficients} of fitTriangles) {
      const dirs=sites.map((site,k)=>{
        if(locked[site])return [0,0,0] as Vec3;
        const n=source[site]!.n;
        return mul(sub(axis,mul(n,dot(axis,n))),coefficients[k]);
      });
      const rate=dirs.reduce((sum,dir)=>sum+dot(dir,dir),0);
      if(rate<1e-8)continue;
      const lateral=sites.reduce((sum,site,k)=>sum+coefficients[k]*dot(axis,points[site]!),0);
      const forward=sites.reduce((sum,site,k)=>sum+coefficients[k]*dot(along,points[site]!),0);
      const residual=Math.sign(lateral)*Math.max(0,Math.abs(lateral)-.105*Math.abs(forward));
      if(Math.abs(residual)<.000005) continue;
      for(const [k,site] of sites.entries()) {
        if(locked[site])continue;
        const origin=source[site]!.p;
        const delta=sub(add(points[site]!,mul(dirs[k],-.46*residual/rate)),origin);
        const length=Math.hypot(...delta), cap=attachment[site]?.0014:(source[site]!.part&255)===2?.0016:.0032;
        const q=add(origin,length>cap?mul(delta,cap/length):delta);
        if(constrained(site,q)) points[site]=q;
      }
    }
    // Put back a retained atlas sample where an interpolated coarse
    // differential cannot follow the fine surface. UVs and chart coverage
    // stay unchanged because the sample lies strictly inside the triangle.
    const at=(v:number)=>points[weld[v]]??vertices[v].p;
    const bins=new Map<number,number[]>();
    const used=new Set(indices), usedSites=new Set(indices.map(v=>weld[v]));
    for (const [i,[x,y]] of uv.entries()) {
      if (usedSites.has(weld[i])||locked[weld[i]]||attachment[weld[i]]) continue;
      const k=(y>>10)*64+(x>>10), list=bins.get(k)??[];
      list.push(i);
      bins.set(k,list);
    }
    const gaps=Array.from({length:indices.length/3},(_,i)=>{
      const tri=indices.slice(i*3,i*3+3) as UvTriangle;
      return {i,tri,error:Math.max(...frameLoss(tri,at))};
    });
    const replacements=new Map<number,UvTriangle[]>();
    for (const {i,tri,error} of gaps.sort((a,b)=>b.error-a.error||a.i-b.i)) {
      if(error<=maxFrameLoss||replacements.size>=(cap<1600?150:105))break;
      const [a,b,c]=tri, determinant=det(a,b,c), quality=triangleQuality(...tri.map(at) as [Vec3,Vec3,Vec3]);
      const limit=limitFor(tri);
      let best:UvTriangle[]|undefined,score=Infinity;
      for(const cell of cells(tri)) for(const v of bins.get(cell)??[]) {
        if(used.has(v)||usedSites.has(weld[v]))continue;
        const next:UvTriangle[]=[[a,b,v],[b,c,v],[c,a,v]];
        const coverage=next.map(triangle=>det(...triangle)/determinant);
        if(coverage.some(x=>x<.10))continue;
        const projected=tri.reduce((p,k,j)=>add(p,mul(at(k),coverage[(j+1)%3])),[0,0,0] as Vec3);
        if(Math.hypot(...sub(at(v),projected))>.003)continue;
        if(next.some(t=>{
          const q=triangleQuality(...t.map(at) as [Vec3,Vec3,Vec3]);
          return shapeCost(q,limit)>limit||dot(q.normal,quality.normal)<=0;
        }))continue;
        const loss=next.map(t=>Math.max(...frameLoss(t,at)));
        if(loss.some(value=>value>maxFrameLoss))continue;
        const value=Math.max(...loss);
        if(value<score){score=value;best=next;}
      }
      if(!best)continue;
      const v=best[0][2];
      used.add(v);
      usedSites.add(weld[v]);
      replacements.set(i,best);
    }
    const refined=gaps.sort((a,b)=>a.i-b.i).flatMap(({i,tri})=>(replacements.get(i)??[tri]).flat());
    return compact({...part,indices:refined,vertices:vertices.map((v,i)=>points[weld[i]]?{...v,p:points[weld[i]]!}:v)});
  }
  return compact({...part,indices});
}

export function coarseShell(parts: Part[],family: Family,reference:Part[]): Part[] {
  const cap=Math.floor(family.lod0Triangles*(family.id===3?.70:.88)),faceCap=Math.ceil(cap*.28);
  const transfer=(simplified:Part,fine:Part)=>{
    // Endpoint chart coordinates survive reduction, so the normal and
    // Mikk frame can be recovered on the correct side of each UV seam.
    const frames=new Map<UV,Vertex>();
    for(const vertex of fine.vertices) if(!frames.has(vertex.uv)) frames.set(vertex.uv,vertex);
    return {...simplified,vertices:simplified.vertices.map(vertex=>{
      const source=frames.get(vertex.uv);
      invariant(source?.tangent,'LOD0 endpoint lost its LOD3 surface frame');
      const n=unit(source.n);
      const [x,y,z,w]=source.tangent, t:Vec3=[x,y,z];
      return {...vertex,n,tangent:[...unit(sub(t,mul(n,dot(n,t)))),w] as Vertex['tangent']};
    })};
  };
  if(family.id>=2){
    // At small sizes, suppress auxiliary stitches on both sides together.
    // The original attachment anchors and the UV islands remain locked.
    const shell={...combine(parts),name:'shell'}, fine={...combine(reference.slice(0,2)),name:'shell'};
    const reduced=transfer(simplifyCharted(shell,cap,fine,true),fine);
    const runs:number[][]=[[],[]];
    for(let i=0;i<reduced.indices.length;i+=3){
      const tri=reduced.indices.slice(i,i+3);
      const face=tri.every(v=>reduced.vertices[v].uv[0]<.5&&reduced.vertices[v].uv[1]<.5);
      runs[Number(face)].push(...tri);
    }
    return runs.map((indices,i)=>compact({...reduced,name:i===0?'body':'face',indices}));
  }
  return parts.map((part,i)=>transfer(simplifyCharted(part,i===0?cap-faceCap:faceCap,reference[i],false),reference[i]));
}

/**
 * At a closed saddle, separate the paired sheets along their shared edge.
 * Each pair gets its own midpoint, so its two original triangles remain joined.
 */
function splitSaddles(part: Part): Part {
  const next = (i: number) => i % 3 === 2 ? i - 2 : i + 1;
  const third = (i: number) => next(next(i));
  const edges = new Map<number, number[]>();
  const count = part.vertices.length;
  const vertices = part.vertices.slice();
  const index = part.indices;
  const vertex = (corner: number) => part.vertices[index[corner]];
  const shared = new Map<string,number>();
  const weld = vertices.map(({p}) => {
    const key = p.map(value=>Math.round(value*100_000)).join(',');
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
      const stitched: Vertex = { ...a, p, n: unit(add(a.n, b.n)), uv: faceUv(p),
        ...normalizedWeights(influences), ao: (a.ao + b.ao) * .5 };
      vertices.push(stitched);
      insert.set(first, midpoint);
      insert.set(match,midpoint);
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
function openLipRim(part: Part,field: ChimpField): Part {
  const vertices = part.vertices.slice();
  let indices: number[] = [];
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
    p[1] = lipY;
    if (split) {
      // Intersect the same SDF groove along Z, keeping the two skinning sheets
      // coincident at rest and locking the reflection plane exactly.
      const root = trace(field,[p[0],lipY,.4],[0,0,-1]);
      p[2] = root[2];
    }
    const index = vertices.length;
    vertices.push({ p, n: unit(add(mul(q.n, 1 - t), mul(r.n, t))), uv: [q.uv[0] + (r.uv[0]-q.uv[0])*t, q.uv[1] + (r.uv[1]-q.uv[1])*t],
      part: 2 | (p[0] > 0 ? leftFlag : 0), fur: 0, ao: q.ao * (1 - t) + r.ao * t,
      ...(split ? { lipSide: side } : {}), ...faceWeights(p,split ? side : 0) });
    splits.set(key, index);
    return index;
  };
  const eligible = (tri: number[]) => tri.every(id => !(vertices[id].part & attachmentMask)) &&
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
  const lower=new Map(vertices.flatMap((v,i)=>v.lipSide===-1?[[v.p.join('/'),i] as const]:[]));
  for (let pass=0;pass<24;pass++) {
    let chosen: Map<number,number>|undefined;
    for (let i=0;i<indices.length&&!chosen;i+=3) for (let k=0;k<3;k++) {
      const a=indices[i+k],b=indices[i+(k+1)%3],v=vertices[a],w=vertices[b];
      if (v.lipSide!==1||w.lipSide!==1||v.p[0]===0||Math.hypot(...sub(v.p,w.p))>.00134) continue;
      const x=lower.get(v.p.join('/')),y=lower.get(w.p.join('/'));
      if (x===undefined||y===undefined) continue;
      const replacements=new Map([[a,b],[x,y]]);
      let valid=true;
      for (let j=0;j<indices.length&&valid;j+=3) {
        const old=indices.slice(j,j+3) as [number,number,number];
        if (!old.some(p=>replacements.has(p))) continue;
        const next=old.map(q=>replacements.get(q)??q);
        if (new Set(next).size!==3) continue;
        const before=triangleQuality(...old.map(q=>vertices[q].p) as [Vec3,Vec3,Vec3]);
        const after=triangleQuality(...next.map(q=>vertices[q].p) as [Vec3,Vec3,Vec3]);
        valid=dot(before.normal,after.normal)>.20*dot(before.normal,before.normal);
      }
      if (valid) {chosen=replacements;break;}
    }
    if (!chosen) break;
    const next:number[]=[];
    for (let j=0;j<indices.length;j+=3) {
      const [a,b,c]=indices.slice(j,j+3).map(q=>chosen!.get(q)??q);
      if (a!==b&&b!==c&&c!==a) next.push(a,b,c);
    }
    indices=next;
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

function faceWeights([x,y,z]: Vec3,side=y>=lipY ? 1 : -1) {
  const front=smooth((z-.071)/.065), chin=front*smooth((.065-Math.abs(x))/.038)*smooth((1.108-y)/.047);
  const commissure=smooth((HERO_SCULPT.lipSeam.x-Math.abs(x))/.018)*front;
  const sheet=side>0 ? .04*smooth((1.119-y)/.029) : .45+.40*smooth((lipY-y)/.028);
  const jaw=chin+commissure*(sheet-chin);
  return normalizedWeights([[B.head,1-jaw],[B.jaw,jaw]]);
}

export function characterField() {
  const field = chimpField(bodySpacing,false,true);
  field.prims=field.prims.filter(p=>!p.eye);
  for (const p of field.prims.slice()) {
    const lid=[HERO_SCULPT.lidUpper,HERO_SCULPT.lidLower].find(l=>l.k===p.k&&l.nodes*4===p.pts?.length);
    if (!lid||p.bone!==B.head||p.sub||!p.pts) continue;
    const sign=Math.sign(p.pts[0]), yaw=sign*HERO_SCULPT.eyeYaw;
    const cos=Math.cos(yaw), sin=Math.sin(yaw);
    const back=p.pts.slice();
    for (let i=0;i<p.pts.length;i+=4) {
      const t=i/(p.pts.length-4), middle=Math.sin(Math.PI*t);
      const ox=p.pts[i]-sign*EYE.c[0], oy=p.pts[i+1]-EYE.c[1], oz=p.pts[i+2]-EYE.c[2];
      const x=cos*ox-sin*oz, z=sin*ox+cos*oz;
      const y=oy*(1-.51*middle);
      const forward=z+middle*(Math.sqrt(Math.max(.00004,.0163**2-x*x-y*y))-z);
      p.pts[i]=sign*EYE.c[0]+cos*x+sin*forward;
      p.pts[i+1]=EYE.c[1]+y;
      p.pts[i+2]=EYE.c[2]-sin*x+cos*forward;
      p.pts[i+3]*=1-.33*middle;
      // The deeper orbital fold joins the spherical margin to the socket.
      back[i]=(back[i]+p.pts[i])*.5;
      back[i+1]=(back[i+1]+p.pts[i+1])*.5;
      back[i+2]=(back[i+2]+p.pts[i+2])*.5;
    }
    p.max[2]+=.012;
    const root={...p,pts:back,k:p.k*.75};
    field.prims.splice(field.prims.indexOf(p),0,root);
  }
  // Extend the skin behind each free lid margin into the socket wall. The
  // visible eye opening is bounded by continuous tissue across the full disc.
  for (const side of [1,-1]) for (const upper of [true,false]) {
    const centre:Vec3=[side*(EYE.c[0]+.0016),EYE.c[1]+(upper?.0140:-.0132),EYE.c[2]+.0104];
    const r:Vec3=[.0164,upper?.0113:.0106,.0076];
    const min=centre.map((x,i)=>x-r[i]-.033) as Vec3, max=centre.map((x,i)=>x+r[i]+.033) as Vec3;
    field.prims.push({a:centre,b:centre,r,ra:0,rb:0,rot:null,k:.003,skin:1,eye:0,lip:0,shag:0,sigma:.004,
      min,max,kind:0,sub:false,bone:B.head});
  }
  return field;
}

function surfaceSource() {
  const field=characterField();
  const raw = polygonize(field, bodySpacing);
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
  const parts = halfShell([{ name: 'body', vertices, indices: body }, { name: 'face', vertices, indices: face }]);
  const ring=reduceSeam(parts,80);
  return {field,parts:sampleFace(ring,field),topology:sampleInterior(ring,field)};
}

function sampleInterior(parts:[Part,Part],field:ChimpField):[Part,Part] {
  const vertices=parts[0].vertices.slice();
  const body=parts[0].indices;
  let face=parts[1].indices;
  const maxLength=faceSpacing**2;
  for (let pass=0;pass<9;pass++) {
    const split=new Map<number,number>(), size=vertices.length;
    const edgeKey=(a:number,b:number)=>Math.min(a,b)*size+Math.max(a,b);
    const middle=(a:number,b:number) => {
      const v=vertices[a],w=vertices[b],edge=sub(v.p,w.p);
      if ((v.part|w.part)&seamFlag||dot(edge,edge)<=maxLength) return -1;
      const key=edgeKey(a,b), prior=split.get(key);
      if (prior!==undefined) return prior;
      const midpoint=mul(add(v.p,w.p),.5), projected=projectSurface(field,midpoint,.00024);
      const p=projected[0]>=0 ? projected : midpoint;
      if (midpoint[0]===0) p[0]=0;
      const n=unit(add(v.n,w.n));
      const next=vertices.push({...v,p,n,uv:faceUv(p),part:v.part,ao:(v.ao+w.ao)*.5,...faceWeights(p)})-1;
      split.set(key,next);
      return next;
    };
    const tessellate=(indices:number[],midpoint:(a:number,b:number)=>number) => {
      const next:number[]=[];
      for (let i=0;i<indices.length;i+=3) {
        const triangle=indices.slice(i,i+3);
        const mid=triangle.map((a,j)=>midpoint(a,triangle[(j+1)%3]));
        const count=mid.filter(v=>v>=0).length;
        if (count===0) {next.push(...triangle);continue;}
        if (count===3) {
          const [a,b,c]=triangle,[ab,bc,ca]=mid;
          next.push(a,ab,ca,ab,b,bc,ca,bc,c,ab,bc,ca);
          continue;
        }
        const first=count===1 ? mid.findIndex(v=>v>=0) : (mid.indexOf(-1)+1)%3;
        const [a,b,c]=[triangle[first],triangle[(first+1)%3],triangle[(first+2)%3]];
        const [ab,bc]=[mid[first],mid[(first+1)%3]];
        if (count===1) next.push(a,ab,c,ab,b,c);
        else next.push(a,ab,c,ab,bc,c,ab,b,bc);
      }
      return next;
    };
    face=tessellate(face,middle);
    if (!split.size) return [{...parts[0],vertices,indices:body},{...parts[1],vertices,indices:face}];
  }
  throw new Error('Could not reach the canonical face sampling interval');
}

/** Refine both sides of the attachment using one set of shared edge samples. */
function sampleFace(parts:[Part,Part],field:ChimpField,dense=true):[Part,Part] {
  const vertices=parts[0].vertices.slice();
  let [body,face]=parts.map(p=>p.indices);
  for (let pass=0;pass<10;pass++) {
    const split=new Map<number,number>(), size=vertices.length;
    const edgeKey=(a:number,b:number)=>Math.min(a,b)*size+Math.max(a,b);
    const attachmentEdges=(index:number[])=>{
      const edges=new Set<number>();
      for (let i=0;i<index.length;i+=3) for (let j=0;j<3;j++) {
        const [a,b]=[index[i+j],index[i+(j+1)%3]];
        if ((vertices[a].part&attachmentMask)&&(vertices[b].part&attachmentMask)) edges.add(edgeKey(a,b));
      }
      return edges;
    };
    const faceEdges=attachmentEdges(face), bodyEdges=attachmentEdges(body);
    const middle=(a:number,b:number,onFace:boolean) => {
      const v=vertices[a],w=vertices[b], key=edgeKey(a,b);
      const attached=Boolean((v.part|w.part)&attachmentMask);
      if (!attached&&(!onFace||!dense)) return -1;
      const edge=sub(v.p,w.p);
      const max=attached?stitchSpacing:faceSpacing;
      if (dot(edge,edge)<=max*max) return -1;
      const prior=split.get(key);
      if (prior!==undefined) return prior;
      const midpoint=mul(add(v.p,w.p),.5);
      const stitch=faceEdges.has(key)&&bodyEdges.has(key);
      const projected=projectSurface(field,midpoint,stitch?.0012:.00024);
      const p=projected[0]>=0 ? projected : midpoint;
      if (midpoint[0]===0) p[0]=0;
      const n=unit(add(v.n,w.n));
      const part=(v.part&~attachmentMask)|(stitch?stitchFlag:0);
      const rig=onFace||stitch ? faceWeights(p) : normalizedWeights(Array.from(
        [...v.joints.map((id,i)=>[id,v.weights[i]] as [number,number]),...w.joints.map((id,i)=>[id,w.weights[i]] as [number,number])]
          .reduce((weights,[id,value])=>weights.set(id,(weights.get(id)??0)+value),new Map<number,number>())
          .entries()));
      const next=vertices.push({...v,p,n,uv:faceUv(p),part,fur:(v.fur+w.fur)*.5,ao:(v.ao+w.ao)*.5,...rig})-1;
      split.set(key,next);
      return next;
    };
    const tessellate=(indices:number[],onFace:boolean) => {
      const next:number[]=[];
      for (let i=0;i<indices.length;i+=3) {
        const triangle=indices.slice(i,i+3);
        const mid=triangle.map((a,j)=>middle(a,triangle[(j+1)%3],onFace));
        const count=mid.filter(v=>v>=0).length;
        if (count===0) {next.push(...triangle);continue;}
        if (count===3) {
          const [a,b,c]=triangle,[ab,bc,ca]=mid;
          next.push(a,ab,ca,ab,b,bc,ca,bc,c,ab,bc,ca);
          continue;
        }
        const first=count===1 ? mid.findIndex(v=>v>=0) : (mid.indexOf(-1)+1)%3;
        const [a,b,c]=[triangle[first],triangle[(first+1)%3],triangle[(first+2)%3]];
        const [ab,bc]=[mid[first],mid[(first+1)%3]];
        if (count===1) next.push(a,ab,c,ab,b,c);
        else {
          next.push(ab,b,bc);
          if (Math.hypot(...sub(vertices[ab].p,vertices[c].p))<=Math.hypot(...sub(vertices[a].p,vertices[bc].p))) {
            next.push(a,ab,c,ab,bc,c);
          } else next.push(a,ab,bc,a,bc,c);
        }
      }
      return next;
    };
    face=tessellate(face,true);
    body=tessellate(body,false);
    if (!split.size) {
      for (const index of [face,body]) for (let i=0;i<index.length;i+=3) {
        const tri=index.slice(i,i+3);
        if (tri.some(v=>vertices[v].part&attachmentMask)) {
          for (const v of tri) if (!(vertices[v].part&attachmentMask)) {
            vertices[v]={...vertices[v],part:vertices[v].part|transitionFlag};
          }
        }
      }
      return [{...parts[0],vertices,indices:body},{...parts[1],vertices,indices:face}];
    }
  }
  throw new Error('Could not reach the face and attachment sampling intervals');
}

export async function makeSurface() {
  await MeshoptSimplifier.ready;
  return surfaceSource();
}

const commonCharts = new WeakMap<ReturnType<typeof surfaceSource>, Part[]>();

function canonicalCharts(source: ReturnType<typeof surfaceSource>) {
  const budgets = [5600,3500];
  const coarse=source.topology.map((part, i) => {
    const limit = i===1 ? 7.4 : 10.8;
    const reduced = improveDiagonals(collapseSlivers(improveDiagonals(
      simplify(part,Math.floor(budgets[i]/2)),limit),limit),limit);
    if (i===1) {
      // Ring vertices are already direct samples of the shared field.
      reduced.vertices = reduced.vertices.map(vertex => vertex.part&seamFlag || vertex.p[0]===0 ? vertex :
        {...vertex,p:projectSurface(source.field,vertex.p,.0011)});
    }
    const patched = i === 0 ? reduced : splitSaddles(reduced);
    const rims = i===1 ? openLipRim(patched,source.field) : patched;
    const quality=relaxSlivers(collapseSlivers(rims,limit),source.field,limit);
    const refined=resampleSlivers(improveDiagonals(collapseSlivers(quality,limit),limit),source.field,limit,false);
    const remeshed=fillSeamEars(improveDiagonals(collapseSlivers(relaxSlivers(refined,source.field,limit),limit),limit),limit,source.field);
    const repaired=i===1 ? separateFans(remeshed,seamFlag) : remeshed;
    const weighted=i===1 ? {...repaired,vertices:repaired.vertices.map(v=>v.part&seamFlag ? v : {...v,...faceWeights(v.p,v.lipSide)})} : repaired;
    return weighted;
  });
  const vertices:Vertex[]=[], anchors=new Map<string,number>();
  const joined=coarse.map(part=>{
    const ids=part.vertices.map(v=>{
      if (!(v.part&seamFlag)) return vertices.push(v)-1;
      const id=pointKey(v.p), old=anchors.get(id);
      if (old!==undefined) return old;
      const index=vertices.push(v)-1;
      anchors.set(id,index);
      return index;
    });
    return {...part,indices:part.indices.map(v=>ids[v])};
  });
  const collar=sampleFace([{...joined[0],vertices},{...joined[1],vertices}],source.field,false);
  return collar.map((part,i)=>{
    const compacted=compact(part);
    const snap=(p:Vec3):Vec3=>{
      const onField=projectSurface(source.field,p,i===0?.0045:.0013);
      return p[0]===0?[0,onField[1],onField[2]]:onField[0]>0?onField:p;
    };
    const limit=i===0?10.8:7.4;
    const mantle=compacted.vertices.map(v=>(i===0&&!(v.part&attachmentMask)||v.part&transitionFlag)?{...v,p:snap(v.p)}:v);
    const ringFit=repairPackedAngles({...compacted,vertices:mantle},attachmentMask,snap,i===0,.0039,
      v=>i===0||Boolean(v.part&transitionFlag));
    const collarFit=resampleSlivers(ringFit,source.field,limit,true);
    const finished=i===0?repairPackedAngles(collarFit,attachmentMask,snap,true,.0039):collarFit;
    return injectiveCharts(reflectPart(finished),i===1);
  });
}

const pointKey = (p: Vec3) => p.join('/');

function markFamilyAnchors(parts: Part[], extra: number): Part[] {
  if (!extra) return parts;
  const candidates=new Map<string,Vec3>();
  for(const v of parts[0].vertices) {
    if ((v.part&stitchFlag)&&v.p[0]>0) candidates.set(pointKey(v.p),v.p);
  }
  const points=[...candidates.values()].sort((a,b)=>a[1]-b[1]||a[0]-b[0]||a[2]-b[2]);
  const count=extra/2;
  invariant(points.length>=count,'Missing mirrored attachment samples');
  const chosen=new Set(Array.from({length:count},(_,k)=>points[Math.floor((k+.5)*points.length/count)])
    .flatMap(([x,y,z])=>[pointKey([x,y,z]),pointKey([-x,y,z])]));
  return parts.map(part=>({...part,vertices:part.vertices.map(v=>
    chosen.has(pointKey(v.p)) ? {...v,part:v.part|seamFlag} : v)}));
}

export function shell(source: ReturnType<typeof surfaceSource>, family: Family) {
  let common = commonCharts.get(source);
  if (!common) {
    common = canonicalCharts(source);
    commonCharts.set(source,common);
  }
  return markFamilyAnchors(common,family.id<2 ? 16 : family.id===2 ? 8 : 0).map(part=>{
    const sculpted={...part,vertices:part.vertices.map(v=>({...v,p:sculptPoint(v.p,family)}))};
    return {...sculpted,vertices:snapChart(sculpted.vertices,sculpted.indices)};
  });
}

/** UV sphere with explicit poles. Rims never contain zero-area triangles. */
function ellipsoid(part: Part, centre: Vec3, radius: Vec3, bone: number, id: number, rings: number, sides: number,
  uv: (s: number, t: number) => UV) {
  const start = part.vertices.length;
  const meridian=[0], equator=Math.sqrt(radius[0]*radius[2]);
  const angleStep=Math.PI/128;
  for (let i=1;i<=128;i++) {
    const angle=(i-.5)*angleStep;
    meridian.push(meridian[i-1]+angleStep*Math.hypot(equator*Math.cos(angle),radius[1]*Math.sin(angle)));
  }
  const angles=Array.from({length:rings+1},(_,row)=>{
    if (row===0||row===rings) return row*Math.PI/rings;
    const distance=meridian[128]*row/rings, i=meridian.findIndex(value=>value>=distance);
    return (i-1+(distance-meridian[i-1])/(meridian[i]-meridian[i-1]))*angleStep;
  });
  const addVertex = (s: number, t: number) => {
    const phi = s * 2 * Math.PI, theta = angles[t];
    const radial=t===0||t===rings ? 0 : Math.sin(theta);
    const raw: Vec3 = [radial*Math.cos(phi), Math.cos(theta), -radial*Math.sin(phi)];
    const offset = raw.map((value, i) => value * radius[i]) as Vec3;
    part.vertices.push({ p: add(centre,offset), n: unit(raw.map((v, i) => v / radius[i]) as Vec3),
      part: id, fur: 0, ao: 1, uv: uv(s, t/rings), ...rigid(bone) });
  };
  addVertex(0, 0);
  for (let row = 1; row < rings; row++) for (let col = 0; col <= sides; col++) addVertex(col / sides, row);
  addVertex(0,rings);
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
    const side = i ? 0 : leftFlag;
    const sectors = lod === 3 ? 24 : 8, rows = lod === 3 ? 6 : 2;
    const yaw = sign * HERO_SCULPT.eyeYaw, cos = Math.cos(yaw), sin = Math.sin(yaw);
    const rotate = ([x,y,z]: Vec3): Vec3 => [cos*x+sin*z,y,-sin*x+cos*z];
    for (const front of [true, false]) {
      const start = part.vertices.length;
      const rect: Rect = front ? [i*.25,0,.25,.25] : [.5+i*.25,0,.25,.15625];
      const addEyeVertex = (row: number, column: number) => {
        const t = row/rows, phi = column*2*Math.PI/sectors;
        const radial = Math.sin(t*Math.PI/2), z = row===rows ? 0 : Math.cos(t*Math.PI/2)*(front ? 1 : -1);
        const raw: Vec3 = [radial*Math.cos(phi),radial*Math.sin(phi),z];
        const offset = mul(raw,EYE.r);
        offset[2] += .001*smooth((z-.83)/.17);
        const uv = atlas(rect,.5+.5*t*Math.cos(phi),.5-.5*t*Math.sin(phi));
        part.vertices.push({p:add(centre,rotate(offset)),n:rotate(raw),uv,part:3|side,fur:0,ao:1,...rigid(B.head)});
      };
      const triangle = (a: number,b: number,c: number) => part.indices.push(a,front ? b : c,front ? c : b);
      addEyeVertex(0,0);
      for (let row=1;row<=rows;row++) for (let j=0;j<sectors;j++) addEyeVertex(row,j);
      for (let j=0;j<sectors;j++) {
        const next = (j+1)%sectors;
        triangle(start,start+1+j,start+1+next);
        for (let row=1;row<rows;row++) {
          const a=start+1+(row-1)*sectors+j, b=start+1+(row-1)*sectors+next;
          triangle(a,a+sectors,b);
          triangle(b,a+sectors,b+sectors);
        }
      }
    }
    if (lod === 3) {
      const start = part.vertices.length;
      const sections = 11;
      for (let j = 0; j < sections; j++) {
        const t = j / (sections - 1), x = (t - .5) * EYE.r * 1.67;
        const y = -.0042 - .0015 * Math.sin(Math.PI * t);
        for (const rim of [0, 1]) {
          const yy = y - rim * .00050;
          const z = Math.sqrt(Math.max(.000001, EYE.r ** 2 - x * x - yy * yy)) + .00055;
          const radial: Vec3 = [x, yy, z];
          part.vertices.push({ p: add(centre, radial), n: unit(radial), uv: atlas([.5+i*.25,.15625,.25,.09375],t,rim),
            part: 4 | side, fur: 0, ao: 1, ...rigid(B.head) });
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
    ellipsoid(part, p, radius, bone, id, rings, sides, (s, t) => atlas(rect, s, t));
  const [, , front] = points.incisorL as Vec3;
  const teeth=lod===3 ? family.teeth/4 : family.id===3 ? 1 : 2;
  const softRings=lod===3 ? 4 : 2, softSides=lod===3 ? 12 : 8;
  for (const upper of [true, false]) {
    const bone = upper ? B.head : B.jaw;
    const [,sealY,z] = points[upper ? 'incisorU' : 'incisorL'] as Vec3;
    const tip = upper ? -1 : 1;
    for (const sign of [1, -1]) for (let i = 0; i < teeth; i++) {
      const canine = i === 2;
      const adultCanine = family.id === 0 ? .021 : .014;
      const length = canine ? (upper && family.id < 2 ? adultCanine : .011) : i < 2 ? .008 : .006;
      const posterior = i>=3 ? (upper?.002:.0025) : 0;
      const x = sign * (.0044 + .008 * Math.min(3, i) - .00055 * Math.max(0, i - 3) - posterior);
      const infantLateral = family.id===3 && upper && i===1;
      const recession = infantLateral ? .006 : upper && i>0 ? .003 : !upper && i>=2 ? .0013 : 0;
      const toothZ = z - .0012 * i - .007 * Math.max(0, i - 2) - recession;
      const clearance = Number(canine)*.002 + (upper && i===1 ? .00055 : !upper && i>=2 ? .0009 : 0);
      const crownY = sealY - tip * (length / 2 - clearance) - (infantLateral ? .001 : 0);
      box([x, crownY, toothZ],
        [i < 3 ? .0039 : .0045, length / 2, i < 2 ? .0025 : .004], bone, 5,
        [(upper ? 0 : .5) + (sign < 0 ? .25 : 0) + i / 32, .25, 1 / 32, .25], lod===3 ? 3 : 2, 6);
    }
    box([0, lipY - tip * .007, z - .022], [.032, .0045, .025], bone, 6,
      [upper ? 0 : .25, .5, .25, .5],softRings,softSides);
  }
  box([0, lipY - .007, front - .034], [.0185, .0048, .022], B.jaw, 7, [.5, .5, .5, .375],softRings,softSides);
  box([0, lipY, front - .037], [.028, .017, .018], B.jaw, 8, [.5, .875, .5, .125],softRings,softSides);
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

function infantPortrait(x:number,y:number,z:number) {
  const ear=smooth((Math.abs(x)-(EAR.c[0]-.008))/.028)*smooth((.060-Math.abs(y-EAR.c[1]))/.017);
  const crown=smooth((y-1.194)/.033);
  const back=.045-.041*ear-.012*crown;
  return y>.982&&z>back || y>.936&&z>.042&&Math.abs(x)<.075;
}

export function lod0Ranges(part: Part, family?: Family) {
  const runs: number[][] = [[], [], [], []];
  for (let i = 0; i < part.indices.length; i += 3) {
    const tri = part.indices.slice(i, i + 3);
    const [x, y, z] = mul(tri.map(j => part.vertices[j].p).reduce(add), 1 / 3);
    // Keep the infant's front neck and let the back cut curve around the
    // ear and crown silhouette. Every triangle stays in the full LOD0.
    const bust = family?.id === 3
      ? infantPortrait(x,y,z)
      : y > .965 || (y > .902 && z > -.065 && Math.abs(x) < .13);
    const neckSide = family?.id === 3 && Math.abs(x) > .048 && z < .075;
    const ruff = y > .853 && y < (family?.id === 3 ? 1.11 : 1.09) && (z < .02 || Math.abs(x) > .11 || neckSide);
    runs[bust ? Number(ruff) : ruff ? 2 : 3].push(...tri);
  }
  const [a, b, c] = runs.map(run => run.length);
  const mesh = compact({ ...part, indices: runs.flat() });
  const bustIndices = mesh.indices.slice(0, a + b);
  const bustVertices = new Set(bustIndices).size;
  if (family) invariant(bustVertices <= family.lod0BustVertices,
    `${family.name} LOD0 portrait: ${bustVertices}/${family.lod0BustVertices} vertices`);
  return { mesh, bust: { ...mesh, vertices: mesh.vertices.slice(0, bustVertices), indices: bustIndices },
    ranges: { bust: { firstIndex: 0, indexCount: a + b, vertexCount: bustVertices },
      ruff: { firstIndex: a, indexCount: b + c, vertexCount: new Set(mesh.indices.slice(a, a + b + c)).size } } };
}
