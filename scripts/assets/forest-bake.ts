// Bakes the scanned forest pack: ground and bark arrays, a foliage atlas array, canopy sprays composed from
// scanned leaves, and simplified plant meshes. Sources are CC0 (scripts/assets/inputs/forest.sources.json).
//
//   tsx scripts/assets/forest-bake.ts --src <dir> --ktx <bin> --out public [--only ground,wood,foliage,plants]
//
// Colour arrays are opaque ETC1S so they stay at 4 bits per texel on ETC2 hardware. Everything that needs
// precision or an extra channel (normal, height, roughness, coverage) is in the half-size UASTC companion.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MeshoptSimplifier } from 'three/examples/jsm/libs/meshopt_simplifier.module.js';
import { seeded } from './kibale-botany.ts';
import { byte, coverageAtCutoff, downsample, image, linear, mipChain, png, srgb, type Image } from './pack-textures.ts';

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf(name);
  const value = i < 0 ? fallback : process.argv[i + 1];
  if (value === undefined) throw Error(`Missing ${name}`);
  return value;
};
const SRC = arg('--src'), KTX = arg('--ktx'), OUT = arg('--out', 'public');
const only = arg('--only', 'ground,wood,foliage,plants').split(',');
const preview = arg('--preview', '');
const COLOR = 2048, DATA = 1024;
const clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
type Rgb = readonly [number, number, number];

function read(file: string, width: number, height = width, filter = ''): Image {
  const vf = `${filter ? filter + ',' : ''}scale=${width}:${height}:flags=lanczos+accurate_rnd`;
  const raw = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-frames:v', '1', '-vf', vf,
    '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { maxBuffer: 1 << 28 });
  return { width, height, pixels: new Uint8Array(raw.buffer, raw.byteOffset, raw.length) };
}
function find(dir: string, ...names: string[]) {
  const files = readdirSync(join(SRC, dir));
  for (const name of names) {
    const hit = files.find(f => f.toLowerCase().startsWith(name.toLowerCase() + '.'));
    if (hit) return join(SRC, dir, hit);
  }
  throw Error(`${dir}: none of ${names}`);
}

const published: Record<string, string> = {};
function publish(id: string, folder: string, name: string, extension: string, bytes: Buffer) {
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  mkdirSync(join(OUT, folder), { recursive: true });
  for (const old of readdirSync(join(OUT, folder))) {
    if (old.startsWith(`${name}.`) && old.endsWith(extension)) rmSync(join(OUT, folder, old));
  }
  const file = `${folder}/${name}.${hash}${extension}`;
  writeFileSync(join(OUT, file), bytes);
  published[id] = file;
  console.log(`${file}  ${(bytes.length / 1e6).toFixed(2)} MB`);
}

