// The coat's material: locks of hair (creatures/coat.ts) split into strands, posed with the body and lit as hair.
//
// A strand of black hair has almost no diffuse colour. What makes a real chimpanzee's coat read as hair is the light
// that slides along each strand, a different length and brightness from one strand to the next, and the dark between
// them. So this shades strands: a sharp cuticle highlight, a broad pigment-tinted one, the sky mirrored around the
// strand rather than off a surface, and a root that sits in its neighbours' shade.
//
// It is its own small program, not the body's: a pixel of coat is covered by several locks, and the body's shader
// (eyes, mouth, palms, pores) is far too long to run for each.
import * as T from 'three/webgpu';
import {
  Fn, attribute, cameraPosition, float, int, mrt, normalGeometry, normalLocal, positionGeometry, positionWorld, reference,
  screenCoordinate, texture, varyingProperty, vec3, vec4, wgsl, wgslFn,
} from 'three/tsl';
import { ROW } from '../creatures/rig';
import type { LightBridge } from './env-bridge-stub';
import { PARTIAL_COVER } from './traa';
import { frameSeed, sceneOutputs } from './webgpu-post';
import { NOISE, bodyRaise, faceMove, faceNormal, groomStroke, rowTexel, skinMatrix, skinNormal, type ChimpLook } from './tsl-chimp';

type V3 = T.Node<'vec3'>;
type V4 = T.Node<'vec4'>;
type F1 = T.Node<'float'>;
type M4 = T.Node<'mat4'>;

const octDecode = wgslFn(/* wgsl */`
fn coatDirection(e: vec2f) -> vec3f {
  var v = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-v.z, 0.0);
  v.x += select(t, -t, v.x >= 0.0);
  v.y += select(t, -t, v.y >= 0.0);
  return normalize(v);
}`);

// Where a point of a lock goes from its bind height: up on end when the animal bristles, flat when the coat is wet or a
// groomer's hand is on it, and always a little toward the ground.
const pose = wgslFn(/* wgsl */`
fn coatPose(world: vec3f, normal: vec3f, along: vec3f, scale: f32, loft: f32, reach: f32, u: f32, bristle: f32, pressed: f32, wet: f32) -> vec3f {
  let run = reach * scale;
  let angle = 1.05 * clamp(bristle, 0.0, 1.3) * (1.0 - pressed);
  var p = world - normal * loft * scale * max(max(0.55 * wet, 0.85 * pressed), 0.6 * clamp(-bristle, 0.0, 1.0));
  p += run * (along * (cos(angle) - 1.0) + normal * sin(angle));
  // Hair hangs. It never hangs into the skin it grows on.
  let into = min(0.0, -normal.y);
  let fall = vec3f(0.0, -1.0, 0.0) - normal * into;
  return p + fall * run * u * (0.22 + 0.20 * wet) * (1.0 - 0.7 * clamp(bristle, 0.0, 1.0));
}`);

const HAIR = wgsl(/* wgsl */`
struct CoatStrand { albedo: vec3f, open: f32, tangent: vec3f, seed: f32, side: vec3f, wet: f32, tip: f32, dim: f32, pale: f32 }
var<private> coat: CoatStrand;
fn coatHash(p: vec2f) -> f32 { return fract(sin(dot(p, vec2f(127.1, 311.7))) * 43758.5453); }
fn coatDither(p: vec2f, frame: f32) -> f32 {
  return fract(52.9829189 * fract(dot(floor(p) + 5.588238 * frame, vec2f(0.06711056, 0.00583715))));
}
`, [NOISE]);

