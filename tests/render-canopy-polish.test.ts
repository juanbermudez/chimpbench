import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { createCuller } from '../src/render/env/cells';
import { CLUSTER_RADIUS } from '../src/render/env/fruit';
import { createOccluderTable } from '../src/render/env/occluders';
import { farStrategyView } from '../src/render/env/output';
import { Owner, biomeEffects, createSharedUniforms } from '../src/render/env/shared';
import type { Terrain } from '../src/render/env/terrain';
import {
  FRUIT_GLOW_PERSPECTIVE, FRUIT_PARTS, NEAR_LITTER, ORTHO_FAR_ENTER, ORTHO_FAR_EXIT, TWIG_TIP, createVegetation, foldDepth, fruitGeometry,
  orthoFarNext, patchMargin, placeHash, toeShear, trunkBottom, vegetationFromTextures,
} from '../src/render/env/vegetation';
import type { Tree, World } from '../src/types';

// Wave 1 canopy polish (A fruit and bark, C plants, E hidden shrub work and zoom, G terminals and folded tips,
// H root toes and trunk litter).

function patched(m: THREE.Material) {
  const shader = { uniforms: {} as Record<string, THREE.IUniform>, defines: {}, vertexShader: THREE.ShaderLib.standard.vertexShader, fragmentShader: THREE.ShaderLib.standard.fragmentShader };
  Reflect.apply(m.onBeforeCompile, m, [shader, null]);
  return shader;
}

function fixture() {
  const owner = new Owner(), t = owner.own(new THREE.Texture());
  const u = createSharedUniforms(t, t, biomeEffects('?biome=all'));
  const kit = vegetationFromTextures(48, u, owner, false, { atlas: t, leafDetail: t, bark: t, barkNormal: t });
  return { owner, u, kit };
}

/** Open ground within `open` m of the origin (river everywhere else), a trail along |x| < 3 and a slope along x. */
function terrainStub(slope = 0, open = 30) {
  return {
    height: (x: number) => 2 + slope * x,
    riverDistance: (x: number, z: number) => Math.hypot(x, z) < open ? 50 : 0,
    river: { width: 4 },
    trailAt: (x: number) => Math.abs(x) < 3 ? 1 : 0,
    coverAt: () => 0.5,
    poolDistance: () => 10,
    walkable: () => 2,
  } as unknown as Terrain;
}

const fig: Tree = { id: 7, species: 'Ficus mucuso', common: 'fig', position: [12, 0, 4], height: 23, canopy: 5, fruit: 1, maxFruit: 1 };

function forest(opts: { slope?: number; sweptWood?: boolean } = {}) {
  const { owner, u, kit } = fixture(), culler = owner.own(createCuller());
  const world = { trees: [fig], seed: 48, chimps: [] } as unknown as World;
  const terrain = terrainStub(opts.slope ?? 0);
  const veg = createVegetation(world, terrain, u, owner, createOccluderTable(), culler, { kit, sweptWood: opts.sweptWood });
  return { owner, u, kit, culler, world, terrain, veg };
}

function vertices(g: THREE.BufferGeometry) {
  const p = g.getAttribute('position'), out: THREE.Vector3[] = [];
  for (let i = 0; i < p.count; i++) out.push(new THREE.Vector3().fromBufferAttribute(p, i));
  return out;
}

test('A: fruit clusters keep four 20-triangle fruits inside CLUSTER_RADIUS, at unequal sizes and spacing', () => {
  const g = fruitGeometry();
  assert.equal(g.index!.count / 3, 80, 'same triangle count as four equal fruits');
  for (const v of vertices(g)) assert.ok(v.length() <= CLUSTER_RADIUS + 1e-6, `vertex at ${v.length()}`);
  assert.ok(new Set(FRUIT_PARTS.map(p => p[3])).size === FRUIT_PARTS.length, 'every fruit has its own radius');
  const gaps = FRUIT_PARTS.slice(1).map(p => Math.hypot(p[0], p[1], p[2]));
  assert.ok(Math.max(...gaps) - Math.min(...gaps) > 0.005, 'spacing is uneven');
  g.dispose();
});

