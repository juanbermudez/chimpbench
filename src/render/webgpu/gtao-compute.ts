import * as T from 'three/webgpu';
import { Fn, If, clamp, float, mix, globalId, int, ivec2, positionView, screenCoordinate, select, textureLoad, textureStore, uniform, vec2, vec3, vec4 } from 'three/tsl';
import { contactTrace } from './shadows-csm';

// Half-resolution compute XeGTAO for WebGPU High. Two rgba8unorm images: the
// raw horizon pass and the 3×3 cross-bilateral result. Smooth allocates
// nothing and every reader gets the geometric fallback.

type V3 = T.Node<'vec3'>;
type V2 = T.Node<'vec2'>;
type F = T.Node<'float'>;

/** Integer clamp; the typings only model float clamp but WGSL clamp is generic. */
const iclamp = (x: T.Node<'int'>, lo: T.Node<'int'> | number, hi: T.Node<'int'> | number) =>
  (clamp as unknown as (a: T.Node<'int'>, b: unknown, c: unknown) => T.Node<'int'>)(x, lo, hi);

/** Dispatch a kernel over explicit workgroup counts (the typings only model 1D counts). */
const kernel = (node: T.Node, groups: number[], size: number[]) =>
  (node as unknown as { compute(count: number[], size: number[]): T.ComputeNode }).compute(groups, size);

export const GTAO_WIDTH = 960;
export const GTAO_HEIGHT = 600;
export const GTAO_SLICES = 2;
export const GTAO_PHASES = 6;
export const GTAO_STEPS = 4;
export const GTAO_RADIUS_M = 0.65;
export const GTAO_MAX_PX = 48;
/** Samples fade out over the final 20% of the world radius. */
export const GTAO_FADE = 0.2;
export const GTAO_WORKGROUP = [8, 8, 1] as const;
const RGBA8 = 4;
export const gtaoBytes = (smooth: boolean) => smooth ? 0 : 2 * GTAO_WIDTH * GTAO_HEIGHT * RGBA8;

// ---------------------------------------------------------------- CPU references

/** Octahedral unit-vector encoding into [0,1]², z is the fold axis (matches env-passes envOct). */
export function oct01(x: number, y: number, z: number, out: number[] = [0, 0]): number[] {
  const l = Math.max(1e-5, Math.abs(x) + Math.abs(y) + Math.abs(z));
  let u = x / l, v = y / l;
  if (z < 0) {
    const su = u >= 0 ? 1 : -1, sv = v >= 0 ? 1 : -1;
    [u, v] = [(1 - Math.abs(v)) * su, (1 - Math.abs(u)) * sv];
  }
  out[0] = 0.5 + 0.5 * u; out[1] = 0.5 + 0.5 * v;
  return out;
}

export function octDecode01(a: number, b: number, out: number[] = [0, 0, 0]): number[] {
  let x = a * 2 - 1, y = b * 2 - 1;
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const sx = x >= 0 ? 1 : -1, sy = y >= 0 ? 1 : -1;
    [x, y] = [(1 - Math.abs(y)) * sx, (1 - Math.abs(x)) * sy];
  }
  const l = Math.hypot(x, y, z);
  out[0] = x / l; out[1] = y / l; out[2] = z / l;
  return out;
}

/** Multi-bounce diffuse visibility, bounded to [0,1]. */
export const multiBounce = (v: number, albedo: number) =>
  Math.min(1, Math.max(0, v / Math.max(1 - albedo * (1 - v), 0.05)));

/** Roughness-dependent specular occlusion (Lagarde 2014). */
export const specularOcclusion = (nDotV: number, v: number, roughness: number) =>
  Math.min(1, Math.max(0, Math.pow(nDotV + v, Math.pow(2, -16 * roughness - 1)) - 1 + v));

