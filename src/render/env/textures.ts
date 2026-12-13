import * as THREE from 'three';
import { simplex4d } from 'math/noise';
import { rng } from './shared';

// Procedural textures drawn once at startup. No image assets ship with the
// app, so leaves, bark and forest-floor litter are painted on canvases and
// converted to mipmapped textures with colour bled into transparent texels
// (otherwise mips darken every leaf edge).

type Ctx = CanvasRenderingContext2D;

function canvas(w: number, h: number): [HTMLCanvasElement, Ctx] {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return [c, c.getContext('2d', { willReadFrequently: true })!];
}

const linear = Float32Array.from({ length: 256 }, (_, i) => new THREE.Color().setRGB(i/255, 0, 0, THREE.SRGBColorSpace).r);
const srgb = Uint8Array.from({ length: 4097 }, (_, i) => Math.round(new THREE.Color(i/4096, 0, 0).convertLinearToSRGB().r * 255));

/** Box-filter in linear light. Treat alpha as area, carrying the two
 * discarded bits to the next texel in the same cell. Stop before the
 * petiole margins disappear and neighbouring cells start to bleed. */
export function leafMips(data: Uint8Array, width: number) {
  const levels = [{ data, width, height: width }];
  while (width > 64) {
    const size = width / 2, cell = size / 2;
    const next = new Uint8Array(size * size * 4);
    for (let cy = 0; cy < size; cy += cell) for (let cx = 0; cx < size; cx += cell) {
      let remainder = 2;
      for (let y = cy; y < cy + cell; y++) for (let x = cx; x < cx + cell; x++) {
        const dst = (y * size + x) * 4, a = (y * width + x) * 8, b = a + width * 4;
        for (let c = 0; c < 3; c++) {
          const sum = linear[data[a+c]] + linear[data[a+4+c]] + linear[data[b+c]] + linear[data[b+4+c]];
          next[dst+c] = srgb[Math.round(sum * 1024)];
        }
        const alpha = data[a+3] + data[a+7] + data[b+3] + data[b+7] + remainder;
        next[dst+3] = alpha >> 2;
        remainder = alpha & 3;
      }
    }
    data = next; width = size;
    levels.push({ data, width, height: width });
  }
  return levels;
}

/** Support lines around the sparse shoot in cell 1. Each nonzero texel
 * contributes its entire bilinear footprint, including at the coarsest
 * level. Interpolating two consecutive levels cannot escape this hull. */
export function shootHull(atlas: THREE.Texture): [number, number][] | undefined {
  let left = 1, right = 1, cutL = 1, cutR = 1, top = 0;
  for (const mip of atlas.mipmaps) {
    if (!('data' in mip) || !(mip.data instanceof Uint8Array)) return;
    const n = mip.width / 2;
    let alpha = 0;
    for (let y = 0; y < n; y++) {
      let lo = n, hi = -1;
      for (let x = 0; x < n; x++) {
        const a = mip.data[4 * ((n+y)*mip.width + n+x) + 3];
        if (a) { alpha += a; lo = Math.min(lo,x); hi = x; }
      }
      if (hi < lo) continue;
      const u = (lo - 0.5) / n, r = (n - hi - 1.5) / n, v = (y - 0.5) / n;
      left = Math.min(left, u); right = Math.min(right, r); top = Math.max(top, (y + 1.5) / n);
      cutL = Math.min(cutL, u + v); cutR = Math.min(cutR, r + v);
    }
    if (alpha > 0.3 * 255 * n * n) return;
  }
  left = Math.max(0, left); right = Math.max(0, right); top = Math.min(1, top);
  const a = cutL - left, b = cutR - right;
  if (a <= 0 || b <= 0 || a >= top || b >= top || cutL + cutR >= 1) return;
  if (top * (1 - left - right) - (a*a + b*b) / 2 > 0.90) return;
  return [[cutL, 0], [1-cutR, 0], [1-right, b], [1-right, top], [left, top], [left, a]];
}

