// Everything the creature layer draws besides the chimpanzees, for the WebGPU scene.
//
//   lit      props, the perch, nests, remains and the colobus: the physical surface three's standard material gives
//            them on WebGL2, lit through the environment's LightBridge instead of three's light list.
//   overlay  community discs, call rings and listener blips, particles, the selection ring, its tether, the vision fan
//            and the ground spot: ports of the creature layer's GLSL.
//
// The creature layer builds these meshes with WebGL materials and keeps writing their uniforms. Each mesh gets a node
// material here that reads the same uniform holders, so the layer's own code runs unchanged. Its built-in unlit
// materials (party ribbons, bond arcs, chase streaks, memory markers and lines) are left alone: three converts those.
//
// An overlay blends into the colour only. It writes vec4(0) to the motion attachment, which under that attachment's
// material blend keeps the motion, depth and reactivity of what is behind it.
import * as T from 'three/webgpu';
import {
  Fn, attribute, buffer, bumpMap, cameraPosition, cameraProjectionMatrix, cameraViewMatrix, color, diffuseColor, float, instanceColor, instanceIndex,
  mix, mrt, normalGeometry, normalLocal, normalWorld, positionGeometry, positionView, positionWorld, reference, texture, uv, varyingProperty, vec3,
  vec4, wgsl, wgslFn,
} from 'three/tsl';
import { BARK_TILE_M, LIMB_TIP } from '../creatures/props';
import type { LightBridge } from './env-bridge-stub';
import { BRDF } from './tsl-chimp';
import { REACTIVE, sceneOutputs } from './webgpu-post';

type V2 = T.Node<'vec2'>;
type V3 = T.Node<'vec3'>;
type F1 = T.Node<'float'>;
type Holder = { value: unknown };
type Uniforms = Record<string, Holder | undefined>;
type Drawn = T.Mesh | T.Line | T.Points;

const f = (x: number) => x.toFixed(5); // a number as a WGSL float literal

/**
 * Carried props and the colobus move without a motion vector of their own (their last matrices are not kept yet), so
 * the resolve follows the camera's motion on them. Their history is trusted less in exchange.
 */
export const UNTRACKED_REACTIVE = REACTIVE.windTip;

// ---------------------------------------------------------------------------------------------------------------
// Lit solids.

// A dielectric under the bridge's light: Lambert and GGX from the key, the environment through the split sum with its
// multiple-scattering share. occlusion is the bridge's (bent normal, indirect visibility, contact visibility);
// irradiance is toward the normal, before albedo / pi.
const solidShade = wgslFn(/* wgsl */`
fn actorShade(albedo: vec3f, n: vec3f, roughness: f32, view: vec3f, keyDir: vec3f, keyLight: vec3f, occlusion: vec4f, irradiance: vec3f,
    reflection: vec3f) -> vec3f {
  let nv = clamp(dot(n, view), 0.0, 1.0);
  let nl = clamp(dot(n, keyDir), 0.0, 1.0);
  let key = keyLight * occlusion.w;
  let fab = chimpDFG(nv, roughness);
  let single = 0.04 * fab.x + fab.y;
  let lost = 1.0 - (fab.x + fab.y);
  let multi = single * 0.08571 / (1.0 - lost * 0.08571) * lost;
  let ambient = irradiance * 0.31830989;
  return key * nl * (albedo * 0.31830989 + vec3f(chimpGGX(keyDir, view, n, roughness)))
       + (albedo * (1.0 - (single + multi)) * ambient + reflection * single + multi * ambient) * occlusion.z;
}`, [BRDF]);

