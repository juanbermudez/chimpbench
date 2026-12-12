import { hyp2, hyp3 } from '../fastmath';
// Camera rules for the close follow and the cinematic director (visual plan G1–G3). Pure; no three.js.
// Trunks are packed (x, z, radius, crown-base height) as vegetation.trunkList provides them.

/** Pushes a camera at (x, z) out of every trunk's clearance (radius + pad). Writes out[0..1]; true if moved. */
export function pushOutOfTrunks(x: number, z: number, trunks: ArrayLike<number>, pad: number, out: number[] | Float64Array): boolean {
  let moved = false;
  for (let i = 0; i + 3 < trunks.length; i += 4) {
    const dx = x - trunks[i], dz = z - trunks[i + 1], min = trunks[i + 2] + pad;
    if (Math.abs(dx) > min || Math.abs(dz) > min) continue;
    const d = hyp2(dx, dz);
    if (d >= min) continue;
    const k = d > 1e-5 ? min / d : 0;
    x = d > 1e-5 ? trunks[i] + dx * k : trunks[i] + min; z = d > 1e-5 ? trunks[i + 1] + dz * k : z;
    moved = true;
  }
  out[0] = x; out[1] = z;
  return moved;
}

/**
 * True when a trunk stands between a camera at (ax, ay, az) and a subject at (bx, by, bz): the segment passes
 * within the trunk's radius + pad in plan, at a height below the trunk's crown base. skip: index (in trunks / 4) of
 * the subject's host tree, which is not counted; every other trunk counts, however close to the subject (a trunk
 * beside a ground forager is an ordinary occluder, faded by the keep-clear camera).
 */
export function sightBlocked(ax: number, ay: number, az: number, bx: number, by: number, bz: number, trunks: ArrayLike<number>, pad: number, skip = -1): boolean {
  for (let i = 0; i + 3 < trunks.length; i += 4) if (i / 4 !== skip && trunkBlocks(ax, ay, az, bx, by, bz, trunks, i / 4, pad)) return true;
  return false;
}

/** True when trunk `index` (in trunks / 4) stands between camera and subject (see sightBlocked). */
export function trunkBlocks(ax: number, ay: number, az: number, bx: number, by: number, bz: number, trunks: ArrayLike<number>, index: number, pad: number): boolean {
  const i = index * 4;
  if (index < 0 || i + 3 >= trunks.length) return false;
  const sx = bx - ax, sz = bz - az, len2 = sx * sx + sz * sz;
  if (len2 < 1e-6) return false;
  const tx = trunks[i], tz = trunks[i + 1], r = trunks[i + 2] + pad;
  const t = Math.min(1, Math.max(0, ((tx - ax) * sx + (tz - az) * sz) / len2));
  const px = ax + sx * t - tx, pz = az + sz * t - tz;
  if (px * px + pz * pz > r * r) return false;
  // The subject stands at the trunk (hugging or climbing it): only a trunk nearer the camera than the subject blocks.
  if (t > 0.999 && hyp2(bx - tx, bz - tz) < trunks[i + 2] + pad) return false;
  return ay + (by - ay) * t < trunks[i + 3];
}

/** Which side (−1 / 1) of the actor → target axis a camera at (px, pz) stands on. */
export function axisSide(ax: number, az: number, bx: number, bz: number, px: number, pz: number): number {
  return (bx - ax) * (pz - az) - (bz - az) * (px - ax) >= 0 ? 1 : -1;
}

/** 180° rule: a cut between two shots of the same pair must keep the camera on one side of their axis. */
export function crossesLine(prevSide: number, ax: number, az: number, bx: number, bz: number, px: number, pz: number): boolean {
  return prevSide !== 0 && axisSide(ax, az, bx, bz, px, pz) !== prevSide;
}

/** 30° rule: a cut to the same subject must move the camera at least 30° around it (angles in radians). */
export function tooSimilar(prevAngle: number, nextAngle: number): boolean {
  const d = Math.abs(Math.atan2(Math.sin(nextAngle - prevAngle), Math.cos(nextAngle - prevAngle)));
  return d < Math.PI / 6;
}

