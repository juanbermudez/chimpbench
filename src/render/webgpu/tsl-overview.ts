import * as T from 'three/webgpu';
import {
  attribute, cameraProjectionMatrix, cameraViewMatrix, float, fwidth, mix, normalWorldGeometry,
  output, positionGeometry, positionWorld, smoothstep, texture, uniform, varying, vec2, vec3, vec4, wgslFn,
} from 'three/tsl';
import { surfaceOptions, type Owner, type SharedUniforms, type PatchOptions } from '../env/shared';
import { scalar, surfaceMaterial, type EnvHistory, type F, type V2, type V3 } from './tsl-env';

// Both the 124..1300 m ring and 256² survey grid evaluate the same absolute
// crown field. Camera motion and window changes never move the cell centres.
const crowns = wgslFn(`
fn envCrowns(p: vec2f) -> vec4f {
  let cell=floor(p);
  var nearest=vec2f(3);
  var id=0.;
  for(var i=-1;i<=1;i++){
    for(var j=-1;j<=1;j++){
      let c=cell+vec2f(f32(i),f32(j));
      let jitter=fract(sin(vec2f(dot(c,vec2f(127.1,311.7)),dot(c,vec2f(269.5,183.3))))*43758.5453);
      let d=p-c-jitter;
      if(dot(d,d)<dot(nearest,nearest)){ nearest=d; id=jitter.x; }
    }
  }
  return vec4f(nearest,sqrt(max(.01,1.-dot(nearest,nearest)*1.7)),id);
}`);
export function canopyNodes(u: SharedUniforms, o: PatchOptions) {
  const p = positionWorld.xz, overview = o.overview;
  const n = texture(u.uNoise.value,p.mul(.004)), d = texture(u.uNoise.value,p.mul(.095));
  const q = o.ring || overview ? p.add(n.rg.sub(.5).mul(9)).div(7.5) : p.div(n.r.mul(2.5).add(6.5));
  const cell = crowns(q) as T.Node<'vec4'>;
  const lod = smoothstep(.03,.26,fwidth(q).length()).oneMinus();
  const dome = vec3(cell.x,cell.z,cell.y).normalize();
  const weight = normalWorldGeometry.y.abs().mul(3).clamp();
  const normal = mix(normalWorldGeometry,dome,lod.mul(weight).mul(.85)).normalize();
  const detail = mix(float(.85),cell.z.mul(.6).add(.48).mul(cell.w.mul(.42).add(.79)),lod);
  let color: V3 = mix(vec3(.027,.059,.014),vec3(.107,.178,.048),n.g)
    .mul(detail).mul(d.r.mul(.34).add(.83)).mul(weight.mul(.45).add(.55));
  if (o.ring || overview) {
    const params = uniform(u.uFieldFruit.params.value), coord = p.mul(params.x).add(.5);
    const ff = texture(u.uFieldFruit.value,coord);
    const tint = coord.sub(.5).abs(), factor = tint.x.max(tint.y).lessThanEqual(.5).select(params.y.mul(weight),float(0));
    color = color.mul(ff.a.mul(factor).oneMinus()).add(ff.rgb.mul(factor));
  }
  if (!overview) return { color, normal, opacity: float(1) };
  const hole = uniform(overview.hole.value), amount = scalar(overview.weight);
  const opacity = p.distance(hole.xy).lessThan(hole.z).select(float(0),float(1));
  const rim = smoothstep(0,140,p.x.abs().max(p.y.abs()).negate().add(overview.half)).oneMinus().mul(amount);
  return { color, normal, opacity, rim: vec4(mix(output.rgb,uniform(u.uOverviewMatte.value),rim),output.a) };
}

export function overlayMaterial(src: T.ShaderMaterial, owner: Owner) {
  const m = owner.own(new T.MeshBasicNodeMaterial({
    side: src.side, depthTest: src.depthTest, depthWrite: src.depthWrite, transparent: src.transparent,
    blending: src.blending, fog: false, toneMapped: src.toneMapped, alphaTest: .01,
  }));
  m.forceSinglePass = true;
  return m;
}

export const project = (p: V3) => cameraProjectionMatrix.mul(cameraViewMatrix.mul(vec4(p,1)));
export function billboard(clip: T.Node<'vec4'>, q: V2, viewport: V2) {
  return vec4(clip.xy.add(q.mul(2).div(viewport).mul(clip.w)),clip.zw);
}