function pack(id: string, layers: Image[][], color: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'forest-'));
  try {
    const names: string[] = [];
    for (let level = 0; level < layers[0].length; level++) for (let l = 0; l < layers.length; l++) {
      const name = `${level}-${l}.png`;
      writeFileSync(join(dir, name), png(layers[l][level], color ? 'rgb' : 'rgba'));
      names.push(name);
    }
    const codec = color ? ['--encode', 'basis-lz', '--clevel', '2', '--qlevel', '255', '--max-endpoints', '16128', '--max-selectors', '16128']
      : ['--encode', 'uastc', '--uastc-quality', '1', '--uastc-rdo', '--uastc-rdo-l', '1.0', '--zstd', '18'];
    execFileSync(KTX, ['create', '--format', color ? 'R8G8B8_SRGB' : 'R8G8B8A8_UNORM',
      '--assign-tf', color ? 'srgb' : 'linear', '--assign-primaries', color ? 'bt709' : 'none',
      '--assign-texcoord-origin', 'top-left', '--levels', String(layers[0].length), '--layers', String(layers.length),
      ...codec, ...names, 'out.ktx2'], { cwd: dir, stdio: 'inherit' });
    publish(`forest/${id}`, 'textures/forest', id, '.ktx2', readFileSync(join(dir, 'out.ktx2')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const levels = (size: number) => Math.log2(size) + 1;
function dump(name: string, bitmap: Image, format: 'rgb' | 'rgba' = 'rgb') {
  if (preview) { mkdirSync(preview, { recursive: true }); writeFileSync(join(preview, `${name}.png`), png(bitmap, format)); }
}

// --- Tiling surfaces -------------------------------------------------------------------------------------------
interface Surface { id: string; mean: Rgb; tint: number; ao: number; crop?: string; flatten?: number }

/** Low-frequency light left in a scan reads as a repeating blotch. Divide most of it out on a wrapped 32² grid. */
function flatten(bitmap: Image, amount: number) {
  const n = 32, step = bitmap.width / n, grid = new Float32Array(n * n);
  for (let y = 0; y < bitmap.height; y += 2) for (let x = 0; x < bitmap.width; x += 2) {
    const o = (y * bitmap.width + x) * 4, p = bitmap.pixels;
    grid[Math.floor(y / step) * n + Math.floor(x / step)] += 0.2126 * linear(p[o] / 255) + 0.7152 * linear(p[o + 1] / 255) + 0.0722 * linear(p[o + 2] / 255);
  }
  const blur = new Float32Array(n * n);
  let mean = 0;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    let sum = 0, weight = 0;
    for (let j = -4; j <= 4; j++) for (let i = -4; i <= 4; i++) {
      const w = Math.exp(-(i * i + j * j) / 8);
      sum += w * grid[((y + j + n) % n) * n + (x + i + n) % n]; weight += w;
    }
    blur[y * n + x] = sum / weight; mean += sum / weight / (n * n);
  }
  return (x: number, y: number) => {
    const u = x / step - 0.5 + n, v = y / step - 0.5 + n, a = Math.floor(u), b = Math.floor(v);
    const at = (i: number, j: number) => blur[(j % n) * n + i % n];
    const l = mix(mix(at(a, b), at(a + 1, b), u - a), mix(at(a, b + 1), at(a + 1, b + 1), u - a), v - b);
    return (mean / Math.max(l, 1e-5)) ** amount;
  };
}

function surface({ id, mean, tint, ao: cavity, crop = '', flatten: amount = 0.75 }: Surface) {
  const color = read(find(id, 'Diffuse'), COLOR, COLOR, crop);
  const ao = read(find(id, 'AO', 'Rough'), COLOR, COLOR, crop), gain = flatten(color, amount);
  const hasAO = readdirSync(join(SRC, id)).some(f => f.startsWith('AO.'));
  const p = color.pixels, sum = [0, 0, 0];
  for (let o = 0; o < p.length; o += 4) for (let c = 0; c < 3; c++) sum[c] += linear(p[o + c] / 255);
  const n = p.length / 4;
  // Match luminance fully and hue partly: a scan keeps its own variety and still sits in the Kibale palette.
  const own = sum.map(v => v / n), luma = (v: readonly number[]) => 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
  const level = luma(mean) / luma(own), scale = own.map((v, c) => mix(level, mean[c] / v, tint));
  for (let y = 0; y < COLOR; y++) for (let x = 0; x < COLOR; x++) {
    const o = (y * COLOR + x) * 4, shade = gain(x, y) * (hasAO ? mix(1, ao.pixels[o] / 255, cavity) : 1);
    for (let c = 0; c < 3; c++) p[o + c] = byte(srgb(clamp(linear(p[o + c] / 255) * scale[c] * shade)));
    p[o + 3] = 255;
  }
  const normal = read(find(id, 'nor_gl'), DATA, DATA, crop), height = read(find(id, 'Displacement'), DATA, DATA, crop);
  const rough = read(find(id, 'Rough'), DATA, DATA, crop), data = image(DATA);
  const histogram = new Uint32Array(256);
  for (let o = 0; o < height.pixels.length; o += 4) histogram[height.pixels[o]]++;
  const at = (q: number) => { let k = 0, s = 0; while (k < 255 && (s += histogram[k]) < q * DATA * DATA) k++; return k; };
  const lo = at(0.005), hi = Math.max(at(0.995), lo + 1);
  for (let o = 0; o < data.pixels.length; o += 4) {
    data.pixels[o] = normal.pixels[o]; data.pixels[o + 1] = normal.pixels[o + 1];
    data.pixels[o + 2] = byte((height.pixels[o] - lo) / (hi - lo));
    data.pixels[o + 3] = rough.pixels[o];
  }
  dump(`surface-${id}`, color);
  return { color: mipChain(color, 'AH', levels(COLOR)), data: mipChain(data, 'NT', levels(DATA)) };
}

// Order matches the seven ground roles and four wood roles the shader already blends.
const ground: Surface[] = [
  { id: 'dry_decay_leaves', mean: [0.150, 0.098, 0.056], tint: 0.55, ao: 0.7 },
  { id: 'mud_forest', mean: [0.088, 0.064, 0.042], tint: 0.6, ao: 0.6 },
  { id: 'red_laterite_soil_stones', mean: [0.225, 0.118, 0.070], tint: 0.8, ao: 0.6 },
  { id: 'forest_leaves_02', mean: [0.098, 0.112, 0.040], tint: 0.45, ao: 0.6 },
  { id: 'brown_mud_leaves_01', mean: [0.098, 0.068, 0.044], tint: 0.8, ao: 0.6 },
  { id: 'river_small_rocks', mean: [0.170, 0.150, 0.118], tint: 0.6, ao: 0.7 },
  { id: 'forest_leaves_03', mean: [0.112, 0.082, 0.052], tint: 0.7, ao: 0.7 },
];
const wood: Surface[] = [
  { id: 'chinese_hackberry_bark', mean: [0.235, 0.215, 0.172], tint: 0.6, ao: 0.5, crop: 'crop=iw:iw:0:0' },
  { id: 'jolcham_oak_bark_01', mean: [0.150, 0.122, 0.086], tint: 0.55, ao: 0.6, crop: 'crop=iw:iw:0:0' },
  { id: 'moss_wood', mean: [0.100, 0.088, 0.050], tint: 0.5, ao: 0.6 },
  { id: 'mossy_rock', mean: [0.165, 0.160, 0.122], tint: 0.45, ao: 0.5 },
];

// --- Foliage ---------------------------------------------------------------------------------------------------
interface Leaf { color: Image; normal: Image; pivot: number }

/** Colour in transparent texels is what a lower mip bleeds into the edge. Grow the leaf outward, then use its mean. */
function dilate(color: Image, alpha: (i: number) => number) {
  const { width: w, height: h, pixels: p } = color, n = w * h;
  let filled = new Uint8Array(n), sum = [0, 0, 0], count = 0;
  for (let i = 0; i < n; i++) if (alpha(i) > 96) { filled[i] = 1; count++; for (let c = 0; c < 3; c++) sum[c] += p[i * 4 + c]; }
  for (let pass = 0; pass < 12; pass++) {
    const next = filled.slice();
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (filled[i]) continue;
      let k = 0, r = 0, g = 0, b = 0;
      for (const j of [i - 1, i + 1, i - w, i + w]) if (filled[j]) { k++; r += p[j * 4]; g += p[j * 4 + 1]; b += p[j * 4 + 2]; }
      if (k) { p[i * 4] = r / k; p[i * 4 + 1] = g / k; p[i * 4 + 2] = b / k; next[i] = 1; }
    }
    filled = next;
  }
  for (let i = 0; i < n; i++) if (!filled[i]) for (let c = 0; c < 3; c++) p[i * 4 + c] = sum[c] / Math.max(1, count);
}

/** Cuts a leaf sheet into single upright leaves, found as connected opaque regions. */
function leaves(set: string, turn = 0): Leaf[] {
  const dir = `${set}/x`, size = 2048, read2 = (n: string) => read(join(SRC, dir, `${set}_2K-PNG_${n}.png`), size);
  const color = read2('Color'), opacity = read2('Opacity'), normal = read2('NormalGL');
  const n = 256, step = size / n, label = new Int32Array(n * n).fill(-1), boxes: number[][] = [];
  const solid = (x: number, y: number) => opacity.pixels[((y * step + step / 2) * size + x * step + step / 2) * 4] > 100;
  for (let s = 0; s < n * n; s++) {
    if (label[s] >= 0 || !solid(s % n, Math.floor(s / n))) continue;
    const box = [n, n, 0, 0, 0], stack = [s];
    label[s] = boxes.length;
    while (stack.length) {
      const i = stack.pop()!, x = i % n, y = Math.floor(i / n);
      box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y); box[4]++;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
        const u = x + a, v = y + b, j = v * n + u;
        if (u >= 0 && v >= 0 && u < n && v < n && label[j] < 0 && solid(u, v)) { label[j] = boxes.length; stack.push(j); }
      }
    }
    boxes.push(box);
  }
  return boxes.flatMap((box, id) => {
    if (box[4] < 250) return [];
    let x0 = Math.max(0, box[0] - 1) * step, y0 = Math.max(0, box[1] - 1) * step;
    const w = Math.min(size, (box[2] + 2) * step) - x0, h = Math.min(size, (box[3] + 2) * step) - y0;
    const flip = turn !== 0, out = image(flip ? h : w, flip ? w : h), nrm = image(out.width, out.height);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = ((y0 + y) * size + x0 + x) * 4;
      const near = label[Math.floor((y0 + y) / step) * n + Math.floor((x0 + x) / step)];
      // Rotate a leaf that lies along X so that its stalk is at the bottom.
      const u = turn === 1 ? h - 1 - y : turn === -1 ? y : x, v = turn === 1 ? x : turn === -1 ? w - 1 - x : y;
      const o = (v * out.width + u) * 4;
      out.pixels.set(color.pixels.subarray(i, i + 3), o);
      out.pixels[o + 3] = near === id || near < 0 ? opacity.pixels[i] : 0;
      const nx = normal.pixels[i], ny = normal.pixels[i + 1];
      nrm.pixels[o] = turn === 1 ? 255 - ny : turn === -1 ? ny : nx;
      nrm.pixels[o + 1] = turn === 1 ? nx : turn === -1 ? 255 - nx : ny;
      nrm.pixels[o + 2] = 255; nrm.pixels[o + 3] = 255;
    }
    dilate(out, k => out.pixels[k * 4 + 3]);
    let foot = 0, k = 0;
    for (let y = Math.floor(out.height * 0.96); y < out.height; y++) for (let x = 0; x < out.width; x++) {
      const a = out.pixels[(y * out.width + x) * 4 + 3]; if (a > 128) { foot += x; k++; }
    }
    return [{ color: out, normal: nrm, pivot: k ? foot / k / out.width : 0.5 }];
  });
}

