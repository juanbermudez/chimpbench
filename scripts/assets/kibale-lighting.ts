import { DataUtils, FloatType } from 'three';
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
import { invariant } from './canonical.ts';
import { cachedMember, membersOf, type SourceInput } from './kibale-intake.ts';
import { clamp, dot, type Vec3 } from './pack-glb.ts';

const outputWidth = 128;
const outputHeight = 64;
export const lightingBytes = 16 + 2 * (28 * 4 + outputWidth * outputHeight * 8);
const luma = (r: number, g: number, b: number) => r * 0.2126 + g * 0.7152 + b * 0.0722;

export function direction(x: number, y: number, width: number, height: number): Vec3 {
  const phi = 2 * Math.PI * ((x + 0.5) / width - 0.5);
  const theta = Math.PI * (y + 0.5) / height;
  return [Math.sin(theta) * Math.sin(phi), Math.cos(theta), -Math.sin(theta) * Math.cos(phi)];
}

const basis = (x: number, y: number, z: number) => [
  0.282095, 0.488603 * y, 0.488603 * z, 0.488603 * x, 1.092548 * x * y, 1.092548 * y * z,
  0.315392 * (3 * z * z - 1), 1.092548 * x * z, 0.546274 * (x * x - y * y),
];

export function radianceSH(values: Float32Array, width: number, height: number): Float64Array {
  const sh = new Float64Array(27);
  const delta = 2 * Math.PI * Math.PI / (width * height);
  for (let y = 0; y < height; y++) {
    const weight = Math.sin(Math.PI * (y + 0.5) / height) * delta;
    for (let x = 0; x < width; x++) {
      const b = basis(...direction(x, y, width, height));
      const offset = (y * width + x) * 4;
      for (let i = 0; i < b.length; i++) {
        const coefficient = b[i] * weight;
        for (let c = 0; c < 3; c++) sh[i * 3 + c] += values[offset + c] * coefficient;
      }
    }
  }
  return sh;
}

function quantile(samples: Float32Array, fraction: number): number {
  const sorted = samples.slice().sort();
  return sorted[Math.floor((sorted.length - 1) * fraction)];
}

function clearSun(data: Float32Array, width: number, height: number) {
  let invalid = 0;
  let peak = 0;
  let peakValue = -Infinity;
  const luminance = new Float32Array(width * height);
  for (let i = 0; i < luminance.length; i++) {
    const offset = i * 4;
    if (!Number.isFinite(data[offset] + data[offset + 1] + data[offset + 2])) {
      data.fill(0, offset, offset + 3);
      invalid++;
    }
    for (let c = 0; c < 3; c++) data[offset + c] = Math.max(0, data[offset + c]);
    const value = luma(data[offset], data[offset + 1], data[offset + 2]);
    luminance[i] = value;
    if (i < luminance.length / 2 && value > peakValue) {
      peak = i;
      peakValue = value;
    }
  }
  invariant(invalid <= luminance.length * 0.0001, 'Too many nonfinite EXR samples');
  const threshold = 16 * quantile(luminance.subarray(0, luminance.length / 2), 0.5);
  const sun = direction(peak % width, Math.floor(peak / width), width, height);
  const three = Math.cos(3 * Math.PI / 180);
  const five = Math.cos(5 * Math.PI / 180);
  const annulus: number[][] = [[], [], []];
  const near = new Set<number>();
  for (let y = 0; y < height / 2; y++) {
    if (Math.abs(y - Math.floor(peak / width)) > Math.ceil(height * 5 / 180)) continue;
    for (let x = 0; x < width; x++) {
      const cosine = dot(direction(x, y, width, height), sun);
      const i = y * width + x;
      if (cosine >= three && luminance[i] > threshold) near.add(i);
      if (cosine >= five && cosine < three) for (let c = 0; c < 3; c++) annulus[c].push(data[i * 4 + c]);
    }
  }
  invariant(annulus[0].length > 0, 'EXR solar annulus is empty');
  const fill = annulus.map(values => quantile(Float32Array.from(values), 0.5));
  const queue = near.delete(peak) ? [peak] : [];
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const i = queue[cursor], x = i % width, row = i - x;
    data.set(fill, i * 4);
    luminance[i] = luma(fill[0], fill[1], fill[2]);
    for (const next of [row + (x + width - 1) % width, row + (x + 1) % width, i - width, i + width]) {
      if (near.delete(next)) queue.push(next);
    }
  }
  const cap = quantile(luminance, 0.999);
  invariant(cap > 0, 'Collapsed HDR range');
  let total = 0, weights = 0;
  for (let y = 0; y < height / 2; y++) {
    const weight = Math.sin(Math.PI * (y + 0.5) / height);
    weights += weight * width;
    for (let x = 0; x < width; x++) total += Math.min(cap, luminance[y * width + x]) * weight;
  }
  const originalScale = total / weights;
  invariant(originalScale > 0 && Number.isFinite(originalScale), 'Invalid HDR normalization');
  for (let i = 0; i < luminance.length; i++) {
    const scale = Math.min(1, cap / Math.max(luminance[i], Number.MIN_VALUE)) / originalScale;
    for (let c = 0; c < 3; c++) data[i * 4 + c] *= scale;
  }
  return { invalid, sun, removed: queue.length, threshold, originalScale, cap, peakValue, annulusMedian: fill };
}

