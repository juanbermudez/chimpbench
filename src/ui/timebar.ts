import type { Ctx } from './app';
import type { SimEvent } from '../types';
import { TICK_SECONDS } from '../simulation';
import { feedCat, formatRate, timeParts } from './format';
import { setAttr, setText } from './morph';
import { passProgressText, populationSummary } from './who-decides';
import { modelChipState } from './hud';

// Time & D1 model panel: rate presets, achieved lockstep speed, honest clock state,
// 24 h daylight/event strip, and clear Live D1 vs Recorded D1 Replay readout.

export function presetLabel(eco: number, label: string): string {
  if (eco === 1) return 'Real time';
  if (eco < 60 && label) return label;
  return Number.isFinite(eco) ? formatRate(eco) : label || 'Max';
}

export function createTimebar(root: HTMLElement, ctx: Ctx) {
  const { clock, speedPresets } = ctx.deps;
  root.innerHTML = `
  <section class="td-sec" aria-labelledby="td-speed-h">
    <div class="td-head"><h3 class="eyebrow" id="td-speed-h">Speed <span class="muted">keys 1–${speedPresets.length} · Space pauses</span></h3><span class="td-readout" aria-live="off"><b class="tb-rate" data-k="rate">—</b><span class="tb-tps" data-k="tps">0 ticks/s</span></span></div>
    <div class="tb-speeds" role="radiogroup" aria-label="Simulation speed">
      ${speedPresets.map((p, i) => `<button role="radio" data-speed="${p.id}" aria-keyshortcuts="${i + 1}" title="${Number.isFinite(p.ecoSecondsPerSecond) ? `${formatRate(p.ecoSecondsPerSecond)} of ecological time per real second` : 'As fast as the CPU budget allows, still one tick at a time'} (key ${i + 1})"><span class="sp-key">${i + 1}</span>${presetLabel(p.ecoSecondsPerSecond, p.label)}</button>`).join('')}
    </div>
    <div class="tb-state" data-k="state" role="status"></div>
  </section>
  <section class="td-sec" aria-label="Today">
    <div class="td-head"><h3 class="eyebrow">Today</h3><span class="muted td-legend">daylight 06–18 · ticks are events</span></div>
    <svg class="tb-day" viewBox="0 0 240 12" preserveAspectRatio="none" aria-hidden="true">
      <rect class="tb-night" x="0" y="4" width="240" height="4" rx="2"/><rect class="tb-light" x="60" y="4" width="120" height="4"/>
      <g data-k="ticks"></g>
      <rect data-k="needle" class="tb-needle" x="0" y="0" width="2" height="12" rx="1"/>
    </svg>
    <span class="tb-hours mono"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></span>
  </section>
  <section class="td-sec td-model" aria-labelledby="td-model-h">
    <div class="td-head"><h3 class="eyebrow" id="td-model-h">Decision model</h3><span class="td-macts"><button class="link-btn" data-act="td-setup" hidden>Switch to Live D1</button><button class="link-btn" data-act="model" aria-keyshortcuts="M">Model panel<kbd>M</kbd></button></span></div>
    <p class="td-mstate"><span class="led" data-k="led"></span><b data-k="mstate">d1-Omni-2B + v11</b></p>
    <p class="td-mline" data-k="mline"></p>
  </section>`;

  const $ = (n: string) => root.querySelector<HTMLElement>(`[data-k="${n}"]`)!;
  const rate = $('rate'), tps = $('tps'), state = $('state'), needle = $('needle'), ticks = $('ticks'), led = $('led'), mstate = $('mstate'), mline = $('mline');
  const setupBtn = root.querySelector<HTMLButtonElement>('[data-act="td-setup"]')!;
  setupBtn.onclick = () => { ctx.toggleTimePanel(false); ctx.openD1Setup(); };
  root.querySelectorAll<HTMLButtonElement>('[data-speed]').forEach(b => { b.onclick = () => ctx.setSpeed(b.dataset.speed!); });
  const speeds = [...root.querySelectorAll<HTMLButtonElement>('[data-speed]')];
  root.querySelector<HTMLElement>('.tb-speeds')!.addEventListener('keydown', e => {
    const i = speeds.indexOf(e.target as HTMLButtonElement);
    if (i < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = speeds[(i + step + speeds.length) % speeds.length];
    next.focus(); next.click();
  });
  const set = setText;
  let speedKey = '', tickDay = -1, lastEv: SimEvent | null = null;

  return {
    update() {
      const w = ctx.world(), d = ctx.deps.decider;
      if (clock.speedId !== speedKey) {
        speedKey = clock.speedId;
        speeds.forEach(b => { const on = b.dataset.speed === clock.speedId; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; });
      }
      const slow = clock.ecoSecondsPerSecond < TICK_SECONDS && !clock.limited;
      const got = ctx.deps.achievedRate?.() ?? null;
      if (got && got.rate !== null && clock.playing) {
        set(rate, formatRate(got.rate));
        set(tps, `achieved, last ${got.seconds >= 59 ? 'minute' : `${Math.round(got.seconds)} s`}`);
      } else {
        set(rate, !clock.playing ? 'Paused' : formatRate(slow && !clock.blockedByModel ? clock.ecoSecondsPerSecond : clock.effectiveRate));
        set(tps, !clock.playing ? '' : slow ? `1 tick / ${+(TICK_SECONDS / clock.ecoSecondsPerSecond).toFixed(1)} s` : `${Math.round(clock.ticksPerSecond).toLocaleString()} ticks/s`);
      }

      const target = clock.ecoSecondsPerSecond;
      const passLine = passProgressText(d);
      const isReplay = d.provider === 'replay';
      const pauseReason = d.replayFinished
        ? 'Replay finished · restart or switch to Live D1'
        : d.pausedReason || (!d.ready ? (d.lastError || d.status) : '');
      let st = 'ok', text = isReplay
        ? `Recorded D1 Replay · Day ${w.day} · deterministic lockstep`
        : target > (ctx.deps.lapseRate?.() ?? Infinity)
          ? 'Time-lapse · Live D1 population lockstep'
          : 'Running · Live D1 population lockstep across every living chimp';
      if (!clock.playing) {
        st = pauseReason ? 'blocked' : 'paused';
        text = pauseReason ? `Paused · ${pauseReason}` : 'Paused · Space to resume';
      } else if (clock.blockedByModel || passLine) {
        st = 'blocked';
        text = passLine ? `${passLine} · lockstep holds the clock until D1 answers` : 'Waiting on D1 · lockstep holds the clock until the pass completes';
      } else if (clock.limited) {
        st = 'limited';
        text = `Sim-limited · capped at ${formatRate(clock.effectiveRate)}${Number.isFinite(target) ? ` of ${formatRate(target)}` : ''}`;
      }
      if (state.dataset.state !== st) state.dataset.state = st;
      set(state, text);
      if (root.dataset.state !== st) root.dataset.state = st;
      // The hollow pause marker uses a wider footprint. Keep the marker inside the strip at midnight.
      const width = clock.playing ? 2 : 4;
      setAttr(needle, 'width', String(width));
      const nx = Math.max(0, Math.min(240 - width, w.hour * 10 - width / 2)).toFixed(2);
      if (needle.getAttribute('x') !== nx) needle.setAttribute('x', nx);
      let i = w.events.length - 1;
      while (i >= 0 && w.events[i] !== lastEv) i--;
      let start = i + 1;
      if (w.day !== tickDay || i < 0) { tickDay = w.day; start = 0; ticks.textContent = ''; }
      let add = '';
      for (let j = start; j < w.events.length; j++) {
        const e = w.events[j]; if ((e.severity ?? 0) < 1) continue;
        const p = timeParts(w, e.time); if (p.day !== w.day) continue;
        add += `<rect class="tick k-${feedCat(e.kind)}${e.severity >= 2 ? ' major' : ''}" x="${((p.hour / 24) * 240).toFixed(1)}" y="${e.severity >= 2 ? 0 : 2}" width="1.4" height="${e.severity >= 2 ? 12 : 8}"/>`;
      }
      lastEv = w.events[w.events.length - 1] ?? null;
      if (add) ticks.insertAdjacentHTML('beforeend', add);

      const chip = modelChipState(ctx);
      const pop = populationSummary(d, w);
      setAttr(led, 'data-tone', chip.tone);
      set(mstate, chip.text);
      setupBtn.hidden = !isReplay;
      set(mline, isReplay
        ? `${pop.text} · Recorded v11-hc3 trace (Seed ${w.seed}) · Day ${w.day}`
        : pauseReason
          ? `${pop.text} · paused until Local D1 is connected`
          : `${pop.text} · ${passLine || `${d.identity?.model ?? d.model} (${d.identity?.adapter ?? 'v11'})`}`);
    },
  };
}
