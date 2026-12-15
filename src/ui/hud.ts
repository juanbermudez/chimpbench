import type { Quality, SceneAPI } from '../types';
import type { Ctx } from './app';
import { icon } from './icons';
import { calendar, cap, esc, formatRate, hhmm, rainWord, weatherIcon, windWord } from './format';
import { mountSoundButton } from './sound';
import { setAttr, setText } from './morph';
import { saveIndicator } from './simulations';
import { presetLabel } from './timebar';
import { TICK_SECONDS } from '../simulation';
import { lockstepSlot, passProgressText, populationSummary } from './who-decides';

// Menu bar: brand · simulation · clock control · D1 / Replay mode pill · time · weather · population |
// sound · panels · settings · guide.

type GraphicsPreset = 'auto' | 'smooth' | Quality;
type GraphicsScene = Pick<SceneAPI, 'setQuality' | 'setFrameCap' | 'getFrameCap'> & {
  setSmoothMode?(on: boolean): void;
  setAutoQuality?(on: boolean): void;
};

/** Upgrade the settings quality row after the shared dialog mounts. Keep diagnostics off the menu bar. */
export function mountGraphics(dialog: HTMLDialogElement, viewport: HTMLElement, ctx: Ctx) {
  const select = document.createElement('select'), note = document.createElement('i');
  select.id = 'graphics-preset';
  select.setAttribute('aria-label', 'Render quality');
  select.setAttribute('aria-describedby', 'quality-note');
  for (const preset of ['Auto', 'High', 'Smooth', 'Medium', 'Low']) {
    select.add(new Option(preset === 'Smooth' ? 'Smooth (120 Hz)' : preset, preset.toLowerCase()));
  }
  note.id = 'quality-note';
  dialog.querySelector('#quality-note')!.replaceWith(note);
  dialog.querySelector('[data-quality]')!.parentElement!.replaceWith(select);
  const caps = dialog.querySelectorAll<HTMLButtonElement>('[data-fpscap]');
  const capNote = caps[0].closest('.set-row')!.querySelector('i')!, standard = capNote.textContent!;
  // The renderer persists its own cap. Remember the user's preference *before*
  // Smooth overrides it, including across reloads and scene replacements.
  let previousCap: boolean | undefined;
  try {
    const preset = localStorage.getItem('mgogo:preset');
    if (preset && Array.from(select.options).some(option => option.value === preset)) select.value = preset;
    if (select.value === 'smooth') previousCap = localStorage.getItem('mgogo:previousCap') !== '0';
  } catch { /* Storage blocked. Keep the controls usable for this page. */ }
  function update() {
    if (!dialog.open) return;
    const scene = ctx.deps.getScene(), fps = scene?.getDiagnostics().fps;
    const quality = scene?.getQuality?.() ?? ctx.state.quality;
    setText(note, scene ? `${cap(quality)} · ${fps && fps > 0 ? Math.round(fps) + ' fps' : 'Measuring…'}` : 'Renderer unavailable');
    const smooth = select.value === 'smooth', capped = scene?.getFrameCap?.() ?? !smooth;
    setText(capNote, smooth ? 'Smooth uses the display refresh rate.' : standard);
    for (const button of caps) {
      if (button.disabled !== smooth) button.disabled = smooth;
      setAttr(button, 'aria-checked', String((button.dataset.fpscap === '1') === capped));
    }
  }
  function apply() {
    const preset = select.value as GraphicsPreset, scene: GraphicsScene | null = ctx.deps.getScene();
    ctx.state.quality = preset === 'auto' ? 'high' : preset === 'smooth' ? 'medium' : preset;
    if (scene) {
      const smooth = preset === 'smooth', auto = preset === 'auto';
      if (scene.setAutoQuality) scene.setAutoQuality(auto);
      else {
        // The current renderer exposes its adaptive switch on the viewport canvas.
        const canvas = viewport.querySelector<HTMLCanvasElement & { __env?: { debug?: { autoQuality: boolean } } }>('canvas');
        if (canvas?.__env?.debug) canvas.__env.debug.autoQuality = auto;
      }
      if (smooth && previousCap === undefined) previousCap = scene.getFrameCap?.() ?? true;
      try {
        if (smooth) localStorage.setItem('mgogo:previousCap', previousCap ? '1' : '0');
        localStorage.setItem('mgogo:preset', preset);
        if (!smooth) localStorage.removeItem('mgogo:previousCap');
      } catch { /* Same page-only fallback as the scene's frame cap. */ }
      scene.setSmoothMode?.(smooth);
      scene.setQuality(ctx.state.quality);
      if (smooth) scene.setFrameCap?.(false);
      else if (previousCap !== undefined) {
        scene.setFrameCap?.(previousCap);
        previousCap = undefined;
      }
    }
    update();
  }
  select.addEventListener('change', apply);
  return { apply, update };
}