/** Converts a canvas to a DataTexture whose transparent texels carry the cell's mean leaf colour. */
function bledTexture(c: HTMLCanvasElement, cells: number): THREE.DataTexture {
  const ctx = c.getContext('2d')!;
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  const cw = c.width / cells; const ch = c.height / cells;
  for (let cy = 0; cy < cells; cy++) for (let cx = 0; cx < cells; cx++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = cy * ch; y < (cy + 1) * ch; y += 2) for (let x = cx * cw; x < (cx + 1) * cw; x += 2) {
      const i = (y * c.width + x) * 4;
      if (d[i + 3] > 200) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
    }
    if (!n) continue;
    r /= n; g /= n; b /= n;
    for (let y = cy * ch; y < (cy + 1) * ch; y++) for (let x = cx * cw; x < (cx + 1) * cw; x++) {
      const i = (y * c.width + x) * 4;
      const a = d[i + 3] / 255;
      if (a < 1) { d[i] = d[i] * a + r * (1 - a); d[i + 1] = d[i + 1] * a + g * (1 - a); d[i + 2] = d[i + 2] * a + b * (1 - a); }
    }
  }
  // Canvas rows start at the top; flip so v = 0 is the bottom like three's UVs.
  const flipped = new Uint8Array(d.length);
  const row = c.width * 4;
  for (let y = 0; y < c.height; y++) flipped.set(d.subarray(y * row, (y + 1) * row), (c.height - 1 - y) * row);
  const texture = new THREE.DataTexture(flipped, c.width, c.height, THREE.RGBAFormat);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.mipmaps = leafMips(flipped, c.width);
  texture.generateMipmaps = false;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

function leaf(ctx: Ctx, x: number, y: number, angle: number, length: number, width: number, light: number, hue: number, tip = 0.5, sat = 36, relief = false) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  if (relief) ctx.fillStyle = '#595959';
  else {
    const grad = ctx.createLinearGradient(0, -width, 0, width);
    grad.addColorStop(0, `hsl(${hue}, ${sat - 2}%, ${light - 9}%)`);
    grad.addColorStop(0.5, `hsl(${hue + 4}, ${sat + 2}%, ${light + 5}%)`);
    grad.addColorStop(1, `hsl(${hue}, ${sat - 2}%, ${light - 12}%)`);
    ctx.fillStyle = grad;
  }
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.bezierCurveTo(length * 0.25, -width, length * (0.55 + tip * 0.2), -width * 0.9, length, 0);
  ctx.bezierCurveTo(length * (0.55 + tip * 0.2), width * 0.9, length * 0.25, width, 0, 0);
  ctx.fill();
  ctx.strokeStyle = relief ? '#e6e6e6' : `hsla(${hue + 8}, ${sat - 6}%, ${light + 16}%, 0.55)`;
  ctx.lineWidth = Math.max(1, width * 0.07);
  ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(length * 0.94, 0); ctx.stroke();
  ctx.strokeStyle = relief ? '#a6a6a6' : `hsla(${hue}, ${sat - 10}%, ${light + 10}%, 0.25)`;
  ctx.lineWidth = Math.max(0.6, width * 0.03);
  for (let i = 1; i < 6; i++) {
    const t = i / 6 * length * 0.85;
    ctx.beginPath(); ctx.moveTo(t, 0); ctx.lineTo(t + length * 0.1, -width * 0.6); ctx.moveTo(t, 0); ctx.lineTo(t + length * 0.1, width * 0.6); ctx.stroke();
  }
  ctx.restore();
}

function twig(ctx: Ctx, x0: number, y0: number, x1: number, y1: number, w: number, relief: boolean) {
  ctx.strokeStyle = relief ? '#fff' : '#8a7a62';
  ctx.lineWidth = w;
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.moveTo(x0, y0); ctx.quadraticCurveTo((x0 + x1) / 2 + (y1 - y0) * 0.1, (y0 + y1) / 2, x1, y1); ctx.stroke();
}

// Fixed stream starts in the original atlas: 16 × (2 + 23 × 5) draws,
// 14 × (2 + 28 × 5) draws, then the fern's 26 × 2 × 7 × 2 draws.
const CELL_START = [0, 1872, 3860, 4588];