/** The smallest mip that still has 1.4 texels per output pixel. */
const pyramids = new WeakMap<Leaf, Leaf[]>();
function shrink(leaf: Leaf, height: number): Leaf {
  let chain = pyramids.get(leaf);
  if (!chain) pyramids.set(leaf, chain = [leaf]);
  let k = 0;
  while (chain[k].color.height > height * 2.8) {
    const { color, normal, pivot } = chain[k++];
    chain[k] ??= { color: downsample(color, 'AC'), normal: downsample(normal, 'NR'), pivot };
  }
  return chain[k];
}

interface Canvas { color: Image; normal: Float32Array; thick: Float32Array; cover: Float32Array }
function canvas(size: number): Canvas {
  return { color: image(size), normal: new Float32Array(size * size * 2), thick: new Float32Array(size * size), cover: new Float32Array(size * size) };
}
function sample(b: Image, u: number, v: number, out: number[]) {
  const x = clamp(u * b.width - 0.5, 0, b.width - 1.001), y = clamp(v * b.height - 0.5, 0, b.height - 1.001);
  const i = Math.floor(x), j = Math.floor(y), s = x - i, t = y - j, w = b.width;
  for (let c = 0; c < 4; c++) {
    const at = (dx: number, dy: number) => b.pixels[(Math.min(b.height - 1, j + dy) * w + Math.min(w - 1, i + dx)) * 4 + c];
    out[c] = mix(mix(at(0, 0), at(1, 0), s), mix(at(0, 1), at(1, 1), s), t);
  }
}
interface Stamp { x: number; y: number; angle: number; length: number; squash: number; roll: number; shade: number; tint: Rgb; leaf: Leaf }
const tapC = [0, 0, 0, 0], tapN = [0, 0, 0, 0];
/** Paints one leaf. `angle` turns its axis from up, `squash` foreshortens its width and tilts its normal to match. */
function stampLeaf(to: Canvas, s: Stamp) {
  const size = to.color.width, leaf = shrink(s.leaf, s.length), aspect = leaf.color.width / leaf.color.height;
  const width = s.length * aspect * s.squash, ca = Math.cos(s.angle), sa = Math.sin(s.angle), reach = Math.hypot(s.length, width);
  const tilt = Math.sqrt(1 - s.squash * s.squash) * Math.sign(s.roll || 1);
  for (let py = Math.max(0, Math.floor(s.y - reach)); py < Math.min(size, s.y + reach); py++) {
    for (let px = Math.max(0, Math.floor(s.x - reach)); px < Math.min(size, s.x + reach); px++) {
      const dx = px + 0.5 - s.x, dy = py + 0.5 - s.y;
      const along = dx * sa - dy * ca, across = dx * ca + dy * sa;
      const u = across / width + leaf.pivot, v = 1 - along / s.length;
      if (u <= 0 || u >= 1 || v <= 0 || v >= 1) continue;
      sample(leaf.color, u, v, tapC);
      const a = tapC[3] / 255;
      if (a < 0.02) continue;
      sample(leaf.normal, u, v, tapN);
      const i = py * size + px, o = i * 4, p = to.color.pixels;
      let nx = (tapN[0] / 127.5 - 1) * 0.9 + tilt * 0.8, ny = (tapN[1] / 127.5 - 1) * 0.9;
      const l = Math.hypot(nx, ny, 1); nx /= l; ny /= l;
      // The midrib side facing away from the viewer is darker, and each leaf shades what is under it.
      const lit = s.shade * (1 - 0.18 * Math.max(0, across / width * s.roll));
      for (let c = 0; c < 3; c++) p[o + c] = byte(srgb(mix(linear(p[o + c] / 255), clamp(linear(tapC[c] / 255) * s.tint[c] * lit), a)));
      to.normal[i * 2] = mix(to.normal[i * 2], nx * ca - ny * sa * -1, a);
      to.normal[i * 2 + 1] = mix(to.normal[i * 2 + 1], ny * ca - nx * sa, a);
      const light = 0.2126 * tapC[0] + 0.7152 * tapC[1] + 0.0722 * tapC[2];
      to.thick[i] = mix(to.thick[i], clamp(0.62 - (light - 100) / 260), a);
      to.cover[i] = to.cover[i] + (1 - to.cover[i]) * a;
    }
  }
}
function stroke(to: Canvas, x0: number, y0: number, x1: number, y1: number, r0: number, r1: number, rgb: Rgb) {
  const size = to.color.width, dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy || 1, r = Math.max(r0, r1) + 1;
  for (let py = Math.max(0, Math.floor(Math.min(y0, y1) - r)); py < Math.min(size, Math.max(y0, y1) + r); py++) {
    for (let px = Math.max(0, Math.floor(Math.min(x0, x1) - r)); px < Math.min(size, Math.max(x0, x1) + r); px++) {
      const t = clamp(((px + 0.5 - x0) * dx + (py + 0.5 - y0) * dy) / l2), rad = mix(r0, r1, t);
      const ex = px + 0.5 - x0 - dx * t, ey = py + 0.5 - y0 - dy * t, d = Math.hypot(ex, ey), a = clamp(rad + 0.5 - d);
      if (a <= 0) continue;
      const i = py * size + px, side = clamp(d / rad) * Math.sign(ex * dy - ey * dx);
      for (let c = 0; c < 3; c++) to.color.pixels[i * 4 + c] = mix(to.color.pixels[i * 4 + c], 255 * srgb(rgb[c] * (1 - 0.35 * Math.abs(side))), a);
      const k = Math.sqrt(l2);
      to.normal[i * 2] = mix(to.normal[i * 2], side * 0.8 * dy / k, a); to.normal[i * 2 + 1] = mix(to.normal[i * 2 + 1], side * 0.8 * dx / k, a);
      to.thick[i] = mix(to.thick[i], 1, a); to.cover[i] = to.cover[i] + (1 - to.cover[i]) * a;
    }
  }
}

