import * as T from 'three/webgpu';
import {
  Fn, If, Loop, attribute, cameraPosition, cameraViewMatrix, dFdx, dFdy, diffuseColor, float, int as TSLInt,
  instanceIndex, ivec2, mat4, mix, modelWorldMatrix, modelWorldMatrixInverse, roughness, select, storage,
  normalWorldGeometry, positionLocal, positionGeometry, positionWorld, positionView, positionViewDirection, cameraProjectionMatrix, smoothstep,
  texture, textureLoad, uint, uniform, uniformArray, uv, varying, varyingProperty, vec2, vec3, vec4, vertexIndex, wgslFn,
} from 'three/tsl';
import {
  GROUND_HALF, HEIGHT_HALF, LITTER_TILE, WATER_LEVEL, Owner, surfaceOptions,
  type SharedUniforms, type PatchOptions,
} from '../env/shared';
import { SWEEP_WIDTH, sweepDescriptor, type SweepDescriptor } from '../env/vegetation';
import { CLUSTER_RADIUS } from '../env/fruit';
import { runSteps } from '../env/field';
import { casterSources } from '../env/cells';
import type { EnvWindow } from '../env/field-env';
import type { LightBridge } from './env-passes';
import { multiBounceNode, octDecodeNode, specularOcclusionNode } from './gtao-compute';
import { tslSafeSurfaceNormal, tslSpecularAA } from './tsl-specular-aa';
import { canopyNodes } from './tsl-overview';

export type V3 = T.Node<'vec3'>;
export type V2 = T.Node<'vec2'>;
export type F = T.Node<'float'>;
export type SceneOutputs = (o: { previousWorldPosition?: V3; reactive?: F | number }) => T.Node;
export interface EnvLightContext {
  readonly bridge: LightBridge;
  cloud(p: V3): F;
  smooth(): boolean;
  readonly shReady: F;
}
export function scalar(u: { value: number }) {
  return uniform(u.value).onRenderUpdate(() => u.value);
}

// Two immutable-at-draw rows. Slots 0..23 bends, 24..31 feeding trees, 32..39
// sight capsules, 40..47 frame state, 48..63 territory. Advance only on finish.
export class EnvHistory {
  light?: EnvLightContext;
  strategy?: {
    sky: V3; floor: V3; flash: V3; reflection: F;
    visibility(p: V3, normal: V3): F;
  };
  readonly data = new Float32Array(64 * 2 * 4);
  readonly map = new T.DataTexture(this.data, 64, 2, T.RGBAFormat, T.FloatType);
  /** Fragment-stage territory uniform copy (header + 8 troops + 8 colours, 0 texture slots). */
  readonly territoryData = Array.from({ length: 17 }, () => new T.Vector4());
  readonly territory = uniformArray(this.territoryData, 'vec4');
  readonly vp = uniform(new T.Matrix4());
  readonly previousVP = uniform(new T.Matrix4());
  private fresh = true;

  upload(u: SharedUniforms, vp: T.Matrix4, reset: boolean) {
    const d = this.data;
    for (let i = 0; i < 24; i++) u.uBend.value[i].toArray(d, i * 4);
    for (let i = 0; i < 8; i++) {
      u.uFeed.value[i].toArray(d, 96 + 4*i);
      u.uKeep.value[i].toArray(d, 128 + 4*i);
      u.uTroops.value[i].toArray(d, 192 + 4*i);
      u.uTroopColors.value[i].toArray(d, 224 + 4*i);
      this.territoryData[1 + i].copy(u.uTroops.value[i]);
      const c = u.uTroopColors.value[i];
      this.territoryData[9 + i].set(c.r, c.g, c.b, 0);
    }
    u.uWindDir.value.toArray(d, 160);
    d[162] = u.uWind.value; d[163] = u.uTime.value;
    d[164] = u.uBendCount.value; d[165] = u.uFeedCount.value;
    d[166] = u.uKeepN.value; d[167] = u.uKeepMargin.value;
    u.uKeepView.value.toArray(d, 168);
    u.uCutCam.value.toArray(d, 172); d[175] = u.uNearR.value;
    u.uLens.value.toArray(d, 176); u.uLensK.value.toArray(d, 180);
    u.uNear.value.toArray(d, 184);
    d[188] = u.uTroopCount.value; d[189] = u.uTerritoryOn.value; d[190] = u.uTerritoryTime.value;
    this.territoryData[0].set(u.uTroopCount.value, u.uTerritoryOn.value, u.uTerritoryTime.value, 0);
    this.vp.value.copy(vp);
    if (reset || this.fresh) this.advance();
    this.map.needsUpdate = true;
  }
  advance() {
    this.previousVP.value.copy(this.vp.value);
    this.data.copyWithin(256,0,256);
    this.fresh = false;
  }
  dispose() { this.map.dispose(); }
}

// The zero position attribute is deliberate. Decode the two texels from the
// original index (sparse or full), then replace Three's transformed placeholder.
export function sweepNode(desc: SweepDescriptor, matrix: T.Node<'mat4'>, coord: V2, normal: V3) {
  return Fn(() => {
    const k = uint(attribute('aCrown','float')).add(vertexIndex);
    const q = ivec2(TSLInt(k.mod(uint(SWEEP_WIDTH)).mul(uint(2))), TSLInt(k.div(uint(SWEEP_WIDTH))));
    const p = textureLoad(desc.texture, q).toVar(), n = textureLoad(desc.texture, q.add(ivec2(1,0))).toVar();
    coord.assign(vec2(p.w,n.w));
    // Cofactors implement inverse transpose, including non-uniform scales.
    const x = matrix.mul(vec4(1,0,0,0)).xyz, y = matrix.mul(vec4(0,1,0,0)).xyz, z = matrix.mul(vec4(0,0,1,0)).xyz;
    const axis = y.cross(z);
    normal.assign(axis.mul(n.x).add(z.cross(x).mul(n.y)).add(x.cross(y).mul(n.z))
      .mul(axis.dot(x).sign()).normalize());
    return matrix.mul(vec4(p.xyz,1)).xyz;
  })();
}

function instanceTransform(mesh: T.InstancedMesh) {
  const a = mesh.instanceMatrix;
  // r186 storage() promotes the original attribute in place. Three's instance()
  // then reads this same buffer for position and normal, including in shadow
  // passes. Cell repacks still dirty the original attribute and its ranges.
  return storage(a, 'mat4', Math.max(1,a.count)).toReadOnly().element(instanceIndex);
}

// Keep the Wave 3 placement dependencies with the deformation code.
import { vegetationTier } from '../env/vegetation';
import { treeWindOffset, windAtTrunk } from './impostors';
import { tslGrassBend } from './tsl-wind-bend';

const deform = wgslFn(`
fn envDeform(rows: texture_2d<f32>, p: vec3f, seed: vec2f, flex: f32, gust: f32,
             bendK: f32, slot: f32, part: f32, row: i32) -> vec3f {
  let state = textureLoad(rows,vec2i(40,row),0);
  let counts = textureLoad(rows,vec2i(41,row),0);
  let w = state.z;
  let t = state.w;
  let dir = vec3f(state.x,0,state.y);
  let ph = dot(seed,vec2f(.071,.053));
  let bend = (.35+.65*sin(t*(.45+w*.35)+ph))*gust*w*w*.55*bendK;
  let lp = fract(sin(dot(floor(seed*1.7),vec2f(12.9898,78.233)))*43758.5453)*6.2831;
  let sway = sin(t*(1.1+w*.9)+lp)*.6+sin(t*2.3+lp*1.7)*.25;
  let flutter = sin(t*(6.+w*5.)+dot(p,vec3f(2.1,1.7,2.3)));
  var v = p+dir*bend+(dir*.7+vec3f(-state.y,0,state.x)*.3)*sway*(.05+.2*w*w)*gust*flex
          +vec3f(.6,.35,-.5)*flutter*(.012+w*.035)*flex;
  if(slot>=0.) {
    for(var i=0;i<min(8,i32(counts.y));i++) {
      let f=textureLoad(rows,vec2i(24+i,row),0);
      if(f.z==slot) {
        let a=.06*f.w*(1.-smoothstep(0.,2.5,distance(seed,f.xy)));
        let phase=dot(seed,vec2f(.71,.53));
        v+=a*vec3f(.8*sin(13.*t+phase),0,.6*sin(17.*t+phase));
        break;
      }
    }
  }
  if(part>0.) {
    for(var i=0;i<min(24,i32(counts.x));i++) {
      let b=textureLoad(rows,vec2i(i,row),0);
      let d=v.xz-b.xy;
      let r=length(d);
      let away=select(vec2f(0,1),d/max(r,.001),r>.001);
      v+=vec3f(away.x,-.35,away.y)*(1.-smoothstep(.4*b.z,b.z,r))*b.z*.45*min(1.,2.*flex);
    }
  }
  return v;
}`);

