import { casterSources } from './cells';
import { MAX_VINES, MAX_FRUIT_DROPS, type DynamicsQueries, type WoodQueries, type VineAnchors, type FruitEvents } from './env-contract';
import * as THREE from 'three';
import { EnvironmentNode, MeshStandardNodeMaterial, type LightsNode, type Node, type NodeBuilder } from 'three/webgpu';
import { Fn, attribute, mix, modelWorldMatrix, modelWorldMatrixInverse, uniform, vec3, vec4 } from 'three/tsl';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { simplex2d } from 'math/noise';
import type { Quality, Tree, World } from '../../types';
import type { DrawnAct } from '../creatures/drawn';
import { hash01 } from '../creatures/util';
import { surfaceOptions, BARK_MEAN, MAX_FEED, WATER_LEVEL, HEIGHT_HALF, prefixUploader, ScalarUniform, Owner, foliageDepthMaterial, patchMaterial, rng, type SharedUniforms } from './shared';
import { FIELD_GROUND_HALF, type Terrain } from './terrain';
import { createBarkTextures, createLeafAtlas, createLeafDetail, shootHull } from './textures';
import { POINT, type PoseSnapshot } from './camera-rules';
import { ContactStamp, FADE_CAPACITY, FADE_WIDTH, LIMB_FLAG, OBJ_TREE, addObject, type OccluderTable } from './occluders';
import { cellOf, compact, type CulledKind, type Culler } from './cells';
import { FIELD_TILE, runSteps, tileRange, tileSeed } from './field';
import { ORTHO_FAR_ENTER, ORTHO_FAR_EXIT, farStrategyView } from './output';
import { FRUIT_COLOURS, FRUIT_COLOUR_DEFAULT, CLUSTER_MAX_SCALE_PERSPECTIVE, CLUSTER_MAX_SCALE_STRATEGY, CLUSTER_MIN_PX_PERSPECTIVE, CLUSTER_MIN_PX_STRATEGY, CLUSTER_RADIUS, CLUSTER_SCALE_PERSPECTIVE, CLUSTER_SCALE_STRATEGY, LOWER_SLOT_SHARE, TINT_PERSPECTIVE, TINT_STRATEGY, clusterColour, clusterLevel, clusterSize, clusterSlots, cropShare, crownTintByte, fruitColour, hexBytes, legacySlots, fallenUnit, treeById, tintColour, toHex } from './fruit';
import { treeWindOffset, windAtTrunk, type TreeWind, type TreeWindAnchor } from '../webgpu/impostors';
import { GRASS_REACH, TREE_REACH, TREE_REACH_BASE, tslGrassBend } from '../webgpu/tsl-wind-bend';

// Multi-tier Kibale forest: emergent and canopy crowns built from lit,
// alpha-to-coverage leaf cards, buttressed trunks, lianas and aerial fig
// roots, a midstory of filler trees, and shrubs, ferns and broad herbs on the
// floor. Everything is instanced: one draw call per surface kind.
//
// The field view (C5b) builds this for a window around the camera focus, in time slices (vegetationSteps yields),
// with every simulated tree built from its own id and every filler tree and plant from its 64 m tile's seed, so
// overlapping windows draw the same forest; materials, textures and the near-field tile are shared (VegetationKit).

type CrownForm = 'umbrella' | 'dome' | 'column' | 'spread' | 'narrow';
interface Architecture {
  form: CrownForm; depth: number; width: number; lobes: number; trunk: number; buttress: number; aerial: number;
  leaf: 0 | 1; tint: string; flush: string | null; cauliflory: boolean;
}

/** Understory distance limits in perspective views (m); design assumption: herbs and ferns are sub-pixel beyond ~45 m. */
const PLANT_FAR = 45, SHRUB_FAR = 70;

/** Share these live weather nodes with the crown-impostor batch. */
export function vegetationWind(u: SharedUniforms): TreeWind & { time: Node<'float'> } {
  return {
    direction: uniform(u.uWindDir.value),
    strength: uniform(u.uWind.value).onRenderUpdate(() => u.uWind.value),
    time: uniform(u.uTime.value).onRenderUpdate(() => u.uTime.value),
  };
}

/** Keep the scene's hemispherical environment lobe without a CubeUV sampler. */
function bindHemisphereEnvironment(material: MeshStandardNodeMaterial) {
  const setup = material.setupEnvironment.bind(material);
  material.setupEnvironment = builder => {
    const { lightsNode } = builder as unknown as { lightsNode?: LightsNode };
    const hemi = lightsNode?.getLights().find(o => o instanceof THREE.HemisphereLight);
    const original = setup(builder);
    if (!hemi || !original) return original;
    const strength = uniform(hemi.intensity).onRenderUpdate(() => hemi.intensity);
    const sky = uniform(hemi.color), floor = uniform(hemi.groundColor);
    const env = Fn((_: [], envBuilder: NodeBuilder) => {
      const { getUV } = envBuilder.context as { getUV: () => Node<'vec3'> };
      return mix(floor,sky,getUV().y.mul(.5).add(.5)).mul(strength);
    })();
    return new EnvironmentNode(env);
  };
}

// Surface installation and prepass swaps assign the mesh material after the
// vegetation has been built. Decorate the installed colour and caster nodes
// at assignment so detached compiles and prepass copies see the same motion.
function bindWindMaterial(mesh: THREE.InstancedMesh, wind: ReturnType<typeof vegetationWind>,
                          kind?: 'wood' | 'crown' | 'grass') {
  let material = mesh.material;
  const wired = new WeakSet<MeshStandardNodeMaterial>();
  Object.defineProperty(mesh,'material',{
    configurable: true, enumerable: true,
    get: () => material,
    set(next: typeof material) {
      material = next;
      if (!(next instanceof MeshStandardNodeMaterial) || !next.positionNode || wired.has(next)) return;
      wired.add(next);
      bindHemisphereEnvironment(next);
      if (!kind) return;
      const original = next.positionNode as Node<'vec3'>;
      const anchor = attribute('aWindAnchor','vec4');
      next.positionNode = Fn(() => {
        const local = original.toVar();
        const world = modelWorldMatrix.mul(vec4(local,1)).xyz;
        const height = kind === 'crown' ? attribute('aCrown','vec4').y : world.y;
        let offset: Node<'vec3'>;
        if (kind === 'grass') {
          const sway = windAtTrunk(anchor.xz,wind.time,wind);
          const h = world.y.sub(anchor.y).clamp(0,anchor.w);
          const angle = sway.length().mul(h.div(anchor.w.max(.01))).mul(Math.PI / 2);
          offset = tslGrassBend(h,sway,angle,vec3(0,1,0)).offset;
        } else {
          offset = treeWindOffset(height,anchor,wind.time,wind).mul(anchor.w.greaterThan(0).select(1,0));
        }
        return local.add(modelWorldMatrixInverse.mul(vec4(offset,0)).xyz);
      })();
    },
  });
}
/** Share of the daylight fruit glow kept in perspective views (A). */
export const FRUIT_GLOW_PERSPECTIVE = 0.2;
/** Orthographic frame height (m) at which the understory and lianas hide, and the lower height at which they return
 * (E). The gap keeps a zoom that hovers near 60 m from switching every frame. Owned by the pure output module so the
 * scene's AO and bloom read the same latch. */
export { ORTHO_FAR_ENTER, ORTHO_FAR_EXIT, farStrategyView };
/** Near-field litter sprays (3000 before H moved a share to the trunk bases). */
export const NEAR_LITTER = 2600;
/** Radius at a twig's end as a share of its base (G; limb cylinders end at 0.55). */
export const TWIG_TIP = 0.16;
/** Field window: trees within this radius of the window centre (m); the overview canopy covers the rest. */
export const FIELD_TREE_REACH = 140;
/** Field window: understory within this half-extent (m), as on the compressed map. */
const FIELD_PLANT_REACH = 118;

// Crown architecture per genus. Shapes are illustrative, after field descriptions of Kibale's chimp food trees.
const ARCH: [RegExp, Architecture][] = [
  [/ficus mucuso/i, { form: 'umbrella', depth: 0.4, width: 1.35, lobes: 7, trunk: 1.5, buttress: 1, aerial: 0.5, leaf: 0, tint: '#8dbb62', flush: null, cauliflory: false }],
  [/ficus/i, { form: 'dome', depth: 0.55, width: 1.15, lobes: 6, trunk: 1.25, buttress: 0.35, aerial: 1, leaf: 0, tint: '#78a955', flush: null, cauliflory: false }],
  [/uvariopsis/i, { form: 'narrow', depth: 0.62, width: 0.8, lobes: 3, trunk: 0.62, buttress: 0, aerial: 0, leaf: 0, tint: '#5f8c4b', flush: null, cauliflory: true }],
  [/pseudospondias/i, { form: 'spread', depth: 0.45, width: 1.15, lobes: 5, trunk: 1.0, buttress: 0.5, aerial: 0, leaf: 1, tint: '#94c066', flush: '#c77a45', cauliflory: false }],
  [/chrysophyllum/i, { form: 'column', depth: 0.58, width: 0.95, lobes: 4, trunk: 1.0, buttress: 0.45, aerial: 0, leaf: 1, tint: '#84ae5a', flush: '#caa15a', cauliflory: false }],
  [/pterygota/i, { form: 'spread', depth: 0.36, width: 1.25, lobes: 6, trunk: 1.4, buttress: 1, aerial: 0, leaf: 0, tint: '#a3c86e', flush: null, cauliflory: false }],
  [/mimusops/i, { form: 'dome', depth: 0.52, width: 1.0, lobes: 5, trunk: 1.1, buttress: 0.6, aerial: 0, leaf: 1, tint: '#5f8a48', flush: null, cauliflory: false }],
  [/celtis/i, { form: 'column', depth: 0.5, width: 0.95, lobes: 4, trunk: 1.0, buttress: 0.5, aerial: 0, leaf: 1, tint: '#86b15c', flush: null, cauliflory: false }],
];
/** Stage W11 (barkColor): the bark texture's mean colour and the moss tint of the bark material, as linear RGB, and
 * the share of moss a limb seen from the side and above reads with (matched by eye; a stylization). */
const BARK_MOSS = new THREE.Color().setRGB(0.15, 0.225, 0.066), BARK_MOSS_SHARE = 0.55;
const DEFAULT_ARCH: Architecture = { form: 'dome', depth: 0.5, width: 1, lobes: 5, trunk: 1, buttress: 0.3, aerial: 0, leaf: 1, tint: '#7ea657', flush: null, cauliflory: false };
// Non-food trees that fill the stand (midstory and canopy) around the simulated food trees.
const FILLER: Architecture[] = [
  { form: 'column', depth: 0.5, width: 0.9, lobes: 4, trunk: 0.9, buttress: 0.3, aerial: 0, leaf: 1, tint: '#7aa452', flush: null, cauliflory: false },
  { form: 'narrow', depth: 0.65, width: 0.8, lobes: 3, trunk: 0.6, buttress: 0, aerial: 0, leaf: 0, tint: '#557f42', flush: null, cauliflory: false },
  { form: 'dome', depth: 0.5, width: 1.0, lobes: 5, trunk: 1.0, buttress: 0.4, aerial: 0, leaf: 1, tint: '#688f47', flush: '#b0713f', cauliflory: false },
  { form: 'spread', depth: 0.38, width: 1.15, lobes: 5, trunk: 1.2, buttress: 0.8, aerial: 0, leaf: 0, tint: '#96bd66', flush: null, cauliflory: false },
];

/** C: plant density over a 2D noise value n in [-1, 1]. The old density, n/2 + 0.5, filled the noise blobs evenly;
 * this keeps the same mean scale but peaks where n crosses zero, the blobs' margins, and thins their cores and the
 * open ground between them, so tufts gather along patch and clearing edges. */
export function patchMargin(n: number) {
  const edge = 1 - Math.min(1, Math.abs(n) / 0.45);
  return 0.18 + 0.32 * (n * 0.5 + 0.5) + 0.62 * edge * edge * (3 - 2 * edge);
}

function architecture(species: string): Architecture {
  for (const [re, arch] of ARCH) if (re.test(species)) return arch;
  return DEFAULT_ARCH;
}

const shootX = new THREE.Vector3(), shootY = new THREE.Vector3(), shootZ = new THREE.Vector3();

// Local +Y is the shoot axis and +Z points out of the ellipsoid. Use
// the actual outer limb, including its rise from the knee. The gradient
// of the shell scales its vertical component by 1 / flat².
export function shootFrame(normal: THREE.Vector3, limb: THREE.Vector3, out: THREE.Matrix4) {
  const z = shootZ.copy(normal).normalize();
  const y = shootY.copy(limb).projectOnPlane(z);
  if (y.lengthSq() < 1e-8) {
    if (Math.abs(z.y) < 0.95) y.set(0, 1, 0);
    else y.set(1, 0, 0);
    y.projectOnPlane(z);
  }
  y.normalize();
  return out.makeBasis(shootX.crossVectors(y, z), y, z);
}

/** How far (in card widths) a folded card's vertex at (u, v) bends back. A quad folds one top corner across its
 * diagonal; a hull outline droops its tip, more on one side, so the fan triangles bend into a curl. */
export function foldDepth(u: number, v: number, side: number, quad: boolean) {
  if (quad) return v === 1 && u === (side > 0 ? 0 : 1) ? 0.2 : 0;
  const tip = Math.max(0, v - 0.45) / 0.55;
  return 0.16 * tip * tip * (0.7 + 0.6 * (side > 0 ? 1 - u : u));
}

/** Three near-tangent shoots and two crossing them. Shrubs retain four
 * untrimmed quads, with their bases down and a single crossing shoot. */
function clumpGeometry(cell: number, seed: number, cards = 5, hull?: [number, number][]): THREE.BufferGeometry {
  const r = rng(seed);
  const quad = [[0,0], [1,0], [1,1], [0,1]];
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < cards; i++) {
    const crossing = i >= 3;
    const outline = !crossing && hull ? hull : quad;
    const size = crossing ? 1.13 : 1.31;
    const pos: number[] = [], uvs: number[] = [], index: number[] = [];
    // G: the two outer tangent cards fold their tips back toward the shell, so the crown is no longer a fan of flat
    // planes. Only existing vertices move (no extra triangles); the shadow proxies stay flat.
    const fold = cards === 5 && (i === 0 || i === 2) ? (i === 0 ? 1 : -1) : 0;
    for (const [u, v] of outline) {
      pos.push((u - 0.5) * size, (v - 0.5) * size, fold ? -foldDepth(u, v, fold, outline === quad) * size : 0);
      uvs.push((u + cell) * 0.5, (v + 1) * 0.5);
    }
    for (let k = 2; k < outline.length; k++) index.push(0, k-1, k);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    g.setIndex(index); g.computeVertexNormals();
    const fan = crossing ? (i === 3 ? -1 : 1) : i - 1;
    g.rotateZ(fan * (crossing ? 0.25 : 0.56));
    g.rotateX((r() - 0.5) * 0.5 + (i === 1 ? 0.33 : -0.2));
    g.rotateY(fan * (crossing ? 1.31 : 0.29));
    g.translate(-fan * 0.14, (r() - 0.5) * 0.25, (r() - 0.5) * 0.4);
    parts.push(g);
  }
  const merged = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  return merged;
}

// Match projected opacity rather than the opaque bounding box. A clump's
// cards overlap, so estimate the union at the atlas cell's mean coverage.
export function shadowLobe(cell: number, cards: number, coverage: number) {
  const area = 3*1.31**2 + (cards-3)*1.13**2;
  const opacity = Math.max(0.001, Math.min(1, coverage));
  const width = Math.sqrt(area/cards * (1-(1-opacity)**cards)/(1-(1-opacity)**2));
  const parts = [-1,1].map(sign => {
    const plane = new THREE.PlaneGeometry(width,width);
    const uv = plane.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i,(cell+uv.getX(i))*0.5,(1+uv.getY(i))*0.5);
    plane.rotateY(sign*Math.PI/4);
    plane.rotateX(0.42);
    return plane;
  });
  const g = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  return g;
}

function shootCoverage(atlas: THREE.Texture, cell: number) {
  const mip = atlas.mipmaps.at(-1);
  if (!mip || !('data' in mip) || !(mip.data instanceof Uint8Array)) return 0.18;
  const n = mip.width/2;
  let alpha = 0;
  for (let y = n; y < 2*n; y++) for (let x = cell*n; x < (cell+1)*n; x++) alpha += mip.data[4*(2*n*y+x)+3];
  return alpha/(255*n*n);
}

/** The culler owns the sorted sources and the light mask. Split only
 * its shadow streams, always using identical ranges for matrix and tag.
 * Moving the camera inside the same ring does no buffer work. */
export function shadowRings(kind: CulledKind, culler: Culler, proxy: THREE.BufferGeometry, owner: Owner) {
  // Let the culler's twin carry the far geometry. In RTS every caster
  // is distant, so its native repack is already the final buffer.
  const far = kind.shadow!, full = owner.own(far.geometry);
  const near = owner.own(new THREE.InstancedMesh(full,far.material,Math.max(1,kind.total)));
  far.geometry = proxy; // disposed by the culler with its twin
  near.name = far.name+'-inner';
  near.frustumCulled = false;
  near.castShadow = true;
  near.userData.shadowOnly = true;
  casterSources.set(near, kind.colour);
  near.customDepthMaterial = far.customDepthMaterial;
  near.count = 0;
  let held = 0;
  near.onBeforeRender = () => { held = near.count; near.count = 0; };
  near.onAfterRender = () => { near.count = held; };
  far.parent?.add(near);
  const inner = new Uint8Array(kind.visS.length), outer = new Uint8Array(kind.visS.length);
  const streams = kind.streams.filter(s => s.shadow).map(s => {
    const dst = s.name === 'instanceMatrix' ? near.instanceMatrix :
      new THREE.InstancedBufferAttribute(new Float32Array(s.src.length),s.itemSize);
    dst.setUsage(THREE.DynamicDrawUsage);
    if (dst !== near.instanceMatrix) {
      full.setAttribute(s.name,dst);
      proxy.setAttribute(s.name,s.shadow!);
    }
    return { src: s.src, width: s.itemSize, outer: s.shadow!, inner: dst, upload: prefixUploader(dst) };
  });
  let version = -1, lastX = Infinity, lastZ = Infinity;
  const grid = culler.grid;
  return { near, far, update(camera: THREE.Camera, perspective: boolean) {
    near.visible = far.visible;
    const x = perspective ? Math.floor(camera.position.x/4)*4+2 : Infinity;
    const z = perspective ? Math.floor(camera.position.z/4)*4+2 : Infinity;
    const repacked = version !== far.instanceMatrix.version;
    if (!perspective && (repacked || lastX === Infinity)) {
      near.count = 0;
      if (lastX !== Infinity) inner.fill(0);
      lastX = lastZ = Infinity;
      version = far.instanceMatrix.version;
      return;
    }
    if (!repacked && x === lastX && z === lastZ) return;
    let changed = repacked;
    for (let c = 0; c < inner.length; c++) {
      if (kind.visS[c] === 255) return; // Culler deferred a quality change until refresh.
      const dx = grid.ox-grid.half+(c%grid.n+0.5)*grid.size-x;
      const dz = grid.oz-grid.half+(Math.floor(c/grid.n)+0.5)*grid.size-z;
      const live = !culler.enabled || kind.visS[c];
      const tight = live && dx*dx+dz*dz < (inner[c] ? 30 : 25)**2 ? 1 : 0;
      changed ||= inner[c] !== tight;
      inner[c] = tight;
      outer[c] = live && !tight ? 1 : 0;
    }
    lastX = x; lastZ = z;
    if (!changed) return;
    for (const s of streams) {
      near.count = compact(s.src,s.width,kind.start,inner,s.inner.array as Float32Array,kind.colour.userData.keep);
      s.upload(near.count);
      far.count = compact(s.src,s.width,kind.start,outer,s.outer.array as Float32Array,kind.colour.userData.keep);
      s.outer.clearUpdateRanges();
      s.outer.addUpdateRange(0,Math.max(far.count,1)*s.width);
      s.outer.needsUpdate = true;
    }
    version = far.instanceMatrix.version;
  }};
}

