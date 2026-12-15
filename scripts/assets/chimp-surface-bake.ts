import { fieldDistance, type ChimpField } from '../../src/render/creatures/body.ts';
import { BONES, joint, PARENT } from '../../src/render/creatures/rig.ts';
import type { Part } from './chimp-geometry.ts';
import type { Vertex } from './chimp-rig.ts';
import { add, clamp, cross, dot, mul, sub, unit, type Vec3 } from './pack-glb.ts';
import { noise, smooth } from './chimp-detail.ts';

const size = 2048;
const stride = 13; // normal XYZ, AO/roughness/curvature/thickness, comb XY/fur, anatomical XYZ
const steps = [.002, .005, .011, .023, .047] as const;
const offsets = [.25, .75] as const;

const distance = (field: ChimpField, p: Vec3) => fieldDistance(field, ...p);
function gradient(field: ChimpField, [x,y,z]: Vec3): Vec3 {
  const e = .00045;
  return [(fieldDistance(field,x+e,y,z) - fieldDistance(field,x-e,y,z))/(2*e),
    (fieldDistance(field,x,y+e,z) - fieldDistance(field,x,y-e,z))/(2*e),
    (fieldDistance(field,x,y,z+e) - fieldDistance(field,x,y,z-e))/(2*e)];
}

export function projectSurface(field: ChimpField, position: Vec3, maxTravel = .004) {
  let p = position, travel = 0;
  for (let step = 0; step < 5; step++) {
    const height = distance(field,p);
    if (Math.abs(height) < .00002) break;
    const g = gradient(field,p), denominator = dot(g,g);
    if (denominator < 1e-7) break;
    const correction = mul(g,clamp(height/denominator,-.0015,.0015));
    const length = Math.hypot(...correction);
    if (travel+length > maxTravel) break;
    p = sub(p,correction);
    travel += length;
  }
  return p;
}

const boneDirections: Vec3[] = BONES.map((bone,index) => {
  if (PARENT[index] < 0 || /^(hip|spine|chest|neck|jaw|brow|head)/.test(bone)) return [0,-1,0];
  return unit(sub(joint(bone),joint(BONES[PARENT[index]])));
});

function weightedBoneDirection(v: Vertex): Vec3 {
  let hair: Vec3 = [0,-.09,-.03];
  for (let i = 0; i < 4; i++) {
    if (v.weights[i]) hair = add(hair,mul(boneDirections[v.joints[i]],v.weights[i]/255));
  }
  return hair;
}

function comb([x,y,z]: Vec3, n: Vec3, hair: Vec3): Vec3 {
  const crown = smooth(1.125,1.215,y), shoulder = Math.exp(-90*((Math.abs(x)-.14)**2+(y-.93)**2+(z+.05)**2));
  const ruff = Math.exp(-100*((y-1.03)**2+(z+.045)**2))*smooth(.025,.1,Math.abs(x));
  hair = add(hair,[ruff*Math.sign(x)+(z-.005)*13*crown,0,-x*13*crown + shoulder*(-.42+Math.abs(x)*2)]);
  return sub(hair,mul(n,dot(n,hair)));
}

export const surfaceComb = (v:Vertex) => comb(v.p,v.n,weightedBoneDirection(v));

function station(field: ChimpField, position: Vec3, n: Vec3, tangent: Vec3, sign: number, hair: Vec3, fur: number) {
  const p = projectSurface(field,position);
  const g = gradient(field,p);
  // The finite difference can cross the open lid/lip discontinuity. Use the
  // oriented shell normal when those samples come from the other sheet.
  const normal = dot(g,n) < .12 ? n : unit(g);
  const t = unit(sub(tangent,mul(n,dot(tangent,n)))), b = mul(cross(n,t),sign);
  const normalTs = [dot(normal,t),dot(normal,b),Math.max(.02,dot(normal,n))];
  let block = 0;
  for (const [i, length] of steps.entries()) {
    block += Math.max(0,1-Math.max(0,distance(field,add(p,mul(normal,length))))/length) / 2**(i+1);
  }
  const e = .0015, f0 = distance(field,p);
  const h = (axis: Vec3) => distance(field,add(p,mul(axis,e))) + distance(field,add(p,mul(axis,-e))) - 2*f0;
  const curvature = (h(t)+h(b))/(2*e*e);
  let thickness = 1;
  for (let step = 1; step <= 16; step++) if (distance(field,add(p,mul(normal,-.03*step/16))) > .00015) {
    thickness = step/16;
    break;
  }
  const bare = fur <= .25;
  const direction = unit(add(comb(p,n,hair),mul(t,.82)));
  return [...normalTs,clamp(1-.60*block),bare ? .57 : .73,clamp(.5+.004*curvature),thickness,
    bare ? 1 : dot(direction,t),bare ? 0 : dot(direction,b),bare ? 0 : fur,...p];
}

