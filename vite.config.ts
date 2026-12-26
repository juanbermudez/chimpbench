import { defineConfig, searchForWorkspaceRoot, type Plugin, type UserConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { resolve } from 'node:path';
import { readFileSync, realpathSync } from 'node:fs';
import { setupD1V12Middleware } from './server/d1-v12.ts';
import { execSync } from 'node:child_process';
import { hostedCopy } from './scripts/lib/hosted-copy.ts';

export default defineConfig((): UserConfig => {
  const researchNote: Plugin = {
    name: 'research-note',
    generateBundle() {
      for (const doc of ['research.md', 'simulation.md']) this.emitFile({ type: 'asset', fileName: `docs/${doc}`, source: readFileSync(resolve(process.cwd(), 'docs', doc), 'utf8') });
    },
  };
  // The production build ships the hosted copy of the decision guide (noindex; links to undeployed notes made plain
  // text). docs/decision-guide.html itself stays the generated page that scripts/decision-guide.ts --check and the tests read.
  const hostedGuide: Plugin = {
    name: 'hosted-decision-guide', apply: 'build',
    transformIndexHtml: { order: 'pre', handler(html, ctx) {
      if (!ctx.filename.replace(/\\/g, '/').endsWith('/docs/decision-guide.html')) return html;
      const git = (c: string) => { try { return execSync(`git ${c}`, { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return 'unknown'; } };
      return hostedCopy(html, { branch: git('rev-parse --abbrev-ref HEAD'), commit: git('rev-parse --short HEAD') });
    } },
  };
  return {
    envDir: false,
    plugins: [react(), tailwindcss(), { name: 'd1-v12-gateway', configureServer: setupD1V12Middleware }, researchNote, hostedGuide],
    resolve: { alias: { '@': resolve(process.cwd(), 'src/about') } },
    build: {
      rollupOptions: {
        input: {
          main: resolve(process.cwd(), 'index.html'),
          about: resolve(process.cwd(), 'about.html'),
          sources: resolve(process.cwd(), 'docs/sources.html'),
          guide: resolve(process.cwd(), 'docs/decision-guide.html'),
          ...(process.env.CHARACTER_STUDIO === '1'
            ? { characterStudio: resolve(process.cwd(), 'src/render/creatures/harness.html') }
            : {}),
        },
      },
    },
    // Saved simulations (src/persist): SQLite WASM must not be pre-bundled (that breaks its sqlite3.wasm URL), and
    // the store runs as a module worker. opfs-sahpool needs no COOP/COEP headers.
    optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
    worker: { format: 'es' },
    // Worktrees share node_modules; SQLite's relative WASM URL resolves outside the worktree through that symlink.
    server: { port: 5173, strictPort: true, fs: { allow: [searchForWorkspaceRoot(process.cwd()), realpathSync(resolve(process.cwd(), 'node_modules/@sqlite.org/sqlite-wasm/dist'))] } },
  };
});
