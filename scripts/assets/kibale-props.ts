import { invariant } from './canonical.ts';
import { blade, seeded, Shape, tau, tube } from './kibale-botany.ts';
import { add, clamp, dot, lerp, mix, mul, unit, type Vec3 } from './pack-glb.ts';

export const fruitColors = ['#e0582a', '#d94a2c', '#e97c2a', '#4d2350', '#e7ab35', '#7a5a38', '#eb9d2e', '#c9a13b', '#d99a35'];

const power = (x: number, exponent: number) => Math.sign(x) * Math.abs(x) ** exponent;
const ringsAt = (steps: number) => Array.from({ length: steps }, (_, i) => i / steps * tau);

function connect(shape: Shape, a: number[], b: number[]): void {
  invariant(a.length === b.length, 'Loft ring counts differ');
  for (let i = 0; i < a.length; i++) {
    const j = (i + 1) % a.length;
    const start = shape.indices.length;
    shape.quad(a[i], a[j], b[j], b[i]);
    if (j === 0) {
      for (const [ring, last] of [[a,a[i]], [b,b[i]]] as const) {
        const firstUV = shape.vertices[ring[0]].uv;
        const endUV = shape.vertices[last].uv;
        for (const axis of [0,1] as const) if (firstUV[axis] === 0 && endUV[axis] > .65) {
          const uv: [number,number] = [...firstUV];
          uv[axis] = 1;
          shape.seam(start,ring[0],uv);
        }
      }
    }
  }
}

function fan(shape: Shape, center: number, ring: number[], reverse: boolean): void {
  const start = shape.indices.length;
  for (let i = 0; i < ring.length; i++) {
    const j = (i + 1) % ring.length;
    if (reverse) shape.tri(center, ring[j], ring[i]);
    else shape.tri(center, ring[i], ring[j]);
  }
  shape.planar(start);
}

function clipMineral(shape: Shape, start: number, normal: Vec3, limit: number, lod: number, slot: number) {
  const triangles = shape.indices.splice(start);
  for (const corner of shape.charts.keys()) if (corner >= start) shape.charts.delete(corner);
  const distances = shape.vertices.map(v=>dot(v.p,normal)-limit);
  const intersections = new Map<string,number>(), boundary = new Map<number,number>();
  const cut = (a: number,b: number) => {
    const key=a<b?`${a}/${b}`:`${b}/${a}`;
    if (!intersections.has(key)) {
      const p=lerp(shape.vertices[a].p,shape.vertices[b].p,distances[a]/(distances[a]-distances[b]));
      intersections.set(key,shape.vertex(p,[.5+.4*p[0],.5+.4*p[1]],slot,0,0,0,.62));
    }
    return intersections.get(key)!;
  };
  for(let i=0;i<triangles.length;i+=3) {
    const face=triangles.slice(i,i+3), polygon:number[]=[], edge:number[]=[];
    for(let j=0;j<3;j++) {
      const a=face[j],b=face[(j+1)%3],inside=distances[a]<=0;
      if(inside) polygon.push(a);
      if(inside!==(distances[b]<=0)) {
        const v=cut(a,b);
        edge.push(v);
        polygon.push(v);
      }
    }
    if(edge.length===2) {
      const from=polygon.indexOf(edge[0]),to=polygon.indexOf(edge[1]);
      const [a,b]=(from+1)%polygon.length===to?edge:[edge[1],edge[0]];
      boundary.set(b,a);
    }
    for(let c=1;c<polygon.length-1;c++) shape.tri(polygon[0],polygon[c],polygon[c+1]);
  }
  invariant(boundary.size>=3,'Mineral plane did not cut a face');
  const first=boundary.keys().next().value!;
  const rim=[first];
  for(let v=boundary.get(first);v!==first;v=boundary.get(v!)) {
    invariant(v!==undefined&&rim.length<boundary.size,'Open mineral cut');
    rim.push(v);
  }
  invariant(rim.length===boundary.size,'Disconnected mineral cut');
  const center=mul(rim.reduce((sum,v)=>add(sum,shape.vertices[v].p),[0,0,0] as Vec3),1/rim.length);
  // The clipped face keeps a flat inner plane and a narrow, inset bevel.
  const bevel = lod === 2 ? 0 : .017;
  const inset=bevel ? rim.map(v=>{
    const p=add(lerp(shape.vertices[v].p,center,.13),mul(normal,-bevel));
    return shape.vertex(p,[.5+.4*p[0],.5+.4*p[1]],slot);
  }) : rim;
  if (bevel) connect(shape,rim,inset);
  fan(shape,shape.vertex(add(center,mul(normal,-bevel)),[.5,.5],slot),inset,false);
  const used=new Set(shape.indices);
  const remap=new Map<number,number>();
  const vertices=shape.vertices.filter((_,i)=>{
    if(!used.has(i)) return false;
    remap.set(i,remap.size);
    return true;
  });
  shape.vertices.splice(0,shape.vertices.length,...vertices);
  for(let i=0;i<shape.indices.length;i++) shape.indices[i]=remap.get(shape.indices[i])!;
}

