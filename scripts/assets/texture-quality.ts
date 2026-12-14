import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { invariant, toolEnv } from './canonical.ts';
import { inspectKtx, isColor, linear, type Image, type Pyramid, type TextureRecipe } from './pack-textures.ts';
import type { Tools } from './verify.ts';

const invoke = promisify(execFile);
const linear8 = Float64Array.from({ length: 256 }, (_, i) => linear(i / 255));
const RAD = 180 / Math.PI;
const clamp = (x: number) => Math.max(-1, Math.min(1, x));

export function isYellow(r: number, g: number, b: number): boolean {
  const max = Math.max(r, g, b), range = max - Math.min(r, g, b);
  if (!max || range / max <= 0.38 || b !== Math.min(r, g, b)) return false;
  const hue = r >= g ? 60 * (g - b) / range : 60 * (2 + (b - r) / range);
  return hue >= 35 && hue <= 70;
}

function unitVector(x: number, y: number, oct: boolean): [number, number, number] {
  const z = oct ? 1 - Math.abs(x) - Math.abs(y) : Math.sqrt(Math.max(0, 1 - x*x - y*y));
  if (oct && z < 0) {
    const original = x;
    x = (1 - Math.abs(y)) * Math.sign(x || 1);
    y = (1 - Math.abs(original)) * Math.sign(y || 1);
  }
  const scale = 1 / (Math.hypot(x, y, z) || 1);
  return [scale * x, scale * y, scale * z];
}

export async function transcodePixels(file: string, output: string, tools: Tools) {
  await invoke(tools.ktx, ['transcode', '--testrun', '--target', 'rgba8', file, output], { env: toolEnv });
  const bytes = await readFile(output);
  const info = inspectKtx(bytes);
  invariant(bytes.readUInt32LE(12) === 37 || bytes.readUInt32LE(12) === 43, 'Expected RGBA8 transcode');
  return {
    info,
    layer(layer: number, mip: number) {
      const width = Math.max(1, info.width >> mip), height = Math.max(1, info.height >> mip);
      const length = width * height * 4;
      const [start, byteLength] = info.levelIndex[mip];
      invariant(byteLength === length * info.layers && layer >= 0 && layer < info.layers, 'Corrupt decoded mip extent');
      return bytes.subarray(start + layer * length, start + (layer + 1) * length);
    },
  };
}

function covered(pixels: Uint8Array, imageWidth: number, x0: number, y0: number, w: number, h: number) {
  let count = 0;
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
    if (pixels[(y * imageWidth + x) * 4 + 3] >= 128) count++;
  }
  return count;
}

function median(hist: Uint32Array, count: number): number {
  let samples = 0;
  for (let i = 0; i < hist.length; i++) {
    samples += hist[i];
    if (samples > (count - 1) / 2) return linear8[i];
  }
  return 0;
}

export interface QualityReport {
  normalMean: number;
  normalP95: number;
  channelMae: number;
  medianDelta: number;
  gradeDelta: number;
  coverageDrift: number;
  yellow: number;
  diffuseOutside: number;
}
export const qualityReport = (): QualityReport =>
  ({ normalMean: 0, normalP95: 0, channelMae: 0, medianDelta: 0, gradeDelta: 0, coverageDrift: 0, yellow: 0, diffuseOutside: 0 });

