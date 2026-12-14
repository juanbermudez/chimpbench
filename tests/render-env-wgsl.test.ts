import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const playwright = homedir()+'/.cache/chimpbench/playwright/node_modules/playwright-core/index.mjs';

// Build in memory, with no application entry, env files, asset output or HTTP
// server. Exercise the real r186 node builder and the adapter's WGSL compiler.
const entry = `
import * as T from 'three/webgpu';
import { createWorld } from './src/simulation';
import { createSharedUniforms, Owner, createNoiseTexture, biomeEffects } from './src/render/env/shared';
import { createCuller } from './src/render/env/cells';
import { createOccluderTable } from './src/render/env/occluders';
import { createTerrain } from './src/render/env/terrain';
import { createVegetation, sweepDescriptor } from './src/render/env/vegetation';
import { createWater, waterInputs } from './src/render/env/water';
import { sweepNode } from './src/render/webgpu/tsl-env';
import { createEnvPasses } from './src/render/webgpu/env-passes';
import { createEnvState, readEnvironment } from './src/render/env/shared';
import { createFieldEnv } from './src/render/env/field-env';
import { mrt, output, positionWorld, normalWorldGeometry, float, vec3, vec4, Fn, uniform, varyingProperty, vertexIndex } from 'three/tsl';

// Exercise the same TSL decoder against every vertex of a real row. An
// RGBA32F point target records unprojected XYZ under a non-identity transform.
async function readSweep(renderer, root, name, slot, index) {
  const source=root.getObjectByName(name), desc=sweepDescriptor(source.geometry);
  const n=desc.stride, base=n*slot;
  const matrix=new T.Matrix4().makeRotationY(.712).scale(new T.Vector3(1.3,2.1,.41));
  matrix.setPosition(index*2912.5,41.36,-index*3877.25);
  const target=new T.RenderTarget(n,1,{format:T.RGBAFormat,type:T.FloatType,depthBuffer:false});
  const g=new T.BufferGeometry();
  g.setAttribute('position',new T.Float32BufferAttribute(new Float32Array(n*3),3));
  g.setAttribute('aCrown',new T.Float32BufferAttribute(new Float32Array(n).fill(base),1));
  const m=new T.NodeMaterial(), s=new T.Scene(), camera=new T.OrthographicCamera(-1,1,1,-1,.1,10);
  const decoded=varyingProperty('vec3'), normal=varyingProperty('vec3'), coord=varyingProperty('vec2');
  m.vertexNode=Fn(()=>{
    decoded.assign(sweepNode(desc,uniform(matrix),coord,normal));
    return vec4(float(vertexIndex).add(.5).mul(2/n).sub(1),0,.5,1);
  })();
  m.fragmentNode=vec4(decoded,1);
  const point=new T.Points(g,m);
  point.frustumCulled=false;
  s.add(point);
  renderer.setRenderTarget(target);
  renderer.render(s,camera);
  const pixels=await renderer.readRenderTargetPixelsAsync(target,0,0,n,1);
  renderer.setRenderTarget(null);
  const actual=new Float32Array(pixels.buffer,pixels.byteOffset,n*4);
  let error=0;
  for(let j=0;j<n;j++){
    const expected=new T.Vector3().fromArray(desc.texture.image.data,8*(base+j)).applyMatrix4(matrix);
    const pos=new T.Vector3().fromArray(actual,4*j);
    if(actual[4*j+3]!==1) throw Error('Missing GPU vertex '+name+' '+j);
    error=Math.max(error,pos.distanceTo(expected)*1000);
  }
  g.dispose(); m.dispose(); target.dispose();
  return error;
}

export async function probe() {
  const adapter=await navigator.gpu.requestAdapter();
  if (!adapter) throw Error('Chrome did not expose a WebGPU adapter');
  const device=await adapter.requestDevice();
  const problems=[], pending=[], counts=[], roles=[];
  device.onuncapturederror=e=>{ problems.push(e.error.message); console.error(e.error.message); };
  device.lost.then(info=>{ if(info.reason!=='destroyed') console.error(info.message); });
  const compile=device.createShaderModule.bind(device);
  let failCompilation;
  const invalidShader=new Promise((_,reject)=>{failCompilation=reject;});
  const layout=device.createPipelineLayout.bind(device), bind=device.createBindGroupLayout.bind(device);
  const entries=new WeakMap();
  device.createBindGroupLayout=d=>{
    const result=bind(d);
    entries.set(result,d.entries);
    return result;
  };
  device.createPipelineLayout=d=>{
    const slots=d.bindGroupLayouts.flatMap(g=>entries.get(g) || []);
    for(const stage of [GPUShaderStage.VERTEX,GPUShaderStage.FRAGMENT]) {
      const visible=slots.filter(s=>(s.visibility & stage)!==0);
      const sampled=visible.filter(s=>s.texture).length, samplers=visible.filter(s=>s.sampler).length;
      if(samplers>6 || sampled>16) problems.push('layout stage '+stage+': '+samplers+' samplers / '+sampled+' textures');
    }
    return layout(d);
  };
  device.createShaderModule=d=>{
    const code=d.code, stage=code.includes('@vertex')?'vertex':'fragment';
    const samplers=(code.match(/:\\s*sampler(?:_comparison)?\\s*;/g)||[]).length;
    const sampled=(code.match(/:\\s*texture_(?:depth_|cube|2d|3d)/g)||[]).length;
    counts.push([stage,samplers,sampled]);
    if(samplers>6 || sampled>16) problems.push(stage+' '+samplers+' samplers '+sampled+' textures '+d.label+' '+code.slice(0,100));
    const m=compile(d);
    pending.push(m.getCompilationInfo().then(info=>{
      for (const msg of info.messages) if (msg.type==='error') {
        const line=msg.message+' '+code.split('\\n')[msg.lineNum-1];
        problems.push(line); failCompilation(Error(line));
      }
    }));
    return m;
  };
  const renderer=new T.WebGPURenderer({device,antialias:false});
  await renderer.init();
  renderer.setSize(64,64,false);
  const owner=new Owner(), world=createWorld(48);
  const noise=owner.own(createNoiseTexture(48)), u=createSharedUniforms(noise,noise,biomeEffects('?biome=all'));
  const occ=createOccluderTable(), culler=owner.own(createCuller());
  const terrain=createTerrain(world,u,owner,occ,culler);
  const vegetation=createVegetation(world,terrain,u,owner,occ,culler);
  const water=createWater(terrain,u,owner);
  const win={terrain,vegetation,water,occ,culler,owner,origin:[0,0]};
  const scene=new T.Scene(), camera=new T.PerspectiveCamera(42,1,.4,9000);
  camera.position.set(0,6,12); camera.lookAt(0,0,0); camera.updateMatrixWorld();
  const env=createEnvState(); readEnvironment(world,env,1/60,1,true);
  const fieldWorld=createWorld(48,{profile:'field'});
  const field=createFieldEnv(fieldWorld,u,owner);
  const sceneOutputs=({previousWorldPosition,reactive})=>mrt({motionDepth:vec4(previousWorldPosition,reactive)});
  const prepassOutputs=({normalWorld,roughness})=>mrt({motionDepth:vec4(normalWorld,roughness)});
  const bridge=createEnvPasses({scene,world:fieldWorld,uniforms:u,field,container:document.body,sceneOutputs,prepassOutputs});
  bridge.mount(win,1);
  const frame={serial:1,epoch:1,win,camera,env,dt:1/60,elapsed:1,focusX:0,focusZ:0,width:128,height:128,
    currVP:camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse),prevVP:new T.Matrix4(),cut:true,simRate:1};
  const rows={count:0,data:new Float32Array(0)};
  bridge.begin(frame,{serial:1,count:0,ids:new Int32Array(0),values:rows.data});
  bridge.compute(renderer,frame,{serial:1,count:0,rows:[],wakes:rows,water:rows,bursts:rows});
  bridge.lighting(renderer,frame,{});

  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=T.PCFShadowMap;
  bridge.sky.rig.key.shadow.mapSize.set(128,128);
  const light=bridge.light, n=normalWorldGeometry, p=positionWorld;
  const shader=new T.MeshBasicNodeMaterial();
  shader.colorNode=light.irradiance(p,n).add(light.irradiance(p,n.negate())).add(light.irradiance(p,vec3(0,1,0)))
    .add(light.reflection(n,float(.4))).mul(light.keyVisibility(p,n)).mul(light.occlusion().b).add(light.air(p).rgb);
  scene.add(new T.Mesh(new T.BoxGeometry(),shader));
  camera.layers.enableAll();
  scene.traverse(obj=>{
    obj.visible=true;
    if(!obj.material) return;
    obj.frustumCulled=false;
    if(obj.isInstancedMesh) obj.count=Math.min(1,obj.instanceMatrix.count);
    if(obj.geometry.isInstancedBufferGeometry) obj.geometry.instanceCount=1;
    roles.push(obj.name);
    obj.material.name=obj.name;
  });
  let sweepMM=0;
  for(const role of ['boles','knees']) {
    sweepMM=Math.max(sweepMM,await readSweep(renderer,vegetation.group,role,9,1));
    sweepMM=Math.max(sweepMM,await readSweep(renderer,vegetation.group,role+'-shadow',19,-1));
  }
  const target=new T.RenderTarget(64,64,{type:T.HalfFloatType,count:2});
  target.textures[0].name='output';
  target.textures[1].name='motionDepth';
  renderer.setRenderTarget(target);
  renderer.setMRT(mrt({output,motionDepth:vec4(0)}));
  bridge.setPrepass(true);
  if(!vegetation.group.getObjectByName('boles').material.isMeshBasicNodeMaterial) throw Error('Missing bole prepass');
  renderer.render(scene,camera);
  bridge.setPrepass(false);
  await Promise.race([renderer.compileAsync(scene,camera),invalidShader,new Promise((_,fail)=>
    setTimeout(()=>fail(Error('Shader compilation timeout '+problems.slice(0,4).join(' '))),60000))]);
  renderer.render(scene,camera);
  await device.queue.onSubmittedWorkDone();
  await Promise.all(pending);
  renderer.setMRT(null);
  renderer.setRenderTarget(null);
  target.dispose();
  bridge.finish(1);
  // Swap to a non-overlapping field window. The old published callback
  // must target the new water records immediately, even before frame two.
  const emit=bridge.ripple, build=field.build(2048,-1536);
  let step=build.next();
  while(!step.done) step=build.next();
  const next=step.value;
  bridge.mount(next,2);
  emit(2048,-1536,.5);
  const before=waterInputs.get(water.mesh).ripples[0], after=waterInputs.get(next.water.mesh).ripples[0];
  if(before.w!==0 || after.w!==.5 || after.x!==2048 || after.y!==-1536 ||
    u.uHeight.value!==next.terrain.heightTexture || u.uGround.value!==next.terrain.groundTexture)
    throw Error('Stale window bindings');
  bridge.dispose(); field.dispose(next); renderer.dispose(); owner.dispose();
  return {counts,problems,roles,sweepMM};
}
`;

