import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { canonical, invariant, runTool } from './canonical.ts';
import type { Tools } from './verify.ts';

export type Vec3 = [number, number, number];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const unit = (a: Vec3): Vec3 => mul(a, 1 / (Math.hypot(...a) || 1));
export const clamp = (a: number, min = 0, max = 1) => Math.max(min, Math.min(max, a));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const lerp = (a: Vec3, b: Vec3, t: number): Vec3 => add(a, mul(sub(b, a), t));

export interface Vertex {
  p: Vec3;
  n: Vec3;
  uv: [number, number];
  tangent: Vec3;
  sign: -1 | 1;
  crown: Vec3;
  transfer: number;
  arc: number;
  flutter: number;
  ao: number;
  slot: number;
}

export interface MeshRange {
  name: string;
  slot: number;
  vertices: Vertex[];
  indices: number[];
  supportTriangles: number;
  wind: number;
  scale: Vec3;
}

export type DrawRange = [string, number, number, number, number, number,
  number, number, number, number, number, number, number, number, number, number, number, number];

export const meshExtensions = ['EXT_meshopt_compression', 'KHR_mesh_quantization'] as const;
export const vertexStride = 32;

const helperSource = String.raw`
#include <algorithm>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <vector>
#include "meshoptimizer.h"

// The host lock requires a little-endian arm64 builder.
static std::vector<unsigned char> prepare(const std::vector<unsigned char>& source, size_t stride) {
    const unsigned char* cursor = source.data();
    uint32_t header[3];
    memcpy(header, cursor, sizeof(header));
    cursor += sizeof(header);
    size_t vertex_bytes = header[0] * stride, index_bytes = header[1] * 2;
    size_t range_bytes = header[2] * 5 * sizeof(uint32_t);
    if (sizeof(header) + range_bytes + vertex_bytes + index_bytes != source.size()) return {};
    const unsigned char* vertices = cursor + range_bytes;
    const unsigned char* indices = vertices + vertex_bytes;
    std::vector<unsigned char> prepared(vertex_bytes + index_bytes);
    for (size_t i = 0; i < header[2]; ++i) {
        uint32_t range[5];
        memcpy(range, cursor + i * sizeof(range), sizeof(range));
        uint32_t first_vertex = range[0], vertex_count = range[1];
        uint32_t first_index = range[2], index_count = range[3], prefix = range[4];
        if (first_vertex + vertex_count > header[0] || first_index + index_count > header[1] ||
            prefix > index_count || prefix % 3 || index_count % 3) return {};
        std::vector<unsigned int> original(index_count), ordered(index_count);
        for (size_t j = 0; j < index_count; ++j) {
            uint16_t index;
            memcpy(&index, indices + (first_index + j) * 2, 2);
            if (index < first_vertex || index >= first_vertex + vertex_count) return {};
            original[j] = index - first_vertex;
        }
        if (prefix) meshopt_optimizeVertexCache(ordered.data(), original.data(), prefix, vertex_count);
        if (index_count > prefix) {
            meshopt_optimizeVertexCache(ordered.data() + prefix, original.data() + prefix, index_count - prefix, vertex_count);
        }
        size_t count = meshopt_optimizeVertexFetch(prepared.data() + first_vertex * stride, ordered.data(),
            index_count, vertices + first_vertex * stride, vertex_count, stride);
        if (count != vertex_count) return {};
        for (size_t j = 0; j < index_count; ++j) {
            uint16_t index = uint16_t(first_vertex + ordered[j]);
            memcpy(prepared.data() + vertex_bytes + (first_index + j) * 2, &index, 2);
        }
    }
    return prepared;
}

int main(int argc, char** argv) {
    if (argc != 5) return 1;
    size_t stride = std::strtoul(argv[4], nullptr, 10);
    if (stride < 4 || stride > 256 || stride % 4) return 1;
    FILE* file = fopen(argv[2], "rb");
    if (!file) return 2;
    fseek(file, 0, SEEK_END);
    long bytes = ftell(file);
    if (bytes <= 0) return 3;
    rewind(file);
    std::vector<unsigned char> source(bytes);
    if (fread(source.data(), 1, bytes, file) != size_t(bytes)) return 4;
    fclose(file);
    std::vector<unsigned char> output;
    size_t length = 0;
    if (strcmp(argv[1], "PREPARE") == 0) {
        output = prepare(source, stride);
        length = output.size();
    } else if (strcmp(argv[1], "ATTRIBUTES") == 0) {
        if (bytes % stride) return 5;
        size_t count = bytes / stride;
        meshopt_encodeVertexVersion(0);
        output.resize(meshopt_encodeVertexBufferBound(count, stride));
        length = meshopt_encodeVertexBuffer(output.data(), output.size(), source.data(), count, stride);
    } else if (strcmp(argv[1], "TRIANGLES") == 0) {
        if (bytes % 6) return 6;
        std::vector<unsigned int> indices(bytes / 2);
        unsigned int max_index = 0;
        for (size_t i = 0; i < indices.size(); ++i) {
            indices[i] = source[2*i] | (source[2*i+1] << 8);
            if (indices[i] > max_index) max_index = indices[i];
        }
        meshopt_encodeIndexVersion(1);
        output.resize(meshopt_encodeIndexBufferBound(indices.size(), max_index + 1));
        length = meshopt_encodeIndexBuffer(output.data(), output.size(), indices.data(), indices.size());
    }
    if (!length) return 7;
    file = fopen(argv[3], "wb");
    if (!file) return 8;
    bool failed = fwrite(output.data(), 1, length, file) != length;
    return fclose(file) || failed;
}
`;

