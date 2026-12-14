import { BIND, BONES, BONE_COUNT, FACS_NAMES, PARENT, POSE_SIZE, ROW_ABI, ROW_TEXELS,
  type Morph } from '../../src/render/creatures/rig.ts';
import { packedAsset } from './build.ts';
import { invariant } from './canonical.ts';
import { morphNormals, morphTargets } from './chimp-facs.ts';
import { type Part, seamFlag } from './chimp-geometry.ts';
import { canonicalVertex, type Family, morphHash, rigHash, round, type Vertex } from './chimp-rig.ts';
import { clamp, meshExtensions, meshoptEncoder, packCharacterGlb, type CharacterDocument, type CharacterStream,
  type Vec3 } from './pack-glb.ts';
import { withinBytes } from './verify.ts';

const ushort = (value: number) => Math.round(clamp(value) * 65535);
const snorm8 = (value: number) => Math.round(clamp(value, -1, 1) * 127);
const unorm8 = (value: number) => Math.round(clamp(value) * 255);
const snorm16 = (value: number) => Math.round(clamp(value, -1, 1) * 32767);

function positionBounds(vertices: Vertex[]) {
  const low: Vec3 = [Infinity, Infinity, Infinity], high: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const { p } of vertices) for (let axis = 0; axis < 3; axis++) {
    low[axis] = Math.min(low[axis], p[axis]);
    high[axis] = Math.max(high[axis], p[axis]);
  }
  return { low, high };
}

