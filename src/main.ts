import './style.css';
import workingBase from '../data/presets/M6-W50.json';
import { AchievedRate } from './drive/app';
import { burnIn, createDriveWorld, driveSeedRefusal, DRIVE_SWITCHES } from './drive/world';
import { applyIntervention, createWorld, relationOf, relationshipOf, tickWorld, type Profile } from './simulation';
import { createScene as webgl, type Scene } from './scene';
import { createWebGPUSceneAdapter } from './render/webgpu';
import { advance, createClock, frameBudget, SPEED_PRESETS, setSpeed, subTick } from './clock';
import {
  cancelDecisionRequests, clearPause, createDecisionController, enforcePopulationModel,
  isBlocking, observeDecisionTick, providerProblem, pumpDecisions, refreshDecideStatus,
  resetDecisionProvider, setDecisionProvider, startLocalModel,
} from './decision';
import {
  D1_V12_LOCAL_ONLY, d1V12Available, DEFAULT_PROVIDER_CONFIG, ENDOR_LOCAL_ONLY,
  endorAvailable, isProviderId, parseProviderConfig, providerSelection,
} from './providers/config';
import { createProvider } from './providers';
import { createModelLoader } from './ui/model-loader';
import { createApp, defaultSelection } from './ui/app';
import type { OlderParamsView, PersistenceView } from './ui/contracts';
import type { SceneAPI, World } from './types';
import { perf, perfAdd, perfDump, perfEnd, perfFrame, perfNow, perfReset } from './perf';
import { growPopulation } from './sim/debug';
import { paramsOf } from './sim/params';
import { lapseRate } from './render/creatures/pace';
import { createAudioEngine, type AudioEngine } from './audio/engine';
import {
  APP_VERSION, SAVE_FORMAT, STATE_SHAPE, STATE_VERSION,
  captureDecider, paramsNote, restoreDecider, type PersistedSession, type SaveEnvelope,
} from './persist/envelope';
import { createPersistence, type OpenResult } from './persist/controller';

// Composition root: world + clock + pure population-wide lockstep decision loop
// + scene + UI + saved simulations. Every living chimpanzee is controlled by the
// active decision provider in lockstep; if the provider is unready, disconnected,
// or fails, the clock pauses fail-closed (never silently falling back to rules).

// Debug query parameters (off by default): ?perf=1 records per-phase frame costs for scripts/perf-probe.mjs
// (?perf=gpu also times the GPU with gl.finish, ?perf=gpuq times the GPU fence meter) and turns saving off,
// ?pop=N grows the founding world to N living (stress test), ?seed=N picks another world. ?seed, ?pop and
// ?fresh=1 open an unsaved scratch world instead of resuming the last simulation; ?persist=0 turns saving off;
// ?test=1 exposes window.__MGOGO_TEST__ for scripts/verify-browser.mjs.
// ?backend=webgpu opts into the experimental WebGPU scene; every other URL keeps WebGL2 and never touches navigator.gpu.
const createScene = await createWebGPUSceneAdapter(location.search, webgl);
const params = new URLSearchParams(location.search);
perf.gpu = params.get('perf') === 'gpu';
perf.gpuq = params.get('perf') === 'gpuq' || params.get('gpuq') === '1';
perf.on = params.get('perf') === '1' || perf.gpu || perf.gpuq;
const debugSeed = Number(params.get('seed') ?? 48), debugPop = Number(params.get('pop') ?? 0);
// Optional explicit burn-in days via ?burnin=N (default 0: zero rules burn-in, pure model from tick 0).
const burnInDays = Math.max(0, Math.min(30, Math.round(Number(params.get('burnin') ?? 0)) || 0));
const APP_PROFILE: Profile = 'field';
const profileParam = params.get('profile');
const urlProfile: Profile | undefined = profileParam === 'field' || profileParam === 'compressed' ? profileParam : undefined;
const scratch = params.has('seed') || params.has('pop') || params.has('fresh') || params.has('burnin') || urlProfile !== undefined;
const profileOf = (w: World): Profile => w.size > 1000 ? 'field' : 'compressed';

