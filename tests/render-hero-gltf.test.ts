// Stage W6 (O): the sculpted hero asset (public/models/chimp-hero-adult.glb) and its loader (creatures/hero-gltf.ts).
// The geometry checks every body level must pass (closed, eye, ear, brow, swelling and tuft) run on the asset in
// tests/render-body.test.ts; this suite checks the file itself, its parity with the procedural hero it replaces, the
// sculpted anatomy it adds, and that every way of not getting it leaves the procedural hero in place, silently.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { EAR, EYE, HERO_SCULPT, buildChimpGeometry } from '../src/render/creatures/body';
import { B, BONE_COUNT, FACS_NAMES, ROW_ABI, abductArm } from '../src/render/creatures/rig';
import { LOD_FADE, advanceLod, bodyLodFade, heroLodBusy, holdHeroLod, selectLod } from '../src/render/creatures';
import { HERO_ABI, HERO_ATTRIBUTES, HERO_FORMAT, HERO_LIMITS, HERO_VERSION, heroAbi, heroAssetUrl, heroMeshReport, loadHeroChimpAsset, parseHeroChimpGlb, validateHeroGeometry } from '../src/render/creatures/hero-gltf';
import { HERO_GLB_PATH, HERO_MOUTH, buildHeroChimpGlb } from '../scripts/build-hero-chimp-glb';

const file = readFileSync(HERO_GLB_PATH);
const bytes = () => file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength) as ArrayBuffer;
const asset = await parseHeroChimpGlb(bytes());
const hero = buildChimpGeometry(0.009, false).geometry;
const EXTRAS = { format: HERO_FORMAT, version: HERO_VERSION, boneCount: HERO_ABI[HERO_VERSION].boneCount, eye: { c: [...EYE.c], r: EYE.r }, ear: { c: [...EAR.c], r: [...EAR.r], rotY: EAR.rotY } };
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
  // (Relabelled as ABI 2 it is held to ABI 2: another format, 33 bones, this build's row layout and channel list.)
  assert.match(reasons[5], /format chimpbench-hero-chimp is not chimpbench-chimp-family.*built for 31 bones, ABI 2 has 33.*row ABI undefined is not 2.*expression channels differ/);
});

test('validation names what is wrong with a geometry it refuses', () => {
  const extras = EXTRAS;
  assert.match(validateHeroGeometry(asset, { ...extras, boneCount: BONE_COUNT }).join(), /built for 33 bones, ABI 1 has 31/);
  assert.match(validateHeroGeometry(asset, { ...extras, eye: { c: [EYE.c[0] + 0.001, EYE.c[1], EYE.c[2]], r: EYE.r } }).join(), /eye landmark/);
  assert.match(validateHeroGeometry(asset, { ...extras, format: 'other' }).join(), /format/);
  const missing = asset.clone(); missing.deleteAttribute('aRegC');
  assert.match(validateHeroGeometry(missing, extras).join(), /missing attribute aRegC/);
  missing.dispose();
});

