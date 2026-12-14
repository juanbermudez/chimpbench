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
import { createSharedUniforms, Owner, createNoiseTexture, biomeEffects, surfaceOptions } from './src/render/env/shared';
import { createCuller } from './src/render/env/cells';
import { createOccluderTable } from './src/render/env/occluders';
import { createTerrain } from './src/render/env/terrain';
import { createVegetation, sweepDescriptor } from './src/render/env/vegetation';
import { createWater, waterInputs } from './src/render/env/water';
import { EnvHistory, surfaceMaterial, sweepNode } from './src/render/webgpu/tsl-env';
import { createEnvPasses } from './src/render/webgpu/env-passes';
import { createEnvState, readEnvironment } from './src/render/env/shared';
import { createFieldEnv } from './src/render/env/field-env';
import { diffuseColor, mrt, output, positionWorld, positionViewDirection, normalWorldGeometry, float, vec2, vec3, vec4, Fn, uniform, varyingProperty, vertexIndex } from 'three/tsl';

// C1's scene MRT, with a controlled pair of unjittered camera transforms.
const curr = uniform(new T.Matrix4()), prev = uniform(new T.Matrix4()), view = uniform(new T.Matrix4());
function motion({previousWorldPosition=positionWorld,reactive=0}={}) {
  const a=curr.mul(vec4(positionWorld,1)), b=prev.mul(vec4(previousWorldPosition,1));
  return vec4(a.xy.div(a.w).sub(b.xy.div(b.w.max(.0001))).mul(vec2(.5,-.5)),
    view.mul(vec4(previousWorldPosition,1)).z.negate(),reactive);
}
const sceneOutputs = o => mrt({motionDepth:motion(o)});
const sceneMRT = () => mrt({output,motionDepth:motion()}).setBlendMode('motionDepth',new T.BlendMode(T.MaterialBlending));
function check(ok, reason) { if (!ok) throw Error(reason); }

