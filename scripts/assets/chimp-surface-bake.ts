import { fieldDistance, type ChimpField } from '../../src/render/creatures/body.ts';
import { BONES, joint, PARENT } from '../../src/render/creatures/rig.ts';
import type { Part } from './chimp-geometry.ts';
import type { Vertex } from './chimp-rig.ts';
import { add, clamp, cross, dot, mul, sub, unit, type Vec3 } from './pack-glb.ts';
import { hash, smooth } from './chimp-detail.ts';

const size = 2048;
const stride = 10; // normal XYZ, AO/roughness/curvature/thickness, comb XY/fur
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

function tangentFrame(vertex: Vertex) {
  const n = vertex.n;
  const tangent = vertex.tangent;
  const t = tangent ? unit([tangent[0],tangent[1],tangent[2]]) : unit(cross(Math.abs(n[1]) < .9 ? [0,1,0] : [1,0,0],n));
  return { t, b: mul(cross(n,t),tangent?.[3] ?? 1) };
}

function comb(v: Vertex, scale: number): Vec3 {
  let hair: Vec3 = [0,-.09,-.03];
  for (let i = 0; i < 4; i++) {
    if (v.weights[i]) hair = add(hair,mul(boneDirections[v.joints[i]],v.weights[i]/255));
  }
  const [x,y,z] = v.p;
  const crown = smooth(1.125,1.215,y), shoulder = Math.exp(-90*((Math.abs(x)-.14)**2+(y-.93)**2+(z+.05)**2));
  const ruff = Math.exp(-100*((y-1.03)**2+(z+.045)**2))*smooth(.025,.1,Math.abs(x));
  hair = add(hair,[ruff*Math.sign(x)+(z-.005)*13*crown,0,-x*13*crown + shoulder*(-.42+Math.abs(x)*2)]);
  const flat = sub(hair,mul(v.n,dot(v.n,hair)));
  return Math.hypot(...flat) > 1e-5 ? mul(unit(flat),scale) : [0,0,0];
}

function stations(field: ChimpField, v: Vertex) {
  const p = projectSurface(field,v.p);
  const g = gradient(field,p);
  // The finite difference can cross the open lid/lip discontinuity. Use the
  // oriented shell normal when those samples come from the other sheet.
  const normal = dot(g,v.n) < .12 ? v.n : unit(g);
  const {t,b} = tangentFrame(v);
  const normalTs = [dot(normal,t),dot(normal,b),Math.max(.02,dot(normal,v.n))];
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
  const bare = (v.part&255) === 2 || v.fur <= .25;
  const direction = comb(v,1);
  return [...normalTs,clamp(1-.60*block),bare ? .57 : .73,clamp(.5+.004*curvature),thickness,
    dot(direction,t),dot(direction,b),bare ? 0 : v.fur];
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
    const atVertex = part.vertices.map(v => stations(field,v));
    for (let i = 0; i < part.indices.length; i += 3) {
      const [a,b,c] = [part.indices[i],part.indices[i+1],part.indices[i+2]];
      const [u,v] = part.vertices[a].uv, [ub,vb] = part.vertices[b].uv, [uc,vc] = part.vertices[c].uv;
      const bu = ub-u, bv = vb-v, cu = uc-u, cv = vc-v;
      const inverse = 1/(bu*cv-bv*cu);
      if (!Number.isFinite(inverse)) continue;
      const loX = Math.max(0,Math.floor(size*Math.min(u,ub,uc))), hiX = Math.min(size,Math.ceil(size*Math.max(u,ub,uc)));
      const loY = Math.max(0,Math.floor(size*Math.min(v,vb,vc))), hiY = Math.min(size,Math.ceil(size*Math.max(v,vb,vc)));
      for (let y = loY; y < hiY; y++) for (let x = loX; x < hiX; x++) {
        let count = 0, sb = 0, sc = 0;
        for (const dy of offsets) for (const dx of offsets) {
          const px = (x+dx)/size-u, py = (y+dy)/size-v;
          const wb = (px*cv-py*cu)*inverse, wc = (bu*py-bv*px)*inverse;
          if (wb < 0 || wc < 0 || wb+wc > 1) continue;
          count++; sb += wb; sc += wc;
        }
        if (!count) continue;
        // Adjacent triangles share pixel samples at chart edges. Combine their
        // barycentric weights instead of picking the last rasterized triangle.
        const texel = y*size+x, offset = texel*stride;
        const old = mask[texel], total = old+count;
        const sa = count-sb-sc;
        for (let channel = 0; channel < stride; channel++) {
          samples[offset+channel] = (samples[offset+channel]*old+atVertex[a][channel]*sa+
            atVertex[b][channel]*sb+atVertex[c][channel]*sc)/total;
        }
        mask[texel] = Math.min(24,total);
      }
    }
  }
  dilate(samples,mask);
  for (let p = 0; p < mask.length; p++) if (!mask[p]) {
    const offset = p*stride;
    samples[offset+2] = 1;
    samples[offset+3] = 1;
    samples[offset+4] = .73;
    samples[offset+5] = .5;
    samples[offset+6] = 1;
    samples[offset+8] = 1;
  }
  return { samples, width: size, stride };
}

export function phase(x: number, y: number) {
  return .36 + .30 * hash(x >> 3,y >> 3,9);
}
