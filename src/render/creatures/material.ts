// Chimp body material: instanced GPU skinning from a float texture (one row
// per animal, laid out by rig.ts ROW: bone matrices, then parameter texels), fur/skin shading with
// strand noise, a dual-lobe anisotropic hair highlight (Kajiya–Kay with
// Scheuermann's shifted tangents) on every direct light, rim fuzz lit by the
// actual irradiance (so it never glows at night), wet clumping and gloss,
// piloerection (stage W8: a signed coat value, on end or sleek, that moves the surface by centimetres), the belly,
// flanks and breath of the body's state (W8), swelling, graying, balding, the infant tail tuft and a mouth
// seam that darkens when the jaw opens. Eyes are dark and glossy with no
// emissive term: chimpanzees have no tapetum lucidum. Optional halo shells
// (LOD0, 'high') add silhouette fuzz.
import * as THREE from 'three';
import { EAR, EYE } from './body';
import { ARM_ABDUCT, B, ROW, ROW_TEXELS, abductArm, joint } from './rig';

const g = (x: number) => x.toFixed(5); // a number as a GLSL float literal
/** The eye paint fades out between these distances outside the eyeball sphere (m, bind space; stylization). */
export const EYE_RIM = [0.0008, 0.0022] as const;
/** Extra depth of that rim straight in front of the iris, and the distances from the eye's axis between which it fades (m; stylization). */
export const EYE_FRONT = [0.0016, 0.0085, 0.0115] as const;
/** Bind-space landmarks the shaders paint from: the shoulder the arm's bind abduction turns about, and the palm and
 * the fingertip a groomer's hand presses the coat with. Shared with the WebGPU material (webgpu/tsl-chimp.ts). */
export const SHOULDER = joint('uarmL');
export const PALM = abductArm([0.242, 0.406, -0.022]);
export const FINGERTIP = abductArm([-0.244, 0.267, -0.026]);

export interface ChimpMaterials {
  material: THREE.MeshStandardMaterial;
  /** Halo-shell variant of the same shading (LOD0 silhouette fuzz): alpha-to-coverage strand tips, no shadows. */
  shell: THREE.MeshStandardMaterial;
  depth: THREE.MeshDepthMaterial;
  texture: THREE.DataTexture;
  data: Float32Array;
  uniforms: { uWet: { value: number }; uTime: { value: number }; uFill: { value: THREE.Color }; uRim: { value: THREE.Color }; uExposure: { value: number }; uSkyBounce: { value: number } };
}

const PARS_VERTEX = /* glsl */`
uniform highp sampler2D uBones;
attribute float aSlot;
attribute vec4 aSkinIndex;
attribute vec4 aSkinWeight;
attribute vec4 aRegA;
attribute vec4 aRegB;
attribute vec4 aRegC;
mat4 cBone(int slot, float idx) {
  int x = int(idx + 0.5) * 4;
  return mat4(texelFetch(uBones, ivec2(x, slot), 0), texelFetch(uBones, ivec2(x + 1, slot), 0), texelFetch(uBones, ivec2(x + 2, slot), 0), texelFetch(uBones, ivec2(x + 3, slot), 0));
}
// Inverse transpose up to length. Blended rotations can collapse an axis at a folded joint.
vec3 cSkinNormal(mat3 m, vec3 n) {
  vec3 a = m[0], b = m[1], c = m[2];
  vec3 bc = cross(b, c);
  float det = dot(a, bc);
  if (abs(det) < 1e-6) {
    vec3 fallback = m * n;
    return dot(fallback, fallback) > 1e-12 ? normalize(fallback) : n;
  }
  return normalize(mat3(bc, cross(c, a), cross(a, b)) * n) * sign(det);
}
// Value noise of the bind position for the raised coat's locks (W8): two octaves with cells of about 4 and 2 cm across
// and more than twice that along the hair (stylization). The fragment code repeats it.
float cVHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float cVNoise(vec3 x) {
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(cVHash(i), cVHash(i + vec3(1,0,0)), f.x), mix(cVHash(i + vec3(0,1,0)), cVHash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(cVHash(i + vec3(0,0,1)), cVHash(i + vec3(1,0,1)), f.x), mix(cVHash(i + vec3(0,1,1)), cVHash(i + vec3(1,1,1)), f.x), f.y), f.z);
}
float cTuft(vec3 p) { return smoothstep(0.25, 0.75, 0.65 * cVNoise(p * vec3(24.0, 10.0, 24.0)) + 0.35 * cVNoise(p * vec3(50.0, 22.0, 50.0) + 7.3)); }
`;
/**
 * Stage W8, the body's state in the shared vertex code (all amounts in bind metres; an adult is drawn 1.5 times that).
 * STYLIZATION: how far the coat stands, the belly rounds, the flanks hollow and the ribcage moves is a look chosen to
 * read at 3 to 8 m, not a measurement (docs/staging/w8b-state-on-body.md). That hair stands on end in a display is
 * sourced [M, mullerWrangham2004b]; how far it stands is not.
 * COAT_RAISE: the most a coat on end lifts the surface, at the top of a tuft (it was 6 to 24 mm and could not be seen);
 * COAT_SLEEK: how far a sleeked coat is drawn in; BELLY_FULL and BELLY_EMPTY: the belly at channel +1 and −1 (a
 * pregnancy at term on a full gut reaches +1.8); FLANK: the flanks at ±1; BREATH_CHEST and BREATH_BELLY: half the travel of a resting breath.
 */
