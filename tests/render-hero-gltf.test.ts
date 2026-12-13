// Stage W6 (O): the sculpted hero asset (public/models/chimp-hero-adult.glb) and its loader (creatures/hero-gltf.ts).
// The geometry checks every body level must pass (closed, eye, ear, brow, swelling and tuft) run on the asset in
// tests/render-body.test.ts; this suite checks the file itself, its parity with the procedural hero it replaces, the
// sculpted anatomy it adds, and that every way of not getting it leaves the procedural hero in place, silently.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { EAR, EYE, HERO_SCULPT, buildChimpGeometry } from '../src/render/creatures/body';
import { BONE_COUNT, abductArm } from '../src/render/creatures/rig';
import { HERO_ATTRIBUTES, HERO_FORMAT, HERO_LIMITS, HERO_VERSION, heroAssetUrl, heroMeshReport, loadHeroChimpAsset, parseHeroChimpGlb, validateHeroGeometry } from '../src/render/creatures/hero-gltf';
import { HERO_GLB_PATH, buildHeroChimpGlb } from '../scripts/build-hero-chimp-glb';

const file = readFileSync(HERO_GLB_PATH);
const bytes = () => file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
const asset = await parseHeroChimpGlb(bytes());
const hero = buildChimpGeometry(0.009, false).geometry;
const EXTRAS = { format: HERO_FORMAT, version: HERO_VERSION, boneCount: BONE_COUNT, eye: { c: [...EYE.c], r: EYE.r }, ear: { c: [...EAR.c], r: [...EAR.r], rotY: EAR.rotY } };
const ok = (body: ArrayBuffer | null, status = 200) => (async () => new Response(body, { status })) as unknown as typeof fetch;

test('the asset is a compact, closed mesh on the procedural skeleton', () => {
  assert.ok(file.byteLength < HERO_LIMITS.maxBytes, `${file.byteLength} bytes`);
  const r = heroMeshReport(asset);
  assert.equal(r.boundaryEdges, 0, 'no edge with a single triangle');
  assert.equal(r.unpairedEdges, 0, 'every directed edge has its opposite: one winding throughout');
  assert.ok(r.vertices >= HERO_LIMITS.minVertices && r.vertices <= HERO_LIMITS.maxVertices, `${r.vertices} vertices (16-bit index)`);
  assert.ok(r.vertices > hero.getAttribute('position').count * 1.5, 'finer than the procedural hero it replaces');
  assert.ok(Math.abs(r.volume / heroMeshReport(hero).volume - 1) < 0.03, `volume ${r.volume.toFixed(4)} m³ matches the procedural hero`);
  // Stored compactly: bytes for joints, weights and regions, shorts for normals, one 16-bit index.
  assert.ok(asset.getAttribute('aSkinIndex').array instanceof Uint8Array && asset.getAttribute('aSkinWeight').normalized);
  assert.ok(asset.getAttribute('normal').array instanceof Int16Array && asset.getAttribute('normal').normalized);
  assert.ok(asset.getIndex()!.array instanceof Uint16Array);
  const sw = asset.getAttribute('aSkinWeight').array as Uint8Array;
  for (let v = 0; v < sw.length; v += 4) assert.equal(sw[v] + sw[v + 1] + sw[v + 2] + sw[v + 3], 255, `vertex ${v / 4}: weights sum to one exactly`);
  assert.deepEqual(validateHeroGeometry(asset, EXTRAS), []);
});

test('the asset is reproducible: a fresh build from the sources is the committed file, byte for byte', async () => {
  const { glb } = await buildHeroChimpGlb();
  assert.equal(glb.byteLength, file.byteLength, 'size; run pnpm exec tsx scripts/build-hero-chimp-glb.ts after changing body.ts');
  assert.ok(Buffer.from(glb).equals(file), 'bytes; run pnpm exec tsx scripts/build-hero-chimp-glb.ts after changing body.ts');
});

