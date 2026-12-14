import { blade, basis, seeded, Shape, tau } from './kibale-botany.ts';
import { add, cross, dot, mix, mul, sub, unit, type Vec3 } from './pack-glb.ts';
import { byte, coverageAtCutoff, image, linear, srgb, type Image, type Pyramid } from './pack-textures.ts';
import { textureRows, type SurfaceInput, type TextureJob } from './kibale-surfaces.ts';

const archetypes = [
  ['ficus-mucuso', 0.40, 1.35, 7], ['ficus', 0.55, 1.15, 6], ['uvariopsis', 0.62, 0.80, 3],
  ['pseudospondias', 0.45, 1.15, 5], ['chrysophyllum', 0.58, 0.95, 4], ['pterygota', 0.36, 1.25, 6],
  ['mimusops', 0.52, 1.00, 5], ['celtis', 0.50, 0.95, 4], ['column', 0.50, 0.90, 4],
  ['narrow', 0.65, 0.80, 3], ['dome', 0.50, 1.00, 5], ['spread', 0.38, 1.15, 5],
] as const;

export function octDirection(u: number, v: number): Vec3 {
  const x = 2 * u - 1, z = 2 * v - 1;
  const y = 1 - Math.abs(x) - Math.abs(z);
  if (y >= 0) return unit([x, y, z]);
  return unit([(1 - Math.abs(z)) * Math.sign(x || 1), y, (1 - Math.abs(x)) * Math.sign(z || 1)]);
}

function octNormal(n: Vec3): [number, number] {
  const l1 = Math.abs(n[0]) + Math.abs(n[1]) + Math.abs(n[2]);
  const x = n[0] / l1, z = n[2] / l1;
  return n[1] < 0
    ? [0.5 + 0.5 * (1 - Math.abs(z)) * Math.sign(x || 1), 0.5 + 0.5 * (1 - Math.abs(x)) * Math.sign(z || 1)]
    : [0.5 + 0.5 * x, 0.5 + 0.5 * z];
}

interface Triangle { p: Vec3[]; color: Vec3; normal: Vec3; ao: number }
interface Crown { triangles: Triangle[]; center: Vec3; radius: number }

function crown(index: number): Crown {
  const [id, depth, width, count] = archetypes[index];
  const triangles: Triangle[] = [];
  for (let lobe = 0; lobe < count; lobe++) {
    const random = seeded(id, index, `lobe/${lobe}`);
    const angle = lobe * 2.399963 + index * 0.31;
    const spread = index === 8 || index === 9 || index === 2 ? 0.42 : 0.67;
    const shell = lobe === 0 ? 0.08 : mix(0.56, 1, random()) * width * spread;
    const center: Vec3 = [Math.cos(angle) * shell, (random() - 0.5) * depth * 0.8 + (lobe === 0 ? depth * 0.73 : 0), Math.sin(angle) * shell];
    const radius: Vec3 = [width * mix(0.33, 0.48, random()), depth * mix(0.54, 0.86, random()),
      width * mix(0.35, 0.51, random())];
    for (let i = 0; i < 54; i++) {
      const r = seeded(id, index, `lobe/${lobe}/blade/${i}`);
      const y = 1 - 2 * (i + 0.5) / 54;
      const a = i * 2.399963 + r() * 0.27;
      const shellFactor = mix(0.60, 1, r());
      const d: Vec3 = [Math.sqrt(1 - y * y) * Math.cos(a), y, Math.sqrt(1 - y * y) * Math.sin(a)];
      const root = add(center, [radius[0] * d[0] * shellFactor, radius[1] * d[1] * shellFactor, radius[2] * d[2] * shellFactor]);
      const [axis, side] = basis(d);
      const angle = r() * tau;
      const facing = add(mul(axis, Math.cos(angle)), mul(side, Math.sin(angle)));
      const along = unit(add(facing, mul(d, mix(-0.26, 0.58, r()))));
      const widthFactor = index === 6 || index === 9 ? 0.43 : 0.58;
      const length = mix(0.15, 0.31, r()) * width;
      const shape = new Shape();
      blade(shape, { root, along, crosswise: cross(d, facing), length, width: widthFactor * length,
        fold: 0.36, bow: 0.19, twist: mix(-0.4, 0.4, r()), joints: 1, slot: 0, arc: 0 });
      const tone = mix(0.69, 1.22, r());
      const color: Vec3 = index === 6 ? [0.045, 0.096, 0.032] : [0.064, 0.145, 0.039];
      for (let j = 0; j < shape.indices.length; j += 3) {
        const p = shape.indices.slice(j, j + 3).map(vertex => shape.vertices[vertex].p);
        const face = unit(cross(sub(p[1], p[0]), sub(p[2], p[0])));
        const normal = unit(add(mul(face, dot(d, face) < 0 ? -0.55 : 0.55), mul(d, 0.45)));
        triangles.push({ p, color: mul(color, tone), normal, ao: mix(0.55, 1, shellFactor) });
      }
    }
  }
  const bounds: [Vec3, Vec3] = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  for (const tri of triangles) for (const p of tri.p) for (let axis = 0; axis < 3; axis++) {
    bounds[0][axis] = Math.min(bounds[0][axis], p[axis]);
    bounds[1][axis] = Math.max(bounds[1][axis], p[axis]);
  }
  const center = mul(add(...bounds), 0.5);
  let radius = 0;
  for (const tri of triangles) for (const p of tri.p) radius = Math.max(radius, Math.hypot(...sub(p, center)));
  return { triangles, center, radius: radius * 1.035 };
}

