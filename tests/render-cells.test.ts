import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { GUARD_IN, GUARD_OUT, boxInFrustum, cellOf, compact, createGrid, leavingGuard, permute, sortByCell, updateVisible } from '../src/render/env/cells';

let seed = 11;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const planesOf = (cam: THREE.Camera) => {
  cam.updateMatrixWorld();
  const f = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
  const out = new Float32Array(24);
  f.planes.forEach((p, i) => out.set([p.normal.x, p.normal.y, p.normal.z, p.constant], i * 4));
  return { planes: out, frustum: f };
};

test('cell assignment: 16 m cells, clamped at the edges, row-major', () => {
  const g = createGrid(160, 16);
  assert.equal(g.n, 20);
  assert.equal(cellOf(g, -160, -160), 0);
  assert.equal(cellOf(g, 0.5, 0.5), 10 * 20 + 10);
  assert.equal(cellOf(g, 1000, -1000), 19, 'clamped');
  const xs = [5, -150, 5, 70], zs = [5, -150, 6, -3];
  const { order, start } = sortByCell(g, xs, zs, 4);
  assert.deepEqual(Array.from(order.slice(start[0], start[1])), [1]);
  const c = cellOf(g, 5, 5);
  assert.deepEqual(Array.from(order.slice(start[c], start[c + 1])), [0, 2], 'stable within a cell');
  assert.equal(start[g.n * g.n], 4);
});

test('the cell frustum test is conservative: no instance inside a frustum is ever culled (200 random frusta)', () => {
  const g = createGrid(160, 16), N = 3000;
  const xs = new Float32Array(N), ys = new Float32Array(N), zs = new Float32Array(N), rs = new Float32Array(N);
  for (let i = 0; i < N; i++) { xs[i] = (rnd() - 0.5) * 300; zs[i] = (rnd() - 0.5) * 300; ys[i] = rnd() * 30; rs[i] = 0.3 + rnd() * 4; }
  const { order, start } = sortByCell(g, xs, zs, N);
  const cells = g.n * g.n, boxes = new Float32Array(cells * 6);
  for (let c = 0; c < cells; c++) { boxes.set([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity], c * 6); for (let q = start[c]; q < start[c + 1]; q++) { const k = order[q], o = c * 6; boxes[o] = Math.min(boxes[o], xs[k] - rs[k]); boxes[o + 1] = Math.min(boxes[o + 1], ys[k] - rs[k]); boxes[o + 2] = Math.min(boxes[o + 2], zs[k] - rs[k]); boxes[o + 3] = Math.max(boxes[o + 3], xs[k] + rs[k]); boxes[o + 4] = Math.max(boxes[o + 4], ys[k] + rs[k]); boxes[o + 5] = Math.max(boxes[o + 5], zs[k] + rs[k]); } }
  const sph = new THREE.Sphere();
  for (let f = 0; f < 200; f++) {
    const persp = f % 2 === 0;
    const cam: THREE.Camera = persp ? new THREE.PerspectiveCamera(30 + rnd() * 40, 1.6, 0.4, 60 + rnd() * 400) : new THREE.OrthographicCamera(-20 - rnd() * 60, 20 + rnd() * 60, 15 + rnd() * 40, -15 - rnd() * 40, 1, 600);
    cam.position.set((rnd() - 0.5) * 200, 2 + rnd() * 250, (rnd() - 0.5) * 200);
    cam.lookAt((rnd() - 0.5) * 100, rnd() * 10, (rnd() - 0.5) * 100);
    const { planes, frustum } = planesOf(cam);
    const vis = new Uint8Array(cells);
    updateVisible(boxes, cells, planes, vis, 0, 0, 0);
    for (let c = 0; c < cells; c++) for (let q = start[c]; q < start[c + 1]; q++) {
      const k = order[q];
      sph.center.set(xs[k], ys[k], zs[k]); sph.radius = rs[k];
      if (frustum.intersectsSphere(sph)) assert.equal(vis[c], 1, `frustum ${f}: instance ${k} in view but its cell ${c} culled`);
    }
  }
});

test('boxInFrustum rejects only boxes fully outside one plane (grown by the guard)', () => {
  const cam = new THREE.OrthographicCamera(-10, 10, 10, -10, 0.1, 100);
  cam.position.set(0, 50, 0); cam.lookAt(0, 0, 0);
  const { planes } = planesOf(cam);
  assert.equal(boxInFrustum(planes, -1, 0, -1, 1, 2, 1, 0), true);
  assert.equal(boxInFrustum(planes, 20, 0, 0, 25, 2, 5, 0), false);
  assert.equal(boxInFrustum(planes, 11, 0, 0, 15, 2, 5, 2), true, 'within the guard');
});

