import type { Ctx } from './app';
import { icon } from './icons';
import { morph } from './morph';
import { esc, nameOf } from './format';
import { modelChipState } from './hud';
import { isProviderId } from '../providers/config';
import { PROVIDERS, type ProviderId } from '../providers/types';
import { passProgressText, populationSummary } from './who-decides';

// Decision model panel (right sidebar, M): provider selection, readiness,
// LadybugDB memory telemetry and replay controls.

const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const PROVIDER_DESC: Record<ProviderId, string> = {
  d1: 'Connects to your local LiquidAI/d1-Omni-2B + v11 LoRA + LadybugDB server for live open-ended simulation.',
  'd1-v12': 'Connects to a local ChimpBench v12 neurosymbolic worker with LadybugDB outcome memory and bio-plasticity.',
  replay: 'Plays back a real pre-recorded d1-Omni-2B v11-hc3 simulation (Seed 211) deterministically with zero setup.',
};

export function createModelPanel(root: HTMLElement, ctx: Ctx) {
  root.innerHTML = `<p class="pane-blurb">Every living chimpanzee decides through <b>D1</b> in pure population lockstep. When Live D1 is offline or disconnects, the clock pauses fail-closed (zero rules fallback) or you can watch the recorded D1 Replay.</p>
  ${ctx.deps.setProvider ? `<fieldset class="radios"><legend class="eyebrow">Decision Mode</legend>${PROVIDERS.map(p => `<label class="radio"><input type="radio" name="provider" value="${p.id}"><span class="r-dot"></span><span><b>${p.label}</b><i>${PROVIDER_DESC[p.id]}</i></span></label>`).join('')}</fieldset>` : ''}
  <div class="mp-status"></div>
  <div class="mp-memory"></div>
  <div class="mp-stats"></div>
  <div class="mp-roster"></div>
  <p class="honest">All living chimps (minAge = 0) run on score-blind chimp-v2 menus. Forced single-legal-option moves are applied directly and logged explicitly; rules never silently take over.</p>`;

  const status = root.querySelector<HTMLElement>('.mp-status')!;
  const memory = root.querySelector<HTMLElement>('.mp-memory')!;
  const stats = root.querySelector<HTMLElement>('.mp-stats')!;
  const roster = root.querySelector<HTMLElement>('.mp-roster')!;

  root.addEventListener('click', e => {
    const el = e.target as HTMLElement;
    if (el.closest('[data-act="retry"]')) { void ctx.deps.retryModel().then(() => ctx.refresh()); ctx.refresh(); return; }
    if (el.closest('[data-act="open-d1-setup"]')) { ctx.openD1Setup(); return; }
    if (el.closest('[data-act="restart-replay"]')) { void ctx.deps.restartReplay?.().then(() => ctx.refresh()); return; }
    if (el.closest('[data-act="watch-replay"]')) {
      void (ctx.deps.startReplay ? ctx.deps.startReplay() : Promise.resolve(ctx.deps.setProvider?.('replay'))).then(() => ctx.refresh());
      return;
    }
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
      const rp = d.replayProgress;
      const mem = d.memory;

      const k = [
        d.provider, d.model, d.baseUrl, d.identity?.adapter, d.identity?.sha256, d.ready, d.phase, d.status, d.lastError, d.pausedReason,
        d.replayFinished, rp?.replayedDecisions, rp?.totalDecisions, rp?.currentTick,
        mem?.places, mem?.peers, mem?.episodes, mem?.context_injections, mem?.consolidations,
        d.calls, d.applied, d.revalidated, d.singleOptions, d.discarded, d.waiting, pop.controlled, pop.living,
        d.device, d.dry, model.length, passLine,
      ].join('|');
      if (k === key) return;
      key = k;

      root.querySelectorAll<HTMLInputElement>('input[name="provider"]').forEach(i => { i.checked = i.value === d.provider; });

      const chip = modelChipState(ctx);
      const isV12 = d.provider === 'd1-v12';
      const isReplay = d.provider === 'replay';
      const paused = !d.ready || Boolean(d.pausedReason) || Boolean(d.replayFinished);
      const errText = d.lastError || d.pausedReason || '';
      const replayPct = rp && rp.endTick > 0 ? Math.min(100, Math.round((w.tick / rp.endTick) * 100)) : 0;

      morph(status, `<div class="mp-led"><span class="led" data-tone="${chip.tone}"></span><b>${isReplay ? (d.replayFinished ? 'Replay Finished' : d.ready ? 'Recorded Replay' : 'Loading Replay') : isV12 ? (paused ? 'D1 v12 Paused' : 'D1 v12 Ready') : (paused ? (d.phase === 'loading' ? 'Loading D1' : 'Local D1 Paused') : 'Live D1 Ready')}</b>${d.device ? `<span class="mono muted">${esc(d.device)}</span>` : ''}</div>
        <p>${esc(passLine || d.status || '')}</p>
        ${d.dry ? '<p class="drive-dry">Dry run: the provider is running a fake stand-in scorer that holds no model.</p>' : ''}
        ${errText && !d.replayFinished ? `<p class="err" title="${esc(errText)}">${esc(!isV12 && /Failed to fetch|NetworkError|ECONNREFUSED|timeout/i.test(errText) ? `Local D1 server not reachable at ${d.baseUrl || 'http://127.0.0.1:8765'}. Simulation paused.` : errText)}</p>` : ''}
        <p class="mono muted">${esc(d.identity?.model ?? d.model)}${d.identity ? ` · ${esc(d.identity.adapter)}` : ''}</p>
        ${d.identity ? `<p class="mono muted" title="${esc(d.identity.sha256)}">SHA ${esc(d.identity.sha256.slice(0, 12))} · ${esc(d.identity.packetVersion)} · LadybugDB ${esc(d.identity.memoryMode)}${d.identity.bioPlasticity ? ' + bio-plasticity' : ''}</p>` : ''}
        ${isReplay && rp ? `<div class="mp-replay-bar"><progress max="100" value="${replayPct}"></progress><span class="mono muted">${rp.replayedDecisions.toLocaleString()} / ${rp.totalDecisions.toLocaleString()} decisions · Day ${w.day} (${replayPct}%)</span></div>` : ''}
        <div class="mp-actions">
          ${isReplay
            ? `<button class="btn" data-act="restart-replay">${icon('history')}Restart replay</button><button class="btn btn-gold" data-act="open-d1-setup">${icon('download')}Switch to Live D1</button>`
            : isV12
              ? `${paused ? `<button class="btn" data-act="retry">${icon('power')}Reconnect D1 v12</button>` : ''}`
              : `${paused ? `<button class="btn" data-act="retry" ${d.phase === 'loading' ? 'disabled' : ''}>${icon('power')}${d.phase === 'loading' ? 'Loading…' : 'Reconnect D1'}</button>` : ''}<button class="btn" data-act="open-d1-setup">${icon('download')}Local D1 Setup</button>${paused ? `<button class="btn btn-gold" data-act="watch-replay">${icon('play')}Watch D1 Replay</button>` : ''}`
          }
        </div>`);

      if (mem) {
        const bp = mem.bio_plasticity;
        morph(memory, `<h3 class="eyebrow">LadybugDB Memory Graph <span class="muted">${esc(mem.mode)}${bp?.enabled ? ' · bio-plasticity' : ''}</span></h3>
          <div class="mp-mem-grid">
            <div><span class="eyebrow">Places</span><b>${mem.places}</b></div>
            <div><span class="eyebrow">Peers</span><b>${mem.peers}</b></div>
            <div><span class="eyebrow">Species</span><b>${mem.species}</b></div>
            <div><span class="eyebrow">Episodes</span><b>${mem.episodes}</b></div>
            <div><span class="eyebrow">Injections</span><b>${mem.context_injections}</b></div>
            <div><span class="eyebrow">Sleep sync</span><b>${mem.consolidations}</b></div>
          </div>
          ${bp?.enabled && bp.mean_pfc_weight !== undefined ? `<p class="mono muted mp-bio-foot">Mean PFC ${Math.round(bp.mean_pfc_weight * 100)}% · Amyg ${Math.round((bp.mean_g_amyg ?? 0) * 100)}% · Allostatic load ${(bp.mean_allostatic_load ?? 0).toFixed(2)}</p>` : ''}`);
      } else {
        morph(memory, '');
      }

      const cell = (label: string, v: string, title = '') => `<div${title ? ` title="${esc(title)}"` : ''}><span class="eyebrow">${label}</span><b>${v}</b></div>`;
      const rev = d.revalidated ?? 0;
      const single = d.singleOptions ?? 0;
      const modelApplied = Math.max(0, d.applied - single);
      morph(stats,
        cell('On D1', `${pop.controlled} / ${pop.living}`, 'Every living chimpanzee is controlled by D1 in lockstep')
        + cell('Waiting', String(d.waiting ?? 0), 'Living chimps waiting in the current lockstep pass')
        + cell('Latency', isReplay ? 'Replay' : (Number.isFinite(lat) ? `${Math.round(lat)} ms` : '—'), isReplay ? 'Pre-recorded v11-hc3 trace' : 'Median latency over the last 50 D1 calls')
        + cell('Calls', String(d.calls), 'Total D1 inference calls')
        + cell('Applied', String(modelApplied), `${Math.max(0, modelApplied - rev)} fresh · ${rev} revalidated`)
        + cell('Single option', String(single), 'Forced single-legal-option moves applied directly (no model call, no rules fallback)')
        + cell('Discarded', String(d.discarded), 'Stale, failed, or illegal answers not applied')
        + cell('v2 tokens', Number.isFinite(tok) ? String(tok) : '—', 'Mean chimp-v2 packet tokens per D1 request (cap 256)'));

      const livingIds = w.chimps.filter(c => c.alive).map(c => c.id);
      morph(roster, livingIds.length
        ? `<h3 class="eyebrow">Population on D1 <span class="muted">${livingIds.length} / ${livingIds.length}</span></h3><div class="ally-row">${livingIds.slice(0, 24).map(id => `<button class="pal" data-select="${id}">${icon('spark')}${esc(nameOf(w, id))}</button>`).join('')}${livingIds.length > 24 ? `<span class="muted">+${livingIds.length - 24}</span>` : ''}</div>`
        : '');
    },
  };
}
