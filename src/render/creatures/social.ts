// Community differentiation and the social layer.
// - Ground disc per animal in its community colour: a filled disc in the RTS view that also shows
//   through the canopy (an x-ray pass biased ~1.2 m toward the camera so it never paints over the
//   animal itself), a faint ring in close view. Model-controlled animals get a gold inner ring that
//   pulses when a model decision lands.
// - Party outlines: a dashed ribbon around each fission-fusion party in its community colour; a patrol that
//   publishes its leg (Party.patrolPhase, members in file order) gets a dashed line along the file instead.
// - Bonds layer: arcs to the few strongest visible partners (kin, allies, bonds), faded by distance.
import * as THREE from 'three';
import type { World } from '../../types';
import type { Anim, CreatureContext, CreatureFrame } from '../creatures';
import { hash01, smoothstep, preToneMapped, vividColor } from './util';
import { hyp2 } from '../fastmath';
import { phaseCode } from './patrol';

const CAP = 160;
const MAX_LINKS = 90;
const SEG = 10;
const MAX_PARTIES = 24;
const PARTY_SEG = 72;

export interface PartyView {
  id: number; troopId: number; kind: string; count: number; x: number; y: number; z: number; r: number; color: string;
  /** Patrols with a published leg: the leg, and the members in file order (the world's array, not a copy). */
  phase?: string; file?: readonly number[];
}

