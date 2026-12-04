# docu.md for Antigravity

Preview Markdown and diagrams in the auxiliary pane, global view, or custom file
viewer on both desktop and mobile remote Antigravity clients. Native artifact
review and approval stay available in Antigravity's file view.

From the repository root, install dependencies and run `npm run build:antigravity`
with Node.js 22 or later. For Slidev presentations, first run
`npm run build:slidev` and `npx tsx slidev-shell/build-themes.ts`. To install a
development build on macOS or Linux, link the built plugin once:

```sh
ln -s "$PWD/dist/antigravity" ~/.gemini/config/plugins/docu-md
```

To distribute, run `npm run build:antigravity -- --pack` and unpack the archive
into the host's plugins directory under `docu-md`. Node must be on the host's
PATH. Server-side diagram rendering and headless exports need Chrome, Chromium,
or Edge on the host machine. Set `DOCUMD_CHROME_PATH` to select a specific
executable.

Ask the agent to preview a document (`docu_preview` opens or updates the single
`docu.md` MCP App auxiliary pane automatically, works over remote/mobile
connections without any `127.0.0.1` loopback server, and automatically indexes
the current conversation's Artifacts plus inferred Git/workspace roots). Opening
a supported Markdown or diagram file in Antigravity's file view renders through
the `docu.md` custom file viewer.

Use the collapsible document drawer (or `Cmd/Ctrl+K` / `Cmd/Ctrl+P` fuzzy
switcher) to browse conversation Artifacts, workspace repositories, custom
watched folders, and recent files. Use the toolbar for TOC (`Cmd/Ctrl+B`),
zoom controls, in-page search (`Cmd/Ctrl+F`), attaching the active section to
the agent's next message (`updateModelContext`), asking the agent directly
(`sendMessage`), viewing native source, publication themes, and language.

The preview and diagram worker load packaged assets without a listening port.
Headless exports start a temporary HTTP server on the host loopback interface.

DOCX, EPUB, and HTML export use the active webview. PDF runs asynchronously in
the bundled CLI so switching documents stays responsive, and `docu_export` uses
the bundled CLI. Exports from local files are saved beside the source by default,
with numbered suffixes for collisions; exports from opaque `file` views save to
Downloads.

Settings, workspaces, watched folders, the last 20 documents, and the render
cache are stored under `docu-md-antigravity` in Application Support on macOS,
LOCALAPPDATA on Windows, or XDG_STATE_HOME (default `~/.local/state`) on Linux.
Set `DOCU_MD_STATE_DIR` to an absolute directory to isolate a session. On macOS
and Linux an existing override directory must have mode 0700.

Run `npm run test:e2e:antigravity` after building. The suite uses a temporary
state directory and Playwright with installed Chrome. The export assertions
require `unzip` and `pdftotext` (Poppler).