const thin = wgslFn(`
fn envThin(rows: texture_2d<f32>, c: vec3f, r: f32, h: f32, kind: f32,
           fade: f32, clip: vec4f, farLimit: f32, row: i32) -> f32 {
  let params=textureLoad(rows,vec2i(41,row),0);
  let view=textureLoad(rows,vec2i(42,row),0);
  let cam=textureLoad(rows,vec2i(43,row),0);
  let lens=textureLoad(rows,vec2i(44,row),0);
  let lk=textureLoad(rows,vec2i(45,row),0);
  let ortho=view.w>.5;
  if (ortho && kind==1. && params.z<.5 && cam.w==0. && lens.w==0.) { return 1.; }
  let dl=length((clip.xy/max(clip.w,.0001)-lens.xy)*vec2f(lk.x,1))/max(lens.z,.0001);
  let hole=(1.-smoothstep(.75,1.,dl))*smoothstep(lk.y-1.,lk.y+1.5,c.y)*lens.w;
  if(kind==2.) { return 1.-smoothstep(.1,.8,max(fade,hole)); }
  let dc=distance(cam.xyz,c);
  var f=0.;
  if(cam.w>0.) {
    f=1.-smoothstep(cam.w,cam.w+1.2,distance(c+vec3f(0,h*.5,0),cam.xyz)-r);
  }
  if(kind==0. && !ortho && farLimit>0.) { f=max(f,smoothstep(farLimit-8.,farLimit,dc)); }
  var cap=0.;
  for(var i=0;i<min(8,i32(params.z));i++) {
    let t=textureLoad(rows,vec2i(32+i,row),0);
    let ct=t.xyz-cam.xyz;
    let l2=max(dot(ct,ct),.0001);
    let l=sqrt(l2);
    if(kind==1.) {
      let u=select(ct/l,view.xyz,ortho);
      let d=select(l,dot(ct,u),ortho);
      let o=select(cam.xyz,t.xyz-u*d,ortho);
      let s=dot(c-o,u);
      if(s-r>=d-t.w) { continue; }
      let cone=select((1.3*t.w/d+params.w)*max(s,0.),1.3*t.w+params.w,ortho);
      cap=max(cap,1.-smoothstep(r+cone,r+cone+.6,length(c-o-u*s)));
    } else {
      let dp=c+vec3f(0,h*.7,0)-cam.xyz;
      let d=length(dp-ct*clamp(dot(dp,ct)/l2,0.,1.));
      let line=(1.-smoothstep(t.w+.4+r,t.w+1.1+r,d))*(1.-smoothstep(l-t.w,l+.3,dc));
      let focal=(1.-smoothstep(t.w+.2+r*.5,t.w+.7+r*.5,distance(c.xz,t.xz)))
        *smoothstep(t.y-t.w*.8,t.y-t.w*.2,c.y+h);
      f=max(f,max(line,focal));
    }
  }
  if(kind==0.) { return 1.-smoothstep(.1,.9,f); }
  let hash=.1+.75*fract(sin(dot(c,vec3f(12.9898,78.233,37.719)))*43758.5453);
  return smoothstep(hash-.12,hash+.12,1.-max(hole,max(f,smoothstep(.1,.9,cap))));
}`);

// Explicit bilinear loads keep the two window maps samplerless even on
// adapters with float32 filtering. The nearest data binding can be rebound
// on a window swap without changing the shader layout.
const bilinear = wgslFn(`
fn envBilinear(tex: texture_2d<f32>, q: vec2f) -> vec4f {
  let size=vec2i(textureDimensions(tex));
  let p=clamp(q*vec2f(size)-.5,vec2f(0),vec2f(size-1));
  let a=vec2i(floor(p));
  let b=min(a+1,size-1);
  let k=fract(p);
  return mix(mix(textureLoad(tex,a,0),textureLoad(tex,vec2i(b.x,a.y),0),k.x),
             mix(textureLoad(tex,vec2i(a.x,b.y),0),textureLoad(tex,b,0),k.x),k.y);
}`);
type MapSlot = { value: T.Texture };
function windowBinding(src: MapSlot, seed: T.Texture) {
  const node = texture(seed);
  const raw = ((node as unknown as { node?: T.TextureNode }).node ?? node) as T.TextureNode & { __seedPatched?: boolean };
  if (!raw.__seedPatched) {
    raw.__seedPatched = true;
    const origSetup = raw.setup.bind(raw);
    raw.setup = (builder) => {
      // Ensure every NodeBuilder.build() bakes the long-lived 1x1 seed texture so
      // shared and window-local bindings deduplicate via getSharedNode and never revive retired maps.
      raw.value = seed;
      return origSetup(builder);
    };
  }
  node.onRenderUpdate(() => src.value);
  return node;
}
const bindings = new WeakMap<MapSlot,ReturnType<typeof windowBinding>>();

// Three clones a shader's initial texture into new bind groups. Keep a small,
// distinct identity for each format so those clones cannot revive an old map.
export function seedWindowMaps(u: SharedUniforms, owner: Owner) {
  const seed = (slot: MapSlot, tex: T.DataTexture) => {
    tex.needsUpdate = true;
    bindings.set(slot,windowBinding(slot,owner.own(tex)));
    return tex;
  };
  const height = seed(u.uHeight,new T.DataTexture(new Uint16Array(1),1,1,T.RedFormat,T.HalfFloatType));
  const ground = seed(u.uGround,new T.DataTexture(new Uint8Array(4),1,1,T.RGBAFormat));
  seed(u.uContactStamp,new T.DataTexture(new Uint8Array(1),1,1,T.RedFormat));
  return (win: EnvWindow) => {
    // A detached compile can run before mount. Its own nodes read its maps,
    // while shared nodes (fog, weather, near tile) stay on the visible window.
    const maps = { ...u, uHeight:{value:win.terrain.heightTexture}, uGround:{value:win.terrain.groundTexture} };
    bindings.set(maps.uHeight,windowBinding(maps.uHeight,height));
    bindings.set(maps.uGround,windowBinding(maps.uGround,ground));
    win.owner.own({ dispose() {
      // onRenderUpdate also changes the node's value. Reset both references
      // before another compile, including a swap without an active window.
      if (u.uHeight.value === maps.uHeight.value) u.uHeight.value = bindings.get(u.uHeight)!.value = height;
      if (u.uGround.value === maps.uGround.value) u.uGround.value = bindings.get(u.uGround)!.value = ground;
    } });
    return maps;
  };
}

function windowMap(src: MapSlot, q: V2) {
  return bilinear(bindings.get(src) ?? windowBinding(src,src.value),q) as T.Node<'vec4'>;
}
export function heightAt(u: SharedUniforms, p: V2) {
  const q = p.sub(uniform(u.uOrigin.value)).add(HEIGHT_HALF + .5).div(2*HEIGHT_HALF+1);
  return windowMap(u.uHeight,q).r;
}
export function groundAt(u: SharedUniforms, p: V2) {
  return windowMap(u.uGround,p.sub(uniform(u.uOrigin.value)).div(2*GROUND_HALF).add(.5));
}
export function cloudShade(u: SharedUniforms, p: V2) {
  const drift = uniform(u.uCloudOffset.value);
  const n = texture(u.uNoise.value,p.mul(.0042).add(drift)).level(float(0)).r.mul(.7)
    .add(texture(u.uNoise.value,p.mul(.011).add(drift.mul(1.6))).level(float(0)).g.mul(.3));
  return smoothstep(.46,.66,n).mul(scalar(u.uCloudAmt)).oneMinus();
}
function stamp(u: SharedUniforms, p: V2) {
  const rect = uniform(u.uContactRect.value), q = p.sub(rect.xy).mul(rect.z);
  return windowMap(u.uContactStamp,q.add(.5)).r.mul(rect.w)
    .mul(smoothstep(.46,.5,q.x.abs().max(q.y.abs())).oneMinus());
}

const profile = wgslFn(`
fn envBlade(pos: vec3f, blade: vec2f, root: vec2f, seed: vec2f) -> vec4f {
  let cell=vec2i(round(root*100.));
  let hash=(u32(cell.x)*1664525u) ^ (u32(cell.y)*1013904223u);
  var h=hash^31u;
  h=(h^(h>>16u))*2246822519u;
  let index=select((h^(h>>13u))>>30u,min(3u,u32(max(0.,seed.y*4.))),seed.y>=0.);
  h=hash^73u;
  h=(h^(h>>16u))*2246822519u;
  let threshold=select(f32((h^(h>>13u))>>16u)/65536.,1.-seed.x,seed.y>=0.);
  if (dot(blade,blade)<.5) { return vec4f(pos,threshold); }
  let whl=array<vec3f,4>(vec3f(1.2,.7,1.4),vec3f(.55,1.25,.45),vec3f(.8,1.05,1.1),vec3f(1.,.55,1.8))[index];
  let t=clamp(pos.y,0.,1.);
  let xz=(pos.xz-blade*dot(pos.xz,blade))*whl.x+blade*(.35*t*t*whl.z);
  return vec4f(xz.x,t*whl.y,xz.y,threshold);
}`);

