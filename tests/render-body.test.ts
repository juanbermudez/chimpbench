// Stage W3 (five defects of the body): mesh and pose checks at every mesh level. The eye paint itself is fragment
// shader code; what is checked here is that the region it paints is the nearest surface over the iris at every
// level and age, and that the per-vertex eye mask could never have done the job.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import type { BufferGeometry } from 'three';
import type { Chimp, World } from '../src/types';
import { bodyLodFade, type Anim, type CreatureFrame } from '../src/render/creatures';
import { createFX } from '../src/render/creatures/fx';
import { createSocial } from '../src/render/creatures/social';
import { createSelection } from '../src/render/creatures/selection';
import { EAR, EYE, HERO_FACE, HERO_SPACING, buildChimpGeometry } from '../src/render/creatures/body';
import { preToneMapped } from '../src/render/creatures/util';
import { EYE_FRONT, EYE_RIM, createChimpMaterials, createSilhouetteMaterial } from '../src/render/creatures/material';
import { CLIPS, Pw, type PoseCtx } from '../src/render/creatures/poses';
import { B, BIND, BONE_COUNT, OFFSET, PARENT, PI, ROW, bonePoint, computeMorph, createFK, createMorph, createPose, lowestPoint, solveFK } from '../src/render/creatures/rig';
import { readFileSync } from 'node:fs';
import { parseHeroChimpGlb } from '../src/render/creatures/hero-gltf';
import { BODY_LEVELS, bodyLevel, geometryHash } from './helpers/rig-fixture';

