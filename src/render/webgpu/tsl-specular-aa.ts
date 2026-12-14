// Copyright (c) 2026 gokayfem, MIT License — gokayfem/shader-skills & gokayfem/glsl-studies
// Toksvig (2005), Mipmapping Normal Maps. Kaplanyan et al. (2016), Filtering Distributions of Normals for Shading Antialiasing.
import type { Node } from 'three/webgpu';
import { dFdx, dFdy, float, fwidth, positionView, smoothstep, vec3, wgslFn } from 'three/tsl';

export const SPECULAR_AA_MOST = 0.18;
const DEPTH_GUARD_START_M = 0.01;
const DEPTH_GUARD_END_M = 0.05;
const NORMAL_MIN_LENGTH_SQUARED = 1e-12;
const WORLD_UP = [0, 1, 0] as const;
type Normal = readonly [number, number, number];
type V3 = Node<'vec3'>;

export function safeSurfaceNormal(n: Normal, surfaceNormal: Normal = WORLD_UP): Normal {
  const usable = ([x, y, z]: Normal) => x * x + y * y + z * z > NORMAL_MIN_LENGTH_SQUARED;
  const [x, y, z] = usable(n) ? n : usable(surfaceNormal) ? surfaceNormal : WORLD_UP;
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
}

export const safeSurfaceNormalWGSL = wgslFn(`
fn envSafeSurfaceNormal(n: vec3f, surfaceNormal: vec3f) -> vec3f {
  let fallback = select(vec3f(0.0, 1.0, 0.0), surfaceNormal, dot(surfaceNormal, surfaceNormal) > ${NORMAL_MIN_LENGTH_SQUARED});
  let usable = select(fallback, n, dot(n, n) > ${NORMAL_MIN_LENGTH_SQUARED});
  return normalize(usable);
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
