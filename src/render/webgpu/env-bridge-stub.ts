// The environment boundary of the WebGPU frame, as locked in E/1.1, and a stand-in for the side of it this lane does
// not own.
//
// The types are the contract: the frame loop (scene-webgpu.ts) and the actor materials (tsl-chimp.ts) are written
// against them. The real implementation is exported from ./env-passes and ../env/env-contract by the environment lane;
// integration replaces the import of this file and nothing else.
//
// The stand-in (createStubEnvPasses) keeps the renderer runnable on its own. It binds today's simple environment
// materials and light rig (one shadowed key light, a hemisphere term, distance fog) behind the same interface, so an
// actor material lit through LightBridge draws the same way before and after the swap. Its passes do nothing.
import * as T from 'three/webgpu';
import { cameraPosition, mix, normalWorld, positionWorld, shadow, smoothstep, texture, uniform, vec4 } from 'three/tsl';
import type { PoseSnapshot, PosedProxy } from '../env/camera-rules';
import type { EnvWindow } from '../env/field-env';
import type { EnvState, Owner } from '../env/shared';
import type { createMaterials } from './tsl-materials';
import { octEncode01 } from './webgpu-post';

// ---------------------------------------------------------------------------------------------------------------
// Locked types (E/1.1). Do not change a field here without the same change on the environment side.

export interface KineticProxy extends PosedProxy {
  readonly points: Float64Array;
  readonly vx: number; readonly vy: number; readonly vz: number;
  readonly massKg: number;
  readonly limbContactMask: number;
  readonly eventFlags: number;
  readonly branchSeed: number;
  readonly branchU: number;
  readonly releaseVX: number; readonly releaseVY: number; readonly releaseVZ: number;
  readonly eventSerial: number;
}
export interface PackedRows { readonly data: Float32Array; readonly count: number }
export interface KineticSnapshot extends PoseSnapshot {
  readonly rows: readonly KineticProxy[];
  readonly wakes: PackedRows;
  readonly water: PackedRows;
  readonly bursts: PackedRows;
}
/** At most 160 rows. ids: actor, host tree, limb index, event bits. values: u, kg, approach speed, transfer weight, shake gain, wind x, wind z, 0. */
export interface SupportLoads {
  readonly serial: number;
  readonly count: number;
  readonly ids: Int32Array;
  readonly values: Float32Array;
}
export interface VineAnchors { serial: number; count: number; readonly ids: Int32Array; readonly ends: Float32Array }
export interface FruitEvents { count: number; readonly data: Float32Array }
export interface DynamicsQueries {
  vineAnchors(out: VineAnchors): void;
  fruitDrops(out: FruitEvents): void;
  fruitSettled(fruitId: number, x: number, y: number, z: number): void;
}

export interface EnvFrame {
  readonly serial: number;
  readonly epoch: number;
  readonly win: EnvWindow;
  readonly env: Readonly<EnvState>;
  readonly camera: T.Camera;
  readonly prevVP: T.Matrix4;
  readonly currVP: T.Matrix4;
  readonly dt: number;
  readonly elapsed: number;
  readonly simRate: number;
  readonly focusX: number;
  readonly focusZ: number;
  readonly width: number;
  readonly height: number;
  readonly smooth: boolean;
  readonly farRTS: boolean;
  readonly reducedMotion: boolean;
  readonly cut: boolean;
  readonly resetHistory: boolean;
}
export interface EnvTargets {
  readonly output: T.Texture;
  readonly motionDepth: T.Texture;
  readonly depth: T.Texture;
  readonly hiZ: readonly T.Texture[];
}
/**
 * Actor lighting. World positions and unit directions. keyDir points toward the light; keyRadiance is scene-linear,
 * before cosine, BRDF, exposure and visibility. occlusion() is (oct bent normal in [0, 1], indirect visibility, direct
 * contact visibility) at the current fragment. irradiance takes any unit direction, at most three calls per fragment
 * in High and one in Smooth; the caller applies albedo / pi.
 */
