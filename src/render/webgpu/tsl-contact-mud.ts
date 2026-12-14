// Copyright (c) 2026 gokayfem, MIT License — gokayfem/shader-skills & gokayfem/glsl-studies
// Based on shader-skills' ruts.wgsl. Cellular cracks use Worley (1996), A Cellular Texture Basis Function.
import type { Node, TextureNode } from 'three/webgpu';
import { vec3, wgsl, wgslFn } from 'three/tsl';
import { safeSurfaceNormal, safeSurfaceNormalWGSL } from './tsl-specular-aa';

type F = Node<'float'>;
type V2 = Node<'vec2'>;
type V3 = Node<'vec3'>;
type V4 = Node<'vec4'>;

const stampSample = wgsl(`
fn envContactSample(stamp: texture_2d<f32>, q: vec2f, size: vec2i) -> f32 {
  let p = clamp(q * vec2f(size) - 0.5, vec2f(0.0), vec2f(size - 1));
  let lo = vec2i(floor(p));
  let hi = min(lo + 1, size - 1);
  let k = fract(p);
  let a = textureLoad(stamp, lo, 0).r;
  let b = textureLoad(stamp, vec2i(hi.x, lo.y), 0).r;
  let c = textureLoad(stamp, vec2i(lo.x, hi.y), 0).r;
  let d = textureLoad(stamp, hi, 0).r;
  let edge = abs(q - 0.5);
  let fade = 1.0 - smoothstep(0.46, 0.5, max(edge.x, edge.y));
  return mix(mix(a, b, k.x), mix(c, d, k.x), k.y) * fade;
}`);

const stampProfile = wgsl(`
fn envContactProfile(stampValue: f32) -> vec2f {
  let pressed = smoothstep(0.22, 0.82, stampValue);
  let berm = smoothstep(0.05, 0.24, stampValue) * (1.0 - smoothstep(0.24, 0.58, stampValue));
  return vec2f(pressed, berm);
}`);
const stampHeight = wgsl(`
fn envContactHeight(stamp: texture_2d<f32>, q: vec2f, size: vec2i) -> f32 {
  let profile = envContactProfile(envContactSample(stamp, q, size));
  return dot(profile, vec2f(-0.035, 0.012));
}`, [stampProfile, stampSample]);

const crackPlate = wgsl(`
fn envMudCrackPlate(p: vec2f) -> f32 {
  let cell = floor(p);
  let local = fract(p);
  var nearest = 8.0;
  var nextNearest = 8.0;
  for (var z = -1; z <= 1; z++) {
    for (var x = -1; x <= 1; x++) {
      let neighbor = vec2f(f32(x), f32(z));
      let seed = cell + neighbor;
      let hash = vec2f(dot(seed, vec2f(127.1, 311.7)), dot(seed, vec2f(269.5, 183.3)));
      let delta = neighbor + 0.2 + 0.6 * fract(sin(hash) * 43758.5453) - local;
      let distSq = dot(delta, delta);
      nextNearest = min(nextNearest, max(nearest, distSq));
      nearest = min(nearest, distSq);
    }
  }
  return 1.0 - smoothstep(0.025, 0.085, sqrt(nextNearest) - sqrt(nearest));
}`);

