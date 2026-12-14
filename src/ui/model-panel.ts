import type { Ctx } from './app';
import { icon } from './icons';
import { morph } from './morph';
import { esc, nameOf } from './format';
import { modelChipState } from './hud';
import { ENDOR_LOCAL_ONLY, isProviderId } from '../providers/config';
import { PROVIDERS, type ProviderId } from '../providers/types';
import { passProgressText, populationSummary } from './who-decides';

// Decision model (right sidebar, M): provider selection, fail-closed status,
// population-wide lockstep pass progress, and honest inference statistics.

const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const PROVIDER_DESC: Record<ProviderId, string> = {
  browser: 'Runs on this device. Load downloads and caches the model (872 MB with FP16; 1.74 GB with FP32).',
  server: 'Uses the configured local GLiNER server endpoint.',
  endor: 'Local opt-in Endor proxy. Decisions can cost money; pauses fail-closed when unavailable.',
  jev: 'Uses the configured gateway; API credentials stay on its server.',
  r15: 'Uses the verified R15 trained resource adapter on the local server across all living chimps.',
  'd1-v12': 'Local ChimpBench v12 neurosymbolic worker (d1-Omni-2B LoRA + LadybugDB outcome memory + bio-plasticity in mode="context").',
};

export function createModelPanel(root: HTMLElement, ctx: Ctx) {
  root.innerHTML = `<p class="pane-blurb">Every living chimpanzee decides through the active model provider in population-wide lockstep. If the provider disconnects or errors, the clock pauses rather than falling back to rules.</p>
  ${ctx.deps.setProvider ? `<fieldset class="radios"><legend class="eyebrow">Provider</legend>${PROVIDERS.map(p => `<label class="radio"><input type="radio" name="provider" value="${p.id}"><span class="r-dot"></span><span><b>${p.label}</b><i>${PROVIDER_DESC[p.id]}</i></span></label>`).join('')}</fieldset>` : ''}
  <div class="mp-status"></div>
  <div class="mp-stats"></div>
  <div class="mp-roster"></div>
  <p class="honest">Model probabilities are softmax scores over the offered legal options, uncalibrated for chimpanzee behavior. When a chimp has only one legal move (such as a riding infant), that single legal option is applied directly and logged explicitly.</p>`;

  const status = root.querySelector<HTMLElement>('.mp-status')!;
  const stats = root.querySelector<HTMLElement>('.mp-stats')!;
  const roster = root.querySelector<HTMLElement>('.mp-roster')!;

  root.addEventListener('click', e => {
    const el = e.target as HTMLElement;
    if (el.closest('[data-act="retry"]')) { void ctx.deps.retryModel().then(() => ctx.refresh()); ctx.refresh(); return; }
    const s = el.closest<HTMLElement>('[data-select]');
    if (s) ctx.select(Number(s.dataset.select), { tab: 'mind' });
  });
  root.addEventListener('change', e => {
    const el = e.target as HTMLInputElement;
    if (el.name === 'provider' && isProviderId(el.value)) { key = ''; ctx.deps.setProvider?.(el.value); }
    ctx.refresh();
  });

  let key = '';
  return {
    update() {
      const d = ctx.deps.decider, w = ctx.world();
      const pop = populationSummary(d, w);
      const model = d.traces.filter(t => t.source === 'model');
      const lat = median(model.slice(-50).map(t => t.latencyMs));
      const tok = model.length ? Math.round(model.slice(-50).reduce((a, t) => a + t.inputTokens, 0) / Math.min(50, model.length)) : NaN;
      const passLine = passProgressText(d);

      const k = [
        d.provider, d.model, d.identity?.sha256, d.progress, d.ready, d.phase, d.status, d.lastError, d.pausedReason,
        d.calls, d.applied, d.revalidated, d.singleOptions, d.discarded, d.waiting, pop.controlled, pop.living,
        d.device, model.length, d.dry, passLine,
      ].join('|');
      if (k === key) return;
      key = k;

      root.querySelectorAll<HTMLInputElement>('input[name="provider"]').forEach(i => { i.checked = i.value === d.provider; });

      const chip = modelChipState(ctx);
      const paused = !d.ready || Boolean(d.pausedReason);
      const errText = d.lastError || d.pausedReason || '';
      morph(status, `<div class="mp-led"><span class="led" data-tone="${chip.tone}"></span><b>${paused ? (d.phase === 'loading' ? 'Loading' : 'Paused') : 'Ready'}</b>${d.device ? `<span class="mono muted">${esc(d.device)}</span>` : ''}</div>
        <p>${esc(passLine || d.status || '')}</p>
        ${d.dry ? '<p class="drive-dry">Dry run: the provider is running a fake stand-in scorer that holds no model.</p>' : ''}
        ${errText ? `<p class="err" title="${esc(errText)}">${esc(/Unexpected token|not valid JSON|Failed to fetch|404/.test(errText) ? `Provider endpoint unavailable (${errText}). Simulation paused.` : errText)}</p>` : ''}
        ${import.meta.env?.VITE_DECISION_PROVIDER === 'endor' && d.provider === 'browser' ? `<p class="err">${ENDOR_LOCAL_ONLY} Using Browser GLiNER.</p>` : ''}
        <p class="mono muted">${esc(d.providerLabel ?? d.provider ?? '')} · ${esc(d.model)}</p>
        ${d.identity ? `<p class="mono muted" title="${esc(d.identity.sha256)}">${esc(d.identity.adapter)} · SHA-256 ${esc(d.identity.sha256.slice(0, 12))} · ${esc(d.identity.packetVersion)}</p>` : ''}
        ${paused ? `<button class="btn" data-act="retry" ${d.phase === 'loading' ? 'disabled' : ''}>${icon('power')}${d.phase === 'loading' ? 'Loading…' : d.provider === 'browser' ? 'Load browser model' : 'Retry / reconnect provider'}</button>` : ''}`);

      const cell = (label: string, v: string, title = '') => `<div${title ? ` title="${esc(title)}"` : ''}><span class="eyebrow">${label}</span><b>${v}</b></div>`;
      const rev = d.revalidated ?? 0;
      const single = d.singleOptions ?? 0;
      const modelApplied = Math.max(0, d.applied - single);
      morph(stats,
        cell('On model', `${pop.controlled} / ${pop.living}`, 'Every living chimpanzee is controlled by the decision model in lockstep')
        + cell('Waiting', String(d.waiting ?? 0), 'Living chimps waiting in the current lockstep pass')
        + cell('Latency', Number.isFinite(lat) ? `${Math.round(lat)} ms` : '—', 'Median latency over the last 50 model calls')
        + cell('Calls', String(d.calls), 'Total model inference calls sent')
        + cell('Applied', String(modelApplied), `${Math.max(0, modelApplied - rev)} fresh · ${rev} revalidated`)
        + cell('Single option', String(single), 'Forced single-legal-option moves applied directly (no model call, no rules fallback)')
        + cell('Discarded', String(d.discarded), 'Stale, failed, or illegal answers not applied')
        + cell('Input tokens', Number.isFinite(tok) ? String(tok) : '—', 'Mean input tokens per model request, last 50'));

      const livingIds = w.chimps.filter(c => c.alive).map(c => c.id);
      morph(roster, livingIds.length
        ? `<h3 class="eyebrow">Population on model <span class="muted">${livingIds.length} / ${livingIds.length}</span></h3><div class="ally-row">${livingIds.slice(0, 24).map(id => `<button class="pal" data-select="${id}">${icon('spark')}${esc(nameOf(w, id))}</button>`).join('')}${livingIds.length > 24 ? `<span class="muted">+${livingIds.length - 24}</span>` : ''}</div>`
        : '');
    },
  };
}
