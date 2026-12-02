import { performance } from 'node:perf_hooks';
import { VectorizedChimpEnv } from '../src/rl/vec-env';

// Throughput benchmark for VectorizedChimpEnv vs legacy sequential ft-field.ts (~17 GPU-min/sim-day = 0.00098 sim-days/s).
// Usage: pnpm exec tsx scripts/v2-bench-vec.ts [--worlds 16] [--days 1] [--packets]

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const numWorlds = Math.max(1, Number(arg('worlds', '16')));
const horizonDays = Math.max(0.1, Number(arg('days', '0.5')));
const burnInDays = Math.max(0, Number(arg('burn-in', '0.1')));
const includePacket = process.argv.includes('--packets');

const seeds = Array.from({ length: numWorlds }, (_, i) => 101 + i * 7);

const tInit0 = performance.now();
const env = new VectorizedChimpEnv({
  seeds,
  burnInDays,
  horizonDays,
  maxBatchSize: 512,
  includeTensor: true,
  includePacket,
});
const initMs = performance.now() - tInit0;

let batches = 0;
let totalItems = 0;
let maxBatchSeen = 0;
const tRun0 = performance.now();

while (!env.allDone) {
  const batch = env.collectBatch();
  if (!batch.length) break;
  batches++;
  totalItems += batch.length;
  if (batch.length > maxBatchSeen) maxBatchSeen = batch.length;
  // Deterministic cheap policy pick (in-process stand-in for batched Micro-MLP / Endor scoring)
  env.applyActions(batch.map(item => ({ reqId: item.reqId, index: (item.chimpId + item.reqId) % item.numOptions })));
}

const runSec = (performance.now() - tRun0) / 1000;
const stats = env.getStats();
const totalSimDays = stats.reduce((s, w) => s + w.daysSimulated, 0);
const totalDecisions = stats.reduce((s, w) => s + w.decisions, 0);
const totalFallbacks = stats.reduce((s, w) => s + w.fallbacks, 0);
const simDaysPerSec = totalSimDays / Math.max(1e-6, runSec);
const legacySimDaysPerSec = 1 / (17 * 60); // ~17 GPU-min per sim day (ft-field.ts on local MPS)
const speedup = simDaysPerSec / legacySimDaysPerSec;

console.log(JSON.stringify({
  numWorlds,
  horizonDays,
  burnInDays,
  includePacket,
  initMs: Math.round(initMs),
  runSec: Math.round(runSec * 1000) / 1000,
  totalSimDays: Math.round(totalSimDays * 100) / 100,
  simDaysPerSec: Math.round(simDaysPerSec * 100) / 100,
  batches,
  totalItems,
  meanBatchSize: Math.round((totalItems / Math.max(1, batches)) * 10) / 10,
  maxBatchSeen,
  totalDecisions,
  totalFallbacks,
  fallbackRate: Math.round((totalFallbacks / Math.max(1, totalDecisions + totalFallbacks)) * 10000) / 10000,
  speedupVsLegacyFtField: Math.round(speedup),
}, null, 2));
