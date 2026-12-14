import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { buildChimpGeometry } from '../src/render/creatures/body';
import { slicePortraitBustFromBody, validatePortraitBust } from '../src/render/creatures/body-hero';
import { develop, exposureGain, PORTRAIT_LAYER, PORTRAIT_SIZE, type PortraitSubject } from '../src/render/creatures/portrait';
import { portraitLevel } from '../src/render/creatures';
import {
  PORTRAIT_BUST_MAX_VERTICES, PORTRAIT_BYTES, PORTRAIT_READBACK_BYTES, PORTRAIT_ROW,
  createGpuPortrait, portraitBustBytes, type PortraitRenderer,
} from '../src/render/webgpu/webgpu-portrait';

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

test('WebGPU dedicated <6,000-vertex portrait bust path: exclusive bound (5999/6000/6001), paired ledger release, and silent fallback', async () => {
  const lod0 = buildChimpGeometry(0.015).geometry;
  const bust = slicePortraitBustFromBody(lod0);
  if (!bust) assert.fail('sliced bust built from LOD0');
  assert.ok(bust.getAttribute('position').count > 0 && bust.getAttribute('position').count < PORTRAIT_BUST_MAX_VERTICES);
  assert.deepEqual(validatePortraitBust(bust), []);
  assert.ok(portraitBustBytes(bust) > 0);

  // Exclusive < 6,000 vertex bound: 5,999 passes, 6,000 fails, 6,001 fails; zero-length normal also fails.
  const makeSyntheticBust = (vCount: number, badNormal = false) => {
    const g = new T.BufferGeometry();
    for (const [name, size] of [['position', 3], ['normal', 3], ['aSkinIndex', 4], ['aSkinWeight', 4], ['aRegA', 4], ['aRegB', 4], ['aRegC', 4]] as const) {
      const arr = new Float32Array(vCount * size);
      if (name === 'normal' && !badNormal) for (let i = 0; i < vCount; i++) arr[i * 3 + 1] = 1;
      if (name === 'aSkinWeight') for (let i = 0; i < vCount; i++) arr[i * 4] = 1;
      g.setAttribute(name, new T.Float32BufferAttribute(arr, size));
    }
    g.setIndex([0, 1, 2]);
    return g;
  };
  const bust5999 = makeSyntheticBust(PORTRAIT_BUST_MAX_VERTICES - 1);
  const bust6000 = makeSyntheticBust(PORTRAIT_BUST_MAX_VERTICES);
  const bust6001 = makeSyntheticBust(PORTRAIT_BUST_MAX_VERTICES + 1);
  const badNormalBust = makeSyntheticBust(64, true);
  assert.deepEqual(validatePortraitBust(bust5999), [], '5,999-vertex bust passes');
  assert.ok(validatePortraitBust(bust6000).length > 0, '6,000-vertex bust rejected (exclusive < 6,000)');
  assert.ok(validatePortraitBust(bust6001).length > 0, '6,001-vertex bust rejected');
  assert.ok(validatePortraitBust(badNormalBust).length > 0, 'zero-length normal bust rejected');

  // Scripted WebGPU portrait host verifying bust draw, hero visibility restoration, paired reserveBust/releaseBust,
  // immediate wrapper retirement on bust swap or bind refusal, and silent fallback.
  const scene = new T.Scene();
  const heroMesh = new T.InstancedMesh(lod0 as unknown as T.BufferGeometry, new T.MeshBasicMaterial(), 1);
  heroMesh.name = 'chimp-portrait';
  heroMesh.layers.set(PORTRAIT_LAYER);
  heroMesh.geometry.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([2]), 1));
  heroMesh.geometry.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
  scene.add(heroMesh);

  let currentBust: T.BufferGeometry | null = bust as unknown as T.BufferGeometry;
  let allowBustBind = true, allowBustReserve = true;
  const reserved: number[] = [], bustReserved: number[] = [], bustReleased: number[] = [], boundNames: string[] = [];
  const drawVisibility: { hero: boolean; bust: boolean }[] = [];
  const pixels = new Uint16Array(PORTRAIT_READBACK_BYTES / 2);
  for (let y = 0; y < PORTRAIT_SIZE; y++) for (let x = 0; x < PORTRAIT_SIZE; x++) {
    const v = [0.25, 0.2, 0.15, 1.0].map(c => T.DataUtils.toHalfFloat(c));
    pixels.set(v, (y * PORTRAIT_ROW + x) * 4);
  }
  let rt: T.RenderTarget | null = null;
  const renderer = {
    getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
    getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
    compileAsync: async () => {},
    render: () => {
      const bm = scene.getObjectByName('chimp-portrait-bust');
      drawVisibility.push({ hero: heroMesh.visible, bust: bm?.visible ?? false });
    },
    readRenderTargetPixelsAsync: async () => pixels,
  } as unknown as PortraitRenderer;

  let bustWrapDisposed = 0;
  const boundBustGeos = new Set<T.BufferGeometry>();
  const portrait = createGpuPortrait({
    renderer, scene,
    bind: m => {
      boundNames.push(m.name);
      if (m.name === 'chimp-portrait-bust') {
        if (!boundBustGeos.has(m.geometry)) {
          boundBustGeos.add(m.geometry);
          m.geometry.addEventListener('dispose', () => { bustWrapDisposed++; });
        }
        return allowBustBind;
      }
      return true;
    },
    reserve: bytes => { reserved.push(bytes); return true; },
    bust: () => currentBust,
    reserveBust: bytes => { if (!allowBustReserve) return false; bustReserved.push(bytes); return true; },
    releaseBust: bytes => { bustReleased.push(bytes); },
  });
  const source = {
    portrait: (_id: number, out: PortraitSubject) => {
      out.head.set(0, 1.1, 0); out.face.set(0, 0, 1); out.up.set(0, 1, 0); out.size = 1.5;
      return true;
    },
  };
  const canvas = {
    width: 0, height: 0, hidden: true, dataset: {} as Record<string, string>,
    getContext: () => ({
      createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
      putImageData() {},
    }),
  } as unknown as HTMLCanvasElement;

  const take = async (id: number, now: number) => {
    portrait.request(id, canvas);
    portrait.render(source, now, true);
    await new Promise(r => setTimeout(r, 0));
    portrait.render(source, now + 16, true);
    await new Promise(r => setTimeout(r, 0));
  };

  // 1. Valid <6k bust path: reserves exact PORTRAIT_BYTES + bust bytes, hides hero only during draw, restores after.
  await take(1, 1000);
  assert.deepEqual(reserved, [PORTRAIT_BYTES], 'PORTRAIT_BYTES ledger discipline preserved');
  assert.equal(bustReserved.length, 1);
  assert.equal(bustReleased.length, 0);
  assert.equal(portrait.usingBust, true);
  assert.equal(portrait.stats.bustDraws, 1);
  assert.equal(portrait.stats.heroFallbacks, 0);
  assert.deepEqual(drawVisibility[0], { hero: false, bust: true }, 'only bust drawn during portrait pass');
  assert.equal(heroMesh.visible, true, 'hero visibility restored after draw');
  assert.equal(scene.getObjectByName('chimp-portrait-bust')?.visible, false, 'bust hidden outside portrait pass');
  assert.equal(portrait.redraw(), true);
  assert.deepEqual(drawVisibility[1], { hero: false, bust: true }, 'redraw uses active bust');

  // 2. Swap to second valid bust (5,999 verts): immediately retires previous wrapper and releases previous bust bytes.
  currentBust = bust5999;
  await take(2, 1500);
  assert.equal(portrait.usingBust, true);
  assert.equal(portrait.stats.bustDraws, 2);
  assert.equal(bustWrapDisposed, 1, 'superseded bust wrapper retired immediately on swap');
  assert.equal(bustReserved.length, 2);
  assert.equal(bustReleased.length, 1, 'superseded bust reservation released immediately on swap');
  assert.equal(bustReleased[0], bustReserved[0]);

  // 3. Bust absent -> retires active bust immediately & falls back silently to hero mesh.
  currentBust = null;
  await take(3, 2000);
  assert.equal(portrait.usingBust, false);
  assert.equal(portrait.stats.heroFallbacks, 1);
  assert.equal(bustWrapDisposed, 2, 'active bust wrapper retired on hero fallback');
  assert.equal(bustReleased.length, 2, 'active bust reservation released on hero fallback');
  assert.equal(bustReleased[1], bustReserved[1]);

  // 4. Exactly 6,000-vertex bust (exclusive upper bound) -> silent fallback to hero mesh.
  currentBust = bust6000;
  await take(4, 2500);
  assert.equal(portrait.usingBust, false);
  assert.equal(portrait.stats.heroFallbacks, 2);

  // 5. 6,001-vertex bust -> silent fallback to hero mesh.
  currentBust = bust6001;
  await take(5, 3000);
  assert.equal(portrait.usingBust, false);
  assert.equal(portrait.stats.heroFallbacks, 3);

  // 6. Bust refused by bind() -> immediately rolls back reserveBust & disposes unused wrapper.
  currentBust = bust as unknown as T.BufferGeometry;
  allowBustBind = false;
  await take(6, 3500);
  assert.equal(portrait.usingBust, false);
  assert.equal(portrait.stats.heroFallbacks, 4);
  assert.equal(boundNames.at(-1), 'chimp-portrait');
  assert.equal(bustReserved.length, 3);
  assert.equal(bustReleased.length, 3, 'bind refusal rolled back reserveBust immediately');
  assert.equal(bustReleased[2], bustReserved[2]);
  assert.equal(bustWrapDisposed, 3, 'unused bust wrapper disposed immediately on bind refusal');

  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  portrait.dispose();
  assert.equal(scene.getObjectByName('chimp-portrait-bust'), undefined, 'bust mesh cleaned up on dispose');
  assert.equal(sum(bustReserved) - sum(bustReleased), 0, 'net bust ledger balance is 0 after dispose');
  lod0.dispose(); bust.dispose(); bust5999.dispose(); bust6000.dispose(); bust6001.dispose(); badNormalBust.dispose();
});