export function createSocial(parent: THREE.Object3D, ctx: CreatureContext) {
  const group = new THREE.Group();
  group.name = 'social';
  parent.add(group);
  const disposables: { dispose(): void }[] = [];
  const own = <T extends { dispose(): void }>(x: T) => { disposables.push(x); return x; };

  // --- Discs.
  const discGeo = own(new THREE.PlaneGeometry(2, 2));
  discGeo.rotateX(-Math.PI / 2);
  const aDisc = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4).setUsage(THREE.DynamicDrawUsage); // alpha, model, pulse, spare
  discGeo.setAttribute('aDisc', aDisc);
  // uGold: the UI accent #e2bf79 for model-controlled animals, pre-compensated for ACES (raw gold reads lime).
  // Dedicated Double-only shape for uMode so float writes never box on shared { value } maps (GP-1).
  const uMode = { _d: 0, value: 1.5 }; uMode.value = 1;
  const discUniforms = { uMode, uGold: { value: preToneMapped('#e2bf79', new THREE.Color()) } };
  const discMat = (xray: boolean) => own(new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, depthFunc: xray ? THREE.GreaterDepth : THREE.LessEqualDepth,
    polygonOffset: !xray, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
    uniforms: { uMode: discUniforms.uMode, uGold: discUniforms.uGold, uXray: { value: xray ? 1 : 0 } },
    vertexShader: `attribute vec4 aDisc; uniform float uXray; varying vec2 vUv; varying vec4 vD; varying vec3 vC;
      void main(){ vUv = uv * 2.0 - 1.0; vD = aDisc;
        #ifdef USE_INSTANCING_COLOR
        vC = instanceColor;
        #else
        vC = vec3(1.0);
        #endif
        vec4 mv = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
        mv.z += uXray * 1.2; // x-ray only for occluders well in front (canopy), not the animal itself
        gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform float uMode; uniform float uXray; uniform vec3 uGold; varying vec2 vUv; varying vec4 vD; varying vec3 vC;
      void main(){ float r = length(vUv); if (r > 1.0) discard;
        vec3 c = vC;
        float edge = smoothstep(0.1, 0.0, abs(r - 0.84));
        float outline = smoothstep(0.035, 0.0, abs(r - 0.96));
        // RTS (uMode 1): filled disc + bright rim + dark outline. Close (uMode 0): thin ring.
        float fillA = mix(0.0, 0.42, uMode) * smoothstep(1.0, 0.75, r);
        float a = max(fillA, edge * mix(0.7, 0.95, uMode));
        vec3 col = mix(c * 0.85, c, edge);
        col = mix(col, vec3(0.02), outline * uMode);
        a = max(a, outline * uMode * 0.8);
        // Model-controlled (GLiNER) animals: gold inner ring, brighter while a decision pulse plays.
        float gold = vD.y * smoothstep(0.06, 0.0, abs(r - 0.62)) * (0.75 + 0.25 * vD.z);
        float pulseRing = vD.z * smoothstep(0.08, 0.0, abs(r - (0.4 + 0.55 * (1.0 - vD.z))));
        col = mix(col, uGold, clamp(gold + pulseRing, 0.0, 1.0));
        a = max(a, gold * 0.95 + pulseRing);
        a *= vD.x * mix(1.0, 0.8, uXray);
        if (a < 0.004) discard; gl_FragColor = vec4(col, a); }`,
  }));
  const discs = new THREE.InstancedMesh(discGeo, discMat(false), CAP);
  const discsX = new THREE.InstancedMesh(discGeo, discMat(true), CAP);
  for (const d of [discs, discsX]) { d.instanceMatrix.setUsage(THREE.DynamicDrawUsage); d.frustumCulled = false; d.count = 0; group.add(d); }
  discs.setColorAt(0, new THREE.Color());
  discsX.instanceColor = discs.instanceColor; discsX.instanceMatrix = discs.instanceMatrix;
  discs.renderOrder = 2; discsX.renderOrder = 3;

  // --- Party outlines: dashed ribbons on the ground.
  const partyGeo = own(new THREE.BufferGeometry());
  const partyPos = new Float32Array(MAX_PARTIES * PARTY_SEG * 6 * 3), partyCol = new Float32Array(MAX_PARTIES * PARTY_SEG * 6 * 4);
  partyGeo.setAttribute('position', new THREE.BufferAttribute(partyPos, 3).setUsage(THREE.DynamicDrawUsage));
  partyGeo.setAttribute('color', new THREE.BufferAttribute(partyCol, 4).setUsage(THREE.DynamicDrawUsage));
  const partyMat = own(new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide, forceSinglePass: true, fog: false }));
  const partyMesh = new THREE.Mesh(partyGeo, partyMat);
  partyMesh.frustumCulled = false; partyMesh.renderOrder = 4;
  group.add(partyMesh);
  const partyPool: PartyView[] = Array.from({ length: MAX_PARTIES }, () => ({ id: 0, troopId: 0, kind: '', count: 0, x: 0, y: 0, z: 0, r: 0, color: '' }));
  const parties = new Array<PartyView>(MAX_PARTIES);

  // --- Bond arcs.
  const linkGeo = own(new THREE.BufferGeometry());
  const linkPos = new Float32Array(MAX_LINKS * SEG * 2 * 3), linkCol = new Float32Array(MAX_LINKS * SEG * 2 * 4);
  linkGeo.setAttribute('position', new THREE.BufferAttribute(linkPos, 3).setUsage(THREE.DynamicDrawUsage));
  linkGeo.setAttribute('color', new THREE.BufferAttribute(linkCol, 4).setUsage(THREE.DynamicDrawUsage));
  const links = new THREE.LineSegments(linkGeo, own(new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, depthTest: false })));
  links.frustumCulled = false; links.renderOrder = 15;
  group.add(links);

  const col = new THREE.Color();
  const KIN = new THREE.Color('#ff7fa6'), ALLY = new THREE.Color('#ffc233'), BOND = new THREE.Color('#3fd6c2');
  // Mutable closure scalars in typed arrays (SN: 0:mode, 1:bondCount, 2:bondAt, 3:partyAt; SI: 0:partyVis, 1:partyVerts) so even Sparkplug fast-paths allocate zero HeapNumbers (GP-1).
  const SN = new Float64Array(4);
  SN[0] = 1; SN[2] = -1; SN[3] = -1;
  const SI = new Int32Array(2);
  SI[0] = 1;
  const pulses = Array.from({ length: CAP }, () => ({ id: -1, version: 0, at: -99 }));
  const seen = new Uint8Array(CAP * CAP);
  const bondCache = Array.from({ length: CAP * 3 + 5 }, () => ({ a: -1, b: -1, w: 0, kind: 0 }));
  // Cached ground query per slot (lastX, lastZ, lastY, nx, ny, nz) for discs without a live supportPlane.
  const discCache = new Float64Array(CAP * 6);
  discCache.fill(NaN);
  function refreshBonds(list: Anim[], selectedId: number | null) {
    seen.fill(0);
    let bc = 0;
    for (let i = 0; i < list.length; i++) {
      const a = list[i], c = a.chimp, selected = c.id === selectedId;
      if (!a.visible || !c.alive) continue;
      for (let k = 0; k < (selected ? 8 : 3); k++) {
        let best = 0, kind = 2, target: Anim | undefined;
        for (let j = 0; j < list.length; j++) {
          const other = list[j];
          if (a === other || !other.visible || seen[a.slot * CAP + other.slot]) continue;
          const kin = other.id === c.motherId && c.age < 12, ally = c.allies?.includes(other.id);
          const weight = kin ? 1.2 : ally ? 1.1 : c.bonds?.[other.id] ?? 0;
          if (weight > (selected ? 0.3 : 0.5) && weight > best) { best = weight; kind = kin ? 0 : ally ? 1 : 2; target = other; }
        }
        if (!target) break;
        seen[a.slot * CAP + target.slot] = seen[target.slot * CAP + a.slot] = 1;
        const b = bondCache[bc++];
        b.a = a.id; b.b = target.id; b.w = best < 1 ? best : 1; b.kind = kind;
      }
    }
    SN[1] = bc;
  }

  function updateParties(world: World, anims: Map<number, Anim>, frame: CreatureFrame) {
    let count = 0;
    for (let entryIndex = 0; entryIndex < world.parties.length; entryIndex++) {
      const p = world.parties[entryIndex];
      if (count >= MAX_PARTIES || !p.members || p.members.length < 2) continue;
      let sx = 0, sz = 0, n = 0, size = 1.4;
      for (let mi = 0; mi < p.members.length; mi++) { const a = anims.get(p.members[mi]); if (!a || !a.chimp.alive) continue; sx += a.bx; sz += a.bz; n++; if (a.morph.size > size) size = a.morph.size; }
      if (n < 2) continue;
      const cx = sx / n, cz = sz / n;
      let r = 0;
      for (let mi = 0; mi < p.members.length; mi++) {
        const a = anims.get(p.members[mi]);
        if (a && a.chimp.alive) { const dx = a.bx - cx, dz = a.bz - cz, d = Math.sqrt(dx * dx + dz * dz); if (d > r) r = d; }
      }
      const row = partyPool[count];
      row.id = p.id; row.troopId = p.troopId; row.kind = p.kind; row.count = n; row.x = cx; row.y = ctx.groundHeight(cx, cz); row.z = cz;
      row.r = r + 1.2 * size + 0.8; row.color = '#cccccc'; row.phase = p.patrolPhase; row.file = phaseCode(p.patrolPhase) ? p.members : undefined;
      for (let j = 0; j < world.troops.length; j++) if (world.troops[j].id === p.troopId) row.color = world.troops[j].color;
      parties[count++] = row;
    }
    parties.length = count;
    void frame;
  }

  /**
   * A patrol's file (stylized strategy-view cue): a dashed ribbon through the members in file order, leader to tail,
   * in the community colour (col), with the same width and alpha as a party outline. At most PARTY_SEG dashes (the
   * party's share of the buffer); dashes lengthen for a long file. Returns the new vertex count.
   */
  function fileLine(file: readonly number[], anims: Map<number, Anim>, v: number, alpha: number, w: number): number {
    let total = 0, px = NaN, pz = NaN;
    for (const id of file) { const a = anims.get(id); if (!a || !a.chimp.alive) continue; if (!Number.isNaN(px)) total += hyp2(a.bx - px, a.bz - pz); px = a.bx; pz = a.bz; }
    if (!(total > 0)) return v;
    const period = Math.max(14 * w, total / (PARTY_SEG - 2)), dash = period * 0.5;
    const end = v + PARTY_SEG * 6;
    let phase = 0;
    px = NaN;
    for (const id of file) {
      const a = anims.get(id);
      if (!a || !a.chimp.alive) continue;
      if (!Number.isNaN(px)) {
        const dx = a.bx - px, dz = a.bz - pz, len = hyp2(dx, dz);
        if (len > 1e-4) {
          const ux = dx / len, uz = dz / len, nx = -uz * w, nz = ux * w;
          // Dashes start every `period` along the whole file, carried across segments.
          for (let t = -phase; t < len && v + 6 <= end; t += period) {
            const t0 = Math.max(0, t), t1 = Math.min(len, t + dash);
            if (t1 <= t0) continue;
            for (let k = 0; k < 6; k++) {
              const along = k === 0 || k === 1 || k === 3 ? t0 : t1, side = k === 0 || k === 3 || k === 5 ? -1 : 1;
              const x = px + ux * along + nx * side, z = pz + uz * along + nz * side, o = (v + k) * 3, q = (v + k) * 4;
              partyPos[o] = x; partyPos[o + 1] = ctx.groundHeight(x, z) + 0.25; partyPos[o + 2] = z;
              partyCol[q] = col.r; partyCol[q + 1] = col.g; partyCol[q + 2] = col.b; partyCol[q + 3] = alpha;
            }
            v += 6;
          }
          phase = (phase + len) % period;
        }
      }
      px = a.bx; pz = a.bz;
    }
    return v;
  }

  const SDT = new Float64Array(1);
  function updateDiscs(frame: CreatureFrame, animList: Anim[], dtArr: Float64Array, dtIdx: number) {
    const dt = dtArr[dtIdx];
    const world = ctx.world;
    const modeTgt = frame.closeView ? 0 : 1;
    const prevMode = SN[0];
    let mode = prevMode;
    if (prevMode !== modeTgt) {
      mode = prevMode + (modeTgt - prevMode) * (1 - Math.exp(-3 * dt));
      if (Math.abs(modeTgt - mode) < 1e-6) mode = modeTgt;
      SN[0] = mode;
      discUniforms.uMode.value = mode;
    }
    SI[0] = mode > 0.05 ? 1 : 0;
    let n = 0;
    const discA = aDisc.array as Float32Array;
    const im = discs.instanceMatrix.array as Float32Array;
    const ic = discs.instanceColor ? discs.instanceColor.array as Float32Array : null;
    const elapsed = frame.elapsed, hl = frame.highlightTroopId, closeView = frame.closeView, modelModeOn = world.modelPolicy.mode !== 'off';
    for (let index = 0; index < animList.length; index++) {
      const a = animList[index];
      const c = a.chimp;
      const pulse = pulses[a.slot];
      const dv = c.decisionVersion ?? 0;
      if (pulse.id !== a.id) { pulse.id = a.id; pulse.version = dv; pulse.at = -99; }
      if (dv !== pulse.version) { pulse.version = dv; if (c.decisionSource === 'decide') pulse.at = elapsed; }
      if (!a.visible || a.carry !== 0 || n >= CAP || !c.alive) continue;
      const s = a.morph.size;
      let y: number, nx: number, ny: number, nz: number;
      if (a.elevated <= 0.5 && a.cc && a.cc.epoch >= 0) {
        y = a.planeG + 0.06;
        // Direct YXZ Euler rotation of (0, 1, 0) without Euler/applyEuler allocation.
        const sp = Math.sin(a.planePitch), cp = Math.cos(a.planePitch);
        const sy = Math.sin(a.heading), cy = Math.cos(a.heading);
        const sr = Math.sin(a.planeRoll), cr = Math.cos(a.planeRoll);
        nx = sy * sp * cr - cy * sr; ny = cp * cr; nz = cy * sp * cr + sy * sr;
      } else {
        const dc = a.slot * 6;
        const elev = a.elevated > 0.5;
        const tol = elev ? 0.12 : 0;
        const dcx = a.bx - discCache[dc], dcz = a.bz - discCache[dc + 1];
        if (dcx > tol || dcx < -tol || dcz > tol || dcz < -tol || discCache[dc] !== discCache[dc]) {
          const e = 0.6;
          discCache[dc] = a.bx; discCache[dc + 1] = a.bz;
          discCache[dc + 2] = ctx.groundHeight(a.bx, a.bz);
          const gx = ctx.groundHeight(a.bx - e, a.bz) - ctx.groundHeight(a.bx + e, a.bz);
          const gy = 2 * e;
          const gz = ctx.groundHeight(a.bx, a.bz - e) - ctx.groundHeight(a.bx, a.bz + e);
          const gl = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1;
          nx = gx / gl; ny = gy / gl; nz = gz / gl;
          discCache[dc + 3] = nx; discCache[dc + 4] = ny; discCache[dc + 5] = nz;
        } else {
          nx = discCache[dc + 3]; ny = discCache[dc + 4]; nz = discCache[dc + 5];
        }
        y = elev ? a.by + 0.02 : discCache[dc + 2] + 0.06;
      }
      // Inline setFromUnitVectors((0,1,0), N) + compose(P, Qh, (r, 1, r)) directly into instanceMatrix (GP-1).
      let qx: number, qy: number, qz: number, qw: number;
      if (ny < -0.999999) { qx = 1; qy = 0; qz = 0; qw = 0; }
      else {
        const w0 = 1 + ny, ql = Math.sqrt(nz * nz + nx * nx + w0 * w0) || 1;
        qx = nz / ql; qy = 0; qz = -nx / ql; qw = w0 / ql;
      }
      const px = a.px > 1 ? a.px : 1, upp = s / px;
      const r0 = closeView ? 0.5 * s : 0.6 * s, r1 = closeView ? 0.5 : 12 * upp;
      const r = r0 > r1 ? r0 : r1;
      const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
      const xx = qx * x2, xy = qx * y2, xz = qx * z2, yy = qy * y2, yz = qy * z2, zz = qz * z2;
      const wx = qw * x2, wy = qw * y2, wz = qw * z2;
      const mo = n * 16;
      im[mo] = (1 - (yy + zz)) * r; im[mo + 1] = (xy + wz) * r; im[mo + 2] = (xz - wy) * r; im[mo + 3] = 0;
      im[mo + 4] = xy - wz; im[mo + 5] = 1 - (xx + zz); im[mo + 6] = yz + wx; im[mo + 7] = 0;
      im[mo + 8] = (xz + wy) * r; im[mo + 9] = (yz - wx) * r; im[mo + 10] = (1 - (xx + yy)) * r; im[mo + 11] = 0;
      im[mo + 12] = a.bx; im[mo + 13] = y; im[mo + 14] = a.bz; im[mo + 15] = 1;
      vividColor(a.troopColor, col);
      if (ic) { ic[n * 3] = col.r; ic[n * 3 + 1] = col.g; ic[n * 3 + 2] = col.b; } else discs.setColorAt(n, col);
      const focus = hl == null ? 1 : c.troopId === hl ? 1.2 : 0.25;
      const model = c.controller === 'model' && modelModeOn ? 1 : 0;
      const pkRaw = 1 - (elapsed - pulse.at) / 1.2;
      const pk = pkRaw < 0 ? 0 : pkRaw > 1 ? 1 : pkRaw;
      discA[n * 4] = (0.2 + 0.8 * mode + (model ? 0.35 : 0) * (1 - mode)) * focus * (1 - a.fade);
      discA[n * 4 + 1] = model; discA[n * 4 + 2] = pk; discA[n * 4 + 3] = 0;
      n++;
    }
    discs.count = discsX.count = n;
    discs.instanceMatrix.needsUpdate = true;
    if (discs.instanceColor) discs.instanceColor.needsUpdate = true;
    aDisc.needsUpdate = true;
    discsX.visible = SI[0] !== 0;
  }
  function updatePartyMesh(frame: CreatureFrame, animList: Anim[], anims: Map<number, Anim>) {
    const world = ctx.world, vis = SI[0] !== 0;
    partyMesh.visible = vis;
    if (!vis && world.parties.length === 0 && SI[1] === 0) return;
    const mode = SN[0];
    const elapsed = frame.elapsed, hl = frame.highlightTroopId;
    const rebuild = elapsed - SN[3] > 0.2 || SN[3] < 0;
    if (!rebuild) return;
    updateParties(world, anims, frame); SN[3] = elapsed;
    let upp = 0.1;
    for (let i = 0; i < animList.length; i++) {
      const a = animList[i];
      if (a.visible && a.px > 0) { upp = a.morph.size / a.px; break; }
    }
    let v = 0;
    if (partyMesh.visible) for (let entryIndex = 0; entryIndex < parties.length; entryIndex++) {
      const p = parties[entryIndex];
      if (p.file) { vividColor(p.color, col); v = fileLine(p.file, anims, v, 0.6 * mode * (hl == null || hl === p.troopId ? 1 : 0.3), 1.1 * upp); continue; }
      if (p.r > 30) continue;
      vividColor(p.color, col);
      const alpha = 0.6 * mode * (hl == null || hl === p.troopId ? 1 : 0.3);
      const w = 1.1 * upp;
      for (let i = 0; i < PARTY_SEG; i++) {
        if (i % 2 === 1) continue;
        const a0 = i / PARTY_SEG * Math.PI * 2, a1 = (i + 1) / PARTY_SEG * Math.PI * 2;
        for (let k = 0; k < 6; k++) {
          const ang = k === 0 || k === 1 || k === 3 ? a0 : a1;
          const rr = k === 0 || k === 3 || k === 5 ? p.r - w : p.r + w;
          const x = p.x + Math.sin(ang) * rr, z = p.z + Math.cos(ang) * rr, o = (v + k) * 3, q = (v + k) * 4;
          partyPos[o] = x; partyPos[o + 1] = ctx.groundHeight(x, z) + 0.25; partyPos[o + 2] = z;
          partyCol[q] = col.r; partyCol[q + 1] = col.g; partyCol[q + 2] = col.b; partyCol[q + 3] = alpha;
        }
        v += 6;
      }
    }
    SI[1] = v;
    partyGeo.setDrawRange(0, v);
    partyGeo.attributes.position.needsUpdate = true; partyGeo.attributes.color.needsUpdate = true;
  }
  function updateBonds(frame: CreatureFrame, animList: Anim[], anims: Map<number, Anim>) {
    links.visible = frame.layers.social;
    if (!frame.layers.social) return;
    const elapsed = frame.elapsed;
    if (elapsed - SN[2] > 0.4 || SN[2] < 0) { refreshBonds(animList, frame.selectedId); SN[2] = elapsed; }
    let ln = 0;
    const bc = SN[1];
    for (let idx = 0; idx < bc; idx++) {
      const b = bondCache[idx];
      if (ln >= MAX_LINKS) break;
      const A = anims.get(b.a), Bn = anims.get(b.b);
      if (!A || !Bn || !A.visible || !Bn.visible) continue;
      const selected = frame.selectedId === b.a || frame.selectedId === b.b;
      const base = b.kind === 0 ? KIN : b.kind === 1 ? ALLY : BOND;
      const dx = A.bx - Bn.bx, dz = A.bz - Bn.bz, d = Math.sqrt(dx * dx + dz * dz);
      const maxD = selected ? 60 : 28;
      if (d > maxD) continue;
      const l0 = 0.6 + d * 0.12, lift = l0 < 4 ? l0 : 4;
      const alpha = (selected ? 0.95 : 0.5) * (0.45 + 0.55 * b.w) * (frame.selectedId != null && !selected ? 0.3 : 1) * (1 - d / maxD) ** 0.7;
      for (let i = 0; i < SEG; i++) {
        for (let k = 0; k < 2; k++) {
          const t = (i + k) / SEG;
          const x = A.head.x + (Bn.head.x - A.head.x) * t, z = A.head.z + (Bn.head.z - A.head.z) * t;
          const y = A.head.y + (Bn.head.y - A.head.y) * t + Math.sin(Math.PI * t) * lift;
          const o = ln * SEG * 2 + i * 2 + k;
          linkPos[o * 3] = x; linkPos[o * 3 + 1] = y; linkPos[o * 3 + 2] = z;
          const fadeEnds = 0.5 + 0.5 * Math.sin(Math.PI * t);
          linkCol[o * 4] = base.r; linkCol[o * 4 + 1] = base.g; linkCol[o * 4 + 2] = base.b; linkCol[o * 4 + 3] = alpha * fadeEnds;
        }
      }
      ln++;
    }
    linkGeo.setDrawRange(0, ln * SEG * 2);
    linkGeo.attributes.position.needsUpdate = true; linkGeo.attributes.color.needsUpdate = true;
  }
  function update(frame: CreatureFrame, animList: Anim[], anims: Map<number, Anim>, dt: number) {
    SDT[0] = dt;
    updateDiscs(frame, animList, SDT, 0); updatePartyMesh(frame, animList, anims); updateBonds(frame, animList, anims);
  }
  function updateAt(frame: CreatureFrame, animList: Anim[], anims: Map<number, Anim>, dtArr: Float64Array, dtIdx: number) {
    updateDiscs(frame, animList, dtArr, dtIdx); updatePartyMesh(frame, animList, anims); updateBonds(frame, animList, anims);
  }
  return {
    update, updateAt, parties,
    /** 0..1 decision pulse for an animal (label accent). */
    pulse(id: number, elapsed: number) { for (let i = 0; i < CAP; i++) if (pulses[i].id === id) { const r = 1 - (elapsed - pulses[i].at) / 1.2; return r < 0 ? 0 : r > 1 ? 1 : r; } return 0; },
    dispose() { parent.remove(group); discs.dispose(); disposables.forEach(d => d.dispose()); },
  };
}



