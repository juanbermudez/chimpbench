import * as T from 'three/webgpu';
import { Fn, attribute, cameraPosition, float, interleavedGradientNoise, screenCoordinate, smoothstep, uniform, varying } from 'three/tsl';
import type { CreatureLayer } from '../creatures';
import type { EnvWindow } from '../env/field-env';
import type { Owner, SharedUniforms } from '../env/shared';
import { vegetationWind } from '../env/vegetation';
import { createC3GpuPortrait, type C3PortraitHostOptions } from './c3-bust-host';
import type { EnvFrame, LightBridge } from './env-passes';
import {
  IMPOSTOR_ARCHETYPES, IMPOSTOR_FAR_M, IMPOSTOR_HYSTERESIS, IMPOSTOR_NEAR_M,
  createCrownImpostors, createFallbackImpostorMaps, fallbackImpostorBytes, impostorFade,
} from './impostors';
import type { GpuLedger } from './ledger';
import { CAUSTIC_TILE_BYTES, FLOW_CHART_BITS_BYTES, FLOW_CHART_BYTES, streamOpticsBytes } from './stream-optics';
import { createChimpMaterials, type ChimpLook, type ChimpMaterials, type ChimpV2Bindings, type XrayLook } from './tsl-chimp';
import type { SceneOutputs } from './tsl-env';
import type { WaterSync } from './tsl-water';

type BodyFactory = (smooth: boolean, v2?: ChimpV2Bindings) => ChimpMaterials;
type BodyBinding = Pick<CreatureLayer,'bindingsForMesh'>;
type V2Set = { key: ChimpV2Bindings; material: ChimpMaterials };
const bindingKeys: readonly (keyof ChimpV2Bindings)[] = [
  'albedo','normal','material','flow','diffusion','morphPos','morphNrm','morphMeta','hasSwellMorph',
  'hasTangent','hasPart','morphCount','au26MorphLayer','tongueMorphLayer','au26Scale','tierMix',
];

export function createChimpMaterialPool(owner: Owner, creatures: BodyBinding, factory: BodyFactory) {
  const tiers = [new WeakMap<ChimpV2Bindings,V2Set>(),new WeakMap<ChimpV2Bindings,V2Set>()];
  const base: (ChimpMaterials | undefined)[] = [undefined,undefined];
  let disposed = false;
  owner.own({ dispose() { disposed = true; } });
  function get(smooth: boolean, mesh?: T.Object3D): ChimpMaterials {
    if (disposed) throw new Error('ChimpMaterialPool disposed');
    const tier = +smooth;
    const v2 = mesh && creatures.bindingsForMesh?.(mesh);
    if (!v2) return base[tier] ??= owner.own(factory(smooth));
    const cache = tiers[tier];
    const old = cache.get(v2);
    if (old) {
      let i = 0;
      while (i < bindingKeys.length && old.key[bindingKeys[i]] === v2[bindingKeys[i]]) i++;
      if (i === bindingKeys.length) return old.material;
    }
    // Bindings are stable views whose texture slots can be filled in later.
    const key = { ...v2 };
    const material = owner.own(factory(smooth,key));
    cache.set(v2,{ key,material });
    return material;
  }
  return { get };
}

export function createSceneChimpMaterials(owner: Owner, creatures: BodyBinding, rows: T.Texture, previous: T.Texture,
                                          light: LightBridge, look: ChimpLook, xray: XrayLook) {
  return createChimpMaterialPool(owner,creatures,(smooth,v2) => createChimpMaterials(rows,previous,light,look,xray,smooth,v2));
}

export function bindWave3Actors(actors: T.Object3D, pool: ReturnType<typeof createChimpMaterialPool>, smooth: boolean,
                                packer: { bind(mesh: T.Mesh): boolean }) {
  const base = pool.get(smooth);
  for (let i = 0; i < actors.children.length; i++) {
    const mesh = actors.children[i] as T.InstancedMesh;
    const name = mesh.name;
    const material = name.startsWith('chimps-lod') ? pool.get(smooth,mesh).body
      : name.startsWith('chimps-shells') ? base.shell : name === 'chimps-shadow' ? base.shadow
        : name === 'chimps-xray' ? base.xrayFill : name === 'chimps-xray-outline' ? base.xrayLine : null;
    if (!material) continue;
    if (mesh.material !== material) {
      mesh.material = material;
      if (material === base.shadow) mesh.layers.set(1);
    }
    if (!packer.bind(mesh)) mesh.count = 0;
  }
}