export const BODY_STATE = { COAT_RAISE: 0.05, COAT_SLEEK: 0.006, BELLY_FULL: 0.065, BELLY_EMPTY: 0.035, FLANK: 0.03, BREATH_CHEST: 0.006, BREATH_BELLY: 0.008 } as const;
// Shared by the colour, depth and silhouette passes: skin the vertex, then inflate the swelling, raise or sleek the
// coat, round or tuck the belly and flanks and move the ribcage with the breath, so shadows and outlines follow.
const SKIN_VERTEX = /* glsl */`
  int cSlot = int(aSlot + 0.5);
  vec4 cP2 = texelFetch(uBones, ivec2(${ROW.P2}, cSlot), 0);
  vec4 cP3 = texelFetch(uBones, ivec2(${ROW.P3}, cSlot), 0);
  vec4 cP6 = texelFetch(uBones, ivec2(${ROW.P6}, cSlot), 0); // belly, flank, breath, groomer slot + 1
  mat4 cSkin = cBone(cSlot, aSkinIndex.x) * aSkinWeight.x + cBone(cSlot, aSkinIndex.y) * aSkinWeight.y
             + cBone(cSlot, aSkinIndex.z) * aSkinWeight.z + cBone(cSlot, aSkinIndex.w) * aSkinWeight.w;
  float cFurM = 1.0 - clamp(aRegA.x, 0.0, 1.0);
  float cAx = abs(position.x);
  // Coat (W8; P2.x is signed: -1 sleek .. 1 on end, more for an animal that is small on screen). Where it stands: the
  // back and shoulders (the back mask), the lower back at six tenths, the upper arms, tapering down the forearm to
  // nothing at the wrist, and, at half, the crown where it is not bald; nothing on bare skin (face, ears, hands, feet)
  // nor on the belly, which none of the masks reaches.
  // Most of the lift is even, so the animal reads as bigger and rounder in the shoulders; three tenths of it follow a
  // value noise of the bind position, so the outline is shaggy rather than a smooth shell (with more, the mesh, whose
  // vertices are 1 to 3 cm apart, drew lumps). Skipped for the calm majority.
  float cArmM = smoothstep(0.125, 0.165, cAx) * smoothstep(0.5, 0.82, position.y) * (1.0 - smoothstep(1.03, 1.08, position.y));
  float cLowM = (1.0 - smoothstep(-0.07, -0.01, position.z)) * smoothstep(0.55, 0.66, position.y) * (1.0 - smoothstep(0.72, 0.84, position.y)) * (1.0 - smoothstep(0.1, 0.15, cAx));
  float cCrownM = smoothstep(1.15, 1.205, position.y) * (1.0 - smoothstep(0.015, 0.075, position.z)) * (1.0 - clamp(cP2.w * aRegB.z, 0.0, 1.0));
  float cCoatM = cFurM * max(max(aRegC.y, cLowM * 0.6), max(cArmM * 0.9, cCrownM * 0.5));
  float cCoat = 0.0;
  if (cP2.x > 0.004) cCoat = cP2.x * cCoatM * (0.7 + 0.3 * cTuft(position)) * ${g(BODY_STATE.COAT_RAISE)};
  else if (cP2.x < -0.004) cCoat = max(cP2.x, -1.0) * cCoatM * ${g(BODY_STATE.COAT_SLEEK)};
  // Belly and flanks (W8; P6.x belly -1 tucked .. 1 full, to 1.8 with a pregnancy; P6.y flank -1 hollow .. 1), and the
  // breath (P6.z, signed): the front of the abdomen, its sides below the ribs, and the ribcage, all clear of the arms.
  float cBellyM = 1.0 - smoothstep(0.55, 1.2, length(vec3(position.x / 0.135, (position.y - 0.715) / 0.135, (position.z - 0.075) / 0.105)));
  float cFlankM = smoothstep(0.055, 0.105, cAx) * (1.0 - smoothstep(0.135, 0.15, cAx)) * (1.0 - smoothstep(0.6, 1.15, length(vec2((position.y - 0.705) / 0.12, (position.z + 0.005) / 0.115))));
  float cChestM = (1.0 - smoothstep(0.6, 1.2, length(vec3(position.x / 0.15, (position.y - 0.88) / 0.14, (position.z - 0.01) / 0.14)))) * (1.0 - smoothstep(0.135, 0.155, cAx));
  float cBody = cBellyM * (max(cP6.x, 0.0) * ${g(BODY_STATE.BELLY_FULL)} + min(cP6.x, 0.0) * ${g(BODY_STATE.BELLY_EMPTY)}) + cFlankM * cP6.y * ${g(BODY_STATE.FLANK)}
              + cP6.z * (cChestM * ${g(BODY_STATE.BREATH_CHEST)} + cBellyM * ${g(BODY_STATE.BREATH_BELLY)});
  // The infant's tail tuft (cP2.y < 0) stands 16 mm proud in bind metres so it shows from the side too (stylization).
  vec3 cPos = position + normal * (cCoat + cBody + max(cP2.y, 0.0) * aRegA.w * 0.05 * (0.6 + 0.4 * aRegA.w) + max(-cP2.y, 0.0) * aRegB.x * 0.016);
`;

/**
 * Occluded-silhouette materials: drawn only where the animal is hidden (GreaterDepth), so chimps under
 * the canopy stay legible from the RTS camera. The fill is the community colour pushed to full
 * saturation; the outline pass expands the same skinned mesh a few pixels in screen space and draws it
 * dark first. A view-space bias keeps an animal's own limbs from triggering it.
 */