test('compaction preserves per-instance attributes, cell by cell, and trims every cell evenly', () => {
  const g = createGrid(64, 16);
  const xs = [1, 40, 2, -40, 3, 41], zs = [1, 1, 2, 1, 3, 2];
  const { order, start } = sortByCell(g, xs, zs, 6);
  const attr = new Float32Array([10, 11, 20, 21, 30, 31, 40, 41, 50, 51, 60, 61]);   // 2 floats per instance
  const sorted = permute(attr, 2, order);
  const vis = new Uint8Array(g.n * g.n);
  vis[cellOf(g, 1, 1)] = 1; vis[cellOf(g, 40, 1)] = 1;
  const dst = new Float32Array(12);
  const n = compact(sorted, 2, start, vis, dst);
  assert.equal(n, 5);
  const got = new Set<string>(); for (let i = 0; i < n; i++) got.add(`${dst[i * 2]},${dst[i * 2 + 1]}`);
  assert.deepEqual([...got].sort(), ['10,11', '20,21', '30,31', '50,51', '60,61'], 'instance 3 (x −40) culled, pairs intact');
  const half = compact(sorted, 2, start, vis, dst, 0.5);
  assert.equal(half, 3, 'ceil(3 × 0.5) + ceil(2 × 0.5)');
});

test('hysteresis: a cell joins inside GUARD_IN and leaves only beyond GUARD_OUT', () => {
  const boxes = new Float32Array([0, 0, 0, 10, 10, 10]);
  // A single plane x ≥ p (inside = x − p ≥ 0), the rest always passing.
  const planesAt = (p: number) => new Float32Array([1, 0, 0, -p, 0, 1, 0, 1e6, 0, -1, 0, 1e6, 0, 0, 1, 1e6, 0, 0, -1, 1e6, -1, 0, 0, 1e6]);
  const vis = new Uint8Array(1);
  assert.equal(updateVisible(boxes, 1, planesAt(10 + GUARD_IN + 0.5), vis, 0, 0, 0), false);
  assert.equal(vis[0], 0);
  assert.equal(updateVisible(boxes, 1, planesAt(10 + GUARD_IN - 0.5), vis, 0, 0, 0), true, 'joins inside the entering guard');
  assert.equal(updateVisible(boxes, 1, planesAt(10 + GUARD_OUT - 0.5), vis, 0, 0, 0), false, 'stays within the leaving guard');
  assert.equal(vis[0], 1);
  assert.equal(updateVisible(boxes, 1, planesAt(10 + GUARD_OUT + 0.5), vis, 0, 0, 0), true, 'leaves beyond it');
  assert.equal(vis[0], 0);
  // The leaving guard scales with the frame height.
  assert.equal(leavingGuard(98), 9.8); assert.equal(leavingGuard(17), 2); assert.equal(leavingGuard(200), GUARD_OUT);
  // Distance limit (perspective understory).
  const all = planesAt(-1e5);
  assert.equal(updateVisible(boxes, 1, all, vis, 30, 50, 5), false, 'box edge 40 m away: beyond the 30 m limit + entering guard');
  assert.equal(updateVisible(boxes, 1, all, vis, 30, 41, 5), true, '31 m: joins');
  assert.equal(updateVisible(boxes, 1, all, vis, 30, 49, 5), false, '39 m: stays');
  assert.equal(updateVisible(boxes, 1, all, vis, 30, 41 + GUARD_OUT, 5), true, 'beyond the leaving guard: leaves');
});

import { createCuller } from '../src/render/env/cells';
import { Owner, createSharedUniforms, patchMaterial, prefixUploader, rng, type PatchOptions } from '../src/render/env/shared';
import { leafMips, shootHull } from '../src/render/env/textures';
import { NEAR_LITTER, barkWraps, createFeeding, crownTag, selectedBranch, shootFrame, vegetationFromTextures, type FeedSource } from '../src/render/env/vegetation';
import { createWorld } from '../src/simulation';

function patched(material: THREE.Material) {
  const lib = material instanceof THREE.MeshDepthMaterial ? THREE.ShaderLib.depth : THREE.ShaderLib.standard;
  const uniforms: Record<string, THREE.IUniform> = {};
  const shader = { uniforms, defines: {}, vertexShader: lib.vertexShader, fragmentShader: lib.fragmentShader };
  Reflect.apply(material.onBeforeCompile, material, [shader, null]);
  return shader;
}

const shared = () => createSharedUniforms(new THREE.Texture(), new THREE.Texture());

test('fruit repacks reuse their prefix across Three upload clears and pending updates', () => {
  const attr = new THREE.InstancedBufferAttribute(new Float32Array(24), 3);
  const upload = prefixUploader(attr);
  const empty = attr.updateRanges;
  upload(7);
  const prefix = attr.updateRanges, record = prefix[0];
  assert.deepEqual(prefix, [{ start: 0, count: 21 }]);
  attr.clearUpdateRanges();
  assert.equal(attr.updateRanges, empty);
  assert.equal(attr.updateRanges.length, 0);
  upload(5);
  upload(2);
  assert.equal(attr.updateRanges, prefix);
  assert.equal(attr.updateRanges[0], record);
  assert.deepEqual(attr.updateRanges, [{ start: 0, count: 6 }]);
  assert.equal(attr.version, 3);
});