const contactMud = wgslFn(`
fn envContactMud(stamp: texture_2d<f32>, rect: vec4f, worldXZ: vec2f, surfaceNormal: vec3f,
                 albedo: vec3f, roughness: f32, cavity: f32, wetness: f32, rain: f32, silt: vec3f) -> mat3x3f {
  let terrainNormal = envSafeSurfaceNormal(surfaceNormal, vec3f(0.0, 1.0, 0.0));
  let base = mat3x3f(terrainNormal, albedo, vec3f(roughness, cavity, wetness));
  let q = (worldXZ - rect.xy) * rect.z + 0.5;
  if (rect.w <= 0.0 || rect.z <= 0.0 || any(abs(q - 0.5) >= vec2f(0.5))) { return base; }
  let size = vec2i(textureDimensions(stamp, 0));
  let texel = 1.0 / vec2f(size);
  let dx = vec2f(texel.x, 0.0);
  let dz = vec2f(0.0, texel.y);
  let strength = clamp(rect.w, 0.0, 1.0);
  let stampValue = envContactSample(stamp, q, size);
  let left = envContactHeight(stamp, q - dx, size);
  let right = envContactHeight(stamp, q + dx, size);
  let back = envContactHeight(stamp, q - dz, size);
  let front = envContactHeight(stamp, q + dz, size);
  let gradient = vec2f(right - left, front - back) * (0.5 * strength * rect.z) / texel;
  let perturbed = terrainNormal - vec3f(gradient.x, 0.0, gradient.y) * terrainNormal.y;
  let normal = envSafeSurfaceNormal(perturbed, terrainNormal);
  if (stampValue <= 0.0) { return mat3x3f(normal, albedo, base[2]); }

  let profile = envContactProfile(stampValue) * strength;
  let pressed = profile.x;
  let berm = profile.y;
  let poreWetness = max(wetness, pressed * mix(0.25, 0.9, max(wetness, rain)));
  let pool = rain * smoothstep(0.58, 0.94, stampValue) * smoothstep(0.65, 0.95, terrainNormal.y) * strength;
  let dryMargin = smoothstep(0.015, 0.12, stampValue) * (1.0 - smoothstep(0.19, 0.42, stampValue))
                * (1.0 - smoothstep(0.12, 0.55, max(poreWetness, rain))) * strength;
  var cracks = 0.0;
  if (dryMargin > 0.0) {
    let coarse = envMudCrackPlate(worldXZ * 17.0);
    let fine = envMudCrackPlate(worldXZ * 39.0 + vec2f(2.7, 5.3));
    cracks = max(coarse, 0.45 * fine) * dryMargin;
  }

  let grain = 0.5 + 0.5 * sin(dot(worldXZ, vec2f(53.0, 37.0))) * sin(dot(worldXZ, vec2f(-31.0, 59.0)));
  let soil = albedo * (1.0 + berm * mix(0.03, 0.13, grain)) * (1.0 - 0.35 * cracks);
  let colorOut = mix(soil, silt, 0.65 * pool);
  let roughnessOut = clamp(roughness * mix(1.0, 0.8, pressed) + berm * mix(0.06, 0.17, grain) + 0.15 * cracks, 0.0, 1.0);
  let cavityOut = cavity * (1.0 - 0.35 * pressed) * (1.0 - 0.45 * cracks);
  return mat3x3f(normal, colorOut, vec3f(roughnessOut, cavityOut, max(poreWetness, pool)));
}`, [stampSample, stampProfile, stampHeight, crackPlate, safeSurfaceNormalWGSL as never]);

/** CPU reference for the stamp's normal response to a world-space height gradient. */
export function contactMudNormal(
  surfaceNormal: readonly [number, number, number], gradient: readonly [number, number],
) {
  const [x, y, z] = safeSurfaceNormal(surfaceNormal);
  return safeSurfaceNormal([x - gradient[0] * y, y, z - gradient[1] * y], [x, y, z]);
}

/**
 * Fragment surface detail for soft ground. Pass E1's existing R8 uContactStamp
 * node and uContactRect (centre XZ, inverse span, active). Values are linear
 * RGB and normalized material scalars. Feed the result into the wet material.
 */
export function tslContactMud(o: {
  stamp: TextureNode; rect: V4; worldXZ: V2; surfaceNormal: V3;
  albedo: V3; roughness: F; cavity: F; wetness: F; rain: F; silt: V3;
}) {
  const detail = contactMud(o) as unknown as Node<'mat3'>;
  const material = detail.mul(vec3(0, 0, 1));
  return {
    normal: detail.mul(vec3(1, 0, 0)), albedo: detail.mul(vec3(0, 1, 0)),
    roughness: material.x, cavity: material.y, wetness: material.z,
  };
}
