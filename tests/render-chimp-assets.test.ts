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
import { bake, groomMaxMip, mapRecipes, mipQuality, surfacePyramids } from '../scripts/assets/chimp-bakes.ts';
import { interiorCrossings } from '../scripts/assets/chimp-contact.ts';
import { portraitLidNames } from '../scripts/assets/chimp-glb.ts';
import { attachmentMask, attachmentSpacing, characterField, faceSpacing, makeSurface, sculptPoint, seamFlag, shell } from '../scripts/assets/chimp-geometry.ts';
import { surfaceMaster } from '../scripts/assets/chimp-surface-bake.ts';
import { tangents } from '../scripts/assets/chimp-uv.ts';
import { faceFractions, facePoseRows, faceTargets, morphBound, poseMorphWeights } from '../scripts/assets/chimp-facs.ts';
import { families, morphHash, referenceMorph, rigHash } from '../scripts/assets/chimp-rig.ts';
import { inspectKtx, webpDimensions } from '../scripts/assets/pack-textures.ts';
import { add, cross, dot, mul, readGlb, sub, unit, type Vec3 } from '../scripts/assets/pack-glb.ts';
import { transcodePixels } from '../scripts/assets/texture-quality.ts';
import { checkTree, verifyTools } from '../scripts/assets/verify.ts';
import { imageColorSpace, manifestProblem, pickSource } from '../src/render/assets/manager.ts';
import { assetUrls } from '../src/render/assets/urls.generated.ts';
import { B, BONES, FACS_NAMES, PARENT, joint } from '../src/render/creatures/rig.ts';
import { fieldDistance } from '../src/render/creatures/body.ts';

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

const field=characterField();
const percentile=(values:number[],fraction:number) => values.sort((a,b)=>a-b)[Math.ceil(values.length*fraction)-1];
function fieldResidual(p:Vec3,family:(typeof families)[number]) {
  let rest=p;
  for (let i=0;i<12;i++) rest=add(rest,sub(p,sculptPoint(rest,family)));
  return Math.abs(fieldDistance(field,...rest));
}

interface ChartSample {
  uv: [number,number];
  tangent: Vec3;
}

function chartFrames() {
  type Triangle = [ChartSample,ChartSample,ChartSample];
  const grid = new Map<number,Triangle[]>();
  const gridSize = 64;
  const bin = (u:number, v:number) => Math.floor(u*gridSize)+gridSize*Math.floor(v*gridSize);
  return {
    add(triangle:Triangle) {
      const x=triangle.map(p=>Math.floor(p.uv[0]*gridSize));
      const y=triangle.map(p=>Math.floor(p.uv[1]*gridSize));
      for (let row=Math.min(...y);row<=Math.max(...y);row++) for (let col=Math.min(...x);col<=Math.max(...x);col++) {
        const key=col+gridSize*row, cell=grid.get(key)??[];
        cell.push(triangle);
        grid.set(key,cell);
      }
    },
    tangentAt(x:number,y:number) {
      for (const [a,b,c] of grid.get(bin(x,y))??[]) {
        const [u,v]=a.uv, bx=b.uv[0]-u, by=b.uv[1]-v, cx=c.uv[0]-u, cy=c.uv[1]-v;
        const determinant=bx*cy-by*cx;
        const s=((x-u)*cy-(y-v)*cx)/determinant, t=(bx*(y-v)-by*(x-u))/determinant;
        if (s>=-1e-7&&t>=-1e-7&&s+t<=1+1e-7) {
          return unit(add(add(mul(a.tangent,1-s-t),mul(b.tangent,s)),mul(c.tangent,t)));
        }
      }
    },
  };
}

