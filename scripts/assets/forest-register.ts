// Lists the baked forest pack in the asset manifest and the URL table. Run after forest-bake.ts.
//   tsx scripts/assets/forest-register.ts
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url), at = (path: string) => new URL(path, root);
const files = ['textures/forest', 'models/forest'].flatMap(folder => readdirSync(at(`public/${folder}`)).map(name => `${folder}/${name}`)).sort();
const LAYERS: Record<string, number> = { ground: 7, wood: 4, foliage: 8 };
const entries = files.map(file => {
  const name = file.slice(file.lastIndexOf('/') + 1).split('.')[0], bytes = readFileSync(at(`public/${file}`));
  const color = name.endsWith('_c'), base = { bytes: bytes.length, file, group: 'forest', id: `forest/${name}`, kind: file.endsWith('.bin') ? 'bin' : 'ktx2' };
  const meta = base.kind === 'bin' ? {} : { meta: { channels: color ? 'C' : name.slice(name.lastIndexOf('_') + 1).toUpperCase(), codec: color ? 'etc1s' : 'uastc', colorSpace: color ? 'srgb' : 'linear', layers: LAYERS[name.split('_')[0]] } };
  return { ...base, ...meta, owner: 'env', sha256: createHash('sha256').update(bytes).digest('hex'), tier: 2 };
});
const listed = at('public/assets/manifest.json'), manifest = JSON.parse(readFileSync(listed, 'utf8')) as { entries: { id: string }[] };
manifest.entries = [...manifest.entries.filter(e => !e.id.startsWith('forest/')), ...entries].sort((a, b) => a.id < b.id ? -1 : 1);
const table = at('src/render/assets/urls.generated.ts');
const kept = readFileSync(table, 'utf8').split('\n').filter(line => !line.startsWith('  "forest/'));
const rows = entries.map(e => `  ${JSON.stringify(e.id)}: new URL("../../../public/${e.file}", import.meta.url).href,`);
const end = kept.findIndex(line => line.startsWith('}'));
const body = [...kept.slice(3, end), ...rows].sort((a, b) => a < b ? -1 : 1);
writeFileSync(table, [...kept.slice(0, 3), ...body, ...kept.slice(end)].join('\n'));
const compact = !readFileSync(listed, 'utf8').includes('\n  ');
writeFileSync(listed, JSON.stringify(manifest, null, compact ? undefined : 2) + (readFileSync(listed, 'utf8').endsWith('\n') ? '\n' : ''));
console.log(entries.map(e => `${e.id} ${(e.bytes / 1e6).toFixed(2)} MB`).join('\n'));
