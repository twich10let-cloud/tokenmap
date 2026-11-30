import {
  estimateTokens, tokensFromBytes, extOf, isBinaryPath, looksBinary, LOCKFILES, HEAVY_DIRS,
  parseGitignore, isIgnored, buildTree, squarify, packPrompt, fmt, fmtBytes, CONTEXT_WINDOWS,
  parseRepoInput,
} from './core.js';

const $ = (s) => document.querySelector(s);
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 50_000;
const MAX_REMOTE_FETCH = 400;

const state = {
  source: null,      // { kind: 'local'|'github'|'demo', name, ... }
  entries: [],       // { path, tokens, bytes, lock, file?, content? }
  tree: null,
  zoom: null,
  excluded: new Set(),
  includeLocks: false,
};

// ---------------------------------------------------------------------------
// Colors
// ---------------------------------------------------------------------------
const EXT_COLORS = {
  js: '#f7df1e', mjs: '#f7df1e', cjs: '#f7df1e', jsx: '#ffd86b', ts: '#4f9dff', tsx: '#7cb8ff', 'min.js': '#b8a43a',
  py: '#5aa7ff', ipynb: '#f39c50', rs: '#ff8a5c', go: '#4dd6e8', java: '#e76f51', kt: '#a97bff', swift: '#ff7448',
  c: '#8ea4c8', h: '#a7b8d6', cpp: '#6c8ebf', cc: '#6c8ebf', hpp: '#93abd3', cs: '#8fd16a', rb: '#ff5d73', php: '#8892bf',
  md: '#22d3a6', mdx: '#3fe0b8', txt: '#9fe3cf', rst: '#7fd4bd',
  json: '#c792ea', yaml: '#e08ef0', yml: '#e08ef0', toml: '#d49df5', xml: '#b69cf0', lock: '#6b6f80',
  html: '#ff9966', css: '#5ecbff', scss: '#ff79b0', sass: '#ff79b0', vue: '#42d392', svelte: '#ff6a3d',
  sh: '#a5e075', bash: '#a5e075', ps1: '#6fa8dc', sql: '#ffcb6b', graphql: '#f06ac8', proto: '#9ccc65',
  svg: '#ffb547', csv: '#c3e88d', lua: '#7e8cff', dart: '#40c4ff', ex: '#b48ead', exs: '#b48ead', zig: '#f7a41d',
};
function colorFor(ext) {
  if (EXT_COLORS[ext]) return EXT_COLORS[ext];
  let h = 0;
  for (const c of ext || '?') h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 55% 62%)`;
}

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------
let toastTimer;
function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', err);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), err ? 5000 : 2400);
}
function progress(frac, label) {
  const p = $('#progress');
  if (frac == null) { p.hidden = true; return; }
  p.hidden = false;
  p.querySelector('i').style.width = `${Math.round(frac * 100)}%`;
  p.querySelector('span').textContent = label;
}
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// ---------------------------------------------------------------------------
// Loading: local folder
// ---------------------------------------------------------------------------
function heavyPath(path) {
  return path.split('/').slice(0, -1).some((seg) => HEAVY_DIRS.has(seg));
}

async function walkEntry(entry, prefix, out) {
  if (out.length > MAX_FILES) return;
  if (entry.isFile) {
    const file = await new Promise((res, rej) => entry.file(res, rej));
    out.push({ path: prefix + entry.name, file });
  } else if (entry.isDirectory) {
    if (HEAVY_DIRS.has(entry.name)) return;
    const reader = entry.createReader();
    const kids = [];
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      kids.push(...batch);
    }
    await Promise.all(kids.map((k) => walkEntry(k, prefix + entry.name + '/', out)));
  }
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; await fn(items[k], k); }
  }));
}

async function loadLocal(raw, name) {
  progress(0, 'Scanning files…');
  // .gitignore: read all of them first, then filter.
  const ignores = raw.filter((r) => r.path.endsWith('/.gitignore') || r.path === '.gitignore');
  const rules = [];
  for (const g of ignores) {
    const base = g.path.includes('/') ? g.path.slice(0, g.path.lastIndexOf('/')) : '';
    rules.push(...parseGitignore(await g.file.text(), base));
  }
  // Each rule is anchored to the directory of its .gitignore, so paths that
  // include the dropped folder's name still match correctly.
  const candidates = raw.filter((r) => !heavyPath(r.path) && !isBinaryPath(r.path) && !isIgnored(r.path, rules));

  const entries = [];
  let done = 0;
  await pool(candidates, 24, async (c) => {
    const base = c.path.slice(c.path.lastIndexOf('/') + 1);
    const bytes = c.file.size;
    let tokens;
    if (bytes > MAX_READ_BYTES) tokens = tokensFromBytes(bytes, extOf(c.path));
    else {
      const text = await c.file.text();
      if (looksBinary(text)) { done++; return; }
      tokens = estimateTokens(text);
    }
    entries.push({ path: c.path, tokens, bytes, lock: LOCKFILES.has(base), file: c.file });
    if (++done % 50 === 0) progress(done / candidates.length, `Counting tokens… ${done}/${candidates.length}`);
  });
  progress(null);
  if (!entries.length) { toast('No text files found in that folder.', true); return; }
  setData({ kind: 'local', name }, entries);
}

// ---------------------------------------------------------------------------
// Loading: GitHub
// ---------------------------------------------------------------------------
async function gh(url) {
  const r = await fetch(url, { headers: { Accept: 'application/vnd.github+json' } });
  if (r.status === 403 || r.status === 429) throw new Error('GitHub API rate limit hit (60 req/hour without auth). Try again later or clone and drop the folder.');
  if (r.status === 404) throw new Error('Repository not found (or private).');
  if (!r.ok) throw new Error(`GitHub API error ${r.status}`);
  return r.json();
}

async function loadGitHub(input) {
  const spec = parseRepoInput(input);
  if (!spec) { toast('Use owner/repo or a github.com URL', true); return; }
  progress(0.1, `Fetching ${spec.owner}/${spec.repo}…`);
  try {
    let ref = spec.ref;
    if (!ref) ref = (await gh(`https://api.github.com/repos/${spec.owner}/${spec.repo}`)).default_branch;
    progress(0.4, 'Reading file tree…');
    const t = await gh(`https://api.github.com/repos/${spec.owner}/${spec.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    const prefix = spec.sub ? spec.sub + '/' : '';
    const entries = [];
    for (const n of t.tree) {
      if (n.type !== 'blob' || !n.path.startsWith(prefix)) continue;
      if (heavyPath(n.path) || isBinaryPath(n.path)) continue;
      const base = n.path.slice(n.path.lastIndexOf('/') + 1);
      entries.push({
        path: n.path, bytes: n.size, tokens: tokensFromBytes(n.size, extOf(n.path)), lock: LOCKFILES.has(base),
      });
    }
    progress(null);
    if (!entries.length) { toast('No text files in that repo/path.', true); return; }
    if (t.truncated) toast('Huge repo: GitHub truncated the tree, showing partial results.', true);
    const slug = `${spec.owner}/${spec.repo}`;
    setData({ kind: 'github', name: spec.sub ? `${slug}/${spec.sub}` : slug, ...spec, ref, sha: t.sha }, entries);
    history.replaceState(null, '', `#github.com/${slug}${spec.ref || spec.sub ? `/tree/${ref}${spec.sub ? '/' + spec.sub : ''}` : ''}`);
  } catch (e) {
    progress(null);
    toast(e.message, true);
  }
}

