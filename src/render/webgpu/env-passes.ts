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
import { Fn, If, cameraViewMatrix, float, fog, ivec2, mix, normalWorldGeometry, positionWorld, reference,
  smoothstep, texture, textureLoad, uniform, vec2, vec4, wgslFn } from 'three/tsl';
import type { World } from '../../types';
import { biomeEffects, createSharedUniforms, HEIGHT_HALF, Owner, surfaceOptions, WATER_LEVEL,
  type EnvFrame as LegacyFrame, type SharedUniforms } from '../env/shared';
import { MAX_ACTORS, MAX_WATER } from '../env/env-contract';
import { classify, FADE_WIDTH, FADE_CAPACITY, MAX_TARGETS, MARGIN_IN, nearRadius,
  selectTargets, smooth, STAMP_SIZE, STAMP_STEP, writeFade, type KeepCandidate, type KeepTarget } from '../env/occluders';
import { overviewWeight, runSteps } from '../env/field';
import { casterSources } from '../env/cells';
import { FIELD_RING_OUTER } from '../env/terrain';
import { createOverview, createFruitLayer, type Overview } from '../env/overview';
import type { FieldEnv } from '../env/field-env';
import { EnvOwner, FoliageTier, GpuInventory, Reservations, fieldInventory, packKnees,
  windowInventory, type EnvLedger } from '../env/gpu-resources';