test('bounce shares one local cover lookup and enters only forest indirect diffuse before fill and cloud', () => {
  const u = shared(), cell = u.uCanopyBounce;
  assert.deepEqual(cell.value.toArray(), [0, 0, 0, 0]);
  assert.notEqual(shared().uCanopyBounce.value, cell.value);
  for (const forestAO of [true, false]) {
    const s = patched(patchMaterial(new THREE.MeshStandardMaterial(), u, { forestAO, cloud: true, foliage: true }));
    assert.equal(s.uniforms.uCanopyBounce, cell);
    const fs = s.fragmentShader;
    const body = fs.slice(fs.indexOf('float envSkyVisibility'), fs.indexOf('float envCloudShade'));
    assert.equal(body.match(/texture2D/g)?.length, 2);
    assert.ok(body.includes('localCover = smoothstep(0.15, 0.70, cover) * below;'));
    assert.ok(body.includes('return envSkyVisibility(p, unusedCover)'));
    assert.equal(fs.includes('uCanopyBounce.xyz'), forestAO);
    if (forestAO) {
      let at = -1;
      for (const literal of ['envSkyVisibility(vEnvWorld, localCover)', 'indirectSpecular *= envSky', 'uCanopyBounce.xyz',
        'diffuseColor.rgb * uFill', 'envCs = envCloudShade', 'float envAo', 'float envBack']) {
        assert.ok(fs.indexOf(literal) > at, literal);
        at = fs.indexOf(literal);
      }
    }
  }
  function cover(x: number, origin: number, b: number, height: number) {
    const local = Math.abs(x - origin) <= 128 ? b : 0.75;
    return THREE.MathUtils.smoothstep(local, 0.15, 0.70) * (1 - THREE.MathUtils.smoothstep(height, 2, 17));
  }
  assert.equal(cover(260, 250, 0, 2), 0);
  assert.equal(cover(260, 250, 0.15, 2), 0);
  assert.equal(cover(260, 250, 0.70, 2), 1);
  assert.equal(cover(260, 0, 0, 9.5), 0.5);
  assert.equal(cover(260, 250, 1, 17), 0);
});

test('selected branch preserves the legacy perch exactly and returns the chosen tapered segment at forks', () => {
  const limbs = [
    { a: new THREE.Vector3(-2, 2, 0), b: new THREE.Vector3(2, 4, 0), r: 0.2 },
    { a: new THREE.Vector3(0, 2, -2), b: new THREE.Vector3(0, 4, 2), r: 0.4 },
  ];
  const out = new THREE.Vector3(), center = new THREE.Vector3(), axis = new THREE.Vector4();
  for (const seed of [-9, 0, 1, 2, 15, 88]) {
    const id = 100005;
    const h = Math.abs(Math.sin(seed * 12.9898 + id * 78.233) * 43758.5453) % 1;
    const t = 0.45 + Math.abs(Math.sin(seed * 39.3468 + id * 11.135) * 24634.6345) % 1 * 0.4;
    const limb = limbs[Math.floor(h * 2)];
    const expected = limb.a.clone().lerp(limb.b, t), perch = expected.clone();
    perch.y += limb.r + 0.04;
    assert.ok(selectedBranch(limbs, id, seed, out));
    assert.deepEqual(out, perch);
    assert.ok(selectedBranch(limbs, id, seed, out, axis));
    assert.equal(axis.w, limb.r * (1 - 0.45 * t));
    assert.ok(new THREE.Vector3(axis.x, axis.y, axis.z).distanceTo(limb.b.clone().sub(limb.a).normalize()) < 1e-12);
    assert.ok(selectedBranch(limbs, id, seed, out, undefined, center));
    assert.deepEqual(center, expected);
    assert.ok(selectedBranch(limbs, id, seed, out, axis, center));
    assert.deepEqual(out, perch);
  }
  const before = [out.clone(), axis.clone(), center.clone()];
  for (const missing of [undefined, []]) {
    assert.equal(selectedBranch(missing, 1, 2, out, axis, center), false);
    assert.deepEqual([out, axis, center], before);
  }
  for (const x of [0, NaN, Infinity]) {
    axis.set(1, 1, 1, 1);
    assert.ok(selectedBranch([{ a: new THREE.Vector3(), b: new THREE.Vector3(x, 0, 0), r: 0.4 }], 1, 2, out, axis, center));
    assert.deepEqual(axis.toArray(), [0, 0, 0, 0]);
    assert.equal(out.y, 0.4 + 0.04);
  }
});

