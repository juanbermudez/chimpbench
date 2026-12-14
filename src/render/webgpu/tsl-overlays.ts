import * as T from 'three/webgpu';
import { attribute, float, mix, positionGeometry, smoothstep, uniform, uv, vec2, vec3, vec4 } from 'three/tsl';
import type { Owner, SharedUniforms } from '../env/shared';
import { createTerritory } from '../env/territory';
import { createMarkers, createBeliefMarkers } from '../env/markers';
import { scalar } from './tsl-env';
import { billboard, overlayMaterial, project } from './tsl-overview';

// The native ring meshes use MeshBasicMaterial, so WebGPU's built-in node
// adapters already preserve the CPU marker pool, lifetimes and pulse colours.
export { createMarkers as createWebGPUStimuli };

export function createWebGPUTerritory(u: SharedUniforms, owner: Owner) {
  const layer = createTerritory(u,owner);
  const update = layer.update;
  layer.update = (...args) => {
    update(...args);
    for (const obj of layer.curtains.children) {
      if (!(obj instanceof T.Mesh) || !(obj.material instanceof T.ShaderMaterial)) continue;
      const src = obj.material, x = src.uniforms;
      const m = overlayMaterial(src,owner), q = uv(), y = q.y.clamp();
      const fade = y.oneMinus().pow(4).mul(.5).add(y.mul(-40).exp().mul(.8));
      const bands = q.x.mul(900).sub(scalar(x.uTime).mul(1.5)).sin().mul(.3).add(.7);
      const crest = y.sub(.6).abs().mul(-60).exp().mul(.5);
      m.colorNode = uniform(x.uColor.value as T.Color).mul(fade.mul(bands).add(crest)).mul(scalar(x.uOpacity));
      // Territory.update retains the same opacity cell across a rebuild.
      obj.material = Object.assign(m,{ uniforms: x });
      src.dispose();
    }
  };
  return layer;
}

export function createWebGPUBeliefs(...args: Parameters<typeof createBeliefMarkers>) {
  const layer = createBeliefMarkers(...args);
  const src = layer.mesh.material as T.ShaderMaterial, x = src.uniforms;
  const m = overlayMaterial(src,args[1]);
  const a = attribute('aStyle','vec3'), at = project(attribute('aAt','vec3'));
  const screen = uniform(x.uViewport.value as T.Vector2), from = project(uniform(x.uFrom.value as T.Vector3));
  const v = positionGeometry.xy, q = v.mul(a.x.add(3)), line = a.y.greaterThan(2.5);
  const clip = mix(from,at,from.w.mul(.9).div(from.w.sub(at.w).max(.00001)).clamp());
  const start = from.xy.div(from.w.max(.0001)).mul(screen).mul(.5);
  const delta = clip.xy.div(clip.w.max(.0001)).mul(screen).mul(.5).sub(start);
  const axis = delta.div(delta.length().max(.001)), length = delta.length().min(4096);
  const along = v.x.mul(.5).add(.5).mul(length), across = v.y.mul(3);
  const pos = start.add(axis.mul(along)).add(vec2(axis.y.negate(),axis.x).mul(across)).mul(2).div(screen);
  const segment = from.w.lessThanEqual(.0001).select(vec4(2,2,2,1),vec4(pos,0,1));
  m.vertexNode = line.select(segment,billboard(at,q,screen));
  const d = q.x.abs().add(q.y.abs()), offset = d.sub(a.x).abs();
  const w = a.y.lessThan(.5).select(float(.9),a.y.lessThan(1.5).select(float(1.4),float(2)));
  const ring = smoothstep(w,w.add(1),offset).oneMinus();
  const dot = a.y.greaterThan(1.5).select(smoothstep(1.6,2.6,d).oneMinus(),float(0));
  const alpha = ring.max(dot).max(smoothstep(w.add(.8),w.add(2.4),offset).oneMinus().mul(.45));
  const dash = along.mod(13).lessThan(7).and(along.greaterThanEqual(10)).and(along.lessThan(length.sub(16)));
  const stroke = dash.select(smoothstep(.8,1.8,across.abs()).oneMinus().mul(.9),float(0));
  const color = a.y.lessThan(.5).select(uniform(x.uMemory.value as T.Color),uniform(x.uOption.value as T.Color));
  m.colorNode = mix(vec3(.02),color,line.select(float(1),ring.max(dot).div(alpha.max(.001))));
  m.opacityNode = line.select(stroke,alpha).mul(a.z).mul(scalar(x.uAlpha));
  layer.mesh.material = m;
  return layer;
}
