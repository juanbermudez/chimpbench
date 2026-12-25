import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildPortraitGeometry } from '../src/render/creatures/body';
import { digitGeometry, hangArm } from '../src/render/creatures/limbs';
import { B } from '../src/render/creatures/rig';

const fine = digitGeometry(10, true), rough = digitGeometry(7, false);

test('every point of a digit is finite and wholly held by the bones of its own limb', () => {
  const own = { hand: [[B.handL, B.fingL, B.fingL2], [B.handR, B.fingR, B.fingR2]], foot: [[B.footL, B.toeL], [B.footR, B.toeR]] };
  for (const digits of [fine, rough]) {
    const { position, aSkinIndex, aSkinWeight } = digits.attributes;
    for (let v = 0; v < position.count; v++) {
      const bones = own[position.getY(v) > 0.2 ? 'hand' : 'foot'][position.getX(v) > 0 ? 0 : 1];
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        const w = aSkinWeight.getComponent(v, k);
        if (w > 0 && !bones.includes(aSkinIndex.getComponent(v, k))) assert.fail(`vertex ${v} hangs on bone ${aSkinIndex.getComponent(v, k)}`);
        sum += w;
      }
      if (!(Math.abs(sum - 1) < 1e-4 && Number.isFinite(position.getX(v) + position.getY(v) + position.getZ(v)))) assert.fail(`vertex ${v} weighs ${sum}`);
    }
  }
});

test('digits face outward on both sides of the body', () => {
  const { position } = fine.attributes, index = fine.index!, a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const volume = { left: 0, right: 0 };
  for (let t = 0; t < index.count; t += 3) {
    a.fromBufferAttribute(position, index.getX(t)); b.fromBufferAttribute(position, index.getX(t + 1)); c.fromBufferAttribute(position, index.getX(t + 2));
    const side = a.x > 0 ? 'left' : 'right', from = new THREE.Vector3(a.x > 0 ? 0.2 : -0.2, 0.2, 0);
    volume[side] += a.sub(from).dot(b.sub(from).cross(c.sub(from))) / 6;
  }
  assert.ok(volume.left > 0 && volume.right > 0, JSON.stringify(volume));
  assert.ok(Math.abs(volume.left - volume.right) < 1e-3 * volume.left, 'left and right are mirror images');
});

test('fingers end where the hand grips and the foot stands level', () => {
  for (const level of [0, 3] as const) {
    const { position, aRegA } = buildPortraitGeometry(level).attributes;
    let reach = Infinity, toes = Infinity, sole = Infinity;
    for (let v = 0; v < position.count; v++) {
      const x = position.getX(v), y = position.getY(v), digit = aRegA.getY(v) >= 1;
      if (Math.abs(x) > 0.25 && y < 0.6) reach = Math.min(reach, hangArm(x, y)[1]);
      else if (y < 0.1) { if (digit) toes = Math.min(toes, y); else sole = Math.min(sole, y); }
    }
    assert.ok(reach > 0.254 && reach < 0.262, `level ${level}: the longest finger ends at ${reach}`);
    assert.ok(sole > 0.006 && toes > 0.006 && Math.abs(sole - toes) < 0.005, `level ${level}: sole at ${sole}, toes at ${toes}`);
  }
});
