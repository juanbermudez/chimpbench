import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { createWebGPUSceneAdapter, probeWebGPUSupport, wantsWebGPU } from '../src/render/webgpu';
import { createTemporalPass, halton, jitter, resetHistory, targetBytes, varianceClip } from '../src/render/webgpu/traa';
import { createMaterials, sourceTexture } from '../src/render/webgpu/tsl-materials';
import { createChimpMaterials } from '../src/render/creatures/material';
import { Owner } from '../src/render/env/shared';

test('only a literal backend=webgpu requests the optional renderer', async () => {
  for (const query of ['', '?webgpu=1', '?backend=WebGPU', '?backend=webgpu2', '?backend=webgl2&backend=webgpu']) {
    assert.equal(wantsWebGPU(query), false);
    const fallback = () => { throw new Error('not called'); };
    assert.equal(await createWebGPUSceneAdapter(query, fallback), fallback);
  }
  assert.ok(wantsWebGPU('?seed=48&backend=webgpu'));
});

test('unsupported, denied and missing adapters give actionable fallback diagnostics', async () => {
  for (const [result, message] of [
    [await probeWebGPUSupport(null), /navigator.gpu/],
    [await probeWebGPUSupport({ requestAdapter: async () => null }), /No WebGPU adapter/],
    [await probeWebGPUSupport({ requestAdapter: async () => { throw new Error('denied'); } }), /denied/],
  ] as const) {
    assert.equal(result.supported, false);
    assert.match(result.reason, message);
  }
  const adapter = {} as GPUAdapter;
  assert.deepEqual(await probeWebGPUSupport({ requestAdapter: async () => adapter }), { supported: true, adapter });
});

test('centred Halton jitter is deterministic, bounded and visits all four subpixels', () => {
  assert.equal(halton(5, 2), 0.625);
  assert.equal(halton(3, 3), 1/9);
  assert.throws(() => halton(1, 1), RangeError);
  assert.deepEqual(jitter(0), [0, 1/3-0.5]);
  const cells = new Set<string>();
  for (let i = 0; i < 16; i++) {
    const [x,y] = jitter(i);
    assert.ok(Math.abs(x) < 0.5 && Math.abs(y) < 0.5);
    assert.deepEqual(jitter(i+16), [x,y]);
    cells.add(String([x >= 0, y >= 0]));
  }
  assert.equal(cells.size, 4);
});

test('variance clip preserves inliers, bounds highlights and rejects stale chroma on flat surfaces', () => {
  assert.equal(varianceClip(1, [0,1,2]), 1);
  assert.equal(varianceClip(-0.75, Array(9).fill(0.25)), 0.25);
  assert.equal(varianceClip(40, [0,0,2,2]), 2.25);
  assert.equal(varianceClip(-40, [0,0,2,2]), -0.25);
});

const key = { mode:'close', window:{}, width:1440, height:900, nativeWidth:2880, nativeHeight:1800 };
test('history survives steady frames only within the same mode, window and resolutions', () => {
  assert.ok(resetHistory(undefined,key,false));
  assert.ok(!resetHistory(key,{ ...key },false));
  assert.ok(resetHistory(key,key,true));
  for (const patch of [{mode:'rts'},{window:{}},{width:900},{height:450},{nativeWidth:1440},{nativeHeight:900}]) {
    assert.ok(resetHistory(key,{ ...key, ...patch },false));
  }
  assert.deepEqual(targetBytes(1440,900,2880,1800), { history:82944000, color:20736000, motionDepth:20736000, depth:10368000 });
});

test('TRAA alternates native FP16 histories, jitters a private camera and restarts phase on cuts', () => {
  const pass = createTemporalPass(), scene = new T.Scene();
  const phases: number[][] = [], targets: (T.RenderTarget | null)[] = [];
  const renderer = {
    setRenderTarget(t: T.RenderTarget | null) { targets.push(t); },
    setMRT() {},
    render(object: T.Object3D, camera: T.Camera) {
      if (object === scene) phases.push(camera.projectionMatrix.toArray());
    },
  } as unknown as T.WebGPURenderer;
  for (const camera of [new T.PerspectiveCamera(), new T.OrthographicCamera()]) {
    const original = camera.projectionMatrix.clone();
    phases.length = targets.length = 0;
    for (const cut of [true, false, true]) pass.render(renderer, scene, camera, key, cut);
    assert.notDeepEqual(phases[0],phases[1]);
    assert.deepEqual(phases[0],phases[2]);
    assert.ok(camera.projectionMatrix.equals(original));
    assert.equal(targets[1],pass.pair[0].history);
    assert.equal(targets[4],pass.pair[1].history);
    assert.equal(targets[7],pass.pair[0].history);
    assert.equal(targets[8],null);
    assert.equal(pass.pair[0].history.width,2880);
    assert.equal(pass.pair[0].history.texture.type,T.HalfFloatType);
    assert.equal(pass.pair[0].buffer.textures[1].name,'motionDepth');
    assert.ok(pass.stages[0].reconstruction.fragmentNode?.isNode);
  }
  pass.dispose();
});

test('TSL canopy and four-bone skin use separate motion outputs and the real animal palette', () => {
  const owner = new Owner(), pass = owner.own(createTemporalPass());
  const materials = createMaterials(pass.motion,owner);
  const source = createChimpMaterials(2);
  const bones = sourceTexture(source.material,'uBones');
  assert.equal(bones,source.texture);
  const prior = owner.own(new T.DataTexture());
  const body = materials.body(bones,prior), leaves = owner.own(materials.foliage(new T.Texture(),true));
  assert.notEqual(materials.wind.value,materials.lastWind.value);
  for (const m of [body,leaves]) {
    assert.ok(m.positionNode?.isNode);
    assert.ok(m.mrtNode?.has('motionDepth'));
    assert.ok(m.colorNode?.isNode);
  }
  assert.notEqual(body.mrtNode,leaves.mrtNode);
  assert.ok(leaves.alphaTest > 0 && !leaves.transparent);
  owner.dispose();
  source.material.dispose(); source.depth.dispose(); source.shell.dispose(); source.texture.dispose();
});
