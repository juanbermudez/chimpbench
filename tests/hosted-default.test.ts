import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const script = /<script id="hosted-default">([\s\S]*?)<\/script>/.exec(html)![1];
/** The address the page goes on with when opened at `url`. */
function opened(url: string): string {
  let at = new URL(url);
  new Function('location', 'history', script)(at, { replaceState: (_: unknown, __: string, to: string) => { at = new URL(to, at); } });
  return at.href;
}

test('the public site opens on the recorded day in the full graphics, before the app reads its options', () => {
  for (const host of ['chimpbench.pages.dev', 'forest-realism.chimpbench.pages.dev']) {
    const q = new URL(opened(`https://${host}/`)).searchParams;
    assert.deepEqual([q.get('provider'), q.get('backend'), q.get('profile')], ['replay', 'webgpu', 'field']);
  }
  assert.ok(html.indexOf('id="hosted-default"') < html.indexOf('src="/src/main.ts"'));
});

test('an address with options of its own, and every other host, is left alone', () => {
  for (const url of ['https://chimpbench.pages.dev/?provider=d1', 'http://127.0.0.1:5173/', 'http://localhost:5173/?seed=3', 'https://notchimpbench.pages.dev/']) assert.equal(opened(url), url);
});
