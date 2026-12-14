import * as T from 'three/webgpu';
import {
  attribute, cameraViewMatrix, cameraPosition, float, mix, positionWorld, smoothstep,
  texture, uniform, uv, varying, vec2, vec3, vec4, wgslFn,
} from 'three/tsl';
import { WATER_SIGMA, GROUND_HALF, WATER_TEA, WATER_DEEP, WATER_RIFFLE, WATER_FOAM, type Owner, type SharedUniforms } from '../env/shared';
import { WATER_RECORDS } from '../env/gpu-resources';
import { waterInputs, type WaterSurface } from '../env/water';
import { cloudShade, groundAt, heightAt, rainSlope, scalar, type SceneOutputs, type V2 } from './tsl-env';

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
  var away=vec2f(0,1);
  for(var i=0;i<i32(count);i++) {
    let stone=textureLoad(records,vec2i(i,0),0);
    let d=q-stone.xy;
    let r=length(d);
    if(r-stone.z<dist) { dist=r-stone.z; away=d/max(.001,r); }
  }
  let k=1.-smoothstep(0.,.9,dist);
  let across=lp.x/max(river.y,.5);
  let tang=vec2f(-away.y,away.x);
  let raw=downstream+k*(tang*1.3*sign(dot(tang,downstream)+.0001)+away*.4);
  let fw=raw/max(length(raw),.00001);
  let speed=(.18+.42*river.x)*(1.-.65*min(1.,across*across))*smoothstep(0.,.2,depth)*min(1.,length(flow))*(1.+k*.7);
  let fr=vec2f(dot(fw,side),dot(fw,downstream))*speed;
  return mat4x4f(vec4f(lp,fr),vec4f(side,downstream),vec4f(river.x,k,dist,dot(away,downstream)),vec4f(fw,speed,across));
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

export function bindWater(surface: WaterSurface, u: SharedUniforms, owner: Owner, outputs?: SceneOutputs,
                          unblendedMotion = false) {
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
  const cut = smoothstep(0,.5,motion.w.mul(shift).mul(2.5)).mul(smoothstep(.05,.3,scalar(u.uSunY)))
    .mul(perspective.oneMinus()).mul(pool.select(0,1));
  const path = depth.div(view.y.max(.25)).mul(cut.mul(4).add(1));
  const tr = vec3(...WATER_SIGMA).mul(path.negate()).exp();
  const grain = texture(u.uNoise.value,q.mul(.83)).g;
  const bottom = mix(vec3(.13,.105,.069),vec3(.23,.22,.17),stone.y).mul(grain.mul(.7).add(.65));
  const dark = vec3(...WATER_DEEP), tea = mix(vec3(...WATER_TEA),vec3(...WATER_RIFFLE),stone.x);
  const ford = smoothstep(.8,2.5,stone.z).oneMinus().mul(uniform(u.uBiome.value).z);
  const bed = mix(dark,mix(tea,bottom,ford),tr);
  const edge = smoothstep(.02,.13,depth).oneMinus();
  const collar = smoothstep(.01,.19,stone.z.abs()).oneMinus().mul(stone.w.mul(-.35).add(.65));
  const flecks = texture(u.uNoise.value,field.xy.mul(.42).sub(field.zw.mul(time.mul(.2)))).r;
  const foam = edge.mul(perspective.mul(.25).add(.2)).add(collar.mul(.75))
    .add(smoothstep(.57,.77,flecks).mul(stone.x).mul(.4).mul(smoothstep(.1,.3,depth))).clamp(0,.8);
  const reflection = view.negate().reflect(n), canopy = q.add(reflection.xz.mul(float(25).div(reflection.y.max(.15))));
  const margin = canopy.sub(uniform(u.uOrigin.value)).abs();
  const coverage = smoothstep(0,16,margin.x.max(margin.y).negate().add(GROUND_HALF)).mul(smoothstep(.15,.45,reflection.y));
  const gap = smoothstep(.07,.72,groundAt(u,canopy).b).oneMinus().mul(coverage);
  const sun = uniform(u.uKeyDir.value), alignment = reflection.dot(sun).max(0);
  const glint = alignment.pow(900).mul(18).mul(smoothstep(.55,.8,grain));
  const sheen = alignment.pow(20).mul(.35).mul(smoothstep(.5,.85,flecks)).mul(perspective.mul(-.6).add(1));
  const cloud = cloudShade(u,q), nonFoam = foam.oneMinus();
  const light = uniform(u.uKeyColor.value).mul(sun.y.max(0)).mul(glint.add(sheen)).mul(cloud);
  const current = vec3(.03,.075,.08).mul(motion.z).mul(gap).mul(perspective.oneMinus()).mul(sun.y.max(0));
  const debug = scalar(u.uDebugFlow).greaterThan(.5);
  const outline = pool.select(smoothstep(river.y.sub(.35),river.y,uv().length()).oneMinus(),float(1));
  m.colorNode = mix(bed,vec3(...WATER_FOAM),foam).mul(cloud);
  m.opacityNode = path.mul(-2.4).exp().oneMinus().mul(.94).add(.05).max(foam.mul(.9)).mul(smoothstep(0,.03,depth)).mul(outline);
  m.alphaTest = .001;
  m.normalNode = cameraViewMatrix.mul(vec4(n,0)).xyz;
  m.roughnessNode = mix(stone.x.mul(.04).add(.035),float(.5),foam);
  m.aoNode = gap.mul(.62).add(.06).mul(nonFoam).mul(scalar(surface.envBoost));
  m.emissiveNode = debug.select(vec3(motion.xy.mul(.5).add(.5),motion.z),current.add(light).mul(nonFoam));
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
