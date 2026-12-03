# docu.md for Antigravity

Preview Markdown and diagrams in the auxiliary pane. Native artifact review and
approval stay available in Antigravity's file view.

From the repository root, install dependencies and run `npm run build:antigravity`
with Node.js 22 or later. For Slidev presentations, first run
`npm run build:slidev` and `npx tsx slidev-shell/build-themes.ts`. To install a
development build on macOS or Linux, link the built plugin once:

```sh
ln -s "$PWD/dist/antigravity" ~/.gemini/config/plugins/docu-md
```

To distribute, run `npm run build:antigravity -- --pack` and unpack the archive
into the host's plugins directory under `docu-md`. Node must be on the host's
PATH. Headless exports also need Chrome, Chromium or Edge. Set
`DOCUMD_CHROME_PATH` to select a specific executable.

Ask the agent to preview a document or follow the docu.md Preview link it
returns. A pin takes precedence for ten minutes in its conversation. The
document selector also lists conversation artifacts, recent files and documents
within two levels of folders you add. Paste an absolute path or file URI to open
another document. Use the source button to return to the native file view.
The settings panel controls the publication theme and language.

DOCX, EPUB and HTML use the active webview. PDF and the MCP tool
`docu_export` use the bundled CLI. Exports are saved beside the source by
default, with numbered suffixes for collisions. Headless exports use the saved
theme, front matter display, table and image alignment, diagram alignment,
table cell merging and first-line indentation.

Settings, pins, the last 20 documents and the render cache are stored under
`docu-md-antigravity` in Application Support on macOS, LOCALAPPDATA on Windows,
or XDG_STATE_HOME (default ~/.local/state) on Linux. Set `DOCU_MD_STATE_DIR`
to an absolute directory to isolate a session. On macOS and Linux an existing
override directory must have mode 0700.

Run `npm run test:e2e:antigravity` after building. The suite uses a temporary
state directory and a loopback sidecar with Playwright and installed Chrome.
The export assertions require unzip and pdftotext (Poppler).
To open that server independently, run
`node dist/antigravity/sidecars/viewer/main.mjs --standalone` and visit the printed URL.
