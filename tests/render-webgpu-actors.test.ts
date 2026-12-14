// The creature layer on the WebGPU scene: the chimpanzee materials (webgpu/tsl-chimp.ts) and everything else the layer
// draws (webgpu/tsl-creatures-aux.ts), bound to the real headless layer and built into WGSL by three's own builder.
// What a device makes of that WGSL is seen in Chrome; these tests hold what can be read off it without one.
import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import * as T from 'three/webgpu';
import { Owner } from '../src/render/env/shared';
import { PARAM_TEXEL, ROW, ROW_TEXELS } from '../src/render/creatures/rig';
import { createStubEnvPasses } from '../src/render/webgpu/env-bridge-stub';
import { PARTIAL_COVER } from '../src/render/webgpu/traa';
import { BODY_ATTRIBUTES, BODY_STRIDE, createBodyPacker, createChimpMaterials, createChimpStill, packBody, type ChimpMaterials, type PackedBody } from '../src/render/webgpu/tsl-chimp';
import { UNTRACKED_REACTIVE, auxKind, createAuxActors, type AuxActors, type AuxKind } from '../src/render/webgpu/tsl-creatures-aux';
import { createMaterials } from '../src/render/webgpu/tsl-materials';
import { portraitLight } from '../src/render/webgpu/webgpu-portrait';
import { REACTIVE, createSceneMRT } from '../src/render/webgpu/webgpu-post';
import { createStage, type Stage } from './helpers/creature-stage';
import { createShaderBuilder, interStage, reservedNames, stageBindings, vertexInputNames, vertexInputs, type BuiltShader, type Drawable } from './helpers/wgsl-build';

// WebGPU's default limits, which is all the scene's device is asked for.
const LIMITS = { samplersPerStage: 16, vertexBuffers: 8, vertexAttributes: 16, interStage: 16 } as const;
/** The actors' share of a stage's samplers: the environment's light bridge has the rest. */
const SAMPLER_BUDGET = 6;

const isDrawable = (o: T.Object3D): o is T.Object3D & Drawable => (o as T.Mesh).isMesh === true || (o as T.Line).isLine === true || (o as T.Points).isPoints === true;
const chimpMaterial = (set: ChimpMaterials, name: string) => name.startsWith('chimps-lod') ? set.body : name.startsWith('chimps-shells') ? set.shell
  : name === 'chimps-shadow' ? set.shadow : name === 'chimps-xray' ? set.xrayFill : name === 'chimps-xray-outline' ? set.xrayLine : null;

interface Fixture {
  stage: Stage; actors: T.Object3D; scene: T.Scene; camera: T.Camera; owner: Owner; light: ReturnType<typeof createStubEnvPasses>['light'];
  high: ChimpMaterials; smooth: ChimpMaterials; aux: AuxActors; kinds: Map<AuxKind, string[]>;
  /** One entry per material in use, with the mesh it was built for. */
  built: { name: string; mesh: Drawable; material: T.Material; shader: BuiltShader }[];
}
let made: Promise<Fixture> | null = null;

