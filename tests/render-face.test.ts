import assert from 'node:assert/strict';
import test from 'node:test';
import { FACE, FACE_SIZE, MARKS, faceOf, hoodOf } from '../src/render/creatures/face';

const face = (id: number, mother = -1, male = false, grown = 1) => faceOf(id, mother, male, grown, new Float32Array(FACE_SIZE));
const correlation = (a: number[], b: number[]) => {
  const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / v.length, ma = mean(a), mb = mean(b);
  const dot = (u: number[], mu: number, v: number[], mv: number) => u.reduce((s, x, i) => s + (x - mu) * (v[i] - mv), 0);
  return dot(a, ma, b, mb) / Math.sqrt(dot(a, ma, a, ma) * dot(b, mb, b, mb));
};
const many = Array.from({ length: 3000 }, (_, id) => face(id + 1));
const trait = (k: number, faces = many) => faces.map(f => f[k]);

test('an animal keeps its face, and no two of a community share one', () => {
  assert.deepEqual(face(7, 3), face(7, 3));
  const troop = Array.from({ length: 60 }, (_, id) => [...face(id + 1)].map(v => v.toFixed(2)).join());
  assert.equal(new Set(troop).size, 60);
});

test('the frontal ratios vary together as they do in photographs', () => {
  const pairs: [string, number, number, number][] = [
    ['broad faces have narrower noses', FACE.broad, FACE.nose, -0.36],
    ['and closer eyes', FACE.broad, FACE.eyesApart, -0.33],
    ['tall muzzles have tall upper lips', FACE.muzzle, FACE.upperLip, 0.51],
    ['wide-set eyes come with wide ears', FACE.eyesApart, FACE.ears, 0.35],
  ];
  for (const [what, a, b, r] of pairs) {
    const found = correlation(trait(a), trait(b));
    assert.ok(Math.abs(found - r) < 0.09, `${what}: ${found.toFixed(2)}, measured ${r}`);
  }
});

test('no trait leaves the range the head can be bent by', () => {
  for (const f of many) for (let k = 0; k < FACE.marks; k++) assert.ok(Math.abs(f[k]) < 4, `trait ${k}: ${f[k]}`);
});

test('offspring take after their mother, and an infant shows less of its own face', () => {
  const pairs = Array.from({ length: 1500 }, (_, i) => [face(i + 1), face(i + 5001, i + 1)]);
  assert.ok(correlation(pairs.map(p => p[0][FACE.nose]), pairs.map(p => p[1][FACE.nose])) > 0.35);
  assert.ok(Math.abs(face(9, -1, false, 0)[FACE.jut]) < Math.abs(face(9)[FACE.jut]));
});

test('skin patterns and eyelids come in the shares counted in photographs', () => {
  const share = (pattern: number) => many.filter(f => Math.floor(f[FACE.marks]) === pattern).length / many.length;
  assert.ok(Math.abs(share(MARKS.mask) - 0.433) < 0.03 && Math.abs(share(MARKS.blotched) - 0.166) < 0.03);
  const hoods = many.map((_, id) => hoodOf(id + 1, 1));
  assert.ok(Math.abs(hoods.filter(h => h === 0).length / hoods.length - 0.22) < 0.03);
  assert.equal(hoodOf(5, 0), 0);
});
