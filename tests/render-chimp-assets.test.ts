import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SkinnedMesh, SRGBColorSpace } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { expandManifest, legacyHeroId, verifyViewBudgets, type AssetManifest } from '../scripts/assets/build.ts';
import { canonical, readJson, runTool, sha256 } from '../scripts/assets/canonical.ts';
import { groomMaxMip, mapRecipes } from '../scripts/assets/chimp-bakes.ts';
import { facePoseRows, faceTargets, poseMorphWeights } from '../scripts/assets/chimp-facs.ts';
import { families, morphHash, referenceMorph, rigHash } from '../scripts/assets/chimp-rig.ts';
import { inspectKtx, webpDimensions } from '../scripts/assets/pack-textures.ts';
import { add, cross, dot, mul, readGlb, sub, unit, type Vec3 } from '../scripts/assets/pack-glb.ts';
import { transcodePixels } from '../scripts/assets/texture-quality.ts';
import { checkTree, verifyTools } from '../scripts/assets/verify.ts';
import { imageColorSpace, manifestProblem, pickSource } from '../src/render/assets/manager.ts';
import { assetUrls } from '../src/render/assets/urls.generated.ts';
import { B, BONES, FACS_NAMES, PARENT, joint } from '../src/render/creatures/rig.ts';

const manifestFile = 'public/assets/manifest.json';
const manifest = readJson<AssetManifest>(manifestFile);
const entries = expandManifest(manifest);
const byId = new Map(entries.map(entry => [entry.id, entry]));
const data = (id: string) => readFileSync(join('public', byId.get(id)!.file));

// P3 binds these exact IDs. Fallback WebPs are resolved through entry.fallback.
const lodIds = families.flatMap(family => [`chimp/${family.name}/lod0`, `chimp/${family.name}/lod3`]);
const portraitId = 'chimp/portrait-bust';
const mapIds = mapRecipes.map(recipe => `chimp/shared/${recipe.id}`);
const webpIds = ['cw/0', 'cw/1', 'cw/2', 'cw/3', 'cw/4', 'cw/5', 'cw/6', 'cw/7', 'cw/8'];

test('character manifest IDs, maintained legacy identity and all device cold routes', () => {
  assert.equal(manifestProblem(manifest, true), null);
  const char = entries.filter(entry => entry.owner === 'char');
  assert.deepEqual(char.map(entry => entry.id).sort(), [...lodIds, portraitId, legacyHeroId, ...mapIds, ...webpIds].sort());
  assert.equal(byId.get(legacyHeroId)?.sha256, '37b8842443c6f66f16b9471280ce415a51580ebd3d02933c6bb5337431c03d52');
  const manifestBytes = statSync(manifestFile).size;
  assert.ok(manifestBytes <= 20_000);
  const kibale = manifest.entries.filter(entry => entry.owner !== 'char');
  assert.equal(sha256(canonical(kibale)), '8d8845174743a8fa7a5da3fdb4df0de6838e0e8740d338949ad48d190c098068');
  assert.equal(readFileSync(manifestFile, 'utf8'), canonical(manifest) + '\n');
  verifyViewBudgets(entries, manifestBytes);
  for (const entry of char) {
    assert.equal(data(entry.id).length, entry.bytes);
    assert.equal(sha256(data(entry.id)), entry.sha256);
    assert.ok(new URL(assetUrls[entry.id]).pathname.endsWith(`/public/${entry.file}`));
    if (entry.id !== legacyHeroId) assert.ok(entry.file.includes('.' + entry.sha256.slice(0, 16) + '.'));
  }
  const maxHero = Math.max(...lodIds.filter(id => id.endsWith('lod3')).map(id => byId.get(id)!.bytes));
  const cold = char.filter(entry => entry.tier === 1 && entry.kind !== 'image');
  for (const [route, c] of [
    ['KTX2', { bc: true, etc2: false, astc: false }],
    ['WebP', { bc: false, etc2: false, astc: false }],
    ['ASTC-only', { bc: false, etc2: false, astc: true }],
  ] as const) {
    const fetched = cold.map(entry => pickSource(entry, c, id => byId.get(id)));
    const bytes = new Set(fetched.map(entry => entry.id!));
    const total = [...bytes].reduce((sum, id) => sum + byId.get(id)!.bytes, maxHero);
    assert.ok(total <= 2_860_000, `${route}: ${total}`);
    console.log(`Character ${route} cold ${total} B`);
  }
  checkTree('public');
});

