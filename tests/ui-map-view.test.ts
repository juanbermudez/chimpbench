/// <reference types="vite/client" />
import assert from 'node:assert/strict';
import test from 'node:test';
import { actionVerb, ageText } from '../src/ui/format';
import { mapHover } from '../src/ui/minimap';
import { MAP_ZOOM_MAX, clampView, fromMap, gridStep, layerOffset, toMap, wheelFactor, zoomAbout, type MapView } from '../src/ui/map-view';
import { createWorld } from '../src/simulation';
import { createMapFruit, syncMapFruit, drawMapFruit } from '../src/ui/map-fruit';
import { createFruitMarks, fruitMarks, MARK_STRIDE, FRUIT_CELL_M, cellWeight, cropShare, fruitColour,
  markColour, toHex, MARK_SPECIES, type FruitMarks } from '../src/render/env/fruit';

// Range map zoom (src/ui/minimap.ts): one view transform for every mark, the click inverse and the cached layers.

const FIELD = 8000, COMPRESSED = 160;
const view = (zoom = 1, x = 0, z = 0): MapView => ({ zoom, x, z });

test('at 1× the transform is exactly the old whole-map formula (the map is pixel-identical)', () => {
  for (const size of [FIELD, COMPRESSED]) for (const px of [428, 556, 596]) {
    for (let x = -size / 2; x <= size / 2; x += size / 37.3) {
      assert.equal(toMap(x, 0, 1, size, px), (x / size + 0.5) * px);
      const f = x / size + 0.5;
      assert.equal(fromMap(f, 0, 1, size), (f - 0.5) * size, 'click inverse at 1×');
    }
  }
});

test('zooming about a point keeps the world point under it', () => {
  const out = view();
  zoomAbout(FIELD, view(2, 300, -500), 4, 0.3, 0.6, out);
  assert.equal(out.zoom, 4);
  for (const [u, before, after] of [[0.3, fromMap(0.3, 300, 2, FIELD), fromMap(0.3, out.x, 4, FIELD)], [0.6, fromMap(0.6, -500, 2, FIELD), fromMap(0.6, out.z, 4, FIELD)]]) {
    assert.ok(Math.abs(before - after) < 1e-9, `anchor ${u} stays (${before} → ${after})`);
  }
});

test('the view never shows beyond the world edge, and 1× is the whole map exactly centred', () => {
  const out = view();
  for (const size of [FIELD, COMPRESSED]) {
    for (let z = 1; z <= MAP_ZOOM_MAX; z *= 1.37) {
      for (const x of [-size, -size / 3, 0, size / 5, size]) {
        clampView(size, z, x, -x, out);
        const half = size / (2 * out.zoom);
        assert.ok(out.x - half >= -size / 2 - 1e-9 && out.x + half <= size / 2 + 1e-9, `x edge at ${z}×`);
        assert.ok(out.z - half >= -size / 2 - 1e-9 && out.z + half <= size / 2 + 1e-9, `z edge at ${z}×`);
      }
    }
    clampView(size, 1, size / 4, -size / 7, out);
    assert.deepEqual(out, view(1, 0, 0));
  }
});

test('zoom stays within 1–8×; a hair above 1× snaps back to the whole map', () => {
  const out = view();
  assert.equal(zoomAbout(FIELD, view(), 40, 0.5, 0.5, out).zoom, MAP_ZOOM_MAX);
  assert.equal(zoomAbout(FIELD, view(2, 1000, 1000), 0.3, 0.9, 0.1, out).zoom, 1);
  assert.deepEqual(out, view(1, 0, 0));
  assert.deepEqual(clampView(FIELD, 1.0004, 900, 900, out), view(1, 0, 0));
});

test('map pixel and click inverse agree at any zoom', () => {
  const v = view(5.5, -1234, 2048), px = 512;
  for (let x = -1800; x <= -700; x += 97) {
    const f = toMap(x, v.x, v.zoom, FIELD, px) / px;
    assert.ok(Math.abs(fromMap(f, v.x, v.zoom, FIELD) - x) < 1e-9);
  }
});

