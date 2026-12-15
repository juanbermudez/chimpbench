import * as T from 'three/webgpu';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import { attribute, cameraPosition, float, mix, pmremTexture, positionGeometry, positionWorld, smoothstep, uniform, varying, vec3, vec4, wgslFn } from 'three/tsl';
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

const skyProbeSample = wgslFn(`
fn envSkyProbeSample(
  dir: vec3f, sunDir: vec3f, betaR: vec3f, betaM: vec3f,
  sunParams: vec4f, nightTint: vec3f, nightParams: vec4f, overcastIbl: vec3f
) -> vec3f {
  let sunE = sunParams.x;
  let mieG = sunParams.y;
  let skyGain = sunParams.z;
  let overcastAmt = sunParams.w;
  let nightAmt = nightParams.x;
  let moonAmt = nightParams.y;
  let flashAmt = nightParams.z;

  let d = normalize(dir);
  let zenithAngle = acos(max(0.0, d.y));
  let denom = cos(zenithAngle) + 0.15 * pow(max(93.885 - zenithAngle * 57.2957795, 1e-4), -1.253);
  let invOpt = 1.0 / max(denom, 1e-4);
  let fex = exp(-(betaR * (8400.0 * invOpt) + betaM * (1250.0 * invOpt)));

  let cosTheta = dot(d, sunDir);
  let cPhase = cosTheta * 0.5 + 0.5;
  let rPhase = 0.05968310365946075 * (1.0 + cPhase * cPhase);
  let betaRTheta = betaR * rPhase;

  let g2 = mieG * mieG;
  let mDenom = pow(max(1.0 - 2.0 * mieG * cosTheta + g2, 1e-4), 1.5);
  let mPhase = 0.07957747154594767 * (1.0 - g2) / mDenom;
  let betaMTheta = betaM * mPhase;

  let scatter = (betaRTheta + betaMTheta) / max(betaR + betaM, vec3f(1e-12));
  var lin = pow(max(sunE * scatter * (vec3f(1.0) - fex), vec3f(0.0)), vec3f(1.5));
  let horizonWeight = clamp(pow(max(1.0 - sunDir.y, 0.0), 5.0), 0.0, 1.0);
  lin *= mix(vec3f(1.0), pow(max(sunE * scatter * fex, vec3f(0.0)), vec3f(0.5)), horizonWeight);

  let baseSky = (lin + vec3f(0.1) * fex) * 0.04 + vec3f(0.0, 0.0003, 0.00075);
  let up = max(d.y, 0.0);
  let nightCol = nightTint * nightAmt * (1.0 - 0.65 * up) * (0.25 + 1.2 * moonAmt);
  let skyCol = baseSky * skyGain + nightCol;
  let flatCol = overcastIbl * (1.0 - 0.4 * smoothstep(-0.05, 0.35, d.y));
  let flashCol = vec3f(0.55, 0.6, 0.8) * flashAmt * (0.3 + 0.7 * smoothstep(-0.05, 0.4, d.y));
  return mix(skyCol, flatCol, overcastAmt) + flashCol;
}`);

const skyProbePrefilter = wgslFn(`
fn envSkyProbePrefilter(
  rawDir: vec3f, rough: f32, sunDir: vec3f, betaR: vec3f, betaM: vec3f,
  sunParams: vec4f, nightTint: vec3f, nightParams: vec4f, overcastIbl: vec3f
) -> vec4f {
  let n = normalize(rawDir);
  if (rough <= 0.001) {
    return vec4f(envSkyProbeSample(n, sunDir, betaR, betaM, sunParams, nightTint, nightParams, overcastIbl), 1.0);
  }
  let upAxis = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 0.0, 1.0), abs(n.z) < 0.999);
  let tAxis = normalize(cross(upAxis, n));
  let bAxis = cross(n, tAxis);
  let alpha = max(rough * rough, 0.001);
  let a2 = alpha * alpha;
  var accum = vec3f(0.0);
  var weightSum = 0.0;
  for (var idx = 0u; idx < 16u; idx = idx + 1u) {
    let u1 = (f32(idx) + 0.5) * 0.0625;
    let u2 = f32(reverseBits(idx)) * 2.3283064365386963e-10;
    let phi = 6.2831853 * u1;
    let cosT = sqrt(max(0.0, (1.0 - u2) / max(1.0 + (a2 - 1.0) * u2, 1e-4)));
    let sinT = sqrt(max(0.0, 1.0 - cosT * cosT));
    let hVec = tAxis * (cos(phi) * sinT) + bAxis * (sin(phi) * sinT) + n * cosT;
    let lVec = normalize(2.0 * dot(n, hVec) * hVec - n);
    let ndl = max(dot(n, lVec), 0.0);
    if (ndl > 0.0) {
      accum += envSkyProbeSample(lVec, sunDir, betaR, betaM, sunParams, nightTint, nightParams, overcastIbl) * ndl;
      weightSum += ndl;
    }
  }
  let outCol = select(
    envSkyProbeSample(n, sunDir, betaR, betaM, sunParams, nightTint, nightParams, overcastIbl),
    accum / max(weightSum, 1e-4),
    weightSum > 1e-4
  );
  return vec4f(outCol, 1.0);
}`, [skyProbeSample as unknown as T.Node]);