type ChartTriangle = readonly [number,number][];
function overlapsAtPackedPrecision(triangles: ChartTriangle[]) {
  const bins = new Map<number,number[]>();
  const comparisons = new Set<number>();
  const axes = (triangle: ChartTriangle) => triangle.map(([x,y],i)=>{
    const [u,v]=triangle[(i+1)%3];
    return [v-y,x-u] as const;
  });
  const project = (triangle: ChartTriangle, [u,v]: readonly [number,number]) => triangle.map(([x,y])=>x*u+y*v);
  for (const [i,a] of triangles.entries()) {
    const x=a.map(p=>p[0]),y=a.map(p=>p[1]);
    for(let row=Math.floor(Math.min(...y)/1024);row<=Math.floor(Math.max(...y)/1024);row++){
      for(let col=Math.floor(Math.min(...x)/1024);col<=Math.floor(Math.max(...x)/1024);col++){
        const cell=64*row+col, bin=bins.get(cell)??[];
        for(const j of bin){
          const pair=j*triangles.length+i;
          if(comparisons.has(pair)) continue;
          comparisons.add(pair);
          const b=triangles[j];
          const overlap=[...axes(a),...axes(b)].every(axis=>{
            const p=project(a,axis),q=project(b,axis);
            return Math.min(...p)<Math.max(...q)&&Math.min(...q)<Math.max(...p);
          });
          if(overlap)return [j,i];
        }
        bin.push(i);
        bins.set(cell,bin);
      }
    }
  }
  return null;
}

interface FamilyExtras {
  format: string; version: number; boneCount: number; rowAbi: number; poseSize: number; rowTexels: number;
  rigHash: string; facs: string[]; lod: number; parts: string[];
  family: { id: number; refMorphHash: string };
  ranges: Record<string, { firstIndex: number; indexCount: number; vertexCount: number }>;
  landmarks: Record<string, number | number[]>; quant:{scale:number; offset:Vec3};
}

interface FamilyDocument {
  nodes: { name: string; translation?: number[]; extras?: { chimpbench: FamilyExtras } }[];
  skins: { joints: number[] }[];
  meshes: { name: string; extras?: { targetNames: string[] } }[];
}

