import { WATER_LEVEL, GROUND_HALF, HEIGHT_HALF, BARK_MEAN, OVERVIEW_MATTE } from './look';
export * from './look';
import * as THREE from 'three';
import { simplex4d } from 'math/noise';
import type { Quality, ViewMode, Weather, World } from '../../types';

// Shared environment state, uniforms and shader patches. Every environment
// module reads the same smoothed EnvState and the same uniform objects, so
// wind, wetness, cloud shadows and the close-view cutaway stay coherent across
// terrain, foliage, bark and water without per-material bookkeeping.



export interface EnvState {
  hour: number; dayOfYear: number; daylight: number; night: number;
  sunAltitude: number; sunAzimuth: number; sunDir: THREE.Vector3; moonDir: THREE.Vector3;
  moonPhase: number; moonLight: number;
  weather: Weather; rain: number; cloud: number; wind: number; humidity: number; temperature: number;
  windDir: THREE.Vector2; wet: number; flash: number; lightningAt: number; season: 'wet' | 'dry';
  fruitIndex: number;
}

export function createEnvState(): EnvState {
  return {
    hour: 8, dayOfYear: 80, daylight: 1, night: 0, sunAltitude: 0.5, sunAzimuth: Math.PI / 2,
    sunDir: new THREE.Vector3(0, 1, 0), moonDir: new THREE.Vector3(0, -1, 0), moonPhase: 0.5, moonLight: 0,
    weather: 'clear', rain: 0, cloud: 0.3, wind: 0.25, humidity: 0.8, temperature: 22,
    windDir: new THREE.Vector2(-0.8, 0.6), wet: 0, flash: 0, lightningAt: -1, season: 'wet', fruitIndex: 0.5,
  };
}

const LAT = 0.5 * Math.PI / 180; // Kibale sits half a degree north of the equator
/** Solar position fallback when the simulation does not provide one. Solar noon ≈ 12:58 EAT at 30.4°E. */
export function solarPosition(hour: number, dayOfYear: number, out: { alt: number; az: number }) {
  const decl = 23.44 * Math.PI / 180 * Math.sin(2 * Math.PI * (dayOfYear - 81) / 365);
  const h = (hour - 12.95) / 24 * Math.PI * 2;
  const sinAlt = Math.sin(LAT) * Math.sin(decl) + Math.cos(LAT) * Math.cos(decl) * Math.cos(h);
  const alt = Math.asin(THREE.MathUtils.clamp(sinAlt, -1, 1));
  const cosAz = (Math.sin(decl) - sinAlt * Math.sin(LAT)) / Math.max(1e-4, Math.cos(alt) * Math.cos(LAT));
  let az = Math.acos(THREE.MathUtils.clamp(cosAz, -1, 1));
  if (Math.sin(h) > 0) az = Math.PI * 2 - az;
  out.alt = alt; out.az = az;
}

/** World axes: north is -z, east is +x. Azimuth is clockwise from north. */
export function directionFrom(alt: number, az: number, out: THREE.Vector3): THREE.Vector3 {
  const c = Math.cos(alt);
  return out.set(Math.sin(az) * c, Math.sin(alt), -Math.cos(az) * c).normalize();
}

const solar = { alt: 0, az: 0 };
const smooth = (current: number, target: number, rate: number, dt: number) => current + (target - current) * (1 - Math.exp(-rate * dt));

export interface CaptureWeather {
  minute: number;
  dayOfYear: number;
  moonPhase: number;
  weatherPreset: 'sun' | 'overcast' | 'mist' | 'moon' | 'storm';
  weather: readonly [number, number, number, number, number];
}

/** Reads world.environment defensively (the simulation may be mid-rewrite) and smooths abrupt weather steps. */
export function readEnvironment(world: World, state: EnvState, dt: number, elapsed: number, first: boolean, shot?: CaptureWeather) {
  let e = (world as Partial<World>).environment as Partial<World['environment']> | undefined;
  if (shot) {
    const [rain, cloud, wind, humidity] = shot.weather;
    const weather = shot.weatherPreset === 'storm' ? 'storm' : rain > .08 ? 'rain' : cloud > .5 ? 'cloudy' : 'clear';
    e = { ...e, dayOfYear: shot.dayOfYear, moonPhase: shot.moonPhase, weather, rain, cloud, wind, humidity,
      sunAltitude: undefined, sunAzimuth: undefined, daylight: undefined, lightningAt: -1 };
  }
  const hour = shot ? shot.minute / 60 : Number.isFinite(world.hour) ? world.hour : 8;
  const doy = e?.dayOfYear ?? 80;
  state.hour = hour; state.dayOfYear = doy;
  let alt = e?.sunAltitude; let az = e?.sunAzimuth;
  if (!Number.isFinite(alt) || !Number.isFinite(az)) { solarPosition(hour, doy, solar); alt = solar.alt; az = solar.az; }
  state.sunAltitude = alt!; state.sunAzimuth = az!;
  directionFrom(alt!, az!, state.sunDir);
  state.daylight = e?.daylight ?? THREE.MathUtils.smoothstep(alt!, -0.1, 0.14);
  state.night = 1 - THREE.MathUtils.smoothstep(alt!, -0.2, 0.02);
  state.moonPhase = e?.moonPhase ?? 0.5;
  // The moon trails the sun by phase × 24 h; the same arc approximation keeps its lit limb pointing at the sun.
  solarPosition(hour - state.moonPhase * 24, doy, solar);
  directionFrom(solar.alt, solar.az, state.moonDir);
  const illumination = (1 - Math.cos(state.moonPhase * Math.PI * 2)) / 2;
  state.moonLight = illumination * THREE.MathUtils.smoothstep(state.moonDir.y, -0.02, 0.2);
  state.weather = e?.weather ?? 'clear';
  const rate = first || shot ? 1e6 : 1.2;
  state.rain = smooth(state.rain, THREE.MathUtils.clamp(e?.rain ?? (state.weather === 'storm' ? 0.9 : state.weather === 'rain' ? 0.55 : 0), 0, 1), rate, dt);
  state.cloud = smooth(state.cloud, THREE.MathUtils.clamp(e?.cloud ?? (state.weather === 'clear' ? 0.25 : state.weather === 'cloudy' ? 0.65 : 0.95), 0, 1), rate, dt);
  state.wind = smooth(state.wind, THREE.MathUtils.clamp(e?.wind ?? (state.weather === 'storm' ? 0.9 : 0.25), 0, 1.5), rate, dt);
  state.humidity = e?.humidity ?? 0.8;
  state.temperature = e?.temperature ?? 22;
  state.season = e?.season ?? 'wet';
  state.fruitIndex = e?.fruitIndex ?? 0.5;
  state.lightningAt = e?.lightningAt ?? -1;
  // Prevailing easterlies with a slow veer; the sim only models wind strength.
  const a = 2.6 + Math.sin(elapsed * 0.013) * 0.35;
  state.windDir.set(Math.cos(a), Math.sin(a));
  // Surfaces soak quickly and dry slowly, so wet sheen lingers after a storm.
  const wetTarget = state.rain > 0.08 ? Math.min(1, 0.35 + state.rain) : 0;
  state.wet = shot ? shot.weather[4] : first ? wetTarget : smooth(state.wet, wetTarget, wetTarget > state.wet ? 0.35 : 0.04, dt);
}

// ---------------------------------------------------------------------------
// Uniforms shared by every patched material
// ---------------------------------------------------------------------------

// Scalar uniform wrapper that avoids creating per-frame objects.
export class ScalarUniform {
  value = NaN;
  constructor(initial: number) { this.value = initial; }
}

export function prefixUploader(attribute: THREE.BufferAttribute) {
  const empty = attribute.updateRanges;
  const range = { start: 0, count: 0 };
  const prefix = [range];
  // Three calls clearUpdateRanges after upload; restoring empty avoids array allocation.
  attribute.clearUpdateRanges = () => { attribute.updateRanges = empty; };
  return (count: number) => {
    range.count = Math.max(1, count) * attribute.itemSize;
    attribute.updateRanges = prefix;
    attribute.needsUpdate = true;
  };
}

export const MAX_FEED = 8;


export interface FieldFruitUniform extends THREE.IUniform<THREE.Texture> {
  readonly params: THREE.IUniform<THREE.Vector2>;
}

/** Per-effect A/B controls. Opt in with ?biome=all or a comma-separated list until the GPU budget is measured. */
export function biomeEffects(search = typeof location === 'undefined' ? '' : location.search) {
  const ids = new URLSearchParams(search).get('biome')?.toLowerCase().split(',') ?? [];
  const on = (id: string) => ids.includes('all') || ids.includes(id);
  return { proxies: on('b1'), wood: on('b4'), specularAA: on('b10'), relief: on('b12'), transmission: on('b2'),
    contact: on('b7'), water: on('b8'), pcss: on('b9') };
}
export type BiomeEffects = Readonly<ReturnType<typeof biomeEffects>>;