test('a layer drawn for one view lands on the right pixels in another (scaled during a drag or wheel burst)', () => {
  const px = 480;
  for (const [from, to] of [[view(1), view(3, 1500, -900)], [view(4, 200, 300), view(2.5, -100, 450)], [view(2, 0, 0), view(2, 600, -600)]]) {
    const s = to.zoom / from.zoom;
    for (const x of [-2100, -350, 0, 777, 1999]) {
      const want = toMap(x, to.x, to.zoom, FIELD, px);
      const got = s * toMap(x, from.x, from.zoom, FIELD, px) + layerOffset(s, from.x, to.x, to.zoom, FIELD, px);
      assert.ok(Math.abs(want - got) < 1e-6, `x ${x}: ${got} vs ${want}`);
    }
  }
});

test('wheel: 1.25× per notch in pixels, lines or pages; a pinch follows the gesture within one notch', () => {
  assert.ok(Math.abs(wheelFactor(-100, 0, false) - 1.25) < 1e-12, 'one notch in');
  assert.ok(Math.abs(wheelFactor(100, 0, false) - 1 / 1.25) < 1e-12, 'one notch out');
  assert.ok(Math.abs(wheelFactor(-3, 1, false) - 1.25) < 1e-12, 'three lines = one notch');
  assert.ok(Math.abs(wheelFactor(-0.1, 2, false) - 1.25) < 1e-12, 'a tenth of a page = one notch');
  assert.ok(Math.abs(wheelFactor(-1000, 0, false) - 1.25 ** 3) < 1e-12, 'a fling is capped at three notches');
  assert.ok(Math.abs(wheelFactor(-4, 0, true) - Math.exp(0.04)) < 1e-12, 'pinch: the browser zoom convention');
  assert.equal(wheelFactor(-100, 0, true), 1.25, 'ctrl+wheel notch capped');
  assert.equal(wheelFactor(0, 0, false), 1);
});

test('grid rounds up on both maps and includes both edges', () => {
  const zooms = [1, 2, 3, 4, 8];
  assert.deepEqual(zooms.map(z => gridStep(160, z)), [20, 10, 10, 5, 5]);
  assert.deepEqual(zooms.map(z => gridStep(8000, z)), [1000, 500, 500, 500, 200]);
  assert.equal(gridStep(160.000001, 1), 50);
  for (const size of [160, 8000]) {
    const points = [];
    for (let x = -size / 2; x <= size / 2; x += gridStep(size, 1)) points.push(x);
    assert.equal(points.length, 9);
    assert.equal(points[8], size / 2);
  }
});

