import * as T from 'three/webgpu';
import {
  Fn, attribute, cameraPosition, clamp, float, mix, modelWorldMatrix, mrt, normalLocal, normalView, positionViewDirection, positionGeometry,
  positionLocal, positionWorld, smoothstep, texture, textureLoad, uniform, uv, varying, varyingProperty,
  vec2, vec3, vec4, wgslFn,
} from 'three/tsl';
import { EYE } from '../creatures/body';
import { PARAM_TEXEL } from '../creatures/rig';
import { GROUND_HALF, HEIGHT_HALF, Owner } from '../env/shared';
import type { Terrain } from '../env/terrain';
import type { createMotion } from './traa';

// These two source materials expose their generated data only in the uniform
// binding hook. Read that binding once. No GLSL is compiled or used by WebGPU.
export function sourceTexture(material: T.Material, name: 'uLitter' | 'uBones') {
  const uniforms: Record<string, { value: T.Texture }> = {};
  Reflect.apply(material.onBeforeCompile, material, [{ uniforms, vertexShader: '', fragmentShader: '' }]);
  const data = uniforms[name]?.value;
  if (!data?.isTexture) throw new Error(`Missing scene texture ${name}`);
  return data as T.DataTexture;
}

const skin = wgslFn(`
fn w7Skin(bones: texture_2d<f32>, slot: f32, indices: vec4f, weights: vec4f) -> mat4x4f {
  var result = mat4x4f();
  for (var i = 0; i < 4; i++) {
    let x = i32(indices[i]+0.5)*4;
    let y = i32(slot);
    result += mat4x4f(textureLoad(bones,vec2i(x,y),0),textureLoad(bones,vec2i(x+1,y),0),
                      textureLoad(bones,vec2i(x+2,y),0),textureLoad(bones,vec2i(x+3,y),0))*weights[i];
  }
  return result;
}`);

