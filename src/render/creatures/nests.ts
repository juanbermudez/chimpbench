// Night nests: woven bowls of bent branches and leaves in tree crowns. Nests
// persist after use and slowly brown and sag (real nests stay visible for
// weeks to months), so old sleeping sites remain readable in the forest.
import * as THREE from 'three';
import type { Vec3 } from 'math';
import type { World } from '../../types';
import type { CreatureContext, CreatureFrame } from '../creatures';
import { clamp, hash01, smoothstep } from './util';
import { hyp2 } from '../fastmath';

const MAX_NESTS = 240;
const NEST_LIFE_HOURS = 24 * 45; // fades over ~45 ecological days

/** grow: how far the nest has been built while its builder was drawn at it, 0..1 (stage W9); absent for a nest first
 * seen finished, which is drawn finished (stage W12: it used to grow in over six simulated minutes from a quarter of
 * its size, so every sleeper of a new world lay in a quarter of a nest; the simulation lists a nest only once it is
 * built, src/sim/execution.ts). */
interface Nest { key: string; treeId: number; x: number; y: number; z: number; built: number; lastUsed: number; seed: number; grow?: number; /** Its place as build() was given it, in half metres. */ kx?: number; kz?: number;
  /** Stage W11: the simulated place it was listed with and the id its place was drawn from (spotFor's `key`), so that
   * its drawn place can be found again (place(), below). */
  pos: Vec3; by: number; }
/** Scale of a nest that has just been begun: a few bent branches (a share of the finished nest; stylization). */
const NEST_BEGUN = 0.3;