// W6.1: the material paints an open mouth along the seam (regC.x) and places teeth by the lip side (regC.w): a tooth
// band where |2w - 1| passes 0.5 (material.ts), dark mid-gap. The asset must open where it is sculpted to part, with a
// narrow upper row that fades at the corners and no lower row over the stretched jaw.
test('open mouth: the asset opens at the lip parting, a narrow upper tooth row over a dark mouth, no lower band', () => {
  const P = asset.getAttribute('position'), C = asset.getAttribute('aRegC'), si = asset.getAttribute('aSkinIndex'), sw = asset.getAttribute('aSkinWeight');
  const jaw = (v: number) => { let w = 0; for (let k = 0; k < 4; k++) { const b = si.getComponent(v, k); if (b === B.jaw || b === B.lipL) w += sw.getComponent(v, k); } return w >= 0.5; };
  const band = (w: number) => { const side = Math.abs(w * 2 - 1), t = Math.max(0, Math.min(1, (side - 0.5) / 0.28)); return t * t * (3 - 2 * t); };
  // No lower row: wherever the seam is painted, the lip side stays at or above the jaw side's mid-gap value.
  let seamVerts = 0;
  for (let v = 0; v < P.count; v++) if (C.getX(v) > 0) {
    seamVerts++;
    assert.ok(C.getW(v) > 0.27, `vertex ${v}: lip side ${C.getW(v).toFixed(3)} would paint a lower tooth row`);
    if (jaw(v)) assert.ok(C.getW(v) < 0.5, `vertex ${v}: jaw-side seam vertex carries an upper-row value`);
  }
  assert.ok(seamVerts > 100, `${seamVerts} seam vertices`);
  // The stretched triangles (lip to lip) lie on the sculpted parting, and teeth fill only a narrow upper share of them.
  const index = asset.getIndex()!;
  let stretched = 0, midline = 0, offLine = 0, samples = 0, teeth = 0;
  for (let t = 0; t < index.count; t += 3) {
    const tri = [index.getX(t), index.getX(t + 1), index.getX(t + 2)];
    if (!tri.every(v => C.getX(v) > 0)) continue;
    const sides = tri.map(jaw);
    if (sides.every(s => s) || sides.every(s => !s)) continue;
    stretched++;
    const cx = tri.reduce((s, v) => s + P.getX(v), 0) / 3, cy = tri.reduce((s, v) => s + P.getY(v), 0) / 3;
    if (Math.abs(cx) < 0.02) { midline++; if (Math.abs(cy - HERO_MOUTH.line) > 0.0025) offLine++; }
    for (let i = 0; i <= 8; i++) for (let j = 0; i + j <= 8; j++) {
      const w = (i * C.getW(tri[0]) + j * C.getW(tri[1]) + (8 - i - j) * C.getW(tri[2])) / 8;
      samples++; if (band(w) > 0.5) teeth++;
    }
  }
  assert.ok(stretched > 40 && midline > 10, `${stretched} stretched triangles, ${midline} mid-mouth`);
  assert.equal(offLine, 0, 'the mouth opens within 2.5 mm of the sculpted parting');
  assert.ok(teeth / samples > 0.03 && teeth / samples < 0.35, `teeth fill ${(teeth / samples * 100).toFixed(1)}% of the opening`);
  // The upper row tapers away at the corners.
  for (let v = 0; v < P.count; v++) if (C.getX(v) > 0 && !jaw(v) && C.getW(v) > 0.5) {
    const x = Math.abs(P.getX(v));
    if (x > HERO_MOUTH.corner[1]) assert.ok(C.getW(v) < 0.52, `corner vertex at x ${x.toFixed(3)} still shows teeth`);
  }
  // The procedural hero is unchanged (its seam spans the step in one triangle): the asset adds no new mouth shading.
  assert.ok(hero.getAttribute('aRegC').count > 0);
});

// W6.2: a damaged file (one position made NaN) is refused before three.js's bounds helpers see it: null, a reason, no
// console output from three.js or the app, and so the procedural hero stays (the layer only swaps on a geometry).
test('a GLB with a NaN vertex is refused silently', async () => {
  const bad = Buffer.from(file);
  const binStart = 20 + bad.readUInt32LE(12) + 8;   // GLB header, JSON chunk, BIN chunk header: the first position
  bad.writeFloatLE(Number.NaN, binStart);
  const body = bad.buffer.slice(bad.byteOffset, bad.byteOffset + bad.byteLength) as ArrayBuffer;
  const logged: unknown[] = [];
  const saved = { error: console.error, warn: console.warn, log: console.log };
  console.error = console.warn = console.log = (...a: unknown[]) => { logged.push(a); };
  const reasons: string[] = [];
  let g: THREE.BufferGeometry | null;
  try { g = await loadHeroChimpAsset({ fetch: ok(body), onFail: r => { reasons.push(r); } }); } finally { Object.assign(console, saved); }
  assert.equal(g, null);
  assert.deepEqual(logged, [], 'nothing logged (three.js bounds helpers never ran on the NaN)');
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /position values are not finite/);
  // Every other channel is checked too.
  const clone = () => asset.clone();
  const cases: [string, (g: THREE.BufferGeometry) => void, RegExp][] = [
    ['normal', c => { const nf = new THREE.Float32BufferAttribute(c.getAttribute('normal').count * 3, 3); nf.setXYZ(5, Number.NaN, 0, 1); c.setAttribute('normal', nf); }, /normal values are not finite/],
    // (A bone the skeleton has, but an ABI 1 file may not name: its bones end at 30.)
    ['joint', c => { (c.getAttribute('aSkinIndex') as THREE.BufferAttribute).setW(5, HERO_ABI[1].boneCount); }, /joints name a bone outside the skeleton \(0\.\.30\)/],
    ['index', c => { c.setIndex(new THREE.BufferAttribute(Float32Array.from(c.getIndex()!.array, (v, i) => (i === 3 ? v + 0.5 : v)), 1)); }, /indices are not vertices/],
  ];
  for (const [what, damage, message] of cases) {
    const c = clone(); damage(c);
    const got = validateHeroGeometry(c, EXTRAS);
    assert.match(got.join(), message, what);
    c.dispose();
  }
  // Float weights and regions (a file with float accessors): NaN refused.
  const f = clone();
  f.setAttribute('aSkinWeight', new THREE.BufferAttribute(Float32Array.from({ length: f.getAttribute('aSkinWeight').count * 4 }, (_, i) => (i === 8 ? Number.NaN : i % 4 ? 0 : 1)), 4));
  f.setAttribute('aRegB', new THREE.BufferAttribute(Float32Array.from({ length: f.getAttribute('aRegB').count * 4 }, (_, i) => (i === 9 ? Number.POSITIVE_INFINITY : 0.5)), 4));
  const fp = validateHeroGeometry(f, EXTRAS).join();
  assert.match(fp, /weights are not finite/); assert.match(fp, /aRegB values are not finite/);
  f.dispose();
});