/** Quadratic step distribution: fraction of the radius for step j with jitter in [0,1). */
export const stepFraction = (j: number, jitter: number) => ((j + jitter) / GTAO_STEPS) ** 2;
/** Slice azimuth for slice s at phase k of the six-phase rotation. */
export const sliceAngle = (s: number, phase: number) => (s + (phase % GTAO_PHASES + 0.5) / GTAO_PHASES) * Math.PI / GTAO_SLICES;
/** Half-resolution pixel radius for the 0.65 m world radius, capped at 48. */
export const screenRadius = (viewZ: number, proj11: number, halfHeight: number) =>
  Math.min(GTAO_MAX_PX, GTAO_RADIUS_M * proj11 * 0.5 * halfHeight / Math.max(viewZ, 1e-4));
/** Radius fade weight for a sample at distance d. */
export const radiusFade = (d: number) => Math.min(1, Math.max(0, (GTAO_RADIUS_M - d) / (GTAO_FADE * GTAO_RADIUS_M)));

/** GTAO cosine-weighted arc integral for one side, horizon h, projected normal angle n. */
export const arc = (h: number, n: number) => (Math.cos(n) + 2 * h * Math.sin(n) - Math.cos(2 * h - n)) / 4;

/**
 * First directional moment of the cosine-weighted visible arc [h0, h1] in the
 * slice basis (V, O), with |sin θ| as the slice Jacobian. Unoccluded and
 * n = 0 gives (2/3, 0), the view direction.
 */
export function arcMoment(h0: number, h1: number, n: number): [number, number] {
  const a = -h0, cn = Math.cos(n), sn = Math.sin(n);
  const c1 = Math.cos(h1), ca = Math.cos(a), s1 = Math.sin(h1), sa = Math.sin(a);
  const mv = cn * (2 - c1 ** 3 - ca ** 3) / 3 + sn * (s1 ** 3 - sa ** 3) / 3;
  const mo = cn * (s1 ** 3 - sa ** 3) / 3 + sn * (4 / 3 - c1 - ca + (c1 ** 3 + ca ** 3) / 3);
  return [mv, mo];
}

/** Cross-bilateral acceptance for the 3×3 denoise. */
export const bilateralAccept = (zCenter: number, zSample: number, normalDot: number) =>
  Math.abs(zSample - zCenter) <= Math.max(0.02, 0.015 * zCenter) && normalDot >= 0.8;

/** Guide depth range: log-encoded positive view Z in 16 bits, code 0 reserved for sky. */
export const GUIDE_Z_MIN = 0.05, GUIDE_Z_MAX = 4096;
const GUIDE_LOG = Math.log2(GUIDE_Z_MAX / GUIDE_Z_MIN);

/** Positive view Z → two rgba8unorm channels (high, low byte). */
export function encodeGuideZ(z: number): [number, number] {
  const t = Math.min(1, Math.max(0, Math.log2(Math.max(z, GUIDE_Z_MIN) / GUIDE_Z_MIN) / GUIDE_LOG));
  const code = 1 + Math.round(t * 65534), hi = Math.floor(code / 256);
  return [hi / 255, (code - hi * 256) / 255];
}

/** Inverse of encodeGuideZ; 0 for sky. */
export function decodeGuideZ(r: number, g: number): number {
  const code = Math.round(r * 255) * 256 + Math.round(g * 255);
  return code === 0 ? 0 : GUIDE_Z_MIN * Math.pow(2, (code - 1) / 65534 * GUIDE_LOG);
}

// ---------------------------------------------------------------- TSL helpers

const encodeGuideZNode = (z: F): V2 => {
  const t = z.max(GUIDE_Z_MIN).div(GUIDE_Z_MIN).log2().div(GUIDE_LOG).clamp(0, 1);
  const code = t.mul(65534).round().add(1), hi = code.div(256).floor();
  return vec2(hi, code.sub(hi.mul(256))).div(255) as V2;
};