// A shoot enters from the lower edge and bends toward the light. Stagger
// secondary stems on alternating sides. The colour and relief calls traverse
// exactly the same segments, including the bare petiole before each blade.
function shoot(ctx: Ctx, small: boolean, r: () => number, relief: boolean) {
  const branches = small ? 17 : 15;
  const spine = (v: number) => 228 + 62 * v - 18 * Math.sin(v * Math.PI * 1.7);
  let x0 = spine(0), y0 = 492;
  for (let j = 0; j < branches; j++) {
    const t = j / (branches - 1);
    const side = j % 2 ? -1 : 1;
    const x = spine(t), y = 455 - t * 330 + 6 * Math.sin(j * 1.9);
    twig(ctx, x0, y0, x, y, 5 - 3.5 * t, relief);
    x0 = x; y0 = y;
    const spread = (side > 0 ? 446 - x : x - 63) * (0.64 + 0.36 * Math.sin(Math.PI * (t + 0.04)));
    const dx = side * spread * (0.79 + r() * 0.22);
    const dy = -(38 + 63 * (1 - t) + r() * 24 + 23 * Math.sin(j * 2.51) * (1 - t));
    const length = Math.hypot(dx, dy);
    const pairs = Math.round(length / (small ? 15 : 18));
    const hue = 83 + r() * 17;
    const light = 56 + 8 * t + r() * 7;
    // Sample the same quadratic as twig() so even the inner leaflets connect.
    twig(ctx, x, y, x + dx, y + dy, small ? 1.5 : 2.1, relief);
    for (let k = 0; k <= pairs * 2; k++) {
      const u = 0.09 + 0.91 * k / (2 * pairs);
      const px = x + u * dx + 0.2 * u * (1-u) * dy, py = y + u * dy;
      const a = Math.atan2(dy, dx + 0.2 * (1-2*u) * dy)
        + (k === pairs * 2 ? 0 : (k % 2 ? 1 : -1) * (0.60 + r() * 0.60));
      const gap = (small ? 3 : 5) + r() * 4;
      const bx = px + gap * Math.cos(a), by = py + gap * Math.sin(a);
      twig(ctx, px, py, bx, by, small ? 0.9 : 1.2, relief);
      const len = (small ? 20.38 : 39.5) * (0.78 + r() * 0.42);
      leaf(ctx, bx, by, a, len, len * (0.29 + r() * 0.10), light + r() * 10, hue + r() * 7, small ? 0.7 : 0.5, 28, relief);
    }
  }
  const tipX = x0 - 17, tipY = 65;
  twig(ctx, x0, y0, tipX, tipY, 1.8, relief);
  for (let i = 0; i <= 5; i++) {
    const t = i / 5, angle = i === 5 ? -1.9 : i % 2 ? -0.95 : -2.5;
    leaf(ctx, x0 - 17 * t - 12 * t * (1-t), y0 + t * (tipY - y0), angle,
      small ? 22 : 35, small ? 7 : 11, 65 + r() * 10, 86 + r() * 8, 0.6, 28, relief);
  }
}

/**
 * 2×2 foliage atlas, 2048² (G5 D1: cells of 1024², drawn at 2× from the same 512-unit design, so close-ups hold
 * twice the texel density; +16 MB with mips, approved). Cells (u,v from bottom-left):
 * 0 (0,1 top-left): broadleaf shoot (figs, Pterygota, Mimusops)
 * 1 (1,1 top-right): small-leaf shoot (Celtis, Chrysophyllum, Uvariopsis)
 * 2 (0,0 bottom-left): fern frond, rachis along +v
 * 3 (1,0 bottom-right): broad understory herb blades (Marantaceae-like), base at v = 0
 */
export function createLeafAtlas(seed: number, scale = 2): THREE.DataTexture {
  return bledTexture(paintLeaves(seed, scale, false), 2);
}

function paintLeaves(seed: number, scale: number, relief: boolean) {
  const S = 512;
  const [c, ctx] = canvas(S * 2 * scale, S * 2 * scale);
  ctx.scale(scale, scale);
  for (let cell = 0; cell < 2; cell++) {
    ctx.save(); ctx.translate(cell * S, 0);
    ctx.beginPath(); ctx.rect(0, 0, S, S); ctx.clip();
    shoot(ctx, cell === 1, rng(seed, CELL_START[cell]), relief);
    ctx.restore();
  }
  let r = rng(seed, CELL_START[2]);
  // Cell 2: fern frond, tip toward top of the canvas cell (v = 1).
  ctx.save(); ctx.beginPath(); ctx.rect(0, S, S, S); ctx.clip();
  const cx = S / 2;
  // Kibale fern olive (C): the old 84-94° hue at 64-76% light read as neon mint beside the herbs. Same draws.
  ctx.strokeStyle = relief ? '#fff' : '#959a70'; ctx.lineWidth = 4;
  ctx.beginPath(); ctx.moveTo(cx, S * 2 - 4); ctx.lineTo(cx, S + 10); ctx.stroke();
  for (let k = 0; k < 26; k++) {
    const t = k / 26;
    const y = S * 2 - 12 - t * (S - 30);
    const len = (1 - t) * 190 * (0.55 + Math.sin(t * Math.PI) * 0.6) + 18;
    for (const side of [-1, 1]) {
      const a = side < 0 ? Math.PI + 0.35 : -0.35;
      for (let p = 0; p < 7; p++) {
        const u = (p + 0.5) / 7;
        leaf(ctx, cx + Math.cos(a) * len * u * 0.9, y + Math.sin(a) * len * u * 0.9, a + side * 0.9, len * 0.2 * (1.2 - u), len * 0.07 * (1.2 - u) + 2, 59 + r() * 11, 72 + r() * 10, 0.6, 26, relief);
      }
    }
  }
  ctx.restore();
  // Cell 3: broad herb blades rising from the base.
  r = rng(seed, CELL_START[3]);
  ctx.save(); ctx.beginPath(); ctx.rect(S, S, S, S); ctx.clip();
  for (let i = 0; i < 5; i++) {
    const a = -Math.PI / 2 + (i - 2) * 0.42 + (r() - 0.5) * 0.2;
    const bx = S * 1.5 + (r() - 0.5) * 30;
    const by = S * 2 - 6;
    const stem = 40 + r() * 60;
    const sx = bx + Math.cos(a) * stem; const sy = by + Math.sin(a) * stem;
    twig(ctx, bx, by, sx, sy, 4, relief);
    leaf(ctx, sx, sy, a + (r() - 0.5) * 0.3, 250 + r() * 120, 52 + r() * 22, 60 + r() * 16, 88 + r() * 16, 0.35, 28, relief);
  }
  ctx.restore();
  return c;
}

