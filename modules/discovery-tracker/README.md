# Discovery Tracker (vendored)

Vendored from the Discovery Tracker handoff. Keep these files unchanged so the
upstream tests stay meaningful:

| VIPER file | Handoff file |
|---|---|
| `dt-core.js` | `src/core.js` (pure, UMD → `window.DT`) |
| `dt-viper-adapter.js` | `viper/viper-adapter.js` (pure, UMD → `window.ViperDT`) |
| `__tests__/dt-run.test.js` | `tests/run.js` (only the two require paths changed) |
| `assets/forms/*.docx` | `forms/*.docx` (official checklist templates, filled by string edit of `word/document.xml`) |
| `libs/pdfjs/pdf.min.js`, `pdf.worker.min.js` | `src/lib/` (pdf.js 3.11.174, Apache-2.0) |

Rules from the handoff: do not change rules in `dt-core.js` to make a test pass;
imports never overwrite `item.locked.*`; statuses only move forward on import;
every imported source file is kept with its SHA-256; offline, no telemetry.

VIPER-side code (store, drop zone, review dialog, views, form fill) lives in
other files in this folder and calls into `DT` / `ViperDT`.
