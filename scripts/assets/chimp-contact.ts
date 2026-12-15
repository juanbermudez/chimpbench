import type { Part } from './chimp-geometry.ts';
import type { Vertex } from './chimp-rig.ts';
import { add, cross, dot, mul, sub, unit, type Vec3 } from './pack-glb.ts';

type Triangle = [Vec3,Vec3,Vec3];
type Box = [Vec3,Vec3];
const epsilon=1e-8;

function bounds(triangle:Triangle):Box {
  return [0,1].map(side=>[0,1,2].map(k=>(side ? Math.max : Math.min)(...triangle.map(p=>p[k]))) as Vec3) as Box;
}

const overlaps=(a:Box,b:Box)=>a[0].every((v,i)=>v<=b[1][i]&&b[0][i]<=a[1][i]);

function pierces(from:Vec3,to:Vec3,[a,b,c]:Triangle) {
  const ab=sub(b,a),ac=sub(c,a),ray=sub(to,from),h=cross(ray,ac),den=dot(ab,h);
  if (Math.abs(den)<1e-15) return false;
  const delta=sub(from,a),q=cross(delta,ab),u=dot(delta,h)/den,v=dot(ray,q)/den,t=dot(ac,q)/den;
  return t>epsilon&&t<1-epsilon&&u>epsilon&&v>epsilon&&u+v<1-epsilon;
}

function crossing(a:Triangle,b:Triangle) {
  return a.some((p,i)=>pierces(p,a[(i+1)%3],b))||b.some((p,i)=>pierces(p,b[(i+1)%3],a));
}

export function interiorCrossings(points:Vec3[],indices:number[]) {
  const surfaces=Array.from({length:indices.length/3},(_,i)=>{
    const tri=indices.slice(i*3,i*3+3).map(v=>points[v]) as Triangle;
    return {i,tri,box:bounds(tri)};
  }).sort((a,b)=>a.box[0][0]-b.box[0][0]);
  const hits:[number,number][]=[];
  for (const [i,a] of surfaces.entries()) for (let j=i+1;j<surfaces.length&&surfaces[j].box[0][0]<=a.box[1][0];j++) {
    const b=surfaces[j];
    if (overlaps(a.box,b.box)&&crossing(a.tri,b.tri)) hits.push([a.i,b.i]);
  }
  return hits;
}

// The two face normals and the nine edge cross products are separating axes
// for a triangle pair. Choose the smallest translation with room for packing.
export function separation(a:Triangle,b:Triangle):{axis:Vec3;distance:number}|undefined {
  const edges=(t:Triangle)=>t.map((v,i)=>sub(t[(i+1)%3],v));
  const u=edges(a),v=edges(b);
  const axes=[cross(u[0],u[1]),cross(v[0],v[1]),...u.flatMap(x=>v.map(y=>cross(x,y)))];
  let best:{axis:Vec3;distance:number}|undefined;
  for (const normal of axes) {
    if (Math.hypot(...normal)<1e-10) continue;
    const axis=unit(normal), left=a.map(p=>dot(p,axis)), right=b.map(p=>dot(p,axis));
    const retreat=Math.max(...left)-Math.min(...right), advance=Math.max(...right)-Math.min(...left);
    const distance=Math.min(retreat,advance);
    if (distance<0) return undefined;
    if (!best||distance<best.distance) best={distance,axis:retreat<advance?mul(axis,-1):axis};
  }
  return best;
}

/** Separate intersecting lid fans by the smallest local, oriented vertex move. */
export function separateFans(part:Part, seamFlag:number,snap=(p:Vec3)=>p): Part {
  const points=part.vertices.map(v=>snap(v.p)), indices=part.indices;
  const incident=points.map(()=>[] as number[]);
  for (const [corner,index] of indices.entries()) incident[index].push(Math.floor(corner/3));
  const triangle=(id:number)=>indices.slice(id*3,id*3+3).map(i=>points[i]) as Triangle;
  const normal=([a,b,c]:Triangle)=>cross(sub(b,a),sub(c,a));
  for (let pass=0;pass<25;pass++) {
    const hits=interiorCrossings(points,indices);
    if (!hits.length) break;
    const vertices=new Set(hits.flatMap(pair=>pair.flatMap(i=>indices.slice(3*i,3*i+3))));
    let changes=0;
    for (const i of vertices) {
      const source=part.vertices[i];
      if (source.part&seamFlag||source.lipSide||source.p[0]===0) continue;
      const position=points[i], affected=new Set(incident[i]);
      const neighborhood=Array.from({length:indices.length/3},(_,id)=>id).filter(id=>{
        const [lo,hi]=bounds(triangle(id));
        return position.every((p,k)=>p>=lo[k]-.016&&p<=hi[k]+.016);
      });
      const normals=incident[i].map(id=>normal(triangle(id)));
      const cost=()=>{
        let count=0;
        for (const id of affected) {
          const tri=triangle(id),box=bounds(tri);
          for (const neighbor of neighborhood) {
            if (id===neighbor||affected.has(neighbor)&&neighbor<id) continue;
            const other=triangle(neighbor);
            if (overlaps(box,bounds(other))&&crossing(tri,other)) count++;
          }
        }
        return count;
      };
      let best=cost(), next=position;
      if (!best) continue;
      const axis=unit(normals.reduce(add)),u=unit(cross(axis,[0,1,0])),v=unit(cross(axis,u));
      for (const amount of [.00015,.00035,.0007,.0012]) {
        for (const direction of [axis,mul(axis,-1),u,mul(u,-1),v,mul(v,-1)]) {
          const p=snap(add(position,mul(direction,amount)));
          if (p[0]<=0||Math.hypot(...sub(source.p,p))>.0015) continue;
          points[i]=p;
          if (incident[i].some((id,j)=>dot(normals[j],normal(triangle(id)))<=.25*dot(normals[j],normals[j]))) continue;
          const score=cost();
          if (score<best) {best=score;next=p;}
        }
        if (!best) break;
      }
      points[i]=next;
      changes+=Number(next!==position);
    }
    if (!changes) break;
  }
  return {...part,vertices:part.vertices.map((v,i)=>points[i]===v.p?v:{...v,p:points[i]})};
}