export function probeDue(sun: T.Vector3, lastSun: T.Vector3, cloud: number, lastCloud: number,
                         elapsed: number, lastTime: number, cut: boolean, irradianceChanged = false) {
  const changed = irradianceChanged || sun.dot(lastSun) <= Math.cos(Math.PI/180) || Math.abs(cloud-lastCloud) >= .08;
  return lastTime === -Infinity || (changed && (cut || elapsed < lastTime || elapsed-lastTime >= .5));
}

// CubeUV half-float target dimensions and ledger reservation (matches r186 128-cube PMREM layout).
export const SKY_PMREM_WIDTH = 384;
export const SKY_PMREM_HEIGHT = 512;
/** Bytes of a single 384×512 RGBA16F CubeUV PMREM render target (1,572,864 B). */
export const SKY_PMREM_SINGLE_BYTES = SKY_PMREM_WIDTH * SKY_PMREM_HEIGHT * 8;
/** Maximum steady-state CubeUV PMREM residency (2 targets: active + ping-pong spare = 3,145,728 B). */
export const SKY_PMREM_BYTES = SKY_PMREM_SINGLE_BYTES * 2;

const PMREM_CUBE_SIZE = 128;
const PMREM_LOD_MAX = 7;
const PMREM_LOD_MIN = 4;
const PMREM_FACE_LIB = [3, 1, 5, 0, 4, 2] as const;
// Exact roughness table inverse to Three r186 roughnessToMip() for mipInt 7..-2 (lodOut 0..9).
const PMREM_LOD_ROUGHNESS = [
  0.0, 0.10775862, 0.1523937, 0.21, 0.305, 0.4, 0.53333333, 0.66666667, 0.8, 1.0,
] as const;

const TOTAL_RAYLEIGH = [5.804542996261093e-6, 1.3562911419845635e-5, 3.0265902468824876e-5] as const;
const MIE_CONST = [1.8399918514433978e14, 2.7798023919660528e14, 4.0790479543861094e14] as const;
const SUN_CUTOFF_ANGLE = 1.6110731556870734;
const SUN_STEEPNESS = 1.5;
const SUN_EE = 1000.0;

/**
 * Single batched geometry covering all 10 CubeUV LOD tiles × 6 cube faces (60 quads = 360 verts) in Three r186's
 * 384×512 CubeUV layout (with 1-texel border overshoot), allowing the entire sky PMREM to render in 1 draw call.
 */
