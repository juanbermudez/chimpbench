import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import * as T from 'three/webgpu';
import { mrt, pmremTexture } from 'three/tsl';
import { createWorld } from '../src/simulation';
import { createCreatures, type CreatureFrame } from '../src/render/creatures';
import { createKineticBank, pushBurst, pushWake, pushWater } from '../src/render/creatures/kinetic';
import { createCuller } from '../src/render/env/cells';
import { createOccluderTable } from '../src/render/env/occluders';
import type { ContactSurface, LimbInfo } from '../src/render/env/env-contract';
import type { EnvWindow } from '../src/render/env/field-env';
import {
  Owner, biomeEffects, createEnvState, createNoiseTexture, createSharedUniforms,
  patchMaterial, readEnvironment,
} from '../src/render/env/shared';
import { brokenLogGeometry, createGroundMaterial, createRockGeometry, createTerrain } from '../src/render/env/terrain';
import { createVegetation, vegetationFromTextures } from '../src/render/env/vegetation';
import { createWater } from '../src/render/env/water';
import { createEnvFrame } from '../src/render/webgpu/env-bridge-stub';
import { createEnvPasses } from '../src/render/webgpu/env-passes';
import { prepassOutputs, sceneOutputs } from '../src/render/webgpu/webgpu-post';
import {
  DRINKING_RIPPLE_MAX_STRENGTH,
  RIPPLE_MAX_SIM_RATE,
  createEnvWindowQueries,
  createWave2FrameCoupler,
  forwardCreatureRipple,
  type RippleSink,
} from '../src/render/webgpu/scene-webgpu';
import { installDom, stubContainer } from './helpers/dom-stub';

function installCanvasDom(): void {
  installDom();
  const doc = (globalThis as unknown as { document: { createElement(tag: string): Record<string, unknown> } }).document;
  const orig = doc.createElement.bind(doc);
  if ((doc as unknown as { __canvasPatched?: boolean }).__canvasPatched) return;
  (doc as unknown as { __canvasPatched?: boolean }).__canvasPatched = true;
  doc.createElement = (tag: string) => {
    const el = orig(tag);
    if (tag.toLowerCase() === 'canvas' && typeof el.getContext !== 'function') {
      el.width = 64;
      el.height = 64;
      el.getContext = () => ({
        createRadialGradient() { return { addColorStop() {} }; },
        fillRect() {}, clearRect() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
        moveTo() {}, lineTo() {}, closePath() {}, save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
        getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
        putImageData() {},
        createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      });
    }
    return el;
  };
}