for (const family of families) test(`${family.name} GLBs decode on Skeleton v2 with ordered morphs and bounded parts`, async () => {
  for (const lod of family.id === 0 ? [0, 3, -1] : [0, 3]) {
    const id = lod === -1 ? portraitId : `chimp/${family.name}/lod${lod}`;
    const file = data(id);
    const document = readGlb(file).json as FamilyDocument;
    const meta = document.nodes[0].extras!.chimpbench;
    assert.deepEqual([meta.format, meta.version, meta.boneCount, meta.rowAbi, meta.poseSize, meta.rowTexels],
      ['chimpbench-chimp-family', 2, 33, 2, 136, 160]);
    assert.equal(meta.family.id, family.id);
    assert.equal(meta.family.refMorphHash, morphHash(referenceMorph(family)));
    assert.equal(meta.rigHash, rigHash);
    assert.deepEqual(meta.facs, [...FACS_NAMES]);
    assert.deepEqual(meta.parts, lod === 3 ? ['body', 'face', 'eye-pair', 'oral', 'groom'] : ['body']);
    assert.equal(meta.lod, Math.max(lod, 0));
    assert.equal(meta.landmarks.eyeRadius, .0124);
    const skin = document.skins[0];
    assert.equal(document.skins.length, 1);
    assert.deepEqual(skin.joints.map(index => document.nodes[index].name), [...BONES]);
    for (const [i, index] of skin.joints.entries()) {
      const parent = PARENT[i];
      const actual = document.nodes[index].translation!;
      const expected = joint(BONES[i]);
      const origin = parent < 0 ? [0, 0, 0] : joint(BONES[parent]);
      assert.ok(actual.every((n, axis) => Math.abs(n + origin[axis] - expected[axis]) <= 1e-6));
    }
    const gltf = await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(Uint8Array.from(file).buffer, '');
    const items: SkinnedMesh[] = [];
    gltf.scene.traverse(node => { if (node instanceof SkinnedMesh) items.push(node); });
    assert.deepEqual(items.map(item => item.name), meta.parts);
    const seam: Set<string>[] = [];
    let vertices = 0, triangles = 0, morphs = 0;
    for (const mesh of items) {
      const g = mesh.geometry, pos = g.getAttribute('position'), normal = g.getAttribute('normal');
      const part = g.getAttribute('_part'), joints = g.getAttribute('skinIndex'), weights = g.getAttribute('skinWeight');
      const tangent = g.getAttribute('tangent'), uv = g.getAttribute('uv'), index = g.getIndex()!;
      assert.equal(mesh.skeleton.bones.length, 33);
      assert.equal(joints.count, pos.count);
      assert.equal(weights.count, pos.count);
      assert.equal(weights.normalized, true);
      assert.equal(weights.itemSize, 4);
      assert.equal(uv.count, pos.count);
      assert.equal(tangent?.count ?? 0, lod === 3 ? pos.count : 0);
      const ring = new Set<string>();
      const shell = mesh.name === 'body' || mesh.name === 'face';
      const positions = new Map<string, number>(), welded: number[] = [];
      const edges = new Map<string, number>();
      const chartTriangles: ChartTriangle[] = [];
      for (let v = 0; v < pos.count; v++) {
        if (shell) {
          const key = [pos.getX(v), pos.getY(v), pos.getZ(v)].join(',');
          if (!positions.has(key)) positions.set(key, positions.size);
          welded.push(positions.get(key)!);
        }
        const codes = [0, 1, 2, 3].map(k => joints.getComponent(v, k));
        const bytes = [0, 1, 2, 3].map(k => Math.round(weights.getComponent(v, k) * 255));
        assert.equal(bytes.reduce((a, b) => a + b, 0), 255);
        assert.ok(codes.every((code, k) => code >= 0 && code < 33 && (bytes[k] > 0 || code === 0)));
        assert.ok(uv.getX(v) >= 0 && uv.getX(v) <= 1 && uv.getY(v) >= 0 && uv.getY(v) <= 1);
        if (tangent && mesh.name !== 'groom') {
          const d = tangent.getX(v) * normal.getX(v) + tangent.getY(v) * normal.getY(v) + tangent.getZ(v) * normal.getZ(v);
          assert.ok(Math.abs(d) < .035, `${id}/${mesh.name}/${v} tangent dot ${d}`);
        }
        if (mesh.name === 'face') assert.ok(codes.every((code, k) => bytes[k] === 0 ||
          code === B.head || code === B.neck || code === B.jaw || code === B.brow));
        if (part.getX(v) & 0x200) {
          ring.add([pos.getX(v), pos.getY(v), pos.getZ(v), normal.getX(v), normal.getY(v), normal.getZ(v),
            ...codes, ...bytes].join(','));
          for (const target of g.morphAttributes.position ?? []) assert.deepEqual([target.getX(v), target.getY(v), target.getZ(v)], [0, 0, 0]);
        }
      }
      seam.push(ring);
      assert.ok(index.array.every(value => value < pos.count));
      for (let i = 0; i < index.count; i += 3) {
        const a = index.getX(i), b = index.getX(i + 1), c = index.getX(i + 2);
        assert.ok(a !== b && a !== c && b !== c, `${id}/${mesh.name} degenerate index`);
        if (shell && (lod === 3 || [a,b,c].every(v => (part.getX(v)&255)<3))) {
          chartTriangles.push([a,b,c].map(v=>[Math.round(uv.getX(v)*65535),Math.round(uv.getY(v)*65535)]));
          const du = uv.getX(b) - uv.getX(a), dv = uv.getY(b) - uv.getY(a);
          assert.ok(Math.abs(du * (uv.getY(c) - uv.getY(a)) - dv * (uv.getX(c) - uv.getX(a))) > 1e-10,
            `${id}/${mesh.name} collapsed UV triangle ${i / 3}`);
          for (const [from, to] of [[a, b], [b, c], [c, a]]) {
            const x = welded[from], y = welded[to];
            const key = [Math.min(x, y), Math.max(x, y)].join('/');
            edges.set(key, (edges.get(key) ?? 0) + 1);
          }
        }
      }
      assert.ok([...edges.values()].every(uses => uses <= 2), `${id}/${mesh.name} non-manifold edge`);
      assert.equal(overlapsAtPackedPrecision(chartTriangles), null, `${id}/${mesh.name} positive-area UV overlap`);
      const names = document.meshes.find(part => part.name === mesh.name)?.extras?.targetNames ?? [];
      assert.deepEqual(names, lod !== 3 ? [] : mesh.name === 'face' ? faceTargets :
        mesh.name === 'oral' ? [FACS_NAMES[21]] : mesh.name === 'body' && family.id === 1 ? ['SWELL_MID', 'SWELL_PEAK'] : []);
      assert.equal((g.morphAttributes.position ?? []).length, names.length);
      for (const target of g.morphAttributes.position ?? []) assert.ok(Array.from({ length: target.count }, (_, i) => Math.hypot(target.getX(i), target.getY(i), target.getZ(i))).some(Boolean));
      if (lod === 0) {
        const { bust, ruff } = meta.ranges;
        assert.equal(bust.firstIndex, 0);
        assert.ok(index.array.slice(0, bust.indexCount).every(i => i < bust.vertexCount));
        assert.ok(ruff.firstIndex < bust.indexCount);
        assert.ok(ruff.firstIndex + ruff.indexCount <= index.count);
      }
      vertices += pos.count;
      triangles += index.count / 3;
      morphs += names.length;
    }
    if (lod === 3) {
      assert.equal(seam[0].size,[96,96,88,80][family.id]);
      assert.deepEqual(seam[0], seam[1]);
      assert.ok(vertices - items.at(-1)!.geometry.getAttribute('position').count <= 28_000);
      assert.ok(triangles - items.at(-1)!.geometry.getIndex()!.count / 3 <= 52_000);
      assert.equal(items.at(-1)!.geometry.getAttribute('position').count, family.cards * 8);
      assert.ok(file.length <= 860_000);
    } else if (lod === 0) assert.ok(file.length <= family.lod0Bytes);
    else assert.ok(vertices < 6000);
    console.log(`${id} ${file.length} B ${vertices} vertices ${triangles} triangles ${morphs} morphs`);
  }
});

