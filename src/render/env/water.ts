import { WATER_SIGMA, WATER_DEEP, WATER_TEA, WATER_RIFFLE, WATER_FOAM } from './look';
import * as THREE from 'three';
import { createNeutralRainAtlas, createWaterSlopes } from './textures';
import { RAIN_GLSL, HEIGHT_HALF, WATER_LEVEL, Owner, patchMaterial, type SharedUniforms } from './shared';
import type { Terrain } from './terrain';
import { riffles } from './flow';
import {
  FLOW_CHART_CELL_M, FLOW_CHART_SIZE, FlowChart, flowChartOrigin,
  type StreamObstacles, type StreamSpline,
} from '../webgpu/stream-optics';

// The stream: a ribbon along the river spline. Its UVs are ribbon coordinates (metres across, metres along), so
// the surface pattern follows the channel without the radial smear of world-projected UVs at bends. Normals come
// from a two-phase flow-map scroll (Vlachos, Portal 2): speed per row from env/flow.ts (pools slow, riffles and
// fords fast, slower at the banks), bent around the ford stones, which also ring with foam. Colour is tea-stained
// absorption along the view path (Beer–Lambert on the depth from the height texture), so shallows show the bed
// and pools go dark; reflections are the sky IBL times sky visibility under the crowns (no per-view boost).
// Rain rings and up to 16 interaction ripples (drinkers, waders) perturb the surface.

interface WaterInputs {
  stones: THREE.Vector3[]; stoneCount: number; ripples: THREE.Vector4[];
  slopes: THREE.Texture; rainAtlas: THREE.Texture;
  terrain: Terrain; spline: StreamSpline;
}
export const waterInputs = new WeakMap<THREE.Mesh, WaterInputs>();

/** Window-local optical inputs. The chart follows the patch of water in view. */
export function createWaterChart(source: WaterInputs, owner: Owner) {
  const { terrain, spline, stoneCount } = source;
  const waterPools = terrain.pools ?? [];
  const pools = Float32Array.from(waterPools.flatMap(p => [p.x, p.z, p.r, p.level]));
  const obstacles: StreamObstacles = {
    stones: Float32Array.from(terrain.fordStones), stoneCount,
    pools: Float32Array.from(waterPools.flatMap(p => [p.x, p.z, p.r])), poolCount: waterPools.length,
    logs: new Float32Array(0), logCount: 0,
  };
  const chart = owner.own(new FlowChart());
  const depths = new Float32Array(FLOW_CHART_SIZE ** 2);
  let layoutX = Infinity, layoutZ = Infinity;
  // Recenter in 8 m steps so sub-cell camera motion never uploads the chart.
  const update = (focusX: number, focusZ: number) => {
    const ox = flowChartOrigin(Math.floor(focusX / 8) * 8 + 4);
    const oz = flowChartOrigin(Math.floor(focusZ / 8) * 8 + 4);
    if (ox === layoutX && oz === layoutZ) return false;
    for (let j = 0; j < FLOW_CHART_SIZE; j++) {
      const z = oz + (j + 0.5) * FLOW_CHART_CELL_M;
      for (let i = 0; i < FLOW_CHART_SIZE; i++) {
        const x = ox + (i + 0.5) * FLOW_CHART_CELL_M;
        let level = WATER_LEVEL;
        for (let k = 0; k < pools.length; k += 4) {
          if ((x - pools[k]) ** 2 + (z - pools[k + 1]) ** 2 < pools[k + 2] ** 2) {
            level = pools[k + 3];
            break;
          }
        }
        depths[j * FLOW_CHART_SIZE + i] = level - terrain.height(x, z);
      }
    }
    chart.build(spline, obstacles, ox, oz, depths);
    layoutX = ox; layoutZ = oz;
    return true;
  };
  update(...terrain.origin);
  return { chart, pools, update };
}
export interface WaterSurface {
  mesh: THREE.Mesh;
  /** Scale that turns the diffuse-tuned scene IBL into a physically bright sky for reflections (1/intensity). */
  envBoost: THREE.IUniform<number>;
  /** 1 in perspective views, 0 from the strategy camera (only the broad sun sheen differs). */
  perspective: THREE.IUniform<number>;
  /** Adds an expanding ring at a world point (renderer-only: drinking lips, wading limbs). */
  ripple(x: number, z: number, strength: number, time: number): void;
}

