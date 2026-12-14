// Selection ring (compact, depth-tested so it sits under the feet), target
// tether, and the perception layer: a terrain-conforming vision fan (24 m)
// in the heading direction plus a handful of salient memory markers, and a
// ground spot under the animal while it is up a tree (where the fan starts).
import * as THREE from 'three';
import type { Memory, World } from '../../types';
import type { Anim, CreatureContext, CreatureFrame } from '../creatures';
import { clamp, preToneMapped, smoothstep } from './util';
import { hyp2 } from '../fastmath';

const PERCEPTION_RADIUS = 24;
const FAN_HALF = THREE.MathUtils.degToRad(80);  // ~160° field of view
const FAN_SEG = 48;
const FAN_RINGS = 8;
const MAX_MARKERS = 6;
const LINE_MARKERS = 3;

// Compare the fragment's view ray at face depth with the head centre. A foreground
// arc can cross the face even when the depth test correctly hides the far arc.
const faceFade = /* glsl */`
  varying vec3 vView;
  uniform vec4 uFace;
  uniform bool uPostDof;
  uniform float uStrength;
  float faceAlpha(vec4 face) {
    if (face.w <= 0.0 || face.z >= 0.0) return 1.0;
    vec2 offset = vView.xy * (face.z / min(vView.z, -0.001)) - face.xy;
    return mix(0.18, 1.0, smoothstep(0.7, 1.6, length(offset) / face.w));
  }`;

// The grade pass writes display sRGB to both the screen and the FXAA/FSR input.
// A second tone map or transfer here would change the gold depending on the target.
const accentOutput = /* glsl */`
  if (!uPostDof) {
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }`;

