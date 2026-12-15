// DOM label overlay: name, community colour chip, rank badge ("α" replaces a
// 3D crown, "#3"), and — only for the focal animal's party and the hovered
// animal — the current action and call. Model-controlled (GLiNER) animals get
// a gold spark icon, and their label pulses gold when a model decision lands. Party banners mark
// each fission-fusion party in the RTS view. Labels avoid UI panels marked
// [data-occluder] and are decluttered by priority.
// Stage W4: the selected animal's label carries a second line, the simulation's own reason sentence for the act
// (Chimp.reason; the other labels stay one line). An act the simulation has begun and the drawn body has not
// (creatures/drawn.ts: bodies are drawn two ticks behind) reads "about to travel" in its own style until the body
// starts it. The wording and the style are interface conventions, not observations.
// Stage W6: an animal on its way to a stationary act is named for what its body does until it is there ("walking to
// drink", "climbing to feed", "coming down to drink", "going to groom" when it pauses on the way), in the same style.
// Stage W10 (field map only; the 160 m map keeps its banners): a banner says what its party is doing instead of
// repeating the community's name, which its colour already gives: an activity glyph, the size, the activity and, when
// the party feeds in a tree, the species ("3 · FEEDING · FICUS MUCUSO"); a spark when a member is driven by the
// decision model and a sound glyph for a few seconds after its members heard a call. The selected animal's tag is
// placed before the banners and drawn above them, and a banner that would cover it moves below its party or is
// dropped. On the map (overview) a banner sits above its party's marker instead of on it. Interface conventions.
// (Merge of W6 and W10: a banner speaks for the simulation's party, as the map marker and the range-map card do
// (party-map.ts reads Chimp.action); a name tag speaks for the drawn body (drawn.ts). For the two ticks the body
// trails the simulation, and while members walk up to a crown, a banner can so read "FEEDING" over tags that read
// "about to forage" or "walking to feed".)
import * as THREE from 'three';
import type { Action, CallKind, Chimp, World } from '../../types';
import type { Anim, CreatureFrame } from '../creatures';
import type { PartyView } from './social';
import { inLabelBox } from './pick';
import { WAY_WORDS, Way, wayVerb } from './drawn';
import { overviewWeight, partyMarkerPx } from '../env/field';
import { ACTIVITY_NAMES, ACT_FEEDING, HEARD_SHOW_S, createSummary, summarizeParty, treeOf } from '../env/party-map';
import { arrivalDelay, createCallLog, logSlot, noteCalls } from '../callreach';

const MAX_LABELS = 40;
const MAX_BANNERS = 12;
const FALLBACK_ACT: readonly [string, Cat, string] = ['—', 'rest', '—'];
const RANK_STR: string[] = [''];
for (let i = 1; i <= 256; i++) RANK_STR.push(`#${i}`);
const PX_MIN = -400, PX_MAX = 4400; // -200.0 px .. +2200.0 px in 0.5 px steps (pre-populated once -> 0 runtime string allocs; GP-1)
const PX_CACHE = new Array<string>(PX_MAX - PX_MIN + 1);
for (let k = PX_MIN; k <= PX_MAX; k++) PX_CACHE[k - PX_MIN] = `${(k * 0.5).toFixed(1)}px`;
function pxStrHalf(ih: number): string {
  if (ih >= PX_MIN && ih <= PX_MAX) return PX_CACHE[ih - PX_MIN];
  return `${(ih * 0.5).toFixed(1)}px`;
}
const KIND_TEXT: Record<string, string> = { foraging: 'foraging party', patrol: 'patrol', hunting: 'hunting party', nesting: 'nesting party', consort: 'consortship', social: 'social party', traveling: 'travelling party' };
/** A patrol's published leg (Party.patrolPhase), shown in its banner. */
const PHASE_TEXT: Record<string, string> = { out: 'patrol, silent', listen: 'patrol, listening', incursion: 'patrol, in neighbour range', return: 'patrol, heading home' };
type Cat = 'aff' | 'agon' | 'food' | 'move' | 'rest' | 'vocal' | 'repro' | 'dead';
// Per action: the verb while the body does it, its category, and the verb after "about to".
const ACTION: Record<Action, [string, Cat, string]> = {
  rest: ['resting', 'rest', 'rest'], forage: ['foraging', 'food', 'forage'], drink: ['drinking', 'food', 'drink'], travel: ['travelling', 'move', 'travel'], groom: ['grooming', 'aff', 'groom'],
  play: ['playing', 'aff', 'play'], follow: ['following', 'move', 'follow'], climb: ['climbing', 'move', 'climb'], patrol: ['patrolling', 'agon', 'patrol'], display: ['displaying', 'agon', 'display'],
  flee: ['fleeing', 'agon', 'flee'], hunt: ['hunting', 'food', 'hunt'], mate: ['mating', 'repro', 'mate'], nurse: ['nursing', 'aff', 'nurse'], dead: ['dead', 'dead', 'dead'], nest: ['nesting', 'rest', 'nest'],
  'pant-grunt': ['pant-grunting', 'agon', 'pant-grunt'], charge: ['charging', 'agon', 'charge'], attack: ['attacking', 'agon', 'attack'], submit: ['submitting', 'agon', 'submit'],
  reconcile: ['reconciling', 'aff', 'reconcile'], console: ['consoling', 'aff', 'console'], share: ['sharing meat', 'food', 'share meat'], beg: ['begging', 'food', 'beg'], guard: ['mate-guarding', 'repro', 'mate-guard'],
  consort: ['consorting', 'repro', 'consort'], shelter: ['sheltering', 'rest', 'shelter'], call: ['calling', 'vocal', 'call'], transfer: ['transferring', 'move', 'transfer'], alarm: ['alarm', 'vocal', 'give the alarm'],
};
// Minimal 12px glyphs per category.
const CAT_ICON: Record<Cat, string> = {
  aff: '<path d="M6 10.2 2.3 6.6a2.2 2.2 0 0 1 3.1-3.1L6 4.1l.6-.6a2.2 2.2 0 0 1 3.1 3.1Z"/>',
  agon: '<path d="M6.8 1 3 6.6h2.6L5 11l4-5.8H6.4Z"/>',
  food: '<circle cx="6" cy="7" r="3.4"/><path d="M6 3.6c0-1.2.6-2 1.8-2.4" stroke-width="1.2" fill="none"/>',
  move: '<path d="M2 6h6.2M6 3l3 3-3 3" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  rest: '<path d="M9.6 7.6A4 4 0 1 1 4.4 2.4a3.2 3.2 0 0 0 5.2 5.2Z"/>',
  vocal: '<path d="M2 4.5h2L6.6 2v8L4 7.5H2Z"/><path d="M8.4 4a2.6 2.6 0 0 1 0 4" stroke-width="1.2" fill="none"/>',
  repro: '<circle cx="6" cy="6" r="3"/>',
  dead: '<path d="M3 6h6" stroke-width="1.6"/>',
};
// Stage W10: the banner's glyph per map activity (party-map.ts ACT_* order), the name tags' own glyphs.
const ACTIVITY_CAT: Cat[] = ['food', 'move', 'rest', 'aff', 'agon'];
/** Party kinds the simulation names more exactly than the five activities do. */
const KIND_WORD: Record<string, string> = { hunting: 'hunting', nesting: 'nesting', consort: 'consortship' };
/** Height (m) of the map's party markers above the ground: the canopy top plus 4 m is 19 to 26 m up on the field map
 * (render/env/overview.ts); the banner is offset by the marker's own size, so a few metres do not matter. */
