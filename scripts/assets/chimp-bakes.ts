import type { PackFragment } from './build.ts';
import { packedAsset } from './build.ts';
import { type Skin, hash, iris, noise, relief, smooth } from './chimp-detail.ts';
import { unit } from './pack-glb.ts';
import { byte, coverageAtCutoff, downsample, image, packTextureFormat, textureGpuBytes, webpDimensions,
  type Image, type Pyramid, type TextureFormat } from './pack-textures.ts';
import { invariant } from './canonical.ts';
import { withinBytes, type Tools } from './verify.ts';

const C = ['--encode', 'basis-lz', '--clevel', '4', '--qlevel', '180'];
const H = ['--encode', 'uastc', '--uastc-quality', '3', '--uastc-rdo', '--uastc-rdo-l', '1.0', '--uastc-rdo-m', '--zstd', '18'];
const U = ['--zstd', '18'];
type Codec = 'etc1s' | 'uastc' | 'rgba8';
type MapId = 'body-color' | 'ocular-oral-color' | 'body-normal' | 'body-material' | 'ocular-oral-detail' |
  'body-flow' | 'groom' | 'diffusion' | 'face-detail';
type RGBA = [number, number, number, number];

interface MapRecipe {
  id: MapId;
  codec: Codec;
  format: TextureFormat;
  array?: { name: string; layer: number };
}

function recipe(id: MapId, codec: Codec, size: number, arrayName?: string, layer = 0): MapRecipe {
  const color = id.endsWith('color'), diffusion = id === 'diffusion';
  return { id, codec, ...(arrayName ? { array: { name: 'chimp-' + arrayName, layer } } : {}),
    format: { stem: id, layers: 1, width: size, height: diffusion ? 64 : size, mipCount: diffusion ? 1 : Math.log2(size) + 1,
      pixelFormat: color ? 'rgb' : 'rgba', colorSpace: color ? 'srgb' : 'linear', channels: color ? 'AC' : 'ND',
      profile: codec, fallbackPolicy: diffusion ? 'same-size' : 'half-size',
      webpEncoding: color ? 'lossy-rgb' : id === 'body-normal' || id === 'body-flow' || id === 'groom' || diffusion
        ? 'lossless' : 'lossy-rgb-lossless-alpha' } };
}

export const mapRecipes = [
  recipe('body-color', 'etc1s', 1024, 'albedo'),
  recipe('ocular-oral-color', 'etc1s', 1024, 'albedo', 1),
  recipe('body-normal', 'uastc', 1024, 'normal'),
  recipe('body-material', 'etc1s', 1024, 'material'),
  recipe('ocular-oral-detail', 'etc1s', 1024, 'material', 1),
  recipe('body-flow', 'uastc', 512, 'flow'),
  recipe('groom', 'uastc', 512, 'flow', 1),
  recipe('diffusion', 'rgba8', 128),
  recipe('face-detail', 'etc1s', 1024, 'material', 2),
];

function region(u: number, v: number): [Skin, number, number] {
  if (u < .5 && v < .5) return ['face', u * 2, v * 2];
  if (v < .25) return ['ear', (u - .5) * 2, v * 4];
  if (u >= .5 && v < .5) return ['pad', (u - .5) * 2, (v - .25) * 4];
  if (u >= .5 && v >= .875) return [u < .75 ? 'swell' : 'pad', (u % .25) * 4, (v - .875) * 8];
  return ['fur', u, v];
}

const scattering = [
  [.0064, .233, .455, .649], [.0484, .100, .336, .344], [.187, .118, .198, 0],
  [.567, .113, .007, .007], [1.99, .358, .004, 0], [7.41, .078, 0, 0],
];