const decodeGuideZNode = (rg: V2): F => {
  const code = rg.x.mul(255).round().mul(256).add(rg.y.mul(255).round());
  return select(code.lessThan(0.5), float(0), float(GUIDE_Z_MIN).mul(code.sub(1).div(65534).mul(GUIDE_LOG).exp2())) as F;
};

export const oct01Node = Fn(([n]: [V3]) => {
  const q = n.xy.div(n.x.abs().add(n.y.abs()).add(n.z.abs()).max(1e-5));
  const s = vec2(select(q.x.greaterThanEqual(0), float(1), float(-1)), select(q.y.greaterThanEqual(0), float(1), float(-1)));
  const folded = vec2(q.y.abs().oneMinus(), q.x.abs().oneMinus()).mul(s);
  return select(n.z.lessThan(0), folded, q).mul(0.5).add(0.5);
}) as unknown as (n: V3) => V2;

export const octDecodeNode = Fn(([e]: [V2]) => {
  const f = e.mul(2).sub(1);
  const z = float(1).sub(f.x.abs()).sub(f.y.abs());
  const s = vec2(select(f.x.greaterThanEqual(0), float(1), float(-1)), select(f.y.greaterThanEqual(0), float(1), float(-1)));
  const folded = vec2(f.y.abs().oneMinus(), f.x.abs().oneMinus()).mul(s);
  return vec3(select(z.lessThan(0), folded, f), z).normalize();
}) as unknown as (e: V2) => V3;

/** Multi-bounce indirect diffuse visibility, per channel, bounded to [0,1]. */
export function multiBounceNode(v: F, albedo: V3): V3 {
  return vec3(v).div(albedo.mul(v.oneMinus()).oneMinus().max(0.05)).clamp(0, 1) as V3;
}

export function specularOcclusionNode(nDotV: F, v: F, roughness: F): F {
  return nDotV.add(v).pow(float(2).pow(roughness.mul(-16).sub(1))).sub(1).add(v).clamp(0, 1) as F;
}

/** LightBridge occlusion fallback for Smooth or invalid data. */
export const occlusionFallback = (geometricWorldN: V3) => vec4(oct01Node(geometricWorldN), 1, 1);

// ---------------------------------------------------------------- compute passes

export interface GtaoInputs {
  /** Full-resolution reverse-Z depth32float, detached from any pass. */
  readonly depth: T.DepthTexture;
  /** Prepass world normals in the temporary motion attachment. */
  readonly normals: T.Texture;
  /** Required: 'oct' for Fable's prepass (oct01 world normal in RG, roughness in B); 'xyz' stores the normal directly. */
  readonly normalEncoding: 'xyz' | 'oct';
  readonly width?: number;
  readonly height?: number;
}

/**
 * Per-frame matrices from the same jittered camera that rasterised the depth
 * prepass, so reconstruction and the projected contact trace line up with it.
 */
export class GtaoUniforms {
  readonly projection = uniform(new T.Matrix4());
  readonly inverseProjection = uniform(new T.Matrix4());
  readonly view = uniform(new T.Matrix4());
  readonly cameraWorld = uniform(new T.Matrix4());
  readonly viewProjection = uniform(new T.Matrix4());
  readonly cameraPosition = uniform(new T.Vector3());
  readonly keyDir = uniform(new T.Vector3(0, 1, 0));
  /** x near, y far, z phase 0..5, w enabled. */
  readonly params = uniform(new T.Vector4(0.1, 1000, 0, 1));
  /** projection[1][1], the vertical focal scale. */
  readonly focal = uniform(1);

  update(camera: T.PerspectiveCamera, keyDir: T.Vector3, serial: number, enabled: boolean) {
    this.projection.value.copy(camera.projectionMatrix);
    this.inverseProjection.value.copy(camera.projectionMatrixInverse);
    this.view.value.copy(camera.matrixWorldInverse);
    this.cameraWorld.value.copy(camera.matrixWorld);
    this.viewProjection.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.cameraPosition.value.setFromMatrixPosition(camera.matrixWorld);
    this.keyDir.value.copy(keyDir);
    this.params.value.set(camera.near, camera.far, serial % GTAO_PHASES, +enabled);
    this.focal.value = camera.projectionMatrix.elements[5];
  }
}

