import { SphericalHarmonics3, Vector3 } from 'three';
import type { ArtAssetManager } from '../assets/types';
import { SKY_LUMA } from '../env/look';
import type { BounceTint } from '../env/sky';

type RGB = readonly [number, number, number];
export interface KibaleLight {
  readonly open: RGB;
  readonly forest: RGB;
  readonly maxMix: number;
}

const WIDTH = 128, HEIGHT = 64;
const HEADER = 16, SH_FLOATS = 9 * 3;
const FIELD_BYTES = (SH_FLOATS + 1) * 4 + WIDTH * HEIGHT * 8;
const FADE_SECONDS = .5;
const luma = ([r, g, b]: RGB) => r * SKY_LUMA[0] + g * SKY_LUMA[1] + b * SKY_LUMA[2];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

/** Read the sun-removed KIB1 radiance fields as unit-luminance diffuse colours. */
export function readKibaleLight(ambient: unknown, metadata: unknown): KibaleLight | null {
  if (!(ambient instanceof ArrayBuffer) || ambient.byteLength !== HEADER + 2 * FIELD_BYTES ||
      !(metadata instanceof ArrayBuffer)) return null;
  const view = new DataView(ambient);
  if (view.getUint32(0) !== 0x4b494231 || view.getUint32(4, true) !== 1 ||
      view.getUint32(8, true) !== WIDTH || view.getUint32(12, true) !== HEIGHT) return null;
  let info: unknown;
  try { info = JSON.parse(new TextDecoder().decode(metadata)); } catch { return null; }
  if (!record(info) || info.version !== 1 || info.width !== WIDTH || info.height !== HEIGHT ||
      info.basis !== 'Three radiance SH' || info.orientation !== 'rd' || info.normalizedUpperMean !== 1 ||
      info.diffuseGain !== 1 || !Array.isArray(info.fields) || info.fields.length !== 2 ||
      typeof info.maxMix !== 'number' || !Number.isFinite(info.maxMix) || info.maxMix < 0) return null;

  function field(stats: unknown, id: string, start: number, y: number): RGB | null {
    const scale = view.getFloat32(start + SH_FLOATS * 4, true);
    if (!record(stats) || stats.id !== id || typeof stats.removed !== 'number' || !(stats.removed > 0) ||
        typeof stats.originalScale !== 'number' || Math.fround(stats.originalScale) !== scale ||
        !(scale > 0 && Number.isFinite(scale))) return null;
    const sh = Array.from({ length: SH_FLOATS }, (_, i) => view.getFloat32(start + i * 4, true));
    if (!sh.every(Number.isFinite) || sh[0] <= 0 || sh[1] <= 0 || sh[2] <= 0) return null;
    const irradiance = new SphericalHarmonics3().fromArray(sh).getIrradianceAt(new Vector3(0, y, 0), new Vector3());
    if (Math.min(irradiance.x, irradiance.y, irradiance.z) <= 0) return null;
    return irradiance.divideScalar(luma(irradiance.toArray())).toArray();
  }
  const forest = field(info.fields[0], 'rainforest_trail', HEADER, -1);
  const open = field(info.fields[1], 'kloofendal_48d_partly_cloudy_puresky', HEADER + FIELD_BYTES, 1);
  return forest && open ? { forest, open, maxMix: Math.min(.3, info.maxMix) } : null;
}

/** Cover runs from open sky to light reflected by the forest floor. Preserve the live rig's luminance. */
export function blendKibaleBounce(base: RGB, light: KibaleLight | null, cover: number, strength: number): RGB {
  if (!light || !(strength > 0) || !Number.isFinite(cover)) return base;
  const weight = light.maxMix * Math.min(1, strength);
  const reflected = Math.min(1, Math.max(0, cover));
  const energy = luma(base) * weight;
  const channel = (i: number) => base[i] * (1 - weight) +
    energy * (light.open[i] * (1 - reflected) + light.forest[i] * reflected);
  return [channel(0), channel(1), channel(2)];
}

/** The bridge and foliage shaders already weight sky and canopy bounce by local cover. */
export function requestKibaleLight(assets: ArtAssetManager, priority: number): BounceTint {
  const ambient = assets.request('kibale/kibale-ambient-v1', priority);
  const metadata = assets.request('kibale/kibale-lighting', priority);
  let generation = -1, fade = 0;
  let light: KibaleLight | null = null;
  return (sky, canopy, daylight, dt) => {
    if (ambient.state !== 'ready' || metadata.state !== 'ready') return;
    const next = ambient.generation + metadata.generation;
    if (generation !== next) {
      generation = next;
      light = readKibaleLight(ambient.value, metadata.value);
      fade = 0;
    }
    if (!light) return;
    fade = Math.min(1, fade + dt / FADE_SECONDS);
    const strength = daylight * fade;
    if (strength <= 0) return;
    sky.fromArray(blendKibaleBounce([sky.r, sky.g, sky.b], light, 0, strength));
    const [r, g, b] = blendKibaleBounce([canopy.x, canopy.y, canopy.z], light, 1, strength);
    canopy.set(r, g, b, canopy.w);
  };
}
