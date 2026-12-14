// Interaction and vocal FX, kept tasteful: expanding sound rings patterned per
// call type, dust/leaf bursts and impact flashes for fights and displays, a
// slow red danger pulse for intergroup encounters and killings, a gold crown
// flare for alpha takeovers, soft light links for grooming/consolation and
// motion streaks behind chases. All timing is in real seconds so effects stay
// readable at any simulation speed.
// Stage W10 (field map): a call ring is still drawn at the caller, sized for a close view (5 to 18 m, not the call's
// reach: the reach is the arc of the strategy and map views, render/env/party-marks.ts). What is new here is the
// listeners: when a long call is first seen, every drawn animal inside its radius is noted (creatures/heard.ts; the
// pose code turns its head and holds its clip), and in the strategy view a small ring blips on each of them as the
// arc reaches it (drawn over the canopy, from a fixed table: one more draw call only while a blip is live). The blip
// is a stylization.
import * as THREE from 'three';
import type { Call, CallKind, Interaction, World } from '../../types';
import type { Anim, CreatureContext, CreatureFrame } from '../creatures';
import { clamp, hash01 } from './util';
import { FRESH_CALL_H, arrivalDelay, drawsReach } from '../callreach';
import { HEARD_MAX_RATE, createHeard, noteHeard } from './heard';

const MAX_RINGS = 192;
const MAX_PARTICLES = 1600;
const MAX_LINKS = 64;
const LINK_SEG = 12;
const TRAIL_LEN = 14;
const MAX_TRAILS = 40;

interface Ring {
  x: number; y: number; z: number; r0: number; r1: number; life: number; thick: number; alpha: number;
  color: THREE.Color; jag: number; fill: number; start: number;
}
interface Particle { x: number; y: number; z: number; vx: number; vy: number; vz: number; life: number; age: number; size: number; grow: number; r: number; g: number; b: number; a: number; drag: number; grav: number; flutter: number; }

const C = (hex: string) => new THREE.Color(hex);
const COL = {
  hoot: C('#ffe3a3'), hootPeak: C('#fff1cf'), scream: C('#ff5646'), grunt: C('#d6e4ff'), laugh: C('#ffc477'), alarm: C('#9eeeff'),
  bark: C('#ffa057'), drum: C('#e2b77c'), whimper: C('#b9c9ff'), food: C('#dbf08c'), danger: C('#ff3b2f'), kill: C('#c4121c'), gold: C('#ffd060'),
};