export class GtaoCompute {
  readonly width: number;
  readonly height: number;
  readonly raw: T.StorageTexture;
  readonly result: T.StorageTexture;
  readonly uniforms = new GtaoUniforms();
  readonly horizon: T.ComputeNode;
  readonly denoise: T.ComputeNode;
  /** Rewrites `raw` with the upsample guide once the denoise has consumed it. */
  readonly guide: T.ComputeNode;

  constructor(readonly input: GtaoInputs) {
    this.width = input.width ?? GTAO_WIDTH; this.height = input.height ?? GTAO_HEIGHT;
    if (this.width > GTAO_WIDTH || this.height > GTAO_HEIGHT) throw Error('GTAO exceeds the 960×600 ledger');
    const make = (name: string) => {
      const t = new T.StorageTexture(this.width, this.height);
      t.name = name; t.format = T.RGBAFormat; t.type = T.UnsignedByteType;
      t.minFilter = t.magFilter = T.NearestFilter; t.generateMipmaps = false;
      return t;
    };
    this.raw = make('gtao-raw'); this.result = make('gtao');
    const groups = [Math.ceil(this.width / GTAO_WORKGROUP[0]), Math.ceil(this.height / GTAO_WORKGROUP[1]), 1];
    this.horizon = kernel(horizonKernel(this), groups, [...GTAO_WORKGROUP]);
    this.denoise = kernel(denoiseKernel(this), groups, [...GTAO_WORKGROUP]);
    this.guide = kernel(guideKernel(this), groups, [...GTAO_WORKGROUP]);
  }

  /**
   * Dispatch horizon, denoise and guide after the depth prepass ends and while
   * depth and normals stay detached. Separate dispatches order each write
   * before the next read.
   */
  run(renderer: Pick<T.WebGPURenderer, 'compute'>) {
    renderer.compute([this.horizon, this.denoise, this.guide]);
  }

  dispose() {
    this.raw.dispose(); this.result.dispose();
    this.horizon.dispose(); this.denoise.dispose(); this.guide.dispose();
  }
}

/** Nearest visible (largest reverse-Z) sample of a 2×2 block. Returns (fx, fy, depth). */
function blockNearest(depth: T.DepthTexture, hp: T.Node<'ivec2'>, full: T.Node<'ivec2'>): V3 {
  const best = vec3(0, 0, -1).toVar();
  for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const q = ivec2(iclamp(hp.x.mul(2).add(x), 0, full.x.sub(1)), iclamp(hp.y.mul(2).add(y), 0, full.y.sub(1)));
    const d = textureLoad(depth, q, int(0)).x;
    If(d.greaterThan(best.z), () => { best.assign(vec3(float(q.x), float(q.y), d)); });
  }
  return best;
}

function viewPosition(u: GtaoUniforms, fp: V2, d: F, full: V2): V3 {
  const uv = fp.add(0.5).div(full);
  const clip = u.inverseProjection.mul(vec4(uv.x.mul(2).sub(1), uv.y.mul(-2).add(1), d, 1));
  return clip.xyz.div(clip.w) as V3;
}

function decodeNormal(g: GtaoCompute, texel: T.Node<'vec4'>): V3 {
  return (g.input.normalEncoding === 'oct' ? octDecodeNode(texel.xy) : texel.xyz.normalize()) as V3;
}