/** An arching fern frond along +z with UVs in atlas cell 2 (rachis along v). */
function frondGeometry(): THREE.BufferGeometry {
  const seg = 7; const positions: number[] = []; const uvs: number[] = []; const index: number[] = [];
  for (let i = 0; i <= seg; i++) {
    const t = i / seg;
    const y = Math.sin(t * Math.PI * 0.75) * 0.42 - t * t * 0.12;
    const w = 0.24 * (0.4 + Math.sin(t * Math.PI) * 0.7);
    positions.push(-w, y + w * 0.25, t, w, y + w * 0.25, t);
    uvs.push(0.0, t * 0.5, 0.5, t * 0.5);
    if (i > 0) { const k = i * 2; index.push(k - 2, k - 1, k, k - 1, k + 1, k); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setAttribute('aBlade', new THREE.BufferAttribute(new Float32Array(uvs.length), 2));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}

/** Broad herb tuft: three bent blades (atlas cell 3), base at the origin, height 1. */
function herbGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 3; i++) {
    const seg = 4; const positions: number[] = []; const uvs: number[] = []; const index: number[] = [];
    for (let s = 0; s <= seg; s++) {
      const t = s / seg;
      const lean = t * t * 0.35;
      positions.push(-0.4, t, lean, 0.4, t, lean);
      uvs.push(0.5, t * 0.5, 1.0, t * 0.5);
      if (s > 0) { const k = s * 2; index.push(k - 2, k - 1, k, k - 1, k + 1, k); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    g.setIndex(index);
    const angle = i / 3 * Math.PI * 2 + 0.3;
    const blade = new THREE.BufferAttribute(new Float32Array(uvs.length), 2);
    for (let k = 0; k < blade.count; k++) blade.setXY(k, Math.sin(angle), Math.cos(angle));
    g.setAttribute('aBlade', blade);
    g.rotateY(angle);
    g.computeVertexNormals();
    parts.push(g);
  }
  const merged = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  merged.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Math.hypot(0.48, 1.25, 0.63));
  return merged;
}

/** Buttress fin: concave profile, outward along +x, thin along z, gently sinuous. */
function buttressGeometry(segments = 6): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(0, 0); shape.lineTo(0, 1); shape.quadraticCurveTo(0.12, 0.2, 1, 0); shape.lineTo(0, 0);
  const g = new THREE.ExtrudeGeometry(shape, { depth: 0.14, bevelEnabled: false, curveSegments: segments });
  g.translate(0, 0, -0.07);
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) p.setZ(i, p.getZ(i) * (1 - p.getX(i) * 0.6) + Math.sin(p.getX(i) * 4.2) * 0.07 * p.getX(i));
  g.computeVertexNormals();
  return g;
}

/** Four fruits per cluster (x, y, z, radius, elongation). A: unequal sizes, uneven spacing and slightly elongated
 * drupes, so a cluster reads as fruit rather than a repeated symbol. Every vertex stays within CLUSTER_RADIUS. */
export const FRUIT_PARTS: readonly (readonly [number, number, number, number, number])[] = [
  [0, 0, 0, 0.128, 1.12], [0.165, -0.04, 0.05, 0.11, 1], [-0.1, -0.08, 0.11, 0.118, 1.08], [0.03, -0.15, -0.1, 0.098, 1.15],
];
export function fruitGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (const [i, [x, y, z, r, long]] of FRUIT_PARTS.entries()) {
    // Welded with smooth normals (G5 D9): the same 20 triangles read as round fruit instead of faceted blobs.
    const ico = new THREE.IcosahedronGeometry(r, 0);
    ico.deleteAttribute('normal'); ico.deleteAttribute('uv');
    const g = mergeVertices(ico);
    ico.dispose();
    // Elongate along y, then turn each fruit differently so the facets and long axes do not line up.
    g.scale(1 / Math.sqrt(long), long, 1 / Math.sqrt(long));
    g.rotateX(0.7 * i + 0.3).rotateZ(1.3 * i - 0.4);
    g.computeVertexNormals();
    g.translate(x, y, z); parts.push(g);
  }
  const merged = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  return merged;
}

/** Integer wraps close the seam. A tapered pair shares its basal girth. */
export function barkWraps(radius: number) {
  return Math.max(1, Math.round(2 * Math.PI * radius / 1.1));
}

interface Lobe { x: number; y: number; z: number; r: number; flat: number; }
interface Placed { lobes: Lobe[]; anchor: THREE.Vector3; girth: number; base: THREE.Vector3; top: THREE.Vector3; }

export interface FeedSource {
  keptProxies?(): PoseSnapshot | undefined;
  drawnAct?(id: number, out: DrawnAct): boolean;
  getPosition(id: number, out: THREE.Vector3): boolean;
}

interface Limb { lobeRadius?: number; a: THREE.Vector3; b: THREE.Vector3; r: number; endRadius?: number }
export interface RootFin { angle: number; amplitude: number; height: number }
interface BoleSurface { heights: number[]; radii: Float32Array; sides: number }
interface Bole {
  x: number; z: number; g: number; lx: number; lz: number; midY: number; topY: number; girth: number;
  cr: number; cg: number; cb: number; fins: RootFin[]; surface?: BoleSurface;
}

/** Taper and angular flare in metres. Mesh rings and contact queries
 * share this function, including the taper on the selected outer limb. */
export function woodRadius(r: number, t: number, endRadius?: number, fins?: readonly RootFin[], h = 0, angle = 0) {
  let radius = endRadius === undefined ? r*(1-0.45*t) : r+(endRadius-r)*t;
  if (fins) for (let i = 0; i < fins.length; i++) {
    const f = fins[i], d = Math.max(0,Math.cos(angle-f.angle));
    radius += f.amplitude*Math.exp(-Math.max(0,h)/f.height)*d**8;
  }
  return radius;
}

// Between the baked samples the surface is planar on each triangle. In
// the basis of the two adjacent radial spokes, a horizontal slice goes
// from the left edge through the sweepIndices diagonal to the right edge.
function surfaceRadius({ heights, radii, sides }: BoleSurface, y: number, angle: number) {
  let j = 0;
  while (j+2 < heights.length && y > heights[j+1]) j++;
  const t = THREE.MathUtils.clamp((y-heights[j])/(heights[j+1]-heights[j]),0,1);
  const step = 2*Math.PI/sides, spoke = Math.floor(angle/step);
  const k = j*(sides+1)+(spoke%sides+sides)%sides;
  const l0 = radii[k], r0 = radii[k+1], l1 = radii[k+sides+1], r1 = radii[k+sides+2];
  // Ray coefficients along those spokes. The diagonal crosses (t*l1, (1-t)*r0).
  const theta = angle-spoke*step, a = Math.sin(step-theta), b = Math.sin(theta);
  return Math.sin(step) * (b*t*l1 <= a*(1-t)*r0
    ? ((1-t)*l0+t*l1)/(a+b*l0/r0)
    : ((1-t)*r0+t*r1)/(b+a*r1/l1));
}

function boleAt(t: Bole, y: number, angle: number, out: THREE.Vector4) {
  const upper = y >= t.midY;
  const a = upper ? t.midY : t.g-0.5, b = upper ? t.topY : t.midY;
  const u = THREE.MathUtils.clamp((y-a)/(b-a),0,1);
  const k = upper ? 0.45+0.55*u : 0.45*u;
  const r = t.girth*(upper ? 0.7 : 1);
  const radius = t.surface ? surfaceRadius(t.surface,y,angle) : woodRadius(r,u,0.7*r,t.fins,y-t.g,angle);
  return out.set(t.x+t.lx*k,y,t.z+t.lz*k,radius);
}

interface Ring { centre: THREE.Vector3; radius: number }
interface Sweep { rings: Ring[]; obj: number; tint: THREE.Color; bole?: Bole }

function trunkSweep(bole: Bole, obj: number, tint: THREE.Color, bottom = -0.5): Sweep {
  const foot = Math.min(2.4,0.87*(bole.midY-bole.g));
  const section = new THREE.Vector4();
  const rings = [bottom,0,foot*0.13,foot*0.42,foot,bole.midY-bole.g,bole.topY-bole.g].map(h => {
    boleAt(bole,bole.g+h,0,section);
    return { centre: new THREE.Vector3(section.x,section.y,section.z), radius: section.w };
  });
  return { rings, obj, tint, bole };
}

export function kneeRings(start: THREE.Vector3, knee: THREE.Vector3, end: THREE.Vector3, r: number): Ring[] {
  const a = start.distanceTo(knee), b = end.distanceTo(knee);
  const trim = Math.min(1.8*r,0.26*a,0.24*b);
  const before = knee.clone().lerp(start,trim/(a || 1));
  const after = knee.clone().lerp(end,trim/(b || 1));
  const bridge = before.clone().lerp(after,0.5).lerp(knee,0.5);
  return [
    { centre: start, radius: 1.28*r },
    { centre: start.clone().lerp(knee,Math.min(0.32,2*r/(a || 1))), radius: r },
    { centre: before, radius: 0.55*r },
    { centre: bridge, radius: woodRadius(r*0.55,0.5,r*0.7) },
    { centre: after, radius: 0.7*r },
    { centre: knee.clone().lerp(end,0.4), radius: woodRadius(0.7*r,0.4) },
    { centre: end, radius: woodRadius(0.7*r,1) },
  ];
}

/** A stable 0..1 hash of a ground position (6 cm grid) and a salt, for placement that must not draw from `rand`. */
export function placeHash(x: number, z: number, salt: number) {
  return hash01(Math.imul(Math.round(x * 16), 73856093) ^ Math.imul(Math.round(z * 16), 19349663), salt);
}

type GroundHeight = Pick<Terrain, 'height'>;

/** H: height of a trunk's first ring below its origin g (m, negative): at least 0.5 m down, and 0.3 m under the
 * lowest ground sampled around the base at 1.5 girths, so a trunk on a slope never shows its bottom ring. */
export function trunkBottom(terrain: GroundHeight, x: number, z: number, g: number, girth: number) {
  let floor = g;
  for (let k = 0; k < 8; k++) {
    const a = k * Math.PI / 4;
    floor = Math.min(floor, terrain.height(x + Math.cos(a) * girth * 1.5, z + Math.sin(a) * girth * 1.5));
  }
  return Math.max(-2, Math.min(-0.5, floor - g - 0.3));
}

/** H: a shear in a buttress fin's own plane (local y += s·x) that carries its toe from the trunk's origin height to
 * the sampled ground under the toe, so roots follow the slope instead of floating over it or ending in a cut. The
 * vertical edge at the trunk stays where it was. */
export function toeShear(terrain: GroundHeight, bx: number, bz: number, angle: number, reach: number, g: number, tall: number, out = new THREE.Matrix4()) {
  const drop = THREE.MathUtils.clamp(terrain.height(bx + Math.cos(angle) * reach, bz + Math.sin(angle) * reach) - g, -1.2, 1.2);
  return out.set(1, 0, 0, 0, drop / tall, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
}

// Indexed rings store two RGBA texels per vertex (position/U, normal/V).
// Only the vertex stage reads this immutable window-local buffer. aCrown
// is the culler's shared depth tag stream, here a base vertex offset.
export const SWEEP_WIDTH = 1024;
// Attributes and indices differ between colour, inner and sparse shadow twins.
// Keep their common immutable source independent of material replacement.
export interface SweepDescriptor {
  readonly texture: THREE.DataTexture;
  readonly stride: number;
  readonly sides: number;
  readonly bounds: THREE.Sphere;
  readonly reduced: THREE.BufferAttribute;
}
const sweeps = new WeakMap<THREE.BufferGeometry, SweepDescriptor>();
export function sweepDescriptor(geometry: THREE.BufferGeometry) { return sweeps.get(geometry); }

function sweepIndices(sides: number, rings: number[], stride: number) {
  const indices: number[] = [];
  for (let j = 1; j < rings.length; j++) for (let i = 0; i < sides; i += stride) {
    const a = rings[j-1]*(sides+1)+i, b = rings[j]*(sides+1)+i;
    indices.push(a,b,a+stride,a+stride,b,b+stride);
  }
  return indices;
}

function bakeSweep(sweep: Sweep, sides: number, data: Float32Array, first: number, matrix: THREE.Matrix4) {
  const { rings, bole } = sweep, row = sides+1;
  const origin = rings[0].centre.clone().lerp(rings[rings.length-1].centre,0.5);
  const axis = new THREE.Vector3(0,1,0), next = new THREE.Vector3(), rotation = new THREE.Quaternion();
  const side = new THREE.Vector3(1,0,0), binormal = new THREE.Vector3(0,0,1);
  const v = new THREE.Vector3(), section = new THREE.Vector4();
  // Retain the same woodRadius samples for grips, including the seam.
  const radii = bole ? new Float32Array(rings.length*row) : undefined;
  const wraps = barkWraps(bole?.girth ?? rings[1].radius);
  let bound = 0, arc = 0;
  for (let j = 0; j < rings.length; j++) {
    const ring = rings[j], p = ring.centre;
    if (j) arc += p.distanceTo(rings[j-1].centre);
    if (!bole) {
      next.subVectors(rings[Math.min(rings.length-1,j+1)].centre,rings[Math.max(0,j-1)].centre);
      if (next.lengthSq() > 1e-12) {
        rotation.setFromUnitVectors(axis,next.normalize());
        side.applyQuaternion(rotation); binormal.applyQuaternion(rotation);
        axis.copy(next);
      }
    }
    for (let i = 0; i <= sides; i++) {
      const angle = i%sides*2*Math.PI/sides;
      const radius = bole ? boleAt(bole,p.y,angle,section).w : ring.radius;
      if (radii) radii[j*row+i] = radius;
      v.subVectors(p,origin).addScaledVector(side,Math.cos(angle)*radius).addScaledVector(binormal,Math.sin(angle)*radius);
      bound = Math.max(bound,v.lengthSq());
      const o = (first+j*row+i)*8;
      v.toArray(data,o); data[o+3] = wraps*i/sides; data[o+7] = arc*0.32;
    }
  }
  if (bole && radii) bole.surface = { heights: rings.map(r => r.centre.y), radii, sides };
  bound = Math.sqrt(bound) || 1;
  matrix.makeScale(bound,bound,bound).setPosition(origin);
  const axial = new THREE.Vector3(), around = new THREE.Vector3();
  for (let j = 0; j < rings.length; j++) for (let i = 0; i <= sides; i++) {
    const k = first+j*row, o = (k+i)*8;
    axial.fromArray(data,o+(j+1 < rings.length ? row*8 : 0)).sub(v.fromArray(data,o-(j ? row*8 : 0)));
    around.fromArray(data,(k+(i+1)%sides)*8).sub(v.fromArray(data,(k+(i+sides-1)%sides)*8));
    axial.cross(around).normalize().toArray(data,o+4);
  }
  for (let o = first*8; o < (first+rings.length*row)*8; o += 8) {
    data[o] /= bound; data[o+1] /= bound; data[o+2] /= bound;
  }
}

function sweepMaterial<T extends THREE.MeshStandardMaterial | THREE.MeshDepthMaterial>(base: T, texture: THREE.DataTexture): T {
  const mat = base.clone() as T;
  surfaceOptions.set(mat, surfaceOptions.get(base) ?? {});
  mat.customProgramCacheKey = () => base.customProgramCacheKey()+':sweep';
  mat.onBeforeCompile = (shader,renderer) => {
    base.onBeforeCompile(shader,renderer);
    shader.uniforms.uSweep = { value: texture };
    shader.vertexShader = 'attribute float aCrown; uniform highp sampler2D uSweep;\n'+shader.vertexShader
      .replace('void main() {', `
        void main() {
          int k = int(aCrown)+gl_VertexID;
          ivec2 q = ivec2((k % ${SWEEP_WIDTH})*2,k / ${SWEEP_WIDTH});
          vec4 sweepP = texelFetch(uSweep,q,0);
          vec4 sweepN = texelFetch(uSweep,q+ivec2(1,0),0);`)
      .replace('#include <begin_vertex>', 'vec3 transformed = sweepP.xyz;')
      .replace('#include <beginnormal_vertex>', 'vec3 objectNormal = sweepN.xyz;')
      .replace('#include <uv_vertex>', `
        #include <uv_vertex>
        #ifdef USE_MAP
          vMapUv = vec2(sweepP.w,sweepN.w);
        #endif`);
  };
  return mat;
}

function branchIndex(treeId: number, seed: number, count: number) {
  const h = Math.abs(Math.sin(seed * 12.9898 + treeId * 78.233) * 43758.5453) % 1;
  return Math.floor(h * count) % count;
}

function branchFraction(treeId: number, seed: number) {
  const h2 = Math.abs(Math.sin(seed * 39.3468 + treeId * 11.135) * 24634.6345) % 1;
  return 0.45 + h2 * 0.4;
}

export function selectedBranch(list: readonly Limb[] | undefined, treeId: number, seed: number,
  out: THREE.Vector3, outAxisRadius?: THREE.Vector4, outCenter?: THREE.Vector3): boolean {
  if (!list?.length || !Number.isFinite(seed) || !Number.isFinite(treeId)) return false;
  const limb = list[branchIndex(treeId, seed, list.length)];
  const t = branchFraction(treeId, seed);
  out.copy(limb.a).lerp(limb.b, t);
  outCenter?.copy(out);
  out.y += limb.r + 0.04;
  if (outAxisRadius) {
    const dx = limb.b.x - limb.a.x, dy = limb.b.y - limb.a.y, dz = limb.b.z - limb.a.z;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (len > 0 && Number.isFinite(len) && Number.isFinite(limb.r))
      outAxisRadius.set(dx / len, dy / len, dz / len, woodRadius(limb.r,t));
    else outAxisRadius.set(0, 0, 0, 0);
  }
  return true;
}

export function crownTag(slot: number, radius: number) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= FADE_CAPACITY || !(radius > 0 && Number.isFinite(radius)))
    throw new RangeError('Invalid crown slot or radius');
  const q = Math.min(4094, Math.max(1, Math.round(4095 * radius / (4 + radius))));
  return -(4096 * slot + q);
}