type PortraitCreatures = Pick<CreatureLayer,'portraitBust' | 'portraitFamily' | 'c3Binder'>;
type ScenePortraitOptions = Omit<C3PortraitHostOptions,'bust' | 'v2Bindings' | 'requestCompletion'> & {
  creatures: PortraitCreatures;
  queue: Pick<GPUQueue,'onSubmittedWorkDone'>;
  serial(): number;
};
export function createWave3Portrait(options: ScenePortraitOptions) {
  const { creatures, ledger, queue } = options;
  let family: ReturnType<NonNullable<PortraitCreatures['portraitFamily']>> = null;
  let bust: T.BufferGeometry | null = null;
  const complete = (serial: number) => {
    const retire = () => ledger.retire(serial);
    return queue.onSubmittedWorkDone().then(retire,retire);
  };
  const binding = createC3GpuPortrait({
    ...options,
    bust(id) {
      family = creatures.portraitFamily?.(id) ?? null;
      bust = creatures.portraitBust?.(id) ?? null;
      return bust;
    },
    v2Bindings: () => family && bust ? creatures.c3Binder?.bustBindings(family,bust) : undefined,
    requestCompletion: serial => { void complete(serial); },
  });
  let disposal: Promise<void> | undefined;
  return {
    portrait: binding.portrait, host: binding.host,
    dispose() {
      if (!disposal) {
        binding.dispose();
        disposal = complete(options.serial());
      }
      return disposal;
    },
  };
}

const WATER_BYTES = FLOW_CHART_BYTES + FLOW_CHART_BITS_BYTES + CAUSTIC_TILE_BYTES + 12;
type AttributeCache = { delete(attribute: T.BufferAttribute): void };
type ForwardTarget = T.RenderTarget;
type DrawObject = NonNullable<Parameters<T.WebGPURenderer['setRenderObjectFunction']>[0]>;

export function createWave3Water(ledger: GpuLedger) {
  let surface: EnvWindow['water'] | undefined, sync: WaterSync | undefined, row = '', reserved = false;
  let captureBytes = 0, width = 0, height = 0, smooth = false;
  let attributeCache: AttributeCache | undefined;
  const storage = new Set<T.BufferAttribute>();
  function clear() {
    sync?.clearOpaque?.();
    if (captureBytes) ledger.trim(row,captureBytes);
    captureBytes = 0;
  }
  function dispose() {
    clear();
    for (const attr of storage) attributeCache?.delete(attr);
    storage.clear();
    attributeCache = undefined;
    if (reserved) ledger.release(row);
    reserved = false;
    surface = sync = undefined;
  }
  function drawWithWaterResources<R>(gpu: T.WebGPURenderer, fn: () => R): R {
    // FlowChart's storage buffer isn't a geometry attribute. Remember its
    // allocation so window teardown destroys it instead of waiting for GC.
    attributeCache = (gpu as unknown as { _attributes?: AttributeCache })._attributes;
    const created = ledger.created;
    ledger.created = (name, owner, bytes, object) => {
      if (name === row && object instanceof T.StorageBufferAttribute) storage.add(object);
      return created(name,owner,bytes,object);
    };
    try { return ledger.within(row,'env',fn); }
    finally { ledger.created = created; }
  }
  function render(gpu: T.WebGPURenderer, scene: T.Scene, frame: EnvFrame, target: ForwardTarget, shown: boolean) {
    const camera = frame.camera, depth = target.depthTexture;
    if (!surface || !sync?.captureOpaque || !(camera as T.PerspectiveCamera).isPerspectiveCamera) {
      clear();
      gpu.render(scene,camera);
      return;
    }
    const water = surface;
    if (!reserved) reserved = ledger.reserve(row,WATER_BYTES,'env');
    if (!reserved) {
      // The legacy material is the only draw that needs no chart allocation.
      water.perspective.value = 0;
      try { sync(); } finally { water.perspective.value = 1; }
      gpu.render(scene,camera);
      return;
    }
    const isVisible = water.mesh.visible && !!water.mesh.parent?.visible;
    if (width !== target.width || height !== target.height || smooth !== frame.smooth) clear();
    const bytes = streamOpticsBytes(frame.smooth ? 'smooth' : 'high',target.width,target.height);
    const eligible = shown && !frame.cut && isVisible && !!depth && bytes.total <= bytes.cap && gpu.opaque && gpu.transparent;
    if (!eligible) clear();
    else if (!captureBytes && ledger.reserve(row,WATER_BYTES + bytes.total,'env')) {
      captureBytes = bytes.total;
      width = target.width; height = target.height; smooth = frame.smooth;
    }
    const opaque = gpu.opaque, transparent = gpu.transparent, autoClear = gpu.autoClear;
    const clearColor = gpu.autoClearColor, clearDepth = gpu.autoClearDepth, clearStencil = gpu.autoClearStencil;
    const savedTarget = gpu.getRenderTarget(), savedMrt = gpu.getMRT();
    const previousDraw = gpu.getRenderObjectFunction();
    const draw: DrawObject = previousDraw ? previousDraw.bind(gpu) : gpu.renderObject.bind(gpu);
    const scopedDraw: DrawObject = (...args) => args[0] === water.mesh
      ? drawWithWaterResources(gpu,() => draw(...args)) : draw(...args);
    try {
      if (eligible && captureBytes && depth) {
        gpu.transparent = false;
        gpu.render(scene,camera);
        gpu.setRenderTarget(null);
        gpu.setMRT(null);
        const ok = drawWithWaterResources(gpu,() => sync!.captureOpaque!({
          renderer:gpu, camera, color:target.textures[0], depth, width, height, serial:frame.serial,
          focusX:frame.focusX, focusZ:frame.focusZ,
        }));
        if (!ok) clear();
        gpu.setRenderTarget(savedTarget);
        gpu.setMRT(savedMrt);
        gpu.opaque = false;
        gpu.transparent = transparent;
        gpu.autoClear = gpu.autoClearColor = gpu.autoClearDepth = gpu.autoClearStencil = false;
      }
      gpu.setRenderObjectFunction(scopedDraw);
      gpu.render(scene,camera);
    } catch (error) {
      clear();
      throw error;
    } finally {
      gpu.setRenderObjectFunction(previousDraw);
      gpu.opaque = opaque; gpu.transparent = transparent;
      gpu.autoClear = autoClear;
      gpu.autoClearColor = clearColor; gpu.autoClearDepth = clearDepth; gpu.autoClearStencil = clearStencil;
      gpu.setRenderTarget(savedTarget); gpu.setMRT(savedMrt);
    }
  }
  return {
    mount(next: EnvWindow['water'], nextSync: WaterSync, epoch: number) {
      dispose();
      surface = next; sync = nextSync; row = 'env:w3:water:' + epoch;
    },
    clear, render, dispose,
  };
}

