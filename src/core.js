// tokenmap core: pure functions, no DOM. Tested with `node --test`.

// ---------------------------------------------------------------------------
// Token estimation
// ---------------------------------------------------------------------------
// A fast, dependency-free approximation of modern BPE tokenizers
// (cl100k / o200k / Claude-style). It mimics the GPT pre-tokenizer split and
// then estimates how many BPE merges each piece survives as. Typical error on
// source code and English prose is within ~10% of the real tokenizers.

const PRETOKENIZE =
  /'(?:[sdmt]|ll|ve|re)| ?\p{L}+| ?\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+/gu;

const COMMON = new Set(
  (
    'the of and to in is for on that with as it be this are by from or at an not ' +
    'function return const let var if else import export default class new true false ' +
    'null undefined public private static void int string self def from print async await ' +
    'type interface struct impl fn pub use mod match while for break continue try catch ' +
    'throw value data name id key index item list map get set add error result ' +
    'test describe expect props state div span style width height color'
  ).split(' ')
);

function estimateWordTokens(word) {
  const w = word.startsWith(' ') ? word.slice(1) : word;
  const len = w.length;
  if (len === 0) return 1;
  // Non-latin scripts (CJK, Cyrillic, ...) tokenize much more densely.
  if (/[^\u0000-ɏ]/.test(w)) {
    if (/[぀-ヿ㐀-鿿가-힯]/.test(w)) return Math.ceil(len * 0.9);
    return Math.max(1, Math.ceil(len / 2.6));
  }
  if (len <= 4 || COMMON.has(w.toLowerCase())) return 1;
  // camelCase / PascalCase identifiers split on case boundaries.
  const humps = (w.match(/[A-Z][a-z]+|[a-z]+|[A-Z]+(?![a-z])/g) || [w]).length;
  const byLen = Math.ceil(len / 5.2);
  return Math.max(1, humps > 1 ? Math.max(humps, byLen) : byLen);
}

/** Estimate the number of LLM tokens in a string. */
export function estimateTokens(text) {
  if (!text) return 0;
  let n = 0;
  PRETOKENIZE.lastIndex = 0;
  let m;
  while ((m = PRETOKENIZE.exec(text)) !== null) {
    const p = m[0];
    const c = p.charCodeAt(p.length > 1 && p[0] === ' ' ? 1 : 0);
    if (/\s/.test(p[p.length - 1]) && p.trim() === '') {
      // whitespace run: long indentation runs merge into few tokens
      n += Math.max(1, Math.ceil(p.length / 8));
    } else if ((c >= 48 && c <= 57)) {
      n += 1; // numbers are chunked to <=3 digits by the regex
    } else if (/\p{L}/u.test(p)) {
      n += estimateWordTokens(p);
    } else {
      // punctuation / symbol run like `});` or `=>` or `!==`
      const s = p.trim();
      n += Math.max(1, Math.ceil(s.length / 2));
    }
  }
  return n;
}

/** Rough tokens-from-bytes for files we know only the size of. */
export function tokensFromBytes(bytes, ext = '') {
  const ratio = DENSE_EXT.has(ext) ? 2.6 : PROSE_EXT.has(ext) ? 4.2 : 3.6;
  return Math.round(bytes / ratio);
}
const DENSE_EXT = new Set(['json', 'csv', 'svg', 'xml', 'min.js', 'lock', 'yaml', 'yml']);
const PROSE_EXT = new Set(['md', 'mdx', 'txt', 'rst', 'adoc']);

// ---------------------------------------------------------------------------
// File classification
// ---------------------------------------------------------------------------

export const BINARY_EXT = new Set(
  (
    'png jpg jpeg gif webp avif bmp ico icns tif tiff psd ai sketch fig ' +
    'mp3 mp4 m4a wav ogg flac webm mov avi mkv ' +
    'woff woff2 ttf otf eot ' +
    'zip gz tgz bz2 xz 7z rar jar war tar zst ' +
    'pdf doc docx xls xlsx ppt pptx ' +
    'exe dll so dylib a o obj class pyc pyo wasm bin dat db sqlite sqlite3 ' +
    'node lib pdb ilk exp DS_Store'
  ).split(' ')
);

export const LOCKFILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'bun.lock',
  'Cargo.lock', 'poetry.lock', 'Pipfile.lock', 'composer.lock', 'Gemfile.lock',
  'go.sum', 'uv.lock', 'flake.lock', 'mix.lock', 'pubspec.lock', 'Podfile.lock',
]);

