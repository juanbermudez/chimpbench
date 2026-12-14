import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
export const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function canonical(value: unknown, space?: number): string {
  function order(item: unknown): unknown {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item;
    if (typeof item === 'number') {
      invariant(Number.isFinite(item), 'Nonfinite JSON number');
      return item;
    }
    if (Array.isArray(item)) return item.map(order);
    invariant(typeof item === 'object' && item !== null, 'Unsupported JSON value');
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => compare(a, b))
      .map(([key, child]) => [key, order(child)]));
  }
  return JSON.stringify(order(value), null, space);
}

export const jsonBytes = (value: unknown, space?: number) => Buffer.from(canonical(value, space) + '\n');
export const readJson = <T>(filename: string): T => JSON.parse(readFileSync(filename, 'utf8')) as T;

export const toolEnv = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LC_ALL: 'C', TZ: 'UTC' };

export function runTool(command: string, args: string[], input?: Uint8Array, cwd?: string): Buffer {
  const result = spawnSync(command, args, {
    input, cwd, timeout: 60_000, maxBuffer: 96 * 1024 * 1024,
    env: toolEnv,
  });
  if (result.error) throw result.error;
  invariant(result.status === 0, `${command} exited ${result.status}: ${result.stderr.toString().trim()}`);
  return result.stdout;
}

export function option(args: string[], name: string, fallback?: string): string {
  const position = args.indexOf(name);
  if (position < 0 && fallback !== undefined) return fallback;
  const value = args[position + 1];
  invariant(position >= 0 && value && !value.startsWith('--'), `Missing ${name} value`);
  return value;
}

export function directRun(url: string, main: () => Promise<void> | void): void {
  if (!process.argv[1] || pathToFileURL(resolve(process.argv[1])).href !== url) return;
  Promise.resolve().then(main).catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 2;
  });
}
