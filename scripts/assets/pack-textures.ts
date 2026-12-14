import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';
import { invariant, runTool, toolEnv } from './canonical.ts';
import { clamp } from './pack-glb.ts';
import type { Tools } from './verify.ts';

export type Channels = 'AH' | 'NR' | 'AC' | 'NT' | 'ND';
export type TextureRecipe = [stem: string, layers: number, width: number, levels: number,
  channels: Channels, profile: string, maxBytes: number];
export type FallbackPolicy = 'none' | 'same-size' | 'half-size';
export type WebpEncoding = 'lossy-rgb' | 'lossy-rgb-lossless-alpha' | 'lossless';
export interface TextureFormat {
  stem: string;
  layers: number;
  width: number;
  height: number;
  mipCount: number;
  channels: Channels;
  pixelFormat: 'rgb' | 'rgba';
  colorSpace: 'srgb' | 'linear';
  profile: string;
  fallbackPolicy: FallbackPolicy;
  webpEncoding: WebpEncoding;
}

export interface Image { width: number; height: number; pixels: Uint8Array }
export type Pyramid = Image[];

export const srgb = (value: number) => value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
export const linear = (value: number) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
export const byte = (value: number) => Math.round(255 * clamp(value));
const linear8 = Float32Array.from({ length: 256 }, (_, i) => linear(i / 255));
const rgba = 4;
const pngMagic = Buffer.from('89504e470d0a1a0a', 'hex');
const ktxMagic = Buffer.from('ab4b5458203230bb0d0a1a0a', 'hex');
const call = promisify(execFile);

export const isColor = (channels: Channels) => channels === 'AH' || channels === 'AC';

export function image(width: number, height = width): Image {
  return { width, height, pixels: new Uint8Array(width * height * rgba) };
}

