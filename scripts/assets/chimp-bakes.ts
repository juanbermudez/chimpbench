/*
 * Height and pigment recipes adapted from @gokayfem/glsl-studies, revision
 * fbd8580b87b6b29578f3a4a0f9249128a7de64c9, and cutout preparation from
 * @gokayfem/shader-skills, revision 6b5b79a60355a65126fede68501b22306bfc43be.
 * https://github.com/gokayfem/glsl-studies
 * https://github.com/gokayfem/shader-skills
 *
 * MIT License
 *
 * Copyright (c) 2026 gokayfem, MIT License — gokayfem/shader-skills & gokayfem/glsl-studies
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { transcodePixels } from './texture-quality.ts';
import type { PackFragment } from './build.ts';
import { packedAsset } from './build.ts';
import { type Skin, hash, iris, noise, relief, smooth } from './chimp-detail.ts';
import { clamp, unit, type Vec3 } from './pack-glb.ts';
import { byte, coverageAtCutoff, downsample, image, inspectKtx, packTextureFormat, textureGpuBytes, webpDimensions,
  type Image, type Pyramid, type TextureFormat } from './pack-textures.ts';
import { invariant, runTool } from './canonical.ts';
import { phase, type SurfaceMaster } from './chimp-surface-bake.ts';
import { withinBytes, type Tools } from './verify.ts';

const C = ['--encode', 'basis-lz', '--clevel', '4', '--qlevel', '180'];
const H = ['--encode', 'uastc', '--uastc-quality', '3', '--uastc-rdo', '--uastc-rdo-l', '1.0', '--uastc-rdo-m', '--zstd', '18'];
const U = ['--zstd', '18'];
const normalEncoding = H.map((setting,index)=>H[index-1]==='--uastc-rdo-l' ? '2.8' : setting);
const precise = ['--encode','uastc','--uastc-quality','4','--zstd','18'];
const gradedColor = (quality: number, lambda: number) => ['--encode','uastc','--uastc-quality',String(quality),
  '--uastc-rdo','--uastc-rdo-l',String(lambda),'--uastc-rdo-b','1','--uastc-rdo-m','--zstd','18'];
// Below L5 a decoded tile has too few samples to approximate 2% coverage.
export const groomMaxMip = 5;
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
  recipe('body-color', 'uastc', 1024, 'albedo'),
  recipe('ocular-oral-color', 'uastc', 1024, 'albedo', 1),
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
  if (v < .15625 && u >= .5) return detail ? [.94,.35,.5,.49] : [.78,.73,.69,1];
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
  if (frame.width < 8 || frame.height < 8) return;
  const w = frame.width / 2, h = frame.height / 4;
  // Tiny tiles share only a few UASTC blocks. Keep the mask even when their
  // endpoint fit moves alpha further than the fine mips' narrower margin.
  const solid = frame.width <= 8 ? 255 : frame.width <= 32 ? 208 : 148;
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

function sample(id: MapId, u: number, v: number, position?: Vec3): RGBA {
  if (id === 'groom') return card(u, v);
  if (id === 'diffusion') return diffusion(u, v);
  if (id === 'ocular-oral-color' || id === 'ocular-oral-detail') return ocularOral(u, v, id.endsWith('detail'));
  const [skin, s, t] = id === 'face-detail' ? ['face' as const, u, v] : region(u, v);
  if (id === 'body-color') {
    const pattern = position?.some(Boolean) ? (noise(s*18,t*17,38)-.5)*.065+(noise(s*58,t*45,32)-.5)*.016 : 0;
    const tone = .5 + pattern;
    return [tone, tone - .004, tone - .009, 1];
  }
  if (id==='face-detail'&&!position?.some(Boolean)) return [.5,.5,.5,1];
  const shade = relief(s,t,skin,position);
  if (id === 'face-detail') {
    return [.5 + shade.height * 1.68, .5 - shade.cavity * .98 + shade.healed, .5 + (shade.roughness - .54) * 1.45,
      Math.exp(-1.43 * shade.cavity)];
  }
  const step = .0017;
  const nx = (relief(s - step, t, skin).height - relief(s + step, t, skin).height) * .27;
  const ny = (relief(s, t + step, skin).height - relief(s, t - step, skin).height) * .27;
  return [.5 + .5 * nx, .5 + .5 * nx, .5 + .5 * nx, .5 + .5 * ny];
}

export function bake(recipe: MapRecipe,master?: SurfaceMaster): Pyramid {
  const { width, height, mipCount, channels } = recipe.format;
  const top = image(width, height);
  const id = recipe.id;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = 4 * (y * width + x);
    const u=(x+.5)/width, v=(y+.5)/height;
    const position = master && (id==='face-detail' || id==='body-color') ?
      surfacePosition(master,id==='face-detail'?u*.5:u,id==='face-detail'?v*.5:v) : undefined;
    const value = sample(id,u,v,position);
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
    if (id === 'groom' && next.width < 8) {
      for (let i = 3; i < next.pixels.length; i += 4) next.pixels[i] = 0;
    }
    chain.push(next);
  }
  return chain;
}

function surfacePosition({samples,width,stride}: SurfaceMaster,u: number,v: number): Vec3 {
  const index=(Math.min(width-1,Math.floor(u*width))+width*Math.min(width-1,Math.floor(v*width)))*stride;
  return [samples[index+10],samples[index+11],samples[index+12]];
}

function downsampleSurface(master: SurfaceMaster): SurfaceMaster {
  const { samples, width, stride } = master;
  const side = width / 2;
  const down = new Float32Array(side*side*stride);
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
    const p = (2*y*width+2*x)*stride, q = (y*side+x)*stride;
    for (let k = 0; k < stride; k++) {
      down[q+k] = .25*(samples[p+k]+samples[p+stride+k]+samples[p+width*stride+k]+samples[p+(width+1)*stride+k]);
    }
  }
  return { width: side, samples: down, stride };
}

/** Resolve a continuous comb at delivery resolution before building its mip chain. */
function regularizeComb({samples,width,stride}:SurfaceMaster) {
  const radius=64, temporary=new Float32Array(width*width*2);
  for (let y=0;y<width;y++) for (let x=0;x<width;x++) {
    let dx=0,dy=0;
    for (let q=Math.max(0,x-radius);q<=Math.min(width-1,x+radius);q++) {
      const weight=radius+1-Math.abs(x-q), offset=(y*width+q)*stride;
      const fur=samples[offset+9], influence=.20+.65*fur;
      dx+=weight*(influence*samples[offset+7]+(1-influence));
      dy+=weight*influence*samples[offset+8];
    }
    const i=(y*width+x)*2;
    temporary[i]=dx;
    temporary[i+1]=dy;
  }
  for (let y=0;y<width;y++) for (let x=0;x<width;x++) {
    let dx=0,dy=0;
    for (let q=Math.max(0,y-radius);q<=Math.min(width-1,y+radius);q++) {
      const weight=radius+1-Math.abs(y-q), offset=(q*width+x)*2;
      dx+=weight*temporary[offset];
      dy+=weight*temporary[offset+1];
    }
    const length=Math.hypot(dx,dy);
    const i=(y*width+x)*stride;
    samples[i+7]=length>1e-7 ? dx/length : 1;
    samples[i+8]=length>1e-7 ? dy/length : 0;
  }
}