let world!: World;
const clock = createClock();
// Start paused until provider readiness is confirmed (fail-closed).
clock.playing = false;

let providerConfig = structuredClone(DEFAULT_PROVIDER_CONFIG), providerConfigError = '';
try {
  const response = await fetch(`${import.meta.env.BASE_URL}decision-providers.json`, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`Provider config returned ${response.status}`);
  providerConfig = parseProviderConfig(await response.json());
} catch (error) { providerConfigError = error instanceof Error ? error.message : String(error); }

let savedProvider: string | null = null;
try { savedProvider = localStorage.getItem('mgogo.decision-provider'); } catch { /* storage may be blocked */ }
const localDev = import.meta.env.DEV && import.meta.env.VITE_STATIC !== '1';
const allowEndor = endorAvailable(localDev, location.hostname);
const allowD1V12 = d1V12Available(localDev, location.hostname);
let providerId = providerSelection(
  providerConfig,
  localDev,
  import.meta.env.VITE_DECISION_PROVIDER ? null : params.get('provider'),
  savedProvider,
  import.meta.env.VITE_DECISION_PROVIDER,
);
const blockedEndor = providerId === 'endor' && !allowEndor;
const blockedD1V12 = providerId === 'd1-v12' && !allowD1V12;
if (blockedEndor || blockedD1V12) providerId = 'browser';
const decider = createDecisionController(createProvider(providerId, providerConfig));
if (providerConfigError) decider.lastError = providerConfigError;

const D1_V12_WORLD_PARAMS: Record<string, number> = {
  ...(workingBase as unknown as Record<string, number>),
  observeV4: 1,
  observeV5: 1,
  menuParity: 1,
  resourceTargets: 1,
  activityFirst: 2,
  kernelGate: 1,
};

function makeWorld(seed: number, profile: Profile = urlProfile ?? APP_PROFILE): World {
  const w = decider.provider === 'r15' && profile === 'field'
    ? createDriveWorld(seed, burnInDays, 0)
    : decider.provider === 'd1-v12'
      ? createWorld(seed, { profile, params: { ...D1_V12_WORLD_PARAMS } })
      : createWorld(seed, { profile, ...(decider.provider === 'r15' ? { params: { ...DRIVE_SWITCHES } } : {}) });
  if (decider.provider !== 'r15' && burnInDays > 0) {
    for (const _ of burnIn(w, burnInDays)) { /* explicit opt-in burn-in */ }
  }
  if (debugPop > 0) growPopulation(w, debugPop);
  return w;
}

const STATIC = import.meta.env.VITE_STATIC === '1';
let scene: Scene | null = null;
let audio: AudioEngine | null = null;
let elapsed = 0;
/** Bumped by every world or decision-loop change made outside a tick, so a streamed save can tell it was torn. */
let epoch = 0;
let captureUi: () => Record<string, unknown> | null = () => null;
const early: [string, number, (() => void)?, string?][] = [];
let notifyUi = (text: string, severity = 1, run?: () => void, label?: string) => { early.push([text, severity, run, label]); };
if (blockedEndor && providerId === 'browser') notifyUi(ENDOR_LOCAL_ONLY + ' Using Browser GLiNER.');
if (blockedD1V12 && providerId === 'browser') notifyUi(D1_V12_LOCAL_ONLY + ' Using Browser GLiNER.');
if (providerConfigError) notifyUi(`Could not load provider configuration: ${providerConfigError}. Using default endpoints.`, 2);

let ladybugSessionId: string | undefined = undefined;
const achievedRate = new AchievedRate();
const session = (): PersistedSession => ({ clock: { speedId: clock.speedId, playing: clock.playing }, ui: captureUi() });
const mutationKey = () => `${epoch}|${world.ageRate}|${world.nextId}|${world.events.length}|${decider.calls}|${decider.applied}|${decider.singleOptions}|${decider.discarded}`;
const persist = createPersistence({
  capture: (): SaveEnvelope => ({
    format: SAVE_FORMAT, app: APP_VERSION, stateVersion: STATE_VERSION, stateShape: STATE_SHAPE, savedAt: Date.now(),
    world, decider: captureDecider(decider), session: session(),
    ...(ladybugSessionId ? { ladybugSessionId } : {}),
  }),
  world: () => world,
  mutationKey,
  dirtyKey: () => `${world.tick}|${mutationKey()}|${JSON.stringify(session())}`,
  notify: (text, severity) => notifyUi(text, severity),
  changed: () => {},
}, { enabled: !perf.on && !STATIC && params.get('persist') !== '0' });