export interface SharedUniforms {
  // The same construction settings feed streamed geometry, texture bakes and shader weights.
  uBiome: THREE.IUniform<THREE.Vector3> & { readonly effects: BiomeEffects }; // transmission, floor, water
  uSpecularAA: THREE.IUniform<number>;
  uPcssWeight: THREE.IUniform<number>;
  uCanopyHeight: THREE.IUniform<number>;
  uShadowPitch: THREE.IUniform<number>;
  uContactStamp: THREE.IUniform<THREE.Texture>;
  uContactRect: THREE.IUniform<THREE.Vector4>; // centre XZ, inverse span, active
  uShadowVis: THREE.IUniform<number>;
  uCanopyBounce: THREE.IUniform<THREE.Vector4>;
  uFeed: THREE.IUniform<THREE.Vector4[]>;
  uFeedCount: THREE.IUniform<number>;
  uDebugFlow: THREE.IUniform<number>;
  uFieldFruit: FieldFruitUniform;
  /** Alpha-to-coverage steps for the colour pass (post.envCoverage): 0 off, 1 four samples, 2 two samples. */
  uEnvCoverage: THREE.IUniform<number>;
  uLeafGain: THREE.IUniform<number>;
  uTime: THREE.IUniform<number>; uWind: THREE.IUniform<number>; uWindDir: THREE.IUniform<THREE.Vector2>;
  uWet: THREE.IUniform<number>; uRain: THREE.IUniform<number>;
  uCloudAmt: THREE.IUniform<number>; uCloudOffset: THREE.IUniform<THREE.Vector2>; uNoise: THREE.IUniform<THREE.Texture>;
  uKeyDir: THREE.IUniform<THREE.Vector3>; uKeyColor: THREE.IUniform<THREE.Color>;
  /** Primary protected target (x, y, z, radius; w = 0 off): the fine clump cut and the host skylight (perspective views). */
  uCut: THREE.IUniform<THREE.Vector4>; uCutCam: THREE.IUniform<THREE.Vector3>;
  /** Keep-clear fades (occluders.ts): one RGBA8 texel per tree/rock/log (crown, wood, limbs, host). */
  uFade: THREE.IUniform<THREE.Texture>;
  /** Protected targets (x, y, z, radius) for the understory, uKeepN of them live; uNearR clears plants near the camera. */
  uKeep: THREE.IUniform<THREE.Vector4[]>; uKeepN: THREE.IUniform<number>; uNearR: THREE.IUniform<number>;
  /** Camera forward (xyz) and 1 for orthographic views; the targets' pixel margin in world units (see envKeepClump). */
  uKeepView: THREE.IUniform<THREE.Vector4>; uKeepMargin: THREE.IUniform<number>;
  /** RTS canopy lens: centre (NDC x, y), radius (NDC y units), strength; uLensK = (aspect, focus height, 0, 0). */
  uLens: THREE.IUniform<THREE.Vector4>; uLensK: THREE.IUniform<THREE.Vector4>;
  uHeight: THREE.IUniform<THREE.Texture>; uHeightHalf: THREE.IUniform<number>;
  uGround: THREE.IUniform<THREE.Texture>; uGroundHalf: THREE.IUniform<number>;
  /** World xz at the centre of the height and ground textures: (0, 0) for the compressed map; the field view's
   * window centre (C5b), so the same ±220 m / ±128 m textures follow the streamed window. */
  uOrigin: THREE.IUniform<THREE.Vector2>;
  uTerritory: THREE.IUniform<number>;
  /** Near-field understory tile centre (xz) and size; w = 1 when perspective views draw it. */
  uNear: THREE.IUniform<THREE.Vector4>;
  /** Animals near the camera (x, z, radius, 0) that part the understory (E8); uBendCount of them are live. */
  uBend: THREE.IUniform<THREE.Vector4[]>; uBendCount: THREE.IUniform<number>;
  /** Readability fill added after canopy occlusion (moonlit/twilight floor in close views). */
  uFill: THREE.IUniform<THREE.Color>;
  // Territory (read by the ground and, softly, by crowns).
  uTroops: THREE.IUniform<THREE.Vector4[]>; uTroopColors: THREE.IUniform<THREE.Color[]>;
  uTroopCount: THREE.IUniform<number>; uTerritoryOn: THREE.IUniform<number>; uTerritoryTime: THREE.IUniform<number>;
  /** 0..1 how much the 8 km field overview shows; 0 everywhere else. One value per frame for the map and the sky: in
   * the scene sky.setOverviewWeight writes it before anything draws; a standalone overview.update writes it itself. */
  uOverviewWeight: THREE.IUniform<number>;
  /** OVERVIEW_MATTE lit by this frame's key, sky light and fill (linear radiance; sky.ts writes it each update). The
   * map's outer 140 m and the sky backdrop both end on this exact colour, so the survey border meets the sky with no
   * seam. Default: the unlit albedo, for standalone callers. */
  uOverviewMatte: THREE.IUniform<THREE.Color>;
  /** Sun height (sunDir.y), whichever light is the key: day-only looks key off it, so a high moon (the night key) never
   * switches them on. Default 0.5 (day) for standalone callers; sky.ts updates it each frame. */
  uSunY: THREE.IUniform<number>;
}

export const MAX_TROOPS = 8;
export const MAX_BEND = 24;
export const MAX_KEEP = 8;

export const TERRITORY_GLSL = /* glsl */`
uniform vec4 uTroops[ ${MAX_TROOPS} ];
uniform vec3 uTroopColors[ ${MAX_TROOPS} ];
uniform int uTroopCount;
uniform float uTerritoryOn;
uniform float uTerritoryTime;
vec3 territoryGlow( vec2 p ) {
  if ( uTerritoryOn < 0.001 ) return vec3( 0.0 );
  vec3 glow = vec3( 0.0 );
  float inside = 0.0;
  vec3 overlapCol = vec3( 0.0 );
  for ( int i = 0; i < ${MAX_TROOPS}; i ++ ) {
    if ( i >= uTroopCount ) break;
    vec4 t = uTroops[ i ];
    vec2 d = p - t.xy;
    float r = length( d );
    float sd = r - t.z;
    float emphasis = 0.55 + t.w * 0.9;
    float edge = exp( - abs( sd ) * 1.6 ) + exp( - abs( sd ) * 0.35 ) * 0.25;
    float angle = atan( d.y, d.x );
    float dash = smoothstep( 0.3, 0.5, fract( angle * t.z / 3.0 - uTerritoryTime * 0.25 ) ) * ( 1.0 - smoothstep( 0.8, 1.0, fract( angle * t.z / 3.0 - uTerritoryTime * 0.25 ) ) );
    float line = ( 1.0 - smoothstep( 0.0, 0.7, abs( sd ) ) ) * ( 0.7 + dash * 1.1 );
    float fill = ( 1.0 - smoothstep( - 2.0, 0.0, sd ) ) * ( 0.07 + t.w * 0.12 );
    glow += uTroopColors[ i ] * ( edge * 0.6 + line * 1.6 + fill ) * emphasis;
    float isIn = 1.0 - smoothstep( - 0.5, 0.5, sd );
    inside += isIn;
    overlapCol += uTroopColors[ i ] * isIn;
  }
  if ( inside > 1.5 ) {
    // Contested ground: diagonal hatching in the blended community colours.
    float hatch = smoothstep( 0.4, 0.5, abs( fract( ( p.x + p.y ) * 0.35 + uTerritoryTime * 0.05 ) - 0.5 ) );
    glow += overlapCol / inside * hatch * 0.55 + vec3( 0.35, 0.08, 0.04 ) * 0.25;
  }
  return glow * uTerritoryOn;
}
`;


export function createSharedUniforms(noise: THREE.Texture, height: THREE.Texture, overrides?: Partial<BiomeEffects>): SharedUniforms {
  const effects = biomeEffects();
  if (overrides) {
    for (const key of Object.keys(effects) as (keyof BiomeEffects)[]) {
      const value = overrides[key];
      if (typeof value === 'boolean') effects[key] = value;
    }
  }
  return {
    uBiome: { effects, value: new THREE.Vector3(+effects.transmission, +effects.contact, +effects.water) },
    uSpecularAA: { value: +effects.specularAA }, uPcssWeight: { value: +effects.pcss }, uCanopyHeight: { value: 0 }, uShadowPitch: { value: 0 },
    uContactStamp: { value: height }, uContactRect: { value: new THREE.Vector4(0, 0, 0, 0) },
    uShadowVis: { value: 1 },
    uCanopyBounce: { value: new THREE.Vector4(0, 0, 0, 0) },
    uFeed: { value: Array.from({ length: MAX_FEED }, () => new THREE.Vector4(0, 0, 0, 0)) },
    uFeedCount: { value: 0 },
    uDebugFlow: { value: typeof location !== 'undefined' &&
      new URLSearchParams(location.search).get('debug') === 'flow' ? 1 : 0 },
    uFieldFruit: { value: height, params: { value: new THREE.Vector2(0, 0) } },
    uEnvCoverage: { value: 1 },
    uLeafGain: { value: 1 },
    uTime: { value: 0 }, uWind: { value: 0.3 }, uWindDir: { value: new THREE.Vector2(1, 0) },
    uWet: { value: 0 }, uRain: { value: 0 },
    uCloudAmt: { value: 0 }, uCloudOffset: { value: new THREE.Vector2() }, uNoise: { value: noise },
    uKeyDir: { value: new THREE.Vector3(0, 1, 0) }, uKeyColor: { value: new THREE.Color(1, 1, 1) },
    uCut: { value: new THREE.Vector4(0, 0, 0, 0) }, uCutCam: { value: new THREE.Vector3() },
    uFade: { value: height },
    uKeep: { value: Array.from({ length: MAX_KEEP }, () => new THREE.Vector4(0, -1e4, 0, 0)) }, uKeepN: { value: 0 }, uNearR: { value: 0 },
    uKeepView: { value: new THREE.Vector4(0, 0, -1, 0) }, uKeepMargin: { value: 0 },
    uLens: { value: new THREE.Vector4(0, 0, 0, 0) }, uLensK: { value: new THREE.Vector4(1.6, 0, 0, 0) },
    uHeight: { value: height }, uHeightHalf: { value: HEIGHT_HALF },
    uGround: { value: height }, uGroundHalf: { value: GROUND_HALF },
    uOrigin: { value: new THREE.Vector2() },
    uTerritory: { value: 0 },
    uNear: { value: new THREE.Vector4(0, 0, 64, 0) },
    uBend: { value: Array.from({ length: MAX_BEND }, () => new THREE.Vector4(1e4, 1e4, 0, 0)) }, uBendCount: { value: 0 },
    uFill: { value: new THREE.Color(0, 0, 0) },
    uTroops: { value: Array.from({ length: MAX_TROOPS }, () => new THREE.Vector4()) },
    uTroopColors: { value: Array.from({ length: MAX_TROOPS }, () => new THREE.Color()) },
    uTroopCount: { value: 0 }, uTerritoryOn: { value: 0 }, uTerritoryTime: { value: 0 },
    uOverviewWeight: { value: 0 },
    uOverviewMatte: { value: OVERVIEW_MATTE.clone() },
    uSunY: { value: 0.5 },
  };
}

/** Frame data every environment module receives. */
export interface EnvFrame {
  dt: number; elapsed: number; camera: THREE.Camera; target: THREE.Vector3;
  env: EnvState; quality: Quality; mode: ViewMode; weatherLayer: boolean;
  /** World units per screen pixel at the view target, for pixel-stable streaks. */
  pixelWorld: number;
}

// ---------------------------------------------------------------------------
// Resource ownership
// ---------------------------------------------------------------------------

export class Owner {
  private items: { dispose(): void }[] = [];
  own<T extends { dispose(): void }>(item: T): T { this.items.push(item); return item; }
  dispose() { for (const item of this.items) item.dispose(); this.items.length = 0; }
}

// ---------------------------------------------------------------------------
// Procedural tileable noise (RGBA: four independent fbm fields)
// ---------------------------------------------------------------------------

export function createNoiseTexture(seed: number, size = 256): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  const gens = [0, 1, 2, 3].map(i => simplex4d.create(seed + i * 7919));
  // Mapping the square onto a 4D torus makes the fbm tile seamlessly.
  const freqs = [1, 2, 4, 8];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = x / size * Math.PI * 2; const v = y / size * Math.PI * 2;
    for (let c = 0; c < 4; c++) {
      let sum = 0; let amp = 0.5; let norm = 0;
      const base = c === 3 ? 4 : c + 1;
      for (let o = 0; o < 4; o++) {
        const f = base * freqs[o] * 0.35;
        sum += amp * simplex4d.sample(gens[c], Math.cos(u) * f, Math.sin(u) * f, Math.cos(v) * f, Math.sin(v) * f);
        norm += amp; amp *= 0.5;
      }
      data[(y * size + x) * 4 + c] = Math.max(0, Math.min(255, Math.round((sum / norm * 0.5 + 0.5) * 255)));
    }
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

// ---------------------------------------------------------------------------
// Global atmosphere: height fog + ground mist for every material in the scene
// ---------------------------------------------------------------------------

let atmosphereInstalled = false;
/**
 * Replaces three's linear-fog chunks so any material (including creature
 * materials we do not own) receives the same exp² haze plus valley mist.
 * THREE.Fog's two floats are repurposed: fog.near = exp² density,
 * floor(fog.far) = fog start distance (ortho cameras sit far away),
 * fract(fog.far) = ground-mist amount. FogExp2 keeps stock behaviour.
 */