test('only the depth-tested ring and tether move after DoF, keeping the drawn height and renderer state', () => {
  const parent = new THREE.Group(), camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 5, 3); camera.updateMatrixWorld();
  const selection = createSelection(parent, { groundHeight: () => 1 });
  const frame: CreatureFrame = { camera, selectedId: 1, elapsed: 2, dt: 0, simRate: 1, playbackRate: 1, daylight: 1,
    rain: 0, highlightTroopId: null, layers: { labels: false, social: false, perception: false }, closeView: true };
  const a = { morph: createMorph(), bx: 0, by: 4, bz: 0, x: 0, z: 0, elevated: 3, carry: 0, fade: 0, px: 120,
    chimp: { targetId: 2 }, head: new THREE.Vector3(0, 4.8, 0) } as Anim;
  const anims = new Map([[1, a], [2, { ...a, x: 2, head: new THREE.Vector3(2, 5, 0) }]]);
  const update = () => selection.update(frame, anims, {} as World, 0);
  update();
  const group = parent.getObjectByName('selection')!, accents = group.getObjectByName('selection-accents')!;
  const ring = accents.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  const tether = accents.children[1] as THREE.Line<THREE.BufferGeometry, THREE.ShaderMaterial>;
  const { uColor, uModelColor } = ring.material.uniforms;
  const mainGold = uColor.value.clone(), mainModelGold = uModelColor.value.clone();
  for (const mesh of [ring, tether]) {
    assert.ok(mesh.visible && mesh.material.depthTest && !mesh.material.depthWrite);
    assert.match(mesh.material.fragmentShader, /faceAlpha\(uFace\)/);
    assert.equal(mesh.material.uniforms.uPostDof.value, false);
    assert.match(mesh.material.fragmentShader, /if \(!uPostDof\)\s*\{\s*#include <tonemapping_fragment>\s*#include <colorspace_fragment>/);
    assert.ok(mesh.material.uniforms.uFace.value.w > 0);
  }
  assert.match(ring.material.fragmentShader, /fwidth\(r\)/);
  assert.equal(ring.position.y, 4.05);
  assert.ok(ring.scale.x < 0.5);
  assert.doesNotMatch(ring.material.fragmentShader, /uTime|fract\(/);
  let draws = 0;
  const renderer = { autoClear: true, render(scene: THREE.Scene, cam: THREE.Camera) {
    assert.equal(renderer.autoClear, false);
    assert.equal(cam, camera);
    assert.deepEqual(scene.children, [accents]);
    draws++;
  } } as unknown as THREE.WebGLRenderer;
  const render = () => selection.renderOverlay(renderer, camera);
  render();
  assert.equal(draws, 0);
  selection.setOverlayPass(true);
  for (const mesh of [ring, tether]) {
    assert.ok(mesh.material.depthTest && !mesh.material.depthWrite);
    assert.equal(mesh.material.uniforms.uPostDof.value, true);
    assert.equal(mesh.material.uniforms.uColor.value.getHex(THREE.LinearSRGBColorSpace), 0xe2bf79);
  }
  assert.equal(uModelColor.value.getHex(THREE.LinearSRGBColorSpace), 0xefd6a3);
  a.elevated = 0; a.carry = 1; update();
  assert.equal(ring.position.y, 4.05);
  assert.ok(!group.children.includes(accents) && group.children.length === 1);
  render();
  assert.equal(draws, 1);
  assert.equal(renderer.autoClear, true);
  frame.selectedId = null; update(); render();
  assert.equal(draws, 1);
  frame.selectedId = 1; frame.closeView = false; a.carry = 0; update();
  assert.equal(ring.position.y, 1.05);
  assert.equal(ring.material.uniforms.uFace.value.w, 0);
  renderer.render = () => { throw new Error('render failed'); };
  assert.throws(render, /render failed/);
  assert.equal(renderer.autoClear, true);
  selection.setOverlayPass(false);
  assert.deepEqual(uColor.value, mainGold);
  assert.deepEqual(uModelColor.value, mainModelGold);
  assert.equal(tether.material.uniforms.uPostDof.value, false);
  assert.equal(accents.parent, group);
  render();
  selection.setOverlayPass(true); selection.dispose();
  assert.equal(accents.parent, null);
  assert.equal(parent.children.length, 0);
});

test('preToneMapped defaults to Khronos PBR Neutral so #e2bf79 accents match the post grade', () => {
  const applyNeutral = (c: THREE.Color) => {
    let r = c.r, g = c.g, b = c.b;
    const x = Math.min(r, g, b);
    const offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
    r -= offset; g -= offset; b -= offset;
    const peak = Math.max(r, g, b);
    if (peak >= 0.76) {
      const d = 0.24, newPeak = 1 - d * d / (peak + d - 0.76), s = newPeak / peak;
      r *= s; g *= s; b *= s;
      const sat = 1 - 1 / (0.15 * (peak - newPeak) + 1);
      r += (newPeak - r) * sat; g += (newPeak - g) * sat; b += (newPeak - b) * sat;
    }
    return [r, g, b].map(v => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
  };
  for (const hex of ['#e2bf79', '#efd6a3']) {
    const target = new THREE.Color(hex).getRGB({ r: 0, g: 0, b: 0 }, THREE.SRGBColorSpace);
    const neutralLin = preToneMapped(hex, new THREE.Color());
    const acesLin = preToneMapped(hex, new THREE.Color(), 'aces');
    const out = applyNeutral(neutralLin);
    assert.ok(Math.hypot(out[0] - target.r, out[1] - target.g, out[2] - target.b) < 2e-3, `Neutral round-trip for ${hex}`);
    const diffSq = (neutralLin.r - acesLin.r) ** 2 + (neutralLin.g - acesLin.g) ** 2 + (neutralLin.b - acesLin.b) ** 2;
    assert.ok(diffSq > 1e-3, `${hex} differs between Neutral and ACES inverse`);
  }
});

test('community rings and links follow the overlay, receding on both sides of the focal plane and not at it', () => {
  const parent = new THREE.Group(), ctx = { groundHeight: () => 0, scene: new THREE.Scene(), world: {} as World, container: {} as HTMLElement, treeAnchor: () => false };
  const social = createSocial(parent, ctx), group = parent.getObjectByName('social')!;
  const fx = createFX(parent, ctx), effects = parent.getObjectByName('fx')!;
  const wave = effects.children.find((child): child is THREE.Mesh<THREE.InstancedBufferGeometry> =>
    child instanceof THREE.Mesh && child.geometry.hasAttribute('aRing') && child.material.depthTest)!;
  wave.geometry.instanceCount = 1;
  wave.geometry.getAttribute('aRing').setXYZW(0, 0, 0, -3, 2);
  wave.geometry.getAttribute('aStyle').setY(0, 1);
  const [rings, xray] = group.children.filter(child => child instanceof THREE.InstancedMesh);
  const links = group.children.find(child => child instanceof THREE.LineSegments)!;
  const selection = createSelection(parent, ctx);
  const camera = new THREE.PerspectiveCamera();
  camera.focus = 3;
  const alpha = rings.geometry.getAttribute('aDisc');
  rings.count = 4;
  for (let i = 0; i < 2; i++) {
    rings.setMatrixAt(i, new THREE.Matrix4().makeTranslation(0, 0, -3 - 14 * i));
    alpha.setX(i, 0.2);
  }
  // Two discs near the lens, well in front of the focus: one on the optical axis and one at the frame's edge.
  rings.setMatrixAt(2, new THREE.Matrix4().makeTranslation(0, 0, -0.9));
  rings.setMatrixAt(3, new THREE.Matrix4().makeTranslation(0.55, 0, -0.9));
  alpha.setX(2, 0.2); alpha.setX(3, 0.2);
  selection.setOverlayPass(true);
  const frame: CreatureFrame = { camera, closeView: true, selectedId: null, elapsed: 1, dt: 0, simRate: 1, playbackRate: 1,
    daylight: 1, rain: 0, highlightTroopId: null, layers: { labels: false, social: false, perception: false } };
  selection.update(frame, new Map(), ctx.world, 0);
  assert.ok(rings.parent instanceof THREE.Scene);
  assert.match(rings.material.fragmentShader, /fwidth\(r\)/);
  assert.equal(rings.material.uniforms.uPostDof.value, true);
  assert.notEqual(rings.material.uniforms.uGold, xray.material.uniforms.uGold);
  assert.equal(links.parent, rings.parent);
  assert.equal(wave.parent, rings.parent);
  assert.ok(wave.geometry.getAttribute('aStyle').getY(0) < 0.6);
  assert.equal(xray.parent, group);
  assert.ok(Math.abs(alpha.getX(0) - 0.2) < 1e-6, 'a disc at the focus keeps its alpha');
  assert.ok(alpha.getX(1) > 0 && alpha.getX(1) < alpha.getX(0) / 4, 'far behind the focus it recedes');
  assert.ok(alpha.getX(2) > 0 && alpha.getX(2) < 0.5 * alpha.getX(0), `near the lens it recedes too (${alpha.getX(2).toFixed(3)})`);
  assert.ok(alpha.getX(3) < alpha.getX(2), 'and more at the edge of the frame');
  const a = { morph: createMorph(), bx: 0, by: 0, bz: -3, fade: 0, px: 120, carry: 0, elevated: 0,
    head: new THREE.Vector3(0, 1, -3), chimp: { targetId: -1 } } as Anim;
  frame.selectedId = 1;
  selection.update(frame, new Map([[1, a]]), ctx.world, 0);
  assert.equal(alpha.getX(0), 0, 'no community disc beneath the selection');
  const uniforms = (wave.material as THREE.ShaderMaterial).uniforms;
  assert.equal(uniforms.uFocusDepth.value, 3);
  assert.deepEqual(uniforms.uBody.value.toArray(), [0, 0.5, -3, a.morph.size]);
  frame.closeView = false;
  selection.update(frame, new Map([[1, a]]), ctx.world, 0);
  assert.equal(uniforms.uFocusDepth.value, 0);
  selection.setOverlayPass(false);
  assert.equal(rings.parent, group);
  assert.equal(links.parent, group);
  assert.equal(wave.parent, effects);
  selection.dispose(); social.dispose(); fx.dispose();
});

// The levels the creature layer builds (creatures.ts LOD_RES, the coarse level and the shadow and x-ray proxy).
test('close and selected LOD blends keep one complete opaque surface at every Bayer rank', () => {
  const { material } = createChimpMaterials(1);
  assert.ok(material.depthWrite && !material.transparent && material.opacity === 1);
  for (let step = 1; step <= 60; step++) {
    const k = step / 60;
    for (let rank = 0; rank < 16; rank++) {
      const threshold = (rank + 0.5) / 16;
      const incoming = threshold >= -bodyLodFade(k, true, true);
      const outgoing = threshold < bodyLodFade(k, false, true);
      assert.ok(k > 0.5 ? outgoing : incoming, `step ${step}, rank ${rank}`);
      assert.notEqual(threshold >= -bodyLodFade(k, true, false), threshold < bodyLodFade(k, false, false));
    }
  }
});

// Opt-in pixel check. Uses the same local Chrome installation as the shot scripts.
// WB_COAT=1 pnpm exec tsx --test --test-name-pattern='forest coat' tests/render-body.test.ts
if (process.env.WB_COAT === '1') test('forest coat contrast and two-pixel silhouette stay within the lighting budget', async t => {
  const playwright = '../scripts/lib/playwright.mjs';
  const { chromium } = await import(playwright);
  const { createServer } = await import('vite');
  const server = await createServer({ configFile: false, envFile: false, logLevel: 'error',
    server: { host: '127.0.0.1', hmr: false } });
  t.after(() => server.close());
  await server.listen();
  const browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--enable-unsafe-swiftshader'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  const shots = {
    'close-rain-e6': 'view=close&hour=10&pause=1&t=5&rain=0.8&cloud=0.95&weather=rain',
    'close-dusk-e7': 'view=close&hour=18.3&pause=1&t=5',
    'cinematic-e10': 'view=cinematic&hour=10&pause=0',
    'close-night': 'view=close&hour=21.5&pause=1&t=5',
  };
  const url = server.resolvedUrls!.local[0] + 'src/render/env/harness.html?advance=3&auto=0&hud=0&quality=high&';
  for (const [name, query] of Object.entries(shots)) {
    await page.goto(url + query);
    await page.waitForFunction(() => (window as Window & { __scene?: import('../src/types').SceneAPI }).__scene?.getDiagnostics().drawCalls);
    const samples: Awaited<ReturnType<typeof measureCoat>> = await page.evaluate(measureCoat);
    t.diagnostic(name + ' ' + JSON.stringify(samples));
    assert.equal(samples.length, 3, name + ' needs three visible bodies');
    for (const { edge, contrast } of samples) {
      assert.ok(edge > 0 && edge <= 2, name + ' edge/interior ' + edge);
      assert.ok(contrast >= 1.4 && Number.isFinite(contrast), name + ' contrast ' + contrast);
    }
  }
});

// Executes inside the forest harness. Render a slot-ID pass with the original
// skinned geometry, camera, occluder depth and dither from the very same frame.
function measureCoat() {
  const api = (window as Window & { __scene?: import('../src/types').SceneAPI }).__scene!;
  const canvas = document.querySelector('canvas') as HTMLCanvasElement & { __env: {
    renderer: THREE.WebGLRenderer; scene: THREE.Scene; rig: { camera: THREE.Camera };
    post: { sceneTarget: THREE.WebGLRenderTarget; setAfterDofOverlay(x: null): void };
    creatures: import('../src/render/creatures').CreatureLayer;
  } };
  const { renderer, scene, rig, post, creatures } = canvas.__env, gl = renderer.getContext();
  const root = scene.getObjectByName('creatures')!, update = api.update, animate = creatures.update;
  let elapsed = 0;
  return new Promise<{ slot: number; edge: number; contrast: number }[]>((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Timed out waiting for a settled forest frame')), 30000);
    api.update = frame => {
      // Close shots freeze the visual clock. Let their camera and LOD blends
      // settle in simulation steps. Capture the moving shot at 2.5 s.
      elapsed += frame.dt;
      if ((frame.simRate ? frame.elapsed < 2.5 : elapsed < 1.2) || !root.getObjectByName('chimps-lod0')) return update(frame);
      clearTimeout(timeout);
      api.update = () => {};
      try {
        creatures.update = f => {
          animate(f);
          for (const name of ['social', 'selection', 'fx', 'chimps-xray-outline']) root.getObjectByName(name)!.visible = false;
          post.setAfterDofOverlay(null);
        };
        update(frame);
        const W = canvas.width, H = canvas.height, rgb = new Uint8Array(4 * W * H);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, rgb);
        const rt = post.sceneTarget, w = rt.width, h = rt.height;
        const body = (root.getObjectByName('chimps-lod2') as THREE.Mesh<THREE.BufferGeometry, THREE.Material>).material;
        const patch = body.onBeforeCompile;
        body.onBeforeCompile = (shader, r) => {
          patch(shader, r);
          shader.vertexShader = 'varying float slot;\n' + shader.vertexShader.replace('void main() {', 'void main() { slot = aSlot;');
          shader.fragmentShader = 'varying float slot;\n' + shader.fragmentShader.replace(/}\s*$/, 'gl_FragColor = vec4(1., cEye, slot + 1., 1.);\n}');
        };
        body.customProgramCacheKey = () => 'coat-mask';
        body.needsUpdate = true;
        scene.traverse(object => {
          const mat = (object as THREE.Mesh).material;
          if (!mat || mat === body) return;
          if (object.name.startsWith('chimps-shells')) object.visible = false;
          for (const m of Array.isArray(mat) ? mat : [mat]) m.colorWrite = false;
        });
        renderer.setOpaqueSort((a, b) => Number(a.material === body) - Number(b.material === body));
        scene.background = null;
        renderer.setRenderTarget(rt); renderer.setClearColor(0, 0); renderer.clear();
        renderer.render(scene, rig.camera);
        const ids = new Uint16Array(4 * w * h);
        renderer.readRenderTargetPixels(rt, 0, 0, w, h, ids);
        if (gl.getError()) throw Error('Failed to read coat mask');
        // The HDR target is binary16. Exclude partial MSAA coverage, whose RGB
        // mixes in forest pixels, and eyes. Neither counts as background.
        const partial = 255, eye = 254, mask = new Uint8Array(W * H);
        const boxes = new Map<number, { x0: number; x1: number; y0: number; y1: number; n: number }>();
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const j = 4 * (Math.floor((y + 0.5) * h / H) * w + Math.floor((x + 0.5) * w / W));
          if (!ids[j]) continue;
          const code = ids[j + 2], id = Math.round((1024 + (code & 1023)) * 2 ** ((code >> 10) - 25));
          if (ids[j] !== 0x3c00) { mask[y * W + x] = partial; continue; } // coverage < 1
          if (ids[j + 1] > 0x2e66) { mask[y * W + x] = eye; continue; } // eye mask > 0.1
          mask[y * W + x] = id;
          const box = boxes.get(id);
          if (!box) boxes.set(id, { x0: x, x1: x, y0: y, y1: y, n: 1 });
          else { box.x0 = Math.min(box.x0, x); box.x1 = Math.max(box.x1, x); box.y1 = y; box.n++; }
        }
        const linear = Array.from({ length: 256 }, (_, i) => i < 11 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4);
        const offsets = [-2, -1, 1, 2, -2 * W, 2 * W, -W, W, -W - 1, -W + 1, W - 1, W + 1];
        const samples = [];
        for (const [id, box] of [...boxes].sort((a, b) => b[1].n - a[1].n).slice(0, 3)) {
          const { x0, x1, y0, y1 } = box, dx = Math.floor((x1 - x0) / 2), dy = Math.floor((y1 - y0) / 2);
          let edge = 0, ne = 0, inside = 0, ni = 0, background = 0, nb = 0;
          for (let y = Math.max(0, y0 - dy); y <= Math.min(H - 1, y1 + dy); y++)
          for (let x = Math.max(0, x0 - dx); x <= Math.min(W - 1, x1 + dx); x++) {
            const i = y * W + x, j = 4 * i;
            const l = 0.2126 * linear[rgb[j]] + 0.7152 * linear[rgb[j + 1]] + 0.0722 * linear[rgb[j + 2]];
            if (mask[i] === id) {
              if (offsets.some(d => mask[i + d] !== id && mask[i + d] !== eye)) { edge += l; ne++; }
              else { inside += l; ni++; }
            } else if (!mask[i] && (x < x0 || x > x1 || y < y0 || y > y1)) { background += l; nb++; }
          }
          const coat = (edge + inside) / (ne + ni) + 0.005, bg = background / nb + 0.005;
          samples.push({ slot: id - 1, edge: (edge / ne) / (inside / ni), contrast: Math.max(coat / bg, bg / coat) });
        }
        resolve(samples);
      } catch (error) { reject(error); }
    };
  });
}

