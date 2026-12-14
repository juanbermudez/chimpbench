// Device negotiation for the opt-in WebGPU renderer (?backend=webgpu).
//
// The device asks for a fixed list of optional features and nothing else: block compression (whichever families the
// adapter has), timestamp queries for the frame timer, and renderable rg11b10ufloat for the measured history variant.
// Every limit the renderer depends on is a WebGPU default, so limits are checked and never requested. Anything short
// of the floors, or a software adapter, is a reason string and the router stays on WebGL2.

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

export const CORE_OPTIONAL = ['texture-compression-bc', 'texture-compression-etc2', 'texture-compression-astc', 'timestamp-query'] as const;
/** Renderable rg11b10ufloat: the history format of the measured raster resolve. Never needed for correctness. */
export const EXTRA_OPTIONAL = ['rg11b10ufloat-renderable'] as const;
/** Floors. All are WebGPU defaults, so they are checked, not requested. Any miss means WebGL2. */
export const REQUIRED_LIMITS = {
  maxColorAttachments: 4, maxColorAttachmentBytesPerSample: 32,
  maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16,
  maxStorageBuffersPerShaderStage: 8, maxStorageTexturesPerShaderStage: 4,
  maxComputeInvocationsPerWorkgroup: 256, maxTextureDimension2D: 8192,
  maxStorageBufferBindingSize: 134217728, maxBufferSize: 268435456,
} as const;
type LimitName = keyof typeof REQUIRED_LIMITS;
const LIMIT_NAMES = Object.keys(REQUIRED_LIMITS) as LimitName[];

export interface GpuCaps {
  /** Read back from device.features after the request: what was granted, not what was asked for. */
  readonly features: ReadonlySet<string>;
  readonly compression: { readonly bc: boolean; readonly etc2: boolean; readonly astc: boolean };
  readonly timestampQuery: boolean;
  readonly rg11b10Renderable: boolean;
  readonly limits: Readonly<Record<LimitName, number>>;
  readonly fallbackAdapter: boolean;
  /** Vendor and architecture, for local diagnostics only. */
  readonly description: string;
}
export type Negotiated = { ok: true; device: GPUDevice; caps: GpuCaps } | { ok: false; reason: string };

/** The optional features to request from an adapter that offers `available`, in a stable order. */
export function planFeatures(available: ReadonlySet<string>, extra: boolean): string[] {
  const out: string[] = [];
  for (const name of CORE_OPTIONAL) if (available.has(name)) out.push(name);
  if (extra) for (const name of EXTRA_OPTIONAL) if (available.has(name)) out.push(name);
  return out;
}

/** The first limit below its floor, as `name value < floor`, or null when all are met. */
export function checkLimits(limits: Readonly<Record<string, number>>): string | null {
  for (const name of LIMIT_NAMES) {
    const value = limits[name];
    if (!(value >= REQUIRED_LIMITS[name])) return `${name} ${String(value)} < ${REQUIRED_LIMITS[name]}`;
  }
  return null;
}

type AdapterLike = Pick<GPUAdapter, 'features' | 'limits' | 'requestDevice'> & {
  readonly info?: Partial<GPUAdapterInfo> & { isFallbackAdapter?: boolean };
  readonly isFallbackAdapter?: boolean;
};

function isFallback(adapter: AdapterLike) {
  return adapter.info?.isFallbackAdapter === true || adapter.isFallbackAdapter === true;
}
function describe(adapter: AdapterLike) {
  const i = adapter.info;
  return [i?.vendor, i?.architecture, i?.device, i?.description].filter(Boolean).join(' ') || 'unknown adapter';
}
function capsOf(adapter: AdapterLike, device: GPUDevice): GpuCaps {
  const features = new Set<string>(device.features as ReadonlySet<string>);
  const limits = {} as Record<LimitName, number>;
  for (const name of LIMIT_NAMES) limits[name] = (device.limits as unknown as Record<string, number>)[name];
  return {
    features,
    compression: { bc: features.has('texture-compression-bc'), etc2: features.has('texture-compression-etc2'), astc: features.has('texture-compression-astc') },
    timestampQuery: features.has('timestamp-query'),
    rg11b10Renderable: features.has('rg11b10ufloat-renderable'),
    limits, fallbackAdapter: isFallback(adapter), description: describe(adapter),
  };
}

/**
 * Asks `adapter` for a device with the planned optional features. A rejected request is retried once, on a fresh
 * adapter from `again` (an adapter is spent by its first request) and with no optional features, so one feature a
 * driver advertises and then refuses does not cost the whole backend. Resolves a reason, never rejects.
 */
export async function negotiateDevice(adapter: GPUAdapter, again: () => Promise<GPUAdapter | null> = freshAdapter): Promise<Negotiated> {
  let current: AdapterLike = adapter, device: GPUDevice;
  const refused = (a: AdapterLike) => isFallback(a) ? 'software WebGPU adapter' : checkLimits(a.limits as unknown as Record<string, number>);
  let reason = refused(current);
  if (reason) return { ok: false, reason: `WebGPU adapter below the floor: ${reason}` };
  try {
    device = await current.requestDevice({ requiredFeatures: planFeatures(current.features as ReadonlySet<string>, true) as GPUFeatureName[] });
  } catch (first) {
    let next: GPUAdapter | null;
    try { next = await again(); } catch (error) { return { ok: false, reason: `WebGPU device request failed: ${String(first)}; no second adapter: ${String(error)}` }; }
    if (!next) return { ok: false, reason: `WebGPU device request failed: ${String(first)}; no second adapter` };
    current = next;
    reason = refused(current);
    if (reason) return { ok: false, reason: `WebGPU adapter below the floor: ${reason}` };
    try { device = await current.requestDevice(); }
    catch (second) { return { ok: false, reason: `WebGPU device request failed twice: ${String(first)}; ${String(second)}` }; }
  }
  // The device can be granted less than the adapter advertised.
  reason = checkLimits(device.limits as unknown as Record<string, number>);
  if (reason) { device.destroy(); return { ok: false, reason: `WebGPU device below the floor: ${reason}` }; }
  return { ok: true, device, caps: capsOf(current, device) };
}

async function freshAdapter(): Promise<GPUAdapter | null> {
  const next = await probeWebGPUSupport();
  return next.supported ? next.adapter : null;
}