export function installAtmosphere() {
  if (atmosphereInstalled) return;
  atmosphereInstalled = true;
  const chunk = THREE.ShaderChunk as unknown as Record<string, string>;
  chunk.fog_pars_vertex = '#ifdef USE_FOG\n varying float vFogDepth;\n varying vec3 vFogWorld;\n #ifdef ENV_MIST_HEIGHT\n  varying float vFogMistY;\n #endif\n#endif\n';
  chunk.fog_vertex = `#ifdef USE_FOG
  vFogDepth = - mvPosition.z;
  vFogWorld = cameraPosition + transpose( mat3( viewMatrix ) ) * mvPosition.xyz;
  #ifdef ENV_MIST_HEIGHT
    vFogMistY = envMistY( vFogWorld );
  #endif
#endif
`;
  chunk.fog_pars_fragment = `#ifdef USE_FOG
  uniform vec3 fogColor;
  varying float vFogDepth;
  varying vec3 vFogWorld;
  #ifdef ENV_MIST_HEIGHT
    varying float vFogMistY;
  #endif
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear;
    uniform float fogFar;
  #endif
#endif
`;
  chunk.fog_fragment = `#ifdef USE_FOG
  #ifdef FOG_EXP2
    float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
  #else
    float fogStart = floor( fogFar );
    float fogMist = fract( fogFar );
    float fogD = max( vFogDepth - fogStart, 0.0 );
    float fogFactor = 1.0 - exp( - fogNear * fogNear * fogD * fogD );
    // Mist pools in the valley and drifts in soft banks (cheap sine lattice, no texture needed).
    vec2 fogP = vFogWorld.xz * 0.021;
    float fogBank = 0.55 + 0.25 * sin( fogP.x + sin( fogP.y * 1.3 ) * 1.7 ) * sin( fogP.y * 0.8 - sin( fogP.x * 0.7 ) * 1.3 ) + 0.2 * sin( fogP.x * 2.9 + fogP.y * 2.3 );
    float fogY = vFogWorld.y;
    #ifdef ENV_MIST_HEIGHT
      // Patched environment surfaces: mist height relative to the local ground (vertex-baked, see envMistY), so it
      // hugs every slope instead of filling the valley to one absolute level and veiling the slopes behind.
      fogY = vFogMistY;
    #endif
    float fogGround = exp( - max( fogY - 0.2, 0.0 ) * 0.42 ) * fogBank;
    #ifdef ENV_MIST_HEIGHT
    {
      // Low sun: mist scatters forward, brighter toward the sun and thinner away from it, so the dawn glow stays
      // directional instead of washing the whole lower band pale.
      float fogSL = length( uKeyDir.xz );
      vec3 fogRay = vFogWorld - cameraPosition;
      float fogRL = length( fogRay.xz );
      if ( fogSL > 1e-3 && fogRL > 1e-3 ) {
        float fogFace = dot( fogRay.xz / fogRL, uKeyDir.xz / fogSL ) * 0.5 + 0.5;
        fogGround *= mix( 1.0, 0.7 + 0.45 * fogFace, 1.0 - smoothstep( 0.12, 0.45, uKeyDir.y ) );
      }
    }
    #endif
    #ifdef MGOGO_CREATURE
      // Animals stay legible in dawn mist: thinner ground mist and a cap on total haze.
      fogGround *= 0.3;
    #endif
    fogFactor = max( fogFactor, fogMist * fogGround * ( 1.0 - exp( - fogD * 0.05 ) ) );
    #ifdef MGOGO_CREATURE
      fogFactor = min( fogFactor, 0.5 );
    #endif
  #endif
  gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, clamp( fogFactor, 0.0, 1.0 ) );
#endif
`;
}

export function setAtmosphere(fog: THREE.Fog, density: number, start: number, mist: number) {
  fog.near = density;
  fog.far = Math.max(0, Math.floor(start)) + THREE.MathUtils.clamp(mist, 0, 0.995);
}

// ---------------------------------------------------------------------------
// Material patching
// ---------------------------------------------------------------------------

export interface PatchOptions {
  litter?: { albedo: THREE.Texture; normal: THREE.Texture; mean: THREE.Vector4; rainAtlas: THREE.Texture };
  fruit?: { glow: THREE.IUniform<number>; scale: THREE.IUniform<number>; min: THREE.IUniform<THREE.Vector4> };
  crop?: { map: THREE.Texture; strength: THREE.IUniform<number> };
  ring?: boolean;
  overview?: { hole: THREE.IUniform<THREE.Vector3>; weight: THREE.IUniform<number>; half: number };
  ground?: boolean;
  leafDetail?: THREE.Texture;
  feed?: boolean;
  plantProfile?: boolean;
  /** WebGPU forest floor: aPlace, aTurn and aTint carry the instance, aLayer the vertex's atlas layer and shade. */
  scan?: boolean;
  log?: boolean;
  /** 'crown': whole clump sways by world height; 'plant': bends by local vertex height; 'trunk': very slight. */
  wind?: 'crown' | 'plant' | 'trunk' | 'none';
  /** Local-space height that reaches full bend for 'plant' wind. */
  plantHeight?: number;
  /**
   * Keep-clear fade from the per-object fade texture (aObj attribute, occluders.ts): 'crown' thins leaf clumps one at
   * a time (per-clump hash thresholds; plus the RTS canopy lens and the fine cut on the primary sight line), 'wood'
   * dissolves bark, rock and log under a world-space noise edge (alpha-to-coverage), 'shrink' scales fruit clusters.
   */
  fade?: 'crown' | 'wood' | 'shrink';
  /** Understory keep-clear: plants shrink into their root around protected targets' sight lines and near the
   * camera. The value is the plant's local height above its origin, in instance-scale units. */
  keep?: number;
  /** Perspective views only: plants shrink over the last 8 m before this distance from the camera (understory limit). */
  far?: number;
  wet?: number;            // 0..1 how much rain darkens/glosses this surface
  cloud?: boolean;
  foliage?: boolean;       // bent crown normals via aCrown, translucency, shell AO, alpha sharpening
  moss?: number;           // up-facing moss tint strength (rocks, logs, bark)
  bark?: boolean;          // cylinder UVs, with continuous axial phase
  /** Sky occlusion under the canopy from the crown-cover map, fading with height above ground. */
  forestAO?: boolean;
  /** Mottled mineral albedo (rocks). */
  stone?: boolean;
  /** Alpha-to-coverage sharpening for alpha-tested cards (implied by foliage). */
  a2c?: boolean;
  /** Territory boundaries tint this surface softly (crowns), so ranges read from above the canopy. */
  territory?: boolean;
  /** Instances tile a camera-following patch (aSeed.xy in [0,1]); positions come from the height texture. */
  nearField?: boolean;
  /** Understory parts around nearby animals (uBend). */
  bend?: boolean;
  /** Near-field decals: every vertex sits on the terrain (height texture) 2.5 cm up, so flat cards follow slopes. */
  drape?: boolean;
}

const CONTACT_GLSL = /* glsl */`
uniform sampler2D uContactStamp;
uniform vec4 uContactRect;
float envContact(vec2 xz) {
  vec2 q = (xz - uContactRect.xy) * uContactRect.z;
  float edge = max(abs(q.x),abs(q.y));
  if (uContactRect.w == 0.0 || edge >= 0.5) return 0.0;
  return textureLod(uContactStamp, q + 0.5, 0.0).r * (1.0-smoothstep(0.46,0.5,edge));
}
`;