test('attribute parity: the same channels as the procedural hero, and the same bones and regions at the same places', () => {
  const names = (g: THREE.BufferGeometry) => Object.keys(g.attributes).sort();
  assert.deepEqual(names(asset), names(hero));
  assert.deepEqual(names(asset), Object.values(HERO_ATTRIBUTES).map(a => a.name).sort());
  // Nearest asset vertex to each procedural one (a coarse hash grid): its dominant bone and its region channels.
  const P = asset.getAttribute('position'), cell = 0.01, grid = new Map<string, number[]>();
  const key = (x: number, y: number, z: number) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
  for (let v = 0; v < P.count; v++) { const k = key(P.getX(v), P.getY(v), P.getZ(v)); const l = grid.get(k); if (l) l.push(v); else grid.set(k, [v]); }
  const nearest = (x: number, y: number, z: number) => {
    let best = -1, d = Infinity;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) for (const v of grid.get(key(x + i * cell, y + j * cell, z + k * cell)) ?? []) {
      const e = (P.getX(v) - x) ** 2 + (P.getY(v) - y) ** 2 + (P.getZ(v) - z) ** 2; if (e < d) { d = e; best = v; }
    }
    return { v: best, d: Math.sqrt(d) };
  };
  const dominant = (g: THREE.BufferGeometry, v: number) => { const si = g.getAttribute('aSkinIndex'), sw = g.getAttribute('aSkinWeight'); let b = 0; for (let k = 1; k < 4; k++) if (sw.getComponent(v, k) > sw.getComponent(v, b)) b = k; return si.getComponent(v, b); };
  const hp = hero.getAttribute('position');
  let n = 0, far = 0, sameBone = 0;
  const diff = { aRegA: [0, 0, 0, 0], aRegB: [0, 0, 0, 0], aRegC: [0, 0, 0, 0] } as Record<string, number[]>;
  for (let v = 0; v < hp.count; v += 7) {
    const { v: a, d } = nearest(hp.getX(v), hp.getY(v), hp.getZ(v));
    n++;
    if (a < 0 || d > 0.006) { far++; continue; }
    if (dominant(asset, a) === dominant(hero, v)) sameBone++;
    for (const name of Object.keys(diff)) for (let k = 0; k < 4; k++) if (Math.abs(asset.getAttribute(name).getComponent(a, k) - hero.getAttribute(name).getComponent(v, k)) > 0.25) diff[name][k]++;
  }
  assert.ok(far / n < 0.03, `${far} of ${n} procedural vertices have no asset vertex within 6 mm (the surfaces coincide)`);
  assert.ok(sameBone / (n - far) > 0.95, `dominant bone agrees at ${(sameBone / (n - far) * 100).toFixed(1)}%`);
  for (const [name, d] of Object.entries(diff)) d.forEach((c, k) => assert.ok(c / (n - far) < 0.05, `${name}[${k}] differs by more than 0.25 at ${(c / (n - far) * 100).toFixed(1)}% of vertices`));
});

test('the sculpted anatomy is there: lid margins, nostrils, the lip parting, finger grooves and palm pads (the concha: render-body)', () => {
  const ray = (g: THREE.BufferGeometry, o: [number, number, number], d: [number, number, number]) => {
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial());
    const hit = new THREE.Raycaster(new THREE.Vector3(...o), new THREE.Vector3(...d).normalize()).intersectObject(m)[0];
    m.material.dispose();
    assert.ok(hit, `a surface along the ray from ${o}`);
    return hit.distance;
  };
  const deeper = (o: [number, number, number], d: [number, number, number]) => ray(asset, o, d) - ray(hero, o, d);
  // Upper lid margin: the asset stands proud of the procedural socket rim above the eye.
  const up = EYE.c[1] + (EYE.r + HERO_SCULPT.lidUpper.off) * Math.sin(HERO_SCULPT.lidUpper.polar);
  assert.ok(deeper([EYE.c[0], up, 0.25], [0, 0, -1]) < -0.0008, 'upper lid margin stands proud');
  // Nostril: recessed into the nose.
  assert.ok(deeper([HERO_SCULPT.nostril.c[0], HERO_SCULPT.nostril.c[1], 0.25], [0, 0, -1]) > 0.0012, 'nostril cut into the nose');
  // Lip parting: a line, deeper at the seam than 4 mm above or below it on the asset.
  const lip = (y: number) => ray(asset, [0.006, y, 0.25], [0, 0, -1]);
  assert.ok(lip(1.0905) - Math.min(lip(1.0945), lip(1.0865)) > 0.0006, 'the lips part along the seam');
  // Fingers: the back of the hand between the index and middle finger is a groove; over a finger it is not.
  const back = (x: number) => { const o = abductArm([x, 0.32, 0.06]); return ray(asset, o, [0, 0, -1]); };
  const between = 0.244 - 0.01475;
  assert.ok(back(between) - back(0.244 - 0.0075) > 0.0012, 'a groove between the fingers');
  // Palm: the pads stand proud of the procedural palm.
  const pad = HERO_SCULPT.palmPads[0].c, o = abductArm([pad[0], pad[1], -0.12]);
  assert.ok(deeper(o, [0, 0, 1]) < -0.0005, 'thenar pad');
});

