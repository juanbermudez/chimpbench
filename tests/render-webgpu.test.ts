import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import * as T from 'three/webgpu';
import { createWebGPUSceneAdapter, probeWebGPUSupport, wantsWebGPU } from '../src/render/webgpu';
import { nextWindowOrigin, restoreControls, type RecoveryState } from '../src/render/webgpu/scene-state';
import { createStubEnvPasses } from '../src/render/webgpu/env-bridge-stub';
import { JITTER, JITTER_PHASES, halton, jitter, jitterProjection, resetHistory, targetBytes, varianceClip } from '../src/render/webgpu/traa';
import { HISTORY_FIXTURE, type FixtureRow } from '../src/render/webgpu/webgpu-post';
import { createChimpMaterials as createChimpLook } from '../src/render/webgpu/tsl-chimp';
import { createMaterials } from '../src/render/webgpu/tsl-materials';
import { createChimpMaterials } from '../src/render/creatures/material';
import { Owner } from '../src/render/env/shared';

test('only a literal backend=webgpu requests the optional renderer', async () => {
  for (const query of ['', '?webgpu=1', '?backend=WebGPU', '?backend=webgpu2', '?backend=webgl2&backend=webgpu']) {
    assert.equal(wantsWebGPU(query), false);
    const fallback = () => { throw new Error('not called'); };
    assert.equal(await createWebGPUSceneAdapter(query, fallback), fallback);
  }
  assert.ok(wantsWebGPU('?seed=48&backend=webgpu'));
});

test('unsupported, denied and missing adapters give actionable fallback diagnostics', async () => {
  for (const [result, message] of [
    [await probeWebGPUSupport(null), /navigator.gpu/],
    [await probeWebGPUSupport({ requestAdapter: async () => null }), /No WebGPU adapter/],
    [await probeWebGPUSupport({ requestAdapter: async () => { throw new Error('denied'); } }), /denied/],
  ] as const) {
    assert.equal(result.supported, false);
    assert.match(result.reason, message);
  }
  const adapter = {} as GPUAdapter;
  assert.deepEqual(await probeWebGPUSupport({ requestAdapter: async () => adapter }), { supported: true, adapter });
});

test('centred Halton jitter is deterministic, bounded and visits all four subpixels', () => {
  assert.equal(halton(5, 2), 0.625);
  assert.equal(halton(3, 3), 1/9);
  assert.throws(() => halton(1, 1), RangeError);
  assert.deepEqual(jitter(0), [0, 1/3-0.5]);
  const cells = new Set<string>();
  for (let i = 0; i < 16; i++) {
    const [x,y] = jitter(i);
    assert.ok(Math.abs(x) < 0.5 && Math.abs(y) < 0.5);
    assert.deepEqual(jitter(i+16), [x,y]);
    cells.add(String([x >= 0, y >= 0]));
  }
  assert.equal(cells.size, 4);
});

test('variance clip preserves inliers, bounds highlights and rejects stale chroma on flat surfaces', () => {
  assert.equal(varianceClip(1, [0,1,2]), 1);
  assert.equal(varianceClip(-0.75, Array(9).fill(0.25)), 0.25);
  assert.equal(varianceClip(40, [0,0,2,2]), 2.25);
  assert.equal(varianceClip(-40, [0,0,2,2]), -0.25);
});

const key = { mode:'close', window:{}, width:1440, height:900, nativeWidth:2880, nativeHeight:1800 };
test('history survives steady frames only within the same mode, window and resolutions', () => {
  assert.ok(resetHistory(undefined,key,false));
  assert.ok(!resetHistory(key,{ ...key },false));
  assert.ok(resetHistory(key,key,true));
  for (const patch of [{mode:'rts'},{window:{}},{width:900},{height:450},{nativeWidth:1440},{nativeHeight:900},{generation:1}]) {
    assert.ok(resetHistory(key,{ ...key, ...patch },false), JSON.stringify(patch));
  }
  // One scene slot, two 4 B history banks and last frame's depth: the High and Smooth totals of the frame contract.
  assert.deepEqual(targetBytes(1920,1200,2880,1800), { scene:46080000, history:41472000, previousZ:4608000, total:92160000 });
  assert.deepEqual(targetBytes(1440,900,2880,1800), { scene:25920000, history:41472000, previousZ:2592000, total:69984000 });
});

