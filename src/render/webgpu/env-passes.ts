import type { Camera, Matrix4, Node, Texture, WebGPURenderer } from 'three/webgpu'
import type { EnvWindow } from '../env/field-env'
import type { EnvState } from '../env/shared'
import type { KineticSnapshot, SupportLoads } from '../env/env-contract'

export interface EnvFrame {
  readonly serial: number
  readonly epoch: number
  readonly win: EnvWindow
  readonly env: Readonly<EnvState>
  readonly camera: Camera
  readonly prevVP: Matrix4
  readonly currVP: Matrix4
  readonly dt: number
  readonly elapsed: number
  readonly simRate: number
  readonly focusX: number
  readonly focusZ: number
  readonly width: number
  readonly height: number
  readonly smooth: boolean
  readonly farRTS: boolean
  readonly reducedMotion: boolean
  readonly cut: boolean
  readonly resetHistory: boolean
}
export interface EnvTargets {
  readonly output: Texture
  readonly motionDepth: Texture
  readonly depth: Texture
  readonly hiZ: readonly Texture[]
}
export interface LightBridge {
  readonly keyDir: Node<'vec3'>
  readonly keyRadiance: Node<'vec3'>
  keyVisibility(p: Node<'vec3'>, n: Node<'vec3'>): Node<'float'>
  occlusion(): Node<'vec4'>
  irradiance(p: Node<'vec3'>, worldDir: Node<'vec3'>): Node<'vec3'>
  reflection(r: Node<'vec3'>, roughness: Node<'float'>): Node<'vec3'>
  air(p: Node<'vec3'>): Node<'vec4'>
}
export interface EnvPasses {
  readonly light: LightBridge
  mount(win: EnvWindow, epoch: number): void
  begin(frame: EnvFrame, loads: SupportLoads): void
  compute(gpu: WebGPURenderer, frame: EnvFrame, poses: KineticSnapshot): void
  shadows(gpu: WebGPURenderer, frame: EnvFrame,
          drawCasters: (cascade: number, group: 'static' | 'dynamic' | 'all') => void): void
  lighting(gpu: WebGPURenderer, frame: EnvFrame, rt: EnvTargets): void
  afterOpaque(gpu: WebGPURenderer, frame: EnvFrame, rt: EnvTargets): void
  finish(serial: number): void
  dispose(): void
}

import * as T from 'three/webgpu';
import { Fn, cameraViewMatrix, float, mix, normalWorldGeometry, output, positionWorld, select,
  smoothstep, texture, uniform, vec3, vec4 } from 'three/tsl';
import type { World } from '../../types';
import { biomeEffects, createSharedUniforms, Owner, WATER_LEVEL,
  type EnvFrame as LegacyFrame, type SharedUniforms } from '../env/shared';
import { MAX_ACTORS, MAX_WATER } from '../env/env-contract';
import { classify, FADE_WIDTH, FADE_CAPACITY, MAX_TARGETS, MARGIN_IN, nearRadius,
  selectTargets, smooth, STAMP_SIZE, STAMP_STEP, writeFade, type KeepCandidate, type KeepTarget } from '../env/occluders';
import { overviewWeight } from '../env/field';
import { FIELD_RING_OUTER } from '../env/terrain';
import { createOverview, createFruitLayer, type Overview } from '../env/overview';
import type { FieldEnv } from '../env/field-env';
import { EnvOwner, FoliageTier, GpuInventory, Reservations, fieldInventory, packKnees,
  windowInventory, type EnvLedger } from '../env/gpu-resources';
export type { EnvLedger } from '../env/gpu-resources';
import type { FeedSource } from '../env/vegetation';
import {
  CSM_CASCADES, CSM_DEPTH_PAD, CSM_KEY_DRIFT_DEG, CSM_LIGHT_MARGIN, CSM_MAP_SMOOTH,
  CascadeFitter, CascadeUniforms, StaticCascadeCache, cascadeVisibility, createShadowTextures,
  createSplitPlan, createTransform, keyVisibilityNode, pcssCascade, quantizeSpan,
  restoreStaticDepth, scheduleCascade, shadowBytes, snapTexel, texelPitch,
  type CacheInput, type CascadeStep, type CascadeTransform, type FitInput,
} from './shadows-csm';
import { GTAO_HEIGHT, GTAO_PHASES, GTAO_WIDTH, GtaoCompute, gtaoBytes, occlusionNode } from './gtao-compute';
import {
  SH_BUDGET_HIGH, SH_BUDGET_SMOOTH, ShVolumeGPU, irradianceEvaluator, shBytes,
  type GridFrame, type ProbeLight, type ShSiteNodes,
} from './gi-probes';
import {
  CloudSheet, FroxelFog, airEvaluator, froxelBytes,
  type FogFrame, type FogSiteNodes,
} from './froxel-fog';
import { EnvHistory, heightAt, groundAt, installSurfaces, scalar, seedWindowMaps, surfaceMaterial, surfaceNormals, type EnvLightContext, type SceneOutputs, type V3 } from './tsl-env';
import { bindWaterSteps, type WaterSync } from './tsl-water';
import { createWebGPUSky } from './webgpu-sky';
import { createWebGPUWeather } from './tsl-weather';
import { bindOverview } from './tsl-overview';
import { createWebGPUStimuli, createWebGPUTerritory, createWebGPUBeliefs } from './tsl-overlays';

export function createEnvUniforms(noise: Texture, placeholder: Texture,
                                 search = typeof location === 'undefined' ? '' : location.search) {
  return createSharedUniforms(noise,placeholder,biomeEffects(new URLSearchParams(search).has('biome') ? search : '?biome=all'));
}

export interface EnvView {
  target?: T.Vector3;
  frameHeight?: number;
  selectedId?: number | null;
  highlightTroopId?: number | null;
  subjects?: readonly number[];
  lens?: { x: number; y: number; r: number; w: number; focusY: number };
  layers?: { canopy: boolean; weather: boolean; fruit: boolean; territory: boolean };
  viewW?: number;
  viewH?: number;
  feed?: FeedSource;
}
export interface EnvOptions {
  scene: T.Scene;
  uniforms: SharedUniforms;
  world: World;
  field?: FieldEnv | null;
  container?: HTMLElement;
  view?: EnvView;
  ledger?: EnvLedger;
  /** Only when C1 FieldSwap reserves windowGpuBytes(win) before prepare and owns its fence. */
  fieldSwapOwnsWindows?: boolean;
  /** Only for a split pass with independently unblended motion. */
  unblendedWaterMotion?: boolean;
  sceneOutputs?: SceneOutputs;
  prepassOutputs?: (o: { normalWorld: Node<'vec3'>; roughness: Node<'float'> | number }) => Node;
  /** Optional initial tier hint for standalone callers/tests (default false = High). */
  smooth?: boolean;
}

// Reuse the WebGL2 capsule producer. Rasterize its bounded contact rectangles
// with the same max equation into a single samplerless R8 texture.
function updateStamp(win: EnvWindow, u: SharedUniforms, stamp: T.DataTexture, pixels: Uint8Array) {
  const mesh = win.vegetation.contacts.mesh, data = mesh.instanceMatrix.array;
  u.uContactRect.value.w = +(mesh.count > 0);
  if (!mesh.count) return;
  pixels.fill(0);
  for (let i=0;i<mesh.count;i++) {
    const j = i*16, x = data[j]/STAMP_STEP + STAMP_SIZE/2 - .5, z = data[j+1]/STAMP_STEP + STAMP_SIZE/2 - .5;
    const ax = data[j+2], az = data[j+3], r = data[j+4]/STAMP_STEP, h = data[j+5]/STAMP_STEP;
    const span = r+h;
    for (let b=Math.max(0,Math.ceil(z-span)); b<=z+span && b<STAMP_SIZE; b++) {
      for (let a=Math.max(0,Math.ceil(x-span)); a<=x+span && a<STAMP_SIZE; a++) {
        const along = Math.max(0,Math.abs((a-x)*ax+(b-z)*az)-h), across = (b-z)*ax-(a-x)*az;
        const alpha = 1-T.MathUtils.smoothstep((along*along+across*across)/(r*r),.04,1);
        const k = b*STAMP_SIZE+a;
        pixels[k] = Math.max(pixels[k],Math.round(alpha*255));
      }
    }
  }
  stamp.needsUpdate = true;
}

