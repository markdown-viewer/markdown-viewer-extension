---
name: docu-md
description: Preview a local Markdown or diagram file in the auxiliary pane, or export it to DOCX, PDF, EPUB or HTML.
---

For a preview, call `docu_preview` with the absolute `file_path` (and optional `theme` and `workspace_root`).
It automatically opens or updates the docu.md MCP App auxiliary pane in place on both desktop and mobile remote clients, and indexes the current conversation's Artifacts and repository workspace documents.

For an export, call `docu_export` with the source path and requested formats (`docx`, `pdf`, `epub`, `html`; defaults to `docx`).
Return the paths reported by the tool. Enable `reveal` only when requested.