interface SprayStyle { set: Leaf[]; leaf: number; gap: number; laterals: number; spread: number; tint: Rgb; droop: number }
/** One flat spray: a leader, alternating laterals and their twigs, with leaves in two ranks along each of them. */
function spray(size: number, seed: number, style: SprayStyle): Canvas {
  const out = canvas(size), r = seeded(seed), stamps: (Stamp & { depth: number })[] = [], wood: [number, number, number, number, number, number, number][] = [];
  const twig = (x: number, y: number, angle: number, length: number, radius: number, order: number, bend: number) => {
    const steps = Math.max(3, Math.round(length / (size * 0.03))), seg = length / steps;
    let side = r() < 0.5 ? 1 : -1, next = style.gap * (order === 0 ? 3 : 0.7), walked = 0, lateral = 0;
    for (let i = 0; i < steps; i++) {
      const nx = x + Math.sin(angle) * seg, ny = y - Math.cos(angle) * seg, t = i / steps;
      wood.push([x, y, nx, ny, radius * (1 - 0.75 * t), radius * (1 - 0.75 * (t + 1 / steps)), order]);
      walked += seg;
      while (next <= walked) {
        const f = 1 - (walked - next) / seg, lx = mix(x, nx, f), ly = mix(y, ny, f), tip = next / length;
        if (order < 2 && tip > (order ? 0.18 : 0.08) && lateral < next) {
          const reach = order === 0 ? size * style.spread * (0.5 + 0.5 * Math.sin(Math.PI * clamp(0.18 + 0.72 * tip))) * (1 - 0.55 * tip) : length * (0.5 - 0.28 * tip);
          if (reach > style.leaf * 1.3) twig(lx, ly, angle + side * (0.62 + 0.42 * r()) * (1 - 0.25 * tip), reach * (0.8 + 0.4 * r()), radius * 0.55, order + 1, side * -0.35);
          lateral = next + (order === 0 ? length / style.laterals : style.gap * 2.1);
        }
        if (order > 0 || tip > 0.5) {
          const squash = 0.42 + 0.55 * Math.sqrt(r()), depth = r() + order * 0.25;
          const v = 0.78 + 0.44 * r(), warm = (r() - 0.5) * 0.24;
          stamps.push({ x: lx, y: ly, angle: angle + side * (0.55 + 0.6 * r()), length: style.leaf * (0.68 + 0.5 * r()), squash, roll: r() < 0.5 ? -1 : 1,
            shade: mix(0.42, 1.06, clamp(depth / 1.45)), tint: [style.tint[0] * v * (1 + warm), style.tint[1] * v, style.tint[2] * v * (1 - warm)],
            leaf: style.set[Math.floor(r() * style.set.length)], depth });
        }
        side = -side; next += style.gap * (0.75 + 0.5 * r());
      }
      x = nx; y = ny; angle += bend / steps + (r() - 0.5) * 0.10;
    }
    stamps.push({ x, y, angle, length: style.leaf * 0.95, squash: 0.8, roll: 1, shade: 1.05, tint: style.tint, leaf: style.set[Math.floor(r() * style.set.length)], depth: 1.4 });
  };
  twig(size * 0.5, size * 0.985, (r() - 0.5) * 0.1, size * 0.86, size * 0.0075, 0, (r() - 0.5) * 0.25);
  stamps.sort((a, b) => a.depth - b.depth);
  const half = Math.floor(stamps.length * 0.45);
  for (const s of stamps.slice(0, half)) stampLeaf(out, s);
  for (const [a, b, c, d, r0, r1, order] of wood) stroke(out, a, b, c, d, Math.max(0.9, r0), Math.max(0.8, r1), order ? [0.13, 0.12, 0.05] : [0.12, 0.09, 0.055]);
  for (const s of stamps.slice(half)) stampLeaf(out, s);
  console.log(`spray ${seed}: ${stamps.length} leaves`);
  return out;
}

