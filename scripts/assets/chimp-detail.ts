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
import { clamp, mix, type Vec3 } from './pack-glb.ts';

export const smooth = (lo: number, hi: number, x: number) => {
  const t = clamp((x - lo) / (hi - lo));
  return t * t * (3 - 2 * t);
};

export function hash(x: number, y: number, seed: number) {
  let bits = Math.imul(x, 0x45d9f3b) ^ Math.imul(y, 0x119de1f3) ^ Math.imul(seed, 0x27d4eb2d);
  bits = Math.imul(bits ^ (bits >>> 16), 0x45d9f3b);
  return ((bits ^ (bits >>> 16)) >>> 0) / 4294967296;
}

export function noise(x: number, y: number, seed: number) {
  const ix = Math.floor(x), iy = Math.floor(y), u = smooth(0, 1, x - ix), v = smooth(0, 1, y - iy);
  return mix(mix(hash(ix, iy, seed), hash(ix + 1, iy, seed), u),
    mix(hash(ix, iy + 1, seed), hash(ix + 1, iy + 1, seed), u), v);
}

const bell = (x: number) => Math.exp(-x * x);
const lineFold = (offset: number, width: number, weight: number) => weight * bell(offset / width);

function cellDistances(x: number, y: number, seed: number) {
  let first = Infinity, second = Infinity, value = 0;
  const ix = Math.floor(x), iy = Math.floor(y);
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const cx = ix + dx, cy = iy + dy;
    const d = (cx + .12 + .76 * hash(cx, cy, seed) - x) ** 2 + (cy + .12 + .76 * hash(cx, cy, seed + 1) - y) ** 2;
    if (d < first) {
      second = first;
      first = d;
      value = hash(cx, cy, seed + 2);
    } else second = Math.min(second, d);
  }
  return [Math.sqrt(first), Math.sqrt(second), value];
}

export type Skin = 'face' | 'ear' | 'pad' | 'fur' | 'swell';

export function relief(u: number, v: number, skin: Skin, position?: Vec3) {
  const [d, , variation] = cellDistances(u * 88, v * 81, 187);
  const pore = d * 4.1;
  // skin/lib/01_skin_microrelief_and_pores.glsl — Gaussian follicle bowls,
  // annular rims and two rotated sets of flow-warped fine strain lines.
  const pit = (.034 + .045 * variation) * .76 * bell(pore * 1.25);
  const rim = .014 * bell((pore - 1.32) / .59);
  const warp = .63 * Math.sin(u * 12 + v * 8);
  const creaseA = .022 * bell(Math.sin(1.8 * u + 79 * v + warp) / .23);
  const creaseB = .013 * bell(Math.sin(61 * u + 27 * v - warp) / .23);
  let height = rim - pit - creaseA - creaseB;
  let cavity = pit + creaseA + creaseB;
  let roughness = .54 - pit * .5;

  if (skin === 'pad') {
    // skin/lib/02_knuckle_flexion_creases.glsl — neutral flexion, dorsal
    // thickening and finer transverse micro-folds fanning off the primary creases.
    const waist = Math.sin(Math.PI * clamp(u));
    const y = v + .075 * (u - .5) ** 2;
    const folds = waist * (lineFold(y - .28, .014, .075) + lineFold(y - .52, .019, .091) +
      lineFold(y - .70 + .035 * u, .011, .057) + lineFold(y - .57 - .045 * u, .008, .037));
    const pad = .09 * bell((u - .5) / .43) * bell((v - .49) / .30);
    height += pad - folds;
    cavity += folds;
    roughness += pad + folds * .35;
  }
  if (skin === 'face' && position && position[2]>.117) {
    // skin/lib/10_lip_vermilion_border_and_fissures.glsl — lip-aligned
    // anisotropic cells, broken fissures and a narrow wet transition at the seal.
    const x=position[0]/.15, y=(position[1]-1.0905)/.15;
    const lip = bell(y / .051) * bell(x / .245);
    const [a, b] = cellDistances(85*x,14*y,449);
    const fissures = .053 * bell((b - a) / .108) * lip;
    const seal = lineFold(y,.009,.068)*bell(x/.225);
    height -= fissures + seal;
    cavity += fissures + seal;
    roughness -= lip * .115 + seal * .6;
  }
  // skin/lib/09_healed_scar_and_callus_transition.glsl — keep the healed
  // ridge subtle, with compressed keratin islands and a shallow scar shoulder.
  const scar = skin === 'face' ? bell((v - .59 - .31 * (u - .76)) / .018) * bell((u - .76) / .071) : 0;
  const keratin = skin === 'pad' ? smooth(.47, .77, noise(u * 17, v * 10, 232)) : 0;
  const healed = .029 * scar + .025 * keratin;
  height += healed;
  roughness += healed * .8;
  return { height, cavity, roughness, healed };
}

export function iris(x: number, y: number): { color: Vec3; detail: [number, number, number, number] } {
  // animal/lib/01_human_iris_fibres_responding_to_pupil_dilation.glsl:
  // radial stroma, a broken collarette around the pupil, crypt pits and a
  // pigmented limbus. Angular periodicity keeps the fibres continuous.
  const r = Math.hypot(x, y), angle = Math.atan2(y, x);
  const stroma = clamp((r - .132) / .29);
  const phase = angle + .044 * Math.sin(11 * angle + 6 * r) + .019 * Math.sin(29 * angle - r * 9);
  const fibre = .52 * Math.cos(83 * phase + 3 * stroma) + .27 * Math.cos(137 * phase - 5 * stroma);
  const web = .21 * Math.cos(49 * phase + 18 * stroma) * Math.sin(14 * angle - 23 * stroma);
  const collarette = bell((r - .284 - .015 * Math.sin(angle * 19)) / .024);
  const [cell] = cellDistances(x * 47, y * 47, 773);
  const crypt = bell(cell * 5.3) * bell((r - .286) / .092);
  const limbus = smooth(.774, 1, stroma);
  const pigment = clamp(.54 + .21 * fibre + .14 * web + .14 * collarette - .31 * crypt - .44 * limbus);
  const pupil = smooth(.125, .146, r);
  const brown: Vec3 = [.08 + .43 * pigment, .037 + .249 * pigment, .018 + .10 * pigment];
  const limbal = brown.map((c, i) => mix([.012, .009, .008][i], c, pupil)) as Vec3;
  const vesselCurve = Math.sin(angle * 12 + 5 * Math.sin(r * 6 + angle * 4)) +
    .43 * Math.sin(angle * 27 - r * 7);
  const vessels = .38 * bell(vesselCurve * 12) * smooth(.44, .89, r) *
    (.4 + .6 * noise(x * 11, y * 11, 801));
  const sclera: Vec3 = [.43 + vessels * .25, .365 - vessels * .17, .33 - vessels * .13];
  const color = limbal.map((c, i) => mix(c, sclera[i], smooth(.412, .445, r))) as Vec3;
  return { color, detail: [1 - .38 * crypt, .17 + vessels * .22, .5 + .055 * fibre - .16 * crypt, .39] };
}
