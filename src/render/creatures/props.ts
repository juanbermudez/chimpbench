// Hand-held props (fruit, meat, display branches, leaf sponges, nest leaves)
// and the perch branches that justify animals sitting in the canopy.
import * as THREE from 'three';
import { PROP } from './poses';

/** Stage W11: how much thinner the branch prop is at its tip than at its base (the environment's own limbs taper to 0.55). */
export const LIMB_TIP = 0.6;
/**
 * Stage W11: the leaf spray a feeding animal holds (PROP.leaves), in metres for a body length of 1: a twig along −Y
 * from the hand with five leaf blades on it. It stands in for the 20-faced block as big as an adult's chest (26 by 16
 * by 20 cm at that scale) that the cluster was. Each blade is a kite folded along its midrib, with both faces drawn
 * (the prop material is one-sided). A stylization: no species' leaf is meant.
 */
export function leafSprayGeometry(): THREE.BufferGeometry {
  const pos: number[] = [];
  const tri = (a: number[], b: number[], c: number[]) => { pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]); };
  const both = (a: number[], b: number[], c: number[]) => { tri(a, b, c); tri(a, c, b); };
  // The twig: a thin three-sided spike from just above the hand to its tip.
  const top = [0, 0.02, 0], tip = [0.008, -0.105, 0.004], w = 0.004;
  for (let k = 0; k < 3; k++) { const a0 = k / 3 * Math.PI * 2, a1 = (k + 1) / 3 * Math.PI * 2; tri([Math.cos(a0) * w, top[1], Math.sin(a0) * w], [Math.cos(a1) * w, top[1], Math.sin(a1) * w], tip); }
  // The blades: [height on the twig, bearing round it, droop, length, width].
  const blades: [number, number, number, number, number][] = [[-0.012, 0.3, 0.45, 0.07, 0.042], [-0.036, 2.5, 0.3, 0.076, 0.046], [-0.058, 4.4, 0.5, 0.072, 0.044], [-0.076, 1.3, 0.7, 0.066, 0.042], [-0.088, 3.5, 0.85, 0.062, 0.04]];
  for (const [y, yaw, droop, len, wid] of blades) {
    // Along the blade (out and down), across it, and its normal; the midrib is sunk a little so the blade is a shallow V.
    const dx = Math.cos(yaw) * Math.cos(droop), dy = -Math.sin(droop), dz = Math.sin(yaw) * Math.cos(droop);
    const sx = -Math.sin(yaw), sz = Math.cos(yaw);
    const nx = dy * sz, ny = dz * sx - dx * sz, nz = -dy * sx;
    const base = [0, y, 0], end = [dx * len, y + dy * len, dz * len];
    const mid = (side: number) => [dx * len * 0.42 + sx * wid * 0.5 * side + nx * 0.006, y + dy * len * 0.42 + ny * 0.006, dz * len * 0.42 + sz * wid * 0.5 * side + nz * 0.006];
    const rib = [dx * len * 0.45, y + dy * len * 0.45, dz * len * 0.45];
    both(base, mid(1), rib); both(rib, mid(1), end); both(base, rib, mid(-1)); both(rib, end, mid(-1));
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.computeVertexNormals();
  return g;
}

/** Perch tube detail: sides round the limb, rings along it, and rings in each rounded end cap. */
export const PERCH_SIDES = 14, PERCH_RINGS = 6, PERCH_CAP_RINGS = 4;
/**
 * Stage AAA (A-perch): the branch prop as one smoothly swept limb. A tapered tube from its base (origin, radius 1)
 * along +Y to its tip (y = 1, radius LIMB_TIP), closed at both ends by hemispherical caps. A cap vertex keeps the y of
 * its end ring and carries `aCap`, its offset along the limb in units of the instance radius; the vertex shader adds it
 * after reading the instance's radius and length, so every cap stays round whatever the limb's length. Where two
 * limbs meet (a bough's fork, a stem from the bark) the caps overlap into a swept knuckle instead of a cut end.
 * `color` grades the bark along the limb: darker and older at the base, a little paler toward the tip (stylization).
 */