const COMMON_VERT_PARS = /* glsl */`
uniform float uTime; uniform float uWind; uniform vec2 uWindDir; uniform sampler2D uNoise;
uniform vec4 uCut; uniform vec3 uCutCam;
uniform vec4 uKeep[ ${MAX_KEEP} ]; uniform int uKeepN; uniform vec4 uKeepView; uniform float uKeepMargin; uniform float uNearR;
#ifdef ENV_BEND
uniform vec4 uBend[ ${MAX_BEND} ]; uniform int uBendCount;
// Understory parting (E8): stems within an animal's radius lean away from it, more toward their tips.
vec3 envBendAway( vec3 p, float tipK ) {
  vec3 off = vec3( 0.0 );
  for ( int i = 0; i < ${MAX_BEND}; i ++ ) {
    if ( i >= uBendCount ) break;
    vec2 d = p.xz - uBend[ i ].xy;
    float r = uBend[ i ].z, l = length( d );
    float k = 1.0 - smoothstep( r * 0.4, r, l );
    if ( k > 0.0 ) { vec2 dir = l > 1e-3 ? d / l : vec2( 0.0, 1.0 ); off += vec3( dir.x, - 0.35, dir.y ) * k * r * 0.45 * tipK; }
  }
  return off;
}
#endif
varying vec3 vEnvWorld; varying vec3 vEnvNormal;
#ifdef ENV_MIST_HEIGHT
// Ground-mist height of a vertex: height above the local terrain plus 90% of the terrain's own height. Valleys keep
// their pooling and hill ground stays as clear as before (a smaller share washed raised slopes pale at dawn), while
// anything standing above the ground (trunks, rocks, logs) clears with its own height instead of one absolute level,
// so the mist follows the slopes rather than cutting across them as a flat band. Water counts as ground. Inside the height texture only, tapered over its last 12 m, so the
// streamed window never leaves a mist shelf; beyond it the absolute height (the old behaviour) takes over.
uniform highp sampler2D uEnvMistHeight; uniform float uEnvMistHalf; uniform vec2 uEnvMistOrigin;
float envMistY( vec3 w ) {
  vec2 q = w.xz - uEnvMistOrigin;
  float margin = uEnvMistHalf - max( abs( q.x ), abs( q.y ) );
  if ( margin <= 0.0 ) return w.y;
  float g = max( textureLod( uEnvMistHeight, ( q + uEnvMistHalf + 0.5 ) / ( 2.0 * uEnvMistHalf + 1.0 ), 0.0 ).r, ${WATER_LEVEL.toFixed(2)} );
  float rel = 0.2 + max( w.y - g, 0.0 ) + 0.9 * max( g - 0.2, 0.0 );
  return mix( w.y, rel, smoothstep( 0.0, 12.0, margin ) );
}
#endif
#if defined( ENV_FOLIAGE ) || defined( ENV_CROWN )
attribute vec4 aCrown;
#endif
#ifdef ENV_FOLIAGE
varying float vShell;
#endif
#ifdef ENV_NEAR
attribute vec4 aSeed;
uniform vec4 uNear; uniform sampler2D uHeight; uniform float uHeightHalf; uniform sampler2D uGround; uniform float uGroundHalf; uniform vec2 uOrigin;
#endif
#ifdef ENV_FADE
attribute float aObj;
uniform sampler2D uFade; uniform vec4 uLens; uniform vec4 uLensK;
varying float vWood; varying float vHost;
// RGBA = crown, wood, limbs, host of this instance's object; ch = 1 for limb instances (slot + ${4096}).
vec4 envObjFade( out float ch ) {
  float o = aObj;
  ch = step( ${4096}.0, o );
  o -= ch * ${4096}.0;
  return texelFetch( uFade, ivec2( int( mod( o, 64.0 ) ), int( o / 64.0 ) ), 0 );
}
// 0..1 how much a leaf clump (centre c, radius cr) covers a protected target: it lies in front of the target and inside
// the target's view cone (radius 1.3 ρ plus a pixel margin). uKeepView = camera forward (xyz) and 1 for orthographic;
// uKeepMargin = the margin in metres (orthographic) or metres per metre of depth (perspective). Per clump, so a crown
// thins only where it hides an animal.
float envKeepClump( vec3 c, float cr ) {
  float f = 0.0;
  bool ortho = uKeepView.w > 0.5;
  for ( int i = 0; i < ${MAX_KEEP}; i ++ ) {
    if ( i >= uKeepN ) break;
    vec3 t = uKeep[ i ].xyz; float rt = uKeep[ i ].w;
    vec3 u, o; float D;
    if ( ortho ) { u = uKeepView.xyz; D = dot( t - uCutCam, u ); o = t - u * D; }
    else { vec3 ct = t - uCutCam; D = max( length( ct ), 1e-3 ); u = ct / D; o = uCutCam; }
    float s = dot( c - o, u );
    if ( s - cr >= D - rt ) continue;
    float cone = ortho ? 1.3 * rt + uKeepMargin : ( 1.3 * rt / D + uKeepMargin ) * max( s, 0.0 );
    f = max( f, 1.0 - smoothstep( cr + cone, cr + cone + 0.6, length( c - o - u * s ) ) );
  }
  return f;
}
// RTS canopy lens weight of a crown point (strategy-game roof cutaway; stylization).
float envLens( vec3 p ) {
  if ( uLens.w < 0.001 ) return 0.0;
  vec4 clip = projectionMatrix * viewMatrix * vec4( p, 1.0 );
  float d = length( ( clip.xy / clip.w - uLens.xy ) * vec2( uLensK.x, 1.0 ) ) / max( uLens.z, 1e-4 );
  return ( 1.0 - smoothstep( 0.75, 1.0, d ) ) * smoothstep( uLensK.y - 1.0, uLensK.y + 1.5, p.y ) * uLens.w;
}
#endif
#ifdef ENV_KEEP
// 0..1 how much a plant (root o, height h, radius r) must shrink: inside a protected target's sight capsule with its
// root nearer than the target, rising into the target's body, or within uNearR of a perspective camera.
float envKeepClear( vec3 o, float h, float r ) {
  float f = uNearR > 0.0 ? 1.0 - smoothstep( uNearR, uNearR + 1.2, length( o + vec3( 0.0, h * 0.5, 0.0 ) - uCutCam ) - r ) : 0.0;
  vec3 p = o + vec3( 0.0, h * 0.7, 0.0 );
  float dO = length( o - uCutCam );
  for ( int i = 0; i < ${MAX_KEEP}; i ++ ) {
    if ( i >= uKeepN ) break;
    vec3 t = uKeep[ i ].xyz; float rt = uKeep[ i ].w;
    vec3 ct = t - uCutCam; float L2 = max( dot( ct, ct ), 1e-4 ), L = sqrt( L2 );
    float s = clamp( dot( p - uCutCam, ct ) / L2, 0.0, 1.0 );
    float d = length( p - uCutCam - ct * s );
    float inCap = ( 1.0 - smoothstep( rt + 0.4 + r, rt + 1.1 + r, d ) ) * ( 1.0 - smoothstep( L - rt, L + 0.3, dO ) );
    float focal = ( 1.0 - smoothstep( rt + 0.2 + r * 0.5, rt + 0.7 + r * 0.5, length( o.xz - t.xz ) ) ) * smoothstep( t.y - rt * 0.8, t.y - rt * 0.2, o.y + h );
    f = max( f, max( inCap, focal ) );
  }
  return f;
}
#endif
// Hierarchical wind (visual plan E1/E2, after Sousa, GPU Gems 3 ch. 16): a slow tree bend ∝ height² (bases stay
// put, so dappled shadows no longer swim across the floor), a quicker per-lobe branch sway, and leaf flutter; all
// scaled by gust fronts, a low-frequency field scrolling downwind that storms turn into visible travelling bands.
// seed: stable position of the lobe or plant (phases); bendK: 0..1 share of the whole-tree bend.
vec3 envWind( vec3 p, float flex, vec2 seed, float bendK ) {
  vec2 wd = uWindDir;
  vec3 dir = vec3( wd.x, 0.0, wd.y ), perp = vec3( - wd.y, 0.0, wd.x );
  vec2 gp = seed * 0.0065 - wd * uTime * ( 0.012 + 0.03 * uWind );
  float gust = 0.3 + 1.0 * smoothstep( 0.35, 0.8, texture2D( uNoise, gp ).b );
  float w2 = uWind * uWind;
  float ph = dot( seed, vec2( 0.071, 0.053 ) );
  float bend = ( 0.35 + 0.65 * sin( uTime * ( 0.45 + uWind * 0.35 ) + ph ) ) * gust * w2 * 0.55 * bendK;
  float lph = fract( sin( dot( floor( seed * 1.7 ), vec2( 12.9898, 78.233 ) ) ) * 43758.5453 ) * 6.2831;
  float sway = sin( uTime * ( 1.1 + uWind * 0.9 ) + lph ) * 0.6 + sin( uTime * 2.3 + lph * 1.7 ) * 0.25;
  vec3 offset = dir * bend + ( dir * 0.7 + perp * 0.3 ) * sway * ( 0.05 + 0.2 * w2 ) * gust * flex;
  float flutter = sin( uTime * ( 6.0 + uWind * 5.0 ) + dot( p, vec3( 2.1, 1.7, 2.3 ) ) );
  offset += vec3( 0.6, 0.35, -0.5 ) * flutter * ( 0.012 + uWind * 0.035 ) * flex;
  return offset;
}
`;

const COMMON_FRAG_PARS = /* glsl */`
uniform vec3 uBiome; uniform float uSpecularAA;
uniform vec4 uCanopyBounce; uniform float uShadowVis; uniform float uEnvCoverage;
uniform float uTime; uniform float uWet; uniform float uRain;
uniform float uCloudAmt; uniform vec2 uCloudOffset; uniform sampler2D uNoise;
uniform vec3 uKeyDir; uniform vec3 uKeyColor;
uniform vec4 uCut; uniform vec3 uCutCam; uniform vec3 uFill;
uniform sampler2D uHeight; uniform float uHeightHalf; uniform sampler2D uGround; uniform float uGroundHalf; uniform vec2 uOrigin;
varying vec3 vEnvWorld; varying vec3 vEnvNormal;
#ifdef ENV_FOLIAGE
varying float vShell;
#endif
float envSkyVisibility(vec3 p, out float localCover, out float envTerrainY, out float bankWet) {
  vec2 q = p.xz - uOrigin;
  vec2 guv = q / (2.0 * uGroundHalf) + 0.5;
  float inside = step(abs(q.x), uGroundHalf) * step(abs(q.y), uGroundHalf);
  vec4 ground = texture2D(uGround, guv);
  float cover = mix(0.75, ground.b, inside);
  bankWet = inside * ground.r * ground.a;
  envTerrainY = texture2D(uHeight, (q + uHeightHalf + 0.5) / (uHeightHalf * 2.0 + 1.0)).r;
  float below = 1.0 - smoothstep(2.0, 17.0, p.y - envTerrainY);
  localCover = smoothstep(0.15, 0.70, cover) * below;
  return 1.0 - clamp(cover * 1.1 + 0.25, 0.0, 0.85) * below;
}
float envSkyVisibility(vec3 p, out float localCover) {
  float terrainY, bankWet;
  return envSkyVisibility(p, localCover, terrainY, bankWet);
}
float envSkyVisibility(vec3 p) {
  float unusedCover;
  return envSkyVisibility(p, unusedCover);
}
float envCloudShade( vec3 p ) {
  float n = texture2D( uNoise, p.xz * 0.0042 + uCloudOffset ).r * 0.7 + texture2D( uNoise, p.xz * 0.011 + uCloudOffset * 1.6 ).g * 0.3;
  return 1.0 - uCloudAmt * smoothstep( 0.46, 0.66, n );
}
// envSkyVisibility from texels the caller already fetched at p.xz (raw ground texel, terrain height): same bounds,
// defaults and result, without a second pair of reads.
float envSkyShared(vec3 p, vec4 ground, float terrainY, out float localCover) {
  vec2 q = p.xz - uOrigin;
  float inside = step(abs(q.x), uGroundHalf) * step(abs(q.y), uGroundHalf);
  float cover = mix(0.75, ground.b, inside);
  float below = 1.0 - smoothstep(2.0, 17.0, p.y - terrainY);
  localCover = smoothstep(0.15, 0.70, cover) * below;
  return 1.0 - clamp(cover * 1.1 + 0.25, 0.0, 0.85) * below;
}
#ifdef ENV_FADE
varying float vWood; varying float vHost;
// The host tree of an arboreal subject opens overhead like a skylight instead of vanishing.
float envOverhead( vec3 p ) {
  return ( 1.0 - smoothstep( 4.0, 7.0, length( p.xz - uCut.xz ) ) ) * smoothstep( uCut.y + 1.0, uCut.y + 3.0, p.y ) * step( 0.001, uCut.w );
}
#endif
`;

export const RAIN_GLSL = /* glsl */`
uniform sampler2D uRainAtlas;
uniform float uDebugFlow;
vec2 envRain(vec2 uv, vec2 dx, vec2 dy) {
  float lodFade = 1.0 - smoothstep(2.0, 6.0, 256.0 * max(length(dx), length(dy)));
  if (uRain <= 0.0 || lodFade <= 0.0) return vec2(0.0);
  const vec4 layers[4] = vec4[4](
    vec4(0.25, 0.0, 1.0, 0.0), vec4(-0.55, 0.30, 0.85, 0.20),
    vec4(0.60, 0.85, 0.93, 0.45), vec4(0.50, -0.75, 1.13, 0.70));
  vec2 slope = vec2(0.0);
  for (int i = 0; i < 4; i++) {
    float w = clamp(4.0 * uRain - float(i), 0.0, 1.0);
    if (w <= 0.0) break;
    vec4 layer = layers[i];
    vec4 q = textureGrad(uRainAtlas, uv + layer.xy, dx, dy);
    float age = fract(q.a + fract(1.6 * (uTime * layer.z + layer.w)));
    float front = clamp(9.0 * (age - 1.0 + q.r), 0.0, 3.0);
    float gain = 0.35 * w * q.r * clamp(0.2 + 0.8 * w - age, 0.0, 1.0) * sin(PI * front);
    slope += clamp((255.0 * q.gb - 128.0) / 127.0, -1.0, 1.0) * gain;
  }
  return slope * lodFade;
}
`;