test('close up the selected ring keeps its contour but drops most of its glow, and dims at night; the RTS locator does not', () => {
  const parent = new THREE.Group(), camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 5, 3); camera.updateMatrixWorld();
  const selection = createSelection(parent, { groundHeight: () => 0 });
  const frame: CreatureFrame = { camera, selectedId: 1, elapsed: 2, dt: 0, simRate: 1, playbackRate: 1, daylight: 1,
    rain: 0, highlightTroopId: null, layers: { labels: false, social: false, perception: false }, closeView: true };
  const a = { morph: createMorph(), bx: 0, by: 0, bz: 0, x: 0, z: 0, elevated: 0, carry: 0, fade: 0, px: 120,
    chimp: { targetId: -1 }, head: new THREE.Vector3(0, 0.8, 0) } as Anim;
  const anims = new Map([[1, a]]);
  const ring = parent.getObjectByName('selection-accents')!.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  const u = ring.material.uniforms;
  assert.match(ring.material.fragmentShader, /float alpha = 0\.87 \* line \+ mix\(0\.13, 0\.035, uClose\) \* glow;/);
  selection.update(frame, anims, {} as World, 0);
  assert.equal(u.uClose.value, 1);
  const day = u.uStrength.value;
  frame.daylight = 0; selection.update(frame, anims, {} as World, 0);
  assert.ok(u.uStrength.value < day && u.uStrength.value >= 0.7 * day, `night close-up ${u.uStrength.value}`);
  frame.closeView = false; selection.update(frame, anims, {} as World, 0);
  assert.equal(u.uClose.value, 0);
  assert.equal(u.uStrength.value, 1, 'the RTS ring keeps full strength at night');
  selection.dispose();
});

