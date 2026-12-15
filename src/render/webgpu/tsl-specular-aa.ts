// Copyright (c) 2026 gokayfem, MIT License — gokayfem/shader-skills & gokayfem/glsl-studies
// Toksvig (2005), Mipmapping Normal Maps. Kaplanyan et al. (2016), Filtering Distributions of Normals for Shading Antialiasing.
import type { Node } from 'three/webgpu';
import { dFdx, dFdy, float, fwidth, positionView, smoothstep, vec3, wgslFn } from 'three/tsl';

export const SPECULAR_AA_MOST = 0.18;
const DEPTH_GUARD_START_M = 0.01;
const DEPTH_GUARD_END_M = 0.05;
const NORMAL_MIN_LENGTH = 1e-6;
const WORLD_UP = [0, 1, 0] as const;
type Normal = readonly [number, number, number];
type V3 = Node<'vec3'>;

function normalizeFiniteNormal(v: Normal): Normal | null {
  const [x, y, z] = v;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  const length = Math.hypot(x, y, z);
  if (Number.isFinite(length) && length > NORMAL_MIN_LENGTH) {
    return [x / length, y / length, z / length];
  }
  const peak = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
  if (peak <= 0) return null;
  const sx = x / peak, sy = y / peak, sz = z / peak;
  const scaledLen = Math.hypot(sx, sy, sz);
  if (!(Math.min(peak, 1) * scaledLen > NORMAL_MIN_LENGTH)) return null;
  return [sx / scaledLen, sy / scaledLen, sz / scaledLen];
}

export function safeSurfaceNormal(n: Normal, surfaceNormal: Normal = WORLD_UP): Normal {
  return normalizeFiniteNormal(n) ?? normalizeFiniteNormal(surfaceNormal) ?? WORLD_UP;
}

export const safeSurfaceNormalWGSL = wgslFn(`
fn envSafeSurfaceNormal(n: vec3f, surfaceNormal: vec3f) -> vec3f {
  let nBits = bitcast<vec3<u32>>(n);
  let nFinite = all((nBits & vec3<u32>(0x7f800000u)) != vec3<u32>(0x7f800000u));
  let nClean = select(vec3f(0.0), n, nFinite);
  let nPeak = max(abs(nClean.x), max(abs(nClean.y), abs(nClean.z)));
  let nScaled = nClean / max(nPeak, 1e-30);
  let nUsable = nFinite && (min(nPeak, 1.0) * length(nScaled) > ${NORMAL_MIN_LENGTH});

  let sBits = bitcast<vec3<u32>>(surfaceNormal);
  let sFinite = all((sBits & vec3<u32>(0x7f800000u)) != vec3<u32>(0x7f800000u));
  let sClean = select(vec3f(0.0), surfaceNormal, sFinite);
  let sPeak = max(abs(sClean.x), max(abs(sClean.y), abs(sClean.z)));
  let sScaled = sClean / max(sPeak, 1e-30);
  let sUsable = sFinite && (min(sPeak, 1.0) * length(sScaled) > ${NORMAL_MIN_LENGTH});

  let fallback = select(vec3f(0.0, 1.0, 0.0), sScaled, sUsable);
  let chosen = select(fallback, nScaled, nUsable);
  return normalize(chosen);
}`);

export function tslSafeSurfaceNormal(n: V3, surfaceNormal: V3 = vec3(...WORLD_UP)): V3 {
  return safeSurfaceNormalWGSL({ n, surfaceNormal }) as unknown as V3;
}


/** Perceptual roughness in [0, 1], with variance measured after the depth guard. */
export function specularAARoughness(variance: number, roughness: number): number {
  return Math.min(1, Math.sqrt(Math.sqrt(roughness ** 4 + Math.min(2 * Math.max(variance, 0), SPECULAR_AA_MOST))));
}

/** Fragment-only. Apply after detail normals. Pass the surface's view Z if displaced. */
export function tslSpecularAA(
  normalWorld: V3, roughness: Node<'float'>, viewZ: Node<'float'> = positionView.z, surfaceNormal?: V3,
): Node<'float'> {
  const n = tslSafeSurfaceNormal(normalWorld, surfaceNormal);
  const dx = dFdx(n), dy = dFdy(n);
  const guard = smoothstep(DEPTH_GUARD_START_M, DEPTH_GUARD_END_M, fwidth(viewZ)).oneMinus();
  const spread = dx.dot(dx).add(dy.dot(dy)).clamp(0, 1).mul(guard);
  const alpha = roughness.mul(roughness);
  return alpha.mul(alpha).add(spread.min(float(SPECULAR_AA_MOST))).sqrt().sqrt().min(1);
}