/** Which strand this is, or a hole between strands. Returns the normal the strand is lit with. */
const strandSurface = wgslFn(/* wgsl */`
fn coatSurface(rows: texture_2d<f32>, lock: vec4f, skin: vec4f, bindFade: vec4f, normalSlot: vec4f, along: vec3f, view: vec3f,
    pixel: vec2f, frame: f32, wetAll: f32) -> vec3f {
  let slot = i32(normalSlot.w + 0.5);
  let p0 = textureLoad(rows, vec2i(${ROW.P0}, slot), 0);
  let p1 = textureLoad(rows, vec2i(${ROW.P1}, slot), 0);
  let p2 = textureLoad(rows, vec2i(${ROW.P2}, slot), 0);
  let p3 = textureLoad(rows, vec2i(${ROW.P3}, slot), 0);
  let seed = lock.y;
  let u = lock.z;
  // How far this is face hair: 1 the beard, which grows on bare skin, less the whiskers of the cheek behind it.
  let beard = clamp(-skin.x, 0.0, 1.0);
  let onHead = smoothstep(1.03, 1.08, bindFade.y);
  let bare = clamp(max(skin.x, 0.0) + p2.w * skin.z, 0.0, 1.0);
  let bind = bindFade.xyz;

  // Strands across the lock. They wander, end at different lengths and draw together in the wet.
  let fibres = mix(mix(mix(12.0, 19.0, seed), mix(16.0, 25.0, seed), onHead), 9.0, step(0.9, beard));
  let wave = 0.9 * sin(4.0 * u + 40.0 * seed) * u;
  let phase = lock.x * fibres + 9.0 * seed + (seed - 0.5) * 3.0 * u * u + wave;
  let cell = floor(phase);
  let one = coatHash(vec2f(cell, 97.0 * seed));
  let two = coatHash(vec2f(cell + 31.0, 53.0 * seed));
  let end = mix(0.52, 1.02, one);
  let taper = 1.0 - smoothstep(0.30 * end, end, u);
  let radius = mix(0.30, 0.50, two) * mix(0.42, 1.0, taper) * mix(1.0, 0.82, wetAll);
  let footprint = fwidth(phase);
  let soft = clamp(0.5 * footprint, 0.02, 0.5);
  var strand = (1.0 - smoothstep(radius - soft, radius + soft, abs(fract(phase) - 0.5))) * step(u, end);
  // No lock starts at a line: each strand comes out from between the others at its own height.
  let begin = 0.34 * coatHash(vec2f(cell + 67.0, 29.0 * seed));
  strand *= smoothstep(begin - 0.04, begin + 0.12, u);
  // Too fine to draw one by one: the wisps they gather into, and past those the share of the lock they cover.
  let seen = 1.0 - smoothstep(0.45, 1.1, footprint);
  let wisps = lock.x * 5.0 + 5.0 * seed + (seed - 0.5) * 1.4 * u * u + 0.3 * wave;
  let three = coatHash(vec2f(floor(wisps), 71.0 * seed));
  let last = mix(0.45, 1.0, three);
  let thick = 0.52 * (1.0 - smoothstep(0.15, last, u));
  let blur = clamp(fwidth(wisps), 0.06, 0.6);
  let wisp = smoothstep(-blur, blur, thick - abs(fract(wisps) - 0.5));
  let covered = 0.78 * (1.0 - smoothstep(0.25, 1.0, u));
  let rooted = smoothstep(0.0, 0.22, u - 0.16 * three);
  var cover = mix(rooted * mix(0.9 * wisp, covered, smoothstep(0.7, 1.3, fwidth(wisps))), strand, seen);
  cover *= smoothstep(0.0, 0.10, min(lock.x, 1.0 - lock.x) + 0.30 * u) * mix(1.0 - 0.94 * smoothstep(0.35, 1.0, bare), 0.85, step(0.9, beard));
  let threshold = coatDither(pixel, frame);
  var cut = threshold >= cover || threshold < p3.w;
  if (bindFade.w > 0.0) { cut = cut || threshold >= bindFade.w; } else { cut = cut || threshold < -bindFade.w; }
  if (cut) { discard; }

  // Colour: the animal's own, a little different in every strand, browner where the sun has bleached the tips.
  let clump = chimpNoise(bind * vec3f(34.0, 13.0, 34.0));
  let vary = mix(0.55 + 0.90 * three, 0.40 + 1.2 * one, seen);
  var tone = p0.rgb * (0.62 + 0.40 * clump);
  tone = mix(tone, dot(tone, vec3f(0.2126, 0.7152, 0.0722)) * vec3f(1.03, 0.99, 0.96), 0.60);
  tone = mix(tone, tone * vec3f(1.60, 1.25, 0.95), 0.45 * u * u * two);
  // Graying goes strand by strand, on the back, the rump and the chin first.
  let gray = clamp(p0.a * clamp(skin.y * 0.7 + 0.25, 0.0, 1.0) * (0.55 + 0.9 * clump), 0.0, 0.85);
  let silver = smoothstep(0.0, 0.30, gray - 0.92 * two);
  tone = mix(tone, vec3f(0.095, 0.091, 0.083), silver * 0.85);
  let pale = beard * mix(0.35, 1.0, clamp(p2.z, 0.0, 1.0));
  tone = mix(tone, vec3f(0.130, 0.123, 0.110) * (0.3 + two), smoothstep(0.0, 0.25, 1.15 * pale - one));
  // Black hair is close to black: what light it gives back is the sheen along it (coatShade).
  tone *= vary * mix(1.0, 0.60, wetAll) * mix(0.55, 1.0, max(pale, silver));
  let gone = p3.x;
  tone = mix(tone, vec3f(dot(tone, vec3f(0.3, 0.59, 0.11))) * 0.55, gone);

  let n = normalize(normalSlot.xyz);
  var axis = along - n * dot(n, along) * 0.35;
  axis = normalize(axis);
  let side = normalize(cross(axis, n));
  // No two strands lie quite the same way.
  axis = normalize(axis + side * (two - 0.5) * 0.26 + n * (one - 0.42) * 0.30);
  coat.albedo = tone;
  // Between the locks it is dark: the root is shaded by everything lying over it.
  let depth = chimpNoise(bind * vec3f(95.0, 38.0, 95.0));
  coat.open = mix(skin.w, 1.0, 0.45 * onHead) * mix(0.42, 1.0, smoothstep(0.0, 0.55, u + 0.5 * (depth - 0.40))) * mix(0.90, 1.03, seed)
    * mix(0.72 + 0.45 * three, 0.50 + 0.80 * two, seen);   // and one strand lies over the next
  coat.tangent = axis;
  coat.side = side;
  coat.seed = mix(three, one, seen);
  coat.wet = wetAll;
  coat.tip = u;
  coat.dim = gone;
  coat.pale = max(pale, silver);
  // The strand is round, and the lit side of it is the one that faces the light and the eye.
  let round = normalize(n + side * (two - 0.5) * 0.9);
  return normalize(round - axis * dot(round, axis) * 0.8);
}`, [HAIR]);

