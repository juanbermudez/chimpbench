// Frame-time profiler for MGOGO (headless Chrome on the real GPU, like scripts/shot.mjs).
// Start a model-free server first:
//   MGOGO_NO_MODEL=1 pnpm exec vite --host 127.0.0.1 --port 5186 --strictPort
// Usage:
//   node scripts/perf-probe.mjs [--url http://127.0.0.1:5186] [--scenarios rts-1x-day,close-1d-night,...|matrix|quick]
//        [--seconds 8] [--pop 0] [--dpr 2] [--out artifacts/perf/run.json] [--profile] [--trace] [--startup] [--soak 300]
//        [--gpuq] [--batch] (fence intervals and optional uncapped batchMean hook)
//        [--heroShells] (hero-orbit only: draws the hero's full-body shell layers again, the rule before wave C1)
//        [--shot dir] (after each scenario: dir/<id>.png, the canvas alone with the interface hidden, for image gates)
// Scenario ids are <view>-<speed>-<time>: view rts|close|cinematic, speed 1x|10x|1h|6h|1d|max, time day|night|storm.
// hero-orbit is the one named shot (wave C1, gate GP-3): the close view 1.6 m from the selected animal with the
// sculpted hero drawn, clock paused. Run it with --gpuq --batch; the gate reads batch.medianMs.
// With --query "backend=webgpu" the batch is one GPU timestamp range over its frames (status says whether the device
// has timestamps), and the frame timer's paced frames and pass scopes are reported next to it (gpuTimer).
// Needs ?perf=1 instrumentation (src/perf.ts). Frame intervals come from an injected rAF recorder;
// a frame counts as dropped above 17.5 ms (one missed 60 Hz vsync) and as a double drop above 34 ms.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const { chromium } = await import('./lib/playwright.mjs');

const argv = process.argv.slice(2);
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true) : fallback; };
const base = opt('url', 'http://127.0.0.1:5186');
const seconds = Number(opt('seconds', 8));
const pop = Number(opt('pop', 0));
const dpr = Number(opt('dpr', 2));
const out = opt('out', '');
const motion = opt('motion', false);
const hitches = opt('hitches', false);
const gpuq = opt('gpuq', false), batch = opt('batch', false), heroShells = opt('heroShells', false);
const shot = opt('shot', '');
const doProfile = opt('profile', false), doTrace = opt('trace', false), doStartup = opt('startup', false), soak = Number(opt('soak', 0));
const width = Number(opt('width', 1440)), height = Number(opt('height', 900));
const quality = String(opt('quality', 'high')); // 'auto' keeps the app's auto-downgrade
// --query "profile=field": extra URL parameters (the field profile's scenarios: rts = the whole-map overview,
// strat = the strategy view zoomed on the selected animal's party, close and cinematic as usual). Without a profile in
// --query the probe opens the compressed map (the app's default is the field profile), so runs stay comparable.
const extraQuery = String(opt('query', '') || '');
const appQuery = [gpuq ? 'perf=gpuq&gpuq=1&persist=0' : 'perf=1', pop ? `pop=${pop}` : '', /(^|&)profile=/.test(extraQuery) ? '' : 'profile=compressed', extraQuery].filter(Boolean).join('&');
// Speed keys are positions in src/clock.ts SPEED_PRESETS (key 1 is the first). This list had fallen behind it: since Real
// time became key 1 the "1x" scenarios ran at Real time and the "1d" ones at 6 h/s, and the watching speed (stage W1)
// moved them one further. pickSpeed() now checks what the app reports, so the list cannot fall behind silently again.
const SPEEDS = ['rt', 'watch', '1x', '10x', '1h', '6h', '1d', 'max'];
const MATRIX = [];
for (const view of ['rts', 'close', 'cinematic']) for (const speed of ['1x', '1h', '1d', 'max']) for (const time of ['day', 'night', 'storm']) MATRIX.push(`${view}-${speed}-${time}`);
const QUICK = ['rts-1x-day', 'rts-1d-day', 'rts-max-day', 'close-1x-day', 'close-1d-night', 'cinematic-1x-day', 'rts-1x-storm', 'rts-1x-night'];
let scenarios = String(opt('scenarios', 'quick'));
scenarios = scenarios === 'matrix' ? MATRIX : scenarios === 'quick' ? QUICK : scenarios.split(',');

const q = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))]; };
const mean = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
const r1 = x => Math.round(x * 10) / 10, r2 = x => Math.round(x * 100) / 100;

const INIT = () => {
  const w = window;
  w.__probe = { frames: [], longtasks: [], on: false };
  const loop = t => { if (w.__probe.on) w.__probe.frames.push(t); requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  try { new PerformanceObserver(list => { for (const e of list.getEntries()) w.__probe.longtasks.push({ start: e.startTime, dur: e.duration }); }).observe({ type: 'longtask', buffered: true }); } catch {}
};

async function launch() {
  const browser = await chromium.launch({ headless: true, executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-precise-memory-info', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'] });
  return browser;
}