export function modelChipState(ctx: Ctx): { tone: string; text: string } {
  const d = ctx.deps.decider;
  const w = ctx.world();
  if (d.provider === 'replay') {
    if (d.replayFinished) return { tone: 'warn', text: `Recorded D1 Replay · Day ${w.day} ended` };
    if (!d.ready) return { tone: d.phase === 'loading' ? 'loading' : 'warn', text: d.phase === 'loading' ? 'Loading D1 Replay…' : 'Replay unavailable' };
    return { tone: 'replay', text: `Recorded D1 Replay · Day ${w.day}` };
  }
  if (d.provider === 'd1-v12') {
    if (d.dry && d.ready && !d.pausedReason) return { tone: 'dry', text: 'D1 v12 dry run' };
    return { tone: !d.ready || d.pausedReason ? 'warn' : 'ok', text: d.status || 'D1 v12 Neurosymbolic' };
  }
  if (!d.ready) {
    if (d.phase === 'loading') return { tone: 'loading', text: 'Local D1 loading' };
    return { tone: 'warn', text: d.phase === 'unavailable' ? 'Local D1 offline' : 'Local D1 paused' };
  }
  if (d.pausedReason) return { tone: 'warn', text: 'Local D1 paused' };
  if (d.pass && d.pass.total > 0) return { tone: 'wait', text: `D1 pass · ${Math.min(d.pass.completed + 1, d.pass.total)}/${d.pass.total}` };
  if (ctx.deps.clock.blockedByModel) return { tone: 'wait', text: 'Awaiting D1' };
  return { tone: d.busy ? 'busy' : 'ok', text: 'Live D1 · d1-Omni-2B + v11' };
}

