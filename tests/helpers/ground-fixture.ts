// Ground fixtures for the C2 kinematics gates (plan section 4.2): analytic surfaces that implement the E/1 contract
// GroundQueries (src/render/creatures/contact.ts, mirrored from src/render/env/env-contract.ts). Every query is pure
// and allocation-free. Outside |x|, |z| <= GRID_HALF a query returns false, as the real terrain does off its grid.
//
// Kinds used here: 0 terrain, 1 stone, 3 log (wood), 4 virtual wading (y is the drawn wading surface, solidY the bed).
//
// Also the allocation probe the three C2-A suites share: a child process with --expose-gc that counts collections
// and the growth of V8's new space over measured iterations.
import { spawnSync } from 'node:child_process';
import type { GroundQueries } from '../../src/render/creatures/contact';

export const GRID_HALF = 60;
export interface GroundFixture extends GroundQueries { readonly name: string }

// Field writes and the grid test are written out in each query rather than called: V8 boxes the doubles it passes to
// a function it has not inlined, and these queries run inside the allocation probes.

/** Level ground at height y0. */
export function flatGround(y0 = 0): GroundFixture {
  return {
    name: 'flat',
    contactSurface(x, z, out) { if (!(x >= -GRID_HALF && x <= GRID_HALF && z >= -GRID_HALF && z <= GRID_HALF)) return false; out.y = y0; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = y0; return true; },
    puddleDepth() { return 0; },
  };
}

/** A plane rising toward +Z at `deg` degrees (12 by default). */
export function slopeGround(deg = 12): GroundFixture {
  const k = Math.tan(deg * Math.PI / 180), n = 1 / Math.sqrt(1 + k * k);
  return {
    name: `slope${deg}`,
    contactSurface(x, z, out) { if (!(x >= -GRID_HALF && x <= GRID_HALF && z >= -GRID_HALF && z <= GRID_HALF)) return false; const y = k * z; out.y = y; out.nx = 0; out.ny = n; out.nz = -k * n; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = y; return true; },
    puddleDepth() { return 0; },
  };
}

/** Level ground with a step of height h (6 cm by default) up at z >= z0. */
export function stepGround(h = 0.06, z0 = 0): GroundFixture {
  return {
    name: 'step',
    contactSurface(x, z, out) { if (!(x >= -GRID_HALF && x <= GRID_HALF && z >= -GRID_HALF && z <= GRID_HALF)) return false; const y = z >= z0 ? h : 0; out.y = y; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = y; return true; },
    puddleDepth() { return 0; },
  };
}

/** Bumps of +-amp (4 cm) at the given wavelength (0.7 m) in both x and z: y = amp sin(kx) sin(kz). */
export function bumpGround(amp = 0.04, wavelength = 0.7): GroundFixture {
  const k = 2 * Math.PI / wavelength;
  return {
    name: 'bumps',
    contactSurface(x, z, out) {
      if (!(x >= -GRID_HALF && x <= GRID_HALF && z >= -GRID_HALF && z <= GRID_HALF)) return false;
      const sx = Math.sin(k * x), sz = Math.sin(k * z), y = amp * sx * sz;
      const gx = amp * k * Math.cos(k * x) * sz, gz = amp * k * sx * Math.cos(k * z), n = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
      out.y = y; out.nx = -gx * n; out.ny = n; out.nz = -gz * n; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = y;
      return true;
    },
    puddleDepth() { return 0; },
  };
}

/**
 * A ford: water at y = 0 over a bed at -0.25 m, crossed along +Z by seven flat-topped stones (kind 1) with distinct
 * object ids FORD_ID0..FORD_ID0 + 6. Between stones the surface is virtual wading (kind 4): y 0.12 m below the water
 * line, solidY the bed.
 */
export const FORD_ID0 = 101, FORD_BED = -0.25, FORD_WATER = 0, FORD_WADE = -0.12;
/** Stones: x, z, radius, top y. */
export const FORD_STONES = Float64Array.of(
  0.05, 0.0, 0.17, 0.10,
  -0.10, 0.45, 0.16, 0.12,
  0.08, 0.90, 0.18, 0.09,
  -0.06, 1.35, 0.17, 0.11,
  0.10, 1.80, 0.16, 0.10,
  -0.08, 2.25, 0.18, 0.13,
  0.04, 2.70, 0.17, 0.10,
);
export function fordGround(): GroundFixture {
  return {
    name: 'ford',
    contactSurface(x, z, out) {
      if (!(x >= -GRID_HALF && x <= GRID_HALF && z >= -GRID_HALF && z <= GRID_HALF)) return false;
      for (let i = 0; i < 7; i++) {
        const o = i * 4, dx = x - FORD_STONES[o], dz = z - FORD_STONES[o + 1], r = FORD_STONES[o + 2];
        if (dx * dx + dz * dz <= r * r) { out.y = FORD_STONES[o + 3]; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 1; out.objectId = FORD_ID0 + i; out.waterY = FORD_WATER; out.solidY = FORD_STONES[o + 3]; return true; }
      }
      out.y = FORD_WADE; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 4; out.objectId = -1; out.waterY = FORD_WATER; out.solidY = FORD_BED;
      return true;
    },
    puddleDepth(x, z) {
      for (let i = 0; i < 7; i++) { const o = i * 4, dx = x - FORD_STONES[o], dz = z - FORD_STONES[o + 1], r = FORD_STONES[o + 2]; if (dx * dx + dz * dz <= r * r) return 0; }
      return FORD_WATER - FORD_BED;
    },
  };
}

