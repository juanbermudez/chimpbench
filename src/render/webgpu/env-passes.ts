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
import { Fn, If, float, mix, mrt, normalWorldGeometry, output, positionView, positionWorld, screenCoordinate,
  smoothstep, texture, texture3D, uniform, vec3, vec4, wgslFn } from 'three/tsl';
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
  CSM_CASCADES, CSM_DEPTH_PAD, CSM_KEY_DRIFT_DEG, CSM_LIGHT_MARGIN, CSM_MAP_SMOOTH, CSM_MAX_FAR,
  CascadeFitter, CascadeUniforms, StaticCascadeCache, cascadeVisibility, cascadeVisibilityFoliage, cascadeVisibilitySingleTap, createShadowTextures,
  createSplitPlan, createTransform, quantizeSpan,
  restoreStaticDepth, scheduleCascade, shadowTargetTotalBytes, snapTexel, texelPitch,
  type CacheInput, type CascadeStep, type CascadeTransform, type FitInput,
} from './shadows-csm';
import { GTAO_HEIGHT, GTAO_PHASES, GTAO_WIDTH, GUIDE_Z_MAX, GUIDE_Z_MIN, GtaoCompute, gtaoBytes } from './gtao-compute';
import {
  SH_BUDGET_HIGH, SH_BUDGET_SMOOTH, ShVolumeGPU, irradianceEvaluator, irradianceEvaluatorL0, irradianceEvaluatorL0Nearest,
  irradianceEvaluatorL1, irradianceEvaluatorL1Nearest, shBytes,
  type GridFrame, type ProbeLight, type ShSiteNodes,
} from './gi-probes';
import {
  CLOUD_EXTENT, CLOUD_HEIGHT, CLOUD_MAX_REDUCTION, CLOUD_SIZE, CloudSheet, FROXEL_FAR, FROXEL_NEAR,
  FroxelFog, froxelBytes,
  type FogFrame, type FogSiteNodes,
} from './froxel-fog';
import { EnvHistory, createSurfaceMaterialPool, heightAt, groundAt, installSurfaces, scalar, seedWindowMaps, solidPrepassOpacity, surfaceMaterial, surfaceNormals, type EnvLightContext, type SceneOutputs, type V3 } from './tsl-env';
import { bindWaterSteps, type WaterSync } from './tsl-water';
import type { GpuLedger } from './ledger';
import { bindWave3ShoreProbe, createWave3Canopy, createWave3Water, createWoodShadowRouting } from './w3-scene-wiring';
import { createWave4Scene } from './w4-scene-wiring';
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
  /** Enable the scene-owned Wave 3 forward assembly. */
  wave3?: GpuLedger;
  wave4?: GpuLedger;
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
  const keepCam = { cx:0, cy:0, cz:0, fx:0, fy:0, fz:0, ortho:false, pxK:0, near:0 };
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
      keepCam.cx=cam.x; keepCam.cy=cam.y; keepCam.cz=cam.z;
      keepCam.fx=dir.x; keepCam.fy=dir.y; keepCam.fz=dir.z;
      keepCam.ortho=ortho; keepCam.pxK=pxK;
      keepCam.near=ortho ? 0 : (camera as T.PerspectiveCamera).near;
      classify(frame.win.occ,targets,n,keepCam,rNear);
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

// Single-channel R16F height map scan (stride 1, sliced during prepareSteps).
function* scanMinGroundSteps(win: EnvWindow): Generator<void, number, void> {
  const tex = win.terrain.heightTexture;
  const data = (tex.image as { data?: ArrayLike<number> } | null)?.data;
  if (!data || !data.length) return 0;
  const isHalf = tex.type === T.HalfFloatType;
  let minY = Infinity;
  for (let i = 0; i < data.length; i++) {
    const v = isHalf ? T.DataUtils.fromHalfFloat(data[i]) : data[i];
    if (Number.isFinite(v) && v < minY) minY = v;
    if ((i & 32767) === 32767) yield;
  }
  return Number.isFinite(minY) ? minY : 0;
}

function scanMinGround(win: EnvWindow): number {
  const it = scanMinGroundSteps(win);
  let step = it.next();
  while (!step.done) step = it.next();
  return step.value;
}

function makeDepthOwner(depthTexture: T.DepthTexture): T.RenderTarget {
  const img = depthTexture.image as { width: number; height: number };
  // Three r186 Textures.updateRenderTarget sizes targets from textures[0], so every shadow target carries a 1 B/texel
  // r8unorm companion color attachment with colorWrite disabled on shadow override materials (never count: 0).
  const rt = new T.RenderTarget(img.width, img.height, {
    count: 1,
    format: T.RedFormat,
    type: T.UnsignedByteType,
    minFilter: T.NearestFilter,
    magFilter: T.NearestFilter,
    depthBuffer: true,
    stencilBuffer: false,
    depthTexture,
    samples: 0,
    generateMipmaps: false,
  });
  rt.texture.name = `${depthTexture.name || 'csm'}-color`;
  return rt;
}

type TextureSlotRef = { value: T.Texture };

function collectShTextureNodes(root: T.Node, seed: T.Texture, live: T.Texture, out: Set<TextureSlotRef>) {
  (root as unknown as { traverse(cb: (n: unknown) => void): void }).traverse(n => {
    const texNode = n as {
      isTextureNode?: boolean; value?: T.Texture;
      referenceNode?: { value?: T.Texture } | null;
      getBase?(): { value?: T.Texture };
    } | null;
    if (!texNode?.isTextureNode) return;
    const base = typeof texNode.getBase === 'function' ? texNode.getBase() : null;
    const ref = texNode.referenceNode ?? null;
    if (texNode.value === seed || texNode.value === live) {
      texNode.value = live;
      out.add(texNode as TextureSlotRef);
    }
    if (base && (base.value === seed || base.value === live)) {
      base.value = live;
      out.add(base as TextureSlotRef);
    }
    if (ref && (ref.value === seed || ref.value === live)) {
      ref.value = live;
      out.add(ref as TextureSlotRef);
    }
  });
}

function texWidth(tex: T.Texture | null | undefined): number {
  return ((tex?.image ?? null) as { width?: number } | null)?.width ?? 0;
}
function texHeight(tex: T.Texture | null | undefined): number {
  return ((tex?.image ?? null) as { height?: number } | null)?.height ?? 0;
}

function hasVisibleShadowMesh(obj: T.Object3D, cam: T.Camera): boolean {
  if (!obj.visible) return false;
  if (obj instanceof T.Mesh && cam.layers.test(obj.layers)) return true;
  const children = obj.children;
  for (let i = 0; i < children.length; i++) {
    if (hasVisibleShadowMesh(children[i], cam)) return true;
  }
  return false;
}

function resolvePrepassTarget(rt: EnvTargets | null | undefined, dw: number, dh: number): T.RenderTarget | null {
  if (!rt?.depth || !rt.motionDepth) return null;
  const preTarget = (rt.depth as T.DepthTexture & { renderTarget?: T.RenderTarget | null }).renderTarget ?? null;
  if (!preTarget || preTarget.depthTexture !== rt.depth) return null;
  // Scene MRT binds output on slot 0 and motionDepth/normals on slot 1; never admit slot 0 or detached attachments.
  const textures = preTarget.textures;
  if (!textures || textures.length < 2 || textures[1] !== rt.motionDepth || textures[0] === rt.motionDepth) return null;
  if (preTarget.width !== dw || preTarget.height !== dh) return null;
  return preTarget;
}

type FullLedger = EnvLedger & { capBytes?: number; used?(): number; trim?(name: string, bytes: number): void };
type RenderCapableGpu = T.WebGPURenderer & {
  isWebGPURenderer?: boolean;
  hasInitialized?(): boolean;
  reversedDepthBuffer?: boolean;
  getRenderTarget?(): T.RenderTarget | null;
  setRenderTarget?(rt: T.RenderTarget | null): void;
  getMRT?(): T.MRTNode | null;
  setMRT?(mrt: T.MRTNode | null): void;
  getClearDepth?(): number;
  setClearDepth?(depth: number): void;
  clearDepth?(): void;
  clear?(color?: boolean, depth?: boolean, stencil?: boolean): void;
  getRenderObjectFunction?(): unknown;
  setRenderObjectFunction?(fn: unknown): void;
  renderObject?(...args: unknown[]): void;
  autoClear?: boolean;
  autoClearColor?: boolean;
  autoClearDepth?: boolean;
  autoClearStencil?: boolean;
  shadowMap?: { enabled: boolean };
};

interface E2BridgeState {
  readonly u: SharedUniforms;
  readonly sky: ReturnType<typeof createWebGPUSky>;
  readonly cloudSheet: CloudSheet;
  readonly cascadeUniforms: CascadeUniforms;
  readonly shadowSlots: ReturnType<typeof texture>[];
  readonly shadowReady: Node<'float'>;
  readonly gtaoResultSlot: ReturnType<typeof texture>;
  readonly gtaoRawSlot: ReturnType<typeof texture>;
  readonly gtaoSizeU: Node<'vec2'>;
  readonly gtaoEnabled: Node<'float'>;
  readonly dummyShAtlas: T.Storage3DTexture;
  readonly dummyShAtlasNearest: T.Storage3DTexture;
  readonly shTextureNodesHigh: Set<TextureSlotRef>;
  readonly shTextureNodesSmooth: Set<TextureSlotRef>;
  readonly getLiveShAtlasHigh: () => T.Texture;
  readonly getLiveShAtlasSmooth: () => T.Texture;
  readonly shMin: Node<'vec3'>;
  readonly shReady: Node<'float'>;
  readonly isSmoothTier: () => boolean;
  readonly isBuildingFoliage: () => boolean;
  readonly getFog: () => FroxelFog | null;
  readonly fogViewProj: Node<'mat4'>;
}