export const BIPLANAR_GLSL = /* glsl */`
struct EnvPair { int i; int j; vec2 w; float gain; };
vec3 envUnit(vec3 n) { return dot(n,n) < 1e-12 ? vec3(0,1,0) : normalize(n); }
void envOrder(vec3 a, inout int i, inout int j) {
  if (a[i] < a[j]) { int k = i; i = j; j = k; }
}
EnvPair envPair(vec3 n) {
  vec3 a = abs(envUnit(n));
  int i = 0, j = 1, k = 2;
  envOrder(a,i,j); envOrder(a,j,k); envOrder(a,i,j);
  vec2 b = clamp((vec2(a[i],a[j]) - 0.57735026919) / (1.0 - 0.57735026919), 0.0, 1.0);
  vec2 v = b*b;
  float s = v.x + v.y;
  return EnvPair(i, j, s > 1e-10 ? v/s : vec2(0.5), smoothstep(1e-8,0.0025,s));
}
struct EnvPlane { vec3 u; vec3 v; vec2 uv; vec2 dx; vec2 dy; };
EnvPlane envPlane(int axis, vec3 n, vec3 p, vec3 dx, vec3 dy, bool wood) {
  const vec3 X = vec3(1,0,0), Y = vec3(0,1,0), Z = vec3(0,0,1);
  float sigma = n[axis] < 0.0 ? -1.0 : 1.0;
  vec3 u = sigma * (axis == 0 ? Y : axis == 1 ? Z : wood ? -Y : X);
  vec3 v = axis == 0 ? Z : axis == 1 || wood ? X : Y;
  vec2 scale = wood ? vec2(0.90, axis == 0 ? 0.90 : 0.32) : vec2(0.37);
  mat3x2 proj = transpose(mat2x3(u * scale.x, v * scale.y));
  return EnvPlane(u,v,proj*p,proj*dx,proj*dy);
}
vec4 envTap(sampler2D tex, EnvPlane plane) {
  return textureGrad(tex, plane.uv, plane.dx, plane.dy);
}
vec4 envMineral(vec3 n, vec3 p, vec3 dx, vec3 dy) {
  EnvPair pair = envPair(n);
  EnvPlane a = envPlane(pair.i,n,p,dx,dy,false), b = envPlane(pair.j,n,p,dx,dy,false);
  return mix(vec4(0.5), pair.w.x * envTap(uNoise,a) + pair.w.y * envTap(uNoise,b), pair.gain);
}
`;

const LOG_VARYINGS = 'varying vec3 vLogP; varying mat3 vLogR;\n';
const LOG_GLSL = /* glsl */`
uniform vec3 uBarkMean;
vec3 envLogSlope(EnvPlane plane) {
  vec3 m = 2.0 * envTap(normalMap, plane).xyz - 1.0;
  m.xy *= normalScale;
  return (plane.u*m.x + plane.v*m.y) / max(m.z,0.25);
}
`;

const PLANT_GLSL = /* glsl */`
attribute vec2 aBlade;
uint envPlantHash(vec2 root, uint salt) {
  ivec2 cell = ivec2(round(root * 100.0));
  uint h = uint(cell.x)*1664525u ^ uint(cell.y)*1013904223u ^ salt;
  h ^= h >> 16u;
  h *= 2246822519u;
  return h ^ (h >> 13u);
}
float envCluster(vec2 root, float threshold) {
  float n = 0.70 * textureLod(uNoise, root*0.045, 0.0).r + 0.30 * textureLod(uNoise, root*0.16, 0.0).g;
  float density = 0.20 + 0.80 * smoothstep(0.32,0.66,n);
  return smoothstep(threshold-0.05,threshold+0.05,density);
}
`;

const PLANT_FRAME = /* glsl */`
  #ifdef ENV_NEAR
    float profile = min(3.0, floor(aSeed.w * 4.0));
  #else
    float profile = float(envPlantHash(instanceMatrix[3].xz, 31u) >> 30u);
  #endif
  bool isBlade = dot(aBlade,aBlade) > 0.5;
  vec3 whl = !isBlade ? vec3(1.0) : profile == 0.0 ? vec3(1.20,0.70,1.40)
    : profile == 1.0 ? vec3(0.55,1.25,0.45) : profile == 2.0 ? vec3(0.80,1.05,1.10) : vec3(1.00,0.55,1.80);
  float plantScale = 1.0;
`;

const FEED_SHAKE = /* glsl */`
  if (envSlot >= 0.0) {
    for (int i = 0; i < ${MAX_FEED}; i++) {
      if (i >= uFeedCount) break;
      if (uFeed[i].z == envSlot) {
        float a = 0.06*uFeed[i].w*(1.0-smoothstep(0.0,2.5,length(aCrown.xz-uFeed[i].xy)));
        float phase = dot(aCrown.xz,vec2(0.71,0.53));
        envWorld.xyz += a*vec3(0.8*sin(13.0*uTime+phase),0.0,0.6*sin(17.0*uTime+phase));
        break;
      }
    }
  }
`;

const LEAF_NORMAL = /* glsl */`
  float leafMix = 0.0, leafThickness = 0.5;
  {
    float k = isOrthographic ? 0.0 : uLeafGain * (1.0-smoothstep(12.0,15.0,length(vEnvWorld-cameraPosition)));
    float det = leafDu.x*leafDv.y - leafDu.y*leafDv.x;
    vec3 T = (leafP*leafDv.y - leafQ*leafDu.y)*sign(det);
    vec3 B0 = (leafQ*leafDu.x - leafP*leafDv.x)*sign(det);
    T -= normal * dot(normal,T);
    if (k > 0.0 && abs(det) >= 1e-10 && dot(T,T) > 1e-8 && dot(B0,B0) > 1e-8) {
      T = normalize(T);
      vec3 B = cross(normal,T);
      float handed = dot(B,B0);
      if (abs(handed) > 1e-8) {
        B *= sign(handed);
        vec4 q = textureGrad(uLeafDetail,vMapUv,leafDu,leafDv);
        vec2 d = clamp((q.rg*255.0-128.0)/127.0,-1.0,1.0);
        float nz = sqrt(max(1.0-dot(d,d),0.0));
        leafMix = k*q.a;
        leafThickness = q.b;
        roughnessFactor += (1.0-q.a)*0.14*k*uSpecularAA;
        normal = normalize(normal*mix(1.0,nz,leafMix) + 0.55*leafMix*(d.x*T+d.y*B));
      }
    }
  }
`;

// Three unrolls the directional loop after onBeforeCompile. Keep the
// comparison inside it so the sampler subscript remains a constant in WebGL2.
const DIR_COMPARE = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';

const GROUND_SHADOW = /* glsl */`
#if defined(USE_SHADOWMAP) && defined(SHADOWMAP_TYPE_PCF) && NUM_DIR_LIGHT_SHADOWS > 0
uniform float uPcssWeight, uCanopyHeight, uShadowPitch;
uniform int uKeepN;
uniform vec4 uKeep[${MAX_KEEP}];
float envGroundShadow(sampler2DShadow tex, vec2 size, float strength, float bias, float tight, vec4 coord) {
  float weight = uPcssWeight * smoothstep(0.0, 0.25, strength);
  if (!isOrthographic && weight > 0.0 && uShadowPitch > 0.0) {
    float radius = clamp(0.00465 * max(0.0,uCanopyHeight-vEnvWorld.y) / uShadowPitch,1.5,8.0);
    float cotAlt = length(uKeyDir.xz) / max(0.04,uKeyDir.y);
    for (int j = 0; j < ${MAX_KEEP}; ++j) {
      if (j >= uKeepN) break;
      vec4 c = uKeep[j];
      float reach = 0.5 + c.w + max(0.0,c.y+c.w-vEnvWorld.y)*cotAlt;
      weight *= smoothstep(reach,reach+0.75,distance(c.xz,vEnvWorld.xz));
    }
    if (weight > 0.0 && radius > tight) {
      vec3 q = coord.xyz / coord.w;
      q.z += bias;
      if (any(lessThan(q.xy,vec2(0.0))) || any(greaterThan(q,vec3(1.0)))) return 1.0;
      float r = mix(tight,radius,weight)/size.x;
      float phi = interleavedGradientNoise(gl_FragCoord.xy) * PI2;
      float sum = 0.0;
      for (int j = 0; j < 8; ++j)
        sum += textureLod(tex,vec3(q.xy + vogelDiskSample(j,8,phi)*r,q.z),0.0);
      return mix(1.0,sum*0.125,strength);
    }
  }
  return getShadow(tex,size,strength,bias,tight,coord);
}
#else
#define envGroundShadow getShadow
#endif
`;

function directionalLights(opts: PatchOptions) {
  const source = THREE.ShaderChunk.lights_fragment_begin;
  const info = 'getDirectionalLightInfo( directionalLight, directLight );';
  if (!source.includes(info) || !source.includes(DIR_COMPARE)) throw new Error('Three directional light chunk changed');
  let compare = DIR_COMPARE;
  if (opts.ground) compare = compare.replace('getShadow(', 'envGroundShadow(');
  if (opts.foliage) compare = `
        ${DIR_COMPARE.replace('directLight.color *=', 'envDirShadow =')}
        directLight.color *= envDirShadow;
        #if UNROLLED_LOOP_INDEX == 0
          envKeyShadow = envDirShadow;
        #endif`;
  return source.replace(info, `
        ${info}
        #if UNROLLED_LOOP_INDEX == 0
          directLight.color *= envKeyVisibility;
        #endif`).replace(DIR_COMPARE, compare);
}