function blit(to: Canvas, from: Canvas, x0: number, y0: number) {
  const n = from.color.width, w = to.color.width;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const a = y * n + x, b = (y0 + y) * w + x0 + x;
    to.color.pixels.set(from.color.pixels.subarray(a * 4, a * 4 + 4), b * 4);
    to.normal[b * 2] = from.normal[a * 2]; to.normal[b * 2 + 1] = from.normal[a * 2 + 1];
    to.thick[b] = from.thick[a]; to.cover[b] = from.cover[a];
  }
}
/** Colour at full size, and normal XY, thickness and coverage at half size with coverage held through the mips. */
function foliageLayer(name: string, c: Canvas, grid: [number, number], bleed = true) {
  if (bleed) dilate(c.color, i => c.cover[i] * 255);
  for (let i = 3; i < c.color.pixels.length; i += 4) c.color.pixels[i] = 255;
  const data = image(DATA);
  for (let y = 0; y < DATA; y++) for (let x = 0; x < DATA; x++) {
    let nx = 0, ny = 0, thick = 0, cover = 0, w = 0;
    for (const i of [0, 1, COLOR, COLOR + 1]) {
      const k = y * 2 * COLOR + x * 2 + i, a = c.cover[k] + 1e-3;
      nx += c.normal[k * 2] * a; ny += c.normal[k * 2 + 1] * a; thick += c.thick[k] * a; cover += c.cover[k]; w += a;
    }
    const o = (y * DATA + x) * 4;
    data.pixels[o] = byte(0.5 + 0.5 * nx / w); data.pixels[o + 1] = byte(0.5 + 0.5 * ny / w);
    data.pixels[o + 2] = byte(thick / w); data.pixels[o + 3] = byte(cover / 4);
  }
  dump(`foliage-${name}`, c.color);
  const chain = [data];
  while (chain.length < levels(DATA)) {
    const from = chain[chain.length - 1], next = downsample(from, 'ND');
    coverageAtCutoff(next, from, ...grid);
    chain.push(next);
  }
  if (preview) {
    const view = image(DATA), half = downsample(c.color, 'AH');
    for (let o = 0; o < view.pixels.length; o += 4) { const a = data.pixels[o + 3] > 127 ? 1 : 0; for (let k = 0; k < 3; k++) view.pixels[o + k] = a ? half.pixels[o + k] : 190; view.pixels[o + 3] = 255; }
    dump(`cut-${name}`, view);
  }
  return { color: mipChain(c.color, 'AH', levels(COLOR)), data: chain };
}
function plantLayer(id: string, prefix = '', gain: Rgb = [1, 1, 1], plain = 0) {
  const dir = `${id}/textures`, c = canvas(COLOR);
  const color = read(find(dir, `${id}_${prefix}diff_2k`), COLOR), alpha = read(find(dir, `${prefix}alpha`), COLOR);
  const normal = read(find(dir, `${id}_${prefix}nor_gl_2k`), COLOR);
  let mean = 0, count = 0;
  for (let i = 0; i < COLOR * COLOR; i++) if (alpha.pixels[i * 4] > 128) { mean += color.pixels[i * 4 + 1]; count++; }
  mean /= count;
  if (plain) {
    // The ornamental stripes are not a Kibale leaf. Pull each texel toward its neighbourhood, keep the fine veins.
    dilate(color, i => alpha.pixels[i * 4]);
    let wide = color;
    for (let k = 0; k < 5; k++) wide = downsample(wide, 'AH');
    const tap = [0, 0, 0, 0];
    for (let y = 0; y < COLOR; y++) for (let x = 0; x < COLOR; x++) {
      sample(wide, (x + 0.5) / COLOR, (y + 0.5) / COLOR, tap);
      for (let k = 0; k < 3; k++) { const o = (y * COLOR + x) * 4 + k; color.pixels[o] = byte(mix(color.pixels[o], tap[k], plain) / 255); }
    }
  }
  for (let i = 0; i < COLOR * COLOR; i++) {
    for (let k = 0; k < 3; k++) c.color.pixels[i * 4 + k] = byte(srgb(clamp(linear(color.pixels[i * 4 + k] / 255) * gain[k])));
    c.normal[i * 2] = normal.pixels[i * 4] / 127.5 - 1; c.normal[i * 2 + 1] = normal.pixels[i * 4 + 1] / 127.5 - 1;
    c.thick[i] = clamp(0.55 - (color.pixels[i * 4 + 1] - mean) / 180); c.cover[i] = alpha.pixels[i * 4] / 255;
  }
  return foliageLayer(id, c, [4, 4]);
}

