import * as T from 'three/webgpu';
import {
  attribute, cameraPosition, cameraViewMatrix, cameraProjectionMatrix, mix, positionGeometry, positionView, screenSize,
  smoothstep, texture, uniform, varying, vec2, vec3, vec4,
} from 'three/tsl';
import { createWeather, SHAFT_REACH } from '../env/weather';
import { HAZE_START_PERSPECTIVE, HEIGHT_HALF, WATER_LEVEL, type Owner, type SharedUniforms } from '../env/shared';
import { groundAt, heightAt, scalar, type F, type V2 } from './tsl-env';
import { billboard, overlayMaterial, project } from './tsl-overview';

export function createWebGPUWeather(u: SharedUniforms, sites: T.Vector3[], seed: number, owner: Owner) {
  const weather = createWeather(u,sites,seed,owner);
  const time = scalar(u.uTime), light = uniform(u.uKeyDir.value), key = uniform(u.uKeyColor.value);
  const p = positionGeometry, a = attribute('aSeed','vec4');
  for (const obj of [...weather.group.children]) {
    if (!(obj instanceof T.Mesh || obj instanceof T.Points)) continue;
    const src = obj.material as T.ShaderMaterial, x = src.uniforms, m = overlayMaterial(src,owner);
    const u3 = (name: string) => uniform(x[name].value as T.Vector3);
    m.alphaTest = .001;
    if (obj.geometry.hasAttribute('aSite')) {
      const s = attribute('aSite','vec4'), ground = heightAt(u,s.xy).max(WATER_LEVEL).sub(.15);
      const base = vec3(s.x,ground,s.y), length = light.y.max(.3).reciprocal().mul(17);
      const mid = base.add(light.mul(length).mul(.5));
      const view = mix(mid.sub(cameraPosition).normalize(),u3('uViewDir'),scalar(x.uOrtho));
      const side = light.cross(view).normalize(), width = p.y.mul(.6).add(1).mul(s.z);
      m.positionNode = base.add(light.mul(length).mul(p.y)).add(side.mul(p.x).mul(width));
      const edge = s.xy.sub(uniform(u.uOrigin.value)).abs();
      const support = smoothstep(0,12,edge.x.max(edge.y).negate().add(HEIGHT_HALF));
      const flicker = time.mul(.37).add(s.w.mul(40)).sin().mul(time.mul(.23).add(s.w.mul(17)).sin()).mul(.35).add(.65);
      const fog = positionView.z.negate().sub(HAZE_START_PERSPECTIVE).max(0).div(SHAFT_REACH).pow(2).negate().exp().oneMinus();
      const gain = p.x.pow(2).oneMinus().pow(2).mul(smoothstep(0,.28,p.y)).mul(smoothstep(.45,1,p.y).oneMinus());
      m.colorNode = key.mul(gain).mul(flicker).mul(support).mul(scalar(x.uIntensity)).mul(fog.max(scalar(x.uOrtho)));
      obj.material = m;
      continue;
    }
    const centre = u3('uBoxCenter'), size = u3('uBoxSize');
    const wrap = (q: V2) => centre.xz.add(q.sub(centre.xz).div(size.xz).add(.5).fract().sub(.5).mul(size.xz));
    if (obj instanceof T.Points) {
      // WebGPU points are one pixel. Expand the original seed and offset
      // streams into instanced quads, keeping the controller's visibility.
      const g = owner.own(new T.InstancedBufferGeometry());
      g.setAttribute('position',new T.Float32BufferAttribute([-1,-1,0,1,-1,0,1,1,0,-1,1,0],3));
      g.setIndex([0,1,2,0,2,3]);
      g.setAttribute('aSeed',new T.InstancedBufferAttribute(obj.geometry.attributes.aSeed.array,4));
      g.setAttribute('aOffset',new T.InstancedBufferAttribute(obj.geometry.attributes.position.array,3));
      g.instanceCount = obj.geometry.attributes.position.count;
      const instance = new T.Mesh(g,m);
      instance.name = obj.name; instance.frustumCulled = false;
      weather.group.remove(obj); weather.group.add(instance);
      const update = weather.update;
      weather.update = frame => { update(frame); instance.visible = obj.visible; };
      const off = attribute('aOffset','vec3');
      const q = wrap(off.xz.mul(size.xz).add(vec2(time.mul(.23).add(a.x.mul(40)).sin(),time.mul(.19).add(a.y.mul(40)).cos()).mul(1.6)));
      const y = heightAt(u,q).add(.35).add(off.y.mul(2.6)).add(time.mul(.5).add(a.z.mul(30)).sin().mul(.35));
      const phase = time.mul(a.w.mul(.35).add(.25)).add(a.x).fract();
      const blink = smoothstep(0,.08,phase).mul(smoothstep(.1,.35,phase).oneMinus());
      const clip = project(vec3(q.x,y,q.y)), radius = scalar(x.uSize).div(clip.w.max(1)).mul(blink.add(.4)).max(1).mul(.5);
      m.vertexNode = billboard(clip,p.xy.mul(radius),screenSize);
      m.colorNode = vec3(.9,1.5,.25).mul(texture(x.uMap.value,p.xy.mul(.5).add(.5)).a).mul(blink).mul(scalar(x.uIntensity));
      continue;
    }
    const pixel = scalar(x.uPixelWorld), sky = uniform(x.uColor.value as T.Color);
    if (x.uSpeck) {
      const t = time.div(a.w.mul(.3).add(.45)).add(a.z), phase = t.floor(), age = t.fract();
      const seed = vec2(phase.mul(1.7).add(a.x.mul(91)),phase.mul(2.3).add(a.y.mul(57))).sin().mul(43758.5453).fract();
      const q = centre.xz.add(seed.sub(.5).mul(size.xz).mul(.8)), h = heightAt(u,q);
      const r = mix(age.mul(.12).add(.04),pixel.mul(1.6).max(.05),scalar(x.uSpeck));
      const coord = vec2(p.x,p.y.mul(2).sub(1)), d = coord.length();
      m.positionNode = vec3(q.x.add(coord.x.mul(r)),h.max(WATER_LEVEL).add(.03),q.y.add(coord.y.mul(r)));
      const rim = coord.x.mul(7).add(coord.y.mul(11)).add(a.x.mul(6.28)).add(phase.mul(.618)).sin();
      const ring = smoothstep(.8,.9,d).mul(smoothstep(.92,1,d).oneMinus()).mul(smoothstep(-.9,-.15,rim));
      const core = smoothstep(0,.45,d).oneMinus().mul(smoothstep(0,.3,age).oneMinus());
      m.colorNode = sky;
      m.opacityNode = ring.mul(.45).mul(scalar(x.uSpeck).oneMinus()).add(core.mul(.6)).mul(age.oneMinus().pow(2)).mul(scalar(x.uOpacity));
    } else {
      const wind = u3('uWindVec'), fall = scalar(x.uFall).mul(a.w.mul(.3).add(.85)), ortho = scalar(x.uOrtho);
      const travel = time.mul(fall).add(a.z.mul(size.y)), y = size.y.sub(travel.mod(size.y));
      const q = wrap(a.xy.mul(size.xz).add(wind.xz.mul(travel.div(fall))));
      const pos = vec3(q.x,centre.y.sub(size.y.mul(.35)).add(y),q.y);
      const ground = heightAt(u,q).max(WATER_LEVEL);
      const open = smoothstep(.25,.70,groundAt(u,q).b).mul(smoothstep(2,17,pos.y.sub(ground)).oneMinus()).oneMinus();
      const mv = cameraViewMatrix.mul(vec4(pos,1)), head = cameraProjectionMatrix.mul(mv);
      const haze = mix(smoothstep(HAZE_START_PERSPECTIVE,44,mv.z.negate()),smoothstep(40,100,pos.sub(centre).dot(u3('uViewDir'))),ortho);
      const dir = vec3(wind.x,fall.negate(),wind.z).normalize(), axis = cameraViewMatrix.mul(vec4(dir,0)).xyz;
      const dw = axis.z.negate().mul(ortho.oneMinus()), slope = axis.xy.sub(mv.xy.mul(dw.div(head.w.max(.001))));
      const span = slope.length().max(.00001), pix = pixel.mul(head.w);
      const length = scalar(x.uLength).max(pix.mul(ortho.mul(-3).add(12))).mul(a.w.mul(1.1).add(.45))
        .min(pix.mul(30).div(span.sub(pixel.mul(30).mul(dw)).max(.00001)));
      const along = p.y.mul(length), unit = pixel.mul(head.w.add(dw.mul(along)));
      const half = unit.mul(1.15).min(unit.mul(ortho.mul(-.1).add(.9)).max(.004));
      const side = vec2(slope.y.negate(),slope.x).div(span).mul(half).mul(p.x);
      const end = mv.xyz.add(axis.mul(along)).add(vec3(side,0));
      m.vertexNode = cameraProjectionMatrix.mul(vec4(end,1));
      const fade = open.mul(haze.oneMinus()).mul(smoothstep(0,3,size.y.sub(y))).mul(smoothstep(ground,ground.add(.6),pos.y.add(dir.y.mul(along))));
      const f = mix(pos.sub(cameraPosition).normalize(),u3('uViewDir'),ortho).dot(light).max(0).pow(2);
      const direct = mix(f.mul(.8).add(.15),open.mul(f.pow(2).mul(a.w.add(.65)).mul(1.45).add(.06)),scalar(x.uLitRain));
      m.colorNode = sky.mul(f.mul(.65).add(.78)).add(key.mul(direct));
      m.opacityNode = p.x.abs().oneMinus().mul(smoothstep(0,.25,p.y)).mul(smoothstep(.55,1,p.y).oneMinus())
        .mul(scalar(x.uOpacity)).mul(varying(fade) as F);
    }
    obj.material = m;
  }
  return weather;
}