function makeLinearMap(owner: Owner, name: string, size = 8): T.DataTexture {
  const tex = owner.own(new T.DataTexture(new Uint8Array(size * size * 4).fill(128), size, size, T.RGBAFormat));
  tex.name = name;
  tex.minFilter = T.LinearMipmapLinearFilter;
  tex.magFilter = T.LinearFilter;
  tex.wrapS = tex.wrapT = T.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

function createStandaloneWindow(
  world: ReturnType<typeof createWorld>,
  u: ReturnType<typeof createSharedUniforms>,
): EnvWindow {
  const owner = new Owner();
  const occ = createOccluderTable();
  const culler = owner.own(createCuller());
  culler.enabled = false;
  const litterAlbedo = makeLinearMap(owner, 'litterAlbedo');
  const litterNormal = makeLinearMap(owner, 'litterNormal');
  const rainAtlas = makeLinearMap(owner, 'rainAtlas');
  const waterSlopes = makeLinearMap(owner, 'waterSlopes');
  const groundMaterial = createGroundMaterial(
    u,
    owner,
    { albedo: litterAlbedo, normal: litterNormal, mean: new T.Vector4(0.2, 0.18, 0.12, 0.5) },
    rainAtlas,
  );
  const farMaterial = owner.own(new T.MeshStandardMaterial({ color: 0x3a5228, roughness: 0.9 }));
  patchMaterial(farMaterial, u, { ring: false, cloud: true, wet: 0.6 });
  const rockMaterial = owner.own(new T.MeshStandardMaterial({ color: 0x777770, roughness: 0.9 }));
  patchMaterial(rockMaterial, u, { cloud: true, wet: 1, moss: 0.22, forestAO: true, stone: true, fade: 'wood' });
  const logMaterial = owner.own(new T.MeshStandardMaterial({
    color: 0x6b5842, roughness: 0.92, map: makeLinearMap(owner, 'logMap'), normalMap: makeLinearMap(owner, 'logNorm'),
  }));
  patchMaterial(logMaterial, u, { cloud: true, wet: 1, moss: 0.55, log: true, forestAO: true, fade: 'wood' });
  const terrain = createTerrain(world, u, owner, occ, culler, {
    kit: {
      groundMaterial, farMaterial,
      rockGeometry: owner.own(createRockGeometry(48)), rockMaterial,
      logGeometry: owner.own(brokenLogGeometry(127)), logMaterial,
      rockDepth: owner.own(new T.MeshDepthMaterial()), logDepth: owner.own(new T.MeshDepthMaterial()),
      rainAtlas, waterSlopes,
    },
  });
  const kit = vegetationFromTextures(48, u, owner, false, {
    atlas: makeLinearMap(owner, 'leafAtlas'),
    leafDetail: makeLinearMap(owner, 'leafDetail'),
    bark: makeLinearMap(owner, 'bark'),
    barkNormal: makeLinearMap(owner, 'barkNorm'),
  });
  const vegetation = createVegetation(world, terrain, u, owner, occ, culler, { kit });
  const water = createWater(terrain, u, owner);
  return { owner, terrain, vegetation, water, occ, culler, origin: [0, 0] };
}

function makeReversedCamera(): T.PerspectiveCamera {
  const cam = new T.PerspectiveCamera(42, 1.6, 0.4, 9000);
  const c = cam as T.Camera & { coordinateSystem: number; _reversedDepth?: boolean };
  c.coordinateSystem = T.WebGPUCoordinateSystem;
  c._reversedDepth = true;
  cam.updateProjectionMatrix();
  cam.position.set(0, 8, 16);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  return cam;
}

function makeCreatureFrame(camera: T.PerspectiveCamera, serial: number, epoch: number, cut: boolean): CreatureFrame {
  return {
    dt: 1 / 60,
    elapsed: serial / 60,
    selectedId: null,
    simRate: 1,
    playbackRate: 1,
    subTick: 0,
    camera,
    daylight: 1,
    rain: 0,
    highlightTroopId: null,
    layers: { labels: false, social: false, perception: false },
    closeView: true,
    quality: 'high',
    shadowUpdate: true,
    aspect: 1.6,
    heroHint: -1,
    epoch,
    serial,
    cut,
    focusX: 0,
    focusZ: 0,
  };
}

function createJoinedFixture() {
  installCanvasDom();
  const owner = new Owner();
  const world = createWorld(48);
  const scene = new T.Scene();
  const pmremRT = owner.own(new T.RenderTarget(384, 512, { type: T.HalfFloatType, depthBuffer: false, generateMipmaps: false }));
  Object.assign(pmremRT.texture, { mapping: T.CubeUVReflectionMapping, name: 'PMREM.cubeUv', isPMREMTexture: true });
  scene.environment = pmremRT.texture;
  scene.environmentNode = pmremTexture(pmremRT.texture);

  const noise = owner.own(createNoiseTexture(48));
  const u = createSharedUniforms(noise, noise, biomeEffects('?biome=all'));
  const win = createStandaloneWindow(world, u);
  owner.own(win.owner);

  // Place a live chimp perched on a real tree that has crown branch metadata so both Phase A loads and Phase B branchOffset run.
  const limbScratch: LimbInfo = {
    ax: 0, ay: 0, az: 0, radius: 0, bx: 0, by: 0, bz: 0, lobeRadius: 0, u: 0.5, tipRadius: 0, objSlot: -1, limbIndex: -1,
  };
  const anchorScratch = new T.Vector3();
  const perchedTree = world.trees.find(
    t => win.vegetation.branchAnchor(t.id, world.chimps[0].id, anchorScratch) && win.vegetation.limbInfo(t.id, world.chimps[0].id, limbScratch),
  );
  assert.ok(perchedTree, 'expected at least one tree with branchAnchor and limbInfo');

  const chimp = world.chimps[0];
  chimp.alive = true;
  chimp.action = 'forage';
  chimp.targetId = perchedTree.id;
  chimp.position = [perchedTree.position[0], 6.0, perchedTree.position[2]];

  const bridge = createEnvPasses({
    scene,
    world,
    uniforms: u,
    smooth: false,
    sceneOutputs: o => mrt({ motionDepth: sceneOutputs(o) }),
    prepassOutputs: o => mrt({ motionDepth: prepassOutputs(o) }),
  });
  owner.own(bridge);
  bridge.prepare(win);
  bridge.mount(win, 1);

  const env = createEnvState();
  readEnvironment(world, env, 1 / 60, 1 / 60, true);
  const camera = makeReversedCamera();
  camera.position.set(perchedTree.position[0], 9, perchedTree.position[2] + 14);
  camera.lookAt(perchedTree.position[0], 4, perchedTree.position[2]);
  camera.updateMatrixWorld();

  const envFrame = createEnvFrame(win, env, camera);
  envFrame.width = 640;
  envFrame.height = 400;

  let activeWin = win;
  const queries = createEnvWindowQueries(() => activeWin);
  const ripples: Array<{ x: number; z: number; strength: number }> = [];
  const rippleSink: RippleSink = {
    ripple(x, z, strength) { ripples.push({ x, z, strength }); },
  };
  const creatures = owner.own(createCreatures({
    scene,
    world,
    container: stubContainer(640, 400),
    ...queries,
    ripple: (x, z, strength) => { forwardCreatureRipple(rippleSink, x, z, strength, envFrame.cut, envFrame.simRate); },
  }));

  const mockGpu = {} as unknown as T.WebGPURenderer;
  return {
    owner,
    world,
    scene,
    win,
    setActiveWin(next: EnvWindow) { activeWin = next; },
    bridge,
    env,
    camera,
    envFrame,
    creatures,
    perchedTree,
    ripples,
    mockGpu,
  };
}

test('W2-JOIN 1: Phase A (collectSupports) -> passes.begin -> Phase B (update) -> passes.compute ordering and serial parity over 10 frames', () => {
  const f = createJoinedFixture();
  try {
    const coupler = createWave2FrameCoupler();
    const origBeginDynamics = f.win.vegetation.beginDynamics.bind(f.win.vegetation);
    const origBranchOffset = f.win.vegetation.branchOffset.bind(f.win.vegetation);

    let phase: 'idle' | 'phaseA' | 'begin' | 'phaseB' | 'compute' = 'idle';
    let lastBeginDynamicsSerial = -1;
    let phaseABranchOffsetCalls = 0;
    let phaseBBranchOffsetCalls = 0;
    let branchOffsetBeforeBeginDynamics = 0;

    f.win.vegetation.beginDynamics = (serial, fx, fz, simRate, cut) => {
      lastBeginDynamicsSerial = serial;
      return origBeginDynamics(serial, fx, fz, simRate, cut);
    };
    f.win.vegetation.branchOffset = (treeId, seed, out, uVal, previous, tangentDelta) => {
      if (phase === 'phaseA') phaseABranchOffsetCalls++;
      if (phase === 'phaseB') {
        phaseBBranchOffsetCalls++;
        if (lastBeginDynamicsSerial !== f.envFrame.serial) branchOffsetBeforeBeginDynamics++;
      }
      return origBranchOffset(treeId, seed, out, uVal, previous, tangentDelta);
    };

    let sawNonEmptyLoads = false;
    let sawNonEmptyPoses = false;

    for (let serial = 1; serial <= 10; serial++) {
      const cut = serial === 1;
      const cf = makeCreatureFrame(f.camera, serial, 1, cut);
      cf.focusX = f.perchedTree.position[0];
      cf.focusZ = f.perchedTree.position[2];

      f.envFrame.serial = serial;
      f.envFrame.epoch = 1;
      f.envFrame.dt = 1 / 60;
      f.envFrame.elapsed = serial / 60;
      f.envFrame.simRate = 1;
      f.envFrame.focusX = cf.focusX;
      f.envFrame.focusZ = cf.focusZ;
      f.envFrame.cut = cut;
      f.envFrame.resetHistory = cut;

      phase = 'phaseA';
      const liveLoads = f.creatures.collectSupports(cf);
      coupler.liveBegin(serial, liveLoads);
      assert.equal(liveLoads.serial, serial, `frame ${serial}: Phase A loads.serial must match frame serial`);
      assert.equal(coupler.loads.serial, serial, `frame ${serial}: coupler.loads.serial must match frame serial`);
      if (liveLoads.count > 0) sawNonEmptyLoads = true;

      phase = 'begin';
      f.bridge.begin(f.envFrame, coupler.loads);
      assert.equal(lastBeginDynamicsSerial, serial, `frame ${serial}: beginDynamics must run inside passes.begin`);

      phase = 'phaseB';
      f.creatures.update(cf);
      const snap = f.creatures.kinetic.snapshot;
      coupler.liveUpdate(serial, snap);
      assert.equal(snap.serial, serial, `frame ${serial}: Phase B snapshot.serial must match frame serial`);
      assert.equal(coupler.poses.serial, serial, `frame ${serial}: coupler.poses.serial must match frame serial`);
      if (snap.count > 0) sawNonEmptyPoses = true;

      phase = 'compute';
      f.bridge.compute(f.mockGpu, f.envFrame, coupler.poses);
      f.bridge.finish(serial);
    }

    assert.equal(phaseABranchOffsetCalls, 0, 'branchOffset must NEVER be read during Phase A (collectSupports)');
    assert.ok(phaseBBranchOffsetCalls > 0, 'branchOffset must be read during Phase B (creatures.update) for perched chimp');
    assert.equal(branchOffsetBeforeBeginDynamics, 0, 'every Phase B branchOffset read must happen after beginDynamics for the same serial');
    assert.ok(sawNonEmptyLoads, 'expected non-empty SupportLoads from perched chimp');
    assert.ok(sawNonEmptyPoses, 'expected non-empty KineticSnapshot rows from creatures.update');

    // Negative contract check: real passes reject mismatched serials.
    f.envFrame.serial = 11;
    assert.throws(
      () => f.bridge.begin(f.envFrame, { ...coupler.loads, serial: 10 }),
      /Invalid same-frame supports/,
    );
    const loads11 = f.creatures.collectSupports(makeCreatureFrame(f.camera, 11, 1, false));
    f.bridge.begin(f.envFrame, loads11);
    assert.throws(
      () => f.bridge.compute(f.mockGpu, f.envFrame, { ...coupler.poses, serial: 10 }),
      /Stale environment poses/,
    );
  } finally {
    f.owner.dispose();
  }
});

test('W2-JOIN 2: Dynamic EnvWindow query routing swaps cleanly from win1 to win2 with zero stale caching', () => {
  installCanvasDom();
  const owner = new Owner();
  const world = createWorld(48);
  const scene = new T.Scene();
  const tree = world.trees[0];
  const chimp = world.chimps[0];
  chimp.alive = true;
  chimp.action = 'forage';
  chimp.targetId = tree.id;
  chimp.position = [tree.position[0], 6.0, tree.position[2]];

  const counts1 = { contactSurface: 0, puddleDepth: 0, limbInfo: 0, branchOffset: 0 };
  const counts2 = { contactSurface: 0, puddleDepth: 0, limbInfo: 0, branchOffset: 0 };

  function makeMockWin(
    tag: 1 | 2,
    counts: typeof counts1,
  ): EnvWindow {
    const surfaceY = tag === 1 ? 1.25 : 4.75;
    const puddleVal = tag === 1 ? 0.04 : 0.19;
    const limbIdx = tag === 1 ? 3 : 7;
    const limbU = tag === 1 ? 0.25 : 0.85;
    const offX = tag === 1 ? 0.11 : -0.44;
    const offY = tag === 1 ? 0.22 : 0.55;
    const offZ = tag === 1 ? 0.33 : -0.66;

    return {
      origin: tag === 1 ? [0, 0] : [160, 0],
      terrain: {
        walkable: () => surfaceY,
        height: () => surfaceY,
        pools: [],
        river: { width: 4 },
        riverDistance: () => 50,
        waterEdge: (_x: number, _z: number, out: T.Vector3) => { out.set(tag, 0, tag); return true; },
        contactSurface(_x: number, _z: number, out: ContactSurface) {
          counts.contactSurface++;
          out.y = surfaceY;
          out.nx = 0; out.ny = 1; out.nz = 0;
          out.kind = tag;
          out.objectId = tag * 100;
          out.waterY = -Infinity;
          out.solidY = surfaceY;
          return true;
        },
        puddleDepth() {
          counts.puddleDepth++;
          return puddleVal;
        },
      },
      vegetation: {
        treeAnchor(_treeId: number, out: T.Vector3) {
          out.set(tree.position[0], surfaceY + 6, tree.position[2]);
          return true;
        },
        branchAnchor(_treeId: number, _seed: number, out: T.Vector3, outAxisRadius?: T.Vector4, outCenter?: T.Vector3) {
          out.set(tree.position[0], surfaceY + 6, tree.position[2]);
          outAxisRadius?.set(1, 0, 0, 0.14);
          outCenter?.set(tree.position[0], surfaceY + 5.86, tree.position[2]);
          return true;
        },
        limbInfo(_treeId: number, _seed: number, out: LimbInfo) {
          counts.limbInfo++;
          out.ax = tree.position[0]; out.ay = surfaceY + 5.5; out.az = tree.position[2];
          out.radius = 0.14;
          out.bx = tree.position[0] + 2; out.by = surfaceY + 6.0; out.bz = tree.position[2];
          out.lobeRadius = 3;
          out.u = limbU;
          out.tipRadius = 0.08;
          out.objSlot = tag;
          out.limbIndex = limbIdx;
          return true;
        },
        branchOffset(_treeId: number, _seed: number, out: T.Vector3, _u?: number, _previous?: boolean, tangentDelta?: T.Vector3) {
          counts.branchOffset++;
          out.set(offX, offY, offZ);
          tangentDelta?.set(0, 0, 0);
          return true;
        },
        trunkAt(_treeId: number, _y: number, out: T.Vector4) {
          out.set(tree.position[0], surfaceY, tree.position[2], 0.35);
          return true;
        },
        limbNear() { return false; },
        barkColor(_treeId: number, out: T.Color) { out.setRGB(0.2 * tag, 0.15, 0.1); return true; },
      },
    } as unknown as EnvWindow;
  }

  const win1 = makeMockWin(1, counts1);
  const win2 = makeMockWin(2, counts2);
  let activeWin = win1;
  const queries = createEnvWindowQueries(() => activeWin);

  const surfOut: ContactSurface = { y: 0, nx: 0, ny: 1, nz: 0, kind: 0, objectId: -1, waterY: -Infinity, solidY: 0 };
  const limbOut: LimbInfo = { ax: 0, ay: 0, az: 0, radius: 0, bx: 0, by: 0, bz: 0, lobeRadius: 0, u: 0, tipRadius: 0, objSlot: -1, limbIndex: -1 };
  const offOut = new T.Vector3();

  // Direct query checks before swap -> win1
  assert.equal(queries.contactSurface(0, 0, surfOut), true);
  assert.equal(surfOut.y, 1.25);
  assert.equal(surfOut.objectId, 100);
  assert.equal(queries.puddleDepth(0, 0), 0.04);
  assert.equal(queries.limbInfo(tree.id, chimp.id, limbOut), true);
  assert.equal(limbOut.limbIndex, 3);
  assert.equal(limbOut.u, 0.25);
  assert.equal(queries.branchOffset(tree.id, chimp.id, offOut, 0.25, false), true);
  assert.deepEqual([offOut.x, offOut.y, offOut.z], [0.11, 0.22, 0.33]);

  const camera = makeReversedCamera();
  camera.position.set(tree.position[0], 9, tree.position[2] + 12);
  camera.lookAt(tree.position[0], 5, tree.position[2]);
  camera.updateMatrixWorld();

  const creatures = owner.own(createCreatures({
    scene,
    world,
    container: stubContainer(640, 400),
    ...queries,
  }));

  try {
    // Frame 1 on win1
    const cf1 = makeCreatureFrame(camera, 1, 1, true);
    const loads1 = creatures.collectSupports(cf1);
    creatures.update(cf1);
    assert.ok(counts1.limbInfo > 0 && counts1.branchOffset > 0 && counts1.contactSurface > 0, 'win1 queries must be exercised before swap');
    assert.equal(counts2.contactSurface + counts2.puddleDepth + counts2.limbInfo + counts2.branchOffset, 0, 'win2 must not be queried before swap');
    assert.ok(loads1.count > 0);
    assert.equal(loads1.ids[2], 3, 'Phase A load on win1 must carry win1 limbIndex=3');

    // Swap active window to win2 and snapshot win1 call counts.
    activeWin = win2;
    const win1AfterSwap = { ...counts1 };

    // Direct query checks immediately reflect win2 with zero hits on win1.
    assert.equal(queries.contactSurface(0, 0, surfOut), true);
    assert.equal(surfOut.y, 4.75);
    assert.equal(surfOut.objectId, 200);
    assert.equal(queries.puddleDepth(0, 0), 0.19);
    assert.equal(queries.limbInfo(tree.id, chimp.id, limbOut), true);
    assert.equal(limbOut.limbIndex, 7);
    assert.equal(limbOut.u, 0.85);
    assert.equal(queries.branchOffset(tree.id, chimp.id, offOut, 0.85, false), true);
    assert.deepEqual([offOut.x, offOut.y, offOut.z], [-0.44, 0.55, -0.66]);

    // Frame 2 on win2 via real createCreatures (epoch incremented + cut=true).
    const cf2 = makeCreatureFrame(camera, 2, 2, true);
    const loads2 = creatures.collectSupports(cf2);
    creatures.update(cf2);
    assert.deepEqual(counts1, win1AfterSwap, 'zero queries may hit stale win1 after window swap');
    assert.ok(counts2.limbInfo > 1 && counts2.branchOffset > 1 && counts2.contactSurface > 1, 'creatures must immediately route queries to win2');
    assert.ok(loads2.count > 0);
    assert.equal(loads2.ids[2], 7, 'Phase A load after swap must carry win2 limbIndex=7');
  } finally {
    owner.dispose();
  }
});

test('W2-JOIN 3: createWave2FrameCoupler handles pre-live replay and 120 replayFrame cycles against real EnvPasses without stale-serial throws or transient re-emission', () => {
  const f = createJoinedFixture();
  try {
    // Subtest A: prepareReplay(1) before any live frame.
    const coldCoupler = createWave2FrameCoupler();
    const coldView = coldCoupler.prepareReplay(1);
    assert.equal(coldView.loads.serial, 1);
    assert.equal(coldView.loads.count, 0);
    assert.equal(coldView.poses.serial, 1);
    assert.equal(coldView.poses.count, 0);
    assert.equal(coldView.poses.rows.length, 0);
    assert.equal(coldView.poses.wakes.count, 0);
    assert.equal(coldView.poses.water.count, 0);
    assert.equal(coldView.poses.bursts.count, 0);

    f.envFrame.serial = 1;
    f.envFrame.epoch = 1;
    f.envFrame.dt = 1 / 60;
    f.envFrame.elapsed = 1 / 60;
    f.envFrame.simRate = 1;
    f.envFrame.cut = true;
    f.envFrame.resetHistory = true;
    f.bridge.begin(f.envFrame, coldCoupler.loads);
    f.bridge.compute(f.mockGpu, f.envFrame, coldCoupler.poses);
    f.bridge.finish(1);

    // Subtest B: Live frames 2..10, then inject non-empty wakes/water/bursts on live frame 10, then 120 replays (serial 11..130).
    const coupler = createWave2FrameCoupler();
    for (let serial = 2; serial <= 10; serial++) {
      const cf = makeCreatureFrame(f.camera, serial, 1, serial === 2);
      f.envFrame.serial = serial;
      f.envFrame.dt = 1 / 60;
      f.envFrame.elapsed = serial / 60;
      f.envFrame.simRate = 1;
      f.envFrame.cut = serial === 2;
      f.envFrame.resetHistory = serial === 2;

      const liveLoads = f.creatures.collectSupports(cf);
      coupler.liveBegin(serial, liveLoads);
      f.bridge.begin(f.envFrame, coupler.loads);

      f.creatures.update(cf);
      const snap = f.creatures.kinetic.snapshot;
      if (serial === 10) {
        // Populate non-empty transients on a mutable kinetic bank backed by the same steady-state rows to verify live vs replay isolation.
        const bank = createKineticBank();
        bank.snapshot.serial = serial;
        bank.snapshot.count = snap.count;
        for (let i = 0; i < snap.count; i++) bank.snapshot.rows[i] = snap.rows[i] as typeof bank.snapshot.rows[number];
        pushWake(bank, 1, 0, 0, 0, 1, 1, 0.5, 0.2, 0.3, 0.8);
        pushWater(bank, 1, 0, 1.5, 2.5, 0.25, 0.0, 0.1, 0.1, -0.03, 0);
        pushBurst(bank, 1, 1.0, 2.0, 3.0, 12, 0.2, 0.5, 0.1, 0);
        assert.equal(bank.snapshot.wakes.count, 1);
        assert.equal(bank.snapshot.water.count, 1);
        assert.equal(bank.snapshot.bursts.count, 1);
        coupler.liveUpdate(serial, bank.snapshot);
      } else {
        coupler.liveUpdate(serial, snap);
      }
      f.bridge.compute(f.mockGpu, f.envFrame, coupler.poses);
      f.bridge.finish(serial);
    }

    const liveLoadsCount = coupler.loads.count;
    const livePosesCount = coupler.poses.count;
    const liveRowsLength = coupler.poses.rows.length;
    const liveSnapRef = coupler.poses;
    assert.ok(liveLoadsCount > 0, 'preceding live frame must have non-empty SupportLoads');
    assert.ok(livePosesCount > 0, 'preceding live frame must have non-empty posed rows');
    assert.equal(liveSnapRef.wakes.count, 1);
    assert.equal(liveSnapRef.water.count, 1);
    assert.equal(liveSnapRef.bursts.count, 1);

    // Spy on water.ripple to prove replay frames emit ZERO ripples from poses.water.
    let waterRipplesDuringReplay = 0;
    const origWaterRipple = f.win.water.ripple.bind(f.win.water);
    f.win.water.ripple = (x, z, strength, elapsed) => {
      waterRipplesDuringReplay++;
      return origWaterRipple(x, z, strength, elapsed);
    };

    for (let serial = 11; serial <= 130; serial++) {
      f.envFrame.serial = serial;
      f.envFrame.dt = 1 / 60;
      f.envFrame.elapsed += 1 / 60;
      f.envFrame.cut = false;
      f.envFrame.resetHistory = false;

      const view = coupler.prepareReplay(serial);
      assert.equal(view.loads, coupler.loads);
      assert.equal(view.poses, coupler.poses);
      assert.equal(view.loads.serial, serial);
      assert.equal(view.poses.serial, serial);
      assert.equal(view.loads.count, liveLoadsCount);
      assert.equal(view.poses.count, livePosesCount);
      assert.equal(view.poses.rows.length, liveRowsLength);
      assert.equal(view.poses.wakes.count, 0);
      assert.equal(view.poses.water.count, 0);
      assert.equal(view.poses.bursts.count, 0);

      f.bridge.begin(f.envFrame, coupler.loads);
      f.bridge.compute(f.mockGpu, f.envFrame, coupler.poses);
      f.bridge.finish(serial);
    }

    assert.equal(waterRipplesDuringReplay, 0, '120 replay cycles must emit 0 water ripples');
    // Original live snapshot transient counts must remain untouched.
    assert.equal(liveSnapRef.wakes.count, 1);
    assert.equal(liveSnapRef.water.count, 1);
    assert.equal(liveSnapRef.bursts.count, 1);

    // Mismatched-serial alignment safety in liveBegin / liveUpdate does not mutate input.
    const misalignedLoads = { serial: 99, count: 1, ids: coupler.loads.ids, values: coupler.loads.values };
    const alignedLoads = coupler.liveBegin(131, misalignedLoads);
    assert.equal(alignedLoads.serial, 131);
    assert.equal(misalignedLoads.serial, 99);
    const misalignedSnap = { ...liveSnapRef, serial: 99 };
    const alignedSnap = coupler.liveUpdate(131, misalignedSnap);
    assert.equal(alignedSnap.serial, 131);
    assert.equal(alignedSnap.water.count, 1);
    assert.equal(misalignedSnap.serial, 99);
  } finally {
    f.owner.dispose();
  }
});

test('W2-JOIN 4: Drinking (0.5) vs wading (0.8) ripple gate, cut/simRate suppression, and stub no-op', () => {
  const calls: Array<{ x: number; z: number; strength: number }> = [];
  const real: RippleSink = {
    ripple(x, z, strength) { calls.push({ x, z, strength }); },
  };

  // Positive: drinking lips (0.5) at simRate <= 180 and !cut.
  assert.equal(forwardCreatureRipple(real, 3.2, -4.5, 0.5, false, 1), true);
  assert.equal(forwardCreatureRipple(real, 1.0, 2.0, DRINKING_RIPPLE_MAX_STRENGTH, false, RIPPLE_MAX_SIM_RATE), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], { x: 3.2, z: -4.5, strength: 0.5 });
  assert.deepEqual(calls[1], { x: 1.0, z: 2.0, strength: DRINKING_RIPPLE_MAX_STRENGTH });

  // Negative: wading (0.8) dropped when real is active (handled once by poses.water -> env-passes.compute).
  assert.equal(forwardCreatureRipple(real, 3.2, -4.5, 0.8, false, 1), false);
  assert.equal(forwardCreatureRipple(real, 3.2, -4.5, 0.56, false, 1), false);

  // Negative: cut = true or simRate > 180 suppresses drinking ripples too.
  assert.equal(forwardCreatureRipple(real, 3.2, -4.5, 0.5, true, 1), false);
  assert.equal(forwardCreatureRipple(real, 3.2, -4.5, 0.5, false, RIPPLE_MAX_SIM_RATE + 1), false);

  // Negative: non-positive / non-finite values rejected.
  assert.equal(forwardCreatureRipple(real, 3.2, -4.5, 0, false, 1), false);
  assert.equal(forwardCreatureRipple(real, 3.2, -4.5, -0.5, false, 1), false);
  assert.equal(forwardCreatureRipple(real, 3.2, -4.5, Number.NaN, false, 1), false);
  assert.equal(forwardCreatureRipple(real, Number.NaN, -4.5, 0.5, false, 1), false);
  assert.equal(forwardCreatureRipple(real, 3.2, Number.POSITIVE_INFINITY, 0.5, false, 1), false);
  assert.equal(forwardCreatureRipple(real, 3.2, -4.5, 0.5, false, Number.NaN), false);

  // Stub (null/undefined): clean no-op without throwing.
  assert.equal(forwardCreatureRipple(null, 3.2, -4.5, 0.5, false, 1), false);
  assert.equal(forwardCreatureRipple(undefined, 3.2, -4.5, 0.5, false, 1), false);

  assert.equal(calls.length, 2, 'only the 2 valid drinking calls may reach real.ripple');
});

