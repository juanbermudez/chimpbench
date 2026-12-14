import { KernelError, type Kernel } from '../kernel/types';
import { adapterIdentity } from '../providers/http';
import { ProviderError, type AdapterIdentity, type DecisionProvider } from '../providers/types';
import { DRIVE_CALL_MS } from './world';

// Browser kernel for the local R15 route (server/r15.ts). An answer from any
// adapter other than the bound adapter, a call past the watchdog timeout, or a
// repeated worker stop fails closed (throws KernelError so the lockstep loop
// pauses the clock rather than falling back to rules).
//
// While a worker is momentarily busy (HTTP 429) or stopped once, the kernel
// waits for the bound adapter to become ready again (`onWait` reports why so
// the UI pauses the clock) and retries the same call.

export interface DriveKernelOptions {
  /** One call's limit, ms (R16's watchdog). */
  callMs?: number;
  /** How often the server is asked again while it is busy or its worker is down, ms. */
  pollMs?: number;
  /** Why the pass waits for the worker now ('' once it no longer waits). */
  onWait?: (why: string) => void;
}

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>((done, fail) => {
  if (signal?.aborted) { fail(new KernelError('the pass was cancelled')); return; }
  const stop = () => { clearTimeout(timer); fail(new KernelError('the pass was cancelled')); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); done(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});

export function driveKernel(provider: DecisionProvider, identity: AdapterIdentity, options: DriveKernelOptions | number = {}): Kernel {
  const o = typeof options === 'number' ? { callMs: options } : options, callMs = o.callMs ?? DRIVE_CALL_MS, pollMs = o.pollMs ?? 1500;
  const same = (id: AdapterIdentity | undefined) => !!id && id.adapter === identity.adapter && id.sha256 === identity.sha256 && id.packetVersion === identity.packetVersion;
  /** Why the worker cannot serve the bound adapter now, or '' when it can. */
  const down = async (): Promise<string> => {
    try {
      const s = await provider.status();
      if (!s.ready) return s.error || `the worker is ${s.phase || 'stopped'}`;
      if (!same(s.identity)) return s.identity ? `the server now serves ${s.identity.adapter}` : 'the server did not say which adapter it serves';
      return '';
    } catch (error) { return `the server does not answer (${error instanceof Error ? error.message : String(error)})`; }
  };
  return { id: 'gliner', label: `GLiNER2.5-Decide (${identity.adapter})`, async decide(request, env) {
    /** One ask of the server, within `ms`. */
    const ask = async (ms: number) => {
      const timeout = new AbortController(), timer = setTimeout(() => timeout.abort(), ms);
      const stop = () => timeout.abort();
      env.signal?.addEventListener('abort', stop, { once: true });
      try {
        const answer = await provider.decide(request.context, timeout.signal);
        if (!same(adapterIdentity(answer.identity))) throw new KernelError('the answer came from another adapter than the one this world is bound to');
        return answer;
      } catch (error) {
        if (timeout.signal.aborted && !env.signal?.aborted) throw new KernelError(`no answer within ${Math.round(callMs / 1000)} s`);
        throw error;
      } finally { clearTimeout(timer); env.signal?.removeEventListener('abort', stop); }
    };
    let deadline = Date.now() + callMs, askedAgain = false, waitedMs = 0;
    for (;;) {
      // waitedMs: the time spent waiting for a stopped worker, which the readout's time per call leaves out
      try { const answer = await ask(Math.max(1, deadline - Date.now())); return waitedMs ? { ...answer, waitedMs } : answer; }
      catch (error) {
        // this kernel's own verdicts (a late call, another adapter's answer) carry no HTTP status: final
        // (KernelError is the providers' ProviderError, which the HTTP provider throws with the route's status)
        if (env.signal?.aborted || (error instanceof ProviderError && error.status === 0)) throw error;
        // busy: a call still scoring (no queue on the route); asked again within this call's own limit
        if (error instanceof ProviderError && error.status === 429) {
          if (Date.now() >= deadline) throw new KernelError(`no answer within ${Math.round(callMs / 1000)} s (the worker stayed busy)`);
          await pause(Math.min(250, pollMs), env.signal); continue;
        }
        let why = await down();
        if (!why) throw error;   // a working server refused this call: the rules decide it, counted
        if (askedAgain) throw new KernelError(`the worker stopped again on this call (${why})`);
        // the worker stopped: wait for it, then ask the same call once more
        o.onWait?.(why);
        const w0 = Date.now();
        try { while (why) { await pause(pollMs, env.signal); why = await down(); if (why) o.onWait?.(why); } }
        finally { o.onWait?.(''); waitedMs += Date.now() - w0; }
        askedAgain = true; deadline = Date.now() + callMs;
      }
    }
  } };
}