test('hero portrait: a raised rim stands proud along the back and top of the solid ear; the finer levels alone', () => {
  assert.ok(LEVELS.find(l => l[0] === 'hero')![1] <= HERO_SPACING && LEVELS.find(l => l[0] === 'fine')![1] > HERO_SPACING);
  const ax = new THREE.Vector3(Math.cos(EAR.rotY), 0, -Math.sin(EAR.rotY)), az = new THREE.Vector3(Math.sin(EAR.rotY), 0, Math.cos(EAR.rotY));
  const out = (name: string, t: number, at: number) => {
    mesh(name);
    const m = new THREE.Mesh(built.get(name)!, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
    const hx = HERO_FACE.helix, phi = hx.from + (hx.to - hx.from) * t;
    const o = new THREE.Vector3(...EAR.c).addScaledVector(az, -Math.sin(phi) * EAR.r[2] * at).add(new THREE.Vector3(0, Math.cos(phi) * EAR.r[1] * at, 0)).addScaledVector(ax, 0.05);
    const hit = new THREE.Raycaster(o, ax.clone().negate()).intersectObject(m)[0];
    m.material.dispose();
    return hit ? hit.point.clone().sub(new THREE.Vector3(...EAR.c)).dot(ax) : -1;
  };
  for (const hero of ['hero', ASSET]) {
    let proud = 0;
    for (const t of [0.15, 0.35, 0.5, 0.65, 0.85]) {
      const rim = out(hero, t, HERO_FACE.helix.at) - out('fine', t, HERO_FACE.helix.at);
      assert.ok(rim > -0.0005, `${hero}, t ${t}: the hero rim never sinks below the plate (${(rim * 1000).toFixed(2)} mm)`);
      proud += rim / 5;
    }
    assert.ok(proud > 0.001, `${hero}: the rim stands ${(proud * 1000).toFixed(2)} mm proud on average`);
  }
  // The middle of the plate is the same solid plate on both levels; the asset's concha is a shallow hollow in it.
  assert.ok(Math.abs(out('hero', 0.5, 0) - out('fine', 0.5, 0)) < 0.0035, 'the plate centre is unchanged');
  const hollow = out('fine', 0.5, 0) - out(ASSET, 0.5, 0);
  assert.ok(hollow > 0.0005 && hollow < 0.0045, `asset concha ${(hollow * 1000).toFixed(2)} mm deep (a hollow, never through the plate)`);
});

const LEVELS: [name: string, spacing: number, lo: boolean][] = [['hero', 0.009, false], ['fine', 0.0125, false], ['mid', 0.019, true], ['coarse', 0.033, true], ['proxy', 0.045, true]];
const built = new Map<string, BufferGeometry>();
// Stage W6 (O): the sculpted hero asset (public/models/chimp-hero-adult.glb) as one more level, its compact attributes
// widened to floats so every geometry check below reads it as it reads the procedural levels.
const ASSET = 'asset';
{
  const file = readFileSync(new URL('../public/models/chimp-hero-adult.glb', import.meta.url));
  const g = await parseHeroChimpGlb(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer);
  const wide = new THREE.BufferGeometry();
  for (const [name, a] of Object.entries(g.attributes)) {
    const out = new Float32Array(a.count * a.itemSize);
    for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) out[i * a.itemSize + k] = a.getComponent(i, k);
    wide.setAttribute(name, new THREE.BufferAttribute(out, a.itemSize));
  }
  wide.setIndex(g.getIndex());
  built.set(ASSET, wide);
}
const NEAR = [...LEVELS.map(l => l[0]), ASSET];
const mesh = (name: string) => {
  let g = built.get(name);
  if (!g) { const [, h, lo] = LEVELS.find(l => l[0] === name)!; g = buildChimpGeometry(h, lo).geometry; built.set(name, g); }
  return { pos: g.getAttribute('position').array as Float32Array, nrm: g.getAttribute('normal').array as Float32Array, index: g.getIndex()!.array as ArrayLike<number>, regA: g.getAttribute('aRegA').array as Float32Array, regB: g.getAttribute('aRegB').array as Float32Array, si: g.getAttribute('aSkinIndex').array as Float32Array, sw: g.getAttribute('aSkinWeight').array as Float32Array };
};

