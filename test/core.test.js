import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateTokens, parseGitignore, isIgnored, buildTree, squarify, packPrompt, parseRepoInput, fmt, extOf,
} from '../src/core.js';

test('estimateTokens: empty and short strings', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('hello'), 1);
  assert.equal(estimateTokens('hello world'), 2);
});

test('estimateTokens: close to real tokenizer on known samples', () => {
  // Reference counts from cl100k_base (tiktoken).
  const samples = [
    ['The quick brown fox jumps over the lazy dog.', 10],
    ['function add(a, b) {\n  return a + b;\n}\n', 15],
    ['import React, { useState } from "react";', 10],
    ['for i in range(10):\n    print(i * 2)\n', 15],
  ];
  for (const [text, real] of samples) {
    const est = estimateTokens(text);
    assert.ok(Math.abs(est - real) / real <= 0.35, `${JSON.stringify(text)}: est ${est} vs real ${real}`);
  }
});

test('gitignore: basic patterns', () => {
  const rules = parseGitignore('node_modules/\n*.log\n/build\n!keep.log\ndocs/**/*.tmp\n');
  assert.ok(isIgnored('node_modules/a/b.js', rules));
  assert.ok(isIgnored('pkg/node_modules/x.js', rules));
  assert.ok(isIgnored('error.log', rules));
  assert.ok(isIgnored('a/b/debug.log', rules));
  assert.ok(!isIgnored('keep.log', rules));
  assert.ok(isIgnored('build/out.js', rules));
  assert.ok(!isIgnored('src/build/out.js', rules));
  assert.ok(isIgnored('docs/x/y/z.tmp', rules));
  assert.ok(isIgnored('docs/z.tmp', rules));
  assert.ok(!isIgnored('src/index.js', rules));
});

test('gitignore: nested base directory', () => {
  const rules = parseGitignore('*.gen.ts\n/local\n', 'repo/web');
  assert.ok(isIgnored('repo/web/src/a.gen.ts', rules));
  assert.ok(!isIgnored('repo/server/a.gen.ts', rules));
  assert.ok(isIgnored('repo/web/local/x', rules));
  assert.ok(!isIgnored('repo/web/src/local/x', rules));
});

test('buildTree sums and sorts, collapses single root dir', () => {
  const t = buildTree([
    { path: 'proj/a.js', tokens: 10, bytes: 40 },
    { path: 'proj/src/b.js', tokens: 30, bytes: 100 },
    { path: 'proj/src/c.md', tokens: 5, bytes: 20 },
  ]);
  assert.equal(t.name, 'proj');
  assert.equal(t.tokens, 45);
  assert.equal(t.files, 3);
  assert.equal(t.children[0].name, 'src');
  assert.equal(t.children[0].tokens, 35);
});

test('squarify fills the rect exactly with no overlap', () => {
  const vals = [60, 60, 40, 30, 20, 20, 10, 5, 1];
  const rects = squarify(vals, 0, 0, 600, 400);
  assert.equal(rects.length, vals.length);
  const area = rects.reduce((s, r) => s + r.w * r.h, 0);
  assert.ok(Math.abs(area - 600 * 400) < 1e-6);
  const total = vals.reduce((a, b) => a + b);
  for (const r of rects) {
    assert.ok(Math.abs((r.w * r.h) / (600 * 400) - vals[r.index] / total) < 1e-9);
    assert.ok(r.x >= -1e-9 && r.y >= -1e-9 && r.x + r.w <= 600 + 1e-6 && r.y + r.h <= 400 + 1e-6);
  }
});

test('squarify ignores zero values', () => {
  assert.equal(squarify([0, 0, 5], 0, 0, 10, 10).length, 1);
  assert.equal(squarify([], 0, 0, 10, 10).length, 0);
});

test('packPrompt includes tree and files', () => {
  const p = packPrompt('demo', [{ path: 'src/a.js', content: 'x' }, { path: 'README.md', content: 'hi\n' }]);
  assert.match(p, /<repository name="demo">/);
  assert.match(p, /├── src|└── src/);
  assert.match(p, /<file path="src\/a.js">\nx\n<\/file>/);
});

test('parseRepoInput', () => {
  assert.deepEqual(parseRepoInput('facebook/react'), { owner: 'facebook', repo: 'react', ref: '', sub: '' });
  assert.deepEqual(parseRepoInput('https://github.com/vercel/next.js/tree/canary/packages/next'),
    { owner: 'vercel', repo: 'next.js', ref: 'canary', sub: 'packages/next' });
  assert.deepEqual(parseRepoInput('github.com/a/b.git'), { owner: 'a', repo: 'b', ref: '', sub: '' });
  assert.equal(parseRepoInput('not a repo'), null);
});

test('fmt and extOf', () => {
  assert.equal(fmt(999), '999');
  assert.equal(fmt(1500), '1.5k');
  assert.equal(fmt(128000), '128k');
  assert.equal(fmt(2_500_000), '2.5M');
  assert.equal(extOf('a/b/app.min.js'), 'min.js');
  assert.equal(extOf('Makefile'), '');
  assert.equal(extOf('x/.gitignore'), '');
});