// ---------------------------------------------------------------------------
// Loading: demo
// ---------------------------------------------------------------------------
function loadDemo() {
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const entries = [];
  const add = (path, tokens) => entries.push({ path, tokens: Math.round(tokens), bytes: Math.round(tokens * 3.7), lock: LOCKFILES.has(path) });
  const comps = ['Button', 'Modal', 'Table', 'Sidebar', 'Chart', 'Avatar', 'Dropdown', 'Tabs', 'Toast', 'Form', 'DatePicker', 'Editor'];
  comps.forEach((c) => { add(`web/src/components/${c}.tsx`, 400 + rnd() * 3500); add(`web/src/components/${c}.test.tsx`, 200 + rnd() * 1500); });
  ['auth', 'billing', 'projects', 'settings', 'dashboard'].forEach((p) => {
    add(`web/src/pages/${p}/index.tsx`, 900 + rnd() * 4000);
    add(`web/src/pages/${p}/hooks.ts`, 300 + rnd() * 1800);
    add(`web/src/pages/${p}/styles.css`, 200 + rnd() * 1200);
  });
  add('web/src/api/client.ts', 5200); add('web/src/api/generated/schema.d.ts', 48000);
  add('web/src/i18n/en.json', 9000); add('web/src/i18n/de.json', 9800); add('web/src/i18n/ja.json', 14500);
  ['users', 'orgs', 'invoices', 'webhooks', 'search', 'jobs'].forEach((m) => {
    add(`server/app/${m}/routes.py`, 1500 + rnd() * 4000);
    add(`server/app/${m}/models.py`, 800 + rnd() * 2500);
    add(`server/app/${m}/service.py`, 1200 + rnd() * 5000);
    add(`server/tests/test_${m}.py`, 1000 + rnd() * 6000);
  });
  for (let i = 1; i <= 24; i++) add(`server/migrations/${String(i).padStart(4, '0')}_auto.py`, 150 + rnd() * 900);
  add('server/app/core/config.py', 1400); add('server/app/core/db.py', 1900);
  add('server/fixtures/sample_data.json', 61000);
  ['architecture', 'deployment', 'api', 'contributing', 'security'].forEach((d) => add(`docs/${d}.md`, 1500 + rnd() * 6000));
  add('README.md', 3100); add('CHANGELOG.md', 22000); add('LICENSE', 900);
  add('package-lock.json', 180000); add('poetry.lock', 52000);
  add('.github/workflows/ci.yml', 800); add('docker-compose.yml', 600); add('Dockerfile', 350);
  setData({ kind: 'demo', name: 'acme-saas (demo)' }, entries);
}