test('each structural shader option changes its key and uniform-only controls preserve assembled programs', () => {
  const uniforms = shared(), map = new THREE.Texture();
  const options: PatchOptions[] = [{}, { wind: 'trunk' }, { wind: 'crown' }, { wind: 'plant' }, { wind: 'plant', plantHeight: 2 },
    { fade: 'wood' }, { fade: 'crown' }, { fade: 'shrink' }, { keep: 1 }, { keep: 1, far: 45 }, { wet: 0.5 }, { cloud: true },
    { foliage: true }, { moss: 1 }, { bark: true }, { forestAO: true }, { stone: true }, { a2c: true }, { nearField: true },
    { territory: true }, { bend: true }, { drape: true }, { log: true }, { foliage: true, leafDetail: map },
    { wind: 'crown', feed: true }, { wind: 'plant', plantProfile: true }];
  const materials: THREE.Material[] = options.map(opts => patchMaterial(new THREE.MeshStandardMaterial({ map }), uniforms, opts));
  materials.push(patchMaterial(new THREE.MeshStandardMaterial({ map, normalMap: map }), uniforms, { bark: true }),
    patchMaterial(new THREE.MeshDepthMaterial({ map }), uniforms, { wind: 'crown', feed: true }));
  const keys = new Set<string>();
  for (const m of materials) {
    const key = m.customProgramCacheKey(), version = m.version, first = patched(m);
    assert.match(key, /^env-ws2-v2:/);
    assert.ok(!keys.has(key), key);
    keys.add(key);
    uniforms.uEnvCoverage.value = 1 - uniforms.uEnvCoverage.value;
    uniforms.uLeafGain.value = 1 - uniforms.uLeafGain.value;
    uniforms.uFeedCount.value = 4;
    uniforms.uOrigin.value.set(200, 400);
    assert.equal(m.version, version);
    assert.equal(m.customProgramCacheKey(), key);
    assert.deepEqual(patched(m), first);
  }
});