export interface Vegetation extends WoodQueries, DynamicsQueries {
  readonly contacts: ContactStamp;
  beginDynamics(serial: number, x: number, z: number, rate: number, reset: boolean): void;
  canopy: THREE.Group; group: THREE.Group;
  treeAnchor(treeId: number, out: THREE.Vector3): boolean;
  /** A point on top of one of the tree's crown limbs; seed (e.g. chimp id) picks the limb and spot. */
  branchAnchor(treeId: number, seed: number, out: THREE.Vector3, outAxisRadius?: THREE.Vector4, outCenter?: THREE.Vector3): boolean;
  updateFeeding(world: World, source: FeedSource | null, focus: THREE.Vector3, dt: number, reducedMotion: boolean): void;
  /** Axis at y and bark radius in out.w. Angle runs from +X toward +Z.
   * With no angle, prefer a posed grip, then a lone climber, then +X. */
  trunkAt(treeId: number, y: number, out: THREE.Vector4, angle?: number): boolean;
  /** Stage W11: the point on the axis of the tree's crown limbs nearest (x, y, z), with that limb's radius there in
   * out.w. False for a tree this forest does not draw, or one with no limbs. */
  limbNear(treeId: number, x: number, y: number, z: number, out: THREE.Vector4): boolean;
  /** Stage W11: the colour the tree's limbs read as (linear RGB), for a prop drawn as one of them. False for a tree
   * this forest does not draw. */
  barkColor(treeId: number, out: THREE.Color): boolean;
  /** Crown lobes (x, y, z, radius, vertical flattening) of every tree, for camera obstruction tests. */
  lobes: Float32Array;
  /** Every rendered trunk as (x, z, base radius, crown-base height), for camera collision and occlusion. */
  trunkList: Float32Array;
  /** Keep-clear object slot of each trunkList entry (occluders.ts). */
  trunkObj: Int32Array;
  /** Same trunk anchor used by the 3D wind shader, keyed by keep-clear slot. */
  readonly windAnchor?: (slot: number) => TreeWindAnchor | undefined;
  /** Keep-clear object slot of a simulated tree, or −1. */
  objOfTree(treeId: number): number;
  /** Ground gap points under crowns where light shafts can land. */
  shaftSites: THREE.Vector3[];
  update(world: World, quality: Quality, daylight?: number, perspective?: boolean, fruit?: FruitView): void;
  setQuality(quality: Quality): void;
  /** E: true while the far orthographic view hides the understory and lianas (entered at ORTHO_FAR_ENTER m of frame
   * height, left below ORTHO_FAR_EXIT), as of the last update. The scene can key bloom suppression to the same state. */
  isOrthoFar(): boolean;
  /** Cull probe: submitted triangles per pass (k) and every source instance per kind. */
  cullStats(): ReturnType<Culler['stats']>;
  cullSources(): Record<string, { count: number; casts: boolean; matrices: Float32Array }>;
  /** Stage W7 probe: cluster slots built, clusters drawn, trees with a crown tint, and how often the crop texels and the cluster buffers were re-sent. */
  fruitStats(): { trees: number; slots: number; drawn: number; tinted: number; texelUploads: number; repacks: number };
}

/** Stage W7 (fruit you can see): what the fruit layer needs from the view each frame. One object, reused by the scene. */
export interface FruitView {
  camera: THREE.Camera;
  /** Viewport height, CSS px. */
  viewH: number;
  /** The Food layer: crown tint and the clusters' minimum on-screen size (the clusters themselves always draw). */
  on: boolean;
}

/** Near-field understory tile and litter decals (camera-following instances; no world placement). */
interface NearField { meshes: THREE.InstancedMesh[]; litter: THREE.InstancedMesh }

/** Materials, textures and geometries shared by every tree; the field view builds one for all its windows. */
export interface VegetationKit {
  contacts: ContactStamp;
  feedOwner: object | null;
  barkDepth: THREE.MeshDepthMaterial;
  fallenGeo: THREE.BufferGeometry;
  fallenMaterial: THREE.MeshStandardMaterial;
  leafMaterial: THREE.MeshStandardMaterial; leafDepth: THREE.Material; shrubMaterial: THREE.MeshStandardMaterial;
  plantMaterial: THREE.MeshStandardMaterial; barkMaterial: THREE.MeshStandardMaterial; fruitMaterial: THREE.MeshStandardMaterial;
  lianaMaterial: THREE.MeshStandardMaterial; nearMaterial: THREE.MeshStandardMaterial; litterMaterial: THREE.MeshStandardMaterial;
  fruitGlow: { value: number }; fruitScale: { value: number };
  /** Stage W7: clusters' minimum on-screen size (metres per px in the strategy view, metres per px per metre of depth in perspective, px, largest scale). */
  fruitMin: { value: THREE.Vector4 };
  /** Stage W7 crown tint: one RGBA8 texel per keep-clear object slot (the leaf shader's aObj): the species' fruit colour and the tint amount; its 0..1 strength (the Food layer). */
  cropData: Uint8Array; cropTexture: THREE.DataTexture; fruitTint: { value: number };
  /** Whose slots cropData holds (a field window's vegetation claims it on its first update after the swap). */
  cropOwner: object | null;
  trunkGeometry: THREE.BufferGeometry; limbGeometry: THREE.BufferGeometry; finGeometry: THREE.BufferGeometry;
  /** G: secondary forks, six sides tapering to TWIG_TIP of the base radius (12 triangles; a limb cylinder has 16). */
  twigGeometry: THREE.BufferGeometry;
  crownGeometries: THREE.BufferGeometry[]; shrubGeometry: THREE.BufferGeometry; frond: THREE.BufferGeometry; herb: THREE.BufferGeometry;
  fruitGeo: THREE.BufferGeometry; litterGeo: THREE.BufferGeometry;
  /** H: world-placed dead-leaf decals at trunk bases (the litter's quad and atlas region, without the near-field tile). */
  rootLitterGeo: THREE.BufferGeometry; rootLitterMaterial: THREE.MeshStandardMaterial;
  /** Field view only: the near-field tile and litter, built once (add `near.meshes` and `near.litter` to the scene). */
  near: NearField | null;
  /** E: the far-orthographic latch. Lives on the kit so a field window swap keeps the state of the outgoing window;
   * only the active vegetation's update advances it. */
  orthoFar: boolean;
}
/** Field-view window inputs (C5b). */
export interface FieldVegetation {
  /** Simulated trees within reach of the window centre (world objects, read only). */
  trees: Tree[];
  seed: number;
}
export interface VegetationOptions {
  sweptWood?: boolean;
  origin?: [number, number];
  field?: FieldVegetation;
  kit?: VegetationKit;
}

export function createVegetationKit(seed: number, uniforms: SharedUniforms, owner: Owner, fieldNear = false): VegetationKit {
  const atlas = owner.own(createLeafAtlas(seed + 11));
  const { specularAA } = uniforms.uBiome.effects;
  const leafDetail = owner.own(createLeafDetail(seed + 11, specularAA));
  const wood = createBarkTextures(seed + 13, specularAA);
  const bark = owner.own(wood.albedo), barkNormal = owner.own(wood.normal);
  return vegetationFromTextures(seed, uniforms, owner, fieldNear, { atlas, leafDetail, bark, barkNormal });
}