/** The stage with both overlay layers on, its chimp meshes packed and every mesh bound; each material built once. */
function fixture(): Promise<Fixture> {
  return made ??= (async () => {
    const stage = createStage();
    await stage.ready();
    stage.frame.layers.social = true; stage.frame.layers.perception = true;
    for (let i = 0; i < 30; i++) stage.step(1 / 60);
    const scene = stage.scene as unknown as T.Scene, camera = stage.camera as unknown as T.Camera;
    const actors = scene.getObjectByName('creatures');
    const look = stage.layer.gpu;
    assert.ok(actors && look, 'the layer exposes its group and its rows');
    const owner = new Owner(), passes = owner.own(createStubEnvPasses(createMaterials(owner), owner));
    const rows = look.rows as unknown as T.DataTexture, image = rows.image as { data: Float32Array; width: number; height: number };
    const previous = owner.own(new T.DataTexture(new Float32Array(image.data.length), image.width, image.height, T.RGBAFormat, T.FloatType));
    const high = owner.own(createChimpMaterials(rows, previous, passes.light, look.look, look.xray, false));
    const smooth = owner.own(createChimpMaterials(rows, previous, passes.light, look.look, look.xray, true));
    // What each auxiliary mesh is taken for, from the layer's own materials, before they are replaced.
    const kinds = new Map<AuxKind, string[]>();
    actors.traverse(o => {
      if (!isDrawable(o) || o.name.startsWith('chimps-') || (o.material as T.Material).visible === false) return;
      const kind = auxKind(o as T.Mesh, o.material as T.Material);
      kinds.set(kind, [...kinds.get(kind) ?? [], o.name || o.type]);
    });
    const packer = createBodyPacker(() => true, () => {});
    for (const node of actors.children) {
      const material = chimpMaterial(high, node.name);
      if (!material) continue;
      (node as T.Mesh).material = material;
      assert.ok(packer.bind(node as T.Mesh), `${node.name} is packed`);
    }
    const aux = createAuxActors(actors, passes.light, 1);
    aux.bind();
    const shaders = createShaderBuilder(), built: Fixture['built'] = [], seen = new Set<T.Material>();
    const add = (mesh: Drawable, material: T.Material, name: string) => {
      if (seen.has(material)) return;
      seen.add(material);
      built.push({ name, mesh, material, shader: shaders.build(mesh, scene, camera, material) });
    };
    actors.traverse(o => {
      if (!isDrawable(o)) return;
      const material = o.material as T.Material;
      if (material.visible === false || (material as T.ShaderMaterial).isShaderMaterial) return;
      add(o, material, material.name || `${o.name || o.type}:${material.type}`);
      // The Smooth tier draws the same chimp meshes with its own set.
      const other = chimpMaterial(smooth, o.name);
      if (other) add(o, other, `${other.name}:smooth`);
    });
    // The UI picture's still of the body, drawn into a target of its own that takes the colour output alone.
    const single = new T.RenderTarget(4, 4, { type: T.HalfFloatType, samples: 4, depthBuffer: true });
    single.texture.name = 'output';
    const slot = shaders.renderer.getRenderTarget();
    shaders.renderer.setRenderTarget(single);
    add(actors.children.find(o => o.name.startsWith('chimps-lod')) as T.Mesh, owner.own(createChimpStill(rows, portraitLight(passes.light), look.look)), 'chimp-still');
    shaders.renderer.setRenderTarget(slot);
    single.dispose();
    shaders.dispose();
    return { stage, actors, scene, camera, owner, light: passes.light, high, smooth, aux, kinds, built };
  })();
}
after(async () => {
  if (!made) return;
  const f = await made;
  f.aux.dispose();
  f.stage.dispose();
  f.owner.dispose();
});

const named = (f: Fixture, name: string) => {
  const entry = f.built.find(b => b.name === name);
  assert.ok(entry, `a shader was built for ${name}; built: ${f.built.map(b => b.name).join(', ')}`);
  return entry;
};

test('GP-10: no actor shader declares more than six samplers in a stage, and the chimp reads its rows without one', async () => {
  const f = await fixture();
  assert.ok(f.built.length >= 20, `every actor material is built (${f.built.length})`);
  for (const { name, shader } of f.built) {
    for (const stage of ['vertex', 'fragment'] as const) {
      const n = stageBindings(shader[stage]).samplers;
      assert.ok(n <= SAMPLER_BUDGET && n <= LIMITS.samplersPerStage, `${name} ${stage}: ${n} samplers`);
    }
  }
  // Under the stand-in the bridge brings one (its shadow map). The chimp adds none: the row texture is loaded by
  // texel. The perch adds its bark. Overlays sample nothing.
  for (const name of ['chimp-body', 'chimp-shell', 'chimp-body:smooth', 'chimp-shell:smooth']) {
    const s = named(f, name).shader;
    assert.deepEqual([stageBindings(s.vertex).samplers, stageBindings(s.fragment).samplers], [0, 1], name);
    assert.ok(stageBindings(s.vertex).textures >= 1, `${name} reads the row texture in the vertex stage`);
  }
  // The picture's still skins once: it has no use for last frame's rows.
  const still = named(f, 'chimp-still').shader, body = named(f, 'chimp-body').shader;
  assert.deepEqual([stageBindings(still.vertex).samplers, stageBindings(still.fragment).samplers], [0, 1], 'chimp-still');
  assert.equal(stageBindings(still.vertex).textures, stageBindings(body.vertex).textures - 1, 'one row texture less in the vertex stage');
  assert.equal(stageBindings(named(f, 'prop-perch').shader.fragment).samplers, 2, 'perch: bark and the shadow map');
  for (const name of ['nests', 'remains', 'prop-fruit', 'prey']) assert.equal(stageBindings(named(f, name).shader.fragment).samplers, 1, name);
  for (const name of ['chimp-shadow', 'chimp-xray', 'chimp-xray-outline', 'social-disc', 'social-disc-hidden', 'fx-ring', 'fx-blip', 'fx-particle',
    'selection-ring', 'selection-tether', 'selection-fan', 'selection-spot']) {
    const s = named(f, name).shader;
    assert.equal(stageBindings(s.vertex).samplers + stageBindings(s.fragment).samplers, 0, name);
  }
});