test('A: the fruit shader varies each cluster inside its bound and shades undersides; perspective glow is softer', () => {
  const { owner, kit, veg, world } = forest();
  const s = patched(kit.fruitMaterial);
  assert.match(s.vertexShader, /transformed \*= 0\.86 \+ 0\.14 \* vec3\( fruitV/);
  assert.ok(s.vertexShader.indexOf('fruitV') < s.vertexShader.indexOf('transformed *= fruitS'));
  assert.match(s.fragmentShader, /diffuseColor\.rgb \*= 0\.62 \+ 0\.38 \* smoothstep\( -0\.75, 0\.55, vEnvNormal\.y \)/);
  assert.match(kit.fruitMaterial.customProgramCacheKey(), /w7-cluster-v3/);
  assert.ok(FRUIT_GLOW_PERSPECTIVE < 0.3);
  const persp = new THREE.PerspectiveCamera(50, 1.6, 0.1, 500);
  veg.update(world, 'high', 1, true, { camera: persp, viewH: 900, on: true });
  assert.ok(Math.abs(kit.fruitGlow.value - 0.22 * FRUIT_GLOW_PERSPECTIVE) < 1e-9);
  const ortho = new THREE.OrthographicCamera(-40, 40, 25, -25, 1, 600);
  veg.update(world, 'high', 1, false, { camera: ortho, viewH: 900, on: true });
  assert.ok(Math.abs(kit.fruitGlow.value - 0.22) < 1e-9, 'strategy view keeps its glow');
  owner.dispose();
});

test('G: two of five crown cards fold their tips with no extra vertices; shrubs and shadow proxies stay flat', () => {
  assert.equal(foldDepth(0, 1, 1, true), 0.2);
  assert.equal(foldDepth(1, 1, 1, true), 0);
  assert.equal(foldDepth(1, 1, -1, true), 0.2);
  assert.equal(foldDepth(0.5, 0.4, 1, false), 0);
  assert.ok(foldDepth(0.5, 1, 1, false) > 0.1 && foldDepth(0.1, 1, 1, false) > foldDepth(0.9, 1, 1, false));
  const { owner, kit } = fixture();
  const crown = kit.crownGeometries[0];
  assert.equal(crown.index!.count / 3, 10, 'five quads, two triangles each');
  assert.equal(crown.getAttribute('position').count, 20);
  // Each card's four corners: count the cards that are no longer planar.
  const p = vertices(crown), plane = new THREE.Plane();
  let folded = 0;
  for (let c = 0; c < 5; c++) {
    plane.setFromCoplanarPoints(p[c * 4], p[c * 4 + 1], p[c * 4 + 2]);
    if (Math.abs(plane.distanceToPoint(p[c * 4 + 3])) > 1e-3) folded++;
  }
  assert.equal(folded, 2);
  const shrub = vertices(kit.shrubGeometry);
  for (let c = 0; c < 4; c++) {
    plane.setFromCoplanarPoints(shrub[c * 4], shrub[c * 4 + 1], shrub[c * 4 + 2]);
    assert.ok(Math.abs(plane.distanceToPoint(shrub[c * 4 + 3])) < 1e-5, 'shrub cards stay flat');
  }
  owner.dispose();
});

test('G: secondary forks are tapered twigs from their lobe, cheaper than the limb cylinders they replace', () => {
  const { owner, culler, kit } = forest({ sweptWood: true });
  assert.ok(TWIG_TIP <= 0.2);
  const g = kit.twigGeometry, p = g.getAttribute('position');
  assert.ok(g.index!.count / 3 < kit.limbGeometry.index!.count / 3, 'fewer triangles than a limb cylinder');
  let top = 0, bottom = 0;
  for (let i = 0; i < p.count; i++) {
    const r = Math.hypot(p.getX(i), p.getZ(i));
    if (p.getY(i) > 0.99) top = Math.max(top, r); else if (p.getY(i) < 0.01) bottom = Math.max(bottom, r);
  }
  assert.ok(Math.abs(top / bottom - TWIG_TIP) < 1e-6, `tip ratio ${top / bottom}`);
  const twigs = culler.kinds.find(k => k.name === 'twigs')!, limbs = culler.kinds.find(k => k.name === 'limbs')!;
  assert.ok(twigs.shadow, 'twigs cast like the limbs they replace');
  // The fig (R > 4) forks twice from each of its 8 lobes; on swept wood the limb batch keeps only aerial roots.
  assert.ok(twigs.total >= 16, `twigs ${twigs.total}`);
  const m = new THREE.Matrix4(), pos = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
  for (let i = 0; i < twigs.total; i++) {
    m.fromArray(twigs.matrices, i * 16).decompose(pos, q, sc);
    assert.ok(new THREE.Vector3(0, 1, 0).applyQuaternion(q).y > -0.2, 'twigs reach outward and up');
  }
  for (let i = 0; i < limbs.total; i++) {
    m.fromArray(limbs.matrices, i * 16).decompose(pos, q, sc);
    assert.ok(sc.x < 0.1, 'only thin aerial roots remain in the limb batch on swept wood');
  }
  owner.dispose();
});

test('E: shrubs register colour-only, with no shadow twin, ring split or quality-time toggle', () => {
  const { owner, culler, veg, kit } = forest();
  const shrubs = culler.kinds.find(k => k.name === 'shrubs')!;
  assert.ok(shrubs.total > 0, 'the stub grows shrubs');
  assert.equal(shrubs.shadow, null);
  assert.equal(veg.cullSources().shrubs.casts, false);
  assert.equal(veg.group.getObjectByName('shrubs-shadow'), undefined);
  assert.equal(veg.group.getObjectByName('shrubs-shadow-inner'), undefined);
  assert.ok(veg.group.getObjectByName('crowns-0-shadow-inner'), 'crowns keep their B1 ring split');
  for (const q of ['high', 'medium', 'low'] as const) veg.setQuality(q);
  assert.equal(veg.cullStats().byKind.shrubs.shadow, 0);
  assert.equal(kit.shrubMaterial.map, kit.leafMaterial.map, 'colour material unchanged');
  owner.dispose();
});

test('E: the far orthographic understory switch enters at 60 m and returns only below 55 m', () => {
  assert.equal(ORTHO_FAR_ENTER, 60);
  assert.equal(ORTHO_FAR_EXIT, 55);
  assert.equal(orthoFarNext(false, false, 59.9), false);
  assert.equal(orthoFarNext(false, false, 60), true);
  assert.equal(orthoFarNext(true, false, 56), true);
  assert.equal(orthoFarNext(true, false, 54.9), false);
  assert.equal(orthoFarNext(true, true, 200), false, 'perspective is never far');
  assert.equal(orthoFarNext(true, false, undefined), false);
  assert.equal(orthoFarNext(true, false, NaN), false);
  assert.equal(orthoFarNext, farStrategyView, 'one transition function for vegetation, AO and bloom');
  let was = false;
  assert.deepEqual([59, 60, 58, 55, 54.9, 58].map(h => was = orthoFarNext(was, false, h)),
    [false, true, true, true, false, false]);
  const { owner, veg, world } = forest();
  const shrubs = veg.group.getObjectByName('shrubs')!, lianas = veg.group.getObjectByName('lianas');
  const ortho = new THREE.OrthographicCamera(-50, 50, 30, -30, 1, 600);   // 60 m frame at zoom 1
  const at = (frame: number) => {
    ortho.zoom = 60 / frame;
    veg.update(world, 'high', 1, false, { camera: ortho, viewH: 900, on: false });
    return veg.isOrthoFar();
  };
  assert.equal(at(50), false);
  assert.equal(shrubs.visible, true);
  assert.equal(at(61), true);
  assert.equal(shrubs.visible, false);
  if (lianas) assert.equal(lianas.visible, false);
  // Hovering across 60 m no longer flips the understory each frame.
  for (const f of [59, 60.5, 57, 59.5, 55.5]) assert.equal(at(f), true, `${f} m`);
  assert.equal(at(54), false);
  assert.equal(shrubs.visible, true);
  for (const f of [56, 59.9, 57]) assert.equal(at(f), false, `${f} m`);
  veg.update(world, 'high', 1, true, { camera: new THREE.PerspectiveCamera(), viewH: 900, on: false });
  assert.equal(veg.isOrthoFar(), false);
  owner.dispose();
});

test('E: the far latch lives on the shared kit, so a field window swap at 57 m keeps the far view', () => {
  const { owner, u, kit, culler, world, terrain, veg } = forest();
  assert.equal(kit.orthoFar, false);
  const ortho = new THREE.OrthographicCamera(-50, 50, 30, -30, 1, 600);
  const at = (v: typeof veg, frame: number) => {
    ortho.zoom = 60 / frame;
    v.update(world, 'high', 1, false, { camera: ortho, viewH: 900, on: false });
    return v.isOrthoFar();
  };
  assert.equal(at(veg, 61), true);
  assert.equal(at(veg, 57), true);
  // A pending window is built with the same kit while the old one is still active: construction leaves the latch.
  const next = createVegetation(world, terrain, u, owner, createOccluderTable(), culler, { kit });
  assert.equal(kit.orthoFar, true);
  assert.equal(next.isOrthoFar(), true, 'the new window reads the latch before its first update');
  assert.equal(at(next, 57), true, 'no one-frame reversal after the swap');
  assert.equal(next.group.getObjectByName('shrubs')!.visible, false);
  assert.equal(veg.isOrthoFar(), true, 'both windows read the one bit');
  for (const height of [undefined, NaN]) {
    // No view (the old harness signature) gives no frame height; a NaN zoom gives a NaN one.
    if (height === undefined) next.update(world, 'high', 1, false);
    else { ortho.zoom = NaN; next.update(world, 'high', 1, false, { camera: ortho, viewH: 900, on: false }); }
    assert.equal(next.isOrthoFar(), false, `frame height ${height}`);
    at(next, 61);
  }
  next.update(world, 'high', 1, true, { camera: new THREE.PerspectiveCamera(), viewH: 900, on: false });
  assert.equal(kit.orthoFar, false, 'perspective resets the shared latch');
  owner.dispose();
});

test('C: plants gather at patch margins, keep the trail and water exclusions, and take olive tints', () => {
  assert.ok(patchMargin(0) > patchMargin(0.6) && patchMargin(0) > patchMargin(-0.6));
  assert.ok(patchMargin(0.9) < 0.6 && patchMargin(-0.9) < 0.35, 'cores and open ground thin out');
  let mean = 0;
  for (let i = 0; i <= 2000; i++) mean += patchMargin(-1 + i / 1000) / 2001;
  assert.ok(Math.abs(mean - 0.5) < 0.06, `mean density ${mean}`);
  const { owner, culler } = forest();
  const hsl = { h: 0, s: 0, l: 0 }, c = new THREE.Color();
  for (const name of ['ferns', 'herbs']) {
    const kind = culler.kinds.find(k => k.name === name)!;
    assert.ok(kind.total > 20, `${name}: ${kind.total}`);
    const colours = kind.streams.find(s => s.name === 'instanceColor')!.src;
    for (let i = 0; i < kind.total; i++) {
      const x = kind.matrices[i * 16 + 12], z = kind.matrices[i * 16 + 14];
      assert.ok(Math.abs(x) >= 3, `${name} on the trail at x=${x}`);
      assert.ok(Math.hypot(x, z) < 30, `${name} in the river`);
      c.fromArray(colours, i * 3).getHSL(hsl, THREE.SRGBColorSpace);
      // Ferns were 0.22-0.29 and herbs 0.23-0.29 (mint); both now sit lower, toward olive.
      assert.ok(hsl.h >= 0.185 && hsl.h <= (name === 'ferns' ? 0.255 : 0.275), `${name} hue ${hsl.h}`);
      assert.ok(hsl.s <= 0.47, `${name} saturation ${hsl.s}`);
    }
  }
  owner.dispose();
});

test('H: trunks start under the lowest ground around their base; fin toes follow the sampled slope', () => {
  const flat = { height: () => 2 }, slope = { height: (x: number) => 2 + 0.4 * x };
  assert.equal(trunkBottom(flat, 0, 0, 2, 1), -0.5);
  const b = trunkBottom(slope, 0, 0, 2, 1);
  assert.ok(Math.abs(b - (-0.4 * 1.5 - 0.3)) < 1e-9, `bottom ${b}`);
  const m = toeShear(slope, 0, 0, 0, 2, 2, 0.45);
  const toe = new THREE.Vector3(1, 0, 0).applyMatrix4(m), heel = new THREE.Vector3(0, 1, 0).applyMatrix4(m);
  assert.ok(Math.abs(toe.y - 0.8 / 0.45) < 1e-9 && heel.equals(new THREE.Vector3(0, 1, 0)), 'only the toe moves');
  const { owner, culler, terrain } = forest({ slope: 0.3, sweptWood: true });
  const fins = culler.kinds.find(k => k.name === 'buttresses')!;
  assert.ok(fins.total >= 3);
  const mat = new THREE.Matrix4(), p = new THREE.Vector3();
  for (let i = 0; i < fins.total; i++) {
    mat.fromArray(fins.matrices, i * 16);
    p.set(1, 0, 0).applyMatrix4(mat);
    assert.ok(Math.abs(p.y - (terrain.height(p.x, p.z) - 0.25)) < 1e-4, `toe ${i}: ${p.y} vs ${terrain.height(p.x, p.z) - 0.25}`);
  }
  owner.dispose();
});

test('H: dead-leaf sprays settle around trunk bases, deterministic, in the litter ranges, high quality only', () => {
  assert.equal(placeHash(1.25, -3.5, 7), placeHash(1.25, -3.5, 7));
  assert.notEqual(placeHash(1.25, -3.5, 7), placeHash(1.25, -3.5, 8));
  assert.ok(NEAR_LITTER < 3000, 'a share moved out of the near-field tile');
  const a = forest({ slope: 0.2 }), b = forest({ slope: 0.2 });
  const kind = a.culler.kinds.find(k => k.name === 'root-litter')!;
  assert.ok(kind.total >= 5, `root litter ${kind.total}`);
  assert.equal(kind.shadow, null);
  assert.deepEqual(kind.matrices, b.culler.kinds.find(k => k.name === 'root-litter')!.matrices);
  const m = new THREE.Matrix4(), pos = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
  const colours = kind.streams.find(s => s.name === 'instanceColor')!.src, c = new THREE.Color(), hsl = { h: 0, s: 0, l: 0 };
  const trunks = a.veg.trunkList;
  let byFig = 0;
  for (let i = 0; i < kind.total; i++) {
    m.fromArray(kind.matrices, i * 16).decompose(pos, q, sc);
    assert.ok(sc.x <= 0.451);
    assert.ok(Math.abs(pos.y - a.terrain.height(pos.x, pos.z) - 0.025) < 1e-5);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(q);
    assert.ok(Math.abs(up.x + 0.2 / Math.hypot(0.2, 1)) < 1e-3, 'tilted to the slope');
    c.fromArray(colours, i * 3).getHSL(hsl, THREE.SRGBColorSpace);
    assert.ok(hsl.s <= 0.401);
    let nearest = Infinity;
    for (let t = 0; t < trunks.length; t += 4) nearest = Math.min(nearest, Math.hypot(trunks[t] - pos.x, trunks[t + 1] - pos.z) / trunks[t + 2]);
    assert.ok(nearest >= 1 && nearest <= 2.7, `spray at ${nearest} girths`);
    if (Math.hypot(pos.x - fig.position[0], pos.z - fig.position[2]) < 4) byFig++;
  }
  assert.ok(byFig >= 5, 'the buttressed fig gets at least five');
  const litter = a.veg.group.getObjectByName('root-litter')!;
  a.veg.update(a.world, 'high', 1, false, { camera: new THREE.OrthographicCamera(), viewH: 900, on: false });
  assert.equal(litter.visible, false, 'perspective only, like the near-field tile');
  a.veg.update(a.world, 'high', 1, true, { camera: new THREE.PerspectiveCamera(), viewH: 900, on: false });
  assert.equal(litter.visible, true);
  a.veg.setQuality('medium');
  assert.equal(litter.userData.keep, 0);
  a.veg.setQuality('high');
  assert.equal(litter.userData.keep, 1);
  a.owner.dispose(); b.owner.dispose();
});