function positions(mesh: T.Mesh, u: SharedUniforms, history: EnvHistory, o: PatchOptions, shadow: boolean) {
  const g = mesh.geometry, sweep = sweepDescriptor(g);
  const matrix = (mesh as T.InstancedMesh).isInstancedMesh ? instanceTransform(mesh as T.InstancedMesh) : mat4();
  const decodedUV = varyingProperty('vec2'), decodedNormal = varyingProperty('vec3');
  const prev = varyingProperty('vec3');
  const localCenter = matrix.mul(vec4(0,0,0,1));
  const center = modelWorldMatrix.mul(localCenter).xyz;
  const slot = g.hasAttribute('aObj') ? attribute('aObj','float') : float(-1);
  const addr = slot.max(0).mod(4096);
  const texel = ivec2(TSLInt(addr.mod(64)),TSLInt(addr.div(64)));
  const fade = !shadow && o.fade ? textureLoad(u.uFade.value,texel) : vec4(0);
  const crown = g.hasAttribute('aCrown') && (o.foliage || o.wind === 'crown') ? attribute('aCrown','vec4') : vec4(0);
  const packed = crown.w.negate().max(0), q = packed.mod(4096);
  const radius = crown.w.lessThan(0).select(q.mul(4).div(q.negate().add(4095).max(.001)),crown.w).max(.1);
  const feedSlot = crown.w.lessThan(0).select(packed.div(4096).floor(),float(-1));
  const axial = matrix.mul(vec4(0,1,0,0)).xyz.length();
  const size = matrix.mul(vec4(1,0,0,0)).xyz.length();
  const blade = o.plantProfile ? profile(positionGeometry,attribute('aBlade','vec2'),center.xz,
    o.nearField ? attribute('aSeed','vec4').zw : vec2(-1)) as T.Node<'vec4'> : null;
  const placement = (v: V3, row: number) => {
    let plantScale: F = float(1);
    let p = v, root = center;
    if (o.fruit) {
      const k = uniform(o.fruit.min.value);
      const depth = cameraViewMatrix.mul(vec4(center,1)).z.negate().max(0);
      const demand = k.x.add(k.y.mul(depth)).mul(k.z).div(size.mul(CLUSTER_RADIUS).max(.0001));
      const scale = demand.min(k.w).max(scalar(o.fruit.scale));
      const h = center.dot(vec3(12.9898,78.233,37.719)).sin().mul(43758.5453).fract();
      const variance = vec3(h,h.mul(7.13).fract(),h.mul(3.71).fract()).mul(.14).add(.86);
      p = center.add(p.sub(center).mul(variance).mul(scale));
    }
    if (o.nearField) {
      const a = attribute('aSeed','vec4'), tile = textureLoad(history.map,ivec2(46,row));
      const rel = a.xy.sub(tile.xy.div(tile.z.max(.01))).add(.5).fract().sub(.5).mul(tile.z);
      const xz = tile.xy.add(rel), y = heightAt(u,xz), gd = groundAt(u,xz);
      const scale = smoothstep(.3,.47,rel.length().div(tile.z.max(.01))).oneMinus().mul(tile.w)
        .mul(y.greaterThanEqual(WATER_LEVEL+.12).select(1,0)).mul(smoothstep(.15,.45,gd.g).oneMinus())
        .mul(smoothstep(.05,.35,a.z.add(gd.b.mul(.2)))).mul(smoothstep(.05,.55,stamp(u,xz)).oneMinus());
      root = vec3(xz.x,y.sub(.03),xz.y);
      plantScale = scale;
      p = root.add(p.mul(scale));
      if (o.drape) {
        const curl = smoothstep(.83,.97,a.w).mul(scale).mul(uniform(u.uBiome.value).y);
        const tip = positionGeometry.x.sub(positionGeometry.z).max(0).mul(.035).mul(curl);
        p = vec3(p.x,heightAt(u,p.xz).add(scale.mul(.055)).sub(.03).add(tip),p.z);
      }
    }
    if (blade) {
      const cluster = texture(u.uNoise.value,root.xz.mul(.045)).level(float(0)).r.mul(.7)
        .add(texture(u.uNoise.value,root.xz.mul(.16)).level(float(0)).g.mul(.3));
      const density = smoothstep(.32,.66,cluster).mul(.8).add(.2);
      let weight = smoothstep(blade.w.sub(.05),blade.w.add(.05),density);
      if (!o.nearField) weight=weight.mul(smoothstep(.05,.55,stamp(u,root.xz)).oneMinus());
      plantScale=plantScale.mul(weight);
      p=mix(root,p,weight);
    }
    const anchor = g.hasAttribute('aWindAnchor') ? attribute('aWindAnchor','vec4') : null;
    const state = textureLoad(history.map,ivec2(40,row));
    if (anchor) {
      const wind = { direction: state.xy, strength: state.z };
      if (o.wind === 'plant') {
        const sway = windAtTrunk(anchor.xz,state.w,wind);
        const h = p.y.sub(anchor.y).clamp(0,anchor.w);
        const angle = sway.length().mul(h.div(anchor.w.max(.01))).mul(Math.PI / 2);
        p = p.add(tslGrassBend(h,sway,angle,vec3(0,1,0)).offset);
      } else {
        const height = o.wind === 'crown' ? crown.y : p.y;
        p = p.add(treeWindOffset(height,anchor,state.w,wind).mul(anchor.w.greaterThan(0).select(1,0)));
      }
    }
    if (o.wind && o.wind !== 'none') {
      const seed = o.wind === 'crown' ? crown.xz : root.xz;
      const gustUV = seed.mul(.0065).sub(state.xy.mul(state.w).mul(state.z.mul(.03).add(.012)));
      const gust = smoothstep(.35,.8,texture(u.uNoise.value,gustUV).level(float(0)).b).add(.3);
      const flex = o.wind === 'crown' ? p.y.sub(crown.y).div(radius.mul(2.4)).add(.5).clamp(.2,1).mul(.7)
        : o.wind === 'plant' ? positionGeometry.y.div(o.plantHeight ?? 1).clamp().mul(.55) : p.y.mul(.02).clamp(0,.3).mul(.25);
      const bend = anchor ? float(0) : o.wind === 'plant' ? flex.pow(2).mul(2.2) : p.y.div(25).clamp().pow(2);
      const moved = deform(texture(history.map),p,seed,flex,gust,bend,
        o.feed ? feedSlot : float(-1),float(o.bend ? 1 : 0), TSLInt(row)) as V3;
      p = blade ? mix(p,moved,plantScale) : moved;
    }
    if (!shadow && (o.keep || o.fade === 'crown' || o.fade === 'shrink')) {
      const kind = o.keep ? 0 : o.fade === 'crown' ? 1 : 2;
      const scale = thin(texture(history.map),root,size.mul(o.keep ? .5 : .75),
        axial.mul(o.keep ?? 0),float(kind),fade.r,(row ? history.previousVP : history.vp).mul(vec4(root,1)),
        float(o.far ?? 0),TSLInt(row)) as F;
      p = mix(root,p,scale);
    }
    return p;
  };
  if (vegetationTier.has(mesh)) vegetationTier.set(mesh,() => history.light?.smooth() ?? false);
  const position = Fn(() => {
    const local = sweep ? sweepNode(sweep,matrix,decodedUV,decodedNormal)
      : blade ? matrix.mul(vec4(blade.xyz,1)).xyz : positionLocal;
    const world = modelWorldMatrix.mul(vec4(local,1)).xyz;
    if (!shadow) prev.assign(placement(world,1));
    if (!g.hasAttribute('aWindAnchor') && !o.wind && !o.nearField && !o.keep && o.fade !== 'crown' && o.fade !== 'shrink') return local;
    return modelWorldMatrixInverse.mul(vec4(placement(world,0),1)).xyz;
  })();
  return { position, prev, axial, texel, localCenter: localCenter.xyz, crown, radius, fade, slot, decodedUV, decodedNormal };
}

export const territoryGlow = wgslFn(`
fn envTerritory(rows: texture_2d<f32>, p: vec2f, overview: f32, px: f32) -> vec3f {
  let t=textureLoad(rows,vec2i(47,0),0);
  if(t.x<.5 || (t.y==0. && overview==0.)) { return vec3f(0); }
  var glow=vec3f(0);
  var overlap=vec3f(0);
  var inside=0.;
  for(var i=0;i<min(i32(t.x),8);i++) {
    let troop=textureLoad(rows,vec2i(48+i,0),0);
    let rgb=textureLoad(rows,vec2i(56+i,0),0).rgb;
    let d=p-troop.xy;
    let sd=length(d)-troop.z;
    let s=abs(sd);
    let angle=fract(atan2(d.y,d.x)*troop.z/3.-t.z*.25);
    let dash=smoothstep(.3,.5,angle)*(1.-smoothstep(.8,1.,angle));
    let edge=exp(-s*1.6)+exp(-s*.35)*.25;
    let line=(1.-smoothstep(0.,.7,s))*(.7+dash*1.1);
    let fill=(1.-smoothstep(-2.,0.,sd))*(.07+troop.w*.12);
    let ov=(1.-smoothstep(.35,1.5,s/max(.001,px)))*.5+fill*.5;
    glow+=rgb*mix((edge*.6+line*1.6+fill)*t.y,ov,overview)*(.55+troop.w*.9);
    let k=1.-smoothstep(-.5,.5,sd);
    overlap+=rgb*k;
    inside+=k;
  }
  if(inside>1.5) {
    let hatch=smoothstep(.4,.5,abs(fract((p.x+p.y)*.35+t.z*.05)-.5));
    glow+=overlap/inside*hatch*.3*t.y;
  }
  return glow;
}`);

/** Uniform-backed territory border glow (0 fragment texture slots, exact match to envTerritory). */
function territoryGlowUniform(rows: EnvHistory['territory'], p: V2, overview: F, px: F): V3 {
  const rowAt = (idx: T.Node<'int'>) => rows.element(idx) as unknown as T.Node<'vec4'>;
  return Fn(() => {
    const pxVal = px.toVar();
    const t = rowAt(TSLInt(0));
    const glow = vec3(0).toVar();
    const active = t.x.greaterThanEqual(.5).and(t.y.notEqual(0).or(overview.notEqual(0)));
    If(active, () => {
      const overlap = vec3(0).toVar(), inside = float(0).toVar();
      const count = TSLInt(t.x.min(8));
      Loop({ start: 0, end: count, type: 'int' }, ({ i }: { i: T.Node<'int'> }) => {
        const troop = rowAt(i.add(1));
        const rgb = rowAt(i.add(9)).xyz;
        const d = p.sub(troop.xy);
        const sd = d.length().sub(troop.z);
        const s = sd.abs();
        const angle = d.y.atan(d.x).mul(troop.z).div(3).sub(t.z.mul(.25)).fract();
        const dash = smoothstep(.3,.5,angle).mul(smoothstep(.8,1,angle).oneMinus());
        const edge = s.mul(-1.6).exp().add(s.mul(-.35).exp().mul(.25));
        const line = smoothstep(0,.7,s).oneMinus().mul(dash.mul(1.1).add(.7));
        const fill = smoothstep(-2,0,sd).oneMinus().mul(troop.w.mul(.12).add(.07));
        const ov = smoothstep(.35,1.5,s.div(pxVal.max(.001))).oneMinus().mul(.5).add(fill.mul(.5));
        const body = edge.mul(.6).add(line.mul(1.6)).add(fill).mul(t.y);
        glow.addAssign(rgb.mul(mix(body,ov,overview)).mul(troop.w.mul(.9).add(.55)));
        const k = smoothstep(-.5,.5,sd).oneMinus();
        overlap.addAssign(rgb.mul(k));
        inside.addAssign(k);
      });
      If(inside.greaterThan(1.5), () => {
        const hatch = smoothstep(.4,.5,p.x.add(p.y).mul(.35).add(t.z.mul(.05)).fract().sub(.5).abs());
        glow.addAssign(overlap.div(inside).mul(hatch).mul(.3).mul(t.y));
      });
    });
    return glow;
  })() as V3;
}