const strandLight = wgslFn(/* wgsl */`
fn coatShade(n: vec3f, geometric: vec3f, view: vec3f, keyDir: vec3f, keyLight: vec3f, occlusion: vec4f, irradiance: vec3f, skyLight: vec3f,
    mirror: vec3f, fill: vec3f, rim: vec3f, skyBounce: f32, exposure: f32) -> vec3f {
  let s = coat;
  let key = keyLight * occlusion.w;
  let sinL = sqrt(max(0.0, 1.0 - pow(dot(s.tangent, keyDir), 2.0)));
  let sinV = sqrt(max(0.0, 1.0 - pow(dot(s.tangent, view), 2.0)));
  let turned = dot(geometric, keyDir);
  // Diffuse: light that has gone through the strand and its neighbours, so it wraps.
  let wrapped = clamp((turned + 0.35) / 1.35, 0.0, 1.0);
  let direct = s.albedo * 0.31830989 * key * wrapped * mix(0.55, 1.0, sinL) * mix(0.35, 1.0, s.open);
  let around = s.albedo * 0.31830989 * irradiance * s.open * occlusion.z;

  // Cuticle and pigment lobes, each spread by the strands around it. The scales tilt them apart: the white one toward
  // the tip, the tinted one toward the root.
  let h = normalize(keyDir + view + 1e-5);
  let wobble = 0.16 * (s.seed - 0.5);
  let t1 = normalize(s.tangent + geometric * (0.10 + wobble));
  let t2 = normalize(s.tangent - geometric * (0.16 - wobble));
  let sharp = mix(70.0, 150.0, s.wet);
  let broad = mix(11.0, 22.0, s.wet);
  let a1 = pow(sqrt(max(0.0, 1.0 - pow(dot(t1, h), 2.0))), sharp);
  let a2 = pow(sqrt(max(0.0, 1.0 - pow(dot(t2, h), 2.0))), broad);
  let tint = s.albedo / max(1e-4, max(s.albedo.x, max(s.albedo.y, s.albedo.z)));
  let lit = smoothstep(-0.10, 0.45, turned) * mix(0.25, 1.0, s.open);
  let glint = key * lit * (a1 * mix(0.017, 0.045, s.wet) * (0.55 + 0.9 * s.seed) + a2 * tint * 0.0085);
  // Light coming through the fringe from behind.
  let behind = pow(clamp(dot(-view, keyDir), 0.0, 1.0), 4.0) * s.tip;
  let through = key * behind * tint * (0.010 + 0.55 * dot(s.albedo, vec3f(0.3333)));
  // The sky, mirrored around the strand: brightest where the strand lies across the view.
  let fresnel = 0.016 + 0.14 * pow(1.0 - clamp(dot(n, view), 0.0, 1.0), 4.0);
  let sheen = mirror * fresnel * mix(0.30, 1.0, sinV) * (0.55 + 0.75 * s.seed) * s.open * occlusion.z * mix(mix(0.30, 0.62, s.pale), 1.05, s.wet);

  // The terms the body is lit with besides (tsl-chimp.ts), so skin and coat sit in the same light.
  let opening = smoothstep(-0.35, 0.65, geometric.y) * s.open;
  let received = (direct + around) / max(s.albedo, vec3f(0.004));
  let shade = 1.0 - smoothstep(0.12, 0.9, dot(received, vec3f(0.3, 0.59, 0.11)));
  let dim = 1.0 - s.dim * 0.6;
  var color = direct + around + glint + through + sheen;
  color += s.albedo * fill * mix(0.35, 1.0, clamp(dot(geometric, view), 0.0, 1.0)) * s.open * dim * shade * (1.0 - 0.5 * s.wet);
  let skyLum = max(0.001, dot(skyLight, vec3f(0.3, 0.59, 0.11)));
  let scatter = mix(s.albedo, 0.10 * sqrt(max(s.albedo, vec3f(0.0))), 0.10);
  color += scatter * skyLight * min(1.0, 0.55 / skyLum) * (0.32 + 0.68 * opening) * skyBounce * shade * dim * mix(0.45, 1.0, s.open);
  color += rim * s.albedo * opening * shade * dim;
  return color * exposure;
}`, [HAIR]);

