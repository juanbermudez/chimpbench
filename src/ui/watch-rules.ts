import type { Chimp, World } from '../types';

// Interface rules for the animal a user is watching. Pure: no DOM, nothing written to World.

export const WAKE_NEAR_M = 40;

/**
 * The animals whose waking ends the field map's dawn fast-forward: the selected animal's party and every animal within
 * WAKE_NEAR_M of it, of those asleep in a nest (act `nest`) when the fast-forward begins.
 */
export function wakeWatch(world: World, sel: Chimp | undefined): Chimp[] {
  if (!sel) return [];
  const out: Chimp[] = [];
  for (const c of world.chimps) {
    if (!c.alive || c.action !== 'nest') continue;
    const near = Math.hypot(c.position[0] - sel.position[0], c.position[2] - sel.position[2]) <= WAKE_NEAR_M;
    if (c === sel || near || (c.troopId === sel.troopId && c.partyId === sel.partyId)) out.push(c);
  }
  return out;
}

/** True once one of the watched animals has left its nest act, or when none was asleep. */
export function partyWaking(watch: readonly Chimp[]): boolean {
  if (!watch.length) return true;
  for (const c of watch) if (!c.alive || c.action !== 'nest') return true;
  return false;
}

/**
 * Who an experiment's Mind tab watches in pure population-wide model mode:
 * keeps the selected living animal when the experiment reaches it; otherwise
 * picks the nearest living chimp in scope (falling back to the nearest adult of
 * the target community, then the current selection).
 */
export function experimentTarget(o: {
  scope: 'party' | 'community' | 'habitat';
  selected: Chimp | undefined;
  alive: readonly Chimp[];
  at: readonly number[]; radius: number; troopId: number | undefined;
}): Chimp | undefined {
  const dist = (c: Chimp) => Math.hypot(c.position[0] - o.at[0], c.position[2] - o.at[2]);
  const inScope = (c: Chimp) => o.scope === 'habitat' || (o.scope === 'community' ? c.troopId === o.troopId : dist(c) <= Math.max(o.radius, 1));
  const sel = o.selected;
  if (sel && sel.alive && inScope(sel)) return sel;
  let target = o.alive.filter(c => inScope(c)).sort((a, b) => dist(a) - dist(b))[0];
  if (!target) target = o.alive.filter(c => c.troopId === o.troopId && c.stage !== 'infant' && c.stage !== 'juvenile').sort((a, b) => dist(a) - dist(b))[0];
  return target ?? sel;
}