/** Box-filter full signed normals and comb directions before encoding into RGBA. */
export function surfacePyramids(master: SurfaceMaster) {
  const normal: Pyramid = [], material: Pyramid = [], flow: Pyramid = [];
  let level = downsampleSurface(master);
  while (true) {
    if (level.width===512) regularizeComb(level);
    const { samples, width, stride } = level;
    const n = image(width), m = image(width), f = image(width);
    for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
      const offset = (y*width+x)*stride, dst = (y*width+x)*4;
      const ox = samples[offset], oy = samples[offset+1], oz = samples[offset+2];
      const length = Math.hypot(ox,oy,oz);
      let v = unit([.30*ox,.30*oy,Math.max(.30,oz)]);
      const u = (x+.5)/width, w = (y+.5)/width;
      const anatomical:Vec3=[samples[offset+10],samples[offset+11],samples[offset+12]];
      const painted=width>=512&&anatomical.some(Boolean);
      if (painted) {
        const detail = sample('body-normal',u,w);
        v = unit([v[0]+2*detail[0]-1,v[1]+2*detail[3]-1,v[2]]);
      }
      const fx = samples[offset+7], fy = samples[offset+8];
      const combLength = Math.hypot(fx,fy);
      const comb = combLength > 1e-6 ? [fx/combLength, fy/combLength] : [1,0];
      const skin = region(u,w);
      const pigment = painted ? relief(skin[1],skin[2],skin[0],anatomical) : undefined;
      const rough = clamp(samples[offset+4]+(pigment?.roughness ?? .54)-.54);
      const variance = clamp(1-length);
      n.pixels.fill(byte(.5+.5*v[0]),dst,dst+3);
      n.pixels[dst+3] = byte(.5+.5*v[1]);
      m.pixels[dst] = byte(samples[offset+3]*Math.exp(-1.43*(pigment?.cavity ?? 0)));
      m.pixels[dst+1] = byte(Math.sqrt(rough*rough+variance));
      m.pixels[dst+2] = byte(samples[offset+5]+(pigment?.height ?? 0)*.2);
      m.pixels[dst+3] = byte(samples[offset+6]);
      f.pixels[dst] = byte(.5+.5*comb[0]);
      f.pixels[dst+1] = byte(.5+.5*comb[1]);
      const step = 512/width;
      f.pixels[dst+2] = byte(phase(x*step,y*step));
      f.pixels[dst+3] = byte(samples[offset+9]);
    }
    normal.push(n);
    material.push(m);
    if (width <= 512) flow.push(f);
    if (width === 1) break;
    level = downsampleSurface(level);
  }
  return new Map<MapId,Pyramid>([['body-normal',normal],['body-material',material],['body-flow',flow]]);
}

