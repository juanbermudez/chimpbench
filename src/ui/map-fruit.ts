import type { Chimp, Tree, World } from '../types';
import { cellWeight, createFruitMarks, FRUIT_CELL_M, fruitColour, fruitMarks, MARK_SPECIES, MARK_STRIDE,
  markColour, toHex, type FruitMarks } from '../render/env/fruit';
import type { MapXform } from './records-card';

export interface MapFruit {
  world: World;
  source: readonly Tree[];
  size: number;
  count: number;
  tick: number;
  marks: FruitMarks;
  crops: Float64Array;
  mode: 'off' | 'cells' | 'trees';
  selectedId: number;
  selectedAlive: boolean;
  colourOf: (species: string) => number;
  colours: readonly string[];
}

export function createMapFruit(w: World): MapFruit {
  const marks = createFruitMarks(w.size, FRUIT_CELL_M);
  const count = w.trees.length;
  if (marks.trees.length < count * MARK_STRIDE) marks.trees = new Float32Array(count * MARK_STRIDE);
  const indices = new Map<string, number>();
  const colours = [toHex(markColour(fruitColour('')))];
  for (const t of w.trees) {
    if (indices.size >= MARK_SPECIES) break;
    if (indices.has(t.species)) continue;
    const colour = toHex(markColour(fruitColour(t.species)));
    let index = colours.indexOf(colour);
    if (index < 0 && colours.length < MARK_SPECIES) index = colours.push(colour) - 1;
    indices.set(t.species, Math.max(0, index));
  }
  return { world: w, source: w.trees, size: w.size, count, tick: -1, marks, crops: new Float64Array(2 * count),
    mode: 'off', selectedId: -1, selectedAlive: false, colours, colourOf: species => indices.get(species) ?? 0 };
}

export function syncMapFruit(cache: MapFruit, w: World, on: boolean, selected: Chimp | undefined,
  zoom: number, cssWidth: number, refresh: boolean): boolean {
  const mode = !on ? 'off' : w.size > 1000 && cellWeight(w.size / (zoom * cssWidth)) > 0.5 ? 'cells' : 'trees';
  const id = selected?.id ?? -1, alive = !!selected?.alive;
  const dirty = cache.mode !== mode || cache.selectedId !== id || cache.selectedAlive !== alive;
  const enabling = on && cache.mode === 'off';
  cache.mode = mode;
  cache.selectedId = id;
  cache.selectedAlive = alive;
  if (!on || (!refresh && !enabling)) return dirty;

  let changed = enabling || cache.tick !== w.tick;
  const crops = cache.crops;
  for (let i = 0; i < cache.count; i++) {
    const t = w.trees[i], j = i * 2;
    if (crops[j] !== t.fruit || crops[j + 1] !== t.maxFruit) changed = true;
    crops[j] = t.fruit;
    crops[j + 1] = t.maxFruit;
  }
  if (changed) {
    fruitMarks(w.trees, w.size, cache.marks, cache.colourOf);
    cache.tick = w.tick;
  }
  return dirty || changed;
}

function diamond(g: CanvasRenderingContext2D, x: number, y: number, r: number, width: number, height: number): void {
  if (x < -r || y < -r || x > width + r || y > height + r) return;
  g.moveTo(x, y - r);
  g.lineTo(x + r, y);
  g.lineTo(x, y + r);
  g.lineTo(x - r, y);
  g.closePath();
}

export function drawMapFruit(g: CanvasRenderingContext2D, cache: MapFruit, selected: Chimp | undefined,
  xf: MapXform, width: number, height: number, dpr: number): void {
  if (cache.mode === 'off') return;
  const w = cache.world, marks = cache.marks, cells = cache.mode === 'cells';
  const data = cells ? marks.cells : marks.trees, end = (cells ? marks.nCells : marks.nTrees) * MARK_STRIDE;
  const r = (cells ? 2.5 : 1.5) * dpr;
  g.save();
  for (let style = 0; style < cache.colours.length; style++) {
    g.beginPath();
    for (let j = 0; j < end; j += MARK_STRIDE) {
      if (data[j + 4] === style) diamond(g, xf.mx(w, data[j]), xf.mz(w, data[j + 1]), r, width, height);
    }
    g.fillStyle = cache.colours[style];
    g.fill();
  }
  if (selected?.alive) {
    g.beginPath();
    for (let i = 0; i < selected.memory.length; i++) {
      const m = selected.memory[i];
      if (m.kind === 'tree') diamond(g, xf.mx(w, m.position[0]), xf.mz(w, m.position[2]), 3 * dpr, width, height);
    }
    g.strokeStyle = '#e2bf79';
    g.lineWidth = dpr;
    g.stroke();
  }
  g.restore();
}
