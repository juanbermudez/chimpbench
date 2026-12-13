import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { createWebGPUSceneAdapter, probeWebGPUSupport, wantsWebGPU } from '../src/render/webgpu';
import { nextWindowOrigin, restoreControls, type RecoveryState } from '../src/render/webgpu/scene-state';
import { createTemporalPass, halton, jitter, resetHistory, targetBytes, varianceClip } from '../src/render/webgpu/traa';
import { createMaterials, sourceTexture } from '../src/render/webgpu/tsl-materials';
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
  for (const patch of [{mode:'rts'},{window:{}},{width:900},{height:450},{nativeWidth:1440},{nativeHeight:900}]) {
    assert.ok(resetHistory(key,{ ...key, ...patch },false));
  }
  assert.deepEqual(targetBytes(1440,900,2880,1800), { history:82944000, color:20736000, motionDepth:20736000, depth:10368000 });
});

test('TRAA alternates native FP16 histories, jitters a private camera and restarts phase on cuts', () => {
  const pass = createTemporalPass(), scene = new T.Scene();
  const phases: number[][] = [], targets: (T.RenderTarget | null)[] = [];
  const renderer = {
    setRenderTarget(t: T.RenderTarget | null) { targets.push(t); },
    setMRT() {},
    render(object: T.Object3D, camera: T.Camera) {
      if (object === scene) phases.push(camera.projectionMatrix.toArray());
    },
  } as unknown as T.WebGPURenderer;
  for (const camera of [new T.PerspectiveCamera(), new T.OrthographicCamera()]) {
    const original = camera.projectionMatrix.clone();
    phases.length = targets.length = 0;
    for (const cut of [true, false, true]) pass.render(renderer, scene, camera, key, cut);
    assert.notDeepEqual(phases[0],phases[1]);
    assert.deepEqual(phases[0],phases[2]);
    assert.ok(camera.projectionMatrix.equals(original));
    assert.equal(targets[1],pass.pair[0].history);
    assert.equal(targets[4],pass.pair[1].history);
    assert.equal(targets[7],pass.pair[0].history);
    assert.equal(targets[8],null);
    assert.equal(pass.pair[0].history.width,2880);
    assert.equal(pass.pair[0].history.texture.type,T.HalfFloatType);
    assert.equal(pass.pair[0].buffer.textures[1].name,'motionDepth');
    assert.ok(pass.stages[0].reconstruction.fragmentNode?.isNode);
  }
  pass.dispose();
});

test('TSL canopy and four-bone skin use separate motion outputs and the real animal palette', () => {
  const owner = new Owner(), pass = owner.own(createTemporalPass());
  const materials = createMaterials(pass.motion,owner);
  const source = createChimpMaterials(2);
  const bones = sourceTexture(source.material,'uBones');
  assert.equal(bones,source.texture);
  const prior = owner.own(new T.DataTexture());
  const body = materials.body(bones,prior), leaves = owner.own(materials.foliage(new T.Texture(),true));
  assert.notEqual(materials.wind.value,materials.lastWind.value);
  for (const m of [body,leaves]) {
    assert.ok(m.positionNode?.isNode);
    assert.ok(m.mrtNode?.has('motionDepth'));
    assert.ok(m.colorNode?.isNode);
  }
  assert.notEqual(body.mrtNode,leaves.mrtNode);
  assert.ok(leaves.alphaTest > 0 && !leaves.transparent);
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

// MGOGO_WEBGPU_URL=http://127.0.0.1:5277 against the temporary Stage 3 build.
const preview = process.env.MGOGO_WEBGPU_URL;
if (preview) test('Chrome WebGPU recovery and field window history', { timeout: 180000 }, async t => {
  const helper = '../scripts/lib/playwright.mjs';
  const { chromium } = await import(helper);
  const browser = await chromium.launch({ headless: true,
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
  t.after(() => browser.close());
  t.diagnostic(browser.version());
  const errors: string[] = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', (error: Error) => errors.push(error.message));
  const url = preview + '/?backend=webgpu&perf=1&persist=0&seed=48&provider=server&profile=';
  const drawn = 'window.__MGOGO__?.snapshot().renderer?.drawCalls > 0';
  const handle = 'document.querySelector("#viewport canvas")?.__env';
  const ready = async () => page.waitForFunction(handle + '?.device && ' + drawn);
  type Viewport = HTMLCanvasElement & { __env: {
    device: GPUDevice; scene: T.Scene; debug: { autoQuality: boolean; frameCap: boolean };
    rig: import('../src/render/env/camera').CameraRig;
    pass: ReturnType<typeof createTemporalPass>;
    post?: { smoothActive: boolean; activeSampleCount: number };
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
      GPUAdapter.prototype.requestDevice = () => new Promise<GPUDevice>((_, reject) => {
        window.addEventListener('reject-device', () => reject(new Error('W7 test rejection')), { once: true });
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
  await page.keyboard.press('r');
  await page.waitForFunction(handle + '?.rig?.mode === "rts" && !' + handle + '.rig.blending');
  type FrameSample = { origin: number[]; swapped: boolean; cut: boolean; slot: number };
  const moves: FrameSample[][] = await page.evaluate(async () => {
    const { rig, pass } = document.querySelector<Viewport>('#viewport canvas')!.__env;
    const render = pass.render;
    let previous = await new Promise<object>(resolve => {
      pass.render = (...args) => {
        render(...args);
        pass.render = render;
        resolve(args[3].window as object);
      };
    });
    const results = [];
    for (const [x, z] of [[3950, 0], [3950, 3950], [3200, 1600]]) {
      const frames = await new Promise<FrameSample[]>(resolve => {
        const samples: FrameSample[] = [];
        let slot = -1;
        const stage = pass.stages.map(s => s.resolve.render);
        pass.stages.forEach((s, i) => {
          s.resolve.render = renderer => { slot = i; stage[i].call(s.resolve, renderer); };
        });
        pass.render = (...args) => {
          render(...args);
          const win = args[3].window as { origin: number[] };
          samples.push({ origin: win.origin, swapped: previous !== win, cut: args[4], slot });
          previous = win;
          if (samples.length === 8) {
            pass.render = render;
            pass.stages.forEach((s, i) => { s.resolve.render = stage[i]; });
            resolve(samples);
          }
        };
        rig.panTo(x, z);
      });
      results.push(frames);
    }
    return results;
  });
  const destinations = [[3850, 0], [3850, 3850], [3200, 1600]];
  for (const [i, frames] of moves.entries()) {
    t.diagnostic(JSON.stringify({ origin: frames[0].origin, swaps: frames.filter(f => f.swapped).length,
      cuts: frames.filter(f => f.cut).length, slots: frames.map(f => f.slot) }));
    for (const [j, frame] of frames.entries()) {
      assert.deepEqual(frame.origin, destinations[i]);
      assert.equal(frame.swapped, j === 0);
      assert.equal(frame.cut, j === 0);
      assert.equal(frame.slot, j % 2);
    }
  }
  await page.evaluate(() => document.querySelector<Viewport>('#viewport canvas')!.__env.device.destroy());
  await page.waitForFunction(handle + '?.renderer?.isWebGLRenderer && ' + drawn);
  const free = await page.evaluate(() => {
    const { rig } = document.querySelector<Viewport>('#viewport canvas')!.__env;
    return { mode: rig.mode, followId: rig.followId, x: rig.target.x, z: rig.target.z };
  });
  t.diagnostic(JSON.stringify(free));
  assert.deepEqual(free, { mode: 'rts', followId: null, x: 3200, z: 1600 });
  assert.deepEqual(errors, []);
});
