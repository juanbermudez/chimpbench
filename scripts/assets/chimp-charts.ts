import { invariant } from './canonical.ts';
import type { Part } from './chimp-geometry.ts';
import type { UV, Vertex } from './chimp-rig.ts';
import { bodyChart, flattenChart, projectiveRegion, type Rect } from './chimp-uv.ts';
import { cross, dot, sub, unit, type Vec3 } from './pack-glb.ts';
import { surfaceComb } from './chimp-surface-bake.ts';

type Triangle = [number,number,number];
type Projected = [UV,UV,UV];
type Box = [number,number,number,number];
type Patch = { points:Map<number,UV>; min:UV; max:UV; region:number; fitted?:[number,number,number] };

function intersect(a:Projected,b:Projected){
  for(const test of [a,b]) for(let k=0;k<3;k++){
    const p=test[k],q=test[(k+1)%3],x=q[1]-p[1],y=p[0]-q[0];
    const u=a.map(v=>x*v[0]+y*v[1]),v=b.map(v=>x*v[0]+y*v[1]);
    if(Math.min(...u)>=Math.max(...v)-1e-14||Math.min(...v)>=Math.max(...u)-1e-14)return false;
  }
  return true;
}

function place(patches:Patch[], [x,y,w,h]:Rect){
  const gap=16/1024;
  const order=patches.slice().sort((a,b)=>(b.max[1]-b.min[1])-(a.max[1]-a.min[1]));
  const area=order.reduce((sum,p)=>sum+(p.max[0]-p.min[0])*(p.max[1]-p.min[1]),0);
  let scale=Math.sqrt(w*h/Math.max(1e-8,area));
  for(let pass=0;pass<85;pass++,scale*=.90){
    let free:Box[]=[[x,y,x+w,y+h]], count=0;
    for(const patch of order){
      const width=Math.max(.5/1024,(patch.max[0]-patch.min[0])*scale)+gap;
      const height=Math.max(.5/1024,(patch.max[1]-patch.min[1])*scale)+gap;
      let best:Box|undefined, value=Infinity;
      for(const box of free){
        const dx=box[2]-box[0]-width, dy=box[3]-box[1]-height;
        if(dx<0||dy<0)continue;
        const score=Math.min(dx,dy)+.05*Math.max(dx,dy);
        if(score<value){value=score;best=box;}
      }
      if(!best)break;
      const [left,top]=best,right=left+width,bottom=top+height;
      patch.fitted=[left+gap/2,top+gap/2,scale];
      count++;
      const pieces:Box[]=[];
      for(const b of free){
        if(b[2]<=left||b[0]>=right||b[3]<=top||b[1]>=bottom){pieces.push(b);continue;}
        if(b[0]<left)pieces.push([b[0],b[1],left,b[3]]);
        if(b[2]>right)pieces.push([right,b[1],b[2],b[3]]);
        if(b[1]<top)pieces.push([b[0],b[1],b[2],top]);
        if(b[3]>bottom)pieces.push([b[0],bottom,b[2],b[3]]);
      }
      free=pieces.filter((a,i)=>!pieces.some((b,j)=>i!==j&&b[0]<=a[0]&&b[1]<=a[1]&&b[2]>=a[2]&&b[3]>=a[3]&&
        (j<i||b.some((v,k)=>v!==a[k]))));
    }
    if(count===order.length)return;
  }
  throw new Error(`Cannot pack ${order.length} padded charts in ${w*1024}×${h*1024}`);
}

