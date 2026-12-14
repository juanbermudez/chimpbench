import { join } from 'node:path';
import { invariant } from './canonical.ts';
import { cachedMember, membersOf, type SourceInput } from './kibale-intake.ts';
import { seeded } from './kibale-botany.ts';
import { clamp, mix, type Vec3 } from './pack-glb.ts';
import { byte, downsample, image, linear, mipChain, readScan, srgb, type Image, type Pyramid, type TextureRecipe } from './pack-textures.ts';
import { isYellow } from './texture-quality.ts';
import type { Tools } from './verify.ts';

type Surface = [name: string, source: string, secondary: string | null, weight: number, repeatM: number,
  color: Vec3, dry: number, wet: number, pore: number, reliefMm: number];

export interface SurfaceInput {
  schemaVersion: 1;
  pack: 'kibale';
  seed: 48;
  ground: Surface[];
  woodStone: Surface[];
  atlasCells: string[];
  hotPairs: Record<string, number[]>;
  cold: [string, number][];
  textures: TextureRecipe[];
  codecs: Record<string, string[]>;
  coldMaxBytes: number;
  extendedMaxBytes: number;
  pagesFileMaxBytes: number;
}

export interface TextureJob {
  row: TextureRecipe;
  pyramid: Pyramid[];
  tier: 1 | 2;
  group: string;
  litter?: number;
  masks?: Pyramid[];
  grade?: Vec3[];
  correctedCoverage?: Pyramid[];
}

export function textureRows(input: SurfaceInput) {
  return input.textures.flatMap((row, index) => {
    const [stem] = row;
    const tier: 1 | 2 = index < 6 ? 1 : 2;
    const make = (id: string, group: string, layers: number[]) => ({
      row: [id, row[1], row[2], row[3], row[4], row[5], row[6]] as TextureRecipe, group, layers, tier,
    });
    if (stem.includes('{pair}')) return Object.entries(input.hotPairs)
      .map(([key, layers]) => make(stem.replace('{pair}', key), `ground-${key}`, layers));
    if (stem.includes('{id}')) return input.woodStone
      .map(([key], index) => make(stem.replace('{id}', key), `wood-${key}`, [index]));
    if (stem.startsWith('ground_')) return [make(stem, 'ground', input.ground.map((_, i) => i))];
    if (stem.startsWith('woodstone_')) return [make(stem, 'woodstone', input.woodStone.map((_, i) => i))];
    if (stem.startsWith('leaf_')) return [make(stem, tier === 1 ? 'leaf' : 'leaf-hot', [0])];
    if (stem.startsWith('crown_')) return [make(stem, stem.startsWith('crown_384_') ? 'crown-high' : 'crown-smooth',
      Array.from({ length: row[1] }, (_, i) => i))];
    throw new Error(`Unrecognized texture recipe: ${stem}`);
  });
}
const size = 2048;
const pixels = size * size;
const mask = size - 1;
const lin16 = Float32Array.from({ length: 65536 }, (_, i) => linear(i / 65535));
const rgb = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const lutSize = 4096;

const aliases: Record<string, string> = {
  Color: 'color', Diffuse: 'color', Displacement: 'height', nor_gl: 'normal', NormalGL: 'normal',
  Rough: 'rough', Roughness: 'rough', AO: 'ao', AmbientOcclusion: 'ao', Alpha: 'alpha',
};
type Scan = ReturnType<typeof readScan>;
interface Scans { color: Scan; height: Scan; normal: Scan; rough: Scan; ao?: Scan; alpha?: Scan }

function percentile(sorted: Uint32Array, fraction: number): number {
  const count = sorted.reduce((a, b) => a + b, 0);
  let remaining = fraction * count;
  for (let i = 0; i < sorted.length; i++) {
    remaining -= sorted[i];
    if (remaining <= 0) return i / (sorted.length - 1);
  }
  return 1;
}

function histogram(values: Float32Array, from = 0, to = 1): Uint32Array {
  const buckets = new Uint32Array(lutSize);
  for (const value of values) buckets[Math.round(clamp((value - from) / (to - from)) * (lutSize - 1))]++;
  return buckets;
}