test('portrait bust distinct bindBust path and runtime rejection of unpaired reserveBust', async () => {
  const lod0 = buildChimpGeometry(0.015).geometry;
  const bust = slicePortraitBustFromBody(lod0);
  if (!bust) assert.fail('sliced bust built from LOD0');

  const pixels = new Uint16Array(PORTRAIT_READBACK_BYTES / 2);
  for (let y = 0; y < PORTRAIT_SIZE; y++) for (let x = 0; x < PORTRAIT_SIZE; x++) {
    const v = [0.25, 0.2, 0.15, 1.0].map(c => T.DataUtils.toHalfFloat(c));
    pixels.set(v, (y * PORTRAIT_ROW + x) * 4);
  }
  const makeStubRenderer = () => {
    let rt: T.RenderTarget | null = null;
    return {
      getRenderTarget: () => rt, setRenderTarget: (t: T.RenderTarget | null) => { rt = t; },
      getClearColor: (c: T.Color) => c.setHex(0), getClearAlpha: () => 1, setClearColor() {},
      compileAsync: async () => {},
      render() {},
      readRenderTargetPixelsAsync: async () => pixels,
    } as unknown as PortraitRenderer;
  };
  const source = {
    portrait: (_id: number, out: PortraitSubject) => {
      out.head.set(0, 1.1, 0); out.face.set(0, 0, 1); out.up.set(0, 1, 0); out.size = 1.5;
      return true;
    },
  };
  const makeStubCanvas = () => {
    let puts = 0;
    const canvas = {
      width: 0, height: 0, hidden: true, dataset: {} as Record<string, string>,
      getContext: () => ({
        createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
        putImageData() { puts++; },
      }),
    } as unknown as HTMLCanvasElement;
    return { canvas, getPuts: () => puts };
  };

  // 1) Distinct bindBust path: invoked for bust draws (never for hero fallback); hero fallback uses bind(heroMesh).
  {
    const scene = new T.Scene();
    const heroMesh = new T.InstancedMesh(lod0 as unknown as T.BufferGeometry, new T.NodeMaterial(), 1);
    heroMesh.name = 'chimp-portrait';
    heroMesh.layers.set(PORTRAIT_LAYER);
    heroMesh.geometry.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([2]), 1));
    heroMesh.geometry.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
    scene.add(heroMesh);
    let currentBust: T.BufferGeometry | null = bust as unknown as T.BufferGeometry;
    let bindCalls = 0, bindBustCalls = 0;
    const bustMat = new T.NodeMaterial();
    const heroMat = new T.NodeMaterial();
    const portrait = createGpuPortrait({
      renderer: makeStubRenderer(), scene,
      bind: (mesh) => { bindCalls++; mesh.material = heroMat; return true; },
      bindBust: (mesh, raw) => { bindBustCalls++; assert.equal(raw, bust as unknown as T.BufferGeometry); mesh.material = bustMat; return true; },
      reserve: () => true,
      bust: () => currentBust,
    });
    const { canvas, getPuts } = makeStubCanvas();

    const take = async (id: number, now: number) => {
      portrait.request(id, canvas);
      portrait.render(source, now, true);
      await new Promise(r => setTimeout(r, 0));
      portrait.render(source, now + 16, true);
      await new Promise(r => setTimeout(r, 0));
    };

    await take(1, 1000);
    assert.ok(bindBustCalls >= 1, 'bust draw uses distinct bindBust hook');
    assert.equal(bindCalls, 0, 'hero bind not called when bindBust succeeds');
    assert.equal(portrait.stats.bustDraws, 1);
    assert.equal(getPuts(), 1);
    const bustCallsAfterBustDraw = bindBustCalls;

    // Hero fallback uses bind(heroMesh), not bindBust.
    currentBust = null;
    await take(2, 2000);
    assert.equal(bindBustCalls, bustCallsAfterBustDraw, 'bindBust not called during hero fallback');
    assert.ok(bindCalls >= 1, 'hero fallback uses host.bind');
    assert.equal(portrait.stats.heroFallbacks, 1);

    portrait.dispose();
    bustMat.dispose();
    heroMat.dispose();
  }

  // 2) Unpaired reserveBust (missing releaseBust, forced past TS via cast): rejected before calling reserveBust.
  {
    const scene = new T.Scene();
    const heroMesh = new T.InstancedMesh(lod0 as unknown as T.BufferGeometry, new T.NodeMaterial(), 1);
    heroMesh.name = 'chimp-portrait';
    heroMesh.layers.set(PORTRAIT_LAYER);
    heroMesh.geometry.setAttribute('aSlot', new T.InstancedBufferAttribute(new Float32Array([2]), 1));
    heroMesh.geometry.setAttribute('aLodFade', new T.InstancedBufferAttribute(new Float32Array([1]), 1));
    scene.add(heroMesh);
    let reserveBustCalls = 0;
    const unpairedHost = {
      renderer: makeStubRenderer(), scene,
      bind: () => true,
      reserve: () => true,
      bust: () => bust as unknown as T.BufferGeometry,
      reserveBust: () => { reserveBustCalls++; return true; },
    } as unknown as Parameters<typeof createGpuPortrait>[0];
    const portrait = createGpuPortrait(unpairedHost);
    const { canvas } = makeStubCanvas();

    portrait.request(1, canvas);
    portrait.render(source, 1000, true);
    await new Promise(r => setTimeout(r, 0));
    portrait.render(source, 1016, true);
    await new Promise(r => setTimeout(r, 0));
    assert.equal(reserveBustCalls, 0, 'unpaired reserveBust must never be invoked without releaseBust');
    assert.equal(portrait.stats.bustDraws, 0);
    assert.equal(portrait.stats.heroFallbacks, 1, 'unpaired reserveBust falls back silently to hero');
    portrait.dispose();
  }

  lod0.dispose();
  bust.dispose();
});
