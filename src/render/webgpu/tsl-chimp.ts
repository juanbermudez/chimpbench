// Chimpanzee materials of the WebGPU scene: the look of creatures/material.ts (the WebGL2 body) in WGSL, lit through
// the environment's LightBridge instead of three's light list.
//
// One body, four kinds of pass:
//   body    LOD 0 to 3 and the portrait instance. Skinned from the row texture, then shaded by two native functions
//           (the surface, then its light) with the bridge's samples taken between them.
//   shell   the same shading on the coat's halo layers, with the strand tips cut by a dither.
//   shadow  position only, for the caster proxy.
//   x-ray   fill and outline of the animals the canopy hides.
//
// Limits that shape this file (WebGPU defaults, which is all the device is asked for):
//   8 vertex buffers   a body has seven per-vertex attributes, so they are packed into one buffer when a mesh is
//                      bound (packBody). With the per-instance ones a draw then uses three or four.
//   16 varyings        the per-animal parameter texels are read again in the fragment stage, by slot, instead of
//                      being passed down, and small values ride in the w of the vectors that are passed.
//   6 samplers         the row texture is read with textureLoad and needs none.
//
// The two shading functions share a module-scope record (chimp) the way the GLSL shared its globals. The second takes
// the first one's result as an argument, so it can only be emitted after it.
import * as T from 'three/webgpu';
import {
  Fn, attribute, cameraPosition, cameraProjectionMatrix, cameraViewMatrix, float, int, mix, mrt, normalGeometry, normalLocal, positionGeometry,
  positionWorld, reference, screenCoordinate, smoothstep, step, texture, varyingProperty, vec2, vec3, vec4, wgsl, wgslFn,
} from 'three/tsl';
import { EAR, EYE, PORTRAIT_NOSTRIL } from '../creatures/body';
import { BODY_STATE, EYE_FRONT, EYE_RIM, FINGERTIP, PALM, SHOULDER } from '../creatures/material';
import { ARM_ABDUCT, B, ROW } from '../creatures/rig';
import type { LightBridge } from './env-bridge-stub';
import { PARTIAL_COVER } from './traa';
import { REACTIVE, frameSeed, sceneOutputs } from './webgpu-post';

type Holder<V> = { value: V };
/** The creature layer's look values, written once a frame (creatures.ts setChimpLight) and read here where they live. */
export interface ChimpLook {
  uWet: Holder<number>; uFill: Holder<T.Color>; uRim: Holder<T.Color>; uExposure: Holder<number>; uSkyBounce: Holder<number>;
}
/** The creature layer's x-ray state. */
export interface XrayLook {
  uOpacity: Holder<number>; uViewport: Holder<T.Vector2>; uBias: Holder<number>; uLine: Holder<T.Color>; uFillK: Holder<number>;
  uLens: Holder<T.Vector4>; uLensAspect: Holder<number>;
}
export interface ChimpMaterials {
  readonly body: T.NodeMaterial;
  /** The body beneath a coat of locks. */
  readonly under: T.NodeMaterial;
  readonly shell: T.NodeMaterial;
  readonly shadow: T.NodeMaterial;
  readonly xrayFill: T.NodeMaterial;
  readonly xrayLine: T.NodeMaterial;
  dispose(): void;
}

const f = (x: number) => x.toFixed(5); // a number as a WGSL float literal
const v3 = (v: readonly number[]) => `vec3f(${v.map(f).join(', ')})`;
const EYE_A = EYE.r + EYE_RIM[0], RIM_W = EYE_RIM[1] - EYE_RIM[0];

// ---------------------------------------------------------------------------------------------------------------
// Shared WGSL.

// Value noise of the bind position, and a unit vector across a normal. Both stages use them.
export const NOISE = wgsl(/* wgsl */`
fn chimpHash(q: vec3f) -> f32 {
  var p = fract(q * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
fn chimpNoise(x: vec3f) -> f32 {
  let i = floor(x);
  var w = fract(x);
  w = w * w * (3.0 - 2.0 * w);
  return mix(mix(mix(chimpHash(i), chimpHash(i + vec3f(1.0, 0.0, 0.0)), w.x), mix(chimpHash(i + vec3f(0.0, 1.0, 0.0)), chimpHash(i + vec3f(1.0, 1.0, 0.0)), w.x), w.y),
             mix(mix(chimpHash(i + vec3f(0.0, 0.0, 1.0)), chimpHash(i + vec3f(1.0, 0.0, 1.0)), w.x), mix(chimpHash(i + vec3f(0.0, 1.0, 1.0)), chimpHash(i + vec3f(1.0, 1.0, 1.0)), w.x), w.y), w.z);
}
// 1 along the lines where the noise crosses its middle, 0 a little way off them.
fn chimpCrack(p: vec3f) -> f32 {
  let away = abs(chimpNoise(p) - 0.5);
  return 1.0 - smoothstep(0.0, 0.16, away);
}
fn chimpPerp(n: vec3f) -> vec3f {
  let a = abs(n);
  var basis = vec3f(0.0, 0.0, 1.0);
  if (a.x <= min(a.y, a.z)) { basis = vec3f(1.0, 0.0, 0.0); } else if (a.y < a.z) { basis = vec3f(0.0, 1.0, 0.0); }
  return normalize(cross(n, basis));
}
`);

// One bone of one animal: four texels of its row.
const BONE = wgsl(/* wgsl */`
fn chimpBone(rows: texture_2d<f32>, slot: i32, index: f32) -> mat4x4f {
  let x = i32(index + 0.5) * 4;
  return mat4x4f(textureLoad(rows, vec2i(x, slot), 0), textureLoad(rows, vec2i(x + 1, slot), 0), textureLoad(rows, vec2i(x + 2, slot), 0), textureLoad(rows, vec2i(x + 3, slot), 0));
}
`);

// ---------------------------------------------------------------------------------------------------------------
// Vertex stage.

export const rowTexel = wgslFn(/* wgsl */`
fn chimpRow(rows: texture_2d<f32>, slot: f32, texel: i32) -> vec4f {
  return textureLoad(rows, vec2i(texel, i32(slot + 0.5)), 0);
}`);

export const skinMatrix = wgslFn(/* wgsl */`
fn chimpSkin(rows: texture_2d<f32>, slot: f32, indices: vec4f, weights: vec4f) -> mat4x4f {
  let s = i32(slot + 0.5);
  return chimpBone(rows, s, indices.x) * weights.x + chimpBone(rows, s, indices.y) * weights.y
       + chimpBone(rows, s, indices.z) * weights.z + chimpBone(rows, s, indices.w) * weights.w;
}`, [BONE]);

// The body's state on the bind surface (creatures/material.ts SKIN_VERTEX): x is how far the vertex moves along its
// bind normal, in bind metres, for the coat on end or sleek, the belly, the flanks, the breath, a swelling and the
// infant's tuft; y is the coat mask there (where hair can stand).
export const bodyRaise = wgslFn(/* wgsl */`
fn chimpRaise(p: vec3f, regA: vec4f, regB: vec4f, regC: vec4f, p2: vec4f, p6: vec4f) -> vec2f {
  let furM = 1.0 - clamp(regA.x, 0.0, 1.0);
  let ax = abs(p.x);
  let armM = smoothstep(0.125, 0.165, ax) * smoothstep(0.5, 0.82, p.y) * (1.0 - smoothstep(1.03, 1.08, p.y));
  let lowM = (1.0 - smoothstep(-0.07, -0.01, p.z)) * smoothstep(0.55, 0.66, p.y) * (1.0 - smoothstep(0.72, 0.84, p.y)) * (1.0 - smoothstep(0.1, 0.15, ax));
  let crownM = smoothstep(1.15, 1.205, p.y) * (1.0 - smoothstep(0.015, 0.075, p.z)) * (1.0 - clamp(p2.w * regB.z, 0.0, 1.0));
  let back = select(regC.y, regA.y, regC.w == -9.0); // card lift comes from the root, regC.y is its seed
  let coatM = furM * max(max(back, lowM * 0.6), max(armM * 0.9, crownM * 0.5));
  var coat = 0.0;
  if (p2.x > 0.004) {
    let tuft = smoothstep(0.25, 0.75, 0.65 * chimpNoise(p * vec3f(24.0, 10.0, 24.0)) + 0.35 * chimpNoise(p * vec3f(50.0, 22.0, 50.0) + 7.3));
    coat = p2.x * coatM * (0.7 + 0.3 * tuft) * ${f(BODY_STATE.COAT_RAISE)};
  } else if (p2.x < -0.004) {
    coat = max(p2.x, -1.0) * coatM * ${f(BODY_STATE.COAT_SLEEK)};
  }
  let bellyM = 1.0 - smoothstep(0.55, 1.2, length(vec3f(p.x / 0.135, (p.y - 0.715) / 0.135, (p.z - 0.075) / 0.105)));
  let flankM = smoothstep(0.055, 0.105, ax) * (1.0 - smoothstep(0.135, 0.15, ax)) * (1.0 - smoothstep(0.6, 1.15, length(vec2f((p.y - 0.705) / 0.12, (p.z + 0.005) / 0.115))));
  let chestM = (1.0 - smoothstep(0.6, 1.2, length(vec3f(p.x / 0.15, (p.y - 0.88) / 0.14, (p.z - 0.01) / 0.14)))) * (1.0 - smoothstep(0.135, 0.155, ax));
  let body = bellyM * (max(p6.x, 0.0) * ${f(BODY_STATE.BELLY_FULL)} + min(p6.x, 0.0) * ${f(BODY_STATE.BELLY_EMPTY)}) + flankM * p6.y * ${f(BODY_STATE.FLANK)}
           + p6.z * (chestM * ${f(BODY_STATE.BREATH_CHEST)} + bellyM * ${f(BODY_STATE.BREATH_BELLY)});
  return vec2f(coat + body + max(p2.y, 0.0) * regA.w * 0.05 * (0.6 + 0.4 * regA.w) + max(-p2.y, 0.0) * regB.x * 0.016, coatM);
}`, [NOISE]);