/** One point of a lock, posed over the rows given. Call inside a node function. */
function lockPoint(rows: T.Texture, wet: F1) {
  const map = texture(rows), slot = attribute('aSlot', 'float');
  const skin = attribute('aRegA', 'vec4'), masks = attribute('aRegB', 'vec4'), lock = attribute('aRegC', 'vec4');
  const bones = (skinMatrix(map, slot, attribute('aSkinIndex', 'vec4'), attribute('aSkinWeight', 'vec4')) as unknown as M4).toVar();
  const texel = (index: number) => rowTexel(map, slot, int(index)) as unknown as V4;
  const p2 = texel(ROW.P2).toVar(), p6 = texel(ROW.P6).toVar();
  const fur = skin.x.clamp().oneMinus();
  // The body's own swelling, breath and raised coat move the root with the skin under it.
  const raise = (bodyRaise(positionGeometry, vec4(skin.xy, 0, 0), vec4(0, 0, masks.z, 0), vec4(0, 0, 0, -9), p2, p6) as unknown as T.Node<'vec2'>).toVar();
  const own = [texel(ROW.P11).toVar(), texel(ROW.P12).toVar(), texel(ROW.P13).toVar()] as const;
  const world = bones.mul(vec4(positionGeometry.add(normalGeometry.mul(raise.x)).add(faceMove(positionGeometry, ...own) as unknown as V3), 1)).xyz.toVar();
  const normal = (skinNormal(bones, faceNormal(positionGeometry, normalGeometry, ...own)) as unknown as V3).toVar();
  const rest = bones.mul(vec4(octDecode(skin.zw) as unknown as V3, 0)).xyz.toVar();
  const scale = rest.length().toVar();
  const stroke = (groomStroke(map, slot, p6.w, world, normal, rest, fur) as unknown as V4).toVar();
  const along = stroke.xyz.normalize().toVar();
  const at = (pose(world, normal, along, scale, masks.x, lock.w, lock.z, p2.x.mul(raise.y.max(0.35)), stroke.w, wet) as unknown as V3).toVar();
  return { slot, skin, masks, lock, normal, along, at };
}