test('the projection jitter moves the image by one phase of the sequence, right and down, for both camera kinds', () => {
  const w = 1920, h = 1200;
  for (const camera of [new T.PerspectiveCamera(40, w / h, 0.1, 500), new T.OrthographicCamera(-8, 8, 5, -5, 0.1, 500)]) {
    camera.updateProjectionMatrix();
    const perspective = camera instanceof T.PerspectiveCamera, point = new T.Vector3(0.7, -0.4, -12);
    const still = point.clone().applyMatrix4(camera.projectionMatrix);
    for (let phase = 0; phase < JITTER_PHASES; phase++) {
      const jittered = camera.projectionMatrix.clone();
      jitterProjection(jittered.elements, perspective, phase, w, h);
      const moved = point.clone().applyMatrix4(jittered);
      // Clip space is y up, pixels are y down.
      const dx = (moved.x - still.x) * w / 2, dy = -(moved.y - still.y) * h / 2;
      assert.ok(Math.abs(dx - JITTER[phase * 2]) < 1e-4, `phase ${phase} x ${dx}`);
      assert.ok(Math.abs(dy - JITTER[phase * 2 + 1]) < 1e-4, `phase ${phase} y ${dy}`);
      assert.ok(Math.abs(moved.z - still.z) < 1e-6, `phase ${phase} depth moved`);
    }
  }
});

test('TSL canopy and the row-skinned chimp write their own motion', () => {
  const owner = new Owner();
  const materials = createMaterials(owner);
  const passes = owner.own(createStubEnvPasses(materials, owner));
  // The creature layer's own set: its row texture and look values are what the node materials read.
  const source = createChimpMaterials(2);
  const prior = owner.own(new T.DataTexture());
  const xray = { uOpacity: { value: 0 }, uViewport: { value: new T.Vector2(1440, 900) }, uBias: { value: 0.9 }, uLine: { value: new T.Color() },
    uFillK: { value: 1 }, uLens: { value: new T.Vector4() }, uLensAspect: { value: 1.6 } };
  const chimp = owner.own(createChimpLook(source.texture, prior, passes.light, source.uniforms, xray));
  const leaves = owner.own(materials.foliage(new T.Texture(),true));
  assert.notEqual(materials.wind.value,materials.lastWind.value);
  for (const [name, m] of Object.entries({ body: chimp.body, shell: chimp.shell, leaves })) {
    assert.ok(m.positionNode?.isNode, `${name}: position`);
    assert.ok(m.mrtNode?.has('motionDepth'), `${name}: motion output`);
  }
  // The chimp computes its whole surface itself; the canopy goes through the stand-in's lit colour.
  assert.ok(chimp.body.outputNode?.isNode && chimp.shell.outputNode?.isNode && leaves.colorNode?.isNode, 'colour');
  assert.notEqual(chimp.body.mrtNode,leaves.mrtNode);
  // The caster and the x-ray pair draw no colour of the surface and no motion of their own.
  for (const [name, m] of Object.entries({ shadow: chimp.shadow, fill: chimp.xrayFill, line: chimp.xrayLine })) assert.ok(m.positionNode?.isNode || m.vertexNode?.isNode, `${name}: skinned`);
  assert.ok(chimp.xrayFill.transparent && !chimp.xrayFill.depthWrite && chimp.xrayLine.transparent, 'the x-ray blends over the scene');
  assert.ok(leaves.alphaTest > 0 && !leaves.transparent, 'cutout leaves');
  owner.dispose();
  source.material.dispose(); source.depth.dispose(); source.shell.dispose(); source.texture.dispose();
});

