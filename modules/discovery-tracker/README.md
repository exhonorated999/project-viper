# Discovery Tracker (vendored)

Vendored from the Discovery Tracker v1.1.0 pack. Keep these files unchanged so the
upstream tests stay meaningful:

| VIPER file | Pack file |
|---|---|
| `dt-core.js` | `src/core.js` (pure, UMD → `window.DT`). One difference: the names and addresses in `DEFAULT_CONTACTS` are blank. They are real staff contacts and stay out of this repo; users enter them in the tracker's Contacts window. |
| `dt-viper-adapter.js` | `viper/viper-adapter.js` (pure, UMD → `window.ViperDT`) |
| `__tests__/dt-run.test.js` | `tests/run.js` (only the two require paths changed) |
| `assets/forms/*.docx`, `*.pdf` | `forms/` (official checklist templates and the fillable misdemeanor intake form) |
| `libs/pdfjs/pdf.min.js`, `pdf.worker.min.js` | `src/lib/` (pdf.js 3.11.174, Apache-2.0) |

Rules from the pack: do not change rules in `dt-core.js` to make a test pass;
imports never overwrite `item.locked.*`; statuses only move forward on import;
every imported source file is kept with its SHA-256; offline, no telemetry;
e-mail drafts open in the user's mail program and are never sent automatically.

VIPER-side code (store, drop zone, review dialog, views, form fill) lives in
other files in this folder and calls into `DT` / `ViperDT`.