// ---------------------------------------------------------------------------
// State → view
// ---------------------------------------------------------------------------
function setData(source, entries) {
  state.source = source;
  state.entries = entries;
  state.excluded = new Set();
  $('#empty').hidden = true;
  $('#view').hidden = false; // must be visible before layout so the map has a size
  rebuild();
  document.title = `${source.name}: tokenmap`;
  if (source.kind !== 'github' && location.hash) history.replaceState(null, '', location.pathname);
}

function rebuild(keepZoomPath) {
  const list = state.entries.filter((e) => state.includeLocks || !e.lock);
  state.tree = buildTree(list, state.source.name);
  state.zoom = (keepZoomPath && findNode(state.tree, keepZoomPath)) || state.tree;
  render();
}

function findNode(node, path) {
  if (node.path === path) return node;
  if (!node.children || (node.path && !path.startsWith(node.path + '/'))) return null;
  for (const c of node.children) { const f = findNode(c, path); if (f) return f; }
  return null;
}

function isExcluded(path) {
  if (state.excluded.has(path)) return true;
  for (const p of state.excluded) if (path.startsWith(p + '/')) return true;
  return false;
}

function selectedStats(node, parentExcluded = false) {
  const ex = parentExcluded || state.excluded.has(node.path);
  if (!node.children) return ex ? { tokens: 0, files: 0 } : { tokens: node.tokens, files: 1 };
  let tokens = 0, files = 0;
  for (const c of node.children) { const s = selectedStats(c, ex); tokens += s.tokens; files += s.files; }
  return { tokens, files };
}

function collectFiles(node, out = []) {
  if (isExcluded(node.path)) return out;
  if (!node.children) out.push(node);
  else for (const c of node.children) collectFiles(c, out);
  return out;
}

function render() {
  renderCrumbs();
  renderMap();
  renderSide();
}

