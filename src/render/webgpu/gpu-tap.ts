// The ledger's view of the device: every texture and buffer the device is asked for is counted from its descriptor
// before it exists, and taken off when it is destroyed. Three creates most of them deep inside a draw, long after the
// code that planned them reserved their row, and creates some nobody planned (uniform buffers, default textures,
// multisample attachments). Counting at the device is what makes ledger.used() a number the device cannot exceed
// unseen.
//
// The row a resource is counted in is, in this order: the row of the three object it is made for or of the array
// that object holds (ledger.own; three wraps an instanced mesh's arrays in buffers of its own), the row of the code
// that is making it (ledger.within), the row its label names (labels), UNCLAIMED_ROW.

import { UNCLAIMED_ROW, textureDescriptorBytes, type GpuLedger, type LedgerScope } from './ledger';

/** The backend calls that make a GPU resource for one three object, which they are given first (WebGPUBackend.js). */
const MAKERS = ['createTexture', 'createDefaultTexture', 'createAttribute', 'createIndexAttribute', 'createStorageAttribute', 'createIndirectStorageAttribute'] as const;
type Maker = (this: unknown, object: object, ...rest: unknown[]) => unknown;
type Destroyable = { destroy(): void };
const UNCLAIMED: LedgerScope = { name: UNCLAIMED_ROW, owner: 'core' };

export interface GpuTap {
  /** The actual r186 backend attribute, including wrappers created by instance(). */
  instanceAttribute(array: object): object | undefined;
  /** Puts the device and the backend back as they were. What exists stays counted. */
  dispose(): void;
}

/**
 * Reports everything `device` creates to `ledger`. `backend` is three's, when three draws with this device: its
 * creations are then known by the object they are for. `labels` gives a row to resources three names itself.
 */
export function tapDevice(device: GPUDevice, ledger: GpuLedger, backend: object | null = null, labels: Readonly<Record<string, LedgerScope>> = {}): GpuTap {
  let current: object | null = null;
  const instances = new WeakMap<object,object>();
  // A resource dropped without destroy() leaves the device when it is collected.
  const collected = typeof FinalizationRegistry === 'function' ? new FinalizationRegistry<number>(ticket => ledger.destroyed(ticket)) : null;
  function counted<R extends Destroyable>(bytes: number, label: string | undefined, make: () => R): R {
    const array = (current as { array?: object } | null)?.array;
    // The object the row was given to: what the ledger then knows to be on the device.
    const known = current && ledger.rowOf(current) ? current : array && ledger.rowOf(array) ? array : null;
    const row = (known && ledger.rowOf(known)) ?? ledger.scope() ?? (label ? labels[label] : undefined) ?? UNCLAIMED;
    const ticket = ledger.created(row.name, row.owner, bytes, known ?? current);
    let resource: R;
    try { resource = make(); } catch (error) { ledger.destroyed(ticket); throw error; }
    const destroy = resource.destroy;
    let gone = false;
    resource.destroy = function (this: R) {
      if (!gone) { gone = true; collected?.unregister(resource); ledger.destroyed(ticket); }
      destroy.call(this);
    };
    collected?.register(resource, ticket, resource);
    return resource;
  }
  const createTexture = device.createTexture, createBuffer = device.createBuffer;
  device.createTexture = descriptor => counted(textureDescriptorBytes(descriptor), descriptor.label, () => createTexture.call(device, descriptor));
  device.createBuffer = descriptor => counted(descriptor.size, descriptor.label, () => createBuffer.call(device, descriptor));

  const patched: [string, unknown][] = [];
  const host = backend as Record<string, unknown> | null;
  if (host) for (const name of MAKERS) {
    const original = host[name];
    if (typeof original !== 'function') continue;
    patched.push([name, Object.prototype.hasOwnProperty.call(host, name) ? original : undefined]);
    host[name] = function (this: unknown, object: object, ...rest: unknown[]) {
      const outer = current;
      // An interleaved attribute's buffer belongs to the data it is a view of.
      current = (object as { isInterleavedBufferAttribute?: boolean; data?: object }).isInterleavedBufferAttribute ? (object as { data: object }).data : object;
      const stream = current as { isInstancedBufferAttribute?: boolean; isInstancedInterleavedBuffer?: boolean; array?: object };
      if (stream.array && (stream.isInstancedBufferAttribute || stream.isInstancedInterleavedBuffer)) instances.set(stream.array,object);
      try { return (original as Maker).call(this, object, ...rest); } finally { current = outer; }
    };
  }
  return {
    instanceAttribute: array => instances.get(array),
    dispose() {
      // Deleting the own property uncovers the prototype's method again.
      delete (device as { createTexture?: unknown }).createTexture;
      delete (device as { createBuffer?: unknown }).createBuffer;
      for (const [name, own] of patched) { if (own === undefined) delete host![name]; else host![name] = own; }
    },
  };
}