for (const family of families) test(`${family.name} GLBs decode on Skeleton v2 with ordered morphs and bounded parts`, async () => {
  const highTangents=new Map<string,{p:Vec3;n:Vec3;w:number}[]>();
  const highFrames=chartFrames();
  for (const lod of family.id === 0 ? [3, 0, -1] : [3, 0]) {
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
    const seam: Set<string>[] = [], anchors: Set<string>[]=[];
    const bodyAtlas: ChartTriangle[] = [], oralAtlas: ChartTriangle[] = [];
    const invalidTriangles: string[] = [];
    const tangentErrors:number[]=[], derivativeErrors:number[]=[];
    let vertices = 0, triangles = 0, morphs = 0, attachmentEdge = 0;
    for (const mesh of items) {
      const g = mesh.geometry, pos = g.getAttribute('position'), normal = g.getAttribute('normal');
      const part = g.getAttribute('_part'), joints = g.getAttribute('skinIndex'), weights = g.getAttribute('skinWeight');
      const tangent = g.getAttribute('tangent'), uv = g.getAttribute('uv'), index = g.getIndex()!;
      const decoded=Array.from({length:pos.count},(_,i)=>
        mul([pos.getX(i),pos.getY(i),pos.getZ(i)],meta.quant.scale));
      assert.equal(mesh.skeleton.bones.length, 33);
      assert.equal(joints.count, pos.count);
      assert.equal(weights.count, pos.count);
      assert.equal(weights.normalized, true);
      assert.equal(weights.itemSize, 4);
      assert.equal(uv.count, pos.count);
      assert.equal(tangent?.count ?? 0,pos.count);
      const ring = new Set<string>(), anchor=new Set<string>();
      const shell = mesh.name === 'body' || mesh.name === 'face';
      const positions = new Map<string, number>(), welded: number[] = [];
      const edges = new Map<string, number>();
      const stretch:number[]=[], faceDensity:number[]=[], residual:number[]=[];
      const uvKey=(i:number)=>[Math.round(uv.getX(i)*65535),Math.round(uv.getY(i)*65535)].join('/');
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
        if (shell&&(part.getX(v)&255)<=2) {
          const p=add(decoded[v],meta.quant.offset);
          residual.push(fieldResidual(p,family));
          if (tangent && lod===3) {
            const key=uvKey(v), records=highTangents.get(key)??[];
            records.push({p,n:[normal.getX(v),normal.getY(v),normal.getZ(v)],w:tangent.getW(v)});
            highTangents.set(key,records);
          } else if (tangent) {
            const records=highTangents.get(uvKey(v));
            assert.ok(records?.length,`${id} vertex ${v} is missing its LOD3 chart coordinate`);
            const source=records.reduce((near,current)=>Math.hypot(...sub(current.p,p))<Math.hypot(...sub(near.p,p))?current:near);
            assert.equal(tangent.getW(v),source.w,`${id} vertex ${v} tangent handedness`);
            assert.ok(Math.hypot(...sub(source.n,[normal.getX(v),normal.getY(v),normal.getZ(v)]))<.016,
              `${id} vertex ${v} normal transfer`);
          }
        }
        if (mesh.name === 'face') assert.ok(codes.every((code, k) => bytes[k] === 0 ||
          code === B.head || code === B.neck || code === B.jaw || code === B.brow));
        if (part.getX(v) & attachmentMask) {
          const sample=[pos.getX(v), pos.getY(v), pos.getZ(v), normal.getX(v), normal.getY(v), normal.getZ(v),
            ...codes, ...bytes].join(',');
          ring.add(sample);
          if (part.getX(v)&seamFlag) anchor.add(sample);
          for (const target of g.morphAttributes.position ?? []) assert.deepEqual([target.getX(v), target.getY(v), target.getZ(v)], [0, 0, 0]);
        }
      }
      seam.push(ring);
      anchors.push(anchor);
      assert.ok(index.array.every(value => value < pos.count));
      for (let i = 0; i < index.count; i += 3) {
        const a = index.getX(i), b = index.getX(i + 1), c = index.getX(i + 2);
        assert.ok(a !== b && a !== c && b !== c, `${id}/${mesh.name} degenerate index`);
        const ab=sub(decoded[b],decoded[a]),ac=sub(decoded[c],decoded[a]),bc=sub(decoded[c],decoded[b]);
        const lengths=[ab,ac,bc].map(e=>Math.hypot(...e)).sort((a,b)=>a-b);
        const area=Math.hypot(...cross(ab,ac));
        const ratio=lengths[2]*lengths[2]/area, angle=Math.asin(Math.min(1,area/(lengths[1]*lengths[2])))*180/Math.PI;
        if (area<2e-10 || ratio>((part.getX(a)&255)===2 ? 8 : 12) || !(angle>=8)) {
          invalidTriangles.push(`${mesh.name}/${i/3} AR=${ratio.toFixed(3)} angle=${angle.toFixed(3)} area=${area/2}`);
        }
        const shellTriangle = shell && (lod === 3 || [a,b,c].every(v => (part.getX(v)&255)<3));
        if (shellTriangle && lod === 3) {
          for (const [from,to] of [[a,b],[b,c],[c,a]]) {
            if ((part.getX(from)|part.getX(to)) & attachmentMask) {
              attachmentEdge=Math.max(attachmentEdge,Math.hypot(...sub(decoded[from],decoded[to])));
            }
          }
        }
        if (mesh.name !== 'groom') {
          const atlas = shellTriangle ? bodyAtlas : oralAtlas;
          atlas.push([a,b,c].map(v=>[Math.round(uv.getX(v)*65535),Math.round(uv.getY(v)*65535)]));
          const du = uv.getX(b) - uv.getX(a), dv = uv.getY(b) - uv.getY(a);
          assert.ok(Math.abs(du * (uv.getY(c) - uv.getY(a)) - dv * (uv.getX(c) - uv.getX(a))) > 1e-10,
            `${id}/${mesh.name} collapsed UV triangle ${i / 3}`);
        }
        if (shellTriangle) {
          const du=uv.getX(b)-uv.getX(a),dv=uv.getY(b)-uv.getY(a);
          const eu=uv.getX(c)-uv.getX(a),ev=uv.getY(c)-uv.getY(a);
          const base=Math.hypot(...ab), slant=dot(ab,ac)/base,height=area/base;
          const j0=du/base,j1=dv/base,j2=(eu-slant*j0)/height,j3=(ev-slant*j1)/height;
          const det=Math.abs(j0*j3-j1*j2), sum=j0*j0+j1*j1+j2*j2+j3*j3;
          stretch.push((sum+Math.sqrt(Math.max(0,sum*sum-4*det*det)))/(2*det));
          if (mesh.name==='face') faceDensity.push(Math.sqrt(det));
          assert.ok(tangent);
          const frame=[a,b,c].map(v=>({
            uv:[uv.getX(v),uv.getY(v)],
            tangent:[tangent.getX(v),tangent.getY(v),tangent.getZ(v)],
          })) as [ChartSample,ChartSample,ChartSample];
          if (lod===3) highFrames.add(frame);
          else {
            const centre=frame.reduce(([u,v],p)=>[u+p.uv[0]/3,v+p.uv[1]/3],[0,0]);
            const tangent3=highFrames.tangentAt(centre[0],centre[1]);
            if (tangent3) {
              const tangent0=unit(frame.map(p=>p.tangent).reduce(add));
              const uvDirection=mul(sub(mul(ab,ev),mul(ac,dv)),Math.sign(du*ev-dv*eu));
              const surfaceNormal=unit([a,b,c].map(v=>[normal.getX(v),normal.getY(v),normal.getZ(v)] as Vec3).reduce(add));
              const derivative=unit(sub(uvDirection,mul(surfaceNormal,dot(surfaceNormal,uvDirection))));
              const angle=(direction:Vec3)=>Math.acos(Math.max(-1,Math.min(1,dot(direction,tangent3))))*180/Math.PI;
              tangentErrors.push(angle(tangent0));
              derivativeErrors.push(angle(derivative));
            }
          }
          for (const [from, to] of [[a, b], [b, c], [c, a]]) {
            const x = welded[from], y = welded[to];
            const key = [Math.min(x, y), Math.max(x, y)].join('/');
            edges.set(key, (edges.get(key) ?? 0) + 1);
          }
        }
      }
      if (residual.length) {
        const error=percentile(residual,.99),limit=lod!==3 ? .003 : mesh.name==='face' ? .0003 : .0006;
        assert.ok(error<=limit,`${id}/${mesh.name} SDF p99 ${1000*error} mm`);
      }
      if (stretch.length&&lod===3) {
        const p95=percentile(stretch,.95);
        assert.ok(p95<=(mesh.name==='face'?1.25:1.5),`${id}/${mesh.name} UV stretch p95 ${p95}`);
      }
      if (faceDensity.length) assert.ok(Math.max(...faceDensity)/Math.min(...faceDensity)<=1.6,`${id} face density range`);
      assert.ok([...edges.values()].every(uses => uses <= 2), `${id}/${mesh.name} non-manifold edge`);
      if (mesh.name==='face') {
        const coordinates=new Set(decoded.map(p=>p.join(',')));
        assert.ok(decoded.every(([x,y,z])=>coordinates.has([-x,y,z].join(','))),`${id} packed face mirror`);
        const crossings=interiorCrossings(decoded,Array.from(index.array));
        assert.equal(crossings.length,0,`${id} rest face crossings ${JSON.stringify(crossings.slice(0,8))}`);
      }
      const names = document.meshes.find(part => part.name === mesh.name)?.extras?.targetNames ?? [];
      assert.deepEqual(names, lod===-1 ? portraitLidNames : lod===0 ? [] : mesh.name === 'face' ? faceTargets :
        mesh.name === 'oral' ? [FACS_NAMES[21]] : mesh.name === 'body' && family.id === 1 ? ['SWELL_MID', 'SWELL_PEAK'] : []);
      assert.equal((g.morphAttributes.position ?? []).length, names.length);
      for (const [k,target] of (g.morphAttributes.position ?? []).entries()) {
        let moved=0, peak=0;
        for (let i=0;i<target.count;i++) {
          const mm=Math.hypot(target.getX(i),target.getY(i),target.getZ(i))*meta.quant.scale;
          peak=Math.max(peak,mm);
          moved+=Number(mm>0);
          if (mesh.name==='face'&&k>=17&&k<=20&&decoded[i][1]+meta.quant.offset[1]<1.115) {
            assert.equal(mm,0,`${id}/${names[k]} moves lip vertex ${i}`);
          }
        }
        const cap=lod===-1?morphBound('face',17+k):morphBound(mesh.name,k);
        const fraction = mesh.name==='face' ? faceFractions[k] : mesh.name==='oral' ? .35 : k===0 ? .08 : .10;
        assert.ok(peak>=cap*.5&&peak<=cap+1e-10,`${id}/${names[k]} peak ${peak} m, cap ${cap} m`);
        assert.ok(moved<=Math.floor(target.count*fraction),`${id}/${names[k]} affects ${moved}/${target.count}`);
      }
      if (mesh.name==='face') {
        const positions=new Map<string,number[]>();
        for (const [i,p] of decoded.entries()) {
          const key=p.join(','), matches=positions.get(key)??[];
          matches.push(i);
          positions.set(key,matches);
        }
        for (const [left,right] of [[1,2],[4,5],[6,7],[8,9],[17,18],[19,20]]) {
          const a=g.morphAttributes.position![left],b=g.morphAttributes.position![right];
          for (const [i,[x,y,z]] of decoded.entries()) {
            const candidates=positions.get([-x,y,z].join(','))??[];
            const error=Math.min(...candidates.map(j=>Math.hypot(a.getX(i)+b.getX(j),a.getY(i)-b.getY(j),a.getZ(i)-b.getZ(j))))*meta.quant.scale;
            assert.ok(error<=.00002,`${id}/${names[left]} mirror error ${error} m`);
          }
        }
      }
      if (lod === 0) {
        const { bust, ruff } = meta.ranges;
        assert.equal(bust.firstIndex, 0);
        const portraitVertices = new Set(index.array.slice(0, bust.indexCount));
        const portraitCap = [4200,4200,2700,2000][family.id];
        assert.equal(portraitVertices.size,bust.vertexCount);
        assert.ok(portraitVertices.size<=portraitCap,`${id} portrait prefix ${portraitVertices.size}/${portraitCap} vertices`);
        assert.ok([...portraitVertices].every(i => i < bust.vertexCount && i < portraitCap));
        console.log(`${id} portrait prefix ${portraitVertices.size}/${portraitCap} vertices, max index ${Math.max(...portraitVertices)}`);
        assert.ok(ruff.firstIndex < bust.indexCount);
        assert.ok(ruff.firstIndex + ruff.indexCount <= index.count);
      }
      vertices += pos.count;
      triangles += index.count / 3;
      morphs += names.length;
    }
    assert.equal(overlapsAtPackedPrecision(bodyAtlas),null,`${id} body atlas overlap`);
    assert.equal(overlapsAtPackedPrecision(oralAtlas),null,`${id} ocular–oral atlas overlap`);
    if (tangentErrors.length) {
      const p95=percentile(tangentErrors,.95);
      const derivative=percentile(derivativeErrors,.95);
      console.log(`${id} decoded LOD0 frame p95 ${p95}°, UV derivative p95 ${derivative}°`);
      assert.ok(p95<=12&&derivative<=12,`${id} LOD0 tangent p95 ${p95}°, UV derivative p95 ${derivative}°`);
    }
    assert.equal(invalidTriangles.length,0,`${id} triangle quality ${invalidTriangles.slice(0,8).join('; ')}`);
    if (lod === 3) {
      assert.ok(attachmentEdge<=attachmentSpacing,`${id} attachment edge ${1000*attachmentEdge} mm`);
      console.log(`${id} longest attachment edge ${1000*attachmentEdge} mm`);
      assert.equal(anchors[0].size,[96,96,88,80][family.id]);
      assert.deepEqual(anchors[0],anchors[1]);
      assert.deepEqual(seam[0], seam[1]);
      assert.ok(vertices - items.at(-1)!.geometry.getAttribute('position').count <= 28_000);
      assert.ok(triangles - items.at(-1)!.geometry.getIndex()!.count / 3 <= 52_000);
      assert.equal(items.at(-1)!.geometry.getAttribute('position').count, family.cards * 8);
      assert.ok(file.length <= 860_000);
    } else if (lod === 0) assert.ok(file.length <= family.lod0Bytes);
    else {
      assert.ok(vertices < 6000);
      assert.ok(file.length<=130_000);
      for (const reading of lidSurface(items[0],items,meta)) assertLid(`${id} eye ${reading.side}`,reading);
    }
    console.log(`${id} ${file.length} B ${vertices} vertices ${triangles} triangles ${morphs} morphs`);
  }
});

