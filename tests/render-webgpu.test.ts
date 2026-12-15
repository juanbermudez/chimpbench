import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import * as T from 'three/webgpu';
import { createWebGPUSceneAdapter, probeWebGPUSupport, wantsWebGPU } from '../src/render/webgpu';
import { nextWindowOrigin, restoreControls, type RecoveryState } from '../src/render/webgpu/scene-state';
import { EXPOSURE_EASE, authoredExposure, createEmptyLoads, createEnvFrame, createStubEnvPasses } from '../src/render/webgpu/env-bridge-stub';
import { JITTER, JITTER_PHASES, halton, jitter, jitterProjection, resetHistory, targetBytes, varianceClip } from '../src/render/webgpu/traa';
import { EXPOSURE_BAND, EXPOSURE_MODE, EXPOSURE_RANGE, HISTORY_FIXTURE, bandGain, type FixtureRow } from '../src/render/webgpu/webgpu-post';
import { shadowTargetTotalBytes } from '../src/render/webgpu/shadows-csm';
import { SKY_PMREM_BYTES, SKY_PMREM_SINGLE_BYTES } from '../src/render/webgpu/webgpu-sky';
import { createChimpMaterials as createChimpLook } from '../src/render/webgpu/tsl-chimp';
import { createMaterials } from '../src/render/webgpu/tsl-materials';
import { createChimpMaterials } from '../src/render/creatures/material';
import { Owner, createEnvState } from '../src/render/env/shared';
import type { EnvWindow } from '../src/render/env/field-env';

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

