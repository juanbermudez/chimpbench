// The fingers, thumbs and toes of the close-up body: one tapered tube each, shaped along its length.
//
// A mesh fine enough to keep two fingers apart costs more than the whole head, so the digits are not meshed from the
// field: each is a dozen or so rings round its own curved axis, spent where the shape is (the knuckles, the creases
// under them, the pad and the nail). The palm and the foot they grow from are body.ts's.
//
// Read off photographs of chimpanzee hands and feet: long thick fingers of nearly even width with a big middle knuckle,
// a short stout thumb set far back on the palm, small dark nails, and a great toe that stands off like a thumb.
// Lengths in bind metres (an adult is drawn 1.5 times that). The joints and the reach of every digit are the skeleton's.
import * as THREE from 'three';
import { ARM_ABDUCT, B, abductArm, joint, type BoneName } from './rig';

type V3 = [number, number, number];
const { smoothstep } = THREE.MathUtils;

interface Digit {
  /** The axis from its root, inside the palm or foot, to its tip. */
  axis: V3[];
  /** Half the width at the middle of the shaft. */
  r: number;
  /** The way the nail faces. */
  up: V3;
  /** Distances from the tip to the end joint and, on the long digits, the middle one. */
  joints: number[];
  /** Bones from the tip back, each with the distance from the tip at which the next one takes over. */
  bones: [BoneName, number][];
  /** How closely its neighbours stand on either side, 0..1 (toward +x and toward -x): they shade each other. */
  crowd: [number, number];
}

/** Where the fingers stand across the palm (left hand, before the bind pose lifts the arm), index to little. */
export const FINGER_X = [0.2191, 0.2357, 0.2523, 0.2689] as const;
const FINGER_TIP = [0.268, 0.258, 0.261, 0.274], FINGER_R = [0.0083, 0.0088, 0.0085, 0.0076];
export const TOE_X = [0.0800, 0.0932, 0.1062, 0.1184] as const;
const TOE_TIP = [0.1560, 0.1575, 0.1525, 0.1440], TOE_R = [0.0071, 0.0071, 0.0067, 0.0062];

const DIGITS: Digit[] = [
  ...FINGER_X.map((x, i): Digit => {
    const tip = FINGER_TIP[i], out = (i - 1.5) * 0.0012, middle = 0.308 - tip;
    return {
      axis: [[x, 0.366, -0.0220], [x + out * 0.2, 0.334, -0.0225], [x + out * 0.6, 0.306, -0.0236], [x + out, 0.284, -0.0256], [x + out * 1.1, tip, -0.0286]],
      r: FINGER_R[i], up: [0, 0, 1], joints: [0.42 * middle, middle],
      bones: [['fingL2', middle], ['fingL', 0.355 - tip], ['handL', Infinity]], crowd: [i < 3 ? 1 : 0, i > 0 ? 1 : 0],
    };
  }),
  { axis: [[0.2215, 0.421, -0.0330], [0.2120, 0.399, -0.0375], [0.2040, 0.376, -0.0405], [0.1985, 0.352, -0.0425]], r: 0.0096, up: [-0.80, 0, 0.60], joints: [0.026], bones: [['handL', Infinity]], crowd: [0, 0] },
  ...TOE_X.map((x, i): Digit => {
    const tip = TOE_TIP[i], out = (i - 1) * 0.0010;
    return {
      axis: [[x, 0.0295, 0.100], [x + out * 0.3, 0.0322, 0.122], [x + out * 0.7, 0.0298, tip - 0.014], [x + out, 0.0186, tip]],
      r: TOE_R[i], up: [0, 1, 0.25], joints: [0.012, 0.027],
      bones: [['toeL', tip - 0.130], ['footL', Infinity]], crowd: [i < 3 ? 1 : 0, i > 0 ? 1 : 0],
    };
  }),
  { axis: [[0.0745, 0.0345, 0.048], [0.0640, 0.0315, 0.072], [0.0535, 0.0290, 0.092], [0.0430, 0.0225, 0.110]], r: 0.0118, up: [-0.45, 0.88, 0.10], joints: [0.027], bones: [['footL', Infinity]], crowd: [0, 0] },
];

