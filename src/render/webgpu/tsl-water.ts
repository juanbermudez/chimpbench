import * as T from 'three/webgpu';
import {
  attribute, cameraViewMatrix, cameraPosition, diffuseColor, float, Fn, If, Loop, mix, normalWorldGeometry, positionWorld, smoothstep,
  texture, uniform, uniformArray, uv, varying, vec2, vec3, vec4, wgslFn,
} from 'three/tsl';
import { WATER_LEVEL, WATER_SIGMA, GROUND_HALF, WATER_TEA, WATER_DEEP, WATER_RIFFLE, WATER_FOAM, type Owner, type SharedUniforms } from '../env/shared';
import { WATER_RECORDS } from '../env/gpu-resources';
import { createWaterChart, waterInputs, type WaterSurface } from '../env/water';
import { adjustLighting, cloudShade, groundAt, heightAt, rainSlope, scalar, surfaceNormals, type EnvLightContext, type SceneOutputs, type V2, type V3 } from './tsl-env';
import {
  SSR_MISS, createCausticTexture, createOpaqueSnapshot, createStreamSSR, streamOpticsBytes, streamSurfaceNodes,
  type StreamTier,
} from './stream-optics';
import { tslSafeSurfaceNormal } from './tsl-specular-aa';
import { tslCapillaryWetness, tslPorosity, tslWetMaterial } from './tsl-wetness';

type F = T.Node<'float'>;
type V4 = T.Node<'vec4'>;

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
    let tangent=mix(prev.zw,frame.zw,t);
    flow=tangent/max(length(tangent),.00001);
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

function wetSurface(albedo: V3, normal: V3, surfaceNormal: V3, roughness: F,
                    above: F, weather: F, cavity: F, submerged: F, support: F) {
  const metallic = float(0);
  const wetness = tslCapillaryWetness(above, tslPorosity(roughness, metallic), weather, cavity).mul(support);
  return tslWetMaterial({ albedo, normal: tslSafeSurfaceNormal(normal, surfaceNormal),
    surfaceNormal: tslSafeSurfaceNormal(surfaceNormal), roughness, metallic, wetness, submerged });
}

function bindShoreWetness(source: NonNullable<ReturnType<typeof waterInputs.get>>, u: SharedUniforms, pools: Float32Array) {
  const p = positionWorld, q = p.xz, time = scalar(u.uTime);
  const gd = groundAt(u,q);
  let level: F = float(WATER_LEVEL), nearShore = smoothstep(.55,.95,gd.r);
  let closest: F = float(.32);
  for (let k = 0; k < pools.length; k += 4) {
    const d = q.distance(vec2(pools[k],pools[k + 1])).sub(pools[k + 2]);
    const nearer = d.lessThan(closest);
    level = nearer.select(float(pools[k + 3]),level);
    closest = d.min(closest);
  }
  if (pools.length) nearShore = nearShore.max(smoothstep(.02,.32,closest).oneMinus());
  const above = p.y.sub(level);
  const groundDepth = above.negate();
  const depth = groundDepth.greaterThan(0).and(groundDepth.lessThan(1000)).select(groundDepth,float(0));
  // The opaque ground is already at the texture binding limit. Use the same
  // ripple records in a small uniform block for water thrown onto the shore.
  const emitters = uniformArray(source.ripples,'vec4');
  const splash = Fn(() => {
    const strength = float(0).toVar();
    If(nearShore.greaterThan(0).and(above.lessThan(.7)),() => {
      Loop(source.ripples.length,({ i }) => {
        const ring = emitters.element(i) as unknown as V4;
        const age = time.sub(ring.z);
        const envelope = smoothstep(0,.12,age).mul(smoothstep(.15,2.5,age).oneMinus());
        const radius = age.mul(.35).add(.05).max(0);
        const front = q.distance(ring.xy).sub(radius).abs().mul(-9).exp();
        strength.assign(strength.max(ring.w.mul(envelope).mul(front)));
      });
    });
    return strength;
  })() as F;
  const weather = scalar(u.uWet).mul(gd.b.mul(-.65).add(1)).max(splash);
  source.terrain.group.traverse(object => {
    if (!(object instanceof T.Mesh) || (object.name !== 'ground' && object.name !== 'rocks')) return;
    const material = object.material;
    if (!(material instanceof T.MeshStandardNodeMaterial) || !material.colorNode) return;
    const color = material.colorNode as V4;
    const normal = surfaceNormals.get(material) ?? normalWorldGeometry;
    const roughness = (material.roughnessNode as F | null) ?? float(material.roughness);
    const result = wetSurface(color.rgb, normal, normalWorldGeometry, roughness, above, weather, gd.g,
      smoothstep(0,.03,depth), nearShore.mul(smoothstep(.32,.7,above).oneMinus()));
    material.colorNode = vec4(result.albedo,color.a);
    material.roughnessNode = result.roughness;
    material.normalNode = cameraViewMatrix.mul(vec4(result.normal,0)).xyz;
    surfaceNormals.set(material,result.normal);
  });
}

