import * as T from 'three/webgpu';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import { cameraPosition, float, mix, pmremTexture, positionWorld, smoothstep, uniform, vec3, vec4, wgslFn } from 'three/tsl';
import type { Reservations } from '../env/gpu-resources';
import { createSky } from '../env/sky';
import { MOUNTAIN_TINT, SKY_LUMA, SKY_CEILING, SUN_DISC_CEILING, type EnvFrame, type Owner, type SharedUniforms } from '../env/shared';
import { CLOUD_HEIGHT, type CloudSheet } from './froxel-fog';
import { scalar, type V3 } from './tsl-env';

const starHash = wgslFn(`
fn envStarHash(cell: vec3f) -> f32 {
  let p=fract(cell*.3183099+.1)*17.;
  return fract(p.x*p.y*p.z*(p.x+p.y+p.z));
}`);
const firmament = wgslFn(`
fn envFirmament(d: vec3f, sun: vec3f, moon: vec3f, night: f32, cloud: f32,
                moonLight: f32, t: f32, mountain: f32) -> vec4f {
  let az=degrees(atan2(d.x,-d.z));
  let u=(select(az,az+360.,az<0.)-215.)/95.;
  let tangent=d.y/max(.0001,length(d.xz));
  let edge=max(fwidth(tangent),.000001);
  let noise=sin(57.*u+1.7)*sin(87.*u)+.35*sin(191.*u+4.1);
  let ridge=pow(max(0.,sin(u*3.14159265)),.7)*(260.+noise*110.+abs(sin(231.*u))*70.)/5200.;
  let massif=select(0.,mountain*smoothstep(-edge,edge,ridge-tangent),u>0. && u<1.);
  let sp=d*260.;
  let cell=floor(sp);
  let h=envStarHash(cell);
  let fc=fract(sp)-.5-(vec3f(envStarHash(cell+1.3),envStarHash(cell+2.7),envStarHash(cell+5.1))-.5)*.6;
  let star=step(.985,h)*(1.-smoothstep(0.,.22,length(fc)))*(.4+.6*fract(h*91.))*(.75+.25*sin(4.*t+h*400.));
  let vis=night*(1.-clamp(cloud*1.3,0.,1.))*smoothstep(.02,.25,d.y);
  let b=dot(d,normalize(vec3f(.35,.25,.9)));
  let dust=.5+.5*sin(13.*d.x+sin(17.*d.z));
  var col=(vec3f(.85,.9,1.)*star*.09+vec3f(.5,.55,.7)*exp(-b*b*18.)*dust*.006)*vis;
  let cosM=dot(d,moon);
  let t1=normalize(cross(moon,vec3f(.0001,1,0)));
  let t2=cross(t1,moon);
  let q=vec2f(dot(d,t1),dot(d,t2))/.022;
  let sphere=normalize(t1*q.x+t2*q.y-moon*sqrt(max(0.,1.-dot(q,q))));
  let lit=smoothstep(-.05,.12,dot(sphere,sun));
  let mare=sin(q.x*8.)*sin(q.y*11.)*.12;
  let disc=smoothstep(cos(.022),cos(.022*.92),cosM)*step(-.05,moon.y);
  col+=vec3f(.9,.92,1.)*(.02+lit*(.55-mare))*(1.-cloud*.8)*disc*(1.-massif);
  col+=vec3f(.55,.62,.8)*pow(max(0.,cosM),900.)*.05*moonLight*night;
  return vec4f(col,massif);
}`,[starHash as unknown as T.Node]);

export function probeDue(sun: T.Vector3, lastSun: T.Vector3, cloud: number, lastCloud: number,
                         elapsed: number, lastTime: number, cut: boolean, irradianceChanged = false) {
  const changed = irradianceChanged || sun.dot(lastSun) <= Math.cos(Math.PI/180) || Math.abs(cloud-lastCloud) >= .08;
  return lastTime === -Infinity || (changed && (cut || elapsed < lastTime || elapsed-lastTime >= .5));
}

// CubeUV half-float active, spare and PMREMGenerator's ping-pong target.
export const SKY_PMREM_BYTES = 384 * 512 * 8 * 3;