function decodedPoseMetrics(face: SkinnedMesh, meta: FamilyExtras) {
  const g = face.geometry;
  const pos = g.getAttribute('position'), index = g.getIndex()!;
  const skin = g.getAttribute('skinIndex'), weight = g.getAttribute('skinWeight'), delta = g.morphAttributes.position!;
  const vertex = (i: number): Vec3 => add(meta.quant.offset,mul([pos.getX(i),pos.getY(i),pos.getZ(i)],meta.quant.scale));
  const points = Array.from({length:pos.count},(_,i)=>vertex(i));
  const pivot = meta.landmarks.jawJoint as Vec3;
  const rest: { a:number; b:number; c:number; normal:Vec3; area:number; edges:number[] }[] = [];
  for (let i=0; i<index.count; i+=3) {
    const a=index.getX(i),b=index.getX(i+1),c=index.getX(i+2);
    const ab=sub(points[b],points[a]), ac=sub(points[c],points[a]), bc=sub(ac,ab);
    const normal=cross(ab,ac), area=Math.hypot(...normal);
    assert.ok(area>2e-10,'quantized face triangle area floor');
    rest.push({a,b,c,normal,area,edges:[Math.hypot(...ab),Math.hypot(...ac),Math.hypot(...bc)]});
  }
  return facePoseRows.map(([name,jaw,weights])=>{
    const terms = poseMorphWeights(jaw,weights);
    const angle = jaw*.335, cs=Math.cos(angle), ss=Math.sin(angle);
    const posed = points.map((p,i)=>{
      let q = sub(p,pivot);
      for(const [k,w] of terms) q=add(q,mul([delta[k].getX(i),delta[k].getY(i),delta[k].getZ(i)],w*meta.quant.scale));
      let amount=0;
      for(let slot=0;slot<4;slot++) if(skin.getComponent(i,slot)===B.jaw) amount+=weight.getComponent(i,slot);
      const [x,y,z]=q;
      return add(pivot,[x,y+amount*((cs-1)*y-ss*z),z+amount*((cs-1)*z+ss*y)]);
    });
    let folds=0, minArea=1, stretch=1;
    for(const {a,b,c,normal,area,edges} of rest){
      const ab=sub(posed[b],posed[a]),ac=sub(posed[c],posed[a]),bc=sub(ac,ab);
      const n=cross(ab,ac);
      folds+=Number(dot(normal,n)<=0);
      minArea=Math.min(minArea,Math.hypot(...n)/area);
      const warped=[ab,ac,bc];
      for(let j=0;j<3;j++) stretch=Math.max(stretch,Math.hypot(...warped[j])/edges[j]);
    }
    return { name, folds, minArea, stretch };
  });
}