function horizonKernel(g: GtaoCompute) {
  const { depth, normals } = g.input, u = g.uniforms;
  return Fn(() => {
    const hp = ivec2(globalId.xy), size = ivec2(g.width, g.height);
    const full = ivec2(g.width * 2, g.height * 2), fullF = vec2(full);
    If(hp.x.lessThan(size.x).and(hp.y.lessThan(size.y)), () => {
      const pick = blockNearest(depth, hp, full);
      const fp = pick.xy, d = pick.z;
      const nw = decodeNormal(g, textureLoad(normals, ivec2(fp), int(0))).toVar();
      const out = vec4(oct01Node(nw), 1, 1).toVar();
      const P = viewPosition(u, fp, d, fullF).toVar();
      const nv = u.view.mul(vec4(nw, 0)).xyz.normalize().toVar();
      const V = P.negate().normalize().toVar();
      const viewZ = P.z.negate();
      const proj11 = u.focal;
      const radius = float(GTAO_RADIUS_M).mul(proj11).mul(0.5 * g.height).div(viewZ.max(1e-4)).min(GTAO_MAX_PX).toVar();
      // Sky, backfaces and sub-pixel radii keep the geometric fallback.
      If(d.greaterThan(0).and(nv.dot(V).greaterThan(0)).and(radius.greaterThanEqual(1)).and(u.params.w.greaterThan(0.5)), () => {
        const phase = u.params.z;
        const jitter = float(hp.x).mul(0.06711056).add(float(hp.y).mul(0.00583715)).fract().mul(52.9829189).fract();
        const visibility = float(0).toVar(), open = float(0).toVar(), bent = vec3(0).toVar();
        for (let s = 0; s < GTAO_SLICES; s++) {
          const phi = phase.add(0.5).div(GTAO_PHASES).add(s).mul(Math.PI / GTAO_SLICES);
          const omega = vec2(phi.cos(), phi.sin().negate());
          const dirV = vec3(phi.cos(), phi.sin(), 0);
          const ortho = dirV.sub(V.mul(dirV.dot(V))).normalize();
          const axis = ortho.cross(V).normalize();
          const projN = nv.sub(axis.mul(nv.dot(axis)));
          const projLen = projN.length().max(1e-4);
          const signN = select(ortho.dot(projN).greaterThanEqual(0), float(1), float(-1));
          const cosN = projN.dot(V).div(projLen).clamp(0, 1);
          const n = signN.mul(cosN.acos()).toVar();
          const low0 = n.add(Math.PI / 2).cos(), low1 = n.sub(Math.PI / 2).cos();
          const hc0 = low0.toVar(), hc1 = low1.toVar();
          for (let j = 0; j < GTAO_STEPS; j++) {
            const t = jitter.add(j).div(GTAO_STEPS).pow(2);
            const offset = omega.mul(t.mul(radius).add(1));
            for (const side of [1, -1]) {
              const sp = vec2(hp).add(0.5).add(offset.mul(side));
              // Off-extent taps get no weight; the clamped address only keeps the load in bounds.
              const inside = sp.x.greaterThanEqual(0).and(sp.y.greaterThanEqual(0))
                .and(sp.x.lessThan(g.width)).and(sp.y.lessThan(g.height));
              const q = ivec2(clamp(sp.mul(2).floor(), vec2(0), fullF.sub(1)));
              const ds = textureLoad(depth, q, int(0)).x;
              const delta = viewPosition(u, vec2(q), ds, fullF).sub(P);
              const length = delta.length();
              const dist = length.max(1e-5);
              const fade = float(GTAO_RADIUS_M).sub(dist).div(GTAO_FADE * GTAO_RADIUS_M).clamp(0, 1);
              // Coplanar or below-tangent taps cannot occlude; rounding the march to full-res
              // texels would otherwise lift the horizon of a flat plane slightly.
              const above = delta.dot(nv).greaterThan(1e-5);
              const w = select(inside.and(ds.greaterThan(0)).and(length.greaterThan(1e-5)).and(above), fade, float(0));
              const low = side > 0 ? low0 : low1, hc = side > 0 ? hc0 : hc1;
              hc.assign(hc.max(mix(low, delta.div(dist).dot(V), w)));
            }
          }
          const h0 = hc1.clamp(-1, 1).acos().negate().sub(n).clamp(-Math.PI / 2, Math.PI / 2).add(n).min(0);
          const h1 = hc0.clamp(-1, 1).acos().sub(n).clamp(-Math.PI / 2, Math.PI / 2).add(n).max(0);
          const arcN = (h: F) => n.cos().add(h.mul(2).mul(n.sin())).sub(h.mul(2).sub(n).cos()).div(4);
          visibility.addAssign(projLen.mul(arcN(h0).add(arcN(h1))));
          // Unoccluded value of the same slice (h = n ∓ π/2): cos n + n sin n.
          open.addAssign(projLen.mul(n.cos().add(n.mul(n.sin()))));
          const a = h0.negate(), cn = n.cos(), sn = n.sin();
          const c1 = h1.cos(), ca = a.cos(), s1 = h1.sin(), sa = a.sin();
          const c13 = c1.mul(c1).mul(c1), ca3 = ca.mul(ca).mul(ca), s13 = s1.mul(s1).mul(s1), sa3 = sa.mul(sa).mul(sa);
          const mv = cn.mul(float(2).sub(c13).sub(ca3)).add(sn.mul(s13.sub(sa3))).div(3);
          const mo = cn.mul(s13.sub(sa3)).div(3).add(sn.mul(float(4 / 3).sub(c1).sub(ca).add(c13.add(ca3).div(3))));
          bent.addAssign(V.mul(mv).add(ortho.mul(mo)).mul(projLen));
        }
        // Normalise by the open integral over the same projected slices, not a constant 2.
        const vis = visibility.div(open.max(1e-6)).clamp(0, 1);
        const bentWorld = select(bent.length().greaterThan(1e-4), u.cameraWorld.mul(vec4(bent.normalize(), 0)).xyz.normalize(), nw);
        const pw = u.cameraWorld.mul(vec4(P, 1)).xyz;
        const contact = contactTrace({ depth, viewProjection: u.viewProjection, cameraPosition: u.cameraPosition,
          near: u.params.x, far: u.params.y, size: fullF }, pw, nw, u.keyDir);
        out.assign(vec4(oct01Node(bentWorld), vis, contact));
      });
      textureStore(g.raw, hp, out);
    });
  })();
}