export function createFX(parent: THREE.Object3D, ctx: CreatureContext) {
  const reduceMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : { matches: false };
  const group = new THREE.Group();
  group.name = 'fx';
  parent.add(group);
  const disposables: { dispose(): void }[] = [];
  const own = <T extends { dispose(): void }>(x: T) => { disposables.push(x); return x; };

  // ---- Rings (instanced ground-plane quads) --------------------------------
  const ringGeo = own(new THREE.InstancedBufferGeometry());
  const base = new THREE.PlaneGeometry(2, 2); base.rotateX(-Math.PI / 2);
  ringGeo.index = base.index; ringGeo.setAttribute('position', base.getAttribute('position')); ringGeo.setAttribute('uv', base.getAttribute('uv'));
  const aRing = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RINGS * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const aStyle = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RINGS * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const aColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_RINGS * 3), 3).setUsage(THREE.DynamicDrawUsage);
  ringGeo.setAttribute('aRing', aRing); ringGeo.setAttribute('aStyle', aStyle); ringGeo.setAttribute('aColor', aColor);
  ringGeo.instanceCount = 0;
  const ringMat = own(new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, forceSinglePass: true,
    vertexShader: `attribute vec4 aRing; attribute vec4 aStyle; attribute vec3 aColor; varying vec2 vUv; varying vec4 vStyle; varying vec3 vColor;
      void main(){ vUv = uv * 2.0 - 1.0; vStyle = aStyle; vColor = aColor;
        vec3 p = aRing.xyz + vec3(position.x * aRing.w, 0.0, position.z * aRing.w);
        gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0); }`,
    fragmentShader: `varying vec2 vUv; varying vec4 vStyle; varying vec3 vColor;
      void main(){ float r = length(vUv); float ang = atan(vUv.y, vUv.x);
        r += vStyle.z * 0.035 * sin(ang * 23.0) * sin(ang * 7.0 + 1.3);
        float w = max(0.012, vStyle.x);
        float ring = exp(-pow((r - (1.0 - w)) / w, 2.0));
        float fill = vStyle.w * smoothstep(1.0, 0.0, r) * 0.35;
        float a = (ring + fill) * vStyle.y * smoothstep(1.02, 0.96, r);
        if (a < 0.003) discard; gl_FragColor = vec4(vColor * a, a); }`,
  }));
  const ringMesh = new THREE.Mesh(ringGeo, ringMat);
  ringMesh.frustumCulled = false; ringMesh.renderOrder = 12;
  group.add(ringMesh);
  function blankRing(): Ring {
    return { x: 0, y: 0, z: 0, r0: 0, r1: 0, life: 0, thick: 0, alpha: 0, color: COL.gold, jag: 0, fill: 0, start: 0 };
  }
  // Mutable numeric closure state in a typed array (0:lastTime, 1:previousWorld, 2:spawnBudget, 3:blipUntil, 4:seed, 5:ringCount, 6:scheduledCount, 7:particleCount, 8:blipNext) so writes never box (GP-1).
  const FXS = new Float64Array([-Infinity, -Infinity, 0, -Infinity, ctx.world.seed, 0, 0, 0, 0]);
  const rings = Array.from({ length: MAX_RINGS }, blankRing), scheduled = Array.from({ length: 400 }, blankRing);
  function ring(x: number, y: number, z: number, r0: number, r1: number, life: number, thick: number, alpha: number,
    color: THREE.Color, jag: number, fill: number, now: number, delay = 0) {
    if (delay > 0 ? FXS[6] === scheduled.length : FXS[5] === MAX_RINGS) return;
    const r = delay > 0 ? scheduled[FXS[6]++] : rings[FXS[5]++];
    r.x = x; r.y = y; r.z = z; r.r0 = r0; r.r1 = r1; r.life = life; r.thick = thick;
    r.alpha = alpha; r.color = color; r.jag = jag; r.fill = fill; r.start = now + delay;
  }

  const pGeo = own(new THREE.BufferGeometry());
  const pPos = new Float32Array(MAX_PARTICLES * 3), pCol = new Float32Array(MAX_PARTICLES * 4), pSize = new Float32Array(MAX_PARTICLES);
  pGeo.setAttribute('position', new THREE.BufferAttribute(pPos, 3).setUsage(THREE.DynamicDrawUsage));
  pGeo.setAttribute('aColor', new THREE.BufferAttribute(pCol, 4).setUsage(THREE.DynamicDrawUsage));
  pGeo.setAttribute('aSize', new THREE.BufferAttribute(pSize, 1).setUsage(THREE.DynamicDrawUsage));
  const pMat = own(new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: { uViewH: { value: 800 } },
    vertexShader: `attribute vec4 aColor; attribute float aSize; uniform float uViewH; varying vec4 vC;
      void main(){ vC = aColor; vec4 mv = modelViewMatrix * vec4(position, 1.0); gl_Position = projectionMatrix * mv;
        bool persp = projectionMatrix[2][3] == -1.0;
        gl_PointSize = aSize * projectionMatrix[1][1] * uViewH * 0.5 / (persp ? max(0.1, -mv.z) : 1.0); }`,
    fragmentShader: `varying vec4 vC; void main(){ vec2 d = gl_PointCoord * 2.0 - 1.0; float r = dot(d, d); if (r > 1.0) discard; float a = vC.a * (1.0 - r) * (1.0 - r); gl_FragColor = vec4(vC.rgb, a); }`,
  }));
  const points = new THREE.Points(pGeo, pMat);
  points.frustumCulled = false; points.renderOrder = 13;
  group.add(points);
  const particles: Particle[] = Array.from({ length: MAX_PARTICLES }, () => ({
    x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, life: 0, age: 0, size: 0, grow: 0, r: 0, g: 0, b: 0, a: 0, drag: 0, grav: 0, flutter: 0
  }));
  function particle(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number, grow: number,
    r: number, g: number, b: number, a: number, drag = 1, grav = 0, flutter = 0) {
    if (FXS[7] === MAX_PARTICLES) return;
    const p = particles[FXS[7]++];
    p.x = x; p.y = y; p.z = z; p.vx = vx; p.vy = vy; p.vz = vz; p.life = life; p.age = 0;
    p.size = size; p.grow = grow; p.r = r; p.g = g; p.b = b; p.a = a; p.drag = drag; p.grav = grav; p.flutter = flutter;
  }
  function rnd() { const s = (Math.imul(FXS[4], 1664525) + 1013904223) >>> 0; FXS[4] = s; return s / 4294967296; }
  function dust(x: number, y: number, z: number, n: number, s: number, strength = 1) {
    let sd = FXS[4] >>> 0, pc = FXS[7];
    for (let i = 0; i < n && pc < MAX_PARTICLES; i++) {
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const a = (sd / 4294967296) * Math.PI * 2;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const sp = (0.4 + (sd / 4294967296) * 1.2) * strength;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const shade = 0.55 + (sd / 4294967296) * 0.2;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const vy = 0.15 + (sd / 4294967296) * 0.35;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const life = 0.7 + (sd / 4294967296) * 0.6;
      const sa = Math.sin(a), ca = Math.cos(a), p = particles[pc++];
      p.x = x + sa * 0.25 * s; p.y = y + 0.04; p.z = z + ca * 0.25 * s;
      p.vx = sa * sp; p.vy = vy; p.vz = ca * sp; p.life = life; p.age = 0;
      p.size = 0.1 * s; p.grow = 0.32 * s;
      p.r = 0.62 * shade + 0.1; p.g = 0.52 * shade + 0.08; p.b = 0.38 * shade; p.a = 0.26;
      p.drag = 2.6; p.grav = 0.1; p.flutter = 0;
    }
    FXS[4] = sd; FXS[7] = pc;
  }
  function leaves(x: number, y: number, z: number, n: number, s: number) {
    let sd = FXS[4] >>> 0, pc = FXS[7];
    for (let i = 0; i < n && pc < MAX_PARTICLES; i++) {
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const a = (sd / 4294967296) * Math.PI * 2;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const sp = 0.5 + (sd / 4294967296) * 1.5;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const g = 0.35 + (sd / 4294967296) * 0.25;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const vy = 0.6 + (sd / 4294967296) * 1.4;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const life = 1.6 + (sd / 4294967296);
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const r = 0.18 + (sd / 4294967296) * 0.25;
      const p = particles[pc++];
      p.x = x; p.y = y; p.z = z; p.vx = Math.sin(a) * sp; p.vy = vy; p.vz = Math.cos(a) * sp;
      p.life = life; p.age = 0; p.size = 0.06 * s; p.grow = 0;
      p.r = r; p.g = g; p.b = 0.1; p.a = 0.9; p.drag = 1.4; p.grav = 2.2; p.flutter = 3;
    }
    FXS[4] = sd; FXS[7] = pc;
  }
  function flash(x: number, y: number, z: number, s: number, color = COL.hootPeak) {
    particle(x, y, z, 0, 0, 0, 0.14, 0.3 * s, 0.8 * s, color.r, color.g, color.b, 0.7, 1, 0, 0);
    for (let i = 0; i < 4; i++) { const a = rnd() * Math.PI * 2; particle(x, y, z, Math.sin(a) * 2.2, 0.8 + rnd(), Math.cos(a) * 2.2, 0.25, 0.07 * s, 0, 1, 0.92, 0.7, 0.9, 4, 3, 0); }
  }
  function goldBurst(x: number, y: number, z: number, s: number) {
    for (let i = 0; i < 40; i++) {
      const a = rnd() * Math.PI * 2, sp = 0.4 + rnd() * 1.4;
      particle(x + Math.sin(a) * 0.3, y + rnd() * 0.3, z + Math.cos(a) * 0.3, Math.sin(a) * sp, 1.5 + rnd() * 2.5, Math.cos(a) * sp, 1.6 + rnd(), 0.12 * s, 0, 1, 0.8 + rnd() * 0.15, 0.35, 0.95, 1.2, -0.3, 0);
    }
  }

  // ---- Links (grooming / consolation / sharing) and chase streaks ---------------
  const lGeo = own(new THREE.BufferGeometry());
  const lPos = new Float32Array((MAX_LINKS * LINK_SEG * 2 + MAX_TRAILS * TRAIL_LEN * 2) * 3);
  const lCol = new Float32Array((MAX_LINKS * LINK_SEG * 2 + MAX_TRAILS * TRAIL_LEN * 2) * 4);
  lGeo.setAttribute('position', new THREE.BufferAttribute(lPos, 3).setUsage(THREE.DynamicDrawUsage));
  lGeo.setAttribute('color', new THREE.BufferAttribute(lCol, 4).setUsage(THREE.DynamicDrawUsage));
  const lines = new THREE.LineSegments(lGeo, own(new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })));
  lines.frustumCulled = false; lines.renderOrder = 14;
  group.add(lines);
  const trails = Array.from({ length: MAX_TRAILS }, () => ({ id: -1, pts: new Float32Array(TRAIL_LEN * 3), n: 0, head: 0, at: 0, col: new THREE.Color(), alive: 0 }));
  // Retained events may share low ID bits. Prefer a free slot, then the least recently seen.
  function eventSlot(id: number, ids: Float64Array, touched: Float64Array, now: number) {
    const base = Math.imul(id, 0x9e3779b1) >>> 20;
    let slot = base;
    for (let i = 0; i < 8; i++) {
      const j = (base + i) & 4095;
      if (ids[j] === id || ids[j] < 0) { slot = j; break; }
      if (touched[j] < touched[slot]) slot = j;
    }
    touched[slot] = now;
    return slot;
  }
  const callTime = new Float64Array(4096), interactionTime = new Float64Array(4096);
  const seenCalls = new Float64Array(4096).fill(-1);
  const interactionId = new Float64Array(4096).fill(-1), burst = new Float64Array(4096);
  const vocalId = new Float64Array(160).fill(-1), vocalAt = new Float64Array(160);
  const alphaTroop = new Float64Array(160).fill(-1), alphaId = new Float64Array(160).fill(-1);

  // ---- Stage W10: listeners (field map only; the 160 m map keeps its 20 m rule in creatures.ts) -------------------
  const fieldMap = ctx.world.size > 1000;
  const heard = createHeard(256);
  const BLIP: Partial<Record<CallKind, THREE.Color>> = { scream: COL.scream, bark: COL.bark, 'alarm-hoo': COL.alarm, drum: COL.drum };
  // Listener blips (strategy view): the ring quads again, but drawn over the canopy (no depth test: listeners sit under
  // crowns, where a depth-tested ring is hidden from above). A fixed table, one more draw call only while any is live.
  const MAX_BLIPS = 96, BLIP_LIFE = 0.9;
  const blipGeo = own(new THREE.InstancedBufferGeometry());
  blipGeo.index = base.index; blipGeo.setAttribute('position', base.getAttribute('position')); blipGeo.setAttribute('uv', base.getAttribute('uv'));
  const bRing = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BLIPS * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const bStyle = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BLIPS * 4), 4).setUsage(THREE.DynamicDrawUsage);
  const bColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX_BLIPS * 3), 3).setUsage(THREE.DynamicDrawUsage);
  blipGeo.setAttribute('aRing', bRing); blipGeo.setAttribute('aStyle', bStyle); blipGeo.setAttribute('aColor', bColor);
  blipGeo.instanceCount = 0;
  const blipMat = own(ringMat.clone()); blipMat.depthTest = false;
  const blipMesh = new THREE.Mesh(blipGeo, blipMat);
  blipMesh.frustumCulled = false; blipMesh.renderOrder = 12; blipMesh.visible = false;
  group.add(blipMesh);
  // Per blip: x, y, z, final radius; start time; colour; the animal it marks.
  const blipAt = new Float32Array(MAX_BLIPS * 4), blipStart = new Float64Array(MAX_BLIPS).fill(-Infinity), blipCol = new Float32Array(MAX_BLIPS * 3);
  const blipId = new Int32Array(MAX_BLIPS).fill(-1);
  function blip(id: number, x: number, y: number, z: number, r1: number, start: number, color: THREE.Color) {
    const k = FXS[8]; FXS[8] = (k + 1) % MAX_BLIPS;
    blipAt[k * 4] = x; blipAt[k * 4 + 1] = y; blipAt[k * 4 + 2] = z; blipAt[k * 4 + 3] = r1; blipStart[k] = start; blipId[k] = id;
    blipCol[k * 3] = color.r; blipCol[k * 3 + 1] = color.g; blipCol[k * 3 + 2] = color.b;
    const end = start + BLIP_LIFE; if (end > FXS[3]) FXS[3] = end;
  }
  function updateBlips(now: number, closeView: boolean, anims: Map<number, Anim>) {
    if (now >= FXS[3] || closeView) { if (blipMesh.visible) { blipMesh.visible = false; blipGeo.instanceCount = 0; } return; }
    const R = bRing.array as Float32Array, S = bStyle.array as Float32Array, Cc = bColor.array as Float32Array;
    let n = 0;
    for (let k = 0; k < MAX_BLIPS; k++) {
      const t = (now - blipStart[k]) / BLIP_LIFE;
      if (!(t >= 0 && t < 1)) continue;
      // The ring is drawn where its animal is now, not where it stood when the call was given: the arc reaches a far
      // listener up to 2.4 s later, and at 1 min/s a walker is 15 to 100 m further on by then (a ring left on the path
      // behind a walking party read as nobody's). One map lookup per live blip; the ground is asked only if it moved.
      const b = anims.get(blipId[k]);
      if (b && b.carry === 0 && (Math.abs(b.bx - blipAt[k * 4]) > 0.05 || Math.abs(b.bz - blipAt[k * 4 + 2]) > 0.05)) {
        blipAt[k * 4] = b.bx; blipAt[k * 4 + 1] = (b.elevated > 0.5 ? b.by : ctx.groundHeight(b.bx, b.bz)) + 0.12; blipAt[k * 4 + 2] = b.bz;
      }
      const e = 1 - Math.pow(1 - t, 2.2), r1 = blipAt[k * 4 + 3];
      R[n * 4] = blipAt[k * 4]; R[n * 4 + 1] = blipAt[k * 4 + 1]; R[n * 4 + 2] = blipAt[k * 4 + 2]; R[n * 4 + 3] = r1 * (0.35 + 0.65 * e);
      S[n * 4] = 0.1; S[n * 4 + 1] = 0.85 * (1 - t) * Math.min(1, t * 8); S[n * 4 + 2] = 0; S[n * 4 + 3] = 0.12;
      Cc[n * 3] = blipCol[k * 3]; Cc[n * 3 + 1] = blipCol[k * 3 + 1]; Cc[n * 3 + 2] = blipCol[k * 3 + 2];
      n++;
    }
    blipGeo.instanceCount = n; blipMesh.visible = n > 0;
    bRing.needsUpdate = bStyle.needsUpdate = bColor.needsUpdate = true;
  }
  /** Notes every drawn animal inside the call's radius; in the strategy view each gets a small ring as the arc arrives. */
  function noteListeners(call: Call, frame: CreatureFrame, list: readonly Anim[], now: number) {
    const cx = call.position[0], cz = call.position[2], r2 = call.radius * call.radius;
    for (let index = 0; index < list.length; index++) {
      const b = list[index];
      const c = b.chimp;
      if (!c.alive || b.id === call.callerId) continue;
      const dx = c.position[0] - cx, dz = c.position[2] - cz, d2 = dx * dx + dz * dz;
      if (d2 > r2) continue;
      const delay = arrivalDelay(Math.sqrt(d2), call.radius);
      // The head turn and the hold have a refractory time (heard.ts); the blip marks every call the animal is inside.
      noteHeard(heard, b.slot, b.id, now + delay, cx, cz);
      if (frame.closeView || !b.visible || b.carry !== 0) continue;
      // A ring about 22 px in radius around the animal's disc at any strategy zoom (design assumption).
      const s = b.morph.size, r1 = Math.max(1.9 * s, 22 * s / Math.max(1, b.px));
      blip(b.id, b.bx, (b.elevated > 0.5 ? b.by : ctx.groundHeight(b.bx, b.bz)) + 0.12, b.bz, r1, now + delay, BLIP[call.kind] ?? COL.hoot);
    }
  }

  function callRing(x: number, y: number, z: number, s: number, now: number, delay: number,
    radius: number, life: number, thick: number, alpha: number, color: THREE.Color, jag = 0, fill = 0, yy = y) {
    ring(x, yy, z, 0.25 * s, radius, life, thick, alpha, color, jag, fill, now, delay);
  }
  const delays0 = [0, 0.45, 0.85, 1.15];
  const delays1 = [0, 0.16, 0.32];
  const delays2 = [0, 0.28];
  const delays3 = [0, 0.22, 0.44];
  const delays4 = [0, 0.55, 1.1, 1.65];
  const delays5 = [0, 0.3, 0.55];
  const delays6 = [0, 0.3];
  function callPattern(kind: CallKind, x: number, y: number, z: number, radius: number, s: number, now: number, gy: number) {
    const R = clamp(radius, 5, 18);
    switch (kind) {
      case 'pant-hoot':
        for (let i = 0; i < delays0.length; i++) callRing(x, y, z, s, now, delays0[i], R * (0.22 + i * 0.07), 1.2, 0.05, 0.18 + i * 0.05, COL.hoot);
        callRing(x, y, z, s, now, 1.55, R * 0.85, 1.8, 0.06, 0.5, COL.hootPeak, 0, 0.08);
        callRing(x, y, z, s, now, 1.8, R * 0.65, 1.5, 0.05, 0.32, COL.hoot);
        break;
      case 'scream': for (let i = 0; i < delays1.length; i++) callRing(x, y, z, s, now, delays1[i], R * 0.3, 0.75, 0.05, 0.55, COL.scream, 1); break;
      case 'pant-grunt': for (let i = 0; i < delays2.length; i++) callRing(x, y, z, s, now, delays2[i], 1.6 * s, 0.9, 0.12, 0.5, COL.grunt); break;
      case 'laugh': for (let i = 0; i < delays3.length; i++) callRing(x, y, z, s, now, delays3[i], 1.9 * s, 0.8, 0.1, 0.55, COL.laugh, 0.3); break;
      case 'alarm-hoo': for (let i = 0; i < delays4.length; i++) callRing(x, y, z, s, now, delays4[i], R * 0.35, 1.1, 0.07, 0.45, COL.alarm, 0, 0.08); break;
      case 'bark': callRing(x, y, z, s, now, 0, R * 0.3, 0.6, 0.06, 0.85, COL.bark, 0.5); break;
      case 'drum': for (let i = 0; i < delays5.length; i++) callRing(x, y, z, s, now, delays5[i], R * 0.25, 1.1, 0.16, 0.7, COL.drum, 0, 0.2, gy + 0.08); dust(x, gy, z, 10, s, 0.8); break;
      case 'whimper': callRing(x, y, z, s, now, 0, 0.9 * s, 0.9, 0.12, 0.35, COL.whimper); break;
      case 'food-grunt': for (let i = 0; i < delays6.length; i++) callRing(x, y, z, s, now, delays6[i], 2.2 * s, 0.9, 0.1, 0.5, COL.food); break;
    }
  }

  function linkArc(ln: number, a: THREE.Vector3, b: THREE.Vector3, color: THREE.Color, alpha: number, now: number, lift: number) {
    for (let i = 0; i < LINK_SEG; i++) for (let k = 0; k < 2; k++) {
      const t = (i + k) / LINK_SEG;
      const o = ln * LINK_SEG * 2 + i * 2 + k;
      lPos[o * 3] = a.x + (b.x - a.x) * t; lPos[o * 3 + 1] = a.y + (b.y - a.y) * t + Math.sin(Math.PI * t) * lift; lPos[o * 3 + 2] = a.z + (b.z - a.z) * t;
      const flow = 0.45 + 0.55 * Math.pow(0.5 + 0.5 * Math.sin(t * 12 - now * 4), 3);
      const aa = alpha * flow * Math.sin(Math.PI * t) ** 0.5;
      lCol[o * 4] = color.r * aa; lCol[o * 4 + 1] = color.g * aa; lCol[o * 4 + 2] = color.b * aa; lCol[o * 4 + 3] = aa;
    }
  }

  const A = new THREE.Vector3(), Bv = new THREE.Vector3();
  const LINK_COL: Record<string, THREE.Color> = { groom: C('#8ff0d4'), console: C('#ffc0d8'), reconcile: C('#ffd9ec'), share: C('#ffd27a'), beg: C('#ffd27a'), coalition: C('#ffc24a'), consort: C('#ff9fc4'), guard: C('#ff9fc4') };

  function update(frame: CreatureFrame, world: World, anims: Map<number, Anim>, dt: number, list: readonly Anim[]) {
    const now = frame.elapsed;
    const cut = frame.dt > 0.25 || now < FXS[0] || world.time < FXS[1];
    FXS[1] = world.time; FXS[0] = now;
    if (cut) {
      FXS[5] = FXS[6] = FXS[7] = 0;
      blipStart.fill(-Infinity); vocalId.fill(-1); alphaTroop.fill(-1);
      for (let i = 0; i < trails.length; i++) trails[i].id = -1;
    }
    pMat.uniforms.uViewH.value = frame.viewH || 800;
    const sb = FXS[2] + dt * 30; FXS[2] = sb < 8 ? sb : 8;
    // Calls → sound rings (once per call record).
    if (dt > 0) for (let entryIndex = 0; entryIndex < world.calls.length; entryIndex++) {
      const call = world.calls[entryIndex];
      const index = eventSlot(call.id, seenCalls, callTime, now);
      if (seenCalls[index] === call.id) continue;
      seenCalls[index] = call.id;
      if (cut) continue;
      // Stage W10: who hears it (not at speeds where a second of looking would span minutes).
      if (fieldMap && drawsReach(call.kind) && world.time - call.time <= FRESH_CALL_H && frame.simRate <= HEARD_MAX_RATE) noteListeners(call, frame, list, now);
      if (world.time - call.time > 0.25 || FXS[2] < 1) continue;
      const a = anims.get(call.callerId);
      if (a && !a.visible && FXS[5] > MAX_RINGS * 0.5) continue;
      FXS[2] -= 1;
      const s = a?.morph.size ?? 1.4;
      const x = a ? a.head.x : call.position[0], z = a ? a.head.z : call.position[2];
      const gy = ctx.groundHeight(x, z);
      const y = a ? a.head.y : gy + 1.2;
      callPattern(call.kind, x, y, z, (call.radius ?? 20) * 0.3, s, now, a ? (a.elevated > 0.5 ? a.by : gy) : gy);
      if (a) { vocalId[a.slot] = a.id; vocalAt[a.slot] = now; }
    }

    // Vocal fallback for animals vocalizing without a call record.
    for (let index = 0; index < list.length; index++) {
      const a = list[index];
      const c = a.chimp;
      if (!a.visible || !c.vocal || (c.vocalUntil ?? -1) < world.time || FXS[2] < 1) continue;
      const last = vocalId[a.slot] === a.id ? vocalAt[a.slot] : -99;
      const period = c.vocal === 'pant-hoot' ? 4.5 : c.vocal === 'alarm-hoo' ? 2.5 : c.vocal === 'scream' ? 1.2 : 1.8;
      if (now - last < period) continue;
      vocalId[a.slot] = a.id; vocalAt[a.slot] = now;
      FXS[2] -= 1;
      const gy = a.elevated > 0.5 ? a.by : ctx.groundHeight(a.bx, a.bz);
      callPattern(c.vocal, a.head.x, a.head.y, a.head.z, 20 * 0.3, a.morph.size, now, gy);
    }
    // Alpha changes → crown flare.
    for (let i = 0; i < world.troops.length && i < 160; i++) {
      const t = world.troops[i], winner = anims.get(t.alphaId);
      if (dt > 0 && !cut && winner && (alphaTroop[i] === t.id ? alphaId[i] !== t.alphaId : winner.cues.takeover.active)) crownFlare(winner, now);
      alphaTroop[i] = t.id; alphaId[i] = t.alphaId;
    }
    for (let i = 0; i < list.length; i++) {
      const a = list[i], e = a.cues.impact;
      if (!e.pending) continue;
      e.pending = false;
      if (cut || dt <= 0 || e.actor !== a.id || !a.visible) continue;
      if (e.wet) ctx.ripple?.(e.x, e.z, 0.65);
      for (let j = 0; j < 6; j++) {
        const angle = hash01(e.id, 30 + j) * Math.PI * 2, speed = 0.35 + hash01(e.id, 40 + j);
        particle(e.x, e.y + 0.01, e.z, Math.sin(angle) * speed, 0.7 + hash01(e.id, 50 + j), Math.cos(angle) * speed,
          0.18 + 0.18 * hash01(e.id, 60 + j), 0.045, 0.025, 0.34, 0.49, 0.6, 0.85, 2.6, 9.8);
      }
    }
    let ln = 0;
    const active = world.interactions;
    for (let entryIndex = 0; entryIndex < active.length; entryIndex++) {
      const it = active[entryIndex];
      const ended = it.end != null && it.end < world.time;
      const a = anims.get(it.actorId), b = anims.get(it.targetId);
      if (it.start > world.time) continue;
      if (dt > 0 && !cut) interactionFX(it, a, b, now, ended);
      if (it.kind === 'coalition') {
        const ally = a && anims.get(a.cues.coalition.other);
        if (!ended && a && ally && a.cues.coalition.active && a.cues.coalition.episode === it.id && ln < MAX_LINKS)
          linkArc(ln++, a.head, ally.head, LINK_COL.coalition, 0.45, now, 0.5);
        continue;
      }
      if (!ended && a && b && (a.visible || b.visible) && ln < MAX_LINKS) {
        const col = LINK_COL[it.kind];
        if (col) {
          A.copy(a.head); Bv.copy(b.head);
          A.y -= 0.12 * a.morph.size; Bv.y -= 0.12 * b.morph.size;
          const d = A.distanceTo(Bv);
          if (d < 25) { linkArc(ln++, A, Bv, col, it.kind === 'groom' ? 0.55 : 0.45, now, Math.min(1.2, 0.25 + d * 0.15)); }
        }
      }
    }
    // Groom links also from pairings without an interaction record.
    if (!active.length) for (let index = 0; index < list.length; index++) {
      const a = list[index];
      if (ln >= MAX_LINKS) break;
      if (a.chimp.action !== 'groom' || !a.paired || a.partnerId < 0) continue;
      const b = anims.get(a.partnerId);
      if (!b || (!a.visible && !b.visible)) continue;
      A.copy(a.head); Bv.copy(b.head); A.y -= 0.12 * a.morph.size; Bv.y -= 0.12 * b.morph.size;
      linkArc(ln++, A, Bv, LINK_COL.groom, 0.5, now, 0.3);
    }
    // Forget bursts of interactions that are gone (O(n) with a reused set; this ran a closure per entry per
    // interaction every frame, ~14 MB/s of garbage at 1 day/s).
    for (let i = 0; i < trails.length; i++) if (!anims.has(trails[i].id)) trails[i].id = -1;
    let tn = 0;
    const baseOff = MAX_LINKS * LINK_SEG * 2;
    // Time-lapse smear (visual plan A2, subtle): in close views an animal moving faster than any real gait leaves
    // a faint dark streak; off with prefers-reduced-motion.
    const smearOk = frame.closeView && !reduceMotion.matches;
    for (let index = 0; index < list.length; index++) {
      const a = list[index];
      const lapse = smearOk && a.visible && a.lapse > 0.5 && a.gait !== 'gallop';
      const fast = (a.visible && a.gait === 'gallop' && a.speed > 1.2 * a.morph.size) || lapse;
      let tr, free = -1;
      for (let i = 0; i < trails.length; i++) {
        if (trails[i].id === a.id) { tr = trails[i]; break; }
        if (trails[i].id < 0) free = i;
      }
      if (fast && !tr && free >= 0) {
        tr = trails[free]; tr.id = a.id; tr.n = tr.head = tr.at = 0; tr.alive = 1;
      }
      if (!tr) continue;
      const act = a.chimp.action;
      if (lapse) tr.col.setRGB(0.09, 0.08, 0.07);
      else tr.col.copy(act === 'flee' ? COL.alarm : act === 'charge' || act === 'attack' || act === 'display' ? COL.scream : act === 'hunt' ? COL.bark : COL.hoot);
      tr.alive = fast ? 1 : tr.alive - dt * 2;
      if (tr.alive <= 0) { tr.id = -1; continue; }
      if (fast && now - tr.at > 0.035) {
        tr.at = now;
        const y = a.by + a.lift * 0.6 + 0.35 * a.morph.size;
        tr.pts[tr.head * 3] = a.bx; tr.pts[tr.head * 3 + 1] = y; tr.pts[tr.head * 3 + 2] = a.bz;
        tr.head = (tr.head + 1) % TRAIL_LEN; tr.n = Math.min(TRAIL_LEN, tr.n + 1);
        if (!lapse && rnd() < dt * 8 && a.elevated < 0.5) dust(a.bx, ctx.groundHeight(a.bx, a.bz), a.bz, 2, a.morph.size, 0.5);
      }
      for (let i = 0; i + 1 < tr.n && tn < MAX_TRAILS * TRAIL_LEN; i++) {
        const i0 = (tr.head - 1 - i + TRAIL_LEN * 2) % TRAIL_LEN, i1 = (tr.head - 2 - i + TRAIL_LEN * 2) % TRAIL_LEN;
        const o = (baseOff + tn * 2);
        const p = tr.pts;
        lPos[o * 3] = p[i0 * 3]; lPos[o * 3 + 1] = p[i0 * 3 + 1]; lPos[o * 3 + 2] = p[i0 * 3 + 2];
        lPos[o * 3 + 3] = p[i1 * 3]; lPos[o * 3 + 4] = p[i1 * 3 + 1]; lPos[o * 3 + 5] = p[i1 * 3 + 2];
        const a0 = (1 - i / tr.n) * 0.6 * tr.alive, a1 = (1 - (i + 1) / tr.n) * 0.6 * tr.alive;
        const cr = tr.col.r, cg = tr.col.g, cb = tr.col.b, q = o * 4;
        lCol[q] = cr * a0; lCol[q + 1] = cg * a0; lCol[q + 2] = cb * a0; lCol[q + 3] = a0;
        lCol[q + 4] = cr * a1; lCol[q + 5] = cg * a1; lCol[q + 6] = cb * a1; lCol[q + 7] = a1;
        tn++;
      }
    }
    // Compact: links occupy the first block, trails a second block; draw both ranges via zeroed gaps.
    for (let i = ln * LINK_SEG * 2; i < MAX_LINKS * LINK_SEG * 2; i++) lCol[i * 4 + 3] = 0, lCol[i * 4] = lCol[i * 4 + 1] = lCol[i * 4 + 2] = 0;
    lGeo.setDrawRange(0, baseOff + tn * 2);
    lGeo.attributes.position.needsUpdate = true; lGeo.attributes.color.needsUpdate = true;

    updateBlips(now, frame.closeView, anims);
    // Scheduled rings.
    for (let i = FXS[6] - 1; i >= 0; i--) {
      const r = scheduled[i];
      if (r.start > now) continue;
      if (FXS[5] < MAX_RINGS) {
        const dst = rings[FXS[5]++];
        dst.x = r.x; dst.y = r.y; dst.z = r.z; dst.r0 = r.r0; dst.r1 = r.r1; dst.life = r.life;
        dst.thick = r.thick; dst.alpha = r.alpha; dst.color = r.color; dst.jag = r.jag; dst.fill = r.fill; dst.start = now;
      }
      scheduled[i] = scheduled[--FXS[6]]; scheduled[FXS[6]] = r;
    }
    let rn = 0;
    const R = aRing.array as Float32Array, S = aStyle.array as Float32Array, Cc = aColor.array as Float32Array;
    for (let i = FXS[5] - 1; i >= 0; i--) {
      const r = rings[i];
      const t = (now - r.start) / r.life;
      if (t >= 1 || t < 0) { rings[i] = rings[--FXS[5]]; rings[FXS[5]] = r; continue; }
      const e = 1 - Math.pow(1 - t, 2.2);
      const rad = r.r0 + (r.r1 - r.r0) * e;
      R[rn * 4] = r.x; R[rn * 4 + 1] = r.y; R[rn * 4 + 2] = r.z; R[rn * 4 + 3] = rad;
      S[rn * 4] = r.thick; S[rn * 4 + 1] = r.alpha * (1 - t) * Math.min(1, t * 8); S[rn * 4 + 2] = r.jag; S[rn * 4 + 3] = r.fill;
      Cc[rn * 3] = r.color.r; Cc[rn * 3 + 1] = r.color.g; Cc[rn * 3 + 2] = r.color.b;
      rn++;
    }
    ringGeo.instanceCount = rn;
    aRing.needsUpdate = aStyle.needsUpdate = aColor.needsUpdate = true;
    // Particles.
    let pn = 0;
    for (let i = FXS[7] - 1; i >= 0; i--) {
      const p = particles[i];
      p.age += dt;
      if (p.age >= p.life) { particles[i] = particles[--FXS[7]]; particles[FXS[7]] = p; continue; }
      const k = Math.exp(-p.drag * dt);
      p.vx *= k; p.vz *= k; p.vy = p.vy * k - p.grav * dt;
      if (p.flutter) { p.vx += Math.sin(p.age * 7 + p.x) * p.flutter * dt; p.vz += Math.cos(p.age * 6 + p.z) * p.flutter * dt; }
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      const t = p.age / p.life;
      pPos[pn * 3] = p.x; pPos[pn * 3 + 1] = p.y; pPos[pn * 3 + 2] = p.z;
      pCol[pn * 4] = p.r; pCol[pn * 4 + 1] = p.g; pCol[pn * 4 + 2] = p.b; pCol[pn * 4 + 3] = p.a * (1 - t) * Math.min(1, t * 10 + 0.3);
      pSize[pn] = p.size + p.grow * t;
      pn++;
    }
    pGeo.setDrawRange(0, pn);
    pGeo.attributes.position.needsUpdate = true; (pGeo.attributes.aColor as THREE.BufferAttribute).needsUpdate = true; (pGeo.attributes.aSize as THREE.BufferAttribute).needsUpdate = true;
  }

  function crownFlare(a: Anim | undefined, now: number) {
    if (!a) return;
    const s = a.morph.size;
    const gy = a.elevated > 0.5 ? a.by : ctx.groundHeight(a.bx, a.bz);
    ring(a.bx, gy + 0.1, a.bz, 0.3, 7, 1.6, 0.08, 1, COL.gold, 0, 0.3, now);
    ring(a.bx, gy + 0.1, a.bz, 0.3, 4, 1.2, 0.1, 0.8, COL.gold, 0.2, 0, now, 0.3);
    ring(a.head.x, a.top + 0.4 * s, a.head.z, 0.1, 1.4 * s, 1.1, 0.12, 0.9, COL.gold, 0, 0.4, now, 0.1);
    goldBurst(a.head.x, a.top, a.head.z, s);
  }

  function interactionFX(it: Interaction, a: Anim | undefined, b: Anim | undefined, now: number, ended: boolean) {
    const slot = eventSlot(it.id, interactionId, interactionTime, now);
    const has = interactionId[slot] === it.id;
    const first = !has;
    const lastT = has ? burst[slot] : -99;
    if (first) { interactionId[slot] = it.id; burst[slot] = now; }
    if (ended) return;
    switch (it.kind) {
      case 'fight': case 'infanticide': {
        if (!((a && a.visible) || (b && b.visible))) break;
        const doBurst = now - lastT > 0.35, doRing = first || now - lastT > 1.3;
        if (!doBurst && !doRing) break;
        const px = a && b ? (a.bx + b.bx) * 0.5 : it.position[0], pz = a && b ? (a.bz + b.bz) * 0.5 : it.position[2];
        const gy = ctx.groundHeight(px, pz), s = a ? a.morph.size : 1.4;
        if (doBurst) {
          burst[slot] = now;
          dust(px, gy, pz, 4, s, 1.1);
          if (a && b) { A.x = (a.head.x + b.head.x) * 0.5; A.y = (a.head.y + b.head.y) * 0.5; A.z = (a.head.z + b.head.z) * 0.5; flash(A.x, A.y - 0.1 * s, A.z, s, COL.hootPeak); }
          if (rnd() < 0.3) leaves(px, gy + 0.4 * s, pz, 3, s);
        }
        if (doRing) { ring(px, gy + 0.1, pz, 0.5, 3.2 + 4 * (it.intensity ?? 0.5), 1.3, 0.1, 0.45 + 0.4 * (it.intensity ?? 0.5), it.kind === 'infanticide' ? COL.kill : COL.danger, 0, 0.25, now); }
        break;
      }
      case 'intergroup': case 'kill': {
        if (first || now - lastT > 1.4) {
          burst[slot] = now;
          const k = it.kind === 'kill';
          ring(it.position[0], ctx.groundHeight(it.position[0], it.position[2]) + 0.12, it.position[2], 1, k ? 9 : 12, 1.8, 0.06, k ? 0.8 : 0.55, k ? COL.kill : COL.danger, 0, 0.35, now);
        }
        break;
      }
      case 'display': case 'charge': {
        if (!a || !a.visible) break;
        if (now - lastT > 0.45) {
          burst[slot] = now;
          const gg = a.elevated > 0.5 ? a.by : (a.cc && a.cc.epoch >= 0 ? a.planeG : ctx.groundHeight(a.bx, a.bz));
          dust(a.bx, gg, a.bz, a.speed > 1 ? 5 : 3, a.morph.size, 0.9);
          if (it.kind !== 'charge' && rnd() < 0.5) leaves(a.head.x, a.head.y + 0.4 * a.morph.size, a.head.z, 4, a.morph.size);
        }
        break;
      }
      case 'chase': {
        if (!a || !a.visible) break;
        if (now - lastT > 0.5) {
          burst[slot] = now;
          const gg = a.cc && a.cc.epoch >= 0 ? a.planeG : ctx.groundHeight(a.bx, a.bz);
          dust(a.bx, gg, a.bz, 3, a.morph.size, 0.8);
        }
        break;
      }
      case 'alarm': {
        if (first) ring(it.position[0], ctx.groundHeight(it.position[0], it.position[2]) + 0.15, it.position[2], 0.5, 6, 1.4, 0.08, 0.5, COL.alarm, 0, 0.2, now);
        break;
      }
      default: break;
    }
  }

  return {
    update,
    /** Test hook: fire a call pattern at a position. */
    ring, callPattern,
    /** Stage W10: the animals a long call has just reached (creatures/heard.ts), read by the pose code. */
    heard,
    dispose() { parent.remove(group); base.dispose(); disposables.forEach(d => d.dispose()); },
  };
}