test('recovery restores controls in order and distinguishes a live follow from a free pan', () => {
  const state: RecoveryState = {
    mode: 'close', selectedId: 1, followId: 2, x: 3950, z: 60,
    layers: { canopy: false, fruit: true, labels: true, weather: false, social: true, territory: false, perception: true },
    smooth: true, quality: 'medium', frameCap: false, autoQuality: false,
    insets: { left: 120, right: 36, top: 300, bottom: 23 },
  };
  const calls: unknown[][] = [];
  const controls: Parameters<typeof restoreControls>[0] = {
    setLayer: (key, value) => calls.push([key, value]),
    setSmoothMode: on => calls.push(['smooth', on]),
    setQuality: quality => calls.push(['quality', quality]),
    setFrameCap: on => calls.push(['cap', on]),
    setInsets: insets => calls.push(['insets', insets]),
    setView: mode => calls.push(['view', mode]),
    focusChimp: id => calls.push(['focus', id]),
    panTo: (x, z) => calls.push(['pan', x, z]),
  };
  const debug = { set autoQuality(on: boolean) { calls.push(['auto', on]); } };
  restoreControls(controls, debug, state);
  assert.deepEqual(calls, [
    ...Object.entries(state.layers), ['smooth', true], ['quality', 'medium'], ['cap', false],
    ['auto', false], ['insets', state.insets], ['view', 'close'], ['focus', 2],
  ]);
  calls.length = 0;
  restoreControls(controls, debug, { ...state, mode: 'rts', followId: null, autoQuality: true });
  assert.deepEqual(calls.slice(-4), [['auto', true], ['insets', state.insets], ['view', 'rts'], ['pan', 3950, 60]]);
  assert.ok(!calls.some(([key]) => key === 'focus'));
});

test('recovery restores user framing last: RTS zoom factor and Close orbit after insets, view and pan/follow', () => {
  const base: RecoveryState = {
    mode: 'rts', selectedId: 1, followId: null, x: 15, z: 20,
    layers: { canopy: true, fruit: true, labels: true, weather: true, social: true, territory: false, perception: false },
    smooth: false, quality: 'high', frameCap: true, autoQuality: true,
    insets: { left: 0, right: 0, top: 0, bottom: 0 }, rtsZoom: 1.7,
    orbit: { distance: 6.5, elevation: 0.42, azimuth: -2.1 },
  };
  const calls: unknown[][] = [];
  const controls: Parameters<typeof restoreControls>[0] = {
    setLayer: () => {}, setSmoothMode: () => {}, setQuality: () => {}, setFrameCap: () => {},
    setInsets: insets => calls.push(['insets', insets]),
    setView: mode => calls.push(['view', mode]),
    focusChimp: id => calls.push(['focus', id]),
    panTo: (x, z) => calls.push(['pan', x, z]),
  };
  const rig: NonNullable<Parameters<typeof restoreControls>[3]> = {
    setZoomNow: zoom => calls.push(['zoom', zoom]),
    setOrbit: (d, elevation, azimuth, snap) => calls.push(['orbit', d, elevation, azimuth, snap]),
  };
  const debug = { autoQuality: false };
  // RTS keeps the zoom factor, never the Close orbit.
  restoreControls(controls, debug, base, rig);
  assert.deepEqual(calls, [['insets', base.insets], ['view', 'rts'], ['pan', 15, 20], ['zoom', 1.7]]);
  // Close follow re-applies the orbit with snap after the follow, never the RTS zoom.
  calls.length = 0;
  restoreControls(controls, debug, { ...base, mode: 'close', followId: 2 }, rig);
  assert.deepEqual(calls, [['insets', base.insets], ['view', 'close'], ['focus', 2], ['orbit', 6.5, 0.42, -2.1, true]]);
  // Missing, non-finite or non-positive framing leaves the defaults alone.
  for (const bad of [{ rtsZoom: undefined }, { rtsZoom: 0 }, { rtsZoom: -1 }, { rtsZoom: NaN }, { rtsZoom: Infinity }]) {
    calls.length = 0;
    restoreControls(controls, debug, { ...base, ...bad }, rig);
    assert.ok(!calls.some(([key]) => key === 'zoom'), JSON.stringify(bad));
  }
  for (const orbit of [undefined, { distance: 0, elevation: 0, azimuth: 0 }, { distance: NaN, elevation: 0, azimuth: 0 },
    { distance: 4, elevation: NaN, azimuth: 0 }, { distance: 4, elevation: 0, azimuth: Infinity }]) {
    calls.length = 0;
    restoreControls(controls, debug, { ...base, mode: 'close', followId: 2, orbit }, rig);
    assert.ok(!calls.some(([key]) => key === 'orbit'), JSON.stringify(orbit));
  }
  // Cinematic owns its own shot; the rig argument stays optional.
  calls.length = 0;
  restoreControls(controls, debug, { ...base, mode: 'cinematic' }, rig);
  assert.deepEqual(calls, [['insets', base.insets], ['view', 'cinematic']]);
  assert.doesNotThrow(() => restoreControls(controls, debug, base));
});