function denoiseKernel(g: GtaoCompute) {
  const { depth, normals } = g.input, u = g.uniforms;
  return Fn(() => {
    const hp = ivec2(globalId.xy), size = ivec2(g.width, g.height);
    const full = ivec2(g.width * 2, g.height * 2), fullF = vec2(full);
    If(hp.x.lessThan(size.x).and(hp.y.lessThan(size.y)), () => {
      const center = textureLoad(g.raw, hp, int(0)).toVar();
      const pick = blockNearest(depth, hp, full);
      const out = center.toVar();
      If(pick.z.greaterThan(0), () => {
        const zc = viewPosition(u, pick.xy, pick.z, fullF).z.negate().toVar();
        const nc = decodeNormal(g, textureLoad(normals, ivec2(pick.xy), int(0))).toVar();
        const tol = zc.mul(0.015).max(0.02);
        const sumN = vec3(0).toVar(), sumBA = vec2(0).toVar(), sumW = float(0).toVar();
        for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
          const q = ivec2(iclamp(hp.x.add(x), 0, size.x.sub(1)), iclamp(hp.y.add(y), 0, size.y.sub(1)));
          const sp = blockNearest(depth, q, full);
          const zs = viewPosition(u, sp.xy, sp.z, fullF).z.negate();
          const ns = decodeNormal(g, textureLoad(normals, ivec2(sp.xy), int(0)));
          const ok = sp.z.greaterThan(0).and(zs.sub(zc).abs().lessThanEqual(tol)).and(ns.dot(nc).greaterThanEqual(0.8));
          const w = select(ok, float(1), float(0));
          const s = textureLoad(g.raw, q, int(0));
          sumN.addAssign(octDecodeNode(s.xy).mul(w));
          sumBA.addAssign(s.zw.mul(w));
          sumW.addAssign(w);
        }
        const bent = select(sumN.length().greaterThan(1e-4), sumN.normalize(), nc);
        out.assign(vec4(oct01Node(bent), sumBA.div(sumW.max(1))));
      });
      textureStore(g.result, hp, out);
    });
  })();
}