/** Gives `m` its lit output. three has multiplied the vertex and instance colours into diffuseColor by then. */
function light(m: T.NodeMaterial, bridge: LightBridge, roughness: number, reactive: number, albedo: (base: V3) => V3 = base => base) {
  m.fog = false; // the bridge's air() below is the only fog
  const lit = (Fn(() => {
    const view = cameraPosition.sub(positionWorld).normalize().toVar();
    const key = bridge.keyRadiance.mul(bridge.keyVisibility(positionWorld, normalWorld));
    return solidShade(albedo(diffuseColor.rgb as unknown as V3), normalWorld, float(roughness), view, bridge.keyDir, key, bridge.occlusion(),
      bridge.irradiance(positionWorld, normalWorld), bridge.reflection(view.negate().reflect(normalWorld), float(roughness)));
  })() as unknown as V3).toVar();
  const air = bridge.air(positionWorld);
  m.outputNode = vec4(lit.mul(air.a.oneMinus()).add(air.rgb), 1);
  m.mrtNode = mrt({ motionDepth: sceneOutputs({ reactive }) });
}

/** A prop, a nest, bones or a monkey part: one colour (times the vertex and instance colours) and a roughness. */
function solid(bridge: LightBridge, source: T.MeshStandardMaterial, name: string, reactive: number): T.NodeMaterial {
  const m = new T.NodeMaterial();
  m.name = name;
  m.colorNode = color(source.color);
  m.vertexColors = source.vertexColors; m.side = source.side;
  // three reads this from any material (faceted normals from the surface's screen derivatives).
  (m as T.NodeMaterial & { flatShading: boolean }).flatShading = source.flatShading;
  light(m, bridge, source.roughness, reactive);
  return m;
}

// The limb a perched animal sits on (creatures/props.ts): one cylinder with round caps per instance, scaled to the
// limb's radius (x, z) and length (y). These read the instance's matrix for that scale.
const perchPlace = wgslFn(/* wgsl */`
fn actorPerchPlace(m: mat4x4f, p: vec3f, cap: f32) -> vec3f {
  // A cap vertex sits on its end ring and moves out along the limb by its offset, which is in instance radii.
  let r = length(m[0].xyz);
  let l = max(length(m[1].xyz), 1e-4);
  return (m * vec4f(p.x, p.y + cap * r / l, p.z, 1.0)).xyz;
}`);
const perchNormal = wgslFn(/* wgsl */`
fn actorPerchNormal(m: mat4x4f, n: vec3f, cap: f32) -> vec3f {
  // A cap's normal is a sphere's in world space: undo the instance's stretch along the limb before it is applied.
  let scale = vec3f(dot(m[0].xyz, m[0].xyz), dot(m[1].xyz, m[1].xyz), dot(m[2].xyz, m[2].xyz));
  var o = n;
  if (abs(cap) > 1e-5) { o.y *= sqrt(scale.y) / max(sqrt(scale.x), 1e-4); }
  return (m * vec4f(o / max(scale, vec3f(1e-8)), 0.0)).xyz;
}`);
// xy: where the bark is read, a whole number of tiles round the limb and a per-limb offset along it. z: how much of
// the bark shows; it fades toward each cap's pole, where its columns would pinch into a whorl.
const perchBark = wgslFn(/* wgsl */`
fn actorPerchBark(m: mat4x4f, at: vec2f, y: f32, cap: f32) -> vec3f {
  let r = length(m[0].xyz);
  let l = max(length(m[1].xyz), 1e-4);
  let around = max(1.0, floor(6.2831853 * r / ${f(BARK_TILE_M[0])} + 0.5));
  let seed = fract(dot(m[3].xyz, vec3f(0.131, 0.071, 0.173)));
  var reach = 1.0;
  if (cap >= 0.0) { reach = ${f(LIMB_TIP)}; }
  return vec3f(at.x * around, (y * l + cap * r) / ${f(BARK_TILE_M[1])} + seed * 7.0, 1.0 - smoothstep(0.35, 0.95, abs(cap) / reach));
}`);