/** C1 keeps its static terrain cache. Wood joins the dynamic pass only while driven by wind. */
export function createWoodShadowRouting() {
  let windy = false;
  return {
    update(wind: number) {
      const next = wind > 0;
      const changed = next !== windy;
      windy = next;
      return changed;
    },
    group(object: T.Object3D, existing: 'static' | 'dynamic') {
      return windy && existing === 'static' && (object as T.Mesh).geometry?.hasAttribute('aWindAnchor')
        ? 'dynamic' : existing;
    },
  };
}

type Crown = {
  x: number; y: number; z: number; radius: number; slot: number;
  anchor: NonNullable<ReturnType<NonNullable<EnvWindow['vegetation']['windAnchor']>>>;
};
const FALLBACK_SIZE = 64; // The merged asset manifest has no baked crown array.
const CROWN_NEAR = IMPOSTOR_NEAR_M * (1 - IMPOSTOR_HYSTERESIS);
const CROWN_FAR = IMPOSTOR_FAR_M * (1 + IMPOSTOR_HYSTERESIS);
export function deferWave3Irradiance(irradiance: LightBridge['irradiance']): LightBridge['irradiance'] {
  // The two tiers use different atlas bindings. Choose when Three builds the shader.
  return (p,n) => Fn(() => irradiance(p,n))() as ReturnType<LightBridge['irradiance']>;
}

