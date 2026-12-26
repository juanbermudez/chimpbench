import * as T from 'three/webgpu';
import {
  attribute, cameraViewMatrix, cameraPosition, dFdx, dFdy, float, mix, positionWorld, smoothstep,
  texture, uniform, uv, varying, vec2, vec3, vec4, wgslFn,
} from 'three/tsl';
import { WATER_SIGMA, GROUND_HALF, WATER_TEA, WATER_DEEP, WATER_RIFFLE, WATER_FOAM, type Owner, type SharedUniforms } from '../env/shared';
import { WATER_RECORDS } from '../env/gpu-resources';
import { waterInputs, type WaterSurface } from '../env/water';
import { adjustLighting, cloudShade, groundAt, heightAt, rainSlope, scalar, type SceneOutputs, type V2 } from './tsl-env';

// Returns two columns of the local frame and the channel and obstacle data.
// The ribbon's parameter uses the cross-sections, independent of its diagonal.
const channel = wgslFn(`
fn envChannel(q: vec2f, frame: vec4f, prev: vec4f, span: vec4f, end: vec2f, ribbon: vec2f,
              depth: f32, records: texture_2d<f32>, count: f32) -> mat4x4f {
  var flow=frame.zw;
  var river=end;
  var lp=ribbon;
  if(length(flow)>.5) {
    let d0=dot(q-prev.xy,prev.zw);
    let d1=dot(frame.xy-q,frame.zw);
    let t=clamp(d0/max(d0+d1,.00001),0.,1.);
    flow=normalize(mix(prev.zw,frame.zw,t));
    river=mix(span.zw,end,t);
    lp=vec2f(dot(q-mix(prev.xy,frame.xy,t),vec2f(-flow.y,flow.x)),mix(span.x,span.y,t));
  }
  let downstream=flow/max(length(flow),.00001);
  let side=vec2f(-downstream.y,downstream.x);
  var dist=99.;
  var closest=q;
  var away=vec2f(0,1);
  for(var i=0;i<i32(count);i++) {
    let stone=textureLoad(records,vec2i(i,0),0);
    let d=q-stone.xy;
    let r=length(d);
    if(r-stone.z<dist) { closest=stone.xy; dist=r-stone.z; away=d/max(.001,r); }
  }
  let k=1.-smoothstep(0.,.9,dist);
  let across=lp.x/max(river.y,.5);
  let tang=vec2f(-away.y,away.x);
  let raw=downstream+k*(tang*1.3*sign(dot(tang,downstream)+.0001)+away*.4);
  let fw=raw/max(length(raw),.00001);
  let speed=(.18+.42*river.x)*(1.-.65*min(1.,across*across))*smoothstep(0.,.2,depth)*min(1.,length(flow))*(1.+k*.7);
  let fr=vec2f(dot(fw,side),dot(fw,downstream))*speed;
  return mat4x4f(vec4f(lp,fr),vec4f(side,downstream),vec4f(river.x,k,dist,dot(away,downstream)),vec4f(closest,speed,across));
}`);

const rings = wgslFn(`
fn envRipples(records: texture_2d<f32>, p: vec2f, time: f32) -> vec2f {
  var slope=vec2f(0);
  for(var i=0;i<16;i++){
    let a=textureLoad(records,vec2i(24+i,0),0);
    let age=time-a.z;
    if(age<0. || age>2.5){continue;}
    let d=p-a.xy;
    let r=length(d);
    let x=r-.05-age*.35;
    slope+=d/max(.001,r)*sin(x*38.)*exp(-abs(x)*14.)*(1.-age/2.5)*a.w*.5;
  }
  return slope;
}`);

export type WaterSync = (() => void) & { records: T.DataTexture };