const MAX_STONES = 24;
const MAX_RIPPLES = 16;

export function createWater(terrain: Terrain, uniforms: SharedUniforms, owner: Owner, field = false, reach = HEIGHT_HALF - 4): WaterSurface {
  const { points, tangents, lengths, halfWidth } = terrain.river;
  const riffle = riffles({ lengths, fords: terrain.fordArc, seed: 1049 });
  const positions: number[] = []; const uvs: number[] = []; const extra: number[] = []; const index: number[] = []; const levels: number[] = [];
  const frames: number[] = [], previous: number[] = [], spans: number[] = [];
  const opticalX: number[] = [], opticalZ: number[] = [], opticalWidth: number[] = [], opticalSpeed: number[] = [];
  const opticalConnections: number[] = [];
  let rows = 0;
  // The ribbon covers the height texture around the terrain's origin. The field view's 8 km stream can leave and
  // re-enter a window at a meander, so there each stretch inside becomes its own strip.
  const [ox, oz] = terrain.origin;
  let joined = false;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (Math.abs(p.x - ox) > reach || Math.abs(p.z - oz) > reach) { if (rows && !field) break; joined = false; continue; }
    if (rows) opticalConnections.push(+joined);
    opticalX.push(p.x); opticalZ.push(p.z); opticalWidth.push(halfWidth[i]);
    opticalSpeed.push(.18 + .42 * riffle[i]);
    const t = tangents[i];
    const nx = -t.z, nz = t.x;
    const w = halfWidth[i] + 2.2;
    positions.push(p.x - nx * w, WATER_LEVEL, p.z - nz * w, p.x + nx * w, WATER_LEVEL, p.z + nz * w);
    levels.push(WATER_LEVEL, WATER_LEVEL);
    // Both triangles end at k, so their flat row frames always describe
    // the same span, even when the two banks turn and widen together.
    const j = joined ? i - 1 : i;
    for (let k = 0; k < 2; k++) {
      frames.push(p.x, p.z, t.x, t.z);
      previous.push(points[j].x, points[j].z, tangents[j].x, tangents[j].z);
      spans.push(lengths[j], lengths[i], riffle[j], halfWidth[j]);
    }
    uvs.push(-w, lengths[i], w, lengths[i]);
    extra.push(riffle[i], halfWidth[i], riffle[i], halfWidth[i]);
    // Counter-clockwise seen from above so the surface faces the sky.
    if (rows > 0 && (joined || !field)) { const k = rows * 2; index.push(k - 2, k - 1, k, k - 1, k + 1, k); }
    rows++; joined = true;
  }
  // Stage W14: the pools of the field map (terrain.ts) in the same mesh: a round disc of the pool's radius over its
  // hollow, at its own surface height (aLevel), with still water (a flow of almost nothing, which the shader also reads
  // as "a pool": its uv is metres from the centre and its edge fades over the last 35 cm). The hollow is wider than the
  // disc, so the outline is this circle and not the 1 m height grid's polygon.
  const POOL_SEGS = 32;
  for (const pool of terrain.pools ?? []) {
    const base = positions.length / 3, R = pool.r + 0.02;
    positions.push(pool.x, pool.level, pool.z); uvs.push(0, 0); extra.push(0, pool.r); levels.push(pool.level);
    for (let k = 0; k < POOL_SEGS; k++) {
      const t = k / POOL_SEGS * Math.PI * 2, dx = Math.cos(t) * R, dz = Math.sin(t) * R;
      positions.push(pool.x + dx, pool.level, pool.z + dz); uvs.push(dx, dz); extra.push(0, pool.r); levels.push(pool.level);
      // Wound to face the sky (as the ribbon): centre, next, this.
      index.push(base, base + 1 + (k + 1) % POOL_SEGS, base + 1 + k);
    }
  }
  // Pool vertices use their local disc UVs and have no river span.
  while (frames.length < levels.length * 4) {
    frames.push(0, 0, 1e-3, 0); previous.push(0, 0, 0, 0); spans.push(0, 0, 0, 0);
  }
  const geometry = owner.own(new THREE.BufferGeometry());
  geometry.setAttribute('aFrame', new THREE.Float32BufferAttribute(frames, 4));
  geometry.setAttribute('aPrev', new THREE.Float32BufferAttribute(previous, 4));
  geometry.setAttribute('aSpan', new THREE.Float32BufferAttribute(spans, 4));
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('aRiver', new THREE.Float32BufferAttribute(extra, 2));
  geometry.setAttribute('aLevel', new THREE.Float32BufferAttribute(levels, 1));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(positions.length).map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  geometry.setIndex(index);

  const stones = Array.from({ length: MAX_STONES }, (_, i) => new THREE.Vector3(terrain.fordStones[i * 3] ?? 1e4, terrain.fordStones[i * 3 + 1] ?? 1e4, terrain.fordStones[i * 3 + 2] ?? 0));
  const stoneCount = Math.min(MAX_STONES, Math.floor(terrain.fordStones.length / 3));
  const ripples = Array.from({ length: MAX_RIPPLES }, () => new THREE.Vector4(1e4, 1e4, -99, 0));
  let rippleNext = 0;
  const envBoost = { value: 3 };
  const perspective = { value: 0 };
  const material = owner.own(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.05, metalness: 0, transparent: true, depthWrite: false }));
  patchMaterial(material, uniforms, { cloud: true });
  const rainAtlas = terrain.rainAtlas ?? owner.own(createNeutralRainAtlas());
  const slopes = terrain.waterSlopes ?? owner.own(createWaterSlopes(1049));
  const base = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    base.call(material, shader, renderer);
    Object.assign(shader.uniforms, { uRainAtlas: { value: rainAtlas }, uWaterSlopes: { value: slopes }, uEnvBoost: envBoost, uPersp: perspective, uStones: { value: stones }, uStoneCount: { value: stoneCount }, uRipples: { value: ripples } });
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', /* glsl */`
        attribute vec4 aFrame, aPrev, aSpan;
        attribute vec2 aRiver; attribute float aLevel;
        flat out vec4 vFrame, vPrev, vSpan;
        flat out vec2 vEndRiver; varying vec2 vRiverUv; varying float vLevel;
        void main() {
          vFrame = aFrame; vPrev = aPrev; vSpan = aSpan;
          vRiverUv = uv; vEndRiver = aRiver; vLevel = aLevel;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', /* glsl */`
        ${RAIN_GLSL}
        uniform sampler2D uWaterSlopes; uniform float uEnvBoost; uniform float uPersp; uniform float uSunY;
        uniform vec3 uStones[ ${MAX_STONES} ]; uniform int uStoneCount; uniform vec4 uRipples[ ${MAX_RIPPLES} ];
        flat in vec4 vFrame, vPrev, vSpan;
        flat in vec2 vEndRiver; varying vec2 vRiverUv; varying float vLevel;
        float waterH( vec2 uv ) { return texture2D( uNoise, uv ).r * 0.65 + texture2D( uNoise, uv * 2.3 + 0.31 ).g * 0.35; }
        vec2 flowSlope( vec2 lp, vec2 fr, float t, float o ) {
          vec2 a = texture2D( uWaterSlopes, (lp - fr*t) * vec2(0.07,0.04) + o ).rg;
          vec2 b = texture2D( uWaterSlopes, (lp - fr*t*1.4) * vec2(0.17,0.10) + 0.5 + o ).ba;
          return ((a + b * 0.5) * 255.0 - 192.0) / 127.0;
        }
        void main() {`)
      .replace('#include <color_fragment>', /* glsl */`
        float gridN = uHeightHalf * 2.0 + 1.0;
        float bed = texture2D( uHeight, ( vEnvWorld.xz - uOrigin + uHeightHalf + 0.5 ) / gridN ).r;
        // (Stage W14: each vertex's own surface height: the stream's, or a pool's.)
        float wDepth = max( vLevel - bed, 0.0 );
        // Signed distances to the two cross sections define a single smooth
        // coordinate over the whole trapezoid, independent of its diagonal.
        vec2 vFlow = vFrame.zw, vRiver = vEndRiver, lp = vRiverUv;
        if (length(vFlow) > 0.5) {
          float d0 = dot(vEnvWorld.xz - vPrev.xy, vPrev.zw);
          float d1 = dot(vFrame.xy - vEnvWorld.xz, vFrame.zw);
          float t = clamp(d0 / max(d0 + d1, 1e-5), 0.0, 1.0);
          vFlow = normalize(mix(vPrev.zw, vFrame.zw, t));
          vRiver = mix(vSpan.zw, vEndRiver, t);
          vec2 offset = vEnvWorld.xz - mix(vPrev.xy, vFrame.xy, t);
          lp = vec2(dot(offset, vec2(-vFlow.y, vFlow.x)), mix(vSpan.x, vSpan.y, t));
        }
        vec2 flow = normalize( vFlow );
        vec2 side = vec2( - flow.y, flow.x );
        float riffle = vRiver.x;
        float across = lp.x / max( vRiver.y, 0.5 );
        // (A pool's flow vector is almost nothing: its water is still.)
        float speed = ( 0.18 + 0.42 * riffle ) * ( 1.0 - 0.65 * min( 1.0, across * across ) ) * smoothstep( 0.0, 0.2, wDepth ) * min( 1.0, length( vFlow ) );
        // Ford stones: the flow bends round the nearest stone and speeds up beside it.
        vec3 closestStone = vec3(0.0);
        float sd = 99.0; vec2 away = vec2( 0.0, 1.0 );
        for ( int i = 0; i < ${MAX_STONES}; i ++ ) {
          if ( i >= uStoneCount ) break;
          vec2 d = vEnvWorld.xz - uStones[ i ].xy;
          float l = length( d ), e = l - uStones[ i ].z;
          if ( e < sd ) { closestStone = uStones[i]; sd = e; away = d / max( l, 1e-3 ); }
        }
        float nearStone = 1.0 - smoothstep( 0.0, 0.9, sd );
        vec2 tang = vec2( - away.y, away.x );
        tang *= sign( dot( tang, flow ) + 1e-4 );
        vec2 fw = normalize( flow + tang * nearStone * 1.3 + away * nearStone * 0.4 );
        speed *= 1.0 + nearStone * 0.7;
        vec2 fr = vec2( dot( fw, side ), dot( fw, flow ) ) * speed;
        // Two-phase flow: two copies of the pattern scroll along the flow, each reset while the other is weighted.
        float cycle = 2.0;
        float ph0 = fract( uTime / cycle ), ph1 = fract( uTime / cycle + 0.5 );
        float wgt = abs( ph0 * 2.0 - 1.0 );
        vec2 g = mix( flowSlope(lp, fr, ph0 * cycle, 0.0), flowSlope(lp, fr, ph1 * cycle, 0.37), wgt );
        g *= ( 0.45 + 0.6 * riffle + 0.7 * nearStone ) * smoothstep( 0.0, 0.12, wDepth ) * 0.1;
        vec3 wN = normalize( vec3( - ( side.x * g.x + flow.x * g.y ), 1.0, - ( side.y * g.x + flow.y * g.y ) ) );
        vec2 rainUV = vEnvWorld.xz/4.0;
        vec2 rainDx = dFdx(rainUV), rainDy = dFdy(rainUV);
        if (uRain > 0.0) {
          vec2 s = envRain(rainUV,rainDx,rainDy);
          wN = normalize(wN + vec3(s.x,0.0,s.y));
        }
        // Interaction ripples (renderer-only emitters): rings expanding at ~0.35 m/s for 2.5 s.
        for ( int i = 0; i < ${MAX_RIPPLES}; i ++ ) {
          vec4 rp = uRipples[ i ];
          float age = uTime - rp.z;
          if ( age < 0.0 || age > 2.5 ) continue;
          vec2 d = vEnvWorld.xz - rp.xy;
          float r = length( d ), front = 0.05 + age * 0.35;
          float ring = sin( ( r - front ) * 38.0 ) * exp( - abs( r - front ) * 14.0 ) * ( 1.0 - age / 2.5 ) * rp.w;
          wN = normalize( wN + vec3( d.x, 0.0, d.y ) / max( r, 1e-3 ) * ring * 0.5 );
        }
        // Tea-stained forest water: light is absorbed along the view path through the water, so the bed shows in
        // the shallows and pools go dark olive-black; the scattered colour stays very low (sunlit water is never grey).
        vec3 Vw = isOrthographic ? vec3(viewMatrix[0].z, viewMatrix[1].z, viewMatrix[2].z)
                                 : normalize( cameraPosition - vEnvWorld );
        float path = wDepth / max( 0.25, Vw.y );
        // Strategy view in daylight: the current meanders off-centre and the bank it hugs is a cut bank (deep water
        // close in), the other a shallow point bar, so the two pale shallows stop running parallel like road edges.
        // Perspective views and night keep the symmetric bed and its legible shallow edges. Day is the sun's height, not
        // the key's: a high moon is the night key and must not switch this on.
        float dayMix = smoothstep( 0.05, 0.3, uSunY );
        float shift = 0.32 * sin( lp.y * 0.043 + 1.7 ) + 0.12 * sin( lp.y * 0.11 );
        float cutBank = ( 1.0 - uPersp ) * dayMix * step( 0.5, length( vFlow ) ) * smoothstep( 0.0, 0.5, across * shift * 2.5 );
        path *= 1.0 + 4.0 * cutBank;
        float Tr = exp( - 2.4 * path );
        vec3 wCol = mix( mix( vec3( ${WATER_TEA.join(', ')} ), vec3( ${WATER_RIFFLE.join(', ')} ), riffle ), vec3( ${WATER_DEEP.join(', ')} ), smoothstep( 0.2, 0.95, 1.0 - Tr ) );
        // Only a ford has stepping stones. Reuse its nearest stone from
        // the flow solve and intersect the refracted ray with the local bed.
        if (uBiome.z > 0.0 && sd < 1.45 && length(vFlow) > 0.5 && wDepth > 0.0) {
          vec3 ray = refract(-Vw,wN,0.7502);
          float down = max(-ray.y,0.25);
          vec2 hit = vEnvWorld.xz + ray.xz * (wDepth/down);
          float floorY = textureLod(uHeight,(hit-uOrigin+uHeightHalf+0.5)/gridN,0.0).r;
          float rockD = length(hit-closestStone.xy)-closestStone.z;
          float rock = 1.0-smoothstep(-0.06,0.10,rockD);
          float depth = max(0.0,vLevel-floorY);
          depth = mix(depth,min(depth,max(0.0,0.07+rockD*0.6)),rock);
          vec3 transmittance = exp(-vec3(${WATER_SIGMA.join(',')})*(depth/down));
          float grain = textureLod(uNoise,hit*0.47,0.0).g;
          vec3 bottom = mix(vec3(0.13,0.105,0.069),vec3(0.23,0.22,0.17),rock)*(0.65+0.7*grain);
          vec3 refracted = mix(vec3(0.007,0.009,0.005),bottom,transmittance);
          float ford = (1.0-smoothstep(0.55,1.45,sd))*smoothstep(0.0,0.08,wDepth);
          wCol = mix(wCol,refracted,ford);
          // Replace most of the straight-through bed only inside this patch.
          Tr = mix(Tr,0.18*dot(transmittance,vec3(0.2126,0.7152,0.0722)),ford);
        }
        // Foam: a thin animated lap at the waterline, collars round the ford stones, streaks on riffles.
        float edge = ( 1.0 - smoothstep( 0.0, 0.04, wDepth ) ) * step( 0.004, wDepth );
        float lap = edge * ( 0.55 + 0.45 * sin( uTime * 1.7 + dot( vEnvWorld.xz, vec2( 1.3, 0.7 ) ) * 2.0 ) );
        // One drifting breakup field for the strategy view's margins (lap and bank accent below).
        float wBreak = smoothstep( 0.4, 0.7, waterH( lp * vec2( 0.6, 0.15 ) - fr * uTime * vec2( 0.5, 0.12 ) ) );
        // Collars: a full pressure wave on a stone's upstream face; in its wake and in the gaps between stones the
        // same noise that sets the width tears the ring into flecks, so neighbouring collars no longer fuse into a band.
        float collarN = waterH( lp * 0.8 - fr * uTime * 0.6 );
        float downK = max( smoothstep( -0.1, 0.7, dot( away, flow ) ), 0.8 * ( 1.0 - abs( dot( away, flow ) ) ) );
        float collar = ( 1.0 - smoothstep( 0.0, 0.16 + 0.1 * collarN, sd ) ) * smoothstep( 0.05, 0.15, wDepth );
        collar *= mix( 1.0, smoothstep( 0.48, 0.74, collarN ), downK );
        float streak = smoothstep( 0.72, 0.9, waterH( vec2( lp.x * 0.45, lp.y * 0.07 ) - fr * uTime * vec2( 0.45, 0.07 ) ) ) * ( riffle * 0.8 + nearStone );
        // From above in daylight the lap breaks up (the two banks stop reading as painted road edges); at night and in
        // perspective it stays whole so the shallow edge remains legible.
        float lapK = mix( mix( 1.0, 0.35 + 0.65 * wBreak, dayMix ), 1.0, uPersp );
        float foam = clamp( lap * ( 0.2 + 0.25 * uPersp ) * lapK + collar * 0.75 + streak * 0.4 * smoothstep( 0.1, 0.3, wDepth ), 0.0, 0.8 );
        diffuseColor.rgb = mix( wCol, vec3( ${WATER_FOAM.join(', ')} ), foam );
        diffuseColor.a = max( ( 1.0 - Tr ) * 0.94 + 0.05, foam * 0.9 ) * smoothstep( 0.0, 0.03, wDepth );
        // (Stage W14: a pool's round edge, soft over its last 35 cm; vRiver.y is its radius. The stream's flow is a unit
        // vector, a pool's almost nothing.)
        if ( length( vFlow ) < 0.5 ) diffuseColor.a *= 1.0 - smoothstep( vRiver.y - 0.35, vRiver.y, length( vRiverUv ) );
      `)
      .replace('#include <opaque_fragment>', /* glsl */`
        if (uDebugFlow > 0.5) {
          bool pool = length(vFlow) < 0.5;
          vec3 flowRGB = pool ? vec3(0.5,0.5,0.0)
            : vec3(0.5 + 0.5 * fw, clamp(speed / 1.02, 0.0, 1.0));
          bool turned = !pool && nearStone > 0.0 && dot(fw,flow) < cos(radians(20.0));
          float stripe = step(0.72, fract((gl_FragCoord.x + gl_FragCoord.y) / 10.0));
          outgoingLight = turned && stripe > 0.5 ? vec3(1.0,0.0,1.0) : flowRGB;
        }
        #include <opaque_fragment>`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n roughnessFactor = mix( 0.035 + riffle * 0.04, 0.5, foam );')
      .replace('#include <normal_fragment_maps>', 'normal = normalize( ( viewMatrix * vec4( wN, 0.0 ) ).xyz );')
      .replace('#include <lights_fragment_end>', /* glsl */`
        #include <lights_fragment_end>
        // Intersect the reflected ray with the canopy. Fade to the mean
        // cover at grazing angles and before the streamed window runs out.
        {
          vec3 Rw = reflect( -Vw, wN );
          vec2 q = vEnvWorld.xz + Rw.xz * (25.0 / max(Rw.y, 0.15)) - uOrigin;
          float edgeM = uGroundHalf - max(abs(q.x), abs(q.y));
          float weight = smoothstep(0.15, 0.45, Rw.y) * smoothstep(0.0, 16.0, edgeM);
          float mip = log2(1.0 + 25.0 * roughnessFactor * roughnessFactor * float(textureSize(uGround,0).x) / (2.0*uGroundHalf));
          float cover = textureLod(uGround, q / (2.0*uGroundHalf) + 0.5, mip).b;
          float gap = (1.0 - smoothstep(0.07, 0.72, cover)) * weight;
          vec3 canopy = mix(vec3(0.075,0.105,0.052), vec3(0.032,0.055,0.028), mix(0.75, cover, weight));
          reflectedLight.indirectSpecular *= uEnvBoost * mix(canopy, vec3(0.68), gap) * (1.0 - foam);
          // Sky seen through a canopy gap is paler and greener than the open-sky IBL: desaturate it.
          float rl = dot( reflectedLight.indirectSpecular, vec3( 0.2126, 0.7152, 0.0722 ) );
          reflectedLight.indirectSpecular = mix( vec3( rl ) * vec3( 1.0, 1.04, 0.86 ), reflectedLight.indirectSpecular, 0.35 );
        }
      `)
      .replace('#include <emissivemap_fragment>', /* glsl */`
        #include <emissivemap_fragment>
        {
          vec3 R = reflect( - Vw, wN );
          float glint = pow( max( dot( R, uKeyDir ), 0.0 ), 900.0 ) * smoothstep( 0.55, 0.8, waterH( lp * 0.9 + uTime * 0.05 ) );
          // A broad, broken sun sheen reads as moving water from the strategy camera.
          float sheen = pow( max( dot( R, uKeyDir ), 0.0 ), 20.0 ) * smoothstep( 0.5, 0.85, waterH( lp * vec2( 0.3, 0.12 ) - fr * uTime * vec2( 0.3, 0.12 ) ) );
          totalEmissiveRadiance += uKeyColor * ( glint * 18.0 + sheen * 0.35 * ( 1.0 - uPersp * 0.6 ) ) * max( uKeyDir.y, 0.0 ) * envCloudShade( vEnvWorld ) * ( 1.0 - foam );
          // From above (C9): a faint pale line along the banks and a moving, broken sky sheen whatever the sun
          // direction, so the stream reads as water rather than a road.
          float dayK = max( uKeyDir.y, 0.0 ) * dot( uKeyColor, vec3( 0.3, 0.59, 0.11 ) );
          totalEmissiveRadiance += vec3( 0.03, 0.035, 0.03 ) * edge * ( 1.0 - uPersp ) * max( uKeyDir.y, 0.2 ) * mix( 1.0, 0.3 + 0.4 * wBreak, dayMix );
          float broken = smoothstep( 0.52, 0.78, waterH( lp * vec2( 0.22, 0.09 ) - fr * uTime * vec2( 0.22, 0.09 ) ) ) * smoothstep( 0.2, 0.6, wDepth );
          totalEmissiveRadiance += vec3( 0.022, 0.028, 0.03 ) * broken * ( 1.0 - uPersp ) * dayK * ( 1.0 - foam );
          // The contrast moves inside: a blue-green current along the same off-centre thalweg (shift, above), lit
          // through the same broken sheen. Stream only, daylight only, strategy view only.
          float current = ( 1.0 - smoothstep( 0.0, 0.6, abs( across - shift ) ) ) * smoothstep( 0.15, 0.5, wDepth ) * step( 0.5, length( vFlow ) );
          totalEmissiveRadiance += vec3( 0.03, 0.075, 0.08 ) * current * ( 0.45 + 0.9 * broken ) * ( 1.0 - uPersp ) * dayK * dayMix * ( 1.0 - foam );
          // Faint skyglow on the water at night and twilight (uFill is the night/blue-hour floor).
          float fres = 0.04 + 0.96 * pow( 1.0 - max( dot( Vw, wN ), 0.0 ), 5.0 );
          totalEmissiveRadiance += uFill * ( 0.22 + fres * 1.2 ) * ( 0.7 + 0.3 * waterH( lp * 0.4 - uTime * 0.02 ) ) * ( 1.0 - foam );
        }
      `);
  };
  const baseKey = material.customProgramCacheKey;
  material.customProgramCacheKey = () => baseKey.call(material) + ':mgogo-water-v4';
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'river';
  mesh.receiveShadow = true;
  mesh.renderOrder = 2;
  const spline: StreamSpline = {
    count: rows, x: Float32Array.from(opticalX), z: Float32Array.from(opticalZ),
    halfWidth: Float32Array.from(opticalWidth), speed: Float32Array.from(opticalSpeed),
    connected: Uint8Array.from(opticalConnections),
  };
  waterInputs.set(mesh, { stones, stoneCount, ripples, slopes, rainAtlas, terrain, spline });
  return {
    mesh, envBoost, perspective,
    ripple(x, z, strength, time) {
      const r = ripples[rippleNext];
      rippleNext = (rippleNext + 1) % MAX_RIPPLES;
      r.set(x, z, time, Math.min(1, Math.max(0, strength)));
    },
  };
}