function diffusion(u: number, v: number): RGBA {
  if (v < .008) return [Math.max(0, 2 * u - 1), Math.max(0, 2 * u - 1), Math.max(0, 2 * u - 1), 1];
  const angle = Math.acos(2 * u - 1), radius = 2 / v;
  const light = [0, 0, 0], weight = [0, 0, 0];
  for (let i = -512; i <= 512; i++) {
    const theta = i * Math.PI / 512;
    const d = 2 * radius * Math.sin(theta / 2);
    const cosine = Math.max(0, Math.cos(angle + theta));
    for (const [variance, ...weights] of scattering) {
      const distribution = Math.exp(-d * d / (2 * variance)) / variance;
      for (let channel = 0; channel < 3; channel++) {
        weight[channel] += distribution * weights[channel];
        light[channel] += distribution * weights[channel] * cosine;
      }
    }
  }
  return [light[0] / weight[0], light[1] / weight[1], light[2] / weight[2], 1];
}

function ocularOral(u: number, v: number, detail: boolean): RGBA {
  if (v < .25 && u < .5) {
    const x = ((u % .25) - .125) / (.125 - 8 / 1024), y = (v - .125) / (.125 - 8 / 1024);
    const result = iris(x, y);
    return detail ? result.detail : [...result.color, 1];
  }
  const tissue = noise(u * 46, v * 72, 31);
  if (detail) return [.89 + .10 * tissue, v >= .25 && v < .5 ? .29 : .40 + tissue * .15, .44 + .12 * tissue, .49];
  if (v >= .25 && v < .5) {
    const enamel = .76 + .10 * Math.sin(Math.PI * (v - .25) * 4) + tissue * .035;
    return [enamel, enamel * .93, enamel * .79, 1];
  }
  if (v >= .875 && u > .5) return [.18 + .13 * tissue, .057 + .05 * tissue, .057 + .05 * tissue, 1];
  return [.34 + .22 * tissue, .12 + .15 * tissue, .115 + .14 * tissue, 1];
}

function card(u: number, v: number): RGBA {
  const col = Math.floor(2 * u), row = Math.floor(4 * v);
  const s = 2 * u - col, t = 1 - (4 * v - row), tile = 2 * row + col;
  let alpha = 0, depth = 0, shift = 0;
  for (let i = 0; i < 13; i++) {
    const origin = .16 + .68 * (i + .5) / 13;
    const bend = (hash(i, tile, 5) - .5) * .48;
    const length = .46 + .51 * hash(i, tile, 9);
    if (t >= length) continue;
    const at = origin + bend * t * t;
    const width = (.013 + .012 * hash(i, tile, 17)) * (1 - .81 * t / length);
    const strand = (1 - smooth(.55 * width, width, Math.abs(s - at))) *
      smooth(0, .11, t) * (1 - smooth(.86 * length, length, t));
    if (strand > alpha) {
      alpha = strand;
      depth = .24 + .62 * hash(i, tile, 29);
      shift = bend * .45;
    }
  }
  // shader-skills/docs/cutouts.md (Castaño). Preserve the source cutoff of
  // alphaCutoff/baseColorFactor.a with a continuous piecewise linear remap.
  const cutoff = .43;
  const remapped = alpha <= cutoff ? .5 * alpha / cutoff : .5 + .5 * (alpha - cutoff) / (1 - cutoff);
  return [.5 + shift, t, depth, remapped];
}

/** Nearest covered RGB, propagated independently inside each groom tile. */
function dilateCutout(frame: Image) {
  const { pixels, width, height } = frame;
  for (let row = 0; row < 4; row++) for (let column = 0; column < 2; column++) {
    const left = column * width / 2, right = (column + 1) * width / 2;
    const top = row * height / 4, bottom = (row + 1) * height / 4;
    const seen = new Uint8Array(width * height), queue: number[] = [];
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
      const i = y * width + x;
      if (pixels[i * 4 + 3] > 0) { seen[i] = 1; queue.push(i); }
    }
    for (let p = 0; p < queue.length; p++) {
      const source = queue[p], x = source % width, y = Math.floor(source / width);
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nx = x + dx, ny = y + dy, next = ny * width + nx;
        if (nx < left || nx >= right || ny < top || ny >= bottom || seen[next]) continue;
        seen[next] = 1;
        pixels.set(pixels.subarray(source * 4, source * 4 + 3), next * 4);
        queue.push(next);
      }
    }
  }
}