// Compare working RGB in a float target, before any output transfer or tone
// mapping. Use a neutral stock draw to include r186's diffuse energy loss.
async function readTints(renderer,u,counts) {
  const start=counts.length;
  const owner=new Owner(), history=owner.own(new EnvHistory());
  const scene=new T.Scene(), camera=new T.OrthographicCamera(-1,1,.5,-.5,.1,5);
  camera.position.z=2;
  scene.add(new T.AmbientLight(0xffffff,Math.PI));
  const target=owner.own(new T.RenderTarget(64,32,{type:T.FloatType}));
  const base=[.8,.7,.6], red=[.75,.15,.04], green=[.08,.67,.24], leaf=[.3,.65,.85];
  const product=(...colors)=>base.map((v,k)=>colors.reduce((a,c)=>a*c[k],v));
  const mismatches=[];
  let maxError=0;
  function expect(actual,expected,label) {
    const error=Math.max(...expected.map((x,k)=>Math.abs(actual[k]-x)));
    if (!(error<.0001)) mismatches.push(label+' '+actual+' expected '+expected);
    maxError=Math.max(maxError,error);
  }
  async function read(mesh,material) {
    mesh.material=material;
    scene.add(mesh);
    renderer.setRenderTarget(target); renderer.render(scene,camera);
    const data=await renderer.readRenderTargetPixelsAsync(target,0,0,64,32);
    const rgb=new Float32Array(data.buffer,data.byteOffset,64*32*4);
    scene.remove(mesh);
    return [16,48].map(x=>Array.from(rgb.subarray(4*(16*64+x),4*(16*64+x)+3)));
  }
  const geo=owner.own(new T.PlaneGeometry(.9,.9));
  geo.setAttribute('color',new T.Float32BufferAttribute(Array(4).fill(leaf).flat(),3));
  const src=owner.own(new T.MeshStandardMaterial({color:new T.Color(...base),toneMapped:false}));
  const white=owner.own(new T.MeshStandardMaterial({toneMapped:false})), neutral=new T.Mesh(geo,white);
  neutral.position.x=-.5;
  const ambient=(await read(neutral,white))[0];
  check(ambient.every(x=>x>.9 && x<=1.001),'Invalid neutral draw '+ambient);
  const pair=owner.own(new T.InstancedMesh(geo,src,2));
  pair.setMatrixAt(0,new T.Matrix4().makeTranslation(-.5,0,0));
  pair.setMatrixAt(1,new T.Matrix4().makeTranslation(.5,0,0));
  function paint(a,b) {
    pair.setColorAt(0,new T.Color(...a)); pair.setColorAt(1,new T.Color(...b));
    pair.instanceColor.needsUpdate=true;
  }
  paint(red,green);
  const material=mesh=>surfaceMaterial(mesh,src,u,history,owner);
  const plain=material(pair), reference=await read(pair,src);
  // Stock r186 physical lighting already samples the DFG lookup table.
  const peak=from=>Math.max(...counts.slice(from).map(([,samplers])=>samplers));
  const stockSamplers=peak(start), tintStart=counts.length;
  const actual=await read(pair,plain);
  for (const [i,color] of [red,green].entries()) {
    expect(reference[i],product(color,ambient),'stock instance '+i);
    expect(actual[i],reference[i],'E1 instance '+i);
  }
  paint(green,red);
  // Three synchronizes the instance-color stream once per animation frame.
  await new Promise(resolve=>requestAnimationFrame(resolve));
  const repacked=await read(pair,plain);
  expect(repacked[0],reference[1],'repacked green'); expect(repacked[1],reference[0],'repacked red');
  const vertex=owner.own(new T.MeshStandardMaterial({color:src.color,vertexColors:true,toneMapped:false}));
  const single=new T.Mesh(geo,vertex); single.position.x=-.5;
  const vertexRef=(await read(single,vertex))[0];
  expect(vertexRef,product(leaf,ambient),'stock vertex');
  expect((await read(single,surfaceMaterial(single,vertex,u,history,owner)))[0],vertexRef,'E1 vertex');
  const both=await read(pair,surfaceMaterial(pair,vertex,u,history,owner));
  expect(both[0],product(green,leaf,ambient),'both green'); expect(both[1],product(red,leaf,ambient),'both red');

  // The fruit glow must follow the already tinted, shaded diffuse term.
  surfaceOptions.set(src,{fruit:{glow:{value:.4},scale:{value:1},min:{value:new T.Vector4(0,0,0,1)}}});
  const fruit=await read(pair,material(pair));
  const shade=.62+.38*T.MathUtils.smoothstep(0,-.75,.55);
  for (const [i,color] of [green,red].entries()) expect(fruit[i],product(color).map((x,k)=>x*shade*(ambient[k]+.4)),'fruit '+i);
  const linearError=maxError, tintSamplers=peak(tintStart);
  check(tintSamplers>=0 && tintSamplers<=stockSamplers,'Tint vs stock samplers '+tintSamplers+' vs '+stockSamplers);

  // A clump at the origin has a zero selection hash. Check the fruit hue
  // after both tints, independently of AO, shell normals or the sun direction.
  const crop=owner.own(new T.DataTexture(new Uint8Array([204,51,17,255]),1,1));
  crop.colorSpace=T.SRGBColorSpace; crop.needsUpdate=true;
  const strength={value:1};
  surfaceOptions.set(vertex,{foliage:true,crop:{map:crop,strength}});
  const crown=owner.own(new T.InstancedMesh(geo,vertex,1));
  crown.setMatrixAt(0,new T.Matrix4().makeScale(2,1,1));
  crown.setColorAt(0,new T.Color(...green));
  const foliage=surfaceMaterial(crown,vertex,u,history,owner);
  foliage.outputNode=vec4(diffuseColor.rgb,1);
  const tinted=(await read(crown,foliage))[0], before=product(green,leaf);
  const hue=new T.Color(0xcc3311).toArray(), luma=rgb=>rgb[0]*.2126+rgb[1]*.7152+rgb[2]*.0722;
  const gain=Math.sqrt(luma(before)/Math.max(.02,luma(hue))), amount=.86*(.6+.4*T.MathUtils.smoothstep(0,-.5,.3));
  expect(tinted,before.map((x,k)=>x*(1-amount)+hue[k]*gain*amount),'crop after tint');
  strength.value=0;
  expect((await read(crown,foliage))[0],before,'food overlay off');
  // r186 caches one program across cameras. Read the same light input
  // that DFG and the water PMREM use, without a recompile on projection cut.
  const stock=owner.own(new T.MeshStandardMaterial());
  const mirror = new T.Mesh(owner.own(new T.PlaneGeometry(10,6)),stock);
  const surface = surfaceMaterial(mirror,stock,u,history,owner);
  surface.outputNode=vec4(positionViewDirection.mul(.5).add(.5),1);
  mirror.material=surface;
  scene.add(mirror);
  const orbit = new T.PerspectiveCamera(90,2,.1,5);
  orbit.position.z=2;
  const eye=[];
  for(const cam of [camera,orbit,camera]){
    renderer.render(scene,cam);
    const data=await renderer.readRenderTargetPixelsAsync(target,0,0,64,32);
    const rgb=new Float32Array(data.buffer,data.byteOffset,64*32*4);
    const i=4*(16*64+48);
    const v=cam===camera ? new T.Vector3(0,0,1) : new T.Vector3(-33/32,1/32,1).normalize();
    const pixel=[rgb[i]*2-1,Math.abs(rgb[i+1]*2-1),rgb[i+2]*2-1];
    expect(pixel,v.toArray(),'projection switch'); eye.push(pixel);
  }
  renderer.setRenderTarget(null); owner.dispose();
  check(!mismatches.length,mismatches.join(' / '));
  return {actual,vertex:vertexRef,tinted,eye,linearError,maxError,stockSamplers,tintSamplers};
}