export function rainSlope(atlas: T.Texture, u: SharedUniforms, q: V2) {
  // Four rain layers share a samplerless RGBA8 atlas. Keep the original
  // derivative fade while sampling the four nearest texels explicitly.
  atlas.minFilter = atlas.magFilter = T.NearestFilter;
  const dx = dFdx(q), dy = dFdy(q), time = scalar(u.uTime), rain = scalar(u.uRain);
  let slope: V2 = vec2(0);
  for (const [i, [x,y,speed,phase]] of [[.25,0,1,0],[-.55,.3,.85,.2],[.6,.85,.93,.45],[.5,-.75,1.13,.7]].entries()) {
    const a = bilinear(texture(atlas),q.add(vec2(x,y)).fract()) as T.Node<'vec4'>;
    const w = rain.mul(4).sub(i).clamp(), age = a.a.add(time.mul(speed).add(phase).mul(1.6)).fract();
    const front = age.add(a.r).sub(1).mul(9).clamp(0,3);
    const gain = w.mul(.35).mul(a.r).mul(w.mul(.8).add(.2).sub(age).clamp()).mul(front.mul(Math.PI).sin());
    slope = slope.add(vec2(a.g,a.b).mul(255).sub(128).div(127).clamp(-1,1).mul(gain));
  }
  const sum = slope;
  return Fn(() => {
    const v = vec2(0).toVar();
    const weight = smoothstep(2,6,dx.length().max(dy.length()).mul(256)).oneMinus();
    If(rain.greaterThan(0).and(weight.greaterThan(0)),()=>{ v.assign(sum.mul(weight)); });
    return v;
  })();
}

function hexTile(q: V2, footprintDx: V2, footprintDy: V2) {
  const sk = vec2(q.x,q.y.mul(1.15470054).sub(q.x.mul(.57735027))).mul(3.4641016);
  const t = sk.fract(), z = t.x.add(t.y).oneMinus(), s = z.lessThanEqual(0).select(float(1),float(0)), sign = s.mul(2).sub(1);
  const w = vec3(z.negate().mul(sign),s.sub(t.y.mul(sign)),s.sub(t.x.mul(sign))).max(0).pow(5);
  const a = w.div(w.x.add(w.y).add(w.z).max(.00001));
  const hash = (b: V2) => {
    const x = b.add(sk.floor());
    return vec2(x.dot(vec2(127.1,311.7)),x.dot(vec2(269.5,183.3))).sin().mul(43758.5453).fract();
  };
  const x = hash(vec2(s)), y = hash(vec2(s,s.oneMinus())), z0 = hash(vec2(s.oneMinus(),s));
  // Reuse the footprint gradients evaluated before the nonuniform fine-detail branch.
  const dx = footprintDx.mul(2), dy = footprintDy.mul(2);
  return (map: T.Texture, p: V2) => texture(map,p.add(x)).grad(dx,dy).mul(a.x)
    .add(texture(map,p.add(y)).grad(dx,dy).mul(a.y)).add(texture(map,p.add(z0)).grad(dx,dy).mul(a.z));
}

function* groundNodes(o: NonNullable<PatchOptions['litter']>, u: SharedUniforms) {
  const p = positionWorld, ray = cameraPosition.sub(p), dist = ray.length(), n = normalWorldGeometry;
  const gd = groundAt(u,p.xz), q = p.xz.div(LITTER_TILE);
  const dx = dFdx(q), dy = dFdy(q);
  const hex = hexTile(q,dx,dy);
  const major = dx.dot(dx).max(dy.dot(dy)).sqrt().max(1e-8);
  const footprint = dx.x.mul(dy.y).sub(dx.y.mul(dy.x)).abs().mul((o.albedo.image as { width: number }).width).div(major);
  const fine = smoothstep(12,28,footprint).oneMinus();
  const mean = uniform(o.mean);
  const filtered = Fn(() => {
    const h = vec4(.5,.5,1,mean.w).toVar(), albedo = mean.xyz.toVar();
    If(fine.greaterThan(0),()=>{
      h.assign(mix(h,hex(o.normal,q),fine));
      const relief = h.a.sub(.5).mul(.012/LITTER_TILE).mul(smoothstep(2.5,4,dist).oneMinus()).mul(uniform(u.uBiome.value).y);
      albedo.assign(mix(albedo,hex(o.albedo,q.sub(ray.xz.div(dist.max(.001)).mul(relief))).rgb,fine));
    });
    return mat4(h,vec4(albedo,1),vec4(0),vec4(0));
  })();
  const h = filtered.mul(vec4(1,0,0,0)), albedo = filtered.mul(vec4(0,1,0,0));
  const biome = uniform(u.uBiome.value);
  const litter = mix(albedo.rgb,texture(o.albedo,p.xz.div(6.1).add(.37)).bias(float(1)).rgb,.4);
  const noise = (k: number) => texture(u.uNoise.value,p.xz.mul(k));
  const a = noise(.011), b = noise(.057), c = noise(.23), slope = n.y.oneMinus();
  const mask = smoothstep(.5,.72,a.g.mul(.65).add(b.r.mul(.35)).add(gd.b.sub(.5).mul(-.25)));
  const moss = mix(vec3(.07,.13,.03),vec3(.17,.25,.06),c.b).mul(b.a.mul(.4).add(.8));
  const soil = mix(vec3(.11,.075,.05),vec3(.19,.13,.08),c.a);
  const mud = mix(vec3(.024,.018,.011),vec3(.046,.034,.02),c.r);
  const rock = mix(vec3(.20,.20,.17),vec3(.32,.31,.26),c.g);
  const breakup = vec3(a.g,b.b,c.a).sub(.5).dot(vec3(.18,.31,.51)), leaves = h.a.sub(o.mean.w).mul(fine);
  const encroach = leaves.mul(.46).add(breakup.mul(.43)).mul(biome.y);
  const feather = leaves.mul(.55).add(breakup.mul(.35)).add(encroach).mul(gd.g).mul(gd.g.oneMinus()).mul(4);
  const trail = smoothstep(.08,.8,gd.g.add(c.r.sub(.5).mul(.35)).sub(feather));
  const mudEdge = smoothstep(.3,.8,gd.r.add(b.g.sub(.5).mul(.3)).add(a.r.sub(.5).mul(.22).mul(gd.r))
    .sub(encroach.mul(gd.r).mul(gd.r.oneMinus()).mul(3)));
  const stone = smoothstep(.42,.7,slope.add(b.r.sub(.5).mul(.25))).mul(gd.a.oneMinus());
  const bank = mudEdge.mul(mix(float(1),smoothstep(.32,.62,b.r.add(breakup.mul(.3))),smoothstep(.85,.98,gd.r).oneMinus().mul(.7)));
  const fringe = smoothstep(.2,.5,gd.r).mul(.6).mul(smoothstep(.6,.9,gd.r).oneMinus());
  const valley = gd.a.mul(.45).mul(gd.r.oneMinus()).mul(smoothstep(.1,.35,slope.add(b.g.mul(.2))));
  yield;
  const mossLayer = vec4(0,1,0,0);
  const cover = mix(mix(vec4(1,0,0,0),mossLayer,mask.mul(.85)),vec4(0,0,1,0),trail.mul(.9));
  const base = mix(mix(mix(cover,mossLayer,fringe),vec4(0,0,0,1),bank),mossLayer,valley);
  const mossK = mix(mix(cover.y,float(.8),fringe).mul(bank.oneMinus()),float(.85),valley);
  const score = base.add(vec4(h.a,c.b.mul(.6).add(h.a.oneMinus().mul(.4)),c.a,c.r.mul(.35)).mul(.35));
  const peak = score.x.max(score.y).max(score.z).max(score.w);
  const weights = base.mul(score.sub(peak).add(.2).max(0));
  const w = weights.div(weights.dot(vec4(1)).max(.00001));
  const splat = litter.mul(w.x).mul(b.b.mul(.25).add(.85)).add(moss.mul(w.y).mul(mossK.div(base.y.max(1e-6)))).add(soil.mul(w.z)).add(mud.mul(w.w));
  const under = smoothstep(WATER_LEVEL-.05,WATER_LEVEL+.02,p.y).oneMinus();
  const damp = scalar(u.uWet).max(gd.a.mul(smoothstep(.45,.9,gd.r)).mul(biome.z));
  const puddle = damp.mul(smoothstep(.62,.72,a.b.mul(.8).add(gd.g.mul(.25)).add(gd.r.mul(.2))
    .add(biome.z.mul(breakup.mul(.22).sub(leaves.mul(.18)))))).mul(smoothstep(.05,.15,slope).oneMinus()).mul(under.mul(biome.z).oneMinus());
  const root = attribute('aGroundAO','float').clamp().mul(under.oneMinus()), contact = stamp(u,p.xz).max(root.mul(.3));
  const silt = mix(vec3(.09,.075,.05),vec3(.13,.11,.075),c.g).mul(smoothstep(.55,.75,c.r).mul(.5).add(.75));
  const color = mix(mix(splat,rock,stone),silt,under.mul(.9)).mul(scalar(u.uWet).mul(-.3).add(1))
    .mul(puddle.mul(-.45).add(1)).mul(contact.mul(-.58).add(1));
  yield;
  const time = scalar(u.uTime), cp = p.xz.mul(.55), depth = p.y.negate().add(WATER_LEVEL);
  const shallow = smoothstep(0,.06,depth).mul(smoothstep(.25,.7,depth).oneMinus());
  const c1 = texture(u.uNoise.value,cp.add(vec2(.021,.013).mul(time))).r;
  const c2 = texture(u.uNoise.value,cp.mul(1.3).sub(vec2(.017,-.02).mul(time)).add(.5)).g;
  const caustic = c1.sub(c2).abs().oneMinus().pow(12).mul(shallow).mul(under)
    .mul(uniform(u.uKeyDir.value).y.max(0)).mul(1.6);
  const layer = (k: number, offset: number) => texture(o.normal,p.xz.div(k).add(offset))
    .grad(dx.mul(2*LITTER_TILE/k),dy.mul(2*LITTER_TILE/k)).xy.mul(2).sub(1);
  const dn = Fn(() => {
    const d = h.xy.mul(2).sub(1).toVar();
    const near = fine.mul(smoothstep(6,12,dist).oneMinus());
    const grit = fine.mul(smoothstep(2.5,4,dist).oneMinus());
    If(near.greaterThan(.01),()=>{ d.addAssign(layer(.6,.21).mul(.6).mul(near)); });
    If(grit.greaterThan(.01),()=>{ d.addAssign(layer(.17,.63).mul(.35).mul(grit)); });
    return d.mul(puddle.oneMinus()).mul(w.dot(vec4(1,.65,.5,.4))).mul(.85);
  })();
  const rain = rainSlope(o.rainAtlas,u,p.xz.div(4)).mul(puddle);
  const baseNormal = tslSafeSurfaceNormal(n.add(vec3(dn.x,0,dn.y.negate())), n);
  const normal = tslSafeSurfaceNormal(baseNormal.add(vec3(rain.x,0,rain.y)), baseNormal);
  const rough = w.dot(vec4(.95,.9,.95,.86)).add(h.b.oneMinus().mul(.10).mul(scalar(u.uSpecularAA)));
  const cavity = root.mul(-.5).add(1);
  const rect = uniform(u.uContactRect.value);
  const stampTex = bindings.get(u.uContactStamp) ?? windowBinding(u.uContactStamp,u.uContactStamp.value);
  const contactMud = createMudSurfaceHook(u,stampTex,rect).surface({
    worldXZ:p.xz, surfaceNormal:normal, albedo:color,
    roughness:mix(mix(rough,float(.56),scalar(u.uWet).mul(.65)),float(.12),puddle),
    cavity, wetness:damp.max(puddle), silt,
  });
  return { color:contactMud.albedo, normal:contactMud.normal, caustic, puddle, rough:contactMud.roughness, ao:contactMud.cavity };
}
import { createMudSurfaceHook } from './w4-bridge';

