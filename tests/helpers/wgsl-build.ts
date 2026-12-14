// Builds, under Node, the WGSL three would hand a device for a mesh drawn into the WebGPU scene's targets: three's own
// node builder over a renderer that was never initialised, with the limits the scene's device has (WebGPU's defaults).
// Nothing is compiled. This answers what a shader declares (bindings, vertex inputs, values passed between stages),
// not whether a device accepts it; that is seen in Chrome.
import * as T from 'three/webgpu';
import { createSceneMRT } from '../../src/render/webgpu/webgpu-post';

export interface BuiltShader { vertex: string; fragment: string }
export type Drawable = T.Object3D & { material: T.Material | T.Material[]; geometry: T.BufferGeometry };

type Builder = { scene: T.Scene; material: T.Material; camera: T.Camera; context: { material: T.Material }; build(): void; vertexShader: string; fragmentShader: string };

export function createShaderBuilder() {
  const canvas = { style: {}, width: 4, height: 4, addEventListener() {}, removeEventListener() {}, getContext: () => null } as unknown as HTMLCanvasElement;
  const renderer = new T.WebGPURenderer({ canvas, reversedDepthBuffer: true, antialias: false });
  // What the builder asks a device: the size a uniform buffer may have (instance matrices go in one when they fit)
  // and its features.
  Object.assign(renderer.backend, { device: { limits: { maxUniformBufferBindingSize: 65536 }, features: new Set<string>() } });
  Object.assign(renderer, { _initialized: true });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = T.PCFShadowMap;
  renderer.toneMapping = T.NoToneMapping;
  renderer.outputColorSpace = T.LinearSRGBColorSpace;
  // The scene slot: colour and the motion attachment, as scene-webgpu.ts sets them up.
  const target = new T.RenderTarget(4, 4, { count: 2, type: T.HalfFloatType, depthBuffer: true, stencilBuffer: false, samples: 0, generateMipmaps: false });
  target.textures[0].name = 'output'; target.textures[1].name = 'motionDepth';
  renderer.setRenderTarget(target);
  renderer.setMRT(createSceneMRT());
  return {
    renderer,
    /** The two stages of `object` drawn with `material` (its own by default). */
    build(object: Drawable, scene: T.Scene, camera: T.Camera, material: T.Material = object.material as T.Material): BuiltShader {
      const builder = new T.WGSLNodeBuilder(object, renderer) as unknown as Builder;
      builder.scene = scene; builder.material = material; builder.camera = camera; builder.context.material = material;
      builder.build();
      return { vertex: builder.vertexShader, fragment: builder.fragmentShader };
    },
    dispose() { target.dispose(); },
  };
}

const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length;

/** Sampler and texture bindings one stage declares. */
export function stageBindings(wgsl: string): { samplers: number; textures: number } {
  return {
    samplers: count(wgsl, /\bvar\s+\w+\s*:\s*sampler(?:_comparison)?\s*;/g),
    textures: count(wgsl, /\bvar\s+\w+\s*:\s*texture_\w+(?:\s*<[^>]*>)?\s*;/g),
  };
}

/** The body of the first struct or parameter list that follows `marker`, up to its closing bracket. */
function block(wgsl: string, marker: RegExp, open: string, close: string): string {
  const at = wgsl.search(marker);
  if (at < 0) return '';
  const from = wgsl.indexOf(open, at);
  let depth = 0;
  for (let i = from; i < wgsl.length; i++) {
    if (wgsl[i] === open) depth++;
    else if (wgsl[i] === close && --depth === 0) return wgsl.slice(from + 1, i);
  }
  return '';
}

/** Values the vertex stage hands the fragment stage (the fragment entry point's located inputs). */
export function interStage(fragment: string): number {
  return count(block(fragment, /\bfn\s+main\s*\(/, '(', ')'), /@location\(\s*\d+\s*\)/g);
}

/** Vertex inputs: one location each, four for a matrix. */
export function vertexInputs(vertex: string): number {
  return count(block(vertex, /\bfn\s+main\s*\(/, '(', ')'), /@location\(\s*\d+\s*\)/g);
}

/** Names of the vertex stage's located inputs, in order. */
export function vertexInputNames(vertex: string): string[] {
  return [...block(vertex, /\bfn\s+main\s*\(/, '(', ')').matchAll(/@location\(\s*\d+\s*\)\s*(\w+)\s*:/g)].map(m => m[1]);
}

// Words a WGSL identifier may not be: the language's keywords and the words its specification reserves.
const WGSL_RESERVED = new Set(`alias break case const const_assert continue continuing default diagnostic discard else enable false fn for if let loop
  override requires return struct switch true var while
  NULL Self abstract active alignas alignof as asm asm_fragment async attribute auto await become cast catch class co_await co_return co_yield coherent
  column_major common compile compile_fragment concept const_cast consteval constexpr constinit crate debugger decltype delete demote demote_to_helper do
  dynamic_cast enum explicit export extends extern external fallthrough filter final finally friend from fxgroup get goto groupshared highp impl implements
  import inline instanceof interface layout lowp macro macro_rules match mediump meta mod module move mut mutable namespace new nil noexcept noinline
  nointerpolation non_coherent noncoherent noperspective null nullptr of operator package packoffset partition pass patch pixelfragment precise precision
  premerge priv protected pub public readonly ref regardless register reinterpret_cast require resource restrict self set shared sizeof smooth snorm static
  static_assert static_cast std subroutine super target template this thread_local throw trait try type typedef typeid typename typeof union unless unorm
  unsafe unsized use using varying virtual volatile wgsl where with writeonly yield`.split(/\s+/).filter(Boolean));

/** Names a shader declares (functions, parameters, members, variables) that the language keeps for itself. */
export function reservedNames(wgsl: string): string[] {
  const code = wgsl.replace(/\/\/[^\n]*/g, '');
  const names = new Set<string>();
  for (const m of code.matchAll(/\bfn\s+(\w+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\b(?:let|const)\s+(\w+)/g)) names.add(m[1]);
  for (const m of code.matchAll(/\bvar\s*(?:<[^>]*>)?\s+(\w+)/g)) names.add(m[1]);
  // A name before a colon is a parameter, a struct member or a typed variable.
  for (const m of code.matchAll(/(\w+)\s*:(?!:)/g)) names.add(m[1]);
  return [...names].filter(name => WGSL_RESERVED.has(name) && name !== 'default');
}
