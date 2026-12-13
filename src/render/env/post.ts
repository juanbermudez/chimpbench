import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { FXAAPass } from 'three/addons/postprocessing/FXAAPass.js';
import { CopyShader } from 'three/addons/shaders/CopyShader.js';
import type { Quality } from '../../types';
import { BLOOM_THRESHOLD, HAZE_START_PERSPECTIVE, type EnvFrame, type EnvState } from './shared';
import { ScalarUniform, type SkyRig } from './sky';
import { MAX_TARGETS, type KeepCandidate } from './occluders';
import { SHAFT_REACH, TERRAIN_MIST_GLSL } from './weather';
import { easuConstants, SMOOTH_RATIO } from './output';

const RECEIVER_GLSL = /* glsl */`
  uniform highp sampler2D tDepth;
  uniform float uNear, uFar, uOrtho;
  float viewZ(float d) {
    return uOrtho > 0.5 ? mix(uNear, uFar, d) : uNear * uFar / mix(uFar, uNear, d);
  }
  float tolerance(float z) { return max(0.025, 0.003 * z); }
  bool insideRect(vec2 p, vec4 b) {
    return all(greaterThanEqual(p, b.xy)) && all(lessThan(p, b.zw));
  }
  bool inBounds(ivec2 p, ivec2 size) {
    return all(greaterThanEqual(p, ivec2(0))) && all(lessThan(p, size));
  }`;

const CONTACT_FRAGMENT = /* glsl */`
  ${RECEIVER_GLSL}
  uniform mat4 uProj, uInvProj, uViewToShadow;
  uniform highp sampler2DShadow tKeyShadow;
  uniform float uHasShadow, uShadowBias, uNormalBias;
  uniform vec3 uLightV;
  uniform int uCount;
  const int N = ${MAX_TARGETS};
  uniform vec4 uRect[N];
  uniform vec2 uRange[N];

  vec3 positionAt(ivec2 p, float d) {
    vec2 uv = (vec2(p) + 0.5) / vec2(textureSize(tDepth, 0));
    vec4 q = uInvProj * vec4(uv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
    return q.xyz / q.w;
  }
  float neighbor(ivec2 p, float z, out float depth) {
    depth = 1.0;
    if (!inBounds(p, textureSize(tDepth, 0))) return 1e6;
    depth = texelFetch(tDepth, p, 0).r;
    return depth >= 1.0 ? 1e6 : abs(viewZ(depth) - z);
  }
  bool tangentAt(ivec2 p, vec3 P, float z, ivec2 axis, out vec3 tangent) {
    float a, b;
    float ea = neighbor(p - axis, z, a), eb = neighbor(p + axis, z, b);
    if (min(ea, eb) > tolerance(z)) return false;
    tangent = ea < eb ? P - positionAt(p - axis, a) : positionAt(p + axis, b) - P;
    return true;
  }
  bool supportAt(ivec2 b, float z, ivec2 p) {
    float d;
    return any(notEqual(b, p)) && neighbor(b, z, d) <= tolerance(z);
  }
  bool supported(ivec2 b, float z, ivec2 p) {
    ivec2 x = ivec2(1, 0), y = ivec2(0, 1);
    return (supportAt(b-x, z, p) || supportAt(b+x, z, p))
        && (supportAt(b-y, z, p) || supportAt(b+y, z, p));
  }
  float subjectCoverage(vec2 xy, float z) {
    float coverage = 0.0;
    for (int k = 0; k < N; ++k) {
      if (k >= uCount) break;
      vec4 r = uRect[k];
      if (!insideRect(xy, r) || z < uRange[k].x || z > uRange[k].y) continue;
      vec2 margin = min(xy-r.xy, r.zw-xy);
      coverage = max(coverage, smoothstep(0.0, 2.0, min(margin.x, margin.y)));
    }
    return coverage;
  }
  float sunlight(vec3 P, vec3 normal) {
    if (uHasShadow == 0.0) return 1.0;
    vec4 q = uViewToShadow * vec4(P + normal * uNormalBias, 1.0);
    vec3 uvz = q.xyz / q.w;
    uvz.z += uShadowBias;
    if (any(lessThan(uvz, vec3(0.0))) || any(greaterThan(uvz, vec3(1.0)))) return 1.0;
    return textureLod(tKeyShadow, uvz, 0.0);
  }
  float traceContact(ivec2 p, vec3 P, vec3 normal, ivec2 size) {
    vec4 C = uProj * vec4(P, 1.0), D = uProj * vec4(uLightV, 0.0);
    vec4 endPoint = C + 0.30 * D;
    if (endPoint.w > 0.0 && length((endPoint.xy/endPoint.w - C.xy/C.w) * 0.5 * vec2(size)) < 1.0) return 0.0;
    ivec2 previous = p;
    for (int i = 0; i < 16; ++i) {
      float t = 0.01 + 0.29 * (float(i) / 15.0);
      vec4 c = C + t * D;
      if (c.w <= 0.0 || any(greaterThan(abs(c.xyz), vec3(c.w)))) break;
      ivec2 b = ivec2(floor((0.5 + 0.5 * c.xy/c.w) * vec2(size)));
      if (!inBounds(b, size)) break;
      if (all(equal(b, previous))) continue;
      previous = b;
      float db = texelFetch(tDepth, b, 0).r;
      if (db >= 1.0) continue;
      float zb = viewZ(db);
      float delta = -(P.z + t*uLightV.z) - zb;
      if (delta <= 0.005 || delta >= 0.040) continue;
      vec3 v = positionAt(b, db) - P;
      float along = dot(v, uLightV);
      if (along < 0.01 || along > 0.30 || dot(v, v) > 0.09) continue;
      float scale = uOrtho > 0.5 ? 1.0 : zb;
      vec2 pitch = 2.0 * scale / (vec2(size) * abs(vec2(uProj[0][0], uProj[1][1])));
      float radius = min(0.040, 0.010 + length(pitch));
      if (length(v - along*uLightV) > radius || dot(normal, v) <= 0.005) continue;
      if (!supported(b, zb, p)) continue;
      return (1.0 - smoothstep(0.22, 0.30, length(v))) * (1.0 - smoothstep(0.030, 0.040, delta));
    }
    return 0.0;
  }
  void main() {
    gl_FragColor = vec4(0.0);
    ivec2 p = 2 * ivec2(gl_FragCoord.xy), size = textureSize(tDepth, 0);
    if (!inBounds(p, size)) return;
    float d = texelFetch(tDepth, p, 0).r;
    if (d >= 1.0) return;
    float z = viewZ(d);
    if (z >= 18.0) return;
    float coverage = subjectCoverage(gl_FragCoord.xy, z);
    if (coverage <= 0.0) return;
    vec3 P = positionAt(p, d), dx, dy;
    if (!tangentAt(p, P, z, ivec2(1,0), dx) || !tangentAt(p, P, z, ivec2(0,1), dy)) return;
    vec3 normal = cross(dx, dy);
    if (dot(normal, normal) < 1e-20) return;
    normal = normalize(normal);
    if (dot(normal, P) > 0.0) normal = -normal;
    if (dot(normal, uLightV) <= 0.0) return;
    float lit = sunlight(P, normal);
    float hit = lit > 0.0 ? traceContact(p, P, normal, size) * lit : 0.0;
    gl_FragColor = vec4(hit * coverage * (1.0 - smoothstep(12.0, 18.0, z)), z, 1.0, 0.0);
  }`;

const COPY_FRAGMENT = /* glsl */`
  ${RECEIVER_GLSL}
  uniform highp sampler2D tDiffuse, tContact, tAO;
  uniform float uAoGain, uContactGain;
  uniform vec4 uBounds;
  varying vec2 vUv;
  void main() {
    vec4 src = texture2D(tDiffuse, vUv);
    if (uAoGain > 0.0) src.rgb *= mix(vec3(1.0), texture2D(tAO, vUv).rgb, uAoGain);
    gl_FragColor = src;
    if (uContactGain <= 0.0 || !insideRect(floor(gl_FragCoord.xy * 0.5), uBounds)) return;
    ivec2 p = ivec2(gl_FragCoord.xy);
    if (!inBounds(p, textureSize(tDepth, 0))) return;
    float d = texelFetch(tDepth, p, 0).r;
    if (d >= 1.0) return;
    float z = viewZ(d);
    if (z >= 18.0) return;
    vec2 q = vec2(p) * 0.5, a = fract(q);
    ivec2 base = ivec2(floor(q));
    float sum = 0.0, weight = 0.0, eps = tolerance(z);
    for (int i = 0; i < 4; ++i) {
      ivec2 offset = ivec2(i%2, i/2), h = base + offset;
      if (!insideRect(vec2(h), uBounds) || !inBounds(h, textureSize(tContact, 0))) continue;
      vec3 tap = texelFetch(tContact, h, 0).rgb;
      float error = abs(tap.g - z);
      if (tap.b < 0.5 || error >= eps) continue;
      vec2 factors = mix(1.0-a, a, vec2(offset));
      float w = factors.x * factors.y * (1.0 - smoothstep(0.0, eps, error));
      sum += w * tap.r;
      weight += w;
    }
    if (weight > 0.0) gl_FragColor.rgb = src.rgb * (1.0 - uContactGain * clamp(sum/weight, 0.0, 1.0));
  }`;

// Two Henyey-Greenstein lobes, each normalized: a broad forward lobe for the
// lit air and a tight one so sunlit canopy breaks glow around the disc.
export const SHAFT_PHASE = { broad: 0.58, tight: 0.82, tightWeight: 0.25 } as const;
/** Extinction (1/m at unit density) along the eye ray: dense valley air veils the shafts behind it. Design assumption. */
export const SHAFT_EXTINCTION = 0.008;
/** Grade gain for the resolved shafts at full ray weight. Design assumption (stylization). */
export const SHAFT_GAIN = 0.07;

const SHAFT_FRAGMENT = /* glsl */`
  ${RECEIVER_GLSL}
  ${TERRAIN_MIST_GLSL}
  varying vec2 vUv;
  uniform highp sampler2DShadow tKeyShadow;
  uniform mat4 uInvProj, uViewToShadow, uViewToWorld;
  uniform vec3 uLightV;
  uniform int uTaps;
  uniform float uJitter;
  float phaseHG(float cosine, float g) {
    float d = 1.0 + g*g - 2.0*g*cosine;
    return (1.0 - g*g) * 0.07957747155 * inversesqrt(d) / d; // 1 / (4 pi)
  }
  float phase(float cosine) {
    return mix(phaseHG(cosine, ${SHAFT_PHASE.broad.toFixed(2)}), phaseHG(cosine, ${SHAFT_PHASE.tight.toFixed(2)}), ${SHAFT_PHASE.tightWeight.toFixed(2)});
  }
  // Beyond the fitted shadow box only canopy statistics remain: air under the
  // crowns stays dim, air above them is lit.
  float canopyOpen(float h) { return mix(0.10, 0.85, smoothstep(8.0, 34.0, h)); }
  void main() {
    float z = viewZ(texture2D(tDepth, vUv).r);
    gl_FragColor = vec4(0.0, z, 0.0, 1.0);
    float start = max(uNear, ${HAZE_START_PERSPECTIVE.toFixed(1)});
    float endZ = min(z, 50.0);
    if (endZ <= start) return;
    // The ray has view Z = -1: marching in linear eye metres also works
    // at the edges of a wide or shifted lens. Directional shadows are affine.
    vec4 p = uInvProj * vec4(vUv * 2.0 - 1.0, 0.0, 1.0);
    vec3 ray = p.xyz / -p.z;
    vec3 shadowRay = mat3(uViewToShadow) * ray;
    vec3 worldRay = mat3(uViewToWorld) * ray;
    float inv = 1.0 / float(uTaps);
    float dt = (endZ - start) * inv * length(ray);
    // Interleaved gradient noise, rotated each frame for the temporal resolve.
    float jitter = fract(uJitter + 52.9829189 * fract(dot(floor(gl_FragCoord.xy), vec2(0.06711056, 0.00583715))));
    float sum = 0.0, depth = 0.0;
    for (int i = 0; i < 12; ++i) {
      if (i >= uTaps) break;
      float t = mix(start, endZ, (float(i) + jitter) * inv);
      vec2 air = terrainAir(uViewToWorld[3].xyz + worldRay * t);
      vec3 q = uViewToShadow[3].xyz + shadowRay * t;
      vec3 margin = min(q, 1.0 - q);
      float edge = min(margin.x, min(margin.y, margin.z));
      float lit = canopyOpen(air.y);
      if (edge > 0.0) {
        // Sharpen the PCF penumbra so shadowed cavities stay dark between clean shafts.
        float shadowLit = smoothstep(0.08, 0.92, textureLod(tKeyShadow, q, 0.0));
        lit = mix(lit, shadowLit, smoothstep(0.0, 0.035, edge));
      }
      float transmit = exp(-depth);
      depth += ${SHAFT_EXTINCTION.toFixed(3)} * air.x * dt;
      sum += lit * air.x * transmit;
    }
    gl_FragColor.r = sum * inv * phase(dot(normalize(ray), uLightV));
  }`;