function erode(mask: Uint8Array, size: number) {
  const result = new Uint8Array(mask.length);
  const half = size / 2;
  for (let y = 0; y < size; y++) {
    if (y % half === 0 || y % half === half - 1) continue;
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (!mask[i] || x % half === 0 || x % half === half - 1) continue;
      result[i] = mask[i - 1] & mask[i + 1] &
        mask[i - size - 1] & mask[i - size] & mask[i - size + 1] &
        mask[i + size - 1] & mask[i + size] & mask[i + size + 1];
    }
  }
  return result;
}

export function packLeafDetail(pixels: Uint8ClampedArray, size: number) {
  const data = new Uint8Array(pixels.length);
  const mask = new Uint8Array(size * size);
  const half = size / 2;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x, src = ((size - 1 - y) * size + x) * 4;
    mask[i] = pixels[src + 3] >= 128 ? 1 : 0;
    data[4 * i + 2] = mask[i] ? pixels[src] : 0;
    data[4 * i + 3] = pixels[src + 3];
  }
  const inner = erode(mask, size), core = erode(inner, size);
  const h = (i: number, fallback: number) => mask[i] ? data[4 * i + 2] : fallback;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = y * size + x, j = i * 4;
    data[j + 3] = Math.round(data[j + 3] * (inner[i] + core[i]) * 0.5);
    if (!mask[i]) { data[j] = data[j + 1] = 128; continue; }
    const center = data[j + 2];
    const dx = (x % half === 0 ? center : h(i - 1, center)) - (x % half === half - 1 ? center : h(i + 1, center));
    const dy = (y % half === 0 ? center : h(i - size, center)) - (y % half === half - 1 ? center : h(i + size, center));
    const scale = 127.5 / Math.sqrt(dx * dx + dy * dy + 255 * 255);
    data[j] = Math.round(127.5 + dx * scale);
    data[j + 1] = Math.round(127.5 + dy * scale);
  }
  return data;
}

function dataAtlas(data: Uint8Array, size: number, repeat: boolean) {
  const texture = new THREE.DataTexture(data, size, size);
  if (repeat) texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = repeat ? 1 : 4;
  texture.needsUpdate = true;
  return texture;
}

