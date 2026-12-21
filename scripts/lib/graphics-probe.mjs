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
        hero?.playing !== false || hero.drawn !== 'asset' || hero.lod !== 3 || !hero.settled || hero.tick !== 840 || hero.tick !== r.state?.hero?.tick) fail('paused hero shot missing or changed');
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