function perch(bridge: LightBridge, source: T.MeshStandardMaterial, mesh: T.InstancedMesh): T.NodeMaterial {
  const bark = source.bumpMap;
  if (!bark) throw new Error('The perch material has no bark texture');
  const m = new T.NodeMaterial();
  m.name = 'prop-perch';
  m.colorNode = color(source.color);
  m.vertexColors = source.vertexColors;
  const vBark = varyingProperty('vec3', 'vActorPerchBark');
  const matrices = mesh.instanceMatrix;
  m.positionNode = Fn(() => {
    // three has placed the vertex by the instance already; the cap's offset has to go in before that, so place it again.
    const table = buffer(matrices.array, 'mat4', Math.max(matrices.count, 1)) as unknown as { element(index: T.Node): T.Node<'mat4'> };
    const instance = table.element(instanceIndex).toVar();
    const cap = attribute('aCap', 'float');
    normalLocal.assign(perchNormal(instance, normalGeometry, cap) as unknown as V3);
    vBark.assign(perchBark(instance, uv(), positionGeometry.y, cap) as unknown as V3);
    return perchPlace(instance, positionGeometry, cap);
  })();
  const sample = texture(bark, vBark.xy);
  m.normalNode = bumpMap(sample, vBark.z.mul(source.bumpScale));
  light(m, bridge, source.roughness, REACTIVE.opaque, base => {
    // R: furrow height, G: lichen.
    const k = mix(vec3(0.55, 0, 0), sample.rgb, vBark.z).toVar();
    const furrowed = base.mul(k.x.mul(0.4).add(0.7)).toVar();
    return mix(furrowed, furrowed.mul(vec3(1.06, 1.12, 0.94)).add(vec3(0.03, 0.033, 0.024)), k.y.mul(0.4)) as unknown as V3;
  });
  return m;
}

// ---------------------------------------------------------------------------------------------------------------
// Overlays.

// Fades an accent where it would cross the selected animal's face: the fragment's view ray at the face's depth
// against the head centre (view space; w is the head's radius, 0 for no face to protect).
const FACE = wgsl(/* wgsl */`
fn actorFace(view: vec3f, face: vec4f) -> f32 {
  if (face.w <= 0.0 || face.z >= 0.0) { return 1.0; }
  let offset = view.xy * (face.z / min(view.z, -0.001)) - face.xy;
  return mix(0.18, 1.0, smoothstep(0.7, 1.6, length(offset) / face.w));
}
`);

// Community disc (creatures/social.ts). d: alpha, model-controlled, decision pulse. mode 1 is the strategy view: a
// filled disc with a bright rim and a dark outline; mode 0 a thin ring, drawn about two pixels wide on the
// depth-tested discs (creatures/selection.ts refines those).
function discFn(xray: boolean) {
  return wgslFn(/* wgsl */`
fn actorDisc${xray ? 'Hidden' : ''}(at: vec2f, d: vec4f, tint: vec3f, gold: vec3f, mode: f32) -> vec4f {
  let r = length(at);
  let aa = max(0.0001, 0.5 * fwidth(r));
  if (r > 1.0) { discard; }
  let off = abs(r - 0.84);
  let soft = 1.0 - smoothstep(0.0, 0.1, off);
${xray ? `  let edge = soft;` : `  let halfWidth = clamp(2.0 * aa, 0.012, 0.055);
  let sharp = (1.0 - smoothstep(max(0.0, halfWidth - aa), halfWidth + aa, off)) * min(1.0, halfWidth / aa);
  let edge = mix(sharp, soft, mode);`}
  let outline = 1.0 - smoothstep(0.0, 0.035, abs(r - 0.96));
  var a = max(0.42 * mode * (1.0 - smoothstep(0.75, 1.0, r)), edge * mix(0.7, 0.95, mode));
  var col = mix(tint * 0.85, tint, edge);
  col = mix(col, vec3f(0.02), outline * mode);
  a = max(a, outline * mode * 0.8);
  // Model-controlled animals: a gold inner ring, brighter while a decision pulse plays.
  let ring = d.y * (1.0 - smoothstep(0.0, 0.06, abs(r - 0.62))) * (0.75 + 0.25 * d.z);
  let pulse = d.z * (1.0 - smoothstep(0.0, 0.08, abs(r - (0.4 + 0.55 * (1.0 - d.z)))));
  col = mix(col, gold, clamp(ring + pulse, 0.0, 1.0));
  a = max(a, ring * 0.95 + pulse);
  a *= d.x * ${xray ? '0.8' : '1.0'};
  if (a < 0.004) { discard; }
  return vec4f(col, a);
}`);
}

