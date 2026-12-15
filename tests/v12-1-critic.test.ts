import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { RESERVED_SEEDS } from '../scripts/e-run';
import { protocolHash } from '../scripts/lib/protocol-hash';
import { DRIVE_REFUSED_SEEDS } from '../src/drive/world';
import { DEFAULT_THREAT_SEEDS } from '../src/rl/closed-loop-threats';
import { VectorizedChimpEnv } from '../src/rl/vec-env';

const dev6 = [48, 7, 13, 29, 31, 37];
const calibration = [48, 7, 21, 5, 11];
const sealed = [211, 223, 227, 229, 233, 239, 241, 251, 257, 263];
const retired = [101, 107, 113];
const ftContexts = [1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 1012,
  2001, 2002, 3001, 3002, 3003, 3004];

test('Phase 0 seed-list sources introduce zero undeclared overlaps', () => {
  assert.deepEqual(DEFAULT_THREAT_SEEDS, [41, 43, 53, 59, 61, 67, 71, 73, 79, 83]);
  const authorities = new Map<string, readonly number[]>([
    ['scripts/c9-scenario.ts', [...RESERVED_SEEDS]],
    ['scripts/e-bench.ts', calibration],
    ['scripts/field-metrics.ts', calibration],
    ['scripts/field-scenario.ts', calibration],
    ['scripts/compare-movement.ts', calibration],
    ['scripts/compare-ranging.ts', calibration],
    ['scripts/param-reads.ts', calibration],
    ['scripts/r4-contexts.ts', calibration],
    ['scripts/r7-card.ts', calibration],
    ['scripts/ft-contexts.ts', ftContexts],
    ['scripts/lib/r16-collect.ts', [...calibration, ...DRIVE_REFUSED_SEEDS]],
    ['scripts/v2-dataset.ts', dev6],
    ['src/drive/world.ts', DRIVE_REFUSED_SEEDS],
    ['src/rl/closed-loop-threats.ts', DEFAULT_THREAT_SEEDS],
    ['training/v2/d1_rl.py', [...dev6, ...sealed, ...retired, ...DEFAULT_THREAT_SEEDS, ...calibration]],
    ['training/v2/train_mlp.py', dev6],
  ]);
  const patterns = [
    /\b(?:[\w]*seeds[\w]*|seed)["']?\s*(?::\s*(?:(?:readonly )?number\[\]|ReadonlySet<number>)\s*)?[:=]\s*\[([\d,\s]+)\]/gi,
    /\bflag\(\s*['"][\w-]*seeds['"]\s*,\s*['"]([\d,]+)['"]/gi,
  ];
  const files = execFileSync('git', ['ls-files', '-z', 'scripts', 'src', 'server', 'training'], { encoding: 'utf8' })
    .split('\0').filter(file => /\.(ts|py)$/.test(file) && !/\/test_[^/]+\.py$/.test(file));
  const scanned = new Set<string>();
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        const seeds = match[1].split(',').filter(seed => seed.trim()).map(Number);
        const registered = authorities.get(file);
        assert.ok(registered, `Unregistered seed list in ${file}: ${seeds}`);
        assert.ok(seeds.every(seed => registered.includes(seed)), `Undeclared seed list in ${file}: ${seeds}`);
        scanned.add(file);
      }
    }
  }
  assert.deepEqual(scanned, new Set(authorities.keys()));
  assert.deepEqual(dev6.filter(seed => calibration.includes(seed)), [48, 7]);
});

test('Phase 0 uses the frozen protocol and exports the raw waiting-rest ticks even when share rounds to zero', () => {
  assert.equal(protocolHash(), '215ed6ab282a57de');
  const env = new VectorizedChimpEnv({ seeds: [9001, 9002], burnInDays: 0, horizonDays: 0.01 });
  const world = env['worlds'][1];
  world.waitingRestTicks = 1;
  world.totalControlledTicks = 100_000;
  const stats = env.getStats();
  assert.deepEqual(stats.map(stat => stat.waitingRestShare), [0, 0]);
  assert.deepEqual(stats.map(stat => stat.waitingRestTicks), [0, 1]);
  assert.ok([...RESERVED_SEEDS, ...DRIVE_REFUSED_SEEDS].every(seed => !stats.some(stat => stat.seed === seed)));
});
