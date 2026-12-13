import * as T from 'three/webgpu';
import { mrt, output, positionWorld, sampler, texture, uniform, uv, vec2, vec4, wgsl, wgslFn } from 'three/tsl';

export function halton(index: number, base: number): number {
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(base) || base < 2) throw new RangeError('Invalid Halton arguments');
  let value = 0, scale = 1;
  while (index) {
    scale /= base;
    value += (index % base) * scale;
    index = Math.floor(index / base);
  }
  return value;
}

export function jitter(frame: number): [number, number] {
  const i = frame % 16 + 1;
  return [halton(i, 2) - 0.5, halton(i, 3) - 0.5];
}

export interface HistoryKey {
  mode: string;
  window: object;
  width: number;
  height: number;
  nativeWidth: number;
  nativeHeight: number;
}

export function resetHistory(old: HistoryKey | undefined, next: HistoryKey, cut: boolean) {
  return cut || !old || old.mode !== next.mode || old.window !== next.window ||
    old.width !== next.width || old.height !== next.height ||
    old.nativeWidth !== next.nativeWidth || old.nativeHeight !== next.nativeHeight;
}

const GAMMA = 1.25;
// Scalar reference for a channel of the shader's YCoCg box.
export function varianceClip(value: number, samples: number[]) {
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const variance = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length;
  const span = GAMMA * Math.sqrt(variance);
  return Math.max(mean - span, Math.min(mean + span, value));
}

export function targetBytes(w: number, h: number, nativeW: number, nativeH: number) {
  return { history: nativeW * nativeH * 8 * 2, color: w * h * 8 * 2, motionDepth: w * h * 8 * 2, depth: w * h * 4 * 2 };
}

// Projection is unjittered here. z/w store positive current and predicted previous
// view distances (metres), so a dolly doesn't reject the entire image.
export function createMotion() {
  const current = uniform(new T.Matrix4()), previous = uniform(new T.Matrix4());
  const view = uniform(new T.Matrix4()), oldView = uniform(new T.Matrix4());
  function motion(oldPosition: typeof positionWorld) {
    const now = vec4(positionWorld, 1), old = vec4(oldPosition, 1);
    const a = current.mul(now), b = previous.mul(old);
    return vec4(a.xy.div(a.w).sub(b.xy.div(b.w.max(0.0001))).mul(vec2(0.5, -0.5)),
      view.mul(now).z.negate(), oldView.mul(old).z.negate());
  }
  return {
    motion,
    targets: mrt({ output, motionDepth: motion(positionWorld) }),
    begin(camera: T.Camera, reset: boolean) {
      previous.value.copy(current.value);
      oldView.value.copy(view.value);
      current.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      view.value.copy(camera.matrixWorldInverse);
      if (reset) { previous.value.copy(current.value); oldView.value.copy(view.value); }
    },
  };
}

// Five bilinear taps: combine the two inner Catmull-Rom weights per axis,
// omit four small corners, then renormalize to preserve a constant signal.
const catmull = wgsl(`
fn w7Catmull(h: texture_2d<f32>, s: sampler, coord: vec2f) -> vec3f {
  let size = vec2f(textureDimensions(h));
  let p = coord * size;
  let c = floor(p - 0.5) + 0.5;
  let f = p - c;
  let a = -0.5*f*(1.0-f)*(1.0-f);
  let d = -0.5*f*f*(1.0-f);
  let b = 1.0 - a - d;
  let mid = (c + (0.5*f + 2.0*f*f - 1.5*f*f*f)/b) / size;
  let lo = (c - 1.0)/size;
  let hi = (c + 2.0)/size;
  let col = textureSampleLevel(h,s,mid,0.0).rgb * b.x*b.y
    + textureSampleLevel(h,s,vec2f(lo.x,mid.y),0.0).rgb * a.x*b.y
    + textureSampleLevel(h,s,vec2f(hi.x,mid.y),0.0).rgb * d.x*b.y
    + textureSampleLevel(h,s,vec2f(mid.x,lo.y),0.0).rgb * b.x*a.y
    + textureSampleLevel(h,s,vec2f(mid.x,hi.y),0.0).rgb * b.x*d.y;
  return col / (b.x + b.y - b.x*b.y);
}`);