/** Resolve ties at the cutoff and leave a quantization guard on either side of it. */
function guardCoverage(frame: Image, master: Image) {
  if (frame.width < 16 || frame.height < 16) return;
  const w = frame.width / 2, h = frame.height / 4;
  // Tiny tiles share only a few UASTC blocks. Keep the mask even when their
  // endpoint fit moves alpha further than the fine mips' narrower margin.
  const solid = frame.width <= 32 ? 200 : 148;
  const clear = 255 - solid;
  const masterW = master.width / 2, masterH = master.height / 4;
  for (let row = 0; row < 4; row++) for (let col = 0; col < 2; col++) {
    let covered = 0;
    for (let y = row * masterH; y < (row + 1) * masterH; y++) for (let x = col * masterW; x < (col + 1) * masterW; x++) {
      covered += Number(master.pixels[4 * (y * master.width + x) + 3] >= 128);
    }
    const goal = Math.round(covered * w * h / (masterW * masterH));
    const offsets: number[] = [];
    for (let y = row * h; y < (row + 1) * h; y++) for (let x = col * w; x < (col + 1) * w; x++) {
      offsets.push(4 * (y * frame.width + x) + 3);
    }
    offsets.sort((a, b) => frame.pixels[b] - frame.pixels[a] || a - b);
    for (const [rank, i] of offsets.entries()) {
      frame.pixels[i] = rank < goal ? Math.max(solid, frame.pixels[i]) : Math.min(clear, frame.pixels[i]);
    }
  }
}

function sample(id: MapId, u: number, v: number): RGBA {
  if (id === 'groom') return card(u, v);
  if (id === 'diffusion') return diffusion(u, v);
  if (id === 'ocular-oral-color' || id === 'ocular-oral-detail') return ocularOral(u, v, id.endsWith('detail'));
  const [skin, s, t] = id === 'face-detail' ? ['face' as const, u, v] : region(u, v);
  if (id === 'body-color') {
    const pattern = (noise(s * 23, t * 19, 38) - .5) * .08 + (noise(s * 71, t * 51, 32) - .5) * .035;
    const tone = .5 + pattern;
    return [tone, tone - .004, tone - .009, 1];
  }
  if (id === 'body-flow') {
    const bare = skin === 'face' || skin === 'pad' || skin === 'swell';
    const flow = .24 * Math.sin(6.28 * s) + .13 * Math.sin(9 * t);
    const length = bare ? 0 : skin === 'ear' ? .18 * smooth(.35, .95, t) : .60 + .29 * smooth(.39, .81, v);
    return [.5 + .5 * Math.sin(flow), .5 + .5 * Math.cos(flow), .37 + .28 * noise(s * 14, t * 9, 9), length];
  }
  const shade = relief(s, t, skin);
  if (id === 'body-material') {
    const ambient = Math.exp(-1.43 * shade.cavity) * (skin === 'fur' ? .91 : 1);
    return [ambient, shade.roughness + (skin === 'fur' ? .19 : 0), .5 + shade.height, skin === 'ear' ? .17 : .79];
  }
  if (id === 'face-detail') {
    return [.5 + shade.height * 1.68, .5 - shade.cavity * .98 + shade.healed, .5 + (shade.roughness - .54) * 1.45,
      Math.exp(-1.43 * shade.cavity)];
  }
  const step = .0017;
  const nx = (relief(s - step, t, skin).height - relief(s + step, t, skin).height) * .27;
  const ny = (relief(s, t + step, skin).height - relief(s, t - step, skin).height) * .27;
  return [.5 + .5 * nx, .5 + .5 * nx, .5 + .5 * nx, .5 + .5 * ny];
}

