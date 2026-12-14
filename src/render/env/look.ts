import * as THREE from 'three';

// Metres and scene-linear values shared by the GLSL and WebGPU paths.
export const WATER_LEVEL = 0.32;
export const GROUND_HALF = 128;
export const HEIGHT_HALF = 220;
export const BARK_MEAN = new THREE.Color('#857b6b');
/** Linear albedo of the field overview's cartographic surround, the one source of the matte colour: sky.ts lights it
 * into uOverviewMatte, which the map's outer band (overview.ts) and the sky backdrop both fade to at full overview, so
 * the map's straight cut edge disappears. */
export const OVERVIEW_MATTE = new THREE.Color().setRGB(0.07, 0.075, 0.062, THREE.LinearSRGBColorSpace);
/** Perspective views: no haze, mist or shaft glow within this distance (m) of the camera, so the followed animal (close
 * orbit ~8–14 m) is never veiled. The fog (sky.ts) and the sun shafts (weather.ts) share it. Design assumption. */
export const HAZE_START_PERSPECTIVE = 15;
/** Linear scene luminance above which a pixel feeds the bloom pass (post.ts). The sky dome keeps itself under it
 * (sky.ts), so only highlights on things (sun glints, wet leaves, lightning-lit surfaces) and the sun disc bloom. */
export const BLOOM_THRESHOLD = 2.2;
export const SKY_CEILING = BLOOM_THRESHOLD * 0.85;
export const SUN_DISC_CEILING = 40;
export const WATER_SIGMA = [2.25, 2.75, 4.1] as const;
export const LITTER_TILE = 2.4;
export const MOUNTAIN_TINT = [.74, .79, .86] as const;
export const WATER_DEEP = [.007, .009, .005] as const;
export const WATER_TEA = [.075, .052, .022] as const;
export const WATER_RIFFLE = [.095, .07, .035] as const;
export const WATER_FOAM = [.52, .53, .48] as const;
export const SKY_LUMA = [.2126, .7152, .0722] as const;