function keepClear(u: SharedUniforms, owner: Owner) {
  const bytes = new Uint8Array(FADE_CAPACITY*4);
  const fade = owner.own(new T.DataTexture(bytes,FADE_WIDTH,FADE_CAPACITY/FADE_WIDTH));
  u.uFade.value = fade;
  const candidates: KeepCandidate[] = Array.from({length:MAX_ACTORS},()=>({
    id:0,x:0,y:0,z:0,r:0,host:-1,hostTree:-1,visible:false,sx:0,sy:0,
  }));
  const targets: KeepTarget[] = Array.from({length:MAX_TARGETS},()=>({x:0,y:0,z:0,r:0,host:-1}));
  const ids = new Array<number>(MAX_TARGETS), none: number[] = [];
  const fallback = {x:0,y:0,z:0,r:.6,host:-1}, p = new T.Vector3(), dir = new T.Vector3();
  let last = -Infinity;
  return (frame: EnvFrame, poses: KineticSnapshot, view: EnvView, hf: number, reset: boolean) => {
    const camera = frame.camera, cam = camera.position, ortho = !!(camera as T.OrthographicCamera).isOrthographicCamera;
    let count = 0, bends = 0;
    for (let i=0;i<poses.count && count<MAX_ACTORS;i++) {
      const row = poses.rows[i];
      if (row.ageS>.3 || row.size<=0) continue;
      const v = candidates[count++], points = row.points;
      v.id=row.id; v.hostTree=row.hostTree; v.host=frame.win.vegetation.objOfTree(row.hostTree);
      v.x=points[6]; v.y=points[7]; v.z=points[8]; v.r=Math.max(.18,.56*row.size);
      p.set(v.x,v.y,v.z).applyMatrix4(frame.currVP);
      v.sx=p.x; v.sy=p.y; v.visible=Math.abs(p.x)<=1 && Math.abs(p.y)<=1 && p.z>=0 && p.z<=1;
      if (!ortho && !row.carried && bends<24 && Math.abs(v.x-cam.x)<32 && Math.abs(v.z-cam.z)<32) {
        u.uBend.value[bends++].set(points[24],points[26],.82*row.size,0);
      }
    }
    u.uBendCount.value = bends;
    fallback.x=frame.focusX; fallback.z=frame.focusZ;
    fallback.y=frame.win.terrain.walkable(frame.focusX,frame.focusZ)+.6;
    const subjects = view.subjects ?? none;
    const n = ortho && hf>=60 ? 0 : selectTargets(candidates,count,view.selectedId ?? null,subjects,
      ortho ? 0 : subjects.length,!ortho && hf<40,ortho ? null : fallback,targets,ids);
    camera.getWorldDirection(dir);
    const pxK = (ortho ? hf : 2/camera.projectionMatrix.elements[5])/Math.max(1,view.viewH ?? frame.height);
    const rNear = ortho ? 0 : nearRadius(cam.distanceTo(view.target ?? p.set(fallback.x,fallback.y,fallback.z)));
    if (reset || frame.elapsed-last >= 1/30-1e-7) {
      classify(frame.win.occ,targets,n,{cx:cam.x,cy:cam.y,cz:cam.z,fx:dir.x,fy:dir.y,fz:dir.z,
        ortho,pxK,near:ortho ? 0 : (camera as T.PerspectiveCamera).near},rNear);
      last=frame.elapsed;
    }
    smooth(frame.win.occ,reset ? 10 : frame.dt);
    if (reset) bytes.fill(0);
    if (writeFade(frame.win.occ,bytes) || reset) fade.needsUpdate=true;
    for(let i=0;i<n;i++) {
      const t=targets[i];
      u.uKeep.value[i].set(t.x,t.y,t.z,t.r);
    }
    u.uKeepN.value=n; u.uKeepView.value.set(dir.x,dir.y,dir.z,+ortho);
    u.uKeepMargin.value=MARGIN_IN*pxK; u.uNearR.value=rNear;
    u.uCutCam.value.copy(cam);
    if(!ortho && n) u.uCut.value.copy(u.uKeep.value[0]); else u.uCut.value.w=0;
    u.uNear.value.set(cam.x+dir.x*18,cam.z+dir.z*18,64,+!ortho);
    const lens=view.lens;
    if (lens && ortho && view.layers?.canopy !== false) u.uLens.value.set(lens.x,lens.y,lens.r*2,lens.w);
    else u.uLens.value.w=0;
    u.uLensK.value.set(frame.width/frame.height,lens?.focusY ?? 0,0,0);
  };
}

// Reverse-Z orthographic bias matrix matching shadows-csm.ts (u, v downward, reverse depth).
const _orthoUp = new T.Vector3(0, 1, 0), _orthoAlt = new T.Vector3(0, 0, 1), _orthoZero = new T.Vector3();
const _orthoDir = new T.Vector3(), _orthoOrient = new T.Matrix4(), _orthoOrientInv = new T.Matrix4();
const _orthoCenter = new T.Vector3();
const _orthoBias = new T.Matrix4().set(0.5, 0, 0, 0.5, 0, -0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1);

function fitOrthoShadow(target: T.Vector3, extent: number, mapSize: number, keyDir: T.Vector3, out: CascadeTransform) {
  const span = quantizeSpan(Math.max(4, extent * 2));
  const pitch = texelPitch(span, mapSize);
  _orthoDir.copy(keyDir).negate();
  _orthoOrient.lookAt(_orthoZero, _orthoDir, Math.abs(keyDir.y) > 0.999 ? _orthoAlt : _orthoUp);
  _orthoOrientInv.copy(_orthoOrient).invert();
  _orthoCenter.copy(target).applyMatrix4(_orthoOrientInv);
  const cx = snapTexel(_orthoCenter.x, span, mapSize);
  const cy = snapTexel(_orthoCenter.y, span, mapSize);
  const lightFar = Math.max(420, CSM_LIGHT_MARGIN + 120 + 2 * CSM_DEPTH_PAD);
  out.index = 0; out.mapSize = mapSize; out.span = span; out.pitch = pitch;
  out.lightNear = 0; out.lightFar = lightFar;
  out.center.set(cx, cy);
  out.keyDir.copy(keyDir);
  out.position.set(cx, cy, _orthoCenter.z + CSM_LIGHT_MARGIN + CSM_DEPTH_PAD).applyMatrix4(_orthoOrient);
  out.view.copy(_orthoOrient).setPosition(out.position).invert();
  const h = span / 2;
  out.projection.makeOrthographic(-h, h, h, -h, 0, lightFar, T.WebGPUCoordinateSystem, true);
  out.matrix.multiplyMatrices(_orthoBias, out.projection).multiply(out.view);
}

function scanMinGround(win: EnvWindow): number {
  const tex = win.terrain.heightTexture;
  const data = (tex.image as { data?: ArrayLike<number> } | null)?.data;
  if (!data || !data.length) return 0;
  const isHalf = tex.type === T.HalfFloatType;
  let minY = Infinity;
  for (let i = 0; i < data.length; i += 4) {
    const v = isHalf ? T.DataUtils.fromHalfFloat(data[i]) : data[i];
    if (Number.isFinite(v) && v < minY) minY = v;
  }
  return Number.isFinite(minY) ? minY : 0;
}

function makeDepthOwner(depthTexture: T.DepthTexture): T.RenderTarget {
  const img = depthTexture.image as { width: number; height: number };
  return new T.RenderTarget(img.width, img.height, {
    count: 0, depthBuffer: true, stencilBuffer: false, depthTexture, samples: 0, generateMipmaps: false,
  });
}