interface OpaqueWaterFrame {
  renderer: T.WebGPURenderer; camera: T.Camera;
  color: T.Texture; depth: T.DepthTexture; serial: number;
  width: number; height: number; focusX: number; focusZ: number;
}

export type PhysicalWaterResources = Readonly<Pick<ReturnType<typeof createWaterChart>, 'chart' | 'update'>> & {
  readonly caustics: T.DataTexture;
};

export type WaterSync = (() => void) & {
  readonly physicalResources?: PhysicalWaterResources;
  records: T.DataTexture;
  /** Schedule after same-frame opaque colour/depth are detached, before drawing water. */
  captureOpaque?: (frame: OpaqueWaterFrame) => boolean;
  clearOpaque?: () => void;
};

function bindPhysicalWater(surface: WaterSurface, u: SharedUniforms, owner: Owner,
                           source: NonNullable<ReturnType<typeof waterInputs.get>>, records: T.DataTexture,
                           envLight: EnvLightContext, outputs: SceneOutputs | undefined, unblendedMotion: boolean) {
  const { chart, pools, update } = createWaterChart(source, owner);
  const caustics = owner.own(createCausticTexture());
  const emptySnapshot = owner.own(new T.DataTexture(new Uint16Array(4), 1, 1, T.RGBAFormat, T.HalfFloatType));
  const emptySSR = owner.own(new T.DataTexture(Uint8Array.from(SSR_MISS), 1, 1));
  emptySnapshot.needsUpdate = emptySSR.needsUpdate = true;
  const mesh = surface.mesh;
  const m = owner.own(new T.MeshBasicNodeMaterial({ transparent: true, depthWrite: !!outputs, fog: false, alphaTest: .001 }));
  m.name = 'stream-optics';
  const p = positionWorld, q = p.xz, time = scalar(u.uTime);
  const level = attribute('aLevel','float'), bedHeight = heightAt(u,q), rawDepth = level.sub(bedHeight);
  const depth = rawDepth.greaterThan(0).and(rawDepth.lessThan(1000)).select(rawDepth, float(0));
  const flat = (name: string) => varying(attribute(name,'vec4')).setInterpolation('flat');
  const frame = flat('aFrame'), river = varying(attribute('aRiver','vec2')).setInterpolation('flat');
  const pool = frame.zw.length().lessThan(.5);
  const row = channel(q,frame,flat('aPrev'),flat('aSpan'),river,uv(),depth,texture(records).setSampler(false),float(source.stoneCount)) as T.Node<'mat4'>;
  const axes = row.mul(vec4(0,1,0,0)), field = row.mul(vec4(1,0,0,0)), stone = row.mul(vec4(0,0,1,0));
  const motion = row.mul(vec4(0,0,0,1));
  const flow = axes.xy.mul(field.z).add(axes.zw.mul(field.w)).toVar();
  const distance = pool.select(river.y.sub(uv().length()), river.y.sub(field.x.abs())).toVar();
  const outline = pool.select(smoothstep(river.y.sub(.35),river.y,uv().length()).oneMinus(),float(1));
  const support = smoothstep(0,.12,distance).mul(smoothstep(0,.03,depth)).mul(outline);
  const shelter = groundAt(u,q).b.clamp(0,1);
  const rippleSlope = rings(texture(records).setSampler(false),q,time) as V2;
  const splash = rippleSlope.length().mul(3).clamp(0,1);
  const rock = smoothstep(-.06,.1,stone.z).oneMinus();
  const base = mix(vec3(.13,.105,.069),vec3(.23,.22,.17),rock);
  const roughness = mix(float(.86),float(.62),rock);
  const bed = wetSurface(base, vec3(0,1,0), vec3(0,1,0), roughness, depth.negate(), splash,
    rock.oneMinus(), smoothstep(0,.03,depth), support);
  const key = envLight.bridge.keyRadiance;
  const ambient = uniform(u.uFill.value);

  let active: { tier: StreamTier; width: number; height: number; reversedDepth: boolean;
    snapshot: ReturnType<typeof createOpaqueSnapshot>; ssr: ReturnType<typeof createStreamSSR> } | undefined;
  const tier = () => envLight.smooth() ? 'smooth' : 'high';
  // These nodes build against the current tier, including materials prewarmed as a detached window.
  const optical = Fn(() => {
    const quality = tier();
    const capture = active?.tier === quality ? active : undefined;
    const visibility = envLight.bridge.keyVisibility(p,bed.normal);
    const irradiance = envLight.bridge.irradiance(p,bed.normal).mul(1 / Math.PI);
    const surfaceRipples = rippleSlope.add(rainSlope(source.rainAtlas,u,q.div(4))).mul(1 / .12).toVar();
    const nodes = streamSurfaceNodes({
      tier: quality, light: envLight.bridge, snapshot: capture?.snapshot.target.texture ?? emptySnapshot,
      ssr: capture?.ssr?.target.texture ?? emptySSR,
      slopes: source.slopes, chart, caustics, time, level, bedHeight: level.sub(depth),
      bedDirect: bed.albedo.mul(key).mul(bed.normal.dot(envLight.bridge.keyDir).max(0)).mul(visibility).mul(1 / Math.PI),
      bedAmbient: bed.albedo.mul(irradiance.add(ambient)), fallbackFlow: flow, fallbackDistance: distance,
      poolMask: support, sheltered: pool.select(float(1),float(0)), canopyVisibility: shelter.mul(-.75).add(1),
      slopeDecode: s => s.xy.add(s.zw.mul(.5)).mul(255).sub(192).div(127).sub(surfaceRipples),
    });
    const debug = scalar(u.uDebugFlow).greaterThan(.5);
    return vec4(debug.select(vec3(nodes.flow.mul(.5).add(.5),motion.z.div(1.02).clamp()),nodes.color),nodes.foam);
  })() as V4;
  m.colorNode = vec4(optical.rgb,1);
  m.opacityNode = support;
  if (outputs) {
    // The scene MRT uses MaterialBlending. Its depth and motion cover the water write.
    const reactive = unblendedMotion ? mix(float(.35),float(.8),optical.w) : float(1);
    m.mrtNode = outputs({ previousWorldPosition: p, reactive }) as T.MRTNode;
  }
  let layout = 0;
  m.customProgramCacheKey = () => `stream-optics-${tier()}-${layout}`;

  const clearOpaque = () => {
    if (!active) return;
    const { snapshot, ssr } = active;
    active = undefined;
    snapshot.dispose();
    ssr?.dispose();
    layout++;
    m.needsUpdate = true;
  };
  owner.own({ dispose: clearOpaque });
  const view = new T.Vector3();
  mesh.onBeforeRender = (_renderer,_scene,camera) => {
    if (active || !surface.perspective.value) return;
    camera.getWorldDirection(view);
    const reach = view.y < -.01 ? Math.min(50, Math.max(0, (WATER_LEVEL - camera.position.y) / view.y)) : 12;
    update(camera.position.x + view.x * reach, camera.position.z + view.z * reach);
  };

  bindShoreWetness(source,u,pools);
  return { material: m, resources: { chart, caustics, update } satisfies PhysicalWaterResources, captureOpaque(frame: OpaqueWaterFrame) {
    const { renderer, camera, color, depth, serial, width, height } = frame;
    const quality = tier(), reversedDepth = renderer.reversedDepthBuffer;
    const image = color.image as { width?: number; height?: number } | null;
    const hasValidSize = Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
      image?.width === width && image.height === height && depth.image.width === width && depth.image.height === height;
    const budget = streamOpticsBytes(quality, width, height);
    const current = renderer.getRenderTarget();
    if (!surface.perspective.value || !hasValidSize || budget.total > budget.cap ||
        current?.textures.includes(color) || current?.depthTexture === depth ||
        !Number.isFinite(frame.focusX) || !Number.isFinite(frame.focusZ)) {
      clearOpaque();
      return false;
    }
    update(frame.focusX,frame.focusZ);
    if (!active || active.tier !== quality || active.width !== width || active.height !== height ||
        active.reversedDepth !== reversedDepth) {
      clearOpaque();
      const snapshot = createOpaqueSnapshot({ width,height,reversedDepth });
      const ssr = createStreamSSR({ tier:quality,width,height,snapshot:snapshot.target.texture,chart,level:WATER_LEVEL });
      ssr?.setPools(pools,pools.length / 4);
      active = { tier:quality,width,height,reversedDepth,snapshot,ssr };
      layout++;
      m.needsUpdate = true;
    }
    const mrt = renderer.getMRT();
    try {
      renderer.setMRT(null);
      active.snapshot.setSources(color,depth);
      active.snapshot.render(renderer,camera);
      active.ssr?.render(renderer,camera,serial);
      return true;
    } catch (error) {
      clearOpaque();
      throw error;
    } finally {
      renderer.setRenderTarget(current);
      renderer.setMRT(mrt);
    }
  }, clearOpaque };
}