export async function packFamily(family: Family, morph: Morph, lod: 0 | 3, parts: Part[],
  landmarks: Record<string, number | number[]>, ranges: Record<string, object>, encode: ReturnType<typeof meshoptEncoder>,
  portrait = false) {
  const canonicalParts = parts.map(part => ({ ...part, vertices: part.vertices.map(v => canonicalVertex(v, morph)) }));
  const { low, high } = positionBounds(canonicalParts.flatMap(part => part.vertices));
  const offset = low.map((n, i) => round((n + high[i]) / 2)) as Vec3;
  const scale = Math.ceil(1e6 * Math.max(...high.map((n, i) => Math.max(n - offset[i], offset[i] - low[i])))) / 1e6;
  const stride = lod === 0 ? 24 : 32;
  const streams: CharacterStream[] = [];
  const accessors: object[] = [];
  const morphRanges: Record<string, { vertexCount: number }> = {};
  const accessor = (bufferView: number, byteOffset: number, count: number, componentType: number, type: string,
    normalized = false, limits?: { min: Vec3; max: Vec3 }) => {
    accessors.push({ bufferView, byteOffset, count, componentType, type, ...(normalized ? { normalized } : {}), ...limits });
    return accessors.length - 1;
  };
  const meshes = canonicalParts.map(part => {
    const targets = lod === 3 ? morphTargets(part, family.id === 1) : [];
    const vertices = part.vertices.length;
    const moving = new Uint8Array(vertices);
    const deltas = targets.map(target => target.delta.map((delta, j): Vec3 => {
      const quantized = delta.map(d => snorm16(d / scale)) as Vec3;
      if (quantized.some(Boolean)) moving[j] = 1;
      return quantized;
    }));
    const order = Array.from({ length: vertices }, (_, j) => j);
    if (targets.length) order.sort((a, b) => moving[b] - moving[a] || a - b);
    const remap = new Uint32Array(vertices);
    order.forEach((v, j) => { remap[v] = j; });
    const bytes = Buffer.alloc(vertices * stride);
    const min: Vec3 = [32767, 32767, 32767], max: Vec3 = [-32767, -32767, -32767];
    for (const [j, src] of order.entries()) {
      const v = part.vertices[src], o = j * stride;
      for (let axis = 0; axis < 3; axis++) {
        const quantized = snorm16((v.p[axis] - offset[axis]) / scale);
        bytes.writeInt16LE(quantized, o + axis * 2);
        bytes.writeInt8(snorm8(v.n[axis]), o + 8 + axis);
        min[axis] = Math.min(min[axis], quantized);
        max[axis] = Math.max(max[axis], quantized);
      }
      bytes.writeUInt16LE(v.part, o + 6);
      bytes[o + 11] = unorm8(v.fur);
      if (lod === 3) {
        invariant(v.tangent, `Missing tangent in ${part.name}`);
        for (const [axis, value] of v.tangent.entries()) bytes.writeInt8(snorm8(value), o + 12 + axis);
      }
      const uv = o + (lod === 0 ? 12 : 16);
      bytes.writeUInt16LE(ushort(v.uv[0]), uv);
      bytes.writeUInt16LE(ushort(v.uv[1]), uv + 2);
      bytes.set(v.joints, uv + 4);
      bytes.set(v.weights, uv + 8);
      if (v.uvRoot) {
        bytes.writeUInt16LE(ushort(v.uvRoot[0]), o + 28);
        bytes.writeUInt16LE(ushort(v.uvRoot[1]), o + 30);
      } else if (lod === 3) {
        bytes[o + 28] = (j * 73 + (family.id + 1) * 23) & 255;
        bytes[o + 29] = unorm8(v.fur * clamp((v.p[1] - .72) / .30));
        bytes[o + 30] = unorm8(v.ao);
      }
    }
    const view = streams.length;
    streams.push({ data: bytes, stride, target: 34962 });
    const attribute = (offset: number, componentType: number, type: string, normalized = false, limits?: { min: Vec3; max: Vec3 }) =>
      accessor(view, offset, vertices, componentType, type, normalized, limits);
    const uv = lod === 0 ? 12 : 16;
    const attributes: Record<string, number> = {
      POSITION: attribute(0, 5122, 'VEC3', true, { min, max }),
      _PART: attribute(6, 5123, 'SCALAR'),
      NORMAL: attribute(8, 5120, 'VEC3', true),
      _FURLEN: attribute(11, 5121, 'SCALAR', true),
      TEXCOORD_0: attribute(uv, 5123, 'VEC2', true),
      JOINTS_0: attribute(uv + 4, 5121, 'VEC4'),
      WEIGHTS_0: attribute(uv + 8, 5121, 'VEC4', true),
    };
    if (lod === 3) {
      attributes.TANGENT = attribute(12, 5120, 'VEC4', true);
      if (part.name === 'groom') attributes.TEXCOORD_1 = attribute(28, 5123, 'VEC2', true);
      else attributes._AUX = attribute(28, 5121, 'VEC4', true);
    }
    const indexBytes = Buffer.alloc(part.indices.length * 2);
    for (const [j, index] of part.indices.entries()) indexBytes.writeUInt16LE(remap[index], j * 2);
    const indexAccessor = accessor(streams.length, 0, part.indices.length, 5123, 'SCALAR');
    streams.push({ data: indexBytes, stride: 2, target: 34963 });
    if (targets.length) morphRanges[part.name] = { vertexCount: moving.reduce((n, v) => n + v, 0) };
    const attributesByTarget = targets.map((target, k) => {
      const delta = Buffer.alloc(vertices * 12), normals = morphNormals(part, target.delta);
      const min: Vec3 = [0, 0, 0], max: Vec3 = [0, 0, 0];
      let peak = 0;
      for (const [j, src] of order.entries()) {
        const d = deltas[k][src];
        invariant(!(part.vertices[src].part & seamFlag) || d.every(value => value === 0), 'Morph crosses face seam');
        for (let axis = 0; axis < 3; axis++) {
          delta.writeInt16LE(d[axis], j * 12 + 2 * axis);
          delta.writeInt8(d.some(Boolean) ? snorm8(normals[src][axis]) : 0, j * 12 + 8 + axis);
          min[axis] = Math.min(min[axis], d[axis]);
          max[axis] = Math.max(max[axis], d[axis]);
        }
        peak = Math.max(peak, Math.hypot(...d));
      }
      invariant(peak > 0, `Empty target ${family.name}/${part.name}/${target.name}`);
      const view = streams.length;
      streams.push({ data: delta, stride: 12 });
      return { POSITION: accessor(view, 0, vertices, 5122, 'VEC3', true, { min, max }),
        NORMAL: accessor(view, 8, vertices, 5120, 'VEC3', true) };
    });
    return {
      name: part.name,
      primitives: [{ attributes, indices: indexAccessor, material: part.name === 'groom' ? 1 : 0,
        ...(targets.length ? { targets: attributesByTarget } : {}) }],
      ...(targets.length ? { extras: { targetNames: targets.map(target => target.name) }, weights: targets.map(() => 0) } : {}),
    };
  });
  const joints = BONES.map((_, i) => i + 1);
  const inverse = Buffer.alloc(BONE_COUNT * 64);
  const jointNodes = BONES.map((name, i) => {
    const parent = PARENT[i];
    const translation = [0, 1, 2].map(axis => round(BIND[i * 3 + axis] - (parent < 0 ? 0 : BIND[parent * 3 + axis])));
    const children = joints.filter(node => PARENT[node - 1] === i);
    for (let axis = 0; axis < 3; axis++) {
      inverse.writeFloatLE(scale, i * 64 + axis * 20);
      inverse.writeFloatLE(offset[axis] - BIND[i * 3 + axis], i * 64 + 48 + axis * 4);
    }
    inverse.writeFloatLE(1, i * 64 + 60);
    return { name, translation, ...(children.length ? { children } : {}) };
  });
  const inverseAccessor = accessor(streams.length, 0, BONE_COUNT, 5126, 'MAT4');
  streams.push({ data: inverse });
  const nodesWithMesh = meshes.map((part, i) => ({ name: part.name, mesh: i, skin: 0 }));
  const name = portrait ? 'portrait-bust' : `${['male', 'female', 'juv', 'infant'][family.id]}-lod${lod}`;
  const document: CharacterDocument = {
    accessors, meshes, nodes: [{ name, children: [1, ...meshes.map((_, i) => 1 + BONE_COUNT + i)],
      extras: { chimpbench: { format: 'chimpbench-chimp-family', version: 2, boneCount: BONE_COUNT,
        rowAbi: ROW_ABI, poseSize: POSE_SIZE, rowTexels: ROW_TEXELS,
        family: { id: family.id, name: family.name, ref: family.ref, refMorphHash: morphHash(morph) },
        rigHash, facs: FACS_NAMES, lod, quant: { scale, offset }, parts: parts.map(part => part.name),
        ranges: { ...ranges, morph: morphRanges }, landmarks, zones: [
          { name: 'lip', c: [.25, .375], r: [.11, .033], rot: 0, feather: .03 },
          { name: 'swell', c: [.625, .9375], r: [.105, .05], rot: 0, feather: .02 },
        ], generator: 'scripts/assets/build-chimps.ts', license: 'original procedural geometry of the chimpbench project' } } },
    ...jointNodes, ...nodesWithMesh],
    skins: [{ skeleton: 1, inverseBindMatrices: inverseAccessor, joints }],
    materials: [
      { pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 } },
      { alphaMode: 'MASK', alphaCutoff: .5, doubleSided: true,
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 } },
    ],
    scenes: [{ nodes: [0] }], scene: 0,
  };
  const bytes = await packCharacterGlb(document, streams, rigHash, encode);
  const vertices = parts.reduce((sum, part) => sum + part.vertices.length, 0);
  const triangles = parts.reduce((sum, part) => sum + part.indices.length / 3, 0);
  const decodedBytes = streams.reduce((sum, stream) => sum + stream.data.length, 0);
  withinBytes(name, bytes.length, lod === 3 ? 860_000 : portrait ? 130_000 : family.lod0Bytes);
  invariant(portrait ? vertices < 6000 : lod === 3 ? vertices - parts.at(-1)!.vertices.length <= 28_000 : vertices <= 10_000,
    `Vertex budget: ${name} (${vertices})`);
  return packedAsset({
    id: portrait ? 'chimp/portrait-bust' : `chimp/${family.name}/lod${lod}`, owner: 'char',
    group: portrait ? 'chimp/portrait' : lod === 3 ? `chimp/${family.name}` : 'chimp/lod0',
    kind: 'glb', tier: lod === 3 || portrait ? 2 : 1, directory: 'models/chimp', filename: name + '.glb',
    mesh: { vertices, triangles, requiredExtensions: meshExtensions, decodedBytes, rigHash }, lod,
    bounds: [...low, ...high].map(round),
  }, bytes);
}