export async function mipQuality(id: MapId, file: string, pyramid: Pyramid, tools: Tools, scratch: string) {
  const decoded = await transcodePixels(file,join(scratch,id+'-qa.ktx2'),tools);
  const report: { mip:number; psnr?:number; p99?:number; mean?:number }[] = [];
  const vector = (pixels:Uint8Array,i:number): Vec3 => {
    const x=pixels[i]/127.5-1, y=pixels[i+(id==='body-flow' ? 1 : 3)]/127.5-1;
    return unit([x,y,id==='body-normal' ? Math.sqrt(Math.max(0,1-x*x-y*y)) : 0]);
  };
  for (const [mip,image] of pyramid.entries()) {
    const before = image.pixels, after = decoded.layer(0,mip);
    let squared=0,sum=0;
    const error: number[]=[];
    for (let i=0;i<before.length;i+=4) {
      if (id==='body-flow'||id==='body-normal') {
        const a=vector(before,i),b=vector(after,i);
        const angle=Math.acos(clamp(a[0]*b[0]+a[1]*b[1]+a[2]*b[2],-1,1))*180/Math.PI;
        error.push(angle);
        sum+=angle;
      } else for(let k=0;k<3;k++) squared+=(before[i+k]-after[i+k])**2;
    }
    error.sort((a,b)=>a-b);
    report.push(error.length ? {mip,p99:error[Math.ceil(.99*error.length)-1],mean:sum/error.length} :
      {mip,psnr: squared ? 10*Math.log10(65025/(squared/(3*before.length/4))) : 99});
  }
  console.log('Decoded mips',id,JSON.stringify(report));
  invariant(report.every(level => level.psnr === undefined || level.psnr >= 36),
    `${id} RGB mip PSNR: ${JSON.stringify(report)}`);
  invariant(report.every(level => level.p99 === undefined || (id==='body-flow' ? level.p99<=6 : level.p99<=3&&level.mean!<=.8)),
    `${id} angular error: ${JSON.stringify(report)}`);
}

/** UASTC/Zstd levels are independent frames, with no shared supercompression data. */
function withPreciseTail(base:Buffer,tail:Buffer,first:number): Buffer {
  const full=inspectKtx(base), last=inspectKtx(tail);
  const dfd=(buffer:Buffer)=>buffer.subarray(buffer.readUInt32LE(48),buffer.readUInt32LE(48)+buffer.readUInt32LE(52));
  invariant(full.model===166&&last.model===166&&full.compression===2&&last.compression===2&&
    full.layers===1&&last.layers===1&&base.readBigUInt64LE(72)===0n&&tail.readBigUInt64LE(72)===0n&&
    last.width===(full.width>>first)&&last.height===(full.height>>first)&&last.levels===full.levels-first&&
    last.orientation===full.orientation&&dfd(base).equals(dfd(tail)),'Incompatible UASTC mip chain');
  const start=Math.min(...full.levelIndex.map(([offset])=>offset));
  const header=Buffer.from(base.subarray(0,start)), levels:Buffer[]=[];
  let next=start;
  for (let mip=full.levels-1;mip>=0;mip--) {
    const replacement=mip>=first;
    const [offset,length,uncompressed]=(replacement ? last.levelIndex[mip-first] : full.levelIndex[mip]);
    const buffer=replacement ? tail : base;
    const i=80+24*mip;
    header.writeBigUInt64LE(BigInt(next),i);
    header.writeBigUInt64LE(BigInt(length),i+8);
    header.writeBigUInt64LE(BigInt(uncompressed),i+16);
    levels.push(buffer.subarray(offset,offset+length));
    next+=length;
  }
  return Buffer.concat([header,...levels]);
}