// Two largest projection planes. The same gradients feed albedo and normal.
function biplanar(p: V3, n: V3, map: T.Texture) {
  const a = n.abs(), low = a.x.min(a.y).min(a.z);
  const w = a.sub(low).max(0).pow(2).add(.000001), t = w.div(w.x.add(w.y).add(w.z));
  const tap = (q: V2) => texture(map,q).grad(dFdx(q),dFdy(q));
  return tap(p.yz).mul(t.x).add(tap(p.zx).mul(t.y)).add(tap(p.xy).mul(t.z));
}

type LightTerms = { directDiffuse: V3; directSpecular: V3; indirectDiffuse: V3; indirectSpecular: V3 };

/** r186 finishes the four light sums in indirect(), before combining them
 * into outgoingLight. Match GL lights_fragment_end at that boundary. */
export function adjustLighting(m: T.MeshStandardNodeMaterial, apply: (light: LightTerms) => void) {
  // r186 specializes positionViewDirection for the first camera that
  // compiles this material, but reuses its program on ortho/orbit switches.
  // Select the eye ray from the live projection before DFG, GGX and PMREM.
  const variants = m.setupVariants.bind(m);
  m.setupVariants = builder => {
    variants(builder);
    positionViewDirection.assign(cameraProjectionMatrix.mul(vec4(0,0,0,1)).w.equal(1)
      .select(vec3(0,0,1),positionView.negate().normalize()));
  };
  const setup = m.setupLightingModel.bind(m);
  m.setupLightingModel = () => {
    const model = setup(), indirect = model.indirect.bind(model);
    model.indirect = builder => {
      indirect(builder);
      apply((builder.context as { reflectedLight: LightTerms }).reflectedLight);
    };
    return model;
  };
}

export const surfaceNormals = new WeakMap<T.MeshStandardNodeMaterial,V3>();
export const solidPrepassOpacity = new WeakMap<T.MeshStandardNodeMaterial, F>();

export function surfaceMaterial(mesh: T.Mesh, src: T.MeshStandardMaterial, u: SharedUniforms,
                                history: EnvHistory, owner: Owner, outputs?: SceneOutputs) {
  return runSteps(surfaceSteps(mesh,src,u,history,owner,outputs));
}