// Call ring and listener blip (creatures/fx.ts). style: thickness, alpha, jaggedness, fill. With a focus depth, the
// ring is cut around the optical axis at the plane of focus and around the selected body (creatures/selection.ts): a
// wave in front of them passes the depth test even across an opaque torso.
const ringColor = wgslFn(/* wgsl */`
fn actorRing(at: vec2f, style: vec4f, tint: vec3f, view: vec3f, body: vec4f, focusDepth: f32) -> vec4f {
  let angle = atan2(at.y, at.x);
  let r = length(at) + style.z * 0.035 * sin(angle * 23.0) * sin(angle * 7.0 + 1.3);
  let w = max(0.012, style.x);
  let q = (r - (1.0 - w)) / w;
  let fill = style.w * (1.0 - smoothstep(0.0, 1.0, r)) * 0.35;
  var a = (exp(-q * q) + fill) * style.y * (1.0 - smoothstep(0.96, 1.02, r));
  if (focusDepth > 0.0) {
    let ray = view.xy / max(0.001, -view.z);
    a *= smoothstep(1.5, 2.1, length(ray) * focusDepth);
    if (body.w > 0.0 && body.z < 0.0) { a *= smoothstep(0.65, 1.0, length(-body.z * ray - body.xy) / body.w); }
  }
  if (a < 0.003) { discard; }
  return vec4f(tint * a, a);
}`);

// A soft round particle on a camera-facing quad.
const particleColor = wgslFn(/* wgsl */`
fn actorParticle(corner: vec2f, tint: vec4f) -> vec4f {
  let r = dot(corner, corner);
  if (r > 1.0) { discard; }
  return vec4f(tint.rgb, tint.a * (1.0 - r) * (1.0 - r));
}`);

// Selection ring (creatures/selection.ts): one thin contour and a diffuse falloff toward the feet, cut back in the
// close view so the face and hands lead.
const selectionColor = wgslFn(/* wgsl */`
fn actorSelection(at: vec2f, view: vec3f, tint: vec3f, close: f32, strength: f32, face: vec4f) -> vec4f {
  let r = length(at);
  let aa = max(0.0001, 0.5 * fwidth(r));
  let halfWidth = min(1.8 * aa, 0.06);
  let line = (1.0 - smoothstep(max(0.0, halfWidth - aa), halfWidth + aa, abs(r - 0.9))) * min(1.0, halfWidth / aa);
  let glow = smoothstep(0.57, 0.9, r) * (1.0 - smoothstep(0.9 - aa, 0.9 + aa, r));
  let alpha = 0.87 * line + mix(0.13, 0.035, close) * glow;
  if (alpha < 0.01 || r > 1.0) { discard; }
  return vec4f(tint, min(1.0, alpha) * 0.95 * strength * actorFace(view, face));
}`, [FACE]);

// Dashed tether from the selected animal to its target.
const tetherColor = wgslFn(/* wgsl */`
fn actorTether(along: f32, view: vec3f, tint: vec3f, strength: f32, face: vec4f, goal: vec4f) -> vec4f {
  if (along - 0.6 * floor(along / 0.6) > 0.35) { discard; }
  return vec4f(tint, 0.7 * strength * min(actorFace(view, face), actorFace(view, goal)));
}`, [FACE]);

// Vision fan: r is 0 at the animal and 1 at the rim, a runs 0 to 1 across the field of view.
const fanColor = wgslFn(/* wgsl */`
fn actorFan(r: f32, a: f32, time: f32, fillK: f32) -> vec4f {
  let side = 1.0 - smoothstep(0.0, 0.03, min(a, 1.0 - a));
  let arc = 1.0 - smoothstep(0.0, 0.025, abs(r - 0.985));
  let fill = 0.10 * fillK * (1.0 - r * 0.6) * smoothstep(0.0, 0.08, r);
  let sweep = (1.0 - smoothstep(0.0, 0.06, abs(r - fract(time * 0.18)))) * 0.1 * (1.0 - r);
  return vec4f(0.78, 0.78, 0.8, fill + sweep + max(side * 0.35, arc * 0.65));
}`);