test('actor shaders stay inside the device defaults: values between stages, vertex inputs and vertex buffers', async () => {
  const f = await fixture();
  for (const { name, mesh, shader } of f.built) {
    // One of the sixteen is left for the front-facing flag a two-sided material reads.
    assert.ok(interStage(shader.fragment) <= LIMITS.interStage - 1, `${name}: ${interStage(shader.fragment)} values between stages`);
    assert.ok(vertexInputs(shader.vertex) <= LIMITS.vertexAttributes, `${name}: ${vertexInputs(shader.vertex)} vertex inputs`);
    // A buffer per attribute, one for every view of an interleaved buffer, one for each input three adds itself.
    const buffers = new Set<unknown>();
    for (const input of vertexInputNames(shader.vertex)) {
      const attribute = mesh.geometry.getAttribute(input) as T.BufferAttribute | T.InterleavedBufferAttribute | undefined;
      buffers.add(attribute ? (attribute as T.InterleavedBufferAttribute).data ?? attribute : input);
    }
    assert.ok(buffers.size <= LIMITS.vertexBuffers, `${name}: ${buffers.size} vertex buffers`);
  }
  // The body's seven per-vertex attributes are one buffer: with the slot, the fade and the shell layer a draw binds four.
  const shell = named(f, 'chimp-shell');
  const inputs = vertexInputNames(shell.shader.vertex);
  for (const [attribute] of BODY_ATTRIBUTES) assert.ok(inputs.includes(attribute), `the shell reads ${attribute}`);
  assert.equal(new Set(BODY_ATTRIBUTES.map(([attribute]) => (shell.mesh.geometry.getAttribute(attribute) as T.InterleavedBufferAttribute).data)).size, 1);
  assert.equal(interStage(named(f, 'chimp-body').shader.fragment), 10, 'the body passes ten values down');
  assert.equal(interStage(named(f, 'chimp-still').shader.fragment), 9, 'the still leaves out where the vertex was last frame');
});