test('loader: Node and every failure resolve null without a log line; the real file loads', async () => {
  assert.equal(heroAssetUrl(), '/models/chimp-hero-adult.glb');
  const logged: unknown[] = [];
  const saved = { error: console.error, warn: console.warn, log: console.log };
  console.error = console.warn = console.log = (...a: unknown[]) => { logged.push(a); };
  const reasons: string[] = [];
  const onFail = (r: string) => { reasons.push(r); };
  try {
    const realFetch = globalThis.fetch;
    // No fetch at all (old browsers; a stripped runtime).
    (globalThis as { fetch?: unknown }).fetch = undefined;
    try { assert.equal(await loadHeroChimpAsset({ onFail }), null); } finally { globalThis.fetch = realFetch; }
    assert.equal(await loadHeroChimpAsset({ fetch: ok(null, 404), onFail }), null);
    assert.equal(await loadHeroChimpAsset({ fetch: (async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch, onFail }), null);
    assert.equal(await loadHeroChimpAsset({ fetch: ok(new ArrayBuffer(64)), onFail }), null);
    // Node's own fetch cannot read the site-relative URL: the default path also resolves null.
    assert.equal(await loadHeroChimpAsset({ onFail }), null);
    // A file built for another layout is refused (the version is part of the contract).
    const json = file.subarray(20, 20 + file.readUInt32LE(12)).toString('utf8');
    const stale = Buffer.from(file);
    const swapped = json.replace(`"version":${HERO_VERSION}`, `"version":${HERO_VERSION + 1}`);
    assert.equal(swapped.length, json.length);
    stale.write(swapped, 20, 'utf8');
    assert.equal(await loadHeroChimpAsset({ fetch: ok(stale.buffer.slice(stale.byteOffset, stale.byteOffset + stale.byteLength) as ArrayBuffer), onFail }), null);
    const g = await loadHeroChimpAsset({ fetch: ok(bytes()), onFail });
    assert.ok(g, 'the committed asset loads');
    assert.equal(g.getAttribute('position').count, asset.getAttribute('position').count);
    assert.ok(g.boundingSphere && g.boundingSphere.radius > 0.6 && g.boundingSphere.radius < 0.8);
  } finally { Object.assign(console, saved); }
  assert.deepEqual(logged, [], 'nothing logged');
  assert.equal(reasons.length, 6);
  assert.equal(reasons[0], 'no fetch');
  assert.equal(reasons[1], 'HTTP 404');
  assert.match(reasons[5], /version 2 is not 1/);
});

test('validation names what is wrong with a geometry it refuses', () => {
  const extras = EXTRAS;
  assert.match(validateHeroGeometry(asset, { ...extras, boneCount: BONE_COUNT + 1 }).join(), /bones/);
  assert.match(validateHeroGeometry(asset, { ...extras, eye: { c: [EYE.c[0] + 0.001, EYE.c[1], EYE.c[2]], r: EYE.r } }).join(), /eye landmark/);
  assert.match(validateHeroGeometry(asset, { ...extras, format: 'other' }).join(), /format/);
  const missing = asset.clone(); missing.deleteAttribute('aRegC');
  assert.match(validateHeroGeometry(missing, extras).join(), /missing attribute aRegC/);
  missing.dispose();
});