const MAP_LIFT_M = 22;
/** Frame height (m) above which only the selected animal's party keeps its banner: with kilometres in view the banners
 * would cover the markers, which say the same in glyphs (design assumption). */
const BANNER_MAX_FRAME_M = 2600;
const CALL_TEXT: Record<CallKind, string> = { 'pant-hoot': 'pant-hoot', 'pant-grunt': 'pant-grunt', scream: 'scream', 'food-grunt': 'food grunt', bark: 'bark', 'alarm-hoo': 'alarm hoo', drum: 'drumming', whimper: 'whimper', laugh: 'laughing', 'travel-hoo': 'travel hoo', cough: 'coughing' };
const ACT_HTML: Record<string, string> = {};
for (const k in ACTION) { const info = ACTION[k as Action]; ACT_HTML[k] = `<svg viewBox="0 0 12 12">${CAT_ICON[info[1]]}</svg><span>${info[0]}</span>`; }
const FALLBACK_ACT_HTML = `<svg viewBox="0 0 12 12">${CAT_ICON[FALLBACK_ACT[1]]}</svg><span>${FALLBACK_ACT[0]}</span>`;
const VOC_HTML: Record<string, string> = {};
for (const k in CALL_TEXT) VOC_HTML[k] = `<svg viewBox="0 0 12 12" fill="none" stroke-width="1.3" stroke-linecap="round"><path d="M3 4.5v3M5.5 3v6M8 2v8M10.5 4v4"/></svg>${CALL_TEXT[k as CallKind]}`;

// Neutral near-black chrome matching the app's UI tokens (src/style.css :root): surfaces #141416/#18181b, hairline
// borders in white at 7–18%, text #ececee / #b8b8bd / #85858b, and the gold accent #e2bf79 only for the focal
// animal, model-controlled animals and the alpha. Action categories are told apart by glyph, not by colour.
const STYLE = `
@property --crl-scale{syntax:"<number>";inherits:false;initial-value:1}
.crl-root{position:absolute;inset:0;pointer-events:none;overflow:hidden;z-index:3;contain:strict}
.crl{position:absolute;left:0;top:0;display:flex;align-items:center;gap:5px;padding:2px 7px 2px 5px;border-radius:6px;
  background:rgba(20,20,22,.9);color:#ececee;border:1px solid rgba(255,255,255,.09);box-shadow:0 1px 3px rgba(0,0,0,.45);
  font:500 11px/1.25 var(--font-ui,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif);white-space:nowrap;will-change:transform,opacity;transition:opacity var(--dur-1,.12s),border-color var(--dur-1,.12s),box-shadow var(--dur-1,.12s),
  translate var(--dur-1,.12s) ease-out,--crl-scale var(--dur-1,.12s) ease-out}
.crl.sel{border-color:rgba(226,191,121,.36)}
.crl.hov{background:rgba(36,36,40,.97);border-color:rgba(255,255,255,.56);box-shadow:0 2px 5px #0008,0 0 6px #ffffff24;z-index:1}
@media(prefers-reduced-motion:no-preference){.crl.hov{translate:0 -2px;--crl-scale:1.025}}
.crl.sel.hov{border-color:rgba(226,191,121,.62)}
.crl.pulse{animation:crl-pulse 1.1s ease-out}
@keyframes crl-pulse{from{border-color:#e2bf79;background:rgba(64,53,31,.95)}}
.crl-chip{width:7px;height:7px;border-radius:50%;flex:none}
.crl-name{font-weight:600;letter-spacing:0}
.crl-rank{font:600 10px/1 var(--font-ui,ui-sans-serif,system-ui,sans-serif);font-variant-numeric:tabular-nums;padding:2px 4px;border-radius:4px;background:rgba(255,255,255,.1);color:#b8b8bd}
.crl-rank.alpha{background:#e2bf79;color:#17140e}
.crl-ai{display:none;width:9px;height:9px;flex:none;fill:#e2bf79}
.crl.model .crl-ai{display:block}
.crl-act{display:flex;align-items:center;gap:3px;color:#b8b8bd;font-size:10.5px}
.crl-act:empty,.crl-voc:empty{display:none}
.crl-act svg,.crl-voc svg{width:11px;height:11px;flex:none}
.crl-act svg{fill:currentColor;stroke:currentColor}
.crl-act.soon{font-style:italic;color:#ececee}
.crl-act.soon svg{opacity:.45}
.crl-act.soon span{padding-bottom:1px;border-bottom:1px dashed rgba(255,255,255,.5)}
.crl-act.soon i{color:#97979c}
/* The reason line: one element, moved into the selected animal's label, which then wraps it onto a second line. Zero
   width with a 100% minimum: it adds nothing to the label's own width and then fills it, so the label stays as wide as
   its first line (at least 216 px) and the sentence wraps inside it, at most three lines. */
.crl.why{flex-wrap:wrap;row-gap:1px;min-width:216px}
.crl-why{flex:0 0 auto;width:0;min-width:100%;box-sizing:border-box;max-height:3.9em;overflow:hidden;padding:0 0 1px 12px;margin-right:-5px;white-space:normal;
  font-size:10.5px;line-height:1.3;font-weight:400;color:#b8b8bd}
.crl-voc{display:flex;align-items:center;gap:3px;color:#97979c;font-size:10.5px;font-style:italic}
.crl-voc svg{stroke:currentColor}
.crl::after{content:"";position:absolute;left:50%;bottom:-4px;width:6px;height:6px;margin-left:-3px;transform:rotate(45deg);background:inherit;border-right:1px solid rgba(255,255,255,.09);border-bottom:1px solid rgba(255,255,255,.09)}
.crl-ban{position:absolute;left:0;top:0;display:flex;align-items:center;gap:6px;padding:2px 8px 2px 6px;border-radius:4px;
  font:600 10px/1.3 var(--font-ui,ui-sans-serif,system-ui,sans-serif);letter-spacing:.05em;text-transform:uppercase;color:#141416;white-space:nowrap;
  box-shadow:0 1px 3px rgba(0,0,0,.4);will-change:transform,opacity;transition:opacity .25s}
.crl-ban b{font-weight:700}
.crl-ban span{opacity:.72;font-weight:600}
.crl-ban svg{width:11px;height:11px;flex:none;fill:currentColor;stroke:currentColor}
.crl-ban .crl-ban-ai{width:9px;height:9px;stroke:none}
.crl-ban .crl-ban-heard{display:none;fill:none;margin-left:-1px}
.crl-ban.heard .crl-ban-heard{display:block}
.crl-ban.w10{gap:5px;padding:2px 7px 2px 5px}
.crl-root.w10 .crl.sel{z-index:2}
`;