export function createSilhouetteMaterial(texture: THREE.DataTexture, outline: boolean, uniforms: { uOpacity: { value: number }; uViewport: { value: THREE.Vector2 }; uBias: { value: number }; uLine: { value: THREE.Color }; uFillK: { value: number }; uLens?: { value: THREE.Vector4 }; uLensAspect?: { value: number } }) {
  const m = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, depthFunc: THREE.GreaterDepth, fog: false });
  m.onBeforeCompile = shader => {
    shader.uniforms.uBones = { value: texture };
    shader.uniforms.uOpacity = uniforms.uOpacity;
    shader.uniforms.uViewport = uniforms.uViewport;
    shader.uniforms.uBias = uniforms.uBias;
    shader.uniforms.uLine = uniforms.uLine;
    shader.uniforms.uFillK = uniforms.uFillK;
    shader.uniforms.uLens = uniforms.uLens ?? { value: new THREE.Vector4() };
    shader.uniforms.uLensAspect = uniforms.uLensAspect ?? { value: 1.6 };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
${PARS_VERTEX}
attribute vec3 aTint;
uniform vec2 uViewport; uniform float uBias; uniform vec4 uLens; uniform float uLensAspect;
varying vec3 vTint; varying float vRim; varying float vLens;`)
      .replace('#include <begin_vertex>', `${SKIN_VERTEX}
  vTint = aTint;
  vec3 transformed = (cSkin * vec4(cPos, 1.0)).xyz;
  vec3 wn = cSkinNormal(mat3(cSkin), normal);`)
      .replace('#include <project_vertex>', `vec4 mvPosition = modelViewMatrix * vec4(transformed, 1.0);
  vec3 vn = normalize(mat3(viewMatrix) * wn);
  vRim = 1.0 - abs(vn.z);
  mvPosition.z += uBias; // only occluders well in front count (canopy, nests), not neighbours or own limbs
  gl_Position = projectionMatrix * mvPosition;
  // Inside the canopy lens the animal is seen directly: no fill, the outline alone marks what is still covered.
  vLens = uLens.w * (1.0 - smoothstep(0.7, 1.0, length((gl_Position.xy / gl_Position.w - uLens.xy) * vec2(uLensAspect, 1.0)) / max(uLens.z, 1e-4)));
  ${outline ? `vec2 sn = normalize((projectionMatrix * vec4(vn, 0.0)).xy + 1e-5);
  gl_Position.xy += sn * 2.6 * 2.0 / uViewport * gl_Position.w;` : ''}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
uniform float uOpacity; uniform vec3 uLine; uniform float uFillK; varying vec3 vTint; varying float vRim; varying float vLens;`)
      .replace('#include <opaque_fragment>', outline
        ? 'gl_FragColor = vec4(uLine, uOpacity * 0.9 * mix(smoothstep(0.6, 0.92, vRim), 1.0, step(0.99, uFillK)));'
        : `gl_FragColor = vec4(vTint * (0.85 + 0.35 * vRim), uOpacity * uFillK * (1.0 - 0.86 * vLens));`);
  };
  m.customProgramCacheKey = () => `mgogo-chimp-xray-v10-${outline ? 1 : 0}`;
  return m;
}

const tangentBasis = `
vec3 cPerp(vec3 n) {
  vec3 a = abs(n);
  vec3 basis = a.x <= min(a.y,a.z) ? vec3(1,0,0) : (a.y < a.z ? vec3(0,1,0) : vec3(0,0,1));
  return normalize(cross(n, basis));
}`;

export function createChimpMaterials(capacity: number): ChimpMaterials {
  const data = new Float32Array(ROW_TEXELS * capacity * 4);
  const texture = new THREE.DataTexture(data, ROW_TEXELS, capacity, THREE.RGBAFormat, THREE.FloatType);
  texture.minFilter = texture.magFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  // Creature-only lighting aids (set per frame by the layer): a camera-riding fill, a camera rim and an
  // exposure lift. Black fur under a closed canopy otherwise reads as a faceless silhouette.
  const uniforms = { uWet: { value: 0 }, uTime: { value: 0 }, uFill: { value: new THREE.Color(0, 0, 0) }, uRim: { value: new THREE.Color(0, 0, 0) }, uExposure: { value: 1 }, uSkyBounce: { value: 0 } };
  const material = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.8, metalness: 0 });
  material.defines = { MGOGO_CREATURE: '' };
  const multisample = { value: true };
  const patch = (shader: THREE.WebGLProgramParametersWithUniforms) => {
    shader.uniforms.uBones = { value: texture };
    shader.uniforms.uWet = uniforms.uWet;
    shader.uniforms.uMultisample = multisample;
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uFill = uniforms.uFill;
    shader.uniforms.uRim = uniforms.uRim;
    shader.uniforms.uExposure = uniforms.uExposure;
    shader.uniforms.uSkyBounce = uniforms.uSkyBounce;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
${PARS_VERTEX}
varying vec4 vRegA; varying vec4 vRegB; varying vec4 vRegC; varying vec3 vBind;
varying vec4 vP0; varying vec4 vP1; varying vec4 vP2; varying vec4 vP3; varying vec4 vP4; varying vec4 vP5; varying vec3 vHairT;
varying float vCoat;
varying vec3 vCornea;
attribute float aLodFade; varying float vLodFade;
${tangentBasis}
vec3 cRestT(vec3 n, float y) {
  vec3 down = n * n.y - vec3(0,1,0);
  float len = length(down);
  vec3 t = len > 1e-5 ? down / len : cPerp(n);
  if (n.y <= -0.5 || y <= 1.105) return t;
  vec3 cap = vec3(0,0,-1) + n.z * (n + vec3(0,1,0)) / (1.0 + n.y);
  float w = smoothstep(1.105, 1.17, y);
  if (len <= 1e-5 || w >= 1.0) return cap;
  float angle = w * atan(dot(cross(t,cap),n), dot(t,cap));
  return t * cos(angle) + cross(n,t) * sin(angle);
}
#ifdef MGOGO_SHELL
attribute float aShell;
uniform float uWet;
varying float vShellK;
#endif`)
      .replace('#include <beginnormal_vertex>', `${SKIN_VERTEX}
  if (aRegC.w == -2.0) cPos += aRegC.xyz * clamp(cP3.z, 0.0, 1.0);
  vec3 objectNormal = cSkinNormal(mat3(cSkin), normal);
  vRegA = aRegA; vRegB = aRegB; vRegC = aRegC; vBind = position; vLodFade = aLodFade;
  vP0 = texelFetch(uBones, ivec2(${ROW.P0}, cSlot), 0);
  vP1 = texelFetch(uBones, ivec2(${ROW.P1}, cSlot), 0);
  vP2 = cP2; vP3 = cP3;
  vP4 = texelFetch(uBones, ivec2(${ROW.P4}, cSlot), 0);
  vP5 = texelFetch(uBones, ivec2(${ROW.P5}, cSlot), 0);
  vCoat = cP2.x * cCoatM; // W8: how far the coat stands (or lies sleek) here, for its shading
  // Interpolate the radius vector, not unit normals on the polygonal eyelids.
  vec3 eyeCenter = vec3(sign(position.x) * ${g(EYE.c[0])}, ${g(EYE.c[1])}, ${g(EYE.c[2])});
  vCornea = mat3(viewMatrix) * mat3(cSkin) * (position - eyeCenter);
  vec3 cT = mat3(cSkin) * cRestT(normalize(normal), position.y);`)
      .replace('#include <begin_vertex>', `vec3 transformed = (cSkin * vec4(cPos, 1.0)).xyz;
  // Sample the drawn supporting palm and distal finger pad. P7 suppresses pressure
  // during the return even if the tips are still inside the soft contact radius.
  float tipCompression = 0.0;
  if (cP6.w > 0.0) {
    int groomer = int(cP6.w) - 1;
    mat4 left = cBone(groomer, ${g(B.handL)});
    mat4 right = cBone(groomer, ${g(B.fingR2)});
    vec4 stroke = texelFetch(uBones, ivec2(${ROW.P7}, cSlot), 0);
    vec3 dl = transformed - (left * vec4(${PALM.map(g).join(', ')}, 1.0)).xyz;
    vec3 dr = transformed - (right * vec4(${FINGERTIP.map(g).join(', ')}, 1.0)).xyz;
    float span = max(0.001, 0.09 * length(left[1].xyz));
    float hold = stroke.w * (1.0 - smoothstep(0.3 * span, span, length(dl)));
    float comb = 1.0 - smoothstep(0.24 * span, 0.90 * span, length(dr));
    tipCompression = cFurM * max(0.55 * hold, comb * length(stroke.xyz));
    // Hair has an axis, not a directed arrow. Bend toward the nearer orientation
    // so a downward stroke cannot cancel an upward strand.
    vec3 sweep = stroke.xyz - objectNormal * dot(objectNormal, stroke.xyz);
    cT += sweep * (dot(cT, sweep) < 0.0 ? -1.0 : 1.0) * (1.4 * length(cT) * cFurM * comb);
    vCoat = mix(vCoat, -0.65, tipCompression);
  }
  cT -= objectNormal * dot(objectNormal, cT);
  vHairT = mat3(viewMatrix) * (dot(cT, cT) > 1e-10 ? normalize(cT) : cPerp(objectNormal));
  #ifdef MGOGO_SHELL
    // Halo shell: the skinned surface pushed out along its normal, shorter when wet or on bare skin.
    vShellK = aShell;
    // W8: the strand tips stand further out over a raised coat (up to 2.2 times) and lie in on a sleeked one (stylization).
    transformed += objectNormal * aShell * (1.0 - 0.65 * tipCompression) * (0.004 + 0.007 * (1.0 - clamp(aRegA.x, 0.0, 1.0))) * mix(1.0, 0.55, uWet) * (1.0 + clamp(cP2.x, 0.0, 1.0) * 1.2 * cCoatM + clamp(cP2.x, -1.0, 0.0) * 0.7) * length(cSkin[1].xyz);
  #endif`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
uniform float uWet; uniform float uTime; uniform vec3 uFill; uniform vec3 uRim; uniform float uExposure; uniform float uSkyBounce;
varying vec3 vCornea;
varying vec4 vRegA; varying vec4 vRegB; varying vec4 vRegC; varying vec3 vBind;
varying vec4 vP0; varying vec4 vP1; varying vec4 vP2; varying vec4 vP3; varying vec4 vP4; varying vec4 vP5;
float cHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float cNoise(vec3 x) {
  vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(cHash(i), cHash(i + vec3(1,0,0)), f.x), mix(cHash(i + vec3(0,1,0)), cHash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(cHash(i + vec3(0,0,1)), cHash(i + vec3(1,0,1)), f.x), mix(cHash(i + vec3(0,1,1)), cHash(i + vec3(1,1,1)), f.x), f.y), f.z);
}
${tangentBasis}
float cResolved(vec3 p, float lo, float hi) {
  vec3 w = fwidth(p);
  return 1.0 - smoothstep(lo, hi, max(w.x, max(w.y, w.z)));
}
float cFiltered(vec3 p) { return 0.5 + (cNoise(p) - 0.5) * cResolved(p, 0.2, 0.5); }
float cBayer(vec2 p) {
  const int ranks[16] = int[16](0,8,2,10, 12,4,14,6, 3,11,1,9, 15,7,13,5);
  ivec2 q = ivec2(mod(floor(p), 4.0));
  return (float(ranks[q.y * 4 + q.x]) + 0.5) / 16.0;
}
uniform bool uMultisample;
vec3 gHairN, gHairT;
vec3 gKey = vec3(0.0);
varying vec3 vHairT; varying float vLodFade; varying float vCoat;
#ifdef MGOGO_SHELL
varying float vShellK;
#endif
// Hair lobes, set in main before lighting and accumulated per direct light.
float gHairK = 0.0; float gHairShift = 0.0; vec3 gHairTint = vec3(0.0); vec3 gHairSpec = vec3(0.0); float gHairWet = 0.0;`)
      .replace('#include <lights_physical_pars_fragment>', `#include <lights_physical_pars_fragment>
