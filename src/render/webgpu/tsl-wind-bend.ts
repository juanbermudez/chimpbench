// Copyright (c) 2026 gokayfem, MIT License — gokayfem/shader-skills & gokayfem/glsl-studies
// Based on shader-skills' sway_vertex.wgsl. The grass tangent frame uses Rodrigues' (1840) rotation formula.
import type { Node } from 'three/webgpu';
import { vec3, wgslFn } from 'three/tsl';

type F = Node<'float'>;
type V2 = Node<'vec2'>;
type V3 = Node<'vec3'>;
type Mat3 = Node<'mat3'>;
type XYZ = readonly [number, number, number];

/** Max lateral displacement relative to a grass blade's height for culling. */
export const GRASS_REACH = 0.65;
export const TREE_REACH = 0.1;
export const TREE_REACH_BASE = 0.6;
const GRASS_SMALL_ANGLE = 0.02;
const GRASS_MAX_ANGLE = Math.PI / 2;

const grassBend = wgslFn(`
fn envGrassArc(height: f32, along: vec2f, angle: f32, bladeNormal: vec3f) -> mat3x3f {
  let len = length(along);
  let direction = along / max(len, 1e-6);
  let a = select(0.0, clamp(angle, 0.0, ${GRASS_MAX_ANGLE}), len >= 1e-6);
  let a2 = a * a;
  let sine = sin(a);
  let cosine = cos(a);
  var outward = a * (0.5 - a2 / 24.0);
  var up = 1.0 - a2 / 6.0;
  if (a >= ${GRASS_SMALL_ANGLE}) {
    let halfSine = sin(a * 0.5);
    outward = (2.0 * halfSine * halfSine) / a;
    up = sine / a;
  }
  let displacement = vec3f(direction.x * outward, up - 1.0, direction.y * outward) * height;
  let axis = vec3f(direction.y, 0.0, -direction.x);
  let turned = bladeNormal * cosine + cross(axis, bladeNormal) * sine + axis * dot(axis, bladeNormal) * (1.0 - cosine);
  return mat3x3f(displacement, turned, vec3f(0.0));
}`);

/** Bend angle at this sample along the blade, in radians. For a circular blade use tip angle × fractional height. */
export function tslGrassBend(height: F, along: V2, angle: F, bladeNormal: V3) {
  const bend = grassBend({ height, along, angle, bladeNormal }) as unknown as Mat3;
  return { offset: bend.mul(vec3(1, 0, 0)), normal: bend.mul(vec3(0, 1, 0)) };
}

export function grassBendReference(height: number, along: readonly [number, number], angle: number, n: XYZ) {
  const length = Math.hypot(...along);
  const a = length < 1e-6 ? 0 : Math.min(Math.max(angle, 0), GRASS_MAX_ANGLE);
  const [dx, dz] = along.map(x => x / Math.max(length, 1e-6));
  const sine = Math.sin(a), cosine = Math.cos(a);
  const halfSine = Math.sin(a * 0.5);
  const outward = a < GRASS_SMALL_ANGLE ? a * (0.5 - a * a / 24) : (2 * halfSine * halfSine) / a;
  const up = a < GRASS_SMALL_ANGLE ? 1 - a * a / 6 : sine / a;
  const axisDot = dz * n[0] - dx * n[2];
  const offset: XYZ = [dx * outward * height, (up - 1) * height, dz * outward * height];
  const normal: XYZ = [
    n[0] * cosine + dx * n[1] * sine + dz * axisDot * (1 - cosine),
    n[1] * cosine - (dx * n[0] + dz * n[2]) * sine,
    n[2] * cosine + dz * n[1] * sine - dx * axisDot * (1 - cosine),
  ];
  return { offset, normal };
}

const treeBend = wgslFn(`
fn envTreeBend(height: f32, treeHeight: f32, windAtTrunk: vec2f) -> vec3f {
  let y = clamp(height / max(treeHeight, 0.5), 0.0, 1.0);
  let wind = windAtTrunk / max(1.0, length(windAtTrunk));
  let xz = wind * (y * y * (${TREE_REACH_BASE} + ${TREE_REACH} * treeHeight));
  let sag = 0.5 * dot(xz, xz) / max(height, 0.5);
  return vec3f(xz.x, -sag, xz.y);
}`);

/**
 * World-space offset with height measured from the trunk base (metres).
 * Sample wind at the trunk's world XZ. Use the same trunk, total height and
 * wind snapshot on both LODs. For a crown ray, translate its origin by the
 * inverse of the offset evaluated at the crown pivot, or move that pivot.
 */
export function tslTreeBend(height: F, treeHeight: F, windAtTrunk: V2): V3 {
  return treeBend({ height, treeHeight, windAtTrunk }) as unknown as V3;
}

export function treeBendReference(height: number, treeHeight: number, windAtTrunk: readonly [number, number]): XYZ {
  const y = Math.max(0, Math.min(1, height / Math.max(treeHeight, 0.5)));
  const scale = y * y * (TREE_REACH_BASE + TREE_REACH * treeHeight) / Math.max(1, Math.hypot(...windAtTrunk));
  const [x, z] = [windAtTrunk[0] * scale, windAtTrunk[1] * scale];
  return [x, -0.5 * (x * x + z * z) / Math.max(height, 0.5), z];
}
