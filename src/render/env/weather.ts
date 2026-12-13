import * as THREE from 'three';
import { HAZE_START_PERSPECTIVE, WATER_LEVEL, Owner, rng, type EnvFrame, type SharedUniforms } from './shared';
import { FLASH_COLOR, ScalarUniform, type SkyRig } from './sky';
import { createGlowTexture } from './textures';

/** Perspective sun shafts reach ~63% of full glow this far (m) beyond the haze start, ~98% at twice it. Design assumption
 * (stylization): the canopy-gap shafts stay a mid- and background effect in close views. */
export const SHAFT_REACH = 25;

// GPU-animated atmosphere: rain streaks in a camera-following box, splash
// rings on ground and water, understory fireflies at night, and sun shafts
// through canopy gaps. Every particle's position is computed in the vertex
// shader from a static seed and time, so the CPU cost per frame is a handful
// of uniform writes regardless of particle count.

const HEIGHT_GLSL = /* glsl */`
uniform sampler2D uHeight; uniform float uHeightHalf; uniform vec2 uOrigin;
float groundAt( vec2 xz ) {
  float n = uHeightHalf * 2.0 + 1.0;
  return texture2D( uHeight, ( xz - uOrigin + uHeightHalf + 0.5 ) / n ).r;
}
`;

/** Volumetric air (m): humid valley air thins with height above the local ground over this scale,
 * all air thins with height above the river over AIR_THIN_SCALE, and ground this far above the river
 * counts as ridge. Design assumptions (stylization) for the dawn and dusk shaft march. */
export const MIST_SCALE = 5, AIR_THIN_SCALE = 70, RIDGE_RISE = 28;

// Used by the volumetric pass. The field window slides, so the last height
// texel must never turn into a flat mist shelf beyond the surveyed terrain.
// terrainAir returns (density, height above ground). Outside the window, or
// without a height texture, density keeps only the thin base and the height
// falls back to height above the river.
export const TERRAIN_MIST_GLSL = /* glsl */`
  uniform highp sampler2D uHeight;
  uniform float uHeightHalf;
  uniform vec2 uOrigin;
  vec2 terrainAir(vec3 world) {
    float above = world.y - ${WATER_LEVEL.toFixed(2)};
    float thin = exp(-max(above, 0.0) / ${AIR_THIN_SCALE.toFixed(1)});
    vec2 q = world.xz - uOrigin;
    float margin = uHeightHalf - max(abs(q.x), abs(q.y));
    if (margin <= 0.0) return vec2(0.55 * thin, above);
    float ground = textureLod(uHeight, (q + uHeightHalf + 0.5) / (2.0 * uHeightHalf + 1.0), 0.0).r;
    float h = world.y - ground;
    // Low, humid valley air holds the warm morning scatter; ridge-top air keeps a third of it.
    float valley = 1.0 - smoothstep(4.0, ${RIDGE_RISE.toFixed(1)}, ground - ${WATER_LEVEL.toFixed(2)});
    float humid = exp(-max(h, 0.0) / ${MIST_SCALE.toFixed(1)}) * mix(0.35, 1.0, valley);
    float w = smoothstep(0.0, 12.0, margin);
    return vec2(0.55 * thin + w * 1.6 * humid, mix(above, h, w));
  }`;

const RAIN_MAX = { high: 16000, medium: 10000, low: 5000 } as const;
const SPLASH_MAX = { high: 2600, medium: 1600, low: 700 } as const;

type RainLight = Pick<SkyRig, 'hemi' | 'flash'>;

export interface Weather {
  group: THREE.Group;
  update(frame: EnvFrame): void;
  suppressShafts(on: boolean): void;
  setLitRain(on: boolean, light?: RainLight): void;
  /** Field view: sun shafts move to the new window's canopy gaps (C5b). */
  setShafts(sites: THREE.Vector3[]): void;
}

function quad(): THREE.InstancedBufferGeometry {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, 0, 0, 1, 0, 0, -1, 1, 0, 1, 1, 0], 3));
  g.setIndex([0, 1, 2, 2, 1, 3]);
  return g;
}

