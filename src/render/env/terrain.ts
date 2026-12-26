import type { ContactSurface, GroundQueries, SurfaceKind } from './env-contract';
import * as THREE from 'three';
import { simplex2d } from 'math/noise';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Tree, World } from '../../types';
import { LITTER_TILE, BIPLANAR_GLSL, RAIN_GLSL, GROUND_HALF, HEIGHT_HALF, TERRITORY_GLSL, WATER_LEVEL, Owner, patchMaterial, rng, type SharedUniforms } from './shared';
import { createWaterSlopes, createRainAtlas, createBarkTextures, createLitterTextures } from './textures';
import { OBJ_LOG, OBJ_ROCK, addObject, type OccluderTable } from './occluders';
import type { Culler } from './cells';
import { runSteps, tileRange, tileSeed } from './field';

// Heightfield, forest floor, river channel, trails, ground props and the
// far canopy that carries the forest to the horizon. Heights are baked into
// a 1 m grid once, so creature placement (called per chimp per frame) is a
// bilinear lookup instead of a noise + river-distance evaluation.
//
// The grids cover ±HEIGHT_HALF / ±GROUND_HALF around an origin: the map centre for the compressed map, the window
// centre for the field view (C5b), which rebuilds this around the camera focus in time slices (terrainSteps yields).

const GRID = HEIGHT_HALF * 2 + 1;       // 1 m cells
const DETAIL = 512;                      // ground data texels across ±GROUND_HALF

export interface RiverInfo { points: THREE.Vector3[]; tangents: THREE.Vector3[]; lengths: number[]; halfWidth: number[]; width: number; }
/** A stream crossing: log bridge or ford (riffle with stepping stones); id = index in the stream's crossing list. */
export interface Crossing { x: number; z: number; tangent: THREE.Vector3; kind: 'log' | 'ford'; arc: number; id: number }
/** Stage W14: a pool at a water site off the stream: centre, radius of open water and surface height (m). */
export interface Pool { x: number; z: number; r: number; level: number }
/** A pool's open water radius (the round, soft-edged surface water.ts draws), its depth at the centre, how much wider than
 * the open water the hollow is, and how far around it the ground is levelled to its rim (m). The hollow is wider than
 * the water so that the outline is the drawn circle, not the 1 m height grid's polygon. The simulation gives a water
 * site a radius of 1.2 m; how the pool looks is a stylization. */
export const POOL_R = 1.6, POOL_DEPTH = 0.35, POOL_HOLLOW_M = 0.7, POOL_FLAT_M = 1.2, POOL_BLEND_M = 2.5;
/** A site within this distance of the stream's edge is a bank site: the stream is its water (the simulation puts the
 * stream's own drinking spots 1.5 m out from its edge). */
export const POOL_BANK_M = 3;
/** A worn trail between two points (field view: precomputed for the whole map, stamped into each window). */
export interface TrailSegment { ax: number; az: number; bx: number; bz: number; width: number; seed: number }

export interface Terrain extends GroundQueries {
  plantedHeight(x: number, z: number): number;
  rainAtlas?: THREE.DataTexture;
  waterSlopes?: THREE.DataTexture;
  surfaceAt?(x: number, z: number, out: THREE.Vector3): boolean;
  /** Index the window's exposed wood before the culler compacts its instance and object buffers. */
  addRootSupports?(roots: THREE.InstancedMesh): Generator<void>;
  /** Raw terrain height (river bed included). */
  height(x: number, z: number): number;
  /** Walkable height: wading depth is capped so animals never sink into the stream. */
  walkable(x: number, z: number): number;
  riverDistance(x: number, z: number): number;
  /** Ford stepping stones as (x, z, radius) triples, for the water's flow split and foam. */
  fordStones: number[];
  /** Arc length along the river (m) of each ford. */
  fordArc: number[];
  /** Nearest waterline point to (x, z) within ~8 m of the stream or of a pool (out.y = water level); false when none.
   * into (optional): the unit direction in the plane from that point into the water (stage W14). */
  waterEdge(x: number, z: number, out: THREE.Vector3, into?: THREE.Vector3): boolean;
  /** Stage W14: the field map's pools in this window (the simulation's water sites off the stream), hollowed into the
   * ground; water.ts draws their surface at `level`. Empty on the 160 m map. */
  pools: readonly Pool[];
  /** Distance (m) from (x, z) to the edge of the nearest pool (negative inside it); Infinity without a pool. */
  poolDistance(x: number, z: number): number;
  trailAt(x: number, z: number): number;
  coverAt(x: number, z: number): number;
  river: RiverInfo;
  heightTexture: THREE.DataTexture;
  groundTexture: THREE.DataTexture;
  groundMaterial: THREE.MeshStandardMaterial;
  group: THREE.Group;
  /** Centre (world xz) of the grids and textures (uOrigin). */
  origin: [number, number];
  update(): void;
}

/** Materials, textures and geometries shared by every window of a field view (built once per scene). */
export interface TerrainKit {
  rainAtlas?: THREE.DataTexture;
  waterSlopes?: THREE.DataTexture;
  rockDepth?: THREE.MeshDepthMaterial;
  logDepth?: THREE.MeshDepthMaterial;
  groundMaterial: THREE.MeshStandardMaterial; farMaterial: THREE.MeshStandardMaterial;
  rockGeometry: THREE.BufferGeometry; rockMaterial: THREE.MeshStandardMaterial;
  logGeometry: THREE.BufferGeometry; logMaterial: THREE.MeshStandardMaterial;
  /** Field view: the ground grid's shared index (built on first use). */
  groundIndex?: THREE.BufferAttribute;
}
/** Field-view inputs computed once per scene for the whole map (C5b). */
export interface FieldTerrain {
  river: RiverInfo; crossings: Crossing[]; trails: TrailSegment[];
  /** Simulated trees near this window (crown cover of the ground texture). */
  trees: Tree[];
  /** World seed for per-tile props. */
  seed: number;
}
export interface TerrainOptions {
  /** Grid centre (world xz); default the map centre. */
  origin?: [number, number];
  /** Field view: whole-map river, crossings and trails; per-tile rocks and logs; no far-canopy ring. */
  field?: FieldTerrain;
  /** Shared materials (field view: one set for every window). */
  kit?: TerrainKit;
}

/** Base forest-floor height (m), before the stream channel: the same noise for every window of a world. */
export function createBaseHeight(seed: number): (x: number, z: number) => number {
  const noise = simplex2d.create(seed + 1049);
  return (x: number, z: number) => {
    const large = simplex2d.sample(noise, x * 0.0085, z * 0.0085) * 3.6;
    const mid = simplex2d.sample(noise, x * 0.027 + 31, z * 0.027 - 17) * 1.25;
    const fine = simplex2d.sample(noise, x * 0.09, z * 0.09) * 0.28;
    return 3.0 + large + mid + fine;
  };
}

/** Height (m) of the far canopy surface above the ground: the same function for the compressed ring and every field
 * window's ring and the field overview (seamless joins). */
export function createCanopyHeight(seed: number): (x: number, z: number) => number {
  const noise = simplex2d.create(seed + 1049);
  return (x: number, z: number) => 20 + simplex2d.sample(noise, x * 0.012 + 9, z * 0.012) * 5 + simplex2d.sample(noise, x * 0.05, z * 0.05) * 2;
}
/** Field view: the window's canopy ring rises at FIELD_RING_INNER (+6…+26 m) and ends at FIELD_RING_OUTER, where the
 * whole-map overview canopy (with a hole of that radius) takes over. */
export const FIELD_RING_INNER = 124, FIELD_RING_OUTER = 1300;
/** Field view: half-extent of a window's ground mesh (m); the ring hides everything beyond ~150 m. */
export const FIELD_GROUND_HALF = 168;
/** The field ground grid's triangles (wound to face up), built once per kit and shared by every window. */
function* fieldGroundIndex(kit: TerrainKit): Generator<void,THREE.BufferAttribute,void> {
  if (kit.groundIndex) return kit.groundIndex;
  const n = FIELD_GROUND_HALF * 2, row = n + 1, idx = new Uint32Array(n * n * 6);
  let k = 0;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
    if (i === 0 && j % 16 === 0) yield;
    idx[k++] = a; idx[k++] = c; idx[k++] = b; idx[k++] = b; idx[k++] = c; idx[k++] = d;
  }
  return kit.groundIndex = new THREE.BufferAttribute(idx, 1);
}

