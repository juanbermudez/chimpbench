import type { Ctx } from './app';
import type { Chimp, SocialPercept, World } from '../types';
import type { DecisionTraceView } from './contracts';
import { icon } from './icons';
import { actionLabel, actionVerb, cap, esc, hhmm, pct, RELATION_LABEL, relationClass, stamp } from './format';
import { alphaBadge, bar, empty } from './parts';
import { belowTopNote, cardFromChimp, cardFromTrace, modelEngine, targetName, traceIsCurrent, type DecisionCard, type OptionRow } from './mind-card';

// Mind tab: makes every living chimp's d1-Omni-2B + LadybugDB v11 decisions visible,
// displaying choice probabilities, two-stage activity/target breakdown, LadybugDB
// memory notes, bio-plasticity readouts, local percepts, and trace history in both
// Live D1 and Recorded D1 Replay modes.

export { targetName };

export const tracesFor = (ctx: Ctx, id: number) => ctx.deps.decider.traces.filter(t => t.chimpId === id);

function pickLabel(world: World, tr: DecisionTraceView, i: number) {
  const o = tr.options[i]; if (!o) return '—';
  const tn = targetName(world, o, tr);
  return `${actionLabel(o.action)}${tn ? ` <i>→ ${esc(tn)}</i>` : ''}`;
}

const rowLabel = (r: OptionRow) => `${actionLabel(r.action)}${r.target ? ` <i>→ ${esc(r.target)}</i>` : ''}`;
const rowValue = (r: OptionRow, by: DecisionCard['by']) => by === 'probability' ? `${((r.probability ?? 0) * 100).toFixed(0)}%` : r.score.toFixed(2);

function decisionLine(card: DecisionCard): string {
  const alt = card.over.map(r => `<span class="dl-alt">${rowLabel(r)} <em class="mono">${rowValue(r, card.by)}</em></span>`).join('');
  const rest = (word: string) => `<span class="dl-rest"><span class="dl-over">${word}</span>${alt}</span>`;
  const head = card.pick ? `<span class="dl-main"><b class="dl-pick">${rowLabel(card.pick)}</b><em class="mono dl-val">${rowValue(card.pick, card.by)}</em></span>${alt ? rest(card.beaten ? 'sampled below' : 'over') : ''}`
    : card.waiting ? `<span class="dl-main"><b class="dl-pick">${esc(actionVerb(card.action))}</b></span>${rest('waiting on D1 · legal menu')}`
    : `<span class="dl-main"><b class="dl-pick">${esc(actionVerb(card.action))}</b></span>${card.offMenu ? '<span class="dl-rest"><span class="dl-over">not among the options weighed</span></span>' : ''}`;
  return `<p class="dline">${head}</p>${card.reason ? `<p class="dwhy">${esc(card.reason)}</p>` : ''}`;
}

function optionsList(card: DecisionCard): string {
  const model = card.by === 'probability';
  return `<div class="opts ${model ? 'by-model' : 'by-rules one'}" role="table" aria-label="Legal options weighed">
    <div class="opt head" role="row"><span role="columnheader">Option</span><span role="columnheader" title="Internal option salience weight, never sent to D1">Salience</span>${model ? '<span role="columnheader" title="d1-Omni-2B softmax probability over the score-blind legal menu">D1 Prob</span>' : ''}</div>
    ${card.options.map(r => `<div class="opt ${r.chosen ? 'chosen' : ''}" role="row">
        <span class="opt-name" role="cell"><span class="opt-marks">${r.chosen ? `<i class="mk-model" title="${card.kind === 'live' ? 'Under way' : model ? 'D1 pick' : 'Single legal option'}">●</i>` : ''}</span>${rowLabel(r)}</span>
        <span class="opt-val" role="cell">${bar(r.bar, 'rules')}<b class="mono">${r.score.toFixed(2)}</b></span>
        ${model ? `<span class="opt-val" role="cell">${bar(r.probability ?? 0, 'model')}<b class="mono">${((r.probability ?? 0) * 100).toFixed(0)}%</b></span>` : ''}
        ${r.reason ? `<span class="opt-why" role="cell">${esc(r.reason)}</span>` : ''}
      </div>`).join('')}
  </div>`;
}

