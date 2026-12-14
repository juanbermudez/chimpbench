// Copyright (c) 2026 gokayfem, MIT License — gokayfem/shader-skills & gokayfem/glsl-studies
// Toksvig (2005), Mipmapping Normal Maps. Kaplanyan et al. (2016), Filtering Distributions of Normals for Shading Antialiasing.
import type { Node } from 'three/webgpu';
import { dFdx, dFdy, float, fwidth, positionView, smoothstep } from 'three/tsl';

export const SPECULAR_AA_MOST = 0.18;
const DEPTH_GUARD_START_M = 0.01;
const DEPTH_GUARD_END_M = 0.05;

/** Perceptual roughness in [0, 1], with variance measured after the depth guard. */
export function specularAARoughness(variance: number, roughness: number): number {
  return Math.min(1, Math.sqrt(Math.sqrt(roughness ** 4 + Math.min(2 * Math.max(variance, 0), SPECULAR_AA_MOST))));
}

/** Fragment-only. Apply after detail normals. Pass the surface's view Z if displaced. */
export function tslSpecularAA(
  normalWorld: Node<'vec3'>, roughness: Node<'float'>, viewZ: Node<'float'> = positionView.z,
): Node<'float'> {
  const n = normalWorld.normalize();
  const dx = dFdx(n), dy = dFdy(n);
  const guard = smoothstep(DEPTH_GUARD_START_M, DEPTH_GUARD_END_M, fwidth(viewZ)).oneMinus();
  const spread = dx.dot(dx).add(dy.dot(dy)).clamp(0, 1).mul(guard);
  const alpha = roughness.mul(roughness);
  return alpha.mul(alpha).add(spread.min(float(SPECULAR_AA_MOST))).sqrt().sqrt().min(1);
}
