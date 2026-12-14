// Ground fixtures for the C2 kinematics gates (plan section 4.2): analytic surfaces that implement the E/1 contract
// GroundQueries (src/render/creatures/contact.ts, mirrored from src/render/env/env-contract.ts). Every query is pure
// and allocation-free. Outside |x|, |z| <= GRID_HALF a query returns false, as the real terrain does off its grid.
//
// Kinds used here: 0 terrain, 1 stone, 3 log (wood), 4 virtual wading (y is the drawn wading surface, solidY the bed).
//
// Also the allocation probe the three C2-A suites share: a child process with --expose-gc that counts collections
// and the growth of V8's new space over measured iterations.
import { spawnSync } from 'node:child_process';
import type { ContactSurface, GroundQueries, SurfaceKind } from '../../src/render/creatures/contact';

export const GRID_HALF = 60;
export interface GroundFixture extends GroundQueries { readonly name: string }

const inGrid = (x: number, z: number) => x >= -GRID_HALF && x <= GRID_HALF && z >= -GRID_HALF && z <= GRID_HALF;
function put(out: ContactSurface, y: number, nx: number, ny: number, nz: number, kind: SurfaceKind, objectId: number, waterY: number, solidY: number) {
  out.y = y; out.nx = nx; out.ny = ny; out.nz = nz; out.kind = kind; out.objectId = objectId; out.waterY = waterY; out.solidY = solidY;
}

/** Level ground at height y0. */
export function flatGround(y0 = 0): GroundFixture {
  return {
    name: 'flat',
    contactSurface(x, z, out) { if (!inGrid(x, z)) return false; put(out, y0, 0, 1, 0, 0, -1, -Infinity, y0); return true; },
    puddleDepth() { return 0; },
  };
}

/** A plane rising toward +Z at `deg` degrees (12 by default). */
export function slopeGround(deg = 12): GroundFixture {
  const k = Math.tan(deg * Math.PI / 180), n = 1 / Math.sqrt(1 + k * k);
  return {
    name: `slope${deg}`,
    contactSurface(x, z, out) { if (!inGrid(x, z)) return false; const y = k * z; put(out, y, 0, n, -k * n, 0, -1, -Infinity, y); return true; },
    puddleDepth() { return 0; },
  };
}

/** Level ground with a step of height h (6 cm by default) up at z >= z0. */
export function stepGround(h = 0.06, z0 = 0): GroundFixture {
  return {
    name: 'step',
    contactSurface(x, z, out) { if (!inGrid(x, z)) return false; const y = z >= z0 ? h : 0; put(out, y, 0, 1, 0, 0, -1, -Infinity, y); return true; },
    puddleDepth() { return 0; },
  };
}

/** Bumps of +-amp (4 cm) at the given wavelength (0.7 m) in both x and z: y = amp sin(kx) sin(kz). */
export function bumpGround(amp = 0.04, wavelength = 0.7): GroundFixture {
  const k = 2 * Math.PI / wavelength;
  return {
    name: 'bumps',
    contactSurface(x, z, out) {
      if (!inGrid(x, z)) return false;
      const sx = Math.sin(k * x), sz = Math.sin(k * z), y = amp * sx * sz;
      const gx = amp * k * Math.cos(k * x) * sz, gz = amp * k * sx * Math.cos(k * z), n = 1 / Math.sqrt(gx * gx + 1 + gz * gz);
      put(out, y, -gx * n, n, -gz * n, 0, -1, -Infinity, y);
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
      if (!inGrid(x, z)) return false;
      for (let i = 0; i < 7; i++) {
        const o = i * 4, dx = x - FORD_STONES[o], dz = z - FORD_STONES[o + 1], r = FORD_STONES[o + 2];
        if (dx * dx + dz * dz <= r * r) { put(out, FORD_STONES[o + 3], 0, 1, 0, 1, FORD_ID0 + i, FORD_WATER, FORD_STONES[o + 3]); return true; }
      }
      put(out, FORD_WADE, 0, 1, 0, 4, -1, FORD_WATER, FORD_BED);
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
      if (!inGrid(x, z)) return false;
      const dz = z - z0;
      if (Math.abs(dz) < r) { const h = Math.sqrt(r * r - dz * dz); put(out, r + h, 0, h / r, dz / r, 3, LOG_ID, -Infinity, r + h); return true; }
      put(out, 0, 0, 1, 0, 0, -1, -Infinity, 0);
      return true;
    },
    puddleDepth() { return 0; },
  };
}

export const FIXTURES: readonly (() => GroundFixture)[] = [flatGround, slopeGround, stepGround, bumpGround, fordGround, logGround];

// ---------------------------------------------------------------------------
// Allocation probe
// ---------------------------------------------------------------------------
export interface AllocResult { gc: number; growth: number; baseline: number; iterations: number }
/**
 * Runs `setup` then `body` (code for an ES module; `body` runs once per iteration with `i` the iteration index) in a
 * child process with --expose-gc: `warm` iterations, one forced collection, then a zero-iteration pass and an
 * `iterations` pass, each measured as the growth of V8's new space with no collection forced. `growth` is the
 * measured pass minus the zero pass (the measurement's own cost), `gc` the collections during the measured pass.
 */
export function allocProbe(setup: string, body: string, iterations = 10000, warm = 5000): AllocResult {
  const script = `
import v8 from 'node:v8';
import { PerformanceObserver } from 'node:perf_hooks';
${setup}
function run(n) { for (let i = 0; i < n; i++) { ${body} } }
const used = new Float64Array(1);
function newSpace() { const s = v8.getHeapSpaceStatistics(); for (let k = 0; k < s.length; k++) if (s[k].space_name === 'new_space') used[0] = s[k].space_used_size; }
let gcs = 0;
const obs = new PerformanceObserver(list => { gcs += list.getEntries().length; });
obs.observe({ entryTypes: ['gc'] });
run(${warm});
globalThis.gc();
await new Promise(r => setTimeout(r, 20));
newSpace(); const z0 = used[0]; run(0); newSpace(); const z1 = used[0];
const g0 = gcs;
newSpace(); const a = used[0]; run(${iterations}); newSpace(); const b = used[0];
await new Promise(r => setTimeout(r, 20));
obs.disconnect();
console.log(JSON.stringify({ gc: gcs - g0, growth: (b - a) - (z1 - z0), baseline: z1 - z0, iterations: ${iterations} }));
`;
  const r = spawnSync(process.execPath, ['--expose-gc', '--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', timeout: 120000, cwd: new URL('../..', import.meta.url).pathname });
  if (r.status !== 0) throw new Error(`allocProbe failed: ${r.stderr.slice(-2000)}`);
  return JSON.parse(r.stdout.trim().split('\n').pop()!) as AllocResult;
}