/** Resolve angles lost to the final quantization or family sculpt. */
export function repairPackedAngles(part:Part,seamFlag:number,snap:(p:Vec3)=>Vec3, body=false, attachmentLimit=Infinity, movable?: (v:Vertex)=>boolean): Part {
  const vertices=part.vertices.slice(),incident=vertices.map(()=>[] as number[]);
  const {indices}=part;
  for (const [corner,index] of indices.entries()) incident[index].push(corner-corner%3);
  const face=(id:number)=>indices.slice(id,id+3).map(i=>vertices[i].p) as Triangle;
  const normal=([a,b,c]:Triangle)=>cross(sub(b,a),sub(c,a));
  const cost=(tri:Triangle, limit:number)=>{
    const edges=[sub(tri[1],tri[0]),sub(tri[2],tri[0]),sub(tri[2],tri[1])].map(e=>dot(e,e)).sort((a,b)=>a-b);
    const twiceArea=Math.hypot(...normal(tri));
    const violation=Math.max(0,edges[2]/(limit*twiceArea)-1,Math.sqrt(edges[1]*edges[2])*Math.sin(8.2*Math.PI/180)/twiceArea-1);
    return violation*violation;
  };
  for (let pass=0;pass<(Number.isFinite(attachmentLimit)?16:8);pass++) {
    let changes=0;
    for (let i=0;i<vertices.length;i++) {
      const v=vertices[i], rings=incident[i];
      if (v.part&seamFlag||v.lipSide||rings.length<2||movable&&!movable(v)) continue;
      const original=rings.map(face),prior=original.map(normal);
      const collar=[...new Set(rings.flatMap(r=>indices.slice(r,r+3)).filter(j=>vertices[j].part&seamFlag))];
      const edgeCost=(p:Vec3)=>collar.reduce((sum,j)=>sum+5*Math.max(0,Math.hypot(...sub(p,vertices[j].p))/attachmentLimit-1)**2,0);
      const margin=Number.isFinite(attachmentLimit)?.975:1;
      const limits=rings.map(i=>((vertices[indices[i]].part&255)===2 ? 8:12)*margin);
      let best=original.reduce((sum,tri,j)=>sum+cost(tri,limits[j]),edgeCost(v.p)),chosen=v.p;
      if (!best) continue;
      const n=unit(prior.reduce(add));
      const u=v.p[0]===0 ? unit(cross([1,0,0],n)) : unit(cross(Math.abs(n[1])<.9?[0,1,0]:[1,0,0],n));
      const vAxis=unit(cross(n,u));
      const diagonals=Number.isFinite(attachmentLimit)?[unit(add(u,vAxis)),unit(sub(u,vAxis))]:[];
      const axes=[u,vAxis,...diagonals];
      const directions=v.p[0]===0 ? [u,mul(u,-1)] : axes.flatMap(v=>[v,mul(v,-1)]);
      const moves=Number.isFinite(attachmentLimit)?[.00008,.00016,.00032,.00064,.00112,.00165]:
        body?[.00013,.00027,.00053,.00105]:[.00009,.00018,.00036];
      const travel=Number.isFinite(attachmentLimit)?1.8e-3:body?.0012:.0005;
      for (const step of moves) for (const direction of directions) {
        const p=snap(add(v.p,mul(direction,step)));
        if (p[0]*v.p[0]<0||Math.hypot(...sub(p,part.vertices[i].p))>travel) continue;
        const next=original.map(tri=>tri.map(q=>q===v.p ? p : q) as Triangle);
        if (next.some((tri,j)=>dot(normal(tri),prior[j])<.65*dot(prior[j],prior[j]))) continue;
        const score=next.reduce((sum,tri,j)=>sum+cost(tri,limits[j]),edgeCost(p));
        if (score<best) {best=score;chosen=p;}
      }
      if (chosen!==v.p) {vertices[i]={...v,p:chosen};changes++;}
    }
    if (!changes) break;
  }
  return {...part,vertices};
}