test('decoded LOD3 family sculpts share one anatomical atlas',async()=>{
  type Point = {p:Vec3; seam:boolean};
  const decoded:Map<string,Point>[]=[];
  for (const family of families) {
    const bytes=data(`chimp/${family.name}/lod3`);
    const meta=(readGlb(bytes).json as FamilyDocument).nodes[0].extras!.chimpbench;
    const {scene}=await new GLTFLoader().setMeshoptDecoder(MeshoptDecoder).parseAsync(Uint8Array.from(bytes).buffer,'');
    const chart=new Map<string,Point>();
    for (const name of ['body','face']) {
      const g=(scene.getObjectByName(name) as SkinnedMesh).geometry;
      const pos=g.getAttribute('position'), uv=g.getAttribute('uv'), mask=g.getAttribute('_part');
      for (let i=0;i<pos.count;i++) {
        const key=`${Math.round(uv.getX(i)*65535)}/${Math.round(uv.getY(i)*65535)}`;
        const p=add(meta.quant.offset,mul([pos.getX(i),pos.getY(i),pos.getZ(i)],meta.quant.scale));
        let canonical=p;
        for (let step=0;step<12;step++) canonical=add(canonical,sub(p,sculptPoint(canonical,family)));
        chart.set(key,{p:canonical,seam:Boolean(mask.getX(i)&attachmentMask)});
      }
    }
    decoded.push(chart);
  }
  const reference=decoded[3];
  for (const [i,chart] of decoded.entries()) {
    const errors:number[]=[];
    for (const [uv,v] of reference) {
      const other=chart.get(uv);
      assert.ok(other,`${families[i].name} lost atlas coordinate ${uv}`);
      errors.push(Math.hypot(...sub(v.p,other.p))*1000);
    }
    for (const [uv,v] of chart) assert.ok(reference.has(uv)||v.seam,
      `${families[i].name} created a new chart at ${uv}`);
    const error=percentile(errors,.99);
    assert.ok(error<=.1,`${families[i].name} canonical chart point p99 ${error} mm`);
    console.log(`${families[i].name} canonical atlas matched ${reference.size} coordinates exactly, canonical position p99 ${error} mm`);
  }
});