test('every LOD has two flat brow shelves and a recessed central notch', () => {
  for (const name of NEAR) {
    mesh(name);
    const face = new THREE.Mesh(built.get(name)!, new THREE.MeshBasicMaterial());
    const front = (x: number) => new THREE.Raycaster(new THREE.Vector3(x, 1.185, 0.2), new THREE.Vector3(0, 0, -1)).intersectObject(face)[0].point.z;
    const top = (x: number, z: number) => new THREE.Raycaster(new THREE.Vector3(x, 1.3, z), new THREE.Vector3(0, -1, 0)).intersectObject(face)[0].point.y;
    assert.ok(Math.min(front(-0.024), front(0.024)) - front(0) > 0.002, name);
    const plane = [0.096, 0.102, 0.110, 0.115].map(z => top(0.024, z));
    assert.ok(Math.max(...plane) - Math.min(...plane) < 0.001, name);
    assert.ok(top(0.024, 0.106) - top(0, 0.106) > 0.001, name);
    face.material.dispose();
  }
});

test('every mesh level is closed and wound one way: no triangle faces inward', () => {
  for (const name of NEAR) {
    const { pos, index } = mesh(name);
    // Each directed edge is matched by the same number of opposite ones (a closed surface with one winding), and the
    // enclosed volume is positive (that winding is outward).
    const edges = new Map<number, number>();
    const n = pos.length / 3;
    let volume = 0;
    for (let t = 0; t < index.length; t += 3) {
      const a = index[t], b = index[t + 1], c = index[t + 2];
      for (const [u, v] of [[a, b], [b, c], [c, a]]) { const k = u < v ? u * n + v : v * n + u; edges.set(k, (edges.get(k) ?? 0) + (u < v ? 1 : -1)); }
      volume += (pos[a * 3] * (pos[b * 3 + 1] * pos[c * 3 + 2] - pos[b * 3 + 2] * pos[c * 3 + 1]) - pos[a * 3 + 1] * (pos[b * 3] * pos[c * 3 + 2] - pos[b * 3 + 2] * pos[c * 3]) + pos[a * 3 + 2] * (pos[b * 3] * pos[c * 3 + 1] - pos[b * 3 + 1] * pos[c * 3])) / 6;
    }
    let unmatched = 0;
    for (const v of edges.values()) if (v !== 0) unmatched++;
    assert.equal(unmatched, 0, `${name}: edges without an opposite partner`);
    assert.ok(volume > 0.02 && volume < 0.06, `${name}: body volume ${volume.toFixed(4)} m3`);
  }
});

test('ear: no line of sight onto the outer face sees into the mesh, and the plate is whole on the three near levels', () => {
  const ax = [Math.cos(EAR.rotY), 0, -Math.sin(EAR.rotY)], az = [Math.sin(EAR.rotY), 0, Math.cos(EAR.rotY)]; // plate-local x and z in bind space
  for (const [name, , lo] of [...LEVELS, [ASSET, 0, false] as const]) {
    const { pos, index } = mesh(name);
    let inward = 0, absent = 0, rays = 0;
    for (let i = -4; i <= 4; i++) for (let j = -4; j <= 4; j++) {
      if ((i / 4) ** 2 + (j / 4) ** 2 > 1) continue;
      const u = i / 4 * 0.7 * EAR.r[1], v = j / 4 * 0.7 * EAR.r[2];
      const o = [EAR.c[0] + ax[0] * 0.04 + az[0] * v, EAR.c[1] + u, EAR.c[2] + ax[2] * 0.04 + az[2] * v], d = [-ax[0], 0, -ax[2]];
      // Nearest triangle on the ray (Möller–Trumbore) and whether it faces the viewer.
      let best = Infinity, facing = true;
      for (let t = 0; t < index.length; t += 3) {
        const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3;
        if (pos[a + 1] < 1.08 || pos[a + 1] > 1.21) continue;
        const e1 = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]], e2 = [pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]];
        const p = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
        const det = e1[0] * p[0] + e1[1] * p[1] + e1[2] * p[2];
        if (Math.abs(det) < 1e-14) continue;
        const tv = [o[0] - pos[a], o[1] - pos[a + 1], o[2] - pos[a + 2]];
        const bu = (tv[0] * p[0] + tv[1] * p[1] + tv[2] * p[2]) / det;
        if (bu < 0 || bu > 1) continue;
        const q = [tv[1] * e1[2] - tv[2] * e1[1], tv[2] * e1[0] - tv[0] * e1[2], tv[0] * e1[1] - tv[1] * e1[0]];
        const bv = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) / det;
        if (bv < 0 || bu + bv > 1) continue;
        const tt = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / det;
        if (tt > 0 && tt < best) { best = tt; facing = (e1[1] * e2[2] - e1[2] * e2[1]) * d[0] + (e1[2] * e2[0] - e1[0] * e2[2]) * d[1] + (e1[0] * e2[1] - e1[1] * e2[0]) * d[2] < 0; }
      }
      rays++;
      if (best < 1 && !facing) inward++;
      else if (best > 0.04 + EAR.r[0] * (lo ? 1.45 : 1)) absent++; // nothing within the plate: the ear is missing here
    }
    assert.equal(rays, 49);
    assert.equal(inward, 0, `${name}: lines of sight that meet an inward-facing triangle first`);
    if (name === 'hero' || name === 'fine' || name === 'mid' || name === ASSET) assert.equal(absent, 0, `${name}: lines of sight that meet no ear`);
  }
});

/** Bind-pose skinning with a morph (identity rotations), as the vertex shader does it; returns skinned positions and joints. */
function skinned(m: ReturnType<typeof createMorph>, pos: Float32Array, si: Float32Array, sw: Float32Array) {
  const jp = new Float32Array(BONE_COUNT * 3);
  for (let b = 0; b < BONE_COUNT; b++) { const p = PARENT[b]; for (let k = 0; k < 3; k++) jp[b * 3 + k] = p < 0 ? BIND[b * 3 + k] : jp[p * 3 + k] + OFFSET[b * 3 + k] * m.len[p]; }
  const sp = new Float32Array(pos.length);
  for (let v = 0; v < pos.length / 3; v++) for (let s = 0; s < 4; s++) { const b = si[v * 4 + s], w = sw[v * 4 + s]; if (!w) continue; for (let k = 0; k < 3; k++) sp[v * 3 + k] += w * (jp[b * 3 + k] + m.scale[b * 3 + k] * (pos[v * 3 + k] - BIND[b * 3 + k])); }
  return { sp, jp };
}

