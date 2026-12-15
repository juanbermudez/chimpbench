import { TICKS_PER_DAY } from './vec-env';
import { isTreeId, ix } from '../sim/state';
import type { World } from '../types';

export interface LadderDay {
  day: number;
  day_of_year: number;
  fruit_share: number | null;
  party_size: number | null;
  km_per_day: number | null;
}

export function startLadderReadout(world: World, minAge: number) {
  return {
    positions: new Map(world.chimps.filter(c => c.alive && c.age >= minAge)
      .map(c => [c.id, [c.position[0], c.position[2]]])),
    days: [] as LadderDay[],
    forageTicks: 0, fruitTicks: 0, partySum: 0, partyCount: 0, chimpTicks: 0, distanceM: 0,
  };
}

export function recordLadderTick(state: ReturnType<typeof startLadderReadout>, world: World, tick: number): void {
  for (const c of world.chimps) {
    if (!c.alive || c.controller !== 'model') continue;
    const prev = state.positions.get(c.id);
    if (prev) state.distanceM += Math.hypot(c.position[0] - prev[0], c.position[2] - prev[1]);
    state.positions.set(c.id, [c.position[0], c.position[2]]);
    state.chimpTicks++;
    if (world.environment.daylight < 0.1) continue;
    state.partySum += 1 + Math.max(0, ix(c).visibleOwn);
    state.partyCount++;
    if (c.action === 'forage') {
      state.forageTicks++;
      if (isTreeId(c.targetId)) state.fruitTicks++;
    }
  }
  if (tick % TICKS_PER_DAY !== 0) return;
  state.days.push({
    day: tick / TICKS_PER_DAY,
    day_of_year: world.environment.dayOfYear,
    fruit_share: state.forageTicks ? state.fruitTicks / state.forageTicks : null,
    party_size: state.partyCount ? state.partySum / state.partyCount : null,
    km_per_day: state.chimpTicks ? state.distanceM * TICKS_PER_DAY / state.chimpTicks / 1000 : null,
  });
  state.forageTicks = state.fruitTicks = state.partySum = state.partyCount = state.chimpTicks = state.distanceM = 0;
}