type MeshoptMode = 'ATTRIBUTES' | 'TRIANGLES';

export function meshoptEncoder(tools: Tools, scratch: string) {
  const cpp = join(scratch, 'meshopt.cpp');
  const exe = join(scratch, 'meshopt');
  const input = join(scratch, 'meshopt-input');
  const output = join(scratch, 'meshopt-output');
  writeFileSync(cpp, helperSource);
  runTool('clang++', ['-std=c++17', '-O2', '-I', tools.meshoptimizer.includeDir,
    cpp, tools.meshoptimizer.libMeshoptPath, '-o', exe]);
  return (data: Buffer, mode: MeshoptMode | 'PREPARE', stride = vertexStride) => {
    writeFileSync(input, data);
    runTool(exe, [mode, input, output, String(stride)]);
    return readFileSync(output);
  };
}

export function writeGlb(json: object, bin: Buffer): Buffer {
  const document = Buffer.from(canonical(json));
  const jsonSize = (document.length + 3) & ~3;
  const binSize = (bin.length + 3) & ~3;
  const file = Buffer.alloc(28 + jsonSize + binSize);
  file.write('glTF', 0);
  file.writeUInt32LE(2, 4);
  file.writeUInt32LE(file.length, 8);
  file.writeUInt32LE(jsonSize, 12);
  file.write('JSON', 16);
  file.fill(0x20, 20, 20 + jsonSize);
  document.copy(file, 20);
  file.writeUInt32LE(binSize, 20 + jsonSize);
  file.write('BIN\0', 24 + jsonSize);
  bin.copy(file, 28 + jsonSize);
  return file;
}

export function readGlb(file: Buffer): { json: unknown; bin: Buffer } {
  invariant(file.toString('ascii', 0, 4) === 'glTF' && file.readUInt32LE(4) === 2 &&
    file.readUInt32LE(8) === file.length && file.toString('ascii', 16, 20) === 'JSON', 'Invalid GLB header');
  const end = 20 + file.readUInt32LE(12);
  invariant(file.toString('ascii', end + 4, end + 8) === 'BIN\0' &&
    file.readUInt32LE(end) === file.length - end - 8, 'Invalid GLB binary chunk');
  return { json: JSON.parse(file.toString('utf8', 20, end)), bin: file.subarray(end + 8) };
}

