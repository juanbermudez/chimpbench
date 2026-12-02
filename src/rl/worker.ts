import { createInterface } from 'node:readline';
import { VectorizedChimpEnv, type ActionSubmission, type VecEnvConfig } from './vec-env';
import { OBS_DIM, OPT_DIM } from './tensor';

// Stdio JSONL worker bridging VectorizedChimpEnv (Node/TS) to Python trainers (training/v2/env_bridge.py).
// Commands on stdin (one JSON object per line):
//   {"cmd":"init","config":{...VecEnvConfig}}
//   {"cmd":"reset","seeds":[...]}
//   {"cmd":"step","actions":[{"reqId":1,"index":0},...]}
//   {"cmd":"stats"}
//   {"cmd":"close"}

interface InitCmd { cmd: 'init'; config: VecEnvConfig }
interface ResetCmd { cmd: 'reset'; seeds?: number[] }
interface StepCmd { cmd: 'step'; actions: ActionSubmission[] }
interface StatsCmd { cmd: 'stats' }
interface CloseCmd { cmd: 'close' }
type WorkerCmd = InitCmd | ResetCmd | StepCmd | StatsCmd | CloseCmd;

let env: VectorizedChimpEnv | null = null;

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const msg = JSON.parse(line) as WorkerCmd;
      if (msg.cmd === 'init') {
        env = new VectorizedChimpEnv(msg.config);
        const batch = env.collectBatch();
        send({ ok: true, obsDim: OBS_DIM, optDim: OPT_DIM, numWorlds: env.numWorlds, done: env.allDone, batch });
      } else if (msg.cmd === 'reset') {
        if (!env) throw new Error('Environment not initialized');
        env.reset(msg.seeds);
        const batch = env.collectBatch();
        send({ ok: true, done: env.allDone, batch });
      } else if (msg.cmd === 'step') {
        if (!env) throw new Error('Environment not initialized');
        env.applyActions(msg.actions);
        const batch = env.collectBatch();
        const done = env.allDone;
        const terminalRewards = done ? env.collectTerminalRewards() : undefined;
        const stats = done ? env.getStats() : undefined;
        send({ ok: true, done, batch, ...(terminalRewards ? { terminalRewards } : {}), ...(stats ? { stats } : {}) });
      } else if (msg.cmd === 'stats') {
        if (!env) throw new Error('Environment not initialized');
        send({ ok: true, done: env.allDone, stats: env.getStats() });
      } else if (msg.cmd === 'close') {
        send({ ok: true, closed: true });
        process.exit(0);
      } else {
        throw new Error(`Unknown command: ${String((msg as { cmd?: unknown }).cmd)}`);
      }
    } catch (err) {
      send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

void main();
