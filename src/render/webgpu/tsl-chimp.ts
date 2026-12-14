// Chimpanzee materials of the WebGPU scene.
import * as T from 'three/webgpu';
import {
  Fn, attribute, clamp, mix, mrt, normalLocal, normalView, positionGeometry, positionViewDirection, smoothstep, texture, textureLoad,
  varying, varyingProperty, vec2, vec3, vec4, wgslFn,
} from 'three/tsl';
import { EYE } from '../creatures/body';
import { ROW } from '../creatures/rig';
import type { LightBridge } from './env-bridge-stub';
import { sceneOutputs } from './webgpu-post';

const skin = wgslFn(`
fn chimpSkin(bones: texture_2d<f32>, slot: f32, indices: vec4f, weights: vec4f) -> mat4x4f {
  var result = mat4x4f();
  for (var i = 0; i < 4; i++) {
    let x = i32(indices[i]+0.5)*4;
    let y = i32(slot);
    result += mat4x4f(textureLoad(bones,vec2i(x,y),0),textureLoad(bones,vec2i(x+1,y),0),
                      textureLoad(bones,vec2i(x+2,y),0),textureLoad(bones,vec2i(x+3,y),0))*weights[i];
  }
  return result;
}`);

export function createChimpBody(bones: T.DataTexture, previous: T.DataTexture, light: LightBridge) {
  const m = new T.MeshStandardNodeMaterial();
  const old = varyingProperty('vec3');
  m.mrtNode = mrt({ motionDepth: sceneOutputs({ previousWorldPosition: old }) });
  const slot = attribute('aSlot', 'float');
  const pose = (data: T.Texture) => skin(texture(data), slot, attribute('aSkinIndex', 'vec4'), attribute('aSkinWeight', 'vec4')) as T.Node<'mat4'>;
  m.positionNode = Fn(() => {
    const bind = vec4(positionGeometry, 1);
    const matrix = pose(bones).toVar();
    old.assign(pose(previous).mul(bind).xyz);
    normalLocal.assign(matrix.mul(vec4(normalLocal, 0)).xyz.normalize());
    return matrix.mul(bind).xyz;
  })();
  const param = (texel: number) => varying(textureLoad(bones, vec2(texel, slot)));
  const fur = param(ROW.P0), bare = param(ROW.P1), blink = param(ROW.P3).z;
  const p = positionGeometry;
  const eyeDistance = vec3(p.x.abs(), p.y, p.z).distance(vec3(...EYE.c));
  const eye = smoothstep(EYE.r, EYE.r + 0.002, eyeDistance).oneMinus().mul(blink.oneMinus());
  const strands = p.dot(vec3(620, 43, 407)).sin().mul(0.18).add(1);
  const coat = fur.rgb.mul(strands).add(vec3(0.008, 0.007, 0.006));
  const skinColor = mix(coat, bare.rgb, clamp(attribute('aRegA', 'vec4').x, 0, 1));
  m.colorNode = mix(skinColor, vec3(0.008, 0.004, 0.002), eye);
  const fuzz = normalView.dot(positionViewDirection).abs().oneMinus().pow(3);
  m.emissiveNode = vec3(0.042, 0.051, 0.064).mul(light.irradiance(positionGeometry, vec3(0, 1, 0))).mul(fuzz.add(0.46)).mul(eye.oneMinus());
  m.roughnessNode = mix(0.78, 0.1, eye);
  return m;
}