function mineral(shape: Shape, variant: number, lod: number, ford: boolean, slot: number): void {
  const sides = ford ? 8 : 10;
  const parameters = ringsAt(sides);
  const rng = seeded(ford ? 'ford-stone' : 'boulder', variant, 'surface');
  const phases = [rng() * tau, rng() * tau];
  const width = ford ? 1 : [1, 0.83, 0.94, 0.92, 0.46, 0.88][variant];
  const exponent = ford ? [0.35, 0.39, 0.43, 0.47, 0.51, 0.55][variant] : [0.61, 0.70, 0.35, 0.77, 0.59, 0.94][variant];
  const tilt = ford ? Math.tan([0, 3, -5, 7, -9, 12][variant] * Math.PI / 180) : [0.06, 0.32, 0.01, 0.05, 0.02, -0.11][variant];
  const top = ford ? 0.79 : [0.54, 0.72, 0.87, 0.61, 0.48, 0.94][variant];
  const patch = (x: number, z: number) => top + tilt * x + (!ford && variant === 3 ? 0.22 * Math.abs(z) : 0);
  const ring = (height: number, span: number, topRing = false) => parameters.map((angle, i) => {
    const noise = ford ? 1 : 1 + 0.055 * Math.sin(3 * angle + phases[0]) + 0.035 * Math.cos(5 * angle + phases[1]);
    let x = span * power(Math.cos(angle), exponent) * noise;
    let z = span * power(Math.sin(angle), exponent) * width * noise;
    let y = topRing ? patch(x, z) : height + (ford ? 0.03 : 0.085) * Math.cos(3 * angle + phases[0]);
    if (!topRing) {
      const bevel = Math.max(0, 1 - 4 * Math.abs(y + .1));
      if (!ford && variant === 0) y = Math.min(y, .48 - .06 * (1 + Math.cos(19 * z)));
      if (!ford && variant === 2) {
        const excess = Math.max(0, Math.abs(x)+Math.abs(z)-1.10);
        x -= .48 * excess * Math.sign(x);
        z -= .52 * excess * Math.sign(z);
      }
      if (!ford && variant === 3) y -= .14 * Math.exp(-25*z*z) * bevel;
      if (!ford && variant === 5) {
        const pit = .08 * Math.max(0, Math.cos(angle*9+height*11)) ** 4;
        x *= 1-pit;
        z *= 1-pit;
      }
      const scale = Math.max(1, Math.hypot(x,z) / (ford ? 1.09 : .999999));
      x /= scale;
      z /= scale;
    }
    return shape.vertex([x, y, z], [i / sides, topRing ? 0 : (0.5 - height * 0.3)], slot, 0, 0, 0, mix(0.55, 1, clamp(y + 0.15)));
  });
  let previous = ring(0, ford ? 0.64 : 0.66, true);
  fan(shape, shape.vertex([0, patch(0, 0), 0], [0.5, 0], slot), previous, true);
  shape.supportTriangles = sides;
  const profile: [number, number][] = lod === 0
    ? [[top * 0.71, 0.88], [top * 0.21, 0.99], [-0.24, 0.9], [-0.56, 0.70]]
    : lod === 1 ? [[top * 0.22, 0.99], [-0.49, 0.79]] : [[-0.21, 0.91]];
  for (const [height, span] of profile) {
    const next = ring(height, span);
    connect(shape, previous, next);
    previous = next;
  }
  fan(shape, shape.vertex([0, -0.76, 0], [0.5, 1], slot, 0, 0, 0, 0.55), previous, false);
  if (!ford) {
    const raw: Vec3[] = [[.08,-1,.14],[Math.tan(Math.PI*32/180),-1,0],[.75,-1,.75],
      [-.45,-1,.36],[-.71,-1,.36],[.32,-1,-.58]];
    clipMineral(shape,3*shape.supportTriangles,unit(raw[variant]),[.62,.44,.56,.59,.56,.54][variant],lod,slot);
  }
}

