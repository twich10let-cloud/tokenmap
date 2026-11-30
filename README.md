<div align="center">

# tokenmap

**See where your LLM context goes.**

Drop a folder or paste a GitHub URL and you get an interactive treemap of how many tokens every file and folder costs.
Then pack only the parts that matter into one prompt.

**[▶ Open tokenmap](https://twich10let-cloud.github.io/tokenmap/)** · no install, no sign-up, nothing uploaded

<img src="docs/screenshot.jpg" alt="tokenmap treemap of a project" width="900" />

</div>

---

## Why

You paste a repo into Claude or ChatGPT and hit the context limit. Or you wonder why your agent burns through tokens. Usually a few files are to blame: a 60k-token fixture, a generated `schema.d.ts`, a `CHANGELOG.md` nobody reads.

tokenmap shows those files at a glance, like [WinDirStat](https://windirstat.net/) for tokens instead of bytes.

Some things it showed us right away:

| Repo | Total | Surprise |
|---|---|---|
| `expressjs/express` | ~198k | **64%** of tokens are tests, and `History.md` alone is 29k |
| `sindresorhus/ky` | ~336k | **72%** are tests: `test/hooks.ts` alone is 54k |

Try it on your own repo: `https://twich10let-cloud.github.io/tokenmap/#github.com/owner/repo`

## Features

- 🗺️ **Squarified treemap** of tokens per file and folder. Click a folder to zoom in, press <kbd>Esc</kbd> to zoom out
- 🐙 **Any public GitHub repo** from the URL, including subfolders (`/tree/main/packages/core`). Links are shareable
- 📁 **Local folders** via drag & drop or a folder picker. Files are read in your browser and **never leave your machine**
- 🙈 **Respects `.gitignore`** (nested ones too) and skips `node_modules`, `.git`, `dist`, binaries and so on. Lockfiles are hidden by default
- 📏 **Context-window fit:** see instantly whether it fits in 8k / 32k / 128k / 200k / 1M
- ✂️ **Shift+click to exclude** files or folders, and the totals update live
- 📋 **Copy as prompt:** packs the selected files with a directory tree into one LLM-ready block:
  ```xml
  <repository name="owner/repo">
  <tree>…</tree>
  <file path="src/index.ts">…</file>
  </repository>
  ```
- ⚡ **Zero dependencies, zero build step.** Plain ES modules, about 1k lines in total

## How tokens are counted

tokenmap runs entirely in the browser, so it doesn't ship a 5 MB tokenizer. Instead:

- **Local files**: a fast estimator that mimics the GPT/Claude BPE pre-tokenizer (words, number chunks, punctuation runs, whitespace runs, camelCase splitting). In spot checks on typical code and English it lands **within about 10–15%** of `cl100k`. Other tokenizers (o200k, Claude) differ somewhat.
- **GitHub repos**: estimated from file sizes, since it fetches only the tree (one API call). When you copy a prompt, it fetches the real contents.

These are estimates, good enough to find what's eating your context, but not for billing to the cent.

## Run locally

```bash
git clone https://github.com/twich10let-cloud/tokenmap
cd tokenmap
node serve.js        # → http://localhost:5173
npm test             # unit tests (node --test, no deps)
```

Or just put the folder on any static host.

## Limits

- The unauthenticated GitHub API allows 60 requests per hour per IP. Each repo costs 1 or 2.
- Very large monorepos (over 100k files) get truncated by GitHub. Clone the repo and drop the folder instead.
- "Copy as prompt" for remote repos is capped at 400 files. Zoom in or exclude to narrow it down.

## Contributing

PRs welcome! Ideas:
- [ ] Exact tokenizer mode (lazy-load `o200k` / Claude tokenizer)
- [ ] Cost estimate per model
- [ ] Compare two branches/commits
- [ ] Export the treemap as PNG/SVG
- [ ] VS Code extension

## License

MIT