export function createMaterials(motion: ReturnType<typeof createMotion>, owner: Owner) {
  const wind = uniform(new T.Vector4()), lastWind = uniform(new T.Vector4());
  const horizon = uniform(new T.Color()), zenith = uniform(new T.Color());
  const light = uniform(new T.Vector3()), lightColor = uniform(new T.Color());
  const focus = uniform(new T.Vector4());
  // Keep the camera-to-subject corridor clear without touching simulation or picking.
  function clearance() {
    const axis = focus.xyz.sub(cameraPosition);
    const along = positionWorld.sub(cameraPosition).dot(axis).div(axis.dot(axis).max(0.01)).clamp();
    const radial = positionWorld.distance(cameraPosition.add(axis.mul(along)));
    return smoothstep(1.35, 1.85, radial).max(focus.w.oneMinus());
  }
  const sky = owner.own(new T.MeshBasicNodeMaterial({ side: T.BackSide, depthWrite: false, fog: false }));
  const ray = positionWorld.sub(cameraPosition).normalize();
  sky.colorNode = mix(horizon, zenith, ray.y.max(0).sqrt())
    .add(lightColor.mul(ray.dot(light).max(0).pow(900)));

  const tile = uniform(new T.Vector2());
  function water(terrain: Terrain) {
    const material = new T.MeshStandardNodeMaterial({ roughness: 0.29 });
    const p = positionWorld.xz;
    const map = p.sub(vec2(...terrain.origin));
    const ground = texture(terrain.heightTexture, map.add(HEIGHT_HALF + 0.5).div(2 * HEIGHT_HALF + 1)).r;
    const depth = positionWorld.y.sub(ground).max(0);
    const cover = texture(terrain.groundTexture, map.div(GROUND_HALF * 2).add(0.5)).b;
    const flow = wind.x.mul(0.034);
    const slopes = terrain.waterSlopes!;
    const waves = texture(slopes, p.mul(0.13).add(vec2(flow, 0))).rg
      .add(texture(slopes, p.mul(0.31).sub(vec2(0, flow))).ba).sub(1).mul(0.13);
    const n = vec3(waves.x, 1, waves.y).normalize();
    const fresnel = float(1).sub(ray.dot(n).abs().clamp()).pow(5).mul(0.91).add(0.035);
    const reflection = ray.reflect(n);
    const skyLight = mix(horizon, zenith, reflection.y.clamp());
    const trees = vec3(0.045, 0.086, 0.046).mul(horizon);
    const reflected = mix(skyLight, trees, cover.add(0.14).clamp());
    const bottom = mix(vec3(0.095, 0.069, 0.036), vec3(0.012, 0.049, 0.041), smoothstep(0, 0.5, depth));
    material.colorNode = bottom.mul(fresnel.oneMinus());
    material.emissiveNode = reflected.add(lightColor.mul(reflection.dot(light).max(0).pow(260))).mul(fresnel);
    return material;
  }

  function ground(terrain: Terrain, source: T.Material) {
    const material = new T.MeshStandardNodeMaterial({ roughness: 0.91 });
    const litter = sourceTexture(source, 'uLitter');
    const p = positionWorld.xz;
    const mask = texture(terrain.groundTexture, p.sub(vec2(...terrain.origin)).div(GROUND_HALF * 2).add(0.5));
    const leaves = mix(texture(litter, p.div(2.4)).rgb, texture(litter, p.div(6.1).add(0.37)).rgb, 0.4);
    const moss = leaves.mul(vec3(0.6, 1.18, 0.58));
    const forest = mix(leaves, moss, smoothstep(0.38, 0.88, mask.b).mul(0.65));
    const grain = leaves.r.mul(3).add(0.57).clamp(0.5, 1.4);
    const path = mix(forest, vec3(0.18, 0.119, 0.068).mul(grain), smoothstep(0.1, 0.83, mask.g));
    material.colorNode = mix(path, vec3(0.045, 0.032, 0.021).mul(grain), smoothstep(0.32, 0.92, mask.r))
      .mul(mask.b.mul(-0.42).add(1)).mul(attribute('aGroundAO', 'float').mul(-0.55).add(1));
    return material;
  }

  function animated(material: T.MeshStandardNodeMaterial) {
    const old = varyingProperty('vec3');
    material.mrtNode = mrt({ motionDepth: motion.motion(old) });
    return old;
  }

  function foliage(map: T.Texture, crown: boolean, near?: Terrain, litter = false) {
    const m = new T.MeshStandardNodeMaterial({ side: T.DoubleSide, roughness: 0.79, alphaTest: 0.46 });
    const old = animated(m);
    // Lattice positions stay fixed until they wrap outside the faded tile.
    const local = Fn(() => {
      if (!near) return positionLocal;
      const cell = attribute('aSeed', 'vec4');
      const rel = cell.xy.mul(64).sub(tile).add(32).mod(64).sub(32);
      const xz = tile.add(rel);
      const q = xz.sub(vec2(...near.origin));
      const y = texture(near.heightTexture, q.add(HEIGHT_HALF + 0.5).div(2 * HEIGHT_HALF + 1)).level(float(0)).r;
      const trail = texture(near.groundTexture, q.div(2 * GROUND_HALF).add(0.5)).level(float(0)).g;
      const fade = smoothstep(18, 30, rel.length()).oneMinus().mul(smoothstep(0.38, 0.54, y))
        .mul(smoothstep(0.15, 0.55, trail).oneMinus());
      return positionLocal.mul(fade).add(vec3(xz.x, y.add(litter ? 0.02 : -0.04), xz.y));
    })();
    const seed = crown ? attribute('aCrown', 'vec4').xz : local.xz;
    const sway = (state: typeof wind) => {
      if (litter) return local;
      const phase = seed.dot(vec2(0.63, 0.46)).add(state.x.mul(1.5));
      const ripple = local.x.mul(2.2).add(state.x.mul(3)).sin().mul(0.22);
      const amount = phase.sin().add(ripple).mul(state.w).mul(crown ? 0.32 : 0.07);
      return local.add(vec3(state.y, 0.08, state.z).mul(amount));
    };
    // Use the same clump for both samples, even after culling reorders instances.
    m.positionNode = Fn(() => {
      old.assign(modelWorldMatrix.mul(vec4(sway(lastWind), 1)).xyz);
      return sway(wind);
    })();
    const leaf = texture(map, uv());
    m.colorNode = leaf.rgb.mul(vec3(1.04, 0.89, 1.03));
    const distance = positionWorld.distance(cameraPosition);
    const clear = smoothstep(0.8, 2.5, distance);
    const gap = clearance();
    m.opacityNode = leaf.a.mul(clear).mul(gap);
    m.map = map; // the shadow override reads the same alpha cutout
    return m;
  }

  function body(bones: T.DataTexture, previous: T.DataTexture) {
    const m = owner.own(new T.MeshStandardNodeMaterial());
    const old = animated(m);
    const slot = attribute('aSlot', 'float');
    const pose = (data: T.Texture) => skin(texture(data), slot, attribute('aSkinIndex', 'vec4'),
      attribute('aSkinWeight', 'vec4')) as T.Node<'mat4'>;
    m.positionNode = Fn(() => {
      const bind = vec4(positionGeometry, 1);
      const matrix = pose(bones).toVar();
      old.assign(pose(previous).mul(bind).xyz);
      normalLocal.assign(matrix.mul(vec4(normalLocal, 0)).xyz.normalize());
      return matrix.mul(bind).xyz;
    })();
    const param = (offset: number) => varying(textureLoad(bones, vec2(PARAM_TEXEL + offset, slot)));
    const fur = param(0), bare = param(1), blink = param(3).z;
    const p = positionGeometry;
    const eyeDistance = vec3(p.x.abs(), p.y, p.z).distance(vec3(...EYE.c));
    const eye = smoothstep(EYE.r, EYE.r + 0.002, eyeDistance).oneMinus().mul(blink.oneMinus());
    const strands = p.dot(vec3(620, 43, 407)).sin().mul(0.18).add(1);
    const coat = fur.rgb.mul(strands).add(vec3(0.008, 0.007, 0.006));
    const skinColor = mix(coat, bare.rgb, clamp(attribute('aRegA', 'vec4').x, 0, 1));
    m.colorNode = mix(skinColor, vec3(0.008, 0.004, 0.002), eye);
    const fuzz = normalView.dot(positionViewDirection).abs().oneMinus().pow(3);
    m.emissiveNode = vec3(0.042, 0.051, 0.064).mul(horizon).mul(fuzz.add(0.46)).mul(eye.oneMinus());
    m.roughnessNode = mix(0.78, 0.1, eye);
    return m;
  }

  return { sky, water, tile, clearance, ground, foliage, body, wind, lastWind, horizon, zenith, light, lightColor, focus };
}