export const HEAVY_DIRS = new Set([
  '.git', 'node_modules', '.hg', '.svn', '__pycache__', '.venv', 'venv',
  '.next', '.nuxt', '.turbo', '.cache', '.parcel-cache', '.gradle', '.idea',
  'target', 'dist', 'build', 'out', 'coverage', '.pytest_cache', '.mypy_cache',
  'vendor', 'Pods', 'DerivedData', '.terraform', '.dart_tool',
]);

export function extOf(path) {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (base.endsWith('.min.js')) return 'min.js';
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1).toLowerCase() : '';
}

export function isBinaryPath(path) {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i > 0 && BINARY_EXT.has(base.slice(i + 1).toLowerCase());
}

export function looksBinary(text) {
  const head = text.slice(0, 8000);
  return head.includes('\u0000') || (head.match(/�/g) || []).length > 8;
}

// ---------------------------------------------------------------------------
// .gitignore
// ---------------------------------------------------------------------------

function globToRegex(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // `**/` → any number of dirs, trailing `/**` → everything inside
        if (glob[i + 2] === '/') { re += '(?:.*/)?'; i += 2; }
        else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else if (ch === '[') {
      const j = glob.indexOf(']', i + 1);
      if (j === -1) re += '\\[';
      else { re += '[' + glob.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']'; i = j; }
    } else if (ch === '\\' && i + 1 < glob.length) { re += '\\' + glob[++i]; }
    else re += ch.replace(/[.+^${}()|]/g, '\\$&');
  }
  return re;
}

/**
 * Parse a .gitignore file located in directory `base` ('' for repo root).
 * Returns rules usable by `isIgnored`.
 */
export function parseGitignore(content, base = '') {
  const prefix = base ? base.replace(/\/?$/, '/') : '';
  const rules = [];
  for (let raw of content.split(/\r?\n/)) {
    let line = raw.replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    let negate = false;
    if (line.startsWith('!')) { negate = true; line = line.slice(1); }
    else if (line.startsWith('\\!') || line.startsWith('\\#')) line = line.slice(1);
    let dirOnly = false;
    if (line.endsWith('/')) { dirOnly = true; line = line.slice(0, -1); }
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    if (!line) continue;
    const body = globToRegex(line);
    const lead = '^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + (anchored ? '' : '(?:.*/)?');
    const tail = dirOnly ? '/.*$' : '(?:/.*)?$';
    rules.push({ re: new RegExp(lead + body + tail), negate });
  }
  return rules;
}

/** Last matching rule wins (git semantics, simplified). */
export function isIgnored(path, rules) {
  let ignored = false;
  for (const r of rules) if (r.negate === ignored && r.re.test(path)) ignored = !r.negate;
  return ignored;
}

// ---------------------------------------------------------------------------
// Tree
// ---------------------------------------------------------------------------

/**
 * Build a directory tree from flat entries `{ path, tokens, bytes }`.
 * Every node: { name, path, tokens, bytes, files, children?, ext? }
 */
export function buildTree(entries, rootName = 'root') {
  const root = { name: rootName, path: '', tokens: 0, bytes: 0, files: 0, children: [] };
  const dirs = new Map([['', root]]);
  for (const e of entries) {
    const parts = e.path.split('/');
    let parent = root;
    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? acc + '/' + parts[i] : parts[i];
      let d = dirs.get(acc);
      if (!d) {
        d = { name: parts[i], path: acc, tokens: 0, bytes: 0, files: 0, children: [] };
        dirs.set(acc, d);
        parent.children.push(d);
      }
      parent = d;
    }
    parent.children.push({
      name: parts[parts.length - 1], path: e.path, tokens: e.tokens, bytes: e.bytes,
      files: 1, ext: extOf(e.path),
    });
  }
  (function sum(n) {
    if (!n.children) return;
    n.tokens = 0; n.bytes = 0; n.files = 0;
    for (const c of n.children) { sum(c); n.tokens += c.tokens; n.bytes += c.bytes; n.files += c.files; }
    n.children.sort((a, b) => b.tokens - a.tokens);
  })(root);
  // Collapse a single wrapping directory (e.g. dropped "my-repo/").
  while (root.children.length === 1 && root.children[0].children) {
    const only = root.children[0];
    root.name = only.name; root.children = only.children; root.path = only.path;
  }
  return root;
}