const root = document.querySelector<HTMLElement>('#app')!;
root.innerHTML = `<div class="app"><div class="loading" role="status"><span class="load-name">ChimpBench</span><span>Opening your simulation…</span></div></div>`;
await persist.start();
const opened: OpenResult | null = !scratch && persist.canRead()
  ? await persist.open().catch(e => ({ ok: false as const, sim: null, reason: String(e instanceof Error ? e.message : e) }))
  : null;
const olderParams: OlderParamsView | null = opened?.ok && opened.params && !opened.accepted
  ? { id: opened.sim.id, name: opened.sim.name, seed: opened.sim.seed, saved: opened.params.saved, current: opened.params.current } : null;
const resumed = opened?.ok && !olderParams ? opened : null;

const savedSelection = (ui: Record<string, unknown> | null | undefined) => {
  const id = ui?.selectedId;
  return typeof id === 'number' && world.chimps.some(c => c.id === id) ? id : null;
};
/** Speed comes back as saved; play does not: a resumed simulation always opens paused. */
function applyClock(saved: PersistedSession['clock'] | undefined) {
  if (saved && SPEED_PRESETS.some(p => p.id === saved.speedId)) setSpeed(clock, saved.speedId);
  clock.playing = false;
}

const firstSeed = Number.isFinite(debugSeed) ? debugSeed : 48;
if (decider.provider === 'r15') {
  const refused = driveSeedRefusal(firstSeed);
  if (refused) notifyUi(refused, 2);
}
world = resumed ? resumed.env.world
  : olderParams && opened?.ok ? makeWorld(olderParams.seed, profileOf(opened.env.world))
  : makeWorld(firstSeed);
if (resumed) restoreDecider(decider, resumed.env.decider, resumed.env.savedAt);
enforcePopulationModel(decider, world);

/** Binds an R15 world to its verified adapter on first ready play. */
function bindAdapterIfNeeded() {
  const spec = world.modelPolicy.drive, id = decider.identity;
  if (!spec || spec.adapter || !id || decider.provider !== 'r15') return;
  spec.adapter = { adapter: id.adapter, sha256: id.sha256, packetVersion: id.packetVersion };
  epoch++;
  app.ctx.notify({
    text: `World bound to adapter ${id.adapter} (${id.sha256.slice(0, 12)})${decider.dry ? ' · dry stand-in' : ''}.`,
    cat: 'model', title: 'Decision model', severity: 1,
  });
}

/** Swap in another world (new or opened simulation) in pure population-wide lockstep. */
function replaceWorld(next: World, ui: Record<string, unknown> | null = null, savedLadybugSessionId?: string) {
  cancelDecisionRequests(decider);
  clearPause(decider);
  achievedRate.reset();
  epoch++;
  world = next;
  ladybugSessionId = savedLadybugSessionId ?? (decider.provider === 'd1-v12' ? `v12-s${world.seed}-${Date.now().toString(36)}` : undefined);
  enforcePopulationModel(decider, world);
  resetDecisionProvider(decider, world, ladybugSessionId);
  scene?.dispose();
  scene = startScene(savedSelection(ui) ?? defaultSelection(world), ui === null);
  elapsed = 0;
}

function newSimulation(seed: number, name?: string, profile?: Profile) {
  persist.flushBeforeSwitch();
  const ageRate = world.ageRate;
  replaceWorld(makeWorld(seed, profile ?? profileOf(world)));
  world.ageRate = ageRate;
  clock.playing = providerProblem(decider, world) === '';
  if (persist.canWrite()) void persist.adopt(name ?? `Seed ${seed}`, seed); else persist.attach(null);
}