export function* bindWaterSteps(surface: WaterSurface, u: SharedUniforms, owner: Owner, outputs?: SceneOutputs,
                                unblendedMotion = false): Generator<void,WaterSync,void> {
  const mesh = surface.mesh, source = waterInputs.get(mesh);
  if (!source) throw new Error('Missing water window records');
  const { stones, stoneCount, slopes, rainAtlas, ripples } = source;
  const data = new Float32Array(WATER_RECORDS*4);
  const map = owner.own(new T.DataTexture(data,WATER_RECORDS,1,T.RGBAFormat,T.FloatType));
  stones.forEach((s,i) => s.toArray(data,i*4));
  const sync = () => {
    for (let i=0;i<16;i++) ripples[i].toArray(data,96+4*i);
    map.needsUpdate = true;
  };
  sync();
  // WebGL provokes the last vertex, WebGPU the first. Rotate each existing
  // triangle without connecting any disjoint strips or reversing pool winding.
  const indices = mesh.geometry.index!;
  for (let i=0;i<indices.count;i+=3) {
    const end = indices.getX(i+2);
    indices.setX(i+2,indices.getX(i+1)).setX(i+1,indices.getX(i)).setX(i,end);
  }
  indices.needsUpdate = true;
  yield;
  const m = owner.own(new T.MeshStandardNodeMaterial({ side: T.FrontSide, transparent: true, depthWrite: !!outputs }));
  const p = positionWorld, q = p.xz, time = scalar(u.uTime);
  const depth = attribute('aLevel','float').sub(heightAt(u,q)).max(0);
  const flat = (name: string) => varying(attribute(name,'vec4')).setInterpolation('flat');
  const frame = flat('aFrame'), river = varying(attribute('aRiver','vec2')).setInterpolation('flat');
  const row = channel(q,frame,flat('aPrev'),flat('aSpan'),river,
    uv(),depth,texture(map),float(stoneCount)) as T.Node<'mat4'>;
  const field = row.mul(vec4(1,0,0,0)), axes = row.mul(vec4(0,1,0,0)), stone = row.mul(vec4(0,0,1,0));
  const motion = row.mul(vec4(0,0,0,1)), phase = time.mul(.5).fract();
  const sample = (t: T.Node<'float'>, o: number) => {
    const drift = field.zw.mul(t).mul(2);
    const a = texture(slopes,field.xy.sub(drift).mul(vec2(.07,.04)).add(o)).rg;
    const b = texture(slopes,field.xy.sub(drift.mul(1.4)).mul(vec2(.17,.10)).add(.5+o)).zw;
    return a.add(b.mul(.5)).mul(255).sub(192).div(127);
  };
  const g = mix(sample(phase,0),sample(phase.add(.5).fract(),.37),phase.mul(2).sub(1).abs())
    .mul(stone.x.mul(.6).add(stone.y.mul(.7)).add(.45)).mul(smoothstep(0,.12,depth)).mul(.1);
  const slope = axes.xy.mul(g.x).add(axes.zw.mul(g.y)).negate().add(rainSlope(rainAtlas,u,q.div(4)))
    .add(rings(texture(map),q,time) as V2);
  const n = vec3(slope.x,1,slope.y).normalize(), perspective = scalar(surface.perspective);
  const view = mix(uniform(u.uKeepView.value).xyz.negate(),cameraPosition.sub(p).normalize(),perspective);
  const pool = frame.zw.length().lessThan(.5);
  const shift = field.y.mul(.043).add(1.7).sin().mul(.32).add(field.y.mul(.11).sin().mul(.12));
  const dayMix = smoothstep(.05,.3,scalar(u.uSunY)), overhead = perspective.oneMinus();
  const stream = pool.select(float(0),float(1));
  const cut = smoothstep(0,.5,motion.w.mul(shift).mul(2.5)).mul(dayMix).mul(overhead).mul(stream);
  const path = depth.div(view.y.max(.25)).mul(cut.mul(4).add(1));
  const through = path.mul(-2.4).exp();
  const tea = mix(vec3(...WATER_TEA),vec3(...WATER_RIFFLE),stone.x);
  const water = mix(tea,vec3(...WATER_DEEP),smoothstep(.2,.95,through.oneMinus()));
  const luma = vec3(.2126,.7152,.0722);
  // Refract to the same grid as the bed. motion.xy is the closest stone's
  // centre. Recover its radius from the signed distance at the surface.
  const ray = view.negate().refract(n,.7502), down = ray.y.negate().max(.25);
  const hit = q.add(ray.xz.mul(depth.div(down)));
  const rockD = hit.distance(motion.xy).sub(q.distance(motion.xy)).add(stone.z);
  const rock = smoothstep(-.06,.10,rockD).oneMinus();
  const floor = attribute('aLevel','float').sub(heightAt(u,hit)).max(0);
  const distance = mix(floor,floor.min(rockD.mul(.6).add(.07).max(0)),rock).div(down);
  const tr = vec3(...WATER_SIGMA).mul(distance.negate()).exp();
  const grain = texture(u.uNoise.value,hit.mul(.47)).level(float(0)).g;
  const bottom = mix(vec3(.13,.105,.069),vec3(.23,.22,.17),rock).mul(grain.mul(.7).add(.65));
  const ford = smoothstep(.55,1.45,stone.z).oneMinus().mul(smoothstep(0,.08,depth)).mul(uniform(u.uBiome.value).z).mul(stream);
  const sun = uniform(u.uKeyDir.value), key = uniform(u.uKeyColor.value);
  const cloud = cloudShade(u,q);
  // Cross two advected ripple slopes in bed space for a shallow caustic.
  // The river's sun and canopy gates keep the pattern out of shaded water.
  const ripplesOnBed = hit.mul(vec2(.39,.49));
  const patternA = texture(slopes,ripplesOnBed.add(vec2(.052,-.018).mul(time))).r;
  const patternB = texture(slopes,ripplesOnBed.mul(vec2(-.78,1.35)).add(vec2(.027,.049).mul(time))).a;
  const focus = smoothstep(.72,.96,patternA.add(patternB).mul(.5));
  const lightAtBed = sun.y.max(0).mul(key.rgb.dot(luma).clamp()).mul(cloud)
    .mul(smoothstep(.21,.70,groundAt(u,hit).b).oneMinus())
    .mul(perspective).mul(smoothstep(.07,.5,distance).oneMinus());
  const causticBed = bottom.mul(float(1).add(focus.mul(lightAtBed).mul(.85)));
  const bed = mix(water,mix(vec3(.007,.009,.005),causticBed,tr),ford);
  const transmittance = mix(through,tr.dot(luma).mul(.18),ford);
  yield;

  const waterH = (at: V2) => texture(u.uNoise.value,at).r.mul(.65)
    .add(texture(u.uNoise.value,at.mul(2.3).add(.31)).g.mul(.35));
  const lp = field.xy, advect = field.zw.mul(time), advected = lp.sub(advect);
  const edge = smoothstep(0,.04,depth).oneMinus().mul(depth.greaterThanEqual(.004).select(1,0));
  const lap = edge.mul(time.mul(1.7).add(q.dot(vec2(1.3,.7)).mul(2)).sin().mul(.45).add(.55));
  const breakup = smoothstep(.4,.7,waterH(lp.mul(vec2(.6,.15)).sub(advect.mul(vec2(.5,.12)))));
  const collarN = waterH(lp.mul(.8).sub(advect.mul(.6)));
  const downstream = smoothstep(-.1,.7,stone.w).max(stone.w.abs().oneMinus().mul(.8));
  const collar = smoothstep(0,collarN.mul(.1).add(.16),stone.z).oneMinus().mul(smoothstep(.05,.15,depth))
    .mul(mix(float(1),smoothstep(.48,.74,collarN),downstream));
  const streak = smoothstep(.72,.9,waterH(advected.mul(vec2(.45,.07)))).mul(stone.x.mul(.8).add(stone.y));
  const lapK = mix(float(1),breakup.mul(.65).add(.35),dayMix.mul(overhead));
  const foam = lap.mul(perspective.mul(.25).add(.2)).mul(lapK).add(collar.mul(.75))
    .add(streak.mul(.4).mul(smoothstep(.1,.3,depth))).clamp(0,.8);
  const reflection = view.negate().reflect(n), canopy = q.add(reflection.xz.mul(float(25).div(reflection.y.max(.15))));
  const margin = canopy.sub(uniform(u.uOrigin.value)).abs();
  const coverage = smoothstep(0,16,margin.x.max(margin.y).negate().add(GROUND_HALF)).mul(smoothstep(.15,.45,reflection.y));
  const cover = groundAt(u,canopy).b, gap = smoothstep(.07,.72,cover).oneMinus().mul(coverage);
  const leaves = mix(vec3(.075,.105,.052),vec3(.032,.055,.028),mix(float(.75),cover,coverage));
  const nonFoam = foam.oneMinus();
  const filter = mix(leaves,vec3(.68),gap).mul(nonFoam).mul(scalar(surface.envBoost));
  yield;

  const alignment = reflection.dot(sun).max(0);
  // Integrate the narrow reflection over the normal footprint. On a moving
  // stream the ripple can cross several subpixels in just one pixel.
  const footprint = dFdx(reflection).dot(dFdx(reflection)).add(dFdy(reflection).dot(dFdy(reflection)));
  const lobeWidth = footprint.mul(170).add(1);
  const glint = alignment.pow(lobeWidth.reciprocal().mul(900)).mul(lobeWidth.reciprocal()).mul(18)
    .mul(smoothstep(.55,.8,waterH(lp.mul(.9).add(time.mul(.05)))));
  const sheen = alignment.pow(20).mul(.35).mul(smoothstep(.5,.85,waterH(advected.mul(vec2(.3,.12))))).mul(perspective.mul(-.6).add(1));
  const light = key.mul(sun.y.max(0)).mul(glint.add(sheen)).mul(cloud);
  const dayK = sun.y.max(0).mul(key.rgb.dot(vec3(.3,.59,.11)));
  const bank = vec3(.03,.035,.03).mul(edge).mul(overhead).mul(sun.y.max(.2)).mul(mix(float(1),breakup.mul(.4).add(.3),dayMix));
  const broken = smoothstep(.52,.78,waterH(advected.mul(vec2(.22,.09)))).mul(smoothstep(.2,.6,depth));
  const thalweg = smoothstep(0,.6,motion.w.sub(shift).abs()).oneMinus().mul(smoothstep(.15,.5,depth)).mul(stream);
  const current = vec3(.03,.075,.08).mul(thalweg).mul(broken.mul(.9).add(.45)).mul(dayMix)
    .add(vec3(.022,.028,.03).mul(broken)).mul(overhead).mul(dayK);
  const fres = view.dot(n).clamp().oneMinus().pow(5).mul(.96).add(.04);
  const fill = uniform(u.uFill.value);
  const glow = fill.mul(fres.mul(1.2).add(.22)).mul(waterH(lp.mul(.4).sub(time.mul(.02))).mul(.3).add(.7));
  const debug = scalar(u.uDebugFlow).greaterThan(.5);
  const outline = pool.select(smoothstep(river.y.sub(.35),river.y,uv().length()).oneMinus(),float(1));
  m.colorNode = mix(bed,vec3(...WATER_FOAM),foam);
  m.opacityNode = transmittance.oneMinus().mul(.94).add(.05).max(foam.mul(.9)).mul(smoothstep(0,.03,depth)).mul(outline);
  m.alphaTest = .001;
  m.normalNode = cameraViewMatrix.mul(vec4(n,0)).xyz;
  m.roughnessNode = mix(stone.x.mul(.04).add(.035),float(.5),foam);
  // Attenuate only the reflected sky. Material AO also darkens the bed
  // and applies three's nonlinear specular occlusion at grazing angles.
  adjustLighting(m, l => {
    l.directDiffuse.mulAssign(cloud);
    l.directSpecular.mulAssign(cloud);
    l.indirectSpecular.mulAssign(filter);
    const intensity = l.indirectSpecular.dot(luma);
    l.indirectSpecular.assign(mix(vec3(1,1.04,.86).mul(intensity),l.indirectSpecular,.35));
  });
  const fw = axes.xy.mul(field.z).add(axes.zw.mul(field.w)).div(motion.z.max(.00001));
  m.emissiveNode = debug.select(vec3(fw.mul(.5).add(.5),motion.z.div(1.02).clamp()),
    current.add(light).add(glow).mul(nonFoam).add(bank).add(m.colorNode.rgb.mul(fill)));
  if (outputs) {
    // r186 takes the blend mode from the renderer MRT, not this material's
    // mrtNode. With C1 MaterialBlending, motionDepth.a must replace the bed
    // whenever water writes Z. The colour attachment still uses opacityNode.
    // Only a split / independently unblended motion pass can carry foam weight.
    const reactive = unblendedMotion ? mix(float(.35),float(.8),foam) : float(1);
    m.mrtNode = outputs({ previousWorldPosition: p, reactive }) as T.MRTNode;
  }
  mesh.material = m;
  return Object.assign(sync,{ records: map });
}
