---
name: docu-md
description: Preview a local Markdown or diagram file in the auxiliary pane, or export it to DOCX, PDF, EPUB or HTML.
---

For a preview, call docu_pin_preview with the absolute file path. Pass the current
conversation ID when available. Include [docu.md Preview](sidecar://docu-md/viewer/)
in the reply. The pane can also discover this conversation's artifacts.

For an export, call docu_export with the source path and requested formats.
Return the paths reported by the tool. Enable reveal only when requested.