// The animal's own face (creatures/face.ts FACE: a, b, c are its rows, in standard deviations). The head is bent in bind
// space before it is posed, so every level, the coat and the shadow agree, and the paint, which reads the undeformed
// bind point, stays on its features. The amplitudes are the spreads measured on photographed faces, on this head.
const FACE_MOVE = wgsl(/* wgsl */`
fn chimpFaceMove(p: vec3f, a: vec4f, b: vec4f, c: vec4f) -> vec3f {
  let whole = smoothstep(1.030, 1.100, p.y + 0.8 * max(p.z - 0.02, 0.0));
  let ax = abs(p.x);
  let s = clamp(p.x / 0.012, -1.0, 1.0);
  let ahead = smoothstep(0.030, 0.090, p.z);
  var d = vec3f(p.x * 0.052 * a.x, (1.150 - p.y) * 0.052 * a.x, 0.0);
  // The eyes move whole, lids and globe together.
  let q = vec3f(ax - ${f(EYE.c[0])}, p.y - ${f(EYE.c[1])}, 0.6 * (p.z - ${f(EYE.c[2])}));
  d.x += s * 0.0015 * a.y * (1.0 - smoothstep(0.016, 0.036, length(q)));
  let n = vec2f((p.y - 1.134) / 0.013, (p.z - 0.137) / 0.024);
  d.x += p.x * 0.125 * a.z * exp(-dot(n, n) - pow(ax / 0.032, 4.0));
  // Nose to chin, the upper lip's part of it, and the width of the mouth.
  let lower = 1.0 - smoothstep(1.060, 1.130, p.y);
  d.y -= 0.0046 * a.w * lower * ahead;
  d.y -= 0.0032 * b.x * smoothstep(1.058, 1.090, p.y) * (1.0 - smoothstep(1.095, 1.130, p.y)) * smoothstep(0.080, 0.110, p.z);
  let m = (p.y - 1.091) / 0.022;
  d.x += p.x * 0.090 * b.y * exp(-m * m) * smoothstep(0.060, 0.110, p.z);
  let ear = smoothstep(0.066, 0.084, ax) * smoothstep(1.085, 1.110, p.y);
  d += ear * b.z * vec3f(s * 0.0075, (p.y - 1.146) * 0.075, (p.z - 0.030) * 0.075);
  d.z += 0.0060 * b.w * smoothstep(0.085, 0.150, p.z) * (1.0 - smoothstep(1.125, 1.168, p.y));
  let r = (p.y - 1.176) / 0.0105;
  d += c.x * exp(-r * r) * smoothstep(0.060, 0.100, p.z) * vec3f(0.0, -0.0010, 0.0030);
  let k = vec2f((p.y - 1.118) / 0.024, (p.z - 0.070) / 0.030);
  d.x += s * 0.0050 * c.y * exp(-dot(k, k)) * smoothstep(0.020, 0.045, ax);
  // No face is quite even: the jaw sits a little to one side and one eye a little higher.
  d.x += 0.0022 * c.z * lower * ahead;
  d.y += 0.0011 * c.z * clamp(p.x / 0.03, -1.0, 1.0) * smoothstep(1.128, 1.146, p.y) * ahead;
  return d * whole;
}`);
/** Where a bind point of the head goes: add it to the point. Nothing below the throat moves, nor any face of zeros. */
export const faceMove = wgslFn(/* wgsl */`
fn chimpFace(p: vec3f, a: vec4f, b: vec4f, c: vec4f) -> vec3f {
  if (p.y < 1.0 || dot(a, a) + dot(b, b) + dot(c.xyz, c.xyz) == 0.0) { return vec3f(0.0); }
  return chimpFaceMove(p, a, b, c);
}`, [FACE_MOVE]);
/** The bind normal after faceMove, from the slope of the move. */
export const faceNormal = wgslFn(/* wgsl */`
fn chimpFaceNormal(p: vec3f, n: vec3f, a: vec4f, b: vec4f, c: vec4f) -> vec3f {
  if (p.y < 1.0 || dot(a, a) + dot(b, b) + dot(c.xyz, c.xyz) == 0.0) { return n; }
  let e = 0.0015;
  let at = chimpFaceMove(p, a, b, c);
  let slope = vec3f(dot(n, chimpFaceMove(p + vec3f(e, 0.0, 0.0), a, b, c) - at), dot(n, chimpFaceMove(p + vec3f(0.0, e, 0.0), a, b, c) - at),
    dot(n, chimpFaceMove(p + vec3f(0.0, 0.0, e), a, b, c) - at)) / e;
  return normalize(n - slope) * length(n);
}`, [FACE_MOVE]);

// Inverse transpose up to length. Blended rotations can collapse an axis at a folded joint.
export const skinNormal = wgslFn(/* wgsl */`
fn chimpSkinNormal(m: mat4x4f, n: vec3f) -> vec3f {
  let a = m[0].xyz;
  let b = m[1].xyz;
  let c = m[2].xyz;
  let bc = cross(b, c);
  let det = dot(a, bc);
  if (abs(det) < 1e-6) {
    let plain = a * n.x + b * n.y + c * n.z;
    if (dot(plain, plain) > 1e-12) { return normalize(plain); }
    return n;
  }
  return normalize(bc * n.x + cross(c, a) * n.y + cross(a, b) * n.z) * sign(det);
}`);

// The direction hair lies in at rest: down the body, and back over the crown.
const restTangent = wgslFn(/* wgsl */`
fn chimpRestT(n: vec3f, y: f32) -> vec3f {
  let down = n * n.y - vec3f(0.0, 1.0, 0.0);
  let len = length(down);
  var t = chimpPerp(n);
  if (len > 1e-5) { t = down / len; }
  if (n.y <= -0.5 || y <= 1.105) { return t; }
  let cap = vec3f(0.0, 0.0, -1.0) + n.z * (n + vec3f(0.0, 1.0, 0.0)) / (1.0 + n.y);
  let w = smoothstep(1.105, 1.17, y);
  if (len <= 1e-5 || w >= 1.0) { return cap; }
  let angle = w * atan2(dot(cross(t, cap), n), dot(t, cap));
  return t * cos(angle) + cross(n, t) * sin(angle);
}`, [NOISE]);

// A groomer's hand on the coat: the drawn palm and fingertip of the animal in row (groomer - 1) press the hair they
// are over and comb it along the stroke (P7). Returns the hair direction with the stroke's sweep added, and in w how
// far the coat is pressed down here.
export const groomStroke = wgslFn(/* wgsl */`
fn chimpStroke(rows: texture_2d<f32>, slot: f32, groomer: f32, moved: vec3f, normal: vec3f, tangent: vec3f, furM: f32) -> vec4f {
  if (groomer <= 0.0) { return vec4f(tangent, 0.0); }
  let other = i32(groomer) - 1;
  let left = chimpBone(rows, other, ${f(B.handL)});
  let right = chimpBone(rows, other, ${f(B.fingR2)});
  let stroke = textureLoad(rows, vec2i(${ROW.P7}, i32(slot + 0.5)), 0);
  let dl = moved - (left * vec4f(${v3(PALM)}, 1.0)).xyz;
  let dr = moved - (right * vec4f(${v3(FINGERTIP)}, 1.0)).xyz;
  let span = max(0.001, 0.09 * length(left[1].xyz));
  let hold = stroke.w * (1.0 - smoothstep(0.3 * span, span, length(dl)));
  let comb = 1.0 - smoothstep(0.24 * span, 0.90 * span, length(dr));
  let pressed = furM * max(0.55 * hold, comb * length(stroke.xyz));
  // Hair has an axis, not a directed arrow: bend toward the nearer orientation, so a downward stroke cannot cancel
  // an upward strand.
  let sweep = stroke.xyz - normal * dot(normal, stroke.xyz);
  var side = 1.0;
  if (dot(tangent, sweep) < 0.0) { side = -1.0; }
  return vec4f(tangent + sweep * side * (1.4 * length(tangent) * furM * comb), pressed);
}`, [BONE]);

const hairTangent = wgslFn(/* wgsl */`
fn chimpTangent(t: vec3f, n: vec3f) -> vec3f {
  let across = t - n * dot(n, t);
  if (dot(across, across) > 1e-10) { return normalize(across); }
  return chimpPerp(n);
}`, [NOISE]);

// How far a halo layer stands off the skinned surface, in world metres: shorter when wet or on bare skin, further out
// over a raised coat and lying in on a sleeked one.
const shellReach = wgslFn(/* wgsl */`
fn chimpShellReach(layer: f32, pressed: f32, regA: vec4f, p2: vec4f, coatM: f32, wetAll: f32, bones: mat4x4f) -> f32 {
  return layer * (1.0 - 0.65 * pressed) * (0.004 + 0.007 * (1.0 - clamp(regA.x, 0.0, 1.0))) * mix(1.0, 0.55, wetAll)
    * (1.0 + clamp(p2.x, 0.0, 1.0) * 1.2 * coatM + clamp(p2.x, -1.0, 0.0) * 0.7) * length(bones[1].xyz);
}`);

// ---------------------------------------------------------------------------------------------------------------
// Fragment stage.

const SURFACE = wgsl(/* wgsl */`
struct ChimpSurface {
  albedo: vec3f, roughness: f32,
  normal: vec3f, occlusion: f32,
  hairN: vec3f, hairK: f32,
  hairT: vec3f, hairShift: f32,
  hairTint: vec3f, wet: f32,
  corneaN: vec3f, cornea: f32,
  coat: vec3f, fur: f32,
  skin: f32, eye: f32, vent: f32, limbSkin: f32,
  lum: f32, dim: f32, strand: f32, raised: f32,
  sleek: f32, apex: f32, ear: f32, eyePx: f32,
  bindY: f32, shell: f32, guardTip: f32, reactive: f32,
}
var<private> chimp: ChimpSurface;

// 1 where a pattern with this footprint (the screen-space change of its coordinate) can still be drawn, falling to 0
// before it aliases.
fn chimpSeen(footprint: vec3f, lo: f32, hi: f32) -> f32 {
  return 1.0 - smoothstep(lo, hi, max(footprint.x, max(footprint.y, footprint.z)));
}
fn chimpFiltered(p: vec3f, footprint: vec3f) -> f32 { return 0.5 + (chimpNoise(p) - 0.5) * chimpSeen(footprint, 0.2, 0.5); }
// Interleaved gradient noise that moves from frame to frame: any 3x3 block holds an even spread of thresholds, so the
// temporal resolve averages a fade into a blend instead of showing a screen-door. A surface cut by it says so in
// place of a reactivity (traa.ts PARTIAL_COVER): the pattern needs its history to average out.
fn chimpDither(p: vec2f, frame: f32) -> f32 {
  return fract(52.9829189 * fract(dot(floor(p) + 5.588238 * frame, vec2f(0.06711056, 0.00583715))));
}
`, [NOISE]);

/**
 * The surface at this fragment (creatures/material.ts, from color_fragment to the dither): coat and skin colour with
 * every individual difference, the eye, the mouth, roughness, the shading normal and the hair frame. Fills `chimp` and
 * returns the shading normal (world) and the roughness, which is what the environment's samples need. Derivatives are
 * all taken before the discard.
 */