test('field recentring requires both a threshold crossing and a new clamped origin', () => {
  const next: [number, number] = [0, 0];
  assert.equal(nextWindowOrigin([0, 0], 40, 0, 4000, next), false);
  assert.equal(nextWindowOrigin([0, 0], 3950, 0, 4000, next), true);
  assert.deepEqual(next, [3850, 0]);
  assert.equal(nextWindowOrigin([3850, 0], 3950, 0, 4000, next), false);
  assert.equal(nextWindowOrigin([3850, 0], 3950, 3950, 4000, next), true);
  assert.deepEqual(next, [3850, 3850]);
  assert.equal(nextWindowOrigin([3850, 3850], 3950, 3950, 4000, next), false);
  assert.equal(nextWindowOrigin([3850, 3850], 3201, 1599, 4000, next), true);
  assert.deepEqual(next, [3200, 1600]);
});

// MGOGO_WEBGPU_URL=http://127.0.0.1:5277 against a served build or a model-free dev server (five page loads: allow
// for an unbundled server's slower ones).
const preview = process.env.MGOGO_WEBGPU_URL;
async function launchChrome(t: TestContext) {
  const helper = '../scripts/lib/playwright.mjs';
  const { chromium } = await import(helper);
  const browser = await chromium.launch({ headless: true,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
  t.after(() => browser.close());
  t.diagnostic(browser.version());
  return browser;
}
const PAGE = '/?backend=webgpu&perf=1&persist=0&seed=48&provider=server&profile=';
const HANDLE = 'document.querySelector("#viewport canvas")?.__env';
const DRAWN = 'window.__MGOGO__?.snapshot().renderer?.drawCalls > 0';

// A1: 4 B a pixel of history against half-float history through the same resolve, present and display mapping, at
// the full-quality tier's 1.5× and Smooth's 2×, panning and still. RG11B10 stays a diagnostic and is not gated.
if (preview) test('Chrome history fixture: RGB9E5 shows the display codes of half-float history at 1.5× and 2×', { timeout: 300000 }, async t => {
  const browser = await launchChrome(t);
  const errors: string[] = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.goto(preview + PAGE + 'compressed');
  await page.waitForFunction(HANDLE + '?.device && ' + DRAWN);
  const rows: FixtureRow[] = await page.evaluate(() => (document.querySelector('#viewport canvas') as HTMLCanvasElement & {
    __env: { historyFixture(kinds: string[]): Promise<FixtureRow[]> };
  }).__env.historyFixture(['rgb9e5']));
  assert.deepEqual(rows.map(row => `${row.kind} ${row.scale} ${row.motion}`), ['rgb9e5 1.5 pan', 'rgb9e5 1.5 still', 'rgb9e5 2 pan', 'rgb9e5 2 still']);
  for (const row of rows) {
    const label = `${row.kind} ${row.scale}× ${row.motion}`;
    t.diagnostic(JSON.stringify(row));
    assert.ok(row.p99 <= HISTORY_FIXTURE.p99, `${label}: 99th percentile error of ${row.p99} display codes`);
    assert.equal(row.plateaus, 0, `${label}: ${row.plateaus} added plateaus, the longest ${row.longestPlateau} px over`);
    assert.ok(row.longestExcess <= HISTORY_FIXTURE.plateau, `${label}: a run ${row.longestExcess} px longer than the reference's`);
    assert.equal(row.pass, true, label);
  }
  assert.deepEqual(errors, []);
});

if (preview) test('Chrome WebGPU recovery and field window history', { timeout: 420000 }, async t => {
  const browser = await launchChrome(t);
  const errors: string[] = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', (error: Error) => errors.push(error.message));
  const url = preview + PAGE, drawn = DRAWN, handle = HANDLE;
  const ready = async () => page.waitForFunction(handle + '?.device && ' + drawn);
  type Viewport = HTMLCanvasElement & { __env: {
    device: GPUDevice; scene: T.Scene; debug: { autoQuality: boolean; frameCap: boolean };
    rig: import('../src/render/env/camera').CameraRig;
    // WebGPU: the frame record of the scheduler, the post chain and the field swap.
    frame: { serial: number; epoch: number; cut: boolean; resetHistory: boolean; win: { origin: number[] } };
    post?: { smoothActive?: boolean; activeSampleCount?: number; bank: number; kind?: string; render(...args: unknown[]): void };
    swap: { maxSliceMs: number; vacates: number; longestStepMs: { build: number; reserve: number; mount: number } } | null;
    ledger: { capBytes: number; used(): number; rows(): ReadonlyMap<string, number> };
  } };
  function readState() {
    const canvases = document.querySelectorAll<Viewport>('#viewport canvas');
    const { rig, scene, debug, post } = canvases[0].__env;
    const { selectedId, ui } = (window as Window & { __MGOGO__?: { snapshot(): {
      selectedId: number; ui: { quality: { effective: string } };
    } } }).__MGOGO__!.snapshot();
    const view = rig.camera.view;
    return { canvases: canvases.length, mode: rig.mode, selectedId, followed: rig.followId,
      canopy: scene.getObjectByName('canopy')!.visible, cap: debug.frameCap, auto: debug.autoQuality,
      quality: ui.quality.effective, offset: view?.enabled ? [view.offsetX, view.offsetY] : null,
      smooth: post?.smoothActive, samples: post?.activeSampleCount };
  }
  type Framing = { mode: string; followId: number | null; hf: number; dir: number[]; target: number[]; focus: number[] | null };
  function readFraming(): Framing {
    const { rig } = document.querySelectorAll<Viewport>('#viewport canvas')[0].__env;
    const cam = rig.controls.object;
    const dir = cam.getWorldDirection(cam.position.clone());
    const id = rig.followId;
    const chimp = id === null ? null : (window as Window & { __MGOGO__?: { snapshot(): { chimps: { id: number; position: number[] }[] } } })
      .__MGOGO__!.snapshot().chimps.find(c => c.id === id) ?? null;
    return { mode: rig.mode, followId: id, hf: rig.frameHeight(), dir: [dir.x, dir.y, dir.z],
      target: [rig.target.x, rig.target.y, rig.target.z], focus: chimp ? [chimp.position[0], chimp.position[2]] : null };
  }
  // Settled framing must survive the swap: frame height within 1%, view direction within 0.5 deg, focus within 5 cm.
  function sameFraming(label: string, before: Framing, after: Framing) {
    t.diagnostic(JSON.stringify({ label, before, after }));
    assert.equal(after.mode, before.mode, label);
    assert.equal(after.followId, before.followId, label);
    assert.ok(Math.abs(after.hf / before.hf - 1) < 0.01, `${label}: frame height ${before.hf} -> ${after.hf}`);
    const dot = before.dir.reduce((sum, v, i) => sum + v * after.dir[i], 0);
    assert.ok(Math.acos(Math.min(1, dot)) * 180 / Math.PI < 0.5, `${label}: view direction moved ${Math.acos(Math.min(1, dot)) * 180 / Math.PI} deg`);
    assert.ok(Math.hypot(after.target[0] - before.target[0], after.target[2] - before.target[2]) < 0.05,
      `${label}: target ${before.target} -> ${after.target}`);
  }
  const fail = (reject: boolean) => page.evaluate((r: boolean) => {
    if (r) window.dispatchEvent(new Event('reject-device'));
    else document.querySelector<Viewport>('#viewport canvas')!.__env.device.destroy();
  }, reject);
  const settled = 'window.__MGOGO__?.snapshot().renderer?.drawCalls > 0 && ' + handle + '?.renderer?.isWebGLRenderer';
  for (const rejected of [false, true]) {
    if (rejected) await page.addInitScript(() => {
      if (!location.search.includes('reject=1')) return;
      // The negotiation retries once on a fresh adapter, so every request after the signal is refused as well.
      let refused = false;
      GPUAdapter.prototype.requestDevice = () => refused ? Promise.reject(new Error('C1 test rejection')) : new Promise<GPUDevice>((_, reject) => {
        window.addEventListener('reject-device', () => { refused = true; reject(new Error('C1 test rejection')); }, { once: true });
      });
    });
    await page.goto(url + 'compressed' + (rejected ? '&reject=1' : ''));
    if (!rejected) await ready();
    await page.waitForSelector('.loading.done', { state: 'attached' });
    for (const key of ['c', ']', 'f']) await page.keyboard.press(key);
    await page.evaluate(() => {
      const canopy = document.querySelector<HTMLButtonElement>('[data-layer=canopy]')!;
      if (canopy.getAttribute('aria-pressed') === 'true') canopy.click();
      const quality = document.querySelector<HTMLSelectElement>('#graphics-preset')!;
      quality.value = 'smooth';
      quality.dispatchEvent(new Event('change'));
    });
    // User framing: orbit around the followed animal (right drag) and wheel in, then pause the clock so the
    // focus stays still across the swap.
    await page.mouse.move(720, 450);
    await page.mouse.down({ button: 'right' });
    for (let i = 1; i <= 10; i++) await page.mouse.move(720 + 14 * i, 450 - 3 * i);
    await page.mouse.up({ button: 'right' });
    await page.mouse.wheel(0, -300);
    await page.keyboard.press(' ');
    await page.waitForTimeout(2000);
    const before = await page.evaluate(readState);
    const framed = await page.evaluate(readFraming);
    t.diagnostic(JSON.stringify({ rejected, before }));
    assert.equal(before.followed, 2);
    assert.equal(before.selectedId, 2);
    assert.equal(before.canopy, false);
    assert.equal(before.mode, 'close');
    assert.deepEqual(before.offset, [42, 138.5]);
    assert.equal(before.quality, 'medium');
    assert.equal(before.cap, false);
    assert.equal(before.auto, false);
    await fail(rejected);
    await page.waitForFunction(settled);
    await page.waitForTimeout(2000);
    const after = await page.evaluate(readState);
    t.diagnostic(JSON.stringify({ rejected, after }));
    assert.deepEqual(after, { ...before, canvases: 1, smooth: true, samples: 0 });
    const reframed = await page.evaluate(readFraming);
    sameFraming(`close ${rejected ? 'rejected' : 'destroyed'}`, framed, reframed);
    assert.ok(framed.focus && Math.hypot(framed.target[0] - framed.focus[0], framed.target[2] - framed.focus[1]) < 0.5);
  }

  // Astra's S3.1 repro: free strategy view, panned and wheel-zoomed, before deferred rejection and device loss.
  for (const rejected of [false, true]) {
    await page.goto(url + 'compressed' + (rejected ? '&reject=1' : ''));
    if (!rejected) await ready();
    await page.waitForSelector('.loading.done', { state: 'attached' });
    await page.keyboard.press('r');
    await page.evaluate(() => document.querySelector<Viewport>('#viewport canvas')!.__env.rig.panTo(15, 20));
    await page.mouse.move(710, 355);
    await page.mouse.wheel(0, -440);
    await page.waitForTimeout(1800);
    const framed = await page.evaluate(readFraming);
    const canvases = await page.evaluate(() => document.querySelectorAll('#viewport canvas').length);
    assert.equal(framed.mode, 'rts');
    assert.equal(framed.followId, null);
    assert.equal(canvases, 1);
    await fail(rejected);
    await page.waitForFunction(settled);
    await page.waitForTimeout(1800);
    const reframed = await page.evaluate(readFraming);
    sameFraming(`rts ${rejected ? 'rejected' : 'destroyed'}`, framed, reframed);
    assert.equal(await page.evaluate(() => document.querySelectorAll('#viewport canvas').length), 1);
  }

  await page.goto(url + 'field');
  await ready();
  await page.waitForSelector('.loading.done', { state: 'attached' });
  // The preset chosen on the earlier pages is remembered across loads: name the tier each part runs in.
  const tier = async (preset: 'high' | 'smooth') => {
    await page.evaluate((value: string) => {
      const quality = document.querySelector<HTMLSelectElement>('#graphics-preset')!;
      quality.value = value;
      quality.dispatchEvent(new Event('change'));
    }, preset);
    const [cap, scene] = preset === 'high' ? [220_200_960, 1920 * 1200 * 20] : [146_800_640, 1440 * 900 * 20];
    await page.waitForFunction(`${handle}?.ledger?.capBytes === ${cap} && ${handle}.ledger.rows().get("scene") === ${scene} && ${handle}.ledger.used() <= ${cap}`);
  };
  await page.keyboard.press('r');
  await page.waitForFunction(handle + '?.rig?.mode === "rts" && !' + handle + '.rig.blending');
  // A far pan asks for a new window. It is built a slice a frame and committed on one frame: that frame is a cut with
  // a history reset, and the frames after it carry on in the new window. The raster history formats swap two banks a
  // frame; RGB9E5 is written through one buffer into one texture.
  type FrameSample = { origin: number[]; epoch: number; cut: boolean; reset: boolean; bank: number };
  type Move = { waited: number; samples: FrameSample[]; maxSliceMs: number; longest: number[]; kind: string; longTasks: number[];
    vacated: number; peak: number; cap: number; gapMs: number };
  const pan = (targets: number[][]): Promise<Move[]> => page.evaluate(async (list: number[][]) => {
    const { rig, post, frame, swap, ledger } = document.querySelector<Viewport>('#viewport canvas')!.__env;
    const render = post!.render;
    const results: Move[] = [];
    // GP-9: no task of the main thread runs past 25 ms while a window is built and committed.
    const long: number[] = [];
    const observer = new PerformanceObserver(entries => { for (const entry of entries.getEntries()) long.push(Math.round(entry.duration)); });
    observer.observe({ type: 'longtask' });
    for (const [x, z] of list) {
      const from = frame.epoch, vacates = swap!.vacates;
      let peak = ledger.used(), gapMs = 0;
      const sample = setInterval(() => { peak = Math.max(peak, ledger.used()); }, 4);
      const move = await new Promise<{ waited: number; samples: FrameSample[] }>(resolve => {
        const samples: FrameSample[] = [];
        let waited = 0, last = performance.now();
        post!.render = (...args: unknown[]) => {
          render(...args);
          const now = performance.now();
          gapMs = Math.max(gapMs, now - last);
          last = now;
          peak = Math.max(peak, ledger.used());
          if (frame.epoch === from) { waited++; return; }
          samples.push({ origin: [...frame.win.origin], epoch: frame.epoch, cut: frame.cut, reset: frame.resetHistory, bank: post!.bank });
          if (samples.length === 8) {
            post!.render = render;
            resolve({ waited, samples });
          }
        };
        rig.panTo(x, z);
      });
      clearInterval(sample);
      for (const entry of observer.takeRecords()) long.push(Math.round(entry.duration));
      const { build, reserve, mount } = swap!.longestStepMs;
      results.push({ ...move, maxSliceMs: swap!.maxSliceMs, longest: [build, reserve, mount], kind: post!.kind ?? '', longTasks: long.splice(0),
        vacated: swap!.vacates - vacates, peak, cap: ledger.capBytes, gapMs: Math.round(gapMs) });
    }
    observer.disconnect();
    return results;
  }, targets);
  function committed(label: string, moves: Move[], destinations: number[][]) {
    for (const [i, move] of moves.entries()) {
      const frames = move.samples;
      t.diagnostic(JSON.stringify({ label, origin: frames[0].origin, waited: move.waited, maxSliceMs: move.maxSliceMs, longestBuildReserveMount: move.longest,
        longTasks: move.longTasks, cuts: frames.filter(f => f.cut).length, kind: move.kind, banks: frames.map(f => f.bank), vacated: move.vacated,
        peak: move.peak, cap: move.cap, longestFrameGapMs: move.gapMs }));
      for (const [j, frame] of frames.entries()) {
        assert.deepEqual(frame.origin, destinations[i]);
        assert.equal(frame.epoch, frames[0].epoch);
        assert.equal(frame.cut, j === 0);
        assert.equal(frame.reset, j === 0);
        assert.equal(frame.bank, move.kind === 'rgb9e5' ? 0 : (frames[0].bank + j) % 2);
      }
      assert.ok(move.longTasks.every(ms => ms <= 25), `main-thread tasks over 25 ms during the swap: ${move.longTasks}`);
      assert.ok(move.peak <= move.cap, `${label}: ${move.peak} B counted against a cap of ${move.cap} B`);
    }
  }
  // High: the new window is prepared beside the one on screen.
  await tier('high');
  const high = await pan([[3950, 0], [3950, 3950], [3200, 1600]]);
  committed('high', high, [[3850, 0], [3850, 3850], [3200, 1600]]);
  assert.deepEqual(high.map(move => move.vacated), [0, 0, 0]);
  // Smooth: two windows do not fit in 140 MiB. The one on screen leaves first, the last picture stays up meanwhile,
  // and the swap still commits.
  await tier('smooth');
  const smooth = await pan([[1600, 3200]]);
  committed('smooth', smooth, [[1600, 3200]]);
  assert.deepEqual(smooth.map(move => move.vacated), [1]);
  await page.evaluate(() => document.querySelector<Viewport>('#viewport canvas')!.__env.device.destroy());
  await page.waitForFunction(handle + '?.renderer?.isWebGLRenderer && ' + drawn);
  const free = await page.evaluate(() => {
    const { rig } = document.querySelector<Viewport>('#viewport canvas')!.__env;
    return { mode: rig.mode, followId: rig.followId, x: rig.target.x, z: rig.target.z };
  });
  t.diagnostic(JSON.stringify(free));
  assert.deepEqual(free, { mode: 'rts', followId: null, x: 1600, z: 3200 });
  assert.deepEqual(errors, []);
});
