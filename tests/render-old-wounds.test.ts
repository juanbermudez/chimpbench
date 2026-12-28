import assert from 'node:assert/strict';
import test from 'node:test';
import type { MemoryDigest } from '../src/types';
import { woundsOf } from '../src/render/creatures/face';

const ears = (w: number) => [w & 15, (w >> 4) & 15], scar = (w: number) => w >> 8;
const share = (age: number, n = 20000) => { let k = 0; for (let id = 1; id <= n; id++) if (woundsOf(id, age)) k++; return k / n; };
const bad = (time: number): MemoryDigest => ({ period: 'year', from: 0, to: 1, age: 20, partners: {}, totals: {} as MemoryDigest['totals'], encounters: 0, text: '', events: [{ time, kind: 'injury', text: 'Badly wounded in a fight', otherId: 9 }] });

test('torn ears and scars come with the years: none in the young, about one adult in eight, a third of the old', () => {
  assert.equal(share(9.9), 0);
  assert.ok(Math.abs(share(22) - 0.13) < 0.015, `at 22 ${share(22)}`);
  assert.ok(Math.abs(share(45) - 0.33) < 0.02, `at 45 ${share(45)}`);
});

test('a mark, once got, never changes or goes away, and fits its bits', () => {
  for (let id = 1; id <= 3000; id++) {
    let before = 0;
    for (let age = 5; age <= 60; age += 5) {
      const now = woundsOf(id, age);
      assert.ok(Number.isInteger(now) && now >= 0 && scar(now) <= 10, `${id}: ${now}`);
      for (const [a, b] of [...ears(before).map((e, i) => [e, ears(now)[i]]), [scar(before), scar(now)]]) assert.ok(a === 0 || a === b, `animal ${id} at ${age}: ${a} became ${b}`);
      before = now;
    }
  }
});

test('some of the bad wounds the simulation remembers leave a mark, on the young too, and other events never do', () => {
  let marked = 0;
  for (let id = 1; id <= 5000; id++) if (woundsOf(id, 9, [bad(1234.5)])) marked++;
  assert.ok(Math.abs(marked / 5000 - 0.4) < 0.03, `${marked / 5000}`);
  for (let id = 1; id <= 500; id++) { const d = bad(1234.5); d.events[0].kind = 'rank'; assert.equal(woundsOf(id, 9, [d]), 0); }
});