function surfaceFn(shell: boolean) {
  return wgslFn(/* wgsl */`
fn chimp${shell ? 'Shell' : 'Body'}Surface(rows: texture_2d<f32>, regA: vec4f, regB: vec4f, regC: vec4f, bindFade: vec4f, hair: vec4f, eyeShell: vec4f,
    normalSlot: vec4f, world: vec3f, view: vec3f, pixel: vec2f, frame: f32, wetAll: f32) -> vec4f {
  let slot = i32(normalSlot.w + 0.5);
  let p0 = textureLoad(rows, vec2i(${ROW.P0}, slot), 0);
  let p1 = textureLoad(rows, vec2i(${ROW.P1}, slot), 0);
  let p2 = textureLoad(rows, vec2i(${ROW.P2}, slot), 0);
  let p3 = textureLoad(rows, vec2i(${ROW.P3}, slot), 0);
  let p4 = textureLoad(rows, vec2i(${ROW.P4}, slot), 0);
  let p5 = textureLoad(rows, vec2i(${ROW.P5}, slot), 0);
  // Pattern of the skin and its seed (creatures/face.ts MARKS); 0 is the pattern every animal had before.
  let marks = textureLoad(rows, vec2i(${ROW.P13}, slot), 0).w;
  let bind = bindFade.xyz;
  let bw = fwidth(bind);
  let shellK = eyeShell.w;

  // Coat.
  let part = round(-regC.w);
  let clumpP = bind * vec3f(60.0, 9.0, 60.0);
  let rawClump = chimpNoise(clumpP);
  let clumpK = chimpSeen(bw * vec3f(60.0, 9.0, 60.0), 0.18, 0.5);
  let clump = mix(0.5, rawClump, clumpK);
  // Sweep the hair back from the cheek and over the crown. Filter across the
  // fibres so steep cheek normals do not wash the hairline out to a solid band.
  let head = select(0.0, smoothstep(0.048, 0.077, bind.z), part == 2.0 || (part < 2.0 && bind.y > 1.04));
  let cap = smoothstep(1.16, 1.21, bind.y);
  let acrossCoat = abs(bind.x) - 0.14 * (bind.y - 1.12) + (1.0 - cap) * 0.5 * (0.09 - bind.z);
  let headP = vec3f(acrossCoat * 760.0 + 4.5 * rawClump, 120.0 * bind.y, 105.0 * bind.z);
  let strandP = select(bind * vec3f(300.0, 22.0, 300.0) + vec3f(3.0 * rawClump, 0.0, 0.0), headP, head > 0.0);
  let rawStrand = chimpNoise(strandP);
  let strandK = chimpSeen(fwidth(strandP), 0.18, 0.5);
  let strand = mix(0.5, rawStrand, strandK);
  let card = part == 9.0;
  let rootToTip = clamp(1.0 - regC.z, 0.0, 1.0);
  let rootDepth = select(1.0, smoothstep(0.06, 0.62, rootToTip), card);
  let skinBase = clamp(regA.x + p2.w * regB.z, 0.0, 1.0);
  let skinM = clamp(skinBase + head * (2.25 * (strand - 0.5) + 1.25 * (clump - 0.5)) * skinBase * (1.0 - skinBase), 0.0, 1.0);
  let fur = 1.0 - skinM;
  let wet = wetAll * fur;
  let crown = smoothstep(1.105, 1.17, bind.y) * fur;
  // Wet hair clumps into dark wicks with lighter partings.
  let strandV = mix(strand, smoothstep(0.35, 0.65, clump), wet * 0.6);
  var furCol = p0.rgb * mix(0.7 + 0.5 * strandV, 0.60 + 1.05 * strandV, head) * (0.82 + 0.36 * clump);
  // Ventral chest and belly: sparse hair over dark skin, not a furred sheen.
  let vent = smoothstep(0.035, 0.085, bind.z) * smoothstep(0.6, 0.68, bind.y) * (1.0 - smoothstep(0.96, 1.02, bind.y)) * (1.0 - smoothstep(0.085, 0.125, abs(bind.x)));
  furCol = mix(furCol, mix(p1.rgb * 0.5, p0.rgb * 0.9, 0.55 + 0.35 * strandV), vent * 0.85);
  // Keep the individual coat value and strand detail; pull red and blue extremes toward umber.
  furCol = mix(furCol, dot(furCol, vec3f(0.2126, 0.7152, 0.0722)) * vec3f(1.14, 0.98, 0.78), 0.46);
  // Graying: soft grizzled patches, strongest on the lower back, thighs and chin.
  let grizzle = chimpFiltered(bind * 5.0, bw * 5.0) * 0.6 + chimpFiltered(bind * 11.0, bw * 11.0) * 0.4;
  var gray = p0.a * clamp(regB.y * 0.7 + 0.25, 0.0, 1.0) * smoothstep(0.42, 0.72, grizzle + regB.y * 0.15) * (0.85 + 0.3 * clump);
  gray = clamp(gray * (1.0 - vent * 0.6), 0.0, 0.6);
  furCol = mix(furCol, vec3f(0.15, 0.14, 0.125), gray);
  // P2.y is the swelling (above 0) or the infant's tail tuft (below 0); P2.z is the pale chin beard.
  let tuft = max(-p2.y, 0.0) * smoothstep(0.3, 0.75, regB.x * (0.55 + 0.9 * strandV) + 0.25 * (clump - 0.5));
  furCol = mix(furCol, vec3f(0.78, 0.76, 0.70) * (0.8 + 0.3 * strand), clamp(tuft, 0.0, 1.0));
  furCol = mix(furCol, vec3f(0.46, 0.44, 0.40) * (0.75 + 0.5 * strand), clamp(0.2 * p2.z * select(regC.z, 0.0, part == 9.0) * (0.4 + 0.8 * strand) * fur * smoothstep(0.055, 0.085, bind.z), 0.0, 0.85));

  // Skin.
  let pores = vec2f(chimpNoise(bind * 90.0), chimpNoise(bind * 260.0)) - 0.5;
  let poreK = vec2f(0.6 * chimpSeen(bw * 90.0, 0.2, 0.5), 0.4 * chimpSeen(bw * 260.0, 0.2, 0.5));
  let mot = fract(p1.a);
  let grin = floor(p1.a) / 15.0;
  var skinCol = p1.rgb * (0.86 + 0.28 * mix(0.5, 0.5 + dot(pores, poreK), mot));
  // Age freckling: dark spots on the face, faded out before they alias. Some animals are freckled all over.
  let own = fract(marks) * vec3f(61.0, 37.0, 83.0);
  // Turned off the axes and stirred, so that no patch shows the grid the noise is made on.
  let stir = vec3f(bind.x + 0.55 * bind.y, bind.y - 0.55 * bind.x + 0.35 * bind.z, bind.z - 0.35 * bind.y) + 0.011 * chimpNoise(bind * 74.0 + own);
  let spotted = marks >= 3.0;
  let spots = select(smoothstep(0.66, 0.80, chimpNoise(bind * 320.0)), smoothstep(0.56, 0.86, chimpNoise(stir * 210.0 + own)), spotted);
  skinCol *= 1.0 - select(0.5, 0.20, part == 2.0) * spots * select(mot, max(mot, 0.8), spotted) * chimpSeen(bw * 320.0, 0.3, 0.8);
  // Palms, soles, fingers and toes: thicker, darker skin than the face in juveniles and adults (P5.x).
  let limbSkin = 1.0 - smoothstep(0.45, 0.55, bind.y);
  let adultSkin = p5.x;
  skinCol *= mix(1.0, 0.62, limbSkin * adultSkin);
  skinCol = mix(skinCol, dot(skinCol, vec3f(0.2126, 0.7152, 0.0722)) * vec3f(1.10, 0.98, 0.86), 0.68 * limbSkin * adultSkin);
  // Skin transitions ride the same bind-space landmarks as the iris and muzzle.
  let eyeD = vec3f(abs(bind.x) - ${f(EYE.c[0])}, bind.y - ${f(EYE.c[1])}, bind.z - ${f(EYE.c[2])});
  let face = smoothstep(0.078, 0.105, bind.z) * skinM;
  let socket = face * (1.0 - smoothstep(0.52, 1.0, length(eyeD.xy / vec2f(0.027, 0.021))));
  let bridge = face * (1.0 - smoothstep(0.3, 1.0, length(vec2f(bind.x, bind.y - 1.148) / vec2f(0.016, 0.025))));
  let apex = face * (1.0 - smoothstep(0.4, 1.0, length(vec2f(eyeD.x, bind.y - 1.180) / vec2f(0.033, 0.014))));
  let pigment = mix(0.55, 1.0, adultSkin);
  // Pigment comes in patches: charcoal over the brow and round the eyes, thinner on the muzzle, freckled between. How
  // much of each differs: a dark mask round the eyes, an even skin, wide blotches, or freckles alone.
  let pattern = floor(marks);
  let mix4 = select(select(select(vec3f(0.62, 1.6, 0.42), vec3f(0.18, 0.7, 0.46), pattern == 1.0), vec3f(0.35, 2.6, 0.45), pattern == 2.0), vec3f(0.12, 0.9, 0.46), pattern == 3.0);
  let patches = 0.62 * chimpNoise(stir * select(46.0, 32.0, pattern == 2.0) + own) + 0.38 * chimpNoise(stir * 104.0 + own);
  let dusk = max(1.0 - smoothstep(0.011, 0.030, length(eyeD.xy * vec2f(0.8, 1.0))), smoothstep(1.166, 1.174, bind.y));
  let depth = clamp(mix4.x * dusk + mix4.y * (patches - mix4.z), 0.0, 1.0) * mix(0.55, 1.0, mot) * (0.35 + 0.65 * adultSkin) * smoothstep(1.03, 1.05, bind.y) * skinM;
  skinCol = mix(skinCol, skinCol * vec3f(0.34, 0.37, 0.43), depth);
  skinCol *= 1.0 + pigment * (0.08 * bridge + 0.10 * apex - vec3f(0.17, 0.23, 0.25) * socket);
  // Fibres at the root receive less light from their neighbours. Tip
  // scattering brings back detail under rim light without lifting the whole coat.
  let rootShade = mix(vec3f(0.54, 0.53, 0.53), vec3f(1.08, 1.025, 0.97), rootDepth);
  var col = mix(furCol * select(vec3f(1.0), rootShade, card), skinCol, skinM);
  col = mix(col, p1.rgb * vec3f(0.78, 0.66, 0.66), regA.z * 0.8);
  let nose = vec2f((abs(bind.x) - ${f(PORTRAIT_NOSTRIL[0])}) * 1.3, (bind.y - ${f(PORTRAIT_NOSTRIL[1] - 0.0008)}) * 1.05);
  // (The opening is a hollow: its floor lies a centimetre behind the tip of the nose.)
  let nostril = (1.0 - smoothstep(0.0048, 0.0070, length(nose))) * smoothstep(0.118, 0.126, bind.z) * skinM;
  col *= 1.0 - 0.9 * nostril;
  // The parting of the lips.
  col *= 1.0 - 0.62 * (1.0 - smoothstep(0.0006, 0.0022, abs(bind.y - 1.0905))) * (1.0 - smoothstep(0.034, 0.040, abs(bind.x))) * smoothstep(0.108, 0.118, bind.z) * skinM * chimpSeen(bw * 300.0, 0.4, 1.2);
  // Fingers and toes are one slab in the mesh, so the gaps between them are dark grooves in bind space, faded before
  // they alias. The arm's bind abduction is undone first so the grooves run along the fingers.
  let hp = vec2f(abs(bind.x) - ${f(SHOULDER[0])}, bind.y - ${f(SHOULDER[1])});
  let hu = vec2f(hp.x * ${f(Math.cos(ARM_ABDUCT))} + hp.y * ${f(Math.sin(ARM_ABDUCT))} + ${f(SHOULDER[0])}, -hp.x * ${f(Math.sin(ARM_ABDUCT))} + hp.y * ${f(Math.cos(ARM_ABDUCT))} + ${f(SHOULDER[1])});
  let fx = hu.x - 0.244;
  let fg = min(abs(fx), min(abs(fx - 0.01475), abs(fx + 0.01475)));
  let fingers = (1.0 - smoothstep(0.0007, 0.0024, fg)) * (1.0 - smoothstep(0.35, 0.366, hu.y)) * step(0.24, hu.y) * step(abs(fx), 0.03) * (1.0 - smoothstep(0.35, 0.9, fwidth(fx) / 0.0024));
  let tx = abs(bind.x);
  let tg = min(abs(tx - 0.0885), min(abs(tx - 0.0995), abs(tx - 0.11)));
  let toes = (1.0 - smoothstep(0.0006, 0.0022, tg)) * smoothstep(0.106, 0.118, bind.z);
  let ha = vec2f(tx - 0.0775, bind.z - 0.086);
  let hb = vec2f(-0.0075, 0.036);
  let hall = 1.0 - smoothstep(0.0007, 0.0024, length(ha - hb * clamp(dot(ha, hb) / dot(hb, hb), 0.0, 1.0)));
  let feet = max(toes, hall) * step(bind.y, 0.07) * (1.0 - smoothstep(0.35, 0.9, fwidth(tx) / 0.0022));
  // (The close-up levels have real gaps there: creatures/limbs.ts, whose digits also say where on them a point lies.)
  let fineLimb = regA.y > 0.8;
  let digit = regA.y > 0.99;
  let fromTip = (regA.y - 1.0) * 20.0;   // in half widths of the digit
  col *= 1.0 - select(0.72, 0.0, fineLimb) * max(fingers, feet) * smoothstep(0.3, 0.7, skinM);
  // The nail: a short dark plate, paler at its free edge, in a fold of skin.
  let nailAt = vec2f(regC.x / 0.56, (fromTip - 0.98) / 0.68);
  let nailR = sqrt(sqrt(dot(nailAt * nailAt, nailAt * nailAt)));
  let nailSoft = max(0.06, 0.7 * fwidth(nailR));
  let nail = select(0.0, (1.0 - smoothstep(1.0 - nailSoft, 1.0 + nailSoft, nailR)) * smoothstep(0.0, 0.2, regC.z), digit);
  let cuticle = select(0.0, (1.0 - smoothstep(0.03, 0.20, abs(nailR - 1.06))) * smoothstep(0.1, 0.4, regC.z), digit);
  // Ear hollow: painted on the outer face of the solid ear plate, darker toward its middle.
  let eq = vec3f(abs(bind.x) - ${f(EAR.c[0])}, bind.y - ${f(EAR.c[1])}, bind.z - ${f(EAR.c[2])});
  let elx = eq.x * ${f(Math.cos(EAR.rotY))} - eq.z * ${f(Math.sin(EAR.rotY))};
  let elz = eq.x * ${f(Math.sin(EAR.rotY))} + eq.z * ${f(Math.cos(EAR.rotY))};
  let concha = (1.0 - smoothstep(0.45, 1.0, length(vec2f((eq.y - ${f(EAR.concha.c[0])}) / ${f(EAR.concha.r[0])}, (elz - ${f(EAR.concha.c[1])}) / ${f(EAR.concha.r[1])})))) * smoothstep(0.0015, 0.005, elx) * step(length(eq), 0.045);
  // Old wounds (creatures/face.ts woundsOf). A nick, a split or a missing piece is cut out of the ear's free rim, from
  // over the top round to the lobe, through both its faces; the edge healed pale. A scar is a thin pale seam.
  var torn = false;
  var healed = 0.0;
  let wounds = i32(textureLoad(rows, vec2i(${ROW.P10}, slot), 0).w + 0.5);
  if (wounds > 0 && bind.y > 1.05) {
    let tear = select(wounds >> 4u, wounds, bind.x > 0.0) & 15;
    if (tear > 0 && elx > -0.010 && length(eq) < 0.05) {
      let kind = (tear - 1) % 3;
      let rim = vec2f(elz / ${f(EAR.r[2])}, eq.y / ${f(EAR.r[1])});
      var off = atan2(rim.y, rim.x) - 1.31 - 0.63 * f32((tear - 1) / 3);
      off -= 6.2831853 * round(off / 6.2831853);
      let size = select(select(vec2f(0.0040, 0.22), vec2f(0.0030, 0.46), kind == 1), vec2f(0.0085, 0.30), kind == 2);
      let u = abs(off * 0.031 + 0.0016 * (chimpNoise(bind * 420.0) - 0.5)) / size.x;
      let into = length(rim) - 1.05 + size.y * select(1.0 - u, sqrt(max(1.0 - u * u, 0.0)), kind == 2);
      torn = u < 1.0 && into > 0.0;
      healed = 0.7 * smoothstep(-0.09, 0.0, into) * (1.0 - smoothstep(1.0, 1.5, u));
    }
    let scar = wounds >> 8u;
    if (scar > 0 && bind.z > 0.055) {
      let q = vec2f(select(-bind.x, bind.x, (scar & 1) == 1), bind.y);
      let place = (scar - 1) / 2;
      let run = select(select(select(select(vec4f(0.0180, 1.2040, 0.0280, 1.1730), vec4f(0.0060, 1.1420, 0.0260, 1.1220), place == 1),
        vec4f(0.0135, 1.1180, 0.0175, 1.0925), place == 2), vec4f(0.0340, 1.1280, 0.0530, 1.1050), place == 3), vec4f(0.0090, 1.0840, 0.0250, 1.0700), place == 4);
      let t = clamp(dot(q - run.xy, run.zw - run.xy) / dot(run.zw - run.xy, run.zw - run.xy), 0.0, 1.0);
      let gap = length(q - run.xy - t * (run.zw - run.xy) + vec2f(0.0014 * sin(5.0 * t), 0.0)) + 0.0014 * (chimpNoise(bind * 380.0) - 0.5);
      let wide = 0.0010 * (1.0 - abs(2.0 * t - 1.0) * abs(2.0 * t - 1.0));
      let soft = max(0.0009, 0.7 * max(bw.x, bw.y));
      healed = max(healed, 0.85 * (1.0 - smoothstep(wide - 0.5 * soft, wide + soft, gap)) * min(1.0, wide / soft));
    }
    col = mix(col, 1.2 * col + vec3f(0.042, 0.030, 0.027), healed * skinM);
  }
  // The ear canal, at the foot of the hollow.
  col *= 1.0 - 0.85 * skinM * (1.0 - smoothstep(0.0025, 0.0060, length(vec2f(eq.y + 0.0125, elz - 0.0010)))) * step(-0.0025, elx) * step(length(eq), 0.03);
  col = mix(col, col * vec3f(0.3, 0.19, 0.19), concha * (0.7 + 0.25 * smoothstep(-0.012, 0.012, elz)) * skinM);

  // Eye: the eyeball's own sphere in bind space with a rim of 1 to 2 mm, deeper straight in front of the iris.
  let eyeA = ${f(EYE_A)} + ${f(EYE_FRONT[0])} * (1.0 - smoothstep(${f(EYE_FRONT[1])}, ${f(EYE_FRONT[2])}, length(eyeD.xy)));
  let blink = clamp(p3.z, 0.0, 1.0);
  var eye = 1.0 - smoothstep(eyeA, eyeA + ${f(RIM_W)}, length(eyeD));
  if (part >= 2.0 && part != 3.0) { eye = 0.0; }
  // Match the curved blink and lower tear line in creatures/material.ts.
  let closure = select(blink, 1.0 - (1.0 - blink) * (1.0 - p5.z), p5.z > 0.004);
  let span = eyeD.x / ${f(EYE.r)};
  let arch = max(0.0, 1.0 - span * span);
  let crease = -0.0018 * arch + 0.00065 * span;
  let upper = crease + select(0.0063 + 0.0110 * p5.y, 0.0070, part == 3.0) * arch * (1.0 - closure);
  let lower = crease - 0.0042 * arch * (1.0 - blink);
  let margin = min(upper - eyeD.y, eyeD.y - lower);
  let aa = clamp(fwidth(eyeD.y), 0.00045, 0.0016);
  let globe = eye * smoothstep(0.0, 0.003, eyeD.z);
  let lid = 1.0 - smoothstep(0.0, aa, margin);
  col *= 1.0 - 0.55 * globe * (1.0 - smoothstep(0.0, 0.0015 + aa, abs(margin)));
  // The adult has a separate globe occluded by moving lid geometry.
  if (part != 3.0) { eye *= 1.0 - lid; }
  // The largest footprint is conservative on a foreshortened eye.
  let eyePx = ${f(EYE.r)} / max(1e-6, max(length(dpdx(bind)), length(dpdy(bind))));
  let cornea = eye * smoothstep(8.0, 12.0, eyePx) * smoothstep(0.0, 0.006, eyeD.z);
  // A wet tear line just outside the eye along the lid margins, fullest along the lower lid.
  let tearD = margin + 0.00035;
  var tear = globe * arch * (1.0 - smoothstep(0.0, 0.0011, abs(tearD))) * mix(0.4, 1.0, 1.0 - smoothstep(-0.004, 0.002, eyeD.y))
    * smoothstep(-0.004, 0.002, eyeD.z) * (1.0 - blink) * (1.0 - p5.z) * skinM * (1.0 - eye) * smoothstep(5.0, 9.0, eyePx);
  if (part == 2.0) {
    col *= 1.0 - 0.62 * regA.y;
    tear = regA.y * (1.0 - blink);
  }
  col *= 1.0 - 0.22 * tear;
  // Folds and lines of the skin, deepening with age: over the brow, across the root of the nose, under and beside the
  // eyes, down the cheeks and round the lips. A height in units of the bump below, and a little shade in the furrows.
  let bare = skinM * (1.0 - eye) * step(1.05, bind.y) * (1.0 - smoothstep(0.066, 0.074, abs(bind.x)));
  let old = (0.30 + 0.70 * adultSkin) * (1.0 + 0.7 * p0.a);
  let wander = chimpNoise(bind * 95.0) + 0.5 * chimpNoise(bind * 210.0) - 0.75;
  let ax = abs(bind.x);
  let below = eyeD.xy - vec2f(0.0015, 0.0010);
  let ring = length(below * vec2f(0.80, 1.0));
  // Cracks run where a stretched noise crosses its middle: long and broken, never ruled. Below and beside the eye they
  // follow its rim and fan out from the corner; on the lip they stand upright; on the cheek they fall outward.
  let warp = 0.0024 * vec2f(wander, chimpNoise(bind * 130.0 + 5.0) - 0.5);
  let spoke = atan2(below.y, below.x + 0.0001);
  let around = chimpCrack(vec3f((ring + warp.x) * 430.0, spoke * 2.4, 1.7 + sign(bind.x) * 9.0)) * smoothstep(0.0095, 0.0125, ring) * (1.0 - smoothstep(0.022, 0.032, ring)) * (1.0 - smoothstep(0.000, 0.007, eyeD.y - 0.5 * max(eyeD.x, 0.0)));
  let fan = chimpCrack(vec3f(spoke * 7.0 + 2.0 * wander, ring * 70.0, 4.0 + sign(bind.x) * 7.0)) * smoothstep(0.012, 0.016, ring) * (1.0 - smoothstep(0.024, 0.036, ring)) * smoothstep(0.35, 0.8, abs(cos(spoke)));
  let bridgeCrack = chimpCrack(vec3f(bind.x * 90.0, (bind.y + warp.y) * 360.0, 3.0)) * (1.0 - smoothstep(0.007, 0.015, ax)) * smoothstep(1.143, 1.149, bind.y) * (1.0 - smoothstep(1.164, 1.171, bind.y));
  let browCrack = chimpCrack(vec3f((bind.x + warp.x) * 260.0, (bind.y + 0.35 * ax) * 150.0, 6.0)) * smoothstep(1.168, 1.174, bind.y);
  let upright = chimpCrack(vec3f((bind.x + warp.x) * 300.0, bind.y * 62.0, bind.z * 40.0)) * (1.0 - smoothstep(0.030, 0.040, ax)) * smoothstep(1.070, 1.078, bind.y) * (1.0 - smoothstep(1.118, 1.128, bind.y)) * smoothstep(0.112, 0.128, bind.z);
  let level = chimpCrack(vec3f(bind.x * 60.0, (bind.y + warp.y) * 250.0, 11.0)) * (1.0 - smoothstep(0.030, 0.040, ax)) * smoothstep(1.096, 1.102, bind.y) * (1.0 - smoothstep(1.122, 1.130, bind.y));
  let falling = chimpCrack(vec3f((ax * 0.80 + (bind.y - 1.10) * 0.60 + warp.x) * 230.0, (bind.y - ax) * 45.0, 8.0 + sign(bind.x) * 5.0)) * smoothstep(0.022, 0.034, ax) * (1.0 - smoothstep(1.136, 1.150, bind.y));
  let web = chimpCrack(bind * 210.0 + 2.0 * wander);
  let grain = chimpNoise(bind * 520.0) - 0.5;
  let fine = chimpSeen(bw * 260.0, 0.25, 0.8);
  let sides = smoothstep(0.004, 0.009, ax);   // each eye's own folds end at the bridge
  let folds = -(0.105 * around * sides + 0.050 * fan * sides + 0.075 * bridgeCrack + 0.040 * browCrack + 0.062 * upright + 0.030 * level + 0.070 * falling + 0.030 * web);
  let hoodSkin = (1.0 - smoothstep(0.013, 0.020, ring)) * smoothstep(0.003, 0.007, eyeD.y);
  let creases = -0.04 * hoodSkin * chimpCrack(vec3f((ring + 1.5 * warp.x) * 480.0, spoke * 3.4, 14.0));
  // Hands and feet: the skin folds across every digit, closest over the joints, and is crossed by fine cracks all over;
  // the palm has its two long creases and one round the ball of the thumb.
  let limbBare = skinM * limbSkin * (1.0 - nail);
  // (Looked up askew to the noise's own grid, whose corners would show as square plates.)
  let along = fromTip + 0.35 * wander;
  let crossing = chimpCrack(vec3f(along * 2.5 + 0.8 * regC.x, regC.x * 1.3 - 0.45 * along + 1.1 * regC.z, bind.x * 34.0 + 0.6 * along));
  let between = chimpCrack(vec3f(along * 4.6 - 0.9 * regC.x, regC.x * 1.9 + 1.2 * along, bind.x * 34.0 - 0.9 * along + 9.0));
  let digitFolds = select(0.0, crossing * mix(0.055, 0.17, regC.y) + between * mix(0.018, 0.085, regC.y), digit);
  let palmar = select(0.0, 1.0 - smoothstep(-0.032, -0.027, bind.z), fineLimb && !digit && bind.y > 0.2);
  let px = abs(hu.x) - 0.244;
  let creaseA = abs(hu.y - 0.382 - 0.22 * px + 14.0 * px * px + 1.6 * warp.x);
  let creaseB = abs(hu.y - 0.396 + 0.30 * px + 9.0 * px * px + 1.6 * warp.y);
  let creaseC = abs(length(vec2f(px + 0.031, hu.y - 0.408)) - 0.0235 + 1.6 * warp.x);
  let palmLines = palmar * (1.0 - smoothstep(0.0004, 0.0015, min(creaseA, min(creaseB, creaseC))));
  let hide = chimpCrack(vec3f(dot(bind, vec3f(210.0, 150.0, -120.0)), dot(bind, vec3f(-160.0, 220.0, 90.0)), dot(bind, vec3f(110.0, 40.0, 260.0))) + 1.5 * wander);
  let limbFolds = -(digitFolds + 0.13 * palmLines + 0.045 * hide + select(0.0, 0.05, fineLimb && !digit) * web);
  let relief = limbBare * fine * (0.22 + 0.78 * adultSkin) * (limbFolds + 0.05 * wander) + bare * fine * old * (folds * (1.0 - hoodSkin) + creases + 0.09 * wander * (1.0 - 0.8 * hoodSkin)) + bare * chimpSeen(bw * 520.0, 0.2, 0.6) * 0.075 * grain + 0.3 * healed * skinM;
  col *= 1.0 + clamp(4.2 * bare * fine * old * folds, -0.55, 0.0);
  col *= 1.0 + clamp(3.0 * limbBare * fine * (0.18 + 0.82 * adultSkin) * limbFolds, -0.55, 0.0);
  // Worn skin on the pads and knuckles is a little paler; in the creases of the palm the pink under it shows.
  let worn = limbBare * select(0.0, 1.0, fineLimb) * smoothstep(0.45, 0.75, chimpNoise(bind * 55.0 + 3.0));
  col = mix(col, col * vec3f(1.45, 1.22, 1.12), 0.55 * worn);
  col = mix(col, mix(vec3f(0.17, 0.115, 0.085), mix(vec3f(0.034, 0.027, 0.022), vec3f(0.012, 0.0095, 0.0085), smoothstep(0.35, 0.8, fromTip)), adultSkin), 0.92 * nail);
  col *= 1.0 - mix(0.16, 0.45, adultSkin) * cuticle * (1.0 - nail);
  // Iris and pupil around each eye's forward axis. P4.xy is the gaze in the head frame; P5.y the young animal's
  // larger, darker iris.
  let gaze = p4.xy * 0.0078;
  let e = vec2f(abs(bind.x) - ${f(EYE.c[0])} - gaze.x * sign(bind.x), bind.y - ${f(EYE.c[1])} - gaze.y);
  let r = length(e) / (1.0 + p5.y);
  let fwd = smoothstep(0.108, 0.121, bind.z);
  let angle = select(0.0, atan2(e.y, e.x), r > 1e-6);
  let irisP = vec3f(angle * 6.0, r * 900.0, 3.0);
  let fibres = mix(0.5, chimpFiltered(irisP, fwidth(irisP)), smoothstep(0.0, 0.001, r) * (1.0 - smoothstep(3.0, 3.14, abs(angle))));
  var iris = mix(vec3f(0.012, 0.0055, 0.0026), vec3f(0.036, 0.0155, 0.0058), fibres) * (0.8 + 0.45 * (1.0 - smoothstep(0.004, 0.009, r)));
  iris *= (1.0 - 0.45 * smoothstep(0.0065, 0.0096, r)) * (1.0 - 1.6 * p5.y);
  var eyeCol = mix(vec3f(0.028, 0.02, 0.016), iris, (1.0 - smoothstep(0.0082, 0.0098, r)) * fwd);
  eyeCol = mix(eyeCol, vec3f(0.004), (1.0 - smoothstep(0.0034, 0.0042, r)) * fwd);
  eyeCol *= 0.50 + 0.50 * smoothstep(0.0, 0.006, upper - eyeD.y);
  col = mix(col, eyeCol, eye);
  let swell = clamp(max(p2.y, 0.0) * 1.6, 0.0, 1.0) * regA.w;
  col = mix(col, vec3f(0.62, 0.25, 0.27), swell);

  if (part == 5.0) { col = mix(vec3f(0.016, 0.006, 0.005), vec3f(0.48, 0.41, 0.30), smoothstep(0.02, 0.22, p3.y)); }
  else if (part == 6.0 || part == 7.0) { col = vec3f(0.125, 0.035, 0.030); }
  else if (part == 8.0) { col = vec3f(0.019, 0.004, 0.006); }
  else if (part < 2.0) {
    // Open mouth: dark interior along the lip seam; with a grin the seam shows teeth, with gaps.
    let lips = abs(regC.w * 2.0 - 1.0);
    let teeth = vec3f(0.5, 0.46, 0.36) * (0.78 + 0.22 * smoothstep(0.15, 0.55, abs(sin(bind.x * 560.0))));
    let cover = clamp(p5.w, 0.0, 1.0);
    let exposed = clamp(grin * 1.3, 0.0, 1.0);
    // Only the skin stretched across the gap is mouth; the lips either side keep their own colour unless a grin bares them.
    let mouthAt = select(regC.x, 0.0, fineLimb);
    let seam = smoothstep(mix(0.58, 0.15, exposed), mix(0.86, 0.6, exposed), mouthAt) * clamp(p3.y * 2.2, 0.0, 1.0);
    let teethM = smoothstep(0.5, 0.78, lips) * (1.0 - 0.5 * smoothstep(0.95, 1.0, lips)) * mix(max(exposed, 0.24 * cover), exposed * (1.0 - cover), smoothstep(0.5, 0.65, regC.w));
    col = mix(col, mix(min(vec3f(0.045, 0.012, 0.014), 0.5 * p1.rgb), teeth, teethM), seam);
    col *= 1.0 - 0.35 * smoothstep(0.6, 1.0, mouthAt) * (1.0 - seam);
  }
  col *= mix(1.0, 0.58, wet);
  let lum = dot(col, vec3f(0.3, 0.59, 0.11));
  col = mix(col, vec3f(lum) * 0.55, p3.x);

  // Hair highlight inputs: fur only, broken up by clumps and strands (a smooth band reads as leather, not hair).
  let fineP = bind * vec3f(640.0, 18.0, 640.0);
  let hairMask = min(1.2, mix(0.55, 1.1, smoothstep(0.35, 0.7, clump)) * mix(1.0, 0.45 + rawStrand, strandK)
    * mix(1.0, 0.5 + chimpNoise(fineP), chimpSeen(bw * vec3f(640.0, 18.0, 640.0), 0.2, 0.5)));
  // Hair on end scatters light and shows darker between its locks; a sleeked coat lies flat and shines a little more.
  let up = clamp(hair.w, 0.0, 1.0);
  let sleek = clamp(-hair.w, 0.0, 1.0);
  let locks = 0.65 * chimpFiltered(bind * vec3f(24.0, 10.0, 24.0), bw * vec3f(24.0, 10.0, 24.0)) + 0.35 * chimpFiltered(bind * vec3f(50.0, 22.0, 50.0) + 7.3, bw * vec3f(50.0, 22.0, 50.0));
  if (up > 0.01) { col *= 1.0 - 0.35 * up * fur * (1.0 - smoothstep(0.25, 0.75, locks)); }
  var hairK = fur * (1.0 - vent * 0.7) * (1.0 - gray * 0.5) * (1.0 - p3.x * 0.6) * hairMask * (1.0 - 0.8 * up) * (1.0 + 0.5 * sleek);
  let wickK = wet * 0.6 * (1.0 - crown);
  let hairShift = (mix(strand, smoothstep(0.35, 0.65, clump), wickK) - 0.5) * 0.3
    + (clump - 0.5) * mix(0.2, 0.04, crown) + select(0.0, (regC.y - 0.5) * 0.25, card);
${shell ? /* wgsl */`
  // Strand tips of a halo layer: finer toward the outer layers, a mean cover where the strands are too small to draw.
  let tipP = bind * vec3f(520.0, 34.0, 520.0) + vec3f(0.0, 2.0 * rawClump, 0.0);
  let tipCut = 0.55 + 0.33 * shellK;
  let tipMean = mix(0.35, 0.20, clamp(3.0 * shellK - 1.0, 0.0, 1.0)) - 0.12 * max(3.0 * shellK - 2.0, 0.0);
  let cover2 = mix(tipMean * (0.6 + 0.8 * clump), smoothstep(tipCut, tipCut + 0.12, chimpNoise(tipP)), chimpSeen(fwidth(tipP), 0.18, 0.5)) * fur * (1.0 - eye) * (1.0 - vent);
` : ''}
  // Roughness: matte skin over the forehead, brow and cheeks, moist at the lips, nostril rims and tear line.
  var rough = mix(0.86, 0.58, skinM) + pigment * (0.09 * socket - 0.06 * bridge - 0.05 * apex + 0.2 * nostril);
  rough += 0.16 * limbSkin * skinM;
  rough = mix(rough, 0.52, nail);
  let nostrilRim = (1.0 - smoothstep(0.0062, 0.0090, length(nose))) * (1.0 - nostril) * smoothstep(0.124, 0.132, bind.z) * skinM;
  let moist = clamp(max(max(tear, 0.85 * regA.z), nostrilRim), 0.0, 1.0) * skinM;
  rough += 0.08 * face * (1.0 - moist) * (1.0 - eye) * step(1.05, bind.y);
  rough = mix(rough, 0.36, moist);
  rough = mix(rough, 0.2, tear);
  rough = mix(rough, mix(0.57, 0.43, smoothstep(0.30, 0.72, strandV)), wet);
  rough = mix(rough, 0.4, swell);
  rough = mix(rough, 0.48, eye);
  rough = mix(rough, 0.16, cornea);

  // Normal: the height of the clumps, strands, wrinkles and pores, as a perturbation of the surface normal.
  let n0 = normalize(normalSlot.xyz);
  let bend = max(abs(dpdx(n0)), abs(dpdy(n0)));
  var across = hair.xyz - n0 * dot(n0, hair.xyz);
  let acrossLen = length(across);
  hairK *= smoothstep(0.0, 0.001, acrossLen);
  if (acrossLen > 1e-5) { across = across / acrossLen; } else { across = chimpPerp(n0); }
  let wph = bind.y * 700.0 + 4.0 * chimpNoise(bind * 120.0);
  let brow = 1.0 - 0.5 * smoothstep(1.09, 1.11, bind.y);
  let wrinkleK = 0.025 * skinM * (1.0 - eye) * step(1.05, bind.y) * brow * (1.0 - smoothstep(0.25, 1.0, fwidth(wph))) * chimpSeen(bw * 120.0, 0.2, 0.5);
  let rawHeight = vec4f(rawClump, rawStrand, smoothstep(0.35, 0.65, rawClump), sin(wph)) - vec4f(0.5, 0.5, 0.5, 0.0);
  let heightK = vec4f(vec3f(mix(0.75, 0.15, crown) * clumpK, 0.25 * (1.0 - wickK) * strandK, 0.25 * wickK * clumpK) * fur, wrinkleK);
  let poreW = poreK * 0.2 * skinM * brow;
  let dhx = dot(dpdx(rawHeight), heightK) + dot(dpdx(pores), poreW) + dpdx(relief);
  let dhy = dot(dpdy(rawHeight), heightK) + dot(dpdy(pores), poreW) + dpdy(relief);
  let dpx = dpdx(world);
  let dpy = dpdy(world);
  let r1 = cross(dpy, n0);
  let r2 = cross(n0, dpx);
  let det = dot(dpx, r1);
  var n = n0;
  if (abs(det) >= 1e-14) { n = normalize(abs(det) * n0 - sign(det) * (dhx * r1 + dhy * r2) * 0.0045 * (1.0 - wet * 0.6) * (1.0 - 0.6 * sleek)); }
  var corneaN = vec3f(0.0);
  if (cornea > 0.0 && dot(eyeShell.xyz, eyeShell.xyz) > 1e-10) {
    corneaN = normalize(eyeShell.xyz);
    n = normalize(mix(n, corneaN, cornea * smoothstep(-0.5, 0.0, dot(n, corneaN))));
  }
  let hairN = normalize(mix(n0, n, 1.0 - 0.85 * crown));
  across -= hairN * dot(across, hairN);
  var hairT = chimpPerp(hairN);
  if (length(across) > 1e-5) { hairT = normalize(across); }
  // A skin tangent follows the body surface. On a groom card the tangent
  // must follow the strand up the card in the *deformed* mesh.
  let cardU = vec2f(dpdx(regC.x), dpdy(regC.x));
  let cardV = vec2f(dpdx(rootToTip), dpdy(rootToTip));
  let cardDet = cardU.x * cardV.y - cardU.y * cardV.x;
  let tipAxis = (dpy * cardU.x - dpx * cardU.y) * sign(cardDet);
  let tangent = tipAxis - hairN * dot(tipAxis, hairN);
  if (card && dot(tangent, tangent) > 1e-20) {
    hairT = normalize(tangent);
    hairK = fur * mix(0.25, 0.9, rootDepth) * mix(0.85, 1.16, regC.y);
  }

  // Fades: an animal arriving or leaving (P3.w) and the overlap of two levels of detail (the instance's fade weight,
  // whose sign says which of the two this is).
  let threshold = chimpDither(pixel, frame);
  var cut = threshold < p3.w;
  let fibresAcross = mix(7.0, 13.0, regC.y);
  let u = regC.x * fibresAcross + regC.y;
  let phase = u + (2.4 * (regC.y - 0.5)) * rootToTip * rootToTip;
  let fibrePx = fwidth(phase);
  if (card) {
    // Staggered curved tips leave individual fibres at macro distances.
    // When a pixel spans several strands, integrate their mean coverage.
    let seed = chimpHash(vec3f(floor(phase), regC.y, 4.0));
    let end = mix(0.5, 0.99, seed);
    let taper = 1.0 - smoothstep(0.28, end, rootToTip);
    let radius = mix(0.26, 0.42, seed) * taper * mix(1.0, 0.77, wet);
    let aa = clamp(fibrePx * 0.5, 0.015, 0.45);
    let strandMask = 1.0 - smoothstep(radius - aa, radius + aa, abs(fract(phase) - 0.5));
    let meanCoverage = 0.68 * (1.0 - smoothstep(0.28, 0.85, rootToTip));
    let coverage = mix(strandMask * taper, meanCoverage, smoothstep(0.35, 1.15, fibrePx));
    let sides = smoothstep(0.0, 0.17, min(regC.x, 1.0 - regC.x));
    let grazing = 1.0 - smoothstep(0.24, 0.69, abs(dot(n0, view)));
    cut = cut || threshold >= coverage * sides * smoothstep(0.0, 0.12, rootToTip) * fur * grazing;
  }
  cut = cut || torn;
  if (bindFade.w > 0.0) { cut = cut || threshold >= bindFade.w; } else { cut = cut || threshold < -bindFade.w; }
${shell ? `  cut = cut || cover2 < chimpDither(pixel.yx + vec2f(1.0, 2.0), frame);` : ''}
  if (cut) { discard; }

  chimp.albedo = col;
  chimp.roughness = min(max(rough, 0.0525) + max(bend.x, max(bend.y, bend.z)), 1.0);
  chimp.normal = n;
  chimp.occlusion = mix(regB.w, 1.0, eye * 0.7) * mix(0.70, 1.0, rootDepth);
  chimp.hairN = hairN;
  chimp.hairK = hairK;
  chimp.hairT = hairT;
  chimp.hairShift = hairShift;
  chimp.hairTint = normalize(furCol + 1e-4) * 0.9 + 0.1;
  chimp.wet = wet;
  chimp.corneaN = corneaN;
  chimp.cornea = cornea;
  chimp.coat = p0.rgb;
  chimp.fur = fur;
  chimp.skin = skinM;
  chimp.eye = eye;
  chimp.vent = vent;
  chimp.limbSkin = limbSkin;
  chimp.lum = lum;
  chimp.dim = p3.x;
  chimp.strand = strandV;
  chimp.raised = up;
  chimp.sleek = sleek;
  chimp.apex = apex;
  chimp.ear = 1.0 - smoothstep(0.022, 0.041, length(eq));
  chimp.eyePx = eyePx;
  chimp.bindY = bind.y;
  chimp.shell = shellK;
  chimp.guardTip = select(0.0, rootDepth * fur, card);
  chimp.reactive = max(cornea * ${f(REACTIVE.eyeHighlight)}, tear * ${f(REACTIVE.tearLine)});
  if (part == 9.0) { chimp.reactive = ${f(PARTIAL_COVER)}; }
  // Cut by the dither (a halo layer, a fade, a change of level): partial cover, which the resolve averages.
${shell ? `  chimp.reactive = ${f(PARTIAL_COVER)};` : `  if (p3.w > 0.0 || bindFade.w < 1.0) { chimp.reactive = ${f(PARTIAL_COVER)}; }`}
  return vec4f(n, chimp.roughness);
}`, [SURFACE]);
}