function blur(values: Float32Array, radius: number): Float32Array {
  const pass = (from: Float32Array, to: Float32Array, stride: number, lineStride: number) => {
    const width = 2 * radius + 1;
    for (let i = 0; i < size; i++) {
      const base = i * lineStride;
      let total = 0;
      for (let j = -radius; j <= radius; j++) total += from[base + (j & mask) * stride];
      for (let j = 0; j < size; j++) {
        to[base + j * stride] = total / width;
        total += from[base + ((j + radius + 1) & mask) * stride] - from[base + ((j - radius) & mask) * stride];
      }
    }
  };
  const tmp = new Float32Array(pixels), result = new Float32Array(pixels);
  // Three symmetric periodic box passes approximate the Gaussian at the stated sigma.
  pass(values, tmp, 1, size);
  pass(tmp, result, size, 1);
  for (let i = 0; i < 2; i++) {
    pass(result, tmp, 1, size);
    pass(tmp, result, size, 1);
  }
  return result;
}

function pixelOffset(scan: Scan, x: number, y: number): number {
  return (Math.floor(y * scan.height / size) * scan.width + Math.floor(x * scan.width / size)) * 4;
}

function scalar(scan: Scan, x: number, y: number): number {
  return scan.pixels[pixelOffset(scan, x, y)] / 65535;
}

interface Prepared extends Scans {
  disp: Float32Array;
  local: Float32Array;
  aoValues: Float32Array;
  exposure: number;
  clip: number;
  decorrelate: boolean;
}

function prepare(scans: Scans): Prepared {
  const lum = new Float32Array(pixels);
  const heights = new Float32Array(pixels);
  const aoValues = new Float32Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const x = i & mask, y = i >> 11;
    const j = pixelOffset(scans.color, x, y);
    const color = scans.color.pixels;
    lum[i] = rgb(lin16[color[j]], lin16[color[j + 1]], lin16[color[j + 2]]);
    heights[i] = scalar(scans.height, x, y);
    if (scans.ao) aoValues[i] = scalar(scans.ao, x, y);
  }
  const heightsHistogram = histogram(heights);
  const low = percentile(heightsHistogram, 0.02), high = percentile(heightsHistogram, 0.98);
  invariant(high - low > 0.001, 'Flat displacement input');
  for (let i = 0; i < pixels; i++) heights[i] = clamp((heights[i] - low) / (high - low));
  if (!scans.ao) {
    const average = blur(heights, 8);
    for (let i = 0; i < pixels; i++) aoValues[i] = clamp(1 - 0.6 * Math.max(0, average[i] - heights[i]), 0.65);
  }
  let sumY = 0, sumA = 0, sumYY = 0, sumAA = 0, sumYA = 0;
  const logLum = new Float32Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const y = lum[i], a = aoValues[i];
    sumY += y; sumA += a; sumYY += y * y; sumAA += a * a; sumYA += y * a;
    logLum[i] = Math.log(Math.max(y, 0.01));
  }
  const correlation = (sumYA - sumY * sumA / pixels) /
    Math.sqrt((sumYY - sumY * sumY / pixels) * (sumAA - sumA * sumA / pixels));
  const local = blur(logLum, 64);
  const exposure = mix(-5, 0, percentile(histogram(local, -5, 0), 0.5));
  const clipped = percentile(histogram(lum), 0.999);
  return { ...scans, disp: heights, aoValues, local, exposure, clip: clipped, decorrelate: correlation > 0.30 };
}

function sourceColor(source: Prepared, x: number, y: number, result: Float32Array): void {
  const offset = pixelOffset(source.color, x, y);
  const values = source.color.pixels;
  const r = lin16[values[offset]], g = lin16[values[offset + 1]], b = lin16[values[offset + 2]];
  const i = y * size + x;
  const gain = clamp(Math.exp(source.exposure - source.local[i]), 0.8, 1.25);
  const direct = source.decorrelate ? Math.max(0.8, 0.55 + 0.45 * source.aoValues[i]) : 1;
  const k = Math.min(gain / direct, 1.35, source.clip / Math.max(rgb(r, g, b), 1e-5));
  result[0] = r * k;
  result[1] = g * k;
  result[2] = b * k;
}

const normalX = (scan: Scan, offset: number) => scan.pixels[offset] / 32767.5 - 1;

function desaturateLitter(r: number, g: number, b: number, guard = false): Vec3 {
  const [R, G, B] = [srgb(r), srgb(g), srgb(b)];
  if (!isYellow(R, G, B) && !(guard && isYellow(R + .011, G - .006, Math.max(0, B - .012)))) return [r, g, b];
  const luminance = rgb(r, g, b);
  const maximum = Math.max(R, G, B);
  const reduced = [R, G, B].map(channel => linear(mix(maximum, channel, .35)));
  const scale = luminance / Math.max(.0001, rgb(reduced[0], reduced[1], reduced[2]));
  const tint: Vec3 = [1.52, .88, .59];
  const umber = luminance / rgb(...tint);
  return [mix(reduced[0] * scale, tint[0] * umber, .75),
    mix(reduced[1] * scale, tint[1] * umber, .75),
    mix(reduced[2] * scale, tint[2] * umber, .75)];
}