const resolve = wgslFn(`
fn w7Resolve(src: texture_2d<f32>, flow: texture_2d<f32>, oldFlow: texture_2d<f32>,
  history: texture_2d<f32>, bilinear: sampler, coord: vec2f, offsets: vec4f, valid: f32) -> vec4f {
  let size = vec2f(textureDimensions(src));
  let limit = vec2i(size) - 1;
  let p = coord * size + offsets.xy;
  let ip = clamp(vec2i(p),vec2i(0),limit);
  let curr = textureSampleLevel(src,bilinear,p/size,0.0).rgb;
  if (valid < 0.5) { return vec4f(curr,1.0); }
  let v = textureLoad(flow, ip, 0);
  let oldUV = coord - v.xy;
  if (any(oldUV < vec2f(0.0)) || any(oldUV >= vec2f(1.0)) || v.w <= 0.0) { return vec4f(curr,1.0); }
  let prior = textureLoad(oldFlow, clamp(vec2i(oldUV*size + offsets.zw),vec2i(0),limit),0);
  let mismatch = length((v.xy-prior.xy)*size);
  if (abs(prior.z-v.w) > max(0.035,0.012*v.w) || mismatch > 4.0) { return vec4f(curr,1.0); }
  let yc = mat3x3f(vec3f(0.25,0.5,-0.25),vec3f(0.5,0.0,0.5),vec3f(0.25,-0.5,-0.25));
  var sum = vec3f(0.0);
  var sq = vec3f(0.0);
  var spread = 0.0;
  for(var y = -1; y <= 1; y++) {
    for(var x = -1; x <= 1; x++) {
      let q = clamp(ip+vec2i(x,y),vec2i(0),limit);
      let c = yc * textureLoad(src,q,0).rgb;
      sum += c;
      sq += c*c;
      spread = max(spread,length((textureLoad(flow,q,0).xy-v.xy)*size));
    }
  }
  let mu = sum/9.0;
  let sigma = sqrt(max(sq/9.0-mu*mu,vec3f(0.0)));
  let span = ${GAMMA} * sigma;
  let h = clamp(yc*w7Catmull(history,bilinear,oldUV),mu-span,mu+span);
  let rgb = vec3f(h.x+h.y-h.z,h.x+h.z,h.x-h.y-h.z);
  let edge = smoothstep(0.5,3.5,max(spread,mismatch));
  let speed = smoothstep(0.0,16.0,length(v.xy*size));
  let weight = mix(0.91,0.64,speed)*(1.0-0.65*edge);
  // Favour the actual sample near a jittered pixel centre over bilinear blur.
  let trust = 1.0-smoothstep(0.1,0.58,length(fract(p)-0.5));
  let sampleColor = mix(curr,textureLoad(src,ip,0).rgb,trust);
  return vec4f(max(mix(sampleColor,rgb,weight-0.09*trust),vec3f(0.0)),1.0);
}`, [catmull]);

export function createTemporalPass() {
  const motion = createMotion();
  const valid = uniform(0), offsets = uniform(new T.Vector4());
  function surface() {
    const buffer = new T.RenderTarget(1, 1, { type: T.HalfFloatType, count: 2, depthTexture: new T.DepthTexture(1, 1, T.FloatType) });
    buffer.textures[0].name = 'output';
    buffer.textures[1].name = 'motionDepth';
    const history = new T.RenderTarget(1, 1, { type: T.HalfFloatType, depthBuffer: false });
    return { buffer, history };
  }
  const pair = [surface(), surface()];
  const stages = pair.map(({ buffer, history }, i) => {
    const prev = pair[1 - i];
    const h = texture(prev.history.texture);
    const reconstruction = new T.NodeMaterial();
    reconstruction.fragmentNode = resolve(texture(buffer.texture), texture(buffer.textures[1]),
      texture(prev.buffer.textures[1]), h, sampler(h), uv(), offsets, valid);
    const display = new T.NodeMaterial();
    display.fragmentNode = texture(history.texture, uv());
    return { reconstruction, displayMaterial: display, resolve: new T.QuadMesh(reconstruction), display: new T.QuadMesh(display) };
  });
  let frame = 0, last: HistoryKey | undefined;
  const perspective = new T.PerspectiveCamera(), ortho = new T.OrthographicCamera();
  return {
    motion, pair, stages,
    render(renderer: T.WebGPURenderer, scene: T.Scene, source: T.Camera, key: HistoryKey, cut: boolean) {
      const reset = resetHistory(last, key, cut);
      if (reset) {
        frame = 0;
        for (const s of pair) {
          s.buffer.setSize(key.width, key.height);
          s.history.setSize(key.nativeWidth, key.nativeHeight);
        }
      }
      // The rig, labels, picks and post-resolve overlays never see a jittered camera.
      const camera = (source as T.PerspectiveCamera).isPerspectiveCamera
        ? perspective.copy(source as T.PerspectiveCamera) : ortho.copy(source as T.OrthographicCamera);
      camera.coordinateSystem = T.WebGPUCoordinateSystem;
      camera.updateProjectionMatrix();
      motion.begin(camera, reset);
      const [x, y] = jitter(frame);
      offsets.value.set(x, y, offsets.value.x, offsets.value.y);
      valid.value = reset ? 0 : 1;
      const e = camera.projectionMatrix.elements, i = camera === perspective ? 8 : 12;
      const sign = camera === perspective ? -1 : 1;
      e[i] += sign * 2 * x / key.width;
      e[i + 1] -= sign * 2 * y / key.height;
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      const slot = frame % 2;
      renderer.setRenderTarget(pair[slot].buffer);
      renderer.setMRT(motion.targets);
      renderer.render(scene, camera);
      renderer.setMRT(null);
      renderer.setRenderTarget(pair[slot].history);
      stages[slot].resolve.render(renderer);
      renderer.setRenderTarget(null);
      stages[slot].display.render(renderer);
      frame++;
      last = key;
    },
    dispose() {
      for (const s of pair) { s.buffer.dispose(); s.history.dispose(); }
      for (const stage of stages) { stage.reconstruction.dispose(); stage.displayMaterial.dispose(); }
    },
  };
}
