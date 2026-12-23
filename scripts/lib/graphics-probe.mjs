import { readFileSync, readdirSync } from 'node:fs';

// The Wave C1 gate belongs to the paused hero shot only. Sizes are pixels at 1440 x 900 CSS, DPR 2.
export const GP5 = { hero: 102_000, shot: 204_000 };
const GATES = {
  high: { hz: 60, width: 1920, height: 1200, p95: 11.0, p50: 9.5, batch: 11.0, post: 1.45 },
  smooth: { hz: 120, width: 1440, height: 900, p95: 6.5, batch: 6.5, post: 1.12 },
};

export function gateRequestError({ scenarios, tier, hz, width, height, dpr, runs, query }) {
  if (scenarios.length !== 1 || scenarios[0] !== 'hero-orbit') return 'only --scenarios hero-orbit has a gate';
  if (!Number.isSafeInteger(runs) || runs < 1) return 'expected a positive integer --runs';
  const params = new URLSearchParams(query);
  if (params.get('backend') !== 'webgpu' || params.get('env') === 'stub') return 'expected --query backend=webgpu with the real environment';
  if (!Object.hasOwn(GATES, tier)) return 'expected high or smooth';
  if (hz !== GATES[tier].hz) return `expected ${GATES[tier].hz} Hz for ${tier}`;
  if (width !== 1440 || height !== 900 || dpr !== 2) return 'expected 1440 x 900 CSS at DPR 2';
}

// Keep unrounded values through the comparison. A partial record can inform diagnostics but never pass.
function stats(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const rank = p => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
  return { n: sorted.length, p50: rank(0.5), p95: rank(0.95), max: sorted.at(-1) ?? null };
}

const positive = x => Number.isFinite(x) && x > 0;
const nonnegative = x => Number.isFinite(x) && x >= 0;

export function frameStats(g, postedSerials) {
  const errors = [];
  const serial = g.serial ?? [], n = serial.length;
  const paced = g.by?.paced;
  if (g.status !== 'timestamp-query') errors.push('no timestamp-query');
  if (!n || g.opened !== n || g.timed !== n || g.dropped !== 0 || g.unresolved?.length !== 0 ||
      paced?.opened !== n || paced.timed !== n || paced.dropped !== 0) errors.push('incomplete paced timestamps');
  // A timer can resolve out of order. Compare the set against the ordered canvas posts.
  if (!Number.isSafeInteger(g.from) || g.from < 1 || g.to !== g.from + n - 1 ||
      postedSerials?.length !== n || postedSerials.some((s, i) => s !== g.from + i) ||
      new Set(serial).size !== n || serial.some(s => !Number.isSafeInteger(s) || s < g.from || s > g.to)) {
    errors.push('timestamp range and canvas posts disagree');
  }
  const { ms = [], busy = [], cpu = [], tier = [], kind = [], scopes = {} } = g;
  if ([ms, busy, cpu, tier, kind].some(a => a.length !== n) || kind.some(k => k !== 'paced')) errors.push('invalid frame columns');
  // The meter shares taau. Smooth skips bloom. Unstamped scopes are NaN in the renderer's log.
  const post = [], gap = [];
  const columns = Object.values(scopes);
  if (columns.some(a => a.length !== n)) errors.push('invalid scope columns');
  for (let i = 0; i < n; i++) {
    const required = ['scene', 'taau', 'present'];
    if (tier[i] === 'high') required.push('bloom');
    const value = key => scopes[key]?.[i];
    const chain = ['taau', 'exposure', 'bloom', 'present'].map(value).filter(Number.isFinite).reduce((a, b) => a + b, 0);
    if (!positive(ms[i]) || !positive(busy[i]) || !nonnegative(cpu[i]) || busy[i] > ms[i] + 1e-9 ||
        columns.some(a => !Number.isNaN(a[i]) && !nonnegative(a[i])) ||
        required.some(key => !nonnegative(value(key))) || !positive(chain) || chain > busy[i] + 1e-9) {
      if (!errors.length) errors.push(`invalid timestamp at serial ${serial[i]}`);
      continue;
    }
    post.push(chain);
    gap.push(ms[i] - busy[i]);
  }
  return {
    status: g.status, tiers: [...new Set(tier)], opened: g.opened, timed: n, missing: Math.max(0, g.opened - n),
    dropped: g.dropped, unresolved: g.unresolved, serials: n ? [g.from, g.to] : null, errors,
    frame: stats(ms), busy: stats(busy), gap: stats(gap), cpu: stats(cpu), post: stats(post),
    scopes: Object.fromEntries(Object.entries(scopes).map(([k, a]) => [k, stats(a)]).filter(([, v]) => v.n)),
    raw: { serial, ms, busy, cpu },
  };
}