/**
 * After the denoise, `raw` is free: store the upsample guide for the same
 * nearest 2×2 reverse-Z sample. RG = 16-bit log positive view Z (0 = sky),
 * BA = oct01 geometric world normal. Zero extra texture bytes.
 */
function guideKernel(g: GtaoCompute) {
  const { depth, normals } = g.input, u = g.uniforms;
  return Fn(() => {
    const hp = ivec2(globalId.xy), size = ivec2(g.width, g.height);
    const full = ivec2(g.width * 2, g.height * 2), fullF = vec2(full);
    If(hp.x.lessThan(size.x).and(hp.y.lessThan(size.y)), () => {
      const pick = blockNearest(depth, hp, full);
      const z = viewPosition(u, pick.xy, pick.z, fullF).z.negate();
      const n = decodeNormal(g, textureLoad(normals, ivec2(pick.xy), int(0)));
      const zc = select(pick.z.greaterThan(0), encodeGuideZNode(z), vec2(0, 0));
      textureStore(g.raw, hp, vec4(zc, oct01Node(n)));
    });
  })();
}

// ---------------------------------------------------------------- fragment read

/**
 * LightBridge.occlusion() for the forward pass. Manual bilinear over the four
 * nearest half-res texels (raw loads, no sampler, no read of the active depth
 * attachment). Each tap is checked against this fragment's view Z and
 * geometric normal using the guide in `raw`: |ΔZ| > max(0.02, 0.015 z) or
 * normal dot < 0.8 rejects it. The survivors are renormalised; zero weight,
 * Smooth or disabled returns vec4(oct01(geometricWorldN), 1, 1).
 */
export function occlusionNode(g: GtaoCompute | null, geometricWorldN: V3, enabled: F,
                              viewZ: F = positionView.z.negate() as F): T.Node<'vec4'> {
  if (!g) return occlusionFallback(geometricWorldN);
  return Fn(() => {
    const p = screenCoordinate.mul(0.5).sub(0.5);
    const base = p.floor(), f = p.sub(base);
    const size = ivec2(g.width, g.height);
    const tol = viewZ.mul(0.015).max(0.02);
    const n = vec3(0).toVar(), ba = vec2(0).toVar(), sum = float(0).toVar();
    for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const b = ivec2(base);
      const q = ivec2(iclamp(b.x.add(x), 0, size.x.sub(1)), iclamp(b.y.add(y), 0, size.y.sub(1)));
      const s = textureLoad(g.result, q, int(0)), guide = textureLoad(g.raw, q, int(0));
      const zs = decodeGuideZNode(guide.xy);
      const ok = zs.greaterThan(0).and(zs.sub(viewZ).abs().lessThanEqual(tol))
        .and(octDecodeNode(guide.zw).dot(geometricWorldN).greaterThanEqual(0.8));
      const bil = (x ? f.x : f.x.oneMinus()).mul(y ? f.y : f.y.oneMinus());
      const w = select(ok, bil.max(1e-4), float(0));
      n.addAssign(octDecodeNode(s.xy).mul(w)); ba.addAssign(s.zw.mul(w)); sum.addAssign(w);
    }
    const bent = select(n.length().greaterThan(1e-4), n.normalize(), geometricWorldN);
    const value = vec4(oct01Node(bent), ba.div(sum.max(1e-5)));
    return select(enabled.greaterThan(0.5).and(sum.greaterThan(0)), value, occlusionFallback(geometricWorldN));
  })() as T.Node<'vec4'>;
}