function attachDynamic3D(root: T.Node, seed: T.Texture, getLive: () => T.Texture, patched: WeakSet<object>) {
  (root as unknown as { traverse(cb: (n: unknown) => void): void }).traverse(n => {
    const texNode = n as { isTextureNode?: boolean; value?: unknown; getBase?(): { value?: unknown; onRenderUpdate?(fn: () => T.Texture): void }; onRenderUpdate?(fn: () => T.Texture): void } | null;
    if (!texNode?.isTextureNode) return;
    const base = typeof texNode.getBase === 'function' ? texNode.getBase() : texNode;
    if (base.value === seed && !patched.has(base)) {
      patched.add(base);
      base.onRenderUpdate?.(getLive);
    }
  });
}

interface E2BridgeState {
  readonly u: SharedUniforms;
  readonly sky: ReturnType<typeof createWebGPUSky>;
  readonly cloudSheet: CloudSheet;
  readonly cascadeUniforms: CascadeUniforms;
  readonly shadowSlots: ReturnType<typeof texture>[];
  readonly gtaoResultSlot: ReturnType<typeof texture>;
  readonly gtaoRawSlot: ReturnType<typeof texture>;
  readonly gtaoEnabled: Node<'float'>;
  readonly dummyShAtlas: T.Storage3DTexture;
  readonly shMin: Node<'vec3'>;
  readonly shReady: Node<'float'>;
  readonly isSmoothTier: () => boolean;
  readonly getShAtlas: () => T.Texture;
  readonly getFog: () => FroxelFog | null;
}

function lightingBridge(e2: E2BridgeState): LightBridge {
  const { u, sky, cloudSheet, cascadeUniforms, shadowSlots, gtaoResultSlot, gtaoRawSlot,
    gtaoEnabled, dummyShAtlas, shMin, shReady, isSmoothTier, getShAtlas, getFog } = e2;
  const { rig } = sky;
  const keyDir = uniform(u.uKeyDir.value);
  const keyRadiance = uniform(u.uKeyColor.value).rgb.mul(3.4);
  const strength = uniform(1).onRenderUpdate(() => rig.hemi.intensity);
  const top = uniform(rig.hemi.color).mul(strength), ground = uniform(rig.hemi.groundColor).mul(strength);
  const density = uniform(0).onRenderUpdate(() => rig.fog.near);
  const params = uniform(0).onRenderUpdate(() => rig.fog.far);
  const fogColorU = uniform(rig.fogColor);

  // Terrain-cover shadow fallback past the last cascade split (uses uGround only, never adds uHeight).
  const coverFallback = (p: V3) =>
    smoothstep(2, 17, p.y.sub(WATER_LEVEL)).oneMinus().mul(groundAt(u, p.xz).b).mul(-.65).add(1) as Node<'float'>;
  const csmHigh = keyVisibilityNode(
    shadowSlots as unknown as T.DepthTexture[], cascadeUniforms, keyDir, false, () => float(1), coverFallback);
  const csmSmooth = keyVisibilityNode(
    [shadowSlots[0]] as unknown as T.DepthTexture[], cascadeUniforms, keyDir, true, () => float(1), coverFallback);

  const gtaoProxy = {
    width: GTAO_WIDTH, height: GTAO_HEIGHT, result: gtaoResultSlot, raw: gtaoRawSlot,
  } as unknown as GtaoCompute;

  const skyIrradiance = (d: V3) => mix(ground, top, d.y.mul(.5).add(.5)) as V3;
  const shEval = irradianceEvaluator(dummyShAtlas, shMin, skyIrradiance);
  const patchedSh = new WeakSet<object>();

  const orthoAir = (p: V3) => {
    const depth = cameraViewMatrix.mul(vec4(p, 1)).z.negate().sub(params.floor()).max(0);
    const a = depth.mul(density).pow(2).negate().exp().oneMinus().clamp();
    return vec4(fogColorU.mul(a), a);
  };

  return {
    keyDir, keyRadiance,
    keyVisibility(p, n) {
      const csm = (isSmoothTier() ? csmSmooth : csmHigh)(p, n);
      return mix(float(1), csm, scalar(u.uShadowVis)).mul(cloudSheet.transmittance(p)) as Node<'float'>;
    },
    occlusion() {
      return occlusionNode(isSmoothTier() ? null : gtaoProxy, normalWorldGeometry, gtaoEnabled);
    },
    irradiance(p, worldDir) {
      const evaluated = shEval(p, worldDir);
      attachDynamic3D(evaluated, dummyShAtlas, getShAtlas, patchedSh);
      return mix(skyIrradiance(worldDir), evaluated, shReady) as V3;
    },
    reflection(r, roughness) {
      const glint = r.dot(keyDir).max(0).pow(mix(float(500), float(3), roughness));
      return mix(ground, top, r.y.mul(.5).add(.5)).add(keyRadiance.mul(glint).mul(roughness.oneMinus()));
    },
    air(p) {
      return Fn(() => {
        const activeFog = getFog();
        const fallback = orthoAir(p);
        if (!activeFog) return fallback;
        const volumetric = airEvaluator(activeFog)(p);
        return select(activeFog.uniforms.tail.y.greaterThan(.5), volumetric, fallback);
      })() as Node<'vec4'>;
    },
  };
}

export interface MountedEnvironment extends EnvPasses {
  readonly view: EnvView;
  readonly overview?: Overview;
  readonly sky: ReturnType<typeof createWebGPUSky>;
  /** Prebound, so the actor emitter always targets the active window. */
  ripple(x: number,z: number,strength: number): void;
  /** Binds a detached window's materials, so the scene can compile them before mount(). Idempotent. */
  prepare(win: EnvWindow): void;
  prepareSteps(win: EnvWindow): Generator<void, void, void>;
  /** Detached window bytes, excluding the kit paid once by E1. Stable across prepare/mount. */
  windowGpuBytes(win: EnvWindow): number;
  claimWindow(win: EnvWindow, row: string): void;
  retireHigh(): void;
  /** Call before lowering the shared ceiling. On false, retry after C1 retires the outgoing frame. */
  setTier(smooth: boolean): boolean;
  setPrepass(active: boolean): void;
}