function nestGeometry(): THREE.BufferGeometry {
  // Radial and circumferential twigs forming a shallow bowl, plus leaf clumps on the rim.
  const pos: number[] = [], nor: number[] = [], col: number[] = [];
  const twig = new THREE.Color('#6b5334'), twigDark = new THREE.Color('#4c3a24'), leaf = new THREE.Color('#4f7a31'), leafDark = new THREE.Color('#3a5f27');
  const push = (g: THREE.BufferGeometry, m: THREE.Matrix4, c: THREE.Color) => {
    const gg = g.index ? g.toNonIndexed() : g.clone(); gg.applyMatrix4(m); gg.computeVertexNormals();
    const p = gg.getAttribute('position'), n = gg.getAttribute('normal');
    for (let i = 0; i < p.count; i++) { pos.push(p.getX(i), p.getY(i), p.getZ(i)); nor.push(n.getX(i), n.getY(i), n.getZ(i)); col.push(c.r, c.g, c.b); }
    gg.dispose();
  };
  // A bent twig: a tapering five-sided tube along a curve, shaded round.
  const SIDES = 5, SPANS = 3;
  const at = new THREE.Vector3(), along = new THREE.Vector3(), side = new THREE.Vector3(), over = new THREE.Vector3();
  const bend = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, thick: number, thin: number, color: THREE.Color) => {
    const tube: number[][] = [];
    for (let i = 0; i <= SPANS; i++) {
      const t = i / SPANS, u = 1 - t, r = thick + (thin - thick) * t;
      at.set(0, 0, 0).addScaledVector(a, u * u).addScaledVector(b, 2 * u * t).addScaledVector(c, t * t);
      along.set(0, 0, 0).addScaledVector(a, -u).addScaledVector(b, u - t).addScaledVector(c, t).normalize();
      side.crossVectors(along, up).normalize(); over.crossVectors(side, along);
      for (let j = 0; j < SIDES; j++) {
        const w = j / SIDES * Math.PI * 2, x = Math.cos(w), y = Math.sin(w);
        const nx = side.x * x + over.x * y, ny = side.y * x + over.y * y, nz = side.z * x + over.z * y;
        tube.push([at.x + nx * r, at.y + ny * r, at.z + nz * r, nx, ny, nz, 0.78 + 0.34 * ((i * 7 + j * 3) % 5) / 4]);
      }
    }
    const corner = (k: number) => { const v = tube[k]; pos.push(v[0], v[1], v[2]); nor.push(v[3], v[4], v[5]); col.push(color.r * v[6], color.g * v[6], color.b * v[6]); };
    for (let i = 0; i < SPANS; i++) for (let j = 0; j < SIDES; j++) {
      const k = i * SIDES + j, l = i * SIDES + (j + 1) % SIDES;
      corner(k); corner(l); corner(k + SIDES); corner(k + SIDES); corner(l); corner(l + SIDES);
    }
  };
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
  const from = new THREE.Vector3(), mid = new THREE.Vector3(), to = new THREE.Vector3();
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  // Circumferential weave: rings of short bent twigs at increasing radius and height, each over one and under the next.
  for (let ringI = 0; ringI < 4; ringI++) {
    const r = 0.18 + ringI * 0.16, y = 0.02 + ringI * ringI * 0.035;
    const n = 7 + ringI * 3;
    for (let i = 0; i < n; i++) {
      const a0 = (i + rnd() * 0.4) / n * Math.PI * 2, wide = Math.PI * 2 / n * (1.5 + rnd() * 0.7), a1 = a0 + wide, am = a0 + wide / 2;
      const r0 = r * (0.94 + rnd() * 0.12), r1 = r * (0.94 + rnd() * 0.16), rm = r * (1.02 + wide * wide * 0.13);
      from.set(Math.sin(a0) * r0, y + (rnd() - 0.5) * 0.05, Math.cos(a0) * r0);
      to.set(Math.sin(a1) * r1, y + (rnd() - 0.4) * 0.09, Math.cos(a1) * r1);
      mid.set(Math.sin(am) * rm, y + (i % 2 ? 0.035 : -0.02), Math.cos(am) * rm);
      bend(from, mid, to, 0.007 + rnd() * 0.007, 0.004, rnd() > 0.5 ? twig : twigDark);
    }
  }
  // Radial branches from the centre, bent outward and up (the "bent-over" structure).
  for (let i = 0; i < 12; i++) {
    const a = i / 12 * Math.PI * 2 + rnd() * 0.3, turn = a + (rnd() - 0.5) * 0.7, reach = 0.72 + rnd() * 0.22;
    from.set(Math.sin(a) * 0.05, -0.05, Math.cos(a) * 0.05);
    mid.set(Math.sin(a) * 0.5, -0.02, Math.cos(a) * 0.5);
    to.set(Math.sin(turn) * reach, 0.22 + rnd() * 0.16, Math.cos(turn) * reach);
    bend(from, mid, to, 0.013 + rnd() * 0.006, 0.006, twigDark);
  }
  // Leaf clumps on the rim and lining. They come last, so a renderer with real foliage can leave them out.
  const leafStart = pos.length / 3;
  const clump = new THREE.IcosahedronGeometry(0.13, 0);
  for (let i = 0; i < 16; i++) {
    const a = i / 16 * Math.PI * 2 + rnd() * 0.3, r = 0.55 + rnd() * 0.2;
    p.set(Math.sin(a) * r, 0.2 + rnd() * 0.08, Math.cos(a) * r);
    q.setFromEuler(new THREE.Euler(rnd() * 3, rnd() * 3, rnd() * 3)); s.set(1.2, 0.6, 1);
    m.compose(p, q, s);
    push(clump, m, rnd() > 0.5 ? leaf : leafDark);
  }
  for (let i = 0; i < 5; i++) {
    p.set((rnd() - 0.5) * 0.4, 0.06, (rnd() - 0.5) * 0.4);
    q.identity(); s.set(1.6, 0.35, 1.6);
    m.compose(p, q, s);
    push(clump, m, leafDark);
  }
  clump.dispose();
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.userData.leafStart = leafStart;
  return g;
}