export function createWave3Canopy(ledger: GpuLedger, light: LightBridge, uniforms: SharedUniforms,
                                 smooth: () => boolean, outputs?: SceneOutputs) {
  let win: EnvWindow | undefined, row = '';
  let batch: ReturnType<typeof createCrownImpostors> | undefined;
  let maps: ReturnType<typeof createFallbackImpostorMaps> | undefined;
  const crowns: Crown[] = [];
  const enabled = uniform(0);
  const wind = vegetationWind(uniforms);
  const crownLight = { ...light, irradiance:deferWave3Irradiance((p,n) => light.irradiance(p,n)) };
  function dispose() {
    enabled.value = 0;
    if (batch) {
      batch.mesh.removeFromParent();
      batch.dispose();
      maps?.albedoCoverage.dispose();
      maps?.normalDepth.dispose();
      ledger.release(row);
    }
    batch = maps = undefined;
    win = undefined;
    crowns.length = 0;
  }
  function open() {
    if (!win || crowns.length === 0) return;
    // The shared plane uses 48 B for positions and 24 B for the six indices Three widens to Uint32.
    if (!ledger.reserve(row,fallbackImpostorBytes(FALLBACK_SIZE) + crowns.length * 64 + 72,'env')) return;
    try {
      maps = createFallbackImpostorMaps(FALLBACK_SIZE);
      batch = createCrownImpostors({ light:crownLight,maps,time:wind.time,wind,capacity:crowns.length });
      const cacheKey = batch.material.customProgramCacheKey.bind(batch.material);
      batch.material.customProgramCacheKey = () => `${cacheKey()}:crown-${smooth() ? 'smooth' : 'high'}`;
      if (outputs) batch.material.mrtNode = outputs({ reactive:.55 }) as T.MRTNode;
      const geometry = batch.mesh.geometry;
      ledger.own(row,'env',maps.albedoCoverage,maps.normalDepth,geometry.index);
      for (const attr of Object.values(geometry.attributes)) ledger.own(row,'env',attr,attr.array);
      win.vegetation.canopy.add(batch.mesh);
    } catch (error) {
      maps?.albedoCoverage.dispose(); maps?.normalDepth.dispose(); batch?.dispose();
      maps = batch = undefined;
      ledger.release(row);
      throw error;
    }
  }
  const decorated = new WeakSet<T.MeshStandardNodeMaterial>();
  function install(window: EnvWindow) {
    for (const node of window.vegetation.canopy.children) {
      if (!(node instanceof T.Mesh) || node.userData.shadowOnly || !node.name.startsWith('crowns-') ||
          !(node.material instanceof T.MeshStandardNodeMaterial) || decorated.has(node.material)) continue;
      const material = node.material;
      decorated.add(material);
      const uv = varying(attribute('aCrown','vec4').xyz);
      const d = cameraPosition.distance(uv);
      const fade = smoothstep(CROWN_NEAR,IMPOSTOR_NEAR_M * (1 + IMPOSTOR_HYSTERESIS),d)
        .mul(smoothstep(IMPOSTOR_FAR_M * (1 - IMPOSTOR_HYSTERESIS),CROWN_FAR,d).oneMinus()).mul(enabled);
      const uncovered = interleavedGradientNoise(screenCoordinate.xy).greaterThanEqual(fade).select(1,0);
      const opacity = (material.opacityNode as T.Node<'float'> | null) ?? float(material.opacity);
      material.opacityNode = opacity.mul(uncovered);
    }
  }
  return {
    install,
    mount(next: EnvWindow, epoch: number) {
      dispose();
      win = next; row = 'env:w3:crowns:' + epoch;
      const { vegetation,occ } = next;
      for (let i = 0; i < vegetation.trunkObj.length; i++) {
        const slot = vegetation.trunkObj[i], anchor = vegetation.windAnchor?.(slot);
        if (!anchor) continue;
        const end = occ.lobeStart[slot] + occ.lobeCount[slot];
        for (let j = occ.lobeStart[slot]; j < end; j++) {
          const k = j * 4;
          crowns.push({ x:occ.lobes[k],y:occ.lobes[k+1],z:occ.lobes[k+2],radius:occ.lobes[k+3],slot,anchor });
        }
      }
    },
    update(frame: EnvFrame, shown: boolean) {
      enabled.value = 0;
      if (batch) batch.mesh.visible = false;
      if (!shown || !win?.vegetation.canopy.visible || !(frame.camera as T.PerspectiveCamera).isPerspectiveCamera) return;
      if (!batch) open();
      if (!batch) return;
      const eye = frame.camera.position;
      let count = 0;
      for (let i = 0; i < crowns.length; i++) {
        const c = crowns[i];
        const fade = impostorFade(Math.hypot(eye.x-c.x,eye.y-c.y,eye.z-c.z));
        if (fade <= 0) continue;
        batch.setCrown(count++,c.x,c.y,c.z,c.radius,c.slot*.371,c.slot % IMPOSTOR_ARCHETYPES,fade,0,0,0,0,0,c.anchor);
      }
      batch.commit(count);
      batch.mesh.visible = count > 0;
      enabled.value = 1;
    },
    dispose,
  };
}

// Smooth wet ground must stay within the forward five-sampler budget.
export function bindWave3ShoreProbe(win: EnvWindow, light: LightBridge, smooth: () => boolean) {
  const ground = win.terrain.group.getObjectByName('ground');
  if (!(ground instanceof T.Mesh) || !(ground.material instanceof T.MeshStandardNodeMaterial)) return;
  const m = ground.material;
  const setup = m.setupEnvironment.bind(m);
  const probe = Fn((_: [], builder: T.NodeBuilder) => {
    const c = builder.context as { getUV(): T.Node<'vec3'>; getTextureLevel(): T.Node<'float'> };
    return light.reflection(c.getUV(),c.getTextureLevel());
  })();
  m.setupEnvironment = builder => smooth() ? new T.EnvironmentNode(probe) : setup(builder);
}