// Older main.ts only installs the profiler for perf=1 or gpu. Detect that
// once, then use the Vite module directly for fences on those builds.
let legacyGpuq = false;
async function navigate(page, extra = '') {
  const url = `${base}/?${appQuery}${extra}`;
  let t0 = Date.now();
  if (!legacyGpuq) {
    await page.goto(url, { waitUntil: 'load' });
    if (!gpuq) return t0;
    await page.waitForFunction(() => !!window.__MGOGO_PERF__ || !!window.__MGOGO__, null, { timeout: 60000 });
    if (await page.evaluate(() => !!window.__MGOGO_PERF__)) return t0;
    legacyGpuq = true;
  }
  t0 = Date.now();
  await page.goto(url.replace('perf=gpuq', 'perf=1'), { waitUntil: 'load' });
  return t0;
}

async function openApp(browser, extra = '', pauseFirst = false) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr });
  const errors = [];
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
  page.on('console', m => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  await page.addInitScript(INIT);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const t0 = await navigate(page, extra);
  // Ready = frames are being rendered (warm-up compile finished).
  await page.waitForFunction(() => { const p = window.__MGOGO_PERF__; if (!p) return false; const d = p.dump(); const i = d.phases.indexOf('render'); return d.data[i].some(v => v > 0); }, null, { timeout: 60000 });
  // A pinned shot pauses the clock while the start-up screen still holds it at tick 0: ticks that run live take their
  // decisions as they arrive, so the world they leave differs from one page load to the next.
  if (pauseFirst) {
    await page.evaluate(() => { document.activeElement?.blur?.(); });
    for (let i = 0; i < 20 && await page.evaluate(() => window.__MGOGO__.snapshot().clock.playing); i++) await press(page, 'Space');
    const at = await page.evaluate(() => { const s = window.__MGOGO__.snapshot(); return { playing: s.clock.playing, tick: s.tick }; });
    if (at.playing || at.tick !== 0) throw new Error(`perf-probe: the clock could not be paused before the first tick (${JSON.stringify(at)})`);
  }
  // Ensure simulation is not paused behind the browser-model download screen (which freezes ticks and weather).
  const contBtn = page.getByRole('button', { name: /continue with rules/i });
  if (await contBtn.count()) {
    await contBtn.first().click();
    await page.waitForFunction(() => window.__MGOGO__.snapshot().model.phase !== 'loading', null, { timeout: 15000 }).catch(() => {});
  }
  if (quality !== 'auto') await page.evaluate(q => window.__MGOGO_PERF__.quality(q), quality);
  return { page, cdp, errors, loadMs: Date.now() - t0 };
}

async function metrics(cdp) { const { metrics } = await cdp.send('Performance.getMetrics'); return Object.fromEntries(metrics.map(m => [m.name, m.value])); }

async function press(page, key) { await page.keyboard.press(key); await page.waitForTimeout(80); }
/** Selects a speed preset by its key and fails loudly when the app ends up on another one (a scenario named after a speed must run at it). */
async function pickSpeed(page, id) {
  const si = SPEEDS.indexOf(id);
  if (si < 0) return;
  await press(page, String(si + 1));
  const got = await page.evaluate(() => window.__MGOGO__.snapshot().clock.speedId);
  if (got !== id) throw new Error(`perf-probe: key ${si + 1} selected speed "${got}", not "${id}": SPEEDS no longer matches src/clock.ts SPEED_PRESETS`);
}