function resumedToast(name: string, note = '') {
  notifyUi(`Resumed “${name}” · day ${world.day}, ${String(Math.floor(world.hour)).padStart(2, '0')}:${String(Math.floor((world.hour % 1) * 60)).padStart(2, '0')} · paused, Space to continue${note ? ` · ${note}` : ''}`, note ? 2 : 1,
    () => app.ctx.openSimulations(), 'New simulation…');
}

async function openSimulation(id: string, acceptOlderParams = false): Promise<OlderParamsView | void> {
  persist.flushBeforeSwitch();
  const r = await persist.open(id);
  if (!r) throw new Error('That simulation no longer exists');
  if (!r.ok) throw new Error(r.reason);
  if (r.params && !r.accepted) {
    if (!acceptOlderParams) return { id: r.sim.id, name: r.sim.name, seed: r.sim.seed, saved: r.params.saved, current: r.params.current };
    await persist.acceptParams(r.sim.id, r.params);
  }
  replaceWorld(r.env.world, r.env.session.ui, r.env.ladybugSessionId);
  restoreDecider(decider, r.env.decider, r.env.savedAt);
  enforcePopulationModel(decider, world);
  applyClock(r.env.session.clock);
  app.worldReplaced(r.env.session.ui);
  const note = r.params ? paramsNote(r.params) : '';
  persist.attach({ id: r.sim.id, name: r.sim.name }, r.savedAt, note);
  resumedToast(r.sim.name, note);
}

const persistenceView: PersistenceView = {
  status: () => persist.status,
  list: () => persist.list(),
  saveNow: () => persist.saveNow(),
  open: openSimulation,
  rename: (id, name) => persist.rename(id, name),
  duplicate: async (id, name) => { await persist.duplicate(id, name); },
  remove: id => persist.remove(id),
  exportSimulation: async id => { const s = (await persist.list()).find(x => x.id === id); if (!s) throw new Error('That simulation no longer exists'); return persist.exportSimulation(id, s.name, s.day); },
  exportLibrary: () => persist.exportLibrary(),
  importFile: async file => (await persist.importFile(file)).text,
  requestPersist: () => persist.requestPersist(),
  requestHandoff: () => persist.requestHandoff(),
  setAutosave: on => persist.setAutosave(on),
};

const app = createApp(root, {
  getWorld: () => world,
  clock, speedPresets: SPEED_PRESETS, decider,
  getScene: () => scene,
  getSound: () => audio,
  setSpeed: id => setSpeed(clock, id),
  lapseRate: () => lapseRate(paramsOf(world)),
  achievedRate: () => achievedRate.read(),
  setPlaying: playing => {
    if (playing) {
      const problem = providerProblem(decider, world);
      if (problem) {
        clock.playing = false;
        app.ctx.notify({
          text: `Paused — ${problem}`,
          cat: 'model', title: 'Decision model required', severity: 2,
          action: { label: 'Model panel', run: () => app.ctx.setSide('model') },
        });
        return;
      }
      if (decider.pausedReason) clearPause(decider);
      bindAdapterIfNeeded();
    }
    clock.playing = playing;
  },
  setProvider: import.meta.env.VITE_DECISION_PROVIDER ? undefined : id => {
    if (!isProviderId(id) || id === decider.provider) return;
    if (id === 'endor' && !allowEndor) { notifyUi(ENDOR_LOCAL_ONLY, 2); return; }
    if (id === 'd1-v12' && !allowD1V12) { notifyUi(D1_V12_LOCAL_ONLY, 2); return; }
    clock.playing = false;
    epoch++;
    setDecisionProvider(decider, createProvider(id, providerConfig));
    try { localStorage.setItem('mgogo.decision-provider', id); } catch { /* storage may be blocked */ }
    // Ensure R15 / d1-v12 resource-target & M6-W50 switches match when switching providers.
    if (id === 'r15' && paramsOf(world).resourceTargets !== 1) {
      const next = makeWorld(world.seed, profileOf(world));
      replaceWorld(next);
      app.worldReplaced(null);
      app.ctx.notify({ text: 'Switched to R15 trained resources on a population-wide lockstep world. Press Play once verified weights are ready.', cat: 'model', title: 'Provider switched', severity: 1 });
    } else if (id === 'd1-v12') {
      const next = makeWorld(world.seed, profileOf(world));
      replaceWorld(next);
      app.worldReplaced(null);
      app.ctx.notify({ text: 'Switched to D1 v12 Neurosymbolic on an M6-W50 lockstep world with per-chimp LadybugDB memory. Press Play once the local worker is ready.', cat: 'model', title: 'Provider switched', severity: 1 });
    }
    void pollReadiness();
  },
  retryModel: async () => { await startLocalModel(decider); void pollReadiness(); },
  applyIntervention: (kind, options) => { epoch++; return applyIntervention(world, kind, options); },
  relationOf, relationshipOf,
  newWorld: newSimulation,
  setQuality: quality => scene?.setQuality(quality),
  guideUrl: import.meta.env.VITE_GUIDE_URL || '/about',
  persistence: persist.status.mode === 'off' ? undefined : persistenceView,
});