// The portrait path passes keyVisibility straight through. Its FIRST draw is
// 4x MSAA with no shadow map. The next draw binds a real single-sample map.
async function readVisibility(renderer, bridge, u) {
  const size=64, shadow=bridge.sky.rig.key.shadow, light=bridge.light;
  const portraitLight={keyVisibility:(p,n)=>light.keyVisibility(p,n)};
  const map=shadow.map, matrix=shadow.matrix.clone(), mapSize=shadow.mapSize.clone();
  const bias=shadow.bias, normalBias=shadow.normalBias, cloud=u.uCloudAmt.value, weight=u.uShadowVis.value;
  u.uCloudAmt.value=0; u.uShadowVis.value=1;
  shadow.map=null; shadow.mapSize.set(size,size);
  shadow.bias=-.001; shadow.normalBias=.01;
  const key=new T.DirectionalLight();
  key.position.set(0,0,5); key.updateMatrixWorld(); key.target.updateMatrixWorld();
  const camera=key.shadow.camera;
  Object.assign(camera,{left:-1,right:1,top:1,bottom:-1,near:.1,far:10});
  camera.updateProjectionMatrix();
  key.shadow.updateMatrices(key);
  const depth=new T.RenderTarget(size,size,{depthTexture:new T.DepthTexture(size,size,T.FloatType)});
  const portrait=new T.RenderTarget(size,size,{samples:4});
  const receiver=new T.Scene(), blocker=new T.Scene();
  const mat=new T.MeshBasicNodeMaterial({toneMapped:false,fog:false});
  mat.colorNode=vec3(portraitLight.keyVisibility(positionWorld,normalWorldGeometry));
  const plane=new T.Mesh(new T.PlaneGeometry(2,2),mat);
  receiver.add(plane);
  // Exact texel boundaries [22,42) x [8,24) in the top half of the map.
  const box=new T.Mesh(new T.BoxGeometry(.625,.5,.2),new T.MeshBasicNodeMaterial());
  box.position.set(0,.5,1); blocker.add(box);
  async function read() {
    renderer.setRenderTarget(portrait);
    renderer.render(receiver,camera);
    const px=await renderer.readRenderTargetPixelsAsync(portrait,0,0,size,size);
    return [px[4*(16*size+32)],px[4*(48*size+32)]];
  }
  const blank=await read();
  renderer.setRenderTarget(depth);
  renderer.render(blocker,camera);
  key.shadow.updateMatrices(key);
  shadow.matrix.copy(key.shadow.matrix); shadow.map=depth;
  const occluded=await read();
  shadow.normalBias=1.4;
  const shifted=await read();
  shadow.normalBias=.01; shadow.bias=-.2;
  const biased=await read();
  shadow.bias=-.001;
  const restored=await read();
  const report={reversed:renderer.reversedDepthBuffer,blank,occluded,shifted,biased,restored};
  check(camera.reversedDepth===renderer.reversedDepthBuffer &&
    [blank,shifted,biased].every(p=>p[0]===255 && p[1]===255) &&
    [occluded,restored].every(p=>p[0]===0 && p[1]===255),'Shadow readback '+JSON.stringify(report));

  // Four receiver pixels per shadow texel. Check the linear ramps on both
  // axes and their product at the corner (a nearest tap gives only 0/255).
  const width=4*size, target=new T.RenderTarget(width,width);
  async function pixels() {
    renderer.setRenderTarget(target); renderer.render(receiver,camera);
    const px=await renderer.readRenderTargetPixelsAsync(target,0,0,width,width);
    return (x,y)=>px[4*(y*width+x)];
  }
  const filtered=await pixels(), edge=t=>Math.min(1,Math.max(0,.5+(t+.5)/4));
  const ramp=[-2,-1,0,1].map(i=>filtered(88+i,64));
  let error=0;
  for(let i=-3;i<=2;i++) for(let j=-3;j<=2;j++) {
    error=Math.max(error,Math.abs(filtered(88+i,32+j)-255*(1-edge(i)*edge(j))),
      Math.abs(filtered(88+i,64)-255*(1-edge(i))),Math.abs(filtered(128,32+j)-255*(1-edge(j))));
  }
  check(error<=1 && filtered(128,64)===0 && filtered(128,192)===255,'PCF '+ramp+' error '+error);

  // A curved surface casts onto itself. Start unbiased to prove the fixture
  // exposes acne, then apply sky.ts's fitted bias for this horizontal key.
  const curved=new T.PlaneGeometry(2,2,48,1), pos=curved.getAttribute('position');
  for(let i=0;i<pos.count;i++) pos.setZ(i,-.35*pos.getX(i)**2);
  curved.computeVertexNormals();
  const flat=plane.geometry;
  plane.geometry=curved;
  blocker.remove(box); blocker.add(new T.Mesh(curved,box.material));
  renderer.setRenderTarget(depth); renderer.render(blocker,camera);
  const acne=sample=>{
    let dark=0;
    for(let y=12;y<width-12;y++) for(let x=12;x<width-12;x++) if(sample(x,y)<254) dark++;
    return dark;
  };
  shadow.bias=shadow.normalBias=0;
  const before=acne(await pixels());
  const pitch=2/size, grazing=1-Math.abs(key.position.clone().normalize().y);
  shadow.bias=-pitch*(.4+.6*grazing)/(camera.far-camera.near);
  shadow.normalBias=pitch*(1.25+1.1*grazing);
  const after=acne(await pixels());
  check(before>0 && after===0,'Curved receiver acne '+before+' -> '+after);
  // The same offsets must keep a touching blocker attached at its top edge.
  box.position.z=.09; blocker.add(box);
  renderer.setRenderTarget(depth); renderer.render(blocker,camera);
  const contact=await pixels();
  check(contact(128,29)===255 && contact(128,34)===0 && contact(128,64)===0 &&
    Math.abs(contact(128,32)-255*(1-edge(0)))<=1,'Lost contact at fitted bias');
  report.pcf={ramp,error,before,after,contact:contact(128,32)};
  renderer.setRenderTarget(null);
  shadow.map=map; shadow.matrix.copy(matrix); shadow.mapSize.copy(mapSize);
  shadow.bias=bias; shadow.normalBias=normalBias;
  u.uCloudAmt.value=cloud; u.uShadowVis.value=weight;
  target.dispose(); depth.dispose(); portrait.dispose(); flat.dispose(); curved.dispose(); mat.dispose();
  box.geometry.dispose(); box.material.dispose();
  return report;
}