#undef RE_Direct
// Kajiya–Kay hair highlight with Scheuermann's two shifted lobes: a sharp white one toward the tip and a broad,
// pigment-tinted one toward the root; noise shifts break them into strands. Wet fur tightens and brightens.
void RE_Direct_Hair( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
  RE_Direct_Physical( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
  #if NUM_DIR_LIGHTS > 0
    // Three applies the directional shadow before RE_Direct. The first light is the sun/moon.
    if (all(equal(directLight.direction, directionalLights[0].direction))) gKey = directLight.color;
  #endif
  if ( gHairK < 0.01 ) return;
  vec3 H = directLight.direction + geometryViewDir;
  if (dot(H, H) < 1e-8) return;
  H = normalize(H);
  vec3 T1 = normalize( gHairT + gHairN * ( 0.12 + gHairShift ) );
  vec3 T2 = normalize( gHairT + gHairN * ( -0.18 + gHairShift ) );
  float d1 = dot( T1, H ), d2 = dot( T2, H );
  // Lobe widths and weights are a look, not a measurement (stylization). W3: both lobes are wider than they were
  // (exponents halved, about 1.4 times the width) and weigh about 0.7 of what they did, so the highlight carries
  // the same light as a soft band; the wet tip lobe is a third of its old weight, so wet fur is a dark sheen, not
  // chrome.
  float e1 = mix( 40.0, 80.0, gHairWet ), e2 = mix( 12.0, 24.0, gHairWet );
  float s1 = pow( sqrt( max( 0.0, 1.0 - d1 * d1 ) ), e1 ), s2 = pow( sqrt( max( 0.0, 1.0 - d2 * d2 ) ), e2 );
  float wrap = smoothstep( -0.15, 0.5, dot( gHairN, directLight.direction ) );
  // Weights ≈ hair Fresnel reflectance (a few percent), so black fur shows a sheen, not paint.
  gHairSpec += directLight.color * wrap * ( s1 * mix( 0.006, 0.018, gHairWet ) + s2 * gHairTint * 0.005 );
}
#define RE_Direct RE_Direct_Hair`)
      .replace('#include <color_fragment>', `
  float cPart = round(-vRegC.w);
  float cSkinM = clamp(vRegA.x + vP2.w * vRegB.z, 0.0, 1.0);
  float cFur = 1.0 - cSkinM;
  float cWet0 = uWet * cFur;
  float crown = smoothstep(1.105, 1.17, vBind.y) * cFur;
  vec3 clumpP = vBind * vec3(60.0, 9.0, 60.0);
  float rawClump = cNoise(clumpP), clumpK = cResolved(clumpP, 0.18, 0.5);
  float cClump = mix(0.5, rawClump, clumpK);
  vec3 strandP = vBind * vec3(300.0, 22.0, 300.0) + vec3(3.0 * rawClump, 0.0, 0.0);
  float rawStrand = cNoise(strandP), cStrandK = cResolved(strandP, 0.18, 0.5);
  float cStrand = mix(0.5, rawStrand, cStrandK);
  float cStrandV = cStrand;
  // Wet hair clumps into dark wicks with lighter partings.
  cStrandV = mix(cStrandV, smoothstep(0.35, 0.65, cClump), cWet0 * 0.6);
  vec3 cFurCol = vP0.rgb * (0.7 + 0.5 * cStrandV) * (0.82 + 0.36 * cClump);
  // Ventral chest and belly: sparse hair over dark skin, not a furred sheen.
  float cVent = smoothstep(0.035, 0.085, vBind.z) * smoothstep(0.6, 0.68, vBind.y) * (1.0 - smoothstep(0.96, 1.02, vBind.y)) * (1.0 - smoothstep(0.085, 0.125, abs(vBind.x)));
  vec3 cBelly = mix(vP1.rgb * 0.5, vP0.rgb * 0.9, 0.35 + 0.35 * cStrandV);
  cFurCol = mix(cFurCol, cBelly, cVent * 0.85);
  // Keep the individual coat value and strand detail. Pull red and blue
  // extremes toward umber before applying the silver and infant markings.
  float coatValue = dot(cFurCol, vec3(0.2126, 0.7152, 0.0722));
  cFurCol = mix(cFurCol, coatValue * vec3(1.14, 0.98, 0.78), 0.46);
  // Graying: soft grizzled patches (low-frequency only), strongest on the lower back, thighs and chin —
  // grizzled means mixed dark and pale hairs, so the patch colour is a muted brown-grey average.
  float cPatch = cFiltered(vBind * 5.0) * 0.6 + cFiltered(vBind * 11.0) * 0.4;
  float cGray = vP0.a * clamp(vRegB.y * 0.7 + 0.25, 0.0, 1.0) * smoothstep(0.42, 0.72, cPatch + vRegB.y * 0.15) * (0.85 + 0.3 * cClump);
  cGray = clamp(cGray * (1.0 - cVent * 0.6), 0.0, 0.6);
  cFurCol = mix(cFurCol, vec3(0.15, 0.14, 0.125), cGray);
  // P2.y packs swelling (>0, adult females) or the infant tail tuft (<0); P2.z is the pale chin beard.
  // The tuft's edge is broken by the strand and clump noise so it reads as white hairs among dark ones, not a disc
  // (stylization).
  float cTuft = max(-vP2.y, 0.0) * smoothstep(0.3, 0.75, vRegB.x * (0.55 + 0.9 * cStrandV) + 0.25 * (cClump - 0.5));
  cFurCol = mix(cFurCol, vec3(0.78, 0.76, 0.70) * (0.8 + 0.3 * cStrand), clamp(cTuft, 0.0, 1.0));
  cFurCol = mix(cFurCol, vec3(0.46, 0.44, 0.40) * (0.75 + 0.5 * cStrand), clamp(vP2.z * (cPart == 9.0 ? 0.0 : vRegC.z) * (0.4 + 0.8 * cStrand), 0.0, 0.85));
  vec2 pores = vec2(cNoise(vBind * 90.0), cNoise(vBind * 260.0)) - 0.5;
  vec2 poreK = vec2(0.6 * cResolved(vBind * 90.0, 0.2, 0.5), 0.4 * cResolved(vBind * 260.0, 0.2, 0.5));
  float cMottle = 0.5 + dot(pores, poreK);
  float cMot = fract(vP1.a), cGrin = floor(vP1.a) / 15.0;
  vec3 cSkinCol = vP1.rgb * (0.86 + 0.28 * mix(0.5, cMottle, cMot));
  // Age freckling: dark spots on the face, faded out before they alias.
  float cFreck = smoothstep(0.66, 0.8, cNoise(vBind * 320.0)) * cMot * cResolved(vBind * 320.0, 0.3, 0.8);
  cSkinCol *= 1.0 - 0.5 * cFreck;
  // Palms, soles, fingers and toes (bind y < 0.5): thicker, darker skin than the face in juveniles and adults.
  float cLimbSkin = 1.0 - smoothstep(0.45, 0.55, vBind.y);
  float cAdultSkin = vP5.x; // P5.x: hand and foot pigmentation by age (0 infant .. 1 adult)
  cSkinCol *= mix(1.0, 0.62, cLimbSkin * cAdultSkin);
  float palmValue = dot(cSkinCol, vec3(0.2126, 0.7152, 0.0722));
  cSkinCol = mix(cSkinCol, palmValue * vec3(1.22, 0.97, 0.70), 0.68 * cLimbSkin);
  // Skin transitions ride the same bind-space landmarks as the iris and muzzle.
  vec3 cEyeD = vec3(abs(vBind.x) - ${g(EYE.c[0])}, vBind.y - ${g(EYE.c[1])}, vBind.z - ${g(EYE.c[2])});
  float cFace = smoothstep(0.078, 0.105, vBind.z) * cSkinM;
  float socket = cFace * (1.0 - smoothstep(0.52, 1.0, length(cEyeD.xy / vec2(0.027, 0.021))));
  float bridge = cFace * (1.0 - smoothstep(0.3, 1.0, length(vec2(vBind.x, vBind.y - 1.148) / vec2(0.016, 0.025))));
  float apex = cFace * (1.0 - smoothstep(0.4, 1.0, length(vec2(cEyeD.x, vBind.y - 1.189) / vec2(0.033, 0.014))));
  float pigment = mix(0.55, 1.0, cAdultSkin);
  cSkinCol *= 1.0 + pigment * (0.08 * bridge + 0.10 * apex - vec3(0.17, 0.23, 0.25) * socket);
  vec3 cCol = mix(cFurCol, cSkinCol, cSkinM);
  cCol = mix(cCol, vP1.rgb * vec3(0.78, 0.66, 0.66), vRegA.z * 0.8);
  vec2 nose = vec2(abs(vBind.x) - 0.0085, (vBind.y - 1.1285) * 1.6);
  float nostril = (1.0 - smoothstep(0.0028, 0.0048, length(nose))) * smoothstep(0.136, 0.14, vBind.z) * cSkinM;
  cCol *= 1.0 - 0.8 * nostril;
  {
    // Fingers and toes are one slab in the mesh (2 cm digits cannot exist at 9 to 33 mm mesh spacing), so the gaps
    // between them are drawn as the nostrils are: dark grooves in bind space, faded before they alias (W3; a
    // stylization). Fingers hang down the bind pose from the knuckles; the arm's bind abduction (rig.ts ARM_ABDUCT)
    // is undone first so the grooves run along the fingers. Toes run forward; one more groove sets off the big toe.
    vec2 hp = vec2(abs(vBind.x) - ${g(SHOULDER[0])}, vBind.y - ${g(SHOULDER[1])});
    vec2 hu = vec2(hp.x * ${g(Math.cos(ARM_ABDUCT))} + hp.y * ${g(Math.sin(ARM_ABDUCT))} + ${g(SHOULDER[0])}, -hp.x * ${g(Math.sin(ARM_ABDUCT))} + hp.y * ${g(Math.cos(ARM_ABDUCT))} + ${g(SHOULDER[1])});
    float fx = hu.x - 0.244;
    float fg = min(abs(fx), min(abs(fx - 0.01475), abs(fx + 0.01475)));
    float fingers = (1.0 - smoothstep(0.0007, 0.0024, fg)) * (1.0 - smoothstep(0.35, 0.366, hu.y)) * step(0.24, hu.y) * step(abs(fx), 0.03) * (1.0 - smoothstep(0.35, 0.9, fwidth(fx) / 0.0024));
    float tx = abs(vBind.x);
    float tg = min(abs(tx - 0.0885), min(abs(tx - 0.0995), abs(tx - 0.11)));
    float toes = (1.0 - smoothstep(0.0006, 0.0022, tg)) * smoothstep(0.106, 0.118, vBind.z);
    vec2 ha = vec2(tx - 0.0775, vBind.z - 0.086), hb = vec2(-0.0075, 0.036);
    float hall = (1.0 - smoothstep(0.0007, 0.0024, length(ha - hb * clamp(dot(ha, hb) / dot(hb, hb), 0.0, 1.0))));
    float feet = max(toes, hall) * step(vBind.y, 0.07) * (1.0 - smoothstep(0.35, 0.9, fwidth(tx) / 0.0022));
    cCol *= 1.0 - 0.72 * max(fingers, feet) * smoothstep(0.3, 0.7, cSkinM);
    // Ear hollow (concha): painted on the outer face of the solid ear plate (body.ts EAR), darker toward its middle
    // (a stylization: its place, size and colour are not measured).
    vec3 eq = vec3(abs(vBind.x) - ${g(EAR.c[0])}, vBind.y - ${g(EAR.c[1])}, vBind.z - ${g(EAR.c[2])});
    float elx = eq.x * ${g(Math.cos(EAR.rotY))} - eq.z * ${g(Math.sin(EAR.rotY))}, elz = eq.x * ${g(Math.sin(EAR.rotY))} + eq.z * ${g(Math.cos(EAR.rotY))};
    float concha = (1.0 - smoothstep(0.45, 1.0, length(vec2((eq.y - ${g(EAR.concha.c[0])}) / ${g(EAR.concha.r[0])}, (elz - ${g(EAR.concha.c[1])}) / ${g(EAR.concha.r[1])})))) * smoothstep(0.0015, 0.005, elx) * step(length(eq), 0.045);
    cCol = mix(cCol, cCol * vec3(0.3, 0.19, 0.19), concha * (0.7 + 0.25 * smoothstep(-0.012, 0.012, elz)) * cSkinM);
  }
  // Eye gate at full strength: the eyeball's own sphere in bind space (body.ts EYE) with a rim of 1 to 2 mm, which
  // draws the lid line up close. Straight in front of the iris the rim is 1.6 mm deeper (EYE_FRONT): nothing but
  // the eyeball lies there on the fine levels, and it takes in the eyeball that the coarser levels thicken. The gate
  // used to be a per-vertex mask that is a weight-normalised mean over nearby primitives and stays under one half
  // on the eyeball at every level, so most of what was drawn there was the face colour: dark on an adult's dark
  // face, nothing on a pale young one (W3).
  float cEyeA = ${g(EYE.r + EYE_RIM[0])} + ${g(EYE_FRONT[0])} * (1.0 - smoothstep(${g(EYE_FRONT[1])}, ${g(EYE_FRONT[2])}, length(cEyeD.xy)));
  float eyeBlink = clamp(vP3.z, 0.0, 1.0);
  float cEye = 1.0 - smoothstep(cEyeA, cEyeA + ${g(EYE_RIM[1] - EYE_RIM[0])}, length(cEyeD));
  if (cPart >= 2.0 && cPart != 3.0) cEye = 0.0;
  // The upper lid crosses most of the iris. Both margins meet on the same curved crease.
  float cLid = vP5.z > 0.004 ? 1.0 - (1.0 - eyeBlink) * (1.0 - vP5.z) : eyeBlink;
  float cSpan = cEyeD.x / ${g(EYE.r)};
  float cArch = max(0.0, 1.0 - cSpan * cSpan);
  float cCrease = -0.0018 * cArch + 0.00065 * cSpan;
  float cUpper = cCrease + 0.0100 * cArch * (1.0 - cLid);
  float cLower = cCrease - 0.0042 * cArch * (1.0 - eyeBlink);
  float cMargin = min(cUpper - cEyeD.y, cEyeD.y - cLower);
  float cAA = clamp(fwidth(cEyeD.y), 0.00045, 0.0016);
  float cGlobe = cEye * smoothstep(0.0, 0.003, cEyeD.z);
  cLid = 1.0 - smoothstep(0.0, cAA, cMargin);
  cCol *= 1.0 - 0.55 * cGlobe * (1.0 - smoothstep(0.0, 0.0015 + cAA, abs(cMargin)));
  cEye *= 1.0 - cLid;
  // Largest footprint is conservative on a foreshortened eye. Take derivatives
  // before any discard, in the actual render target (including portraits).
  float eyePx = ${g(EYE.r)} / max(1e-6, max(length(dFdx(vBind)), length(dFdy(vBind))));
  float cornea = cEye * smoothstep(8.0, 12.0, eyePx) * smoothstep(0.0, 0.006, cEyeD.z);
  // Stage AAA (L): a wet tear line just outside the eye along the lid margins, fullest along the lower lid and fading
  // round the upper one, so the eye sits in a moist socket instead of reading as a dry bead. Only on the front of the
  // eye, only while it is open, and only where the eye spans enough pixels to draw a line that thin (stylization).
  float cTearD = cMargin + 0.00035;
  float cTear = cGlobe * cArch * (1.0 - smoothstep(0.0, 0.0011, abs(cTearD))) * mix(0.4, 1.0, (1.0 - smoothstep(-0.004, 0.002, cEyeD.y)))
    * smoothstep(-0.004, 0.002, cEyeD.z) * (1.0 - eyeBlink) * (1.0 - vP5.z) * cSkinM * (1.0 - cEye) * smoothstep(5.0, 9.0, eyePx);
  cCol *= 1.0 - 0.22 * cTear;
  vec3 corneaN = vec3(0.0);
  {
    // Iris and pupil painted in bind space around each eye's forward axis (eyes turn with the head).
    // P4.xy: gaze yaw/pitch in the head frame; the iris slides toward it (mirrored for the right eye).
    // P5.y: the young animal's larger, darker iris (0 adult; creatures.ts writeParams; a stylization).
    vec2 cGaze = vP4.xy * 0.0078;
    vec2 e = vec2(abs(vBind.x) - ${g(EYE.c[0])} - cGaze.x * sign(vBind.x), vBind.y - ${g(EYE.c[1])} - cGaze.y);
    float r = length(e) / (1.0 + vP5.y);
    float fwd = smoothstep(0.108, 0.121, vBind.z);
    float angle = r > 1e-6 ? atan(e.y, e.x) : 0.0;
    float ring = mix(0.5, cFiltered(vec3(angle * 6.0, r * 900.0, 3.0)),
      smoothstep(0.0, 0.001, r) * (1.0 - smoothstep(3.0, 3.14, abs(angle))));
    // Dark amber-brown iris with a darker limbal ring, near-black pupil, brown-pigmented sclera; the upper lid
    // shades the eye (no emissive: the "glow" was a saturated orange iris).
    // Iris albedo at 0.62 of its old value: it used to show through a gate of about one third, so at full strength
    // the old colour read as a bright yellow ring (W3). The factor is a look, not a measurement (stylization).
    vec3 iris = mix(vec3(0.043, 0.022, 0.009), vec3(0.10, 0.053, 0.019), ring) * (0.8 + 0.35 * (1.0 - smoothstep(0.004, 0.009, r)));
    iris *= (1.0 - 0.45 * smoothstep(0.0065, 0.0096, r)) * (1.0 - 1.6 * vP5.y);
    vec3 sclera = vec3(0.028, 0.02, 0.016);
    vec3 eyeCol = mix(sclera, iris, (1.0 - smoothstep(0.0082, 0.0098, r)) * fwd);
    eyeCol = mix(eyeCol, vec3(0.004), (1.0 - smoothstep(0.0034, 0.0042, r)) * fwd);
    eyeCol *= 0.50 + 0.50 * smoothstep(0.0, 0.006, cUpper - cEyeD.y);
    cCol = mix(cCol, eyeCol, cEye);
  }
  float cSwell = clamp(max(vP2.y, 0.0) * 1.6, 0.0, 1.0) * vRegA.w;
  cCol = mix(cCol, vec3(0.62, 0.25, 0.27), cSwell);
  if (cPart == 5.0) cCol = mix(vec3(0.016, 0.006, 0.005), vec3(0.48, 0.41, 0.30), smoothstep(0.02, 0.22, vP3.y));
  else if (cPart == 6.0 || cPart == 7.0) cCol = vec3(0.125, 0.035, 0.030);
  else if (cPart == 8.0) cCol = vec3(0.019, 0.004, 0.006);
  else if (cPart < 2.0) {
    // Open mouth: dark interior along the lip seam; with a grin the seam shows teeth (with gaps).
    float seam = smoothstep(0.15, 0.6, vRegC.x) * clamp(vP3.y * 2.2, 0.0, 1.0);
    float side = abs(vRegC.w * 2.0 - 1.0);                 // 1 at the lips, 0 mid-gap
    float gap = 0.78 + 0.22 * smoothstep(0.15, 0.55, abs(sin(vBind.x * 560.0)));
    vec3 teeth = vec3(0.5, 0.46, 0.36) * gap;
    float upper = smoothstep(0.5, 0.65, vRegC.w);
    float cover = clamp(vP5.w, 0.0, 1.0);
    float band = smoothstep(0.5, 0.78, side) * (1.0 - 0.5 * smoothstep(0.95, 1.0, side));
    float exposed = clamp(cGrin * 1.3, 0.0, 1.0);
    float teethM = band * mix(max(exposed, 0.24 * cover), exposed * (1.0 - cover), upper);
    vec3 inside = mix(vec3(0.045, 0.012, 0.014), teeth, teethM);
    cCol = mix(cCol, inside, seam);
    cCol *= 1.0 - 0.35 * smoothstep(0.6, 1.0, vRegC.x) * (1.0 - seam); // closed-mouth line
  }
  float cWet = uWet * cFur;
  // Stage AAA (L): wet fur darkens to 0.58 of its value (it was 0.46, which sank dark arms and shoulders into one
  // silhouette under storm light; stylization).
  cCol *= mix(1.0, 0.58, cWet);
  float cLum = dot(cCol, vec3(0.3, 0.59, 0.11));
  cCol = mix(cCol, vec3(cLum) * 0.55, vP3.x);
  diffuseColor.rgb = cCol;
  // Hair highlight inputs: fur only (not the pale beard or bare skin), tinted by the pigment for the root lobe.
  // Clumps and strands break the highlight up (a smooth band reads as leather or latex, not hair).
  vec3 fineP = vBind * vec3(640.0, 18.0, 640.0);
  float cFine = cNoise(fineP), cFineK = cResolved(fineP, 0.2, 0.5);
  float cHairMask = min(1.2, mix(0.55, 1.1, smoothstep(0.35, 0.7, cClump)) * mix(1.0, 0.45 + rawStrand, cStrandK) * mix(1.0, 0.5 + 1.0 * cFine, cFineK));
  // W8: hair on end scatters light instead of throwing a sheen, and shows darker between its locks; a sleeked coat
  // lies flat and shines a little more. Amounts are a look (stylization).
  float cUp = clamp(vCoat, 0.0, 1.0), cSleek = clamp(-vCoat, 0.0, 1.0);
  float raised = 0.65 * cFiltered(vBind * vec3(24.0, 10.0, 24.0)) + 0.35 * cFiltered(vBind * vec3(50.0, 22.0, 50.0) + 7.3);
  if (cUp > 0.01) diffuseColor.rgb *= 1.0 - 0.35 * cUp * cFur * (1.0 - smoothstep(0.25, 0.75, raised));
  gHairK = cFur * (1.0 - cVent * 0.7) * (1.0 - cGray * 0.5) * (1.0 - vP3.x * 0.6) * cHairMask * (1.0 - 0.8 * cUp) * (1.0 + 0.5 * cSleek);
  float wickK = cWet * 0.6 * (1.0 - crown);
  gHairShift = (mix(cStrand, smoothstep(0.35, 0.65, cClump), wickK) - 0.5) * 0.3 + (cClump - 0.5) * mix(0.2, 0.04, crown);
  gHairTint = normalize(cFurCol + 1e-4) * 0.9 + 0.1;
  gHairWet = cWet;
  #ifdef MGOGO_SHELL
  {
    vec3 tipP = vBind * vec3(520.0, 34.0, 520.0) + vec3(0.0, 2.0 * rawClump, 0.0);
    float cut = 0.55 + 0.33 * vShellK;
    float tip = smoothstep(cut, cut + 0.12, cNoise(tipP));
    float width = max(fwidth(tip), 1e-4);
    float mean = mix(0.35, 0.20, clamp(3.0 * vShellK - 1.0, 0.0, 1.0)) - 0.12 * max(3.0 * vShellK - 2.0, 0.0);
    #ifdef ALPHA_TO_COVERAGE
      if (uMultisample) tip = clamp((tip - 0.5) / width + 0.5, 0.0, 1.0);
    #endif
    diffuseColor.a = mix(mean * (0.6 + 0.8 * cClump), tip, cResolved(tipP, 0.18, 0.5)) * cFur * (1.0 - cEye) * (1.0 - cVent);
  }
  #endif`)
      .replace('#include <roughnessmap_fragment>', `
  float roughnessFactor = mix(0.86, 0.58, cSkinM) + pigment * (0.09 * socket - 0.06 * bridge - 0.05 * apex + 0.2 * nostril);
  roughnessFactor += 0.16 * cLimbSkin * cSkinM;
  // Stage AAA (L): facial skin is matte over the forehead, brow and cheeks and moist at the lips, the nostril rims and
  // the tear line (stylization).
  float cNostrilRim = (1.0 - smoothstep(0.0046, 0.0078, length(nose))) * (1.0 - nostril) * smoothstep(0.134, 0.14, vBind.z) * cSkinM;
  float cMoist = clamp(max(max(cTear, 0.85 * vRegA.z), cNostrilRim), 0.0, 1.0) * cSkinM;
  roughnessFactor += 0.08 * cFace * (1.0 - cMoist) * (1.0 - cEye) * step(1.05, vBind.y);
  roughnessFactor = mix(roughnessFactor, 0.36, cMoist);
  roughnessFactor = mix(roughnessFactor, 0.2, cTear);
  roughnessFactor = mix(roughnessFactor, 0.48, cWet); // W3: 0.36 mirrored the sun on wet fur (stylization)
  roughnessFactor = mix(roughnessFactor, 0.4, cSwell);
  roughnessFactor = mix(roughnessFactor, 0.48, cEye);
  roughnessFactor = mix(roughnessFactor, 0.16, cornea);`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  {
    vec3 N0 = normalize(normal);
    vec3 T = vHairT - N0 * dot(N0, vHairT);
    float len = length(T);
    gHairK *= smoothstep(0.0, 0.001, len);
    T = len > 1e-5 ? T / len : cPerp(N0);
    float wph = vBind.y * 700.0 + 4.0 * cNoise(vBind * 120.0);
    float brow = 1.0 - 0.5 * smoothstep(1.09, 1.11, vBind.y);
    float faceM = cSkinM * (1.0 - cEye) * step(1.05, vBind.y) * brow;
    float wrK = 0.025 * faceM * (1.0 - smoothstep(0.25, 1.0, fwidth(wph))) * cResolved(vBind * 120.0, 0.2, 0.5);
    vec4 rawHeight = vec4(rawClump, rawStrand, smoothstep(0.35,0.65,rawClump), sin(wph)) - vec4(0.5,0.5,0.5,0.0);
    vec4 weight = vec4(mix(0.75,0.15,crown) * clumpK, 0.25 * (1.0-wickK) * cStrandK, 0.25 * wickK * clumpK, wrK);
    weight.xyz *= cFur;
    vec2 skinWeight = poreK * 0.2 * cSkinM * brow;
    float dhx = dot(dFdx(rawHeight), weight) + dot(dFdx(pores), skinWeight);
    float dhy = dot(dFdy(rawHeight), weight) + dot(dFdy(pores), skinWeight);
    vec3 dpx = dFdx(-vViewPosition), dpy = dFdy(-vViewPosition);
    vec3 r1 = cross(dpy, N0), r2 = cross(N0, dpx);
    float det = dot(dpx, r1);
    vec3 grad = sign(det) * (dhx * r1 + dhy * r2);
    normal = abs(det) < 1e-14 ? N0 : normalize(abs(det) * N0 - grad * 0.0045 * (1.0 - cWet * 0.6) * (1.0 - 0.6 * cSleek));
    if (cornea > 0.0 && dot(vCornea, vCornea) > 1e-10) {
      corneaN = normalize(vCornea);
      normal = normalize(mix(normal, corneaN, cornea * smoothstep(-0.5, 0.0, dot(normal, corneaN))));
    }
    gHairN = normalize(mix(N0, normal, 1.0 - 0.85 * crown));
    T -= gHairN * dot(T,gHairN);
    gHairT = length(T) > 1e-5 ? normalize(T) : cPerp(gHairN);
  }`)
      .replace('#include <lights_fragment_begin>', `
  float threshold = cBayer(gl_FragCoord.xy);
  if (cPart == 9.0) {
    // Taper the card into strands, with a stable phase from its root UV.
    float across = 2.0 * abs(vRegC.x - 0.5);
    float tip = 1.0 - vRegC.z;
    float strand = fract(vRegC.x * 7.0 + vRegC.y + 0.16 * tip);
    if (across + tip * (0.75 + strand) > 0.9 || tip > 0.32 + 0.42 * strand) discard;
  }
  if (threshold < vP3.w || (vLodFade > 0.0 ? threshold >= vLodFade : threshold < -vLodFade)) discard;
  #ifdef MGOGO_SHELL
    float tipThreshold = cBayer(gl_FragCoord.yx + vec2(1.0,2.0));
    #ifdef ALPHA_TO_COVERAGE
      if (uMultisample) tipThreshold = 0.02;
    #endif
    if (diffuseColor.a < tipThreshold) discard;
  #endif
  #include <lights_fragment_begin>`)
      .replace('#include <aomap_fragment>', `
  float ambientOcclusion = mix(vRegB.w, 1.0, cEye * 0.7);
  reflectedLight.indirectDiffuse *= ambientOcclusion;
  reflectedLight.directDiffuse *= mix(1.0, ambientOcclusion, 0.55);
  reflectedLight.indirectSpecular *= ambientOcclusion;
  // Dry hair scatters rather than mirrors: damp and warm-tint the specular lobe on fur (a white GGX lobe
  // turns black fur grey); wet fur gets its gloss back.
  float cSpecK = mix(mix(0.055, 0.19, cWet), 1.0 - 0.56 * cLimbSkin, cSkinM);
  // At a grazing angle the GGX Fresnel and both strand lobes can stack into a silver band.
  float cFacing = smoothstep(0.0, 0.5, abs(dot(normal, normalize(vViewPosition))));
  cSpecK *= mix(0.25, 1.0, max(cFacing, cEye));
  vec3 cSpecTint = mix(vP0.rgb * 6.0 + vec3(0.1), vec3(1.0), clamp(cSkinM + cWet * 0.5, 0.0, 1.0));
  // Replace the unfiltered GGX sun on the eyeball. Keep the scene's prefiltered
  // environment, sampled by the physical shader with the corneal normal.
  reflectedLight.directSpecular *= cSpecK * cSpecTint * (1.0 - cEye);
  cSpecK *= 1.0 - cEye + cornea;
  reflectedLight.indirectSpecular *= cSpecK * cSpecTint * (1.0 - 0.25 * uWet * (1.0 - cEye));`)
      .replace('#include <opaque_fragment>', `
  {
    vec3 V = normalize(vViewPosition);
    vec3 irr = (reflectedLight.directDiffuse + reflectedLight.indirectDiffuse) / max(diffuseColor.rgb, vec3(0.02));
    float ndv = clamp(dot(normal, V), 0.0, 1.0);
    float dimK = 1.0 - vP3.x * 0.6;
    // Use the sky's own colour and intensity where the coat opens to the upper hemisphere.
    // The remaining view fill is diffuse, strongest on faces and only in shade.
    float upW = (transpose(mat3(viewMatrix)) * normal).y;
    float opening = smoothstep(-0.35, 0.65, upW) * ambientOcclusion;
    float lit = dot(irr, vec3(0.3, 0.59, 0.11));
    float shadeK = 1.0 - smoothstep(0.12, 0.9, lit);
    float fillN = mix(0.35, 1.0, ndv);
    vec3 fill = diffuseColor.rgb * uFill * fillN * ambientOcclusion;
    outgoingLight += (fill + 0.65 * opening * reflectedLight.indirectDiffuse) * dimK * shadeK * (1.0 - 0.6 * uWet);
    // A broad skylight through canopy gaps, strongest on upward-facing dark
    // planes. It depends on the hemisphere and the shadowed key, never the eye.
    #if NUM_HEMI_LIGHTS > 0
      vec3 sky = hemisphereLights[0].skyColor;
      float shade = 1.0 - smoothstep(0.05, 0.7, dot(reflectedLight.directDiffuse, vec3(0.3, 0.59, 0.11)) / max(cLum, 0.01));
      vec3 scatter = mix(diffuseColor.rgb, 0.16 * sqrt(max(diffuseColor.rgb, vec3(0.0))), 0.55 * cFur);
      // Bound the lift under bright domes and flashes, preserving sky chromaticity.
      vec3 bounce = sky * min(1.0, 0.55 / max(0.001, dot(sky, vec3(0.3, 0.59, 0.11))));
      outgoingLight += scatter * bounce * (0.32 + 0.68 * opening) * uSkyBounce * shade * dimK * (1.0 - cEye);
      // Stage AAA (L): a wet coat holds a thin film sheen of the overcast sky, on the planes that face up and at grazing
      // angles, so the forearms, shoulders and cheeks keep their shape in rain without the coat turning grey.
      float film = cWet * (1.0 - cEye) * smoothstep(-0.1, 0.8, upW) * (0.15 + 0.85 * pow(1.0 - ndv, 3.0));
      outgoingLight += sky * min(1.0, 0.6 / max(0.001, dot(sky, vec3(0.3, 0.59, 0.11)))) * film * 0.03 * ambientOcclusion * dimK;
    #endif
    if (cornea > 0.0) {
      // Integrate a small key lobe over a pixel, conserving its energy at the cutoff.
      float variance = 0.0025 + 0.25 / (eyePx * eyePx);
      #if NUM_DIR_LIGHTS > 0
        vec3 halfKey = V + directionalLights[0].direction;
        halfKey *= inversesqrt(max(1e-8, dot(halfKey, halfKey)));
        // Fade intensity on the lid. Interpolating the glint direction there
        // would sweep a second bright arc across the rim during a blink.
        float miss = max(0.0, 1.0 - dot(corneaN, halfKey));
        outgoingLight += gKey * (0.0015 / variance) * exp(-miss / variance) * cornea * dimK;
      #endif
      #if NUM_HEMI_LIGHTS > 0
        float reflectedSky = dot(reflect(-V, corneaN), hemisphereLights[0].direction);
        outgoingLight += sky * (0.030 * cornea * dimK) * smoothstep(0.88, 1.0, reflectedSky);
      #endif
    }
    // Keep grazing scatter in proportion to the lit coat, even on black or wet fur.
    float grazing = pow(1.0 - ndv, 2.4);
    vec3 edge = uRim * opening * diffuseColor.rgb * shadeK;
    #if NUM_DIR_LIGHTS > 0
      float back = pow(clamp(dot(-V, directionalLights[0].direction), 0.0, 1.0), 3.0);
      float tips = back * cFur * (0.55 + 0.35 * cStrandV) * mix(1.0, 0.62, cWet);
      edge += gKey * tips * vP0.rgb * (1.0 + 0.5 * cUp - 0.4 * cSleek);
    #endif
    outgoingLight += min(edge, 0.32 * outgoingLight) * grazing * (1.0 - cVent * 0.8) * dimK;
    // Warm subsurface scatter on bare face, ears, hands and feet: wrap light plus backlit transmission.
    float sss = cSkinM * (1.0 - cEye) * mix(0.12, 1.0, step(1.0, vBind.y)); // face and ears; hands and feet barely
    vec3 skinLit = irr * 0.15 + uFill * 0.4 * shadeK;
    outgoingLight += sss * diffuseColor.rgb * vec3(0.55, 0.3, 0.24) * skinLit * dimK;
    #if NUM_DIR_LIGHTS > 0
      outgoingLight += sss * back * gKey * diffuseColor.rgb * vec3(0.9, 0.3, 0.2) * 0.25;
      float ear = 1.0 - smoothstep(0.022, 0.041, length(vec3(abs(vBind.x), vBind.yz) - vec3(${EAR.c.map(g).join(', ')})));
      float wrap = smoothstep(-0.6, 0.55, dot(normal, directionalLights[0].direction));
      outgoingLight += diffuseColor.rgb * gKey * vec3(0.11, 0.042, 0.023) * sss * dimK * (ear + 0.55 * apex) * wrap;
    #endif
    outgoingLight += gHairSpec * gHairK * ambientOcclusion * mix(0.2, 1.0, cFacing) * (1.0 - 0.3 * cWet);
    #ifdef MGOGO_SHELL
      outgoingLight *= mix(0.85, 0.6, vShellK); // tips sit in their neighbours' shadow; no pale veneer
    #endif
    outgoingLight *= uExposure;
  }
  #include <opaque_fragment>`);
  };
  material.onBeforeCompile = patch;
  material.customProgramCacheKey = () => 'mgogo-chimp-v13';
  const shell = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.8, metalness: 0, alphaToCoverage: true });
  shell.defines = { MGOGO_CREATURE: '', MGOGO_SHELL: '' };
  shell.onBeforeCompile = patch;
  shell.onBeforeRender = renderer => {
    const target = renderer.getRenderTarget();
    multisample.value = target ? target.samples > 0 : renderer.capabilities.samples > 0;
  };
  shell.customProgramCacheKey = () => 'mgogo-chimp-shell-v10';
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  depth.colorWrite = false;   // shadow maps sample the depth texture; the packed colour is never read
  depth.onBeforeCompile = shader => {
    shader.uniforms.uBones = { value: texture };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
${PARS_VERTEX}
varying float vFade;`)
      .replace('#include <begin_vertex>', `${SKIN_VERTEX}
  vFade = cP3.w;
  vec3 transformed = (cSkin * vec4(cPos, 1.0)).xyz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying float vFade;`)
      .replace('void main() {', `void main() {
  if (vFade > 0.5) discard;`);
  };
  depth.customProgramCacheKey = () => 'mgogo-chimp-depth-v4';
  return { material, shell, depth, texture, data, uniforms };
}
