# docu.md for Antigravity

Publication-grade preview, annotation, and export for Markdown, diagrams, Slidev decks, OpenAPI specs, and GitBook projects in Antigravity's auxiliary pane, global view, and custom file viewer — on both desktop and mobile remote clients with zero `127.0.0.1` loopback server in the preview path. Native Artifact review and approval (`RequestFeedback: true`) remain preserved in Antigravity's file view.

## Build & Install

From the repository root, install dependencies and run `npm run build:antigravity` with Node.js 22 or later. For Slidev presentations, first run `npm run build:slidev` and `npx tsx slidev-shell/build-themes.ts`. To install a development build on macOS or Linux, link the built plugin once:

```sh
ln -s "$PWD/dist/antigravity" ~/.gemini/config/plugins/docu-md
```

To distribute, run `npm run build:antigravity -- --pack` and unpack the archive into the host's plugins directory under `docu-md`. Node must be on the host's `PATH`. Server-side diagram rendering (PlantUML, Draw.io, Infographic, Canvas, SVG) and headless PDF/CLI exports require Chrome, Chromium, or Edge on the host machine (set `DOCUMD_CHROME_PATH` to select a specific executable).

## Key Capabilities

- **Plugin Lifecycle Hooks & Smart Agent Follow (`hooks.json`, `hooks/docu-hook.mjs`):**
  - `SessionStart` automatically registers workspace roots (`workspaces.json`) and conversation artifact directories (`artifact-roots/`, `contexts.json`) with `~` home expansion.
  - `PostToolUse` (`write_file|edit_file`) writes per-conversation activity records under `agent-activity/` so the open auxiliary pane smoothly follows newly authored/edited documents while staying **locked with a non-modal `#agent-toast` (`[Switch]`)** whenever you are actively reading/scrolling, annotating in Remark Mode, or have Smart Follow toggled off.
- **Two-Tier Opaque File View (`docu_file_viewer`):**
  - Opening Markdown or diagram files in Antigravity's custom file view renders immediately and silently matches against indexed roots using the conversation's `contextId`.
  - Unique matches resolve relative images read-only with zero broken-image warnings while displaying a non-blocking `#opaque-confirm-bar` (`[Confirm & Link]` / `[Not this file]`); mutating exports and `file:///` agent anchors stay gated until explicitly confirmed.
- **Supported Formats & OpenAPI:**
  - Renders Markdown (`.md`, `.markdown`), Slidev decks (`.slides.md`), standalone diagrams (Mermaid, PlantUML, Vega/Vega-Lite, Graphviz DOT, Draw.io, ECharts, Canvas, Infographic), and OpenAPI specs (`.yaml`, `.yml`, `.openapi.json`, or OpenAPI/Swagger `.json`) via Redoc without hijacking generic YAML/JSON files in Antigravity's native file view.
- **Chrome-Parity 3-Column Workbench & Reading UX:**
  - Wide viewports (`>= 1080px`) provide a collapsible File Tree drawer, centered publication page with persisted **Normal / Narrow / Fullscreen** layout presets, and a pinned right scroll-spy **TOC** sidebar (adapting cleanly to a floating drawer on narrow viewports).
  - Includes unified breadcrumbs / fuzzy switcher (`Cmd/Ctrl+K`), Back/Forward history (`Alt+Left` / `Alt+Right`) with scroll restoration, inline line-numbered **Raw Source** toggle, heading hover `#` copy-anchor links, in-page search (`Cmd/Ctrl+F`), and **workspace full-text content search** (`git grep` with bounded async JS fallback and strict session artifact isolation).
- **Remark Mode Agent Closed Loop:**
  - Each view saves changes by remark ID. Concurrent edits to different remarks are merged. If two views edit the same remark, the second view shows a conflict and keeps its draft available to copy before reloading.
  - Annotate rendered blocks with color highlights and notes using unified **1-based** line numbers (`L5` / `#L5-L5`), automatic anchor relocation on shifted edits, and stale-anchor protection on rewritten text.
  - Remarks persist atomically per document (`remarks/doc-<sha256>.json`) with per-session isolation for conversation artifacts (`remarks/ctx-<contextId>/<sha256>.json`), and can be sent directly via **Attach to Next Message** (`updateModelContext`) or **Send Review to Agent** (`sendMessage`).
- **GitBook `SUMMARY.md` Navigation & Whole-Book Export:**
  - Automatically discovers enclosing `SUMMARY.md` books within workspace/artifact boundaries, revealing the **Book** drawer tab, Prev/Next chapter footer, and whole-book **DOCX**, **EPUB**, and **PDF** export saved beside `SUMMARY.md`.
- **SSRF-Proof Opt-In Remote HTTPS Images:**
  - Offline by default under strict CSP with clean blocked-image placeholders and a non-blocking `#remote-images-bar` (`[Load for this doc]` / `[Always allow]`, plus a persistent toggle in the overflow menu).
  - Server-side `FETCH_REMOTE_IMAGE_CHUNK` enforces consent, HTTPS port 443 only, DNS resolution with all-public-IP validation & IP pinning (blocking private, loopback, link-local/cloud metadata, IPv4-mapped IPv6, and internal hostnames across redirects), strict image MIME allowlist, 5 MiB cap, and bounded LRU caching.
- **Mobile-Safe Lazy Chunks & 4-RPC Concurrency Ceiling:**
  - Keeps `app.html` well under Antigravity's 1.5 MiB mobile proxy limit by streaming compressed static chunks on demand (`mermaid.min.js`, `chunk-vega.js`, `chunk-dot.js`, `chunk-echarts.js`, `chunk-book.js`, `chunk-openapi.js`, `chunk-slidev.js`, `chunk-docx.js`, `chunk-epub.js`) through a shared 4-slot concurrency gate (reserving 3 foreground slots and 1 background watch slot).
  - Mermaid, Vega/Vega-Lite, Graphviz DOT, and ECharts render directly in the webview with zero server Chromium cold start.

## Exports

- In-pane **DOCX**, **EPUB**, and **HTML** exports run inside the webview with a live toolbar progress ring; single-document **PDF**, whole-book **PDF**, and `docu_export` run asynchronously via headless Chromium so switching documents stays responsive.
- Local exports save beside the source file (or `SUMMARY.md` for whole-book exports) and **overwrite existing exports of the same name by default** (matching `docu_export`; opt out with `overwrite: false` or `exportOverwrite: false`). Exports from unconfirmed opaque file views save safely into `Downloads` without overwriting existing files.

## State Directory & Tests

Settings, workspaces, watched folders, contexts, per-session agent activity, per-document/per-session remarks, the last 20 documents, and the render cache live under `docu-md-antigravity` in `~/Library/Application Support` on macOS, `%LOCALAPPDATA%` on Windows, or `$XDG_STATE_HOME` (default `~/.local/state`) on Linux. Set `DOCU_MD_STATE_DIR` to an absolute directory (mode `0700` on macOS/Linux) to isolate state.

Run `npm run test:e2e:antigravity` after building. The suite uses an isolated temporary state directory, enforces the 4-RPC host concurrency limit, and requires Playwright with Chrome plus `unzip` and `pdftotext` (Poppler) for export verification.
