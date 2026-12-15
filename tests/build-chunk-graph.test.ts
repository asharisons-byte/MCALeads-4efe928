import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import viteConfigFn from '../vite.config.js';

test('Vite manualChunks keeps @emotion/react out of vendor-react and avoids static ESM cycles', async () => {
  const cfg = typeof viteConfigFn === 'function' ? await (viteConfigFn as any)({ mode: 'production', command: 'build' }) : viteConfigFn;
  const manualChunks = cfg?.build?.rollupOptions?.output?.manualChunks;
  assert.equal(typeof manualChunks, 'function', 'manualChunks function must be configured');

  assert.equal(
    manualChunks('/app/node_modules/react/index.js'),
    'vendor-react',
    'react core must map to vendor-react'
  );
  assert.equal(
    manualChunks('/app/node_modules/react-dom/client.js'),
    'vendor-react',
    'react-dom must map to vendor-react'
  );
  assert.equal(
    manualChunks('/app/node_modules/@emotion/react/dist/emotion-react.browser.esm.js'),
    'vendor-mui',
    '@emotion/react must map to vendor-mui rather than vendor-react'
  );
  assert.equal(
    manualChunks('/app/node_modules/recharts/es6/index.js'),
    'vendor-charts',
    'recharts must map to vendor-charts'
  );

  const distAssetsDir = path.join(process.cwd(), 'dist', 'assets');
  if (fs.existsSync(distAssetsDir)) {
    const jsFiles = fs.readdirSync(distAssetsDir).filter((f) => f.endsWith('.js'));
    const staticGraph: Record<string, string[]> = {};
    const importRe = /(?:^|[;{}])\s*import\s*(?:[^;"']*from\s*)?["']\.\/([^"']+\.js)["']/g;

    for (const f of jsFiles) {
      const code = fs.readFileSync(path.join(distAssetsDir, f), 'utf8');
      const imports: string[] = [];
      let m: RegExpExecArray | null;
      importRe.lastIndex = 0;
      while ((m = importRe.exec(code)) !== null) {
        imports.push(m[1]);
      }
      staticGraph[f] = Array.from(new Set(imports));
    }

    const visited = new Set<string>();
    const stack = new Set<string>();
    const cycles: string[][] = [];

    const dfs = (node: string, trail: string[]) => {
      if (stack.has(node)) {
        cycles.push([...trail.slice(trail.indexOf(node)), node]);
        return;
      }
      if (visited.has(node)) return;
      visited.add(node);
      stack.add(node);
      for (const nxt of staticGraph[node] || []) {
        dfs(nxt, [...trail, nxt]);
      }
      stack.delete(node);
    };

    for (const f of jsFiles) {
      dfs(f, [f]);
    }

    assert.deepEqual(cycles, [], 'Production chunks must have zero circular static ESM imports');

    const entryChunk = jsFiles.find((f) => f.startsWith('index-'));
    assert.ok(entryChunk, 'Entry index chunk must exist in dist/assets');
    const entryImports = staticGraph[entryChunk!] || [];
    assert.ok(
      !entryImports.some((imp) => imp.startsWith('vendor-mui-') || imp.startsWith('vendor-charts-')),
      'Entry chunk must not statically import lazy vendor-mui or vendor-charts chunks'
    );
  }
});