export const BRDF = wgsl(/* wgsl */`
// The specular lobe of a dielectric (F0 0.04), as three's physical material evaluates it.
fn chimpGGX(l: vec3f, v: vec3f, n: vec3f, roughness: f32) -> f32 {
  var h = l + v;
  if (dot(h, h) < 1e-8) { return 0.0; }
  h = normalize(h);
  let alpha = roughness * roughness;
  let a2 = alpha * alpha;
  let nl = clamp(dot(n, l), 0.0, 1.0);
  let nv = clamp(dot(n, v), 0.0, 1.0);
  let nh = clamp(dot(n, h), 0.0, 1.0);
  let vh = clamp(dot(v, h), 0.0, 1.0);
  let fresnel = exp2((-5.55473 * vh - 6.98316) * vh);
  let visible = 0.5 / max(nl * sqrt(a2 + (1.0 - a2) * nv * nv) + nv * sqrt(a2 + (1.0 - a2) * nl * nl), 1e-6);
  let denom = nh * nh * (a2 - 1.0) + 1.0;
  return (0.04 * (1.0 - fresnel) + fresnel) * visible * a2 / (3.14159265 * denom * denom);
}
// Scale and bias of the specular reflectance integrated over the hemisphere (an analytic fit, so no lookup texture).
fn chimpDFG(nv: f32, roughness: f32) -> vec2f {
  let r = roughness * vec4f(-1.0, -0.0275, -0.572, 0.022) + vec4f(1.0, 0.0425, 1.04, -0.04);
  let a004 = min(r.x * r.x, exp2(-9.28 * nv)) * r.x + r.y;
  return vec2f(-1.04, 1.04) * a004 + r.zw;
}
`);