// Draw the production strip over a differently moving, opaque bed. Compare
// colour to the same draw without MRT and repeat at a quarter pixel offset.
async function readWater(renderer, win) {
  const s=new T.Scene(), mesh=win.water.mesh, parent=mesh.parent, visible=mesh.visible;
  const size=64, [x,z]=win.origin, camera=new T.OrthographicCamera(-8,8,8,-8,.1,50);
  camera.position.set(x,8,z); camera.up.set(0,0,-1); camera.lookAt(x,0,z);
  camera.coordinateSystem=T.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix(); camera.updateMatrixWorld();
  curr.value.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
  // Use binary-exact projection coefficients so the FP16 oracle is exact.
  view.value.copy(camera.matrixWorldInverse);
  view.value.elements[12]+=2; view.value.elements[13]+=1; view.value.elements[14]-=1;
  prev.value.multiplyMatrices(camera.projectionMatrix,view.value);
  const bedMat=new T.MeshBasicNodeMaterial({toneMapped:false});
  bedMat.colorNode=vec3(.75,.2,.08);
  bedMat.mrtNode=mrt({motionDepth:vec4(.5,-.25,15,.25)});
  const bed=new T.Mesh(new T.PlaneGeometry(24,24),bedMat);
  bed.rotation.x=-Math.PI/2; bed.position.set(x,-6,z);
  mesh.visible=true; s.add(mesh,bed,new T.AmbientLight(0xffffff,1.6));
  const target=new T.RenderTarget(size,size,{type:T.HalfFloatType,count:2});
  target.textures[0].name='output'; target.textures[1].name='motionDepth';
  const single=new T.RenderTarget(size,size,{type:T.HalfFloatType});
  async function read(rt,i) {
    const px=await renderer.readRenderTargetPixelsAsync(rt,0,0,size,size,i);
    return Float32Array.from(new Uint16Array(px.buffer,px.byteOffset,size*size*4),T.DataUtils.fromHalfFloat);
  }
  const m=mesh.material, original=m.mrtNode, bedOutput=bedMat.mrtNode;
  m.mrtNode=null; bedMat.mrtNode=null;
  renderer.setRenderTarget(single); renderer.render(s,camera);
  const reference=await read(single,0);
  m.mrtNode=original; bedMat.mrtNode=bedOutput; m.needsUpdate=true; bedMat.needsUpdate=true;
  renderer.setMRT(sceneMRT()); renderer.setRenderTarget(target); renderer.render(s,camera);
  const color=await read(target,0), md=await read(target,1);
  // Independent no-blend oracle for every motion component at every pixel.
  renderer.setMRT(mrt({output,motionDepth:motion()}).setBlendMode('motionDepth',new T.BlendMode(T.NoBlending)));
  renderer.render(s,camera);
  const exact=await read(target,1);
  check(md.every((v,i)=>v===exact[i]),'motionDepth differs from unblended water');
  renderer.setMRT(sceneMRT());
  camera.projectionMatrix.elements[12]+=.5/size;
  renderer.render(s,camera);
  const jitter=await read(target,0), jm=await read(target,1);
  // Two distinct bed colours prove that water retained independent translucency.
  bedMat.colorNode=vec3(.1,.2,.08); bedMat.needsUpdate=true;
  camera.projectionMatrix.elements[12]-=.5/size;
  renderer.render(s,camera);
  const otherBed=await read(target,0);
  const area={surface:0,bed:0,translucent:0,interior:0,colorError:0,meanJitter:0,z:0};
  const level=mesh.geometry.attributes.aLevel.getX(0);
  const oldZ=T.DataUtils.fromHalfFloat(T.DataUtils.toHalfFloat(9-level));
  for(let i=0;i<md.length;i+=4) {
    if (md[i+2]===15) { area.bed++; continue; }
    area.surface++;
    area.z=md[i+2];
    check(md[i]===-.125 && md[i+1]===.0625 && md[i+2]===oldZ && md[i+3]===1,
      'Blended water motionDepth '+md.slice(i,i+4)+' expected -0.125,0.0625,'+oldZ+',1');
    for(let j=0;j<3;j++) area.colorError=Math.max(area.colorError,Math.abs(reference[i+j]-color[i+j]));
    const difference=color[i]-otherBed[i];
    if(difference>.005 && difference<.645) area.translucent++;
    if(jm[i+2]===oldZ && md[i-4+2]===oldZ && md[i+4+2]===oldZ) {
      area.interior++;
      for(let j=0;j<3;j++) area.meanJitter+=Math.abs(jitter[i+j]-color[i+j])/3;
      check(jm[i]===md[i] && jm[i+1]===md[i+1] && jm[i+3]===1,'Jitter corrupted water motion');
    }
  }
  area.meanJitter/=area.interior;
  check(area.surface>128 && area.bed>16 && area.translucent>64 && area.interior>64 &&
    area.colorError===0 && area.meanJitter<.035,'Water pixels '+JSON.stringify(area));
  renderer.setMRT(null); renderer.setRenderTarget(null);
  parent.add(mesh); mesh.visible=visible;
  bed.geometry.dispose(); bedMat.dispose(); single.dispose(); target.dispose();
  return area;
}

