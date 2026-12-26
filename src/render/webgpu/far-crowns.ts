import * as T from 'three/webgpu';
import {
  attribute, cameraPosition, cameraProjectionMatrix, cameraViewMatrix, float, fract, mix,
  positionGeometry, smoothstep, uniform, vec2, vec3, vec4, varying,
} from 'three/tsl';
import { treeCrown, type Crown192 } from '../env/canopy-composition';
import type { FieldEnv } from '../env/field-env';
import { createBaseHeight } from '../env/terrain';
import { FIELD_TREE_REACH } from '../env/vegetation';
import type { Owner } from '../env/shared';
import { crown192Nodes } from './tsl-overview';
import type { SceneOutputs, V3 } from './tsl-env';

const REACH = 450, CAPACITY = 2048;

// Surface shading still fills the ring between visible crowns and after they
// become subpixel. The cards use the same real-tree records as the canopy map.
export function createFarCrowns(field: FieldEnv, seed: number, owner: Owner, outputs?: SceneOutputs) {
  const geometry = owner.own(new T.InstancedBufferGeometry());
  geometry.setIndex([0,1,2,0,2,3]);
  geometry.setAttribute('position', new T.Float32BufferAttribute([-1,-1,0, 1,-1,0, 1,1,0, -1,1,0],3));
  const centers = new T.InstancedBufferAttribute(new Float32Array(CAPACITY * 4),4).setUsage(T.DynamicDrawUsage);
  const shapes = new T.InstancedBufferAttribute(new Float32Array(CAPACITY * 4),4).setUsage(T.DynamicDrawUsage);
  geometry.setAttribute('crownCenter',centers);
  geometry.setAttribute('crownShape',shapes);
  geometry.instanceCount = 0;
  const fallback = owner.own(new T.MeshBasicNodeMaterial());
  const mesh = new T.Mesh<T.InstancedBufferGeometry,T.NodeMaterial>(geometry,fallback);
  mesh.name = 'far-crown-impostors';
  mesh.visible = mesh.frustumCulled = false;
  const terrain = createBaseHeight(seed), viewHeight = uniform(1);
  let lastX = Infinity, lastZ = Infinity, current: Crown192 | null = null;
  owner.own({ dispose: () => { if (mesh.material !== fallback) mesh.material.dispose(); } });

  function material(pack: Crown192) {
    const m = new T.MeshStandardNodeMaterial({ side: T.DoubleSide, roughness: .9, alphaTest: .5 });
    const center = attribute('crownCenter','vec4'), shape = attribute('crownShape','vec4');
    const projected = cameraViewMatrix.mul(vec4(center.xyz,1));
    const ortho = cameraProjectionMatrix.mul(vec4(0,0,0,1)).w.equal(1);
    const fromCamera = center.xyz.sub(cameraPosition);
    const parallel = cameraViewMatrix.transpose().mul(vec4(0,0,1,0)).xyz;
    const eye = ortho.select(parallel,fromCamera.negate().normalize()) as V3;
    const upAxis = eye.y.abs().greaterThan(.9).select(vec3(0,0,1),vec3(0,1,0)) as V3;
    const right = upAxis.cross(eye).normalize();
    const up = eye.cross(right);
    const q = positionGeometry.xy;
    const offset = right.mul(q.x).add(up.mul(q.y));
    m.positionNode = center.xyz.add(offset.mul(center.w));
    const c = shape.y, s = shape.z;
    const local = (v: V3) => vec3(v.x.mul(c).add(v.z.mul(s)),v.y,v.z.mul(c).sub(v.x.mul(s)));
    const depth = ortho.select(float(1),projected.z.negate().max(.01));
    const projectionY = cameraProjectionMatrix.mul(vec4(0,1,0,0)).y;
    const diameter = varying(viewHeight.mul(center.w).mul(projectionY).div(depth).abs());
    const crown = crown192Nodes(pack,varying(shape.x),varying(local(eye)),varying(local(offset)),diameter);
    const born = varying(shape.w);
    const coverage = crown.coverage.mul(born).mul(smoothstep(6,16,diameter));
    // Dither in local atlas coordinates so the transition remains tied to a crown.
    const threshold = fract(q.mul(44).floor().dot(vec2(.75487766,.56984029))).mul(.62).add(.16);
    m.alphaTestNode = threshold;
    m.colorNode = vec4(crown.color.mul(mix(float(.58),float(1),crown.occlusion)),coverage);
    const n = crown.normal, cs = varying(c), sn = varying(s);
    const worldNormal = vec3(n.x.mul(cs).sub(n.z.mul(sn)),n.y,n.z.mul(cs).add(n.x.mul(sn)));
    m.normalNode = cameraViewMatrix.mul(vec4(worldNormal,0)).xyz.normalize();
    if (outputs) m.mrtNode = outputs({ reactive: .45 }) as T.MRTNode;
    return m;
  }

  function update(pack: Crown192 | null, ox: number, oz: number, heightPx: number, visible: boolean) {
    mesh.visible = !!pack && visible;
    if (pack !== current) {
      if (mesh.material !== fallback) mesh.material.dispose();
      mesh.material = pack ? material(pack) : fallback;
      current = pack;
    }
    if (!mesh.visible) return;
    viewHeight.value = heightPx;
    if (ox === lastX && oz === lastZ) return;
    lastX = ox; lastZ = oz;
    const records = field.treesNear(ox,oz,REACH).map(tree => ({
      tree, distance: Math.hypot(tree.position[0]-ox,tree.position[2]-oz),
    })).filter(({ distance }) => distance > FIELD_TREE_REACH && distance < REACH)
      .sort((a,b) => a.distance-b.distance || a.tree.id-b.tree.id);
    const count = Math.min(CAPACITY,records.length);
    for (let i = 0; i < count; i++) {
      const { tree, distance } = records[i], c = treeCrown(seed,tree);
      const radius = c.radius;
      centers.setXYZW(i,c.x,terrain(c.x,c.z) + c.height - radius*.42,c.z,radius);
      const coverage = T.MathUtils.smoothstep(distance,FIELD_TREE_REACH,FIELD_TREE_REACH+22) *
        (1-T.MathUtils.smoothstep(distance,REACH-45,REACH));
      shapes.setXYZW(i,c.layer,Math.cos(c.yaw),Math.sin(c.yaw),coverage);
    }
    geometry.instanceCount = count;
    for (const a of [centers,shapes]) {
      a.clearUpdateRanges(); a.addUpdateRange(0,count*4); a.needsUpdate = true;
    }
  }

  return { mesh, update };
}