/** The selected animal is on its close-up surface: the sculpted hero, or the hero that wears a coat of hair. */
export const heroDressed = h => h?.drawn === 'asset' || h?.coatTriangles > 0 && h.heroId === h.selectedId;

export function heroGate(list, { tier, runs, device }) {
  const limit = GATES[tier], errors = [];
  if (!list?.length || list.length !== runs) errors.push(`expected ${runs} hero-orbit runs, got ${list?.length ?? 0}`);
  if (!Object.hasOwn(GATES, tier)) errors.push(`no budget for ${tier}`);
  if (errors.length) return { pass: false, errors, rows: [] };

  for (const [i, r] of list.entries()) {
    const fail = msg => errors.push(`run ${i + 1}: ${msg}`);
    const { graphics: a, gpuFrames: g, batch, hero } = r;
    if (a?.backend !== 'webgpu' || a.realEnv !== true || a.timestampQuery !== true || a.fallbackAdapter !== false ||
        !a.device || a.device === 'unknown adapter' || a.device !== (device || list[0].graphics?.device)) fail('expected the same real WebGPU device and environment with timestamps');
    if (a?.dpr !== 2 || a.canvasW !== 2880 || a.canvasH !== 1800 || a.inW !== limit.width || a.inH !== limit.height ||
        a.bloom !== (tier === 'high')) fail('wrong output or internal size or bloom setting');
    if (a?.seed !== 48 || a.profile !== 'compressed' || a.view !== 'close' || !Number.isFinite(a.hour) || Math.abs(a.hour - 10) > 1e-9 ||
        hero?.playing !== false || !heroDressed(hero) || hero.lod !== 3 || !hero.settled || hero.tick !== 840 || hero.tick !== r.state?.hero?.tick) fail('paused hero shot missing or changed');
    // Use the probe's existing 5% frame-slot tolerance for the observed median cadence.
    if (!positive(r.postIntervalMs) || Math.abs(r.postIntervalMs * limit.hz / 1000 - 1) > 0.05) fail(`expected ${limit.hz} Hz canvas cadence`);
    if (g?.tiers?.length !== 1 || g.tiers[0] !== tier) fail(`expected ${tier} timestamps`);
    if (!g || g.errors.length) fail(g?.errors.join(', ') ?? 'no GPU log');
    if (batch?.receipts?.length !== 3 || !batch.receipts.every(b =>
      b.status === 'timestamp-query' && b.valid === true && b.frames === 120 && positive(b.meanMs))) fail('expected three valid 120-frame GPU batches');
    if (!Number.isSafeInteger(r.gp5?.focalTriangles) || !Number.isSafeInteger(r.gp5?.shotTriangles) ||
        r.gp5.shotTriangles < r.gp5.focalTriangles) fail('invalid triangle counts');
  }

  const row = (name, pick, max) => {
    const values = list.map(pick);
    const value = values.every(positive) ? Math.max(...values) : null;
    return { name, value, limit: max, pass: value !== null && value <= max };
  };
  const rows = [
    row('frame p95, worst run', r => r.gpuFrames?.frame.p95, limit.p95),
    ...(limit.p50 ? [row('frame p50, worst run', r => r.gpuFrames?.frame.p50, limit.p50)] : []),
    row('batch mean, worst of every run', r => r.batch?.receipts && Math.max(...r.batch.receipts.map(b => b.meanMs)), limit.batch),
    row('post chain p50, worst run (GP-6)', r => r.gpuFrames?.post.p50, limit.post),
    row('focal animal triangles (GP-5)', r => r.gp5?.focalTriangles, GP5.hero),
    row('whole-shot creature triangles (GP-5)', r => r.gp5?.shotTriangles, GP5.shot),
  ];
  const total = key => list.reduce((sum, r) => sum + (r.gpuFrames?.[key] ?? 0), 0);
  return { tier, runs, fps: list.map(r => r.fps), timed: total('timed'), missing: total('missing'), rows, errors,
    pass: !errors.length && rows.every(x => x.pass) };
}