function ladybugMemoryHtml(tr: DecisionTraceView): string {
  const mem = tr.memorySummary || tr.graphMem || '';
  const bio = tr.bioState;
  const stages = tr.stageCalls && tr.stageCalls.length > 1 ? tr.stageCalls : null;
  if (!mem && !bio && !stages) return '';
  return `<section class="d1-mem-box" aria-label="LadybugDB memory and D1 stages">
    ${stages ? `<div class="d1-stages"><span class="eyebrow">Two-stage D1 pick</span><ol>${stages.map(s => `<li><b>${s.stage === 'kind' ? 'Activity' : 'Target'}:</b> ${esc(s.label)} <span class="mono muted">${Math.round(s.probability * 100)}%</span></li>`).join('')}</ol></div>` : ''}
    ${mem ? `<div class="d1-mem-line"><span class="eyebrow">${icon('brain')}LadybugDB memory</span><p class="mono">${esc(mem)}</p></div>` : ''}
    ${bio ? `<div class="d1-bio-row mono muted"><span>PFC ${Math.round(bio.pfcWeight * 100)}%</span><span>Amyg ${Math.round(bio.gAmyg * 100)}%</span><span>Load ${bio.allostaticLoad.toFixed(2)}</span><span>DA ${bio.daPhasic >= 0 ? '+' : ''}${bio.daPhasic.toFixed(2)}</span></div>` : ''}
  </section>`;
}