export async function bakeLighting(sources: SourceInput, cache: string) {
  const bytes = Buffer.alloc(lightingBytes);
  bytes.write('KIB1');
  bytes.writeUInt32LE(1, 4);
  bytes.writeUInt32LE(outputWidth, 8);
  bytes.writeUInt32LE(outputHeight, 12);
  let cursor = 16;
  const fields = [];
  for (const id of ['rainforest_trail', 'kloofendal_48d_partly_cloudy_puresky']) {
    const source = sources.downloads.find(row => row.id === id && row.role === 'hdri');
    invariant(source, `Missing EXR receipt for ${id}`);
    const file = membersOf(source)[0];
    const asset = await cachedMember(cache, file);
    const buffer = Uint8Array.from(asset).buffer;
    const decoded = new EXRLoader().setDataType(FloatType).parse(buffer);
    const { width, height } = decoded;
    invariant(width === 2048 && height === 1024 && decoded.data instanceof Float32Array &&
      decoded.data.length === width * height * 4, 'Expected 2K linear RGBA EXR');
    const data = new Float32Array(decoded.data.length);
    for (let y = 0; y < height; y++) {
      data.set(decoded.data.subarray((height - 1 - y) * width * 4, (height - y) * width * 4), y * width * 4);
    }
    const stats = clearSun(data, width, height);
    for (const value of radianceSH(data, width, height)) {
      bytes.writeFloatLE(value, cursor);
      cursor += 4;
    }
    bytes.writeFloatLE(stats.originalScale, cursor);
    cursor += 4;
    const stepX = width / outputWidth, stepY = height / outputHeight;
    for (let y = 0; y < outputHeight; y++) for (let x = 0; x < outputWidth; x++) {
      const sum = [0, 0, 0];
      let weightSum = 0;
      for (let j = y * stepY; j < (y + 1) * stepY; j++) {
        const weight = Math.sin(Math.PI * (j + 0.5) / height);
        weightSum += stepX * weight;
        for (let i = x * stepX; i < (x + 1) * stepX; i++) {
          const offset = (j * width + i) * 4;
          for (let c = 0; c < 3; c++) sum[c] += data[offset + c] * weight;
        }
      }
      for (const value of [...sum.map(v => clamp(v / weightSum, 0, 65504)), 1]) {
        bytes.writeUInt16LE(DataUtils.toHalfFloat(value), cursor);
        cursor += 2;
      }
    }
    fields.push({ id, sha256: file.sha256, ...stats });
  }
  invariant(cursor === lightingBytes, 'Incorrect lighting binary length');
  return { bytes, metadata: {
    version: 1, width: outputWidth, height: outputHeight, orientation: 'rd',
    basis: 'Three radiance SH', diffuseGain: 1, specularGain: 1, maxMix: 0.30, normalizedUpperMean: 1, fields,
  } };
}