// RG are signed slopes. Pack filtered confidence in the unused ground Z,
// bark alpha, or the leaf's eroded validity. The existing normal fetch then
// also supplies roughness. Accumulate E[|xy|²] before the distance fade.
export function filterNormals(texture: THREE.DataTexture, kind: 'leaf' | 'bark' | 'ground') {
  let { width, height, data } = texture.image;
  if (!(data instanceof Uint8Array)) throw new Error('Expected an RGBA8 normal tile');
  let source: Uint8Array = data;
  const channel = kind === 'ground' ? 2 : 3;
  if (kind === 'ground') for (let i = 2; i < source.length; i += 4) source[i] = 255;
  const levels = [{ width, height, data: source }];
  let moment: Float32Array | undefined;
  while (width > 1 || height > 1) {
    const w = Math.max(1,width >> 1), h = Math.max(1,height >> 1);
    const raw = new Uint8Array(w*h*4), next = new Float32Array(w*h);
    const mip = new Uint8Array(raw.length);
    const fade = 1 - THREE.MathUtils.smoothstep(levels.length, 1, 5);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const k = y*w+x, j = k*4;
      let r = 0, g = 0, b = 0, a = 0, energy = 0;
      for (let n = 0; n < 4; n++) {
        const i = (2*y + (height > 1 ? n >> 1 : 0))*width + 2*x + (width > 1 ? n & 1 : 0);
        const dx = source[4*i], dy = source[4*i+1];
        r += dx; g += dy; b += source[4*i+2]; a += source[4*i+3];
        energy += moment ? moment[i] : (dx-128)**2 + (dy-128)**2;
      }
      const nx = r/4-128, ny = g/4-128;
      next[k] = energy/4;
      const variance = Math.max(0,next[k] - (nx*nx+ny*ny)*fade*fade) / (127*127);
      raw[j] = Math.round(r/4); raw[j+1] = Math.round(g/4);
      raw[j+2] = mip[j+2] = Math.round(b/4); raw[j+3] = mip[j+3] = Math.round(a/4);
      mip[j] = Math.round(128 + nx*fade); mip[j+1] = Math.round(128 + ny*fade);
      if (kind === 'bark') mip[j+2] = Math.round(255 + (b/4-255)*fade);
      mip[j+channel] = Math.round(raw[j+channel]*(1-Math.min(1,2*Math.sqrt(variance))));
    }
    levels.push({ width: w, height: h, data: mip });
    source = raw; moment = next; width = w; height = h;
  }
  texture.generateMipmaps = false;
  texture.mipmaps = levels;
  return texture;
}

export function createLeafDetail(seed: number, specularAA = false): THREE.DataTexture {
  const c = paintLeaves(seed, 1, true);
  const pixels = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
  const detail = dataAtlas(packLeafDetail(pixels, c.width), c.width, false);
  return specularAA ? filterNormals(detail, 'leaf') : detail;
}

// Two scrolling layers share a periodic height field. Increase the torus radius
// for the 2.3x octave, never the angle (a fractional turn would leave a seam).
export function createWaterSlopes(seed: number): THREE.DataTexture {
  const size = 256, height = new Float32Array(size * size);
  const noise = [simplex4d.create(seed), simplex4d.create(seed + 7919)];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = x * 2 * Math.PI / size, v = y * 2 * Math.PI / size;
    let h = 0;
    for (let i = 0; i < 2; i++) {
      let f = i ? 0.70 * 2.3 : 0.35;
      let weight = (i ? 0.35 : 0.65) * 0.5 / 1.875;
      for (let j = 0; j < 4; j++, f *= 2, weight *= 0.5) {
        h += weight * simplex4d.sample(noise[i], Math.cos(u)*f, Math.sin(u)*f, Math.cos(v)*f, Math.sin(v)*f);
      }
    }
    height[y * size + x] = h;
  }
  // Central differences over ±8 cm in ribbon metres, as in the original
  // shader. RG are the broad slopes, BA the fine slopes (before their gain).
  const data = new Uint8Array(size * size * 4);
  const mask = size - 1;
  const at = (x: number, y: number) => height[(y & mask) * size + (x & mask)];
  const scales = [0.07, 0.04, 0.17, 0.1];
  for (let c = 0; c < 4; c++) {
    const d = scales[c] * size * 0.08, k = Math.floor(d), f = d - k;
    const dx = 1 - c % 2, dy = c % 2;
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const a = at(x + dx*k, y + dy*k) - at(x - dx*k, y - dy*k);
      const b = at(x + dx*(k+1), y + dy*(k+1)) - at(x - dx*(k+1), y - dy*(k+1));
      const slope = THREE.MathUtils.lerp(a, b, f) / 0.16;
      data[4 * (y * size + x) + c] = THREE.MathUtils.clamp(Math.round(128 + slope * 127), 0, 255);
    }
  }
  return dataAtlas(data, size, true);
}

const wrapDelta = (d: number) => d - 256 * Math.floor(d / 256 + 0.5);

export function rainDrops(seed: number) {
  const random = rng(seed);
  const drops: { x: number; y: number; r: number; phase: number }[] = [];
  candidate: for (let i = 0; i < 4096; i++) {
    const x = 256 * random(), y = 256 * random(), r = 5 + 10 * random(), phase = random();
    for (const drop of drops) {
      const dx = wrapDelta(x - drop.x), dy = wrapDelta(y - drop.y);
      if (dx * dx + dy * dy < (r + drop.r + 2) ** 2) continue candidate;
    }
    drops.push({ x, y, r, phase });
  }
  return drops;
}