// Existing overview.update, party history, readout, selection and pick own the
// visibility masks and CSS-pixel coordinates. Only replace drawing.
export function bindOverview(root: T.Object3D, u: SharedUniforms, history: EnvHistory, owner: Owner) {
  root.traverse(obj => {
    if (!(obj instanceof T.Mesh)) return;
    const src = obj.material;
    if (surfaceOptions.get(src)?.overview) {
      const m = surfaceMaterial(obj,src,u,history,owner);
      m.alphaTest = .01;
      if (src.transparent) m.opacityNode = uniform(src.opacity as number).onRenderUpdate(() => src.opacity);
      obj.material = m;
      return;
    }
    if (!(src instanceof T.ShaderMaterial)) return;
    const g = obj.geometry, x = src.uniforms, p = positionGeometry;
    const m = overlayMaterial(src,owner);
    if (g.hasAttribute('aSide')) {
      const side = attribute('aSide','float'), axis = attribute('aNrm','vec2'), pixel = scalar(x.uPx);
      const width = attribute('aWidth','float').max(pixel.mul(1.3)), casing = width.add(pixel.mul(.8));
      m.positionNode = p.add(vec3(axis.x,0,axis.y).mul(side).mul(casing));
      const a = side.abs(), core = width.div(casing), hole = uniform(x.uHole.value as T.Vector3);
      const k = smoothstep(core.sub(fwidth(a).max(.0001)),core,a).oneMinus();
      const edge = positionWorld.xz.abs(), rim = smoothstep(0,140,scalar(x.uMapHalf).sub(edge.x.max(edge.y)));
      const visible = positionWorld.xz.distance(hole.xy).lessThan(hole.z).select(float(0),scalar(x.uW));
      m.colorNode = mix(vec3(.42,.5,.44),vec3(.045,.13,.21),k);
      m.opacityNode = visible.mul(rim).mul(mix(mix(float(.22),float(.45),smoothstep(.1,.6,scalar(x.uDay))),float(.95),k));
    } else if (g.hasAttribute('aSeg')) {
      const a = attribute('aSeg','vec4'), b = attribute('aMisc','vec3'), col = attribute('aCol','vec4');
      const off = vec2(a.y.negate(),a.x).mul(a.z).add(a.xy.mul(a.w)).mul(scalar(x.uPx));
      m.positionNode = p.add(vec3(off.x,b.z.mul(scalar(x.uLift)),off.y));
      const dash = b.x.div(scalar(x.uPx)).add(a.w).mod(11);
      m.colorNode = col.rgb;
      m.opacityNode = col.a.mul(scalar(x.uA)).mul(b.y.greaterThan(.5).and(dash.greaterThan(6)).select(0,1));
    } else if (g.hasAttribute('aArc')) {
      const a = attribute('aArc','vec4'), h = attribute('aArcY','vec2');
      const r = a.z.add(p.y.mul(2.6).mul(scalar(x.uPx))).max(0);
      m.positionNode = vec3(a.x.add(p.x.cos().mul(r)),h.x.add(h.y.mul(scalar(x.uLift))),a.y.add(p.x.sin().mul(r)));
      m.colorNode = attribute('aArcCol','vec3');
      m.opacityNode = a.w.mul(scalar(x.uA)).mul(smoothstep(.3,1,p.y.abs()).oneMinus());
    } else if (g.hasAttribute('aCentre')) {
      const c = attribute('aCentre','vec3'), clip = project(c), screen = uniform(x.uViewport.value as T.Vector2);
      const col = attribute('aColor','vec3');
      if (!g.hasAttribute('aInfo')) {
        const a = attribute('aStyle','vec2'), q = p.xy.mul(a.x.add(1.5));
        m.vertexNode = billboard(clip,q,screen);
        const d = q.x.abs().add(q.y.abs()), cell = scalar(x.uCell);
        const rim = smoothstep(a.x.sub(2),a.x.sub(.8),d).mul(smoothstep(2.6,4.2,a.x));
        m.colorNode = mix(col,vec3(.03,.025,.02),rim.mul(.75)).mul(scalar(x.uLight));
        m.opacityNode = smoothstep(a.x.sub(.7),a.x.add(.7),d).oneMinus().mul(.94).mul(scalar(x.uW)).mul(mix(cell.oneMinus(),cell,a.y));
      } else {
        const a = attribute('aStyle','vec4'), info = attribute('aInfo','vec4'), head = attribute('aHead','vec2');
        const q = p.xy.mul(a.x.add(17)), r = q.length(), outer = r.sub(a.x);
        m.vertexNode = billboard(clip,q,screen);
        const ahead = project(c.add(vec3(head.x,0,head.y).mul(10)));
        const delta = ahead.xy.div(ahead.w).sub(clip.xy.div(clip.w)).mul(screen);
        const dir = delta.div(delta.length().max(.0001));
        const mark = smoothstep(1,2,q.sub(dir.mul(a.x.add(3))).length()).oneMinus().mul(head.length().clamp());
        const heard = smoothstep(.35,1.4,outer.sub(6).abs()).oneMinus().mul(info.z.max(info.w));
        const glyph = (id: F, xy: V2) => {
          const inside = xy.x.abs().max(xy.y.abs()).lessThan(.5);
          const sample = texture(x.uAtlas.value,vec2(xy.x.add(.5).clamp(.03,.97).add(id).div(16),xy.y.add(.5))).a;
          return inside.select(sample,float(0));
        };
        const icon = glyph(a.w.add(10),q.div(a.x.mul(1.32)));
        const badge = q.sub(vec2(a.x,a.x.negate()).mul(.8)), wide = info.x.greaterThanEqual(10);
        const digits = glyph(info.x.mod(10),badge.sub(vec2(wide.select(3.1,0),0)).div(12))
          .max(wide.select(glyph(info.x.div(10).floor(),badge.add(vec2(3.1,0)).div(12)),float(0)));
        const paper = vec3(.95,.96,.92), ink = vec3(.012,.014,.012);
        const box = smoothstep(5,6,badge.x.abs().sub(wide.select(3,0)).max(badge.y.abs())).oneMinus();
        const rim = mix(ink,uniform(x.uGold.value as T.Color),info.y);
        const disc = mix(mix(col,paper,icon),rim,smoothstep(-2,-1,outer));
        m.colorNode = mix(mix(disc,uniform(x.uHoot.value as T.Color),heard.max(mark)),mix(ink,paper,digits),box);
        m.opacityNode = smoothstep(-.8,.4,outer).oneMinus().max(box).max(heard).max(mark).mul(scalar(x.uW));
      }
    } else throw new Error('Unexpected survey geometry '+obj.name);
    obj.material = m;
  });
}