export function createNests(parent: THREE.Object3D, ctx: CreatureContext) {
  const geo = nestGeometry();
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 });
  mat.defines = { MGOGO_CREATURE: '' };
  const mesh = new THREE.InstancedMesh(geo, mat, MAX_NESTS);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.setColorAt(0, new THREE.Color());
  mesh.castShadow = true; mesh.receiveShadow = true; mesh.frustumCulled = false; mesh.count = 0;
  mesh.name = 'nests';
  parent.add(mesh);
  const nests = new Map<string, Nest>();
  // Stage W9: nests being built, by their builder's id (a number key: nothing is allocated per frame to find one).
  const building = new Map<number, Nest>();
  const keyOf = (treeId: number, pos: Vec3) => `${treeId}:${Math.round(pos[0] * 2)}:${Math.round(pos[2] * 2)}:${Math.round(pos[1])}`;
  const anchor = new THREE.Vector3();
  const M = new THREE.Matrix4(), P = new THREE.Vector3(), Q = new THREE.Quaternion(), S = new THREE.Vector3(), E = new THREE.Euler();
  const fresh = new THREE.Color('#ffffff'), old = new THREE.Color('#9a7f63'), tint = new THREE.Color();
  let rebuildAt = -Infinity, sinceRebuild = 0;

  /** Rendered nest location for a sim nest (crown of its tree, offset toward the nest's side). */
  function spotFor(treeId: number, pos: Vec3, key: number, out: THREE.Vector3): boolean {
    const world = ctx.world;
    const tree = ctx.trees ? ctx.trees.byId(treeId) : world.trees.find(t => t.id === treeId);
    if (!tree) { out.set(pos[0], ctx.groundHeight(pos[0], pos[2]) + Math.max(0, pos[1]), pos[2]); return true; }
    const g = ctx.groundHeight(tree.position[0], tree.position[2]);
    let dx = pos[0] - tree.position[0], dz = pos[2] - tree.position[2];
    let d = hyp2(dx, dz);
    if (d < 0.1) { const a = hash01(key, 77) * Math.PI * 2; dx = Math.sin(a); dz = Math.cos(a); d = 1; }
    const trunk = 0.28 + (tree.height ?? 20) * 0.017;
    const r = clamp(d, trunk + 0.9, trunk + 2.6);
    let y = pos[1] > 1 ? g + pos[1] : g + (tree.height ?? 20) * 0.65;
    if (ctx.treeAnchor(tree.id, anchor)) {
      y = pos[1] > 1 ? Math.min(y, anchor.y) : anchor.y - 0.8;
      // Field profile (C5b): no lower than just under the nest lobe. The simulation's nest height (0.6–0.8 of the
      // tree) can fall below a shallow crown's base, which left a few nests hanging under their crowns (render-only).
      if (world.size > 1000) y = Math.max(y, anchor.y - 1.2);
    }
    out.set(tree.position[0] + dx / d * r, y, tree.position[2] + dz / d * r);
    return true;
  }

  /**
   * Stage W11: finds a listed nest's drawn place again. The place depends on what the environment draws: the field
   * map's forest is a window round the camera, and a tree outside it has no crown to put the nest in (spotFor then
   * uses the simulated height). A nest first listed while the camera was elsewhere kept that place for good, while the
   * animal in it is placed every frame: once the camera came, the nest hung metres above or below its sleeper (filmed
   * after a jump of the clock into the night: 4.8 m above one, 2.1 m below another). Called when the list is redrawn.
   */
  function place(n: Nest) { spotFor(n.treeId, n.pos, n.by, P); n.x = P.x; n.y = P.y; n.z = P.z; }
  /** Keeps the list within the mesh: the nest unused for longest goes. */
  function trim() { if (nests.size > MAX_NESTS) { let oldest: Nest | null = null; for (const v of nests.values()) if (!oldest || v.lastUsed < oldest.lastUsed) oldest = v; if (oldest) nests.delete(oldest.key); } }
  function update(world: World, frame: CreatureFrame, dt: number) {
    // Register nests in use (key by tree + rounded position so rebuilt nests on later nights are new).
    for (const c of world.chimps) {
      if (!c.nest) continue;
      const key = keyOf(c.nest.treeId, c.nest.position);
      let n = nests.get(key);
      if (!n) {
        spotFor(c.nest.treeId, c.nest.position, c.id, P);
        n = { key, treeId: c.nest.treeId, x: P.x, y: P.y, z: P.z, built: world.time, lastUsed: world.time, seed: hash01(c.id, Math.round(world.time)), pos: [c.nest.position[0], c.nest.position[1], c.nest.position[2]], by: c.id };
        nests.set(key, n);
        trim();
      }
      if (c.action === 'nest') n.lastUsed = world.time;
    }
    // By drawn time as well as the scene's clock: that one stands still while the simulation is paused, and the camera
    // can still fly to other trees. Their nests stayed 1 to 3 m from the sleepers, who are placed every frame.
    sinceRebuild += dt;
    if (sinceRebuild < 0.5 && Math.abs(frame.elapsed - rebuildAt) < 0.5) return;
    rebuildAt = frame.elapsed; sinceRebuild = 0;
    let i = 0;
    for (const n of nests.values()) {
      const age = world.time - n.lastUsed;
      if (age > NEST_LIFE_HOURS) { nests.delete(n.key); continue; }
      const decay = smoothstep(0, NEST_LIFE_HOURS, age);
      place(n);
      // Stage W9: a nest whose builder was drawn at work grows with the building (build() below), from a few bent
      // branches to the finished bowl. Stage W12: any other nest is one the simulation has finished: full size.
      const grow = n.grow !== undefined ? NEST_BEGUN + (1 - NEST_BEGUN) * smoothstep(0, 1, n.grow) : 1;
      P.set(n.x, n.y - decay * 0.25, n.z);
      E.set((n.seed - 0.5) * 0.25 + decay * 0.25, n.seed * 6.28, (hash01(i, 3) - 0.5) * 0.2);
      Q.setFromEuler(E);
      const s = 1.25 * grow * (1 - decay * 0.25);
      S.set(s, s * (1 - decay * 0.45), s);
      M.compose(P, Q, S);
      mesh.setMatrixAt(i, M);
      tint.copy(fresh).lerp(old, decay);
      mesh.setColorAt(i, tint);
      i++;
    }
    mesh.count = i;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }
  /**
   * Stage W9 (the nest grows as it is built; a stylization of the few minutes a nest takes [H, the simulation's
   * nestBuildMinS]): the creature layer reports how far the builder drawn at a nest place has come, k in 0..1. The
   * simulation publishes Chimp.nest only when the nest is finished, so the place is the builder's own (it does not
   * move while it builds): the nest registered here is the one update() later finds under the same key. Progress never
   * goes back; a builder that leaves early leaves a part-built nest. Allocates once per nest, nothing per call.
   */
  function build(builderId: number, treeId: number, pos: Vec3, k: number, time: number) {
    let n = building.get(builderId);
    // Another tree or another place in it is another nest (compared as numbers: no key is built to find that out);
    // so is one that has since been dropped from the list.
    if (n && (n.treeId !== treeId || n.kx !== Math.round(pos[0] * 2) || n.kz !== Math.round(pos[2] * 2) || nests.get(n.key) !== n)) n = undefined;
    if (!n) {
      // A sleeper whose building was not followed has nothing to finish here (update() lists its nest and keeps it in
      // use): no key is built for it. (Before, a sleeper not in the map below built a key string to be put in it, and
      // the map held 64: with more animals asleep than that, each of them would have built one every frame.)
      if (k >= 1) return;
      const key = keyOf(treeId, pos);
      n = nests.get(key);
      if (!n) {
        spotFor(treeId, pos, builderId, P);
        n = { key, treeId, x: P.x, y: P.y, z: P.z, built: time, lastUsed: time, seed: hash01(builderId, Math.round(time)), grow: 0, pos: [pos[0], pos[1], pos[2]], by: builderId };
        nests.set(key, n);
        trim();
      }
      // (Found already listed: a nest nobody was seen building has no `grow` and is drawn finished, stage W12.)
      n.kx = Math.round(pos[0] * 2); n.kz = Math.round(pos[2] * 2);
      building.set(builderId, n);
      if (building.size > MAX_NESTS) { const first = building.keys().next(); if (!first.done) building.delete(first.value); }
    }
    if (n.grow !== undefined && k > n.grow) n.grow = Math.min(1, k);
    n.lastUsed = time;
  }
  return {
    update, spotFor, build,
    dispose() { parent.remove(mesh); mesh.dispose(); geo.dispose(); mat.dispose(); },
  };
}
