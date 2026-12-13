import * as T from 'three/webgpu';
import { texture, positionWorld } from 'three/tsl';
import type { CameraFootprint, RenderFrame, Scene, createScene } from '../../scene';
import type { Quality } from '../../types';
import { zoomFromFrameHeight } from '../../audio/mix';
import { perfEnd, perfNow } from '../../perf';
import { createCreatures } from '../creatures';
import { createCameraRig } from '../env/camera';
import { createCuller } from '../env/cells';
import { FIELD_START_ORBIT, FIELD_START_PITCH, FIELD_START_ZOOM, partyFocus, runSteps, windowCentre } from '../env/field';
import { createFieldEnv, type EnvWindow } from '../env/field-env';
import { cameraFootprint } from '../env/footprint';
import { createOccluderTable } from '../env/occluders';
import { createPace, INTERNAL_RATIO, observeInterval, outputSizes, shouldRender, SMOOTH_RATIO } from '../env/output';
import { createEnvState, createNoiseTexture, createSharedUniforms, Owner, readEnvironment, directionFrom, solarPosition, WATER_LEVEL } from '../env/shared';
import { createTerrain } from '../env/terrain';
import { createVegetation } from '../env/vegetation';
import { createWater } from '../env/water';
import { nextWindowOrigin, type RecoveryState } from './scene-state';
import { probeWebGPUSupport } from './capability';
import { createTemporalPass } from './traa';
import { createMaterials, sourceTexture } from './tsl-materials';