/** Dead zone: re-aim only when the subject has moved more than share × the frame height at its distance. */
export function outsideDeadZone(offset: number, frameHeight: number, share = 0.08): boolean {
  return offset > frameHeight * share;
}

// Stage W14: the cinematic director's subject for an episode. Its own scratch (never the caller's out): subjectOf used
// to read each participant's position into the very vector it was summing into, so an episode of one animal was framed
// at twice its coordinates (on the 160 m map 50 m off, on the field map kilometres off: the camera filmed empty ground
// while the caption named the animal), and one of two at the second animal alone.
const GF_P = new Float64Array(3), GF_A = new Float64Array(3);
/**
 * Centre (out[0..2]) and size (m) of an episode's group: the actor and the first `limit` listed participants within
 * `near` m of it (in the plane), at least 1.6 m; the actor alone when none is near; 0 when nobody is drawn. pos writes a
 * drawn position into its second argument and says whether the animal is drawn.
 */
export function groupFrame(ids: readonly number[], actorId: number, pos: (id: number, o: Float64Array) => boolean, near: number, out: Float64Array, limit = 6): number {
  const anchored = actorId >= 0 && pos(actorId, GF_A);
  let n = 0, sx = 0, sy = 0, sz = 0, minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let k = 0; k < ids.length && k < limit; k++) {
    const id = ids[k];
    if (id < 0 || !pos(id, GF_P)) continue;
    if (anchored && hyp2(GF_P[0] - GF_A[0], GF_P[2] - GF_A[2]) > near) continue;
    sx += GF_P[0]; sy += GF_P[1]; sz += GF_P[2]; n++;
    if (GF_P[0] < minX) minX = GF_P[0]; if (GF_P[0] > maxX) maxX = GF_P[0]; if (GF_P[2] < minZ) minZ = GF_P[2]; if (GF_P[2] > maxZ) maxZ = GF_P[2];
  }
  if (n) { out[0] = sx / n; out[1] = sy / n; out[2] = sz / n; return Math.max(1.6, hyp2(maxX - minX, maxZ - minZ) * 1.15); }
  if (anchored) { out[0] = GF_A[0]; out[1] = GF_A[1]; out[2] = GF_A[2]; return 1.6; }
  return 0;
}

export const POINT = { hips: 0, spine: 3, chest: 6, head: 9, handL: 12, handR: 15, footL: 18, footR: 21, origin: 24 } as const;
export interface PosedProxy {
  readonly id: number;
  readonly hostTree: number;
  readonly size: number;
  readonly carried: boolean;
  readonly low: boolean;
  readonly ageS: number;
  readonly points: ArrayLike<number>;
}
export interface PoseSnapshot {
  readonly serial: number;
  readonly count: number;
  readonly rows: readonly PosedProxy[];
}

type Vec = ArrayLike<number>;

function sphereEntry(x: number, y: number, z: number, ray: Vec, rr: number) {
  const c = x * x + y * y + z * z - rr;
  if (c <= 0) return 0;
  const b = x * ray[0] + y * ray[1] + z * ray[2];
  return b < 0 && b * b >= c ? -b - Math.sqrt(b * b - c) : Infinity;
}

export function capsuleEntry(origin: Vec, ray: Vec, points: Vec, a: number, b: number, radius: number) {
  const x = origin[0] - points[a], y = origin[1] - points[a + 1], z = origin[2] - points[a + 2];
  const u = points[b] - points[a], v = points[b + 1] - points[a + 1], w = points[b + 2] - points[a + 2];
  const l = u * u + v * v + w * w, rr = radius * radius;
  const first = sphereEntry(x, y, z, ray, rr);
  if (!first || l < 1e-12) return first;
  const axial = x * u + y * v + z * w, slope = ray[0] * u + ray[1] * v + ray[2] * w;
  const c = x * x + y * y + z * z - rr - axial * axial / l;
  if (c <= 0 && axial >= 0 && axial <= l) return 0;
  const A = 1 - slope * slope / l, B = x * ray[0] + y * ray[1] + z * ray[2] - axial * slope / l;
  const disc = B * B - A * c;
  let hit = Math.min(first, sphereEntry(x - u, y - v, z - w, ray, rr));
  if (A > 1e-12 && disc >= 0) {
    const t = (-B - Math.sqrt(disc)) / A, h = axial + t * slope;
    if (t >= 0 && h >= 0 && h <= l) hit = Math.min(hit, t);
  }
  return hit;
}