function renderCrumbs() {
  const el = $('#crumbs');
  el.innerHTML = '';
  const chain = [];
  for (let n = state.zoom; n; n = n === state.tree ? null : parentOf(state.tree, n)) chain.unshift(n);
  chain.forEach((n, i) => {
    if (i) { const s = document.createElement('span'); s.className = 'sep'; s.textContent = '/'; el.append(s); }
    const b = document.createElement('button');
    b.textContent = n === state.tree ? state.tree.name : n.name;
    b.onclick = () => { state.zoom = n; render(); };
    el.append(b);
  });
  const meta = document.createElement('span');
  meta.className = 'meta';
  meta.textContent = `${fmt(state.zoom.tokens)} tokens · ${state.zoom.files.toLocaleString()} files`;
  el.append(meta);
}

function parentOf(root, target) {
  if (!root.children) return null;
  for (const c of root.children) {
    if (c === target) return root;
    const p = parentOf(c, target);
    if (p) return p;
  }
  return null;
}

// --- treemap -------------------------------------------------------------
const HEADER = 17, PAD = 2, MIN = 3;
let budget = 0;

function renderMap() {
  const map = $('#map');
  map.innerHTML = '';
  const { width, height } = map.getBoundingClientRect();
  budget = 7000;
  const frag = document.createDocumentFragment();
  layoutChildren(state.zoom, 0, 0, width, height, 0, frag, isExcluded(state.zoom.path));
  map.append(frag);

  // legend: top extensions in view
  const ext = new Map();
  for (const f of collectAll(state.zoom)) ext.set(f.ext, (ext.get(f.ext) || 0) + f.tokens);
  $('#legend').innerHTML = [...ext].sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([e, t]) => `<span><i style="background:${colorFor(e)}"></i>.${esc(e || 'none')} ${fmt(t)}</span>`).join('');
}

function collectAll(node, out = []) {
  if (!node.children) out.push(node); else for (const c of node.children) collectAll(c, out);
  return out;
}

function layoutChildren(node, x, y, w, h, depth, frag, ex) {
  const rects = squarify(node.children.map((c) => c.tokens), x, y, w, h);
  for (const r of rects) {
    if (r.w < MIN || r.h < MIN || budget-- <= 0) continue;
    drawNode(node.children[r.index], r, depth, frag, ex);
  }
}

