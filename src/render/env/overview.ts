import * as THREE from 'three';
import type { World } from '../../types';
import { MAX_TROOPS, Owner, patchMaterial, prefixUploader, ScalarUniform, type FieldFruitUniform, type SharedUniforms } from './shared';
import { CANOPY_BROAD, CANOPY_HASH, FIELD_CANOPY_COLOR, FIELD_FRUIT_PARS, FIELD_FRUIT_TINT, FIELD_FRUIT_UV, createBaseHeight, createCanopyHeight, type RiverInfo } from './terrain';
import { approach, partyMarkerPx } from './field';
import { createCanopyComposition } from './canopy-composition';
import { hyp2 } from '../fastmath';
import {
  FRUIT_COLOURS, FRUIT_COLOUR_DEFAULT, MARK_SPECIES, cropShare, crownTint, packFieldFruit, splatFieldSample, tintColour,
  MARK_STRIDE, FRUIT_CELL_M, FRUIT_MAX_CELLS, FRUIT_MAX_TREES, FRUIT_SCAN_FRAMES, cellMarkPx, cellWeightForView, createFruitMarks, cropSignaturePart, fruitMarks, mapLayerWeight, markColour, toHex, treeMarkPx } from './fruit';
import { preToneMapped } from '../creatures/util';
import { ACTIVITY_NAMES, GOAL_CALL, GOAL_NONE, GOAL_TREE, createPartyMap, heardLevel, updatePartyMap, type PartyMap } from './party-map';
import { createCallArcs, createGlyphAtlas, createMarkerMaterial, createPartyLines } from './party-marks';

// Field-view overview (C5b; docs/realism-design.md §5.1): the whole ~8 km map at km scale. A canopy surface (the far
// canopy's crown field) with a hole where the detailed window's
// canopy ring takes over; community ranges drawn into it with a pixel-wide edge; the stream as a map line; and one
// marker per party, sized in screen pixels, at a smoothed party anchor. Stylizations (map overlays): the stream line
// and party markers are drawn above the canopy so they read at km scale. Render-only: reads World, never writes it.
// Stage W10: a party marker also says what the party is doing (party-map.ts works it out, party-marks.ts draws it:
// activity, size, heading, a gold rim for a model-driven member, a tick when its members have just heard a call), each
// party leaves a trail of its last half simulated hour and a dashed line to its goal, and a call draws an arc out to
// its audible radius. The trails, goal lines and arcs are also drawn in the strategy view (any orthographic frame).

export interface OverviewFrame {
  /** 0..1 how much the overview shows (0: the window only). */
  weight: number;
  camera: THREE.Camera; dt: number;
  selectedId: number | null; highlightTroopId: number | null;
  /** Viewport size in CSS pixels. */
  viewW: number; viewH: number;
}
export interface Overview {
  group: THREE.Group;
  /** The detailed window's canopy ring covers radius r around (x, z); r = 0 draws the whole map. */
  setHole(x: number, z: number, r: number): void;
  update(world: World, frame: OverviewFrame): void;
  /** Member id of the party marker under CSS pixel (x, y), or null. */
  pick(x: number, y: number, camera: THREE.Camera, viewW: number, viewH: number): number | null;
  /** Party markers drawn (diagnostics and probes). */
  readonly markers: number;
  /** Stage W10: the tracker behind the marks (read-only), and what the map layer drew last (probes; allocates). */
  readonly partyMap: PartyMap;
  readout(): OverviewReadout;
  dispose(): void;
}
/** What the map layer drew, for probes and captures (stage W10). */
export interface OverviewReadout {
  ortho: boolean; weight: number; markers: number;
  marks: { id: number; troopId: number; members: number; activity: string; headingDeg: number | null; modelDriven: boolean; goal: { kind: 'tree' | 'call'; id: number; x: number; z: number } | null; heard: number; heardIn: number | null }[];
  arcs: { id: number; kind: string; x: number; z: number; radius: number; drawn: number; age: number }[];
  trails: { slots: number; segments: number }; goalLines: number;
}

const MAX_MARKERS = 256;
const GRID = 256;

// Bake once on the map lattice. The moving cap samples the same two
// triangles as the canopy, including their shared diagonal at u+v=1.
export function overviewRelief(size: number, base: (x: number, z: number) => number, river: readonly THREE.Vector3[]) {
  const step = size/GRID, n = GRID+1, half = size/2;
  const heights = new Float32Array(n*n), stream = new Float32Array(n*n);
  const colors = new Float32Array(n*n*3);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++)
    heights[j*n+i] = base(i*step-half,j*step-half);
  // Stream points are 80 cm apart. Splat every eighth point into a
  // 120 m corridor, taking the closest contribution even at meanders.
  const reach = 120/step;
  for (let k = 0; k < river.length; k += 8) {
    const u = (river[k].x+half)/step, v = (river[k].z+half)/step;
    for (let j = Math.max(0,Math.ceil(v-reach)); j <= Math.min(GRID,v+reach); j++)
      for (let i = Math.max(0,Math.ceil(u-reach)); i <= Math.min(GRID,u+reach); i++) {
        const d = ((i-u)**2 + (j-v)**2)/(reach*reach);
        stream[j*n+i] = Math.max(stream[j*n+i],1-THREE.MathUtils.smoothstep(d,0,1));
      }
  }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const k = j*n+i, l = heights[i ? k-1 : k], r = heights[i < GRID ? k+1 : k];
    const t = heights[j ? k-n : k], b = heights[j < GRID ? k+n : k];
    // Exaggerated hillshade (×2.1) and a deeper valley term, so drainage reads through the canopy mosaic at km scale.
    const nx = (l-r)*2.1/step, nz = (t-b)*2.1/step;
    const light = (1-0.48*nx-0.35*nz)/Math.sqrt(1+nx*nx+nz*nz);
    const valley = THREE.MathUtils.smoothstep((l+r+t+b)*0.25-heights[k],0.05,3.0);
    const edge = THREE.MathUtils.smoothstep(Math.min(i,j,GRID-i,GRID-j)*step,0,240);
    const shade = THREE.MathUtils.lerp(0.76,light*(1-0.3*valley),edge);
    const wet = stream[k]*edge;
    colors[k*3] = shade*(1-0.24*wet);
    colors[k*3+1] = shade*(1-0.09*wet);
    colors[k*3+2] = shade*(1+0.13*wet);
  }
  return { colors, heights, sample(x: number, z: number, out: Float32Array, offset: number) {
    const u = THREE.MathUtils.clamp((x+half)/step,0,GRID), v = THREE.MathUtils.clamp((z+half)/step,0,GRID);
    const i = Math.min(GRID-1,Math.floor(u)), j = Math.min(GRID-1,Math.floor(v));
    const a = u-i, b = v-j, k = 3*(j*n+i);
    for (let c = 0; c < 3; c++) {
      const m = k+c;
      out[offset+c] = a+b <= 1 ? colors[m]*(1-a-b)+colors[m+3]*a+colors[m+3*n]*b
        : colors[m+3*(n+1)]*(a+b-1)+colors[m+3]*(1-b)+colors[m+3*n]*(1-a);
    }
  }};
}