function relaxChart(patch: Patch, faces: Triangle[], vertices: Vertex[]) {
  if (faces.length < 4 || faces.length > 100) return;
  const ids = [...patch.points.keys()];
  const local = new Map(ids.map((id,i)=>[id,i]));
  const flat = flattenChart(ids.map(i=>({...vertices[i],uv:patch.points.get(i)!})),
    faces.flatMap(tri=>tri.map(i=>local.get(i)!)));
  const projected = faces.map(tri=>tri.map(i=>flat.coordinates[local.get(i)!]) as Projected);
  const det = ([a,b,c]:Projected) => (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
  const prior = faces.map(tri=>det(tri.map(i=>patch.points.get(i)!) as Projected));
  const next = projected.map(det);
  const scale = Math.sqrt(prior.reduce((sum,value)=>sum+value,0)/next.reduce((sum,value)=>sum+value,0));
  if (!Number.isFinite(scale) || next.some((value,i)=>value >= -1e-12 ||
    value*scale*scale/prior[i] < .64 || value*scale*scale/prior[i] > 1.56)) return;
  for(const [i,a] of projected.entries()) for(let j=0;j<i;j++) if(intersect(a,projected[j])) return;
  for(const [i,id] of ids.entries()) {
    const p=flat.coordinates[i];
    patch.points.set(id,[p[0]*scale,p[1]*scale]);
  }
  patch.min=[0,0];
  patch.max=[flat.width*scale,flat.height*scale];
}

/** Orient the chart's U axis to the average projected skinning comb. */
function alignComb(patch: Patch, triangles: Triangle[],vertices: Vertex[]) {
  let x=0,y=0;
  for (const [a,b,c] of triangles) {
    const p=vertices[a], q=vertices[b], r=vertices[c];
    if (Math.max(p.fur,q.fur,r.fur)<=.25) continue;
    const e=sub(q.p,p.p), f=sub(r.p,p.p), n=cross(e,f), area=Math.hypot(...n);
    const forward=surfaceComb(p);
    const [u0,v0]=patch.points.get(a)!,[u1,v1]=patch.points.get(b)!,[u2,v2]=patch.points.get(c)!;
    const s=dot(cross(forward,f),n)/area,t=dot(cross(e,forward),n)/area;
    x+=s*(u1-u0)+t*(u2-u0);
    y+=s*(v1-v0)+t*(v2-v0);
  }
  const length=Math.hypot(x,y);
  if (length<1e-9) return;
  const cos=x/length,sin=y/length;
  patch.min=[Infinity,Infinity];
  patch.max=[-Infinity,-Infinity];
  for (const [id,[u,v]] of patch.points) {
    const p:UV=[u*cos+v*sin,v*cos-u*sin];
    patch.points.set(id,p);
    for (const k of [0,1]) {
      patch.min[k]=Math.min(patch.min[k],p[k]);
      patch.max[k]=Math.max(patch.max[k],p[k]);
    }
  }
}

/** Split anatomical regions at normal changes and projected overlap boundaries. */
export function injectiveCharts(part:Part,face:boolean):Part {
  const {vertices,indices}=part;
  const triangles:Triangle[]=[], normals:Vec3[]=[], areas:number[]=[], regions:number[]=[], neighbors:number[][]=[];
  const edge=new Map<string,number>();
  for(let i=0;i<indices.length;i+=3){
    const tri:Triangle=[indices[i],indices[i+1],indices[i+2]];
    const [a,b,c]=tri.map(j=>vertices[j].p), n=cross(sub(b,a),sub(c,a));
    const f=triangles.length, direction=unit(n);
    triangles.push(tri); normals.push(direction); areas.push(Math.hypot(...n));neighbors.push([]);
    regions.push(face ? -1 : projectiveRegion(bodyChart([(a[0]+b[0]+c[0])/3,(a[1]+b[1]+c[1])/3,(a[2]+b[2]+c[2])/3],direction)));
    for(let k=0;k<3;k++){
      const x=tri[k],y=tri[(k+1)%3],key=Math.min(x,y)+'/'+Math.max(x,y),other=edge.get(key);
      if(other!==undefined){neighbors[f].push(other);neighbors[other].push(f);}
      else edge.set(key,f);
    }
  }
  const assignment=new Int32Array(triangles.length).fill(-1), patches:Patch[]=[];
  const order=triangles.map((_,i)=>i).sort((a,b)=>areas[b]-areas[a]||a-b);
  for(const seed of order){
    if(assignment[seed]>=0)continue;
    const normal=normals[seed],u=unit(cross(Math.abs(normal[1])<.92?[0,1,0]:[1,0,0],normal)),v=cross(u,normal);
    const region=regions[seed], origin=vertices[triangles[seed][0]].p;
    const patch:Patch={region,points:new Map(),min:[Infinity,Infinity],max:[-Infinity,-Infinity]};
    const bins=new Map<number,Projected[]>(), queue=[seed], visited=new Set<number>(), accepted:Triangle[]=[];
    for(let k=0;k<queue.length;k++){
      const f=queue[k];
      if(assignment[f]>=0||regions[f]!==region||visited.has(f)||dot(normal,normals[f])<(face ? .80 : .69))continue;
      visited.add(f);
      const projected=triangles[f].map(j=>{
        const d=sub(vertices[j].p,origin);
        return [dot(d,u),dot(d,v)] as UV;
      }) as Projected;
      const [a,b,c]=projected;
      if((b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])>=-1e-13)continue;
      const x0=Math.min(a[0],b[0],c[0]),x1=Math.max(a[0],b[0],c[0]);
      const y0=Math.min(a[1],b[1],c[1]),y1=Math.max(a[1],b[1],c[1]);
      const cells:number[]=[];
      let overlap=false;
      const step=.012;
      for(let y=Math.floor(y0/step);y<=Math.floor(y1/step)&&!overlap;y++)for(let x=Math.floor(x0/step);x<=Math.floor(x1/step)&&!overlap;x++){
        const cell=y*8192+x;cells.push(cell);
        overlap=(bins.get(cell)??[]).some(other=>intersect(other,projected));
      }
      if(overlap)continue;
      assignment[f]=patches.length;
      accepted.push(triangles[f]);
      patch.min=[Math.min(patch.min[0],x0),Math.min(patch.min[1],y0)];
      patch.max=[Math.max(patch.max[0],x1),Math.max(patch.max[1],y1)];
      for(const [child,j] of triangles[f].entries())patch.points.set(j,projected[child]);
      for(const cell of cells){
        const group=bins.get(cell)??[];group.push(projected);bins.set(cell,group);
      }
      queue.push(...neighbors[f]);
    }
    invariant(assignment[seed]>=0,`Degenerate source triangle ${part.name}/${seed}`);
    relaxChart(patch,accepted,vertices);
    if (!face) alignComb(patch,accepted,vertices);
    patches.push(patch);
  }
  // Tiny transition patches belong with the digits. Reserve the narrow pad
  // rectangle for the broad contact surfaces and leave a full mip gutter.
  const padArea=(p:Patch)=>(p.max[0]-p.min[0])*(p.max[1]-p.min[1]);
  const pads=patches.filter(p=>p.region===5).sort((a,b)=>padArea(b)-padArea(a));
  for (const p of pads.slice(44)) p.region=1;
  for(const region of new Set(patches.map(p=>p.region)))place(patches.filter(p=>p.region===region),projectiveRegion(region,true));
  const remaps=patches.map(()=>new Map<number,number>()), next:Vertex[]=[];
  const output=triangles.flatMap((tri,i)=>tri.map(j=>{
    const c=assignment[i], patch=patches[c], remap=remaps[c], prior=remap.get(j);
    if(prior!==undefined)return prior;
    const [x,y,scale]=patch.fitted!,[u,v]=patch.points.get(j)!, index=next.length,p=vertices[j];
    next.push({...p,uv:[x+(u-patch.min[0])*scale,y+(v-patch.min[1])*scale],
      part:face?p.part:(p.part&~255)|Number(p.fur<.25)});
    remap.set(j,index);
    return index;
  }));
  return {...part,vertices:next,indices:output};
}