function filterNormalFootprint(texture: Image, height: Float32Array, strength: number) {
  const data = texture.pixels;
  const original = data.slice();
  const samples = [-size, -1, 1, size];
  for (let i = 0; i < pixels; i++) {
    const center = i * 4;
    let weight = 2, x = 2 * original[center], y = 2 * original[center + 1], ao = 2 * original[center + 3];
    for (const delta of samples) {
      const j = Math.abs(delta) === 1 ? (i & ~mask) | ((i + delta) & mask) : (i + delta) & (pixels - 1);
      const offset = j * 4;
      const w = 1 / (1 + 8 * Math.abs(height[i] - height[j]));
      x += w * original[offset]; y += w * original[offset + 1]; ao += w * original[offset + 3];
      weight += w;
    }
    const nx = x / weight / 127.5 - 1, ny = y / weight / 127.5 - 1;
    const variance = Math.max(0, (original[center] - x / weight) ** 2 + (original[center + 1] - y / weight) ** 2) / 16384;
    data[center] = byte(.5 + .5 * nx * strength);
    data[center + 1] = byte(.5 + .5 * ny * strength);
    data[center + 2] = byte(Math.sqrt(clamp((original[center + 2] / 255) ** 2 + .65 * variance)));
    data[center + 3] = Math.round(mix(224, ao / weight, .92));
  }
}

// Native 2K donor windows selected on the clean soil between the scanned sprays.
// Overlap the windows on a torus and sample all channels with the same coordinates.
const mudDonors = [[928,1872],[1184,1136],[176,512],[208,640],[688,1056],[96,1008],
  [592,672],[464,0],[528,592],[112,592],[416,1024],[1264,1312]] as const;
const mudWindow = 64;
function cleanMud(source: Prepared) {
  const cell = 32, cells = size/cell;
  const rng = seeded('mud',0,'patch-fill');
  const donors = Array.from({length:cells*cells},()=>({
    origin:mudDonors[Math.floor(rng()*mudDonors.length)],
    sx:rng()<.5?-1:1, sy:rng()<.5?-1:1,
  }));
  const color = new Float32Array(pixels*3), relief = new Float32Array(pixels), surface = new Float32Array(pixels*4);
  const rgbSample = new Float32Array(3);
  for (let y=0;y<size;y++) for(let x=0;x<size;x++) {
    const px=x%cell, py=y%cell, cx=x>>5, cy=y>>5, i=y*size+x;
    const sx=px/cell, sy=py/cell, fx=sx*sx*(3-2*sx), fy=sy*sy*(3-2*sy);
    for (let dy=0;dy<2;dy++) for(let dx=0;dx<2;dx++) {
      const weight=(dx?fx:1-fx)*(dy?fy:1-fy);
      const {origin:[ox,oy],sx,sy}=donors[((cy+dy)&(cells-1))*cells+((cx+dx)&(cells-1))];
      const wx=px+(1-dx)*(mudWindow-cell), wy=py+(1-dy)*(mudWindow-cell);
      const u=ox+(sx===1?wx:mudWindow-1-wx), v=oy+(sy===1?wy:mudWindow-1-wy), j=v*size+u;
      sourceColor(source,u,v,rgbSample);
      for(let c=0;c<3;c++) color[3*i+c]+=weight*rgbSample[c];
      const n=pixelOffset(source.normal,u,v);
      relief[i]+=weight*source.disp[j];
      surface[4*i]+=weight*sx*normalX(source.normal,n);
      surface[4*i+1]+=weight*sy*normalX(source.normal,n+1);
      surface[4*i+2]+=weight*scalar(source.rough,u,v);
      surface[4*i+3]+=weight*source.aoValues[j];
    }
  }
  return {color,relief,surface};
}