const shots = new URL('../../tests/fixtures/shots/', import.meta.url);
const vector = a => Array.isArray(a) && a.length === 3 && a.every(Number.isFinite);

export function loadFixtures(selection) {
  const available = readdirSync(shots).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)).sort();
  const ids = selection === 'all' ? available : String(selection).split(',');
  if (!ids.length || new Set(ids).size !== ids.length) throw new Error('expected distinct fixture IDs');
  return ids.map(id => {
    if (!available.includes(id)) throw new Error(`unknown graphics fixture "${id}"`);
    const f = JSON.parse(readFileSync(new URL(id + '.json', shots), 'utf8'));
    if (f.id !== id || f.version !== 1 || !vector(f.eye) || !vector(f.look) ||
        !Number.isSafeInteger(f.frames) || f.frames < 1 || !Number.isSafeInteger(f.warmFrames) || f.warmFrames < 0 ||
        !Number.isFinite(f.clockStart) || !positive(f.dt?.[0]) || !positive(f.dt?.[1]) ||
        !nonnegative(f.frameHeight) || (f.frameHeight > 0) !== (f.view === 'rts')) throw new Error(`invalid graphics fixture "${id}"`);
    return f;
  });
}

// V1 names motions but supplies no keyframes. These camera paths are probe conventions.
// An anchor keeps the supplied framing and forwards the original motion to the app for actor/weather work.
export function cameraPath(f) {
  switch (f.motion) {
    case 'hold': return 'hold';
    case 'orbit': return 'one revolution';
    case 'pair-groom': return 'pair orbitYaw';
    case 'walk30': return '30 m forward';
    case 'pan': return 'half frame right';
    case 'swap': return 'one frame east';
    case 'fly': return 'quarter frame east';
    default: return 'anchor';
  }
}

// Sample 0 is clockStart. Preroll runs the same clock over the opening camera, with no output indices.
export function fixtureFrame(f, index) {
  if (!Number.isSafeInteger(index) || index < -f.warmFrames || index >= f.frames) throw new RangeError(`${f.id} frame ${index}`);
  const [numerator, denominator] = f.dt;
  const elapsed = f.clockStart + index * numerator / denominator;
  const u = Math.max(index, 0) / f.frames;
  const eye = [...f.eye], look = [...f.look];
  const dx = look[0] - eye[0], dz = look[2] - eye[2], distance = Math.hypot(dx, dz);
  const translate = (x, z) => {
    eye[0] += x * u; eye[2] += z * u;
    look[0] += x * u; look[2] += z * u;
  };
  if (u > 0) switch (f.motion) {
    case 'orbit':
    case 'pair-groom': {
      const angle = u * (f.pair?.orbitYaw ?? 2 * Math.PI);
      eye[0] = look[0] - dx * Math.cos(angle) + dz * Math.sin(angle);
      eye[2] = look[2] - dx * Math.sin(angle) - dz * Math.cos(angle);
      break;
    }
    case 'walk30': translate(30 * dx / distance, 30 * dz / distance); break;
    case 'pan': {
      if (f.frameHeight) translate(f.frameHeight / 2, 0);
      else {
        const scale = Math.hypot(distance, look[1] - eye[1]) * Math.tan(f.verticalFov * Math.PI / 360) / distance;
        translate(-dz * scale, dx * scale);
      }
      break;
    }
    case 'swap': translate(f.frameHeight, 0); break;
    case 'fly': translate(f.frameHeight / 4, 0); break;
  }
  return { index, dt: numerator / denominator, elapsed, eye, look, frameHeight: f.frameHeight };
}