export function createHud(root: HTMLElement, ctx: Ctx) {
  root.setAttribute('data-occluder', '');
  root.innerHTML = `
  <div class="bar-group bar-brand">
    <span class="wordmark">ChimpBench</span>
  </div>
  <div class="bar-sep"></div>
  <div class="bar-group bar-sim" data-sim>
    <button class="sim-btn" data-act="sims" aria-haspopup="dialog" title="Simulations: new, open, save, export"><span class="sim-name" data-k="simname">Simulation</span>${icon('chevron')}</button>
    <span class="save-ind" data-k="saveind" role="status" aria-live="polite"><i class="save-dot" aria-hidden="true"></i><span class="save-text" data-k="savetext"></span></span>
  </div>
  <div class="bar-sep" data-sim></div>
  <div class="bar-group bar-clockctl">
    <button class="tc-play" data-k="play" aria-keyshortcuts="Space" aria-label="Pause (Space)" title="Play / pause (Space)">${icon('pause')}</button>
    <button class="tc-rate" data-act="time" aria-haspopup="dialog" aria-expanded="false" aria-controls="time-drop" title="Time controls and D1 status (speeds 1–${ctx.deps.speedPresets.length})">
      <span class="tc-text"><span class="tc-speed" data-k="speed">1 min/s</span><span class="tc-achieved" data-k="achieved">—</span></span>${icon('chevron')}
    </button>
  </div>
  <div class="bar-group bar-who" data-who>
    <button class="who-chip" data-act="who" aria-label="D1 decision mode: open the Model panel (M)">
      <span class="who-k" data-k="whok">Live D1 · d1-Omni-2B + v11</span>
      <span class="who-v" data-k="who">—</span>
    </button>
    <button class="who-switch" data-act="switch-live-d1" hidden title="Download and connect your local d1-Omni-2B server">Switch to Live D1</button>
  </div>
  <div class="bar-group bar-time" role="group" aria-label="Ecological time">
    <span class="clock-big" data-k="time" aria-live="off">08:00</span>
    <div class="date-block"><span class="dt-main"><span data-k="day">Day 1</span><span data-k="date">1 Jan</span></span><span class="season" data-k="season">Wet season</span></div>
    <span class="dayarc" aria-hidden="true"><svg viewBox="0 0 96 44"><path class="arc-sky" d="M8 38 A40 40 0 0 1 88 38" /><line class="arc-horizon" x1="2" y1="38" x2="94" y2="38"/></svg><span class="arc-bodies"><i class="arc-sun" data-k="sun"></i><i class="arc-moon" data-k="moon"></i></span></span>
  </div>
  <div class="bar-sep"></div>
  <div class="weather" role="group" aria-label="Weather">
    <span class="wx-icon" data-k="wxicon">${icon('sun')}</span>
    <div class="wx-main"><b data-k="temp">—</b><span data-k="wxword">Clear</span></div>
    <div class="wx-sub"><span>Rain <i data-k="rain">0%</i></span><span data-k="wind">Calm</span></div>
  </div>
  <div class="bar-sep"></div>
  <div class="pop" title="Living individuals · births · deaths since the run started">
    <span class="pop-main"><b data-k="alive">0</b><span>alive</span></span>
    <button class="pop-sub" data-act="wild" data-section="births" aria-label="Births and deaths since the run started: open How close to the wild (K)"><b data-k="births">0</b> born · <b data-k="deaths">0</b> died</button>
  </div>
  <div class="bar-spacer"></div>
  <div class="bar-group bar-actions">
    <span class="snd-slot" data-slot="sound"></span>
    <button class="hud-btn" data-act="society" aria-keyshortcuts="T" aria-controls="right-sidebar" aria-expanded="false" title="Society: kinship, dominance, bonds, alpha history (T)">${icon('tree')}<span>Society</span></button>
    <button class="hud-btn" data-act="experiments" aria-keyshortcuts="E" aria-controls="right-sidebar" aria-expanded="false" title="Field experiments (E)">${icon('flask')}<span>Experiments</span></button>
    <button class="hud-btn icon-only" data-act="wild" aria-keyshortcuts="K" aria-label="How close to the wild (K)" title="How close to the wild: this simulation beside field studies of wild chimpanzees (K)">${icon('ruler')}</button>
    <div class="bar-sep"></div>
    <button class="hud-btn icon-only" data-act="settings" aria-label="Settings" title="Settings">${icon('gear')}</button>
    <a class="hud-btn icon-only" href="${esc(ctx.deps.guideUrl)}" target="_blank" rel="noopener noreferrer" data-guide aria-label="About ChimpBench (opens in a new tab)" title="About ChimpBench (new tab)">${icon('help')}</a>
  </div>`;

  const k = (name: string) => root.querySelector<HTMLElement>(`[data-k="${name}"]`)!;
  const el = Object.fromEntries(['alive', 'births', 'deaths', 'day', 'time', 'date', 'season', 'sun', 'moon', 'wxicon', 'temp', 'wxword', 'rain', 'wind', 'play', 'speed', 'achieved'].map(n => [n, k(n)]));
  const weatherEl = root.querySelector<HTMLElement>('.weather')!;
  el.play.onclick = () => { ctx.deps.setPlaying(!ctx.deps.clock.playing); ctx.refresh(); };
  root.querySelector<HTMLButtonElement>('[data-act="time"]')!.onclick = () => ctx.toggleTimePanel();
  const whoGroup = root.querySelector<HTMLElement>('[data-who]')!;
  const whoBtn = root.querySelector<HTMLButtonElement>('[data-act="who"]')!;
  const switchBtn = root.querySelector<HTMLButtonElement>('[data-act="switch-live-d1"]')!;
  const whoText = k('who'), whoKey = k('whok');
  whoBtn.onclick = () => ctx.setSide('model');
  switchBtn.onclick = () => ctx.openD1Setup();
  root.querySelector<HTMLButtonElement>('[data-act="experiments"]')!.onclick = () => ctx.toggleSide('experiments');
  root.querySelector<HTMLButtonElement>('[data-act="society"]')!.onclick = () => ctx.toggleSide('society');
  root.querySelector<HTMLButtonElement>('[data-act="settings"]')!.onclick = () => ctx.openSettings();
  root.querySelector<HTMLButtonElement>('[data-act="sims"]')!.onclick = () => ctx.openSimulations();
  const persist = ctx.deps.persistence ?? null;
  if (!persist) root.querySelectorAll<HTMLElement>('[data-sim]').forEach(n => { n.hidden = true; });
  const simName = k('simname'), saveInd = k('saveind'), saveText = k('savetext');
  const soundButton = mountSoundButton(root.querySelector<HTMLElement>('[data-slot="sound"]')!, ctx);
  const podTime = root.querySelector<HTMLElement>('.bar-time')!, clockCtl = root.querySelector<HTMLElement>('.bar-clockctl')!;
  let lastIcon = '', moonDx = 99, playing: boolean | null = null;
  let lastFrame = 0, sweep = -1, lastSun = '', lastMoon = '';
  const set = setText, attr = setAttr;

  weatherEl.addEventListener('pointerenter', () => {
    const env = ctx.world().environment;
    attr(weatherEl, 'title', `Rain intensity ${Math.round(env.rain * 100)}% · cloud ${Math.round(env.cloud * 100)}% · humidity ${Math.round(env.humidity * 100)}% · wind ${Math.round(env.wind * 100)}% of scale · fruit index ${Math.round(env.fruitIndex * 100)}%`);
  });

  return {
    frame(now: number) {
      const dt = lastFrame ? Math.min(0.1, (now - lastFrame) / 1000) : 0; lastFrame = now;
      const w = ctx.world(), clk = ctx.deps.clock, rate = clk.playing ? clk.effectiveRate : 0;
      const exact = (w.hour + (clk.playing ? (clk.accumulator ?? 0) / 3600 : 0)) % 24;
      const h = rate > 86400 ? (sweep = ((sweep < 0 ? exact : sweep) + dt * 24) % 24) : (sweep = exact);
      const a = Math.PI * (1 - (h - 6) / 12);
      if (!lastSun) for (const d of [el.sun, el.moon]) d.style.transform = 'translate3d(var(--ax,0px),var(--ay,0px),0)';
      const x = (t: number) => `${(33 + Math.cos(t) * 30).toFixed(1)}px`, y = (t: number) => `${(26 - Math.sin(t) * 30).toFixed(1)}px`;
      const sx = x(a), sy = y(a), mx = x(a + Math.PI), my = y(a + Math.PI);
      if (sx + sy !== lastSun) { lastSun = sx + sy; el.sun.style.setProperty('--ax', sx); el.sun.style.setProperty('--ay', sy); }
      if (mx + my !== lastMoon) { lastMoon = mx + my; el.moon.style.setProperty('--ax', mx); el.moon.style.setProperty('--ay', my); }
    },
    update() {
      const w = ctx.world(), env = w.environment, d = ctx.deps.decider;
      const pop = populationSummary(d, w);
      set(el.alive, String(pop.living)); set(el.births, String(w.stats?.births ?? w.births)); set(el.deaths, String(w.stats?.deaths ?? w.deaths));
      set(el.day, `Day ${w.day}`); set(el.time, hhmm(w.hour));
      set(el.date, calendar(env.dayOfYear)); set(el.season, `${env.season === 'wet' ? 'Wet' : 'Dry'} season`);
      const lit = 1 - Math.abs(env.moonPhase - 0.5) * 2, dx = Math.round((1 - lit) * 6) * (env.moonPhase < 0.5 ? -1 : 1);
      if (dx !== moonDx) { moonDx = dx; el.moon.style.setProperty('--moon-dx', `${dx}px`); }
      const h = w.hour;
      attr(podTime, 'data-phase', env.daylight < 0.1 ? 'night' : env.daylight < 0.8 ? (h < 12 ? 'dawn' : 'dusk') : 'day');
      const wi = weatherIcon(env);
      if (wi !== lastIcon) { el.wxicon.innerHTML = icon(wi); lastIcon = wi; }
      set(el.temp, `${env.temperature.toFixed(1)}°C`);
      set(el.wxword, env.weather === 'storm' ? 'Storm' : env.weather === 'rain' ? rainWord(env.rain) : env.weather === 'cloudy' ? 'Overcast' : env.daylight < 0.1 ? 'Clear night' : 'Clear');
      set(el.rain, `${Math.round(env.rain * 100)}%`); set(el.wind, windWord(env.wind));
      soundButton.update();

      const clk = ctx.deps.clock, st = !clk.playing ? 'paused' : clk.blockedByModel ? 'blocked' : clk.limited ? 'limited' : 'ok';
      if (clk.playing !== playing) {
        playing = clk.playing; el.play.innerHTML = icon(playing ? 'pause' : 'play');
        const label = playing ? 'Pause (Space)' : 'Play (Space)';
        attr(el.play, 'aria-label', label); attr(el.play, 'title', label);
      }
      const pre = ctx.deps.speedPresets.find(p => p.id === clk.speedId);
      set(el.speed, pre ? presetLabel(pre.ecoSecondsPerSecond, pre.label) : clk.speedId);
      const lapse = st === 'ok' && clk.ecoSecondsPerSecond > (ctx.deps.lapseRate?.() ?? Infinity) && clk.effectiveRate >= 0.5 * clk.ecoSecondsPerSecond;
      const kept = st === 'ok' && clk.ecoSecondsPerSecond < TICK_SECONDS ? clk.ecoSecondsPerSecond : clk.effectiveRate;
      const fallbackRate = lapse ? 'time-lapse' : `${formatRate(kept)}${st === 'limited' ? ' · capped' : ''}`;
      const slot = lockstepSlot(d, clk.playing, ctx.deps.achievedRate?.() ?? null, clk.blockedByModel, fallbackRate, Date.now());
      set(el.achieved, slot.text);
      attr(clockCtl, 'data-state', slot.state);

      // Always-visible Live D1 vs Recorded D1 Replay mode pill
      const isReplay = d.provider === 'replay';
      const paused = !d.ready || Boolean(d.pausedReason);
      const passLine = passProgressText(d);

      if (isReplay) {
        set(whoKey, `Recorded D1 Replay · Day ${w.day}`);
        set(whoText, d.replayFinished ? 'Replay finished · restart or switch' : `v11-hc3 · ${pop.controlled}/${pop.living} chimps`);
        attr(whoGroup, 'data-tone', d.replayFinished ? 'warn' : 'replay');
        attr(whoGroup, 'data-mode', 'replay');
        switchBtn.hidden = false;
      } else if (d.provider === 'd1-v12') {
        set(whoKey, d.dry ? 'D1 v12 · dry run' : 'D1 v12 Neurosymbolic');
        set(whoText, paused ? 'Paused · see model panel' : passLine || `${pop.controlled}/${pop.living} chimps`);
        attr(whoGroup, 'data-tone', paused ? 'warn' : d.dry ? 'dry' : 'ok');
        attr(whoGroup, 'data-mode', 'd1-v12');
        switchBtn.hidden = true;
      } else {
        set(whoKey, paused ? 'Local D1 paused' : 'Live D1 · d1-Omni-2B + v11');
        set(whoText, paused
          ? (d.phase === 'loading' ? 'Loading D1 weights…' : 'Offline · Setup or Replay')
          : (passLine || `${pop.controlled}/${pop.living} chimps`));
        attr(whoGroup, 'data-tone', paused ? 'warn' : 'ok');
        attr(whoGroup, 'data-mode', 'd1');
        switchBtn.hidden = true;
      }

      attr(whoBtn, 'title', [
        isReplay
          ? `Recorded D1 Replay: deterministic playback of v11-hc3 (Seed ${w.seed}, Day ${w.day})`
          : d.provider === 'd1-v12' ? `D1 v12 Neurosymbolic: ${d.model}`
          : `Live Local D1: ${d.identity?.model ?? d.model} (${d.identity?.adapter ?? 'v11'})`,
        `Population lockstep: ${pop.controlled} / ${pop.living} living chimps (0 rules fallbacks)`,
        !isReplay && d.latencyMs !== null ? `Last latency: ${Math.round(d.latencyMs)} ms` : '',
        passLine,
        d.pausedReason || d.lastError ? `Status: ${d.pausedReason || d.lastError}` : '',
      ].filter(Boolean).join('\n'));

      if (persist) {
        const ps = persist.status(), ind = saveIndicator(ps);
        set(simName, ps.simId ? ps.simName : 'Unsaved world');
        attr(saveInd, 'data-tone', ind.tone); set(saveText, ind.text); attr(saveInd, 'title', ind.title);
        attr(saveInd, 'aria-label', ind.text);
      }
    },
  };
}