function localField(field: ChimpField, a: Vec3, b: Vec3, c: Vec3): ChimpField {
  // Every query is within the 4 mm projection radius plus the 47 mm AO ray.
  // Culling larger boxes preserves the original primitive order and arithmetic.
  const radius = .052;
  const low = a.map((value,i)=>Math.min(value,b[i],c[i])-radius);
  const high = a.map((value,i)=>Math.max(value,b[i],c[i])+radius);
  return {...field,prims:field.prims.filter(primitive=>primitive.min.every((value,i)=>value<=high[i]&&primitive.max[i]>=low[i]))};
}

function dilate(master: Float32Array, mask: Uint8Array) {
  let frontier: number[] = [];
  const offsets = [-1,1,-size,size];
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p]) continue;
    if (p%size > 0 && !mask[p-1] || p%size < size-1 && !mask[p+1] ||
      p >= size && !mask[p-size] || p < mask.length-size && !mask[p+size]) frontier.push(p);
  }
  for (let i = 0; i < 16 && frontier.length; i++) {
    const next: number[] = [];
    for (const p of frontier) for (const shift of offsets) {
      const q = p+shift;
      if (q < 0 || q >= mask.length || mask[q] || shift === 1 && q%size === 0 || shift === -1 && p%size === 0) continue;
      mask[q] = 1;
      for (let channel = 0; channel < stride; channel++) master[q*stride+channel] = master[p*stride+channel];
      next.push(q);
    }
    frontier = next;
  }
}

export interface SurfaceMaster { samples: Float32Array; width: number; stride: number }

/** Rasterize four subtexel stations in the repaired chart's tangent frame. */
export function surfaceMaster(parts: readonly Part[], field: ChimpField): SurfaceMaster {
  const samples = new Float32Array(size*size*stride);
  const mask = new Uint8Array(size*size);
  for (const part of parts) {
    const hair = part.vertices.map(weightedBoneDirection);
    for (let i = 0; i < part.indices.length; i += 3) {
      const [a,b,c] = [part.indices[i],part.indices[i+1],part.indices[i+2]];
      const va=part.vertices[a], vbtx=part.vertices[b], vcx=part.vertices[c];
      const [u,v] = va.uv, [ub,vb] = vbtx.uv, [uc,vc] = vcx.uv;
      const bu = ub-u, bv = vb-v, cu = uc-u, cv = vc-v;
      const inverse = 1/(bu*cv-bv*cu);
      if (!Number.isFinite(inverse)) continue;
      const loX = Math.max(0,Math.floor(size*Math.min(u,ub,uc))), hiX = Math.min(size,Math.ceil(size*Math.max(u,ub,uc)));
      const loY = Math.max(0,Math.floor(size*Math.min(v,vb,vc))), hiY = Math.min(size,Math.ceil(size*Math.max(v,vb,vc)));
      const fieldHere = localField(field,va.p,vbtx.p,vcx.p);
      const ta=va.tangent!, tb=vbtx.tangent!, tc=vcx.tangent!;
      for (let y = loY; y < hiY; y++) for (let x = loX; x < hiX; x++) {
        const texel = y*size+x, offset = texel*stride;
        for (const dy of offsets) for (const dx of offsets) {
          const px = (x+dx)/size-u, py = (y+dy)/size-v;
          const wb = (px*cv-py*cu)*inverse, wc = (bu*py-bv*px)*inverse;
          if (wb < 0 || wc < 0 || wb+wc > 1) continue;
          const wa=1-wb-wc;
          const interpolate = (a: readonly number[],b: readonly number[],c: readonly number[]): Vec3 =>
            [a[0]*wa+b[0]*wb+c[0]*wc,a[1]*wa+b[1]*wb+c[1]*wc,a[2]*wa+b[2]*wb+c[2]*wc];
          const sample = station(fieldHere,interpolate(va.p,vbtx.p,vcx.p),unit(interpolate(va.n,vbtx.n,vcx.n)),
            interpolate(ta,tb,tc),Math.sign(ta[3]*wa+tb[3]*wb+tc[3]*wc),interpolate(hair[a],hair[b],hair[c]),
            va.fur*wa+vbtx.fur*wb+vcx.fur*wc);
          for (let k=0;k<stride;k++) samples[offset+k] += sample[k];
          mask[texel]++;
        }
      }
    }
  }
  for (let p=0;p<mask.length;p++) if (mask[p]) {
    for (let k=0;k<stride;k++) samples[p*stride+k] /= mask[p];
  }
  dilate(samples,mask);
  for (let p = 0; p < mask.length; p++) if (!mask[p]) {
    const offset = p*stride;
    samples[offset+2] = 1;
    samples[offset+3] = 1;
    samples[offset+4] = .73;
    samples[offset+5] = .5;
    samples[offset+6] = 1;
    samples[offset+7] = 1;
  }
  return { samples, width: size, stride };
}

export function phase(x: number, y: number) {
  return .40+.18*noise(x/10,y/10,9);
}