captureUi = app.captureUi;
notifyUi = (text, severity = 1, run, label) => app.ctx.notify({ text, cat: 'system', title: 'Simulations', severity, action: run && label ? { label, run } : undefined });

if (resumed) {
  app.restoreUi(resumed.env.session.ui);
  applyClock(resumed.env.session.clock);
  const note = resumed.params ? paramsNote(resumed.params) : '';
  persist.attach({ id: resumed.sim.id, name: resumed.sim.name }, resumed.savedAt, note);
  resumedToast(resumed.sim.name, note);
} else if (olderParams) {
  persist.attach(null);
  void app.resolveOlderParams(olderParams);
} else {
  if (opened && !opened.ok) notifyUi(`${opened.sim ? `“${opened.sim.name}”` : 'Your last simulation'} could not be opened: ${opened.reason}. It stays under Simulations, where it can be exported. Starting a new simulation.`, 2);
  if (!scratch && persist.canWrite()) void persist.adopt(`Seed ${world.seed}`, world.seed);
  else persist.attach(null);
}
const ps = persist.status;
if (ps.mode === 'locked') notifyUi(ps.message, 2, () => persist.requestHandoff(), 'Use this tab');
else if (ps.mode === 'memory' || ps.mode === 'error' || ps.mode === 'readonly') notifyUi(ps.message, 2);

function startScene(focusId: number, fresh: boolean): Scene | null {
  const view = fresh && profileOf(world) === 'field' ? 'close' : undefined;
  try {
    const s = createScene(app.viewport, world, id => app.ctx.select(id), { focusId, view });
    if (view) app.ctx.setView(view, { fromScene: true });
    return s;
  }
  catch (error) { app.showError(error instanceof Error ? error.message : String(error)); return null; }
}

let autoStartedFresh = false;
async function pollReadiness() {
  await refreshDecideStatus(decider);
  if (decider.ready && !resumed && !olderParams && !autoStartedFresh && providerProblem(decider, world) === '' && !decider.pausedReason) {
    autoStartedFresh = true;
    bindAdapterIfNeeded();
    clock.playing = true;
  }
  if (decider.phase === 'loading') setTimeout(() => { void pollReadiness(); }, 2000);
}

const intervals = new Float64Array(64);
let intervalCount = 0, refreshMs = 1000 / 60, otherMs = 4;
function pace(intervalMs: number, workMs: number, simMs: number) {
  if (intervalMs > 0 && intervalMs < 250) {
    intervals[intervalCount++ % intervals.length] = intervalMs;
    if (intervalCount % 16 === 0) { const sorted = intervals.slice(0, Math.min(intervalCount, intervals.length)).sort(); refreshMs = sorted[Math.floor(sorted.length * 0.1)]; }
  }
  otherMs += (Math.max(0, workMs - simMs) - otherMs) * 0.1;
  clock.budgetMs = frameBudget(refreshMs, otherMs);
}