const lidSections = Array.from({length:49}, (_,i)=>(i-24)*.0005);

function lidPass({central, full, mesh, intrusion}: LidReading) {
  return [central,full,mesh].every(({blink,drowsy})=>blink<=.5&&drowsy>=.45&&drowsy<=.65) && intrusion===0;
}

type Aperture = { blink: number; drowsy: number };
type LidReading = { side: string; central: Aperture; full: Aperture; mesh: Aperture; intrusion: number };

function assertLid(label: string, reading: LidReading) {
  console.log(`${label} ${JSON.stringify(reading)}`);
  assert.ok(lidPass(reading), `${label} failed lid clearance or aperture`);
}

function sectionDepth(triangles: readonly Vec3[][], radius: number, spacing: number) {
  const rows = Math.ceil(2*radius/spacing);
  const depths = lidSections.map(()=>new Float64Array(rows).fill(-Infinity));
  for (const [a,b,c] of triangles) {
    const left=Math.min(a[0],b[0],c[0]), right=Math.max(a[0],b[0],c[0]);
    const tri=[a,b,c];
    for (const [column,sample] of lidSections.entries()) {
      if (sample<=left||sample>right) continue;
      const edge: Vec3[]=[];
      for (let i=0;i<3;i++) {
        const u=tri[i],v=tri[(i+1)%3];
        if ((u[0]<sample)===(v[0]<sample)) continue;
        edge.push(add(u,mul(sub(v,u),(sample-u[0])/(v[0]-u[0]))));
      }
      if (edge.length!==2) continue;
      const [lo,hi]=edge.sort((u,v)=>u[1]-v[1]), height=hi[1]-lo[1];
      if (height<=0) continue;
      const from=Math.max(0,Math.ceil((lo[1]+radius)/spacing));
      const to=Math.min(rows-1,Math.floor((hi[1]+radius)/spacing));
      for (let row=from;row<=to;row++) {
        const y=row*spacing-radius, z=lo[2]+(y-lo[1])*(hi[2]-lo[2])/height;
        depths[column][row]=Math.max(depths[column][row],z);
      }
    }
  }
  return depths;
}