function ledgerProbe() {
  const rows=new Map(), held=new Map();
  // Measured C1 Smooth outside windows and its old 4 B/px shadow stand-in.
  const core=88515039-4194304;
  const used=()=>core+[...rows.values(),...held.values()].reduce((a,b)=>a+b,0);
  let peak=0;
  return {
    rows, used, cap:146800640, fence:false, retire(){ held.clear(); },
    peak:()=>peak,
    reserve(name,bytes,owner) {
      check(owner==='env' && name.startsWith('env:') && Number.isSafeInteger(bytes) && bytes>0,'Bad row '+name);
      check(rows.get(name)!==bytes,'Repeated reservation '+name);
      if(used()+bytes>this.cap) return false;
      if(this.cap===146800640) peak=Math.max(peak,used()+bytes);
      if(rows.has(name)) this.release(name);
      rows.set(name,bytes);
      return true;
    },
    release(name) {
      check(rows.has(name),'Duplicate release '+name);
      if(this.fence) held.set(name,rows.get(name));
      rows.delete(name);
    },
  };
}

// Exercise the same TSL decoder against every vertex of a real row. An
// RGBA32F point target records unprojected XYZ under a non-identity transform.
async function readSweep(renderer, root, name, slot, index, original) {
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
    const expected=new T.Vector3().fromArray(original,8*(base+j)).applyMatrix4(matrix);
    const pos=new T.Vector3().fromArray(actual,4*j);
    if(actual[4*j+3]!==1) throw Error('Missing GPU vertex '+name+' '+j);
    error=Math.max(error,pos.distanceTo(expected)*1000);
  }
  g.dispose(); m.dispose(); target.dispose();
  return error;
}