test('leaf lighting, signed frame, coverage, crop and depth use matching wind and slot decoding', () => {
  const owner = new Owner(), u = shared(), atlas = new THREE.Texture(), leafDetail = new THREE.Texture();
  const kit = vegetationFromTextures(48, u, owner, false, { atlas, leafDetail, bark: atlas, barkNormal: atlas });
  const crown = patched(kit.leafMaterial), depth = patched(kit.leafDepth);
  assert.match(kit.leafMaterial.customProgramCacheKey(), /:w7-fruit-tint:v2$/);
  assert.match(kit.leafDepth.customProgramCacheKey(), /:depth$/);
  assert.match(kit.fruitMaterial.customProgramCacheKey(), /:w7-cluster-v3$/);
  assert.match(kit.fallenMaterial.customProgramCacheKey(), /:fallen-v1$/);
  for (const m of [kit.leafMaterial, kit.shrubMaterial]) {
    const s = patched(m), fs = s.fragmentShader;
    assert.equal(s.uniforms.uLeafDetail.value, leafDetail);
    assert.equal(fs.match(/textureGrad\(uLeafDetail/g)?.length, 1);
    assert.ok(fs.indexOf('dFdx(vMapUv)') < fs.indexOf('#include <map_fragment>'));
    assert.ok(fs.includes('dot(T,T) > 1e-8') && fs.includes('dot(B0,B0) > 1e-8'));
    assert.ok(fs.includes('isOrthographic ? 0.0') && fs.includes('mix(1.65,0.55,leafThickness)*envAo*envCs'));
    assert.ok(fs.includes('if (uEnvCoverage > 0.5)'));
    assert.equal(fs.includes('uCanopyBounce.xyz'), m === kit.shrubMaterial);
  }
  for (const m of [kit.leafDepth, kit.plantMaterial, kit.nearMaterial, kit.litterMaterial]) {
    assert.ok(!patched(m).fragmentShader.includes('uLeafDetail'));
  }
  const shake = (vs: string) => vs.slice(vs.indexOf('if (envSlot >= 0.0)'), vs.indexOf('vEnvWorld = envWorld.xyz;'));
  assert.ok(shake(crown.vertexShader).includes('uFeed[i].z == envSlot'));
  assert.equal(shake(crown.vertexShader), shake(depth.vertexShader));
  assert.ok(!patched(kit.shrubMaterial).vertexShader.includes('uFeed['));
  assert.ok(!('ENV_FADE' in depth.defines));
  assert.ok(crown.vertexShader.includes('max( envRadius, 0.1 )') && !crown.vertexShader.includes('max( aCrown.w'));
  assert.ok(crown.vertexShader.includes('texelFetch( uCrop'));
  for (let i = 0; i < 1000; i++) assert.ok(Math.hypot(0.048 * Math.sin(i * 13), 0.036 * Math.sin(i * 17)) <= 0.06);
  owner.dispose();
});

test('camera and sun compact signed crown tags independently, including identical shrub centres and edge slots', () => {
  const culler = createCuller(createGrid(80, 16)), group = new THREE.Group();
  assert.throws(() => crownTag(4096, 1));
  assert.equal(crownTag(4095, 1e6), -16777214);
  const xs = [40, -40, 41, -41];
  for (const slot of [0, 4095, -1]) {
    const geometry = new THREE.BoxGeometry();
    const mesh = new THREE.InstancedMesh(geometry, new THREE.MeshStandardMaterial(), xs.length);
    const data = new THREE.InstancedBufferAttribute(new Float32Array(xs.length * 4), 4);
    geometry.setAttribute('aCrown', data);
    xs.forEach((x, i) => {
      mesh.setMatrixAt(i, new THREE.Matrix4().makeTranslation(x, 0, 0));
      data.setXYZW(i, x, 0, 0, slot < 0 ? 10 : crownTag(slot, 10));
    });
    mesh.castShadow = true;
    group.add(mesh);
    culler.add(mesh);
  }
  const camera = new THREE.OrthographicCamera(-8, 8, 8, -8, 0.1, 100);
  camera.position.set(-40, 10, 0); camera.lookAt(-40, 0, 0);
  const light = new THREE.DirectionalLight();
  light.position.set(40, 10, 0); light.target.position.set(40, 0, 0);
  for (const [enabled, keep, expected] of [[true, 1, 2], [true, 0.45, 1], [false, 1, 4]] as const) {
    culler.enabled = enabled;
    for (const kind of culler.kinds) kind.colour.userData.keep = keep;
    culler.update(camera, light, false);
    culler.kinds.forEach(({ colour, shadow }, batch) => {
      assert.ok(shadow);
      for (const mesh of [colour, shadow]) {
        assert.equal(mesh.count, expected);
        const tag = mesh.geometry.getAttribute('aCrown');
        for (let i = 0; i < mesh.count; i++) {
          const x = mesh.instanceMatrix.array[16 * i + 12], w = tag.getW(i), q = -w % 4096;
          assert.equal(tag.getX(i), x);
          if (enabled) assert.equal(Math.sign(x), mesh === colour ? -1 : 1);
          assert.equal(w < 0 ? Math.floor(-w / 4096) : -1, [0, 4095, -1][batch]);
          assert.ok(Math.abs((w < 0 ? 4 * q / (4095 - q) : w) - 10) < 0.007);
        }
      }
    });
  }
  culler.enabled = true;
  culler.update(camera, light, false, 100, false);
  for (const { colour, shadow } of culler.kinds) assert.deepEqual([colour.count, shadow?.count], [2, 4]);
  culler.update(camera, light, false, 100, true);
  for (const { colour, shadow } of culler.kinds) assert.deepEqual([colour.count, shadow?.count], [2, 2]);
  culler.dispose();
});

test('steady and held light frames reuse the caster buffers and defer trim changes until refresh', () => {
  const culler = createCuller(createGrid(32, 8));
  const camera = new THREE.OrthographicCamera(-6, 6, 6, -6, 0.1, 50);
  camera.position.z = 10;
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 4);
  for (let i = 0; i < 4; i++) mesh.setMatrixAt(i, new THREE.Matrix4().makeTranslation(i < 2 ? 1 : 20, 0, 0));
  mesh.castShadow = true;
  const kind = culler.add(mesh);
  const light = new THREE.DirectionalLight();
  light.position.set(0, 0, 10);
  light.shadow.mapSize.setScalar(2560);
  const update = (refresh = true) => culler.update(camera, light, false, 30, refresh);
  update();
  const { visS, shadow } = kind;
  assert.ok(shadow);
  const matrices = shadow.instanceMatrix.array, version = shadow.instanceMatrix.version;
  const pitch = 10 / 2560;
  for (let i = 0; i < 240; i++) {
    light.position.x = light.target.position.x = i / 240 * pitch * 0.2;
    update(i % 2 === 0);
    assert.equal(shadow.instanceMatrix.array, matrices);
    assert.equal(kind.visS, visS);
  }
  assert.equal(culler.stats().lightScans, 1);
  assert.equal(shadow.instanceMatrix.version, version);
  light.position.x = light.target.position.x = pitch * 0.3;
  update();
  assert.equal(culler.stats().lightScans, 2, 'movement accumulates against the last scan');
  mesh.userData.keep = 0.5;
  camera.position.x = 20;
  update(false);
  assert.equal(shadow.count, 2);
  assert.equal(kind.colour.count, 1);
  assert.equal(kind.colour.instanceMatrix.array[12], 20);
  update();
  assert.equal(shadow.count, 1);
  assert.equal(culler.stats().lightScans, 2, 'deferred trim reuses previous visibility');
  light.position.x = light.target.position.x = 20;
  update(false);
  assert.equal(matrices[12], 1);
  update();
  assert.equal(matrices[12], 20);
  light.shadow.camera.left = -24;
  light.shadow.camera.updateProjectionMatrix();
  update();
  assert.equal(shadow.count, 2, 'extent change admits the second cell');
  light.target.position.x = 19;
  update();
  assert.equal(culler.stats().lightScans, 5);
  culler.dispose();
});