test('r186 WebGPU compiles E1 environment variants within sampler and texture limits', {
  skip: !(existsSync(chrome) && existsSync(playwright)) && 'needs installed Chrome and cached Playwright',
  timeout: 120_000,
}, async t => {
  const { chromium } = await import(pathToFileURL(playwright).href);
  const name = process.cwd()+'/tests/render-env-wgsl-fixture.ts';
  const result = await build({
    configFile: false, envDir: false, publicDir: false, logLevel: 'error',
    plugins: [{ name: 'env-wgsl', resolveId: id => id === name ? name : null, load: id => id === name ? entry.replaceAll("'./src/","'../src/") : null }],
    build: { write: false, minify: false, lib: { entry: name, formats: ['es'] } },
  });
  if (!Array.isArray(result)) throw Error('Expected in-memory ESM output');
  const js = result[0].output[0].code;
  const browser = await chromium.launch({ executablePath: chrome, headless: true,
    args: ['--use-angle=metal','--enable-gpu','--ignore-gpu-blocklist','--enable-unsafe-webgpu'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e: Error) => errors.push(e.message));
  page.on('console', (msg: { type(): string; text(): string }) => {
    if (msg.type() === 'error') errors.push(msg.text().slice(0,500));
  });
  await page.route('**/*', (r: { request(): { url(): string }; fulfill(x: {contentType:string; body:string}): Promise<void> }) =>
    r.request().url().endsWith('.js') ? r.fulfill({contentType:'text/javascript',body:js}) :
    r.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'}));
  await page.goto('http://localhost/');
  const data: { counts: [string,number,number][]; problems: string[]; roles: string[]; sweepMM: number } =
    await page.evaluate("import('/env.js').then(m=>m.probe())").catch((e: Error) => {
      throw Error([e.message, ...errors.slice(0,4)].join('\n'));
    });
  assert.deepEqual([...data.problems,...errors].slice(0,5),[]);
  t.diagnostic('GPU sweep max '+data.sweepMM+' mm');
  assert.ok(data.sweepMM<=2);
  assert.ok(data.roles.includes('boles') && data.roles.includes('knees'));
  for (const stage of ['vertex','fragment']) {
    const rows = data.counts.filter(([s]) => s === stage);
    assert.ok(rows.length >= 8, 'actual GPU modules for '+stage);
    const max = (i: 1 | 2) => Math.max(...rows.map(r => r[i]));
    t.diagnostic(stage+' modules '+rows.length+', peak samplers '+max(1)+', sampled textures '+max(2));
    assert.ok(max(1) <= 6 && max(2) <= 16);
  }
});