test('W2-JOIN 5: GP-1 zero-allocation proof for createWave2FrameCoupler + forwardCreatureRipple (3,000 warm + 10,000 measured mixed live/replay)', () => {
  const script = `
    import { PerformanceObserver, performance } from 'node:perf_hooks';
    import v8 from 'node:v8';
    import { createKineticBank, beginLoads, beginSnapshot } from './src/render/creatures/kinetic.ts';
    import { createWave2FrameCoupler, forwardCreatureRipple } from './src/render/webgpu/scene-webgpu.ts';

    const collect = globalThis.gc;
    if (typeof collect !== 'function') throw new Error('requires --expose-gc');

    const newSpace = () => {
      const spaces = v8.getHeapSpaceStatistics();
      for (let i = 0; i < spaces.length; i++) {
        if (spaces[i].space_name === 'new_space') return spaces[i].space_used_size;
      }
      return -1;
    };

    const gcTimes = [];
    const obs = new PerformanceObserver(list => {
      for (const e of list.getEntries()) gcTimes.push(e.startTime);
    });
    obs.observe({ entryTypes: ['gc'] });

    const coupler = createWave2FrameCoupler();
    const bank = createKineticBank();
    const snapIn = { serial: 0, focusX: 0, focusZ: 0, focalId: -1, cut: false };
    let rippleCount = 0;
    const sink = { ripple(_x, _z, _s) { rippleCount++; } };

    function step(i) {
      const serial = i + 1;
      if ((i & 1) === 0) {
        beginLoads(bank, serial);
        coupler.liveBegin(serial, bank.loads);
        snapIn.serial = serial;
        beginSnapshot(bank, snapIn);
        coupler.liveUpdate(serial, bank.snapshot);
        forwardCreatureRipple(sink, 1.5, -2.5, 0.5, false, 1);
        forwardCreatureRipple(sink, 1.5, -2.5, 0.8, false, 1);
      } else {
        const view = coupler.prepareReplay(serial);
        if (view.loads.serial !== serial || view.poses.serial !== serial) throw new Error('serial mismatch');
        forwardCreatureRipple(sink, 1.5, -2.5, 0.5, true, 1);
      }
    }

    for (let i = 0; i < 3000; i++) step(i);
    collect(); collect();
    const p0 = newSpace(), p1 = newSpace(), newSpaceOverhead = Math.max(0, p1 - p0);
    const before = newSpace();
    const t0 = performance.now();
    for (let i = 3000; i < 13000; i++) step(i);
    const t1 = performance.now();
    const after = newSpace();
    collect(); collect();
    const h0 = process.memoryUsage().heapUsed;
    const h1 = process.memoryUsage().heapUsed;
    const heapOverhead = Math.max(0, h1 - h0);
    const heapBefore = process.memoryUsage().heapUsed;
    const t2 = performance.now();
    for (let i = 13000; i < 23000; i++) step(i);
    const t3 = performance.now();
    const heapAfter = process.memoryUsage().heapUsed;
    await new Promise(resolve => setTimeout(resolve, 40));
    obs.disconnect();

    const during = gcTimes.filter(t => (t >= t0 && t <= t1) || (t >= t2 && t <= t3));
    process.stdout.write(JSON.stringify({
      gc: during.length,
      newSpaceGrowth: Math.max(0, after - before - newSpaceOverhead),
      heapGrowth: Math.max(0, heapAfter - heapBefore - heapOverhead),
      rippleCount,
      ms: t1 - t0,
    }) + '\\n');
  `;

  const r = spawnSync(process.execPath, ['--expose-gc', '--import', 'tsx', '--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stderr.slice(-2000));
  const result = JSON.parse(r.stdout.trim().split('\n').pop()!) as {
    gc: number;
    newSpaceGrowth: number;
    heapGrowth: number;
    rippleCount: number;
    ms: number;
  };
  assert.equal(result.gc, 0, `expected 0 GC entries in 10,000 mixed live+replay calls, got ${result.gc}`);
  assert.ok(result.newSpaceGrowth <= 4096, `new_space grew ${result.newSpaceGrowth} B (limit 4096 B)`);
  assert.ok(result.heapGrowth <= 4096, `heapUsed grew ${result.heapGrowth} B (limit 4096 B)`);
  assert.equal(result.rippleCount, 11500, 'only live drinking ripples (half of 23,000 steps) should reach sink');
});