function lightingBridge(e2: E2BridgeState): {
  bridge: LightBridge;
  keyVisibilitySmooth(p: Node<'vec3'>, n: Node<'vec3'>): Node<'float'>;
  keyVisibilityFast(p: Node<'vec3'>, n: Node<'vec3'>): Node<'float'>;
  irradianceFast(p: V3, worldDir: V3): V3;
  irradianceChimp(p: V3, worldDir: V3): V3;
  cloudFast(p: V3): Node<'float'>;
} {
  const { u, sky, cloudSheet, cascadeUniforms, shadowSlots, shadowReady, gtaoResultSlot, gtaoRawSlot,
    gtaoSizeU, gtaoEnabled, dummyShAtlas, dummyShAtlasNearest, shTextureNodesHigh, shTextureNodesSmooth,
    getLiveShAtlasHigh, getLiveShAtlasSmooth, shMin, shReady, isSmoothTier, isBuildingFoliage, getFog, fogViewProj } = e2;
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
  const csmHigh = (p: V3, n: V3) => cascadeVisibility(
    shadowSlots as unknown as T.DepthTexture[], cascadeUniforms, p, n, keyDir, false, coverFallback, true, true);
  const csmFoliageHigh = (p: V3, n: V3) => cascadeVisibilityFoliage(
    shadowSlots as unknown as T.DepthTexture[], cascadeUniforms, p, n, keyDir, coverFallback, false, 1, false);
  const csmFoliageSmooth = (p: V3, n: V3) => cascadeVisibilityFoliage(
    [shadowSlots[0]] as unknown as T.DepthTexture[], cascadeUniforms, p, n, keyDir, coverFallback, true, 1, false);
  const csmActorHigh = (p: V3, n: V3) => cascadeVisibilityFoliage(
    shadowSlots as unknown as T.DepthTexture[], cascadeUniforms, p, n, keyDir, coverFallback, false, 1, true);
  const csmSmooth = (p: V3, n: V3) => cascadeVisibility(
    [shadowSlots[0]] as unknown as T.DepthTexture[], cascadeUniforms, p, n, keyDir, true, coverFallback, true, true);

  const FROXEL_LOG2_NEAR = Math.log2(FROXEL_NEAR);
  const FROXEL_INV_LOG2_RATIO = 1 / Math.log2(FROXEL_FAR / FROXEL_NEAR);
  const GUIDE_LOG = Math.log2(GUIDE_Z_MAX / GUIDE_Z_MIN);

  const gtaoFallbackWgsl = wgslFn(`
fn gtaoFallback(nWorld: vec3f) -> vec4f {
  let l1 = abs(nWorld.x) + abs(nWorld.y) + abs(nWorld.z);
  let np = nWorld.xy / max(l1, 1e-6);
  let fold = (1.0 - abs(np.yx)) * select(vec2f(-1.0), vec2f(1.0), np >= vec2f(0.0));
  return vec4f(select(fold, np, nWorld.z >= 0.0) * 0.5 + 0.5, 1.0, 1.0);
}`);

  const gtaoFastWgsl = wgslFn(`
fn gtaoFast(rawTex: texture_2d<f32>, resTex: texture_2d<f32>, enabled: f32, size: vec2f, screenXY: vec2f, vz: f32, nWorld: vec3f) -> vec4f {
  if (enabled <= 0.5) { return gtaoFallback(nWorld); }
  let maxXy = vec2i(size) - vec2i(1);
  let q = clamp(vec2i(floor(screenXY * 0.5)), vec2i(0), maxXy);
  let guide = textureLoad(rawTex, q, 0);
  let code = round(guide.x * 255.0) * 256.0 + round(guide.y * 255.0);
  if (code < 0.5) { return gtaoFallback(nWorld); }
  let zs = ${GUIDE_Z_MIN} * exp2((code - 1.0) / 65534.0 * ${GUIDE_LOG});
  let tol = max(vz * 0.025, 0.03);
  if (abs(zs - vz) > tol) { return gtaoFallback(nWorld); }
  let f = guide.zw * 2.0 - 1.0;
  let nz = 1.0 - abs(f.x) - abs(f.y);
  let t = max(-nz, 0.0);
  let sx = select(-1.0, 1.0, f.x >= 0.0);
  let sy = select(-1.0, 1.0, f.y >= 0.0);
  let gn = normalize(vec3f(f.x - sx * t, f.y - sy * t, nz));
  if (dot(gn, nWorld) < 0.75) { return gtaoFallback(nWorld); }
  return textureLoad(resTex, q, 0);
}`, [gtaoFallbackWgsl as unknown as never]);

  const cloudFastWgsl = wgslFn(`
fn cloudFast(tex: texture_2d<f32>, p: vec3f, keyDir: vec3f, offset: vec2f, params: vec2f) -> f32 {
  let t = max(${CLOUD_HEIGHT}.0 - p.y, 0.0) / max(keyDir.y, 0.1);
  let off = keyDir.xz * t;
  let q = p.xz + off * (4000.0 * inverseSqrt(max(dot(off, off), 16000000.0)));
  let s = vec2i(floor((q - offset) * ${CLOUD_SIZE / CLOUD_EXTENT}));
  let c = s & vec2i(${CLOUD_SIZE - 1});
  let n = textureLoad(tex, c, 0).r;
  let km = sin(q.x * 0.00113 + 1.7) * sin(q.y * 0.00089 + 0.4) * 0.2 + 0.8;
  let invAmt = 1.0 - params.x;
  let cc = smoothstep(invAmt - 0.15, invAmt + 0.15, n * km);
  return 1.0 - cc * clamp(params.y, 0.0, 1.0) * ${CLOUD_MAX_REDUCTION};
}`);

  const airFastWgsl = wgslFn(`
fn airFast(
  vol: texture_3d<f32>, dims: vec3f, viewProjMat: mat4x4f,
  camPos: vec3f, tail: vec4f, keyDir: vec3f, keyRad: vec3f, ambient: vec3f,
  screenXY: vec2f, pos: vec3f
) -> vec4f {
  let clip = viewProjMat * vec4f(pos, 1.0);
  let z = max(clip.w, ${FROXEL_NEAR});
  let ndc = clip.xy / max(clip.w, 1e-5);
  let jx = fract(52.9829189 * fract(screenXY.x * 0.06711056 + screenXY.y * 0.00583715));
  let jy = fract(52.9829189 * fract(screenXY.x * 0.03171056 + screenXY.y * 0.07133715));
  let xy = vec2i(floor(vec2f((ndc.x * 0.5 + 0.5) * dims.x, (-ndc.y * 0.5 + 0.5) * dims.y) + vec2f(jx, jy) - 0.5));
  let cx = clamp(xy.x, 0, i32(dims.x) - 1);
  let cy = clamp(xy.y, 0, i32(dims.y) - 1);
  let di = i32(dims.z);
  let kz = min((log2(z) - ${FROXEL_LOG2_NEAR}) * ${FROXEL_INV_LOG2_RATIO} * dims.z, dims.z) - 1.0;
  let kf = floor(kz);
  let k0 = i32(kf);
  let fz = kz - kf;
  var v0 = vec4f(0.0, 0.0, 0.0, 1.0);
  if (k0 >= 0) { v0 = textureLoad(vol, vec3i(cx, cy, clamp(k0, 0, di - 1)), 0); }
  let k1 = k0 + 1;
  var v1 = vec4f(0.0, 0.0, 0.0, 1.0);
  if (k1 >= 0) { v1 = textureLoad(vol, vec3i(cx, cy, clamp(k1, 0, di - 1)), 0); }
  let v = mix(v0, v1, fz);
  if (z <= ${FROXEL_FAR}.0) { return vec4f(v.rgb, 1.0 - v.a); }
  let far = (z - ${FROXEL_FAR}.0) * (distance(pos, camPos) / z);
  let sigma = max(tail.x, 1e-6);
  let mu = dot(normalize(pos - camPos), keyDir);
  let hg1 = ${(1 - 0.62 * 0.62) / (4 * Math.PI)} / pow(1.3844 - 1.24 * mu, 1.5);
  let hg2 = ${(1 - 0.85 * 0.85) / (4 * Math.PI)} / pow(1.7225 - 1.70 * mu, 1.5);
  let phase = 0.72 * hg1 + 0.28 * hg2;
  let src = (ambient + keyRad * phase) * (sigma * 0.91);
  let t = exp(-sigma * far);
  let S = v.rgb + src * v.a * (1.0 - t) / sigma;
  let Tr = v.a * t;
  return vec4f(S, 1.0 - Tr);
}`);

  const cloudTexNode = texture(cloudSheet.texture);
  const gtaoFastFn = () => gtaoFastWgsl(
    gtaoRawSlot, gtaoResultSlot, gtaoEnabled, gtaoSizeU, screenCoordinate.xy, positionView.z.negate(), normalWorldGeometry,
  ) as Node<'vec4'>;

  const airFastCache = new WeakMap<FroxelFog, (p: V3) => Node<'vec4'>>();
  const airFast = (fog: FroxelFog, p: V3): Node<'vec4'> => {
    let fn = airFastCache.get(fog);
    if (!fn) {
      const [w, h, d] = fog.dims, fu = fog.uniforms, volNode = texture3D(fog.integrated);
      const dimsNode = vec3(w, h, d);
      fn = (pos: V3) => airFastWgsl(
        volNode, dimsNode, fogViewProj, fu.cameraPosition,
        fu.tail, fu.keyDir, fu.keyRadiance, fu.ambient, screenCoordinate.xy, pos,
      ) as Node<'vec4'>;
      airFastCache.set(fog, fn);
    }
    return fn(p);
  };

  const skyIrradiance = (d: V3) => mix(ground, top, d.y.mul(.5).add(.5)) as V3;
  const shEvalL2 = irradianceEvaluator(dummyShAtlas, shMin, skyIrradiance);
  const shEvalL1 = irradianceEvaluatorL1(dummyShAtlas, shMin, skyIrradiance);
  const shEvalL0 = irradianceEvaluatorL0(dummyShAtlas, shMin, skyIrradiance);
  const shEvalL1Smooth = irradianceEvaluatorL1Nearest(dummyShAtlasNearest, shMin, skyIrradiance);
  const shEvalL0Smooth = irradianceEvaluatorL0Nearest(dummyShAtlasNearest, shMin, skyIrradiance);
  // Capture all evaluators' shared base Texture3DNodes immediately so live atlas updates propagate before any build.
  // Smooth binds a NearestFilter atlas so WGSLNodeBuilder emits 0 SH samplers (keeping Smooth <= 5 with active CubeUV PMREM).
  collectShTextureNodes(shEvalL2(vec3(0), vec3(0, 1, 0)), dummyShAtlas, getLiveShAtlasHigh(), shTextureNodesHigh);
  collectShTextureNodes(shEvalL1(vec3(0), vec3(0, 1, 0)), dummyShAtlas, getLiveShAtlasHigh(), shTextureNodesHigh);
  collectShTextureNodes(shEvalL0(vec3(0), vec3(0, 1, 0)), dummyShAtlas, getLiveShAtlasHigh(), shTextureNodesHigh);
  collectShTextureNodes(shEvalL1Smooth(vec3(0), vec3(0, 1, 0)), dummyShAtlasNearest, getLiveShAtlasSmooth(), shTextureNodesSmooth);
  collectShTextureNodes(shEvalL0Smooth(vec3(0), vec3(0, 1, 0)), dummyShAtlasNearest, getLiveShAtlasSmooth(), shTextureNodesSmooth);

  const orthoAir = (_p: V3) => {
    const depth = positionView.z.negate().sub(params.floor()).max(0);
    const d = depth.mul(density);
    const a = d.mul(d).negate().exp().oneMinus().clamp();
    return vec4(fogColorU.mul(a), a);
  };

  const makeKeyVisFn = (csm: (pos: V3, norm: V3) => Node<'float'>) => (p: V3, n: V3): Node<'float'> => Fn(() => {
    const vis = float(1).toVar();
    const sv = scalar(u.uShadowVis).toVar();
    If(sv.greaterThan(1e-4), () => {
      const sh = float(1).toVar();
      If(shadowReady.greaterThan(0.5), () => {
        sh.assign(csm(p, n));
      }).Else(() => {
        sh.assign(coverFallback(p));
      });
      vis.assign(mix(float(1), sh, sv));
    });
    const cloudAmt = scalar(u.uCloudAmt).toVar();
    If(vis.greaterThan(0.001).and(cloudAmt.greaterThan(1e-4)), () => {
      vis.mulAssign(cloudFastWgsl(cloudTexNode, p, cloudSheet.keyDir, cloudSheet.offset, cloudSheet.params) as Node<'float'>);
    });
    return vis;
  })() as Node<'float'>;
  const keyVisHighFn = makeKeyVisFn(csmHigh);
  const keyVisSmoothFn = makeKeyVisFn(csmSmooth);
  const keyVisFoliageHighFn = makeKeyVisFn(csmFoliageHigh);
  const keyVisFoliageSmoothFn = makeKeyVisFn(csmFoliageSmooth);
  const keyVisActorHighFn = makeKeyVisFn(csmActorHigh);

  const keyVisibilitySmooth = (p: V3, n: V3): Node<'float'> => keyVisFoliageSmoothFn(p, n);
  const keyVisibilityFast = (p: V3, n: V3): Node<'float'> => Fn(() =>
    (isSmoothTier() ? keyVisSmoothFn(p, n) : keyVisActorHighFn(p, n)))() as Node<'float'>;

  const irradianceFast = (p: V3, worldDir: V3): V3 => {
    const smoothNow = isSmoothTier();
    const foliage = isBuildingFoliage();
    // Smooth uses 1-load samplerless L0 (0 samplers, 1 cache line); High uses 1-fetch L0 on foliage and 3-fetch L1 on opaque.
    const evaluated = (smoothNow
      ? shEvalL0Smooth
      : (foliage ? shEvalL0 : shEvalL1))(p, worldDir);
    if (smoothNow) collectShTextureNodes(evaluated, dummyShAtlasNearest, getLiveShAtlasSmooth(), shTextureNodesSmooth);
    else collectShTextureNodes(evaluated, dummyShAtlas, getLiveShAtlasHigh(), shTextureNodesHigh);
    return mix(skyIrradiance(worldDir), evaluated, shReady) as V3;
  };
  const irradianceChimp = (p: V3, worldDir: V3): V3 => {
    const smoothNow = isSmoothTier();
    const evaluated = (smoothNow ? shEvalL0Smooth : shEvalL1)(p, worldDir);
    if (smoothNow) collectShTextureNodes(evaluated, dummyShAtlasNearest, getLiveShAtlasSmooth(), shTextureNodesSmooth);
    else collectShTextureNodes(evaluated, dummyShAtlas, getLiveShAtlasHigh(), shTextureNodesHigh);
    return mix(skyIrradiance(worldDir), evaluated, shReady) as V3;
  };

  const bridge: LightBridge = {
    keyDir, keyRadiance,
    keyVisibility(p, n) {
      // Defer tier selection to WGSL build time so prewarmed windows prepared before setTier() bind the active tier.
      const foliage = isBuildingFoliage();
      return Fn(() => (isSmoothTier()
        ? (foliage ? keyVisFoliageSmoothFn(p, n) : keyVisSmoothFn(p, n))
        : (foliage ? keyVisFoliageHighFn(p, n) : keyVisHighFn(p, n))))() as Node<'float'>;
    },
    occlusion() {
      // Smooth and foliage cards carry per-crown shell AO and skip GTAO; High opaque uses 1-tap guide-checked GTAO.
      const foliage = isBuildingFoliage();
      return (isSmoothTier() || foliage ? vec4(0.5, 0.5, 1, 1) : gtaoFastFn()) as Node<'vec4'>;
    },
    irradiance(p, worldDir) {
      const smoothNow = isSmoothTier();
      const evaluated = (smoothNow ? shEvalL1Smooth : shEvalL2)(p, worldDir);
      if (smoothNow) collectShTextureNodes(evaluated, dummyShAtlasNearest, getLiveShAtlasSmooth(), shTextureNodesSmooth);
      else collectShTextureNodes(evaluated, dummyShAtlas, getLiveShAtlasHigh(), shTextureNodesHigh);
      return mix(skyIrradiance(worldDir), evaluated, shReady) as V3;
    },
    reflection(r, roughness) {
      // Concretize roughness to f32 so compile-time constant roughness never emits abstract-only mix() in WGSL.
      const r0 = float(roughness).toVar();
      const glint = r.dot(keyDir).max(0).pow(mix(float(500), float(3), r0));
      return mix(ground, top, r.y.mul(.5).add(.5)).add(keyRadiance.mul(glint).mul(r0.oneMinus()));
    },
    air(p) {
      return Fn(() => {
        const activeFog = getFog();
        if (!activeFog) return orthoAir(p);
        const out = vec4(0).toVar();
        If(activeFog.uniforms.tail.y.greaterThan(.5), () => {
          const dp = p.sub(activeFog.uniforms.cameraPosition);
          // Clearance zeroes extinction inside 15 m, so froxel in-scatter is identically 0 inside 12.5 m (156.25 m^2).
          If(activeFog.uniforms.air.w.lessThan(.5).or(dp.dot(dp).greaterThan(156.25)), () => {
            out.assign(airFast(activeFog, p));
          });
        }).Else(() => {
          out.assign(orthoAir(p));
        });
        return out;
      })() as Node<'vec4'>;
    },
  };
  const cloudFast = (p: V3): Node<'float'> => cloudFastWgsl(cloudTexNode, p, cloudSheet.keyDir, cloudSheet.offset, cloudSheet.params) as Node<'float'>;
  return { bridge, keyVisibilitySmooth, keyVisibilityFast, irradianceFast, irradianceChimp, cloudFast };
}