export function png({ width, height, pixels }: Image, pixelFormat: TextureFormat['pixelFormat'] = 'rgba'): Buffer {
  function chunk(type: string, data: Buffer): Buffer {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4);
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  const components = pixelFormat === 'rgba' ? 4 : 3;
  header.set([8, components === 4 ? 6 : 2], 8);
  const lineBytes = width * components;
  const scanlines = Buffer.alloc((lineBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const input = y * width * rgba;
    const output = y * (lineBytes + 1);
    scanlines[output] = 1; // Deterministic Sub filter preserves byte lanes exactly.
    for (let x = 0; x < width; x++) for (let c = 0; c < components; c++) {
      const index = input + x * rgba + c;
      scanlines[output + 1 + x * components + c] = pixels[index] - (x === 0 ? 0 : pixels[index - rgba]);
    }
  }
  return Buffer.concat([pngMagic, chunk('IHDR', header), chunk('IDAT', deflateSync(scanlines, { level: 1 })),
    chunk('IEND', Buffer.alloc(0))]);
}

export function readScan(bytes: Buffer, filename: string, ffmpeg: string) {
  invariant(bytes.subarray(0, 8).equals(pngMagic) && bytes.toString('ascii', 12, 16) === 'IHDR', 'Expected PNG scan');
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  invariant(width >= 1 && width <= 2048 && height >= 1 && height <= 2048, 'Unexpected scan dimensions');
  const raw = runTool(ffmpeg, ['-nostdin', '-v', 'error', '-threads', '1', '-filter_threads', '1',
    '-f', 'png_pipe', '-i', filename, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba64le', '-threads', '1', 'pipe:1']);
  invariant(raw.length === width * height * rgba * 2, 'Truncated scan decode');
  return { width, height, pixels: new Uint16Array(raw.buffer, raw.byteOffset, raw.length / 2) };
}

export function decodeWebp(bytes: Buffer, width: number, height: number, ffmpeg: string): Buffer {
  const directory = mkdtempSync(join(tmpdir(), 'chimpbench-webp-'));
  try {
    const filename = join(directory, 'image.webp');
    writeFileSync(filename, bytes);
    const decoded = runTool(ffmpeg, ['-nostdin', '-v', 'error', '-threads', '1', '-filter_threads', '1',
      '-i', filename, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-threads', '1', 'pipe:1']);
    invariant(decoded.length === width * height * rgba, 'WebP dimension mismatch');
    return decoded;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

export function webpDimensions(bytes: Buffer): [number, number] {
  invariant(bytes.length >= 25 && bytes.toString('ascii',0,4) === 'RIFF' &&
    bytes.toString('ascii',8,12) === 'WEBP' && bytes.readUInt32LE(4) + 8 === bytes.length, 'Invalid WebP container');
  const format = bytes.toString('ascii',12,16);
  if (format === 'VP8X') {
    invariant(bytes.length >= 30 && (bytes[20] & 2) === 0, 'Invalid or animated extended WebP');
    return [1+bytes.readUIntLE(24,3),1+bytes.readUIntLE(27,3)];
  }
  if (format === 'VP8L') {
    invariant(bytes[20] === 0x2f, 'Invalid lossless WebP');
    const dimensions = bytes.readUInt32LE(21);
    return [1+(dimensions & 0x3fff),1+((dimensions >>> 14) & 0x3fff)];
  }
  invariant(format === 'VP8 ' && bytes.length >= 30 && bytes.readUIntLE(23,3) === 0x2a019d, 'Invalid lossy WebP');
  return [bytes.readUInt16LE(26) & 0x3fff,bytes.readUInt16LE(28) & 0x3fff];
}

export function coverageAtCutoff(output: Image, previous: Image, columns: number, rows: number, minimum = 64,
  countAtDestination = false): void {
  if (output.width < columns * 8 || output.height < rows * 8) return;
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    const slots = (frame: Image) => {
      const w = frame.width / columns;
      const h = frame.height / rows;
      const result = new Uint32Array(256);
      for (let y = row * h; y < (row + 1) * h; y++) for (let x = column * w; x < (column + 1) * w; x++) {
        result[frame.pixels[(y * frame.width + x) * 4 + 3]]++;
      }
      return result;
    };
    const coveredBefore = slots(previous).subarray(128).reduce((a, b) => a + b, 0);
    const target = coveredBefore * output.width * output.height / (previous.width * previous.height);
    if ((countAtDestination ? Math.round(target) : coveredBefore) < minimum) continue;
    const distribution = slots(output);
    let lower = 0, upper = 4;
    let gain = 1, error = Infinity;
    let fittedCoverage = 0;
    for (let i = 0; i < 16; i++) {
      const candidate = (lower + upper) / 2;
      const first = Math.min(256, Math.ceil(127.5 / candidate));
      const covered = distribution.subarray(first).reduce((sum, count) => sum + count, 0);
      const distance = Math.abs(covered - target);
      if (distance < error || (distance === error && Math.abs(candidate - 1) < Math.abs(gain - 1))) {
        gain = candidate;
        error = distance;
        fittedCoverage = covered;
      }
      if (covered < target) lower = candidate;
      else upper = candidate;
    }
    if (countAtDestination && fittedCoverage < minimum) continue;
    for (let y = row * output.height / rows; y < (row + 1) * output.height / rows; y++) {
      for (let x = column * output.width / columns; x < (column + 1) * output.width / columns; x++) {
        const offset = (y * output.width + x) * 4 + 3;
        output.pixels[offset] = Math.min(255, Math.round(output.pixels[offset] * gain));
      }
    }
  }
}

export function downsample(input: Image, channels: Channels, coverageGrid?: [number, number]): Image {
  const width = Math.max(1, input.width >> 1);
  const height = Math.max(1, input.height >> 1);
  const output = image(width, height);
  const from = input.pixels;
  const to = output.pixels;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const source = (2 * y * input.width + 2 * x) * rgba;
    const offset = (y * width + x) * rgba;
    let r = 0, g = 0, b = 0, a = 0, normalZ = 0, weight = 0, rough = 0;
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const i = source + (input.height > 1 ? dy * input.width * rgba : 0) + (input.width > 1 ? dx * rgba : 0);
      const alpha = from[i + 3] / 255;
      if (isColor(channels)) {
        const w = channels === 'AC' ? alpha : 1;
        weight += w;
        r += linear8[from[i]] * w;
        g += linear8[from[i + 1]] * w;
        b += linear8[from[i + 2]] * w;
      } else if (channels === 'NR' || channels === 'NT') {
        const nx = from[i] / 127.5 - 1;
        const ny = from[i + 1] / 127.5 - 1;
        r += nx; g += ny;
        normalZ += Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
        b += from[i + 2] / 255;
        rough += (channels === 'NT' ? alpha : from[i + 2] / 255) ** 2;
      } else {
        r += from[i] / 255;
        g += from[i + 1] / 255;
        b += from[i + 2] / 255;
      }
      a += alpha;
    }
    if (isColor(channels)) {
      if (weight === 0) {
        to.set(from.subarray(source, source + 3), offset);
      } else {
        to[offset] = byte(srgb(r / weight));
        to[offset + 1] = byte(srgb(g / weight));
        to[offset + 2] = byte(srgb(b / weight));
      }
    } else if (channels === 'NR' || channels === 'NT') {
      const length = Math.hypot(r, g, normalZ);
      const adjusted = Math.sqrt(clamp(rough / 4 + 0.65 * (1 - length / 4)));
      to[offset] = byte(0.5 + 0.5 * r / (length || 1));
      to[offset + 1] = byte(0.5 + 0.5 * g / (length || 1));
      if (channels === 'NT') a = adjusted * 4;
      else b = adjusted * 4;
      to[offset + 2] = byte(b / 4);
    } else {
      to[offset] = byte(r / 4); to[offset + 1] = byte(g / 4); to[offset + 2] = byte(b / 4);
    }
    to[offset + 3] = byte(a / 4);
  }
  if (channels === 'AC' && coverageGrid) coverageAtCutoff(output, input, ...coverageGrid);
  return output;
}

export function mipChain(base: Image, channels: Channels, levels: number, grid?: [number, number]): Pyramid {
  const levelsOut = [base];
  while (levelsOut.length < levels) levelsOut.push(downsample(levelsOut[levelsOut.length - 1], channels, grid));
  return levelsOut;
}

export function inspectKtx(bytes: Buffer) {
  invariant(bytes.subarray(0, 12).equals(ktxMagic), 'Invalid KTX2 magic');
  const u32 = (offset: number) => bytes.readUInt32LE(offset);
  const width = u32(20), height = u32(24), layers = u32(32) || 1, levels = u32(40), compression = u32(44);
  const dfd = u32(48), kvd = u32(56), kvdEnd = kvd + u32(60);
  invariant(dfd + 16 <= bytes.length && kvdEnd <= bytes.length && levels >= 1 &&
    levels <= Math.floor(Math.log2(Math.max(width, height))) + 1, 'Malformed KTX2 metadata');
  const keys = new Map<string, string>();
  for (let offset = kvd; offset < kvdEnd;) {
    const size = u32(offset);
    invariant(size > 0 && offset + 4 + size <= kvdEnd, 'Malformed KTX2 key');
    const entry = bytes.toString('utf8', offset + 4, offset + 4 + size);
    const nullByte = entry.indexOf('\0');
    invariant(nullByte > 0, 'Invalid KTX2 key termination');
    keys.set(entry.slice(0, nullByte), entry.slice(nullByte + 1).replace(/\0$/, ''));
    offset += 4 + ((size + 3) & ~3);
  }
  const levelIndex = Array.from({ length: levels }, (_, i) => {
    const offset = 80 + i * 24;
    const entries = [0, 8, 16].map(delta => Number(bytes.readBigUInt64LE(offset + delta)));
    invariant(entries[0] + entries[1] <= bytes.length && entries[1] > 0, 'Invalid KTX2 level range');
    return entries;
  });
  return { width, height, layers, levels, compression, model: bytes[dfd + 12],
    primaries: bytes[dfd + 13], transfer: bytes[dfd + 14], flags: bytes[dfd + 15],
    orientation: keys.get('KTXorientation'), keys, levelIndex };
}

export type GpuFormat = 'bc' | 'etc2' | 'astc-etc2' | 'astc-only' | 'webp';

export function textureGpuBytes(format: TextureFormat, codec: 'etc1s' | 'uastc' | 'rgba8'): Record<GpuFormat, number> {
  const { width, height, mipCount, layers, pixelFormat, fallbackPolicy } = format;
  const stream = (level: number, block: number, bytes: number) => {
    let sum = 0;
    for (let i = level; i < mipCount; i++) {
      sum += Math.ceil(Math.max(1, width >> i) / block) * Math.ceil(Math.max(1, height >> i) / block) * bytes * layers;
    }
    return sum;
  };
  const webp = fallbackPolicy === 'none' ? 0 : stream(fallbackPolicy === 'same-size' ? 0 : 1, 1, 4);
  if (codec === 'rgba8') {
    invariant(pixelFormat === 'rgba', 'Raw RGBA8 requires four channels');
    const raw = stream(0, 1, 4);
    return { bc: raw, etc2: raw, 'astc-etc2': raw, 'astc-only': raw, webp };
  }
  return {
    bc: stream(0, 4, 16),
    etc2: stream(0, 4, pixelFormat === 'rgb' ? 8 : 16),
    'astc-etc2': stream(0, 4, codec === 'etc1s' && pixelFormat === 'rgb' ? 8 : 16),
    'astc-only': codec === 'etc1s' ? stream(0, 1, 4) : stream(0, 4, 16),
    webp,
  };
}

export function kibaleTexture(row: TextureRecipe, fallbackPolicy: FallbackPolicy): TextureFormat {
  const [stem, layers, width, mipCount, channels, profile] = row;
  return { stem, layers, width, height: width, mipCount, channels, profile, pixelFormat: 'rgba',
    colorSpace: isColor(channels) ? 'srgb' : 'linear', fallbackPolicy,
    webpEncoding: channels === 'AH' ? 'lossy-rgb-lossless-alpha' : 'lossless' };
}

export function packTexture(row: TextureRecipe, pyramid: Pyramid[], codec: string[], tools: Tools, scratch: string,
  fallback = true) {
  return packTextureFormat(kibaleTexture(row, fallback ? 'half-size' : 'none'), pyramid, codec, tools, scratch);
}

export async function packTextureFormat(format: TextureFormat, pyramid: Pyramid[], codec: string[], tools: Tools,
  scratch: string, validate?: (file: string) => Promise<void>): Promise<{ ktx: Buffer; webp: Buffer[] }> {
  const { stem, layers, width, height, mipCount: levels, pixelFormat, colorSpace, fallbackPolicy, webpEncoding } = format;
  invariant(/^[a-z0-9][a-z0-9_-]*$/.test(stem), `Invalid texture stem: ${stem}`);
  invariant(fallbackPolicy !== 'half-size' || levels > 1, `Half-size fallback needs mip 1: ${stem}`);
  const directory = join(scratch, stem);
  await mkdir(directory);
  const color = colorSpace === 'srgb';
  const vkFormat = `${pixelFormat === 'rgba' ? 'R8G8B8A8' : 'R8G8B8'}_${color ? 'SRGB' : 'UNORM'}`;
  const argumentsForKtx = ['create', '--testrun', '--format', vkFormat,
    '--assign-tf', color ? 'srgb' : 'linear', '--assign-primaries', color ? 'bt709' : 'none',
    '--assign-texcoord-origin', 'top-left', '--levels', String(levels), '--threads', '1', ...codec];
  if (layers > 1) argumentsForKtx.push('--layers', String(layers));
  invariant(pyramid.length === layers, `Wrong texture layer count: ${stem}`);
  const slots: string[][] = [];
  try {
    for (let level = 0; level < levels; level++) {
      const levelFiles: string[] = [];
      for (let layer = 0; layer < layers; layer++) {
        const bitmap = pyramid[layer][level];
        invariant(bitmap.width === Math.max(1, width >> level) && bitmap.height === Math.max(1, height >> level), `Wrong mip dimensions: ${stem}/${level}/${layer}`);
        const file = `${level}-${layer}.png`;
        await writeFile(join(directory, file), png(bitmap, pixelFormat));
        levelFiles.push(file);
        argumentsForKtx.push(file);
      }
      slots.push(levelFiles);
    }
    const invoke = (binary: string, args: string[]) => call(binary, args, { cwd: directory,
      env: toolEnv });
    const file = 'texture.ktx2';
    await invoke(tools.ktx, [...argumentsForKtx, file]);
    await invoke(tools.ktx, ['validate', file]);
    await invoke(tools.ktx, ['info', file]);
    const ktx = await readFile(join(directory, file));
    const info = inspectKtx(ktx);
    invariant(info.width === width && info.height === height && info.layers === layers && info.levels === levels &&
      info.orientation === 'rd' && info.transfer === (color ? 2 : 1) &&
      info.primaries === (color ? 1 : 0) && info.flags === 0, `KTX2 channel metadata mismatch: ${stem}`);
    if (validate) await validate(join(directory, file));
    const webp: Buffer[] = [];
    if (fallbackPolicy !== 'none') {
      for (const pngFile of slots[fallbackPolicy === 'same-size' ? 0 : 1]) {
        const output = `${pngFile}.webp`;
        const encode = webpEncoding === 'lossless' ? ['-lossless', '-z', '9'] : ['-q', '88', '-m', '6'];
        if (webpEncoding === 'lossy-rgb-lossless-alpha') encode.push('-alpha_q', '100');
        await invoke(tools.cwebp, [...encode, '-exact', '-metadata', 'none', pngFile, '-o', output]);
        const bytes = await readFile(join(directory, output));
        invariant(bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP',
          `Invalid WebP for ${stem}`);
        webp.push(bytes);
      }
    }
    return { ktx, webp };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
