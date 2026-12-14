import type { DriveReadout } from '../drive/app';
import type { DeciderView } from './contracts';
import { esc, formatRate, nameOf } from './format';
import type { World } from '../types';

// Population-wide lockstep telemetry formatters shared by the menu bar, time
// dropdown, model panel, and tests.

/** Whole percentages of three shares that add up to 100 (largest remainder), or null when empty. */
export function percents(s: { model: number; held: number; rules: number }): [number, number, number] | null {
  const v = [s.model, s.held, s.rules], sum = v[0] + v[1] + v[2];
  if (!(sum > 0)) return null;
  const raw = v.map(x => (x / sum) * 100), out = raw.map(Math.floor);
  let left = 100 - out.reduce((a, b) => a + b, 0);
  for (const i of raw.map((x, i) => ({ i, r: x - Math.floor(x) })).sort((a, b) => b.r - a.r || a.i - b.i).map(x => x.i)) {
    if (left <= 0) break;
    out[i]++;
    left--;
  }
  return [out[0], out[1], out[2]];
}

const mins = (m: number) => `${(Math.round(m * 100) / 100).toLocaleString('en-US')} min`;
const pct1 = (x: number) => `${(x * 100).toFixed(1)}%`;

/** Pass-progress threshold (ms) before the menu bar shows live pass counts ("Asking X of Y"). */
export const LONG_PASS_MS = 1500;

/** Formats live lockstep pass progress from DecisionController ("Asking X of Y chimps in pass"). */
export function passProgressText(d: DeciderView): string {
  const p = d.pass;
  if (!p || p.total <= 0) return '';
  const idx = Math.min(p.completed + 1, p.total);
  return `Asking ${idx} of ${p.total} chimp${p.total === 1 ? '' : 's'} in pass${p.askingName ? ` · ${p.askingName}` : ''}`;
}

/** Compact menu-bar achieved/pass slot for the unified population lockstep controller. */
export function lockstepSlot(
  d: DeciderView,
  playing: boolean,
  achieved: { rate: number | null; seconds: number } | null,
  blockedByModel: boolean,
  fallbackRateText: string,
  nowMs: number,
): { text: string; state: 'paused' | 'blocked' | 'ok' } {
  if (!playing) return { text: d.pausedReason || !d.ready ? 'Model paused' : 'Paused', state: 'paused' };
  const p = d.pass;
  if (p && p.total > 0 && (nowMs - p.startedAt >= LONG_PASS_MS || p.total >= 4)) {
    const idx = Math.min(p.completed + 1, p.total);
    return { text: `Asking ${idx} of ${p.total}`, state: 'blocked' };
  }
  if (blockedByModel) return { text: p && p.total > 0 ? `Asking ${Math.min(p.completed + 1, p.total)} of ${p.total}` : 'Waiting on model', state: 'blocked' };
  if (achieved && achieved.rate !== null) return { text: formatRate(achieved.rate), state: 'ok' };
  return { text: fallbackRateText, state: 'ok' };
}

/** Population control summary ("49 / 49 living chimps on model"). */
export function populationSummary(d: DeciderView, w: World): { controlled: number; living: number; text: string } {
  let living = 0, controlled = 0;
  for (const c of w.chimps) {
    if (!c.alive) continue;
    living++;
    if (c.controller === 'model') controlled++;
  }
  return { controlled, living, text: `${controlled} / ${living} on model` };
}

// --- DriveReadout helpers (used by headless/drive telemetry and tests) ---

export function chipText(r: DriveReadout): string {
  const p = percents(r.hour);
  return p ? `Model ${p[0]}% · held ${p[1]}% · ${r.onModel}/${r.living}` : `Model · ${r.onModel}/${r.living}`;
}