// Keep the original compressed-biome coverage in addition to the two real
// field windows. Reserve the first habitat before warming its actual TSL set.
async function compressedProbe(renderer,invalidShader) {
  const owner=new Owner(), world=createWorld(48), scene=new T.Scene();
  const noise=owner.own(createNoiseTexture(48)), u=createSharedUniforms(noise,noise,biomeEffects('?biome=all'));
  const occ=createOccluderTable(), culler=owner.own(createCuller());
  const terrain=createTerrain(world,u,owner,occ,culler);
  const vegetation=createVegetation(world,terrain,u,owner,occ,culler);
  const water=createWater(terrain,u,owner), win={terrain,vegetation,water,occ,culler,owner,origin:[0,0]};
  const ledger=ledgerProbe(), camera=new T.PerspectiveCamera(42,1,.4,9000);
  camera.position.set(0,6,12); camera.lookAt(0,0,0); camera.updateMatrixWorld();
  const bridge=createEnvPasses({world,scene,uniforms:u,ledger,sceneOutputs,container:document.body});
  bridge.prepare(win);
  const group=new T.Group();
  group.add(terrain.group,vegetation.group,water.mesh);
  const target=new T.RenderTarget(64,64,{type:T.HalfFloatType,count:2});
  target.textures[0].name='output'; target.textures[1].name='motionDepth';
  renderer.setRenderTarget(target); renderer.setMRT(sceneMRT());
  await Promise.race([renderer.compileAsync(group,camera,scene),invalidShader]);
  bridge.mount(win,1);
  const env=createEnvState(); readEnvironment(world,env,1/60,1,true);
  const frame={serial:1,epoch:1,win,camera,env,dt:1/60,elapsed:1,focusX:0,focusZ:0,width:128,height:128,
    currVP:camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse),prevVP:new T.Matrix4(),cut:true,simRate:1,smooth:true};
  bridge.begin(frame,{serial:1,count:0});
  const empty={count:0,data:new Float32Array(0)};
  bridge.compute(renderer,frame,{serial:1,count:0,rows:[],wakes:empty,water:empty,bursts:empty});
  bridge.lighting(renderer,frame,{});
  const total=ledger.used();
  check(ledger.rows.get('env:sky-pmrem')===4718592 && ledger.rows.has('env:win:1') && total<=ledger.cap,
    'Compressed budget '+JSON.stringify([...ledger.rows]));
  renderer.setMRT(null); renderer.setRenderTarget(null);
  target.dispose(); bridge.dispose(); owner.dispose();
  check(ledger.rows.size===0,'Compressed ledger leak');
  return total;
}