function grade(row: Surface, primary: Prepared, secondary: Prepared | undefined, stamp: Image) {
  const [name, , , secondaryWeight, , target, dry, , , relief] = row;
  const color = new Float32Array(pixels * 3);
  const rough = new Float32Array(pixels);
  const heights = new Float32Array(pixels);
  const nr = image(size);
  const ah = image(size);
  const p = new Float32Array(3), q = new Float32Array(3);
  const mud = name === 'mud' ? cleanMud(primary) : undefined;
  const distribution = Array.from({ length: 4 }, () => new Uint32Array(lutSize));
  const ridgeRng = seeded('roots', 0, 'surface');
  const ridges = Array.from({ length: 6 }, (_, i) => ({
    row: i / 6 + ridgeRng() * 0.065, phase: ridgeRng() * Math.PI * 2,
    spread: mix(0.008, 0.026, ridgeRng()) / row[4], height: mix(4, 12, ridgeRng()) / relief,
    fork: mix(.22, .66, ridgeRng()), sway: mix(.035, .09, ridgeRng()),
  }));
  const litterRng = seeded('litter', 0, 'scatter');
  const litter = Array.from({ length: Math.round(18 * row[4] ** 2) }, () => ({
    x: litterRng(), y: litterRng(), angle: litterRng() * Math.PI * 2, length: mix(0.05, 0.11, litterRng()) / row[4],
  })).map(leaf => ({ ...leaf, cos: Math.cos(leaf.angle), sin: Math.sin(leaf.angle) }));
  for (let i = 0; i < pixels; i++) {
    const x = i & mask, y = i >> 11;
    const u = (y + 758) & mask, v = (1249 - x) & mask;
    const j = v * size + u;
    let root = 0;
    if (name === 'roots') for (const ridge of ridges) {
      const center = ridge.row + 0.036 * Math.sin(x / size * Math.PI * 2 + ridge.phase);
      const progress = x / size;
      const fork = Math.sin(Math.PI * clamp((progress - ridge.fork) / (1 - ridge.fork)));
      const distance = y / size - center;
      const trunk = (distance - Math.round(distance)) / ridge.spread;
      const split = distance - fork * ridge.sway;
      const branch = (split - Math.round(split)) / (.62 * ridge.spread);
      root = Math.max(root, ridge.height * Math.exp(-.5 * trunk ** 2),
        ridge.height * fork * .72 * Math.exp(-.5 * branch ** 2));
    }
    const weight = name === 'roots' ? secondaryWeight * clamp(root * 2.1) : secondaryWeight;
    if (mud) p.set(mud.color.subarray(3*i,3*i+3));
    else sourceColor(primary, x, y, p);
    if (secondary) sourceColor(secondary, u, v, q);
    let leaf = 0;
    if (name === 'litter') for (const shape of litter) {
      const x0 = x / size - shape.x, y0 = y / size - shape.y;
      const dx = x0 - Math.round(x0), dy = y0 - Math.round(y0);
      const axial = (dx * shape.cos + dy * shape.sin) * 2 / shape.length;
      const across = (-dx * shape.sin + dy * shape.cos) * 6 / shape.length;
      if (Math.abs(axial) >= 1 || Math.abs(across) >= 1) continue;
      const sx = Math.floor((across + 1) * stamp.width / 8), sy = Math.floor((1 - axial) * stamp.height / 4);
      leaf = Math.max(leaf, stamp.pixels[4 * ((stamp.height / 2 + sy) * stamp.width + stamp.width * .75 + sx) + 3] / 255);
    }
    const lum = rgb(p[0], p[1], p[2]);
    const sample: Vec3 = [0, 0, 0];
    for (let lane = 0; lane < 3; lane++) {
      let value = mix(p[lane], name === 'moss' && secondary ? p[lane] + q[lane] *
        (1 - Math.exp(secondary.local[j] - secondary.exposure)) : q[lane], weight);
      if (leaf) value *= 1 + leaf * [0.08, -0.09, -0.20][lane];
      if (name === 'laterite') value = Math.min(value, lum > 0.35 ? 0.34 : 1);
      if (name === 'pale' && Math.sin(x * 0.057) * Math.sin(y * 0.109) > 0.994) value *= 0.82;
      sample[lane] = value;
    }
    const corrected = name === 'litter' ? desaturateLitter(...sample) : sample;
    for (let lane = 0; lane < 3; lane++) {
      color[i * 3 + lane] = corrected[lane];
      distribution[lane][Math.round(clamp(corrected[lane]) * (lutSize - 1))]++;
    }
    const a = pixelOffset(primary.normal, x, y);
    let nx = normalX(primary.normal, a), ny = normalX(primary.normal, a + 1);
    let r = scalar(primary.rough, x, y), ao = primary.aoValues[i], h = primary.disp[i];
    if (secondary) {
      const b = pixelOffset(secondary.normal, u, v);
      nx = mix(nx, -normalX(secondary.normal, b + 1), weight);
      ny = mix(ny, normalX(secondary.normal, b), weight);
      r = mix(r, scalar(secondary.rough, u, v), weight);
      ao = mix(ao, secondary.aoValues[j], weight);
      h = mix(h, secondary.disp[j], weight);
    }
    if (mud) {
      nx = mud.surface[4*i];
      ny = mud.surface[4*i+1];
      r = mud.surface[4*i+2];
      ao = mud.surface[4*i+3];
      h = mud.relief[i];
    }
    rough[i] = r;
    distribution[3][Math.round(clamp(r) * (lutSize - 1))]++;
    heights[i] = clamp(h * (1 - 0.35 * root) + 0.62 * root + 0.065 * leaf);
    const normalStrength = name === 'gravel' ? 0.78 : 1;
    nr.pixels[i * 4] = byte(0.5 + 0.5 * nx * normalStrength);
    nr.pixels[i * 4 + 1] = byte(0.5 + 0.5 * ny * normalStrength);
    nr.pixels[i * 4 + 3] = byte(ao);
  }
  const medians = distribution.map(buckets => percentile(buckets, 0.5));
  const filteredHeight = ['laterite', 'mud', 'litter', 'pale'].includes(name) ? blur(heights, 8) : undefined;
  for (let i = 0; i < pixels; i++) {
    for (let lane = 0; lane < 3; lane++) ah.pixels[i * 4 + lane] =
      byte(srgb(clamp(target[lane] + 0.85 * (color[i * 3 + lane] - medians[lane]), 0.038, 0.71)));
    const height = filteredHeight ? mix(heights[i], filteredHeight[i], 0.68) : heights[i];
    const damping = name === 'litter' || name === 'pale' ? .68 : .77;
    ah.pixels[i * 4 + 3] = byte(filteredHeight ? mix(0.5, height, damping) : height);
    nr.pixels[i * 4 + 2] = byte(clamp(dry + clamp(rough[i] - medians[3], -0.13, 0.13), 0.35, 0.97));
    if (name === 'roots') {
      const x = i & mask;
      const left = (i - x) + ((x - 1) & mask), right = (i - x) + ((x + 1) & mask);
      const dx = heights[right] - heights[left];
      const dz = heights[(i + size) & (pixels - 1)] - heights[(i - size) & (pixels - 1)];
      const nx = nr.pixels[i * 4] / 127.5 - 1 - dx * relief * 0.15;
      const ny = nr.pixels[i * 4 + 1] / 127.5 - 1 + dz * relief * 0.15;
      const scale = Math.max(1, Math.hypot(nx, ny));
      nr.pixels[i * 4] = byte(0.5 + nx / (2 * scale));
      nr.pixels[i * 4 + 1] = byte(0.5 + ny / (2 * scale));
    }
  }
  // Balance the high-frequency residual against the projected median before baking the delivery tiers.
  // Keep the master within the grade tolerance while correcting skew introduced by area filtering.
  let reference = ah;
  while (reference.width > 256) reference = downsample(reference, 'AH');
  const projected = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let i = 0; i < reference.pixels.length; i += 4) {
    for (let c = 0; c < 3; c++) projected[c][reference.pixels[i + c]]++;
  }
  const shift = projected.map((bins, c) => clamp(target[c] - linear(percentile(bins, 0.5)), -0.018, 0.018));
  const adjust = shift.map((offset, channel) => Uint8Array.from({ length: 256 }, (_, i) => {
    const mossBlue = name === 'moss' && channel === 2;
    const floor = mossBlue ? .066 : .061;
    const pivot = Math.max(.061,target[channel]);
    const slope = mix(.25,1,clamp((target[channel]-.05)/.075));
    const value = linear(i/255)+offset;
    return byte(srgb(clamp(value > pivot ? mix(pivot,value,slope) : value,floor,.66)));
  }));
  for (let i = 0; i < ah.pixels.length; i += 4) {
    for (let c = 0; c < 3; c++) ah.pixels[i + c] = adjust[c][ah.pixels[i + c]];
  }
  if (name === 'litter') for (let i = 0; i < ah.pixels.length; i += 4) {
    const corrected = desaturateLitter(linear(ah.pixels[i]/255), linear(ah.pixels[i+1]/255), linear(ah.pixels[i+2]/255), true);
    for (let c = 0; c < 3; c++) ah.pixels[i+c] = byte(srgb(clamp(corrected[c], .061, .66)));
  }
  const strength = ({ gravel: .83, laterite: .49, roots: .53, mud: .73, pale: .73 } as Record<string, number>)[name];
  if (strength) filterNormalFootprint(nr, heights, strength);
  const albedo = mipChain(ah, 'AH', 12);
  if (name === 'moss') {
    // The 512 px footprint needs an inward blue guard for BasisLZ. Recenter
    // the lower-contrast 256 px footprint before generating the coarser mips.
    for (const [level, lift] of [[2,1],[3,4]] as const) {
      const footprint = albedo[level];
      const floor = byte(srgb(level === 2 ? .064 : .055));
      for (let i=2;i<footprint.pixels.length;i+=4) footprint.pixels[i] = Math.max(floor,footprint.pixels[i]-lift);
    }
    albedo.splice(3,9,...mipChain(albedo[3],'AH',9));
  }
  return { AH: albedo, NR: mipChain(nr, 'NR', 12) };
}