const plants = ['fern_02', 'calathea_orbifolia_01', 'anthurium_botany_01', 'pachira_aquatica_01', 'weed_plant_02', 'nettle_plant'];
export const SPRAY_LAYER = 6, LITTER_LAYER = 7, LITTER_GRID = 4, BARK_CELL = 15;

function foliage() {
  const layers = [
    plantLayer(plants[0], '', [1.0, 1.0, 0.95]), plantLayer(plants[1], '', [1.15, 1.25, 0.95], 0.72), plantLayer(plants[2], '', [1.35, 1.2, 1.1]),
    plantLayer(plants[3], 'leaves_', [1.2, 1.12, 1.05]), plantLayer(plants[4]), plantLayer(plants[5]),
  ];
  const obovate = leaves('LeafSet022'), glossy = leaves('LeafSet001'), oval = leaves('LeafSet009'), beech = leaves('LeafSet024');
  const blade = leaves('LeafSet013'), hazel = leaves('LeafSet005');
  console.log('leaves', obovate.length, glossy.length, oval.length, beech.length, blade.length, hazel.length);
  const sheet = canvas(COLOR), cell = COLOR / 2;
  // Two sprays per architecture: broad fig-like foliage, then the finer dark foliage of the midstory.
  const fig: SprayStyle = { set: [...obovate, ...glossy], leaf: 84, gap: 36, laterals: 9, spread: 0.66, tint: [0.66, 0.74, 0.50], droop: 0 };
  const fine: SprayStyle = { set: [...glossy, ...beech], leaf: 64, gap: 29, laterals: 10, spread: 0.66, tint: [0.68, 0.76, 0.46], droop: 0 };
  blit(sheet, spray(cell, 101, fig), 0, 0); blit(sheet, spray(cell, 102, fig), 0, cell);
  blit(sheet, spray(cell, 203, fine), cell, 0); blit(sheet, spray(cell, 204, fine), cell, cell);
  layers.push(foliageLayer('sprays', sheet, [2, 2]));

  // Dead leaves keep the scan's veins and holes. Only the pigment changes: green light becomes tannin brown.
  const dead = canvas(COLOR), tile = COLOR / LITTER_GRID, r = seeded(77);
  const pool = [obovate, glossy, oval, blade, beech, hazel];
  const browns: Rgb[] = [[0.30, 0.17, 0.075], [0.21, 0.105, 0.045], [0.38, 0.25, 0.12], [0.14, 0.08, 0.045], [0.30, 0.13, 0.05], [0.27, 0.22, 0.09]];
  for (let k = 0; k < LITTER_GRID ** 2; k++) {
    const cellCanvas = canvas(tile);
    if (k === BARK_CELL) {
      const bark = read(join(SRC, 'pachira_aquatica_01/textures/pachira_aquatica_01_bark_diff_2k.jpg'), tile);
      cellCanvas.color.pixels.set(bark.pixels); cellCanvas.cover.fill(1); cellCanvas.thick.fill(1);
    } else {
      const set = pool[k % pool.length], source = set[Math.floor(r() * set.length)], rgb = browns[Math.floor(r() * browns.length)];
      const copy = { width: source.color.width, height: source.color.height, pixels: source.color.pixels.slice() };
      let mean = 0, n = 0;
      for (let o = 0; o < copy.pixels.length; o += 4) if (copy.pixels[o + 3] > 128) { mean += linear(copy.pixels[o + 1] / 255); n++; }
      for (let o = 0; o < copy.pixels.length; o += 4) {
        const light = (linear(copy.pixels[o + 1] / 255) / (mean / n)) ** 1.35;
        for (let c = 0; c < 3; c++) copy.pixels[o + c] = byte(srgb(clamp(rgb[c] * light)));
      }
      const fit = Math.min(tile * 0.94, tile * 0.94 * copy.height / copy.width);
      stampLeaf(cellCanvas, { x: tile * (0.5 + (source.pivot - 0.5) * fit * copy.width / copy.height / tile), y: tile / 2 + fit / 2, angle: 0, length: fit, squash: 1, roll: 0, shade: 1, tint: [1, 1, 1],
        leaf: { color: copy, normal: source.normal, pivot: source.pivot } });
    }
    dilate(cellCanvas.color, i => cellCanvas.cover[i] * 255);
    blit(dead, cellCanvas, (k % LITTER_GRID) * tile, Math.floor(k / LITTER_GRID) * tile);
  }
  layers.push(foliageLayer('litter', dead, [LITTER_GRID, LITTER_GRID], false));
  pack('foliage_2k_c', layers.map(l => l.color), true);
  pack('foliage_1k_nta', layers.map(l => l.data), false);
}

