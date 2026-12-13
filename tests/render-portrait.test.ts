import assert from 'node:assert/strict';
import test from 'node:test';
import { develop, exposureGain } from '../src/render/creatures/portrait';
import { portraitLevel } from '../src/render/creatures';

// Chimp snapshot (src/render/creatures/portrait.ts): the CPU "developing" of the half-float picture.

test('develop maps scene-linear light to display values: black stays black, it rises monotonically and never exceeds white', () => {
  assert.ok(develop(0) < 0.02);
  let prev = -1;
  for (let x = 0; x <= 8; x += 0.05) { const y = develop(x); assert.ok(y >= prev && y <= 1, `monotonic and bounded at ${x}`); prev = y; }
  assert.ok(develop(0.07) > 0.2 && develop(0.07) < 0.4, 'the fur key lands on a dark tone');
  assert.ok(develop(8) > 0.97);
});

test('exposure puts the median (the fur) on the key, whatever the light level', () => {
  const frame = (scale: number) => { const l = new Float32Array(1000); for (let i = 0; i < 1000; i++) l[i] = scale * (0.5 + i / 1000); return l; };
  for (const scale of [0.0004, 0.02, 0.2]) {
    const l = frame(scale), g = exposureGain(l, l.length);
    assert.ok(Math.abs(scale * g - 0.07) < 0.003, `median on key at scale ${scale} (${(scale * g).toFixed(4)})`);
  }
});

test('exposure does not clip a bright face, and stays within limits', () => {
  const l = new Float32Array(1000).fill(0.001);
  for (let i = 900; i < 1000; i++) l[i] = 0.2;   // 10% of the animal is 200× brighter than its fur
  const g = exposureGain(l, l.length);
  assert.ok(0.2 * g <= 0.85 + 1e-6, 'the brightest 2% stay under white');
  assert.ok(g < 0.07 / 0.001, 'so the fur is exposed less than the key asks');
  assert.equal(exposureGain(new Float32Array(10), 10), 400, 'a black frame hits the upper limit, not infinity');
  assert.equal(exposureGain(new Float32Array(0), 0), 1);
  assert.equal(exposureGain(new Float32Array(100).fill(50), 100), 0.2, 'lower limit');
});

// Stage AAA (L): the hero portrait's eye and skin, and the wet coat (src/render/creatures/material.ts).
test('portrait shading: a lid-following tear line, moist lips and nostrils on matte skin, and a wet coat that keeps its planes', async () => {
  const THREE = await import('three');
  const { createChimpMaterials } = await import('../src/render/creatures/material');
  const mats = createChimpMaterials(1);
  const patched = (mat: import('three').Material) => {
    const shader = { uniforms: {}, vertexShader: THREE.ShaderLib.standard.vertexShader, fragmentShader: THREE.ShaderLib.standard.fragmentShader };
    (mat.onBeforeCompile as unknown as (s: typeof shader, r: null) => void)(shader, null);
    return shader;
  };
  const fs = patched(mats.material).fragmentShader;
  // The tear line is drawn only on an open eye (blink, lid droop), on its front, and where the eye spans enough pixels.
  const tear = fs.slice(fs.indexOf('float cTear ='), fs.indexOf(';', fs.indexOf('float cTear =')));
  for (const gate of ['(1.0 - eyeBlink)', '(1.0 - vP5.z)', 'smoothstep(5.0, 9.0, eyePx)', '(1.0 - cEye)', 'cEyeD.z'])
    assert.ok(tear.includes(gate), `tear line gated by ${gate}`);
  assert.ok(fs.indexOf('float cTear =') > fs.indexOf('float eyePx ='), 'after the pixel footprint is known');
  // smoothstep with edge0 >= edge1 is undefined in GLSL ES: every literal pair in the tear line, and the whole shader, is ordered.
  for (const [, e0, e1] of fs.matchAll(/smoothstep\((-?\d+(?:\.\d+)?), (-?\d+(?:\.\d+)?),/g))
    assert.ok(Number(e0) < Number(e1), `smoothstep(${e0}, ${e1}) has ordered edges`);
  assert.ok(tear.includes('(1.0 - smoothstep(-0.004, 0.002, cEyeD.y))'), 'lid weight written with ordered edges');
  // The lid weight as the shader computes it: fullest at the lower lid, 0.4 round the upper one.
  const ss = (a: number, b: number, x: number) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
  const lid = (y: number) => 0.4 + 0.6 * (1 - ss(-0.004, 0.002, y));
  assert.ok(lid(-0.004) > lid(0.002), `lower lid margin ${lid(-0.004)} stronger than upper ${lid(0.002)}`);
  assert.equal(lid(-0.004), 1);
  assert.ok(Math.abs(lid(0.002) - 0.4) < 1e-12, 'upper margin at 0.4');
  // Full blink: the (1.0 - eyeBlink) factor zeroes the tear line whatever the lid weight.
  assert.ok(/\* \(1\.0 - eyeBlink\) \*/.test(tear), 'multiplied by (1.0 - eyeBlink), so 0 at full blink');
  // Moist (rougher than glass, smoother than skin) at the lips, nostril rims and tear line; matte forehead and cheeks.
  assert.match(fs, /roughnessFactor = mix\(roughnessFactor, 0\.36, cMoist\);/);
  assert.match(fs, /roughnessFactor = mix\(roughnessFactor, 0\.2, cTear\);/);
  assert.match(fs, /roughnessFactor \+= 0\.08 \* cFace \* \(1\.0 - cMoist\)/);
  assert.ok(fs.indexOf('mix(roughnessFactor, 0.2, cTear)') < fs.indexOf('mix(roughnessFactor, 0.16, cornea)'), 'the cornea keeps the last word on the eye');
  // The wet coat darkens less and keeps more fill, rim and a sky film on its upward planes; the shell lies flatter
  // than dry but not as flat as it did.
  assert.match(fs, /cCol \*= mix\(1\.0, 0\.58, cWet\);/);
  assert.match(fs, /\* dimK \* shadeK \* \(1\.0 - 0\.6 \* uWet\);/);
  assert.match(fs, /float film = cWet \* \(1\.0 - cEye\)/);
  const vs = patched(mats.shell).vertexShader;
  assert.ok(vs.includes('mix(1.0, 0.55, uWet)'), 'wet shells compress to 0.55 of their length');
  assert.ok(vs.includes('aShell * (1.0 - 0.65 * tipCompression)'), 'grooming still compresses the shell tips');
  mats.material.dispose(); mats.shell.dispose(); mats.depth.dispose(); mats.texture.dispose();
});

test('portrait level: the sculpted hero once it is the drawn hero, else the finest procedural level 0..2 loaded', () => {
  const L = (...levels: number[]) => levels.reduce((m, l) => m | (1 << l), 0);
  assert.equal(portraitLevel(L(2, 1, 0, 3), true), 3, 'the sculpted asset');
  assert.equal(portraitLevel(L(2, 1, 0, 3), false), 0, 'the procedural hero adds nothing a 176 px picture needs');
  assert.equal(portraitLevel(L(2, 1), true), 1, 'no hero yet: the finest loaded');
  assert.equal(portraitLevel(L(2), false), 2);
  assert.equal(portraitLevel(L(2, 3), true), 3, 'the asset may arrive before the procedural levels');
});