export function createView() {
  return { eye: new Float64Array(3), right: new Float64Array(3), up: new Float64Array(3),
    forward: new Float64Array(3), projection: new Float64Array(16), safe: new Float64Array([-0.9, 0.9, -0.9, 0.9]), near: 0.4 };
}
export type ViewSample = ReturnType<typeof createView>;
export function setBasis(v: ViewSample, x: number, y: number, z: number, tx: number, ty: number, tz: number) {
  const { eye, forward: f, right: r, up: u } = v;
  eye[0] = x; eye[1] = y; eye[2] = z;
  const len = Math.max(1e-9, hyp3(tx - x, ty - y, tz - z));
  f[0] = (tx - x) / len; f[1] = (ty - y) / len; f[2] = (tz - z) / len;
  const d = hyp2(f[0], f[2]);
  r[0] = d > 1e-8 ? -f[2] / d : 1; r[2] = d > 1e-8 ? f[0] / d : 0;
  u[0] = -r[2] * f[1]; u[1] = r[2] * f[0] - r[0] * f[2]; u[2] = r[0] * f[1];
}

export function coverageScratch() {
  return { ray: new Float64Array(3), bounds: new Float64Array(160 * 4), rects: new Float64Array(160 * 6),
    candidates: new Uint8Array(160), indices: new Uint8Array(4), depths: new Float64Array(4), count: 0 };
}
type CoverageScratch = ReturnType<typeof coverageScratch>;
export function coverage() {
  return { tested: 0, seen: 0, headSeen: 0, outside: 0, selfHits: 0, otherHits: 0 };
}
export type Coverage = ReturnType<typeof coverage>;

function project(v: Vec, x: number, y: number, z: number) { return v[0] * x + v[1] * y + v[2] * z; }

export function boundRows(rows: PoseSnapshot, s: CoverageScratch) {
  for (let i = 0; i < rows.count; i++) {
    const row = rows.rows[i], p = row.points, j = i * 4, b = s.bounds;
    let rr = 0;
    for (let k = 0; k < 3; k++) b[j + k] = p[POINT.spine + k];
    for (let k = 0; k < POINT.origin; k += 3) rr = Math.max(rr, (p[k] - b[j]) ** 2 + (p[k + 1] - b[j + 1]) ** 2 + (p[k + 2] - b[j + 2]) ** 2);
    b[j + 3] = Math.sqrt(rr) + 0.17 * row.size;
  }
}

function closest(v: ViewSample, s: CoverageScratch, distance: number) {
  let n = 0;
  for (let k = 0; k < s.count; k++) {
    const i = s.candidates[k], j = i * 4, b = s.bounds;
    const x = b[j] - v.eye[0], y = b[j + 1] - v.eye[1], z = b[j + 2] - v.eye[2];
    const d = project(s.ray, x, y, z), h = b[j + 3] ** 2 - (x * x + y * y + z * z - d * d);
    if (h < 0 || d < -b[j + 3] || d - b[j + 3] >= distance) continue;
    const near = d - Math.sqrt(h);
    let slot = n;
    while (slot > 0 && s.depths[slot - 1] > near) {
      if (slot < 4) { s.indices[slot] = s.indices[slot - 1]; s.depths[slot] = s.depths[slot - 1]; }
      slot--;
    }
    if (slot < 4) { s.indices[slot] = i; s.depths[slot] = near; n = Math.min(4, n + 1); }
  }
  return n;
}

const segments = [POINT.hips, POINT.chest, 0.17, POINT.chest, POINT.head, 0.105, POINT.head, POINT.head, 0.10,
  POINT.chest, POINT.handL, 0.065, POINT.chest, POINT.handR, 0.065, POINT.hips, POINT.footL, 0.075, POINT.hips, POINT.footR, 0.075];
const radii = [0.09, 0.11, 0.12, 0.065], cos = [0, 1, -0.5, -0.5], sin = [0, 0, Math.sqrt(0.75), -Math.sqrt(0.75)];