export function captureIndices(f, spec = '0') {
  const indices = spec === 'all' ? Array.from({ length: f.frames }, (_, i) => i) : String(spec).split(',').map(v => /^\d+$/.test(v) ? Number(v) : NaN);
  if (indices.some(i => !Number.isSafeInteger(i) || i >= f.frames) || new Set(indices).size !== indices.length) {
    throw new RangeError(`invalid capture indices for ${f.id}`);
  }
  return new Set(indices);
}

// The app holds the last posted image until the next call. Renderer serials never stand in for output indices.
export async function playFixture(f, { draw, begin, capture, indices }) {
  const samples = [], captures = [];
  let lastSerial = 0;
  const near = (a, b) => Number.isFinite(a) && Math.abs(a - b) < 1e-5;
  for (let index = -f.warmFrames; index < f.frames; index++) {
    const input = fixtureFrame(f, index);
    if (index === 0) await begin?.();
    const actual = await draw({ fixture: f, ...input });
    if (!Number.isSafeInteger(actual?.serial) || actual.serial <= lastSerial || !Number.isFinite(actual.elapsed) ||
        !near(actual.elapsed, input.elapsed) || !vector(actual.eye) || !vector(actual.look)) {
      throw new Error(`${f.id} frame ${index} missing post, invalid clock or camera`);
    }
    // RTS uses the rig's own tilt and boom. Hero and pair orbits are relative to their subject.
    const anchored = f.motion === 'orbit' || f.motion === 'pair-groom';
    const matches = f.view === 'rts'
      ? near(actual.frameHeight, input.frameHeight) && [0, 2].every(k => near(actual.look[k], input.look[k]))
      : actual.frameHeight === 0 && input.eye.every((x, k) => anchored ? near(actual.eye[k] - actual.look[k], x - input.look[k])
        : near(actual.eye[k], x) && near(actual.look[k], input.look[k]));
    if (!matches) throw new Error(`${f.id} frame ${index} camera mismatch: ${JSON.stringify(actual)}`);
    lastSerial = actual.serial;
    if (index < 0) continue;
    samples.push({ ...actual, index });
    if (indices?.has(index)) {
      const path = await capture(index, actual.serial);
      captures.push({ index, serial: actual.serial, path });
    }
  }
  return { samples, captures };
}

// Passed into the page as a standalone function. The host calls it after rig.update and before culling.
// The hero and the pair use a subject-relative coordinate system. All other anchors are world positions.
export function pinFixtureCamera(rig, input, anchor) {
  const { fixture: f, eye, look, frameHeight } = input;
  if (f.view === 'rts') {
    rig.setView('rts', null);
    rig.panTo(look[0], look[2]);
    if (rig.setFrameHeightNow) {
      if (!rig.setFrameHeightNow(frameHeight)) throw new Error(`${f.id} refused frame height ${frameHeight}`);
    } else {
      const { top, bottom } = rig.camera;
      rig.setZoomNow((top - bottom) / frameHeight);
    }
    if (Math.abs(rig.frameHeight() - frameHeight) > 1e-5) throw new Error(`${f.id} clamped to ${rig.frameHeight()} m`);
  } else {
    const relative = f.motion === 'orbit' || f.motion === 'pair-groom';
    if (relative && !anchor) throw new Error(`${f.id} requires a subject position`);
    const offset = p => relative ? p.map((x, i) => x + anchor[i]) : p;
    const position = offset(eye), target = offset(look);
    rig.setView('close', null);
    rig.place(...position, ...target);
    // OrbitControls clamps horizontal and upward views even in place(). Restore the fixture after it.
    const c = rig.camera;
    c.position.fromArray(position);
    c.lookAt(...target);
    c.fov = f.verticalFov;
    [c.near, c.far] = f.nearFar;
  }
  const camera = rig.camera;
  camera.clearViewOffset();
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return { eye: camera.position.toArray(), look: rig.target.toArray(), frameHeight: f.view === 'rts' ? rig.frameHeight() : 0 };
}
