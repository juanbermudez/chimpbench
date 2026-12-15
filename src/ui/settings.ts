import type { Ctx } from './app';
import type { Quality } from '../types';
import { DEFAULT_D1_BASE_URL } from '../providers/config';
import { icon } from './icons';
import { esc } from './format';
import { bindSoundSettings, soundSettingsHtml } from './sound';

// Settings dialog: render quality, frame-rate cap, Local D1 endpoint, biological aging, reseed, export, guide, shortcuts.

export const SHORTCUTS: [string, string][] = [
  ['Space', 'Play / pause'], ['1 – 8', 'Speed presets (1 is real time)'], ['F', 'Focus camera on selected'], ['C', 'Close view'], ['V', 'Cinematic view'],
  ['T', 'Society (right sidebar)'], ['E', 'Field experiments (right sidebar)'], ['M', 'Decision model (right sidebar)'], ['L', 'Toggle labels'], ['S', 'Sound on / off'], ['B', 'Show / hide the field log'], ['⇧ B', 'Show / hide the right sidebar'], ['I', 'Collapse / expand the chimp panel'], ['[  ]', 'Previous / next in community'], ['Esc', 'Back to the communities · close overlays'],
];

export function createSettings(dialog: HTMLDialogElement, ctx: Ctx) {
  dialog.innerHTML = `<form method="dialog" class="dlg" tabindex="-1" autofocus>
    <header class="dock-head"><div><h2>Settings</h2></div><button class="icon-btn" value="close" aria-label="Close settings">${icon('close')}</button></header>
    <div class="set-grid">
      <div class="set-row"><span><b>Local D1 Server</b><i id="d1-note">Configure your local LiquidAI/d1-Omni-2B + LadybugDB v11 endpoint or view setup commands.</i></span>
        <button type="button" class="btn" data-act="d1-setup">${icon('download')}D1 Setup</button></div>
      <label class="set-row"><span><b>Render quality</b><i id="quality-note">Lower it if the frame rate drops at high speed.</i></span>
        <span class="seg" role="radiogroup" aria-label="Render quality">${(['low', 'medium', 'high'] as Quality[]).map(q => `<button type="button" role="radio" data-quality="${q}">${q.charAt(0).toUpperCase() + q.slice(1)}</button>`).join('')}</span></label>
      <label class="set-row"><span><b>Frame rate</b><i>60 fps is steadier on 120 Hz displays and uses less power.</i></span>
        <span class="seg" role="radiogroup" aria-label="Frame rate"><button type="button" role="radio" data-fpscap="1">60 fps</button><button type="button" role="radio" data-fpscap="0">Uncapped</button></span></label>
      <label class="set-row"><span><b>Biological aging</b><i id="aging-note"></i></span>
        <select id="aging"><option value="1">Natural · 1 day per day</option><option value="365">Life course · 1 year per day (365×)</option></select></label>
      <div class="set-row"><span><b>World seed</b><i id="seed-note">Creates a fresh world on this seed with every living chimp controlled by Live D1.</i></span>
        <span class="seed"><input id="seed" type="number" inputmode="numeric" min="0" aria-label="Seed"><button type="button" class="btn" data-act="seed">${icon('dice')}New world</button></span></div>
      <div class="set-row"><span><b>Snapshot</b><i>World state plus the last 200 D1 decision traces, as JSON.</i></span><button type="button" class="btn" data-act="export">${icon('download')}Export</button></div>
      <div class="set-row"><span><b>About ChimpBench</b><i>Model, evidence levels and assumptions.</i></span><a class="btn" href="${esc(ctx.deps.guideUrl)}" target="_blank" rel="noopener">${icon('arrowUR')}Open About</a></div>
    </div>
    ${soundSettingsHtml()}
    <p class="honest">Life course mode compresses age, gestation and mortality so a lifetime can be explored; feeding and travel stay on ecological time. This separation of clocks is an experimental control, not a biological claim. Rates, skills and community dynamics are illustrative and need validation against field data.</p>
    <p class="mono" id="life-stats"></p>
    <h3 class="eyebrow">Keyboard</h3>
    <dl class="keys">${SHORTCUTS.map(([k, v]) => `<div><dt><kbd>${k}</kbd></dt><dd>${v}</dd></div>`).join('')}</dl>
  </form>`;
  const aging = dialog.querySelector<HTMLSelectElement>('#aging')!, seed = dialog.querySelector<HTMLInputElement>('#seed')!;
  const note = dialog.querySelector<HTMLElement>('#aging-note')!, stats = dialog.querySelector<HTMLElement>('#life-stats')!;
  const qnote = dialog.querySelector<HTMLElement>('#quality-note')!, d1Note = dialog.querySelector<HTMLElement>('#d1-note')!;
  const seedNote = dialog.querySelector<HTMLElement>('#seed-note')!;
  const soundSettings = bindSoundSettings(dialog, ctx);
  const sync = () => {
    soundSettings.sync();
    const w = ctx.world(), d = ctx.deps.decider;
    const d1Url = ctx.deps.d1BaseUrl?.() || d.baseUrl || DEFAULT_D1_BASE_URL;
    d1Note.textContent = d.provider === 'replay'
      ? `Currently playing Saved D1 Replay. Local D1 endpoint: ${d1Url}`
      : d.ready
        ? `Connected to ${d1Url} (${d.identity?.model ?? d.model} · ${d.device || 'ready'}).`
        : `Not connected (${d1Url}). Open D1 Setup to install & launch serve_d1.py.`;
    seedNote.textContent = d.provider === 'replay'
      ? 'Creating a custom-seed world requires Live Local D1 (Saved Replay uses Seed 211).'
      : 'Creates a fresh world on this seed with every living chimp controlled by Live D1.';
    aging.value = w.ageRate === 1 ? '1' : '365';
    note.textContent = w.ageRate === 1 ? 'Natural aging keeps ecological and biological time aligned.' : 'Each ecological day adds one biological year. Exploratory.';
    const eff = ctx.deps.getScene()?.getQuality?.() ?? ctx.state.quality;
    dialog.querySelectorAll<HTMLElement>('[data-quality]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.quality === eff)));
    const cap = ctx.deps.getScene()?.getFrameCap?.() ?? true;
    dialog.querySelectorAll<HTMLElement>('[data-fpscap]').forEach(b => b.setAttribute('aria-checked', String((b.dataset.fpscap === '1') === cap)));
    qnote.textContent = eff !== ctx.state.quality ? `Running at ${eff}: lowered automatically from ${ctx.state.quality} to hold the frame rate.` : 'Lower it if the frame rate drops at high speed.';
    stats.textContent = `Seed ${w.seed} · day ${w.day} · ${w.stats?.births ?? w.births} births · ${w.stats?.deaths ?? w.deaths} deaths · ${w.stats?.takeovers ?? 0} takeovers · ${w.stats?.transfers ?? 0} transfers`;
  };
  aging.onchange = () => { ctx.world().ageRate = Number(aging.value); sync(); };
  dialog.addEventListener('click', e => {
    const el = e.target as HTMLElement;
    const q = el.closest<HTMLElement>('[data-quality]'); if (q) { ctx.state.quality = q.dataset.quality as Quality; ctx.deps.setQuality(ctx.state.quality); sync(); }
    const fc = el.closest<HTMLElement>('[data-fpscap]'); if (fc) { ctx.deps.getScene()?.setFrameCap?.(fc.dataset.fpscap === '1'); sync(); }
    const act = el.closest<HTMLElement>('[data-act]')?.dataset.act;
    if (act === 'd1-setup') { dialog.close(); ctx.openD1Setup(); }
    if (act === 'seed') { const n = Number(seed.value); ctx.newWorld(Number.isFinite(n) && seed.value !== '' ? n >>> 0 : ctx.world().seed + 1); dialog.close(); }
    if (act === 'export') ctx.exportSnapshot();
  });
  return { open() { seed.value = String(ctx.world().seed + 1); sync(); dialog.showModal(); } };
}
