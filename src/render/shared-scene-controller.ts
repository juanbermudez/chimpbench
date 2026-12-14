// What the WebGL2 scene (src/scene.ts) and the WebGPU scene (render/webgpu/scene-webgpu.ts) decide the same way, kept
// in one place so the two cannot drift: the environment effect flags, the URL diagnostic switches, and when the art
// asset manager is allowed to start.
import type { ArtAssetManager } from './assets';
import { startAssets } from './assets';
import type { BiomeEffects } from './env/shared';

/** Environment effects a scene draws when the URL carries no ?biome= override. */
export const SCENE_EFFECTS: Readonly<Partial<BiomeEffects>> = {
  proxies: true, transmission: true, wood: true, contact: true, water: true, pcss: true, specularAA: true, relief: true,
};

/** URL switches. `on` is true for name=1 or name=true. */
export interface SceneFlags { has(name: string): boolean; on(name: string): boolean; get(name: string): string | null }
export function sceneFlags(search: string = typeof location !== 'undefined' ? location.search : ''): SceneFlags {
  const params = new URLSearchParams(search);
  return {
    has: name => params.has(name),
    get: name => params.get(name),
    on: name => { const v = params.get(name); return v === '1' || v === 'true'; },
  };
}
/** ?actors=0 draws the frame without the creature layer, so its GPU cost can be read as a difference. */
export function actorsEnabled(flags: SceneFlags): boolean { return flags.get('actors') !== '0'; }

/** Time the asset manager may spend per frame, in milliseconds. */
export const ASSET_PUMP_MS = 1.0;

/**
 * Drives the asset manager from a scene's frame loop. `begin` runs once per frame before anything reads an asset.
 * `presented` runs after a frame has been submitted for display: the first call starts the manager, so nothing in the
 * first frame can have waited on art, and the first download begins on the frame after it.
 */
export function createAssetPump(assets: ArtAssetManager) {
  let started = false;
  return {
    get started() { return started; },
    begin() { assets.pump(ASSET_PUMP_MS); },
    presented() { if (!started) { started = true; startAssets(assets); } },
  };
}