async function setup(page, id) {
  const [view, speed, time] = id.split('-');
  // Close any prologue/overlay focus traps: click the canvas centre first is avoided (it could select); focus body.
  await page.evaluate(() => { document.activeElement?.blur?.(); });
  // day = mid-morning (animals travelling and foraging), dawn = 07:24 sunlit rays, night = 21:00, storm = 10:00 ramped.
  const want = { day: 10, dawn: 7.4, night: 21, storm: 10 }[time];
  if (want !== undefined) await page.evaluate(want => { const h = window.__MGOGO__.snapshot().hour; return window.__MGOGO_PERF__.skipHours(((want - h) % 24 + 24) % 24); }, want);
  if (time === 'storm') {
    await page.evaluate(() => { window.__MGOGO_PERF__.intervene('storm'); window.__MGOGO_PERF__.skipHours(0.25); });
    await page.waitForTimeout(3500);
  }
  await pickSpeed(page, speed);
  const snap0 = await page.evaluate(() => window.__MGOGO__.snapshot());
  if (view === 'close' && snap0.view !== 'close') await press(page, 'c');
  if (view === 'cinematic' && snap0.view !== 'cinematic') await press(page, 'v');
  if ((view === 'rts' || view === 'strat') && snap0.view !== 'rts') await press(page, 'r');
  // Field profile: a new world opens on the selected animal's party; rts means the whole-map overview (Reset camera).
  if (view === 'rts') await page.evaluate(() => { const e = document.querySelector('canvas').__env; if (e?.field) e.rig.reset(); });
  // Strategy view zoomed in on the selected animal (frame height ~46 m): in the field profile, the detailed window.
  if (view === 'strat') { await page.evaluate(() => { const e = document.querySelector('canvas').__env; const id = window.__MGOGO__.snapshot().selectedId; if (id !== null) e.rig.focusChimp(id); }); await page.waitForTimeout(2500); }
  const snap = await page.evaluate(() => window.__MGOGO__.snapshot());
  const field = await page.evaluate(() => { const e = document.querySelector('canvas').__env; return e?.field ? { hf: Math.round(e.rig.frameHeight()), builds: e.field.stats.builds, lastBuildMs: e.field.stats.lastBuildMs } : null; });
  return { view: snap.view, speed: snap.clock.speedId, hour: r1(snap.hour), weather: snap.environment.weather, ...(field ? { field } : {}) };
}

// What the creature layer draws in the shot: the selected animal's level and size on screen, how many animals are on
// the hero mesh, and the triangles its bodies and shell layers hand the colour pass. Reads only.
function heroState() {
  const env = document.querySelector('canvas').__env, snap = window.__MGOGO__.snapshot(), debug = env.creatures.debug;
  const a = snap.selectedId == null ? null : debug.anim?.(snap.selectedId);
  let body = 0, shell = 0, heroes = 0;
  env.scene.traverse(o => {
    if (!o.isInstancedMesh || !o.geometry.index) return;
    const triangles = o.count * o.geometry.index.count / 3;
    if (/^chimps-lod/.test(o.name)) { body += triangles; if (/^chimps-lod3/.test(o.name)) heroes += o.count; }
    else if (/^chimps-shells/.test(o.name)) shell += triangles;
  });
  const p = env.rig.camera.position, r2 = v => Math.round(v * 100) / 100;
  return { selectedId: snap.selectedId, tick: snap.tick, playing: snap.clock.playing, drawn: debug.hero?.drawn ?? null, heroId: debug.hero?.id ?? null, heroShells: debug.heroShells ?? null,
    lod: a?.lod ?? null, settled: a ? a.lodT >= 0.25 : false, px: a ? Math.round(a.px) : null, heroes, bodyTriangles: body, shellTriangles: shell, creatureTriangles: body + shell,
    camera: [p.x, p.y, p.z].map(r2), animal: a ? [a.bx, a.by, a.bz].map(r2) : null, following: env.rig.followId ?? null, gliding: env.rig.followGliding ?? null };
}

// hero-orbit: every hook used here exists on 5a8ece89, so one probe measures the commit before wave C1 and after it.
// The shot is pinned so both builds draw the same frame. The clock is paused at tick 0 (openApp, pauseFirst), so the
// hours skipped below are the only ticks that run: seed 48 at tick 840, 10:00, where the selected animal sits in a
// party of four, all large enough for the hero level. The orbit is given a distance, a pitch and an azimuth: with
// the azimuth left to the camera it kept whatever angle the glide into the close view had reached, and two runs
// framed different neighbours.
const HERO_ORBIT = { distance: 1.6, pitch: 0.15, azimuth: 0.8 };
async function setupHeroOrbit(page) {
  await page.evaluate(() => { document.activeElement?.blur?.(); });
  const start = await page.evaluate(() => { const s = window.__MGOGO__.snapshot(); return { playing: s.clock.playing, tick: s.tick }; });
  if (start.playing || start.tick !== 0) throw new Error(`perf-probe: hero-orbit needs a clock paused at tick 0 (${JSON.stringify(start)})`);
  await page.evaluate(() => { const h = window.__MGOGO__.snapshot().hour; window.__MGOGO_PERF__.skipHours(((10 - h) % 24 + 24) % 24); });
  if (await page.evaluate(() => window.__MGOGO__.snapshot().view) !== 'close') await press(page, 'c');
  const pin = () => page.evaluate(o => document.querySelector('canvas').__env.rig.setOrbit(o.distance, o.pitch, o.azimuth, true), HERO_ORBIT);
  await pin();
  if (heroShells) await page.evaluate(() => { const d = document.querySelector('canvas').__env.creatures.debug; if (!('heroShells' in d)) throw new Error('perf-probe: this build has no debug.heroShells'); d.heroShells = true; });
  // The sculpted hero arrives over the network and the selected animal changes level onto it.
  await page.waitForFunction(`(() => { const s = (${heroState})(); return s.drawn === 'asset' && s.lod === 3 && s.settled; })()`, null, { timeout: 45000 })
    .catch(async () => { throw new Error(`perf-probe: hero-orbit never reached the sculpted hero level: ${JSON.stringify(await page.evaluate(heroState))}`); });
  await page.waitForTimeout(2000);   // the glide onto the animal ends
  await pin();
  await page.waitForTimeout(1000);
  await page.evaluate(() => window.__MGOGO_PERF__.batchMean?.(30));   // programs and buffers of the frozen frame
  const snap = await page.evaluate(() => window.__MGOGO__.snapshot());
  return { view: snap.view, speed: snap.clock.speedId, hour: r1(snap.hour), weather: snap.environment.weather, hero: await page.evaluate(heroState) };
}