function fernIsland(scan: Scan) {
  const side = 512, half = side / 2;
  const alpha = new Uint8Array(side * side);
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    if (Math.abs(x - half) > 8 && scalar(scan, x * 4, y * 4) > 0.5) alpha[y * side + x] = 1;
  }
  const queue = new Int32Array(side * side);
  let bestCount = 0, best = [0, 0, side, side], component = new Int32Array();
  for (let start = 0; start < alpha.length; start++) {
    if (!alpha[start]) continue;
    alpha[start] = 0;
    let end = 1;
    queue[0] = start;
    const bounds = [side, side, 0, 0];
    for (let cursor = 0; cursor < end; cursor++) {
      const index = queue[cursor], x = index % side, y = index >> 9;
      bounds[0] = Math.min(x, bounds[0]); bounds[1] = Math.min(y, bounds[1]);
      bounds[2] = Math.max(x, bounds[2]); bounds[3] = Math.max(y, bounds[3]);
      for (const next of [x ? index - 1 : -1, x < side - 1 ? index + 1 : -1, index - side, index + side]) {
        if (alpha[next]) { alpha[next] = 0; queue[end++] = next; }
      }
    }
    const w = bounds[2] - bounds[0], h = bounds[3] - bounds[1];
    if (end > bestCount && w >= 4 && h >= 4 && w * h < side * side / 7) {
      bestCount = end;
      best = bounds;
      component = queue.slice(0, end);
    }
  }
  invariant(bestCount > 0, 'No isolated fern pinna');
  const support = new Uint8Array(side * side);
  for (const index of component) support[index] = 1;
  return { box: best.map(value => value * 4), contains: (x: number, y: number) => support[(y >> 2) * side + (x >> 2)] === 1 };
}