/** Tick wrapper guaranteeing newborns immediately receive model control before their first decision point. */
const populationTick = (w: World) => {
  enforcePopulationModel(decider, w);
  tickWorld(w);
  enforcePopulationModel(decider, w);
  observeDecisionTick(decider, w);
};

let previous = performance.now();
let lastZoomView: string | undefined, zoomScene: SceneAPI | null = null;
let lastPauseNotice = '';

function frame(now: number) {
  const realDt = Math.max(0, (now - previous) / 1000), dt = Math.min(realDt, 0.1);
  previous = now;
  const f0 = performance.now();
  const selectedId = app.state.selectedId;
  const holding = persist.holdClock;

  if (!holding && !startupModel?.blocked) {
    pumpDecisions(decider, world, selectedId, Date.now());
  }

  // Fail-closed: if the provider is not ready or failed/timed out, pause the clock immediately — zero rules fallback.
  const pauseWhy = decider.pausedReason || providerProblem(decider, world);
  if (pauseWhy) {
    if (clock.playing) {
      clock.playing = false;
      if (pauseWhy !== lastPauseNotice) {
        lastPauseNotice = pauseWhy;
        app.ctx.notify({
          text: `Simulation paused: ${pauseWhy}`,
          cat: 'model', title: 'Decision provider paused', severity: 2,
          action: { label: 'Retry', run: () => { void startLocalModel(decider).then(() => app.ctx.refresh()); } },
        });
      }
    }
  } else {
    lastPauseNotice = '';
  }

  const t1 = performance.now();
  perfEnd('pump', f0);
  let heldForSave = false;
  if (!startupModel?.blocked) {
    advance(clock, world, realDt, () => {
      if (isBlocking(decider, world)) return true;
      if (persist.holdClock) { heldForSave = true; return true; }
      return false;
    }, undefined, populationTick);
  }
  if (heldForSave) clock.blockedByModel = false;
  achievedRate.sample(now, world.time, clock.playing);
  const simMs = performance.now() - t1;
  perfAdd('sim', simMs);
  perfAdd('ticks', clock.ticksLastFrame);
  if (clock.playing) elapsed += dt * Math.min(Math.max(clock.effectiveRate / 60, 1), 3);
  scene?.update({
    dt: clock.playing ? dt : 0, elapsed, selectedId,
    simRate: clock.playing ? clock.effectiveRate : 0,
    playbackRate: clock.ecoSecondsPerSecond,
    highlightTroopId: app.state.highlightTroopId,
    subTick: subTick(clock),
  });
  if (scene !== zoomScene) { zoomScene = scene; lastZoomView = undefined; }
  const zoomView = scene?.getZoom?.().view;
  if (zoomView && zoomView !== lastZoomView) { if (revealed && lastZoomView && zoomView !== app.state.view) app.ctx.setView(zoomView, { fromScene: true }); lastZoomView = zoomView; }
  const a0 = perfNow();
  audio?.update(world, scene?.getListener?.() ?? null, clock.playing ? clock.effectiveRate : 0, selectedId);
  perfEnd('audio', a0);
  const t2 = perfNow();
  app.tick(now);
  perfEnd('ui', t2);
  persist.tick(now);
  const workMs = performance.now() - f0;
  perfAdd('frame', workMs);
  perfFrame(now);
  pace(realDt * 1000, workMs, simMs);
  if (!startupModel?.blocked) revealSimulation(now);
  requestAnimationFrame(frame);
}