// The compositor can skip a submission. Count actual display events between
// page marks in a narrow trace, closed before the optional full --trace.
async function tracePresentations(cdp) {
  const displayed = [];
  let start, end;
  const collect = ({ value }) => {
    for (const e of value) {
      if (e.name === 'Display::FrameDisplayed') displayed.push(e.ts);
      if (e.name === 'gpuq-start') start = e.ts;
      if (e.name === 'gpuq-end') end = e.ts;
    }
  };
  cdp.on('Tracing.dataCollected', collect);
  await cdp.send('Tracing.start', { categories: '-*,disabled-by-default-display.framedisplayed,blink.user_timing', transferMode: 'ReportEvents' });
  return async () => {
    const done = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
    await cdp.send('Tracing.end');
    const { dataLossOccurred } = await done;
    cdp.off('Tracing.dataCollected', collect);
    if (dataLossOccurred || start == null || end == null) return null;
    return displayed.filter(ts => ts >= start && ts < end).length;
  };
}

// Runs in the page. Observe completed shadow updates and the new environment
// texture installed by sky.ts on each PMREM rebuild.
async function startRecording({ gpuq, legacy }) {
  const profiler = window.__MGOGO_PERF__;
  const module = legacy ? await import('/src/perf.ts') : null;
  window.__probe.frames.length = 0;
  window.__probe.longtasks.length = 0;
  profiler.reset();
  window.__probe.on = true;
  const tStart = performance.now();
  if (!gpuq) return { tStart };
  const before = profiler.info();
  const { renderer, scene } = document.querySelector('canvas').__env;
  const meter = module?.createGpuFenceMeter(renderer.getContext());
  const shadow = renderer.shadowMap, render = shadow.render;
  let shadowRefreshes = 0, pmremRebuilds = 0, submitted = 0;
  let texture = scene.environment, frame = renderer.info.render.frame;
  shadow.render = function (lights, target, camera) {
    const update = shadow.enabled && lights.length && (shadow.autoUpdate || shadow.needsUpdate);
    render.call(shadow, lights, target, camera);
    if (update && !shadow.needsUpdate) shadowRefreshes++;
  };
  // Registered after the app's loop. Count one submission for all passes
  // in a rendered frame, even if Three increments its frame counter many times.
  const afterFrame = () => {
    if (frame !== renderer.info.render.frame) {
      frame = renderer.info.render.frame;
      submitted++;
      meter?.endFrame();
      if (texture !== scene.environment) { texture = scene.environment; pmremRebuilds++; }
    }
    meter?.beginFrame();
    raf = requestAnimationFrame(afterFrame);
  };
  meter?.beginFrame();
  let raf = requestAnimationFrame(afterFrame);
  window.__probe.stopGpu = () => {
    performance.mark('gpuq-end');
    cancelAnimationFrame(raf);
    meter?.dispose();
    shadow.render = render;
    return { submitted, shadowRefreshes, pmremRebuilds };
  };
  performance.mark('gpuq-start');
  return { tStart, before };
}