// Reprojected quarter-resolution history. Depth-consistent 3x3 neighbourhood
// clamping bounds the history; bilinear history taps are rejected by relative
// depth against the reprojected point (disocclusion) or when off screen.
export const SHAFT_FEEDBACK = 0.88;
const SHAFT_RESOLVE_FRAGMENT = /* glsl */`
  varying vec2 vUv;
  uniform highp sampler2D tCurrent, tHistory;
  uniform mat4 uInvProj, uReproject;
  uniform float uHistoryValid, uFeedback;
  float related(float a, float b, float lo, float hi) {
    return 1.0 - smoothstep(lo, hi, abs(a - b) / max(0.01, min(a, b)));
  }
  void main() {
    ivec2 size = textureSize(tCurrent, 0), p = ivec2(gl_FragCoord.xy);
    vec2 c = texelFetch(tCurrent, clamp(p, ivec2(0), size - 1), 0).rg;
    gl_FragColor = vec4(c, 0.0, 1.0);
    if (uHistoryValid < 0.5) return;
    float z = c.g, lo = c.r, hi = c.r, mean = 0.0, count = 0.0;
    for (int k = 0; k < 9; ++k) {
      vec2 tap = texelFetch(tCurrent, clamp(p + ivec2(k % 3 - 1, k / 3 - 1), ivec2(0), size - 1), 0).rg;
      if (related(tap.g, z, 0.05, 0.10) <= 0.0) continue;
      lo = min(lo, tap.r); hi = max(hi, tap.r);
      mean += tap.r; count += 1.0;
    }
    // Keep a small band around the local mean so a converged value survives
    // the per-frame stipple of the current march.
    float band = 0.15 * mean / max(count, 1.0);
    vec4 v = uInvProj * vec4(vUv * 2.0 - 1.0, 0.0, 1.0);
    vec4 prev = uReproject * vec4(v.xyz / -v.z * z, 1.0);
    if (prev.w <= 0.0) return;
    vec2 uv = prev.xy / prev.w * 0.5 + 0.5;
    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return;
    vec2 q = uv * vec2(size) - 0.5, f = fract(q);
    ivec2 base = ivec2(floor(q));
    float sum = 0.0, weights = 0.0;
    for (int i = 0; i < 4; ++i) {
      ivec2 offset = ivec2(i % 2, i / 2);
      vec2 tap = texelFetch(tHistory, clamp(base + offset, ivec2(0), size - 1), 0).rg;
      vec2 factors = mix(1.0 - f, f, vec2(offset));
      float w = factors.x * factors.y * related(tap.g, prev.w, 0.02, 0.06);
      sum += w * tap.r;
      weights += w;
    }
    if (weights < 0.2) return;
    float history = clamp(sum / weights, lo - band, hi + band);
    gl_FragColor.r = mix(c.r, history, uFeedback * min(1.0, weights));
  }`;

type SolarLight = Readonly<Pick<SkyRig, 'sunIntensity' | 'sunColor' | 'wetDay'> & Partial<Pick<SkyRig, 'key' | 'keySource' | 'terrain'>>>;
type RayTaps = 8 | 10 | 12 | 24 | 32;
type TemporalReason = 'first' | 'cut' | 'camera' | 'mode' | 'swap' | 'quality' | 'size' | 'motion' | 'inactive' | 'manual';
/** A camera that moves farther than this (m) or turns more than CUT_COS in one frame starts a new shaft history. */
const CUT_METRES = 1.5, CUT_COS = Math.cos(THREE.MathUtils.degToRad(8));
type Destination = [THREE.Material, THREE.WebGLRenderTarget | null];

function perspective(camera: THREE.Camera): camera is THREE.PerspectiveCamera {
  return 'isPerspectiveCamera' in camera && camera.isPerspectiveCamera === true;
}

function orthographic(camera: THREE.Camera): camera is THREE.OrthographicCamera {
  return 'isOrthographicCamera' in camera && camera.isOrthographicCamera === true;
}

function fieldTarget(format: THREE.PixelFormat, type: THREE.TextureDataType = THREE.HalfFloatType, filter: THREE.MagnificationTextureFilter = THREE.LinearFilter) {
  return new THREE.WebGLRenderTarget(1, 1, {
    type, format, minFilter: filter, magFilter: filter, samples: 0,
    depthBuffer: false, stencilBuffer: false, generateMipmaps: false, colorSpace: THREE.NoColorSpace,
  });
}

const rayFormats = new WeakMap<WebGLRenderingContext, THREE.PixelFormat>();

function rayFormat(renderer: THREE.WebGLRenderer) {
  const gl = renderer.getContext();
  const cached = rayFormats.get(gl);
  if (cached !== undefined) return cached;
  const previous = renderer.getRenderTarget(), face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
  for (const format of [THREE.RGFormat, THREE.RGBAFormat] as const) {
    const probe = fieldTarget(format);
    probe.setSize(2, 1);
    try {
      renderer.setRenderTarget(probe);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
        rayFormats.set(gl, format);
        return format;
      }
    } finally {
      renderer.setRenderTarget(previous, face, mip);
      probe.dispose();
    }
  }
  throw new Error('Post requires a renderable half-float HDR framebuffer');
}

function screenShader(name: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>) {
  return new THREE.ShaderMaterial({
    name, uniforms, vertexShader: CopyShader.vertexShader, fragmentShader, precision: 'highp',
    blending: THREE.NoBlending, depthTest: false, depthWrite: false,
  });
}