function dilateLeaf(atlas: Image, left: number, top: number, w: number, h: number) {
  const distance = new Int8Array(w*h).fill(-1);
  const queue = new Int32Array(w*h);
  const offset = (i: number) => ((top + Math.floor(i / w)) * atlas.width + left + i % w) * 4;
  let end = 0;
  for (let i = 0; i < distance.length; i++) if (atlas.pixels[offset(i)+3] >= 128) {
    distance[i] = 0;
    queue[end++] = i;
  }
  for (let cursor = 0; cursor < end; cursor++) {
    const i = queue[cursor], x = i % w;
    if (distance[i] === 16) continue;
    for (const j of [x ? i-1 : -1, x < w-1 ? i+1 : -1, i-w, i+w]) {
      if (distance[j] !== -1) continue;
      distance[j] = distance[i] + 1;
      queue[end++] = j;
      atlas.pixels.copyWithin(offset(j), offset(i), offset(i)+3);
    }
  }
}

function conservativeHull(atlas: Image, left: number, top: number, w: number, h: number) {
  const axes = Array.from({ length: 16 }, (_, i) => {
    const angle = i * Math.PI / 8;
    return [Math.cos(angle), Math.sin(angle)];
  });
  const bounds = axes.map(() => -Infinity);
  for (let y = 0; y < h; y++) for (let sign = 0; sign < 2; sign++) {
    for (let step = 0; step < w; step++) {
      const x = sign ? w-1-step : step;
      if (atlas.pixels[4 * ((top+y)*atlas.width + left+x)+3] < 128) continue;
      axes.forEach(([a,b], i) => {
        const codecMargin = 2 * Math.hypot(a/w,b/h);
        bounds[i] = Math.max(bounds[i], a*(x+.5)/w + b*(y+.5)/h + codecMargin);
      });
      break;
    }
  }
  invariant(bounds.every(Number.isFinite), 'Empty leaf contour');
  let polygon = [[0,0],[1,0],[1,1],[0,1]];
  for (const [i,[a,b]] of axes.entries()) {
    const clipped = [];
    for (let j = 0; j < polygon.length; j++) {
      const p = polygon[j], q = polygon[(j+1)%polygon.length];
      const f = a*p[0] + b*p[1] - bounds[i], g = a*q[0] + b*q[1] - bounds[i];
      if (f <= 0) clipped.push(p);
      if ((f <= 0) !== (g <= 0)) clipped.push([mix(p[0],q[0],f/(f-g)),mix(p[1],q[1],f/(f-g))]);
    }
    polygon = clipped;
  }
  invariant(polygon.length <= 16, 'Leaf hull cannot exceed 16 vertices');
  return polygon;
}