test('rooted blade profiles preserve seed draws, bounds, fern and litter UVs and collapse motion with density', () => {
  const owner = new Owner(), atlas = new THREE.Texture();
  const kit = vegetationFromTextures(48, shared(), owner, true, { atlas, leafDetail: atlas, bark: atlas, barkNormal: atlas });
  assert.ok(kit.near);
  const random = rng(48 * 17 + 911);
  for (const [i, mesh] of kit.near.meshes.entries()) {
    const seeds = mesh.geometry.getAttribute('aSeed');
    assert.equal(mesh.count, [5200, 4200][i]);
    for (let j = 0; j < mesh.count; j++) {
      for (let k = 0; k < 4; k++) assert.equal(seeds.array[j * 4 + k], Math.fround(random()));
      for (let k = 0; k < 6; k++) random();
    }
  }
  // H moved 400 of the old 3000 sprays to the trunk bases (vegetation.ts root-litter).
  assert.equal(kit.near.litter.count, NEAR_LITTER);
  assert.equal(NEAR_LITTER, 2600);
  const uv = kit.frond.getAttribute('uv');
  assert.ok(uv.array.every(v => v >= 0 && v <= 0.5));
  assert.ok(kit.frond.getAttribute('aBlade').array.every(v => v === 0));
  assert.deepEqual([...kit.litterGeo.getAttribute('uv').array].map(v => v * 1024),
    [268, 772, 436, 772, 268, 604, 436, 604]);
  const blade = kit.herb.getAttribute('aBlade'), pos = kit.herb.getAttribute('position');
  assert.equal(kit.herb.index!.count, 72);
  for (let i = 0; i < pos.count; i++) {
    const f = new THREE.Vector2(blade.getX(i), blade.getY(i)), t = pos.getY(i);
    assert.ok(Math.abs(f.length() - 1) < 1e-6);
    const p = new THREE.Vector2(pos.getX(i), pos.getZ(i));
    for (const [w, h, l] of [[1.2, 0.7, 1.4], [0.55, 1.25, 0.45], [0.8, 1.05, 1.1], [1, 0.55, 1.8]]) {
      const xz = p.clone().addScaledVector(f, -p.dot(f)).multiplyScalar(w).addScaledVector(f, 0.35 * t * t * l);
      assert.ok(Math.hypot(xz.length(), t * h) <= kit.herb.boundingSphere!.radius + 1e-6);
      if (!t) assert.ok(Math.abs(xz.dot(f)) < 1e-6);
    }
  }
  for (const m of [kit.plantMaterial, kit.nearMaterial]) {
    const vs = patched(m).vertexShader;
    assert.ok(vs.includes('plantScale * envWind') && vs.includes('plantScale * envBendAway'));
    assert.ok(vs.includes('textureLod(uNoise, root*0.045') && !vs.includes('gl_InstanceID'));
    assert.ok(vs.includes(m === kit.nearMaterial ? 'envSeed = envNearXZ' : 'envPlantHash(instanceMatrix[3].xz'));
  }
  const wrap = (root: number, focus: number) => root - 64 * Math.floor((root - focus + 32) / 64);
  assert.equal(wrap(62, -12), wrap(62, 20));
  assert.equal(wrap(62, 32), 62);
  owner.dispose();
});