test('eye: the paint region (the eyeball sphere in bind space) is the nearest surface over most of the iris, at every age and level', () => {
  const young = (age: number, sex: 'male' | 'female') => ({ age, sex, appearance: { fur: 0.5, face: 0.5, build: 0.5, brow: 0.5, ears: 0.5 } }) as unknown as Chimp;
  const cover: string[] = [];
  for (const name of ['hero', 'fine', 'mid', 'coarse', ASSET]) {
    const { pos, index, regA, si, sw } = mesh(name);
    // The old gate: the per-vertex eye mask, a weight-normalised mean that never reaches one half on the eyeball.
    let maxMask = 0;
    for (let v = 0; v < pos.length / 3; v++) maxMask = Math.max(maxMask, regA[v * 4 + 1]);
    assert.ok(maxMask < 0.5, `${name}: vertex eye mask peaks at ${maxMask.toFixed(2)}`);
    for (const [age, sex] of [[0.3, 'female'], [2, 'male'], [7, 'male'], [25, 'male']] as const) {
      const m = createMorph(); computeMorph(young(age, sex), m);
      const { sp, jp } = skinned(m, pos, si, sw);
      // Front view of the left eye: a small z-buffer in the head's scaled frame, 16 px to the eyeball radius.
      const hs = m.scale[B.head * 3];
      const ec = [0, 1, 2].map(k => jp[B.head * 3 + k] + m.scale[B.head * 3 + k] * (EYE.c[k] - BIND[B.head * 3 + k]));
      const N = 48, px = EYE.r * hs / 16;
      const zb = new Float32Array(N * N).fill(-1e9), painted = new Uint8Array(N * N);
      for (let t = 0; t < index.length; t += 3) {
        const a = index[t], b = index[t + 1], c = index[t + 2];
        const ax = (sp[a * 3] - ec[0]) / px + N / 2, ay = (sp[a * 3 + 1] - ec[1]) / px + N / 2, bx = (sp[b * 3] - ec[0]) / px + N / 2, by = (sp[b * 3 + 1] - ec[1]) / px + N / 2, cx = (sp[c * 3] - ec[0]) / px + N / 2, cy = (sp[c * 3 + 1] - ec[1]) / px + N / 2;
        const x0 = Math.max(0, Math.floor(Math.min(ax, bx, cx))), x1 = Math.min(N - 1, Math.ceil(Math.max(ax, bx, cx))), y0 = Math.max(0, Math.floor(Math.min(ay, by, cy))), y1 = Math.min(N - 1, Math.ceil(Math.max(ay, by, cy)));
        if (x0 > x1 || y0 > y1) continue;
        const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
        if (Math.abs(den) < 1e-12) continue;
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const u = ((by - cy) * (x + 0.5 - cx) + (cx - bx) * (y + 0.5 - cy)) / den, v = ((cy - ay) * (x + 0.5 - cx) + (ax - cx) * (y + 0.5 - cy)) / den, w = 1 - u - v;
          if (u < 0 || v < 0 || w < 0) continue;
          const z = u * sp[a * 3 + 2] + v * sp[b * 3 + 2] + w * sp[c * 3 + 2];
          if (z <= zb[y * N + x]) continue;
          zb[y * N + x] = z;
          // The material's gate at this fragment (material.ts): inside the eyeball sphere in bind space plus half its
          // rim, the rim being deeper straight in front of the iris.
          const bx0 = u * pos[a * 3] + v * pos[b * 3] + w * pos[c * 3], by0 = u * pos[a * 3 + 1] + v * pos[b * 3 + 1] + w * pos[c * 3 + 1], bz0 = u * pos[a * 3 + 2] + v * pos[b * 3 + 2] + w * pos[c * 3 + 2];
          const ex = Math.abs(bx0) - EYE.c[0], ey = by0 - EYE.c[1], rho = Math.hypot(ex, ey), k = Math.max(0, Math.min(1, (rho - EYE_FRONT[1]) / (EYE_FRONT[2] - EYE_FRONT[1])));
          painted[y * N + x] = Math.hypot(ex, ey, bz0 - EYE.c[2]) < EYE.r + EYE_FRONT[0] * (1 - k * k * (3 - 2 * k)) + (EYE_RIM[0] + EYE_RIM[1]) / 2 ? 1 : 0;
        }
      }
      let disc = 0, on = 0;
      for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { if (Math.hypot(x + 0.5 - N / 2, y + 0.5 - N / 2) > 12.6) continue; disc++; on += painted[y * N + x]; } // iris radius 0.0098 of 0.0124
      cover.push(`${name} ${age}: ${(on / disc * 100).toFixed(0)}%`);
      // W3_PRINT=1 reports the coverage at each age. Coarse samples the brow
      // along its midline so it can retain the notch and both eyeballs.
      const least = name === 'hero' || name === 'fine' || name === ASSET ? 0.9 : name === 'mid' ? 0.6 : 0.45;
      assert.ok(on / disc > least, `${name}, ${age} y: ${(on / disc * 100).toFixed(0)}% of the iris disc is eye paint`);
    }
  }
  if (process.env.W3_PRINT) console.log(cover.join(', '));
});

test('swelling faces backward at hip height and the tail tuft sits above it, in the knuckle-walking stance', () => {
  const th = 1.1, c = Math.cos(th), s = Math.sin(th); // hips pitch of poses.ts quadStance
  const J = [BIND[B.hips * 3], BIND[B.hips * 3 + 1], BIND[B.hips * 3 + 2]];
  for (const name of ['hero', 'fine', 'mid', ASSET]) {
    const { pos, nrm, regA, regB } = mesh(name);
    const centre = (arr: Float32Array, k: number) => {
      let sw = 0, cy = 0, cz = 0, ny = 0, nz = 0;
      for (let v = 0; v < pos.length / 3; v++) { const w = arr[v * 4 + k]; if (w < 0.5) continue; sw += w; cy += pos[v * 3 + 1] * w; cz += pos[v * 3 + 2] * w; ny += nrm[v * 3 + 1] * w; nz += nrm[v * 3 + 2] * w; }
      const dy = cy / sw - J[1], dz = cz / sw - J[2];
      return { n: sw, above: dy * c - dz * s, behind: -(dy * s + dz * c), up: (ny * c - nz * s) / sw, back: -(ny * s + nz * c) / sw };
    };
    const swell = centre(regA, 3), tuft = centre(regB, 0);
    assert.ok(swell.n > 10 && tuft.n > 4, `${name}: masks have vertices`);
    assert.ok(Math.abs(swell.above) < 0.04, `${name}: swelling ${swell.above.toFixed(3)} m above the hip joint`); // it was 0.088 above: on the back
    assert.ok(swell.behind > 0.09 && swell.back > 0.85 && swell.up < 0.3, `${name}: swelling behind ${swell.behind.toFixed(3)}, faces back ${swell.back.toFixed(2)}`);
    assert.ok(tuft.above > swell.above + 0.03 && tuft.above < 0.09, `${name}: tuft ${tuft.above.toFixed(3)} m above the hip joint`); // it was 0.112, facing up
    assert.ok(tuft.behind > 0.08 && tuft.back > 0.7, `${name}: tuft behind ${tuft.behind.toFixed(3)}, faces back ${tuft.back.toFixed(2)}`);
  }
});