// fromScene allocates depth by default. The isolated dome has no occluders,
// so supply the same r186 CubeUV layout with no hidden depth attachment.
function skyTarget() {
  const target = new T.RenderTarget(384,512,{
    type:T.HalfFloatType, colorSpace:T.LinearSRGBColorSpace, depthBuffer:false, generateMipmaps:false,
  });
  Object.assign(target.texture,{mapping:T.CubeUVReflectionMapping, name:'PMREM.cubeUv', isPMREMTexture:true});
  return target;
}

export function createWebGPUSky(scene: T.Scene, u: SharedUniforms, owner: Owner, rows?: Reservations, cloud?: CloudSheet, externalShadows = false) {
  // The shared rig is the CPU authority for sun/moon selection, multipulse
  // lightning, haze, exposure, matte and fitted shadow projection on both APIs.
  // Only disable three's legacy ShadowNode when the caller owns cascade depth rendering.
  const rig = createSky(u,owner);
  if (externalShadows) rig.key.castShadow = false;
  const x = (rig.sky.material as T.ShaderMaterial).uniforms;
  const overcast = uniform(new T.Color());
  function dome(probe: boolean) {
    const sky = new SkyMesh();
    owner.own(sky.material); owner.own(sky.geometry);
    sky.name = probe ? 'sky-probe' : 'sky';
    sky.scale.setScalar(probe ? 450 : 9000);
    sky.frustumCulled = false;
    sky.renderOrder = -10;
    sky.showSunDisc.value = probe ? 0 : 1;
    // SkyMesh multiplies its speed by three's clock (seconds); the shared
    // sky uses simulation elapsed milliseconds, including pause and replay.
    sky.cloudSpeed.onRenderUpdate(frame=>frame.time>0 ? x.cloudSpeed.value*x.time.value/frame.time : 0);
    const base = sky.material.colorNode as T.Node<'vec4'>;
    const dir = positionWorld.sub(cameraPosition).normalize();
    const night = scalar(x.uNight), moon = scalar(x.uMoonLight);
    const sun = uniform(x.uSunDirW.value as T.Vector3);
    const up = dir.y.max(0);
    let col: V3 = base.rgb.mul(scalar(x.uSkyGain)).add(uniform(x.uNightTint.value as T.Color)
      .mul(night).mul(up.mul(-.65).add(1)).mul(moon.mul(1.2).add(.25)));
    const flat = (probe ? uniform(rig.overcastIbl) : overcast).mul(smoothstep(-.05,.35,dir.y).mul(-.4).add(1));
    if (probe) {
      sky.material.depthTest = sky.material.depthWrite = false;
      sky.material.colorNode = vec4(mix(col,flat,scalar(x.uOvercast)),1);
      return sky;
    }
    const stars = firmament(dir,sun,uniform(x.uMoonDir.value as T.Vector3),night,scalar(x.cloudCoverage),
      moon,scalar(u.uTime),scalar(x.uMountain).mul(scalar(x.uDome))) as T.Node<'vec4'>;
    col = mix(col.add(stars.rgb),flat,scalar(x.uOvercast));
    if (cloud) {
      // Sample the shared drifting 900 m world cloud sheet where the sky ray
      // meets the deck (p.y == CLOUD_HEIGHT => zero sun projection offset),
      // keeping sky cloud breaks coherent with ground/canopy/froxel shadows.
      const reach = float(CLOUD_HEIGHT).sub(cameraPosition.y).max(0).div(dir.y.max(.1)).min(4000);
      const deckPos = vec3(cameraPosition.x.add(dir.x.mul(reach)),float(CLOUD_HEIGHT),cameraPosition.z.add(dir.z.mul(reach)));
      const cloudVis = cloud.transmittance(deckPos);
      const deckMask = smoothstep(.02,.18,dir.y).mul(scalar(x.uDome)).mul(night.oneMinus());
      const cloudTint = mix(flat.max(vec3(.02)),col,cloudVis.mul(.45).add(.55));
      col = mix(col,cloudTint,deckMask.mul(cloudVis.oneMinus()));
    }
    const floor = uniform(x.uSkyFloor.value as T.Color).mul(up.mul(-.4).add(1.1)).mul(scalar(x.uDome));
    const y = vec3(...SKY_LUMA), l = col.dot(y), f = floor.dot(y);
    col = col.add(floor.mul(l.pow(4).add(f.pow(4)).pow(.25).sub(l).div(f.max(.00001))));
    col = mix(col,col.min(SKY_CEILING).mul(vec3(...MOUNTAIN_TINT)),stars.a);
    col = col.add(vec3(.55,.6,.8).mul(scalar(x.uFlash)).mul(smoothstep(-.05,.4,dir.y).mul(.7).add(.3)));
    col = mix(col,uniform(rig.fogColor),smoothstep(0,scalar(x.uHorizonBand),dir.y).oneMinus().mul(scalar(x.uDome)));
    const disc = dir.dot(sun).sub(.9999566769464484).mul(50000).clamp().mul(stars.a.oneMinus());
    const limit = mix(float(SKY_CEILING),float(SUN_DISC_CEILING),disc);
    const a = limit.mul(.8), w = limit.mul(.2);
    const shoulder = col.min(a).add(col.sub(a).max(0).negate().div(w).exp().oneMinus().mul(w));
    sky.material.colorNode = vec4(mix(shoulder,uniform(u.uOverviewMatte.value),scalar(x.uOverview)),1);
    return sky;
  }
  const visible = dome(false), probe = dome(true), domes = [visible,probe] as const, isolated = new T.Scene();
  isolated.add(probe);
  rig.key.shadow.camera.layers.set(1);
  scene.add(visible,rig.key,rig.key.target,rig.hemi,rig.flash);
  const lastSun = new T.Vector3();
  let lastCloud = -1, lastTime = -Infinity, lastRain = 0, lastNight = 0, lastMoon = 0;
  let pmrem: T.PMREMGenerator | undefined, active: T.RenderTarget | undefined, spare: T.RenderTarget | undefined;
  const previousNode = scene.environmentNode;
  let ibl: ReturnType<typeof pmremTexture> | undefined;
  owner.own({ dispose() {
    scene.remove(visible,rig.key,rig.key.target,rig.hemi,rig.flash);
    if (scene.environmentNode === ibl) scene.environmentNode = previousNode;
    if (scene.environment === active?.texture) scene.environment = null;
    active?.dispose(); spare?.dispose(); pmrem?.dispose();
    rows?.release('env:sky-pmrem');
  } });
  return {
    rig, visible,
    update(frame: EnvFrame, perspective: boolean) {
      rig.update(frame,null,scene,perspective);
      visible.position.copy(frame.camera.position);
      overcast.value.copy(x.uOvercastColor.value);
      for (let i = 0; i < domes.length; i++) {
        const sky = domes[i];
        sky.sunPosition.value.copy(x.sunPosition.value);
        sky.rayleigh.value = x.rayleigh.value; sky.turbidity.value = x.turbidity.value;
        sky.mieCoefficient.value = x.mieCoefficient.value; sky.mieDirectionalG.value = x.mieDirectionalG.value;
        sky.cloudCoverage.value = x.cloudCoverage.value; sky.cloudDensity.value = x.cloudDensity.value;
        sky.cloudElevation.value = x.cloudElevation.value;
      }
    },
    refresh(gpu: T.WebGPURenderer, frame: EnvFrame, cut: boolean) {
      const { sunDir, cloud, rain, night, moonLight } = frame.env;
      const changed = Math.max(Math.abs(rain-lastRain), Math.abs(night-lastNight),
        Math.abs(night*moonLight-lastMoon)) >= .08;
      if (!probeDue(sunDir,lastSun,cloud,lastCloud,frame.elapsed,lastTime,cut,changed)) return;
      if (rows && !rows.reserve('env:sky-pmrem',SKY_PMREM_BYTES)) return;
      // The probe is sky only. A caller's scene MRT must never be attached to its one-output passes.
      const mrt = gpu.getMRT();
      if (mrt) gpu.setMRT(null);
      try {
        pmrem ??= new T.PMREMGenerator(gpu);
        spare ??= skyTarget();
        spare.scissorTest = true;
        const next = pmrem.fromScene(isolated,0,.1,1000,{size:128,renderTarget:spare});
        spare = active; active = next;
        scene.environment = rig.envTexture = next.texture;
        // The environment node is part of every lit render object's cache key.
        // Keep it stable when publishing the other half of the probe pair.
        if (ibl) ibl.value = next.texture;
        else scene.environmentNode = ibl = pmremTexture(next.texture);
        lastSun.copy(sunDir); lastCloud = cloud; lastTime = frame.elapsed;
        lastRain = rain; lastNight = night; lastMoon = night*moonLight;
      } finally {
        if (mrt) gpu.setMRT(mrt);
      }
    },
  };
}