export function buildSkyPmremGeometry(): T.BufferGeometry {
  const totalLods = PMREM_LOD_ROUGHNESS.length;
  const totalVerts = totalLods * 6 * 6;
  const positions = new Float32Array(totalVerts * 3);
  const directions = new Float32Array(totalVerts * 3);
  const roughness = new Float32Array(totalVerts);
  let vi = 0;

  for (let lodOut = 0; lodOut < totalLods; lodOut++) {
    const lod = Math.max(PMREM_LOD_MIN, PMREM_LOD_MAX - lodOut);
    const faceSize = 1 << lod;
    const vx = 3 * faceSize * (lodOut > PMREM_LOD_MAX - PMREM_LOD_MIN ? lodOut - (PMREM_LOD_MAX - PMREM_LOD_MIN) : 0);
    const vy = 4 * (PMREM_CUBE_SIZE - faceSize);
    const vw = 3 * faceSize;
    const vh = 2 * faceSize;
    const texelSize = 1 / (faceSize - 2);
    const lo = -texelSize, hi = 1 + texelSize;
    const uv1 = [lo, lo, hi, lo, hi, hi, lo, lo, hi, hi, lo, hi];
    const r = PMREM_LOD_ROUGHNESS[lodOut];

    for (let face = 0; face < 6; face++) {
      const x0 = (face % 3) * (2 / 3) - 1;
      const y0 = face > 2 ? 0 : -1;
      const quad = [
        x0, y0,
        x0 + 2 / 3, y0,
        x0 + 2 / 3, y0 + 1,
        x0, y0,
        x0 + 2 / 3, y0 + 1,
        x0, y0 + 1,
      ];
      const faceIdx = PMREM_FACE_LIB[face];

      for (let k = 0; k < 6; k++) {
        const nx = quad[k * 2];
        const ny = quad[k * 2 + 1];
        const px = vx + (nx * 0.5 + 0.5) * vw;
        const py = vy + (0.5 - ny * 0.5) * vh;
        const fullX = (px / SKY_PMREM_WIDTH) * 2 - 1;
        const fullY = 1 - (py / SKY_PMREM_HEIGHT) * 2;
        positions[vi * 3] = fullX;
        positions[vi * 3 + 1] = fullY;
        positions[vi * 3 + 2] = 0;

        const u = uv1[k * 2] * 2 - 1;
        const v = uv1[k * 2 + 1] * 2 - 1;
        let dx = 0, dy = 0, dz = 0;
        if (faceIdx === 0) { dx = 1; dy = v; dz = u; }
        else if (faceIdx === 1) { dx = -u; dy = 1; dz = -v; }
        else if (faceIdx === 2) { dx = -u; dy = v; dz = 1; }
        else if (faceIdx === 3) { dx = -1; dy = v; dz = -u; }
        else if (faceIdx === 4) { dx = -u; dy = -1; dz = v; }
        else { dx = u; dy = v; dz = -1; }
        directions[vi * 3] = dx;
        directions[vi * 3 + 1] = dy;
        directions[vi * 3 + 2] = dz;
        roughness[vi] = r;
        vi++;
      }
    }
  }

  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.BufferAttribute(positions, 3));
  geometry.setAttribute('aDirection', new T.BufferAttribute(directions, 3));
  geometry.setAttribute('aRoughness', new T.BufferAttribute(roughness, 1));
  return geometry;
}

function skyTarget() {
  const target = new T.RenderTarget(SKY_PMREM_WIDTH, SKY_PMREM_HEIGHT, {
    type: T.HalfFloatType, colorSpace: T.LinearSRGBColorSpace, depthBuffer: false, generateMipmaps: false,
  });
  Object.assign(target.texture, { mapping: T.CubeUVReflectionMapping, name: 'PMREM.cubeUv', isPMREMTexture: true });
  return target;
}

type ProbeRenderer = {
  getRenderTarget?(): T.RenderTarget | null;
  setRenderTarget?(rt: T.RenderTarget | null): void;
  getMRT?(): T.MRTNode | null;
  setMRT?(mrt: T.MRTNode | null): void;
  autoClear?: boolean;
  autoClearColor?: boolean;
  autoClearDepth?: boolean;
  autoClearStencil?: boolean;
  shadowMap?: { enabled: boolean };
  render(scene: T.Scene, camera: T.Camera): void;
};