export function* bindWaterSteps(surface: WaterSurface, u: SharedUniforms, owner: Owner, outputs?: SceneOutputs,
                                unblendedMotion = false, envLight?: EnvLightContext): Generator<void,WaterSync,void> {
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
  const bed = mix(water,mix(vec3(.007,.009,.005),bottom,tr),ford);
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

  const sun = uniform(u.uKeyDir.value), key = uniform(u.uKeyColor.value), alignment = reflection.dot(sun).max(0);
  const glint = alignment.pow(900).mul(18).mul(smoothstep(.55,.8,waterH(lp.mul(.9).add(time.mul(.05)))));
  const sheen = alignment.pow(20).mul(.35).mul(smoothstep(.5,.85,waterH(advected.mul(vec2(.3,.12))))).mul(perspective.mul(-.6).add(1));
  const keyVis = envLight ? envLight.bridge.keyVisibility(p,n).toVar() : cloudShade(u,q);
  if (envLight) m.customProgramCacheKey = () => envLight.smooth() ? 'water-s' : 'water-h';
  const light = key.mul(sun.y.max(0)).mul(glint.add(sheen)).mul(keyVis);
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
    l.directDiffuse.mulAssign(keyVis);
    l.directSpecular.mulAssign(keyVis);
    if (envLight) {
      const shUp = envLight.bridge.irradiance(p,vec3(0,1,0));
      l.indirectDiffuse.assign(mix(l.indirectDiffuse,diffuseColor.rgb.mul(shUp.div(Math.PI)),envLight.shReady));
    }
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
  if (!envLight) return Object.assign(sync,{ records: map });
  const physical = bindPhysicalWater(surface,u,owner,source,map,envLight,outputs,unblendedMotion);
  const applyView = () => {
    sync();
    const perspective = !!surface.perspective.value;
    if (!perspective) physical.clearOpaque();
    mesh.material = perspective ? physical.material : m;
  };
  applyView();
  return Object.assign(applyView,{ records: map, captureOpaque: physical.captureOpaque, clearOpaque: physical.clearOpaque, physicalResources: physical.resources });
}