export function compareBitmap(context: string, recipe: TextureRecipe, master: Image, decoded: Uint8Array,
  report: QualityReport, options: { mask?: Image; litter?: boolean; coverage?: boolean; normals?: boolean; grade?: number[] } = {}): void {
  const [stem, , , , channels] = recipe;
  invariant(decoded.length === master.pixels.length, `Truncated decoded image: ${context}`);
  const errors = new Float64Array(4);
  const bins = new Uint32Array(18001);
  const hist = Array.from({ length: 6 }, () => new Uint32Array(256));
  const out = new Uint32Array(3);
  const points = decoded.length / 4;
  let yellow = 0, angles = 0, angleSum = 0;
  const isNormal = channels === 'NR' || channels === 'NT' || channels === 'ND';
  for (let i = 0; i < decoded.length; i += 4) {
    const original = master.pixels;
    if (isNormal && options.normals !== false && (!options.mask || options.mask.pixels[i + 3] >= 128)) {
      const a = unitVector(original[i] / 127.5 - 1, original[i+1] / 127.5 - 1, channels === 'ND');
      const b = unitVector(decoded[i] / 127.5 - 1, decoded[i+1] / 127.5 - 1, channels === 'ND');
      const degrees = RAD * Math.acos(clamp(a[0]*b[0] + a[1]*b[1] + a[2]*b[2]));
      bins[Math.ceil(degrees * 100)]++;
      angles++;
      angleSum += degrees;
    }
    if (channels === 'AH') {
      for (let c = 0; c < 3; c++) {
        hist[c][original[i+c]]++;
        hist[c+3][decoded[i+c]]++;
        const value = linear8[decoded[i+c]];
        if (value < 0.03 || value > 0.75) out[c]++;
      }
      if (options.litter && isYellow(decoded[i], decoded[i+1], decoded[i+2])) yellow++;
    }
    errors[2] += Math.abs(decoded[i+2] - original[i+2]);
    errors[3] += Math.abs(decoded[i+3] - original[i+3]);
  }
  function check(field: keyof QualityReport, channel: string, value: number, limit: number) {
    report[field] = Math.max(report[field], value);
    invariant(value <= limit, `${context} ${channel}: ${value.toFixed(6)} > ${limit}`);
  }
  if (angles) {
    const rank = Math.ceil(angles * .95);
    let sum = 0, p95 = 0;
    while (p95 < bins.length - 1 && (sum += bins[p95]) < rank) p95++;
    check('normalMean', 'normal mean degrees', angleSum / angles, 5);
    check('normalP95', 'normal p95 degrees', p95 / 100, 12);
  }
  if (channels === 'AH' || channels === 'NR' || channels === 'NT') {
    if (channels !== 'AH') check('channelMae', channels === 'NR' ? 'roughness MAE' : 'thickness MAE', errors[2] / (255 * points), .04);
    check('channelMae', channels === 'AH' ? 'height MAE' : channels === 'NR' ? 'AO MAE' : 'roughness MAE',
      errors[3] / (255 * points), .04);
  }
  if (channels === 'AH') {
    for (let c = 0; c < 3; c++) {
      const channel = 'RGB'[c];
      const decodedMedian = median(hist[c+3], points);
      check('medianDelta', `${channel} linear median delta`, Math.abs(median(hist[c], points) - decodedMedian), .025);
      if (options.grade) check('gradeDelta', `${channel} grade delta`, Math.abs(options.grade[c] - decodedMedian), .025);
      check('diffuseOutside', `${channel} outside linear [0.03, 0.75]`, out[c] / points, .01);
    }
    if (options.litter) check('yellow', 'yellow litter coverage', yellow / points, .02);
  }
  if (channels === 'AC' && options.coverage !== false && !stem.startsWith('fruit_')) {
    const gridX = stem.startsWith('crown_') ? 8 : 4, gridY = stem.startsWith('crown_') ? 8 : 2;
    const w = master.width / gridX, h = master.height / gridY;
    if (w * h >= 64) for (let y = 0; y < gridY; y++) for (let x = 0; x < gridX; x++) {
      const a = covered(master.pixels, master.width, x*w, y*h, w, h);
      if (a < 64) continue;
      const b = covered(decoded, master.width, x*w, y*h, w, h);
      check('coverageDrift', `alpha cell ${y*gridX+x} coverage drift`, Math.abs(a-b)/a, .05);
    }
  }
}

export async function verifyTexture(file: string, output: string, recipe: TextureRecipe, pyramid: Pyramid[],
  tools: Tools, options: { masks?: Pyramid[]; litter?: number; grade?: number[][] } = {}) {
  const [stem, layers, width, levels, channels, profile] = recipe;
  const decoded = await transcodePixels(file, output, tools);
  const info = inspectKtx(await readFile(file));
  invariant(info.width === width && info.height === width && info.layers === layers && info.levels === levels &&
    info.orientation === 'rd' && info.transfer === (isColor(channels) ? 2 : 1) &&
    info.primaries === (isColor(channels) ? 1 : 0) && info.flags === 0,
  `${stem}: decoded KTX2 layout or transfer mismatch`);
  const result = qualityReport();
  for (let l = 0; l < layers; l++) for (let m = 0; m < levels; m++) {
    compareBitmap(`${stem} layer ${l} mip ${m}`, recipe, pyramid[l][m], decoded.layer(l,m), result,
      { mask: options.masks?.[l][m], litter: l === options.litter, coverage: !stem.startsWith('crown_') || m === 0,
        normals: channels !== 'ND' || m === 0, grade: m === 1 ? options.grade?.[l] : undefined });
  }
  return result;
}