export function createWebGPUSky(scene: T.Scene, u: SharedUniforms, owner: Owner, rows?: Reservations, cloud?: CloudSheet, externalShadows = false) {
  // The shared rig is the CPU authority for sun/moon selection, multipulse
  // lightning, haze, exposure, matte and fitted shadow projection on both APIs.
  // Only disable three's legacy ShadowNode when the caller owns cascade depth rendering.
  const rig = createSky(u,owner);
  if (externalShadows) rig.key.castShadow = false;
  const x = (rig.sky.material as T.ShaderMaterial).uniforms;
  const overcast = uniform(new T.Color());

  const visible = new SkyMesh();
  owner.own(visible.material); owner.own(visible.geometry);
  visible.name = 'sky';
  visible.scale.setScalar(9000);
  visible.frustumCulled = false;
  visible.renderOrder = -10;
  visible.showSunDisc.value = 1;
  // SkyMesh multiplies its speed by three's clock (seconds); the shared
  // sky uses simulation elapsed milliseconds, including pause and replay.
  visible.cloudSpeed.onRenderUpdate(frame=>frame.time>0 ? x.cloudSpeed.value*x.time.value/frame.time : 0);
  {
    const base = visible.material.colorNode as T.Node<'vec4'>;
    const dir = positionWorld.sub(cameraPosition).normalize();
    const night = scalar(x.uNight), moon = scalar(x.uMoonLight);
    const sun = uniform(x.uSunDirW.value as T.Vector3);
    const up = dir.y.max(0);
    let col: V3 = base.rgb.mul(scalar(x.uSkyGain)).add(uniform(x.uNightTint.value as T.Color)
      .mul(night).mul(up.mul(-.65).add(1)).mul(moon.mul(1.2).add(.25)));
    const flat = overcast.mul(smoothstep(-.05,.35,dir.y).mul(-.4).add(1));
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
    visible.material.colorNode = vec4(mix(shoulder,uniform(u.uOverviewMatte.value),scalar(x.uOverview)),1);
  }

  // Single-pass analytic CubeUV PMREM generator: renders all 10 LODs × 6 faces in one draw call with
  // zero mid-cube camera UBO mutations, zero ping-pong targets, and zero texture samplers.
  const probeSunDir = uniform(new T.Vector3(0, 1, 0));
  const probeBetaR = uniform(new T.Vector3());
  const probeBetaM = uniform(new T.Vector3());
  const probeSunParams = uniform(new T.Vector4(0, 0.8, 1, 0)); // sunE, mieG, skyGain, overcast
  const probeNightTint = uniform(new T.Color());
  const probeNightParams = uniform(new T.Vector4(0, 0, 0, 0)); // night, moonLight, flash, 0
  const probeOvercastIbl = uniform(new T.Color());

  const probeGeometry = buildSkyPmremGeometry();
  const probeMaterial = new T.NodeMaterial();
  probeMaterial.name = 'SkyPMREMSinglePass';
  probeMaterial.side = T.DoubleSide;
  probeMaterial.depthTest = false;
  probeMaterial.depthWrite = false;
  probeMaterial.blending = T.NoBlending;
  probeMaterial.fog = false;
  probeMaterial.toneMapped = false;
  probeMaterial.vertexNode = vec4(positionGeometry.xy, 0, 1);
  probeMaterial.fragmentNode = skyProbePrefilter(
    varying(attribute('aDirection', 'vec3')),
    varying(attribute('aRoughness', 'float')),
    probeSunDir, probeBetaR, probeBetaM, probeSunParams, probeNightTint, probeNightParams, probeOvercastIbl,
  ) as T.Node<'vec4'>;

  const probe = new T.Mesh(probeGeometry, probeMaterial);
  probe.name = 'sky-pmrem-probe';
  probe.frustumCulled = false;
  const probeScene = new T.Scene();
  probeScene.add(probe);
  const probeCamera = new T.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  function syncProbeUniforms() {
    const sp = x.sunPosition.value as T.Vector3;
    const lenSq = sp.lengthSq();
    if (lenSq > 1e-12) probeSunDir.value.copy(sp).multiplyScalar(1 / Math.sqrt(lenSq));
    else probeSunDir.value.set(0, 1, 0);
    const zCos = T.MathUtils.clamp(probeSunDir.value.y, -1, 1);
    const sunE = SUN_EE * Math.max(0, 1 - Math.exp(-(SUN_CUTOFF_ANGLE - Math.acos(zCos)) / SUN_STEEPNESS));
    const sunfade = 1 - T.MathUtils.clamp(1 - Math.exp(sp.y / 450000), 0, 1);
    const rayleighCoeff = (x.rayleigh.value as number) - (1 - sunfade);
    probeBetaR.value.set(
      TOTAL_RAYLEIGH[0] * rayleighCoeff,
      TOTAL_RAYLEIGH[1] * rayleighCoeff,
      TOTAL_RAYLEIGH[2] * rayleighCoeff,
    );
    const mieFactor = 0.434 * (0.2 * (x.turbidity.value as number) * 10e-18) * (x.mieCoefficient.value as number);
    probeBetaM.value.set(
      MIE_CONST[0] * mieFactor,
      MIE_CONST[1] * mieFactor,
      MIE_CONST[2] * mieFactor,
    );
    probeSunParams.value.set(
      sunE,
      x.mieDirectionalG.value as number,
      x.uSkyGain.value as number,
      x.uOvercast.value as number,
    );
    probeNightTint.value.copy(x.uNightTint.value as T.Color);
    probeNightParams.value.set(
      x.uNight.value as number,
      x.uMoonLight.value as number,
      x.uFlash.value as number,
      0,
    );
    probeOvercastIbl.value.copy(rig.overcastIbl);
  }
  syncProbeUniforms();

  rig.key.shadow.camera.layers.set(1);
  scene.add(visible,rig.key,rig.key.target,rig.hemi,rig.flash);
  const lastSun = new T.Vector3();
  let lastCloud = -1, lastTime = -Infinity, lastRain = 0, lastNight = 0, lastMoon = 0, lastFlash = 0;
  let active: T.RenderTarget | undefined, spare: T.RenderTarget | undefined;
  let allocatedTargets = 0;
  const previousNode = scene.environmentNode;
  let ibl: ReturnType<typeof pmremTexture> | undefined;
  owner.own({ dispose() {
    scene.remove(visible,rig.key,rig.key.target,rig.hemi,rig.flash);
    if (scene.environmentNode === ibl) scene.environmentNode = previousNode;
    if (scene.environment === active?.texture) scene.environment = null;
    active?.dispose(); spare?.dispose();
    active = undefined; spare = undefined;
    allocatedTargets = 0;
    probeGeometry.dispose();
    probeMaterial.dispose();
    rows?.release('env:sky-pmrem:0');
    rows?.release('env:sky-pmrem:1');
  } });
  return {
    rig, visible, probe,
    update(frame: EnvFrame, perspective: boolean) {
      rig.update(frame,null,scene,perspective);
      visible.position.copy(frame.camera.position);
      overcast.value.copy(x.uOvercastColor.value);
      visible.sunPosition.value.copy(x.sunPosition.value);
      visible.rayleigh.value = x.rayleigh.value; visible.turbidity.value = x.turbidity.value;
      visible.mieCoefficient.value = x.mieCoefficient.value; visible.mieDirectionalG.value = x.mieDirectionalG.value;
      visible.cloudCoverage.value = x.cloudCoverage.value; visible.cloudDensity.value = x.cloudDensity.value;
      visible.cloudElevation.value = x.cloudElevation.value;
      syncProbeUniforms();
    },
    refresh(gpu: T.WebGPURenderer, frame: EnvFrame, cut: boolean) {
      const { sunDir, cloud, rain, night, moonLight } = frame.env;
      const flash = Math.max(frame.env.flash ?? 0, x.uFlash.value as number);
      const changed = Math.max(Math.abs(rain-lastRain), Math.abs(night-lastNight),
        Math.abs(night*moonLight-lastMoon), Math.abs(flash-lastFlash)) >= .08;
      if (!probeDue(sunDir,lastSun,cloud,lastCloud,frame.elapsed,lastTime,cut,changed)) return;
      const needNewSlot = !spare && allocatedTargets < 2;
      const slotRow = 'env:sky-pmrem:' + allocatedTargets;
      if (needNewSlot && rows && !rows.reserve(slotRow, SKY_PMREM_SINGLE_BYTES)) return;
      // The probe is sky only. A caller's scene MRT must never be attached to its single-output pass.
      const rGpu = gpu as unknown as ProbeRenderer;
      const prevRT = rGpu.getRenderTarget?.() ?? null;
      const prevMRT = rGpu.getMRT?.() ?? null;
      const prevAutoClear = rGpu.autoClear;
      const prevAutoClearColor = rGpu.autoClearColor;
      const prevAutoClearDepth = rGpu.autoClearDepth;
      const prevAutoClearStencil = rGpu.autoClearStencil;
      const prevShadowOn = rGpu.shadowMap?.enabled;
      if (prevMRT) rGpu.setMRT?.(null);
      try {
        if (!spare) {
          spare = skyTarget();
          allocatedTargets++;
          rows?.claim(slotRow, spare.texture);
        }
        const next = spare;
        next.scissorTest = false;
        next.viewport.set(0, 0, SKY_PMREM_WIDTH, SKY_PMREM_HEIGHT);
        if (rGpu.shadowMap) rGpu.shadowMap.enabled = false;
        rGpu.autoClear = true;
        rGpu.autoClearColor = true;
        rGpu.autoClearDepth = false;
        rGpu.autoClearStencil = false;
        rGpu.setRenderTarget?.(next);
        rGpu.render(probeScene, probeCamera);
        spare = active; active = next;
        scene.environment = rig.envTexture = next.texture;
        // The environment node is part of every lit render object's cache key.
        // Keep it stable when publishing the other half of the probe pair.
        if (ibl) ibl.value = next.texture;
        else scene.environmentNode = ibl = pmremTexture(next.texture);
        lastSun.copy(sunDir); lastCloud = cloud; lastTime = frame.elapsed;
        lastRain = rain; lastNight = night; lastMoon = night*moonLight; lastFlash = flash;
      } finally {
        if (prevAutoClear !== undefined) rGpu.autoClear = prevAutoClear;
        if (prevAutoClearColor !== undefined) rGpu.autoClearColor = prevAutoClearColor;
        if (prevAutoClearDepth !== undefined) rGpu.autoClearDepth = prevAutoClearDepth;
        if (prevAutoClearStencil !== undefined) rGpu.autoClearStencil = prevAutoClearStencil;
        if (rGpu.shadowMap && prevShadowOn !== undefined) rGpu.shadowMap.enabled = prevShadowOn;
        rGpu.setRenderTarget?.(prevRT);
        if (prevMRT) rGpu.setMRT?.(prevMRT);
      }
    },
  };
}
