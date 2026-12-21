import assert from 'node:assert/strict';
import test from 'node:test';
import { captureIndices, fixtureFrame, loadFixtures, pinFixtureCamera, playFixture } from '../scripts/lib/graphics-probe.mjs';
import { createCameraRig } from '../src/render/env/camera.ts';
import type { World } from '../src/types.ts';

test('all 18 plans start at their JSON pose, count preroll separately and seek by exact sample index', () => {
  const fixtures = loadFixtures('all');
  assert.equal(fixtures.length, 18);
  for (const f of fixtures) {
    const first = fixtureFrame(f, 0);
    assert.deepEqual(first, { index: 0, dt: 1 / 60, elapsed: 20, eye: f.eye, look: f.look, frameHeight: f.frameHeight });
    assert.equal(fixtureFrame(f, -120).elapsed, 18);
    const last = f.id === 'storm-close' ? 4199 : 599;
    assert.equal(fixtureFrame(f, last).elapsed, 20 + last / 60);
    assert.throws(() => fixtureFrame(f, last + 1), RangeError);
    assert.deepEqual(fixtureFrame(f, 0), first);
    assert.throws(() => captureIndices(f, '-1'), RangeError);
    assert.throws(() => captureIndices(f, '0,0'), RangeError);
  }
  assert.throws(() => loadFixtures('../other'));
});

test('field film requests a full 8 km frame and crosses the window boundary', () => {
  const [wide, swap] = loadFixtures('overview-8km,field-swap');
  assert.equal(fixtureFrame(wide, 599).frameHeight, 8000);
  assert.equal(fixtureFrame(wide, 300).look[0], 1000);
  assert.ok(fixtureFrame(swap, 599).look[0] - swap.look[0] > 40);
  assert.throws(() => pinFixtureCamera({
    setView() {}, panTo() {}, setFrameHeightNow: () => true, frameHeight: () => 7360,
  }, { fixture: wide, ...fixtureFrame(wide, 0) }), /clamped/);
});

type Input = { index: number; elapsed: number; dt: number; eye: number[]; look: number[]; frameHeight: number };
type Receipt = Input & { serial: number };

test('play the real camera rig through the material, orbit, strategy and field shots', async () => {
  for (const f of loadFixtures('trunk-2m,close-floor-noon,hero-orbit,rts-mid,rts-wide,field-swap')) {
    const ownerDocument = new EventTarget();
    const el = Object.assign(new EventTarget(), { style: {}, ownerDocument, getRootNode: () => ownerDocument }) as unknown as HTMLElement;
    const world = { size: f.profile === 'field' ? 8000 : 160, chimps: [] } as unknown as World;
    const rig = createCameraRig(el, world, () => 0, () => false, new Float32Array());
    rig.resize(1440, 900);
    let serial = 50, opened = -1;
    try {
      const { samples, captures } = await playFixture(f, {
        draw(input: Input) {
          rig.update(input.dt, input.elapsed, null);
          const pose = pinFixtureCamera(rig, input, [4, 2, 1]);
          return { serial: ++serial, elapsed: input.elapsed, ...pose };
        },
        begin() { opened = serial; },
        indices: captureIndices(f, '0,300,599'),
        capture(index: number) { return `${index}.png`; },
      });
      assert.equal(opened, 170);
      assert.equal(samples.length, 600);
      assert.deepEqual(captures, [
        { index: 0, serial: 171, path: '0.png' }, { index: 300, serial: 471, path: '300.png' },
        { index: 599, serial: 770, path: '599.png' },
      ]);
      const mid = samples[300];
      assert.equal(mid.elapsed, 25);
      if (f.id === 'trunk-2m') assert.deepEqual(mid.eye, [-21.884, 2.05, 2.37]);
      if (f.id === 'close-floor-noon') assert.ok(Math.abs(mid.eye[2] + 11.63) < 1e-10);
      if (f.id === 'hero-orbit') assert.ok(Math.abs(mid.eye[2] + .6) < 1e-10);
      if (f.id === 'rts-mid') assert.deepEqual(mid.look, [20, 2, 0]);
      if (f.id === 'rts-wide') assert.equal(mid.frameHeight, 150);
      if (f.id === 'field-swap') assert.ok(Math.abs(mid.look[0] + 608.366669) < 1e-10);
    } finally { rig.dispose(); }
  }
});

test('timing never captures images or accepts a duplicate post, a stale clock or a displaced camera', async () => {
  const [f] = loadFixtures('trunk-2m');
  const draw = ({ index, elapsed, eye, look, frameHeight }: Input) => ({ index, serial: 200 + index, elapsed, eye, look, frameHeight });
  const timing = await playFixture(f, { draw, capture: () => assert.fail('image readback in timing') });
  assert.deepEqual(timing.captures, []);
  for (const change of [{ serial: 199 }, { elapsed: 19 }, { eye: [1, 2, 3] }]) {
    await assert.rejects(playFixture(f, {
      draw(input: Input): Receipt { return input.index === 0 ? { ...draw(input), ...change } : draw(input); },
    }), /frame 0/);
  }
});