// --- Plant meshes ----------------------------------------------------------------------------------------------
const LODS = [1100, 300, 84];
interface Variant { species: number; tris: number[] }
async function plantMeshes() {
  await MeshoptSimplifier.ready;
  const chunks: Buffer[] = [], table: object[] = [];
  let at = 0;
  const put = (data: ArrayBufferView) => {
    const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength), pad = (4 - bytes.length % 4) % 4, offset = at;
    chunks.push(bytes, Buffer.alloc(pad)); at += bytes.length + pad;
    return offset;
  };
  for (const [species, id] of plants.entries()) {
    const gltf = JSON.parse(readFileSync(join(SRC, id, `${id}.gltf`), 'utf8')), bin = readFileSync(join(SRC, id, gltf.buffers[0].uri));
    const accessor = (k: number) => {
      const a = gltf.accessors[k], v = gltf.bufferViews[a.bufferView], start = (v.byteOffset ?? 0) + (a.byteOffset ?? 0);
      const width = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[a.type as 'VEC3'], raw = bin.buffer.slice(bin.byteOffset + start, bin.byteOffset + start + a.count * width * (a.componentType === 5126 || a.componentType === 5125 ? 4 : 2));
      return { count: a.count as number, data: a.componentType === 5126 ? new Float32Array(raw) : a.componentType === 5125 ? new Uint32Array(raw) : new Uint16Array(raw) };
    };
    // Bark and leaves of one plant are separate nodes that share the variant letter at the end of the name.
    const groups = new Map<string, number[]>();
    for (const [i, node] of gltf.nodes.entries()) if (node.mesh !== undefined) {
      const key = node.name.replace(/_LOD0$/, '').replace(/_(bark|leaves)_/, '_');
      groups.set(key, [...groups.get(key) ?? [], i]);
    }
    for (const [name, nodes] of groups) {
      const position: number[] = [], normal: number[] = [], uv: number[] = [], layer: number[] = [], index: number[] = [];
      for (const k of nodes) for (const prim of gltf.meshes[gltf.nodes[k].mesh].primitives) {
        const p = accessor(prim.attributes.POSITION), n = accessor(prim.attributes.NORMAL), t = accessor(prim.attributes.TEXCOORD_0), base = position.length / 3;
        const bark = /bark/.test(gltf.materials[prim.material].name);
        for (const v of p.data) position.push(v);
        for (const v of n.data) normal.push(v);
        for (let i = 0; i < t.count; i++) {
          const wrap = (x: number) => x - Math.floor(x);
          if (bark) uv.push((BARK_CELL % LITTER_GRID + 0.04 + 0.92 * wrap(t.data[i * 2])) / LITTER_GRID, (Math.floor(BARK_CELL / LITTER_GRID) + 0.04 + 0.92 * wrap(t.data[i * 2 + 1])) / LITTER_GRID);
          else uv.push(clamp(t.data[i * 2]), clamp(t.data[i * 2 + 1]));
          layer.push(bark ? LITTER_LAYER : species);
        }
        for (const v of accessor(prim.indices).data) index.push(base + v);
      }
      const verts = position.length / 3, pos = new Float32Array(position), attrs = new Float32Array(verts * 5);
      for (let i = 0; i < verts; i++) attrs.set([normal[i * 3], normal[i * 3 + 1], normal[i * 3 + 2], uv[i * 2] * 8, uv[i * 2 + 1] * 8], i * 5);
      const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
      for (let i = 0; i < verts; i++) for (let c = 0; c < 3; c++) { box[c] = Math.min(box[c], pos[i * 3 + c]); box[c + 3] = Math.max(box[c + 3], pos[i * 3 + c]); }
      let nearer: Uint32Array = new Uint32Array(index);
      const lods = LODS.map(target => {
        let out: Uint32Array = new Uint32Array(index);
        if (out.length > target * 3) {
          const full = out, reduce = (flags: ('Prune')[]) =>
            (MeshoptSimplifier.simplifyWithAttributes(full.slice(), pos, 3, attrs, 5, [0.25, 0.25, 0.25, 0.4, 0.4], null, target * 3, 0.6, flags) as [Uint32Array, number])[0];
          out = reduce(['Prune']);
          // Pruning can drop every leaf of a small plant. Keep them all when it does,
          // and never let a farther LOD cost more than the nearer one.
          if (out.length < target * 1.5) out = reduce([]);
          if (out.length > nearer.length) out = nearer.slice();
        }
        nearer = out;
        const [remap, unique] = MeshoptSimplifier.compactMesh(out) as [Uint32Array, number];
        const P = new Float32Array(unique * 3), N = new Int8Array(unique * 4), T = new Uint16Array(unique * 2), L = new Uint8Array(unique * 4);
        for (let i = 0; i < verts; i++) {
          const k = remap[i];
          if (k === undefined || k === 0xffffffff) continue;
          P.set(pos.subarray(i * 3, i * 3 + 3), k * 3);
          for (let c = 0; c < 3; c++) N[k * 4 + c] = Math.round(127 * clamp(normal[i * 3 + c], -1, 1));
          T[k * 2] = Math.round(65535 * uv[i * 2]); T[k * 2 + 1] = Math.round(65535 * uv[i * 2 + 1]);
          L[k * 4] = layer[i];
        }
        return { vertices: unique, triangles: out.length / 3, position: put(P), normal: put(N), uv: put(T), layer: put(L), index: put(new Uint16Array(out)) };
      });
      console.log(name, index.length / 3, '->', lods.map(l => l.triangles).join('/'));
      table.push({ species: id, name, box: box.map(v => +v.toFixed(4)), lods });
    }
  }
  const header = Buffer.from(JSON.stringify({ version: 1, variants: table })), pad = (4 - (header.length + 4) % 4) % 4, size = Buffer.alloc(4);
  size.writeUInt32LE(header.length + pad);
  publish('forest/plants', 'models/forest', 'plants', '.bin', Buffer.concat([size, header, Buffer.alloc(pad, 32), ...chunks]));
}

for (const [name, list] of [['ground', ground], ['wood', wood]] as const) if (only.includes(name)) {
  const baked = list.map(surface);
  pack(`${name}_2k_c`, baked.map(b => b.color), true);
  pack(`${name}_1k_nhr`, baked.map(b => b.data), false);
}
if (only.includes('foliage')) foliage();
if (only.includes('plants')) await plantMeshes();
const manifest = arg('--record', '');
if (manifest) {
  const previous = existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : {};
  writeFileSync(manifest, JSON.stringify({ ...previous, ...published }, null, 2) + '\n');
}