export function hourText(r: DriveReadout): string {
  const h = r.hour, of = h.ticks * 0.25;
  if (!h.ticks) return 'No simulated minute has run since this world opened.';
  return `Last simulated hour (${of < 60 ? `${of} of 60 min so far` : '60 min'}), animal-minutes: fresh model choices ${mins(h.model)} (${pct1(r.share.model)}), held intentions ${mins(h.held)} (${pct1(r.share.held)}), pre-model carryover ${mins(h.rules)} (${pct1(r.share.rules)}).`;
}

export function populationText(r: DriveReadout): string {
  return `${r.onModel} of ${r.living} living chimps on the model (all ages, lockstep).`;
}

export function adapterText(r: DriveReadout): string {
  const a = r.bound ?? r.serving;
  const who = a ? `Adapter ${a.adapter}, weights ${a.sha256.slice(0, 12)}${r.bound ? '' : ' (not yet bound to this world)'}` : 'No adapter yet';
  return `${who}${r.dry ? ' · DRY RUN: a fake scorer that holds no model' : ''} · ${r.result}.`;
}

export function achievedText(r: DriveReadout, playing: boolean): string {
  if (!playing) return 'paused';
  const a = r.achieved;
  return a.rate === null ? 'being measured' : `${formatRate(a.rate)} over the last ${a.seconds >= 59 ? 'minute' : `${Math.round(a.seconds)} s`} of play`;
}

export function achievedSlot(r: DriveReadout, playing: boolean, nowMs: number): { text: string; state: 'paused' | 'blocked' | 'drive' } {
  if (!playing) return { text: 'Paused', state: 'paused' };
  const q = r.queue;
  if (q.busy && q.passStarted > 0 && nowMs - q.passStarted >= LONG_PASS_MS) {
    return { text: q.worker ? 'Provider paused' : `Asking ${Math.max(1, q.passAsked)} of ${q.passWaiting}`, state: 'blocked' };
  }
  return { text: r.achieved.rate === null ? 'measuring' : formatRate(r.achieved.rate), state: 'drive' };
}

export function spanText(r: DriveReadout): string {
  const of = r.hour.ticks * 0.25;
  return of >= 60 || of === 0 ? 'last hour' : `last ${of} min`;
}

export function queueText(r: DriveReadout, w: World, playing: boolean): string {
  const q = r.queue;
  const now = q.busy && q.worker
    ? `paused waiting for the provider (${q.worker}); ${q.asking >= 0 ? nameOf(w, q.asking) : 'this chimp'} stays parked until the provider recovers`
    : q.busy
      ? `asking ${q.asking >= 0 ? nameOf(w, q.asking) : '…'}, chimp ${Math.max(1, q.passAsked)} of ${q.passWaiting} in this pass (call ${q.passCalls + 1})`
      : q.waiting ? `${q.waiting} chimp${q.waiting === 1 ? '' : 's'} waiting` : 'nobody waiting';
  const per = q.msPerCall !== null ? ` · ${(q.msPerCall / 1000).toFixed(2)} s a call` : '';
  const last = q.lastPass ? ` · last pass ${q.lastPass.asks} ask${q.lastPass.asks === 1 ? '' : 's'}, ${q.lastPass.calls} call${q.lastPass.calls === 1 ? '' : 's'} in ${(q.lastPass.ms / 1000).toFixed(1)} s` : '';
  return `Queue: ${now}${per}${last} · achieved ${achievedText(r, playing)} (lockstep).`;
}

export function driveBlock(r: DriveReadout, w: World, playing: boolean): string {
  return `<div class="drive-block">
    ${r.dry ? '<p class="drive-dry">Dry run: the answers come from a fake scorer that holds no model.</p>' : ''}
    ${r.problem ? `<p class="drive-problem">${esc(r.problem)}</p>` : ''}
    <p>${esc(hourText(r))}</p>
    <p>${esc(populationText(r))}${r.singleOptions ? ` ${r.singleOptions} forced single-legal-option move${r.singleOptions === 1 ? '' : 's'} applied directly.` : ''}</p>
    <p>${esc(queueText(r, w, playing))}</p>
    <p class="mono muted" title="${esc(r.resultLong)}">${esc(adapterText(r))}</p>
  </div>`;
}