export interface LightBridge {
  readonly keyDir: T.Node<'vec3'>;
  readonly keyRadiance: T.Node<'vec3'>;
  keyVisibility(p: T.Node<'vec3'>, n: T.Node<'vec3'>): T.Node<'float'>;
  occlusion(): T.Node<'vec4'>;
  irradiance(p: T.Node<'vec3'>, worldDir: T.Node<'vec3'>): T.Node<'vec3'>;
  reflection(r: T.Node<'vec3'>, roughness: T.Node<'float'>): T.Node<'vec3'>;
  air(p: T.Node<'vec3'>): T.Node<'vec4'>;
}
export interface EnvPasses {
  readonly light: LightBridge;
  /**
   * The environment's sky rig, when it has one. Its exposure is what the look is authored at for the hour, the
   * weather and the view, eased: what the WebGL2 renderer sets as its tone mapping exposure before a lightning
   * flash. The frame loop develops the picture with it (PostParams.exposureBase); without a rig it uses 1.
   */
  readonly sky?: { readonly rig: { readonly exposure: number } };
  mount(win: EnvWindow, epoch: number): void;
  begin(frame: EnvFrame, loads: SupportLoads): void;
  /**
   * Brings what the passes hold on the GPU to the tier, before the picture's own targets are sized for it: on the
   * way down everything of the higher tier leaves before anything is reserved. False: still waiting for memory.
   */
  setTier?(smooth: boolean): boolean;
  compute(gpu: T.WebGPURenderer, frame: EnvFrame, poses: KineticSnapshot): void;
  shadows(gpu: T.WebGPURenderer, frame: EnvFrame, drawCasters: (cascade: number, group: 'static' | 'dynamic' | 'all') => void): void;
  lighting(gpu: T.WebGPURenderer, frame: EnvFrame, rt: EnvTargets): void;
  afterOpaque(gpu: T.WebGPURenderer, frame: EnvFrame, rt: EnvTargets): void;
  finish(serial: number): void;
  dispose(): void;
}

/** The mutable frame record behind the read-only EnvFrame the passes see. One object per scene, reused every frame. */
export type MutableEnvFrame = { -readonly [K in keyof EnvFrame]: EnvFrame[K] };
export function createEnvFrame(win: EnvWindow, env: EnvState, camera: T.Camera): MutableEnvFrame {
  return {
    serial: 0, epoch: 0, win, env, camera, prevVP: new T.Matrix4(), currVP: new T.Matrix4(), dt: 0, elapsed: 0, simRate: 0,
    focusX: 0, focusZ: 0, width: 1, height: 1, smooth: false, farRTS: false, reducedMotion: false, cut: true, resetHistory: true,
  };
}
/** Empty publications for a frame whose creature layer does not publish supports or kinetic rows yet (before C2). */
export function createEmptyLoads(): SupportLoads {
  return { serial: 0, count: 0, ids: new Int32Array(640), values: new Float32Array(1280) };
}
export function createEmptyKinetics(): KineticSnapshot {
  const rows = (records: number): PackedRows => ({ data: new Float32Array(records * 8), count: 0 });
  return { serial: 0, count: 0, rows: [], wakes: rows(64), water: rows(32), bursts: rows(16) };
}

// ---------------------------------------------------------------------------------------------------------------
// The stand-in.

/** Effects the stand-in's generic material binding can draw: no swept wood and no proxies (it has no decoder for them). */
export const STUB_EFFECTS = { proxies: false, wood: false, specularAA: true } as const;

/** What the scene tells the stand-in each frame that EnvFrame does not carry. */
export interface StubView { focusY: number; perspective: boolean; shadowSpan: number; shadowSize: number; fogNear: number; fogFar: number; eyeFar: number }

export interface StubEnvPasses extends EnvPasses {
  /** Marks the stand-in, for the choice of environment effect flags. */
  readonly stub: true;
  readonly sky: { readonly rig: { readonly exposure: number } };
  /** Lights and the sky dome: add to the scene once. */
  readonly objects: readonly T.Object3D[];
  /** Distance fog for the environment's standard materials: set as scene.fog. Actors read the same fog through air(). */
  readonly fog: T.Fog;
  readonly view: StubView;
  /** Binds node materials to a window's meshes before it is shown. Yields every 8 meshes so a swap can be sliced. */
  bind(win: EnvWindow, quality: 'low' | 'medium' | 'high', canopy: boolean): Generator<void, void, void>;
}

type Mats = ReturnType<typeof createMaterials>;

/**
 * The exposure the look is authored at, as the sky rig of the WebGL2 renderer works it out (update in ../env/sky.ts):
 * more by night than by day and more in perspective views than in the strategy view, a little more under overcast
 * and through twilight. `sunAltitude` is in radians.
 */
