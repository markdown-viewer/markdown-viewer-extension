---
name: docu-md
description: Preview Markdown, diagrams (Mermaid/PlantUML/Graphviz/Vega/Draw.io), OpenAPI specs, or Slidev decks in the interactive docu.md auxiliary pane, or export them to Word (DOCX), PDF, EPUB, or HTML. Use when the user asks to preview/open/render a document or report ("预览文档", "预览一下报告", "打开右边看", "渲染图表"), or export to Word/DOCX/PDF/EPUB/HTML ("导出 Word", "转成 PDF", "把右边这个导出成 Word/PDF"), or proactively after generating a substantial Markdown report/artifact.
---

# docu.md

## Previewing Documents (`docu_preview`)
- Call `docu_preview` with `file_path` (absolute path, `~/...`, or `file://` URI), plus optional `theme` and `workspace_root`.
- When the user explicitly asks to open a document, pass `user_requested: true`. Automatic previews respect the reader's follow setting and annotation state.
- Supports Markdown (`.md`, `.markdown`), Slidev decks (`.slides.md`), standalone diagrams (Mermaid, PlantUML, Graphviz, Vega/Vega-Lite, Draw.io, ECharts, Canvas, Infographic), and OpenAPI specs (`.yaml`, `.yml`, `.openapi.json`, or OpenAPI/Swagger `.json`).
- Opens or updates the interactive `docu.md` auxiliary pane in place on both desktop and mobile remote clients, preserving scroll position when updating the same document. When the pane is already open, plugin hooks also notify it automatically after `write_file`/`edit_file` updates.
- After generating or substantially updating a Markdown report, diagram, OpenAPI spec, Slidev deck, or artifact, proactively offer or invoke `docu_preview` so the user can inspect rendered visuals while preserving native Artifact approval flows (`RequestFeedback: true`).
- Popular `theme` presets: `default`, `academic`, `business`, `technical`, `minimal`, `midnight` (all 34 built-in theme IDs are accepted; a per-preview `theme` does not overwrite the user's saved default).

## Exporting Documents (`docu_export`)
- Call `docu_export` with `formats` (`docx`, `pdf`, `epub`, `html`; defaults to `['docx']`). You can pass multiple formats in a single call to share one browser session.
- `file_path` is **optional**: if the user says "export the document on the right" / "把右边这个导出成 Word/PDF", omit `file_path` and `docu_export` automatically exports the document currently open in `docu.md`.
- In a running MCP session the last document opened by the viewer stays selected while the pane is hidden. A session used only through tools exports its most recent preview.
- `overwrite` defaults to `true` (replaces an existing output file of the same name instead of piling up `report (1).docx`, `(2)`). Set `overwrite: false` only if the user explicitly asks to keep older copies.
- Saves beside the source file unless `output_dir` is provided. Enable `reveal: true` only when the user explicitly asks to reveal/open the exported file in Finder/Explorer.
- Return the exported file path(s) reported by the tool.