function rasterize(source: Crown, ray: Vec3, tile: number, guard: number): [Image, Image] {
  // Each grid sample is one of the four coverage samples of the output texel.
  const size = 2 * (tile - 2 * guard);
  const [right, up] = basis(ray);
  const zBuffer = new Float32Array(size * size).fill(-Infinity);
  const face = new Int32Array(size * size).fill(-1);
  const edge = (a: Vec3, b: Vec3, x: number, y: number) => (x - a[0]) * (b[1] - a[1]) - (y - a[1]) * (b[0] - a[0]);
  source.triangles.forEach((tri, i) => {
    const projected = tri.p.map(point => {
      const p = sub(point, source.center);
      return [size * (0.5 + dot(right, p) / (2 * source.radius)),
        size * (0.5 - dot(up, p) / (2 * source.radius)), dot(ray, p)] as Vec3;
    });
    const [a, b, c] = projected;
    const area = edge(a, b, c[0], c[1]);
    if (Math.abs(area) < 0.00001) return;
    const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const maxX = Math.min(size - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const minY = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const maxY = Math.min(size - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      const w = edge(b, c, x + 0.5, y + 0.5) / area;
      const t = edge(c, a, x + 0.5, y + 0.5) / area;
      const s = 1 - w - t;
      if (Math.min(w, t, s) < 0) continue;
      const depth = w * a[2] + t * b[2] + s * c[2];
      const index = y * size + x;
      if (depth > zBuffer[index]) {
        zBuffer[index] = depth;
        face[index] = i;
      }
    }
  });
  const ac = image(tile), nd = image(tile);
  for (let y = 0; y < size / 2; y++) for (let x = 0; x < size / 2; x++) {
    const sample = (2 * y * size) + 2 * x;
    let count = 0, front = 0, ao = 0;
    let color: Vec3 = [0, 0, 0], n: Vec3 = [0, 0, 0];
    for (const index of [sample, sample + 1, sample + size, sample + size + 1]) {
      if (face[index] < 0) continue;
      const tri = source.triangles[face[index]];
      count++;
      color = add(color, tri.color);
      n = add(n, tri.normal);
      front += zBuffer[index];
      ao += tri.ao;
    }
    if (!count) continue;
    const output = ((y + guard) * tile + x + guard) * 4;
    ac.pixels.set([...color.map(value => byte(srgb(value / count))), byte(count / 4)], output);
    nd.pixels.set([...octNormal(unit(n)).map(byte), byte(0.5 - front / (2 * source.radius * count)), byte(ao / count)], output);
  }
  return [ac, nd];
}

function dilate(ac: Image, nd: Image): void {
  const side = ac.width;
  const seen = new Uint8Array(side * side);
  const queue = new Uint32Array(seen.length);
  let end = 0;
  for (let i = 0; i < seen.length; i++) if (ac.pixels[i * 4 + 3] > 0) {
    queue[end++] = i;
    seen[i] = 1;
  }
  for (let cursor = 0; cursor < end; cursor++) {
    const i = queue[cursor], x = i % side;
    for (const next of [x > 0 ? i - 1 : -1, x < side - 1 ? i + 1 : -1, i - side, i + side]) {
      if (seen[next] !== 0) continue;
      seen[next] = 1;
      queue[end++] = next;
      ac.pixels.set(ac.pixels.subarray(i * 4, i * 4 + 3), next * 4);
      nd.pixels.set(nd.pixels.subarray(i * 4, i * 4 + 4), next * 4);
    }
  }
}

function reduce(ac: Image, nd: Image): [Image, Image] {
  const size = ac.width / 2;
  const a = image(size), n = image(size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const first = 2 * y * ac.width + 2 * x;
    let opacity = 0, depth = 0, ao = 0;
    let color: Vec3 = [0, 0, 0], normal: Vec3 = [0, 0, 0];
    for (const i of [first, first + 1, first + ac.width, first + ac.width + 1]) {
      const p = i * 4, alpha = ac.pixels[p + 3] / 255;
      color = add(color, mul([linear(ac.pixels[p] / 255), linear(ac.pixels[p + 1] / 255), linear(ac.pixels[p + 2] / 255)], alpha));
      normal = add(normal, mul(octDirection(nd.pixels[p] / 255, nd.pixels[p + 1] / 255), alpha));
      opacity += alpha;
      depth += alpha * nd.pixels[p + 2] / 255;
      ao += alpha * nd.pixels[p + 3] / 255;
    }
    if (opacity === 0) continue;
    const output = (y * size + x) * 4;
    a.pixels.set([...color.map(value => byte(srgb(value / opacity))), byte(opacity / 4)], output);
    n.pixels.set([...octNormal(unit(normal)).map(byte), byte(depth / opacity), byte(ao / opacity)], output);
  }
  return [a, n];
}

function filteredNormals(ac: Image, nd: Image, eye: Vec3, block = 4): Image {
  const output = image(nd.width, nd.height);
  output.pixels.set(nd.pixels);
  // Average object-space vectors before oct encoding. Each footprint stays inside its view tile.
  for (let y0 = 0; y0 < nd.height; y0 += block) for (let x0 = 0; x0 < nd.width; x0 += block) {
    let normal: Vec3 = [0, 0, 0];
    for (let y = y0; y < Math.min(y0 + block, nd.height); y++) for (let x = x0; x < Math.min(x0 + block, nd.width); x++) {
      const offset = (y * nd.width + x) * 4;
      const weight = ac.pixels[offset + 3];
      if (weight > 0) normal = add(normal, mul(octDirection(nd.pixels[offset] / 255, nd.pixels[offset + 1] / 255), weight));
    }
    const mean = dot(normal, normal) > 0 ? unit(normal) : eye;
    const [nx, ny] = octNormal(mean).map(byte);
    for (let y = y0; y < Math.min(y0 + block, nd.height); y++) for (let x = x0; x < Math.min(x0 + block, nd.width); x++) {
      const offset = (y * nd.width + x) * 4;
      output.pixels[offset] = nx;
      output.pixels[offset + 1] = ny;
    }
  }
  return output;
}

function coveredSamples(source: Image) {
  return source.pixels.reduce((sum,value,i)=>sum+Number((i&3)===3&&value>=128),0);
}

function alphaForEncoding(source: Image, eligible: boolean): Image {
  const output = image(source.width, source.height);
  output.pixels.set(source.pixels);
  if (!eligible) return output;
  for (let i = 3; i < output.pixels.length; i += 4) {
    const alpha = output.pixels[i];
    // Two separated alpha palettes keep the same cutoff classification after ETC1S.
    output.pixels[i] = alpha >= 128 ? 255 : 0;
  }
  coverageAtCutoff(output, source, 1, 1, 64);
  return output;
}

function matchCaptureCoverage(output: Image, high: Image, target: number) {
  coverageAtCutoff(output,high,1,1,64,true);
  // Multiple texels can land at the same quantized alpha. Resolve ties at the
  // cutoff in raster order so the coarse capture matches the fine footprint.
  const offsets = Array.from({length:output.width*output.height},(_,i)=>4*i+3);
  offsets.sort((a,b)=>output.pixels[b]-output.pixels[a] || a-b);
  for (const [rank,offset] of offsets.entries()) {
    if (rank < target) output.pixels[offset] = Math.max(128,output.pixels[offset]);
    else output.pixels[offset] = Math.min(127,output.pixels[offset]);
  }
}

function copyTile(from: Image, to: Image, column: number, row: number): void {
  for (let line = 0; line < from.height; line++) {
    const offset = ((row * from.height + line) * to.width + column * from.width) * 4;
    to.pixels.set(from.pixels.subarray(line * from.width * 4, (line + 1) * from.width * 4), offset);
  }
}

export function impostorJobs(input: SurfaceInput) {
  const crowns = archetypes.map((_, i) => crown(i));
  const jobs: TextureJob[] = [];
  for (const tile of [48, 24]) {
    const ac: Pyramid[] = [], corrected: Pyramid[] = [], nd: Pyramid[] = [];
    for (const source of crowns) {
      const allocate = () => Array.from({ length: 4 }, (_, level) => image((tile * 8) >> level));
      const color = allocate(), coverageCorrected = allocate(), data = allocate();
      for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) {
        const eye = octDirection((u + 0.5) / 8, (v + 0.5) / 8);
        let [a,n] = rasterize(source,eye,48,4);
        let target = coveredSamples(a);
        if (tile === 24) {
          const high = a;
          [a,n] = reduce(a,n);
          target = Math.round(target/4);
          if (target >= 64) matchCaptureCoverage(a,high,target);
        }
        for (let level = 0; level < 4; level++) {
          if (level > 0) {
            const previous = a;
            target = Math.round(coveredSamples(previous)/4);
            [a, n] = reduce(a, n);
            coverageAtCutoff(a, previous, 1, 1, 64, true);
          }
          dilate(a, n);
          const encodedColor = alphaForEncoding(a, target >= 64 && coveredSamples(a) >= 64);
          copyTile(a, color[level], u, v);
          copyTile(encodedColor, coverageCorrected[level], u, v);
          copyTile(filteredNormals(encodedColor, n, eye), data[level], u, v);
        }
      }
      // Filter in the physical encoder grid. At the last levels a block may
      // straddle views, so average object-space directions across its visible samples.
      for (let level=1;level<4;level++) data[level] = filteredNormals(color[level],data[level],[0,1,0]);
      ac.push(color); corrected.push(coverageCorrected); nd.push(data);
    }
    const rows = textureRows(input).filter(({ row }) => row[0].startsWith(`crown_${tile * 8}_`));
    jobs.push(...rows.map(({ row, tier, group }): TextureJob => ({
      row, pyramid: row[4] === 'AC' ? ac : nd, tier, group,
      ...(row[4] === 'ND' ? { masks: ac } : { correctedCoverage: corrected }),
    })));
  }
  return { jobs, metadata: { atlas: [8, 8], samplesPerPixel: 4, maxMip: 3, orientation: 'rd',
    layers: crowns.map(({ center, radius }, index) => ({ id: archetypes[index][0], center, radius })) } };
}