export function createWeather(uniforms: SharedUniforms, shaftSites: THREE.Vector3[], seed: number, owner: Owner): Weather {
  const random = rng(seed * 13 + 5);
  const group = new THREE.Group();
  group.name = 'weather';
  const glow = owner.own(createGlowTexture());

  // --- Rain streaks
  const rainGeometry = owner.own(quad());
  const rainSeeds = new Float32Array(RAIN_MAX.high * 4);
  for (let i = 0; i < rainSeeds.length; i++) rainSeeds[i] = random();
  rainGeometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(rainSeeds, 4));
  rainGeometry.instanceCount = 0;
  const litRain = new ScalarUniform(0);
  const defaultFlash = new THREE.Color(FLASH_COLOR);
  let lighting: RainLight | undefined;
  const rainUniforms = {
    uLitRain: litRain,
    uTime: uniforms.uTime, uHeight: uniforms.uHeight, uHeightHalf: uniforms.uHeightHalf, uOrigin: uniforms.uOrigin,
    uGround: uniforms.uGround, uGroundHalf: uniforms.uGroundHalf, uKeyDir: uniforms.uKeyDir, uKeyColor: uniforms.uKeyColor,
    uBoxCenter: { value: new THREE.Vector3() }, uBoxSize: { value: new THREE.Vector3(80, 40, 80) },
    uWindVec: { value: new THREE.Vector3() }, uFall: { value: 11 }, uLength: { value: 0.9 },
    uPixelWorld: new ScalarUniform(0.1), uOrtho: { value: 1 }, uViewDir: { value: new THREE.Vector3() },
    uColor: { value: new THREE.Color() }, uOpacity: new ScalarUniform(0),
  };
  const rainMaterial = owner.own(new THREE.ShaderMaterial({
    uniforms: rainUniforms,
    vertexShader: /* glsl */`
      attribute vec4 aSeed;
      uniform float uTime; uniform vec3 uBoxCenter; uniform vec3 uBoxSize; uniform vec3 uWindVec;
      uniform float uFall; uniform float uLength; uniform float uPixelWorld; uniform float uOrtho; uniform vec3 uViewDir;
      uniform sampler2D uGround; uniform float uGroundHalf;
      uniform vec3 uKeyDir, uKeyColor, uColor;
      uniform float uLitRain;
      varying vec2 vQ; varying float vFade; varying vec3 vColor;
      ${HEIGHT_GLSL}
      void main() {
        float fall = uFall * ( 0.85 + aSeed.w * 0.3 );
        float travel = uTime * fall + aSeed.z * uBoxSize.y;
        float y = uBoxSize.y - mod( travel, uBoxSize.y );
        vec3 p = vec3( aSeed.x * uBoxSize.x, 0.0, aSeed.y * uBoxSize.z ) + uWindVec * ( travel / fall );
        p.xz = uBoxCenter.xz + mod( p.xz - uBoxCenter.xz + uBoxSize.xz * 0.5, uBoxSize.xz ) - uBoxSize.xz * 0.5;
        p.y = uBoxCenter.y - uBoxSize.y * 0.35 + y;
        float ground = max( groundAt( p.xz ), ${WATER_LEVEL.toFixed(2)} );
        vec2 q = ( p.xz - uOrigin ) / ( 2.0 * uGroundHalf );
        // Match envSkyVisibility outside the ground tile instead of extending its edge texels.
        float cover = all( lessThanEqual( abs( q ), vec2( 0.5 ) ) ) ? texture2D( uGround, q + 0.5 ).b : 0.75;
        float below = 1.0 - smoothstep( 2.0, 17.0, p.y - ground );
        float openSky = 1.0 - smoothstep( 0.25, 0.70, cover ) * below;
        vec4 mv = viewMatrix * vec4( p, 1.0 );
        vec4 head = projectionMatrix * mv;
        float depth = uOrtho > 0.5 ? dot( p - uBoxCenter, uViewDir ) : -mv.z;
        float haze = uOrtho > 0.5 ? smoothstep( 40.0, 100.0, depth )
          : smoothstep( ${HAZE_START_PERSPECTIVE.toFixed(1)}, 44.0, depth );
        float fade = openSky * ( 1.0 - haze ) * smoothstep( 0.0, 3.0, uBoxSize.y - y );
        if ( head.w <= 0.0 || fade <= 0.0 || p.y <= ground ) {
          gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
          return;
        }
        vec3 dir = normalize( vec3( uWindVec.x, - fall, uWindVec.z ) );
        vec3 view = uOrtho > 0.5 ? uViewDir : normalize( p - cameraPosition );
        float phase = max( dot( view, uKeyDir ), 0.0 );
        float forward = phase * phase;
        float glint = forward * forward * ( 0.65 + aSeed.w );
        float direct = mix( 0.15 + 0.8 * forward, openSky * ( 0.06 + 1.45 * glint ), uLitRain );
        vColor = uColor * ( 0.78 + 0.65 * forward ) + uKeyColor * direct;
        // Project the falling axis, including the change in clip W along it. Bound the far endpoint
        // in pixels even for a drop moving toward the lens, then extrude perpendicular in view XY.
        vec3 axis = mat3( viewMatrix ) * dir;
        float dw = -axis.z * ( 1.0 - uOrtho );
        vec2 slope = axis.xy - mv.xy * ( dw / head.w );
        float span = max( length( slope ), 1e-5 );
        float pix = uPixelWorld * head.w;
        float len = max( uLength, pix * ( uOrtho > 0.5 ? 9.0 : 12.0 ) ) * ( 0.45 + aSeed.w * 1.1 );
        len = min( len, 30.0 * pix / max( 1e-5, span - 30.0 * uPixelWorld * dw ) );
        float along = position.y * len;
        mv.xyz += axis * along;
        float unit = uPixelWorld * ( head.w + dw * along );
        float halfWidth = min( 1.15 * unit, max( unit * mix( 0.9, 0.8, uOrtho ), 0.004 ) );
        mv.xy += vec2( -slope.y, slope.x ) / span * halfWidth * position.x;
        vFade = fade * smoothstep( ground, ground + 0.6, p.y + dir.y * along );
        vQ = position.xy;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */`
      uniform float uOpacity;
      varying vec2 vQ; varying float vFade; varying vec3 vColor;
      void main() {
        float a = ( 1.0 - abs( vQ.x ) ) * smoothstep( 0.0, 0.25, vQ.y ) * ( 1.0 - smoothstep( 0.55, 1.0, vQ.y ) );
        gl_FragColor = vec4( vColor, a * uOpacity * vFade );
      }`,
    // Billboards are built from view-dependent axes, so either winding can face the camera.
    // Single pass: three draws transparent double-sided materials twice (back faces, then front) and flags the
    // material for a program check each time; one-facing billboards and flat decals render identically in one.
    transparent: true, depthWrite: false, fog: false, side: THREE.DoubleSide, forceSinglePass: true,
  }));
  const rain = new THREE.Mesh(rainGeometry, rainMaterial);
  rain.frustumCulled = false;
  rain.renderOrder = 8;
  rain.name = 'rain';
  group.add(rain);

  // --- Splash rings
  const splashGeometry = owner.own(quad());
  const splashSeeds = new Float32Array(SPLASH_MAX.high * 4);
  for (let i = 0; i < splashSeeds.length; i++) splashSeeds[i] = random();
  splashGeometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(splashSeeds, 4));
  splashGeometry.instanceCount = 0;
  const splashUniforms = {
    uTime: uniforms.uTime, uHeight: uniforms.uHeight, uHeightHalf: uniforms.uHeightHalf, uOrigin: uniforms.uOrigin,
    uBoxCenter: rainUniforms.uBoxCenter, uBoxSize: rainUniforms.uBoxSize, uColor: rainUniforms.uColor, uOpacity: new ScalarUniform(0),
    uLitRain: litRain, uWet: uniforms.uWet,
    uPixelWorld: rainUniforms.uPixelWorld, uSpeck: { value: 1 },
  };
  const splashMaterial = owner.own(new THREE.ShaderMaterial({
    uniforms: splashUniforms,
    vertexShader: /* glsl */`
      attribute vec4 aSeed;
      uniform float uTime; uniform vec3 uBoxCenter; uniform vec3 uBoxSize; uniform float uPixelWorld; uniform float uSpeck;
      varying vec2 vQ; varying float vAge, vPhase, vWet;
      ${HEIGHT_GLSL}
      uniform float uWet;
      float h1( float n ) { return fract( sin( n ) * 43758.5453 ); }
      void main() {
        float period = 0.45 + aSeed.w * 0.3;
        float cycle = floor( uTime / period + aSeed.z );
        vAge = fract( uTime / period + aSeed.z );
        vec2 xz = uBoxCenter.xz + ( vec2( h1( cycle * 1.7 + aSeed.x * 91.0 ), h1( cycle * 2.3 + aSeed.y * 57.0 ) ) - 0.5 ) * uBoxSize.xz * 0.8;
        float ground = groundAt( xz );
        float y = max( ground, ${WATER_LEVEL.toFixed(2)} ) + 0.03;
        vWet = max( uWet, 1.0 - smoothstep( 0.0, 0.15, ground - ${WATER_LEVEL.toFixed(2)} ) );
        float r = mix( 0.04 + vAge * 0.12, max( 0.05, uPixelWorld * 1.6 ), uSpeck );
        vQ = vec2( position.x, position.y * 2.0 - 1.0 );
        vPhase = 6.2831853 * fract( aSeed.x + cycle * 0.618 );
        vec3 world = vec3( xz.x + position.x * r, y, xz.y + ( position.y * 2.0 - 1.0 ) * r );
        gl_Position = projectionMatrix * viewMatrix * vec4( world, 1.0 );
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uColor; uniform float uOpacity; uniform float uSpeck;
      varying vec2 vQ; varying float vAge, vPhase, vWet;
      uniform float uLitRain;
      void main() {
        float d = length( vQ );
        // Close: a thin, quickly fading ring plus a splash crown. Strategy view: a soft speck (rings read as glyphs).
        float ring = 0.0;
        if ( uSpeck < 0.5 && d > 0.55 && d < 1.0 ) {
          float angle = atan( vQ.y, vQ.x );
          float rim = sin( 7.0 * angle + vPhase ) + 0.6 * sin( 11.0 * angle - vPhase );
          // Shift the contour itself, with a seeded long axis and smaller lobes.
          float wave = 0.052 * cos( 2.0 * angle + vPhase ) + 0.022 * rim;
          float r = d + uLitRain * ( 0.10 + wave * ( 1.0 - 0.4 * vAge ) );
          ring = smoothstep( 0.8, 0.9, r ) * ( 1.0 - smoothstep( 0.92, 1.0, r ) );
          ring *= smoothstep( -0.9, -0.15, rim ) * mix( 1.0, smoothstep( 0.1, 0.9, vWet ), uLitRain );
        }
        float core = ( 1.0 - smoothstep( 0.0, 0.45, d ) ) * ( 1.0 - smoothstep( 0.0, 0.3, vAge ) );
        gl_FragColor = vec4( uColor, ( ring * 0.45 + core * 0.6 ) * ( 1.0 - vAge ) * ( 1.0 - vAge ) * uOpacity );
      }`,
    // Billboards are built from view-dependent axes, so either winding can face the camera.
    transparent: true, depthWrite: false, fog: false, side: THREE.DoubleSide, forceSinglePass: true,
  }));
  const splashes = new THREE.Mesh(splashGeometry, splashMaterial);
  splashes.frustumCulled = false;
  splashes.renderOrder = 7;
  splashes.name = 'splashes';
  group.add(splashes);

  // --- Fireflies (HDR so bloom catches them)
  const fireflyCount = 700;
  const fireflyGeometry = owner.own(new THREE.BufferGeometry());
  const ff = new Float32Array(fireflyCount * 3); const ffSeed = new Float32Array(fireflyCount * 4);
  for (let i = 0; i < fireflyCount; i++) { ff[i * 3] = random(); ff[i * 3 + 1] = random(); ff[i * 3 + 2] = random(); for (let k = 0; k < 4; k++) ffSeed[i * 4 + k] = random(); }
  fireflyGeometry.setAttribute('position', new THREE.BufferAttribute(ff, 3));
  fireflyGeometry.setAttribute('aSeed', new THREE.BufferAttribute(ffSeed, 4));
  const fireflyUniforms = {
    uTime: uniforms.uTime, uHeight: uniforms.uHeight, uHeightHalf: uniforms.uHeightHalf, uOrigin: uniforms.uOrigin,
    uBoxCenter: { value: new THREE.Vector3() }, uBoxSize: { value: new THREE.Vector3(90, 1, 90) },
    uIntensity: new ScalarUniform(0), uSize: new ScalarUniform(30), uOrtho: { value: 1 }, uMap: { value: glow },
  };
  const fireflyMaterial = owner.own(new THREE.ShaderMaterial({
    uniforms: fireflyUniforms,
    vertexShader: /* glsl */`
      attribute vec4 aSeed;
      uniform float uTime; uniform vec3 uBoxCenter; uniform vec3 uBoxSize; uniform float uSize; uniform float uOrtho;
      varying float vBlink;
      ${HEIGHT_GLSL}
      void main() {
        vec2 xz = position.xz * uBoxSize.xz;
        xz += vec2( sin( uTime * 0.23 + aSeed.x * 40.0 ), cos( uTime * 0.19 + aSeed.y * 40.0 ) ) * 1.6;
        xz = uBoxCenter.xz + mod( xz - uBoxCenter.xz + uBoxSize.xz * 0.5, uBoxSize.xz ) - uBoxSize.xz * 0.5;
        float y = groundAt( xz ) + 0.35 + position.y * 2.6 + sin( uTime * 0.5 + aSeed.z * 30.0 ) * 0.35;
        vec4 mv = viewMatrix * vec4( xz.x, y, xz.y, 1.0 );
        // Each beetle flashes in its own rhythm: brief pulses with long dark gaps.
        float phase = fract( uTime * ( 0.25 + aSeed.w * 0.35 ) + aSeed.x );
        vBlink = smoothstep( 0.0, 0.08, phase ) * ( 1.0 - smoothstep( 0.1, 0.35, phase ) );
        gl_PointSize = uOrtho > 0.5 ? uSize : uSize / max( -mv.z, 1.0 );
        gl_PointSize = max( gl_PointSize * ( 0.4 + vBlink ), 1.0 );
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */`
      uniform sampler2D uMap; uniform float uIntensity; varying float vBlink;
      void main() {
        float a = texture2D( uMap, gl_PointCoord ).a;
        // Kept below the tone-mapper's shoulder so they stay yellow-green instead of clipping to white.
        gl_FragColor = vec4( vec3( 0.9, 1.5, 0.25 ) * a * vBlink * uIntensity, 1.0 );
      }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
  }));
  const fireflies = new THREE.Points(fireflyGeometry, fireflyMaterial);
  fireflies.frustumCulled = false;
  fireflies.name = 'fireflies';
  group.add(fireflies);

  // --- Sun shafts through canopy gaps
  const shaftGeometry = owner.own(quad());
  const sites = shaftSites.length ? shaftSites : [new THREE.Vector3()];
  const SHAFT_CAP = Math.max(sites.length, 1024);
  const shaftData = new Float32Array(SHAFT_CAP * 4);
  sites.forEach((s, i) => shaftData.set([s.x, s.z, 0.6 + random() * 1.8, random()], i * 4));
  const shaftAttr = new THREE.InstancedBufferAttribute(shaftData, 4);
  shaftGeometry.setAttribute('aSite', shaftAttr);
  shaftGeometry.instanceCount = sites.length;
  const shaftUniforms = {
    uTime: uniforms.uTime, uHeight: uniforms.uHeight, uHeightHalf: uniforms.uHeightHalf, uOrigin: uniforms.uOrigin,
    uKeyDir: uniforms.uKeyDir, uKeyColor: uniforms.uKeyColor, uIntensity: new ScalarUniform(0), uOrtho: { value: 1 }, uViewDir: rainUniforms.uViewDir,
  };
  const shaftMaterial = owner.own(new THREE.ShaderMaterial({
    uniforms: shaftUniforms,
    vertexShader: /* glsl */`
      attribute vec4 aSite;
      uniform float uTime; uniform vec3 uKeyDir; uniform float uOrtho; uniform vec3 uViewDir;
      varying vec2 vQ; varying float vFlicker; varying float vDepth;
      ${HEIGHT_GLSL}
      void main() {
        vec3 base = vec3( aSite.x, max( groundAt( aSite.xy ), ${WATER_LEVEL.toFixed(2)} ) - 0.15, aSite.y );
        vec3 axis = normalize( uKeyDir );
        float len = 17.0 / max( axis.y, 0.3 );
        vec3 mid = base + axis * len * 0.5;
        vec3 view = uOrtho > 0.5 ? uViewDir : normalize( mid - cameraPosition );
        vec3 side = normalize( cross( axis, view ) );
        float width = aSite.z * ( 1.0 + position.y * 0.6 );
        vec3 world = base + axis * position.y * len + side * position.x * width;
        vQ = position.xy;
        vec2 edge = abs( aSite.xy - uOrigin );
        float support = smoothstep( 0.0, 12.0, uHeightHalf - max( edge.x, edge.y ) );
        vFlicker = support * ( 0.65 + 0.35 * sin( uTime * 0.37 + aSite.w * 40.0 ) * sin( uTime * 0.23 + aSite.w * 17.0 ) );
        vec4 mv = viewMatrix * vec4( world, 1.0 );
        vDepth = - mv.z; // affine in the quad, so the interpolated view depth is exact per fragment
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uKeyColor; uniform float uIntensity; uniform float uOrtho;
      varying vec2 vQ; varying float vFlicker; varying float vDepth;
      void main() {
        float across = 1.0 - vQ.x * vQ.x;
        float a = across * across * smoothstep( 0.0, 0.28, vQ.y ) * ( 1.0 - smoothstep( 0.45, 1.0, vQ.y ) );
        // Perspective: a shaft is the sunlit share of the haze's airlight, so it follows the fog's exp² build-up with
        // view depth from the same start. A flat add let shafts between the camera and the followed party veil it:
        // dark fur in canopy shade reflects less than one shaft added (pale "clay" chimps in a beige haze).
        float d = max( vDepth - ${HAZE_START_PERSPECTIVE.toFixed(1)}, 0.0 ) / ${SHAFT_REACH.toFixed(1)};
        a *= uOrtho > 0.5 ? 1.0 : 1.0 - exp( - d * d );
        if ( a < 0.002 ) discard; // near-camera quads can fill the screen: skip their blends
        gl_FragColor = vec4( uKeyColor * a * vFlicker * uIntensity, 1.0 );
      }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false, forceSinglePass: true,
  }));
  const shafts = new THREE.Mesh(shaftGeometry, shaftMaterial);
  shafts.frustumCulled = false;
  shafts.renderOrder = 6;
  shafts.name = 'sun-shafts';
  group.add(shafts);

  const viewDir = new THREE.Vector3();
  let shaftTarget = 1, shaftWeight = 1;
  return {
    group,
    setLitRain(on, light) { litRain.value = on ? 1 : 0; lighting = light; },
    suppressShafts(on) { shaftTarget = on ? 0 : 1; },
    setShafts(next) {
      const n = Math.min(SHAFT_CAP, next.length);
      for (let i = 0; i < n; i++) {
        // Width and flicker phase hashed from the site, so a site keeps its shaft across windows.
        const h = Math.abs(Math.sin(next[i].x * 12.9898 + next[i].z * 78.233) * 43758.5453) % 1;
        const offset = i * 4;
        shaftData[offset] = next[i].x;
        shaftData[offset + 1] = next[i].z;
        shaftData[offset + 2] = 0.6 + h * 1.8;
        shaftData[offset + 3] = (h * 7.13) % 1;
      }
      shaftGeometry.instanceCount = Math.max(1, n);
      shaftAttr.needsUpdate = true;
    },
    update(frame) {
      const env = frame.env;
      const ortho = (frame.camera as THREE.OrthographicCamera).isOrthographicCamera ? 1 : 0;
      frame.camera.getWorldDirection(viewDir);
      rainUniforms.uViewDir.value.copy(viewDir);
      rainUniforms.uOrtho.value = ortho;
      rainUniforms.uPixelWorld.value = frame.pixelWorld;
      // Cloud shadows drift with the wind; strongest under broken cloud, uniform under overcast.
      const broken = THREE.MathUtils.smoothstep(env.cloud, 0.12, 0.45) * (1 - THREE.MathUtils.smoothstep(env.cloud, 0.8, 1.0));
      const cloudAmount = broken * 0.55 * env.daylight;
      if (uniforms.uCloudAmt.value !== cloudAmount) uniforms.uCloudAmt.value = cloudAmount;
      uniforms.uCloudOffset.value.x += env.windDir.x * (0.3 + env.wind) * frame.dt * 0.0035;
      uniforms.uCloudOffset.value.y += env.windDir.y * (0.3 + env.wind) * frame.dt * 0.0035;

      const vfx = frame.weatherLayer;
      // Rain box: wide around the strategy target, tight around the perspective camera.
      const center = rainUniforms.uBoxCenter.value;
      if (ortho) { center.copy(frame.target); rainUniforms.uBoxSize.value.set(150, 46, 150); }
      else { center.copy(frame.camera.position).addScaledVector(viewDir, 14); rainUniforms.uBoxSize.value.set(56, 30, 56); }
      rainUniforms.uWindVec.value.set(env.windDir.x, 0, env.windDir.y).multiplyScalar(1 + env.wind * 6);
      const rainAmount = vfx ? env.rain : 0;
      // The strategy box is ~12× the volume of the close box; fewer, fainter streaks keep the forest legible.
      rainGeometry.instanceCount = Math.floor(RAIN_MAX[frame.quality] * Math.min(1, rainAmount * 1.2) * (ortho ? 0.6 : 1));
      rain.visible = rainGeometry.instanceCount > 0;
      const sky = rainUniforms.uColor.value;
      const daylight = 0.25 + env.daylight * 0.75;
      if (litRain.value) {
        // Cool skylight in heavy cloud, with the key glint evaluated per drop.
        const storm = env.cloud * rainAmount;
        sky.setRGB(0.66 - 0.22 * storm, 0.72 - 0.15 * storm, 0.78 - 0.06 * storm);
        if (lighting) sky.lerp(lighting.hemi.color, 0.25);
        sky.multiplyScalar(daylight);
        const flashColor = lighting?.flash.color ?? defaultFlash;
        sky.r += flashColor.r * env.flash * 2;
        sky.g += flashColor.g * env.flash * 2;
        sky.b += flashColor.b * env.flash * 2;
      } else sky.setRGB(0.66, 0.72, 0.78).multiplyScalar(daylight + env.flash * 2);
      rainUniforms.uOpacity.value = 0.3;
      splashGeometry.instanceCount = Math.floor(SPLASH_MAX[frame.quality] * Math.min(1, rainAmount * 1.3));
      splashes.visible = splashGeometry.instanceCount > 0;
      splashUniforms.uOpacity.value = ortho ? 0.35 : 0.32;
      splashUniforms.uSpeck.value = ortho;

      // Fireflies: only on dry, dark nights; they fade in over dusk.
      const flyLevel = vfx ? env.night * (1 - Math.min(1, env.rain * 2.5)) : 0;
      fireflyUniforms.uIntensity.value = flyLevel;
      fireflies.visible = flyLevel > 0.01;
      fireflyUniforms.uOrtho.value = ortho;
      fireflyUniforms.uBoxCenter.value.copy(frame.target);
      fireflyUniforms.uBoxSize.value.set(ortho ? 170 : 90, 1, ortho ? 170 : 90);
      // Ortho: ~0.4 m glow in world units (a few pixels at default zoom); perspective: attenuated by depth.
      fireflyUniforms.uSize.value = ortho ? Math.min(6, 0.22 / Math.max(frame.pixelWorld, 0.005)) : 40;

      // Shafts need direct sun, a humid haze to scatter in, and read best when the sun is low.
      const sunUp = THREE.MathUtils.smoothstep(env.sunAltitude, 0.05, 0.25);
      const lowSun = 1 - THREE.MathUtils.smoothstep(env.sunAltitude, 0.5, 1.2) * 0.6;
      const haze = 0.35 + env.humidity * 0.35 + Math.max(0, 1 - Math.abs(env.hour - 7.5) / 2.5) * 0.5;
      shaftWeight = THREE.MathUtils.damp(shaftWeight, shaftTarget, 12, Math.max(0, frame.dt));
      if (Math.abs(shaftWeight - shaftTarget) < 0.001) shaftWeight = shaftTarget;
      const shaftLevel = vfx && frame.quality !== 'low' ? shaftWeight * sunUp * lowSun * haze * Math.pow(1 - env.cloud, 1.5) * (1 - env.rain) : 0;
      shaftUniforms.uIntensity.value = shaftLevel * (ortho ? 0.05 : 0.09);
      shaftUniforms.uOrtho.value = ortho;
      shafts.visible = shaftLevel > 0.01;
    },
  };
}