// Ground spot under an animal that is up a tree.
const spotColor = wgslFn(/* wgsl */`
fn actorSpot(at: vec2f, tint: vec3f, alpha: f32) -> vec4f {
  let r = length(at);
  let aa = max(0.005, 0.5 * fwidth(r));
  let ring = 1.0 - smoothstep(max(0.0, 0.055 - aa), 0.055 + aa, abs(r - 0.74));
  let a = max(ring, 0.22 * (1.0 - smoothstep(0.35, 0.8, r))) * alpha;
  if (a < 0.004 || r > 1.0) { discard; }
  return vec4f(tint, a);
}`);

/** The creature layer's uniform holder of that name, read where it lives. */
function held(uniforms: Uniforms, name: string, type: string): T.Node {
  const holder = uniforms[name];
  if (!holder) throw new Error(`The creature layer's material has no uniform ${name}`);
  return reference('value', type, holder) as unknown as T.Node;
}

/** An unlit, blended material with the source's depth and blend state. */
function overlay(name: string, source: T.Material): T.NodeMaterial {
  const m = new T.NodeMaterial();
  m.name = name;
  m.transparent = true; m.depthWrite = false; m.fog = false;
  m.depthTest = source.depthTest; m.depthFunc = source.depthFunc; m.side = source.side; m.blending = source.blending;
  m.forceSinglePass = source.forceSinglePass;
  // The device's depth is reversed, and three passes the offset on as it is: toward the eye has the other sign there.
  m.polygonOffset = source.polygonOffset; m.polygonOffsetFactor = -source.polygonOffsetFactor; m.polygonOffsetUnits = -source.polygonOffsetUnits;
  m.mrtNode = mrt({ motionDepth: vec4(0) });
  return m;
}

const centred = () => uv().mul(2).sub(1) as unknown as V2;

function disc(source: T.ShaderMaterial): T.NodeMaterial {
  const xray = source.depthFunc === T.GreaterDepth, u = source.uniforms as Uniforms;
  const m = overlay(xray ? 'social-disc-hidden' : 'social-disc', source);
  // Hidden discs show only behind occluders well in front (the canopy), not behind the animal itself.
  if (xray) m.vertexNode = cameraProjectionMatrix.mul(vec4(positionView.xy, positionView.z.add(1.2), 1));
  m.outputNode = discFn(xray)(centred(), attribute('aDisc', 'vec4'), instanceColor, held(u, 'uGold', 'color'), held(u, 'uMode', 'float'));
  return m;
}

function ring(source: T.ShaderMaterial): T.NodeMaterial {
  const u = source.uniforms as Uniforms;
  const m = overlay(source.depthTest ? 'fx-ring' : 'fx-blip', source);
  const at = attribute('aRing', 'vec4');
  m.positionNode = (at.xyz as unknown as V3).add(vec3(positionGeometry.x, 0, positionGeometry.z).mul(at.w));
  // Only the depth-tested rings are cut around the focus.
  const focused = u.uFocusDepth && u.uBody;
  m.outputNode = ringColor(centred(), attribute('aStyle', 'vec4'), attribute('aColor', 'vec3'), positionView,
    focused ? held(u, 'uBody', 'vec4') : vec4(0), focused ? held(u, 'uFocusDepth', 'float') : float(0));
  return m;
}