function lidSurface(face: SkinnedMesh, meshes: SkinnedMesh[], meta: FamilyExtras): LidReading[] {
  const geometry=face.geometry, shapes=geometry.morphAttributes.position!, faceParts=geometry.getAttribute('_part');
  const result: LidReading[]=[];
  for (const [side,sign,blink,drowsy] of [['L',1,17,19],['R',-1,18,20]] as const) {
    const centre=meta.landmarks[`eye${side}`] as Vec3;
    const yaw=sign*(meta.landmarks.eyeYaw as number), radius=meta.landmarks.eyeRadius as number;
    const front:Vec3=[Math.sin(yaw),0,Math.cos(yaw)], transverse:Vec3=[Math.cos(yaw),0,-Math.sin(yaw)];
    const directions:Vec3[]=[];
    for (const turn of [-.6,0,.6]) for (const pitch of [-.4,0,.4]) {
      directions.push([Math.cos(pitch)*Math.sin(yaw+turn),Math.sin(pitch),Math.cos(pitch)*Math.cos(yaw+turn)]);
    }
    let intrusion=0;
    const checkClearance=(p:Vec3)=>{
      const r=Math.hypot(...p);
      for (const gaze of directions) {
        const t=Math.max(0,Math.min(1,(dot(p,gaze)/r-.83)/.17));
        intrusion=Math.max(intrusion,radius+.001*t*t*(3-2*t)-r);
      }
    };
    const spacing=.00005, eyeSpacing=.00002;
    const opening=(target?:number)=>{
      const faceTriangles:Vec3[][]=[], eyeTriangles:Vec3[][]=[], tissue:Vec3[][]=[];
      for (const mesh of meshes) {
        if (mesh.name==='groom') continue;
        const g=mesh.geometry, pos=g.getAttribute('position'), indices=g.getIndex()!, parts=g.getAttribute('_part');
        const shape=mesh===face && target!==undefined ? shapes[target] : undefined;
        const moving=new Uint8Array(pos.count);
        const world=Array.from({length:pos.count},(_,i)=>{
          const d:Vec3=shape?[shape.getX(i),shape.getY(i),shape.getZ(i)]:[0,0,0];
          const p=sub(add(meta.quant.offset,mul(add([pos.getX(i),pos.getY(i),pos.getZ(i)],d),meta.quant.scale)),centre);
          if (d.some(Boolean)&&(faceParts.getX(i)&255)===2) {
            moving[i]=1;
            checkClearance(p);
          }
          return p;
        });
        const local=world.map(p=>[dot(transverse,p),p[1],dot(front,p)] as Vec3);
        for (let corner=0;corner<indices.count;corner+=3) {
          const ids=[indices.getX(corner),indices.getX(corner+1),indices.getX(corner+2)];
          const tri=ids.map(i=>local[i]);
          // Check the surface between the packed vertices on the moving lid panel.
          if (ids.every(i=>moving[i])) {
            const [a,b,c]=ids.map(i=>world[i]);
            for (let u=0;u<=4;u++) for (let v=0;v<=4-u;v++) {
              checkClearance(add(mul(a,1-(u+v)/4),add(mul(b,u/4),mul(c,v/4))));
            }
          }
          if (tri.every(p=>p[0]<-.012)||tri.every(p=>p[0]>.012)||tri.every(p=>p[1]<-radius)||
            tri.every(p=>p[1]>radius)||tri.every(p=>p[2]<0)) continue;
          if (ids.every(i=>(parts.getX(i)&255)===3)) {
            eyeTriangles.push(tri);
            continue;
          }
          tissue.push(tri);
          if (mesh!==face||ids.some(i=>(parts.getX(i)&255)!==2)) continue;
          faceTriangles.push(tri);
        }
      }
      assert.ok(eyeTriangles.length,'Missing decoded type-3 eye mesh');
      const faceDepth=sectionDepth(faceTriangles,radius,spacing), eyeDepth=sectionDepth(eyeTriangles,radius,eyeSpacing);
      const tissueDepth=sectionDepth(tissue,radius,eyeSpacing);
      let central=0, full=0, mesh=0;
      for(const [column,x] of lidSections.entries()){
        let exposed=0;
        for (const [row,depth] of faceDepth[column].entries()) {
          const y=row*spacing-radius,r2=x*x+y*y;
          if (r2<radius*radius&&depth<Math.sqrt(radius*radius-r2)) exposed++;
        }
        let run=0;
        for (let row=0;row<eyeDepth[column].length;row++) {
          run=eyeDepth[column][row]>tissueDepth[column][row] ? run+1 : 0;
          mesh=Math.max(mesh,run);
        }
        if ([18,24,30].includes(column)) central=Math.max(central,exposed);
        full=Math.max(full,exposed);
      }
      return {central,full,mesh};
    };
    const blinkIndex=face.morphTargetDictionary?.[FACS_NAMES[blink]];
    const drowsyIndex=face.morphTargetDictionary?.[FACS_NAMES[drowsy]];
    assert.ok(blinkIndex!==undefined&&drowsyIndex!==undefined,'Missing eyelid targets');
    const neutral=opening(), closed=opening(blinkIndex), droop=opening(drowsyIndex);
    const aperture=(scan:keyof typeof neutral):Aperture=>({
      blink:1000*(scan==='mesh'?eyeSpacing:spacing)*closed[scan],drowsy:droop[scan]/neutral[scan],
    });
    result.push({side,central:aperture('central'),full:aperture('full'),mesh:aperture('mesh'),intrusion:1000*intrusion});
  }
  return result;
}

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
    return { name, folds, minArea, stretch, crossings:interiorCrossings(posed,Array.from(index.array)).length };
  });
}