function packVertex(out: Buffer, offset: number, vertex: Vertex): void {
  const { p, n, tangent, sign, crown, transfer, arc, flutter, ao, slot, uv } = vertex;
  invariant(p.every(Number.isFinite) && Number.isInteger(slot) && slot >= 0 && slot <= 12, 'Invalid vertex');
  const snorm = (value: number) => Math.round(127 * clamp(value, -1, 1));
  const unorm = (value: number) => Math.round(255 * clamp(value));
  for (let i = 0; i < 3; i++) {
    out.writeFloatLE(Math.fround(Math.round(p[i] * 1e6) / 1e6), offset + 4 * i);
    out.writeInt8(snorm(n[i]), offset + 12 + i);
    out.writeInt8(snorm(tangent[i]), offset + 20 + i);
    out.writeInt8(snorm(crown[i]), offset + 24 + i);
  }
  out.writeUInt16LE(Math.round(clamp(uv[0]) * 65535), offset + 16);
  out.writeUInt16LE(Math.round(clamp(uv[1]) * 65535), offset + 18);
  out.writeInt8(127 * sign, offset + 23);
  out.writeInt8(snorm(transfer), offset + 27);
  out.writeUInt8(unorm(arc), offset + 28);
  out.writeUInt8(unorm(flutter), offset + 29);
  out.writeUInt8(unorm(ao), offset + 30);
  out.writeUInt8(slot, offset + 31);
}

export function meshBounds(bytes: Buffer, first: number, count: number): [Vec3, Vec3] {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = first; i < first + count; i++) {
    for (let axis = 0; axis < 3; axis++) {
      const p = bytes.readFloatLE(i * vertexStride + axis * 4);
      min[axis] = Math.min(min[axis], p);
      max[axis] = Math.max(max[axis], p);
    }
  }
  return [min, max];
}

