import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildChimpGeometry } from '../src/render/creatures/body';
import { COAT, coatTriangles, coatVertices, growCoat, type CoatLevel } from '../src/render/creatures/coat';
import { HERO_TRIANGLE_BUDGET } from '../src/render/creatures';
import { B, BONE_COUNT } from '../src/render/creatures/rig';

const body = buildChimpGeometry(0.0125).geometry;
const coats = Object.fromEntries((Object.keys(COAT) as CoatLevel[]).map(level => [level, growCoat(body, COAT[level])])) as Record<CoatLevel, THREE.BufferGeometry>;

test('each coat is the size its budget was set for', () => {
  for (const level of Object.keys(COAT) as CoatLevel[]) {
    assert.equal(coats[level].index!.count / 3, coatTriangles(COAT[level]), level);
    assert.equal(coats[level].attributes.position.count, coatVertices(COAT[level]), level);
  }
  assert.ok(coatTriangles(COAT.near) < body.index!.count, 'a neighbour\'s coat costs less than one halo layer did');
});

test('the close-up body and its coat stay inside the focal animal\'s limit', () => {
  const hero = buildChimpGeometry(0.009).geometry.index!.count / 3;
  assert.ok(hero + coatTriangles(COAT.close) <= HERO_TRIANGLE_BUDGET, `${hero} + ${coatTriangles(COAT.close)}`);
});

test('every lock is finite, skinned and rooted in the skin', () => {
  const { position, aSkinIndex, aSkinWeight, aRegC } = coats.close.attributes, skin = body.attributes.position;
  const stride = 2 * COAT.close.segments + 1;
  let deepest = 0;
  for (let v = 0; v < position.count; v++) {
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      const bone = aSkinIndex.getComponent(v, k);
      if (!(bone >= 0 && bone < BONE_COUNT)) assert.fail(`vertex ${v} names bone ${bone}`);
      sum += aSkinWeight.getComponent(v, k);
    }
    if (!(Math.abs(sum - 1) < 0.005)) assert.fail(`vertex ${v} weighs ${sum}`);
    if (!Number.isFinite(position.getX(v) + position.getY(v) + position.getZ(v))) assert.fail(`vertex ${v} is not finite`);
    if (!(aRegC.getW(v) >= 0 && aRegC.getW(v) < 0.12)) assert.fail(`vertex ${v} is ${aRegC.getW(v)} from its root`);
  }
  for (let card = 0; card < COAT.close.cards; card += 97) {
    const v = card * stride, x = (position.getX(v) + position.getX(v + 1)) / 2, y = (position.getY(v) + position.getY(v + 1)) / 2, z = (position.getZ(v) + position.getZ(v + 1)) / 2;
    let near = Infinity;
    for (let i = 0; i < skin.count; i++) near = Math.min(near, (skin.getX(i) - x) ** 2 + (skin.getY(i) - y) ** 2 + (skin.getZ(i) - z) ** 2);
    deepest = Math.max(deepest, Math.sqrt(near));
  }
  assert.ok(deepest < 0.014, `a root ${(deepest * 1000).toFixed(1)} mm from the skin`);
});

test('hair covers the back, legs and arms, and leaves the face, palms and soles bare', () => {
  const { position, aSkinIndex, aRegA } = coats.close.attributes, stride = 2 * COAT.close.segments + 1;
  const on = new Map<number, number>();
  let face = 0;
  for (let v = 0; v < position.count; v += stride) {
    on.set(aSkinIndex.getX(v), (on.get(aSkinIndex.getX(v)) ?? 0) + 1);
    if (position.getZ(v) > 0.115 && position.getY(v) > 1.11 && position.getY(v) < 1.17 && aRegA.getX(v) >= 0) face++;
  }
  for (const bone of [B.hips, B.chest, B.uarmL, B.uarmR, B.farmL, B.farmR, B.thighL, B.thighR, B.shinL, B.shinR, B.head]) {
    assert.ok((on.get(bone) ?? 0) > 120, `bone ${bone} grows ${on.get(bone) ?? 0} locks`);
  }
  assert.equal(face, 0, 'nothing grows between the brow and the lip');
});

test('forearm hair runs up to the elbow and upper-arm hair down to it', () => {
  const { position, aSkinIndex } = coats.close.attributes, stride = 2 * COAT.close.segments + 1;
  const rise = { upper: 0, fore: 0 }, count = { upper: 0, fore: 0 };
  for (let v = 0; v < position.count; v += stride) {
    const bone = aSkinIndex.getX(v), part = bone === B.uarmL || bone === B.uarmR ? 'upper' : bone === B.farmL || bone === B.farmR ? 'fore' : null;
    if (!part) continue;
    rise[part] += position.getY(v + stride - 1) - position.getY(v); count[part]++;
  }
  assert.ok(rise.fore / count.fore > 0.01, `forearm ${rise.fore / count.fore}`);
  assert.ok(rise.upper / count.upper < -0.01, `upper arm ${rise.upper / count.upper}`);
});

test('a coat grows the same way every time', () => {
  const again = growCoat(body, COAT.near);
  assert.deepEqual(again.attributes.position.array, coats.near.attributes.position.array);
});