scene = startScene(app.state.selectedId, !resumed);
audio = STATIC ? null : createAudioEngine({ debug: params.get('audiodebug') === '1' });
const startupModel = scene && decider.provider === 'browser' ? createModelLoader(root.querySelector<HTMLElement>('.loading')!, {
  start: () => startLocalModel(decider),
  status: async () => { await refreshDecideStatus(decider); return { ready: decider.ready, phase: decider.phase, error: decider.lastError, progress: decider.progress ?? undefined }; },
  skip: () => {
    clock.playing = false;
    setDecisionProvider(decider, createProvider('browser', providerConfig));
    notifyUi('Opened paused. Load the browser model or pick a server provider in the Model panel (M) to run.', 2);
  },
  enter: () => {
    if (decider.ready && !resumed && !olderParams) { autoStartedFresh = true; clock.playing = true; }
    revealSimulation(performance.now(), true);
  },
}) : null;
let revealed = !scene;
const revealBy = performance.now() + 8000;
function revealSimulation(now: number, modelFinished = false) {
  if (revealed || !scene || (!modelFinished && scene.getDiagnostics().drawCalls === 0 && now <= revealBy)) return;
  revealed = true; app.ready(); audio?.load(); flushEarly();
  root.querySelector<HTMLElement>('#viewport')?.focus({ preventScroll: true });
}
function flushEarly() { for (const [text, severity, run, label] of early.splice(0)) notifyUi(text, severity, run, label); }
if (revealed) flushEarly();
void pollReadiness();
requestAnimationFrame(frame);

if (perf.on) (window as unknown as { __MGOGO_PERF__: object }).__MGOGO_PERF__ = {
  dump: perfDump, reset: perfReset,
  skipHours(hours: number) { const n = Math.round(hours * 3600 / 15); for (let i = 0; i < n; i++) tickWorld(world); return world.hour; },
  intervene(kind: Parameters<typeof applyIntervention>[1]) { const c = world.chimps.find(x => x.id === app.state.selectedId); return applyIntervention(world, kind, { troopId: c?.troopId, position: c ? [...c.position] : undefined }) !== null; },
  quality(q: 'high' | 'medium' | 'low') { const env = (document.querySelector('canvas') as HTMLCanvasElement & { __env?: { debug: { autoQuality: boolean } } })?.__env; if (env) env.debug.autoQuality = false; scene?.setQuality(q); return scene?.getQuality?.() ?? null; },
  info() { const r = (document.querySelector('canvas') as HTMLCanvasElement & { __env?: { renderer: { info: { render: object; memory: object; programs?: unknown[] } } } })?.__env?.renderer.info;
    return r ? { render: { ...r.render }, memory: { ...r.memory }, programs: r.programs?.length ?? 0 } : null; },
  batchMean(n?: number) { return (document.querySelector('canvas') as HTMLCanvasElement & { __env?: { batchMean?: (n?: number) => unknown } })?.__env?.batchMean?.(n) ?? null; },
};