export function createEnvPasses(options: EnvOptions): MountedEnvironment {
  const { scene, world, uniforms:u, field, container, sceneOutputs, prepassOutputs } = options;
  const rows = new Reservations(options.ledger);
  const owner = new EnvOwner(), history = owner.own(new EnvHistory());
  const windowMaps = seedWindowMaps(u,owner);
  const view = options.view ?? {}, keep = keepClear(u,owner);
  const pixels = new Uint8Array(STAMP_SIZE*STAMP_SIZE);
  const stamp = owner.own(new T.DataTexture(pixels,STAMP_SIZE,STAMP_SIZE,T.RedFormat));
  u.uContactStamp.value = stamp; stamp.needsUpdate = true;

  // E2 shared cloud sheet + 1-sample placeholder seeds for dynamic TextureNode bindings.
  const cloudSheet = new CloudSheet(world.seed);
  owner.own(cloudSheet.texture);
  const dummyDepths: T.DepthTexture[] = [];
  for (let i = 0; i < CSM_CASCADES; i++) {
    const d = owner.own(new T.DepthTexture(1, 1, T.FloatType));
    d.name = 'csm-dummy-' + i; d.minFilter = d.magFilter = T.NearestFilter;
    d.compareFunction = null; d.generateMipmaps = false;
    owner.own(makeDepthOwner(d));
    dummyDepths.push(d);
  }
  const makeDummyRgba = (name: string) => {
    const t = owner.own(new T.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, T.RGBAFormat));
    t.name = name; t.minFilter = t.magFilter = T.NearestFilter; t.generateMipmaps = false; t.needsUpdate = true;
    return t;
  };
  const dummyGtaoResult = makeDummyRgba('gtao-dummy-res');
  const dummyGtaoRaw = makeDummyRgba('gtao-dummy-raw');
  const dummyShAtlas = owner.own(new T.Storage3DTexture(1, 1, 1));
  dummyShAtlas.name = 'sh-dummy'; dummyShAtlas.type = T.HalfFloatType; dummyShAtlas.format = T.RGBAFormat;
  dummyShAtlas.minFilter = dummyShAtlas.magFilter = T.LinearFilter; dummyShAtlas.generateMipmaps = false;
  dummyShAtlas.wrapS = dummyShAtlas.wrapT = dummyShAtlas.wrapR = T.ClampToEdgeWrapping;

  const sky = createWebGPUSky(scene,u,owner,rows,cloudSheet), { rig } = sky;

  // E2 lighting subsystems state (all scratch objects preallocated for zero-GC frames).
  const cascadeFitter = new CascadeFitter();
  const staticCache = new StaticCascadeCache();
  const cascadeUniforms = new CascadeUniforms();
  const orthoTransform = createTransform(0);
  const orthoPlan = createSplitPlan();
  const fitInput: { camera: T.Camera & { near: number; far: number }; keyDir: T.Vector3; reversedDepth: boolean; single: boolean } = {
    camera: new T.PerspectiveCamera(), keyDir: u.uKeyDir.value, reversedDepth: true, single: false,
  };
  const cacheInput: { fit: typeof cascadeFitter.fits[1]; keyDir: T.Vector3; epoch: number; cut: boolean; staticVersion: number } = {
    fit: cascadeFitter.fits[1], keyDir: u.uKeyDir.value, epoch: 0, cut: true, staticVersion: 0,
  };
  const cascadeStep: CascadeStep = { draw: false, redrawStatic: false, restore: false, group: 'all' };
  const usedTransforms: (CascadeTransform | null)[] = [null, null, null];
  const drawnCascades = [false, false, false];
  const lastShadowKeyDir = new T.Vector3(0, 1, 0);

  let tierSmooth = options.smooth ?? false;
  let shadowTier: 'none' | 'smooth' | 'high' = 'none';
  let activeShadowMaps: T.DepthTexture[] = [];
  let shadowTargets: T.RenderTarget[] = [];
  let shadowCacheTex: T.DepthTexture | null = null;
  let staticVersion = 0;

  const shadowSlots = dummyDepths.map((seed, i) => {
    const slot = texture(seed);
    slot.onRenderUpdate(() => activeShadowMaps[i] ?? seed);
    return slot;
  });

  let gtao: GtaoCompute | null = null;
  let gtaoDepthRef: T.DepthTexture | null = null;
  let gtaoNormalsRef: T.Texture | null = null;
  let gtaoPhase = 0;
  const gtaoEnabled = uniform(0);
  const gtaoResultSlot = texture(dummyGtaoResult);
  gtaoResultSlot.onRenderUpdate(() => gtao?.result ?? dummyGtaoResult);
  const gtaoRawSlot = texture(dummyGtaoRaw);
  gtaoRawSlot.onRenderUpdate(() => gtao?.raw ?? dummyGtaoRaw);
  const gtaoDepthIn = texture(dummyDepths[0]);
  gtaoDepthIn.onRenderUpdate(() => gtaoDepthRef ?? dummyDepths[0]);
  const gtaoNormalsIn = texture(dummyGtaoResult);
  gtaoNormalsIn.onRenderUpdate(() => gtaoNormalsRef ?? dummyGtaoResult);

  let sh: ShVolumeGPU | null = null;
  let shTier: 'none' | 'smooth' | 'high' = 'none';
  const shMin = uniform(new T.Vector3());
  const shReady = uniform(0);
  const gridFrame: GridFrame = { originX: 0, originZ: 0, minGround: 0 };
  const probeLight: ProbeLight = {
    zenith: new T.Color(), horizon: new T.Color(), keyRadiance: new T.Color(), keyDir: new T.Vector3(0, 1, 0),
    leafAlbedo: new T.Color(.10, .17, .05), earthAlbedo: new T.Color(.14, .10, .06), wet: 0,
  };
  let activeMinGround = 0;

  let fogObj: FroxelFog | null = null;
  let fogTier: 'none' | 'smooth' | 'high' = 'none';
  const fogCam = new T.PerspectiveCamera();
  const prevCamPos = new T.Vector3();
  const fogFrame: {
    camera: T.PerspectiveCamera; previousViewProjection: T.Matrix4; serial: number; elapsed: number;
    hourEAT: number; humidity: number; rain: number; wind: number; windDir: T.Vector2;
    keyDir: T.Vector3; keyRadiance: T.Color; ambient: T.Color; moonDir: T.Vector3; moonRadiance: T.Color;
    flash: T.Color; clearance: boolean; reset: boolean; cut: boolean; speed: number;
  } = {
    camera: fogCam, previousViewProjection: new T.Matrix4(), serial: 0, elapsed: 0,
    hourEAT: 12, humidity: .8, rain: 0, wind: 0, windDir: new T.Vector2(1, 0),
    keyDir: new T.Vector3(0, 1, 0), keyRadiance: new T.Color(), ambient: new T.Color(),
    moonDir: new T.Vector3(0, -1, 0), moonRadiance: new T.Color(), flash: new T.Color(),
    clearance: true, reset: true, cut: true, speed: 0,
  };

  const light = lightingBridge({
    u, sky, cloudSheet, cascadeUniforms, shadowSlots, gtaoResultSlot, gtaoRawSlot,
    gtaoEnabled, dummyShAtlas, shMin, shReady,
    isSmoothTier: () => tierSmooth,
    getShAtlas: () => sh?.atlas ?? dummyShAtlas,
    getFog: () => fogObj,
  });

  const shSites: ShSiteNodes = {
    ground: xz => heightAt(u, xz),
    cover: xz => groundAt(u, xz).b,
    visibility: p => select(
      cascadeUniforms.params[2].w.greaterThan(.5),
      pcssCascade(shadowSlots[2] as unknown as T.DepthTexture, cascadeUniforms, 2, p, vec3(0, 1, 0), light.keyDir, true),
      pcssCascade(shadowSlots[0] as unknown as T.DepthTexture, cascadeUniforms, 0, p, vec3(0, 1, 0), light.keyDir, true),
    ) as Node<'float'>,
  };
  const makeFogSites = (smoothFog: boolean): FogSiteNodes => ({
    ground: xz => heightAt(u, xz),
    valley: xz => groundAt(u, xz).a,
    visibility: p => mix(
      float(1),
      cascadeVisibility(
        (smoothFog ? [shadowSlots[0]] : shadowSlots) as unknown as T.DepthTexture[],
        cascadeUniforms, p, vec3(0, 1, 0), light.keyDir, smoothFog,
      ),
      scalar(u.uShadowVis),
    ) as Node<'float'>,
    cloud: p => cloudSheet.transmittance(p),
  });

  const envLightContext: EnvLightContext = {
    bridge: light,
    cloud: p => cloudSheet.transmittance(p),
    smooth: () => tierSmooth,
    shReady,
  };
  history.light = envLightContext;

  // Lambert sky/ground irradiance with a broad sky reflection for rough
  // materials. These are the live rig colours, including twilight and rain.
  const lambert = uniform(0).onRenderUpdate(()=>rig.hemi.intensity/Math.PI);
  const ambient = uniform(0).onRenderUpdate(()=>scene.environmentIntensity);
  history.strategy = {
    sky:uniform(rig.hemi.color).mul(lambert).add(ambient.mul(1.32)),
    floor:uniform(rig.hemi.groundColor).mul(lambert).add(ambient.mul(.58)),
    reflection:ambient.mul(.055).mul(smoothstep(-.15,.18,scalar(u.uSunY))),
    flash:uniform(rig.flash.color).mul(uniform(0).onRenderUpdate(()=>rig.flash.intensity/Math.PI)),
    visibility:light.keyVisibility,
  };
  const makeSceneFogNode = () => Fn(() => {
    const a = light.air(positionWorld).toVar();
    return vec4(output.rgb.mul(a.a.oneMinus()).add(a.rgb), output.a);
  })();

  function disposeShadows() {
    for (const rt of shadowTargets) rt.dispose();
    for (const m of activeShadowMaps) m.dispose();
    shadowCacheTex?.dispose();
    shadowTargets = []; activeShadowMaps = []; shadowCacheTex = null;
    staticCache.invalidate();
    shadowTier = 'none';
  }
  function allocateShadows(smoothMode: boolean) {
    disposeShadows();
    const { maps, cache } = createShadowTextures(smoothMode);
    activeShadowMaps = maps;
    shadowCacheTex = cache;
    shadowTargets = maps.map(makeDepthOwner);
    if (cache) shadowTargets.push(makeDepthOwner(cache));
    if (options.ledger?.own) {
      for (const m of maps) options.ledger.own('env:shadow-map', 'env', m);
      if (cache) options.ledger.own('env:shadow-map', 'env', cache);
    }
    shadowTier = smoothMode ? 'smooth' : 'high';
  }
  function disposeGtao() {
    if (!gtao) return;
    gtao.dispose();
    gtao = null;
    gtaoEnabled.value = 0;
    rows.release('env:gtao');
  }
  function disposeSh() {
    if (!sh) return;
    sh.dispose();
    sh = null;
    shTier = 'none';
    shReady.value = 0;
    rows.release('env:sh-gi');
  }
  function disposeFog() {
    if (!fogObj) return;
    fogObj.uniforms.tail.value.y = 0;
    fogObj.dispose();
    // Shrink retired integrated volume descriptor so any already-built material
    // from the previous tier never re-allocates the old 3D volume on Smooth.
    fogObj.integrated.image = { width: 1, height: 1, depth: 1 };
    fogObj.integrated.needsUpdate = true;
    fogObj = null;
    fogTier = 'none';
    rows.release('env:froxel-fog');
  }
  const root = new T.Group(), windowGroup = new T.Group(), tile = new T.Group();
  root.add(windowGroup,tile); scene.add(root);
  const territory = createWebGPUTerritory(u,owner), markers = createWebGPUStimuli(owner);
  root.add(territory.curtains,markers.group);
  const fruit = field ? createFruitLayer(world,owner,u.uFieldFruit) : null;
  const overview = field && container ? owner.own(createOverview(world,field.river,u,owner,container)) : undefined;
  if (overview) { bindOverview(overview.group,u,history,owner); root.add(overview.group); }
  if (fruit) { bindOverview(fruit.mesh,u,history,owner); root.add(fruit.mesh); }
  const position = (id: number,out: T.Vector3) => view.feed?.getPosition(id,out) ?? false;
  const beliefs = container ? owner.own(createWebGPUBeliefs(world,owner,container,position)) : undefined;
  if (beliefs) root.add(beliefs.mesh);
  const terrainTile = field?.vegetationKit.near;
  if (terrainTile) tile.add(...terrainTile.meshes,terrainTile.litter);
  if (options.ledger) {
    // Static primitives include the entire pooled stimulus library, even on
    // frames with no markers. Territory builds and replaces strips lazily.
    const shared = new GpuInventory();
    for (const tex of owner.maps) shared.texture(tex);
    for (const g of owner.geometries) if (g !== rig.sky.geometry) shared.geometry(g);
    shared.texture(u.uNoise.value); shared.texture(history.map);
    if (overview) shared.tree(overview.group);
    if (fruit) shared.tree(fruit.mesh);
    if (beliefs) shared.tree(beliefs.mesh);
    // A detached compile can reach keyVisibility before the first setTier/begin().
    if (!rows.reserve('env:shared',shared.bytes) || !rows.reserve('env:shadow-map',shadowBytes(true))) {
      scene.remove(root); owner.dispose(); rows.dispose();
      throw new RangeError('Environment GPU budget refused shared resources');
    }
    shared.claim(options.ledger,'env:shared');
    allocateShadows(true);
    territory.curtains.addEventListener('childadded', ({child}) => {
      const strip = new GpuInventory();
      strip.tree(child);
      rows.require('env:territory:'+child.id,strip.bytes);
      strip.claim(options.ledger,'env:territory:'+child.id);
    });
    territory.curtains.addEventListener('childremoved', ({child}) => rows.release('env:territory:'+child.id));
  }
  const target = new T.Vector3();
  let active: EnvWindow | undefined, epoch = -1, lastShEpoch = -1, shEpochKey = 0, started = -1, computed = -1, finished = -1;
  let state: LegacyFrame, reset = true, swapped = true, hf = 0, perspective = false, last = -Infinity;
  let weather: ReturnType<typeof createWebGPUWeather> | undefined;
  let syncWater: () => void;
  // Keep separate materials so the renderer can cache both pipelines. A
  // mutable mrtNode on the colour material would reuse the first pipeline.
  const passes: { mesh: T.Mesh; color: T.MeshStandardNodeMaterial; pre: T.MeshBasicNodeMaterial }[] = [];
  function register(root: T.Object3D, resources: Owner) {
    if (!prepassOutputs) return;
    root.traverse(o=>{
      if (!(o instanceof T.Mesh) || o.userData.shadowOnly) return;
      const color = o.material;
      if (!(color instanceof T.MeshStandardNodeMaterial) || color.transparent) return;
      const pre = resources.own(new T.MeshBasicNodeMaterial({
        side: color.side, vertexColors: color.vertexColors, alphaTest: color.alphaTest, opacity: color.opacity, fog: false, toneMapped: false,
      }));
      pre.positionNode = color.positionNode;
      pre.colorNode = color.colorNode;
      pre.alphaTestNode = color.alphaTestNode;
      pre.opacityNode = color.opacityNode;
      pre.mrtNode = prepassOutputs({
        normalWorld: surfaceNormals.get(color) ?? normalWorldGeometry,
        roughness: color.roughnessNode as T.Node<'float'> ?? color.roughness,
      }) as T.MRTNode;
      passes.push({mesh:o,color,pre});
    });
  }
  let tilePasses = 0;
  const originalFog = scene.fogNode;
  const feed: FeedSource = {
    getPosition: position,
    drawnAct: (id,out) => view.feed?.drawnAct?.(id,out) ?? false,
    keptProxies: () => currentPoses,
  };
  let currentPoses: KineticSnapshot | undefined;
  const defaults = {weather:true,canopy:true,fruit:true,territory:false};
  const roots = (win: EnvWindow) => [win.terrain.group,win.vegetation.group,win.water.mesh];
  const prepared = new WeakMap<EnvWindow,WaterSync>();
  const installing = new WeakMap<EnvWindow,Generator<void,void,void>>();
  interface WindowCost {
    name: string; inventory: GpuInventory; release?: () => void;
  }
  const windows = new WeakMap<EnvWindow,WindowCost>();
  const foliage = new Set<FoliageTier>();
  let kit: GpuInventory | undefined, nextId = 0;

  function chargeFoliage(maps: Set<T.Texture>, name: string) {
    const added: FoliageTier[] = [];
    function release() {
      for (const tier of added) {
        foliage.delete(tier);
        tier.release();
      }
    }
    for (const tex of maps) {
      const tier = new FoliageTier(tex,name+':leaf:'+tex.id,rows);
      if (!tier.set(true)) {
        release();
        throw new RangeError('Environment GPU budget refused base foliage');
      }
      added.push(tier); foliage.add(tier);
    }
    return release;
  }

  function describeWindow(win: EnvWindow): WindowCost {
    const cached = windows.get(win);
    if (cached) return cached;
    if (field && !kit) {
      const inventory = fieldInventory(field);
      if (options.ledger) {
        rows.require('env:field-kit',inventory.bytes);
        inventory.claim(options.ledger,'env:field-kit');
        try { chargeFoliage(inventory.foliage,'env:field-kit'); }
        catch (error) { rows.release('env:field-kit'); throw error; }
      }
      kit = inventory;
    }
    const inventory = windowInventory(win,kit,!!options.ledger);
    const data = {name:'env:win:'+(++nextId),inventory};
    windows.set(win,data);
    return data;
  }

  function reserveWindow(win: EnvWindow) {
    const data = describeWindow(win);
    if (data.release || !options.ledger) return;
    const {name,inventory} = data;
    const external = field && options.fieldSwapOwnsWindows;
    if (!external) {
      rows.require(name,inventory.bytes);
      inventory.claim(options.ledger,name);
    }
    try {
      const releaseMaps = chargeFoliage(inventory.foliage,name);
      const release = () => {
        if (data.release !== release) return;
        releaseMaps();
        if (!external) rows.release(name);
        data.release = undefined;
      };
      data.release = release;
      win.owner.own({dispose:release});
    } catch (error) {
      if (!external) rows.release(name);
      throw error;
    }
  }

  function retireHigh() {
    // On downgrade retire ALL promoted resources before requesting any
    // replacement. After a cap drop, retaining even one can prevent the
    // others from ever fitting. C1 keeps their bytes until the GPU fence.
    if (shadowTier === 'high') {
      disposeShadows();
      rows.release('env:shadow-map');
    }
    disposeGtao();
    if (shTier === 'high') disposeSh();
    if (fogTier === 'high') disposeFog();
    for (const tier of foliage) tier.retireHigh();
  }

  function setTier(smoothMode: boolean) {
    tierSmooth = smoothMode;
    const wanted: 'smooth' | 'high' = smoothMode ? 'smooth' : 'high';
    if (smoothMode) {
      retireHigh();
      // Smooth allocates 0 B for GTAO; ensure shadow, SH GI, and Smooth froxels fit.
      if (shadowTier !== 'smooth') {
        if (!rows.reserve('env:shadow-map', shadowBytes(true))) return false;
        allocateShadows(true);
      }
      if (shTier !== 'smooth') {
        if (!rows.reserve('env:sh-gi', shBytes(true))) return false;
        sh = new ShVolumeGPU(shSites, SH_BUDGET_SMOOTH);
        shTier = 'smooth';
        shReady.value = 0;
        options.ledger?.own?.('env:sh-gi', 'env', sh.atlas);
      }
      if (fogTier !== 'smooth') {
        if (!rows.reserve('env:froxel-fog', froxelBytes(true))) return false;
        fogObj = new FroxelFog(makeFogSites(true), true);
        fogTier = 'smooth';
        options.ledger?.own?.('env:froxel-fog', 'env', ...fogObj.volumes);
        if (active) scene.fogNode = makeSceneFogNode();
      }
      for (const tier of foliage) if (!tier.set(true)) return false;
      return true;
    }

    // High tier upgrade: retain working Smooth resources if any High reservation is refused.
    const hadSmoothShadows = shadowTier === 'smooth';
    const hadSmoothSh = shTier === 'smooth';
    const hadSmoothFog = fogTier === 'smooth';
    let upgradedShadow = false, upgradedGtao = false, upgradedSh = false, upgradedFog = false;
    const rollbackHigh = () => {
      if (upgradedFog) {
        disposeFog();
        if (hadSmoothFog && rows.reserve('env:froxel-fog', froxelBytes(true))) {
          fogObj = new FroxelFog(makeFogSites(true), true);
          fogTier = 'smooth';
          options.ledger?.own?.('env:froxel-fog', 'env', ...fogObj.volumes);
          if (active) scene.fogNode = makeSceneFogNode();
        }
      }
      if (upgradedSh) {
        disposeSh();
        if (hadSmoothSh && rows.reserve('env:sh-gi', shBytes(true))) {
          sh = new ShVolumeGPU(shSites, SH_BUDGET_SMOOTH);
          shTier = 'smooth';
          shReady.value = 0;
          options.ledger?.own?.('env:sh-gi', 'env', sh.atlas);
        }
      }
      if (upgradedGtao) disposeGtao();
      if (upgradedShadow) {
        disposeShadows();
        if (hadSmoothShadows && rows.reserve('env:shadow-map', shadowBytes(true))) allocateShadows(true);
        else rows.release('env:shadow-map');
      }
    };

    if (shadowTier !== wanted) {
      if (!rows.reserve('env:shadow-map', shadowBytes(false))) {
        if (hadSmoothShadows) {
          tierSmooth = true;
          return true;
        }
        return false;
      }
      allocateShadows(false);
      upgradedShadow = true;
    }
    if (!gtao) {
      if (!rows.reserve('env:gtao', gtaoBytes(false))) {
        rollbackHigh();
        if (hadSmoothShadows) { tierSmooth = true; return true; }
        return false;
      }
      gtao = new GtaoCompute({
        depth: gtaoDepthIn as unknown as T.DepthTexture,
        normals: gtaoNormalsIn as unknown as T.Texture,
        normalEncoding: 'oct',
      });
      options.ledger?.own?.('env:gtao', 'env', gtao.raw, gtao.result);
      upgradedGtao = true;
    }
    if (shTier !== wanted) {
      const prevSh = sh, prevShTier = shTier;
      if (!rows.reserve('env:sh-gi', shBytes(false))) {
        rollbackHigh();
        if (hadSmoothShadows) { tierSmooth = true; return true; }
        return false;
      }
      prevSh?.dispose();
      sh = new ShVolumeGPU(shSites, SH_BUDGET_HIGH);
      shTier = 'high';
      shReady.value = 0;
      options.ledger?.own?.('env:sh-gi', 'env', sh.atlas);
      upgradedSh = prevShTier !== 'high';
    }
    if (fogTier !== wanted) {
      const prevFog = fogObj, prevFogTier = fogTier;
      if (!rows.reserve('env:froxel-fog', froxelBytes(false))) {
        rollbackHigh();
        if (hadSmoothShadows) { tierSmooth = true; return true; }
        return false;
      }
      if (prevFog) {
        prevFog.uniforms.tail.value.y = 0;
        prevFog.dispose();
        prevFog.integrated.image = { width: 1, height: 1, depth: 1 };
        prevFog.integrated.needsUpdate = true;
      }
      fogObj = new FroxelFog(makeFogSites(false), false);
      fogTier = 'high';
      options.ledger?.own?.('env:froxel-fog', 'env', ...fogObj.volumes);
      if (active) scene.fogNode = makeSceneFogNode();
      upgradedFog = prevFogTier !== 'high';
    }
    for (const tier of foliage) if (!tier.set(false)) return false;
    return true;
  }

  function* install(win: EnvWindow) {
    reserveWindow(win);
    yield;
    if (options.ledger) yield* packKnees(win);
    for (const tex of [win.terrain.groundTexture,win.terrain.heightTexture]) {
      tex.minFilter=tex.magFilter=T.NearestFilter;
      tex.generateMipmaps=false;
    }
    const maps = windowMaps(win);
    yield;
    yield* installSurfaces(win,maps,history,sceneOutputs);
    const sync = yield* bindWaterSteps(win.water,maps,win.owner,sceneOutputs,options.unblendedWaterMotion,envLightContext);
    prepared.set(win,sync);
    // The first window binds before adoption, later windows after reservation.
    rows.claim(describeWindow(win).name,sync.records);
  }

  // One cursor per window, even if mount takes over a partially prepared
  // window. A refused reservation may be retried after the outgoing fence.
  function* prepareSteps(win: EnvWindow): Generator<void,void,void> {
    if (prepared.has(win)) { reserveWindow(win); return; }
    let cursor = installing.get(win);
    if (!cursor) installing.set(win,cursor=install(win));
    while (true) {
      try {
        if (cursor.next().done) { installing.delete(win); return; }
      } catch (error) {
        installing.delete(win);
        throw error;
      }
      yield;
    }
  }

  function prepare(win: EnvWindow) {
    for (const _ of prepareSteps(win)) { /* synchronous adoption */ }
    return prepared.get(win)!;
  }
  function check(f: EnvFrame) {
    if (f.win!==active || f.epoch!==epoch) throw Error('Stale environment epoch');
  }
  return {
    view, sky, light, overview, setTier, retireHigh,
    windowGpuBytes: win => describeWindow(win).inventory.bytes,
    claimWindow(win,row) {
      const cost = describeWindow(win);
      cost.name = row;
      cost.inventory.claim(options.ledger,row);
      const sync = prepared.get(win);
      if (sync) rows.claim(row,sync.records);
    },
    ripple(x,z,strength) { active?.water.ripple(x,z,strength,u.uTime.value); },
    prepareSteps,
    prepare(win) { prepare(win); },
    mount(win,nextEpoch) {
      if (active === win && epoch === nextEpoch) return;
      if (active && nextEpoch<=epoch) throw Error('Window epoch must increase');
      const sync = prepare(win);
      const {terrain,vegetation}=win;
      u.uOrigin.value.set(...win.origin);
      u.uGround.value=terrain.groundTexture;
      u.uHeight.value=terrain.heightTexture;
      if (!active) {
        const weatherOwner = new EnvOwner();
        weather=createWebGPUWeather(u,vegetation.shaftSites,world.seed,weatherOwner);
        const particles = new GpuInventory();
        particles.tree(weather.group);
        for (const tex of weatherOwner.maps) particles.texture(tex);
        if (!rows.reserve('env:weather',particles.bytes)) {
          weatherOwner.dispose();
          throw new RangeError('Environment GPU budget refused weather');
        }
        particles.claim(options.ledger,'env:weather');
        owner.own(weatherOwner);
        weather.setLitRain(true,rig);
        root.add(weather.group);
        tile.traverse(o=>{
          if (o instanceof T.Mesh) o.material=surfaceMaterial(o,o.material,u,history,owner,sceneOutputs);
        });
        register(tile,owner);
        tilePasses=passes.length;
        scene.fogNode=makeSceneFogNode();
      } else weather!.setShafts(vegetation.shaftSites);
      syncWater=sync;
      if (active) {
        active.vegetation.beginDynamics(started,0,0,0,true);
        windowGroup.remove(...roots(active));
        if (active!==win) windows.get(active)?.release?.();
      }
      windowGroup.add(...roots(win));
      passes.length=tilePasses;
      register(terrain.group,win.owner); register(vegetation.group,win.owner);
      active=win; epoch=nextEpoch; swapped=true;
      activeMinGround=scanMinGround(win);
      staticVersion++;
      staticCache.invalidate();
      started=computed=finished=-1;
    },
    setPrepass(enabled) {
      for (const pass of passes) pass.mesh.material=enabled ? pass.pre : pass.color;
    },
    begin(frame,loads) {
      check(frame);
      if (loads.serial!==frame.serial || loads.count>MAX_ACTORS) throw Error('Invalid same-frame supports');
      if (started===frame.serial) return;
      if (!setTier(frame.smooth)) throw new RangeError('Environment GPU tier awaits retirement');
      const { win, camera, env, elapsed, dt }=frame;
      const layers=view.layers ?? defaults;
      reset=swapped || frame.cut || frame.resetHistory || elapsed<last;
      started=frame.serial; computed=finished=-1;
      win.vegetation.beginDynamics(started,frame.focusX,frame.focusZ,frame.simRate,reset);
      u.uTime.value=elapsed; u.uWet.value=env.wet; u.uRain.value=layers.weather ? env.rain : 0;
      u.uWind.value=env.wind*(frame.reducedMotion ? .3 : 1); u.uWindDir.value.copy(env.windDir);
      perspective=!!(camera as T.PerspectiveCamera).isPerspectiveCamera;
      if (view.target) target.copy(view.target);
      else target.set(frame.focusX,win.terrain.walkable(frame.focusX,frame.focusZ)+.6,frame.focusZ);
      hf=view.frameHeight ?? (perspective ? camera.position.distanceTo(target) : 1)*2/camera.projectionMatrix.elements[5];
      const viewH=view.viewH ?? frame.height, viewW=view.viewW ?? frame.width;
      state={camera,dt,elapsed,target,env,mode:perspective?'close':'rts',quality:frame.smooth?'medium':'high',
        weatherLayer:layers.weather,pixelWorld:(perspective ? 2/camera.projectionMatrix.elements[5] : hf)/viewH};
      const weight=overview ? overviewWeight(hf,perspective) : 0;
      rig.setOverviewWeight(weight);
      sky.update(state,perspective);
      cloudSheet.update(dt,env.windDir,u.uWind.value,env.cloud,env.daylight,u.uKeyDir.value);
      u.uCloudAmt.value=env.cloud*env.daylight;
      // Keep the shared key shadow camera fitted for culler.update, and fit
      // E2 reverse-Z cascades from this frame's unjittered camera.
      const singleCascade = frame.smooth || !perspective || frame.farRTS || activeShadowMaps.length < CSM_CASCADES;
      if (perspective) {
        const slice = rig.keySource === 'moon' ? 32 : 26+16*T.MathUtils.smoothstep(u.uKeyDir.value.y,.1,.28);
        rig.followShadowFitted(camera,target,slice,win.terrain.height);
        const cam = camera as T.PerspectiveCamera & { _reversedDepth?: boolean; reversedDepth?: boolean };
        fitInput.camera = cam;
        fitInput.keyDir = u.uKeyDir.value;
        fitInput.reversedDepth = cam._reversedDepth === true || cam.reversedDepth === true;
        fitInput.single = singleCascade;
        const fits = cascadeFitter.fit(fitInput as FitInput);
        for (let i = 0; i < CSM_CASCADES; i++) usedTransforms[i] = fits[i].empty ? null : fits[i];
        // Save unjittered perspective camera matrices for FroxelFog (before scene-webgpu jitters projection).
        fogCam.near = cam.near; fogCam.far = cam.far;
        fogCam.matrixWorld.copy(cam.matrixWorld);
        fogCam.matrixWorldInverse.copy(cam.matrixWorldInverse);
        fogCam.projectionMatrix.copy(cam.projectionMatrix);
        fogCam.projectionMatrixInverse.copy(cam.projectionMatrixInverse);
      } else {
        const extent = Math.min(170,hf*viewW/viewH*.62);
        rig.followShadow(target,extent);
        const mapSize = activeShadowMaps[0] ? (activeShadowMaps[0].image as { width: number }).width : CSM_MAP_SMOOTH;
        fitOrthoShadow(target,extent,mapSize,u.uKeyDir.value,orthoTransform);
        const camDist = camera.position.distanceTo(target);
        orthoPlan.active = 1;
        orthoPlan.near[0] = Math.max(.1,camDist-extent-60);
        orthoPlan.far[0] = camDist+extent+60;
        orthoPlan.fitNear[0] = orthoPlan.near[0];
        orthoPlan.fitFar[0] = orthoPlan.far[0];
        orthoPlan.breaks[0] = 1;
        usedTransforms[0] = orthoTransform; usedTransforms[1] = null; usedTransforms[2] = null;
      }
      if (reset) staticCache.invalidate();
      win.terrain.update();
      win.vegetation.setQuality(state.quality);
      win.culler.update(camera,rig.key,perspective,hf,true);
      win.water.envBoost.value=.45/Math.max(.02,scene.environmentIntensity);
      win.water.perspective.value=+perspective;
      if (win.vegetation.canopy.visible !== layers.canopy) {
        win.vegetation.canopy.visible = layers.canopy;
        staticVersion++;
      }
      win.vegetation.update(world,state.quality,env.daylight,perspective,{camera,viewH,on:layers.fruit});
      weather!.update(state);
      u.uCloudOffset.value.copy(cloudSheet.offset.value);
      territory.update(world,dt,elapsed,layers.territory,view.highlightTroopId ?? null,env.daylight,win.terrain.height);
      markers.update(world,elapsed,win.terrain.walkable);
      windowGroup.visible=!field || weight<1;
      tile.visible=windowGroup.visible && perspective;
      overview?.setHole(...win.origin,windowGroup.visible ? FIELD_RING_OUTER : 0);
      overview?.update(world,{camera,dt,weight,viewW,viewH,selectedId:view.selectedId ?? null,highlightTroopId:view.highlightTroopId ?? null});
      fruit?.update(world,{camera,viewW,viewH,on:layers.fruit,hf,perspective,daylight:env.daylight});
      beliefs?.update(world,{camera,viewW,viewH,on:layers.fruit,mode:state.mode,dt,selectedId:view.selectedId ?? null});
    },
    compute(_gpu,frame,poses) {
      check(frame);
      if (started!==frame.serial || poses.serial!==started) throw Error('Stale environment poses');
      if (computed===started) return;
      keep(frame,poses,view,hf,reset);
      currentPoses=poses;
      try { frame.win.vegetation.updateFeeding(world,feed,target,frame.dt,frame.reducedMotion); }
      finally { currentPoses=undefined; }
      updateStamp(frame.win,u,stamp,pixels);
      const { water }=poses;
      if (!reset && frame.simRate<=180) for (let i=0;i<Math.min(water.count,MAX_WATER);i++) {
        const j=8*i, d=water.data;
        frame.win.water.ripple(d[j],d[j+1],Math.abs(d[j+6])*12,frame.elapsed);
      }
      syncWater();
      history.upload(u,frame.currVP,reset);
      computed=started;
    },
    shadows(gpu,frame,drawCasters) {
      check(frame);
      const single = frame.smooth || !perspective || frame.farRTS || activeShadowMaps.length < CSM_CASCADES;
      const plan = perspective ? cascadeFitter.plan : orthoPlan;
      const keyDot = Math.min(1, Math.max(-1, lastShadowKeyDir.dot(u.uKeyDir.value)));
      const keyDrifted = Math.acos(keyDot) * 180 / Math.PI >= CSM_KEY_DRIFT_DEG;
      const invalidated = reset || frame.cut || frame.resetHistory || swapped || keyDrifted;
      if (invalidated) lastShadowKeyDir.copy(u.uKeyDir.value);
      drawnCascades[0] = drawnCascades[1] = drawnCascades[2] = false;
      for (let i = 0; i < plan.active; i++) {
        if (i === 1 && !single) {
          cacheInput.fit = cascadeFitter.fits[1];
          cacheInput.keyDir = u.uKeyDir.value;
          cacheInput.epoch = epoch;
          cacheInput.cut = invalidated;
          cacheInput.staticVersion = staticVersion;
          const dirty = staticCache.dirty(cacheInput as CacheInput);
          scheduleCascade(1, frame.serial, invalidated, dirty, false, cascadeStep);
          if (cascadeStep.redrawStatic) {
            drawCasters(1, 'static');
            staticCache.store(cacheInput as CacheInput);
          }
          if (cascadeStep.restore && shadowCacheTex && activeShadowMaps[1] &&
              typeof (gpu as { copyTextureToTexture?: unknown } | null)?.copyTextureToTexture === 'function') {
            restoreStaticDepth(gpu, shadowCacheTex, activeShadowMaps[1]);
          }
          usedTransforms[1] = staticCache.valid ? staticCache.rendered : cascadeFitter.fits[1];
          if (cascadeStep.draw) {
            drawCasters(1, cascadeStep.group);
            drawnCascades[1] = true;
          }
        } else {
          scheduleCascade(i, frame.serial, invalidated, false, single, cascadeStep);
          if (cascadeStep.draw) {
            drawCasters(i, cascadeStep.group);
            drawnCascades[i] = true;
          }
        }
      }
      cascadeUniforms.update(usedTransforms, frame.camera, plan, drawnCascades);
    },
    lighting(gpu,frame,rt) {
      check(frame);
      if (typeof (gpu as { render?: unknown } | null)?.render === 'function') sky.refresh(gpu,state,frame.cut);
      if (gtao && !frame.smooth && perspective && rt?.depth && rt?.motionDepth) {
        gtaoDepthRef = rt.depth as T.DepthTexture;
        gtaoNormalsRef = rt.motionDepth;
        if (reset) gtaoPhase = 0;
        const canRun = !reset || !!prepassOutputs;
        gtaoEnabled.value = canRun ? 1 : 0;
        gtao.uniforms.update(frame.camera as T.PerspectiveCamera, u.uKeyDir.value, gtaoPhase, canRun);
        if (canRun && typeof (gpu as { compute?: unknown } | null)?.compute === 'function') {
          gtao.run(gpu);
          gtaoPhase = (gtaoPhase + 1) % GTAO_PHASES;
        }
      } else {
        if (reset) gtaoPhase = 0;
        gtaoEnabled.value = 0;
      }
      if (sh && typeof (gpu as { compute?: unknown } | null)?.compute === 'function') {
        gridFrame.originX = frame.win.origin[0];
        gridFrame.originZ = frame.win.origin[1];
        gridFrame.minGround = activeMinGround;
        const skyScale = rig.hemi.intensity / Math.PI;
        probeLight.zenith.copy(rig.hemi.color).multiplyScalar(skyScale);
        probeLight.horizon.copy(rig.hemi.color).lerp(rig.fogColor, .35).multiplyScalar(skyScale);
        probeLight.keyRadiance.copy(rig.key.color).multiplyScalar(rig.key.intensity);
        probeLight.keyDir.copy(u.uKeyDir.value);
        probeLight.leafAlbedo.setRGB(.10, .17, .05);
        probeLight.earthAlbedo.copy(rig.hemi.groundColor).multiplyScalar(.55).addScalar(.02);
        probeLight.wet = frame.env.wet;
        if (epoch !== lastShEpoch || frame.resetHistory) {
          lastShEpoch = epoch;
          shEpochKey++;
        }
        const regime = (rig.keySource === 'moon' ? 1 : 0) | ((frame.env.flash ?? 0) > .05 ? 2 : 0);
        sh.update(gpu, gridFrame, probeLight, shEpochKey, regime, frame.elapsed);
        shMin.value.copy(sh.uniforms.min.value);
        shReady.value = 1;
      }
      if (fogObj) {
        if (perspective) {
          fogObj.uniforms.tail.value.y = 1;
          fogFrame.camera = fogCam;
          fogFrame.previousViewProjection = frame.prevVP;
          fogFrame.serial = frame.serial;
          fogFrame.elapsed = frame.elapsed;
          fogFrame.hourEAT = frame.env.hour;
          fogFrame.humidity = frame.env.humidity;
          fogFrame.rain = (view.layers ?? defaults).weather ? frame.env.rain : 0;
          fogFrame.wind = u.uWind.value;
          fogFrame.windDir.copy(frame.env.windDir);
          fogFrame.keyDir.copy(u.uKeyDir.value);
          fogFrame.keyRadiance.copy(rig.key.color).multiplyScalar(rig.key.intensity);
          fogFrame.ambient.copy(rig.fogColor).multiplyScalar(.32);
          fogFrame.moonDir.copy(frame.env.moonDir);
          fogFrame.moonRadiance.setRGB(.55, .66, 1).multiplyScalar(frame.env.moonLight * frame.env.night * (1 - frame.env.cloud * .8) * .6);
          fogFrame.flash.copy(rig.flash.color).multiplyScalar(rig.flash.intensity * .25);
          fogFrame.clearance = true;
          fogFrame.reset = reset;
          fogFrame.cut = frame.cut;
          fogFrame.speed = reset || frame.dt <= 0 ? 0 : frame.camera.position.distanceTo(prevCamPos) / frame.dt;
          fogObj.update(fogFrame as FogFrame);
          if (typeof (gpu as { compute?: unknown } | null)?.compute === 'function') fogObj.run(gpu);
        } else {
          fogObj.uniforms.tail.value.y = 0;
        }
      }
    },
    afterOpaque(_gpu,frame,_rt) { check(frame); },
    finish(serial) {
      if (computed!==serial || finished===serial) return;
      history.advance();
      prevCamPos.copy(state.camera.position);
      finished=serial; last=state.elapsed; swapped=false;
    },
    dispose() {
      scene.remove(root); scene.fogNode=originalFog;
      disposeShadows();
      disposeGtao();
      disposeSh();
      disposeFog();
      for (const curtain of territory.curtains.children) if (curtain instanceof T.Mesh) curtain.geometry.dispose();
      for (const tier of foliage) tier.release();
      owner.dispose(); rows.dispose(); foliage.clear(); active=undefined; passes.length=0;
    },
  };
}