const ctx = (over: Partial<PoseCtx>): PoseCtx => ({ t: 0, time: 0, phase: 0, speedU: 0, freq: 0, seed: 0.3, stage: 'adult', male: true, age: 24, injury: 0, mood: 'calm', energy: 1, vocal: null, hasTarget: false, tx: 0, ty: 0, tz: 0, tdist: 99, tsize: 1, role: 0, inTree: false, wet: 0, stride: 0, lp: 0.6, lapse: 0, settle: 0, pb: new Float32Array(15), hasBones: false, pairT: 0, side: 1, ...over });

test('knuckle-walking hand: the middle finger segment lies level and the wrist keeps the height it had', () => {
  const m = createMorph(), fk = createFK(), pose = createPose(), w = new Pw().bind(pose), T = new Float32Array(3);
  const read = (clip: string, over: Partial<PoseCtx> = {}) => {
    w.reset(); CLIPS[clip](w, ctx(over));
    solveFK(pose, m, fk);
    const lift = -lowestPoint(fk, m) * pose.v[PI.ground];
    bonePoint(fk, m, B.fingL2, 0, -0.043, -0.002, T); // tip of the middle and end segment (its bind offset from the finger joint)
    const jy = fk.p[B.fingL2 * 3 + 1], jz = fk.p[B.fingL2 * 3 + 2];
    return { lift, wrist: fk.p[B.handL * 3 + 1] + lift, joint: jy + lift, slope: Math.atan2(T[1] - jy, Math.abs(T[2] - jz)) * 180 / Math.PI, tipBehind: jz - T[2] };
  };
  const stand = read('stand');
  // Unit space, adult male of size 1. Before W3 (commit dea2643): lift 0.028404, wrist 0.158404, slope +23.9 degrees
  // (the hand stood on one joint with the segment pointing up and back).
  assert.ok(Math.abs(stand.lift - 0.028404) < 5e-6, `ground snap ${stand.lift}`);
  assert.ok(Math.abs(stand.wrist - 0.158404) < 5e-6, `wrist height ${stand.wrist}`);
  assert.ok(stand.slope < 0 && stand.slope > -3, `middle segment slope ${stand.slope.toFixed(2)} degrees`);
  assert.ok(stand.tipBehind > 0.04, 'the segment points back, under the wrist');
  // The walk plants the same hand: a stance limb's wrist height is the standing one.
  const walk = read('walk', { phase: 0.1, speedU: 0.8, stride: 0.55, freq: 1.45 });
  assert.ok(Math.abs(walk.joint - stand.joint) < 0.02, 'walk keeps the finger joint near the ground');
});

// Added by the stage's review. The body is lifted until its lowest ground probe touches (rig.ts lowestPoint), so a
// finger pose can move the whole animal. The reference is the same pose with the finger bones put back to the hook
// they had before W3 (0.3 and 1.65 rad of flexion): nothing is typed in.
test('knuckle pose: stand, walk, sneak and patrol keep the ground snap of the old hook hand over a whole stride; the gallop stays within 5 mm', () => {
  const m = createMorph(), fk = createFK(), pose = createPose(), w = new Pw().bind(pose);
  const snaps = (clip: string, over: Partial<PoseCtx>) => {
    w.reset(); CLIPS[clip](w, ctx(over));
    solveFK(pose, m, fk);
    const now = -lowestPoint(fk, m) * pose.v[PI.ground], wrist = fk.p[B.handL * 3 + 1] + now;
    w.r(B.fingL, 0.3).r(B.fingL2, 1.65).r(B.fingR, 0.3).r(B.fingR2, 1.65);
    solveFK(pose, m, fk);
    const hook = -lowestPoint(fk, m) * pose.v[PI.ground];
    return { now, hook, wrist, wristHook: fk.p[B.handL * 3 + 1] + hook };
  };
  const stand = snaps('stand', {});
  assert.ok(Math.abs(stand.hook - 0.028404) < 5e-6, `the reference is the pre-W3 stance: ${stand.hook}`);
  const GAITS: [string, Partial<PoseCtx>][] = [['stand', {}], ['walk', { speedU: 0.8, stride: 0.55, freq: 1.45 }], ['walk', { speedU: 0.4, stride: 0.3, freq: 1.2 }], ['walk', { speedU: 1.3, stride: 0.8, freq: 1.7 }], ['walk', { speedU: 1 }],
    ['walk', { speedU: 0.8, stride: 0.55, freq: 1.45, injury: 0.6 }], ['sneak', { speedU: 0.5, stride: 0.4, freq: 1.1 }], ['patrol', { speedU: 0.9, stride: 0.6, freq: 1.5 }]];
  for (const [clip, over] of GAITS) for (const lp of [0.6, 0.25]) for (let i = 0; i < 32; i++) {
    const s = snaps(clip, { ...over, lp, phase: i / 32, t: i * 0.173, time: i * 0.173 });
    assert.ok(Math.abs(s.now - s.hook) < 1e-6 && Math.abs(s.wrist - s.wristHook) < 1e-6, `${clip} at phase ${i / 32} (limb phase ${lp}): ground snap ${s.now} against ${s.hook}`);
  }
  // The gallop is the one exception: around touchdown a swinging hand's fingertip, which now points back and down,
  // reaches the ground before its knuckle does. Measured: 18 of 256 poses differ, by 4.1 mm at most (unit space).
  let worst = 0;
  for (let i = 0; i < 64; i++) { const s = snaps('gallop', { speedU: 4, stride: 1.4, freq: 2.8, phase: i / 64 }); worst = Math.max(worst, Math.abs(s.now - s.hook)); }
  assert.ok(worst < 0.005, `gallop ground snap moves by ${worst.toFixed(4)} m at most`);
});