/**
 * Tooth-ID coverage in the offline audit views. Rasterize the decoded skin
 * and oral shell into the same depth buffer so a hidden tooth counts zero.
 */
function visibleTeeth(meshes: SkinnedMesh[], meta: FamilyExtras, open: number, weights: Record<number,number>) {
  const triangles: [Vec3,Vec3,Vec3,number][] = [];
  const terms = poseMorphWeights(open,weights), pivot = meta.landmarks.jawJoint as Vec3;
  const angle = open*.335, cs = Math.cos(angle), ss = Math.sin(angle);
  for (const mesh of meshes) {
    if (mesh.name === 'groom') continue;
    const g = mesh.geometry, pos = g.getAttribute('position'), index = g.getIndex()!;
    const skin = g.getAttribute('skinIndex'), weight = g.getAttribute('skinWeight'), part = g.getAttribute('_part');
    const deltas = g.morphAttributes.position ?? [];
    const points = Array.from({length:pos.count},(_,i):Vec3=>{
      let p = sub(add(meta.quant.offset,mul([pos.getX(i),pos.getY(i),pos.getZ(i)],meta.quant.scale)),pivot);
      if (mesh.name === 'face') for (const [k,w] of terms) {
        p = add(p,mul([deltas[k].getX(i),deltas[k].getY(i),deltas[k].getZ(i)],w*meta.quant.scale));
      }
      let jaw=0;
      for(let slot=0;slot<4;slot++) if(skin.getComponent(i,slot)===B.jaw)jaw+=weight.getComponent(i,slot);
      const [x,y,z]=p;
      return add(pivot,[x,y+jaw*((cs-1)*y-ss*z),z+jaw*((cs-1)*z+ss*y)]);
    });
    for(let j=0;j<index.count;j+=3){
      const a=index.getX(j), b=index.getX(j+1), c=index.getX(j+2);
      if(Math.max(points[a][1],points[b][1],points[c][1])<.95)continue;
      const tag = (part.getX(a)&255)===5 ? (skin.getX(a)===B.jaw ? 2 : 1) : 0;
      triangles.push([points[a],points[b],points[c],tag]);
    }
  }
  const side = 512, depth = new Float32Array(side*side), tags = new Uint8Array(depth.length);
  const centre:Vec3=[0,1.10,.075], coverage=[0,0,0], radians=Math.PI*(3-Math.sqrt(5));
  for(let i=0;i<26;i++){
    const z=i===0?1:(i-.5)/25, radius=Math.sqrt(1-z*z);
    const view:Vec3=[radius*Math.cos(i*radians),radius*Math.sin(i*radians),z];
    const right=unit(cross([0,1,0],view)), up=cross(view,right);
    const screen = (p:Vec3):Vec3 => {
      const v=sub(p,centre);
      return [side*(.5+dot(v,right)/.32), side*(.5-dot(v,up)/.32),dot(v,view)];
    };
    depth.fill(-Infinity);
    tags.fill(0);
    for(const [a,b,c,tag] of triangles){
      const p=screen(a), q=screen(b), r=screen(c);
      const x1=q[0]-p[0], y1=q[1]-p[1], x2=r[0]-p[0], y2=r[1]-p[1], area=x1*y2-y1*x2;
      if(Math.abs(area)<1e-7)continue;
      const minX=Math.max(0,Math.floor(Math.min(p[0],q[0],r[0]))), maxX=Math.min(side-1,Math.ceil(Math.max(p[0],q[0],r[0])));
      const minY=Math.max(0,Math.floor(Math.min(p[1],q[1],r[1]))), maxY=Math.min(side-1,Math.ceil(Math.max(p[1],q[1],r[1])));
      for(let y=minY;y<=maxY;y++) for(let x=minX;x<=maxX;x++){
        const xx=x+.5-p[0], yy=y+.5-p[1];
        const u=(xx*y2-yy*x2)/area, v=(x1*yy-y1*xx)/area;
        if(u<0||v<0||u+v>1)continue;
        const h=p[2]+u*(q[2]-p[2])+v*(r[2]-p[2]), index=y*side+x;
        if(h>depth[index]) { depth[index]=h; tags[index]=tag; }
      }
    }
    for(const tag of tags) coverage[tag]++;
  }
  return { upper:coverage[1], lower:coverage[2] };
}