export function createSceneWebGPU(args: Parameters<typeof createScene>, adapter: GPUAdapter | undefined,
  onFailure: (error: unknown, state: RecoveryState) => void): Scene {
  const [container, world, select, opts = {}] = args;
  const owner = new Owner();
  const host = document.createElement('div');
  Object.assign(host.style, { position: 'absolute', inset: '0' });
  container.append(host);
  owner.own({ dispose: () => host.remove() });
  try {
    return build();
  } catch (error) {
    owner.dispose();
    throw error;
  }

  function build(): Scene {
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', 'Interactive chimpanzee forest. Drag to pan, scroll to zoom, select an individual.');
    Object.assign(canvas.style, { display: 'block', width: '100%', height: '100%', touchAction: 'none' });
    host.append(canvas);
    const scene = new T.Scene(), env = createEnvState();
    const pass = owner.own(createTemporalPass()), mats = createMaterials(pass.motion, owner);
    const noise = owner.own(createNoiseTexture(world.seed + 3));
    const uniforms = createSharedUniforms(noise, noise, { proxies: false, wood: false, specularAA: true });
    const field = world.size > 1000 ? createFieldEnv(world, uniforms, owner) : null;
    const start = field && partyFocus(world, opts.focusId);
    const nextOrigin: [number, number] = [0, 0];
    if (start) windowCentre(...start, 0, 0, nextOrigin, 0, world.size / 2);
    const layers = { canopy: true, fruit: true, labels: true, weather: true, social: false, territory: false, perception: false };
    let quality: Quality = 'high', smooth = false;
    function habitat(x: number, z: number): EnvWindow {
      if (field) return runSteps(field.build(x, z));
      const occ = createOccluderTable(), culler = owner.own(createCuller());
      const terrain = createTerrain(world, uniforms, owner, occ, culler);
      const vegetation = createVegetation(world, terrain, uniforms, owner, occ, culler);
      return { owner, terrain, vegetation, water: createWater(terrain, uniforms, owner), occ, culler, origin: [0, 0] };
    }
    function mount(win: EnvWindow) {
      const { terrain, vegetation, water } = win;
      const materials = new Map<T.Material, T.Material>();
      for (const root of [terrain.group, vegetation.group]) root.traverse(object => {
        if (!(object instanceof T.Mesh)) return;
        const mesh = object as T.Mesh<T.BufferGeometry, T.MeshStandardMaterial>;
        if (mesh.userData.shadowOnly) {
          mesh.layers.set(1);
          mesh.onBeforeRender = mesh.onAfterRender = () => {};
          const color = root.getObjectByName(mesh.name.replace(/-shadow$/, '')) as T.Mesh;
          mesh.material = color.material as T.MeshStandardMaterial;
          return;
        }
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
          }
          else m = new T.MeshStandardNodeMaterial({
            map: src.map, color: mesh.name === 'far-canopy' ? 0x456235 : src.color,
            roughness: src.roughness, normalMap: src.normalMap, side: src.side, vertexColors: src.vertexColors,
          });
          materials.set(src, win.owner.own(m));
        }
        object.material = m;
      });
      (water.mesh as T.Mesh).material = win.owner.own(mats.water(terrain));
      vegetation.setQuality(quality);
      vegetation.canopy.visible = layers.canopy;
      scene.add(terrain.group, vegetation.group, water.mesh);
    }
    let win = habitat(...nextOrigin);
    mount(win);
    const key = new T.DirectionalLight(), hemi = new T.HemisphereLight(0xd2e7ff, 0x857766);
    key.name = 'key-light';
    key.castShadow = true;
    key.shadow.camera.layers.set(1);
    key.shadow.normalBias = 0.035;
    key.shadow.bias = -0.0003;
    owner.own(key.shadow);
    const dome = new T.Mesh(owner.own(new T.SphereGeometry(1, 32, 16)), mats.sky);
    dome.renderOrder = 5;
    const fog = new T.Fog(0xb3c8d3, 30, 290);
    scene.fog = fog;
    scene.add(key, key.target, hemi, dome);

    const groundHeight = (x: number, z: number) => win.terrain.walkable(x, z);
    const creatures = owner.own(createCreatures({ scene, world, container: host, groundHeight,
      treeAnchor: (...a) => win.vegetation.treeAnchor(...a),
      branchAnchor: (...a) => win.vegetation.branchAnchor(...a),
      trunkAt: (...a) => win.vegetation.trunkAt(...a),
      limbNear: (...a) => win.vegetation.limbNear(...a),
      barkColor: (...a) => win.vegetation.barkColor(...a),
      waterEdge: (...a) => win.terrain.waterEdge(...a),
      waterLevelAt(x, z) {
        const t = win.terrain, h = t.height(x, z);
        for (const p of t.pools) if ((p.x-x)**2 + (p.z-z)**2 < p.r**2 && h < p.level) return p.level;
        return h < WATER_LEVEL && t.riverDistance(x,z) <= t.river.width ? WATER_LEVEL : NaN;
      },
    }));
    const actors = scene.getObjectByName('creatures')!;
    const bones = sourceTexture((actors.getObjectByName('chimps-lod2') as T.Mesh<T.BufferGeometry, T.Material>).material, 'uBones');
    const data = bones.image.data as unknown as Float32Array;
    const oldData = new Float32Array(data.length);
    const previous = owner.own(new T.DataTexture(oldData, bones.image.width, bones.image.height, T.RGBAFormat, T.FloatType));
    const body = mats.body(bones, previous);
    // Fine LODs arrive asynchronously from the existing geometry worker.
    function bindActors() {
      for (const node of actors.children) {
        if (node.name.startsWith('chimps-lod') || node.name === 'chimps-shadow') {
          (node as T.Mesh).material = body;
          if (node.name === 'chimps-shadow') node.layers.set(1);
        } else node.visible = false;
      }
    }
    const position = (id: number, out: T.Vector3) => {
      if (creatures.getPosition(id, out)) return true;
      const chimp = world.chimps.find(c => c.id === id);
      if (!chimp) return false;
      const [x, y, z] = chimp.position;
      out.set(x, groundHeight(x, z) + Math.max(y, 0), z);
      return true;
    };
    const rig = owner.own(createCameraRig(canvas, world, groundHeight, position, win.vegetation.lobes,
      win.vegetation.trunkList, { mapSize: world.size, keptProxies: () => creatures.keptProxies?.() }));
    if (field) rig.setObstacles(win.vegetation.lobes, win.vegetation.trunkList, ...win.origin);
    if (start) {
      rig.panTo(...start);
      rig.setZoomNow(FIELD_START_ZOOM);
      if (opts.view === 'close' && opts.focusId !== undefined) {
        rig.setView('close', opts.focusId);
        rig.setOrbit(FIELD_START_ORBIT, FIELD_START_PITCH, null, true);
      }
    }
    const ring = document.createElement('div');
    Object.assign(ring.style, { position: 'absolute', pointerEvents: 'none', border: '2px solid #ffdc8d',
      borderRadius: '50%', boxShadow: '0 0 2px #382912', transform: 'translate(-50%,-50%)', display: 'none' });
    host.append(ring);
    const markers: HTMLDivElement[] = [];
    function mark(index: number, x: number, y: number, color: string) {
      let dot = markers[index];
      if (!dot) {
        dot = markers[index] = document.createElement('div');
        Object.assign(dot.style, { position: 'absolute', pointerEvents: 'none', left: '0', top: '0',
          width: '7px', height: '7px', borderRadius: '50%', border: '1px solid #201c16' });
        host.append(dot);
      }
      dot.style.display = 'block';
      dot.style.backgroundColor = color;
      dot.style.transform = `translate(${x-4}px,${y-4}px)`;
    }
    const center = new T.Vector3();
    const footprint: CameraFootprint = { pts: new Float32Array(8), fx: 0, fz: 0, followId: -1, version: 0 };
    const insets = { left: 0, right: 0, top: 0, bottom: 0 };
    let selected: number | null = opts.focusId ?? null, cut = true, disposed = false;
    let width = 1, height = 1, sizes = outputSizes(1,1,1,1);
    let renderer: T.WebGPURenderer | undefined, device: GPUDevice | undefined;
    const debug = { autoQuality: false, frameCap: true };
    // The HUD writes this switch directly, even while requestDevice is pending.
    const handle = { scene, rig, debug };
    Object.assign(canvas, { __env: handle });
    function recover(error: unknown) {
      if (disposed) return;
      const { x, z } = rig.target;
      const state: RecoveryState = {
        followId: rig.followId, selectedId: selected, mode: rig.mode, x, z,
        layers: { ...layers }, smooth, quality, frameCap: debug.frameCap,
        autoQuality: debug.autoQuality, insets: { ...insets },
      };
      // controls.object is the mode's own camera even mid-blend, so it holds the settled framing.
      const cam = rig.controls.object;
      if (rig.mode === 'rts' && 'isOrthographicCamera' in cam && cam.isOrthographicCamera && Number.isFinite(cam.zoom) && cam.zoom > 0) {
        state.rtsZoom = cam.zoom;
      }
      if (rig.mode === 'close') {
        const dx = cam.position.x - rig.target.x, dy = cam.position.y - rig.target.y, dz = cam.position.z - rig.target.z;
        const distance = Math.hypot(dx, dy, dz);
        // setOrbit takes azimuth as atan2(offset.z, offset.x), not the rig's internal atan2(x, z).
        if (distance > 1e-4) state.orbit = { distance, elevation: Math.asin(T.MathUtils.clamp(dy / distance, -1, 1)), azimuth: Math.atan2(dz, dx) };
      }
      onFailure(error, state);
    }
    const diagnostics = { drawCalls: 0, triangles: 0, points: 0, fps: 0 };
    function resize() {
      width = Math.max(1, host.clientWidth);
      height = Math.max(1, host.clientHeight);
      sizes = outputSizes(width, height, devicePixelRatio, smooth ? SMOOTH_RATIO : INTERNAL_RATIO[quality]);
      renderer?.setSize(sizes.nativeW, sizes.nativeH, false);
      rig.resize(width, height);
      cut = true;
    }
    const observer = new ResizeObserver(resize);
    observer.observe(host);
    owner.own({ dispose: () => observer.disconnect() });
    resize();
    let downX = 0, downY = 0;
    canvas.addEventListener('pointerdown', e => { downX = e.clientX; downY = e.clientY; });
    canvas.addEventListener('pointerup', e => {
      if (e.button !== 0 || Math.hypot(e.clientX-downX,e.clientY-downY) > 5) return;
      const { offsetX: x, offsetY: y } = e;
      let id = creatures.labelAt?.(x,y) ?? -1;
      if (id < 0) id = creatures.nearestAt?.(x,y,rig.camera,28,-1) ?? -1;
      if (id >= 0) { select(id); rig.follow(id); }
    });
    function overlays() {
      const camera = rig.camera, t = rig.target, hf = rig.frameHeight();
      footprint.fx = t.x; footprint.fz = t.z; footprint.followId = rig.followId ?? -1;
      cameraFootprint(camera, -1+2*insets.left/width, 1-2*insets.right/width, -1+2*insets.bottom/height,
        1-2*insets.top/height, groundHeight(t.x,t.z), rig.mode === 'rts' ? world.size*2 : T.MathUtils.clamp(4*hf,30,150), footprint.pts);
      footprint.version++;
      let n = 0;
      if (rig.mode === 'rts') for (const c of world.chimps) {
        if (!c.alive || !position(c.id, center)) continue;
        center.project(camera);
        if (Math.max(Math.abs(center.x), Math.abs(center.y), Math.abs(center.z)) > 1) continue;
        mark(n++, (1+center.x)*width/2, (1-center.y)*height/2, world.troops.find(t => t.id === c.troopId)?.color ?? '#ddd');
      }
      for (; n < markers.length; n++) markers[n].style.display = 'none';
      ring.style.display = 'none';
      if (selected === null || !position(selected, center)) return;
      center.project(camera);
      if (Math.abs(center.z) > 1) return;
      const r = T.MathUtils.clamp(0.65*height/hf, 9, 140);
      Object.assign(ring.style, { left: (center.x+1)*width/2+'px', top: (1-center.y)*height/2+'px',
        width: 2*r+'px', height: r*(rig.mode === 'rts' ? 1.4 : 0.6)+'px', display: 'block' });
    }
    let steady = 0;
    function lighting(perspective: boolean) {
      const day = env.daylight, low = T.MathUtils.smoothstep(env.sunDir.y, 0, 0.44);
      const sun = env.sunDir.y > 0;
      const direction = mats.light.value.copy(sun ? env.sunDir : env.moonDir);
      direction.y = Math.max(0.12, direction.y);
      direction.normalize();
      key.target.position.copy(rig.target);
      key.position.copy(rig.target).addScaledVector(direction, 160);
      key.color.setRGB(1, 0.59+0.35*low, 0.32+0.5*low);
      if (!sun) key.color.set(0xbad6ff);
      key.intensity = sun ? (1.9+low*2.7)*day*(1-env.cloud*0.6) : 0.32*env.moonLight;
      hemi.intensity = 0.38 + 1.4*day;
      mats.lightColor.value.copy(key.color).multiplyScalar(key.intensity);
      mats.horizon.value.setRGB(0.69, 0.49+0.24*low, 0.36+0.42*low).multiplyScalar(0.07+0.92*day);
      mats.zenith.value.setRGB(0.21,0.44,0.78).multiplyScalar(0.055+day);
      fog.color.copy(mats.horizon.value);
      fog.near = perspective ? 18 : Math.max(1, rig.camera.position.distanceTo(rig.target)-50);
      fog.far = fog.near + (perspective ? 138+100*low : 265);
      dome.position.copy(rig.camera.position);
      dome.scale.setScalar(rig.camera.far*0.85);
      const span = perspective ? 24 : Math.max(15, rig.shadowExtent());
      const sc = key.shadow.camera;
      Object.assign(sc, { left: -span, right: span, top: span, bottom: -span, near: 1, far: 380 });
      sc.updateProjectionMatrix();
      const size = perspective && quality === 'high' ? (env.sunDir.y < 0.2 ? 1280 : 2048) : 1024;
      key.shadow.mapSize.set(size, size);
    }

    const pace = createPace(), lastEye = new T.Vector3(), lastRotation = new T.Quaternion();
    let last = performance.now(), first = true, replay = false, lastCamera = rig.camera;
    function draw(reset: boolean) {
      pass.render(renderer!, scene, rig.camera, { mode: rig.mode, window: win, width: sizes.internalW,
        height: sizes.internalH, nativeWidth: sizes.nativeW, nativeHeight: sizes.nativeH }, reset);
    }
    function update(frame: RenderFrame) {
      selected = frame.selectedId;
      // While requestDevice is pending, keep stepping the camera so pans, zooms and orbits made during loading
      // settle into real framing that a WebGL2 fallback can carry over.
      if (!renderer && !disposed) rig.update(Math.min(0.1, frame.dt || 1 / 60), frame.elapsed, selected, frame.simRate);
      if (!renderer || disposed || replay) return;
      const now = performance.now(), elapsed = now-last;
      last = now;
      observeInterval(pace, elapsed);
      if (!shouldRender(pace,now,debug.frameCap,smooth)) return;
      const dt = Math.min(0.1, frame.dt || elapsed/1000);
      readEnvironment(world, env, dt, frame.elapsed, first);
      rig.update(dt,frame.elapsed,selected,frame.simRate);
      const camera = rig.camera, perspective = camera instanceof T.PerspectiveCamera;
      const t = rig.target;
      if (field && nextWindowOrigin(win.origin, t.x, t.z, world.size / 2, nextOrigin)) {
        const next = habitat(...nextOrigin);
        mount(next);
        scene.remove(win.terrain.group, win.vegetation.group, win.water.mesh);
        field.dispose(win);
        win = next;
        rig.setObstacles(win.vegetation.lobes,win.vegetation.trunkList,...win.origin);
        cut = true;
      }
      // Match the main renderer's mid-morning light during fast-forward.
      steady += (T.MathUtils.smoothstep(frame.simRate/3600, 6, 20)-steady)*(1-Math.exp(-1.5*dt));
      if (steady > 0.001) {
        const solar = { alt: 0, az: 0 };
        solarPosition(10,env.dayOfYear,solar);
        env.sunDir.lerp(directionFrom(solar.alt,solar.az,center), steady).normalize();
        env.daylight = T.MathUtils.lerp(env.daylight, 1, steady);
      }
      lighting(perspective);
      renderer.toneMappingExposure = perspective ? 1.5 : 1.28;
      const forward = camera.getWorldDirection(center);
      mats.tile.value.set(camera.position.x+forward.x*15, camera.position.z+forward.z*15);
      mats.wind.value.set(frame.elapsed,env.windDir.x,env.windDir.y,env.wind);
      win.culler.update(camera,key,perspective,rig.frameHeight(),true);
      win.vegetation.update(world,quality,env.daylight,perspective,{ camera,viewH:height,on:layers.fruit });
      oldData.set(data);
      previous.needsUpdate = true;
      creatures.update({ ...frame, dt, camera, daylight:env.daylight, rain:layers.weather ? env.rain : 0,
        quality, closeView:rig.mode !== 'rts', layers, shadowUpdate:true, aspect:width/height });
      bindActors();
      if (selected !== null && position(selected, center)) {
        mats.focus.value.set(center.x, center.y+0.6, center.z, rig.mode === 'close' ? 1 : 0);
      } else mats.focus.value.w = 0;
      cut ||= first || camera !== lastCamera || rig.cutDip > 0.05 || camera.position.distanceTo(lastEye) > Math.max(2,rig.frameHeight()*0.3)
        || camera.quaternion.angleTo(lastRotation) > 0.35;
      if (cut) { oldData.set(data); mats.lastWind.value.copy(mats.wind.value); }
      const begin = perfNow();
      renderer.info.reset();
      draw(cut);
      overlays();
      perfEnd('render', begin);
      lastCamera = camera;
      lastEye.copy(camera.position);
      lastRotation.copy(camera.quaternion);
      mats.lastWind.value.copy(mats.wind.value);
      first = cut = false;
      const info = renderer.info.render;
      diagnostics.drawCalls = info.drawCalls;
      diagnostics.triangles = info.triangles;
      diagnostics.points = info.points;
      diagnostics.fps += (1000/Math.max(1, elapsed)-diagnostics.fps)*0.1;
    }
    async function batchMean(n: number) {
      if (!renderer || !device || first || replay || !Number.isSafeInteger(n) || n < 1) return null;
      replay = true;
      try {
        await device.queue.onSubmittedWorkDone();
        oldData.set(data);
        previous.needsUpdate = true;
        // r186 advances the node clock in Animation, not render(). A synchronous
        // replay otherwise reuses one shadow map across the entire batch.
        const clock = (renderer as T.WebGPURenderer & { _nodes?: { nodeFrame: { update(): void } } })._nodes?.nodeFrame;
        if (!clock) throw new Error('Cannot advance the Three.js node clock for replay');
        const before = renderer.info.render.calls;
        const t0 = performance.now();
        for (let i = 0; i < n; i++) { clock.update(); draw(false); }
        await device.queue.onSubmittedWorkDone();
        const totalMs = performance.now()-t0;
        const passes = renderer.info.render.calls - before;
        // Shadow, scene MRT, resolve, display and Three's output conversion.
        return { frames: n, totalMs, meanMs: totalMs/n, passes, valid: !disposed && passes === 5*n };
      } finally { replay = false; }
    }
    async function init() {
      if (!adapter) {
        const next = await probeWebGPUSupport();
        if (!next.supported) throw new Error(next.reason);
        adapter = next.adapter;
      }
      device = await adapter.requestDevice();
      if (disposed) { device.destroy(); return; }
      const gpu = new T.WebGPURenderer({ canvas, device, alpha:false, antialias:false });
      gpu.onDeviceLost = () => {}; // The listener below also catches explicit device destruction.
      void device.lost.then(info => {
        if (!disposed) recover(`WebGPU device lost: ${info.reason} ${info.message}`);
      });
      device.addEventListener('uncapturederror', e => { e.preventDefault(); recover(e.error.message); });
      await gpu.init();
      if (disposed) { gpu.dispose(); return; }
      if (!('isWebGPUBackend' in gpu.backend)) {
        gpu.dispose();
        throw new Error('Three WebGPU backend initialization failed');
      }
      gpu.toneMapping = T.NeutralToneMapping;
      gpu.shadowMap.enabled = true;
      gpu.shadowMap.type = T.PCFShadowMap;
      gpu.info.autoReset = false;
      renderer = gpu;
      resize();
      Object.assign(handle, { renderer, env, batchMean, creatures, pass, device });
    }
    void init().catch(recover);
    return {
      update(frame) { try { update(frame); } catch (error) { recover(error); } },
      setView(mode) { rig.setView(mode,selected); cut = true; },
      setLayer(layer,on) { layers[layer] = on; win.vegetation.canopy.visible = layers.canopy; },
      setQuality(q) { quality = q; win.vegetation.setQuality(q); resize(); },
      setSmoothMode(on) { smooth = on; resize(); },
      setFrameCap(on) { debug.frameCap = on; },
      getFrameCap: () => debug.frameCap,
      focusChimp(id) { if (first) rig.focusChimp(id); else rig.follow(id,true); cut = true; },
      followChimp(id) { rig.follow(id); },
      panTo(x,z) { rig.panTo(x,z); },
      resetCamera() { rig.reset(); cut = true; },
      getDiagnostics: () => ({ ...diagnostics }),
      getQuality: () => quality,
      setInsets(value) { Object.assign(insets,value); rig.setInsets(value); },
      getListener() {
        const t = rig.target, d = rig.camera.getWorldDirection(new T.Vector3());
        return { x:t.x, y:groundHeight(t.x,t.z)+2, z:t.z, yaw:Math.atan2(d.x,-d.z),
          zoom01:zoomFromFrameHeight(rig.frameHeight()), view:rig.mode };
      },
      getZoom: () => rig.zoom(),
      getFootprint: () => footprint,
      cineSubject: () => rig.shotSubject,
      drawnAct: (id,out) => creatures.drawnAct?.(id,out) ?? false,
      portrait: { request: () => false },
      dispose() {
        if (disposed) return;
        disposed = true;
        field?.dispose(win);
        owner.dispose();
        renderer?.dispose();
        device?.destroy();
      },
    };
  }
}