export function perchGeometry(): THREE.BufferGeometry {
  const pos: number[] = [], nrm: number[] = [], uv: number[] = [], cap: number[] = [], col: number[] = [], index: number[] = [];
  const cols = PERCH_SIDES + 1;
  const grade = (t: number) => 0.8 + 0.27 * Math.sqrt(Math.max(0, Math.min(1, t)));
  const slope = 1 - LIMB_TIP;            // radius lost over the unit length: the cone's normal leans up by this much
  const nl = Math.sqrt(1 + slope * slope);
  const ring = (y: number, radius: number, ny: number, nr: number, offset: number, v: number, g: number) => {
    const start = pos.length / 3;
    for (let k = 0; k < cols; k++) {
      const a = k / PERCH_SIDES * Math.PI * 2, cx = Math.cos(a), cz = Math.sin(a);
      pos.push(cx * radius, y, cz * radius); nrm.push(cx * nr, ny, cz * nr); uv.push(k / PERCH_SIDES, v); cap.push(offset); col.push(g, g, g);
    }
    return start;
  };
  const strip = (a: number, b: number) => {
    for (let k = 0; k < PERCH_SIDES; k++) { const i = a + k, j = b + k; index.push(i, j, i + 1, i + 1, j, j + 1); }
  };
  // Base cap: from the pole (offset −1 radius) up to the base ring.
  let prev = -1;
  for (let c = 0; c <= PERCH_CAP_RINGS; c++) {
    const phi = -Math.PI / 2 + c / PERCH_CAP_RINGS * Math.PI / 2, ring0 = Math.cos(phi), along = Math.sin(phi);
    const start = ring(0, Math.max(1e-4, ring0), along, ring0, along, along * 0.1, grade(0) * 0.96);
    if (prev >= 0) strip(prev, start);
    prev = start;
  }
  // The tube: radius 1 to LIMB_TIP; its normal leans toward the tip as the limb thins.
  for (let r = 0; r <= PERCH_RINGS; r++) {
    const t = r / PERCH_RINGS, start = ring(t, 1 - slope * t, slope / nl, 1 / nl, 0, t, grade(t));
    strip(prev, start);
    prev = start;
  }
  // Tip cap: from the tip ring to the pole (offset +LIMB_TIP radius).
  for (let c = 1; c <= PERCH_CAP_RINGS; c++) {
    const phi = c / PERCH_CAP_RINGS * Math.PI / 2, ring0 = Math.cos(phi), along = Math.sin(phi);
    const start = ring(1, Math.max(1e-4, ring0 * LIMB_TIP), along, ring0, along * LIMB_TIP, 1 + along * 0.1, grade(1));
    strip(prev, start);
    prev = start;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aCap', new THREE.Float32BufferAttribute(cap, 1));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(index);
  g.computeBoundingSphere();
  return g;
}

/** Bark tile size in metres (round the limb, along it) and the texture's texels. A stylization, no measured bark. */
export const BARK_TILE_M = [0.22, 0.45] as const;
const BARK_W = 64, BARK_H = 128;
/**
 * A small tiling bark map, made once: R is bark height (furrows running along the limb between broken plates), G a
 * mask of pale lichen patches. Bound once as the perch material's bump map (one sampler), whose R also shades the
 * albedo (dark furrows) and whose G tints it, so grain and lichen cost no second texture.
 */
export function barkTexture(): THREE.DataTexture {
  const data = new Uint8Array(BARK_W * BARK_H * 4);
  const hash = (x: number, y: number) => { let h = (x * 374761393 + y * 668265263) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967295; };
  // Value noise that wraps with the given lattice period, so the tile repeats seamlessly.
  const noise = (x: number, y: number, px: number, py: number) => {
    const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    const w = (i: number, j: number) => hash(((i % px) + px) % px, ((j % py) + py) % py);
    const a = w(xi, yi) + (w(xi + 1, yi) - w(xi, yi)) * u, b = w(xi, yi + 1) + (w(xi + 1, yi + 1) - w(xi, yi + 1)) * u;
    return a + (b - a) * v;
  };
  for (let j = 0; j < BARK_H; j++) for (let i = 0; i < BARK_W; i++) {
    const u = i / BARK_W, v = j / BARK_H;
    // Furrows: five per tile round the limb, wandering along it; plates between them broken across by cracks.
    const wander = noise(u * 4, v * 3, 4, 3) - 0.5;
    const f = Math.abs(Math.sin(Math.PI * (u * 5 + 0.9 * wander)));
    const plate = Math.pow(f, 0.45);
    const crack = noise(u * 10, v * 6, 10, 6);
    const grain = noise(u * 32, v * 8, 32, 8);
    const height = Math.max(0, Math.min(1, 0.62 * plate * (0.75 + 0.25 * Math.min(1, crack * 1.6)) + 0.22 * grain + 0.12 * noise(u * 8, v * 16, 8, 16)));
    const lichen = noise(u * 3, v * 2, 3, 2) * 0.65 + noise(u * 8, v * 5, 8, 5) * 0.35;
    const o = (j * BARK_W + i) * 4;
    data[o] = Math.round(height * 255);
    data[o + 1] = Math.round(Math.max(0, Math.min(1, (lichen - 0.58) / 0.16)) * plate * 255);
    data[o + 2] = 0; data[o + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, BARK_W, BARK_H, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true; tex.anisotropy = 4;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// Instance radius (x column) and length (y column) of the drawn limb, read from its instance matrix.
const PERCH_SCALE = /* glsl */`
  float perchR = length(instanceMatrix[0].xyz), perchL = max(length(instanceMatrix[1].xyz), 1e-4);`;
const PERCH_CAP = /* glsl */`
  #include <begin_vertex>
  transformed.y += aCap * perchR / perchL;`;
/** Round end caps on the perch's shadow too (its depth pass would otherwise flatten them onto the end rings). */
function perchDepthMaterial(): THREE.MeshDepthMaterial {
  const m = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  m.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aCap;')
      .replace('#include <begin_vertex>', PERCH_SCALE + PERCH_CAP);
  };
  m.customProgramCacheKey = () => 'mgogo-perch-depth-v1';
  return m;
}

const CAP = 160;
export function createProps(parent: THREE.Object3D) {
  const geos: THREE.BufferGeometry[] = [];
  const mats: THREE.Material[] = [];
  const own = <T extends THREE.BufferGeometry>(g: T) => { geos.push(g); return g; };
  const mat = (color: string, roughness = 0.8, extra: THREE.MeshStandardMaterialParameters = {}) => { const m = new THREE.MeshStandardMaterial({ color, roughness, ...extra }); m.defines = { MGOGO_CREATURE: '' }; mats.push(m); return m; };
  const fruitGeo = own(new THREE.SphereGeometry(0.03, 10, 8));
  const meatGeo = own(new THREE.DodecahedronGeometry(0.05, 1));
  meatGeo.scale(1.1, 0.8, 1.5);
  // Display branch: a stick extending past the fingers with a leafy end.
  const stickGeo = own(new THREE.CylinderGeometry(0.012, 0.02, 0.95, 5));
  stickGeo.translate(0, -0.45, 0);
  const leafGeo = own(new THREE.IcosahedronGeometry(0.13, 0));
  leafGeo.scale(1.3, 1, 0.9);
  leafGeo.translate(0, -0.9, 0);
  const spongeGeo = own(new THREE.IcosahedronGeometry(0.035, 0));
  const bunchGeo = own(leafSprayGeometry());
  // Stage W11: the branch prop is a tapered limb from its base (the origin, radius 1) along +Y to its tip (radius
  // LIMB_TIP), placed from point to point and coloured per instance from its tree (limb() below). It was a level
  // six-sided log of one thickness and one dark brown. Stage AAA: a swept, capped, bark-grained limb (perchGeometry).
  const perchGeo = own(perchGeometry());
  const bark = barkTexture();
  const meshes: Record<string, THREE.InstancedMesh> = {};
  const counts: Record<string, number> = {};
  function mk(name: string, geo: THREE.BufferGeometry, material: THREE.Material, cap = CAP, shadow = true) {
    const m = new THREE.InstancedMesh(geo, material, cap);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.count = 0; m.frustumCulled = false; m.castShadow = shadow; m.receiveShadow = true;
    m.name = `prop-${name}`;
    parent.add(m); meshes[name] = m; counts[name] = 0;
  }
  mk('fruit', fruitGeo, mat('#b8452a', 0.45));
  mk('meat', meatGeo, mat('#6e1d19', 0.55));
  mk('stick', stickGeo, mat('#5b4630', 0.95));
  mk('leaf', leafGeo, mat('#3f6a2c', 0.9, { flatShading: true }));
  mk('sponge', spongeGeo, mat('#56613a', 0.8, { flatShading: true }));
  mk('bunch', bunchGeo, mat('#4c7a33', 0.9, { flatShading: true }));
  mk('perch', perchGeo, perchMaterial(mat('#ffffff', 0.94, { vertexColors: true, bumpMap: bark, bumpScale: 1.6 })), CAP);
  const perchDepth = perchDepthMaterial();
  mats.push(perchDepth);
  meshes.perch.customDepthMaterial = perchDepth;
  meshes.perch.setColorAt(0, new THREE.Color('#4d4131'));   // (the colour buffer exists before the first frame)
  const M = new THREE.Matrix4(), P = new THREE.Vector3(), S = new THREE.Vector3(), Qp = new THREE.Quaternion(), D = new THREE.Vector3();
  function push(name: string, m: THREE.Matrix4) {
    const mesh = meshes[name];
    if (counts[name] >= mesh.instanceMatrix.count) return;
    mesh.setMatrixAt(counts[name]++, m);
  }
  return {
    begin() { for (const k in counts) counts[k] = 0; },
    add(kind: number, x: number, y: number, z: number, q: THREE.Quaternion, size: number) {
      P.set(x, y, z); S.setScalar(size);
      M.compose(P, q, S);
      switch (kind) {
        case PROP.fruit: push('fruit', M); break;
        case PROP.meat: push('meat', M); break;
        case PROP.branch: push('stick', M); push('leaf', M); break;
        case PROP.sponge: push('sponge', M); break;
        case PROP.leaves: push('bunch', M); break;
      }
    },
    /** A tapered limb from its base (ax, ay, az), `radius` thick there, to its tip (bx, by, bz), in `color` (linear RGB). */
    limb(ax: number, ay: number, az: number, bx: number, by: number, bz: number, radius: number, color: THREE.Color) {
      const mesh = meshes.perch, i = counts.perch;
      if (i >= mesh.instanceMatrix.count) return;
      D.set(bx - ax, by - ay, bz - az);
      const length = D.length();
      if (!(length > 1e-4)) return;
      P.set(ax, ay, az); Qp.setFromUnitVectors(THREE.Object3D.DEFAULT_UP, D.multiplyScalar(1 / length)); S.set(radius, length, radius);
      M.compose(P, Qp, S);
      mesh.setMatrixAt(i, M); mesh.setColorAt(i, color); counts.perch = i + 1;
    },
    end() { for (const k in meshes) { meshes[k].count = counts[k]; meshes[k].instanceMatrix.needsUpdate = true; } if (meshes.perch.instanceColor) meshes.perch.instanceColor.needsUpdate = true; },
    dispose() { for (const k in meshes) { parent.remove(meshes[k]); meshes[k].dispose(); } geos.forEach(g => g.dispose()); mats.forEach(m => m.dispose()); bark.dispose(); },
  };
}

/**
 * The perch's bark: the bump map's UVs run in metres along and round the drawn limb (an integer number of tiles round
 * it, so no seam), offset per bough so neighbours differ; its R darkens the furrows and its G lays pale lichen on the
 * plates. The tree's own bark colour stays the mean (instance colour), graded along the limb by the vertex colour.
 */
function perchMaterial(m: THREE.MeshStandardMaterial): THREE.MeshStandardMaterial {
  m.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aCap;\nvarying float vPerchBark;')
      .replace('#include <uv_vertex>', `#include <uv_vertex>
  ${PERCH_SCALE}
  // Bark fades toward each cap's pole, where the texture's columns would pinch into a whorl.
  vPerchBark = 1.0 - smoothstep(0.35, 0.95, abs(aCap) / (aCap < 0.0 ? 1.0 : ${LIMB_TIP.toFixed(3)}));
  {
    float around = max(1.0, floor(6.2831853 * perchR / ${BARK_TILE_M[0].toFixed(3)} + 0.5));
    float seed = fract(dot(instanceMatrix[3].xyz, vec3(0.131, 0.071, 0.173)));
    vBumpMapUv = vec2(uv.x * around, (position.y * perchL + aCap * perchR) / ${BARK_TILE_M[1].toFixed(3)} + seed * 7.0);
  }`)
      .replace('#include <begin_vertex>', PERCH_CAP)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
  // A cap's normal is a sphere's in world space: undo the instance's stretch along the limb before it is applied.
  if (abs(aCap) > 1e-5) objectNormal.y *= length(instanceMatrix[1].xyz) / max(length(instanceMatrix[0].xyz), 1e-4);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vPerchBark;')
      .replace('#include <bumpmap_pars_fragment>', THREE.ShaderChunk.bumpmap_pars_fragment.replaceAll('bumpScale *', 'bumpScale * vPerchBark *'))
      .replace('#include <color_fragment>', `#include <color_fragment>
  {
    vec2 barkK = mix(vec2(0.55, 0.0), texture2D(bumpMap, vBumpMapUv).rg, vPerchBark);
    diffuseColor.rgb *= mix(0.7, 1.1, barkK.r);
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.06, 1.12, 0.94) + vec3(0.03, 0.033, 0.024), 0.4 * barkK.g);
  }`);
  };
  m.customProgramCacheKey = () => 'mgogo-perch-v2';
  return m;
}