function log(shape: Shape, variant: number, lod: number, slot: number): void {
  const through = variant === 5;
  const phase = seeded('nurse-log', variant, 'spine')() * tau;
  // A fixed ridge and diagonals form the support surface for all three LODs.
  const rails = [-0.34, 0, 0.34];
  const top = (x: number, z: number) => (z === 0 ? 0.98 : 0.92) +
    (through ? 0 : 0.017 * Math.sin(x * tau + phase));
  const xs = [-0.5, -0.25, 0, 0.25, 0.5];
  const patch = xs.map(x => rails.map(z => shape.vertex([x, top(x, z), z],
    [x + 0.5, 0.25 + z * 0.5], slot)));
  for (let i = 0; i < patch.length - 1; i++) {
    for (let j = 0; j < rails.length - 1; j++) shape.quad(patch[i][j], patch[i][j + 1], patch[i + 1][j + 1], patch[i + 1][j]);
  }
  shape.supportTriangles = shape.indices.length / 3;
  const sides = [14, 7, 4][lod];
  const shoulder = Math.asin(0.34 / 0.98);
  const rings = xs.map((x, row) => {
    const ring = [patch[row][2]];
    for (let i = 1; i < sides; i++) {
      const t = i / sides;
      const angle = mix(shoulder, tau - shoulder, t);
      const roughness = 0.973 + 0.027 * Math.sin(variant + angle * 7 + x * 12);
      const y = Math.cos(angle) * roughness;
      const z = Math.sin(angle) * roughness;
      ring.push(shape.vertex([x, y, z], [x + 0.5, t], slot, 0, 0, 0, mix(0.54, 1, clamp(y + 0.4))));
    }
    ring.push(patch[row][0], patch[row][1]);
    return ring;
  });
  for (let i = 0; i < rings.length - 1; i++) {
    const first = rings[i], last = rings[i+1];
    if (lod > 0) {
      for (let j = 0; j < sides; j++) shape.quad(first[j],first[j+1],last[j+1],last[j]);
      continue;
    }
    const mid = first.slice(1,sides).map((index,j) => {
      const [ax,ay,az] = shape.vertices[index].p;
      const [bx,by,bz] = shape.vertices[last[j+1]].p;
      const wrinkle = .015*Math.sin((j+1)*1.5+i*.65);
      return shape.vertex([(ax+bx)/2,(ay+by)/2+wrinkle,(az+bz)/2],[.5+(ax+bx)/2,(j+1)/sides],slot);
    });
    shape.tri(first[0],first[1],mid[0]);
    shape.tri(first[0],mid[0],last[0]);
    shape.tri(last[0],mid[0],last[1]);
    for (let j=1;j<sides-1;j++) {
      shape.quad(first[j],first[j+1],mid[j],mid[j-1]);
      shape.quad(mid[j-1],mid[j],last[j+1],last[j]);
    }
    shape.tri(first[sides-1],first[sides],mid.at(-1)!);
    shape.tri(mid.at(-1)!,first[sides],last[sides]);
    shape.tri(mid.at(-1)!,last[sides],last[sides-1]);
  }
  const openings: number[][] = [];
  for (const end of [0, rings.length - 1]) {
    const ring = rings[end];
    const inset = ring.map((index, i) => {
      const [x, y, z] = shape.vertices[index].p;
      const radius = 0.47 + 0.065 * (variant % 4);
      return shape.vertex([x + (end === 0 ? 0.07 : -0.07), y * radius, z * radius],
        through ? [end === 0 ? 0 : 1, i / ring.length] : [0.5 + z * 0.3, 0.5 + y * 0.3], slot, 0, 0, 0, 0.47);
    });
    if (end === 0) connect(shape, inset, ring);
    else connect(shape, ring, inset);
    if (through) openings.push(inset);
    else fan(shape, shape.vertex([xs[end] * 0.61, -0.04, 0], [0.5, 0.5], slot, 0, 0, 0, 0.35), inset, end === 0);
  }
  if (through) connect(shape, openings[1], openings[0]);
  if (lod === 0 && variant !== 5) {
    const count = 3 + variant;
    for (let i = 0; i < count; i++) {
      const x = mix(-.38,.38,i/(count-1)), sign = i%2 === 0 ? 1 : -1;
      const y = mix(-.27, .13, ((i*7+variant)%11)/11);
      const rim = Array.from({length:7},(_,j) => {
        const a = mix(-Math.PI/3,Math.PI/3,j/6);
        return [x+Math.sin(a)*.057,y-.042*(Math.sin(a)**2),sign*(.78+.19*Math.cos(a))] as Vec3;
      });
      const inner = shape.vertex([x,y,.76*sign],[.5,.5],slot);
      const upper = rim.map((p,j)=>shape.vertex(p,[j/6,0],slot));
      const lower = rim.map(([x,y,z],j)=>shape.vertex([x,y-.038,z-.021*sign],[j/6,1],slot));
      const back = shape.vertex([x,y-.048,.76*sign],[.5,.5],slot);
      for (let j=0;j<upper.length-1;j++) {
        shape.tri(inner,upper[j],upper[j+1]);
        shape.tri(back,lower[j+1],lower[j]);
        shape.quad(upper[j+1],upper[j],lower[j],lower[j+1]);
      }
      shape.quad(lower[0],upper[0],inner,back);
      shape.quad(upper.at(-1)!,lower.at(-1)!,back,inner);
    }
    for (const sign of [-1,1]) tube(shape,{path:t=>[mix(-.34,.33,t),.54+.031*Math.sin(t*9+phase),sign*.77],
      radius:t=>.032+.013*Math.sin(Math.PI*t),sides:5,steps:8,slot,squash:.42});
  }
  for (const vertex of shape.vertices.slice(patch.flat().length)) {
    const radius = Math.max(1,Math.hypot(vertex.p[1],vertex.p[2])/.999999);
    vertex.p[1]/=radius;
    vertex.p[2]/=radius;
  }
}