export function scoreSubject(v: ViewSample, target: PosedProxy, rows: PoseSnapshot, includeSelf: boolean,
  s: CoverageScratch, out: Coverage, prepared = false) {
  if (!prepared) boundRows(rows, s);
  const { eye, forward, right, up, projection: m, safe } = v, { bounds: b, rects: r, ray } = s, p = target.points;
  out.tested = 16; out.seen = out.headSeen = out.outside = out.selfHits = out.otherHits = 0;
  let left = Infinity, bottom = Infinity, top = -Infinity, rightEdge = -Infinity, far = 0;
  for (let k = 0; k < 4; k++) {
    const x = p[3 * k] - eye[0], y = p[3 * k + 1] - eye[1], z = p[3 * k + 2] - eye[2], radius = radii[k] * target.size;
    const d = Math.max(v.near, project(forward, x, y, z)), h = project(right, x, y, z), w = project(up, x, y, z);
    left = Math.min(left, (h - radius) / d); rightEdge = Math.max(rightEdge, (h + radius) / d);
    bottom = Math.min(bottom, (w - radius) / d); top = Math.max(top, (w + radius) / d); far = Math.max(far, d);
  }
  s.count = 0;
  for (let i = 0; i < rows.count; i++) {
    if (!includeSelf && rows.rows[i].id === target.id) continue;
    const j = i * 4, o = i * 6, x = b[j] - eye[0], y = b[j + 1] - eye[1], z = b[j + 2] - eye[2], radius = b[j + 3];
    const d = project(forward, x, y, z), near = d - radius, end = d + radius;
    if (near >= far || end <= 0) continue;
    const h = project(right, x, y, z), w = project(up, x, y, z);
    r[o + 4] = near; r[o + 5] = end;
    if (near > v.near) {
      r[o] = (h - radius) / (h < radius ? near : end); r[o + 1] = (h + radius) / (h > -radius ? near : end);
      r[o + 2] = (w - radius) / (w < radius ? near : end); r[o + 3] = (w + radius) / (w > -radius ? near : end);
      if (left > r[o + 1] || rightEdge < r[o] || bottom > r[o + 3] || top < r[o + 2]) continue;
    }
    s.candidates[s.count++] = i;
  }
  for (let k = 0; k < 16; k++) {
    const ring = k >> 2, radius = radii[ring] * target.size, h = cos[k % 4] * radius, w = sin[k % 4] * radius;
    for (let l = 0; l < 3; l++) ray[l] = p[3 * ring + l] + right[l] * h + up[l] * w - eye[l];
    const d = project(forward, ray[0], ray[1], ray[2]);
    const x = m[0] * project(right, ray[0], ray[1], ray[2]) / d - m[8], y = m[5] * project(up, ray[0], ray[1], ray[2]) / d - m[9];
    if (d < v.near || x < safe[0] || x > safe[1] || y < safe[2] || y > safe[3]) { out.outside++; continue; }
    let blocked = false;
    if (s.count) {
      const len = Math.sqrt(ray[0] ** 2 + ray[1] ** 2 + ray[2] ** 2);
      for (let l = 0; l < 3; l++) ray[l] /= len;
      const n = closest(v, s, len);
      for (let i = 0; i < n && !blocked; i++) {
        const other = rows.rows[s.indices[i]], self = other.id === target.id;
        const limit = len * (1 - (self ? 0.45 : 0.12) * target.size / d);
        if (s.depths[i] >= limit) continue;
        for (let j = 0; j < segments.length; j += 3) {
          if (capsuleEntry(eye, ray, other.points, segments[j], segments[j + 1], segments[j + 2] * other.size) < limit) {
            if (self) out.selfHits++; else out.otherHits++;
            blocked = true; break;
          }
        }
      }
    }
    if (!blocked) { out.seen++; if (ring === 3) out.headSeen++; }
  }
}

export function grazingEligible(row: PosedProxy, forward: Vec, distance: number, elevation: number) {
  if (row.ageS > 0.30 || distance > 6.000001 || elevation > Math.PI / 12) return false;
  const p = row.points, x = p[POINT.head] - p[0], y = p[POINT.head + 1] - p[1], z = p[POINT.head + 2] - p[2];
  return row.low || Math.abs(project(forward, x, y, z)) > 0.82 * hyp3(x, y, z);
}
