const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  // App info
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  // Synchronous: true when running an unpackaged dev build (npm start).
  isDevBuild: () => { try { return ipcRenderer.sendSync('get-is-dev'); } catch { return false; } },
  platform: process.platform,  // 'win32' | 'darwin' | 'linux' — for telemetry & UA-aware code
  openExternalUrl: (url) => ipcRenderer.invoke('open-external-url', url),
  // Links in Case Notes: open in the VIPER browser window (remembered
  // Google / Microsoft sign-in), and wipe that sign-in from Settings.
  openWebLink: (url) => ipcRenderer.invoke('open-web-link', url),
  webLinksSignOut: () => ipcRenderer.invoke('web-links-sign-out'),

  // Resolve a real filesystem path from a dropped File (Electron 32+ safe).
  // In Electron <32, File.path also still works in the renderer.
  getPathForFile: (file) => {
    try { return webUtils && webUtils.getPathForFile ? webUtils.getPathForFile(file) : (file && file.path) || ''; }
    catch (_) { return (file && file.path) || ''; }
  },

  // Storage paths
  getStoragePaths: () => ipcRenderer.invoke('get-storage-paths'),

  // Storage health / install marker (phantom-reset protection).
  // Lets the renderer tell a genuinely new install apart from a userData
  // folder that simply has not synced/mounted yet.
  getStorageHealth: () => ipcRenderer.invoke('get-storage-health'),
  getInstallMarkerRegistration: () => ipcRenderer.invoke('get-install-marker-registration'),
  updateInstallMarker: (payload) => ipcRenderer.invoke('update-install-marker', payload || {}),

  // Storage location overrides (Settings → Storage Locations)
  getStorageOverrides: () => ipcRenderer.invoke('get-storage-overrides'),
  chooseDirectory: (opts) => ipcRenderer.invoke('choose-directory', opts || {}),
  setCasesPath: (newPath) => ipcRenderer.invoke('set-cases-path', newPath),
  setUserDataPath: (newPath) => ipcRenderer.invoke('set-userdata-path', newPath),
  resetStoragePath: (which) => ipcRenderer.invoke('reset-storage-path', which),
  migrateCases: (opts) => ipcRenderer.invoke('migrate-cases', opts),
  onMigrateProgress: (cb) => {
    const handler = (_e, payload) => { try { cb(payload); } catch (_) {} };
    ipcRenderer.on('migrate-cases-progress', handler);
    return () => ipcRenderer.removeListener('migrate-cases-progress', handler);
  },
  migrateUserData: (opts) => ipcRenderer.invoke('migrate-userdata', opts),
  onMigrateUserDataProgress: (cb) => {
    const handler = (_e, payload) => { try { cb(payload); } catch (_) {} };
    ipcRenderer.on('migrate-userdata-progress', handler);
    return () => ipcRenderer.removeListener('migrate-userdata-progress', handler);
  },
  restartApp: () => ipcRenderer.invoke('restart-app'),

  // PULSE (.pulse) case import — ICAC P.U.L.S.E. → VIPER migration
  pulsePickFile: () => ipcRenderer.invoke('pulse-pick-file'),
  pulseValidate: (args) => ipcRenderer.invoke('pulse-validate', args),
  pulseImport: (args) => ipcRenderer.invoke('pulse-import', args),
  onPulseImportProgress: (handler) => {
    ipcRenderer.removeAllListeners('pulse-import-progress');
    ipcRenderer.on('pulse-import-progress', (_e, data) => handler(data));
  },

  deleteCaseFolder: (caseNumber) => ipcRenderer.invoke('delete-case-folder', caseNumber),
  createCaseFolder: (caseNumber) => ipcRenderer.invoke('create-case-folder', caseNumber),
  renameCaseFolder: (from, to) => ipcRenderer.invoke('rename-case-folder', { from, to }),
  caseFolderExists: (caseNumber) => ipcRenderer.invoke('case-folder-exists', caseNumber),
  saveCaseTextFile: (data) => ipcRenderer.invoke('save-case-text-file', data),
  deleteCaseEvidence: (caseNumber) => ipcRenderer.invoke('delete-case-evidence', caseNumber),

  // Per-case auto-snapshot (data-loss recovery, v2.8.4+)
  saveCaseSnapshot: (data) => ipcRenderer.invoke('save-case-snapshot', data),
  loadCaseSnapshot: (caseNumber) => ipcRenderer.invoke('load-case-snapshot', caseNumber),
  listCaseSnapshots: () => ipcRenderer.invoke('list-case-snapshots'),
  deleteCaseSnapshot: (caseNumber) => ipcRenderer.invoke('delete-case-snapshot', caseNumber),

  // Note attachments — saved to cases/{caseNumber}/Notes/ on disk,
  // automatically included in the DA Export ZIP.
  noteSaveAttachment: (data) => ipcRenderer.invoke('note-save-attachment', data),
  noteReadAttachment: (data) => ipcRenderer.invoke('note-read-attachment', data),
  noteDeleteAttachment: (data) => ipcRenderer.invoke('note-delete-attachment', data),
  // Generic per-case attachment store. `kind` picks the destination folder
  // from a fixed allow-list in the main process (notes / consentSearch /
  // vehicles / photos) — modules that used to base64 files into localStorage
  // keep only the returned fileName.
  caseAttachmentSave: (data) => ipcRenderer.invoke('case-attachment-save', data),
  caseAttachmentRead: (data) => ipcRenderer.invoke('case-attachment-read', data),
  caseAttachmentDelete: (data) => ipcRenderer.invoke('case-attachment-delete', data),
  // Copy an imported source file (RMS report PDF, …) into the case folder.
  // {caseNumber, kind, sourcePath} → {success, fileName, size, sha256, encrypted, reused}
  caseSourceKeep: (data) => ipcRenderer.invoke('case-source-keep', data),
  // Case record photos/documents (modules/_shared/case-blobs.js). SYNC on
  // purpose — they run underneath localStorage.getItem/setItem. Never throw:
  // an IPC failure comes back as a result, so the data simply stays inline.
  caseBlobPutSync: (data) => { try { return ipcRenderer.sendSync('case-blob-put-sync', data); } catch (e) { return { ok: false, code: 'IPC', error: String((e && e.message) || e) }; } },
  caseBlobReadSync: (data) => { try { return ipcRenderer.sendSync('case-blob-read-sync', data); } catch (e) { return { ok: false, code: 'IPC', error: String((e && e.message) || e) }; } },
  noteListAttachments: (caseNumber) => ipcRenderer.invoke('note-list-attachments', caseNumber),
  // Area Canvas media — photos/video/audio per canvass entry, saved to
  // cases/{caseNumber}/Canvas Media/ on disk for the same reason note
  // attachments are: localStorage cannot hold a video.
  canvasSaveMedia: (data) => ipcRenderer.invoke('canvas-save-media', data),
  canvasReadMedia: (data) => ipcRenderer.invoke('canvas-read-media', data),
  canvasDeleteMedia: (data) => ipcRenderer.invoke('canvas-delete-media', data),
  canvasMediaToEvidence: (data) => ipcRenderer.invoke('canvas-media-to-evidence', data),
  // Field Work media — same contract, its own folder
  // (cases/{caseNumber}/Field Work Media/). Kept apart from canvass so one
  // module's delete can never take the other module's files.
  fieldWorkSaveMedia: (data) => ipcRenderer.invoke('fieldwork-save-media', data),
  fieldWorkReadMedia: (data) => ipcRenderer.invoke('fieldwork-read-media', data),
  fieldWorkDeleteMedia: (data) => ipcRenderer.invoke('fieldwork-delete-media', data),
  fieldWorkMediaToEvidence: (data) => ipcRenderer.invoke('fieldwork-media-to-evidence', data),
  notesExportMergeAttachments: (data) => ipcRenderer.invoke('notes-export-merge-attachments', data),

  // Backup & Restore
  selectBackupDirectory: () => ipcRenderer.invoke('select-backup-directory'),
  createBackup: (data) => ipcRenderer.invoke('create-backup', data),
  createBackupZip: (data) => ipcRenderer.invoke('create-backup-zip', data),
  selectBackupFile: () => ipcRenderer.invoke('select-backup-file'),
  restoreBackup: (data) => ipcRenderer.invoke('restore-backup', data),
  restoreBackupZip: (data) => ipcRenderer.invoke('restore-backup-zip', data),
  autoBackupGet: () => ipcRenderer.invoke('auto-backup-get'),
  autoBackupSet: (patch) => ipcRenderer.invoke('auto-backup-set', patch),
  autoBackupRun: (args) => ipcRenderer.invoke('auto-backup-run', args),
  backupList: (args) => ipcRenderer.invoke('backup-list', args),

  // Agency packs (installed warrant template libraries)
  agencyPackList: () => ipcRenderer.invoke('agency-pack-list'),
  agencyPackGet: (id) => ipcRenderer.invoke('agency-pack-get', id),
  agencyPackChoose: () => ipcRenderer.invoke('agency-pack-choose'),
  agencyPackInstall: (filePath) => ipcRenderer.invoke('agency-pack-install', filePath),
  agencyPackRemove: (id) => ipcRenderer.invoke('agency-pack-remove', id),
  agencyPackVerify: (id) => ipcRenderer.invoke('agency-pack-verify', id),
  agencyPackBuild: (req) => ipcRenderer.invoke('agency-pack-build', req),
  agencyPackOpenOutput: (req) => ipcRenderer.invoke('agency-pack-open-output', req),
  agencyPackExport: (id) => ipcRenderer.invoke('agency-pack-export', id),
  // Pack editor (create / edit a pack inside VIPER)
  agencyPackDrafts: () => ipcRenderer.invoke('agency-pack-drafts'),
  agencyPackDraftCreate: (req) => ipcRenderer.invoke('agency-pack-draft-create', req),
  agencyPackDraftOpen: (req) => ipcRenderer.invoke('agency-pack-draft-open', req),
  agencyPackDraftGet: (id) => ipcRenderer.invoke('agency-pack-draft-get', id),
  agencyPackDraftOp: (req) => ipcRenderer.invoke('agency-pack-draft-op', req),
  agencyPackDraftAddTemplates: (req) => ipcRenderer.invoke('agency-pack-draft-add-templates', req),
  agencyPackDraftReplaceTemplate: (req) => ipcRenderer.invoke('agency-pack-draft-replace-template', req),
  agencyPackDraftPreview: (req) => ipcRenderer.invoke('agency-pack-draft-preview', req),
  agencyPackDraftSave: (id) => ipcRenderer.invoke('agency-pack-draft-save', id),
  agencyPackDraftDiscard: (id) => ipcRenderer.invoke('agency-pack-draft-discard', id),
  // Agency form sets (modules/case-forms)
  ajBookingStatus: () => ipcRenderer.invoke('aj-booking-status'),
  ajBookingEnable: () => ipcRenderer.invoke('aj-booking-enable'),
  ajBookingDisable: () => ipcRenderer.invoke('aj-booking-disable'),
  ajBookingInspect: () => ipcRenderer.invoke('aj-booking-inspect'),
  ajBookingPage: (req) => ipcRenderer.invoke('aj-booking-page', req),
  ajBookingFill: (req) => ipcRenderer.invoke('aj-booking-fill', req),
  caseFormsInstalled: () => ipcRenderer.invoke('case-forms-installed'),
  caseFormsLibrary: (req) => ipcRenderer.invoke('case-forms-library', req),
  caseFormsEnable: (req) => ipcRenderer.invoke('case-forms-enable', req),
  caseFormsRemove: (id) => ipcRenderer.invoke('case-forms-remove', id),
  caseFormsVerify: (id) => ipcRenderer.invoke('case-forms-verify', id),
  caseFormsChooseFile: () => ipcRenderer.invoke('case-forms-choose-file'),
  caseFormsInstallFile: (filePath) => ipcRenderer.invoke('case-forms-install-file', filePath),
  caseFormsGetForm: (req) => ipcRenderer.invoke('case-forms-get-form', req),
  caseFormsFill: (req) => ipcRenderer.invoke('case-forms-fill', req),
  caseFormsCaseFiles: (req) => ipcRenderer.invoke('case-forms-case-files', req),
  caseFormsOpen: (req) => ipcRenderer.invoke('case-forms-open', req),
  prosecutionIntakePdf: (req) => ipcRenderer.invoke('prosecution-intake-pdf', req),
  // Victims tab → NCMEC CVIP submission PDF (ICAC cases): preview / print / saveAs / reveal.
  cvipPdf: (req) => ipcRenderer.invoke('cvip-pdf', req),
  discoveryTracker: (req) => ipcRenderer.invoke('discovery-tracker', req),
  fieldWorkSignSend: (req) => ipcRenderer.invoke('fieldwork-sign-send', req),
  fieldWorkSignCollect: (req) => ipcRenderer.invoke('fieldwork-sign-collect', req),

  // Diagnostic Report (diagnostic-edition builds)
  isDiagnosticMode: () => ipcRenderer.invoke('is-diagnostic-mode'),
  generateDiagnosticReport: () => ipcRenderer.invoke('generate-diagnostic-report'),
  showItemInFolder: (p) => ipcRenderer.invoke('show-item-in-folder', p),
  openCaseFolder: (opts) => ipcRenderer.invoke('open-case-folder', opts),

  // RMS PDF Import
  openReportWindow: (caseNumber) => ipcRenderer.invoke('open-report-window', caseNumber),
  reportGet: (caseNumber) => ipcRenderer.invoke('report-get', caseNumber),
  reportSave: (caseNumber, content, lastSaved) => ipcRenderer.invoke('report-save', caseNumber, content, lastSaved),

  // Case Notes pop-out. Addressed by note id as well as case number,
  // because a case has many notes but only one report.
  openNoteWindow: (caseNumber, noteId) => ipcRenderer.invoke('open-note-window', caseNumber, noteId),
  noteGet: (caseNumber, noteId) => ipcRenderer.invoke('note-get', caseNumber, noteId),
  noteSave: (caseNumber, noteId, contentHtml, title) => ipcRenderer.invoke('note-save', caseNumber, noteId, contentHtml, title),
  selectRmsFiles: () => ipcRenderer.invoke('select-rms-files'),
  selectCybertipFiles: () => ipcRenderer.invoke('select-cybertip-files'),
  selectDmvFile: () => ipcRenderer.invoke('select-dmv-file'),
  extractPdfText: (filePath) => ipcRenderer.invoke('extract-pdf-text', filePath),
  // Supplementary sparse-text OCR of specific pages. Used only by the Arkansas
  // NIBRS incident-report importer to recover typed names that Tesseract's
  // layout-preserving pass drops. extractPdfText is unchanged.
  ocrPdfPagesSparse: (filePath, pages, psm) => ipcRenderer.invoke('ocr-pdf-pages-sparse', filePath, pages, psm),
  ocrPdfPagesBanded: (filePath, pages) => ipcRenderer.invoke('ocr-pdf-pages-banded', filePath, pages),
  // Re-reads a PDF's own text layer in visual (reading) order. Returns no
  // pages for a scan, which has no text layer. extractPdfText is unchanged.
  pdfPageRows: (filePath) => ipcRenderer.invoke('pdf-page-rows', filePath),
  readFileAsDataUrl: (filePath) => ipcRenderer.invoke('read-file-as-data-url', filePath),
  resolveWarrantPath: (data) => ipcRenderer.invoke('resolve-warrant-path', data),
  viewWarrantExternal: (filePath) => ipcRenderer.invoke('view-warrant-external', filePath),
  deleteWarrantFiles: (opts) => ipcRenderer.invoke('delete-warrant-files', opts),

  // Parser Submission — structural sample of unsupported warrant format
  parserSamplePickFolder: () => ipcRenderer.invoke('parser-sample-pick-folder'),
  parserSamplePickZip: () => ipcRenderer.invoke('parser-sample-pick-zip'),
  parserSamplePickFile: () => ipcRenderer.invoke('parser-sample-pick-file'),
  parserSampleBuild: (opts) => ipcRenderer.invoke('parser-sample-build', opts),
  parserSampleSubmit: (opts) => ipcRenderer.invoke('parser-sample-submit', opts),
  onParserSampleProgress: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_evt, payload) => { try { cb(payload); } catch {} };
    ipcRenderer.on('parser-sample-progress', handler);
    return () => ipcRenderer.removeListener('parser-sample-progress', handler);
  },

  // Case Export / Import
  saveCaseExport: (data) => ipcRenderer.invoke('save-case-export', data),
  openCaseImport: () => ipcRenderer.invoke('open-case-import'),
  // .vcase v2 — the package is a ZIP that may carry the case files and may
  // be password sealed, so reading it is two steps: read the data half
  // (prompting for a password if it is sealed), then land the files once the
  // officer has said where they are going.
  vcaseRead: (data) => ipcRenderer.invoke('vcase-read', data),
  vcaseExtractFiles: (data) => ipcRenderer.invoke('vcase-extract-files', data),
  caseFilesSummary: (caseNumber) => ipcRenderer.invoke('case-files-summary', caseNumber),
  saveDAExport: (data) => ipcRenderer.invoke('save-da-export', data),

  // Offense Reference Export / Import
  saveOffenseExport: (data) => ipcRenderer.invoke('save-offense-export', data),
  openOffenseImport: () => ipcRenderer.invoke('open-offense-import'),

  // Identifier Lookups
  arinLookup: (ipAddress) => ipcRenderer.invoke('arin-lookup', ipAddress),
  verifyEmail: (email) => ipcRenderer.invoke('verify-email', email),
  // Real ICMP ping (with TCP fallback for ICMP-filtered hosts).
  // opts: string host, or { host, count }
  pingHost: (opts) => ipcRenderer.invoke('ping-host', opts),

  // FMCSA Carrier Lookup
  fmcsaLookup: (params) => ipcRenderer.invoke('fmcsa-lookup', params),

  // GenLogs API Proxy
  genlogsRequest: (opts) => ipcRenderer.invoke('genlogs-request', opts),

  // Google Warrant Parser
  googleWarrantScan: (data) => ipcRenderer.invoke('google-warrant-scan', data),
  googleWarrantImport: (data) => ipcRenderer.invoke('google-warrant-import', data),
  googleWarrantPickFile: (opts) => ipcRenderer.invoke('google-warrant-pick-file', opts),
  googleWarrantReadMedia: (data) => ipcRenderer.invoke('google-warrant-read-media', data),
  googleWarrantGetMediaUrl: (data) => ipcRenderer.invoke('google-warrant-get-media-url', data),
  googleWarrantOpenMedia: (data) => ipcRenderer.invoke('google-warrant-open-media', data),
  googleWarrantEmailsPage: (data) => ipcRenderer.invoke('google-warrant-emails-page', data),
  googleWarrantEmail: (data) => ipcRenderer.invoke('google-warrant-email', data),
  googleWarrantLocations: (data) => ipcRenderer.invoke('google-warrant-locations', data),
  googleWarrantStoreStats: (data) => ipcRenderer.invoke('google-warrant-store-stats', data),
  googleWarrantOverflowPage: (data) => ipcRenderer.invoke('google-warrant-overflow-page', data),
  googleWarrantStoreDelete: (data) => ipcRenderer.invoke('google-warrant-store-delete', data),
  crashLogInfo: () => ipcRenderer.invoke('crash-log-info'),
  crashLogOpenFolder: () => ipcRenderer.invoke('crash-log-open-folder'),
  crashLogExport: () => ipcRenderer.invoke('crash-log-export'),
  crashLogClear: () => ipcRenderer.invoke('crash-log-clear'),

  // META Warrant Parser
  metaWarrantScan: (data) => ipcRenderer.invoke('meta-warrant-scan', data),
  metaWarrantImport: (data) => ipcRenderer.invoke('meta-warrant-import', data),
  metaWarrantPickFile: () => ipcRenderer.invoke('meta-warrant-pick-file'),
  metaWarrantReadMedia: (data) => ipcRenderer.invoke('meta-warrant-read-media', data),
  metaWarrantOverview: (data) => ipcRenderer.invoke('meta-warrant-overview', data),
  metaWarrantQuery: (data) => ipcRenderer.invoke('meta-warrant-query', data),
  metaWarrantMediaUrl: (data) => ipcRenderer.invoke('meta-warrant-media-url', data),
  metaWarrantListStores: (data) => ipcRenderer.invoke('meta-warrant-list-stores', data),
  metaWarrantDeleteStore: (data) => ipcRenderer.invoke('meta-warrant-delete-store', data),
  onMetaWarrantImportProgress: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const handler = (_evt, payload) => { try { cb(payload); } catch {} };
    ipcRenderer.on('meta-warrant-import-progress', handler);
    return () => ipcRenderer.removeListener('meta-warrant-import-progress', handler);
  },

  // KIK Warrant Parser
  kikWarrantScan: (data) => ipcRenderer.invoke('kik-warrant-scan', data),
  kikWarrantImport: (data) => ipcRenderer.invoke('kik-warrant-import', data),
  kikWarrantPickFile: () => ipcRenderer.invoke('kik-warrant-pick-file'),
  kikWarrantReadMedia: (data) => ipcRenderer.invoke('kik-warrant-read-media', data),

  // Snapchat Warrant Parser
  snapchatWarrantScan: (data) => ipcRenderer.invoke('snapchat-warrant-scan', data),
  snapchatWarrantImport: (data) => ipcRenderer.invoke('snapchat-warrant-import', data),
  snapchatWarrantPickFile: () => ipcRenderer.invoke('snapchat-warrant-pick-file'),
  snapchatWarrantReadMedia: (data) => ipcRenderer.invoke('snapchat-warrant-read-media', data),
  snapchatWarrantLoadData: (data) => ipcRenderer.invoke('snapchat-warrant-load-data', data),
  snapchatWarrantSaveData: (data) => ipcRenderer.invoke('snapchat-warrant-save-data', data),
  snapchatWarrantDeleteData: (data) => ipcRenderer.invoke('snapchat-warrant-delete-data', data),
  xWarrantScan: (data) => ipcRenderer.invoke('x-warrant-scan', data),
  xWarrantImport: (data) => ipcRenderer.invoke('x-warrant-import', data),
  xWarrantPickFile: () => ipcRenderer.invoke('x-warrant-pick-file'),
  xWarrantReadMedia: (data) => ipcRenderer.invoke('x-warrant-read-media', data),
  // BitTorrent (Torrential Downpour) tab
  btPickSource: () => ipcRenderer.invoke('bt-pick-source'),
  btScan: (data) => ipcRenderer.invoke('bt-scan', data),
  btImport: (data) => ipcRenderer.invoke('bt-import', data),
  btCancel: (data) => ipcRenderer.invoke('bt-cancel', data),
  btRead: (data) => ipcRenderer.invoke('bt-read', data),
  btDelete: (data) => ipcRenderer.invoke('bt-delete', data),
  btMediaList: (data) => ipcRenderer.invoke('bt-media-list', data),
  btMediaUrl: (data) => ipcRenderer.invoke('bt-media-url', data),
  btVideo: (data) => ipcRenderer.invoke('bt-video', data),
  btVerify: (data) => ipcRenderer.invoke('bt-verify', data),
  onBtProgress: (callback) => {
    const handler = (_e, data) => callback(data);
    ipcRenderer.on('bt-progress', handler);
    return () => ipcRenderer.removeListener('bt-progress', handler);
  },
  // Streamable viper-media:// URL for an extracted Snapchat / KIK / X file
  // (video thumbnails + playback without base64-ing the whole file).
  warrantMediaUrl: (data) => ipcRenderer.invoke('warrant-media-url', data),
  // Old-format video in the warrant tabs: { op:'play'|'thumb', filePath | caseNumber+storeKey+ref }.
  warrantVideo: (args) => ipcRenderer.invoke('warrant-video', args),

  // Discord Warrant Parser
  discordWarrantScan: (data) => ipcRenderer.invoke('discord-warrant-scan', data),
  discordWarrantImport: (data) => ipcRenderer.invoke('discord-warrant-import', data),
  discordWarrantPickFile: () => ipcRenderer.invoke('discord-warrant-pick-file'),
  discordWarrantReadMedia: (data) => ipcRenderer.invoke('discord-warrant-read-media', data),
  discordWarrantSaveStore: (data) => ipcRenderer.invoke('discord-warrant-save-store', data),
  discordWarrantLoadStore: (data) => ipcRenderer.invoke('discord-warrant-load-store', data),
  discordWarrantReadChannel: (data) => ipcRenderer.invoke('discord-warrant-read-channel', data),
  discordWarrantReadPage: (data) => ipcRenderer.invoke('discord-warrant-read-page', data),
  discordWarrantSearchChannel: (data) => ipcRenderer.invoke('discord-warrant-search-channel', data),
  discordWarrantDeleteStore: (data) => ipcRenderer.invoke('discord-warrant-delete-store', data),

  // ── Custom "bring your own tool" investigative resources ──────────
  // Bounds/visible mirror the built-in resource bridges but are keyed by
  // tool id instead of having one pair per resource.
  // NOTE: there is deliberately no "read credentials" bridge. Passwords
  // are written into the main-process vault and injected from there; they
  // never come back across this boundary.
  customToolSetBounds: (data) => ipcRenderer.send('custom-tool-set-bounds', data),
  customToolSetVisible: (data) => ipcRenderer.send('custom-tool-set-visible', data),
  customToolSaveCreds: (data) => ipcRenderer.invoke('custom-tool-save-creds', data),
  customToolCredStatus: (id) => ipcRenderer.invoke('custom-tool-cred-status', id),
  customToolClearCreds: (id) => ipcRenderer.invoke('custom-tool-clear-creds', id),
  customToolForget: (id) => ipcRenderer.invoke('custom-tool-forget', id),
  customToolReload: (data) => ipcRenderer.invoke('custom-tool-reload', data),

  // Datapilot mobile-forensic CSV export parser
  datapilotScan: (data) => ipcRenderer.invoke('datapilot-scan', data),
  datapilotPickFolder: () => ipcRenderer.invoke('datapilot-pick-folder'),
  datapilotImport: (data) => ipcRenderer.invoke('datapilot-import', data),
  datapilotLoadData: (data) => ipcRenderer.invoke('datapilot-load-data', data),
  datapilotSaveData: (data) => ipcRenderer.invoke('datapilot-save-data', data),
  datapilotDeleteData: (data) => ipcRenderer.invoke('datapilot-delete-data', data),
  datapilotReadMedia: (data) => ipcRenderer.invoke('datapilot-read-media', data),
  datapilotGetMediaUrl: (data) => ipcRenderer.invoke('datapilot-get-media-url', data),
  datapilotExportFlagsBundle: (data) => ipcRenderer.invoke('datapilot-export-flags-bundle', data),
  datapilotReadBundleFile: (data) => ipcRenderer.invoke('datapilot-read-bundle-file', data),
  datapilotBundleMediaUrl: (data) => ipcRenderer.invoke('datapilot-bundle-media-url', data),

  // Generic Warrant Flag-to-Evidence (shared by Discord, Google, Meta, KIK, Snapchat, Aperture)
  warrantExportFlagsBundle: (data) => ipcRenderer.invoke('warrant-export-flags-bundle', data),
  warrantReadBundleFile: (data) => ipcRenderer.invoke('warrant-read-bundle-file', data),
  datapilotFolderSize: (data) => ipcRenderer.invoke('datapilot-folder-size', data),
  datapilotFolderExists: (data) => ipcRenderer.invoke('datapilot-folder-exists', data),
  datapilotCopyToEvidence: (data) => ipcRenderer.invoke('datapilot-copy-to-evidence', data),
  datapilotOnCopyProgress: (cb) => {
    const listener = (_e, payload) => { try { cb(payload); } catch (_) {} };
    ipcRenderer.on('datapilot-copy-progress', listener);
    return () => ipcRenderer.removeListener('datapilot-copy-progress', listener);
  },

  // Field Security
  securityCheck: () => ipcRenderer.invoke('security-check'),
  securitySetup: (data) => ipcRenderer.invoke('security-setup', data),
  securityUnlock: (data) => ipcRenderer.invoke('security-unlock', data),
  securityRecover: (data) => ipcRenderer.invoke('security-recover', data),
  securityChangePassword: (data) => ipcRenderer.invoke('security-change-password', data),
  securityNewRecoveryKey: () => ipcRenderer.invoke('security-new-recovery-key'),
  securityDisable: () => ipcRenderer.invoke('security-disable'),
  securityNavigateApp: () => ipcRenderer.invoke('security-navigate-app'),
  securitySaveVault: (data) => ipcRenderer.invoke('security-save-vault', data),
  securityLock: (opts) => ipcRenderer.invoke('security-lock', opts),

  // v3.8.7 — Field Security Recovery
  securityRecoveryCreateSession: (data) => ipcRenderer.invoke('security-recovery-create-session', data),
  securityRecoveryScan: (data) => ipcRenderer.invoke('security-recovery-scan', data),
  securityRecoveryPreflight: (data) => ipcRenderer.invoke('security-recovery-preflight', data),
  securityRecoveryDecryptAll: (data) => ipcRenderer.invoke('security-recovery-decrypt-all', data),
  securityRecoveryDispose: (data) => ipcRenderer.invoke('security-recovery-dispose', data),
  securityRecoveryPickConfig: () => ipcRenderer.invoke('security-recovery-pick-config'),
  securityRecoveryPickWorkingDir: () => ipcRenderer.invoke('security-recovery-pick-working-dir'),
  securityRecoveryPickSearchRoot: () => ipcRenderer.invoke('security-recovery-pick-search-root'),
  securityRecoverySearchConfig: (data) => ipcRenderer.invoke('security-recovery-search-config', data),
  securityRecoverySearchOnProgress: (cb) => {
    const handler = (_evt, p) => { try { cb(p); } catch (_) {} };
    ipcRenderer.on('security-recovery-search-progress', handler);
    return () => ipcRenderer.removeListener('security-recovery-search-progress', handler);
  },
  securityScanEncryptedSummary: () => ipcRenderer.invoke('security-scan-encrypted-summary'),
  securityRecoveryOnProgress: (cb) => {
    const handler = (_evt, p) => { try { cb(p); } catch (_) {} };
    ipcRenderer.on('security-recovery-progress', handler);
    return () => ipcRenderer.removeListener('security-recovery-progress', handler);
  },
  securityDisableOnProgress: (cb) => {
    const handler = (_evt, p) => { try { cb(p); } catch (_) {} };
    ipcRenderer.on('security-disable-progress', handler);
    return () => ipcRenderer.removeListener('security-disable-progress', handler);
  },

  // Audit log
  auditLogRead: (opts) => ipcRenderer.invoke('audit-log-read', opts),
  auditLogExport: () => ipcRenderer.invoke('audit-log-export'),
  auditLogVerify: () => ipcRenderer.invoke('audit-log-verify'),
  auditLogSetEventForwarding: (enabled) => ipcRenderer.invoke('audit-log-set-event-forwarding', enabled),
  auditLogWrite: (payload) => ipcRenderer.invoke('audit-log-write', payload),

  // Evidence file storage
  selectEvidenceFiles: (data) => ipcRenderer.invoke('select-evidence-files', data),
  copyEvidenceFile: (data) => ipcRenderer.invoke('copy-evidence-file', data),
  evidenceListFolder: (folderPath) => ipcRenderer.invoke('evidence-list-folder', folderPath),
  // Large-evidence copy: byte progress, cancel, free-space preflight, folder-scan progress.
  onEvidenceCopyProgress: (cb) => {
    const listener = (_e, payload) => { try { cb(payload); } catch (_) {} };
    ipcRenderer.on('evidence-copy-progress', listener);
    return () => ipcRenderer.removeListener('evidence-copy-progress', listener);
  },
  onEvidenceScanProgress: (cb) => {
    const listener = (_e, payload) => { try { cb(payload); } catch (_) {} };
    ipcRenderer.on('evidence-scan-progress', listener);
    return () => ipcRenderer.removeListener('evidence-scan-progress', listener);
  },
  cancelEvidenceCopy: (jobId) => ipcRenderer.invoke('evidence-copy-cancel', jobId),
  clearEvidenceCopy: (jobId) => ipcRenderer.invoke('evidence-copy-clear', jobId),
  evidenceFreeSpace: (data) => ipcRenderer.invoke('evidence-free-space', data),
  evidenceReleaseFiles: (data) => ipcRenderer.invoke('evidence-release-files', data),
  saveEvidenceFile: (data) => ipcRenderer.invoke('save-evidence-file', data),
  saveAppDataFile: (data) => ipcRenderer.invoke('save-appdata-file', data),
  copyAppDataFile: (data) => ipcRenderer.invoke('copy-appdata-file', data),
  deleteAppDataFile: (filePath) => ipcRenderer.invoke('delete-appdata-file', filePath),
  readEvidenceFile: (filePath) => ipcRenderer.invoke('read-evidence-file', filePath),
  // Evidence tab, one file at a time (modules/_shared/evidence-view.js)
  evidenceMediaUrl: (args) => ipcRenderer.invoke('evidence-media-url', args),
  evidenceThumb: (args) => ipcRenderer.invoke('evidence-thumb', args),
  // Old video formats: a converted playback copy (modules/_shared/video-playback.js)
  videoPlaybackUrl: (args) => ipcRenderer.invoke('video-playback-url', args),
  // One still from an exact point of a video file ({ filePath, atSec, size } → { success, dataUrl })
  videoFrame: (args) => ipcRenderer.invoke('video-frame', args),
  onVideoPlaybackProgress: (callback) => {
    const handler = (_e, data) => callback(data);
    ipcRenderer.on('video-playback-progress', handler);
    return () => ipcRenderer.removeListener('video-playback-progress', handler);
  },
  // Files inside a ZIP filed as evidence (CyberTips from the ICAC Data System)
  evidenceZipList: (zipPath) => ipcRenderer.invoke('evidence-zip-list', zipPath),
  evidenceZipRead: (zipPath, entryName, inZip) => ipcRenderer.invoke('evidence-zip-read', zipPath, entryName, inZip || ''),
  // Source Validation — see modules/_shared/source-locator.js
  sourceLocate: (req) => ipcRenderer.invoke('source-locate', req),
  sourceView: (req) => ipcRenderer.invoke('source-view', req),
  sourceHash: (req) => ipcRenderer.invoke('source-hash', req),
  sourceFingerprint: (req) => ipcRenderer.invoke('source-fingerprint', req),
  sourceCiteBatch: (req) => ipcRenderer.invoke('source-cite-batch', req),
  sourceReveal: (req) => ipcRenderer.invoke('source-reveal', req),
  sourceOpenExternal: (req) => ipcRenderer.invoke('source-open-external', req),
  sourceSaveCopy: (req) => ipcRenderer.invoke('source-save-copy', req),
  sourcePickOriginal: (req) => ipcRenderer.invoke('source-pick-original', req),

  // ── Whisper on-device transcription (Faster-Whisper-XXL) ──
  whisperStatus: () => ipcRenderer.invoke('whisper-status'),
  whisperTranscribe: (opts) => ipcRenderer.invoke('whisper-transcribe', opts),
  whisperCancel: (jobId) => ipcRenderer.invoke('whisper-cancel', jobId),
  whisperDownloadModel: (opts) => ipcRenderer.invoke('whisper-download-model', opts),
  onWhisperProgress: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('whisper-progress', listener);
    return () => ipcRenderer.removeListener('whisper-progress', listener);
  },

  // ── Dictation (record → transcribe → Reports editor) ──
  // Batch mode: renderer records the mic, then hands the audio bytes here for
  // one-shot Whisper transcription (cleaner/more accurate than live streaming).
  dictationTranscribe: (opts) => ipcRenderer.invoke('dictation-transcribe', opts),
  // Live streaming handlers (retained; not used by the batch UI).
  dictationStatus: () => ipcRenderer.invoke('dictation-status'),
  dictationStart: (opts) => ipcRenderer.invoke('dictation-start', opts),
  dictationStop: () => ipcRenderer.invoke('dictation-stop'),
  onDictationPartial: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('dictation-partial', listener);
    return () => ipcRenderer.removeListener('dictation-partial', listener);
  },
  onDictationFinal: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('dictation-final', listener);
    return () => ipcRenderer.removeListener('dictation-final', listener);
  },
  onDictationEnded: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('dictation-ended', listener);
    return () => ipcRenderer.removeListener('dictation-ended', listener);
  },

  // ── On-demand Whisper engine manager (download / install / remove) ──
  // The Whisper engines are not bundled in the installer; they are fetched on
  // demand from Settings and installed into <userData>/engines. See
  // electron-main.js whisper-engine-* handlers.
  whisperEngineStatus: () => ipcRenderer.invoke('whisper-engine-status'),
  whisperEngineDownload: (opts) => ipcRenderer.invoke('whisper-engine-download', opts),
  whisperEngineInstallFile: (opts) => ipcRenderer.invoke('whisper-engine-install-file', opts),
  whisperEngineRemove: () => ipcRenderer.invoke('whisper-engine-remove'),
  onWhisperEngineProgress: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('whisper-engine-progress', listener);
    return () => ipcRenderer.removeListener('whisper-engine-progress', listener);
  },

  // ── Translation language packs (Settings › Language packs) ──
  // See modules/translation/translation-ipc.js.
  translationPacksList: () => ipcRenderer.invoke('translation-packs-list'),
  translationPackInstallFile: (opts) => ipcRenderer.invoke('translation-pack-install-file', opts || {}),
  translationPackReimport: (key) => ipcRenderer.invoke('translation-pack-reimport', key),
  translationPackDownload: (key) => ipcRenderer.invoke('translation-pack-download', key),
  translationPackDownloadCancel: (key) => ipcRenderer.invoke('translation-pack-download-cancel', key),
  translationPackRemove: (key) => ipcRenderer.invoke('translation-pack-remove', key),
  translationPackRestore: (key) => ipcRenderer.invoke('translation-pack-restore', key),
  translationPackOpenFolder: () => ipcRenderer.invoke('translation-pack-open-folder'),
  translationPackOpenDownloadPage: () => ipcRenderer.invoke('translation-pack-open-download-page'),
  translationPackLicense: (key) => ipcRenderer.invoke('translation-pack-license', key),
  translationPackTest: (key) => ipcRenderer.invoke('translation-pack-test', key),
  translationSetEnabled: (enabled) => ipcRenderer.invoke('translation-set-enabled', !!enabled),
  onTranslationPackProgress: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('translation-pack-progress', listener);
    return () => ipcRenderer.removeListener('translation-pack-progress', listener);
  },
  // Message translation inside a case (Mobile Parser). Translations are kept
  // apart from the evidence in cases/<case>/Translations.
  translationCaseLoad: (a) => ipcRenderer.invoke('translation-case-load', a || {}),
  translationConfirm: (a) => ipcRenderer.invoke('translation-confirm', a || {}),
  translationDismiss: (a) => ipcRenderer.invoke('translation-dismiss', a || {}),
  translationOverride: (a) => ipcRenderer.invoke('translation-override', a || {}),
  translationSwitch: (a) => ipcRenderer.invoke('translation-switch', a || {}),
  translationJobStart: (a) => ipcRenderer.invoke('translation-job-start', a || {}),
  translationJobCancel: (a) => ipcRenderer.invoke('translation-job-cancel', a || {}),
  translationCorrect: (a) => ipcRenderer.invoke('translation-correct', a || {}),
  translationRevert: (a) => ipcRenderer.invoke('translation-correction-revert', a || {}),
  translationViewChanged: (a) => ipcRenderer.invoke('translation-view-changed', a || {}),
  onTranslationJobProgress: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('translation-job-progress', listener);
    return () => ipcRenderer.removeListener('translation-job-progress', listener);
  },

  // Computer Parser (E01 disk images). See modules/computer-parser/e01-ipc.js.
  e01Pick: (a) => ipcRenderer.invoke('e01-pick', a || {}),
  e01Locate: (a) => ipcRenderer.invoke('e01-locate', a || {}),
  e01Find: (a) => ipcRenderer.invoke('e01-find', a || {}),
  e01Inspect: (a) => ipcRenderer.invoke('e01-inspect', a || {}),
  e01Add: (a) => ipcRenderer.invoke('e01-add', a || {}),
  e01List: (a) => ipcRenderer.invoke('e01-list', a || {}),
  e01Open: (a) => ipcRenderer.invoke('e01-open', a || {}),
  e01Verify: (a) => ipcRenderer.invoke('e01-verify', a || {}),
  e01VerifyCancel: (a) => ipcRenderer.invoke('e01-verify-cancel', a || {}),
  e01Verifications: (a) => ipcRenderer.invoke('e01-verifications', a || {}),
  e01Remove: (a) => ipcRenderer.invoke('e01-remove', a || {}),
  e01SetEnabled: (on) => ipcRenderer.invoke('e01-set-enabled', !!on),
  e01Jobs: () => ipcRenderer.invoke('e01-jobs'),
  e01Env: (a) => ipcRenderer.invoke('e01-env', a || {}),
  onE01Progress: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('e01-progress', listener);
    return () => ipcRenderer.removeListener('e01-progress', listener);
  },
  onE01VerifyDone: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('e01-verify-done', listener);
    return () => ipcRenderer.removeListener('e01-verify-done', listener);
  },
  e01IndexStart: (a) => ipcRenderer.invoke('e01-index-start', a || {}),
  e01HashStart: (a) => ipcRenderer.invoke('e01-hash-start', a || {}),
  e01JobCancel: (a) => ipcRenderer.invoke('e01-job-cancel', a || {}),
  e01FsSummary: (a) => ipcRenderer.invoke('e01-fs-summary', a || {}),
  e01FsTree: (a) => ipcRenderer.invoke('e01-fs-tree', a || {}),
  e01FsList: (a) => ipcRenderer.invoke('e01-fs-list', a || {}),
  e01FsFile: (a) => ipcRenderer.invoke('e01-fs-file', a || {}),
  e01FsResolve: (a) => ipcRenderer.invoke('e01-fs-resolve', a || {}),
  e01FsRead: (a) => ipcRenderer.invoke('e01-fs-read', a || {}),
  e01Export: (a) => ipcRenderer.invoke('e01-export', a || {}),
  e01Exports: (a) => ipcRenderer.invoke('e01-exports', a || {}),
  e01DeriveStart: (a) => ipcRenderer.invoke('e01-derive-start', a || {}),
  e01MediaList: (a) => ipcRenderer.invoke('e01-media-list', a || {}),
  e01MediaInfo: (a) => ipcRenderer.invoke('e01-media-info', a || {}),
  e01ContentsSummary: (a) => ipcRenderer.invoke('e01-contents-summary', a || {}),
  e01ContentsList: (a) => ipcRenderer.invoke('e01-contents-list', a || {}),
  e01PdfPage: (a) => ipcRenderer.invoke('e01-pdf-page', a || {}),
  e01ViewLog: (a) => ipcRenderer.invoke('e01-view-log', a || {}),
  e01MediaReveal: (a) => ipcRenderer.invoke('e01-media-reveal', a || {}),
  e01MatchDecision: (a) => ipcRenderer.invoke('e01-match-decision', a || {}),
  e01HsList: () => ipcRenderer.invoke('e01-hs-list'),
  e01HsPick: (a) => ipcRenderer.invoke('e01-hs-pick', a || {}),
  e01HsImport: (a) => ipcRenderer.invoke('e01-hs-import', a || {}),
  e01HsRemove: (a) => ipcRenderer.invoke('e01-hs-remove', a || {}),
  e01ArtifactsStart: (a) => ipcRenderer.invoke('e01-artifacts-start', a || {}),
  e01ArtifactsSummary: (a) => ipcRenderer.invoke('e01-artifacts-summary', a || {}),
  e01ArtifactsList: (a) => ipcRenderer.invoke('e01-artifacts-list', a || {}),
  e01ArtifactsGet: (a) => ipcRenderer.invoke('e01-artifacts-get', a || {}),
  e01ArtifactsLookup: (a) => ipcRenderer.invoke('e01-artifacts-lookup', a || {}),
  e01ArtifactSecret: (a) => ipcRenderer.invoke('e01-artifact-secret', a || {}),
  onE01Event: (channel, callback) => {
    const allowed = ['e01-index-progress', 'e01-index-done', 'e01-hash-progress', 'e01-hash-done', 'e01-export-progress',
      'e01-derive-progress', 'e01-derive-done', 'e01-hs-progress', 'e01-hs-done', 'e01-artifacts-progress', 'e01-artifacts-done'];
    if (!allowed.includes(channel)) return () => {};
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },

  // ── OSINT username search (Maigret) — opt-in, user-initiated.
  // On-demand engine (not bundled), installed into <userData>/engines/maigret.
  // See electron-main.js osint-engine-* and osint-search handlers.
  osintEngineStatus: () => ipcRenderer.invoke('osint-engine-status'),
  osintEngineDownload: (opts) => ipcRenderer.invoke('osint-engine-download', opts),
  osintEngineInstallFile: (opts) => ipcRenderer.invoke('osint-engine-install-file', opts),
  osintEngineRemove: () => ipcRenderer.invoke('osint-engine-remove'),
  onOsintEngineProgress: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('osint-engine-progress', listener);
    return () => ipcRenderer.removeListener('osint-engine-progress', listener);
  },
  osintSearch: (opts) => ipcRenderer.invoke('osint-search', opts),
  osintBuildEvidenceReport: (opts) => ipcRenderer.invoke('osint-build-evidence-report', opts),
  osintCancel: (jobId) => ipcRenderer.invoke('osint-cancel', jobId),
  onOsintProgress: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('osint-progress', listener);
    return () => ipcRenderer.removeListener('osint-progress', listener);
  },

  // Resource Hub download interception — route downloads from Flock /
  // ICACCOPS / ICAC Data System / etc. straight into a case's Evidence
  // or Warrants/Production folder instead of bouncing through Downloads.
  onResourceHubDownloadReady: (callback) => {
    const listener = (_evt, payload) => { try { callback(payload); } catch (e) { console.error(e); } };
    ipcRenderer.on('rh-download-ready', listener);
    return () => ipcRenderer.removeListener('rh-download-ready', listener);
  },
  resourceHubRouteDownload: (payload) => ipcRenderer.invoke('rh-download-route', payload),
  resourceHubCapturePdf: (payload) => ipcRenderer.invoke('rh-capture-pdf', payload),
  resourceHubCaptureHtml: (payload) => ipcRenderer.invoke('rh-capture-html', payload),
  resourceHubCapturePng: (payload) => ipcRenderer.invoke('rh-capture-png', payload),

  // P2P Activity Check (TorrentAnalytics). The results view is a
  // BrowserView because the site forbids framing (X-Frame-Options: DENY
  // + frame-ancestors 'none') — see modules/p2p-scan/p2p-scan.js.
  // Capture reuses the rh-download-ready destination picker above, so
  // there is no separate "save to evidence" channel.
  p2pScanOpen: (payload) => ipcRenderer.invoke('p2p-scan-open', payload),
  p2pScanSetBounds: (bounds) => ipcRenderer.send('p2p-scan-set-bounds', bounds),
  p2pScanClose: () => ipcRenderer.send('p2p-scan-close'),
  p2pScanReload: () => ipcRenderer.invoke('p2p-scan-reload'),
  p2pScanCapturePdf: () => ipcRenderer.invoke('p2p-scan-capture-pdf'),

  // Warrant file storage
  saveWarrantFile: (data) => ipcRenderer.invoke('save-warrant-file', data),
  readWarrantFile: (filePath) => ipcRenderer.invoke('read-warrant-file', filePath),
  // Working Documents — live Word drafts kept in cases/<cn>/Warrants/Working/
  workingDocsList: (caseNumber) => ipcRenderer.invoke('working-docs-list', { caseNumber }),
  workingDocImport: (caseNumber) => ipcRenderer.invoke('working-doc-import', { caseNumber }),
  workingDocNewFrom: (caseNumber, sourceName, newName) => ipcRenderer.invoke('working-doc-new-from', { caseNumber, sourceName, newName }),
  workingDocNewBlank: (caseNumber, newName) => ipcRenderer.invoke('working-doc-new-blank', { caseNumber, newName }),
  workingDocOpen: (caseNumber, fileName) => ipcRenderer.invoke('working-doc-open', { caseNumber, fileName }),
  workingDocRename: (caseNumber, fileName, newName) => ipcRenderer.invoke('working-doc-rename', { caseNumber, fileName, newName }),
  workingDocRemove: (caseNumber, fileName) => ipcRenderer.invoke('working-doc-remove', { caseNumber, fileName }),
  onWorkingDocEvent: (cb) => {
    const handler = (_e, payload) => { try { cb(payload); } catch (_) {} };
    ipcRenderer.on('working-doc-event', handler);
    return () => ipcRenderer.removeListener('working-doc-event', handler);
  },
  // Word report — the case report written in Word (Reports tab), kept in
  // cases/<cn>/Reports/Word/. Same engine as Working Documents.
  reportDocsList: (caseNumber) => ipcRenderer.invoke('report-docs-list', { caseNumber }),
  reportDocImport: (caseNumber, replace) => ipcRenderer.invoke('report-doc-import', { caseNumber, replace: replace || null }),
  reportDocNewBlank: (caseNumber, newName, seedText) => ipcRenderer.invoke('report-doc-new-blank', { caseNumber, newName, seedText: seedText || '' }),
  reportDocFromBlocks: (caseNumber, newName, blocks, opts) => ipcRenderer.invoke('report-doc-from-blocks', { caseNumber, newName, blocks, footerText: (opts && opts.footerText) || '', title: (opts && opts.title) || '' }),
  reportDocOpen: (caseNumber, fileName) => ipcRenderer.invoke('report-doc-open', { caseNumber, fileName }),
  reportDocRemove: (caseNumber, fileName) => ipcRenderer.invoke('report-doc-remove', { caseNumber, fileName }),
  reportDocRename: (caseNumber, fileName, newName) => ipcRenderer.invoke('report-doc-rename', { caseNumber, fileName, newName }),
  reportDocSaveCopy: (caseNumber, fileName) => ipcRenderer.invoke('report-doc-save-copy', { caseNumber, fileName }),
  // Export to DA / Assist Package: every Word report as PDF pages (bytes stay
  // in main), then those pages drawn onto the pages the report reserved.
  reportDocsToPdf: (caseNumber) => ipcRenderer.invoke('report-docs-to-pdf', { caseNumber }),
  reportDocsStampPdf: (base64, placements) => ipcRenderer.invoke('report-docs-stamp-pdf', { base64, placements }),
  reportHtmlPdfPages: (html, widthIn, heightIn) => ipcRenderer.invoke('report-html-pdf-pages', { html, widthIn, heightIn }),
  onReportDocEvent: (cb) => {
    const handler = (_e, payload) => { try { cb(payload); } catch (_) {} };
    ipcRenderer.on('report-doc-event', handler);
    return () => ipcRenderer.removeListener('report-doc-event', handler);
  },
  selectProductionZip: (data) => ipcRenderer.invoke('select-production-zip', data),

  // Forensic Devices (Device Exams) file storage
  saveForensicsFile: (data) => ipcRenderer.invoke('save-forensics-file', data),
  readForensicsFile: (filePath) => ipcRenderer.invoke('read-forensics-file', filePath),

  // Ops Plan file storage (photos/documents — bypass localStorage quota)
  saveOpsPlanFile: (data) => ipcRenderer.invoke('save-opsplan-file', data),
  readOpsPlanFile: (filePath) => ipcRenderer.invoke('read-opsplan-file', filePath),
  deleteOpsPlanFile: (filePath) => ipcRenderer.invoke('delete-opsplan-file', filePath),

  // CDR dumps (per-case JSON on disk — bypass localStorage quota)
  saveCdrDumps: (data) => ipcRenderer.invoke('save-cdr-dumps', data),
  readCdrDumps: (data) => ipcRenderer.invoke('read-cdr-dumps', data),

  // AMP .ampcase import (geocoded CDR / tower data)
  ampcasePick: () => ipcRenderer.invoke('ampcase-pick'),
  ampcaseImport: (data) => ipcRenderer.invoke('ampcase-import', data),

  // Department badge (single agency-wide image under userData/branding/)
  saveDeptBadge: (data) => ipcRenderer.invoke('save-dept-badge', data),
  readDeptBadge: () => ipcRenderer.invoke('read-dept-badge'),

  // HTML → PDF (no print dialog) for reports
  saveHtmlAsPdf: (data) => ipcRenderer.invoke('save-html-as-pdf', data),

  // External app launch
  launchAperture: (caseData) => ipcRenderer.invoke('launch-aperture', caseData),
  openFile: (filePath) => ipcRenderer.invoke('open-file', filePath),

  // Connection Board — self-contained HTML export (save dialog + write file)
  exportConnectionBoard: (data) => ipcRenderer.invoke('export-connection-board', data),

  // Aperture: data loading
  apertureLoadEmails: (caseId) => ipcRenderer.invoke('aperture-load-emails', caseId),
  apertureLoadSources: (caseId) => ipcRenderer.invoke('aperture-load-sources', caseId),

  // Aperture: importing
  apertureImportMbox: (data) => ipcRenderer.invoke('aperture-import-mbox', data),
  apertureImportEmailFile: (data) => ipcRenderer.invoke('aperture-import-email-file', data),

  // Aperture: update/flag
  apertureUpdateEmail: (data) => ipcRenderer.invoke('aperture-update-email', data),
  apertureSetSourcePath: (data) => ipcRenderer.invoke('aperture-set-source-path', data),

  // Aperture: evidence scanning
  apertureScanEvidence: (data) => ipcRenderer.invoke('aperture-scan-evidence', data),

  // Aperture: notes
  apertureGetNotes: (data) => ipcRenderer.invoke('aperture-get-notes', data),
  apertureAddNote: (data) => ipcRenderer.invoke('aperture-add-note', data),
  apertureDeleteNote: (data) => ipcRenderer.invoke('aperture-delete-note', data),

  // Aperture: IP lookup
  apertureLookupIp: (data) => ipcRenderer.invoke('aperture-lookup-ip', data),
  apertureArinLookup: (data) => ipcRenderer.invoke('aperture-arin-lookup', data),

  // Aperture: attachments
  apertureOpenAttachment: (data) => ipcRenderer.invoke('aperture-open-attachment', data),
  apertureGetAttachmentData: (data) => ipcRenderer.invoke('aperture-get-attachment-data', data),

  // Aperture: report generation
  apertureGenerateReport: (data) => ipcRenderer.invoke('aperture-generate-report', data),

  // Canvas Forms (Railway-hosted)
  canvasFormCreate: (params) => ipcRenderer.invoke('canvas-form-create', params),
  canvasFormGetInfo: (params) => ipcRenderer.invoke('canvas-form-get-info', params),
  canvasFormDownload: (params) => ipcRenderer.invoke('canvas-form-download', params),
  canvasFormDelete: (params) => ipcRenderer.invoke('canvas-form-delete', params),
  canvasFetchMedia: (params) => ipcRenderer.invoke('canvas-fetch-media', params),

  // Field Work relay — one investigator's own form, shaped to the job.
  // Unlike canvass, the desktop sends the complete field descriptors and the
  // relay renders them generically, so a new field needs no server deploy.
  fieldWorkFormCreate: (params) => ipcRenderer.invoke('fieldwork-form-create', params),
  focusMainWindow: () => ipcRenderer.invoke('focus-main-window'),
  fieldWorkFormGetInfo: (params) => ipcRenderer.invoke('fieldwork-form-get-info', params),
  fieldWorkFormDownload: (params) => ipcRenderer.invoke('fieldwork-form-download', params),
  fieldWorkFormDelete: (params) => ipcRenderer.invoke('fieldwork-form-delete', params),
  fieldWorkFetchMedia: (params) => ipcRenderer.invoke('fieldwork-fetch-media', params),

  // Cellebrite Report Integration
  selectCellebriteFolder: () => ipcRenderer.invoke('select-cellebrite-folder'),
  scanCellebriteFolder: (folderPath) => ipcRenderer.invoke('scan-cellebrite-folder', folderPath),
  launchCellebriteReader: (exePath) => ipcRenderer.invoke('launch-cellebrite-reader', exePath),
  copyCellebriteFolder: (data) => ipcRenderer.invoke('copy-cellebrite-folder', data),
  onCellebriteCopyProgress: (callback) => ipcRenderer.on('cellebrite-copy-progress', (_e, data) => callback(data)),
  // Cellebrite embedded viewer (Win32)
  cellebriteLaunchEmbedded: (data) => ipcRenderer.invoke('cellebrite-launch-embedded', data),
  cellebriteSetBounds: (bounds) => ipcRenderer.send('cellebrite-set-bounds', bounds),
  cellebriteSetVisible: (visible) => ipcRenderer.send('cellebrite-set-visible', visible),
  cellebriteClose: () => ipcRenderer.invoke('cellebrite-close'),
  onCellebriteEmbedClosed: (callback) => ipcRenderer.on('cellebrite-embed-closed', callback),

  // Cellebrite (Mobile Forensics) — new v3.6.0 parser module
  cellebritePickBundle: () => ipcRenderer.invoke('cellebrite-pick-bundle'),
  cellebritePickStagingDir: () => ipcRenderer.invoke('cellebrite-pick-staging-dir'),
  cellebriteInspectPath: (data) => ipcRenderer.invoke('cellebrite-inspect-path', data),
  cellebriteScanBundle: (data) => ipcRenderer.invoke('cellebrite-scan-bundle', data),
  cellebriteImport: (data) => ipcRenderer.invoke('cellebrite-import', data),
  cellebriteReadParsed: (data) => ipcRenderer.invoke('cellebrite-read-parsed', data),
  cellebriteDeleteImport: (data) => ipcRenderer.invoke('cellebrite-delete-import', data),
  cellebriteCancelImport: (data) => ipcRenderer.invoke('cellebrite-cancel-import', data),
  cellebriteMediaRead: (data) => ipcRenderer.invoke('cellebrite-media-read', data),
  cellebriteMediaVerify: (data) => ipcRenderer.invoke('cellebrite-media-verify', data),
  cellebriteDumpVerify: (data) => ipcRenderer.invoke('cellebrite-dump-verify', data),
  cellebriteMediaSave: (data) => ipcRenderer.invoke('cellebrite-media-save', data),
  cellebriteCopyFlaggedMedia: (data) => ipcRenderer.invoke('cellebrite-copy-flagged-media', data),
  cellebriteMediaThumb: (data) => ipcRenderer.invoke('cellebrite-media-thumb', data),
  cellebriteMediaExif: (data) => ipcRenderer.invoke('cellebrite-media-exif', data),
  onCellebriteImportProgress: (callback) => {
    const handler = (_e, data) => callback(data);
    ipcRenderer.on('cellebrite-import-progress', handler);
    return () => ipcRenderer.removeListener('cellebrite-import-progress', handler);
  },

  // Oversight Import
  selectOversightFile: () => ipcRenderer.invoke('select-oversight-file'),
  importOversightFile: (data) => ipcRenderer.invoke('import-oversight-file', data),
  readOversightFile: (filePath) => ipcRenderer.invoke('read-oversight-file', filePath),

  // Auto-Update
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateDownload: () => ipcRenderer.invoke('update-download'),
  updateInstall: () => ipcRenderer.invoke('update-install'),
  onUpdateStatus: (callback) => ipcRenderer.on('update-status', (_e, data) => callback(data)),

  // Media Player (persistent BrowserView)
  mediaSetBounds: (bounds) => ipcRenderer.send('media-set-bounds', bounds),
  mediaSetVisible: (visible) => ipcRenderer.send('media-set-visible', visible),
  onToggleMediaPlayer: (callback) => ipcRenderer.on('toggle-media-player', callback),
  onRequestMediaBounds: (callback) => ipcRenderer.on('request-media-bounds', callback),
  // Floating media player — main pushes updated bounds after drag/resize so
  // each open window can persist the user-chosen position to localStorage.
  onMediaBoundsChanged: (callback) => ipcRenderer.on('media-bounds-changed', (_e, b) => callback(b)),

  // CargoNet Theft Alert ingest (folder watcher → parsed alerts)
  cargonetGetStatus:    () => ipcRenderer.invoke('cargonet-get-status'),
  cargonetStart:        () => ipcRenderer.invoke('cargonet-start'),
  cargonetStop:         () => ipcRenderer.invoke('cargonet-stop'),
  cargonetPickFolder:   () => ipcRenderer.invoke('cargonet-pick-folder'),
  cargonetOpenFolder:   () => ipcRenderer.invoke('cargonet-open-folder'),
  cargonetList:         () => ipcRenderer.invoke('cargonet-list'),
  cargonetGet:          (id) => ipcRenderer.invoke('cargonet-get', id),
  cargonetMarkRead:     (id) => ipcRenderer.invoke('cargonet-mark-read', id),
  cargonetMarkAllRead:  () => ipcRenderer.invoke('cargonet-mark-all-read'),
  cargonetDelete:       (id) => ipcRenderer.invoke('cargonet-delete', id),
  cargonetRescan:       () => ipcRenderer.invoke('cargonet-rescan'),
  onCargonetNewAlert:   (callback) => ipcRenderer.on('cargonet-new-alert', (_e, payload) => callback(payload)),

  // Warrant Author (Multi-Business ESP Warrants)
  // Drafts live on disk under cases/{caseNumber}/Warrants/Drafts/{warrantId}/
  // manifest.json (VIPENC when Field Security enabled+unlocked).
  warrantAuthorListDrafts:               (casePath) => ipcRenderer.invoke('warrant-author-list-drafts', { casePath }),
  warrantAuthorGetDraft:                 (casePath, warrantId) => ipcRenderer.invoke('warrant-author-get-draft', { casePath, warrantId }),
  warrantAuthorSaveDraft:                (casePath, warrantId, draft) => ipcRenderer.invoke('warrant-author-save-draft', { casePath, warrantId, draft }),
  warrantAuthorDeleteDraft:              (casePath, warrantId) => ipcRenderer.invoke('warrant-author-delete-draft', { casePath, warrantId }),
  warrantAuthorGenerate:                 (payload) => ipcRenderer.invoke('warrant-author-generate', payload),
  warrantAuthorOpenGenerated:            (casePath, warrantId, format) => ipcRenderer.invoke('warrant-author-open-generated', { casePath, warrantId, format }),
  warrantAuthorPickProviderDir:          () => ipcRenderer.invoke('warrant-author-pick-provider-dir'),
  warrantAuthorReadProviderRegistry:     () => ipcRenderer.invoke('warrant-author-read-provider-registry'),
  warrantAuthorMarkAddendumServed:       (casePath, warrantId, addendumId, servedAt) => ipcRenderer.invoke('warrant-author-mark-addendum-served', { casePath, warrantId, addendumId, servedAt }),
  warrantAuthorMarkAddendumReturned:     (casePath, warrantId, addendumId, returnedAt, linkedReturnId) => ipcRenderer.invoke('warrant-author-mark-addendum-returned', { casePath, warrantId, addendumId, returnedAt, linkedReturnId }),
  warrantAuthorListBoilerplate:          () => ipcRenderer.invoke('warrant-author-list-boilerplate'),
  warrantAuthorSaveBoilerplate:          (paragraphs) => ipcRenderer.invoke('warrant-author-save-boilerplate', { paragraphs }),
  warrantAuthorResetBoilerplate:         () => ipcRenderer.invoke('warrant-author-reset-boilerplate'),
  warrantAuthorOpenDraftFolder:          (casePath, warrantId) => ipcRenderer.invoke('warrant-author-open-draft-folder', { casePath, warrantId }),
  onWarrantAuthorChange:                 (callback) => ipcRenderer.on('warrant-author-change', (_e, payload) => callback(payload)),

  // Flock Safety LPR (persistent BrowserView)
  flockSetBounds: (bounds) => ipcRenderer.send('flock-set-bounds', bounds),
  flockSetVisible: (visible) => ipcRenderer.send('flock-set-visible', visible),
  flockSearchPlate: (params) => ipcRenderer.invoke('flock-search-plate', params),
  flockReset: () => ipcRenderer.invoke('flock-reset'),
  // FLOCK LPR module — image packs. Separate from the Flock Safety
  // BrowserView above: these read the plate-read photo zip that Flock
  // delivers alongside the search-results spreadsheet.
  flockZipList: (zipPath) => ipcRenderer.invoke('flock-zip-list', zipPath),
  flockZipReadImage: (zipPath, entryName) => ipcRenderer.invoke('flock-zip-read-image', zipPath, entryName),

  // TLO / TransUnion (persistent BrowserView)
  tloSetBounds: (bounds) => ipcRenderer.send('tlo-set-bounds', bounds),
  tloSetVisible: (visible) => ipcRenderer.send('tlo-set-visible', visible),
  tloSearchPerson: (params) => ipcRenderer.invoke('tlo-search-person', params),
  tloReset: () => ipcRenderer.invoke('tlo-reset'),
  accurintSetBounds: (bounds) => ipcRenderer.send('accurint-set-bounds', bounds),
  accurintSetVisible: (visible) => ipcRenderer.send('accurint-set-visible', visible),
  accurintSearchPerson: (params) => ipcRenderer.invoke('accurint-search-person', params),
  accurintReset: () => ipcRenderer.invoke('accurint-reset'),
  whoosterSetBounds: (bounds) => ipcRenderer.send('whooster-set-bounds', bounds),
  whoosterSetVisible: (visible) => ipcRenderer.send('whooster-set-visible', visible),
  whoosterSearchPerson: (params) => ipcRenderer.invoke('whooster-search-person', params),
  whoosterReset: () => ipcRenderer.invoke('whooster-reset'),

  // Vigilant Solutions / Motorola VehicleManager LPR (persistent BrowserView)
  vigilantSetBounds: (bounds) => ipcRenderer.send('vigilant-set-bounds', bounds),
  vigilantSetVisible: (visible) => ipcRenderer.send('vigilant-set-visible', visible),
  vigilantSearchPlate: (params) => ipcRenderer.invoke('vigilant-search-plate', params),
  vigilantReset: () => ipcRenderer.invoke('vigilant-reset'),

  // ICAC Data System (persistent BrowserView)
  icacDataSystemSetBounds: (bounds) => ipcRenderer.send('icac-data-system-set-bounds', bounds),
  icacDataSystemSetVisible: (visible) => ipcRenderer.send('icac-data-system-set-visible', visible),

  // ICACCOPS (persistent BrowserView)
  icacCopsSetBounds: (bounds) => ipcRenderer.send('icac-cops-set-bounds', bounds),
  icacCopsSetVisible: (visible) => ipcRenderer.send('icac-cops-set-visible', visible),

  // Gridcop (persistent BrowserView)
  gridcopSetBounds: (bounds) => ipcRenderer.send('gridcop-set-bounds', bounds),
  gridcopSetVisible: (visible) => ipcRenderer.send('gridcop-set-visible', visible),

  // Callyo (persistent BrowserView)
  callyoSetBounds: (bounds) => ipcRenderer.send('callyo-set-bounds', bounds),
  callyoSetVisible: (visible) => ipcRenderer.send('callyo-set-visible', visible),

  // Outlook Email (persistent BrowserView)
  outlookSetBounds: (bounds) => ipcRenderer.send('outlook-set-bounds', bounds),
  outlookSetVisible: (visible) => ipcRenderer.send('outlook-set-visible', visible),

  // LeadsOnline (persistent BrowserView)
  leadsOnlineSetBounds: (bounds) => ipcRenderer.send('leads-online-set-bounds', bounds),
  leadsOnlineSetVisible: (visible) => ipcRenderer.send('leads-online-set-visible', visible),

  // ISO ClaimSearch / NICB (persistent BrowserView)
  claimSearchSetBounds: (bounds) => ipcRenderer.send('claim-search-set-bounds', bounds),
  claimSearchSetVisible: (visible) => ipcRenderer.send('claim-search-set-visible', visible),

  // OSINT Industries (persistent BrowserView)
  osintIndustriesSetBounds: (bounds) => ipcRenderer.send('osint-industries-set-bounds', bounds),
  osintIndustriesSetVisible: (visible) => ipcRenderer.send('osint-industries-set-visible', visible),

  // idiCORE / IdiData (persistent BrowserView)
  idiCoreSetBounds: (bounds) => ipcRenderer.send('idi-core-set-bounds', bounds),
  idiCoreSetVisible: (visible) => ipcRenderer.send('idi-core-set-visible', visible),

  // Resource Hub generic per-BV zoom factor (0.5 .. 2.0)
  rhSetZoom: (resId, factor) => ipcRenderer.send('rh-set-zoom', { resId, factor }),

  // ── Supervisor Link (Push to V.I.P.E.R. — Supervisor Edition) ──────────
  // Discover online supervisor machines on the LAN and push datasets /
  // OPS plan PDFs for digital approval. Identity is read from localStorage
  // by the renderer and passed through on each call.
  supervisorLink: {
    status: (opts) => ipcRenderer.invoke('supervisor-link:status', opts || {}),
    discover: (opts) => ipcRenderer.invoke('supervisor-link:discover', opts || {}),
    scan: (opts) => ipcRenderer.invoke('supervisor-link:scan', opts || {}),
    diagnostics: (opts) => ipcRenderer.invoke('supervisor-link:diagnostics', opts || {}),
    push: (opts) => ipcRenderer.invoke('supervisor-link:push', opts || {}),
    buildOpsPdf: (ops) => ipcRenderer.invoke('supervisor-link:build-ops-pdf', ops || {}),
    resetPin: (opts) => ipcRenderer.invoke('supervisor-link:reset-pin', opts || {}),
    disconnect: () => ipcRenderer.invoke('supervisor-link:disconnect'),
    // ICAC assignment loop (supervisor -> investigator receive/acknowledge).
    listen: (opts) => ipcRenderer.invoke('supervisor-link:listen', opts || {}),
    stopListen: () => ipcRenderer.invoke('supervisor-link:stop-listen'),
    icacAck: (opts) => ipcRenderer.invoke('supervisor-link:icac-ack', opts || {}),
    icacAssignments: (opts) => ipcRenderer.invoke('supervisor-link:icac-assignments', opts || {}),
    // Case assignment loop (supervisor -> investigator receive/acknowledge).
    caseAck: (opts) => ipcRenderer.invoke('supervisor-link:case-ack', opts || {}),
    caseAssignments: (opts) => ipcRenderer.invoke('supervisor-link:case-assignments', opts || {}),
    // Case review loop (investigator -> supervisor push, decision comes back).
    myDeliveries: (opts) => ipcRenderer.invoke('supervisor-link:my-deliveries', opts || {}),
    onEvent: (cb) => {
      const handler = (_e, evt) => { try { cb(evt); } catch (_) {} };
      ipcRenderer.on('supervisor-link:event', handler);
      return () => ipcRenderer.removeListener('supervisor-link:event', handler);
    },
    onState: (cb) => {
      const handler = (_e, evt) => { try { cb(evt); } catch (_) {} };
      ipcRenderer.on('supervisor-link:state', handler);
      return () => ipcRenderer.removeListener('supervisor-link:state', handler);
    },
  },

  // ═══════════════ UC Chat Operations (undercover chat workspace) ═══════════════
  // Personas
  ucPersonaList: (args) => ipcRenderer.invoke('uc-persona-list', args || {}),
  ucPersonaGet: (id) => ipcRenderer.invoke('uc-persona-get', id),
  ucPersonaCreate: (input) => ipcRenderer.invoke('uc-persona-create', input),
  ucPersonaUpdate: (id, input) => ipcRenderer.invoke('uc-persona-update', { id, input }),
  ucPersonaArchive: (id) => ipcRenderer.invoke('uc-persona-archive', id),
  ucPersonaUnarchive: (id) => ipcRenderer.invoke('uc-persona-unarchive', id),
  // Chats
  ucChatList: (args) => ipcRenderer.invoke('uc-chat-list', args || {}),
  ucChatGet: (id) => ipcRenderer.invoke('uc-chat-get', id),
  ucChatCreate: (input) => ipcRenderer.invoke('uc-chat-create', input),
  ucChatUpdate: (id, input) => ipcRenderer.invoke('uc-chat-update', { id, input }),
  ucChatArchive: (id) => ipcRenderer.invoke('uc-chat-archive', id),
  ucChatUnarchive: (id) => ipcRenderer.invoke('uc-chat-unarchive', id),
  ucChatMarkRead: (id) => ipcRenderer.invoke('uc-chat-mark-read', id),
  // Case links
  ucChatLinkCase: (chatId, caseId, role) => ipcRenderer.invoke('uc-chat-link-case', { chatId, caseId, role }),
  ucChatUnlinkCase: (chatId, caseId) => ipcRenderer.invoke('uc-chat-unlink-case', { chatId, caseId }),
  ucChatCaseLinks: (chatId) => ipcRenderer.invoke('uc-chat-case-links', chatId),
  // Events
  ucChatEvents: (chatId, limit) => ipcRenderer.invoke('uc-chat-events', { chatId, limit }),
  // BrowserViews (create = invoke; positioning/lifecycle = fire-and-forget)
  ucChatBvCreate: (chatId, personaId, url) => ipcRenderer.invoke('uc-chat-bv-create', { chatId, personaId, url }),
  ucChatBvSetBounds: (chatId, bounds) => ipcRenderer.send('uc-chat-bv-set-bounds', { chatId, bounds }),
  ucChatBvSetVisible: (chatId, visible) => ipcRenderer.send('uc-chat-bv-set-visible', { chatId, visible }),
  ucChatBvLoadUrl: (chatId, url) => ipcRenderer.send('uc-chat-bv-load-url', { chatId, url }),
  ucChatBvReload: (chatId) => ipcRenderer.send('uc-chat-bv-reload', chatId),
  ucChatBvBack: (chatId) => ipcRenderer.send('uc-chat-bv-back', chatId),
  ucChatBvDestroy: (chatId) => ipcRenderer.send('uc-chat-bv-destroy', chatId),
  ucChatBvHideAll: () => ipcRenderer.send('uc-chat-bv-hide-all'),
  // Alerts (main -> renderer broadcast). Returns an unsubscribe fn.
  ucOnAlert: (cb) => {
    const handler = (_e, payload) => { try { cb(payload); } catch (_) {} };
    ipcRenderer.on('uc-alert', handler);
    return () => ipcRenderer.removeListener('uc-alert', handler);
  },
  // Discreet mode
  ucDiscreetModeGet: () => ipcRenderer.invoke('uc-discreet-mode-get'),
  ucDiscreetModeSet: (on) => ipcRenderer.invoke('uc-discreet-mode-set', on),
  // Persona photo library
  ucPhotoList: (personaId, includeArchived) => ipcRenderer.invoke('uc-photo-list', { personaId, includeArchived }),
  ucPhotoAdd: (personaId, srcPath, caption) => ipcRenderer.invoke('uc-photo-add', { personaId, srcPath, caption }),
  ucPhotoUpdate: (id, input) => ipcRenderer.invoke('uc-photo-update', { id, input }),
  ucPhotoArchive: (id) => ipcRenderer.invoke('uc-photo-archive', id),
  ucPhotoUnarchive: (id) => ipcRenderer.invoke('uc-photo-unarchive', id),
  ucPhotoUses: (photoId) => ipcRenderer.invoke('uc-photo-uses', photoId),
  ucPhotoCopyToClipboard: (photoId, chatId) => ipcRenderer.invoke('uc-photo-copy-to-clipboard', { photoId, chatId }),
  ucPhotoPickAndAdd: (personaId) => ipcRenderer.invoke('uc-photo-pick-and-add', { personaId }),
  ucPhotoPickFiles: () => ipcRenderer.invoke('uc-photo-pick-files'),
  // Evidence log (chain-of-custody)
  ucEvidenceLogList: (filter) => ipcRenderer.invoke('uc-evidence-log-list', filter || {}),
  ucEvidenceLogVerify: (id) => ipcRenderer.invoke('uc-evidence-log-verify', id),
  // Chat capture (PDF / SingleFile HTML) → chain-of-custody + routing modal
  ucChatCapturePdf: (chatId) => ipcRenderer.invoke('uc-chat-capture-pdf', { chatId }),
  ucChatCaptureHtml: (chatId) => ipcRenderer.invoke('uc-chat-capture-html', { chatId }),
});