test('decoded jaw and morph limits across the fourteen authored expressions', async () => {
  for (const family of families) {
    const file=data(`chimp/${family.name}/lod3`);
    const document=readGlb(file).json as FamilyDocument;
    const meta=document.nodes[0].extras!.chimpbench;
    const gltf=await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(Uint8Array.from(file).buffer,'');
    const face=gltf.scene.getObjectByName('face') as SkinnedMesh;
    const oral=gltf.scene.getObjectByName('oral') as SkinnedMesh;
    const delta=face.geometry.morphAttributes.position![13];
    const peak=Math.max(...Array.from({length:delta.count},(_,i)=>
      Math.hypot(delta.getX(i),delta.getY(i),delta.getZ(i))*meta.quant.scale));
    assert.ok(peak>=.0025,`${family.name} AU25 ${peak} m`);
    const mouth=oral.geometry, tongue=mouth.morphAttributes.position![0], pos=mouth.getAttribute('position');
    const part=mouth.getAttribute('_part');
    let lead=-Infinity;
    for(let i=0;i<tongue.count;i++){
      assert.ok(Math.hypot(tongue.getX(i),tongue.getY(i),tongue.getZ(i))*meta.quant.scale<=.03);
      if((part.getX(i)&255)===7) lead=Math.max(lead,meta.quant.offset[2]+meta.quant.scale*(pos.getZ(i)+tongue.getZ(i)));
    }
    lead -= (meta.landmarks.incisorL as Vec3)[2];
    assert.ok(lead>=.008&&lead<=.014,`${family.name} AU19 tongue lead ${lead} m`);
    const metrics = decodedPoseMetrics(face,meta);
    const meshes: SkinnedMesh[] = [];
    gltf.scene.traverse(node=>{if(node instanceof SkinnedMesh)meshes.push(node);});
    const mouthDepth = Object.fromEntries(facePoseRows.filter(([name])=>name==='neutral'||name==='pout'||name==='playFull')
      .map(([name,jaw,weights])=>[name,visibleTeeth(meshes,meta,jaw,weights)]));
    assert.deepEqual(mouthDepth.neutral,{upper:0,lower:0},`${family.name} neutral tooth visibility`);
    console.log('Tooth-ID coverage',family.name,JSON.stringify(mouthDepth));
    for(const row of metrics){
      assert.ok(row.stretch<=2.2&&row.minArea>=.15,`${family.name}/${row.name} area/stretch ${row.minArea}/${row.stretch}`);
    }
    console.log('Fitted face pose audit',family.name,JSON.stringify(metrics));
  }
});

