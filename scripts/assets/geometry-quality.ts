import type { BufferGeometry } from 'three';
import { invariant } from './canonical.ts';
import { dot, type DrawRange, type Vec3 } from './pack-glb.ts';

const side = 512;
const pixelsPerMetre = 360;
const planes = [0, 1, 2] as const;

export function rangePoints(geometry: BufferGeometry, range: DrawRange) {
  const position = geometry.getAttribute('position'), uv = geometry.getAttribute('uv'), bend = geometry.getAttribute('_bend');
  const index = geometry.getIndex()!;
  const points = Array.from({ length: range[2] }, (_, i) => {
    const v = range[1] + i;
    return { p: [position.getX(v),position.getY(v),position.getZ(v)] as Vec3,
      u: uv.getX(v), v: uv.getY(v), slot: Math.round(bend.getW(v)*255) };
  });
  const triangles = Array.from({ length: range[4]/3 }, (_, i) => {
    const j = range[3] + i*3;
    return planes.map(c => index.getX(j+c)-range[1]);
  });
  return { points, triangles };
}

type Draw = ReturnType<typeof rangePoints>;
interface Coverage { pixels: Uint8Array; width: number }

export function measureBoughHandoffs(geometry: BufferGeometry, ranges: DrawRange[], atlas: Coverage) {
  const mask = new Uint8Array(side*side);
  const w = atlas.width / 4, h = atlas.width / 2;
  function alpha(slot: number, u: number, v: number) {
    if (slot >= 8) return true;
    const s = Math.max(0,Math.min(w-1,u*w-.5)), t = Math.max(0,Math.min(h-1,v*h-.5));
    const x = Math.floor(s), y = Math.floor(t), x2 = Math.min(w-1,x+1), y2 = Math.min(h-1,y+1);
    const offset = ((slot >> 2)*h*atlas.width+(slot&3)*w)*4+3;
    const a = atlas.pixels[offset+(y*atlas.width+x)*4], b = atlas.pixels[offset+(y*atlas.width+x2)*4];
    const c = atlas.pixels[offset+(y2*atlas.width+x)*4], d = atlas.pixels[offset+(y2*atlas.width+x2)*4];
    const f = s-x, g = t-y;
    return (a*(1-f)+b*f)*(1-g)+(c*(1-f)+d*f)*g >= 127.5;
  }
  function render(draw: Draw, right: Vec3, up: Vec3): [number,number] {
    mask.fill(0);
    const points = draw.points.map(point => ({ ...point,
      x: side/2+dot(point.p,right)*pixelsPerMetre,
      y: side/2-dot([point.p[0],point.p[1]-.5,point.p[2]],up)*pixelsPerMetre }));
    let raw = 0, cutout = 0;
    for (const [i,j,k] of draw.triangles) {
      const a = points[i], b = points[j], c = points[k];
      const dx = b.x-a.x, dy = b.y-a.y, sx = c.x-a.x, sy = c.y-a.y;
      const area = dx*sy-dy*sx;
      if (Math.abs(area)<1e-9) continue;
      const left = Math.max(0,Math.floor(Math.min(a.x,b.x,c.x)));
      const rightBound = Math.min(side-1,Math.ceil(Math.max(a.x,b.x,c.x)));
      const top = Math.max(0,Math.floor(Math.min(a.y,b.y,c.y)));
      const bottom = Math.min(side-1,Math.ceil(Math.max(a.y,b.y,c.y)));
      for (let y = top; y <= bottom; y++) for (let x = left; x <= rightBound; x++) {
        const pixel = y*side+x;
        if(mask[pixel]===2) continue;
        const bx=x+.5-a.x, by=y+.5-a.y;
        const u=(bx*sy-by*sx)/area, v=(dx*by-dy*bx)/area;
        if (u<0 || v<0 || u+v>1) continue;
        if (mask[pixel]===0) raw++;
        if (alpha(a.slot,a.u+u*(b.u-a.u)+v*(c.u-a.u),a.v+u*(b.v-a.v)+v*(c.v-a.v))) {
          cutout++;
          mask[pixel]=2;
        } else mask[pixel]=1;
      }
    }
    return [raw,cutout];
  }
  let maxRaw = 0, maxMasked = 0, comparisons = 0;
  const errors: string[] = [];
  for (let index = 0; index < ranges.length; index += 3) {
    const triple = ranges.slice(index,index+3).map(range => rangePoints(geometry,range));
    invariant(triple.length === 3, 'Incomplete crown LOD triple');
    for (let yaw = 0; yaw < 360; yaw += 10) for (const pitch of [-30,0,30]) {
      const a = yaw*Math.PI/180, b = pitch*Math.PI/180;
      const right: Vec3 = [Math.cos(a),0,-Math.sin(a)], up: Vec3 = [-Math.sin(a)*Math.sin(b),Math.cos(b),-Math.cos(a)*Math.sin(b)];
      const frames = triple.map(draw => render(draw,right,up));
      for (const [l,h] of [[0,1],[1,2]]) {
        const raw = Math.abs(frames[l][0]-frames[h][0])/Math.max(1,frames[l][0]);
        const masked = Math.abs(frames[l][1]-frames[h][1])/Math.max(1,frames[l][1]);
        maxRaw = Math.max(maxRaw, raw);
        maxMasked = Math.max(maxMasked, masked);
        comparisons++;
        if (Math.max(raw,masked) > .10) errors.push(`${ranges[index+l][0]}→L${h} yaw ${yaw} pitch ${pitch}: ` +
          `raw ${frames[l][0]}→${frames[h][0]} (${raw.toFixed(5)}), masked ${frames[l][1]}→${frames[h][1]} (${masked.toFixed(5)})`);
      }
    }
  }
  return { comparisons, maxRaw, maxMasked, errors };
}