export interface MountedEnvironment extends EnvPasses {
  readonly view: EnvView;
  readonly overview?: Overview;
  readonly sky: ReturnType<typeof createWebGPUSky>;
  /** Fast IGN-rotated PCF across active cascades (0 blocker search, backface-skipped) for actors. */
  keyVisibilityFast(p: Node<'vec3'>, n: Node<'vec3'>): Node<'float'>;
  /** Fast SH irradiance for hero/crowd actors (3-slab L1 High / 1-load samplerless L0 Smooth). */
  irradianceChimp(p: V3, worldDir: V3): V3;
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
  renderWave3(gpu: T.WebGPURenderer, frame: EnvFrame, target: T.RenderTarget, shown: boolean): boolean;
  clearWave3Water(): void;
  releaseWave3Window(win: EnvWindow): void;
  /** True when the current serial's opaque depth prepass populated `target.depthTexture` so forward can load depth. */
  prepassDepthReady?(serial: number, target: T.RenderTarget): boolean;
  readonly wave4?: ReturnType<typeof createWave4Scene>;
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
  const wave4 = options.wave4 && createWave4Scene({ ledger: options.wave4, world, field, uniforms: u, stamp });

  // E2 shared cloud sheet + 1-sample placeholder seeds for dynamic TextureNode bindings.
  const cloudSheet = new CloudSheet(world.seed);
  owner.own(cloudSheet.texture);
  const dummyDepths: T.DepthTexture[] = [];
  for (let i = 0; i < CSM_CASCADES; i++) {
    const d = owner.own(new T.DepthTexture(1, 1, T.FloatType));
    d.name = 'csm-dummy-' + i; d.minFilter = d.magFilter = T.NearestFilter;
    d.compareFunction = null; d.generateMipmaps = false;
    const dummyTarget = owner.own(makeDepthOwner(d));
    owner.maps.push(dummyTarget.texture);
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
  const dummyShAtlasNearest = owner.own(new T.Storage3DTexture(1, 1, 1));
  dummyShAtlasNearest.name = 'sh-dummy-nearest'; dummyShAtlasNearest.type = T.HalfFloatType; dummyShAtlasNearest.format = T.RGBAFormat;
  dummyShAtlasNearest.minFilter = dummyShAtlasNearest.magFilter = T.NearestFilter; dummyShAtlasNearest.generateMipmaps = false;
  dummyShAtlasNearest.wrapS = dummyShAtlasNearest.wrapT = dummyShAtlasNearest.wrapR = T.ClampToEdgeWrapping;

  const sky = createWebGPUSky(scene,u,owner,rows,cloudSheet,true), { rig } = sky;

  // E2 lighting subsystems state (all scratch objects preallocated for zero-GC frames).
  const cascadeFitter = new CascadeFitter();
  const staticCache = new StaticCascadeCache();
  const cascadeUniforms = new CascadeUniforms();
  const orthoTransform = createTransform(0);
  const orthoPlan = createSplitPlan();
  const fitInput: { camera: T.Camera & { near: number; far: number }; keyDir: T.Vector3; reversedDepth: boolean; single: boolean; maxFar: number } = {
    camera: new T.PerspectiveCamera(), keyDir: u.uKeyDir.value, reversedDepth: true, single: false, maxFar: CSM_MAX_FAR,
  };
  const cacheInput: { fit: typeof cascadeFitter.fits[1]; keyDir: T.Vector3; epoch: number; cut: boolean; staticVersion: number } = {
    fit: cascadeFitter.fits[1], keyDir: u.uKeyDir.value, epoch: 0, cut: true, staticVersion: 0,
  };
  const cascadeSteps: [CascadeStep, CascadeStep, CascadeStep] = [
    { draw: false, redrawStatic: false, restore: false, group: 'all' },
    { draw: false, redrawStatic: false, restore: false, group: 'all' },
    { draw: false, redrawStatic: false, restore: false, group: 'all' },
  ];
  const usedTransforms: (CascadeTransform | null)[] = [null, null, null];
  const publishedTransforms: (CascadeTransform | null)[] = [null, null, null];
  const drawnCascades = [false, false, false];
  const cascadeDrawnEver = [false, false, false];
  const lastShadowKeyDir = new T.Vector3(0, 1, 0);
  const shadowReady = uniform(0);

  // Independent cascade shadow cameras (C0, C1, C2 + C1 static cache) keep per-cascade camera UBOs isolated so
  // scene-webgpu can gather shadows, lighting, forward scene and post passes into a single queue submission.
  const makeShadowCam = () => {
    const cam = new T.OrthographicCamera();
    cam.matrixAutoUpdate = false;
    cam.layers.enable(1);
    (cam as T.OrthographicCamera & { coordinateSystem?: number; _reversedDepth?: boolean }).coordinateSystem = T.WebGPUCoordinateSystem;
    (cam as T.OrthographicCamera & { _reversedDepth?: boolean })._reversedDepth = true;
    return cam;
  };
  const shadowCams = [makeShadowCam(), makeShadowCam(), makeShadowCam(), makeShadowCam()] as const;
  const makeCascadeShadowMat = (idx: number) => {
    const mat = owner.own(new T.NodeMaterial());
    mat.colorNode = vec4(0, 0, 0, 1);
    mat.colorWrite = false;
    mat.toneMapped = false;
    mat.fog = false;
    mat.blending = T.NoBlending;
    (mat as T.NodeMaterial & { isShadowPassMaterial?: boolean }).isShadowPassMaterial = true;
    mat.name = 'E2CascadeShadowMaterial:' + idx;
    return mat;
  };
  // Distinct lightweight per-cascade NodeMaterials and 1-slot MRT nodes give each shadow cascade (C0, C1, C2, C1-cache)
  // its own Three r186 RenderContext and uniform buffers so single-submit queue gathering never overwrites C0/C1 matrices
  // when C2 draws on mod-4 frames.
  const cascadeShadowMats = [0, 1, 2, 3].map(makeCascadeShadowMat);
  const shadowMrtCache = new Map<string, T.MRTNode>();
  function shadowMrtFor(rt: T.RenderTarget): T.MRTNode {
    const texName = rt.textures[0]?.name || 'output';
    let node = shadowMrtCache.get(texName);
    if (!node) {
      node = mrt({ [texName]: output });
      shadowMrtCache.set(texName, node);
    }
    return node;
  }
  const basePrepassOut = mrt({ output: vec4(0, 0, 0, 1) });
  const prepassMRT = mrt({ output: vec4(0, 0, 0, 1), motionDepth: vec4(0.5, 0.5, 1, 0) });
  const prepassMaterials = new Set<T.Material>();
  const casterKind = new WeakMap<T.Object3D, 'static' | 'dynamic'>();
  let activeCasterGroup: 'static' | 'dynamic' | 'all' = 'all';
  let activeCascadeIdx = 0;
  let activeRenderGpu: RenderCapableGpu | null = null;
  let cascadeCallbackInvoked = 0;
  let prepassWritersSubmitted = 0;
  const cascadeRenderObject = (
    object: T.Object3D, sc: T.Scene, cam: T.Camera, geometry: T.BufferGeometry,
    material: T.Material, group: unknown, lightsNode: unknown, clippingContext: unknown, passId: unknown,
  ) => {
    cascadeCallbackInvoked++;
    if (!object.castShadow) return;
    if (activeCasterGroup !== 'all') {
      const base = casterKind.get(object) ?? 'dynamic';
      const kind = movingWood?.group(object,base) ?? base;
      if (kind !== activeCasterGroup) return;
    }
    // Far cascades skip sub-texel meshes: C1 (10-46 m) skips nests/prey; C2 (46-180 m, 0.35 m/texel) also skips 2 cm lianas/twigs.
    if (activeCascadeIdx > 0) {
      const n = object.name;
      const origMat = (object as T.Mesh).material;
      const matName = Array.isArray(origMat) ? origMat[0]?.name : origMat?.name;
      if (n === 'nests' || matName === 'prey') return;
      if (activeCascadeIdx >= 2 && (n === 'lianas' || n.startsWith('twigs-shadow'))) return;
    }
    activeRenderGpu?.renderObject?.(object, sc, cam, geometry, material, group, lightsNode, clippingContext, passId);
  };
  const prepassRenderObject = (
    object: T.Object3D, sc: T.Scene, cam: T.Camera, geometry: T.BufferGeometry,
    material: T.Material, group: unknown, lightsNode: unknown, clippingContext: unknown, passId: unknown,
  ) => {
    if (!prepassMaterials.has(material) || object.userData.shadowOnly || object === sky.visible) return;
    if (!cam.layers.test(object.layers)) return;
    if ((object as T.InstancedMesh).isInstancedMesh && (object as T.InstancedMesh).count <= 0) return;
    if (typeof activeRenderGpu?.renderObject !== 'function') return;
    activeRenderGpu.renderObject(object, sc, cam, geometry, material, group, lightsNode, clippingContext, passId);
    prepassWritersSubmitted++;
  };

  let tierSmooth = options.smooth ?? false;
  let shadowTier: 'none' | 'smooth' | 'high' = 'none';
  let shadowRowName = 'env:shadow-map';
  let gtaoRowName = 'env:gtao';
  let highBundleRow: string | null = null;
  let highBundleSeq = 0;
  function releaseRow(name: string | null) {
    if (!name || name === highBundleRow) return;
    rows.release(name);
  }
  function releaseHighBundle() {
    const row = highBundleRow;
    highBundleRow = null;
    if (row) rows.release(row);
  }
  let activeShadowMaps: T.DepthTexture[] = [];
  let shadowTargets: T.RenderTarget[] = [];
  let shadowCacheTex: T.DepthTexture | null = null;
  let shadowCacheTarget: T.RenderTarget | null = null;
  let c1TargetInitialized = false;
  let staticVersion = 0;

  const shadowSlots = dummyDepths.map((seed, i) => {
    const slot = texture(seed);
    slot.onRenderUpdate(() => activeShadowMaps[i] ?? seed);
    return slot;
  });

  let gtao: GtaoCompute | null = null;
  let gtaoKernels: T.ComputeNode[] | null = null;
  let gtaoDepthRef: T.DepthTexture | null = null;
  let gtaoNormalsRef: T.Texture | null = null;
  let gtaoPhase = 0;
  // Verified post-lighting prepass record: only published after prepass AND lighting succeed.
  const prepassRecord = {
    published: false,
    serial: -1,
    target: null as T.RenderTarget | null,
    depth: null as T.Texture | null,
    normals: null as T.Texture | null,
    width: 0,
    height: 0,
    writers: 0,
  };
  const onPrepassTargetDispose = () => { clearPrepassRecord(); };
  function clearPrepassRecord() {
    prepassRecord.target?.removeEventListener('dispose', onPrepassTargetDispose);
    prepassRecord.published = false;
    prepassRecord.serial = -1;
    prepassRecord.target = null;
    prepassRecord.depth = null;
    prepassRecord.normals = null;
    prepassRecord.width = 0;
    prepassRecord.height = 0;
    prepassRecord.writers = 0;
  }
  const gtaoEnabled = uniform(0);
  const gtaoSizeU = uniform(new T.Vector2(GTAO_WIDTH, GTAO_HEIGHT));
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
  let shRowName = 'env:sh-gi';
  let liveShAtlasHigh: T.Texture = dummyShAtlas;
  let liveShAtlasSmooth: T.Texture = dummyShAtlasNearest;
  const shTextureNodesHigh = new Set<TextureSlotRef>();
  const shTextureNodesSmooth = new Set<TextureSlotRef>();
  const deletedShScratch = new WeakSet<object>();
  let lastShGpu: { _attributes?: { delete?(attr: unknown): void } } | null = null;
  function syncShAtlases(smoothAtlas: T.Texture, highAtlas: T.Texture) {
    liveShAtlasSmooth = smoothAtlas;
    liveShAtlasHigh = highAtlas;
    for (const slot of shTextureNodesSmooth) slot.value = smoothAtlas;
    for (const slot of shTextureNodesHigh) slot.value = highAtlas;
  }
  function destroyShVolume(vol: ShVolumeGPU | null) {
    if (!vol) return;
    const scratchAttr = (vol.scratch as unknown as { value?: object }).value;
    if (scratchAttr && !deletedShScratch.has(scratchAttr)) {
      deletedShScratch.add(scratchAttr);
      lastShGpu?._attributes?.delete?.(scratchAttr);
    }
    vol.dispose();
  }
  const shMin = uniform(new T.Vector3());
  const shReady = uniform(0);
  const gridFrame: GridFrame = { originX: 0, originZ: 0, minGround: 0 };
  const probeLight: ProbeLight = {
    zenith: new T.Color(), horizon: new T.Color(), keyRadiance: new T.Color(), keyDir: new T.Vector3(0, 1, 0),
    leafAlbedo: new T.Color(.10, .17, .05), earthAlbedo: new T.Color(.14, .10, .06), wet: 0,
  };
  let activeMinGround = 0;
  const minGroundCache = new WeakMap<EnvWindow, number>();

  let fogObj: FroxelFog | null = null;
  let fogKernels: [T.ComputeNode[], T.ComputeNode[]] | null = null;
  let fogParity = 0;
  let fogElapsed = 0;
  let fogTier: 'none' | 'smooth' | 'high' = 'none';
  let fogRowName = 'env:froxel-fog';
  let fogHistRowName: string | null = null;
  let fogHistReserved = false;
  const fogIntegratedBytes = (smoothMode: boolean) => froxelBytes(smoothMode) / 3;
  const fogHistoryBytes = (smoothMode: boolean) => froxelBytes(smoothMode) - fogIntegratedBytes(smoothMode);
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

  const fogViewProjU = uniform(new T.Matrix4());
  let buildingFoliage = false;
  const { bridge: light, keyVisibilitySmooth, keyVisibilityFast, irradianceFast, irradianceChimp, cloudFast } = lightingBridge({
    u, sky, cloudSheet, cascadeUniforms, shadowSlots, shadowReady, gtaoResultSlot, gtaoRawSlot,
    gtaoSizeU, gtaoEnabled, dummyShAtlas, dummyShAtlasNearest, shTextureNodesHigh, shTextureNodesSmooth,
    getLiveShAtlasHigh: () => liveShAtlasHigh,
    getLiveShAtlasSmooth: () => liveShAtlasSmooth,
    shMin, shReady,
    isSmoothTier: () => tierSmooth,
    isBuildingFoliage: () => buildingFoliage,
    getFog: () => fogObj,
    fogViewProj: fogViewProjU,
  });

  const shSites: ShSiteNodes = {
    ground: xz => heightAt(u, xz),
    cover: xz => groundAt(u, xz).b,
    visibility: p => Fn(() => {
      const vis = float(1).toVar();
      If(shadowReady.greaterThan(.5), () => {
        vis.assign(cascadeVisibilitySingleTap(
          shadowSlots as unknown as T.DepthTexture[],
          cascadeUniforms, p, false,
        ));
      }).Else(() => {
        vis.assign(smoothstep(2, 17, p.y.sub(WATER_LEVEL)).oneMinus().mul(groundAt(u, p.xz).b).mul(-.65).add(1));
      });
      return vis;
    })() as Node<'float'>,
  };
  const makeFogSites = (smoothFog: boolean): FogSiteNodes => ({
    ground: xz => heightAt(u, xz),
    valley: xz => groundAt(u, xz).a,
    visibility: p => Fn(() => {
      const sv = scalar(u.uShadowVis).toVar();
      const vis = float(1).toVar();
      If(sv.greaterThan(1e-4), () => {
        const s = float(1).toVar();
        If(shadowReady.greaterThan(.5), () => {
          s.assign(cascadeVisibilitySingleTap(
            (smoothFog ? [shadowSlots[0]] : shadowSlots) as unknown as T.DepthTexture[],
            cascadeUniforms, p, smoothFog,
          ));
        }).Else(() => {
          s.assign(smoothstep(2, 17, p.y.sub(WATER_LEVEL)).oneMinus().mul(groundAt(u, p.xz).b).mul(-.65).add(1));
        });
        vis.assign(mix(float(1), s, sv));
      });
      return vis;
    })() as Node<'float'>,
    cloud: cloudFast,
  });

  const envLightContext: EnvLightContext & {
    irradianceFast(p: V3, worldDir: V3): V3;
    setBuildingFoliage(on: boolean): boolean;
  } = {
    bridge: light,
    irradianceFast,
    setBuildingFoliage(on: boolean) { const prev = buildingFoliage; buildingFoliage = on; return prev; },
    cloud: cloudFast,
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
    visibility:keyVisibilitySmooth,
  };
  const makeSceneFogNode = () => Fn(() => {
    const a = light.air(positionWorld).toVar();
    return vec4(output.rgb.mul(a.a.oneMinus()).add(a.rgb), output.a);
  })();

  function syncShadowSlots() {
    for (let i = 0; i < CSM_CASCADES; i++) shadowSlots[i].value = activeShadowMaps[i] ?? dummyDepths[i];
  }
  function disposeShadows() {
    for (const rt of shadowTargets) rt.dispose();
    shadowCacheTarget?.dispose();
    for (const m of activeShadowMaps) m.dispose();
    shadowCacheTex?.dispose();
    shadowTargets = []; shadowCacheTarget = null; activeShadowMaps = []; shadowCacheTex = null;
    c1TargetInitialized = false;
    staticCache.invalidate();
    cascadeDrawnEver[0] = cascadeDrawnEver[1] = cascadeDrawnEver[2] = false;
    shadowReady.value = 0;
    shadowTier = 'none';
    syncShadowSlots();
  }
  function allocateShadows(smoothMode: boolean, rowName = 'env:shadow-map') {
    disposeShadows();
    const { maps, cache } = createShadowTextures(smoothMode);
    activeShadowMaps = maps;
    shadowCacheTex = cache;
    shadowTargets = maps.map(makeDepthOwner);
    shadowCacheTarget = cache ? makeDepthOwner(cache) : null;
    c1TargetInitialized = false;
    shadowRowName = rowName;
    if (options.ledger?.own) {
      for (let i = 0; i < maps.length; i++) options.ledger.own(rowName, 'env', maps[i], shadowTargets[i].texture);
      if (cache && shadowCacheTarget) options.ledger.own(rowName, 'env', cache, shadowCacheTarget.texture);
    }
    shadowTier = smoothMode ? 'smooth' : 'high';
    syncShadowSlots();
  }
  function allocateGtao(width = GTAO_WIDTH, height = GTAO_HEIGHT, rowName = gtaoRowName) {
    gtao?.dispose();
    gtao = new GtaoCompute({
      depth: gtaoDepthIn as unknown as T.DepthTexture,
      normals: gtaoNormalsIn as unknown as T.Texture,
      normalEncoding: 'oct',
      width,
      height,
    });
    gtaoKernels = [gtao.horizon, gtao.denoise, gtao.guide];
    gtaoResultSlot.value = gtao.result;
    gtaoRawSlot.value = gtao.raw;
    gtaoSizeU.value.set(width, height);
    gtaoRowName = rowName;
    options.ledger?.own?.(rowName, 'env', gtao.raw, gtao.result);
  }
  function disposeGtao() {
    if (!gtao) return;
    gtao.dispose();
    gtao = null;
    gtaoKernels = null;
    gtaoResultSlot.value = dummyGtaoResult;
    gtaoRawSlot.value = dummyGtaoRaw;
    gtaoSizeU.value.set(GTAO_WIDTH, GTAO_HEIGHT);
    gtaoEnabled.value = 0;
    clearPrepassRecord();
    releaseRow(gtaoRowName);
    gtaoRowName = 'env:gtao';
  }
  function allocateSh(smoothMode: boolean, rowName = 'env:sh-gi') {
    destroyShVolume(sh);
    sh = new ShVolumeGPU(shSites, smoothMode ? SH_BUDGET_SMOOTH : SH_BUDGET_HIGH, smoothMode);
    shTier = smoothMode ? 'smooth' : 'high';
    shRowName = rowName;
    shReady.value = 0;
    syncShAtlases(smoothMode ? sh.atlas : dummyShAtlasNearest, smoothMode ? dummyShAtlas : sh.atlas);
    const scratchAttr = (sh.scratch as unknown as { value?: object }).value;
    if (scratchAttr) options.ledger?.own?.(rowName, 'env', sh.atlas, scratchAttr);
    else options.ledger?.own?.(rowName, 'env', sh.atlas);
  }
  function disposeSh() {
    if (!sh) return;
    destroyShVolume(sh);
    sh = null;
    shTier = 'none';
    shReady.value = 0;
    syncShAtlases(dummyShAtlasNearest, dummyShAtlas);
    releaseRow(shRowName);
    shRowName = 'env:sh-gi';
  }
  function allocateFog(smoothMode: boolean, rowName = 'env:froxel-fog') {
    if (fogObj) {
      fogObj.uniforms.tail.value.y = 0;
      fogObj.dispose();
      fogObj.integrated.image = { width: 1, height: 1, depth: 1 };
      fogObj.integrated.needsUpdate = true;
    }
    if (fogHistRowName && fogHistRowName !== highBundleRow) releaseRow(fogHistRowName);
    fogHistRowName = null;
    fogHistReserved = false;
    fogObj = new FroxelFog(makeFogSites(smoothMode), smoothMode);
    fogKernels = [
      [fogObj.inject[0], fogObj.integrate[1]],
      [fogObj.inject[1], fogObj.integrate[0]],
    ];
    fogParity = 0;
    fogTier = smoothMode ? 'smooth' : 'high';
    fogRowName = rowName;
    // Ortho views only sample the integrated volume; the two history volumes are reserved lazily on first perspective compute.
    options.ledger?.own?.(rowName, 'env', fogObj.integrated);
    if (active) scene.fogNode = makeSceneFogNode();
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
    fogKernels = null;
    fogParity = 0;
    fogTier = 'none';
    if (fogHistRowName && fogHistRowName !== highBundleRow) releaseRow(fogHistRowName);
    fogHistRowName = null;
    fogHistReserved = false;
    releaseRow(fogRowName);
    fogRowName = 'env:froxel-fog';
  }
  const root = new T.Group(), windowGroup = new T.Group(), tile = new T.Group();
  root.add(windowGroup,tile); scene.add(root);
  const movingWood = options.wave3 && createWoodShadowRouting();
  const waterOptics = options.wave3 && createWave3Water(options.wave3);
  const crownImpostors = options.wave3 && createWave3Canopy(options.wave3,
    { ...light, keyVisibility:keyVisibilityFast, irradiance:irradianceFast },u,() => tierSmooth,sceneOutputs);
  const territory = createWebGPUTerritory(u,owner), markers = createWebGPUStimuli(owner);
  root.add(territory.curtains,markers.group);
  // Field overview fruit overlay is invisible in normal Close/RTS views; reserve its ~1.66 MB lazily on first show.
  const fruitOwner = field ? owner.own(new EnvOwner()) : null;
  const fruit = field ? createFruitLayer(world,fruitOwner!,u.uFieldFruit) : null;
  let fruitInv: GpuInventory | null = null;
  let fruitReserved = false;
  const overviewOwner = field && container ? owner.own(new EnvOwner()) : null;
  const overview = field && container ? overviewOwner!.own(createOverview(world,field.river,u,overviewOwner!,container)) : undefined;
  let overviewCanopyInv: GpuInventory | null = null;
  let overviewExtraInv: GpuInventory | null = null;
  let overviewReserved = false;
  let overviewExtraReserved = false;
  let overviewCanopyMesh: T.Object3D | undefined;
  if (overview) {
    bindOverview(overview.group,u,history,overviewOwner!);
    overview.group.visible = false;
    root.add(overview.group);
    overviewCanopyMesh = overview.group.children.find(c => c.name === 'overview-canopy');
    if (options.ledger) {
      overviewCanopyInv = new GpuInventory();
      if (overviewCanopyMesh) overviewCanopyInv.tree(overviewCanopyMesh);
      if (fruit) overviewCanopyInv.texture(u.uFieldFruit.value);
      overviewExtraInv = new GpuInventory(overviewCanopyInv);
      for (const tex of overviewOwner!.maps) overviewExtraInv.texture(tex);
      for (const g of overviewOwner!.geometries) overviewExtraInv.geometry(g);
      overviewExtraInv.tree(overview.group);
    }
  }
  if (fruit) {
    bindOverview(fruit.mesh,u,history,fruitOwner!);
    fruit.mesh.visible = false;
    root.add(fruit.mesh);
    if (options.ledger) {
      fruitInv = new GpuInventory(overviewCanopyInv ?? undefined);
      for (const tex of fruitOwner!.maps) fruitInv.texture(tex);
      for (const g of fruitOwner!.geometries) fruitInv.geometry(g);
      fruitInv.tree(fruit.mesh);
    }
  }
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
    if (beliefs) shared.tree(beliefs.mesh);
    // A detached compile can reach keyVisibility before the first setTier/begin().
    if (!rows.reserve('env:shared',shared.bytes) || !rows.reserve('env:shadow-map',shadowTargetTotalBytes(true))) {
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
  let active: EnvWindow | undefined, epoch = -1, lastShEpoch = -1, shEpochKey = 0, shLastSerial = -1, started = -1, computed = -1, finished = -1;
  let reset = true, swapped = true, hf = 0, perspective = false, last = -Infinity;
  // Preallocated per-frame state & update option records (zero per-frame allocations in begin/compute/shadows/lighting).
  const state: { -readonly [K in keyof LegacyFrame]: LegacyFrame[K] } = {
    camera: fogCam, dt: 0, elapsed: 0, target, env: null as unknown as Readonly<EnvState>,
    mode: 'close', quality: 'high', weatherLayer: true, pixelWorld: 0.01,
  };
  const vegOpts = { camera: fogCam as T.Camera, viewH: 1, on: true };
  const overviewOpts = {
    camera: fogCam as T.Camera, dt: 0, weight: 0, viewW: 1, viewH: 1,
    selectedId: null as number | null, highlightTroopId: null as number | null,
  };
  const fruitOpts = {
    camera: fogCam as T.Camera, viewW: 1, viewH: 1, on: true, hf: 1, perspective: true, daylight: 1,
  };
  const beliefOpts = {
    camera: fogCam as T.Camera, viewW: 1, viewH: 1, on: true, mode: 'close' as 'close' | 'rts', dt: 0,
    selectedId: null as number | null,
  };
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
      const solidFade = solidPrepassOpacity.get(color);
      const alphaCutout = !solidFade && (color.alphaTest > 0 || !!color.alphaTestNode);
      const pre = resources.own(new T.MeshBasicNodeMaterial({
        side: color.side, vertexColors: alphaCutout ? color.vertexColors : false,
        alphaTest: (alphaCutout || solidFade) ? color.alphaTest : 0, opacity: alphaCutout ? color.opacity : 1,
        fog: false, toneMapped: false,
      }));
      pre.positionNode = color.positionNode;
      if (alphaCutout) {
        pre.colorNode = color.colorNode;
        pre.alphaTestNode = color.alphaTestNode;
        pre.opacityNode = color.opacityNode;
      } else if (solidFade) {
        pre.colorNode = vec4(0, 0, 0, solidFade);
        pre.alphaTestNode = color.alphaTestNode;
      } else {
        pre.colorNode = vec4(0, 0, 0, 1);
      }
      // Half-res GTAO needs geometric world normals only; skip heavy multi-texture surface bump graphs
      // (ground/bark/rock) in the prepass while keeping swept normals for boles/knees.
      const needsSweepNormal = o.name.startsWith('boles') || o.name.startsWith('knees');
      const rawMrt = prepassOutputs({
        normalWorld: needsSweepNormal ? (surfaceNormals.get(color) ?? normalWorldGeometry) : normalWorldGeometry,
        roughness: color.roughness,
      }) as T.MRTNode;
      // Ensure every prepass material declares a complete two-slot MRT (output + motionDepth) so MRTNode never sees a sparse slot 0.
      pre.mrtNode = typeof (rawMrt as { merge?: unknown })?.merge === 'function'
        ? basePrepassOut.merge(rawMrt)
        : rawMrt;
      // Half-res GTAO needs solid near/mid opaque geometry only; skip foliage cutouts and thin/distant meshes.
      const skipPrepass = alphaCutout || o.name === 'far-ground' || o.name === 'far-canopy' || o.name === 'twigs' || o.name === 'fallen-fruit' || o.name === 'lianas' || o.name === 'fruit' || o.name === 'limbs' || o.name === 'knees';
      if (!skipPrepass) prepassMaterials.add(pre);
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
  let contactsEligible = false;
  const defaults = {weather:true,canopy:true,fruit:true,territory:false};
  const roots = (win: EnvWindow) => [win.terrain.group,win.vegetation.group,win.water.mesh];
  const prepared = new WeakMap<EnvWindow,WaterSync>();
  const installing = new WeakMap<EnvWindow,Generator<void,void,void>>();
  interface WindowCost {
    name: string; inventory: GpuInventory; release?: () => void;
  }
  interface FoliageEntry {
    readonly tier: FoliageTier;
    readonly fullBytes: number;
    readonly fullLevels: number;
    readonly fullMip0: T.Texture['image'];
    readonly fullMipmaps: T.Texture['mipmaps'];
    highRow: string | null;
  }
  const windows = new WeakMap<EnvWindow,WindowCost>();
  const foliageList: FoliageEntry[] = [];
  let kit: GpuInventory | undefined, nextId = 0;

  function releaseFoliageEntry(entry: FoliageEntry) {
    if (entry.highRow) {
      entry.tier.texture.dispose();
      releaseRow(entry.highRow);
      entry.highRow = null;
      entry.tier.texture.image = entry.fullMip0;
      entry.tier.texture.mipmaps = entry.fullMipmaps;
    } else {
      entry.tier.release();
    }
  }

  function chargeFoliage(maps: Set<T.Texture>, name: string) {
    const added: FoliageEntry[] = [];
    function release() {
      for (let i = 0; i < added.length; i++) {
        const entry = added[i];
        const idx = foliageList.indexOf(entry);
        if (idx >= 0) foliageList.splice(idx, 1);
        releaseFoliageEntry(entry);
      }
    }
    for (const tex of maps) {
      const fullMipmaps = tex.mipmaps.slice() as T.Texture['mipmaps'];
      const fullMip0 = (fullMipmaps[0] ?? tex.image) as T.Texture['image'];
      const fullLevels = fullMipmaps.length;
      const fullBytes = (fullMipmaps as { width: number; height: number }[]).reduce((sum, lvl) => sum + lvl.width * lvl.height * 4, 0);
      const tier = new FoliageTier(tex,name+':leaf:'+tex.id,rows);
      if (!tier.set(true)) {
        release();
        throw new RangeError('Environment GPU budget refused base foliage');
      }
      const entry: FoliageEntry = { tier, fullBytes, fullLevels, fullMip0, fullMipmaps, highRow: null };
      added.push(entry); foliageList.push(entry);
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

  function applyPrepass(enabled: boolean) {
    // Material toggle only; never stamps prepass validity without an actual completed draw.
    for (let i = 0; i < passes.length; i++) {
      const pass = passes[i];
      pass.mesh.material = enabled ? pass.pre : pass.color;
    }
  }
  const markMaterialNeedsUpdate = (o: T.Object3D) => {
    if (!(o instanceof T.Mesh)) return;
    const m = o.material;
    if (Array.isArray(m)) { for (let i = 0; i < m.length; i++) m[i].needsUpdate = true; }
    else if (m) m.needsUpdate = true;
  };
  const surfacePool = createSurfaceMaterialPool(owner, u);
  function invalidateTierMaterials() {
    windowGroup.traverse(markMaterialNeedsUpdate);
    tile.traverse(markMaterialNeedsUpdate);
    surfacePool.invalidate();
  }
  function initializeShadowTarget(rGpu: RenderCapableGpu, target: T.RenderTarget): boolean {
    const hasClear = typeof rGpu.clearDepth === 'function' || typeof rGpu.clear === 'function';
    if (!hasClear || typeof rGpu.setRenderTarget !== 'function') return false;
    const prevRT = rGpu.getRenderTarget?.() ?? null;
    const prevMRT = rGpu.getMRT?.() ?? null;
    const prevAutoClear = rGpu.autoClear;
    const prevClearColor = rGpu.autoClearColor;
    const prevClearDepth = rGpu.autoClearDepth;
    const prevClearStencil = rGpu.autoClearStencil;
    const isReversed = rGpu.reversedDepthBuffer === true;
    const prevPhys = rGpu.getClearDepth?.();
    const prevLogical = prevPhys !== undefined ? (isReversed ? 1 - prevPhys : prevPhys) : undefined;
    const wantLogical = isReversed ? 1 : 0;
    let savedLogicalDepth: number | undefined;
    try {
      rGpu.setMRT?.(shadowMrtFor(target));
      rGpu.setRenderTarget?.(target);
      if (prevLogical !== wantLogical) {
        savedLogicalDepth = prevLogical;
        rGpu.setClearDepth?.(wantLogical);
      }
      if (typeof rGpu.clearDepth === 'function') rGpu.clearDepth();
      else rGpu.clear!(false, true, false);
      return true;
    } finally {
      if (savedLogicalDepth !== undefined) rGpu.setClearDepth?.(savedLogicalDepth);
      if (prevAutoClear !== undefined) rGpu.autoClear = prevAutoClear;
      if (prevClearColor !== undefined) rGpu.autoClearColor = prevClearColor;
      if (prevClearDepth !== undefined) rGpu.autoClearDepth = prevClearDepth;
      if (prevClearStencil !== undefined) rGpu.autoClearStencil = prevClearStencil;
      rGpu.setRenderTarget?.(prevRT);
      rGpu.setMRT?.(prevMRT);
    }
  }
  function renderCascadePass(
    rGpu: RenderCapableGpu | null, canRender: boolean,
    rtTarget: T.RenderTarget | null, transform: CascadeTransform | null,
    group: 'static' | 'dynamic' | 'all', loadExistingDepth: boolean, cascadeIdx: number,
    drawCasters: (cascade: number, group: 'static' | 'dynamic' | 'all') => void,
  ): boolean {
    if (!canRender || !rGpu || !rtTarget || !transform) {
      return (drawCasters(cascadeIdx, group) as unknown) === true;
    }
    const slot = rtTarget === shadowCacheTarget ? 3 : cascadeIdx;
    const cam = shadowCams[slot];
    const shadowMat = cascadeShadowMats[slot];
    cam.matrixWorldInverse.copy(transform.view);
    cam.matrixWorld.copy(transform.view).invert();
    cam.projectionMatrix.copy(transform.projection);
    cam.projectionMatrixInverse.copy(transform.projection).invert();
    const prevRT = rGpu.getRenderTarget?.() ?? null;
    const prevMRT = rGpu.getMRT?.() ?? null;
    const prevOverride = scene.overrideMaterial;
    const prevFn = rGpu.getRenderObjectFunction?.();
    const prevAutoClear = rGpu.autoClear;
    const prevClearColor = rGpu.autoClearColor;
    const prevClearDepth = rGpu.autoClearDepth;
    const prevClearStencil = rGpu.autoClearStencil;
    const isReversed = rGpu.reversedDepthBuffer === true;
    // Three r186 setClearDepth takes logical depth while getClearDepth returns (1 - logical) under reversed depth.
    // Physical clear 0 corresponds to logical 1 under reversed depth; never touch clear depth on load-only passes.
    let savedLogicalDepth: number | undefined;
    const prevShadowOn = rGpu.shadowMap?.enabled;
    activeCasterGroup = group;
    activeCascadeIdx = cascadeIdx;
    activeRenderGpu = rGpu;
    cascadeCallbackInvoked = 0;
    const prevDepthFunc = shadowMat.depthFunc;
    try {
      // Reverse-Z projections always map near -> 1, far -> 0: Three flips LessEqualDepth -> greater-equal when
      // reversedDepthBuffer is true, and keeps GreaterEqualDepth -> greater-equal on normal-depth renderers.
      shadowMat.depthFunc = isReversed ? T.LessEqualDepth : T.GreaterEqualDepth;
      if (rGpu.shadowMap) rGpu.shadowMap.enabled = false;
      rGpu.setMRT?.(shadowMrtFor(rtTarget));
      rGpu.setRenderTarget?.(rtTarget);
      if (loadExistingDepth) {
        rGpu.autoClear = false;
        rGpu.autoClearColor = false;
        rGpu.autoClearDepth = false;
        rGpu.autoClearStencil = false;
      } else {
        rGpu.autoClear = true;
        rGpu.autoClearColor = false;
        rGpu.autoClearDepth = true;
        rGpu.autoClearStencil = false;
        const prevPhys = rGpu.getClearDepth?.();
        const prevLogical = prevPhys !== undefined ? (isReversed ? 1 - prevPhys : prevPhys) : undefined;
        const wantLogical = isReversed ? 1 : 0;
        if (prevLogical !== wantLogical) {
          savedLogicalDepth = prevLogical;
          rGpu.setClearDepth?.(wantLogical);
        }
      }
      scene.overrideMaterial = shadowMat;
      rGpu.setRenderObjectFunction?.(cascadeRenderObject);
      rGpu.render(scene, cam);
      const isLiveWebGpu = rGpu.isWebGPURenderer === true && rGpu.hasInitialized?.() === true;
      const drewByRenderer = isLiveWebGpu || cascadeCallbackInvoked > 0 ||
        (typeof rGpu.setRenderObjectFunction === 'function' && typeof rGpu.renderObject === 'function' && !hasVisibleShadowMesh(scene, cam));
      const drewExternal = (drawCasters(cascadeIdx, group) as unknown) === true;
      return drewByRenderer || drewExternal;
    } finally {
      activeRenderGpu = null;
      activeCasterGroup = 'all';
      activeCascadeIdx = 0;
      shadowMat.depthFunc = prevDepthFunc;
      scene.overrideMaterial = prevOverride;
      if (rGpu.setRenderObjectFunction) rGpu.setRenderObjectFunction(prevFn ?? null);
      if (savedLogicalDepth !== undefined) rGpu.setClearDepth?.(savedLogicalDepth);
      if (prevAutoClear !== undefined) rGpu.autoClear = prevAutoClear;
      if (prevClearColor !== undefined) rGpu.autoClearColor = prevClearColor;
      if (prevClearDepth !== undefined) rGpu.autoClearDepth = prevClearDepth;
      if (prevClearStencil !== undefined) rGpu.autoClearStencil = prevClearStencil;
      if (rGpu.shadowMap && prevShadowOn !== undefined) rGpu.shadowMap.enabled = prevShadowOn;
      rGpu.setRenderTarget?.(prevRT);
      rGpu.setMRT?.(prevMRT);
    }
  }

  function tagCasters(win: EnvWindow) {
    win.terrain.group.traverse(o => { if (o instanceof T.Mesh) casterKind.set(o, 'static'); });
    win.vegetation.group.traverse(o => {
      if (!(o instanceof T.Mesh)) return;
      const n = o.name;
      const isRigidWood = n.startsWith('trunks') || n.startsWith('limbs') || n.startsWith('twigs') ||
        n.startsWith('buttresses') || n.startsWith('boles') || n.startsWith('knees') || n === 'lianas';
      casterKind.set(o, isRigidWood ? 'static' : 'dynamic');
    });
  }

  function isCompleteTier(smoothMode: boolean) {
    const wanted: 'smooth' | 'high' = smoothMode ? 'smooth' : 'high';
    if (shadowTier !== wanted || shTier !== wanted || fogTier !== wanted) return false;
    if (smoothMode ? gtao !== null : gtao === null) return false;
    for (let i = 0; i < foliageList.length; i++) {
      const entry = foliageList[i];
      if (smoothMode) {
        if (entry.highRow !== null) return false;
        if (entry.tier.texture.mipmaps.length !== Math.max(0, entry.fullLevels - 1)) return false;
      } else {
        if (entry.tier.texture.mipmaps.length !== entry.fullLevels) return false;
      }
    }
    return true;
  }

  const fullLedger = options.ledger as FullLedger | undefined;
  const stagedRows: string[] = [];
  const stagedBytes: number[] = [];
  const stagedLeafEntries: FoliageEntry[] = [];
  const stagedLeafNames: string[] = [];
  function abortStagedHigh() {
    for (let i = stagedRows.length - 1; i >= 0; i--) {
      const name = stagedRows[i], bytes = stagedBytes[i];
      // Uncommitted forecast rows never materialized device allocations; trim to 0 before release so 0 B are fenced.
      if (fullLedger && typeof fullLedger.trim === 'function' && bytes > 0) {
        fullLedger.trim(name, bytes);
      }
      rows.release(name);
    }
    stagedRows.length = 0;
    stagedBytes.length = 0;
    stagedLeafEntries.length = 0;
    stagedLeafNames.length = 0;
  }

  function retireHigh() {
    waterOptics?.clear();
    // On downgrade retire ALL promoted resources before requesting any
    // replacement. After a cap drop, retaining even one can prevent the
    // others from ever fitting. C1 keeps their bytes until the GPU fence.
    clearPrepassRecord();
    if (shadowTier === 'high') {
      const oldRow = shadowRowName;
      disposeShadows();
      releaseRow(oldRow);
      shadowRowName = 'env:shadow-map';
    }
    disposeGtao();
    if (shTier === 'high') disposeSh();
    if (fogTier === 'high') disposeFog();
    for (let i = 0; i < foliageList.length; i++) {
      const entry = foliageList[i];
      if (entry.highRow) {
        entry.tier.texture.dispose();
        releaseRow(entry.highRow);
        entry.highRow = null;
        entry.tier.texture.image = entry.fullMip0;
        entry.tier.texture.mipmaps = entry.fullMipmaps;
      } else {
        entry.tier.retireHigh();
      }
    }
    releaseHighBundle();
  }

  function setTier(smoothMode: boolean) {
    if (tierSmooth === smoothMode && isCompleteTier(smoothMode)) return true;
    clearPrepassRecord();
    const prevSmooth = tierSmooth;
    if (smoothMode) {
      tierSmooth = true;
      retireHigh();
      // Smooth allocates 0 B for GTAO; ensure shadow, SH GI, Smooth froxels and foliage fit.
      if (shadowTier !== 'smooth') {
        if (!rows.reserve('env:shadow-map', shadowTargetTotalBytes(true))) return false;
        allocateShadows(true, 'env:shadow-map');
      }
      if (shTier !== 'smooth') {
        if (!rows.reserve('env:sh-gi', shBytes(true))) return false;
        allocateSh(true, 'env:sh-gi');
      }
      if (fogTier !== 'smooth') {
        if (!rows.reserve('env:froxel-fog', fogIntegratedBytes(true))) return false;
        allocateFog(true, 'env:froxel-fog');
        if (perspective && fogObj) {
          const hRow = 'env:froxel-fog:hist';
          if (rows.reserve(hRow, fogHistoryBytes(true))) {
            options.ledger?.own?.(hRow, 'env', fogObj.volumes[0], fogObj.volumes[1]);
            fogHistRowName = hRow;
            fogHistReserved = true;
          }
        }
      }
      for (let i = 0; i < foliageList.length; i++) {
        if (!foliageList[i].tier.set(true)) return false;
      }
      if (prevSmooth !== tierSmooth) invalidateTierMaterials();
      return true;
    }

    // Transactional High tier upgrade:
    const smoothIntact = isCompleteTier(true);
    const hasTrim = typeof fullLedger?.trim === 'function';
    const needShadow = shadowTier !== 'high';
    const needGtao = !gtao;
    const needSh = shTier !== 'high';
    const needFog = fogTier !== 'high';
    let needed = 0;
    if (needShadow) needed += shadowTargetTotalBytes(false);
    if (needGtao) needed += gtaoBytes(false);
    if (needSh) needed += shBytes(false);
    if (needFog) needed += fogIntegratedBytes(false);
    for (let i = 0; i < foliageList.length; i++) {
      const entry = foliageList[i];
      if (entry.fullLevels > 1 && entry.tier.texture.mipmaps.length < entry.fullLevels) needed += entry.fullBytes;
    }

    // 1) Pre-flight headroom when ledger exposes used()/capBytes (zero pending bytes on refusal).
    if (fullLedger && typeof fullLedger.used === 'function' && typeof fullLedger.capBytes === 'number') {
      if (fullLedger.used() + needed > fullLedger.capBytes) {
        if (smoothIntact) {
          tierSmooth = true;
          if (prevSmooth !== tierSmooth) invalidateTierMaterials();
          return true;
        }
        return false;
      }
    }

    // 2) Reserve/release-only ledger (no trim) upgrading from complete Smooth: reserve one atomic High bundle
    //    so refusal reserves 0 rows and fences 0 B, while acceptance commits all High resources atomically.
    stagedRows.length = 0;
    stagedBytes.length = 0;
    stagedLeafEntries.length = 0;
    stagedLeafNames.length = 0;
    let shadowCand = smoothIntact && shadowRowName === 'env:shadow-map' ? 'env:shadow-map:high' : 'env:shadow-map';
    let gtaoCand = 'env:gtao';
    let shCand = smoothIntact && shRowName === 'env:sh-gi' ? 'env:sh-gi:high' : 'env:sh-gi';
    let fogCand = smoothIntact && fogRowName === 'env:froxel-fog' ? 'env:froxel-fog:high' : 'env:froxel-fog';

    if (!hasTrim && options.ledger && smoothIntact) {
      const bundleRow = highBundleSeq === 0 ? 'env:high-bundle' : 'env:high-bundle:' + highBundleSeq;
      if (!rows.reserve(bundleRow, needed)) {
        tierSmooth = true;
        if (prevSmooth !== tierSmooth) invalidateTierMaterials();
        return true;
      }
      highBundleSeq++;
      highBundleRow = bundleRow;
      shadowCand = gtaoCand = shCand = fogCand = bundleRow;
      for (let i = 0; i < foliageList.length; i++) {
        const entry = foliageList[i];
        if (entry.fullLevels > 1 && entry.tier.texture.mipmaps.length < entry.fullLevels) {
          stagedLeafEntries.push(entry);
          stagedLeafNames.push(bundleRow);
        }
      }
    } else {
      // Stage ALL High candidate rows BEFORE modifying or disposing ANY live Smooth resource or row.
      // When aborting under a ledger with trim(), uncommitted forecasts trim to 0 before release (0 B fenced).
      for (let i = 0; i < foliageList.length; i++) {
        const entry = foliageList[i];
        if (entry.fullLevels > 1 && entry.tier.texture.mipmaps.length < entry.fullLevels) {
          const leafCand = entry.tier.name + ':high';
          if (!rows.reserve(leafCand, entry.fullBytes)) {
            abortStagedHigh();
            if (smoothIntact) { tierSmooth = true; if (prevSmooth !== tierSmooth) invalidateTierMaterials(); return true; }
            return false;
          }
          stagedRows.push(leafCand);
          stagedBytes.push(entry.fullBytes);
          stagedLeafEntries.push(entry);
          stagedLeafNames.push(leafCand);
        }
      }
      if (needSh) {
        const bytes = shBytes(false);
        if (!rows.reserve(shCand, bytes)) {
          abortStagedHigh();
          if (smoothIntact) { tierSmooth = true; if (prevSmooth !== tierSmooth) invalidateTierMaterials(); return true; }
          return false;
        }
        stagedRows.push(shCand);
        stagedBytes.push(bytes);
      }
      if (needFog) {
        const bytes = fogIntegratedBytes(false);
        if (!rows.reserve(fogCand, bytes)) {
          abortStagedHigh();
          if (smoothIntact) { tierSmooth = true; if (prevSmooth !== tierSmooth) invalidateTierMaterials(); return true; }
          return false;
        }
        stagedRows.push(fogCand);
        stagedBytes.push(bytes);
      }
      if (needGtao) {
        const bytes = gtaoBytes(false);
        if (!rows.reserve(gtaoCand, bytes)) {
          abortStagedHigh();
          if (smoothIntact) { tierSmooth = true; if (prevSmooth !== tierSmooth) invalidateTierMaterials(); return true; }
          return false;
        }
        stagedRows.push(gtaoCand);
        stagedBytes.push(bytes);
      }
      if (needShadow) {
        const bytes = shadowTargetTotalBytes(false);
        if (!rows.reserve(shadowCand, bytes)) {
          abortStagedHigh();
          if (smoothIntact) { tierSmooth = true; if (prevSmooth !== tierSmooth) invalidateTierMaterials(); return true; }
          return false;
        }
        stagedRows.push(shadowCand);
        stagedBytes.push(bytes);
      }
    }

    // 3) Commit: ALL High reservations succeeded. Install High resources under their committed row names
    //    and release superseded Smooth rows only after commit (genuine live releases remain fenced).
    const prevShadowRow = shadowTier === 'smooth' ? shadowRowName : null;
    const prevShRow = shTier === 'smooth' ? shRowName : null;
    const prevFogRow = fogTier === 'smooth' ? fogRowName : null;
    if (needShadow) allocateShadows(false, shadowCand);
    if (needGtao) allocateGtao(GTAO_WIDTH, GTAO_HEIGHT, gtaoCand);
    if (needSh) allocateSh(false, shCand);
    if (needFog) allocateFog(false, fogCand);
    for (let i = 0; i < stagedLeafEntries.length; i++) {
      const entry = stagedLeafEntries[i], leafCand = stagedLeafNames[i];
      entry.tier.release(); // releases old Smooth leaf row and restores full mipmaps/image on texture
      entry.highRow = leafCand;
      rows.claim(leafCand, entry.tier.texture);
      entry.tier.texture.needsUpdate = true;
    }
    if (prevShadowRow && prevShadowRow !== shadowRowName) releaseRow(prevShadowRow);
    if (prevShRow && prevShRow !== shRowName) releaseRow(prevShRow);
    if (prevFogRow && prevFogRow !== fogRowName) releaseRow(prevFogRow);
    stagedRows.length = 0;
    stagedBytes.length = 0;
    stagedLeafEntries.length = 0;
    stagedLeafNames.length = 0;

    if (!isCompleteTier(false)) return false;
    tierSmooth = false;
    if (prevSmooth !== tierSmooth) invalidateTierMaterials();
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
    minGroundCache.set(win, yield* scanMinGroundSteps(win));
    const maps = windowMaps(win);
    yield;
    // Wet ground captures this window's shore and ripple inputs in bindWaterSteps.
    yield* installSurfaces(win,maps,history,sceneOutputs,surfacePool,true);
    const sync = yield* bindWaterSteps(win.water,maps,win.owner,sceneOutputs,options.unblendedWaterMotion,envLightContext);
    if (options.wave3) bindWave3ShoreProbe(win,light,envLightContext.smooth);
    crownImpostors?.install(win);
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
    view, sky, light, keyVisibilityFast, irradianceChimp, overview, setTier, retireHigh, wave4,
    renderWave3(gpu,frame,target,shown) {
      if (!waterOptics) return false;
      check(frame);
      crownImpostors?.update(frame,shown);
      waterOptics.render(gpu,scene,frame,target,shown);
      return true;
    },
    clearWave3Water() { waterOptics?.clear(); },
    releaseWave3Window(win) {
      if (win !== active) return;
      wave4?.unmount(win);
      waterOptics?.dispose();
      crownImpostors?.dispose();
    },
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
      surfacePool.resetSeeds();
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
      wave4?.mount(win,nextEpoch,sync.physicalResources);
      if (active) {
        active.vegetation.beginDynamics(started,0,0,0,true);
        windowGroup.remove(...roots(active));
        if (active!==win) windows.get(active)?.release?.();
      }
      windowGroup.add(...roots(win));
      waterOptics?.mount(win.water,sync,nextEpoch);
      crownImpostors?.mount(win,nextEpoch);
      for (let i = tilePasses; i < passes.length; i++) prepassMaterials.delete(passes[i].pre);
      passes.length=tilePasses;
      register(terrain.group,win.owner); register(vegetation.group,win.owner);
      tagCasters(win);
      active=win; epoch=nextEpoch; swapped=true;
      activeMinGround=minGroundCache.get(win) ?? scanMinGround(win);
      staticVersion++;
      staticCache.invalidate();
      cascadeDrawnEver[0] = cascadeDrawnEver[1] = cascadeDrawnEver[2] = false;
      shadowReady.value = 0;
      clearPrepassRecord();
      started=computed=finished=-1;
    },
    setPrepass(enabled) {
      applyPrepass(enabled);
    },
    prepassDepthReady(s, target) {
      if (!prepassRecord.published || tierSmooth || !perspective) return false;
      if (started !== s || prepassRecord.serial !== s || prepassRecord.target !== target || prepassRecord.writers < 1) return false;
      if (!target || target.width !== prepassRecord.width || target.height !== prepassRecord.height) return false;
      const depth = target.depthTexture as (T.DepthTexture & { renderTarget?: T.RenderTarget | null }) | null | undefined;
      if (!depth || depth !== prepassRecord.depth || depth.renderTarget !== target) return false;
      const textures = target.textures;
      if (!textures || textures.length < 2 || textures[1] !== prepassRecord.normals || textures[0] === prepassRecord.normals) return false;
      if (texWidth(depth) !== prepassRecord.width || texHeight(depth) !== prepassRecord.height) return false;
      if (texWidth(textures[1]) !== prepassRecord.width || texHeight(textures[1]) !== prepassRecord.height) return false;
      return true;
    },
    begin(frame,loads) {
      check(frame);
      if (loads.serial!==frame.serial || loads.count>MAX_ACTORS) throw Error('Invalid same-frame supports');
      if (started===frame.serial) return;
      clearPrepassRecord();
      if (!setTier(frame.smooth)) throw new RangeError('Environment GPU tier awaits retirement');
      const { win, camera, env, elapsed, dt }=frame;
      const layers=view.layers ?? defaults;
      reset=swapped || frame.cut || frame.resetHistory || elapsed<last;
      started=frame.serial; computed=finished=-1;
      wave4?.settleBeforeReset(reset || frame.simRate >= 180);
      win.vegetation.beginDynamics(started,frame.focusX,frame.focusZ,frame.simRate,reset);
      u.uTime.value=elapsed; u.uWet.value=env.wet; u.uRain.value=layers.weather ? env.rain : 0;
      u.uWind.value=env.wind*(frame.reducedMotion ? .3 : 1); u.uWindDir.value.copy(env.windDir);
      wave4?.begin(frame,loads);
      perspective=!!(camera as T.PerspectiveCamera).isPerspectiveCamera;
      if (view.target) target.copy(view.target);
      else target.set(frame.focusX,win.terrain.walkable(frame.focusX,frame.focusZ)+.6,frame.focusZ);
      hf=view.frameHeight ?? (perspective ? camera.position.distanceTo(target) : 1)*2/camera.projectionMatrix.elements[5];
      const viewH=view.viewH ?? frame.height, viewW=view.viewW ?? frame.width;
      state.camera=camera; state.dt=dt; state.elapsed=elapsed; state.target=target; state.env=env;
      state.mode=perspective?'close':'rts'; state.quality=frame.smooth?'medium':'high';
      state.weatherLayer=layers.weather; state.pixelWorld=(perspective ? 2/camera.projectionMatrix.elements[5] : hf)/viewH;
      // Admit base overview before committing effective overview weight so refusal never hides terrain or floats fruit marks.
      if (overview && overviewCanopyInv && !overviewReserved) {
        if (rows.reserve('env:field-overview', overviewCanopyInv.bytes)) {
          overviewCanopyInv.claim(options.ledger, 'env:field-overview');
          overviewReserved = true;
        }
      }
      const overviewAdmitted = !overview || !overviewCanopyInv || overviewReserved;
      const weight = overview && overviewAdmitted ? overviewWeight(hf, perspective) : 0;
      rig.setOverviewWeight(weight);
      sky.update(state,perspective);
      const cloudDt = frame.simRate > 0 ? dt : 0;
      cloudSheet.update(cloudDt,env.windDir,u.uWind.value,env.cloud,env.daylight,u.uKeyDir.value);
      u.uCloudAmt.value=env.cloud*env.daylight;
      // Fit E2 reverse-Z cascades from this frame's unjittered camera, then fit
      // the shared key shadow camera to cover the active CSM reach for culler.update.
      const singleCascade = frame.smooth || !perspective || frame.farRTS || activeShadowMaps.length < CSM_CASCADES;
      if (perspective) {
        const cam = camera as T.PerspectiveCamera & { _reversedDepth?: boolean; reversedDepth?: boolean };
        fitInput.camera = cam;
        fitInput.keyDir = u.uKeyDir.value;
        fitInput.reversedDepth = cam._reversedDepth === true || cam.reversedDepth === true;
        fitInput.single = singleCascade;
        // Single-cascade Smooth perspective focuses its 1024^2 map on the 22 m close-up reach (matching Wave 1 Smooth 24 m span).
        fitInput.maxFar = singleCascade ? 22 : CSM_MAX_FAR;
        const fits = cascadeFitter.fit(fitInput as FitInput);
        for (let i = 0; i < CSM_CASCADES; i++) usedTransforms[i] = fits[i].empty ? null : fits[i];
        const plan = cascadeFitter.plan;
        const slice = rig.keySource === 'moon' ? 32 : 26+16*T.MathUtils.smoothstep(u.uKeyDir.value.y,.1,.28);
        const csmReach = plan.active > 0 ? plan.far[plan.active - 1] : slice;
        rig.followShadowFitted(camera,target,Math.max(slice,csmReach),win.terrain.height);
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
      // Only hard scene cuts/swaps invalidate C1 static cache; purely temporal resetHistory does not move rigid terrain/wood.
      if (swapped || frame.cut) staticCache.invalidate();
      win.terrain.update();
      win.vegetation.setQuality(state.quality);
      win.water.envBoost.value=.45/Math.max(.02,scene.environmentIntensity);
      win.water.perspective.value=+perspective;
      win.vegetation.canopy.visible=layers.canopy;
      vegOpts.camera = camera; vegOpts.viewH = viewH; vegOpts.on = layers.fruit;
      weather!.update(state);
      u.uCloudOffset.value.copy(cloudSheet.offset.value);
      territory.update(world,dt,elapsed,layers.territory,view.highlightTroopId ?? null,env.daylight,win.terrain.height);
      markers.update(world,elapsed,win.terrain.walkable);
      windowGroup.visible=!field || weight<1;
      tile.visible=windowGroup.visible && perspective;
      overview?.setHole(win.origin[0],win.origin[1],windowGroup.visible ? FIELD_RING_OUTER : 0);
      if (overview) {
        overviewOpts.camera = camera; overviewOpts.dt = dt; overviewOpts.weight = weight;
        overviewOpts.viewW = viewW; overviewOpts.viewH = viewH;
        overviewOpts.selectedId = view.selectedId ?? null; overviewOpts.highlightTroopId = view.highlightTroopId ?? null;
        overview.update(world,overviewOpts);
        if (!overviewAdmitted) {
          overview.group.visible = false;
        }
        if (overview.group.visible && overviewExtraInv && !overviewExtraReserved) {
          let needsExtra = false;
          const children = overview.group.children;
          for (let i = 0; i < children.length; i++) {
            const c = children[i];
            if (c !== overviewCanopyMesh && c.visible) { needsExtra = true; break; }
          }
          if (needsExtra) {
            if (rows.reserve('env:field-overview-extra', overviewExtraInv.bytes)) {
              overviewExtraInv.claim(options.ledger, 'env:field-overview-extra');
              overviewExtraReserved = true;
            } else {
              for (let i = 0; i < children.length; i++) {
                const c = children[i];
                if (c !== overviewCanopyMesh) c.visible = false;
              }
            }
          }
        }
      }
      if (fruit) {
        fruitOpts.camera = camera; fruitOpts.viewW = viewW; fruitOpts.viewH = viewH;
        fruitOpts.on = layers.fruit && overviewAdmitted; fruitOpts.hf = hf; fruitOpts.perspective = perspective; fruitOpts.daylight = env.daylight;
        fruit.update(world,fruitOpts);
        if (fruit.mesh.visible && fruitInv && !fruitReserved) {
          if (rows.reserve('env:field-fruit', fruitInv.bytes)) {
            fruitInv.claim(options.ledger, 'env:field-fruit');
            fruitReserved = true;
          } else {
            fruit.mesh.visible = false;
          }
        }
      }
      if (beliefs) {
        beliefOpts.camera = camera; beliefOpts.viewW = viewW; beliefOpts.viewH = viewH;
        beliefOpts.on = layers.fruit; beliefOpts.mode = state.mode; beliefOpts.dt = dt;
        beliefOpts.selectedId = view.selectedId ?? null;
        beliefs.update(world,beliefOpts);
      }
    },
    compute(_gpu,frame,poses) {
      check(frame);
      if (started!==frame.serial || poses.serial!==started) throw Error('Stale environment poses');
      if (computed===started) return;
      keep(frame,poses,view,hf,reset);
      const { vegetation, terrain } = frame.win;
      const eligible = perspective && state.quality === 'high'; // The joined path always supplies vegOpts.
      currentPoses=poses;
      try { vegetation.updateFeeding(world,feed,target,frame.dt,frame.reducedMotion); }
      finally { currentPoses=undefined; }
      // Feeding caches the final proxies, but its contact gate is latched by the post-cull vegetation update.
      // Refresh the capsules when that gate differs from this frame's view.
      if (swapped || eligible !== contactsEligible) {
        vegetation.contacts.update(target.x,target.z,eligible ? poses : undefined,terrain.walkable);
        if (!eligible && contactsEligible) {
          pixels.fill(0);
          stamp.needsUpdate = true;
        }
      }
      updateStamp(frame.win,u,stamp,pixels);
      wave4?.compute(frame,poses);
      frame.win.culler.update(frame.camera,rig.key,perspective,hf,true);
      vegetation.update(world,state.quality,frame.env.daylight,perspective,vegOpts);
      contactsEligible = eligible;
      const { water }=poses;
      if (!reset && frame.simRate<180) for (let i=0;i<Math.min(water.count,MAX_WATER);i++) {
        const j=8*i, d=water.data;
        frame.win.water.ripple(d[j],d[j+1],Math.abs(d[j+6])*12,frame.elapsed);
      }
      syncWater();
      history.upload(u,frame.currVP,reset);
      computed=started;
    },
    /**
     * Render E2 cascade depth targets. When `gpu` supports render/setRenderTarget,
     * env-passes binds each depth target + reversed-Z cascade camera, selects the
     * caster group (`static` rigid terrain/wood vs `dynamic` foliage + actors vs `all`),
     * clears reversed depth to 0 (or loads restored C1 static depth for `1:dynamic`),
     * renders `scene`, and invokes `drawCasters(cascade, group)` while the target is bound
     * for any Wave 2 scene-side proxy draws. On non-rendering mocks, a cascade is marked
     * drawn only when `drawCasters` explicitly returns `true`; otherwise `shadowReady`
     * stays 0 and `keyVisibility` falls back cleanly to cover + cloud transmittance.
     */
    shadows(gpu,frame,drawCasters) {
      check(frame);
      const rGpu = gpu as unknown as RenderCapableGpu | null;
      const canRender = !!rGpu && typeof rGpu.render === 'function' && typeof rGpu.setRenderTarget === 'function';
      const single = frame.smooth || !perspective || frame.farRTS || activeShadowMaps.length < CSM_CASCADES;
      const plan = perspective ? cascadeFitter.plan : orthoPlan;
      const keyDot = Math.min(1, Math.max(-1, lastShadowKeyDir.dot(u.uKeyDir.value)));
      const keyDrifted = Math.acos(keyDot) * 180 / Math.PI >= CSM_KEY_DRIFT_DEG;
      // Separate hard scene/sun invalidation from purely temporal resetHistory.
      const woodChanged = movingWood?.update(u.uWind.value);
      const staticInvalidated = swapped || frame.cut || keyDrifted || woodChanged === true;
      if (staticInvalidated) {
        lastShadowKeyDir.copy(u.uKeyDir.value);
        // Invalidate prior cache & readiness immediately so any failure or throw never retains stale state.
        staticCache.invalidate();
        cascadeDrawnEver[0] = cascadeDrawnEver[1] = cascadeDrawnEver[2] = false;
        shadowReady.value = 0;
      }
      const canCopy = typeof (gpu as { copyTextureToTexture?: unknown } | null)?.copyTextureToTexture === 'function';
      drawnCascades[0] = drawnCascades[1] = drawnCascades[2] = false;
      // Precompute schedule & clear readiness for all cascades required this frame so thrown draws never leave stale flags.
      for (let i = 0; i < CSM_CASCADES; i++) {
        const step = cascadeSteps[i];
        if (i >= plan.active) {
          step.draw = step.redrawStatic = step.restore = false;
          step.group = 'all';
          cascadeDrawnEver[i] = false;
        } else if (i === 1 && !single) {
          cacheInput.fit = cascadeFitter.fits[1];
          cacheInput.keyDir = u.uKeyDir.value;
          cacheInput.epoch = epoch;
          cacheInput.cut = staticInvalidated;
          cacheInput.staticVersion = staticVersion;
          const dirty = staticCache.dirty(cacheInput as CacheInput);
          scheduleCascade(1, frame.serial, staticInvalidated, dirty, false, step);
          if (step.draw) cascadeDrawnEver[1] = false;
        } else {
          scheduleCascade(i, frame.serial, staticInvalidated, false, single, step);
          if (step.draw) cascadeDrawnEver[i] = false;
        }
      }
      try {
        for (let i = 0; i < plan.active; i++) {
          const step = cascadeSteps[i];
          if (i === 1 && !single) {
            if (step.redrawStatic) {
              // Invalidate C1 cache BEFORE overwriting so a throwing or no-op static redraw never leaves stale cache valid.
              staticCache.invalidate();
              const drewStatic = renderCascadePass(rGpu, canRender, shadowCacheTarget, cascadeFitter.fits[1], 'static', false, 1, drawCasters);
              if (drewStatic) staticCache.store(cacheInput as CacheInput);
            }
            let restored = false;
            if (step.restore && staticCache.valid && shadowCacheTex && activeShadowMaps[1] && canCopy) {
              try {
                // Initialize cold/recreated C1 target through the renderer before copying static depth so r186
                // Textures.updateRenderTarget and Renderer._renderScene do not recreate or clearDepth() the copy.
                if (!c1TargetInitialized && canRender && rGpu && shadowTargets[1]) {
                  if (initializeShadowTarget(rGpu, shadowTargets[1])) {
                    c1TargetInitialized = true;
                  }
                }
                restoreStaticDepth(gpu, shadowCacheTex, activeShadowMaps[1]);
                restored = true;
              } catch (err) {
                staticCache.invalidate();
                throw err;
              }
            }
            usedTransforms[1] = restored ? staticCache.rendered : cascadeFitter.fits[1];
            if (step.draw) {
              // Only load-only dynamic draw when static depth was actually restored; otherwise clear and draw all.
              const group = restored ? step.group : 'all';
              const drewDyn = renderCascadePass(rGpu, canRender, shadowTargets[1] ?? null, usedTransforms[1], group, restored, 1, drawCasters);
              if (drewDyn) {
                if (!restored && canRender && shadowTargets[1]) c1TargetInitialized = true;
                drawnCascades[1] = true;
                cascadeDrawnEver[1] = true;
              }
            }
          } else if (step.draw) {
            const drew = renderCascadePass(rGpu, canRender, shadowTargets[i] ?? null, usedTransforms[i], step.group, false, i, drawCasters);
            if (drew) {
              drawnCascades[i] = true;
              cascadeDrawnEver[i] = true;
            }
          }
        }
      } finally {
        let allActiveReady = plan.active > 0;
        for (let i = 0; i < CSM_CASCADES; i++) {
          const ready = i < plan.active && cascadeDrawnEver[i];
          publishedTransforms[i] = ready ? usedTransforms[i] : null;
          if (i < plan.active && !ready) allActiveReady = false;
        }
        cascadeUniforms.update(publishedTransforms, frame.camera, plan, drawnCascades);
        shadowReady.value = allActiveReady ? 1 : 0;
      }
    },
    lighting(gpu,frame,rt) {
      // Never expose depth reuse until this lighting pass succeeds end-to-end.
      prepassRecord.published = false;
      try {
        check(frame);
      } catch (err) {
        clearPrepassRecord();
        throw err;
      }
      const rGpu = gpu as unknown as RenderCapableGpu | null;
      const canRender = !!rGpu && typeof rGpu.render === 'function';

      // Default GTAO disabled until a verified prepass + compute dispatch succeeds (including on throws).
      gtaoEnabled.value = 0;

      // GTAO requires a verified same-serial depth+normal prepass with matching even dimensions <= 1920x1200
      // where depth and slot-1 motionDepth belong to the same RenderTarget and >= 1 registered normal writer drew.
      const dw = texWidth(rt?.depth), dh = texHeight(rt?.depth);
      const nw = texWidth(rt?.motionDepth), nh = texHeight(rt?.motionDepth);
      const dimsValid = dw >= 2 && dh >= 2 && dw === nw && dh === nh &&
        (dw & 1) === 0 && (dh & 1) === 0 && dw <= GTAO_WIDTH * 2 && dh <= GTAO_HEIGHT * 2;
      const origRT = rGpu?.getRenderTarget?.() ?? null;
      const origMRT = rGpu?.getMRT?.() ?? null;
      try {
        if (canRender && typeof (rGpu as { hasInitialized?: unknown }).hasInitialized === 'function') sky.refresh(gpu,state,frame.cut);
        const preTarget = dimsValid ? resolvePrepassTarget(rt, dw, dh) : null;
        if (!gtao || frame.smooth || !perspective || !preTarget || !prepassOutputs ||
            !canRender || typeof rGpu.setRenderTarget !== 'function' || passes.length === 0) {
          clearPrepassRecord();
        } else {
          const recordMatches =
            prepassRecord.serial === frame.serial &&
            prepassRecord.target === preTarget &&
            prepassRecord.depth === rt.depth &&
            prepassRecord.normals === rt.motionDepth &&
            prepassRecord.width === dw &&
            prepassRecord.height === dh &&
            prepassRecord.writers >= 1;
          if (!recordMatches) {
            clearPrepassRecord();
            const prevFn = rGpu.getRenderObjectFunction?.();
            const prevAutoClear = rGpu.autoClear;
            const prevClearColor = rGpu.autoClearColor;
            const prevClearDepth = rGpu.autoClearDepth;
            const prevClearStencil = rGpu.autoClearStencil;
            const isReversed = rGpu.reversedDepthBuffer === true;
            const prevPhys = rGpu.getClearDepth?.();
            const prevLogical = prevPhys !== undefined ? (isReversed ? 1 - prevPhys : prevPhys) : undefined;
            const wantLogical = isReversed ? 1 : 0;
            let savedLogicalDepth: number | undefined;
            const prevShadowOn = rGpu.shadowMap?.enabled;
            activeRenderGpu = rGpu;
            prepassWritersSubmitted = 0;
            try {
              if (rGpu.shadowMap) rGpu.shadowMap.enabled = false;
              rGpu.setMRT?.(prepassMRT);
              rGpu.setRenderTarget?.(preTarget);
              rGpu.autoClear = true;
              rGpu.autoClearColor = true;
              rGpu.autoClearDepth = true;
              rGpu.autoClearStencil = false;
              if (prevLogical !== wantLogical) {
                savedLogicalDepth = prevLogical;
                rGpu.setClearDepth?.(wantLogical);
              }
              applyPrepass(true);
              rGpu.setRenderObjectFunction?.(prepassRenderObject);
              rGpu.render(scene, frame.camera);
              if (prepassWritersSubmitted >= 1 && resolvePrepassTarget(rt, dw, dh) === preTarget) {
                prepassRecord.serial = frame.serial;
                prepassRecord.target = preTarget;
                prepassRecord.depth = rt.depth;
                prepassRecord.normals = rt.motionDepth;
                prepassRecord.width = dw;
                prepassRecord.height = dh;
                prepassRecord.writers = prepassWritersSubmitted;
                preTarget.addEventListener('dispose', onPrepassTargetDispose);
              }
            } finally {
              activeRenderGpu = null;
              applyPrepass(false);
              if (rGpu.setRenderObjectFunction) rGpu.setRenderObjectFunction(prevFn ?? null);
              if (savedLogicalDepth !== undefined) rGpu.setClearDepth?.(savedLogicalDepth);
              if (prevAutoClear !== undefined) rGpu.autoClear = prevAutoClear;
              if (prevClearColor !== undefined) rGpu.autoClearColor = prevClearColor;
              if (prevClearDepth !== undefined) rGpu.autoClearDepth = prevClearDepth;
              if (prevClearStencil !== undefined) rGpu.autoClearStencil = prevClearStencil;
              if (rGpu.shadowMap && prevShadowOn !== undefined) rGpu.shadowMap.enabled = prevShadowOn;
              // Detach BOTH RT and MRT immediately after prepass so compute reads detached attachments.
              rGpu.setRenderTarget?.(null);
              rGpu.setMRT?.(null);
            }
          }
        }

        const verifiedTarget = dimsValid ? resolvePrepassTarget(rt, dw, dh) : null;
        const prepassValid =
          verifiedTarget !== null &&
          prepassRecord.target === verifiedTarget &&
          prepassRecord.serial === frame.serial &&
          prepassRecord.depth === rt?.depth &&
          prepassRecord.normals === rt?.motionDepth &&
          prepassRecord.width === dw &&
          prepassRecord.height === dh &&
          prepassRecord.writers >= 1;
        if (prepassValid) wave4?.finish(frame.serial,gpu);
        if (gtao && !frame.smooth && perspective && dimsValid && prepassValid &&
            typeof (gpu as { compute?: unknown } | null)?.compute === 'function') {
          const gw = dw >> 1, gh = dh >> 1;
          if (gtao.width !== gw || gtao.height !== gh) allocateGtao(gw, gh);
          gtaoDepthRef = rt.depth as T.DepthTexture;
          gtaoNormalsRef = rt.motionDepth;
          gtaoDepthIn.value = gtaoDepthRef;
          gtaoNormalsIn.value = gtaoNormalsRef;
          if (reset) gtaoPhase = 0;
          rGpu?.setRenderTarget?.(null);
          rGpu?.setMRT?.(null);
          gtao.uniforms.update(frame.camera as T.PerspectiveCamera, u.uKeyDir.value, gtaoPhase, true);
          gpu.compute(gtaoKernels!);
          gtaoPhase = (gtaoPhase + 1) % GTAO_PHASES;
          gtaoEnabled.value = 1;
        } else {
          if (reset) gtaoPhase = 0;
          gtaoEnabled.value = 0;
        }

        if (sh && typeof (gpu as { compute?: unknown } | null)?.compute === 'function') {
          lastShGpu = gpu as unknown as { _attributes?: { delete?(attr: unknown): void } };
          rGpu?.setRenderTarget?.(null);
          rGpu?.setMRT?.(null);
          gridFrame.originX = frame.win.origin[0];
          gridFrame.originZ = frame.win.origin[1];
          gridFrame.minGround = activeMinGround;
          const skyScale = rig.hemi.intensity / Math.PI + scene.environmentIntensity * 1.62;
          probeLight.zenith.copy(rig.hemi.color).multiplyScalar(skyScale);
          probeLight.horizon.copy(rig.hemi.color).lerp(rig.fogColor, .45).multiplyScalar(skyScale * .95);
          probeLight.keyRadiance.copy(rig.key.color).multiplyScalar(rig.key.intensity);
          probeLight.keyDir.copy(u.uKeyDir.value);
          probeLight.leafAlbedo.setRGB(.34, .44, .22);
          probeLight.earthAlbedo.copy(rig.hemi.groundColor).multiplyScalar(1.0).addScalar(.08 + scene.environmentIntensity * .42);
          probeLight.wet = frame.env.wet;
          if (shLastSerial !== frame.serial) {
            shLastSerial = frame.serial;
            if (epoch !== lastShEpoch || frame.resetHistory) {
              lastShEpoch = epoch;
              shEpochKey++;
            }
          }
          const regime = (rig.keySource === 'moon' ? 1 : 0) | ((frame.env.flash ?? 0) > .05 ? 2 : 0);
          sh.update(gpu, gridFrame, probeLight, shEpochKey, regime, frame.elapsed);
          shMin.value.copy(sh.uniforms.min.value);
          shReady.value = 1;
        }
        if (fogObj) {
          if (perspective) {
            fogObj.uniforms.tail.value.y = 1;
            const camSpeed = reset || frame.dt <= 0 ? 0 : frame.camera.position.distanceTo(prevCamPos) / frame.dt;
            // Hold froxel slice jitter at exact midpoint (0.5 via serial 0) and freeze wind advection when paused & stationary
            // so a still scene does not beat with Halton base-2 period-4 luminance oscillation while keeping full GPU work active.
            const pausedStill = frame.simRate === 0 && camSpeed <= 0.01 && !reset && !frame.cut;
            if (reset || frame.cut) fogElapsed = frame.elapsed;
            else if (!pausedStill) fogElapsed += frame.dt;
            fogFrame.camera = fogCam;
            fogFrame.previousViewProjection = frame.prevVP;
            fogFrame.serial = pausedStill ? 0 : frame.serial;
            fogFrame.elapsed = fogElapsed;
            fogFrame.hourEAT = frame.env.hour;
            fogFrame.humidity = frame.env.humidity;
            fogFrame.rain = (view.layers ?? defaults).weather ? frame.env.rain : 0;
            fogFrame.wind = u.uWind.value;
            fogFrame.windDir.copy(frame.env.windDir);
            fogFrame.keyDir.copy(u.uKeyDir.value);
            fogFrame.keyRadiance.copy(rig.key.color).multiplyScalar(rig.key.intensity * .85);
            fogFrame.ambient.copy(rig.fogColor).multiplyScalar(.36);
            fogFrame.moonDir.copy(frame.env.moonDir);
            fogFrame.moonRadiance.setRGB(.55, .66, 1).multiplyScalar(frame.env.moonLight * frame.env.night * (1 - frame.env.cloud * .8) * .6);
            fogFrame.flash.copy(rig.flash.color).multiplyScalar(rig.flash.intensity * .25);
            fogFrame.clearance = true;
            fogFrame.reset = reset;
            fogFrame.cut = frame.cut;
            fogFrame.speed = camSpeed;
            fogObj.update(fogFrame as FogFrame);
            fogViewProjU.value.multiplyMatrices(fogObj.uniforms.projection.value, fogObj.uniforms.view.value);
            if (fogKernels && typeof (gpu as { compute?: unknown } | null)?.compute === 'function') {
              let histReady = fogHistReserved;
              if (!histReady) {
                const histBytes = fogHistoryBytes(fogTier === 'smooth');
                const hRow = fogRowName === highBundleRow ? 'env:froxel-fog:hist' : fogRowName + ':hist';
                if (rows.reserve(hRow, histBytes)) {
                  options.ledger?.own?.(hRow, 'env', fogObj.volumes[0], fogObj.volumes[1]);
                  fogHistRowName = hRow;
                  fogHistReserved = true;
                  histReady = true;
                }
              }
              if (histReady) {
                rGpu?.setRenderTarget?.(null);
                rGpu?.setMRT?.(null);
                gpu.compute(fogKernels[fogParity]);
                fogParity = 1 - fogParity;
              } else {
                fogObj.uniforms.tail.value.y = 0;
              }
            }
          } else {
            fogObj.uniforms.tail.value.y = 0;
          }
        }
        const finalTarget = dimsValid ? resolvePrepassTarget(rt, dw, dh) : null;
        prepassRecord.published =
          !frame.smooth &&
          perspective &&
          prepassValid &&
          finalTarget !== null &&
          finalTarget === prepassRecord.target &&
          finalTarget.depthTexture === prepassRecord.depth &&
          finalTarget.textures?.[1] === prepassRecord.normals &&
          finalTarget.width === prepassRecord.width &&
          finalTarget.height === prepassRecord.height;
      } catch (err) {
        clearPrepassRecord();
        throw err;
      } finally {
        surfacePool.resetSeeds();
        rGpu?.setRenderTarget?.(origRT);
        rGpu?.setMRT?.(origMRT);
      }
    },
    afterOpaque(gpu,frame,_rt) { check(frame); wave4?.finish(frame.serial,gpu); },
    finish(serial) {
      if (computed!==serial || finished===serial) return;
      wave4?.finish(serial);
      history.advance();
      prevCamPos.copy(state.camera.position);
      finished=serial; last=state.elapsed; swapped=false;
    },
    dispose() {
      clearPrepassRecord();
      wave4?.dispose();
      waterOptics?.dispose(); crownImpostors?.dispose();
      scene.remove(root); scene.fogNode=originalFog;
      const oldShadowRow = shadowTier !== 'none' ? shadowRowName : null;
      disposeShadows();
      releaseRow(oldShadowRow);
      disposeGtao();
      disposeSh();
      disposeFog();
      for (const curtain of territory.curtains.children) if (curtain instanceof T.Mesh) curtain.geometry.dispose();
      for (let i = 0; i < foliageList.length; i++) releaseFoliageEntry(foliageList[i]);
      foliageList.length = 0;
      releaseHighBundle();
      prepassMaterials.clear();
      surfacePool.clear();
      owner.dispose(); rows.dispose(); active=undefined; passes.length=0;
    },
  };
}