function plank(shape: Shape, variant: number, lod: number, slot: number): void {
  const segments = variant === 1 ? [10,3,0][lod] : [10,4,1][lod];
  const points = lod === 2 ? 4 : lod === 1 ? 6 : 8;
  const rings = Array.from({ length: segments + 1 }, (_, i) => {
    const t = (segments ? i/segments : 0) * (variant === 1 ? .69 : 1);
    const heel = variant === 2 ? .29 * Math.exp(-t*11) : 0;
    const crest = 0.08 + (1 - t) ** 1.6 + heel;
    const bend = (variant === 0 ? .035 : .118) * Math.sin(Math.PI * t) * Math.sin(tau * t + 0.8);
    return ringsAt(points).map((theta, j) => shape.vertex([t, -0.11 + crest * (0.5 + 0.5 * Math.cos(theta)),
      bend + mix(0.095, 0.016, t) * Math.sin(theta) * (1 + 0.11 * Math.cos(theta * 3 + t * 7))],
    [t, j / points], slot));
  });
  for (let i = 0; i < segments; i++) connect(shape, rings[i], rings[i + 1]);
  fan(shape, shape.vertex([0, 0.36, 0], [0, 0.5], slot), rings[0], true);
  if (variant !== 1) {
    fan(shape, shape.vertex([1, -0.07, 0], [1, 0.5], slot), rings[segments], false);
    return;
  }
  const rim = rings[segments], half = points/2;
  const tips = [-1,1].map(side=>shape.vertex([1,-.075,side*.062],[1,(side+1)/2],slot));
  for(let j=0;j<points;j++) shape.tri(rim[j],rim[(j+1)%points],tips[j<half?1:0]);
  const valley=shape.vertex([.78,-.087,0],[.78,.5],slot);
  shape.tri(rim[0],tips[1],valley);
  shape.tri(tips[1],rim[half],valley);
  shape.tri(rim[half],tips[0],valley);
  shape.tri(tips[0],rim[0],valley);
}