test('the chimp shaders read parameter texels by the row layout, and nothing outside a row', async () => {
  const f = await fixture();
  const parameters = new Set<number>(Object.values(ROW));
  for (const name of ['chimp-body', 'chimp-shell', 'chimp-still', 'chimp-shadow', 'chimp-xray', 'chimp-xray-outline']) {
    const { vertex, fragment } = named(f, name).shader, code = vertex + fragment;
    // Texels asked for by number: through the row helper, or loaded directly in the surface function.
    const asked = [...code.matchAll(/chimpRow\s*\(\s*\w+\s*,\s*[\w.]+\s*,\s*(\d+)\s*\)/g), ...code.matchAll(/textureLoad\(\s*rows\s*,\s*vec2i\(\s*(\d+)\s*,/g)].map(m => Number(m[1]));
    assert.ok(asked.length > 0, `${name} reads parameters`);
    for (const texel of asked) {
      assert.ok(texel >= PARAM_TEXEL && texel < ROW_TEXELS, `${name}: texel ${texel} is a parameter of the row`);
      assert.ok(parameters.has(texel), `${name}: texel ${texel} is named in ROW`);
    }
    // Bones are four texels each from the start of the row.
    assert.match(vertex, /let x = i32\(index \+ 0\.5\) \* 4;/, `${name} finds a bone by its index`);
  }
  const body = named(f, 'chimp-body').shader;
  for (const texel of [ROW.P0, ROW.P1, ROW.P2, ROW.P3, ROW.P4, ROW.P5]) assert.ok(body.fragment.includes(`vec2i(${texel}, slot)`), `the surface reads texel ${texel}`);
});

test('a halo layer and a fading body report partial cover, which the resolve keeps the history of', async () => {
  const f = await fixture();
  const flag = PARTIAL_COVER.toFixed(5);
  assert.ok(PARTIAL_COVER < 0, 'the flag cannot be mistaken for a reactivity');
  assert.ok(named(f, 'chimp-shell').shader.fragment.includes(`chimp.reactive = ${flag};`), 'every shell fragment is cut by the dither');
  assert.ok(named(f, 'chimp-body').shader.fragment.includes(`if (p3.w > 0.0 || bindFade.w < 1.0) { chimp.reactive = ${flag}; }`), 'a body only while it fades');
  // The dither moves with the frame counter, so the resolve has something to average.
  assert.match(named(f, 'chimp-shell').shader.fragment, /fn chimpDither\(p: vec2f, frame: f32\)/);
});

test('overlays leave the motion attachment to what is behind them; lit actors write their own', async () => {
  const f = await fixture();
  const untouched = /output\.m1 = vec4<f32>\( 0\.0, 0\.0, 0\.0, 0\.0 \);/;
  for (const name of ['chimp-xray', 'chimp-xray-outline', 'social-disc', 'social-disc-hidden', 'fx-ring', 'fx-blip', 'fx-particle', 'selection-ring',
    'selection-tether', 'selection-fan', 'selection-spot']) {
    const entry = named(f, name);
    assert.match(entry.shader.fragment, untouched, name);
    assert.ok(entry.material.transparent && !entry.material.depthWrite, `${name} blends and writes no depth`);
  }
  for (const name of ['chimp-body', 'chimp-shell', 'nests', 'remains', 'prop-fruit', 'prop-perch', 'prey']) {
    const entry = named(f, name);
    assert.doesNotMatch(entry.shader.fragment, untouched, name);
    assert.match(entry.shader.fragment, /output\.m1 = /, name);
    assert.ok(!entry.material.transparent, `${name} is opaque`);
  }
  // The picture's target has no motion attachment and its still writes none.
  assert.doesNotMatch(named(f, 'chimp-still').shader.fragment, /output\.m1/);
  assert.match(named(f, 'chimp-still').shader.fragment, /output\.m0 = /);
  // The attachment blends the way the material does, which is what makes zero alpha mean "keep".
  const blend = createSceneMRT().getBlendMode('motionDepth') as { blending: number } | null;
  assert.equal(blend?.blending, T.MaterialBlending);
  assert.equal(UNTRACKED_REACTIVE, REACTIVE.windTip);
});

test('no shader declares a name the language keeps for itself', async () => {
  const f = await fixture();
  for (const { name, shader } of f.built) assert.deepEqual(reservedNames(shader.vertex + shader.fragment), [], name);
  assert.deepEqual(reservedNames('fn f(target: vec4f) -> f32 { let smooth = 1.0; return smooth; }').sort(), ['smooth', 'target'], 'the check sees a parameter and a variable');
});

test('every auxiliary mesh of the layer is taken for what it is and gets a material this renderer can draw', async () => {
  const f = await fixture();
  const count = (kind: AuxKind) => f.kinds.get(kind)?.length ?? 0;
  assert.deepEqual(f.kinds.get('unknown') ?? [], [], 'no shader without a port');
  assert.deepEqual([count('perch'), count('disc'), count('ring'), count('particles'), count('selection'), count('tether'), count('fan'), count('spot')], [1, 2, 2, 1, 1, 1, 1, 1]);
  // Six props, nests, remains and three colobus meshes.
  assert.equal(count('solid'), 11, (f.kinds.get('solid') ?? []).join(', '));
  // Party ribbons, bond arcs, chase streaks, memory markers and their lines: three converts those itself.
  assert.equal(count('builtin'), 5, (f.kinds.get('builtin') ?? []).join(', '));
  let drawn = 0;
  f.actors.traverse(o => {
    if (!isDrawable(o)) return;
    const material = o.material as T.Material;
    if (material.visible === false) return;
    drawn++;
    // A WebGL shader cannot be converted: such a mesh must have been replaced or hidden.
    if ((material as T.ShaderMaterial).isShaderMaterial) assert.equal(o.visible, false, `${o.name || o.type} still carries a WebGL shader`);
    else assert.ok((material as T.NodeMaterial).isNodeMaterial || (material as T.MeshBasicMaterial).isMeshBasicMaterial || (material as T.LineBasicMaterial).isLineBasicMaterial, `${o.name || o.type}: ${material.type}`);
  });
  assert.ok(drawn >= 30, `the layer's meshes were visited (${drawn})`);
  // Casters join the stand-in's shadow layer; bones on the ground cast nothing.
  assert.ok((f.actors.getObjectByName('nests') as T.Mesh).layers.isEnabled(1) && (f.actors.getObjectByName('prop-perch') as T.Mesh).layers.isEnabled(1));
  assert.ok(!(f.actors.getObjectByName('remains') as T.Mesh).layers.isEnabled(1));
  assert.ok(f.aux.bytes() > 100_000 && f.aux.held(), `the meshes' buffers are counted (${f.aux.bytes()} B)`);
});

test('particles are one quad per live particle over the layer\'s own arrays', async () => {
  const f = await fixture();
  const fx = f.actors.getObjectByName('fx')!;
  const points = fx.children.find(o => (o as T.Points).isPoints) as T.Points, quads = fx.getObjectByName('fx-particles') as T.Mesh<T.InstancedBufferGeometry>;
  assert.ok(points && quads, 'the points and their quads');
  assert.equal(points.visible, false, 'a WebGPU point is one pixel: the points themselves are not drawn');
  for (const [from, to] of [['position', 'aCentre'], ['aColor', 'aTint'], ['aSize', 'aSize']] as const) {
    assert.equal(quads.geometry.getAttribute(to).array, points.geometry.getAttribute(from).array, `${to} is the layer's ${from} array`);
  }
  const centre = quads.geometry.getAttribute('aCentre') as T.InstancedBufferAttribute, before = centre.version;
  points.geometry.setDrawRange(0, 5);
  (points.geometry.getAttribute('position') as T.BufferAttribute).needsUpdate = true;
  f.aux.bind();
  assert.deepEqual([quads.geometry.instanceCount, quads.visible], [5, true]);
  assert.ok(centre.version > before, 'the quads upload when the layer rewrote its arrays');
  const steady = centre.version;
  f.aux.bind();
  assert.equal(centre.version, steady, 'and not otherwise');
  points.geometry.setDrawRange(0, 0);
  f.aux.bind();
  assert.deepEqual([quads.geometry.instanceCount, quads.visible], [0, false]);
});

test('packBody moves the seven per-vertex attributes into one 104-byte vertex, in place, once per shared set', () => {
  const vertices = 5;
  const level = new T.BufferGeometry();
  let seed = 0;
  for (const [name, size] of BODY_ATTRIBUTES) level.setAttribute(name, new T.Float32BufferAttribute(Float32Array.from({ length: vertices * size }, () => ++seed), size));
  level.setIndex([0, 1, 2, 2, 3, 4]);
  const slot = new T.InstancedBufferAttribute(new Float32Array(3), 1);
  level.setAttribute('aSlot', slot);
  // A wrapper that borrows the level's attributes, as the shells, the caster and the portrait do.
  const wrapper = new T.BufferGeometry();
  for (const [name] of BODY_ATTRIBUTES) wrapper.setAttribute(name, level.getAttribute(name));
  const sources = new Map(BODY_ATTRIBUTES.map(([name]) => [name, level.getAttribute(name) as T.BufferAttribute]));
  const cache = new WeakMap<object, PackedBody>();

  assert.equal(BODY_ATTRIBUTES.reduce((sum, [, size]) => sum + size, 0), BODY_STRIDE);
  assert.equal(BODY_STRIDE * 4, 104);
  const packed = packBody(level, cache);
  assert.ok(packed, 'the first geometry of a set creates the buffer');
  assert.equal(packed.buffer.stride, BODY_STRIDE);
  assert.equal((packed.buffer.array as Float32Array).length, vertices * BODY_STRIDE);
  let offset = 0;
  for (const [name, size] of BODY_ATTRIBUTES) {
    const view = level.getAttribute(name) as T.InterleavedBufferAttribute, source = sources.get(name)!;
    assert.ok(view.isInterleavedBufferAttribute && view.data === packed.buffer, `${name} is a view of the buffer`);
    assert.deepEqual([view.itemSize, view.offset, view.count], [size, offset, vertices], name);
    for (let i = 0; i < vertices; i++) for (let k = 0; k < size; k++) assert.equal(view.getComponent(i, k), source.getComponent(i, k), `${name}[${i}][${k}]`);
    offset += size;
  }
  assert.equal(level.getAttribute('aSlot'), slot, 'per-instance attributes stay where they are');
  assert.equal(packBody(level, cache), null, 'a packed geometry is left alone');
  // The wrapper still holds the loose attributes: it joins the buffer made for them.
  assert.equal(packBody(wrapper, cache), null, 'a borrower creates nothing');
  for (const [name] of BODY_ATTRIBUTES) assert.equal(wrapper.getAttribute(name), level.getAttribute(name), `${name} is shared again`);

  const broken = new T.BufferGeometry();
  broken.setAttribute('position', new T.Float32BufferAttribute(new Float32Array(9), 3));
  assert.throws(() => packBody(broken, new WeakMap()), /normal is missing/);
});

test('the body packer reserves each buffer once, holds a refused mesh back and releases with the last geometry', () => {
  const geometry = (vertices: number, index: number[] | null) => {
    const g = new T.BufferGeometry();
    for (const [name, size] of BODY_ATTRIBUTES) g.setAttribute(name, new T.Float32BufferAttribute(new Float32Array(vertices * size), size));
    if (index) g.setIndex(index);
    return g;
  };
  const borrow = (from: T.BufferGeometry, into = new T.BufferGeometry()) => {
    for (const [name] of BODY_ATTRIBUTES) into.setAttribute(name, from.getAttribute(name));
    into.setIndex(from.index);
    return into;
  };
  const reserved: [number, number][] = [], released: number[] = [];
  let grant = true;
  const packer = createBodyPacker((id, bytes) => { reserved.push([id, bytes]); return grant; }, id => { released.push(id); });
  const coarse = geometry(4, [0, 1, 2, 2, 3, 0]), fine = geometry(9, [0, 1, 2]);
  const body = new T.Mesh(coarse), shell = new T.Mesh(borrow(coarse)), finer = new T.Mesh(fine);

  assert.ok(packer.bind(body));
  // Six 32-bit... the index of six entries is 16-bit: 12 B next to four 104 B vertices.
  assert.deepEqual(reserved, [[0, 4 * 104 + (coarse.index!.array as Uint16Array).byteLength]]);
  assert.ok(packer.bind(shell) && packer.bind(body), 'a borrower and a second look');
  assert.equal(reserved.length, 1, 'one reservation for the buffer they share');

  // A finer level arrives while memory is short: it is not drawn, and is asked for again each frame until granted.
  grant = false;
  assert.equal(packer.bind(finer), false);
  assert.equal(packer.bind(finer), false);
  assert.deepEqual(reserved.slice(1).map(([id]) => id), [1, 1]);
  grant = true;
  assert.ok(packer.bind(finer));
  assert.equal(reserved.length, 4);
  assert.ok(packer.bind(finer));
  assert.equal(reserved.length, 4, 'a held buffer is not asked for again');

  // The shell moves to the finer level's attributes (the layer does this when a finer level arrives).
  borrow(fine, shell.geometry);
  assert.ok(packer.bind(shell));
  assert.deepEqual(released, [], 'the coarse buffer still has the body');
  assert.equal(reserved.length, 4, 'the finer buffer was already held');
  coarse.dispose();
  assert.deepEqual(released, [0], 'its last geometry is gone');
  shell.geometry.dispose();
  assert.deepEqual(released, [0], 'the finer buffer still has its level');
  fine.dispose();
  assert.deepEqual(released, [0, 1]);
});

test('auxiliary actors are held back while their memory is refused, and the layer gets its materials back', async () => {
  const f = await fixture();
  // A second stage: the binder is taken through refusal, grant and disposal on its own.
  const stage = createStage();
  stage.frame.layers.social = true; stage.frame.layers.perception = true;
  for (let i = 0; i < 4; i++) stage.step(1 / 60);
  const actors = (stage.scene as unknown as T.Scene).getObjectByName('creatures')!;
  const originals = new Map<T.Object3D, { material: T.Material; visible: boolean; mask: number }>();
  actors.traverse(o => { if (isDrawable(o)) originals.set(o, { material: o.material as T.Material, visible: o.visible, mask: o.layers.mask }); });
  const asked: number[] = [];
  let grant = false;
  const aux = createAuxActors(actors, f.light, 1, bytes => { asked.push(bytes); return grant; });
  aux.bind();
  const ported: T.Material[] = [];
  actors.traverse(o => { if (isDrawable(o) && (o.material as T.NodeMaterial).isNodeMaterial) ported.push(o.material as T.Material); });
  assert.ok(ported.length >= 20 && asked.length === 1 && asked[0] === aux.bytes() && asked[0] > 0, 'asked once, for everything, before drawing');
  assert.ok(!aux.held() && ported.every(m => m.visible === false), 'refused: nothing of it is drawn');
  aux.bind();
  assert.equal(asked.length, 2, 'asked again the next frame');
  grant = true;
  aux.bind();
  assert.ok(aux.held() && ported.every(m => m.visible === true), 'granted: drawn');
  aux.bind();
  assert.equal(asked.length, 3, 'a granted size is not asked for again');

  // Pipelines of the hidden meshes are built one at a time, each made visible only for the call.
  const compiled: string[] = [];
  await aux.warm(async node => { compiled.push(node.name || node.type); assert.equal(node.visible, true, 'visible while the compile call collects it'); });
  assert.ok(compiled.includes('fx-particles') && compiled.length >= 20, `every bound mesh is warmed (${compiled.length})`);
  for (const [o, was] of originals) if ((o as T.Points).isPoints !== true) assert.equal(o.visible, was.visible, `${o.name || o.type} is as visible as before`);

  aux.dispose();
  for (const [o, was] of originals) {
    assert.equal((o as Drawable).material, was.material, `${o.name || o.type} has its own material again`);
    assert.equal(o.visible, was.visible, `${o.name || o.type} is as visible as before`);
    assert.equal(o.layers.mask, was.mask, `${o.name || o.type} is on its own layers again`);
  }
  assert.equal(actors.getObjectByName('fx-particles'), undefined, 'the quads are gone');
  // The layer's own disposal writes through its materials' uniforms: it must find them.
  assert.doesNotThrow(() => stage.dispose());
});

test('GI-3: 600 frames of the layer, packed and bound for WebGPU, leave the World exactly as its script left it', async () => {
  const stage = createStage();
  await stage.ready();
  stage.frame.layers.social = true; stage.frame.layers.perception = true;
  const scene = stage.scene as unknown as T.Scene, actors = scene.getObjectByName('creatures'), look = stage.layer.gpu;
  assert.ok(actors && look, 'the layer exposes its group and its rows');
  const owner = new Owner(), passes = owner.own(createStubEnvPasses(createMaterials(owner), owner));
  const rows = look.rows as unknown as T.DataTexture, image = rows.image as { data: Float32Array; width: number; height: number };
  const previous = owner.own(new T.DataTexture(new Float32Array(image.data.length), image.width, image.height, T.RGBAFormat, T.FloatType));
  const set = owner.own(createChimpMaterials(rows, previous, passes.light, look.look, look.xray, false));
  const packer = createBodyPacker(() => true, () => {}), aux = createAuxActors(actors, passes.light, 1);
  // The stage moves its scripted world and then calls the layer. Everything a frame does after the script is bracketed
  // here: the layer's update, then what the WebGPU scene adds to it (body meshes repacked, every other mesh bound).
  const layer = stage.layer as { update(frame: typeof stage.frame): void }, update = layer.update.bind(layer);
  let frames = 0, moved = 0, last = '';
  layer.update = frame => {
    const before = JSON.stringify(stage.world);
    if (before !== last) moved++;
    last = before;
    update(frame);
    for (const node of actors.children) {
      const material = chimpMaterial(set, node.name);
      if (!material) continue;
      (node as T.Mesh).material = material;
      packer.bind(node as T.Mesh);
    }
    aux.bind();
    assert.ok(JSON.stringify(stage.world) === before, `frame ${frames}: drawing changed the World`);
    frames++;
  };
  for (let i = 0; i < 600; i++) stage.step(1 / 60);
  assert.equal(frames, 600);
  assert.ok(moved >= 30, `the script moved the world on ${moved} frames, so there was something to hold still`);
  const seen = new Set<number>();
  for (const id of stage.ids) if (stage.anim(id).visible) seen.add(stage.anim(id).lod);
  assert.ok(seen.size >= 3, `animals were drawn at ${seen.size} body levels`);
  layer.update = update;
  aux.dispose();
  stage.dispose();
  owner.dispose();
});