interface Slot {
  el: HTMLDivElement; chip: HTMLSpanElement; name: HTMLSpanElement; rank: HTMLSpanElement; act: HTMLSpanElement; voc: HTMLSpanElement;
  used: boolean; visible: boolean; pulseAt: number; width: number; h: number; hov: boolean;
  // Last written content and style, so unchanged labels cost no DOM writes (and no style invalidation).
  id: number; name$: string; color: string; rank$: string; act$: string; vocal: string; sel: boolean; model: boolean; tx: number; ty: number; op: number;
  /** drawn.ts Way of the act shown (0: the plain verb). */
  way: number;
}
interface Banner {
  el: HTMLDivElement; key: string; visible: boolean; width: number; tx: number; ty: number; op: number;
  // Stage W10 (field map): what the banner shows, compared field by field so an unchanged banner builds no string.
  heard: boolean; pid: number; count: number; color: string; word: string; tree: number; act: number; model: boolean;
}
type Rect = { x0: number; y0: number; x1: number; y1: number };
/** Constant inline transform; per-frame positions arrive as --lx/--ly (see place()). */
const LABEL_TRANSFORM = 'translate3d(var(--lx,0px),var(--ly,0px),0) translate(-50%,-100%)';
const AI_ICON = '<svg class="crl-ai" viewBox="0 0 10 10"><path d="M5 0l1.2 3.8L10 5 6.2 6.2 5 10 3.8 6.2 0 5l3.8-1.2Z"/></svg>';