function* surfaceSteps(mesh: T.Mesh, src: T.MeshStandardMaterial, u: SharedUniforms,
                       history: EnvHistory, owner: Owner, outputs?: SceneOutputs) {
  const shadow = !!mesh.userData.shadowOnly, o = surfaceOptions.get(src) ?? {};
  const m = owner.own(new T.MeshStandardNodeMaterial({
    side: src.side, vertexColors: src.vertexColors, roughness: src.roughness ?? .9,
    metalness: src.metalness ?? 0, transparent: src.transparent, depthWrite: src.depthWrite,
    alphaTest: src.alphaTest, opacity: src.opacity,
  }));
  const v = positions(mesh,u,history,o,shadow), sweep = sweepDescriptor(mesh.geometry);
  // Median of GL's four alpha-to-coverage thresholds (k-phase)/4.
  // Use the full phase range for a single-sample shadow caster.
  const crownCard = o.wind === 'crown' && !!src.map;
  const phase = crownCard ? varying(attribute('normal','vec3').dot(vec3(2.3,5.1,7.7))
    .add(v.localCenter.dot(vec3(.37,.57,.81))).fract()).setInterpolation('flat') : null;
  m.positionNode = v.position;
  if (shadow) {
    // r186 copies alphaTest but not alphaTestNode into the depth override.
    if (phase && src.map) {
      m.colorNode = vec4(0,0,0,texture(src.map,uv()).a.add(phase).greaterThanEqual(1).select(1,0));
      m.alphaTest = .5;
    } else if (src.alphaTest && src.map) m.map = src.map;
    return m;
  }

  yield;
  const p = positionWorld, gd = groundAt(u,p.xz), wet = scalar(u.uWet).mul(o.wet ?? 0);
  const altitude = p.y.sub(o.ground ? p.y : heightAt(u,p.xz));
  const sky = smoothstep(2,17,altitude).oneMinus()
    .mul(gd.b.mul(1.1).add(.25).clamp(0,.85)).oneMinus();
  const surfaceNormal: V3 = sweep
    ? tslSafeSurfaceNormal(modelWorldMatrix.mul(vec4(v.decodedNormal,0)).xyz, normalWorldGeometry)
    : tslSafeSurfaceNormal(normalWorldGeometry);
  let n: V3 = surfaceNormal;
  let coord: V2 = sweep ? v.decodedUV : uv();
  if (!sweep && o.bark && mesh.geometry.hasAttribute('aBarkUv')) {
    const bark = attribute('aBarkUv','vec2');
    const length = varying(v.axial) as F;
    coord = bark.x.greaterThan(0).select(vec2(coord.x.mul(bark.x),coord.y.mul(length).add(bark.y).mul(.32)),coord);
  }
  // Prefilter the sub-pixel patterns at the reconstruction footprint.
  const tex = src.map ? (o.log ? biplanar(p.mul(vec3(.32,.9,.9)),n,src.map)
    : texture(src.map,coord).bias(float(phase ? .75 : o.bark ? 1.25 : .5))) : vec4(1);
  const base = tex.rgb.mul(uniform(src.color ?? new T.Color()));
  // r186 setupDiffuseColor multiplies colorNode by vertexColor and instanceColor
  // in working space. Start the GL color_fragment layers from that product so
  // green foliage doesn't multiply the red crop tint a second time.
  const instanced = mesh as T.InstancedMesh;
  const tintFirst = !o.litter && !o.overview && o.ring === undefined &&
    ((src.vertexColors && mesh.geometry.hasAttribute('color')) || (instanced.isInstancedMesh && !!instanced.instanceColor));
  let color: V3 = tintFirst ? diffuseColor.rgb : base;
  let rough: F = float(src.roughness ?? .9).mul(wet.mul(-.52).add(1));
  // One depth sample selects a whole clump. In perspective bias the
  // median toward the interior by 1/5 sample to leave pinholes open.
  const threshold = phase ? phase.mul(-.25).add(.625).add(uniform(u.uKeepView.value).w.oneMinus().mul(.05))
    : float(src.alphaTest);
  if (phase) m.alphaTestNode = threshold;
  let shell: F = float(1), puddle: F = float(0);
  let macroNormal = n;
  const envLight = history.light;
  let leafLight: V3 = vec3(0), leafTransBase: V3 = vec3(0), leafPlainBase: V3 = vec3(0), leafGlint: V3 = vec3(0);
  let glow: V3 = vec3(0), opacity: F = tex.a, ao: F = float(1);
  if (src.map && !phase && (o.a2c || o.foliage)) {
    const st = coord.mul((src.map.image as { width: number } | null)?.width ?? 1);
    const x = dFdx(st), y = dFdy(st);
    opacity = opacity.mul(x.dot(x).max(y.dot(y)).max(1).log2().mul(.11).add(1));
  }
  if (o.litter) {
    const g = yield* groundNodes(o.litter,u);
    color = g.color; n = g.normal; rough = g.rough; ao = g.ao; puddle = g.puddle;
    const baseC = color;
    glow = Fn(() => {
      const cg = vec3(0).toVar();
      If(g.caustic.greaterThan(1e-4), () => {
        cg.assign(baseC.mul(uniform(u.uKeyColor.value)).mul(g.caustic).mul(sky).mul(envLight ? envLight.cloud(p) : cloudShade(u,p.xz)));
      });
      return cg;
    })();
  } else if (o.ring !== undefined || o.overview) {
    const c = canopyNodes(u,o);
    color = c.color; opacity = c.opacity; n = c.normal;
    if (c.rim) m.outputNode = c.rim;
  } else {
    color = color.mul(wet.mul(-.38).add(1));
    if (o.drape) color = color.mul(stamp(u,p.xz).mul(-.58).add(1));
    if (o.moss || o.stone) {
      const lichen = texture(u.uNoise.value,p.xz.mul(.21).add(p.y.mul(.13))).b;
      const collar = smoothstep(0,3,altitude).oneMinus();
      const band = p.y.sub(WATER_LEVEL+.04).sub(lichen.sub(.5).mul(.12)).abs();
      const bank = gd.r.mul(gd.a);
      if (o.stone) {
        const stone = biplanar(p.mul(.37),n,u.uNoise.value);
        const delta = stone.r.sub(stone.g);
        const cracks = smoothstep(.008,dFdx(delta).abs().add(dFdy(delta).abs()).mul(2).add(.045),delta.abs()).oneMinus();
        const mode = uniform(u.uBiome.value).z;
        const dark = mode.mul(cracks).mul(stone.b.mul(.18).add(.26)).oneMinus();
        color = color.mul(stone.r.mul(.6).add(.55).add(stone.g.sub(.5).mul(.35))).mul(dark)
          .mul(mix(vec3(.84,.88,.94),vec3(1.04,.98,.88),stone.b));
        const x = dFdx(p), y = dFdy(p), a = y.cross(n), b = n.cross(x), det = x.dot(a);
        const grad = a.mul(dFdx(stone.r)).add(b.mul(dFdy(stone.r))).mul(det.sign().div(det.abs().max(1e-6)));
        n = tslSafeSurfaceNormal(n.sub(grad.mul(mode).mul(.045).mul(smoothstep(14,22,cameraPosition.distance(p)).oneMinus())), surfaceNormal);
        const belt = mode.mul(smoothstep(.3,.85,bank)).mul(smoothstep(.04,.23,band).oneMinus());
        const porous = stone.r.sub(.5).mul(.14).sub(stone.b.sub(.5).mul(.08)).add(.42).clamp(.36,.5);
        rough = mix(float(src.roughness),porous,belt.max(wet));
        color = mix(color.mul(belt.mul(-.42).add(1)),vec3(.055,.09,.03),belt.mul(.45).mul(smoothstep(.48,.82,lichen)));
      }
      if (o.log || o.stone) color = color.mul(smoothstep(.6,.95,bank).mul(smoothstep(.03,.14,band).oneMinus()).mul(-.26).add(1));
      if (o.bark && src.map) {
        const runoff = texture(u.uNoise.value,coord.mul(vec2(2,.12))).g;
        color = color.mul(collar.mul(smoothstep(.55,.78,runoff)).mul(-.18).add(1));
      }
      const moss = o.stone ? smoothstep(.45,.92,n.y.add(lichen.sub(.5).mul(.8)).add(collar.mul(.15)))
        : smoothstep(.15,.85,n.y.add(lichen.sub(.5).mul(1.2)).add(collar.mul(.25)));
      color = mix(color,vec3(.16,.24,.07).mul(lichen.mul(.6).add(.7)),moss.mul(o.moss ?? 0));
    }
    if (src.normalMap) {
      const sample = o.log ? biplanar(p.mul(vec3(.32,.9,.9)),n,src.normalMap) : texture(src.normalMap,coord).bias(float(1));
      const nm = sample.xy.mul(2).sub(1).mul(smoothstep(14,20,cameraPosition.distance(p)).oneMinus());
      if (o.bark) rough = rough.add(sample.a.oneMinus().mul(.13));
      const axis = tslSafeSurfaceNormal(n.cross(vec3(.001,1,0)), vec3(1,0,0));
      n = tslSafeSurfaceNormal(n.add(axis.mul(nm.x.mul(.52))).add(n.cross(axis).mul(nm.y.mul(.52))), n);
    }
    if (o.fruit) {
      color=color.mul(smoothstep(-.75,.55,n.y).mul(.38).add(.62));
      glow=diffuseColor.rgb.mul(scalar(o.fruit.glow));
    }
    if (o.foliage) {
      if (o.fade === 'crown') {
        const cut = uniform(u.uCut.value);
        const overhead = smoothstep(4,7,p.xz.distance(cut.xz)).oneMinus()
          .mul(smoothstep(1,3,p.y.sub(cut.y))).mul(cut.w.greaterThan(.001).select(1,0));
        const host = varying(v.fade.a) as F;
        opacity = opacity.mul(overhead.mul(host).oneMinus());
      }
      const radial = p.sub(v.crown.xyz).div(v.radius);
      const shellDepth = varying(radial.mul(vec3(1,1.4,1)).length());
      shell = smoothstep(.25,1,shellDepth).mul(.62).add(.38);
      const shifted = radial.add(vec3(0,.35,0));
      const outward = shifted.dot(shifted).greaterThan(1e-12).select(shifted,normalWorldGeometry).normalize();
      n = varying(mix(normalWorldGeometry,outward,.82).normalize()).normalize();
      macroNormal = n;
      if (o.crop) {
        // Match vegetation.ts: one crop texel per clump, stronger on the
        // sunward shell. Preserve the shaded leaf's contribution to luminance.
        const crop = textureLoad(o.crop.map,v.texel);
        const hash = v.localCenter.dot(vec3(91.7,37.3,53.1)).sin().mul(43758.5453).fract();
        const sunward = smoothstep(-.5,.3,v.localCenter.y.sub(v.crown.y).div(v.radius));
        const strength = hash.lessThanEqual(crop.a.mul(.6).add(.04))
          .select(crop.a.mul(.31).add(.55),crop.a.mul(.2)).mul(sunward.mul(.4).add(.6));
        const amount = crop.a.greaterThan(0).select(strength.mul(scalar(o.crop.strength)),float(0));
        const tint = varying(vec4(crop.rgb,amount)) as T.Node<'vec4'>;
        const luma = vec3(.2126,.7152,.0722);
        const fruit = tint.rgb.mul(color.dot(luma).max(0).div(tint.rgb.dot(luma).max(.02)).sqrt());
        color = mix(color,fruit,tint.a.greaterThan(.001).select(tint.a,float(0)));
      }
      const light = uniform(u.uKeyDir.value), view = cameraPosition.sub(p).normalize();
      const perspective = uniform(u.uKeepView.value).w.oneMinus();
      const gain = smoothstep(12,15,p.distance(cameraPosition)).oneMinus().mul(perspective).mul(scalar(u.uLeafGain));
      const baseNF = n, baseRF = rough;
      const leafPack = Fn(() => {
        if (envLight?.smooth()) {
          const tintOut = vec3(1).toVar(), thinOut = float(1).toVar();
          If(gain.greaterThan(0), () => {
            const detail = o.leafDetail ? texture(o.leafDetail, coord).level(float(0)) : vec4(.5, .5, .5, 0);
            const blendS = gain.mul(detail.a);
            thinOut.assign(mix(float(1), detail.b.mul(-1.1).add(1.65), blendS));
            tintOut.assign(mix(vec3(1), vec3(1.10, 1.07, .68), blendS));
          });
          return mat4(vec4(baseNF, baseRF), vec4(tintOut, thinOut), vec4(0), vec4(0));
        }
        const dxLeaf = dFdx(coord).toVar(), dyLeaf = dFdy(coord).toVar();
        const dxPos = dFdx(p).toVar(), dyPos = dFdy(p).toVar();
        const nOut = baseNF.toVar(), rOut = baseRF.toVar();
        const tintOut = vec3(1).toVar(), thinOut = float(1).toVar(), glintOut = float(0).toVar();
        If(gain.greaterThan(0), () => {
          const detail = o.leafDetail ? texture(o.leafDetail, coord).grad(dxLeaf, dyLeaf) : vec4(.5, .5, .5, 0);
          const det = dxLeaf.x.mul(dyLeaf.y).sub(dxLeaf.y.mul(dyLeaf.x));
          const axis = dxPos.mul(dyLeaf.y).sub(dyPos.mul(dxLeaf.y)).mul(det.sign());
          const tangent = axis.sub(baseNF.mul(baseNF.dot(axis)));
          const t = tangent.div(tangent.length().max(1e-6));
          const b = baseNF.cross(t), handed = b.dot(dyPos.mul(dxLeaf.x).sub(dxPos.mul(dyLeaf.x))).mul(det.sign()).sign();
          const blend = gain.mul(detail.a).mul(det.abs().greaterThanEqual(1e-10).select(1, 0));
          const slopes = detail.rg.mul(255).sub(128).div(127).clamp(-1, 1);
          nOut.assign(baseNF.add(t.mul(slopes.x).add(b.mul(handed).mul(slopes.y)).mul(blend).mul(.55)).normalize());
          rOut.assign(baseRF.add(detail.a.oneMinus().mul(.14).mul(gain).mul(scalar(u.uSpecularAA))));
          thinOut.assign(mix(float(1), detail.b.mul(-1.1).add(1.65), blend));
          tintOut.assign(mix(vec3(1), vec3(1.10, 1.07, .68), blend));
          const beads = texture(u.uNoise.value, coord.mul(12)).level(float(0)).b;
          const half = light.add(view);
          const h = half.dot(half).greaterThan(1e-12).select(half, nOut.negate()).normalize();
          // Exact x^96 via 6 squarings + 1 multiply (avoids exp2(96 * log2(x))).
          const s1 = h.dot(nOut).max(0);
          const s2 = s1.mul(s1), s4 = s2.mul(s2), s8 = s4.mul(s4), s16 = s8.mul(s8), s32 = s16.mul(s16), s64 = s32.mul(s32);
          glintOut.assign(s64.mul(s32).mul(smoothstep(.78, .94, beads)));
        });
        return mat4(vec4(nOut, rOut), vec4(tintOut, thinOut), vec4(glintOut, 0, 0, 0), vec4(0));
      })();
      const row0 = leafPack.mul(vec4(1, 0, 0, 0)), row1 = leafPack.mul(vec4(0, 1, 0, 0)), row2 = leafPack.mul(vec4(0, 0, 1, 0));
      n = row0.xyz; rough = row0.w;
      const thin = row1.w, tint = row1.xyz, glint = row2.x;
      const wrap = light.dot(n).mul(.5).add(.5).clamp().mul(.12);
      const back = light.dot(view).negate().max(0).pow(3).mul(.9);
      const leafFactor = diffuseColor.rgb.mul(uniform(u.uKeyColor.value)).mul(shell).mul(light.y.max(0)).mul(perspective);
      if (envLight) {
        // Defer shadow + cloud modulation to adjustLighting so keyVisibility
        // runs once per fragment for both direct light and backlit transmission.
        leafTransBase = leafFactor.mul(tint.mul(back).add(wrap).mul(thin));
        leafPlainBase = leafFactor.mul(vec3(back.add(wrap)));
        leafGlint = uniform(u.uKeyColor.value).mul(glint).mul(wet).mul(gain);
      } else {
        // Use the same filtered key visibility as the front face. The
        // renderer supplies a scalar for the opaque shadow atlas.
        const shadowFactor = float(1).toVar();
        // r186's declaration omits the visibility argument to this hook.
        m.receivedShadowNode = ((visibility: F) => shadowFactor.assign(visibility)) as unknown as () => F;
        const visible = cloudShade(u,p.xz).mul(shadowFactor);
        const transmitted = tint.mul(back).add(wrap).mul(thin).mul(visible);
        const rim = mix(vec3(back.add(wrap)),transmitted,uniform(u.uBiome.value).x);
        leafLight = leafFactor.mul(rim).add(uniform(u.uKeyColor.value).mul(glint).mul(wet).mul(gain));
      }
    }
    if (o.fade === 'wood') {
      const fade = varying(v.slot.greaterThanEqual(4096).select(v.fade.g.max(v.fade.b),v.fade.g));
      const dither = texture(u.uNoise.value,p.xz.mul(.37).add(p.y.mul(.29))).g.mul(.6)
        .add(texture(u.uNoise.value,p.zy.mul(.83).add(.4)).b.mul(.4));
      const edge = dither.sub(fade.mul(1.25)).add(.1);
      opacity = edge.greaterThanEqual(0).select(float(1),float(0));
      color = color.mul(smoothstep(0,.05,edge).mul(.55).add(.45));
      m.alphaTest = .5;
    }
  }
  yield;
  let overlay: V3 = vec3(0);
  if (o.ground || o.territory || o.overview) {
    const territory = territoryGlowUniform(history.territory,p.xz,o.overview ? scalar(o.overview.weight) : float(0),dFdx(p.xz).length());
    overlay = o.territory ? territory.mul(diffuseColor.rgb).mul(.9) : territory;
    glow = glow.add(overlay);
  }
  const cloud = !envLight && o.cloud ? cloudShade(u,p.xz) : float(1);
  const bounce = uniform(u.uCanopyBounce.value);
  const tint = o.fade !== 'wood' || o.stone ? vec3(1) : o.log ? vec3(.94,.76,.91) : vec3(2.25,1.18,1.48);
  const localCover = smoothstep(.15,.7,gd.b).mul(smoothstep(2,17,altitude).oneMinus());
  const fill = uniform(u.uFill.value).rgb;
  const fastFoliage = !!(o.foliage && envLight && history.strategy);
  n = tslSafeSurfaceNormal(n, surfaceNormal);
  const viewNormal = fastFoliage ? null : tslSafeSurfaceNormal(cameraViewMatrix.mul(vec4(n,0)).xyz, vec3(0,0,1));
  if (envLight) m.customProgramCacheKey = () => envLight.smooth() ? 'env-s' : 'env-h';
  adjustLighting(m, l => {
    if (envLight) {
      const smoothTier = envLight.smooth();
      // Foliage (alpha-cutout) is excluded from the GTAO prepass and never uses bent normals,
      // so skip gtaoFast texture loads / depth-normal decode / fallback oct-encoding on leaves.
      const occ = !o.overview && !o.foliage ? envLight.bridge.occlusion().toVar() : vec4(.5,.5,1,1);
      const indirectVis = occ.b, contactVis = occ.a;
      const keyVis = (o.cloud
        ? (!o.overview && !o.foliage ? envLight.bridge.keyVisibility(p,n).mul(contactVis) : envLight.bridge.keyVisibility(p,n))
        : contactVis).toVar();
      const canopyBounce = o.forestAO
        ? diffuseColor.rgb.mul(bounce.xyz).mul(bounce.w).mul(localCover).mul(tint)
        : vec3(0);
      const wave1Indirect = o.forestAO
        ? l.indirectDiffuse.mul(sky).add(canopyBounce)
        : l.indirectDiffuse;
      if (!o.overview && o.ring === undefined) {
        const fastIrr = (envLight as { irradianceFast?: (pos: V3, dir: V3) => V3 }).irradianceFast ?? envLight.bridge.irradiance;
        let shIrr: V3;
        if (smoothTier) {
          shIrr = fastIrr(p,n);
        } else if (o.foliage) {
          // L0/L1 SH + hemisphere sky are linear in direction: 0.72*n + 0.18*(-n) + 0.10*up = 0.54*n + (0, 0.10, 0).
          shIrr = fastIrr(p,n.mul(.54).add(vec3(0,.10,0)));
        } else {
          shIrr = fastIrr(p,octDecodeNode(occ.xy));
        }
        const shDiffuse = diffuseColor.rgb.mul(shIrr.div(Math.PI)).add(canopyBounce);
        l.indirectDiffuse.assign(mix(wave1Indirect,shDiffuse,envLight.shReady));
      } else {
        l.indirectDiffuse.assign(wave1Indirect);
      }
      if (!o.overview && !smoothTier && !o.foliage && viewNormal) {
        l.indirectDiffuse.mulAssign(multiBounceNode(indirectVis,diffuseColor.rgb));
        const nDotV = positionViewDirection.dot(viewNormal).clamp(0,1);
        l.indirectSpecular.mulAssign(specularOcclusionNode(nDotV,indirectVis,roughness));
      }
      if (o.forestAO) l.indirectSpecular.mulAssign(sky.mul(sky));
      l.indirectDiffuse.addAssign(diffuseColor.rgb.mul(fill));
      l.directDiffuse.mulAssign(keyVis);
      l.directSpecular.mulAssign(keyVis);
      if (o.foliage) {
        l.indirectDiffuse.mulAssign(shell);
        l.directDiffuse.mulAssign(shell.mul(.45).add(.55));
        const leafVis = select(uniform(u.uBiome.value).x.greaterThan(.5),leafTransBase.mul(keyVis),leafPlainBase);
        l.directDiffuse.addAssign(smoothTier ? leafVis : leafVis.add(leafGlint));
      }
    } else {
      if (o.forestAO) {
        l.indirectDiffuse.mulAssign(sky);
        l.indirectSpecular.mulAssign(sky.mul(sky));
        l.indirectDiffuse.addAssign(diffuseColor.rgb.mul(bounce.xyz).mul(bounce.w).mul(localCover).mul(tint));
      }
      l.indirectDiffuse.addAssign(diffuseColor.rgb.mul(fill));
      if (o.cloud) {
        l.directDiffuse.mulAssign(cloud);
        l.directSpecular.mulAssign(cloud);
      }
      if (o.foliage) {
        l.indirectDiffuse.mulAssign(shell);
        l.directDiffuse.mulAssign(shell.mul(.45).add(.55));
        // Emissive is evaluated before the shadow receiver in r186. Accumulate
        // transmission only after direct(), when the filtered mask is live.
        l.directDiffuse.addAssign(leafLight);
      }
    }
    if (o.ground) {
      const damp = scalar(u.uWet);
      l.directSpecular.assign(l.directSpecular.mul(mix(float(1),sky,puddle.max(damp))).min(.35));
      l.indirectSpecular.mulAssign(damp.mul(.75).mul(puddle.oneMinus()).mul(-.35).add(1));
      If(puddle.greaterThan(.5).and(uniform(u.uBiome.value).z.greaterThan(0)),()=>{
        const r = cameraViewMatrix.transpose().mul(vec4(positionViewDirection.negate(),0)).xyz.reflect(n);
        const hit = p.xz.add(r.xz.mul(float(25).div(r.y.max(.15))));
        const q = hit.sub(uniform(u.uOrigin.value)).abs();
        const gap = smoothstep(.15,.45,r.y).mul(smoothstep(0,16,q.x.max(q.y).negate().add(GROUND_HALF)))
          .mul(smoothstep(.07,.72,groundAt(u,hit).b).oneMinus());
        const mirror = mix(vec3(.14,.23,.10),vec3(1.15),gap);
        l.indirectSpecular.mulAssign(mix(vec3(1),mirror,smoothstep(.5,.95,puddle)));
      });
    }
  });
  // MIT geometric specular AA (Toksvig / Kaplanyan, capped at SPECULAR_AA_MOST = 0.18).
  // Assigned to roughnessNode so all screen-space derivatives (dFdx/dFdy/fwidth) hoist before setupLighting branches.
  if (u.uBiome.effects.specularAA) {
    const rawR = rough;
    // Env foliage with strategy lighting bypasses lit(builder) and never consumes roughnessNode.
    rough = fastFoliage
      ? rawR
      : o.foliage && envLight
        ? Fn(() => (envLight.smooth() ? rawR : tslSpecularAA(n, rawR, positionView.z, surfaceNormal)))()
        : tslSpecularAA(n, rawR, positionView.z, surfaceNormal);
  }
  if (outputs) {
    const edge = opacity.sub(threshold).abs().lessThan(.14);
    const interior = o.wind ? .35 : .12;
    m.mrtNode = outputs({ previousWorldPosition: v.prev,
      reactive: o.foliage || o.a2c ? edge.select(float(.55),float(interior)) : 0 }) as T.MRTNode;
  }
  surfaceNormals.set(m,surfaceNormal);
  if (o.fade === 'wood' && !o.foliage && !o.a2c) solidPrepassOpacity.set(m, opacity);
  m.colorNode = vec4(tintFirst ? base : color,opacity);
  if (tintFirst) {
    const setup = m.setupDiffuseColor.bind(m);
    m.setupDiffuseColor = builder => {
      setup(builder);
      diffuseColor.rgb.assign(color);
    };
  }
  if (viewNormal) m.normalNode = viewNormal;
  m.roughnessNode = rough;
  if (o.ground) m.aoNode = ao;
  // Materialize glow (and territory dFdx(p.xz)) above setupLighting branches so derivatives stay strictly top-level.
  const hoistedGlow = glow.toVar();
  m.emissiveNode = hoistedGlow;

  // In the strategy view the canopy is a diffuse layer. Preserve shell
  // occlusion, key PCF, weather, tint and overlays, but don't integrate a
  // per-leaf microfacet lobe and two CubeUV lookups behind every cutout.
  const strategy = history.strategy;
  if (strategy && (o.foliage || o.fade === 'wood' || o.ground || o.ring !== undefined)) {
    if (envLight && o.foliage) {
      const prevModel = m.setupLightingModel.bind(m);
      m.setupLightingModel = () => {
        const model = prevModel(), indirect = model.indirect.bind(model);
        model.indirect = b => {
          const setFoliage = (envLight as { setBuildingFoliage?: (on: boolean) => boolean }).setBuildingFoliage;
          const prev = setFoliage ? setFoliage(true) : false;
          try { indirect(b); }
          finally { if (setFoliage) setFoliage(prev); }
        };
        return model;
      };
    }
    const lit = m.setupLighting.bind(m);
    const eye = cameraProjectionMatrix.mul(vec4(0,0,0,1)).w;
    if (!o.foliage) macroNormal = n;
    m.setupLighting = builder => {
      return Fn(() => {
        const baseGlow = hoistedGlow.toVar();
        const baseOverlay = o.foliage ? overlay.toVar() : baseGlow;
        const result = vec3(0).toVar();
        If(eye.equal(1),()=>{
          const v = macroNormal;
          let hemi = mix(strategy.floor,strategy.sky,v.y.mul(.5).add(.5));
          if (o.forestAO) {
            hemi = hemi.mul(sky).add(bounce.rgb.mul(bounce.w).mul(localCover).mul(tint));
          }
          const ambient = hemi.add(fill).mul(shell).mul(ao);
          const sunlight = v.dot(uniform(u.uKeyDir.value)).max(0).mul(3.4/Math.PI)
            .mul(strategy.visibility(p,v)).mul(shell.mul(.45).add(.55));
          const direct = uniform(u.uKeyColor.value).mul(sunlight).add(strategy.flash);
          // Rough dielectrics still return a broad sky lobe and a
          // low-contrast sun highlight. Attenuate both below the canopy.
          const skyVis = o.forestAO ? sky.mul(sky) : float(1);
          const reflected = strategy.reflection.mul(skyVis).mul(v.y.mul(.3).add(.7));
          const specular = direct.mul(.012).add(reflected);
          result.assign(diffuseColor.rgb.mul(ambient.add(direct)).add(specular).add(o.foliage ? baseOverlay : baseGlow));
        });
        If(eye.notEqual(1),()=>{
          let physical: V3;
          if (envLight && o.foliage) {
            const setFoliage = (envLight as { setBuildingFoliage?: (on: boolean) => boolean }).setBuildingFoliage;
            const fastIrr = (envLight as { irradianceFast?: (pos: V3, dir: V3) => V3 }).irradianceFast ?? envLight.bridge.irradiance;
            const prev = setFoliage ? setFoliage(true) : false;
            let kVis: F, shIrr: V3;
            try {
              kVis = (o.cloud ? envLight.bridge.keyVisibility(p, n) : float(1)).toVar();
              shIrr = fastIrr(p, n.mul(.54).add(vec3(0, .10, 0)));
            } finally { if (setFoliage) setFoliage(prev); }
            const cBounce = o.forestAO ? diffuseColor.rgb.mul(bounce.xyz).mul(bounce.w).mul(localCover).mul(tint) : vec3(0);
            const fallbackHemi = mix(strategy.floor, strategy.sky, n.y.mul(.5).add(.5));
            const fallbackInd = o.forestAO ? diffuseColor.rgb.mul(fallbackHemi).mul(sky).add(cBounce) : diffuseColor.rgb.mul(fallbackHemi);
            const shInd = diffuseColor.rgb.mul(shIrr.div(Math.PI)).add(cBounce);
            const indDiff = mix(fallbackInd, shInd, envLight.shReady).add(diffuseColor.rgb.mul(fill)).mul(shell);
            const sunNdotL = n.dot(uniform(u.uKeyDir.value)).max(0).mul(3.4 / Math.PI);
            const dirDiff = diffuseColor.rgb.mul(uniform(u.uKeyColor.value)).mul(sunNdotL).mul(kVis).mul(shell.mul(.45).add(.55));
            const leafVis = select(uniform(u.uBiome.value).x.greaterThan(.5), leafTransBase.mul(kVis), leafPlainBase);
            const skyVis = o.forestAO ? sky.mul(sky) : float(1);
            const spec = strategy.reflection.mul(skyVis).mul(n.y.mul(.3).add(.7));
            physical = indDiff.add(dirDiff).add(leafVis).add(leafGlint).add(spec).add(baseOverlay);
          } else {
            physical = lit(builder) as V3;
          }
          if (crownCard) {
            const ray = p.sub(cameraPosition);
            const gaps = smoothstep(-.1,.25,ray.normalize().y);
            const cluster = strategy.sky.mul(vec3(.085,.13,.055)).mul(gaps.add(1));
            const share = smoothstep(8,28,ray.length()).mul(.22);
            result.assign(mix(physical,cluster.add(baseOverlay),share));
          } else result.assign(physical);
        });
        return result;
      })();
    };
  }
  return m;
}