function particle(source: T.Material): T.NodeMaterial {
  const m = overlay('fx-particle', source);
  const vCorner = varyingProperty('vec2', 'vActorCorner'), vTint = varyingProperty('vec4', 'vActorTint');
  m.vertexNode = Fn(() => {
    const centre = cameraViewMatrix.mul(vec4(attribute('aCentre', 'vec3'), 1)).xyz.toVar();
    vCorner.assign(positionGeometry.xy);
    vTint.assign(attribute('aTint', 'vec4'));
    // aSize is the particle's diameter in metres.
    return cameraProjectionMatrix.mul(vec4(centre.xy.add(positionGeometry.xy.mul(attribute('aSize', 'float').mul(0.5))), centre.z, 1));
  })();
  m.outputNode = particleColor(vCorner, vTint);
  return m;
}

function selection(source: T.ShaderMaterial): T.NodeMaterial {
  const u = source.uniforms as Uniforms;
  const m = overlay('selection-ring', source);
  const tint = mix(held(u, 'uColor', 'color') as unknown as V3, held(u, 'uModelColor', 'color') as unknown as V3, held(u, 'uModel', 'float') as unknown as F1);
  m.outputNode = selectionColor(centred(), positionView, tint, held(u, 'uClose', 'float'), held(u, 'uStrength', 'float'), held(u, 'uFace', 'vec4'));
  return m;
}

function tether(source: T.ShaderMaterial): T.NodeMaterial {
  const u = source.uniforms as Uniforms;
  const m = overlay('selection-tether', source);
  m.outputNode = tetherColor(attribute('lineDistance', 'float'), positionView, held(u, 'uColor', 'color'), held(u, 'uStrength', 'float'),
    held(u, 'uFace', 'vec4'), held(u, 'uTarget', 'vec4'));
  return m;
}

function fan(source: T.ShaderMaterial): T.NodeMaterial {
  const u = source.uniforms as Uniforms;
  const m = overlay('selection-fan', source);
  m.outputNode = fanColor(attribute('aR', 'float'), attribute('aA', 'float'), held(u, 'uTime', 'float'), held(u, 'uFill', 'float'));
  return m;
}

function spot(source: T.ShaderMaterial): T.NodeMaterial {
  const u = source.uniforms as Uniforms;
  const m = overlay('selection-spot', source);
  m.outputNode = spotColor(centred(), held(u, 'uColor', 'color'), held(u, 'uAlpha', 'float'));
  return m;
}

// ---------------------------------------------------------------------------------------------------------------
// Binding.

/** Which port a mesh of the creature layer takes, from its object, geometry and source material. */
export type AuxKind = 'solid' | 'perch' | 'disc' | 'ring' | 'particles' | 'selection' | 'tether' | 'fan' | 'spot' | 'builtin' | 'unknown';
export function auxKind(node: Drawn, source: T.Material): AuxKind {
  const standard = source as T.MeshStandardMaterial, shader = source as T.ShaderMaterial;
  if (standard.isMeshStandardMaterial) return node.name === 'prop-perch' ? 'perch' : 'solid';
  if (!shader.isShaderMaterial) return 'builtin';
  const has = (name: string) => node.geometry.hasAttribute(name), u = shader.uniforms as Uniforms;
  if ((node as T.Points).isPoints) return 'particles';
  if (has('aDisc')) return 'disc';
  if (has('aRing')) return 'ring';
  if (has('aR') && has('aA')) return 'fan';
  if ((node as T.Line).isLine && u.uTarget) return 'tether';
  if (u.uModel && u.uFace) return 'selection';
  if (u.uAlpha && u.uColor) return 'spot';
  return 'unknown';
}

/** Meshes that keep their place from frame to frame: no reactivity of their own. */
const STILL = new Set(['nests', 'remains']);

export interface AuxActors {
  /** After the creature layer's update, every frame. Cheap once every mesh has its material. */
  bind(): void;
  /** Bytes of the buffers and textures the bound meshes draw from, and whether they were granted. */
  bytes(): number;
  held(): boolean;
  /**
   * Builds the pipelines of every bound mesh, one at a time, hidden ones included, so the first blip, tether or
   * particle does not stall the frame it appears on (and a shader the device rejects is found at the start).
   * `compile` builds one object's pipelines without drawing it.
   */
  warm(compile: (node: T.Object3D) => Promise<unknown>): Promise<void>;
  /** Puts the creature layer's own materials back and frees these. Call before the creature layer is disposed. */
  dispose(): void;
}