async function record(page, cdp, secs) {
  const finishPresentations = gpuq ? await tracePresentations(cdp) : null;
  const m0 = await metrics(cdp);
  const heap0 = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0);
  const { tStart, before } = await page.evaluate(startRecording, { gpuq, legacy: legacyGpuq });
  await page.waitForTimeout(secs * 1000);
  const res = await page.evaluate(() => {
    window.__probe.on = false;
    const env = document.querySelector('canvas').__env;
    return { gpu: window.__probe.stopGpu?.(), frames: window.__probe.frames.slice(), longtasks: window.__probe.longtasks.slice(),
      dump: window.__MGOGO_PERF__.dump(), info: window.__MGOGO_PERF__.info(), heap: performance.memory?.usedJSHeapSize ?? 0,
      snap: (({ clock, renderer, ui, hour, environment }) => ({ clock, renderer, ui, hour, environment }))(window.__MGOGO__.snapshot()),
      shadowFrozenOK: env?.sky?.shadowFrozenOK ?? null, raysActive: env?.post?.effects?.raysActive ?? null };
  });
  const m1 = await metrics(cdp);
  const iv = [];
  for (let i = 1; i < res.frames.length; i++) iv.push(res.frames[i] - res.frames[i - 1]);
  const lt = res.longtasks.filter(l => l.start >= tStart);
  const phases = {};
  const stats = arr => ({ mean: r2(mean(arr)), p95: r2(q(arr, 0.95)), max: r2(Math.max(0, ...arr)) });
  res.dump.phases.forEach((name, i) => { phases[name] = stats(res.dump.data[i]); });
  const drop = r1(100 * iv.filter(x => x > 17.5).length / Math.max(1, iv.length));
  if (gpuq) {
    const samples = res.dump.gpuqSamples;
    phases.gpuq = { samples: samples.length, ...(samples.length ? stats(samples) : { mean: null, p95: null, max: null }) };
    res.gpu.presented = await finishPresentations();
    res.gpu.missedVsyncPct = drop;
    res.gpu.programDelta = res.info.programs - before.programs;
  }
  const d = k => r1((m1[k] ?? 0) - (m0[k] ?? 0));
  return {
    frames: iv.length, fps: r1(iv.length / secs),
    p50: r1(q(iv, 0.5)), p95: r1(q(iv, 0.95)), p99: r1(q(iv, 0.99)), max: r1(Math.max(0, ...iv)),
    drop, drop2: r1(100 * iv.filter(x => x > 34).length / Math.max(1, iv.length)),
    ...res.gpu,
    longtasksPerMin: r1(lt.length / secs * 60), longtaskMax: r1(Math.max(0, ...lt.map(l => l.dur))),
    heapMB: r1(res.heap / 1048576), heapGrowthMBps: r2((res.heap - heap0) / 1048576 / secs),
    cdp: { scriptMs: r1(d('ScriptDuration') * 1000), layoutMs: r1(d('LayoutDuration') * 1000), styleMs: r1(d('RecalcStyleDuration') * 1000), taskMs: r1(d('TaskDuration') * 1000), layouts: d('LayoutCount'), styles: d('RecalcStyleCount') },
    phases, info: res.info, clock: res.snap.clock, quality: res.snap.ui?.quality,
    endState: { hour: r1(res.snap.hour), weather: res.snap.environment.weather, shadowFrozenOK: res.shadowFrozenOK, raysActive: res.raysActive },
  };
}

// Motion smoothness over 240 frames, for animals the sim moves at a steady pace (every tick, step within ±10%
// of its median) so any unevenness on screen is the renderer's. jitter = mean |Δv| per 1/60 s over mean speed,
// from rendered 2D velocity (0 = constant velocity); surges = frame-to-frame speed changes over 10% of the
// mean speed, per second (a chase that lunges at each new tick shows ~4/s at 1 min/s).
async function measureMotion(page) {
  return page.evaluate(() => new Promise(resolve => {
    const env = document.querySelector('canvas').__env;
    const ids = window.__MGOGO__.snapshot().chimps.filter(c => c.alive && c.stage !== 'infant').map(c => c.id);
    const v = { x: 0, y: 0, z: 0, set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; } };
    const frames = [], sims = [], stamps = []; let n = 0;
    const step = (t) => {
      stamps.push(t);
      const row = new Float64Array(ids.length * 2), sim = new Float64Array(ids.length * 2);
      const byId = new Map(window.__MGOGO__.snapshot().chimps.map(c => [c.id, c.position]));
      ids.forEach((id, i) => { if (env.creatures.getPosition(id, v)) { row[i * 2] = v.x; row[i * 2 + 1] = v.z; } const p = byId.get(id); if (p) { sim[i * 2] = p[0]; sim[i * 2 + 1] = p[2]; } });
      frames.push(row); sims.push(sim);
      if (++n < 240) requestAnimationFrame(step); else done();
    };
    const done = () => {
      const jit = [], surges = [];
      ids.forEach((_, i) => {
        const steps = [];
        for (let f = 1; f < sims.length; f++) { const d = Math.hypot(sims[f][i * 2] - sims[f - 1][i * 2], sims[f][i * 2 + 1] - sims[f - 1][i * 2 + 1]); if (d > 0) steps.push(d); }
        if (steps.length < 8) return;
        const med = [...steps].sort((a, b) => a - b)[steps.length >> 1];
        if (med < 0.05 || steps.some(d => Math.abs(d - med) > 0.1 * med)) return;
        const vx = [], vz = [], sp = [], dts = [];
        for (let f = 1; f < frames.length; f++) {
          const dt = Math.max(1e-3, (stamps[f] - stamps[f - 1]) / 1000);
          vx.push((frames[f][i * 2] - frames[f - 1][i * 2]) / dt); vz.push((frames[f][i * 2 + 1] - frames[f - 1][i * 2 + 1]) / dt); dts.push(dt);
          sp.push(Math.hypot(vx.at(-1), vz.at(-1)));
        }
        const mean = sp.reduce((a, b) => a + b, 0) / sp.length;
        if (mean < 0.05 || Math.max(...sp) > 300) return;
        let a = 0, k = 0;
        for (let f = 1; f < sp.length; f++) { a += Math.hypot(vx[f] - vx[f - 1], vz[f] - vz[f - 1]) / ((dts[f] + dts[f - 1]) / 2) / 60; if (Math.abs(sp[f] - sp[f - 1]) > 0.1 * mean) k++; }
        jit.push(a / (sp.length - 1) / mean); surges.push(k / ((stamps.at(-1) - stamps[0]) / 1000));
      });
      const avg = a => a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length * 1000) / 1000 : null;
      const sorted = [...jit].sort((a, b) => a - b);
      resolve({ movers: jit.length, jitter: avg(jit), surgesPerSec: avg(surges) });
    };
    requestAnimationFrame(step);
  }));
}