export async function packGlb(group: string, meshes: MeshRange[], encode: ReturnType<typeof meshoptEncoder>) {
  const count = meshes.reduce((total, mesh) => total + mesh.vertices.length, 0);
  const indexCount = meshes.reduce((total, mesh) => total + mesh.indices.length, 0);
  invariant(count <= 65535 && count > 0 && indexCount > 0 && indexCount % 3 === 0, 'Invalid aggregate mesh size');
  const vertices = Buffer.alloc(count * vertexStride);
  const indices = Buffer.alloc(indexCount * 2);
  let vertex = 0;
  let index = 0;
  const ranges: DrawRange[] = [];
  for (const mesh of meshes) {
    mesh.vertices.forEach((point, i) => packVertex(vertices, (vertex + i) * vertexStride, point));
    mesh.indices.forEach((local, i) => {
      invariant(Number.isInteger(local) && local >= 0 && local < mesh.vertices.length, `Index overflow: ${mesh.name}`);
      indices.writeUInt16LE(vertex + local, (index + i) * 2);
    });
    const [min, max] = meshBounds(vertices, vertex, mesh.vertices.length);
    ranges.push([mesh.name, vertex, mesh.vertices.length, index, mesh.indices.length, mesh.slot,
      ...min, ...max, ...mesh.scale, mesh.wind, 0, mesh.supportTriangles]);
    vertex += mesh.vertices.length;
    index += mesh.indices.length;
  }

  const prepareHeader = Buffer.alloc(12 + ranges.length * 20);
  prepareHeader.writeUInt32LE(count, 0);
  prepareHeader.writeUInt32LE(indexCount, 4);
  prepareHeader.writeUInt32LE(ranges.length, 8);
  ranges.forEach((range, i) => {
    for (const [j, value] of [range[1], range[2], range[3], range[4], 3 * range[17]].entries()) {
      prepareHeader.writeUInt32LE(value, 12 + i * 20 + j * 4);
    }
  });
  const prepared = encode(Buffer.concat([prepareHeader, vertices, indices]), 'PREPARE');
  invariant(prepared.length === vertices.length + indices.length, 'Meshopt changed prepared stream lengths');
  const packedVertices = prepared.subarray(0, vertices.length);
  const packedIndices = prepared.subarray(vertices.length);
  const triangleKey = (points: string[]) => {
    const rotations = points.map((_, i) => points.slice(i).concat(points.slice(0, i)).join(''));
    return rotations.sort()[0];
  };
  const keys = (range: DrawRange, pointBytes: Buffer, indexBytes: Buffer, support: boolean) => {
    const [start, end] = support ? [range[3], range[3] + 3 * range[17]] : [range[3] + 3 * range[17], range[3] + range[4]];
    const result: string[] = [];
    for (let i = start; i < end; i += 3) {
      const points = [i, i + 1, i + 2].map(j => {
        const offset = indexBytes.readUInt16LE(j * 2) * vertexStride;
        return pointBytes.toString('hex', offset, offset + vertexStride);
      });
      result.push(triangleKey(points));
    }
    return result.sort().join('');
  };
  for (const range of ranges) for (const support of [true, false]) {
    invariant(keys(range, vertices, indices, support) === keys(range, packedVertices, packedIndices, support),
      `Mesh preparation changed oriented triangles: ${range[0]}`);
  }
  const v = encode(packedVertices, 'ATTRIBUTES');
  const i = encode(packedIndices, 'TRIANGLES');
  invariant(v[0] === 0xa0 && i[0] === 0xe1, 'Unexpected Meshopt bitstream version');
  const iOffset = (v.length + 3) & ~3;
  const bin = Buffer.alloc(iOffset + i.length);
  v.copy(bin);
  i.copy(bin, iOffset);
  await MeshoptDecoder.ready;
  const decodedV = Buffer.alloc(vertices.length);
  const decodedI = Buffer.alloc(indices.length);
  MeshoptDecoder.decodeGltfBuffer(decodedV, count, vertexStride, v, 'ATTRIBUTES', 'NONE');
  MeshoptDecoder.decodeGltfBuffer(decodedI, indexCount, 2, i, 'TRIANGLES', 'NONE');
  invariant(decodedV.equals(packedVertices), 'Meshopt changed vertex bytes');
  for (let offset = 0; offset < indices.length; offset += 6) {
    const before = [0, 2, 4].map(lane => packedIndices.readUInt16LE(offset + lane));
    const after = [0, 2, 4].map(lane => decodedI.readUInt16LE(offset + lane));
    invariant(before.some((_, turn) => after.every((value, lane) => value === before[(lane + turn) % 3])),
      'Meshopt changed oriented triangles');
  }
  const [min, max] = meshBounds(decodedV, 0, count);
  const accessor = (byteOffset: number, componentType: number, type: string, normalized = false) => ({
    bufferView: 0, byteOffset, componentType, type, count, ...(normalized && { normalized }),
  });
  const ext = (byteOffset: number, byteLength: number, byteStride: number, length: number, mode: MeshoptMode) => ({
    EXT_meshopt_compression: { buffer: 0, byteOffset, byteLength, byteStride, count: length, mode, filter: 'NONE' },
  });
  const glb = writeGlb({
    asset: { version: '2.0' },
    extensionsUsed: meshExtensions, extensionsRequired: meshExtensions,
    buffers: [{ byteLength: bin.length }, {
      byteLength: vertices.length + indices.length, extensions: { EXT_meshopt_compression: { fallback: true } },
    }],
    bufferViews: [
      { buffer: 1, byteOffset: 0, byteLength: vertices.length, byteStride: vertexStride, target: 34962,
        extensions: ext(0, v.length, vertexStride, count, 'ATTRIBUTES') },
      { buffer: 1, byteOffset: vertices.length, byteLength: indices.length, target: 34963,
        extensions: ext(iOffset, i.length, 2, indexCount, 'TRIANGLES') },
    ],
    accessors: [
      { ...accessor(0, 5126, 'VEC3'), min, max }, accessor(12, 5120, 'VEC3', true),
      accessor(16, 5123, 'VEC2', true), accessor(20, 5120, 'VEC4', true),
      accessor(24, 5120, 'VEC4', true), accessor(28, 5121, 'VEC4', true),
      { bufferView: 1, componentType: 5123, count: indexCount, type: 'SCALAR' },
    ],
    meshes: [{
      name: group, extras: { kibale: { version: 1, stride: vertexStride, ranges } },
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2, TANGENT: 3, _CROWN: 4, _BEND: 5 },
        indices: 6, mode: 4,
      }],
    }],
    nodes: [{ name: group, mesh: 0 }], scenes: [{ nodes: [0] }], scene: 0,
  }, bin);
  return { glb, ranges, vertices: count, triangles: indexCount / 3, decodedBytes: vertices.length + indices.length,
    bounds: [...min, ...max] };
}