export interface SurfaceMaterialPool {
  readonly owner: Owner;
  readonly u: SharedUniforms;
  get(src: T.MeshStandardMaterial, key: string): T.MeshStandardNodeMaterial | undefined;
  set(src: T.MeshStandardMaterial, key: string, mat: T.MeshStandardNodeMaterial): void;
  resetSeeds(): void;
  invalidate(): void;
  clear(): void;
  readonly size: number;
}

/**
 * Long-lived pool of converted non-instanced surface materials (ground, far-ground, far-canopy, lianas)
 * keyed by source material identity and geometry attribute signature. Pooled materials bind dedicated
 * dynamic `windowBinding` nodes backed by the long-lived 1x1 seed textures (isolated from `sh`/`fog`'s
 * `u` bindings so `NodeBuilderState.bindings` bakes the 1x1 seed, never a transient window texture).
 */
export function createSurfaceMaterialPool(owner: Owner, u: SharedUniforms): SurfaceMaterialPool {
  const entries = new Map<T.MeshStandardMaterial, Map<string, T.MeshStandardNodeMaterial>>();
  const all: T.MeshStandardNodeMaterial[] = [];
  const heightNode = bindings.get(u.uHeight);
  const groundNode = bindings.get(u.uGround);
  const heightSeed = heightNode?.value ?? u.uHeight.value;
  const groundSeed = groundNode?.value ?? u.uGround.value;
  const patchSeedOnBuild = (node: ReturnType<typeof windowBinding> | undefined, seed: T.Texture) => {
    if (!node) return;
    const raw = ((node as unknown as { node?: T.TextureNode }).node ?? node) as T.TextureNode & { __seedPatched?: boolean };
    if (raw.__seedPatched) return;
    raw.__seedPatched = true;
    const origSetup = raw.setup.bind(raw);
    raw.setup = (builder) => {
      // Ensure every NodeBuilder.build() bakes the long-lived 1x1 seed texture into
      // NodeBuilderState.bindings so later windows cloning bind groups never revive a disposed window map.
      raw.value = seed;
      return origSetup(builder);
    };
  };
  patchSeedOnBuild(heightNode, heightSeed);
  patchSeedOnBuild(groundNode, groundSeed);
  const resetSeeds = () => {
    if (heightNode) heightNode.value = heightSeed;
    if (groundNode) groundNode.value = groundSeed;
  };
  return {
    owner,
    u,
    get(src, key) { return entries.get(src)?.get(key); },
    set(src, key, mat) {
      let bucket = entries.get(src);
      if (!bucket) entries.set(src, bucket = new Map());
      if (!bucket.has(key)) all.push(mat);
      bucket.set(key, mat);
    },
    resetSeeds,
    invalidate() {
      resetSeeds();
      for (let i = 0; i < all.length; i++) all[i].needsUpdate = true;
    },
    clear() {
      resetSeeds();
      entries.clear();
      all.length = 0;
    },
    get size() { return all.length; },
  };
}