// ---------------------------------------------------------------------------
// Squarified treemap (Bruls, Huizing, van Wijk 2000)
// ---------------------------------------------------------------------------

/**
 * Lay out `values` (any order) inside rect. Returns [{ index, x, y, w, h }].
 */
export function squarify(values, x, y, w, h) {
  const items = values
    .map((v, index) => ({ v, index }))
    .filter((d) => d.v > 0)
    .sort((a, b) => b.v - a.v);
  const out = [];
  const total = items.reduce((s, d) => s + d.v, 0);
  if (!total || w <= 0 || h <= 0) return out;
  const scale = (w * h) / total;
  for (const d of items) d.a = d.v * scale;

  const worst = (row, sum, side) => {
    const max = row[0].a, min = row[row.length - 1].a;
    const s2 = sum * sum, side2 = side * side;
    return Math.max((side2 * max) / s2, s2 / (side2 * min));
  };

  let row = [], rowSum = 0, i = 0;
  const flush = () => {
    if (!row.length) return;
    if (w >= h) {
      const cw = rowSum / h;
      let cy = y;
      for (const d of row) { const ch = d.a / cw; out.push({ index: d.index, x, y: cy, w: cw, h: ch }); cy += ch; }
      x += cw; w -= cw;
    } else {
      const rh = rowSum / w;
      let cx = x;
      for (const d of row) { const cw = d.a / rh; out.push({ index: d.index, x: cx, y, w: cw, h: rh }); cx += cw; }
      y += rh; h -= rh;
    }
    row = []; rowSum = 0;
  };

  while (i < items.length) {
    const d = items[i];
    const side = Math.min(w, h);
    if (!row.length || worst([...row, d], rowSum + d.a, side) <= worst(row, rowSum, side)) {
      row.push(d); rowSum += d.a; i++;
    } else flush();
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------
// Prompt packing
// ---------------------------------------------------------------------------

export function renderTreeText(paths) {
  const root = {};
  for (const p of paths) {
    let n = root;
    for (const part of p.split('/')) n = n[part] ??= {};
  }
  const lines = [];
  (function walk(n, indent) {
    const keys = Object.keys(n).sort((a, b) => {
      const da = Object.keys(n[a]).length > 0, db = Object.keys(n[b]).length > 0;
      return da === db ? a.localeCompare(b) : da ? -1 : 1;
    });
    keys.forEach((k, i) => {
      const last = i === keys.length - 1;
      lines.push(indent + (last ? '└── ' : '├── ') + k);
      walk(n[k], indent + (last ? '    ' : '│   '));
    });
  })(root, '');
  return lines.join('\n');
}

/** Pack files into a single LLM-friendly prompt. */
export function packPrompt(name, files) {
  const tree = renderTreeText(files.map((f) => f.path));
  const body = files
    .map((f) => `<file path="${f.path}">\n${f.content.replace(/\n?$/, '\n')}</file>`)
    .join('\n\n');
  return `<repository name="${name}">\n<tree>\n${tree}\n</tree>\n\n${body}\n</repository>\n`;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

export function fmt(n) {
  if (n >= 1e6) return parseFloat((n / 1e6).toFixed(n >= 1e7 ? 1 : 2)) + 'M';
  if (n >= 1e3) return parseFloat((n / 1e3).toFixed(n >= 1e4 ? 0 : 1)) + 'k';
  return String(n);
}

export function fmtBytes(b) {
  if (b >= 1 << 20) return (b / (1 << 20)).toFixed(1) + ' MB';
  if (b >= 1 << 10) return (b / (1 << 10)).toFixed(1) + ' KB';
  return b + ' B';
}

export const CONTEXT_WINDOWS = [
  { name: '8k', size: 8_000 },
  { name: '32k', size: 32_000 },
  { name: '128k', size: 128_000 },
  { name: '200k', size: 200_000 },
  { name: '1M', size: 1_000_000 },
];

/** Parse "owner/repo", "https://github.com/owner/repo/tree/branch/sub/dir" etc. */
export function parseRepoInput(input) {
  const s = input.trim().replace(/\.git$/, '').replace(/\/$/, '');
  const m =
    s.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)(?:\/tree\/([^/]+)(?:\/(.+))?)?$/) ||
    s.match(/^([\w.-]+)\/([\w.-]+)$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2], ref: m[3] || '', sub: m[4] || '' };
}