test('only eligible drawn foragers move their host, with deterministic caps, release and window handoff', () => {
  const world = createWorld(48);
  world.trees = world.trees.slice(0, 9).map((t, i) => ({ ...t, id: 100001 + i, position: [i - 4, 0, 0], canopy: 6, height: 10, fruit: 1, maxFruit: 1 }));
  world.chimps = world.chimps.slice(0, 10).map((c, i) => ({ ...c, id: 10 - i, alive: true }));
  const u = shared(), focus = new THREE.Vector3(), lanes = u.uFeed.value.slice();
  const kit = { fallenGeo: new THREE.IcosahedronGeometry(1, 0), fallenMaterial: new THREE.MeshStandardMaterial(), feedOwner: null };
  const terrain = { origin: [0, 0] as [number, number], height: () => 2, trailAt: () => 0, poolDistance: () => Infinity,
    riverDistance: () => Infinity, river: { width: 1 } };
  const slots = new Map(world.trees.map((t, i) => [t.id, i]));
  const bases = new Map(world.trees.map((t, i) => [t.id, { x: i - 4, z: 0, g: 2 }]));
  const limbs = new Map(world.trees.map((t, i) => [t.id, [1, -1].map(z => ({
    a: new THREE.Vector3(i - 4, 8, 0), b: new THREE.Vector3(i - 4, 9, z), r: 0.3,
  }))]));
  const group = new THREE.Group();
  const update = createFeeding(kit, group, u, terrain, new Float32Array(), slots, limbs, bases, 168, world.seed);
  const fallen = group.getObjectByName('fallen-fruit');
  assert.ok(fallen instanceof THREE.InstancedMesh && fallen.instanceColor);
  const target = (id: number) => id === 1 ? 4 : id - 2;
  let mode = 'normal';
  const reader: FeedSource = {
    drawnAct(id, act) {
      act.action = mode === 'rest' ? 'rest' : 'forage';
      act.targetId = mode === 'stale' ? -1 : world.trees[target(id)].id;
      act.about = mode === 'about'; act.way = mode === 'walking' ? 1 : 0;
      return mode !== 'missing';
    },
    getPosition(id, out) {
      out.set(target(id) - 4, mode === 'ground' ? 2 : 8, mode === 'far' ? 8 : mode === 'invalid' ? NaN : 0);
      return mode !== 'absent';
    },
  };
  u.uBend.value[0].set(8, 2, 4, 6);
  for (mode of ['rest', 'missing', 'walking', 'about', 'ground', 'far', 'invalid', 'absent', 'stale']) {
    update(world, reader, focus, 0.1, false);
    assert.equal(u.uFeedCount.value, 0, mode);
    assert.equal(fallen.count, 0);
  }
  mode = 'normal';
  const original = structuredClone(world.trees);
  update(world, reader, focus, 0.08, false);
  assert.equal(u.uFeedCount.value, 8);
  assert.deepEqual(lanes.map(v => v.z), [4, 3, 5, 2, 6, 1, 7, 0]);
  const chosen = new THREE.Vector3();
  selectedBranch(limbs.get(100005), 100005, 1, chosen);
  assert.equal(lanes[0].y, Math.sign(chosen.z));
  assert.equal(lanes[0].w, 1 - Math.exp(-1));
  assert.equal(fallen.count, 48);
  assert.ok(!fallen.castShadow && fallen.receiveShadow && !fallen.frustumCulled);
  const version = fallen.instanceMatrix.version, matrices = fallen.instanceMatrix.array.slice();
  focus.x = -1;
  update(world, reader, focus, 0.08, false);
  assert.equal(lanes[0].z, 3);
  assert.equal(fallen.instanceMatrix.version, version);
  assert.deepEqual(fallen.instanceMatrix.array, matrices);
  assert.deepEqual(world.trees, original);
  update(world, reader, focus, 0.08, true);
  assert.equal(fallen.count, 48);
  assert.equal(u.uFeedCount.value, 0);
  assert.ok(lanes.every(l => !l.lengthSq()));
  for (const chimp of world.chimps) chimp.alive = chimp.id === 2;
  update(world, reader, focus, 0.08, false);
  assert.equal(fallen.count, 6);
  assert.equal(u.uFeedCount.value, 1);
  const one = fallen.instanceMatrix.array.slice(0, 96);
  world.trees[0].fruit = 0;
  update(world, reader, focus, 0.16, false);
  assert.equal(fallen.count, 0);
  assert.equal(lanes[0].w, (1 - Math.exp(-1)) * Math.exp(-1));
  update(world, reader, focus, 1, false);
  assert.equal(u.uFeedCount.value, 0);
  world.trees[0].fruit = 1;
  update(world, reader, focus, 0.08, false);
  assert.deepEqual(fallen.instanceMatrix.array.slice(0, 96), one);
  const replacement = createFeeding(kit, new THREE.Group(), u, terrain, new Float32Array(),
    new Map([[100002, 0]]), limbs, bases, 168, world.seed);
  assert.equal(u.uFeedCount.value, 1);
  replacement(world, reader, focus, 0.08, false);
  assert.equal(u.uFeedCount.value, 0);
  update(world, reader, focus, 0.08, false);
  update(world, null, focus, 0.08, false);
  assert.equal(u.uFeedCount.value, 0);
  assert.equal(fallen.count, 0);
  update(world, reader, focus, 0.08, false);
  update(world, { getPosition: reader.getPosition }, focus, 0.08, false);
  assert.equal(u.uFeedCount.value, 0);
  assert.deepEqual(u.uBend.value[0].toArray(), [8, 2, 4, 6]);
  lanes.forEach((lane, i) => assert.equal(lane, u.uFeed.value[i]));
});