async function profile(cdp, page, secs) {
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
  await cdp.send('Profiler.start');
  await page.waitForTimeout(secs * 1000);
  const { profile: p } = await cdp.send('Profiler.stop');
  const self = new Map();
  const byId = new Map(p.nodes.map(n => [n.id, n]));
  const counts = new Map();
  for (const s of p.samples) counts.set(s, (counts.get(s) ?? 0) + 1);
  const dt = (p.endTime - p.startTime) / 1000 / Math.max(1, p.samples.length);
  let total = 0;
  for (const [id, c] of counts) {
    const n = byId.get(id); const f = n.callFrame;
    const key = `${f.functionName || '(anon)'} ${(f.url.split('/').slice(-2).join('/') || '').replace(/\?.*$/, '')}:${f.lineNumber + 1}`;
    self.set(key, (self.get(key) ?? 0) + c * dt); total += c * dt;
  }
  const top = [...self.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, v]) => ({ fn: k, ms: r1(v), pct: r1(100 * v / total) }));
  return { totalMs: r1(total), top };
}

const browser = await launch();
const results = { base, pop, dpr, width, height, seconds, when: new Date().toISOString(), scenarios: {} };
try {
  if (doStartup) {
    // Cold-ish start: new page, measure load → first rendered frame and long tasks in the first 6 s.
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: dpr });
    await page.addInitScript(INIT);
    const t0 = await navigate(page);
    const loadMs = Date.now() - t0;
    await page.evaluate(() => { window.__probe.on = true; });
    await page.waitForTimeout(6000);
    const s = await page.evaluate(() => {
      const d = window.__MGOGO_PERF__.dump(); const ri = d.phases.indexOf('render'), fi = d.phases.indexOf('frame');
      const first = d.data[ri].findIndex(v => v > 0);
      const nav = performance.getEntriesByType('navigation')[0];
      const frames = window.__probe.frames; const iv = []; for (let i = 1; i < frames.length; i++) iv.push([frames[i - 1], frames[i] - frames[i - 1]]);
      const big = iv.filter(([, v]) => v > 50).map(([t, v]) => ({ at: Math.round(t), ms: Math.round(v) }));
      const heavy = d.stamps.map((t, i) => ({ at: Math.round(t), frame: Math.round(d.data[fi][i]), render: Math.round(d.data[ri][i]) })).filter(x => x.frame + x.render > 30).slice(0, 12);
      return { firstRenderAt: first >= 0 ? Math.round(d.stamps[first]) : null, domContentLoaded: Math.round(nav.domContentLoadedEventEnd), loadEvent: Math.round(nav.loadEventEnd),
        longtasks: window.__probe.longtasks.map(l => ({ at: Math.round(l.start), ms: Math.round(l.dur) })), bigFrameGaps: big, heavyFrames: heavy };
    });
    results.startup = { loadMs, ...s };
    console.log('startup', JSON.stringify(results.startup));
    await page.close();
  }
  if (hitches) {
    // First-time events on a fresh page: frame gaps and long tasks in the 3 s after each trigger.
    const EVENTS = {
      close: p => press(p, 'c'), cinematic: p => press(p, 'v'), storm: p => p.evaluate(() => window.__MGOGO_PERF__.intervene('storm')),
      nightfall: async p => { await p.evaluate(() => { const h = window.__MGOGO__.snapshot().hour; window.__MGOGO_PERF__.skipHours(((18.2 - h) % 24 + 24) % 24); }); await press(p, '3'); },
    };
    results.hitches = {};
    for (const [name, fire] of Object.entries(EVENTS)) {
      const ctx = await openApp(browser);
      await ctx.page.waitForTimeout(3000);
      await ctx.page.evaluate(() => { window.__probe.frames.length = 0; window.__probe.longtasks.length = 0; window.__probe.on = true; });
      const t0 = await ctx.page.evaluate(() => performance.now());
      await fire(ctx.page);
      await ctx.page.waitForTimeout(name === 'nightfall' ? 4000 : 3000);
      const r = await ctx.page.evaluate(t0 => { const f = window.__probe.frames; let max = 0; for (let i = 1; i < f.length; i++) max = Math.max(max, f[i] - f[i - 1]); const lt = window.__probe.longtasks.filter(l => l.start >= t0); return { maxFrameMs: Math.round(max), longtasks: lt.map(l => Math.round(l.dur)), hour: Math.round(window.__MGOGO__.snapshot().hour * 10) / 10 }; }, t0);
      results.hitches[name] = r;
      console.log(`hitch ${name.padEnd(10)} max frame ${r.maxFrameMs} ms, long tasks ${JSON.stringify(r.longtasks)} (hour ${r.hour})`);
      await ctx.page.close();
    }
  }
  let last = null;
  for (const id of scenarios) {
    // One page per scenario: two live WebGL pages in one headless browser would share the GPU.
    if (last) await last.page.close();
    const ctx = await openApp(browser, '', id === 'hero-orbit');
    const pg = ctx.page, c = ctx.cdp;
    await pg.waitForTimeout(2500); // first seconds include LOD builds and the dawn prologue
    const state = id === 'hero-orbit' ? await setupHeroOrbit(pg) : await setup(pg, id);
    await pg.waitForTimeout(2000); // let the camera settle and caches warm
    const r = await record(pg, c, seconds);
    r.state = { ...state, ...r.endState }; r.loadMs = ctx.loadMs;
    if (r.phases.ticks?.max === 0) console.log(`  WARN ${id}: 0 simulation ticks recorded`);
    if (motion) { r.motion = await measureMotion(pg); console.log('  motion', JSON.stringify(r.motion)); }
    if (doProfile) r.profile = await profile(c, pg, Math.min(seconds, 6));
    if (batch) {
      // Three batches of 120 frames, median. shadow: undefined leaves the shadow map to the app's cadence, true redraws
      // it on every frame of the batch, false holds it.
      const batchOf = async shadow => {
        const runs = [];
        for (let bi = 0; bi < 3; bi++) {
          const resB = await pg.evaluate(shadow => shadow === null ? window.__MGOGO_PERF__.batchMean?.(120) ?? null : document.querySelector('canvas').__env.batchMean?.(120, shadow) ?? null, shadow ?? null);
          if (!resB) break;
          runs.push(resB);
        }
        if (!runs.length) return null;
        const means = runs.map(x => x.meanMs).sort((a, b) => a - b);
        return { frames: runs[0].frames, runs: means.map(r2), medianMs: r2(means[means.length >> 1]), meanMs: r2(means[means.length >> 1]), valid: runs.every(x => x.valid),
          ...(runs[0].status ? { status: runs[0].status } : {}) };
      };
      // The WebGPU scene draws its shadow map with every frame and times a batch with GPU timestamps.
      const webgpu = await pg.evaluate(() => !!document.querySelector('canvas').__env?.device);
      if (webgpu) {
        r.batch = await batchOf(true);
        if (r.batch) r.batch.shadow = 'every frame';
        r.gpuTimer = await pg.evaluate(() => document.querySelector('canvas').__env.gpuTimes?.() ?? null);
        if (r.gpuTimer) console.log(`  gpu timer (${r.gpuTimer.status}, paced frames, a span that includes the CPU's encoding) frame ${r2(r.gpuTimer.frame.p50)}/${r2(r.gpuTimer.frame.p95)} ms (n ${r.gpuTimer.frame.n}) ` +
          Object.entries(r.gpuTimer.scopes).filter(([, v]) => v.n).map(([k, v]) => `${k} ${r2(v.p50)}/${r2(v.p95)}`).join(' '));
      } else if (id === 'hero-orbit') {
        // The gate figure redraws the shadow map every frame, which is High's cadence while shadows show. Left to the
        // app, this overcast shot holds the map on some page loads and not on others (1.7 ms of the frame), so the
        // same build measured twice could differ by more than the change under test. The held figure is reported too.
        r.batch = await batchOf(true);
        r.batchShadowHeld = await batchOf(false);
        if (r.batch) r.batch.shadow = 'every frame';
        console.log('  batch (shadow held)', r.batchShadowHeld === null ? 'batchMean unavailable' : JSON.stringify(r.batchShadowHeld));
      } else r.batch = await batchOf();
      console.log('  batch', r.batch === null ? 'batchMean unavailable' : JSON.stringify(r.batch));
      if (id === 'hero-orbit') { r.hero = await pg.evaluate(heroState); console.log('  hero', JSON.stringify(r.hero)); }
    }
    if (typeof shot === 'string' && shot) {
      mkdirSync(shot, { recursive: true });
      await pg.addStyleTag({ content: '* { visibility: hidden !important } #viewport canvas { visibility: visible !important }' });
      await pg.waitForTimeout(500);
      r.shot = `${shot}/${id}.png`;
      await pg.screenshot({ path: r.shot });
    }
    if (ctx.errors.length) r.errors = ctx.errors.slice(0, 10);
    results.scenarios[id] = r;
    const ph = r.phases;
    if (gpuq) console.log(`  gpuq ${ph.gpuq.mean}/${ph.gpuq.p95} ms (${ph.gpuq.samples} samples) presented ${r.presented} submitted ${r.submitted} missed vsync ${r.missedVsyncPct}% shadows ${r.shadowRefreshes} PMREM ${r.pmremRebuilds} program delta ${r.programDelta}`);
    console.log(`${id.padEnd(22)} fps ${String(r.fps).padStart(5)} p50 ${r.p50} p95 ${r.p95} p99 ${r.p99} max ${r.max} drop% ${r.drop}/${r.drop2} LT/min ${r.longtasksPerMin} heap ${r.heapMB}MB (+${r.heapGrowthMBps}/s) ` +
      `| frame ${ph.frame.mean}/${ph.frame.p95} pump ${ph.pump.mean} sim ${ph.sim.mean}/${ph.sim.p95} ticks ${ph.ticks.mean} env ${ph.env.mean} anim ${ph.anim.mean}/${ph.anim.p95} ovl ${ph.overlays.mean} lbl ${ph.labels.mean}/${ph.labels.p95} render ${ph.render.mean}/${ph.render.p95} gpu ${ph.gpu.mean}/${ph.gpu.p95} ui ${ph.ui.mean}/${ph.ui.max} ` +
      `| calls ${r.info?.render.calls} tris ${Math.round((r.info?.render.triangles ?? 0) / 1000)}k prog ${r.info?.programs} | layout ${r.cdp.layoutMs}ms/${r.cdp.layouts} style ${r.cdp.styleMs}ms/${r.cdp.styles} q ${r.quality?.effective} ${JSON.stringify(state)}`);
    if (doProfile) for (const t of r.profile.top.slice(0, 15)) console.log(`    ${String(t.ms).padStart(7)} ms ${String(t.pct).padStart(5)}%  ${t.fn}`);
    if (ctx.errors.length) console.log(ctx.errors.slice(0, 5).join('\n'));
    last = ctx;
    if (!(soak > 0 || doTrace)) { await ctx.page.close(); last = null; }
  }
  if ((soak > 0 || doTrace) && !last) { last = await openApp(browser); await last.page.waitForTimeout(2500); }
  const page = last?.page, cdp = last?.cdp, errors = last?.errors ?? [];
  if (soak > 0) {
    // Memory soak at 1 day/s in the RTS view: heap samples every 10 s.
    await pickSpeed(page, '1d');
    const samples = [];
    for (let t = 0; t <= soak; t += 10) { samples.push(await page.evaluate(() => Math.round(performance.memory.usedJSHeapSize / 1048576 * 10) / 10)); if (t < soak) await page.waitForTimeout(10000); }
    const info = await page.evaluate(() => window.__MGOGO_PERF__.info());
    results.soak = { seconds: soak, heapMB: samples, info };
    console.log('soak heap MB', samples.join(' '), JSON.stringify(info?.memory));
  }
  if (doTrace) {
    const chunks = [];
    cdp.on('Tracing.dataCollected', e => chunks.push(...e.value));
    await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.stack,disabled-by-default-devtools.timeline.invalidationTracking,disabled-by-default-devtools.timeline.frame,v8.execute,disabled-by-default-v8.cpu_profiler,blink.user_timing,gpu', transferMode: 'ReportEvents' });
    await page.waitForTimeout(4000);
    const done = new Promise(r => cdp.once('Tracing.tracingComplete', r));
    await cdp.send('Tracing.end'); await done;
    const file = (out || 'artifacts/perf/run.json').replace(/\.json$/, '') + '.trace.json';
    mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ traceEvents: chunks }));
    console.log('trace', file, chunks.length, 'events');
  }
  if (errors.length) { results.errors = errors.slice(0, 20); console.log(errors.slice(0, 10).join('\n')); }
} finally {
  await browser.close();
}
if (out) { mkdirSync(dirname(out), { recursive: true }); writeFileSync(out, JSON.stringify(results, null, 1)); console.log('wrote', out); }