function contextHtml(world: World, tr: DecisionTraceView): string {
  const cx = tr.context, f = cx.focal, e = cx.environment;
  const body: [string, number][] = [['Hunger', f.hunger], ['Thirst', f.thirst], ['Energy', f.energy], ['Social', f.social], ['Stress', f.stress], ['Health', f.health]];
  if (f.injury > 0.01) body.push(['Injury', f.injury]);
  const facts = [
    `${hhmm(e.hour)} · ${e.phase}`, `${cap(e.weather)}${e.rain > 0.03 ? ` ${pct(e.rain)}%` : ''}`, `${e.temperature.toFixed(0)} °C`, `fruit nearby ${pct(e.fruitNearby)}%`,
    `party ${e.partySize}${e.partyAdultMales ? ` (${e.partyAdultMales} ad. ♂)` : ''}`,
    ...(e.nearTerritoryEdge ? ['<b class="warn">near range edge</b>'] : []),
    ...(e.strangersSeen ? [`<b class="alert">${e.strangersSeen} strangers seen</b>`] : []),
    ...(e.strangersHeard ? [`<b class="alert">${e.strangersHeard} strangers heard</b>`] : []),
    ...(f.swelling > 0.5 ? [`swelling ${pct(f.swelling)}%`] : []), ...(f.carryingMeat > 0 ? ['holding meat'] : []), ...(f.hasDependentInfant ? ['dependent infant'] : []),
  ];
  return `<div class="ctx">
    <div class="ctx-sec"><h4 class="eyebrow">Body</h4><div class="ctx-body">${body.map(([l, v]) => `<span class="cb ${l === 'Stress' || l === 'Injury' ? 'neg' : ''}"><i>${l}</i>${bar(v)}<b class="mono">${pct(v)}</b></span>`).join('')}</div>
      <p class="ctx-line">${esc(f.name)} · ${f.isAlpha ? 'alpha' : f.rankOrder ? `rank ${f.rankOrder}/${f.rankOf}` : 'unranked'} · ${f.mood} · currently ${esc(f.currentAction)}</p></div>
    <div class="ctx-sec"><h4 class="eyebrow">Situation</h4><p class="facts">${facts.map(x => `<span>${x}</span>`).join('')}</p></div>
    ${cx.stimuli.length ? `<div class="ctx-sec stim"><h4 class="eyebrow">Perceived stimuli</h4><ul>${cx.stimuli.map(s => `<li>${icon('flask')}${esc(s)}</li>`).join('')}</ul></div>` : ''}
    <div class="ctx-sec"><h4 class="eyebrow">Nearby · ${cx.social.length} perceived</h4>${cx.social.length ? `<div class="near" role="table">${cx.social.map(s => `<button class="near-row" role="row" data-select="${s.id}" ${world.chimps.some(c => c.id === s.id) ? '' : 'disabled'}>
        <span class="nr-name" role="cell">${s.sex === 'male' ? '♂' : '♀'} ${esc(s.name)}${s.isAlpha ? alphaBadge() : ''}</span>
        <span role="cell"><span class="rel ${relationClass(s.relation)}">${RELATION_LABEL[s.relation]}</span></span>
        <span class="mono" role="cell">${s.rankOrder ? `#${s.rankOrder}` : '—'}</span>
        <span class="mono" role="cell">${s.distance < 10 ? s.distance.toFixed(1) : Math.round(s.distance)} m</span>
        <span class="nr-act" role="cell">${esc(s.action)}${s.injured ? ' · hurt' : ''}${s.hasMeat ? ' · meat' : ''}${s.swelling > 0.7 ? ' · swollen' : ''}</span>
      </button>`).join('')}</div>` : '<p class="subtle">No one in view.</p>'}</div>
    ${cx.recent.length ? `<div class="ctx-sec"><h4 class="eyebrow">Recent memories</h4><ol class="mem">${cx.recent.map(r => `<li>${esc(r)}</li>`).join('')}</ol></div>` : ''}
  </div>`;
}

const distText = (m: number) => `${m < 10 ? m.toFixed(1) : Math.round(m)} m`;

export function sawFacts(tr: DecisionTraceView): string[] {
  const cx = tr.context, e = cx.environment, f = cx.focal, facts: { s: number; t: string }[] = [];
  cx.stimuli.forEach((st, i) => facts.push({ s: 10 - i * 0.1, t: st }));
  if (e.strangersSeen) facts.push({ s: 9.5, t: `${e.strangersSeen} stranger${e.strangersSeen > 1 ? 's' : ''} seen` });
  if (e.strangersHeard) facts.push({ s: 9, t: `${e.strangersHeard} stranger${e.strangersHeard > 1 ? 's' : ''} heard` });
  const qual = (p: SocialPercept) => p.sex === 'female' && p.swelling > 0.7 ? 'swollen' : p.hasMeat ? 'meat-holding' : p.injured ? 'injured' : p.isAlpha ? 'alpha' : p.relation === 'community' ? '' : RELATION_LABEL[p.relation].toLowerCase();
  const person = (p: SocialPercept) => `${qual(p)} ${p.name} ${distText(p.distance)}`.trim();
  const seen = new Set<number>();
  for (const [idx, score] of [[tr.choiceIndex, 8], [tr.rulesIndex, 7.5]] as const) {
    const p = cx.social.find(x => x.id === tr.options[idx]?.targetId);
    if (p && !seen.has(p.id)) { seen.add(p.id); facts.push({ s: score, t: person(p) }); }
  }
  const close = [...cx.social].filter(p => !seen.has(p.id) && (p.relation === 'rival' || p.relation === 'stranger' || (p.sex === 'female' && p.swelling > 0.7)) && p.distance < 15).sort((a, b) => a.distance - b.distance)[0];
  if (close) facts.push({ s: 6.5, t: person(close) });
  if (e.nearTerritoryEdge) facts.push({ s: 6, t: 'at range edge' });
  if (f.injury > 0.2) facts.push({ s: 5.8, t: `own injury ${pct(f.injury)}` });
  if (f.hunger > 0.7) facts.push({ s: 5.5, t: `hungry ${pct(f.hunger)}` });
  if (f.thirst > 0.7) facts.push({ s: 5.4, t: `thirsty ${pct(f.thirst)}` });
  if (f.energy < 0.25) facts.push({ s: 5.3, t: `tired ${pct(f.energy)}` });
  if (f.carryingMeat > 0) facts.push({ s: 5, t: 'holding meat' });
  if (e.fruitNearby > 0.6) facts.push({ s: 4, t: `fruit nearby ${pct(e.fruitNearby)}%` });
  facts.push({ s: 3, t: `${e.weather === 'clear' ? (e.phase === 'night' ? 'night' : 'clear') : e.weather}${e.rain > 0.05 ? ` ${pct(e.rain)}%` : ''} ${hhmm(e.hour)}` });
  facts.push({ s: 2, t: `party of ${e.partySize}` });
  return facts.sort((a, b) => b.s - a.s).slice(0, 3).map(x => x.t);
}

function storyStrip(ctx: Ctx, tr: DecisionTraceView): string {
  const w = ctx.world(), single = tr.source === 'single-legal-option';
  const p = !single ? tr.probabilities[tr.choiceIndex] : undefined;
  const top = tr.options.map((o, i) => ({ o, v: !single && tr.probabilities.length === tr.options.length ? tr.probabilities[i] : o.score })).sort((a, b) => b.v - a.v).slice(0, 3).map(x => actionLabel(x.o.action).toLowerCase());
  const applied = single ? { cls: 'ok', head: 'Applied directly', sub: 'single legal option (no choice)' }
    : tr.applied ? (tr.note?.includes('applied to newer state') ? { cls: 'rev', head: 'Applied · revalidated', sub: tr.note } : { cls: 'ok', head: tr.provider === 'replay' ? 'Replayed deterministically' : 'Applied fresh', sub: tr.provider === 'replay' ? 'recorded v11-hc3 decision' : 'same state D1 saw' })
    : { cls: 'bad', head: 'Not applied', sub: tr.discardedReason || 'provider paused or stale' };
  const arrow = `<li class="st-arrow" aria-hidden="true">${icon('chevronR')}</li>`;
  return `<ol class="story" aria-label="Decision loop, step by step">
    <li class="st st-saw"><span class="st-k">Saw</span><span class="saw">${sawFacts(tr).map(f => `<b>${esc(f)}</b>`).join('')}</span></li>
    <li class="st"><span class="st-k">Options</span><b class="st-v">${tr.options.length}</b><span class="st-s">${esc(top.join(' · '))}</span></li>${arrow}
    <li class="st st-pick"><span class="st-k" title="${single ? 'Only one legal option existed' : esc(modelEngine(tr.model, tr.provider).label)}">${single ? 'Sole option' : tr.provider === 'replay' ? 'Replay pick' : 'D1 pick'}</span><b class="st-v">${pickLabel(w, tr, tr.choiceIndex)}${p !== undefined ? ` <em class="mono">${(p * 100).toFixed(0)}%</em>` : ''}</b><span class="st-s">${single ? 'no model call needed' : tr.provider === 'replay' ? 'v11-hc3 replay' : 'd1-Omni-2B + v11'}</span></li>${arrow}
    <li class="st st-app ${applied.cls}"><span class="st-k">Outcome</span><b class="st-v">${applied.head}</b><span class="st-s">${esc(applied.sub)}${!single && tr.provider !== 'replay' ? ` · ${Math.round(tr.latencyMs)} ms` : ''}</span></li>
  </ol>`;
}

const whoChip = (card: DecisionCard) => `<span class="who who-${card.engine.id}" title="${esc(card.engine.note)}">${card.engine.id === 'rules' ? icon('ladder') : card.engine.id === 'none' || card.engine.id === 'single-option' ? '' : icon('spark')}${esc(card.engine.label)}</span>`;

function bioTraceCard(tr: DecisionTraceView): string {
  const bt = tr.bioTrace;
  if (!bt) return '';
  const sb = bt.sBio ?? {};
  const num = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
  const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const fastBuf = num(sb.fastBufDays, 0);
  const cBuf = num(sb.cBuf, 0);
  const gutDensity = num(sb.gutDensity, 1.8);
  const affil = num(sb.affil ?? sb.affiliation, 0);
  const arousal = num(sb.arousal, 0);
  const latch = Boolean(sb.oestrusLatch);
  const allo = num(bt.allostaticLoad, 0);
  const pfc = num(bt.pfcWeight, 0.5);
  const amyg = num(bt.amygWeight, 0.5);
  const da = num(bt.daPhasic, 0);
  const meters: Array<{ label: string; fill: number; value: string; neg?: boolean }> = [
    { label: 'Fast Buffer', fill: clamp01((fastBuf + 0.25) / 1.5), value: `${fastBuf.toFixed(2)}d (c ${cBuf.toFixed(2)})` },
    { label: 'Gut Density', fill: clamp01(gutDensity / 2.5), value: `${gutDensity.toFixed(2)} kcal/g`, neg: gutDensity < 1.25 },
    { label: 'Affiliation (OT)', fill: clamp01(affil), value: `${pct(affil)}%` },
    { label: 'Arousal', fill: clamp01(arousal), value: `${pct(arousal)}%${latch ? ' · latch' : ''}`, neg: arousal > 0.5 },
    { label: 'Allostatic Load', fill: clamp01(allo), value: `${pct(allo)}%`, neg: allo > 0.3 },
    { label: 'dlPFC vs BLA', fill: clamp01(pfc / Math.max(1e-6, pfc + amyg)), value: `PFC ${pct(pfc)}% / BLA ${pct(amyg)}%` },
  ];
  const tags = bt.optionTags ? Object.entries(bt.optionTags).filter(([, v]) => Boolean(v)) : [];
  const budgetNote = bt.inputTokens !== undefined
    ? `${bt.inputTokens} tok · ${bt.memorySurvivedBudget === false ? 'trimmed' : 'mem intact'}`
    : '';
  return `<section class="bio-trace" aria-label="Bio-State and Symbolic Memory">
    <header class="bio-trace-head">
      <h4 class="eyebrow">Bio-State &amp; Symbolic Memory</h4>
      <span class="mono muted">${esc(bt.regime ?? 'calm_forage')} · attn:${esc(bt.attentionChannel ?? 'foraging')} · DA ${da >= 0 ? '+' : ''}${da.toFixed(2)}${budgetNote ? ` · ${esc(budgetNote)}` : ''}</span>
    </header>
    <div class="ctx-body">${meters.map(m => `<span class="cb ${m.neg ? 'neg' : ''}"><i>${esc(m.label)}</i>${bar(m.fill)}<b class="mono">${esc(m.value)}</b></span>`).join('')}</div>
    ${bt.graphMem ? `<p class="ctx-line mono"><b>graph_mem:</b> ${esc(bt.graphMem)}</p>` : ''}
    ${tags.length ? `<p class="facts">${tags.map(([k, v]) => `<span class="mono">${esc(k)}: ${esc(v)}</span>`).join('')}</p>` : ''}
  </section>`;
}

export function traceCard(ctx: Ctx, tr: DecisionTraceView, pinned: boolean, badge = ''): string {
  const w = ctx.world(), card = cardFromTrace(w, tr), single = tr.source === 'single-legal-option';
  return `<article class="trace ${pinned ? 'pinned' : ''}">
    <header class="trace-head"><h3 class="eyebrow">${pinned ? 'Pinned decision' : 'Latest decision'}</h3><b class="mono">${stamp(w, tr.time)}</b>${whoChip(card)}${badge}</header>
    ${decisionLine(card)}
    ${bioTraceCard(tr)}
    ${ladybugMemoryHtml(tr)}
    ${single ? `<p class="dnote">${esc(card.engine.note)}</p>` : ''}
    <h4 class="eyebrow opts-title ${single ? 'by-rules' : ''}">Legal options offered <span class="muted">${card.options.length} · <i class="mk-model">●</i> chosen</span></h4>
    ${optionsList(card)}
    ${storyStrip(ctx, tr)}
    <p class="trace-cost mono">${!single ? `${tr.provider === 'replay' ? 'replay' : `${Math.round(tr.latencyMs)} ms`} · ${tr.inputTokens} chimp-v2 tokens · ` : 'single legal option · '}${tr.options.length} option${tr.options.length === 1 ? '' : 's'} · v${tr.context.version}</p>
    <details class="ctx-wrap" data-keep="ctx"><summary>${icon('eye')}What ${esc(tr.chimpName)} perceived <span class="muted">the local percept sent to D1</span></summary>${contextHtml(w, tr)}</details>
  </article>`;
}

export function liveCard(ctx: Ctx, c: Chimp, badge = ''): string {
  const w = ctx.world(), d = ctx.deps.decider, card = cardFromChimp(w, c, modelEngine(d.model, d.provider));
  return `<article class="trace live">
    <header class="trace-head"><h3 class="eyebrow">Now</h3><b class="mono">since ${stamp(w, card.time)}</b>${whoChip(card)}${badge}</header>
    ${decisionLine(card)}
    ${card.beaten ? `<p class="dnote">${esc(belowTopNote(card))}</p>` : card.offMenu || card.waiting ? `<p class="dnote">${esc(card.engine.note)}</p>` : ''}
    ${card.options.length ? `<h4 class="eyebrow opts-title by-rules">${card.waiting ? 'Options on the table' : 'Options weighed'} <span class="muted">${card.options.length} at its last decision point${card.pick ? ' · <i class="mk-model">●</i> under way' : ''}</span></h4>
    ${optionsList(card)}` : '<p class="subtle">No options on record yet: waiting for the first decision point.</p>'}
  </article>`;
}

function shiftCard(ctx: Ctx, c: Chimp, traces: DecisionTraceView[]): string {
  const m = ctx.state.experiment; if (!m || m.chimpId !== c.id) return '';
  const w = ctx.world();
  const bi = m.beforeTraceId ? traces.findIndex(t => t.id === m.beforeTraceId) : -1;
  const before = bi >= 0 ? traces[bi] : undefined;
  const after = bi >= 0 ? traces[bi + 1] : traces.find(t => m.beforeTraceId ? t.time > m.time : t.time >= m.time);
  const lbl = (t?: DecisionTraceView) => t ? `${pickLabel(w, t, t.choiceIndex)}${t.probabilities[t.choiceIndex] !== undefined && t.source === 'model' ? ` <span class="mono">${(t.probabilities[t.choiceIndex] * 100).toFixed(0)}%</span>` : ''}` : '<span class="muted">no decision yet</span>';
  const changed = before && after && before.options[before.choiceIndex]?.action !== after.options[after.choiceIndex]?.action;
  return `<section class="shift ${after ? (changed ? 'changed' : 'held') : 'waiting'}" aria-live="polite">
    <header>${icon('flask')}<span><b>${esc(m.label)}</b><i class="mono">Fired ${stamp(w, m.time)}</i></span><button class="icon-btn sm" data-act="clear-exp" aria-label="Dismiss experiment card">${icon('close')}</button></header>
    <div class="shift-row"><div><span class="eyebrow">Before</span><b>${lbl(before)}</b></div><span class="shift-arrow">${icon('chevronR')}</span><div><span class="eyebrow">After</span><b>${after ? lbl(after) : '<span class="pulse">Awaiting the next decision point…</span>'}</b></div></div>
    ${after ? `<p class="subtle">${changed ? `The choice changed after the perturbation (${after.source === 'single-legal-option' ? 'single legal option' : 'D1'}).` : `Same choice after the perturbation (${after.source === 'single-legal-option' ? 'single legal option' : 'D1'}).`} Compare the percept below with the earlier trace in History.</p>` : ''}
  </section>`;
}

export function mindHtml(ctx: Ctx, c: Chimp): string {
  const w = ctx.world(), d = ctx.deps.decider;
  const traces = tracesFor(ctx, c.id);
  const pinned = ctx.state.pinnedTraceId ? traces.find(t => t.id === ctx.state.pinnedTraceId) : undefined;
  const latest = traces.at(-1), current = latest && (!c.alive || traceIsCurrent(w, c, latest)) ? latest : undefined;
  const shown = pinned ?? current;
  const inflight = d.inflightChimpId === c.id;
  const waiting = c.awaitingDecisionSince !== null && c.awaitingDecisionSince !== undefined;
  const paused = !d.ready || Boolean(d.pausedReason) || Boolean(d.replayFinished);
  const stateLabel = !c.alive ? 'deceased'
    : d.replayFinished ? 'replay ended'
    : paused ? (d.phase === 'loading' ? 'loading' : 'paused')
    : inflight ? '<span class="pulse">deciding</span>'
    : waiting ? '<span class="pulse">waiting</span>'
    : d.provider === 'replay' ? 'replay' : 'live D1';
  const badge = `<span class="mctl" title="Every living chimpanzee is controlled by d1-Omni-2B + LadybugDB v11 in lockstep"><span>D1 <i>· ${stateLabel}</i></span></span>`;
  return `<div class="mind">
    ${shiftCard(ctx, c, traces)}
    ${shown ? traceCard(ctx, shown, !!pinned, badge) : c.alive ? liveCard(ctx, c, badge) : `<header class="trace-head"><h3 class="eyebrow">Latest decision</h3><span class="muted">none</span>${badge}</header>${empty('No decision on record', `${esc(c.name)} has died; nothing is weighed any more.`, 'brain')}`}
    ${traces.length ? `<section class="history"><div class="sec-head"><h3 class="eyebrow">History <span class="muted">${traces.length} decision${traces.length === 1 ? '' : 's'}</span></h3>${pinned ? '<button class="link-btn" data-act="follow">Back to now</button>' : ''}</div>
      <ol>${[...traces].reverse().slice(0, 40).map(t => {
        const single = t.source === 'single-legal-option';
        return `<li><button class="h-row ${t === shown ? 'on' : ''}" data-trace="${esc(t.id)}" aria-pressed="${t === shown}">
          <span class="mono">${stamp(w, t.time).replace(/^D\d+ /, '')}</span>
          <span class="h-pick"><b>${esc(actionLabel(t.options[t.choiceIndex]?.action ?? 'rest'))}</b>${single ? '<i>single legal option</i>' : t.memorySummary ? `<i>${esc(t.memorySummary.slice(0, 38))}</i>` : ''}</span>
          <span class="h-flag ${t.applied ? 'same' : 'fb'}" title="${single ? 'Single legal option applied directly' : t.applied ? 'D1 choice applied' : esc(t.discardedReason || 'Not applied')}"></span>
          <span class="mono muted">${single ? '1 opt' : t.provider === 'replay' ? `${Math.round((t.probabilities[t.choiceIndex] ?? 0) * 100)}%` : `${Math.round(t.latencyMs)}ms`}</span></button></li>`;
      }).join('')}</ol></section>` : ''}
    <p class="honest">Every living chimpanzee decides through d1-Omni-2B + LadybugDB v11 in pure population lockstep (zero rules fallback). Probabilities are D1 softmax scores over the score-blind legal menu; forced single-legal-option moves are applied directly.</p>
  </div>`;
}

export function mindKey(ctx: Ctx, c: Chimp): string {
  const d = ctx.deps.decider, traces = tracesFor(ctx, c.id), last = traces.at(-1), w = ctx.world();
  return [
    c.id, c.controller, c.alive, d.provider, d.ready, d.phase, d.pausedReason, d.replayFinished, traces.length, last?.id, last?.applied, last?.memorySummary,
    ctx.state.pinnedTraceId, ctx.state.experiment?.time, c.awaitingDecisionSince === null ? '-' : Math.floor((w.time - c.awaitingDecisionSince) * 60),
    d.inflightChimpId === c.id, c.decisionVersion, c.action, c.targetId, c.reason, c.candidates?.length ?? 0, c.candidates?.[0]?.score ?? '', c.decisionSource,
  ].join('|');
}