const bladeWidths = [0.74, 0.52, 0.63, 0.50, 0.82, 0.60, 0.40, 0.59];

function atlas(scans: Scans) {
  invariant(scans.alpha, 'Missing fern coverage');
  const ac = image(size), nt = image(size);
  const island = fernIsland(scans.alpha);
  const { box } = island;
  const hulls: number[][][] = [];
  for (let cell = 0; cell < 8; cell++) {
    const w = 512, h = 1024;
    const startX = (cell % 4) * w, startY = (cell >> 2) * h;
    const base = cell === 1 ? [0.045, 0.096, 0.032] : cell === 7 ? [0.139, 0.089, 0.033] : [0.065, 0.155, 0.041];
    const width = bladeWidths[cell];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const t = (0.94 - (y + 0.5) / h) / 0.86;
      const side = (x + 0.5) / w - 0.5;
      const widthHere = width * 0.5 * Math.sin(Math.PI * clamp(t)) ** 0.86;
      const waviness = (0.003 + (cell % 3) * 0.0014) * Math.sin(t * 95 + cell + 7 * side);
      let coverage = t > 0 && t < 1 ? clamp((widthHere + waviness - Math.abs(side)) * w + 0.5) : 0;
      const midrib = Math.exp(-Math.abs(side) * (cell === 6 ? 121 : 190));
      const veins = (0.5 + 0.5 * Math.cos(t * 112 + Math.abs(side) * 32 + 2 * Math.sin(t * 7))) ** 19;
      const detail = 0.5 * Math.sin(x * 0.27 + y * 0.19) + 0.5 * Math.cos(x * 0.121 - y * 0.083);
      let gain = 0.86 + 0.17 * Math.sin(t * 6) + 0.34 * midrib + 0.085 * veins + 0.027 * detail;
      let nx = -Math.sign(side) * 0.15 + 0.05 * detail, ny = 0.026 * Math.cos(t * 112 + Math.abs(side) * 32);
      if (cell === 3) {
        const sx = Math.floor(mix(box[0], box[2], clamp((x - 16) / (w - 32))));
        const sy = Math.floor(mix(box[1], box[3], clamp((y - 16) / (h - 32))));
        const offset = pixelOffset(scans.color, sx, sy);
        const values = scans.color.pixels;
        const luma = rgb(lin16[values[offset]], lin16[values[offset + 1]], lin16[values[offset + 2]]);
        const alpha = scalar(scans.alpha, sx, sy);
        if (alpha > 0.5) {
          gain = mix(gain, clamp(luma / 0.16, 0.72, 1.25), 0.5);
          const source = pixelOffset(scans.normal, sx, sy);
          nx = mix(nx, normalX(scans.normal, source), 0.64);
          ny = mix(ny, normalX(scans.normal, source + 1), 0.64);
        }
        coverage = x >= 16 && x < w - 16 && y >= 16 && y < h - 16 && island.contains(sx, sy) ? alpha : 0;
      }
      const i = ((startY + y) * size + startX + x) * 4;
      ac.pixels[i] = byte(srgb(base[0] * gain));
      ac.pixels[i + 1] = byte(srgb(base[1] * gain));
      ac.pixels[i + 2] = byte(srgb(base[2] * gain));
      ac.pixels[i + 3] = byte(coverage);
      nt.pixels[i] = byte(0.5 + 0.5 * nx);
      nt.pixels[i + 1] = byte(0.5 + 0.5 * ny);
      nt.pixels[i + 2] = byte(0.37 + 0.25 * midrib + 0.04 * veins);
      nt.pixels[i + 3] = byte(0.57 + 0.07 * (cell % 3) - 0.08 * midrib);
    }
    dilateLeaf(ac, startX, startY, w, h);
    hulls.push(conservativeHull(ac, startX, startY, w, h));
  }
  return { AC: mipChain(ac, 'AC', 12, [4, 2]), NT: mipChain(nt, 'NT', 12), hulls, fernRegion: box };
}