function drawNode(n, r, depth, frag, parentEx) {
  const ex = parentEx || state.excluded.has(n.path);
  const el = document.createElement('div');
  el.className = 'tm ' + (n.children ? 'dir' : 'file') + (ex ? ' excluded' : '');
  el.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px`;
  el._node = n;
  if (n.children) {
    const showHead = r.h > 34 && r.w > 44;
    if (showHead) {
      const h = document.createElement('div');
      h.className = 'h';
      h.textContent = `${n.name}/ · ${fmt(n.tokens)}`;
      el.append(h);
    }
    frag.append(el);
    const ix = r.x + PAD, iy = r.y + (showHead ? HEADER : PAD), iw = r.w - PAD * 2, ih = r.h - (showHead ? HEADER : PAD) - PAD;
    if (iw > MIN * 2 && ih > MIN * 2 && depth < 12) layoutChildren(n, ix, iy, iw, ih, depth + 1, frag, ex);
  } else {
    el.style.background = colorFor(n.ext);
    if (r.w > 46 && r.h > 18) {
      const l = document.createElement('div');
      l.className = 'l';
      l.innerHTML = `<b>${esc(n.name)}</b>${r.h > 32 ? fmt(n.tokens) : ''}`;
      el.append(l);
    }
    frag.append(el);
  }
}

// --- sidebar -------------------------------------------------------------
function renderSide() {
  const z = state.zoom;
  const sel = selectedStats(z, isExcluded(z.path) && z !== state.tree);
  const exCount = z.files - sel.files;
  $('#scopeLabel').textContent = z === state.tree ? 'Total' : `In ${z.path}/`;
  $('#totalTokens').textContent = fmt(sel.tokens);
  const approx = state.source.kind === 'github' ? 'estimated from file sizes' : state.source.kind === 'demo' ? 'demo data' : 'estimated';
  $('#totalSub').textContent =
    `${sel.files.toLocaleString()} files · ${fmtBytes(z.bytes)} · ${approx}` + (exCount ? ` · ${exCount} excluded` : '');

  $('#windows').innerHTML = CONTEXT_WINDOWS.map((w) => {
    const pct = (sel.tokens / w.size) * 100;
    const cls = pct > 100 ? 'over' : pct > 75 ? 'warn' : '';
    return `<div class="win ${cls}"><span>${w.name}</span><div class="track"><i style="width:${Math.min(100, pct)}%"></i></div><span class="pct">${pct > 999 ? '999+' : pct.toFixed(pct < 10 ? 1 : 0)}%</span></div>`;
  }).join('');

  // by extension
  const files = collectFiles(z);
  const ext = new Map();
  for (const f of files) {
    const e = ext.get(f.ext) || { t: 0, n: 0 };
    e.t += f.tokens; e.n++;
    ext.set(f.ext, e);
  }
  const sorted = [...ext].sort((a, b) => b[1].t - a[1].t);
  const tot = sel.tokens || 1;
  $('#byExt').innerHTML =
    `<div class="stack">${sorted.map(([e, v]) => `<span style="width:${(v.t / tot) * 100}%;background:${colorFor(e)}"></span>`).join('')}</div>` +
    sorted.slice(0, 8).map(([e, v]) =>
      `<div class="r"><i style="background:${colorFor(e)}"></i><span>.${esc(e || 'none')}</span><span class="n">${v.n}</span><span class="t">${fmt(v.t)}</span></div>`).join('');

  // heaviest files (including excluded ones so they can be re-enabled)
  const top = collectAll(z).sort((a, b) => b.tokens - a.tokens).slice(0, 15);
  const ol = $('#topFiles');
  ol.innerHTML = '';
  for (const f of top) {
    const off = isExcluded(f.path);
    const li = document.createElement('li');
    li.className = off ? 'off' : '';
    li.title = f.path;
    li.innerHTML = `<input type="checkbox" ${off ? '' : 'checked'} aria-label="include ${esc(f.path)}"><span class="p">‎${esc(f.path)}</span><span class="t">${fmt(f.tokens)}</span>`;
    li.onclick = () => toggleExclude(f.path);
    ol.append(li);
  }

  $('#copyBtn').textContent = `Copy ${sel.files.toLocaleString()} files as prompt`;
}

function toggleExclude(path) {
  if (state.excluded.has(path)) state.excluded.delete(path);
  else {
    // un-excluding a child of an excluded dir isn't supported; re-include parent instead
    for (const p of state.excluded) if (path.startsWith(p + '/')) { state.excluded.delete(p); render(); return; }
    state.excluded.add(path);
  }
  render();
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------
async function buildPrompt() {
  const files = collectFiles(state.zoom).sort((a, b) => a.path.localeCompare(b.path));
  if (state.source.kind === 'demo') throw new Error('Demo data has no file contents. Open a real folder or repo.');
  if (!files.length) throw new Error('Nothing selected.');
  const byPath = new Map(state.entries.map((e) => [e.path, e]));
  const out = [];
  if (state.source.kind === 'github') {
    if (files.length > MAX_REMOTE_FETCH) throw new Error(`That's ${files.length} files: zoom into a folder or exclude some (max ${MAX_REMOTE_FETCH} for remote repos).`);
    const { owner, repo, ref } = state.source;
    let done = 0;
    await pool(files, 12, async (f) => {
      const r = await fetch(`https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${f.path.split('/').map(encodeURIComponent).join('/')}`);
      out.push({ path: f.path, content: r.ok ? await r.text() : `[failed to fetch: ${r.status}]` });
      progress(++done / files.length, `Fetching files… ${done}/${files.length}`);
    });
    progress(null);
  } else {
    for (const f of files) {
      const e = byPath.get(f.path);
      const text = e.bytes > MAX_READ_BYTES ? `[skipped: ${fmtBytes(e.bytes)}]` : await e.file.text();
      out.push({ path: f.path, content: text });
    }
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return packPrompt(state.source.name, out);
}