export function createGroundMaterial(uniforms: SharedUniforms, owner: Owner,
  litter: { albedo: THREE.Texture; normal: THREE.Texture; mean: THREE.Vector4 }, rainAtlas: THREE.Texture) {
  const groundMaterial = owner.own(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.92, metalness: 0 }));
  patchMaterial(groundMaterial, uniforms, { ground: true, litter: { ...litter, rainAtlas }, cloud: true, wet: 1, forestAO: true });
  const basePatch = groundMaterial.onBeforeCompile;
  groundMaterial.onBeforeCompile = (shader, renderer) => {
    basePatch.call(groundMaterial, shader, renderer);
    Object.assign(shader.uniforms, { uRainAtlas: { value: rainAtlas }, uLitter: { value: litter.albedo }, uLitterN: { value: litter.normal }, uLitterMean: { value: litter.mean } });
    // Root and prop contact occlusion baked per ground vertex (aGroundAO, see bakeGroundContact): no extra sampler.
    shader.vertexShader = shader.vertexShader.replace('void main() {', 'attribute float aGroundAO; varying float vGroundAO;\nvoid main() {\n  vGroundAO = aGroundAO;');
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', /* glsl */`
        varying float vGroundAO;
        uniform sampler2D uLitter; uniform sampler2D uLitterN; uniform vec4 uLitterMean;
        ${TERRITORY_GLSL}
        ${RAIN_GLSL}
        ${BIPLANAR_GLSL}
        vec4 envSplat(vec4 p, vec4 h) {
          p = max(p, vec4(0.0));
          float total = dot(p, vec4(1.0));
          if (total <= 1e-6) return vec4(1.0,0.0,0.0,0.0);
          p /= total;
          vec4 s = p + 0.35 * clamp(h, 0.0, 1.0);
          vec4 live = mix(vec4(-2.0), s, greaterThan(p, vec4(0.0)));
          float peak = max(max(live.x,live.y),max(live.z,live.w));
          vec4 w = p * max(s - peak + 0.20, vec4(0.0));
          float sumW = dot(w,vec4(1.0));
          return sumW > 1e-6 ? w / sumW : p;
        }
        // Hex-tiling (Mikkelsen, JCGT 2022): three randomly offset copies of the texture on a triangle grid,
        // blended with contrast-preserving weights, so the 2.4 m litter tile stops repeating. textureGrad keeps
        // the mip level of the unoffset UVs across cell edges.
        vec2 gHash2( vec2 p ) { return fract( sin( vec2( dot( p, vec2( 127.1, 311.7 ) ), dot( p, vec2( 269.5, 183.3 ) ) ) ) * 43758.5453 ); }
        vec3 gHexW; vec2 gHexO1; vec2 gHexO2; vec2 gHexO3;
        void gHexSetup( vec2 uv ) {
          vec2 sk = mat2( 1.0, -0.57735027, 0.0, 1.15470054 ) * ( uv * 3.4641016 );
          vec2 base = floor( sk );
          vec3 t = vec3( fract( sk ), 0.0 );
          t.z = 1.0 - t.x - t.y;
          float s = step( 0.0, - t.z ), s2 = 2.0 * s - 1.0;
          vec3 w = vec3( - t.z * s2, s - t.y * s2, s - t.x * s2 );
          gHexO1 = gHash2( base + vec2( s, s ) ); gHexO2 = gHash2( base + vec2( s, 1.0 - s ) ); gHexO3 = gHash2( base + vec2( 1.0 - s, s ) );
          w = pow( w, vec3( 5.0 ) );
          gHexW = w / ( w.x + w.y + w.z );
        }
        vec4 gHexSample( sampler2D tex, vec2 uv, vec2 dx, vec2 dy ) {
          return textureGrad( tex, uv + gHexO1, dx, dy ) * gHexW.x + textureGrad( tex, uv + gHexO2, dx, dy ) * gHexW.y + textureGrad( tex, uv + gHexO3, dx, dy ) * gHexW.z;
        }
        void main() {`)
      .replace('#include <color_fragment>', /* glsl */`
        vec3 gDx = dFdx(vEnvWorld), gDy = dFdy(vEnvWorld);
        vec2 gQ = vEnvWorld.xz - uOrigin;
        vec2 gUv = gQ / ( 2.0 * uGroundHalf ) + 0.5;
        float gInside = step( abs( gQ.x ), uGroundHalf - 1.0 ) * step( abs( gQ.y ), uGroundHalf - 1.0 );
        // One ground texel and one terrain height per fragment, shared with forest AO, puddle specular and caustics
        // (envSkyShared). gd keeps its own inset bound and default.
        vec4 gRaw = texture2D( uGround, gUv );
        vec4 gd = mix( vec4( 0.0, 0.0, 0.45, 0.0 ), gRaw, gInside );
        float gTerrainY = texture2D( uHeight, ( gQ + uHeightHalf + 0.5 ) / ( uHeightHalf * 2.0 + 1.0 ) ).r;
        // Only discard the tile detail once BOTH footprint axes have
        // grown coarse. Preserve the macro layer and the bank projection.
        vec2 tileUv = vEnvWorld.xz / ${LITTER_TILE}, tileDx = gDx.xz / ${LITTER_TILE}, tileDy = gDy.xz / ${LITTER_TILE};
        float area = abs(tileDx.x * tileDy.y - tileDx.y * tileDy.x);
        float major = sqrt(max(dot(tileDx,tileDx), dot(tileDy,tileDy)));
        float footprint = float(textureSize(uLitter,0).x) * area / max(major, 1e-8);
        float fine = 1.0 - smoothstep(12.0, 28.0, footprint);
        vec4 gLN = vec4(0.5, 0.5, 1.0, uLitterMean.a);
        vec3 lit1 = uLitterMean.rgb;
        if (fine > 0.0) {
          gHexSetup(tileUv);
          gLN = mix(gLN, gHexSample( uLitterN, tileUv, tileDx, tileDy ), fine);
          // A single bounded offset on the dominant albedo. Gradients
          // and hex weights stay on the undistorted footprint.
          vec3 ray = vEnvWorld-cameraPosition;
          float dist = length(ray);
          if (uBiome.y > 0.0 && !isOrthographic && dist < 4.0) {
            float relief = (gLN.a-0.5)*0.012*(1.0-smoothstep(2.5,4.0,dist));
            tileUv += ray.xz / max(dist,0.001) * (relief/2.4);
          }
          lit1 = mix(lit1, gHexSample( uLitter, tileUv, tileDx, tileDy ).rgb, fine);
        }
        vec3 lit2 = texture2D( uLitter, vEnvWorld.xz / 6.1 + 0.37 ).rgb;
        vec3 litter = mix( lit1, lit2, 0.4 );
        vec4 n1 = texture2D( uNoise, vEnvWorld.xz * 0.011 );
        vec4 n2 = texture2D( uNoise, vEnvWorld.xz * 0.057 );
        vec4 n3 = texture2D( uNoise, vEnvWorld.xz * 0.23 );
        float slope = 1.0 - vEnvNormal.y;
        float mossMask = smoothstep( 0.5, 0.72, n1.g * 0.65 + n2.r * 0.35 + ( 0.5 - gd.b ) * 0.25 );
        float slopeProj = 1.0-envUnit(vEnvNormal).y;
        float bankK = smoothstep(0.4,0.5,slopeProj);
        vec4 bank = vec4(0.5);
        if (slopeProj > 0.4) bank = envMineral(vEnvNormal,vEnvWorld,gDx,gDy);
        vec4 mineral = mix(n3, bank, bankK);
        vec3 moss = mix( vec3( 0.07, 0.13, 0.03 ), vec3( 0.17, 0.25, 0.06 ), mineral.b ) * ( 0.8 + n2.a * 0.4 );
        vec3 soil = mix( vec3( 0.11, 0.075, 0.05 ), vec3( 0.19, 0.13, 0.08 ), mineral.a );
        vec3 mud = mix( vec3( 0.024, 0.018, 0.011 ), vec3( 0.046, 0.034, 0.02 ), mineral.r );
        vec3 rock = mix( vec3( 0.20, 0.20, 0.17 ), vec3( 0.32, 0.31, 0.26 ), mineral.g );
        // Only displace the material blend. Keep the walkable grid,
        // vertex elevations and the underlying trail mask unchanged.
        float breakup = dot(vec3(n1.g,n2.b,n3.a)-0.5,vec3(0.18,0.31,0.51));
        float leaves = (gLN.a-uLitterMean.a)*fine;
        float encroach = (0.46*leaves + 0.43*breakup) * uBiome.y;
        // Trail margins feather into the litter: leaf drifts and broad breakup eat into the edge band only, so the
        // trail core and its rain darkening are unchanged.
        float trailEdge = 4.0*gd.g*(1.0-gd.g);
        float feather = (0.55*(gLN.a-uLitterMean.a)*fine + 0.35*breakup) * trailEdge;
        float gTrail = smoothstep(0.08,0.8,gd.g + (n3.r-0.5)*0.35 - feather - encroach*4.0*gd.g*(1.0-gd.g));
        // Bank mud comes in patches (moss and litter close over it between them) and one bank's mud runs wider than
        // the other's, so from above the two banks stop reading as a pair of black kerbs.
        float gMud = smoothstep(0.3,0.8,gd.r + (n2.g-0.5)*0.3 + (n1.r-0.5)*0.22*gd.r - encroach*3.0*gd.r*(1.0-gd.r));
        gMud *= mix(1.0, smoothstep(0.32,0.62,n2.r + 0.3*breakup), 0.7*(1.0-smoothstep(0.85,0.98,gd.r)));
        float gRock = smoothstep( 0.42, 0.7, slope + ( n2.r - 0.5 ) * 0.25 ) * ( 1.0 - gd.a );
        float fringe = 0.6*smoothstep(0.2,0.5,gd.r)*(1.0-smoothstep(0.6,0.9,gd.r));
        float valley = 0.45*gd.a*(1.0-gd.r)*smoothstep(0.1,0.35,slope+n2.g*0.2);
        vec4 p = vec4(1.0,0.0,0.0,0.0);
        p = mix(p,vec4(0,1,0,0),0.85*mossMask);
        p = mix(p,vec4(0,0,1,0),0.9*gTrail);
        float m = mix(p.y,0.8,fringe);
        p = mix(p,vec4(0,1,0,0),fringe);
        p = mix(p,vec4(0,0,0,1),gMud);
        m = mix(m*(1.0-gMud),0.85,valley);
        p = mix(p,vec4(0,1,0,0),valley);
        float litterH = mix(gLN.a,bank.r,bankK);
        vec4 w = envSplat(p,vec4(litterH,0.6*n3.b+0.4*(1.0-litterH),n3.a,0.35*n3.r));
        litter = mix(litter, mix(soil,moss,bank.b)*(0.75+0.50*bank.r),bankK);
        vec3 groundCol = w.x*litter*mix(0.85,1.1,n2.b) + w.y*moss*(m/max(p.y,1e-6)) + w.z*soil + w.w*mud;
        groundCol = mix( groundCol, rock, gRock );
        float wetEdge = uBiome.z * (0.22*breakup - 0.18*leaves);
        float damp = max(uWet, uBiome.z * gd.a * smoothstep(0.45,0.9,gd.r));
        float gPuddle = damp * smoothstep(0.62,0.72,n1.b*0.8 + gd.g*0.25 + gd.r*0.2 + wetEdge)
                      * (1.0-smoothstep(0.05,0.15,slope));
        // Submerged bed: brown silt and pebbles; the water's own absorption darkens it with depth, so shallows read
        // light and pools dark (the stream stops reading as a road from above).
        float gUnder = 1.0 - smoothstep( ${WATER_LEVEL.toFixed(2)} - 0.05, ${WATER_LEVEL.toFixed(2)} + 0.02, vEnvWorld.y );
        vec3 gSilt = mix( vec3( 0.09, 0.075, 0.05 ), vec3( 0.13, 0.11, 0.075 ), n3.g ) * ( 0.75 + 0.5 * smoothstep( 0.55, 0.75, n3.r ) );
        groundCol = mix( groundCol, gSilt, gUnder * 0.9 );
        gPuddle *= 1.0 - uBiome.z*gUnder;
        float contactK = envContact(vEnvWorld.xz);
        // Root/prop contact: mostly ambient occlusion (lights below), a little darker humus here. max() with the
        // animal stamp so the two never stack.
        float gRootK = clamp(vGroundAO, 0.0, 1.0) * (1.0 - gUnder);
        float dampFloor = clamp(uWet * 0.75, 0.0, 1.0);
        diffuseColor.rgb = groundCol * mix(1.0,0.60,dampFloor) * mix(1.0,0.55,gPuddle) * (1.0 - 0.58*max(contactK, 0.3*gRootK));
      `)
      .replace('#include <roughnessmap_fragment>', /* glsl */`
        #include <roughnessmap_fragment>
        roughnessFactor = dot(w,vec4(0.95,0.90,0.95,0.86)) + (1.0-gLN.b)*0.10*uSpecularAA;
        roughnessFactor = mix( roughnessFactor, 0.56, clamp(uWet * 0.65, 0.0, 1.0) );
        // Puddles: glossy but never a mirror (a 0.04 roughness blew out into a white sun patch in rain).
        roughnessFactor = mix( roughnessFactor, 0.12, gPuddle );
      `)
      .replace('#include <normal_fragment_maps>', /* glsl */`
        {
          vec3 ln = gLN.xyz * 2.0 - 1.0;
          // Detail normals (D5): the litter at 4× frequency within ~12 m of the camera.
          float gCamD = length( vEnvWorld - cameraPosition );
          float nearK = fine * (1.0 - smoothstep( 6.0, 12.0, gCamD ));
          if ( nearK > 0.01 ) { vec3 ln2 = textureGrad( uLitterN, vEnvWorld.xz / 0.6 + 0.21, gDx.xz/0.6, gDy.xz/0.6 ).xyz * 2.0 - 1.0; ln.xy += ln2.xy * 0.6 * nearK; }
          // Third octave within 4 m (G5 D11): fine grit between the leaves when the camera is down at the floor.
          float nearK2 = fine * (1.0 - smoothstep( 2.5, 4.0, gCamD ));
          if ( nearK2 > 0.01 ) { vec3 ln3 = textureGrad( uLitterN, vEnvWorld.xz / 0.17 + 0.63, gDx.xz/0.17, gDy.xz/0.17 ).xyz * 2.0 - 1.0; ln.xy += ln3.xy * 0.35 * nearK2; }
          float detail = dot(w,vec4(1.0,0.65,0.50,0.40))*(1.0-gPuddle)*(1.0-bankK);
          vec3 nW = normalize( vEnvNormal + vec3( ln.x, 0.0, - ln.y ) * 0.85 * detail );
          if (gPuddle > 0.01 && uRain > 0.0) {
            vec2 s = envRain(vEnvWorld.xz/4.0,gDx.xz/4.0,gDy.xz/4.0);
            nW = normalize(nW + vec3(s.x,0.0,s.y)*gPuddle);
          }
          normal = normalize( ( viewMatrix * vec4( nW, 0.0 ) ).xyz );
        }
      `)
      .replace('#include <opaque_fragment>', `
        if (uDebugFlow > 0.5) outgoingLight = vec3(gd.r,gTrail,gPuddle);
        #include <opaque_fragment>`)
      .replace('#include <lights_fragment_end>', /* glsl */`
        #include <lights_fragment_end>
        // Wet ground and puddles (F11): the shared wetness pass lowers roughness after this material's own values,
        // so a sunlit wet trail turned into a clipped white sheet. Reflect only as much sky as the crowns leave
        // open and cap the sun's highlight below the tone curve's shoulder.
        reflectedLight.directSpecular *= mix( 1.0, envSky, max( gPuddle, uWet ) );
        reflectedLight.indirectDiffuse *= 1.0 - 0.5 * gRootK;
        reflectedLight.directSpecular = min( reflectedLight.directSpecular, vec3( 0.35 ) );
        reflectedLight.indirectSpecular *= mix( 1.0, 0.65, dampFloor * ( 1.0 - gPuddle ) );
        if (uBiome.z > 0.0 && gPuddle > 0.5) {
          vec3 eye = isOrthographic ? vec3(viewMatrix[0].z,viewMatrix[1].z,viewMatrix[2].z)
                                    : normalize(cameraPosition-vEnvWorld);
          vec3 R = reflect(-eye, transpose(mat3(viewMatrix))*normal);
          vec2 q = gQ + R.xz*(25.0/max(0.15,R.y));
          float horizon = smoothstep(0.15,0.45,R.y) * smoothstep(0.0,16.0,uGroundHalf-max(abs(q.x),abs(q.y)));
          float cover = textureLod(uGround,q/(2.0*uGroundHalf)+0.5,1.6).b;
          float gap = horizon * (1.0-smoothstep(0.07,0.72,cover));
          vec3 mirror = mix(vec3(0.14,0.23,0.10),vec3(1.15),gap);
          reflectedLight.indirectSpecular *= mix(vec3(1.0),mirror,smoothstep(0.5,0.95,gPuddle));
        }
      `)
      .replace('#include <emissivemap_fragment>', /* glsl */`
        #include <emissivemap_fragment>
        totalEmissiveRadiance += territoryGlow( vEnvWorld.xz );
        // Caustics on the sunlit stream bed (C8): two drifting noise ridges, only in shallow water under open sky.
        if ( gUnder > 0.01 ) {
          float gCausticCover;
          vec2 cp = vEnvWorld.xz * 0.55;
          float c1 = texture2D( uNoise, cp + vec2( uTime * 0.021, uTime * 0.013 ) ).r, c2 = texture2D( uNoise, cp * 1.3 - vec2( uTime * 0.017, - uTime * 0.02 ) + 0.5 ).g;
          float caust = pow( 1.0 - abs( c1 - c2 ), 12.0 );
          float depth = ${WATER_LEVEL.toFixed(2)} - vEnvWorld.y;
          float shallow = smoothstep( 0.0, 0.06, depth ) * ( 1.0 - smoothstep( 0.25, 0.7, depth ) );
          totalEmissiveRadiance += diffuseColor.rgb * uKeyColor * caust * shallow * gUnder * max( uKeyDir.y, 0.0 ) * envSkyShared( vEnvWorld + vec3( 0.0, 1.0, 0.0 ), gRaw, gTerrainY, gCausticCover ) * envCloudShade( vEnvWorld ) * 1.6;
        }
      `);
  };
  const baseKey = groundMaterial.customProgramCacheKey;
  groundMaterial.customProgramCacheKey = () => baseKey.call(groundMaterial) + ':mgogo-ground-v5';
  return groundMaterial;
}