/** `mapHalf` (m, optional): half the map's side. With it, the outer band fades to the lit matte (uOverviewMatte, the
 * colour the sky backdrop also ends on) as the overview shows, a deliberate survey border instead of a straight green cut
 * against the sky. 0 leaves the edge as it was. */
export function createOverviewCanopy(owner: Owner, uniforms: SharedUniforms,
  holeU: THREE.IUniform<THREE.Vector3>, weightU: THREE.IUniform<number>, transparent: boolean, mapHalf = 0) {
  const canopyMaterial = owner.own(new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.9, vertexColors: uniforms.uBiome.effects.relief, side: THREE.DoubleSide, transparent, depthWrite: !transparent }));
  patchMaterial(canopyMaterial, uniforms, { overview: { hole: holeU, weight: weightU, half: mapHalf }, cloud: true, wet: 0.6 });
  const basePatch = canopyMaterial.onBeforeCompile;
  canopyMaterial.onBeforeCompile = (shader, renderer) => {
    basePatch.call(canopyMaterial, shader, renderer);
    Object.assign(shader.uniforms, { uHole: holeU, uOverviewW: weightU, uFieldFruitParams: uniforms.uFieldFruit.params, uMapHalf: { value: mapHalf }, uMatte: uniforms.uOverviewMatte });
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', `${CANOPY_HASH}${FIELD_FRUIT_PARS}
        uniform vec3 uHole; uniform float uOverviewW; uniform float uMapHalf; uniform vec3 uMatte;
        uniform vec4 uTroops[ ${MAX_TROOPS} ]; uniform vec3 uTroopColors[ ${MAX_TROOPS} ]; uniform int uTroopCount;
        void main() {
          ${FIELD_FRUIT_UV}
          if ( uHole.z > 0.0 && length( vEnvWorld.xz - uHole.xy ) < uHole.z ) discard;`)
      .replace('#include <color_fragment>', FIELD_CANOPY_COLOR + CANOPY_BROAD + '\n#include <color_fragment>\n' + FIELD_FRUIT_TINT + /* glsl */`
        // Community ranges (map overlay): a faint fill and an edge about 1.5 px wide at any zoom.
        vec3 ovEdge = vec3( 0.0 );
        if ( uOverviewW > 0.001 ) {
          for ( int i = 0; i < ${MAX_TROOPS}; i ++ ) {
            if ( i >= uTroopCount ) break;
            vec4 t = uTroops[ i ];
            float d = length( vEnvWorld.xz - t.xy ) - t.z;
            float px = max( fwidth( d ), 1e-3 );
            float edge = 1.0 - smoothstep( 0.8 * px, 2.2 * px, abs( d ) );
            float fill = 1.0 - smoothstep( - px, px, d );
            diffuseColor.rgb = mix( diffuseColor.rgb, uTroopColors[ i ] * 0.22, fill * 0.22 * uOverviewW * ( 0.6 + t.w ) );
            ovEdge += uTroopColors[ i ] * edge * ( 0.45 + t.w * 0.6 );
          }
        }
        // Survey border: over the outer 420 m the canopy desaturates and darkens, then its last 140 m turn to the lit
        // matte (after emission and fog, below) so the border follows day and night and meets the sky without a seam.
        float ovRim = uMapHalf - max( abs( vEnvWorld.x ), abs( vEnvWorld.z ) );
        float ovBand = uMapHalf > 0.0 ? ( 1.0 - smoothstep( 0.0, 420.0, ovRim ) ) * uOverviewW : 0.0;
        float ovMatte = uMapHalf > 0.0 ? ( 1.0 - smoothstep( 0.0, 140.0, ovRim ) ) * uOverviewW : 0.0;
        diffuseColor.rgb = mix( diffuseColor.rgb, vec3( dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ) ) * vec3( 0.92, 0.97, 0.86 ) * 0.8, ovBand * 0.8 );
        ovEdge *= 1.0 - 0.7 * ovBand;
      `)
      .replace('#include <normal_fragment_maps>', /* glsl */`
        normal = normalize( ( viewMatrix * vec4( normalize( mix( vEnvNormal, farDomeN, lod * 0.85 * ( 1.0 - farWall ) ) ), 0.0 ) ).xyz );
      `)
      .replace('#include <emissivemap_fragment>', /* glsl */`
        #include <emissivemap_fragment>
        totalEmissiveRadiance += ovEdge * uOverviewW;
      `)
      .replace('#include <fog_fragment>', /* glsl */`
        #include <fog_fragment>
        gl_FragColor.rgb = mix( gl_FragColor.rgb, uMatte, ovMatte );
      `);
  };
  const baseKey = canopyMaterial.customProgramCacheKey;
  canopyMaterial.customProgramCacheKey = () => baseKey.call(canopyMaterial) +
    (transparent ? ':mgogo-overview-canopy-v4-cap' : ':mgogo-overview-canopy-v4-opaque');
  return canopyMaterial;
}

// The WebGPU overview, cap and every streamed ring share one scene texture.
// Defer the bake until a renderer requests it, before EnvOwner counts its maps.
type Composition = ReturnType<typeof createCanopyComposition>;
const fields = new WeakMap<SharedUniforms, () => Composition>();

export function canopyComposition(uniforms: SharedUniforms) {
  return fields.get(uniforms)?.();
}

export function prepareCanopy(uniforms: SharedUniforms, owner: Owner, world: World, river: RiverInfo) {
  let field: Composition | undefined;
  const load = () => {
    if (!field) {
      field = createCanopyComposition(world,river);
      owner.own(field.texture);
    }
    return field;
  };
  fields.set(uniforms,load);
  owner.own({ dispose() { if (fields.get(uniforms) === load) fields.delete(uniforms); } });
}

export function createOverview(world: World, river: RiverInfo, uniforms: SharedUniforms, owner: Owner, container: HTMLElement): Overview {
  const group = new THREE.Group();
  group.name = 'field-overview';
  prepareCanopy(uniforms,owner,world,river);
  const baseHeight = createBaseHeight(world.seed), canopyHeight = createCanopyHeight(world.seed);
  const canopyTop = (x: number, z: number) => baseHeight(x, z) - 1.5 + canopyHeight(x, z);
  const half = world.size / 2;

  // --- Canopy surface over the whole map (~31 m spacing).
  const relief = uniforms.uBiome.effects.relief ? overviewRelief(world.size, baseHeight, river.points) : null;
  const positions = new Float32Array((GRID + 1) * (GRID + 1) * 3);
  const index: number[] = [];
  for (let j = 0; j <= GRID; j++) for (let i = 0; i <= GRID; i++) {
    const x = -half + i / GRID * world.size, z = -half + j / GRID * world.size, k = (j * (GRID + 1) + i) * 3;
    positions[k] = x; positions[k + 1] = relief ? relief.heights[k/3] - 1.5 + canopyHeight(x,z) : canopyTop(x,z); positions[k + 2] = z;
    if (i > 0 && j > 0) { const a = (j - 1) * (GRID + 1) + i - 1, b = a + 1, c = a + GRID + 1, d = c + 1; index.push(a, c, b, b, c, d); }
  }
  const canopyGeometry = owner.own(new THREE.BufferGeometry());
  canopyGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (relief) canopyGeometry.setAttribute('color', new THREE.BufferAttribute(relief.colors,3));
  canopyGeometry.setIndex(index);
  canopyGeometry.computeVertexNormals();
  const hole = { value: new THREE.Vector3(0, 0, 0) };
  const noHole = { value: new THREE.Vector3(0, 0, 0) };
  // The one overview weight per frame (the sky reads the same uniform).
  const weightU = uniforms.uOverviewWeight;
  const canopyMaterial = createOverviewCanopy(owner, uniforms, hole, weightU, false, half);
  const canopy = new THREE.Mesh(canopyGeometry, canopyMaterial);
  canopy.name = 'overview-canopy';
  canopy.receiveShadow = true;
  canopy.frustumCulled = false;
  group.add(canopy);

  // --- Cross-fade cap: while the view zooms out over the detailed window, the overview canopy fades in over it (a
  // transparent disc 1 m above the window's canopy ring), so the window dissolves into the map instead of popping.
  const CAP_R = 1300, CAP_RINGS = 40, CAP_AROUND = 160;
  const capPositions = new Float32Array((CAP_RINGS + 1) * (CAP_AROUND + 1) * 3), capIndex: number[] = [];
  for (let i = 0; i < CAP_RINGS; i++) for (let j = 0; j < CAP_AROUND; j++) {
    const a0 = i * (CAP_AROUND + 1) + j, a1 = a0 + 1, b0 = a0 + CAP_AROUND + 1, b1 = b0 + 1;
    capIndex.push(a0, a1, b0, a1, b1, b0);
  }
  const capGeometry = owner.own(new THREE.BufferGeometry());
  const capAttr = new THREE.BufferAttribute(capPositions, 3);
  capGeometry.setAttribute('position', capAttr);
  const capColors = relief ? new THREE.BufferAttribute(new Float32Array(capPositions.length),3) : null;
  if (capColors) capGeometry.setAttribute('color',capColors);
  capGeometry.setIndex(capIndex);
  const capMaterial = createOverviewCanopy(owner, uniforms, noHole, weightU, true, half);
  const cap = new THREE.Mesh(capGeometry, capMaterial);
  cap.name = 'overview-cap';
  cap.frustumCulled = false;
  cap.renderOrder = 6;
  cap.visible = false;
  group.add(cap);
  let capX = NaN, capZ = NaN;
  function buildCap(ox: number, oz: number) {
    capX = ox; capZ = oz;
    for (let i = 0; i <= CAP_RINGS; i++) {
      // Rings densest near the window (where the canopy ring rises), coarser outward.
      const r = CAP_R * Math.pow(i / CAP_RINGS, 1.6);
      for (let j = 0; j <= CAP_AROUND; j++) {
        const a = j / CAP_AROUND * Math.PI * 2, x = ox + Math.cos(a) * r, z = oz + Math.sin(a) * r, k = (i * (CAP_AROUND + 1) + j) * 3;
        if (capColors) relief!.sample(x,z,capColors.array as Float32Array,k);
        capPositions[k] = x; capPositions[k + 1] = Math.max(canopyTop(x, z), baseHeight(x, z) + 14) + 1; capPositions[k + 2] = z;
      }
    }
    if (capColors) capColors.needsUpdate = true;
    capAttr.needsUpdate = true;
    capGeometry.computeVertexNormals();
  }

  // --- Stream: a line at least ~1.2 px wide, just above the canopy (map overlay).
  const step = 10, pts: number[] = [], sides: number[] = [], normals: number[] = [], widths: number[] = [], idx: number[] = [];
  let rows = 0;
  for (let i = 0; i < river.points.length; i += step) {
    const p = river.points[i], t = river.tangents[i];
    if (Math.abs(p.x) > half || Math.abs(p.z) > half) { rows = 0; continue; }
    const y = canopyTop(p.x, p.z) + 1.5;
    for (const s of [-1, 1]) { pts.push(p.x, y, p.z); sides.push(s); normals.push(-t.z, t.x); widths.push(river.halfWidth[i] ?? river.width); }
    const n = pts.length / 3;
    if (rows > 0) { const k = n - 2; idx.push(k - 2, k - 1, k, k - 1, k + 1, k); }
    rows++;
  }
  const streamGeometry = owner.own(new THREE.BufferGeometry());
  streamGeometry.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  streamGeometry.setAttribute('aSide', new THREE.Float32BufferAttribute(sides, 1));
  streamGeometry.setAttribute('aNrm', new THREE.Float32BufferAttribute(normals, 2));
  streamGeometry.setAttribute('aWidth', new THREE.Float32BufferAttribute(widths, 1));
  streamGeometry.setIndex(idx);
  const pixelWorld = { value: 1 };
  // Daylight 0..1 (markers and the stream casing).
  const dayU = { value: 1 };
  const streamMaterial = owner.own(new THREE.ShaderMaterial({
    uniforms: { uPx: pixelWorld, uW: weightU, uHole: hole, uMapHalf: { value: half }, uDay: dayU },
    vertexShader: /* glsl */`
      attribute float aSide; attribute vec2 aNrm; attribute float aWidth;
      uniform float uPx; varying vec2 vXZ; varying float vAcross; varying float vCore;
      void main() {
        float w = max( aWidth, uPx * 1.3 );
        // A pale casing about 0.8 px wide each side keeps the line's contrast over dark range fills and bright range
        // edges alike; the blue core keeps its width and colour.
        float cased = w + uPx * 0.8;
        vec3 p = position + vec3( aNrm.x, 0.0, aNrm.y ) * aSide * cased;
        vXZ = p.xz; vAcross = aSide; vCore = w / cased;
        gl_Position = projectionMatrix * viewMatrix * vec4( p, 1.0 );
      }`,
    fragmentShader: /* glsl */`
      uniform float uW; uniform vec3 uHole; uniform float uMapHalf; uniform float uDay; varying vec2 vXZ; varying float vAcross; varying float vCore;
      void main() {
        if ( uHole.z > 0.0 && length( vXZ - uHole.xy ) < uHole.z ) discard;
        float a = abs( vAcross ), aw = max( fwidth( a ), 1e-4 );
        float core = 1.0 - smoothstep( vCore - aw, vCore, a );
        float rim = 1.0 - smoothstep( 0.0, 140.0, uMapHalf - max( abs( vXZ.x ), abs( vXZ.y ) ) );
        vec3 col = mix( vec3( 0.42, 0.5, 0.44 ), vec3( 0.045, 0.13, 0.21 ), core );
        // The casing is unlit: at low daylight it drops to about half strength so it stays an outline, not a silver
        // band, while the blue core keeps full strength.
        gl_FragColor = vec4( col, uW * mix( mix( 0.22, 0.45, smoothstep( 0.1, 0.6, uDay ) ), 0.95, core ) * ( 1.0 - rim ) );
      }`,
    transparent: true, depthWrite: false, depthTest: false, fog: false,
  }));
  const stream = new THREE.Mesh(streamGeometry, streamMaterial);
  stream.name = 'overview-stream';
  stream.frustumCulled = false;
  stream.renderOrder = 7;
  group.add(stream);

  // --- Party markers: one screen-sized disc per party, community colour, dark rim; the selected animal's party ringed.
  // Stage W10: the disc also carries the party's activity, size, heading, a gold rim and a heard tick (party-marks.ts).
  const quad = owner.own(new THREE.InstancedBufferGeometry());
  quad.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0], 3));
  quad.setIndex([0, 1, 2, 2, 1, 3]);
  const centreData = new Float32Array(MAX_MARKERS * 3), styleData = new Float32Array(MAX_MARKERS * 4), colorData = new Float32Array(MAX_MARKERS * 3);
  const infoData = new Float32Array(MAX_MARKERS * 4), headData = new Float32Array(MAX_MARKERS * 2);
  const centreAttr = new THREE.InstancedBufferAttribute(centreData, 3).setUsage(THREE.DynamicDrawUsage);
  const styleAttr = new THREE.InstancedBufferAttribute(styleData, 4).setUsage(THREE.DynamicDrawUsage);
  const colorAttr = new THREE.InstancedBufferAttribute(colorData, 3).setUsage(THREE.DynamicDrawUsage);
  const infoAttr = new THREE.InstancedBufferAttribute(infoData, 4).setUsage(THREE.DynamicDrawUsage);
  const headAttr = new THREE.InstancedBufferAttribute(headData, 2).setUsage(THREE.DynamicDrawUsage);
  quad.setAttribute('aCentre', centreAttr); quad.setAttribute('aStyle', styleAttr); quad.setAttribute('aColor', colorAttr);
  quad.setAttribute('aInfo', infoAttr); quad.setAttribute('aHead', headAttr);
  quad.instanceCount = 0;
  const viewport = { value: new THREE.Vector2(1440, 900) };
  const markerMaterial = owner.own(createMarkerMaterial(viewport, weightU, owner.own(createGlyphAtlas()), dayU));
  const markerMesh = new THREE.Mesh(quad, markerMaterial);
  markerMesh.name = 'overview-parties';
  markerMesh.frustumCulled = false;
  markerMesh.renderOrder = 9;
  group.add(markerMesh);

  // --- Stage W10: trails and goal lines (one ribbon buffer for every party) and call arcs, under the markers; and the
  // tracker that works out what they show (party-map.ts). On the ground in the strategy view, above the canopy on the map.
  const heights = { ground: baseHeight, top: canopyTop };
  const partyLines = createPartyLines(owner, heights), callArcs = createCallArcs(owner, heights);
  group.add(partyLines.mesh, callArcs.mesh);
  const partyMap = createPartyMap();
  let linesVersion = -1, linesHighlight: number | null = null, lastOrtho = false, lastWeight = 0;

  // --- Community names at their range centres (DOM, positioned per frame with transforms; no layout reads).
  const labelRoot = document.createElement('div');
  labelRoot.className = 'mg-ov-root';
  labelRoot.setAttribute('aria-hidden', 'true');
  Object.assign(labelRoot.style, { position: 'absolute', inset: '0', pointerEvents: 'none', overflow: 'hidden', zIndex: '1' });
  container.appendChild(labelRoot);
  const labels = world.troops.slice(0, MAX_TROOPS).map(t => {
    const el = document.createElement('div');
    el.textContent = t.name;
    Object.assign(el.style, {
      position: 'absolute', left: '0', top: '0', font: '600 12px/1.2 system-ui, sans-serif', letterSpacing: '0.02em', color: '#e9ede9',
      background: 'rgba(12, 14, 13, 0.62)', padding: '3px 8px', borderRadius: '4px', whiteSpace: 'nowrap', willChange: 'transform',
      borderLeft: `3px solid ${t.color}`, opacity: '0', transition: 'opacity 0.2s',
      // Constant transform fed by --ox/--oy: rewriting inline transforms per frame slows Chrome's style recalc until GC.
      transform: 'translate(var(--ox,0px), var(--oy,0px)) translate(-50%, -50%)',
    });
    labelRoot.appendChild(el);
    return { el, troopId: t.id, shown: false, px: -1, py: -1 };
  });

  const anchors = new Map<number, { x: number; z: number; seen: number }>();
  // Community colours by id, rebuilt only when the community list changes.
  const colours = new Map<number, THREE.Color>();
  let colourKey: World['troops'] | null = null, colourLen = -1;
  const fallbackColour = new THREE.Color('#cccccc');
  const tmp = new THREE.Vector3(), col = new THREE.Color();
  let frameNo = 0, count = 0;
  const markerFirst = new Int32Array(MAX_MARKERS);   // first living member of each marker's party this frame
  const colourOf = (troopId: number) => colours.get(troopId) ?? fallbackColour;

  function update(w: World, f: OverviewFrame) {
    frameNo++;
    // In the scene sky.setOverviewWeight has already written this frame's weight; standalone callers rely on this write.
    if (weightU.value !== f.weight) weightU.value = f.weight;
    group.visible = true;
    const cam = f.camera as THREE.OrthographicCamera;
    // World metres per CSS pixel at the focus (the stream line's minimum width).
    pixelWorld.value = cam.isOrthographicCamera ? (cam.top - cam.bottom) / cam.zoom / Math.max(1, f.viewH) : 1;
    viewport.value.set(Math.max(1, f.viewW), Math.max(1, f.viewH));
    stream.visible = markerMesh.visible = f.weight > 0.01;
    // The cap fades in over the second half of the band, while the window is still drawn under it.
    const capAlpha = Math.min(1, Math.max(0, (f.weight - 0.3) / 0.7));
    cap.visible = hole.value.z > 0 && capAlpha > 0.005;
    capMaterial.opacity = capAlpha;
    // Stage W10: follow the world in every view (so the trails are there when the view zooms out); the marks are
    // refreshed a few times a second inside, and the line buffer only when they were.
    const now = performance.now() / 1000;
    updatePartyMap(partyMap, w, now);
    const ortho = cam.isOrthographicCamera === true, lift = f.weight;
    dayU.value = Math.min(1, Math.max(0, w.environment.daylight));
    lastOrtho = ortho; lastWeight = f.weight;
    if (colourKey !== w.troops || colourLen !== w.troops.length) { colourKey = w.troops; colourLen = w.troops.length; colours.clear(); for (const t of w.troops) colours.set(t.id, new THREE.Color(t.color)); }
    partyLines.uniforms.uPx.value = callArcs.uniforms.uPx.value = pixelWorld.value;
    partyLines.uniforms.uLift.value = callArcs.uniforms.uLift.value = lift;
    // Quieter among the animals of the strategy view than on the map: 0.4 at a frame of 60 m, 0.7 at 260 m, 1 on the map.
    const hfNow = pixelWorld.value * Math.max(1, f.viewH), near = Math.min(1, Math.max(0, (hfNow - 60) / 200));
    partyLines.uniforms.uA.value = 0.4 + 0.3 * near * near * (3 - 2 * near) + 0.3 * lift;
    if (ortho && (linesVersion !== partyMap.version || linesHighlight !== f.highlightTroopId)) { linesVersion = partyMap.version; linesHighlight = f.highlightTroopId; partyLines.rebuild(partyMap, w.time, colourOf, f.highlightTroopId); }
    partyLines.mesh.visible = ortho && partyLines.segments > 0;
    if (ortho) callArcs.update(partyMap.calls, now); else callArcs.mesh.visible = false;
    count = 0;
    if (f.weight > 0.01) {
      const sc = f.selectedId !== null ? partyMap.byId[f.selectedId] : undefined;
      for (let i = 0; i < partyMap.n && count < MAX_MARKERS; i++) {
        const m = partyMap.marks[i];
        let a = anchors.get(m.id);
        if (!a) anchors.set(m.id, a = { x: m.x, z: m.z, seen: frameNo });
        a.x = approach(a.x, m.x, f.dt, 0.5); a.z = approach(a.z, m.z, f.dt, 0.5); a.seen = frameNo;
        const g = baseHeight(a.x, a.z), top = canopyTop(a.x, a.z) + 4;
        centreData[count * 3] = a.x; centreData[count * 3 + 1] = g + (top - g) * lift; centreData[count * 3 + 2] = a.z;
        const selected = sc !== undefined && sc.alive && sc.partyId === m.id && sc.troopId === m.troopId ? 1 : 0;
        const dim = f.highlightTroopId !== null && f.highlightTroopId !== m.troopId ? 0.35 : 1;
        styleData[count * 4] = partyMarkerPx(m.count); styleData[count * 4 + 1] = selected; styleData[count * 4 + 2] = dim; styleData[count * 4 + 3] = m.activity;
        col.copy(colours.get(m.troopId) ?? fallbackColour);
        colorData[count * 3] = col.r; colorData[count * 3 + 1] = col.g; colorData[count * 3 + 2] = col.b;
        infoData[count * 4] = m.count; infoData[count * 4 + 1] = m.model ? 1 : 0; infoData[count * 4 + 2] = heardLevel(m.heardAt, now); infoData[count * 4 + 3] = m.goalKind === GOAL_CALL ? 1 : 0;
        headData[count * 2] = m.headX; headData[count * 2 + 1] = m.headZ;
        markerFirst[count++] = m.firstId;
      }
      if (anchors.size > 4 * Math.max(8, partyMap.n)) for (const [id, a] of anchors) if (a.seen !== frameNo) anchors.delete(id);
      centreAttr.needsUpdate = styleAttr.needsUpdate = colorAttr.needsUpdate = infoAttr.needsUpdate = headAttr.needsUpdate = true;
      centreAttr.clearUpdateRanges(); centreAttr.addUpdateRange(0, count * 3);
      styleAttr.clearUpdateRanges(); styleAttr.addUpdateRange(0, count * 4);
      colorAttr.clearUpdateRanges(); colorAttr.addUpdateRange(0, count * 3);
      infoAttr.clearUpdateRanges(); infoAttr.addUpdateRange(0, count * 4);
      headAttr.clearUpdateRanges(); headAttr.addUpdateRange(0, count * 2);
    }
    quad.instanceCount = count;

    // Community labels fade in with the overview.
    const showLabels = f.weight > 0.5;
    for (const l of labels) {
      const t = w.troops.find(x => x.id === l.troopId);
      if (!t) continue;
      if (showLabels) {
        // At the range's north edge, clear of the party banners that gather near the centre.
        tmp.set(t.center[0], canopyTop(t.center[0], t.center[2] - t.radius), t.center[2] - t.radius).project(f.camera);
        const on = tmp.z < 1 && Math.abs(tmp.x) < 1.1 && Math.abs(tmp.y) < 1.1;
        const px = Math.round((tmp.x * 0.5 + 0.5) * f.viewW), py = Math.round((-tmp.y * 0.5 + 0.5) * f.viewH);
        if (on && px !== l.px) { l.px = px; l.el.style.setProperty('--ox', `${px}px`); }
        if (on && py !== l.py) { l.py = py; l.el.style.setProperty('--oy', `${py}px`); }
        if (on !== l.shown) { l.shown = on; l.el.style.opacity = on ? '1' : '0'; }
      } else if (l.shown) { l.shown = false; l.el.style.opacity = '0'; }
    }
  }

  function pick(x: number, y: number, camera: THREE.Camera, viewW: number, viewH: number): number | null {
    let best: number | null = null, bestD = Infinity;
    for (let k = 0; k < count; k++) {
      tmp.set(centreData[k * 3], centreData[k * 3 + 1], centreData[k * 3 + 2]).project(camera);
      const sx = (tmp.x * 0.5 + 0.5) * viewW, sy = (-tmp.y * 0.5 + 0.5) * viewH;
      const d = hyp2(sx - x, sy - y), R = styleData[k * 4] + 4;
      if (d <= R && d < bestD) { bestD = d; best = markerFirst[k] >= 0 ? markerFirst[k] : null; }
    }
    return best;
  }

  return {
    group,
    setHole(x, z, r) {
      hole.value.set(x, z, r);
      if (r > 0 && (x !== capX || z !== capZ)) buildCap(x, z);
    },
    update, pick,
    get markers() { return count; },
    partyMap,
    readout() {
      const now = performance.now() / 1000, pm = partyMap;
      let slots = 0;
      for (let k = 0; k < pm.trails.cap; k++) if (pm.trails.id[k] >= 0) slots++;
      return {
        ortho: lastOrtho, weight: lastWeight, markers: count,
        marks: pm.marks.slice(0, pm.n).map(m => ({ id: m.id, troopId: m.troopId, members: m.count, activity: ACTIVITY_NAMES[m.activity],
          headingDeg: m.headX || m.headZ ? Math.round((Math.atan2(m.headX, -m.headZ) * 180 / Math.PI + 360) % 360) : null,   // compass: 0 north, 90 east
          modelDriven: m.model, goal: m.goalKind === GOAL_NONE ? null : { kind: m.goalKind === GOAL_TREE ? 'tree' as const : 'call' as const, id: m.goalId, x: Math.round(m.goalX), z: Math.round(m.goalZ) },
          heard: +heardLevel(m.heardAt, now).toFixed(2), heardIn: Number.isFinite(m.heardAt) && m.heardAt > now ? +(m.heardAt - now).toFixed(2) : null })),
        arcs: callArcs.readout(pm.calls, now).map(a => ({ ...a, x: Math.round(a.x), z: Math.round(a.z), drawn: Math.round(a.drawn), age: +a.age.toFixed(2) })),
        trails: { slots, segments: partyLines.trailSegments }, goalLines: partyLines.goalLines,
      };
    },
    dispose() { labelRoot.remove(); uniforms.uOverviewWeight.value = 0; },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Stage W7: the fruit layer (docs/staging/w7-fruit.md). A MAP OVERLAY and a STYLIZATION: one small diamond per tree in
// fruit (per map cell when zoomed far out), sized by its crop, in the species' fruit colour, drawn above the canopy at
// strategy and whole-map zooms so a viewer sees where the food is and why parties are where they are. One instanced
// mesh (one draw call while it shows), its buffers rewritten only when a mark would change (the simulation refreshes
// tree.fruit daily, and lowers it as a crown is fed in); per frame it sets four uniforms and reads the crops of one
// thirtieth of the trees (about 800), so a pass over all of them ends every half second and a changed pass rebuilds.
// Diamonds, so they are never read as party markers (discs). Render-only.
// ---------------------------------------------------------------------------------------------------------------------

export interface FruitLayerFrame {
  /** The Food layer toggle. */
  on: boolean;
  camera: THREE.Camera;
  /** Strategy-camera frame height (m) and whether the view is a perspective one (the layer is a map overlay: off there). */
  hf: number; perspective: boolean;
  /** Viewport size, CSS px; daylight 0..1 (marks dim at night with the map). */
  viewW: number; viewH: number; daylight: number;
}
export interface FruitLayer {
  mesh: THREE.Mesh;
  update(world: World, frame: FruitLayerFrame): void;
  /** Probes and tests: marks drawn, rebuilds so far, the layer's and the cell marks' weights. */
  stats(): { trees: number; cells: number; dropped: number; rebuilds: number; weight: number; cellWeight: number };
}

function fruitClass(species: string) {
  for (let i = 0; i < FRUIT_COLOURS.length; i++) if (FRUIT_COLOURS[i][0].test(species)) return i;
  return FRUIT_COLOURS.length;
}

function createFieldMap(owner: Owner, cell: FieldFruitUniform) {
  const pixels = 512 * 512;
  const published = new Uint8Array(4 * pixels), staging = new Uint8Array(4 * pixels);
  const current = new Uint32Array(published.buffer), next = new Uint32Array(staging.buffer);
  const scratch = { sums: new Float32Array(4 * pixels), touched: new Uint32Array(pixels), count: 0 };
  const texture = owner.own(new THREE.DataTexture(published, 512, 512));
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  cell.value = texture;
  const palette = Array.from({ length: FRUIT_COLOURS.length + 1 }, (_, i) => {
    const rgb = tintColour(FRUIT_COLOURS[i]?.[1] ?? FRUIT_COLOUR_DEFAULT);
    return new THREE.Color().setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
  });
  function clear() {
    for (let i = 0; i < scratch.count; i++) {
      const k = scratch.touched[i] * 4;
      scratch.sums[k] = scratch.sums[k + 1] = scratch.sums[k + 2] = scratch.sums[k + 3] = 0;
    }
    scratch.count = 0;
  }
  const sample = { x: 0, z: 0, invSize: 0, weight: 0, r: 0, g: 0, b: 0 };
  function scan(w: World, from: number, end: number) {
    sample.invSize = 1 / w.size;
    for (let i = from; i < end; i++) {
      const t = w.trees[i], weight = crownTint(cropShare(t));
      if (!weight) continue;
      const c = palette[fruitClass(t.species)];
      sample.x = t.position[0]; sample.z = t.position[2]; sample.weight = weight;
      sample.r = c.r; sample.g = c.g; sample.b = c.b;
      splatFieldSample(scratch, sample);
    }
  }
  function publish() {
    staging.fill(0);
    packFieldFruit(scratch, staging);
    clear();
    for (let i = 0; i < pixels; i++) {
      if (next[i] === current[i]) continue;
      published.set(staging);
      texture.needsUpdate = true;
      return true;
    }
    if (texture.version === 0) texture.needsUpdate = true;
    return false;
  }
  return { clear, scan, publish };
}

export function createFruitLayer(world: World, owner: Owner, uFieldFruit?: FieldFruitUniform): FruitLayer {
  const baseHeight = createBaseHeight(world.seed);
  const marks = createFruitMarks(world.size);
  const MAX = FRUIT_MAX_TREES + FRUIT_MAX_CELLS;
  const quad = owner.own(new THREE.InstancedBufferGeometry());
  quad.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0], 3));
  quad.setIndex([0, 1, 2, 2, 1, 3]);
  const centre = new Float32Array(MAX * 3), style = new Float32Array(MAX * 2), colour = new Float32Array(MAX * 3);
  const centreAttr = new THREE.InstancedBufferAttribute(centre, 3), styleAttr = new THREE.InstancedBufferAttribute(style, 2), colourAttr = new THREE.InstancedBufferAttribute(colour, 3);
  quad.setAttribute('aCentre', centreAttr); quad.setAttribute('aStyle', styleAttr); quad.setAttribute('aColor', colourAttr);
  quad.instanceCount = 0;
  const uniforms = { uViewport: { value: new THREE.Vector2(1440, 900) }, uW: new ScalarUniform(0), uCell: new ScalarUniform(0), uLight: new ScalarUniform(1) };
  const material = owner.own(new THREE.ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */`
      attribute vec3 aCentre; attribute vec2 aStyle; attribute vec3 aColor;
      uniform vec2 uViewport; uniform float uW; uniform float uCell;
      varying vec2 vQ; varying float vR; varying vec3 vColor; varying float vA;
      void main() {
        // aStyle = (radius px, 0 a tree's mark | 1 a cell's mark): the two sets cross-fade with the zoom.
        float a = uW * mix( 1.0 - uCell, uCell, aStyle.y );
        vQ = vec2( 0.0 ); vR = aStyle.x; vColor = aColor; vA = a;
        if ( a < 0.01 ) { gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 ); return; }   // the hidden set costs no fragment
        vec4 clip = projectionMatrix * viewMatrix * vec4( aCentre, 1.0 );
        float R = aStyle.x + 1.5;
        clip.xy += position.xy * R * 2.0 / uViewport * clip.w;
        gl_Position = clip;
        vQ = position.xy * R;
      }`,
    fragmentShader: /* glsl */`
      uniform float uLight;
      varying vec2 vQ; varying float vR; varying vec3 vColor; varying float vA;
      void main() {
        float d = abs( vQ.x ) + abs( vQ.y );                       // a diamond
        float fill = 1.0 - smoothstep( vR - 0.7, vR + 0.7, d );
        float rim = smoothstep( vR - 2.0, vR - 0.8, d ) * smoothstep( 2.6, 4.2, vR );   // dark edge on the larger marks
        float a = fill * vA * 0.94;
        if ( a < 0.01 ) discard;
        gl_FragColor = vec4( mix( vColor, vec3( 0.03, 0.025, 0.02 ), rim * 0.75 ) * uLight, a );
      }`,
    transparent: true, depthTest: false, depthWrite: false, fog: false,
  }));
  const mesh = new THREE.Mesh(quad, material);
  mesh.name = 'overview-fruit';
  mesh.frustumCulled = false;
  // Above the canopy, the cap and the stream; under the party markers (9) and, since the merge with stage W10, under
  // the parties' trails, goal lines and the call arcs (8): a goal line ends in a small square on the tree the party
  // walks to, usually a tree in fruit, and a diamond drawn over it would hide where the party is going.
  mesh.renderOrder = 7.5;
  mesh.visible = false;

  const map = uFieldFruit && createFieldMap(owner, uFieldFruit);
  const palette = Array.from({ length: FRUIT_COLOURS.length + 1 }, (_, i) =>
    preToneMapped(toHex(markColour(FRUIT_COLOURS[i]?.[1] ?? FRUIT_COLOUR_DEFAULT)), new THREE.Color()));
  const speciesNames = new Array<string>(MARK_SPECIES);
  const classes = new Uint8Array(MARK_SPECIES + palette.length);
  for (let i = 0; i < palette.length; i++) classes[MARK_SPECIES + i] = i;
  let speciesCount = 0;
  function colourOf(species: string) {
    for (let i = 0; i < speciesCount; i++) if (speciesNames[i] === species) return i;
    const k = fruitClass(species);
    if (speciesCount === MARK_SPECIES) return MARK_SPECIES + k;
    speciesNames[speciesCount] = species;
    classes[speciesCount] = k;
    return speciesCount++;
  }

  let builtWorld = world, builtFor = world.trees, size = world.size, count = world.trees.length;
  let signature = NaN, rebuilds = 0, weight = 0, cellW = 0, scanAt = 0, scanSum = count;
  const treeY = new Float32Array(count).fill(NaN);
  const cellY = new Float32Array(Math.ceil(size / FRUIT_CELL_M) ** 2).fill(NaN);
  const uploadCentre = prefixUploader(centreAttr), uploadStyle = prefixUploader(styleAttr), uploadColour = prefixUploader(colourAttr);

  function rebuild(w: World) {
    rebuilds++;
    signature = fruitMarks(w.trees, w.size, marks, colourOf).signature;   // one pass over the trees gives both
    let n = 0;
    const T = marks.trees, C = marks.cells;
    for (let i = 0; i < marks.nTrees; i++, n++) {
      const o = i * MARK_STRIDE, x = T[o], z = T[o + 1], k = T[o + 4], ti = T[o + 5];
      let y = treeY[ti];
      if (ti >= treeY.length) y = Math.max(1, baseHeight(x, z));
      else if (y !== y) y = treeY[ti] = Math.max(1, baseHeight(x, z));
      centre[n * 3] = x; centre[n * 3 + 1] = y + T[o + 3]; centre[n * 3 + 2] = z;
      style[n * 2] = treeMarkPx(T[o + 2]); style[n * 2 + 1] = 0;
      palette[classes[k]].toArray(colour, n * 3);
    }
    for (let i = 0; i < marks.nCells; i++, n++) {
      const o = i * MARK_STRIDE, x = C[o], z = C[o + 1], k = C[o + 4], ci = C[o + 5];
      let y = cellY[ci];
      if (y !== y) y = cellY[ci] = Math.max(1, baseHeight(x, z));
      centre[n * 3] = x; centre[n * 3 + 1] = y + 24; centre[n * 3 + 2] = z;
      style[n * 2] = cellMarkPx(C[o + 2]); style[n * 2 + 1] = 1;
      palette[classes[k]].toArray(colour, n * 3);
    }
    quad.instanceCount = n;
    uploadCentre(n); uploadStyle(n); uploadColour(n);
  }

  function replaceWorld(w: World) {
    builtWorld = w; builtFor = w.trees; count = builtFor.length; size = w.size;
    treeY.fill(NaN); cellY.fill(NaN);
    scanAt = 0; scanSum = count;
    if (map) {
      map.clear();
      map.scan(w, 0, count);
      map.publish();
    }
    rebuild(w);
  }

  replaceWorld(world);
  function update(w: World, f: FruitLayerFrame) {
    const show = f.on && !f.perspective;
    weight = show ? mapLayerWeight(f.hf) : 0;
    mesh.visible = weight > 0.01;
    if (builtWorld !== w || builtFor !== w.trees || count !== w.trees.length || size !== w.size) {
      replaceWorld(w);
    } else if (map || mesh.visible) {
      const end = Math.min(count, scanAt + Math.ceil(count / FRUIT_SCAN_FRAMES));
      scanSum += cropSignaturePart(w.trees, scanAt, end);
      map?.scan(w, scanAt, end);
      scanAt = end;
      if (end === count) {
        const changed = map?.publish();
        if (changed || scanSum !== signature) rebuild(w);
        scanAt = 0; scanSum = count;
      }
    }
    uFieldFruit?.params.value.set(1 / size, show ? 0.55 : 0);
    if (!mesh.visible) return;
    cellW = cellWeightForView(f.hf, f.viewH);
    uniforms.uW.value = weight; uniforms.uCell.value = cellW;
    uniforms.uViewport.value.set(Math.max(1, f.viewW), Math.max(1, f.viewH));
    uniforms.uLight.value = 0.3 + 0.7 * f.daylight;
  }

  return { mesh, update, stats: () => ({ trees: marks.nTrees, cells: marks.nCells, dropped: marks.dropped, rebuilds, weight, cellWeight: cellW }) };
}
