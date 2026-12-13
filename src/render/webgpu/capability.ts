export function wantsWebGPU(search: string): boolean {
  return new URLSearchParams(search).get('backend') === 'webgpu';
}

type Probe = Pick<GPU, 'requestAdapter'>;
export type Support = { supported: true; adapter: GPUAdapter } | { supported: false; reason: string };

export async function probeWebGPUSupport(gpu: Probe | null | undefined = globalThis.navigator?.gpu): Promise<Support> {
  if (!gpu) return { supported: false, reason: 'navigator.gpu unavailable (requires a secure context)' };
  try {
    const adapter = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    return adapter ? { supported: true, adapter } : { supported: false, reason: 'No WebGPU adapter' };
  } catch (error) {
    return { supported: false, reason: `WebGPU adapter request failed: ${String(error)}` };
  }
}