/** A log of diameter d (0.35 m) lying along X on level ground, centred at z = z0: kind 3, object LOG_ID. */
export const LOG_ID = 900;
export function logGround(d = 0.35, z0 = 0): GroundFixture {
  const r = d / 2;
  return {
    name: 'log',
    contactSurface(x, z, out) {
      if (!(x >= -GRID_HALF && x <= GRID_HALF && z >= -GRID_HALF && z <= GRID_HALF)) return false;
      const dz = z - z0;
      if (Math.abs(dz) < r) { const h = Math.sqrt(r * r - dz * dz); out.y = r + h; out.nx = 0; out.ny = h / r; out.nz = dz / r; out.kind = 3; out.objectId = LOG_ID; out.waterY = -Infinity; out.solidY = r + h; return true; }
      out.y = 0; out.nx = 0; out.ny = 1; out.nz = 0; out.kind = 0; out.objectId = -1; out.waterY = -Infinity; out.solidY = 0;
      return true;
    },
    puddleDepth() { return 0; },
  };
}

export const FIXTURES: readonly (() => GroundFixture)[] = [flatGround, slopeGround, stepGround, bumpGround, fordGround, logGround];

// ---------------------------------------------------------------------------
// Allocation probe
// ---------------------------------------------------------------------------
export interface AllocResult { gc: number; growth: number; baseline: number; iterations: number; rounds: number[] }
/**
 * Runs `setup` then `body` (code for an ES module; `body` runs once per iteration with `i` the iteration index) in a
 * child process with --expose-gc: `warm` iterations, one forced collection, a short second warm-up, then `rounds`
 * consecutive windows of `iterations`, each measured as the growth of V8's new space with no collection forced, less
 * the growth of an empty window (the measurement's own cost). The result is the best window: zero collections first,
 * then the least growth; `rounds` lists every window's growth (-1 for a window a collection ran in).
 *
 * Why so much ceremony: V8 optimizes a function only after many calls and until then boxes the numbers it computes
 * (tests/helpers/alloc-probe.ts warms the rig with 3,000 frames of 49 animals for the same reason; some contact paths
 * here were measured settling only after 80,000 iterations), and it compiles in
 * the background, so a function can still be swapped for its optimized code inside a window. One window is a sample
 * of that; steady allocation shows in every window, a one-off tier-up in one. `flags` go to node before the script.
 */
export function allocProbe(setup: string, body: string, iterations = 10000, warm = 200000, rounds = 5, flags: string[] = []): AllocResult {
  const script = `
import v8 from 'node:v8';
import { PerformanceObserver } from 'node:perf_hooks';
${setup}
// The body is its own function, so it is optimized as a whole function rather than on-stack-replaced into one call
// of the loop (a later call would re-enter the loop unoptimized and box its arithmetic).
function step(i) { ${body} }
function run(n) { for (let i = 0; i < n; i++) step(i); }
const used = new Float64Array(1);
function newSpace() { const s = v8.getHeapSpaceStatistics(); for (let k = 0; k < s.length; k++) if (s[k].space_name === 'new_space') used[0] = s[k].space_used_size; }
const tick = () => new Promise(r => setTimeout(r, 20));
let gcs = 0;
const obs = new PerformanceObserver(list => { gcs += list.getEntries().length; });
obs.observe({ entryTypes: ['gc'] });
run(${warm});
globalThis.gc();
await tick();
run(${warm} / 10);
await tick();
newSpace(); const z0 = used[0]; run(0); newSpace(); const z1 = used[0];
const baseline = z1 - z0, windows = [];
for (let k = 0; k < ${rounds}; k++) {
  const g0 = gcs;
  newSpace(); const a = used[0]; run(${iterations}); newSpace(); const b = used[0];
  await tick();
  windows.push({ gc: gcs - g0, growth: (b - a) - baseline });
}
obs.disconnect();
windows.sort((p, q) => p.gc - q.gc || p.growth - q.growth);
console.log(JSON.stringify({ gc: windows[0].gc, growth: windows[0].growth, baseline, iterations: ${iterations}, rounds: windows.map(w => w.gc ? -1 : w.growth) }));
`;
  const r = spawnSync(process.execPath, ['--expose-gc', ...flags, '--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 180000, cwd: new URL('../..', import.meta.url).pathname });
  if (r.status !== 0) throw new Error(`allocProbe failed: ${r.stderr.slice(-2000)}`);
  return JSON.parse(r.stdout.trim().split('\n').pop()!) as AllocResult;
}