/** Injects shared wind / wetness / cloud-shadow / cutaway behaviour into a built-in material. */
// Material identity survives culling, instancing and window swaps. No GLSL parsing.
export const surfaceOptions = new WeakMap<THREE.Material, Readonly<PatchOptions>>();
export function patchMaterial<T extends THREE.Material>(material: T, uniforms: SharedUniforms, opts: PatchOptions): T {
  surfaceOptions.set(material, opts);
  if (Number(!!opts.stone) + Number(!!opts.log) + Number(!!opts.bark) > 1)
    throw new Error('Choose only one of stone, log or bark');
  const key = `env-ws2-v2:env:${opts.wind ?? 'none'}:${opts.plantHeight ?? 0}:${opts.fade ?? '-'}:${opts.keep ?? 0}:${opts.far ?? 0}:${opts.wet ?? 0}:${opts.cloud ? 1 : 0}:${opts.foliage ? 1 : 0}:${opts.moss ?? 0}:${opts.bark ? 1 : 0}${(material as THREE.Material & { normalMap?: THREE.Texture | null }).normalMap ? 'n' : ''}:${opts.forestAO ? 1 : 0}:${opts.stone ? 1 : 0}:${opts.a2c ? 1 : 0}:${opts.nearField ? 1 : 0}:${opts.territory ? 1 : 0}:${opts.bend ? 1 : 0}:${opts.drape ? 1 : 0}:ld${opts.leafDetail ? 1 : 0}:feed${opts.feed ? 1 : 0}:plant${opts.plantProfile ? 1 : 0}:log${opts.log ? 1 : 0}:ground${opts.ground ? 1 : 0}`;
  const isDepth = (material as THREE.Material & { isMeshDepthMaterial?: boolean }).isMeshDepthMaterial
    || (material as THREE.Material & { isMeshDistanceMaterial?: boolean }).isMeshDistanceMaterial;
  material.customProgramCacheKey = () => key + (isDepth ? ':depth' : '');
  // Terrain-relative mist on ground-level surfaces. Crowns stay on absolute height: they sit 15 m+ above the ground
  // either way, and skipping them keeps the extra vertex fetch off the densest meshes. The define goes on the material
  // now, not in onBeforeCompile: three hashes material.defines into the program key, so a define first added during
  // compilation changes the key after the first compile and builds the same program twice.
  const mistHeight = !isDepth && !opts.foliage && opts.wind !== 'crown';
  if (mistHeight) {
    const owned = material as T & { defines?: Record<string, string> };
    owned.defines = { ...(owned.defines ?? {}), ENV_MIST_HEIGHT: '' };
  }
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.defines = shader.defines ?? {};
    if (opts.foliage) shader.defines.ENV_FOLIAGE = '';
    if (opts.wind === 'crown') shader.defines.ENV_CROWN = '';
    if (opts.nearField) shader.defines.ENV_NEAR = '';
    if (opts.bend && !isDepth) shader.defines.ENV_BEND = '';
    if (opts.fade && !isDepth) shader.defines.ENV_FADE = opts.fade === 'crown' ? '1' : opts.fade === 'wood' ? '2' : '3';
    if (opts.keep && !isDepth) shader.defines.ENV_KEEP = '';
    if (mistHeight) {
      shader.defines.ENV_MIST_HEIGHT = '';
      Object.assign(shader.uniforms, { uEnvMistHeight: uniforms.uHeight, uEnvMistHalf: uniforms.uHeightHalf, uEnvMistOrigin: uniforms.uOrigin });
    }
    const flex = opts.wind === 'crown' ? 'clamp( ( envWorld.y - aCrown.y + envRadius * 1.2 ) / ( envRadius * 2.4 ), 0.2, 1.0 ) * 0.7'
      : opts.wind === 'plant' ? `clamp( position.y / ${(opts.plantHeight ?? 1).toFixed(2)}, 0.0, 1.0 ) * 0.55`
      : opts.wind === 'trunk' ? 'clamp( envWorld.y * 0.02, 0.0, 0.3 ) * 0.25' : '0.0';
    if (opts.plantProfile) {
      shader.vertexShader = shader.vertexShader
        .replace('void main() {', 'void main() {' + PLANT_FRAME)
        .replace('#include <begin_vertex>', /* glsl */`
          #include <begin_vertex>
          if (isBlade) {
            float t = clamp(position.y,0.0,1.0);
            transformed.xz = (position.xz-aBlade*dot(position.xz,aBlade))*whl.x + aBlade*(0.35*t*t*whl.z);
            transformed.y = t*whl.y;
          }`);
    }
    const motionScale = opts.plantProfile ? 'plantScale * ' : '';
    shader.vertexShader = COMMON_VERT_PARS +
      (opts.nearField || opts.plantProfile ? CONTACT_GLSL : '') +
      (opts.drape ? 'uniform vec3 uBiome;\n' : '') + (opts.plantProfile ? PLANT_GLSL : '') +
      (opts.log ? LOG_VARYINGS : '') +
      (opts.feed ? `uniform vec4 uFeed[${MAX_FEED}]; uniform int uFeedCount;\n` : '') +
      shader.vertexShader.replace('#include <project_vertex>', /* glsl */`
      vec4 envWorld = vec4( transformed, 1.0 );
      #ifdef USE_INSTANCING
        envWorld = instanceMatrix * envWorld;
      #endif
      envWorld = modelMatrix * envWorld;
      vec2 envNearXZ = vec2( 0.0 ); float envNearY = 0.0;
      #ifdef ENV_NEAR
      {
        // Each instance owns a world-fixed lattice cell; the nearest copy to the view centre is drawn.
        vec2 rel = aSeed.xy * uNear.z - uNear.xy;
        rel = mod( rel + uNear.z * 0.5, uNear.z ) - uNear.z * 0.5;
        vec2 xz = uNear.xy + rel;
        float gy = texture2D( uHeight, ( xz - uOrigin + uHeightHalf + 0.5 ) / ( uHeightHalf * 2.0 + 1.0 ) ).r;
        vec2 guv = ( xz - uOrigin ) / ( 2.0 * uGroundHalf ) + 0.5;
        vec4 gd = texture2D( uGround, guv );
        float fade = ( 1.0 - smoothstep( uNear.z * 0.3, uNear.z * 0.47, length( rel ) ) ) * uNear.w;
        fade *= step( ${WATER_LEVEL.toFixed(2)} + 0.12, gy ) * ( 1.0 - smoothstep( 0.15, 0.45, gd.g ) ) * smoothstep( 0.05, 0.35, aSeed.z + gd.b * 0.2 );
        fade *= 1.0 - smoothstep(0.05, 0.55, envContact(xz));
        ${opts.plantProfile ? 'fade *= envCluster(xz, 1.0-aSeed.z); plantScale = fade;' : ''}
        envWorld.xyz = envWorld.xyz * fade + vec3( xz.x, gy - 0.03, xz.y );
        envNearXZ = xz; envNearY = gy;
        ${opts.drape ? `
          float curl = uBiome.y * smoothstep(0.83,0.97,aSeed.w) * fade;
          // Lift one corner across the quad diagonal and roll its normal about the midrib.
          float tip = max(0.0, position.x - position.z);
          envWorld.y = texture2D( uHeight, ( envWorld.xz - uOrigin + uHeightHalf + 0.5 ) / ( uHeightHalf * 2.0 + 1.0 ) ).r + 0.025 * fade - 0.03 * ( 1.0 - fade ) + 0.035 * curl * tip;
          vec3 fold = normalize(instanceMatrix[0].xyz - instanceMatrix[2].xyz);
          vEnvNormal = normalize(vEnvNormal - fold * (0.38 * curl * tip));
          vNormal = mat3(viewMatrix) * vEnvNormal;
        ` : ''}
      }
      #endif
      ${opts.plantProfile && !opts.nearField ? `
        vec3 root = (modelMatrix * vec4(instanceMatrix[3].xyz,1.0)).xyz;
        plantScale = envCluster(root.xz, float(envPlantHash(root.xz, 73u) >> 16u) / 65536.0);
        plantScale *= 1.0 - smoothstep(0.05,0.55,envContact(root.xz));
        envWorld.xyz = mix(root, envWorld.xyz, plantScale);` : ''}
      #ifdef ENV_CROWN
        float envPacked = max(-aCrown.w, 0.0);
        float envSlot = aCrown.w < 0.0 ? floor(envPacked / 4096.0) : -1.0;
        float envQ = mod(envPacked, 4096.0);
        float envRadius = aCrown.w < 0.0 ? 4.0*envQ/(4095.0-envQ) : aCrown.w;
      #elif defined(ENV_FOLIAGE)
        float envRadius = aCrown.w;
      #endif
      ${opts.wind && opts.wind !== 'none' ? `{
        vec2 envSeed = envWorld.xz;
        #ifdef USE_INSTANCING
          envSeed = ( modelMatrix * vec4( instanceMatrix[ 3 ].xyz, 1.0 ) ).xz;
        #endif
        ${opts.wind === 'crown' ? 'envSeed = aCrown.xz;' : ''}
        ${opts.plantProfile && opts.nearField ? 'envSeed = envNearXZ;' : ''}
        float envH = clamp( envWorld.y / 25.0, 0.0, 1.0 );
        float envFlex = ${flex};
        ${opts.wind === 'plant' ? 'float envBend = envFlex * envFlex * 2.2;' : opts.wind === 'trunk' ? 'float envBend = envH * envH * 0.3; envFlex = 0.0;' : 'float envBend = envH * envH;'}
        envWorld.xyz += ${motionScale}envWind( envWorld.xyz, envFlex, envSeed, envBend );
        #ifdef ENV_BEND
          envWorld.xyz += ${motionScale}envBendAway( envWorld.xyz, clamp( envFlex * 2.0, 0.0, 1.0 ) );
        #endif
      }` : ''}
      ${opts.feed ? FEED_SHAKE : ''}
      vEnvWorld = envWorld.xyz;
      #ifdef ENV_FADE
      {
        float envCh; vec4 envF = envObjFade( envCh );
        vWood = 0.0; vHost = envF.a;
        #if ENV_FADE == 1 && defined( USE_INSTANCING )
          // Crowns thin clump by clump: each clump has its own threshold, so a fading crown loses whole clumps (no
          // screen door, no slicing). The canopy lens (RTS) and the fine cut on the primary sight line add to it.
          vec3 envC = ( modelMatrix * vec4( instanceMatrix[ 3 ].xyz, 1.0 ) ).xyz;
          // The canopy lens, every protected target's view cone and the camera's near radius, all per clump (the host
          // tree included, so a camera beside an animal in a tree is not buried in its host's leaves).
          float envCr = length( instanceMatrix[ 0 ].xyz ) * 0.75;
          float envNearC = uNearR > 0.0 ? 1.0 - smoothstep( uNearR + envCr, uNearR + envCr + 1.2, length( envC - uCutCam ) ) : 0.0;
          float envCrownF = max( max( envLens( envC ), envNearC ), smoothstep( 0.1, 0.9, envKeepClump( envC, envCr ) ) );
          float envHc = 0.1 + 0.75 * fract( sin( dot( envC, vec3( 12.9898, 78.233, 37.719 ) ) ) * 43758.5453 );
          envWorld.xyz = mix( envC, envWorld.xyz, smoothstep( envHc - 0.12, envHc + 0.12, 1.0 - envCrownF ) );
        #elif ENV_FADE == 3 && defined( USE_INSTANCING )
          vec3 envC = ( modelMatrix * vec4( instanceMatrix[ 3 ].xyz, 1.0 ) ).xyz;
          float envFruitF = max( envF.r, envF.g * envCh );
          envWorld.xyz = mix( envWorld.xyz, envC, smoothstep( 0.1, 0.8, max( envFruitF, envLens( envC ) ) ) );
        #else
          vWood = mix( envF.g, max( envF.g, envF.b ), envCh );
        #endif
      }
      #endif
      #ifdef ENV_KEEP
      {
        vec3 envO = vec3( 0.0 );
        float envPh = ${(opts.keep ?? 1).toFixed(3)}, envPr = envPh * 0.5;
        #ifdef USE_INSTANCING
          envO = instanceMatrix[ 3 ].xyz;
          envPh *= length( instanceMatrix[ 1 ].xyz ); envPr = 0.5 * length( instanceMatrix[ 0 ].xyz );
        #endif
        #ifdef ENV_NEAR
          envO = vec3( envNearXZ.x, envNearY, envNearXZ.y );
        #endif
        envO = ( modelMatrix * vec4( envO, 1.0 ) ).xyz;
        ${opts.plantProfile ? 'envPh *= whl.y; envPr *= max(whl.x, whl.z);' : ''}
        float envShrink = envKeepClear( envO, envPh, envPr );
        ${opts.far ? `if ( uKeepView.w < 0.5 ) envShrink = max( envShrink, smoothstep( ${(opts.far - 8).toFixed(1)}, ${opts.far.toFixed(1)}, length( envO.xz - uCutCam.xz ) ) );` : ''}
        // Plants shrink into their root instead of dithering out (no halftone screen door).
        envWorld.xyz = mix( envWorld.xyz, envO, smoothstep( 0.1, 0.9, envShrink ) );
      }
      #endif
      vec4 mvPosition = viewMatrix * envWorld;
      gl_Position = projectionMatrix * mvPosition;
      #ifdef ENV_FOLIAGE
        vec3 envCrownDir = ( envWorld.xyz - aCrown.xyz ) / max( envRadius, 0.1 );
        vShell = length( envCrownDir * vec3( 1.0, 1.4, 1.0 ) );
        #ifndef FLAT_SHADED
        #if !defined( DEPTH_PACKING ) && !defined( DISTANCE )
          vNormal = normalize( mix( vNormal, ( viewMatrix * vec4( normalize( envCrownDir + vec3( 0.0, 0.35, 0.0 ) ), 0.0 ) ).xyz, 0.82 ) );
        #endif
        #endif
      #endif
    `);
    shader.vertexShader = shader.vertexShader.replace('#include <worldpos_vertex>', /* glsl */`
      #include <worldpos_vertex>
      #if defined( USE_ENVMAP ) || defined( DISTANCE ) || defined ( USE_SHADOWMAP ) || defined ( USE_TRANSMISSION ) || NUM_SPOT_LIGHT_COORDS > 0
        worldPosition = envWorld;
      #endif
    `);
    shader.vertexShader = shader.vertexShader.replace('#include <beginnormal_vertex>', /* glsl */`
      #include <beginnormal_vertex>
      {
        ${opts.plantProfile ? `
          if (isBlade) {
            vec2 forward = aBlade * dot(objectNormal.xz,aBlade);
            objectNormal.xz = (objectNormal.xz-forward)/whl.x + forward/whl.z;
            objectNormal.y /= whl.y;
            objectNormal = normalize(objectNormal);
          }` : ''}
        ${opts.log || opts.stone || opts.bark ? `
          mat3 M = mat3(modelMatrix);
          #ifdef USE_INSTANCING
            M *= mat3(instanceMatrix);
          #endif
          vec3 S = max(vec3(length(M[0]),length(M[1]),length(M[2])),vec3(1e-6));
          mat3 R = mat3(M[0]/S.x,M[1]/S.y,M[2]/S.z);
          vEnvNormal = normalize(R*(objectNormal/S));
          ${opts.log ? 'vLogP = position*S; vLogR = R;' : ''}
        ` : `
        vec3 envN = objectNormal;
        #ifdef USE_INSTANCING
          envN = mat3( instanceMatrix ) * envN;
        #endif
        vEnvNormal = normalize( mat3( modelMatrix ) * envN );`}
      }
    `);
    let frag = COMMON_FRAG_PARS + (opts.ground || opts.drape ? CONTACT_GLSL : '') + shader.fragmentShader;
    if (!isDepth && (opts.log || opts.stone)) {
      frag = frag.replace('void main() {', BIPLANAR_GLSL + (opts.log ? LOG_GLSL : '') + 'void main() {');
    }
    if (opts.log && !isDepth) {
      shader.uniforms.uBarkMean = { value: BARK_MEAN };
      frag = LOG_VARYINGS + frag.replace('#include <map_fragment>', /* glsl */`
        vec3 logDx = dFdx(vLogP), logDy = dFdy(vLogP);
        vec3 logN = envUnit(transpose(vLogR)*envUnit(vEnvNormal));
        EnvPair logPair = envPair(logN);
        EnvPlane logA = envPlane(logPair.i,logN,vLogP,logDx,logDy,true);
        EnvPlane logB = envPlane(logPair.j,logN,vLogP,logDx,logDy,true);
        vec3 logRGB = logPair.w.x * envTap(map,logA).rgb + logPair.w.y * envTap(map,logB).rgb;
        // Broken ends: faces turned along the log axis show split heartwood, warm early wood with darker late-wood
        // rings round a wobbling pith and radial drying checks; rings fade before they alias.
        // Evaluated in uniform control flow (fwidth needs every pixel of the quad). Inward-facing facets of the recessed
        // core count as end grain too, so the whole cap stays warm.
        float hr = length(vLogP.yz), ha = atan(vLogP.z, vLogP.y);
        float logInward = smoothstep(0.15, 0.55, -dot(logN.yz, vLogP.yz / max(hr, 1e-4)));
        float logHeart = max(smoothstep(0.5, 0.85, abs(logN.x)), logInward);
        float hw = hr * 34.0 + 0.9 * sin(ha * 3.0 + hr * 5.0) + 0.45 * sin(ha * 7.0 - 1.3);
        float late = smoothstep(0.62, 0.92, fract(hw)) * (1.0 - smoothstep(0.25, 0.7, fwidth(hw)));
        float check = smoothstep(0.88, 0.98, 0.5 + 0.5 * sin(ha * 5.0 + sin(ha * 2.0) * 1.7)) * smoothstep(0.05, 0.25, hr);
        vec3 logEnd = mix(vec3(0.46, 0.28, 0.14), vec3(0.25, 0.14, 0.07), late) * (1.0 - 0.55 * check);
        diffuseColor.rgb *= mix(mix(uBarkMean, logRGB, logPair.gain), logEnd, logHeart);
      `).replace('#include <normal_fragment_maps>', /* glsl */`
        float logGain = logPair.gain * (1.0-smoothstep(14.0,20.0,distance(cameraPosition,vEnvWorld))) * (1.0-0.75*logHeart);
        if (logGain > 0.0) {
          vec3 D = logPair.w.x*envLogSlope(logA) + logPair.w.y*envLogSlope(logB);
          logN = normalize(logN + logGain*(D-logN*dot(D,logN)));
        }
        normal = normalize(mat3(viewMatrix)*vLogR*logN);
      `);
    }
    const detail = opts.foliage && !isDepth && opts.leafDetail;
    if (detail) {
      shader.uniforms.uLeafDetail = { value: detail };
      frag = 'uniform sampler2D uLeafDetail; uniform float uLeafGain;\n' +
        frag.replace('#include <map_fragment>', /* glsl */`
          vec2 leafDu = dFdx(vMapUv), leafDv = dFdy(vMapUv);
          vec3 leafP = dFdx(-vViewPosition), leafQ = dFdy(-vViewPosition);
          #include <map_fragment>`);
    }
    if ((opts.foliage || opts.log) && !isDepth) {
      // Crown-coherent normals must not flip on back faces of double-sided cards.
      frag = frag.replace('#include <normal_fragment_begin>', /* glsl */`
        float faceDirection = gl_FrontFacing ? 1.0 : - 1.0;
        vec3 normal = normalize( vNormal );
        vec3 nonPerturbedNormal = normal;
        ${detail ? LEAF_NORMAL : ''}
      `);
    }
    if (opts.bark && !isDepth) {
      // Cylinders carry one integer wrap count and the distance along the
      // parent axis. A zero count keeps the buttress fins on their own UVs.
      shader.vertexShader = 'attribute vec2 aBarkUv;\n' + shader.vertexShader.replace('#include <uv_vertex>', /* glsl */`
        #include <uv_vertex>
        #if defined(USE_INSTANCING) && defined(USE_MAP)
          if (aBarkUv.x > 0.0) {
            vMapUv = vec2(uv.x * aBarkUv.x, (aBarkUv.y + uv.y * length(instanceMatrix[1].xyz)) * 0.32);
          }
          #ifdef USE_NORMALMAP
            vNormalMapUv = vMapUv;
          #endif
        #endif`);
      frag = frag.replace('#include <normal_fragment_maps>', THREE.ShaderChunk.normal_fragment_maps
        .replace('vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;', `
          vec4 barkSample = texture2D(normalMap,vNormalMapUv);
          vec3 mapN = barkSample.xyz * 2.0 - 1.0;
          roughnessFactor += (1.0-barkSample.a)*0.13;`)
        .replace('mapN.xy *= normalScale;', 'mapN.xy *= normalScale * (1.0 - smoothstep(14.0,20.0,length(vEnvWorld-cameraPosition)));'));
    }
    if (!isDepth) {
      const wet = (opts.wet ?? 0).toFixed(2);
      const moss = (opts.moss ?? 0).toFixed(2);
      frag = frag.replace('#include <color_fragment>', /* glsl */`
        #include <color_fragment>
        ${opts.stone ? /* glsl */`
        float stoneWet = 0.0, stoneH = 0.0, stoneTone = 0.5;
        {
          vec3 dx = dFdx(vEnvWorld), dy = dFdy(vEnvWorld);
          vec4 envS = envMineral(vEnvNormal,vEnvWorld,dx,dy);
          float crack = 1.0-smoothstep(0.008,0.045+2.0*fwidth(envS.r-envS.g),abs(envS.r-envS.g));
          stoneH = envS.r; stoneTone = envS.b;
          diffuseColor.rgb *= 1.0 - uBiome.z*crack*(0.26+0.18*envS.b);
          diffuseColor.rgb *= 0.55 + envS.r * 0.6 + ( envS.g - 0.5 ) * 0.35;
          diffuseColor.rgb = mix( diffuseColor.rgb * vec3( 0.84, 0.88, 0.94 ), diffuseColor.rgb * vec3( 1.04, 0.98, 0.88 ), envS.b );
        }` : ''}
        ${opts.moss ? /* glsl */`
        float localCover, envTerrainY, bankWet;
        float envSky = envSkyVisibility(vEnvWorld, localCover, envTerrainY, bankWet);
        {
          float envN = texture2D( uNoise, vEnvWorld.xz * 0.21 + vEnvWorld.y * 0.13 ).b;
          float collar = 1.0 - smoothstep(0.0, 3.0, max(0.0, vEnvWorld.y - envTerrainY));
          ${opts.bark ? `
          #ifdef USE_MAP
            float runoff = texture2D(uNoise, vMapUv * vec2(2.0,0.12)).g;
            diffuseColor.rgb *= 1.0 - 0.18 * collar * smoothstep(0.55,0.78,runoff);
          #endif` : ''}
          float envMoss = ${opts.stone ? 'smoothstep( 0.45, 0.92, vEnvNormal.y + ( envN - 0.5 ) * 0.8 + collar * 0.15 )' : 'smoothstep( 0.15, 0.85, vEnvNormal.y + ( envN - 0.5 ) * 1.2 + collar * 0.25 )'};
          ${opts.log ? 'envMoss *= 1.0 - 0.85 * logHeart;' : ''}
          diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.16, 0.24, 0.07 ) * ( 0.7 + envN * 0.6 ), envMoss * ${moss} );
          ${opts.log || opts.stone ? `
          float band = abs(vEnvWorld.y - ${WATER_LEVEL.toFixed(2)} - 0.04 - (envN - 0.5) * 0.12);
          ${opts.stone ? `
          stoneWet = uBiome.z * smoothstep(0.3,0.85,bankWet) * (1.0-smoothstep(0.04,0.23,band));
          float belt = stoneWet * smoothstep(0.48,0.82,envN);
          diffuseColor.rgb *= mix(1.0, 0.58, stoneWet);
          diffuseColor.rgb = mix(diffuseColor.rgb,vec3(0.055,0.09,0.03),0.45*belt);` : ''}
          diffuseColor.rgb *= 1.0 - 0.26 * smoothstep(0.6, 0.95, bankWet) * (1.0 - smoothstep(0.03, 0.14, band));` : ''}
        }` : ''}
        ${opts.drape ? 'diffuseColor.rgb *= 1.0 - 0.58 * envContact(vEnvWorld.xz);' : ''}
        diffuseColor.rgb *= 1.0 - uWet * ${wet} * 0.38;
      `);
      if (opts.stone) frag = frag.replace('#include <normal_fragment_maps>', /* glsl */`
        #include <normal_fragment_maps>
        {
          vec3 dPdx = dFdx( -vViewPosition ), dPdy = dFdy( -vViewPosition );
          float dHdx = dFdx( stoneH ), dHdy = dFdy( stoneH );
          vec3 r1 = cross( dPdy, normal ), r2 = cross( normal, dPdx );
          float det = dot( dPdx, r1 );
          if ( abs( det ) > 1e-8 ) {
            vec3 surfGrad = sign( det ) * ( dHdx * r1 + dHdy * r2 ) / max( abs( det ), 1e-6 );
            float fadeN = 1.0 - smoothstep( 14.0, 22.0, length( vEnvWorld - cameraPosition ) );
            normal = normalize( normal - surfGrad * ( 0.045 * uBiome.z * fadeN ) );
          }
        }
      `);
      frag = frag.replace('#include <roughnessmap_fragment>', /* glsl */`
        #include <roughnessmap_fragment>
        ${opts.stone ? `// Damp porous rock, not vinyl: one blend from dry toward 0.42 (broken up by the mineral relief and tone),
        // driven by the waterline belt or rain, whichever is wetter. Rain must not gloss it a second time.
        float stoneWetK = max(stoneWet, clamp(uWet * ${wet}, 0.0, 1.0));
        roughnessFactor = mix(roughnessFactor,clamp(0.42+(stoneH-0.5)*0.14-(stoneTone-0.5)*0.08,0.36,0.5),stoneWetK);`
          : `roughnessFactor = mix( roughnessFactor, ${opts.foliage ? 'max( 0.52, roughnessFactor * 0.65 )' : 'roughnessFactor * 0.42'}, uWet * ${wet} );`}
      `);
      // Three sorts the shadow-casting key first. Leave the second light
      // (lightning) alone, and reuse the forest AO reads where available.
      const sky = opts.moss ? '' : opts.ground ? `
        float localCover;
        float envSky = envSkyShared(vEnvWorld, gRaw, gTerrainY, localCover);` : opts.forestAO ? `
        float localCover;
        float envSky = envSkyVisibility(vEnvWorld, localCover);` : `
        float envSky = 1.0;
        if (uShadowVis < 1.0) envSky = envSkyVisibility(vEnvWorld);`;
      const begin = directionalLights(opts);
      if (opts.ground) frag = frag.replace('#include <shadowmap_pars_fragment>', '#include <shadowmap_pars_fragment>' + GROUND_SHADOW);
      frag = frag.replace('#include <lights_fragment_begin>', /* glsl */`
        ${sky}
        ${opts.foliage ? 'float envKeyShadow = 1.0, envDirShadow = 1.0;' : ''}
        float coverOcclusion = envSky;
        float envKeyVisibility = mix(coverOcclusion, 1.0, uShadowVis);
        ${begin}`);
      let lightTail = '';
      // Warm under-canopy bounce on standing wood helps the shaded side
      // retain its bark colour. Scale with daylight and local canopy cover.
      const bounceTint = opts.fade !== 'wood' || opts.stone ? '' : opts.log
        ? ' * vec3(0.94,0.76,0.91)' : ' * vec3(2.25,1.18,1.48)';
      if (opts.forestAO) lightTail += /* glsl */`
        {
          reflectedLight.indirectDiffuse *= envSky;
          reflectedLight.indirectSpecular *= envSky * envSky;
          reflectedLight.indirectDiffuse += diffuseColor.rgb * uCanopyBounce.xyz * (uCanopyBounce.w * localCover)${bounceTint};
        }`;
      // Readability floor (moonlight/twilight in close views): added after occlusion so it never goes black.
      lightTail += /* glsl */`
        reflectedLight.indirectDiffuse += diffuseColor.rgb * uFill;
        float envCs = 1.0;`;
      if (opts.cloud) lightTail += /* glsl */`
        { envCs = envCloudShade( vEnvWorld ); reflectedLight.directDiffuse *= envCs; reflectedLight.directSpecular *= envCs; }`;
      if (opts.foliage) lightTail += /* glsl */`
        {
          float envAo = mix( 0.38, 1.0, smoothstep( 0.25, 1.0, vShell ) );
          reflectedLight.indirectDiffuse *= envAo;
          reflectedLight.directDiffuse *= mix( 0.55, 1.0, envAo );
          if ( !isOrthographic ) {
            vec3 envV = normalize( vEnvWorld - cameraPosition );
            float envBack = pow( max( dot( envV, uKeyDir ), 0.0 ), 3.0 );
            float envWrap = max( dot( normal, ( viewMatrix * vec4( uKeyDir, 0.0 ) ).xyz ) * 0.5 + 0.5, 0.0 );
            // Reuse the key comparison for both lobes. Shell depth, cloud and
            // thickness enter once here, independent of the indirect AO path.
            ${detail ? `
            float thin = mix(1.0, mix(1.65,0.55,leafThickness), leafMix);
            vec3 tint = mix(vec3(1.0),vec3(1.10,1.07,0.68),leafMix);
            vec3 oldBack = mix(vec3(1.0),vec3(1.10,1.07,0.68)*mix(1.65,0.55,leafThickness)*envAo*envCs,leafMix);
            ` : 'float thin = 1.0; vec3 tint = vec3(1.0), oldBack = vec3(1.0);'}
            vec3 transmission = (0.9*envBack*tint + 0.12*envWrap) * thin * envKeyShadow * envCs;
            vec3 glow = mix(0.9*envBack*oldBack + 0.12*envWrap, transmission, uBiome.x);
            reflectedLight.directDiffuse += diffuseColor.rgb * uKeyColor * envKeyVisibility * glow * envAo * max(uKeyDir.y,0.0);
          }
        }`;
      frag = frag.replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + lightTail);
      if (opts.territory) frag = frag.replace('void main() {', TERRITORY_GLSL + '\nvoid main() {')
        .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n totalEmissiveRadiance += territoryGlow( vEnvWorld.xz ) * diffuseColor.rgb * 0.9;');
    }
    // Keep-clear in the fragment stage: the host skylight for crowns, the noise dissolve for wood.
    const cutFrag = !opts.fade || isDepth ? '' : opts.fade === 'crown' ? /* glsl */`
      #ifdef ENV_FADE
        if ( vHost > 0.01 ) {
          float envKeep = 1.0 - envOverhead( vEnvWorld ) * vHost;
          #ifdef ALPHA_TO_COVERAGE
            if (uEnvCoverage > 0.5) {
              diffuseColor.a *= envKeep;
              if ( diffuseColor.a < 0.02 ) discard;
            } else {
              if (envKeep < 0.5) discard;
              diffuseColor.a = 1.0;
            }
          #else
            if ( envKeep < 0.5 ) discard;
          #endif
        }
      #endif` : opts.fade === 'wood' ? /* glsl */`
      #ifdef ENV_FADE
        // World-anchored noise dissolve (no crawl as the camera moves), with a darkened rim so it reads as intended.
        // The edge and its derivative are computed outside the branch (derivatives need uniform control flow).
        float envN = texture2D( uNoise, vEnvWorld.xz * 0.37 + vEnvWorld.y * 0.29 ).g * 0.6 + texture2D( uNoise, vEnvWorld.zy * 0.83 + 0.4 ).b * 0.4;
        float envEdge = envN - ( 1.25 * vWood - 0.1 ), envEdgeW = max( fwidth( envEdge ), 1e-4 );
        if ( vWood > 0.001 ) {
          #ifdef ALPHA_TO_COVERAGE
            if (uEnvCoverage > 0.5) {
              diffuseColor.a = clamp( envEdge / envEdgeW + 0.5, 0.0, 1.0 );
              if ( diffuseColor.a < 0.02 ) discard;
            } else {
              if (envEdge < 0.0) discard;
              diffuseColor.a = 1.0;
            }
          #else
            if ( envEdge < 0.0 ) discard;
          #endif
          diffuseColor.rgb *= mix( 0.45, 1.0, smoothstep( 0.0, 0.05, envEdge ) );
        }
      #endif` : '';
    if (opts.wind === 'crown') {
      // A fixed threshold per card preserves mip coverage across a clump
      // without tying its silhouette to the camera or the shadow grid.
      shader.vertexShader = 'flat out float vCardPhase;\n' + shader.vertexShader.replace('void main() {', /* glsl */`
        void main() {
          float cardPhase = dot(normal, vec3(2.3,5.1,7.7));
          #ifdef USE_INSTANCING
            cardPhase += dot(instanceMatrix[3].xyz, vec3(0.37,0.57,0.81));
          #endif
          vCardPhase = fract(cardPhase);`);
      frag = 'flat in float vCardPhase;\n' + frag.replace('#include <alphatest_fragment>', /* glsl */`
        float jitter = vCardPhase;
        float sampleCount = 1.0;
        #if defined(ALPHA_TO_COVERAGE) && !defined(DEPTH_PACKING)
          // uEnvCoverage (post.envCoverage): 0 no MSAA, 1 four samples, 2 two samples.
          if (uEnvCoverage > 0.5) sampleCount = uEnvCoverage > 1.5 ? 2.0 : 4.0;
        #endif
        diffuseColor.a = floor(diffuseColor.a * sampleCount + jitter) / sampleCount;
        if (diffuseColor.a == 0.0) discard;
        ${cutFrag}
      `);
    } else if (opts.foliage || opts.a2c) {
      // Keep the existing sharpening for herbs, ferns and litter decals.
      frag = frag.replace('#include <alphatest_fragment>', /* glsl */`
        #ifdef USE_MAP
        {
          vec2 envTs = vec2( textureSize( map, 0 ) );
          vec2 envDx = dFdx( vMapUv * envTs ); vec2 envDy = dFdy( vMapUv * envTs );
          float envMip = max( 0.0, 0.5 * log2( max( dot( envDx, envDx ), dot( envDy, envDy ) ) ) );
          diffuseColor.a *= 1.0 + envMip * 0.22;
        }
        #endif
        #ifdef ALPHA_TO_COVERAGE
          float envWidth = max(fwidth(diffuseColor.a), 1e-4);
          if (uEnvCoverage > 0.5) {
            diffuseColor.a = clamp((diffuseColor.a-0.5)/envWidth+0.5,0.0,1.0);
            if (diffuseColor.a < 0.01) discard;
          } else {
            if (diffuseColor.a < 0.5) discard;
            diffuseColor.a = 1.0;
          }
        #else
          if ( diffuseColor.a < 0.5 ) discard;
        #endif
        ${cutFrag}
      `);
    } else {
      frag = frag.replace('#include <alphatest_fragment>', '#include <alphatest_fragment>\n' + cutFrag);
    }
    shader.fragmentShader = frag;
  };
  return material;
}

/** Depth material for alpha-tested, wind-animated shadow casters. */
export function foliageDepthMaterial(map: THREE.Texture, uniforms: SharedUniforms, opts: PatchOptions): THREE.MeshDepthMaterial {
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map, alphaTest: 0.5 });
  return patchMaterial(depth, uniforms, { ...opts, fade: undefined, keep: undefined, foliage: false });
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function rng(seed: number, offset = 0) {
  let s = ((seed >>> 0 || 0x9e3779b9) + Math.imul(offset, 0x6d2b79f5)) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