async function encodePreciseTail(id:MapId,format:TextureFormat,pyramid:Pyramid,tools:Tools,scratch:string,
  first:number,settings:string[]) {
  const width=format.width>>first,height=format.height>>first,mipCount=format.mipCount-first;
  const [primary,tail]=await Promise.all([
    packTextureFormat(format,[pyramid],settings,tools,scratch),
    packTextureFormat({...format,stem:id+'-precise',width,height,mipCount,fallbackPolicy:'none'},
      [pyramid.slice(first)],precise,tools,scratch),
  ]);
  const ktx=withPreciseTail(primary.ktx,tail.ktx,first);
  const file=join(scratch,id+'-merged.ktx2');
  await writeFile(file,ktx);
  runTool(tools.ktx,['validate',file]);
  await mipQuality(id,file,pyramid,tools,scratch);
  return {ktx,webp:primary.webp};
}

export async function bakeMaps(tools: Tools, scratch: string, master: SurfaceMaster) {
  const surface = surfacePyramids(master);
  const jobs = mapRecipes.map(async recipe => {
    const { id, format, codec, array } = recipe;
    const detail = id === 'face-detail', tier = detail ? 2 : 1;
    const group = detail ? 'chimp/detail' : 'chimp/shared';
    const stem = id === 'ocular-oral-color' ? 'eye-mouth' : id;
    const colorMeta: Record<string, string> = format.colorSpace === 'srgb' ? { colorSpace: 'srgb' } : {};
    const fallback = `cw/${mapRecipes.indexOf(recipe)}`;
    const primary = `chimp/shared/${id}`;
    const texture = { slot: id, width: format.width, height: format.height, mipCount: format.mipCount, layers: 1,
      colorSpace: format.colorSpace, channels: format.channels, orientation: 'rd' as const,
      alphaMode: id === 'groom' ? 'coverage' as const : 'data' as const };
    const gpu = textureGpuBytes(format, codec);
    const pyramid = surface.get(id) ?? bake(recipe,master);
    const checkMips = id.endsWith('color') || id === 'body-flow' || id === 'body-normal';
    const settings = codec === 'etc1s' ? C : codec === 'rgba8' ? U : id === 'body-normal' ? normalEncoding :
      id === 'body-color' ? gradedColor(2,10) : checkMips ? precise : H;
    const tail = id==='ocular-oral-color' ? 3 : id==='body-normal' ? 1 : 0;
    const { ktx, webp } = tail ? await encodePreciseTail(id,format,pyramid,tools,scratch,tail,
      id==='ocular-oral-color'?gradedColor(2,10):settings) :
      await packTextureFormat(format,[pyramid],settings,tools,scratch,checkMips ? file=>mipQuality(id,file,pyramid,tools,scratch) : undefined);
    console.log('Encoded character map',id,ktx.length,webp[0].length);
    withinBytes(id, ktx.length, detail ? 300_000 : 1_600_000);
    const [w, h] = webpDimensions(webp[0]), factor = id === 'diffusion' ? 1 : 2;
    invariant(w === format.width / factor && h === format.height / factor, `Wrong fallback dimensions: ${id}`);
    const files: PackFragment['assets'] = [
      packedAsset({ id: primary, filename: stem + '.ktx2', owner: 'char', kind: 'ktx2', directory: 'textures/chimp',
        group, tier, ...(array ? { array } : {}), ...(detail ? {} : { fallback }), texture, meta: { codec, ...colorMeta, ...(id === 'groom' ? { maxMip: groomMaxMip } : {}) }, gpuBytesByFormat: gpu }, ktx),
      packedAsset({ id: fallback, filename: stem + '.webp', owner: 'char', kind: 'image', directory: 'textures/chimp',
        group: detail ? 'chimp/webp' : group + '-webp', tier, ...(format.colorSpace === 'srgb' ? { meta: colorMeta } : {}), ...(array && !detail ? { array } : {}), ...(detail ? {} : { fallbackOf: primary }),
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