class SceneTargetPass extends Pass {
  readonly target = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType, samples: 4, depthTexture: new THREE.DepthTexture(1, 1, THREE.FloatType),
  });
  readonly fallbackShadow = new THREE.DepthTexture(1, 1);
  readonly contact = fieldTarget(THREE.RGBAFormat, THREE.HalfFloatType, THREE.NearestFilter);
  readonly rays: THREE.WebGLRenderTarget;
  /** Ping-pong resolved shaft history, same format and size as rays. */
  readonly history: readonly [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget];
  readonly copy: THREE.ShaderMaterial;
  readonly trace: THREE.ShaderMaterial;
  readonly shafts: THREE.ShaderMaterial;
  readonly resolve: THREE.ShaderMaterial;
  readonly temporal = { valid: false, frames: 0, resets: 0, reason: 'first' as TemporalReason };
  readonly effects: Post['effects'];
  high = true;
  invalidate = false;
  private readonly attachments: number[];
  private readonly quad: FullScreenQuad;
  private readonly aux = new FullScreenQuad();
  private readonly clip = new THREE.Vector4();
  private readonly bounds = new THREE.Vector4(0, 0, 0, 0);
  private readonly rects = new Float32Array(MAX_TARGETS * 4);
  private readonly ranges = new Float32Array(MAX_TARGETS * 2);
  private readonly count = new ScalarUniform(0);
  private readonly proj = new THREE.Matrix4();
  private readonly invProj = new THREE.Matrix4();
  private readonly ortho = new ScalarUniform(0);
  private readonly lightV = new THREE.Vector3();
  private readonly steps = new ScalarUniform(8);
  private rayTaps: RayTaps = 8;
  private readonly jitter = new ScalarUniform(0);
  private readonly historyValid = new ScalarUniform(0);
  private readonly viewProj = new THREE.Matrix4();
  private readonly prevViewProj = new THREE.Matrix4();
  private readonly reproject = new THREE.Matrix4();
  private readonly prevEye = new THREE.Vector3();
  private readonly prevLook = new THREE.Vector3();
  private readonly eye = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly prevOrigin = new THREE.Vector2(NaN, NaN);
  private prevMode = '';
  private write = 0;
  private shadow?: THREE.DirectionalLightShadow;
  private direct = 0;
  private rayWeight = 0;

  constructor(renderer: THREE.WebGLRenderer, public scene: THREE.Scene, public camera: THREE.Camera,
    private grade: GradeUniforms, output: OutputGradePass, private black: THREE.Texture, private gtao: GTAOPass) {
    super();
    const gl = renderer.getContext();
    this.attachments = [gl.COLOR_ATTACHMENT0, gl.DEPTH_ATTACHMENT];
    const format = rayFormat(renderer);
    this.rays = fieldTarget(format);
    this.history = [fieldTarget(format), fieldTarget(format)];
    this.contact.scissorTest = true;
    this.fallbackShadow.compareFunction = THREE.LessEqualCompare;
    this.fallbackShadow.needsUpdate = true;
    grade.tDepth.value = this.target.depthTexture;
    const depth = { tDepth: grade.tDepth, uNear: grade.uNear, uFar: grade.uFar, uOrtho: this.ortho };
    this.trace = screenShader('MgogoContact', CONTACT_FRAGMENT, {
      ...depth, uProj: { value: this.proj }, uInvProj: { value: this.invProj }, uLightV: { value: this.lightV },
      uCount: this.count, uRect: { value: this.rects }, uRange: { value: this.ranges },
      tKeyShadow: { value: this.fallbackShadow }, uHasShadow: new ScalarUniform(0), uViewToShadow: { value: new THREE.Matrix4() },
      uShadowBias: new ScalarUniform(0), uNormalBias: new ScalarUniform(0),
    });
    this.copy = screenShader('MgogoSceneCopy', COPY_FRAGMENT, {
      ...depth, tDiffuse: { value: this.target.texture }, tAO: { value: black }, uAoGain: new ScalarUniform(0),
      uBounds: { value: this.bounds }, tContact: { value: black }, uContactGain: new ScalarUniform(0),
    });
    this.quad = new FullScreenQuad(this.copy);
    // Share the post-draw PCF binding and transform with the contact trace.
    this.shafts = screenShader('MgogoDawnShafts', SHAFT_FRAGMENT, {
      ...depth, uTaps: this.steps, uInvProj: this.trace.uniforms.uInvProj, uLightV: this.trace.uniforms.uLightV,
      tKeyShadow: this.trace.uniforms.tKeyShadow, uViewToShadow: this.trace.uniforms.uViewToShadow,
      uViewToWorld: { value: camera.matrixWorld }, uHeight: { value: black },
      uHeightHalf: new ScalarUniform(0), uOrigin: { value: new THREE.Vector2() }, uJitter: this.jitter,
    });
    this.resolve = screenShader('MgogoShaftResolve', SHAFT_RESOLVE_FRAGMENT, {
      tCurrent: { value: this.rays.texture }, tHistory: { value: this.history[1].texture },
      uInvProj: this.trace.uniforms.uInvProj, uReproject: { value: this.reproject },
      uHistoryValid: this.historyValid, uFeedback: new ScalarUniform(SHAFT_FEEDBACK),
    });
    const pass = this;
    this.effects = {
      contact: true, rays: true, temporal: true,
      // Preserve the harness's 24/32 presets as standard/fine march quality.
      get taps() { return pass.rayTaps; },
      set taps(value: RayTaps) {
        if (value !== 8 && value !== 10 && value !== 12 && value !== 24 && value !== 32) throw new RangeError('Invalid shaft step count');
        pass.rayTaps = value;
        pass.steps.value = value === 24 ? 10 : value === 32 ? 12 : value;
      },
      get contactActive() { return this.contact && pass.high && pass.direct > 0 && pass.count.value > 0; },
      get raysActive() {
        return this.rays && pass.high && output.enabled && pass.rayWeight > 0
          && pass.shadow?.map?.depthTexture?.compareFunction === THREE.LessEqualCompare;
      },
    };
  }

  setSize(width: number, height: number) {
    if (this.target.width === width && this.target.height === height) return;
    this.target.setSize(width, height);
    this.gtao.setSize(Math.round(width / 2), Math.round(height / 2));
    this.contact.setSize(Math.ceil(width / 2), Math.ceil(height / 2));
    this.rays.setSize(Math.ceil(width / 4), Math.ceil(height / 4));
    for (const target of this.history) target.setSize(Math.ceil(width / 4), Math.ceil(height / 4));
    this.resetLight();
    this.resetTemporal('size');
  }

  /** Start a new shaft history on the next ray frame. */
  resetTemporal(reason: TemporalReason) {
    if (this.temporal.valid) this.temporal.resets++;
    this.temporal.valid = false;
    this.temporal.reason = reason;
  }

  private clearSubjects() {
    this.count.value = 0;
    this.bounds.set(0, 0, 0, 0);
    this.contact.scissor.set(0, 0, 0, 0);
  }

  resetLight() {
    this.clearSubjects();
    this.direct = this.rayWeight = 0;
    this.grade.uWetDay.value = 0;
    this.shadow = undefined;
  }

  updateProjection() {
    const cam = this.camera;
    if (!perspective(cam) && !orthographic(cam)) return;
    this.grade.uNear.value = cam.near;
    this.grade.uFar.value = cam.far;
    this.ortho.value = orthographic(cam) ? 1 : 0;
    this.proj.copy(cam.projectionMatrix);
    this.invProj.copy(cam.projectionMatrixInverse);
  }

  setSunRays(frame: Readonly<EnvFrame>, light: SolarLight, reducedMotion: boolean) {
    this.resetLight();
    this.updateProjection();
    if (frame.mode !== this.prevMode) {
      this.prevMode = frame.mode;
      this.resetTemporal('mode');
    }
    const origin = light.terrain?.uOrigin.value;
    if (origin && !origin.equals(this.prevOrigin)) {
      this.prevOrigin.copy(origin);
      this.resetTemporal('swap');
    }
    if (reducedMotion) this.resetTemporal('motion');
    if (frame.camera !== this.camera || !perspective(this.camera)) return;
    this.grade.uWetDay.value = light.wetDay;
    if (frame.mode !== 'close' && frame.mode !== 'cinematic') return;
    const { env } = frame;
    const step = THREE.MathUtils.smoothstep;
    const sun = env.daylight * (1 - env.night) * step(env.sunDir.y, 0.02, 0.15) * step(light.sunIntensity, 0.15, 0.90);
    if (!(sun > 0)) return;
    this.lightV.copy(env.sunDir).transformDirection(this.camera.matrixWorldInverse);
    this.shadow = light.key?.shadow;
    // Contact darkening follows the same eased visibility as the key's shadow map.
    this.direct = sun * (this.shadow?.intensity ?? 1) * (1 - step(env.cloud, 0.70, 0.92)) * (1 - step(env.rain, 0.30, 0.80));
    // A first-frame map can be created after the depth-resolve decision.
    // Wait for a valid comparison map before asking for the depth and weather switch.
    if (!frame.weatherLayer || reducedMotion || light.keySource === 'moon'
      || this.shadow?.map?.depthTexture?.compareFunction !== THREE.LessEqualCompare) return;
    // The disc can be above or beside the frame. Fade toward high noon and
    // back-facing views, where there is little forward scatter to resolve.
    this.rayWeight = sun * this.shadow.intensity * (1 - step(env.sunDir.y, 0.35, 0.65))
      * step(-this.lightV.z, -0.45, 0.2) * (1 - step(env.cloud, 0.55, 0.90)) * (1 - step(env.rain, 0.15, 0.70));
    if (!(this.rayWeight > 0)) return;
    const u = this.shafts.uniforms, terrain = light.terrain;
    u.uViewToWorld.value = this.camera.matrixWorld;
    const height = terrain?.uHeight.value, half = terrain?.uHeightHalf.value ?? 0;
    const valid = height instanceof THREE.DataTexture && height.image.data && half > 0
      && height.image.width === 2 * half + 1 && height.image.height === 2 * half + 1;
    u.uHeight.value = valid ? height : this.black;
    u.uHeightHalf.value = valid ? half : 0;
    if (terrain) u.uOrigin.value.copy(terrain.uOrigin.value);
    const color = light.sunColor;
    const y = Math.max(1e-4, 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b);
    this.grade.uRayColor.value.set(color.r / y, color.g / y, color.b / y);
  }

  setContactTargets(candidates: readonly KeepCandidate[], candidateCount: number, ids: readonly number[], selectedCount: number) {
    this.clearSubjects();
    if (!(this.direct > 0)) return;
    const n = Math.min(selectedCount, MAX_TARGETS, ids.length), end = Math.min(candidateCount, candidates.length);
    for (let i = 0; i < n; i++) {
      if (ids[i] < 0) continue;
      for (let j = 0; j < end; j++) {
        const candidate = candidates[j];
        if (candidate.id !== ids[i]) continue;
        if (candidate.visible) this.addSubject(candidate);
        break;
      }
    }
    const b = this.bounds;
    this.contact.scissor.set(b.x, b.y, b.z - b.x, b.w - b.y);
  }

  private addSubject(a: KeepCandidate) {
    if (!(a.r > 0) || !Number.isFinite(a.x + a.y + a.z + a.r)) return;
    const c = this.clip.set(a.x, a.y, a.z, 1).applyMatrix4(this.camera.matrixWorldInverse);
    const x = c.x, y = c.y, z = -c.z, radius = a.r + 0.30;
    c.applyMatrix4(this.proj);
    if (c.w <= 0 || Math.max(Math.abs(c.x), Math.abs(c.y), Math.abs(c.z)) > c.w) return;
    const z0 = Math.max(this.grade.uNear.value, z - radius), z1 = Math.min(this.grade.uFar.value, z + radius, 18);
    if (!(z0 < z1)) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < 8; i++) {
      c.set(x + (i & 1 ? radius : -radius), y + (i & 2 ? radius : -radius), i & 4 ? -z1 : -z0, 1).applyMatrix4(this.proj);
      const px = (0.5 + 0.5 * c.x / c.w) * this.target.width;
      const py = (0.5 + 0.5 * c.y / c.w) * this.target.height;
      minX = Math.min(minX, px); minY = Math.min(minY, py);
      maxX = Math.max(maxX, px); maxY = Math.max(maxY, py);
    }
    const left = Math.max(0, Math.floor(minX / 2) - 2), bottom = Math.max(0, Math.floor(minY / 2) - 2);
    const right = Math.min(this.contact.width, Math.ceil(maxX / 2) + 2), top = Math.min(this.contact.height, Math.ceil(maxY / 2) + 2);
    if (right <= left || top <= bottom) return;
    const k = this.count.value++;
    this.rects[4 * k] = left; this.rects[4 * k + 1] = bottom;
    this.rects[4 * k + 2] = right; this.rects[4 * k + 3] = top;
    this.ranges[2 * k] = z0; this.ranges[2 * k + 1] = z1;
    const b = this.bounds;
    if (!k) b.set(left, bottom, right, top);
    else b.set(Math.min(b.x, left), Math.min(b.y, bottom), Math.max(b.z, right), Math.max(b.w, top));
  }

  private draw(renderer: THREE.WebGLRenderer, target: THREE.WebGLRenderTarget, material: THREE.ShaderMaterial) {
    this.aux.material = material;
    renderer.setRenderTarget(target);
    this.aux.render(renderer);
  }

  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
    renderer.setRenderTarget(this.target);
    renderer.clear();
    renderer.render(this.scene, this.camera);
    if (this.invalidate && this.target.samples > 0) {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const fb = (renderer.properties.get(this.target) as { __webglMultisampledFramebuffer?: WebGLFramebuffer }).__webglMultisampledFramebuffer;
      if (fb) {
        renderer.state.bindFramebuffer(gl.FRAMEBUFFER, fb);
        gl.invalidateFramebuffer(gl.FRAMEBUFFER, this.attachments);
        renderer.state.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    }
    const gtao = this.gtao;
    if (gtao.enabled) gtao.render(renderer, writeBuffer, readBuffer, 0, false);
    this.copy.uniforms.uAoGain.value = gtao.enabled ? gtao.blendIntensity : 0;
    this.copy.uniforms.tAO.value = gtao.enabled ? gtao.pdRenderTarget.texture : this.black;
    const contact = this.effects.contactActive, rays = this.effects.raysActive;
    this.copy.uniforms.uContactGain.value = contact ? 0.25 * this.direct : 0;
    this.copy.uniforms.tContact.value = contact ? this.contact.texture : this.black;
    this.grade.uRayGain.value = rays ? SHAFT_GAIN * this.rayWeight : 0;
    this.grade.tGodrays.value = rays ? this.rays.texture : this.black;
    if (!rays) this.resetTemporal('inactive');
    if (contact || rays) {
      // The scene draw may have just created or refreshed the key's PCF map.
      const shadow = this.shadow, depth = shadow?.map?.depthTexture;
      const u = this.trace.uniforms;
      u.uHasShadow.value = 0;
      u.tKeyShadow.value = this.fallbackShadow;
      if (shadow && depth?.compareFunction === THREE.LessEqualCompare) {
        u.tKeyShadow.value = depth;
        u.uHasShadow.value = 1;
        u.uViewToShadow.value.multiplyMatrices(shadow.matrix, this.camera.matrixWorld);
        u.uShadowBias.value = shadow.bias;
        u.uNormalBias.value = shadow.normalBias;
      }
    }
    if (contact) this.draw(renderer, this.contact, this.trace);
    if (rays) this.drawShafts(renderer);
    if (this.needsSwap) {
      renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
      this.quad.render(renderer);
    }
  }

  private drawShafts(renderer: THREE.WebGLRenderer) {
    const cam = this.camera, t = this.temporal;
    this.eye.setFromMatrixPosition(cam.matrixWorld);
    this.look.set(-cam.matrixWorld.elements[8], -cam.matrixWorld.elements[9], -cam.matrixWorld.elements[10]).normalize();
    if (t.valid && (this.eye.distanceToSquared(this.prevEye) > CUT_METRES * CUT_METRES || this.look.dot(this.prevLook) < CUT_COS)) this.resetTemporal('cut');
    if (!this.effects.temporal) this.resetTemporal('manual');
    // Advance the march stipple by the golden ratio so the history integrates new offsets.
    t.frames = (t.frames + 1) % 4096;
    this.jitter.value = this.effects.temporal ? (t.frames * 0.6180339887498949) % 1 : 0;
    this.draw(renderer, this.rays, this.shafts);
    this.viewProj.multiplyMatrices(this.proj, cam.matrixWorldInverse);
    if (!this.effects.temporal) {
      this.grade.tGodrays.value = this.rays.texture;
      return;
    }
    const read = this.history[1 - this.write], write = this.history[this.write];
    this.historyValid.value = t.valid ? 1 : 0;
    this.reproject.multiplyMatrices(this.prevViewProj, cam.matrixWorld);
    this.resolve.uniforms.tHistory.value = read.texture;
    this.draw(renderer, write, this.resolve);
    this.grade.tGodrays.value = write.texture;
    this.write = 1 - this.write;
    this.prevViewProj.copy(this.viewProj);
    this.prevEye.copy(this.eye);
    this.prevLook.copy(this.look);
    t.valid = true;
  }

  dispose() {
    this.fallbackShadow.dispose();
    this.target.dispose(); this.contact.dispose(); this.rays.dispose();
    this.history[0].dispose(); this.history[1].dispose(); this.resolve.dispose();
    this.copy.dispose(); this.trace.dispose(); this.shafts.dispose();
    this.quad.dispose(); this.aux.dispose();
  }
}

