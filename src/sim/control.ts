import type { Action, Chimp, World } from '../types';
import { isTreeId, ix } from './state';

type Schedule = { readonly kind: 'event' }
  | { readonly kind: 'periodic'; readonly startTick: number; readonly every: number };
export type RolloutControl = Readonly<{ noMemory: boolean; schedule: Schedule }>;
const controls = new WeakMap<World, RolloutControl>();

export function setModelControl(world: World, minAge: number, control: RolloutControl): void {
  world.modelPolicy = { ...world.modelPolicy, mode: 'lockstep' };
  for (const c of world.chimps) if (c.alive) c.controller = c.age >= minAge ? 'model' : 'rules';
  if (control.noMemory || control.schedule.kind === 'periodic') {
    controls.set(world, Object.freeze({ ...control, schedule: Object.freeze({ ...control.schedule }) }));
  } else controls.delete(world);
}

export function rolloutControl(world: World): RolloutControl | undefined {
  return controls.get(world);
}

export function withholdMemory(world: World, c: Chimp): boolean {
  return controls.get(world)?.noMemory === true && c.alive && c.controller === 'model' && world.modelPolicy.mode !== 'off';
}

export function hiddenFruitTrip(c: Chimp, action: Action, targetId: number): boolean {
  return (action === 'travel' || action === 'forage') && isTreeId(targetId) && !ix(c).trees.includes(targetId);
}