export function createLabels(container: HTMLElement) {
  if (!document.getElementById('crl-style')) {
    const style = document.createElement('style');
    style.id = 'crl-style'; style.textContent = STYLE;
    document.head.appendChild(style);
  } else document.getElementById('crl-style')!.textContent = STYLE;
  if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
  const root = document.createElement('div');
  root.className = 'crl-root';
  root.setAttribute('aria-hidden', 'true');
  container.appendChild(root);
  const slots: Slot[] = [];
  for (let i = 0; i < MAX_LABELS; i++) {
    const el = document.createElement('div');
    el.className = 'crl'; el.style.opacity = '0'; el.style.display = 'none';
    el.style.transform = LABEL_TRANSFORM + ' scale(var(--crl-scale,1))';
    const chip = document.createElement('span'); chip.className = 'crl-chip';
    const name = document.createElement('span'); name.className = 'crl-name';
    const rank = document.createElement('span'); rank.className = 'crl-rank';
    const act = document.createElement('span'); act.className = 'crl-act';
    const voc = document.createElement('span'); voc.className = 'crl-voc';
    el.insertAdjacentHTML('beforeend', AI_ICON);
    el.append(chip, name, rank, act, voc);
    root.appendChild(el);
    slots.push({ el, chip, name, rank, act, voc, used: false, visible: false, pulseAt: -99, width: 0, h: 20, hov: false,
      id: -1, name$: '', color: '', rank$: '', act$: '', vocal: '', sel: false, model: false, tx: -999999, ty: -999999, op: -1, way: 0 });
  }
  // The selected animal's reason line (stage W4): one element for the whole overlay, attached to whichever label is the
  // selected animal's, so the other labels keep their six children and their per-frame style cost. Its text is
  // rewritten at most four times a second: at watching speeds decisions are seconds apart and it is immediate, at
  // 1 day/s the sentence would change every frame, unreadably, and each change is a layout.
  const whyEl = document.createElement('div'); whyEl.className = 'crl-why';
  let whyOwner: Slot | null = null, why$ = '';
  const WHY_EVERY = 0.25;
  const banners: Banner[] = [];
  for (let i = 0; i < MAX_BANNERS; i++) {
    const el = document.createElement('div');
    el.className = 'crl-ban'; el.style.display = 'none'; el.style.transform = LABEL_TRANSFORM;
    root.appendChild(el);
    banners.push({ el, key: '', visible: false, width: 0, tx: -999999, ty: -999999, op: -1, heard: false, pid: -1, count: 0, color: '', word: '', tree: -1, act: -1, model: false });
  }
  // Label widths arrive from a ResizeObserver after layout (no forced synchronous layout in the frame).
  const sized = new Map<Element, Slot | Banner>();
  const plainWidths = new Map<number, number>(), detailWidths = new Map<number, number>();
  const sizeObserver = new ResizeObserver(entries => {
    for (const entry of entries) {
      const t = sized.get(entry.target);
      const width = entry.borderBoxSize?.[0]?.inlineSize ?? (entry.target as HTMLElement).offsetWidth;
      if (!t || !(width > 0)) continue;
      t.width = width;
      if ('id' in t && t.id >= 0 && !t.sel) (t.act$ ? detailWidths : plainWidths).set(t.id, width);
      const height = entry.borderBoxSize?.[0]?.blockSize ?? (entry.target as HTMLElement).offsetHeight;
      if (!('key' in t) && height > 0) t.h = height;
      if ('key' in t && t.key) { if (bannerWidth.size > 256) bannerWidth.clear(); bannerWidth.set(t.key, width); }
    }
  });
  for (const t of [...slots, ...banners]) { sized.set(t.el, t); sizeObserver.observe(t.el); }
  // Container origin for pointer hover, refreshed on resize and scroll rather than read on every pointer move.
  // Mutable numeric closure state in a Float64Array (0:originX, 1:originY, 2:mouseX, 3:mouseY, 4:occAt, 5:occTimer, 6:whyAt, 7:rectN)
  // so writes never allocate heap numbers (gate GP-1).
  const ST = new Float64Array(8);
  ST[2] = -1e4; ST[3] = -1e4; ST[4] = -1; ST[6] = -1e9;
  const readOrigin = () => { const r = container.getBoundingClientRect(); ST[0] = r.left; ST[1] = r.top; };
  const originObserver = new ResizeObserver(readOrigin);
  originObserver.observe(container);
  window.addEventListener('scroll', readOrigin, { passive: true, capture: true });
  const onMove = (e: PointerEvent) => { ST[2] = e.clientX - ST[0]; ST[3] = e.clientY - ST[1]; };
  const onLeave = () => { ST[2] = ST[3] = -1e4; };
  container.addEventListener('pointermove', onMove);
  container.addEventListener('pointerleave', onLeave);
  const PV = new THREE.Matrix4();
  // Pools reused every frame: flat typed arrays so per-frame candidate & rect updates never box floats (GP-1).
  const candA = new Array<Anim>(160);
  const candF = new Float64Array(160 * 4); // [x, y, pri, d]
  const candDet = new Uint8Array(160);
  const candOrd = new Int32Array(160);
  const rectF = new Float64Array(256 * 4); // [x0, y0, x1, y1]
  const placedIdx = new Int32Array(64);
  const chosenIdx = new Int32Array(40);
  const slotByAnim = new Array<Slot | null>(160).fill(null);
  const slotOf = (a: Anim): Slot | null => { const s = slotByAnim[a.slot]; return s && s.id === a.id ? s : null; };
  const bannerWidth = new Map<string, number>();
  // UI panels that labels must avoid (the UI marks them with data-occluder), re-read every ~250 ms in a task
  // after the frame, when layout is clean, instead of forcing a layout inside the animation frame.
  const occluders: Rect[] = [];
  const occPool: Rect[] = [];
  const readOccTask = () => {
    ST[5] = 0;
    const els = document.querySelectorAll('[data-occluder]');
    occluders.length = 0;
    if (els.length === 0) return;
    const base = container.getBoundingClientRect();
    let n = 0;
    for (let i = 0; i < els.length; i++) {
      const r = (els[i] as HTMLElement).getBoundingClientRect();
      if (r.width < 1 || r.height < 1) continue;
      const o = occPool[n] ?? (occPool[n] = { x0: 0, y0: 0, x1: 0, y1: 0 });
      o.x0 = r.left - base.left - 4; o.y0 = r.top - base.top - 4; o.x1 = r.right - base.left + 4; o.y1 = r.bottom - base.top + 4;
      occluders.push(o);
      n++;
    }
  };
  const hitsOcc = (ro: number, len: number) => {
    const x0 = rectF[ro], y0 = rectF[ro + 1], x1 = rectF[ro + 2], y1 = rectF[ro + 3];
    for (let i = 0; i < len; i++) { const p = occluders[i]; if (x0 < p.x1 && x1 > p.x0 && y0 < p.y1 && y1 > p.y0) return true; }
    return false;
  };
  const hitsPlaced = (ro: number, len: number) => {
    const x0 = rectF[ro], y0 = rectF[ro + 1], x1 = rectF[ro + 2], y1 = rectF[ro + 3];
    for (let i = 0; i < len; i++) { const po = placedIdx[i]; if (x0 < rectF[po + 2] && x1 > rectF[po] && y0 < rectF[po + 3] && y1 > rectF[po + 1]) return true; }
    return false;
  };
  const PLACE_IN = new Float64Array(2);
  function placeAt(t: { el: HTMLDivElement; tx: number; ty: number; op: number }, opPct: number) {
    const ix = Math.round(PLACE_IN[0] * 2) | 0, iy = Math.round(PLACE_IN[1] * 2) | 0;
    if (ix !== t.tx) { t.tx = ix; t.el.style.setProperty('--lx', pxStrHalf(ix)); }
    if (iy !== t.ty) { t.ty = iy; t.el.style.setProperty('--ly', pxStrHalf(iy)); }
    if (opPct !== t.op) {
      t.op = opPct;
      t.el.style.opacity = opPct === 100 ? '1' : opPct === 86 ? '0.86' : opPct === 92 ? '0.92' : opPct === 35 ? '0.35' : '0.3';
    }
  }

  // Stage W10: what each banner's party is doing (party-map.ts), and which parties have just heard a call: a small log
  // of the calls seen and, per party id, the real time the call's arc reached it. Nothing is allocated per frame.
  const SUM = createSummary(), members: Chimp[] = [];
  const callLog = createCallLog(16), partyHeard = new Map<number, number>();
  let rootW10 = false;
  function partyOf(world: World, p: PartyView): World['parties'][number] | undefined {
    const ps = world.parties;
    for (let i = 0; i < ps.length; i++) if (ps[i].id === p.id && ps[i].troopId === p.troopId) return ps[i];
    return undefined;
  }
  /** Notes new calls: a party with a member inside a call's radius has heard it once the arc gets there. */
  function noteHeardParties(world: World, parties: PartyView[], anims: Map<number, Anim>, now: number) {
    const added = noteCalls(callLog, world.calls, world.time, now);
    for (let k = 0; k < added; k++) {
      const s = logSlot(callLog, k), r = callLog.radius[s];
      for (const p of parties) {
        const q = partyOf(world, p);
        if (!q) continue;
        let near = Infinity;
        for (let j = 0; j < q.members.length; j++) {
          const c = q.members[j] === callLog.caller[s] ? undefined : anims.get(q.members[j])?.chimp;
          if (c && c.alive) near = Math.min(near, Math.hypot(c.position[0] - callLog.x[s], c.position[2] - callLog.z[s]));
        }
        if (near <= r) partyHeard.set(p.id, now + arrivalDelay(near, r));
      }
    }
    if (partyHeard.size > 96) partyHeard.clear();
  }
  const SOUND_ICON = '<svg class="crl-ban-heard" viewBox="0 0 12 12" stroke-width="1.4" stroke-linecap="round"><path d="M3 4.5v3M5.5 3v6M8 2v8M10.5 4v4"/></svg>';

  /** way (stages W4 and W6, optional): how an animal's drawn body stands to an act the simulation has begun and the body
   * has not (drawn.ts Way: 0 it is in the act, 1 not set off, 2 to 5 on its way). */
  function update(frame: CreatureFrame, animList: Anim[], anims: Map<number, Anim>, world: World, camera: THREE.Camera, parties: PartyView[], pulse: (id: number, t: number) => number, way?: (a: Anim) => number) {
    // No layout reads in the frame: the viewport size comes with the frame, widths from the ResizeObserver.
    const w = frame.viewW ?? 1440, h = frame.viewH ?? 800, now = frame.elapsed;
    if (!((now - ST[4] < 0.25 && ST[4] >= 0) || ST[5])) {
      ST[4] = now;
      const hasOcc = typeof document.querySelector === 'function'
        ? document.querySelector('[data-occluder]') !== null
        : document.body.children.length > 0 && document.querySelectorAll('[data-occluder]').length > 0;
      if (!hasOcc) occluders.length = 0;
      else ST[5] = window.setTimeout(readOccTask, 0);
    }
    let placedLen = 0, rectN = 0;
    const occLen = occluders.length;
    const focal = frame.selectedId != null ? anims.get(frame.selectedId) : undefined;
    const fieldMap = world.size > 1000;
    if (fieldMap !== rootW10) { rootW10 = fieldMap; root.classList.toggle('w10', fieldMap); }
    const cam = camera as THREE.OrthographicCamera;
    const mapW = fieldMap && cam.isOrthographicCamera ? overviewWeight((cam.top - cam.bottom) / cam.zoom, false) : 0;
    let focalPx = 14;
    if (mapW > 0 && focal) {
      const wps = world.parties;
      for (let i = 0; i < wps.length; i++) {
        const q = wps[i];
        if (q.id === focal.chimp.partyId && q.troopId === focal.chimp.troopId) { focalPx = partyMarkerPx(q.members.length) + 4; break; }
      }
    }
    PV.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const pe = PV.elements;
    const e0 = pe[0], e1 = pe[1], e2 = pe[2], e3 = pe[3], e4 = pe[4], e5 = pe[5], e6 = pe[6], e7 = pe[7];
    const e8 = pe[8], e9 = pe[9], e10 = pe[10], e11 = pe[11], e12 = pe[12], e13 = pe[13], e14 = pe[14], e15 = pe[15];
    if (fieldMap && focal && focal.visible && focal.fade <= 0.6) {
      const fx = focal.head.x, fy = focal.top + 0.18 * focal.morph.size + MAP_LIFT_M * mapW, fz = focal.head.z;
      const iw = 1 / (e3 * fx + e7 * fy + e11 * fz + e15);
      const vx = (e0 * fx + e4 * fy + e8 * fz + e12) * iw, vy = (e1 * fx + e5 * fy + e9 * fz + e13) * iw, vz = (e2 * fx + e6 * fy + e10 * fz + e14) * iw;
      if (vz <= 1 && vx >= -1.1 && vx <= 1.1 && vy >= -1.1 && vy <= 1.1) {
        const x = (vx * 0.5 + 0.5) * w, y = (-vy * 0.5 + 0.5) * h - mapW * focalPx, prev = slotOf(focal);
        const bw = prev && prev.width ? prev.width : 216, bh = prev && prev.h > 19 ? prev.h : 19;
        const ro = rectN * 4;
        rectN++; rectF[ro] = x - bw / 2; rectF[ro + 1] = y - bh - 8; rectF[ro + 2] = x + bw / 2; rectF[ro + 3] = y;
        if (!hitsOcc(ro, occLen)) placedIdx[placedLen++] = ro;
      }
    }
    if (fieldMap && !frame.closeView) noteHeardParties(world, parties, anims, now);
    const modelOn = world.modelPolicy.mode !== 'off';
    const farMap = fieldMap && cam.isOrthographicCamera && (cam.top - cam.bottom) / cam.zoom > BANNER_MAX_FRAME_M;
    let bi = 0;
    if (!frame.closeView) for (let pi = 0; pi < parties.length; pi++) {
      const p = parties[pi];
      if (bi >= banners.length) break;
      if (farMap && !(focal && focal.chimp.partyId === p.id && focal.chimp.troopId === p.troopId)) continue;
      const px = p.x, py = p.y + 1.5 + MAP_LIFT_M * mapW, pz = p.z - p.r * (1 - mapW);
      const iw = 1 / (e3 * px + e7 * py + e11 * pz + e15);
      const vx = (e0 * px + e4 * py + e8 * pz + e12) * iw, vy = (e1 * px + e5 * py + e9 * pz + e13) * iw, vz = (e2 * px + e6 * py + e10 * pz + e14) * iw;
      if (vz > 1 || vx < -1.05 || vx > 1.05 || vy < -1.05 || vy > 1.05) continue;
      const x = (vx * 0.5 + 0.5) * w, y0 = (-vy * 0.5 + 0.5) * h - mapW * (partyMarkerPx(p.count) + 8);
      const slot = banners[bi];
      let same = false, word = '', tree = -1, troopName = 'Community', kind = '';
      if (fieldMap) {
        const q = partyOf(world, p);
        members.length = 0;
        if (q) for (let j = 0; j < q.members.length; j++) { const c = anims.get(q.members[j])?.chimp; if (c) members.push(c); }
        summarizeParty(members, members.length, modelOn, SUM);
        word = (p.phase && PHASE_TEXT[p.phase]) || KIND_WORD[p.kind] || ACTIVITY_NAMES[SUM.activity];
        tree = SUM.activity === ACT_FEEDING ? SUM.feedTree : -1;
        same = slot.pid === p.id && slot.count === p.count && slot.color === p.color && slot.word === word && slot.tree === tree && slot.act === SUM.activity && slot.model === SUM.model;
      } else {
        for (let ti = 0; ti < world.troops.length; ti++) if (world.troops[ti].id === p.troopId) troopName = world.troops[ti].name;
        kind = (p.phase && PHASE_TEXT[p.phase]) || (KIND_TEXT[p.kind] ?? p.kind);
        same = slot.pid === p.id && slot.count === p.count && slot.color === p.color && slot.word === kind && slot.tree === p.troopId;
      }
      const bw = fieldMap
        ? (same && slot.width ? slot.width : 46 + 6.8 * (word.length + (tree >= 0 ? 22 : 0)))
        : (same && slot.width ? slot.width : 22 + 7.2 * (troopName.length + kind.length + 4));
      let y = y0;
      const ro = rectN * 4;
      rectN++; rectF[ro] = x - bw / 2; rectF[ro + 1] = y - 18; rectF[ro + 2] = x + bw / 2; rectF[ro + 3] = y;
      if (hitsOcc(ro, occLen) || hitsPlaced(ro, placedLen)) {
        if (!fieldMap) continue;
        const bx = p.x, by = p.y + 0.2 + MAP_LIFT_M * mapW, bz = p.z + p.r * (1 - mapW);
        const biw = 1 / (e3 * bx + e7 * by + e11 * bz + e15);
        const bvy = (e1 * bx + e5 * by + e9 * bz + e13) * biw;
        y = (-bvy * 0.5 + 0.5) * h + 24 + mapW * (partyMarkerPx(p.count) + 12);
        rectF[ro] = x - bw / 2; rectF[ro + 1] = y - 18; rectF[ro + 2] = x + bw / 2; rectF[ro + 3] = y;
        if (hitsOcc(ro, occLen) || hitsPlaced(ro, placedLen)) { rectN--; continue; }
      }
      placedIdx[placedLen++] = ro;
      const b = banners[bi++];
      if (fieldMap) {
        if (!same) {
          b.pid = p.id; b.count = p.count; b.color = p.color; b.word = word; b.tree = tree; b.act = SUM.activity; b.model = SUM.model; b.key = '';
          const species = tree >= 0 ? (treeOf(world, tree)?.species ?? '').replace(/[&<>"]/g, '') : '';
          b.el.style.background = p.color;
          b.el.className = b.heard ? 'crl-ban w10 heard' : 'crl-ban w10';
          b.el.innerHTML = `<svg viewBox="0 0 12 12">${CAT_ICON[ACTIVITY_CAT[SUM.activity]]}</svg>${SUM.model ? '<svg class="crl-ban-ai" viewBox="0 0 10 10"><path d="M5 0l1.2 3.8L10 5 6.2 6.2 5 10 3.8 6.2 0 5l3.8-1.2Z"/></svg>' : ''}<b>${p.count}</b><span>${species ? `${word} · ${species}` : word}</span>${SOUND_ICON}`;
          b.width = 0;
        }
        const at = partyHeard.get(p.id), heard = at !== undefined && now >= at && now < at + HEARD_SHOW_S;
        if (heard !== b.heard) { b.heard = heard; b.el.classList.toggle('heard', heard); }
      } else if (!same) {
        b.pid = p.id; b.count = p.count; b.color = p.color; b.word = kind; b.tree = p.troopId; b.key = '';
        b.el.style.background = p.color;
        b.el.innerHTML = `<b>${troopName}</b><span>${kind} · ${p.count}</span>`;
        b.width = 0;
      }
      const dimmed = frame.highlightTroopId != null && frame.highlightTroopId !== p.troopId;
      PLACE_IN[0] = x; PLACE_IN[1] = y;
      placeAt(b, dimmed ? 30 : 92);
      if (!b.visible) { b.el.style.display = ''; b.visible = true; }
    }
    for (let i = bi; i < banners.length; i++) if (banners[i].visible) { banners[i].el.style.display = 'none'; banners[i].visible = false; banners[i].key = ''; banners[i].pid = -1; }

    let candLen = 0;
    let hovered: Anim | null = null, hoverD = 34 * 34;
    const mouseX = ST[2], mouseY = ST[3], troops = world.troops, troopsLen = troops.length;
    const layersLabels = frame.layers.labels, closeView = frame.closeView;
    for (let ai = 0; ai < animList.length; ai++) {
      const a = animList[ai];
      if (!a.visible || a.fade > 0.6) continue;
      const ax = a.head.x, ay = a.top + 0.18 * a.morph.size + MAP_LIFT_M * mapW, az = a.head.z;
      const iw = 1 / (e3 * ax + e7 * ay + e11 * az + e15);
      const vx = (e0 * ax + e4 * ay + e8 * az + e12) * iw, vy = (e1 * ax + e5 * ay + e9 * az + e13) * iw, vz = (e2 * ax + e6 * ay + e10 * az + e14) * iw;
      if (vz > 1 || vx < -1.1 || vx > 1.1 || vy < -1.1 || vy > 1.1) continue;
      const sel = a === focal;
      const x = (vx * 0.5 + 0.5) * w, y = (-vy * 0.5 + 0.5) * h - mapW * (sel ? focalPx : 14);
      const dxm = x - mouseX, dym = y - mouseY + 12, md = dxm * dxm + dym * dym;
      if (md < hoverD) { hoverD = md; hovered = a; }
      let alpha = false;
      for (let ti = 0; ti < troopsLen; ti++) if (troops[ti].alphaId === a.id) { alpha = true; break; }
      const retained = slotOf(a) !== null;
      const party = !!focal && a.chimp.partyId === focal.chimp.partyId && a.chimp.troopId === focal.chimp.troopId && focal.chimp.partyId >= 0;
      let pri = -1;
      if (sel) pri = 100;
      else if (party) pri = 50 + a.px * 0.02;
      else if (alpha) pri = 40;
      else if (layersLabels || closeView) pri = (closeView ? (a.px > (retained ? 24 : 27) ? 20 : -1) : 10) + a.px * 0.02;
      else if (md < 95 * 95) pri = 25 - Math.sqrt(md) * 0.1;
      if (retained && pri >= 0 && !sel) pri += 0.35;
      if (a.carry !== 0 && !sel) pri = pri < 5 ? pri : 5;
      const co = candLen * 4;
      candA[candLen] = a; candF[co] = x; candF[co + 1] = y; candF[co + 2] = pri; candF[co + 3] = md;
      candDet[candLen] = sel || party ? 1 : 0;
      candOrd[candLen] = candLen;
      candLen++;
    }
    if (frame.hoverId !== undefined) hovered = frame.hoverId >= 0 ? anims.get(frame.hoverId) ?? null : null;
    if (hovered) {
      for (let i = 0; i < candLen; i++) {
        if (candA[i] === hovered) { const po = i * 4 + 2; if (candF[po] < 60) candF[po] = 60; candDet[i] = 1; }
      }
    }
    // Stable in-place insertion sort descending by pri (zero allocations; replaces Array.prototype.sort).
    for (let i = 1; i < candLen; i++) {
      const cur = candOrd[i], p = candF[cur * 4 + 2];
      let j = i - 1;
      while (j >= 0 && candF[candOrd[j] * 4 + 2] < p) { candOrd[j + 1] = candOrd[j]; j--; }
      candOrd[j + 1] = cur;
    }
    for (let i = 0; i < slots.length; i++) slots[i].used = false;
    const cap = closeView ? 20 : 16;
    let chosenLen = 0;
    for (let i = 0; i < candLen; i++) {
      const ci = candOrd[i], co = ci * 4, pri = candF[co + 2];
      if (pri < 0 || chosenLen >= cap) break;
      const ca = candA[ci], cx = candF[co], cy = candF[co + 1], det = candDet[ci] !== 0;
      const prev = slotOf(ca);
      const measured = prev && !!prev.act$ === det && prev.sel === (ca === focal) ? prev.width : 0;
      const bw = measured || (det ? detailWidths : plainWidths).get(ca.id) || (det ? 170 : 96);
      const prevH = prev ? prev.h : 0, bh = prevH > 20 ? prevH : 20;
      const pad = prev || ca === focal ? 0 : 4;
      const ro = rectN * 4;
      rectN++; rectF[ro] = cx - bw / 2 - pad; rectF[ro + 1] = cy - bh - 8 - pad; rectF[ro + 2] = cx + bw / 2 + pad; rectF[ro + 3] = cy - 6 + pad;
      if (hitsOcc(ro, occLen) || (pri < 100 && hitsPlaced(ro, placedLen))) {
        if (ca !== hovered || ca === focal) continue;
        const half = (plainWidths.get(ca.id) || 96) / 2;
        rectF[ro] = cx - half; rectF[ro + 2] = cx + half;
        if (hitsOcc(ro, occLen) || hitsPlaced(ro, placedLen)) continue;
        candDet[ci] = 0;
      }
      if (ca === hovered) { rectF[ro] -= 3; rectF[ro + 2] += 3; rectF[ro + 1] -= 3; }
      placedIdx[placedLen++] = ro;
      chosenIdx[chosenLen++] = ci;
    }
    for (let i = 0; i < chosenLen; i++) { const s = slotOf(candA[chosenIdx[i]]); if (s) s.used = true; }
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s.used && s.id >= 0) {
        for (let k = 0; k < slotByAnim.length; k++) if (slotByAnim[k] === s) { slotByAnim[k] = null; break; }
        s.id = -1;
      }
    }
    let free = 0, whySeen = false;
    for (let i = 0; i < chosenLen; i++) {
      const ci = chosenIdx[i], co = ci * 4, a = candA[ci], det = candDet[ci] !== 0;
      let s = slotOf(a);
      if (!s) {
        while (free < slots.length && slots[free].used) free++;
        if (free >= slots.length) break;
        s = slots[free]; s.used = true; s.id = -1; slotByAnim[a.slot] = s;
      }
      const chimp = a.chimp;
      let isAlpha = false;
      for (let ti = 0; ti < troopsLen; ti++) if (troops[ti].id === chimp.troopId) { isAlpha = troops[ti].alphaId === chimp.id && chimp.alive; break; }
      const ro = chimp.rankOrder;
      const rank = isAlpha ? 'α' : ro > 0 ? (ro < RANK_STR.length ? RANK_STR[ro] : `#${ro}`) : '';
      const vocal = det && chimp.vocal && (chimp.vocalUntil ?? 0) >= world.time ? chimp.vocal : '';
      const act = det ? chimp.action : '';
      const sel = a === focal, model = chimp.controller === 'model' && modelOn;
      const wy = det && way ? way(a) : Way.none, soon = wy !== Way.none;
      const why = sel && chimp.alive ? chimp.reason ?? '' : '';
      if (why) {
        whySeen = true;
        const moved = whyOwner !== s || s.id !== chimp.id;
        if (whyOwner !== s) { whyOwner?.el.classList.remove('why'); s.el.appendChild(whyEl); s.el.classList.add('why'); whyOwner = s; }
        if (why$ !== why && (moved || now - ST[6] >= WHY_EVERY)) { why$ = why; ST[6] = now; whyEl.textContent = why; }
      }
      if (s.id !== chimp.id || s.name$ !== chimp.name || s.color !== a.troopColor || s.rank$ !== rank || s.act$ !== act || s.vocal !== vocal || s.sel !== sel || s.model !== model || s.way !== wy) {
        const info = ACTION[chimp.action] ?? FALLBACK_ACT;
        s.id = chimp.id; s.name$ = chimp.name; s.color = a.troopColor; s.rank$ = rank; s.act$ = act; s.vocal = vocal; s.sel = sel; s.model = model; s.way = wy;
        s.chip.style.background = a.troopColor;
        s.name.textContent = chimp.name;
        s.rank.textContent = rank;
        s.rank.className = isAlpha ? 'crl-rank alpha' : 'crl-rank';
        s.rank.style.display = rank ? '' : 'none';
        s.act.innerHTML = det ? (soon ? `<svg viewBox="0 0 12 12">${CAT_ICON[info[1]]}</svg><span><i>${WAY_WORDS[wy]}</i> ${wayVerb(chimp.action, wy, info[2])}</span>` : (ACT_HTML[chimp.action] ?? FALLBACK_ACT_HTML)) : '';
        s.act.className = soon ? 'crl-act soon' : 'crl-act';
        s.voc.innerHTML = vocal ? (VOC_HTML[vocal] ?? '') : '';
        s.el.classList.toggle('sel', sel);
        s.el.classList.toggle('model', model);
      }
      if ((chimp.decisionVersion ?? 0) > 0) {
        const pk = pulse(a.id, now);
        if (pk > 0.9 && now - s.pulseAt > 1) { const el = s.el; s.pulseAt = now; el.classList.remove('pulse'); el.classList.add('pulse'); window.setTimeout(() => el.classList.remove('pulse'), 1150); }
      }
      const hov = frame.hoverId !== undefined && a === hovered;
      if (hov !== s.hov) { s.hov = hov; s.el.classList.toggle('hov', hov); }
      const dimmed = frame.highlightTroopId != null && chimp.troopId !== frame.highlightTroopId;
      const ix = Math.round(candF[co] * 2) | 0, iy = Math.round((candF[co + 1] - 8) * 2) | 0;
      const opPct = dimmed && !hov ? 35 : candF[co + 2] >= 40 ? 100 : 86;
      if (ix !== s.tx) { s.tx = ix; s.el.style.setProperty('--lx', pxStrHalf(ix)); }
      if (iy !== s.ty) { s.ty = iy; s.el.style.setProperty('--ly', pxStrHalf(iy)); }
      if (opPct !== s.op) {
        s.op = opPct;
        s.el.style.opacity = opPct === 100 ? '1' : opPct === 86 ? '0.86' : '0.35';
      }
      if (!s.visible) { s.el.style.display = ''; s.visible = true; }
    }
    if (!whySeen && whyOwner) { whyOwner.el.classList.remove('why'); whyEl.remove(); whyOwner = null; why$ = ''; }
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (!s.used && s.visible) { s.el.style.display = 'none'; s.visible = false; s.id = -1; }
    }
  }
  /** Chimp id whose label hit box (at least 32 px tall, padded) contains (x, y) in container CSS px, else −1. Labels
   * never take pointer events themselves (drag and wheel must reach the canvas), so the scene asks here on a click. */
  function hitTest(x: number, y: number): number {
    let best = -1, bestD = Infinity;
    for (const s of slots) {
      if (!s.visible || s.id < 0 || s.tx <= -999990) continue;
      const w = s.width || 96, h = s.h || 20;
      const sx = s.tx * 0.5, sy = s.ty * 0.5;
      if (!inLabelBox(x, y, sx, sy, w, h)) continue;
      const d = Math.abs(x - sx) + Math.abs(y - (sy - h / 2));
      if (d < bestD) { bestD = d; best = s.id; }
    }
    return best;
  }
  return {
    update, hitTest,
    dispose() {
      container.removeEventListener('pointermove', onMove); container.removeEventListener('pointerleave', onLeave);
      window.removeEventListener('scroll', readOrigin, { capture: true });
      sizeObserver.disconnect(); originObserver.disconnect(); window.clearTimeout(ST[5]); root.remove();
    },
  };
}