function createGradeUniforms(seed: THREE.Texture, black: THREE.Texture) {
  return {
    uLift: { value: new THREE.Vector3() }, uGamma: { value: new THREE.Vector3(1, 1, 1) }, uGain: { value: new THREE.Vector3(1, 1, 1) },
    uSat: new ScalarUniform(1), uShadowTint: { value: new THREE.Vector3() }, uHighTint: { value: new THREE.Vector3() },
    uVignette: new ScalarUniform(0.25), uGrain: new ScalarUniform(0.025), uTime: new ScalarUniform(0), uFlash: new ScalarUniform(0),
    // 1 when this pass writes the final image; with FSR upscaling, vignette and grain move after RCAS (at native size).
    uFinal: new ScalarUniform(1),
    // Depth of field (G4, cinematic): scene depth, camera range, focus distance (m), aperture (0 = off), texel size.
    tDepth: { value: null as THREE.Texture | null }, uNear: new ScalarUniform(0.4), uFar: new ScalarUniform(9000), uFocus: new ScalarUniform(10), uDofK: new ScalarUniform(0), uTexel: { value: new THREE.Vector2(1 / 1440, 1 / 900) },
    tAdapt: { value: seed }, uAdaptOn: new ScalarUniform(0), uWetDay: new ScalarUniform(0),
    tBloom: { value: black }, uBloomOn: new ScalarUniform(0), uOverlay: new ScalarUniform(0),
    uNeutralScale: new ScalarUniform(1),
    tGodrays: { value: black }, uRayGain: new ScalarUniform(0), uRayColor: { value: new THREE.Vector3() },
  };
}
type GradeUniforms = ReturnType<typeof createGradeUniforms>;

// Vignette and film grain, the last touches of the image (after FSR's sharpening, which would amplify grain).
const FINISH_GLSL = /* glsl */`
    uniform float uVignette; uniform float uGrain; uniform float uTime;
    float hash( vec2 p ) { vec3 p3 = fract( vec3( p.xyx ) * 0.1031 ); p3 += dot( p3, p3.yzx + 33.33 ); return fract( ( p3.x + p3.y ) * p3.z ); }
    vec3 finish( vec3 c, vec2 uv ) {
      vec2 q = uv - 0.5;
      c *= 1.0 - uVignette * smoothstep( 0.15, 0.85, dot( q, q ) * 2.2 );
      return c + ( hash( uv * 1731.0 + fract( uTime * 7.3 ) * 97.0 ) - 0.5 ) * uGrain;
    }`;

// three's OutputShader (tone mapping, then the sRGB transfer) followed by the grade, as one raw shader.
const OutputGradeFragment = /* glsl */`
    precision highp float;
    precision highp int;
    uniform highp sampler2D tDiffuse; uniform vec3 uLift; uniform vec3 uGamma; uniform vec3 uGain; uniform float uSat;
    uniform vec3 uShadowTint; uniform vec3 uHighTint; uniform float uFlash;
    uniform highp sampler2D tDepth; uniform float uNear; uniform float uFar; uniform float uFocus; uniform float uDofK; uniform vec2 uTexel;
    uniform highp sampler2D tGodrays; uniform vec3 uRayColor; uniform float uRayGain; uniform float uWetDay;
    uniform highp sampler2D tAdapt; uniform float uAdaptOn; uniform float uFinal;
    uniform highp sampler2D tBloom; uniform float uBloomOn, uOverlay;
    uniform float uNeutralScale;
    #include <tonemapping_pars_fragment>
    #include <colorspace_pars_fragment>
    in vec2 vUv;
    out vec4 outColor;
    ${FINISH_GLSL}
    float bilateralRays(float z) {
      ivec2 size = textureSize(tGodrays, 0);
      vec2 q = vUv * vec2(size) - 0.5, f = fract(q);
      ivec2 base = ivec2(floor(q));
      float sum = 0.0, weights = 0.0;
      for (int i = 0; i < 4; ++i) {
        ivec2 offset = ivec2(i % 2, i / 2);
        vec2 tap = texelFetch(tGodrays, clamp(base + offset, ivec2(0), size - 1), 0).rg;
        vec2 factors = mix(1.0 - f, f, vec2(offset));
        // Reject unrelated surfaces outright. Normalizing four tiny positive
        // weights would put background radiance back onto a thin silhouette.
        float dz = abs(tap.g - z) / max(0.01, min(tap.g, z));
        float w = factors.x * factors.y * (1.0 - smoothstep(0.025, 0.10, dz));
        sum += w * tap.r;
        weights += w;
      }
      return sum / max(weights, 0.05);
    }
    float dofCoc( float d ) {
      float z = uNear * uFar / ( uFar - d * ( uFar - uNear ) );
      return clamp( uDofK * abs( z - uFocus ) / max( z, 0.1 ), 0.0, 6.0 );
    }
    void main() {
      vec4 src = texture(tDiffuse, vUv);
      // Cinematic depth of field: an 8-tap golden-angle gather sized by the circle of confusion, on HDR colour
      // before bloom and tone mapping. Samples sharper than the ring they sit on count less, so sharp subjects
      // do not smear into the blurred background. Skipped per pixel when in focus and entirely when uDofK is 0.
      float d = 1.0;
      if ( uDofK > 0.0 || uRayGain > 0.0 || uOverlay > 0.5 ) d = texture( tDepth, vUv ).r;
      gl_FragDepth = d;
      if ( uDofK > 0.0 ) {
        float c0 = dofCoc( d );
        if ( c0 > 0.85 ) {
          vec3 acc = src.rgb; float wsum = 1.0;
          for ( int i = 0; i < 8; i ++ ) {
            float r = sqrt( ( float( i ) + 0.5 ) / 8.0 ) * c0, a = float( i ) * 2.39996;
            vec2 o = vec2( cos( a ), sin( a ) ) * r * uTexel;
            float w = smoothstep( r - 1.0, r + 0.5, max( dofCoc( texture( tDepth, vUv + o ).r ), c0 * 0.4 ) );
            acc += texture(tDiffuse, vUv + o).rgb * w; wsum += w;
          }
          src.rgb = acc / wsum;
        }
      }
      if (uBloomOn > 0.5) src.rgb += texture(tBloom, vUv).rgb;
      if (uRayGain > 0.0) {
        float z = uNear * uFar / mix(uFar, uNear, d);
        float h = max(z - ${HAZE_START_PERSPECTIVE.toFixed(1)}, 0.0) / ${SHAFT_REACH.toFixed(1)};
        float air = d >= 1.0 ? 1.0 : 1.0 - exp(-h*h);
        if (air > 0.0) src.rgb += uRayColor * (uRayGain * air * bilateralRays(z));
      }
      if (uAdaptOn > 0.5) {
        vec3 meter = texture(tAdapt, vec2(0.5)).rgb;
        src.rgb *= meter.r;
        if (uWetDay > 0.0 && meter.b > 0.0) {
          float y = dot(src.rgb, vec3(0.2126, 0.7152, 0.0722));
          float toe = 1.0 - smoothstep(0.025, 0.12, y);
          float k = clamp(0.016 / max(meter.b, 0.012), 1.0, 1.20);
          src.rgb *= 1.0 + uWetDay * toe * (k - 1.0);
        }
      }
      #ifdef LINEAR_TONE_MAPPING
        src.rgb = LinearToneMapping( src.rgb );
      #elif defined( REINHARD_TONE_MAPPING )
        src.rgb = ReinhardToneMapping( src.rgb );
      #elif defined( CINEON_TONE_MAPPING )
        src.rgb = CineonToneMapping( src.rgb );
      #elif defined( ACES_FILMIC_TONE_MAPPING )
        src.rgb = ACESFilmicToneMapping( src.rgb );
      #elif defined( AGX_TONE_MAPPING )
        src.rgb = AgXToneMapping( src.rgb );
      #elif defined( NEUTRAL_TONE_MAPPING )
        src.rgb = NeutralToneMapping( src.rgb * uNeutralScale );
      #endif
      #ifdef SRGB_TRANSFER
        src = sRGBTransferOETF( src );
      #endif
      vec3 c = src.rgb;
      c = c * uGain + uLift * ( 1.0 - c );
      c = pow( max( c, vec3( 0.0 ) ), 1.0 / uGamma );
      float l = dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
      c = mix( vec3( l ), c, uSat );
      c += uShadowTint * ( 1.0 - smoothstep( 0.0, 0.45, l ) ) + uHighTint * smoothstep( 0.45, 1.0, l );
      c += vec3( 0.04, 0.045, 0.06 ) * uFlash;
      if ( uFinal > 0.5 ) c = finish( c, vUv );
      outColor = vec4( clamp( c, 0.0, 1.0 ), src.a );
    }`;

/** OutputPass with the grade folded in: OutputPass keeps managing tone-mapping defines, exposure and targets. */
class OutputGradePass extends OutputPass {
  resolved: THREE.WebGLRenderTarget | null = null;
  overlay: ((renderer: THREE.WebGLRenderer, camera: THREE.Camera) => void) | null = null;
  constructor(grade: GradeUniforms, public camera: THREE.Camera) {
    super();
    Object.assign(this.uniforms, grade);
    this.material.name = 'MgogoOutputGrade';
    this.material.glslVersion = THREE.GLSL3;
    this.material.vertexShader = 'in vec3 position; in vec2 uv; out vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
    this.material.depthFunc = THREE.AlwaysDepth;
    this.material.depthWrite = this.material.depthTest = false;
    this.material.fragmentShader = OutputGradeFragment;
    this.material.uniforms = this.uniforms;
    this.material.needsUpdate = true;
  }
  prime(renderer: THREE.WebGLRenderer, write: THREE.WebGLRenderTarget, read: THREE.WebGLRenderTarget) {
    super.render(renderer, write, read, 0, false);
  }
  render(renderer: THREE.WebGLRenderer, write: THREE.WebGLRenderTarget, read: THREE.WebGLRenderTarget, dt: number, mask: boolean) {
    super.render(renderer, write, this.resolved ?? read, dt, mask);
    if (!this.overlay) return;
    // Grade wrote the resolved depth into its destination (the backbuffer when presenting directly).
    const clear = renderer.autoClear;
    renderer.autoClear = false;
    try { this.overlay(renderer, this.camera); }
    finally { renderer.autoClear = clear; }
  }
}