export function vegetationFromTextures(seed: number, uniforms: SharedUniforms, owner: Owner, fieldNear: boolean,
  { atlas, leafDetail, bark, barkNormal }: Record<'atlas' | 'leafDetail' | 'bark' | 'barkNormal', THREE.Texture>): VegetationKit {

  // --- Materials (shared across every tree).
  const leafMaterial = owner.own(new THREE.MeshStandardMaterial({ map: atlas, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.72, metalness: 0, alphaToCoverage: true }));
  patchMaterial(leafMaterial, uniforms, { wind: 'crown', leafDetail, feed: true, fade: 'crown', wet: 0.7, cloud: true, foliage: true, territory: true });
  const leafDepth = owner.own(foliageDepthMaterial(atlas, uniforms, { wind: 'crown', feed: true }));
  leafDepth.colorWrite = false;   // PCF maps sample the depth texture; the packed colour is never read
  // Stage W7 crown tint (STYLIZATION: real crowns do not change colour with their crop). Each food tree's crop reaches
  // the leaf shader through the per-object slot it already reads (aObj, the keep-clear fade's index): a second 64 × 64
  // RGBA8 texture on the same slots (the fade texel's four channels are all taken) carries the species' fruit colour and
  // a tint amount (fruit.ts crownTint). One texel fetch per leaf vertex; no draw call, pass or target is added.
  const cropData = new Uint8Array(FADE_CAPACITY * 4);
  const cropTexture = owner.own(new THREE.DataTexture(cropData, FADE_WIDTH, FADE_CAPACITY / FADE_WIDTH, THREE.RGBAFormat));
  cropTexture.colorSpace = THREE.SRGBColorSpace;   // fruit colours are stored as sRGB bytes; the shader reads linear
  cropTexture.magFilter = cropTexture.minFilter = THREE.NearestFilter;
  cropTexture.generateMipmaps = false;
  cropTexture.needsUpdate = true;
  const fruitTint = new ScalarUniform(1);
  surfaceOptions.set(leafMaterial, { ...surfaceOptions.get(leafMaterial), crop: { map: cropTexture, strength: fruitTint } });
  leafMaterial.onBeforeCompile = ((base) => (shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) => {
    base.call(leafMaterial, shader, renderer);
    shader.uniforms.uCrop = { value: cropTexture };
    shader.uniforms.uFruitTint = fruitTint;
    // Per clump, so a tint never swims: a share of a fruiting crown's clumps (a tenth at a trace to 64% at a full crop,
    // picked by a hash of the clump's place) turn most of the way to the fruit colour, the rest only a little, so the
    // crown stays a living green one with masses of fruit colour in it; the upper, sun-side clumps of each lobe shift
    // more than the ones underneath.
    shader.vertexShader = 'uniform sampler2D uCrop; uniform float uFruitTint; varying vec4 vFruitTint;\n' + shader.vertexShader.replace('vec4 mvPosition = viewMatrix * envWorld;', /* glsl */`
      vFruitTint = vec4( 0.0 );
      #if defined( ENV_FADE ) && defined( USE_INSTANCING )
      if ( uFruitTint > 0.001 ) {
        float fruitO = aObj - step( ${LIMB_FLAG}.0, aObj ) * ${LIMB_FLAG}.0;
        vec4 fruitT = texelFetch( uCrop, ivec2( int( mod( fruitO, ${FADE_WIDTH}.0 ) ), int( fruitO / ${FADE_WIDTH}.0 ) ), 0 );
        if ( fruitT.a > 0.0 ) {
          vec3 fruitC = instanceMatrix[ 3 ].xyz;
          float fruitH = fract( sin( dot( fruitC, vec3( 91.7, 37.3, 53.1 ) ) ) * 43758.5453 );
          float fruitUp = smoothstep( - 0.5, 0.3, ( fruitC.y - aCrown.y ) / max( envRadius, 0.1 ) );
          float fruitSel = step( fruitH, 0.04 + 0.6 * fruitT.a );
          float fruitK = mix( 0.2 * fruitT.a, mix( 0.55, 0.86, fruitT.a ), fruitSel ) * mix( 0.6, 1.0, fruitUp );
          vFruitTint = vec4( fruitT.rgb, fruitK * uFruitTint );
        }
      }
      #endif
      vec4 mvPosition = viewMatrix * envWorld;`);
    // The leaf keeps its own light and dark (the card's texture and the clump's shade) and takes the fruit's hue at a
    // luminance half way (geometric mean) between its own and the tint colour's: a dark fruit (purple drupes, brown
    // pods) darkens its crown a little instead of turning it neon.
    shader.fragmentShader = 'varying vec4 vFruitTint;\n' + shader.fragmentShader.replace('#include <color_fragment>', /* glsl */`#include <color_fragment>
      if ( vFruitTint.a > 0.001 ) {
        const vec3 fruitLw = vec3( 0.2126, 0.7152, 0.0722 );
        float fruitL = max( dot( vFruitTint.rgb, fruitLw ), 0.02 );
        diffuseColor.rgb = mix( diffuseColor.rgb, vFruitTint.rgb * sqrt( dot( diffuseColor.rgb, fruitLw ) / fruitL ), vFruitTint.a );
      }`);
  })(leafMaterial.onBeforeCompile);
  { const baseKey = leafMaterial.customProgramCacheKey; leafMaterial.customProgramCacheKey = () => baseKey.call(leafMaterial) + ':w7-fruit-tint:v2'; }
  const shrubMaterial = owner.own(new THREE.MeshStandardMaterial({ map: atlas, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.7, alphaToCoverage: true }));
  // Perspective views drop the understory with distance (cells beyond; the last 8 m shrink): sub-pixel beyond ~45 m.
  patchMaterial(shrubMaterial, uniforms, { wind: 'crown', leafDetail, keep: 0.5, far: SHRUB_FAR, wet: 0.85, cloud: true, foliage: true, forestAO: true });
  const plantMaterial = owner.own(new THREE.MeshStandardMaterial({ map: atlas, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.66, alphaToCoverage: true }));
  patchMaterial(plantMaterial, uniforms, { wind: 'plant', plantProfile: true, plantHeight: 1, keep: 0.8, far: PLANT_FAR, wet: 0.85, cloud: true, forestAO: true, a2c: true, bend: true });
  const barkDepth = owner.own(new THREE.MeshDepthMaterial({ map: bark }));
  barkDepth.colorWrite = false;
  const barkMaterial = owner.own(new THREE.MeshStandardMaterial({ color: '#ffffff', map: bark, normalMap: barkNormal, roughness: 0.93 }));
  // Alpha-to-coverage antialiases the keep-clear dissolve edge (MSAA resolves it).
  barkMaterial.alphaToCoverage = true;
  patchMaterial(barkMaterial, uniforms, { fade: 'wood', wet: 1, cloud: true, moss: BARK_MOSS_SHARE, bark: true, forestAO: true });
  const fruitMaterial = owner.own(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.45, emissive: '#ffffff', emissiveIntensity: 0.0 }));
  fruitMaterial.alphaToCoverage = true;
  patchMaterial(fruitMaterial, uniforms, { fade: 'shrink', wet: 0.5, cloud: true });
  // Fruit gently self-lit so ripe crops stay legible from the strategy camera; the glow fades at night.
  const fruitGlow = new ScalarUniform(0.2);
  const fruitScale = new ScalarUniform(1);
  const fruitMin = { value: new THREE.Vector4(0, 0, 0, 1) };
  surfaceOptions.set(fruitMaterial, { ...surfaceOptions.get(fruitMaterial), fruit: { glow: fruitGlow, scale: fruitScale, min: fruitMin } });
  fruitMaterial.onBeforeCompile = ((base) => (shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) => {
    base.call(fruitMaterial, shader, renderer);
    shader.uniforms.uFruitGlow = fruitGlow;
    shader.uniforms.uFruitScale = fruitScale;
    shader.uniforms.uFruitMin = fruitMin;
    // Fruit reads at strategy scale; in perspective views it shrinks toward life size around each cluster's origin.
    // Stage W7 (STYLIZATION, as party markers keep a screen size): a cluster is never drawn smaller on screen than
    // uFruitMin.z px (fruit.ts clusterScale is the same arithmetic, under test), up to the scale uFruitMin.w.
    shader.vertexShader = 'uniform float uFruitScale; uniform vec4 uFruitMin;\n' + shader.vertexShader.replace('#include <begin_vertex>', /* glsl */`#include <begin_vertex>
      {
        float fruitS = uFruitScale;
        #ifdef USE_INSTANCING
          vec4 fruitC = modelViewMatrix * vec4( instanceMatrix[ 3 ].xyz, 1.0 );
          float fruitPx = uFruitMin.x + uFruitMin.y * max( - fruitC.z, 0.0 );
          float fruitR = ${CLUSTER_RADIUS.toFixed(3)} * length( instanceMatrix[ 0 ].xyz );
          fruitS = max( fruitS, min( uFruitMin.w, uFruitMin.z * fruitPx / max( fruitR, 1e-4 ) ) );
        #endif
        #ifdef USE_INSTANCING
          // A: each cluster shrinks unevenly on its three axes (86-100%), so neighbouring clusters differ in size and
          // spacing inside the same bound. A hash of the instance's place, so nothing swims.
          float fruitV = fract( sin( dot( instanceMatrix[ 3 ].xyz, vec3( 12.9898, 78.233, 37.719 ) ) ) * 43758.5453 );
          transformed *= 0.86 + 0.14 * vec3( fruitV, fract( fruitV * 7.13 ), fract( fruitV * 3.71 ) );
        #endif
        transformed *= fruitS;
      }`);
    // A: the underside of each fruit darkens (contact between fruits, shade under the cluster) and the glow follows
    // the shaded colour, so a cluster beside a foot reads as round fruit instead of a flat self-lit icon. Tops, which
    // the strategy camera sees, keep their full colour.
    shader.fragmentShader = 'uniform float uFruitGlow;\n' + shader.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
      diffuseColor.rgb *= 0.62 + 0.38 * smoothstep( -0.75, 0.55, vEnvNormal.y );
      totalEmissiveRadiance += diffuseColor.rgb * uFruitGlow;`);
  })(fruitMaterial.onBeforeCompile);
  const clusterKey = fruitMaterial.customProgramCacheKey;
  fruitMaterial.customProgramCacheKey = () => clusterKey.call(fruitMaterial) + ':w7-cluster-v3';
  const fallenGeo = owner.own(new THREE.IcosahedronGeometry(1, 0));
  const fallenMaterial = owner.own(new THREE.MeshStandardMaterial({ roughness: 0.65 }));
  patchMaterial(fallenMaterial, uniforms, { cloud: true, wet: 0.5, forestAO: true });
  const fallenKey = fallenMaterial.customProgramCacheKey;
  fallenMaterial.customProgramCacheKey = () => fallenKey.call(fallenMaterial) + ':fallen-v1';
  // Merged vines carry their own length UVs and have no instance tint or bark normal map.
  const lianaMaterial = owner.own(new THREE.MeshStandardMaterial({
    map: bark, color: new THREE.Color(1,0.94,0.81), roughness: 0.93, alphaToCoverage: true,
  }));
  patchMaterial(lianaMaterial, uniforms, { fade: 'wood', wet: 1, cloud: true, moss: 0.35, forestAO: true });
  const nearMaterial = owner.own(new THREE.MeshStandardMaterial({ map: atlas, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 0.66, alphaToCoverage: true }));
  patchMaterial(nearMaterial, uniforms, { wind: 'plant', plantProfile: true, plantHeight: 1, keep: 0.8, wet: 0.85, cloud: true, forestAO: true, a2c: true, nearField: true, bend: true });
  const litterMaterial = owner.own(new THREE.MeshStandardMaterial({ map: atlas, alphaTest: 0.5, roughness: 0.9, alphaToCoverage: true }));
  patchMaterial(litterMaterial, uniforms, { wet: 0.9, cloud: true, forestAO: true, a2c: true, nearField: true, drape: true });
  // H: the same leaf sprays fixed in the world at trunk bases (no tile, no drape: each quad is tilted to the ground).
  const rootLitterMaterial = owner.own(new THREE.MeshStandardMaterial({ map: atlas, alphaTest: 0.5, roughness: 0.9, alphaToCoverage: true }));
  patchMaterial(rootLitterMaterial, uniforms, { wet: 0.9, cloud: true, forestAO: true, a2c: true });

  // --- Geometries.
  // Straight wood, forks and aerial roots. The swept batches keep these
  // circumferential counts while moving rings toward the foot and knee.
  const trunkGeometry = owner.own(new THREE.CylinderGeometry(0.7, 1, 1, 20, 3, true));
  trunkGeometry.translate(0, 0.5, 0);
  const limbGeometry = owner.own(new THREE.CylinderGeometry(0.55, 1, 1, 8, 1, true));
  limbGeometry.translate(0, 0.5, 0);
  const finGeometry = owner.own(buttressGeometry());
  const twigGeometry = owner.own(new THREE.CylinderGeometry(TWIG_TIP, 1, 1, 6, 1, true));
  twigGeometry.translate(0, 0.5, 0);
  const crownGeometries = [owner.own(clumpGeometry(0, seed + 1)), owner.own(clumpGeometry(1, seed + 2, 5, shootHull(atlas)))];
  const shrubGeometry = owner.own(clumpGeometry(1, seed + 5, 4));
  const frond = owner.own(frondGeometry());
  const herb = owner.own(herbGeometry());
  const fruitGeo = owner.own(fruitGeometry());
  const litterGeo = owner.own(litterQuad());
  const rootLitterGeo = owner.own(litterQuad());
  const kit: VegetationKit = { contacts: owner.own(new ContactStamp(uniforms)), feedOwner: null, barkDepth, fallenGeo, fallenMaterial, leafMaterial, leafDepth, shrubMaterial, plantMaterial, barkMaterial, fruitMaterial, lianaMaterial, nearMaterial, litterMaterial,
    fruitGlow, fruitScale, fruitMin, cropData, cropTexture, fruitTint, cropOwner: null, trunkGeometry, limbGeometry, finGeometry, twigGeometry, crownGeometries, shrubGeometry, frond, herb, fruitGeo, litterGeo, rootLitterGeo, rootLitterMaterial, near: null, orthoFar: false };
  if (fieldNear) kit.near = createNearField(kit, rng(seed * 17 + 911), owner);
  return kit;
}

/** A flat leaf-spray decal: the lower right lateral of the broad shoot, canvas x=268…436, y=252…420. */
function litterQuad() {
  const quad = new THREE.PlaneGeometry(1, 1);
  quad.rotateX(-Math.PI / 2);
  const uv = quad.getAttribute('uv');
  for (let k = 0; k < uv.count; k++) uv.setXY(k, (268 + uv.getX(k) * 168) / 1024, (604 + uv.getY(k) * 168) / 1024);
  return quad;
}

/** Near-field understory tile (herbs, fern clumps) and litter decals: world-fixed lattice cells re-placed in the shader. */
function createNearField(kit: VegetationKit, random: () => number, owner: Owner): NearField {
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  // Near-field understory: a camera-following tile of herbs and fern clumps for perspective views only.
  const meshes: THREE.InstancedMesh[] = [];
  for (const [geometry, count, scaleMin, scaleMax] of [[kit.herb, 5200, 0.25, 0.75], [kit.frond, 4200, 0.35, 0.8]] as const) {
    const geo = owner.own(geometry.clone());
    const seeds = new Float32Array(count * 4);
    const mesh = new THREE.InstancedMesh(geo, kit.nearMaterial, count);
    for (let i = 0; i < count; i++) {
      seeds.set([random(), random(), random(), random()], i * 4);
      dummy.position.set(0, 0, 0);
      dummy.rotation.set(geometry === kit.frond ? -0.2 - random() * 0.35 : (random() - 0.5) * 0.25, random() * Math.PI * 2, 0, 'YXZ');
      dummy.scale.setScalar(scaleMin + random() * (scaleMax - scaleMin));
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      // C: olive (hue 0.21-0.29, saturation 0.3-0.5 before). Same draws, so the tile keeps its layout.
      color.setHSL(0.19 + random() * 0.07, 0.27 + random() * 0.16, 0.3 + random() * 0.13, THREE.SRGBColorSpace);
      mesh.setColorAt(i, color);
    }
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;
    mesh.name = 'near-understory';
    mesh.userData.total = count;
    mesh.visible = false;
    meshes.push(mesh);
  }

  // Litter decals (G5 D10, visual-plan D7): fallen leaf sprays lying on the floor of the near-field tile, draped on the
  // terrain per vertex, in dead-leaf browns. 'high' only (the tile drops them at other tiers via setQuality).
  // H moved a share of the old 3000 sprays to the trunk bases (root-litter, drawn within PLANT_FAR in perspective).
  const LITTER = NEAR_LITTER;
  const litter = new THREE.InstancedMesh(kit.litterGeo, kit.litterMaterial, LITTER);
  const litterSeeds = new Float32Array(LITTER * 4);
  for (let i = 0; i < LITTER; i++) {
    litterSeeds.set([random(), random(), 0.4 + random() * 0.6, random()], i * 4);
    dummy.position.set(0, 0, 0);
    dummy.rotation.set(0, random() * Math.PI * 2, 0);
    dummy.scale.setScalar(0.21 + random() * 0.24);
    dummy.updateMatrix();
    litter.setMatrixAt(i, dummy.matrix);
    color.setHSL(0.065 + random() * 0.045, 0.26 + random() * 0.14, 0.3 + random() * 0.13, THREE.SRGBColorSpace);
    litter.setColorAt(i, color);
  }
  kit.litterGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(litterSeeds, 4));
  litter.frustumCulled = false; litter.receiveShadow = true; litter.visible = false;
  litter.name = 'near-litter'; litter.userData.total = LITTER;
  for (const mesh of meshes) mesh.renderOrder = 1;
  litter.renderOrder = 1;
  return { meshes, litter };
}

export function createVegetation(world: World, terrain: Terrain, uniforms: SharedUniforms, owner: Owner, occluders: OccluderTable, culler: Culler, opts: VegetationOptions = {}): Vegetation {
  return runSteps(vegetationSteps(world, terrain, uniforms, owner, occluders, culler, opts));
}

/** createVegetation in steps (yields between slices of work) so the field view can build a window across frames. */
export function* vegetationSteps(world: World, terrain: Terrain, uniforms: SharedUniforms, owner: Owner, occluders: OccluderTable, culler: Culler, opts: VegetationOptions = {}): Generator<void, Vegetation, void> {
  const field = opts.field ?? null;
  const [ox, oz] = opts.origin ?? [0, 0];
  const random = rng(world.seed * 17 + 3);
  const noise = simplex2d.create(world.seed + 211);
  const group = new THREE.Group(); group.name = 'vegetation';
  const canopy = new THREE.Group(); canopy.name = 'canopy';
  group.add(canopy);

  const kit = opts.kit ?? createVegetationKit(world.seed, uniforms, owner);
  const { leafMaterial, leafDepth, shrubMaterial, plantMaterial, barkMaterial, fruitMaterial, fruitGlow, fruitScale } = kit;
  const { trunkGeometry, limbGeometry, finGeometry, crownGeometries, shrubGeometry, frond, herb, fruitGeo } = kit;

  // --- Scratch collections, flushed into InstancedMeshes at the end.
  type Tag = [number, number, number, number];
  type Inst = { m: THREE.Matrix4; c: THREE.Color; crown?: Tag; obj?: number; barkUv?: [number, number] };
  // Keep-clear object slot carried by every part of the tree being built (limbs add LIMB_FLAG: they follow the crown).
  let treeObj = -1;
  const trunkObjs: number[] = [];
  const treeWindAnchors = new Map<number,TreeWindAnchor>();
  let treeWindReach = 0;
  const objByTree = new Map<number, number>();
  const allLobes: number[] = [];
  const allTrunks: number[] = [];
  const limbsByTree = new Map<number, Limb[]>();
  // Two tapers and the seeded root profile for each simulated tree.
  const trunkByTree = new Map<number, Bole>();
  const effects = uniforms.uBiome.effects;
  const sweepWood = opts.sweptWood ?? effects.wood;
  const boles: Sweep[] = [], knees: Sweep[] = [];
  const segments = new Map<number, Limb[]>();
  const trunks: Inst[] = []; const limbs: Inst[] = []; const fins: Inst[] = []; const twigs: Inst[] = [];
  const crowns: Inst[][] = [[], []]; const shrubs: Inst[] = []; const fronds: Inst[] = []; const herbs: Inst[] = [];
  const dummy = new THREE.Object3D();
  const up = new THREE.Vector3(0, 1, 0);
  const dir = new THREE.Vector3(), limb = new THREE.Vector3();
  const color = new THREE.Color();
  const anchors = new Map<number, THREE.Vector3>();
  const shaftSites: THREE.Vector3[] = [];
  const lianaCurves: { curve: THREE.Curve<THREE.Vector3>; radius: number; obj: number }[] = [];
  interface FruitSlot { m: THREE.Matrix4; obj: number; }
  const fruitSlots: FruitSlot[] = [];
  // level, size and tint: what is drawn now (clusters shown, their size step, the crown tint byte); −1 before the first update.
  const fruitTrees: { tree: Tree; start: number; count: number; level: number; size: number; tint: number; obj: number; rgb: number[]; cells: number[] }[] = [];
  const fruitColors: THREE.Color[] = [];
  // G: leaf shoots at fork tips, flushed into the tree's leaf set once its base colour is drawn.
  const terminals: { m: THREE.Matrix4; x: number; z: number; lobe: Lobe }[] = [];
  // H: dead-leaf decals around trunk bases.
  const rootLitters: Inst[] = [];
  const twigDir = new THREE.Vector3(), twigSide = new THREE.Vector3(), twigOut = new THREE.Vector3();
  const litterUp = new THREE.Vector3(), litterSpin = new THREE.Quaternion(), litterColor = new THREE.Color();
  // The random stream buildTree draws from: the shared sequence on the compressed map, a per-tree stream in field windows.
  let rand = random;

  const cylinder = (list: Inst[], ax: number, ay: number, az: number, bx: number, by: number, bz: number, radius: number, tint: THREE.Color, obj = treeObj, basalRadius = radius, phase = 0) => {
    dir.set(bx - ax, by - ay, bz - az);
    const length = dir.length();
    dummy.position.set(ax, ay, az);
    dummy.quaternion.setFromUnitVectors(up, dir.normalize());
    dummy.scale.set(radius, length, radius);
    dummy.updateMatrix();
    list.push({ m: dummy.matrix.clone(), c: tint.clone(), obj, barkUv: [barkWraps(basalRadius), phase] });
    return length;
  };

  // G: a secondary fork is one tapered twig (TWIG_TIP of its base radius at the end) instead of a limb cylinder cut
  // off at 0.55 r, reaching a little past the old tip and lifting toward the light. With `shoot`, about half the
  // lobes also get a smaller leaf clump offset from the twig's end. Hashes only: `rand` is untouched.
  function forkTerminal(lobe: Lobe, ly: number, fx: number, fy: number, fz: number, r: number, tint: THREE.Color, obj: number, shoot: boolean) {
    const h = placeHash(fx, fz, 3);
    const tx = lobe.x + (fx - lobe.x) * 1.1, tz = lobe.z + (fz - lobe.z) * 1.1;
    const ty = fy + Math.hypot(fx - lobe.x, fz - lobe.z) * (0.05 + 0.08 * h);
    const len = cylinder(twigs, lobe.x, ly, lobe.z, tx, ty, tz, r, tint, obj);
    if (!shoot || h >= 0.5) return;
    twigDir.set(tx - lobe.x, ty - ly, tz - lobe.z).divideScalar(len || 1);
    twigSide.crossVectors(twigDir, up);
    if (twigSide.lengthSq() < 1e-6) twigSide.set(1, 0, 0);
    twigSide.normalize();
    const cs = THREE.MathUtils.clamp(lobe.r * 0.72, 1.3, 3.8) * (0.42 + 0.32 * h);
    dummy.position.set(tx, ty, tz).addScaledVector(twigDir, 0.18 * cs).addScaledVector(twigSide, (h < 0.25 ? -0.22 : 0.22) * cs);
    twigOut.set(dummy.position.x - lobe.x, (dummy.position.y - lobe.y) / lobe.flat, dummy.position.z - lobe.z);
    dummy.quaternion.setFromRotationMatrix(shootFrame(twigOut, twigDir, dummy.matrix));
    dummy.scale.setScalar(cs);
    dummy.updateMatrix();
    terminals.push({ m: dummy.matrix.clone(), x: fx, z: fz, lobe });
  }

  // H: three to seven dead-leaf sprays between the root flares, tilted to the sampled ground, in the near-field
  // litter's size and colour ranges. Kept off water like the rest of the floor.
  function rootLitter(x: number, z: number, girth: number, flared: boolean) {
    if (girth < 0.26) return;
    const n = (flared ? 5 : 3) + Math.floor(placeHash(x, z, 11) * 3);
    for (let k = 0; k < n; k++) {
      const h1 = placeHash(x, z, 20 + k), h2 = placeHash(x, z, 40 + k), h3 = placeHash(x, z, 60 + k);
      const a = (k + h1 * 0.8) / n * Math.PI * 2;
      const d = girth * (1.02 + h2 * (flared ? 1.6 : 0.9));
      const px = x + Math.cos(a) * d, pz = z + Math.sin(a) * d;
      if (terrain.riverDistance(px, pz) < terrain.river.width + 0.6 || terrain.poolDistance(px, pz) < 0.35) continue;
      litterUp.set(terrain.height(px - 0.25, pz) - terrain.height(px + 0.25, pz), 0.5,
        terrain.height(px, pz - 0.25) - terrain.height(px, pz + 0.25)).normalize();
      dummy.position.set(px, terrain.height(px, pz) + 0.025, pz);
      dummy.quaternion.setFromUnitVectors(up, litterUp).multiply(litterSpin.setFromAxisAngle(up, h3 * Math.PI * 2));
      dummy.scale.setScalar(0.24 + h2 * 0.2);
      dummy.updateMatrix();
      litterColor.setHSL(0.065 + h3 * 0.045, 0.26 + h1 * 0.13, 0.28 + h2 * 0.13, THREE.SRGBColorSpace);
      rootLitters.push({ m: dummy.matrix.clone(), c: litterColor.clone() });
    }
  }

  function* buildTree(x: number, z: number, heightM: number, canopyR: number, arch: Architecture, simTree: Tree | null): Generator<void,Placed,void> {
    const g = terrain.height(x, z);
    const H = Math.max(5, heightM);
    const R = Math.max(1.8, canopyR * arch.width);
    const crownBase = g + H * (1 - arch.depth);
    const top = g + H;
    const lean = H * 0.035;
    const la = rand() * Math.PI * 2;
    const lx = Math.cos(la) * lean, lz = Math.sin(la) * lean;
    const girth = THREE.MathUtils.clamp(0.14 + H * 0.02 * arch.trunk, 0.14, 1.25);
    const branchList: Limb[] = [];
    if (simTree) limbsByTree.set(simTree.id, branchList);
    const trunkTop = new THREE.Vector3(x + lx, crownBase + (top - crownBase) * 0.25, z + lz);
    // The map carries the bark albedo. Use a relative linear multiplier
    // for species tint. Multiplying by another sRGB albedo crushed the
    // aerial roots and shaded crown limbs under Neutral.
    const pale = arch.aerial * 0.055 + (arch.trunk - 1) * 0.05;
    color.setHSL(0.065 + arch.trunk * 0.016 + rand() * 0.02, 0.09 - pale + rand() * 0.08,
      0.65 + pale + rand() * 0.23);
    const midY = g + (trunkTop.y - g) * 0.55;
    const bole: Bole = { x, z, g, lx, lz, midY, topY: trunkTop.y, girth, cr: color.r, cg: color.g, cb: color.b, fins: [] };
    if (simTree) trunkByTree.set(simTree.id, bole);
    allTrunks.push(x, z, girth, trunkTop.y);

    if (field && simTree) yield;
    // Crown lobes by form.
    const lobes: Lobe[] = [];
    const n = arch.lobes;
    const spin = rand() * Math.PI * 2;
    const depth = top - crownBase;
    for (let i = 0; i < n; i++) {
      const a = spin + i / n * Math.PI * 2 + (rand() - 0.5) * 0.5;
      let ring = 0.5, y = 0.5, lr = 0.5, flat = 0.7;
      if (arch.form === 'umbrella') { ring = 0.62; y = 0.72 + rand() * 0.1; lr = 0.42; flat = 0.42; }
      else if (arch.form === 'dome') { ring = 0.45; y = 0.45 + rand() * 0.25; lr = 0.52; flat = 0.72; }
      else if (arch.form === 'spread') { const tier = i % 2; ring = tier ? 0.6 : 0.35; y = tier ? 0.45 : 0.78; lr = 0.44; flat = 0.5; }
      else if (arch.form === 'column') { ring = 0.28; y = 0.2 + i / Math.max(1, n - 1) * 0.65; lr = 0.62 - y * 0.25; flat = 0.8; }
      else { ring = 0.22; y = 0.25 + i / Math.max(1, n - 1) * 0.55; lr = 0.6 - y * 0.2; flat = 0.9; }
      const lrM = Math.max(1.1, R * lr);
      lobes.push({ x: trunkTop.x + Math.cos(a) * R * ring, y: crownBase + depth * y, z: trunkTop.z + Math.sin(a) * R * ring, r: lrM, flat });
    }
    if (arch.form !== 'column' && arch.form !== 'narrow') lobes.push({ x: trunkTop.x, y: crownBase + depth * (arch.form === 'umbrella' ? 0.8 : 0.72), z: trunkTop.z, r: R * 0.5, flat: arch.form === 'umbrella' ? 0.42 : 0.7 });
    for (const l of lobes) allLobes.push(l.x, l.y, l.z, l.r, l.flat);
    if (field && simTree) yield;
    // Keep-clear object: trunk capsule base → crown base, crown bound from the lobes (flattened lobes count
    // part of their radius vertically).
    const lobeBound: number[] = [];
    for (const l of lobes) lobeBound.push(l.x, l.y, l.z, l.r * (0.55 + 0.45 * l.flat));
    treeObj = addObject(occluders, OBJ_TREE, x, g - 0.5, z, trunkTop.x, trunkTop.y, trunkTop.z, girth * 1.05, lobeBound);
    trunkObjs.push(treeObj);
    const windAnchor: TreeWindAnchor = [x,g,z,H];
    treeWindAnchors.set(treeObj,windAnchor);
    treeWindReach = Math.max(treeWindReach, (TREE_REACH_BASE + TREE_REACH * H) * 1.02);
    if (simTree) objByTree.set(simTree.id, treeObj);
    const flared = arch.buttress > 0 && H > 12 && (!!simTree || girth > 0.45);
    // H: on a slope the downhill ground drops below the trunk's origin; start the wood under the lowest ground around
    // the base so the bole never ends in a visible ring.
    const bottom = trunkBottom(terrain, x, z, g, girth);
    if (sweepWood && flared) boles.push(trunkSweep(bole,treeObj,color.clone(),bottom));
    else {
      const lower = cylinder(trunks, x, g + bottom, z, x + lx * 0.45, midY, z + lz * 0.45, girth, color);
      cylinder(trunks, x + lx * 0.45, midY - 0.1, z + lz * 0.45, trunkTop.x, trunkTop.y, trunkTop.z, girth * 0.7, color, treeObj, girth, lower - 0.1);
    }

    if (field && simTree) yield;
    // Limbs leave the upper bole at staggered heights, kink upward at a knee, then fork into the lobe.
    color.multiplyScalar(0.92);
    const axes = simTree && sweepWood ? [] as Limb[] : undefined;
    if (axes && simTree) segments.set(simTree.id,axes);
    for (const lobe of lobes) {
      const ly = lobe.y - lobe.r * lobe.flat * 0.4;
      const dx = lobe.x - trunkTop.x, dz = lobe.z - trunkTop.z;
      const dl = Math.hypot(dx, dz) || 1;
      const sy = THREE.MathUtils.lerp(crownBase - depth * 0.12, trunkTop.y, rand());
      const sx = trunkTop.x + dx / dl * girth * 0.4, sz = trunkTop.z + dz / dl * girth * 0.4;
      const kx = THREE.MathUtils.lerp(sx, lobe.x, 0.55), kz = THREE.MathUtils.lerp(sz, lobe.z, 0.55);
      const ky = THREE.MathUtils.lerp(sy, ly, 0.35) + depth * 0.06;
      const w = girth * (0.26 + 0.14 / Math.sqrt(n));
      const arm = { a: new THREE.Vector3(kx,ky,kz), b: new THREE.Vector3(lobe.x,ly,lobe.z), r: w*0.7, lobeRadius: lobe.r };
      branchList.push(arm);
      if (sweepWood) {
        const base = boleAt(bole,sy,0,new THREE.Vector4());
        const rings = kneeRings(new THREE.Vector3(base.x,sy,base.z),arm.a,arm.b,w);
        knees.push({ rings, obj: treeObj + LIMB_FLAG, tint: color.clone() });
        if (axes) for (let j = 1; j < rings.length; j++) {
          const prev = rings[j-1], next = rings[j];
          axes.push({ a: prev.centre, b: next.centre, r: prev.radius, endRadius: next.radius });
        }
      } else {
        const knee = cylinder(limbs, sx, sy, sz, kx, ky, kz, w, color, treeObj + LIMB_FLAG);
        cylinder(limbs, kx, ky, kz, lobe.x, ly, lobe.z, w * 0.7, color, treeObj + LIMB_FLAG, w, knee);
      }
      if (R > 4) for (let f = 0; f < 2; f++) {
        const a = rand() * Math.PI * 2;
        const fx = lobe.x + Math.cos(a) * lobe.r * 0.6, fz = lobe.z + Math.sin(a) * lobe.r * 0.6;
        const fy = lobe.y + lobe.r * lobe.flat * (0.1 + rand() * 0.3);
        forkTerminal(lobe, ly, fx, fy, fz, w * 0.35, color, treeObj + LIMB_FLAG, f === 0);
      }
    }

    if (field && simTree) yield;
    // Leaf clumps on each lobe's shell; tints vary per clump (old leaves, new flush, dappled).
    // Per-tree variation so neighbouring crowns of one species still read as individuals from above.
    // Neutral retains strong greens. Leave room for the bronze flush on the upper shell.
    const base = new THREE.Color(arch.tint).offsetHSL((rand() - 0.5) * 0.055 + 0.006, -0.11 + (rand() - 0.5) * 0.08, -0.05 + (rand() - 0.5) * 0.08);
    const leafSet = crowns[arch.leaf];
    for (const [i, lobe] of lobes.entries()) {
      limb.subVectors(branchList[i].b, branchList[i].a);
      const count = Math.round(THREE.MathUtils.clamp(lobe.r * lobe.r * 0.8, 5, 26));
      const clumpScale = THREE.MathUtils.clamp(lobe.r * 0.72, 1.3, 3.8);
      for (let k = 0; k < count; k++) {
        const theta = rand() * Math.PI * 2;
        const v = rand() * 1.6 - 0.6;           // bias toward the upper shell that the strategy camera sees
        const s = Math.sqrt(Math.max(0, 1 - v * v));
        const shell = 0.45 + Math.sqrt(rand()) * 0.5;
        dummy.position.set(lobe.x + Math.cos(theta) * s * lobe.r * shell, lobe.y + v * lobe.r * lobe.flat * shell, lobe.z + Math.sin(theta) * s * lobe.r * shell);
        dir.set(Math.cos(theta) * s, v / lobe.flat, Math.sin(theta) * s);
        dummy.quaternion.setFromRotationMatrix(shootFrame(dir, limb, dummy.matrix));
        // Bounded differences in shoot spread consume the former Euler
        // draws, preserving every subsequent tree and fruit placement.
        const spread = 0.92 + rand() * 0.16, reach = 0.92 + rand() * 0.16, depthK = 0.9 + rand() * 0.2;
        dummy.scale.set(spread, reach, depthK).multiplyScalar(clumpScale * (0.8 + rand() * 0.4));
        dummy.updateMatrix();
        color.copy(base).multiplyScalar(0.78 + rand() * 0.36);
        color.offsetHSL((rand() - 0.5) * 0.04, (rand() - 0.5) * 0.1, 0);
        if (arch.flush && v > 0.4 && rand() < 0.28) color.lerp(new THREE.Color(arch.flush), 0.65);
        else if (rand() < 0.05) color.lerp(new THREE.Color('#c9b35a'), 0.5);
        leafSet.push({ m: dummy.matrix.clone(), c: color.clone(), crown: [lobe.x, lobe.y, lobe.z, crownTag(treeObj, lobe.r * 1.1)], obj: treeObj });
      }
    }
    // G: the leaf shoot offset from each fork's tapered twig (a smaller clump, from a hash: `rand` is untouched).
    for (const t of terminals) {
      const h = placeHash(t.x, t.z, 5);
      color.copy(base).multiplyScalar(0.84 + 0.3 * h);
      leafSet.push({ m: t.m, c: color.clone(), crown: [t.lobe.x, t.lobe.y, t.lobe.z, crownTag(treeObj, t.lobe.r * 1.1)], obj: treeObj });
    }
    terminals.length = 0;

    if (field && simTree) yield;
    // Buttresses: large figs and Pterygota flare into plank roots chimps drum on.
    if (flared) {
      const fins_ = 3 + Math.floor(rand() * 3 + arch.buttress * 2);
      color.setHSL(0.08, 0.12, 0.62 + rand() * 0.18);
      const start = fins.length;
      let reachSum = 0, tallMax = 0;
      for (let i = 0; i < fins_; i++) {
        const a = i / fins_ * Math.PI * 2 + rand() * 0.6;
        const reach = girth * (2.2 + rand() * 2.4) * arch.buttress + 0.4;
        const tall = girth * (2.4 + rand() * 3) * arch.buttress + 0.6;
        if (sweepWood) bole.fins.push({ angle: a, amplitude: Math.min(girth*0.48,reach*0.13), height: Math.min(0.65,tall*0.22) });
        const bx = x + Math.cos(a) * girth * 0.55, bz = z + Math.sin(a) * girth * 0.55;
        dummy.position.set(bx, g - 0.25, bz);
        dummy.rotation.set(0, -a, 0);
        // On swept trunks the angular surface owns the vertical fin.
        // Leave only its low toe exposed outside the climbable profile.
        const finTall = sweepWood ? Math.min(tall,0.45) : tall;
        dummy.scale.set(reach, finTall, girth * 1.6);
        dummy.updateMatrix();
        fins.push({ m: dummy.matrix.clone().multiply(toeShear(terrain, bx, bz, a, reach, g, finTall)), c: color.clone() });
        reachSum += reach; tallMax = Math.max(tallMax, tall);
      }
      // The flare is its own keep-clear object: a short, fat capsule at the base (the plank roots stick out metres).
      const finObj = addObject(occluders, OBJ_TREE, x, g - 0.25, z, x, g + tallMax * 0.45, z, girth * 0.55 + reachSum / fins_ * 0.75, undefined, treeObj);
      for (let i = start; i < fins.length; i++) fins[i].obj = finObj;
    }

    // H: a few dead-leaf decals settle where the trunk meets the floor (from a hash of the place: `rand` is untouched).
    rootLitter(x, z, girth, flared);

    // Aerial roots curtain the trunk of strangler figs.
    if (arch.aerial > 0) {
      const count = Math.round(arch.aerial * (3 + rand() * 5));
      color.setHSL(0.07, 0.28, 0.68);
      for (let i = 0; i < count; i++) {
        const lobe = lobes[Math.floor(rand() * lobes.length)];
        const rx = THREE.MathUtils.lerp(trunkTop.x, lobe.x, 0.3 + rand() * 0.6), rz = THREE.MathUtils.lerp(trunkTop.z, lobe.z, 0.3 + rand() * 0.6);
        const ry = terrain.height(rx, rz) - 0.2, ex = rx + (rand() - 0.5) * 0.4, ey = lobe.y - lobe.r * lobe.flat * 0.5, ez = rz + (rand() - 0.5) * 0.4, rr = 0.035 + rand() * 0.05;
        // Each root is its own keep-clear part (it hangs metres from the trunk axis), fading with its tree too.
        const rootObj = addObject(occluders, OBJ_TREE, rx, ry, rz, ex, ey, ez, rr + 0.1, undefined, treeObj);
        treeWindAnchors.set(rootObj,windAnchor);
        cylinder(limbs, rx, ry, rz, ex, ey, ez, rr, color, rootObj + LIMB_FLAG);
      }
    }

    // Lianas: some drape from a lobe to the ground, some sag between lobes.
    if (rand() < 0.3) {
      const lobe = lobes[Math.floor(rand() * lobes.length)];
      const sx = lobe.x + (rand() - 0.5) * lobe.r, sz = lobe.z + (rand() - 0.5) * lobe.r;
      const sy = lobe.y - lobe.r * lobe.flat * 0.4;
      const ex = sx + (rand() - 0.5) * 6, ez = sz + (rand() - 0.5) * 6;
      const ey = terrain.height(ex, ez);
      lianaCurves.push({ obj: treeObj, curve: new THREE.CatmullRomCurve3([
        new THREE.Vector3(sx, sy, sz), new THREE.Vector3((sx * 2 + ex) / 3 + (rand() - 0.5) * 2, sy - (sy - ey) * 0.45, (sz * 2 + ez) / 3), new THREE.Vector3((sx + ex * 2) / 3, ey + (sy - ey) * 0.18, (sz + ez * 2) / 3 + (rand() - 0.5) * 2), new THREE.Vector3(ex, ey - 0.3, ez),
      ]), radius: 0.03 + rand() * 0.05 });
    }
    if (lobes.length > 2 && rand() < 0.35) {
      const a = lobes[0], b = lobes[1 + Math.floor(rand() * (lobes.length - 1))];
      const ay = a.y - a.r * a.flat * 0.5, by = b.y - b.r * b.flat * 0.5;
      const mid = new THREE.Vector3((a.x + b.x) / 2, Math.min(ay, by) - 2 - rand() * 3, (a.z + b.z) / 2);
      lianaCurves.push({ obj: treeObj, curve: new THREE.QuadraticBezierCurve3(new THREE.Vector3(a.x, ay, a.z), mid, new THREE.Vector3(b.x, by, b.z)), radius: 0.03 + rand() * 0.03 });
    }

    if (field && simTree) yield;
    // Fruit slots: upper outer shell for legibility from above, trunk for cauliflorous species.
    if (simTree) {
      const start = fruitSlots.length;
      const fruitColor = new THREE.Color(toHex(clusterColour(fruitColour(simTree.species))));
      for (const lobe of lobes) {
        const per = legacySlots(lobe.r);
        for (let k = 0; k < per; k++) {
          const theta = rand() * Math.PI * 2;
          const v = 0.15 + rand() * 0.7;
          const s = Math.sqrt(1 - v * v);
          dummy.position.set(lobe.x + Math.cos(theta) * s * lobe.r * 0.92, lobe.y + v * lobe.r * lobe.flat * 0.92, lobe.z + Math.sin(theta) * s * lobe.r * 0.92);
          dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
          dummy.scale.setScalar(1.25 + rand() * 0.6);
          dummy.updateMatrix();
          fruitSlots.push({ m: dummy.matrix.clone(), obj: treeObj });
          fruitColors.push(fruitColor.clone().multiplyScalar(0.85 + rand() * 0.3));
        }
      }
      if (arch.cauliflory) for (let k = 0; k < 6; k++) {
        const a = rand() * Math.PI * 2, y = g + 1.2 + rand() * (trunkTop.y - g) * 0.7;
        dummy.position.set(x + Math.cos(a) * (girth * 0.95 + 0.05), y, z + Math.sin(a) * (girth * 0.95 + 0.05));
        dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
        dummy.scale.setScalar(0.9 + rand() * 0.4);
        dummy.updateMatrix();
        fruitSlots.push({ m: dummy.matrix.clone(), obj: treeObj });
        fruitColors.push(fruitColor.clone());
      }
      // Shuffle within the tree so partial crops spread across the crown instead of filling one lobe.
      for (let i = fruitSlots.length - 1; i > start; i--) {
        const j = start + Math.floor(rand() * (i - start + 1));
        [fruitSlots[i], fruitSlots[j]] = [fruitSlots[j], fruitSlots[i]];
        [fruitColors[i], fruitColors[j]] = [fruitColors[j], fruitColors[i]];
      }
      // Stage W7 (STYLIZATION; fruit.ts clusterSlots): more slots, in proportion to each lobe's plan area, and a share of
      // them hanging under the lobe where a viewer on the ground sees them. They draw from a stream of their own (the
      // world seed and the tree's id), never from `rand`: on the compressed map that is the one sequence every later
      // tree, shrub and fern is placed from, and in a field window it also places the tree's light shafts, so the
      // forest stays exactly as it was and a rebuilt window still draws the same fruit.
      const fr = rng(tileSeed(world.seed, simTree.id, 7, 29));
      for (const lobe of lobes) {
        const extra = clusterSlots(lobe.r) - legacySlots(lobe.r), under = Math.round(extra * LOWER_SLOT_SHARE);
        for (let k = 0; k < extra; k++) {
          const low = k < under;
          const theta = fr() * Math.PI * 2;
          if (low) {
            // In the bottom fringe of the lobe's foliage (leaf clumps hang about half a clump below the lobe's shell).
            const rad = lobe.r * (0.2 + Math.sqrt(fr()) * 0.7), drop = 0.5 * lobe.r * lobe.flat + 0.42 * THREE.MathUtils.clamp(lobe.r * 0.72, 1.3, 3.8) + fr() * 0.5;
            dummy.position.set(lobe.x + Math.cos(theta) * rad, lobe.y - drop, lobe.z + Math.sin(theta) * rad);
          } else {
            const v = 0.15 + fr() * 0.7, s = Math.sqrt(1 - v * v);
            dummy.position.set(lobe.x + Math.cos(theta) * s * lobe.r * 0.92, lobe.y + v * lobe.r * lobe.flat * 0.92, lobe.z + Math.sin(theta) * s * lobe.r * 0.92);
          }
          dummy.rotation.set(fr() * 3, fr() * 3, fr() * 3);
          dummy.scale.setScalar(1.25 + fr() * 0.6);
          dummy.updateMatrix();
          fruitSlots.push({ m: dummy.matrix.clone(), obj: treeObj });
          fruitColors.push(fruitColor.clone().multiplyScalar(0.85 + fr() * 0.3));
        }
      }
      // A second shuffle (own stream) mixes the added slots in, so a partial crop shows above and below.
      for (let i = fruitSlots.length - 1; i > start; i--) {
        const j = start + Math.floor(fr() * (i - start + 1));
        [fruitSlots[i], fruitSlots[j]] = [fruitSlots[j], fruitSlots[i]];
        [fruitColors[i], fruitColors[j]] = [fruitColors[j], fruitColors[i]];
      }
      // Cells the crown overlaps: the tree's fruit is packed only while one of them is in view.
      const cells = new Set<number>();
      for (const l of lobes) for (const [ox_, oz_] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) cells.add(cellOf(culler.grid, l.x + ox_ * l.r, l.z + oz_ * l.r));
      fruitTrees.push({ tree: simTree, start, count: fruitSlots.length - start, level: -1, size: -1, tint: -1, obj: treeObj, rgb: hexBytes(toHex(tintColour(fruitColour(simTree.species)))), cells: [...cells] });
    }
    const nestLobe = lobes.reduce((best, l) => (l.r > best.r ? l : best), lobes[0]);
    return {
      lobes, girth,
      anchor: new THREE.Vector3(THREE.MathUtils.lerp(trunkTop.x, nestLobe.x, 0.5), nestLobe.y - nestLobe.r * nestLobe.flat * 0.1, THREE.MathUtils.lerp(trunkTop.z, nestLobe.z, 0.5)),
      base: new THREE.Vector3(x, g, z), top: new THREE.Vector3(x, top, z),
    };
  }

  const occupied: { x: number; z: number; r: number }[] = [];
  const free = (x: number, z: number, r: number) => occupied.every(o => (o.x - x) ** 2 + (o.z - z) ** 2 > (o.r + r) ** 2);
  if (!field) {
    // --- Simulated food trees.
    for (const tree of world.trees) {
      const arch = architecture(tree.species);
      const placed = yield* buildTree(tree.position[0], tree.position[2], tree.height, tree.canopy, arch, tree);
      anchors.set(tree.id, placed.anchor);
      occupied.push({ x: tree.position[0], z: tree.position[2], r: Math.max(2, tree.canopy * arch.width * 0.6) });
      for (let k = 0; k < 2; k++) {
        const a = random() * Math.PI * 2, d = tree.canopy * (0.3 + random() * 0.7);
        shaftSites.push(new THREE.Vector3(tree.position[0] + Math.cos(a) * d, 0, tree.position[2] + Math.sin(a) * d));
      }
    }

    // --- Filler stand: midstory inside the range, canopy trees in a ring that blends into the far canopy.
    for (let i = 0, made = 0; i < 2400 && made < 460; i++) {
      const inner = made < 170;
      const radius = inner ? Math.sqrt(random()) * 92 : 84 + random() * 50;
      const a = random() * Math.PI * 2;
      const x = Math.cos(a) * radius, z = Math.sin(a) * radius;
      if (terrain.riverDistance(x, z) < terrain.river.width + 4 || terrain.trailAt(x, z) > 0.2) continue;
      const arch = FILLER[Math.floor(random() * FILLER.length)];
      const h = inner ? 6 + random() * 9 : 14 + random() * 12;
      const c = inner ? 2 + random() * 2 : 3.5 + random() * 3.5;
      if (!free(x, z, c * 0.5)) continue;
      yield* buildTree(x, z, h, c, inner ? { ...arch, buttress: arch.buttress * 0.3 } : arch, null);
      occupied.push({ x, z, r: c * 0.5 });
      made++;
    }

    // --- Understory: shrubs, ferns and herbs avoid the stream and worn trails; denser in light gaps.
    const understoryExtent = 118;
    for (let i = 0; i < 9000 && shrubs.length < 2200; i++) {
      const x = (random() - 0.5) * understoryExtent * 2, z = (random() - 0.5) * understoryExtent * 2;
      placeShrub(random, x, z);
    }
    for (let i = 0; i < 6000 && fronds.length < 6400; i++) {
      const x = (random() - 0.5) * understoryExtent * 2, z = (random() - 0.5) * understoryExtent * 2;
      placeFern(random, x, z);
    }
    for (let i = 0; i < 9000 && herbs.length < 3200; i++) {
      const x = (random() - 0.5) * understoryExtent * 2, z = (random() - 0.5) * understoryExtent * 2;
      placeHerb(random, x, z);
    }
  } else {
    yield;
    // --- Field window: simulated food trees within reach, each from its own id.
    for (const tree of field.trees) {
      if (Math.hypot(tree.position[0] - ox, tree.position[2] - oz) > FIELD_TREE_REACH) continue;
      rand = rng(tileSeed(field.seed, tree.id, 7, 21));
      const arch = architecture(tree.species);
      const placed = yield* buildTree(tree.position[0], tree.position[2], tree.height, tree.canopy, arch, tree);
      anchors.set(tree.id, placed.anchor);
      occupied.push({ x: tree.position[0], z: tree.position[2], r: Math.max(2, tree.canopy * arch.width * 0.6) });
      for (let k = 0; k < 2; k++) {
        const a = rand() * Math.PI * 2, d = tree.canopy * (0.3 + rand() * 0.7);
        shaftSites.push(new THREE.Vector3(tree.position[0] + Math.cos(a) * d, 0, tree.position[2] + Math.sin(a) * d));
      }
      yield;
    }
    // Filler stand per 64 m tile: a midstory (~65%) and non-food canopy trees (design assumption: with the food trees
    // this gives ~120 stems per hectare that the camera reads as a closed forest, like the compressed map's stand).
    const [tx0, tx1] = tileRange(ox, FIELD_TREE_REACH, FIELD_TILE), [tz0, tz1] = tileRange(oz, FIELD_TREE_REACH, FIELD_TILE);
    for (let tz = tz0; tz <= tz1; tz++) for (let tx = tx0; tx <= tx1; tx++) {
      const local: { x: number; z: number; r: number }[] = [];
      for (let i = 0; i < 56; i++) {
        const r01 = rng(tileSeed(field.seed, tx * 4096 + i, tz, 22));
        const x = (tx + r01()) * FIELD_TILE, z = (tz + r01()) * FIELD_TILE;
        const inner = r01() < 0.65;
        const arch = FILLER[Math.floor(r01() * FILLER.length)];
        const h = inner ? 6 + r01() * 9 : 14 + r01() * 12;
        const c = inner ? 2 + r01() * 2 : 3.5 + r01() * 3.5;
        if (Math.hypot(x - ox, z - oz) > FIELD_TREE_REACH) continue;
        if (terrain.riverDistance(x, z) < terrain.river.width + 4 || terrain.trailAt(x, z) > 0.2) continue;
        if (!free(x, z, c * 0.5) || local.some(o => (o.x - x) ** 2 + (o.z - z) ** 2 <= (o.r + c * 0.5) ** 2)) continue;
        rand = r01;
        yield* buildTree(x, z, h, c, inner ? { ...arch, buttress: arch.buttress * 0.3 } : arch, null);
        local.push({ x, z, r: c * 0.5 });
        if (local.length % 2 === 0) yield;
      }
      yield;
    }
    rand = random;
    // Understory per tile, same densities as the compressed map; every candidate has its own draws.
    const [ux0, ux1] = tileRange(ox, FIELD_PLANT_REACH, FIELD_TILE), [uz0, uz1] = tileRange(oz, FIELD_PLANT_REACH, FIELD_TILE);
    const inside = (x: number, z: number) => Math.abs(x - ox) <= FIELD_PLANT_REACH && Math.abs(z - oz) <= FIELD_PLANT_REACH;
    for (let tz = uz0; tz <= uz1; tz++) for (let tx = ux0; tx <= ux1; tx++) {
      for (let i = 0; i < 290; i++) {
        if (i % 128 === 0) yield;
        const r01 = rng(tileSeed(field.seed, tx * 4096 + i, tz, 31));
        const x = (tx + r01()) * FIELD_TILE, z = (tz + r01()) * FIELD_TILE;
        if (inside(x, z)) placeShrub(r01, x, z);
      }
      for (let i = 0; i < 130; i++) {
        if (i % 128 === 0) yield;
        const r01 = rng(tileSeed(field.seed, tx * 4096 + i, tz, 32));
        const x = (tx + r01()) * FIELD_TILE, z = (tz + r01()) * FIELD_TILE;
        if (inside(x, z)) placeFern(r01, x, z);
      }
      for (let i = 0; i < 430; i++) {
        if (i % 128 === 0) yield;
        const r01 = rng(tileSeed(field.seed, tx * 4096 + i, tz, 33));
        const x = (tx + r01()) * FIELD_TILE, z = (tz + r01()) * FIELD_TILE;
        if (inside(x, z)) placeHerb(r01, x, z);
      }
      yield;
    }
  }

  function placeShrub(r01: () => number, x: number, z: number) {
    const d = terrain.riverDistance(x, z);
    if (d < terrain.river.width + 2.2 || terrain.trailAt(x, z) > 0.15) return;
    const density = simplex2d.sample(noise, x * 0.04, z * 0.04) * 0.5 + 0.5 + (1 - terrain.coverAt(x, z)) * 0.25 + (d < 9 ? 0.3 : 0);
    if (r01() > density * 0.9) return;
    const s = 0.7 + r01() * 1.4;
    const y = terrain.height(x, z) + s * 0.42;
    dummy.position.set(x, y, z);
    dummy.rotation.set((r01() - 0.5) * 0.65, r01() * Math.PI * 2, (r01() - 0.5) * 0.45);
    dummy.scale.set(s * (1 + r01() * 0.4), s * 0.8, s * (1 + r01() * 0.4));
    dummy.updateMatrix();
    color.setHSL(0.24 + r01() * 0.06, 0.32 + r01() * 0.15, 0.36 + r01() * 0.14, THREE.SRGBColorSpace);
    // (Stage W14: nothing grows in a pool. Tested after the draws, so the rest of the tile is placed as before.)
    if (terrain.poolDistance(x, z) < s * 0.5) return;
    shrubs.push({ m: dummy.matrix.clone(), c: color.clone(), crown: [x, y - s * 0.3, z, s * 0.9] });
  }
  function placeFern(r01: () => number, x: number, z: number) {
    const d = terrain.riverDistance(x, z);
    if (d < terrain.river.width + 1.6 || terrain.trailAt(x, z) > 0.1) return;
    const density = patchMargin(simplex2d.sample(noise, x * 0.06 + 40, z * 0.06)) + (d < 10 ? 0.35 : 0);
    if (r01() > density) return;
    const y = terrain.height(x, z);
    const scale = 0.7 + r01() * 0.9;
    const fronds_ = 5 + Math.floor(r01() * 4);
    const phase = r01() * Math.PI * 2;
    // C: Kibale olive instead of mint (hue 0.22-0.29, saturation 0.40-0.55 before), and a lean: the clump's fronds
    // arch further on one side and stand shorter on the other, like a fern grown toward a gap. Same draws as before.
    color.setHSL(0.19 + r01() * 0.06, 0.3 + r01() * 0.12, 0.36 + r01() * 0.11, THREE.SRGBColorSpace);
    const dry = terrain.poolDistance(x, z) >= 0.4 * scale;   // (stage W14: no fern in a pool; the draws go on as before)
    const leanTo = phase * 1.7;
    for (let f = 0; f < fronds_; f++) {
      const yaw = phase + f / fronds_ * Math.PI * 2 + r01() * 0.3, toward = Math.cos(yaw - leanTo);
      dummy.position.set(x, y + 0.02, z);
      dummy.rotation.set(-0.12 - r01() * 0.35 - 0.16 * toward, yaw, 0.1 * Math.sin(yaw * 3 + phase), 'YXZ');
      dummy.scale.setScalar(scale * (0.8 + r01() * 0.35) * (1 + 0.16 * toward));
      dummy.updateMatrix();
      const c = color.clone().multiplyScalar(0.9 + r01() * 0.2);
      if (dry) fronds.push({ m: dummy.matrix.clone(), c });
    }
  }
  function placeHerb(r01: () => number, x: number, z: number) {
    if (terrain.riverDistance(x, z) < terrain.river.width + 1.8 || terrain.trailAt(x, z) > 0.25) return;
    if (r01() > patchMargin(simplex2d.sample(noise, x * 0.05 - 70, z * 0.05)) + 0.05) return;
    const s = 0.45 + r01() * 0.8;
    dummy.position.set(x, terrain.height(x, z) - 0.03, z);
    // C: a wider lean (±0.1 rad before) and more spread in height, so tufts stop reading as one upright stamp.
    const lean = r01() - 0.5, spin = r01() * Math.PI * 2, roll = r01() - 0.5;
    dummy.rotation.set(lean * 0.46, spin, roll * 0.42);
    dummy.scale.set(s * (1 + roll * 0.2), s * (0.7 + r01() * 0.75), s * (1 - roll * 0.2));
    dummy.updateMatrix();
    color.setHSL(0.21 + r01() * 0.06, 0.32 + r01() * 0.14, 0.33 + r01() * 0.13, THREE.SRGBColorSpace);
    if (terrain.poolDistance(x, z) < 0.3) return;   // (stage W14: no herb in a pool; after the draws)
    herbs.push({ m: dummy.matrix.clone(), c: color.clone() });
  }

  // --- Flush the scratch lists into instanced meshes (randomised order so quality trimming thins evenly).
  const shuffleRandom = field ? rng(tileSeed(field.seed, Math.round(ox), Math.round(oz), 24)) : random;
  function* instanced(geometry: THREE.BufferGeometry, material: THREE.Material, items: Inst[], name: string, cast: boolean, withCrown: boolean, shuffleIt: boolean) {
    if (shuffleIt) for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(shuffleRandom() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
      if (field && (i & 1023) === 0) yield;
    }
    if (field) yield;
    const withObj = material === barkMaterial || material === leafMaterial;
    const grass = material === plantMaterial;
    // Per-instance attributes live on the geometry, so tagged batches get their own copy.
    const geo = withCrown || withObj || grass ? owner.own(geometry.clone()) : geometry;
    const mesh = new THREE.InstancedMesh(geo, material, Math.max(1, items.length));
    const crownData = withCrown ? new Float32Array(Math.max(1, items.length) * 4) : null;
    const barkUv = material === barkMaterial ? new Float32Array(Math.max(1, items.length) * 2) : null;
    const objData = withObj ? new Float32Array(Math.max(1, items.length)) : null;
    const windData = withObj || grass ? new Float32Array(Math.max(1, items.length) * 4) : null;
    for (let i = 0; i < items.length; i++) {
      if (field && (i & 511) === 0) yield;
      const item = items[i];
      mesh.setMatrixAt(i, item.m);
      mesh.setColorAt(i, item.c);
      if (crownData && item.crown) crownData.set(item.crown, i * 4);
      if (barkUv && item.barkUv) barkUv.set(item.barkUv, i * 2);
      if (objData) objData[i] = item.obj ?? 0;
      if (windData) {
        if (grass) {
          const e = item.m.elements;
          windData.set([e[12],e[13],e[14],Math.hypot(e[4],e[5],e[6])],i * 4);
        } else {
          const anchor = treeWindAnchors.get((item.obj ?? -1) % LIMB_FLAG);
          if (anchor) windData.set(anchor,i * 4);
        }
      }
    }
    if (crownData) geo.setAttribute('aCrown', new THREE.InstancedBufferAttribute(crownData, 4));
    if (barkUv) geo.setAttribute('aBarkUv', new THREE.InstancedBufferAttribute(barkUv, 2));
    if (objData) geo.setAttribute('aObj', new THREE.InstancedBufferAttribute(objData, 1));
    if (windData) geo.setAttribute('aWindAnchor',new THREE.InstancedBufferAttribute(windData,4));
    if (!items.length) mesh.setColorAt(0, new THREE.Color());
    if (material === barkMaterial) mesh.customDepthMaterial = kit.barkDepth;
    mesh.count = items.length;
    mesh.castShadow = cast; mesh.receiveShadow = true;
    mesh.name = name;
    if (field) {
      // Preserve Three's serial sphere union, including the float32
      // transform round trip, while allowing large clump batches to pause.
      if (!geo.boundingSphere) geo.computeBoundingSphere();
      const sphere = new THREE.Sphere(), matrix = new THREE.Matrix4();
      mesh.boundingSphere = new THREE.Sphere();
      for (let i = 0; i < items.length; i++) {
        if ((i & 511) === 0) yield;
        mesh.getMatrixAt(i,matrix);
        mesh.boundingSphere.union(sphere.copy(geo.boundingSphere!).applyMatrix4(matrix));
      }
    } else mesh.computeBoundingSphere();
    mesh.userData.total = items.length;
    return mesh;
  }
  const trunkMesh = yield* instanced(trunkGeometry, barkMaterial, trunks, 'trunks', true, false, false);
  const limbMesh = yield* instanced(limbGeometry, barkMaterial, limbs, 'limbs', true, false, false);
  const twigMesh = yield* instanced(kit.twigGeometry, barkMaterial, twigs, 'twigs', true, false, false);
  const finMesh = yield* instanced(finGeometry, barkMaterial, fins, 'buttresses', true, false, false);
  if (field) yield;
  const crownMeshes: THREE.InstancedMesh[] = [];
  for (let i = 0; i < crowns.length; i++) {
    const mesh = yield* instanced(crownGeometries[i], leafMaterial, crowns[i], `crowns-${i}`, true, true, true);
    mesh.customDepthMaterial = leafDepth;
    crownMeshes.push(mesh);
    if (field) yield;
  }
  // E: shrubs register colour-only, like ferns and herbs. Their caster was always hidden (quality setup), yet the
  // culler still built a shadow twin, its streams and a near/far split for it, and repacked them every view.
  const shrubMesh = yield* instanced(shrubGeometry, shrubMaterial, shrubs, 'shrubs', false, true, true);
  const frondMesh = yield* instanced(frond, plantMaterial, fronds, 'ferns', false, false, true);
  const herbMesh = yield* instanced(herb, plantMaterial, herbs, 'herbs', false, false, true);
  const rootLitterMesh = yield* instanced(kit.rootLitterGeo, kit.rootLitterMaterial, rootLitters, 'root-litter', false, false, false);
  group.add(trunkMesh, limbMesh, twigMesh, finMesh, shrubMesh, frondMesh, herbMesh, rootLitterMesh);
  canopy.add(...crownMeshes);
  if (field) yield;
  // Cell culling (cells.ts): colour copies for the camera, shadow-only twins for the sun; pads cover wind sway.
  const rings = new Map<CulledKind, ReturnType<typeof shadowRings>>();
  function register(kind: CulledKind, makeProxy: () => THREE.BufferGeometry) {
    const anchor = kind.streams.find(s => s.name === 'aWindAnchor');
    if (anchor && kind.shadow) {
      // The generic culler supplies a shadow stream for aCrown. Keep the
      // trunk anchor in the same instance order for the two shadow rings.
      const data = new Float32Array(anchor.src.length);
      const attr = new THREE.InstancedBufferAttribute(data,4).setUsage(THREE.DynamicDrawUsage);
      anchor.shadow = attr;
      kind.shadow.geometry.setAttribute(anchor.name,attr);
      if (culler.enabled) compact(anchor.src,4,kind.start,kind.visS,data,kind.colour.userData.keep);
      else data.set(anchor.src);
      prefixUploader(attr)(kind.shadow.count);
    }
    if (effects.proxies) rings.set(kind,shadowRings(kind,culler,makeProxy(),owner));
  }
  function woodProxy(sides: number, taper: number) {
    const r = Math.sqrt(2*Math.PI/(sides*Math.sin(2*Math.PI/sides)));
    return new THREE.CylinderGeometry(r*taper,r,1,sides,1,true).translate(0,0.5,0);
  }
  function* addSweeps(list: Sweep[], sides: number, name: string) {
    if (!list.length) return;
    const stride = list[0].rings.length*(sides+1), height = Math.ceil(stride*list.length/SWEEP_WIDTH);
    const data = new Float32Array(height*SWEEP_WIDTH*8);
    const texture = owner.own(new THREE.DataTexture(data,SWEEP_WIDTH*2,height,THREE.RGBAFormat,THREE.FloatType));
    texture.needsUpdate = true;
    const geometry = owner.own(new THREE.BufferGeometry());
    geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(stride*3),3));
    geometry.setIndex(sweepIndices(sides,[0,1,2,3,4,5,6],1));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(),1);
    const slots = new Float32Array(list.length), offsets = new Float32Array(list.length);
    const windData = new Float32Array(list.length * 4);
    geometry.setAttribute('aObj',new THREE.InstancedBufferAttribute(slots,1));
    geometry.setAttribute('aCrown',new THREE.InstancedBufferAttribute(offsets,1));
    geometry.setAttribute('aBarkUv',new THREE.InstancedBufferAttribute(new Float32Array(list.length*2),2));
    geometry.setAttribute('aWindAnchor',new THREE.InstancedBufferAttribute(windData,4));
    const mesh = new THREE.InstancedMesh(geometry,owner.own(sweepMaterial(barkMaterial,texture)),list.length);
    mesh.customDepthMaterial = owner.own(sweepMaterial(kit.barkDepth,texture));
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.name = name;
    const m = new THREE.Matrix4();
    if (field) yield;
    for (let i = 0; i < list.length; i++) {
      slots[i] = list[i].obj;
      const anchor = treeWindAnchors.get(list[i].obj % LIMB_FLAG);
      if (anchor) windData.set(anchor,i * 4);
      offsets[i] = stride*i;
      bakeSweep(list[i],sides,data,offsets[i],m);
      mesh.setMatrixAt(i,m);
      mesh.setColorAt(i,list[i].tint);
      if (field && (i === 0 || i%4 === 3)) yield;
    }
    group.add(mesh);
    const reduced = new THREE.Uint16BufferAttribute(sweepIndices(sides, sides === 20 ? [0,3,5,6] : [0,3,6], 2), 1);
    const descriptor = { texture, stride, sides, bounds: geometry.boundingSphere, reduced };
    if (field) yield;
    const kind = yield* culler.addSteps(mesh, { pad: 0.15 + treeWindReach });
    if (field) yield;
    sweeps.set(geometry, descriptor);
    if (kind.shadow) sweeps.set(kind.shadow.geometry, descriptor);
    register(kind, () => {
      const proxy = new THREE.BufferGeometry();
      proxy.setAttribute('position',geometry.attributes.position);
      proxy.boundingSphere = descriptor.bounds;
      proxy.setIndex(reduced);
      sweeps.set(proxy, descriptor);
      return proxy;
    });
  }
  yield* addSweeps(boles,20,'boles');
  yield* addSweeps(knees,8,'knees');
  // Alpha-tested foliage draws after opaque surfaces (Apple GPUs can defer hidden opaque fragments, not tested ones).
  if (field) yield;
  register(yield* culler.addSteps(trunkMesh, { pad: 0.5 + treeWindReach }), () => woodProxy(8,0.7));
  if (field) yield;
  register(yield* culler.addSteps(limbMesh, { pad: 1 + treeWindReach }), () => woodProxy(5,0.55));
  if (field) yield;
  register(yield* culler.addSteps(twigMesh, { pad: 1 + treeWindReach }), () => woodProxy(4,TWIG_TIP));
  if (field) yield;
  register(yield* culler.addSteps(finMesh, { pad: 0.3 }), () => buttressGeometry(2));
  if (field) yield;
  for (const [cell,mesh] of crownMeshes.entries()) {
    const kind = yield* culler.addSteps(mesh, { pad: 1.56 + treeWindReach });
    if (field) yield;
    register(kind, () => shadowLobe(cell,5,shootCoverage(leafMaterial.map!,cell)));
    mesh.renderOrder = 1;
    if (field) yield;
  }
  yield* culler.addSteps(shrubMesh, { pad: 1, maxDist: SHRUB_FAR });
  const shadowBatches = Array.from(rings.values());
  if (field) yield;
  yield* culler.addSteps(frondMesh, { pad: 0.5 + GRASS_REACH * 3, maxDist: PLANT_FAR });
  if (field) yield;
  yield* culler.addSteps(herbMesh, { pad: 0.5 + GRASS_REACH * 3, maxDist: PLANT_FAR });
  if (field) yield;
  yield* culler.addSteps(rootLitterMesh, { pad: 0.3, maxDist: PLANT_FAR });
  for (const mesh of [shrubMesh, frondMesh, herbMesh, rootLitterMesh]) mesh.renderOrder = 1;
  const wind = vegetationWind(uniforms);
  group.traverse(object => {
    if (!(object instanceof THREE.InstancedMesh)) return;
    if (!object.geometry.hasAttribute('aWindAnchor')) {
      if (object === shrubMesh) bindWindMaterial(object,wind);
      return;
    }
    const kind = object === frondMesh || object === herbMesh ? 'grass'
      : object.geometry.getAttribute('aCrown')?.itemSize === 4 ? 'crown' : 'wood';
    bindWindMaterial(object,wind,kind);
  });
  if (field) yield;

  // Lianas: one merged tube mesh.
  let lianasMesh: THREE.Mesh | null = null;
  if (lianaCurves.length || field) {
    // Each vine is its own keep-clear part of its tree: a capsule end to end, wide enough to hold its sag.
    const P = new THREE.Vector3(), A = new THREE.Vector3(), B = new THREE.Vector3(), L = new THREE.Line3();
    let vine = 0;
    const nearest = new THREE.Vector3();
    for (const l of lianaCurves) {
      if (field && ++vine % 32 === 0) yield;
      l.curve.getPoint(0, A); l.curve.getPoint(1, B); L.set(A, B);
      let dev = 0;
      for (let k = 1; k < 8; k++) { l.curve.getPoint(k / 8, P); dev = Math.max(dev, L.closestPointToPoint(P, true, nearest).distanceTo(P)); }
      l.obj = addObject(occluders, OBJ_TREE, A.x, A.y, A.z, B.x, B.y, B.z, l.radius + dev, undefined, l.obj) + LIMB_FLAG;
    }
    if (field) yield;
    const tubes: THREE.BufferGeometry[] = [];
    for (const l of lianaCurves) {
      const tube = new THREE.TubeGeometry(l.curve, 18, l.radius, 4, false);
      // Bark UVs along the vine's own length (D8): world-Y mapping striped slanted tubes like candy canes.
      const uv = tube.getAttribute('uv'), len = l.curve.getLength();
      for (let k = 0; k < uv.count; k++) uv.setXY(k, uv.getY(k) * 0.35, uv.getX(k) * len / 0.45);
      const n = tube.getAttribute('position').count;
      tube.setAttribute('aObj', new THREE.BufferAttribute(new Float32Array(n).fill(l.obj), 1));
      tubes.push(tube);
      if (field) yield;
    }
    const merged = owner.own(tubes.length && !field ? mergeGeometries(tubes)! : new THREE.BufferGeometry());
    if (field && tubes.length) {
      // All tubes use the same segmentation. Copy whole attributes instead
      // of BufferGeometryUtils' single synchronous per-element merge.
      const size = tubes[0].getAttribute('position').count;
      const indices = tubes[0].index!.array;
      const count = tubes.length*size;
      const index = count >= 65536 ? new Uint32Array(indices.length*tubes.length) : new Uint16Array(indices.length*tubes.length);
      const attrs = Object.keys(tubes[0].attributes);
      for (const key of attrs) {
        const width = tubes[0].attributes[key].itemSize;
        merged.setAttribute(key,new THREE.BufferAttribute(new Float32Array(count*width),width));
      }
      yield;
      for (let i = 0; i < tubes.length; i++) {
        for (const key of attrs) {
          const dst = merged.attributes[key];
          dst.array.set(tubes[i].attributes[key].array, i*size*dst.itemSize);
        }
        for (let j = 0; j < indices.length; j++) index[i*indices.length+j] = i*size + indices[j];
        if ((i & 15) === 15) yield;
      }
      merged.setIndex(new THREE.BufferAttribute(index,1));
    }
    if (!tubes.length) {
      merged.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
      merged.setAttribute('normal', new THREE.Float32BufferAttribute([], 3));
      merged.setAttribute('uv', new THREE.Float32BufferAttribute([], 2));
      merged.setAttribute('aObj', new THREE.Float32BufferAttribute([], 1));
      merged.setIndex([]);
      merged.setDrawRange(0, 0);
    }
    for (const t of tubes) t.dispose();
    const lianas = new THREE.Mesh(merged, kit.lianaMaterial);
    lianas.castShadow = true; lianas.receiveShadow = true;
    lianas.name = 'lianas';
    lianasMesh = lianas;
    group.add(lianas);
  }
  if (field) yield;

  // Fruit: slots are fixed per tree; visible clusters are packed at the front of the instance range so
  // empty trees cost nothing (zero-scale instances would still be vertex-shaded).
  if (field) yield;
  const fruitObjData = new Float32Array(Math.max(1, fruitSlots.length));
  const fruitObjAttr = new THREE.InstancedBufferAttribute(fruitObjData, 1).setUsage(THREE.DynamicDrawUsage);
  const fruitGeometry_ = field ? owner.own(fruitGeo.clone()) : fruitGeo;
  fruitGeometry_.setAttribute('aObj', fruitObjAttr);
  const fruitMesh = new THREE.InstancedMesh(fruitGeometry_, fruitMaterial, Math.max(1, fruitSlots.length));
  fruitMesh.setColorAt(0, new THREE.Color());
  fruitMesh.count = 0;
  for (let i = 0; i < fruitSlots.length; i++) fruitMesh.setColorAt(i, fruitColors[i]);
  fruitMesh.castShadow = false; fruitMesh.receiveShadow = true;
  fruitMesh.frustumCulled = false;
  fruitMesh.name = 'fruit';
  group.add(fruitMesh);
  const uploadMatrices = prefixUploader(fruitMesh.instanceMatrix);
  const uploadSlots = prefixUploader(fruitObjAttr);
  const uploadColours = prefixUploader(fruitMesh.instanceColor!);
  if (field) yield;
  const trunkList = new Float32Array(allTrunks);
  const dynamics = new PlantDynamics(lianaCurves);
  const feed = createFeeding(kit, group, uniforms, terrain, trunkList, objByTree, limbsByTree, trunkByTree,
    field ? FIELD_GROUND_HALF : HEIGHT_HALF, world.seed, dynamics);

  // Near-field understory and litter: built here (after everything else draws from the shared random stream) on the
  // compressed map; shared across windows (and added to the scene by the field view) otherwise.
  let near = kit.near;
  if (!near) {
    near = createNearField(kit, random, owner);
    for (const mesh of near.meshes) group.add(mesh);
    group.add(near.litter);
  }
  const nearMeshes = [...near.meshes, near.litter];
  const litter = near.litter;

  if (field) yield;
  const lobeData = new Float32Array(allLobes);
  function setQuality(quality: Quality) {
    const keep = quality === 'high' ? 1 : quality === 'medium' ? 0.75 : 0.45;
    // Culled kinds trim every cell (the culler re-packs); the near-field tile trims its instance count.
    shrubMesh.userData.keep = frondMesh.userData.keep = herbMesh.userData.keep = keep;
    // Root litter follows the near-field litter: 'high' only.
    rootLitterMesh.userData.keep = quality === 'high' ? 1 : 0;
    for (let i = 0; i < nearMeshes.length; i++) {
      const mesh = nearMeshes[i];
      mesh.count = mesh === litter && quality !== 'high' ? 0 : Math.floor(mesh.userData.total * keep);
    }
    uniforms.uEnvCoverage.value = quality === 'low' ? 0 : 1;
    uniforms.uLeafGain.value = quality === 'high' ? 1 : 0;
  }

  let canopyMean = 0;
  for (let i = 1; i < allLobes.length; i += 5) canopyMean += allLobes[i];
  canopyMean /= Math.max(1, allLobes.length/5);
  let contactActive = false;
  let proxies: PoseSnapshot | undefined;
  const updateFeeding: Vegetation['updateFeeding'] = (worldNow, source, focus, dt, reducedMotion) => {
    // The default close orbit puts the lens about 10 m from the subject.
    // Keep the 6 m half-span centred on the rig's world-space target.
    proxies = source?.keptProxies?.();
    kit.contacts.update(focus.x, focus.z, contactActive ? proxies : undefined, terrain.walkable);
    feed(worldNow, source, focus, dt, reducedMotion);
  };

  let fruitVersion = -1, texelUploads = 0, repacks = 0;
  const fruitM = new THREE.Matrix4();
  const { fruitMin, fruitTint, cropData, cropTexture } = kit;
  function update(worldNow: World, quality: Quality, daylight = 1, perspective = false, view?: FruitView) {
    if (view) for (const batch of shadowBatches) batch.update(view.camera,perspective);
    uniforms.uCanopyHeight.value = canopyMean;
    contactActive = perspective && quality === 'high' && !!view;
    if (view && group.parent instanceof THREE.Scene) kit.contacts.attach(group.parent, view.camera);
    fruitGlow.value = 0.02 + daylight * 0.2;
    // E9: life-size clusters in perspective (the strategy view keeps them large enough to read as food).
    fruitScale.value += ((perspective ? CLUSTER_SCALE_PERSPECTIVE : CLUSTER_SCALE_STRATEGY) - fruitScale.value) * 0.15;
    // A: a softer glow up close (0.3 before), so clusters by the camera read as lit fruit, not lamps.
    fruitGlow.value *= perspective ? FRUIT_GLOW_PERSPECTIVE : 1;
    // Stage W7: the clusters' minimum on-screen size and the crown tint follow the Food layer (off: clusters at their
    // plain size, crowns green). Without a view (harness callers of the old signature) both stay off.
    const on = view?.on === true;
    const tintTo = !on ? 0 : perspective ? TINT_PERSPECTIVE : TINT_STRATEGY;
    fruitTint.value += (tintTo - fruitTint.value) * 0.15;
    if (Math.abs(fruitTint.value - tintTo) < 0.002) fruitTint.value = tintTo;
    if (on && view) {
      const cam = view.camera as THREE.OrthographicCamera & THREE.PerspectiveCamera, h = Math.max(1, view.viewH);
      if (cam.isPerspectiveCamera) fruitMin.value.set(0, 2 * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2) / h, CLUSTER_MIN_PX_PERSPECTIVE, CLUSTER_MAX_SCALE_PERSPECTIVE);
      else fruitMin.value.set((cam.top - cam.bottom) / cam.zoom / h, 0, CLUSTER_MIN_PX_STRATEGY, CLUSTER_MAX_SCALE_STRATEGY);
    } else fruitMin.value.set(0, 0, 0, 1);
    for (let i = 0; i < nearMeshes.length; i++) nearMeshes[i].visible = perspective && !nearMeshes[i].userData.hide;
    rootLitterMesh.visible = perspective;
    const orthoCam = view?.camera as THREE.OrthographicCamera | undefined;
    kit.orthoFar = farStrategyView(kit.orthoFar, perspective, orthoCam?.isOrthographicCamera ? (orthoCam.top - orthoCam.bottom) / orthoCam.zoom : undefined);
    shrubMesh.visible = frondMesh.visible = herbMesh.visible = !kit.orthoFar;
    if (lianasMesh) lianasMesh.visible = !kit.orthoFar;
    let dirty = culler.version !== fruitVersion;
    fruitVersion = culler.version;
    // The crop texels belong to whichever vegetation is drawn: a field window claims them on its first update.
    const claim = kit.cropOwner !== fruitTrees;
    if (claim) { kit.cropOwner = fruitTrees; cropData.fill(0); }
    let texels = claim;
    for (let i = 0; i < fruitTrees.length; i++) {
      const entry = fruitTrees[i];
      const live = treeById(worldNow.trees, entry.tree.id);
      const ratio = live ? cropShare(live) : 0;
      // Crown tint: the species' fruit colour and the tint byte in the tree's texel (64 steps: an upload only when a step changes).
      const tint = crownTintByte(ratio) & ~3;
      if (claim || tint !== entry.tint) {
        entry.tint = tint;
        const o = entry.obj * 4;
        cropData[o] = entry.rgb[0]; cropData[o + 1] = entry.rgb[1]; cropData[o + 2] = entry.rgb[2]; cropData[o + 3] = tint;
        texels = true;
      }
      // Scarce crops show nothing; the curve keeps half-ripe trees visibly different from full ones.
      const level = clusterLevel(entry.count, ratio), size = Math.round(clusterSize(ratio) * 20);
      if (level === entry.level && size === entry.size) continue;
      entry.level = level; entry.size = size;
      dirty = true;
    }
    if (texels) { cropTexture.needsUpdate = true; texelUploads++; }
    if (dirty) {
      repacks++;
      let n = 0;
      for (let j = 0; j < fruitTrees.length; j++) {
        const entry = fruitTrees[j];
        let visible = !culler.enabled;
        for (let c = 0; !visible && c < entry.cells.length; c++) visible = culler.cameraCells[entry.cells[c]] === 1;
        if (!visible) continue;
        const k = entry.size / 20;   // clusters grow with the crop (fruit.ts clusterSize), around their own centres
        for (let i = 0; i < entry.level; i++) {
          const e = fruitM.copy(fruitSlots[entry.start + i].m).elements;
          e[0] *= k; e[1] *= k; e[2] *= k; e[4] *= k; e[5] *= k; e[6] *= k; e[8] *= k; e[9] *= k; e[10] *= k;
          fruitMesh.setMatrixAt(n, fruitM);
          fruitObjData[n] = fruitSlots[entry.start + i].obj;
          fruitMesh.setColorAt(n++, fruitColors[entry.start + i]);
        }
      }
      fruitMesh.count = n;
      // Only the packed range goes to the GPU (the slot buffers are sized for every tree at a full crop).
      // (A range of 0 would mean "to the end" to WebGL.)
      uploadMatrices(n); uploadSlots(n); uploadColours(n);
    }
  }

  return {
    canopy, group, shaftSites, contacts: kit.contacts,
    beginDynamics(serial, x, z, rate, reset) { dynamics.begin(serial, x, z, rate, reset); },
    vineAnchors(out) { dynamics.vineAnchors(out); },
    fruitDrops(out) { dynamics.fruitDrops(out); },
    fruitSettled(id, x, y, z) { dynamics.fruitSettled(id, x, y, z); },
    limbInfo(treeId, seed, out) {
      const list = limbsByTree.get(treeId);
      const index = list?.length && Number.isFinite(seed) ? branchIndex(treeId, seed, list.length) : -1;
      const limb = list?.[index];
      if (!limb || !limb.lobeRadius || !(limb.a.distanceToSquared(limb.b) > 1e-12) ||
          !Number.isFinite(limb.r + limb.lobeRadius + limb.a.lengthSq() + limb.b.lengthSq())) {
        out.ax = out.ay = out.az = out.bx = out.by = out.bz = 0;
        out.radius = out.lobeRadius = out.tipRadius = out.u = 0;
        out.limbIndex = out.objSlot = -1;
        return false;
      }
      out.ax = limb.a.x; out.ay = limb.a.y; out.az = limb.a.z;
      out.bx = limb.b.x; out.by = limb.b.y; out.bz = limb.b.z;
      out.radius = limb.r; out.tipRadius = woodRadius(limb.r, 1);
      out.lobeRadius = limb.lobeRadius; out.limbIndex = index;
      out.objSlot = objByTree.get(treeId) ?? -1;
      out.u = branchFraction(treeId, seed);
      return true;
    },
    branchOffset(_treeId, _seed, out, _u, _previous, tangentDelta) {
      out.set(0, 0, 0); tangentDelta?.set(0, 0, 0);
      return false;
    },
    treeAnchor(treeId, out) {
      const a = anchors.get(treeId);
      if (!a) return false;
      out.copy(a);
      return true;
    },
    branchAnchor(treeId, seed, out, outAxisRadius, outCenter) {
      return selectedBranch(limbsByTree.get(treeId), treeId, seed, out, outAxisRadius, outCenter);
    },
    trunkAt(treeId, y, out, angle) {
      const t = trunkByTree.get(treeId);
      if (!t) return false;
      // The three-argument creature API carries no direction. Use the
      // closest prior posed contact on this host when one is available.
      if (angle === undefined && t.fins.length && proxies && y < t.g+2.4) {
        boleAt(t,y,0,out);
        let best = Infinity;
        for (let i = 0; i < proxies.count; i++) {
          const row = proxies.rows[i], p = row.points;
          if (row.hostTree !== treeId || row.carried || row.ageS > 0.3) continue;
          for (let j = POINT.handL; j <= POINT.origin; j += 3) {
            const d = Math.abs(y-p[j+1]);
            if (d < best) {
              angle = Math.atan2(p[j+2]-out.z,p[j]-out.x);
              best = d;
            }
          }
        }
      }
      // Before the first pose, mirror placeGrounded's approach direction
      // only if a single climber can be identified from the host tree.
      if (angle === undefined && t.surface && y < t.g+2.4) {
        for (let i = 0; i < world.chimps.length; i++) {
          const c = world.chimps[i];
          if (!c.alive || c.action !== 'climb' || c.targetId !== treeId) continue;
          if (angle !== undefined) { angle = undefined; break; }
          const dx = c.position[0]-t.x, dz = c.position[2]-t.z;
          angle = dx*dx+dz*dz < 0.05**2 ? Math.PI/2-hash01(c.id,41)*2*Math.PI : Math.atan2(dz,dx);
        }
      }
      boleAt(t,y,angle ?? 0,out);
      return true;
    },
    limbNear(treeId, x, y, z, out) {
      const list = segments.get(treeId) ?? limbsByTree.get(treeId);
      if (!list || !list.length) return false;
      let best = Infinity;
      for (const limb of list) {
        const ax = limb.a.x, ay = limb.a.y, az = limb.a.z, ex = limb.b.x - ax, ey = limb.b.y - ay, ez = limb.b.z - az;
        const t = THREE.MathUtils.clamp(((x - ax) * ex + (y - ay) * ey + (z - az) * ez) / (ex * ex + ey * ey + ez * ez || 1), 0, 1);
        const px = ax + ex * t, py = ay + ey * t, pz = az + ez * t, d = (px - x) ** 2 + (py - y) ** 2 + (pz - z) ** 2;
        if (d < best) { best = d; out.set(px, py, pz, woodRadius(limb.r,t,limb.endRadius)); }
      }
      return true;
    },
    barkColor(treeId, out) {
      const t = trunkByTree.get(treeId);
      if (!t) return false;
      // The limbs' tint (the trunk's, a little darker) over the bark texture's mean colour, with the moss the bark
      // material lays on up-facing wood. A look matched by eye to the drawn limbs (BARK_MEAN, BARK_MOSS), not a
      // reading of the shader: a prop has none of the forest material's shading.
      out.setRGB(t.cr * 0.92 * BARK_MEAN.r, t.cg * 0.92 * BARK_MEAN.g, t.cb * 0.92 * BARK_MEAN.b).lerp(BARK_MOSS, BARK_MOSS_SHARE);
      return true;
    },
    lobes: lobeData,
    trunkList,
    trunkObj: new Int32Array(trunkObjs),
    windAnchor: slot => treeWindAnchors.get(slot),
    objOfTree: treeId => objByTree.get(treeId) ?? -1,
    update, updateFeeding, setQuality,
    isOrthoFar: () => kit.orthoFar,
    fruitStats: () => ({ trees: fruitTrees.length, slots: fruitSlots.length, drawn: fruitMesh.count, tinted: fruitTrees.reduce((n, e) => n + (e.tint > 0 ? 1 : 0), 0), texelUploads, repacks }),
    cullStats() {
      const stats = culler.stats();
      let total = 0;
      for (const k of culler.kinds) {
        const split = rings.get(k);
        const far = split?.far, near = split?.near ?? k.shadow;
        const nearTris = near?.visible ? near.count*k.tris : 0;
        const tris = k.colour.visible ? nearTris + (far?.visible ? far.count*(far.geometry.index?.count ?? far.geometry.attributes.position.count)/3 : 0) : 0;
        stats.byKind[k.name].shadow = Math.round(tris/1000);
        total += tris;
      }
      stats.shadow = Math.round(total/1000);
      return stats;
    },
    cullSources() {
      const out: Record<string, { count: number; casts: boolean; matrices: Float32Array }> = {};
      for (const k of culler.kinds) out[k.name] = { count: k.total, casts: !!k.shadow, matrices: k.matrices };
      return out;
    },
  };
}

/** E: the far-orthographic understory state after a frame (output.ts farStrategyView, kept under its W1 name). */
export const orthoFarNext = farStrategyView;

type ScatterTerrain = Pick<Terrain, 'height' | 'trailAt' | 'surfaceAt' | 'origin' | 'poolDistance' | 'riverDistance'> &
  { river: Pick<Terrain['river'], 'width'> };

function trailHeight(terrain: ScatterTerrain, x: number, z: number) {
  return terrain.height(x, z) - 0.08 * terrain.trailAt(x, z);
}

export function seatFruit(terrain: ScatterTerrain, trunks: Float32Array, half: number,
  out: THREE.Vector3) {
  const { x, y: radius, z } = out;
  if (!Number.isFinite(x + z + radius) || Math.abs(x - terrain.origin[0]) > half || Math.abs(z - terrain.origin[1]) > half ||
      terrain.riverDistance(x, z) <= terrain.river.width + radius + 0.2 || terrain.poolDistance(x, z) <= radius + 0.05) return false;
  for (let i = 0; i < trunks.length; i += 4) {
    if ((trunks[i] - x) ** 2 + (trunks[i + 1] - z) ** 2 <= (trunks[i + 2] + radius + 0.05) ** 2) return false;
  }
  if (terrain.surfaceAt) {
    if (!terrain.surfaceAt(x, z, out)) return false;
  } else {
    out.set(trailHeight(terrain, x, z),
      trailHeight(terrain, x + 0.5, z) - trailHeight(terrain, x - 0.5, z),
      trailHeight(terrain, x, z + 0.5) - trailHeight(terrain, x, z - 0.5));
  }
  const slope2 = out.y * out.y + out.z * out.z;
  if (!(out.x > WATER_LEVEL && Number.isFinite(out.x) && slope2 <= 0.45 ** 2)) return false;
  out.set(x, out.x + radius * Math.sqrt(1 + slope2), z);
  return true;
}

function feedEntries() {
  return Array.from({ length: MAX_FEED }, () => ({
    id: -1, slot: -1, chimp: -1, distance: 0, x: 0, z: 0, strength: 0, active: false,
  }));
}

type Feeds = ReturnType<typeof feedEntries>;

function feedIndex(entries: Feeds, count: number, id: number) {
  for (let i = 0; i < count; i++) if (entries[i].id === id) return i;
  return -1;
}

function createScatter(kit: Pick<VegetationKit, 'fallenGeo' | 'fallenMaterial'>, group: THREE.Group,
  terrain: ScatterTerrain, trunks: Float32Array, half: number, seed: number, slots: ReadonlyMap<number, number>, dynamics?: PlantDynamics) {
  const offsets = new Map<number, Float64Array>();
  for (const id of slots.keys()) {
    const pieces = new Float64Array(6 * 4);
    for (let piece = 0; piece < 6; piece++) {
      const angle = 2 * Math.PI * fallenUnit(seed, id, piece, 71);
      const distance = 0.85 * Math.sqrt(fallenUnit(seed, id, piece, 72));
      pieces[piece * 4] = distance * Math.cos(angle);
      pieces[piece * 4 + 1] = distance * Math.sin(angle);
      pieces[piece * 4 + 2] = 0.035 + 0.030 * fallenUnit(seed, id, piece, 73);
      pieces[piece * 4 + 3] = 0.75 + 0.20 * fallenUnit(seed, id, piece, 74);
    }
    offsets.set(id, pieces);
  }
  const mesh = new THREE.InstancedMesh(kit.fallenGeo, kit.fallenMaterial, MAX_FEED * 6);
  mesh.name = 'fallen-fruit';
  mesh.count = 0;
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  const matrix = new THREE.Matrix4(), colour = new THREE.Color(), point = new THREE.Vector3();
  mesh.setColorAt(0, colour);
  const colours = mesh.instanceColor!;
  colours.setUsage(THREE.DynamicDrawUsage);
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  group.add(mesh);
  const palette = Array.from({ length: FRUIT_COLOURS.length + 1 }, (_, i) => {
    const rgb = clusterColour(FRUIT_COLOURS[i]?.[1] ?? FRUIT_COLOUR_DEFAULT);
    return new THREE.Color().setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
  });
  const ids = new Int32Array(MAX_FEED), last = new Int32Array(MAX_FEED);
  let trees: Tree[] | null = null, lastCount = -1;
  return (world: World, entries: Feeds, count: number, claim: boolean) => {
    let changed = claim || trees !== world.trees || lastCount !== count;
    for (let i = 0; i < count; i++) {
      let j = i;
      while (j > 0 && ids[j - 1] > entries[i].id) { ids[j] = ids[j - 1]; j--; }
      ids[j] = entries[i].id;
    }
    for (let i = 0; i < count; i++) if (ids[i] !== last[i]) changed = true;
    if (!changed) return;
    dynamics?.startScatter(mesh);
    const previousSize = lastCount;
    lastCount = count; trees = world.trees;
    let n = 0;
    for (let i = 0; i < count; i++) {
      const t = treeById(trees, ids[i]), pieces = offsets.get(ids[i]);
      const previous = last.indexOf(ids[i]);
      const fresh = previous < 0 || previous >= previousSize;
      const feeding = entries[feedIndex(entries, count, ids[i])];
      if (!t || !pieces) continue;
      let index = 0;
      while (index < FRUIT_COLOURS.length && !FRUIT_COLOURS[index][0].test(t.species)) index++;
      for (let j = 0; j < pieces.length; j += 4) {
        const x = t.position[0] + t.canopy * pieces[j], z = t.position[2] + t.canopy * pieces[j + 1];
        const radius = pieces[j + 2];
        if (!seatFruit(terrain, trunks, half, point.set(x, radius, z))) continue;
        matrix.elements[0] = matrix.elements[5] = matrix.elements[10] = radius;
        matrix.setPosition(point);
        mesh.setMatrixAt(n, matrix);
        dynamics?.piece(n, ids[i], j, fresh, feeding.x, t.height + terrain.height(t.position[0],t.position[2]), feeding.z, radius);
        colour.copy(palette[index]).multiplyScalar(pieces[j + 3]);
        mesh.setColorAt(n++, colour);
      }
    }
    last.set(ids);
    mesh.count = n;
    if (n) colours.needsUpdate = mesh.instanceMatrix.needsUpdate = true;
  };
}

export function createFeeding(kit: Pick<VegetationKit, 'fallenGeo' | 'fallenMaterial' | 'feedOwner'>, group: THREE.Group,
  uniforms: SharedUniforms, terrain: ScatterTerrain, trunks: Float32Array, slots: ReadonlyMap<number, number>,
  limbs: ReadonlyMap<number, readonly Limb[]>, bases: ReadonlyMap<number, { x: number; z: number; g: number }>,
  half: number, seed: number, dynamics?: PlantDynamics): Vegetation['updateFeeding'] {
  const scatter = createScatter(kit, group, terrain, trunks, half, seed, slots, dynamics);
  const act: DrawnAct = { action: 'forage', targetId: -1, about: false, way: 0 };
  const position = new THREE.Vector3(), anchor = new THREE.Vector3();
  let current = feedEntries(), previous = feedEntries(), previousCount = 0;

  function select(world: World, source: FeedSource, focus: THREE.Vector3) {
    let count = 0;
    for (let i = 0; i < world.chimps.length; i++) {
      const chimp = world.chimps[i];
      if (!chimp.alive || !source.drawnAct?.(chimp.id, act) || act.action !== 'forage' || act.about || act.way !== 0) continue;
      const id = act.targetId, slot = slots.get(id), base = bases.get(id), list = limbs.get(id);
      if (slot === undefined || !base || !list) continue;
      const tree = treeById(world.trees, id);
      if (!tree || !(cropShare(tree) > 0) || !source.getPosition(chimp.id, position) ||
          !Number.isFinite(position.x + position.y + position.z) ||
          position.y - base.g < Math.max(1, 0.45 * tree.height - 0.3) ||
          (position.x - base.x) ** 2 + (position.z - base.z) ** 2 > (tree.canopy + 0.3) ** 2 ||
          !selectedBranch(list, id, chimp.id, anchor) || !Number.isFinite(anchor.x + anchor.y + anchor.z)) continue;

      const distance = (base.x - focus.x) ** 2 + (base.z - focus.z) ** 2;
      let at = feedIndex(current, count, id);
      if (at >= 0) {
        if (current[at].chimp <= chimp.id) continue;
      } else {
        at = count;
        while (at > 0) {
          const other = current[at - 1];
          if (other.distance < distance || (other.distance === distance && other.id < id)) break;
          at--;
        }
        if (at === MAX_FEED) continue;
        count = Math.min(count + 1, MAX_FEED);
        const spare = current[count - 1];
        for (let j = count - 1; j > at; j--) current[j] = current[j - 1];
        current[at] = spare;
      }
      const entry = current[at];
      entry.id = id; entry.slot = slot; entry.chimp = chimp.id; entry.distance = distance; entry.active = true;
      let nearest = Infinity;
      for (let j = 0; j < list.length; j++) {
        const end = list[j].b, d = (end.x - anchor.x) ** 2 + (end.z - anchor.z) ** 2;
        if (d < nearest) { nearest = d; entry.x = end.x; entry.z = end.z; }
      }
    }
    return count;
  }

  return (world, source, focus, dt, reducedMotion) => {
    const claim = kit.feedOwner !== group;
    kit.feedOwner = group;
    const reader = group.visible && source?.drawnAct ? source : null;
    if (claim || !reader) previousCount = 0;
    const active = reader ? select(world, reader, focus) : 0;
    scatter(world, current, active, claim);
    let used = 0;
    if (!reducedMotion) {
      const attack = 1 - Math.exp(-dt / 0.08), decay = Math.exp(-dt / 0.16);
      for (; used < active; used++) {
        const entry = current[used], index = feedIndex(previous, previousCount, entry.id);
        const strength = index < 0 ? 0 : previous[index].strength;
        entry.strength = strength + (1 - strength) * attack;
      }
      for (let j = 0; j < previousCount && used < MAX_FEED; j++) {
        const old = previous[j], strength = old.strength * decay;
        if (strength < 0.01 || feedIndex(current, active, old.id) >= 0) continue;
        const entry = current[used++];
        entry.id = old.id; entry.slot = old.slot; entry.x = old.x; entry.z = old.z;
        entry.strength = strength; entry.active = false;
      }
    }
    for (let i = 0; i < MAX_FEED; i++) {
      const lane = uniforms.uFeed.value[i], entry = current[i];
      if (i < used) lane.set(entry.x, entry.z, entry.slot, entry.strength);
      else lane.set(0, 0, 0, 0);
    }
    uniforms.uFeedCount.value = previousCount = used;
    const swap = current; current = previous; previous = swap;
  };
}

// Window-local visual effects. Until a consumer takes a drop the ordinary
// scatter stays visible. Existing WebGL scenes need no dynamics subscriber.
class PlantDynamics implements DynamicsQueries {
  private serial = 0;
  private x = 0;
  private z = 0;
  private active = false;
  private readonly spans: { id: number; a: THREE.Vector3; b: THREE.Vector3; r: number; length: number }[];
  private readonly nearest = new Int32Array(MAX_VINES);
  private readonly distance = new Float64Array(MAX_VINES);
  private readonly pieces = Array.from({ length: MAX_FRUIT_DROPS }, () => ({
    id: -1, tree: -1, piece: -1, slot: -1, radius: 0, pos: new THREE.Vector3(), pending: false,
  }));
  private mesh?: THREE.InstancedMesh;
  private next = 0;
  dropped = 0;

  constructor(curves: {curve: THREE.Curve<THREE.Vector3>; radius: number}[]) {
    this.spans = curves.map(({curve, radius}) => {
      const a = curve.getPoint(0), b = curve.getPoint(1);
      return { id: Math.floor(placeHash(a.x, a.z, 85) * 0x7fffffff), a, b, r: radius, length: curve.getLength() };
    });
  }

  begin(serial: number, x: number, z: number, rate: number, reset: boolean) {
    this.serial = serial; this.x = x; this.z = z;
    this.active = rate > 0 && rate <= 180;
    if (!reset && rate <= 180) return;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      if (p.id >= 0 && p.slot >= 0) this.scale(p.slot, p.radius);
      p.id = -1; p.pending = false;
    }
  }

  vineAnchors(out: VineAnchors) {
    out.serial = this.serial;
    let count = 0;
    for (let i = 0; this.active && i < this.spans.length; i++) {
      const a = this.spans[i].a, b = this.spans[i].b;
      const d = Math.min((a.x-this.x)**2 + (a.z-this.z)**2, (b.x-this.x)**2 + (b.z-this.z)**2);
      if (d > 625) continue;
      let j = count;
      while (j && this.distance[j-1] > d) {
        if (j < MAX_VINES) { this.distance[j] = this.distance[j-1]; this.nearest[j] = this.nearest[j-1]; }
        j--;
      }
      if (j < MAX_VINES) {
        this.nearest[j] = i; this.distance[j] = d;
        count = Math.min(MAX_VINES, count + 1);
      }
    }
    // The caller's retained slots survive a field-window change.
    for (let i = 0; i < MAX_VINES; i++) {
      let j = 0;
      while (j < count && this.spans[this.nearest[j]].id !== out.ids[i]) j++;
      if (j === count) out.ids[i] = -1;
    }
    out.count = count; out.ends.fill(0);
    for (let k = 0; k < count; k++) {
      const v = this.spans[this.nearest[k]];
      let i = out.ids.indexOf(v.id);
      if (i < 0) i = out.ids.indexOf(-1);
      out.ids[i] = v.id;
      v.a.toArray(out.ends, i*8); out.ends[i*8+3] = v.r;
      v.b.toArray(out.ends, i*8+4); out.ends[i*8+7] = v.length;
    }
  }

  startScatter(mesh: THREE.InstancedMesh) {
    this.mesh = mesh;
    for (const p of this.pieces) p.slot = -1;
  }

  piece(slot: number, tree: number, piece: number, fresh: boolean, x: number, y: number, z: number, radius: number) {
    let free = -1;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      if (p.id < 0 && !p.pending) { free = i; continue; }
      if (p.tree === tree && p.piece === piece) {
        p.slot = slot;
        if (p.id >= 0) this.scale(slot, 0);
        return;
      }
    }
    if (!fresh || !this.active) return;
    if (free < 0) { this.dropped++; return; }
    const p = this.pieces[free];
    p.tree = tree; p.piece = piece; p.slot = slot; p.radius = radius;
    p.pos.set(x, y, z); p.pending = true;
  }

  private scale(slot: number, radius: number) {
    const attr = this.mesh!.instanceMatrix, a = attr.array, i = slot * 16;
    a[i] = a[i+5] = a[i+10] = radius;
    attr.needsUpdate = true;
  }

  fruitDrops(out: FruitEvents) {
    out.count = 0;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      if (!p.pending) continue;
      p.pending = false;
      if (p.slot < 0 || !this.active) continue;
      if (this.next >= 0x1000000) { this.dropped++; continue; }
      const offset = 8*out.count++, data = out.data;
      p.pos.toArray(data, offset);
      data[offset+3] = p.radius;
      data[offset+4] = 0.4 * (placeHash(p.tree, p.piece, 80) - 0.5);
      data[offset+5] = 0; data[offset+6] = 0.4 * (placeHash(p.tree, p.piece, 81) - 0.5);
      data[offset+7] = p.id = this.next++;
      this.scale(p.slot, 0);
    }
  }

  fruitSettled(id: number, x: number, y: number, z: number) {
    if (id < 0 || !Number.isFinite(x+y+z)) return;
    for (let i = 0; i < this.pieces.length; i++) {
      const p = this.pieces[i];
      if (p.id !== id) continue;
      p.id = -1;
      if (p.slot < 0) return;
      const a = this.mesh!.instanceMatrix.array, j = p.slot * 16;
      a[j+12] = x; a[j+13] = y; a[j+14] = z;
      this.scale(p.slot, p.radius);
      return;
    }
  }
}