// W6.3: the hero surface may change (the asset arrives, or debug.hero.prefer flips) while an animal is part way into
// or out of the hero level. This drives one close, protected animal through both level changes with the asset arriving
// on every frame of them, using the layer's own rules (selectLod, holdHeroLod, advanceLod, heroLodBusy, bodyLodFade) in
// the order its frame uses them (creatures.ts syncHero and the LOD loop), and measures each surface's Bayer coverage.
function heroRace(from: 0 | 3, arrival: number, fixed: boolean, step = 4) {
  const dt = 1 / 60, ready = 15;
  const a = { lod: from, lodFrom: from, lodT: LOD_FADE, hadTips: false, drainTips: false, visible: true, px: from === 3 ? 500 : 300 };
  let cur = 'old', out: string | null = null, warm = false, heroFadeT = LOD_FADE;
  const frames: Record<string, number>[] = [];
  for (let f = 0; f < 60; f++) {
    if (f === step) a.px = from === 3 ? 300 : 500;        // the camera steps: the level change starts
    // syncHero: an upload frame, then the swap (deferred while busy, with the fix).
    if (f >= arrival && cur !== 'new') {
      if (!warm) warm = true;
      else if (!(fixed && heroLodBusy([a]))) { out = cur; cur = 'new'; heroFadeT = 0; warm = false; }
    }
    heroFadeT = Math.min(LOD_FADE, heroFadeT + dt);
    const heroK = out && heroFadeT < LOD_FADE ? Math.max(0.001, 1 - heroFadeT / LOD_FADE) : 0;
    const want = selectLod(a.px, a.lod, ready);
    const lod = fixed ? holdHeroLod(a.lod, want, heroK > 0) : want;
    const k = advanceLod(a, lod, dt, true);
    const surface = (l: number) => (l === 3 ? cur : `L${l}`);
    const draws: [string, number][] = [[surface(lod), k ? bodyLodFade(k, true, true) : 0]];
    if (k) draws.push([surface(a.lodFrom), bodyLodFade(k, false, true)]);
    else if (heroK && lod === 3 && out) { draws[0][1] = bodyLodFade(heroK, true, true); draws.push([out, bodyLodFade(heroK, false, true)]); }
    if (!heroK) out = null;
    const cover: Record<string, number> = { union: 0 };
    for (let rank = 0; rank < 16; rank++) {
      const th = (rank + 0.5) / 16;
      let any = false;
      for (const [s, fade] of draws) if (fade > 0 ? th < fade : th >= -fade) { cover[s] = (cover[s] ?? 0) + 1 / 16; any = true; }
      if (any) cover.union += 1 / 16;
    }
    frames.push(cover);
  }
  return { frames, cur };
}

test('the hero surface never swaps under an animal part way into or out of the hero level', () => {
  const worst = (from: 0 | 3, fixed: boolean) => {
    let jump = 0;
    for (let arrival = 0; arrival < 30; arrival++) {
      const { frames, cur } = heroRace(from, arrival, fixed);
      if (fixed) assert.equal(cur, 'new', `${from}: the asset is drawn in the end (arrival ${arrival})`);
      frames.forEach((c, f) => {
        assert.ok(c.union > 0.999, `${from}, arrival ${arrival}, frame ${f}: a complete surface`);
        if (f) for (const s of ['old', 'new']) jump = Math.max(jump, Math.abs((c[s] ?? 0) - (frames[f - 1][s] ?? 0)));
      });
    }
    return jump;
  };
  for (const from of [3, 0] as const) {
    assert.ok(worst(from, true) <= 0.25, `${from === 3 ? '3→0' : '0→3'}: no hero surface appears or vanishes at full weight`);
    // The same drive without the two rules shows the race W6.3 found (so this test can see it).
    assert.ok(worst(from, false) > 0.5, `${from === 3 ? '3→0' : '0→3'}: the unguarded swap snaps`);
  }
  // A settled animal still dissolves over the protected fade when the asset arrives (warm-up frame, then LOD_FADE).
  const settled = heroRace(3, 10, true, Infinity).frames;
  assert.ok(settled.some(c => (c.old ?? 0) > 0 && (c.new ?? 0) > 0), 'old and new hero overlap during the dissolve');
});