/**
 * Light on the surface in `chimp` (creatures/material.ts from the physical lighting to the end). `surface` is the
 * surface function's result. keyLight is the key's radiance times its visibility; occlusion is the bridge's (bent
 * normal, indirect visibility, contact visibility); irradiance is toward the shading normal and skyLight toward the
 * zenith, both before albedo / pi. Returns scene-linear colour and the fragment's reactivity.
 */
function shadeFn(shell: boolean) {
  return wgslFn(/* wgsl */`
fn chimp${shell ? 'Shell' : 'Body'}Shade(surface: vec4f, view: vec3f, keyDir: vec3f, keyLight: vec3f, occlusion: vec4f, irradiance: vec3f, skyLight: vec3f,
    reflection: vec3f, fill: vec3f, rim: vec3f, skyBounce: f32, exposure: f32, wetAll: f32, under: f32) -> vec4f {
  let s = chimp;
  let n = surface.xyz;
  let albedo = s.albedo;
  let nv = clamp(dot(n, view), 0.0, 1.0);
  let nl = clamp(dot(n, keyDir), 0.0, 1.0);
  let key = keyLight * occlusion.w;
  let ao = s.occlusion;

  // The physical terms: a Lambert and a GGX lobe from the key, and the environment through the split sum with its
  // multiple-scattering share.
  var directDiffuse = key * nl * albedo * 0.31830989;
  var directSpecular = key * nl * chimpGGX(keyDir, view, n, s.roughness);
  let fab = chimpDFG(nv, s.roughness);
  let single = 0.04 * fab.x + fab.y;
  let lost = 1.0 - (fab.x + fab.y);
  let multi = single * 0.08571 / (1.0 - lost * 0.08571) * lost;
  let ambient = irradiance * 0.31830989;
  var indirectDiffuse = albedo * (1.0 - (single + multi)) * ambient * ao * occlusion.z;
  var indirectSpecular = (reflection * single + multi * ambient) * ao * occlusion.z;
  directDiffuse *= mix(1.0, ao, 0.55);
  // Dry hair scatters rather than mirrors: damp and warm-tint the lobe on fur (a white lobe turns black fur grey);
  // wet fur gets its gloss back. At a grazing angle the Fresnel and both strand lobes can stack into a silver band.
  var specK = mix(mix(0.055, 0.13, s.wet), 1.0 - 0.56 * s.limbSkin, s.skin);
  let facing = smoothstep(0.0, 0.5, abs(dot(n, view)));
  specK *= mix(0.25, 1.0, max(facing, 0.35 * s.eye));
  let specTint = mix(s.coat * 6.0 + vec3f(0.1), vec3f(1.0), clamp(s.skin + s.wet * 0.5, 0.0, 1.0));
  directSpecular *= specK * specTint * (1.0 - s.eye);
  // Light that only grazes skin sinks into it: without this a low sun drew every fold of the face as a white scratch.
  directSpecular *= mix(1.0, smoothstep(0.05, 0.55, nl), 0.9 * s.skin);
  specK *= 1.0 - s.eye + s.cornea;
  // (The brow and lids shade the eye from most of the sky; mirrored whole, it washed an amber iris out to grey.)
  indirectSpecular *= specK * specTint * (1.0 - 0.25 * wetAll * (1.0 - s.eye)) * (1.0 - 0.72 * s.eye);
  var color = directDiffuse + indirectDiffuse + directSpecular + indirectSpecular;

  // Hair: Kajiya-Kay with two shifted lobes, a sharp white one toward the tip and a broad pigment-tinted one toward
  // the root. Their weights are about hair's Fresnel reflectance, so black fur shows a sheen, not paint.
  var hairSpec = vec3f(0.0);
  var h = keyDir + view;
  if (s.hairK >= 0.01 && dot(h, h) >= 1e-8) {
    h = normalize(h);
    let d1 = dot(normalize(s.hairT + s.hairN * (0.12 + s.hairShift)), h);
    let d2 = dot(normalize(s.hairT + s.hairN * (-0.18 + s.hairShift)), h);
    let s1 = pow(sqrt(max(0.0, 1.0 - d1 * d1)), mix(40.0, 80.0, s.wet));
    let s2 = pow(sqrt(max(0.0, 1.0 - d2 * d2)), mix(12.0, 24.0, s.wet));
    hairSpec = key * smoothstep(-0.15, 0.5, dot(s.hairN, keyDir)) * (s1 * mix(0.006, 0.018, s.wet) + s2 * s.hairTint * 0.005);
  }

  let received = (directDiffuse + indirectDiffuse) / max(albedo, vec3f(0.02));
  let dimK = 1.0 - s.dim * 0.6;
  // The sky's own colour where the coat opens to the upper hemisphere. The remaining view fill is diffuse, strongest
  // on faces and only in shade.
  let opening = smoothstep(-0.35, 0.65, n.y) * ao;
  let shadeK = 1.0 - smoothstep(0.12, 0.9, dot(received, vec3f(0.3, 0.59, 0.11)));
  color += (albedo * fill * mix(0.35, 1.0, nv) * ao + 0.65 * opening * indirectDiffuse) * dimK * shadeK * (1.0 - 0.6 * wetAll);
  // A broad skylight through canopy gaps, strongest on upward-facing dark planes. Bounded under bright domes and
  // flashes, keeping the sky's chromaticity.
  let skyLum = max(0.001, dot(skyLight, vec3f(0.3, 0.59, 0.11)));
  let unlit = 1.0 - smoothstep(0.05, 0.7, dot(directDiffuse, vec3f(0.3, 0.59, 0.11)) / max(s.lum, 0.01));
  let scatter = mix(albedo, 0.10 * sqrt(max(albedo, vec3f(0.0))), 0.35 * s.fur);
  color += scatter * skyLight * min(1.0, 0.55 / skyLum) * (0.32 + 0.68 * opening) * skyBounce * unlit * dimK * (1.0 - s.eye);
  // A wet coat holds a thin film sheen of the overcast sky on the planes that face up and at grazing angles.
  let film = s.wet * (1.0 - s.eye) * smoothstep(-0.1, 0.8, n.y) * (0.15 + 0.85 * pow(1.0 - nv, 3.0));
  let filmBreakup = mix(0.25, 1.0, smoothstep(0.32, 0.71, s.strand));
  color += skyLight * min(1.0, 0.6 / skyLum) * film * filmBreakup * 0.023 * ao * dimK;
  if (s.cornea > 0.0) {
    // A small key lobe integrated over a pixel, conserving its energy at the cutoff, and the sky in the cornea.
    let variance = 0.0025 + 0.25 / (s.eyePx * s.eyePx);
    let halfKey = (view + keyDir) * inverseSqrt(max(1e-8, dot(view + keyDir, view + keyDir)));
    let miss = max(0.0, 1.0 - dot(s.corneaN, halfKey));
    color += key * (0.0015 / variance) * exp(-miss / variance) * s.cornea * dimK;
    color += skyLight * (0.030 * s.cornea * dimK) * smoothstep(0.88, 1.0, reflect(-view, s.corneaN).y);
    // The bright gap in the canopy every eye mirrors: over the viewer's shoulder, a small soft window beside the pupil.
    let gap = normalize(view + vec3f(0.32 * view.z, 0.16, -0.32 * view.x));
    color += skyLight * (0.95 * s.cornea * dimK) * smoothstep(0.966, 0.988, dot(reflect(-view, s.corneaN), gap));
  }
  // Grazing scatter in proportion to the lit coat, even on black or wet fur.
  let back = pow(clamp(dot(-view, keyDir), 0.0, 1.0), 3.0);
  let edge = rim * opening * albedo * shadeK
    + key * back * s.fur * (0.55 + 0.35 * s.strand) * mix(1.0, 0.62, s.wet) * s.coat * (1.0 + 0.5 * s.raised - 0.4 * s.sleek);
  color += min(edge, 0.32 * color) * pow(1.0 - nv, 2.4) * (1.0 - s.vent * 0.8) * dimK;
  // Warm subsurface scatter on the bare face and ears (hands and feet barely): wrap light and backlit transmission.
  let sss = s.skin * (1.0 - s.eye) * mix(0.12, 1.0, step(1.0, s.bindY));
  color += sss * albedo * vec3f(0.55, 0.3, 0.24) * (received * 0.15 + fill * 0.4 * shadeK) * dimK;
  color += sss * back * key * albedo * vec3f(0.9, 0.3, 0.2) * 0.25;
  color += albedo * key * vec3f(0.11, 0.042, 0.023) * sss * dimK * (s.ear + 0.55 * s.apex) * smoothstep(-0.6, 0.55, dot(n, keyDir));
  color += hairSpec * s.hairK * ao * mix(0.2, 1.0, facing) * (1.0 - 0.3 * s.wet);
  let forwardScatter = back * s.guardTip * mix(0.28, 0.11, s.wet) * dimK;
  color += min(key * s.coat * forwardScatter, vec3f(0.025));
${shell ? `  color *= mix(0.85, 0.6, s.shell); // tips sit in their neighbours' shadow` : ''}
  // Under a coat of locks (tsl-coat.ts) this is the bottom of the fur: the darkest part, not a second coat showing through.
  color *= 1.0 - 0.62 * under * s.fur * (1.0 - 0.35 * s.vent);
  return vec4f(color * exposure, s.reactive);
}`, [SURFACE, BRDF]);
}

// ---------------------------------------------------------------------------------------------------------------
// Materials.

type V3 = T.Node<'vec3'>;
type V4 = T.Node<'vec4'>;
type F1 = T.Node<'float'>;
type M4 = T.Node<'mat4'>;

/** The skinned vertex every pass starts from. Call inside a node function. */
function skinned(rows: T.Texture) {
  const map = texture(rows);
  const slot = attribute('aSlot', 'float');
  const regA = attribute('aRegA', 'vec4'), packedB = attribute('aRegB', 'vec4'), regC = attribute('aRegC', 'vec4');
  const face = regC.w.equal(-2);
  const regB = face.select(vec4(0, 0, 0, packedB.w), packedB);
  const indices = attribute('aSkinIndex', 'vec4'), weights = attribute('aSkinWeight', 'vec4');
  const bones = (skinMatrix(map, slot, indices, weights) as unknown as M4).toVar();
  const texel = (index: number) => (rowTexel(map, slot, int(index)) as unknown as V4).toVar();
  const p2 = texel(ROW.P2), p3 = texel(ROW.P3), p6 = texel(ROW.P6);
  // x: metres along the bind normal, y: the coat mask.
  const raise = (bodyRaise(positionGeometry, regA, regB, regC, p2, p6) as unknown as T.Node<'vec2'>).toVar();
  // Only the descending upper lid follows sleep droop.
  const droop = regC.y.lessThan(0).select(texel(ROW.P5).z.clamp(), float(0));
  const blink = face.select(mix(p3.z.clamp(), 1, droop), float(0));
  const own = [texel(ROW.P11), texel(ROW.P12), texel(ROW.P13)] as const;
  const bind = positionGeometry.add(normalGeometry.mul(raise.x)).add(regC.xyz.mul(blink)).add(faceMove(positionGeometry, ...own) as unknown as V3).toVar();
  const world = bones.mul(vec4(bind, 1)).xyz.toVar();
  const normal = (skinNormal(bones, faceNormal(positionGeometry, normalGeometry.add(packedB.xyz.mul(blink)), ...own)) as unknown as V3).toVar();
  return { map, slot, regA, regB, regC, indices, weights, bones, p2, p3, p6, raise, bind, world, normal };
}

/** `previous` null: a still, for a target that keeps no motion (the portrait). The vertex stage then skins once. */
function shaded(rows: T.Texture, previous: T.Texture | null, light: LightBridge, look: ChimpLook, shell: boolean, smooth: boolean, under = false) {
  const m = new T.NodeMaterial();
  m.name = shell ? 'chimp-shell' : previous ? 'chimp-body' : 'chimp-still';
  m.fog = false; // the bridge's air() below is the only fog
  const tag = shell ? 'Shell' : 'Body';
  const vA = varyingProperty('vec4', `vChimp${tag}A`), vB = varyingProperty('vec4', `vChimp${tag}B`), vC = varyingProperty('vec4', `vChimp${tag}C`);
  const vBind = varyingProperty('vec4', `vChimp${tag}Bind`), vHair = varyingProperty('vec4', `vChimp${tag}Hair`);
  const vEye = varyingProperty('vec4', `vChimp${tag}Eye`), vNormal = varyingProperty('vec4', `vChimp${tag}Normal`);
  const vOld = varyingProperty('vec3', `vChimp${tag}Old`);
  const wet = reference('value', 'float', look.uWet) as unknown as F1;

  m.positionNode = Fn(() => {
    const layer = shell ? attribute('aShell', 'float') : float(0);
    type Skin = ReturnType<typeof skinned>;
    // xyz is the combed hair direction. w is how far a hand presses the coat.
    const comb = (skin: Skin) => {
      const rest = skin.bones.mul(vec4(restTangent(normalGeometry.normalize(), positionGeometry.y) as unknown as V3, 0)).xyz;
      const fur = skin.regA.x.clamp().oneMinus();
      return (groomStroke(skin.map, skin.slot, skin.p6.w, skin.world, skin.normal, rest, fur) as unknown as V4).toVar();
    };
    const tips = (skin: Skin, stroke: V4) => {
      const reach = shellReach(layer, stroke.w, skin.regA, skin.p2, skin.raise.y, wet, skin.bones) as unknown as F1;
      return skin.world.add(skin.normal.mul(reach)).toVar();
    };
    const groom = (skin: Skin, stroke: V4) => {
      const loft = skin.regC.w.equal(-9).select(skin.regB.x, float(0));
      const scale = skin.bones.mul(vec4(normalGeometry, 0)).xyz.length();
      const flatten = wet.mul(0.40).max(stroke.w.mul(0.68));
      return skin.world.sub(skin.normal.mul(loft.mul(scale).mul(flatten))).toVar();
    };
    const s = skinned(rows), stroke = comb(s);
    const world = shell ? tips(s, stroke) : groom(s, stroke);
    if (previous) {
      // Re-evaluate blink and shell displacement with the previous pose and hand pressure.
      const before = skinned(previous);
      const priorStroke = comb(before);
      vOld.assign(shell ? tips(before, priorStroke) : groom(before, priorStroke));
    }
    normalLocal.assign(s.normal);
    vA.assign(s.regA); vB.assign(s.regB); vC.assign(s.regC);
    vBind.assign(vec4(positionGeometry, attribute('aLodFade', 'float')));
    vHair.assign(vec4(hairTangent(stroke.xyz, s.normal) as unknown as V3, mix(s.p2.x.mul(s.raise.y), -0.65, stroke.w)));
    // The radius vector of the eyeball is interpolated, not unit normals on the polygonal eyelids.
    const eyeCentre = vec3(positionGeometry.x.sign().mul(EYE.c[0]), EYE.c[1], EYE.c[2]);
    vEye.assign(vec4(s.bones.mul(vec4(positionGeometry.sub(eyeCentre), 0)).xyz, layer));
    vNormal.assign(vec4(s.normal, s.slot));
    return world;
  })();

  const lit = (Fn(() => {
    const view = cameraPosition.sub(positionWorld).normalize().toVar();
    const surface = (surfaceFn(shell)(texture(rows), vA, vB, vC, vBind, vHair, vEye, vNormal, positionWorld, view, screenCoordinate.xy, frameSeed, wet) as unknown as V4).toVar();
    const key = light.keyRadiance.mul(light.keyVisibility(positionWorld, vNormal.xyz.normalize()));
    const toward = light.irradiance(positionWorld, surface.xyz).toVar();
    // Smooth takes one irradiance sample: the sky terms weigh upward planes, where the two directions agree.
    const sky = smooth ? toward : light.irradiance(positionWorld, vec3(0, 1, 0));
    const mirror = light.reflection(view.negate().reflect(surface.xyz), surface.w);
    return shadeFn(shell)(surface, view, light.keyDir, key, light.occlusion(), toward, sky, mirror,
      reference('value', 'color', look.uFill), reference('value', 'color', look.uRim),
      reference('value', 'float', look.uSkyBounce), reference('value', 'float', look.uExposure), wet, float(under ? 1 : 0));
  })() as unknown as V4).toVar();
  const air = light.air(positionWorld);
  m.outputNode = vec4(lit.rgb.mul(air.a.oneMinus()).add(air.rgb), 1);
  if (previous) m.mrtNode = mrt({ motionDepth: sceneOutputs({ previousWorldPosition: vOld, reactive: lit.a }) });
  return m;
}

/** The caster proxy: position only. An animal more than half faded casts nothing (its triangles collapse to a point). */
function caster(rows: T.Texture) {
  const m = new T.NodeMaterial();
  m.name = 'chimp-shadow';
  m.fog = false;
  m.positionNode = Fn(() => {
    const s = skinned(rows);
    normalLocal.assign(s.normal);
    return s.world.mul(step(s.p3.w, 0.5));
  })();
  return m;
}

/**
 * Occluded-silhouette materials: drawn only where the animal is hidden (a depth test that passes behind), so chimps
 * under the canopy stay legible from the strategy camera. The fill is the community colour; the outline pass expands
 * the same skinned mesh a few pixels on screen and draws it dark first. A view-space bias keeps an animal's own limbs
 * and its neighbours from triggering it.
 */
function silhouette(rows: T.Texture, look: XrayLook, outline: boolean) {
  const m = new T.NodeMaterial();
  m.name = outline ? 'chimp-xray-outline' : 'chimp-xray';
  m.transparent = true; m.depthWrite = false; m.depthFunc = T.GreaterDepth; m.fog = false;
  const vRim = varyingProperty('float', outline ? 'vChimpLineRim' : 'vChimpFillRim');
  const vLens = varyingProperty('float', outline ? 'vChimpLineLens' : 'vChimpFillLens');
  const vTint = varyingProperty('vec3', outline ? 'vChimpLineTint' : 'vChimpFillTint');
  const opacity = reference('value', 'float', look.uOpacity) as unknown as F1, fillK = reference('value', 'float', look.uFillK) as unknown as F1;
  const lens = reference('value', 'vec4', look.uLens) as unknown as V4;
  m.vertexNode = Fn(() => {
    const s = skinned(rows);
    const view = cameraViewMatrix.mul(vec4(s.world, 1)).xyz.toVar();
    const vn = cameraViewMatrix.mul(vec4(s.normal, 0)).xyz.normalize().toVar();
    vRim.assign(vn.z.abs().oneMinus());
    vTint.assign(attribute('aTint', 'vec3'));
    // Only occluders well in front count (canopy, nests), not neighbours or the animal's own limbs.
    const clip = cameraProjectionMatrix.mul(vec4(view.xy, view.z.add(reference('value', 'float', look.uBias)), 1)).toVar();
    // Inside the canopy lens the animal is seen directly: no fill, the outline alone marks what is still covered.
    const fromLens = clip.xy.div(clip.w).sub(lens.xy).mul(vec2(reference('value', 'float', look.uLensAspect), 1)).length().div(lens.z.max(1e-4));
    vLens.assign(lens.w.mul(smoothstep(0.7, 1, fromLens).oneMinus()));
    if (!outline) return clip;
    // The outline is the same mesh pushed 2.6 px outward along its screen-space normal.
    const across = cameraProjectionMatrix.mul(vec4(vn, 0)).xy.add(1e-5).normalize();
    return vec4(clip.xy.add(across.mul(2.6 * 2).div(reference('value', 'vec2', look.uViewport)).mul(clip.w)), clip.zw);
  })();
  m.outputNode = outline
    ? vec4(reference('value', 'color', look.uLine), opacity.mul(0.9).mul(mix(smoothstep(0.6, 0.92, vRim), 1, step(0.99, fillK))))
    : vec4(vTint.mul(vRim.mul(0.35).add(0.85)), opacity.mul(fillK).mul(vLens.mul(0.86).oneMinus()));
  // Blended into the colour only: the motion attachment keeps what is behind (alpha 0 under the material's blend).
  m.mrtNode = mrt({ motionDepth: vec4(0) });
  return m;
}

/**
 * The chimpanzee materials over one row texture. `previous` is last frame's copy of it, for motion. `smooth` builds
 * the tier that takes one irradiance sample per fragment instead of two.
 */
export function createChimpMaterials(rows: T.Texture, previous: T.Texture, light: LightBridge, look: ChimpLook, xray: XrayLook, smooth = false): ChimpMaterials {
  const body = shaded(rows, previous, light, look, false, smooth), under = shaded(rows, previous, light, look, false, smooth, true), shell = shaded(rows, previous, light, look, true, smooth);
  const shadow = caster(rows), xrayFill = silhouette(rows, xray, false), xrayLine = silhouette(rows, xray, true);
  return { body, under, shell, shadow, xrayFill, xrayLine, dispose() { for (const m of [body, under, shell, shadow, xrayFill, xrayLine]) m.dispose(); } };
}

/** The body as a still: the same surface with no motion output, for the UI's picture (webgpu-portrait.ts). `under`: with a coat over it. */
export function createChimpStill(rows: T.Texture, light: LightBridge, look: ChimpLook, under = false): T.NodeMaterial {
  return shaded(rows, null, light, look, false, false, under);
}

// ---------------------------------------------------------------------------------------------------------------
// Vertex layout.

/** The per-vertex attributes of a body mesh and their float counts: 26 floats, 104 B a vertex. */
export const BODY_ATTRIBUTES = [['position', 3], ['normal', 3], ['aSkinIndex', 4], ['aSkinWeight', 4], ['aRegA', 4], ['aRegB', 4], ['aRegC', 4]] as const;
export const BODY_STRIDE = 26;
export type PackedBody = { buffer: T.InterleavedBuffer; views: Map<string, T.InterleavedBufferAttribute> };

/**
 * Moves a body geometry's seven per-vertex attributes into one interleaved buffer, in place, so a draw fits the eight
 * vertex buffers a WebGPU pipeline may bind. Geometries that share their attributes (the shells, the caster and the
 * x-ray meshes borrow a level's; so does the portrait) share the packed buffer through `cache`. Returns the packed
 * buffer when this call created it, null when the geometry was already packed or shares one made earlier.
 */
export function packBody(geometry: T.BufferGeometry, cache: WeakMap<object, PackedBody>): PackedBody | null {
  const position = geometry.getAttribute('position');
  if (!position || (position as unknown as T.InterleavedBufferAttribute).isInterleavedBufferAttribute) return null;
  let packed = cache.get(position), created = false;
  if (!packed) {
    const count = position.count, data = new Float32Array(count * BODY_STRIDE);
    let offset = 0;
    for (const [name, size] of BODY_ATTRIBUTES) {
      const source = geometry.getAttribute(name);
      if (!source || source.itemSize !== size || source.count !== count) throw new Error(`Body mesh attribute ${name} is missing or has an unexpected shape`);
      for (let i = 0; i < count; i++) for (let k = 0; k < size; k++) data[i * BODY_STRIDE + offset + k] = source.getComponent(i, k);
      offset += size;
    }
    const buffer = new T.InterleavedBuffer(data, BODY_STRIDE), views = new Map<string, T.InterleavedBufferAttribute>();
    offset = 0;
    for (const [name, size] of BODY_ATTRIBUTES) { views.set(name, new T.InterleavedBufferAttribute(buffer, size, offset)); offset += size; }
    packed = { buffer, views };
    cache.set(position, packed);
    created = true;
  }
  for (const [name] of BODY_ATTRIBUTES) geometry.setAttribute(name, packed.views.get(name)!);
  return created ? packed : null;
}

/** A packed body buffer as the device will see it: the buffer, the index it is drawn with, and the attributes it stands in for. */
export interface PackedRow { buffer: T.InterleavedBuffer; index: T.BufferAttribute | null; replaced: readonly (T.BufferAttribute | T.InterleavedBufferAttribute)[] }
/**
 * Packs the body meshes of one scene and counts the packed buffers. `reserve` hears of a buffer (its vertex and index
 * bytes, and what the device will hold them for) before the first mesh draws from it and may refuse it; `release`
 * hears when its last geometry is gone.
 * A wrapper geometry that borrows a level's attributes is taken to belong to one mesh.
 */
export function createBodyPacker(reserve: (id: number, bytes: number, row: PackedRow) => boolean, release: (id: number) => void) {
  type Row = PackedRow & { id: number; held: boolean; bytes: number; geometries: Set<T.BufferGeometry> };
  const none: PackedRow['replaced'] = [];
  const cache = new WeakMap<object, PackedBody>();
  const rows = new Map<T.InterleavedBuffer, Row>();
  const bufferOf = new WeakMap<T.BufferGeometry, T.InterleavedBuffer>(), geometryOf = new WeakMap<T.Object3D, T.BufferGeometry>();
  let next = 0;
  function leave(geometry: T.BufferGeometry) {
    const buffer = bufferOf.get(geometry), row = buffer && rows.get(buffer);
    bufferOf.delete(geometry);
    if (!buffer || !row) return;
    row.geometries.delete(geometry);
    if (row.geometries.size > 0) return;
    rows.delete(buffer);
    if (row.held) release(row.id);
  }
  const gone = (event: { target: T.BufferGeometry }) => { event.target.removeEventListener('dispose', gone); leave(event.target); };
  return {
    /** Before a body mesh is drawn, every frame: cheap when nothing changed. False: its buffer was refused, do not draw it. */
    bind(mesh: T.Mesh): boolean {
      const geometry = mesh.geometry, last = geometryOf.get(mesh);
      if (last !== geometry) {
        if (last) leave(last);
        geometryOf.set(mesh, geometry);
      }
      // The attributes the packed buffer is about to stand in for: they stay off the device from here on.
      const position = geometry.getAttribute('position') as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
      const replaced = position && !(position as T.InterleavedBufferAttribute).isInterleavedBufferAttribute
        ? BODY_ATTRIBUTES.map(([name]) => geometry.getAttribute(name)).filter(a => !!a) : none;
      packBody(geometry, cache);
      const buffer = (geometry.getAttribute('position') as T.InterleavedBufferAttribute).data;
      let row = rows.get(buffer);
      if (bufferOf.get(geometry) !== buffer) {
        // New to this buffer: a level that has just arrived, or a shell that now borrows a finer level.
        leave(geometry);
        if (!geometry.hasEventListener('dispose', gone)) geometry.addEventListener('dispose', gone);
        if (!row) rows.set(buffer, row = { id: next++, held: false, bytes: (buffer.array as Float32Array).byteLength + ((geometry.index?.array as ArrayBufferView | undefined)?.byteLength ?? 0), index: geometry.index, geometries: new Set(), buffer, replaced });
        row.geometries.add(geometry);
        bufferOf.set(geometry, buffer);
      }
      if (row && !row.held) row.held = reserve(row.id, row.bytes, row);
      return row?.held === true;
    },
  };
}