(window as unknown as { __MGOGO__: object }).__MGOGO__ = {
  snapshot: () => {
    const traces = decider.traces;
    const modelTraces = traces.filter(t => t.source === 'model');
    const last = traces.at(-1);
    return {
      seed: world.seed, profile: profileOf(world), size: world.size, time: world.time, day: world.day, hour: world.hour, tick: world.tick,
      selectedId: app.state.selectedId, highlightTroopId: app.state.highlightTroopId, tab: app.state.tab, view: app.state.view,
      societyOpen: app.state.society.open || (app.state.rightOpen && app.state.rightMode === 'society'), rightMode: app.state.rightMode, ageRate: world.ageRate,
      environment: { ...world.environment },
      clock: { playing: clock.playing, speedId: clock.speedId, effectiveRate: clock.effectiveRate, ticksPerSecond: clock.ticksPerSecond, limited: clock.limited, blockedByModel: clock.blockedByModel },
      stats: { ...world.stats },
      model: {
        provider: decider.provider, model: decider.model, device: decider.device, enabled: decider.enabled, ready: decider.ready, phase: decider.phase, status: decider.status, pausedReason: decider.pausedReason, policy: world.modelPolicy.mode,
        living: decider.living, focalIds: [...decider.focalIds], calls: decider.calls, applied: decider.applied, singleOptions: decider.singleOptions, discarded: decider.discarded, waiting: decider.waiting,
        pass: decider.pass ? { ...decider.pass } : null, latencyMs: decider.latencyMs, inputTokens: decider.inputTokens, traces: traces.length, modelTraces: modelTraces.length,
        lastTrace: last ? { id: last.id, chimpId: last.chimpId, chimpName: last.chimpName, time: last.time, source: last.source, applied: last.applied, discardedReason: last.discardedReason,
          choice: last.options[last.choiceIndex]?.action ?? null, options: last.options.map(o => o.action), probabilities: [...last.probabilities], latencyMs: last.latencyMs, inputTokens: last.inputTokens } : null,
      },
      renderer: scene?.getDiagnostics() ?? null,
      audio: audio?.snapshot() ?? null,
      persistence: { mode: persist.status.mode, message: persist.status.message, simId: persist.status.simId, simName: persist.status.simName, scratch: persist.status.scratch, paramsNote: persist.status.paramsNote,
        autosave: persist.status.autosave, saving: persist.status.saving, lastSavedAt: persist.status.lastSavedAt, lastError: persist.status.lastError, saves: persist.status.saves,
        aborted: persist.status.aborted, lastSave: persist.status.lastSave, lastLoad: persist.status.lastLoad, sqlite: persist.status.sqlite, initMs: persist.status.initMs, startMs: persist.status.startMs },
      troops: world.troops.map(t => ({ id: t.id, name: t.name, alphaId: t.alphaId, alphaSince: t.alphaSince, adultMales: t.adultMales, maleHierarchy: [...t.maleHierarchy], femaleHierarchy: [...t.femaleHierarchy], alphaHistory: t.alphaHistory.length })),
      stimuli: world.stimuli.map(s => ({ id: s.id, kind: s.kind, troopId: s.troopId, label: s.label })),
      events: world.events.slice(-10).map(e => ({ time: e.time, kind: e.kind, severity: e.severity, text: e.text })),
      chimps: world.chimps.map(c => ({ id: c.id, name: c.name, troopId: c.troopId, action: c.action, alive: c.alive, stage: c.stage, controller: c.controller, source: c.decisionSource, awaiting: c.awaitingDecisionSince !== null, position: [...c.position] })),
      ui: { toasts: document.querySelectorAll('.toast').length, feedItems: document.querySelectorAll('.feed-list > li').length, rightOpen: app.state.rightOpen, chimpOpen: app.state.chimpOpen, sidebarOpen: app.state.sidebarOpen, insets: app.insets(), occluders: document.querySelectorAll('[data-occluder]').length, quality: { requested: app.state.quality, effective: scene?.getQuality?.() ?? null } },
    };
  },
};

if (params.get('test') === '1') {
  const fnv = (text: string) => { let h = 0x811c9dc5; for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); } return `${(h >>> 0).toString(16)}:${text.length}`; };
  (window as unknown as { __MGOGO_TEST__: object }).__MGOGO_TEST__ = {
    tick(n: number) { for (let i = 0; i < n; i++) tickWorld(world); return world.tick; },
    hash: () => fnv(JSON.stringify(world)),
    async saveAndFork(m: number) {
      if (!persist.status.simId) throw new Error('no simulation to save into');
      epoch++; clock.playing = false;
      const saved = JSON.stringify(world);
      const done = persist.saveNow('immediate');
      const fork = JSON.parse(saved) as World;
      for (let i = 0; i < m; i++) tickWorld(fork);
      for (let i = 0; i < m; i++) tickWorld(world);
      persist.suspend();
      const ok = await done;
      return { ok, savedTick: fork.tick - m, savedHash: fnv(saved), forkHash: fnv(JSON.stringify(fork)), liveHash: fnv(JSON.stringify(world)) };
    },
    async save(mode: 'streamed' | 'immediate' = 'streamed') { const ok = await persist.saveNow(mode); return { ok, ...persist.status.lastSave }; },
    open: (id: string) => openSimulation(id),
    list: () => persist.list(),
    touch() { epoch++; },
    async forgeOlderParams(registry = 'older-registry') {
      (world as World & { sim: { params: { registry: string } } }).sim.params.registry = registry;
      epoch++; clock.playing = false;
      const ok = await persist.saveNow('immediate');
      persist.suspend();
      return ok;
    },
  };
}