/**
 * Gives the creature layer's auxiliary meshes under `actors` their WebGPU materials. `casterLayer` is the layer the
 * environment's shadow camera draws (the stand-in's), or null when the environment draws casters itself. `reserve`
 * hears the bytes these meshes draw from before any of them is drawn and again when that grows; while it refuses,
 * none of them is drawn.
 */
export function createAuxActors(actors: T.Object3D, bridge: LightBridge, casterLayer: number | null,
  reserve: (bytes: number, objects: Iterable<object>) => boolean = () => true): AuxActors {
  const ported = new Map<T.Material, T.NodeMaterial | null>();   // source material to its port; null: not drawn
  const original = new Map<Drawn, T.Material>();
  const hidden = new Set<Drawn>(), casters = new Set<Drawn>();
  const counted = new Set<object>();
  const made: { dispose(): void }[] = [];
  const mirrors: { points: T.Points; mesh: T.Mesh<T.InstancedBufferGeometry>; pairs: { from: T.BufferAttribute; to: T.InstancedBufferAttribute; version: number }[] }[] = [];
  let children = -1, total = 0, granted = -1, drawn = true, disposed = false;

  function count(array: ArrayBufferView | undefined, owner: object | null | undefined) {
    if (!array || !owner || counted.has(owner)) return;
    counted.add(owner);
    total += array.byteLength;
  }
  function countMesh(node: Drawn) {
    const geometry = node.geometry;
    for (const name in geometry.attributes) { const a = geometry.attributes[name] as T.BufferAttribute; count(a.array as ArrayBufferView, a); }
    if (geometry.index) count(geometry.index.array as ArrayBufferView, geometry.index);
    const instanced = node as T.InstancedMesh;
    if (instanced.isInstancedMesh) {
      count(instanced.instanceMatrix.array as ArrayBufferView, instanced.instanceMatrix);
      if (instanced.instanceColor) count(instanced.instanceColor.array as ArrayBufferView, instanced.instanceColor);
    }
  }

  /** The particles again as camera-facing quads over the same arrays: a WebGPU point is one pixel. */
  function mirror(points: T.Points, source: T.Material) {
    const quad = new T.InstancedBufferGeometry();
    quad.setAttribute('position', new T.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
    quad.setIndex([0, 1, 2, 0, 2, 3]);
    quad.instanceCount = 0;
    const pairs = ([['position', 'aCentre'], ['aColor', 'aTint'], ['aSize', 'aSize']] as const).map(([name, as]) => {
      const from = points.geometry.getAttribute(name) as T.BufferAttribute;
      if (!from) throw new Error(`The particle geometry has no attribute ${name}`);
      const to = new T.InstancedBufferAttribute(from.array, from.itemSize).setUsage(T.DynamicDrawUsage);
      quad.setAttribute(as, to);
      return { from, to, version: -1 };
    });
    const material = particle(source);
    const mesh = new T.Mesh(quad, material);
    mesh.name = 'fx-particles'; mesh.frustumCulled = false; mesh.renderOrder = points.renderOrder; mesh.visible = false;
    points.parent?.add(mesh);
    made.push(quad, material);
    mirrors.push({ points, mesh, pairs });
    for (const pair of pairs) count(pair.from.array as ArrayBufferView, pair.to);
  }

  function port(node: Drawn, source: T.Material): T.NodeMaterial | null | undefined {
    const kind = auxKind(node, source);
    if (kind === 'builtin') return undefined;
    if (kind === 'particles') { mirror(node as T.Points, source); return null; }
    let m = ported.get(source);
    if (m !== undefined) return m;
    const standard = source as T.MeshStandardMaterial, shader = source as T.ShaderMaterial;
    if (kind === 'solid') m = solid(bridge, standard, node.name || 'prey', STILL.has(node.name) ? REACTIVE.opaque : UNTRACKED_REACTIVE);
    else if (kind === 'perch') {
      m = perch(bridge, standard, node as T.InstancedMesh);
      const bark = standard.bumpMap, texels = (bark?.image as { data?: ArrayBufferView } | undefined)?.data;
      // With its mip chain a texture takes a third more than its first level.
      if (bark && texels && !counted.has(bark)) { counted.add(bark); total += Math.ceil(texels.byteLength * (bark.generateMipmaps ? 4 / 3 : 1)); }
    }
    else if (kind === 'disc') m = disc(shader);
    else if (kind === 'ring') m = ring(shader);
    else if (kind === 'selection') m = selection(shader);
    else if (kind === 'tether') m = tether(shader);
    else if (kind === 'fan') m = fan(shader);
    else if (kind === 'spot') m = spot(shader);
    else {
      // A shader this file has no port of cannot be drawn by this renderer.
      console.warn(`No WebGPU material for the creature layer's "${node.name || node.type}"; it is not drawn`);
      m = null;
    }
    ported.set(source, m);
    if (m) made.push(m);
    return m;
  }

  function scan() {
    actors.traverse(object => {
      const node = object as Drawn;
      if (!(node as T.Mesh).isMesh && !(node as T.Line).isLine && !(node as T.Points).isPoints) return;
      if (original.has(node) || node.name.startsWith('chimps-')) return;
      const source = node.material as T.Material;
      if (Array.isArray(source) || (source as T.NodeMaterial).isNodeMaterial || source.visible === false) return;
      const m = port(node, source);
      if (m === undefined) return;
      original.set(node, source);
      if (m === null) { node.visible = false; hidden.add(node); return; }
      // The tether's dashes run along an attribute the layer first computes when a target appears.
      if (m.name === 'selection-tether' && !node.geometry.hasAttribute('lineDistance')) (node as T.Line).computeLineDistances();
      node.material = m;
      countMesh(node);
      if (casterLayer !== null && node.castShadow && !node.layers.isEnabled(casterLayer)) { node.layers.enable(casterLayer); casters.add(node); }
    });
  }

  return {
    bind() {
      // The layer adds one pick mesh per animal as it appears; a new child may be a new kind of mesh.
      if (actors.children.length !== children) { children = actors.children.length; scan(); }
      if (total !== granted) {
        const ok = reserve(total, counted);
        if (ok) granted = total;
        if (ok !== drawn) {
          drawn = ok;
          for (const item of made) if ((item as T.Material).isMaterial) (item as T.Material).visible = ok;
        }
      }
      for (const { points, mesh, pairs } of mirrors) {
        const n = points.geometry.drawRange.count;
        mesh.geometry.instanceCount = Number.isFinite(n) ? n : 0;
        mesh.visible = mesh.geometry.instanceCount > 0;
        for (const pair of pairs) if (pair.from.version !== pair.version) { pair.version = pair.from.version; pair.to.needsUpdate = true; }
      }
    },
    bytes: () => total,
    held: () => drawn,
    async warm(compile) {
      const nodes: T.Object3D[] = [...original.keys()].filter(node => !hidden.has(node));
      for (const { mesh } of mirrors) nodes.push(mesh);
      for (const node of nodes) {
        if (disposed) return;
        // The compile call collects what it will build before it first waits: the mesh need only be visible until then.
        const shown = node.visible;
        node.visible = true;
        const done = compile(node);
        node.visible = shown;
        await done;
      }
    },
    dispose() {
      disposed = true;
      for (const [node, source] of original) node.material = source;
      for (const node of hidden) node.visible = true;
      if (casterLayer !== null) for (const node of casters) node.layers.disable(casterLayer);
      for (const { mesh } of mirrors) mesh.removeFromParent();
      for (const item of made) item.dispose();
      original.clear(); hidden.clear(); casters.clear(); ported.clear(); mirrors.length = 0; made.length = 0;
    },
  };
}