// Added by the stage's review. The fragment code cannot run here, but its text can be read: the eye gate is built from
// EYE and no longer reads the per-vertex mask, every patch finds its place in three's shader, and the swelling and the
// tuft are raised by the vertex code that the colour, shadow and x-ray passes share.
test('material: the eye is gated on the eyeball sphere, not on the per-vertex mask, and the shadow and x-ray passes raise the tuft too', () => {
  const mats = createChimpMaterials(1);
  const patched = (mat: THREE.Material, lib: { vertexShader: string; fragmentShader: string }) => {
    const shader = { uniforms: {}, vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
    (mat.onBeforeCompile as unknown as (s: typeof shader, r: null) => void)(shader, null);
    return shader;
  };
  const f5 = (x: number) => x.toFixed(5);
  for (const [name, mat] of [['body', mats.material], ['shell', mats.shell]] as const) {
    const { fragmentShader: fs, vertexShader: vs } = patched(mat, THREE.ShaderLib.standard);
    assert.match(vs, /objectNormal = cSkinNormal\(mat3\(cSkin\), normal\)/);
    assert.match(vs, /abs\(det\) < 1e-6/);
    assert.match(vs, /mat3\(bc, cross\(c, a\), cross\(a, b\)\) \* n/);
    assert.match(vs, /cT -= objectNormal \* dot\(objectNormal, cT\)/);
    assert.match(vs, /normalize\(cT\) : cPerp\(objectNormal\)/);
    assert.ok(!fs.includes('vRegA.y'), `${name}: the fragment code still reads the per-vertex eye mask`);
    assert.ok(fs.includes(`vec3 cEyeD = vec3(abs(vBind.x) - ${f5(EYE.c[0])}, vBind.y - ${f5(EYE.c[1])}, vBind.z - ${f5(EYE.c[2])});`), `${name}: eye gate centred on EYE`);
    assert.ok(fs.includes(`float cEyeA = ${f5(EYE.r + EYE_RIM[0])} + ${f5(EYE_FRONT[0])}`), `${name}: eye gate radius from EYE and its rim`);
    assert.ok(fs.includes('float r = length(e) / (1.0 + vP5.y);'), `${name}: the young animal's iris term`);
    // One marker per patched chunk: a renamed chunk in three would drop its patch without an error.
    for (const marker of ['float cHash(vec3 p)', 'void RE_Direct_Hair(', 'float cHairMask = min(1.2,', 'roughnessFactor = mix(roughnessFactor, 0.16, cornea);', '1.0 - eyeBlink', 'cEye *= 1.0 - cLid;', 'cornea = cEye * smoothstep(8.0, 12.0, eyePx)', 'exp(-miss / variance) * cornea', 'reflectedSky', 'float dhx = dot(dFdx(rawHeight), weight)', 'float threshold = cBayer(', 'float cSpecK =', 'outgoingLight *= uExposure;'])
      assert.ok(fs.includes(marker), `${name}: fragment patch missing: ${marker}`);
    for (const marker of ['mat4 cBone(int slot, float idx)', 'vHairT = mat3(viewMatrix)', 'vec3 transformed = (cSkin * vec4(cPos, 1.0)).xyz;']) assert.ok(vs.includes(marker), `${name}: vertex patch missing: ${marker}`);
  }
  const raise = ['max(cP2.y, 0.0) * aRegA.w * 0.05', 'max(-cP2.y, 0.0) * aRegB.x * 0.016']; // swelling, tuft (material.ts SKIN_VERTEX)
  const xray = createSilhouetteMaterial(mats.texture, false, { uOpacity: { value: 1 }, uViewport: { value: new THREE.Vector2() }, uBias: { value: 0 }, uLine: { value: new THREE.Color() }, uFillK: { value: 1 } });
  assert.match(patched(xray, THREE.ShaderLib.basic).vertexShader, /wn = cSkinNormal\(mat3\(cSkin\), normal\)/);
  for (const [name, vs] of [['body', patched(mats.material, THREE.ShaderLib.standard).vertexShader], ['shadow', patched(mats.depth, THREE.ShaderLib.depth).vertexShader], ['x-ray', patched(xray, THREE.ShaderLib.basic).vertexShader]] as const)
    for (const term of raise) assert.ok(vs.includes(term), `${name} pass: vertex code lacks ${term}`);
});

// Rig ABI v2 (render-rig-abi.test.ts has the skeleton and the row). Reference values from the commit before it (5a8ece89).
test('GR-3: every procedural body level is byte for byte the mesh it was before the skeleton grew', () => {
  const V1: Record<string, [number, number, string]> = {
    lod0: [12622, 25276, '33c91e53505f456a94ec60c79531f4488970f7cff6713a04136dfc8c100e913c'],
    lod1: [5539, 11080, '7168f150ac592347e3eeb2e83b1806b81a31cfd246ddfaa22bed2c49e12d81c6'],
    lod2: [1763, 3528, 'c0491cbc4a3a76d5f5156974d659aee95342ace6e2388ee58c64048f8f55424f'],
    lod3: [24468, 48960, '314b48388b4bf4ec3da919e5abedda07610ad30a0d68c500e037bdfce18d39f4'],
    proxy: [968, 1936, 'b21b12a47a8016c382fb17549d81bf4f289816db2a8a5c6d5ce84fcfb0cc8c5f'],
  };
  assert.deepEqual(BODY_LEVELS.map(l => l[0]).sort(), Object.keys(V1).sort());
  for (const [name] of BODY_LEVELS) {
    const g = bodyLevel(name), [vertices, triangles, sha] = V1[name];
    assert.equal(g.getAttribute('position').count, vertices, `${name}: vertices`);
    assert.equal(g.getIndex()!.count / 3, triangles, `${name}: triangles`);
    // Every attribute and the index: positions, normals, regions, joints and weights.
    assert.equal(geometryHash(g), sha, `${name}: attribute buffers`);
    // No level is weighted to the shoulder blades yet (they sit at identity until the body builder uses SCAP_MASK).
    let top = 0;
    const joints = g.getAttribute('aSkinIndex').array;
    for (let i = 0; i < joints.length; i++) if (joints[i] > top) top = joints[i];
    assert.ok(top <= 30, `${name}: highest joint ${top}`);
  }
});

test('GR-7: the chimp programs carry the cache keys of the v2 row, so no program compiled for the old row survives', () => {
  const mats = createChimpMaterials(2);
  const uniforms = { uOpacity: { value: 1 }, uViewport: { value: new THREE.Vector2() }, uBias: { value: 0 }, uLine: { value: new THREE.Color() }, uFillK: { value: 1 } };
  const fill = createSilhouetteMaterial(mats.texture, false, uniforms), line = createSilhouetteMaterial(mats.texture, true, uniforms);
  assert.equal(mats.material.customProgramCacheKey(), 'mgogo-chimp-v13');
  assert.equal(mats.shell.customProgramCacheKey(), 'mgogo-chimp-shell-v10');
  assert.equal(mats.depth.customProgramCacheKey(), 'mgogo-chimp-depth-v4');
  assert.equal(fill.customProgramCacheKey(), 'mgogo-chimp-xray-v10-0');
  assert.equal(line.customProgramCacheKey(), 'mgogo-chimp-xray-v10-1');
  // The silhouette passes read the row through the same shared vertex code as the body (rig.ts ROW).
  const shader = { uniforms: {} as Record<string, unknown>, vertexShader: THREE.ShaderLib.basic.vertexShader, fragmentShader: THREE.ShaderLib.basic.fragmentShader };
  fill.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, null as unknown as THREE.WebGLRenderer);
  const texels = [...shader.vertexShader.matchAll(/texelFetch\(\s*uBones\s*,\s*ivec2\(\s*(\d+)\s*,\s*cSlot\s*\)/g)].map(m => Number(m[1]));
  assert.deepEqual([...new Set(texels)].sort((a, b) => a - b), [ROW.P2, ROW.P3, ROW.P6]);
  fill.dispose(); line.dispose(); mats.material.dispose(); mats.shell.dispose(); mats.depth.dispose(); mats.texture.dispose();
});
