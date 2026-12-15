import { KernelError, type Kernel } from '../kernel/types';
import { adapterIdentity } from '../providers/http';
import { ProviderError, type AdapterIdentity, type DecisionProvider } from '../providers/types';
import { DRIVE_CALL_MS } from './world';

// Browser kernel wrapper for the Local D1 (d1-Omni-2B + LadybugDB v11) provider.
// Enforces adapter identity parity, fail-closed watchdog timeouts, and transient
// 429/restart waits without ever falling back to rules.

export interface DriveKernelOptions {
  /** One call's limit, ms. */
  callMs?: number;
  /** How often the server is polled while momentarily busy or restarting, ms. */
  pollMs?: number;
  /** Why the pass waits for the D1 server now ('' once it no longer waits). */
  onWait?: (why: string) => void;
}

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((done, fail) => {
  if (signal?.aborted) { fail(new KernelError('the pass was cancelled')); return; }
  const stop = () => { clearTimeout(timer); fail(new KernelError('the pass was cancelled')); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); done(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

export function driveKernel(provider: DecisionProvider, identity: AdapterIdentity, options: DriveKernelOptions | number = {}): Kernel {
  const o = typeof options === 'number' ? { callMs: options } : options;
  const callMs = o.callMs ?? DRIVE_CALL_MS;
  const pollMs = o.pollMs ?? 1500;
  const same = (id: AdapterIdentity | undefined) => !!id
    && id.model === identity.model
    && id.adapter === identity.adapter
    && id.sha256 === identity.sha256
    && id.packetVersion === identity.packetVersion;

  const down = async (): Promise<string> => {
    try {
      const s = await provider.status();
      if (!s.ready) return s.error || `the D1 server is ${s.phase || 'offline'}`;
      if (!same(s.identity)) return s.identity ? `the server now serves ${s.identity.adapter}` : 'the D1 server did not report compatible identity metadata';
      return '';
    } catch (error) {
      return `the D1 server does not answer (${error instanceof Error ? error.message : String(error)})`;
    }
  };

  return {
    id: 'd1',
    label: `${identity.model} (${identity.adapter})`,
    async decide(request, env) {
      const ask = async (ms: number) => {
        const timeout = new AbortController(), timer = setTimeout(() => timeout.abort(), ms);
        const stop = () => timeout.abort();
        env.signal?.addEventListener('abort', stop, { once: true });
        try {
          const answer = await provider.decide(request.context, timeout.signal);
          if (!same(adapterIdentity(answer.identity))) {
            throw new KernelError('the answer came from another D1 adapter than the one this world is bound to');
          }
          return answer;
        } catch (error) {
          if (timeout.signal.aborted && !env.signal?.aborted) {
            throw new KernelError(`no answer within ${Math.round(callMs / 1000)} s`);
          }
          throw error;
        } finally {
          clearTimeout(timer);
          env.signal?.removeEventListener('abort', stop);
        }
      };

      let deadline = Date.now() + callMs, askedAgain = false, waitedMs = 0;
      for (;;) {
        try {
          const answer = await ask(Math.max(1, deadline - Date.now()));
          return waitedMs ? { ...answer, waitedMs } : answer;
        } catch (error) {
          if (env.signal?.aborted || (error instanceof ProviderError && error.status === 0)) throw error;
          if (error instanceof ProviderError && error.status === 429) {
            if (Date.now() >= deadline) throw new KernelError(`no answer within ${Math.round(callMs / 1000)} s (the D1 server stayed busy)`);
            await pause(Math.min(250, pollMs), env.signal);
            continue;
          }
          let why = await down();
          if (!why) throw error;
          if (askedAgain) throw new KernelError(`the D1 server stopped again on this call (${why})`);
          o.onWait?.(why);
          const w0 = Date.now();
          try {
            while (why) {
              await pause(pollMs, env.signal);
              why = await down();
              if (why) o.onWait?.(why);
            }
          } finally {
            o.onWait?.('');
            waitedMs += Date.now() - w0;
          }
          askedAgain = true;
          deadline = Date.now() + callMs;
        }
      }
    },
  };
}