async function doExport(kind) {
  try {
    const text = await buildPrompt();
    const tk = fmt(estimateTokens(text));
    if (kind === 'copy') {
      await navigator.clipboard.writeText(text);
      toast(`Copied ≈${tk} tokens to clipboard`);
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
      a.download = `${state.source.name.replace(/[^\w.-]+/g, '_')}.prompt.txt`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      toast(`Downloaded ≈${tk} tokens`);
    }
  } catch (e) {
    progress(null);
    toast(e.message, true);
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------
const map = $('#map');
const tip = $('#tip');

map.addEventListener('click', (ev) => {
  const el = ev.target.closest('.tm');
  if (!el) return;
  const n = el._node;
  if (ev.shiftKey || ev.altKey) { toggleExclude(n.path); return; }
  if (n.children) { state.zoom = n; tip.hidden = true; render(); }
  else {
    // zoom to the clicked file's directory
    const p = parentOf(state.tree, n);
    if (p && p !== state.zoom) { state.zoom = p; render(); }
  }
});

map.addEventListener('mousemove', (ev) => {
  const el = ev.target.closest('.tm');
  if (!el) { tip.hidden = true; return; }
  const n = el._node;
  const share = ((n.tokens / (state.zoom.tokens || 1)) * 100).toFixed(1);
  tip.innerHTML =
    `<div class="p">${esc(n.path)}${n.children ? '/' : ''}</div>` +
    `<div><b>${n.tokens.toLocaleString()}</b> tokens <span class="k">· ${share}% of view</span></div>` +
    `<div class="k">${fmtBytes(n.bytes)}${n.children ? ` · ${n.files} files` : ''}${isExcluded(n.path) ? ' · excluded' : ''}</div>`;
  tip.hidden = false;
  const x = Math.min(ev.clientX + 14, innerWidth - tip.offsetWidth - 8);
  const y = Math.min(ev.clientY + 14, innerHeight - tip.offsetHeight - 8);
  tip.style.left = x + 'px';
  tip.style.top = y + 'px';
});
map.addEventListener('mouseleave', () => (tip.hidden = true));

document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape' && state.zoom && state.zoom !== state.tree) {
    state.zoom = parentOf(state.tree, state.zoom) || state.tree;
    render();
  }
});

let resizeT;
addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => state.tree && renderMap(), 80); });

$('#repoForm').addEventListener('submit', (ev) => { ev.preventDefault(); loadGitHub($('#repoInput').value); });
$('#demoBtn').onclick = loadDemo;
$('#copyBtn').onclick = () => doExport('copy');
$('#downloadBtn').onclick = () => doExport('download');
$('#lockToggle').onchange = (ev) => { state.includeLocks = ev.target.checked; if (state.tree) rebuild(state.zoom.path); };
$('#shareBtn').onclick = async () => {
  if (state.source?.kind !== 'github') { toast('Share links work for GitHub repos (local files never leave your machine).'); return; }
  await navigator.clipboard.writeText(location.href);
  toast('Link copied');
};

$('#folderInput').addEventListener('change', async (ev) => {
  const files = [...ev.target.files];
  if (!files.length) return;
  const raw = files.map((f) => ({ path: f.webkitRelativePath || f.name, file: f }));
  await loadLocal(raw, raw[0].path.split('/')[0]);
  ev.target.value = '';
});

// drag & drop anywhere
let dragDepth = 0;
addEventListener('dragenter', (e) => { e.preventDefault(); if (++dragDepth === 1) $('#dragOverlay').hidden = false; });
addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#dragOverlay').hidden = true; } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('#dragOverlay').hidden = true;
  const items = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!items.length) return;
  progress(0, 'Scanning files…');
  const raw = [];
  await Promise.all(items.map((it) => walkEntry(it, '', raw)));
  const name = items.length === 1 ? items[0].name : 'dropped files';
  await loadLocal(raw, name);
});

// deep links: #github.com/owner/repo
function fromHash() {
  const h = decodeURIComponent(location.hash.slice(1));
  if (/github\.com\//.test(h) || /^[\w.-]+\/[\w.-]+$/.test(h)) {
    $('#repoInput').value = h.replace(/^github\.com\//, '');
    loadGitHub(h);
  }
}
addEventListener('hashchange', fromHash);
fromHash();