/** A twelve-sided bole along X. Both broken rims curl back into a dark,
 * recessed core. Keep the fractures inside the original capsule length. The log material shades faces turned along
 * the axis as split heartwood (shared.ts, logHeart). */
export function brokenLogGeometry(seed: number) {
  const random = rng(seed), sides = 12;
  const positions: number[] = [], colors: number[] = [], indices: number[] = [];
  const vertex = (x: number, y: number, z: number, light: number) => {
    colors.push(light, light, light);
    return positions.push(x, y, z) / 3 - 1;
  };
  const join = (a: number, b: number) => {
    for (let i = 0; i < sides; i++) {
      const j = (i + 1) % sides;
      indices.push(a+i, a+j, b+i, b+i, a+j, b+j);
    }
  };
  const middle = (x: number) => {
    const base = positions.length / 3;
    const r = 1 - Math.abs(x) * 0.25 + Math.sin(x * 9) * 0.03;
    for (let i = 0; i < sides; i++) {
      const a = i * Math.PI * 2 / sides;
      vertex(x, r * Math.cos(a), r * Math.sin(a), 1);
    }
    return base;
  };
  const left = middle(-0.25), mid = middle(0), right = middle(0.25);
  join(left, mid); join(mid, right);
  for (const sign of [-1, 1]) {
    // Alternate short and long splinters so the break reads as torn wood, not a sawn cap (all within 0.45-0.5).
    const breaks = Array.from({ length: sides }, (_, i) => i % 2 ? 0.474 + 0.026 * random() : 0.452 + 0.022 * random());
    let last = sign < 0 ? left : right;
    for (const [radius, inset, light] of [[0.88, 0, 1], [0.61, 0.012, 1.42], [0.39, 0.067, 0.53]]) {
      const ring = positions.length / 3;
      for (let i = 0; i < sides; i++) {
        const a = i * Math.PI * 2 / sides, r = radius + 0.08 * (random() - 0.5);
        vertex(sign * (breaks[i] - inset), r * Math.cos(a), r * Math.sin(a), light);
      }
      if (sign < 0) join(ring, last); else join(last, ring);
      last = ring;
    }
    const core = vertex(sign * 0.35, 0.09, -0.06, 0.25);
    for (let i = 0; i < sides; i++) indices.push(core, last+i, last+(i+sign+sides)%sides);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}

export function createRockGeometry(seed: number) {
  // Icosahedra are non-indexed; weld vertices so displaced boulders shade smoothly instead of faceted.
  const rockBase = new THREE.IcosahedronGeometry(1, 3);
  rockBase.deleteAttribute('normal'); rockBase.deleteAttribute('uv');
  const rockGeometry = mergeVertices(rockBase);
  rockBase.dispose();
  const rp = rockGeometry.getAttribute('position');
  const rockNoise = simplex2d.create(seed + 77);
  // Oblique fracture planes retain the worn edges of the welded mesh.
  const planes = [[0.65, 0.72, -0.24], [-0.38, 0.81, 0.45], [-0.68, 0.21, -0.70], [0.24, 0.39, 0.89], [0.82, 0.35, 0.45]]
    .map(([x, y, z]) => new THREE.Vector3(x, y, z).normalize());
  for (let i = 0; i < rp.count; i++) {
    const v = new THREE.Vector3(rp.getX(i), rp.getY(i), rp.getZ(i));
    const n = 1 + simplex2d.sample(rockNoise, v.x * 1.3 + v.y, v.z * 1.3 - v.y) * 0.22 + simplex2d.sample(rockNoise, v.x * 3.1, v.z * 3.1 + v.y * 2) * 0.07;
    v.multiplyScalar(n);
    if (v.y > -0.2) for (const plane of planes) {
      const excess = v.dot(plane) - 0.80;
      if (excess > 0) v.addScaledVector(plane, -excess * 0.96);
    }
    if (v.y < -0.2) v.y = -0.2 + (v.y + 0.2) * 0.3;
    rp.setXYZ(i, v.x, v.y, v.z);
  }
  rockGeometry.computeVertexNormals();
  return rockGeometry;
}

/** Ground, far-canopy, rock and log materials (and the rock and log geometries). */
export function createTerrainKit(seed: number, uniforms: SharedUniforms, owner: Owner, field = false): TerrainKit {
  const litter = createLitterTextures(seed + 5, uniforms.uBiome.effects.specularAA);
  owner.own(litter.albedo); owner.own(litter.normal);
  const rainAtlas = owner.own(createRainAtlas(seed + 47));
  const waterSlopes = owner.own(createWaterSlopes(seed + 49));
  const groundMaterial = createGroundMaterial(uniforms, owner, litter, rainAtlas);
  const farMaterial = createCanopyMaterial(uniforms, owner, field);

  const rockGeometry = owner.own(createRockGeometry(seed));
  const rockMaterial = owner.own(new THREE.MeshStandardMaterial({ color: '#6c7072', roughness: 0.82, flatShading: false }));
  // Rocks and logs are keep-clear objects (occluders.ts): they dissolve when they hide a protected animal.
  rockMaterial.alphaToCoverage = true;
  patchMaterial(rockMaterial, uniforms, { cloud: true, wet: 1, moss: 0.22, forestAO: true, stone: true, fade: 'wood' });

  const bark = createBarkTextures(seed + 3, uniforms.uBiome.effects.specularAA);
  const barkTexture = owner.own(bark.albedo);
  const logGeometry = owner.own(brokenLogGeometry(seed + 79));
  const logMaterial = owner.own(new THREE.MeshStandardMaterial({ color: '#b0a590', vertexColors: true, map: barkTexture, normalMap: owner.own(bark.normal), roughness: 0.95 }));
  logMaterial.alphaToCoverage = true;
  patchMaterial(logMaterial, uniforms, { cloud: true, wet: 1, moss: 0.55, log: true, forestAO: true, fade: 'wood' });
  const rockDepth = owner.own(new THREE.MeshDepthMaterial());
  const logDepth = owner.own(new THREE.MeshDepthMaterial({ map: barkTexture }));
  rockDepth.colorWrite = logDepth.colorWrite = false;
  return { rainAtlas, waterSlopes, rockDepth, logDepth, groundMaterial, farMaterial, rockGeometry, rockMaterial, logGeometry, logMaterial };
}

/** Far-canopy colour: Voronoi crowns (defines crownR, lod, farDomeN, farWall, leafy). Shared with the field overview.
 * FIELD_CANOPY_COLOR keeps one crown scale: the varying scale bends the cell lattice into wood-grain bands when the
 * field map is seen from far above. */
export const FAR_CANOPY_COLOR = /* glsl */`
        // Voronoi crowns: each cell is one tree crown, domed and tinted per species.
        vec2 cp = vEnvWorld.xz / mix( 6.5, 9.0, texture2D( uNoise, vEnvWorld.xz * 0.002 ).r );
        vec2 ip = floor( cp ); vec2 fp = fract( cp );
        float best = 9.0; vec2 bestD = vec2( 0.0 ); float bestId = 0.0;
        for ( int j = -1; j <= 1; j ++ ) for ( int i = -1; i <= 1; i ++ ) {
          vec2 o = vec2( float( i ), float( j ) );
          vec2 h = envHash2( ip + o );
          vec2 d = o + 0.15 + h * 0.7 - fp;
          float dd = dot( d, d );
          if ( dd < best ) { best = dd; bestD = d; bestId = h.x; }
        }
        float crownR = sqrt( best );
        float lod = 1.0 - smoothstep( 0.15, 0.6, fwidth( cp.x ) );
        vec3 crownCol = mix( vec3( 0.075, 0.13, 0.04 ), vec3( 0.16, 0.22, 0.06 ), bestId );
        crownCol = mix( crownCol, vec3( 0.2, 0.2, 0.06 ), step( 0.93, bestId ) * 0.6 );
        crownCol = mix( crownCol, vec3( 0.2, 0.1, 0.05 ), step( 0.985, bestId ) * 0.6 );
        float leafy = texture2D( uNoise, vEnvWorld.xz * 0.35 ).a;
        crownCol *= mix( 1.0, 0.75 + leafy * 0.5, lod );
        float farCrevice = mix( 1.0, ( 1.0 - smoothstep( 0.35, 0.95, crownR ) ), lod * 0.85 );
        diffuseColor.rgb = crownCol * mix( 0.35, 1.0, farCrevice );
        vec3 farDomeN = normalize( vec3( - bestD.x * 1.3, 1.0, - bestD.y * 1.3 ) );
        // The rising inner edge is seen from inside the forest: shade it as a dark wall of trunks and understory.
        // Seen from below (camera inside the forest) the far canopy reads as a dark wall of trunks and understory.
        float farWall = max( ( 1.0 - smoothstep( 0.55, 0.85, vEnvNormal.y ) ), ( 1.0 - smoothstep( -3.0, 2.0, cameraPosition.y - vEnvWorld.y ) ) );
        float trunks = smoothstep( 0.55, 0.9, texture2D( uNoise, vec2( atan( vEnvWorld.z, vEnvWorld.x ) * 38.0, 0.1 ) ).r );
        vec3 wallCol = mix( vec3( 0.035, 0.05, 0.025 ), vec3( 0.07, 0.06, 0.045 ), trunks ) * ( 0.7 + leafy * 0.6 );
        diffuseColor.rgb = mix( diffuseColor.rgb, wallCol, farWall );
`;
/** Field map only (stylized habitat mosaic, C5b): broad patches of canopy tone, so kilometres of forest read as land. */
export const CANOPY_BROAD = /* glsl */`
        // The finer layer runs on axes turned ~37° so the two tiling periods never line up into a km-scale grid.
        float cbA = texture2D( uNoise, vEnvWorld.xz * 0.00055 ).r, cbB = texture2D( uNoise, mat2( 0.8, 0.6, -0.6, 0.8 ) * vEnvWorld.xz * 0.0019 + 0.3 ).g;
        float cb = cbA * 0.65 + cbB * 0.35;
        diffuseColor.rgb *= mix( 0.72, 1.22, smoothstep( 0.25, 0.75, cb ) );
        diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * vec3( 1.12, 1.02, 0.78 ), smoothstep( 0.6, 0.85, cbB ) * 0.6 );
`;
export const FIELD_FRUIT_PARS = 'uniform sampler2D uFieldFruit; uniform vec2 uFieldFruitParams;';
export const FIELD_FRUIT_UV = /* glsl */`
  vec2 ffUV = vEnvWorld.xz * uFieldFruitParams.x + 0.5;
  vec2 ffDx = dFdx(ffUV), ffDy = dFdy(ffUV);
`;
export const FIELD_FRUIT_TINT = /* glsl */`
  if (isOrthographic && uFieldFruitParams.y > 0.0 &&
    all(greaterThanEqual(ffUV,vec2(0.0))) && all(lessThanEqual(ffUV,vec2(1.0)))) {
    vec4 ff = textureGrad(uFieldFruit,ffUV,ffDx,ffDy);
    float strength = uFieldFruitParams.y * (1.0 - farWall);
    diffuseColor.rgb = diffuseColor.rgb * (1.0 - strength*ff.a) + strength*ff.rgb;
  }
`;
export const FIELD_CANOPY_COLOR = FAR_CANOPY_COLOR
  // One crown scale, with a bounded domain warp for irregular crowns (a varying divisor bands at km coordinates).
  .replace('vec2 cp = vEnvWorld.xz / mix( 6.5, 9.0, texture2D( uNoise, vEnvWorld.xz * 0.002 ).r );', 'vec2 cp = ( vEnvWorld.xz + 9.0 * ( texture2D( uNoise, vEnvWorld.xz * 0.004 ).rg - 0.5 ) ) / 7.5;')
  .replace('vec2 d = o + 0.15 + h * 0.7 - fp;', 'vec2 d = o + 0.05 + h * 0.9 - fp;');
export const CANOPY_HASH = /* glsl */`
        vec2 envHash2( vec2 p ) { p = vec2( dot( p, vec2( 127.1, 311.7 ) ), dot( p, vec2( 269.5, 183.3 ) ) ); return fract( sin( p ) * 43758.5453 ); }
`;

/** The far canopy's crown surface (Voronoi crowns, domed and tinted per species); `broad` adds the field map's mosaic. */
export function createCanopyMaterial(uniforms: SharedUniforms, owner: Owner, broad = false): THREE.MeshStandardMaterial {
  const farMaterial = owner.own(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.9 }));
  patchMaterial(farMaterial, uniforms, { ring: broad, cloud: true, wet: 0.6 });
  const farPatch = farMaterial.onBeforeCompile;
  farMaterial.onBeforeCompile = (shader, renderer) => {
    farPatch.call(farMaterial, shader, renderer);
    if (broad) shader.uniforms.uFieldFruitParams = uniforms.uFieldFruit.params;
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', `${CANOPY_HASH}${broad ? FIELD_FRUIT_PARS : ''}
        void main() {${broad ? FIELD_FRUIT_UV : ''}`)
      .replace('#include <color_fragment>', broad ? FIELD_CANOPY_COLOR + CANOPY_BROAD + FIELD_FRUIT_TINT : FAR_CANOPY_COLOR)
      .replace('#include <normal_fragment_maps>', /* glsl */`
        normal = normalize( ( viewMatrix * vec4( normalize( mix( vEnvNormal, farDomeN, lod * 0.85 * ( 1.0 - farWall ) ) ), 0.0 ) ).xyz );
      `);
  };
  const baseKey = farMaterial.customProgramCacheKey;
  farMaterial.customProgramCacheKey = () => baseKey.call(farMaterial) +
    (broad ? ':mgogo-field-canopy-v2' : ':mgogo-compressed-canopy-v2');
  return farMaterial;
}

/**
 * The field view's stream for the whole map (built once per scene): the simulation's polyline as a centripetal
 * Catmull-Rom sampled every 0.8 m, and its crossings (even ids log bridges, odd fords, as on the compressed map).
 */
export function buildFieldRiver(world: World): { river: RiverInfo; crossings: Crossing[] } {
  const stream = world.stream;
  const halfWidthM = stream && stream.points.length > 1 ? Math.max(0.8, stream.halfWidth) : 1.8;
  const river: RiverInfo = { points: [], tangents: [], lengths: [], halfWidth: [], width: halfWidthM };
  if (!stream || stream.points.length < 2) return { river, crossings: [] };
  const control = stream.points.map(p => new THREE.Vector3(p[0], WATER_LEVEL, p[2]));
  const curve = new THREE.CatmullRomCurve3(control, false, 'centripetal');
  curve.arcLengthDivisions = control.length * 4;
  const curveLength = curve.getLength();
  const sampleCount = Math.ceil(curveLength / 0.8);
  for (let i = 0; i <= sampleCount; i++) {
    const t = i / sampleCount;
    river.points.push(curve.getPointAt(t));
    river.tangents.push(curve.getTangentAt(t));
    river.lengths.push(t * curveLength);
    river.halfWidth.push(halfWidthM);
  }
  // Nearest sample per crossing through a coarse bucket grid (the full scan is 30 × 10⁴).
  const B = 32, buckets = new Map<number, number[]>();
  const key = (x: number, z: number) => (Math.floor(x / B) + 4096) * 8192 + Math.floor(z / B) + 4096;
  river.points.forEach((p, k) => { const kk = key(p.x, p.z); let list = buckets.get(kk); if (!list) buckets.set(kk, list = []); list.push(k); });
  const crossings = stream.crossings.map((c, i) => {
    let best = 0, bestD = Infinity;
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      for (const k of buckets.get(key(c[0] + dx * B, c[2] + dz * B)) ?? []) { const d = Math.hypot(river.points[k].x - c[0], river.points[k].z - c[2]); if (d < bestD) { bestD = d; best = k; } }
    }
    return { x: river.points[best].x, z: river.points[best].z, tangent: river.tangents[best].clone(), kind: i % 2 === 0 ? 'log' as const : 'ford' as const, arc: river.lengths[best], id: i };
  });
  return { river, crossings };
}

/**
 * Worn trails for the whole field map (built once per scene): from each drinking site to its 4 nearest large food
 * trees within 90 m, and between neighbouring figs, as on the compressed map (range-centre trails are longer than
 * 90 m at field scale, so none are drawn).
 */
export function buildFieldTrails(world: World): TrailSegment[] {
  const big = world.trees.filter(t => /ficus|pterygota|mimusops|chrysophyllum/i.test(t.species));
  const B = 90, grid = new Map<number, Tree[]>();
  const key = (x: number, z: number) => (Math.floor(x / B) + 1024) * 2048 + Math.floor(z / B) + 1024;
  for (const t of big) { const k = key(t.position[0], t.position[2]); let l = grid.get(k); if (!l) grid.set(k, l = []); l.push(t); }
  const near = (x: number, z: number, n: number) => {
    const found: { t: Tree; d: number }[] = [];
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) for (const t of grid.get(key(x + dx * B, z + dz * B)) ?? []) {
      const d = Math.hypot(t.position[0] - x, t.position[2] - z);
      if (d <= B) found.push({ t, d });
    }
    return found.sort((a, b) => a.d - b.d || a.t.id - b.t.id).slice(0, n).map(e => e.t);
  };
  const out: TrailSegment[] = [];
  const add = (ax: number, az: number, bx: number, bz: number, width: number) => {
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 4 || len > 90) return;
    out.push({ ax, az, bx, bz, width, seed: (tileSeed(world.seed, Math.round(ax * 7 + bx), Math.round(az * 7 + bz), 5) % 10000) / 100 });
  };
  for (const w of world.water) for (const t of near(w.position[0], w.position[2], 4)) add(w.position[0], w.position[2], t.position[0], t.position[2], 1.0);
  for (const t of big) if (/ficus/i.test(t.species)) for (const o of near(t.position[0], t.position[2], 2)) if (o !== t) add(t.position[0], t.position[2], o.position[0], o.position[2], 0.8);
  return out;
}

export function createTerrain(world: World, uniforms: SharedUniforms, owner: Owner, occluders: OccluderTable, culler: Culler, opts: TerrainOptions = {}): Terrain {
  return runSteps(terrainSteps(world, uniforms, owner, occluders, culler, opts));
}

/** createTerrain in steps (yields between slices of work) so the field view can build a window across frames. */
export function* terrainSteps(world: World, uniforms: SharedUniforms, owner: Owner, occluders: OccluderTable, culler: Culler, opts: TerrainOptions = {}): Generator<void, Terrain, void> {
  const [ox, oz] = opts.origin ?? [0, 0];
  const field = opts.field ?? null;
  const kit = opts.kit ?? createTerrainKit(world.seed, uniforms, owner);
  const noise = simplex2d.create(world.seed + 1049);
  const random = rng(world.seed * 31 + 7);
  const group = new THREE.Group();
  group.name = 'terrain';

  let river: RiverInfo, halfWidthM: number;
  const stream = (world as Partial<World>).stream;
  if (field) { river = field.river; halfWidthM = river.width; }
  else {
    // --- River. The simulation owns the stream (world.stream) with water sites on its banks; without it,
    // a spline through the water sites is shifted sideways so the sites sit on the bank, not mid-channel.
    halfWidthM = stream && stream.points.length > 1 ? Math.max(0.8, stream.halfWidth) : 1.8;
    let core: THREE.Vector3[];
    if (stream && stream.points.length > 1) core = stream.points.map(p => new THREE.Vector3(p[0], WATER_LEVEL, p[2]));
    else {
      const sites = world.water.map(w => new THREE.Vector3(w.position[0], WATER_LEVEL, w.position[2]));
      if (sites.length < 2) sites.splice(0, sites.length, new THREE.Vector3(-70, WATER_LEVEL, 20), new THREE.Vector3(0, WATER_LEVEL, 10), new THREE.Vector3(70, WATER_LEVEL, 25));
      sites.sort((a, b) => a.x - b.x);
      const siteCurve = new THREE.CatmullRomCurve3(sites, false, 'centripetal');
      core = sites.map((p, i) => {
        const t = siteCurve.getTangentAt(i / (sites.length - 1));
        return p.clone().add(new THREE.Vector3(-t.z, 0, t.x).multiplyScalar(halfWidthM + 2));
      });
    }
    // Carry the stream off the map in both directions so it reads as part of a larger drainage.
    const extend = (from: THREE.Vector3, dir: THREE.Vector3, steps: number, list: THREE.Vector3[]) => {
      const d = dir.clone().setY(0).normalize();
      const main = d.clone();
      const p = from.clone();
      for (let i = 0; i < steps; i++) {
        d.applyAxisAngle(new THREE.Vector3(0, 1, 0), (random() - 0.5) * 0.6).lerp(main, 0.3).normalize();
        p.addScaledVector(d, i === 0 ? 12 : 45 + random() * 25);
        list.push(p.clone());
      }
    };
    const head: THREE.Vector3[] = []; const tail: THREE.Vector3[] = [];
    const n0 = core.length;
    extend(core[0], core[0].clone().sub(core[Math.min(n0 - 1, 2)]), 8, head);
    extend(core[n0 - 1], core[n0 - 1].clone().sub(core[Math.max(0, n0 - 3)]), 8, tail);
    const control = [...head.reverse(), ...core, ...tail];
    // Centripetal Catmull-Rom passes through every sim point without overshooting tight bends.
    const curve = new THREE.CatmullRomCurve3(control, false, 'centripetal');
    const curveLength = curve.getLength();
    const sampleCount = Math.ceil(curveLength / 0.8);
    river = { points: [], tangents: [], lengths: [], halfWidth: [], width: halfWidthM };
    for (let i = 0; i <= sampleCount; i++) {
      const t = i / sampleCount;
      river.points.push(curve.getPointAt(t));
      river.tangents.push(curve.getTangentAt(t));
      river.lengths.push(t * curveLength);
      river.halfWidth.push(halfWidthM);
    }
  }
  yield;

  // --- Distance to the stream centreline (1 m grid), stamped from samples; beyond 18 m nothing depends on it.
  let stamped = 0;
  const riverGrid = new Float32Array(GRID * GRID).fill(18);
  for (let s = 0; s < river.points.length; s++) {
    const p = river.points[s];
    const cx = Math.round(p.x - ox + HEIGHT_HALF), cz = Math.round(p.z - oz + HEIGHT_HALF);
    if (field && (s & 511) === 511) yield;
    if (cx < -18 || cz < -18 || cx > GRID + 18 || cz > GRID + 18) continue;
    for (let z = Math.max(0, cz - 18); z <= Math.min(GRID - 1, cz + 18); z++) for (let x = Math.max(0, cx - 18); x <= Math.min(GRID - 1, cx + 18); x++) {
      const d = Math.hypot(x - HEIGHT_HALF + ox - p.x, z - HEIGHT_HALF + oz - p.z);
      const i = z * GRID + x;
      if (d < riverGrid[i]) riverGrid[i] = d;
    }
    if (field && ++stamped % 4 === 0) yield;
  }
  if (field) yield;
  const sampleGrid = (grid: Float32Array, x: number, z: number, fallback: number) => {
    const gx = x - ox + HEIGHT_HALF, gz = z - oz + HEIGHT_HALF;
    if (gx < 0 || gz < 0 || gx >= GRID - 1 || gz >= GRID - 1) return fallback;
    const ix = Math.floor(gx), iz = Math.floor(gz), fx = gx - ix, fz = gz - iz;
    const i = iz * GRID + ix;
    return (grid[i] * (1 - fx) + grid[i + 1] * fx) * (1 - fz) + (grid[i + GRID] * (1 - fx) + grid[i + GRID + 1] * fx) * fz;
  };
  const riverDistance = (x: number, z: number) => sampleGrid(riverGrid, x, z, 18);

  const baseHeight = createBaseHeight(world.seed);
  // Fords: the bed rises to a shallow riffle; log bridges leave the channel as is.
  const crossings: Crossing[] = field
    ? field.crossings.filter(c => Math.abs(c.x - ox) < HEIGHT_HALF + 8 && Math.abs(c.z - oz) < HEIGHT_HALF + 8)
    : (stream?.crossings ?? []).map((c, i) => {
      let best = 0, bestD = Infinity;
      for (let k = 0; k < river.points.length; k++) { const d = Math.hypot(river.points[k].x - c[0], river.points[k].z - c[2]); if (d < bestD) { bestD = d; best = k; } }
      return { x: river.points[best].x, z: river.points[best].z, tangent: river.tangents[best].clone(), kind: i % 2 === 0 ? 'log' as const : 'ford' as const, arc: river.lengths[best], id: i };
    });
  // Channel profile by distance from the centreline: a bowl to the waterline at halfWidth,
  // a low muddy lip, then a bank that blends into the forest floor. The sim's water sites
  // (halfWidth + ~2 m out) land on dry ground at the lip.
  const channel = (d: number, base: number) => {
    const hw = halfWidthM;
    if (d <= hw) return WATER_LEVEL - 0.85 * (1 - (d / hw) ** 2) - 0.04;
    if (d <= hw + 1.4) return WATER_LEVEL - 0.04 + (d - hw) / 1.4 * 0.38;
    return THREE.MathUtils.lerp(WATER_LEVEL + 0.34, base, THREE.MathUtils.smoothstep(d, hw + 1.4, hw + 11));
  };
  const heightGrid = new Float32Array(GRID * GRID);
  if (field) yield;
  for (let z = 0; z < GRID; z++) {
    for (let x = 0; x < GRID; x++) {
      const wx = x - HEIGHT_HALF + ox, wz = z - HEIGHT_HALF + oz;
      let h = channel(riverGrid[z * GRID + x], Math.max(1.0, baseHeight(wx, wz)));
      for (const c of crossings) if (c.kind === 'ford') {
        const along = Math.abs((wx - c.x) * c.tangent.x + (wz - c.z) * c.tangent.z);
        const riffle = 1 - THREE.MathUtils.smoothstep(along, 1.2, 3.2);
        if (riffle > 0) h = Math.max(h, THREE.MathUtils.lerp(h, WATER_LEVEL - 0.1, riffle));
      }
      heightGrid[z * GRID + x] = h;
    }
    if (field) yield;
  }
  // --- Stage W14: pools. On the field map the simulation places most of its water sites in the forest, off the stream
  // ("pools and tree holes", sim/generation.ts), and about seven drinks in ten of a first day were drunk there; nothing was drawn,
  // so animals drank with their lips to a dry trail. Each site off the stream inside this window gets a small pool: the
  // ground is levelled to the height at the site and hollowed, and water.ts draws its surface. Field map only: the
  // 160 m map's sites are all on the stream's bank.
  const pools: Pool[] = [];
  if (field) for (const w of world.water) {
    const px = w.position[0], pz = w.position[2];
    if (Math.abs(px - ox) > FIELD_GROUND_HALF - 6 || Math.abs(pz - oz) > FIELD_GROUND_HALF - 6) continue;   // on this window's ground
    if (riverDistance(px, pz) < halfWidthM + POOL_BANK_M) continue;
    const rim = sampleGrid(heightGrid, px, pz, 0), hollow = POOL_R + POOL_HOLLOW_M, reach = hollow + POOL_FLAT_M + POOL_BLEND_M;
    const cx = Math.round(px - ox + HEIGHT_HALF), cz = Math.round(pz - oz + HEIGHT_HALF), n = Math.ceil(reach) + 1;
    for (let z = Math.max(0, cz - n); z <= Math.min(GRID - 1, cz + n); z++) for (let x = Math.max(0, cx - n); x <= Math.min(GRID - 1, cx + n); x++) {
      const d = Math.hypot(x - HEIGHT_HALF + ox - px, z - HEIGHT_HALF + oz - pz), i = z * GRID + x;
      if (d >= reach) continue;
      const flat = 1 - THREE.MathUtils.smoothstep(d, hollow + POOL_FLAT_M, reach);
      let h = heightGrid[i] + (rim - heightGrid[i]) * flat;
      if (d < hollow) h = Math.min(h, rim - 0.04 - POOL_DEPTH * (1 - (d / hollow) ** 2));
      heightGrid[i] = h;
    }
    pools.push({ x: px, z: pz, r: POOL_R, level: rim - 0.05 });
  }
  const poolDistance = (x: number, z: number) => {
    let best = Infinity;
    for (const p of pools) { const d = Math.hypot(x - p.x, z - p.z) - p.r; if (d < best) best = d; }
    return best;
  };
  const height = (x: number, z: number) => {
    const gx = x - ox + HEIGHT_HALF, gz = z - oz + HEIGHT_HALF;
    if (gx < 0 || gz < 0 || gx >= GRID - 1 || gz >= GRID - 1) return Math.max(1.0, baseHeight(x, z));
    return sampleGrid(heightGrid, x, z, 0);
  };
  // Animals wade at most ~20 cm deep; the sim keeps them out of the channel except at crossings. (Stage W14: and a body
  // crossing a pool wades in it, at most 20 cm below its surface.)
  const walkable = (x: number, z: number) => {
    let w = Math.max(height(x, z), WATER_LEVEL - 0.2);
    for (const p of pools) { const dx = x - p.x, dz = z - p.z; if (dx * dx + dz * dz < (p.r + POOL_HOLLOW_M) ** 2 && p.level - 0.2 > w) w = p.level - 0.2; }
    return w;
  };

  // --- Contact occlusion on the 1 m height lattice: soft darkening round tree bases, logs and boulders, baked into
  // the ground mesh as one float per vertex (aGroundAO). Each source keeps the strongest value (no stacking).
  const contactGrid = new Float32Array(GRID * GRID);
  const stampContact = (x: number, z: number, inner: number, outer: number, value: number) => {
    const cx = x - ox + HEIGHT_HALF, cz = z - oz + HEIGHT_HALF, n = Math.ceil(outer);
    for (let gz = Math.max(0, Math.floor(cz - n)); gz <= Math.min(GRID - 1, Math.ceil(cz + n)); gz++)
      for (let gx = Math.max(0, Math.floor(cx - n)); gx <= Math.min(GRID - 1, Math.ceil(cx + n)); gx++) {
        const d = Math.hypot(gx - cx, gz - cz);
        if (d >= outer) continue;
        const v = value * (1 - THREE.MathUtils.smoothstep(d, inner, outer)), i = gz * GRID + gx;
        if (v > contactGrid[i]) contactGrid[i] = v;
      }
  };
  // Trunk radius as vegetation.ts sizes it (girth ≈ 0.14 + 0.02·height·species factor); roots spread ~2.6 girths.
  const stampTree = (t: Tree) => {
    const girth = THREE.MathUtils.clamp(0.14 + t.height * 0.022, 0.18, 1.25);
    stampContact(t.position[0], t.position[2], girth * 0.9, girth * 2.6 + 0.9, 0.65);
  };
  const contactAt = (x: number, z: number) => sampleGrid(contactGrid, x, z, 0);

  // --- Worn trails between water, sleeping areas and big fruit trees (bare soil, fewer plants).
  const trail = new Float32Array(DETAIL * DETAIL);
  const cover = new Float32Array(DETAIL * DETAIL);
  const texel = GROUND_HALF * 2 / DETAIL;
  const stamp = (grid: Float32Array, x: number, z: number, radius: number, value: number, add: boolean) => {
    const cx = (x - ox + GROUND_HALF) / texel, cz = (z - oz + GROUND_HALF) / texel, r = radius / texel;
    for (let j = Math.max(0, Math.floor(cz - r)); j <= Math.min(DETAIL - 1, Math.ceil(cz + r)); j++)
      for (let i = Math.max(0, Math.floor(cx - r)); i <= Math.min(DETAIL - 1, Math.ceil(cx + r)); i++) {
        const d = Math.hypot(i - cx, j - cz) / r;
        if (d >= 1) continue;
        const v = value * (1 - d * d) * (add ? 1 : 1.25);
        const k = j * DETAIL + i;
        grid[k] = add ? Math.min(1, grid[k] + v) : Math.max(grid[k], Math.min(1, v));
      }
  };
  const trailLine = (ax: number, az: number, bx: number, bz: number, width: number, seedIn?: number) => {
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 4 || len > 90) return;
    const nx = -(bz - az) / len, nz = (bx - ax) / len;
    const seed = seedIn ?? random() * 100;
    for (let s = 0; s <= len; s += 0.6) {
      const t = s / len;
      const wobble = (simplex2d.sample(noise, seed + t * len * 0.05, 7.1) * 3.2 + simplex2d.sample(noise, seed + t * len * 0.2, 2.3) * 0.7) * Math.sin(Math.PI * t);
      stamp(trail, ax + (bx - ax) * t + nx * wobble, az + (bz - az) * t + nz * wobble, width, 0.85, false);
    }
  };
  if (field) {
    const reach = GROUND_HALF + 92;
    let segments = 0, trees = 0;
    for (const s of field.trails) {
      if (Math.max(Math.abs(s.ax - ox), Math.abs(s.az - oz)) > reach || Math.max(Math.abs(s.bx - ox), Math.abs(s.bz - oz)) > reach) continue;
      trailLine(s.ax, s.az, s.bx, s.bz, s.width, s.seed);
      if (++segments % 4 === 0) yield;
    }
    yield;
    for (const t of field.trees) {
      stamp(cover, t.position[0], t.position[2], Math.max(3, t.canopy) * 1.25, 0.55, true);
      stampTree(t);
      if (++trees % 4 === 0) yield;
    }
    yield;
  } else {
    const bigTrees = world.trees.filter(t => /ficus|pterygota|mimusops|chrysophyllum/i.test(t.species));
    const nearest = (x: number, z: number, list: { position: number[] }[], n: number) => list
      .map(item => ({ item, d: Math.hypot(item.position[0] - x, item.position[2] - z) }))
      .sort((a, b) => a.d - b.d).slice(0, n).map(e => e.item);
    for (const w of world.water) for (const t of nearest(w.position[0], w.position[2], bigTrees, 4)) trailLine(w.position[0], w.position[2], t.position[0], t.position[2], 1.0);
    for (const troop of world.troops) {
      for (const w of nearest(troop.center[0], troop.center[2], world.water, 1)) trailLine(troop.center[0], troop.center[2], w.position[0], w.position[2], 1.2);
      for (const t of nearest(troop.center[0], troop.center[2], bigTrees, 3)) trailLine(troop.center[0], troop.center[2], t.position[0], t.position[2], 0.9);
    }
    for (const t of bigTrees.filter(t => /ficus/i.test(t.species))) for (const o of nearest(t.position[0], t.position[2], bigTrees, 2)) if (o !== t) trailLine(t.position[0], t.position[2], o.position[0], o.position[2], 0.8);
    for (const t of world.trees) { stamp(cover, t.position[0], t.position[2], Math.max(3, t.canopy) * 1.25, 0.55, true); stampTree(t); }
  }

  const detailAt = (grid: Float32Array, x: number, z: number) => {
    const i = Math.floor((x - ox + GROUND_HALF) / texel), j = Math.floor((z - oz + GROUND_HALF) / texel);
    return i < 0 || j < 0 || i >= DETAIL || j >= DETAIL ? 0 : grid[j * DETAIL + i];
  };

  // --- Ground data texture: R river bank wetness, G trail, B crown cover.
  const groundData = new Uint8Array(DETAIL * DETAIL * 4);
  for (let j = 0; j < DETAIL; j++) {
    for (let i = 0; i < DETAIL; i++) {
      const x = ox - GROUND_HALF + (i + 0.5) * texel, z = oz - GROUND_HALF + (j + 0.5) * texel;
      const k = j * DETAIL + i;
      // (Stage W14: a pool's muddy margin in R, a ring from just inside its edge to a metre out, and bare ground where
      // nothing grows in G, under and just round its water: its bed reads as soil through the water, as the stream's
      // silt does, not as black mud.)
      const dp = pools.length ? poolDistance(x, z) : Infinity;
      const poolMud = THREE.MathUtils.smoothstep(dp, -0.6, -0.15) * (1 - THREE.MathUtils.smoothstep(dp, 0.3, POOL_HOLLOW_M + 0.5));
      groundData[k * 4] = Math.max(1 - THREE.MathUtils.smoothstep(riverDistance(x, z), halfWidthM + 0.2, halfWidthM + 3.4), poolMud) * 255;
      groundData[k * 4 + 1] = Math.max(trail[k], 1 - THREE.MathUtils.smoothstep(dp, POOL_HOLLOW_M, POOL_HOLLOW_M + 0.6)) * 255;
      groundData[k * 4 + 2] = Math.min(1, cover[k]) * 255;
      // A: broad river valley (banks up to ~14 m out) — vegetated and never bare rock.
      groundData[k * 4 + 3] = (1 - THREE.MathUtils.smoothstep(riverDistance(x, z), halfWidthM + 6, halfWidthM + 15)) * 255;
    }
    if (field) yield;
  }
  const groundTexture = owner.own(new THREE.DataTexture(groundData, DETAIL, DETAIL, THREE.RGBAFormat));
  groundTexture.magFilter = THREE.LinearFilter;
  groundTexture.minFilter = THREE.LinearMipmapLinearFilter;
  groundTexture.generateMipmaps = true;
  groundTexture.needsUpdate = true;

  // --- GPU height texture for particles that must sit on the ground (rain splashes, fireflies).
  const halfData = new Uint16Array(GRID * GRID);
  for (let i = 0; i < halfData.length; i++) {
    halfData[i] = THREE.DataUtils.toHalfFloat(heightGrid[i]);
    if (field && (i & 8191) === 8191) yield;
  }
  const heightTexture = owner.own(new THREE.DataTexture(halfData, GRID, GRID, THREE.RedFormat, THREE.HalfFloatType));
  heightTexture.magFilter = heightTexture.minFilter = THREE.LinearFilter;
  heightTexture.needsUpdate = true;
  if (field) yield;

  // --- Ground mesh: ±220 m at ~1.25 m spacing; trails sink slightly so paths read in raking light. A field window's
  // ground stops at ±FIELD_GROUND_HALF, under its canopy ring, and shares one index buffer with every other window (the
  // grid topology never changes), so a rebuild uploads only positions and normals.
  let groundGeometry: THREE.BufferGeometry;
  if (!field) {
    const size = HEIGHT_HALF * 2;
    // ~1 m spacing: the narrow channel (3–4 m wide) needs several vertices across to read as a stream bed.
    groundGeometry = owner.own(new THREE.PlaneGeometry(size, size, size, size));
    groundGeometry.rotateX(-Math.PI / 2);
    const gp = groundGeometry.getAttribute('position');
    for (let i = 0; i < gp.count; i++) {
      const x = gp.getX(i), z = gp.getZ(i);
      gp.setY(i, height(x, z) - detailAt(trail, x, z) * 0.08);
    }
    groundGeometry.computeVertexNormals();
  } else {
    const n = FIELD_GROUND_HALF * 2, row = n + 1, count = row * row;
    const pos = new Float32Array(count * 3);
    for (let j = 0, i = 0; j < row; j++) {
      for (let c = 0; c < row; c++, i++) {
        const x = ox - FIELD_GROUND_HALF + c, z = oz - FIELD_GROUND_HALF + j;
        pos[i * 3] = x; pos[i * 3 + 1] = height(x, z) - detailAt(trail, x, z) * 0.08; pos[i * 3 + 2] = z;
      }
      if (j % 8 === 7) yield;
    }
    // Central differences on the 1 m grid, in slices (computeVertexNormals is one ~20 ms call).
    const nrm = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const c = i % row, r = (i / row) | 0;
      const l = pos[(r * row + Math.max(0, c - 1)) * 3 + 1], rr = pos[(r * row + Math.min(row - 1, c + 1)) * 3 + 1];
      const u = pos[(Math.max(0, r - 1) * row + c) * 3 + 1], d = pos[(Math.min(row - 1, r + 1) * row + c) * 3 + 1];
      const nx = l - rr, nz = u - d, ny = 2, len = Math.hypot(nx, ny, nz);
      nrm[i * 3] = nx / len; nrm[i * 3 + 1] = ny / len; nrm[i * 3 + 2] = nz / len;
      if ((i & 2047) === 2047) yield;
    }
    groundGeometry = owner.own(new THREE.BufferGeometry());
    groundGeometry.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    groundGeometry.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    groundGeometry.setIndex(yield* fieldGroundIndex(kit));
    groundGeometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(ox, 5, oz), FIELD_GROUND_HALF * 1.5);
  }
  const groundMaterial = kit.groundMaterial;
  if (field) {
    // Far floor under the canopy ring (16 m grid out to the ring's edge, the window's ground cut out): a focus that runs
    // ahead of the rebuild (fast playback) walks on forest floor under the canopy instead of over nothing.
    const S = 16, R = Math.ceil(FIELD_RING_OUTER / S) * S, n = R * 2 / S, row = n + 1;
    const fp = new Float32Array(row * row * 3), fi = new Uint16Array(n*n*6);
    let cursor = 0;
    for (let j = 0; j < row; j++) for (let i = 0; i < row; i++) {
      if (!i && j%6 === 0) yield;
      const x = ox - R + i * S, z = oz - R + j * S, k = (j * row + i) * 3;
      fp[k] = x; fp[k + 1] = Math.max(1.0, baseHeight(x, z)) - 0.06; fp[k + 2] = z;
      if (i < n && j < n) {
        const cx = -R + (i + 0.5) * S, cz = -R + (j + 0.5) * S;
        if (Math.abs(cx) < FIELD_GROUND_HALF - S / 2 && Math.abs(cz) < FIELD_GROUND_HALF - S / 2) continue;
        const a = j * row + i, b = a + 1, c = a + row, d = c + 1;
        fi[cursor++]=a; fi[cursor++]=c; fi[cursor++]=b; fi[cursor++]=b; fi[cursor++]=c; fi[cursor++]=d;
      }
    }
    yield;
    const farGround = owner.own(new THREE.BufferGeometry());
    farGround.setAttribute('position', new THREE.BufferAttribute(fp, 3));
    farGround.setIndex(new THREE.BufferAttribute(fi.subarray(0,cursor),1));
    yield* fieldNormals(farGround);
    // Explicit zeros: a missing attribute would read whatever generic value another program left at its location.
    farGround.setAttribute('aGroundAO', new THREE.BufferAttribute(new Float32Array(row * row), 1));
    const floor = new THREE.Mesh(farGround, groundMaterial);
    floor.receiveShadow = true; floor.renderOrder = 2; floor.name = 'far-ground';
    group.add(floor);
  }
  const ground = new THREE.Mesh(groundGeometry, groundMaterial);
  ground.receiveShadow = true;
  // Drawn after the alpha-tested canopy and understory (renderOrder 1): wherever leaves cover the floor its heavy shader
  // is then rejected by the depth test (−0.85 ms in the strategy view, measured; ±0 up close). Opaque surfaces a tiled
  // GPU can hide on its own (HSR) go first; alpha-tested ones cannot be hidden, so they occlude the floor instead.
  ground.renderOrder = 2;
  ground.name = 'ground';
  group.add(ground);

  // --- Far canopy: a continuous, procedurally shaded crown surface from the map edge to the horizon. A field window's
  // ring ends at FIELD_RING_OUTER, where the whole-map overview canopy takes over (same height function, no hills).
  if (field) {
    const radial = 44, around = 200, inner = FIELD_RING_INNER, outer = FIELD_RING_OUTER + 2;
    const canopyHeight = createCanopyHeight(world.seed);
    const farPositions = new Float32Array((radial+1)*(around+1)*3);
    const farIndex = new Uint16Array(radial*around*6);
    let vi = 0, fi = 0;
    for (let i = 0; i <= radial; i++) {
      const r = inner * Math.pow(outer / inner, i / radial);
      for (let j = 0; j <= around; j++) {
        const a = j / around * Math.PI * 2;
        const x = ox + Math.cos(a) * r, z = oz + Math.sin(a) * r;
        const rise = rimRise(noise, x, z, r, inner);
        farPositions[vi++] = x;
        farPositions[vi++] = baseHeight(x, z) - 1.5 + rise * canopyHeight(x, z) + rimCrowns(noise, x, z, r, inner);
        farPositions[vi++] = z;
        if (j === around / 2) yield;
        // Wound to face up (the strategy view sees it from above; the material is double-sided for views inside).
        if (i > 0 && j > 0) {
          const a0 = (i - 1) * (around + 1) + j - 1, a1 = a0 + 1, b0 = i * (around + 1) + j - 1, b1 = b0 + 1;
          farIndex[fi++] = a0; farIndex[fi++] = a1; farIndex[fi++] = b0;
          farIndex[fi++] = a1; farIndex[fi++] = b1; farIndex[fi++] = b0;
        }
      }
      yield;
    }
    const farGeometry = owner.own(new THREE.BufferGeometry());
    farGeometry.setAttribute('position', new THREE.BufferAttribute(farPositions, 3));
    farGeometry.setIndex(new THREE.BufferAttribute(farIndex, 1));
    yield* fieldNormals(farGeometry);
    const far = new THREE.Mesh(farGeometry, kit.farMaterial);
    far.name = 'far-canopy';
    far.receiveShadow = true;
    group.add(far);
  } else {
    const radial = 64, around = 200, inner = 112, outer = 2600;
    const farPositions: number[] = []; const farIndex: number[] = [];
    for (let i = 0; i <= radial; i++) {
      const r = inner * Math.pow(outer / inner, i / radial);
      for (let j = 0; j <= around; j++) {
        const a = j / around * Math.PI * 2;
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        const rise = rimRise(noise, x, z, r, inner);
        const canopy = 20 + simplex2d.sample(noise, x * 0.012 + 9, z * 0.012) * 5 + simplex2d.sample(noise, x * 0.05, z * 0.05) * 2;
        const hills = r > 400 ? simplex2d.sample(noise, x * 0.0016, z * 0.0016) * 40 * THREE.MathUtils.smoothstep(r, 400, 1400) : 0;
        farPositions.push(x, baseHeight(x, z) - 1.5 + rise * canopy + hills + rimCrowns(noise, x, z, r, inner), z);
        if (i > 0 && j > 0) {
          const a0 = (i - 1) * (around + 1) + j - 1, a1 = a0 + 1, b0 = i * (around + 1) + j - 1, b1 = b0 + 1;
          farIndex.push(a0, b0, a1, a1, b0, b1);
        }
      }
    }
    const farGeometry = owner.own(new THREE.BufferGeometry());
    farGeometry.setAttribute('position', new THREE.Float32BufferAttribute(farPositions, 3));
    farGeometry.setIndex(farIndex);
    farGeometry.computeVertexNormals();
    const far = new THREE.Mesh(farGeometry, kit.farMaterial);
    far.name = 'far-canopy';
    far.receiveShadow = true;
    group.add(far);
  }

  // The Rwenzori massif (~60 km west-southwest of Ngogo) is drawn by the sky dome (sky.ts, stage W2): as a mesh 5.2 km
  // out it was striped by the ambient occlusion pass and brighter than the sky behind it in rain and at dawn.
  if (field) yield;

  // --- Rocks: boulders on slopes and in the stream, mossy on top.
  const rockGeometry = kit.rockGeometry, rockMaterial = kit.rockMaterial;
  const dummy = new THREE.Object3D();
  const tint = new THREE.Color();
  // Field windows draw props per 64 m tile from the tile's own seed; each attempt has its own draws, so a rock exists
  // or not independently of which window covers its tile.
  const PROP_TILE = 64, ROCK_REACH = 115, LOG_REACH = 100;
  const [rx0, rx1] = tileRange(ox, ROCK_REACH, PROP_TILE), [rz0, rz1] = tileRange(oz, ROCK_REACH, PROP_TILE);
  const rockCap = field ? (rx1 - rx0 + 1) * (rz1 - rz0 + 1) * 90 + crossings.length * 8 : 280 + crossings.length * 8;
  const rocks = new THREE.InstancedMesh(rockGeometry, rockMaterial, rockCap);
  const rockObj = new Float32Array(rockCap);
  let placed = 0;
  const placeRock = (r01: () => number, x: number, z: number): boolean => {
    const d = riverDistance(x, z);
    const slopeX = height(x + 1, z) - height(x - 1, z), slopeZ = height(x, z + 1) - height(x, z - 1);
    const steep = Math.hypot(slopeX, slopeZ);
    const inBed = d < halfWidthM + 1.5;
    const chance = inBed ? 0.4 : steep > 0.5 ? 0.45 : 0.08;
    if (r01() > chance) return false;
    const r = inBed ? 0.25 + r01() * 0.6 : 0.3 + r01() * r01() * 2.2;
    dummy.position.set(x, height(x, z) + r * 0.12, z);
    dummy.rotation.set(r01() * 0.4, r01() * Math.PI * 2, r01() * 0.4);
    dummy.scale.set(r * (0.9 + r01() * 0.6), r * (0.45 + r01() * 0.35), r * (0.8 + r01() * 0.5));
    dummy.updateMatrix();
    rocks.setMatrixAt(placed, dummy.matrix);
    const ry = dummy.position.y + dummy.scale.y * 0.3, rr = Math.max(dummy.scale.x, dummy.scale.z) * 1.05;
    rockObj[placed] = addObject(occluders, OBJ_ROCK, x, ry, z, x, ry, z, rr);
    if (!inBed) stampContact(x, z, rr * 0.7, rr * 1.15 + 0.35, 0.5);
    tint.setHSL(0.08 + r01() * 0.06, 0.04 + r01() * 0.06, 0.42 + r01() * 0.2, THREE.SRGBColorSpace);
    rocks.setColorAt(placed++, tint);
    return true;
  };
  if (!field) {
    const rockCount = 280;
    for (let attempt = 0; attempt < rockCount * 6 && placed < rockCount; attempt++) {
      const x = (random() - 0.5) * 230, z = (random() - 0.5) * 230;
      placeRock(random, x, z);
    }
  } else {
    for (let tz = rz0; tz <= rz1; tz++) for (let tx = rx0; tx <= rx1; tx++) {
      const r01 = rng(tileSeed(field.seed, tx, tz, 11));
      for (let attempt = 0; attempt < 80; attempt++) {
        const x = (tx + r01()) * PROP_TILE, z = (tz + r01()) * PROP_TILE;
        if (Math.abs(x - ox) > ROCK_REACH || Math.abs(z - oz) > ROCK_REACH) continue;
        placeRock(rng(tileSeed(field.seed, tx * 1024 + attempt, tz, 12)), x, z);
      }
      yield;
    }
  }
  // Fords: a line of flat-topped stepping stones across the riffle.
  const firstFord = placed;
  const fordStones: number[] = [];
  for (const c of crossings) if (c.kind === 'ford') {
    const r01 = field ? rng(tileSeed(field.seed, c.id, 0, 13)) : random;
    const nx = -c.tangent.z, nz = c.tangent.x;
    const span = halfWidthM + 1.2;
    for (let k = -3; k <= 3; k++) {
      const off = k / 3 * span + (r01() - 0.5) * 0.3;
      const x = c.x + nx * off + c.tangent.x * (r01() - 0.5) * 0.5, z = c.z + nz * off + c.tangent.z * (r01() - 0.5) * 0.5;
      const r = 0.38 + r01() * 0.18;
      dummy.position.set(x, Math.max(height(x, z), WATER_LEVEL - 0.12) + r * 0.08, z);
      dummy.rotation.set(0, r01() * Math.PI * 2, 0);
      dummy.scale.set(r * 1.2, r * 0.45, r);
      dummy.updateMatrix();
      rocks.setMatrixAt(placed, dummy.matrix);
      rockObj[placed] = addObject(occluders, OBJ_ROCK, x, dummy.position.y, z, x, dummy.position.y, z, r * 1.2);
      fordStones.push(x, z, r * 1.1);
      tint.setHSL(0.09, 0.05, 0.4 + r01() * 0.1, THREE.SRGBColorSpace);
      rocks.setColorAt(placed++, tint);
    }
  }
  if (!rocks.instanceColor) rocks.setColorAt(0, new THREE.Color());
  rocks.customDepthMaterial = kit.rockDepth;
  rocks.count = placed;
  // Per-instance attributes live on the geometry: each field window's rocks get their own copy of the shared geometry.
  const rockGeo = field ? owner.own(rockGeometry.clone()) : rockGeometry;
  rocks.geometry = rockGeo;
  rockGeo.setAttribute('aObj', new THREE.InstancedBufferAttribute(rockObj, 1));
  rocks.castShadow = rocks.receiveShadow = true;
  rocks.computeBoundingSphere();
  rocks.name = 'rocks';
  group.add(rocks);
  const supports = new SupportGrid(field ? FIELD_GROUND_HALF : HEIGHT_HALF, ox, oz);
  yield* supports.add(rocks, 2, firstFord);
  yield* culler.addSteps(rocks);
  if (field) yield;

  // --- Fallen logs with moss cushions; they give the close camera scale cues.
  const logGeometry = kit.logGeometry, logMaterial = kit.logMaterial;
  const [lx0, lx1] = tileRange(ox, LOG_REACH, PROP_TILE), [lz0, lz1] = tileRange(oz, LOG_REACH, PROP_TILE);
  const logCap = field ? (lx1 - lx0 + 1) * (lz1 - lz0 + 1) * 6 + crossings.length : 46 + crossings.length;
  const logs = new THREE.InstancedMesh(logGeometry, logMaterial, logCap);
  // A log is a capsule from end to end: it fades only where it actually crosses a protected animal's view.
  const logObj = new Float32Array(logCap);
  let logCount = 0;
  const placeLog = (r01: () => number, x: number, z: number): boolean => {
    if (riverDistance(x, z) < halfWidthM + 3 || detailAt(trail, x, z) > 0.3) return false;
    const length = 4 + r01() * 9, radius = 0.25 + r01() * 0.45;
    const angle = r01() * Math.PI;
    const ax = x - Math.cos(angle) * length / 2, az = z + Math.sin(angle) * length / 2;
    const bx = x + Math.cos(angle) * length / 2, bz = z - Math.sin(angle) * length / 2;
    const ha = height(ax, az), hb = height(bx, bz);
    dummy.position.set(x, (ha + hb) / 2 + radius * 0.7, z);
    dummy.rotation.set(0, angle, Math.atan2(hb - ha, length));
    dummy.scale.set(length, radius, radius * 1.05);
    dummy.updateMatrix();
    logs.setMatrixAt(logCount, dummy.matrix);
    logObj[logCount] = addObject(occluders, OBJ_LOG, ax, ha + radius * 0.7, az, bx, hb + radius * 0.7, bz, radius * 1.05);
    for (let s = 0, steps = Math.ceil(length / 0.8); s <= steps; s++)
      stampContact(ax + (bx - ax) * s / steps, az + (bz - az) * s / steps, radius * 0.8, radius * 1.6 + 0.35, 0.55);
    tint.setHSL(0.08, 0.18, 0.45 + r01() * 0.2, THREE.SRGBColorSpace);
    logs.setColorAt(logCount++, tint);
    return true;
  };
  if (!field) {
    for (let attempt = 0; attempt < 400 && logCount < 46; attempt++) {
      const x = (random() - 0.5) * 200, z = (random() - 0.5) * 200;
      placeLog(random, x, z);
    }
  } else {
    for (let tz = lz0; tz <= lz1; tz++) for (let tx = lx0; tx <= lx1; tx++) {
      const r01 = rng(tileSeed(field.seed, tx, tz, 14));
      for (let attempt = 0; attempt < 5; attempt++) {
        const x = (tx + r01()) * PROP_TILE, z = (tz + r01()) * PROP_TILE;
        if (Math.abs(x - ox) > LOG_REACH || Math.abs(z - oz) > LOG_REACH) continue;
        placeLog(rng(tileSeed(field.seed, tx * 1024 + attempt, tz, 15)), x, z);
      }
    }
  }
  // Log bridges: a fallen trunk resting on both banks, square to the flow.
  for (const c of crossings) if (c.kind === 'log') {
    const length = halfWidthM * 2 + 5, radius = 0.36;
    const angle = Math.atan2(c.tangent.x, c.tangent.z);   // log axis ⟂ flow
    const ax = c.x - Math.cos(angle) * length / 2, az = c.z + Math.sin(angle) * length / 2;
    const bx = c.x + Math.cos(angle) * length / 2, bz = c.z - Math.sin(angle) * length / 2;
    const ha = height(ax, az), hb = height(bx, bz);
    dummy.position.set(c.x, Math.max((ha + hb) / 2, WATER_LEVEL + 0.2) + radius * 0.75, c.z);
    dummy.rotation.set(0, angle, Math.atan2(hb - ha, length));
    dummy.scale.set(length, radius, radius);
    dummy.updateMatrix();
    logs.setMatrixAt(logCount, dummy.matrix);
    logObj[logCount] = addObject(occluders, OBJ_LOG, ax, dummy.position.y, az, bx, dummy.position.y, bz, radius * 1.05);
    tint.setHSL(0.08, 0.16, 0.42, THREE.SRGBColorSpace);
    logs.setColorAt(logCount++, tint);
  }
  if (!logs.instanceColor) logs.setColorAt(0, new THREE.Color());
  logs.customDepthMaterial = kit.logDepth;
  logs.count = logCount;
  const logGeo = field ? owner.own(logGeometry.clone()) : logGeometry;
  logs.geometry = logGeo;
  logGeo.setAttribute('aObj', new THREE.InstancedBufferAttribute(logObj, 1));
  logs.castShadow = logs.receiveShadow = true;
  logs.computeBoundingSphere();
  logs.name = 'logs';
  group.add(logs);
  yield* supports.add(logs, 3);
  yield* culler.addSteps(logs);
  yield* bakeGroundContact(groundGeometry, contactAt, field ? FIELD_GROUND_HALF : HEIGHT_HALF, ox, oz, !!field);

  const surfaceAt = groundSurface(groundGeometry.getAttribute('position'), field ? FIELD_GROUND_HALF : HEIGHT_HALF, ox, oz);
  const sample = new THREE.Vector3();
  const planted: ContactSurface = { y: 0, solidY: 0, nx: 0, ny: 1, nz: 0, kind: 0, objectId: -1, waterY: -Infinity };
  const plantedHeight = (x: number, z: number) => contactSurface(x, z, planted) ? planted.y : walkable(x, z);
  function contactSurface(x: number, z: number, out: ContactSurface): boolean {
    if (!surfaceAt(x, z, sample)) {
      out.y = out.solidY = out.nx = out.nz = out.kind = 0;
      out.ny = 1; out.objectId = -1; out.waterY = -Infinity;
      return false;
    }
    out.kind = 0; out.objectId = -1; out.waterY = -Infinity;
    const len = 1 / Math.sqrt(1 + sample.y * sample.y + sample.z * sample.z);
    out.solidY = sample.x;
    out.nx = -sample.y * len; out.ny = len; out.nz = -sample.z * len;
    supports.highest(x, z, out);
    out.y = out.solidY;
    if (sample.x < WATER_LEVEL || pools.length) waterContact(x, z, out);
    return true;
  }
  function waterContact(x: number, z: number, out: ContactSurface) {
    // Same wading floor as walkable. Accumulate it while testing the pool
    // footprint so a swimmer doesn't pay for a second pass over the pools.
    let cap = WATER_LEVEL - 0.2;
    // Both scalar grids have the same origin and pitch. Resolve the cell
    // once and keep both interpolated values local (no boxed grid returns).
    const gx = x - ox + HEIGHT_HALF, gz = z - oz + HEIGHT_HALF;
    if (gx >= GRID-1 || gz >= GRID-1) return;
    const ix = Math.floor(gx), iz = Math.floor(gz), k = ix + iz*GRID;
    const fx = gx - ix, fz = gz - iz, sx = 1 - fx, sz = 1 - fz;
    const river = (riverGrid[k]*sx + riverGrid[k+1]*fx)*sz + (riverGrid[k+GRID]*sx + riverGrid[k+GRID+1]*fx)*fz;
    if (sample.x < WATER_LEVEL && river <= halfWidthM + 1.4) out.waterY = WATER_LEVEL;
    for (let i = 0; i < pools.length; i++) {
      const p = pools[i], dx = x - p.x, dz = z - p.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < (p.r + POOL_HOLLOW_M) ** 2) cap = Math.max(cap, p.level - 0.2);
      if (d2 <= p.r * p.r && sample.x < p.level) out.waterY = p.level;
    }
    if (out.kind === 0 && out.y < out.waterY) {
      const bed = (heightGrid[k]*sx + heightGrid[k+1]*fx)*sz + (heightGrid[k+GRID]*sx + heightGrid[k+GRID+1]*fx)*fz;
      const floor = Math.max(cap, bed);
      if (floor > out.y) {
        out.y = floor; out.kind = 4;
        out.nx = out.nz = 0; out.ny = 1;
      }
    }
  }
  const puddle: ContactSurface = { y: 0, solidY: 0, waterY: -Infinity, nx: 0, ny: 1, nz: 0, kind: 0, objectId: -1 };
  return {
    rainAtlas: kit.rainAtlas, waterSlopes: kit.waterSlopes, surfaceAt, contactSurface,
    addRootSupports: roots => supports.add(roots, 3),
    puddleDepth(x, z) {
      if (!uniforms.uWet.value || !contactSurface(x, z, puddle) || puddle.kind || puddle.waterY > -Infinity) return 0;
      const dip = (height(x-1,z) + height(x+1,z) + height(x,z-1) + height(x,z+1)) * 0.25 - puddle.y;
      return 0.025 * uniforms.uWet.value * THREE.MathUtils.smoothstep(dip, 0.02, 0.1) *
        (1 - THREE.MathUtils.smoothstep(1 - puddle.ny, 0.05, 0.15));
    },
    height, walkable, plantedHeight, riverDistance, fordStones, fordArc: crossings.filter(c => c.kind === 'ford').map(c => c.arc),
    pools, poolDistance,
    waterEdge(x, z, out, into) {
      // Stage W14: a pool's edge, toward where (x, z) is from its centre (a drinker the simulation puts inside the pool
      // drinks from the rim nearest it, facing in).
      let pool: Pool | null = null, pd = 8;
      for (const p of pools) { const d = Math.hypot(x - p.x, z - p.z) - p.r; if (d < pd) { pd = d; pool = p; } }
      if (pool) {
        const dx = x - pool.x, dz = z - pool.z, l = Math.hypot(dx, dz), ux = l > 1e-3 ? dx / l : 1, uz = l > 1e-3 ? dz / l : 0;
        out.set(pool.x + ux * pool.r * 0.9, pool.level, pool.z + uz * pool.r * 0.9);
        if (into) into.set(-ux, 0, -uz);
        return true;
      }
      const d0 = riverDistance(x, z);
      if (d0 > 8) return false;
      // Walk down the distance gradient toward the channel until the bank drops below the water.
      const e = 0.35;
      let gx = riverDistance(x + e, z) - riverDistance(x - e, z), gz = riverDistance(x, z + e) - riverDistance(x, z - e);
      const gl = Math.hypot(gx, gz);
      if (gl < 1e-5) return false;
      gx /= gl; gz /= gl;
      for (let t = 0; t <= d0 + 1; t += 0.1) {
        const px = x - gx * t, pz = z - gz * t;
        if (height(px, pz) < WATER_LEVEL) { out.set(px, WATER_LEVEL, pz); if (into) into.set(-gx, 0, -gz); return true; }
      }
      return false;
    },
    trailAt: (x, z) => detailAt(trail, x, z),
    coverAt: (x, z) => detailAt(cover, x, z),
    river, heightTexture, groundTexture, groundMaterial, group, origin: [ox, oz],
    update() { /* static; uniforms drive animation */ },
  };
}

/** Far-canopy rim profile: the wall rises at a distance that wanders by up to 18 m, so the inner edge breaks into
 * staggered stands instead of one even ring. */
function rimRise(noise: ReturnType<typeof simplex2d.create>, x: number, z: number, r: number, inner: number) {
  const stagger = 9 + 9 * simplex2d.sample(noise, x * 0.011 + 40, z * 0.011 - 13);
  return THREE.MathUtils.smoothstep(r, inner + 6 + stagger, inner + 26 + stagger);
}
/** Clustered emergent crowns (m) on the near part of the far canopy: ~13 m lobes inside ~50 m clusters, so slopes
 * behind the foreground trunks show several silhouette layers. Faded out by 520 m, where the ring's vertex spacing
 * can no longer carry them; the outer join with the overview canopy is unchanged. */
function rimCrowns(noise: ReturnType<typeof simplex2d.create>, x: number, z: number, r: number, inner: number) {
  const fade = THREE.MathUtils.smoothstep(r, inner + 14, inner + 34) * (1 - THREE.MathUtils.smoothstep(r, 300, 520));
  if (fade <= 0) return 0;
  const cluster = THREE.MathUtils.smoothstep(simplex2d.sample(noise, x * 0.02 - 71, z * 0.02 + 5), -0.1, 0.6);
  const lobe = 0.5 + 0.5 * simplex2d.sample(noise, x * 0.075 + 17, z * 0.075 - 29);
  return fade * cluster * lobe * lobe * 5;
}

// Same indexed area-weighted accumulation, float32 rounding and final
// normalization as BufferGeometry.computeVertexNormals. Stop between faces
// rather than rebuilding normals independently on either side of a seam.
function* fieldNormals(g: THREE.BufferGeometry) {
  const p = g.getAttribute('position'), index = g.index!.array;
  const normal = new THREE.BufferAttribute(new Float32Array(p.count*3),3);
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  const add = (i: number) => {
    const data = normal.array;
    data[3*i] += c.x; data[3*i+1] += c.y; data[3*i+2] += c.z;
  };
  for (let i = 0; i < index.length; i += 3) {
    const ia = index[i], ib = index[i+1], ic = index[i+2];
    a.fromBufferAttribute(p,ia); b.fromBufferAttribute(p,ib); c.fromBufferAttribute(p,ic);
    c.sub(b).cross(a.sub(b));
    add(ia); add(ib); add(ic);
    if (i % 3072 === 3069) yield;
  }
  for (let i = 0; i < p.count; i++) {
    a.fromBufferAttribute(normal,i).normalize();
    normal.setXYZ(i,a.x,a.y,a.z);
    if ((i & 2047) === 2047) yield;
  }
  g.setAttribute('normal',normal);
}

/** Writes the baked contact occlusion into the ground mesh (aGroundAO). A field window tapers it over its last 8 m,
 * where the far floor (no contact) takes over, so window edges never show a seam. */
function* bakeGroundContact(geometry: THREE.BufferGeometry, contactAt: (x: number, z: number) => number, half: number, ox: number, oz: number, field: boolean) {
  const pos = geometry.getAttribute('position'), ao = new Float32Array(pos.count);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const edge = field ? THREE.MathUtils.smoothstep(half - Math.max(Math.abs(x - ox), Math.abs(z - oz)), 0, 8) : 1;
    ao[i] = contactAt(x, z) * edge;
    if (field && (i & 1023) === 1023) yield;
  }
  geometry.setAttribute('aGroundAO', new THREE.BufferAttribute(ao, 1));
}

export function groundSurface(pos: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, half: number, ox: number, oz: number) {
  const n = 2 * half, row = n + 1;
  const interleaved = pos instanceof THREE.InterleavedBufferAttribute;
  const stride = interleaved ? pos.data.stride : pos.itemSize;
  const offset = interleaved ? pos.offset + 1 : 1;
  const data = pos.array;

  return (x: number, z: number, out: THREE.Vector3) => {
    const u = x - ox + half, v = z - oz + half;
    if (!(u >= 0 && v >= 0 && u <= n && v <= n)) return false;
    const i = Math.min(n - 1, Math.floor(u)), j = Math.min(n - 1, Math.floor(v));
    const k = i + j * row, fx = u - i, fz = v - j;
    const start = k*stride+offset;
    const b = pos.normalized ? pos.getY(k+1) : data[start+stride];
    const c = pos.normalized ? pos.getY(k+row) : data[start+row*stride];
    if (fx + fz <= 1) {
      const a = pos.normalized ? pos.getY(k) : data[start];
      out.set(a + fx * (b - a) + fz * (c - a), b - a, c - a);
    } else {
      const d = pos.normalized ? pos.getY(k+row+1) : data[start+(row+1)*stride];
      out.set(d + (1 - fx) * (c - d) + (1 - fz) * (b - d), d - c, d - b);
    }
    return true;
  };
}

// Two-metre cells with sparse 25 cm bins. Invert the projected triangles once,
// before the first cull compacts the instance matrices and object slots.
interface SupportFace {
  x: number; y: number; z: number;
  ux: number; uz: number; vx: number; vz: number; uy: number; vy: number;
  nx: number; ny: number; nz: number; kind: SurfaceKind; id: number;
}

class SupportGrid {
  private readonly cells: (SupportFace[][] | undefined)[];
  constructor(private half: number, private ox: number, private oz: number) {
    this.cells = new Array(half * half);
  }

  *add(mesh: THREE.InstancedMesh, kind: 2 | 3, firstFord = Infinity): Generator<void> {
    const g = mesh.geometry, position = g.getAttribute('position'), objects = g.getAttribute('aObj');
    const m = new THREE.Matrix4(), vertices = Array.from({ length: position.count }, () => new THREE.Vector3());
    const indices = g.index?.array, n = indices?.length ?? position.count;
    const ab = new THREE.Vector3(), ac = new THREE.Vector3(), normal = new THREE.Vector3();
    const binX = (x: number) => Math.floor((x - this.ox + this.half) * 4);
    const binZ = (z: number) => Math.floor((z - this.oz + this.half) * 4);
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, m);
      for (let j = 0; j < position.count; j++) vertices[j].fromBufferAttribute(position, j).applyMatrix4(m);
      for (let j = 0; j < n; j += 3) {
        if (j && j % 192 === 0) yield;
        const a = vertices[indices?.[j] ?? j], b = vertices[indices?.[j+1] ?? j+1], c = vertices[indices?.[j+2] ?? j+2];
        normal.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a));
        if (normal.y <= 0) continue;
        const det = -normal.y;
        normal.normalize();
        if (normal.y < 0.55) continue;
        const face: SupportFace = {
          x: a.x, y: a.y, z: a.z, ux: ac.z/det, uz: -ac.x/det, vx: -ab.z/det, vz: ab.x/det, uy: ab.y, vy: ac.y,
          nx: normal.x, ny: normal.y, nz: normal.z, kind: i >= firstFord ? 1 : kind, id: objects.getX(i),
        };
        const x0 = Math.max(0, binX(Math.min(a.x,b.x,c.x))), x1 = Math.min(8*this.half-1, binX(Math.max(a.x,b.x,c.x)));
        const z0 = Math.max(0, binZ(Math.min(a.z,b.z,c.z))), z1 = Math.min(8*this.half-1, binZ(Math.max(a.z,b.z,c.z)));
        for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) {
          const cell = this.cells[(z >> 3)*this.half + (x >> 3)] ??= new Array(64);
          (cell[(z & 7)*8 + (x & 7)] ??= []).push(face);
        }
      }
      yield;
    }
  }

  highest(x: number, z: number, out: ContactSurface) {
    const ix = Math.min(8*this.half-1, Math.floor((x - this.ox + this.half)*4));
    const iz = Math.min(8*this.half-1, Math.floor((z - this.oz + this.half)*4));
    const faces = this.cells[(iz >> 3)*this.half + (ix >> 3)]?.[(iz & 7)*8 + (ix & 7)];
    if (!faces) return;
    for (let i = 0; i < faces.length; i++) {
      const f = faces[i], dx = x - f.x, dz = z - f.z;
      const u = f.ux*dx + f.uz*dz, v = f.vx*dx + f.vz*dz;
      if (u < -1e-9 || v < -1e-9 || u+v > 1+1e-9) continue;
      const y = f.y + u*f.uy + v*f.vy;
      if (y <= out.solidY + 0.0005) continue; // Earlier source wins submillimetre ties.
      out.solidY = y; out.kind = f.kind; out.objectId = f.id;
      out.nx = f.nx; out.ny = f.ny; out.nz = f.nz;
    }
  }
}
