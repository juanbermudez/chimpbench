// The asset table the renderer ships with until the shared factory publishes its own (urls.generated.ts and
// public/assets/manifest.json): one entry, the version 1 close-up chimpanzee.
//
// To switch over, index.ts imports MANIFEST_URL and ASSET_URLS from './urls.generated' instead of this file. The
// built-in manifest below then only matters when the published one cannot be read.
import { ASSET_BUDGETS, type AssetManifest } from './types';

/** The version 1 hero model. It is the fallback for a missing or unusable version 2 family file, and nothing else. */
export const LEGACY_HERO_ID = 'chimp/legacy/hero-v1';
export const LEGACY_HERO_FILE = 'models/chimp-hero-adult.glb';

/** No published manifest yet: init('') reads the built-in one and fetches nothing. */
export const MANIFEST_URL = '';

export const BUILTIN_MANIFEST: AssetManifest = {
  version: 1,
  budgets: ASSET_BUDGETS,
  entries: [{
    id: LEGACY_HERO_ID, kind: 'glb', tier: 2, bytes: 2629200,
    sha256: '37b8842443c6f66f16b9471280ce415a51580ebd3d02933c6bb5337431c03d52',
    file: LEGACY_HERO_FILE, owner: 'char', group: 'chimp/legacy',
  }],
};

/**
 * Entry file to URL. The page build copies public/ and serves it under the app's base. The static single-page build
 * copies no public files, so there the model is emitted next to the code and named by its fingerprinted URL.
 */
export function defaultAssetUrls(): Record<string, string> {
  const env = (import.meta as ImportMeta & { env?: { BASE_URL?: string; VITE_STATIC?: string } }).env;
  if (env?.VITE_STATIC === '1') return { [LEGACY_HERO_FILE]: new URL('../../../public/models/chimp-hero-adult.glb', import.meta.url).href };
  const base = env?.BASE_URL ?? '/';
  return { [LEGACY_HERO_FILE]: `${base.endsWith('/') ? base : `${base}/`}${LEGACY_HERO_FILE}` };
}
