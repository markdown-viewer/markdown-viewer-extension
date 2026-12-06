# docu.md Preview & Export Guidance

- After authoring or substantially updating diagrams (Mermaid, PlantUML, Vega/Vega-Lite, Graphviz, Draw.io, ECharts, Infographic), OpenAPI specs (`.yaml`/`.yml`/`.json`), Slidev decks (`.slides.md`), or publication-ready Markdown reports, invoke `docu_preview` to show the rendered output in the auxiliary pane.
- Preserve Antigravity's native Artifact approval workflow (`RequestFeedback: true`) for plans and reviewable deliverables; pair with `docu_preview` when rich visual rendering (diagrams, math, OpenAPI, slides, themed print layout) adds value.
- Call `docu_export` for DOCX, PDF, EPUB, or HTML exports (omit `file_path` to export the document currently open in `docu.md`).
- Pass absolute local paths to `docu_preview` and include `workspace_root` when introducing a new project directory.
- Set `user_requested: true` when the user explicitly asks to open the target document. Omit it for automatic previews so the pane can preserve the current reading position.