function surfacePoolKey(mesh: T.Mesh, hasOutputs: boolean): string | null {
  if (mesh.userData.shadowOnly) return null;
  if ((mesh as T.InstancedMesh).isInstancedMesh) return null;
  if (sweepDescriptor(mesh.geometry)) return null;
  const g = mesh.geometry;
  return `${hasOutputs ? 1 : 0}:${g.hasAttribute('aObj') ? 1 : 0}:${g.hasAttribute('aCrown') ? 1 : 0}:${g.hasAttribute('aBarkUv') ? 1 : 0}:${g.hasAttribute('color') ? 1 : 0}`;
}

export function* installSurfaces(win: EnvWindow, u: SharedUniforms, history: EnvHistory, outputs?: SceneOutputs,
                                 pool?: SurfaceMaterialPool, windowLocalGround = false) {
  const meshes: T.Mesh[] = [];
  const originals = new Map<T.Mesh, T.MeshStandardMaterial>();
  for (const group of [win.terrain.group,win.vegetation.group]) group.traverse(obj => {
    if (!(obj instanceof T.Mesh)) return;
    meshes.push(obj);
    if (!obj.userData.shadowOnly && obj.material.isMeshStandardMaterial) originals.set(obj,obj.material);
  });
  for (const obj of meshes) {
    const src = originals.get(casterSources.get(obj) ?? obj);
    if (!src) continue;
    if (obj.userData.shadowOnly) {
      obj.layers.set(1);
      obj.onBeforeRender = obj.onAfterRender = () => {};
    }
    const localGround = windowLocalGround && obj.name === 'ground';
    const key = pool && !localGround ? surfacePoolKey(obj, !!outputs) : null;
    if (pool && key !== null) {
      const cached = pool.get(src, key);
      if (cached) {
        obj.material = cached;
      } else {
        const built = yield* surfaceSteps(obj,src,pool.u,history,pool.owner,outputs);
        pool.set(src, key, built);
        obj.material = built;
      }
      // Pooled materials outlive individual Field windows under pool.owner; dispatch the mesh's
      // own dispose event on window retirement so Three releases RenderObjects and private UBOs
      // without disposing the shared material.
      win.owner.own({
        dispose() {
          (obj as unknown as { dispatchEvent(event: { type: string }): void }).dispatchEvent({ type: 'dispose' });
        },
      });
    } else {
      const material = yield* surfaceSteps(obj,src,u,history,win.owner,outputs);
      if (localGround) {
        // Even distinct materials share Three's builder state when their cache keys match.
        const layoutKey = material.customProgramCacheKey.bind(material);
        const windowKey = `:ground:${material.uuid}`;
        material.customProgramCacheKey = () => layoutKey() + windowKey;
      }
      obj.material = material;
    }
    yield;
  }
}