function vine(shape: Shape, variant: number, lod: number, slot: number): void {
  const count = lod === 2 ? 1 : variant + 1;
  const strands = Array.from({ length: count }, (_, i) => (t: number): Vec3 => {
    const length = 3 + variant * 3;
    // Arc length of the neutral curve in world metres.
    let arc = 0;
    for (let step = 0; step < 12; step++) {
      const s = t * (step+.5)/12;
      const tangent = .12 * (Math.sin(Math.PI*s) + Math.PI*s*Math.cos(Math.PI*s));
      arc += Math.hypot(length,tangent)*t/12;
    }
    const angle = .5 * arc * tau + i / count * tau;
    const wrap = count > 1 ? mix(0.009, 0.035, t) : 0;
    return [0.12 * t * Math.sin(Math.PI * t) + wrap * Math.cos(angle), -t, wrap * Math.sin(angle)];
  });
  for (const path of strands) tube(shape, { path, radius: t => mix(lod === 2 ? 0.029 : 0.022, 0.008, t),
    sides: lod === 2 ? 3 : variant === 2 ? 5 : 6, steps: lod === 0 ? [18, 16, 14][variant] : lod === 1 ? 3 : 4,
    slot, bends: true });
}

function fruit(shape: Shape, center: Vec3, dimensions: Vec3, variant: number, lod: number, slot: number,
  cluster = false): void {
  const sides = cluster ? 4 : [4, 3, 4][lod];
  const sweeps = cluster ? 4 : [2, 1, 1][lod];
  const tipIndent = [.20,.06,.15,.04,.16,.12,.08,.06,.09][variant];
  const profiles = [.99,1.11,.83,.88,1.01,.81,.92,1.05,.97];
  let previous: number[] | undefined;
  for (let i = 1; i <= sweeps; i++) {
    const t = i / (sweeps + 1);
    const reach = Math.sin(Math.PI * t) ** profiles[variant] * (variant === 1 ? 1.30 - 0.60 * t : 1);
    const ring = ringsAt(sides).map((angle, j) => {
      const seam = variant === 5 ? 1 - .14 * Math.exp(-32 * Math.sin(angle)**2) : 1;
      const ribs = seam * (1 + (variant === 4 || variant === 5 ? 0.12 : 0.035) * Math.cos(angle * (variant === 4 ? 5 : 4)));
      return shape.vertex(add(center, [dimensions[0] * reach * Math.cos(angle) * ribs,
        dimensions[1] * -Math.cos(Math.PI * t), dimensions[2] * reach * Math.sin(angle) * ribs]), [j / sides, 1 - t], slot);
    });
    if (previous) connect(shape, ring, previous);
    else fan(shape, shape.vertex(add(center, [0, -dimensions[1], 0]), [0.5, 1], slot), ring, false);
    previous = ring;
  }
  invariant(previous, 'Fruit requires a ring');
  fan(shape, shape.vertex(add(center, [0, dimensions[1] * (1-tipIndent), 0]), [0.5, 0], slot), previous, true);
}

function weatheredLeaf(shape: Shape, length: number, variant: number, slot: number) {
  const width=length*.46;
  if(variant===3) {
    const root=shape.vertex([-length/2,0,0],[.5,1],slot), tip=shape.vertex([length/2,.032,0],[.5,0],slot);
    const rows=[.33,.66].map(t=>Array.from({length:5},(_,i)=>{
      const a=mix(-2.1,2.1,i/4)+.52*t, r=width*.43;
      return shape.vertex([(t-.5)*length,.028*t+r*(1-Math.cos(a)),r*Math.sin(a)],[i/4,1-t],slot);
    }));
    for(let i=0;i<4;i++) {
      shape.tri(root,rows[0][i+1],rows[0][i]);
      shape.quad(rows[0][i],rows[0][i+1],rows[1][i+1],rows[1][i]);
      shape.tri(rows[1][i],rows[1][i+1],tip);
    }
    return;
  }
  const stations=[0,.20,.42,.65,.84,1];
  const ribs=stations.map((t,i)=>{
    const x=(t-.5)*length, y=.019*Math.sin(Math.PI*t)+.02*t;
    return [-1,1].map(side=>shape.vertex([x,y,side*width*(variant===4?.025:.055)],[.5+side*.024,1-i/5],slot));
  });
  for(let i=0;i<5;i++) {
    shape.quad(ribs[i][0],ribs[i][1],ribs[i+1][1],ribs[i+1][0]);
    for(const side of [-1,1]) {
      if(i===4||variant===2&&side===1&&(i===1||i===3)) continue;
      const t=stations[i+1], z=side*width*.5*Math.sin(Math.PI*t), j=(side+1)/2;
      const outer=shape.vertex([(t-.42)*length,.027*t-.03*Math.abs(z),z],[j,1-t],slot);
      if(side<0) shape.tri(ribs[i][j],ribs[i+1][j],outer);
      else shape.tri(ribs[i+1][j],ribs[i][j],outer);
    }
  }
}