type Episode = Readonly<World['interactions'][number]>;
type RainPhase = 'off' | 'drag' | 'release' | 'slap' | 'recover' | 'done';
function channel() {
  return { episode: -1, next: -1, start: -Infinity, other: -1, target: -1, time: 0, weight: 0, active: false };
}
type Channel = ReturnType<typeof channel>;
function offer(c: Channel, it: Episode, other: number, target: number) {
  if (it.start < c.start || it.start === c.start && c.next >= 0 && it.id >= c.next) return;
  c.start = it.start; c.next = it.id; c.other = other; c.target = target;
}
export function createCues() {
  const coalition = channel(), chase = channel(), rain = channel(), takeover = channel(), greeting = channel(), play = channel();
  return { coalition, chase, rain, takeover, greeting, play, channels: [coalition, chase, rain, takeover, greeting, play],
    previous: -Infinity, snake: -1, point: new Float64Array(3), alarmT: 0, caller: false, pointing: 0,
    fleeing: false, glance: 0, glanceTurn: -1, sign: 1, ally: false, gaze: -1, winner: -1, witness: 0, directed: false,
    phase: 'off' as RainPhase, released: false, spent: false, release: false, lastGap: Infinity, drop: new Float64Array(7),
    impact: { pending: false, id: -1, actor: -1, x: 0, y: 0, z: 0, wet: false }, roll: createRoll() };
}
export type Cues = ReturnType<typeof createCues>;
export function createRoll() {
  return { partner: -1, episode: -1, stamp: -1, time: 0, top: -1, r: 0, arc: 0, brace: 0, grip: 0, side: 1 };
}
const ROLL_DT = new Float64Array(1);
export function stepRoll(r: ReturnType<typeof createRoll>, lo: number, hi: number, episode: number, frame: number, dt: number, cut: boolean) {
  ROLL_DT[0] = dt;
  stepRollAt(r, lo, hi, episode, frame, ROLL_DT, 0, cut);
}
export function stepRollAt(r: ReturnType<typeof createRoll>, lo: number, hi: number, episode: number, frame: number, dtArr: Float64Array, dtIdx: number, cut: boolean) {
  const seed = lo * 7 + hi;
  if (cut || r.stamp !== frame - 1 || r.partner !== hi || r.episode !== episode) r.time = 0;
  else r.time += dtArr[dtIdx];
  r.stamp = frame; r.partner = hi; r.episode = episode;
  let h3 = Math.imul((seed | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(3 + 0x632be5ab, 0xc2b2ae35);
  h3 ^= h3 >>> 15; h3 = Math.imul(h3, 0x2c1b3c6d); h3 ^= h3 >>> 12; h3 = Math.imul(h3, 0x297a2d39); h3 ^= h3 >>> 15;
  let h1 = Math.imul((seed | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(1 + 0x632be5ab, 0xc2b2ae35);
  h1 ^= h1 >>> 15; h1 = Math.imul(h1, 0x2c1b3c6d); h1 ^= h1 >>> 12; h1 = Math.imul(h1, 0x297a2d39); h1 ^= h1 >>> 15;
  const cycle = r.time / (2.4 + 1.8 * ((h3 >>> 0) / 4294967296)), turn = Math.floor(cycle), u = cycle - turn;
  let t0 = (u - 0.18) / 0.40; t0 = t0 < 0 ? 0 : t0 > 1 ? 1 : t0;
  const rr = t0 * t0 * (3 - 2 * t0);
  r.r = rr;
  r.arc = Math.sin(Math.PI * rr);
  let tb0 = u / 0.18; tb0 = tb0 < 0 ? 0 : tb0 > 1 ? 1 : tb0;
  let tb1 = (u - 0.58) / 0.20; tb1 = tb1 < 0 ? 0 : tb1 > 1 ? 1 : tb1;
  r.brace = (tb0 * tb0 * (3 - 2 * tb0)) * (1 - tb1 * tb1 * (3 - 2 * tb1));
  let tg0 = (rr - 0.30) / 0.15; tg0 = tg0 < 0 ? 0 : tg0 > 1 ? 1 : tg0;
  let tg1 = (rr - 0.55) / 0.20; tg1 = tg1 < 0 ? 0 : tg1 > 1 ? 1 : tg1;
  r.grip = 1 - tg0 * tg0 * (3 - 2 * tg0) + tg1 * tg1 * (3 - 2 * tg1);
  r.side = (turn + ((h1 >>> 0) > 0x80000000 ? 1 : 0)) % 2 ? 1 : -1;
  r.top = (r.side > 0) === (rr < 0.5) ? lo : hi;
}

export function resolveSnake(a: Anim, world: World, drawn: number, range: number, ground: CreatureContext['groundHeight']) {
  const cue = a.cues;
  cue.snake = -1;
  let best = Infinity, next = Infinity, chosen: World['stimuli'][number] | undefined;
  for (let i = 0; i < world.stimuli.length; i++) {
    const s = world.stimuli[i];
    if (s.kind !== 'snake-model' || s.start > drawn || world.time < s.start || world.time >= s.end) continue;
    const dx = s.position[0] - a.track.x, dz = s.position[2] - a.track.z;
    if (dx * dx + dz * dz > range * range) continue;
    const angle = Math.atan2(dx, dz) - a.chimp.heading;
    const error = Math.abs(Math.atan2(Math.sin(angle), Math.cos(angle)));
    if (error < best) { next = best; best = error; chosen = s; } else next = Math.min(next, error);
  }
  if (!chosen || best > 0.6 || next - best < 0.15) return;
  cue.snake = chosen.id;
  cue.point[0] = chosen.position[0]; cue.point[2] = chosen.position[2];
  cue.point[1] = ground(cue.point[0], cue.point[2]) + 0.2;
}

function allowed(a: Anim) {
  return a.chimp.alive && !a.carry && !a.holds && !a.onTrunk && a.track.y < 0.3 &&
    (a.act === 'rest' || a.act === 'travel' || a.act === 'follow');
}
function near(a: Anim, b: Anim) {
  return a.chimp.troopId === b.chimp.troopId && (a.track.x - b.track.x) ** 2 + (a.track.z - b.track.z) ** 2 <= 64;
}
function alpha(world: World, a: Anim) {
  for (let i = 0; i < world.troops.length; i++) if (world.troops[i].id === a.chimp.troopId) return world.troops[i].alphaId;
  return -1;
}

const CUE_ARGS = new Float64Array(3);
export function collectCues(world: World, list: readonly Anim[], anims: ReadonlyMap<number, Anim>, drawn: number, dt: number,
  range: number, ground: CreatureContext['groundHeight'], cut: boolean, locks: boolean) {
  CUE_ARGS[0] = drawn; CUE_ARGS[1] = dt; CUE_ARGS[2] = range;
  collectCuesAt(world, list, anims, CUE_ARGS, ground, cut, locks);
}
export function collectCuesAt(world: World, list: readonly Anim[], anims: ReadonlyMap<number, Anim>, args: Float64Array,
  ground: CreatureContext['groundHeight'], cut: boolean, locks: boolean) {
  const drawn = args[0], dt = args[1], range = args[2];
  for (let i = 0; i < list.length; i++) {
    const a = list[i], c = a.cues;
    c.gaze = c.winner = -1; c.witness = c.glance = 0; c.directed = c.ally = c.fleeing = c.release = false;
    for (let j = 0; j < c.channels.length; j++) {
      const ch = c.channels[j];
      ch.next = -1; ch.start = -Infinity; ch.weight = 0;
      if (cut || a.track.jumped) { ch.active = false; ch.time = 0; }
    }
    if (cut || a.track.jumped) { c.previous = drawn - a.late; c.impact.pending = false; c.caller = false; c.roll.stamp = -1; }
    const old = c.snake;
    if (world.stimuli.length > 0) resolveSnake(a, world, drawn - a.late, a.act === 'alarm' ? range : 15, ground);
    else c.snake = -1;
    const call = a.chimp.alive && a.act === 'alarm' && c.snake >= 0;
    c.alarmT = call && c.caller && old === c.snake ? c.alarmT + dt : 0;
    c.caller = call;
    c.pointing = call && locks && !a.carry && !a.holds ? smoothstep(0, 0.18, c.alarmT) * (1 - smoothstep(0.54, 0.74, c.alarmT)) : 0;
  }
  for (let i = 0; i < world.interactions.length; i++) {
    const it = world.interactions[i], a = anims.get(it.actorId), b = anims.get(it.targetId);
    if (!a?.chimp.alive || a.carry) continue;
    const c = a.cues, t = drawn - a.late;
    if (it.start > t) continue;
    if (it.kind === 'takeover') {
      if (alpha(world, a) === a.id && !cut && !a.track.jumped && c.previous < it.start &&
          (Number.isFinite(c.previous) || t - it.start <= 1 / 240 && (it.end == null || t < it.end))) offer(c.takeover, it, a.id, it.targetId);
      continue;
    }
    if (it.kind === 'rain-display') {
      if (a.act === 'display' && (it.end == null || t < it.end) && !a.holds && !a.onTrunk && a.track.y < 0.3 && a.drumTree < 0) offer(c.rain, it, -1, -1);
      continue;
    }
    if (!b?.chimp.alive || b.carry) continue;
    const shared = drawn - Math.max(a.late, b.late);
    if (it.start > shared || it.end != null && shared >= it.end) continue;
    if (it.kind === 'play' && a.act === 'play' && b.act === 'play' && a.actTarget === b.id && b.actTarget === a.id) {
      offer(c.play, it, b.id, b.id); offer(b.cues.play, it, a.id, a.id);
    }
    if (it.kind === 'pant-grunt') offer(c.greeting, it, b.id, b.id);
    if (it.kind === 'chase' && a.act === 'charge' && a.actTarget === b.id && b.act === 'flee' && b.actTarget === a.id) {
      offer(c.chase, it, b.id, b.id); offer(b.cues.chase, it, a.id, b.id);
    }
    if (it.kind === 'coalition' && (a.act === 'charge' || a.act === 'attack') && a.actTarget === b.id && !a.onTrunk && a.track.y < 0.3) {
      for (let j = 0; j < it.participants.length; j++) {
        const ally = anims.get(it.participants[j]);
        if (!ally || ally === a || ally === b || !allowed(ally) || !near(a, ally) || drawn - ally.late < it.start) continue;
        offer(c.coalition, it, ally.id, b.id); offer(ally.cues.coalition, it, a.id, b.id);
        break;
      }
    }
  }
  for (let i = 0; i < list.length; i++) {
    const a = list[i], c = a.cues;
    if (dt > 0) c.previous = drawn - a.late;
    for (let j = 0; j < c.channels.length; j++) {
      const ch = c.channels[j];
      if (ch === c.takeover && ch.active && ch.next < 0 && ch.time < 1.8 && allowed(a) && alpha(world, a) === a.id) ch.next = ch.episode;
      if (ch.next < 0 || !a.chimp.alive) { ch.active = false; continue; }
      if (ch.episode !== ch.next) {
        if (dt <= 0) continue;
        ch.time = 0; ch.episode = ch.next;
        if (ch === c.rain) { c.drop.fill(0); c.released = c.spent = cut || a.track.jumped; c.lastGap = Infinity; }
        if (ch === c.chase) c.glanceTurn = -1;
      } else if (!ch.active && (ch === c.rain || ch === c.takeover)) continue;
      else ch.time += dt;
      ch.active = true;
    }
    const ch = c.chase;
    if (ch.active && ch.target === a.id) {
      c.fleeing = true;
      const p = anims.get(ch.other), t = ch.time - 0.15 - 0.20 * hash01(a.id, ch.episode);
      const period = 1.4 + 0.6 * hash01(ch.episode, a.id);
      if (t >= 0 && p) {
        const turn = Math.floor(t / period), u = t - turn * period;
        if (turn !== c.glanceTurn) {
          const side = (p.track.x - a.track.x) * Math.cos(a.heading) - (p.track.z - a.track.z) * Math.sin(a.heading);
          c.sign = Math.abs(side) < 1e-4 ? (p.id < a.id ? -1 : 1) : Math.sign(side);
          c.glanceTurn = turn;
        }
        c.glance = smoothstep(0, 0.06, u) * (1 - smoothstep(0.34, 0.54, u));
        ch.weight = smoothstep(0.06, 0.20, u) * (1 - smoothstep(0.34, 0.54, u));
      }
    }
    const co = c.coalition;
    if (co.active) {
      const other = anims.get(co.other), opponent = anims.get(co.target);
      if (other && opponent && other.cues.coalition.next === co.episode) {
        const u = co.time % 1.2;
        co.weight = smoothstep(0, 0.16, u) * (1 - smoothstep(0.28, 0.52, u));
        c.ally = a.act !== 'charge' && a.act !== 'attack'; c.gaze = opponent.id;
        if (c.ally && locks) {
          const dx = opponent.track.x - other.track.x, dz = opponent.track.z - other.track.z, d = hyp2(dx, dz);
          const sign = (a.track.x - other.track.x) * dz - (a.track.z - other.track.z) * dx < 0 ? -1 : 1;
          if (d > 0.01) {
            const x = other.track.x + sign * dz / d - a.track.x, z = other.track.z - sign * dx / d - a.track.z;
            const k = Math.min(1, 0.18 * a.morph.size / Math.max(0.001, hyp2(x, z))) * smoothstep(0, 0.16, co.time) * (1 - smoothstep(0.25, 0.4, co.time));
            if ((opponent.track.x - a.track.x) * dx + (opponent.track.z - a.track.z) * dz > k * (x * dx + z * dz)) { a.tx += x * k; a.tz += z * k; }
          }
        }
      } else co.active = false;
    }
    const rain = c.rain, t = rain.time;
    c.phase = !rain.active ? 'off' : !locks || t >= 1.20 ? 'done' : t < 0.55 ? 'drag' : t < 0.67 ? 'release' : t < 0.85 ? 'slap' : 'recover';
    if (locks && rain.active && dt > 0 && !c.released && t >= 0.67) { c.release = true; c.released = true; }
    if (!locks) c.spent = c.released = true;
    const win = c.takeover;
    if (win.active) {
      if (!allowed(a) || alpha(world, a) !== a.id || win.time >= 1.8) win.active = false;
      else win.weight = smoothstep(0, 0.25, win.time) * (1 - smoothstep(1.45, 1.8, win.time));
    }
  }
  for (let i = 0; i < list.length; i++) {
    const a = list[i], c = a.cues, id = alpha(world, a), winner = anims.get(id);
    if (!winner || a === winner || !winner.cues.takeover.active || !near(a, winner) || c.coalition.active) continue;
    c.directed = (a.act === 'pant-grunt' && a.actTarget === id) || c.greeting.active && c.greeting.other === id;
    const t = winner.cues.takeover.time - 0.30 * hash01(a.id, id);
    if (c.directed || allowed(a) && t >= 0 && t < 0.5) {
      c.gaze = c.winner = id; c.witness = c.directed ? 1 : 0.45;
    }
  }
}