/**
 * Exposure adaptation (F4): the scene's log-average luminance from a 64×64 mip chain, eased toward a target over
 * τ ≈ 1.5 s in a 1×1 ping-pong target the grade pass reads. It only acts outside a comfort band: a canopy at dusk
 * darker than the band is lifted up to +1.5 EV, a blown frame is pulled down up to −1 EV, and the band's floor
 * drops at night so night stays night.
 */
class AdaptPass extends Pass {
  private readonly pixel = new Uint16Array(4);
  private lum = new THREE.WebGLRenderTarget(64, 64, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false });
  private a = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private b = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  private lumMat = new THREE.ShaderMaterial({
    uniforms: { tSrc: { value: null } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: 'uniform sampler2D tSrc; varying vec2 vUv; void main(){ vec3 c = texture2D(tSrc, vUv).rgb; gl_FragColor = vec4(log(dot(c, vec3(0.2126, 0.7152, 0.0722)) + 1e-4), 0.0, 0.0, 1.0); }',
    depthTest: false, depthWrite: false,
  });
  private adaptMat = new THREE.ShaderMaterial({
    uniforms: { tLum: { value: null }, tPrev: { value: null }, uRate: new ScalarUniform(1), uNight: new ScalarUniform(0), uFirst: new ScalarUniform(1) },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `uniform sampler2D tLum; uniform sampler2D tPrev; uniform float uRate; uniform float uNight; uniform float uFirst; varying vec2 vUv;
      void main(){
        float rawLum = exp( textureLod( tLum, vec2( 0.5 ), 6.0 ).r );
        // Band calibrated on the reference views (log-average scene luminance): close views by day 0.014–0.023,
        // RTS by day 0.05–0.07, night 0.008–0.010, a canopy at dusk 0.006.
        float low = mix( 0.012, 0.005, uNight ), high = 0.55;
        float k = rawLum < low ? low / max(rawLum, 1e-4) : rawLum > high ? high / rawLum : 1.0;
        k = clamp(k, 0.5, 2.83);
        vec3 prev = texture2D(tPrev, vec2(0.5)).rgb;
        float easedK = uFirst > 0.5 ? k : mix(prev.r, k, uRate);
        float easedLum = uFirst > 0.5 ? rawLum : mix(prev.b, rawLum, uRate);
        gl_FragColor = vec4(easedK, rawLum, easedLum, 1.0);
      }`,
    depthTest: false, depthWrite: false,
  });
  private quad = new FullScreenQuad(this.lumMat);
  night = 0;
  private first = true;
  constructor(private source: () => THREE.Texture, private destination: GradeUniforms['tAdapt'], private seed: THREE.Texture) {
    super();
    this.needsSwap = false;
  }
  reset() { this.first = true; this.destination.value = this.seed; }
  get texture() { return this.a.texture; }
  render(renderer: THREE.WebGLRenderer, _w: THREE.WebGLRenderTarget, _r: THREE.WebGLRenderTarget, deltaTime = 0) {
    this.lumMat.uniforms.tSrc.value = this.source();
    this.quad.material = this.lumMat;
    renderer.setRenderTarget(this.lum); this.quad.render(renderer);
    const u = this.adaptMat.uniforms;
    u.tLum.value = this.lum.texture;
    u.tPrev.value = this.first ? this.seed : this.a.texture;
    u.uRate.value = 1 - Math.exp(-Math.max(0, deltaTime) / 1.5);
    u.uNight.value = this.night;
    u.uFirst.value = this.first ? 1 : 0;
    this.quad.material = this.adaptMat;
    renderer.setRenderTarget(this.b); this.quad.render(renderer);
    const previous = this.a;
    this.a = this.b;
    this.b = previous;
    this.first = false;
    this.destination.value = this.a.texture;
  }
  register(draws: Destination[], targets: THREE.WebGLRenderTarget[]) {
    draws.push([this.lumMat, this.lum], [this.adaptMat, this.b]);
    targets.push(this.lum, this.a, this.b);
  }
  /** Synchronous GPU read only on an explicit harness request. */
  readMeter(renderer: THREE.WebGLRenderer) {
    if (this.first) this.pixel.fill(0);
    else renderer.readRenderTargetPixels(this.a, 0, 0, 1, 1, this.pixel);
    return this.pixel;
  }
  /** Debug: [adapted exposure, measured log-average luminance]. */
  read(renderer: THREE.WebGLRenderer): number[] {
    const pixel = this.readMeter(renderer);
    return [THREE.DataUtils.fromHalfFloat(pixel[0]), THREE.DataUtils.fromHalfFloat(pixel[1])];
  }
  dispose() { this.lum.dispose(); this.a.dispose(); this.b.dispose(); this.lumMat.dispose(); this.adaptMat.dispose(); this.quad.dispose(); }
}

// ---------------------------------------------------------------------------
// FidelityFX Super Resolution 1 (EASU + RCAS), ported to GLSL ES 3.0 from AMD's ffx_fsr1.h (FidelityFX FSR 1.0).
// Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
// documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
// rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
// permit persons to whom the Software is furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all copies or substantial portions of
// the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
// WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS
// OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
// OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
// Differences from the reference: WebGL 2 has no textureGather, so the 12 EASU taps are texelFetch loads; 32-bit
// float math only; approximate reciprocals are exact divisions with small guards. Pixel space is GL's (y up); the
// kernel and its direction analysis are mirror-symmetric, so the image is identical up to the flip.
// ---------------------------------------------------------------------------
const FSR_VERTEX = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
const EASU_FRAGMENT = /* glsl */`
  precision highp float;
  uniform sampler2D tInput; uniform vec4 uCon0; uniform vec2 uInSize; uniform float uFlat;
  varying vec2 vUv;
  vec3 easuLoad( ivec2 p ) { return texelFetch( tInput, clamp( p, ivec2( 0 ), ivec2( uInSize ) - 1 ), 0 ).rgb; }
  float easuLuma( vec3 c ) { return c.b * 0.5 + ( c.r * 0.5 + c.g ); }   // luma × 2 in two FMAs
  // Direction and edge length from the '+' around c (a above, b left, d right, e below), weighted bilinearly.
  void easuSet( inout vec2 dir, inout float len, float w, float lA, float lB, float lC, float lD, float lE ) {
    float lenX = max( abs( lD - lC ), abs( lC - lB ) );
    float dirX = lD - lB;
    dir.x += dirX * w;
    lenX = clamp( abs( dirX ) / max( lenX, 1e-5 ), 0.0, 1.0 );
    len += lenX * lenX * w;
    float lenY = max( abs( lE - lC ), abs( lC - lA ) );
    float dirY = lE - lA;
    dir.y += dirY * w;
    lenY = clamp( abs( dirY ) / max( lenY, 1e-5 ), 0.0, 1.0 );
    len += lenY * lenY * w;
  }
  // One tap of the rotated, anisotropic lanczos-2 approximation.
  void easuTap( inout vec3 aC, inout float aW, vec2 off, vec2 dir, vec2 len, float lob, float clp, vec3 c ) {
    vec2 v = vec2( off.x * dir.x + off.y * dir.y, off.x * - dir.y + off.y * dir.x ) * len;
    float d2 = min( dot( v, v ), clp );
    float wB = 0.4 * d2 - 1.0, wA = lob * d2 - 1.0;
    wB *= wB; wA *= wA;
    wB = 1.5625 * wB - 0.5625;
    float w = wB * wA;
    aC += c * w; aW += w;
  }
  void main() {
    vec2 pp = floor( gl_FragCoord.xy ) * uCon0.xy + uCon0.zw;
    vec2 fp = floor( pp ); pp -= fp;
    ivec2 f0 = ivec2( fp );
    //    b c
    //  e f g h
    //  i j k l
    //    n o
    vec3 f = easuLoad( f0 ), g = easuLoad( f0 + ivec2( 1, 0 ) ), j = easuLoad( f0 + ivec2( 0, 1 ) ), k = easuLoad( f0 + ivec2( 1, 1 ) );
    float fL = easuLuma( f ), gL = easuLuma( g ), jL = easuLuma( j ), kL = easuLuma( k );
    // Flat neighbourhood (sky, soft shade): the four nearest agree, so the full kernel equals a bilinear blend. Addition
    // to the reference, off when uFlat is 0.
    if ( max( max( fL, gL ), max( jL, kL ) ) - min( min( fL, gL ), min( jL, kL ) ) < uFlat ) {
      gl_FragColor = vec4( mix( mix( f, g, pp.x ), mix( j, k, pp.x ), pp.y ), 1.0 );
      return;
    }
    vec3 b = easuLoad( f0 + ivec2( 0, -1 ) ), c = easuLoad( f0 + ivec2( 1, -1 ) );
    vec3 e = easuLoad( f0 + ivec2( -1, 0 ) ), h = easuLoad( f0 + ivec2( 2, 0 ) );
    vec3 i = easuLoad( f0 + ivec2( -1, 1 ) ), l = easuLoad( f0 + ivec2( 2, 1 ) );
    vec3 n = easuLoad( f0 + ivec2( 0, 2 ) ), o = easuLoad( f0 + ivec2( 1, 2 ) );
    float bL = easuLuma( b ), cL = easuLuma( c ), eL = easuLuma( e ), hL = easuLuma( h );
    float iL = easuLuma( i ), lL = easuLuma( l ), nL = easuLuma( n ), oL = easuLuma( o );
    vec2 dir = vec2( 0.0 ); float len = 0.0;
    easuSet( dir, len, ( 1.0 - pp.x ) * ( 1.0 - pp.y ), bL, eL, fL, gL, jL );
    easuSet( dir, len, pp.x * ( 1.0 - pp.y ), cL, fL, gL, hL, kL );
    easuSet( dir, len, ( 1.0 - pp.x ) * pp.y, fL, iL, jL, kL, nL );
    easuSet( dir, len, pp.x * pp.y, gL, jL, kL, lL, oL );
    // Normalize the direction, with a clean-up near zero.
    float dirR = dot( dir, dir );
    bool zro = dirR < 1.0 / 32768.0;
    dirR = zro ? 1.0 : inversesqrt( dirR );
    dir.x = zro ? 1.0 : dir.x;
    dir *= dirR;
    // Edge amount {0..2} → {0..1}, shaped; stretch the kernel along edges, shrink it across.
    len = len * 0.5; len *= len;
    float stretch = dot( dir, dir ) / max( abs( dir.x ), abs( dir.y ) );
    vec2 len2 = vec2( 1.0 + ( stretch - 1.0 ) * len, 1.0 - 0.5 * len );
    float lob = 0.5 + ( ( 1.0 / 4.0 - 0.04 ) - 0.5 ) * len;
    float clp = 1.0 / lob;
    vec3 mn = min( min( f, g ), min( j, k ) ), mx = max( max( f, g ), max( j, k ) );
    vec3 aC = vec3( 0.0 ); float aW = 0.0;
    easuTap( aC, aW, vec2( 0.0, -1.0 ) - pp, dir, len2, lob, clp, b );
    easuTap( aC, aW, vec2( 1.0, -1.0 ) - pp, dir, len2, lob, clp, c );
    easuTap( aC, aW, vec2( -1.0, 1.0 ) - pp, dir, len2, lob, clp, i );
    easuTap( aC, aW, vec2( 0.0, 1.0 ) - pp, dir, len2, lob, clp, j );
    easuTap( aC, aW, vec2( 0.0, 0.0 ) - pp, dir, len2, lob, clp, f );
    easuTap( aC, aW, vec2( -1.0, 0.0 ) - pp, dir, len2, lob, clp, e );
    easuTap( aC, aW, vec2( 1.0, 1.0 ) - pp, dir, len2, lob, clp, k );
    easuTap( aC, aW, vec2( 2.0, 1.0 ) - pp, dir, len2, lob, clp, l );
    easuTap( aC, aW, vec2( 2.0, 0.0 ) - pp, dir, len2, lob, clp, h );
    easuTap( aC, aW, vec2( 1.0, 0.0 ) - pp, dir, len2, lob, clp, g );
    easuTap( aC, aW, vec2( 1.0, 2.0 ) - pp, dir, len2, lob, clp, o );
    easuTap( aC, aW, vec2( 0.0, 2.0 ) - pp, dir, len2, lob, clp, n );
    // Normalize and de-ring against the four nearest.
    gl_FragColor = vec4( min( mx, max( mn, aC / aW ) ), 1.0 );
  }`;