test('the stand-in sky is exposed as the WebGL2 sky rig exposes it, and eases as that does', () => {
  const zenith = Math.PI / 2, midnight = -Math.PI / 2;
  assert.equal(authoredExposure(zenith, 0, 0, true), 1.45, 'a clear day, a perspective view');
  assert.equal(authoredExposure(zenith, 0, 0, false), 1.25, 'a clear day, the strategy view');
  assert.equal(authoredExposure(midnight, 0, 0, true), 3, 'night, a perspective view');
  assert.equal(authoredExposure(midnight, 0, 0, false), 2.1, 'night, the strategy view');
  assert.ok(Math.abs(authoredExposure(zenith, 1, 1, true) - 1.45 * 1.12) < 1e-12, 'full overcast with rain adds twelve hundredths');
  // Seed 48 at 10:00 and at 19:00 (sun at 47.70253° and at -2.80028°, cloud 0.62, no rain): what the WebGL2 renderer
  // reads back from its sky rig in the close view, to the five places it was read to.
  assert.ok(Math.abs(authoredExposure(T.MathUtils.degToRad(47.70253), 0.62, 0, true) - 1.462) < 1e-5, 'mid-morning under cloud');
  assert.ok(Math.abs(authoredExposure(T.MathUtils.degToRad(-2.80028), 0.62, 0, true) - 3.86975) < 1e-5, 'twilight under cloud');

  const owner = new Owner(), passes = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const env = createEnvState(), frame = createEnvFrame(null as unknown as EnvWindow, env, new T.PerspectiveCamera()), loads = createEmptyLoads();
  Object.assign(env, { sunAltitude: zenith, cloud: 0, rain: 0 });
  frame.dt = 1 / 60;
  passes.begin(frame, loads);
  assert.equal(passes.sky.rig.exposure, 1.45, 'the first frame starts on the exposure of its hour');
  passes.view.perspective = false;
  passes.begin(frame, loads);
  const step = 1 - Math.exp(-EXPOSURE_EASE / 60);
  assert.ok(Math.abs(passes.sky.rig.exposure - (1.45 + (1.25 - 1.45) * step)) < 1e-12, 'another view is eased into');
  for (let i = 0; i < 600; i++) passes.begin(frame, loads);
  assert.ok(Math.abs(passes.sky.rig.exposure - 1.25) < 1e-6, 'and reached within seconds');
  owner.dispose();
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
  // Leave room for the fixture's simultaneous FP16 reference and readbacks.
  // Its own targets are fixed at 1024×256 at both ratios, independent of CSS.
  // The full 2880×1800 production chain is measured separately below.
  const page = await browser.newPage({ viewport: { width: 960, height: 600 }, deviceScaleFactor: 2 });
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

// Uploads (webgpu-field.ts, uploadOnChange): a batch draws the frame the app's loop left again and again, so nothing in
// it changes. three's own cache would send every dynamic instance stream on each of its passes all the same, about
// 16 MB a frame in this view, and the batch would run at the speed of those copies. What the loop had changed just
// before the batch is still owed once, so the rule is that no GPU buffer is sent one version twice. A send is counted
// against the buffer it writes, which for a view is the buffer all the views of its data share, so two views that
// each sent the same change would show. `asked` is how often a dynamic attribute came up for an update in the batch,
// `sent` how many buffers were written, `repeated` how many writes sent a version its buffer had already been sent.
if (preview) test('Chrome uploads: over frames in which nothing changes, no instance stream is sent a second time', { timeout: 300000 }, async t => {
  const browser = await launchChrome(t);
  const errors: string[] = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', (error: Error) => errors.push(error.message));
  await page.addInitScript('globalThis.__name ??= value => value');
  await page.goto(preview + PAGE + 'compressed');
  await page.waitForFunction(HANDLE + '?.device && ' + DRAWN);
  const got = await page.evaluate(async () => {
    type Stream = { usage?: number; version?: number };
    type Source = Stream & { isInterleavedBufferAttribute?: boolean; data?: Stream };
    const env = (document.querySelector('#viewport canvas') as HTMLCanvasElement & { __env: {
      renderer: { _attributes: { update(a: Source, type: number): void }; backend: { updateAttribute(a: Source): void } };
      batchMean(n: number): Promise<{ frames: number; valid: boolean } | null>;
    } }).__env;
    const cache = env.renderer._attributes, backend = env.renderer.backend, update = cache.update, send = backend.updateAttribute;
    const bufferOf = (a: Source): Stream => a.data ?? a;
    const dynamic = (a: Source) => bufferOf(a).usage === 35048; // THREE.DynamicDrawUsage
    let asked = 0, repeated = 0;
    const sent = new Map<Stream, number | undefined>();
    cache.update = function (a, type) { if (dynamic(a)) asked++; update.call(this, a, type); };
    backend.updateAttribute = function (a) {
      if (dynamic(a)) {
        const buffer = bufferOf(a);
        if (sent.has(buffer) && sent.get(buffer) === buffer.version) repeated++;
        sent.set(buffer, buffer.version);
      }
      send.call(this, a);
    };
    try {
      // A batch is refused while the first window is still arriving.
      for (let i = 0; i < 300; i++) {
        asked = repeated = 0; sent.clear();
        const batch = await env.batchMean(8);
        if (batch) return { frames: batch.frames, valid: batch.valid, asked, sent: sent.size, repeated };
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      return null;
    } finally { cache.update = update; backend.updateAttribute = send; }
  });
  t.diagnostic(JSON.stringify(got));
  // Eight frames of two passes each: three alone sends every one of them each time it is asked.
  assert.equal(got !== null && got.frames === 8 && got.valid && got.asked >= 16, true, 'the batch drew dynamic streams');
  assert.equal(got!.repeated, 0, `${got!.repeated} writes repeated a version, over ${got!.sent} buffers written`);
  assert.deepEqual(errors, []);
});

// Exposure: the picture is developed at the environment's exposure, once, and the metered gain works to the WebGL2
// renderer's comfort band, so in daylight it is 1. Seed 48 at 10:00 with the clock paused (a walking animal changes
// what the meter reads), close on the selected animal from 1.6 m (the probe's hero-orbit framing), then the strategy
// view; the full-quality tier and Smooth.
if (preview) test('Chrome exposure: daylight is developed at the sky exposure with a gain of 1, the gain follows the band, and a fixed exposure is exactly that', { timeout: 300000 }, async t => {
  const browser = await launchChrome(t);
  const errors: string[] = [];
  type Exposed = HTMLCanvasElement & { __env: {
    device?: GPUDevice; frames(): number; env: { sunAltitude: number; cloud: number; rain: number; night: number };
    rig: { camera: { isPerspectiveCamera?: boolean }; setOrbit(distance: number, pitch: number, azimuth: number, now: boolean): void };
    passes: { sky: { rig: { exposure: number } } };
    post: { readMeter(): Promise<Float32Array>; params: { exposureBase: number; bandLo: number; bandHi: number; exposureMode: number; grain: number; tonemap: string; phase: number } };
  } };
  type Reading = { gain: number; goal: number; ev: number; lum: number; base: number; band: [number, number]; mode: number; grain: number; tonemap: string;
    rig: number; perspective: boolean; sun: number; cloud: number; rain: number; night: number; phases: number[] };
  const open = async (query: string) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
    page.on('pageerror', (error: Error) => errors.push(error.message));
    // tsx keeps the names of functions defined inside an evaluated one with a helper the page does not have.
    await page.addInitScript('globalThis.__name ??= value => value');
    await page.goto(preview + PAGE + 'compressed' + query);
    await page.waitForFunction(HANDLE + '?.device && ' + DRAWN);
    await page.waitForSelector('.loading.done', { state: 'attached' });
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.(); });
    const playing = () => page.evaluate(() => (window as unknown as { __MGOGO__: { snapshot(): { clock: { playing: boolean } } } }).__MGOGO__.snapshot().clock.playing);
    for (let i = 0; i < 20 && await playing(); i++) { await page.keyboard.press('Space'); await page.waitForTimeout(80); }
    assert.equal(await playing(), false, 'the clock is paused');
    await page.evaluate(() => {
      const perf = (window as unknown as { __MGOGO_PERF__: { skipHours(hours: number): number }; __MGOGO__: { snapshot(): { hour: number } } });
      perf.__MGOGO_PERF__.skipHours(((10 - perf.__MGOGO__.snapshot().hour) % 24 + 24) % 24);
    });
    return page;
  };
  type Page = Awaited<ReturnType<typeof open>>;
  const frames = (page: Page, more: number) => page.evaluate(() => document.querySelector<Exposed>('#viewport canvas')!.__env.frames())
    .then((from: number) => page.waitForFunction(`${HANDLE}.frames() >= ${from + more}`));
  // The phase is sampled on a few frames in a row: it steps through the sequence unless the jitter is held.
  const read = (page: Page): Promise<Reading> => page.evaluate(async () => {
    const env = document.querySelector<Exposed>('#viewport canvas')!.__env, p = env.post.params, phases: number[] = [];
    for (let i = 0; i < 6; i++) { phases.push(p.phase); await new Promise(requestAnimationFrame); }
    const m = await env.post.readMeter();
    return { gain: m[0], goal: m[1], ev: m[3], lum: 2 ** m[3], base: p.exposureBase, band: [p.bandLo, p.bandHi], mode: p.exposureMode, grain: p.grain, tonemap: p.tonemap,
      rig: env.passes.sky.rig.exposure, perspective: env.rig.camera.isPerspectiveCamera === true, sun: env.env.sunAltitude, cloud: env.env.cloud, rain: env.env.rain,
      night: env.env.night, phases };
  });
  // The scene sets the band every frame; a test holds it elsewhere to put the frame outside it.
  const hold = (page: Page, band: [number, number] | null) => page.evaluate((band: [number, number] | null) => {
    const p = document.querySelector<Exposed>('#viewport canvas')!.__env.post.params;
    for (const [i, name] of (['bandLo', 'bandHi'] as const).entries()) {
      if (band) Object.defineProperty(p, name, { configurable: true, enumerable: true, get: () => band[i], set() {} });
      else Object.defineProperty(p, name, { configurable: true, enumerable: true, writable: true, value: 0 });
    }
  }, band);
  const close = async (page: Page) => {
    await page.keyboard.press('c');
    for (let i = 0; i < 2; i++) {
      await page.evaluate(() => document.querySelector<Exposed>('#viewport canvas')!.__env.rig.setOrbit(1.6, 0.15, 0.8, true));
      await page.waitForTimeout(2500);
    }
  };
  const daylight = (label: string, r: Reading) => {
    t.diagnostic(JSON.stringify({ label, gain: r.gain, goal: r.goal, luminance: r.lum, base: r.base, band: r.band, grain: r.grain, phases: r.phases }));
    assert.equal(r.night, 0, `${label}: 10:00 is day`);
    assert.deepEqual(r.band.map(Math.fround), [...EXPOSURE_BAND.day].map(Math.fround), `${label}: the day band`);
    assert.ok(r.lum > r.band[0] && r.lum < r.band[1], `${label}: a log-average of ${r.lum} is inside the band`);
    // One exposure, the environment's: what the WebGL2 sky rig is at for this sun, cloud and view.
    assert.equal(r.base, r.rig, `${label}: developed at the sky exposure, nothing else`);
    assert.ok(Math.abs(r.rig - authoredExposure(r.sun, r.cloud, r.rain, r.perspective)) < 2e-3, `${label}: a sky exposure of ${r.rig}`);
  };

  // 1. Metered: daylight is left as the environment exposed it, close and from above, at both tiers.
  const page = await open('');
  await close(page);
  await frames(page, 240);
  const high = await read(page);
  daylight('High close', high);
  assert.equal(high.mode, EXPOSURE_MODE.adapt);
  assert.equal(high.goal, 1, 'High close: the meter asks for no gain');
  assert.ok(Math.abs(high.gain - 1) < 1e-4, `High close: a gain of ${high.gain}`);
  assert.ok(high.grain > 0 && new Set(high.phases).size > 3, 'grain and jitter are on unless asked off');

  // 2. The device follows the band: a frame outside it is brought back to its edge, within the limits, and eased.
  const rule = async (label: string, band: [number, number], settleMs: number) => {
    await hold(page, band);
    await frames(page, 8);
    await page.waitForTimeout(settleMs);
    const r = await read(page), want = bandGain(r.lum, band[0], band[1]);
    t.diagnostic(JSON.stringify({ label, band, luminance: r.lum, goal: r.goal, want, gain: r.gain }));
    assert.ok(Math.abs(r.goal - want) < 1e-4 * want, `${label}: the device asks for ${r.goal}, the rule for ${want}`);
    if (settleMs) assert.ok(Math.abs(r.gain - r.goal) < 0.02, `${label}: the gain eased to ${r.gain} of ${r.goal}`);
    return r;
  };
  // The gain comes up in about half a second and goes down in a second and a bit.
  const lum = high.lum;
  const lifted = await rule('a frame under the band', [lum * 1.5, 0.55], 4000);
  assert.ok(lifted.goal > 1.4 && lifted.goal < 1.6, 'lifted to the floor');
  assert.equal((await rule('a frame far under the band', [lum * 8, 0.9], 0)).goal, Math.fround(EXPOSURE_RANGE[1]), 'a stop and a half at most');
  const lowered = await rule('a frame over the band', [lum / 16, lum * 0.75], 9000);
  assert.ok(lowered.goal > 0.7 && lowered.goal < 0.8, 'lowered to the ceiling');
  assert.equal((await rule('a frame far over the band', [lum / 64, lum / 8], 0)).goal, EXPOSURE_RANGE[0], 'one stop at most');
  await hold(page, null);
  await page.waitForTimeout(4000);

  await page.evaluate(() => { const q = document.querySelector<HTMLSelectElement>('#graphics-preset')!; q.value = 'smooth'; q.dispatchEvent(new Event('change')); });
  await frames(page, 120);
  await page.waitForTimeout(3000);
  const smooth = await read(page);
  daylight('Smooth close', smooth);
  assert.ok(smooth.goal === 1 && Math.abs(smooth.gain - 1) < 1e-3, `Smooth close: a gain of ${smooth.gain}`);

  await page.keyboard.press('r');
  await page.waitForTimeout(6500);
  const above = await read(page);
  daylight('Smooth from above', above);
  assert.equal(above.perspective, false);
  assert.ok(above.rig < smooth.rig - 0.15, 'the strategy view is exposed lower than a close one');
  assert.ok(above.goal === 1 && Math.abs(above.gain - 1) < 1e-3, `from above: a gain of ${above.gain}`);
  await page.close();

  // 3. An image gate's page: one exposure and no gain at all, whatever the meter reads, no grain, the jitter held.
  const gate = await open('&exposure=fixed&tonemap=neutral&grain=0&jitter=0');
  await close(gate);
  await frames(gate, 120);
  const fixed = await read(gate);
  daylight('fixed', fixed);
  assert.deepEqual([fixed.mode, fixed.gain, fixed.goal], [EXPOSURE_MODE.fixed, 1, 1], 'fixed: a gain of exactly 1');
  assert.deepEqual([fixed.tonemap, fixed.grain], ['neutral', 0]);
  assert.deepEqual(fixed.phases, [0, 0, 0, 0, 0, 0], 'the jitter stays on its first phase');
  await hold(gate, [fixed.lum * 2, 0.9]);
  await frames(gate, 90);
  const still = await read(gate);
  assert.deepEqual([still.gain, still.goal], [1, 1], 'fixed: no gain for a frame outside the band either');
  assert.ok(Math.abs(still.lum - fixed.lum) < 0.25 * fixed.lum, 'the frame is still metered');
  assert.deepEqual(errors, []);
});

