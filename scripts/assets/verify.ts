import { copyFileSync, mkdirSync, existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { directRun, invariant, runTool, sha256 } from './canonical.ts';

export const pagesLimit = 26_214_400;
export const geometryLimit = 2_621_440;
export const toolchainHash = 'e6c3ecc41c541633d06bd316fdeef4fdc3f83037eb91497f04228ba90787b4a4';
export const toolsDirectory = () => join(homedir(), '.cache/chimpbench/tools');
export const defaultCache = () => join(toolsDirectory(), '../asset-cache');

interface ToolchainLock {
  schemaVersion: 1;
  host: { os: string; arch: string };
  tools: {
    node: { path: string; sha256: string };
    ktx: { path: string; binaryPath: string; binarySha256: string; dylibs: { name: string; sha256: string }[] };
    meshoptimizer: {
      gltfpackPath: string; gltfpackBinarySha256: string; libMeshoptPath: string;
      libMeshoptSha256: string; includeDir: string;
    };
    cwebp: { path: string; resolvedPath: string; sha256: string };
  };
}

export const imageDecoder = {
  name: 'FFmpeg', version: '7.1.1', sha256: '7697b094387e2918821fe7480c73f5d44543817096e9d5b5fafe58ecd6912569',
};

export function verifyDigest(file: string, expected: string): void {
  invariant(existsSync(file), `Missing pinned file: ${basename(file)}`);
  invariant(sha256(readFileSync(file)) === expected, `Pinned digest mismatch: ${basename(file)}`);
}

export function verifyTools(file = join(toolsDirectory(), 'toolchain-lock.json')) {
  verifyDigest(file, toolchainHash);
  const lock = JSON.parse(readFileSync(file, 'utf8')) as ToolchainLock;
  const { node, ktx, meshoptimizer, cwebp } = lock.tools;
  invariant(process.platform === lock.host.os && process.arch === lock.host.arch && process.version === 'v22.19.0' &&
    process.env.LC_ALL === 'C' && process.env.TZ === 'UTC', 'Use Darwin arm64, Node v22.19.0, LC_ALL=C and TZ=UTC');
  invariant(realpathSync(process.execPath) === realpathSync(node.path), 'Node executable does not match the lock');
  verifyDigest(node.path, node.sha256);
  invariant(realpathSync(ktx.path) === ktx.binaryPath && realpathSync(cwebp.path) === cwebp.resolvedPath,
    'Encoder executable does not match the lock');
  verifyDigest(ktx.path, ktx.binarySha256);
  for (const library of ktx.dylibs) verifyDigest(join(dirname(ktx.binaryPath), '../lib', library.name), library.sha256);
  verifyDigest(cwebp.path, cwebp.sha256);
  verifyDigest(meshoptimizer.gltfpackPath, meshoptimizer.gltfpackBinarySha256);
  verifyDigest(meshoptimizer.libMeshoptPath, meshoptimizer.libMeshoptSha256);
  invariant(runTool(ktx.path, ['--version']).toString().trim() === 'ktx version: v4.4.2' &&
    runTool(meshoptimizer.gltfpackPath, ['-v']).toString().trim() === 'gltfpack 0.24' &&
    runTool(cwebp.path, ['-version', '-long']).toString().trim() === '1.6.0\nlibsharpyuv: 0.4.2',
  'Unexpected encoder version');
  const ffmpeg = (process.env.PATH ?? '').split(':').map(path => join(path, 'ffmpeg')).find(path => existsSync(path));
  invariant(ffmpeg, 'Missing pinned FFmpeg PNG decoder');
  verifyDigest(ffmpeg, imageDecoder.sha256);
  invariant(runTool(ffmpeg, ['-version']).toString().startsWith('ffmpeg version 7.1.1 '), 'Unexpected FFmpeg version');
  return { ktx: ktx.path, cwebp: cwebp.path, meshoptimizer, ffmpeg };
}

export type Tools = ReturnType<typeof verifyTools>;

export function withinBytes(label: string, bytes: number, limit = pagesLimit): void {
  invariant(Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= limit, `${label}: ${bytes} B exceeds ${limit} B`);
}

export function walkFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    invariant(entry.isDirectory() || entry.isFile(), `Unexpected deployed entry: ${path}`);
    return entry.isDirectory() ? walkFiles(path) : [path];
  }).sort();
}

// S3.2 Pages staging excludes the frozen browser provider's emitted ONNX runtime.
// Pin its contents so a different oversized asset cannot pass under the same name.
const frozenOrt = {
  bytes: 26_861_777,
  sha256: '49871f5a4409519797e127440868a6d1923339d9185907f301a5b2a1d90af082',
};

export function checkTree(directory: string, { pagesStaging = false } = {}) {
  let bytes = 0;
  let largest = 0;
  const files = walkFiles(directory);
  const excluded: { file: string; bytes: number }[] = [];
  for (const path of files) {
    const size = statSync(path).size;
    const file = relative(directory, path);
    if (pagesStaging && size === frozenOrt.bytes && dirname(file) === 'assets' &&
        /^ort-wasm-[\w.-]+\.wasm$/.test(basename(file)) &&
        sha256(readFileSync(path)) === frozenOrt.sha256) {
      excluded.push({ file, bytes: size });
      continue;
    }
    withinBytes(path, size);
    largest = Math.max(largest, size);
    bytes += size;
  }
  return { files: files.length - excluded.length, bytes, largest, excluded };
}

export function stagePagesBuild(source: string, destination: string, builtAfter: number, entrypoints = ['index.html']) {
  invariant(Number.isFinite(builtAfter) && builtAfter > 0 && !existsSync(destination), 'Delivery staging requires a build timestamp and fresh destination');
  invariant(entrypoints.length > 0 && entrypoints.every(file => /^(?:[a-z0-9-]+\/)*[a-z0-9-]+\.html$/.test(file)),
    'Delivery staging requires relative HTML entrypoints');
  for (const file of entrypoints) {
    const entry = join(source, file);
    invariant(existsSync(entry) && statSync(entry).isFile() && statSync(entry).mtimeMs >= builtAfter,
      `Missing or stale build entrypoint: ${entry}`);
  }
  const raw = checkTree(source, { pagesStaging: true });
  invariant(raw.files > 0 && raw.excluded.length === 1, `Expected the single S3.2 exclusion in ${source}`);
  const excluded = new Set(raw.excluded.map(entry => entry.file));
  const files = walkFiles(source);
  mkdirSync(destination);
  for (const path of files) {
    const file = relative(source, path);
    if (excluded.has(file)) continue;
    const output = join(destination, file);
    mkdirSync(dirname(output), { recursive: true });
    copyFileSync(path, output);
  }
  const staged = checkTree(destination);
  invariant(staged.files === raw.files && staged.bytes === raw.bytes &&
    [...excluded].every(file => !existsSync(join(destination, file))) &&
    entrypoints.every(file => existsSync(join(destination, file))), 'Pages staging differs from validated files');
  return { ...staged, excluded: raw.excluded };
}

directRun(import.meta.url, () => {
  const [source, destination, builtAfter, ...entrypoints] = process.argv.slice(2);
  invariant(source && destination && builtAfter, 'Usage: verify.ts BUILD_DIRECTORY STAGING_DIRECTORY BUILD_START_MS [HTML_ENTRYPOINT...]');
  console.log(JSON.stringify(stagePagesBuild(source, destination, Number(builtAfter), entrypoints.length ? entrypoints : ['index.html'])));
});