export async function surfaceJobs(input: SurfaceInput, sources: SourceInput, tools: Tools, cache: string) {
  const prepared = new Map<string, Prepared>();
  async function scans(id: string): Promise<Scans> {
    const results: Record<string, Scan> = {};
    for (const row of sources.downloads.filter(source => source.id === id)) {
      for (const member of membersOf(row)) {
        invariant(aliases[member.role], `Unexpected texture channel ${member.role}`);
        const bytes = await cachedMember(cache, member);
        results[aliases[member.role]] = readScan(bytes, join(cache, member.sha256), tools.ffmpeg);
      }
    }
    invariant(results.color && results.height && results.normal && results.rough, `Incomplete surface scans for ${id}`);
    return results as unknown as Scans;
  }
  async function surface(id: string): Promise<Prepared> {
    const previous = prepared.get(id);
    if (previous) {
      prepared.delete(id);
      prepared.set(id, previous);
      return previous;
    }
    if (prepared.size >= 3) prepared.delete(prepared.keys().next().value!);
    const next = prepare(await scans(id));
    // Packed preparation keeps only the source channels it still samples.
    prepared.set(id, next);
    return next;
  }
  const leaf = atlas(await scans('fern_02'));
  const stamp = leaf.AC[2];
  async function materials(rows: Surface[]) {
    const output: ReturnType<typeof grade>[] = [];
    for (const row of rows) output.push(grade(row, await surface(row[1]), row[2] ? await surface(row[2]) : undefined, stamp));
    return output;
  }
  const ground = await materials(input.ground);
  const wood = await materials(input.woodStone);
  prepared.clear();
  const jobs: TextureJob[] = [];

  function add(row: TextureRecipe, pyramids: Pyramid[], tier: 1 | 2, group: string) {
    const first = 11 - Math.log2(row[2]);
    invariant(Number.isInteger(first), 'Expected a power-of-two surface size');
    jobs.push({ row, pyramid: pyramids.map(chain => chain.slice(first, first + row[3])), tier, group });
  }
  for (const { row, tier, group, layers } of textureRows(input)) {
    const [stem, , , , channels] = row;
    if (stem.startsWith('crown_')) continue;
    if (channels === 'AC' || channels === 'NT') add(row, [leaf[channels]], tier, group);
    else if (channels === 'AH' || channels === 'NR') {
      const groundMap = group.startsWith('ground');
      add(row, layers.map(index => (groundMap ? ground : wood)[index][channels]), tier, group);
      const job = jobs[jobs.length-1];
      if (channels === 'AH') job.grade = layers.map(index => (groundMap ? input.ground : input.woodStone)[index][5]);
      if (groundMap && channels === 'AH' && layers.includes(0)) job.litter = layers.indexOf(0);
      if (stem === 'ground_512_ah' || stem === 'woodstone_512_ah') {
        const firstCoarseMip = groundMap ? 4 : 2;
        // Preserve each layer's mean as fine relief fades out over the cold mip footprints.
        job.pyramid = job.pyramid.map(chain => chain.map((mip, level) => {
          if (level < firstCoarseMip) return mip;
          const output = image(mip.width,mip.height);
          output.pixels.set(mip.pixels);
          let sum = 0;
          for (let i=3;i<mip.pixels.length;i+=4) sum += mip.pixels[i];
          const mean = sum/(mip.width*mip.height);
          for (let i=3;i<mip.pixels.length;i+=4) output.pixels[i] = Math.round(mix(mean,mip.pixels[i],.42));
          return output;
        }));
      }
    }
  }
  return {
    jobs, metadata: {
      version: 1, ground: input.ground.map(([id, , , , repeatM, , dry, wet, pore, reliefMm]) =>
        ({ id, repeatM, dry, wet, pore, reliefMm })),
      woodStone: input.woodStone.map(([id, , , , repeatM, , dry, wet, pore, reliefMm]) =>
        ({ id, repeatM, dry, wet, pore, reliefMm })),
      atlas: input.atlasCells.map((id, i) => ({
        id, rect: [(i % 4) / 4, (i >> 2) / 2, 0.25, 0.5], hull: leaf.hulls[i],
        stem: [0.5, 0.94], tip: [0.5, 0.08],
      })), fernRegion: leaf.fernRegion,
    },
  };
}