function bake(recipe: MapRecipe): Pyramid {
  const { width, height, mipCount, channels } = recipe.format;
  const top = image(width, height);
  const id = recipe.id;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = 4 * (y * width + x);
    const value = sample(id, (x + .5) / width, (y + .5) / height);
    for (let channel = 0; channel < 4; channel++) top.pixels[offset + channel] = byte(value[channel]);
  }
  if (id === 'groom') dilateCutout(top);
  const chain = [top];
  while (chain.length < mipCount) {
    const previous = chain.at(-1)!;
    const next = downsample(previous, channels);
    if (id === 'groom') {
      coverageAtCutoff(next, top, 2, 4, 0);
      guardCoverage(next, top);
    }
    if (id === 'body-normal' || id === 'body-flow') {
      for (let i = 0; i < next.pixels.length; i += 4) {
        const x = next.pixels[i] / 127.5 - 1;
        if (id === 'body-flow') {
          const y = next.pixels[i + 1] / 127.5 - 1;
          const flow = unit([x, y, 0]);
          next.pixels[i] = byte(.5 + .5 * flow[0]);
          next.pixels[i + 1] = byte(.5 + .5 * flow[1]);
          const px = i / 4 % next.width, py = Math.floor(i / 4 / next.width);
          next.pixels[i + 2] = previous.pixels[4 * (2 * py * previous.width + 2 * px) + 2];
        } else {
          const y = next.pixels[i + 3] / 127.5 - 1;
          const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
          const n = unit([x, y, z]);
          next.pixels.fill(byte(.5 + .5 * n[0]), i, i + 3);
          next.pixels[i + 3] = byte(.5 + .5 * n[1]);
        }
      }
    }
    chain.push(next);
  }
  return chain;
}

export async function bakeMaps(tools: Tools, scratch: string) {
  const jobs = mapRecipes.map(async recipe => {
    const { id, format, codec, array } = recipe;
    const detail = id === 'face-detail', tier = detail ? 2 : 1;
    const group = detail ? 'chimp/detail' : 'chimp/shared';
    const fallback = `cw/${mapRecipes.indexOf(recipe)}`;
    const primary = `chimp/shared/${id}`;
    const texture = { slot: id, width: format.width, height: format.height, mipCount: format.mipCount, layers: 1,
      colorSpace: format.colorSpace, channels: format.channels, orientation: 'rd' as const,
      alphaMode: id === 'groom' ? 'coverage' as const : 'data' as const };
    const gpu = textureGpuBytes(format, codec);
    const pyramid = bake(recipe);
    const { ktx, webp } = await packTextureFormat(format, [pyramid], codec === 'etc1s' ? C : codec === 'uastc' ? H : U, tools, scratch);
    withinBytes(id, ktx.length, detail ? 300_000 : 1_600_000);
    const [w, h] = webpDimensions(webp[0]), factor = id === 'diffusion' ? 1 : 2;
    invariant(w === format.width / factor && h === format.height / factor, `Wrong fallback dimensions: ${id}`);
    const files: PackFragment['assets'] = [
      packedAsset({ id: primary, filename: id + '.ktx2', owner: 'char', kind: 'ktx2', directory: 'textures/chimp',
        group, tier, ...(array ? { array } : {}), ...(detail ? {} : { fallback }), texture, meta: { codec }, gpuBytesByFormat: gpu }, ktx),
      packedAsset({ id: fallback, filename: id + '.l00.webp', owner: 'char', kind: 'image', directory: 'textures/chimp',
        group: detail ? 'chimp/webp' : group + '-webp', tier, ...(format.colorSpace === 'srgb' ? { meta: { colorSpace: 'srgb' } } : {}), ...(array && !detail ? { array } : {}), ...(detail ? {} : { fallbackOf: primary }),
        texture: { ...texture, width: w, height: h, mipCount: format.mipCount - Number(factor === 2) },
        gpuBytesByFormat: { webp: gpu.webp } }, webp[0]),
    ];
    return files;
  });
  const settled = await Promise.allSettled(jobs);
  const failure = settled.find(result => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
  return settled.flatMap(result => result.status === 'fulfilled' ? result.value : []);
}