export type { EnvLedger } from '../env/gpu-resources';
import type { FeedSource } from '../env/vegetation';
import { EnvHistory, heightAt, groundAt, installSurfaces, scalar, seedWindowMaps, surfaceMaterial, surfaceNormals, type SceneOutputs } from './tsl-env';
import { bindWaterSteps, type WaterSync } from './tsl-water';
import { createWebGPUSky } from './webgpu-sky';
import { createWebGPUWeather } from './tsl-weather';
import { bindOverview } from './tsl-overview';
import { createWebGPUStimuli, createWebGPUTerritory, createWebGPUBeliefs } from './tsl-overlays';
import type { KibaleMaterialSet } from './kibale-materials';
import type { Crown192 } from '../env/canopy-composition';
import { createFarCrowns } from './far-crowns';
import { createForestFloor, type ForestFloor } from './forest-floor';
import { fallenTrunk, roundToe, sprayClump } from './forest-materials';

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
  /** The creature layer's nests, for the leaves the forest floor module lines them with. */
  nests?: T.InstancedMesh;
}
export interface EnvOptions {
  scene: T.Scene;
  uniforms: SharedUniforms;
  world: World;
  field?: FieldEnv | null;
  container?: HTMLElement;
  view?: EnvView;
  ledger?: EnvLedger;
  kibale?: () => KibaleMaterialSet;
  crowns?: () => Crown192 | null;
  /** The scanned plant meshes, once loaded (forest-floor.ts). They need the scan foliage of `kibale`. */
  plants?: () => ArrayBuffer | null;
  /** Only when C1 FieldSwap reserves windowGpuBytes(win) before prepare and owns its fence. */
  fieldSwapOwnsWindows?: boolean;
  /** Only for a split pass with independently unblended motion. */
  unblendedWaterMotion?: boolean;
  sceneOutputs?: SceneOutputs;
  prepassOutputs?: (o: { normalWorld: Node<'vec3'>; roughness: Node<'float'> | number }) => Node;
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

const oct = wgslFn(`
fn envOct(n: vec3f) -> vec2f {
  let q=n.xy/max(.00001,abs(n.x)+abs(n.y)+abs(n.z));
  let s=select(vec2f(-1),vec2f(1),q>=vec2f(0));
  return .5+.5*select(q,(1.-abs(q.yx))*s,n.z<0.);
}`);

function lightingBridge(u: SharedUniforms, sky: ReturnType<typeof createWebGPUSky>, owner: Owner): LightBridge {
  const { rig } = sky;
  const keyDir = uniform(u.uKeyDir.value);
  const keyRadiance = uniform(u.uKeyColor.value).rgb.mul(3.4);
  const strength = uniform(1).onRenderUpdate(()=>rig.hemi.intensity);
  const top = uniform(rig.hemi.color).mul(strength), ground = uniform(rig.hemi.groundColor).mul(strength);
  const density = uniform(0).onRenderUpdate(()=>rig.fog.near);
  const params = uniform(0).onRenderUpdate(()=>rig.fog.far);
  const cloud = owner.own(u.uNoise.value.clone());
  cloud.magFilter = cloud.minFilter = T.NearestFilter;
  cloud.generateMipmaps=false; cloud.needsUpdate=true;
  // WebGPUUtils would type an unowned depth texture using the portrait
  // target's 4x sample count. This placeholder always has one sample.
  const blank = owner.own(new T.RenderTarget(1,1,{depthBuffer:true}));
  const raw = owner.own(new T.DepthTexture(1,1));
  blank.depthTexture = raw;
  raw.magFilter=raw.minFilter=T.NearestFilter;
  raw.compareFunction=null;
  return {
    keyDir, keyRadiance,
    keyVisibility(p,n) {
      const q=p.xz.mul(.0042).add(uniform(u.uCloudOffset.value)).fract();
      const noise=textureLoad(cloud,ivec2(q.mul((cloud.image as {width:number}).width))).r;
      const light=smoothstep(.46,.66,noise).mul(scalar(u.uCloudAmt)).oneMinus();
      const shadow=rig.key.shadow;
      // The fitted frustum moves both biases every frame: read them live, as three's own shadow node does.
      const bias=reference('bias','float',shadow) as Node<'float'>;
      const pos=uniform(shadow.matrix).mul(vec4(p.add(n.mul(reference('normalBias','float',shadow) as Node<'float'>)),1));
      const c=pos.xyz.div(pos.w);
      // All four loads reference one single-sample depth binding. Explicit-UV
      // texture loads have no update callback, so rebind via the enable uniform.
      const depth=textureLoad(raw,ivec2(0,0));
      const enabled = uniform(0).onRenderUpdate(()=>{
        const map = shadow.map?.depthTexture;
        depth.value = map ?? raw;
        return map ? 1 : 0;
      });
      // Bilinear PCF in texel-centre space. Flip V for WebGPU's top-down
      // rows and clamp each tap so the last texel never reads outside the map.
      const size=uniform(shadow.mapSize);
      const st=vec2(c.x,c.y.oneMinus()).mul(size).sub(.5);
      const base=st.floor(), f=st.fract();
      const reversed = uniform(0).onRenderUpdate(f=>+(f.renderer?.reversedDepthBuffer===true));
      const tap=(x:number,y:number) => {
        const ij=ivec2(base.add(vec2(x,y)).clamp(vec2(0),size.sub(1)));
        const z=textureLoad(depth,ij).r;
        // sky.ts supplies negative bias: move the receiver toward the light
        // in either depth convention before comparing, then filter coverage.
        const behind=reversed.greaterThan(.5).select(c.z.sub(bias).lessThan(z).and(c.z.greaterThan(0)),
          c.z.add(bias).greaterThan(z).and(c.z.lessThan(1)));
        return behind.select(float(1),float(0));
      };
      const coverage=mix(mix(tap(0,0),tap(1,0),f.x),mix(tap(0,1),tap(1,1),f.x),f.y);
      const inside=c.xy.sub(.5).abs();
      const weight=inside.x.max(inside.y).lessThan(.5).select(enabled.mul(scalar(u.uShadowVis)),float(0));
      return light.mul(coverage.mul(weight).oneMinus());
    },
    occlusion: () => vec4(oct(normalWorldGeometry) as Node<'vec2'>,1,1),
    irradiance(p,d) {
      const skyWeight=d.y.mul(.5).add(.5);
      const below=smoothstep(2,17,p.y.sub(heightAt(u,p.xz))).oneMinus();
      const cover=groundAt(u,p.xz).b.mul(below);
      const bounce=uniform(u.uCanopyBounce.value);
      return mix(ground,top,skyWeight).mul(cover.mul(-.72).add(1)).add(bounce.xyz.mul(bounce.w).mul(cover));
    },
    reflection(r,roughness) {
      const glint=r.dot(keyDir).max(0).pow(mix(float(500),float(3),roughness));
      return mix(ground,top,r.y.mul(.5).add(.5)).add(keyRadiance.mul(glint).mul(roughness.oneMinus()));
    },
    air(p) {
      const depth=cameraViewMatrix.mul(vec4(p,1)).z.negate().sub(params.floor()).max(0);
      const edge=p.xz.sub(uniform(u.uOrigin.value)).abs();
      const margin=edge.x.max(edge.y).negate().add(HEIGHT_HALF);
      const h=heightAt(u,p.xz).max(WATER_LEVEL);
      const y=mix(p.y,p.y.sub(h).max(0).add(.2).add(h.sub(.2).max(0).mul(.9)),smoothstep(0,12,margin));
      const q=p.xz.mul(.021);
      const bank=q.x.add(q.y.mul(1.3).sin().mul(1.7)).sin().mul(q.y.mul(.8).sub(q.x.mul(.7).sin().mul(1.3)).sin())
        .mul(.25).add(q.x.mul(2.9).add(q.y.mul(2.3)).sin().mul(.2)).add(.55);
      const mist=y.sub(.2).max(0).mul(-.42).exp().mul(bank).mul(params.fract()).mul(depth.mul(-.05).exp().oneMinus());
      const a=Fn(()=>{
        const amount=depth.mul(density).pow(2).negate().exp().oneMinus().toVar();
        If(params.fract().greaterThan(0),()=>{ amount.assign(amount.max(mist)); });
        return amount.clamp();
      })();
      // At survey scale camera depth spans kilometres across the map. Fade the
      // ground-level air with the overview blend and let its world-space rim
      // handle the transition to the background.
      const air = a.mul(scalar(u.uOverviewWeight).oneMinus());
      return vec4(uniform(rig.fogColor).mul(air),air);
    },
  };
}

export interface MountedEnvironment extends EnvPasses {
  readonly view: EnvView;
  readonly overview?: Overview;
  readonly floor?: ForestFloor;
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

function streamedSurfaces(roots: readonly T.Object3D[], resources: Owner,
                          rebind: (mesh: T.Mesh, material: T.MeshStandardNodeMaterial) => void) {
  const originals = new Map<T.Mesh, T.MeshStandardMaterial>();
  const meshes: T.Mesh[] = [];
  for (const root of roots) root.traverse(obj => {
    if (!(obj instanceof T.Mesh)) return;
    meshes.push(obj);
    if (!obj.userData.shadowOnly && obj.material instanceof T.MeshStandardMaterial) originals.set(obj, obj.material);
  });
  const bindings = meshes.flatMap(mesh => {
    const original = originals.get(casterSources.get(mesh) ?? mesh);
    const options = original && surfaceOptions.get(original);
    if (!original || !options) return [];
    const kind: Exclude<keyof KibaleMaterialSet, 'generation'> | null =
      options.litter ? 'ground' : options.bark || options.log || options.stone ? 'wood'
        : (options.foliage || options.a2c) && original.map ? 'leaves' : null;
    // A crown or shrub trades its wide cards for small sprays when the scanned foliage is in. Its shadow twins keep theirs.
    const cards = kind === 'leaves' && options.wind === 'crown' && !mesh.userData.shadowOnly ? mesh.geometry
      : kind === 'wood' && (mesh.name === 'buttresses' || mesh.name === 'logs') ? mesh.geometry : null;
    return kind ? [{ mesh, original, kind, cards, finer: null as T.BufferGeometry | null,
      base: null as T.MeshStandardNodeMaterial | null, active: null as Owner | null,
      worn: undefined as KibaleMaterialSet[typeof kind] }] : [];
  });
  resources.own({ dispose: () => { for (const binding of bindings) binding.active?.dispose(); } });
  let current: KibaleMaterialSet | undefined;
  return function* (set: KibaleMaterialSet, u: SharedUniforms, history: EnvHistory, outputs?: SceneOutputs): Generator<void, void, void> {
    if (current === set) return;
    // A scan that is being replaced has left the GPU, and a mesh still drawn with it would send it up again. Those
    // change at once and come first. What replaces the older surfaces, which stay, may take a frame a mesh.
    const leaving = (binding: typeof bindings[number]) => !!binding.worn?.scan;
    for (const binding of [...bindings.filter(leaving), ...bindings.filter(binding => !leaving(binding))]) {
      const { mesh, original, kind } = binding;
      if (set[kind] === binding.worn) continue;
      if (!(mesh.material instanceof T.MeshStandardNodeMaterial)) continue;
      binding.base ??= mesh.material;
      const { cards } = binding;
      if (cards) {
        const scan = !!set[kind]?.scan;
        if (scan && !binding.finer) {
          const uvs = cards.getAttribute('uv') as T.BufferAttribute | undefined;
          let left = false;
          if (kind === 'leaves') for (let i = 0; uvs && i < uvs.count; i++) left ||= uvs.getX(i) < .499;
          const finer = binding.finer = resources.own(mesh.name === 'logs' ? fallenTrunk() : kind === 'wood' ? roundToe()
            : sprayClump(left ? 0 : 1, 7 + bindings.indexOf(binding), surfaceOptions.get(original)?.keep ? 14 : 18));
          for (const key of Object.keys(cards.attributes)) if (cards.getAttribute(key) instanceof T.InstancedBufferAttribute) finer.setAttribute(key, cards.getAttribute(key));
          finer.boundingSphere = cards.boundingSphere;
        }
        mesh.geometry = scan ? binding.finer! : cards;
      }
      const materials = set[kind] ? new Owner() : null;
      const color = materials ? surfaceMaterial(mesh, original, u, history, materials, outputs, set) : binding.base;
      mesh.material = color;
      rebind(mesh,color);
      binding.active?.dispose();
      binding.active = materials;
      const atOnce = !!binding.worn?.scan;
      binding.worn = set[kind];
      if (!atOnce) yield;
    }
    current = set;
  };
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
  const sky = createWebGPUSky(scene,u,owner,rows), { rig } = sky;
  // Use a stable PCF footprint in the single-sample scene. The stock
  // per-pixel disk rotation shimmers over small moving cutout shadows.
  Object.assign(rig.key.shadow, {
    filterNode({depthTexture,shadowCoord:q}: {depthTexture:T.DepthTexture;shadowCoord:Node<'vec3'>}) {
      const step = vec2(.75).div(uniform(rig.key.shadow.mapSize)).mul(reference('radius','float',rig.key.shadow));
      const tap = (x:number, y:number) => texture(depthTexture,q.xy.add(step.mul(vec2(x,y)))).compare(q.z) as unknown as Node<'float'>;
      const row = (y:number) => tap(-1,y).add(tap(0,y)).add(tap(1,y));
      return row(-1).add(row(0)).add(row(1)).div(9);
    },
  });
  const light = lightingBridge(u,sky,owner);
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
  const root = new T.Group(), windowGroup = new T.Group(), tile = new T.Group();
  root.add(windowGroup,tile); scene.add(root);
  const territory = createWebGPUTerritory(u,owner), markers = createWebGPUStimuli(owner);
  root.add(territory.curtains,markers.group);
  const fruit = field ? createFruitLayer(world,owner,u.uFieldFruit) : null;
  const overview = field && container ? owner.own(createOverview(world,field.river,u,owner,container)) : undefined;
  const farCrowns = field && options.crowns ? createFarCrowns(field,world.seed,owner,sceneOutputs) : undefined;
  if (farCrowns) windowGroup.add(farCrowns.mesh);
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
    // A detached compile can reach ShadowNode before the first begin().
    if (!rows.reserve('env:shared',shared.bytes) || !rows.reserve('env:shadow-map',1024*1024*8)) {
      scene.remove(root); owner.dispose(); rows.dispose();
      throw new RangeError('Environment GPU budget refused shared resources');
    }
    shared.claim(options.ledger,'env:shared');
    rig.setShadowSize(1024);
    territory.curtains.addEventListener('childadded', ({child}) => {
      const strip = new GpuInventory();
      strip.tree(child);
      rows.require('env:territory:'+child.id,strip.bytes);
      strip.claim(options.ledger,'env:territory:'+child.id);
    });
    territory.curtains.addEventListener('childremoved', ({child}) => rows.release('env:territory:'+child.id));
  }
  let floor: ForestFloor | undefined, floorOwner: Owner | undefined, floorLeaves: KibaleMaterialSet['leaves'], floorAskAt = 0;
  const floorOff: T.Object3D[] = [];
  owner.own({ dispose: () => floorOwner?.dispose() });
  /** The scanned floor stands in for the card tufts and flat litter of close views, and only there. */
  function updateFloor(win: EnvWindow, frame: EnvFrame, set: KibaleMaterialSet | undefined) {
    if (floor && set?.leaves !== floorLeaves) {
      // The foliage array it draws with has left the GPU (another tier's detail is on its way).
      floorOwner!.dispose(); floorOwner = floor = undefined;
      rows.release('env:forest-floor');
      for (const o of floorOff) o.layers.enable(0);
      floorOff.length = 0;
    }
    const file = set?.leaves?.scan && !floor && frame.serial >= floorAskAt && perspective ? options.plants?.() : null;
    if (file && set) {
      const held = new Owner(), made = held.own(createForestFloor(file,world.seed,(mesh,src) => surfaceMaterial(mesh,src,u,history,held,sceneOutputs,set)));
      if (rows.reserve('env:forest-floor',made.bytes)) {
        const inventory = new GpuInventory();
        inventory.tree(made.group); inventory.claim(options.ledger,'env:forest-floor');
        floor = made; floorOwner = held; floorLeaves = set.leaves; root.add(made.group);
      } else {
        // No room now. Asked again in a few seconds: a window or a tier may have left meanwhile.
        held.dispose(); floorAskAt = frame.serial + 240;
      }
    }
    if (!floor) return;
    floor.group.visible = tile.visible;
    if (tile.visible) floor.update(win,frame.camera,frame.cut || reset,view.nests);
    const hide = tile.visible && floor.stats.cells > 0;
    if (hide === floorOff.length > 0 && (!hide || floorOff[0].parent === win.vegetation.group)) return;
    for (const o of floorOff) o.layers.enable(0);
    floorOff.length = 0;
    if (!hide) return;
    for (const o of win.vegetation.group.children) if (['ferns','herbs','root-litter','near-understory','near-litter'].includes(o.name)) floorOff.push(o);
    floorOff.push(...tile.children);
    for (const o of floorOff) o.layers.disable(0);
  }
  const target = new T.Vector3();
  let active: EnvWindow | undefined, epoch = -1, started = -1, computed = -1, finished = -1;
  let state: LegacyFrame, reset = true, swapped = true, hf = 0, perspective = false, last = -Infinity;
  let weather: ReturnType<typeof createWebGPUWeather> | undefined;
  let syncWater: () => void;
  // Keep separate materials so the renderer can cache both pipelines. A
  // mutable mrtNode on the colour material would reuse the first pipeline.
  function prepass(color: T.MeshStandardNodeMaterial) {
    const pre = new T.MeshBasicNodeMaterial({
      side: color.side, vertexColors: color.vertexColors, alphaTest: color.alphaTest,
      opacity: color.opacity, fog: false, toneMapped: false,
    });
    pre.positionNode = color.positionNode;
    pre.colorNode = color.colorNode;
    pre.alphaTestNode = color.alphaTestNode;
    pre.opacityNode = color.opacityNode;
    pre.mrtNode = prepassOutputs?.({
      normalWorld: surfaceNormals.get(color) ?? normalWorldGeometry,
      roughness: color.roughnessNode as T.Node<'float'> ?? color.roughness,
    }) as T.MRTNode;
    return pre;
  }
  interface SurfacePass {
    mesh: T.Mesh;
    color: T.MeshStandardNodeMaterial;
    pre: T.MeshBasicNodeMaterial;
  }
  const passes: SurfacePass[] = [];
  const prepasses = new WeakMap<T.Mesh,SurfacePass>();
  function register(root: T.Object3D, resources: Owner) {
    if (!prepassOutputs) return;
    root.traverse(o=>{
      if (!(o instanceof T.Mesh) || o.userData.shadowOnly) return;
      const color = o.material;
      if (!(color instanceof T.MeshStandardNodeMaterial) || color.transparent) return;
      let pass = prepasses.get(o);
      if (!pass) {
        const entry = {mesh:o,color,pre:prepass(color)};
        prepasses.set(o,entry);
        resources.own({dispose: () => entry.pre.dispose()});
        pass = entry;
      }
      passes.push(pass);
    });
  }
  function rebindPrepass(mesh: T.Mesh, color: T.MeshStandardNodeMaterial) {
    const pass = prepasses.get(mesh);
    if (!pass) return;
    pass.pre.dispose();
    pass.color = color;
    pass.pre = prepass(color);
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
  const streams = new WeakMap<EnvWindow, ReturnType<typeof streamedSurfaces>>();
  const streamTile = options.kibale ? streamedSurfaces([tile], owner, rebindPrepass) : undefined;
  let dressing: { win: EnvWindow; set: KibaleMaterialSet; steps?: Generator<void, void, void> } | null = null;
  const installing = new WeakMap<EnvWindow,Generator<void,void,void>>();
  interface WindowCost {
    name: string; inventory: GpuInventory; release?: () => void;
  }
  const windows = new WeakMap<EnvWindow,WindowCost>();
  const foliage = new Set<FoliageTier>();
  let kit: GpuInventory | undefined, nextId = 0, shadowSize = options.ledger ? 1024 : 0;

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
    if (shadowSize > 1024) {
      rig.key.shadow.map?.dispose();
      rows.release('env:shadow-map');
      shadowSize = 0;
    }
    for (const tier of foliage) tier.retireHigh();
  }