// GP-7: what Chrome's device holds against what the ledger counts. The page gets a tap of the test's own on the
// GPUDevice, GPUTexture and GPUBuffer prototypes, with its own table of texel sizes, before any of the app's code
// runs: it adds up the descriptor of everything that is created and takes off what is destroyed or collected.
function tapGpu() {
  const TEXEL: Record<string, number> = {
    r8unorm: 1, r8snorm: 1, r8uint: 1, r8sint: 1, stencil8: 1, rg8unorm: 2, rg8snorm: 2, rg8uint: 2, rg8sint: 2,
    r16uint: 2, r16sint: 2, r16float: 2, r16unorm: 2, r16snorm: 2, depth16unorm: 2,
    rgba8unorm: 4, 'rgba8unorm-srgb': 4, rgba8snorm: 4, rgba8uint: 4, rgba8sint: 4, bgra8unorm: 4, 'bgra8unorm-srgb': 4,
    rg16uint: 4, rg16sint: 4, rg16float: 4, rg16unorm: 4, rg16snorm: 4, r32uint: 4, r32sint: 4, r32float: 4,
    rgb9e5ufloat: 4, rg11b10ufloat: 4, rgb10a2unorm: 4, rgb10a2uint: 4, depth24plus: 4, depth32float: 4,
    rg32uint: 8, rg32sint: 8, rg32float: 8, rgba16uint: 8, rgba16sint: 8, rgba16float: 8, rgba16unorm: 8, rgba16snorm: 8,
    'depth24plus-stencil8': 8, 'depth32float-stencil8': 8, rgba32uint: 16, rgba32sint: 16, rgba32float: 16,
  };
  const BLOCK8 = /^(bc1|bc4|etc2-rgb8unorm|etc2-rgb8a1unorm|eac-r11)/, unknown: string[] = [];
  const block = (format: string): [number, number, number] => {
    if (TEXEL[format]) return [1, 1, TEXEL[format]];
    const astc = /^astc-(\d+)x(\d+)-/.exec(format);
    if (astc) return [Number(astc[1]), Number(astc[2]), 16];
    if (/^(bc|etc2|eac)/.test(format)) return [4, 4, BLOCK8.test(format) ? 8 : 16];
    unknown.push(format);
    return [1, 1, 0];
  };
  const textureBytes = (d: GPUTextureDescriptor) => {
    const size = d.size as GPUExtent3DDict & number[];
    let w = size.width ?? size[0], h = size.height ?? size[1] ?? 1, l = size.depthOrArrayLayers ?? size[2] ?? 1, total = 0;
    const [bw, bh, bytes] = block(d.format);
    for (let i = 0; i < (d.mipLevelCount ?? 1); i++) {
      total += Math.ceil(w / bw) * Math.ceil(h / bh) * bytes * l;
      w = Math.max(1, w >> 1); h = Math.max(1, h >> 1);
      if (d.dimension === '3d') l = Math.max(1, l >> 1);
    }
    return total * (d.sampleCount ?? 1);
  };
  // A resource dropped without destroy() is off the device once it is collected: a weak reference tells, with no wait.
  const live = new Map<number, { bytes: number; label: string; ref: WeakRef<object> }>();
  let next = 1;
  const wrap = <D extends { label?: string }>(method: 'createTexture' | 'createBuffer', bytes: (descriptor: D) => number) => {
    const proto = GPUDevice.prototype as unknown as Record<string, (descriptor: D) => object>, original = proto[method];
    proto[method] = function (this: GPUDevice, descriptor: D) {
      const size = bytes(descriptor), label = descriptor.label ?? '', resource = original.call(this, descriptor), id = next++;
      live.set(id, { bytes: size, label, ref: new WeakRef(resource) });
      (resource as { __tap?: number }).__tap = id;
      return resource;
    };
  };
  wrap<GPUTextureDescriptor>('createTexture', textureBytes);
  wrap<GPUBufferDescriptor>('createBuffer', d => d.size);
  for (const proto of [GPUTexture.prototype, GPUBuffer.prototype] as unknown as { destroy(): void }[]) {
    const destroy = proto.destroy;
    proto.destroy = function (this: { __tap?: number }) { if (this.__tap) live.delete(this.__tap); return destroy.call(this); };
  }
  const bytes = (label?: RegExp) => {
    let total = 0;
    for (const [id, resource] of live) {
      if (!resource.ref.deref()) live.delete(id);
      else if (!label || label.test(resource.label)) total += resource.bytes;
    }
    return total;
  };
  // Include every frame held across a fence. The outgoing frame retains its tier.
  const watch = { least: Infinity, overCap: 0, frames: 0, faults: [] as string[] };
  let installed = false;
  type Handle = {
    ledger: import('../src/render/webgpu/ledger').GpuLedger;
    passes: import('../src/render/webgpu/env-passes').EnvPasses;
  };
  const monitor = ({ ledger, passes }: Handle) => {
    installed = true;
    const record = (message: string) => { if (watch.faults.length < 5) watch.faults.push(message); };
    ledger.onShortfall((name, bytes) => record('refused ' + name + ' ' + bytes));
    const created = ledger.created;
    ledger.created = (name, ...args) => {
      if (name.startsWith('field-window#') && !ledger.rows().has(name)) record('revived ' + name);
      return created(name, ...args);
    };
    const begin = passes.begin.bind(passes);
    let last: T.Matrix4 | undefined, serial = -1;
    passes.begin = (frame, loads) => {
      const { camera, currVP, prevVP, resetHistory } = frame;
      const expected = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse);
      if (serial === frame.serial || !expected.equals(currVP)) record('stale current VP at ' + frame.serial);
      if (last && !(resetHistory ? currVP : last).equals(prevVP)) record('stale previous VP at ' + frame.serial);
      last = expected;
      serial = frame.serial;
      begin(frame, loads);
    };
  };
  const tick = () => {
    const handle = (document.querySelector('#viewport canvas') as { __env?: Handle } | null)?.__env;
    const ledger = handle?.ledger;
    if (handle && ledger) {
      if (!installed) monitor(handle);
      const used = ledger.used();
      watch.least = Math.min(watch.least, used - bytes());
      watch.overCap = Math.max(watch.overCap, used - ledger.capBytes);
      watch.frames++;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  Object.assign(window, { __gpuTap: { bytes, unknown, watch } });
}
/** Bytes the ledger may read above the device once a view has settled: forecasts of buffers that view has not drawn yet. */
const LEDGER_SLACK = 8_000_000;

if (preview) for (const stub of [false, true]) test('Chrome GPU ledger and frame history, changing tier and window, ' + (stub ? 'stub' : 'real'), { timeout: 420000 }, async t => {
  const browser = await launchChrome(t);
  const errors: string[] = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', (error: Error) => errors.push(error.message));
  // tsx keeps the names of the tap's inner functions with a helper the page does not have.
  await page.addInitScript('globalThis.__name ??= value => value');
  await page.addInitScript(tapGpu);
  type Line = { name: string; owner: string; reserved: number; created: number };
  type Ledgered = HTMLCanvasElement & { __env: {
    device?: GPUDevice; frames(): number; rig: { panTo(x: number, z: number): void }; frame: { win: { origin: number[] } };
    swap: { vacates: number; pending: boolean } | null;
    ledger: { capBytes: number; used(): number; pending(): number; live(): number; pooled(): number; table(): Line[]; rows(): ReadonlyMap<string, number> };
  } };
  type Tap = { bytes(label?: RegExp): number; unknown: string[]; watch: { least: number; overCap: number; frames: number; faults: string[] } };
  type Reading = { used: number; pending: number; live: number; counted: number; cap: number; pooled: number; shadow: number; frames: number;
    least: number; overCap: number; watched: number; unknown: string[]; faults: string[]; table: Line[] };
  // A reading starts the watch again, so `least` and `overCap` cover the stretch between two readings.
  const read = (): Promise<Reading> => page.evaluate(() => {
    const { ledger, frames } = document.querySelector<Ledgered>('#viewport canvas')!.__env, tap = (window as unknown as { __gpuTap: Tap }).__gpuTap;
    const { least, overCap, frames: watched } = tap.watch;
    Object.assign(tap.watch, { least: Infinity, overCap: 0, frames: 0 });
    return { used: ledger.used(), pending: ledger.pending(), live: tap.bytes(), counted: ledger.live(), cap: ledger.capBytes, pooled: ledger.pooled(),
      shadow: tap.bytes(/^(Shadow(Map|DepthTexture)|csm-(?:[012]|cache-1|smooth)(?:-color)?)$/), frames: frames(), least, overCap, watched, unknown: tap.unknown, faults: tap.watch.faults, table: ledger.table() };
  });
  const row = (r: Reading, name: string) => r.table.find(line => line.name === name) ?? { name, owner: '', reserved: 0, created: 0 };
  /** Draws `frames` more frames, then waits until the ledger's own count of what is live is the tap's. */
  const settle = async (frames: number) => {
    const from: number = await page.evaluate(() => document.querySelector<Ledgered>('#viewport canvas')!.__env.frames());
    await page.waitForFunction(`${HANDLE}.frames() >= ${from + frames} && ${HANDLE}.ledger.pending() === 0 && ${HANDLE}.ledger.live() === window.__gpuTap.bytes()`);
  };
  const covered = async (label: string, slack = LEDGER_SLACK) => {
    const r = await read();
    t.diagnostic(JSON.stringify({ label, used: r.used, live: r.live, above: r.used - r.live, leastAbove: r.least, cap: r.cap, watched: r.watched, shadow: r.shadow,
      rows: Object.fromEntries(r.table.filter(line => Math.max(line.reserved, line.created) > 1e6).map(line => [line.name, [line.reserved, line.created]])) }));
    assert.deepEqual(r.unknown, [], `${label}: formats the test's table does not know`);
    assert.equal(r.counted, r.live, `${label}: the ledger's tap and the test's count the same live bytes`);
    assert.ok(r.used >= r.live, `${label}: the ledger reads ${r.used} B and the device holds ${r.live} B`);
    assert.ok(r.used - r.live <= slack, `${label}: the ledger reads ${r.used - r.live} B above the device, more than the ${slack} B a settled view may`);
    assert.ok(r.watched > 30 && r.least >= 0, `${label}: on some frame since the last reading the ledger read ${-r.least} B below the device (${r.watched} frames watched)`);
    assert.ok(r.overCap <= 0 && r.used <= r.cap, `${label}: grew to ${r.overCap} B past the cap of ${r.cap} B, and reads ${r.used} B now`);
    assert.deepEqual(r.faults, [], label);
    const dormant = r.table.filter(line => line.name.startsWith('env:territory:') && !line.created);
    assert.equal(r.pooled, stub ? 0 : dormant.reduce((sum,line) => sum + line.reserved, 0), label);
    if (!stub) assert.ok(!r.table.some(line => line.name === 'released' && line.owner === 'env'), 'no departed window waits on GC');
    // Stub: Three's RGBA8 + depth24plus map (8 B/texel). Real: E2 CSM D32 + R8 companion attachment pairs (5 B/texel).
    const shadowRows = r.table.filter(line => line.name === 'env:shadow-map' || line.name.startsWith('env:shadow-map:'));
    const shadow = shadowRows.length
      ? {
          reserved: shadowRows.reduce((sum, line) => sum + line.reserved, 0),
          created: shadowRows.reduce((sum, line) => sum + line.created, 0),
        }
      : row(r, 'env:shadow-map');
    if (stub) {
      const side = Math.sqrt(shadow.reserved / 8);
      assert.ok([1024, 1280, 2048].includes(side), `${label}: a shadow map of ${shadow.reserved} B`);
      assert.deepEqual([shadow.created, r.shadow], [shadow.reserved, shadow.reserved], `${label}: the shadow map's two textures, 8 B a texel`);
    } else {
      assert.ok(
        shadow.reserved === shadowTargetTotalBytes(false) || shadow.reserved === shadowTargetTotalBytes(true),
        `${label}: expected E2 CSM shadow target pool (${shadowTargetTotalBytes(false)} or ${shadowTargetTotalBytes(true)} B), got ${shadow.reserved} B`,
      );
      assert.deepEqual([shadow.created, r.shadow], [shadow.reserved, shadow.reserved], `${label}: E2 CSM D32+R8 attachment pairs`);
    }
    // What nobody claimed is three's own small change, and nothing big hides in it.
    assert.ok(row(r, 'unclaimed').created < 2_500_000, `${label}: ${row(r, 'unclaimed').created} B that no row claims`);
    for (const core of ['scene', 'history', 'previous-z']) assert.equal(row(r, core).created, row(r, core).reserved, `${label}: ${core}`);
    return r;
  };
  const preset = async (value: 'high' | 'smooth') => {
    const from: number = await page.evaluate((v: string) => {
      const quality = document.querySelector<HTMLSelectElement>('#graphics-preset')!;
      quality.value = v;
      quality.dispatchEvent(new Event('change'));
      return document.querySelector<Ledgered>('#viewport canvas')!.__env.frames();
    }, value);
    const [cap, scene] = value === 'high' ? [220_200_960, 1920 * 1200 * 20] : [146_800_640, 1440 * 900 * 20];
    // The picture keeps coming: a tier that cannot be sized would hold the frame for good.
    await page.waitForFunction(`${HANDLE}?.device && ${HANDLE}.ledger.capBytes === ${cap} && ${HANDLE}.ledger.rows().get("scene") === ${scene} && ${HANDLE}.frames() >= ${from + 30}`);
  };

  // 1. The compressed map: one habitat, a close view on the hero.
  const url = preview + (stub ? PAGE.replace('?', '?env=stub&') : PAGE);
  await page.goto(url + 'compressed');
  await page.waitForFunction(HANDLE + '?.device && ' + DRAWN);
  await page.waitForSelector('.loading.done', { state: 'attached' });
  await preset('high');
  await page.keyboard.press('c');
  await settle(200);
  const high = await covered('compressed High, settled');
  const habitat = row(high, stub ? 'habitat' : 'env:win:1');
  const hero = row(high, 'asset:chimp/legacy/hero-v1');
  assert.deepEqual([hero.reserved,hero.created], [1_211_976,1_211_976], 'forecast the widened hero index');
  if (!stub) {
    const pmremRows = high.table.filter(line => line.name === 'env:sky-pmrem' || line.name.startsWith('env:sky-pmrem:'));
    const pmrem = {
      reserved: pmremRows.reduce((sum, line) => sum + line.reserved, 0),
      created: pmremRows.reduce((sum, line) => sum + line.created, 0),
    };
    assert.equal(pmrem.reserved, pmrem.created, 'sky PMREM reserves only allocated targets (zero phantom bytes)');
    assert.ok(pmrem.created === SKY_PMREM_SINGLE_BYTES || pmrem.created === SKY_PMREM_BYTES,
      `sky PMREM created ${pmrem.created} B (expected ${SKY_PMREM_SINGLE_BYTES} or ${SKY_PMREM_BYTES})`);
  }
  assert.ok(habitat.reserved > 30_000_000 && habitat.created > 30_000_000, 'the one habitat of a compressed map has a row, and the device made it');
  assert.ok(high.used - high.live <= 2_000_000, `settled on a close view the ledger is within 2 MB of the device: ${high.used - high.live} B`);
  await preset('smooth');
  await settle(60);
  const smooth = await covered('compressed Smooth, through the change and settled');
  assert.equal(row(smooth, 'bloom').created + row(smooth, 'bloom').reserved, 0, 'Smooth has no bloom chain');
  assert.equal(row(smooth, 'env:shadow-map').reserved, stub ? 1024 * 1024 * 8 : shadowTargetTotalBytes(true));
  assert.ok(smooth.live < high.live - 20_000_000, 'the larger targets of High left the device');
  await preset('high');
  await settle(60);
  await covered('compressed High again');

  // 2. A field map: windows come and go.
  await page.goto(url + 'field');
  await page.waitForFunction(HANDLE + '?.device && ' + DRAWN);
  await page.waitForSelector('.loading.done', { state: 'attached' });
  await page.keyboard.press('r');
  await page.waitForFunction(HANDLE + '?.rig?.mode === "rts" && !' + HANDLE + '.rig.blending');
  await preset('high');
  await settle(150);
  const windows = (r: Reading) => r.table.filter(line => line.name.startsWith('field-window#') && line.reserved > 0);
  const field = await covered('field High, settled');
  assert.equal(windows(field).length, 1, 'the first window of a field map has a row');
  assert.ok(windows(field)[0].created > 20_000_000 && windows(field)[0].created <= windows(field)[0].reserved);
  const pan = async (x: number, z: number, origin: number[]) => {
    await page.evaluate(([px, pz]: number[]) => document.querySelector<Ledgered>('#viewport canvas')!.__env.rig.panTo(px, pz), [x, z]);
    await page.waitForFunction(`${HANDLE}.frame.win.origin[0] === ${origin[0]} && ${HANDLE}.frame.win.origin[1] === ${origin[1]} && !${HANDLE}.swap.pending`);
    await settle(150);
    return page.evaluate(() => document.querySelector<Ledgered>('#viewport canvas')!.__env.swap!.vacates);
  };
  const before = await pan(3950, 0, [3850, 0]);
  const moved = await covered('field High, through a window swap and settled');
  assert.equal(before, stub ? 0 : 1, 'only the stand-in fits a second window beside High');
  assert.equal(windows(moved).length, 1, 'the window that left has no row');
  assert.notEqual(windows(moved)[0].name, windows(field)[0].name);
  await preset('smooth');
  await settle(60);
  await covered('field Smooth, through the change and settled');
  assert.equal(await pan(1600, 3200, [1600, 3200]), before + 1, 'in Smooth the window on screen leaves first');
  const after = await covered('field Smooth, through a window swap and settled');
  // The stand-in charges the persistent kit to its first window. Subsequent
  // releases must add nothing. E1 claims the kit separately from the start.
  if (stub) assert.equal(row(after,'released').created, row(moved,'released').created);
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
    arrival: { frames: number; longestMs: number };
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
  // A far pan asks for a new window. It is built a slice a frame and committed on one frame, then drawn in parts over
  // a few frames that are not shown (the chain is not run for them, so they are not sampled here). The first frame
  // that is shown is a cut with a history reset, and the frames after it carry on in the new window. Every history
  // format swaps two banks a frame.
  type FrameSample = { origin: number[]; epoch: number; cut: boolean; reset: boolean; bank: number };
  type Move = { waited: number; samples: FrameSample[]; maxSliceMs: number; longest: number[]; kind: string; longTasks: number[];
    vacated: number; peak: number; cap: number; gapMs: number; arrival: { frames: number; longestMs: number } };
  const pan = (targets: number[][]): Promise<Move[]> => page.evaluate(async (list: number[][]) => {
    const { rig, post, frame, swap, ledger, arrival } = document.querySelector<Viewport>('#viewport canvas')!.__env;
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
        vacated: swap!.vacates - vacates, peak, cap: ledger.capBytes, gapMs: Math.round(gapMs),
        arrival: { frames: arrival.frames, longestMs: Math.round(arrival.longestMs * 10) / 10 } });
    }
    observer.disconnect();
    return results;
  }, targets);
  function committed(label: string, moves: Move[], destinations: number[][]) {
    for (const [i, move] of moves.entries()) {
      const frames = move.samples;
      t.diagnostic(JSON.stringify({ label, origin: frames[0].origin, waited: move.waited, maxSliceMs: move.maxSliceMs, longestBuildReserveMount: move.longest,
        longTasks: move.longTasks, cuts: frames.filter(f => f.cut).length, kind: move.kind, banks: frames.map(f => f.bank), vacated: move.vacated,
        peak: move.peak, cap: move.cap, longestFrameGapMs: move.gapMs, arrival: move.arrival }));
      for (const [j, frame] of frames.entries()) {
        assert.deepEqual(frame.origin, destinations[i]);
        assert.equal(frame.epoch, frames[0].epoch);
        assert.equal(frame.cut, j === 0);
        assert.equal(frame.reset, j === 0);
        assert.equal(frame.bank, (frames[0].bank + j) % 2);
      }
      assert.ok(move.longTasks.every(ms => ms <= 25), `main-thread tasks over 25 ms during the swap: ${move.longTasks}`);
      // The window's first draws are spread over frames of their own, and none of those holds the main thread long.
      assert.ok(move.arrival.frames >= 2, `${label}: the new window was first drawn over ${move.arrival.frames} frames that were not shown`);
      assert.ok(move.arrival.longestMs <= 25, `${label}: one of them took ${move.arrival.longestMs} ms of the main thread`);
      assert.ok(move.peak <= move.cap, `${label}: ${move.peak} B counted against a cap of ${move.cap} B`);
    }
  }
  // Real High also has to vacate first. The stand-in case is covered by the ledger test.
  await tier('high');
  const high = await pan([[3950, 0], [3950, 3950], [3200, 1600]]);
  committed('high', high, [[3850, 0], [3850, 3850], [3200, 1600]]);
  assert.deepEqual(high.map(move => move.vacated), [1, 1, 1]);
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
