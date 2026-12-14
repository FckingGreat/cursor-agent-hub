#!/usr/bin/env node
// Copies browser dependencies into web/vendor so the panel never loads code from a CDN.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'web', 'vendor');
mkdirSync(out, { recursive: true });

const files = [
  ['node_modules/htm/preact/standalone.mjs', 'preact-htm.mjs'],
  ['node_modules/marked/lib/marked.esm.js', 'marked.mjs'],
  ['node_modules/dompurify/dist/purify.es.mjs', 'purify.mjs'],
  ['node_modules/@highlightjs/cdn-assets/es/highlight.min.js', 'highlight.mjs'],
];
for (const [src, dst] of files) {
  copyFileSync(join(root, src), join(out, dst));
  console.log('vendored', dst);
}