const RCAS_FRAGMENT = /* glsl */`
  precision highp float;
  uniform sampler2D tInput; uniform float uSharp; uniform vec2 uOutSize;
  varying vec2 vUv;
  ${FINISH_GLSL}
  vec3 rcasLoad( ivec2 p ) { return texelFetch( tInput, clamp( p, ivec2( 0 ), ivec2( uOutSize ) - 1 ), 0 ).rgb; }
  float rcasLuma( vec3 c ) { return c.b * 0.5 + ( c.r * 0.5 + c.g ); }
  void main() {
    //    b
    //  d e f
    //    h
    ivec2 ip = ivec2( gl_FragCoord.xy );
    vec3 b = rcasLoad( ip + ivec2( 0, -1 ) ), d = rcasLoad( ip + ivec2( -1, 0 ) ), e = rcasLoad( ip ), f = rcasLoad( ip + ivec2( 1, 0 ) ), h = rcasLoad( ip + ivec2( 0, 1 ) );
    float bL = rcasLuma( b ), dL = rcasLuma( d ), eL = rcasLuma( e ), fL = rcasLuma( f ), hL = rcasLuma( h );
    // Noise detection: soften the lobe where the centre stands out from a flat ring (grain, isolated specks).
    float nz = 0.25 * ( bL + dL + fL + hL ) - eL;
    float range = max( max( max( bL, dL ), max( eL, fL ) ), hL ) - min( min( min( bL, dL ), min( eL, fL ) ), hL );
    nz = clamp( abs( nz ) / max( range, 1e-5 ), 0.0, 1.0 );
    nz = - 0.5 * nz + 1.0;
    // The strongest lobe that neither clips nor goes negative around the ring.
    vec3 mn4 = min( min( b, d ), min( f, h ) ), mx4 = max( max( b, d ), max( f, h ) );
    vec3 hitMin = min( mn4, e ) / max( 4.0 * mx4, vec3( 1e-5 ) );
    vec3 hitMax = ( 1.0 - max( mx4, e ) ) / min( 4.0 * mn4 - 4.0, vec3( -1e-5 ) );
    vec3 lobeRGB = max( - hitMin, hitMax );
    float lobe = max( - ( 0.25 - 1.0 / 16.0 ), min( max( lobeRGB.r, max( lobeRGB.g, lobeRGB.b ) ), 0.0 ) ) * uSharp * nz;
    vec3 col = ( lobe * ( b + d + h + f ) + e ) / ( 4.0 * lobe + 1.0 );
    gl_FragColor = vec4( finish( col, vUv ), 1.0 );
  }`;

// Smooth samples the bilinearly filtered internal image directly at output
// UVs. Limit detail enhancement near strong edges and preserve local extrema.
const SMOOTH_FRAGMENT = /* glsl */`
  uniform sampler2D tInput;
  uniform vec2 uInputTexel;
  varying vec2 vUv;
  ${FINISH_GLSL}
  void main() {
    vec2 dx = vec2(uInputTexel.x, 0.0), dy = vec2(0.0, uInputTexel.y);
    vec3 c = texture2D(tInput, vUv).rgb;
    vec3 a = texture2D(tInput, vUv - dx).rgb, b = texture2D(tInput, vUv + dx).rgb;
    vec3 d = texture2D(tInput, vUv - dy).rgb, e = texture2D(tInput, vUv + dy).rgb;
    vec3 lo = min(c, min(min(a,b), min(d,e))), hi = max(c, max(max(a,b), max(d,e)));
    float contrast = dot(hi - lo, vec3(0.25, 0.5, 0.25));
    vec3 detail = c - 0.25 * (a + b + d + e);
    vec3 sharp = clamp(c + detail * (0.55 / (1.0 + 4.0 * contrast)), lo, hi);
    gl_FragColor = vec4(finish(sharp, vUv), 1.0);
  }`;

/** Luma (× 2, 0..2) range of the four nearest input pixels below which EASU is a plain bilinear blend (≈ 1.5% grey). */
const FLAT_LUMA = 0.03;

/** Upscale from internal resolution to native size: single-pass clamped sharpen by default, or EASU + RCAS when singlePass is false. */
class FsrPass extends Pass {
  private easu = new THREE.ShaderMaterial({ name: 'MgogoFsrEasu', uniforms: { tInput: { value: null }, uCon0: { value: new THREE.Vector4() }, uInSize: { value: new THREE.Vector2(1, 1) }, uFlat: { value: FLAT_LUMA } }, vertexShader: FSR_VERTEX, fragmentShader: EASU_FRAGMENT, depthTest: false, depthWrite: false });
  /** Bilinear early-out in flat regions (luma × 2 range below FLAT_LUMA). */
  get fast() { return this.easu.uniforms.uFlat.value > 0; }
  set fast(on: boolean) { this.easu.uniforms.uFlat.value = on ? FLAT_LUMA : 0; }
  private rcas: THREE.ShaderMaterial;
  private readonly bilinear: THREE.ShaderMaterial;
  smooth = false;
  private single = true;
  private outW = 1;
  private outH = 1;
  get singlePass() { return this.single; }
  set singlePass(on: boolean) {
    if (this.single === on) return;
    this.single = on;
    // Keep the same destination in the compile list. setSize releases the previous storage.
    this.target.setSize(on ? 1 : this.outW, on ? 1 : this.outH);
  }
  private quad = new FullScreenQuad(this.easu);
  readonly target = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
  private inW = 0;
  private inH = 0;
  constructor(finishUniforms: GradeUniforms) {
    super();
    const { uVignette, uGrain, uTime, uTexel } = finishUniforms;
    this.bilinear = screenShader('MgogoSmooth', SMOOTH_FRAGMENT, {
      tInput: { value: null }, uInputTexel: uTexel, uVignette, uGrain, uTime,
    });
    this.rcas = new THREE.ShaderMaterial({ name: 'MgogoFsrRcas', uniforms: { tInput: { value: null }, uSharp: { value: Math.pow(2, -0.25) }, uOutSize: { value: new THREE.Vector2(1, 1) }, uVignette: finishUniforms.uVignette, uGrain: finishUniforms.uGrain, uTime: finishUniforms.uTime }, vertexShader: FSR_VERTEX, fragmentShader: RCAS_FRAGMENT, depthTest: false, depthWrite: false });
  }
  setSize(w: number, h: number) {
    if (w === this.inW && h === this.inH) return;
    this.inW = w; this.inH = h;
    this.easu.uniforms.uInSize.value.set(w, h);
    this.updateConstants();
  }
  setOutput(w: number, h: number) {
    if (w === this.outW && h === this.outH) return;
    this.outW = w; this.outH = h;
    if (!this.single) this.target.setSize(w, h);
    this.rcas.uniforms.uOutSize.value.set(w, h);
    this.updateConstants();
  }
  private updateConstants() {
    this.easu.uniforms.uCon0.value.fromArray(easuConstants(this.inW, this.inH, this.outW, this.outH));
  }
  /** RCAS strength in stops (0 = strongest). */
  set sharpness(stops: number) { this.rcas.uniforms.uSharp.value = Math.pow(2, -stops); }
  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
    if (this.smooth || this.singlePass) {
      this.bilinear.uniforms.tInput.value = readBuffer.texture;
      this.quad.material = this.bilinear;
      renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
      this.quad.render(renderer);
      return;
    }
    this.easu.uniforms.tInput.value = readBuffer.texture;
    this.quad.material = this.easu;
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
    this.rcas.uniforms.tInput.value = this.target.texture;
    this.quad.material = this.rcas;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
  }
  register(draws: Destination[]) { draws.push([this.easu, this.target], [this.rcas, null], [this.bilinear, null]); }
  dispose() { this.easu.dispose(); this.rcas.dispose(); this.bilinear.dispose(); this.quad.dispose(); this.target.dispose(); }
}

/** Keep UnrealBloom's extract, blur and mip composite. Its final additive draw is part of the grade. */
class GradeBloomPass extends UnrealBloomPass {
  private readonly quad = new FullScreenQuad();
  private readonly x = new THREE.Vector2(1, 0);
  private readonly y = new THREE.Vector2(0, 1);
  resolved: THREE.WebGLRenderTarget | null = null;
  private draw(renderer: THREE.WebGLRenderer, material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget) {
    this.quad.material = material;
    renderer.setRenderTarget(target);
    this.quad.render(renderer);
  }
  render(renderer: THREE.WebGLRenderer, _write: THREE.WebGLRenderTarget, read: THREE.WebGLRenderTarget) {
    const extract = this.materialHighPassFilter;
    extract.uniforms.tDiffuse.value = (this.resolved ?? read).texture;
    extract.uniforms.luminosityThreshold.value = this.threshold;
    this.draw(renderer, extract, this.renderTargetBright);
    let input = this.renderTargetBright;
    for (let i = 0; i < this.nMips; ++i) {
      const blur = this.separableBlurMaterials[i], horizontal = this.renderTargetsHorizontal[i];
      blur.uniforms.colorTexture.value = input.texture;
      blur.uniforms.direction.value = this.x;
      this.draw(renderer, blur, horizontal);
      blur.uniforms.colorTexture.value = horizontal.texture;
      blur.uniforms.direction.value = this.y;
      input = this.renderTargetsVertical[i];
      this.draw(renderer, blur, input);
    }
    const composite = this.compositeMaterial;
    composite.uniforms.bloomStrength.value = this.strength;
    composite.uniforms.bloomRadius.value = this.radius;
    composite.uniforms.bloomTintColors.value = this.bloomTintColors;
    this.draw(renderer, composite, this.renderTargetsHorizontal[0]);
  }
  dispose() {
    this.quad.dispose();
    this.materialHighPassFilter.dispose();
    super.dispose();
  }
}