export async function probe() {
  const adapter=await navigator.gpu.requestAdapter();
  if (!adapter) throw Error('Chrome did not expose a WebGPU adapter');
  const device=await adapter.requestDevice();
  const problems=[], pending=[], counts=[], roles=[];
  const adapterName=[adapter.info.vendor,adapter.info.architecture,adapter.info.description].join(' ');
  check(/apple/i.test(adapterName) && !adapter.info.isFallbackAdapter,'Expected Apple GPU, got '+adapterName);
  device.pushErrorScope('validation');
  const textures=[], allocate=device.createTexture.bind(device);
  device.createTexture=d=>{
    const texture=allocate(d);
    textures.push([texture.width,texture.height,texture.format,texture.mipLevelCount,texture.sampleCount]);
    return texture;
  };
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
  const reversed=new T.WebGPURenderer({device,antialias:false,reversedDepthBuffer:true});
  await reversed.init();
  const owner=new Owner(), world=createWorld(48,{profile:'field'});
  const noise=owner.own(createNoiseTexture(48)), u=createSharedUniforms(noise,noise,biomeEffects('?biome=all'));
  const field=createFieldEnv(world,u,owner);
  function buildWindow(x,z) {
    const g=field.build(x,z);
    let step=g.next(); while(!step.done) step=g.next();
    return step.value;
  }
  const win=buildWindow(-720,-248), {vegetation,water}=win;
  const source={};
  for(const role of ['boles','knees']) source[role]=sweepDescriptor(vegetation.group.getObjectByName(role).geometry).texture.image.data;
  const scene=new T.Scene(), camera=new T.PerspectiveCamera(42,1,.4,9000);
  camera.position.set(-720,6,-236); camera.lookAt(-720,0,-248); camera.updateMatrixWorld();
  const env=createEnvState(); readEnvironment(world,env,1/60,1,true);
  const ledger=ledgerProbe(), held=ledger.rows;
  const prepassOutputs=({normalWorld,roughness})=>mrt({motionDepth:vec4(normalWorld,roughness)});
  const bridge=createEnvPasses({scene,world,uniforms:u,field,container:document.body,sceneOutputs,prepassOutputs,ledger});
  bridge.mount(win,1);
  const tints=await readTints(renderer,u,counts);
  const shadowStart=counts.length;
  const visibility=[await readVisibility(renderer,bridge,u),await readVisibility(reversed,bridge,u)];
  const shadowStages=counts.slice(shadowStart);
  check(shadowStages.some(([stage,,sampled])=>stage==='fragment' && sampled===2) &&
    shadowStages.every(([,samplers])=>samplers===0),'Expected samplerless cloud and shadow reads '+JSON.stringify(shadowStages));
  const frame={serial:1,epoch:1,win,camera,env,dt:1/60,elapsed:1,focusX:-720,focusZ:-248,width:128,height:128,
    currVP:camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse),prevVP:new T.Matrix4(),cut:true,simRate:1,smooth:true};
  const rows={count:0,data:new Float32Array(0)};
  bridge.begin(frame,{serial:1,count:0,ids:new Int32Array(0),values:rows.data});
  bridge.compute(renderer,frame,{serial:1,count:0,rows:[],wakes:rows,water:rows,bursts:rows});
  renderer.setMRT(sceneMRT());
  bridge.lighting(renderer,frame,{});
  check(renderer.getMRT() && scene.environment,'Probe lost MRT or failed to publish');
  const sky=scene.environment;
  bridge.lighting(renderer,frame,{});
  check(sky===scene.environment,'Camera cut rebuilt identical sky');
  renderer.setMRT(null);
  const waterPixels=await readWater(renderer,win);
  const first=ledger.used(), kit=held.get('env:field-kit');
  check(held.get('env:shadow-map')===8388608 && held.get('env:sky-pmrem')===4718592 &&
    held.get('env:shared')>5000000 && held.get('env:weather')>300000 && kit>9000000 &&
    held.get('env:win:1')===bridge.windowGpuBytes(win) && [...held.keys()].some(k=>k.startsWith('env:territory:')),
    'Missing environment bytes '+JSON.stringify([...held]));
  check(bridge.setTier(false) && held.get('env:shadow-map')===8388608,'Denied upgrade resized the map');

  renderer.shadowMap.enabled=true;
  renderer.shadowMap.type=T.PCFShadowMap;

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
    sweepMM=Math.max(sweepMM,await readSweep(renderer,vegetation.group,role,9,1,source[role]));
    sweepMM=Math.max(sweepMM,await readSweep(renderer,vegetation.group,role+'-shadow',19,-1,source[role]));
  }
  const target=new T.RenderTarget(64,64,{type:T.HalfFloatType,count:2});
  target.textures[0].name='output';
  target.textures[1].name='motionDepth';
  renderer.setRenderTarget(target);
  renderer.setMRT(sceneMRT());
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
  const changed={...frame,serial:2,elapsed:1.1,env:{...env,cloud:env.cloud>.5 ? .05 : .95}};
  bridge.begin(changed,{serial:2,count:0});
  bridge.lighting(renderer,changed,{});
  const probeTextures=textures.filter(([w,h])=>w===384 && h===512);
  check(scene.environment!==sky && probeTextures.length===3 &&
    probeTextures.every(([,,format,mips,samples])=>format==='rgba16float' && mips===1 && samples===1),
    'Probe allocation '+JSON.stringify(probeTextures));
  // Swap to a non-overlapping field window. The old published callback
  // must target the new water records immediately, even before its first frame.
  const emit=bridge.ripple, next=buildWindow(2048,-1536);
  const oldMaterial=next.water.mesh.material;
  const nextBytes=bridge.windowGpuBytes(next);
  check(first+nextBytes>ledger.cap,'Expected a take-turns swap');
  function expectRefusal() {
    let refused=false;
    try { bridge.prepare(next); } catch(e) { if (!(e instanceof RangeError)) throw e; refused=true; }
    const knee=sweepDescriptor(next.vegetation.group.getObjectByName('knees').geometry).texture;
    check(refused && next.water.mesh.material===oldMaterial && knee.type===T.FloatType &&
      ledger.used()===first,'Window allocated over cap');
  }
  expectRefusal();
  ledger.fence=true;
  field.dispose(win);
  expectRefusal();
  ledger.retire(); ledger.fence=false;
  const index=next.water.mesh.geometry.index, version=index.version;
  const work=bridge.prepareSteps(next);
  let slices=0;
  for (let step=work.next(); !step.done; step=work.next()) {
    slices++;
    check(!next.water.mesh.parent && next.water.mesh.material===oldMaterial,'Partial window went live');
  }
  check(slices>=20 && bridge.prepareSteps(next).next().done,'Material install ignored slice boundaries');
  const material=next.water.mesh.material, bole=next.vegetation.group.getObjectByName('boles');
  const surface=bole.material;
  check(!next.water.mesh.parent && material!==oldMaterial && surface.isMeshStandardNodeMaterial &&
    index.version===version+1 && u.uHeight.value.image.width===1 && u.uGround.value.image.width===1 &&
    u.uHeight.value.type===T.HalfFloatType && u.uGround.value.format===T.RGBAFormat &&
    u.uHeight.value!==u.uGround.value,'Detached window captured a departed or incoming map');
  bridge.prepare(next);
  bridge.mount(next,2);
  check(next.water.mesh.material===material && bole.material===surface && index.version===version+1,'Double binding');
  const second=ledger.used();
  check(second===first-bridge.windowGpuBytes(win)+nextBytes && held.get('env:field-kit')===kit,'Kit counted twice');
  const memory={first,second,slices,firstWindow:bridge.windowGpuBytes(win),nextBytes,kit,peak:ledger.peak()};
  ledger.cap=220200960;
  const atlas=field.vegetationKit.leafMaterial.map;
  check(atlas.image.width===1024 && bridge.setTier(false) && atlas.image.width===2048 &&
    held.get('env:shadow-map')===33554432,'High resize');
  renderer.initTexture(atlas);
  check(textures.some(([w,h,f,m])=>w===2048 && h===2048 && m===6 && f==='rgba8unorm-srgb'),'High foliage GPU mips');
  ledger.cap=146800640; ledger.fence=true;
  check(!bridge.setTier(true) && !held.has('env:shadow-map') && ![...held.keys()].some(k=>k.includes(':leaf:')),
    'Shrink reused in-flight allocations');
  ledger.retire(); ledger.fence=false;
  check(bridge.setTier(true) && atlas.image.width===1024 && held.get('env:shadow-map')===8388608 &&
    ledger.used()===second,'Smooth resize');
  renderer.initTexture(atlas);
  check(textures.slice(-1).some(([w,h,f,m])=>w===1024 && h===1024 && m===5 && f==='rgba8unorm-srgb'),'Smooth foliage GPU mips');
  emit(2048,-1536,.5);
  const before=waterInputs.get(water.mesh).ripples[0], after=waterInputs.get(next.water.mesh).ripples[0];
  if(before.w!==0 || after.w!==.5 || after.x!==2048 || after.y!==-1536 ||
    u.uHeight.value!==next.terrain.heightTexture || u.uGround.value!==next.terrain.groundTexture)
    throw Error('Stale window bindings');
  check(textures.some(([w,h,f])=>w===384 && h===512 && f==='rgba16float') &&
    textures.some(([w,h,f])=>w===1024 && h===1024 && f.startsWith('depth')) &&
    textures.some(([w,h,f])=>w===2048 && h>50 && f==='rgba16float'),'Missing GPU allocations');
  bridge.dispose(); field.dispose(next); owner.dispose();
  check(!held.size,'Ledger leak '+JSON.stringify([...held]));
  memory.compressed=await compressedProbe(renderer,invalidShader);
  await device.queue.onSubmittedWorkDone();
  await Promise.all(pending);
  const validation=await device.popErrorScope();
  if(validation) problems.push(validation.message);
  reversed.dispose(); renderer.dispose();
  return {counts,problems,roles,sweepMM,tints,visibility,waterPixels,memory,adapterName};
}
`;

test('r186 WebGPU compiles E1 environment variants within sampler and texture limits', {
  skip: (process.env.E1_WEBGPU !== '1' && 'set E1_WEBGPU=1') ||
    (!(existsSync(chrome) && existsSync(playwright)) && 'needs installed Chrome and cached Playwright'),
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
  const data: { counts: [string,number,number][]; problems: string[]; roles: string[]; sweepMM: number;
    visibility: unknown[]; tints: object; waterPixels: object; memory: object; adapterName: string } =
    await page.evaluate("import('/env.js').then(m=>m.probe())").catch((e: Error) => {
      throw Error([e.message, ...errors.slice(0,4)].join('\n'));
    });
  assert.deepEqual([...data.problems,...errors].slice(0,5),[]);
  t.diagnostic('Linear tints '+JSON.stringify(data.tints));
  t.diagnostic(data.adapterName+' visibility '+JSON.stringify(data.visibility));
  t.diagnostic('Water pixels '+JSON.stringify(data.waterPixels));
  t.diagnostic('Smooth ledger bytes '+JSON.stringify(data.memory));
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