export function prop(shape: Shape, id: string, variant: number, lod: number, slot: number): [Vec3, number] {
  switch (id) {
    case 'plank':
      plank(shape, variant, lod, slot);
      return [[0.90 + variant * 0.65, 1.25 + variant * 0.50, 1], 0];
    case 'liana':
      vine(shape, variant, lod, slot);
      return [[1, 3 + variant * 3, 1], 0.29];
    case 'nurse-log':
      log(shape, variant, lod, slot);
      return [[4 + variant * 1.55, 0.36, 0.36], 0];
    case 'boulder':
    case 'ford-stone':
      mineral(shape, variant, lod, id === 'ford-stone', slot);
      return id === 'ford-stone' ? [[0.564, 0.2115, 0.47], 0] : [[0.50 + variant * 0.16, 0.50 + variant * 0.16, 0.50 + variant * 0.16], 0];
    case 'nest': {
      const strands = [6 + variant, 3, 2][lod], rng = seeded(id, variant, 'spine');
      for (let i = 0; i < strands; i++) {
        const phase = i * 2.399963 + .35*rng(), rise = i/(strands-1), steps = [7,3,3][lod];
        const radius = mix(.19,.54,rise);
        const path = (t: number): Vec3 => {
          const a=phase+t*(2.04+.56*rise);
          const r=radius+.019*Math.sin(a*5+i);
          const height=.042+.225*rise**2+.017*Math.sin(a*5)+(i%2?.012:-.012)*Math.sin(Math.PI*t);
          return [r*Math.cos(a),height,r*.82*Math.sin(a)];
        };
        if (lod === 0) {
          tube(shape,{path, radius:t=>.017+.007*Math.sin(Math.PI*t),sides:4,steps,slot});
          continue;
        }
        const edge = Array.from({length:steps+1},(_,j)=>{
          const t=j/steps, a=phase+t*(2.04+.56*rise),[x,height,z]=path(t);
          return [-1,1].map(side=>shape.vertex([x+.014*side*Math.cos(a),height+side*.019,
            z+.014*side*.82*Math.sin(a)],[t,(side+1)/2],slot));
        });
        for (let j=0;j<steps;j++) shape.quad(edge[j][0],edge[j][1],edge[j+1][1],edge[j+1][0]);
      }
      if (lod < 2) {
        const ribs = lod === 0 ? 7 : 3;
        const leaves = lod === 0 ? 12 + 4 * variant : 4;
        for (let i=0;i<ribs;i++) {
          const a=tau*i/ribs, x=Math.cos(a), z=Math.sin(a);
          blade(shape,{root:[0,.032,0],along:[x,.43,z],crosswise:[-z,0,x],length:.51,width:.031,
            fold:.31,bow:-.10,twist:.1,joints:1,slot,arc:0,rigid:true,ribbon:true});
        }
        for (let i = 0; i < leaves; i++) {
          const a = tau * (i+.28) / leaves;
          const reach = .1+rng()*.17;
          blade(shape,{root:[reach*Math.cos(a),.07,reach*Math.sin(a)],along:[Math.cos(a),.26,Math.sin(a)],
            crosswise:[-Math.sin(a),0,Math.cos(a)],length:.18+rng()*.08,width:.10,fold:.3,bow:.10,twist:.15,
            joints:1,slot:7,arc:0,rigid:true,ribbon:true});
        }
      }
      return [[1, 1, 1], 0];
    }
    case 'fruit-cluster': {
      const rng = seeded(id, variant, 'spine');
      const count = [3, 1, 1][lod];
      if (lod < 2) {
        const tip=shape.vertex([0,0,0],[.5,0],9), a=shape.vertex([-.004,-.14,-.002],[0,1],9);
        const b=shape.vertex([.004,-.14,-.002],[1,1],9), c=shape.vertex([0,-.14,.004],[.5,.9],9);
        shape.tri(tip,a,c);shape.tri(tip,c,b);shape.tri(tip,b,a);shape.tri(a,b,c);
      }
      for (let i = 0; i < count; i++) {
        const t = (i + 0.7) / count;
        const a = i * 2.4;
        const spread = lod === 2 ? 0 : mix(0.054, 0.016, t);
        fruit(shape, [spread * Math.cos(a), -0.04 - 0.11 * t, spread * Math.sin(a)],
          [mix(0.025, 0.037, rng()), lod === 2 ? 0.074 : mix(0.024, 0.052, rng()), mix(0.025, 0.039, rng())],
          variant, lod === 0 ? 1 : 2, slot, lod === 0);
      }
      return [[1, 1, 1], 0];
    }
    case 'fallen-fruit': {
      const r = mix(0.013, 0.039, variant / 8);
      fruit(shape, [0, 0, 0], [r, r * (variant === 5 ? 1.8 : 1.13), r * 0.84], variant, lod, slot);
      return [[1, 1, 1], 0];
    }
    case 'twig': {
      const r = 0.095 + variant * 0.06;
      if (lod === 2) {
        const a = shape.vertex([-r / 2, 0.003, 0], [0, 1], slot);
        const b = shape.vertex([r / 2, 0, 0], [1, 1], slot);
        const c = shape.vertex([-r / 2, 0, 0.003], [0, 0], slot);
        const d = shape.vertex([0, -0.003, -0.003], [0.5, 0.5], slot);
        shape.tri(a, b, c);
        shape.tri(a, d, b);
        shape.tri(a, c, d);
        shape.tri(b, d, c);
      } else {
        const path = (t: number): Vec3 => [r * (t - 0.5), 0.018 * Math.sin(Math.PI * t), t * variant * 0.006];
        const forked = lod === 0 && variant > 0;
        tube(shape, { path, sides: 3, steps: forked ? 2 : 1, radius: t => mix(0.009, 0.003, t), slot });
        if (forked) tube(shape, { path: t => add(path(.5),[r*t*.25,t*.030,t*r*.30]),
          sides: 3, steps: 1, radius: t => mix(0.006, 0.002, t), slot });
      }
      return [[1, 1, 1], 0];
    }
    case 'pod': {
      const length=.034+variant*.013, steps=[4,2,2][lod], sections=lod===0?4:lod===1?3:2;
      for (const sign of [-1,1]) {
        const root=shape.vertex([-length,-.002,0],[0,.5],slot);
        const end=shape.vertex([length,.002,0],[1,.5],slot);
        let last:number[]=[];
        for(let i=1;i<steps;i++) {
          const t=i/steps, swell=Math.sin(Math.PI*t);
          const ring=Array.from({length:sections},(_,j)=>{
            const u=j/(sections-1), a=Math.PI*u;
            return shape.vertex([mix(-length,length,t),swell*(.014*Math.cos(a)+variant*.0015),
              sign*swell*(.004+variant*.002+.014*Math.sin(a))],[t,u],slot);
          });
          for(let j=0;j<sections-1;j++) {
            if(last.length) shape.quad(last[j+1],last[j],ring[j],ring[j+1]);
            else shape.tri(root,ring[j],ring[j+1]);
          }
          last=ring;
        }
        for(let j=0;j<sections-1;j++) shape.tri(last[j+1],last[j],end);
      }
      return [[1, 1, 1], 0];
    }
    case 'cast-leaf': {
      const length = 0.075 + variant * 0.048;
      if (lod === 0 && variant >= 2) {
        weatheredLeaf(shape,length,variant,slot);
        return [[1,1,1],0];
      }
      blade(shape, { root: [-length / 2, 0, 0], along: [1, 0.1 + 0.025 * variant, 0],
        crosswise: [0, 0, -1], length, width: length * (0.38 + 0.028 * variant),
        fold: 0.20 + variant * 0.105, bow: 0.10 + variant * 0.05, twist: 0.10 * variant,
        joints: [3, 2, 1][lod], slot, arc: 0, rigid: true,
        shapeEdge: (t,side) => variant === 2 && side > 0 ? .55 + .40 * Math.sin(t * 16) ** 2 :
          variant === 3 ? .66 + .32 * t : variant === 4 ? .15 + .58 * Math.sin(t * 12) ** 2 : 1 });
      for (const vertex of shape.vertices) {
        vertex.arc = 0;
        vertex.flutter = 0;
      }
      return [[1, 1, 1], 0];
    }
    case 'pebble': {
      const radius = 0.010 + variant * 0.008;
      fruit(shape, [0, 0, 0], [radius, radius * 0.64, radius * 0.82], variant, 2, slot);
      return [[1, 1, 1], 0];
    }
    default:
      throw new Error(`Unknown mesh recipe ${id}`);
  }
}