const bump = (x: number, at: number, wide: number) => Math.exp(-(((x - at) / wide) ** 2));

/** Height of the skin off the axis, in shares of the digit's half width: at the back, at the pad and at the sides. */
function section(d: Digit, x: number, length: number) {
  const [end, middle] = d.joints, long = d.joints.length > 1;
  const taper = 0.90 + 0.12 * smoothstep(x, 0, 0.55 * length);
  const knuckle = long ? bump(x, middle, 1.05 * d.r) : 0, small = bump(x, end, 0.75 * d.r);
  const crease = Math.max(long ? bump(x, middle, 0.32 * d.r) : 0, 0.8 * small ** 4);
  const pad = bump(x, 1.15 * d.r, 1.0 * d.r) + (long ? 0.7 * bump(x, (end + middle) / 2, 0.30 * (middle - end)) : 0) + 0.6 * bump(x, 1.45 * (long ? middle : end), 0.8 * d.r);
  // The end is round, a little blunter than a ball.
  const cap = Math.min(1, Math.max(0, 1 - ((Math.max(0, 1.05 * d.r - x)) / (1.05 * d.r)) ** 2.4)) ** 0.5;
  return {
    back: cap * taper * (0.90 + 0.36 * knuckle + 0.14 * small - 0.14 * bump(x, 0.9 * d.r, 0.9 * d.r)),
    pad: cap * taper * (0.92 + 0.13 * pad - 0.22 * crease),
    // (Skin webs the roots of the fingers together.)
    side: cap * taper * (0.93 + 0.15 * knuckle + 0.06 * small + (long ? 0.16 * smoothstep(x, 0.62 * length, 0.85 * length) : 0)),
    crease: Math.min(1, knuckle + 0.8 * small + (long ? 0 : 0.35 * bump(x, 1.8 * end, d.r))),
  };
}

/** The rings of a digit, as distances from its tip: closest where it bends and where it ends. */
function rings(d: Digit, length: number, fine: boolean): number[] {
  const { r, joints } = d, [end, middle] = joints, at: number[] = [0.10 * r, 0.42 * r, 1.0 * r];
  if (fine) at.push(1.55 * r, end - 0.45 * r, end, end + 0.45 * r);
  else at.push(end);
  if (middle !== undefined) at.push(...(fine ? [(end + middle) / 2, middle - 0.95 * r, middle - 0.4 * r, middle, middle + 0.4 * r, middle + 0.95 * r] : [middle - 0.8 * r, middle, middle + 0.8 * r]));
  const last = at[at.length - 1], rest = length - last, more = fine ? 3 : 1;
  for (let i = 1; i <= more; i++) at.push(last + rest * i / more);
  return at.sort((a, b) => a - b).filter((x, i, all) => x <= length && (i === 0 || x - all[i - 1] > 0.12 * r));
}

/** A left-arm point back from the bind pose, whose arms are lifted off the flank, to an arm that hangs. */
export function hangArm(x: number, y: number): [number, number] {
  const side = x < 0 ? -1 : 1, [sx, sy] = joint('uarmL'), dx = side * x - sx, dy = y - sy, c = Math.cos(ARM_ABDUCT), s = Math.sin(ARM_ABDUCT);
  return [side * (sx + dx * c + dy * s), sy - dx * s + dy * c];
}

/**
 * Every finger, thumb and toe of both sides, with the body's attributes (body.ts shadeChimpMesh) and, in the channels
 * only a face uses, where a point lies on its digit. webgpu/tsl-chimp.ts draws the nail and the skin's folds from them:
 *   aRegA.y  1 + the distance from the tip in half widths / 20
 *   aRegC    x across the digit (-1..1), y how near a joint, z -1 on the pad .. 1 on the back
 */