// Keep depth-tested community rings with the selection while leaving x-ray
// discs, party fills and the perception fan in the world pass.
export function createSelection(parent: THREE.Object3D, ctx: Pick<CreatureContext, 'groundHeight'>) {
  const social = parent.getObjectByName('social');
  const effects = parent.getObjectByName('fx');
  const calls = effects?.children.find((child): child is THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial> =>
    child instanceof THREE.Mesh && child.geometry.hasAttribute('aRing') && child.material.depthTest);
  const discs = social?.children.find((child): child is THREE.InstancedMesh<THREE.BufferGeometry, THREE.ShaderMaterial> =>
    child instanceof THREE.InstancedMesh && child.geometry.hasAttribute('aDisc') && child.material.depthFunc === THREE.LessEqualDepth);
  const links = social?.children.find((child): child is THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial> =>
    child instanceof THREE.LineSegments);
  const group = new THREE.Group();
  group.name = 'selection';
  parent.add(group);
  const overlay = new THREE.Scene(), accents = new THREE.Group();
  accents.name = 'selection-accents';
  accents.visible = group.visible = false;
  group.add(accents);
  const uPostDof = { value: false };
  const gold = preToneMapped('#e2bf79', new THREE.Color()), modelGold = preToneMapped('#efd6a3', new THREE.Color());
  const displayGold = new THREE.Color('#e2bf79').convertLinearToSRGB(), displayModelGold = new THREE.Color('#efd6a3').convertLinearToSRGB();
  const uColor = { value: gold }, uModelColor = { value: modelGold };
  // A foreground sound wave passes the depth test even across an opaque
  // torso. Protect the camera's point of focus and the selected body, which
  // can be different animals in a cinematic shot. Keep the rest of the arc.
  const waveFocus = { _d: 0, value: 0.5 }, waveBody = { value: new THREE.Vector4() };
  waveFocus.value = 0;
  if (calls) {
    const mat = calls.material;
    mat.uniforms.uFocusDepth = waveFocus;
    mat.uniforms.uBody = waveBody;
    mat.vertexShader = 'varying vec3 vWaveView;\n' + mat.vertexShader
      .replace('gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);', `
        vec4 view = viewMatrix * vec4(p, 1.0);
        vWaveView = view.xyz;
        gl_Position = projectionMatrix * view;`);
    mat.fragmentShader = 'varying vec3 vWaveView; uniform vec4 uBody; uniform float uFocusDepth;\n' + mat.fragmentShader
      .replace('if (a < 0.003)', `
        if (uFocusDepth > 0.0) {
          vec2 ray = vWaveView.xy / max(0.001, -vWaveView.z);
          // The focus can lie between several chimps. Protect one adult
          // body length around the optical axis at the plane of focus.
          a *= smoothstep(1.5, 2.1, length(ray) * uFocusDepth);
          if (uBody.w > 0.0 && uBody.z < 0.0)
            a *= smoothstep(0.65, 1.0, length(-uBody.z * ray - uBody.xy) / uBody.w);
        }
        if (a < 0.003)`);
  }
  // Refine the existing community pass in place. The x-ray material shares its
  // instance colours and original gold, so perform the display conversion here.
  if (discs) {
    const mat = discs.material;
    mat.uniforms.uPostDof = uPostDof;
    mat.uniforms.uGold = { value: mat.uniforms.uGold.value };
    mat.fragmentShader = 'uniform bool uPostDof;\n' + mat.fragmentShader
      .replace('vec3 c = vC;', 'vec3 c = uPostDof ? sRGBTransferOETF(vec4(vC, 1.0)).rgb : vC;')
      .replace('float edge = smoothstep(0.1, 0.0, abs(r - 0.84));', `
        float aa = max(0.0001, 0.5 * fwidth(r));
        float halfWidth = clamp(2.0 * aa, 0.012, 0.055);
        float sharp = (1.0 - smoothstep(max(0.0, halfWidth-aa), halfWidth+aa, abs(r-0.84))) * min(1.0, halfWidth/aa);
        float edge = mix(sharp, 1.0 - smoothstep(0.0, 0.1, abs(r-0.84)), uMode);`);
  }
  const worldGold = discs?.material.uniforms.uGold.value;
  function setOverlayPass(postDof: boolean) {
    uPostDof.value = postDof;
    spot.material.depthTest = postDof;
    uColor.value = postDof ? displayGold : gold;
    uModelColor.value = postDof ? displayModelGold : modelGold;
    const dest = postDof ? overlay : group;
    if (accents.parent !== dest) dest.add(accents);
    const wavePass = postDof ? overlay : effects;
    if (wavePass && calls && calls.parent !== wavePass) wavePass.add(calls);
    const communityPass = postDof ? overlay : social;
    if (communityPass && discs) {
      if (discs.parent !== communityPass) communityPass.add(discs);
      discs.material.uniforms.uGold.value = postDof ? displayGold : worldGold;
    }
    if (communityPass && links) {
      if (links.parent !== communityPass) communityPass.add(links);
      links.material.depthTest = postDof;
    }
  }
  // Run after grade writes the resolved scene depth and before FXAA or upscaling.
  // Preserve that depth for both accents and any later UI.
  function renderOverlay(renderer: THREE.WebGLRenderer, camera: THREE.Camera) {
    if (accents.parent !== overlay || !parent.visible || (!group.visible && !discs?.count && !links?.visible && !calls?.geometry.instanceCount)) return;
    const clear = renderer.autoClear;
    renderer.autoClear = false;
    try { renderer.render(overlay, camera); }
    finally { renderer.autoClear = clear; }
  }
  const disposables: { dispose(): void }[] = [];
  const own = <T extends { dispose(): void }>(x: T) => { disposables.push(x); return x; };

  // One thin contour and a diffuse falloff toward the feet. Model control
  // changes the accent colour without adding another animated contour.
  const uFace = { value: new THREE.Vector4() }, uTarget = { value: new THREE.Vector4() };
  const uStrength = { _d: 0, value: 1.5 }; uStrength.value = 1;
  // uClose: 1 in the close (perspective) view, where the inner glow is cut back so the face and hands lead and only
  // the crisp contour remains; the RTS view keeps the full glow for locating animals (stylization).
  const uClose = { _d: 0, value: 0.5 }; uClose.value = 0;
  const ringUniforms = { uFace, uPostDof, uStrength, uColor, uModel: { value: 0 }, uModelColor, uClose };
  const ringGeo = own(new THREE.PlaneGeometry(2, 2));
  ringGeo.rotateX(-Math.PI / 2);
  const ring = new THREE.Mesh(ringGeo, own(new THREE.ShaderMaterial({
    uniforms: ringUniforms, transparent: true, depthTest: true, depthWrite: false, side: THREE.DoubleSide, forceSinglePass: true,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
    vertexShader: `varying vec2 vUv; varying vec3 vView;
      void main(){
        vUv = uv * 2.0 - 1.0;
        vView = (modelViewMatrix * vec4(position, 1.0)).xyz;
        gl_Position = projectionMatrix * vec4(vView, 1.0);
      }`,
    fragmentShader: `uniform vec3 uColor; uniform float uModel; uniform vec3 uModelColor; uniform float uClose; varying vec2 vUv;
      ${faceFade}
      float band(float d, float halfWidth, float aa) {
        return (1.0 - smoothstep(max(0.0, halfWidth - aa), halfWidth + aa, abs(d))) * min(1.0, halfWidth / aa);
      }
      void main(){
        float r = length(vUv);
        float aa = max(0.0001, 0.5 * fwidth(r));
        float line = band(r - 0.9, min(1.8 * aa, 0.06), aa);
        float glow = smoothstep(0.57, 0.9, r) * (1.0 - smoothstep(0.9 - aa, 0.9 + aa, r));
        vec3 col = mix(uColor, uModelColor, uModel);
        float alpha = 0.87 * line + mix(0.13, 0.035, uClose) * glow;
        if (alpha < 0.01 || r > 1.0) discard;
        gl_FragColor = vec4(col, min(1.0, alpha) * 0.95 * uStrength * faceAlpha(uFace));
        ${accentOutput}
      }`,
  })));
  ring.renderOrder = 18;
  accents.add(ring);
  // Tether from the selected animal to its current target.
  const tetherGeo = own(new THREE.BufferGeometry());
  const tetherPos = new Float32Array(24 * 3);
  tetherGeo.setAttribute('position', new THREE.BufferAttribute(tetherPos, 3).setUsage(THREE.DynamicDrawUsage));
  const tether = new THREE.Line(tetherGeo, own(new THREE.ShaderMaterial({
    uniforms: { uColor, uFace, uTarget, uPostDof, uStrength }, transparent: true, depthTest: true, depthWrite: false,
    vertexShader: `attribute float lineDistance; varying float vDistance; varying vec3 vView;
      void main(){
        vDistance = lineDistance;
        vView = (modelViewMatrix * vec4(position, 1.0)).xyz;
        gl_Position = projectionMatrix * vec4(vView, 1.0);
      }`,
    fragmentShader: `uniform vec3 uColor; uniform vec4 uTarget; varying float vDistance;
      ${faceFade}
      void main(){
        if (mod(vDistance, 0.6) > 0.35) discard;
        gl_FragColor = vec4(uColor, 0.7 * uStrength * min(faceAlpha(uFace), faceAlpha(uTarget)));
        ${accentOutput}
      }`,
  })));
  tether.frustumCulled = false; tether.renderOrder = 17;
  accents.add(tether);

  // Perception: vision fan (fill + edge) conforming to the terrain.
  const perception = new THREE.Group();
  group.add(perception);
  const cols = FAN_SEG + 1;
  const fanGeo = own(new THREE.BufferGeometry());
  const fanPos = new Float32Array((FAN_RINGS + 1) * cols * 3), fanR = new Float32Array((FAN_RINGS + 1) * cols), fanA = new Float32Array((FAN_RINGS + 1) * cols);
  const fanIdx: number[] = [];
  for (let r = 0; r <= FAN_RINGS; r++) for (let sI = 0; sI < cols; sI++) { fanR[r * cols + sI] = r / FAN_RINGS; fanA[r * cols + sI] = sI / FAN_SEG; }
  for (let r = 0; r < FAN_RINGS; r++) for (let sI = 0; sI < cols - 1; sI++) { const a = r * cols + sI, b = a + cols; fanIdx.push(a, b, a + 1, a + 1, b, b + 1); }
  fanGeo.setAttribute('position', new THREE.BufferAttribute(fanPos, 3).setUsage(THREE.DynamicDrawUsage));
  fanGeo.setAttribute('aR', new THREE.BufferAttribute(fanR, 1));
  fanGeo.setAttribute('aA', new THREE.BufferAttribute(fanA, 1));
  fanGeo.setIndex(fanIdx);
  const fanUniforms = { uTime: { value: 0 }, uFill: { value: 1 } };
  const fan = new THREE.Mesh(fanGeo, own(new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide, uniforms: fanUniforms, forceSinglePass: true,
    vertexShader: `attribute float aR; attribute float aA; varying float vR; varying float vA; void main(){ vR = aR; vA = aA; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `uniform float uTime; uniform float uFill; varying float vR; varying float vA;
      void main(){
        float edgeA = smoothstep(0.03, 0.0, min(vA, 1.0 - vA));
        float arc = smoothstep(0.025, 0.0, abs(vR - 0.985));
        float fill = 0.10 * uFill * (1.0 - vR * 0.6) * smoothstep(0.0, 0.08, vR);
        float sweep = smoothstep(0.06, 0.0, abs(vR - fract(uTime * 0.18))) * 0.1 * (1.0 - vR);
        float a = fill + sweep + max(edgeA * 0.35, arc * 0.65);
        gl_FragColor = vec4(0.78, 0.78, 0.8, a); // neutral: no mint in the chrome
      }`,
  })));
  fan.frustumCulled = false; fan.renderOrder = 14;
  // Ground spot: while the animal is up a tree, a soft translucent ring in its community colour on the floor under
  // it, where the fan starts. The post-DoF overlay depth-tests against the resolved scene.
  const spotUniforms = { uColor: { value: new THREE.Color() }, uAlpha: { value: 0 } };
  const spotGeo = own(new THREE.PlaneGeometry(2, 2));
  spotGeo.rotateX(-Math.PI / 2);
  const spot = new THREE.Mesh(spotGeo, own(new THREE.ShaderMaterial({
    uniforms: spotUniforms, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide, forceSinglePass: true,
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv * 2.0 - 1.0; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: `uniform vec3 uColor; uniform float uAlpha; varying vec2 vUv;
      void main(){
        float r = length(vUv);
        float aa = max(0.005, 0.5 * fwidth(r));
        float ring = 1.0 - smoothstep(max(0.0, 0.055 - aa), 0.055 + aa, abs(r - 0.74));
        float fill = 0.22 * (1.0 - smoothstep(0.35, 0.8, r));
        float a = max(ring, fill) * uAlpha;
        if (a < 0.004 || r > 1.0) discard;
        gl_FragColor = vec4(uColor, a);
      }`,
  })));
  spot.frustumCulled = false; spot.renderOrder = 15;
  // Memory markers: small diamonds with a stalk; lines only for the top few.
  const markerGeo = own(new THREE.OctahedronGeometry(0.14, 0));
  const markers = new THREE.InstancedMesh(markerGeo, own(new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.75, depthTest: false, depthWrite: false, fog: false })), MAX_MARKERS);
  markers.setColorAt(0, new THREE.Color());
  markers.frustumCulled = false; markers.renderOrder = 16; markers.count = 0;
  const memGeo = own(new THREE.BufferGeometry());
  const memPos = new Float32Array(MAX_MARKERS * 4 * 3), memCol = new Float32Array(MAX_MARKERS * 4 * 4);
  memGeo.setAttribute('position', new THREE.BufferAttribute(memPos, 3).setUsage(THREE.DynamicDrawUsage));
  memGeo.setAttribute('color', new THREE.BufferAttribute(memCol, 4).setUsage(THREE.DynamicDrawUsage));
  const memLines = new THREE.LineSegments(memGeo, own(new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, depthTest: false })));
  memLines.frustumCulled = false; memLines.renderOrder = 15;
  perception.add(fan, markers, memLines);
  accents.add(spot);

  const KIND: Record<string, THREE.Color> = { chimp: new THREE.Color('#f2e6c9'), tree: new THREE.Color('#8fd46b'), water: new THREE.Color('#6cc4ff'), prey: new THREE.Color('#ff7a5c') };
  const KIND_RANK: Record<string, number> = { chimp: 3, prey: 2.5, water: 1.5, tree: 1 };
  const tmpCol = new THREE.Color(), M = new THREE.Matrix4(), P = new THREE.Vector3(), Q = new THREE.Quaternion(), S = new THREE.Vector3();
  const N = new THREE.Vector3(), PV = new THREE.Matrix4();
  const SEL_S = new Float64Array([NaN, NaN, 0]);
  // Community colours for the ground spot, compensated for ACES once per colour (preToneMapped iterates 200×).
  const spotColors = new Map<string, THREE.Color>();
  const displaySpot = new THREE.Color();
  let spotHex = '';
  const lastP = new Float64Array([Infinity, Infinity, Infinity]);
  const picked: Memory[] = [];
  const pickedScore = new Float64Array(MAX_MARKERS);

  function face(out: THREE.Vector4, a: Anim, frame: CreatureFrame) {
    const me = frame.camera.matrixWorldInverse.elements;
    const hx = a.head.x, hy = a.head.y, hz = a.head.z;
    out.x = me[0] * hx + me[4] * hy + me[8] * hz + me[12];
    out.y = me[1] * hx + me[5] * hy + me[9] * hz + me[13];
    out.z = me[2] * hx + me[6] * hy + me[10] * hz + me[14];
    out.w = frame.closeView ? 0.15 * a.morph.size * a.morph.headScale : 0;
  }
  function update(frame: CreatureFrame, anims: Map<number, Anim>, world: World) {
    const a = frame.selectedId == null ? undefined : anims.get(frame.selectedId);
    const focus = frame.closeView && frame.camera instanceof THREE.PerspectiveCamera ? frame.camera.focus : 0;
    const camPos = frame.camera.position, camX = camPos.x, camY = camPos.y, camZ = camPos.z;
    // social.update has just repacked both passes' shared instance data. Work
    // from the drawn matrices so a carried/culled animal cannot shift the indices.
    if (discs && (frame.closeView || a)) {
      const alpha = discs.geometry.getAttribute('aDisc'), disc = alpha.array as Float32Array, stride = alpha.itemSize;
      const mArr = discs.instanceMatrix.array as Float32Array;
      const aMatch = !!a && !a.carry && a.fade < 0.9;
      let abx = 0, abz = 0;
      if (aMatch) { abx = Math.fround(a!.bx); abz = Math.fround(a!.bz); }
      let e0 = 0, e1 = 0, e3 = 0, e4 = 0, e5 = 0, e7 = 0, e8 = 0, e9 = 0, e11 = 0, e12 = 0, e13 = 0, e15 = 1;
      if (focus > 0) {
        PV.multiplyMatrices(frame.camera.projectionMatrix, frame.camera.matrixWorldInverse);
        const pe = PV.elements;
        e0 = pe[0]; e1 = pe[1]; e3 = pe[3]; e4 = pe[4]; e5 = pe[5]; e7 = pe[7];
        e8 = pe[8]; e9 = pe[9]; e11 = pe[11]; e12 = pe[12]; e13 = pe[13]; e15 = pe[15];
      }
      const nDisc = discs.count;
      for (let i = 0; i < nDisc; i++) {
        const mo = i * 16, px = mArr[mo + 12], py = mArr[mo + 13], pz = mArr[mo + 14];
        // The selected animal already has the primary ring. Compare in the
        // Float32 precision of the shared social instance buffer.
        if (aMatch && px === abx && pz === abz) {
          disc[i * stride] = 0;
        } else if (focus > 0) {
          const dx = px - camX, dy = py - camY, dz = pz - camZ, distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
          let t = (distance - focus - 1.5) / 8.5; if (t < 0) t = 0; else if (t > 1) t = 1;
          const far = t * t * (3 - 2 * t);
          t = (distance - 0.25 * focus) / (0.45 * focus); if (t < 0) t = 0; else if (t > 1) t = 1;
          const near = 1 - t * t * (3 - 2 * t);
          const iw = 1 / (e3 * px + e7 * py + e11 * pz + e15);
          const ndx = (e0 * px + e4 * py + e8 * pz + e12) * iw, ndy = (e1 * px + e5 * py + e9 * pz + e13) * iw;
          const ax = ndx < 0 ? -ndx : ndx, ay = ndy < 0 ? -ndy : ndy;
          t = ((ax > ay ? ax : ay) - 0.5) / 0.45; if (t < 0) t = 0; else if (t > 1) t = 1;
          const edge = t * t * (3 - 2 * t);
          disc[i * stride] *= (1 - 0.8 * far) * (1 - 0.7 * near) * (1 - 0.3 * edge * (far > near ? far : near));
        }
      }
    }
    // Large, additive call waves can sweep across the whole shot. Keep the
    // near-source cue and let it recede as it expands. FX repacks each tick.
    if (waveFocus.value !== focus) waveFocus.value = focus;
    if (calls && focus > 0) {
      const body = waveBody.value;
      body.w = 0;
      if (a) {
        const me = frame.camera.matrixWorldInverse.elements;
        const bx = (a.bx + a.head.x) * 0.5, by = (a.by + a.head.y) * 0.5, bz = (a.bz + a.head.z) * 0.5;
        body.x = me[0] * bx + me[4] * by + me[8] * bz + me[12];
        body.y = me[1] * bx + me[5] * by + me[9] * bz + me[13];
        body.z = me[2] * bx + me[6] * by + me[10] * bz + me[14];
        body.w = a.morph.size;
      }
      const geo = calls.geometry, rings = geo.getAttribute('aRing').array as Float32Array, style = geo.getAttribute('aStyle').array as Float32Array;
      const ic = geo.instanceCount, postDof = uPostDof.value;
      for (let i = 0; i < ic; i++) {
        const o = i * 4, dx = rings[o] - camX, dy = rings[o + 1] - camY, dz = rings[o + 2] - camZ;
        const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
        const size = rings[o + 3] / (distance > 0.1 ? distance : 0.1);
        let t0 = (size - 0.09) / 0.21; if (t0 < 0) t0 = 0; else if (t0 > 1) t0 = 1;
        const s0 = t0 * t0 * (3 - 2 * t0);
        let t1 = (distance - focus - 2) / 12; if (t1 < 0) t1 = 0; else if (t1 > 1) t1 = 1;
        const s1 = t1 * t1 * (3 - 2 * t1);
        const attenuation = 1 - 0.72 * (s0 > s1 ? s0 : s1);
        // The additive shader multiplies RGB by alpha before source-alpha blending.
        style[o + 1] *= postDof ? Math.sqrt(attenuation) : attenuation;
      }
    }
    group.visible = accents.visible = !!a && a.fade < 0.9;
    if (!a) return;
    let strength = 1;
    if (focus > 0) {
      const dx = a.head.x - camX, dy = a.head.y - camY, dz = a.head.z - camZ;
      let t = (Math.sqrt(dx * dx + dy * dy + dz * dz) - focus - 2) / 10; if (t < 0) t = 0; else if (t > 1) t = 1;
      strength = 1 - 0.65 * t * t * (3 - 2 * t);
    }
    // Close up in dusk and night light the display-referred gold outshines a dark face: dim it with the daylight there.
    // The RTS locator (night and storm overviews) keeps full strength.
    const closeV = frame.closeView ? 1 : 0;
    if (uClose.value !== closeV) uClose.value = closeV;
    if (frame.closeView) {
      const dl = frame.daylight < 0 ? 0 : frame.daylight > 1 ? 1 : frame.daylight;
      strength *= 0.72 + 0.28 * dl;
    }
    if (uStrength.value !== strength) uStrength.value = strength;
    const s = a.morph.size;
    let groundY: number;
    if (a.elevated <= 0.5 && a.cc && a.cc.epoch >= 0) groundY = a.planeG;
    else if (a.bx === SEL_S[0] && a.bz === SEL_S[1]) groundY = SEL_S[2];
    else { SEL_S[0] = a.bx; SEL_S[1] = a.bz; groundY = SEL_S[2] = ctx.groundHeight(a.bx, a.bz); }
    const baseY = a.elevated > 0.5 || a.carry ? a.by : groundY;
    const pxSafe = a.px > 1 ? a.px : 1, upp = s / pxSafe;
    // Scale with the stance up close, retaining a legible minimum at RTS distance.
    const r0 = 0.41 * s > 0.35 ? 0.41 * s : 0.35, r1 = 12 * upp, r = r0 > r1 ? r0 : r1;
    ring.position.x = a.bx; ring.position.y = baseY + 0.05; ring.position.z = a.bz;
    ring.scale.x = r; ring.scale.y = r; ring.scale.z = r;
    face(uFace.value, a, frame);
    // Gold for an animal the decision loop asks about; none while the rules decide for everyone (policy off, stage W4).
    ringUniforms.uModel.value = a.chimp.controller === 'model' && world.modelPolicy.mode !== 'off' ? 1 : 0;
    // Tether to the current target chimp.
    const target = a.chimp.targetId >= 0 ? anims.get(a.chimp.targetId) : undefined;
    const tdx = target ? target.x - a.x : 0, tdz = target ? target.z - a.z : 0;
    const tdist = target ? Math.sqrt(tdx * tdx + tdz * tdz) : 0;
    if (target && target !== a && tdist > 0.8 * s) {
      face(uTarget.value, target, frame);
      const n = 24, lift = 0.15 * tdist < 3 ? 0.15 * tdist : 3;
      const ahx = a.head.x, ahy = a.head.y, ahz = a.head.z;
      const thx = target.head.x - ahx, thy = target.head.y - ahy, thz = target.head.z - ahz;
      for (let i = 0; i < n; i++) {
        const t = i / (n - 1);
        tetherPos[i * 3] = ahx + thx * t;
        tetherPos[i * 3 + 1] = ahy + thy * t + Math.sin(Math.PI * t) * lift;
        tetherPos[i * 3 + 2] = ahz + thz * t;
      }
      tetherGeo.setDrawRange(0, n);
      tetherGeo.attributes.position.needsUpdate = true;
      tether.computeLineDistances();
      tether.visible = true;
    } else tether.visible = false;

    perception.visible = frame.layers.perception;
    if (!frame.layers.perception) { spot.visible = false; return; }
    fanUniforms.uTime.value = frame.elapsed;
    fanUniforms.uFill.value = frame.closeView ? 0.35 : 1; // close view: edges only, no haze over the foreground
    // Ground spot under an animal drawn above the terrain, fading in from 0.5 m to 2 m of height so a climb does not
    // pop. A carried infant uses its carrier's height: on the ground, the carrier itself stands at the fan's origin.
    const host = a.carry ? anims.get(a.carrierId) ?? a : a;
    const lift = smoothstep(0.5, 2, host.by - ctx.groundHeight(host.bx, host.bz));
    spot.visible = lift > 0;
    if (lift > 0) {
      if (a.troopColor !== spotHex) {
        spotHex = a.troopColor;
        displaySpot.set(spotHex).convertLinearToSRGB();
        let c = spotColors.get(spotHex);
        if (!c) { c = preToneMapped(spotHex, new THREE.Color()); spotColors.set(spotHex, c); }
      }
      spotUniforms.uColor.value = uPostDof.value ? displaySpot : spotColors.get(spotHex)!;
      spotUniforms.uAlpha.value = 0.42 * lift * uStrength.value;
      const e = 0.6;   // lie on the slope, as the fan does
      N.set(ctx.groundHeight(a.bx - e, a.bz) - ctx.groundHeight(a.bx + e, a.bz), 2 * e, ctx.groundHeight(a.bx, a.bz - e) - ctx.groundHeight(a.bx, a.bz + e)).normalize();
      spot.quaternion.setFromUnitVectors(THREE.Object3D.DEFAULT_UP, N);
      spot.position.set(a.bx, groundY + 0.2, a.bz); spot.scale.setScalar(r);   // the selection ring's screen-size floor
    }
    // Rebuild the fan only when the animal moved or turned.
    if (hyp2(a.bx - lastP[0], a.bz - lastP[1]) > 0.3 || Math.abs(a.heading - lastP[2]) > 0.05) {
      lastP[0] = a.bx; lastP[1] = a.bz; lastP[2] = a.heading;
      for (let rr = 0; rr <= FAN_RINGS; rr++) for (let sg = 0; sg < cols; sg++) {
        const ang = a.heading - FAN_HALF + sg / FAN_SEG * FAN_HALF * 2, rad = rr / FAN_RINGS * PERCEPTION_RADIUS;
        const x = a.bx + Math.sin(ang) * rad, z = a.bz + Math.cos(ang) * rad;
        const o = (rr * cols + sg) * 3;
        fanPos[o] = x; fanPos[o + 1] = ctx.groundHeight(x, z) + 0.2; fanPos[o + 2] = z;
      }
      fanGeo.attributes.position.needsUpdate = true;
    }
    // Most salient memories: recent, and chimps/prey above trees (zero-allocation top-K selection).
    picked.length = 0;
    const mem = a.chimp.memory;
    const memLen = mem ? mem.length : 0;
    for (let i = 0; i < memLen; i++) {
      const m = mem[i];
      const ageH = world.time - m.seenAt;
      if (!m.position || ageH >= 6) continue;
      if (m.kind === 'chimp') {
        const other = anims.get(m.entityId);
        if (other && other.visible) {
          const dx = other.bx - a.bx, dz = other.bz - a.bz;
          if (dx * dx + dz * dz < 144) continue;
        }
      }
      const ageF = ageH <= 0 ? 0 : ageH >= 6 ? 1 : ageH / 6;
      const sc = (KIND_RANK[m.kind] ?? 1) * (1.2 - ageF);
      // Insertion into top MAX_MARKERS descending.
      let pos = picked.length;
      if (pos < MAX_MARKERS) {
        picked.push(m);
        pickedScore[pos] = sc;
      } else if (sc > pickedScore[MAX_MARKERS - 1]) {
        pos = MAX_MARKERS - 1;
        picked[pos] = m;
        pickedScore[pos] = sc;
      } else {
        continue;
      }
      while (pos > 0 && pickedScore[pos] > pickedScore[pos - 1]) {
        const ts = pickedScore[pos - 1]; pickedScore[pos - 1] = pickedScore[pos]; pickedScore[pos] = ts;
        const tm = picked[pos - 1]; picked[pos - 1] = picked[pos]; picked[pos] = tm;
        pos--;
      }
    }
    let n = 0;
    for (let pi = 0; pi < picked.length; pi++) {
      const m = picked[pi];
      let col = KIND[m.kind] ?? KIND.chimp;
      let tx = m.position[0], tz = m.position[2], ty = ctx.groundHeight(tx, tz) + 1.2;
      if (m.kind === 'chimp') {
        const other = anims.get(m.entityId);
        if (other) { tmpCol.set(other.troopColor); col = tmpCol; if (world.time - m.seenAt < 0.05) { tx = other.head.x; ty = other.top + 0.5; tz = other.head.z; } }
      }
      const age = clamp((world.time - m.seenAt) / 6, 0, 1);
      const k = frame.closeView ? 1 : Math.max(1, 10 * upp);
      P.set(tx, ty + Math.sin(frame.elapsed * 2 + n) * 0.08, tz); Q.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, frame.elapsed * 0.8 + n); S.set(k * 0.8, k * 1.3, k * 0.8);
      M.compose(P, Q, S);
      markers.setMatrixAt(n, M);
      markers.setColorAt(n, tmpCol.copy(col).multiplyScalar(1 - age * 0.5));
      const alpha = (1 - age * 0.7) * (n < LINE_MARKERS ? 0.7 : 0);
      const po = n * 12, co = n * 16;
      const gy = ctx.groundHeight(tx, tz) + 0.2;
      memPos[po] = a.head.x; memPos[po + 1] = a.head.y; memPos[po + 2] = a.head.z;
      memPos[po + 3] = tx; memPos[po + 4] = ty; memPos[po + 5] = tz;
      memPos[po + 6] = tx; memPos[po + 7] = ty; memPos[po + 8] = tz;
      memPos[po + 9] = tx; memPos[po + 10] = gy; memPos[po + 11] = tz;
      const cr = col.r, cg = col.g, cb = col.b;
      memCol[co] = cr; memCol[co + 1] = cg; memCol[co + 2] = cb; memCol[co + 3] = alpha * 0.25;
      memCol[co + 4] = cr; memCol[co + 5] = cg; memCol[co + 6] = cb; memCol[co + 7] = alpha;
      memCol[co + 8] = cr; memCol[co + 9] = cg; memCol[co + 10] = cb; memCol[co + 11] = 0.5;
      memCol[co + 12] = cr; memCol[co + 13] = cg; memCol[co + 14] = cb; memCol[co + 15] = 0.15;
      n++;
    }
    markers.count = n;
    markers.instanceMatrix.needsUpdate = true;
    if (markers.instanceColor) markers.instanceColor.needsUpdate = true;
    memGeo.setDrawRange(0, n * 4);
    memGeo.attributes.position.needsUpdate = true; memGeo.attributes.color.needsUpdate = true;
  }
  return {
    update, setOverlayPass, renderOverlay,
    dispose() { setOverlayPass(false); accents.removeFromParent(); parent.remove(group); markers.dispose(); disposables.forEach(d => d.dispose()); },
  };
}