  function setTier(smooth: boolean) {
    const size = smooth ? 1024 : 2048;
    if (smooth) retireHigh();
    // Failed upgrades retain the working lower tier, including its map size.
    if (size !== shadowSize && rows.reserve('env:shadow-map',size*size*8)) shadowSize = size;
    if (!shadowSize) return false;
    rig.setShadowSize(shadowSize);
    // With the scan pack coming, the painted leaf atlas is only a stand-in. Its small tier leaves room for the scans.
    for (const tier of foliage) if (!tier.set(smooth || !!options.plants)) return false;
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
    if (options.kibale) {
      streams.set(win, streamedSurfaces([win.terrain.group, win.vegetation.group], win.owner, rebindPrepass));
    }
    yield* installSurfaces(win,maps,history,sceneOutputs);
    // The surfaces that have arrived go on here, a mesh a step, so the warm-up compiles what will be drawn. Left to
    // the first frame, they held it for a tenth of a second.
    const set = options.kibale?.();
    if (set) yield* streams.get(win)!(set,maps,history,sceneOutputs);
    const sync = yield* bindWaterSteps(win.water,maps,win.owner,sceneOutputs,options.unblendedWaterMotion);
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
    get floor() { return floor; },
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
        scene.fogNode=fog(uniform(rig.fogColor),light.air(positionWorld).a);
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
      const kibale = options.kibale?.();
      if (kibale) {
        // Surfaces that land while a window is on screen go on a mesh a frame: each compiles as it is first drawn.
        if (dressing?.win !== win || dressing.set !== kibale)
          dressing = { win, set: kibale, steps: streams.get(win)?.(kibale, windowMaps(win), history, sceneOutputs) };
        dressing.steps?.next();
        if (streamTile) runSteps(streamTile(kibale, u, history, sceneOutputs));
      }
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
      farCrowns?.update(options.crowns?.() ?? null,...win.origin,frame.height,layers.canopy && weight < 1);
      rig.setOverviewWeight(weight);
      sky.update(state,perspective);
      if (perspective && kibale?.ground?.scan) {
        // Below a closed canopy little of the light is open sky. Take half the blue out and keep its brightness.
        const c = rig.hemi.color, l = .2126*c.r+.7152*c.g+.0722*c.b;
        c.setRGB(T.MathUtils.lerp(c.r,l*1.05,.6),T.MathUtils.lerp(c.g,l*1.01,.6),T.MathUtils.lerp(c.b,l*.82,.6),T.LinearSRGBColorSpace);
      }
      if (perspective) {
        const slice = rig.keySource === 'moon' ? 32 : 26+16*T.MathUtils.smoothstep(u.uKeyDir.value.y,.1,.28);
        rig.followShadowFitted(camera,target,slice,win.terrain.height);
      } else rig.followShadow(target,Math.min(170,hf*viewW/viewH*.62));
      win.terrain.update();
      win.vegetation.setQuality(state.quality);
      win.culler.update(camera,rig.key,perspective,hf,true);
      win.water.envBoost.value=.45/Math.max(.02,scene.environmentIntensity);
      win.water.perspective.value=+perspective;
      win.vegetation.canopy.visible=layers.canopy;
      win.vegetation.update(world,state.quality,env.daylight,perspective,{camera,viewH,on:layers.fruit});
      weather!.update(state);
      territory.update(world,dt,elapsed,layers.territory,view.highlightTroopId ?? null,env.daylight,win.terrain.height);
      markers.update(world,elapsed,win.terrain.walkable);
      windowGroup.visible=!field || weight<1;
      tile.visible=windowGroup.visible && perspective;
      updateFloor(win,frame,kibale);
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
    shadows(_gpu,frame,drawCasters) { check(frame); drawCasters(0,'all'); },
    lighting(gpu,frame,_rt) { check(frame); sky.refresh(gpu,state,frame.cut); },
    // E1 uses the forward air term. The detached HDR copy arrives with E2.
    afterOpaque(_gpu,frame,_rt) { check(frame); },
    finish(serial) {
      if (computed!==serial || finished===serial) return;
      history.advance(); finished=serial; last=state.elapsed; swapped=false;
    },
    dispose() {
      scene.remove(root); scene.fogNode=originalFog;
      for (const curtain of territory.curtains.children) if (curtain instanceof T.Mesh) curtain.geometry.dispose();
      for (const tier of foliage) tier.release();
      owner.dispose(); rows.dispose(); foliage.clear(); active=undefined; passes.length=0;
    },
  };
}
