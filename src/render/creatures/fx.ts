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
import { hash01 } from './util';
import { FRESH_CALL_H, arrivalDelay, drawsReach } from '../callreach';
import { HEARD_MAX_RATE, createHeard, noteHeard } from './heard';

const MAX_RINGS = 192;
const MAX_PARTICLES = 1600;
const MAX_LINKS = 64;
const LINK_SEG = 12;
const TRAIL_LEN = 14;
const MAX_TRAILS = 40;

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
  // Mutable numeric closure state in a typed array (0:lastTime, 1:previousWorld, 2:spawnBudget, 3:blipUntil, 4:seed, 5:ringCount, 6:scheduledCount, 7:particleCount, 8:blipNext, 9:lastViewH) so writes never box (GP-1).
  const FXS = new Float64Array([-Infinity, -Infinity, 0, -Infinity, ctx.world.seed, 0, 0, 0, 0, 800]);
  // Flat ring tables (stride 11: x,y,z,r0,r1,life,thick,alpha,jag,fill,start) so copy/writes use TypedArray.set (0 HeapNumbers even in Sparkplug; GP-1).
  const R_STRIDE = 11, MAX_SCHED = 400;
  const RDATA = new Float64Array(MAX_RINGS * R_STRIDE), RCOL = new Array<THREE.Color>(MAX_RINGS).fill(COL.gold);
  const SDATA = new Float64Array(MAX_SCHED * R_STRIDE), SCOL = new Array<THREE.Color>(MAX_SCHED).fill(COL.gold);
  const RING_IO = new Float64Array(R_STRIDE); // x, y, z, r0, r1, life, thick, alpha, jag, fill, start
  function pushRingAt(color: THREE.Color, scheduledRing: boolean) {
    if (scheduledRing) {
      const idx = FXS[6] | 0;
      if (idx === MAX_SCHED) return;
      SDATA.set(RING_IO, idx * R_STRIDE);
      SCOL[idx] = color;
      FXS[6] = idx + 1;
    } else {
      const idx = FXS[5] | 0;
      if (idx === MAX_RINGS) return;
      RDATA.set(RING_IO, idx * R_STRIDE);
      RCOL[idx] = color;
      FXS[5] = idx + 1;
    }
  }
  function ring(x: number, y: number, z: number, r0: number, r1: number, life: number, thick: number, alpha: number,
    color: THREE.Color, jag: number, fill: number, now: number, delay = 0) {
    RING_IO[0] = x; RING_IO[1] = y; RING_IO[2] = z; RING_IO[3] = r0; RING_IO[4] = r1; RING_IO[5] = life;
    RING_IO[6] = thick; RING_IO[7] = alpha; RING_IO[8] = jag; RING_IO[9] = fill; RING_IO[10] = now + delay;
    pushRingAt(color, delay > 0);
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
  const P_STRIDE = 17;
  const PDATA = new Float64Array(MAX_PARTICLES * P_STRIDE);
  function particle(x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number, grow: number,
    r: number, g: number, b: number, a: number, drag = 1, grav = 0, flutter = 0) {
    if (FXS[7] === MAX_PARTICLES) return;
    const o = (FXS[7]++) * P_STRIDE;
    PDATA[o] = x; PDATA[o + 1] = y; PDATA[o + 2] = z; PDATA[o + 3] = vx; PDATA[o + 4] = vy; PDATA[o + 5] = vz;
    PDATA[o + 6] = life; PDATA[o + 7] = 0; PDATA[o + 8] = size; PDATA[o + 9] = grow;
    PDATA[o + 10] = r; PDATA[o + 11] = g; PDATA[o + 12] = b; PDATA[o + 13] = a;
    PDATA[o + 14] = drag; PDATA[o + 15] = grav; PDATA[o + 16] = flutter;
  }
  function rnd() { const s = (Math.imul(FXS[4], 1664525) + 1013904223) >>> 0; FXS[4] = s; return s / 4294967296; }
  const FX_IO = new Float64Array(8);
  function dust(x: number, y: number, z: number, n: number, s: number, strength = 1) {
    FX_IO[0] = x; FX_IO[1] = y; FX_IO[2] = z; FX_IO[3] = s; FX_IO[4] = strength;
    dustAt(n);
  }
  function dustAt(n: number) {
    const x = FX_IO[0], y = FX_IO[1], z = FX_IO[2], s = FX_IO[3], strength = FX_IO[4];
    let sd = FXS[4] >>> 0, pc = FXS[7];
    for (let i = 0; i < n && pc < MAX_PARTICLES; i++) {
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const a = (sd / 4294967296) * Math.PI * 2;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const sp = (0.4 + (sd / 4294967296) * 1.2) * strength;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const shade = 0.55 + (sd / 4294967296) * 0.2;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const vy = 0.15 + (sd / 4294967296) * 0.35;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const life = 0.7 + (sd / 4294967296) * 0.6;
      const sa = Math.sin(a), ca = Math.cos(a), o = (pc++) * P_STRIDE;
      PDATA[o] = x + sa * 0.25 * s; PDATA[o + 1] = y + 0.04; PDATA[o + 2] = z + ca * 0.25 * s;
      PDATA[o + 3] = sa * sp; PDATA[o + 4] = vy; PDATA[o + 5] = ca * sp; PDATA[o + 6] = life; PDATA[o + 7] = 0;
      PDATA[o + 8] = 0.1 * s; PDATA[o + 9] = 0.32 * s;
      PDATA[o + 10] = 0.62 * shade + 0.1; PDATA[o + 11] = 0.52 * shade + 0.08; PDATA[o + 12] = 0.38 * shade; PDATA[o + 13] = 0.26;
      PDATA[o + 14] = 2.6; PDATA[o + 15] = 0.1; PDATA[o + 16] = 0;
    }
    FXS[4] = sd; FXS[7] = pc;
  }
  function leavesAt(n: number) {
    const x = FX_IO[0], y = FX_IO[1], z = FX_IO[2], s = FX_IO[3];
    let sd = FXS[4] >>> 0, pc = FXS[7];
    for (let i = 0; i < n && pc < MAX_PARTICLES; i++) {
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const a = (sd / 4294967296) * Math.PI * 2;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const sp = 0.5 + (sd / 4294967296) * 1.5;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const g = 0.35 + (sd / 4294967296) * 0.25;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const vy = 0.6 + (sd / 4294967296) * 1.4;
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const life = 1.6 + (sd / 4294967296);
      sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const r = 0.18 + (sd / 4294967296) * 0.25;
      const o = (pc++) * P_STRIDE;
      PDATA[o] = x; PDATA[o + 1] = y; PDATA[o + 2] = z; PDATA[o + 3] = Math.sin(a) * sp; PDATA[o + 4] = vy; PDATA[o + 5] = Math.cos(a) * sp;
      PDATA[o + 6] = life; PDATA[o + 7] = 0; PDATA[o + 8] = 0.06 * s; PDATA[o + 9] = 0;
      PDATA[o + 10] = r; PDATA[o + 11] = g; PDATA[o + 12] = 0.1; PDATA[o + 13] = 0.9; PDATA[o + 14] = 1.4; PDATA[o + 15] = 2.2; PDATA[o + 16] = 3;
    }
    FXS[4] = sd; FXS[7] = pc;
  }
  function leaves(x: number, y: number, z: number, n: number, s: number) {
    FX_IO[0] = x; FX_IO[1] = y; FX_IO[2] = z; FX_IO[3] = s;
    leavesAt(n);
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
  function eventSlot(id: number, ids: Float64Array, touched: Float64Array) {
    const now = FXS[0];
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
  function updateBlips(anims: Map<number, Anim>) {
    const now = FXS[0];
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

  const delays0 = [0, 0.45, 0.85, 1.15];
  const delays1 = [0, 0.16, 0.32];
  const delays2 = [0, 0.28];
  const delays3 = [0, 0.22, 0.44];
  const delays4 = [0, 0.55, 1.1, 1.65];
  const delays5 = [0, 0.3, 0.55];
  const delays6 = [0, 0.3];
  const CALL_IO = new Float64Array(7); // x, y, z, radius, s, now, gy
  function callPatternAt(kind: CallKind) {
    const x = CALL_IO[0], y = CALL_IO[1], z = CALL_IO[2], rad = CALL_IO[3], s = CALL_IO[4], now = CALL_IO[5], gy = CALL_IO[6];
    const R = rad < 5 ? 5 : rad > 18 ? 18 : rad;
    RING_IO[0] = x; RING_IO[1] = y; RING_IO[2] = z; RING_IO[3] = 0.25 * s;
    switch (kind) {
      case 'pant-hoot':
        for (let i = 0; i < delays0.length; i++) { const d = delays0[i]; RING_IO[4] = R * (0.22 + i * 0.07); RING_IO[5] = 1.2; RING_IO[6] = 0.05; RING_IO[7] = 0.18 + i * 0.05; RING_IO[8] = 0; RING_IO[9] = 0; RING_IO[10] = now + d; pushRingAt(COL.hoot, d > 0); }
        RING_IO[4] = R * 0.85; RING_IO[5] = 1.8; RING_IO[6] = 0.06; RING_IO[7] = 0.5; RING_IO[8] = 0; RING_IO[9] = 0.08; RING_IO[10] = now + 1.55; pushRingAt(COL.hootPeak, true);
        RING_IO[4] = R * 0.65; RING_IO[5] = 1.5; RING_IO[6] = 0.05; RING_IO[7] = 0.32; RING_IO[8] = 0; RING_IO[9] = 0; RING_IO[10] = now + 1.8; pushRingAt(COL.hoot, true);
        break;
      case 'scream': for (let i = 0; i < delays1.length; i++) { const d = delays1[i]; RING_IO[4] = R * 0.3; RING_IO[5] = 0.75; RING_IO[6] = 0.05; RING_IO[7] = 0.55; RING_IO[8] = 1; RING_IO[9] = 0; RING_IO[10] = now + d; pushRingAt(COL.scream, d > 0); } break;
      case 'pant-grunt': for (let i = 0; i < delays2.length; i++) { const d = delays2[i]; RING_IO[4] = 1.6 * s; RING_IO[5] = 0.9; RING_IO[6] = 0.12; RING_IO[7] = 0.5; RING_IO[8] = 0; RING_IO[9] = 0; RING_IO[10] = now + d; pushRingAt(COL.grunt, d > 0); } break;
      case 'laugh': for (let i = 0; i < delays3.length; i++) { const d = delays3[i]; RING_IO[4] = 1.9 * s; RING_IO[5] = 0.8; RING_IO[6] = 0.1; RING_IO[7] = 0.55; RING_IO[8] = 0.3; RING_IO[9] = 0; RING_IO[10] = now + d; pushRingAt(COL.laugh, d > 0); } break;
      case 'alarm-hoo': for (let i = 0; i < delays4.length; i++) { const d = delays4[i]; RING_IO[4] = R * 0.35; RING_IO[5] = 1.1; RING_IO[6] = 0.07; RING_IO[7] = 0.45; RING_IO[8] = 0; RING_IO[9] = 0.08; RING_IO[10] = now + d; pushRingAt(COL.alarm, d > 0); } break;
      case 'bark': RING_IO[4] = R * 0.3; RING_IO[5] = 0.6; RING_IO[6] = 0.06; RING_IO[7] = 0.85; RING_IO[8] = 0.5; RING_IO[9] = 0; RING_IO[10] = now; pushRingAt(COL.bark, false); break;
      case 'drum': RING_IO[1] = gy + 0.08; for (let i = 0; i < delays5.length; i++) { const d = delays5[i]; RING_IO[4] = R * 0.25; RING_IO[5] = 1.1; RING_IO[6] = 0.16; RING_IO[7] = 0.7; RING_IO[8] = 0; RING_IO[9] = 0.2; RING_IO[10] = now + d; pushRingAt(COL.drum, d > 0); } FX_IO[0] = x; FX_IO[1] = gy; FX_IO[2] = z; FX_IO[3] = s; FX_IO[4] = 0.8; dustAt(10); break;
      case 'whimper': RING_IO[4] = 0.9 * s; RING_IO[5] = 0.9; RING_IO[6] = 0.12; RING_IO[7] = 0.35; RING_IO[8] = 0; RING_IO[9] = 0; RING_IO[10] = now; pushRingAt(COL.whimper, false); break;
      case 'food-grunt': for (let i = 0; i < delays6.length; i++) { const d = delays6[i]; RING_IO[4] = 2.2 * s; RING_IO[5] = 0.9; RING_IO[6] = 0.1; RING_IO[7] = 0.5; RING_IO[8] = 0; RING_IO[9] = 0; RING_IO[10] = now + d; pushRingAt(COL.food, d > 0); } break;
    }
  }
  function callPattern(kind: CallKind, x: number, y: number, z: number, radius: number, s: number, now: number, gy: number) {
    CALL_IO[0] = x; CALL_IO[1] = y; CALL_IO[2] = z; CALL_IO[3] = radius; CALL_IO[4] = s; CALL_IO[5] = now; CALL_IO[6] = gy;
    callPatternAt(kind);
  }

  function linkArcAt(ln: number, color: THREE.Color) {
    const ax = FX_IO[0], ay = FX_IO[1], az = FX_IO[2];
    const dx = FX_IO[3] - ax, dy = FX_IO[4] - ay, dz = FX_IO[5] - az;
    const alpha = FX_IO[6], lift = FX_IO[7], now4 = FXS[0] * 4;
    const cr = color.r, cg = color.g, cb = color.b;
    for (let i = 0; i < LINK_SEG; i++) for (let k = 0; k < 2; k++) {
      const t = (i + k) / LINK_SEG;
      const o = ln * LINK_SEG * 2 + i * 2 + k;
      const s = Math.sin(Math.PI * t);
      lPos[o * 3] = ax + dx * t; lPos[o * 3 + 1] = ay + dy * t + s * lift; lPos[o * 3 + 2] = az + dz * t;
      const w = 0.5 + 0.5 * Math.sin(t * 12 - now4);
      const flow = 0.45 + 0.55 * w * w * w;
      const aa = alpha * flow * Math.sqrt(s > 0 ? s : 0);
      lCol[o * 4] = cr * aa; lCol[o * 4 + 1] = cg * aa; lCol[o * 4 + 2] = cb * aa; lCol[o * 4 + 3] = aa;
    }
  }

  const A = new THREE.Vector3();
  const LINK_COL: Record<string, THREE.Color> = { groom: C('#8ff0d4'), console: C('#ffc0d8'), reconcile: C('#ffd9ec'), share: C('#ffd27a'), beg: C('#ffd27a'), coalition: C('#ffc24a'), consort: C('#ff9fc4'), guard: C('#ff9fc4') };

  const FX_DT = new Float64Array(1);
  function update(frame: CreatureFrame, world: World, anims: Map<number, Anim>, dt: number, list: readonly Anim[]) {
    FX_DT[0] = dt;
    updateAt(frame, world, anims, FX_DT, 0, list);
  }
  function updateAt(frame: CreatureFrame, world: World, anims: Map<number, Anim>, dtArr: Float64Array, dtIdx: number, list: readonly Anim[]) {
    const dt = dtArr[dtIdx];
    const now = frame.elapsed;
    const cut = frame.dt > 0.25 || now < FXS[0] || world.time < FXS[1];
    FXS[1] = world.time; FXS[0] = now;
    if (cut) {
      FXS[5] = FXS[6] = FXS[7] = 0;
      blipStart.fill(-Infinity); vocalId.fill(-1); alphaTroop.fill(-1);
      for (let i = 0; i < trails.length; i++) trails[i].id = -1;
    }
    const vh = frame.viewH || 800;
    if (vh !== FXS[9]) { FXS[9] = vh; pMat.uniforms.uViewH.value = vh; }
    const sb = FXS[2] + dt * 30; FXS[2] = sb < 8 ? sb : 8;
    // Calls → sound rings (once per call record).
    if (dt > 0) for (let entryIndex = 0; entryIndex < world.calls.length; entryIndex++) {
      const call = world.calls[entryIndex];
      const index = eventSlot(call.id, seenCalls, callTime);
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
      CALL_IO[0] = x; CALL_IO[1] = y; CALL_IO[2] = z; CALL_IO[3] = (call.radius ?? 20) * 0.3; CALL_IO[4] = s; CALL_IO[5] = now; CALL_IO[6] = a ? (a.elevated > 0.5 ? a.by : gy) : gy;
      callPatternAt(call.kind);
      if (a) { vocalId[a.slot] = a.id; vocalAt[a.slot] = now; }
    }

    // Vocal fallback for animals vocalizing without a call record (inline hot pant-hoot/laugh ring writes inside TurboFanned updateAt; GP-1).
    for (let index = 0; index < list.length; index++) {
      const a = list[index];
      const c = a.chimp;
      if (!a.visible || !c.vocal || (c.vocalUntil ?? -1) < world.time || FXS[2] < 1) continue;
      const last = vocalId[a.slot] === a.id ? vocalAt[a.slot] : -99;
      const period = c.vocal === 'pant-hoot' ? 4.5 : c.vocal === 'alarm-hoo' ? 2.5 : c.vocal === 'scream' ? 1.2 : 1.8;
      if (now - last < period) continue;
      vocalId[a.slot] = a.id; vocalAt[a.slot] = now;
      FXS[2] -= 1;
      const hx = a.head.x, hy = a.head.y, hz = a.head.z, ms = a.morph.size;
      if (c.vocal === 'pant-hoot') {
        const R0 = 6;
        for (let k = 0; k < 6; k++) {
          const d = k < 4 ? delays0[k] : k === 4 ? 1.55 : 1.8;
          const r1 = k < 4 ? R0 * (0.22 + k * 0.07) : k === 4 ? R0 * 0.85 : R0 * 0.65;
          const lf = k < 4 ? 1.2 : k === 4 ? 1.8 : 1.5;
          const th = k === 4 ? 0.06 : 0.05;
          const al = k < 4 ? 0.18 + k * 0.05 : k === 4 ? 0.5 : 0.32;
          const fl = k === 4 ? 0.08 : 0;
          const col = k === 4 ? COL.hootPeak : COL.hoot;
          if (d > 0) {
            const idx = FXS[6] | 0;
            if (idx < MAX_SCHED) {
              const o = idx * R_STRIDE;
              SDATA[o] = hx; SDATA[o + 1] = hy; SDATA[o + 2] = hz; SDATA[o + 3] = 0.25 * ms; SDATA[o + 4] = r1;
              SDATA[o + 5] = lf; SDATA[o + 6] = th; SDATA[o + 7] = al; SDATA[o + 8] = 0; SDATA[o + 9] = fl; SDATA[o + 10] = now + d;
              SCOL[idx] = col; FXS[6] = idx + 1;
            }
          } else {
            const idx = FXS[5] | 0;
            if (idx < MAX_RINGS) {
              const o = idx * R_STRIDE;
              RDATA[o] = hx; RDATA[o + 1] = hy; RDATA[o + 2] = hz; RDATA[o + 3] = 0.25 * ms; RDATA[o + 4] = r1;
              RDATA[o + 5] = lf; RDATA[o + 6] = th; RDATA[o + 7] = al; RDATA[o + 8] = 0; RDATA[o + 9] = fl; RDATA[o + 10] = now;
              RCOL[idx] = col; FXS[5] = idx + 1;
            }
          }
        }
      } else if (c.vocal === 'laugh') {
        for (let k = 0; k < delays3.length; k++) {
          const d = delays3[k];
          if (d > 0) {
            const idx = FXS[6] | 0;
            if (idx < MAX_SCHED) {
              const o = idx * R_STRIDE;
              SDATA[o] = hx; SDATA[o + 1] = hy; SDATA[o + 2] = hz; SDATA[o + 3] = 0.25 * ms; SDATA[o + 4] = 1.9 * ms;
              SDATA[o + 5] = 0.8; SDATA[o + 6] = 0.1; SDATA[o + 7] = 0.55; SDATA[o + 8] = 0.3; SDATA[o + 9] = 0; SDATA[o + 10] = now + d;
              SCOL[idx] = COL.laugh; FXS[6] = idx + 1;
            }
          } else {
            const idx = FXS[5] | 0;
            if (idx < MAX_RINGS) {
              const o = idx * R_STRIDE;
              RDATA[o] = hx; RDATA[o + 1] = hy; RDATA[o + 2] = hz; RDATA[o + 3] = 0.25 * ms; RDATA[o + 4] = 1.9 * ms;
              RDATA[o + 5] = 0.8; RDATA[o + 6] = 0.1; RDATA[o + 7] = 0.55; RDATA[o + 8] = 0.3; RDATA[o + 9] = 0; RDATA[o + 10] = now;
              RCOL[idx] = COL.laugh; FXS[5] = idx + 1;
            }
          }
        }
      } else {
        const gy = a.elevated > 0.5 ? a.by : (a.cc && a.cc.epoch >= 0 ? a.planeG : ctx.groundHeight(a.bx, a.bz));
        CALL_IO[0] = hx; CALL_IO[1] = hy; CALL_IO[2] = hz; CALL_IO[3] = 6; CALL_IO[4] = ms; CALL_IO[5] = now; CALL_IO[6] = gy;
        callPatternAt(c.vocal);
      }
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
      if (dt > 0 && !cut) {
        if (it.kind === 'display' || it.kind === 'charge') {
          const slot = eventSlot(it.id, interactionId, interactionTime);
          const has = interactionId[slot] === it.id;
          const lastT = has ? burst[slot] : -99;
          if (!has) { interactionId[slot] = it.id; burst[slot] = now; }
          if (!ended && a && a.visible && now - lastT > 0.45) {
            burst[slot] = now;
            let gg = 0;
            if (a.elevated > 0.5) gg = a.by;
            else if (a.cc && a.cc.epoch >= 0) gg = a.planeG;
            else gg = ctx.groundHeight(a.bx, a.bz);
            const ms = a.morph.size, dn = a.speed > 1 ? 5 : 3;
            let sd = FXS[4] >>> 0, pc = FXS[7] | 0;
            for (let pi = 0; pi < dn && pc < MAX_PARTICLES; pi++) {
              sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const ang = (sd / 4294967296) * Math.PI * 2;
              sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const sp = (0.4 + (sd / 4294967296) * 1.2) * 0.9;
              sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const shade = 0.55 + (sd / 4294967296) * 0.2;
              sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const vy = 0.15 + (sd / 4294967296) * 0.35;
              sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const life = 0.7 + (sd / 4294967296) * 0.6;
              const sa = Math.sin(ang), ca = Math.cos(ang), o = (pc++) * P_STRIDE;
              PDATA[o] = a.bx + sa * 0.25 * ms; PDATA[o + 1] = gg + 0.04; PDATA[o + 2] = a.bz + ca * 0.25 * ms;
              PDATA[o + 3] = sa * sp; PDATA[o + 4] = vy; PDATA[o + 5] = ca * sp; PDATA[o + 6] = life; PDATA[o + 7] = 0;
              PDATA[o + 8] = 0.1 * ms; PDATA[o + 9] = 0.32 * ms;
              PDATA[o + 10] = 0.62 * shade + 0.1; PDATA[o + 11] = 0.52 * shade + 0.08; PDATA[o + 12] = 0.38 * shade; PDATA[o + 13] = 0.26;
              PDATA[o + 14] = 2.6; PDATA[o + 15] = 0.1; PDATA[o + 16] = 0;
            }
            if (it.kind !== 'charge') {
              sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0;
              if (sd < 0x80000000) {
                const lx = a.head.x, ly = a.head.y + 0.4 * ms, lz = a.head.z;
                for (let pi = 0; pi < 4 && pc < MAX_PARTICLES; pi++) {
                  sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const ang = (sd / 4294967296) * Math.PI * 2;
                  sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const sp = 0.5 + (sd / 4294967296) * 1.5;
                  sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const g = 0.35 + (sd / 4294967296) * 0.25;
                  sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const vy = 0.6 + (sd / 4294967296) * 1.4;
                  sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const life = 1.6 + (sd / 4294967296);
                  sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; const r = 0.18 + (sd / 4294967296) * 0.25;
                  const o = (pc++) * P_STRIDE;
                  PDATA[o] = lx; PDATA[o + 1] = ly; PDATA[o + 2] = lz; PDATA[o + 3] = Math.sin(ang) * sp; PDATA[o + 4] = vy; PDATA[o + 5] = Math.cos(ang) * sp;
                  PDATA[o + 6] = life; PDATA[o + 7] = 0; PDATA[o + 8] = 0.06 * ms; PDATA[o + 9] = 0;
                  PDATA[o + 10] = r; PDATA[o + 11] = g; PDATA[o + 12] = 0.1; PDATA[o + 13] = 0.9; PDATA[o + 14] = 1.4; PDATA[o + 15] = 2.2; PDATA[o + 16] = 3;
                }
              }
            }
            FXS[4] = sd; FXS[7] = pc;
          }
        } else {
          interactionFX(it, a, b, ended);
        }
      }
      if (it.kind === 'coalition') {
        const ally = a && anims.get(a.cues.coalition.other);
        if (!ended && a && ally && a.cues.coalition.active && a.cues.coalition.episode === it.id && ln < MAX_LINKS) {
          FX_IO[0] = a.head.x; FX_IO[1] = a.head.y; FX_IO[2] = a.head.z;
          FX_IO[3] = ally.head.x; FX_IO[4] = ally.head.y; FX_IO[5] = ally.head.z;
          FX_IO[6] = 0.45; FX_IO[7] = 0.5;
          linkArcAt(ln++, LINK_COL.coalition);
        }
        continue;
      }
      if (!ended && a && b && (a.visible || b.visible) && ln < MAX_LINKS) {
        const col = LINK_COL[it.kind];
        if (col) {
          const ax = a.head.x, ay = a.head.y - 0.12 * a.morph.size, az = a.head.z;
          const bx = b.head.x, by = b.head.y - 0.12 * b.morph.size, bz = b.head.z;
          const dx = bx - ax, dy = by - ay, dz = bz - az, d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < 625) {
            const l0 = 0.25 + Math.sqrt(d2) * 0.15;
            FX_IO[0] = ax; FX_IO[1] = ay; FX_IO[2] = az; FX_IO[3] = bx; FX_IO[4] = by; FX_IO[5] = bz;
            FX_IO[6] = it.kind === 'groom' ? 0.55 : 0.45; FX_IO[7] = l0 < 1.2 ? l0 : 1.2;
            linkArcAt(ln++, col);
          }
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
      FX_IO[0] = a.head.x; FX_IO[1] = a.head.y - 0.12 * a.morph.size; FX_IO[2] = a.head.z;
      FX_IO[3] = b.head.x; FX_IO[4] = b.head.y - 0.12 * b.morph.size; FX_IO[5] = b.head.z;
      FX_IO[6] = 0.5; FX_IO[7] = 0.3;
      linkArcAt(ln++, LINK_COL.groom);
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

    if (now < FXS[3] && !frame.closeView) updateBlips(anims);
    else if (blipMesh.visible) { blipMesh.visible = false; blipGeo.instanceCount = 0; }
    // Scheduled rings (flat SDATA/RDATA).
    let sCount = FXS[6] | 0, rCount = FXS[5] | 0;
    for (let i = sCount - 1; i >= 0; i--) {
      const so = i * R_STRIDE;
      if (SDATA[so + 10] > now) continue;
      if (rCount < MAX_RINGS) {
        const ro = rCount * R_STRIDE;
        for (let j = 0; j < 10; j++) RDATA[ro + j] = SDATA[so + j];
        RDATA[ro + 10] = now;
        RCOL[rCount] = SCOL[i];
        rCount++;
      }
      sCount--;
      if (i !== sCount) {
        const lo = sCount * R_STRIDE;
        for (let j = 0; j < R_STRIDE; j++) SDATA[so + j] = SDATA[lo + j];
        SCOL[i] = SCOL[sCount];
      }
    }
    FXS[6] = sCount;
    let rn = 0;
    const R = aRing.array as Float32Array, S = aStyle.array as Float32Array, Cc = aColor.array as Float32Array;
    for (let i = rCount - 1; i >= 0; i--) {
      const ro = i * R_STRIDE;
      const t = (now - RDATA[ro + 10]) / RDATA[ro + 5];
      if (t >= 1 || t < 0) {
        rCount--;
        if (i !== rCount) {
          const lo = rCount * R_STRIDE;
          for (let j = 0; j < R_STRIDE; j++) RDATA[ro + j] = RDATA[lo + j];
          RCOL[i] = RCOL[rCount];
        }
        continue;
      }
      const e = 1 - Math.pow(1 - t, 2.2);
      const r0 = RDATA[ro + 3], rad = r0 + (RDATA[ro + 4] - r0) * e;
      R[rn * 4] = RDATA[ro]; R[rn * 4 + 1] = RDATA[ro + 1]; R[rn * 4 + 2] = RDATA[ro + 2]; R[rn * 4 + 3] = rad;
      const ft = t * 8 < 1 ? t * 8 : 1;
      S[rn * 4] = RDATA[ro + 6]; S[rn * 4 + 1] = RDATA[ro + 7] * (1 - t) * ft; S[rn * 4 + 2] = RDATA[ro + 8]; S[rn * 4 + 3] = RDATA[ro + 9];
      const col = RCOL[i];
      Cc[rn * 3] = col.r; Cc[rn * 3 + 1] = col.g; Cc[rn * 3 + 2] = col.b;
      rn++;
    }
    FXS[5] = rCount;
    ringGeo.instanceCount = rn;
    aRing.needsUpdate = aStyle.needsUpdate = aColor.needsUpdate = true;
    // Particles (flat Float64Array PDATA, zero object-field boxing).
    let pn = 0, pCount = FXS[7];
    for (let i = pCount - 1; i >= 0; i--) {
      const o = i * P_STRIDE;
      const age = PDATA[o + 7] + dt;
      const life = PDATA[o + 6];
      if (age >= life) {
        pCount--;
        if (i !== pCount) {
          const lo = pCount * P_STRIDE;
          for (let j = 0; j < P_STRIDE; j++) PDATA[o + j] = PDATA[lo + j];
        }
        continue;
      }
      PDATA[o + 7] = age;
      const k = Math.exp(-PDATA[o + 14] * dt);
      let vx = PDATA[o + 3] * k, vz = PDATA[o + 5] * k, vy = PDATA[o + 4] * k - PDATA[o + 15] * dt;
      const fl = PDATA[o + 16];
      if (fl) { vx += Math.sin(age * 7 + PDATA[o]) * fl * dt; vz += Math.cos(age * 6 + PDATA[o + 2]) * fl * dt; }
      PDATA[o + 3] = vx; PDATA[o + 4] = vy; PDATA[o + 5] = vz;
      const px = PDATA[o] + vx * dt, py = PDATA[o + 1] + vy * dt, pz = PDATA[o + 2] + vz * dt;
      PDATA[o] = px; PDATA[o + 1] = py; PDATA[o + 2] = pz;
      const t = age / life;
      const fadeIn = t * 10 + 0.3;
      pPos[pn * 3] = px; pPos[pn * 3 + 1] = py; pPos[pn * 3 + 2] = pz;
      pCol[pn * 4] = PDATA[o + 10]; pCol[pn * 4 + 1] = PDATA[o + 11]; pCol[pn * 4 + 2] = PDATA[o + 12];
      pCol[pn * 4 + 3] = PDATA[o + 13] * (1 - t) * (fadeIn < 1 ? fadeIn : 1);
      pSize[pn] = PDATA[o + 8] + PDATA[o + 9] * t;
      pn++;
    }
    FXS[7] = pCount;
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

  function interactionFX(it: Interaction, a: Anim | undefined, b: Anim | undefined, ended: boolean) {
    const now = FXS[0];
    const slot = eventSlot(it.id, interactionId, interactionTime);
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
          let gg = 0;
          if (a.elevated > 0.5) gg = a.by;
          else if (a.cc && a.cc.epoch >= 0) gg = a.planeG;
          else gg = ctx.groundHeight(a.bx, a.bz);
          FX_IO[0] = a.bx; FX_IO[1] = gg; FX_IO[2] = a.bz; FX_IO[3] = a.morph.size; FX_IO[4] = 0.9;
          dustAt(a.speed > 1 ? 5 : 3);
          if (it.kind !== 'charge') {
            const sd = (Math.imul(FXS[4], 1664525) + 1013904223) >>> 0; FXS[4] = sd;
            if (sd < 0x80000000) {
              FX_IO[0] = a.head.x; FX_IO[1] = a.head.y + 0.4 * a.morph.size; FX_IO[2] = a.head.z; FX_IO[3] = a.morph.size;
              leavesAt(4);
            }
          }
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
    update, updateAt,
    /** Test hook: fire a call pattern at a position. */
    ring, callPattern,
    /** Stage W10: the animals a long call has just reached (creatures/heard.ts), read by the pose code. */
    heard,
    dispose() { parent.remove(group); base.dispose(); disposables.forEach(d => d.dispose()); },
  };
}