export function createNeutralRainAtlas() {
  const texture = new THREE.DataTexture(new Uint8Array([0, 128, 128, 0]), 1, 1);
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export function createRainAtlas(seed: number): THREE.DataTexture {
  const data = new Uint8Array(256 * 256 * 4);
  for (let i = 0; i < data.length; i += 4) data[i + 1] = data[i + 2] = 128;
  for (const { x, y, r, phase } of rainDrops(seed)) {
    for (let j = Math.floor(y - r); j <= y + r; j++) for (let i = Math.floor(x - r); i <= x + r; i++) {
      const dx = i + 0.5 - x, dy = j + 0.5 - y, d = Math.sqrt(dx * dx + dy * dy);
      if (d > r) continue;
      const k = ((j & 255) * 256 + (i & 255)) * 4;
      data[k] = Math.round(255 * (1 - d / r));
      data[k + 1] = Math.round(127.5 * (1 + dx / (d || 1)));
      data[k + 2] = Math.round(127.5 * (1 + dy / (d || 1)));
      data[k + 3] = Math.round(255 * phase);
    }
  }
  return dataAtlas(data, 256, true);
}

/** Pale, lichen-flecked bark typical of Kibale canopy trees, tileable horizontally and vertically. */
export function createBarkTextures(seed: number, specularAA = false) {
  const W = 256, H = 512;
  const [c, ctx] = canvas(W, H);
  const [, height] = canvas(W, H);
  height.fillStyle = '#808080';
  height.fillRect(0, 0, W, H);
  const r = rng(seed);
  ctx.fillStyle = '#8a8070';
  ctx.fillRect(0, 0, W, H);
  for (let i = 0; i < 2600; i++) {
    const v = 90 + r() * 70;
    ctx.fillStyle = `rgba(${v}, ${v * 0.93}, ${v * 0.82}, 0.18)`;
    ctx.fillRect(r() * W, r() * H, 2 + r() * 6, 3 + r() * 14);
  }
  // Repeat the same meandering fissure and its raised lip across both seams.
  for (let i = 0; i < 34; i++) {
    const x = r() * W, w = 1 + r() * 3, y = r() * H, len = 60 + r() * 260;
    const path = new Path2D();
    let px = x;
    path.moveTo(x, y);
    for (let t = 1; t <= 8; t++) {
      px += (r() - 0.5) * 6;
      path.lineTo(px, y + len * t / 8);
    }
    const depth = 0.35 + r() * 0.3;
    for (const dx of [0, -W, W]) for (const dy of [0, -H]) {
      for (const layer of [ctx, height]) {
        layer.save(); layer.translate(dx, dy);
        layer.strokeStyle = layer === height ? '#909090' : 'rgba(196,174,146,0.2)';
        layer.lineWidth = w + 2; layer.stroke(path);
        layer.strokeStyle = layer === height ? `rgba(32,32,32,${depth})` : `rgba(40,32,24,${depth})`;
        layer.lineWidth = w; layer.stroke(path);
        layer.restore();
      }
    }
  }
  // Fine fibrous bark striations before baking normals so trunks show crisp relief up close.
  for (let i = 0; i < 180; i++) {
    const x = r() * W, y = r() * H, h = 14 + r() * 48, w = 0.8 + r() * 1.6;
    const shade = r() > 0.5 ? 148 : 96;
    for (const dx of [0, -W, W]) for (const dy of [0, -H]) {
      ctx.fillStyle = `rgba(${shade}, ${shade * 0.92}, ${shade * 0.8}, 0.18)`;
      ctx.fillRect(x + dx, y + dy, w, h);
      height.fillStyle = shade > 120 ? 'rgba(154,154,154,0.16)' : 'rgba(92,92,92,0.18)';
      height.fillRect(x + dx, y + dy, w, h);
    }
  }
  // Freeze the ridge height field here. Pale crust changes albedo only.
  const normal = barkNormal(height.getImageData(0, 0, W, H), specularAA);
  // Soft feathered lichen and moss flecks stretched along bark ridges (avoid circular spots).
  for (let i = 0; i < 55; i++) {
    const x = r() * W, y = r() * H, rad = 3 + r() * 7;
    const lichen = r() > 0.38, stretchY = 1.2 + r() * 1.4, angle = (r() - 0.5) * 0.45;
    const alpha = lichen ? 0.08 + r() * 0.11 : 0.09 + r() * 0.11;
    const rgb = lichen ? '176, 178, 158' : '68, 86, 44';
    for (let dab = 0; dab < 2; dab++) {
      const ox = (r() - 0.5) * rad * 0.8, oy = (r() - 0.5) * rad * stretchY * 0.8;
      for (const dx of [0, -W, W]) for (const dy of [0, -H, H]) {
        ctx.save();
        ctx.translate(x + dx + ox, y + dy + oy);
        ctx.rotate(angle);
        ctx.scale(1, stretchY);
        const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, rad);
        grad.addColorStop(0, `rgba(${rgb}, ${alpha.toFixed(3)})`);
        grad.addColorStop(0.55, `rgba(${rgb}, ${(alpha * 0.45).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${rgb}, 0)`);
        ctx.fillStyle = grad;
        ctx.beginPath(); ctx.arc(0, 0, rad, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
    }
  }
  lichenBands(ctx, W, H, rng(seed, 0x51ce));
  const texture = new THREE.CanvasTexture(c);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.anisotropy = 4;
  return { albedo: texture, normal };
}

/** Broad, broken lichen and weathering bands (A). The normal map fades out by 14-20 m, so mid-distance trunks keep
 * their tonal breakup only through albedo. Each band covers part of the circumference and breaks into separate dabs,
 * so no full-width stripe repeats down the trunk. Pale and dark patches alternate to keep the mean near BARK_MEAN.
 * Its own stream: the ridge and fleck draws above stay as they were. */
function lichenBands(ctx: Ctx, W: number, H: number, r: () => number) {
  for (let band = 0; band < 11; band++) {
    const pale = band % 2 === 0;
    const y0 = (band + r() * 0.8) * H / 11, x0 = r() * W, span = W * (0.3 + r() * 0.5);
    const tall = 16 + r() * 34, alpha = pale ? 0.1 + r() * 0.08 : 0.08 + r() * 0.06;
    const rgb = pale ? '184, 186, 164' : '74, 70, 52';
    const dabs = 5 + Math.floor(r() * 5);
    for (let d = 0; d < dabs; d++) {
      // About one dab in four is left out, which breaks the band into patches.
      const skip = r() < 0.26;
      const x = x0 + span * d / dabs + (r() - 0.5) * 10, y = y0 + (r() - 0.5) * tall * 0.7;
      const rx = span / dabs * (0.7 + r() * 0.6), ry = tall * (0.35 + r() * 0.4);
      if (skip) continue;
      for (const dx of [0, -W, W]) for (const dy of [0, -H, H]) {
        ctx.save();
        ctx.translate(x + dx, y + dy);
        ctx.scale(1, ry / rx);
        const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
        grad.addColorStop(0, `rgba(${rgb}, ${alpha.toFixed(3)})`);
        grad.addColorStop(0.6, `rgba(${rgb}, ${(alpha * 0.55).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${rgb}, 0)`);
        ctx.fillStyle = grad;
        ctx.beginPath(); ctx.arc(0, 0, rx, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      }
    }
  }
}

function barkNormal({ width: W, height: H, data: d }: ImageData, specularAA: boolean, strength = 3.2): THREE.DataTexture {
  const L = (x: number, y: number) => d[4 * (((y + H) % H) * W + ((x + W) % W))] / 255;
  const out = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const dx = (L(x + 1, y) - L(x - 1, y)) * strength, dy = (L(x, y + 1) - L(x, y - 1)) * strength;
    const len = Math.hypot(dx, dy, 1);
    const i = ((H - 1 - y) * W + x) * 4;   // canvas rows run top-down; three's v runs bottom-up
    out[i] = (-dx / len * 0.5 + 0.5) * 255; out[i + 1] = (dy / len * 0.5 + 0.5) * 255; out[i + 2] = (1 / len * 0.5 + 0.5) * 255; out[i + 3] = 255;
  }
  const normal = new THREE.DataTexture(out, W, H, THREE.RGBAFormat);
  normal.wrapS = normal.wrapT = THREE.RepeatWrapping;
  normal.generateMipmaps = true;
  normal.minFilter = THREE.LinearMipmapLinearFilter;
  normal.magFilter = THREE.LinearFilter;
  normal.anisotropy = 4;
  normal.needsUpdate = true;
  return specularAA ? filterNormals(normal, 'bark') : normal;
}

/** Leaf litter albedo (RGB) with a height channel (A) for detail normals; tiles seamlessly. */
export function createLitterTextures(seed: number, specularAA = false) {
  const S = 512;
  const [c, ctx] = canvas(S, S);
  const [hc, hctx] = canvas(S, S);
  const r = rng(seed);
  ctx.fillStyle = '#3b2c1e'; ctx.fillRect(0, 0, S, S);
  hctx.fillStyle = '#000'; hctx.fillRect(0, 0, S, S);
  const palette = [[28, 55, 30], [24, 48, 22], [32, 60, 36], [18, 38, 18], [40, 45, 40], [70, 30, 26], [22, 30, 14]];
  for (let i = 0; i < 1500; i++) {
    const [h, s, l] = palette[Math.floor(r() * palette.length)];
    const x = r() * S, y = r() * S, a = r() * Math.PI * 2;
    const len = 9 + r() * 22, w = 4 + r() * 8;
    const light = l * (0.7 + r() * 0.55);
    const height = 90 + i / 1500 * 160;
    for (const ox of [0, -S, S]) for (const oy of [0, -S, S]) {
      const px = x + ox, py = y + oy;
      if (px < -40 || px > S + 40 || py < -40 || py > S + 40) continue;
      leaf(ctx, px, py, a, len, w, light, h + (r() - 0.5) * 8);
      hctx.save(); hctx.translate(px, py); hctx.rotate(a);
      hctx.fillStyle = `rgb(${height},${height},${height})`;
      hctx.beginPath(); hctx.ellipse(len / 2, 0, len / 2, w * 0.8, 0, 0, Math.PI * 2); hctx.fill();
      hctx.restore();
    }
  }
  // Twigs
  for (let i = 0; i < 70; i++) {
    const x = r() * S, y = r() * S, a = r() * Math.PI, len = 20 + r() * 60;
    ctx.strokeStyle = `rgba(${50 + r() * 30}, ${38 + r() * 20}, 24, 0.9)`; ctx.lineWidth = 1.5 + r() * 2;
    hctx.strokeStyle = '#fff'; hctx.lineWidth = 2;
    for (const ox of [0, -S, S]) for (const oy of [0, -S, S]) {
      ctx.beginPath(); ctx.moveTo(x + ox, y + oy); ctx.lineTo(x + ox + Math.cos(a) * len, y + oy + Math.sin(a) * len); ctx.stroke();
      hctx.beginPath(); hctx.moveTo(x + ox, y + oy); hctx.lineTo(x + ox + Math.cos(a) * len, y + oy + Math.sin(a) * len); hctx.stroke();
    }
  }
  const albedo = new THREE.CanvasTexture(c);
  albedo.colorSpace = THREE.SRGBColorSpace;
  albedo.wrapS = albedo.wrapT = THREE.RepeatWrapping;
  albedo.anisotropy = 8;
  const hd = hctx.getImageData(0, 0, S, S).data;
  const nd = packLitterNormals(hd, S);
  const normal = new THREE.DataTexture(nd, S, S, THREE.RGBAFormat);
  normal.wrapS = normal.wrapT = THREE.RepeatWrapping;
  normal.generateMipmaps = true;
  normal.minFilter = THREE.LinearMipmapLinearFilter;
  normal.magFilter = THREE.LinearFilter;
  normal.needsUpdate = true;
  const rgb = ctx.getImageData(0, 0, S, S).data;
  if (specularAA) filterNormals(normal, 'ground');
  return { albedo, normal, mean: litterMean(rgb, nd) };
}

/** The coarse limit of the two linear-filtered tiles. Alpha stores height. */
export function litterMean(rgb: Uint8ClampedArray, normals: Uint8Array) {
  const mean = new THREE.Vector4(0, 0, 0, 0);
  for (let i = 0; i < rgb.length; i += 4) {
    mean.x += linear[rgb[i]]; mean.y += linear[rgb[i+1]]; mean.z += linear[rgb[i+2]];
    mean.w += normals[i+3] / 255;
  }
  return mean.multiplyScalar(4 / rgb.length);
}

export function packLitterNormals(hd: Uint8ClampedArray, S: number) {
  const nd = new Uint8Array(S * S * 4);
  const H = (x: number, y: number) => hd[(((y + S) % S) * S + ((x + S) % S)) * 4] / 255;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const dx = (H(x + 1, y) - H(x - 1, y)) * 2.2;
    const dy = (H(x, y + 1) - H(x, y - 1)) * 2.2;
    const len = Math.hypot(dx, dy, 1);
    const i = ((S - 1 - y) * S + x) * 4;
    nd[i] = (-dx / len * 0.5 + 0.5) * 255; nd[i + 1] = (dy / len * 0.5 + 0.5) * 255; nd[i + 2] = (1 / len * 0.5 + 0.5) * 255; nd[i + 3] = hd[(y * S + x) * 4];
  }
  return nd;
}

/** Soft radial sprite for particles (fireflies, splashes, stars of light). */
export function createGlowTexture(): THREE.CanvasTexture {
  const [c, ctx] = canvas(64, 64);
  const g = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.25, 'rgba(255,255,255,0.55)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}