export interface Post {
  setSunRays(frame: Readonly<EnvFrame>, light: SolarLight, reducedMotion: boolean): void;
  setContactTargets(candidates: readonly KeepCandidate[], candidateCount: number, selectedIds: readonly number[], selectedCount: number): void;
  readonly needsDepth: boolean;
  readonly effects: {
    contact: boolean; rays: boolean; taps: RayTaps;
    /** Reprojected quarter-resolution shaft history (A/B switch; off draws the raw march). */
    temporal: boolean;
    readonly contactActive: boolean; readonly raysActive: boolean;
  };
  /** Optional: drop the shaft history (camera cuts are also detected from the view jump). */
  resetTemporalHistory(): void;
  render(dt: number): void;
  setAfterDofOverlay(fn: ((renderer: THREE.WebGLRenderer, camera: THREE.Camera) => void) | null): void;
  /** On-demand GPU read. wetToe is the fractional gain in deep shadows, before per-pixel falloff. Reused result. */
  telemetry(): { meterLuma: number; wetToe: number; activeBloomPasses: number };
  setCamera(camera: THREE.Camera): void;
  setQuality(quality: Quality): void;
  /** Independent of Quality. Pass smoothActive to shouldRender and use SMOOTH_RATIO for outputSizes. */
  setSmoothMode(on: boolean): void;
  readonly smoothActive: boolean;
  readonly activeSampleCount: number;
  /** Configure before shader warm-up. Unsupported 2× targets stay at 4×. */
  setMsaaSamples(samples: 2 | 4): void;
  setSinglePass(on: boolean): void;
  /** Assign to uEnvCoverage. 0 = off, 1 = legacy four samples, 2 = two samples. */
  readonly envCoverage: number;
  setSize(width: number, height: number, pixelRatio: number): void;
  grade(env: EnvState, elapsed: number, close: boolean, dip?: number): void;
  /** Depth of field for the cinematic view: focus distance (m) and aperture scale (0 turns it off). */
  setFocus(distance: number, aperture: number): void;
  /** FSR 1 upscale from the internal size to (outW, outH) native pixels; off when the two match. */
  setUpscale(enabled: boolean, outW: number, outH: number): void;
  /** Ambient occlusion weight 0..1 (the overview ramps it off; it adds little under a closed canopy from 260 m). */
  setAoWeight(weight: number): void;
  setBloomSuppressed(on: boolean): void;
  dispose(): void;
  /** Every full-screen material in the chain, so the scene can compile them before the first frame. */
  materials(): THREE.Material[];
  prewarm(): Promise<unknown>;
  /** Pass handles for the environment harness. */
  debug: Record<string, Pass>;
  /** The multisampled target the scene renders into (materials compile against it). */
  readonly sceneTarget: THREE.WebGLRenderTarget;
}

/** Ambient occlusion fades out over this range of view distance (m) in perspective views; see createPost. Design assumption. */
const AO_FAR_START = 1200, AO_FAR_END = 2400;
/** three's GTAO fragment shader with the far fade added, or null when three's shader no longer has the two lines the
 * fade hangs on (tests/render-sky.test.ts checks the installed three, so an upgrade that drops it fails a test). */
export function aoFarFade(fragmentShader: string): string | null {
  const position = 'vec3 viewPos = getViewPosition(vUv, depth);', power = 'ao = pow(ao, scale);';
  if (!fragmentShader.includes(position) || !fragmentShader.includes(power)) return null;
  return fragmentShader
    .replace(position, `${position}
			#if PERSPECTIVE_CAMERA == 1
				if ( - viewPos.z > ${AO_FAR_END.toFixed(1)} ) { discard; return; }
			#endif`)
    .replace(power, `${power}
			#if PERSPECTIVE_CAMERA == 1
				ao = mix( ao, 1.0, smoothstep( ${AO_FAR_START.toFixed(1)}, ${AO_FAR_END.toFixed(1)}, - viewPos.z ) );
			#endif`);
}
const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
// Grades by time of day, in display space. Kept deliberately gentle.
const GRADE_KEYS = ['lift', 'gamma', 'gain', 'shadow', 'high'] as const;
const GRADES = {
  day: { lift: V(0.008, 0.011, 0.012), gamma: V(1.03, 1.03, 1.02), gain: V(1.02, 1.01, 0.98), sat: 1.00, shadow: V(-0.004, 0.002, 0.008), high: V(0.012, 0.008, -0.004) },
  golden: { lift: V(0.016, 0.009, 0.004), gamma: V(1.06, 1.02, 0.96), gain: V(1.08, 1.0, 0.9), sat: 1.05, shadow: V(-0.004, 0.0, 0.016), high: V(0.035, 0.014, -0.014) },
  night: { lift: V(0.012, 0.02, 0.04), gamma: V(1.01, 1.02, 1.12), gain: V(0.92, 0.95, 1.12), sat: 0.5, shadow: V(0.0, 0.002, 0.022), high: V(-0.01, 0.004, 0.03) },
  storm: { lift: V(0.008, 0.012, 0.014), gamma: V(1.0, 1.0, 1.02), gain: V(0.96, 1.0, 1.02), sat: 0.8, shadow: V(0.0, 0.006, 0.01), high: V(0.0, 0.004, 0.008) },
};