/**
 * Tooth-ID coverage in the offline audit views. Rasterize the decoded skin
 * and oral shell into the same depth buffer so a hidden tooth counts zero.
 */
function visibleTeeth(meshes: SkinnedMesh[], meta: FamilyExtras, open: number, weights: Record<number,number>) {
  const triangles: [Vec3,Vec3,Vec3,number][] = [];
  const contactPoints:Vec3[]=[], contactTags:number[]=[];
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
      if (mesh.name==='oral'&&weights[21]) {
        const delta=deltas[0];
        p=add(p,mul([delta.getX(i),delta.getY(i),delta.getZ(i)],weights[21]*meta.quant.scale));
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
      const type=part.getX(a)&255;
      if (type===5||type===6||type===7||mesh.name==='face'&&[a,b,c].some(v=>{
        const x=pos.getX(v)*meta.quant.scale+meta.quant.offset[0];
        const y=pos.getY(v)*meta.quant.scale+meta.quant.offset[1];
        const z=pos.getZ(v)*meta.quant.scale+meta.quant.offset[2];
        return Math.abs(x)<.052&&y>1.055&&y<1.115&&z>.107;
      })) {
        contactPoints.push(points[a],points[b],points[c]);
        contactTags.push(type);
      }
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
  const conflicts=interiorCrossings(contactPoints,contactPoints.map((_,i)=>i));
  const lipContact=conflicts.filter(([i,j])=>[contactTags[i],contactTags[j]].includes(2)&&
    [contactTags[i],contactTags[j]].some(tag=>tag===5||tag===6)).length;
  const tongueContact=weights[21] ? conflicts.filter(([i,j])=>[contactTags[i],contactTags[j]].includes(7)&&
    [contactTags[i],contactTags[j]].includes(5)).length : 0;
  return { upper:coverage[1], lower:coverage[2],lipContact,tongueContact };
}

for (const family of families) test(`${family.name} decoded expression and contact limits`,async()=>{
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
  let lead=-Infinity,travel=0;
  for(let i=0;i<tongue.count;i++){
    travel=Math.max(travel,Math.hypot(tongue.getX(i),tongue.getY(i),tongue.getZ(i))*meta.quant.scale);
    if((part.getX(i)&255)===7) lead=Math.max(lead,meta.quant.offset[2]+meta.quant.scale*(pos.getZ(i)+tongue.getZ(i)));
  }
  lead -= (meta.landmarks.incisorL as Vec3)[2];
  assert.ok(lead>=.008&&lead<=.014,`${family.name} AU19 tongue lead ${lead} m`);
  assert.ok(travel>=.015&&travel<=.03,`${family.name} AU19 travel ${travel} m`);
  const metrics = decodedPoseMetrics(face,meta);
  const meshes: SkinnedMesh[] = [];
  gltf.scene.traverse(node=>{if(node instanceof SkinnedMesh)meshes.push(node);});
  const toothless=new Set(['neutral','displayPressed','drowsy','pout','blink','hootBuild']);
  const lowerOnly=new Set(['playRelaxed','playFull','tongue']);
  const failures:string[]=[];
  for (const [name,jaw,weights] of facePoseRows) {
    if (name==='grin') continue;
    const {upper,lower,lipContact,tongueContact}=visibleTeeth(meshes,meta,jaw,weights);
    const valid=toothless.has(name) ? upper===0&&lower===0 : lowerOnly.has(name) ? lower>0&&upper/(upper+lower)<=.15 : lower>0&&upper>0;
    if (name==='playFull') console.log(`${family.name} playFull upper/lower tooth pixels ${upper}/${lower}`);
    if (!valid) failures.push(`${name} tooth pixels ${upper}/${lower}`);
    if (lipContact||tongueContact) failures.push(`${name} lip/tongue contact ${lipContact}/${tongueContact}`);
  }
  for (const reading of lidSurface(face,meshes,meta)) {
    console.log(`${family.name} eye ${reading.side} ${JSON.stringify(reading)}`);
    if (!lidPass(reading)) failures.push(`eye ${reading.side} ${JSON.stringify(reading)}`);
  }
  for(const row of metrics){
    if (row.stretch>2.2||row.minArea<.15||row.folds>0||row.crossings>0) {
      failures.push(`${row.name} area/stretch/folds/crossings ${row.minArea}/${row.stretch}/${row.folds}/${row.crossings}`);
    }
  }
  assert.deepEqual(failures,[],`${family.name} decoded expressions`);
  console.log(`${family.name} ${metrics.length} pose rows, no folds or crossings`);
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

test('shipped albedo, normal and comb mips match immutable surface masters', async () => {
  const scratch=await mkdtemp(join(tmpdir(),'chimpbench-chimp-mip-quality-'));
  try {
    const tools=verifyTools(), source=await makeSurface();
    let faceEdge=0, attachmentEdge=0;
    for (const {vertices,indices,name} of source.parts) {
      for (let i=0;i<indices.length;i+=3) for (let j=0;j<3;j++) {
        const a=vertices[indices[i+j]],b=vertices[indices[i+(j+1)%3]];
        const length=Math.hypot(...sub(a.p,b.p));
        if ((a.part|b.part)&attachmentMask) attachmentEdge=Math.max(attachmentEdge,length);
        else if(name==='face') faceEdge=Math.max(faceEdge,length);
      }
    }
    assert.ok(faceEdge<=faceSpacing,`Source face edge ${faceEdge*1000} mm`);
    assert.ok(attachmentEdge<=attachmentSpacing,`Source attachment edge ${attachmentEdge*1000} mm`);
    console.log(`Source face spacing ${faceEdge*1000} mm, attachment spacing ${attachmentEdge*1000} mm`);
    const parts=await Promise.all(shell(source,families[0]).map(async part=>({
      name:part.name,...await tangents(part.vertices,part.indices),
    })));
    const master=surfaceMaster(parts,source.field), channels=surfacePyramids(master);
    const recipes=mapRecipes.filter(row=>row.id.endsWith('color')||row.id==='body-normal'||row.id==='body-flow');
    for (const recipe of recipes) {
      const entry=byId.get(`chimp/shared/${recipe.id}`)!;
      await mipQuality(recipe.id,join('public',entry.file),channels.get(recipe.id)??bake(recipe,master),tools,scratch);
    }
  } finally {
    await rm(scratch,{recursive:true,force:true});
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

test('all 8 family GLBs mirror fingL2/fingR2 bone weights symmetrically without cross-side binding', async () => {
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  for (const id of lodIds) {
    const gltf = await loader.parseAsync(Uint8Array.from(data(id)).buffer, '');
    let cntL2 = 0;
    let cntR2 = 0;
    let badL2 = 0;
    let badR2 = 0;
    gltf.scene.traverse(node => {
      if (!(node instanceof SkinnedMesh)) return;
      const g = node.geometry;
      const pos = g.getAttribute('position');
      const joints = g.getAttribute('skinIndex');
      const weights = g.getAttribute('skinWeight');
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        for (let k = 0; k < 4; k++) {
          if (weights.getComponent(i, k) <= 0.01) continue;
          const b = joints.getComponent(i, k);
          if (b === B.fingL2) {
            cntL2++;
            if (x < -0.02) badL2++;
          } else if (b === B.fingR2) {
            cntR2++;
            if (x > 0.02) badR2++;
          }
        }
      }
    });
    assert.ok(cntL2 > 0 && cntR2 > 0, `${id}: expected both fingL2 and fingR2 weights (${cntL2}/${cntR2})`);
    assert.equal(cntL2, cntR2, `${id}: symmetric fingL2/fingR2 weight count (${cntL2} vs ${cntR2})`);
    assert.equal(badL2, 0, `${id}: zero left-distal fingL2 weights on x < -0.02`);
    assert.equal(badR2, 0, `${id}: zero right-distal fingR2 weights on x > 0.02`);
  }
});