test('projected shoot axes follow the outer limb and remain orthonormal at the poles', () => {
  const limb = new THREE.Vector3(2, 1, -1);
  for (const normal of [new THREE.Vector3(0,1,0), new THREE.Vector3(0,-1,0), new THREE.Vector3(1,2,3), limb.clone()]) {
    for (const axis of [limb, normal]) {
      const frame = shootFrame(normal, axis, new THREE.Matrix4());
      const x = new THREE.Vector3(), y = new THREE.Vector3(), z = new THREE.Vector3();
      frame.extractBasis(x,y,z);
      assert.ok(Math.abs(frame.determinant() - 1) < 1e-10);
      assert.ok(z.distanceTo(normal.clone().normalize()) < 1e-10);
      assert.ok(Math.abs(y.dot(z)) < 1e-10);
      const projected = axis.clone().projectOnPlane(z);
      if (projected.lengthSq() > 1e-8) assert.ok(y.distanceTo(projected.normalize()) < 1e-10);
    }
  }
});

test('shoot mip area survives quantization and the sparse hull includes every bilinear footprint', () => {
  const atlas = new THREE.Texture(), w = 1024, n = w / 2;
  const data = new Uint8Array(w*w*4);
  const random = rng(59);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (y > 22 && y < n-32 && Math.abs(x-n/2) < Math.min(0.61*y, n*0.34)) {
      data[4*((n+y)*w+n+x)+3] = Math.floor(256 * random());
    }
  }
  const levels = leafMips(data, w);
  atlas.mipmaps = levels;
  const hull = shootHull(atlas);
  assert.ok(hull);
  const edges = hull.map(([u, v], i) => {
    const [nextU, nextV] = hull[(i + 1) % hull.length];
    return { u, v, dx: nextU - u, dy: nextV - v };
  });
  let target = 0;
  for (const mip of levels) {
    let covered = 0;
    const cell = mip.width / 2;
    for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) {
      const a = mip.data[4*((cell+y)*mip.width+cell+x)+3];
      if (!a) continue;
      covered += a;
      for (const { u, v, dx, dy } of edges) {
        // The least signed distance over the square of filter support.
        const d = dx*(y+0.5-v*cell) - dy*(x+0.5-u*cell) - Math.abs(dx) - Math.abs(dy);
        assert.ok(d >= -1e-7);
      }
    }
    const share = covered / (cell * cell * 255);
    if (!target) target = share;
    assert.ok(Math.abs(share / target - 1) <= 0.005);
  }
  const owner = new Owner();
  const kit = vegetationFromTextures(48, shared(), owner, false, { atlas, leafDetail: atlas, bark: atlas, barkNormal: atlas });
  assert.deepEqual(kit.crownGeometries.map(g => g.index!.count / 3), [10, 16]);
  assert.equal(kit.shrubGeometry.index!.count / 3, 8);
  assert.ok(kit.shrubGeometry.attributes.uv.array.every(value => value >= 0.5 && value <= 1));
  for (const material of [kit.leafMaterial, kit.shrubMaterial, kit.leafDepth]) {
    const fs = patched(material).fragmentShader;
    assert.ok(fs.includes('floor(diffuseColor.a * sampleCount + jitter)') && !fs.includes('envMip *'));
  }
  data.fill(255);
  atlas.mipmaps = leafMips(data, w);
  assert.equal(shootHull(atlas), undefined);
  owner.dispose(); atlas.dispose();
});

test('wood wraps by girth, shares the terrain sample for moss and dims only the key during shadow fade', () => {
  assert.deepEqual([0.03,0.14,0.35,0.7,1.25].map(barkWraps), [1,1,2,4,7]);
  const u = shared(), map = new THREE.Texture();
  assert.equal(u.uShadowVis.value, 1);
  const material = patchMaterial(new THREE.MeshStandardMaterial({ map, normalMap: map }), u,
    { bark: true, forestAO: true, moss: 0.55, fade: 'wood' });
  const { vertexShader: vs, fragmentShader: fs, uniforms } = patched(material);
  assert.equal(uniforms.uShadowVis, u.uShadowVis);
  assert.ok(vs.includes('aBarkUv.y + uv.y * length(instanceMatrix[1].xyz)') && vs.includes('vNormalMapUv = vMapUv'));
  assert.ok(fs.includes('vEnvWorld.y - envTerrainY') && fs.includes('collar * 0.25'));
  assert.equal(fs.match(/envSkyVisibility\(vEnvWorld,/g)?.length, 1);
  assert.match(fs, /mix\(coverOcclusion, 1\.0, uShadowVis\)/);
  assert.match(fs, /#if UNROLLED_LOOP_INDEX == 0\s+directLight.color \*= envKeyVisibility;/);
  u.uShadowVis.value = 0;
  assert.equal(patched(material).fragmentShader, fs);
  map.dispose(); material.dispose();
});