test('nine character sources and WebPs carry the agreed dimensions and color/data transfer', () => {
  for (const [i, recipe] of mapRecipes.entries()) {
    const primary = byId.get(mapIds[i])!;
    const info = inspectKtx(data(primary.id));
    const format = recipe.format;
    assert.deepEqual([info.width, info.height, info.levels, info.orientation, info.transfer],
      [format.width, format.height, format.mipCount, 'rd', format.colorSpace === 'srgb' ? 2 : 1]);
    assert.equal(primary.meta?.codec, recipe.codec);
    assert.deepEqual(primary.array, recipe.array);
    const fallback = byId.get(webpIds[i])!;
    if (recipe.array?.name === 'chimp-albedo') {
      const lookup = (id: string) => byId.get(id);
      assert.equal(primary.meta?.colorSpace, 'srgb', primary.id);
      assert.equal(fallback.meta?.colorSpace, 'srgb', fallback.id);
      assert.equal(imageColorSpace(primary, lookup), SRGBColorSpace, primary.id);
      assert.equal(imageColorSpace(fallback, lookup), SRGBColorSpace, fallback.id);
    }
    assert.deepEqual(webpDimensions(data(fallback.id)), recipe.id === 'diffusion' ? [128, 64] : [format.width / 2, format.height / 2]);
    if (recipe.id !== 'face-detail') assert.deepEqual(primary.array, fallback.array);
    if (recipe.id === 'face-detail') assert.equal(primary.fallback, undefined);
    else assert.equal(primary.fallback, fallback.id);
  }
});

test('Basis block transcodes agree between layers of each character array', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'chimpbench-character-formats-'));
  try {
    const { ktx } = verifyTools();
    for (const name of ['bc7', 'etc-rgba', 'astc']) {
      const arrayFormats = new Map<string, number>();
      for (const recipe of mapRecipes) {
        if (!recipe.array) continue;
        const entry = byId.get(`chimp/shared/${recipe.id}`)!;
        const output = join(scratch, `${recipe.id}-${name}.ktx2`);
        runTool(ktx, ['transcode', '--testrun', '--target', name, join('public', entry.file), output]);
        const bytes = readFileSync(output), format = bytes.readUInt32LE(12);
        const info = inspectKtx(bytes);
        assert.equal(info.width, recipe.format.width);
        assert.equal(info.height, recipe.format.height);
        assert.equal(info.levels, recipe.format.mipCount);
        const previous = arrayFormats.get(recipe.array.name);
        if (previous !== undefined) assert.equal(format, previous, `${name} ${recipe.array.name}`);
        arrayFormats.set(recipe.array.name, format);
      }
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('decoded KTX2 groom retains comparable coverage per tile through usable mips', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'chimpbench-character-test-'));
  try {
    const entry = byId.get('chimp/shared/groom')!;
    assert.equal(entry.meta?.maxMip,groomMaxMip);
    const pixels = await transcodePixels(join('public', entry.file), join(scratch, 'groom.rgba.ktx2'), verifyTools());
    const coverage = (mip: number, tile: number) => {
      const level = pixels.layer(0, mip), w = 512 >> mip, h = 512 >> mip;
      let count = 0;
      for (let y = (tile >> 1) * h / 4; y < ((tile >> 1) + 1) * h / 4; y++) {
        for (let x = (tile % 2) * w / 2; x < ((tile % 2) + 1) * w / 2; x++) {
          count += Number(level[4 * (y * w + x) + 3] >= 128);
        }
      }
      return count / (w * h / 8);
    };
    for (let tile = 0; tile < 8; tile++) {
      const base = coverage(0, tile);
      assert.ok(base > .12 && base < .65, `groom tile ${tile} alpha ${base}`);
      for (let mip = 1; mip <= groomMaxMip; mip++) {
        assert.ok(Math.abs(coverage(mip, tile) - base) <= .02, `groom tile ${tile} mip ${mip}`);
      }
      assert.equal(coverage(6,tile),Math.round(base*8)/8,`nearest representable coverage at mip 6, tile ${tile}`);
    }
    for(let mip=7;mip<pixels.info.levels;mip++){
      const tail=pixels.layer(0,mip);
      assert.ok(tail.every((byte,i)=>i%4!==3||byte<128),`groom tail mip ${mip} should be transparent`);
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('Basis script and WASM URL entries match the installed three.js transcoder', () => {
  for (const name of ['basis_transcoder.js', 'basis_transcoder.wasm']) {
    const url = new URL(assetUrls[name]);
    assert.ok(url.pathname.endsWith(`/public/basis/${name}`));
    assert.deepEqual(readFileSync(url), readFileSync(new URL(import.meta.resolve(`three/addons/libs/basis/${name}`))));
  }
});