export function authoredExposure(sunAltitude: number, cloud: number, rain: number, perspective: boolean): number {
  const degrees = T.MathUtils.radToDeg(sunAltitude), day = T.MathUtils.smoothstep(degrees, -8, 20);
  const overcast = T.MathUtils.smoothstep(cloud, 0.55, 0.95) * 0.85 + rain * 0.15;
  const twilight = T.MathUtils.smoothstep(degrees, -11, -2) * (1 - T.MathUtils.smoothstep(degrees, -2, 7));
  return T.MathUtils.lerp(perspective ? 3.0 : 2.1, perspective ? 1.45 : 1.25, day) * (1 + overcast * 0.12) * (1 + twilight * 0.35);
}
/** Rate, per second, at which the sky rig's exposure eases toward its target. */
export const EXPOSURE_EASE = 1.5;

export function createStubEnvPasses(mats: Mats, owner: Owner): StubEnvPasses {
  const key = new T.DirectionalLight(), hemi = new T.HemisphereLight(0xd2e7ff, 0x857766);
  key.name = 'key-light';
  key.castShadow = true;
  key.shadow.camera.layers.set(1);
  key.shadow.normalBias = 0.035;
  key.shadow.bias = -0.0003;
  owner.own(key.shadow);
  // One shadow node for the light: the environment's standard materials and the actors' bridge read the same map.
  const keyShadow = shadow(key);
  (key.shadow as T.LightShadow & { shadowNode?: T.Node }).shadowNode = keyShadow;
  const dome = new T.Mesh(owner.own(new T.SphereGeometry(1, 32, 16)), mats.sky);
  dome.name = 'sky-dome';
  dome.renderOrder = 5;
  dome.frustumCulled = false;
  const sceneFog = new T.Fog(0xb3c8d3, 30, 290);
  const sky = uniform(new T.Color()), ground = uniform(new T.Color()), fog = uniform(new T.Vector2(18, 156));
  const view: StubView = { focusY: 0, perspective: true, shadowSpan: 24, shadowSize: 2048, fogNear: 18, fogFar: 156, eyeFar: 1000 };
  const direction = new T.Vector3();
  // 0: no frame yet. The first frame starts on the exposure of its hour; after that it eases, as the sky rig's does.
  const rig = { exposure: 0 };

  const light: LightBridge = {
    keyDir: mats.light, keyRadiance: mats.lightColor as unknown as T.Node<'vec3'>,
    // three's shadow node is a colour (white where lit); one channel is the visibility.
    keyVisibility: () => (keyShadow as unknown as T.Node<'vec3'>).r,
    occlusion: () => vec4(octEncode01(normalWorld), 1, 1),
    // three's hemisphere light, evaluated for the direction asked for.
    irradiance: (_p, dir) => mix(ground, sky, dir.y.mul(0.5).add(0.5)) as unknown as T.Node<'vec3'>,
    reflection: (r, roughness) => mix(mix(mats.horizon, mats.zenith, r.y.max(0).sqrt()), mats.horizon, roughness.mul(0.6)) as unknown as T.Node<'vec3'>,
    air: p => {
      const amount = smoothstep(fog.x, fog.y, p.distance(cameraPosition));
      return vec4((mats.horizon as unknown as T.Node<'vec3'>).mul(amount), amount);
    },
  };

  function* bind(win: EnvWindow, quality: 'low' | 'medium' | 'high', canopy: boolean): Generator<void, void, void> {
    const { terrain, vegetation, water } = win;
    const materials = new Map<T.Material, T.Material>();
    const meshes: T.Mesh<T.BufferGeometry, T.MeshStandardMaterial>[] = [];
    for (const root of [terrain.group, vegetation.group]) root.traverse(object => { if (object instanceof T.Mesh) meshes.push(object); });
    let done = 0;
    for (const mesh of meshes) {
      const root = terrain.group.getObjectById(mesh.id) ? terrain.group : vegetation.group;
      if (mesh.userData.shadowOnly) {
        mesh.layers.set(1);
        mesh.onBeforeRender = mesh.onAfterRender = () => {};
        const color = root.getObjectByName(mesh.name.replace(/-shadow$/, '')) as T.Mesh;
        mesh.material = color.material as T.MeshStandardMaterial;
      } else {
        const src = mesh.material;
        let m = materials.get(src);
        if (!m) {
          if (mesh.name.endsWith('ground')) m = mats.ground(terrain, src);
          else if (src.alphaTest && src.map) m = mats.foliage(src.map, !!mesh.geometry.getAttribute('aCrown'),
            mesh.name.startsWith('near-') ? terrain : undefined, mesh.name === 'near-litter');
          else if (mesh.name === 'lianas') {
            const vine = new T.MeshStandardNodeMaterial({ map: src.map, color: src.color, alphaTest: 0.5 });
            vine.opacityNode = mats.clearance();
            m = vine;
          } else if (mesh.name === 'logs' && src.map) {
            const bark = new T.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.92 });
            bark.colorNode = texture(src.map, positionWorld.xz.mul(0.55)).rgb;
            m = bark;
          } else m = new T.MeshStandardNodeMaterial({
            map: src.map, color: mesh.name === 'far-canopy' ? 0x456235 : src.color,
            roughness: src.roughness, normalMap: src.normalMap, side: src.side, vertexColors: src.vertexColors,
          });
          materials.set(src, win.owner.own(m));
        }
        mesh.material = m as T.MeshStandardMaterial;
      }
      if (++done % 8 === 0) yield;
    }
    (water.mesh as T.Mesh).material = win.owner.own(mats.water(terrain));
    vegetation.setQuality(quality);
    vegetation.canopy.visible = canopy;
  }

  return {
    stub: true, light, sky: { rig }, objects: [key, key.target, hemi, dome], fog: sceneFog, view, bind,
    mount() {},
    begin(frame) {
      const env = frame.env, day = env.daylight, low = T.MathUtils.smoothstep(env.sunDir.y, 0, 0.44), sun = env.sunDir.y > 0;
      const exposure = authoredExposure(env.sunAltitude, env.cloud, env.rain, view.perspective);
      rig.exposure = rig.exposure > 0 ? rig.exposure + (exposure - rig.exposure) * (1 - Math.exp(-frame.dt * EXPOSURE_EASE)) : exposure;
      direction.copy(sun ? env.sunDir : env.moonDir);
      direction.y = Math.max(0.12, direction.y);
      direction.normalize();
      mats.light.value.copy(direction);
      key.target.position.set(frame.focusX, view.focusY, frame.focusZ);
      key.position.copy(key.target.position).addScaledVector(direction, 160);
      key.color.setRGB(1, 0.59 + 0.35 * low, 0.32 + 0.5 * low);
      if (!sun) key.color.set(0xbad6ff);
      key.intensity = sun ? (1.9 + low * 2.7) * day * (1 - env.cloud * 0.6) : 0.32 * env.moonLight;
      hemi.intensity = 0.38 + 1.4 * day;
      mats.lightColor.value.copy(key.color).multiplyScalar(key.intensity);
      mats.horizon.value.setRGB(0.69, 0.49 + 0.24 * low, 0.36 + 0.42 * low).multiplyScalar(0.07 + 0.92 * day);
      mats.zenith.value.setRGB(0.21, 0.44, 0.78).multiplyScalar(0.055 + day);
      sky.value.copy(hemi.color).multiplyScalar(hemi.intensity);
      ground.value.copy(hemi.groundColor).multiplyScalar(hemi.intensity);
      fog.value.set(view.fogNear, view.fogFar);
      sceneFog.color.copy(mats.horizon.value);
      sceneFog.near = view.fogNear; sceneFog.far = view.fogFar;
      dome.position.copy(frame.camera.position);
      dome.scale.setScalar(view.eyeFar * 0.85);
      const sc = key.shadow.camera, span = view.shadowSpan;
      sc.left = -span; sc.right = span; sc.top = span; sc.bottom = -span; sc.near = 1; sc.far = 380;
      sc.updateProjectionMatrix();
      key.shadow.mapSize.set(view.shadowSize, view.shadowSize);
    },
    compute() {}, shadows() {}, lighting() {}, afterOpaque() {}, finish() {},
    dispose() { keyShadow.dispose(); },
  };
}

/** True for the stand-in: its generic binding cannot decode swept wood or proxies, so those effects stay off under it. */
export function isStubEnv(passes: EnvPasses): passes is StubEnvPasses {
  return (passes as Partial<StubEnvPasses>).stub === true;
}