export function createPost(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera): Post {
  // The environment harness can override this before the first draw and prewarm.
  renderer.toneMapping = THREE.NeutralToneMapping;
  const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType }));
  composer.setPixelRatio(1);
  const neutral = (value: number) => {
    const texture = new THREE.DataTexture(new Uint8Array([value, value, value, 255]), 1, 1);
    texture.needsUpdate = true;
    return texture;
  };
  const black = neutral(0), seed = neutral(255);
  const gu = createGradeUniforms(seed, black);
  const output = new OutputGradePass(gu, camera);
  const gtao = new GTAOPass(scene, camera, 1, 1);
  const scenePass = new SceneTargetPass(renderer, scene, camera, gu, output, black, gtao);
  // GTAOPass throws when handed a depth texture at construction (it touches its own gbuffer); attach ours afterwards.
  gtao.setGBuffer(scenePass.target.depthTexture!, undefined);
  gtao.output = GTAOPass.OUTPUT.Off; // SceneTargetPass runs just the two half-resolution draws before its copy.
  gtao.needsSwap = false;
  gtao.updateGtaoMaterial({ radius: 1.6, distanceExponent: 1.5, thickness: 2.5, scale: 1.1, samples: 4, distanceFallOff: 1, screenSpaceRadius: false });
  gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 4, rings: 2, samples: 4 });
  gtao.blendIntensity = 0.75;
  // Perspective views: occlusion fades out between AO_FAR_START and AO_FAR_END metres from the camera (stage W2). The
  // depth buffer steps by about 0.6 m at 2 km and 4 m at 5 km (near plane 0.4 m, 32-bit float), more than the 1.6 m
  // radius the pass looks in, so on far geometry it drew dark bars and dashes (the "barcode" on the old mountain mesh,
  // marks along the far forest's edge). Nothing within the detailed window or the canopy ring (1.3 km) changes.
  const gtaoFar = aoFarFade(gtao.gtaoMaterial.fragmentShader);
  if (gtaoFar) gtao.gtaoMaterial.fragmentShader = gtaoFar;
  else console.warn('post: the ambient occlusion far fade did not apply (three\'s GTAO shader changed)');
  // High threshold: only true HDR highlights (sun glints on water, wet leaves, lightning-lit surfaces) and the sun disc
  // bloom. The threshold pass keeps a pixel's full value once it is over the line and the widest blur spans the frame,
  // so anything large above it veils the whole picture: the sky dome therefore limits itself to a ceiling under this
  // threshold and the sun disc to a fixed value (sky.ts, stage W2). Fireflies (≤ 1.3) and the moon (≤ 0.6) sit under it.
  const bloom = new GradeBloomPass(new THREE.Vector2(256, 256), 0.2, 0.35, BLOOM_THRESHOLD);
  // Bloom is a soft, low-frequency glow: its chain starts at quarter resolution instead of half (plan G4 item 4).
  const bloomSetSize = bloom.setSize.bind(bloom);
  bloom.setSize = (w: number, h: number) => bloomSetSize(Math.max(1, Math.round(w / 2)), Math.max(1, Math.round(h / 2)));
  const fxaa = new FXAAPass();
  const adapt = new AdaptPass(() => scenePass.target.texture, gu.tAdapt, seed);
  const fsr = new FsrPass(gu);
  fsr.enabled = false;
  composer.addPass(scenePass);
  composer.addPass(bloom);
  composer.addPass(adapt);
  composer.addPass(output);
  composer.addPass(fxaa);
  composer.addPass(fsr);
  let quality: Quality = 'high', upscale = false, bloomSuppressed = false;
  let cssW = 1, cssH = 1, requestedRatio = 1;
  let aoWeight = 1;
  let wetDay = 0;
  const stats = { meterLuma: 0, wetToe: 0, activeBloomPasses: 0 };
  const backing = new THREE.Vector2();
  const tmp = { lift: V(0, 0, 0), gamma: V(0, 0, 0), gain: V(0, 0, 0), shadow: V(0, 0, 0), high: V(0, 0, 0) };

  // GTAO's shader depends on the camera type. Flipping its define recompiled it on every strategy ↔ close switch
  // (a ~100 ms stall, now in the middle of a zoom-through): keep one material per type, sharing uniforms, and swap.
  const gtaoBase = gtao.gtaoMaterial;
  const gtaoFlip = new THREE.ShaderMaterial({ name: 'GTAO-alt', defines: { ...gtaoBase.defines, PERSPECTIVE_CAMERA: gtaoBase.defines.PERSPECTIVE_CAMERA ? 0 : 1 }, vertexShader: gtaoBase.vertexShader, fragmentShader: gtaoBase.fragmentShader,
    blending: gtaoBase.blending, depthTest: gtaoBase.depthTest, depthWrite: gtaoBase.depthWrite });
  gtaoFlip.uniforms = gtaoBase.uniforms;
  const gtaoFor = (persp: number) => (gtaoBase.defines.PERSPECTIVE_CAMERA === persp ? gtaoBase : gtaoFlip);
  function setCamera(cam: THREE.Camera) {
    if (cam !== scenePass.camera) {
      scenePass.resetLight();
      scenePass.resetTemporal('camera');
      gu.uDofK.value = 0;
      scenePass.camera = output.camera = cam;
    }
    scenePass.updateProjection();
    const persp = perspective(cam) ? 1 : 0;
    gtao.camera = cam;
    gtao.gtaoMaterial = gtaoFor(persp);
  }

  setCamera(camera);
  fxaa.enabled = false;
  const destinations: Destination[] = [
    [scenePass.trace, scenePass.contact], [scenePass.shafts, scenePass.rays],
    [scenePass.resolve, scenePass.history[0]], [scenePass.resolve, scenePass.history[1]],
    [scenePass.copy, composer.writeBuffer],
    [gtaoBase, gtao.gtaoRenderTarget], [gtaoFlip, gtao.gtaoRenderTarget],
    [gtao.pdMaterial, gtao.pdRenderTarget],
    [bloom.materialHighPassFilter, bloom.renderTargetBright],
  ];
  for (let i = 0; i < bloom.nMips; i++) destinations.push([bloom.separableBlurMaterials[i], bloom.renderTargetsHorizontal[i]]);
  destinations.push([bloom.compositeMaterial, bloom.renderTargetsHorizontal[0]]);
  const targets = [scenePass.target, composer.writeBuffer, composer.readBuffer, scenePass.contact, scenePass.rays,
    ...scenePass.history, gtao.gtaoRenderTarget, gtao.pdRenderTarget, bloom.renderTargetBright, ...bloom.renderTargetsHorizontal, ...bloom.renderTargetsVertical, fsr.target];
  adapt.register(destinations, targets);
  destinations.push([output.material, composer.writeBuffer], [fxaa.material, composer.writeBuffer], [output.material, null], [fxaa.material, null]);
  fsr.register(destinations);
  const materials = [...new Set(destinations.map(([material]) => material))];
  let warmed = false;
  function initTargets() {
    for (let i = 0; i < targets.length; i++) renderer.initRenderTarget(targets[i]);
  }
  function primeOutput() {
    const read = new THREE.WebGLRenderTarget(1, 1), write = read.clone();
    const screen = output.renderToScreen, aperture = gu.uDofK.value, gain = gu.uRayGain.value;
    const rays = gu.tGodrays.value, enabled = gu.uAdaptOn.value;
    const previous = renderer.getRenderTarget(), face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
    try {
      renderer.initRenderTarget(read);
      renderer.initRenderTarget(write);
      output.renderToScreen = false;
      gu.uDofK.value = gu.uRayGain.value = gu.uAdaptOn.value = 0;
      gu.tGodrays.value = black;
      adapt.reset();
      // OutputPass sets its transfer and tone-mapping defines only on a real draw.
      output.prime(renderer, write, read);
    } finally {
      renderer.setRenderTarget(previous, face, mip);
      output.renderToScreen = screen;
      output.uniforms.tDiffuse.value = null;
      gu.uDofK.value = aperture; gu.uRayGain.value = gain; gu.uAdaptOn.value = enabled;
      gu.tGodrays.value = rays;
      read.dispose(); write.dispose();
    }
  }
  async function prewarm() {
    initTargets();
    renderer.initTexture(scenePass.fallbackShadow);
    renderer.initTexture(black); renderer.initTexture(seed);
    renderer.initTexture(gtao.gtaoNoiseTexture); renderer.initTexture(gtao.pdNoiseTexture);
    primeOutput();
    const plane = new THREE.PlaneGeometry(2, 2), camera = new THREE.Camera();
    // FullScreenQuad has no normals. Three includes that attribute in the program key.
    plane.deleteAttribute('normal');
    const groups = new Map<THREE.WebGLRenderTarget | null, THREE.Scene>();
    for (const [material, target] of destinations) {
      let group = groups.get(target);
      if (!group) { group = new THREE.Scene(); groups.set(target, group); }
      group.add(new THREE.Mesh(plane, material));
    }
    function compile(target: THREE.WebGLRenderTarget | null, group: THREE.Scene) {
      const previous = renderer.getRenderTarget(), face = renderer.getActiveCubeFace(), mip = renderer.getActiveMipmapLevel();
      try {
        renderer.setRenderTarget(target);
        return renderer.compileAsync(group, camera);
      } finally {
        renderer.setRenderTarget(previous, face, mip);
      }
    }
    try {
      const linear = [];
      for (const [target, group] of groups) if (target) linear.push(compile(target, group));
      await Promise.all(linear);
      // compileAsync polls the material's current program. Finish HDR before changing its destination.
      const screen = groups.get(null);
      if (screen) await compile(null, screen);
      warmed = true;
    } finally {
      plane.dispose();
    }
  }

  let highSamples: 2 | 4 = 4;
  function applyQuality() {
    scenePass.resetTemporal('quality');
    scenePass.high = quality === 'high';
    gtao.enabled = !fsr.smooth && scenePass.high && aoWeight > 0.01;
    bloom.enabled = !fsr.smooth && !bloomSuppressed && quality !== 'low';
    fxaa.enabled = !fsr.smooth && quality === 'low';
    // Preserve alpha-to-coverage on High and Medium; Smooth disables MSAA to hold 120 Hz headroom.
    const samples = quality === 'low' || fsr.smooth ? 0 : highSamples;
    if (scenePass.target.samples !== samples) {
      scenePass.target.dispose();
      scenePass.target.samples = samples;
      if (warmed) renderer.initRenderTarget(scenePass.target);
    }
  }

  function applySize() {
    const ratio = fsr.smooth ? Math.min(SMOOTH_RATIO, renderer.getPixelRatio()) : requestedRatio;
    const width = Math.max(1, Math.floor(cssW * ratio)), height = Math.max(1, Math.floor(cssH * ratio));
    if (width !== scenePass.target.width || height !== scenePass.target.height) {
      composer.setSize(width, height);
      if (warmed) initTargets();
    }
    bloom.resolution.set(Math.max(1, Math.round(width / 4)), Math.max(1, Math.round(height / 4)));
    gu.uTexel.value.set(1 / width, 1 / height);
  }

  function applyUpscale() {
    fsr.enabled = fsr.smooth || upscale;
    gu.uFinal.value = fsr.enabled ? 0 : 1;
  }

  return {
    debug: { scenePass, gtao, bloom, output, gradePass: output, fxaa, exposure: adapt, fsr },
    get sceneTarget() { return scenePass.target; },
    effects: scenePass.effects,
    setSunRays: scenePass.setSunRays.bind(scenePass),
    resetTemporalHistory() { scenePass.resetTemporal('manual'); },
    setContactTargets: scenePass.setContactTargets.bind(scenePass),
    get needsDepth() {
      return gtao.enabled || (output.enabled && (gu.uDofK.value > 0 || !!output.overlay)) || scenePass.effects.contactActive || scenePass.effects.raysActive;
    },
    prewarm,
    materials() { return materials; },
    render(dt) {
      if (!adapt.enabled) adapt.reset();
      gu.uAdaptOn.value = adapt.enabled ? 1 : 0;
      // In settled strategy view both consumers can sample the raw resolve. Never substitute it
      // for a composer buffer: later FXAA and FSR swaps must not write into the scene or its depth.
      const bypass = (fsr.smooth || (orthographic(scenePass.camera) && aoWeight <= 0.01 && gu.uDofK.value <= 0))
        && !gtao.enabled && !scenePass.effects.contactActive && output.enabled;
      scenePass.needsSwap = !bypass;
      bloom.resolved = output.resolved = bypass ? scenePass.target : null;
      gu.tBloom.value = bloom.enabled ? bloom.renderTargetsHorizontal[0].texture : black;
      gu.uBloomOn.value = bloom.enabled ? 1 : 0;
      composer.render(dt);
      wetDay = output.enabled && adapt.enabled ? gu.uWetDay.value : 0;
      stats.activeBloomPasses = bloom.enabled ? 2 + 2 * bloom.nMips : 0;
    },
    telemetry() {
      const pixel = adapt.readMeter(renderer);
      stats.meterLuma = THREE.DataUtils.fromHalfFloat(pixel[1]);
      const eased = THREE.DataUtils.fromHalfFloat(pixel[2]);
      stats.wetToe = eased > 0 ? wetDay * (THREE.MathUtils.clamp(0.016 / Math.max(eased, 0.012), 1, 1.2) - 1) : 0;
      return stats;
    },
    setAfterDofOverlay(fn) {
      output.overlay = fn;
      gu.uOverlay.value = fn ? 1 : 0;
      output.material.depthTest = output.material.depthWrite = !!fn;
    },
    setFocus(distance, aperture) {
      const cam = scenePass.camera;
      gu.uDofK.value = perspective(cam) && distance > 0 ? Math.max(0, aperture) : 0;
      gu.uFocus.value = Math.max(0.5, distance);
      if (perspective(cam)) { gu.uNear.value = cam.near; gu.uFar.value = cam.far; }
    },
    setCamera,
    setUpscale(enabled, outW, outH) {
      upscale = enabled;
      renderer.getDrawingBufferSize(backing);
      const w = Math.max(1, backing.x || outW), h = Math.max(1, backing.y || outH);
      fsr.setOutput(w, h);
      applyUpscale();
    },
    setSinglePass(on) { fsr.singlePass = on; },
    setMsaaSamples(samples) {
      if (samples === highSamples) return;
      if (samples === 2) {
        const gl = renderer.getContext() as WebGL2RenderingContext;
        // WebGL may round up a request. Require exact support on both attachments.
        if (![gl.RGBA16F, gl.DEPTH_COMPONENT32F].every(format =>
          gl.getInternalformatParameter(gl.RENDERBUFFER, format, gl.SAMPLES)?.includes(2))) return;
      }
      highSamples = samples;
      applyQuality();
    },
    get envCoverage() { return scenePass.target.samples === 2 ? 2 : scenePass.target.samples ? 1 : 0; },
    setAoWeight(weight) {
      aoWeight = weight;
      gtao.blendIntensity = 0.75 * weight;
      gtao.enabled = !fsr.smooth && scenePass.high && weight > 0.01;
    },
    setBloomSuppressed(on) {
      if (bloomSuppressed === on) return;
      bloomSuppressed = on;
      bloom.enabled = !fsr.smooth && !bloomSuppressed && quality !== 'low';
    },
    setQuality(next) {
      quality = next;
      applyQuality();
    },
    setSmoothMode(on) {
      if (fsr.smooth === on) return;
      fsr.smooth = on;
      applyQuality();
      applySize();
      applyUpscale();
    },
    get smoothActive() { return fsr.smooth; },
    get activeSampleCount() { return scenePass.target.samples; },
    setSize(w, h, pixelRatio) {
      cssW = w; cssH = h; requestedRatio = pixelRatio;
      applySize();
    },
    grade(env, elapsed, close, dip = 0) {
      const altDeg = THREE.MathUtils.radToDeg(env.sunAltitude);
      // Warm grade from ~22° down through sunset to −4°, so dusk has a real golden hour.
      const golden = THREE.MathUtils.smoothstep(altDeg, -5, 0) * (1 - THREE.MathUtils.smoothstep(altDeg, 8, 24)) * (1 - env.cloud * 0.6);
      const night = env.night;
      const storm = Math.min(1, env.rain * 1.2 + Math.max(0, env.cloud - 0.7));
      const day = Math.max(0, 1 - golden - night - storm);
      const total = day + golden + night + storm || 1;
      for (let i = 0; i < GRADE_KEYS.length; i++) {
        const k = GRADE_KEYS[i];
        tmp[k].set(0, 0, 0)
          .addScaledVector(GRADES.day[k], day / total)
          .addScaledVector(GRADES.golden[k], golden / total)
          .addScaledVector(GRADES.night[k], night / total)
          .addScaledVector(GRADES.storm[k], storm / total);
      }
      const sat = GRADES.day.sat * day / total + GRADES.golden.sat * golden / total
        + GRADES.night.sat * night / total + GRADES.storm.sat * storm / total;
      gu.uLift.value.copy(tmp.lift); gu.uGamma.value.copy(tmp.gamma); gu.uGain.value.copy(tmp.gain);
      gu.uShadowTint.value.copy(tmp.shadow); gu.uHighTint.value.copy(tmp.high);
      gu.uSat.value = sat;
      gu.uVignette.value = close ? 0.20 : 0.3;
      // Match the 21:30 close-view median after the lighter vignette. Leave the meter and night grade alone.
      gu.uNeutralScale.value = close ? 1 - 0.15 * night : 1;
      gu.uGrain.value = 0.018 + night * 0.02;
      gu.uTime.value = elapsed;
      gu.uFlash.value = env.flash * 2.5;
      adapt.night = night;
      gu.uGain.value.multiplyScalar(1 - dip);
      bloom.strength = 0.18 + night * 0.3 + env.flash * 0.3;
    },
    dispose() {
      scenePass.dispose(); gtao.dispose(); gtaoBase.dispose(); gtaoFlip.dispose(); gtao.blendMaterial.dispose();
      bloom.dispose();
      output.dispose(); fxaa.dispose(); adapt.dispose(); fsr.dispose();
      black.dispose(); seed.dispose();
      composer.dispose();
    },
  };
}
