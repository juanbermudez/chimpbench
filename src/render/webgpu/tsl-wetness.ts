// Copyright (c) 2026 gokayfem, MIT License — gokayfem/shader-skills & gokayfem/glsl-studies
// Lagarde (2013), Water Drop series. Lekner & Dorf (1988), Why Some Things Are Darker When Wet.
// Twomey et al. (1986), Reflectance and Albedo Differences Between Wet and Dry Surfaces.
import { MathUtils, type Node } from 'three/webgpu';
import { float, mix, smoothstep } from 'three/tsl';
import { safeSurfaceNormal, tslSafeSurfaceNormal } from './tsl-specular-aa';

export const WET_DARKENING_POWER = 1.6;
export const WET_PORE_SMOOTHING = 0.7;
export const WET_FILM_ROUGHNESS = 0.07;
export const WET_PORES_FULL = 0.6;
export const WET_FRINGE = 0.03;
export const WET_FRINGE_POROUS = 0.20;
const CAVITY_RETENTION = 0.25;

type F = Node<'float'>;
type V3 = Node<'vec3'>;
type RGB = readonly [number, number, number];

export function porosity(roughness: number, metallic: number): number {
  return (1 - metallic) * MathUtils.smoothstep(roughness, 0.3, 0.8);
}
export function tslPorosity(roughness: F, metallic: F): F {
  // Materialize constant inputs as f32 before composing the WGSL expression.
  return metallic.toVar().oneMinus().mul(smoothstep(0.3, 0.8, roughness.toVar()));
}

/** Signed metres above the local waterline, with weather wetness supplied after canopy shelter. */
export function capillaryWetness(aboveWater: number, porous: number, weatherWetness: number, cavity: number): number {
  const fringe = MathUtils.lerp(WET_FRINGE, WET_FRINGE_POROUS, porous);
  const w = Math.max(weatherWetness, 1 - MathUtils.smoothstep(aboveWater, 0, fringe));
  return MathUtils.clamp(w + (1 - cavity) * CAVITY_RETENTION * w, 0, 1);
}
export function tslCapillaryWetness(aboveWater: F, porous: F, weatherWetness: F, cavity: F): F {
  const fringe = mix(WET_FRINGE, WET_FRINGE_POROUS, porous);
  const w = weatherWetness.max(smoothstep(0, fringe, aboveWater).oneMinus());
  return w.add(cavity.toVar().oneMinus().mul(CAVITY_RETENTION).mul(w)).clamp(0, 1);
}

interface WetMaterial<Scalar, Vector> {
  /** Linear RGB and unit normals in the same world space. */
  albedo: Vector;
  normal: Vector;
  surfaceNormal: Vector;
  roughness: Scalar;
  metallic: Scalar;
  wetness: Scalar;
  /** 0 above water, 1 fully submerged. */
  submerged: Scalar;
}

/** CPU reference for the two-stage wet material, with normalized input scalars. */
export function wetMaterial(o: WetMaterial<number, RGB>) {
  const porous = porosity(o.roughness, o.metallic);
  const w = MathUtils.clamp(o.wetness, 0, 1);
  const pores = Math.min(w / WET_PORES_FULL, 1) * porous;
  const film = MathUtils.lerp(w, MathUtils.smoothstep(w, WET_PORES_FULL, 1), porous) * (1 - o.submerged);
  const pooling = film * MathUtils.smoothstep(o.surfaceNormal[1], 0.5, 0.9);
  const n: RGB = [
    MathUtils.lerp(o.normal[0], o.surfaceNormal[0], pooling),
    MathUtils.lerp(o.normal[1], o.surfaceNormal[1], pooling),
    MathUtils.lerp(o.normal[2], o.surfaceNormal[2], pooling),
  ];
  return {
    albedo: o.albedo.map(v => MathUtils.lerp(v, Math.max(v, 0) ** WET_DARKENING_POWER, pores)),
    roughness: MathUtils.lerp(o.roughness * MathUtils.lerp(1, WET_PORE_SMOOTHING, pores), WET_FILM_ROUGHNESS, film),
    normal: safeSurfaceNormal(n, o.surfaceNormal),
    pores, film,
  };
}

export function tslWetMaterial(o: WetMaterial<F, V3>) {
  const porous = tslPorosity(o.roughness, o.metallic);
  const w = o.wetness.toVar().clamp(0, 1);
  const pores = w.div(WET_PORES_FULL).min(1).mul(porous);
  const film = mix(w, smoothstep(WET_PORES_FULL, 1, w), porous).mul(o.submerged.oneMinus());
  const pooling = film.mul(smoothstep(0.5, 0.9, o.surfaceNormal.y));
  const soaked = o.albedo.max(0).pow(WET_DARKENING_POWER);
  const roughnessMid = o.roughness.mul(mix(1, WET_PORE_SMOOTHING, pores));
  return {
    albedo: mix(o.albedo, soaked, pores),
    roughness: mix(roughnessMid, float(WET_FILM_ROUGHNESS), film),
    normal: tslSafeSurfaceNormal(mix(o.normal, o.surfaceNormal, pooling), o.surfaceNormal),
    pores, film,
  };
}