export function digitGeometry(sides: number, fine: boolean): THREE.BufferGeometry {
  const position: number[] = [], bone: number[] = [], weight: number[] = [], regA: number[] = [], regB: number[] = [], regC: number[] = [], index: number[] = [];
  const p = new THREE.Vector3(), t = new THREE.Vector3(), up = new THREE.Vector3(), across = new THREE.Vector3();
  for (const mirrored of [false, true]) for (const d of DIGITS) {
    const hand = d.bones[d.bones.length - 1][0] === 'handL';
    const lift = (q: V3) => new THREE.Vector3(...(hand ? abductArm(q) : q));
    const curve = new THREE.CatmullRomCurve3(d.axis.map(lift).reverse(), false, 'centripetal');
    curve.arcLengthDivisions = 60;
    const length = curve.getLength(), at = rings(d, length, fine), first = position.length / 3;
    const nail = new THREE.Vector3(...d.up);
    if (hand) nail.applyAxisAngle(new THREE.Vector3(0, 0, 1), ARM_ABDUCT);
    const vertex = (q: THREE.Vector3, x: number, c: number, s: number, crease: number) => {
      const side = mirrored ? -1 : 1;
      position.push(side * q.x, q.y, q.z);
      // Each joint hands over from one bone to the next across about a finger's width.
      const share = d.bones.map(([, until], i) => {
        const before = i === 0 ? 0 : d.bones[i - 1][1], soft = 0.85 * d.r;
        return (i === 0 ? 1 : smoothstep(x, before - soft, before + soft)) * (until === Infinity ? 1 : 1 - smoothstep(x, until - soft, until + soft));
      });
      const sum = share.reduce((a, b) => a + b, 0);
      for (let k = 0; k < 4; k++) {
        const name = d.bones[k]?.[0];
        bone.push(name ? B[(mirrored ? name.replace('L', 'R') : name) as BoneName] : 0); weight.push(name ? share[k] / sum : 0);
      }
      const shaded = 0.42 * Math.max(d.crowd[0] * Math.max(0, c), d.crowd[1] * Math.max(0, -c)) ** 1.5 * smoothstep(x, 0, 2.5 * d.r) + 0.25 * smoothstep(x, 0.72 * length, length);
      regA.push(1, 1 + x / d.r / 20, 0, 0); regB.push(0, 0, 0, 1 - shaded); regC.push(c, crease, s, 0);
    };
    vertex(curve.getPointAt(0), 0, 0, 0, 0);
    for (const x of at) {
      const u = Math.min(1, x / length), form = section(d, x, length);
      curve.getPointAt(u, p); curve.getTangentAt(u, t);
      up.copy(nail).addScaledVector(t, -nail.dot(t)).normalize(); across.crossVectors(up, t).normalize();
      if (across.x < 0) across.negate();
      for (let k = 0; k < sides; k++) {
        // Half a step round, so a flat of the ring faces the nail and not an edge.
        const phi = 2 * Math.PI * (k + 0.5) / sides, c = Math.cos(phi), s = Math.sin(phi);
        const q = p.clone().addScaledVector(across, d.r * form.side * c).addScaledVector(up, d.r * (s > 0 ? form.back : form.pad) * s);
        vertex(q, x, c, s, form.crease);
      }
    }
    // Wound to face out: `across`, `up` and the way back from the tip make a right-handed set on one side only.
    const out = across.clone().cross(up).dot(t) > 0 !== mirrored;
    const face = (a: number, b: number, c: number) => { if (out) index.push(a, c, b); else index.push(a, b, c); };
    for (let k = 0; k < sides; k++) {
      const next = (k + 1) % sides;
      face(first, first + 1 + k, first + 1 + next);
      for (let ring = 0; ring + 1 < at.length; ring++) {
        const a = first + 1 + ring * sides;
        face(a + k, a + sides + k, a + sides + next); face(a + k, a + sides + next, a + next);
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  for (const [name, values, size] of [['position', position, 3], ['aSkinIndex', bone, 4], ['aSkinWeight', weight, 4], ['aRegA', regA, 4], ['aRegB', regB, 4], ['aRegC', regC, 4]] as const) {
    geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(values), size));
  }
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  return geometry;
}
