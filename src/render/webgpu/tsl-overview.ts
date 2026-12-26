import * as T from 'three/webgpu';
import {
  attribute, cameraProjectionMatrix, cameraViewMatrix, dFdx, dFdy, float, fwidth, mix, normalWorldGeometry,
  output, positionGeometry, positionWorld, smoothstep, texture, uniform, vec2, vec3, vec4, wgslFn,
} from 'three/tsl';
import { canopyComposition } from '../env/overview';
import { STREAM_DISTANCE_RANGE, type Crown192 } from '../env/canopy-composition';
import { surfaceOptions, type Owner, type SharedUniforms, type PatchOptions } from '../env/shared';
import { scalar, surfaceMaterial, type EnvHistory, type F, type V2, type V3 } from './tsl-env';

// Absolute metres throughout. Only the fruit tint and the survey cutout depend
// on the view. The compressed map has no survey texture or floor under its rim.
export function canopyNodes(u: SharedUniforms, o: PatchOptions) {
  const p = positionWorld.xz, overview = o.overview;
  const field = o.ring || overview ? canopyComposition(u) : undefined;
  const footprint = fwidth(p).length();
  const broad = texture(u.uNoise.value,vec2(p.x.mul(.8).add(p.y.mul(.6)),p.y.mul(.8).sub(p.x.mul(.6))).mul(.00043));
  const stand = texture(u.uNoise.value,p.mul(.0037).add(broad.rg.mul(.62)));
  const foliage = texture(u.uNoise.value,p.mul(.026).add(stand.rg.mul(.12)));
  const fallback = vec4(stand.r.mul(.4).add(.25),smoothstep(.25,.55,stand.g.mul(.68).add(broad.b.mul(.32))),stand.b,0);
  let sample: T.Node<'vec4'> = fallback;
  if (field) {
    const uv = p.div(field.size).add(.5);
    // A window can extend beyond the survey. Avoid stretching its last row.
    const edge = p.x.abs().max(p.y.abs()).sub(field.size/2);
    sample = mix(texture(field.texture,uv).bias(smoothstep(2,15,footprint).mul(1.2)),fallback,smoothstep(0,40,edge));
  }

  const detail = smoothstep(.55,5,footprint).oneMinus();
  const lobes = foliage.b.sub(.5).mul(detail);
  const habitat = smoothstep(.27,.74,broad.g.mul(.7).add(stand.r.mul(.3)));
  const cover = smoothstep(.10,.72,sample.g.add(lobes.mul(.32))).mul(sample.a.oneMinus());
  const palette = mix(sample.b,stand.g,smoothstep(0,.12,sample.a));
  const tint = palette.mul(.72).add(habitat.mul(.28));
  const leaf = mix(vec3(.028,.067,.021),vec3(.108,.184,.047),tint)
    .mul(sample.r.mul(.68).add(.69)).mul(lobes.mul(.85).add(1))
    .mul(mix(vec3(.72,.83,.94),vec3(1.28,1.15,.95),habitat));
  // Keep ground in the overview opaque. The only hole in the map is the
  // moving window, and its floor stops at the outer edge of the ring.
  const soil = mix(vec3(.055,.063,.028),vec3(.112,.079,.043),sample.a)
    .mul(stand.r.mul(.55).add(.72));
  const across = sample.b.sub(.5).abs().mul(2*STREAM_DISTANCE_RANGE);
  const channel = smoothstep(.6,1.4,across).oneMinus().mul(smoothstep(.56,.85,sample.a));
  const ground = mix(soil,vec3(.029,.058,.062),channel);
  const weight = normalWorldGeometry.y.abs().mul(3).clamp();
  let color: V3 = mix(ground,leaf,cover).mul(weight.mul(.45).add(.55));

  const height = vec3(p.x,sample.r.mul(8).add(lobes.mul(3.2)),p.y);
  const slope = dFdx(height).cross(dFdy(height));
  const dome = slope.mul(slope.y.sign()).add(vec3(0,.00001,0)).normalize();
  const normal = mix(normalWorldGeometry,dome,weight.mul(cover).mul(.74)).normalize();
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

// Each of the three nearest capture directions has its own object-space
// basis. Reflect across octahedron seams before looking up the 8 x 8 grid.
const crownView = wgslFn(`
fn crownView(eye: vec3f, point: vec3f, vertex: f32, mip: f32) -> vec3f {
  let v = eye / max(.00001, dot(abs(eye),vec3f(1)));
  let side = select(vec2f(-1),vec2f(1),v.xz>=vec2f(0));
  let oct = select(v.xz,(1.-abs(v.zx))*side,v.y<0.);
  let grid = oct*4.+3.5;
  let f = fract(grid);
  let upper = f.x+f.y>1.;
  var ij = floor(grid) + select(vec2f(0),vec2f(1),upper);
  var w = abs(1.-f.x-f.y);
  if(vertex==1.) { ij=floor(grid)+vec2f(1,0); w=select(f.x,1.-f.y,upper); }
  if(vertex==2.) { ij=floor(grid)+vec2f(0,1); w=select(f.y,1.-f.x,upper); }
  if(ij.x<0. || ij.x>7.) { ij=vec2f(clamp(ij.x,0.,7.),7.-ij.y); }
  if(ij.y<0. || ij.y>7.) { ij=vec2f(7.-ij.x,clamp(ij.y,0.,7.)); }
  let o = (ij-3.5)*.25;
  let y = 1.-abs(o.x)-abs(o.y);
  let xz = select(o,(1.-abs(o.yx))*sign(o),y<0.);
  let ray = normalize(vec3f(xz.x,y,xz.y));
  let axis = select(vec3f(0,1,0),vec3f(0,0,1),abs(ray.y)>.9);
  let right = normalize(cross(axis,ray));
  let up = cross(ray,right);
  let xy = vec2f(dot(point,right),-dot(point,up));
  let guard = exp2(ceil(mip))*.5/24.;
  let uv = clamp(.5+xy*(10./24.),vec2f(guard),vec2f(1.-guard));
  return vec3f((ij+uv)/8.,select(0.,w,all(abs(xy)<=vec2f(1))));
}`);

const crownNormal = wgslFn(`
fn crownNormal(rg: vec2f) -> vec3f {
  let o = rg*2.-1.;
  let y = 1.-abs(o.x)-abs(o.y);
  let xz = select(o,(1.-abs(o.yx))*sign(o),y<0.);
  return normalize(vec3f(xz.x,y,xz.y));
}`);

// Separate draw only. Pass the eye vector and plane point in crown-local axes,
// with point relative to the layer center and divided by its bounding radius.
// The depth output is signed distance toward the eye in the same radius units.
export function crown192Nodes(pack: Crown192, layer: F, eye: V3, point: V3, diameterPx: F) {
  const mip = float(20).div(diameterPx.max(.01)).log2().clamp(0,3);
  let rgb: V3 = vec3(0), normal: V3 = vec3(0);
  let coverage: F = float(0), depth: F = float(0), occlusion: F = float(0);
  for (let i=0; i<3; i++) {
    const view = crownView(eye,point,float(i),mip) as V3;
    const ac = texture(pack.ac,view.xy).depth(layer).level(mip);
    const nd = texture(pack.nd,view.xy).depth(layer).level(mip);
    const w = ac.a.mul(view.z);
    coverage = coverage.add(w);
    rgb = rgb.add(ac.rgb.mul(w));
    normal = normal.add((crownNormal(nd.rg) as V3).mul(w));
    depth = depth.add(nd.b.mul(2).oneMinus().mul(w));
    occlusion = occlusion.add(nd.a.mul(w));
  }
  const sum = coverage.max(.00001);
  return { color:rgb.div(sum), coverage, normal:normal.add(vec3(0,.00001,0)).normalize(),
    depth:depth.div(sum), occlusion:occlusion.div(sum) };
}