test('shared fruit helper contract and dense tree capacity', () => {
  const w = createWorld(48, { profile: 'compressed' });
  const tree = { ...w.trees[0], fruit: 0.08, maxFruit: 1 };
  const out: FruitMarks = createFruitMarks(FIELD, FRUIT_CELL_M);
  assert.equal(out.tally.length, 32 * 32 * MARK_SPECIES);
  assert.equal(fruitMarks([tree], FIELD, out, () => 0).nCells, 1);
  assert.equal(cropShare(tree), 0.08);
  assert.equal(cellWeight(8000 / 300), 1);
  assert.match(toHex(markColour(fruitColour(tree.species))), /^#[a-f0-9]{6}$/);
  w.trees = Array(6145).fill(tree);
  const cache = createMapFruit(w);
  assert.ok(syncMapFruit(cache, w, true, undefined, 1, 300, false));
  assert.equal(cache.mode, 'trees');
  assert.equal(cache.marks.nTrees, 6145);
  assert.equal(cache.marks.dropped, 0);
  assert.equal(cache.marks.trees.length, 6145 * MARK_STRIDE);
});

test('paused Food toggles, exact crop refresh, pan and zoom, and independent memory marks', () => {
  const w = createWorld(48, { profile: 'field' }), c = w.chimps[0];
  w.trees = [-4000, -3999, -3750, 4000, 50, 60].map((x, i) => ({ ...w.trees[i], position: [x, 0, 0],
    fruit: [0.08, 0.2, 0.3, 0.4, 0.079999, 1][i], maxFruit: i === 5 ? 0 : 1 }));
  let reads = 0;
  Object.defineProperty(w.trees[0], 'fruit', { get() { reads++; return 0.08; } });
  c.memory = [{ kind: 'tree', position: [80, 0, 160], entityId: w.trees[4].id, seenAt: 0 }];
  const cache = createMapFruit(w), buffers = cache.marks.trees;
  const sync = (on: boolean, refresh = false, zoom = 1) => syncMapFruit(cache, w, on, c, zoom, 300, refresh);
  sync(false, true);
  assert.equal(reads, 0);
  assert.ok(sync(true));
  assert.equal(cache.mode, 'cells');
  assert.equal(cache.marks.nTrees, 4);
  assert.equal(cache.marks.nCells, 3);
  assert.ok(Math.abs(cache.marks.cells[2] - 0.28) < 1e-6);
  const points: number[][] = [];
  const g = { beginPath() {}, closePath() {}, save() {}, restore() {}, lineTo() {}, moveTo(x: number, z: number) { points.push([x, z]); },
    fill() {}, stroke() {} } as unknown as CanvasRenderingContext2D;
  const draw = (selected?: typeof c) => {
    points.length = 0;
    drawMapFruit(g, cache, selected, { k: 1, zoom: 1, mx: (_, x) => x + 4000, mz: (_, z) => z + 4000 }, 8000, 8000, 2);
    return points.length;
  };
  assert.equal(draw(c), 4);
  assert.deepEqual(points.at(-1), [4080, 4154]);
  assert.ok(points.some(([x, z]) => x === 125 && z === 4120));
  assert.equal(draw(), 3);
  const before = reads;
  w.tick++;
  assert.equal(sync(true), false);
  assert.ok(sync(true, false, 8));
  assert.equal(cache.mode, 'trees');
  assert.equal(draw(c), 5);
  assert.equal(reads, before);
  assert.ok(sync(true, true, 8));
  assert.equal(sync(true, true, 8), false);
  w.trees[4].fruit = 0.08;
  assert.ok(sync(true, true, 8));
  assert.equal(draw(c), 6);
  c.alive = false;
  assert.ok(sync(true, false, 8));
  assert.equal(draw(c), 5);
  assert.ok(sync(false));
  const disabled = reads;
  w.trees[4].fruit = 0;
  sync(false, true);
  assert.equal(draw(c), 0);
  assert.equal(reads, disabled);
  assert.ok(sync(true, false, 8));
  assert.equal(draw(c), 4);
  assert.equal(buffers, cache.marks.trees);
});

test('map hover prioritizes live chimp dots, then parties, visible food and community ranges', () => {
  const w = createWorld(48);
  const c = w.chimps[0], t = w.troops[0];
  w.chimps = [{ ...c, alive: true, position: [1, 0, 1] }];
  w.parties = [{ id: 1, troopId: t.id, members: [c.id, 2], kind: 'social', center: [2, 0, 2] }];
  w.troops = [{ ...t, center: [0, 0, 0], radius: 30 }];
  w.trees = [{ ...w.trees[0], position: [1, 0, 1], fruit: 15, maxFruit: 20 }];
  const food = createMapFruit(w);
  syncMapFruit(food, w, true, c, 1, 300, true);
  const hit = () => mapHover(w, 1, 1, 0.5, food);
  assert.equal(hit()?.label, c.name);
  assert.ok(hit()!.detail.includes(ageText(c)) && hit()!.detail.includes(actionVerb(c.action)));
  w.chimps[0].alive = false;
  assert.match(hit()!.detail, /2 chimps/);
  w.parties = [];
  assert.equal(hit()?.detail, w.trees[0].species);
  syncMapFruit(food, w, false, c, 1, 300, true);
  assert.equal(hit()?.troop, t.id);
  assert.equal(mapHover(w, 70, 70, 0.5, food), undefined);
});