/** `previous` null: a still, for a target that keeps no motion (the portrait, the studio). */
export function createCoatMaterial(rows: T.Texture, previous: T.Texture | null, light: LightBridge, look: ChimpLook, smooth = false): T.NodeMaterial {
  const m = new T.NodeMaterial();
  m.name = previous ? 'chimp-coat' : 'chimp-coat-still';
  m.fog = false; // the bridge's air() below is the only fog
  m.side = T.DoubleSide; // a lock is one sheet of strands, seen from both faces
  const wet = reference('value', 'float', look.uWet) as unknown as F1;
  const vLock = varyingProperty('vec4', 'vCoatLock'), vSkin = varyingProperty('vec4', 'vCoatSkin'), vBind = varyingProperty('vec4', 'vCoatBind');
  const vNormal = varyingProperty('vec4', 'vCoatNormal'), vAlong = varyingProperty('vec3', 'vCoatAlong'), vOld = varyingProperty('vec3', 'vCoatOld');
  m.positionNode = Fn(() => {
    const s = lockPoint(rows, wet);
    if (previous) vOld.assign(lockPoint(previous, wet).at);
    normalLocal.assign(s.normal);
    vLock.assign(s.lock);
    vSkin.assign(vec4(s.skin.x, s.masks.yzw));
    vBind.assign(vec4(positionGeometry, attribute('aLodFade', 'float')));
    vNormal.assign(vec4(s.normal, s.slot));
    vAlong.assign(s.along);
    return s.at;
  })();
  const lit = Fn(() => {
    const view = cameraPosition.sub(positionWorld).normalize().toVar();
    const n = (strandSurface(texture(rows), vLock, vSkin, vBind, vNormal, vAlong, view, screenCoordinate.xy, frameSeed, wet) as unknown as V3).toVar();
    const body = vNormal.xyz.normalize().toVar();
    const key = light.keyRadiance.mul(light.keyVisibility(positionWorld, body));
    const toward = light.irradiance(positionWorld, body).toVar();
    const sky = smooth ? toward : light.irradiance(positionWorld, vec3(0, 1, 0));
    const mirror = smooth ? toward.mul(0.31830989) : light.reflection(view.negate().reflect(n), float(0.42));
    return strandLight(n, body, view, light.keyDir, key, light.occlusion(), toward, sky, mirror,
      reference('value', 'color', look.uFill), reference('value', 'color', look.uRim),
      reference('value', 'float', look.uSkyBounce), reference('value', 'float', look.uExposure)) as unknown as V3;
  })().toVar();
  const air = light.air(positionWorld);
  m.outputNode = vec4(lit.mul(air.a.oneMinus()).add(air.rgb), 1);
  if (previous) m.mrtNode = mrt({ motionDepth: sceneOutputs({ previousWorldPosition: vOld, reactive: PARTIAL_COVER }) });
  return m;
}