test('GR-4: the loader accepts an asset by its ABI: the committed file under ABI 1, an ABI 2 header only with this build\'s row layout and channels', () => {
  assert.equal(BONE_COUNT, 33);
  assert.deepEqual(Object.keys(HERO_ABI), ['1', '2']);
  assert.equal(HERO_ABI[1].boneCount, 31); assert.equal(HERO_ABI[1].format, 'chimpbench-hero-chimp');
  assert.equal(HERO_ABI[2].boneCount, BONE_COUNT); assert.equal(HERO_ABI[2].format, 'chimpbench-chimp-family');
  assert.equal(heroAbi({ version: 1 }), HERO_ABI[1]); assert.equal(heroAbi({ version: 2 }), HERO_ABI[2]);
  for (const v of [0, 3, '1', undefined, null, 1.5]) assert.equal(heroAbi({ version: v }), null, `version ${String(v)}`);
  assert.equal(heroAbi(undefined), null);
  // The committed file says ABI 1 and 31 bones, names no bone past 30, and is accepted on the 33-bone skeleton.
  const json = file.subarray(20, 20 + file.readUInt32LE(12)).toString('utf8');
  assert.ok(json.includes('"format":"chimpbench-hero-chimp","version":1,"boneCount":31'), 'the file names its ABI');
  let top = 0;
  for (const b of asset.getAttribute('aSkinIndex').array as Uint8Array) if (b > top) top = b;
  assert.ok(top <= 30, `highest joint ${top}`);
  assert.deepEqual(validateHeroGeometry(asset, EXTRAS, file.byteLength), []);
  assert.match(validateHeroGeometry(asset, EXTRAS, HERO_ABI[1].maxBytes + 1).join(), /bytes, over the 4194304 of ABI 1/);
  assert.match(validateHeroGeometry(asset, { ...EXTRAS, version: 3 }).join(), /version 3 is not a hero ABI \(1, 2\)/);
  assert.match(validateHeroGeometry(asset, undefined).join(), /version undefined is not a hero ABI/);
  // An ABI 2 header: the row layout and the channel list are part of the contract, in order.
  const v2 = { ...EXTRAS, format: HERO_ABI[2].format, version: 2, boneCount: HERO_ABI[2].boneCount, rowAbi: ROW_ABI, facs: [...FACS_NAMES] };
  const header = (extras: Record<string, unknown>) => validateHeroGeometry(asset, extras).join('; ');
  const ABI = /row ABI|expression channels|format|built for/;
  assert.doesNotMatch(header(v2), ABI, 'a matching header raises no ABI problem');
  assert.match(header({ ...v2, rowAbi: ROW_ABI - 1 }), /row ABI 1 is not 2/);
  assert.match(header({ ...v2, rowAbi: undefined }), /row ABI undefined is not 2/);
  const swapped = [...FACS_NAMES]; [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  for (const [what, facs] of [['reordered', swapped], ['short', FACS_NAMES.slice(0, 27)], ['long', [...FACS_NAMES, 'reserved']], ['missing', undefined], ['not a list', 'AU01_02_browRaise']] as const) {
    assert.match(header({ ...v2, facs }), /expression channels differ from rig\.ts FACS_NAMES/, what);
  }
  assert.match(header({ ...v2, boneCount: 31 }), /built for 31 bones, ABI 2 has 33/);
  assert.match(header({ ...v2, format: HERO_FORMAT }), /format chimpbench-hero-chimp is not chimpbench-chimp-family/);
  // Held to ABI 2's limits: this body has more vertices than an ABI 2 body may.
  assert.match(header(v2), /vertices, outside 20000\.\.28000/);
});

test('GR-4: a truncated asset resolves null like any other the loader cannot draw, and nothing is logged', async () => {
  const logged: unknown[] = [];
  const saved = { error: console.error, warn: console.warn, log: console.log };
  console.error = console.warn = console.log = (...a: unknown[]) => { logged.push(a); };
  const reasons: string[] = [];
  try {
    for (const length of [0, 11, 20, 1024, file.byteLength >> 1, file.byteLength - 4]) {
      const cut = file.subarray(0, length);
      const body = cut.buffer.slice(cut.byteOffset, cut.byteOffset + cut.byteLength) as ArrayBuffer;
      assert.equal(await loadHeroChimpAsset({ fetch: ok(body), onFail: r => { reasons.push(r); } }), null, `${length} of ${file.byteLength} bytes`);
    }
  } finally { Object.assign(console, saved); }
  assert.deepEqual(logged, [], 'nothing logged');
  assert.equal(reasons.length, 6);
});
