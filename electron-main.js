const electron = require('electron');

// ─────────────────────────────────────────────────────────────────────
// PORTABLE-FOLDER UPDATE HELPER — must stay the FIRST thing that runs.
// When an older VIPER installs an update into a portable folder it starts
// THIS exe from <folder>\.viper-update\stage\ with the flag below. In that
// role the process does nothing but swap the program files in place and
// relaunch — no window, no data folders, no single-instance lock, no
// updater. See modules/_shared/portable-update.js. The flag is a frozen
// contract between versions: never rename it.
// ─────────────────────────────────────────────────────────────────────
if (process.argv.includes('--viper-apply-portable-update')) {
  require('./modules/_shared/portable-update.js').runHelper(electron, process.argv);
  return;
}

// DRIVE-COPY UPDATE STARTED BY THE INSTALLER — also before anything else.
// Setup.exe (build/installer.nsh, preInit) unpacks the new program into
// %TEMP%\viper-drive-setup\app and starts it with this flag to update a
// VIPER folder on an external drive in place (the one-time bridge for drive
// copies on 5.4.1 and older). Shows a small progress window, swaps the
// program files, relaunches the drive copy. See modules/_shared/drive-setup.js.
// Contract with the installer script: never rename the flag.
if (process.argv.includes('--viper-drive-setup')) {
  require('./modules/_shared/drive-setup.js').run(electron, process.argv);
  return;
}

const { app, BrowserView, ipcMain, shell, dialog, globalShortcut, session, protocol, net, Menu, safeStorage } = electron;
const path = require('path');
const http = require('http');
const fs = require('fs');
const url = require('url');
const { spawn } = require('child_process');
const os = require('os');
const crypto = require('crypto');

// UC Chat Operations (undercover chat workspace) — main-process logic.
// Lazily opens <userData>/viper-uc.db on first IPC call; registerUcIpc() is
// invoked once after the main window is created (see app.whenReady below).
const ucChat = require('./modules/uc-chat/uc-chat-main.js');

// ─────────────────────────────────────────────────────────────────────
// DIAGNOSTIC MODE — initialized FIRST, before anything else can run.
// Activated by ANY of:
//   1) VIPER_DIAGNOSTIC_MODE=1 in the env
//   2) app.getName() contains "Diagnostic" (the diagnostic build sets
//      productName: "V.I.P.E.R. Diagnostic" — see electron-builder-diagnostic.yml)
//   3) executable filename contains "Diagnostic" (portable .exe rename)
// In diagnostic mode:
//   - launch-logger writes a per-launch JSON with full system context
//   - BrowserWindow constructor is wrapped to log every window creation
//   - app lifecycle events are logged
//   - auto-updater is DISABLED (skipped at require time below) — removes
//     the Brocoiner heuristic surface so the build can install through
//     locked-down Defender policies
// ─────────────────────────────────────────────────────────────────────
const _appName = (function(){ try { return app.getName() || ''; } catch (_) { return ''; } })();
const _execName = path.basename(process.execPath || '');
const DIAGNOSTIC_MODE = (
  process.env.VIPER_DIAGNOSTIC_MODE === '1' ||
  /diagnostic/i.test(_appName) ||
  /diagnostic/i.test(_execName)
);
const DISABLE_AUTOUPDATE = DIAGNOSTIC_MODE || process.env.VIPER_DISABLE_AUTOUPDATE === '1';
let launchLogger = null;
if (DIAGNOSTIC_MODE) {
  try {
    launchLogger = require('./modules/diagnostics/launch-logger');
    launchLogger.init({ app, captureWindows: true });
  } catch (e) {
    console.warn('launch-logger init failed:', e.message);
    launchLogger = null;
  }
}
// Re-read BrowserWindow AFTER logger init so we get the wrapped version
// that logs every window construction with a stack trace (no-op when
// launch-logger did not run — wrapping is in-process only).
const BrowserWindow = electron.BrowserWindow;

const SecurityManager = require('./modules/security');
const AuditLogger = require('./modules/audit-log');
const AUDIT_EVENTS = AuditLogger.EVENT_TYPES;

// Main-window size/position memory. Resolved against the live display list so
// VIPER can never open wider than the screen (see modules/_shared/window-state.js).
const windowState = require('./modules/_shared/window-state');
// Resolved lazily — userData can be relocated at runtime (portable mode, the
// custom data-directory setting), so this must not be captured at module load.
function windowStateFile() {
  return path.join(app.getPath('userData'), 'window-state.json');
}

// Shared temp dir for Resource Hub captures (downloads, PDFs, single-file HTML).
// Hoisted to module scope so IPC handlers can access it.
const rhDownloadTmpDir = path.join(os.tmpdir(), 'viper-rh-downloads');
try { fs.mkdirSync(rhDownloadTmpDir, { recursive: true }); } catch (_) {}

// ── Datapilot custom media protocol ──────────────────────────────────
// The renderer is loaded over http://localhost, which blocks `file:///` URLs
// for local resources (e.g. videos). We register a custom `viper-media://`
// scheme as privileged so the renderer can stream local files via tokens
// without exposing absolute paths in the URL or running afoul of CSP.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'viper-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
      corsEnabled: true
    }
  },
  {
    // UC Chat Operations persona photo library — serves <userData>/uc_photos
    // files without exposing absolute paths, and safe to use as <img src>.
    scheme: 'uc-photo',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      bypassCSP: true,
      corsEnabled: true
    }
  }
]);

// token → { absPath, expiresAt }. Tokens are short-lived (1 hour) and only
// resolved by the protocol handler. The renderer never sees the absolute path.
const datapilotMediaTokens = new Map();
const _mediaTokenByPath = new Map(); // absPath → token (Evidence tab asks thousands of times)
let _mediaTokenSweepAt = 0;
function _datapilotIssueMediaToken(absPath) {
  // Reuse token if same path already issued and unexpired
  const now = Date.now();
  const have = _mediaTokenByPath.get(absPath);
  if (have) {
    const e = datapilotMediaTokens.get(have);
    if (e && e.absPath === absPath && e.expiresAt >= now) return have;
    _mediaTokenByPath.delete(absPath);
  }
  if (now - _mediaTokenSweepAt > 60 * 1000) {
    _mediaTokenSweepAt = now;
    for (const [tok, entry] of datapilotMediaTokens) {
      if (entry.expiresAt < now) {
        datapilotMediaTokens.delete(tok);
        if (_mediaTokenByPath.get(entry.absPath) === tok) _mediaTokenByPath.delete(entry.absPath);
      }
    }
  }
  const tok = crypto.randomBytes(16).toString('hex');
  datapilotMediaTokens.set(tok, { absPath, expiresAt: now + 60 * 60 * 1000 });
  _mediaTokenByPath.set(absPath, tok);
  return tok;
}

// electron-updater: lazy-load to avoid crashing in dev mode.
// DIAGNOSTIC builds and VIPER_DISABLE_AUTOUPDATE=1 builds skip the
// require entirely — this removes the auto-updater code paths that
// trip Windows Defender's Brocoiner heuristic on unsigned builds.
let autoUpdater = null;
if (!DISABLE_AUTOUPDATE) {
  try {
    autoUpdater = require('electron-updater').autoUpdater;
  } catch (e) {
    console.warn('electron-updater not available (dev mode):', e.message);
  }
} else {
  console.log('electron-updater: SKIPPED (diagnostic mode or VIPER_DISABLE_AUTOUPDATE=1)');
}

let mainWindow;
let server;
let apertureProcess = null;
let security = null;
let audit = null;
let isQuitting = false;
let mediaPlayerWindow = null;
let mediaBrowserView = null;
let mediaViewVisible = false;
let lastMediaBounds = null;
let flockBrowserView = null;
let flockViewVisible = false;
let lastFlockBounds = null;
// Single source of truth for the Flock landing page — it was previously
// hardcoded at four call sites, so a URL change could silently fix one
// recovery path and miss another.
const FLOCK_HOME_URL = 'https://search-2.flocksafety.com/';
let tloBrowserView = null;
let tloViewVisible = false;
let lastTloBounds = null;
// P2P Activity Check (TorrentAnalytics). Created lazily on first scan —
// most cases never run one, and an always-on BrowserView for a site that
// is only reachable from an IP identifier row is pure startup cost.
let p2pScanBrowserView = null;
let p2pScanViewVisible = false;
let lastP2pScanBounds = null;
let p2pScanCurrentIp = '';
let accurintBrowserView = null;
let accurintViewVisible = false;
let lastAccurintBounds = null;
let whoosterBrowserView = null;
let whoosterViewVisible = false;
let lastWhoosterBounds = null;
let vigilantBrowserView = null;
let vigilantViewVisible = false;
let lastVigilantBounds = null;
let icacDataSystemBrowserView = null;
let icacDataSystemViewVisible = false;
let lastIcacDataSystemBounds = null;
let icacCopsBrowserView = null;
let icacCopsViewVisible = false;
let lastIcacCopsBounds = null;
let gridcopBrowserView = null;
let gridcopViewVisible = false;
let lastGridcopBounds = null;
let callyoBrowserView = null;
let callyoViewVisible = false;
let lastCallyoBounds = null;
let outlookBrowserView = null;
let outlookViewVisible = false;
let lastOutlookBounds = null;
let leadsOnlineBrowserView = null;
let leadsOnlineViewVisible = false;
let lastLeadsOnlineBounds = null;
let claimSearchBrowserView = null;
let claimSearchViewVisible = false;
let lastClaimSearchBounds = null;
let osintIndustriesBrowserView = null;
let osintIndustriesViewVisible = false;
let lastOsintIndustriesBounds = null;
let idiCoreBrowserView = null;
let idiCoreViewVisible = false;
let lastIdiCoreBounds = null;

// Icon path: use unpacked asar path in production, normal path in dev
const iconPath = app.isPackaged
  ? path.join(__dirname, '..', 'app.asar.unpacked', 'build', 'icon.ico')
  : path.join(__dirname, 'build', 'icon.ico');

// ── Storage location overrides (bootstrap config) ────────────────────
// Users can redirect their Case Files directory and/or Electron userData
// (localStorage, security vault, cookies) to another drive — e.g. an
// external HDD when C: is filling up. The override is stored in a fixed
// bootstrap file that is NEVER affected by app.setPath() — we anchor it
// to the OS-default appData so it's always readable on next launch.
//
// File: %APPDATA%\viper-electron-config\storage.json
// Schema: { casesPath?: string, userDataPath?: string }
//
// Priority order:  portable mode  >  user override  >  default
const STORAGE_CONFIG_DIR = path.join(app.getPath('appData'), 'viper-electron-config');
const STORAGE_CONFIG_FILE = path.join(STORAGE_CONFIG_DIR, 'storage.json');

// ── Install marker (anti-"phantom reset") ────────────────────────────
// Lives beside storage.json, i.e. ALWAYS on local disk in the real
// %APPDATA% — never inside userData, never inside a redirected/cloud
// folder. It records that this machine has a registered VIPER install.
//
// WHY: registration + case records live in Chromium localStorage inside
// userData. If userData is unreadable at launch (cloud-sync placeholder
// not yet hydrated, file lock, redirected folder not yet mounted) Chromium
// hands the renderer an EMPTY localStorage instead of failing. The app
// then concludes "brand new user", shows the registration modal and hides
// every case — while the real data is sitting on disk, intact. That is
// the Josh Berzanji incident: it healed itself on the third launch once
// OneDrive finished syncing.
//
// This marker lets the renderer tell those two states apart:
//   marker absent + localStorage empty  -> genuinely a new install
//   marker present + localStorage empty -> STORAGE FAULT, do not prompt
//
// SCOPE: the marker describes ONE install, not the whole computer. It
// records the userData folder it was written for, and portable installs
// keep their own copy on the stick (see the isPortable branch below).
// Without that, a brand-new portable drive booted on a machine that
// already runs VIPER would read the HOST's marker, see its own — correctly
// empty — localStorage, and report a storage fault on a genuine first run.
let INSTALL_MARKER_FILE = path.join(STORAGE_CONFIG_DIR, 'install.json');

// Atomic write / cloud-path detection / localStorage probe live in a
// shared module so they can be unit-tested in plain Node without booting
// Electron. See modules/_shared/safe-storage-io.js and
// modules/_shared/__tests__/safe-storage-io.test.js
const _safeIO = require('./modules/_shared/safe-storage-io');
const _atomicWriteFileSync = _safeIO.atomicWriteFileSync;
const _looksCloudSynced = (p) => _safeIO.looksCloudSynced(p, process.env);

function _normalizeStorageTargetBootstrap(rawPath, kind) {
  if (!rawPath || typeof rawPath !== 'string') return rawPath;
  const trimmed = rawPath.trim();
  const isDriveRoot = /^[A-Za-z]:[\\\/]?$/.test(trimmed);
  const isUnixRoot = trimmed === '/';
  if (!isDriveRoot && !isUnixRoot) return trimmed;
  const sub = kind === 'cases' ? 'VIPER Cases' : 'VIPER';
  if (isUnixRoot) return '/' + sub;
  return `${trimmed[0].toUpperCase()}:\\${sub}`;
}

function _readStorageOverrides() {
  try {
    if (!fs.existsSync(STORAGE_CONFIG_FILE)) return {};
    const raw = fs.readFileSync(STORAGE_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    const out = {};
    if (parsed && typeof parsed.casesPath === 'string' && parsed.casesPath.trim()) {
      out.casesPath = _normalizeStorageTargetBootstrap(parsed.casesPath, 'cases');
    }
    if (parsed && typeof parsed.userDataPath === 'string' && parsed.userDataPath.trim()) {
      out.userDataPath = _normalizeStorageTargetBootstrap(parsed.userDataPath, 'userData');
    }
    // Persist any normalization so the next read is already clean
    if ((out.casesPath && out.casesPath !== parsed.casesPath) ||
        (out.userDataPath && out.userDataPath !== parsed.userDataPath)) {
      try { _atomicWriteFileSync(STORAGE_CONFIG_FILE, JSON.stringify(out, null, 2)); } catch (_) {}
    }
    return out;
  } catch (e) {
    console.warn('storage overrides unreadable, ignoring:', e.message);
    return {};
  }
}

function _writeStorageOverrides(next) {
  try {
    if (!fs.existsSync(STORAGE_CONFIG_DIR)) fs.mkdirSync(STORAGE_CONFIG_DIR, { recursive: true });
    _atomicWriteFileSync(STORAGE_CONFIG_FILE, JSON.stringify(next, null, 2));
    return true;
  } catch (e) {
    console.error('storage overrides write failed:', e.message);
    return false;
  }
}

const storageOverrides = _readStorageOverrides();

// ── Portable mode detection ──────────────────────────────────────────
// If the app is NOT installed under C:\Program Files, treat it as a portable
// USB / portable install. All user data (localStorage, security vault, cases)
// is stored on the USB itself so each stick is self-contained and independent.
// Detection: exe is on a non-system drive (USB stick), OR a .portable marker exists.
const exeDir = app.isPackaged ? path.dirname(app.getPath('exe')) : __dirname;
const systemDrive = (process.env.SystemDrive || 'C:').toLowerCase();
const isPortable = app.isPackaged && (
  fs.existsSync(path.join(exeDir, '.portable')) ||
  !exeDir.toLowerCase().startsWith(systemDrive)
);

// Track the default (no-override) paths so the UI can show them & offer reset
const defaultUserDataPath = app.getPath('userData');
const defaultCasesDir = isPortable
  ? path.join(exeDir, 'cases')
  : (app.isPackaged ? path.join(defaultUserDataPath, 'cases') : path.join(__dirname, 'cases'));

let casesDir;            // writable directory for case data (reassignable)
let userDataOverridden = false;
let casesOverridden = false;

// Boot-time storage forensics. Captured BEFORE we create any directory, so
// we can tell "the user's folder is there" from "we just invented an empty
// one". The renderer uses this to decide whether an empty localStorage is a
// new install or a storage fault. See INSTALL_MARKER_FILE above.
const storageHealth = {
  portable: isPortable,
  userDataPath: null,
  userDataExistedAtBoot: null,
  localStorageExistedAtBoot: null,
  localStorageFileCount: 0,
  userDataCloudProvider: null,
  casesPath: null,
  casesExistedAtBoot: null,
  casesCloudProvider: null,
  overrideRequested: null,
  overrideApplied: false,
  overrideError: null,
  warnings: [],
};

// A Chromium localStorage LevelDB is "real" if it has a CURRENT manifest.
// An empty/absent directory means there is nothing to load — which is the
// difference between a new user and a user whose files have not arrived.
function _probeLocalStorage(userDataPath) {
  return _safeIO.probeLocalStorage(userDataPath, fs);
}

if (isPortable) {
  // Portable mode wins over user overrides — the USB stick must stay self-contained
  const portableData = path.join(exeDir, 'userdata');
  if (!fs.existsSync(portableData)) fs.mkdirSync(portableData, { recursive: true });
  app.setPath('userData', portableData);   // redirects localStorage, cookies, etc.
  casesDir = path.join(exeDir, 'cases');
  // A portable stick is self-contained by design, so its install marker
  // belongs ON THE STICK — never in the host machine's %APPDATA%, which
  // belongs to whatever desktop install that computer already has.
  INSTALL_MARKER_FILE = path.join(portableData, 'install.json');
  console.log('PORTABLE MODE — data stored on USB:', portableData);
} else {
  // Desktop install: honor user overrides if present
  if (storageOverrides.userDataPath) {
    storageHealth.overrideRequested = storageOverrides.userDataPath;
    storageHealth.userDataCloudProvider = _looksCloudSynced(storageOverrides.userDataPath);
    try {
      // Probe BEFORE mkdir — once we create the folder we can no longer tell
      // whether the user's data was simply not there yet.
      const existed = fs.existsSync(storageOverrides.userDataPath);
      storageHealth.userDataExistedAtBoot = existed;
      if (existed) {
        const probe = _probeLocalStorage(storageOverrides.userDataPath);
        storageHealth.localStorageExistedAtBoot = probe.present;
        storageHealth.localStorageFileCount = probe.files;
      } else {
        storageHealth.localStorageExistedAtBoot = false;
        storageHealth.warnings.push(
          'The redirected app-data folder did not exist at launch and was created empty. ' +
          'If it lives on a cloud-synced or removable drive, your data may simply not have ' +
          'synced/mounted yet.'
        );
      }
      if (!existed) {
        fs.mkdirSync(storageOverrides.userDataPath, { recursive: true });
      }
      app.setPath('userData', storageOverrides.userDataPath);
      userDataOverridden = true;
      storageHealth.overrideApplied = true;
      console.log('USER OVERRIDE — userData redirected to:', storageOverrides.userDataPath);
      if (storageHealth.userDataCloudProvider) {
        console.warn('WARNING: userData is inside', storageHealth.userDataCloudProvider,
          '— Chromium localStorage (LevelDB) on cloud-synced storage can appear empty ' +
          'until sync completes.');
        storageHealth.warnings.push(
          'App data is stored inside ' + storageHealth.userDataCloudProvider +
          '. Cloud sync can make VIPER look reset until syncing finishes.'
        );
      }
    } catch (e) {
      storageHealth.overrideError = e.message;
      console.error('userData override failed, using default:', e.message);
    }
  }
  if (storageOverrides.casesPath) {
    try {
      storageHealth.casesExistedAtBoot = fs.existsSync(storageOverrides.casesPath);
      if (!storageHealth.casesExistedAtBoot) {
        fs.mkdirSync(storageOverrides.casesPath, { recursive: true });
      }
      casesDir = storageOverrides.casesPath;
      casesOverridden = true;
      console.log('USER OVERRIDE — cases redirected to:', storageOverrides.casesPath);
    } catch (e) {
      console.error('cases override failed, using default:', e.message);
    }
  }
  if (!casesDir) {
    casesDir = app.isPackaged
      ? path.join(app.getPath('userData'), 'cases')
      : path.join(__dirname, 'cases');
  }
}
if (!fs.existsSync(casesDir)) fs.mkdirSync(casesDir, { recursive: true });

// Finalize the boot-time storage picture for the non-override paths too.
(function _finalizeStorageHealth() {
  try {
    const resolved = app.getPath('userData');
    storageHealth.userDataPath = resolved;
    if (storageHealth.userDataExistedAtBoot === null) {
      storageHealth.userDataExistedAtBoot = fs.existsSync(resolved);
      const probe = _probeLocalStorage(resolved);
      storageHealth.localStorageExistedAtBoot = probe.present;
      storageHealth.localStorageFileCount = probe.files;
    }
    if (!storageHealth.userDataCloudProvider) {
      storageHealth.userDataCloudProvider = _looksCloudSynced(resolved);
    }
    storageHealth.casesPath = casesDir;
    storageHealth.casesCloudProvider = _looksCloudSynced(casesDir);
    if (storageHealth.casesExistedAtBoot === null) {
      try { storageHealth.casesExistedAtBoot = fs.readdirSync(casesDir).length > 0; }
      catch (_) { storageHealth.casesExistedAtBoot = false; }
    }
    if (storageHealth.casesCloudProvider) {
      storageHealth.warnings.push(
        'Case files are stored inside ' + storageHealth.casesCloudProvider +
        '. If sync is incomplete, cases can appear missing until it finishes.'
      );
    }
    console.log('[storage-health]', JSON.stringify(storageHealth));
  } catch (e) {
    console.error('storage health probe failed:', e.message);
  }
})();

// MIME types mapping
const mimeTypes = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

// Start local HTTP server
function startServer() {
  return new Promise((resolve, reject) => {
    server = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url, 'http://localhost');
      const pathname = decodeURIComponent(parsedUrl.pathname);
      console.log(`Request: ${pathname}`);
      
      let filePath = path.join(__dirname, pathname);
      if (pathname === '/') {
        filePath = path.join(__dirname, 'case-detail-with-analytics.html');
      }

      const extname = String(path.extname(filePath)).toLowerCase();
      const contentType = mimeTypes[extname] || 'application/octet-stream';

      fs.readFile(filePath, (error, content) => {
        if (error) {
          if (error.code === 'ENOENT') {
            res.writeHead(404, { 'Content-Type': 'text/html' });
            res.end('<h1>404 - File Not Found</h1>', 'utf-8');
          } else {
            res.writeHead(500);
            res.end(`Server Error: ${error.code}`, 'utf-8');
          }
        } else {
          res.writeHead(200, { 'Content-Type': contentType });
          res.end(content, 'utf-8');
        }
      });
    });

    server.listen(8000, () => {
      console.log('Server running on http://localhost:8000');
      resolve();
    });

    server.on('error', (err) => {
      reject(err);
    });
  });
}

function createWindow() {
  // Never open larger than the screen can show. Electron does NOT clamp a
  // requested size to the work area, and the app shell clips horizontal
  // overflow without a scrollbar, so an oversized window put the right-hand
  // buttons permanently out of reach (field report, 2026-09-30: 1080p at
  // Windows' default 150% scaling gives only 1280x688 usable DIP).
  let _winStartup = { bounds: { width: 1400, height: 900 }, maximized: false, minWidth: 860, minHeight: 560 };
  try {
    const displays = electron.screen.getAllDisplays();
    const primaryWorkArea = electron.screen.getPrimaryDisplay().workArea;
    _winStartup = windowState.resolveStartup(
      windowState.read(windowStateFile()),
      { displays, primaryWorkArea }
    );
    console.log('[window] work area', primaryWorkArea.width + 'x' + primaryWorkArea.height,
      '-> opening at', _winStartup.bounds.width + 'x' + _winStartup.bounds.height,
      _winStartup.maximized ? '(maximized)' : '');
  } catch (e) {
    console.warn('[window] size resolution failed, using defaults:', e.message);
  }

  mainWindow = new BrowserWindow({
    x: _winStartup.bounds.x,
    y: _winStartup.bounds.y,
    width: _winStartup.bounds.width,
    height: _winStartup.bounds.height,
    minWidth: _winStartup.minWidth,
    minHeight: _winStartup.minHeight,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
      webviewTag: true,
      backgroundThrottling: false,
      spellcheck: true,
      preload: path.join(__dirname, 'preload.js')
    },
    title: 'VIPER - Network Intelligence',
    icon: iconPath,
    show: false,
    backgroundColor: '#1a1a1a'
  });

  // Restore maximised state and start remembering size/position.
  try {
    if (_winStartup.maximized) mainWindow.maximize();
    windowState.attach(mainWindow, windowStateFile());
  } catch (e) {
    console.warn('[window] state memory not attached:', e.message);
  }

  // Spellchecker language — default to system locale, fall back to en-US.
  try {
    const ses = mainWindow.webContents.session;
    const avail = ses.availableSpellCheckerLanguages || [];
    const sysLocale = (app.getLocale && app.getLocale()) || 'en-US';
    const langs = [sysLocale, 'en-US'].filter((v, i, a) =>
      v && a.indexOf(v) === i && (avail.length === 0 || avail.includes(v))
    );
    if (langs.length) ses.setSpellCheckerLanguages(langs);
  } catch (e) {
    console.warn('[spellcheck] language setup failed:', e.message);
  }

  // Right-click context menu — surfaces spelling suggestions, add-to-dictionary,
  // and standard cut/copy/paste/select-all. Chromium underlines misspellings by
  // default but does NOT provide a UI for accepting suggestions; we wire that up
  // here using params.dictionarySuggestions + webContents.replaceMisspelling().
  mainWindow.webContents.on('context-menu', (_event, params) => {
    const wc = mainWindow.webContents;
    const ses = wc.session;
    const template = [];

    if (params.misspelledWord && Array.isArray(params.dictionarySuggestions) && params.dictionarySuggestions.length) {
      for (const suggestion of params.dictionarySuggestions.slice(0, 8)) {
        template.push({
          label: suggestion,
          click: () => wc.replaceMisspelling(suggestion)
        });
      }
      template.push({ type: 'separator' });
      template.push({
        label: `Add "${params.misspelledWord}" to dictionary`,
        click: () => {
          try { ses.addWordToSpellCheckerDictionary(params.misspelledWord); } catch (_) {}
        }
      });
      template.push({ type: 'separator' });
    } else if (params.misspelledWord) {
      template.push({ label: 'No suggestions', enabled: false });
      template.push({
        label: `Add "${params.misspelledWord}" to dictionary`,
        click: () => {
          try { ses.addWordToSpellCheckerDictionary(params.misspelledWord); } catch (_) {}
        }
      });
      template.push({ type: 'separator' });
    }

    // Standard editing actions (always shown so right-click works everywhere)
    if (params.isEditable) {
      template.push({ role: 'undo' });
      template.push({ role: 'redo' });
      template.push({ type: 'separator' });
      template.push({ role: 'cut', enabled: !!params.selectionText });
      template.push({ role: 'copy', enabled: !!params.selectionText });
      template.push({ role: 'paste' });
      template.push({ role: 'selectAll' });
    } else if (params.selectionText) {
      template.push({ role: 'copy' });
    }

    if (template.length) {
      Menu.buildFromTemplate(template).popup({ window: mainWindow });
    }
  });

  // ── Unsaved-changes guard (will-prevent-unload) ──────────────────────────
  // The case-detail page registers a `beforeunload` handler that calls
  // e.preventDefault()/returnValue when it has unsaved changes. In a browser
  // that pops Chromium's native "Leave site?" dialog — but in Electron the
  // navigation/close is SILENTLY cancelled unless the main process handles
  // `will-prevent-unload`. Without this handler the window gets permanently
  // stuck: after adding a task (which flips hasUnsavedChanges=true) the user
  // can't return to the dashboard / All Cases and can't even close the app —
  // they have to kill it from Task Manager. Surfacing a real dialog here
  // restores that escape hatch. NOTE: calling event.preventDefault() inside
  // will-prevent-unload ALLOWS the unload to proceed (inverted semantics).
  mainWindow.webContents.on('will-prevent-unload', (event) => {
    try {
      const choice = dialog.showMessageBoxSync(mainWindow, {
        type: 'question',
        buttons: ['Leave', 'Stay'],
        defaultId: 0,
        cancelId: 1,
        title: 'Unsaved changes',
        message: 'Leave this page?',
        detail: 'You may have unsaved edits in progress. Saved case data (tasks, notes, evidence) is already stored — this only affects fields you are currently editing.'
      });
      if (choice === 0) {
        event.preventDefault(); // allow navigation / close to continue
      }
    } catch (err) {
      // If the dialog fails for any reason, fail OPEN (allow the unload) so the
      // window can never become permanently unclosable.
      console.warn('[will-prevent-unload] dialog failed, allowing unload:', err && err.message);
      event.preventDefault();
    }
  });

  // Handle window.open calls from renderer — create properly-sized popup windows
  // instead of letting Electron create blank default BrowserWindows
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // For blank windows (window.open('', '_blank')) used for in-app previews,
    // allow but configure the popup properly
    if (!url || url === '' || url === 'about:blank') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 800,
          height: 700,
          icon: iconPath,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            webSecurity: false  // allow blob: and data: URLs in popups
          }
        }
      };
    }
    // For blob: and data: URLs, allow in popup
    if (url.startsWith('blob:') || url.startsWith('data:')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 800,
          height: 700,
          icon: iconPath,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            webSecurity: false
          }
        }
      };
    }
    // For http/https URLs, open in system browser
    if (url.startsWith('http:') || url.startsWith('https:')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    // Deny everything else
    return { action: 'deny' };
  });

  mainWindow.once('ready-to-show', () => {
    console.log('[window] ready-to-show fired — showing main window');
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.focus();
  });

  // Diagnostic fallback: if ready-to-show hasn't fired in 6s, force-show anyway
  // and log why. Prevents the "VIPER never appears" state from blocking the user.
  const _readyToShowFallback = setTimeout(() => {
    try {
      if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
        const wc = mainWindow.webContents;
        console.warn('[window] ready-to-show did NOT fire within 6s — forcing show()');
        console.warn('[window]   isLoading:', wc.isLoading(), ' isCrashed:', wc.isCrashed(), ' url:', wc.getURL());
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.focus();
      }
    } catch (e) {
      console.error('[window] fallback show failed:', e.message);
    }
  }, 6000);
  mainWindow.once('ready-to-show', () => clearTimeout(_readyToShowFallback));
  mainWindow.webContents.on('did-finish-load', () => {
    console.log('[window] did-finish-load:', mainWindow.webContents.getURL());
    try { _portableUpdateAfterLoad(); } catch (e) { console.warn('[update] startup check failed:', e.message); }
  });
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[window] did-fail-load:', code, desc, url);
  });
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[window] render-process-gone:', details);
  });

  // Ensure web content always receives focus when the window is activated
  // Prevents the "first click ignored" issue with Electron modals/popups
  mainWindow.on('focus', () => {
    mainWindow.webContents.focus();
  });

  // Force focus back after native dialogs (file pickers, save dialogs)
  // NOTE: restoreFocus is defined at module scope (see below createWindow)

  // Gate on security — show login page or main app.
  // Always land on the Dashboard (index.html), not a case detail page.
  if (security && security.isEnabled()) {
    mainWindow.loadURL('http://localhost:8000/security-login.html');
  } else {
    mainWindow.loadURL('http://localhost:8000/index.html');
  }

  // Open DevTools in development mode
  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
  }

  // Vault save on close when security is active
  mainWindow.on('close', (e) => {
    if (!isQuitting && security && security.isEnabled() && security.isUnlocked()) {
      e.preventDefault();
      saveVaultAndQuit();
    }
  });

  mainWindow.on('closed', function () {
    mainWindow = null;
    if (apertureProcess) {
      apertureProcess.kill();
      apertureProcess = null;
    }
  });
}

// Force focus back after native dialogs (file pickers, save dialogs)
// Defined at module scope so all IPC handlers can access it
function restoreFocus() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    setTimeout(() => {
      mainWindow.focus();
      mainWindow.webContents.focus();
    }, 100);
  }
}

// Renderer asks for keyboard focus back. Electron on Windows sometimes leaves
// the page unable to type (focus stuck in a hidden BrowserView or lost after a
// native dialog) until the officer clicks off VIPER and back on. Do the same
// thing that click does: focus the page, and if that is not enough, blur and
// re-focus the window (its 'focus' handler focuses the webContents).
ipcMain.handle('focus-main-window', async (event) => {
  try {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed() || win.isMinimized()) return { focused: false };
    const wc = event.sender;
    wc.focus();
    if (!wc.isFocused()) {
      win.blur();
      win.focus();
      wc.focus();
    }
    return { focused: wc.isFocused() };
  } catch (e) {
    return { focused: false, error: e.message };
  }
});

// Encrypt localStorage snapshot to vault + clear sensitive data at rest.
// Split out from saveVaultAndQuit so the update/quit path can flush the
// vault WITHOUT relying on the async 'close' handler (which preventDefault's
// and was stalling app.quit() during an update — see update-install).
async function flushVaultIfNeeded() {
  if (!(security && security.isEnabled() && security.isUnlocked())) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const data = await mainWindow.webContents.executeJavaScript(`
      JSON.stringify(Object.fromEntries(
        Object.keys(localStorage)
          .filter(k => k.startsWith('viper') || k.startsWith('Viper'))
          .map(k => [k, localStorage.getItem(k)])
      ))
    `);
    // Bring in any Word save not yet taken while the key is still here.
    _workingDocsCheckIn('vault-flush');
    security.encryptVault(data);
    // Clear sensitive localStorage so it's not readable at rest
    await mainWindow.webContents.executeJavaScript(`
      Object.keys(localStorage)
        .filter(k => k.startsWith('viper') || k.startsWith('Viper'))
        .forEach(k => localStorage.removeItem(k))
    `);
    security.lock();
  } catch (e) {
    console.error('Vault flush error:', e.message);
  }
}

// Encrypt localStorage snapshot to vault, clear sensitive data, then quit
async function saveVaultAndQuit() {
  await flushVaultIfNeeded();
  isQuitting = true;
  mainWindow.destroy();
}

// Helper: make sure the cases folder is visible in Explorer (Windows).
// Before 5.5.9 VIPER hid it (attrib +H) while Field Security was on. The
// hidden flag lives on the drive, so a USB moved to another PC showed no
// cases folder. The files are encrypted anyway, so VIPER no longer hides
// it and clears the flag it set earlier.
function _unhideCasesDir() {
  try {
    if (process.platform === 'win32' && casesDir && fs.existsSync(casesDir)) {
      const p = spawn('attrib', ['-H', casesDir], { windowsHide: true });
      p.on('error', (e) => console.error('attrib error:', e.message));
    }
  } catch (e) { console.error('attrib error:', e.message); }
}

// ─────────────────────────────────────────────────────────────────────
// Single-instance lock. Prevents the spawn-N-windows bug users hit when
// VIPER is double-launched (desktop shortcut + auto-start, taskbar, etc).
// If we fail to acquire the lock, immediately quit; the existing process
// receives a 'second-instance' event and focuses its window.
// ─────────────────────────────────────────────────────────────────────
const _gotSingleInstanceLock = app.requestSingleInstanceLock();
// Crash log (Settings → Crash Log). Started only by the instance that owns
// the lock, so a double-launch never mistakes the running copy for a crash.
const _crashLogLib = require('./modules/_shared/crash-log.js');
let crashLog = null;
function _crashMark(label, detail) {
  try { if (crashLog) crashLog.mark(label, detail); } catch (_) {}
}
if (!_gotSingleInstanceLock) {
  app.quit();
} else {
  try {
    crashLog = _crashLogLib.createCrashLog({
      fs,
      logDir: path.join(app.getPath('userData'), 'logs'),
      version: app.getVersion(),
      homeDir: require('os').homedir(),
      isPortable,
    }).start();
    _crashLogLib.install(crashLog, { app, crashReporter: electron.crashReporter, proc: process });
  } catch (e) {
    console.error('[crash-log] init failed:', e.message);
  }
  app.on('second-instance', () => {
    try {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        if (!mainWindow.isVisible()) mainWindow.show();
        mainWindow.focus();
      }
    } catch (e) { /* best-effort focus */ }
  });
}

app.whenReady().then(async () => {
  try {
    // Register viper-media:// protocol handler — serves local files for
    // Datapilot media streaming (videos, audio) without exposing paths.
    protocol.handle('viper-media', async (request) => {
      try {
        const reqUrl = new URL(request.url);
        // viper-media://m/<token>
        const token = reqUrl.pathname.replace(/^\/+/, '').replace(/\/.*$/, '');
        const entry = datapilotMediaTokens.get(token);
        if (!entry) return new Response('Not Found', { status: 404 });
        if (entry.expiresAt < Date.now()) {
          datapilotMediaTokens.delete(token);
          return new Response('Expired', { status: 410 });
        }
        if (!fs.existsSync(entry.absPath)) {
          return new Response('Missing', { status: 404 });
        }
        // Delegate streaming (incl. byte-range requests for video scrubbing)
        // to net.fetch on a file:// URL — this is the magic that lets
        // <video> seek without loading the entire file into memory.
        return net.fetch('file:///' + entry.absPath.replace(/\\/g, '/'));
      } catch (err) {
        console.error('viper-media protocol error:', err);
        return new Response('Error: ' + err.message, { status: 500 });
      }
    });

    // Register uc-photo:// — serves UC persona photos from <userData>/uc_photos.
    // Fallback for the data: URL primary path. URL format:
    //   uc-photo://f/<persona_id>/<filename>   (path-traversal sandboxed)
    // Note: the persona id is kept OUT of the host — a numeric host on a
    // standard scheme gets normalized to an IPv4 address by Chromium
    // (e.g. host "1" -> "0.0.0.1"), which broke path resolution.
    protocol.handle('uc-photo', async (request) => {
      try {
        const reqUrl = new URL(request.url);
        const parts = decodeURIComponent(reqUrl.pathname).split('/').filter(Boolean);
        const personaId = String(parts[0] || '').replace(/[^0-9]/g, '');
        const fileName = parts[1] || '';
        if (!personaId || !fileName || fileName.includes('..') || /[\\/]/.test(fileName)) {
          return new Response('Bad Request', { status: 400 });
        }
        const root = path.join(app.getPath('userData'), 'uc_photos');
        const abs = path.join(root, personaId, fileName);
        // Sandbox: fileName is already free of separators/..; confirm containment.
        if (!abs.startsWith(root + path.sep) || !fs.existsSync(abs)) {
          return new Response('Not Found', { status: 404 });
        }
        return net.fetch('file:///' + abs.replace(/\\/g, '/'));
      } catch (err) {
        console.error('uc-photo protocol error:', err);
        return new Response('Error: ' + err.message, { status: 500 });
      }
    });

    // Initialize security manager (uses userData for config + vault)
    const secDir = app.getPath('userData');
    if (!fs.existsSync(secDir)) fs.mkdirSync(secDir, { recursive: true });
    security = new SecurityManager(secDir);
    console.log('Security:', security.isEnabled() ? 'ENABLED (locked)' : 'disabled');

    // Initialize audit logger (writes to userData/audit.log)
    // - When SecurityManager is later unlocked, entries are encrypted under
    //   the same master key.  Until then, entries are written in plaintext
    //   (unavoidable: we can't encrypt before the user provides the key).
    // - The chain is hash-linked, so even plaintext entries are tamper-evident.
    try {
      audit = new AuditLogger(secDir, {
        security,
        appVersion: app.getVersion()
      });
      // Restore Windows Event Log forwarding preference (off by default)
      try {
        const prefPath = path.join(secDir, 'audit-prefs.json');
        if (fs.existsSync(prefPath)) {
          const prefs = JSON.parse(fs.readFileSync(prefPath, 'utf-8'));
          if (prefs.eventLogEnabled) audit.setEventLogForwarding(true);
        }
      } catch (_) { /* ignore */ }

      audit.write(AUDIT_EVENTS.APP_LAUNCH, {
        platform: process.platform,
        electron: process.versions.electron,
        node: process.versions.node,
        portable: !!isPortable,
        security_enabled: security.isEnabled(),
      });
    } catch (e) {
      console.error('AuditLogger init failed:', e.message);
      audit = null;
    }

    // Wire security into aperture data for case file encryption
    if (typeof apertureData !== 'undefined') {
      apertureData.setSecurityManager(security);
    }

    // Undo the hidden flag older versions set on the cases folder
    _unhideCasesDir();

    await startServer();
    createWindow();

    // Leftover Word working copies from a crash or a quit with Word still
    // open. With Field Security on and still locked, encrypted ones wait for
    // the unlock (security-unlock runs this again).
    _workingDocsRecover('startup');

    // UC Chat Operations — register persona/chat/link/event IPC handlers.
    try {
      ucChat.registerUcIpc({ getMainWindow: () => mainWindow });
      console.log('UC Chat Operations: IPC registered');
    } catch (e) {
      console.error('UC Chat Operations init failed:', e && e.message);
    }

    // Media player permissions (audio/video/DRM for streaming services)
    const allowedPerms = ['media', 'mediaKeySystem', 'fullscreen'];
    const setupPermissions = (ses) => {
      ses.setPermissionRequestHandler((_wc, perm, cb) => cb(allowedPerms.includes(perm)));
      ses.setPermissionCheckHandler((_wc, perm) => allowedPerms.includes(perm));
    };
    setupPermissions(session.defaultSession);
    setupPermissions(session.fromPartition('persist:media'));

    // Create persistent BrowserView for media player (survives page navigations)
    mediaBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        webviewTag: true,
        preload: path.join(__dirname, 'preload-media.js'),
      },
    });
    // Don't add to window yet — will be attached on first media-set-visible(true)
    mediaBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    mediaBrowserView.setAutoResize({ width: false, height: false });
    mediaBrowserView.webContents.loadURL('http://localhost:8000/media-player.html');

    // Prevent media BrowserView from stealing focus when it loads
    mediaBrowserView.webContents.on('did-finish-load', () => {
      if (!mediaViewVisible) mainWindow.webContents.focus();
      // Lock the media BrowserView's zoom factor to 1.0 so its content
      // always fills the placeholder area exactly. Without this, an
      // accidentally-applied zoom (Ctrl+scroll, OS-level scaling drift)
      // can shrink media-player.html and leave visible gaps inside the
      // BrowserView. Belt-and-suspenders: also disable Ctrl+scroll zoom.
      try {
        mediaBrowserView.webContents.setZoomFactor(1.0);
        mediaBrowserView.webContents.setVisualZoomLevelLimits(1, 1);
      } catch (_) {}
    });

    // Also enforce zoom=1.0 on every bounds update — covers the case where
    // the BrowserView was created earlier and zoom drifted after load.
    mediaBrowserView.webContents.on('zoom-changed', () => {
      try { mediaBrowserView.webContents.setZoomFactor(1.0); } catch (_) {}
    });

    // Re-position media BrowserView on window resize
    mainWindow.on('resize', () => {
      if (mediaViewVisible && lastMediaBounds) {
        mediaBrowserView.setBounds(lastMediaBounds);
      }
    });

    // Create persistent BrowserView for Flock Safety LPR (survives page navigations)
    flockBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:flock', // separate session to persist login cookies
      },
    });
    // Don't add to window yet — will be attached on first flock-set-visible(true)
    flockBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    flockBrowserView.setAutoResize({ width: false, height: false });
    // Don't load URL here — Electron suspends network I/O for zero-size views.
    // URL will be loaded on first flock-set-visible(true) call.

    // Prevent Flock BrowserView from stealing focus + auto-fill credentials on login page
    flockBrowserView.webContents.on('did-finish-load', () => {
      if (!flockViewVisible) mainWindow.webContents.focus();
      // Inject dark theme override CSS to blend with VIPER
      flockBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      // Auto-fill credentials on Auth0 login page
      const url = flockBrowserView.webContents.getURL();
      if (url.includes('auth0.com') || url.includes('/login') || url.includes('/authorize')) {
        // Request stored credentials from renderer
        mainWindow.webContents.executeJavaScript(
          `JSON.stringify({ email: localStorage.getItem('flockEmail') || '', password: localStorage.getItem('flockPassword') || '' })`
        ).then(json => {
          const creds = JSON.parse(json);
          if (creds.email || creds.password) {
            flockBrowserView.webContents.executeJavaScript(`
              (function() {
                function fill() {
                  const emailInput = document.querySelector('input[name="email"], input[name="username"], input[type="email"]');
                  const passInput = document.querySelector('input[name="password"], input[type="password"]');
                  function setVal(el, val) {
                    if (!el || !val) return;
                    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    nativeSetter.call(el, val);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                  }
                  setVal(emailInput, ${JSON.stringify(creds.email)});
                  setVal(passInput, ${JSON.stringify(creds.password)});
                }
                // Auth0 may render fields after page load
                setTimeout(fill, 500);
                setTimeout(fill, 1500);
              })();
            `).catch(() => {});
          }
        }).catch(() => {});
      }
    });

    // Route Flock popups (report-detail windows / external links) instead of
    // letting Electron spawn an uncontrolled blank child window that can leave
    // the search view in a broken state. Same-origin Flock/Auth0 popups load
    // in-view; anything else goes to the OS browser.
    flockBrowserView.webContents.setWindowOpenHandler(({ url }) => {
      if (url && (url.startsWith('http:') || url.startsWith('https:'))) {
        if (/flocksafety\.com|auth0\.com/i.test(url)) {
          try { flockBrowserView.webContents.loadURL(url); } catch (_) {}
        } else {
          try { shell.openExternal(url); } catch (_) {}
        }
      }
      return { action: 'deny' };
    });

    flockBrowserView.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
      if (isMain) console.error('[FLOCK] did-fail-load', code, desc, url);
    });

    // Recover from renderer crashes. The Flock search results view is a WebGL /
    // map-heavy SPA; on some GPUs its renderer process dies, the BrowserView
    // goes black, and because we re-attach the SAME dead webContents on every
    // reopen it "never loads again". Reload once (guarded against loops) to
    // bring it back instead of leaving a permanent black panel.
    let _flockReloading = false;
    flockBrowserView.webContents.on('render-process-gone', (_e, details) => {
      console.error('[FLOCK] render-process-gone', details);
      if (_flockReloading) return;
      if (details && details.reason === 'clean-exit') return;
      _flockReloading = true;
      setTimeout(() => {
        try {
          flockBrowserView.webContents.reload();
        } catch (_) {
          try { flockBrowserView.webContents.loadURL(FLOCK_HOME_URL); } catch (__) {}
        }
        setTimeout(() => { _flockReloading = false; }, 4000);
      }, 300);
    });
    flockBrowserView.webContents.on('unresponsive', () => {
      console.warn('[FLOCK] renderer unresponsive');
    });

    // Re-position Flock BrowserView on window resize
    mainWindow.on('resize', () => {
      if (flockViewVisible && lastFlockBounds) {
        flockBrowserView.setBounds(lastFlockBounds);
      }
      if (tloViewVisible && lastTloBounds) {
        tloBrowserView.setBounds(lastTloBounds);
      }
      if (accurintViewVisible && lastAccurintBounds) {
        accurintBrowserView.setBounds(lastAccurintBounds);
      }
      if (whoosterViewVisible && lastWhoosterBounds) {
        whoosterBrowserView.setBounds(lastWhoosterBounds);
      }
      if (vigilantViewVisible && lastVigilantBounds) {
        vigilantBrowserView.setBounds(lastVigilantBounds);
      }
      if (icacDataSystemViewVisible && lastIcacDataSystemBounds) icacDataSystemBrowserView.setBounds(lastIcacDataSystemBounds);
      if (icacCopsViewVisible && lastIcacCopsBounds) icacCopsBrowserView.setBounds(lastIcacCopsBounds);
      if (gridcopViewVisible && lastGridcopBounds) gridcopBrowserView.setBounds(lastGridcopBounds);
      if (callyoViewVisible && lastCallyoBounds) callyoBrowserView.setBounds(lastCallyoBounds);
      if (outlookViewVisible && lastOutlookBounds) outlookBrowserView.setBounds(lastOutlookBounds);
      if (leadsOnlineViewVisible && lastLeadsOnlineBounds) leadsOnlineBrowserView.setBounds(lastLeadsOnlineBounds);
      if (claimSearchViewVisible && lastClaimSearchBounds) claimSearchBrowserView.setBounds(lastClaimSearchBounds);
      if (osintIndustriesViewVisible && lastOsintIndustriesBounds) osintIndustriesBrowserView.setBounds(lastOsintIndustriesBounds);
      if (idiCoreViewVisible && lastIdiCoreBounds) idiCoreBrowserView.setBounds(lastIdiCoreBounds);
    });

    // Create persistent BrowserView for TLO (TransUnion) — people search / skip tracing
    tloBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:tlo', // separate session to persist login cookies
      },
    });
    // Don't add to window yet — will be attached on first tlo-set-visible(true)
    tloBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    tloBrowserView.setAutoResize({ width: false, height: false });
    // Don't load URL here — Electron suspends network I/O for zero-size views.
    // URL will be loaded on first tlo-set-visible(true) call.

    // Prevent TLO BrowserView from stealing focus + auto-fill credentials on login page
    tloBrowserView.webContents.on('did-finish-load', () => {
      if (!tloViewVisible) mainWindow.webContents.focus();
      tloBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      // Auto-fill credentials on TLO login page
      const url = tloBrowserView.webContents.getURL();
      if (url.includes('tlo.com') && (url.includes('login') || url.includes('Login') || url === 'https://tloxp.tlo.com/' || url.includes('Account'))) {
        mainWindow.webContents.executeJavaScript(
          `JSON.stringify({ username: localStorage.getItem('tloUsername') || '', password: localStorage.getItem('tloPassword') || '' })`
        ).then(json => {
          const creds = JSON.parse(json);
          if (creds.username || creds.password) {
            tloBrowserView.webContents.executeJavaScript(`
              (function() {
                function fill() {
                  const userInput = document.querySelector('input[name="Username"], input[name="username"], input[name="email"], input[type="email"], input[id*="user"], input[id*="User"]');
                  const passInput = document.querySelector('input[name="Password"], input[name="password"], input[type="password"]');
                  function setVal(el, val) {
                    if (!el || !val) return;
                    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    nativeSetter.call(el, val);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                  }
                  setVal(userInput, ${JSON.stringify(creds.username)});
                  setVal(passInput, ${JSON.stringify(creds.password)});
                }
                setTimeout(fill, 500);
                setTimeout(fill, 1500);
              })();
            `).catch(() => {});
          }
        }).catch(() => {});
      }
    });

    // Create persistent BrowserView for LexisNexis Accurint — people/asset search
    accurintBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:accurint',
      },
    });
    // Don't add to window yet — will be attached on first accurint-set-visible(true)
    accurintBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    accurintBrowserView.setAutoResize({ width: false, height: false });

    accurintBrowserView.webContents.on('did-finish-load', () => {
      if (!accurintViewVisible) mainWindow.webContents.focus();
      accurintBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      const url = accurintBrowserView.webContents.getURL();
      if (url.includes('accurint.com') && (url.includes('login') || url.includes('Login') || url.includes('bps/main'))) {
        mainWindow.webContents.executeJavaScript(
          `JSON.stringify({ username: localStorage.getItem('accurintUsername') || '', password: localStorage.getItem('accurintPassword') || '' })`
        ).then(json => {
          const creds = JSON.parse(json);
          if (creds.username || creds.password) {
            accurintBrowserView.webContents.executeJavaScript(`
              (function() {
                function fill() {
                  const userInput = document.querySelector('input[name="UserID"], input[name="userid"], input[name="username"], input[id*="user" i], input[id*="User" i], input[type="text"]');
                  const passInput = document.querySelector('input[name="Password"], input[name="password"], input[type="password"]');
                  function setVal(el, val) {
                    if (!el || !val) return;
                    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    nativeSetter.call(el, val);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                  }
                  setVal(userInput, ${JSON.stringify(creds.username)});
                  setVal(passInput, ${JSON.stringify(creds.password)});
                }
                setTimeout(fill, 500);
                setTimeout(fill, 1500);
              })();
            `).catch(() => {});
          }
        }).catch(() => {});
      }
    });

    // Create persistent BrowserView for Whooster — people search / skip tracing
    whoosterBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:whooster',
      },
    });
    // Don't add to window yet — will be attached on first whooster-set-visible(true)
    whoosterBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    whoosterBrowserView.setAutoResize({ width: false, height: false });

    whoosterBrowserView.webContents.on('did-finish-load', () => {
      if (!whoosterViewVisible) mainWindow.webContents.focus();
      whoosterBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      const url = whoosterBrowserView.webContents.getURL();
      // Whooster is a SPA on app.whooster.com (#/login). Auto-fill the login
      // form using best-effort generic selectors when we're on a login route.
      if (url.includes('whooster.com') && (url.includes('login') || url.includes('Login') || url.includes('signin') || url.includes('#/'))) {
        mainWindow.webContents.executeJavaScript(
          `JSON.stringify({ username: localStorage.getItem('whoosterUsername') || '', password: localStorage.getItem('whoosterPassword') || '' })`
        ).then(json => {
          const creds = JSON.parse(json);
          if (creds.username || creds.password) {
            whoosterBrowserView.webContents.executeJavaScript(`
              (function() {
                function fill() {
                  const userInput = document.querySelector('input[type="email"], input[name*="email" i], input[id*="email" i], input[name*="user" i], input[id*="user" i], input[autocomplete="username"], input[type="text"]');
                  const passInput = document.querySelector('input[type="password"], input[name*="pass" i], input[id*="pass" i], input[autocomplete="current-password"]');
                  function setVal(el, val) {
                    if (!el || !val) return;
                    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    nativeSetter.call(el, val);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                  }
                  setVal(userInput, ${JSON.stringify(creds.username)});
                  setVal(passInput, ${JSON.stringify(creds.password)});
                }
                // SPA renders the form async — retry a few times.
                setTimeout(fill, 500);
                setTimeout(fill, 1500);
                setTimeout(fill, 3000);
              })();
            `).catch(() => {});
          }
        }).catch(() => {});
      }
    });

    // Create persistent BrowserView for Vigilant Solutions / Motorola VehicleManager LPR
    vigilantBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:vigilant',
      },
    });
    // Don't add to window yet — will be attached on first vigilant-set-visible(true)
    vigilantBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    vigilantBrowserView.setAutoResize({ width: false, height: false });

    vigilantBrowserView.webContents.on('did-finish-load', () => {
      if (!vigilantViewVisible) mainWindow.webContents.focus();
      vigilantBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      const url = vigilantBrowserView.webContents.getURL();
      // VehicleManager login page — autofill credentials
      if (url.includes('motorolasolutions.com') && (url.includes('Login') || url.includes('login') || url.includes('VM8_Auth'))) {
        mainWindow.webContents.executeJavaScript(
          `JSON.stringify({ username: localStorage.getItem('vigilantUsername') || '', password: localStorage.getItem('vigilantPassword') || '' })`
        ).then(json => {
          const creds = JSON.parse(json);
          if (creds.username || creds.password) {
            vigilantBrowserView.webContents.executeJavaScript(`
              (function() {
                function fill() {
                  const userInput = document.querySelector('input[name*="ser" i], input[id*="ser" i], input[name="UserName"], input[id*="UserName" i], input[name="username"], input[type="text"]');
                  const passInput = document.querySelector('input[name*="assword" i], input[id*="assword" i], input[type="password"]');
                  function setVal(el, val) {
                    if (!el || !val) return;
                    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                    nativeSetter.call(el, val);
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                  }
                  setVal(userInput, ${JSON.stringify(creds.username)});
                  setVal(passInput, ${JSON.stringify(creds.password)});
                }
                setTimeout(fill, 500);
                setTimeout(fill, 1500);
              })();
            `).catch(() => {});
          }
        }).catch(() => {});
      }
    });

    // Create persistent BrowserView for ICAC Data System
    icacDataSystemBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:icacDataSystem',
      },
    });
    icacDataSystemBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    icacDataSystemBrowserView.setAutoResize({ width: false, height: false });
    icacDataSystemBrowserView.webContents.on('did-finish-load', () => {
      if (!icacDataSystemViewVisible) mainWindow.webContents.focus();
      icacDataSystemBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      // Auto-fill credentials on ICAC Data System login page
      const url = icacDataSystemBrowserView.webContents.getURL();
      const looksLikeLogin = /login|signin|sign-in|authenticate|landing|account/i.test(url) || url.endsWith('/') || url.includes('icacdatasystem');
      if (!looksLikeLogin) return;
      mainWindow.webContents.executeJavaScript(
        `JSON.stringify({ username: localStorage.getItem('icacDataSystemUsername') || '', password: localStorage.getItem('icacDataSystemPassword') || '' })`
      ).then(json => {
        const creds = JSON.parse(json);
        if (!creds.username && !creds.password) return;
        icacDataSystemBrowserView.webContents.executeJavaScript(`
          (function() {
            function setVal(el, val) {
              if (!el || !val) return;
              const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              nativeSetter.call(el, val);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.dispatchEvent(new Event('blur', { bubbles: true }));
            }
            function pickUser() {
              return document.querySelector('input[name="username"]')
                  || document.querySelector('input#username')
                  || document.querySelector('input[name="user"]')
                  || document.querySelector('input[name="email"]')
                  || document.querySelector('input[type="email"]')
                  || document.querySelector('input[autocomplete="username"]')
                  || (function() {
                       const all = Array.from(document.querySelectorAll('input[type="text"], input:not([type])'));
                       return all.find(i => /user|email|login/i.test((i.name||'') + ' ' + (i.id||'') + ' ' + (i.placeholder||''))) || all[0] || null;
                     })();
            }
            function pickPass() {
              return document.querySelector('input[type="password"]')
                  || document.querySelector('input[name="password"]')
                  || document.querySelector('input#password');
            }
            function fill() {
              setVal(pickUser(), ${JSON.stringify(creds.username)});
              setVal(pickPass(), ${JSON.stringify(creds.password)});
            }
            setTimeout(fill, 400);
            setTimeout(fill, 1200);
            setTimeout(fill, 2500);
          })();
        `).catch(() => {});
      }).catch(() => {});
    });
    icacDataSystemBrowserView.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
      if (isMain) console.error('[ICAC-DS] did-fail-load', code, desc, url);
    });
    icacDataSystemBrowserView.webContents.on('render-process-gone', (_e, details) => {
      console.error('[ICAC-DS] render-process-gone', details);
    });

    // Create persistent BrowserView for ICACCOPS
    icacCopsBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:icacCops',
      },
    });
    icacCopsBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    icacCopsBrowserView.setAutoResize({ width: false, height: false });
    icacCopsBrowserView.webContents.on('did-finish-load', () => {
      if (!icacCopsViewVisible) mainWindow.webContents.focus();
      icacCopsBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      // Auto-fill credentials on ICACCOPS login page
      const url = icacCopsBrowserView.webContents.getURL();
      const looksLikeLogin = /login|signin|sign-in|authenticate|account/i.test(url) || url.endsWith('/') || url.includes('icaccops');
      if (!looksLikeLogin) return;
      mainWindow.webContents.executeJavaScript(
        `JSON.stringify({ username: localStorage.getItem('icacCopsUsername') || '', password: localStorage.getItem('icacCopsPassword') || '' })`
      ).then(json => {
        const creds = JSON.parse(json);
        if (!creds.username && !creds.password) return;
        icacCopsBrowserView.webContents.executeJavaScript(`
          (function() {
            function setVal(el, val) {
              if (!el || !val) return;
              const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              nativeSetter.call(el, val);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.dispatchEvent(new Event('blur', { bubbles: true }));
            }
            function pickUser() {
              return document.querySelector('input[name="username"]')
                  || document.querySelector('input#username')
                  || document.querySelector('input[name="user"]')
                  || document.querySelector('input[name="email"]')
                  || document.querySelector('input[type="email"]')
                  || document.querySelector('input[autocomplete="username"]')
                  || (function() {
                       const all = Array.from(document.querySelectorAll('input[type="text"], input:not([type])'));
                       return all.find(i => /user|email|login/i.test((i.name||'') + ' ' + (i.id||'') + ' ' + (i.placeholder||''))) || all[0] || null;
                     })();
            }
            function pickPass() {
              return document.querySelector('input[type="password"]')
                  || document.querySelector('input[name="password"]')
                  || document.querySelector('input#password');
            }
            function fill() {
              setVal(pickUser(), ${JSON.stringify(creds.username)});
              setVal(pickPass(), ${JSON.stringify(creds.password)});
            }
            setTimeout(fill, 400);
            setTimeout(fill, 1200);
            setTimeout(fill, 2500);
          })();
        `).catch(() => {});
      }).catch(() => {});
    });
    icacCopsBrowserView.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
      if (isMain) console.error('[ICACCOPS] did-fail-load', code, desc, url);
    });
    icacCopsBrowserView.webContents.on('render-process-gone', (_e, details) => {
      console.error('[ICACCOPS] render-process-gone', details);
    });

    // Create persistent BrowserView for Gridcop
    gridcopBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:gridcop',
      },
    });
    gridcopBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    gridcopBrowserView.setAutoResize({ width: false, height: false });
    gridcopBrowserView.webContents.on('did-finish-load', () => {
      if (!gridcopViewVisible) mainWindow.webContents.focus();
      gridcopBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      // Auto-fill credentials on Gridcop login page
      const url = gridcopBrowserView.webContents.getURL();
      const looksLikeLogin = /login|signin|sign-in|authenticate|cb-login|account/i.test(url) || url.endsWith('/') || url.includes('gridcop');
      if (!looksLikeLogin) return;
      mainWindow.webContents.executeJavaScript(
        `JSON.stringify({ username: localStorage.getItem('gridcopUsername') || '', password: localStorage.getItem('gridcopPassword') || '' })`
      ).then(json => {
        const creds = JSON.parse(json);
        if (!creds.username && !creds.password) return;
        gridcopBrowserView.webContents.executeJavaScript(`
          (function() {
            function setVal(el, val) {
              if (!el || !val) return;
              const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              nativeSetter.call(el, val);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.dispatchEvent(new Event('blur', { bubbles: true }));
            }
            function pickUser() {
              return document.querySelector('input[name="username"]')
                  || document.querySelector('input#username')
                  || document.querySelector('input[name="user"]')
                  || document.querySelector('input[name="email"]')
                  || document.querySelector('input[type="email"]')
                  || document.querySelector('input[autocomplete="username"]')
                  || (function() {
                       const all = Array.from(document.querySelectorAll('input[type="text"], input:not([type])'));
                       return all.find(i => /user|email|login/i.test((i.name||'') + ' ' + (i.id||'') + ' ' + (i.placeholder||''))) || all[0] || null;
                     })();
            }
            function pickPass() {
              return document.querySelector('input[type="password"]')
                  || document.querySelector('input[name="password"]')
                  || document.querySelector('input#password');
            }
            function fill() {
              setVal(pickUser(), ${JSON.stringify(creds.username)});
              setVal(pickPass(), ${JSON.stringify(creds.password)});
            }
            setTimeout(fill, 400);
            setTimeout(fill, 1200);
            setTimeout(fill, 2500);
          })();
        `).catch(() => {});
      }).catch(() => {});
    });
    gridcopBrowserView.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
      if (isMain) console.error('[GRIDCOP] did-fail-load', code, desc, url);
    });
    gridcopBrowserView.webContents.on('render-process-gone', (_e, details) => {
      console.error('[GRIDCOP] render-process-gone', details);
    });

    // Create persistent BrowserView for Callyo (10-21 / undercover phone platform)
    callyoBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:callyo',
      },
    });
    callyoBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    callyoBrowserView.setAutoResize({ width: false, height: false });
    callyoBrowserView.webContents.on('did-finish-load', () => {
      if (!callyoViewVisible) mainWindow.webContents.focus();
      callyoBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      // Auto-fill credentials on Callyo login page
      const url = callyoBrowserView.webContents.getURL();
      const looksLikeLogin = /log-in|login|signin|sign-in|authenticate|account/i.test(url) || url.endsWith('/') || url.includes('callyo');
      if (!looksLikeLogin) return;
      mainWindow.webContents.executeJavaScript(
        `JSON.stringify({ username: localStorage.getItem('callyoUsername') || '', password: localStorage.getItem('callyoPassword') || '' })`
      ).then(json => {
        const creds = JSON.parse(json);
        if (!creds.username && !creds.password) return;
        callyoBrowserView.webContents.executeJavaScript(`
          (function() {
            function setVal(el, val) {
              if (!el || !val) return;
              const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              nativeSetter.call(el, val);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.dispatchEvent(new Event('blur', { bubbles: true }));
            }
            function pickUser() {
              return document.querySelector('input[name="username"]')
                  || document.querySelector('input#username')
                  || document.querySelector('input[name="user"]')
                  || document.querySelector('input[name="email"]')
                  || document.querySelector('input[type="email"]')
                  || document.querySelector('input[autocomplete="username"]')
                  || (function() {
                       const all = Array.from(document.querySelectorAll('input[type="text"], input:not([type])'));
                       return all.find(i => /user|email|login/i.test((i.name||'') + ' ' + (i.id||'') + ' ' + (i.placeholder||''))) || all[0] || null;
                     })();
            }
            function pickPass() {
              return document.querySelector('input[type="password"]')
                  || document.querySelector('input[name="password"]')
                  || document.querySelector('input#password');
            }
            function fill() {
              setVal(pickUser(), ${JSON.stringify(creds.username)});
              setVal(pickPass(), ${JSON.stringify(creds.password)});
            }
            setTimeout(fill, 400);
            setTimeout(fill, 1200);
            setTimeout(fill, 2500);
          })();
        `).catch(() => {});
      }).catch(() => {});
    });
    callyoBrowserView.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
      if (isMain) console.error('[CALLYO] did-fail-load', code, desc, url);
    });
    callyoBrowserView.webContents.on('render-process-gone', (_e, details) => {
      console.error('[CALLYO] render-process-gone', details);
    });

    // Create persistent BrowserView for Outlook Email (Outlook on the Web)
    outlookBrowserView = new BrowserView({
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: 'persist:outlook',
      },
    });
    outlookBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    outlookBrowserView.setAutoResize({ width: false, height: false });
    outlookBrowserView.webContents.on('did-finish-load', () => {
      if (!outlookViewVisible) mainWindow.webContents.focus();
      outlookBrowserView.webContents.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});

      // Auto-fill credentials on the Microsoft sign-in page. Microsoft uses a
      // multi-step wizard (email → Next → password), so we run a short polling
      // loop that fills each field as it appears and advances past the email
      // step once. We never submit the final step — the user reviews and
      // completes MFA themselves.
      const url = outlookBrowserView.webContents.getURL();
      const looksLikeLogin = /login\.live\.com|login\.microsoftonline\.com|login\.microsoft\.com|signin|sign-in|oauth|authenticate/i.test(url);
      if (!looksLikeLogin) return;
      mainWindow.webContents.executeJavaScript(
        `JSON.stringify({ username: localStorage.getItem('outlookUsername') || '', password: localStorage.getItem('outlookPassword') || '' })`
      ).then(json => {
        const creds = JSON.parse(json);
        if (!creds.username && !creds.password) return;
        outlookBrowserView.webContents.executeJavaScript(`
          (function() {
            function setVal(el, val) {
              if (!el || !val) return;
              const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
              nativeSetter.call(el, val);
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.dispatchEvent(new Event('blur', { bubbles: true }));
            }
            const USER = ${JSON.stringify(creds.username)};
            const PASS = ${JSON.stringify(creds.password)};
            let tries = 0, advanced = false, filledPass = false;
            const iv = setInterval(function() {
              tries++;
              const pass = document.querySelector('input[name="passwd"], input#i0118, input[type="password"]');
              if (pass) {
                setVal(pass, PASS);
                filledPass = true;
                clearInterval(iv);
                return;
              }
              const user = document.querySelector('input[name="loginfmt"], input#i0116, input[type="email"], input[autocomplete="username"]');
              if (user) {
                setVal(user, USER);
                if (!advanced && USER) {
                  advanced = true;
                  const next = document.querySelector('#idSIButton9, input[type="submit"], button[type="submit"]');
                  if (next) setTimeout(function() { try { next.click(); } catch (_) {} }, 350);
                }
              }
              if (tries > 40 || filledPass) clearInterval(iv);   // ~20s cap
            }, 500);
          })();
        `).catch(() => {});
      }).catch(() => {});
    });
    outlookBrowserView.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
      if (isMain) console.error('[OUTLOOK] did-fail-load', code, desc, url);
    });
    outlookBrowserView.webContents.on('render-process-gone', (_e, details) => {
      console.error('[OUTLOOK] render-process-gone', details);
    });

    // ── Generic Resource-Hub BrowserViews (username/password auto-fill) ──
    // LeadsOnline, ISO ClaimSearch, OSINT Industries, idiCORE all use a
    // conventional single-page username + password login form, so they
    // share one creation + auto-fill helper. Credentials are read from the
    // renderer's localStorage on the login page and injected; nothing is
    // ever submitted automatically — the user reviews and signs in.
    function _makeResourceBV(getBV, setBV, opts) {
      const bv = new BrowserView({
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
          partition: opts.partition,
        },
      });
      setBV(bv);
      bv.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      bv.setAutoResize({ width: false, height: false });
      bv.webContents.on('did-finish-load', () => {
        if (!opts.isVisible()) mainWindow.webContents.focus();
        bv.webContents.insertCSS(`
          ::-webkit-scrollbar { width: 8px; }
          ::-webkit-scrollbar-track { background: #0d1117; }
          ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
        `).catch(() => {});
        const url = bv.webContents.getURL();
        const looksLikeLogin = /login|signin|sign-in|authenticate|account|auth0|oauth/i.test(url) || url.endsWith('/') || opts.hostHint.test(url);
        if (!looksLikeLogin) return;
        mainWindow.webContents.executeJavaScript(
          `JSON.stringify({ username: localStorage.getItem('${opts.userKey}') || '', password: localStorage.getItem('${opts.passKey}') || '' })`
        ).then(json => {
          const creds = JSON.parse(json);
          if (!creds.username && !creds.password) return;
          bv.webContents.executeJavaScript(`
            (function() {
              function setVal(el, val) {
                if (!el || !val) return;
                const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
                nativeSetter.call(el, val);
                el.dispatchEvent(new Event('input', { bubbles: true }));
                el.dispatchEvent(new Event('change', { bubbles: true }));
                el.dispatchEvent(new Event('blur', { bubbles: true }));
              }
              function pickUser() {
                return document.querySelector('input[name="username"]')
                    || document.querySelector('input#username')
                    || document.querySelector('input[name="user"]')
                    || document.querySelector('input[name="email"]')
                    || document.querySelector('input[type="email"]')
                    || document.querySelector('input[autocomplete="username"]')
                    || (function() {
                         const all = Array.from(document.querySelectorAll('input[type="text"], input:not([type])'));
                         return all.find(i => /user|email|login/i.test((i.name||'') + ' ' + (i.id||'') + ' ' + (i.placeholder||''))) || all[0] || null;
                       })();
              }
              function pickPass() {
                return document.querySelector('input[type="password"]')
                    || document.querySelector('input[name="password"]')
                    || document.querySelector('input#password');
              }
              function fill() {
                setVal(pickUser(), ${JSON.stringify(creds.username)});
                setVal(pickPass(), ${JSON.stringify(creds.password)});
              }
              setTimeout(fill, 400);
              setTimeout(fill, 1200);
              setTimeout(fill, 2500);
            })();
          `).catch(() => {});
        }).catch(() => {});
      });
      bv.webContents.on('did-fail-load', (_e, code, desc, u, isMain) => {
        if (isMain) console.error('[' + opts.tag + '] did-fail-load', code, desc, u);
      });
      bv.webContents.on('render-process-gone', (_e, details) => {
        console.error('[' + opts.tag + '] render-process-gone', details);
      });
    }

    _makeResourceBV(() => leadsOnlineBrowserView, (v) => { leadsOnlineBrowserView = v; }, {
      partition: 'persist:leadsOnline', userKey: 'leadsOnlineUsername', passKey: 'leadsOnlinePassword',
      hostHint: /leadsonline\.com/i, tag: 'LEADSONLINE', isVisible: () => leadsOnlineViewVisible,
    });
    _makeResourceBV(() => claimSearchBrowserView, (v) => { claimSearchBrowserView = v; }, {
      partition: 'persist:claimSearch', userKey: 'claimSearchUsername', passKey: 'claimSearchPassword',
      hostHint: /iso\.com|claimsearch/i, tag: 'CLAIMSEARCH', isVisible: () => claimSearchViewVisible,
    });
    _makeResourceBV(() => osintIndustriesBrowserView, (v) => { osintIndustriesBrowserView = v; }, {
      partition: 'persist:osintIndustries', userKey: 'osintIndustriesUsername', passKey: 'osintIndustriesPassword',
      hostHint: /osint\.industries/i, tag: 'OSINT-IND', isVisible: () => osintIndustriesViewVisible,
    });
    _makeResourceBV(() => idiCoreBrowserView, (v) => { idiCoreBrowserView = v; }, {
      partition: 'persist:idiCore', userKey: 'idiCoreUsername', passKey: 'idiCorePassword',
      hostHint: /ididata\.com|idicore/i, tag: 'IDICORE', isVisible: () => idiCoreViewVisible,
    });

    // ── Resource-Hub download interceptor ────────────────────────────
    // Intercept file downloads that originate INSIDE a Resource Hub
    // BrowserView (Flock, ICACCOPS, ICAC Data System, etc.) and route
    // them to the renderer so the user can drop the file straight into
    // a case's Evidence module without bouncing through ~/Downloads.
    //
    // Flow: will-download → pause → save to temp → forward {tempPath,
    // filename, size, mime, sourceUrl, resource} to renderer over
    // `rh-download-ready`.  Renderer presents a routing modal and
    // posts back to `rh-download-route` with the chosen destination.
    const RESOURCE_PARTITIONS = [
      { partition: 'persist:flock',          label: 'Flock Safety',     defaultTag: 'Flock-Reports'    },
      { partition: 'persist:tlo',            label: 'TLO',              defaultTag: 'TLO-Reports'      },
      { partition: 'persist:accurint',       label: 'Accurint',         defaultTag: 'Accurint-Reports' },
      { partition: 'persist:whooster',       label: 'Whooster',         defaultTag: 'Whooster-Reports' },
      { partition: 'persist:vigilant',       label: 'Vigilant LPR',     defaultTag: 'Vigilant-Reports' },
      { partition: 'persist:icacDataSystem', label: 'ICAC Data System', defaultTag: 'CyberTip-Reports' },
      { partition: 'persist:icacCops',       label: 'ICACCOPS',         defaultTag: 'ICACCOPS-Reports' },
      { partition: 'persist:gridcop',        label: 'Gridcop',          defaultTag: 'Gridcop-Reports'  },
      { partition: 'persist:callyo',         label: 'Callyo',           defaultTag: 'Callyo-Reports'   },
      { partition: 'persist:outlook',        label: 'Outlook Email',    defaultTag: 'Outlook-Reports'  },
      { partition: 'persist:leadsOnline',    label: 'LeadsOnline',      defaultTag: 'LeadsOnline-Reports' },
      { partition: 'persist:claimSearch',    label: 'ISO ClaimSearch',  defaultTag: 'ClaimSearch-Reports' },
      { partition: 'persist:osintIndustries',label: 'OSINT Industries', defaultTag: 'OSINT-Reports'    },
      { partition: 'persist:idiCore',        label: 'idiCORE',          defaultTag: 'idiCORE-Reports'  },
      { partition: 'persist:p2pscan',        label: 'TorrentAnalytics', defaultTag: 'P2P-Scans'        },
    ];

    const _sanitizeDlName = (n) => String(n || 'download').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 180) || 'download';

    function _attachResourceDownloadInterceptor(meta) {
      try {
        const ses = session.fromPartition(meta.partition);
        ses.on('will-download', (event, item, _wc) => {
          try {
            const originalName = _sanitizeDlName(item.getFilename());
            const tempName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${originalName}`;
            const tempPath = path.join(rhDownloadTmpDir, tempName);
            // Don't prompt the user with a Save dialog — route to temp first.
            item.setSavePath(tempPath);

            const startedAt = Date.now();
            const sourceUrl = item.getURL();
            const mime      = item.getMimeType();
            const totalBytes= item.getTotalBytes();

            item.on('done', (_evt, state) => {
              if (state !== 'completed') {
                // Failed or cancelled — clean up partial file if any
                try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath); } catch (_) {}
                if (mainWindow && !mainWindow.isDestroyed()) {
                  mainWindow.webContents.send('rh-download-ready', {
                    success: false, state, resource: meta.label, fileName: originalName,
                  });
                }
                return;
              }
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('rh-download-ready', {
                  success: true,
                  tempPath,
                  fileName: originalName,
                  size: totalBytes || (fs.existsSync(tempPath) ? fs.statSync(tempPath).size : 0),
                  mime,
                  sourceUrl,
                  resource: meta.label,
                  defaultTag: meta.defaultTag,
                  durationMs: Date.now() - startedAt,
                });
              }
            });
          } catch (err) {
            console.error(`[ResourceHub-DL ${meta.label}] will-download handler error:`, err);
          }
        });
        console.log(`[ResourceHub-DL] interceptor attached: ${meta.label} (${meta.partition})`);
      } catch (err) {
        console.error(`[ResourceHub-DL] failed to attach for ${meta.label}:`, err);
      }
    }
    RESOURCE_PARTITIONS.forEach(_attachResourceDownloadInterceptor);
    // Custom "bring your own tool" resources are created on demand, long
    // after createWindow() has returned, so publish the interceptor to
    // module scope rather than duplicating it for user partitions.
    _rhAttachDownloadInterceptor = _attachResourceDownloadInterceptor;

    // On page navigation, detach resource-hub BrowserViews so they can't steal clicks
    // on the next page. Media player is handled by its own show/hide via reportBounds().
    mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace) => {
      if (isInPlace) return; // ignore hash/pushState navigations
      const pageViews = [flockBrowserView, tloBrowserView, accurintBrowserView, whoosterBrowserView, vigilantBrowserView, icacDataSystemBrowserView, icacCopsBrowserView, gridcopBrowserView, callyoBrowserView, outlookBrowserView, leadsOnlineBrowserView, claimSearchBrowserView, osintIndustriesBrowserView, idiCoreBrowserView, p2pScanBrowserView]
        .concat(customToolViews());
      for (const bv of pageViews) {
        if (!bv) continue;
        try { mainWindow.removeBrowserView(bv); } catch (_) {}
        bv.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      }
      flockViewVisible = false;
      tloViewVisible = false;
      accurintViewVisible = false;
      whoosterViewVisible = false;
      vigilantViewVisible = false;
      icacDataSystemViewVisible = false;
      icacCopsViewVisible = false;
      gridcopViewVisible = false;
      callyoViewVisible = false;
      outlookViewVisible = false;
      leadsOnlineViewVisible = false;
      claimSearchViewVisible = false;
      osintIndustriesViewVisible = false;
      idiCoreViewVisible = false;
      p2pScanViewVisible = false;
    });

    // When the renderer page finishes loading, ask it to report media bounds
    mainWindow.webContents.on('did-finish-load', () => {
      mainWindow.webContents.send('request-media-bounds');
    });

    // Boss key: Ctrl+Alt+M toggles media player
    globalShortcut.register('CommandOrControl+Alt+M', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('toggle-media-player');
      }
    });
  } catch (err) {
    console.error('Failed to start:', err);
    app.quit();
  }

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', function () {
  if (server) {
    server.close();
  }
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  // Final audit entry — uptime + reason. Synchronous append, so it lands
  // before the process exits.
  try {
    if (audit) {
      audit.write(AUDIT_EVENTS.APP_EXIT, {
        uptime_sec: Math.round(process.uptime())
      });
    }
  } catch (_) { /* ignore — never block quit on logging */ }

  if (server) {
    server.close();
  }
  if (apertureProcess) {
    apertureProcess.kill();
  }
});

// --- Migrate the userData directory contents to a new location ---
// mode: 'copy' | 'move' | 'leave'
// Copies the live userData tree (localStorage/leveldb, security vault,
// case snapshots, etc.) so the user keeps their license & settings.
// LevelDB files may be locked while Electron runs — we skip locked
// files rather than failing; the user is told to restart promptly.
ipcMain.handle('migrate-userdata', async (event, { toPath, mode } = {}) => {
  try {
    if (isPortable) return { success: false, error: 'Cannot migrate in portable mode' };
    if (!toPath) return { success: false, error: 'Missing destination' };
    if (mode === 'leave') return { success: true, migrated: 0, mode: 'leave' };
    if (mode !== 'copy' && mode !== 'move') return { success: false, error: 'Invalid mode' };

    const fromPath = app.getPath('userData');
    if (!fs.existsSync(fromPath)) return { success: true, migrated: 0, note: 'source missing' };
    if (path.resolve(fromPath) === path.resolve(toPath)) {
      return { success: true, migrated: 0, note: 'same path' };
    }

    fs.mkdirSync(toPath, { recursive: true });
    const entries = fs.readdirSync(fromPath, { withFileTypes: true });
    const total = entries.length;
    let migrated = 0;
    const errors = [];

    const sender = event && event.sender;
    const sendProgress = (payload) => {
      try {
        if (sender && !sender.isDestroyed()) sender.send('migrate-userdata-progress', payload);
      } catch (_) { /* ignore */ }
    };

    sendProgress({ phase: 'start', total, mode });

    for (let i = 0; i < entries.length; i++) {
      const ent = entries[i];
      const src = path.join(fromPath, ent.name);
      const dst = path.join(toPath, ent.name);

      sendProgress({ phase: 'copy', current: i, total, name: ent.name, mode });

      try {
        if (fs.existsSync(dst)) {
          // Overwrite for userData migration — we WANT new userData to look
          // exactly like the old one. cpSync supports force via { force: true }.
          await fs.promises.rm(dst, { recursive: true, force: true });
        }
        await fs.promises.cp(src, dst, { recursive: true, errorOnExist: false });
        migrated++;
        if (mode === 'move') {
          sendProgress({ phase: 'delete', current: i + 1, total, name: ent.name, mode });
          await fs.promises.rm(src, { recursive: true, force: true });
        }
        sendProgress({ phase: 'item-done', current: i + 1, total, name: ent.name, mode });
      } catch (err) {
        // LevelDB / IndexedDB locked files end up here — non-fatal
        errors.push(`${ent.name}: ${err.message}`);
        sendProgress({ phase: 'error', current: i + 1, total, name: ent.name, error: err.message, mode });
      }
    }

    sendProgress({ phase: 'done', total, migrated, errors: errors.length });
    return { success: true, migrated, errors, mode };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// --- Storage paths for Settings page ---
// ─────────────────────────────────────────────────────────────────────
// Install marker — distinguishes "new install" from "storage not ready"
// ─────────────────────────────────────────────────────────────────────
// The registration blob is encrypted with the OS keystore (DPAPI on
// Windows) via safeStorage when available, so this file is no more
// readable than the user's own profile. Falls back to plaintext only if
// the OS keystore is unavailable, which matches the existing localStorage
// exposure anyway.
function _readInstallMarker() {
  try {
    if (!fs.existsSync(INSTALL_MARKER_FILE)) return null;
    const parsed = JSON.parse(fs.readFileSync(INSTALL_MARKER_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.enc && typeof parsed.registration === 'string') {
      try {
        const { safeStorage } = electron;
        if (safeStorage && safeStorage.isEncryptionAvailable()) {
          parsed.registration = JSON.parse(
            safeStorage.decryptString(Buffer.from(parsed.registration, 'base64'))
          );
        } else {
          parsed.registration = null;
          parsed.registrationLocked = true;
        }
      } catch (_) {
        parsed.registration = null;
        parsed.registrationLocked = true;
      }
    }
    return parsed;
  } catch (e) {
    console.warn('install marker unreadable:', e.message);
    return null;
  }
}

function _writeInstallMarker(next) {
  try {
    // The marker is not always in STORAGE_CONFIG_DIR — portable installs
    // keep it beside their own userData. Create whichever folder it needs.
    const markerDir = path.dirname(INSTALL_MARKER_FILE);
    if (!fs.existsSync(markerDir)) fs.mkdirSync(markerDir, { recursive: true });
    const out = { ...next, _v: 1, updatedAt: new Date().toISOString() };
    if (out.registration && typeof out.registration === 'object') {
      try {
        const { safeStorage } = electron;
        if (safeStorage && safeStorage.isEncryptionAvailable()) {
          out.registration = safeStorage
            .encryptString(JSON.stringify(out.registration))
            .toString('base64');
          out.enc = true;
        } else {
          out.enc = false;
        }
      } catch (_) { out.enc = false; }
    }
    _atomicWriteFileSync(INSTALL_MARKER_FILE, JSON.stringify(out, null, 2));
    return true;
  } catch (e) {
    console.error('install marker write failed:', e.message);
    return false;
  }
}

// Returns everything the renderer needs to decide whether an empty
// localStorage is trustworthy.
ipcMain.handle('get-storage-health', async () => {
  const marker = _readInstallMarker();
  return {
    ...storageHealth,
    hasInstallMarker: !!marker,
    marker: marker
      ? {
          firstSeenAt: marker.firstSeenAt || null,
          lastHealthyAt: marker.lastHealthyAt || null,
          lastKnownCaseCount: marker.lastKnownCaseCount || 0,
          registrationLocked: !!marker.registrationLocked,
          hasRegistration: !!(marker.registration && marker.registration.registered_at),
          // Which install wrote this marker. The renderer compares it to
          // storageHealth.userDataPath so a second, independent install is
          // not mistaken for the phantom reset. See modules/storage-guard.js
          userDataPath: marker.userDataPath || null,
        }
      : null,
  };
});

// Renderer asks for the stored registration to self-heal localStorage.
ipcMain.handle('get-install-marker-registration', async () => {
  const marker = _readInstallMarker();
  if (!marker || !marker.registration) return null;
  return marker.registration;
});

// The officer chose Re-register. The marker has to go: if it kept the old
// registration, the next launch would take the empty storage for a lost
// write and put the old details back, a bad API key included. With no
// marker the next launch is a first run and asks them to register.
// A marker written by a different VIPER on this computer is left alone.
function _forgetInstallMarker() {
  const prev = _readInstallMarker();
  if (prev && prev.userDataPath) {
    const norm = (p) => path.resolve(p).toLowerCase();
    if (norm(prev.userDataPath) !== norm(app.getPath('userData'))) return true;
  }
  try {
    fs.rmSync(INSTALL_MARKER_FILE, { force: true });
    return true;
  } catch (e) {
    // Could not delete it (locked). An emptied one still holds nothing to
    // put back.
    console.warn('install marker not removed:', e.message);
    return _writeInstallMarker({ userDataPath: app.getPath('userData') });
  }
}

// Called by the renderer whenever storage is confirmed healthy, and with
// registration: null when the officer deliberately resets it.
ipcMain.handle('update-install-marker', async (_e, payload) => {
  try {
    if (payload && payload.registration === null) {
      return { success: _forgetInstallMarker() };
    }
    const prev = _readInstallMarker() || {};
    const next = {
      ...prev,
      firstSeenAt: prev.firstSeenAt || new Date().toISOString(),
      lastHealthyAt: new Date().toISOString(),
    };
    if (payload && payload.registration && typeof payload.registration === 'object') {
      next.registration = payload.registration;
      delete next.registrationLocked;
    } else if (prev.registration && !prev.registrationLocked) {
      next.registration = prev.registration;
    }
    if (payload && typeof payload.caseCount === 'number') {
      next.lastKnownCaseCount = payload.caseCount;
    }
    next.userDataPath = app.getPath('userData');
    return { success: _writeInstallMarker(next) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('get-storage-paths', async () => {
  return {
    appDir: __dirname,
    casesDir: casesDir,
    userData: app.getPath('userData'),
    isPortable: isPortable
  };
});

// --- Storage override details (for the "Change Location" UI) ---
ipcMain.handle('get-storage-overrides', async () => {
  return {
    casesOverride: casesOverridden ? casesDir : null,
    userDataOverride: userDataOverridden ? app.getPath('userData') : null,
    defaults: {
      casesPath: defaultCasesDir,
      userDataPath: defaultUserDataPath
    },
    isPortable: isPortable,
    configFile: STORAGE_CONFIG_FILE
  };
});

// --- Show a folder picker; returns selected absolute path or null ---
ipcMain.handle('choose-directory', async (_e, { title, defaultPath } = {}) => {
  try {
    const res = await dialog.showOpenDialog(mainWindow || undefined, {
      title: title || 'Choose folder',
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) return { canceled: true };
    return { canceled: false, path: res.filePaths[0] };
  } catch (err) {
    return { canceled: true, error: err.message };
  }
});

// --- Helper: validate that a directory is writable ---
function _canWriteToDir(p) {
  try {
    if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
    const probe = path.join(p, '.viper-write-probe-' + Date.now());
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    return true;
  } catch (_) {
    return false;
  }
}

// --- Helper: if user passed a drive root (e.g. "D:\"), append a sensible
// subfolder so VIPER data isn't dumped at the root.
function _normalizeStorageTarget(rawPath, kind) {
  if (!rawPath || typeof rawPath !== 'string') return rawPath;
  const trimmed = rawPath.trim();
  const isDriveRoot = /^[A-Za-z]:[\\\/]?$/.test(trimmed);
  const isUnixRoot = trimmed === '/';
  if (!isDriveRoot && !isUnixRoot) return trimmed;
  const sub = kind === 'cases' ? 'VIPER Cases' : 'VIPER';
  if (isUnixRoot) return '/' + sub;
  return `${trimmed[0].toUpperCase()}:\\${sub}`;
}

// --- Migrate case folders from one directory to another ---
// mode: 'copy' | 'move' | 'leave'  (leave is a no-op, kept for symmetry)
// Emits 'migrate-cases-progress' events to the calling sender so the UI
// can animate progress (fs.cpSync would block the renderer).
ipcMain.handle('migrate-cases', async (event, { fromPath, toPath, mode } = {}) => {
  try {
    if (!fromPath || !toPath) return { success: false, error: 'Missing paths' };
    if (mode === 'leave') return { success: true, migrated: 0, mode: 'leave' };
    if (mode !== 'copy' && mode !== 'move') return { success: false, error: 'Invalid mode' };

    if (!fs.existsSync(fromPath)) return { success: true, migrated: 0, note: 'source missing' };
    if (path.resolve(fromPath) === path.resolve(toPath)) {
      return { success: true, migrated: 0, note: 'same path' };
    }

    fs.mkdirSync(toPath, { recursive: true });
    const entries = fs.readdirSync(fromPath, { withFileTypes: true });
    const total = entries.length;
    let migrated = 0;
    const errors = [];

    const sender = event && event.sender;
    const sendProgress = (payload) => {
      try {
        if (sender && !sender.isDestroyed()) sender.send('migrate-cases-progress', payload);
      } catch (_) { /* ignore — never block migration on UI events */ }
    };

    sendProgress({ phase: 'start', total, mode });

    for (let i = 0; i < entries.length; i++) {
      const ent = entries[i];
      const src = path.join(fromPath, ent.name);
      const dst = path.join(toPath, ent.name);

      sendProgress({ phase: 'copy', current: i, total, name: ent.name, mode });

      try {
        if (fs.existsSync(dst)) {
          errors.push(`${ent.name}: already exists at destination, skipped`);
          sendProgress({ phase: 'skip', current: i + 1, total, name: ent.name, mode });
          continue;
        }
        // fs.promises.cp uses the libuv threadpool — renderer stays responsive.
        // Cross-drive safe (unlike fs.rename).
        await fs.promises.cp(src, dst, { recursive: true, errorOnExist: false });
        migrated++;
        if (mode === 'move') {
          sendProgress({ phase: 'delete', current: i + 1, total, name: ent.name, mode });
          await fs.promises.rm(src, { recursive: true, force: true });
        }
        sendProgress({ phase: 'item-done', current: i + 1, total, name: ent.name, mode });
      } catch (err) {
        errors.push(`${ent.name}: ${err.message}`);
        sendProgress({ phase: 'error', current: i + 1, total, name: ent.name, error: err.message, mode });
      }
    }

    sendProgress({ phase: 'done', total, migrated, errors: errors.length });
    return { success: errors.length === 0, migrated, errors, mode };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// --- Set Case Files directory override ---
// Writes config, reassigns runtime casesDir so subsequent IPC calls use it.
// Migration of existing cases is done by a separate migrate-cases call BEFORE this.
ipcMain.handle('set-cases-path', async (_e, newPath) => {
  if (isPortable) return { success: false, error: 'Cannot override in portable mode' };
  if (!newPath || typeof newPath !== 'string') return { success: false, error: 'Invalid path' };
  newPath = _normalizeStorageTarget(newPath, 'cases');
  if (!_canWriteToDir(newPath)) return { success: false, error: 'Path is not writable' };
  const cfg = _readStorageOverrides();
  cfg.casesPath = newPath;
  if (!_writeStorageOverrides(cfg)) return { success: false, error: 'Failed to save config' };
  casesDir = newPath;
  casesOverridden = true;
  _unhideCasesDir();
  return { success: true, newPath, restartRequired: false };
});

// --- Set userData override (requires restart) ---
ipcMain.handle('set-userdata-path', async (_e, newPath) => {
  if (isPortable) return { success: false, error: 'Cannot override in portable mode' };
  if (!newPath || typeof newPath !== 'string') return { success: false, error: 'Invalid path' };
  newPath = _normalizeStorageTarget(newPath, 'userData');
  if (!_canWriteToDir(newPath)) return { success: false, error: 'Path is not writable' };
  const cfg = _readStorageOverrides();
  cfg.userDataPath = newPath;
  if (!_writeStorageOverrides(cfg)) return { success: false, error: 'Failed to save config' };
  return { success: true, newPath, restartRequired: true };
});

// --- Reset an override back to the default ---
// which: 'cases' | 'userData'
ipcMain.handle('reset-storage-path', async (_e, which) => {
  if (isPortable) return { success: false, error: 'Cannot override in portable mode' };
  const cfg = _readStorageOverrides();
  let restartRequired = false;
  if (which === 'cases') {
    delete cfg.casesPath;
    if (!_writeStorageOverrides(cfg)) return { success: false, error: 'Failed to save config' };
    casesDir = defaultCasesDir;
    if (!fs.existsSync(casesDir)) fs.mkdirSync(casesDir, { recursive: true });
    casesOverridden = false;
    _unhideCasesDir();
    return { success: true, newPath: casesDir, restartRequired: false };
  } else if (which === 'userData') {
    delete cfg.userDataPath;
    if (!_writeStorageOverrides(cfg)) return { success: false, error: 'Failed to save config' };
    restartRequired = userDataOverridden;
    return { success: true, newPath: defaultUserDataPath, restartRequired };
  }
  return { success: false, error: 'Unknown target' };
});

// --- Restart the app (used after userData change) ---
ipcMain.handle('restart-app', async () => {
  app.relaunch();
  app.exit(0);
});

// --- Create case folder on disk ---
ipcMain.handle('create-case-folder', async (_e, caseNumber) => {
  if (!caseNumber || typeof caseNumber !== 'string') return { success: false, error: 'Invalid case number' };
  const caseDir = path.join(casesDir, caseNumber);
  try {
    fs.mkdirSync(caseDir, { recursive: true });
    return { success: true, path: caseDir };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// --- Check if case folder exists on disk ---
ipcMain.handle('case-folder-exists', async (_e, caseNumber) => {
  if (!caseNumber || typeof caseNumber !== 'string') return false;
  return fs.existsSync(path.join(casesDir, caseNumber));
});

// --- Save text file into case subfolder ---
ipcMain.handle('save-case-text-file', async (_e, { caseNumber, subfolder, fileName, content }) => {
  if (!caseNumber || !fileName) return { success: false, error: 'Missing params' };
  try {
    const dir = subfolder
      ? path.join(casesDir, caseNumber, subfolder)
      : path.join(casesDir, caseNumber);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, fileName);
    // Encrypt if security is enabled
    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(filePath, security.encryptBuffer(Buffer.from(content, 'utf8')));
    } else {
      fs.writeFileSync(filePath, content, 'utf8');
    }
    return { success: true, path: filePath };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// --- Delete case folder (entire case directory on disk) ---
ipcMain.handle('delete-case-folder', async (_e, caseNumber) => {
  if (!caseNumber || typeof caseNumber !== 'string') return { success: false, error: 'Invalid case number' };
  const caseDir = path.join(casesDir, caseNumber);
  if (!fs.existsSync(caseDir)) return { success: true };
  try {
    fs.rmSync(caseDir, { recursive: true, force: true });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// --- Rename a case folder on disk (case number changed) ---
// The whole on-disk layout is keyed by case number — cases/{caseNumber}/
// holds Evidence, Warrants/Production, Notes attachments, CDR dumps and
// the .case-snapshot.json. Every one of the ~60 path.join(casesDir, ...)
// call sites below resolves through the CURRENT number, so if an officer
// corrects a typo in the case number and the folder does not follow, all
// of that becomes unreachable AND the stale snapshot gets resurrected on
// the next launch as a second, duplicate case.
//
// Refuses rather than merges: if something already occupies the target
// name we stop and say so. Quietly pouring one case's evidence into
// another case's folder is not a recoverable mistake.
ipcMain.handle('rename-case-folder', async (_e, payload) => {
  const from = _safeCaseNumber(payload && payload.from);
  const to = _safeCaseNumber(payload && payload.to);
  if (!from || !to) return { success: false, error: 'Invalid case number', code: 'INVALID' };
  if (from === to) return { success: true, moved: false };

  const src = path.join(casesDir, from);
  const dest = path.join(casesDir, to);

  try {
    if (!fs.existsSync(src)) {
      // Nothing on disk under the old number — the rename is a no-op as
      // far as files go. Not an error; a case can exist with no folder.
      return { success: true, moved: false };
    }
    if (fs.existsSync(dest)) {
      // An empty folder is almost certainly one create-case-folder made
      // a moment ago for the new number. Anything else is another case.
      let empty = false;
      try { empty = fs.readdirSync(dest).length === 0; } catch (_) { empty = false; }
      if (!empty) {
        return {
          success: false,
          code: 'TARGET_EXISTS',
          error: 'A folder already exists for case number "' + to + '".'
        };
      }
      fs.rmdirSync(dest);
    }
    fs.renameSync(src, dest);
    return { success: true, moved: true, path: dest };
  } catch (err) {
    // EBUSY/EPERM here normally means a file inside the case folder is
    // open somewhere else (a PDF in a viewer, an export in progress).
    return { success: false, code: err.code || 'ERROR', error: err.message };
  }
});

// --- Delete only evidence files for a case ---
ipcMain.handle('delete-case-evidence', async (_e, caseNumber) => {
  if (!caseNumber || typeof caseNumber !== 'string') return { success: false, error: 'Invalid case number' };
  const evidenceDir = path.join(casesDir, caseNumber, 'Evidence');
  if (!fs.existsSync(evidenceDir)) return { success: true, message: 'No evidence folder found' };
  try {
    fs.rmSync(evidenceDir, { recursive: true, force: true });
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── Per-case auto-snapshot to disk (data-loss recovery, v2.8.4+) ────
// Writes cases/{caseNumber}/.case-snapshot.json on every module change.
// The renderer-side case-snapshot.js builds the JSON in the same shape
// as a .vcase export and calls these handlers debounced ~800ms after
// any tracked localStorage write. Encryption follows the same Field
// Security pattern as warrants/evidence — encrypted iff security is on.
const SNAPSHOT_FILENAME = '.case-snapshot.json';

function _safeCaseNumber(s) {
  // Disallow path traversal — case numbers are user-typed strings
  if (!s || typeof s !== 'string') return null;
  if (s.indexOf('..') !== -1 || s.indexOf('/') !== -1 || s.indexOf('\\') !== -1) return null;
  return s;
}

ipcMain.handle('save-case-snapshot', async (_e, payload) => {
  try {
    const data = payload && payload.data;
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber || typeof data !== 'string') {
      return { success: false, error: 'Invalid params' };
    }
    const caseDir = path.join(casesDir, caseNumber);
    fs.mkdirSync(caseDir, { recursive: true });
    const filePath = path.join(caseDir, SNAPSHOT_FILENAME);

    const buf = Buffer.from(data, 'utf8');
    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(filePath, security.encryptBuffer(buf));
    } else {
      fs.writeFileSync(filePath, buf);
    }
    return { success: true, path: filePath, size: buf.length };
  } catch (err) {
    console.error('save-case-snapshot failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('load-case-snapshot', async (_e, caseNumber) => {
  try {
    const safe = _safeCaseNumber(caseNumber);
    if (!safe) return null;
    const filePath = path.join(casesDir, safe, SNAPSHOT_FILENAME);
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath);
    let buf = raw;
    if (security && security.isUnlocked() && security.isEncryptedBuffer && security.isEncryptedBuffer(raw)) {
      buf = security.decryptBuffer(raw);
    }
    return buf.toString('utf8');
  } catch (err) {
    console.error('load-case-snapshot failed:', err);
    return null;
  }
});

ipcMain.handle('list-case-snapshots', async () => {
  try {
    if (!fs.existsSync(casesDir)) return [];
    const entries = fs.readdirSync(casesDir, { withFileTypes: true });
    const result = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const snapPath = path.join(casesDir, ent.name, SNAPSHOT_FILENAME);
      if (!fs.existsSync(snapPath)) continue;
      try {
        const stat = fs.statSync(snapPath);
        result.push({
          caseNumber: ent.name,
          mtime: stat.mtimeMs,
          size: stat.size
        });
      } catch (e) { /* skip unreadable */ }
    }
    result.sort((a, b) => b.mtime - a.mtime); // newest first
    return result;
  } catch (err) {
    console.error('list-case-snapshots failed:', err);
    return [];
  }
});

ipcMain.handle('delete-case-snapshot', async (_e, caseNumber) => {
  try {
    const safe = _safeCaseNumber(caseNumber);
    if (!safe) return { success: false, error: 'Invalid case number' };
    const filePath = path.join(casesDir, safe, SNAPSHOT_FILENAME);
    if (!fs.existsSync(filePath)) return { success: true, alreadyGone: true };
    fs.unlinkSync(filePath);
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ── Note attachments (cases/{caseNumber}/Notes/) ─────────────────────
// Notes module persists pasted PDFs, images, and other files to disk
// (out of localStorage — which has a ~5–10MB quota). Files are written
// under Field Security encryption when security is enabled+unlocked,
// matching the pattern used by snapshots, warrants, and evidence.
// The save-da-export ZIP automatically walks this directory and includes
// every attachment in the bundle delivered to the DA.
function _sanitizeAttachmentName(name) {
  if (!name || typeof name !== 'string') return null;
  // Strip path components — only keep the basename.
  let base = name.replace(/[\\/]/g, '_').trim();
  // Forbid the obvious traversal/control characters and Windows reserved chars
  base = base.replace(/[\x00-\x1f<>:"|?*]/g, '_');
  if (base === '.' || base === '..' || !base) return null;
  // Cap length so the eventual archive path stays under MAX_PATH on Windows
  if (base.length > 200) {
    const ext = path.extname(base);
    const stem = base.slice(0, base.length - ext.length);
    base = stem.slice(0, 200 - ext.length) + ext;
  }
  return base;
}

ipcMain.handle('note-save-attachment', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const rawName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!rawName) return { success: false, error: 'Invalid file name' };
    if (!payload || typeof payload.dataBase64 !== 'string' || !payload.dataBase64.length) {
      return { success: false, error: 'No file data provided' };
    }

    const buf = Buffer.from(payload.dataBase64, 'base64');
    const notesDir = path.join(casesDir, caseNumber, 'Notes');
    fs.mkdirSync(notesDir, { recursive: true });

    // Collision handling: if a file with the same name already exists,
    // append a short numeric suffix until we find a free slot. The renderer
    // gets back the final saved name so its note JSON can reference it.
    //
    // The name is claimed by the WRITE: 'wx' fails with EEXIST instead of
    // overwriting, so the check and the write are one step. Probing with
    // existsSync first leaves a window in which a second attachment picks
    // the same name and silently replaces the first one on disk while both
    // notes still claim to have it.
    const bytes = (security && security.isEnabled() && security.isUnlocked())
      ? security.encryptBuffer(buf)
      : buf;
    const ext = path.extname(rawName);
    const stem = rawName.slice(0, rawName.length - ext.length);
    let finalName = rawName;
    for (let n = 1; ; n++) {
      try {
        fs.writeFileSync(path.join(notesDir, finalName), bytes, { flag: 'wx' });
        break;
      } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
        if (n > 999) return { success: false, error: 'Too many collisions' };
        finalName = `${stem} (${n})${ext}`;
      }
    }
    return { success: true, fileName: finalName, size: buf.length };
  } catch (err) {
    console.error('note-save-attachment failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('note-read-attachment', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const fileName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!fileName) return { success: false, error: 'Invalid file name' };
    const filePath = path.join(casesDir, caseNumber, 'Notes', fileName);
    if (!fs.existsSync(filePath)) return { success: false, error: 'File not found' };

    let raw = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer && security.isEncryptedBuffer(raw)) {
      raw = security.decryptBuffer(raw);
    } else if (security && security.isEnabled() && !security.isUnlocked()) {
      // Heuristic: if file starts with VIPENC magic but security is locked,
      // we can't read it. Return a clear error so renderer can show a hint.
      if (raw.length >= 6 && raw[0] === 0x56 && raw[1] === 0x49 && raw[2] === 0x50
          && raw[3] === 0x45 && raw[4] === 0x4E && raw[5] === 0x43) {
        return { success: false, error: 'File is encrypted; unlock Field Security to open.' };
      }
    }
    return { success: true, dataBase64: raw.toString('base64'), size: raw.length };
  } catch (err) {
    console.error('note-read-attachment failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('note-delete-attachment', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const fileName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!fileName) return { success: false, error: 'Invalid file name' };
    const filePath = path.join(casesDir, caseNumber, 'Notes', fileName);
    if (!fs.existsSync(filePath)) return { success: true, alreadyGone: true };
    fs.unlinkSync(filePath);
    return { success: true };
  } catch (err) {
    console.error('note-delete-attachment failed:', err);
    return { success: false, error: err.message };
  }
});

// ── Generic case attachments (cases/{caseNumber}/<subdir>/) ──────────
// Same contract as the note handlers above, but the destination folder is
// chosen by the caller from a fixed allow-list. Added because the Consent
// Search and Vehicles modules were base64-ing whole PDFs and photos into
// localStorage, which is a ~5MB quota for the WHOLE app — one consent form
// could fill it, and every subsequent save in every module then failed.
//
// The allow-list is the security boundary: `subdir` reaches the filesystem,
// so it is matched against known-good literals rather than sanitised. A
// sanitiser can be argued with; a lookup table cannot.
const CASE_ATTACHMENT_DIRS = Object.freeze({
  notes:          'Notes',
  consentSearch:  'Consent Searches',
  vehicles:       'Vehicles',
  photos:         'Photos',
  // Original RMS report PDFs, copied in at import (case-source-keep below).
  // Same folder the old RMS text dump used.
  rmsReports:     'RMS_Reports',
  // Originals of other imports, kept the same way (case-source-keep):
  // CyberTip report PDF / ICAC ZIP as received, carrier CDR files and
  // .ampcase bundles, Aperture mailboxes and single e-mails.
  cyberTips:      'CyberTips',
  cdrSources:     'CDR/Original Files',
  emailSources:   'Email Sources',
  // Pictures in the case report (modules/reports/report-store.js); the
  // report text keeps only a reference to each.
  reports:        'Reports'
});

function _caseAttachmentDir(caseNumber, kind) {
  const sub = CASE_ATTACHMENT_DIRS[kind];
  if (!sub) return null;
  return path.join(casesDir, caseNumber, sub);
}

ipcMain.handle('case-attachment-save', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const dir = _caseAttachmentDir(caseNumber, payload && payload.kind);
    if (!dir) return { success: false, error: 'Unknown attachment kind' };
    const rawName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!rawName) return { success: false, error: 'Invalid file name' };
    if (!payload || typeof payload.dataBase64 !== 'string' || !payload.dataBase64.length) {
      return { success: false, error: 'No file data provided' };
    }

    const buf = Buffer.from(payload.dataBase64, 'base64');
    fs.mkdirSync(dir, { recursive: true });

    // Encrypt under Field Security when it is on and unlocked, matching
    // note attachments and evidence. A locked vault must not silently
    // write plaintext, so refuse instead.
    if (security && security.isEnabled() && !security.isUnlocked()) {
      return { success: false, error: 'Field Security is locked — unlock it before attaching files.' };
    }
    const bytes = (security && security.isEnabled() && security.isUnlocked())
      ? security.encryptBuffer(buf)
      : buf;

    // The name is claimed by the WRITE ('wx' fails with EEXIST rather than
    // overwriting), so the check and the write are one step and two records
    // can never quietly share a file.
    const ext = path.extname(rawName);
    const stem = rawName.slice(0, rawName.length - ext.length);
    let finalName = rawName;
    for (let n = 1; ; n++) {
      try {
        fs.writeFileSync(path.join(dir, finalName), bytes, { flag: 'wx' });
        break;
      } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
        if (n > 999) return { success: false, error: 'Too many collisions' };
        finalName = `${stem} (${n})${ext}`;
      }
    }
    return { success: true, fileName: finalName, size: buf.length };
  } catch (err) {
    console.error('case-attachment-save failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('case-attachment-read', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const dir = _caseAttachmentDir(caseNumber, payload && payload.kind);
    if (!dir) return { success: false, error: 'Unknown attachment kind' };
    const fileName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!fileName) return { success: false, error: 'Invalid file name' };
    const filePath = path.join(dir, fileName);
    if (!fs.existsSync(filePath)) return { success: false, error: 'File not found' };

    let raw = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer && security.isEncryptedBuffer(raw)) {
      raw = security.decryptBuffer(raw);
    } else if (security && security.isEnabled() && !security.isUnlocked()) {
      if (raw.length >= 6 && raw[0] === 0x56 && raw[1] === 0x49 && raw[2] === 0x50
          && raw[3] === 0x45 && raw[4] === 0x4E && raw[5] === 0x43) {
        return { success: false, error: 'File is encrypted; unlock Field Security to open.' };
      }
    }
    return { success: true, dataBase64: raw.toString('base64'), size: raw.length };
  } catch (err) {
    console.error('case-attachment-read failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('case-attachment-delete', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const dir = _caseAttachmentDir(caseNumber, payload && payload.kind);
    if (!dir) return { success: false, error: 'Unknown attachment kind' };
    const fileName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!fileName) return { success: false, error: 'Invalid file name' };
    const filePath = path.join(dir, fileName);
    if (!fs.existsSync(filePath)) return { success: true, alreadyGone: true };
    fs.unlinkSync(filePath);
    return { success: true };
  } catch (err) {
    console.error('case-attachment-delete failed:', err);
    return { success: false, error: err.message };
  }
});

// ── Imported source files (an RMS report PDF, …) kept with the case ──
// Importers parsed a file and forgot it; the original now gets copied into
// the case folder (allow-listed kind → folder, original name, " (n)" on a
// clash, same file twice = one copy, encrypted under Field Security). See
// modules/_shared/case-source-store.js. Read back with case-attachment-read.
const _caseSourceStore = require('./modules/_shared/case-source-store.js').create({
  fs, path,
  getCasesDir: () => casesDir,
  getSecurity: () => security,
  safeCaseNumber: _safeCaseNumber,
  sanitizeName: _sanitizeAttachmentName,
  dirs: CASE_ATTACHMENT_DIRS
});
ipcMain.handle('case-source-keep', async (_e, payload) => _caseSourceStore.keep(payload));

// ── Case record photos/documents (cases/{caseNumber}/Attachments/) ───
// The disk half of modules/_shared/case-blobs.js, which keeps suspect /
// victim / witness / property photos, DMV printouts and attached PDFs out
// of localStorage (one fixed-size area for the whole app — it filled up
// and every save in every tab started failing). SYNCHRONOUS on purpose:
// it sits underneath localStorage.getItem/setItem. The store never throws
// and derives every path itself; see case-blob-store.js.
const _caseBlobStore = require('./modules/_shared/case-blob-store.js').create({
  fs, path,
  getCasesDir: () => casesDir,
  getSecurity: () => security,
  safeCaseNumber: _safeCaseNumber
});
ipcMain.on('case-blob-put-sync', (e, payload) => {
  let res;
  try { res = _caseBlobStore.put(payload); }
  catch (err) { res = { ok: false, code: 'ERROR', error: err && err.message }; }
  e.returnValue = res;
});
ipcMain.on('case-blob-read-sync', (e, payload) => {
  let res;
  try { res = _caseBlobStore.read(payload); }
  catch (err) { res = { ok: false, code: 'ERROR', error: err && err.message }; }
  e.returnValue = res;
});

// ── Area Canvas media (cases/{caseNumber}/Canvas Media/) ─────────────
// Photos, video and audio captured against a single canvass entry. Same
// contract as note attachments: the renderer hands over base64, we write
// the bytes to disk under Field Security when it is enabled+unlocked,
// and the entry's JSON in localStorage keeps only the file NAME.
//
// This has to be on disk. localStorage is a ~5MB quota and one minute of
// 720p video is around 11MB, so a single canvass entry would blow it and
// take the rest of the case record with it.
const CANVAS_MEDIA_DIR = 'Canvas Media';

// Field Work media (cases/{caseNumber}/Field Work Media/). Same contract,
// its own folder. Field Work is one investigator's own log and Area Canvas
// is a crew's shared sweep; sharing a folder would mean one module's delete
// could take the other's files, and a detective would find out by missing
// evidence rather than by an error.
const FIELD_WORK_MEDIA_DIR = 'Field Work Media';

/**
 * Write one case media file, applying Field Security and claiming the
 * name atomically. Shared by the in-app capture paths and the relay imports
 * of both Area Canvas and Field Work.
 *
 * Collision handling suffixes until a name is free, like note attachments,
 * but the name is claimed by the WRITE itself: 'wx' fails with EEXIST
 * rather than overwriting, so checking and writing are one step. A separate
 * existsSync probe leaves a window in which a second save picks the same
 * name and silently destroys the first officer's photo — evidence loss with
 * no error anywhere.
 */
function _writeCaseMediaFile(caseNumber, subdir, rawName, buf) {
  const dir = path.join(casesDir, caseNumber, subdir);
  fs.mkdirSync(dir, { recursive: true });

  const bytes = (security && security.isEnabled() && security.isUnlocked())
    ? security.encryptBuffer(buf)
    : buf;
  const ext = path.extname(rawName);
  const stem = rawName.slice(0, rawName.length - ext.length);
  let finalName = rawName;
  for (let n = 1; ; n++) {
    try {
      fs.writeFileSync(path.join(dir, finalName), bytes, { flag: 'wx' });
      break;
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      if (n > 999) throw new Error('Too many collisions');
      finalName = `${stem} (${n})${ext}`;
    }
  }
  return { fileName: finalName, size: buf.length };
}

function _writeCanvasMediaFile(caseNumber, rawName, buf) {
  return _writeCaseMediaFile(caseNumber, CANVAS_MEDIA_DIR, rawName, buf);
}

function _writeFieldWorkMediaFile(caseNumber, rawName, buf) {
  return _writeCaseMediaFile(caseNumber, FIELD_WORK_MEDIA_DIR, rawName, buf);
}

/**
 * Read one media file back out of a case folder, decrypting under Field
 * Security when it is unlocked. Shared by Area Canvas and Field Work.
 *
 * A locked vault refuses with a sentence the officer can act on rather than
 * handing back ciphertext that would render as a broken image.
 */
function _readCaseMediaFile(caseNumber, subdir, fileName) {
  const filePath = path.join(casesDir, caseNumber, subdir, fileName);
  if (!fs.existsSync(filePath)) return { success: false, error: 'File not found', missing: true };

  let raw = fs.readFileSync(filePath);
  if (security && security.isUnlocked() && security.isEncryptedBuffer && security.isEncryptedBuffer(raw)) {
    raw = security.decryptBuffer(raw);
  } else if (security && security.isEnabled() && !security.isUnlocked()) {
    if (raw.length >= 6 && raw[0] === 0x56 && raw[1] === 0x49 && raw[2] === 0x50
        && raw[3] === 0x45 && raw[4] === 0x4E && raw[5] === 0x43) {
      return { success: false, error: 'File is encrypted; unlock Field Security to view.' };
    }
  }
  return { success: true, dataBase64: raw.toString('base64'), size: raw.length };
}

/**
 * Delete media files out of a case folder. Shared by Area Canvas and Field
 * Work. A locked or missing file is reported, never allowed to abort the
 * rest of the cleanup — a half-finished delete leaves the entry disagreeing
 * with the disk.
 */
function _deleteCaseMediaFiles(caseNumber, subdir, names) {
  const dir = path.join(casesDir, caseNumber, subdir);
  let removed = 0;
  const failed = [];
  for (const n of names) {
    const fileName = _sanitizeAttachmentName(n);
    if (!fileName) continue;
    const filePath = path.join(dir, fileName);
    try {
      if (fs.existsSync(filePath)) { fs.unlinkSync(filePath); removed++; }
    } catch (e) {
      failed.push(fileName);
    }
  }
  return { success: true, removed, failed };
}

/**
 * Copy selected case media into the case's Evidence folder.
 *
 * A COPY, not a move. A canvass entry or a field work entry is itself a
 * record — what an officer saw and was shown at that door, or what they
 * logged from a surveillance position — and lifting its photos out to build
 * an evidence item would rewrite that record after the fact. The Evidence
 * copy is the court copy; the source entry keeps its own and is marked
 * preserved.
 *
 * Bytes are decrypted out of the source folder and re-encrypted into
 * Evidence, so the copy obeys whatever Field Security is doing NOW rather
 * than inheriting the state the source file happened to be written under.
 *
 * Shared by Area Canvas and Field Work. One implementation on purpose: two
 * copies of this would eventually disagree about whether a locked vault
 * refuses, and the way anyone would find out is ciphertext filed as evidence.
 */
function _caseMediaToEvidence(subdir, payload) {
  const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
  if (!caseNumber) return { success: false, error: 'Invalid case number' };

  const evidenceTag = String((payload && payload.evidenceTag) || '')
    .replace(/[^a-zA-Z0-9 _.-]/g, '_').trim();
  if (!evidenceTag) return { success: false, error: 'Invalid evidence tag' };

  const names = Array.isArray(payload && payload.fileNames) ? payload.fileNames : [];
  if (!names.length) return { success: false, error: 'Nothing selected' };

  const srcDir = path.join(casesDir, caseNumber, subdir);
  const destDir = path.join(casesDir, caseNumber, 'Evidence', evidenceTag);
  fs.mkdirSync(destDir, { recursive: true });

  const locked = !!(security && security.isEnabled() && !security.isUnlocked());
  const files = [];
  const failed = [];

  for (const rawName of names) {
    const fileName = _sanitizeAttachmentName(rawName);
    if (!fileName) { failed.push({ fileName: String(rawName || ''), error: 'Invalid file name' }); continue; }
    try {
      const srcPath = path.join(srcDir, fileName);
      if (!fs.existsSync(srcPath)) throw new Error('File not found in the case folder');

      let buf = fs.readFileSync(srcPath);
      if (security && security.isEncryptedBuffer && security.isEncryptedBuffer(buf)) {
        if (locked) throw new Error('File is encrypted; unlock Field Security first.');
        buf = security.decryptBuffer(buf);
      }
      const plainSize = buf.length;
      const out = (security && security.isEnabled() && security.isUnlocked())
        ? security.encryptBuffer(buf)
        : buf;

      // Claim the name with the write itself — a check-then-write window
      // is how one officer's photo silently overwrites another's.
      const ext = path.extname(fileName);
      const stem = fileName.slice(0, fileName.length - ext.length);
      let finalName = fileName;
      for (let n = 1; ; n++) {
        try {
          fs.writeFileSync(path.join(destDir, finalName), out, { flag: 'wx' });
          break;
        } catch (err) {
          if (!err || err.code !== 'EEXIST') throw err;
          if (n > 999) throw new Error('Too many collisions');
          finalName = `${stem} (${n})${ext}`;
        }
      }
      files.push({ name: finalName, path: path.join(destDir, finalName), size: plainSize });
    } catch (err) {
      failed.push({ fileName, error: err.message });
    }
  }

  return { success: true, files, failed, folder: destDir };
}

ipcMain.handle('canvas-save-media', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const rawName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!rawName) return { success: false, error: 'Invalid file name' };
    if (!payload || typeof payload.dataBase64 !== 'string' || !payload.dataBase64.length) {
      return { success: false, error: 'No file data provided' };
    }

    const written = _writeCanvasMediaFile(caseNumber, rawName, Buffer.from(payload.dataBase64, 'base64'));
    return { success: true, fileName: written.fileName, size: written.size };
  } catch (err) {
    console.error('canvas-save-media failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('canvas-read-media', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const fileName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!fileName) return { success: false, error: 'Invalid file name' };
    return _readCaseMediaFile(caseNumber, CANVAS_MEDIA_DIR, fileName);
  } catch (err) {
    console.error('canvas-read-media failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('canvas-delete-media', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const names = Array.isArray(payload && payload.fileNames)
      ? payload.fileNames
      : [payload && payload.fileName];
    return _deleteCaseMediaFiles(caseNumber, CANVAS_MEDIA_DIR, names);
  } catch (err) {
    console.error('canvas-delete-media failed:', err);
    return { success: false, error: err.message };
  }
});

// ── Field Work media (cases/{caseNumber}/Field Work Media/) ──────────
// Identical contract to the canvass handlers above, pointed at the Field
// Work folder. Both go through the same shared helpers so a change to how
// Field Security is applied cannot reach one module and miss the other.

ipcMain.handle('fieldwork-save-media', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const rawName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!rawName) return { success: false, error: 'Invalid file name' };
    if (!payload || typeof payload.dataBase64 !== 'string' || !payload.dataBase64.length) {
      return { success: false, error: 'No file data provided' };
    }
    const written = _writeFieldWorkMediaFile(caseNumber, rawName, Buffer.from(payload.dataBase64, 'base64'));
    return { success: true, fileName: written.fileName, size: written.size };
  } catch (err) {
    console.error('fieldwork-save-media failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('fieldwork-read-media', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const fileName = _sanitizeAttachmentName(payload && payload.fileName);
    if (!fileName) return { success: false, error: 'Invalid file name' };
    return _readCaseMediaFile(caseNumber, FIELD_WORK_MEDIA_DIR, fileName);
  } catch (err) {
    console.error('fieldwork-read-media failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('fieldwork-delete-media', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const names = Array.isArray(payload && payload.fileNames)
      ? payload.fileNames
      : [payload && payload.fileName];
    return _deleteCaseMediaFiles(caseNumber, FIELD_WORK_MEDIA_DIR, names);
  } catch (err) {
    console.error('fieldwork-delete-media failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('fieldwork-media-to-evidence', async (_e, payload) => {
  try {
    return _caseMediaToEvidence(FIELD_WORK_MEDIA_DIR, payload);
  } catch (err) {
    console.error('fieldwork-media-to-evidence failed:', err);
    return { success: false, error: err.message };
  }
});

/**
 * Copy selected canvass media into the case's Evidence folder.
 *
 * A COPY, not a move. The canvass entry is itself a record — what an officer
 * saw and was shown at that door — and lifting its photos out to build an
 * evidence item would rewrite that record after the fact. The Evidence copy
 * is the court copy; the canvass entry keeps its own and is marked preserved.
 *
 * The work is done by _caseMediaToEvidence, shared with Field Work, so both
 * modules decrypt, re-encrypt and claim names identically.
 */
ipcMain.handle('canvas-media-to-evidence', async (_e, payload) => {
  try {
    return _caseMediaToEvidence(CANVAS_MEDIA_DIR, payload);
  } catch (err) {
    console.error('canvas-media-to-evidence failed:', err);
    return { success: false, error: err.message };
  }
});

// Merge PDF attachments into the Notes-export PDF and save via dialog.
// Renderer builds the cover/notes section with jsPDF, hands us the
// base PDF as base64 + the names of PDF attachments to append.
// We read each PDF from cases/{caseNumber}/Notes/, decrypt if needed,
// copy pages with pdf-lib, then prompt save location.
ipcMain.handle('notes-export-merge-attachments', async (_e, payload) => {
  try {
    const caseNumber = _safeCaseNumber(payload && payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const basePdfBase64 = payload && payload.basePdfBase64;
    if (!basePdfBase64 || typeof basePdfBase64 !== 'string') {
      return { success: false, error: 'Missing base PDF data' };
    }
    const attachmentNames = Array.isArray(payload && payload.attachmentNames) ? payload.attachmentNames : [];
    const defaultFilename = (payload && payload.defaultFilename) || `Case_${caseNumber}_Notes.pdf`;

    const saveDlg = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Case Notes',
      defaultPath: defaultFilename,
      filters: [{ name: 'PDF Document', extensions: ['pdf'] }]
    });
    if (saveDlg.canceled || !saveDlg.filePath) return { success: false, canceled: true };

    const { PDFDocument } = require('pdf-lib');
    const baseBytes = Buffer.from(basePdfBase64, 'base64');
    const outDoc = await PDFDocument.load(baseBytes);

    let mergedCount = 0;
    const warnings = [];

    for (const rawName of attachmentNames) {
      const fileName = _sanitizeAttachmentName(rawName);
      if (!fileName) { warnings.push(`${rawName}: invalid filename`); continue; }
      const attPath = path.join(casesDir, caseNumber, 'Notes', fileName);
      if (!fs.existsSync(attPath)) { warnings.push(`${fileName}: file not found`); continue; }
      try {
        let raw = fs.readFileSync(attPath);
        if (security && security.isUnlocked() && security.isEncryptedBuffer && security.isEncryptedBuffer(raw)) {
          raw = security.decryptBuffer(raw);
        } else if (security && security.isEnabled() && !security.isUnlocked()) {
          if (raw.length >= 6 && raw[0] === 0x56 && raw[1] === 0x49 && raw[2] === 0x50
              && raw[3] === 0x45 && raw[4] === 0x4E && raw[5] === 0x43) {
            warnings.push(`${fileName}: encrypted (unlock Field Security)`);
            continue;
          }
        }
        const attDoc = await PDFDocument.load(raw, { ignoreEncryption: true });
        const pageIndices = attDoc.getPageIndices();
        const copied = await outDoc.copyPages(attDoc, pageIndices);
        for (const p of copied) outDoc.addPage(p);
        mergedCount += pageIndices.length;
      } catch (perErr) {
        warnings.push(`${fileName}: ${perErr.message}`);
        console.warn(`[notes-export-merge-attachments] failed for ${fileName}:`, perErr.message);
      }
    }

    const mergedBytes = await outDoc.save({ useObjectStreams: true });
    fs.writeFileSync(saveDlg.filePath, Buffer.from(mergedBytes));

    return {
      success: true,
      path: saveDlg.filePath,
      mergedCount,
      requested: attachmentNames.length,
      warnings: warnings.length ? warnings : undefined
    };
  } catch (err) {
    console.error('notes-export-merge-attachments failed:', err);
    return { success: false, error: err.message || String(err) };
  }
});



ipcMain.handle('note-list-attachments', async (_e, caseNumber) => {
  try {
    const safe = _safeCaseNumber(caseNumber);
    if (!safe) return { success: false, error: 'Invalid case number', files: [] };
    const notesDir = path.join(casesDir, safe, 'Notes');
    if (!fs.existsSync(notesDir)) return { success: true, files: [] };
    const entries = fs.readdirSync(notesDir, { withFileTypes: true });
    const files = entries.filter(e => e.isFile()).map(e => {
      let size = 0;
      try { size = fs.statSync(path.join(notesDir, e.name)).size; } catch (_) {}
      return { fileName: e.name, size };
    });
    return { success: true, files };
  } catch (err) {
    console.error('note-list-attachments failed:', err);
    return { success: false, error: err.message, files: [] };
  }
});

// --- Open external URL in system browser ---
ipcMain.handle('open-external-url', async (_e, url) => {
  if (typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'))) {
    await shell.openExternal(url);
    return true;
  }
  return false;
});

// --- Links in Case Notes open in the VIPER browser window ---
// One remembered sign-in shared by every link window, wiped by Settings →
// Links in Case Notes → Sign out. See modules/_shared/link-browser.js.
let _linkBrowser = null;
function _getLinkBrowser() {
  if (_linkBrowser) return _linkBrowser;
  _linkBrowser = require('./modules/_shared/link-browser.js').createLinkBrowser({
    BrowserWindow, BrowserView, session, shell, ipcMain, Menu,
    clipboard: electron.clipboard,
    iconPath,
    toolbarFile: path.join(__dirname, 'link-browser.html'),
    toolbarPreload: path.join(__dirname, 'link-browser-preload.js'),
    log: (...a) => console.warn('[link-browser]', ...a)
  });
  return _linkBrowser;
}
ipcMain.handle('open-web-link', async (_e, url) => {
  try { return _getLinkBrowser().open(url); }
  catch (err) { return { success: false, error: err && err.message ? err.message : String(err) }; }
});
ipcMain.handle('web-links-sign-out', async () => {
  try { return await _getLinkBrowser().signOut(); }
  catch (err) { return { success: false, error: err && err.message ? err.message : String(err) }; }
});

// --- App version (reads from package.json via Electron) ---
ipcMain.handle('get-app-version', () => app.getVersion());

// Synchronous dev-build signal for the renderer.  Dev builds run via
// `electron .` (npm start) where app.isPackaged === false.  The licensing
// module uses this to unlock all features for testing in dev.
ipcMain.on('get-is-dev', (e) => { e.returnValue = !app.isPackaged; });

// ── Auto-Update (electron-updater) ─────────────────────────────────
// Uses GitHub Releases. NSIS installer.nsh backup/restore logic ensures
// userdata/ and cases/ are NEVER overwritten during an update.
function sendUpdateStatus(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

// ── Portable-folder updates ────────────────────────────────────────
// A VIPER folder on an external drive (F:\VIPER\V.I.P.E.R with userdata\
// and cases\ beside the exe) cannot be updated by the NSIS installer: a
// per-user install goes to whatever folder Windows has registered for
// VIPER — usually C:\Users\<you>\AppData\Local\Programs — so the drive copy
// stayed on the old version. Such a folder now updates itself in place
// (modules/_shared/portable-update.js).
//
// DESKTOP INSTALLS ARE UNCHANGED. _portableUpdateMode() answers 'nsis' for
// every desktop install, for the single-file Portable.exe, and whenever
// it cannot be certain; the 'nsis' answer runs exactly the code below that
// existed before this feature. Only a portable folder that the installer
// would provably miss answers 'folder'.
const portableUpdate = require('./modules/_shared/portable-update.js');
let _lastUpdateInfo = null;          // from 'update-available'
let _portableUpdateModeCache = null;
let _portablePrepared = null;        // { version, stageExe } once staged
let _portablePreparing = null;       // in-flight prepare promise

function _portableUpdateMode() {
  if (_portableUpdateModeCache) return _portableUpdateModeCache;
  let d;
  try {
    d = portableUpdate.decideUpdateMode({
      isPackaged: app.isPackaged,
      platform: process.platform,
      isPortable,
      portableExecutableFile: process.env.PORTABLE_EXECUTABLE_FILE || '',
      exeDir,
      localAppData: process.env.LOCALAPPDATA || '',
      readRegisteredLocation: () => portableUpdate.readHkcuInstallLocation(require('child_process').execFileSync),
      fs,
    });
  } catch (e) {
    d = { mode: 'nsis', reason: 'decide-failed: ' + e.message };
  }
  _portableUpdateModeCache = d;
  console.log('[update] mode:', d.mode, '(' + d.reason + ')', d.predicted || '');
  return d;
}

// GET through Chromium's network stack (same proxy settings as the app),
// following GitHub's redirect to its download CDN.
function _portableNetGet(u) {
  return new Promise((resolve, reject) => {
    let req;
    const t = setTimeout(() => {
      try { req && req.abort(); } catch (_) {}
      reject(new Error('The update server did not respond. Check the connection and try again.'));
    }, 30000);
    try {
      req = net.request({ url: u, redirect: 'follow' });
      req.setHeader('User-Agent', 'VIPER/' + app.getVersion());
      req.on('response', (res) => {
        clearTimeout(t);
        res.abort = () => { try { req.abort(); } catch (_) {} };
        resolve(res);
      });
      req.on('error', (e) => { clearTimeout(t); reject(e); });
      req.end();
    } catch (e) { clearTimeout(t); reject(e); }
  });
}

function _portableOfs() {
  // original-fs treats app.asar as the plain file it is; Electron's patched
  // fs would treat it as a folder and corrupt the copy.
  return require('original-fs');
}

async function _portableDownload() {
  const info = _lastUpdateInfo;
  if (!info || !info.version) {
    sendUpdateStatus('update-status', { status: 'error', message: 'Check for updates first.' });
    return { success: false, error: 'no-update-info' };
  }
  if (_portablePreparing) return _portablePreparing;
  _portablePreparing = (async () => {
    const ofs = _portableOfs();
    let lastSent = 0;
    try {
      const r = await portableUpdate.prepareUpdate({
        fs: ofs,
        exeDir,
        exeName: path.basename(process.execPath),
        version: String(info.version),
        currentVersion: app.getVersion(),
        get: _portableNetGet,
        StreamZip: require('node-stream-zip'),
        readVersion: (dir) => portableUpdate.readAsarVersion(ofs, path.join(dir, 'resources', 'app.asar')),
        freeBytes: (dir) => { const s = ofs.statfsSync(dir); return Number(s.bavail) * Number(s.bsize); },
        onProgress: ({ phase, transferred, total }) => {
          const now = Date.now();
          if (now - lastSent < 250 && transferred < total) return;
          lastSent = now;
          sendUpdateStatus('update-status', {
            status: 'downloading',
            phase,
            percent: total ? Math.floor((transferred * 100) / total) : 0,
            transferred,
            total,
          });
        },
      });
      _portablePrepared = r;
      try {
        audit && audit.write(AUDIT_EVENTS.UPDATE_DOWNLOADED, {
          from_version: app.getVersion(), to_version: r.version, mode: 'portable-folder', reused: !!r.reused,
        });
      } catch (_) {}
      sendUpdateStatus('update-status', { status: 'downloaded', version: r.version });
      return { success: true };
    } catch (e) {
      console.error('[update] portable prepare failed:', e && e.message);
      sendUpdateStatus('update-status', { status: 'error', message: (e && e.message) || 'The update could not be downloaded.' });
      return { success: false, error: (e && e.message) || String(e) };
    } finally {
      _portablePreparing = null;
    }
  })();
  return _portablePreparing;
}

async function _portableInstall() {
  const prepared = _portablePrepared;
  if (!prepared) {
    sendUpdateStatus('update-status', { status: 'error', message: 'The update is not ready. Click Download Update again.' });
    return { success: false, error: 'not-prepared' };
  }
  let launched;
  try {
    // Save the vault while the window is still alive, BEFORE the helper is
    // started: from the moment it starts it is waiting for us to exit.
    await flushVaultIfNeeded();
    launched = portableUpdate.launchHelper({
      fs: _portableOfs(), spawn, exeDir, exeName: path.basename(process.execPath),
      version: prepared.version, pid: process.pid,
    });
  } catch (e) {
    sendUpdateStatus('update-status', { status: 'error', message: (e && e.message) || 'The update could not be started.' });
    return { success: false, error: (e && e.message) || String(e) };
  }
  try {
    audit && audit.write(AUDIT_EVENTS.UPDATE_APPLIED, {
      from_version: app.getVersion(), to_version: prepared.version, mode: 'portable-folder', tx: launched.txId,
    });
  } catch (_) {}
  isQuitting = true;
  setTimeout(() => { try { app.quit(); } catch (_) {} }, 150);
  // The helper changes nothing until this process is gone; make sure it goes.
  setTimeout(() => { try { app.exit(0); } catch (_) {} }, 10000);
  return { success: true };
}

// After a restart: report how the last folder update went, and remove the
// update work folder once the new version has been running for a while.
let _portableStartupChecked = false;
function _portableUpdateAfterLoad() {
  if (_portableStartupChecked) return;
  _portableStartupChecked = true;
  if (!app.isPackaged || !isPortable) return;
  const ofs = _portableOfs();
  let st;
  try { st = portableUpdate.inspectWorkDir(ofs, exeDir, app.getVersion()); } catch (_) { return; }
  console.log('[update] portable work folder:', st.status, st.reason || '');
  const cleanupLater = (ms, retiredToo) => setTimeout(() => {
    try {
      const r = portableUpdate.cleanupWorkDir(ofs, exeDir);
      console.log('[update] portable cleanup:', r.removed, r.reason);
    } catch (e) { console.warn('[update] portable cleanup failed:', e.message); }
    // Earlier stuck updates set aside as .viper-update-old-* (5.4.7): obsolete
    // once a new version has been applied and has run this long.
    if (retiredToo) {
      try {
        for (const r of portableUpdate.cleanupRetiredWorkDirs(ofs, exeDir)) console.log('[update] retired cleanup:', r.name, r.removed, r.reason);
      } catch (e) { console.warn('[update] retired cleanup failed:', e.message); }
    }
  }, ms);
  const tell = (type, message, detail) => {
    try {
      const opts = { type, title: 'V.I.P.E.R. update', message, detail, buttons: ['OK'] };
      if (mainWindow && !mainWindow.isDestroyed()) dialog.showMessageBox(mainWindow, opts).catch(() => {});
      else dialog.showMessageBox(opts).catch(() => {});
    } catch (_) {}
  };
  // The installer's drive-update leaves its unpacked copy of this version in
  // %TEMP%\viper-drive-setup; remove it once this version is up and running.
  setTimeout(() => {
    try {
      const r = require('./modules/_shared/drive-setup.js').cleanupSetupDir(ofs, app.getPath('temp'), app.getVersion());
      if (r.reason !== 'absent') console.log('[update] drive-setup cleanup:', r.removed, r.reason);
    } catch (e) { console.warn('[update] drive-setup cleanup failed:', e.message); }
  }, 30000);
  if (st.status === 'applied') {
    // Keep the previous version on disk until the new one has proven it runs.
    cleanupLater(30000, true);
  } else if (st.status === 'failed' && st.safe) {
    tell('warning', 'The update to version ' + (st.to || 'the new version') + ' was not installed.',
      (st.error ? st.error + '\n\n' : '') + 'This copy of VIPER is unchanged and your cases are untouched. You can try the update again from Settings.');
    cleanupLater(5000);
  } else if (st.status === 'failed' || st.status === 'interrupted') {
    tell('warning', 'The last update did not finish cleanly.',
      'Your cases and saved data (the "cases" and "userdata" folders) were not touched.\n\n'
      + 'To fix this, run the update again from Settings. VIPER will set the unfinished update aside and install a complete fresh copy.'
      + (st.error ? '\n\nDetails: ' + st.error : ''));
  } else if (st.status === 'empty' || (st.status === 'prepared' && st.stale)) {
    cleanupLater(30000);
  }
}

if (autoUpdater) {
  autoUpdater.autoDownload = false;          // user must click "Download"
  autoUpdater.autoInstallOnAppQuit = false;  // user must click "Install & Restart"
  autoUpdater.allowDowngrade = false;

  // Always pull the full signed installer in ONE request instead of the
  // default blockmap-based differential download. Differential updates fire
  // many HTTP range requests against the release-asset CDN; AV / Windows
  // Defender / corporate proxies routinely reset those mid-stream while
  // scanning a signed .exe, surfacing as net::ERR_CONNECTION_RESET and a
  // failed update. A single full GET is far more robust for our ~130 MB
  // installer, and the NSIS backup/restore still preserves userdata/cases.
  autoUpdater.disableDifferentialDownload = true;

  // ─────────────────────────────────────────────────────────────────────
  // CRITICAL: let the app actually EXIT when an update is being applied.
  //
  // electron-updater emits 'before-quit-for-update' right before it quits
  // the app to launch the installer. Without flipping isQuitting here, the
  // mainWindow 'close' handler calls e.preventDefault() (to run the async
  // vault save) and the app NEVER exits — it stays alive holding locks on
  // its own install dir AND remains the installer's parent process. The
  // installer's "close running app" check then fails with
  // "V.I.P.E.R. cannot be closed" / "Failed to uninstall old application
  // file", because a non-elevated installer cannot kill a still-running
  // parent it spawned. Setting isQuitting=true lets the window close so the
  // process terminates and the installer can replace the files.
  // ─────────────────────────────────────────────────────────────────────
  app.on('before-quit-for-update', () => {
    isQuitting = true;
  });

  autoUpdater.on('checking-for-update', () => {
    try { audit && audit.write(AUDIT_EVENTS.UPDATE_CHECKED, { current_version: app.getVersion() }); } catch (_) {}
    sendUpdateStatus('update-status', { status: 'checking' });
  });

  autoUpdater.on('update-available', (info) => {
    _lastUpdateInfo = info || null;   // the portable-folder path needs the version
    sendUpdateStatus('update-status', {
      status: 'available',
      version: info.version,
      releaseDate: info.releaseDate,
      releaseNotes: info.releaseNotes || ''
    });
  });

  autoUpdater.on('update-not-available', (info) => {
    sendUpdateStatus('update-status', {
      status: 'up-to-date',
      version: info.version
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    sendUpdateStatus('update-status', {
      status: 'downloading',
      percent: Math.round(progress.percent),
      transferred: progress.transferred,
      total: progress.total,
      bytesPerSecond: progress.bytesPerSecond
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    // Store the actual downloaded file path for the install handler
    autoUpdater._downloadedInstallerPath = info.downloadedFile || null;
    console.log('Update downloaded. File path:', info.downloadedFile);
    try {
      audit && audit.write(AUDIT_EVENTS.UPDATE_DOWNLOADED, {
        from_version: app.getVersion(),
        to_version: info.version,
        file: info.downloadedFile ? path.basename(info.downloadedFile) : null,
      });
    } catch (_) {}
    sendUpdateStatus('update-status', {
      status: 'downloaded',
      version: info.version
    });
  });

  autoUpdater.on('error', (err) => {
    sendUpdateStatus('update-status', {
      status: 'error',
      message: err.message || 'Update check failed.'
    });
  });
}

// Renderer requests: check → download → install+restart
ipcMain.handle('update-check', async () => {
  if (!autoUpdater) return { success: false, error: 'Auto-updater not available in dev mode.' };
  try {
    await autoUpdater.checkForUpdates();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('update-download', async () => {
  if (!autoUpdater) return { success: false, error: 'Auto-updater not available.' };
  if (_portableUpdateMode().mode === 'folder') return _portableDownload();
  try {
    const path = require('path');
    const fs = require('fs');
    // Clear stale cached installer before downloading to prevent
    // electron-updater from running an old cached installer.exe
    const cachePath = path.join(app.getPath('userData'), '..', '..', 'Local', 'viper-electron-updater');
    try {
      const files = fs.readdirSync(cachePath);
      files.filter(f => f.endsWith('.exe')).forEach(f => {
        try { fs.unlinkSync(path.join(cachePath, f)); } catch (_) {}
      });
    } catch (_) { /* cache dir may not exist yet */ }
    await autoUpdater.downloadUpdate();
    // Log what's in the cache after download
    try {
      const files = fs.readdirSync(cachePath);
      console.log('Updater cache after download:', files);
    } catch (_) {}
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('update-install', async () => {
  if (!autoUpdater) return { success: false, error: 'Auto-updater not available.' };
  if (_portableUpdateMode().mode === 'folder') return _portableInstall();
  const path = require('path');
  const fs = require('fs');

  // ── 1. Locate the downloaded installer ─────────────────────────────
  // Primary: the path captured from the update-downloaded event.
  // Fallback: scan electron-updater's known cache locations, INCLUDING
  // the `pending/` subdirectory where it actually stores downloads.
  let installerPath = autoUpdater._downloadedInstallerPath || null;
  console.log('update-install: _downloadedInstallerPath =', installerPath);

  if (!installerPath || !fs.existsSync(installerPath)) {
    const cacheDirs = [];
    if (process.env.LOCALAPPDATA) {
      cacheDirs.push(path.join(process.env.LOCALAPPDATA, 'viper-electron-updater', 'pending'));
      cacheDirs.push(path.join(process.env.LOCALAPPDATA, 'viper-electron-updater'));
    }
    try { cacheDirs.push(path.join(app.getPath('userData'), '..', '..', 'Local', 'viper-electron-updater', 'pending')); } catch (_) {}
    try { cacheDirs.push(path.join(app.getPath('userData'), '..', '..', 'Local', 'viper-electron-updater')); } catch (_) {}
    try { cacheDirs.push(path.join(app.getPath('temp'), 'viper-electron-updater', 'pending')); } catch (_) {}
    try { cacheDirs.push(path.join(app.getPath('temp'), 'viper-electron-updater')); } catch (_) {}

    for (const dir of cacheDirs) {
      try {
        const files = fs.readdirSync(dir);
        console.log('update-install: scanning', dir, '→', files);
        const exe = files.find(f => /\.exe$/i.test(f) && /v\.?i\.?p\.?e\.?r/i.test(f));
        if (exe) {
          installerPath = path.join(dir, exe);
          break;
        }
      } catch (_) {}
    }
  }

  if (!installerPath || !fs.existsSync(installerPath)) {
    console.error('update-install: installer file not found in any known cache location');
    sendUpdateStatus('update-status', {
      status: 'error',
      message: 'Update installer was not found on disk. Try clicking Download Update again, or download the installer manually from project-viper.com.'
    });
    return { success: false, error: 'installer-not-found' };
  }

  console.log('update-install: launching', installerPath);

  // ── 2. Hand off to electron-updater's native installer launcher ─────
  // Why this instead of the previous `.bat` + `cmd.exe /c start` dance:
  //  - autoUpdater.quitAndInstall() is the canonical Squirrel/NSIS launch
  //    path. Windows Defender's heuristic engine already treats it as a
  //    trusted update flow; our old "write .bat, spawn detached cmd.exe,
  //    self-exit" pattern is identical to coin-miner droppers and was
  //    triggering false positives as Trojan:Win32/Brocoiner.
  //  - quitAndInstall handles parent-exit + file-lock release internally
  //    via electron-updater's bundled launcher binary (signed, trusted).
  //  - NSIS's own customInit/customInstall (in installer.nsh) still runs
  //    the data-preservation backup/restore.
  //  - Arguments: (isSilent=false, isForceRunAfter=true) — let the user
  //    see the wizard so they can confirm, and relaunch VIPER after.
  //
  // Fallback path: if quitAndInstall throws (rare — usually means the
  // updater never owned the file), use Electron's shell.openPath which
  // is functionally equivalent to a user double-clicking the installer.
  // Same Defender posture as a normal manual install — no Brocoiner trip.
  try {
    audit && audit.write(AUDIT_EVENTS.UPDATE_APPLIED, {
      from_version: app.getVersion(),
      installer: path.basename(installerPath),
    });
  } catch (_) {}

  try {
    // Flush the encrypted vault NOW, while the renderer is still alive and
    // before we trigger the quit. Doing it here (instead of inside the
    // 'close' handler) means the close handler won't need to
    // preventDefault() and stall the app exit during the update.
    await flushVaultIfNeeded();
    // Allow the window 'close' handler to proceed instead of cancelling the
    // quit for a vault save (which kept V.I.P.E.R.exe alive during installs).
    isQuitting = true;

    // Primary: electron-updater's native launcher. It spawns the installer
    // DETACHED + unref'd, then quits the app. The detached installer
    // survives the app's death, so the hard-exit watchdog below is safe.
    autoUpdater.quitAndInstall(false, true);

    // Watchdog: guarantee the process actually terminates so it releases
    // the file locks on its own install dir. If the cooperative quit stalls
    // for any reason, force-exit. The installer is already detached, so this
    // does NOT kill it — it just orphans it (the app-running check then
    // finds nothing to close).
    setTimeout(() => { try { app.exit(0); } catch (_) {} }, 3000);
    return { success: true };
  } catch (primaryErr) {
    console.warn('update-install: quitAndInstall failed, falling back to shell.openPath:', primaryErr.message);
    try {
      // Fallback: open the .exe via the OS shell. Same as user double-click.
      const { shell } = require('electron');
      const openErr = await shell.openPath(installerPath);
      if (openErr) throw new Error(openErr);
      isQuitting = true;
      // Give the installer a moment to launch before we quit so it can
      // grab the file locks once they release, then force-exit.
      setTimeout(() => { try { app.exit(0); } catch (_) {} }, 1500);
      return { success: true };
    } catch (fallbackErr) {
      console.error('update-install: fallback launch failed:', fallbackErr);
      sendUpdateStatus('update-status', {
        status: 'error',
        message: 'Failed to launch installer: ' + fallbackErr.message
      });
      return { success: false, error: fallbackErr.message };
    }
  }
});

// --- Diagnostic Report (used by diagnostic-edition builds) ---
// Bundles all launch-logger output + a live system snapshot into a
// single .zip on the user's chosen location (defaults to Desktop).
// Renderer invokes via:
//   ipcRenderer.invoke('generate-diagnostic-report')
ipcMain.handle('is-diagnostic-mode', async () => {
  // Reconstruct the human-readable reason this build entered diagnostic
  // mode. Order matches detection precedence at top of file.
  let reason = 'not active';
  if (DIAGNOSTIC_MODE) {
    if (process.env.VIPER_DIAGNOSTIC_MODE === '1') reason = 'env VIPER_DIAGNOSTIC_MODE=1';
    else if (/diagnostic/i.test(_appName)) reason = `app name "${_appName}"`;
    else if (/diagnostic/i.test(_execName)) reason = `exec name "${_execName}"`;
    else reason = 'unknown trigger';
  }
  let outputDir = '';
  try { outputDir = launchLogger ? launchLogger.getOutputDir(app) : ''; } catch (_) {}
  return {
    diagnostic: DIAGNOSTIC_MODE,
    autoupdate_disabled: DISABLE_AUTOUPDATE,
    app_name: _appName,
    app_version: app.getVersion(),
    reason,
    pid: process.pid,
    outputDir,
  };
});

ipcMain.handle('generate-diagnostic-report', async () => {
  try {
    if (!launchLogger) {
      return { ok: false, error: 'Launch logger not initialized.' };
    }
    const diagReport = require('./modules/diagnostics/diagnostic-report');
    const defaultName = `VIPER-DIAG-${os.hostname()}-${(process.env.USERNAME || 'user')}-${new Date().toISOString().slice(0,10)}.zip`;
    const defaultPath = path.join(app.getPath('desktop'), defaultName);
    const saveRes = await dialog.showSaveDialog(mainWindow, {
      title: 'Save VIPER Diagnostic Report',
      defaultPath,
      filters: [{ name: 'Zip Archive', extensions: ['zip'] }],
    });
    restoreFocus();
    if (saveRes.canceled || !saveRes.filePath) return { ok: false, error: 'cancelled' };

    const result = await diagReport.generate({
      app,
      launchLogger,
      outPath: saveRes.filePath,
    });
    return result;
  } catch (e) {
    console.error('generate-diagnostic-report failed:', e);
    return { ok: false, error: e.message };
  }
});

// Reveals a file in Explorer (used by diagnostic banner "Open Folder").
ipcMain.handle('show-item-in-folder', async (_evt, filePath) => {
  try {
    if (filePath && typeof filePath === 'string') {
      shell.showItemInFolder(filePath);
      return { ok: true };
    }
    return { ok: false, error: 'invalid path' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Opens a case's Evidence folder (or, with `item`, the folder holding one
// evidence item's files) in Explorer. For an item: the folder of its first
// file (where it really lives — copied or pointed-to), else its folder
// name under Evidence/, else Evidence/ itself. Only ever opens
// directories — never runs a file.
ipcMain.handle('open-case-folder', async (_evt, opts) => {
  try {
    const o = opts || {};
    const seg = (s) => typeof s === 'string' && s.trim() && s.length < 300
      && !/[\\/:*?"<>|\x00-\x1f]/.test(s) && s !== '.' && s !== '..';
    if (!seg(o.caseNumber)) return { ok: false, error: 'invalid case number' };
    const evidenceDir = path.join(casesDir, o.caseNumber, 'Evidence');
    const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch (_) { return false; } };
    const open = async (dir, opened) => {
      const err = await shell.openPath(dir);
      return err ? { ok: false, error: err } : { ok: true, opened };
    };
    if (o.item) {
      if (typeof o.filePath === 'string' && o.filePath && path.isAbsolute(o.filePath)) {
        const fileDir = path.dirname(path.resolve(o.filePath));
        if (isDir(fileDir)) return open(fileDir, 'file-folder');
      }
      const itemDir = seg(o.folder) ? path.join(evidenceDir, o.folder) : '';
      if (itemDir && isDir(itemDir)) return open(itemDir, 'item');
    }
    fs.mkdirSync(evidenceDir, { recursive: true });
    return open(evidenceDir, 'evidence');
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// --- Backup & Restore ---
ipcMain.handle('select-backup-directory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Backup Destination',
    properties: ['openDirectory']
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('create-backup', async (event, { backupPath, data }) => {
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filePath = path.join(backupPath, `VIPER_Backup_${timestamp}.json`);
  // Encrypt backup if security is active
  if (security && security.isEnabled() && security.isUnlocked()) {
    fs.writeFileSync(filePath, security.encryptBuffer(Buffer.from(data, 'utf-8')));
  } else {
    fs.writeFileSync(filePath, data, 'utf-8');
  }
  return filePath;
});

// Legacy JSON-only restore (kept for backward compat with old .json backups)
ipcMain.handle('restore-backup', async (event, { backupPath }) => {
  const raw = fs.readFileSync(backupPath);
  // Decrypt backup if it's encrypted
  if (security && security.isUnlocked() && security.isEncryptedBuffer(raw)) {
    return security.decryptBuffer(raw).toString('utf-8');
  }
  return raw.toString('utf-8');
});

// --- Full ZIP Backup (localStorage + case files) ---
ipcMain.handle('create-backup-zip', async (event, { backupPath, data, encrypt }) => {
  // Same writer as the automatic backup (modules/backup/auto-backup-main.js):
  // streamed, inner files DECRYPTED (restorable after a Field Security
  // reset; encrypt:true seals only the outer file), plus the case data kept
  // in userData, then copied to the secondary backup folder when that is on.
  // Refuses while Field Security is locked. Remembers the file for Restore.
  return _autoBackup.backupNow({ folder: backupPath, data, encrypt: encrypt === true, kind: 'manual' });
});

ipcMain.handle('restore-backup-zip', async (event, { backupPath }) => {
  // modules/backup/auto-backup-main.js restoreBackup: case files (re-encrypted
  // when Field Security is on), userData case stores, UC Chat DB, audit log
  // to a side folder. Entries that would land outside their folder are refused.
  return _autoBackup.restoreBackup(backupPath);
});

ipcMain.handle('select-backup-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Backup File to Restore',
    properties: ['openFile'],
    filters: [
      { name: 'VIPER Backup', extensions: ['vbak', 'json'] }
    ]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// --- Automatic weekly backup + "latest backup" finder (modules/backup) ---
// Config/state live in userData/auto-backup.json so they survive a
// localStorage wipe (exactly when a restore is needed).
const _autoBackup = require('./modules/backup/auto-backup-main.js').createAutoBackup({
  userDataDir: app.getPath('userData'),
  getCasesDir: () => casesDir,
  getSecurity: () => security,
  // Consistent snapshot of the live UC Chat database; closed before a
  // restore swaps the file (reopens on next use).
  sqlite: {
    'viper-uc.db': {
      snapshot: (dest) => require('./modules/uc-chat/uc-chat-db.js').snapshotTo(dest),
      close: () => require('./modules/uc-chat/uc-chat-db.js').closeDb(),
    },
  },
});
_autoBackup.register(ipcMain);

// --- Agency packs (modules/agency-packs) ---
// An agency's own warrant templates, installed by the officer from a .viperpack
// into userData/agency-packs/<id>/ (backed up). Nothing agency-specific ships
// with VIPER; the Builder only appears once a pack is installed.
const _agencyPacks = (() => {
  const P = require('./modules/agency-packs/pack-store.js');
  const store = P.createPackStore({
    fs, path, crypto,
    rootDir: path.join(app.getPath('userData'), 'agency-packs'),
  });
  P.registerPackIpc(ipcMain, store, {
    dialog, getWindow: () => mainWindow, audit: () => audit, AUDIT_EVENTS,
    // Filled documents land in the case's Working Documents (Field Security,
    // unique names, edit-in-Word with saves brought back into the case).
    saveToCase: (caseNumber, fileName, bytes) => _workingDocs().addBuffer(caseNumber, fileName, bytes),
    defaultDir: () => app.getPath('documents'),
    restoreFocus: () => restoreFocus(),
    // "Create Word documents" writes each .docx straight into Downloads;
    // open / show-in-folder is limited to .docx files directly in that folder.
    downloadsDir: () => app.getPath('downloads'),
    shell,
  });
  // Pack editor: officers create and edit packs; drafts in userData/agency-pack-drafts/<id>/.
  const D = require('./modules/agency-packs/pack-drafts.js');
  const drafts = D.createDraftStore({
    fs, path, crypto, store,
    rootDir: path.join(app.getPath('userData'), 'agency-pack-drafts'),
  });
  D.registerDraftIpc(ipcMain, drafts, store, {
    dialog, getWindow: () => mainWindow, shell, audit: () => audit, AUDIT_EVENTS,
    restoreFocus: () => restoreFocus(),
    defaultDir: () => app.getPath('documents'),
    // An agency's pack never goes inside VIPER's own folder (or this repository in dev).
    forbiddenDirs: [__dirname, path.dirname(app.getPath('exe'))],
  });
  return store;
})();

// --- Agency form sets (modules/case-forms) ---
// An agency's fillable PDFs plus field mappings, downloaded from the dashboard
// library when the officer switches a set on in Settings (or imported from a
// .viperforms file) into userData/case-forms/<id>/ (backed up). Filled forms
// land in cases/<n>/Forms/ under Field Security; nothing is written while the
// vault is locked.
const _caseForms = (() => {
  const C = require('./modules/case-forms/form-store.js');
  const store = C.createFormStore({
    fs, path, crypto,
    rootDir: path.join(app.getPath('userData'), 'case-forms'),
  });
  const caseForms = C.createCaseForms({
    fs, path,
    getCasesDir: () => casesDir,
    getSecurity: () => security,
    writeCaseFile: (caseNumber, subdir, name, bytes) => _writeCaseMediaFile(caseNumber, subdir, name, bytes),
    tempDir: path.join(app.getPath('temp'), 'viper-view-case-forms'),
    shell,
  });
  C.registerFormIpc(ipcMain, store, {
    library: C.createLibraryClient({ fetch: (...a) => fetch(...a) }),
    caseForms,
    dialog, getWindow: () => mainWindow, restoreFocus: () => restoreFocus(),
    defaultDir: () => app.getPath('documents'),
    audit: () => audit, AUDIT_EVENTS,
  });
  require('./modules/case-forms/aj-booking-main.js').registerIpc(ipcMain, {
    fs, path, rootDir: __dirname, userDataDir: () => app.getPath('userData'),
    dialog, getWindow: () => mainWindow, restoreFocus: () => restoreFocus(),
    caseForms, outputFileName: C.outputFileName, checkValues: C.checkValues, safeCaseNumber: C.safeCaseNumber,
  });
  // Agency forms completed and signed on a phone through Field Work
  // (end-to-end encrypted with the Field Work form's key; see fieldwork-sign.js).
  const FWS = require('./modules/case-forms/fieldwork-sign.js');
  FWS.registerFieldWorkSignIpc(ipcMain, {
    store, pdfForm: require('./modules/case-forms/pdf-form.js'),
    checkValues: C.checkValues, outputFileName: C.outputFileName,
    relay: FWS.createRelayClient({ fetch: (...a) => fetch(...a), base: () => CANVAS_API_BASE }),
    render: FWS.makeMupdfRenderer(() => import('mupdf')),
    writeCaseFile: (caseNumber, subdir, name, bytes) => _writeCaseMediaFile(caseNumber, subdir, name, bytes),
    readCaseFile: (caseNumber, subdir, name) => {
      const r = _readCaseMediaFile(caseNumber, subdir, name);
      if (!r.success) throw new Error(r.error || 'File not found');
      return Buffer.from(r.dataBase64, 'base64');
    },
    locked: () => caseForms.locked(),
    audit: (ev, data) => { if (AUDIT_EVENTS[ev]) audit.write(AUDIT_EVENTS[ev], data); },
  });
  // Prosecution tab → Intake / Discovery Checklist, printed into the same Forms folder.
  require('./modules/prosecution/intake-pdf.js').registerIntakeIpc(ipcMain, {
    caseForms, outputFileName: C.outputFileName, safeCaseNumber: C.safeCaseNumber,
    dialog, getWindow: () => mainWindow, restoreFocus: () => restoreFocus(),
    defaultDir: () => app.getPath('documents'),
    audit: (ev, data) => { if (AUDIT_EVENTS[ev]) audit.write(AUDIT_EVENTS[ev], data); },
  });
  // Victims tab → NCMEC CVIP submission PDF (ICAC cases). The renderer writes the
  // history + audit entries (with the PDF's SHA-256); preview / print use the same
  // temp viewer copy as forms and are refused while Field Security is locked.
  require('./modules/cvip/cvip-pdf.js').registerCvipIpc(ipcMain, {
    caseForms, dialog, getWindow: () => mainWindow, restoreFocus: () => restoreFocus(),
    defaultDir: () => app.getPath('documents'),
    exists: (p) => fs.existsSync(p), shell,
  });
  // Prosecution tab → Intake / Discovery Checklist → Discovery Tracker: the exact
  // bytes of each dropped third-party export kept in cases/<n>/Discovery Imports/
  // (SHA-256 of the plaintext, verified before every open), and the county .docx
  // checklists filled into the Forms folder. Refused while Field Security is locked.
  require('./modules/discovery-tracker/dt-ipc.js').registerDiscoveryTrackerIpc(ipcMain, {
    safeCaseNumber: C.safeCaseNumber,
    casesDir: () => casesDir,
    writeCaseFile: (caseNumber, subdir, name, bytes) => _writeCaseMediaFile(caseNumber, subdir, name, bytes),
    readCaseFile: (caseNumber, subdir, name) => {
      const r = _readCaseMediaFile(caseNumber, subdir, name);
      if (!r.success) throw new Error(r.error || 'File not found');
      return Buffer.from(r.dataBase64, 'base64');
    },
    locked: () => caseForms.locked(),
    dialog, getWindow: () => mainWindow, restoreFocus: () => restoreFocus(),
    defaultDir: () => app.getPath('documents'),
    tempDir: path.join(app.getPath('temp'), 'viper-view-discovery'),
    shell,
    audit: (ev, data) => { if (AUDIT_EVENTS[ev]) audit.write(AUDIT_EVENTS[ev], data); },
  });
  return store;
})();

// --- Translation language packs (modules/translation) ---
// Offline translation (Bergamot WASM in a utilityProcess with its network
// switched off). Packs: bundled ones in resources/language-packs (dev:
// build/language-packs), installed / downloaded ones in
// userData/language-packs. A pack is used only when its SHA-256 is in the
// list compiled into VIPER (modules/translation/pack-list.js).
const _translation = (() => {
  const T = require('./modules/translation/pack-manager.js');
  const PL = require('./modules/translation/pack-list.js');
  const { makeDownloader } = require('./modules/translation/pack-download.js');
  const { createTranslationHost } = require('./modules/translation/translation-host.js');
  const unpacked = (p) => p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
  const engineDir = unpacked(path.join(__dirname, 'modules', 'translation', 'engine'));
  const auditWrite = (ev, data) => { try { if (audit && AUDIT_EVENTS[ev]) audit.write(AUDIT_EVENTS[ev], data); } catch (_) {} };
  const mgr = T.createPackManager({
    fs, path, crypto, StreamZip: require('node-stream-zip'),
    rootDir: path.join(app.getPath('userData'), 'language-packs'),
    bundledDir: app.isPackaged ? path.join(process.resourcesPath, 'language-packs') : path.join(__dirname, 'build', 'language-packs'),
    builtinList: PL.BUILTIN_PACKS, engine: PL.ENGINE,
    user: () => { try { return os.userInfo().username; } catch (_) { return 'unknown'; } },
    audit: auditWrite,
    download: makeDownloader({}), downloadBase: PL.DOWNLOAD_BASE,
    log: (m) => console.log('[language-packs] ' + m),
  });
  mgr.init();
  const host = createTranslationHost({
    utilityProcess: electron.utilityProcess,
    workerPath: path.join(engineDir, 'worker.js'),
    engineDir, engineInfo: PL.ENGINE, packManager: mgr,
    log: (m) => console.log(m),
  });
  require('./modules/translation/translation-ipc.js').registerTranslationIpc(ipcMain, mgr, {
    host, dialog, shell, getWindow: () => mainWindow, restoreFocus: () => restoreFocus(),
    audit: auditWrite, isDev: () => !app.isPackaged, releasePage: PL.RELEASE_PAGE,
    engineLicense: () => {
      try {
        return {
          key: 'engine', displayName: PL.ENGINE.name + ' ' + PL.ENGINE.version, licenses: [PL.ENGINE.license],
          license: fs.readFileSync(path.join(engineDir, 'bergamot', 'LICENSE'), 'utf8'),
          notice: fs.readFileSync(path.join(engineDir, 'bergamot', 'moz.yaml'), 'utf8'),
        };
      } catch (_) { return null; }
    },
  });
  app.on('will-quit', () => { try { host.stop(); } catch (_) {} });
  // Message translation in cases: translations live in cases/<case>/Translations,
  // encrypted under Field Security, never inside the evidence.
  const TI = require('./modules/translation/translation-ipc.js');
  const tStore = require('./modules/translation/translation-store.js').createTranslationStore({
    fs, path, crypto, casesDir: () => casesDir, security: () => security,
    log: (m) => console.log('[translation] ' + m),
  });
  const service = require('./modules/translation/translation-jobs.js').createTranslationService({
    store: tStore, host, packManager: mgr, engine: PL.ENGINE, audit: auditWrite,
    emit: TI.makeProgressEmitter(() => mainWindow),
    user: () => { try { return os.userInfo().username; } catch (_) { return 'unknown'; } },
    log: (m) => console.log('[translation] ' + m),
  });
  TI.registerCaseTranslationIpc(ipcMain, service, {});
  return { mgr, host, service, store: tStore };
})();

// --- Computer Parser (E01 disk images, modules/computer-parser) ---
// Images are referenced where they are and only read, in a utilityProcess
// with its network switched off. Case records: cases/<case>/ComputerParser
// (encrypted under Field Security).
const _e01 = (() => {
  const auditWrite = (ev, data) => { try { if (audit && AUDIT_EVENTS[ev]) audit.write(AUDIT_EVENTS[ev], data); } catch (_) {} };
  const { createE01Host } = require('./modules/computer-parser/e01-host.js');
  const { segmentExt } = require('./modules/computer-parser/ewf-reader.js');
  const host = createE01Host({
    utilityProcess: electron.utilityProcess,
    workerPath: path.join(__dirname, 'modules', 'computer-parser', 'e01-worker.js'),
    log: (m) => console.log(m),
  });
  const store = require('./modules/computer-parser/e01-store.js').createE01Store({
    fs, path, crypto, casesDir: () => casesDir, security: () => security, segmentExt,
  });
  require('./modules/computer-parser/e01-ipc.js').registerE01Ipc(ipcMain, {
    host, store, fs, path, dialog, getWindow: () => mainWindow, restoreFocus: () => restoreFocus(),
    audit: auditWrite, casesDir: () => casesDir,
    // Hash-set library (VICS / lists / NSRL lookup): one per computer, never in the case folder or the repo.
    hashsetsDir: () => path.join(app.getPath('userData'), 'ComputerParser', 'hashsets'),
    user: () => { try { return os.userInfo().username; } catch (_) { return 'unknown'; } },
    machine: () => { try { return os.hostname(); } catch (_) { return null; } },
    appVersion: () => app.getVersion(),
  });
  app.on('will-quit', () => { try { host.stop(); } catch (_) {} });
  return { host, store };
})();

// --- Report Pop-out Window ---
ipcMain.handle('open-report-window', async (event, caseNumber) => {
  const reportWin = new BrowserWindow({
    width: 900,
    height: 700,
    title: `Report — Case ${caseNumber}`,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  reportWin.loadURL(`http://localhost:8000/report-popout.html?case=${encodeURIComponent(caseNumber)}`);
  return true;
});

// Report popout sync — relay through main window's localStorage
ipcMain.handle('report-get', async (event, caseNumber) => {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const js = `(() => { const r = JSON.parse(localStorage.getItem('viperCaseReports') || '{}'); return r[${JSON.stringify(caseNumber)}] || null; })()`;
  return await mainWindow.webContents.executeJavaScript(js);
});

ipcMain.handle('report-save', async (event, caseNumber, content, lastSaved) => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const safePayload = JSON.stringify(JSON.stringify({ caseNumber, content, lastSaved }));
  const js = `(() => {
    const d = JSON.parse(${safePayload});
    const r = JSON.parse(localStorage.getItem('viperCaseReports') || '{}');
    r[d.caseNumber] = { content: d.content, lastSaved: d.lastSaved };
    localStorage.setItem('viperCaseReports', JSON.stringify(r));
    // The case page puts it in its live editor itself (same case only, and
    // the pictures, stored as case-folder references, are loaded back).
    if (typeof window._applyPoppedOutReport === 'function') return window._applyPoppedOutReport(d) !== false;
    // Also update the live editor DOM and JS variables so auto-save doesn't overwrite
    const ed = document.getElementById('reportEditor');
    if (ed) ed.innerHTML = d.content;
    if (typeof caseReport !== 'undefined') caseReport = d.content;
    if (typeof reportLastSaved !== 'undefined') reportLastSaved = d.lastSaved;
    const ts = document.getElementById('reportLastSavedText');
    if (ts) ts.textContent = 'Last saved: ' + new Date(d.lastSaved).toLocaleString();
    return true;
  })()`;
  return await mainWindow.webContents.executeJavaScript(js);
});

// --- Case Note Pop-out Window ---
// Mirrors the report pop-out above, with one structural difference: a case
// has ONE report but MANY notes, so every call is addressed by note id as
// well as case number.
//
// ONE WINDOW PER NOTE. Two pop-outs open on the same note would each hold
// their own `lastCommitted` baseline and overwrite each other on autosave,
// and the officer would have no way to tell which one won. Re-opening a
// note that already has a window just focuses it.
const _noteWindows = new Map(); // `${caseNumber}::${noteId}` -> BrowserWindow

ipcMain.handle('open-note-window', async (event, caseNumber, noteId) => {
  const key = `${caseNumber}::${noteId}`;
  const existing = _noteWindows.get(key);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return true;
  }

  const noteWin = new BrowserWindow({
    width: 900,
    height: 700,
    title: `Note — Case ${caseNumber}`,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  _noteWindows.set(key, noteWin);
  _attachNoteCloseFlush(noteWin, caseNumber, noteId);
  noteWin.on('closed', () => {
    // Only drop the entry if it is still ours — a fast close/reopen could
    // otherwise evict the newer window's registration.
    if (_noteWindows.get(key) === noteWin) _noteWindows.delete(key);
  });

  noteWin.loadURL(
    `http://localhost:8000/note-popout.html?case=${encodeURIComponent(caseNumber)}` +
    `&note=${encodeURIComponent(noteId)}`
  );
  return true;
});

ipcMain.handle('note-get', async (event, caseNumber, noteId) => {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const safePayload = JSON.stringify(JSON.stringify({
    caseNumber: String(caseNumber),
    noteId: String(noteId)
  }));
  const js = `(async () => {
    const d = JSON.parse(${safePayload});
    const all = JSON.parse(localStorage.getItem('viperCaseNotes') || '{}');
    const list = all[d.caseNumber];
    if (!Array.isArray(list)) return null;
    // Note ids are Date.now() numbers, but they arrive over IPC as strings.
    const note = list.find(n => n && String(n.id) === d.noteId);
    if (!note) return null;
    let html = note.contentHtml || note.content || '';
    // Pictures pasted into a note live in the case folder, not in storage.
    // Read them back so the pop-out shows the note the way the officer
    // wrote it. If that fails the markup still arrives, just with the
    // pictures blank, and the references are preserved on save.
    try {
      if (typeof _noteImagesFromDisk === 'function') html = await _noteImagesFromDisk(html);
    } catch (_) {}
    return {
      contentHtml: html,
      title: typeof note.title === 'string' ? note.title : '',
      createdAt: note.createdAt || null
    };
  })()`;
  return await mainWindow.webContents.executeJavaScript(js);
});

// EVERY write to a note record comes through here — the pop-out's Save
// button, its five-minute autosave, the flush when its window closes, and
// the flush on app quit. Four callers, one writer; two write paths would
// drift the moment one of them grew a guard the other did not.
async function _noteWriteToMain(caseNumber, noteId, contentHtml, title) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  // `title` is optional: undefined means "leave the note's title alone"
  // (older pop-outs, and any caller that only knows the body). A string —
  // even '' — is the officer's title; '' removes it.
  const hasTitle = typeof title === 'string';
  const safePayload = JSON.stringify(JSON.stringify({
    caseNumber: String(caseNumber),
    noteId: String(noteId),
    contentHtml: String(contentHtml == null ? '' : contentHtml),
    hasTitle,
    title: hasTitle ? title.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : '',
    editedAt: new Date().toISOString()
  }));
  const js = `(() => {
    const d = JSON.parse(${safePayload});
    // The pop-out was handed its pictures hydrated so it could display
    // them. Strip them back to case-folder references before this goes
    // anywhere near storage, or saving from the pop-out would quietly put
    // every one of those megabytes back and re-fill the quota.
    try {
      if (typeof _CS !== 'undefined' && _CS && typeof _CS.blankHydrated === 'function') {
        d.contentHtml = _CS.blankHydrated(d.contentHtml);
      }
    } catch (_) {}
    const all = JSON.parse(localStorage.getItem('viperCaseNotes') || '{}');
    const list = all[d.caseNumber];
    if (!Array.isArray(list)) return false;
    const note = list.find(n => n && String(n.id) === d.noteId);
    if (!note) return false;

    // Nothing changed — say so and leave the record alone. The pop-out's
    // own beforeunload and the main-side close flush can both fire for the
    // same close, and without this the note would collect two identical
    // edit timestamps for one keystroke.
    if (note.contentHtml === d.contentHtml
        && (!d.hasTitle || (note.title || '') === d.title)) return true;

    note.contentHtml = d.contentHtml;
    delete note.content;
    if (d.hasTitle) { if (d.title) note.title = d.title; else delete note.title; }
    note.editHistory = Array.isArray(note.editHistory) ? note.editHistory : [];
    note.editHistory.push(d.editedAt);
    localStorage.setItem('viperCaseNotes', JSON.stringify(all));

    // Editing a note in the pop-out is case activity too: the dashboard's
    // Case Activity Timer measures from case.lastModified. Touch ONLY that
    // field (storage here, the in-memory copy below when it is open).
    try {
      const cases = JSON.parse(localStorage.getItem('viperCases') || '[]');
      let hit = false;
      if (Array.isArray(cases)) {
        for (const c of cases) {
          if (c && String(c.caseNumber) === d.caseNumber) { c.lastModified = d.editedAt; hit = true; }
        }
      }
      if (hit) localStorage.setItem('viperCases', JSON.stringify(cases));
    } catch (_) {}

    // The main window may be sitting on a DIFFERENT case, or on index.html,
    // in which case there is no in-memory copy to patch and the localStorage
    // write above is the whole job. These identifiers are top-level \`let\`
    // in a classic script, so they are NOT on window — read them bare and
    // let typeof guard the miss.
    let sameCase = false;
    try {
      sameCase = (typeof currentCase !== 'undefined' && currentCase
        && String(currentCase.caseNumber) === d.caseNumber);
    } catch (_) { sameCase = false; }

    // Keep the open page's in-memory case copy in step with the touch above,
    // so its next full save does not write the old date back.
    try {
      if (sameCase) currentCase.lastModified = d.editedAt;
      if (typeof cases !== 'undefined' && Array.isArray(cases)) {
        cases.forEach(c => { if (c && String(c.caseNumber) === d.caseNumber) c.lastModified = d.editedAt; });
      }
    } catch (_) {}

    if (sameCase) {
      try {
        if (typeof caseNotes !== 'undefined' && Array.isArray(caseNotes)) {
          const live = caseNotes.find(n => n && String(n.id) === d.noteId);
          if (live) {
            live.contentHtml = d.contentHtml;
            delete live.content;
            if (d.hasTitle) { if (d.title) live.title = d.title; else delete live.title; }
            live.editHistory = note.editHistory.slice();
            // The in-memory copy is what the list behind the pop-out paints
            // from, and it needs the pictures in it. Read them back and
            // repaint a second time when they land.
            try {
              if (typeof _noteImagesFromDisk === 'function' && typeof _CS !== 'undefined'
                  && _CS && live.contentHtml.indexOf(_CS.IMG_ATTR) !== -1) {
                _noteImagesFromDisk(live.contentHtml).then((h) => {
                  live.contentHtml = h;
                  const f2 = document.getElementById('noteForm');
                  const open2 = !!(f2 && !f2.classList.contains('hidden'));
                  if (!open2 && typeof currentTab !== 'undefined' && currentTab === 'notes'
                      && typeof renderTabContent === 'function') renderTabContent('notes');
                }).catch(() => {});
              }
            } catch (_) {}
          }
        }
      } catch (_) {}

      // Repaint so the officer sees the pop-out's text in the list behind it
      // — but NOT while the inline editor is open. A re-render tears the form
      // down, and if they had started a second note in it we would destroy
      // whatever they had typed. Stale list text is recoverable; typing is not.
      try {
        const f = document.getElementById('noteForm');
        const formOpen = !!(f && !f.classList.contains('hidden'));
        if (!formOpen && typeof currentTab !== 'undefined' && currentTab === 'notes'
            && typeof renderTabContent === 'function') {
          renderTabContent('notes');
        }
      } catch (_) {}
    }
    return true;
  })()`;
  return await mainWindow.webContents.executeJavaScript(js);
}

ipcMain.handle('note-save', async (event, caseNumber, noteId, contentHtml, title) =>
  await _noteWriteToMain(caseNumber, noteId, contentHtml, title));

// Closing the pop-out window saves the note.
//
// The pop-out has its own `beforeunload` handler, but that is not a
// guarantee: it fires an async IPC call, and the window teardown can kill
// the renderer before the call reaches this process. So the reliable flush
// lives here — hold the close, read the editor out of the still-live
// window, commit it, and only then let the window go.
const _noteFlushing = new WeakSet();
const _noteFlushed = new WeakSet();

// Reads the pop-out's editor and commits it. Resolves either way: a failed
// save must never leave the officer with a window that will not close.
async function _flushNoteWindow(noteWin) {
  const id = noteWin && noteWin._viperNote;
  if (!id) return;
  try {
    if (noteWin.isDestroyed() || noteWin.webContents.isDestroyed()) return;
    const read = await noteWin.webContents.executeJavaScript(`(() => {
      try {
        // isDirty() stays false until loadNote() has run, and the pop-out
        // never marks a missing note loaded — so an unloaded window, or one
        // whose note was deleted in the main window, can never write an
        // empty string over a real record.
        if (typeof isDirty !== 'function' || !isDirty()) return null;
        const ed = document.getElementById('editor');
        if (!ed) return null;
        const t = document.getElementById('noteTitle');
        return { html: ed.innerHTML.trim(), title: t ? String(t.value) : undefined };
      } catch (_) { return null; }
    })()`);
    // A plain string is an older pop-out (body only, title left alone).
    const html = typeof read === 'string' ? read : (read && typeof read.html === 'string' ? read.html : null);
    const title = read && typeof read === 'object' && typeof read.title === 'string' ? read.title : undefined;
    if (typeof html === 'string') {
      await _noteWriteToMain(id.caseNumber, id.noteId, html, title);
    }
  } catch (_) { /* never block a close or a quit on a save failure */ }
}

function _attachNoteCloseFlush(noteWin, caseNumber, noteId) {
  noteWin._viperNote = { caseNumber: String(caseNumber), noteId: String(noteId) };
  noteWin.on('close', (e) => {
    // Our own second pass, or a re-click while the first flush is still
    // running. Either way, do not start another one.
    if (_noteFlushed.has(noteWin)) return;
    if (_noteFlushing.has(noteWin)) { e.preventDefault(); return; }
    if (noteWin.webContents.isDestroyed()) return;

    e.preventDefault();
    _noteFlushing.add(noteWin);
    _flushNoteWindow(noteWin).then(() => {
      _noteFlushed.add(noteWin);
      _noteFlushing.delete(noteWin);
      if (!noteWin.isDestroyed()) noteWin.close();
    });
  });
}

// Quitting with a pop-out open must not lose the note either. Window close
// order on quit is not guaranteed, and the note record lives in the MAIN
// window's localStorage — so flush every pop-out here, while that window is
// still alive. Bounded by a timeout: a wedged save must never wedge the
// quit, and losing a few seconds of typing beats an app that will not exit.
let _noteQuitFlushDone = false;
app.on('before-quit', (e) => {
  if (_noteQuitFlushDone) return;
  const open = [];
  for (const win of _noteWindows.values()) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) open.push(win);
  }
  if (!open.length) { _noteQuitFlushDone = true; return; }

  e.preventDefault();
  Promise.race([
    Promise.all(open.map(w => _flushNoteWindow(w))),
    new Promise(r => setTimeout(r, 3000))
  ]).then(() => {
    _noteQuitFlushDone = true;
    app.quit();
  });
});

// --- RMS PDF Import ---
ipcMain.handle('select-rms-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import RMS Reports',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'PDF Reports', extensions: ['pdf'] }]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths;
});

// Cyber Tips import: the report PDF, or the ZIP the ICAC Data System sends.
ipcMain.handle('select-cybertip-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import CyberTip Reports',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'CyberTip PDF or ZIP', extensions: ['pdf', 'zip'] },
      { name: 'PDF Reports', extensions: ['pdf'] },
      { name: 'ZIP Archives', extensions: ['zip'] }
    ]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths;
});

ipcMain.handle('select-dmv-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import DMV Printout',
    properties: ['openFile'],
    filters: [{ name: 'PDF Documents', extensions: ['pdf'] }]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// Read an arbitrary file as a base64 data URL. Used by the DMV import to
// persist the original PDF onto the suspect / victim / witness / involved
// person object so the user can re-open or attach it to an OPS plan later.
ipcMain.handle('read-file-as-data-url', async (event, filePath) => {
  try {
    const buf = fs.readFileSync(filePath);
    const ext = (path.extname(filePath) || '').toLowerCase();
    const mime = ext === '.pdf' ? 'application/pdf'
      : ext === '.png' ? 'image/png'
      : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
      : 'application/octet-stream';
    return {
      fileName: path.basename(filePath),
      fileSize: buf.length,
      fileType: mime,
      fileData: `data:${mime};base64,${buf.toString('base64')}`,
    };
  } catch (err) {
    console.error('read-file-as-data-url error:', err);
    throw err;
  }
});

// A PDF that already lives in a case's Evidence folder is stored ENCRYPTED
// when Field Security is on. Handing those bytes to a PDF reader gives
// garbage and the importer reports "not a CyberTip PDF" (or worse, nothing).
// Plain files come back unchanged, byte for byte.
function _readPdfBytesForImport(filePath) {
  const raw = fs.readFileSync(filePath);
  const isEnc = raw.length >= 6 && raw[0] === 0x56 && raw[1] === 0x49 && raw[2] === 0x50
             && raw[3] === 0x45 && raw[4] === 0x4E && raw[5] === 0x43;           // "VIPENC"
  if (!isEnc) return raw;
  if (!security || !security.isUnlocked()) {
    const e = new Error('This file is protected by Field Security. Unlock VIPER and try again.');
    e.code = 'VIPER_LOCKED';
    throw e;
  }
  return security.decryptBuffer(raw);
}

ipcMain.handle('extract-pdf-text', async (event, source) => {
  try {
    const pdfParse = require('pdf-parse');
    // `source` is a file path, or { zipPath, entryName, inZip } for a PDF
    // inside a ZIP (a CyberTip as the ICAC Data System sends it). Only the
    // read changes; everything below works on the bytes.
    let dataBuffer, filePath;
    if (source && typeof source === 'object') {
      const got = await require('./modules/_shared/evidence-zip')
        .readEvidenceZipEntry(source.zipPath, source.entryName, source.inZip || '', security);
      dataBuffer = got.bytes;
      filePath = got.name;
    } else {
      filePath = source;
      dataBuffer = _readPdfBytesForImport(filePath);
    }
    const data = await pdfParse(dataBuffer);

    // Check if text looks garbled (Type3 custom fonts) — test for common readable keywords
    const readable = /[A-Za-z]{3,}/.test(data.text) &&
      (/\b(?:Name|DOB|Dob|OLN|DLN?|SSN|Sex|Height|Weight|Address|License|Incident|Event|Offense|Suspect|Victim|Witness|Narrative|Report)\b/i.test(data.text));

    // Secondary check: some PDFs pass readability but have spaces stripped in body text
    // (form labels are fine, narrative text is garbled like "OnNovember30th,2025,...")
    let spacesStripped = false;
    if (readable) {
      // Counts NO-BREAK SPACES as spaces: an Apache Junction narrative
      // separates words with U+00A0, and one such line used to send the whole
      // document down the MuPDF route. See modules/rms/pdf-text-gate.js.
      spacesStripped = require('./modules/rms/pdf-text-gate.js').looksSpaceStripped(data.text);
    }

    if (readable && !spacesStripped) {
      return {
        text: data.text,
        numPages: data.numpages,
        info: data.info || {},
        fileName: path.basename(filePath)
      };
    }

    // Garbled text detected — fall back to MuPDF render + Tesseract OCR
    console.log('PDF text garbled (Type3 font), falling back to OCR...');
    const mupdf = await import('mupdf');

    // First try MuPDF's own text extraction (much faster than OCR)
    const doc = mupdf.Document.openDocument(dataBuffer, 'application/pdf');
    const numPages = doc.countPages();

    /*
     * ADDITIVE `pages[]`: collect per-page text as an array and join it to
     * build `text`, instead of string-appending as we go. `text` comes out
     * BYTE-IDENTICAL (the old loop was `text += pageText + '\n'`, which is
     * exactly `arr.join('\n') + '\n'`), but callers that want to know which
     * PDF page a line came from no longer have to guess.
     *
     * This matters: the Arkansas NIBRS importer used to infer page breaks
     * from the form's own printed "INCIDENT REPORT" / "CONTINUATION PAGE"
     * banner. On a scan where that banner is a rotated margin element it
     * OCRs as punctuation, nine PDF pages collapsed into five logical ones,
     * and every page-addressed recovery pass (sparse-OCR name recovery,
     * banded narrative re-read) was then pointed at the wrong page.
     *
     * The pdf-parse fast tier above returns NO `pages` key — pdf-parse has
     * no per-page split. Consumers must treat `pages` as optional.
     */
    const pageTexts = [];
    for (let i = 0; i < numPages; i++) {
      const page = doc.loadPage(i);
      const stext = page.toStructuredText();
      pageTexts.push(stext.asText());
    }
    const mupdfText = pageTexts.join('\n') + '\n';

    // Check if MuPDF text is usable (has proper spacing)
    const mupdfLongLines = mupdfText.split('\n').filter(l => l.length > 60);
    const mupdfSpaceOk = mupdfLongLines.length === 0 || mupdfLongLines.filter(l => {
      const sr = (l.match(/ /g) || []).length / l.length;
      return sr >= 0.02;
    }).length > mupdfLongLines.length * 0.5;

    if (mupdfSpaceOk && /[A-Za-z]{3,}/.test(mupdfText)) {
      console.log('MuPDF text extraction succeeded');
      return {
        text: mupdfText,
        pages: pageTexts.length === numPages ? pageTexts : undefined,
        numPages,
        info: data.info || {},
        fileName: path.basename(filePath)
      };
    }

    // MuPDF text also bad — full OCR fallback
    console.log('MuPDF text also garbled, falling back to Tesseract OCR...');
    const Tesseract = (await import('tesseract.js')).default;

    const ocrPages = [];
    for (let i = 0; i < numPages; i++) {
      const page = doc.loadPage(i);
      const matrix = mupdf.Matrix.scale(300 / 72, 300 / 72);
      const pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
      const pngBuf = pixmap.asPNG();
      const result = await Tesseract.recognize(Buffer.from(pngBuf), 'eng');
      ocrPages.push(result.data.text);
    }

    /* Clean common OCR artifacts. Applied PER PAGE so that `pages[i]` and the
     * corresponding slice of `text` stay identical — all three replacements
     * are intra-line, so per-page application is equivalent to applying them
     * to the joined string. */
    const cleanOcr = (s) => String(s)
      .replace(/©/g, '0')                 // © misread as 0
      .replace(/\(([A-Z])0\)/g, '($1O)')  // state code: (C0) → (CO)
      .replace(/['']/g, "'");             // smart quotes

    for (let i = 0; i < ocrPages.length; i++) ocrPages[i] = cleanOcr(ocrPages[i]);
    const ocrText = ocrPages.join('\n') + '\n';

    return {
      text: ocrText,
      pages: ocrPages.length === numPages ? ocrPages : undefined,
      numPages,
      info: data.info || {},
      fileName: path.basename(filePath),
      ocr: true
    };
  } catch (error) {
    console.error('PDF parse error:', error);
    throw error;
  }
});

// --- Alternate-segmentation OCR for specific PDF pages (ADDITIVE — used only
// by the Arkansas NIBRS incident-report importer).
//
// `extract-pdf-text` above is UNCHANGED and still the only path used by every
// other RMS format. It OCRs through tesseract.js's default page segmentation
// (PSM 6, single uniform block), which preserves row/column layout — necessary
// for label->value association — but it drops text in two known ways on the
// Arkansas form:
//   * PSM 11 (sparse text) is needed to read the typed NAME inside the dense
//     "Others Involved" blocks on the continuation page. Only the name is
//     taken from it; sparse mode destroys column alignment.
//   * PSM 3 (full auto segmentation) is needed to read short trailing
//     narrative rows that PSM 6 silently discards. Only lines the primary
//     pass is missing are merged in; PSM 3 scrambles the surrounding columns.
// Either way this runs over a handful of pages only, never the whole document.
ipcMain.handle('ocr-pdf-pages-sparse', async (event, filePath, pages, psm) => {
  const out = {};
  try {
    const wanted = Array.from(new Set((pages || [])
      .map(n => parseInt(n, 10))
      .filter(n => Number.isInteger(n) && n > 0)))
      .slice(0, 12);                       // hard cap: this is an OCR pass per page
    if (!wanted.length) return { ok: true, pages: out };

    // Allow-listed segmentation modes only — anything else falls back to sparse.
    const mode = ['3', '4', '6', '11', '12'].includes(String(psm)) ? String(psm) : '11';

    const dataBuffer = _readPdfBytesForImport(filePath);
    const mupdf = await import('mupdf');
    const Tesseract = (await import('tesseract.js')).default;
    const doc = mupdf.Document.openDocument(dataBuffer, 'application/pdf');
    const numPages = doc.countPages();

    const worker = await Tesseract.createWorker('eng');
    try {
      // NOTE: in tesseract.js v7 passing tessedit_pageseg_mode as the 4th
      // argument of recognize() is silently ignored. It must be set here.
      await worker.setParameters({ tessedit_pageseg_mode: mode });
      for (const pageNo of wanted) {
        if (pageNo > numPages) continue;
        const page = doc.loadPage(pageNo - 1);
        const matrix = mupdf.Matrix.scale(300 / 72, 300 / 72);
        const pixmap = page.toPixmap(matrix, mupdf.ColorSpace.DeviceRGB, false, true);
        const result = await worker.recognize(Buffer.from(pixmap.asPNG()));
        out[String(pageNo)] = String((result && result.data && result.data.text) || '')
          .replace(/©/g, '0')
          .replace(/\(([A-Z])0\)/g, '($1O)')
          .replace(/['']/g, "'");
      }
    } finally {
      try { await worker.terminate(); } catch (_) { /* ignore */ }
    }
    return { ok: true, pages: out, psm: mode };
  } catch (error) {
    // Never fail the import because the supplementary pass failed — the caller
    // simply keeps whatever the primary extraction read.
    console.error('ocr-pdf-pages-sparse error:', error);
    return { ok: false, pages: out, error: String((error && error.message) || error) };
  }
});

// --- Ruled-grid (banded) OCR for specific PDF pages (ADDITIVE — used only by
// the Arkansas NIBRS incident-report importer).
//
// `extract-pdf-text` and `ocr-pdf-pages-sparse` above are UNCHANGED.
//
// The sparse pass repairs a page the primary read MOSTLY got.  It cannot
// repair a page the primary read lost entirely, which is what happens when the
// form prints the narrative into a ruled grid with a horizontal rule on each
// text baseline — Tesseract merges the rule with the glyphs.  On a real report
// the two narrative pages OCR'd to 476 and 201 characters while every other
// page read 2.6k-6.2k, and the officer saw a card full of "A / ER / EE / ___".
//
// modules/rms/band-ocr.js re-reads such a page row by row, using the printed
// rules as the line boundaries (PSM 7 per band).  See that file for the
// measurements.  Deciding whether the result is good enough to REPLACE the
// primary read belongs to the parser, not here.
ipcMain.handle('ocr-pdf-pages-banded', async (event, filePath, pages) => {
  try {
    const bandOcr = require('./modules/rms/band-ocr.js');
    const mupdf = await import('mupdf');
    const Tesseract = (await import('tesseract.js')).default;
    const res = await bandOcr.bandOcrPages({
      data: _readPdfBytesForImport(filePath),
      pages: pages || [],
      mupdf: mupdf,
      Tesseract: Tesseract
    });
    return { ok: true, pages: res.pages };
  } catch (error) {
    // Never fail the import because the supplementary pass failed — the caller
    // simply keeps whatever the primary extraction read.
    console.error('ocr-pdf-pages-banded error:', error);
    return { ok: false, pages: {}, error: String((error && error.message) || error) };
  }
});

// --- Re-read a PDF's own text layer in VISUAL order (ADDITIVE).
//
// `extract-pdf-text` above is UNCHANGED and remains the only text path for
// every format. This handler exists for one specific failure it cannot fix.
//
// A flattened fillable PDF usually writes all of its printed form labels into
// the content stream first and the typed-in values afterwards. Every extractor
// that walks the stream in order — pdf-parse and MuPDF's own asText() both do
// — hands back a page whose labels and values are hundreds of characters
// apart, with any prose on the page in the wrong order. On a real Arkansas
// incident report (26-0905455) that cost the import the entire victim record
// and moved the first line of the officer's narrative to the end of it.
//
// MuPDF's structured text carries a bounding box per line, so the page can be
// put back into reading order. modules/rms/pdf-rows.js does that arithmetic
// and is tested on its own; this handler only feeds it.
//
// A scanned document has no text layer, so it rebuilds to nothing and the
// caller falls straight through to the existing OCR path. Every Arkansas
// report validated in the field so far is a pure scan.
ipcMain.handle('pdf-page-rows', async (event, filePath) => {
  try {
    const pdfRows = require('./modules/rms/pdf-rows.js');
    const mupdf = await import('mupdf');
    const doc = mupdf.Document.openDocument(fs.readFileSync(filePath), 'application/pdf');
    const numPages = doc.countPages();
    if (numPages > 60) return { ok: false, pages: [], error: 'too many pages' };

    const stext = [];
    for (let i = 0; i < numPages; i++) {
      try {
        stext.push(JSON.parse(doc.loadPage(i).toStructuredText().asJSON()));
      } catch (_) {
        stext.push(null);                 // a page that will not parse rebuilds to ''
      }
    }
    const pages = pdfRows.buildPages(stext);
    return { ok: true, pages: pages };
  } catch (error) {
    // Never fail an import because this pass failed — the caller keeps
    // whatever the primary extraction read.
    console.error('pdf-page-rows error:', error);
    return { ok: false, pages: [], error: String((error && error.message) || error) };
  }
});

// --- Case Export / Import ---

const VcasePackage = require('./modules/_shared/vcase-package.js');

/** Total size and file count of one case folder, for the export dialog.
 *  The officer should know whether they are about to make a 4 MB file or a
 *  6 GB one BEFORE they click, not after a ten-minute wait. */
ipcMain.handle('case-files-summary', async (_e, caseNumber) => {
  const root = path.join(casesDir, String(caseNumber || ''));
  let files = 0, bytes = 0;
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { walk(full); continue; }
      if (!e.isFile()) continue;
      try { bytes += fs.statSync(full).size; files++; } catch (_) { /* unreadable; not counted */ }
    }
  };
  if (!caseNumber || !fs.existsSync(root)) return { exists: false, files: 0, bytes: 0 };
  walk(root);
  return { exists: true, files, bytes };
});

/**
 * Export a case package.
 *
 * Three shapes come out of here, and which one you get depends only on what
 * the officer asked for:
 *
 *   data only, no password  → a bare .vcase JSON file, byte-compatible with
 *                             every VIPER that has ever shipped
 *   files and/or password   → a .vcase v2 ZIP, sealed if a password was set
 *
 * Keeping the plain-JSON shape for the simplest case is deliberate. It means
 * handing a data-only case to a colleague who has not updated yet still
 * works. A package with files in it could never have been read by an older
 * version anyway, so there is nothing to preserve there.
 *
 * WHAT CHANGED, AND WHY IT MATTERS: this used to seal every export with the
 * EXPORTING machine's Field Security key. That key is derived from that one
 * officer's vault password and a salt that never leaves their computer, so
 * the resulting file could not be opened by the detective it was sent to —
 * or by the sender themselves after a security reset. Exports are no longer
 * sealed with the vault key. If the officer wants the file protected in
 * transit they set an export password, which is derived from what they type
 * and travels with nothing.
 */
ipcMain.handle('save-case-export', async (event, opts) => {
  const { fileName, data, caseNumber, includeFiles, password, officer, manifestNote } = (opts || {});
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Case Package',
    defaultPath: fileName,
    filters: [{ name: 'VIPER Case Package', extensions: ['vcase'] }]
  });
  restoreFocus();
  if (result.canceled || !result.filePath) return null;

  const filePath = result.filePath;
  const pw = (typeof password === 'string' && password.length) ? password : null;
  const wantFiles = includeFiles === true && !!caseNumber;

  // ── the simple shape ────────────────────────────────────────────────
  if (!wantFiles && !pw) {
    fs.writeFileSync(filePath, Buffer.from(data, 'utf-8'));
    return { filePath, format: 'json', sealed: false, files: 0, bytes: 0, skipped: [] };
  }

  // ── the v2 ZIP ──────────────────────────────────────────────────────
  // Case files go in DECRYPTED, for the same reason the .vbak backup does:
  // the key that would unwrap them does not travel with the package. If
  // Field Security is on and locked we cannot decrypt them, so we refuse
  // rather than ship unreadable bytes labelled as evidence.
  if (wantFiles && security && security.isEnabled() && !security.isUnlocked()) {
    throw new Error('Field Security is locked — unlock it before exporting a case with its files, '
      + 'otherwise the files cannot be read by whoever you send them to.');
  }
  const canDecryptInner = !!(security && security.isUnlocked());

  const archiver = (() => { try { return require('archiver'); } catch { return null; } })();
  if (!archiver) throw new Error('Cannot build the package — the archive library is unavailable.');

  const HASH_MAX_BYTES = 256 * 1024 * 1024;
  const manifestRows = [];
  const skipped = [];
  let fileCount = 0, logicalBytes = 0;

  const sha256Of = (full, size) => {
    if (size != null && size > HASH_MAX_BYTES) return { hash: '', note: 'not hashed (over 256 MB)' };
    let fd = null;
    try {
      fd = fs.openSync(full, 'r');
      const h = crypto.createHash('sha256');
      const buf = Buffer.alloc(1024 * 1024);
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        h.update(buf.subarray(0, n));
      }
      return { hash: h.digest('hex'), note: '' };
    } catch (e) {
      return { hash: '', note: 'not hashed (' + e.message + ')' };
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    }
  };

  return await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(filePath);
    const archive = archiver('zip', { zlib: { level: 6 } }); // 9 wedges on multi-GB

    let seal = null;
    let settled = false;
    const settle = (fn, val) => { if (!settled) { settled = true; fn(val); } };

    output.on('close', () => {
      try {
        // The GCM tag is only available once the cipher has finished, so it
        // is appended after the stream closes. That is why the sealed layout
        // puts the tag at the END of the file rather than in the header.
        if (seal) fs.appendFileSync(filePath, seal.tag());
      } catch (e) {
        return settle(reject, new Error('Export sealed but could not be finished: ' + e.message));
      }
      let bytes = 0;
      try { bytes = fs.statSync(filePath).size; } catch (_) {}
      console.log(`[save-case-export] wrote ${bytes} bytes; files=${fileCount} skipped=${skipped.length} sealed=${!!seal}`);
      settle(resolve, {
        filePath, format: 'zip', sealed: !!seal,
        files: fileCount, bytes, logicalBytes, skipped
      });
    });
    output.on('error', (e) => settle(reject, e));
    archive.on('error', (e) => { try { output.destroy(); } catch (_) {} settle(reject, e); });
    archive.on('warning', (e) => console.warn('[save-case-export] archive warning:', e && e.message));

    try {
      if (pw) {
        seal = VcasePackage.createSeal(pw);
        output.write(seal.header);
        archive.pipe(seal.cipher).pipe(output);
      } else {
        archive.pipe(output);
      }
    } catch (e) {
      return settle(reject, e);
    }

    try {
      archive.append(Buffer.from(data, 'utf-8'), { name: VcasePackage.DATA_ENTRY });

      if (wantFiles) {
        const root = path.join(casesDir, String(caseNumber));
        const walk = (dir, rel) => {
          let entries;
          try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
          catch (e) { skipped.push({ path: rel || '.', reason: e.message }); return; }
          for (const entry of entries) {
            const full = path.join(dir, entry.name);
            const relPath = rel ? `${rel}/${entry.name}` : entry.name;
            if (entry.isDirectory()) { walk(full, relPath); continue; }
            if (!entry.isFile()) continue;
            const archiveName = `${VcasePackage.FILES_PREFIX}${caseNumber}/${relPath}`;
            try {
              let stat = null;
              try { stat = fs.statSync(full); } catch (_) {}
              // Cheap 8-byte sniff rather than reading a multi-GB file to
              // find out whether it is encrypted.
              const fd = fs.openSync(full, 'r');
              const head = Buffer.alloc(8);
              const readN = fs.readSync(fd, head, 0, 8, 0);
              fs.closeSync(fd);
              const encrypted = readN >= 6 && isVipencBuffer(head);

              if (encrypted) {
                if (!canDecryptInner) { skipped.push({ path: relPath, reason: 'locked' }); continue; }
                const plain = security.decryptBuffer(fs.readFileSync(full));
                archive.append(plain, { name: archiveName });
                manifestRows.push({
                  archived: archiveName, original: relPath, module: relPath.split('/')[0] || 'Case',
                  bytes: plain.length,
                  sha256: crypto.createHash('sha256').update(plain).digest('hex'),
                  note: 'decrypted from VIPER Field Security on export'
                });
                fileCount++; logicalBytes += plain.length;
              } else {
                // Streamed from disk — no JS-heap cost for large media.
                archive.file(full, { name: archiveName });
                const h = sha256Of(full, stat ? stat.size : null);
                manifestRows.push({
                  archived: archiveName, original: relPath, module: relPath.split('/')[0] || 'Case',
                  bytes: stat ? stat.size : '', sha256: h.hash, note: h.note
                });
                fileCount++; logicalBytes += stat ? stat.size : 0;
              }
            } catch (e) {
              skipped.push({ path: relPath, reason: e.message });
            }
          }
        };
        if (fs.existsSync(root)) walk(root, '');

        archive.append(
          VcasePackage.manifestCsv(manifestRows, officer || {}, caseNumber),
          { name: VcasePackage.MANIFEST_ENTRY }
        );
      }

      if (manifestNote) archive.append(String(manifestNote), { name: 'READ ME FIRST.txt' });

      archive.finalize();
    } catch (e) {
      settle(reject, e);
    }
  });
});

/**
 * Read the data half of a v2 package, prompting-free. Called a second time
 * with a password once the renderer has asked for one.
 *
 * Returns { ok: true, package, sealed, hasFiles, fileCount } or
 * { ok: false, reason } with a machine-readable reason, so the renderer can
 * tell "wrong password" from "this was made by a newer VIPER" and say the
 * right thing instead of a generic failure.
 */
ipcMain.handle('vcase-read', async (_e, { filePath, password }) => {
  const AdmZip = require('adm-zip');
  let raw;
  let wasSealed = false;
  try { raw = fs.readFileSync(filePath); }
  catch (e) { return { ok: false, reason: 'unreadable', detail: e.message }; }

  if (VcasePackage.isSealed(raw)) {
    wasSealed = true;
    if (typeof password !== 'string' || !password.length) {
      return { ok: false, reason: VcasePackage.ERR_PASSWORD, sealed: true };
    }
    const opened = VcasePackage.openBuffer(raw, password);
    if (!opened.ok) return { ok: false, reason: opened.reason, sealed: true, version: opened.version };
    raw = opened.data;
  }

  if (!VcasePackage.looksLikeZip(raw)) {
    // An unsealed, non-ZIP .vcase is a v1 JSON file. Hand it back as-is.
    try {
      return { ok: true, sealed: wasSealed, hasFiles: false, fileCount: 0,
        package: JSON.parse(raw.toString('utf-8')) };
    } catch (e) { return { ok: false, reason: 'not_a_package', detail: e.message }; }
  }

  let zip;
  try { zip = new AdmZip(raw); } catch (e) { return { ok: false, reason: 'damaged', detail: e.message }; }
  const entry = zip.getEntries().find(x => x.entryName === VcasePackage.DATA_ENTRY);
  if (!entry) return { ok: false, reason: 'missing_data' };
  let pkg;
  try { pkg = JSON.parse(entry.getData().toString('utf-8')); }
  catch (e) { return { ok: false, reason: 'damaged', detail: e.message }; }

  const fileCount = zip.getEntries()
    .filter(x => !x.isDirectory && x.entryName.indexOf(VcasePackage.FILES_PREFIX) === 0).length;
  return { ok: true, sealed: wasSealed, hasFiles: fileCount > 0, fileCount, package: pkg };
});

/**
 * Land the case files from a v2 package into this machine's case folder.
 *
 * Deliberately NEVER overwrites. A package being imported into an existing
 * case can carry a file with the same name as one the host detective already
 * has, and silently replacing their copy with somebody else's is how evidence
 * stops matching the report that describes it. An identical file (same
 * SHA-256) is skipped; a different one is written alongside under a suffixed
 * name and reported back, so the caller can point the imported record at the
 * name that was actually used.
 */
ipcMain.handle('vcase-extract-files', async (_e, { filePath, password, caseNumber }) => {
  const AdmZip = require('adm-zip');
  if (!caseNumber) return { ok: false, reason: 'no_case_number' };

  let raw;
  try { raw = fs.readFileSync(filePath); }
  catch (e) { return { ok: false, reason: 'unreadable', detail: e.message }; }

  if (VcasePackage.isSealed(raw)) {
    const opened = VcasePackage.openBuffer(raw, password || '');
    if (!opened.ok) return { ok: false, reason: opened.reason };
    raw = opened.data;
  }
  if (!VcasePackage.looksLikeZip(raw)) return { ok: true, written: 0, identical: 0, renamed: [], failed: [] };

  let zip;
  try { zip = new AdmZip(raw); } catch (e) { return { ok: false, reason: 'damaged', detail: e.message }; }

  // Re-encrypt on the way to disk if THIS machine's Field Security is on,
  // so imported files land in the same shape as everything else here.
  const reEncrypt = !!(security && security.isEnabled() && security.isUnlocked());
  const root = path.join(casesDir, String(caseNumber));

  let written = 0, identical = 0;
  const renamed = [], failed = [];

  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const rel = VcasePackage.caseFileRelPath(entry.entryName);
    if (!rel) {
      // Either not a case file (supplement.json, MANIFEST.csv) or a path
      // that tried to climb out of the case folder. Both are skipped; the
      // second is worth saying out loud.
      if (entry.entryName.indexOf(VcasePackage.FILES_PREFIX) === 0) {
        failed.push({ path: entry.entryName, reason: 'unsafe path — not written' });
      }
      continue;
    }
    let data;
    try { data = entry.getData(); } catch (e) { failed.push({ path: rel, reason: e.message }); continue; }

    const dest = path.join(root, rel);
    try { fs.mkdirSync(path.dirname(dest), { recursive: true }); }
    catch (e) { failed.push({ path: rel, reason: e.message }); continue; }

    let target = dest;
    if (fs.existsSync(dest)) {
      let existingPlain = null;
      try {
        const cur = fs.readFileSync(dest);
        existingPlain = (security && security.isUnlocked() && security.isEncryptedBuffer(cur))
          ? security.decryptBuffer(cur) : cur;
      } catch (_) { existingPlain = null; }
      if (existingPlain && existingPlain.equals(data)) { identical++; continue; }
      const ext = path.extname(rel);
      const stem = rel.slice(0, rel.length - ext.length);
      let n = 2;
      let candidate = path.join(root, stem + ' (' + n + ')' + ext);
      while (fs.existsSync(candidate) && n < 1000) {
        n++;
        candidate = path.join(root, stem + ' (' + n + ')' + ext);
      }
      target = candidate;
      renamed.push({ from: rel, to: path.relative(root, candidate).replace(/\\/g, '/') });
    }

    try {
      fs.writeFileSync(target, reEncrypt ? security.encryptBuffer(data) : data);
      written++;
    } catch (e) {
      failed.push({ path: rel, reason: e.message });
    }
  }

  console.log(`[vcase-extract-files] case ${caseNumber}: written=${written} identical=${identical} renamed=${renamed.length} failed=${failed.length}`);
  return { ok: true, written, identical, renamed, failed, reEncrypted: reEncrypt };
});

// --- Export DA Package (ZIP with PDF + evidence files) ---
// `assist` is present only when the case is flagged as an assist — supplemental
// work done on another detective's case. It changes three things and nothing
// else: the package gets a single named root folder instead of loose top-level
// folders, it carries a MANIFEST.csv identifying every file as this officer's
// work product, and the dialog/PDF names say Assist Package. The DA-export path
// is left byte-for-byte as it was; it is field-validated and not worth
// perturbing to save a few lines here.
ipcMain.handle('save-da-export', async (event, { fileName, pdfBytes, caseNumber, excludeCsam, csamTags, nonDiscoverableTags, nonDiscoverableCanvasFiles, nonDiscoverableFieldWorkFiles, assist, folders, report }) => {
  const assistInfo = (assist && typeof assist === 'object') ? assist : null;
  const result = await dialog.showSaveDialog(mainWindow, {
    title: assistInfo ? 'Save Assist Package' : 'Save DA Export Package',
    defaultPath: fileName,
    filters: [{ name: 'ZIP Archive', extensions: ['zip'] }]
  });
  restoreFocus();
  if (result.canceled || !result.filePath) return null;

  // Normalize CSAM-exclusion inputs from the renderer.
  const csamExclude = !!excludeCsam;
  const csamSkipSet = new Set(
    (Array.isArray(csamTags) ? csamTags : [])
      .filter(t => typeof t === 'string' && t.length > 0)
  );
  const csamSkippedLog = [];
  // Folders left out because they are the officer's own working drafts
  // (Warrants/Working) — work product, not withheld evidence. Kept apart
  // from csamSkippedLog so the manifest never reads them as withheld.
  const workProductOmitted = [];

  // Non-discoverable (investigative-only) evidence: ALWAYS excluded from the
  // ZIP, independent of the CSAM toggle. Matched by evidence-tag folder name.
  const nonDiscoverableSkipSet = new Set(
    (Array.isArray(nonDiscoverableTags) ? nonDiscoverableTags : [])
      .filter(t => typeof t === 'string' && t.length > 0)
  );

  // Area Canvas media carries the same per-item Discovery Status flag, but
  // it is stored as flat files rather than tag folders, so it is withheld
  // by file name.
  const nonDiscoverableCanvasSet = new Set(
    (Array.isArray(nonDiscoverableCanvasFiles) ? nonDiscoverableCanvasFiles : [])
      .filter(t => typeof t === 'string' && t.length > 0)
  );

  // Field Work media is the same idea in a different folder: flat files
  // carrying their own Discovery Status flag. Kept as a SEPARATE set rather
  // than merged with the canvass one, because the two folders are walked
  // separately and a name collision across them would silently withhold the
  // wrong file.
  const nonDiscoverableFieldWorkSet = new Set(
    (Array.isArray(nonDiscoverableFieldWorkFiles) ? nonDiscoverableFieldWorkFiles : [])
      .filter(t => typeof t === 'string' && t.length > 0)
  );

  const archiver = (() => {
    try { return require('archiver'); } catch { return null; }
  })();

  // Walk a directory tree and stream each file into the archive.
  // - Plain (unencrypted) files: stream directly from disk via archive.file()
  //   to avoid loading hundreds of MB into RAM.
  // - VIPENC-encrypted files: when security is unlocked, decrypt to a buffer
  //   (these files are individually small enough). When LOCKED, skip — they
  //   can't be read by the DA without the key anyway, and including the
  //   ciphertext is misleading.
  // - Per-file try/catch so one bad file can't take down the whole export.
  const log = [];
  let okCount = 0, skipCount = 0, errCount = 0, totalBytes = 0;

  // PER-ITEM EXPORT RECORD. With `report: true` the handler resolves with
  // what actually went into the ZIP for each evidence folder (one folder per
  // evidence tag), not just the ZIP path. The renderer stamps that onto each
  // evidence item, and it is what later allows the officer to remove the
  // original files from the case folder: only an item whose every file made
  // it into a completed export counts as backed up. Older callers omit the
  // flag and still receive the plain path.
  const wantReport = report === true;
  const evidenceFolderStats = {};
  const evidenceQueued = new Map(); // resolved path -> evidence folder
  let unattributedWarnings = 0;
  const folderStat = (top) => evidenceFolderStats[top]
    || (evidenceFolderStats[top] = { added: 0, skipped: 0, errors: 0, bytes: 0 });

  const isVipencBuffer = (buf) => {
    if (!buf || buf.length < 6) return false;
    return buf[0] === 0x56 && buf[1] === 0x49 && buf[2] === 0x50
        && buf[3] === 0x45 && buf[4] === 0x4E && buf[5] === 0x43;
  };

  // Path-length safety:
  // Windows file copy/extract uses MAX_PATH (260) for non-prefixed paths. The
  // Downloads-destination + in-zip relative path together must stay under that
  // limit, or Windows Explorer's unzip fails with 0x80010135 "Path too long".
  // Strategy: cap each path COMPONENT (basename or directory name) at 80 chars.
  // If a component is longer, replace its middle with a short content hash so
  // the result remains stable across re-exports of the same file.
  const crypto = require('crypto');
  const MAX_COMPONENT_LEN = 80; // safe leaf-name length on extraction
  const renameLog = [];
  const shortenComponent = (name) => {
    if (!name || name.length <= MAX_COMPONENT_LEN) return name;
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    const safeExt = ext.length > 12 ? '' : ext; // weird "ext" longer than 12 chars → treat as part of name
    const hash = crypto.createHash('sha1').update(name, 'utf8').digest('hex').slice(0, 8);
    // Reserve: hash (8) + separator '~' (1) + ext
    const keep = Math.max(8, MAX_COMPONENT_LEN - 9 - safeExt.length);
    const newName = `${stem.slice(0, keep)}~${hash}${safeExt}`;
    renameLog.push({ original: name, archived: newName });
    return newName;
  };
  const sanitizeArchiveRel = (relPath) => relPath.split('/').map(shortenComponent).join('/');

  // ── Assist package: one named root folder, and a manifest of provenance ──
  // The lead detective receives a ZIP from someone else's machine. A single
  // root folder means it cannot scatter over their own Evidence/Warrants
  // folders when they extract, and the folder name itself says whose work it
  // is before anything is opened.
  const _assistSafeName = (s) => String(s || '')
    .replace(/[\\/:*?"<>|]/g, '-')     // illegal on Windows
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')             // trailing dot/space breaks Windows dirs
    .slice(0, 90);
  const assistRoot = assistInfo
    ? (_assistSafeName(assistInfo.folderName) || `Assist Package - ${_assistSafeName(caseNumber)}`)
    : '';
  const pfx = (p) => (assistRoot ? `${assistRoot}/${p}` : p);

  // WHICH CASE FOLDERS GO IN THE ZIP.
  // The export dialog lets the officer tick tabs, but until 5.3.5 this
  // handler was never told which ones: every export walked Evidence,
  // Warrants, Notes, Canvas Media and Field Work regardless. A report of
  // just the Overview and Reports on a case holding a 34 GB phone extraction
  // spent 15+ minutes compressing evidence nobody asked for.
  // `folders` is a list of logical keys from the renderer. Absent (an older
  // caller) means every folder, exactly as before.
  // `forensics` (Device Exams reports) and `warrantDrafts` (Warrant Author
  // PDF/DOCX output) are only carried when asked for by name, so an older
  // caller that sends no list gets exactly the five folders it always got.
  // `rmsReports` (the original RMS report PDFs kept at import) is the same:
  // by name only, and the export dialog leaves it unticked by default.
  const LEGACY_FOLDER_KEYS = ['evidence', 'warrants', 'notes', 'canvas', 'fieldwork'];
  const EXPORT_FOLDER_KEYS = [...LEGACY_FOLDER_KEYS, 'forensics', 'warrantDrafts', 'rmsReports'];
  const wantFolders = new Set(Array.isArray(folders)
    ? folders.filter(k => EXPORT_FOLDER_KEYS.includes(k))
    : LEGACY_FOLDER_KEYS);
  const wants = (k) => wantFolders.has(k);

  // Files that are already compressed gain nothing from a second pass and
  // cost minutes on a large phone extraction, so they are STORED in the ZIP
  // rather than deflated. The content is byte-identical either way.
  const STORE_EXTS = new Set([
    '.ufdr', '.ufd', '.ufdx', '.zip', '.7z', '.rar', '.gz', '.tgz', '.bz2', '.xz',
    '.mp4', '.m4v', '.mov', '.avi', '.mkv', '.webm', '.wmv', '.3gp',
    '.mp3', '.m4a', '.aac', '.ogg', '.opus', '.weba', '.wma', '.flac',
    '.jpg', '.jpeg', '.png', '.gif', '.heic', '.heif', '.webp',
    '.pdf', '.docx', '.xlsx', '.pptx', '.exe', '.dll', '.msi', '.apk', '.ipa',
    '.e01', '.ex01', '.dd', '.img', '.vmdk', '.vhd', '.vhdx', '.dmg', '.iso'
  ]);
  const storeFor = (name) => STORE_EXTS.has(path.extname(name).toLowerCase());

  // Provenance rows for MANIFEST.csv. Only collected for an assist package.
  const manifestRows = assistInfo ? [] : null;

  // Hash what actually lands in the ZIP so the lead detective can prove the
  // file they received is the file that was sent. Synchronous and chunked so
  // it neither blocks on a huge read nor holds a multi-GB buffer; past the cap
  // we say plainly that it was not hashed rather than quietly omitting it.
  const HASH_MAX_BYTES = 256 * 1024 * 1024;
  const _sha256FileSync = (full, size) => {
    if (size != null && size > HASH_MAX_BYTES) return { hash: '', note: 'not hashed (over 256 MB)' };
    let fd = null;
    try {
      fd = fs.openSync(full, 'r');
      const h = crypto.createHash('sha256');
      const buf = Buffer.alloc(1024 * 1024);
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        h.update(buf.subarray(0, n));
      }
      return { hash: h.digest('hex'), note: '' };
    } catch (e) {
      return { hash: '', note: 'not hashed (' + e.message + ')' };
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) {} }
    }
  };

  const addTreeToArchive = (baseDir, archivePrefix, archive, opts = {}) => {
    // opts.skipTopLevelDirs: Set<string> — names of immediate subdirectories
    //   of baseDir that should be omitted entirely (e.g. CSAM-flagged
    //   evidence folders when DA export is set to exclude CSAM).
    // opts.skipFileNames: Set<string> — basenames omitted entirely. Canvas
    //   media is flat files rather than tag folders, so its Not-Discoverable
    //   items are withheld by file name instead of directory name.
    // opts.onlyExts: Set<string> — when present, only files with one of
    //   these extensions are carried (Warrant Author: the PDF/DOCX, not the
    //   working manifest).
    // opts.omitTopLevelDirs: Set<string> — immediate subdirectories left out
    //   as work product (the officer's live Word drafts). Recorded in
    //   workProductOmitted, NOT the withheld-evidence log.
    // opts.trackFolders: true — count per top-level folder into
    //   evidenceFolderStats (the per-item export record).
    const skipTopLevelDirs = opts.skipTopLevelDirs instanceof Set ? opts.skipTopLevelDirs : null;
    const skipFileNames = opts.skipFileNames instanceof Set ? opts.skipFileNames : null;
    const omitTopLevelDirs = opts.omitTopLevelDirs instanceof Set ? opts.omitTopLevelDirs : null;
    const onlyExts = opts.onlyExts instanceof Set ? opts.onlyExts : null;
    const track = opts.trackFolders === true;
    const bump = (top, k, n = 1) => { if (track) folderStat(top)[k] += n; };
    if (!fs.existsSync(baseDir)) return;
    const walk = (dir, rel, top) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (e) { log.push(`[readdir-fail] ${dir}: ${e.message}`); errCount++; bump(top, 'errors'); return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        // Top-level CSAM exclusion — drop the whole evidence-tag subfolder.
        if (entry.isDirectory() && !rel && skipTopLevelDirs && skipTopLevelDirs.has(entry.name)) {
          csamSkippedLog.push(`${archivePrefix}/${entry.name}/`);
          if (track) folderStat(entry.name).withheld = true;
          continue;
        }
        // Working drafts — left out as work product, never counted as withheld.
        if (entry.isDirectory() && !rel && omitTopLevelDirs && omitTopLevelDirs.has(entry.name)) {
          workProductOmitted.push(`${archivePrefix}/${entry.name}/`);
          continue;
        }
        if (entry.isDirectory()) {
          walk(full, relPath, rel ? top : entry.name);
          continue;
        }
        // Per-file Discovery Status exclusion (Area Canvas media).
        if (skipFileNames && skipFileNames.has(entry.name)) {
          csamSkippedLog.push(`${archivePrefix}/${entry.name}`);
          continue;
        }
        if (onlyExts && !onlyExts.has(path.extname(entry.name).toLowerCase())) continue;
        const archiveName = `${archivePrefix}/${sanitizeArchiveRel(relPath)}`;
        try {
          // Cheap header sniff to decide encrypted vs plain (read first 8 bytes only)
          const fd = fs.openSync(full, 'r');
          const headBuf = Buffer.alloc(8);
          const readN = fs.readSync(fd, headBuf, 0, 8, 0);
          fs.closeSync(fd);
          const encrypted = readN >= 6 && isVipencBuffer(headBuf);

          let stat;
          try { stat = fs.statSync(full); } catch { stat = null; }

          if (encrypted) {
            if (security && security.isUnlocked()) {
              // Small enough to decrypt in memory — these are typically <100MB per file
              const cipher = fs.readFileSync(full);
              const plain = security.decryptBuffer(cipher);
              archive.append(plain, { name: archiveName, store: storeFor(entry.name) });
              okCount++;
              totalBytes += plain.length;
              bump(top, 'added'); bump(top, 'bytes', plain.length);
              if (manifestRows) {
                // Hash the PLAINTEXT — that is what goes in the ZIP and what
                // the lead detective will be holding.
                manifestRows.push({
                  archived: archiveName, original: relPath, module: opts.manifestModule || archivePrefix,
                  bytes: plain.length,
                  sha256: crypto.createHash('sha256').update(plain).digest('hex'),
                  note: 'decrypted from VIPER Field Security on export'
                });
              }
            } else {
              log.push(`[skip-encrypted-locked] ${archiveName}`);
              skipCount++;
              bump(top, 'skipped');
            }
          } else {
            // Stream directly from disk — zero JS-heap overhead for media files.
            archive.file(full, { name: archiveName, store: storeFor(entry.name) });
            okCount++;
            if (stat) totalBytes += stat.size;
            bump(top, 'added'); if (stat) bump(top, 'bytes', stat.size);
            // archive.file() only QUEUES the file; a read failure surfaces
            // later as an archiver warning, which is attributed back here.
            if (track) evidenceQueued.set(path.resolve(full), top);
            if (manifestRows) {
              const h = _sha256FileSync(full, stat ? stat.size : null);
              manifestRows.push({
                archived: archiveName, original: relPath, module: opts.manifestModule || archivePrefix,
                bytes: stat ? stat.size : '', sha256: h.hash, note: h.note
              });
            }
          }
        } catch (e) {
          log.push(`[file-fail] ${archiveName}: ${e.message}`);
          errCount++;
          bump(top, 'errors');
        }
      }
    };
    walk(baseDir, '', '');
  };

  if (!archiver) {
    // No archiver → fall back to writing PDF + sidecar folder (legacy behaviour)
    const dir = path.dirname(result.filePath);
    const base = path.basename(result.filePath, '.zip');
    const exportDir = path.join(dir, base);
    try {
      fs.mkdirSync(exportDir, { recursive: true });
      fs.writeFileSync(path.join(exportDir, assistInfo ? `${caseNumber}_Assist_Package.pdf` : `${caseNumber}_DA_Report.pdf`), Buffer.from(pdfBytes));
    } catch (e) {
      console.error('[save-da-export] sidecar write failed:', e);
      throw new Error('Could not write export sidecar: ' + e.message);
    }
    console.warn('[save-da-export] archiver package not installed; wrote sidecar dir at', exportDir);
    // No files were packaged, so nothing in the case counts as backed up.
    return wantReport
      ? { filePath: exportDir, completedAt: new Date().toISOString(), foldersIncluded: [], evidenceFolders: null, unattributedWarnings: 0 }
      : exportDir;
  }

  console.log('[save-da-export] starting ZIP at', result.filePath, 'for case', caseNumber);

  return await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(result.filePath);
    const archive = archiver('zip', { zlib: { level: 6 } }); // level 6 = good balance, level 9 wedges on multi-GB

    let settled = false;
    const settle = (fn, val) => { if (!settled) { settled = true; fn(val); } };

    output.on('close', () => {
      console.log(`[save-da-export] DONE — wrote ${archive.pointer()} bytes; files ok=${okCount} skipped=${skipCount} errors=${errCount}; csam-folders-skipped=${csamSkippedLog.length}; logical input bytes=${totalBytes}`);
      if (log.length) console.log('[save-da-export] log:\n' + log.slice(0, 40).join('\n'));
      if (csamSkippedLog.length) console.log('[save-da-export] CSAM-excluded folders:\n' + csamSkippedLog.join('\n'));
      settle(resolve, wantReport ? {
        filePath: result.filePath,
        completedAt: new Date().toISOString(),
        foldersIncluded: EXPORT_FOLDER_KEYS.filter(wants),
        evidenceFolders: wants('evidence') ? evidenceFolderStats : null,
        unattributedWarnings
      } : result.filePath);
    });
    output.on('error', (err) => {
      console.error('[save-da-export] output stream error:', err);
      settle(reject, err);
    });
    archive.on('error', (err) => {
      console.error('[save-da-export] archive error:', err);
      try { output.destroy(); } catch (_) {}
      settle(reject, err);
    });
    archive.on('warning', (err) => {
      console.warn('[save-da-export] archive warning:', err && err.message);
      // A queued evidence file that could not be read after all: move it
      // from "added" to "errors" for its folder, so it can never be counted
      // as backed up. A warning we cannot place taints the whole report.
      const p = err && (err.path || (err.data && (err.data.filepath || err.data.sourcePath)));
      const top = p ? evidenceQueued.get(path.resolve(String(p))) : undefined;
      if (top !== undefined) {
        const s = folderStat(top);
        s.added = Math.max(0, s.added - 1);
        s.errors++;
        evidenceQueued.delete(path.resolve(String(p)));
      } else if (wants('evidence')) {
        unattributedWarnings++;
      }
    });

    archive.pipe(output);

    try {
      // 1. PDF report goes at archive root. A files-only export sends no PDF
      //    bytes at all — appending an empty file there just left the
      //    recipient with a 0-byte "report" that would not open.
      if (pdfBytes && pdfBytes.length) {
        archive.append(Buffer.from(pdfBytes), {
          name: pfx(assistInfo ? `${caseNumber}_Assist_Package.pdf` : `${caseNumber}_DA_Report.pdf`)
        });
      }

      // 2. Evidence (streamed from disk) — skip Not-Discoverable
      //    (investigative-only) subfolders, matched by evidence-tag folder
      //    name. CSAM is NO LONGER special-cased: it is governed by the same
      //    Discovery Status flag as all other evidence, so a Not-Discoverable
      //    CSAM item arrives here inside nonDiscoverableSkipSet. csamExclude is
      //    retained only for back-compat with older renderers (always false).
      const evidenceSkipSet = new Set();
      if (csamExclude) for (const t of csamSkipSet) evidenceSkipSet.add(t);
      for (const t of nonDiscoverableSkipSet) evidenceSkipSet.add(t);
      if (wants('evidence')) addTreeToArchive(
        path.join(casesDir, caseNumber, 'Evidence'),
        pfx('Evidence'),
        archive,
        {
          skipTopLevelDirs: evidenceSkipSet.size ? evidenceSkipSet : null,
          manifestModule: 'Evidence',
          trackFolders: true
        }
      );

      // 3. Warrants (streamed from disk). Warrants/Working holds the officer's
      //    live Word drafts — work product, left out of every package. The
      //    signed warrant and returns still go.
      if (wants('warrants')) addTreeToArchive(path.join(casesDir, caseNumber, 'Warrants'), pfx('Warrants'), archive,
        { manifestModule: 'Warrants', omitTopLevelDirs: new Set(['Working']) });

      // 4. Note attachments (PDFs, pasted images stored from the Notes tab)
      if (wants('notes')) addTreeToArchive(path.join(casesDir, caseNumber, 'Notes'), pfx('Notes'), archive,
        { manifestModule: 'Case Notes' });

      // 5. Area Canvas media (photos/video/audio captured per canvass entry).
      //    Flat files, so Not-Discoverable items are withheld by file name.
      if (wants('canvas')) addTreeToArchive(
        path.join(casesDir, caseNumber, CANVAS_MEDIA_DIR),
        pfx(CANVAS_MEDIA_DIR),
        archive,
        {
          skipFileNames: nonDiscoverableCanvasSet.size ? nonDiscoverableCanvasSet : null,
          manifestModule: 'Area Canvas'
        }
      );

      // 6. Field Work media (photos/clips/recordings/documents the
      //    investigator captured on their own phone or attached at the desk).
      //    Same flat-file shape as the canvass folder, same per-file withhold.
      if (wants('fieldwork')) addTreeToArchive(
        path.join(casesDir, caseNumber, FIELD_WORK_MEDIA_DIR),
        pfx(FIELD_WORK_MEDIA_DIR),
        archive,
        {
          skipFileNames: nonDiscoverableFieldWorkSet.size ? nonDiscoverableFieldWorkSet : null,
          manifestModule: 'Field Work'
        }
      );

      // 7. Device Exams — the examination reports attached to each device
      //    (cases/<cn>/Forensics/<deviceId>/). Only when the tab was ticked.
      if (wants('forensics')) addTreeToArchive(
        path.join(casesDir, caseNumber, 'Forensics'),
        pfx('Device Exams'),
        archive,
        { manifestModule: 'Device Exams' }
      );

      // 8. Warrant Author — the generated warrant PDFs/Word files. They live
      //    under Warrants/Drafts, so when the Warrants folder is already in
      //    the package they are in it once already; never twice.
      if (wants('warrantDrafts') && !wants('warrants')) addTreeToArchive(
        path.join(casesDir, caseNumber, 'Warrants', 'Drafts'),
        pfx('Warrant Author'),
        archive,
        { manifestModule: 'Warrant Author', onlyExts: new Set(['.pdf', '.docx']) }
      );

      // 8b. RMS Reports — the original report PDFs kept when they were
      //    imported (cases/<cn>/RMS_Reports/). PDFs only: the folder also
      //    held the old text dumps.
      if (wants('rmsReports')) addTreeToArchive(
        path.join(casesDir, caseNumber, 'RMS_Reports'),
        pfx('RMS Reports'),
        archive,
        { manifestModule: 'RMS Reports', onlyExts: new Set(['.pdf']) }
      );

      // 9. Manifest with per-file outcome — useful for DA-side audit
      const manifest = {
        caseNumber,
        generatedAt: new Date().toISOString(),
        viperVersion: app.getVersion ? app.getVersion() : 'unknown',
        securityUnlocked: !!(security && security.isUnlocked()),
        counts: { added: okCount, skipped: skipCount, errors: errCount, renamed: renameLog.length, evidenceFoldersSkipped: csamSkippedLog.length },
        logicalBytes: totalBytes,
        // The case folders this package was asked to carry. A folder absent
        // here was left out because its tab was not ticked, not because it
        // was empty or withheld.
        foldersIncluded: EXPORT_FOLDER_KEYS.filter(wants),
        csamPolicy: {
          csamItemTags: Array.from(csamSkipSet),
          csamWithheld: Array.from(csamSkipSet).filter(t => nonDiscoverableSkipSet.has(t)),
          csamIncluded: Array.from(csamSkipSet).filter(t => !nonDiscoverableSkipSet.has(t)),
          note: csamSkipSet.size === 0
            ? 'No CSAM-flagged evidence in this case.'
            : 'CSAM-sensitive evidence is governed by the same per-item Discovery Status flag as all other evidence. Items marked Not Discoverable were withheld (omitted from the report and excluded from this package); items marked Discoverable were INCLUDED. The exporting officer is responsible for confirming their jurisdiction permits disclosure. See csamWithheld / csamIncluded.',
        },
        discoveryPolicy: {
          requestedNonDiscoverableTags: Array.from(nonDiscoverableSkipSet),
          nonDiscoverableCanvasMedia: Array.from(nonDiscoverableCanvasSet),
          note: nonDiscoverableSkipSet.size > 0
            ? 'One or more evidence items were flagged NOT DISCOVERABLE (investigative-only, e.g. TLO reports, or CSAM in a non-disclosure jurisdiction) by the exporting officer. These items are omitted from the PDF report and their files were excluded from this package. They are not turned over in discovery. Folders physically skipped are listed under csamPolicy.csamFoldersSkipped-equivalent (evidenceFoldersSkipped).'
            : 'No Not-Discoverable evidence flagged; all recorded evidence is discoverable.',
          evidenceFoldersSkipped: csamSkippedLog,
        },
        notes: renameLog.length
          ? 'Some filenames were shortened to satisfy Windows MAX_PATH (260 chars) on extraction. See renameMap for original → archived.'
          : undefined,
        renameMap: renameLog.length ? renameLog : undefined,
        workProduct: workProductOmitted.length
          ? { omitted: workProductOmitted, note: 'The officer\'s working drafts (live Word documents kept in the case) are work product and are not included in this package. Signed warrants and returns are included.' }
          : undefined,
        log,
      };
      if (assistInfo) {
        // Everything the lead detective needs to know about where this came
        // from, in the machine-readable manifest as well as the CSV.
        manifest.assist = {
          role: 'assist',
          parentCaseNumber: caseNumber,
          contributedBy: assistInfo.officerName || '',
          rank: assistInfo.officerRank || '',
          badge: assistInfo.officerBadge || '',
          agency: assistInfo.agencyName || '',
          leadDetective: assistInfo.leadDetective || '',
          leadAgency: assistInfo.leadAgency || '',
          note: 'Supplemental work product contributed by an assisting investigator. Original file names are preserved unchanged; provenance is carried by the root folder name, MANIFEST.csv and the page stamp on the PDF report.'
        };
      }
      archive.append(JSON.stringify(manifest, null, 2), { name: pfx('EXPORT_MANIFEST.json') });

      if (assistInfo && manifestRows) {
        // MANIFEST.csv — the identifier the lead detective actually reads.
        // File NAMES are deliberately untouched (renaming evidence after the
        // fact is how a file stops matching the report that describes it), so
        // this table is what ties each file back to the assisting officer.
        const q = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
        const csv = [
          ['Archived Path', 'Original Path', 'Module', 'Size (bytes)', 'SHA-256',
           'Contributed By', 'Rank', 'Badge', 'Agency', 'Parent Case Number', 'Notes'].map(q).join(',')
        ];
        for (const r of manifestRows) {
          csv.push([
            r.archived, r.original, r.module, r.bytes, r.sha256,
            assistInfo.officerName || '', assistInfo.officerRank || '', assistInfo.officerBadge || '',
            assistInfo.agencyName || '', caseNumber, r.note || ''
          ].map(q).join(','));
        }
        archive.append(csv.join('\r\n') + '\r\n', { name: pfx('MANIFEST.csv') });

        // A plain-text note at the root, because the ZIP gets opened in
        // Explorer before anyone opens a PDF.
        const who = [assistInfo.officerRank, assistInfo.officerName].filter(Boolean).join(' ')
          + (assistInfo.officerBadge ? ` #${assistInfo.officerBadge}` : '');
        const readme = [
          'ASSIST PACKAGE',
          '',
          `Case number:        ${caseNumber}`,
          `Contributed by:     ${who || '(not recorded)'}`,
          `Agency / unit:      ${assistInfo.agencyName || '(not recorded)'}`,
          `Lead detective:     ${assistInfo.leadDetective || '(not recorded)'}`,
          `Lead agency / unit: ${assistInfo.leadAgency || '(not recorded)'}`,
          `Generated:          ${new Date().toLocaleString()}`,
          '',
          'This package is supplemental work performed on your case by an',
          'assisting investigator. It is not a second case file and it is',
          'not a discovery package. Review it and file what you need into',
          'your own case.',
          '',
          'File names have been left exactly as they were created, so that each',
          'file still matches the report that describes it. Provenance is carried',
          'by this folder name, by MANIFEST.csv (which lists every file with its',
          'SHA-256 hash and the officer who produced it), and by the stamp on',
          'every page of the PDF report.',
          '',
          'Contents:',
          ...(pdfBytes && pdfBytes.length
            ? [`  ${caseNumber}_Assist_Package.pdf   the written report`]
            : ['  (no written report in this package — files only)']),
          '  MANIFEST.csv                       every file, hashed and attributed',
          '  EXPORT_MANIFEST.json               machine-readable export record',
          '  Evidence\\ Warrants\\ Notes\\ ...      the files themselves',
          '',
          'Files the assisting officer marked Not Discoverable were withheld,',
          'and files still encrypted by a locked VIPER vault were skipped. Both',
          'are recorded in EXPORT_MANIFEST.json.',
          ''
        ].join('\r\n');
        archive.append(readme, { name: pfx('READ ME FIRST.txt') });
      }
    } catch (e) {
      console.error('[save-da-export] pre-finalize error:', e);
      try { output.destroy(); } catch (_) {}
      return settle(reject, e);
    }

    archive.finalize().catch((err) => {
      console.error('[save-da-export] finalize error:', err);
      settle(reject, err);
    });
  });
});

ipcMain.handle('open-case-import', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import Case Package',
    properties: ['openFile'],
    filters: [
      { name: 'Importable Case Files', extensions: ['vcase', 'json', 'vbak', 'pulse'] },
      { name: 'VIPER Case Package', extensions: ['vcase'] },
      { name: 'VIPER Backup', extensions: ['json', 'vbak'] },
      { name: 'PULSE Export', extensions: ['pulse'] }
    ]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;

  const filePath = result.filePaths[0];

  // .pulse = ICAC PULSE export — encrypted, needs a password. Cannot be read
  // as text here; return a sentinel so the renderer routes to the PULSE
  // import flow (prompt for password → validate → translate → import).
  if (filePath.toLowerCase().endsWith('.pulse')) {
    return JSON.stringify({ _pulseImport: true, filePath });
  }

  // .vbak = ZIP backup — extract localStorage JSON, case files restored by main process
  if (filePath.endsWith('.vbak')) {
    const AdmZip = require('adm-zip');
    let raw = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(raw)) {
      raw = security.decryptBuffer(raw);
    }
    const zip = new AdmZip(raw);
    // Restore case files to casesDir
    let filesRestored = 0;
    for (const entry of zip.getEntries()) {
      if (entry.entryName.startsWith('cases/') && !entry.isDirectory) {
        const relativePath = entry.entryName.slice('cases/'.length);
        const destPath = path.join(casesDir, relativePath);
        const destDir = path.dirname(destPath);
        if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
        fs.writeFileSync(destPath, entry.getData());
        filesRestored++;
      }
    }
    console.log(`Restored ${filesRestored} case files from .vbak`);
    // Return the JSON data for localStorage restore
    const jsonEntry = zip.getEntries().find(e => e.entryName === 'viper_data.json');
    if (!jsonEntry) throw new Error('Invalid .vbak: missing viper_data.json');
    return jsonEntry.getData().toString('utf-8');
  }

  // .vcase or .json — read as text
  const raw = fs.readFileSync(filePath);

  // v2 packages are ZIPs, sealed or not. Hand the renderer a sentinel with
  // the path rather than the contents: a package with a phone extraction in
  // it can be gigabytes, and a sealed one cannot be read at all until the
  // officer has typed the password. The renderer calls vcase-read next.
  if (VcasePackage.isSealed(raw)) {
    return JSON.stringify({
      _vcase2: true, sealed: true, filePath,
      fileName: path.basename(filePath)
    });
  }
  if (VcasePackage.looksLikeZip(raw)) {
    return JSON.stringify({
      _vcase2: true, sealed: false, filePath,
      fileName: path.basename(filePath)
    });
  }

  // v1 and older: a bare JSON file, which on a vault-enabled machine may
  // have been sealed with THAT machine's Field Security key. Packages are
  // no longer written that way — it is the bug that made a handoff
  // unreadable anywhere but the sender's computer — but files already in
  // the field still have to open on the machine that made them.
  if (security && security.isUnlocked() && security.isEncryptedBuffer(raw)) {
    return security.decryptBuffer(raw).toString('utf-8');
  }
  if (security && security.isEncryptedBuffer(raw)) {
    throw new Error(
      'This case package was sealed with the Field Security key of the VIPER '
      + 'that created it. Unlock Field Security on that machine and export it '
      + 'again — newer exports are portable, and can be password protected '
      + 'instead.'
    );
  }
  return raw.toString('utf-8');
});

// --- Offense Reference Export/Import ---
ipcMain.handle('save-offense-export', async (event, { fileName, data }) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Offense Reference List',
    defaultPath: fileName,
    filters: [{ name: 'VIPER Offense List', extensions: ['voffenses'] }]
  });
  restoreFocus();
  if (result.canceled || !result.filePath) return null;
  fs.writeFileSync(result.filePath, data, 'utf-8');
  return result.filePath;
});

ipcMain.handle('open-offense-import', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import Offense Reference List',
    properties: ['openFile'],
    filters: [{ name: 'VIPER Offense List', extensions: ['voffenses'] }]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return fs.readFileSync(result.filePaths[0], 'utf-8');
});

// --- ARIN WHOIS Lookup ---
ipcMain.handle('arin-lookup', async (_event, ipAddress) => {
  const https = require('https');
  
  function fetchJson(url, redirects = 3) {
    return new Promise((resolve, reject) => {
      const req = https.get(url, { headers: { 'Accept': 'application/json' } }, (res) => {
        // Follow redirects
        if ((res.statusCode === 301 || res.statusCode === 302) && res.headers.location && redirects > 0) {
          return fetchJson(res.headers.location, redirects - 1).then(resolve).catch(reject);
        }
        let data = '';
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => {
          try { resolve(JSON.parse(data)); }
          catch (e) { reject(new Error('Failed to parse response')); }
        });
      });
      req.on('error', (e) => reject(e));
      req.setTimeout(10000, () => { req.destroy(); reject(new Error('Request timed out')); });
    });
  }
  
  try {
    const json = await fetchJson(`https://whois.arin.net/rest/ip/${encodeURIComponent(ipAddress)}`);
    const net = json.net;
    if (net) {
      const orgRef = net.orgRef || net.customerRef;
      const blocks = net.netBlocks?.netBlock;
      let netRange = '';
      if (blocks) {
        const b = Array.isArray(blocks) ? blocks[0] : blocks;
        netRange = `${b.startAddress?.$} - ${b.endAddress?.$}`;
      }
      return { success: true, provider: orgRef?.['@name'] || net.name?.$ || 'Unknown', organization: orgRef?.['@name'] || 'Unknown', network: net.name?.$, netRange };
    } else {
      return { success: false, error: 'No network information found' };
    }
  } catch (e) {
    return { success: false, error: e.message || 'ARIN lookup failed' };
  }
});

// --- Host Reachability Probe (real ICMP ping + TCP fallback) ---
// The old implementation lived in the renderer and used
// `fetch('http://<ip>', {mode:'no-cors'})`, which only ever succeeds if the
// host happens to run a web server on port 80. A live residential IP with no
// web server always reported "unreachable". This runs the OS `ping` binary
// (array-spawn, no shell) and falls back to a TCP connect probe for hosts that
// filter ICMP.
function _pingParse(out) {
  const txt = String(out || '');
  const res = { sent: 0, received: 0, lossPct: null, avgMs: null, minMs: null, maxMs: null };
  // Windows: "Packets: Sent = 4, Received = 4, Lost = 0 (0% loss)"
  let m = txt.match(/Sent\s*=\s*(\d+).*?Received\s*=\s*(\d+).*?Lost\s*=\s*(\d+)\s*\((\d+)%/i);
  if (m) {
    res.sent = +m[1]; res.received = +m[2]; res.lossPct = +m[4];
  } else {
    // Unix: "4 packets transmitted, 4 received, 0% packet loss"
    m = txt.match(/(\d+)\s+packets transmitted,\s*(\d+)\s*(?:packets\s*)?received.*?([\d.]+)%\s*packet loss/is);
    if (m) { res.sent = +m[1]; res.received = +m[2]; res.lossPct = parseFloat(m[3]); }
  }
  // Windows: "Minimum = 12ms, Maximum = 20ms, Average = 15ms"
  m = txt.match(/Minimum\s*=\s*(\d+)ms.*?Maximum\s*=\s*(\d+)ms.*?Average\s*=\s*(\d+)ms/i);
  if (m) { res.minMs = +m[1]; res.maxMs = +m[2]; res.avgMs = +m[3]; }
  else {
    // Unix: "rtt min/avg/max/mdev = 11.1/12.2/13.3/0.5 ms"
    m = txt.match(/=\s*([\d.]+)\/([\d.]+)\/([\d.]+)\/[\d.]+\s*ms/i);
    if (m) { res.minMs = parseFloat(m[1]); res.avgMs = parseFloat(m[2]); res.maxMs = parseFloat(m[3]); }
  }
  if (res.received === 0 && res.sent === 0) {
    // Some locales don't match the summary lines; count reply lines instead.
    const replies = (txt.match(/(?:Reply from|bytes from)\s/gi) || []).length;
    if (replies > 0) { res.received = replies; res.sent = replies; res.lossPct = 0; }
  }
  return res;
}

function _tcpProbe(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const netMod = require('net');
    let done = false;
    const started = Date.now();
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch (_) {} resolve(ok ? { open: true, port, ms: Date.now() - started } : null); };
    const sock = netMod.connect({ host, port });
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

ipcMain.handle('ping-host', async (_event, opts = {}) => {
  const raw = typeof opts === 'string' ? opts : (opts && opts.host);
  let host = String(raw == null ? '' : raw).trim();
  // Tolerate a pasted URL or a host:port form.
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/.*$/, '');
  if (/^\[.*\]$/.test(host)) host = host.slice(1, -1);
  else if (/^[^:]+:\d+$/.test(host)) host = host.split(':')[0];
  // Strict allow-list: IPv4, IPv6, or hostname. Nothing else reaches spawn.
  const isIPv4 = /^(\d{1,3}\.){3}\d{1,3}$/.test(host) && host.split('.').every(o => +o >= 0 && +o <= 255);
  const isIPv6 = /^[0-9A-Fa-f:]+$/.test(host) && host.includes(':');
  const isHostname = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/.test(host);
  if (!host || !(isIPv4 || isIPv6 || isHostname)) {
    return { success: false, alive: false, error: 'Not a valid IP address or hostname.' };
  }

  const count = Math.min(Math.max(parseInt(opts && opts.count, 10) || 4, 1), 10);
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  let bin, args;
  if (isWin) {
    bin = 'ping';
    args = ['-n', String(count), '-w', '2000'];
    if (isIPv6) args.push('-6'); else if (isIPv4) args.push('-4');
    args.push(host);
  } else {
    bin = isIPv6 ? 'ping6' : 'ping';
    args = ['-c', String(count), isMac ? '-W' : '-W', isMac ? '2000' : '2', host];
  }

  const run = await new Promise((resolve) => {
    let child;
    try { child = spawn(bin, args, { windowsHide: true, shell: false }); }
    catch (e) { resolve({ spawned: false, out: '', err: e.message }); return; }
    let out = '';
    const cap = (b) => { out = (out + b.toString()).slice(-8000); };
    if (child.stdout) child.stdout.on('data', cap);
    if (child.stderr) child.stderr.on('data', cap);
    const killer = setTimeout(() => { try { child.kill(); } catch (_) {} }, (count * 2500) + 5000);
    child.on('error', (e) => { clearTimeout(killer); resolve({ spawned: false, out, err: e.message }); });
    child.on('close', (code) => { clearTimeout(killer); resolve({ spawned: true, code, out }); });
  });

  const stats = _pingParse(run.out);
  if (run.spawned && stats.received > 0) {
    return {
      success: true, alive: true, method: 'icmp', host,
      sent: stats.sent, received: stats.received,
      lossPct: stats.lossPct == null ? 0 : stats.lossPct,
      avgMs: stats.avgMs, minMs: stats.minMs, maxMs: stats.maxMs,
      raw: run.out.slice(-2000),
    };
  }

  // No ICMP reply. Very common — consumer routers, cloud hosts and most
  // corporate firewalls drop echo requests. Probe a few common TCP ports so we
  // can distinguish "filtered but alive" from "no response at all".
  const ports = [443, 80, 22, 3389, 8080];
  const probes = await Promise.all(ports.map(p => _tcpProbe(host, p, 2500)));
  const open = probes.filter(Boolean);
  if (open.length) {
    return {
      success: true, alive: true, method: 'tcp', host,
      openPorts: open.map(o => o.port), avgMs: open[0].ms,
      lossPct: stats.lossPct == null ? 100 : stats.lossPct,
      sent: stats.sent, received: stats.received,
      note: 'ICMP echo was filtered, but the host accepted a TCP connection.',
      raw: run.out.slice(-2000),
    };
  }

  return {
    success: true, alive: false, method: 'none', host,
    sent: stats.sent, received: stats.received,
    lossPct: stats.lossPct == null ? 100 : stats.lossPct,
    error: run.spawned ? '' : ('Could not run the system ping utility' + (run.err ? ': ' + run.err : '.')),
    note: 'No ICMP reply and no common TCP port answered. The host may be offline, or ICMP and these ports may be blocked — this is not proof the address is unassigned.',
    raw: run.out.slice(-2000),
  };
});

// --- FMCSA Carrier Lookup (SAFER web scrape — no API key needed) ---
ipcMain.handle('fmcsa-lookup', async (_event, params) => {
  const https = require('https');
  const { parse: parseHTML } = require('node-html-parser');
  const { type, query } = params;
  if (!query) return { success: false, error: 'Search term is required.' };

  function fetchHtml(urlStr, redirects = 5) {
    return new Promise((resolve, reject) => {
      const req = https.get(urlStr, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
        if ((res.statusCode === 301 || res.statusCode === 302) && res.headers.location && redirects > 0) {
          return fetchHtml(res.headers.location, redirects - 1).then(resolve).catch(reject);
        }
        if (res.statusCode !== 200) return reject(new Error(`FMCSA returned status ${res.statusCode}`));
        let data = '';
        res.on('data', c => data += c);
        res.on('end', () => resolve(data));
      });
      req.on('error', reject);
      req.setTimeout(15000, () => { req.destroy(); reject(new Error('FMCSA request timed out')); });
    });
  }

  try {
    const url = `https://safer.fmcsa.dot.gov/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=${encodeURIComponent(type)}&query_string=${encodeURIComponent(query)}`;
    const html = await fetchHtml(url);
    const root = parseHTML(html);

    const bodyText = root.text;
    if (bodyText.includes('No records matching') || bodyText.includes('No Record Found') || bodyText.includes('Missing Parameter')) {
      return { success: false, error: 'No carrier found matching your search.' };
    }

    // NAME search may return a list page with links to individual carriers
    const carrierLinks = [];
    for (const a of root.querySelectorAll('a')) {
      const href = a.getAttribute('href') || '';
      if (href.includes('query_type=queryCarrierSnapshot') && href.includes('query_param=USDOT')) {
        const match = href.match(/query_string=(\d+)/);
        if (match) carrierLinks.push({ dot: match[1], name: a.text.trim() });
      }
    }
    if (type === 'NAME' && carrierLinks.length > 1) {
      return { success: true, carriers: carrierLinks.slice(0, 20).map(cl => ({ dotNumber: cl.dot, legalName: cl.name, _listResult: true })), isList: true };
    }

    // ── Parse single carrier snapshot ──
    // SAFER HTML is deeply malformed. Use regex on raw HTML for reliable KV extraction.
    // Pattern: <TH...>Label:</TH> followed by <TD...>Value</TD>
    const info = {};
    const kvPattern = /<TH[^>]*>(?:<A[^>]*>)?([^<]+?)(?:<\/A>)?<\/TH>\s*<TD[^>]*>([\s\S]*?)<\/TD>/gi;
    let kvMatch;
    while ((kvMatch = kvPattern.exec(html)) !== null) {
      const key = kvMatch[1].trim().replace(/:$/, '').replace(/\s+/g, ' ');
      // Strip HTML tags from value and decode &nbsp;
      const val = kvMatch[2].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim().replace(/\s+/g, ' ');
      if (key && val && val !== '--') info[key] = val;
    }

    // Cargo carried — extract checked items from HTML section via regex
    // Pattern: <TD...>X</TD> then <TD...><FONT...>Label</FONT></TD> (FONT may or may not be present)
    const cargoChecked = [], opsChecked = [];
    function extractChecked(sectionHtml) {
      const items = [];
      const pat = /<TD[^>]*>\s*X\s*<\/TD>\s*<TD[^>]*>([\s\S]*?)<\/TD>/gi;
      let m;
      while ((m = pat.exec(sectionHtml)) !== null) {
        const label = m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
        if (label) items.push(label);
      }
      return items;
    }
    const cargoStart = html.indexOf('Cargo Carried');
    const cargoEnd = html.indexOf('Inspections/Crashes', cargoStart > 0 ? cargoStart : 0);
    if (cargoStart > 0) {
      cargoChecked.push(...extractChecked(html.substring(cargoStart, cargoEnd > cargoStart ? cargoEnd : cargoStart + 5000)));
    }
    const opsStart = html.indexOf('Operation Classification');
    const opsEnd = html.indexOf('Carrier Operation', opsStart > 0 ? opsStart : 0);
    if (opsStart > 0) {
      opsChecked.push(...extractChecked(html.substring(opsStart, opsEnd > opsStart ? opsEnd : opsStart + 3000)));
    }

    // Inspections — parse from the well-structured inspections table via DOM
    const allTables = root.querySelectorAll('table');
    let inspections = null;
    for (const tbl of allTables) {
      const rows = [];
      for (const tr of tbl.querySelectorAll('tr')) {
        const cells = tr.querySelectorAll('th, td').map(td => td.text.trim().replace(/\s+/g, ' '));
        if (cells.some(c => c)) rows.push(cells);
      }
      // US inspections table: 5 cols (Type, Vehicle, Driver, Hazmat, IEP), 5 data rows
      if (rows.length >= 4 && rows[0].length >= 4 && rows[0][0] === 'Inspection Type' && rows[0].includes('Vehicle')) {
        inspections = { headers: rows[0], inspections: rows[1], oos: rows[2], oosPercent: rows[3], natAvg: rows.length > 4 ? rows[4] : null };
        break;
      }
    }

    // Crashes table
    let crashes = null;
    for (const tbl of allTables) {
      const rows = [];
      for (const tr of tbl.querySelectorAll('tr')) {
        const cells = tr.querySelectorAll('th, td').map(td => td.text.trim().replace(/\s+/g, ' '));
        if (cells.some(c => c)) rows.push(cells);
      }
      if (rows.length >= 2 && rows[0].length >= 4 && rows[0][0] === 'Type' && rows[0].includes('Fatal')) {
        crashes = { headers: rows[0], data: rows[1] };
        break;
      }
    }

    const carrier = {
      dotNumber: info['USDOT Number'] || '',
      legalName: info['Legal Name'] || '',
      dbaName: info['DBA Name'] || '',
      status: info['USDOT Status'] || '',
      outOfServiceDate: info['Out of Service Date'] || 'None',
      phone: info['Phone'] || '',
      address: info['Physical Address'] || '',
      mailingAddress: info['Mailing Address'] || '',
      mcNumber: (info['MC/MX/FF Number(s)'] || '').replace(/\s+/g, ' '),
      powerUnits: info['Power Units'] || '',
      drivers: info['Drivers'] || '',
      mcsDate: info['MCS-150 Form Date'] || '',
      mileage: info['MCS-150 Mileage (Year)'] || '',
      entityType: info['Entity Type'] || '',
      opAuthority: (info['Operating Authority Status'] || '').replace(/For Licensing.*$/i, '').trim(),
      operationClass: opsChecked,
      cargoCarried: cargoChecked,
      safetyRating: info['Rating'] || 'None',
      safetyRatingDate: info['Rating Date'] || '',
      reviewDate: info['Review Date'] || '',
      reviewType: info['Type'] || '',
      inspections,
      crashes,
    };

    return { success: true, carriers: [carrier] };
  } catch (e) {
    return { success: false, error: e.message || 'FMCSA lookup failed.' };
  }
});

// --- Email Verification ---
ipcMain.handle('verify-email', async (_event, email) => {
  const dns = require('dns');
  const netMod = require('net');
  const { promisify } = require('util');
  const resolveMx = promisify(dns.resolveMx);

  const DISPOSABLE_DOMAINS = [
    '10minutemail.com','guerrillamail.com','mailinator.com','tempmail.com',
    'throwaway.email','trashmail.com','yopmail.com','getnada.com',
    'maildrop.cc','temp-mail.org','fakeinbox.com','sharklasers.com'
  ];
  const COMMON_TYPOS = {
    'gmial.com':'gmail.com','gmai.com':'gmail.com','gmil.com':'gmail.com',
    'yahooo.com':'yahoo.com','yaho.com':'yahoo.com',
    'hotmial.com':'hotmail.com','hotmil.com':'hotmail.com',
    'outlok.com':'outlook.com','outloo.com':'outlook.com'
  };

  // Major providers that block RCPT TO verification (anti-spam)
  // These have valid MX but reject or mislead on mailbox checks
  const UNVERIFIABLE_PROVIDERS = [
    'icloud.com','me.com','mac.com',           // Apple
    'yahoo.com','ymail.com','aol.com',          // Yahoo/Verizon
    'protonmail.com','proton.me','pm.me',       // ProtonMail
    'tutanota.com','tuta.io',                   // Tutanota
    'zoho.com','zohomail.com',                  // Zoho
    'fastmail.com',                             // FastMail
    'gmx.com','gmx.net',                        // GMX
    'mail.com',                                 // Mail.com
  ];

  const result = {
    email, valid: false, status: 'unknown', classification: 'risky',
    checks: { syntax: {}, disposable: {}, typo: {}, dns: {}, smtp: {} },
    message: '', timestamp: new Date().toISOString()
  };

  // Syntax check
  const emailRegex = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
  if (!emailRegex.test(email)) {
    result.checks.syntax = { valid: false, message: 'Invalid email format' };
    result.status = 'invalid'; result.classification = 'undeliverable';
    result.message = 'Invalid email format';
    return result;
  }
  result.checks.syntax = { valid: true, message: 'Valid format' };

  const domain = email.split('@')[1].toLowerCase();

  // Disposable check
  const isDisposable = DISPOSABLE_DOMAINS.includes(domain);
  result.checks.disposable = { isDisposable, message: isDisposable ? 'Disposable email service' : 'Not disposable' };
  if (isDisposable) {
    result.status = 'disposable'; result.classification = 'risky';
    result.message = 'Disposable/temporary email service detected';
    return result;
  }

  // Typo check
  if (COMMON_TYPOS[domain]) {
    result.checks.typo = { hasTypo: true, suggestion: COMMON_TYPOS[domain], message: `Did you mean ${COMMON_TYPOS[domain]}?` };
    result.status = 'risky'; result.classification = 'risky';
    result.message = `Possible typo. Did you mean ${email.split('@')[0]}@${COMMON_TYPOS[domain]}?`;
    return result;
  }
  result.checks.typo = { hasTypo: false, message: 'No typos detected' };

  // Known providers that block verification — trust DNS only
  if (UNVERIFIABLE_PROVIDERS.includes(domain)) {
    try {
      const records = await resolveMx(domain);
      result.checks.dns = { valid: true, message: 'MX records found' };
      result.checks.smtp = { valid: true, accepted: null, message: 'Provider blocks mailbox verification' };
      result.valid = true; result.status = 'unverifiable'; result.classification = 'risky';
      result.message = `Domain valid (${domain}) — provider blocks mailbox-level verification`;
      return result;
    } catch (e) {
      result.checks.dns = { valid: false, message: 'No MX records found' };
      result.status = 'invalid'; result.classification = 'undeliverable';
      result.message = 'Domain has no mail server';
      return result;
    }
  }

  // DNS/MX check
  try {
    const records = await resolveMx(domain);
    records.sort((a, b) => a.priority - b.priority);
    result.checks.dns = { valid: true, message: 'MX records found', mxRecords: records.map(r => r.exchange) };

    // SMTP + RCPT TO verification (checks if actual mailbox exists)
    const mxHost = records[0]?.exchange;
    if (mxHost) {
      const smtpResult = await new Promise((resolve) => {
        const socket = netMod.createConnection({ host: mxHost, port: 25, timeout: 8000 });
        let step = 'connect'; // connect → ehlo → mailfrom → rcptto
        let buffer = '';
        const timeout = setTimeout(() => { socket.destroy(); resolve({ connected: false, reason: 'timeout' }); }, 12000);

        socket.on('data', (data) => {
          buffer += data.toString();
          const lines = buffer.split('\r\n');
          buffer = lines.pop(); // keep incomplete line
          for (const line of lines) {
            const code = parseInt(line.substring(0, 3));
            if (isNaN(code)) continue;
            // Multi-line responses have '-' after code; wait for final line (space after code)
            if (line[3] === '-') continue;

            if (step === 'connect' && code === 220) {
              step = 'ehlo';
              socket.write('EHLO viper.local\r\n');
            } else if (step === 'ehlo' && code === 250) {
              step = 'mailfrom';
              socket.write('MAIL FROM:<verify@viper.local>\r\n');
            } else if (step === 'mailfrom' && code === 250) {
              step = 'rcptto';
              socket.write(`RCPT TO:<${email}>\r\n`);
            } else if (step === 'rcptto') {
              socket.write('QUIT\r\n');
              clearTimeout(timeout);
              socket.destroy();
              if (code === 250) {
                resolve({ connected: true, accepted: true, reason: 'Mailbox exists' });
              } else if (code === 550 || code === 551 || code === 553 || code === 554) {
                resolve({ connected: true, accepted: false, reason: 'Mailbox does not exist' });
              } else if (code === 452 || code === 421) {
                resolve({ connected: true, accepted: null, reason: 'Server busy, cannot verify' });
              } else {
                resolve({ connected: true, accepted: null, reason: `Server responded ${code}` });
              }
            } else if (code >= 500) {
              // Server rejected our command
              socket.write('QUIT\r\n');
              clearTimeout(timeout);
              socket.destroy();
              resolve({ connected: true, accepted: null, reason: `Server rejected at ${step} (${code})` });
            }
          }
        });
        socket.on('error', () => { clearTimeout(timeout); resolve({ connected: false, reason: 'Connection failed' }); });
        socket.on('timeout', () => { clearTimeout(timeout); socket.destroy(); resolve({ connected: false, reason: 'Connection timed out' }); });
      });

      result.checks.smtp = { valid: smtpResult.connected, accepted: smtpResult.accepted, message: smtpResult.reason };
      if (smtpResult.accepted === true) {
        result.valid = true; result.status = 'valid'; result.classification = 'deliverable';
        result.message = 'Email verified — mailbox exists on server';
      } else if (smtpResult.accepted === false) {
        result.valid = false; result.status = 'invalid'; result.classification = 'undeliverable';
        result.message = 'Mailbox does not exist on server';
      } else if (smtpResult.connected) {
        result.valid = true; result.status = 'catch-all'; result.classification = 'risky';
        result.message = 'Domain valid but server blocks mailbox verification';
      } else {
        result.valid = false; result.status = 'unknown'; result.classification = 'risky';
        result.message = 'Could not connect to mail server';
      }
    }
  } catch (e) {
    result.checks.dns = { valid: false, message: 'No MX records found' };
    result.status = 'invalid'; result.classification = 'undeliverable';
    result.message = 'Domain has no mail server (MX records)';
  }

  return result;
});

// --- Field Security IPC ---
ipcMain.handle('security-check', async () => {
  return {
    enabled: security ? security.isEnabled() : false,
    unlocked: security ? security.isUnlocked() : false
  };
});

ipcMain.handle('security-setup', async (event, { password, allowOverwriteEncrypted }) => {
  try {
    // v3.8.7: pass scanRoots so setup() can refuse if VIPENC blobs
    // exist on disk and no prior config was found.  This is the
    // forward-fix that would have caught the affected user's
    // disable-then-re-enable disaster before any data was lost.
    const scanRoots = [];
    try { if (casesDir) scanRoots.push(casesDir); } catch (_) {}
    const recoveryKey = security.setup(password, {
      scanRoots,
      allowOverwriteEncrypted: !!allowOverwriteEncrypted
    });
    try { audit && audit.write(AUDIT_EVENTS.SECURITY_ENABLED, {}); } catch (_) {}
    return { success: true, recoveryKey };
  } catch (e) {
    if (e.code === 'EXISTING_ENCRYPTED_FILES') {
      return {
        success: false,
        error: e.message,
        code: 'EXISTING_ENCRYPTED_FILES',
        samples: e.samples || []
      };
    }
    return { success: false, error: e.message };
  }
});

ipcMain.handle('security-unlock', async (event, { password }) => {
  const success = security.unlock(password);
  if (!success) {
    try { audit && audit.write(AUDIT_EVENTS.SECURITY_UNLOCK_FAIL, { method: 'password' }); } catch (_) {}
    return { success: false, vaultData: null };
  }
  // Decrypt vault and return localStorage snapshot
  let vaultData = null;
  try {
    const raw = security.decryptVault();
    if (raw) vaultData = JSON.parse(raw);
  } catch (e) { console.error('Vault decrypt:', e.message); }
  try { audit && audit.write(AUDIT_EVENTS.SECURITY_UNLOCK, { method: 'password' }); } catch (_) {}
  // Word saves made while locked (or before a crash) can now go into the case.
  _workingDocsRecover('unlock');
  return { success: true, vaultData };
});

ipcMain.handle('security-recover', async (event, { recoveryKey }) => {
  const success = security.recover(recoveryKey);
  if (!success) {
    try { audit && audit.write(AUDIT_EVENTS.SECURITY_UNLOCK_FAIL, { method: 'recovery_key' }); } catch (_) {}
    return { success: false, vaultData: null };
  }
  let vaultData = null;
  try {
    const raw = security.decryptVault();
    if (raw) vaultData = JSON.parse(raw);
  } catch (e) { console.error('Vault decrypt:', e.message); }
  try { audit && audit.write(AUDIT_EVENTS.SECURITY_RECOVERY, {}); } catch (_) {}
  // Word saves made while locked (or before a crash) can now go into the case.
  _workingDocsRecover('recovery-key');
  return { success: true, vaultData };
});

ipcMain.handle('security-change-password', async (event, { newPassword }) => {
  try {
    security.changePassword(newPassword);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('security-new-recovery-key', async () => {
  try {
    const recoveryKey = security.generateNewRecoveryKey();
    return { success: true, recoveryKey };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('security-disable', async (event) => {
  try {
    // v3.8.7: pass casesDir so disable() actually decrypts case files
    // before flipping the flag.  The pre-fix version only decrypted
    // vault.enc, leaving every case file on disk encrypted with the
    // master key it was about to throw away.  Emit progress so the
    // renderer can show a per-file progress bar.
    const scanRoots = [];
    try { if (casesDir) scanRoots.push(casesDir); } catch (_) {}
    const sender = event && event.sender;
    const onProgress = (p) => {
      try { sender && sender.send('security-disable-progress', p); } catch (_) {}
    };
    const report = security.disable({ scanRoots, onProgress });
    _unhideCasesDir();
    try { audit && audit.write(AUDIT_EVENTS.SECURITY_DISABLED, {
      decrypted: (report && report.decrypted && report.decrypted.length) || 0,
      failed:    (report && report.failed    && report.failed.length)    || 0
    }); } catch (_) {}
    return { success: true, report };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ─────────────────────────────────────────────────────────────────
// v3.8.7 — Field Security Recovery IPC
// ─────────────────────────────────────────────────────────────────
// Recovers VIPENC-encrypted files when SecurityManager state has been
// lost (disable+re-enable, accidental config overwrite, etc.) by
// accepting an externally-supplied security.json + password OR
// recovery key.  Sessions are tracked by opaque ID; credentials and
// derived master keys NEVER leave the main process.
const SecurityRecovery = require('./modules/security-recovery');
const _recoverySessions = new Map();
function _newSessionId() {
  return 'rs_' + require('crypto').randomBytes(8).toString('hex');
}
function _scanRootsForRecovery() {
  const out = [];
  try { out.push(app.getPath('userData')); } catch (_) {}
  try { if (casesDir) out.push(casesDir); } catch (_) {}
  return out;
}

ipcMain.handle('security-recovery-create-session', async (event, args) => {
  const { configPath, credential, credentialKind } = args || {};
  if (!configPath || !credential || !credentialKind) {
    return { success: false, error: 'configPath, credential, credentialKind required' };
  }
  try {
    const session = await SecurityRecovery.createSession({
      configPath, credential, credentialKind
    });
    if (!session.deriveResult.success) {
      session.dispose();
      try { audit && audit.write(AUDIT_EVENTS.SECURITY_UNLOCK_FAIL, {
        method: 'recovery_' + credentialKind
      }); } catch (_) {}
      return { success: false, error: session.deriveResult.error };
    }
    const sessionId = _newSessionId();
    _recoverySessions.set(sessionId, session);
    try { audit && audit.write(AUDIT_EVENTS.SECURITY_RECOVERY, {
      stage: 'session_created', kind: credentialKind
    }); } catch (_) {}
    return { success: true, sessionId };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('security-recovery-scan', async (event, args) => {
  const { sessionId, roots } = args || {};
  const session = _recoverySessions.get(sessionId);
  if (!session) return { success: false, error: 'Session not found (call create-session first)' };
  try {
    const useRoots = (Array.isArray(roots) && roots.length) ? roots : _scanRootsForRecovery();
    const result = await session.scan(useRoots);
    return { success: true, ...result };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('security-recovery-preflight', async (event, args) => {
  const { sessionId, workingDir } = args || {};
  const session = _recoverySessions.get(sessionId);
  if (!session) return { success: false, error: 'Session not found' };
  if (!workingDir) return { success: false, error: 'workingDir required' };
  const sender = event && event.sender;
  try {
    const result = await session.preflightBackup({
      workingDir,
      onProgress: (p) => { try { sender && sender.send('security-recovery-progress', p); } catch (_) {} }
    });
    try { audit && audit.write(AUDIT_EVENTS.SECURITY_RECOVERY, {
      stage: 'preflight_done',
      backupDir: result.backupDir,
      copiedFiles: result.copiedFiles
    }); } catch (_) {}
    return { success: true, ...result };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('security-recovery-decrypt-all', async (event, args) => {
  const { sessionId } = args || {};
  const session = _recoverySessions.get(sessionId);
  if (!session) return { success: false, error: 'Session not found' };
  const sender = event && event.sender;
  try {
    const report = await session.decryptAll({
      onProgress: (p) => { try { sender && sender.send('security-recovery-progress', p); } catch (_) {} }
    });
    try { audit && audit.write(AUDIT_EVENTS.SECURITY_RECOVERY, {
      stage: 'decrypt_done',
      decrypted: report.decrypted.length,
      failed: report.failed.length,
      skipped: report.skipped.length
    }); } catch (_) {}
    return { success: true, report };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('security-recovery-dispose', async (event, args) => {
  const { sessionId } = args || {};
  const session = _recoverySessions.get(sessionId);
  if (session) {
    try { session.dispose(); } catch (_) {}
    _recoverySessions.delete(sessionId);
  }
  return { success: true };
});

ipcMain.handle('security-recovery-pick-config', async (event) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select original security.json',
    properties: ['openFile'],
    filters: [
      { name: 'VIPER Security Config', extensions: ['json'] }
    ]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('security-recovery-pick-working-dir', async (event) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select a working directory for pre-flight backup',
    properties: ['openDirectory', 'createDirectory']
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('security-recovery-pick-search-root', async (event) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Pick a folder to search for security.json',
    properties: ['openDirectory'],
    defaultPath: process.env.SystemDrive ? (process.env.SystemDrive + '\\') : 'C:\\'
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

// Walks a root directory looking for `security.json` and any
// `security.json.bak.*` shadows.  Defensive limits — never crawls
// system / package / cache folders, max 90s wall clock, max depth 8,
// max 200 hits.  Returns { hits: [{path,size,mtime,isBackup}], stats }.
ipcMain.handle('security-recovery-search-config', async (event, args) => {
  const fs = require('fs');
  const path = require('path');
  const root = (args && args.root) || (process.env.SystemDrive ? (process.env.SystemDrive + '\\') : 'C:\\');
  const sender = event && event.sender;
  const startedAt = Date.now();
  const MAX_MS = 90 * 1000;
  const MAX_DEPTH = 8;
  const MAX_HITS = 200;
  // Folders we will not descend into — saves enormous time and avoids
  // surfacing junk paths.  Match is case-insensitive on basename.
  const SKIP_NAMES = new Set([
    'windows', 'program files', 'program files (x86)', '$recycle.bin',
    'system volume information', 'programdata', 'msocache', 'recovery',
    'node_modules', '.git', '.svn', '.hg', '.cache',
    'temp', 'tmp', 'cache', 'caches', 'logs', 'log',
    'application data', // legacy junction
  ]);
  const hits = [];
  let dirsScanned = 0;
  let lastEmit = 0;
  function emit(phase, currentPath) {
    const now = Date.now();
    if (now - lastEmit < 100) return;
    lastEmit = now;
    try { sender && sender.send('security-recovery-search-progress', {
      phase, dirsScanned, hits: hits.length, currentPath: currentPath || ''
    }); } catch (_) {}
  }
  function walk(dir, depth) {
    if (Date.now() - startedAt > MAX_MS) return;
    if (hits.length >= MAX_HITS) return;
    if (depth > MAX_DEPTH) return;
    dirsScanned++;
    emit('walking', dir);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      if (Date.now() - startedAt > MAX_MS) return;
      if (hits.length >= MAX_HITS) return;
      const name = entry.name;
      const lower = name.toLowerCase();
      const full = path.join(dir, name);
      if (entry.isFile()) {
        // Match security.json or security.json.bak.<anything>
        if (lower === 'security.json' || lower.startsWith('security.json.bak.')) {
          try {
            const st = fs.statSync(full);
            hits.push({
              path: full,
              size: st.size,
              mtime: st.mtime.toISOString(),
              isBackup: lower !== 'security.json'
            });
          } catch (_) {}
        }
      } else if (entry.isDirectory()) {
        if (SKIP_NAMES.has(lower)) continue;
        // Junctions can recurse forever — skip reparse points.
        try {
          const lst = fs.lstatSync(full);
          if (lst.isSymbolicLink()) continue;
        } catch (_) { continue; }
        walk(full, depth + 1);
      }
    }
  }
  try {
    walk(root, 0);
    emit('done', '');
    const elapsed = Date.now() - startedAt;
    return {
      success: true,
      hits,
      stats: {
        dirsScanned,
        elapsedMs: elapsed,
        truncated: hits.length >= MAX_HITS || elapsed >= MAX_MS,
        rootSearched: root
      }
    };
  } catch (e) {
    return { success: false, error: e.message, hits, stats: { dirsScanned } };
  }
});

// Returns a quick summary of how many VIPENC blobs exist on disk
// under the standard scan roots, without requiring a recovery session.
// Used by the "Disable Field Security" flow to warn the user how many
// files will be touched BEFORE we touch them.
ipcMain.handle('security-scan-encrypted-summary', async (event) => {
  try {
    const SecurityManager = require('./modules/security');
    const roots = _scanRootsForRecovery();
    const byRoot = [];
    let totalFiles = 0;
    let totalBytes = 0;
    for (const r of roots) {
      try {
        const hits = SecurityManager.scanForEncryptedFiles(r);
        const bytes = hits.reduce((a, h) => a + (h.size || 0), 0);
        byRoot.push({ root: r, files: hits.length, bytes });
        totalFiles += hits.length;
        totalBytes += bytes;
      } catch (e) {
        byRoot.push({ root: r, files: 0, bytes: 0, error: e.message });
      }
    }
    return { success: true, totalFiles, totalBytes, byRoot };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Pre-lock URL stash — survives lock→unlock within a single app session,
// but is intentionally NOT persisted (in-memory only). On a full app
// quit/relaunch this resets to null, so the next launch lands on Dashboard.
let preLockUrl = null;

ipcMain.handle('security-navigate-app', async () => {
  // Called after successful unlock/setup to navigate to main app.
  // If we stashed a pre-lock URL, restore that exact screen; otherwise
  // (fresh launch, no prior lock this session) land on the Dashboard.
  if (mainWindow) {
    let target = 'http://localhost:8000/index.html';
    if (preLockUrl && /^http:\/\/localhost:8000\//.test(preLockUrl)
        && !/security-login\.html/.test(preLockUrl)) {
      target = preLockUrl;
    }
    preLockUrl = null; // single-use; clear after consuming
    mainWindow.loadURL(target);
  }
  return { success: true };
});

ipcMain.handle('security-save-vault', async (event, data) => {
  // Encrypt localStorage snapshot to vault (called by renderer before lock)
  try {
    security.encryptVault(data);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('security-lock', async (event, opts) => {
  const reason = (opts && opts.reason) || 'manual';
  // Lock master key and navigate back to login page.
  // Capture the current URL FIRST so we can restore it on unlock.
  try {
    if (mainWindow && mainWindow.webContents) {
      const cur = mainWindow.webContents.getURL();
      if (cur && /^http:\/\/localhost:8000\//.test(cur)
          && !/security-login\.html/.test(cur)) {
        preLockUrl = cur;
      }
    }
  } catch (_) { /* ignore */ }
  // Bring in every pending Word save while the key is still available.
  const _wdLock = _workingDocsCheckIn('lock');
  if (security) security.lock();
  // Drop any decrypted copy Source Validation is holding in memory.
  try { require('./modules/_shared/source-locator').onLock(); } catch (_) {}
  if (_wdLock.stillOpen.length && mainWindow && !mainWindow.isDestroyed()) {
    // Not awaited: the lock must not wait on the officer reading this.
    dialog.showMessageBox(mainWindow, {
      type: 'info',
      title: 'Word documents still open',
      message: 'Everything you saved has gone into the case.',
      detail: 'Still open in Word: ' + _wdLock.stillOpen.join(', ') + '.\n\nAnything you save in Word while VIPER is locked is kept and goes into the case when you unlock.',
    }).catch(() => {});
  }
  try {
    const evt = reason === 'idle' ? AUDIT_EVENTS.SECURITY_IDLE_LOCK : AUDIT_EVENTS.SECURITY_LOCK;
    audit && audit.write(evt, { reason });
  } catch (_) {}
  if (mainWindow) {
    mainWindow.loadURL('http://localhost:8000/security-login.html');
  }
  return { success: true };
});

// ─── Audit Log IPC ──────────────────────────────────────────────────
// Read recent entries (decrypted in-place when security is unlocked).
ipcMain.handle('audit-log-read', async (event, opts) => {
  if (!audit) return { success: false, error: 'Audit logger not initialized' };
  try {
    const limit = (opts && Number.isInteger(opts.limit)) ? opts.limit : 200;
    const entries = await audit.readTail(limit);
    return { success: true, entries };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Export the full audit chain (across rotated files) to a user-chosen file.
// Writes plaintext JSONL — exporter is responsible for safe handling.
ipcMain.handle('audit-log-export', async () => {
  if (!audit) return { success: false, error: 'Audit logger not initialized' };
  try {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Audit Log',
      defaultPath: `VIPER_audit_${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`,
      filters: [
        { name: 'JSON Lines', extensions: ['jsonl'] },
        { name: 'All Files', extensions: ['*'] }
      ]
    });
    restoreFocus();
    if (result.canceled || !result.filePath) return { success: false, canceled: true };

    const entries = await audit.exportAll();
    const lines = entries.map(e => JSON.stringify(e)).join('\n') + '\n';
    fs.writeFileSync(result.filePath, lines, 'utf-8');
    try {
      audit.write(AUDIT_EVENTS.AUDIT_LOG_EXPORTED, {
        path: result.filePath,
        entries: entries.length,
      });
    } catch (_) {}
    return { success: true, path: result.filePath, entries: entries.length };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Verify the SHA-256 hash chain across all rotated files.
ipcMain.handle('audit-log-verify', async () => {
  if (!audit) return { success: false, error: 'Audit logger not initialized' };
  try {
    const result = await audit.verifyChain();
    try {
      audit.write(AUDIT_EVENTS.AUDIT_LOG_VERIFIED, {
        ok: result.ok,
        total: result.totalEntries,
        broken_at: result.brokenAt || null,
        reason: result.reason || null,
      });
    } catch (_) {}
    return { success: true, result };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Toggle Windows Event Log forwarding. Persists to audit-prefs.json next
// to the audit log so it survives restarts.
ipcMain.handle('audit-log-set-event-forwarding', async (event, enabled) => {
  if (!audit) return { success: false, error: 'Audit logger not initialized' };
  try {
    audit.setEventLogForwarding(!!enabled);
    try {
      const prefPath = path.join(app.getPath('userData'), 'audit-prefs.json');
      fs.writeFileSync(prefPath, JSON.stringify({ eventLogEnabled: !!enabled }, null, 2), 'utf-8');
    } catch (_) {}
    try {
      audit.write(AUDIT_EVENTS.SETTINGS_CHANGED, {
        setting: 'audit_event_log_forwarding',
        value: !!enabled,
      });
    } catch (_) {}
    return { success: true, enabled: !!enabled };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Renderer-side write hook. Intentionally narrow: only events from the
// frozen vocabulary are accepted — write() rejects anything else.
ipcMain.handle('audit-log-write', async (event, payload) => {
  if (!audit) return { success: false, error: 'Audit logger not initialized' };
  try {
    const eventType = payload && payload.event;
    const data = (payload && payload.data) || {};
    if (!eventType) return { success: false, error: 'Missing event type' };
    // Language pack install / remove / check results come from the Pack Manager only.
    if (/^translation_pack_/i.test(String(eventType))) return { success: false, error: 'Language pack audit entries are written by the main process only' };
    audit.write(eventType, data);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});
// --- Select evidence files or folder via native dialog ---
// Recursively list a folder for the Evidence form. Shared by the folder
// picker and by "Point to where it's stored", which needs the listing of a
// folder the officer has already chosen (e.g. a Cellebrite Reader package).
// An unreadable sub-folder is reported, not fatal.
// Asynchronous: a phone extraction can hold hundreds of thousands of files,
// and the old synchronous walk froze the whole app while it ran. Progress
// goes to the asking window as 'evidence-scan-progress' so it can show
// "Reading folder… N files".
const _evidenceCopy = require('./modules/_shared/evidence-copy.js');
async function _listEvidenceFolder(dirPath, event) {
  const send = _evidenceCopy.progressSender(event, 'evidence-scan-progress', { folder: path.basename(dirPath) });
  send({ phase: 'start', files: 0, bytes: 0 }, true);
  try {
    return await _evidenceCopy.listFolder(dirPath, {
      onProgress: (p, force) => send({ phase: 'scan', files: p.files, bytes: p.bytes }, force),
    });
  } finally {
    send({ phase: 'done' }, true);
  }
}

ipcMain.handle('evidence-list-folder', async (event, folderPath) => {
  try {
    const p = String(folderPath || '');
    if (!p || !fs.existsSync(p) || !fs.statSync(p).isDirectory()) {
      return { success: false, error: 'That folder could not be found.' };
    }
    return { success: true, ...(await _listEvidenceFolder(p, event)) };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('select-evidence-files', async (event, { mode, filters: customFilters, title: customTitle } = {}) => {
  // mode: 'files' or 'folder'
  const props = mode === 'folder'
    ? ['openDirectory']
    : ['openFile', 'multiSelections'];
  // For single-file modes (e.g., NCMEC PDF / ZIP picks) the caller can suppress multi-selection
  if (mode === 'files-single') {
    props.splice(0, props.length, 'openFile');
  }
  const dialogOpts = {
    title: customTitle || (mode === 'folder' ? 'Select Evidence Folder' : 'Select Evidence Files'),
    properties: props,
    filters: mode === 'folder' ? [] : (customFilters || [{ name: 'All Files', extensions: ['*'] }]),
  };
  const result = await dialog.showOpenDialog(mainWindow, dialogOpts);
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;

  if (mode === 'folder') {
    // Recursively collect all files in folder
    return _listEvidenceFolder(result.filePaths[0], event);
  }

  // files mode — return list of selected files
  const files = result.filePaths.map(fp => {
    const stat = fs.statSync(fp);
    return { name: path.basename(fp), path: fp, relativePath: path.basename(fp), size: stat.size };
  });
  return { files };
});

// --- Copy an evidence file from source path to case Evidence dir ---
// Measured: the Node runtime inside Electron refuses readFileSync on anything
// over 2 GiB (ERR_FS_FILE_TOO_LARGE), so this handler used to fail on every
// long surveillance video and every phone or computer extraction. An
// unencrypted copy is now STREAMED (evidence-copy.js) — no size limit, flat
// memory, byte progress on 'evidence-copy-progress' (tagged with the
// caller's jobId) and cancellable through 'evidence-copy-cancel'. Field
// Security encrypts whole files in memory, so an ENCRYPTED copy still has a
// ceiling; past it we refuse with a message that points the officer at
// "Point to where it's stored" instead of failing obscurely.
const EVIDENCE_ENCRYPT_MAX_BYTES = 1900 * 1024 * 1024;
// Every evidence folder name from the renderer goes through this: the name now
// carries the item's free-text description, so it must stay one safe segment.
const _evidenceFolderLib = require('./modules/_shared/evidence-folder-name.js');
function _evidenceFolder(tag) {
  const f = _evidenceFolderLib.safeSegment(tag);
  if (!f) throw new Error('Invalid evidence folder name');
  return f;
}
ipcMain.handle('copy-evidence-file', async (event, { caseNumber, evidenceTag, sourcePath, relativePath, jobId }) => {
  try {
    const fileName = relativePath || path.basename(sourcePath);
    const evidenceDir = path.join(casesDir, caseNumber, 'Evidence', _evidenceFolder(evidenceTag));
    fs.mkdirSync(evidenceDir, { recursive: true });

    // Preserve subfolder structure
    const destPath = path.join(evidenceDir, fileName);
    const destDir = path.dirname(destPath);
    fs.mkdirSync(destDir, { recursive: true });

    const send = _evidenceCopy.progressSender(event, 'evidence-copy-progress', { jobId: jobId == null ? null : String(jobId), file: fileName });
    const encrypting = !!(security && security.isEnabled() && security.isUnlocked());
    if (!encrypting) {
      const ac = _evidenceCopy.beginJob(jobId);
      try {
        await _evidenceCopy.streamCopy(sourcePath, destPath, {
          signal: ac.signal,
          onProgress: (done, total) => send({ fileBytesDone: done, fileBytes: total }),
        });
      } finally {
        _evidenceCopy.endJob(jobId);
      }
      return destPath;
    }

    if (_evidenceCopy.isCancelled(jobId)) throw new Error('COPY_CANCELLED: The copy was cancelled.');
    const size = (await fs.promises.stat(sourcePath)).size;
    if (size > EVIDENCE_ENCRYPT_MAX_BYTES) {
      const gb = (size / (1024 * 1024 * 1024)).toFixed(1);
      throw new Error(`TOO_LARGE_TO_ENCRYPT: "${path.basename(sourcePath)}" is ${gb} GB, too large to encrypt into the case folder while Field Security is on. Choose "Reference only — do not copy" for this evidence instead.`);
    }
    send({ fileBytesDone: 0, fileBytes: size, encrypting: true }, true);
    const buffer = await fs.promises.readFile(sourcePath);
    await fs.promises.writeFile(destPath, security.encryptBuffer(buffer));
    send({ fileBytesDone: size, fileBytes: size, encrypting: true }, true);
    return destPath;
  } catch (error) {
    if (!/^COPY_CANCELLED:/.test(String(error && error.message))) console.error('Failed to copy evidence file:', error);
    throw error;
  }
});

// Cancel a running evidence copy (Cancel button on the progress window).
// The job stays cancelled, so the renderer's next per-file call refuses too;
// 'evidence-copy-clear' forgets it once the renderer has cleaned up.
ipcMain.handle('evidence-copy-cancel', async (event, jobId) => ({ success: _evidenceCopy.cancelJob(jobId) }));
ipcMain.handle('evidence-copy-clear', async (event, jobId) => { _evidenceCopy.clearJob(jobId); return { success: true }; });

// Free space on the drive that holds this case's folder — checked before a
// copy starts, so a 200 GB extraction fails up front, not 90% of the way in.
ipcMain.handle('evidence-free-space', async (event, { caseNumber } = {}) => {
  try {
    const cn = String(caseNumber || '');
    const target = (cn && !/[\\/]/.test(cn) && cn !== '.' && cn !== '..') ? path.join(casesDir, cn) : casesDir;
    const free = await _evidenceCopy.freeBytes(target);
    return { success: free != null, freeBytes: free, path: target };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// --- Remove an evidence item's files from the case folder (after a DA export) ---
// The record, its stats and its listing stay in VIPER; only the bytes on disk
// go. This is the one place VIPER deletes evidence files, so it is narrow on
// purpose:
//   - every path must sit strictly INSIDE cases/<caseNumber>/Evidence/
//     (the Evidence folder itself is never a target);
//   - only regular files are removed — never a directory, never a link;
//   - `keep` lists files another evidence item still points at (two items can
//     share a tag folder), and those are left alone;
//   - empty folders left behind are pruned, stopping at Evidence/.
// Two roots are accepted because the Cellebrite folder copy has historically
// written under userData/cases even when the case folder lives elsewhere.
ipcMain.handle('evidence-release-files', async (event, { caseNumber, paths, keep } = {}) => {
  const out = { success: false, removed: 0, freedBytes: 0, missing: 0, kept: 0, failed: [], refused: [] };
  const cn = String(caseNumber || '');
  if (!cn || /[\\/]/.test(cn) || cn === '.' || cn === '..') {
    out.error = 'No case number.';
    return out;
  }
  const roots = [];
  for (const base of [casesDir, path.join(app.getPath('userData'), 'cases')]) {
    const r = path.resolve(base, cn, 'Evidence');
    if (!roots.some(x => path.relative(x, r) === '')) roots.push(r);
  }
  const rootOf = (abs) => roots.find(r => {
    const rel = path.relative(r, abs);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  });
  const key = (p) => {
    const a = path.resolve(String(p));
    return process.platform === 'win32' ? a.toLowerCase() : a;
  };
  const keepSet = new Set((Array.isArray(keep) ? keep : []).filter(p => typeof p === 'string' && p).map(key));

  const touched = new Map(); // dir -> root
  for (const p of (Array.isArray(paths) ? paths : [])) {
    if (typeof p !== 'string' || !p) { out.refused.push(String(p)); continue; }
    const abs = path.resolve(p);
    const root = rootOf(abs);
    if (!root) { out.refused.push(p); continue; }
    if (keepSet.has(key(abs))) { out.kept++; continue; }
    let st;
    try { st = await fs.promises.lstat(abs); }
    catch (e) {
      if (e.code === 'ENOENT') out.missing++;
      else out.failed.push({ path: p, error: e.message });
      continue;
    }
    if (!st.isFile()) { out.refused.push(p); continue; }
    try {
      await fs.promises.unlink(abs);
      out.removed++;
      out.freedBytes += st.size;
      touched.set(path.dirname(abs), root);
    } catch (e) {
      out.failed.push({ path: p, error: e.message });
    }
  }

  // Prune folders the removal emptied, deepest first, never past Evidence/.
  const dirs = Array.from(touched.keys()).sort((a, b) => b.length - a.length);
  for (const d0 of dirs) {
    const root = touched.get(d0);
    let d = d0;
    while (rootOf(d) === root) {
      try { fs.rmdirSync(d); } catch (_) { break; } // not empty, or in use
      d = path.dirname(d);
    }
  }

  out.success = out.failed.length === 0 && out.refused.length === 0;
  console.log(`[evidence-release-files] case=${cn} removed=${out.removed} freed=${out.freedBytes} missing=${out.missing} kept=${out.kept} failed=${out.failed.length} refused=${out.refused.length}`);
  return out;
});

// --- Evidence file storage (replaces Tauri save_evidence_file) ---
ipcMain.handle('save-evidence-file', async (event, data) => {
  try {
    const { caseNumber, evidenceTag, fileName, fileData } = data;
    const evidenceDir = path.join(casesDir, caseNumber, 'Evidence', _evidenceFolder(evidenceTag));
    fs.mkdirSync(evidenceDir, { recursive: true });

    const filePath = path.join(evidenceDir, fileName);
    const buffer = Buffer.from(fileData);

    // Encrypt evidence if security is enabled and unlocked
    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(filePath, security.encryptBuffer(buffer));
    } else {
      fs.writeFileSync(filePath, buffer);
    }

    console.log(`Evidence saved: ${filePath} (${buffer.length} bytes)`);
    return filePath;
  } catch (error) {
    console.error('Failed to save evidence file:', error);
    throw error;
  }
});

// --- App-level (non-case) file storage for ICAC resource features ---
// Used by Public Outreach materials + Resources (ported from ICAC P.U.L.S.E.).
// Files are copied into <casesDir>/_appdata/<subdir>/ with a unique,
// collision-safe name. Returns the ABSOLUTE path (stored in localStorage
// alongside the metadata record). Written PLAIN (these are shareable
// training materials, not case evidence); open-file still reads them fine.
function _appDataTarget(subdir, fileName) {
  const safeSub = String(subdir || 'misc').replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = path.join(casesDir, '_appdata', safeSub);
  fs.mkdirSync(dir, { recursive: true });
  // Collision-safe unique name: <base>__<timestamp><ext>
  const base = path.basename(String(fileName || 'file'));
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length) || 'file';
  return { base, filePath: path.join(dir, `${stem}__${Date.now()}${ext}`) };
}

// Preferred path: copy straight from the file the user picked, so a large
// presentation (hundreds of MB) never travels through the renderer. The old
// byte-array route died with "Invalid array length" on a 252 MB .pptx and
// left the Add Material button on "Saving…" forever.
ipcMain.handle('copy-appdata-file', async (event, data) => {
  try {
    const { subdir, sourcePath } = data || {};
    const ofs = require('original-fs');
    const src = String(sourcePath || '');
    if (!src || !path.isAbsolute(src)) return { success: false, error: 'No source file path' };
    const st = await ofs.promises.stat(src);
    if (!st.isFile()) return { success: false, error: 'Not a file' };
    const { base, filePath } = _appDataTarget(subdir, path.basename(src));
    await ofs.promises.copyFile(src, filePath);
    console.log(`App-data file copied: ${filePath} (${st.size} bytes)`);
    return { success: true, path: filePath, fileName: base };
  } catch (error) {
    console.error('Failed to copy app-data file:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('save-appdata-file', async (event, data) => {
  try {
    const { subdir, fileName, fileData } = data || {};
    const { base, filePath } = _appDataTarget(subdir, fileName);

    // fileData: a Uint8Array (current renderer) or a plain number array (older callers).
    await fs.promises.writeFile(filePath, Buffer.from(fileData));
    console.log(`App-data file saved: ${filePath}`);
    return { success: true, path: filePath, fileName: base };
  } catch (error) {
    console.error('Failed to save app-data file:', error);
    return { success: false, error: error.message };
  }
});

// --- Delete an app-level file (Public Outreach material / Resource) ---
// Safety: only allow deletion inside <casesDir>/_appdata/.
ipcMain.handle('delete-appdata-file', async (event, filePath) => {
  try {
    if (!filePath) return { success: true };
    const root = path.resolve(path.join(casesDir, '_appdata'));
    const resolved = path.resolve(String(filePath));
    if (!resolved.startsWith(root)) {
      return { success: false, error: 'Refusing to delete file outside _appdata' };
    }
    if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
    return { success: true };
  } catch (error) {
    console.error('Failed to delete app-data file:', error);
    return { success: false, error: error.message };
  }
});

// --- Route a Resource-Hub download to its final destination ---
// Called by the renderer after the user picks where the file should go.
// Sources are always a temp file under `${os.tmpdir()}/viper-rh-downloads/`
// produced by the will-download interceptor; we move/encrypt them
// into the case folder and clean up.
ipcMain.handle('rh-download-route', async (_e, payload) => {
  try {
    const action   = payload && payload.action;
    const tempPath = payload && payload.tempPath;
    if (!tempPath || !fs.existsSync(tempPath)) {
      return { success: false, error: 'Source file no longer exists' };
    }
    // Hard safety: tempPath must live inside our temp dir
    const tmpRoot = path.join(os.tmpdir(), 'viper-rh-downloads');
    if (path.resolve(tempPath).indexOf(path.resolve(tmpRoot)) !== 0) {
      return { success: false, error: 'Invalid source path' };
    }

    const fileName = _sanitizeNameSafe(payload.fileName || path.basename(tempPath));

    if (action === 'cancel') {
      try { fs.unlinkSync(tempPath); } catch (_) {}
      return { success: true, action: 'cancel' };
    }

    if (action === 'downloads') {
      const dlDir = app.getPath('downloads');
      let dest = path.join(dlDir, fileName);
      // Avoid clobbering existing file
      if (fs.existsSync(dest)) {
        const ext = path.extname(fileName);
        const base = path.basename(fileName, ext);
        dest = path.join(dlDir, `${base}-${Date.now()}${ext}`);
      }
      fs.copyFileSync(tempPath, dest);
      try { fs.unlinkSync(tempPath); } catch (_) {}
      try { shell.showItemInFolder(dest); } catch (_) {}
      return { success: true, action: 'downloads', path: dest };
    }

    const caseNumber = _safeCaseNumber(payload.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };

    if (action === 'evidence') {
      const evidenceTag = _sanitizeNameSafe(payload.evidenceTag || 'Imports');
      const evidenceDir = path.join(casesDir, caseNumber, 'Evidence', evidenceTag);
      fs.mkdirSync(evidenceDir, { recursive: true });

      let dest = path.join(evidenceDir, fileName);
      if (fs.existsSync(dest)) {
        const ext = path.extname(fileName);
        const base = path.basename(fileName, ext);
        dest = path.join(evidenceDir, `${base}-${Date.now()}${ext}`);
      }
      const buffer = fs.readFileSync(tempPath);
      if (security && security.isEnabled() && security.isUnlocked()) {
        fs.writeFileSync(dest, security.encryptBuffer(buffer));
      } else {
        fs.writeFileSync(dest, buffer);
      }
      try { fs.unlinkSync(tempPath); } catch (_) {}
      return {
        success: true,
        action: 'evidence',
        path: dest,
        size: buffer.length,
        evidenceTag,
        fileName: path.basename(dest),
      };
    }

    if (action === 'warrant-production') {
      const subfolder = 'Production';
      const warrantDir = path.join(casesDir, caseNumber, 'Warrants', subfolder);
      fs.mkdirSync(warrantDir, { recursive: true });
      let dest = path.join(warrantDir, fileName);
      if (fs.existsSync(dest)) {
        const ext = path.extname(fileName);
        const base = path.basename(fileName, ext);
        dest = path.join(warrantDir, `${base}-${Date.now()}${ext}`);
      }
      const buffer = fs.readFileSync(tempPath);
      if (security && security.isEnabled() && security.isUnlocked()) {
        fs.writeFileSync(dest, security.encryptBuffer(buffer));
      } else {
        fs.writeFileSync(dest, buffer);
      }
      try { fs.unlinkSync(tempPath); } catch (_) {}
      return { success: true, action: 'warrant-production', path: dest, size: buffer.length, fileName: path.basename(dest) };
    }

    return { success: false, error: `Unknown action: ${action}` };
  } catch (err) {
    console.error('rh-download-route failed:', err);
    return { success: false, error: err.message || String(err) };
  }
});

function _sanitizeNameSafe(n) {
  return String(n || '').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 180) || 'file';
}

// --- Capture current Resource-Hub BrowserView as PDF ---
// Uses Electron's native webContents.printToPDF() — captures the full
// rendered page (including content below the fold). The resulting file
// is written to the same temp dir as downloads, then `rh-download-ready`
// is emitted so the existing destination-picker modal handles routing.
const _rhResourceMap = () => {
  const map = {
    flock:          { bv: flockBrowserView,          label: 'Flock Safety',     defaultTag: 'Flock-Reports'    },
    tlo:            { bv: tloBrowserView,            label: 'TLO',              defaultTag: 'TLO-Reports'      },
    accurint:       { bv: accurintBrowserView,       label: 'Accurint',         defaultTag: 'Accurint-Reports' },
    whooster:       { bv: whoosterBrowserView,       label: 'Whooster',         defaultTag: 'Whooster-Reports' },
    vigilant:       { bv: vigilantBrowserView,       label: 'Vigilant LPR',     defaultTag: 'Vigilant-Reports' },
    icacDataSystem: { bv: icacDataSystemBrowserView, label: 'ICAC Data System', defaultTag: 'CyberTip-Reports' },
    icacCops:       { bv: icacCopsBrowserView,       label: 'ICACCOPS',         defaultTag: 'ICACCOPS-Reports' },
    gridcop:        { bv: gridcopBrowserView,        label: 'Gridcop',          defaultTag: 'Gridcop-Reports'  },
    callyo:         { bv: callyoBrowserView,         label: 'Callyo',           defaultTag: 'Callyo-Reports'   },
    outlook:        { bv: outlookBrowserView,        label: 'Outlook Email',    defaultTag: 'Outlook-Reports'  },
    leadsOnline:    { bv: leadsOnlineBrowserView,    label: 'LeadsOnline',      defaultTag: 'LeadsOnline-Reports' },
    claimSearch:    { bv: claimSearchBrowserView,    label: 'ISO ClaimSearch',  defaultTag: 'ClaimSearch-Reports' },
    osintIndustries:{ bv: osintIndustriesBrowserView,label: 'OSINT Industries', defaultTag: 'OSINT-Reports'    },
    idiCore:        { bv: idiCoreBrowserView,        label: 'idiCORE',          defaultTag: 'idiCORE-Reports'  },
  };
  // User-added tools participate in capture-to-Evidence on the same
  // terms as the built-ins. Only tools with a live view are listed.
  for (const entry of customTools.values()) {
    if (!entry.view || !entry.view.webContents || entry.view.webContents.isDestroyed()) continue;
    map[entry.id] = {
      bv: entry.view,
      label: entry.label,
      defaultTag: _ctSanitizeTag(entry.label) + '-Reports',
    };
  }
  return map;
};

ipcMain.handle('rh-capture-pdf', async (_e, payload) => {
  const resourceId = payload && payload.resourceId;
  const meta = _rhResourceMap()[resourceId];
  if (!meta || !meta.bv || meta.bv.webContents.isDestroyed()) {
    return { success: false, error: 'Resource view not available' };
  }
  try {
    const wc = meta.bv.webContents;
    const url = wc.getURL() || '';
    let title = '';
    try { title = await wc.executeJavaScript('document.title || ""'); } catch (_) {}
    const safeTitle = _sanitizeNameSafe((title || meta.label).replace(/\s+/g, '_')).slice(0, 80);
    const ts = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    const fileName = `${safeTitle || meta.label.replace(/\s+/g, '_')}_${ts}.pdf`;

    const tempName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${fileName}`;
    const tempPath = path.join(rhDownloadTmpDir, tempName);

    const pdfBuf = await wc.printToPDF({
      printBackground: true,
      pageSize: 'Letter',
      margins: { marginType: 'custom', top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
    });
    fs.writeFileSync(tempPath, pdfBuf);
    const stat = fs.statSync(tempPath);

    mainWindow.webContents.send('rh-download-ready', {
      success: true,
      tempPath,
      fileName,
      size: stat.size,
      mime: 'application/pdf',
      sourceUrl: url,
      resource: meta.label,
      defaultTag: meta.defaultTag,
      capture: true,
    });
    return { success: true, fileName };
  } catch (err) {
    console.error('[rh-capture-pdf]', err);
    return { success: false, error: err.message || String(err) };
  }
});

// Screenshot of the visible part of a resource view, returned to the
// renderer as a PNG data URL. Used by "Send to board": the renderer saves
// it to Evidence and pins it on the Connection Board with its source URL.
ipcMain.handle('rh-capture-png', async (_e, payload) => {
  const resourceId = payload && payload.resourceId;
  const meta = _rhResourceMap()[resourceId];
  if (!meta || !meta.bv || meta.bv.webContents.isDestroyed()) {
    return { success: false, error: 'Resource view not available' };
  }
  try {
    const wc = meta.bv.webContents;
    const url = wc.getURL() || '';
    let title = '';
    try { title = await wc.executeJavaScript('document.title || ""'); } catch (_) {}
    const img = await wc.capturePage();
    if (!img || img.isEmpty()) return { success: false, error: 'The page is not visible yet' };
    return { success: true, dataUrl: 'data:image/png;base64,' + img.toPNG().toString('base64'), url, title, label: meta.label };
  } catch (err) {
    console.error('[rh-capture-png]', err);
    return { success: false, error: err.message || String(err) };
  }
});

// --- Capture current Resource-Hub BrowserView as SingleFile HTML ---
// Loads the SingleFile bundle (single-file-cli) into the BrowserView via
// executeJavaScript, then calls singlefile.getPageData() to produce a
// fully-inlined .html file with all assets embedded as base64 (images,
// fonts, stylesheets). Output is a true single-file archive — opens in
// any browser offline, no broken links.
let _sfScriptCache = null;
async function _loadSingleFileScript() {
  if (_sfScriptCache) return _sfScriptCache;
  try {
    // Bundle is ESM; use dynamic import to get the script string.
    // pathToFileURL ensures Windows path is converted correctly.
    const bundlePath = path.join(__dirname, 'node_modules', 'single-file-cli', 'lib', 'single-file-bundle.js');
    const fileUrl = url.pathToFileURL(bundlePath).href;
    const mod = await import(fileUrl);
    _sfScriptCache = mod.script;
    return _sfScriptCache;
  } catch (err) {
    console.error('[rh-capture-html] Failed to load SingleFile bundle:', err);
    throw err;
  }
}

ipcMain.handle('rh-capture-html', async (_e, payload) => {
  const resourceId = payload && payload.resourceId;
  const meta = _rhResourceMap()[resourceId];
  if (!meta || !meta.bv || meta.bv.webContents.isDestroyed()) {
    return { success: false, error: 'Resource view not available' };
  }
  try {
    const wc = meta.bv.webContents;
    const url2 = wc.getURL() || '';
    let title = '';
    try { title = await wc.executeJavaScript('document.title || ""'); } catch (_) {}
    const safeTitle = _sanitizeNameSafe((title || meta.label).replace(/\s+/g, '_')).slice(0, 80);
    const ts = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
    const fileName = `${safeTitle || meta.label.replace(/\s+/g, '_')}_${ts}.html`;

    const tempName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${fileName}`;
    const tempPath = path.join(rhDownloadTmpDir, tempName);

    // 1) Inject SingleFile bundle into the BrowserView's main world.
    const sfScript = await _loadSingleFileScript();
    await wc.executeJavaScript(sfScript, /* userGesture */ true);

    // 2) Run getPageData and return the inlined HTML.
    const html = await wc.executeJavaScript(`
      (async () => {
        try {
          const opts = {
            removeHiddenElements: false,
            removeUnusedStyles: false,
            removeUnusedFonts: false,
            removeImports: false,
            blockScripts: true,
            blockVideos: false,
            blockAudios: false,
            saveFavicon: true,
            removeFrames: false,
            compressHTML: true,
            backgroundSave: false,
            networkTimeout: 30000,
          };
          const pd = await singlefile.getPageData(opts);
          return pd && pd.content ? pd.content : '';
        } catch (e) {
          return '__SF_ERR__:' + (e && e.message ? e.message : String(e));
        }
      })()
    `, /* userGesture */ true);

    if (typeof html !== 'string' || !html) {
      return { success: false, error: 'SingleFile returned empty content' };
    }
    if (html.startsWith('__SF_ERR__:')) {
      return { success: false, error: html.slice('__SF_ERR__:'.length) };
    }

    fs.writeFileSync(tempPath, html, 'utf8');
    const stat = fs.statSync(tempPath);

    mainWindow.webContents.send('rh-download-ready', {
      success: true,
      tempPath,
      fileName,
      size: stat.size,
      mime: 'text/html',
      sourceUrl: url2,
      resource: meta.label,
      defaultTag: meta.defaultTag,
      capture: true,
    });
    return { success: true, fileName, size: stat.size };
  } catch (err) {
    console.error('[rh-capture-html]', err);
    return { success: false, error: err.message || String(err) };
  }
});

// ========== UC Chat Operations — evidence capture (PDF + SingleFile HTML) ==========
// Captures the live undercover chat BrowserView (managed by the uc-chat
// module) to a court-defensible artifact. Faithful parity with ICAC PULSE:
// stage the file, write a chain-of-custody row into the UC evidence_log
// (SHA-256 hashed), append a 'capture' chat event, then hand the staged
// file to VIPER's existing rh-download-ready routing modal so the officer
// can file it into the linked case folder.
function _ucCaptureTarget(chatId) {
  try {
    const bv = ucChat.getChatView(chatId);
    if (!bv || !bv.webContents || bv.webContents.isDestroyed()) {
      return { error: 'UC chat view not open — open the chat first.' };
    }
    return { bv };
  } catch (e) {
    return { error: `UC chat lookup failed: ${e && e.message || e}` };
  }
}

async function _ucStageCapture(chatId, ext, writeFn) {
  const t = _ucCaptureTarget(chatId);
  if (t.error) return { success: false, error: t.error };
  const wc = t.bv.webContents;
  const url = wc.getURL() || '';
  let title = '';
  try { title = await wc.executeJavaScript('document.title || ""'); } catch (_) {}
  const label = `UC Chat #${chatId}`;
  const safeTitle = _sanitizeNameSafe((title || label).replace(/\s+/g, '_')).slice(0, 80);
  const ts = new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
  const fileName = `UC-Chat-${chatId}_${safeTitle || 'capture'}_${ts}.${ext}`;
  const tempName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${fileName}`;
  const tempPath = path.join(rhDownloadTmpDir, tempName);
  if (!fs.existsSync(rhDownloadTmpDir)) fs.mkdirSync(rhDownloadTmpDir, { recursive: true });

  await writeFn(wc, tempPath);   // throws on failure
  const stat = fs.statSync(tempPath);
  const mime = ext === 'pdf' ? 'application/pdf' : 'text/html';

  // Chain-of-custody — hash + log the captured artifact against the chat
  // (and its primary case, if linked).
  let chat = null;
  try { chat = ucChat.getChat(chatId); } catch (_) {}
  try {
    await ucChat.evlog.recordEvidenceLog({
      chatId,
      caseId: (chat && chat.primary_case_id) || null,
      action: 'create',
      filePath: tempPath,
      meta: { kind: 'uc_chat_capture', format: ext, source_url: url, title: title || null, label },
    });
  } catch (e) { console.warn('[uc-capture-evlog]', e && e.message); }

  // Timeline event for the chat.
  try {
    ucChat.appendEvent(chatId, 'capture', { format: ext, file_name: fileName, source_url: url, size_bytes: stat.size });
  } catch (e) { console.warn('[uc-capture-event]', e && e.message); }

  // Hand to the existing routing modal so it can be filed into a case.
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('rh-download-ready', {
        success: true,
        tempPath,
        fileName,
        size: stat.size,
        mime,
        sourceUrl: url,
        resource: label,
        defaultTag: 'UC-Chat-Captures',
        capture: true,
        ucChatId: chatId,
      });
    }
  } catch (e) { console.warn('[uc-capture-route]', e && e.message); }

  return { success: true, fileName, size: stat.size };
}

ipcMain.handle('uc-chat-capture-pdf', async (_e, args) => {
  const chatId = args && (args.chatId != null ? args.chatId : args);
  if (chatId == null) return { success: false, error: 'chatId required' };
  try {
    return await _ucStageCapture(chatId, 'pdf', async (wc, tempPath) => {
      const pdfBuf = await wc.printToPDF({
        printBackground: true,
        pageSize: 'Letter',
        margins: { marginType: 'custom', top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
      });
      fs.writeFileSync(tempPath, pdfBuf);
    });
  } catch (err) {
    console.error('[uc-chat-capture-pdf]', err);
    return { success: false, error: err.message || String(err) };
  }
});

ipcMain.handle('uc-chat-capture-html', async (_e, args) => {
  const chatId = args && (args.chatId != null ? args.chatId : args);
  if (chatId == null) return { success: false, error: 'chatId required' };
  try {
    return await _ucStageCapture(chatId, 'html', async (wc, tempPath) => {
      const sfScript = await _loadSingleFileScript();
      await wc.executeJavaScript(sfScript, /* userGesture */ true);
      const html = await wc.executeJavaScript(`
        (async () => {
          try {
            const opts = {
              removeHiddenElements: false, removeUnusedStyles: false, removeUnusedFonts: false,
              removeImports: false, blockScripts: true, blockVideos: false, blockAudios: false,
              saveFavicon: true, removeFrames: false, compressHTML: true, backgroundSave: false,
              networkTimeout: 30000,
            };
            const pd = await singlefile.getPageData(opts);
            return pd && pd.content ? pd.content : '';
          } catch (e) { return '__SF_ERR__:' + (e && e.message ? e.message : String(e)); }
        })()
      `, /* userGesture */ true);
      if (typeof html !== 'string' || !html) throw new Error('SingleFile returned empty content');
      if (html.startsWith('__SF_ERR__:')) throw new Error(html.slice('__SF_ERR__:'.length));
      fs.writeFileSync(tempPath, html, 'utf8');
    });
  } catch (err) {
    console.error('[uc-chat-capture-html]', err);
    return { success: false, error: err.message || String(err) };
  }
});

// --- Read evidence file (for inline preview) ---
ipcMain.handle('read-evidence-file', async (event, filePath) => {
  try {
    // Skip files > 500MB (too large for inline preview / memory)
    const stat = fs.statSync(filePath);
    if (stat.size > 500 * 1024 * 1024) {
      throw new Error('File too large for inline preview (' + Math.round(stat.size / 1024 / 1024 / 1024 * 10) / 10 + ' GB)');
    }
    const raw = fs.readFileSync(filePath);
    // Decrypt if security is active and file is encrypted
    // Buffers cross IPC as a Uint8Array. (A number[] costs ~8x the file
    // size and throws RangeError past ~250 MB.) Callers wrap the result in
    // new Uint8Array(), which takes either.
    if (security && security.isUnlocked() && security.isEncryptedBuffer(raw)) {
      return security.decryptBuffer(raw);
    }
    return raw;
  } catch (error) {
    console.error('Failed to read evidence file:', error);
    throw error;
  }
});

// --- Evidence tab: one file at a time, only when its card is on screen ---
// See modules/_shared/evidence-view.js. Plain files stream through
// viper-media://; encrypted ones come back decrypted, one per call.
// ── video-playback (start) ──
// Old video formats (FLV, AVI, WMV, MPG, 3GP …) play through a converted
// copy made by the shipped LGPL ffmpeg; video thumbnails come from it too.
// See modules/_shared/video-playback.js.
const _videoPlaybackLib = require('./modules/_shared/video-playback');
const _videoPlayback = _videoPlaybackLib.createVideoPlayback({
  fs,
  spawn: require('child_process').spawn,
  getSecurity: () => security,
  issueToken: (p) => _datapilotIssueMediaToken(p),
  ffmpegPath: () => _videoPlaybackLib.locateFfmpeg({ fs, resourcesPath: app.isPackaged ? process.resourcesPath : '', appDir: __dirname }),
  cacheRoot: path.join(app.getPath('temp'), 'viper-video-playback'),
  isPidAlive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!(e && e.code === 'EPERM'); } },
});
try { _videoPlayback.sweep(); } catch (_) {}
app.on('will-quit', () => { try { _videoPlayback.dispose(); } catch (_) {} });
// { filePath, jobId } → { success, url, mode, format, from } — progress on 'video-playback-progress'.
ipcMain.handle('video-playback-url', async (event, args) => {
  const a = args || {};
  const sender = event.sender;
  const jobId = String(a.jobId || '').slice(0, 64);
  return _videoPlayback.prepare({
    filePath: a.filePath,
    onProgress: (p) => { try { if (!sender.isDestroyed()) sender.send('video-playback-progress', Object.assign({ jobId }, p)); } catch (_) {} },
  });
});
// { filePath, atSec, size } → { success, dataUrl, atSec } — Series Analysis frame grabs.
ipcMain.handle('video-frame', async (event, args) => {
  const a = args || {};
  return _videoPlayback.frame({ filePath: a.filePath, atSec: a.atSec, size: a.size });
});
// ── video-playback (end) ──
const _evidenceView = require('./modules/_shared/evidence-view').createEvidenceView({
  fs, getSecurity: () => security, nativeImage: electron.nativeImage, issueToken: (p) => _datapilotIssueMediaToken(p),
  videoThumb: (a) => _videoPlayback.thumb(a),
});
ipcMain.handle('evidence-media-url', (event, args) => _evidenceView.mediaUrl(args));
ipcMain.handle('evidence-thumb', (event, args) => _evidenceView.thumb(args));

// ── Evidence ZIPs (CyberTips from the ICAC Data System) ─────────────────
// List and read the files inside a ZIP filed as evidence, without unpacking
// it. An encrypted ZIP is decrypted in memory only — CyberTip media is never
// written to disk in the clear. See modules/_shared/evidence-zip.js.
ipcMain.handle('evidence-zip-list', async (_event, zipPath) => {
  return require('./modules/_shared/evidence-zip').listEvidenceZip(zipPath, security);
});

ipcMain.handle('evidence-zip-read', async (_event, zipPath, entryName, inZip) => {
  try {
    const got = await require('./modules/_shared/evidence-zip')
      .readEvidenceZipEntry(zipPath, entryName, inZip || '', security);
    return { ok: true, name: got.name, mime: got.mime, size: got.size, bytes: got.bytes };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e),
             locked: !!(e && e.code === 'VIPER_LOCKED'), tooLarge: !!(e && e.code === 'TOO_LARGE') };
  }
});

// ── Source Validation ───────────────────────────────────────────────────
// "How do I know what VIPER shows is really in the return?" — one click
// from a displayed value to the exact spot in the ORIGINAL file, with the
// original's SHA-256. VIPER's readers copy text verbatim and infer nothing,
// so a literal search of the original is a complete answer, and it works
// for returns imported before this existed. Only text-like files and PDFs
// are ever opened (never pictures/video/audio); encrypted originals are
// decrypted in memory only. See modules/_shared/source-locator.js.
function _sourceSpec(src) {
  src = src || {};
  const spec = { path: typeof src.path === 'string' ? src.path : '' };
  if (typeof src.entry === 'string' && src.entry) spec.entry = src.entry;
  if (typeof src.inZip === 'string' && src.inZip) spec.inZip = src.inZip;
  if (Array.isArray(src.extraPaths)) spec.extraPaths = src.extraPaths.filter(p => typeof p === 'string' && p).slice(0, 64);
  if (Array.isArray(src.hashOnly)) spec.hashOnly = src.hashOnly.filter(p => typeof p === 'string' && p && !/(^|[\\/])\.\.([\\/]|$)/.test(p)).slice(0, 256);
  return spec;
}

function _sourceErr(e) {
  return { ok: false, error: (e && e.message) || String(e), locked: !!(e && e.code === 'VIPER_LOCKED') };
}

/**
 * The fingerprint recorded at import time. Stored on the import record and
 * compared later by source-hash. Returns null (never throws) — a failed
 * fingerprint must not fail an import.
 */
async function _sourceFingerprint(spec) {
  try {
    const h = await require('./modules/_shared/source-locator').hashSource(spec, security);
    if (!h || !h.ok) return null;
    const out = {
      algorithm: 'SHA-256',
      scope: h.scope,
      sha256: h.contentSha256 || null,
      recordedAt: new Date().toISOString(),
    };
    if (h.container) {
      out.containerSha256 = h.container.sha256;
      out.size = h.container.size;
      out.name = h.container.name;
      out.encryptedAtRest = !!h.container.encryptedAtRest;
    }
    if (h.folder) {
      out.name = h.folder.name;
      out.size = h.folder.totalBytes;
      out.fileCount = h.folder.fileCount;
    }
    if (h.member && h.member.sha256) {
      out.memberSha256 = h.member.sha256;
      out.memberName = h.member.name;
    }
    if (spec.extraPaths && spec.extraPaths.length) out.extraPaths = spec.extraPaths.slice();
    if (spec.hashOnly && spec.hashOnly.length) out.hashOnly = spec.hashOnly.slice();
    return out;
  } catch (e) {
    console.warn('[source] fingerprint failed:', e && e.message);
    return null;
  }
}

ipcMain.handle('source-locate', async (_event, req) => {
  try {
    req = req || {};
    return await require('./modules/_shared/source-locator')
      .locate(_sourceSpec(req.source), { values: req.values, memberHints: req.memberHints, maxHits: req.maxHits, record: req.record }, security);
  } catch (e) { return _sourceErr(e); }
});

ipcMain.handle('source-view', async (_event, req) => {
  try {
    req = req || {};
    return await require('./modules/_shared/source-locator')
      .view(_sourceSpec(req.source), req.hit, { values: req.values }, security);
  } catch (e) { return _sourceErr(e); }
});

ipcMain.handle('source-fingerprint', async (_event, req) => {
  return _sourceFingerprint(_sourceSpec(req && req.source));
});

ipcMain.handle('source-hash', async (_event, req) => {
  try {
    req = req || {};
    const L = require('./modules/_shared/source-locator');
    const h = await L.hashSource(_sourceSpec(req.source), security);
    if (!h || !h.ok) return h;
    const out = Object.assign({}, h);
    if (out.folder && Array.isArray(out.folder.files) && out.folder.files.length > 2000) {
      out.folder = Object.assign({}, out.folder, { files: out.folder.files.slice(0, 2000), filesTruncated: true });
    }
    out.status = req.expected ? L.compareIntegrity(req.expected, h) : 'none';
    return out;
  } catch (e) { return _sourceErr(e); }
});

ipcMain.handle('source-cite-batch', async (_event, req) => {
  try {
    req = req || {};
    return await require('./modules/_shared/source-locator')
      .citeBatch(_sourceSpec(req.source), req.items, security);
  } catch (e) { return _sourceErr(e); }
});

ipcMain.handle('source-reveal', async (_event, req) => {
  const p = req && typeof req.path === 'string' ? req.path : '';
  if (!p || !fs.existsSync(p)) return { ok: false, error: 'The original file is not on disk.' };
  shell.showItemInFolder(p);
  return { ok: true };
});

// "Open in its own program" — only for a PLAIN text/PDF file on disk.
// An encrypted file would open as noise, and a ZIP would hand the whole
// return (pictures included) to Explorer.
ipcMain.handle('source-open-external', async (_event, req) => {
  const p = req && typeof req.path === 'string' ? req.path : '';
  if (!p || !fs.existsSync(p) || !fs.statSync(p).isFile()) return { ok: false, error: 'The original file is not on disk.' };
  const L = require('./modules/_shared/source-locator');
  if (!L.searchKind(p)) return { ok: false, error: 'Only text files, web pages, spreadsheets and PDFs can be opened from here.' };
  if (require('./modules/_shared/evidence-zip').isEncryptedFile(p, security)) {
    return { ok: false, error: 'This file is encrypted by Field Security. Use Save a copy instead.' };
  }
  const err = await shell.openPath(p);
  return err ? { ok: false, error: err } : { ok: true };
});

// Save a decrypted copy of ONE text/PDF member — e.g. records.html out of a
// Meta ZIP — so it can be opened in any other tool for independent checking.
ipcMain.handle('source-save-copy', async (_event, req) => {
  try {
    req = req || {};
    const got = await require('./modules/_shared/source-locator')
      .memberBytes(_sourceSpec(req.source), req.memberKey, security);
    if (!got || !got.ok) return got;
    const safeName = String(got.name || 'original').replace(/[<>:"|?*\x00-\x1F\\/]/g, '_');
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Save a copy of the original file',
      defaultPath: safeName,
    });
    restoreFocus && restoreFocus();
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(res.filePath, got.bytes);
    return { ok: true, path: res.filePath, sha256: require('crypto').createHash('sha256').update(got.bytes).digest('hex') };
  } catch (e) { return _sourceErr(e); }
});

// Re-point an item at its original when the recorded path has moved.
// Separate file / folder pickers: never combine openFile + openDirectory
// (Windows silently shows a folder-only dialog — the 5.1.8 trap).
ipcMain.handle('source-pick-original', async (_event, req) => {
  req = req || {};
  const opts = req.folder
    ? { title: req.title || 'Locate the original folder', properties: ['openDirectory'] }
    : {
        title: req.title || 'Locate the original file',
        properties: ['openFile'],
        filters: [
          { name: 'Original return', extensions: ['zip', 'pdf', 'html', 'htm', 'csv', 'txt', 'json', 'xml'] },
          { name: 'All files', extensions: ['*'] },
        ],
      };
  if (typeof req.defaultPath === 'string' && req.defaultPath) opts.defaultPath = req.defaultPath;
  const res = await dialog.showOpenDialog(mainWindow, opts);
  restoreFocus && restoreFocus();
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

// Connection Board → self-contained HTML export. The renderer builds a fully
// inlined single-file briefing document (pins, strings, photos, and embedded
// evidence media as data URLs). We just show a Save dialog and write it to
// disk so the detective can email it / drop it on a USB stick.
ipcMain.handle('export-connection-board', async (event, payload) => {
  try {
    const { html, defaultFileName } = payload || {};
    if (!html) return { success: false, error: 'No HTML content to export' };
    const safeName = String(defaultFileName || 'connection-board.html').replace(/[<>:"|?*\x00-\x1F\\/]/g, '_');
    const res = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Connection Board',
      defaultPath: safeName,
      filters: [{ name: 'HTML Document', extensions: ['html'] }]
    });
    restoreFocus && restoreFocus();
    if (res.canceled || !res.filePath) return { success: false, canceled: true };
    fs.writeFileSync(res.filePath, html, 'utf8');
    return { success: true, filePath: res.filePath };
  } catch (e) {
    console.error('export-connection-board failed:', e);
    return { success: false, error: e.message };
  }
});

// ═══════════════════════════════════════════════════════════════════════
// WHISPER — On-device audio/video transcription (Faster-Whisper-XXL)
//
// Fully offline / CJIS-friendly. The engine + a bundled "small" CTranslate2
// model ship via electron-builder extraResources → resources/whisper.
// Dev runs from build/whisper. No network calls at transcribe time.
//
// Model resolution priority: userData/whisper-models (optional downloads,
// e.g. "medium") → resources/whisper/_models (bundled "small").
// Encrypted evidence: media is decrypted to a temp file for the engine,
// transcript sidecars are re-encrypted into the case Evidence/ tree.
// ═══════════════════════════════════════════════════════════════════════
// On-demand engines are installed here (user-writable, survives app updates):
//   <userData>/engines/whisper          (faster-whisper-xxl.exe + _models + _xxl_data)
//   <userData>/engines/whisper-stream   (whisper-stream.exe + _models/ggml-*.bin)
function _engineInstallRoot() {
  return path.join(app.getPath('userData'), 'engines');
}

// Resolve the active base dir for an engine that may be installed on demand.
// Priority: userData/engines/<name> (downloaded) → bundled resources (legacy
// installs that still shipped the engine) → dev build/<name>. `marker` is the
// executable that proves a real install; if nothing is found we return the
// userData candidate so install + spawn paths stay stable.
function _resolveEngineBase(name, marker) {
  const userDir = path.join(_engineInstallRoot(), name);
  const legacyDir = app.isPackaged
    ? path.join(process.resourcesPath, name)
    : path.join(__dirname, 'build', name);
  try { if (fs.existsSync(path.join(userDir, marker))) return userDir; } catch (_) {}
  try { if (fs.existsSync(path.join(legacyDir, marker))) return legacyDir; } catch (_) {}
  return userDir;
}

function _whisperPaths() {
  const base = _resolveEngineBase('whisper', 'faster-whisper-xxl.exe');
  return {
    base,
    exe: path.join(base, 'faster-whisper-xxl.exe'),
    bundledModels: path.join(base, '_models'),
    userModels: path.join(app.getPath('userData'), 'whisper-models'),
    silentWav: path.join(base, 'silent.wav'),
  };
}

function _whisperHasModel(dir, model) {
  try {
    if (!dir || !fs.existsSync(dir)) return false;
    const needle = String(model).toLowerCase();
    return fs.readdirSync(dir).some((e) => e.toLowerCase().includes(needle));
  } catch { return false; }
}

// Returns the --model_dir that already contains `model`, or null if none.
function _whisperModelDir(model) {
  const p = _whisperPaths();
  if (_whisperHasModel(p.userModels, model)) return p.userModels;
  if (_whisperHasModel(p.bundledModels, model)) return p.bundledModels;
  return null;
}

// Build the Faster-Whisper-XXL CLI args. Centralised so flag tweaks live in one
// place. Verified against faster-whisper-xxl.exe --help (r245.4):
//   --model/-m, --model_dir, --device (default cuda!), --output_dir/-o,
//   --output_format (nargs='*' → MUST be last; no positional after it),
//   --language (omit = auto-detect), --beep_off, --print_progress.
function _whisperArgs({ inputPath, model, modelDir, outDir, language, device }) {
  const args = [
    inputPath,
    '--model', model,
    '--model_dir', modelDir,
    '--output_dir', outDir,
    '--task', 'transcribe',
    '--beep_off',
    '--print_progress',
  ];
  // Default engine device is CUDA, which errors on CPU-only LE laptops.
  // Force CPU unless an explicit cuda device is requested.
  if (device && device !== 'auto') args.push('--device', device);
  // Omit --language entirely to let the engine auto-detect.
  if (language && language !== 'auto') args.push('--language', language);
  // output_format consumes all following tokens → keep it LAST.
  // 'text' = plain transcript (clean, report-ready); srt = timecoded; json = word-level.
  args.push('--output_format', 'text', 'srt', 'json');
  return args;
}

const _whisperJobs = new Map(); // jobId -> child process

// Query engine + model availability (drives the renderer UI state).
ipcMain.handle('whisper-status', async () => {
  const p = _whisperPaths();
  return {
    enginePresent: fs.existsSync(p.exe),
    models: {
      small: !!_whisperModelDir('small'),
      medium: !!_whisperModelDir('medium'),
    },
    enginePath: p.exe,
  };
});

// ═══════════════════════════════════════════════════════════════════════
// ON-DEMAND WHISPER ENGINE MANAGER
// ═══════════════════════════════════════════════════════════════════════
// The Whisper engines are NOT bundled in the installer (they are multi-GB and
// broke the NSIS build). They are downloaded on demand from Settings → Voice
// Dictation & Transcription and installed into <userData>/engines/.
//
// Distributable pack = a .zip whose contents include `whisper/` and/or
// `whisper-stream/` folders (either at the top level or inside one wrapper
// dir). Build it with tools/whisper/pack-engines.ps1. Default source URL is
// overridable per-call (the renderer can pass a custom URL); otherwise it
// falls back to WHISPER_ENGINE_PACK_URL. "Install from file…" supports fully
// offline / air-gapped deployment.
//
// The engine (~2.4 GB) exceeds GitHub's 2 GB per-asset limit, so it is hosted
// as a small manifest.json + multiple .zip.NNN parts. When the URL points at a
// .json manifest, the parts are downloaded in order and concatenated back into
// one .zip before extraction. A direct .zip URL is still supported (single
// file) for custom/self-hosted sources.
const WHISPER_ENGINE_PACK_URL =
  'https://github.com/exhonorated999/project-viper/releases/download/whisper-engines/viper-whisper-engines.manifest.json';

let _engineBusy = false;

function _dirSize(dir) {
  let total = 0;
  try {
    for (const n of fs.readdirSync(dir)) {
      const fp = path.join(dir, n);
      let st; try { st = fs.statSync(fp); } catch (_) { continue; }
      total += st.isDirectory() ? _dirSize(fp) : st.size;
    }
  } catch (_) {}
  return total;
}

// Aggregate install status for the renderer (Settings card + feature gating).
function _engineStatus() {
  const wp = _whisperPaths();
  const sp = _whisperStreamPaths();
  const batchPresent = fs.existsSync(wp.exe);
  const livePresent = fs.existsSync(sp.exe);
  const root = _engineInstallRoot();
  return {
    installRoot: root,
    batch: {
      enginePresent: batchPresent,
      base: wp.base,
      models: { small: !!_whisperModelDir('small'), medium: !!_whisperModelDir('medium') },
    },
    live: {
      enginePresent: livePresent,
      base: sp.base,
      modelPresent: !!_dictationModelPath(),
    },
    // "installed" = the batch engine (media transcription + record→transcribe
    // dictation) is available. Live streaming is an optional extra.
    installed: batchPresent,
    sizeBytes: _dirSize(root),
    busy: _engineBusy,
    defaultUrl: WHISPER_ENGINE_PACK_URL,
  };
}

ipcMain.handle('whisper-engine-status', async () => _engineStatus());

// Download a file over http(s) with redirect handling + progress callback.
// `append` opens the destination in append mode (used to concatenate the
// multi-part engine pack into a single .zip).
function _downloadTo(url, destPath, onProgress, redirects = 0, append = false) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('Too many redirects'));
    let mod;
    try { mod = url.startsWith('https:') ? require('https') : require('http'); }
    catch (e) { return reject(e); }
    const req = mod.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location, url).toString(); }
        catch (e) { return reject(e); }
        return resolve(_downloadTo(next, destPath, onProgress, redirects + 1, append));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(res.statusCode === 404
          ? 'HTTP 404 — the engine pack is not published at ' + url +
            '. Use "Install from file…" with a pack .zip, or update VIPER.'
          : 'HTTP ' + res.statusCode + ' fetching ' + url));
      }
      const total = parseInt(res.headers['content-length'] || '0', 10);
      let received = 0;
      const out = fs.createWriteStream(destPath, append ? { flags: 'a' } : undefined);
      res.on('data', (chunk) => { received += chunk.length; if (onProgress) onProgress(received, total); });
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve({ received, total })));
      out.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(120000, () => req.destroy(new Error('Download stalled (timeout).')));
  });
}

// Extract a .zip via .NET ZipFile through PowerShell (no native dep; handles
// zip64 / >2 GB archives reliably, unlike Expand-Archive). Windows-only, which
// matches VIPER's build targets. `destDir` must be empty/non-existent.
function _extractZip(zipPath, destDir) {
  return new Promise((resolve, reject) => {
    const script =
      'Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
      '[System.IO.Compression.ZipFile]::ExtractToDirectory(' +
      JSON.stringify(zipPath) + ', ' + JSON.stringify(destDir) + ')';
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    let err = '';
    if (ps.stderr) ps.stderr.on('data', (d) => { err += d.toString(); });
    ps.on('error', reject);
    ps.on('close', (code) => code === 0 ? resolve() : reject(new Error('Zip extract failed (' + code + '). ' + err.slice(-300))));
  });
}

// Fetch a small text resource (the pack manifest) over http(s) with redirects.
function _fetchText(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('Too many redirects'));
    let mod;
    try { mod = url.startsWith('https:') ? require('https') : require('http'); }
    catch (e) { return reject(e); }
    const req = mod.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        let next; try { next = new URL(res.headers.location, url).toString(); } catch (e) { return reject(e); }
        return resolve(_fetchText(next, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(res.statusCode === 404
          ? 'HTTP 404 — the engine manifest is not published at ' + url +
            '. Use "Install from file…" with a pack .zip, or update VIPER.'
          : 'HTTP ' + res.statusCode + ' fetching ' + url));
      }
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('Manifest fetch timed out.')));
  });
}

// Download the engine pack into `tmpZip`. Supports either a .json manifest
// (multi-part: parts are concatenated in order) or a direct single .zip.
// onProgress(receivedCumulative, total) reports overall bytes.
async function _downloadEnginePack(url, tmpZip, onProgress) {
  try { fs.rmSync(tmpZip, { force: true }); } catch (_) {}
  const isManifest = /\.json(\?|$)/i.test(url);
  if (!isManifest) {
    await _downloadTo(url, tmpZip, onProgress);
    return;
  }
  const man = JSON.parse(await _fetchText(url));
  const parts = Array.isArray(man.parts) ? man.parts : [];
  if (!parts.length) throw new Error('Engine manifest has no parts.');
  const total = Number(man.totalSize) || 0;
  let base = 0;
  for (const part of parts) {
    const purl = new URL(part, url).toString();
    const r = await _downloadTo(purl, tmpZip, (rr) => onProgress(base + rr, total), 0, true /* append */);
    base += r.received;
  }
}

// Extract a local zip into engines/, moving whisper[-stream]/ into place.
async function _installEnginePackFromZip(zipPath, sender) {
  const root = _engineInstallRoot();
  fs.mkdirSync(root, { recursive: true });
  const send = (phase, extra) => {
    try { if (sender && !sender.isDestroyed()) sender.send('whisper-engine-progress', Object.assign({ phase }, extra || {})); } catch (_) {}
  };
  send('extracting');
  const staging = path.join(root, '.staging-' + Date.now());
  fs.mkdirSync(staging, { recursive: true });
  try {
    await _extractZip(zipPath, staging);
    // Pack may put engine folders at the top level OR inside one wrapper dir.
    let srcRoot = staging;
    const entries = fs.readdirSync(staging).filter((n) => !n.startsWith('.'));
    if (!entries.includes('whisper') && !entries.includes('whisper-stream') && entries.length === 1) {
      const inner = path.join(staging, entries[0]);
      try { if (fs.statSync(inner).isDirectory()) srcRoot = inner; } catch (_) {}
    }
    let moved = 0;
    for (const name of ['whisper', 'whisper-stream']) {
      const from = path.join(srcRoot, name);
      if (fs.existsSync(from)) {
        const to = path.join(root, name);
        send('installing', { engine: name });
        try { fs.rmSync(to, { recursive: true, force: true }); } catch (_) {}
        fs.renameSync(from, to);
        moved++;
      }
    }
    if (!moved) throw new Error('No whisper/ or whisper-stream/ folder found inside the pack.');
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {}
  }
  send('done');
  return _engineStatus();
}

// Download the engine pack from a URL and install it.
ipcMain.handle('whisper-engine-download', async (event, opts = {}) => {
  if (_engineBusy) return { success: false, code: 'BUSY', error: 'An engine operation is already in progress.' };
  const url = (opts && opts.url) || WHISPER_ENGINE_PACK_URL;
  const sender = event.sender;
  const send = (phase, extra) => { try { if (sender && !sender.isDestroyed()) sender.send('whisper-engine-progress', Object.assign({ phase }, extra || {})); } catch (_) {} };
  _engineBusy = true;
  const tmpZip = path.join(os.tmpdir(), 'viper-whisper-pack-' + Date.now() + '.zip');
  try {
    send('downloading', { received: 0, total: 0, pct: 0 });
    let lastPct = -1;
    await _downloadEnginePack(url, tmpZip, (received, total) => {
      const pct = total ? Math.floor((received / total) * 100) : 0;
      if (pct !== lastPct) { lastPct = pct; send('downloading', { received, total, pct }); }
    });
    const status = await _installEnginePackFromZip(tmpZip, sender);
    if (!status.installed) return { success: false, code: 'VERIFY_FAILED', error: 'Pack installed but the engine was not found.' };
    return { success: true, status };
  } catch (error) {
    send('error', { error: error.message });
    return { success: false, code: 'DOWNLOAD_FAILED', error: error.message };
  } finally {
    try { fs.rmSync(tmpZip, { force: true }); } catch (_) {}
    _engineBusy = false;
  }
});

// Install from a local .zip the user already downloaded (offline / air-gapped).
ipcMain.handle('whisper-engine-install-file', async (event, opts = {}) => {
  if (_engineBusy) return { success: false, code: 'BUSY', error: 'An engine operation is already in progress.' };
  let zipPath = opts && opts.filePath;
  _engineBusy = true;
  try {
    if (!zipPath) {
      const res = await dialog.showOpenDialog(mainWindow || undefined, {
        title: 'Select the VIPER Whisper engine pack (.zip)',
        properties: ['openFile'],
        filters: [{ name: 'Zip archive', extensions: ['zip'] }],
      });
      if (res.canceled || !res.filePaths || !res.filePaths[0]) return { success: false, code: 'CANCELLED' };
      zipPath = res.filePaths[0];
    }
    if (!fs.existsSync(zipPath)) return { success: false, code: 'NO_FILE', error: 'File not found.' };
    const status = await _installEnginePackFromZip(zipPath, event.sender);
    if (!status.installed) return { success: false, code: 'VERIFY_FAILED', error: 'Pack installed but the engine was not found.' };
    return { success: true, status };
  } catch (error) {
    return { success: false, code: 'INSTALL_FAILED', error: error.message };
  } finally {
    _engineBusy = false;
  }
});

// Remove the downloaded engines (frees disk; features revert to "not installed").
ipcMain.handle('whisper-engine-remove', async () => {
  if (_engineBusy) return { success: false, code: 'BUSY', error: 'An engine operation is already in progress.' };
  _engineBusy = true;
  try {
    const root = _engineInstallRoot();
    for (const name of ['whisper', 'whisper-stream']) {
      try { fs.rmSync(path.join(root, name), { recursive: true, force: true }); } catch (_) {}
    }
    return { success: true, status: _engineStatus() };
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    _engineBusy = false;
  }
});
// ═══════════════════════════════════════════════════════════════════════
// OSINT USERNAME SEARCH — Maigret (on-demand engine, opt-in, user-initiated)
// ═══════════════════════════════════════════════════════════════════════
// Runs a person's identifiers (usernames / email local-parts) against Maigret
// to discover social/web accounts. NOT bundled in the installer (PyInstaller
// exes trip AV + bloat NSIS) — downloaded on demand into <userData>/engines/
// maigret, exactly like the Whisper engine. Reuses _engineInstallRoot(),
// _resolveEngineBase(), _downloadEnginePack(), _extractZip(), _dirSize().
//
// SECURITY (see plan): (1) engine pack is self-hosted + SHA-256-verified;
// (2) run with a pinned bundled data.json (site DB) and --no-recursion so the
// set of contacted endpoints is fixed and not remote-controlled; (3) spawn
// with an argument array (shell:false) — identifier values are untrusted;
// (4) the renderer escapes all result fields and opens result URLs externally.
//
// NOTE: this feature makes live network requests (unlike the offline Whisper
// path). Optional --proxy / --tor-proxy egress control is passed from settings.
const MAIGRET_ENGINE_PACK_URL =
  'https://github.com/exhonorated999/project-viper/releases/download/osint-engines/viper-maigret-engine.manifest.json';
// Pinned SHA-256 of the engine pack (.zip). Empty string = skip verification
// (dev only). MUST be set to the real hash when the pack is published.
const MAIGRET_PACK_SHA256 = '41717a9b8e90aedbcc9b3848f5398f1e1aa371df1878c7a8cf2c43cab070bc30';

const _osintJobs = new Map(); // jobId -> child process

function _maigretPaths() {
  const base = _resolveEngineBase('maigret', 'maigret.exe');
  return {
    base,
    exe: path.join(base, 'maigret.exe'),
    dataJson: path.join(base, 'data.json'), // pinned site DB shipped in the pack
  };
}

function _osintEngineStatus() {
  const p = _maigretPaths();
  const enginePresent = fs.existsSync(p.exe);
  return {
    installRoot: _engineInstallRoot(),
    enginePresent,
    base: p.base,
    exe: p.exe,
    dbPresent: fs.existsSync(p.dataJson),
    sizeBytes: enginePresent ? _dirSize(p.base) : 0,
    busy: _engineBusy,
    defaultUrl: MAIGRET_ENGINE_PACK_URL,
  };
}

// SHA-256 of a file (hex). Used to verify the downloaded engine pack.
function _sha256File(filePath) {
  return new Promise((resolve, reject) => {
    try {
      const crypto = require('crypto');
      const h = crypto.createHash('sha256');
      const s = fs.createReadStream(filePath);
      s.on('error', reject);
      s.on('data', (d) => h.update(d));
      s.on('end', () => resolve(h.digest('hex')));
    } catch (e) { reject(e); }
  });
}

// Extract a maigret pack .zip into engines/maigret. The pack may hold
// maigret.exe at the top level, inside a maigret/ folder, or inside one
// wrapper directory. Requires maigret.exe to be present after extraction.
async function _installMaigretFromZip(zipPath, sender) {
  const root = _engineInstallRoot();
  fs.mkdirSync(root, { recursive: true });
  const send = (phase, extra) => {
    try { if (sender && !sender.isDestroyed()) sender.send('osint-engine-progress', Object.assign({ phase }, extra || {})); } catch (_) {}
  };
  // Verify the pack hash BEFORE trusting its contents (supply-chain guard).
  if (MAIGRET_PACK_SHA256) {
    send('verifying');
    let got = '';
    try { got = (await _sha256File(zipPath)).toLowerCase(); } catch (_) {}
    if (got !== MAIGRET_PACK_SHA256.toLowerCase()) {
      throw new Error('Engine pack failed SHA-256 verification (expected ' +
        MAIGRET_PACK_SHA256.slice(0, 12) + '…, got ' + (got.slice(0, 12) || 'none') + '…).');
    }
  }
  send('extracting');
  const staging = path.join(root, '.staging-maigret-' + Date.now());
  fs.mkdirSync(staging, { recursive: true });
  try {
    await _extractZip(zipPath, staging);
    let srcRoot = null;
    const hasExe = (d) => { try { return fs.existsSync(path.join(d, 'maigret.exe')); } catch (_) { return false; } };
    if (hasExe(staging)) srcRoot = staging;
    else if (hasExe(path.join(staging, 'maigret'))) srcRoot = path.join(staging, 'maigret');
    else {
      const entries = fs.readdirSync(staging).filter((n) => !n.startsWith('.'));
      if (entries.length === 1) {
        const inner = path.join(staging, entries[0]);
        try {
          if (fs.statSync(inner).isDirectory()) {
            if (hasExe(inner)) srcRoot = inner;
            else if (hasExe(path.join(inner, 'maigret'))) srcRoot = path.join(inner, 'maigret');
          }
        } catch (_) {}
      }
    }
    if (!srcRoot) throw new Error('maigret.exe not found inside the pack.');
    const to = path.join(root, 'maigret');
    send('installing', { engine: 'maigret' });
    try { fs.rmSync(to, { recursive: true, force: true }); } catch (_) {}
    fs.renameSync(srcRoot, to);
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {}
  }
  send('done');
  return _osintEngineStatus();
}

ipcMain.handle('osint-engine-status', async () => _osintEngineStatus());

// Download the maigret engine pack from a URL and install it.
ipcMain.handle('osint-engine-download', async (event, opts = {}) => {
  if (_engineBusy) return { success: false, code: 'BUSY', error: 'An engine operation is already in progress.' };
  const url = (opts && opts.url) || MAIGRET_ENGINE_PACK_URL;
  const sender = event.sender;
  const send = (phase, extra) => { try { if (sender && !sender.isDestroyed()) sender.send('osint-engine-progress', Object.assign({ phase }, extra || {})); } catch (_) {} };
  _engineBusy = true;
  const tmpZip = path.join(os.tmpdir(), 'viper-maigret-pack-' + Date.now() + '.zip');
  try {
    send('downloading', { received: 0, total: 0, pct: 0 });
    let lastPct = -1;
    await _downloadEnginePack(url, tmpZip, (received, total) => {
      const pct = total ? Math.floor((received / total) * 100) : 0;
      if (pct !== lastPct) { lastPct = pct; send('downloading', { received, total, pct }); }
    });
    const status = await _installMaigretFromZip(tmpZip, sender);
    if (!status.enginePresent) return { success: false, code: 'VERIFY_FAILED', error: 'Pack installed but maigret.exe was not found.' };
    return { success: true, status };
  } catch (error) {
    send('error', { error: error.message });
    return { success: false, code: 'DOWNLOAD_FAILED', error: error.message };
  } finally {
    try { fs.rmSync(tmpZip, { force: true }); } catch (_) {}
    _engineBusy = false;
  }
});

// Install from a local .zip the user already downloaded (offline / air-gapped).
ipcMain.handle('osint-engine-install-file', async (event, opts = {}) => {
  if (_engineBusy) return { success: false, code: 'BUSY', error: 'An engine operation is already in progress.' };
  let zipPath = opts && opts.filePath;
  _engineBusy = true;
  try {
    if (!zipPath) {
      const res = await dialog.showOpenDialog(mainWindow || undefined, {
        title: 'Select the VIPER OSINT (Maigret) engine pack (.zip)',
        properties: ['openFile'],
        filters: [{ name: 'Zip archive', extensions: ['zip'] }],
      });
      if (res.canceled || !res.filePaths || !res.filePaths[0]) return { success: false, code: 'CANCELLED' };
      zipPath = res.filePaths[0];
    }
    if (!fs.existsSync(zipPath)) return { success: false, code: 'NO_FILE', error: 'File not found.' };
    const status = await _installMaigretFromZip(zipPath, event.sender);
    if (!status.enginePresent) return { success: false, code: 'VERIFY_FAILED', error: 'Pack installed but maigret.exe was not found.' };
    return { success: true, status };
  } catch (error) {
    return { success: false, code: 'INSTALL_FAILED', error: error.message };
  } finally {
    _engineBusy = false;
  }
});

// Remove the downloaded maigret engine (frees disk; feature reverts to "not installed").
ipcMain.handle('osint-engine-remove', async () => {
  if (_engineBusy) return { success: false, code: 'BUSY', error: 'An engine operation is already in progress.' };
  _engineBusy = true;
  try {
    try { fs.rmSync(path.join(_engineInstallRoot(), 'maigret'), { recursive: true, force: true }); } catch (_) {}
    return { success: true, status: _osintEngineStatus() };
  } catch (error) {
    return { success: false, error: error.message };
  } finally {
    _engineBusy = false;
  }
});

// Build the Maigret CLI args (centralised — verified against the documented
// flags: -H/--html, -P/--pdf, -J/--json {simple,ndjson}, -fo/--folderoutput,
// --no-recursion, --no-autoupdate, --db, --timeout, --top-sites, --proxy,
// --tor-proxy).
// SECURITY: --no-recursion keeps the contacted-endpoint set fixed. Maigret
// DEFAULTS to an online database-update check at startup, so we force
// --no-autoupdate AND pin --db to the data.json shipped inside the pack — this
// guarantees the site/URL list is exactly what we vetted (no remote-controlled
// targets). Per Maigret docs, a custom --db file also disables auto-update.
// Do NOT add --force-update.
function _maigretArgs({ username, outDir, dataJson = '', timeout = 30, topSites = 500, proxy = '', torProxy = '' }) {
  const args = [
    String(username),
    '--no-recursion',
    '--no-autoupdate',
    '--timeout', String(timeout),
    '-n', '50',
    '--top-sites', String(topSites),
    '-fo', outDir,
    '-J', 'ndjson',
  ];
  // Pin the vetted, bundled site database when present.
  try { if (dataJson && fs.existsSync(dataJson)) args.push('--db', dataJson); } catch (_) {}
  if (proxy) args.push('--proxy', proxy);
  if (torProxy) args.push('--tor-proxy', torProxy);
  return args;
}

// Normalize a username the same way Maigret does for report filenames
// (best-effort): lowercase, non-alphanumeric → underscore.
function _osintSafeName(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

// Parse maigret JSON/ndjson reports in `dir` for `username` into normalized
// hits [{site,url,tags,ids}]. Defensive: handles ndjson (line-delimited),
// a dict-of-sites (simple), or an array. Only "found/claimed" accounts kept.
// NOTE: verify the exact ndjson/simple schema against a real maigret report
// during live testing; parsing is intentionally forgiving.
function _parseMaigretReports(dir, username) {
  const hits = [];
  let files = [];
  try { files = fs.readdirSync(dir); } catch (_) { return hits; }
  const safe = _osintSafeName(username);
  const jsonFiles = files.filter((f) => /\.(nd)?json$/i.test(f) &&
    (f.toLowerCase().includes(safe) || f.toLowerCase().includes(String(username).toLowerCase())));
  const seen = new Set();
  const looksFound = (o) => {
    if (o.is_found === true) return true;
    const st = String((o.status && (o.status.status || o.status.value || o.status)) || o.status_text || '').toLowerCase();
    if (st.includes('claim') || st.includes('found')) return true;
    return false;
  };
  const pushHit = (site, url, o) => {
    site = String(site || '').trim();
    url = String(url || '').trim();
    if (!/^https?:\/\//i.test(url)) return; // only real http(s) profile URLs
    const key = site + '|' + url;
    if (seen.has(key)) return;
    seen.add(key);
    // Tags: real ndjson puts them under site.tags (top-level `tags` is null).
    let tags = [];
    try {
      const src = (Array.isArray(o.tags) && o.tags) ||
                  (o.site && Array.isArray(o.site.tags) && o.site.tags) ||
                  (o.status && Array.isArray(o.status.tags) && o.status.tags) || [];
      tags = src.map(String);
    } catch (_) {}
    // Rich profile fields live under status.ids_data (this is what Maigret's own
    // report template renders: fullname, follower counts, and the profile photo
    // at .image). Fall back to status.ids / top-level ids_data / ids.
    let ids = {};
    try {
      if (o.status && o.status.ids_data && typeof o.status.ids_data === 'object') ids = o.status.ids_data;
      else if (o.ids_data && typeof o.ids_data === 'object') ids = o.ids_data;
      else if (o.status && o.status.ids && typeof o.status.ids === 'object') ids = o.status.ids;
      else if (o.ids && typeof o.ids === 'object') ids = o.ids;
    } catch (_) {}
    // Pull the profile photo URL out separately for convenient UI use.
    let image = '';
    try {
      const cand = ids.image || ids.photo || ids.avatar || ids.picture || '';
      if (typeof cand === 'string' && /^https?:\/\//i.test(cand)) image = cand;
    } catch (_) {}
    hits.push({ site, url, tags, ids, image });
  };
  const consider = (o) => {
    if (!o || typeof o !== 'object') return;
    const url = o.url_user || o.url || o.profile_url || (o.status && o.status.url) || '';
    const site = o.sitename || (o.status && o.status.site_name) || o.name || '';
    if (url && looksFound(o)) pushHit(site, url, o);
  };
  for (const f of jsonFiles) {
    // Defensive: a single malformed/unexpected report must never abort the
    // whole multi-query OSINT run.
    try {
    let txt = '';
    try { txt = fs.readFileSync(path.join(dir, f), 'utf8'); } catch (_) { continue; }
    let parsedWhole = null;
    try { parsedWhole = JSON.parse(txt); } catch (_) { parsedWhole = null; }
    if (parsedWhole && typeof parsedWhole === 'object') {
      if (Array.isArray(parsedWhole)) parsedWhole.forEach(consider);
      else if (parsedWhole.url_user || parsedWhole.sitename ||
               (parsedWhole.status && typeof parsedWhole.status === 'object')) {
        // A single-record report. This also covers a one-line .ndjson file,
        // which JSON.parse() happily swallows as a whole object.
        consider(parsedWhole);
      } else {
        // dict-of-sites: { "GitHub": {status, url_user, ...}, ... }
        for (const [k, v] of Object.entries(parsedWhole)) {
          // NOTE: `v` is a const binding from the destructuring above — copy it
          // into a mutable local before back-filling the site name. (Assigning
          // to `v` threw "Assignment to constant variable" and aborted the
          // whole OSINT run whenever a report was a whole-JSON dict.)
          let entry = v;
          if (entry && typeof entry === 'object' && !entry.sitename && !entry.site && !entry.name) {
            entry = Object.assign({ sitename: k }, entry);
          }
          consider(entry);
        }
      }
    } else {
      // ndjson
      for (const line of txt.split(/\r?\n/)) {
        const t = line.trim();
        if (!t) continue;
        try { consider(JSON.parse(t)); } catch (_) {}
      }
    }
    } catch (e) {
      console.warn('[OSINT] failed to parse report', f, '-', (e && e.message) || e);
    }
  }
  return hits;
}

// Copy the generated HTML + PDF reports into the case Evidence tree
// (encrypted if security is on). Returns [{name, format, path}].
function _stashOsintReports(srcDir, caseNumber, evidenceTag, personLabel) {
  const out = [];
  try {
    const dest = path.join(casesDir, caseNumber, 'Evidence', evidenceTag, 'osint');
    fs.mkdirSync(dest, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const safePerson = String(personLabel || 'subject').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 40) || 'subject';
    // Collect .html/.pdf from srcDir and any per-query subdirectories.
    const collected = [];
    const walk = (d) => {
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
      for (const ent of entries) {
        const full = path.join(d, ent.name);
        if (ent.isDirectory()) { walk(full); continue; }
        const ext = path.extname(ent.name).toLowerCase();
        if (ext === '.html' || ext === '.pdf') collected.push(full);
      }
    };
    walk(srcDir);
    for (const src of collected) {
      const f = path.basename(src);
      const ext = path.extname(f).toLowerCase();
      const buf = fs.readFileSync(src);
      const destName = 'OSINT_' + safePerson + '_' + stamp + '_' + f;
      const destPath = path.join(dest, destName);
      if (security && security.isEnabled() && security.isUnlocked()) {
        fs.writeFileSync(destPath, security.encryptBuffer(buf));
      } else {
        fs.writeFileSync(destPath, buf);
      }
      out.push({ name: destName, format: ext.slice(1), path: destPath, size: buf.length });
    }
  } catch (e) {
    console.warn('[OSINT] failed to stash reports:', e.message);
  }
  return out;
}

// Run a Maigret search over one or more identifier queries.
// opts: { queries:[...], caseNumber, evidenceTag, personLabel, proxy, torProxy,
//         timeout, topSites, jobId }
// Returns { success, results:[{query,hits,engineOk,note}], reports:[...] }.
ipcMain.handle('osint-search', async (event, opts = {}) => {
  const {
    queries = [],
    caseNumber,
    evidenceTag,
    personLabel = 'subject',
    proxy = '',
    torProxy = '',
    timeout = 30,
    topSites = 500,
    jobId = 'osint-' + Date.now(),
  } = opts;
  const P = _maigretPaths();
  const send = (channel, payload) => { try { if (event.sender && !event.sender.isDestroyed()) event.sender.send(channel, payload); } catch (_) {} };

  if (!fs.existsSync(P.exe)) {
    return { success: false, code: 'ENGINE_MISSING', error: 'The OSINT engine (Maigret) is not installed. Install it from Settings → Investigative Resources.' };
  }

  // Sanitize queries (untrusted identifier values). Array-spawn means no shell
  // interpolation, but we still cap length and reject control characters.
  const clean = [];
  for (const q of queries) {
    const s = String(q == null ? '' : q).trim();
    if (!s || s.length > 128) continue;
    if (/[\u0000-\u001F]/.test(s)) continue;
    if (s.startsWith('-')) continue; // never let a value look like a flag
    if (!clean.includes(s)) clean.push(s);
  }
  if (!clean.length) return { success: false, code: 'NO_QUERIES', error: 'No searchable identifiers (usernames or emails).' };

  const workRoot = path.join(os.tmpdir(), 'viper-osint', jobId);
  const outDir = path.join(workRoot, 'reports');
  fs.mkdirSync(outDir, { recursive: true });
  try {
    const results = [];
    for (let i = 0; i < clean.length; i++) {
      const q = clean[i];
      try {
      send('osint-progress', { jobId, stage: 'searching', index: i, total: clean.length, query: q });
      // Per-query output directory so short usernames can't substring-collide
      // with longer ones when we match report files by name.
      const qDir = path.join(outDir, String(i));
      try { fs.mkdirSync(qDir, { recursive: true }); } catch (_) {}
      const args = _maigretArgs({ username: q, outDir: qDir, dataJson: P.dataJson, timeout, topSites, proxy, torProxy });
      const runRes = await new Promise((resolve) => {
        let child;
        // Force UTF-8 I/O: the frozen exe already reconfigures stdout/stderr,
        // but set these too so a captured pipe never falls back to cp1252.
        const childEnv = Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' });
        try { child = spawn(P.exe, args, { cwd: P.base, windowsHide: true, shell: false, env: childEnv }); }
        catch (e) { resolve({ ok: false, error: e.message }); return; }
        _osintJobs.set(jobId, child);
        let tail = '';
        const onData = (b) => { tail = (tail + b.toString()).slice(-4000); };
        if (child.stdout) child.stdout.on('data', onData);
        if (child.stderr) child.stderr.on('data', onData);
        child.on('error', (e) => { _osintJobs.delete(jobId); resolve({ ok: false, error: e.message }); });
        child.on('close', (code) => {
          _osintJobs.delete(jobId);
          // Maigret can exit non-zero even with valid results; the parsed
          // report is the source of truth, so don't hard-fail on exit code.
          resolve({ ok: true, code, tail });
        });
      });
      const hits = _parseMaigretReports(qDir, q);
      results.push({ query: q, hits, engineOk: runRes.ok, note: runRes.error || '' });
      } catch (qErr) {
        // One bad identifier must not sink the whole search — record it and
        // keep going so the investigator still gets the other results.
        console.warn('[OSINT] query failed:', q, '-', (qErr && qErr.message) || qErr);
        results.push({ query: q, hits: [], engineOk: false, note: (qErr && qErr.message) || 'search failed' });
      }
    }

    // Nothing is auto-saved to Evidence. The renderer lets the user pick which
    // accounts are relevant, then calls osint-build-evidence-report to write a
    // clean VIPER report containing ONLY the selected accounts.
    send('osint-progress', { jobId, stage: 'done' });
    return { success: true, results };
  } catch (error) {
    console.error('[OSINT] search failed:', error);
    return { success: false, code: 'EXCEPTION', error: error.message };
  } finally {
    try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch (_) {}
  }
});

ipcMain.handle('osint-cancel', async (_e, jobId) => {
  const child = _osintJobs.get(jobId);
  if (child) { try { child.kill(); } catch (_) {} _osintJobs.delete(jobId); return { success: true }; }
  return { success: false, code: 'NO_JOB' };
});

// Fetch a remote image and return it as a base64 data URI (best-effort).
// Used to make OSINT evidence reports self-contained so signed/expiring CDN
// image URLs (Instagram/TikTok) still render weeks later. Resolves null on
// any failure — the report then falls back to a placeholder.
function _fetchImageDataUri(imgUrl, redirectsLeft = 3) {
  return new Promise((resolve) => {
    try {
      if (!/^https?:\/\//i.test(imgUrl)) return resolve(null);
      const mod = imgUrl.toLowerCase().startsWith('https:') ? require('https') : require('http');
      const req = mod.get(imgUrl, { timeout: 6000, headers: { 'User-Agent': 'Mozilla/5.0 VIPER-OSINT' } }, (res) => {
        // Follow redirects.
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          let next = res.headers.location;
          try { next = new URL(next, imgUrl).href; } catch (_) {}
          return resolve(_fetchImageDataUri(next, redirectsLeft - 1));
        }
        if (res.statusCode !== 200) { res.resume(); return resolve(null); }
        const ct = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (!/^image\//.test(ct)) { res.resume(); return resolve(null); }
        const chunks = [];
        let total = 0;
        const MAX = 3 * 1024 * 1024; // 3 MB cap
        res.on('data', (c) => {
          total += c.length;
          if (total > MAX) { try { req.destroy(); } catch (_) {} return resolve(null); }
          chunks.push(c);
        });
        res.on('end', () => {
          try { resolve('data:' + ct + ';base64,' + Buffer.concat(chunks).toString('base64')); }
          catch (_) { resolve(null); }
        });
        res.on('error', () => resolve(null));
      });
      req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(null); });
      req.on('error', () => resolve(null));
    } catch (_) { resolve(null); }
  });
}

function _osintHtmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function _osintTitleCase(k) {
  return String(k || '').replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase()).trim();
}

// Build a self-contained HTML evidence report from the user's SELECTED accounts
// and save it into the case Evidence tree (encrypted iff Field Security is on).
// opts: { caseNumber, evidenceTag='OSINT', personLabel, caseName, accounts:[
//   { query, site, url, tags:[], ids:{}, image } ] }
// Returns { success, name, path, size } (renderer registers it in the manifest).
ipcMain.handle('osint-build-evidence-report', async (_e, opts = {}) => {
  try {
    const caseNumber = _safeCaseNumber(opts && opts.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const evidenceTag = String((opts && opts.evidenceTag) || 'OSINT').replace(/[^A-Za-z0-9._-]+/g, '_') || 'OSINT';
    const personLabel = String((opts && opts.personLabel) || 'subject');
    const accounts = Array.isArray(opts && opts.accounts) ? opts.accounts : [];
    if (!accounts.length) return { success: false, error: 'No accounts selected' };

    // Inline images (best-effort, in parallel).
    const dataUris = await Promise.all(accounts.map((a) => a && a.image ? _fetchImageDataUri(String(a.image)) : Promise.resolve(null)));

    const generatedAt = new Date();
    const HIDE_IDS = new Set(['image', 'photo', 'avatar', 'picture', '_extractor']);
    const cardsHtml = accounts.map((a, i) => {
      const site = _osintHtmlEsc(a.site || '(site)');
      const url = String(a.url || '');
      const urlSafe = /^https?:\/\//i.test(url) ? url : '';
      const img = dataUris[i] || (typeof a.image === 'string' && /^https?:\/\//i.test(a.image) ? a.image : '');
      const tags = Array.isArray(a.tags) ? a.tags.map(_osintHtmlEsc) : [];
      const ids = (a.ids && typeof a.ids === 'object') ? a.ids : {};
      const rows = Object.keys(ids)
        .filter((k) => !HIDE_IDS.has(String(k).toLowerCase()))
        .map((k) => {
          let v = ids[k];
          if (Array.isArray(v)) v = v.join(', ');
          return `<tr><th>${_osintHtmlEsc(_osintTitleCase(k))}</th><td>${_osintHtmlEsc(v)}</td></tr>`;
        }).join('');
      const extractor = ids._extractor ? `<div class="src">Source: ${_osintHtmlEsc(ids._extractor)}</div>` : '';
      return `
      <div class="card">
        <div class="card-head">
          <div class="avatar">${img ? `<img src="${_osintHtmlEsc(img)}" alt="Profile photo">` : `<div class="noimg">no photo</div>`}</div>
          <div class="head-meta">
            <h2>${site}</h2>
            <div class="query">Searched identifier: <strong>${_osintHtmlEsc(a.query || '')}</strong></div>
            ${urlSafe ? `<a class="url" href="${_osintHtmlEsc(urlSafe)}">${_osintHtmlEsc(urlSafe)}</a>` : ''}
            ${tags.length ? `<div class="tags">${tags.map((t) => `<span class="tag">${t}</span>`).join('')}</div>` : ''}
          </div>
        </div>
        ${rows ? `<table class="ids"><tbody>${rows}</tbody></table>` : '<div class="noids">No additional profile details were extracted.</div>'}
        ${extractor}
      </div>`;
    }).join('');

    const caseName = _osintHtmlEsc((opts && opts.caseName) || '');
    const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>OSINT Report — ${_osintHtmlEsc(personLabel)} (${_osintHtmlEsc(caseNumber)})</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif; color: #1a1a1a; background: #f4f5f7; margin: 0; padding: 24px; }
  .wrap { max-width: 900px; margin: 0 auto; }
  header.rpt { border-bottom: 3px solid #a21caf; padding-bottom: 12px; margin-bottom: 16px; }
  header.rpt h1 { margin: 0 0 4px; font-size: 22px; color: #6b21a8; }
  header.rpt .meta { font-size: 13px; color: #444; }
  .disclaimer { background: #fff7ed; border: 1px solid #fdba74; color: #7c2d12; padding: 10px 14px; border-radius: 8px; font-size: 12.5px; line-height: 1.5; margin-bottom: 20px; }
  .card { background: #fff; border: 1px solid #e2e4e9; border-radius: 10px; padding: 16px; margin-bottom: 16px; box-shadow: 0 1px 2px rgba(0,0,0,.04); page-break-inside: avoid; }
  .card-head { display: flex; gap: 16px; align-items: flex-start; }
  .avatar { flex: 0 0 96px; width: 96px; height: 96px; border-radius: 8px; overflow: hidden; background: #eef0f3; display: flex; align-items: center; justify-content: center; }
  .avatar img { width: 100%; height: 100%; object-fit: cover; }
  .avatar .noimg { font-size: 11px; color: #9aa0a6; }
  .head-meta { min-width: 0; flex: 1; }
  .head-meta h2 { margin: 0 0 4px; font-size: 18px; color: #111; }
  .query { font-size: 12px; color: #555; margin-bottom: 4px; }
  a.url { font-size: 13px; color: #1155cc; word-break: break-all; }
  .tags { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 6px; }
  .tag { font-size: 11px; background: #f0e6f5; color: #6b21a8; border: 1px solid #e2cdec; border-radius: 999px; padding: 2px 8px; }
  table.ids { width: 100%; border-collapse: collapse; margin-top: 14px; font-size: 13px; }
  table.ids th { text-align: left; width: 210px; color: #555; font-weight: 600; padding: 6px 10px; border-bottom: 1px solid #eef0f3; vertical-align: top; }
  table.ids td { padding: 6px 10px; border-bottom: 1px solid #eef0f3; word-break: break-word; }
  table.ids tr:nth-child(even) th, table.ids tr:nth-child(even) td { background: #fafbfc; }
  .noids { margin-top: 12px; font-size: 12.5px; color: #888; }
  .src { margin-top: 10px; font-size: 11px; color: #9aa0a6; }
  footer.rpt { margin-top: 8px; font-size: 11px; color: #888; text-align: center; }
  @media print { body { background: #fff; padding: 0; } .card { box-shadow: none; } }
</style></head>
<body><div class="wrap">
  <header class="rpt">
    <h1>OSINT Username Search — Report</h1>
    <div class="meta">
      <div><strong>Subject:</strong> ${_osintHtmlEsc(personLabel)}</div>
      <div><strong>Case:</strong> ${_osintHtmlEsc(caseNumber)}${caseName ? ' — ' + caseName : ''}</div>
      <div><strong>Generated:</strong> ${_osintHtmlEsc(generatedAt.toLocaleString())}</div>
      <div><strong>Selected accounts:</strong> ${accounts.length}</div>
      <div><strong>Engine:</strong> Maigret (via VIPER)</div>
    </div>
  </header>
  <div class="disclaimer">
    <strong>Investigative leads — not verified evidence.</strong> These matches were selected by the investigator from automated username-search results and may include <strong>false positives</strong> or accounts belonging to different individuals. Each result must be independently verified before being relied upon. Third-party site data is reproduced as retrieved; VIPER is not responsible for its accuracy.
  </div>
  ${cardsHtml}
  <footer class="rpt">Generated by VIPER OSINT · ${_osintHtmlEsc(generatedAt.toISOString())}</footer>
</div></body></html>`;

    const dest = path.join(casesDir, caseNumber, 'Evidence', evidenceTag);
    fs.mkdirSync(dest, { recursive: true });
    const stamp = generatedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const safePerson = personLabel.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 40) || 'subject';
    const name = 'OSINT_' + safePerson + '_' + stamp + '.html';
    const filePath = path.join(dest, name);
    const buf = Buffer.from(html, 'utf8');
    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(filePath, security.encryptBuffer(buf));
    } else {
      fs.writeFileSync(filePath, buf);
    }
    return { success: true, name, path: filePath, size: buf.length, inlinedImages: dataUris.filter(Boolean).length };
  } catch (error) {
    console.error('[OSINT] build evidence report failed:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('whisper-transcribe', async (event, opts = {}) => {
  const {
    mediaPath,
    caseNumber,
    evidenceTag,
    model = 'small',
    language = 'auto',
    device = 'cpu',
    jobId = String(Date.now()),
  } = opts;

  const P = _whisperPaths();
  const send = (channel, payload) => {
    try { if (event.sender && !event.sender.isDestroyed()) event.sender.send(channel, payload); } catch (_) {}
  };

  try {
    if (!fs.existsSync(P.exe)) {
      return { success: false, code: 'ENGINE_MISSING', error: 'Transcription engine is not installed.' };
    }
    if (!mediaPath || !fs.existsSync(mediaPath)) {
      return { success: false, code: 'INPUT_MISSING', error: 'Media file not found: ' + mediaPath };
    }
    const modelDir = _whisperModelDir(model);
    if (!modelDir) {
      return { success: false, code: 'MODEL_MISSING', model, error: 'The "' + model + '" model is not installed.' };
    }

    // Working dirs (temp — never persist plaintext evidence outside the case tree)
    const workRoot = path.join(os.tmpdir(), 'viper-whisper', jobId);
    const inDir = path.join(workRoot, 'in');
    const outDir = path.join(workRoot, 'out');
    fs.mkdirSync(inDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    // Resolve input: decrypt encrypted evidence to a temp file the engine can read.
    let inputPath = mediaPath;
    let usedTempInput = false;
    try {
      const raw = fs.readFileSync(mediaPath);
      if (security && security.isUnlocked() && security.isEncryptedBuffer(raw)) {
        const decrypted = security.decryptBuffer(raw);
        inputPath = path.join(inDir, path.basename(mediaPath));
        fs.writeFileSync(inputPath, decrypted);
        usedTempInput = true;
      }
    } catch (e) {
      // If the read fails for a non-encrypted huge file, fall back to the original path.
      inputPath = mediaPath;
    }

    const args = _whisperArgs({ inputPath, model, modelDir, outDir, language, device });
    send('whisper-progress', { jobId, stage: 'starting', pct: 0, message: 'Loading model…' });

    const result = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(P.exe, args, { cwd: P.base, windowsHide: true });
      } catch (spawnErr) {
        resolve({ success: false, code: 'SPAWN_FAILED', error: spawnErr.message });
        return;
      }
      _whisperJobs.set(jobId, child);

      let stderrTail = '';
      const handleChunk = (buf) => {
        const text = buf.toString();
        // Faster-Whisper-XXL prints progress like "  53%|..." and segment lines.
        const pctMatch = text.match(/(\d{1,3})%\|/);
        const pct = pctMatch ? Math.min(100, parseInt(pctMatch[1], 10)) : undefined;
        send('whisper-progress', { jobId, stage: 'transcribing', pct, message: text.trim().slice(-200) });
        stderrTail = (stderrTail + text).slice(-4000);
      };
      if (child.stdout) child.stdout.on('data', handleChunk);
      if (child.stderr) child.stderr.on('data', handleChunk);

      child.on('error', (err) => {
        _whisperJobs.delete(jobId);
        resolve({ success: false, code: 'PROC_ERROR', error: err.message });
      });
      child.on('close', (exitCode) => {
        _whisperJobs.delete(jobId);
        if (exitCode !== 0) {
          resolve({ success: false, code: 'NONZERO_EXIT', error: 'Engine exited with code ' + exitCode + '. ' + stderrTail.slice(-400) });
          return;
        }
        resolve({ success: true });
      });
    });

    if (!result.success) {
      try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch (_) {}
      return result;
    }

    // Collect outputs
    const outs = fs.readdirSync(outDir);
    const pick = (ext) => {
      const f = outs.find((n) => n.toLowerCase().endsWith('.' + ext));
      return f ? path.join(outDir, f) : null;
    };
    const txtOut = pick('text'); // plain transcript (--output_format text → .text)
    const srtOut = pick('srt');
    const jsonOut = pick('json');
    const transcriptText = txtOut ? fs.readFileSync(txtOut, 'utf8') : '';

    // Parse timed segments from the JSON output so the renderer can show
    // clickable timestamps. Schema: { segments: [{ start, end, text, ... }], ... }
    let segments = [];
    try {
      if (jsonOut) {
        const parsed = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
        const segs = Array.isArray(parsed) ? parsed : (parsed && parsed.segments) || [];
        // The engine's own per-segment confidence figures are kept (when
        // present) so a reviewer can see which lines the engine itself was
        // least sure of. They are the engine's numbers, not a VIPER judgment.
        const r3 = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 1000) / 1000 : undefined);
        segments = segs
          .map((s) => {
            const o = {
              start: typeof s.start === 'number' ? s.start : 0,
              end: typeof s.end === 'number' ? s.end : 0,
              text: String(s.text == null ? '' : s.text).trim(),
            };
            const lp = r3(s.avg_logprob), ns = r3(s.no_speech_prob), cr = r3(s.compression_ratio);
            if (lp !== undefined) o.avg_logprob = lp;
            if (ns !== undefined) o.no_speech_prob = ns;
            if (cr !== undefined) o.compression_ratio = cr;
            return o;
          })
          .filter((s) => s.text.length);
      }
    } catch (e) {
      console.warn('whisper: failed to parse segments JSON:', e.message);
    }

    // Persist sidecars into the case Evidence tree (encrypted if security is on).
    const paths = { txtPath: null, srtPath: null, jsonPath: null };
    if (caseNumber && evidenceTag) {
      const tDir = path.join(casesDir, caseNumber, 'Evidence', evidenceTag, 'transcripts');
      fs.mkdirSync(tDir, { recursive: true });
      const baseName = path.basename(mediaPath, path.extname(mediaPath));
      const writeSidecar = (srcPath, ext, key) => {
        if (!srcPath) return;
        const destPath = path.join(tDir, baseName + '.' + ext);
        const buf = fs.readFileSync(srcPath);
        if (security && security.isEnabled() && security.isUnlocked()) {
          fs.writeFileSync(destPath, security.encryptBuffer(buf));
        } else {
          fs.writeFileSync(destPath, buf);
        }
        paths[key] = destPath;
      };
      writeSidecar(txtOut, 'txt', 'txtPath');
      writeSidecar(srtOut, 'srt', 'srtPath');
      writeSidecar(jsonOut, 'json', 'jsonPath');
    }

    // Cleanup temp
    try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch (_) {}

    send('whisper-progress', { jobId, stage: 'done', pct: 100, message: 'Complete' });
    return { success: true, text: transcriptText, segments, ...paths };
  } catch (error) {
    console.error('whisper-transcribe failed:', error);
    return { success: false, code: 'EXCEPTION', error: error.message };
  }
});

// ── Dictation (batch) — transcribe a short mic recording for the Reports
// editor. Reuses the Faster-Whisper-XXL engine + bundled model, but is fully
// self-contained (no case/evidence/encryption coupling): renderer records the
// mic, sends the audio bytes (base64), we write a temp file, transcribe, and
// return the plain text. The renderer's command grammar handles structure.
ipcMain.handle('dictation-transcribe', async (_e, opts = {}) => {
  const {
    audioBase64,
    ext = 'webm',
    model = 'small',
    language = 'en',
    device = 'cpu',
  } = opts;
  const P = _whisperPaths();
  try {
    if (!fs.existsSync(P.exe)) {
      return { success: false, code: 'ENGINE_MISSING', error: 'Transcription engine is not installed.' };
    }
    if (!audioBase64) {
      return { success: false, code: 'NO_AUDIO', error: 'No audio was captured.' };
    }
    const modelDir = _whisperModelDir(model);
    if (!modelDir) {
      return { success: false, code: 'MODEL_MISSING', model, error: 'The "' + model + '" model is not installed.' };
    }

    const jobId = 'dict-' + Date.now();
    const workRoot = path.join(os.tmpdir(), 'viper-dictation', jobId);
    const inDir = path.join(workRoot, 'in');
    const outDir = path.join(workRoot, 'out');
    fs.mkdirSync(inDir, { recursive: true });
    fs.mkdirSync(outDir, { recursive: true });

    const safeExt = String(ext || 'webm').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'webm';
    const inputPath = path.join(inDir, 'dictation.' + safeExt);
    fs.writeFileSync(inputPath, Buffer.from(audioBase64, 'base64'));

    const args = _whisperArgs({ inputPath, model, modelDir, outDir, language, device });
    const result = await new Promise((resolve) => {
      let child;
      try {
        child = spawn(P.exe, args, { cwd: P.base, windowsHide: true });
      } catch (spawnErr) {
        return resolve({ success: false, error: spawnErr.message });
      }
      let tail = '';
      const onChunk = (buf) => { tail = (tail + buf.toString()).slice(-4000); };
      if (child.stdout) child.stdout.on('data', onChunk);
      if (child.stderr) child.stderr.on('data', onChunk);
      child.on('error', (err) => resolve({ success: false, error: err.message }));
      child.on('close', (code) => {
        if (code === 0) resolve({ success: true });
        else resolve({ success: false, error: 'Engine exited with code ' + code + '. ' + tail.slice(-300) });
      });
    });

    if (!result.success) {
      try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch (_) {}
      return result;
    }

    // Collect the plain-text transcript (--output_format text → .text).
    let text = '';
    try {
      const outs = fs.readdirSync(outDir);
      const txt = outs.find((n) => n.toLowerCase().endsWith('.text'));
      if (txt) text = fs.readFileSync(path.join(outDir, txt), 'utf8');
    } catch (_) {}

    try { fs.rmSync(workRoot, { recursive: true, force: true }); } catch (_) {}
    return { success: true, text: (text || '').trim() };
  } catch (error) {
    console.error('dictation-transcribe failed:', error);
    return { success: false, code: 'EXCEPTION', error: error.message };
  }
});

// Cancel an in-flight transcription.
ipcMain.handle('whisper-cancel', async (_e, jobId) => {
  const child = _whisperJobs.get(jobId);
  if (child) {
    try { child.kill(); } catch (_) {}
    _whisperJobs.delete(jobId);
    return { success: true };
  }
  return { success: false, error: 'No such job' };
});

// Download an optional model (e.g. "medium") into userData/whisper-models by
// letting the engine fetch it via its own downloader against a silent clip.
ipcMain.handle('whisper-download-model', async (event, opts = {}) => {
  const { model = 'medium', jobId = 'dl-' + Date.now() } = opts;
  const P = _whisperPaths();
  const send = (payload) => {
    try { if (event.sender && !event.sender.isDestroyed()) event.sender.send('whisper-progress', payload); } catch (_) {}
  };
  try {
    if (!fs.existsSync(P.exe)) return { success: false, code: 'ENGINE_MISSING', error: 'Engine not installed.' };
    if (!fs.existsSync(P.silentWav)) return { success: false, code: 'NO_SILENT', error: 'Bundled silent clip missing.' };
    fs.mkdirSync(P.userModels, { recursive: true });
    const outDir = path.join(os.tmpdir(), 'viper-whisper', jobId);
    fs.mkdirSync(outDir, { recursive: true });
    const args = _whisperArgs({ inputPath: P.silentWav, model, modelDir: P.userModels, outDir, language: 'en', device: 'cpu' });
    send({ jobId, stage: 'downloading', pct: 0, message: 'Downloading ' + model + ' model…' });
    const ok = await new Promise((resolve) => {
      const child = spawn(P.exe, args, { cwd: P.base, windowsHide: true });
      _whisperJobs.set(jobId, child);
      const onData = (b) => {
        const t = b.toString();
        const m = t.match(/(\d{1,3})%/);
        send({ jobId, stage: 'downloading', pct: m ? parseInt(m[1], 10) : undefined, message: t.trim().slice(-200) });
      };
      if (child.stdout) child.stdout.on('data', onData);
      if (child.stderr) child.stderr.on('data', onData);
      child.on('error', () => { _whisperJobs.delete(jobId); resolve(false); });
      child.on('close', (c) => { _whisperJobs.delete(jobId); resolve(c === 0); });
    });
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (_) {}
    if (!ok || !_whisperModelDir(model)) return { success: false, code: 'DL_FAILED', error: 'Model download failed.' };
    send({ jobId, stage: 'done', pct: 100, message: model + ' model ready' });
    return { success: true, model };
  } catch (error) {
    return { success: false, code: 'EXCEPTION', error: error.message };
  }
});

// ═══════════════════════════════════════════════════════════════════════
// LIVE DICTATION (Reports)  — whisper.cpp streaming engine
// ═══════════════════════════════════════════════════════════════════════
// Separate engine from batch media transcription: whisper.cpp `stream.exe`
// (ggml model) does true real-time recognition off the default mic. Bundle
// via electron-builder extraResources → resources/whisper-stream. Dev runs
// from build/whisper-stream. On-device only; NO network at dictation time.
//
// Engine output contract (VAD mode: `--step 0`): whisper.cpp stream prints,
// per detected utterance, a block:
//     ### Transcription N START | t0 = .. ms | t1 = .. ms
//      <recognized text>
//     ### Transcription N END
// We capture the text between START/END and emit it as a `dictation-final`
// segment. Any other non-marker line while listening is forwarded as a
// `dictation-partial` (interim grey text). The renderer's ViperDictation
// command grammar decides whether each final segment is a command or text.
// ───────────────────────────────────────────────────────────────────────
function _whisperStreamPaths() {
  const base = _resolveEngineBase('whisper-stream', 'whisper-stream.exe');
  return {
    base,
    exe: path.join(base, 'whisper-stream.exe'),
    bundledModels: path.join(base, '_models'),
    userModels: path.join(app.getPath('userData'), 'whisper-stream-models'),
  };
}

// Resolve the first ggml model (userData override wins over bundled).
function _dictationModelPath() {
  const p = _whisperStreamPaths();
  const findGgml = (dir) => {
    try {
      if (!dir || !fs.existsSync(dir)) return null;
      const hit = fs.readdirSync(dir).find((e) => /^ggml-.*\.bin$/i.test(e));
      return hit ? path.join(dir, hit) : null;
    } catch { return null; }
  };
  return findGgml(p.userModels) || findGgml(p.bundledModels) || null;
}

let _dictationChild = null;

// Clean one transcript line emitted inside a `### Transcription` block.
// whisper-stream prints, per line: an optional timestamp span followed by the
// recognized text, e.g.  "[00:00:00.000 --> 00:00:10.000]   hello world".
// It also emits non-speech annotation tokens for silence/sound events such as
// "[BLANK_AUDIO]", "[ Silence ]", "[MUSIC]", "(buzzing)". None of that belongs
// in the report — strip the timestamp prefix and drop annotation tokens.
function _dictationCleanLine(s) {
  let t = s;
  // Leading timestamp span: [hh:mm:ss.mmm --> hh:mm:ss.mmm]
  t = t.replace(/^\s*\[\s*\d{1,2}:\d{2}:\d{2}\.\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}\.\d{3}\s*\]/, '');
  // whisper only wraps NON-speech events in [ ] or ( ); real words are never
  // bracketed, so removing bracketed/parenthetical tokens is safe.
  t = t.replace(/\[[^\]]*\]/g, ' ');
  t = t.replace(/\([^)]*\)/g, ' ');
  return t.replace(/\s+/g, ' ').trim();
}

// Parse a stdout/stderr chunk from stream.exe, emitting partial/final events.
// `state` persists across chunks for one child (buffer + in-block accumulator).
function _dictationParseChunk(buf, state, emit) {
  // Strip carriage returns + common ANSI erase-line sequences.
  state.buffer += buf.toString().replace(/\r/g, '\n').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  let nl;
  while ((nl = state.buffer.indexOf('\n')) !== -1) {
    const line = state.buffer.slice(0, nl);
    state.buffer = state.buffer.slice(nl + 1);
    const trimmed = line.trim();
    if (!trimmed) continue;
    const startM = trimmed.match(/^###\s+Transcription\s+\d+\s+START/i);
    const endM = trimmed.match(/^###\s+Transcription\s+\d+\s+END/i);
    if (startM) { state.inBlock = true; state.acc = []; continue; }
    if (endM) {
      state.inBlock = false;
      const text = state.acc.join(' ').replace(/\s+/g, ' ').trim();
      state.acc = [];
      if (text) emit('dictation-final', { text });
      continue;
    }
    if (trimmed.startsWith('###')) continue; // other markers (init / [Start speaking])
    if (state.inBlock) {
      const cleaned = _dictationCleanLine(trimmed);
      if (cleaned) {
        state.acc.push(cleaned);
        // Interim view of the utterance as it grows.
        emit('dictation-partial', { text: state.acc.join(' ').replace(/\s+/g, ' ').trim() });
      }
    }
    // NOTE: lines OUTSIDE a `### Transcription START/END` block are ignored on
    // purpose. whisper-stream prints a large volume of engine diagnostics
    // (whisper_model_load…, main: processing…, [Start speaking], using vad…)
    // that are NOT transcript. Emitting them here would type engine logging
    // into the report. Only marker-delimited text is ever a real segment.
  }
}

ipcMain.handle('dictation-status', async () => {
  const p = _whisperStreamPaths();
  const model = _dictationModelPath();
  return {
    enginePresent: fs.existsSync(p.exe),
    modelPresent: !!model,
    enginePath: p.exe,
    modelPath: model || null,
    active: !!_dictationChild,
  };
});

ipcMain.handle('dictation-start', async (event, opts = {}) => {
  const { language = 'en' } = opts;
  const p = _whisperStreamPaths();
  const send = (channel, payload) => {
    try { if (event.sender && !event.sender.isDestroyed()) event.sender.send(channel, payload); } catch (_) {}
  };
  if (_dictationChild) return { success: false, code: 'ALREADY_RUNNING', error: 'Dictation already active.' };
  if (!fs.existsSync(p.exe)) return { success: false, code: 'ENGINE_MISSING', error: 'Dictation engine (whisper-stream.exe) is not installed in this build.' };
  const modelPath = _dictationModelPath();
  if (!modelPath) return { success: false, code: 'MODEL_MISSING', error: 'No streaming (ggml) model is installed.' };

  // VAD mode (--step 0): finalize an utterance on silence → clean segment
  // boundaries for the command grammar. Threads capped for LE laptops.
  const threads = Math.max(2, Math.min(8, (os.cpus() || []).length - 1 || 4));
  const args = [
    '-m', modelPath,
    '--step', '0',
    '--length', '30000',
    '-vth', '0.6',
    '-t', String(threads),
    '-l', language || 'en',
    '--keep', '200',
  ];
  try {
    _dictationChild = spawn(p.exe, args, { cwd: p.base, windowsHide: true });
  } catch (spawnErr) {
    _dictationChild = null;
    return { success: false, code: 'SPAWN_FAILED', error: spawnErr.message };
  }
  const state = { buffer: '', inBlock: false, acc: [] };
  // Transcription text is emitted on the child's STDOUT (the `### Transcription
  // START/END` blocks). Engine diagnostics (model load, VAD info, [Start
  // speaking], errors) are written to STDERR. We parse each stream with its
  // OWN state so interleaving can't splice a stderr log line into the middle
  // of a stdout transcript line and break marker detection. stderr is parsed
  // only so that, in the unlikely event a build routes transcript there, it is
  // still captured — but it is NEVER emitted as bare text (the parser only
  // emits marker-delimited segments). stderr is otherwise logged for debugging.
  const stderrState = { buffer: '', inBlock: false, acc: [] };
  let stderrTail = '';

  // ── Incremental de-duplication ──
  // whisper-stream in VAD mode (--step 0) does NOT emit one utterance per
  // segment. It keeps a growing audio buffer (up to --length) and, on every
  // detected pause, RE-transcribes the WHOLE buffer from t0=0. So each
  // `### Transcription N` block is a superset of the previous one:
  //     T1: "On June 3rd 2013"
  //     T2: "On June 3rd 2026"                 (re-transcribed)
  //     T3: "On June 3rd 2026 I was assigned…" (buffer grew)
  // Emitting each block verbatim makes the editor accumulate the same words
  // over and over. Instead we track how many words we've already committed to
  // the report this session and only forward the NEW tail of each block.
  // `committed` only ever advances until the engine clears its buffer (a much
  // shorter transcription than what we've committed), at which point we reset
  // and start a fresh window. RESET_SLACK absorbs small word-count wobble from
  // re-transcription so a minor shrink is NOT mistaken for a buffer clear.
  // LOOKAHEAD holds back the last word of each block before committing it.
  // Every spoken command is at most two words ("new paragraph", "scratch
  // that", "full stop", "stop dictation"…). If we committed strictly by word
  // count, a two-word command whose first word happened to land at a block
  // boundary would be split across two deltas and the renderer's grammar would
  // type both words as literal text instead of running the command. Holding
  // one word back guarantees a two-word command is always delivered whole in a
  // single delta. The held-back word is flushed when the buffer resets or when
  // dictation stops (see _flushTail / close handler).
  const dict = { committed: 0, RESET_SLACK: 4, LOOKAHEAD: 1, lastWords: [],
    // First word of every multi-word command phrase in the renderer's grammar.
    // If one of these is about to be committed as the LAST word of a delta we
    // hold it back until its following word arrives, so e.g. "new paragraph"
    // is always delivered together and matched as a command (never typed as
    // the literal words "new" then "paragraph").
    STARTERS: new Set(['stop', 'new', 'scratch', 'all', 'question', 'exclamation', 'full', 'end']) };
  const _norm = (w) => String(w || '').toLowerCase().replace(/[^\w']/g, '');
  const _flushTail = () => {
    if (dict.lastWords.length > dict.committed) {
      const delta = dict.lastWords.slice(dict.committed).join(' ');
      dict.committed = dict.lastWords.length;
      if (delta) send('dictation-final', { text: delta });
    }
  };
  const _emitDelta = (fullText) => {
    const words = String(fullText || '').trim().split(/\s+/).filter(Boolean);
    if (words.length < dict.committed - dict.RESET_SLACK) {
      // engine cleared its buffer → flush the old window's held-back tail, then start fresh
      _flushTail();
      dict.committed = 0;
      dict.lastWords = [];
    }
    dict.lastWords = words;
    let frontier = Math.max(0, words.length - dict.LOOKAHEAD);
    // Don't end a delta on a command-starter word — wait for its partner.
    while (frontier > dict.committed && dict.STARTERS.has(_norm(words[frontier - 1]))) frontier--;
    if (frontier > dict.committed) {
      const delta = words.slice(dict.committed, frontier).join(' ');
      dict.committed = frontier;
      if (delta) send('dictation-final', { text: delta });
    }
  };
  // Route stdout through the de-duper. Finals become tail-only deltas; the
  // interim pill shows only the not-yet-committed words so it stays short.
  const sendStdout = (channel, payload) => {
    if (channel === 'dictation-final') { _emitDelta(payload && payload.text); return; }
    if (channel === 'dictation-partial') {
      const words = String((payload && payload.text) || '').trim().split(/\s+/).filter(Boolean);
      send('dictation-partial', { text: words.slice(Math.min(dict.committed, words.length)).join(' ') });
      return;
    }
    send(channel, payload);
  };
  const onStdout = (b) => { _dictationParseChunk(b, state, sendStdout); };
  const onStderr = (b) => {
    const s = b.toString();
    stderrTail = (stderrTail + s).slice(-4000);
    _dictationParseChunk(b, stderrState, send);
  };
  if (_dictationChild.stdout) _dictationChild.stdout.on('data', onStdout);
  if (_dictationChild.stderr) _dictationChild.stderr.on('data', onStderr);
  _dictationChild.on('error', (err) => {
    _dictationChild = null;
    send('dictation-ended', { reason: 'error', error: err.message });
  });
  _dictationChild.on('close', (code) => {
    _dictationChild = null;
    try { _flushTail(); } catch (_) {} // emit the final held-back word
    if (code && code !== 0) {
      try { console.error('[dictation] whisper-stream exited', code, stderrTail.slice(-600)); } catch (_) {}
    }
    send('dictation-ended', { reason: 'closed', code });
  });
  send('dictation-ready', { modelPath });
  return { success: true, modelPath };
});

ipcMain.handle('dictation-stop', async () => {
  if (_dictationChild) {
    try { _dictationChild.kill(); } catch (_) {}
    _dictationChild = null;
    return { success: true };
  }
  return { success: false, error: 'Not running' };
});

// Ensure the dictation child never outlives the app.
app.on('before-quit', () => { try { if (_dictationChild) _dictationChild.kill(); } catch (_) {} });

// --- Working Documents: the officer's live Word drafts, kept in the case ---
// Files live in cases/<caseNumber>/Warrants/Working/. Editing happens in the
// officer's own Word; modules/warrants/working-docs.js makes sure every save
// lands in the case (and, with Field Security on, that Word edits a private
// decrypted copy whose saves are re-encrypted back in). It deliberately does
// NOT go through 'open-file', which opens a throwaway copy and never brings
// changes back.
const WorkingDocsLib = require('./modules/warrants/working-docs');
let _workingDocsMgr = null;
let _reportDocsMgr = null;   // the Reports tab's Word report — see below
function _workingDocs() {
  if (_workingDocsMgr) return _workingDocsMgr;
  _workingDocsMgr = WorkingDocsLib.createWorkingDocs({
    fs, path, crypto,
    casesDir: () => casesDir,
    sessionsRoot: () => path.join(app.getPath('userData'), 'working-docs'),
    getSecurity: () => security || null,
    openPath: (p) => shell.openPath(p),
    trashItem: (p) => shell.trashItem(p),
    notify: (evt) => {
      for (const w of BrowserWindow.getAllWindows()) {
        try { if (w && !w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('working-doc-event', evt); } catch (_) {}
      }
    },
  });
  return _workingDocsMgr;
}
function _wdFail(e) {
  return { success: false, error: (e && e.message) || String(e), code: (e && e.code) || null };
}
// Bring in every pending Word save before the vault locks or the app quits.
// Copies Word still holds stay in place and are brought in later / at the
// next unlock — nothing is deleted out from under Word.
// Covers BOTH managers — the Warrants-tab drafts and the Reports-tab Word
// report — so every lock / quit path brings in every pending Word save.
function _workingDocsCheckIn(reason) {
  const r = { saved: [], stillOpen: [], failed: [] };
  for (const [label, mgr] of [['Working docs', _workingDocsMgr], ['Word report', _reportDocsMgr]]) {
    if (!mgr) continue;
    let one = { saved: [], stillOpen: [], failed: [] };
    try { one = mgr.checkInAll({ final: true }); }
    catch (e) { console.error(`${label} check-in failed:`, e && e.message); }
    r.saved.push(...one.saved); r.stillOpen.push(...one.stillOpen); r.failed.push(...one.failed);
    if (one.saved.length || one.stillOpen.length || one.failed.length) {
      console.log(`${label} check-in (${reason}): saved=${one.saved.length} stillOpen=${one.stillOpen.length} failed=${one.failed.length}`);
    }
  }
  return r;
}
function _workingDocsRecover(reason) {
  const all = [];
  for (const [label, get] of [['Working docs', _workingDocs], ['Word report', _reportDocs]]) {
    try {
      const out = get().recover();
      if (out.length) console.log(`${label} recovery (${reason}):`, out.map(o => `${o.fileName || o.id}:${o.action}`).join(', '));
      all.push(...out);
    } catch (e) {
      console.error(`${label} recovery failed:`, e && e.message);
    }
  }
  return all;
}
app.on('before-quit', () => {
  _workingDocsCheckIn('quit');
  if (_workingDocsMgr) _workingDocsMgr.stop();
  if (_reportDocsMgr) _reportDocsMgr.stop();
});

ipcMain.handle('working-docs-list', async (event, { caseNumber } = {}) => {
  try { return { success: true, docs: _workingDocs().list(caseNumber) }; }
  catch (e) { return _wdFail(e); }
});

ipcMain.handle('working-doc-import', async (event, { caseNumber } = {}) => {
  try {
    _workingDocs().workingDir(caseNumber);   // validates the case number before a dialog opens
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Add Word documents to this case',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Word documents', extensions: ['docx', 'doc', 'rtf'] }],
    });
    restoreFocus();
    if (result.canceled || !result.filePaths || !result.filePaths.length) return { success: true, canceled: true, added: [] };
    const added = [], failed = [];
    for (const src of result.filePaths) {
      try { added.push(_workingDocs().importFile(caseNumber, src).fileName); }
      catch (e) { failed.push({ fileName: path.basename(src), error: (e && e.message) || String(e) }); }
    }
    return { success: failed.length === 0 || added.length > 0, added, failed, error: failed.length && !added.length ? failed[0].error : undefined };
  } catch (e) { restoreFocus(); return _wdFail(e); }
});

ipcMain.handle('working-doc-new-from', async (event, { caseNumber, sourceName, newName } = {}) => {
  try { return { success: true, ..._workingDocs().newFrom(caseNumber, sourceName, newName) }; }
  catch (e) { return _wdFail(e); }
});

ipcMain.handle('working-doc-new-blank', async (event, { caseNumber, newName } = {}) => {
  try {
    const name = WorkingDocsLib.withExt(WorkingDocsLib.cleanName(newName), '.docx') || 'New Document.docx';
    const { Document, Packer, Paragraph } = require('docx');
    const doc = new Document({
      styles: { default: { document: { run: { font: 'Times New Roman', size: 24 } } } },
      sections: [{ children: [new Paragraph('')] }],
    });
    const buf = await Packer.toBuffer(doc);
    return { success: true, ..._workingDocs().addBuffer(caseNumber, name, buf) };
  } catch (e) { return _wdFail(e); }
});

ipcMain.handle('working-doc-open', async (event, { caseNumber, fileName } = {}) => {
  try { return { success: true, ...(await _workingDocs().open(caseNumber, fileName)) }; }
  catch (e) {
    const r = _wdFail(e);
    if (r.code === 'NO_APP') r.error = 'Windows could not find a program to open this document. Microsoft Word (or another program that opens .docx files) needs to be installed.';
    return r;
  }
});

ipcMain.handle('working-doc-rename', async (event, { caseNumber, fileName, newName } = {}) => {
  try { return { success: true, ..._workingDocs().rename(caseNumber, fileName, newName) }; }
  catch (e) { return _wdFail(e); }
});

ipcMain.handle('working-doc-remove', async (event, { caseNumber, fileName } = {}) => {
  try { return { success: true, ...(await _workingDocs().remove(caseNumber, fileName)) }; }
  catch (e) { return _wdFail(e); }
});

// --- Word report: the case report written in the officer's own Word ---
// The Reports tab lets an officer write the case report in Microsoft Word
// instead of VIPER's editor (the choice is per case, currentCase.reportFormat).
// A case can hold several Word reports (5.4.1 — e.g. the original report and
// each supplement), all in cases/<caseNumber>/Reports/Word/. It runs on the
// same engine as Working Documents — a SECOND manager with its own session
// folder, so neither ever adopts the other's working copies at recovery.
//
// save-da-export never walks Reports/, so the .docx files themselves are not
// in the ZIP. Since 5.6.1 their PAGES are: 'report-docs-to-pdf' (below)
// converts each one and the renderer places the pages in the report PDF.
// "Save a copy" still hands over the editable .docx.
const REPORT_WORD_SUBDIR = ['Reports', 'Word'];
function _reportDocs() {
  if (_reportDocsMgr) return _reportDocsMgr;
  _reportDocsMgr = WorkingDocsLib.createWorkingDocs({
    fs, path, crypto,
    subDir: REPORT_WORD_SUBDIR,
    casesDir: () => casesDir,
    sessionsRoot: () => path.join(app.getPath('userData'), 'report-docs'),
    getSecurity: () => security || null,
    openPath: (p) => shell.openPath(p),
    trashItem: (p) => shell.trashItem(p),
    notify: (evt) => {
      for (const w of BrowserWindow.getAllWindows()) {
        try { if (w && !w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('report-doc-event', evt); } catch (_) {}
      }
    },
  });
  return _reportDocsMgr;
}

ipcMain.handle('report-docs-list', async (event, { caseNumber } = {}) => {
  try { return { success: true, docs: _reportDocs().list(caseNumber) }; }
  catch (e) { return _wdFail(e); }
});

// Without `replace`, the officer may pick SEVERAL documents; each is added as
// its own report. `fileName` is the first one added, `added` lists them all,
// `failed` names any that could not be added. Nothing added at all → the
// first failure is the result.
// With `replace` (one file): `replace` names the report being swapped out,
// which goes to the Recycle Bin only AFTER the new one is safely in the case.
ipcMain.handle('report-doc-import', async (event, { caseNumber, replace } = {}) => {
  try {
    _reportDocs().workingDir(caseNumber);   // validates the case number before a dialog opens
    const result = await dialog.showOpenDialog(mainWindow, {
      title: replace ? 'Replace this Word report' : 'Add Word documents as case reports',
      properties: replace ? ['openFile'] : ['openFile', 'multiSelections'],
      filters: [{ name: 'Word documents', extensions: ['docx', 'doc', 'rtf'] }],
    });
    restoreFocus();
    if (result.canceled || !result.filePaths || !result.filePaths.length) return { success: true, canceled: true };
    const picks = replace ? result.filePaths.slice(0, 1) : result.filePaths;
    const added = [], failed = [];
    let firstError = null;
    for (const p of picks) {
      try { added.push(_reportDocs().importFile(caseNumber, p).fileName); }
      catch (e) {
        if (!firstError) firstError = e;
        failed.push({ fileName: path.basename(String(p)), error: (e && e.message) || String(e) });
      }
    }
    if (!added.length) throw firstError || new Error('Nothing was added.');
    let replaceError = null;
    if (replace) {
      try { await _reportDocs().remove(caseNumber, replace); }
      catch (e) { replaceError = (e && e.message) || String(e); }
    }
    return { success: true, fileName: added[0], added, failed, replaceError };
  } catch (e) { restoreFocus(); return _wdFail(e); }
});

// Rename a report (refused while it is open in Word, or onto a name in use).
ipcMain.handle('report-doc-rename', async (event, { caseNumber, fileName, newName } = {}) => {
  try { return { success: true, ..._reportDocs().rename(caseNumber, fileName, newName) }; }
  catch (e) { return _wdFail(e); }
});

// seedText: optional plain text (the VIPER editor's report) to start from —
// one Word paragraph per line. Formatting and pictures do not carry over.
ipcMain.handle('report-doc-new-blank', async (event, { caseNumber, newName, seedText } = {}) => {
  try {
    const name = WorkingDocsLib.withExt(WorkingDocsLib.cleanName(newName), '.docx') || 'Case Report.docx';
    const { Document, Packer, Paragraph, TextRun } = require('docx');
    const text = typeof seedText === 'string' ? seedText.replace(/\r\n?/g, '\n').slice(0, 2 * 1024 * 1024) : '';
    const lines = text.trim() ? text.split('\n') : [''];
    const doc = new Document({
      styles: { default: { document: { run: { font: 'Times New Roman', size: 24 } } } },
      sections: [{ children: lines.map((ln) => new Paragraph({ children: [new TextRun(ln)] })) }],
    });
    const buf = await Packer.toBuffer(doc);
    return { success: true, ..._reportDocs().addBuffer(caseNumber, name, buf) };
  } catch (e) { return _wdFail(e); }
});

// A tab's report as an editable Word report (first user: the BitTorrent tab's
// Download Summary). The renderer sends plain "blocks" — the same ones its PDF
// is made from — and modules/reports/blocks-docx.js lays them out. Saved
// beside the case's other Word reports; addBuffer never overwrites (a second
// one gets "(2)").
ipcMain.handle('report-doc-from-blocks', async (event, { caseNumber, newName, blocks, footerText, title } = {}) => {
  try {
    const name = WorkingDocsLib.withExt(WorkingDocsLib.cleanName(newName), '.docx') || 'Report.docx';
    const buf = await require('./modules/reports/blocks-docx').buildDocx(blocks, { footerText, title });
    return { success: true, ..._reportDocs().addBuffer(caseNumber, name, buf) };
  } catch (e) { return _wdFail(e); }
});

ipcMain.handle('report-doc-open', async (event, { caseNumber, fileName } = {}) => {
  try { return { success: true, ...(await _reportDocs().open(caseNumber, fileName)) }; }
  catch (e) {
    const r = _wdFail(e);
    if (r.code === 'NO_APP') r.error = 'Windows could not find a program to open this document. Microsoft Word (or another program that opens .docx files) needs to be installed.';
    return r;
  }
});

ipcMain.handle('report-doc-remove', async (event, { caseNumber, fileName } = {}) => {
  try { return { success: true, ...(await _reportDocs().remove(caseNumber, fileName)) }; }
  catch (e) { return _wdFail(e); }
});

// The editable .docx itself (the export carries its pages as PDF). A readable
// copy — decrypted when Field Security is on, since the recipient has no
// key — written where the officer chooses.
ipcMain.handle('report-doc-save-copy', async (event, { caseNumber, fileName } = {}) => {
  try {
    const plain = _reportDocs().readPlain(caseNumber, fileName);
    const ext = WorkingDocsLib.extOf(fileName).slice(1) || 'docx';
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save a copy of the Word report',
      defaultPath: path.join(app.getPath('documents'), fileName),
      filters: [{ name: 'Word document', extensions: [ext] }],
    });
    restoreFocus();
    if (result.canceled || !result.filePath) return { success: true, canceled: true };
    fs.writeFileSync(result.filePath, plain);
    return { success: true, filePath: result.filePath, bytes: plain.length };
  } catch (e) { restoreFocus(); return _wdFail(e); }
});

// --- Word reports in Export to DA / Assist Package (5.6.1) ---
// Each Word report becomes PDF pages (modules/reports/docx-pdf.js: Microsoft
// Word itself when installed, else a .docx → HTML → PDF fallback). The bytes
// stay here; the renderer gets page counts and an id, reserves that many
// pages in its jsPDF report, and hands the finished report back to be
// stamped. Readable copies only — decrypted when Field Security is on, the
// plaintext lives in a private temp folder for the length of the conversion.
let _docxPdfSvc = null;
function _docxPdf() {
  if (_docxPdfSvc) return _docxPdfSvc;
  _docxPdfSvc = require('./modules/reports/docx-pdf').createDocxPdf({
    fs, path, crypto, spawn,
    tmpRoot: path.join(os.tmpdir(), 'viper-docx-pdf'),
    htmlToPdf: async (html) => {
      const job = () => _doSaveHtmlAsPdf({ html, returnBase64: true, defaultFileName: 'report.pdf', options: { settleMs: 400, pageSize: 'Letter' } });
      const run = _pdfChain.then(job, job);
      _pdfChain = run.catch(() => {});
      const r = await run;
      if (!r || !r.success || !r.base64) throw new Error((r && r.error) || 'The report could not be printed to PDF.');
      return Buffer.from(r.base64, 'base64');
    },
    log: (m) => console.warn(m),
  });
  return _docxPdfSvc;
}

ipcMain.handle('report-docs-to-pdf', async (event, { caseNumber } = {}) => {
  try {
    const listed = _reportDocs().list(caseNumber)
      .slice()
      .sort((a, b) => String(a.fileName).localeCompare(String(b.fileName), undefined, { numeric: true, sensitivity: 'base' }));
    const items = listed.map((d) => {
      try { return { fileName: d.fileName, plain: _reportDocs().readPlain(caseNumber, d.fileName) }; }
      catch (e) { return { fileName: d.fileName, plain: null, error: (e && e.message) || String(e) }; }
    });
    const results = await _docxPdf().convertMany(items);
    const docs = results.map((r, i) => Object.assign({}, r, { open: !!(listed[i] && listed[i].open) }));
    return { success: true, docs };
  } catch (e) { return _wdFail(e); }
});

ipcMain.handle('report-docs-stamp-pdf', async (event, { base64, placements } = {}) => {
  try {
    if (typeof base64 !== 'string' || !base64) throw new Error('No report PDF was supplied.');
    if (!Array.isArray(placements) || placements.length > 20000) throw new Error('Bad page placements.');
    const out = await _docxPdf().stamp(Buffer.from(base64, 'base64'), placements);
    return { success: true, base64: out.toString('base64'), bytes: out.length };
  } catch (e) { return _wdFail(e); }
});

// A report written in the VIPER editor, printed by Chromium at the size of
// the Export to DA content box (tables, pictures and text wrap kept), then
// registered so report-docs-stamp-pdf can place its pages. The renderer
// builds the HTML (modules/reports/report-print.js: CSP, cleaned body).
ipcMain.handle('report-html-pdf-pages', async (event, { html, widthIn, heightIn } = {}) => {
  try {
    if (typeof html !== 'string' || !html) throw new Error('No report to print.');
    const w = +widthIn, h = +heightIn;
    if (!(w >= 2 && w <= 20 && h >= 2 && h <= 30)) throw new Error('Bad page size.');
    const job = () => _doSaveHtmlAsPdf({ html, returnBase64: true, defaultFileName: 'report.pdf',
      options: { settleMs: 300, marginType: 'none', pageSize: { width: w, height: h } } });
    const run = _pdfChain.then(job, job);
    _pdfChain = run.catch(() => {});
    const r = await run;
    if (!r || !r.success || !r.base64) throw new Error((r && r.error) || 'The report could not be printed to PDF.');
    const added = await _docxPdf().addPdf(Buffer.from(r.base64, 'base64'), 'viper');
    return { success: true, id: added.id, pages: added.pages };
  } catch (e) { return _wdFail(e); }
});

// --- Save warrant file to disk ---
ipcMain.handle('save-warrant-file', async (event, data) => {
  try {
    const { caseNumber, subfolder, fileName, fileData, warrantId, issuedTo, warrantType } = data;
    // Signed and court-return layouts stay unchanged; only new productions
    // get a stable folder for this warrant. Stored legacy paths stay valid.
    const root = path.join(casesDir, caseNumber, 'Warrants', subfolder);
    const warrantDir = subfolder === 'Production'
      ? require('./modules/_shared/warrant-production-path').productionDirectory(root, { warrantId, issuedTo, warrantType })
      : root;
    fs.mkdirSync(warrantDir, { recursive: true });

    // BUG FIX: When two warrants upload files with the same source filename
    // (e.g. both saved as "Search Warrant.pdf"), the second write used to
    // overwrite the first on disk — every warrant record still pointed at
    // the same path, so viewing any of them showed the LATEST uploaded PDF.
    // To users this looked like "all warrants change to the last one".
    // Prefix the on-disk filename with the warrant id so each warrant gets
    // its own unique file. The user-facing filename (warrantFileName /
    // file.name in productionFiles) is stored separately on the record, so
    // the UI continues to show the original name.
    const sanitize = (s) => String(s).replace(/[<>:"|?*\x00-\x1F]/g, '_');
    const safeName = warrantId
      ? `${warrantId}__${sanitize(fileName)}`
      : sanitize(fileName);

    const filePath = path.join(warrantDir, safeName);
    const buffer = Buffer.from(fileData);

    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(filePath, security.encryptBuffer(buffer));
    } else {
      fs.writeFileSync(filePath, buffer);
    }

    console.log(`Warrant file saved: ${filePath} (${buffer.length} bytes)`);
    return filePath;
  } catch (error) {
    console.error('Failed to save warrant file:', error);
    throw error;
  }
});

// --- Read warrant file (for inline preview) ---
ipcMain.handle('read-warrant-file', async (event, filePath) => {
  try {
    const raw = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(raw)) {
      const decrypted = security.decryptBuffer(raw);
      return Array.from(new Uint8Array(decrypted));
    }
    return Array.from(new Uint8Array(raw));
  } catch (error) {
    console.error('Failed to read warrant file:', error);
    throw error;
  }
});

// --- Forensic Devices (Device Exams) IPCs ---
// Store layout: cases/{caseNumber}/Forensics/{deviceId}/{filename}
// Encrypted on write when Field Security is enabled + unlocked.
ipcMain.handle('save-forensics-file', async (event, data) => {
  try {
    const { caseNumber, deviceId, fileName, fileData } = data;
    const sanitize = (s) => String(s).replace(/[<>:"|?*\x00-\x1F]/g, '_');
    const dir = path.join(casesDir, sanitize(caseNumber), 'Forensics', String(deviceId));
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, sanitize(fileName));
    const buffer = Buffer.from(fileData);
    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(filePath, security.encryptBuffer(buffer));
    } else {
      fs.writeFileSync(filePath, buffer);
    }
    console.log(`Forensics report saved: ${filePath} (${buffer.length} bytes)`);
    return filePath;
  } catch (error) {
    console.error('Failed to save forensics file:', error);
    throw error;
  }
});

ipcMain.handle('read-forensics-file', async (event, filePath) => {
  try {
    const raw = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(raw)) {
      const decrypted = security.decryptBuffer(raw);
      return Array.from(new Uint8Array(decrypted));
    }
    return Array.from(new Uint8Array(raw));
  } catch (error) {
    console.error('Failed to read forensics file:', error);
    throw error;
  }
});

// --- Save Ops Plan file (photo or document) to disk ---
// Storing Ops Plan photos inline as base64 in localStorage hits the 10MB
// per-origin Chromium quota. Save them under
//   cases/{caseNumber}/OpsPlan/{subfolder}/{fileName}
// and store ONLY the resulting filePath in opsplan_* localStorage.
ipcMain.handle('save-opsplan-file', async (event, data) => {
  try {
    const { caseNumber, subfolder, fileName, fileData } = data;
    const sub = (subfolder || 'Photos').replace(/[<>:"|?*\x00-\x1F\\/]/g, '_');
    const opsDir = path.join(casesDir, caseNumber, 'OpsPlan', sub);
    fs.mkdirSync(opsDir, { recursive: true });

    const sanitize = (s) => String(s || 'file').replace(/[<>:"|?*\x00-\x1F\\/]/g, '_');
    // Prefix with timestamp so two uploads with the same source name don't collide.
    const safeName = `${Date.now()}__${sanitize(fileName)}`;
    const filePath = path.join(opsDir, safeName);
    const buffer = Buffer.from(fileData);

    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(filePath, security.encryptBuffer(buffer));
    } else {
      fs.writeFileSync(filePath, buffer);
    }

    console.log(`OpsPlan file saved: ${filePath} (${buffer.length} bytes)`);
    return filePath;
  } catch (error) {
    console.error('Failed to save Ops Plan file:', error);
    throw error;
  }
});

// --- Read Ops Plan file (for inline preview) ---
ipcMain.handle('read-opsplan-file', async (event, filePath) => {
  try {
    const raw = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(raw)) {
      const decrypted = security.decryptBuffer(raw);
      return Array.from(new Uint8Array(decrypted));
    }
    return Array.from(new Uint8Array(raw));
  } catch (error) {
    console.error('Failed to read Ops Plan file:', error);
    throw error;
  }
});

// --- Delete Ops Plan file (when user removes a photo) ---
ipcMain.handle('delete-opsplan-file', async (event, filePath) => {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return { success: true };
    }
    return { success: false, reason: 'not_found' };
  } catch (error) {
    console.error('Failed to delete Ops Plan file:', error);
    return { success: false, error: error.message };
  }
});

// --- CDR Dumps: per-case JSON storage on disk ---
// Bypasses localStorage origin quota. Source CDR files are already in
// Evidence/ or Warrants/Production/, so dumps.json is a parsed cache, not
// canonical data. Encrypted when Field Security is on.
ipcMain.handle('save-cdr-dumps', async (event, { caseNumber, dumps }) => {
  try {
    if (!caseNumber) throw new Error('caseNumber required');
    const cdrDir = path.join(casesDir, caseNumber, 'CDR');
    fs.mkdirSync(cdrDir, { recursive: true });
    const filePath = path.join(cdrDir, 'dumps.json');
    const json = JSON.stringify(dumps || []);
    const buffer = Buffer.from(json, 'utf8');
    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(filePath, security.encryptBuffer(buffer));
    } else {
      fs.writeFileSync(filePath, buffer);
    }
    return { success: true, path: filePath, bytes: buffer.length };
  } catch (error) {
    console.error('Failed to save CDR dumps:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('read-cdr-dumps', async (event, { caseNumber }) => {
  try {
    if (!caseNumber) throw new Error('caseNumber required');
    const filePath = path.join(casesDir, caseNumber, 'CDR', 'dumps.json');
    if (!fs.existsSync(filePath)) return { success: true, dumps: [] };
    let buffer = fs.readFileSync(filePath);
    if (security && security.isEnabled() && security.isUnlocked()
        && security.isEncryptedBuffer && security.isEncryptedBuffer(buffer)) {
      buffer = security.decryptBuffer(buffer);
    }
    const text = buffer.toString('utf8');
    const dumps = text ? JSON.parse(text) : [];
    return { success: true, dumps };
  } catch (error) {
    console.error('Failed to read CDR dumps:', error);
    return { success: false, error: error.message, dumps: [] };
  }
});

// --- AMP .ampcase import (CDR / geospatial) ---------------------------------
// Open a file picker for a .ampcase and parse it into a normalized VIPER CDR
// payload (geocoded points + sector cones + comms + contacts + analyses).
ipcMain.handle('ampcase-pick', async () => {
  try {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Import AMP Case File',
      properties: ['openFile'],
      filters: [{ name: 'AMP Case', extensions: ['ampcase'] }, { name: 'All Files', extensions: ['*'] }]
    });
    try { restoreFocus(); } catch (_) {}
    if (result.canceled || !result.filePaths.length) return { success: false, canceled: true };
    return { success: true, path: result.filePaths[0] };
  } catch (error) {
    console.error('ampcase-pick error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('ampcase-import', async (event, { filePath } = {}) => {
  try {
    if (!filePath) return { success: false, error: 'No file path provided' };
    const { parseAmpcase } = require('./modules/amp-import/amp-import');
    const data = await parseAmpcase(filePath, { security });
    return { success: true, data };
  } catch (error) {
    console.error('ampcase-import error:', error);
    return { success: false, error: error.message };
  }
});

// --- Department Badge: single agency-wide image stored under userData ---
// Eliminates the 2.5MB base64 string from localStorage.
ipcMain.handle('save-dept-badge', async (event, { fileData, mime }) => {
  try {
    const ext = (mime && /image\/(png|jpe?g|gif|webp|svg\+xml)/.exec(mime))
      ? mime.split('/')[1].replace('jpeg', 'jpg').replace('svg+xml', 'svg')
      : 'png';
    const badgeDir = path.join(app.getPath('userData'), 'branding');
    fs.mkdirSync(badgeDir, { recursive: true });
    // Wipe any prior badge files (different extension) so we don't accumulate.
    try {
      for (const f of fs.readdirSync(badgeDir)) {
        if (/^dept-badge\./i.test(f)) fs.unlinkSync(path.join(badgeDir, f));
      }
    } catch (_) {}
    const filePath = path.join(badgeDir, `dept-badge.${ext}`);
    const buffer = Buffer.from(fileData);
    fs.writeFileSync(filePath, buffer);
    return { success: true, path: filePath, mime: mime || `image/${ext}` };
  } catch (error) {
    console.error('Failed to save dept badge:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('read-dept-badge', async () => {
  try {
    const badgeDir = path.join(app.getPath('userData'), 'branding');
    if (!fs.existsSync(badgeDir)) return { success: true, found: false };
    const files = fs.readdirSync(badgeDir).filter(f => /^dept-badge\./i.test(f));
    if (!files.length) return { success: true, found: false };
    const filePath = path.join(badgeDir, files[0]);
    const buffer = fs.readFileSync(filePath);
    const ext = (path.extname(filePath).slice(1) || 'png').toLowerCase();
    const mimeMap = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' };
    const mime = mimeMap[ext] || 'image/png';
    const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
    return { success: true, found: true, dataUrl, path: filePath, mime };
  } catch (error) {
    console.error('Failed to read dept badge:', error);
    return { success: false, error: error.message, found: false };
  }
});

// --- HTML → PDF (no print dialog) ---
// Used by report generators (e.g. Ops Plan). Spawns a hidden BrowserWindow,
// renders the supplied HTML, waits for assets to settle, calls printToPDF(),
// shows a Save dialog, and writes the file. Avoids the freeze caused by
// invoking window.print() inside a renderer popup that's still rendering
// html2canvas-captured Leaflet maps.
//
// Scaling notes (v3.1.1):
// - HTML is written to a tempfile and loaded via file:// — data: URLs hit
//   ERR_INVALID_URL above ~2MB and inflate ~33% from URL-encoding.
// - A serialization mutex prevents concurrent generations from compounding
//   memory pressure (2 parallel 200MB renders = 400MB peak + Chromium
//   workers).
// - Hard size cap surfaces a clear, actionable error instead of letting
//   Chromium OOM or silently truncate.
// - Session cache is cleared after each generation so cached image bytes
//   from a prior huge report don't accumulate over a long-running session.
// - Renderers are expected to emit disk-backed photos as file:// URLs
//   rather than inline base64 — keeps payload near the structural HTML
//   size regardless of photo count. Photos are decoded on-demand by
//   Chromium during print, then released.

const PDF_HTML_HARD_LIMIT_BYTES = 200 * 1024 * 1024; // 200 MB — sanity ceiling
const PDF_HTML_WARN_BYTES = 50 * 1024 * 1024; // 50 MB — log warning but proceed
const PDF_PRINT_TIMEOUT_MS = 90 * 1000; // 90s
const PDF_TEMP_ROOT = path.join(os.tmpdir(), 'viper-pdf');

let _pdfChain = Promise.resolve(); // mutex: serialize all PDF generations

// Sweep stale PDF temp files (older than 1h) on startup. Prevents leak
// across crash-recovered sessions.
function _sweepPdfTempDir() {
  try {
    if (!fs.existsSync(PDF_TEMP_ROOT)) return;
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const name of fs.readdirSync(PDF_TEMP_ROOT)) {
      const full = path.join(PDF_TEMP_ROOT, name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) fs.unlinkSync(full);
      } catch (_) {}
    }
  } catch (_) {}
}
app.whenReady().then(_sweepPdfTempDir);

ipcMain.handle('save-html-as-pdf', async (event, payload) => {
  // Serialize: each invocation chains onto the previous. Failures don't
  // poison the chain (we always resolve, never reject the outer promise).
  const run = _pdfChain.then(() => _doSaveHtmlAsPdf(payload), () => _doSaveHtmlAsPdf(payload));
  _pdfChain = run.catch(() => {});
  return run;
});

async function _doSaveHtmlAsPdf({ html, defaultFileName, options, attachments, returnBase64 }) {
  let pdfWin = null;
  let tempHtmlPath = null;
  let printTimer = null;
  try {
    // ── Size guard ──
    const htmlBytes = Buffer.byteLength(html || '', 'utf8');
    if (htmlBytes > PDF_HTML_HARD_LIMIT_BYTES) {
      return {
        success: false,
        error: `Report too large to render (${(htmlBytes / 1024 / 1024).toFixed(1)} MB exceeds ${PDF_HTML_HARD_LIMIT_BYTES / 1024 / 1024} MB ceiling). ` +
               `This usually means too many full-resolution photos are embedded inline. ` +
               `Try unchecking "Include Photos" or reduce the number of attached photos.`
      };
    }
    if (htmlBytes > PDF_HTML_WARN_BYTES) {
      console.warn(`[save-html-as-pdf] Large payload: ${(htmlBytes / 1024 / 1024).toFixed(1)} MB — generation may be slow`);
    }

    const fileName = (defaultFileName || 'report.pdf').replace(/[<>:"|?*\x00-\x1F\\/]/g, '_');
    // returnBase64 mode (used by Supervisor Link "Send for Approval"): render
    // the PDF to bytes and hand them back to the renderer — no Save dialog,
    // no disk write. Everything else (render + attachment merge) is shared.
    let result = null;
    if (!returnBase64) {
      result = await dialog.showSaveDialog(mainWindow, {
        title: 'Save Report as PDF',
        defaultPath: fileName,
        filters: [{ name: 'PDF', extensions: ['pdf'] }]
      });
      restoreFocus && restoreFocus();
      if (result.canceled || !result.filePath) return { success: false, canceled: true };
    }

    pdfWin = new BrowserWindow({
      show: false,
      width: 1100,
      height: 1400,
      backgroundThrottling: false,   // hidden window must run full-speed
      webPreferences: {
        offscreen: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
        webSecurity: false,           // tile images from OSM etc. + allow file:// → file://
        devTools: false,
        spellcheck: false
      }
    });

    // Wait for both did-finish-load AND a settle delay so Leaflet tiles +
    // images embedded as data URLs are fully painted.
    const ready = new Promise((resolve, reject) => {
      pdfWin.webContents.once('did-finish-load', resolve);
      pdfWin.webContents.once('did-fail-load', (_e, code, desc) => {
        reject(new Error(`PDF window failed to load: ${desc} (${code})`));
      });
    });

    // Write HTML to a temp file and load via file:// — data: URLs break
    // (ERR_INVALID_URL -300) once the encoded payload exceeds Chromium's
    // URL length limit. file:// has no such limit and avoids the
    // ~33% encodeURIComponent inflation.
    try { fs.mkdirSync(PDF_TEMP_ROOT, { recursive: true }); } catch (_) {}
    tempHtmlPath = path.join(PDF_TEMP_ROOT, `report-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.html`);
    // Write with UTF-8 BOM. Chromium falls back to the OS legacy code page
    // (Windows-1252) when loading file:// HTML that lacks both a <meta
    // charset> tag and a BOM — that's how em-dashes and emoji rendered as
    // â€" / ðŸ"" in earlier 3.1.1 exports. The BOM is an unconditional
    // UTF-8 declaration that wins regardless of in-document meta tags.
    const utf8Bom = '\ufeff';
    const htmlForFile = (html && html.charCodeAt(0) === 0xFEFF) ? html : (utf8Bom + html);
    fs.writeFileSync(tempHtmlPath, htmlForFile, 'utf8');
    await pdfWin.loadFile(tempHtmlPath);
    await ready;
    // Settle delay for in-page async work (Leaflet, fonts, image decode)
    await new Promise(r => setTimeout(r, (options && options.settleMs) || 1500));

    // Print with timeout — if Chromium hangs on a malformed asset we don't
    // want the hidden window to live forever holding GPU + RAM.
    // options.footerText: plain text printed in the bottom margin of every
    // page with "Page n of N" (Chromium 120 has no CSS @page margin boxes).
    const footerText = options && typeof options.footerText === 'string' ? options.footerText.slice(0, 300) : '';
    const escFoot = (s) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const printPromise = pdfWin.webContents.printToPDF({
      printBackground: true,
      pageSize: (options && options.pageSize) || 'Letter',
      // options.marginType 'none' → full-bleed pages (Case Status Report
      // draws its own dark background edge to edge). Anything else keeps
      // Chromium's default margins, which every other report relies on.
      margins: { marginType: (options && options.marginType === 'none') ? 'none' : 'default' },
      landscape: !!(options && options.landscape),
      ...(footerText ? {
        displayHeaderFooter: true,
        headerTemplate: '<span></span>',
        footerTemplate: `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:7.5pt;color:#555;width:100%;padding:0 0.45in;display:flex;justify-content:space-between"><span>${escFoot(footerText)}</span><span>Page <span class="pageNumber"></span> of <span class="totalPages"></span></span></div>`
      } : {})
    });
    const timeoutPromise = new Promise((_, rej) => {
      printTimer = setTimeout(() => rej(new Error(`PDF render timed out after ${PDF_PRINT_TIMEOUT_MS / 1000}s`)), PDF_PRINT_TIMEOUT_MS);
    });
    const pdfBuffer = await Promise.race([printPromise, timeoutPromise]);
    if (printTimer) { clearTimeout(printTimer); printTimer = null; }

    // ── Merge attached PDFs (rap sheets, firearms docs) into the output ──
    // We deliberately do NOT inline these as <a href="data:application/pdf
    // ;base64,..."> in the report HTML because Adobe Acrobat hard-blocks
    // every data: URL embedded in a PDF link annotation with its
    // "Security Block — does not allow connection to data:..." dialog.
    // Instead we render the report on its own and append the attached
    // PDFs as additional pages via pdf-lib so the detective gets one
    // self-contained document with no external links.
    let finalPdfBuffer = pdfBuffer;
    let mergedCount = 0;
    let mergeWarnings = [];
    if (Array.isArray(attachments) && attachments.length > 0) {
      try {
        const { PDFDocument } = require('pdf-lib');
        const outDoc = await PDFDocument.load(pdfBuffer);
        for (const att of attachments) {
          if (!att || !att.base64) continue;
          try {
            const attBytes = Buffer.from(att.base64, 'base64');
            // ignoreEncryption tolerates secured PDFs (e.g. CCH-stamped
            // criminal histories). They'll either copy or fail gracefully.
            const attDoc = await PDFDocument.load(attBytes, { ignoreEncryption: true });
            const pageIndices = attDoc.getPageIndices();
            const copied = await outDoc.copyPages(attDoc, pageIndices);
            for (const p of copied) outDoc.addPage(p);
            mergedCount += pageIndices.length;
          } catch (perAttErr) {
            console.warn(`[save-html-as-pdf] failed to merge attachment "${att.filename}":`, perAttErr.message);
            mergeWarnings.push(`${att.filename}: ${perAttErr.message}`);
          }
        }
        const mergedBytes = await outDoc.save({ useObjectStreams: true });
        finalPdfBuffer = Buffer.from(mergedBytes);
      } catch (mergeErr) {
        console.error('[save-html-as-pdf] PDF merge failed, falling back to report-only PDF:', mergeErr);
        mergeWarnings.push('Merge failed: ' + mergeErr.message);
        finalPdfBuffer = pdfBuffer;
      }
    }

    if (returnBase64) {
      return {
        success: true,
        base64: finalPdfBuffer.toString('base64'),
        fileName,
        bytesIn: htmlBytes,
        bytesOut: finalPdfBuffer.length,
        attachmentsMerged: mergedCount,
        attachmentsRequested: Array.isArray(attachments) ? attachments.length : 0,
        mergeWarnings: mergeWarnings.length ? mergeWarnings : undefined
      };
    }

    fs.writeFileSync(result.filePath, finalPdfBuffer);
    return {
      success: true,
      path: result.filePath,
      bytesIn: htmlBytes,
      bytesOut: finalPdfBuffer.length,
      attachmentsMerged: mergedCount,
      attachmentsRequested: Array.isArray(attachments) ? attachments.length : 0,
      mergeWarnings: mergeWarnings.length ? mergeWarnings : undefined
    };
  } catch (error) {
    console.error('save-html-as-pdf failed:', error);
    return { success: false, error: error.message || String(error) };
  } finally {
    if (printTimer) { try { clearTimeout(printTimer); } catch (_) {} }
    if (pdfWin && !pdfWin.isDestroyed()) {
      // Drop session cache so a sequence of large reports doesn't
      // accumulate decoded image bytes across the app's lifetime.
      try { await pdfWin.webContents.session.clearCache(); } catch (_) {}
      try { pdfWin.destroy(); } catch (_) {}
    }
    if (tempHtmlPath) {
      try { fs.unlinkSync(tempHtmlPath); } catch (_) {}
    }
  }
}

// --- Select ZIP archive for warrant production uploads ---
ipcMain.handle('select-production-zip', async (event, { caseNumber, warrantId, issuedTo, warrantType }) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Production ZIP Archive(s)',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'ZIP Archives', extensions: ['zip'] },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return { files: [] };

  const warrantDir = require('./modules/_shared/warrant-production-path').productionDirectory(
    path.join(casesDir, caseNumber, 'Warrants', 'Production'), { warrantId, issuedTo, warrantType });
  fs.mkdirSync(warrantDir, { recursive: true });

  const sanitize = (s) => String(s).replace(/[<>:"|?*\x00-\x1F]/g, '_');

  const files = [];
  for (const srcPath of result.filePaths) {
    const fileName = path.basename(srcPath);
    // Prefix on-disk filename with warrant id to prevent cross-warrant overwrites.
    const safeName = warrantId ? `${warrantId}__${sanitize(fileName)}` : sanitize(fileName);
    const destPath = path.join(warrantDir, safeName);
    let buffer = fs.readFileSync(srcPath);
    const fileSize = buffer.length;

    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(destPath, security.encryptBuffer(buffer));
    } else {
      fs.writeFileSync(destPath, buffer);
    }

    files.push({ name: fileName, path: destPath, size: fileSize, type: 'application/zip' });
    console.log(`Production ZIP saved: ${destPath} (${fileSize} bytes)`);
  }

  return { files };
});

ipcMain.handle('resolve-warrant-path', async (event, { caseNumber, subfolder, fileName, warrantId }) => {
  const root = path.join(casesDir, caseNumber, 'Warrants', subfolder);
  if (subfolder === 'Production' && warrantId) {
    const grouped = require('./modules/_shared/warrant-production-path').productionDirectory(root, { warrantId }, false);
    const safe = (s) => String(s || '').replace(/[\\/<>:"|?*\x00-\x1F]/g, '_');
    if (fileName) {
      const candidate = path.join(grouped, `${warrantId}__${safe(fileName)}`);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  const warrantDir = root;
  const sanitize = (s) => String(s || '').replace(/[<>:"|?*\x00-\x1F]/g, '_');

  // Try id-prefixed filename first (current scheme)
  if (warrantId && fileName) {
    const prefixed = path.join(warrantDir, `${warrantId}__${sanitize(fileName)}`);
    if (fs.existsSync(prefixed)) return prefixed;
  }
  // Try exact filename (legacy non-prefixed scheme)
  if (fileName) {
    const filePath = path.join(warrantDir, fileName);
    if (fs.existsSync(filePath)) return filePath;
  }
  // Fallback: scan directory — but ONLY return a file that's clearly tied
  // to THIS warrant id (prefix match). Returning a random sibling file is
  // what caused the "all warrants change to last upload" bug.
  try {
    if (fs.existsSync(warrantDir) && warrantId) {
      const files = fs.readdirSync(warrantDir).filter(f => !f.startsWith('.'));
      const owned = files.find(f => f.startsWith(`${warrantId}__`));
      if (owned) {
        console.log('resolve-warrant-path: matched by warrantId prefix:', owned, 'in', warrantDir);
        return path.join(warrantDir, owned);
      }
    }
  } catch (err) {
    console.error('resolve-warrant-path scan error:', err);
  }
  return null;
});

// Delete warrant file(s) from disk. Supports either:
//   { filePath }                      — delete a single file
//   { filePaths: [...] }              — delete a batch of files
//   { caseNumber, subfolder, warrantId } — delete every file in
//        cases/{caseNumber}/Warrants/{subfolder}/ that belongs to this warrant
//        (matched by `${warrantId}__` prefix)
// All paths are validated to live under casesDir to prevent traversal.
ipcMain.handle('delete-warrant-files', async (event, opts) => {
  try {
    const { filePath, filePaths, caseNumber, subfolder, warrantId } = opts || {};
    const targets = new Set();

    const isUnderCases = (p) => {
      try {
        const resolved = path.resolve(p);
        const root = path.resolve(casesDir);
        return resolved.startsWith(root + path.sep) || resolved === root;
      } catch { return false; }
    };

    if (filePath) targets.add(filePath);
    if (Array.isArray(filePaths)) filePaths.forEach(p => p && targets.add(p));

    if (caseNumber && subfolder && warrantId) {
      const dirs = [path.join(casesDir, caseNumber, 'Warrants', subfolder)];
      if (subfolder === 'Production') {
        dirs.push(require('./modules/_shared/warrant-production-path').productionDirectory(dirs[0], { warrantId }, false));
      }
      for (const dir of new Set(dirs)) {
        if (!fs.existsSync(dir)) continue;
        try {
          for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
            if (f.isFile() && f.name.startsWith(`${warrantId}__`)) {
              targets.add(path.join(dir, f.name));
            }
          }
        } catch (err) {
          console.error('delete-warrant-files dir scan failed:', err);
        }
      }
    }

    const deleted = [];
    const skipped = [];
    for (const p of targets) {
      if (!p) continue;
      if (!isUnderCases(p)) { skipped.push({ path: p, reason: 'outside cases dir' }); continue; }
      try {
        if (fs.existsSync(p)) {
          fs.unlinkSync(p);
          deleted.push(p);
        } else {
          skipped.push({ path: p, reason: 'not on disk' });
        }
      } catch (err) {
        skipped.push({ path: p, reason: err.message });
      }
    }
    return { success: true, deleted, skipped };
  } catch (err) {
    console.error('delete-warrant-files failed:', err);
    return { success: false, error: err.message };
  }
});


// ─── Parser Submission (structural sample of unsupported warrant format) ──
// Wire format mirrors Datapilot Scout's /api/parser-submission endpoint.
// Walks a folder OR .zip locally, builds a shape-only JSON envelope, POSTs
// to the Intellect Dashboard so a parser can be written without ever
// touching the actual evidence.

ipcMain.handle('parser-sample-pick-folder', async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: 'Select warrant-return folder',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) {
      return { success: false, cancelled: true };
    }
    return { success: true, path: result.filePaths[0] };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

ipcMain.handle('parser-sample-pick-zip', async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: 'Select warrant-return .zip / phone extraction',
      properties: ['openFile'],
      filters: [
        { name: 'Archives / extractions', extensions: ['zip', 'tar', 'ufdr'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePaths.length) {
      return { success: false, cancelled: true };
    }
    return { success: true, path: result.filePaths[0] };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Single-file picker — for one-off PDFs (DMV/RMS reports) or CSVs (tower
// dumps).  Filter list is liberal so we don't have to add every format
// flavour an agency might bring us.
ipcMain.handle('parser-sample-pick-file', async () => {
  try {
    const result = await dialog.showOpenDialog({
      title: 'Select report / printout / dump file',
      properties: ['openFile'],
      filters: [
        { name: 'Common formats', extensions: ['pdf', 'csv', 'xlsx', 'xls', 'json', 'txt', 'tsv', 'xml', 'html', 'eml', 'mbox'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePaths.length) {
      return { success: false, cancelled: true };
    }
    return { success: true, path: result.filePaths[0] };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Build the envelope locally — never leaves the machine until the user
// explicitly submits.  Returns { success, envelope, summary }.
ipcMain.handle('parser-sample-build', async (event, opts) => {
  try {
    const { rootPath, providerHint, submitterEmail, submitterNotes,
            agencyName, reporterName, productSlug, appVersion, platform,
            formatCategory } = opts || {};
    if (!rootPath) return { success: false, error: 'rootPath is required' };
    if (!fs.existsSync(rootPath)) return { success: false, error: 'Path does not exist: ' + rootPath };

    const { buildSampleEnvelope } = require('./modules/parser-submission/sample-builder');
    // Throttle: send at most ~10 progress events per second to renderer.
    let lastEmit = 0;
    const onProgress = (p) => {
      try {
        const now = Date.now();
        const isMilestone = p && (p.phase === 'start' || p.phase === 'walk-complete' || p.phase === 'done' || p.phase === 'pdf-text'
          || p.phase === 'device-done' || (p.phase === 'device-list' && p.done));
        if (!isMilestone && now - lastEmit < 100) return;
        lastEmit = now;
        if (event && event.sender && !event.sender.isDestroyed()) {
          event.sender.send('parser-sample-progress', p);
        }
      } catch {}
    };
    const envelope = await buildSampleEnvelope(rootPath, {
      providerHint: providerHint || '',
      submitterEmail: submitterEmail || '',
      submitterNotes: submitterNotes || '',
      agencyName: agencyName || '',
      reporterName: reporterName || '',
      productSlug: productSlug || 'project-viper',
      appVersion: appVersion || (app.getVersion ? app.getVersion() : ''),
      platform: platform || 'desktop',
      formatCategory: formatCategory || 'warrant_return',
      onProgress,
    });
    const envelopeText = JSON.stringify(envelope);
    return {
      success: true,
      envelope,
      summary: {
        total_files: envelope.root_summary.total_files,
        total_bytes: envelope.root_summary.total_bytes,
        truncated_files: envelope.root_summary.truncated_files,
        max_depth: envelope.root_summary.max_depth,
        format_counts: envelope.root_summary.format_counts,
        envelope_size_bytes: Buffer.byteLength(envelopeText, 'utf8'),
        size_trimmed: envelope.root_summary.size_trimmed || null,
        device: (envelope.root_summary.device_dumps || []).map(d => ({
          platform: d.platform,
          os_version: d.device && d.device.os_version,
          files: d.files,
          bytes: d.bytes,
          known_artifacts: (d.known_artifacts || []).length,
          sqlite_profiled: d.sqlite ? d.sqlite.profiled : 0,
          sqlite_candidates: d.sqlite ? d.sqlite.candidates : 0,
          plists_profiled: d.plists ? d.plists.profiled : 0,
          withheld: (d.withheld || []).length + (d.withheld_omitted || 0),
        })),
      },
    };
  } catch (err) {
    console.error('parser-sample-build failed:', err);
    return { success: false, error: err.message || String(err) };
  }
});

// POST envelope to the Intellect Dashboard.  Caller passes apiKey + submitter
// metadata; main builds the wrapped { envelope, submitter } body Scout uses.
ipcMain.handle('parser-sample-submit', async (event, opts) => {
  try {
    const { envelope, submitter, apiKey, endpoint } = opts || {};
    if (!envelope || typeof envelope !== 'object') {
      return { success: false, error: 'envelope is required' };
    }
    if (!apiKey) return { success: false, error: 'X-API-Key is required' };
    const url = endpoint
      || 'https://intellect-unified-dashboard-production.up.railway.app/api/parser-submissions';

    const body = JSON.stringify({
      envelope,
      submitter: submitter || {},
    });
    // The dashboard rejects bodies over 16 MiB with a bare 413; say why
    // before uploading anything.
    const { SERVER_BODY_LIMIT_BYTES } = require('./modules/parser-submission/sample-builder')._internal;
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    if (bodyBytes > SERVER_BODY_LIMIT_BYTES) {
      return {
        success: false,
        status: 413,
        error: `Submission is ${(bodyBytes / 1048576).toFixed(1)} MB; the server accepts up to `
          + `${SERVER_BODY_LIMIT_BYTES / 1048576} MB. Shorten the notes, or pick a smaller folder.`,
      };
    }

    // Use the global fetch (Electron / Node 18+).
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': apiKey,
      },
      body,
    });
    const respText = await resp.text();
    let respJson = null;
    try { respJson = JSON.parse(respText); } catch { /* server may return text */ }

    if (!resp.ok) {
      return {
        success: false,
        status: resp.status,
        error: (respJson && (respJson.detail || respJson.error)) || respText || `HTTP ${resp.status}`,
      };
    }
    return {
      success: true,
      status: resp.status,
      submission_id: respJson ? respJson.submission_id : null,
      server_url: url,
    };
  } catch (err) {
    console.error('parser-sample-submit failed:', err);
    return { success: false, error: err.message || String(err) };
  }
});

ipcMain.handle('view-warrant-external', async (event, filePath) => {
  try {
    console.log('view-warrant-external called with:', filePath);

    // Reject blob: and data: URLs — these are stale references from old data
    if (!filePath || filePath.startsWith('blob:') || filePath.startsWith('data:')) {
      return { success: false, error: 'Invalid file path — file may need to be re-uploaded' };
    }

    // Check file exists on disk
    if (!fs.existsSync(filePath)) {
      return { success: false, error: 'File not found on disk: ' + path.basename(filePath) };
    }

    let viewPath = filePath;
    // If encrypted, decrypt to temp first
    if (security && security.isUnlocked()) {
      const raw = fs.readFileSync(filePath);
      if (security.isEncryptedBuffer(raw)) {
        const decrypted = security.decryptBuffer(raw);
        const tempDir = path.join(app.getPath('temp'), 'viper-warrants');
        fs.mkdirSync(tempDir, { recursive: true });
        viewPath = path.join(tempDir, path.basename(filePath));
        fs.writeFileSync(viewPath, decrypted);
      }
    }

    // Use Windows 'start' command to open in system default viewer
    const { exec } = require('child_process');
    exec(`start "" "${viewPath}"`, (err) => {
      if (err) console.error('exec start failed:', err);
    });
    return { success: true };
  } catch (error) {
    console.error('Failed to open warrant file externally:', error);
    return { success: false, error: error.message };
  }
});

// ====== Canvas Forms (Railway-hosted) ======
// Forms are created on the Intellect Dashboard server (Railway) — accessible from anywhere.
// No local server needed. Officers open the form URL on any device with internet.
// API key is passed from the renderer (licensing.js stores it in localStorage).
const CANVAS_API_BASE = 'https://intellect-unified-dashboard-production.up.railway.app';

async function _canvasApiFetch(apiKey, endpoint, options = {}) {
  if (!apiKey) throw new Error('Not registered — activate your VIPER license first');
  const https = require('https');
  const http_ = require('http');
  const url = new URL(endpoint, CANVAS_API_BASE);
  const transport = url.protocol === 'https:' ? https : http_;

  return new Promise((resolve, reject) => {
    const reqOptions = {
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method: options.method || 'GET',
      headers: {
        'X-API-Key': apiKey,
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    };

    const req = transport.request(reqOptions, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        // The status code is carried on the Error as well as the message.
        // Callers that only read `.message` are unaffected; the ones that
        // must tell "the relay says this is gone" apart from "we could not
        // reach the relay" cannot do that from prose. Getting that
        // distinction wrong deletes a form record — and with it the only
        // copy of the media key outside the officer's phone.
        const fail = (msg) => {
          const err = new Error(msg);
          err.statusCode = res.statusCode;
          reject(err);
        };
        try {
          const data = JSON.parse(body);
          if (res.statusCode >= 400) {
            fail(data.detail || `Server error ${res.statusCode}`);
          } else {
            resolve(data);
          }
        } catch {
          if (res.statusCode >= 400) fail(`Server error ${res.statusCode}`);
          else resolve(body);
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Request timeout')); });
    if (options.body) req.write(JSON.stringify(options.body));
    req.end();
  });
}

/**
 * Same call, but the response is bytes rather than JSON.
 *
 * Attachments come back as application/octet-stream — ciphertext the relay
 * cannot read and we must not let anything in the chain try to decode. The
 * JSON helper above would mangle them into a string, so this collects raw
 * Buffers instead. The timeout is longer because this may be a 20 MB clip
 * over a station's connection, not a small JSON body.
 */
async function _canvasApiFetchBinary(apiKey, endpoint) {
  if (!apiKey) throw new Error('Not registered — activate your VIPER license first');
  const https = require('https');
  const http_ = require('http');
  const url = new URL(endpoint, CANVAS_API_BASE);
  const transport = url.protocol === 'https:' ? https : http_;

  return new Promise((resolve, reject) => {
    const req = transport.request({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      method: 'GET',
      headers: { 'X-API-Key': apiKey }
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (res.statusCode >= 400) {
          let detail = `Server error ${res.statusCode}`;
          try { detail = JSON.parse(buf.toString('utf8')).detail || detail; } catch (_) {}
          reject(new Error(detail));
          return;
        }
        resolve(buf);
      });
    });
    req.on('error', reject);
    req.setTimeout(120000, () => { req.destroy(); reject(new Error('Request timeout')); });
    req.end();
  });
}

// Canvas Form IPC handlers — all calls go to Railway server

// ── Sealed relay entries (Area Canvas + Field Work) ──────────────────────
// Forms created by this build put `t=1` in the URL fragment, and the phone
// then encrypts the whole WRITTEN entry with the form's key before posting
// it: the relay stores {e2e:1, ct:<base64 of 12-byte IV ‖ ciphertext ‖ tag>}
// and never sees notes, names, phones or addresses. Same key, same layout as
// the attachments.
//
// The relay deletes entries the moment they are downloaded, so an entry that
// will not open is NOT dropped: it is kept with its ciphertext and a visible
// note, so nothing an officer filed silently disappears.
//
// The display title and case reference also ride only in the fragment; the
// relay is given a generic title and no case number.
function _relayFormUrl(serverUrl, mediaKey, title, caseRef) {
  let url = String(serverUrl || '') + '#k=' + mediaKey + '&t=1';
  const n = String(title || '').trim().slice(0, 120);
  const c = String(caseRef || '').trim().slice(0, 60);
  if (n) url += '&n=' + encodeURIComponent(n);
  if (c) url += '&c=' + encodeURIComponent(c);
  return url;
}

function _openSealedRelayEntries(list, mediaKey) {
  if (!Array.isArray(list)) return list;
  const nodeCrypto = require('crypto');
  let key = null;
  try {
    const k = Buffer.from(String(mediaKey || ''), 'base64url');
    if (k.length === 32) key = k;
  } catch (_) {}
  return list.map((e) => {
    if (!e || e.e2e !== 1 || typeof e.ct !== 'string') return e;
    const envelope = { id: e.id, submittedAt: e.submittedAt, media: Array.isArray(e.media) ? e.media : [] };
    try {
      if (!key) throw new Error('no key');
      const buf = Buffer.from(e.ct, 'base64');
      if (buf.length < 12 + 16) throw new Error('short');
      const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(buf.length - 16));
      const plain = Buffer.concat([decipher.update(buf.subarray(12, buf.length - 16)), decipher.final()]);
      const data = JSON.parse(plain.toString('utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('shape');
      const names = (data._mediaNames && typeof data._mediaNames === 'object') ? data._mediaNames : {};
      delete data._mediaNames;
      delete data.e2e; delete data.ct;
      envelope.media = envelope.media.map((m) => (m && !m.fileName && typeof names[m.label] === 'string')
        ? Object.assign({}, m, { fileName: names[m.label] }) : m);
      return Object.assign(data, envelope);
    } catch (err) {
      return Object.assign({
        notes: '[VIPER could not decrypt this entry. It has been kept in encrypted form; the form key on this computer may not match the link that was used.]',
        e2eError: true,
        e2eCipher: e.ct
      }, envelope);
    }
  });
}

ipcMain.handle('canvas-form-create', async (event, { apiKey, title, caseRef, fields }) => {
  const result = await _canvasApiFetch(apiKey, '/api/canvas/forms', {
    method: 'POST',
    body: {
      // Generic on purpose — the real title and case number go in the
      // fragment (see _relayFormUrl) and never reach the relay.
      title: 'Area Canvas',
      case_ref: '',
      fields: fields || ['address']
    }
  });

  // The media key for this form. Photos and clips the officer captures are
  // encrypted on their phone with this key before they are uploaded, so the
  // relay stores ciphertext it has no means of reading.
  //
  // It rides in the URL FRAGMENT. Browsers never put a fragment in an HTTP
  // request, so scanning the QR hands the key to the phone without ever
  // sending it to the server. That is the whole basis of the claim we make
  // to an agency about this feature, and it is why the key must not be
  // appended as a query string.
  const mediaKey = require('crypto').randomBytes(32).toString('base64url');
  const formUrl = _relayFormUrl(result.form_url, mediaKey, title, caseRef);

  // Generate QR code for the form URL
  const QRCode = require('qrcode');
  const qrDataUrl = await QRCode.toDataURL(formUrl, {
    width: 300, margin: 2,
    color: { dark: '#22d3ee', light: '#0f1117' }
  });

  return {
    formId: result.form_id,
    formUrl,
    qrDataUrl,
    mediaKey,
    expiresAt: result.expires_at
  };
});

// Pull one encrypted attachment down, decrypt it, write it into the case
// folder, and tell the relay to destroy its copy.
//
// The delete is deliberately not fatal. Once the bytes are on the
// detective's disk the import has succeeded; a failed delete leaves a blob
// the 48-hour TTL sweep will take anyway, whereas reporting failure here
// would make the officer re-import a photo they already have.
ipcMain.handle('canvas-fetch-media', async (_e, payload) => {
  const p = payload || {};
  try {
    const caseNumber = _safeCaseNumber(p.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const rawName = _sanitizeAttachmentName(p.fileName);
    if (!rawName) return { success: false, error: 'Invalid file name' };
    const mediaId = parseInt(p.mediaId, 10);
    if (!Number.isFinite(mediaId) || mediaId <= 0) return { success: false, error: 'Invalid media id' };

    const nodeCrypto = require('crypto');
    let key;
    try {
      key = Buffer.from(String(p.mediaKey || ''), 'base64url');
    } catch (_) {
      key = Buffer.alloc(0);
    }
    if (key.length !== 32) {
      return { success: false, error: 'This form has no usable media key — the attachment cannot be decrypted.' };
    }

    const cipher = await _canvasApiFetchBinary(p.apiKey, `/api/canvas/media/${mediaId}`);
    // 12-byte IV, then AES-GCM ciphertext with its 16-byte tag appended —
    // exactly what SubtleCrypto's encrypt() produces on the phone.
    if (!cipher || cipher.length < 12 + 16 + 1) {
      return { success: false, error: 'Attachment came back empty or truncated.' };
    }
    const iv = cipher.subarray(0, 12);
    const tag = cipher.subarray(cipher.length - 16);
    const body = cipher.subarray(12, cipher.length - 16);
    let plain;
    try {
      const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(body), decipher.final()]);
    } catch (err) {
      // GCM authenticates as well as decrypts, so this means the bytes were
      // altered in transit or the key does not belong to this form. Either
      // way the file is not evidence and must not be written.
      return { success: false, error: 'Attachment failed its integrity check and was not saved.' };
    }

    const written = _writeCanvasMediaFile(caseNumber, rawName, plain);

    let purged = true;
    try {
      await _canvasApiFetch(p.apiKey, `/api/canvas/media/${mediaId}`, { method: 'DELETE' });
    } catch (err) {
      purged = false;
      console.warn('canvas-fetch-media: server copy not purged:', err.message);
    }

    return { success: true, fileName: written.fileName, size: written.size, purged };
  } catch (err) {
    console.error('canvas-fetch-media failed:', err);
    return { success: false, error: err.message };
  }
});

ipcMain.handle('canvas-form-get-info', async (event, { apiKey, formId }) => {
  return await _canvasApiFetch(apiKey, `/api/canvas/${formId}/info`);
});

ipcMain.handle('canvas-form-download', async (event, { apiKey, formId, mediaKey }) => {
  // Download results AND delete them from server; open sealed entries here.
  const result = await _canvasApiFetch(apiKey, `/api/canvas/${formId}/results`);
  if (result && Array.isArray(result.submissions)) {
    result.submissions = _openSealedRelayEntries(result.submissions, mediaKey);
  }
  return result;
});

ipcMain.handle('canvas-form-delete', async (event, { apiKey, formId }) => {
  return await _canvasApiFetch(apiKey, `/api/canvas/${formId}`, { method: 'DELETE' });
});

// ====== Field Work Forms (Railway-hosted) ======
// Same relay, same host, same API key. The transport helpers above are not
// canvas-specific — they only know how to talk to the dashboard — so they
// are aliased here rather than renamed, which would mean touching every
// shipped canvass call site for no behavioural gain.
const _relayApiFetch = _canvasApiFetch;
const _relayApiFetchBinary = _canvasApiFetchBinary;

/**
 * Create a Field Work form.
 *
 * The difference from canvass is the payload. Area Canvas sends a list of
 * field NAMES and hopes the server recognises them; Field Work sends the
 * complete descriptor for every box — key, label, type, placeholder, hint,
 * required — and the relay renders whatever it is handed, generically, by
 * type. The server keeps no field list of its own, so adding a field to
 * modules/field-work/field-work-schema.js ships with the desktop app and
 * needs no deploy on the other side.
 */
ipcMain.handle('fieldwork-form-create', async (_e, params) => {
  const p = params || {};
  const result = await _relayApiFetch(p.apiKey, '/api/fieldwork/forms', {
    method: 'POST',
    body: {
      // Generic on purpose: the preset name only. The officer's title and
      // the case number go in the fragment and never reach the relay.
      title: p.presetLabel || 'Field Work',
      case_ref: '',
      preset: p.preset || 'custom',
      preset_label: p.presetLabel || '',
      fields: Array.isArray(p.fields) ? p.fields : [],
      captures: Array.isArray(p.captures) ? p.captures : []
    }
  });

  // The media key for this form. Photos, clips, recordings and documents the
  // investigator captures are encrypted on their phone with this key before
  // they are uploaded, so the relay stores ciphertext it has no means of
  // reading.
  //
  // It rides in the URL FRAGMENT. Browsers never put a fragment in an HTTP
  // request, so scanning the QR hands the key to the phone without ever
  // sending it to the server. That is the whole basis of the claim we make
  // to an agency about this feature, and it is why the key must not be
  // appended as a query string.
  const mediaKey = require('crypto').randomBytes(32).toString('base64url');
  const formUrl = _relayFormUrl(result.form_url, mediaKey, p.title, p.caseRef);

  const QRCode = require('qrcode');
  const qrDataUrl = await QRCode.toDataURL(formUrl, {
    width: 300, margin: 2,
    color: { dark: '#22d3ee', light: '#0f1117' }
  });

  return {
    formId: result.form_id,
    formUrl,
    qrDataUrl,
    mediaKey,
    expiresAt: result.expires_at,
    // What the server actually accepted. It clamps any capture spec that
    // asks for more than it will carry, so the desktop must show these
    // numbers rather than the ones it asked for — otherwise the officer is
    // promised a slot that does not exist.
    captures: result.captures || []
  };
});

/**
 * How many entries are waiting on the relay for this form.
 *
 * Returns a result object rather than throwing, because the renderer uses
 * the answer to decide whether to DELETE its local form record — and that
 * record holds the only copy of the AES key outside the officer's phone.
 * A laptop with no signal in a car must read as "ask again later", not as
 * "this form is gone"; `gone` is set only when the relay itself says the
 * form no longer exists.
 */
ipcMain.handle('fieldwork-form-get-info', async (_e, { apiKey, formId }) => {
  try {
    const info = await _relayApiFetch(apiKey, `/api/fieldwork/${formId}/info`);
    return Object.assign({ success: true, gone: false }, info);
  } catch (err) {
    const status = err && err.statusCode;
    return {
      success: false,
      gone: status === 404 || status === 410,
      error: String((err && err.message) || err)
    };
  }
});

ipcMain.handle('fieldwork-form-download', async (_e, { apiKey, formId, mediaKey }) => {
  // Fetching the results DELETES the entry rows on the server in the same
  // request. The attachments deliberately survive that delete — see
  // fieldwork-fetch-media below — so they can still be pulled down after
  // the entries that referenced them are gone. Sealed entries open here.
  const result = await _relayApiFetch(apiKey, `/api/fieldwork/${formId}/results`);
  if (result && Array.isArray(result.entries)) {
    result.entries = _openSealedRelayEntries(result.entries, mediaKey);
  }
  return result;
});

ipcMain.handle('fieldwork-form-delete', async (_e, { apiKey, formId }) => {
  return await _relayApiFetch(apiKey, `/api/fieldwork/${formId}`, { method: 'DELETE' });
});

// Pull one encrypted attachment down, decrypt it, write it into the case
// folder, and tell the relay to destroy its copy.
//
// The delete is deliberately not fatal. Once the bytes are on the
// investigator's disk the import has succeeded; a failed delete leaves a
// blob the 48-hour TTL sweep will take anyway, whereas reporting failure
// here would make them re-import a file they already have.
ipcMain.handle('fieldwork-fetch-media', async (_e, payload) => {
  const p = payload || {};
  try {
    const caseNumber = _safeCaseNumber(p.caseNumber);
    if (!caseNumber) return { success: false, error: 'Invalid case number' };
    const rawName = _sanitizeAttachmentName(p.fileName);
    if (!rawName) return { success: false, error: 'Invalid file name' };
    const mediaId = parseInt(p.mediaId, 10);
    if (!Number.isFinite(mediaId) || mediaId <= 0) return { success: false, error: 'Invalid media id' };

    const nodeCrypto = require('crypto');
    let key;
    try {
      key = Buffer.from(String(p.mediaKey || ''), 'base64url');
    } catch (_) {
      key = Buffer.alloc(0);
    }
    if (key.length !== 32) {
      return { success: false, error: 'This form has no usable media key — the attachment cannot be decrypted.' };
    }

    const cipher = await _relayApiFetchBinary(p.apiKey, `/api/fieldwork/media/${mediaId}`);
    // 12-byte IV, then AES-GCM ciphertext with its 16-byte tag appended —
    // exactly what SubtleCrypto's encrypt() produces on the phone.
    if (!cipher || cipher.length < 12 + 16 + 1) {
      return { success: false, error: 'Attachment came back empty or truncated.' };
    }
    const iv = cipher.subarray(0, 12);
    const tag = cipher.subarray(cipher.length - 16);
    const body = cipher.subarray(12, cipher.length - 16);
    let plain;
    try {
      const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      plain = Buffer.concat([decipher.update(body), decipher.final()]);
    } catch (err) {
      // GCM authenticates as well as decrypts, so this means the bytes were
      // altered in transit or the key does not belong to this form. Either
      // way the file is not evidence and must not be written.
      return { success: false, error: 'Attachment failed its integrity check and was not saved.' };
    }

    const written = _writeFieldWorkMediaFile(caseNumber, rawName, plain);

    let purged = true;
    try {
      await _relayApiFetch(p.apiKey, `/api/fieldwork/media/${mediaId}`, { method: 'DELETE' });
    } catch (err) {
      purged = false;
      console.warn('fieldwork-fetch-media: server copy not purged:', err.message);
    }

    return { success: true, fileName: written.fileName, size: written.size, purged };
  } catch (err) {
    console.error('fieldwork-fetch-media failed:', err);
    return { success: false, error: err.message };
  }
});

// ====== Cellebrite Report Integration ======
ipcMain.handle('select-cellebrite-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Cellebrite Report Folder',
    properties: ['openDirectory']
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('scan-cellebrite-folder', async (event, folderPath) => {
  try {
    // Recursively search for CellebriteReader.exe (max 4 levels deep)
    let readerExePath = null;
    let ufdxPath = null;
    let ufdPath = null;
    let ufdrPath = null;
    let summaryPdfPath = null;

    const scanDir = (dir, depth) => {
      if (depth > 4) return;
      let items;
      try { items = fs.readdirSync(dir); } catch { return; }
      for (const item of items) {
        const full = path.join(dir, item);
        let stat;
        try { stat = fs.statSync(full); } catch { continue; }
        const lower = item.toLowerCase();
        if (stat.isFile()) {
          if (lower === 'cellebritereader.exe') readerExePath = full;
          if (lower.endsWith('.ufdx')) ufdxPath = full;
          if (lower.endsWith('.ufd')) ufdPath = full;
          if (lower.endsWith('.ufdr')) ufdrPath = full;
          if (lower === 'summaryreport.pdf') summaryPdfPath = full;
        } else if (stat.isDirectory()) {
          scanDir(full, depth + 1);
        }
      }
    };
    scanDir(folderPath, 0);

    if (!readerExePath) {
      return { success: false, error: 'CellebriteReader.exe not found in the selected folder. Make sure you selected the correct Cellebrite report folder.' };
    }

    // Parse metadata from .ufdx (XML)
    let caseInfo = {};
    let deviceInfo = {};
    if (ufdxPath) {
      try {
        const xml = fs.readFileSync(ufdxPath, 'utf8');
        // Parse DeviceInfo attributes
        const devMatch = xml.match(/<DeviceInfo\s+([^>]+)\/>/);
        if (devMatch) {
          const attrs = devMatch[1];
          const getAttr = (name) => { const m = attrs.match(new RegExp(name + '="([^"]*)"')); return m ? m[1] : ''; };
          deviceInfo.vendor = getAttr('Vendor');
          deviceInfo.familyName = getAttr('FamilyName');
        }
        // Parse CrimeCase fields
        const fieldsRegex = /<Fields\s+Caption="([^"]*)"\s+Value="([^"]*)"\s*\/>/g;
        let fm;
        while ((fm = fieldsRegex.exec(xml)) !== null) {
          const key = fm[1].replace(/\s+/g, '').toLowerCase();
          if (key.includes('caseidentifier')) caseInfo.caseIdentifier = fm[2];
          if (key.includes('examinername')) caseInfo.examinerName = fm[2];
          if (key.includes('devicename') || key.includes('evidencenumber')) caseInfo.deviceName = fm[2];
          if (key.includes('crimetype')) caseInfo.crimeType = fm[2];
          if (key.includes('department')) caseInfo.department = fm[2];
          if (key.includes('location')) caseInfo.location = fm[2];
        }
      } catch (e) { console.error('Error parsing .ufdx:', e); }
    }

    // Parse metadata from .ufd (INI-style)
    if (ufdPath) {
      try {
        const ini = fs.readFileSync(ufdPath, 'utf8');
        const getVal = (key) => { const m = ini.match(new RegExp('^' + key + '=(.*)$', 'm')); return m ? m[1].trim() : ''; };
        deviceInfo.chipset = getVal('Chipset');
        deviceInfo.model = getVal('Model');
        deviceInfo.os = getVal('OS');
        deviceInfo.securityPatch = getVal('SecurityPatchLevel');
        if (!deviceInfo.vendor) deviceInfo.vendor = getVal('Vendor');
        deviceInfo.version = getVal('Version');
      } catch (e) { console.error('Error parsing .ufd:', e); }
    }

    // Get .ufdr file size if present
    let ufdrSize = 0;
    if (ufdrPath) {
      try { ufdrSize = fs.statSync(ufdrPath).size; } catch {}
    }

    return {
      success: true,
      readerExePath,
      ufdrPath,
      ufdxPath,
      ufdPath,
      summaryPdfPath,
      ufdrSize,
      deviceInfo,
      caseInfo,
      folderPath
    };
  } catch (error) {
    console.error('Error scanning Cellebrite folder:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('launch-cellebrite-reader', async (event, exePath) => {
  try {
    if (!fs.existsSync(exePath)) {
      return { success: false, error: 'CellebriteReader.exe not found at: ' + exePath };
    }

    const { spawn } = require('child_process');
    const child = spawn(exePath, [], {
      detached: true,
      stdio: 'ignore',
      cwd: path.dirname(exePath)
    });
    child.unref();
    return { success: true };
  } catch (error) {
    console.error('Failed to launch Cellebrite Reader:', error);
    return { success: false, error: error.message };
  }
});

// ====== Cellebrite Embedded Viewer (Win32 window reparenting) ======
let _cellebriteChild = null;
let _cellebriteHwnd = null;  // stored as integer (intptr)
let _cellebriteWatcher = null; // interval that re-reparents new windows
let _cellebriteParentHwnd = null;
let _cellebriteBounds = null;
let _cellebriteScale = 1;
let _win32 = null;

function loadWin32() {
  if (_win32) return _win32;
  try {
    const koffi = require('koffi');
    const u32 = koffi.load('user32.dll');
    // Use intptr for all HWND params — Electron's getNativeWindowHandle() gives a Buffer
    // that we read as integer. koffi void* won't accept raw integers.
    const WNDENUMPROC = koffi.proto('int __stdcall wndenumproc(intptr hwnd, intptr param)');
    _win32 = {
      koffi,
      WNDENUMPROC,
      SetParent: u32.func('intptr __stdcall SetParent(intptr child, intptr parent)'),
      MoveWindow: u32.func('int __stdcall MoveWindow(intptr hWnd, int x, int y, int w, int h, int repaint)'),
      ShowWindow: u32.func('int __stdcall ShowWindow(intptr hWnd, int cmd)'),
      GetWindowLongPtrW: u32.func('intptr __stdcall GetWindowLongPtrW(intptr hWnd, int idx)'),
      SetWindowLongPtrW: u32.func('intptr __stdcall SetWindowLongPtrW(intptr hWnd, int idx, intptr val)'),
      SetWindowPos: u32.func('int __stdcall SetWindowPos(intptr hWnd, intptr hWndAfter, int x, int y, int cx, int cy, uint flags)'),
      EnumWindows: u32.func('int __stdcall EnumWindows(wndenumproc *cb, intptr param)'),
      GetWindowThreadProcessId: u32.func('uint __stdcall GetWindowThreadProcessId(intptr hWnd, _Out_ uint *pid)'),
      IsWindowVisible: u32.func('int __stdcall IsWindowVisible(intptr hWnd)'),
      GetWindowTextW: u32.func('int __stdcall GetWindowTextW(intptr hWnd, str16 *lpString, int nMaxCount)'),
      GetWindowTextLengthW: u32.func('int __stdcall GetWindowTextLengthW(intptr hWnd)'),
    };
    return _win32;
  } catch (e) {
    console.error('Win32 embed not available:', e.message);
    return null;
  }
}

function hwndFromBuffer(buf) {
  // Electron getNativeWindowHandle() returns a Buffer containing the HWND
  // Read as integer — pointer-sized (8 bytes on x64, 4 on x86)
  if (buf.length >= 8) return Number(buf.readBigInt64LE(0));
  return buf.readInt32LE(0);
}

function findHwndByPid(targetPid) {
  const w = loadWin32();
  if (!w) return null;
  let found = null;
  const cb = w.koffi.register((hwnd, _) => {
    const pidBuf = [0];
    w.GetWindowThreadProcessId(hwnd, pidBuf);
    if (pidBuf[0] === targetPid && w.IsWindowVisible(hwnd)) {
      found = hwnd;  // hwnd is already intptr (integer)
      return 0; // stop enumeration
    }
    return 1; // continue
  }, w.koffi.pointer(w.WNDENUMPROC));
  w.EnumWindows(cb, 0);
  w.koffi.unregister(cb);
  return found;
}

// Find ALL visible top-level windows for a given PID
function findAllHwndsByPid(targetPid) {
  const w = loadWin32();
  if (!w) return [];
  const results = [];
  const cb = w.koffi.register((hwnd, _) => {
    const pidBuf = [0];
    w.GetWindowThreadProcessId(hwnd, pidBuf);
    if (pidBuf[0] === targetPid && w.IsWindowVisible(hwnd)) {
      results.push(hwnd);
    }
    return 1; // continue — find all
  }, w.koffi.pointer(w.WNDENUMPROC));
  w.EnumWindows(cb, 0);
  w.koffi.unregister(cb);
  return results;
}

// Reparent a window into the Electron host
function reparentWindow(childHwnd, parentHwnd, bounds, scaleFactor) {
  const w = loadWin32();
  if (!w) return false;

  const GWL_STYLE = -16;
  const GWL_EXSTYLE = -20;
  const WS_CAPTION = 0x00C00000;
  const WS_THICKFRAME = 0x00040000;
  const WS_POPUP = 0x80000000;
  const WS_EX_APPWINDOW = 0x00040000; // remove from taskbar
  const SWP_FRAMECHANGED = 0x0020;
  const SWP_NOZORDER = 0x0004;

  // Strip title bar + thick frame + popup. Do NOT set WS_CHILD — apps like
  // Cellebrite (likely .NET/WPF) fight WS_CHILD and re-detach themselves.
  let style = Number(w.GetWindowLongPtrW(childHwnd, GWL_STYLE));
  style = style & ~WS_CAPTION & ~WS_THICKFRAME & ~WS_POPUP;
  w.SetWindowLongPtrW(childHwnd, GWL_STYLE, style);

  // Remove taskbar entry
  let exStyle = Number(w.GetWindowLongPtrW(childHwnd, GWL_EXSTYLE));
  exStyle = exStyle & ~WS_EX_APPWINDOW;
  w.SetWindowLongPtrW(childHwnd, GWL_EXSTYLE, exStyle);

  // Reparent
  const prev = w.SetParent(childHwnd, parentHwnd);
  console.log('[Cellebrite] SetParent returned:', prev, '(0 = failed) for hwnd:', childHwnd);

  // Apply style changes
  const x = Math.round(bounds.x * scaleFactor);
  const y = Math.round(bounds.y * scaleFactor);
  const width = Math.round(bounds.width * scaleFactor);
  const height = Math.round(bounds.height * scaleFactor);
  w.SetWindowPos(childHwnd, 0, x, y, width, height, SWP_FRAMECHANGED | SWP_NOZORDER);
  w.ShowWindow(childHwnd, 5);
  return prev !== 0;
}

// Find a top-level window by title substring (case-insensitive)
function findWindowByTitle(pattern) {
  const w = loadWin32();
  if (!w) return null;
  let found = null;
  const lowerPattern = pattern.toLowerCase();
  const cb = w.koffi.register((hwnd, _) => {
    if (!w.IsWindowVisible(hwnd)) return 1;
    const len = w.GetWindowTextLengthW(hwnd);
    if (len <= 0) return 1;
    const buf = Buffer.alloc((len + 2) * 2);
    w.GetWindowTextW(hwnd, buf, len + 1);
    const title = buf.toString('utf16le').replace(/\0/g, '');
    if (title.toLowerCase().includes(lowerPattern)) {
      found = { hwnd, title };
      return 0;
    }
    return 1;
  }, w.koffi.pointer(w.WNDENUMPROC));
  w.EnumWindows(cb, 0);
  w.koffi.unregister(cb);
  return found;
}

// Continuous watcher: monitors for escaped Cellebrite windows
// Checks both by PID and by title (in case app spawns child processes)
function startCellebriteWatcher() {
  stopCellebriteWatcher();
  const viperHwnd = _cellebriteParentHwnd;

  _cellebriteWatcher = setInterval(() => {
    if (!_cellebriteChild || !viperHwnd || !_cellebriteBounds) {
      stopCellebriteWatcher();
      return;
    }
    const w = loadWin32();
    if (!w) return;

    // Strategy 1: check by PID for windows that aren't children yet
    const hwnds = findAllHwndsByPid(_cellebriteChild.pid);
    for (const hwnd of hwnds) {
      // Check if already reparented (parent is our window)
      const GWL_STYLE = -16;
      const WS_CHILD = 0x40000000;
      const curStyle = Number(w.GetWindowLongPtrW(hwnd, GWL_STYLE));
      // Check if this window still has a caption (not reparented by us)
      const WS_CAPTION = 0x00C00000;
      if (curStyle & WS_CAPTION) {
        console.log('[Cellebrite] Watcher: reparenting escaped PID window:', hwnd);
        reparentWindow(hwnd, viperHwnd, _cellebriteBounds, _cellebriteScale);
        _cellebriteHwnd = hwnd;
      }
    }

    // Strategy 2: search by title for child-process windows
    const result = findWindowByTitle('Cellebrite');
    if (result && result.hwnd !== viperHwnd) {
      // Verify this window still has a caption (not already reparented)
      const GWL_STYLE = -16;
      const WS_CAPTION = 0x00C00000;
      const curStyle = Number(w.GetWindowLongPtrW(result.hwnd, GWL_STYLE));
      if (curStyle & WS_CAPTION) {
        console.log('[Cellebrite] Watcher: reparenting by title:', result.title, 'hwnd:', result.hwnd);
        reparentWindow(result.hwnd, viperHwnd, _cellebriteBounds, _cellebriteScale);
        _cellebriteHwnd = result.hwnd;
      }
    }
  }, 300); // check every 300ms
}

function stopCellebriteWatcher() {
  if (_cellebriteWatcher) {
    clearInterval(_cellebriteWatcher);
    _cellebriteWatcher = null;
  }
}

ipcMain.handle('cellebrite-launch-embedded', async (event, { exePath, bounds }) => {
  try {
    // Kill existing
    if (_cellebriteChild) {
      try { _cellebriteChild.kill(); } catch {}
      _cellebriteChild = null;
      _cellebriteHwnd = null;
    }

    if (!fs.existsSync(exePath)) {
      return { success: false, error: 'CellebriteReader.exe not found' };
    }

    const w = loadWin32();
    if (!w) {
      return { success: false, error: 'Win32 embedding not available — launching externally' };
    }

    const { spawn } = require('child_process');
    _cellebriteChild = spawn(exePath, [], {
      stdio: 'ignore',
      cwd: path.dirname(exePath)
    });

    _cellebriteChild.on('exit', () => {
      stopCellebriteWatcher();
      _cellebriteChild = null;
      _cellebriteHwnd = null;
      _cellebriteParentHwnd = null;
      _cellebriteBounds = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('cellebrite-embed-closed');
      }
    });

    // Convert Electron's Buffer HWND to integer for koffi intptr params
    const parentHwndBuf = mainWindow.getNativeWindowHandle();
    _cellebriteParentHwnd = hwndFromBuffer(parentHwndBuf);
    _cellebriteScale = require('electron').screen.getPrimaryDisplay().scaleFactor;
    _cellebriteBounds = bounds;
    console.log('[Cellebrite] Parent HWND:', _cellebriteParentHwnd, 'Scale:', _cellebriteScale, 'PID:', _cellebriteChild.pid);

    return new Promise((resolve) => {
      let attempts = 0;
      const poll = setInterval(() => {
        attempts++;
        if (attempts > 60) {
          clearInterval(poll);
          console.log('[Cellebrite] Window not found after 30s');
          resolve({ success: false, error: 'Cellebrite Reader window did not appear within 30s' });
          return;
        }
        if (!_cellebriteChild) {
          clearInterval(poll);
          resolve({ success: false, error: 'Cellebrite Reader exited unexpectedly' });
          return;
        }

        const childHwnd = findHwndByPid(_cellebriteChild.pid);
        if (!childHwnd) return;
        clearInterval(poll);
        _cellebriteHwnd = childHwnd;
        console.log('[Cellebrite] Found initial window:', childHwnd, 'at attempt', attempts);

        // Reparent the first window
        reparentWindow(childHwnd, _cellebriteParentHwnd, _cellebriteBounds, _cellebriteScale);

        // Start continuous watcher to catch when the app replaces its window
        startCellebriteWatcher();

        resolve({ success: true });
      }, 500);
    });
  } catch (error) {
    console.error('Cellebrite embed failed:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.on('cellebrite-set-bounds', (event, bounds) => {
  _cellebriteBounds = bounds; // update for watcher
  if (!_cellebriteHwnd) return;
  const w = loadWin32();
  if (!w) return;
  const sf = _cellebriteScale || require('electron').screen.getPrimaryDisplay().scaleFactor;
  w.MoveWindow(_cellebriteHwnd,
    Math.round(bounds.x * sf),
    Math.round(bounds.y * sf),
    Math.round(bounds.width * sf),
    Math.round(bounds.height * sf), 1);
});

ipcMain.on('cellebrite-set-visible', (event, visible) => {
  if (!_cellebriteHwnd) return;
  const w = loadWin32();
  if (!w) return;
  w.ShowWindow(_cellebriteHwnd, visible ? 5 : 0);
});

ipcMain.handle('cellebrite-close', async () => {
  stopCellebriteWatcher();
  if (_cellebriteChild) {
    try { _cellebriteChild.kill(); } catch {}
    _cellebriteChild = null;
  }
  _cellebriteHwnd = null;
  _cellebriteParentHwnd = null;
  _cellebriteBounds = null;
  return { success: true };
});

ipcMain.handle('copy-cellebrite-folder', async (event, { sourcePath, caseNumber, evidenceTag, jobId }) => {
  try {
    // Uses the real case-data root. This used to re-declare casesDir as
    // userData/cases, so on a portable install or a moved case folder the
    // copy landed somewhere the DA export never looks.
    const destDir = path.join(casesDir, caseNumber, 'Evidence', _evidenceFolder(evidenceTag));
    fs.mkdirSync(destDir, { recursive: true });

    // Enumerate asynchronously (a report folder can hold 100k+ files) and
    // stream every file; progress is throttled and cancellable by jobId.
    const listed = await _listEvidenceFolder(sourcePath, event);
    const allFiles = listed.files.map(f => ({ src: f.path, rel: f.relativePath, size: f.size }));

    const totalSize = allFiles.reduce((s, f) => s + f.size, 0);
    await _evidenceCopy.ensureSpace(destDir, totalSize);
    let copiedSize = 0;
    const fileRecords = [];
    let readerExePath = null;
    let ufdrPath = null;
    const send = _evidenceCopy.progressSender(event, 'cellebrite-copy-progress', { jobId: jobId == null ? null : String(jobId) });

    try {
      for (let i = 0; i < allFiles.length; i++) {
        const file = allFiles[i];
        const destFile = path.join(destDir, file.rel);
        const ac = _evidenceCopy.beginJob(jobId);
        const before = copiedSize;
        try {
          await _evidenceCopy.streamCopy(file.src, destFile, {
            signal: ac.signal,
            onProgress: (done) => {
              copiedSize = before + done;
              send({ percent: totalSize ? Math.floor((copiedSize / totalSize) * 100) : 100, copiedSize, totalSize, currentFile: file.rel, filesDone: i, fileCount: allFiles.length });
            },
          });
        } finally {
          _evidenceCopy.endJob(jobId);
        }
        copiedSize = before + file.size;
        send({ percent: totalSize ? Math.floor((copiedSize / totalSize) * 100) : 100, copiedSize, totalSize, currentFile: file.rel, filesDone: i + 1, fileCount: allFiles.length }, i === allFiles.length - 1);

        fileRecords.push({ name: path.basename(file.rel), path: destFile, size: file.size, type: '' });

        const lower = path.basename(file.rel).toLowerCase();
        if (lower === 'cellebritereader.exe') readerExePath = destFile;
        if (lower.endsWith('.ufdr')) ufdrPath = destFile;
      }
    } catch (e) {
      // Nothing is filed on failure — remove what this call copied.
      for (const r of fileRecords) { try { await fs.promises.unlink(r.path); } catch (_) {} }
      throw e;
    }

    return {
      success: true,
      fileCount: fileRecords.length,
      totalSize,
      files: fileRecords,
      readerExePath,
      ufdrPath
    };
  } catch (error) {
    const cancelled = /^COPY_CANCELLED:/.test(String(error && error.message));
    if (!cancelled) console.error('Copy Cellebrite folder failed:', error);
    return { success: false, cancelled, error: error.message };
  }
});

// --- Oversight file import (.oversight is a ZIP) ---
ipcMain.handle('select-oversight-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import Oversight File',
    filters: [{ name: 'Oversight Files', extensions: ['oversight'] }],
    properties: ['openFile']
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('import-oversight-file', async (event, data) => {
  const { filePath, caseNumber } = data;
  const AdmZip = require('adm-zip');
  try {
    const zip = new AdmZip(filePath);
    const entries = zip.getEntries();

    // Read all JSON data files
    const readJson = (name) => {
      const entry = entries.find(e => e.entryName === name);
      return entry ? JSON.parse(entry.getData().toString('utf8')) : [];
    };

    const manifest = (() => {
      const e = entries.find(e => e.entryName === 'manifest.json');
      return e ? JSON.parse(e.getData().toString('utf8')) : {};
    })();

    const offenders = readJson('data/offenders.json');
    const vehicles = readJson('data/vehicles.json');
    const convictions = readJson('data/convictions.json');
    const supervision = readJson('data/supervision.json');
    const registrationEvents = readJson('data/registration_events.json');
    const complianceChecks = readJson('data/compliance_checks.json');
    const officerNotes = readJson('data/officer_notes.json');
    const drugTests = readJson('data/drug_tests.json');
    const polygraphTests = readJson('data/polygraph_tests.json');

    // Save embedded files to disk under cases/{caseNumber}/Oversight/
    const oversightDir = path.join(casesDir, caseNumber, 'Oversight');
    fs.mkdirSync(oversightDir, { recursive: true });

    // Read file_map.json which contains base64-encoded file data
    const fileMapEntry = entries.find(e => e.entryName === 'files/file_map.json');
    const fileMap = fileMapEntry ? JSON.parse(fileMapEntry.getData().toString('utf8')) : [];

    // Map of original @files/ paths to saved disk paths
    const savedFiles = {};

    // Save files from the ZIP (actual binary entries under files/)
    const fileDirs = ['profile_photos', 'residence_photos', 'vehicle_photos', 'documents'];
    for (const dir of fileDirs) {
      const dirPath = path.join(oversightDir, dir);
      fs.mkdirSync(dirPath, { recursive: true });
    }

    for (const entry of entries) {
      if (entry.isDirectory) continue;
      if (!entry.entryName.startsWith('files/')) continue;
      if (entry.entryName === 'files/file_map.json') continue;

      const relativeName = entry.entryName.replace('files/', '');
      const destPath = path.join(oversightDir, relativeName);
      const destDir = path.dirname(destPath);
      fs.mkdirSync(destDir, { recursive: true });

      let buffer = entry.getData();
      if (security && security.isEnabled() && security.isUnlocked()) {
        fs.writeFileSync(destPath, security.encryptBuffer(buffer));
      } else {
        fs.writeFileSync(destPath, buffer);
      }

      savedFiles[`@files/${relativeName}`] = destPath;
    }

    // Also handle file_map entries (base64 data for files referenced as data: URIs)
    for (const item of fileMap) {
      if (item.original_path && item.original_path.startsWith('data:') && item.zip_path) {
        const relativeName = item.zip_path.replace('files/', '');
        const destPath = path.join(oversightDir, relativeName);
        // Already saved above from ZIP binary entries, just map the reference
        savedFiles[item.original_path] = destPath;
        savedFiles[`@files/${relativeName}`] = destPath;
      }
    }

    console.log(`Oversight imported: ${offenders.length} offenders, ${Object.keys(savedFiles).length} files saved to ${oversightDir}`);

    return {
      manifest,
      offenders,
      vehicles,
      convictions,
      supervision,
      registrationEvents,
      complianceChecks,
      officerNotes,
      drugTests,
      polygraphTests,
      savedFiles,
      oversightDir
    };
  } catch (error) {
    console.error('Failed to import oversight file:', error);
    throw error;
  }
});

ipcMain.handle('read-oversight-file', async (event, filePath) => {
  try {
    const raw = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(raw)) {
      const decrypted = security.decryptBuffer(raw);
      return Array.from(new Uint8Array(decrypted));
    }
    return Array.from(new Uint8Array(raw));
  } catch (error) {
    console.error('Failed to read oversight file:', error);
    throw error;
  }
});

// IPC Handlers for Aperture Integration
ipcMain.handle('launch-aperture', async (event, caseData) => {
  const aperturePath = 'C:\\Users\\JUSTI\\Downloads\\Aperture.exe';
  
  // Check if Aperture exists
  if (!fs.existsSync(aperturePath)) {
    console.error('Aperture not found at:', aperturePath);
    return { success: false, error: 'Aperture.exe not found' };
  }

  try {
    // Launch Aperture with case information as command line arguments
    apertureProcess = spawn(aperturePath, [
      `--case-id=${caseData.caseId}`,
      `--case-number=${caseData.caseNumber}`,
      `--case-title=${caseData.caseTitle}`
    ], {
      detached: true,
      stdio: 'ignore'
    });

    apertureProcess.unref();

    console.log('Aperture launched successfully');
    return { success: true };
  } catch (error) {
    console.error('Failed to launch Aperture:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('open-file', async (event, filePath) => {
  try {
    // If file is encrypted, decrypt to temp and open the temp copy
    // Skip encryption check for files > 500MB (too large to read into memory)
    if (security && security.isUnlocked() && fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      if (stat.size < 500 * 1024 * 1024) {
        const raw = fs.readFileSync(filePath);
        if (security.isEncryptedBuffer(raw)) {
          const decrypted = security.decryptBuffer(raw);
          const tempDir = path.join(app.getPath('temp'), 'viper-view');
          fs.mkdirSync(tempDir, { recursive: true });
          const tempPath = path.join(tempDir, path.basename(filePath));
          fs.writeFileSync(tempPath, decrypted);
          await shell.openPath(tempPath);
          return { success: true };
        }
      }
    }
    await shell.openPath(filePath);
    return { success: true };
  } catch (error) {
    console.error('Failed to open file:', error);
    return { success: false, error: error.message };
  }
});

// Aperture Native Integration IPC Handlers
const ApertureParser = require('./modules/aperture/aperture-parser.js');
const ApertureData = require('./modules/aperture/aperture-data.js');
const apertureData = new ApertureData(casesDir);

// Keep a copy of an imported mailbox / e-mail in cases/<n>/Email Sources/
// (case-source-store rules). A file picked from this case's own Evidence is
// already with the case and is not copied twice. The source then reads the
// kept copy for Source Validation (`sourcePath`; `filePath` stays the
// import's identity). Never fails the import.
async function _apertureKeepOriginal(data, filePath) {
  const caseNumber = data && data.caseNumber;
  if (!caseNumber) return { fields: {}, error: null };
  try {
    const r = await _caseSourceStore.keep({ caseNumber: String(caseNumber), kind: 'emailSources', sourcePath: filePath, ifInCase: 'skip' });
    if (!r || !r.success) return { fields: {}, error: (r && r.error) || 'The file could not be copied' };
    if (r.inCase) return { fields: {}, error: null, inCase: true };
    return {
      fields: {
        sourcePath: r.path,
        sourceFile: { kind: 'emailSources', fileName: r.fileName, size: r.size, sha256: r.sha256,
          encrypted: !!r.encrypted, reused: !!r.reused, savedAt: new Date().toISOString() }
      },
      error: null
    };
  } catch (e) {
    return { fields: {}, error: (e && e.message) || String(e) };
  }
}
ipcMain.handle('aperture-load-emails', async (event, caseId) => {
  try {
    const emails = apertureData.loadEmails(String(caseId));
    return { success: true, emails };
  } catch (error) {
    console.error('Failed to load emails:', error);
    return { success: false, error: error.message, emails: [] };
  }
});

ipcMain.handle('aperture-load-sources', async (event, caseId) => {
  try {
    const sources = apertureData.loadSources(String(caseId));
    return { success: true, sources };
  } catch (error) {
    console.error('Failed to load sources:', error);
    return { success: false, error: error.message, sources: [] };
  }
});

ipcMain.handle('aperture-import-mbox', async (event, data) => {
  try {
    const { caseId, filePath, sourceName, fileName } = data;
    
    console.log('Importing mbox:', filePath);
    
    // Fingerprint the original alongside the parse (Source Validation).
    const fingerprintP = _sourceFingerprint({ path: filePath });
    // Parse the mbox file
    const emails = await ApertureParser.parseMbox(filePath);
    
    console.log(`Parsed ${emails.length} emails`);
    
    // Add source
    const kept = await _apertureKeepOriginal(data, filePath);
    const source = apertureData.addSource(caseId, Object.assign({
      name: sourceName,
      fileName: fileName,
      filePath: filePath,
      fileType: 'mbox',
      emailCount: emails.length,
      sourceIntegrity: await fingerprintP
    }, kept.fields));
    
    // Add emails
    const addedEmails = apertureData.addEmails(caseId, source.id, emails);
    
    return { 
      success: true, 
      emailCount: emails.length,
      sourceId: source.id,
      sourceFile: kept.fields.sourceFile || null,
      sourceKeepError: kept.error || null
    };
  } catch (error) {
    console.error('Failed to import mbox:', error);
    return { success: false, error: error.message };
  }
});

// Source Validation: the examiner pointed VIPER at a moved copy of the original.
ipcMain.handle('aperture-set-source-path', async (event, data) => {
  try {
    const { caseId, sourceId, sourcePath } = data || {};
    const src = apertureData.setSourcePath(String(caseId), sourceId, sourcePath);
    return { success: true, source: src };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('aperture-update-email', async (event, data) => {
  try {
    const { caseId, emailId, updates } = data;
    const updatedEmail = apertureData.updateEmail(caseId, emailId, updates);
    return { success: true, email: updatedEmail };
  } catch (error) {
    console.error('Failed to update email:', error);
    return { success: false, error: error.message };
  }
});

// --- Aperture: Import a single .eml/.emlx/.msg file ---
ipcMain.handle('aperture-import-email-file', async (event, data) => {
  try {
    const { caseId, filePath, sourceName, fileName } = data;
    const ext = path.extname(filePath).toLowerCase();
    // Fingerprint the original alongside the parse (Source Validation).
    const fingerprintP = _sourceFingerprint({ path: filePath });

    let emails;
    if (ext === '.mbox') {
      emails = await ApertureParser.parseMbox(filePath);
    } else {
      // .eml, .emlx, .msg → single email
      const email = await ApertureParser.parseEml(filePath);
      emails = [email];
    }

    const kept = await _apertureKeepOriginal(data, filePath);
    const source = apertureData.addSource(caseId, Object.assign({
      name: sourceName,
      fileName: fileName,
      filePath: filePath,
      fileType: ext.replace('.', ''),
      emailCount: emails.length,
      sourceIntegrity: await fingerprintP
    }, kept.fields));

    apertureData.addEmails(caseId, source.id, emails);

    return { success: true, emailCount: emails.length, sourceId: source.id,
      sourceFile: kept.fields.sourceFile || null, sourceKeepError: kept.error || null };
  } catch (error) {
    console.error('Failed to import email file:', error);
    return { success: false, error: error.message };
  }
});

// --- Aperture: Scan evidence for email files ---
ipcMain.handle('aperture-scan-evidence', async (event, data) => {
  try {
    const { caseNumber, caseId } = data;
    const files = apertureData.scanEvidenceForEmailFiles(String(caseNumber));
    const imported = apertureData.getImportedFilePaths(String(caseId));

    // Mark which files are already imported
    const results = files.map(f => ({
      ...f,
      alreadyImported: imported.includes(f.path)
    }));

    return { success: true, files: results };
  } catch (error) {
    console.error('Failed to scan evidence:', error);
    return { success: false, error: error.message, files: [] };
  }
});

// --- Aperture: Notes CRUD ---
ipcMain.handle('aperture-get-notes', async (event, data) => {
  try {
    const notes = apertureData.getNotes(data.caseId, data.emailId);
    return { success: true, notes };
  } catch (error) {
    return { success: false, error: error.message, notes: [] };
  }
});

ipcMain.handle('aperture-add-note', async (event, data) => {
  try {
    const note = apertureData.addNote(data.caseId, data.emailId, data.content);
    return { success: true, note };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

ipcMain.handle('aperture-delete-note', async (event, data) => {
  try {
    apertureData.deleteNote(data.caseId, data.emailId, data.noteId);
    return { success: true };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// --- Aperture: IP Geolocation Lookup ---
ipcMain.handle('aperture-lookup-ip', async (event, data) => {
  try {
    const { net } = require('electron');
    const ipAddress = data.ipAddress;

    // Use ip-api.com (free, no API key needed, 45 req/min)
    const result = await new Promise((resolve, reject) => {
      const request = net.request(`http://ip-api.com/json/${ipAddress}?fields=status,message,country,countryCode,region,regionName,city,zip,lat,lon,timezone,isp,org,as`);
      let body = '';
      request.on('response', (response) => {
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => {
          try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
        });
      });
      request.on('error', reject);
      request.end();
    });

    if (result.status === 'fail') {
      return { success: false, error: result.message || 'IP lookup failed' };
    }

    return {
      success: true,
      geo: {
        ip: ipAddress,
        country: result.country,
        countryCode: result.countryCode,
        region: result.regionName,
        city: result.city,
        zip: result.zip,
        latitude: result.lat,
        longitude: result.lon,
        timezone: result.timezone,
        isp: result.isp,
        org: result.org,
        asn: result.as
      }
    };
  } catch (error) {
    console.error('IP lookup error:', error);
    return { success: false, error: error.message };
  }
});

// --- Aperture: ARIN / RDAP registration lookup (who owns the IP block) ---
ipcMain.handle('aperture-arin-lookup', async (event, data) => {
  try {
    const { net } = require('electron');
    const ipAddress = String(data.ipAddress || '').trim();
    if (!ipAddress) return { success: false, error: 'No IP address provided' };

    // ARIN RDAP. For non-ARIN space, ARIN returns a redirect to the
    // authoritative RIR (RIPE/APNIC/LACNIC/AFRINIC) and net.request follows it.
    const fetchRdap = (url) => new Promise((resolve, reject) => {
      const request = net.request({ method: 'GET', url, redirect: 'follow' });
      request.setHeader('Accept', 'application/rdap+json');
      let body = '';
      request.on('response', (response) => {
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => {
          try { resolve({ status: response.statusCode, json: JSON.parse(body) }); }
          catch (e) { reject(new Error('Invalid RDAP response')); }
        });
      });
      request.on('error', reject);
      request.end();
    });

    const { status, json } = await fetchRdap(`https://rdap.arin.net/registry/ip/${encodeURIComponent(ipAddress)}`);
    if (status && status >= 400) {
      return { success: false, error: `Registry returned HTTP ${status}` };
    }

    // ── Parse RDAP JSON into plain-English fields ──
    const getVcard = (entity) => {
      // vcardArray = ["vcard", [ ["fn",{},"text","Name"], ["adr",{label:"..."},...], ... ]]
      const out = { name: '', org: '', address: '', email: '', kind: '' };
      const arr = entity && entity.vcardArray && entity.vcardArray[1];
      if (!Array.isArray(arr)) return out;
      arr.forEach((f) => {
        if (!Array.isArray(f)) return;
        const key = f[0];
        const params = f[1] || {};
        const val = f[3];
        if (key === 'fn') out.name = Array.isArray(val) ? val.join(' ') : String(val || '');
        else if (key === 'org') out.org = Array.isArray(val) ? val.join(' ') : String(val || '');
        else if (key === 'kind') out.kind = String(val || '');
        else if (key === 'email') out.email = Array.isArray(val) ? val[0] : String(val || '');
        else if (key === 'adr') {
          if (params && params.label) {
            out.address = String(params.label).replace(/\r?\n/g, ', ').replace(/,\s*,/g, ', ').trim();
          } else if (Array.isArray(val)) {
            out.address = val.filter(Boolean).join(', ');
          }
        }
      });
      return out;
    };

    // Walk entities (may be nested) collecting registrant + abuse contacts.
    let registrant = null, abuseEmail = '';
    const walkEntities = (entities) => {
      if (!Array.isArray(entities)) return;
      entities.forEach((ent) => {
        const roles = ent.roles || [];
        const card = getVcard(ent);
        if (!registrant && (roles.includes('registrant') || roles.includes('administrative') || roles.includes('technical'))) {
          if (card.name || card.org) registrant = card;
        }
        if (!abuseEmail && roles.includes('abuse') && card.email) abuseEmail = card.email;
        if (Array.isArray(ent.entities)) walkEntities(ent.entities);
      });
    };
    walkEntities(json.entities);

    // CIDR / range
    let cidr = '';
    if (Array.isArray(json.cidr0_cidrs) && json.cidr0_cidrs.length) {
      cidr = json.cidr0_cidrs.map(c => (c.v4prefix || c.v6prefix) + '/' + c.length).join(', ');
    } else if (json.startAddress && json.endAddress) {
      cidr = `${json.startAddress} – ${json.endAddress}`;
    }

    // Events (registration / last changed)
    let registered = '', updated = '';
    (json.events || []).forEach((ev) => {
      if (ev.eventAction === 'registration') registered = ev.eventDate;
      if (ev.eventAction === 'last changed') updated = ev.eventDate;
    });

    // Registry / source
    let registry = json.port43 || '';
    if (!registry && Array.isArray(json.links)) {
      const self = json.links.find(l => l.rel === 'self');
      if (self && self.href) { try { registry = new URL(self.href).hostname; } catch (_) {} }
    }

    const remarks = (json.remarks || [])
      .map(r => (r.description || []).join(' '))
      .filter(Boolean)
      .join(' · ');

    return {
      success: true,
      arin: {
        ip: ipAddress,
        netName: json.name || '',
        netType: json.type || '',
        handle: json.handle || '',
        cidr: cidr,
        country: json.country || (registrant && registrant.kind ? '' : ''),
        orgName: (registrant && (registrant.org || registrant.name)) || '',
        orgAddress: (registrant && registrant.address) || '',
        abuseEmail: abuseEmail,
        registered: registered,
        updated: updated,
        registry: registry,
        remarks: remarks
      }
    };
  } catch (error) {
    console.error('ARIN lookup error:', error);
    return { success: false, error: error.message || 'Lookup failed' };
  }
});

// --- Aperture: Save attachment to temp and open ---
ipcMain.handle('aperture-open-attachment', async (event, data) => {
  try {
    const { caseId, emailId, attachment } = data;
    const savedPath = apertureData.saveAttachment(caseId, emailId, attachment, 0);
    if (savedPath) {
      // If encrypted on disk, decrypt to temp for viewing
      if (security && security.isUnlocked()) {
        const raw = fs.readFileSync(savedPath);
        if (security.isEncryptedBuffer(raw)) {
          const tempDir = path.join(app.getPath('temp'), 'viper-view');
          fs.mkdirSync(tempDir, { recursive: true });
          const tempPath = path.join(tempDir, path.basename(savedPath));
          fs.writeFileSync(tempPath, security.decryptBuffer(raw));
          await shell.openPath(tempPath);
          return { success: true, path: tempPath };
        }
      }
      await shell.openPath(savedPath);
      return { success: true, path: savedPath };
    }
    return { success: false, error: 'No attachment content to save' };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// --- Aperture: Get attachment as base64 for inline viewing ---
ipcMain.handle('aperture-get-attachment-data', async (event, data) => {
  try {
    const { caseId, emailId, attachmentIndex } = data;
    const emails = apertureData.loadEmails(caseId);
    const email = emails.find(e => e.id === emailId);
    if (!email || !email.attachments || !email.attachments[attachmentIndex]) {
      return { success: false, error: 'Attachment not found' };
    }
    const att = email.attachments[attachmentIndex];
    return { success: true, attachment: att };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// --- Aperture: Generate Report ---
ipcMain.handle('aperture-generate-report', async (event, data) => {
  try {
    const { caseId, caseName, flaggedOnly } = data;
    const html = apertureData.generateReport(caseId, { caseName, flaggedOnly });

    // Always resolve relative to app dir
    const outDir = path.join(casesDir, caseId, 'aperture');
    fs.mkdirSync(outDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const fileName = `Aperture_Report_${timestamp}.html`;
    const outPath = path.join(outDir, fileName);

    // Encrypt report if security is enabled and unlocked
    if (security && security.isEnabled() && security.isUnlocked()) {
      fs.writeFileSync(outPath, security.encryptBuffer(Buffer.from(html, 'utf-8')));
      // Decrypt to temp for viewing
      const tempDir = path.join(app.getPath('temp'), 'viper-view');
      fs.mkdirSync(tempDir, { recursive: true });
      const tempPath = path.join(tempDir, path.basename(outPath));
      fs.writeFileSync(tempPath, html, 'utf-8');
      await shell.openPath(tempPath);
    } else {
      fs.writeFileSync(outPath, html, 'utf-8');
      await shell.openPath(outPath);
    }

    return { success: true, path: outPath };
  } catch (error) {
    console.error('Report generation error:', error);
    return { success: false, error: error.message };
  }
});

// --- Media Player: Pop-out window ---
ipcMain.handle('pop-out-media-player', async (_event, mediaUrl) => {
  try {
    if (mediaPlayerWindow && !mediaPlayerWindow.isDestroyed()) {
      mediaPlayerWindow.loadURL(mediaUrl);
      mediaPlayerWindow.focus();
      return { success: true };
    }

    mediaPlayerWindow = new BrowserWindow({
      width: 1024,
      height: 700,
      minWidth: 480,
      minHeight: 400,
      frame: true,
      title: 'VIPER Media Player',
      autoHideMenuBar: true,
      icon: iconPath,
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        plugins: true,
        partition: 'persist:media',
      },
    });

    mediaPlayerWindow.loadURL(mediaUrl);
    mediaPlayerWindow.on('closed', () => {
      mediaPlayerWindow = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('media-popout-closed');
      }
    });

    return { success: true };
  } catch (error) {
    console.error('Pop-out media error:', error);
    return { success: false, error: error.message };
  }
});

// --- Media Player: BrowserView positioning ---
// Renderer reports the bounding rect of its mediaPlayerContainer placeholder
ipcMain.on('media-set-bounds', (_event, bounds) => {
  if (!mediaBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  // bounds = { x, y, width, height } from getBoundingClientRect()
  const b = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  };
  lastMediaBounds = b;
  if (mediaViewVisible) {
    mediaBrowserView.setBounds(b);
  }
});

// Renderer tells main process to show/hide the media BrowserView
ipcMain.on('media-set-visible', (_event, visible) => {
  if (!mediaBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  mediaViewVisible = visible;
  if (visible && lastMediaBounds) {
    try { mainWindow.addBrowserView(mediaBrowserView); } catch (_) {}
    mediaBrowserView.setBounds(lastMediaBounds);
  } else if (!visible) {
    mediaBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(mediaBrowserView); } catch (_) {}
  }
});

// --- Floating media player: drag / resize handlers ---
// media-player.html (BV renderer) initiates drag/resize on mousedown.  Main
// polls the cursor at 60fps via screen.getCursorScreenPoint() and updates the
// BV's bounds in real time.  On end, the new bounds are broadcast to the
// main window so it can persist them to localStorage.
let _mediaDragInterval = null;
let _mediaResizeInterval = null;
let _mediaDragOffset = null;         // { x, y } — grab offset from BV top-left
let _mediaResizeAnchor = null;       // { startBounds, startPoint }

function _broadcastMediaBounds() {
  if (lastMediaBounds && mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('media-bounds-changed', lastMediaBounds); } catch (_) {}
  }
}

ipcMain.on('media-drag-start', (_e, offset) => {
  if (!mediaBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  if (_mediaDragInterval) { clearInterval(_mediaDragInterval); _mediaDragInterval = null; }
  _mediaDragOffset = {
    x: Math.round((offset && offset.x) || 0),
    y: Math.round((offset && offset.y) || 0),
  };
  const { screen } = require('electron');
  _mediaDragInterval = setInterval(() => {
    if (!mediaBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
    const p = screen.getCursorScreenPoint();
    const cb = mainWindow.getContentBounds();
    const cur = mediaBrowserView.getBounds();
    const newB = {
      x: Math.round(p.x - cb.x - _mediaDragOffset.x),
      y: Math.round(p.y - cb.y - _mediaDragOffset.y),
      width: cur.width,
      height: cur.height,
    };
    // Clamp inside the window's content area
    newB.x = Math.max(0, Math.min(newB.x, cb.width  - newB.width));
    newB.y = Math.max(0, Math.min(newB.y, cb.height - newB.height));
    try { mediaBrowserView.setBounds(newB); } catch (_) {}
    lastMediaBounds = newB;
  }, 16);
});

ipcMain.on('media-drag-end', () => {
  if (_mediaDragInterval) { clearInterval(_mediaDragInterval); _mediaDragInterval = null; }
  _mediaDragOffset = null;
  _broadcastMediaBounds();
});

ipcMain.on('media-resize-start', () => {
  if (!mediaBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  if (_mediaResizeInterval) { clearInterval(_mediaResizeInterval); _mediaResizeInterval = null; }
  const { screen } = require('electron');
  _mediaResizeAnchor = {
    startBounds: { ...mediaBrowserView.getBounds() },
    startPoint:  screen.getCursorScreenPoint(),
  };
  _mediaResizeInterval = setInterval(() => {
    if (!mediaBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
    if (!_mediaResizeAnchor) return;
    const p  = screen.getCursorScreenPoint();
    const cb = mainWindow.getContentBounds();
    const dx = p.x - _mediaResizeAnchor.startPoint.x;
    const dy = p.y - _mediaResizeAnchor.startPoint.y;
    const newB = {
      x: _mediaResizeAnchor.startBounds.x,
      y: _mediaResizeAnchor.startBounds.y,
      width:  Math.max(220, _mediaResizeAnchor.startBounds.width  + dx),
      height: Math.max(180, _mediaResizeAnchor.startBounds.height + dy),
    };
    // Clamp to window content area
    if (newB.x + newB.width  > cb.width)  newB.width  = cb.width  - newB.x;
    if (newB.y + newB.height > cb.height) newB.height = cb.height - newB.y;
    try { mediaBrowserView.setBounds(newB); } catch (_) {}
    lastMediaBounds = newB;
  }, 16);
});

ipcMain.on('media-resize-end', () => {
  if (_mediaResizeInterval) { clearInterval(_mediaResizeInterval); _mediaResizeInterval = null; }
  _mediaResizeAnchor = null;
  _broadcastMediaBounds();
});

// --- Flock Safety LPR: BrowserView positioning ---
// ── Resource-hub BrowserView show/hide ──────────────────────────────────
// Shared by the embedded investigative resources (Flock, TLO, Accurint, …).
//
// The bug this fixes presented as "the panel just says Loading… forever,
// and only a restart brings it back".
//
// The old show handler decided whether to (re)navigate like this:
//
//     if (!currentUrl || currentUrl === 'about:blank')  loadURL(...)
//     else if (webContents.isCrashed())                 reload()
//
// After a FAILED main-frame navigation neither branch is true: getURL()
// returns the URL that failed (so it is non-empty) and isCrashed() is
// false, because a network error is not a crash — Chromium just swaps in
// its internal error page. So once the first load failed for any reason
// (asleep//VPN not up yet, DNS hiccup, captive portal, SSO blip) the view
// could never re-navigate for the rest of the session.
//
// Verified in a real Electron runtime: after a failed load,
// getURL()="http://…" and isCrashed()=false -> old predicate = false.
//
// NOTE: did-finish-load must NOT be used to clear the failed flag — it
// also fires for Chromium's error page, which would immediately mask the
// failure we just recorded (confirmed experimentally). The flag is
// therefore cleared only when we deliberately start a retry; if that retry
// also fails, did-fail-load re-arms it.
const _bvLoadState = new WeakMap(); // BrowserView -> { failed, navigating, wired }

function _bvState(view) {
  let st = _bvLoadState.get(view);
  if (!st) { st = { failed: false, navigating: false, wired: false, navTimer: null }; _bvLoadState.set(view, st); }
  return st;
}

function showResourceBV(view, bounds, url) {
  if (!view || !mainWindow || mainWindow.isDestroyed() || !bounds) return;
  const st = _bvState(view);
  const wc = view.webContents;

  if (!st.wired) {
    st.wired = true;
    wc.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
      // ERR_ABORTED (-3) is normal for redirects and for loads we replace
      // ourselves; it is not a failure the user would ever see.
      if (!isMainFrame || code === -3) return;
      console.warn('[ResourceHub-BV] load failed', code, desc, failedUrl);
      st.failed = true;
    });
    // did-stop-loading fires for success AND failure, so it is the right
    // place to release the in-flight guard.
    wc.on('did-stop-loading', () => { _bvClearNav(st); });
    wc.on('did-navigate', () => { _bvClearNav(st); });
  }

  // Attach and size the view BEFORE navigating. Chromium suspends network
  // I/O for detached zero-size views (ERR_NETWORK_IO_SUSPENDED), which is
  // the failure mode commit 4efe637 was chasing when it moved the load out
  // of view creation — but the load was still being issued while the view
  // was detached and 0x0.
  try { mainWindow.addBrowserView(view); } catch (_) {}
  try { view.setBounds(bounds); } catch (_) {}

  // The renderer calls positionBV from six places (open, tab switch, the
  // 350ms drawer-animation settle, resize, zoom). Until the first load
  // COMMITS, getURL() is still empty, so without this guard every one of
  // those calls would kick off another loadURL — each aborting the last,
  // which the user sees as the site flickering and restarting forever.
  if (st.navigating) return;

  let current = '';
  try { current = wc.getURL(); } catch (_) {}
  let crashed = false;
  try { crashed = wc.isCrashed(); } catch (_) {}
  const blank = !current || current === 'about:blank';

  if (!blank && !crashed && !st.failed) return; // already showing a good page

  // Retry cooldown. A failing load finishes fast, which would let the same
  // burst of positionBV calls fire a fresh attempt each time and flash the
  // error page repeatedly. Only throttle repeats of the SAME url; a
  // deliberate close/reopen (hideResourceBV) clears this so the user's
  // "try again" gesture is always honoured immediately.
  if (st.failed && st.lastUrl === url && (Date.now() - (st.lastNavAt || 0)) < BV_RETRY_COOLDOWN_MS) return;

  st.failed = false; // cleared by the retry itself
  st.lastUrl = url;
  st.lastNavAt = Date.now();
  _bvBeginNav(st);
  try {
    if (crashed && !blank) wc.reload();
    else wc.loadURL(url);
  } catch (_) {
    try { wc.loadURL(url); } catch (__) { _bvClearNav(st); }
  }
}

const BV_RETRY_COOLDOWN_MS = 2500;

function _bvBeginNav(st) {
  st.navigating = true;
  if (st.navTimer) clearTimeout(st.navTimer);
  // Safety valve: if no load event ever arrives we must not stay latched,
  // or the view could never retry — that is the wedge this whole helper
  // exists to prevent.
  st.navTimer = setTimeout(() => { st.navigating = false; st.navTimer = null; }, 20000);
}

function _bvClearNav(st) {
  st.navigating = false;
  if (st.navTimer) { clearTimeout(st.navTimer); st.navTimer = null; }
}

function hideResourceBV(view) {
  if (!view || !mainWindow || mainWindow.isDestroyed()) return;
  // Closing the panel is the user's implicit "try again" for next time, so
  // drop the retry cooldown.
  const st = _bvState(view);
  st.lastNavAt = 0;
  try { view.setBounds({ x: 0, y: 0, width: 0, height: 0 }); } catch (_) {}
  try { mainWindow.removeBrowserView(view); } catch (_) {}
}

// ═══════════════════════════════════════════════════════════════════
// CUSTOM TOOLS — "bring your own" investigative resources
// ═══════════════════════════════════════════════════════════════════
// The 14 built-in resources each get a hand-written module-scope
// BrowserView variable plus a copy-pasted bounds/visible IPC pair. That
// does not scale to user-defined tools, which appear and disappear at
// runtime, so custom tools share ONE generic IPC surface keyed by tool id
// and a lazily-populated registry.
//
// Deliberate differences from the built-ins:
//   - Views are created on first show, not at startup, so an examiner
//     with 20 registered portals does not pay 20 BrowserViews on launch.
//   - They route through showResourceBV/hideResourceBV, i.e. they get the
//     5.1.5 non-wedging navigation logic that most built-ins still lack.
//   - Credentials come from the encrypted vault in main, never from
//     renderer localStorage.
//   - The URL is re-validated here. The renderer already validates, but
//     main must never hand an unvalidated string to loadURL.

const { CredentialVault } = require('./modules/custom-tools-vault');

let _ctVault = null;
function ctVault() {
  if (!_ctVault) _ctVault = new CredentialVault(app.getPath('userData'), safeStorage);
  return _ctVault;
}

/** Set by createWindow() so custom partitions get download routing too. */
let _rhAttachDownloadInterceptor = null;

/** toolId -> { view, visible, lastBounds, url, label, partition } */
const customTools = new Map();

function customToolViews() {
  return Array.from(customTools.values()).map(e => e.view).filter(Boolean);
}

/** Ids are minted by modules/custom-tools.js as `ct_<base36>_<rand>`. */
function isCustomToolId(id) {
  return typeof id === 'string' && /^ct_[a-z0-9_]+$/i.test(id) && id.length <= 64;
}

/**
 * The main-process half of the URL allow-list. modules/custom-tools.js
 * validates on the way in, but a compromised or buggy renderer must not be
 * able to point a BrowserView at `file:///` and read the disk.
 */
function safeCustomToolUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return u.toString();
  } catch (_) {
    return null;
  }
}

function _ctSanitizeTag(label) {
  const s = String(label || 'Custom').replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-');
  return (s || 'Custom').slice(0, 40);
}

/**
 * Builds the auto-fill script for a tool. Unlike the built-in resources,
 * which guess "is this a login page?" from the URL, this keys off the
 * actual presence of a password field — a far better signal, and it means
 * we never inject anything into a page that has nowhere to put it.
 *
 * Nothing is ever submitted; the examiner reviews and signs in.
 */
function _ctAutofillScript(username, password) {
  return `
    (function () {
      var USER = ${JSON.stringify(username || '')};
      var PASS = ${JSON.stringify(password || '')};
      if (!USER && !PASS) return;
      function setVal(el, val) {
        if (!el || !val) return false;
        try {
          var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
          setter.call(el, val);
        } catch (_) { el.value = val; }
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      }
      function pickPass() {
        var p = Array.prototype.slice.call(document.querySelectorAll('input[type="password"]'));
        return p.filter(function (i) { return i.offsetParent !== null; })[0] || p[0] || null;
      }
      function pickUser(pw) {
        var direct = document.querySelector('input[autocomplete="username"]')
                  || document.querySelector('input[name="username"]')
                  || document.querySelector('input#username')
                  || document.querySelector('input[name="user"]')
                  || document.querySelector('input[name="email"]')
                  || document.querySelector('input[type="email"]');
        if (direct) return direct;
        // Fall back to the text input immediately preceding the password
        // field in DOM order — reliable on portals with unlabelled inputs.
        var all = Array.prototype.slice.call(document.querySelectorAll('input[type="text"], input[type="email"], input:not([type])'));
        if (pw) {
          var before = all.filter(function (i) {
            return i.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING;
          });
          if (before.length) return before[before.length - 1];
        }
        return all.find(function (i) {
          return /user|email|login|logon|account/i.test((i.name || '') + ' ' + (i.id || '') + ' ' + (i.placeholder || ''));
        }) || all[0] || null;
      }
      var done = false;
      function fill() {
        if (done) return;
        var pw = pickPass();
        if (!pw) return;                      // not a login page — do nothing
        var ok = setVal(pw, PASS);
        setVal(pickUser(pw), USER);
        if (ok) done = true;
      }
      fill();
      // SPA logins render the form after first paint, so retry briefly.
      var tries = 0;
      var iv = setInterval(function () {
        tries++;
        fill();
        if (done || tries > 12) clearInterval(iv);
      }, 400);
    })();
  `;
}

function _ctWireView(entry) {
  const wc = entry.view.webContents;

  wc.on('did-finish-load', () => {
    try {
      wc.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});
    } catch (_) {}

    // Read the secret only at the moment of use, and only in main.
    let creds = null;
    try { creds = ctVault().reveal(entry.id); } catch (_) { creds = null; }
    if (!creds || (!creds.username && !creds.password)) return;
    try {
      wc.executeJavaScript(_ctAutofillScript(creds.username, creds.password), true).catch(() => {});
    } catch (_) {}
  });

  // Keep the view on http(s). A portal that redirects to a custom scheme
  // (some SSO clients do) must not be able to launch a protocol handler
  // from inside an embedded view.
  wc.on('will-navigate', (e, navUrl) => {
    if (!safeCustomToolUrl(navUrl)) {
      e.preventDefault();
      console.warn('[custom-tool] blocked non-http navigation:', navUrl);
    }
  });

  // Popups: allow real http(s) windows so Azure AD / Okta style SSO
  // flows (which depend on window.opener) still work, but never let a
  // popup inherit node integration, and deny anything non-web.
  wc.setWindowOpenHandler(({ url: popupUrl }) => {
    if (safeCustomToolUrl(popupUrl)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 900,
          height: 720,
          autoHideMenuBar: true,
          webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, partition: entry.partition },
        },
      };
    }
    if (/^mailto:|^tel:/i.test(String(popupUrl || ''))) {
      try { shell.openExternal(popupUrl); } catch (_) {}
    }
    return { action: 'deny' };
  });

  wc.on('did-fail-load', (_e, code, desc, u, isMain) => {
    if (isMain && code !== -3) console.error('[custom-tool]', entry.id, 'did-fail-load', code, desc, u);
  });
  wc.on('render-process-gone', (_e, details) => {
    console.error('[custom-tool]', entry.id, 'render-process-gone', details);
  });
}

/**
 * Lazily creates the BrowserView for a tool. Each tool gets its own
 * persistent session partition, so signing into one portal never leaks
 * cookies into another — and deleting the tool can wipe it wholesale.
 */
function ensureCustomToolView(id, url, label) {
  if (!isCustomToolId(id)) return null;
  const safeUrl = safeCustomToolUrl(url);
  if (!safeUrl) return null;

  let entry = customTools.get(id);
  if (entry && entry.view && entry.view.webContents && !entry.view.webContents.isDestroyed()) {
    entry.url = safeUrl;
    if (label) entry.label = String(label).slice(0, 60);
    return entry;
  }

  const partition = 'persist:custom_' + id;
  const view = new BrowserView({
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition,
    },
  });
  entry = {
    id,
    view,
    partition,
    url: safeUrl,
    label: String(label || 'Custom Tool').slice(0, 60),
    visible: false,
    lastBounds: null,
  };
  customTools.set(id, entry);

  try { view.setBounds({ x: 0, y: 0, width: 0, height: 0 }); } catch (_) {}
  try { view.setAutoResize({ width: false, height: false }); } catch (_) {}
  _ctWireView(entry);

  // Route downloads from this portal into the Evidence picker, exactly
  // like the built-in resources.
  if (_rhAttachDownloadInterceptor && !entry.dlAttached) {
    try {
      _rhAttachDownloadInterceptor({
        partition,
        label: entry.label,
        defaultTag: _ctSanitizeTag(entry.label) + '-Reports',
      });
      entry.dlAttached = true;
    } catch (err) {
      console.error('[custom-tool] download interceptor failed for', id, err);
    }
  }

  console.log('[custom-tool] view created:', id, entry.label, partition);
  return entry;
}

/** Full teardown — view, session data and stored credentials. */
async function destroyCustomTool(id) {
  const entry = customTools.get(id);
  if (entry) {
    try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.removeBrowserView(entry.view); } catch (_) {}
    try { entry.view.webContents.close(); } catch (_) {}
    customTools.delete(id);
    // Clearing the partition matters: otherwise "delete this tool" would
    // leave a live authenticated session for a court portal behind on a
    // shared workstation.
    try {
      const ses = session.fromPartition(entry.partition);
      await ses.clearStorageData();
      await ses.clearCache();
    } catch (err) {
      console.warn('[custom-tool] partition clear failed for', id, err.message);
    }
  }
  try { ctVault().clear(id); } catch (_) {}
  return { success: true };
}

// ── Custom tool IPC ────────────────────────────────────────────────
ipcMain.on('custom-tool-set-bounds', (_event, payload) => {
  const { id, bounds } = payload || {};
  const entry = customTools.get(id);
  if (!entry || !mainWindow || mainWindow.isDestroyed() || !bounds) return;
  const b = {
    x: Math.round(bounds.x), y: Math.round(bounds.y),
    width: Math.round(bounds.width), height: Math.round(bounds.height),
  };
  if (b.width < 10 || b.height < 10) return;
  entry.lastBounds = b;
  if (entry.visible) { try { entry.view.setBounds(b); } catch (_) {} }
});

ipcMain.on('custom-tool-set-visible', (_event, payload) => {
  const { id, visible, url, label, bounds } = payload || {};
  if (!isCustomToolId(id)) return;
  if (!visible) {
    const existing = customTools.get(id);
    if (existing) {
      existing.visible = false;
      hideResourceBV(existing.view);
    }
    return;
  }
  const entry = ensureCustomToolView(id, url, label);
  if (!entry) {
    console.warn('[custom-tool] refused to show', id, '— invalid url:', url);
    return;
  }
  if (bounds) {
    const b = {
      x: Math.round(bounds.x), y: Math.round(bounds.y),
      width: Math.round(bounds.width), height: Math.round(bounds.height),
    };
    if (b.width >= 10 && b.height >= 10) entry.lastBounds = b;
  }
  entry.visible = true;
  if (entry.lastBounds) showResourceBV(entry.view, entry.lastBounds, entry.url);
});

ipcMain.handle('custom-tool-save-creds', async (_event, payload) => {
  const { id, username, password } = payload || {};
  if (!isCustomToolId(id)) return { success: false, error: 'Unknown tool' };
  return ctVault().save(id, username, password);
});

ipcMain.handle('custom-tool-cred-status', async (_event, id) => {
  if (!isCustomToolId(id)) return { hasPassword: false, username: '', encrypted: false };
  return ctVault().status(id);
});

ipcMain.handle('custom-tool-clear-creds', async (_event, id) => {
  if (!isCustomToolId(id)) return { success: false, error: 'Unknown tool' };
  return ctVault().clear(id);
});

ipcMain.handle('custom-tool-forget', async (_event, id) => {
  if (!isCustomToolId(id)) return { success: false, error: 'Unknown tool' };
  return destroyCustomTool(id);
});

// Reload / home, for the tray's per-tool controls.
ipcMain.handle('custom-tool-reload', async (_event, payload) => {
  const { id, home } = payload || {};
  const entry = customTools.get(id);
  if (!entry) return { success: false, error: 'Not open' };
  try {
    if (home) entry.view.webContents.loadURL(entry.url);
    else entry.view.webContents.reload();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// ═══════════════════════════════════════════════════════════════════
// P2P ACTIVITY CHECK — TorrentAnalytics IP lookup
// ═══════════════════════════════════════════════════════════════════
// Ported from Project Oversight. See modules/p2p-scan/p2p-scan.js for
// what this source can and cannot see, and why the caveat is mandatory.
//
// Why a BrowserView and not an iframe: torrentanalytics.net serves
// `X-Frame-Options: DENY` plus `frame-ancestors 'none'`. Framing is
// refused by Chromium itself — there is no client-side workaround. A
// BrowserView is a top-level navigation and is unaffected.
//
// The renderer already validates the IP, but main must never hand an
// unvalidated string to loadURL, so the check is repeated here. This is
// the same defence-in-depth rule the custom-tools URL allow-list follows.

const P2P_PARTITION = 'persist:p2pscan';

/** Duplicate of p2p-scan.js isRoutableIpv4 — main cannot load the UMD
 *  renderer module, and a require() of it here would be the only reason
 *  that file needs to stay CommonJS-clean. Keep the two in sync; the
 *  test suite asserts they agree. */
function p2pIsRoutableIpv4(value) {
  const parts = String(value == null ? '' : value).trim().split('.');
  if (parts.length !== 4) return false;
  const n = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    if (p.length > 1 && p[0] === '0') return false;
    const v = Number(p);
    if (v < 0 || v > 255) return false;
    n.push(v);
  }
  const [a, b] = n;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 192 && b === 0) return false;
  if (a === 198 && (b === 18 || b === 19 || b === 51)) return false;
  if (a === 203 && b === 0) return false;
  if (a >= 224) return false;
  return true;
}

function p2pScanUrl(ip) {
  return 'https://torrentanalytics.net/search_ip?ip=' + encodeURIComponent(String(ip).trim());
}

function ensureP2pScanView() {
  if (p2pScanBrowserView && p2pScanBrowserView.webContents && !p2pScanBrowserView.webContents.isDestroyed()) {
    return p2pScanBrowserView;
  }
  const view = new BrowserView({
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      partition: P2P_PARTITION,
    },
  });
  const wc = view.webContents;

  // Keep the view on http(s) and on this one host. A redirect to a custom
  // scheme must not be able to launch a protocol handler from inside an
  // embedded view, and there is no legitimate reason for this view to
  // wander off TorrentAnalytics.
  wc.on('will-navigate', (e, navUrl) => {
    let ok = false;
    try {
      const u = new URL(String(navUrl || ''));
      ok = (u.protocol === 'https:' || u.protocol === 'http:');
    } catch (_) { ok = false; }
    if (!ok) {
      e.preventDefault();
      console.warn('[p2p-scan] blocked non-http navigation:', navUrl);
    }
  });

  // Their site has external links (FAQ, contact). Send those to the real
  // browser rather than opening a second chromeless view the examiner
  // has no way to close.
  wc.setWindowOpenHandler(({ url: popupUrl }) => {
    try {
      const u = new URL(String(popupUrl || ''));
      if (u.protocol === 'https:' || u.protocol === 'http:') shell.openExternal(popupUrl);
    } catch (_) {}
    return { action: 'deny' };
  });

  wc.on('did-finish-load', () => {
    try {
      wc.insertCSS(`
        ::-webkit-scrollbar { width: 8px; }
        ::-webkit-scrollbar-track { background: #0d1117; }
        ::-webkit-scrollbar-thumb { background: #30363d; border-radius: 4px; }
      `).catch(() => {});
    } catch (_) {}
  });

  wc.on('did-fail-load', (_e, code, desc, u, isMain) => {
    if (isMain && code !== -3) console.error('[p2p-scan] did-fail-load', code, desc, u);
  });

  try { view.setBounds({ x: 0, y: 0, width: 0, height: 0 }); } catch (_) {}
  try { view.setAutoResize({ width: false, height: false }); } catch (_) {}

  p2pScanBrowserView = view;
  console.log('[p2p-scan] view created');
  return view;
}

ipcMain.on('p2p-scan-set-bounds', (_event, bounds) => {
  if (!p2pScanBrowserView || !mainWindow || mainWindow.isDestroyed() || !bounds) return;
  const b = {
    x: Math.round(bounds.x), y: Math.round(bounds.y),
    width: Math.round(bounds.width), height: Math.round(bounds.height),
  };
  if (b.width < 10 || b.height < 10) return;
  lastP2pScanBounds = b;
  if (p2pScanViewVisible) { try { p2pScanBrowserView.setBounds(b); } catch (_) {} }
});

ipcMain.handle('p2p-scan-open', async (_event, payload) => {
  const ip = String((payload && payload.ip) || '').trim();
  const bounds = payload && payload.bounds;
  if (!p2pIsRoutableIpv4(ip)) {
    return { success: false, error: 'Not a publicly routable IPv4 address' };
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { success: false, error: 'No window' };
  }
  const view = ensureP2pScanView();
  if (bounds) {
    const b = {
      x: Math.round(bounds.x), y: Math.round(bounds.y),
      width: Math.round(bounds.width), height: Math.round(bounds.height),
    };
    if (b.width >= 10 && b.height >= 10) lastP2pScanBounds = b;
  }
  if (!lastP2pScanBounds) return { success: false, error: 'No bounds reported' };

  p2pScanViewVisible = true;
  const url = p2pScanUrl(ip);

  if (ip !== p2pScanCurrentIp) {
    // A different IP is a different query, so showResourceBV's "already
    // showing a good page" short-circuit must not apply. Attach and size
    // first (Chromium suspends network I/O for detached 0x0 views), then
    // navigate explicitly.
    p2pScanCurrentIp = ip;
    try { mainWindow.addBrowserView(view); } catch (_) {}
    try { view.setBounds(lastP2pScanBounds); } catch (_) {}
    try { view.webContents.loadURL(url); } catch (err) {
      return { success: false, error: err.message || String(err) };
    }
  } else {
    // Same IP reopened — reuse the loaded page and let the 5.1.5
    // non-wedging logic handle a previous failure.
    showResourceBV(view, lastP2pScanBounds, url);
  }
  return { success: true, url, ip };
});

ipcMain.on('p2p-scan-close', () => {
  p2pScanViewVisible = false;
  if (p2pScanBrowserView) hideResourceBV(p2pScanBrowserView);
});

ipcMain.handle('p2p-scan-reload', async () => {
  if (!p2pScanBrowserView || p2pScanBrowserView.webContents.isDestroyed()) {
    return { success: false, error: 'Not open' };
  }
  try {
    if (p2pScanCurrentIp) p2pScanBrowserView.webContents.loadURL(p2pScanUrl(p2pScanCurrentIp));
    else p2pScanBrowserView.webContents.reload();
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message || String(err) };
  }
});

// Capture the scan as a PDF and hand it to the SAME destination-picker
// modal the resource-hub downloads use (`rh-download-ready`). Reusing that
// path means the file lands in the case's Evidence folder on disk with a
// tag, gets discoverability, and shows up in exports — none of which we
// have to reimplement here.
ipcMain.handle('p2p-scan-capture-pdf', async () => {
  if (!p2pScanBrowserView || p2pScanBrowserView.webContents.isDestroyed()) {
    return { success: false, error: 'Scan window is not open' };
  }
  try {
    const wc = p2pScanBrowserView.webContents;
    const url = wc.getURL() || '';
    const ipPart = _sanitizeNameSafe(p2pScanCurrentIp || 'ip');
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const fileName = `torrentanalytics_${ipPart}_${stamp}.pdf`;

    const tempName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${fileName}`;
    const tempPath = path.join(rhDownloadTmpDir, tempName);

    const pdfBuf = await wc.printToPDF({
      printBackground: true,
      pageSize: 'Letter',
      margins: { marginType: 'custom', top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 },
    });
    fs.writeFileSync(tempPath, pdfBuf);
    const stat = fs.statSync(tempPath);

    mainWindow.webContents.send('rh-download-ready', {
      success: true,
      tempPath,
      fileName,
      size: stat.size,
      mime: 'application/pdf',
      sourceUrl: url,
      resource: 'TorrentAnalytics',
      defaultTag: 'P2P-Scans',
      capture: true,
    });
    return { success: true, fileName };
  } catch (err) {
    console.error('[p2p-scan-capture-pdf]', err);
    return { success: false, error: err.message || String(err) };
  }
});

ipcMain.on('flock-set-bounds', (_event, bounds) => {
  if (!flockBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  };
  lastFlockBounds = b;
  if (flockViewVisible) {
    flockBrowserView.setBounds(b);
  }
});

ipcMain.on('flock-set-visible', (_event, visible) => {
  if (!flockBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  flockViewVisible = visible;
  if (visible && lastFlockBounds) {
    showResourceBV(flockBrowserView, lastFlockBounds, FLOCK_HOME_URL);
  } else if (!visible) {
    hideResourceBV(flockBrowserView);
  }
});

// Navigate Flock to search page and optionally fill a plate number
ipcMain.handle('flock-search-plate', async (_event, { plate, state }) => {
  if (!flockBrowserView) return { success: false, error: 'Flock not initialized' };
  try {
    const currentUrl = flockBrowserView.webContents.getURL();
    // If not on search page, navigate there first
    if (!currentUrl.includes('search-2.flocksafety.com')) {
      flockBrowserView.webContents.loadURL(FLOCK_HOME_URL);
      // Wait for page to load
      await new Promise(resolve => {
        flockBrowserView.webContents.once('did-finish-load', resolve);
        setTimeout(resolve, 8000); // timeout fallback
      });
    }
    // Fill plate number into the search field after a short delay for SPA rendering
    if (plate) {
      await new Promise(r => setTimeout(r, 1500));
      await flockBrowserView.webContents.executeJavaScript(`
        (function() {
          // Flock uses React — find the plate input and set its value
          const plateInput = document.querySelector('input[placeholder*="license plate" i], input[name*="plate" i], input[aria-label*="plate" i]');
          if (plateInput) {
            const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            nativeInputValueSetter.call(plateInput, '${plate.replace(/'/g, "\\'")}');
            plateInput.dispatchEvent(new Event('input', { bubbles: true }));
            plateInput.dispatchEvent(new Event('change', { bubbles: true }));
          }
          ${state ? `
          // Try to set the state dropdown if provided
          const stateSelect = document.querySelector('select[name*="state" i], [aria-label*="state" i]');
          if (stateSelect) {
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
            nativeSetter.call(stateSelect, '${state.replace(/'/g, "\\'")}');
            stateSelect.dispatchEvent(new Event('change', { bubbles: true }));
          }` : ''}
        })();
      `);
    }
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Reset Flock session (logout)
ipcMain.handle('flock-reset', async () => {
  if (!flockBrowserView) return;
  const ses = flockBrowserView.webContents.session;
  await ses.clearStorageData();
  flockBrowserView.webContents.loadURL(FLOCK_HOME_URL);
});

/* ── TLO (TransUnion) IPC handlers ─────────────────────────── */
ipcMain.on('tlo-set-bounds', (_event, bounds) => {
  if (!tloBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  };
  lastTloBounds = b;
  if (tloViewVisible) {
    tloBrowserView.setBounds(b);
  }
});

ipcMain.on('tlo-set-visible', (_event, visible) => {
  if (!tloBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  tloViewVisible = visible;
  if (visible && lastTloBounds) {
    // Lazy-load TLO on first show (avoids ERR_NETWORK_IO_SUSPENDED)
    const currentUrl = tloBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === '' || currentUrl === 'about:blank') {
      tloBrowserView.webContents.loadURL('https://tloxp.tlo.com/');
    }
    try { mainWindow.addBrowserView(tloBrowserView); } catch (_) {}
    tloBrowserView.setBounds(lastTloBounds);
  } else if (!visible) {
    tloBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(tloBrowserView); } catch (_) {}
  }
});

// Navigate TLO to search and optionally fill a person's name
ipcMain.handle('tlo-search-person', async (_event, { firstName, lastName, state, dob }) => {
  if (!tloBrowserView) return { success: false, error: 'TLO not initialized' };
  try {
    const currentUrl = tloBrowserView.webContents.getURL();
    // If on login page or not on TLO, navigate to main page
    if (!currentUrl.includes('tloxp.tlo.com') || currentUrl.includes('Login') || currentUrl.includes('login')) {
      tloBrowserView.webContents.loadURL('https://tloxp.tlo.com/');
      await new Promise(resolve => {
        tloBrowserView.webContents.once('did-finish-load', resolve);
        setTimeout(resolve, 8000);
      });
    }
    // Fill person search fields
    if (firstName || lastName) {
      await new Promise(r => setTimeout(r, 1500));
      await tloBrowserView.webContents.executeJavaScript(`
        (function() {
          function setVal(el, val) {
            if (!el || !val) return;
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            nativeSetter.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          // TLO person search fields
          const fnInput = document.querySelector('input[name*="irstName" i], input[id*="irstName" i], input[placeholder*="First" i]');
          const lnInput = document.querySelector('input[name*="astName" i], input[id*="astName" i], input[placeholder*="Last" i]');
          const stInput = document.querySelector('select[name*="tate" i], select[id*="tate" i]');
          setVal(fnInput, ${JSON.stringify(firstName || '')});
          setVal(lnInput, ${JSON.stringify(lastName || '')});
          ${state ? `if (stInput) { stInput.value = ${JSON.stringify(state)}; stInput.dispatchEvent(new Event('change', { bubbles: true })); }` : ''}
        })();
      `);
    }
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Reset TLO session (logout)
ipcMain.handle('tlo-reset', async () => {
  if (!tloBrowserView) return;
  const ses = tloBrowserView.webContents.session;
  await ses.clearStorageData();
  tloBrowserView.webContents.loadURL('https://tloxp.tlo.com/');
});

// ── FLOCK LPR module: image-pack (zip) reader ──────────────────────────
// Flock ships plate-read photos as a SEPARATE zip from the search-results
// spreadsheet. A pack is ~15 MB / ~200 JPEGs, so it must NOT go through
// read-evidence-file: that handler marshals bytes as a plain number[], which
// for 15 MB means a 15-million-element array over IPC. Instead the renderer
// asks for one entry at a time and we return a small data URL.
//
// Reading here also means we inherit the shared zip-reader's ZIP64 support
// and transparent VIPENC decryption when Field Security is unlocked.
const _flockZipCache = new Map(); // zipPath -> { reader, timer }
const FLOCK_ZIP_IDLE_MS = 60000;

function _flockZipTouch(rec, zipPath) {
  if (rec.timer) clearTimeout(rec.timer);
  rec.timer = setTimeout(() => {
    _flockZipCache.delete(zipPath);
    try { rec.reader.close(); } catch (_) {}
  }, FLOCK_ZIP_IDLE_MS);
}

async function _flockOpenZip(zipPath) {
  const hit = _flockZipCache.get(zipPath);
  if (hit) { _flockZipTouch(hit, zipPath); return hit.reader; }
  const { openZip } = require('./modules/_shared/zip-reader');
  const reader = await openZip(zipPath, { security });
  const rec = { reader, timer: null };
  _flockZipCache.set(zipPath, rec);
  _flockZipTouch(rec, zipPath);
  return reader;
}

function _flockValidateZip(zipPath) {
  if (typeof zipPath !== 'string' || !zipPath) return 'No file path supplied.';
  if (!/\.zip$/i.test(zipPath)) return 'Not a .zip file.';
  if (!fs.existsSync(zipPath)) return 'That file is no longer on disk — re-add it under Evidence.';
  return null;
}

ipcMain.handle('flock-zip-list', async (_event, zipPath) => {
  const bad = _flockValidateZip(zipPath);
  if (bad) return { ok: false, error: bad };
  try {
    const reader = await _flockOpenZip(zipPath);
    const entries = reader.getEntries()
      .filter(e => !e.isDirectory)
      .map(e => e.entryName);
    return { ok: true, entries };
  } catch (e) {
    console.error('[FLOCK] zip list failed:', e);
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

const _FLOCK_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

ipcMain.handle('flock-zip-read-image', async (_event, zipPath, entryName) => {
  const bad = _flockValidateZip(zipPath);
  if (bad) return { ok: false, error: bad };
  if (typeof entryName !== 'string' || !entryName) return { ok: false, error: 'No entry supplied.' };
  const ext = (entryName.match(/\.([a-z0-9]+)$/i) || [])[1];
  const mime = _FLOCK_MIME[String(ext).toLowerCase()];
  if (!mime) return { ok: false, error: 'Unsupported image type.' };
  try {
    const reader = await _flockOpenZip(zipPath);
    const entry = reader.getEntries().find(e => e.entryName === entryName);
    if (!entry) return { ok: false, error: 'Image not found in the pack.' };
    // Guard against a hostile / malformed archive claiming a huge entry.
    if (entry.size > 25 * 1024 * 1024) return { ok: false, error: 'Image too large.' };
    const buf = entry.getData();
    return { ok: true, dataUrl: 'data:' + mime + ';base64,' + buf.toString('base64'), bytes: buf.length };
  } catch (e) {
    console.error('[FLOCK] zip read failed:', entryName, e);
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

// ── LexisNexis Accurint IPC ────────────────────────────────
ipcMain.on('accurint-set-bounds', (_event, bounds) => {
  if (!accurintBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  };
  lastAccurintBounds = b;
  if (accurintViewVisible) {
    accurintBrowserView.setBounds(b);
  }
});

ipcMain.on('accurint-set-visible', (_event, visible) => {
  if (!accurintBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  accurintViewVisible = visible;
  if (visible && lastAccurintBounds) {
    const currentUrl = accurintBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === '' || currentUrl === 'about:blank') {
      accurintBrowserView.webContents.loadURL('https://secure.accurint.com/app/bps/main');
    }
    try { mainWindow.addBrowserView(accurintBrowserView); } catch (_) {}
    accurintBrowserView.setBounds(lastAccurintBounds);
  } else if (!visible) {
    accurintBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(accurintBrowserView); } catch (_) {}
  }
});

ipcMain.handle('accurint-search-person', async (_event, { firstName, lastName, state, dob }) => {
  if (!accurintBrowserView) return { success: false, error: 'Accurint not initialized' };
  try {
    const currentUrl = accurintBrowserView.webContents.getURL();
    if (!currentUrl.includes('accurint.com') || currentUrl.includes('login') || currentUrl.includes('Login')) {
      accurintBrowserView.webContents.loadURL('https://secure.accurint.com/app/bps/main');
      await new Promise(resolve => {
        accurintBrowserView.webContents.once('did-finish-load', resolve);
        setTimeout(resolve, 8000);
      });
    }
    if (firstName || lastName) {
      await new Promise(r => setTimeout(r, 1500));
      await accurintBrowserView.webContents.executeJavaScript(`
        (function() {
          function setVal(el, val) {
            if (!el || !val) return;
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            nativeSetter.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const fnInput = document.querySelector('input[name*="irstName" i], input[id*="irstName" i], input[placeholder*="First" i]');
          const lnInput = document.querySelector('input[name*="astName" i], input[id*="astName" i], input[placeholder*="Last" i]');
          const stInput = document.querySelector('select[name*="tate" i], select[id*="tate" i]');
          setVal(fnInput, ${JSON.stringify(firstName || '')});
          setVal(lnInput, ${JSON.stringify(lastName || '')});
          ${state ? `if (stInput) { stInput.value = ${JSON.stringify(state)}; stInput.dispatchEvent(new Event('change', { bubbles: true })); }` : ''}
        })();
      `);
    }
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('accurint-reset', async () => {
  if (!accurintBrowserView) return;
  const ses = accurintBrowserView.webContents.session;
  await ses.clearStorageData();
  accurintBrowserView.webContents.loadURL('https://secure.accurint.com/app/bps/main');
});

// ── Whooster IPC ───────────────────────────────────────────
const WHOOSTER_LOGIN_URL = 'https://app.whooster.com/#/login';

ipcMain.on('whooster-set-bounds', (_event, bounds) => {
  if (!whoosterBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  };
  lastWhoosterBounds = b;
  if (whoosterViewVisible) {
    whoosterBrowserView.setBounds(b);
  }
});

ipcMain.on('whooster-set-visible', (_event, visible) => {
  if (!whoosterBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  whoosterViewVisible = visible;
  if (visible && lastWhoosterBounds) {
    const currentUrl = whoosterBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === '' || currentUrl === 'about:blank') {
      whoosterBrowserView.webContents.loadURL(WHOOSTER_LOGIN_URL);
    }
    try { mainWindow.addBrowserView(whoosterBrowserView); } catch (_) {}
    whoosterBrowserView.setBounds(lastWhoosterBounds);
  } else if (!visible) {
    whoosterBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(whoosterBrowserView); } catch (_) {}
  }
});

ipcMain.handle('whooster-search-person', async (_event, { firstName, lastName, state, dob }) => {
  if (!whoosterBrowserView) return { success: false, error: 'Whooster not initialized' };
  try {
    const currentUrl = whoosterBrowserView.webContents.getURL();
    if (!currentUrl.includes('whooster.com')) {
      whoosterBrowserView.webContents.loadURL(WHOOSTER_LOGIN_URL);
      await new Promise(resolve => {
        whoosterBrowserView.webContents.once('did-finish-load', resolve);
        setTimeout(resolve, 8000);
      });
    }
    if (firstName || lastName) {
      await new Promise(r => setTimeout(r, 1500));
      // Best-effort: fill any visible first/last-name search inputs. Whooster's
      // post-login search form selectors are unknown, so we use generic
      // attribute matching — may need tuning once real DOM is confirmed.
      await whoosterBrowserView.webContents.executeJavaScript(`
        (function() {
          function setVal(el, val) {
            if (!el || !val) return;
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            nativeSetter.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const fnInput = document.querySelector('input[name*="irst" i], input[id*="irst" i], input[placeholder*="First" i]');
          const lnInput = document.querySelector('input[name*="ast" i], input[id*="ast" i], input[placeholder*="Last" i]');
          const stInput = document.querySelector('select[name*="tate" i], select[id*="tate" i], input[name*="tate" i], input[placeholder*="State" i]');
          setVal(fnInput, ${JSON.stringify(firstName || '')});
          setVal(lnInput, ${JSON.stringify(lastName || '')});
          ${state ? `if (stInput) { setVal(stInput, ${JSON.stringify(state)}); }` : ''}
        })();
      `);
    }
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('whooster-reset', async () => {
  if (!whoosterBrowserView) return;
  const ses = whoosterBrowserView.webContents.session;
  await ses.clearStorageData();
  whoosterBrowserView.webContents.loadURL(WHOOSTER_LOGIN_URL);
});

// ── Vigilant Solutions / Motorola VehicleManager IPC ────────────────
const VIGILANT_LOGIN_URL = 'https://vm.motorolasolutions.com/VM8_Auth/Login/VehicleManager_web';

ipcMain.on('vigilant-set-bounds', (_event, bounds) => {
  if (!vigilantBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
  };
  lastVigilantBounds = b;
  if (vigilantViewVisible) {
    vigilantBrowserView.setBounds(b);
  }
});

ipcMain.on('vigilant-set-visible', (_event, visible) => {
  if (!vigilantBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  vigilantViewVisible = visible;
  if (visible && lastVigilantBounds) {
    const currentUrl = vigilantBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === '' || currentUrl === 'about:blank') {
      vigilantBrowserView.webContents.loadURL(VIGILANT_LOGIN_URL);
    }
    try { mainWindow.addBrowserView(vigilantBrowserView); } catch (_) {}
    vigilantBrowserView.setBounds(lastVigilantBounds);
  } else if (!visible) {
    vigilantBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(vigilantBrowserView); } catch (_) {}
  }
});

// ── ICAC Data System IPC ────────────────────────────────────────────
ipcMain.on('icac-data-system-set-bounds', (_event, bounds) => {
  if (!icacDataSystemBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  if (b.width < 10 || b.height < 10) return;
  lastIcacDataSystemBounds = b;
  if (icacDataSystemViewVisible) icacDataSystemBrowserView.setBounds(b);
});
ipcMain.on('icac-data-system-set-visible', (_event, visible) => {
  if (!icacDataSystemBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  icacDataSystemViewVisible = visible;
  if (visible && lastIcacDataSystemBounds) {
    const currentUrl = icacDataSystemBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === 'about:blank') {
      icacDataSystemBrowserView.webContents.loadURL('https://www.icacdatasystem.com/landing/login');
    }
    try { mainWindow.addBrowserView(icacDataSystemBrowserView); } catch (_) {}
    icacDataSystemBrowserView.setBounds(lastIcacDataSystemBounds);
  } else {
    icacDataSystemBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(icacDataSystemBrowserView); } catch (_) {}
  }
});

// ── ICACCOPS IPC ────────────────────────────────────────────────────
ipcMain.on('icac-cops-set-bounds', (_event, bounds) => {
  if (!icacCopsBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  if (b.width < 10 || b.height < 10) return;
  lastIcacCopsBounds = b;
  if (icacCopsViewVisible) icacCopsBrowserView.setBounds(b);
});
ipcMain.on('icac-cops-set-visible', (_event, visible) => {
  if (!icacCopsBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  icacCopsViewVisible = visible;
  if (visible && lastIcacCopsBounds) {
    const currentUrl = icacCopsBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === 'about:blank') {
      icacCopsBrowserView.webContents.loadURL('https://www.icaccops.com/users?ReturnUrl=%2Fusers%2Fhome');
    }
    try { mainWindow.addBrowserView(icacCopsBrowserView); } catch (_) {}
    icacCopsBrowserView.setBounds(lastIcacCopsBounds);
  } else {
    icacCopsBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(icacCopsBrowserView); } catch (_) {}
  }
});

// ── Gridcop IPC ─────────────────────────────────────────────────────
ipcMain.on('gridcop-set-bounds', (_event, bounds) => {
  if (!gridcopBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  if (b.width < 10 || b.height < 10) return;
  lastGridcopBounds = b;
  if (gridcopViewVisible) gridcopBrowserView.setBounds(b);
});
ipcMain.on('gridcop-set-visible', (_event, visible) => {
  if (!gridcopBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  gridcopViewVisible = visible;
  if (visible && lastGridcopBounds) {
    const currentUrl = gridcopBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === 'about:blank') {
      gridcopBrowserView.webContents.loadURL('https://www.gridcop.com/cb-login');
    }
    try { mainWindow.addBrowserView(gridcopBrowserView); } catch (_) {}
    gridcopBrowserView.setBounds(lastGridcopBounds);
  } else {
    gridcopBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(gridcopBrowserView); } catch (_) {}
  }
});

// ── Callyo IPC ──────────────────────────────────────────────────────
ipcMain.on('callyo-set-bounds', (_event, bounds) => {
  if (!callyoBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  if (b.width < 10 || b.height < 10) return;
  lastCallyoBounds = b;
  if (callyoViewVisible) callyoBrowserView.setBounds(b);
});
ipcMain.on('callyo-set-visible', (_event, visible) => {
  if (!callyoBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  callyoViewVisible = visible;
  if (visible && lastCallyoBounds) {
    const currentUrl = callyoBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === 'about:blank') {
      callyoBrowserView.webContents.loadURL('https://callyo.com/log-in');
    }
    try { mainWindow.addBrowserView(callyoBrowserView); } catch (_) {}
    callyoBrowserView.setBounds(lastCallyoBounds);
  } else {
    callyoBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(callyoBrowserView); } catch (_) {}
  }
});

// ── Outlook Email IPC ───────────────────────────────────────────────
ipcMain.on('outlook-set-bounds', (_event, bounds) => {
  if (!outlookBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  if (b.width < 10 || b.height < 10) return;
  lastOutlookBounds = b;
  if (outlookViewVisible) outlookBrowserView.setBounds(b);
});
ipcMain.on('outlook-set-visible', (_event, visible) => {
  if (!outlookBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  outlookViewVisible = visible;
  if (visible && lastOutlookBounds) {
    const currentUrl = outlookBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === 'about:blank') {
      // Choose the mailbox entry point by account type (personal vs work/school).
      // Personal outlook.com/Hotmail/Live -> outlook.live.com; Microsoft 365
      // work or school -> outlook.office.com. Defaults to work if unset.
      mainWindow.webContents.executeJavaScript(
        `localStorage.getItem('outlookAccountType') || ''`
      ).then(type => {
        const url = (String(type).toLowerCase() === 'personal')
          ? 'https://outlook.live.com/mail/0/'
          : 'https://outlook.office.com/mail/';
        try { outlookBrowserView.webContents.loadURL(url); } catch (_) {}
      }).catch(() => {
        try { outlookBrowserView.webContents.loadURL('https://outlook.office.com/mail/'); } catch (_) {}
      });
    }
    try { mainWindow.addBrowserView(outlookBrowserView); } catch (_) {}
    outlookBrowserView.setBounds(lastOutlookBounds);
  } else {
    outlookBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(outlookBrowserView); } catch (_) {}
  }
});

// ── LeadsOnline IPC ─────────────────────────────────────────────────
ipcMain.on('leads-online-set-bounds', (_event, bounds) => {
  if (!leadsOnlineBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  if (b.width < 10 || b.height < 10) return;
  lastLeadsOnlineBounds = b;
  if (leadsOnlineViewVisible) leadsOnlineBrowserView.setBounds(b);
});
ipcMain.on('leads-online-set-visible', (_event, visible) => {
  if (!leadsOnlineBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  leadsOnlineViewVisible = visible;
  if (visible && lastLeadsOnlineBounds) {
    const currentUrl = leadsOnlineBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === 'about:blank') {
      leadsOnlineBrowserView.webContents.loadURL('https://w4.leadsonline.com/Account/Login');
    }
    try { mainWindow.addBrowserView(leadsOnlineBrowserView); } catch (_) {}
    leadsOnlineBrowserView.setBounds(lastLeadsOnlineBounds);
  } else {
    leadsOnlineBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(leadsOnlineBrowserView); } catch (_) {}
  }
});

// ── ISO ClaimSearch IPC ─────────────────────────────────────────────
ipcMain.on('claim-search-set-bounds', (_event, bounds) => {
  if (!claimSearchBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  if (b.width < 10 || b.height < 10) return;
  lastClaimSearchBounds = b;
  if (claimSearchViewVisible) claimSearchBrowserView.setBounds(b);
});
ipcMain.on('claim-search-set-visible', (_event, visible) => {
  if (!claimSearchBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  claimSearchViewVisible = visible;
  if (visible && lastClaimSearchBounds) {
    const currentUrl = claimSearchBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === 'about:blank') {
      claimSearchBrowserView.webContents.loadURL('https://claimsearch.iso.com');
    }
    try { mainWindow.addBrowserView(claimSearchBrowserView); } catch (_) {}
    claimSearchBrowserView.setBounds(lastClaimSearchBounds);
  } else {
    claimSearchBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(claimSearchBrowserView); } catch (_) {}
  }
});

// ── OSINT Industries IPC ────────────────────────────────────────────
ipcMain.on('osint-industries-set-bounds', (_event, bounds) => {
  if (!osintIndustriesBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  if (b.width < 10 || b.height < 10) return;
  lastOsintIndustriesBounds = b;
  if (osintIndustriesViewVisible) osintIndustriesBrowserView.setBounds(b);
});
ipcMain.on('osint-industries-set-visible', (_event, visible) => {
  if (!osintIndustriesBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  osintIndustriesViewVisible = visible;
  if (visible && lastOsintIndustriesBounds) {
    const currentUrl = osintIndustriesBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === 'about:blank') {
      osintIndustriesBrowserView.webContents.loadURL('https://app.osint.industries/login');
    }
    try { mainWindow.addBrowserView(osintIndustriesBrowserView); } catch (_) {}
    osintIndustriesBrowserView.setBounds(lastOsintIndustriesBounds);
  } else {
    osintIndustriesBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(osintIndustriesBrowserView); } catch (_) {}
  }
});

// ── idiCORE IPC ─────────────────────────────────────────────────────
ipcMain.on('idi-core-set-bounds', (_event, bounds) => {
  if (!idiCoreBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  const b = { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) };
  if (b.width < 10 || b.height < 10) return;
  lastIdiCoreBounds = b;
  if (idiCoreViewVisible) idiCoreBrowserView.setBounds(b);
});
ipcMain.on('idi-core-set-visible', (_event, visible) => {
  if (!idiCoreBrowserView || !mainWindow || mainWindow.isDestroyed()) return;
  idiCoreViewVisible = visible;
  if (visible && lastIdiCoreBounds) {
    const currentUrl = idiCoreBrowserView.webContents.getURL();
    if (!currentUrl || currentUrl === 'about:blank') {
      idiCoreBrowserView.webContents.loadURL('https://login.idicore.com/');
    }
    try { mainWindow.addBrowserView(idiCoreBrowserView); } catch (_) {}
    idiCoreBrowserView.setBounds(lastIdiCoreBounds);
  } else {
    idiCoreBrowserView.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    try { mainWindow.removeBrowserView(idiCoreBrowserView); } catch (_) {}
  }
});

// Generic zoom factor control for the Resource Hub BrowserViews.
// Renderer sends a resource id ('flock' | 'tlo' | 'accurint' | 'vigilant')
// and a zoom factor (0.5 .. 2.0). Persists across visibility toggles
// because we apply directly to the BV's webContents.
ipcMain.on('rh-set-zoom', (_event, payload) => {
  try {
    const { resId, factor } = payload || {};
    const f = Math.max(0.5, Math.min(2.0, parseFloat(factor) || 1));
    let bv = null;
    if (resId === 'flock') bv = flockBrowserView;
    else if (resId === 'tlo') bv = tloBrowserView;
    else if (resId === 'accurint') bv = accurintBrowserView;
    else if (resId === 'whooster') bv = whoosterBrowserView;
    else if (resId === 'vigilant') bv = vigilantBrowserView;
    else if (resId === 'icacDataSystem') bv = icacDataSystemBrowserView;
    else if (resId === 'icacCops') bv = icacCopsBrowserView;
    else if (resId === 'gridcop') bv = gridcopBrowserView;
    else if (resId === 'callyo') bv = callyoBrowserView;
    else if (resId === 'outlook') bv = outlookBrowserView;
    else if (resId === 'leadsOnline') bv = leadsOnlineBrowserView;
    else if (resId === 'claimSearch') bv = claimSearchBrowserView;
    else if (resId === 'osintIndustries') bv = osintIndustriesBrowserView;
    else if (resId === 'idiCore') bv = idiCoreBrowserView;
    else if (isCustomToolId(resId)) {
      const entry = customTools.get(resId);
      bv = entry ? entry.view : null;
    }
    if (bv && bv.webContents && !bv.webContents.isDestroyed()) {
      bv.webContents.setZoomFactor(f);
    }
  } catch (e) {
    console.warn('rh-set-zoom failed:', e);
  }
});

ipcMain.handle('vigilant-search-plate', async (_event, { plate, state }) => {
  if (!vigilantBrowserView) return { success: false, error: 'Vigilant not initialized' };
  try {
    const currentUrl = vigilantBrowserView.webContents.getURL();
    if (!currentUrl.includes('motorolasolutions.com') || currentUrl.includes('Login') || currentUrl.includes('VM8_Auth')) {
      vigilantBrowserView.webContents.loadURL(VIGILANT_LOGIN_URL);
      await new Promise(resolve => {
        vigilantBrowserView.webContents.once('did-finish-load', resolve);
        setTimeout(resolve, 8000);
      });
    }
    if (plate) {
      await new Promise(r => setTimeout(r, 1500));
      await vigilantBrowserView.webContents.executeJavaScript(`
        (function() {
          function setVal(el, val) {
            if (!el || !val) return;
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            nativeSetter.call(el, val);
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }
          const plateInput = document.querySelector('input[name*="late" i], input[id*="late" i], input[placeholder*="Plate" i], input[placeholder*="plate" i]');
          const stateInput = document.querySelector('select[name*="tate" i], select[id*="tate" i]');
          setVal(plateInput, ${JSON.stringify(plate)});
          ${state ? `if (stateInput) { stateInput.value = ${JSON.stringify(state)}; stateInput.dispatchEvent(new Event('change', { bubbles: true })); }` : ''}
        })();
      `);
    }
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('vigilant-reset', async () => {
  if (!vigilantBrowserView) return;
  const ses = vigilantBrowserView.webContents.session;
  await ses.clearStorageData();
  vigilantBrowserView.webContents.loadURL(VIGILANT_LOGIN_URL);
});

// --- GenLogs API Proxy (avoids CORS in renderer) ---
ipcMain.handle('genlogs-request', async (_event, { method, url, headers, body }) => {
  const https = require('https');
  const { URL } = require('url');

  return new Promise((resolve) => {
    try {
      const parsed = new URL(url);
      const options = {
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: method || 'GET',
        headers: headers || {}
      };

      const req = https.request(options, (res) => {
        let data = '';
        res.on('data', (chunk) => data += chunk);
        res.on('end', () => {
          try {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: JSON.parse(data) });
          } catch (e) {
            resolve({ ok: false, status: res.statusCode, body: { detail: 'Failed to parse response' } });
          }
        });
      });

      req.on('error', (e) => {
        resolve({ ok: false, status: 0, body: { detail: e.message } });
      });

      req.setTimeout(30000, () => {
        req.destroy();
        resolve({ ok: false, status: 0, body: { detail: 'Request timed out' } });
      });

      if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
      req.end();
    } catch (e) {
      resolve({ ok: false, status: 0, body: { detail: e.message } });
    }
  });
});

// ─── Google Warrant Parser IPC ──────────────────────────────────────────

const GoogleWarrantParser = require('./modules/google-warrant/google-warrant-parser');
const gwParser = new GoogleWarrantParser();
const gwStore = require('./modules/google-warrant/google-warrant-store');

ipcMain.handle('google-warrant-scan', async (event, { caseNumber }) => {
  try {
    const dirsToScan = [
      path.join(casesDir, caseNumber, 'Evidence'),
      path.join(casesDir, caseNumber, 'Warrants', 'Production')
    ];

    // Per-product ZIP names: <email>.<gaiaId>.<Service>.<Resource>_NNN[.x].zip
    const googlePattern = /\.\d{6,}\.[A-Za-z]\w*\.[A-Za-z]\w*_\d+(?:\.[\w]+)*\.zip$|\.\d+\.(GoogleAccount|GooglePlayStore|Mail|LocationHistory|GoogleChat|Hangouts|GooglePay|Drive)\./i;
    const files = [];

    for (const dir of dirsToScan) {
      if (!fs.existsSync(dir)) continue;
      const scanDir = async (d) => {
        const entries = fs.readdirSync(d, { withFileTypes: true });

        // Check if this directory itself contains Google warrant inner ZIPs
        const innerZips = entries.filter(e => e.isFile() && e.name.toLowerCase().endsWith('.zip') && googlePattern.test(e.name));
        if (innerZips.length >= 2) {
          // This folder IS an extracted Google warrant return — report as a scannable folder
          files.push({
            name: path.basename(d),
            path: d,
            size: entries.filter(e => e.isFile()).reduce((s, e) => {
              try { return s + fs.statSync(path.join(d, e.name)).size; } catch { return s; }
            }, 0),
            isFolder: true
          });
          return; // don't recurse deeper into inner zip files
        }

        for (const entry of entries) {
          const fullPath = path.join(d, entry.name);
          if (entry.isDirectory()) {
            await scanDir(fullPath);
          } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.zip')) {
            // Use file-path detection so warrant returns > 2 GB don't blow
            // the Node Buffer limit. Encrypted files are decrypted to temp
            // by the streaming reader when security is unlocked.
            try {
              const isMatch = await GoogleWarrantParser.isGoogleWarrantZip(fullPath, { security });
              if (isMatch) {
                files.push({
                  name: entry.name,
                  path: fullPath,
                  size: fs.statSync(fullPath).size
                });
              }
            } catch (e) { console.warn('[google-warrant-scan] skipped', fullPath, e.message); }
          }
        }
      };
      await scanDir(dir);
    }

    return { success: true, files };
  } catch (error) {
    console.error('Google warrant scan error:', error);
    return { success: false, error: error.message, files: [] };
  }
});

/**
 * Sibling parts of a split Google return next to the picked ZIP:
 *   <email>.<gaiaId>.<Service>.<Resource>_NNN.zip → every ZIP with the same
 *   "<email>.<gaiaId>." prefix;  <prod#>-<YYYYMMDD>-<n>.zip → same "<prod#>-<date>-".
 * Large returns are dozens of ZIPs; importing one of them used to give
 * partial evidence.  Returns the picked path first, then the rest (sorted).
 */
function _gwSiblingParts(filePath) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  let m = base.match(/^(.+?\.\d{6,}\.)[A-Za-z]\w*\.[A-Za-z]\w*_\d+(?:\.[\w]+)*\.zip$/i);
  if (!m) m = base.match(/^(\d+-\d{8}-)\d+\.zip$/i);
  if (!m) return [filePath];
  const prefix = m[1].toLowerCase();
  let names = [];
  try { names = fs.readdirSync(dir); } catch (_) { return [filePath]; }
  const out = [];
  for (const n of names.sort()) {
    if (!/\.zip$/i.test(n) || !n.toLowerCase().startsWith(prefix) || n === base) continue;
    const full = path.join(dir, n);
    try { if (fs.statSync(full).isFile()) out.push(full); } catch (_) {}
    if (out.length >= 5000) break;
  }
  return [filePath].concat(out);
}

ipcMain.handle('google-warrant-import', async (event, { filePath, filePaths, caseNumber, siblings } = {}) => {
  try {
    // Parts of one return: several picked together, or the picked ZIP plus
    // its sibling parts in the same folder.
    let parts = Array.isArray(filePaths) ? filePaths.filter(p => typeof p === 'string' && p) : [];
    if (!parts.length && typeof filePath === 'string' && filePath) parts = [filePath];
    parts = Array.from(new Set(parts.map(p => path.resolve(p))));
    if (!parts.length) throw new Error('No file selected');
    filePath = parts[0];
    const stat = fs.statSync(filePath);
    let siblingsAdded = 0;
    if (parts.length === 1 && !stat.isDirectory() && siblings !== false) {
      parts = _gwSiblingParts(filePath);
      siblingsAdded = parts.length - 1;
      if (siblingsAdded) console.log(`[google-warrant] ${siblingsAdded} sibling part(s) of ${path.basename(filePath)} added`);
    }
    const extraPaths = parts.slice(1);
    // Fingerprint the original alongside the parse (Source Validation).
    // A folder of Google's per-product ZIPs is fingerprinted as a folder;
    // a split return as all of its parts.
    const fingerprintP = _sourceFingerprint(extraPaths.length ? { path: filePath, extraPaths } : { path: filePath });

    // Build a media output root for any GooglePhotos.PhotoResourceLegal / video
    // payloads the parser encounters. Without this, large binary attachments
    // would be dropped (their per-file size makes base64-inline unworkable).
    let mediaRoot = null;
    if (caseNumber) {
      mediaRoot = path.join(casesDir, caseNumber, 'Evidence', 'google-warrant');
      try { fs.mkdirSync(mediaRoot, { recursive: true }); } catch (_) {}
    }

    if (stat.isDirectory()) {
      // Folder of extracted inner ZIPs. The parser walks the folder and opens
      // each ZIP straight from disk. (It used to read every file into memory
      // and re-zip the folder in one Buffer — that is what crashed VIPER on
      // large returns.)
      console.log('[google-warrant] folder import:', path.basename(filePath));
    }
    const input = filePath;

    // Large returns: e-mails + location points go to a per-import SQLite
    // store under the case, not into the import record (IPC + localStorage).
    let writer = null;
    let storeDir = null;
    let storeKey = null;
    if (mediaRoot) {
      storeDir = path.join(mediaRoot, '_store');
      // A split return gets the same store whichever of its parts was picked.
      storeKey = gwStore.storeKeyFor(extraPaths.length ? parts.slice().sort()[0] : filePath);
      try { writer = gwStore.openWriter(storeDir, storeKey); }
      catch (e) { console.error('[google-warrant] store unavailable, keeping data inline:', e.message); writer = null; }
    }
    let sizeMB = 0;
    try { sizeMB = stat.isDirectory() ? 0 : Math.round(stat.size / 1048576); } catch (_) {}
    _crashMark('google-warrant:import-start', { kind: stat.isDirectory() ? 'folder' : (extraPaths.length ? 'parts' : 'zip'), sizeMB, parts: parts.length });
    let data;
    try {
      data = await gwParser.parseOuterZip(input, {
        security,
        mediaRoot,
        inputName: path.basename(filePath).replace(/\.zip$/i, ''),
        extraPaths,
        sink: writer ? writer.sink : null,
        storeDir: writer ? storeDir : null,
        storeKey: writer ? writer.overflowKey : null,   // overflow is staged, swapped in by finish()
        onMark: _crashMark,
      });
      if (writer) {
        writer.finish();
        gwStore.attachToResult(data, writer);
      }
    } catch (e) {
      if (writer) writer.abort();
      throw e;
    }
    _crashMark('google-warrant:import-done', {
      emails: data && data.store ? data.store.emailCount : (data && data.emails ? data.emails.length : 0),
      locations: data && data.store ? data.store.locationCount : (data && data.locationRecords ? data.locationRecords.length : 0),
    });
    if (data) data.sourceIntegrity = await fingerprintP;
    return { success: true, data, parts, siblingsAdded };
  } catch (error) {
    console.error('Google warrant import error:', error);
    try { if (crashLog) crashLog.error('google-warrant import failed', error); } catch (_) {}
    return { success: false, error: _gwReadableError(error) };
  }
});

function _gwReadableError(error) {
  const msg = String((error && error.message) || error || 'Unknown error');
  const code = error && error.code;
  if (code === 'ENOSPC' || /ENOSPC/.test(msg)) return 'The disk is full. Free up space on the case drive (and the C: drive, which holds temporary files) and try again.';
  if (code === 'ERR_FS_FILE_TOO_LARGE' || /File size .* is greater than/i.test(msg)) return 'A file in this return is too large to read in one piece. Please send the crash log (Settings → Crash Log) to VIPER support.';
  if (/heap|allocation failed|Invalid string length|Array buffer allocation/i.test(msg)) return 'VIPER ran out of memory reading this return. Please send the crash log (Settings → Crash Log) to VIPER support.';
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return 'A file in this return is locked or not readable (' + code + '). Close other programs using it and try again.';
  return msg;
}

// ─── Google Warrant SQLite store reads (large returns) ──────────────────
function _gwStoreDir(caseNumber) {
  if (!caseNumber || /[\\/]|\.\./.test(String(caseNumber))) throw new Error('Invalid case number');
  return path.join(casesDir, String(caseNumber), 'Evidence', 'google-warrant', '_store');
}

ipcMain.handle('google-warrant-emails-page', async (event, { caseNumber, keys, offset, limit, q } = {}) => {
  try {
    return { success: true, ...gwStore.readEmailPage(_gwStoreDir(caseNumber), { keys, offset, limit, q }) };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('google-warrant-email', async (event, { caseNumber, key, seq, id } = {}) => {
  try {
    const email = gwStore.getEmail(_gwStoreDir(caseNumber), { key, seq, id });
    return email ? { success: true, email } : { success: false, error: 'E-mail not found' };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('google-warrant-locations', async (event, { caseNumber, keys, offset, limit, sample } = {}) => {
  try {
    return { success: true, ...gwStore.readLocations(_gwStoreDir(caseNumber), { keys, offset, limit, sample }) };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('google-warrant-overflow-page', async (event, { caseNumber, keys, label, offset, limit, q } = {}) => {
  try {
    return { success: true, ...gwStore.readOverflow(_gwStoreDir(caseNumber), { keys, label, offset, limit, q }) };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('google-warrant-store-stats', async (event, { caseNumber, keys } = {}) => {
  try {
    return { success: true, ...gwStore.storeStats(_gwStoreDir(caseNumber), keys) };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('google-warrant-store-delete', async (event, { caseNumber, keys } = {}) => {
  try {
    return { success: true, deleted: gwStore.deleteStores(_gwStoreDir(caseNumber), keys) };
  } catch (e) { return { success: false, error: e.message }; }
});

// ─── Crash log (Settings → Crash Log) ───────────────────────────────────
ipcMain.handle('crash-log-info', async () => {
  try {
    if (!crashLog) return { success: false, error: 'Crash log is not running' };
    let dumps = 0;
    try { dumps = _crashLogLib.countDumps(fs, app.getPath('crashDumps')); } catch (_) {}
    return { success: true, ...crashLog.info(), dumps };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('crash-log-open-folder', async () => {
  try {
    if (!crashLog) return { success: false, error: 'Crash log is not running' };
    const err = await shell.openPath(crashLog.logDir);
    return err ? { success: false, error: err } : { success: true };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('crash-log-export', async (event) => {
  try {
    if (!crashLog) return { success: false, error: 'Crash log is not running' };
    const stamp = new Date().toISOString().slice(0, 10);
    const win = require('electron').BrowserWindow.fromWebContents(event.sender);
    const res = await dialog.showSaveDialog(win, {
      title: 'Save VIPER crash log',
      defaultPath: path.join(app.getPath('desktop'), `VIPER-crash-log-${app.getVersion()}-${stamp}.txt`),
      filters: [{ name: 'Text', extensions: ['txt'] }],
    });
    if (res.canceled || !res.filePath) return { success: false, canceled: true };
    let dumps = 0;
    try { dumps = _crashLogLib.countDumps(fs, app.getPath('crashDumps')); } catch (_) {}
    const header = `VIPER ${app.getVersion()} crash log — exported ${new Date().toISOString()}\n` +
      `Windows ${require('os').release()} · ${Math.round(require('os').totalmem() / 1073741824)} GB RAM · portable=${!!isPortable} · native crash dumps on this PC: ${dumps}\n\n`;
    fs.writeFileSync(res.filePath, header + crashLog.exportText());
    return { success: true, filePath: res.filePath };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('crash-log-clear', async () => {
  try {
    if (!crashLog) return { success: false, error: 'Crash log is not running' };
    crashLog.clear();
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
});

// ─── Google Warrant media read (base64) — for image thumbnails ──────────
ipcMain.handle('google-warrant-read-media', async (event, { caseNumber, relPath }) => {
  try {
    if (!caseNumber || !relPath) return { success: false, error: 'Missing caseNumber or relPath' };
    const root = path.join(casesDir, caseNumber, 'Evidence', 'google-warrant');
    const normRel = path.normalize(relPath).replace(/^[\\/]+/, '');
    if (normRel.startsWith('..')) return { success: false, error: 'Invalid relative path' };
    const fullPath = path.join(root, normRel);
    const resolvedRoot = path.resolve(root);
    if (!path.resolve(fullPath).startsWith(resolvedRoot)) {
      return { success: false, error: 'Path traversal blocked' };
    }
    if (!fs.existsSync(fullPath)) return { success: false, error: 'File not found: ' + relPath };
    let buf = fs.readFileSync(fullPath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) {
      buf = security.decryptBuffer(buf);
    }
    // Quick magic-byte → mime detection (same set as datapilot-read-media)
    let mimeType = 'application/octet-stream';
    if (buf.length > 1 && buf[0] === 0xFF && buf[1] === 0xD8) mimeType = 'image/jpeg';
    else if (buf.length > 1 && buf[0] === 0x89 && buf[1] === 0x50) mimeType = 'image/png';
    else if (buf.length > 7 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) mimeType = 'video/mp4';
    else if (buf.length > 5 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) mimeType = 'image/gif';
    else if (buf.length > 11 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) mimeType = 'image/webp';
    else {
      const ext = path.extname(fullPath).toLowerCase();
      const map = {
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
        '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic',
        '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
        '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
        '.pdf': 'application/pdf'
      };
      if (map[ext]) mimeType = map[ext];
    }
    return { success: true, data: buf.toString('base64'), mimeType, size: buf.length, fileName: path.basename(fullPath) };
  } catch (error) {
    console.error('Google warrant read-media error:', error);
    return { success: false, error: error.message };
  }
});

// ─── Google Warrant streamable URL — for videos / large originals ───────
ipcMain.handle('google-warrant-get-media-url', async (event, { caseNumber, relPath }) => {
  try {
    if (!caseNumber || !relPath) return { success: false, error: 'Missing caseNumber or relPath' };
    const root = path.join(casesDir, caseNumber, 'Evidence', 'google-warrant');
    const normRel = path.normalize(relPath).replace(/^[\\/]+/, '');
    if (normRel.startsWith('..')) return { success: false, error: 'Invalid relative path' };
    const fullPath = path.join(root, normRel);
    const resolvedRoot = path.resolve(root);
    if (!path.resolve(fullPath).startsWith(resolvedRoot)) {
      return { success: false, error: 'Path traversal blocked' };
    }
    if (!fs.existsSync(fullPath)) return { success: false, error: 'File not found' };
    let servePath = fullPath;
    let isTemp = false;
    if (security && security.isUnlocked()) {
      const fd = fs.openSync(fullPath, 'r');
      const head = Buffer.alloc(64);
      try { fs.readSync(fd, head, 0, 64, 0); } finally { fs.closeSync(fd); }
      if (security.isEncryptedBuffer(head)) {
        const buf = fs.readFileSync(fullPath);
        const decrypted = security.decryptBuffer(buf);
        const tempDir = path.join(app.getPath('temp'), 'viper-view-google-warrant');
        fs.mkdirSync(tempDir, { recursive: true });
        const tempName = `${Date.now()}_${path.basename(fullPath)}`;
        servePath = path.join(tempDir, tempName);
        fs.writeFileSync(servePath, decrypted);
        isTemp = true;
      }
    }
    const stat = fs.statSync(servePath);
    // Reuse the datapilot token store + viper-media:// protocol — they're path-agnostic.
    const token = _datapilotIssueMediaToken(servePath);
    return { success: true, fileUrl: `viper-media://m/${token}`, sizeBytes: stat.size, isTemp, fileName: path.basename(fullPath) };
  } catch (error) {
    console.error('Google warrant get-media-url error:', error);
    return { success: false, error: error.message };
  }
});

// ─── Google Warrant: open an extracted file in its Windows program / show it ─
// (Drive files are no longer inlined as base64 — they live on disk under the case.)
ipcMain.handle('google-warrant-open-media', async (event, { caseNumber, relPath, reveal } = {}) => {
  try {
    if (!caseNumber || !relPath || /[\\/]|\.\./.test(String(caseNumber))) return { success: false, error: 'Missing caseNumber or relPath' };
    const root = path.resolve(path.join(casesDir, String(caseNumber), 'Evidence', 'google-warrant'));
    const normRel = path.normalize(String(relPath)).replace(/^[\\/]+/, '');
    const fullPath = path.resolve(root, normRel);
    if (normRel.startsWith('..') || !fullPath.startsWith(root + path.sep)) return { success: false, error: 'Path traversal blocked' };
    if (!fs.existsSync(fullPath)) return { success: false, error: 'File not found' };
    if (reveal) { shell.showItemInFolder(fullPath); return { success: true }; }
    // Suspect-supplied files: never launch executables / scripts / web pages.
    if (!gwStore.canOpenDirectly(fullPath)) return { success: false, error: 'VIPER does not open this kind of file directly. Use Show in folder.' };
    let openPath = fullPath;
    if (security && security.isUnlocked()) {
      const fd = fs.openSync(fullPath, 'r');
      const head = Buffer.alloc(64);
      try { fs.readSync(fd, head, 0, 64, 0); } finally { fs.closeSync(fd); }
      if (security.isEncryptedBuffer(head)) {
        const tempDir = path.join(app.getPath('temp'), 'viper-view-google-warrant');
        fs.mkdirSync(tempDir, { recursive: true });
        openPath = path.join(tempDir, `${Date.now()}_${path.basename(fullPath)}`);
        fs.writeFileSync(openPath, security.decryptBuffer(fs.readFileSync(fullPath)));
      }
    }
    const err = await shell.openPath(openPath);
    return err ? { success: false, error: err } : { success: true };
  } catch (error) {
    console.error('Google warrant open-media error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('google-warrant-pick-file', async (event, opts) => {
  opts = opts || {};
  const result = await dialog.showOpenDialog(mainWindow, opts.folder ? {
    title: 'Select the folder holding the Google return ZIPs',
    properties: ['openDirectory'],
  } : {
    title: 'Select Google Warrant Return ZIP(s) — select every part of a split return',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'ZIP Archives', extensions: ['zip'] }]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  // One pick → a path (older renderers expect a string); several → an array.
  return result.filePaths.length === 1 ? result.filePaths[0] : result.filePaths.slice();
});

// ─── META Warrant IPC ───────────────────────────────────────────────────
// Facebook / Instagram returns are parsed page by page into an on-disk store
// under <case>/Evidence/MetaWarrant/returns/<key>/ (modules/meta-warrant/
// meta-warrant-service.js).  The renderer keeps a light record and asks for
// one page of items at a time — a 22-page Instagram return with ~800 media
// files cannot live in localStorage or travel over IPC as base64.

const _metaService = require('./modules/meta-warrant/meta-warrant-service').createService({
  casesDir: () => casesDir,
  security: () => security,
  tempDir: path.join(app.getPath('temp'), 'viper-view-meta-warrant'),
  issueToken: (absPath) => _datapilotIssueMediaToken(absPath),
  fingerprint: (spec) => _sourceFingerprint(spec)
});
_metaService.clearTemp();

const _metaErr = (error) => ({ success: false, error: (error && error.message) || String(error), locked: !!(error && error.code === 'VIPER_LOCKED') });

ipcMain.handle('meta-warrant-scan', async (event, { caseNumber } = {}) => {
  try {
    return { success: true, files: await _metaService.scan(caseNumber) };
  } catch (error) {
    console.error('META warrant scan error:', error);
    return Object.assign(_metaErr(error), { files: [] });
  }
});

ipcMain.handle('meta-warrant-import', async (event, req = {}) => {
  const sender = event.sender;
  const caseNumber = req.caseNumber;
  let last = 0;
  const onProgress = (p) => {
    // Pages report one by one; media every 10 files.  Cap at ~10/s anyway.
    const now = Date.now();
    if (p.phase !== 'done' && p.done !== p.total && now - last < 100) return;
    last = now;
    try { if (!sender.isDestroyed()) sender.send('meta-warrant-import-progress', Object.assign({ caseNumber }, p)); } catch (_) {}
  };
  try {
    const record = await _metaService.importReturn({ caseNumber, sourcePath: req.sourcePath || req.filePath, storeKey: req.storeKey }, onProgress);
    return { success: true, record };
  } catch (error) {
    console.error('META warrant import error:', error);
    return _metaErr(error);
  }
});

ipcMain.handle('meta-warrant-pick-file', async () => {
  const result = await pickProductionFileOrFolder({
    title: 'Select Meta Warrant Return (ZIP or Folder)',
    filterName: 'Meta Warrant Return'
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  const picked = result.filePaths[0];
  let isFolder = false;
  try { isFolder = fs.statSync(picked).isDirectory(); } catch (e) { /* leave false */ }
  return { path: picked, isFolder };
});

ipcMain.handle('meta-warrant-overview', async (event, { caseNumber, storeKey } = {}) => {
  try {
    const overview = _metaService.overview(caseNumber, storeKey);
    return overview ? { success: true, overview } : { success: false, missing: true, error: 'This return is no longer on disk. Re-import it.' };
  } catch (error) { return _metaErr(error); }
});

ipcMain.handle('meta-warrant-query', async (event, { caseNumber, storeKey, req } = {}) => {
  try {
    return Object.assign({ success: true }, _metaService.query(caseNumber, storeKey, req));
  } catch (error) { return _metaErr(error); }
});

ipcMain.handle('meta-warrant-media-url', async (event, { caseNumber, storeKey, ref } = {}) => {
  try {
    const r = _metaService.mediaUrl(caseNumber, storeKey, ref);
    return r.found ? Object.assign({ success: true }, r) : { success: false, error: 'Media file not found' };
  } catch (error) { return _metaErr(error); }
});

ipcMain.handle('meta-warrant-list-stores', async (event, { caseNumber } = {}) => {
  try {
    return { success: true, stores: _metaService.list(caseNumber) };
  } catch (error) { return Object.assign(_metaErr(error), { stores: [] }); }
});

ipcMain.handle('meta-warrant-delete-store', async (event, { caseNumber, storeKey } = {}) => {
  try {
    _metaService.remove(caseNumber, storeKey);
    return { success: true };
  } catch (error) { return _metaErr(error); }
});

ipcMain.handle('meta-warrant-read-media', async (event, { filePath }) => {
  try {
    if (!fs.existsSync(filePath)) return { success: false, error: 'File not found' };
    let buf = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) {
      buf = security.decryptBuffer(buf);
    }
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap = {
      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
      '.gif': 'image/gif', '.mp4': 'video/mp4', '.webm': 'video/webm'
    };
    return {
      success: true,
      data: buf.toString('base64'),
      mimeType: mimeMap[ext] || 'application/octet-stream'
    };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── KIK Warrant Parser IPC ────────────────────────────────────────────

const KikWarrantParser = require('./modules/kik-warrant/kik-warrant-parser');
const kkParser = new KikWarrantParser();

ipcMain.handle('kik-warrant-scan', async (event, { caseNumber }) => {
  try {
    const dirsToScan = [
      path.join(casesDir, caseNumber, 'Evidence'),
      path.join(casesDir, caseNumber, 'Warrants', 'Production')
    ];

    const files = [];

    for (const dir of dirsToScan) {
      if (!fs.existsSync(dir)) continue;
      const scanDir = async (d) => {
        const entries = fs.readdirSync(d, { withFileTypes: true });
        for (const entry of entries) {
          const fullPath = path.join(d, entry.name);
          if (entry.isDirectory()) {
            await scanDir(fullPath);
          } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.zip')) {
            try {
              const isMatch = await KikWarrantParser.isKikWarrantZip(fullPath, { security });
              if (isMatch) {
                files.push({
                  name: entry.name,
                  path: fullPath,
                  size: fs.statSync(fullPath).size
                });
              }
            } catch (e) { /* not a valid zip or encrypted, skip */ }
          }
        }
      };
      await scanDir(dir);
    }

    return { success: true, files };
  } catch (error) {
    console.error('KIK warrant scan error:', error);
    return { success: false, error: error.message, files: [] };
  }
});

ipcMain.handle('kik-warrant-import', async (event, { filePath, caseNumber }) => {
  try {
    // Single-pass: parse + extract content to disk simultaneously.
    // Pass the file path (not a Buffer) so warrant returns > 2 GB are
    // streamed by node-stream-zip rather than blowing Node's Buffer limit.
    const extractDir = caseNumber
      ? path.join(casesDir, caseNumber, 'Evidence', 'KikWarrant', 'content')
      : null;
    // Fingerprint the original alongside the parse (Source Validation).
    const fingerprintP = _sourceFingerprint({ path: filePath });
    const data = await kkParser.parseZip(filePath, {
      extractDir,
      security: security && security.isUnlocked() ? security : null
    });
    if (data) data.sourceIntegrity = await fingerprintP;

    const extractedCount = extractDir
      ? Object.values(data.contentFiles).filter(f => f.diskPath).length
      : 0;
    if (extractedCount > 0) {
      console.log(`KIK warrant: extracted ${extractedCount} media files to ${extractDir}`);
    }

    return { success: true, data };
  } catch (error) {
    console.error('KIK warrant import error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('kik-warrant-pick-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select KIK Warrant Return ZIP',
    properties: ['openFile'],
    filters: [{ name: 'ZIP Archives', extensions: ['zip'] }]
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('kik-warrant-read-media', async (event, { filePath }) => {
  try {
    if (!fs.existsSync(filePath)) return { success: false, error: 'File not found' };
    let buf = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) {
      buf = security.decryptBuffer(buf);
    }
    // Detect mime from magic bytes
    let mimeType = 'application/octet-stream';
    if (buf[0] === 0xFF && buf[1] === 0xD8) mimeType = 'image/jpeg';
    else if (buf[0] === 0x89 && buf[1] === 0x50) mimeType = 'image/png';
    else if (buf.length > 7 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) mimeType = 'video/mp4';
    else {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
      else if (ext === '.png') mimeType = 'image/png';
      else if (ext === '.mp4') mimeType = 'video/mp4';
      else if (ext === '.gif') mimeType = 'image/gif';
    }
    return { success: true, data: buf.toString('base64'), mimeType };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── Snapchat Warrant Parser IPC ────────────────────────────────────────

const SnapchatWarrantParser = require('./modules/snapchat-warrant/snapchat-warrant-parser');
const swParser = new SnapchatWarrantParser();

/**
 * Scan Evidence/ and Warrants/Production/ for Snapchat warrant data.
 * Detects BOTH unzipped folders AND .zip archives containing Snapchat
 * production part-folders (those with conversations.csv + Snapchat preamble).
 */
ipcMain.handle('snapchat-warrant-scan', async (event, { caseNumber }) => {
  try {
    const dirsToScan = [
      path.join(casesDir, caseNumber, 'Evidence'),
      path.join(casesDir, caseNumber, 'Warrants', 'Production')
    ];

    const files = [];
    const seen = new Set();

    for (const dir of dirsToScan) {
      if (!fs.existsSync(dir)) continue;

      const scanDir = async (d, depth) => {
        if (depth > 5) return; // safety cap (deeper for nested Evidence groups)
        let entries;
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
        for (const entry of entries) {
          const fullPath = path.join(d, entry.name);
          if (seen.has(fullPath)) continue;

          if (entry.isFile() && entry.name.toLowerCase().endsWith('.zip')) {
            try {
              // Streaming detection — handles encrypted + > 2 GB transparently.
              const detected = await SnapchatWarrantParser.isSnapchatWarrantZip(fullPath, { security });
              if (detected) {
                seen.add(fullPath);
                files.push({
                  name: entry.name,
                  path: fullPath,
                  size: fs.statSync(fullPath).size,
                  isFolder: false
                });
              }
            } catch (e) { /* skip */ }
          } else if (entry.isDirectory()) {
            // Check if THIS directory is itself a Snapchat production
            if (SnapchatWarrantParser.isSnapchatWarrantFolder(fullPath)) {
              seen.add(fullPath);
              files.push({
                name: entry.name,
                path: fullPath,
                size: 0,
                isFolder: true
              });
              // Don't descend further into a confirmed production folder
              continue;
            }
            await scanDir(fullPath, depth + 1);
          }
        }
      };
      await scanDir(dir, 0);
    }

    return { success: true, files };
  } catch (error) {
    console.error('Snapchat warrant scan error:', error);
    return { success: false, error: error.message, files: [] };
  }
});

ipcMain.handle('snapchat-warrant-import', async (event, { filePath, caseNumber, isFolder }) => {
  try {
    const extractDir = caseNumber
      ? path.join(casesDir, caseNumber, 'Evidence', 'SnapchatWarrant')
      : null;
    if (extractDir && !fs.existsSync(extractDir)) fs.mkdirSync(extractDir, { recursive: true });

    let data;
    let fingerprintP = null;
    if (isFolder) {
      data = await swParser.parseFolder(filePath, { extractDir, security });
    } else {
      fingerprintP = _sourceFingerprint({ path: filePath });
      // Pass file path directly — the streaming reader handles VIPENC
      // decryption transparently and supports ZIP64 (no 2 GB cap).
      data = await swParser.parseZip(filePath, { extractDir, security });
    }

    // Source Validation: a production picked as ONE part folder pulls in its
    // sibling part folders (see parseFolder). Record them so a later search
    // of "the original" covers the same files the import read.
    if (isFolder) {
      const extra = [];
      const parent = path.dirname(filePath);
      for (const pt of (data && data.parts) || []) {
        const n = pt && pt.partFolder;
        if (!n || n === '__root__' || n === path.basename(filePath)) continue;
        const cand = path.join(parent, n);
        try {
          if (cand !== filePath && fs.existsSync(cand) && fs.statSync(cand).isDirectory()) extra.push(cand);
        } catch (_) {}
      }
      if (extra.length) data.sourceExtraPaths = extra;
      fingerprintP = _sourceFingerprint({ path: filePath, extraPaths: extra });
    }
    data.sourceIntegrity = await fingerprintP;

    return { success: true, data };
  } catch (error) {
    console.error('Snapchat warrant import error:', error);
    return { success: false, error: error.message };
  }
});

/**
 * Pick a warrant production that may arrive either as a .zip or as an
 * already-extracted folder.
 *
 * DO NOT go back to properties: ['openFile', 'openDirectory'].  Electron
 * documents that on Windows and Linux an open dialog cannot be both a file
 * selector and a directory selector — it silently shows a DIRECTORY-ONLY
 * picker.  Shipping that meant no Windows user could ever select a ZIP for
 * Discord, Snapchat or X; the bug reached two agencies as "the module will
 * not let me import the file zipped, only unzipped works".
 *
 * macOS handles the combined dialog properly, so keep the one-step flow there.
 */
async function pickProductionFileOrFolder({ title, filterName }) {
  if (process.platform === 'darwin') {
    return dialog.showOpenDialog(mainWindow, {
      title,
      properties: ['openFile', 'openDirectory'],
      filters: [{ name: filterName, extensions: ['zip'] }]
    });
  }
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    buttons: ['ZIP archive\u2026', 'Extracted folder\u2026', 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    title,
    message: title,
    detail: 'Windows cannot show files and folders in a single dialog. Choose which one you are importing.'
  });
  if (response === 2) return { canceled: true, filePaths: [] };
  if (response === 0) {
    return dialog.showOpenDialog(mainWindow, {
      title,
      properties: ['openFile'],
      filters: [
        { name: filterName, extensions: ['zip'] },
        { name: 'All files', extensions: ['*'] }
      ]
    });
  }
  return dialog.showOpenDialog(mainWindow, { title, properties: ['openDirectory'] });
}

ipcMain.handle('snapchat-warrant-pick-file', async () => {
  const result = await pickProductionFileOrFolder({
    title: 'Select Snapchat Warrant Production (ZIP or Folder)',
    filterName: 'Snapchat Warrant Production'
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  const picked = result.filePaths[0];
  let isFolder = false;
  try {
    isFolder = fs.statSync(picked).isDirectory();
  } catch (e) { /* leave false */ }
  return { path: picked, isFolder };
});

ipcMain.handle('snapchat-warrant-read-media', async (event, { filePath }) => {
  try {
    if (!fs.existsSync(filePath)) return { success: false, error: 'File not found' };
    let buf = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) {
      buf = security.decryptBuffer(buf);
    }
    let mimeType = 'application/octet-stream';
    if (buf[0] === 0xFF && buf[1] === 0xD8) mimeType = 'image/jpeg';
    else if (buf[0] === 0x89 && buf[1] === 0x50) mimeType = 'image/png';
    else if (buf.length > 7 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) mimeType = 'video/mp4';
    else if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') mimeType = 'image/webp';
    else {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
      else if (ext === '.png') mimeType = 'image/png';
      else if (ext === '.mp4') mimeType = 'video/mp4';
      else if (ext === '.gif') mimeType = 'image/gif';
      else if (ext === '.webp') mimeType = 'image/webp';
      else if (ext === '.webm') mimeType = 'video/webm';
      else if (ext === '.mov') mimeType = 'video/quicktime';
    }
    return { success: true, data: buf.toString('base64'), mimeType };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

/**
 * On-disk persistence for the Snapchat Warrant module.
 *
 * A Snapchat production (tens of thousands of messages + geo rows + a media
 * index) serialized to JSON routinely exceeds the renderer's ~5 MB localStorage
 * quota, which made every setItem throw. The visible symptoms were: flags could
 * not be set, and the whole import vanished whenever the user left the tab — so
 * they had to re-import and lost their place. The full payload now lives in a
 * per-case JSON file in userData; the renderer keeps only a tiny metadata index
 * in localStorage for the few synchronous readers (module badge counts,
 * Warrant Author subject harvesting).
 */
function _snapchatStoreDir() {
  const dir = path.join(app.getPath('userData'), 'snapchat-warrant-store');
  try { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}
function _snapchatStorePath(caseId) {
  const safe = String(caseId == null ? '' : caseId).replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown';
  return path.join(_snapchatStoreDir(), `snapchat_${safe}.json`);
}

ipcMain.handle('snapchat-warrant-load-data', async (event, { caseId } = {}) => {
  try {
    const fp = _snapchatStorePath(caseId);
    if (!fs.existsSync(fp)) return { success: true, data: null };
    return { success: true, data: fs.readFileSync(fp, 'utf8') };
  } catch (error) {
    console.error('Snapchat warrant load-data error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('snapchat-warrant-save-data', async (event, { caseId, json } = {}) => {
  try {
    if (typeof json !== 'string') return { success: false, error: 'json must be a string' };
    const fp = _snapchatStorePath(caseId);
    const tmp = fp + '.tmp';
    // Temp file + rename so a crash mid-write cannot corrupt the store.
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, fp);
    return { success: true, bytes: Buffer.byteLength(json, 'utf8') };
  } catch (error) {
    console.error('Snapchat warrant save-data error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('snapchat-warrant-delete-data', async (event, { caseId } = {}) => {
  try {
    const fp = _snapchatStorePath(caseId);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    try { if (fs.existsSync(fp + '.tmp')) fs.unlinkSync(fp + '.tmp'); } catch (_) {}
    return { success: true };
  } catch (error) {
    console.error('Snapchat warrant delete-data error:', error);
    return { success: false, error: error.message };
  }
});

// ─── X / Twitter Warrant Parser IPC ─────────────────────────────────
const XWarrantParser = require('./modules/x-warrant/x-warrant-parser');
const xwParser = new XWarrantParser();

// Scan Evidence/ and Warrants/Production/ for X productions (ZIP or folder),
// plus Evidence items added as LINKS (reference-only — files stay on the
// drive/folder they came from). The renderer passes those paths in
// `extraPaths` from viperCaseEvidence.
const _xwInspectCache = new Map(); // path -> { key, res }
async function _xwInspectZip(fullPath) {
  let st; try { st = fs.statSync(fullPath); } catch (e) { return null; }
  const key = `${st.size}:${st.mtimeMs}:${!!(security && security.isUnlocked && security.isUnlocked())}`;
  const hit = _xwInspectCache.get(fullPath);
  if (hit && hit.key === key) return hit.res;
  const res = await XWarrantParser.inspectZip(fullPath, { security });
  _xwInspectCache.set(fullPath, { key, res });
  return res;
}

ipcMain.handle('x-warrant-scan', async (event, { caseNumber, extraPaths }) => {
  try {
    const files = [];
    const seen = new Set();
    const norm = (p) => String(p).replace(/[\\/]+$/, '').toLowerCase();
    const considerZip = async (fullPath, source) => {
      const res = await _xwInspectZip(fullPath);
      if (!res || !res.isX) return;
      seen.add(norm(fullPath));
      let size = 0; try { size = fs.statSync(fullPath).size; } catch (e) { /* ignore */ }
      files.push({ name: path.basename(fullPath), path: fullPath, size, isFolder: false,
        encrypted: !!res.encrypted, nested: !!res.nested, source });
    };
    const scanDir = async (d, depth, source) => {
      if (depth > 5) return;
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const entry of entries) {
        const fullPath = path.join(d, entry.name);
        if (seen.has(norm(fullPath))) continue;
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.zip')) {
          try { await considerZip(fullPath, source); } catch (e) { /* skip */ }
        } else if (entry.isDirectory()) {
          if (XWarrantParser.isXWarrantFolder(fullPath)) {
            seen.add(norm(fullPath));
            files.push({ name: entry.name, path: fullPath, size: 0, isFolder: true, source });
            continue;
          }
          await scanDir(fullPath, depth + 1, source);
        }
      }
    };
    if (caseNumber) {
      for (const dir of [path.join(casesDir, caseNumber, 'Evidence'), path.join(casesDir, caseNumber, 'Warrants', 'Production')]) {
        if (fs.existsSync(dir)) await scanDir(dir, 0, 'case');
      }
    }
    for (const p of (Array.isArray(extraPaths) ? extraPaths.slice(0, 200) : [])) {
      if (typeof p !== 'string' || !p || seen.has(norm(p))) continue;
      let st; try { st = fs.statSync(p); } catch (e) { continue; } // drive unplugged / moved
      if (st.isDirectory()) {
        if (XWarrantParser.isXWarrantFolder(p)) {
          seen.add(norm(p));
          files.push({ name: path.basename(p), path: p, size: 0, isFolder: true, source: 'evidence-link' });
        } else {
          await scanDir(p, 3, 'evidence-link'); // the linked folder + two levels
        }
      } else if (st.isFile() && /\.zip$/i.test(p)) {
        try { await considerZip(p, 'evidence-link'); } catch (e) { /* skip */ }
      }
    }
    return { success: true, files };
  } catch (error) {
    console.error('X warrant scan error:', error);
    return { success: false, error: error.message, files: [] };
  }
});

ipcMain.handle('x-warrant-import', async (event, { filePath, caseNumber, isFolder, password }) => {
  try {
    const extractDir = caseNumber
      ? path.join(casesDir, caseNumber, 'Evidence', 'XWarrant')
      : null;
    if (extractDir && !fs.existsSync(extractDir)) fs.mkdirSync(extractDir, { recursive: true });
    // Fingerprint the original alongside the parse (Source Validation).
    const fingerprintP = _sourceFingerprint({ path: filePath });
    let data;
    // The ZIP password (if any) is used for this parse only — never stored or logged.
    if (isFolder) data = await xwParser.parseFolder(filePath, { extractDir, security });
    else data = await xwParser.parseZip(filePath, { extractDir, security, password: password || null });
    if (data) data.sourceIntegrity = await fingerprintP;
    return { success: true, data };
  } catch (error) {
    console.error('X warrant import error:', error && error.code ? `${error.code}: ${error.message}` : error);
    return { success: false, error: error.message, code: (error && error.code) || null };
  }
});

ipcMain.handle('x-warrant-pick-file', async () => {
  const result = await pickProductionFileOrFolder({
    title: 'Select X / Twitter Production (ZIP or Folder)',
    filterName: 'X Warrant Production'
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  const picked = result.filePaths[0];
  let isFolder = false;
  try { isFolder = fs.statSync(picked).isDirectory(); } catch (e) { /* leave false */ }
  return { path: picked, isFolder };
});

ipcMain.handle('x-warrant-read-media', async (event, { filePath }) => {
  try {
    if (!fs.existsSync(filePath)) return { success: false, error: 'File not found' };
    let buf = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) buf = security.decryptBuffer(buf);
    let mimeType = 'application/octet-stream';
    if (buf[0] === 0xFF && buf[1] === 0xD8) mimeType = 'image/jpeg';
    else if (buf[0] === 0x89 && buf[1] === 0x50) mimeType = 'image/png';
    else if (buf.length > 7 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) mimeType = 'video/mp4';
    else if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') mimeType = 'image/webp';
    else {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
      else if (ext === '.png') mimeType = 'image/png';
      else if (ext === '.mp4') mimeType = 'video/mp4';
      else if (ext === '.gif') mimeType = 'image/gif';
      else if (ext === '.webp') mimeType = 'image/webp';
      else if (ext === '.webm') mimeType = 'video/webm';
      else if (ext === '.mov') mimeType = 'video/quicktime';
    }
    return { success: true, data: buf.toString('base64'), mimeType };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── BitTorrent (Torrential Downpour) tab IPC ───────────────────────
require('./modules/bittorrent/bt-main').register({
  ipcMain, dialog,
  getMainWindow: () => mainWindow,
  getCasesDir: () => casesDir,
  getSecurity: () => security,
  restoreFocus,
  sourceFingerprint: (spec) => _sourceFingerprint(spec),
  encryptMaxBytes: EVIDENCE_ENCRYPT_MAX_BYTES,
  // Phase 4 viewer: bt-main guards the path (Download folder of this case's import).
  mediaUrl: (p) => _mediaUrlForCheckedPath(p),
  videoPlayback: _videoPlayback
});

// ── warrant-media-url (start) ──
// Streamable viper-media:// URL for a file the Snapchat / KIK / X importers
// extracted under cases/<n>/Evidence/<Dir>/. Used for video thumbnails and
// playback so a whole video is never base64'd across IPC. Only those three
// evidence folders are allowed; the renderer never learns a new path.
const WARRANT_MEDIA_DIRS = ['snapchatwarrant', 'kikwarrant', 'xwarrant'];
const WARRANT_MEDIA_DECRYPT_MAX = 1024 * 1024 * 1024; // 1 GB
const _warrantMediaTemp = new Map(); // source path → { tmp, mtimeMs, size }
function _warrantMediaCheckPath(filePath, root) {
  if (!filePath || typeof filePath !== 'string' || !root) return null;
  const base = path.resolve(root);
  const full = path.resolve(filePath);
  if (!full.toLowerCase().startsWith(base.toLowerCase() + path.sep)) return null;
  const parts = full.slice(base.length + 1).split(/[\\/]+/);
  // <case>/Evidence/<Dir>/.../<file>
  if (parts.length < 4 || parts.some(p => !p || p === '..' || p === '.')) return null;
  if (parts[1].toLowerCase() !== 'evidence') return null;
  if (!WARRANT_MEDIA_DIRS.includes(parts[2].toLowerCase())) return null;
  return full;
}
ipcMain.handle('warrant-media-url', async (event, { filePath } = {}) => {
  try {
    const full = _warrantMediaCheckPath(filePath, casesDir);
    if (!full) return { success: false, error: 'Path not allowed' };
    return _mediaUrlForCheckedPath(full);
  } catch (error) {
    return { success: false, error: error.message };
  }
});
// Token URL for a path the caller has ALREADY guarded (warrant tabs, BitTorrent tab).
function _mediaUrlForCheckedPath(full) {
  try {
    let st;
    try { st = fs.statSync(full); } catch (_) { return { success: false, error: 'File not found' }; }
    if (!st.isFile()) return { success: false, error: 'Not a file' };
    let servePath = full;
    if (security && security.isUnlocked()) {
      const fd = fs.openSync(full, 'r');
      const head = Buffer.alloc(64);
      try { fs.readSync(fd, head, 0, 64, 0); } finally { fs.closeSync(fd); }
      if (security.isEncryptedBuffer(head)) {
        const prev = _warrantMediaTemp.get(full);
        if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && fs.existsSync(prev.tmp)) {
          servePath = prev.tmp;
        } else {
          if (st.size > WARRANT_MEDIA_DECRYPT_MAX) return { success: false, error: 'File too large to preview' };
          const tempDir = path.join(app.getPath('temp'), 'viper-view-warrant-media');
          fs.mkdirSync(tempDir, { recursive: true });
          const tmp = path.join(tempDir, crypto.randomBytes(8).toString('hex') + path.extname(full).toLowerCase());
          fs.writeFileSync(tmp, security.decryptBuffer(fs.readFileSync(full)));
          _warrantMediaTemp.set(full, { tmp, mtimeMs: st.mtimeMs, size: st.size });
          servePath = tmp;
        }
      }
    }
    const token = _datapilotIssueMediaToken(servePath);
    return { success: true, fileUrl: `viper-media://m/${token}` };
  } catch (error) {
    return { success: false, error: error.message };
  }
}
app.on('will-quit', () => {
  for (const { tmp } of _warrantMediaTemp.values()) { try { fs.unlinkSync(tmp); } catch (_) {} }
  _warrantMediaTemp.clear();
});
// ── warrant-media-url (end) ──

// ── warrant-video (start) ──
// Playback copies + ffmpeg thumbnails for videos in the Snapchat / KIK / X
// tabs (path-guarded like warrant-media-url) and the Meta tab (by store ref).
// { op:'play'|'thumb', filePath? | caseNumber+storeKey+ref, jobId?, size? }
function _warrantVideoSource(a) {
  if (a.filePath) return _warrantMediaCheckPath(a.filePath, casesDir);
  if (a.storeKey && a.ref != null && a.caseNumber != null) {
    try { return _metaService.mediaSource(String(a.caseNumber), String(a.storeKey), String(a.ref)); } catch (_) { return null; }
  }
  return null;
}
ipcMain.handle('warrant-video', async (event, args) => {
  const a = args || {};
  const filePath = _warrantVideoSource(a);
  if (!filePath) return { success: false, reason: 'not-allowed', error: 'This file cannot be played here.' };
  if (a.op === 'thumb') return _videoPlayback.thumb({ filePath, size: a.size, anyExt: true });
  const sender = event.sender;
  const jobId = String(a.jobId || '').slice(0, 64);
  return _videoPlayback.prepare({
    filePath, anyExt: true,
    onProgress: (p) => { try { if (!sender.isDestroyed()) sender.send('video-playback-progress', Object.assign({ jobId }, p)); } catch (_) {} },
  });
});
// ── warrant-video (end) ──

// ─── Discord Warrant Parser IPC ─────────────────────────────────────

const DiscordWarrantParser = require('./modules/discord-warrant/discord-warrant-parser');
const dwParser = new DiscordWarrantParser();

/**
 * Scan Evidence/ and Warrants/Production/ for Discord Data Package warrant returns.
 * Detects both unzipped folders and .zip archives.
 */
// Evidence items added as LINKS ("Reference only" — e.g. a ZIP over the
// Field Security size ceiling) stay where they were; the renderer passes
// those paths in `extraPaths` from viperCaseEvidence.
ipcMain.handle('discord-warrant-scan', async (event, { caseNumber, extraPaths } = {}) => {
  try {
    const dirsToScan = caseNumber ? [
      path.join(casesDir, caseNumber, 'Evidence'),
      path.join(casesDir, caseNumber, 'Warrants', 'Production')
    ] : [];

    const isFileEncrypted = (filePath) => {
      try {
        const fd = fs.openSync(filePath, 'r');
        const head = Buffer.alloc(6);
        fs.readSync(fd, head, 0, 6, 0);
        fs.closeSync(fd);
        return head.equals(Buffer.from('VIPENC'));
      } catch (e) { return false; }
    };

    // Filename / folder name hints (used when we can't open the ZIP — e.g. encrypted + locked)
    const looksLikeDiscord = (name) => /discord|discrub|^package(?:\.zip)?$/i.test(name || '');

    const files = [];
    const seen = new Set();
    const norm = (p) => String(p).replace(/[\\/]+$/, '').toLowerCase();
    const debug = {
      casesDir,
      caseNumber,
      scannedDirs: [],
      candidates: [],   // every .zip we considered, with reason
      securityState: {
        present: !!security,
        enabled: !!(security && security.isEnabled && security.isEnabled()),
        unlocked: !!(security && security.isUnlocked && security.isUnlocked())
      }
    };

    const considerZip = async (fullPath, source) => {
      if (seen.has(norm(fullPath))) return;
      const name = path.basename(fullPath);
      const parentDir = path.basename(path.dirname(fullPath));
      const cand = { path: fullPath, parent: parentDir, source, encrypted: false, detected: false, reason: '' };
      try {
        const enc = isFileEncrypted(fullPath);
        cand.encrypted = enc;
        if (enc && !(security && security.isUnlocked && security.isUnlocked())) {
          // Can't open — fall back to filename / parent-folder hint
          if (looksLikeDiscord(parentDir) || looksLikeDiscord(name)) {
            cand.detected = true;
            cand.reason = 'encrypted-locked, hint:' + parentDir + '/' + name;
          } else {
            cand.reason = 'encrypted-locked, no hint';
          }
        } else {
          // Streaming detection — handles encrypted-unlocked + > 2 GB transparently.
          try {
            cand.detected = await DiscordWarrantParser.isDiscordWarrantZip(fullPath, { security });
            cand.reason = cand.detected ? (enc ? 'decrypted+matched' : 'matched') : (enc ? 'decrypted+nomatch' : 'nomatch');
          } catch (e) {
            cand.reason = (enc ? 'decrypt-error:' : 'open-error:') + e.message;
          }
          // Fall back to hint for unencrypted partial productions too
          if (!enc && !cand.detected && (looksLikeDiscord(parentDir) || looksLikeDiscord(name))) {
            cand.detected = true;
            cand.reason = 'fallback hint:' + parentDir + '/' + name;
          }
        }
        debug.candidates.push(cand);
        if (cand.detected) {
          seen.add(norm(fullPath));
          files.push({
            name,
            path: fullPath,
            size: fs.statSync(fullPath).size,
            isFolder: false,
            source,
            encryptedLocked: enc && !(security && security.isUnlocked && security.isUnlocked())
          });
        }
      } catch (e) {
        cand.reason = 'error:' + e.message;
        debug.candidates.push(cand);
      }
    };
    const scanDir = async (d, depth, source) => {
      if (depth > 5) return;
      let entries;
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const entry of entries) {
        const fullPath = path.join(d, entry.name);
        if (seen.has(norm(fullPath))) continue;

        if (entry.isFile() && entry.name.toLowerCase().endsWith('.zip')) {
          await considerZip(fullPath, source);
        } else if (entry.isDirectory()) {
          if (DiscordWarrantParser.isDiscordWarrantFolder(fullPath)) {
            seen.add(norm(fullPath));
            files.push({
              name: entry.name,
              path: fullPath,
              size: 0,
              isFolder: true,
              source
            });
            continue;
          }
          await scanDir(fullPath, depth + 1, source);
        }
      }
    };

    for (const dir of dirsToScan) {
      const exists = fs.existsSync(dir);
      debug.scannedDirs.push({ dir, exists });
      if (!exists) continue;
      await scanDir(dir, 0, 'case');
    }

    // Linked ("Reference only") Evidence: a ZIP, or a folder (checked
    // itself, then two levels down — a linked drive root is not walked).
    for (const p of (Array.isArray(extraPaths) ? extraPaths.slice(0, 200) : [])) {
      if (typeof p !== 'string' || !p || seen.has(norm(p))) continue;
      let st; try { st = fs.statSync(p); } catch (e) { debug.scannedDirs.push({ dir: p, exists: false, linked: true }); continue; }
      debug.scannedDirs.push({ dir: p, exists: true, linked: true });
      if (st.isDirectory()) {
        if (DiscordWarrantParser.isDiscordWarrantFolder(p)) {
          seen.add(norm(p));
          files.push({ name: path.basename(p), path: p, size: 0, isFolder: true, source: 'evidence-link' });
        } else {
          await scanDir(p, 3, 'evidence-link');
        }
      } else if (st.isFile() && /\.zip$/i.test(p)) {
        await considerZip(p, 'evidence-link');
      }
    }

    console.log('[discord-warrant-scan]', JSON.stringify(debug, null, 2));
    return { success: true, files, debug };
  } catch (error) {
    console.error('Discord warrant scan error:', error);
    return { success: false, error: error.message, files: [] };
  }
});

// One import at a time.  A concurrent second import doubles peak memory and
// two MessageWriters would fight over the same .db file.
let dwImportInFlight = false;

ipcMain.handle('discord-warrant-import', async (event, { filePath, caseNumber, isFolder }) => {
  if (dwImportInFlight) {
    return { success: false, error: 'A Discord import is already running. Wait for it to finish.' };
  }
  dwImportInFlight = true;
  let writer = null;
  try {
    const extractDir = caseNumber
      ? path.join(casesDir, caseNumber, 'Evidence', 'DiscordWarrant')
      : null;
    if (extractDir && !fs.existsSync(extractDir)) fs.mkdirSync(extractDir, { recursive: true });

    // The 2.36 GB / ~5.8M-message return cannot be parsed into memory at all:
    // rows stream straight from the CSV into SQLite and never accumulate.
    // Under LAZY_MESSAGE_THRESHOLD the parser keeps everything inline and the
    // writer ends up holding a store nobody reads — cheap, and it means one
    // code path.  See modules/discord-warrant/discord-warrant-db.js.
    const storeKey = dwStore.storeKeyFor(filePath);
    const baseDir = caseNumber ? dwBaseDir(caseNumber) : null;
    if (baseDir) {
      try {
        writer = new dwDb.MessageWriter(baseDir, storeKey);
      } catch (err) {
        console.error('[discord-warrant] could not open message store, importing inline:', err);
        writer = null;
      }
    }

    const parseOpts = { extractDir, security, messageSink: writer };
    // Fingerprint the original alongside the parse (Source Validation).
    // Streams the file, so even a multi-GB return adds no memory.
    const fingerprintP = _sourceFingerprint({ path: filePath });
    const data = isFolder
      ? await dwParser.parseFolder(filePath, parseOpts)
      // Pass file path directly — streaming reader handles VIPENC decryption
      // transparently and supports ZIP64 (no 2 GB cap).
      : await dwParser.parseZip(filePath, parseOpts);

    if (writer) {
      try {
        const res = writer.finish({ source: filePath, caseNumber: String(caseNumber || '') });
        console.log(`[discord-warrant] store ${storeKey}: ${res.messageCount} row(s), ${res.channelCount} channel(s), ${res.dbBytes} bytes`);
        if (data && data._lazy) {
          data._storeKey = storeKey;
          data._store = 'sqlite';
        }
      } catch (err) {
        console.error('[discord-warrant] store finish failed:', err);
        try { writer.abort(); } catch (_) {}
        if (data && data._lazy) {
          // Bodies were dropped on the floor to keep memory flat and now have
          // nowhere to live.  Say so loudly rather than showing empty threads.
          data._storeError = err.message;
        }
      }
      writer = null;
    }

    // Pre-5.1.8 fallback: no DB (no case number) but a six-figure payload —
    // shard to JSON as 5.1.7 did rather than push 500 MB across IPC.
    const msgCount = (data && data.stats && data.stats.messageCount) || 0;
    if (!data._storeKey && caseNumber && msgCount > dwStore.LAZY_MESSAGE_THRESHOLD) {
      try {
        const res = dwStore.shardChannels(data, dwBaseDir(caseNumber), storeKey);
        data._storeKey = storeKey;
        data._store = 'shards';
        console.log(`[discord-warrant] sharded ${res.written} channel(s), ${res.failed.length} failed -> ${res.dir}`);
      } catch (err) {
        console.error('[discord-warrant] sharding failed, returning inline payload:', err);
        data._lazy = false;
        data._shardError = err.message;
      }
    }

    if (data) data.sourceIntegrity = await fingerprintP;
    return { success: true, data };
  } catch (error) {
    if (writer) { try { writer.abort(); } catch (_) {} }
    console.error('Discord warrant import error:', error);
    return { success: false, error: error.message };
  } finally {
    dwImportInFlight = false;
  }
});

// ── Bulk store for parsed Discord returns ──────────────────────────────
// See modules/discord-warrant/discord-warrant-store.js for the measurements
// behind this: a real return is ~500 MB of heap and 134 MB of JSON, so past
// LAZY_MESSAGE_THRESHOLD the message bodies never cross the IPC boundary.
const dwStore = require('./modules/discord-warrant/discord-warrant-store');
const dwDb = require('./modules/discord-warrant/discord-warrant-db');

function dwBaseDir(caseNumber) {
  if (!caseNumber) return null;
  const dir = path.join(casesDir, String(caseNumber), 'Evidence', 'DiscordWarrant');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

ipcMain.handle('discord-warrant-save-store', async (event, { caseNumber, payload }) => {
  try {
    const dir = dwBaseDir(caseNumber);
    if (!dir) return { success: false, error: 'No case number' };
    const res = dwStore.saveIndex(dir, payload);
    return { success: true, bytes: res.bytes };
  } catch (error) {
    console.error('discord-warrant-save-store error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('discord-warrant-load-store', async (event, { caseNumber }) => {
  try {
    const dir = dwBaseDir(caseNumber);
    return { success: true, payload: dir ? dwStore.loadIndex(dir) : null };
  } catch (error) {
    console.error('discord-warrant-load-store error:', error);
    return { success: false, error: error.message, payload: null };
  }
});

// One channel's messages, for a return whose bodies were sharded at import.
// 5.1.8 writes SQLite; 5.1.7 wrote one JSON file per channel.  Old cases must
// keep opening, so the DB is tried first and the shards are the fallback.
ipcMain.handle('discord-warrant-read-channel', async (event, { caseNumber, storeKey, channelId }) => {
  try {
    const dir = dwBaseDir(caseNumber);
    if (!dir) return { success: false, error: 'No case number', messages: [] };
    try {
      const info = dwDb.channelInfo(dir, storeKey, channelId);
      if (info) {
        // A 2.4M-message channel will not fit in a renderer array — the UI is
        // expected to page instead.  readAll throws past its cap.
        const messages = dwDb.readAll(dir, storeKey, channelId);
        return { success: true, messages, total: info.count, source: 'sqlite' };
      }
    } catch (err) {
      return { success: false, error: err.message, messages: [], tooLarge: true };
    }
    const messages = dwStore.readChannel(dir, storeKey, channelId);
    if (messages === null) return { success: false, error: 'Channel not in case store', messages: [] };
    return { success: true, messages, total: messages.length, source: 'shards' };
  } catch (error) {
    console.error('discord-warrant-read-channel error:', error);
    return { success: false, error: error.message, messages: [] };
  }
});

// Windowed read.  Channels past the paging threshold never load whole.
ipcMain.handle('discord-warrant-read-page', async (event, { caseNumber, storeKey, channelId, offset, limit }) => {
  try {
    const dir = dwBaseDir(caseNumber);
    if (!dir) return { success: false, error: 'No case number', messages: [] };
    const info = dwDb.channelInfo(dir, storeKey, channelId);
    if (info) {
      const page = dwDb.readPage(dir, storeKey, channelId, offset | 0, Math.max(1, limit | 0));
      return { success: true, source: 'sqlite', ...page };
    }
    // 5.1.7 shards: slice in main so the renderer still never sees the whole
    // channel, even though main had to read it.
    const all = dwStore.readChannel(dir, storeKey, channelId);
    if (all === null) return { success: false, error: 'Channel not in case store', messages: [] };
    const off = Math.max(0, Math.min(offset | 0, all.length));
    const lim = Math.max(1, limit | 0);
    return {
      success: true, source: 'shards', total: all.length,
      offset: off, limit: lim, messages: all.slice(off, off + lim)
    };
  } catch (error) {
    console.error('discord-warrant-read-page error:', error);
    return { success: false, error: error.message, messages: [] };
  }
});

// Search runs in main so a multi-million-row channel never crosses IPC.
ipcMain.handle('discord-warrant-search-channel', async (event, { caseNumber, storeKey, channelId, query, cap }) => {
  try {
    const dir = dwBaseDir(caseNumber);
    if (!dir) return { success: false, error: 'No case number', matches: [] };
    const info = dwDb.channelInfo(dir, storeKey, channelId);
    if (info) {
      const res = dwDb.searchChannel(dir, storeKey, channelId, query, cap || 500);
      return { success: true, source: 'sqlite', ...res };
    }
    const all = dwStore.readChannel(dir, storeKey, channelId);
    if (all === null) return { success: false, error: 'Channel not in case store', matches: [] };
    const needle = String(query || '').toLowerCase();
    const max = cap || 500;
    const matches = [];
    let truncated = false;
    for (let i = 0; i < all.length; i++) {
      const m = all[i];
      const hay = `${m.contents || ''} ${m.username || ''}`.toLowerCase();
      if (needle && hay.includes(needle)) {
        if (matches.length >= max) { truncated = true; break; }
        matches.push(Object.assign({ ord: i }, m));
      }
    }
    return { success: true, source: 'shards', matches, truncated, scanned: all.length };
  } catch (error) {
    console.error('discord-warrant-search-channel error:', error);
    return { success: false, error: error.message, matches: [] };
  }
});

ipcMain.handle('discord-warrant-delete-store', async (event, { caseNumber, storeKey }) => {
  try {
    const dir = dwBaseDir(caseNumber);
    if (dir) {
      try { dwDb.deleteStore(dir, storeKey); } catch (err) { console.error('dwDb.deleteStore:', err); }
      dwStore.deleteStore(dir, storeKey);
    }
    return { success: true };
  } catch (error) {
    console.error('discord-warrant-delete-store error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('discord-warrant-pick-file', async () => {
  const result = await pickProductionFileOrFolder({
    title: 'Select Discord Warrant Return (ZIP or Folder)',
    filterName: 'Discord Warrant Return'
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  const picked = result.filePaths[0];
  let isFolder = false;
  try { isFolder = fs.statSync(picked).isDirectory(); } catch (e) { /* leave false */ }
  return { path: picked, isFolder };
});

ipcMain.handle('discord-warrant-read-media', async (event, { filePath }) => {
  try {
    if (!fs.existsSync(filePath)) return { success: false, error: 'File not found' };
    let buf = fs.readFileSync(filePath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) {
      buf = security.decryptBuffer(buf);
    }
    let mimeType = 'application/octet-stream';
    if (buf[0] === 0xFF && buf[1] === 0xD8) mimeType = 'image/jpeg';
    else if (buf[0] === 0x89 && buf[1] === 0x50) mimeType = 'image/png';
    else if (buf.length > 7 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) mimeType = 'video/mp4';
    else if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') mimeType = 'image/webp';
    else {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
      else if (ext === '.png') mimeType = 'image/png';
      else if (ext === '.gif') mimeType = 'image/gif';
      else if (ext === '.webp') mimeType = 'image/webp';
      else if (ext === '.mp4') mimeType = 'video/mp4';
    }
    return { success: true, data: buf.toString('base64'), mimeType };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// ─── Datapilot Parser IPC ────────────────────────────────────────────

const DatapilotParser = require('./modules/datapilot/datapilot-parser');
const dpParser = new DatapilotParser();

/**
 * Scan the case Evidence tree for Datapilot folders (CSV or DPX).
 * Returns folders with their detected format for UI labeling.
 */
ipcMain.handle('datapilot-scan', async (event, { caseNumber }) => {
  try {
    const dirsToScan = [
      path.join(casesDir, caseNumber, 'Evidence'),
      path.join(casesDir, caseNumber, 'Datapilot'),
      path.join(casesDir, caseNumber)
    ];
    const seen = new Set();
    const folders = [];
    for (const dir of dirsToScan) {
      if (!fs.existsSync(dir)) continue;
      const found = DatapilotParser.scanForDatapilotFolders(dir, 6);
      for (const entry of found) {
        // Backward compat: scan may return string or {folderPath, format}
        const fPath = typeof entry === 'string' ? entry : entry.folderPath;
        const fmt   = typeof entry === 'string' ? (DatapilotParser.detectFormat ? DatapilotParser.detectFormat(fPath) : 'csv') : entry.format;
        if (seen.has(fPath)) continue;
        seen.add(fPath);
        folders.push({
          name: path.basename(fPath),
          path: fPath,
          parent: path.dirname(fPath),
          format: fmt || 'csv'
        });
      }
    }
    return { success: true, folders };
  } catch (error) {
    console.error('Datapilot scan error:', error);
    return { success: false, error: error.message, folders: [] };
  }
});

/**
 * Open a folder picker so the user can manually point to a Datapilot folder.
 * Accepts either a Datapilot folder directly OR any ancestor folder — in the
 * latter case we recursively scan for Datapilot exports beneath it and return
 * all candidates for the renderer to disambiguate.
 */
ipcMain.handle('datapilot-pick-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Datapilot Export Folder (CSV or DPX)',
    properties: ['openDirectory']
  });
  restoreFocus();
  if (result.canceled || !result.filePaths.length) return null;
  const picked = result.filePaths[0];

  // Direct hit: the picked folder itself is a Datapilot export.
  if (DatapilotParser.isDatapilotFolder(picked)) {
    const fmt = DatapilotParser.detectFormat ? DatapilotParser.detectFormat(picked) : 'csv';
    return {
      success: true,
      path: picked,
      name: path.basename(picked),
      format: fmt || 'csv',
      candidates: [{ path: picked, name: path.basename(picked), parent: path.dirname(picked), format: fmt || 'csv' }]
    };
  }

  // Indirect hit: scan beneath the picked folder for any Datapilot exports.
  let scanned = [];
  try {
    scanned = DatapilotParser.scanForDatapilotFolders(picked, 6) || [];
  } catch (e) {
    console.error('datapilot-pick-folder scan error:', e);
  }
  const candidates = scanned.map(entry => {
    const fPath = typeof entry === 'string' ? entry : entry.folderPath;
    const fmt   = typeof entry === 'string' ? (DatapilotParser.detectFormat ? DatapilotParser.detectFormat(fPath) : 'csv') : entry.format;
    return {
      path: fPath,
      name: path.basename(fPath),
      parent: path.dirname(fPath),
      format: fmt || 'csv'
    };
  });

  if (candidates.length === 0) {
    return {
      success: false,
      error: 'No Datapilot export found at or beneath the selected folder. Looking for either Summary_CaseAndAcquisitionInformation.csv (CSV format) or dptData.db (DPX format).'
    };
  }

  // Single candidate → behave like a direct pick.
  if (candidates.length === 1) {
    return {
      success: true,
      path: candidates[0].path,
      name: candidates[0].name,
      format: candidates[0].format,
      candidates
    };
  }

  // Multiple candidates → renderer presents a picker.
  return {
    success: true,
    multipleFound: true,
    candidates
  };
});

/**
 * Parse a Datapilot folder (CSV or DPX). Returns the structured data for the renderer.
 */
// The files a Datapilot export is read from, relative to its folder.
function _datapilotIndexFiles(folderPath) {
  const out = [];
  const add = (sub) => {
    let names = [];
    try { names = fs.readdirSync(sub ? path.join(folderPath, sub) : folderPath, { withFileTypes: true }); } catch (_) { return; }
    for (const d of names) {
      if (!d.isFile()) continue;
      if (/\.csv$/i.test(d.name) || (!sub && /^dptData\.db$/i.test(d.name))) out.push(sub ? sub + '/' + d.name : d.name);
    }
  };
  add(''); add('AppData'); add('DeletedData');
  return out.sort().slice(0, 256);
}

ipcMain.handle('datapilot-import', async (event, { folderPath }) => {
  try {
    if (!folderPath) return { success: false, error: 'No folder path provided' };
    if (!DatapilotParser.isDatapilotFolder(folderPath)) {
      return { success: false, error: 'Not a Datapilot folder (no Summary CSV or dptData.db found)' };
    }
    // Fingerprint only the files VIPER actually reads (the CSV index files
    // and dptData.db) — the export's pictures and videos can run to
    // gigabytes and are never parsed. Taken alongside the parse; it never
    // fails the import.
    const fingerprintP = _sourceFingerprint({ path: folderPath, hashOnly: _datapilotIndexFiles(folderPath) });
    const data = await dpParser.parseFolder(folderPath);
    if (data) data.sourceIntegrity = await fingerprintP;
    return { success: true, data };
  } catch (error) {
    console.error('Datapilot import error:', error);
    return { success: false, error: error.message };
  }
});

/**
 * On-disk persistence for the Datapilot module.
 *
 * A full phone extraction (messages + contacts + media metadata + EXIF +
 * appDataIndex) serialized to JSON routinely exceeds the browser's ~5 MB
 * localStorage quota — which was throwing
 *   "Failed to execute 'setItem' on 'Storage': ... exceeded the quota".
 * So the full parsed payload is written to a per-case JSON file in userData
 * instead. (The renderer still keeps a tiny metadata-only index in
 * localStorage for the badge counts / forensic-link pickers that read it
 * synchronously.)
 */
function _datapilotStoreDir() {
  const dir = path.join(app.getPath('userData'), 'datapilot-store');
  try { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return dir;
}
function _datapilotStorePath(caseId) {
  const safe = String(caseId == null ? '' : caseId).replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown';
  return path.join(_datapilotStoreDir(), `datapilot_${safe}.json`);
}

ipcMain.handle('datapilot-load-data', async (event, { caseId } = {}) => {
  try {
    const fp = _datapilotStorePath(caseId);
    if (!fs.existsSync(fp)) return { success: true, data: null };
    const raw = fs.readFileSync(fp, 'utf8');
    return { success: true, data: raw };
  } catch (error) {
    console.error('Datapilot load-data error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('datapilot-save-data', async (event, { caseId, json } = {}) => {
  try {
    if (typeof json !== 'string') return { success: false, error: 'json must be a string' };
    const fp = _datapilotStorePath(caseId);
    const tmp = fp + '.tmp';
    // Write to a temp file then rename so a crash mid-write can't corrupt the store.
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, fp);
    return { success: true, bytes: Buffer.byteLength(json, 'utf8') };
  } catch (error) {
    console.error('Datapilot save-data error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('datapilot-delete-data', async (event, { caseId } = {}) => {
  try {
    const fp = _datapilotStorePath(caseId);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    try { if (fs.existsSync(fp + '.tmp')) fs.unlinkSync(fp + '.tmp'); } catch (_) {}
    return { success: true };
  } catch (error) {
    console.error('Datapilot delete-data error:', error);
    return { success: false, error: error.message };
  }
});

/**
 * Lightweight check — does a folder path exist + look like a Datapilot folder?
 * Used by the Datapilot tab's auto-scan to flag unreachable references without
 * walking the entire tree (which is what `datapilot-folder-size` does).
 */
ipcMain.handle('datapilot-folder-exists', async (event, { folderPath }) => {
  try {
    if (!folderPath) return { success: false, exists: false, isDatapilot: false };
    let exists = false;
    try { exists = fs.existsSync(folderPath); } catch (_) { exists = false; }
    let isDatapilot = false;
    if (exists) {
      try { isDatapilot = DatapilotParser.isDatapilotFolder(folderPath); } catch (_) {}
    }
    return { success: true, exists, isDatapilot };
  } catch (error) {
    return { success: false, error: error.message, exists: false, isDatapilot: false };
  }
});

/**
 * Measure total size + file count of a folder tree (synchronously walks).
 * Returns { totalBytes, fileCount }. Used to warn the user before copy.
 */
ipcMain.handle('datapilot-folder-size', async (event, { folderPath }) => {
  try {
    if (!folderPath || !fs.existsSync(folderPath)) {
      return { success: false, error: 'Folder not found' };
    }
    let totalBytes = 0;
    let fileCount = 0;
    const walk = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        try {
          if (ent.isDirectory()) walk(full);
          else if (ent.isFile()) {
            const st = fs.statSync(full);
            totalBytes += st.size;
            fileCount++;
          }
        } catch (_) { /* skip unreadable */ }
      }
    };
    walk(folderPath);
    return { success: true, totalBytes, fileCount };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

/**
 * Copy an entire Datapilot extraction folder into the case Evidence directory
 * so it travels with DA exports. Honors Field Security encryption.
 *
 * Reports progress via 'datapilot-copy-progress' on the sender's webContents.
 *   { phase: 'copy', filesDone, fileCount, bytesDone, totalBytes, currentFile }
 *
 * Returns { success, destPath, fileCount, totalBytes }
 */
ipcMain.handle('datapilot-copy-to-evidence', async (event, { caseNumber, evidenceTag, sourcePath, jobId }) => {
  let signal = null;
  const written = [];   // files this call created — removed again if it fails or is cancelled
  try {
    if (!caseNumber || !evidenceTag || !sourcePath) {
      return { success: false, error: 'Missing caseNumber, evidenceTag, or sourcePath' };
    }
    if (!fs.existsSync(sourcePath)) {
      return { success: false, error: 'Source folder no longer exists: ' + sourcePath };
    }
    if (jobId) signal = _evidenceCopy.beginJob(jobId).signal;

    // Sanitize tag for filesystem use
    const safeTag = _evidenceFolderLib.safeSegment(evidenceTag) || `datapilot_${Date.now()}`;
    const destRoot = path.join(casesDir, caseNumber, 'Evidence', safeTag);
    await fs.promises.mkdir(destRoot, { recursive: true });

    // Count first (async walk, never blocks the main process) so the progress UI knows the total.
    const listing = await _listEvidenceFolder(sourcePath, event);
    const allFiles = listing.files.map(f => ({ src: f.path, rel: f.relativePath, size: f.size }));
    const totalBytes = allFiles.reduce((s, f) => s + (f.size || 0), 0);
    await _evidenceCopy.ensureSpace(destRoot, totalBytes);

    const send = _evidenceCopy.progressSender(event, 'datapilot-copy-progress', jobId ? { jobId } : {});
    send({ phase: 'start', filesDone: 0, fileCount: allFiles.length, bytesDone: 0, totalBytes }, true);

    let bytesDone = 0;
    const encryptOn = security && security.isEnabled() && security.isUnlocked();
    const ENCRYPT_IN_MEMORY_MAX = 256 * 1024 * 1024;

    for (let i = 0; i < allFiles.length; i++) {
      if (signal && signal.aborted) throw _evidenceCopy.cancelledError();
      const f = allFiles[i];
      const dest = path.join(destRoot, f.rel);
      const base = bytesDone;
      const report = (done) => send({
        phase: 'copy', filesDone: i, fileCount: allFiles.length,
        bytesDone: base + done, totalBytes, currentFile: f.rel
      });

      if (encryptOn && f.size <= ENCRYPT_IN_MEMORY_MAX) {
        // Field Security: read+encrypt+write in memory (bounded size), async so the UI stays live.
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        const buf = await fs.promises.readFile(f.src);
        await fs.promises.writeFile(dest, security.encryptBuffer(buf));
      } else {
        // Plain copy, or too large to encrypt in memory: stream it in chunks.
        await _evidenceCopy.streamCopy(f.src, dest, { signal, onProgress: (done) => report(done) });
      }
      written.push(dest);
      bytesDone += f.size;
      send({ phase: 'copy', filesDone: i + 1, fileCount: allFiles.length, bytesDone, totalBytes, currentFile: f.rel }, i === allFiles.length - 1);
    }

    send({ phase: 'done', filesDone: allFiles.length, fileCount: allFiles.length, bytesDone, totalBytes }, true);

    return {
      success: true,
      destPath: destRoot,
      fileCount: allFiles.length,
      totalBytes
    };
  } catch (error) {
    const cancelled = error && error.code === 'COPY_CANCELLED';
    if (!cancelled) console.error('Datapilot copy-to-evidence error:', error);
    for (const p of written) { try { await fs.promises.unlink(p); } catch (_) {} }
    return { success: false, cancelled, error: error.message };
  } finally {
    if (jobId) _evidenceCopy.endJob(jobId);
  }
});

/**
 * Read a media file from inside a Datapilot folder (FileSystem/, HtmlPreview/).
 * Supports Field Security decryption transparently.
 */
ipcMain.handle('datapilot-read-media', async (event, { folderPath, relativePath }) => {
  try {
    if (!folderPath || !relativePath) {
      return { success: false, error: 'Missing folderPath or relativePath' };
    }
    // Normalize and prevent path traversal
    const normRel = path.normalize(relativePath).replace(/^[\\/]+/, '');
    if (normRel.startsWith('..')) {
      return { success: false, error: 'Invalid relative path' };
    }
    const fullPath = path.join(folderPath, normRel);
    const resolvedRoot = path.resolve(folderPath);
    if (!path.resolve(fullPath).startsWith(resolvedRoot)) {
      return { success: false, error: 'Path traversal blocked' };
    }
    if (!fs.existsSync(fullPath)) {
      return { success: false, error: 'File not found: ' + relativePath };
    }
    let buf = fs.readFileSync(fullPath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) {
      buf = security.decryptBuffer(buf);
    }
    // Detect mime from magic bytes
    let mimeType = 'application/octet-stream';
    if (buf.length > 1 && buf[0] === 0xFF && buf[1] === 0xD8) mimeType = 'image/jpeg';
    else if (buf.length > 1 && buf[0] === 0x89 && buf[1] === 0x50) mimeType = 'image/png';
    else if (buf.length > 7 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) mimeType = 'video/mp4';
    else if (buf.length > 5 && buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) mimeType = 'image/gif';
    else if (buf.length > 11 && buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) mimeType = 'image/webp';
    else {
      const ext = path.extname(fullPath).toLowerCase();
      const map = {
        '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
        '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic',
        '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
        '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
        '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv'
      };
      if (map[ext]) mimeType = map[ext];
    }
    return {
      success: true,
      data: buf.toString('base64'),
      mimeType,
      size: buf.length,
      fileName: path.basename(fullPath)
    };
  } catch (error) {
    console.error('Datapilot read-media error:', error);
    return { success: false, error: error.message };
  }
});

/**
 * Return a streamable file:// URL for a Datapilot media file. Use this for
 * videos / audio / very large files instead of `datapilot-read-media`, which
 * base64-encodes the entire file (fine for thumbnails, terrible for a 285MB
 * video). For Field-Security-encrypted files, decrypts to a temp location
 * first and returns the temp path's file URL.
 */
ipcMain.handle('datapilot-get-media-url', async (event, { folderPath, relativePath }) => {
  try {
    if (!folderPath || !relativePath) {
      return { success: false, error: 'Missing folderPath or relativePath' };
    }
    const normRel = path.normalize(relativePath).replace(/^[\\/]+/, '');
    if (normRel.startsWith('..')) return { success: false, error: 'Invalid relative path' };
    const fullPath = path.join(folderPath, normRel);
    const resolvedRoot = path.resolve(folderPath);
    if (!path.resolve(fullPath).startsWith(resolvedRoot)) {
      return { success: false, error: 'Path traversal blocked' };
    }
    if (!fs.existsSync(fullPath)) return { success: false, error: 'File not found' };

    let servePath = fullPath;
    let isTemp = false;
    if (security && security.isUnlocked()) {
      // Sniff the first 32 bytes to detect encryption (avoid reading the whole file).
      const fd = fs.openSync(fullPath, 'r');
      const head = Buffer.alloc(64);
      try { fs.readSync(fd, head, 0, 64, 0); } finally { fs.closeSync(fd); }
      if (security.isEncryptedBuffer(head)) {
        // Encrypted — must decrypt to a temp file. Read full buffer here
        // (unavoidable if encrypted), then write decrypted bytes to temp.
        const buf = fs.readFileSync(fullPath);
        const decrypted = security.decryptBuffer(buf);
        const tempDir = path.join(app.getPath('temp'), 'viper-view-datapilot');
        fs.mkdirSync(tempDir, { recursive: true });
        const tempName = `${Date.now()}_${path.basename(fullPath)}`;
        servePath = path.join(tempDir, tempName);
        fs.writeFileSync(servePath, decrypted);
        isTemp = true;
      }
    }
    const stat = fs.statSync(servePath);
    // Issue a token-backed viper-media URL — bypasses the file:// block
    // that http://localhost renderer pages enforce, and supports byte-range
    // requests so <video> can seek without loading the whole file.
    const token = _datapilotIssueMediaToken(servePath);
    const fileUrl = `viper-media://m/${token}`;
    return { success: true, fileUrl, sizeBytes: stat.size, isTemp, fileName: path.basename(fullPath) };
  } catch (error) {
    console.error('Datapilot get-media-url error:', error);
    return { success: false, error: error.message };
  }
});

// ─── Translations in flagged-message reports ────────────────────────────
// The renderer says which messages have which language (and what it decided);
// the English text comes from the case's translation store here, and only when
// the message text in the report has the same SHA-256 as the text that was
// translated. Chinese prints with Noto Sans SC/TC subset into the report.
let _trReportFontsSvc = null;
function _trReportLib() { return require('./modules/translation/translation-report.js'); }
function _trReportFonts() {
  if (!_trReportFontsSvc) {
    _trReportFontsSvc = _trReportLib().createReportFonts({
      fs, path, crypto,
      fontsDir: path.join(__dirname, 'modules', 'translation', 'report-fonts'),
      wasmPath: require.resolve('harfbuzzjs/dist/harfbuzz-subset.wasm'),
    });
  }
  return _trReportFontsSvc;
}

/** Snapshot for report.json, or null (translation off / nothing sent). */
function _trReportSnapshot(caseNumber, translation, sections, textOf) {
  const TR = _trReportLib();
  const req = TR.sanitizeRequest(translation);
  if (!req) return null;
  const PL = require('./modules/translation/pack-list.js');
  let langName = (l) => l;
  try { const LD = require('./modules/translation/lang-detect.js'); if (LD && typeof LD.name === 'function') langName = (l) => LD.name(l); } catch (_) {}
  const store = _translation && _translation.store;
  let doc = null, loadError = '';
  try { doc = store ? store.load(caseNumber, req.noteKey) : null; if (!doc) loadError = 'translations are not available in this window'; }
  catch (e) { loadError = e && e.code === 'LOCKED' ? 'Field Security was locked, so the translations could not be read' : 'the translations could not be read (' + (e && e.message || e) + ')'; }
  return TR.buildSnapshot({
    req, sections, textOf, doc, loadError,
    current: (d, rid) => store.current(d, rid), textHash: (t) => store.textHash(t),
    correction: (d, rid, row) => store.correction(d, rid, row),
    packList: PL.BUILTIN_PACKS, engine: PL.ENGINE, langName, now: new Date().toISOString(),
  });
}

/** Add the translation summary, per-page legend/caveat and embedded fonts. */
function _trReportDecorate(html, snap, summaryAt) {
  const TR = _trReportLib();
  let fonts = null;
  try {
    const traditional = Object.values(snap.sections || {}).some(list => (list || []).some(e => e && e.lang === 'zh-Hant'));
    fonts = _trReportFonts().embed(TR.textForFonts(html) + TR.summaryHtml(snap, null), { traditional });
  } catch (e) {
    console.error('[translation report] fonts:', e);
    fonts = { faces: [], css: '', missing: [], errors: [String(e && e.message || e)],
              note: 'The embedded fonts could not be used (' + (e && e.message || e) + '); Chinese prints with this computer\'s fonts, if it has them.' };
  }
  snap.fonts = { embedded: fonts.faces || [], missingCharacters: (fonts.missing || []).length, note: fonts.note || '' };
  return TR.decorate(html, snap, fonts, summaryAt);
}

/** report.pdf from the same HTML (serialized with every other PDF render). */
async function _trReportPdf(html, dest, writeFile) {
  const TR = _trReportLib();
  const job = () => _doSaveHtmlAsPdf({ html, options: { footerText: TR.LABEL, settleMs: 800 }, returnBase64: true });
  const run = _pdfChain.then(job, job);
  _pdfChain = run.catch(() => {});
  const r = await run;
  if (!r || !r.success || !r.base64) return { error: (r && r.error) || 'the PDF could not be made' };
  writeFile(dest, Buffer.from(r.base64, 'base64'));
  return { path: dest };
}


/**
 * ─── Datapilot: Export flagged items to a self-contained case bundle ──
 *
 * Writes:
 *   cases/<caseNumber>/Evidence/Datapilot/<bundleId>/
 *     ├── media/<sha>__<safeName>.<ext>   (full originals, encrypted if Field Security active)
 *     ├── thumbs/<sha>.jpg                (renderer-generated previews, encrypted likewise)
 *     ├── report.json                     (structured flag data — for in-VIPER viewer)
 *     └── report.html                     (self-contained DA-ready report w/ embedded thumbnails)
 *
 * The DA-facing HTML is produced here in main so the renderer doesn't have
 * to assemble large strings. Thumbnails are inlined as base64 so a single
 * file is enough for any browser to display the report.
 *
 * Inputs:
 *   {
 *     caseNumber:   string,
 *     bundleId:     string,         // e.g., 'dp_1730655813004'
 *     dpLabel:      string,         // e.g., 'DP-001'
 *     folderPath:   string,         // original Datapilot import folder
 *     fileName:     string,         // imp.fileName
 *     deviceInfo:   { make, model, phoneNumber, carrier, imei, serial, osVersion },
 *     summary:      { acquisitionDate, examiner, caseRef, ... },
 *     resolved:     { messages[], calls[], contacts[], media[] },
 *     thumbsByKey:  { [sha]: 'data:image/jpeg;base64,…' },
 *     generatedAt:  ISO string
 *   }
 *
 * Returns:
 *   {
 *     success: true,
 *     bundlePath: <abs>,
 *     reportJsonPath, reportHtmlPath,
 *     mediaFiles: [{ name, path, size, type, sha }],
 *     totalSize: number
 *   }
 */
ipcMain.handle('datapilot-export-flags-bundle', async (event, payload) => {
  try {
    const {
      caseNumber, bundleId, dpLabel,
      folderPath, fileName,
      deviceInfo = {}, summary = {},
      resolved = {}, thumbsByKey = {},
      generatedAt,
      translation = null
    } = payload || {};

    if (!caseNumber || !bundleId || !folderPath) {
      return { success: false, error: 'Missing caseNumber/bundleId/folderPath' };
    }

    const bundlePath  = path.join(casesDir, caseNumber, 'Evidence', 'Datapilot', bundleId);
    const mediaDir    = path.join(bundlePath, 'media');
    const thumbsDir   = path.join(bundlePath, 'thumbs');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.mkdirSync(thumbsDir, { recursive: true });

    const useEnc = security && security.isEnabled() && security.isUnlocked();
    const writeFileMaybeEncrypted = (dest, buf) => {
      fs.writeFileSync(dest, useEnc ? security.encryptBuffer(buf) : buf);
    };
    const safeName = (s) => String(s || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 80);

    // ── 1. Copy flagged media originals + write thumbnails ─────────────
    const mediaList   = Array.isArray(resolved.media) ? resolved.media : [];
    const mediaFiles  = [];
    let   totalSize   = 0;

    for (const m of mediaList) {
      const sha = (m.sha || m.sha256 || m.sha3 || '').toLowerCase();
      if (!sha || !m.relativePath) continue;
      // Re-use the same path-traversal protection as datapilot-read-media
      const normRel = path.normalize(m.relativePath).replace(/^[\\/]+/, '');
      if (normRel.startsWith('..')) continue;
      const srcPath = path.join(folderPath, normRel);
      const resolvedRoot = path.resolve(folderPath);
      if (!path.resolve(srcPath).startsWith(resolvedRoot)) continue;
      if (!fs.existsSync(srcPath)) continue;

      let buf = fs.readFileSync(srcPath);
      // The source folder may itself hold encrypted files when Field
      // Security has been used on the import staging area.
      if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) {
        buf = security.decryptBuffer(buf);
      }

      const ext  = path.extname(m.fileName || normRel) || '';
      const base = `${sha}__${safeName(path.basename(m.fileName || normRel, ext))}${ext}`;
      const destPath = path.join(mediaDir, base);
      writeFileMaybeEncrypted(destPath, buf);
      const size = buf.length;
      totalSize += size;

      // MIME by extension (good enough for the evidence card)
      const extLow = ext.toLowerCase();
      const mimeMap = {
        '.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif',
        '.webp':'image/webp','.heic':'image/heic','.heif':'image/heif',
        '.mp4':'video/mp4','.mov':'video/quicktime','.webm':'video/webm','.m4v':'video/x-m4v',
        '.mp3':'audio/mpeg','.wav':'audio/wav','.m4a':'audio/mp4','.aac':'audio/aac'
      };
      const mime = mimeMap[extLow] || 'application/octet-stream';

      mediaFiles.push({
        name: base,
        path: destPath,
        size,
        type: mime,
        sha
      });

      // Write thumbnail if renderer supplied one
      const thumbDataUrl = thumbsByKey[sha];
      if (thumbDataUrl && typeof thumbDataUrl === 'string') {
        const m64 = thumbDataUrl.match(/^data:([^;]+);base64,(.*)$/);
        if (m64) {
          try {
            const tBuf = Buffer.from(m64[2], 'base64');
            writeFileMaybeEncrypted(path.join(thumbsDir, `${sha}.jpg`), tBuf);
          } catch (_) { /* non-fatal */ }
        }
      }
    }

    // ── 2. Write report.json ───────────────────────────────────────────
    const report = {
      bundleId,
      dpLabel,
      generatedAt: generatedAt || new Date().toISOString(),
      source: { fileName, folderPath },
      device: deviceInfo,
      summary,
      counts: {
        messages: (resolved.messages || []).length,
        calls:    (resolved.calls    || []).length,
        contacts: (resolved.contacts || []).length,
        media:    mediaFiles.length
      },
      messages: resolved.messages || [],
      calls:    resolved.calls    || [],
      contacts: resolved.contacts || [],
      media:    mediaList.map(m => {
        const sha = (m.sha || m.sha256 || m.sha3 || '').toLowerCase();
        const copied = mediaFiles.find(f => f.sha === sha);
        return {
          sha,
          fileName: m.fileName,
          mediaType: m.mediaType,
          lastModified: m.lastModified || '',
          sizeBytes: m.sizeBytes || (copied && copied.size) || 0,
          lat: m.lat || null, lng: m.lng || null,
          mediaRel: copied ? `media/${copied.name}` : null,
          thumbRel: thumbsByKey[sha] ? `thumbs/${sha}.jpg` : null,
          mime: copied ? copied.type : ''
        };
      })
    };
    // Translation (only when the investigator has it on for this extraction)
    const trSnap = translation ? _trReportSnapshot(caseNumber, translation, { messages: report.messages },
      (sid, m) => (m && (m.text || m.subject)) || '') : null;
    if (trSnap) report.translation = trSnap;

    // ── 3. Generate self-contained report.html (DA-facing) ─────────────
    let html = _buildDatapilotReportHtml(report, thumbsByKey);
    if (trSnap) html = _trReportDecorate(html, trSnap, '<!--viper-translation-summary-->');
    const reportJsonPath = path.join(bundlePath, 'report.json');
    writeFileMaybeEncrypted(reportJsonPath, Buffer.from(JSON.stringify(report, null, 2), 'utf-8'));
    const reportHtmlPath = path.join(bundlePath, 'report.html');
    writeFileMaybeEncrypted(reportHtmlPath, Buffer.from(html, 'utf-8'));

    let reportPdfPath = null, pdfError = null;
    if (trSnap && translation.pdf === true) {
      const p = await _trReportPdf(html, path.join(bundlePath, 'report.pdf'), writeFileMaybeEncrypted);
      if (p.path) reportPdfPath = p.path; else pdfError = p.error;
    }

    return {
      success: true,
      bundlePath,
      reportJsonPath, reportHtmlPath,
      ...(reportPdfPath ? { reportPdfPath } : {}),
      ...(pdfError ? { pdfError } : {}),
      ...(trSnap ? { translation: trSnap.counts } : {}),
      mediaFiles,
      totalSize
    };
  } catch (error) {
    console.error('datapilot-export-flags-bundle error:', error);
    return { success: false, error: error.message };
  }
});

/**
 * Read a file from inside a Datapilot evidence bundle, decrypting if needed.
 * Used by the in-VIPER Datapilot evidence viewer to fetch report.json and
 * to load thumbnails and full-size media on demand.
 *
 * Inputs: { bundlePath, relPath }
 * Returns: { success, mimeType, dataBase64, size } | { success:false, error }
 */
ipcMain.handle('datapilot-read-bundle-file', async (event, { bundlePath, relPath }) => {
  try {
    if (!bundlePath || !relPath) return { success: false, error: 'Missing bundlePath/relPath' };
    const normRel = path.normalize(relPath).replace(/^[\\/]+/, '');
    if (normRel.startsWith('..')) return { success: false, error: 'Invalid relPath' };
    const fullPath = path.join(bundlePath, normRel);
    const resolvedRoot = path.resolve(bundlePath);
    if (!path.resolve(fullPath).startsWith(resolvedRoot)) {
      return { success: false, error: 'Path traversal blocked' };
    }
    if (!fs.existsSync(fullPath)) return { success: false, error: 'Not found: ' + relPath };
    let buf = fs.readFileSync(fullPath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) {
      buf = security.decryptBuffer(buf);
    }
    const extLow = path.extname(fullPath).toLowerCase();
    const mimeMap = {
      '.json':'application/json','.html':'text/html','.txt':'text/plain','.pdf':'application/pdf',
      '.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif',
      '.webp':'image/webp','.heic':'image/heic','.heif':'image/heif',
      '.mp4':'video/mp4','.mov':'video/quicktime','.webm':'video/webm',
      '.mp3':'audio/mpeg','.wav':'audio/wav','.m4a':'audio/mp4'
    };
    const mimeType = mimeMap[extLow] || 'application/octet-stream';
    return { success: true, mimeType, dataBase64: buf.toString('base64'), size: buf.length };
  } catch (error) {
    console.error('datapilot-read-bundle-file error:', error);
    return { success: false, error: error.message };
  }
});

/**
 * Same as datapilot-read-bundle-file but returns a streamable viper-media://
 * URL — for full-size video/audio playback inside the in-VIPER viewer.
 */
ipcMain.handle('datapilot-bundle-media-url', async (event, { bundlePath, relPath }) => {
  try {
    if (!bundlePath || !relPath) return { success: false, error: 'Missing args' };
    const normRel = path.normalize(relPath).replace(/^[\\/]+/, '');
    if (normRel.startsWith('..')) return { success: false, error: 'Invalid relPath' };
    const fullPath = path.join(bundlePath, normRel);
    const resolvedRoot = path.resolve(bundlePath);
    if (!path.resolve(fullPath).startsWith(resolvedRoot)) {
      return { success: false, error: 'Path traversal blocked' };
    }
    if (!fs.existsSync(fullPath)) return { success: false, error: 'Not found' };

    let servePath = fullPath;
    if (security && security.isUnlocked()) {
      const fd = fs.openSync(fullPath, 'r');
      const head = Buffer.alloc(64);
      try { fs.readSync(fd, head, 0, 64, 0); } finally { fs.closeSync(fd); }
      if (security.isEncryptedBuffer(head)) {
        const buf = fs.readFileSync(fullPath);
        const decrypted = security.decryptBuffer(buf);
        const tempDir = path.join(app.getPath('temp'), 'viper-view-datapilot-bundle');
        fs.mkdirSync(tempDir, { recursive: true });
        servePath = path.join(tempDir, `${Date.now()}_${path.basename(fullPath)}`);
        fs.writeFileSync(servePath, decrypted);
      }
    }
    const stat = fs.statSync(servePath);
    const token = _datapilotIssueMediaToken(servePath);
    return { success: true, fileUrl: `viper-media://m/${token}`, sizeBytes: stat.size };
  } catch (error) {
    console.error('datapilot-bundle-media-url error:', error);
    return { success: false, error: error.message };
  }
});

/**
 * Build a self-contained HTML report from the structured bundle data.
 * Embeds all thumbnails as base64 so the file works offline without the
 * media/ folder. Full-size links point at the relative media/ paths so
 * a DA opening the file from inside the exported ZIP can click through.
 */
function _buildDatapilotReportHtml(report, thumbsByKey) {
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const fmtDate = (s) => {
    if (!s) return '';
    try { const d = new Date(s); if (!isNaN(d)) return d.toLocaleString(); } catch(_){}
    return s;
  };
  const fmtBytes = (n) => {
    if (!n || n < 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  };

  const dev = report.device || {};
  const counts = report.counts || {};

  const trSnap = report.translation && report.translation.sections ? report.translation : null;
  const trList = trSnap && trSnap.sections.messages;
  const messagesHtml = (report.messages || []).map((m, i) => {
    const dirLabel = m.direction === 'outgoing' ? 'SENT' : (m.direction === 'incoming' ? 'RECEIVED' : 'UNKNOWN');
    const dirCls = m.direction === 'outgoing' ? 'msg-out' : (m.direction === 'incoming' ? 'msg-in' : 'msg-unk');
    if (trList) {
      return _trReportLib().messageHtml({
        n: i + 1, entry: trList[i], original: m.text || m.subject || '', snap: trSnap,
        head: { author: m.contactName ? `${m.contactName} (${m.address || ''})` : (m.address || ''), time: fmtDate(m.timestampIso || m.timestamp), dir: dirLabel },
        extraHtml: m.type ? `<div class="msg-meta">${esc(m.type)}</div>` : '',
      });
    }
    return `
      <div class="msg ${dirCls}">
        <div class="msg-head">
          <span class="msg-dir">${esc(dirLabel)}</span>
          <span class="msg-addr">${esc(m.contactName ? `${m.contactName} (${m.address || ''})` : (m.address || ''))}</span>
          <span class="msg-time">${esc(fmtDate(m.timestampIso || m.timestamp))}</span>
        </div>
        <div class="msg-text">${esc(m.text || '(empty)')}</div>
        ${m.type ? `<div class="msg-meta">${esc(m.type)}</div>` : ''}
      </div>
    `;
  }).join('');

  const callsHtml = (report.calls || []).map(c => `
    <tr>
      <td>${esc(c.direction || 'unknown')}</td>
      <td>${esc(c.contactName || '')}</td>
      <td class="mono">${esc(c.address || c.number || '')}</td>
      <td>${esc(fmtDate(c.timestampIso || c.timestamp))}</td>
      <td>${esc(c.duration ? `${c.duration}s` : '')}</td>
      <td>${esc(c.summary || c.deletedData || '')}</td>
    </tr>
  `).join('');

  const contactsHtml = (report.contacts || []).map(c => `
    <div class="contact-card">
      <div class="contact-name">${esc(c.name || '(unknown)')}</div>
      ${(c.phones || []).map(p => `<div class="contact-row mono">${esc(p)}</div>`).join('')}
      ${(c.emails || []).map(e => `<div class="contact-row">${esc(e)}</div>`).join('')}
      ${c.notes ? `<div class="contact-notes">${esc(c.notes)}</div>` : ''}
    </div>
  `).join('');

  const mediaHtml = (report.media || []).map(m => {
    const sha = (m.sha || '').toLowerCase();
    const thumb = thumbsByKey[sha];  // base64 dataURL
    const fullLink = m.mediaRel ? `<a class="media-open" href="${esc(m.mediaRel)}" target="_blank">Open original</a>` : '';
    const meta = [
      m.mediaType,
      fmtDate(m.lastModified),
      fmtBytes(m.sizeBytes),
      (m.lat != null && m.lng != null) ? `${m.lat.toFixed(5)}, ${m.lng.toFixed(5)}` : ''
    ].filter(Boolean).map(esc).join(' · ');
    return `
      <div class="media-card">
        <div class="media-thumb">
          ${thumb ? `<img src="${esc(thumb)}" alt="${esc(m.fileName)}"/>` : `<div class="no-thumb">${esc((m.mediaType || 'file').toUpperCase())}</div>`}
        </div>
        <div class="media-meta">
          <div class="media-name">${esc(m.fileName || sha)}</div>
          <div class="media-sub">${meta}</div>
          ${fullLink}
        </div>
      </div>
    `;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"/>
<title>Datapilot Evidence Report — ${esc(report.source && report.source.fileName || report.bundleId || '')}</title>
<style>
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, "Segoe UI", Roboto, sans-serif;
    margin: 0; padding: 28px 36px; background: #f7f8fa; color: #111827;
    line-height: 1.45;
  }
  h1 { font-size: 22px; margin: 0 0 6px; color: #0e7490; }
  h2 { font-size: 16px; margin: 28px 0 10px; padding-bottom: 6px; border-bottom: 2px solid #d1d5db; color: #111827; }
  .sub { color: #6b7280; font-size: 13px; margin-bottom: 18px; }
  .device-card {
    background: #fff; border: 1px solid #e5e7eb; border-radius: 8px;
    padding: 14px 18px; display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 10px 24px; font-size: 13px;
  }
  .device-card .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #6b7280; }
  .device-card .value { font-weight: 500; }
  .stats { display: flex; gap: 18px; margin: 12px 0 22px; }
  .stat-pill { background: #0e7490; color: #fff; padding: 6px 14px; border-radius: 999px; font-size: 12px; font-weight: 600; }

  .msg { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 10px 14px; margin: 8px 0; }
  .msg-out { border-left: 4px solid #0e7490; }
  .msg-in  { border-left: 4px solid #f59e0b; }
  .msg-unk { border-left: 4px solid #9ca3af; }
  .msg-head { display: flex; gap: 10px; align-items: baseline; font-size: 11px; flex-wrap: wrap; margin-bottom: 4px; }
  .msg-dir { font-weight: 700; color: #0e7490; letter-spacing: 0.05em; }
  .msg-in .msg-dir { color: #b45309; }
  .msg-unk .msg-dir { color: #6b7280; }
  .msg-addr { font-family: ui-monospace, "Menlo", monospace; color: #374151; }
  .msg-time { margin-left: auto; color: #6b7280; }
  .msg-text { font-size: 14px; white-space: pre-wrap; word-break: break-word; }
  .msg-meta { font-size: 10px; color: #9ca3af; margin-top: 4px; text-transform: uppercase; }

  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; }
  th, td { padding: 8px 12px; text-align: left; border-bottom: 1px solid #e5e7eb; font-size: 13px; vertical-align: top; }
  th { background: #f3f4f6; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #6b7280; }
  tr:last-child td { border-bottom: none; }
  .mono { font-family: ui-monospace, "Menlo", monospace; font-size: 12px; }

  .contact-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px; }
  .contact-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 10px 12px; }
  .contact-name { font-weight: 600; margin-bottom: 4px; }
  .contact-row { font-size: 12px; color: #374151; }
  .contact-notes { margin-top: 6px; font-size: 12px; color: #6b7280; font-style: italic; }

  .media-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 14px; }
  .media-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; display: flex; flex-direction: column; }
  .media-thumb { background: #111827; display: flex; align-items: center; justify-content: center; height: 160px; }
  .media-thumb img { width: 100%; height: 100%; object-fit: cover; }
  .no-thumb { color: #9ca3af; font-size: 11px; letter-spacing: 0.1em; }
  .media-meta { padding: 8px 10px; font-size: 12px; }
  .media-name { font-weight: 600; word-break: break-all; margin-bottom: 4px; }
  .media-sub { color: #6b7280; font-size: 11px; margin-bottom: 6px; }
  .media-open { color: #0e7490; text-decoration: none; font-size: 12px; font-weight: 600; }
  .media-open:hover { text-decoration: underline; }

  .empty { color: #9ca3af; font-size: 13px; padding: 12px; background: #fff; border: 1px dashed #d1d5db; border-radius: 8px; text-align: center; }
  @media print {
    body { background: #fff; padding: 0.5in; }
    .media-card, .msg, table, .device-card, .contact-card { break-inside: avoid; }
  }
</style>
</head><body>

<h1>Datapilot Evidence Report</h1>
<div class="sub">
  ${esc(report.dpLabel || '')} ·
  Source: ${esc(report.source && report.source.fileName || '')} ·
  Generated: ${esc(fmtDate(report.generatedAt))}
</div>

<h2>Device & Owner</h2>
<div class="device-card">
  ${[
    ['Make', dev.make], ['Model', dev.model],
    ['Phone Number', dev.phoneNumber], ['Carrier', dev.carrier],
    ['IMEI', dev.imei], ['Serial', dev.serial],
    ['OS', dev.osVersion],
    ['Acquisition', report.summary && (report.summary.acquisitionDate || report.summary.created)],
    ['Examiner', report.summary && report.summary.examiner],
    ['Case Ref', report.summary && report.summary.caseRef]
  ].map(([l,v]) => `
    <div>
      <div class="label">${esc(l)}</div>
      <div class="value">${esc(v || '—')}</div>
    </div>
  `).join('')}
</div>

<div class="stats">
  <span class="stat-pill">${counts.messages || 0} messages</span>
  <span class="stat-pill">${counts.calls || 0} calls</span>
  <span class="stat-pill">${counts.media || 0} media</span>
  <span class="stat-pill">${counts.contacts || 0} contacts</span>
</div>

<!--viper-translation-summary-->
<h2>Flagged Messages (${counts.messages || 0})</h2>
${messagesHtml || '<div class="empty">No messages flagged.</div>'}

<h2>Flagged Calls (${counts.calls || 0})</h2>
${callsHtml ? `<table><thead><tr>
  <th>Direction</th><th>Contact</th><th>Number</th><th>Timestamp</th><th>Duration</th><th>Summary</th>
</tr></thead><tbody>${callsHtml}</tbody></table>` : '<div class="empty">No calls flagged.</div>'}

<h2>Flagged Media (${counts.media || 0})</h2>
${mediaHtml ? `<div class="media-grid">${mediaHtml}</div>` : '<div class="empty">No media flagged.</div>'}

<h2>Flagged Contacts (${counts.contacts || 0})</h2>
${contactsHtml ? `<div class="contact-grid">${contactsHtml}</div>` : '<div class="empty">No contacts flagged.</div>'}

</body></html>`;
}

// ════════════════════════════════════════════════════════════════════════
// Generic Warrant Flag-to-Evidence Bundle System
// Mirrors the Datapilot push-to-evidence pipeline but parameterized by
// moduleSlug + sectionConfigs so all 6 warrant parsers (Discord, Google,
// Meta, KIK, Snapchat, Aperture) can share one backend.
// ════════════════════════════════════════════════════════════════════════

/**
 * Push flagged warrant items to the case Evidence module as a self-contained
 * bundle. Writes structured report.json + DA-ready report.html into
 * cases/<caseNumber>/Evidence/<ModuleFolder>/<bundleId>/.
 */
ipcMain.handle('warrant-export-flags-bundle', async (event, payload) => {
  try {
    const {
      caseNumber, bundleId,
      moduleSlug, moduleLabel, moduleFolder, bundleLabel,
      sourceFileName, subjectInfo = {},
      sectionConfigs = [],
      sections = {},
      generatedAt,
      provenance = null,
      citations = null,
      translation = null
    } = payload || {};

    if (!caseNumber || !bundleId || !moduleSlug || !moduleFolder) {
      return { success: false, error: 'Missing caseNumber/bundleId/moduleSlug/moduleFolder' };
    }

    const safeModuleFolder = String(moduleFolder).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 60);
    const safeBundleId     = String(bundleId).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 80);
    const bundlePath = path.join(casesDir, caseNumber, 'Evidence', safeModuleFolder, safeBundleId);
    fs.mkdirSync(bundlePath, { recursive: true });

    const useEnc = security && security.isEnabled() && security.isUnlocked();
    const writeFileMaybeEncrypted = (dest, buf) => {
      fs.writeFileSync(dest, useEnc ? security.encryptBuffer(buf) : buf);
    };

    let totalItems = 0;
    const counts = {};
    for (const cfg of sectionConfigs) {
      const arr = Array.isArray(sections[cfg.id]) ? sections[cfg.id] : [];
      counts[cfg.id] = arr.length;
      totalItems += arr.length;
    }

    const report = {
      bundleId,
      bundleLabel,
      moduleSlug,
      moduleLabel,
      generatedAt: generatedAt || new Date().toISOString(),
      source: { fileName: sourceFileName || '' },
      subjectInfo,
      sectionConfigs,
      sections,
      counts,
      totalItems
    };
    // Source Validation: where each flagged item was found in the original
    // return, and the original's SHA-256 at the time of this report.
    if (provenance && typeof provenance === 'object') report.provenance = provenance;
    if (citations && typeof citations === 'object') report.citations = citations;
    // Translation (only when the investigator has it on for this extraction);
    // message sections only, entries aligned with the items like citations.
    let trSnap = null;
    if (translation) {
      const msgSecs = {};
      for (const cfg of sectionConfigs) if (cfg && cfg.renderHint === 'messages' && Array.isArray(sections[cfg.id])) msgSecs[cfg.id] = sections[cfg.id];
      trSnap = _trReportSnapshot(caseNumber, translation, msgSecs,
        (sid, item) => _warrantMsgText(sectionConfigs.find(c => c && c.id === sid), item));
      if (trSnap) report.translation = trSnap;
    }

    let html = _buildWarrantReportHtml(report);
    if (trSnap) html = _trReportDecorate(html, trSnap, '<!--viper-translation-summary-->');
    const reportJsonPath = path.join(bundlePath, 'report.json');
    writeFileMaybeEncrypted(reportJsonPath, Buffer.from(JSON.stringify(report, null, 2), 'utf-8'));
    const reportHtmlPath = path.join(bundlePath, 'report.html');
    writeFileMaybeEncrypted(reportHtmlPath, Buffer.from(html, 'utf-8'));

    let reportPdfPath = null, pdfError = null;
    if (trSnap && translation.pdf === true) {
      const p = await _trReportPdf(html, path.join(bundlePath, 'report.pdf'), writeFileMaybeEncrypted);
      if (p.path) reportPdfPath = p.path; else pdfError = p.error;
    }

    return {
      success: true,
      bundlePath,
      reportJsonPath,
      reportHtmlPath,
      ...(reportPdfPath ? { reportPdfPath } : {}),
      ...(pdfError ? { pdfError } : {}),
      ...(trSnap ? { translation: trSnap.counts } : {}),
      totalItems,
      counts
    };
  } catch (error) {
    console.error('warrant-export-flags-bundle error:', error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('warrant-read-bundle-file', async (event, { bundlePath, relPath }) => {
  try {
    if (!bundlePath || !relPath) return { success: false, error: 'Missing bundlePath/relPath' };
    const normRel = path.normalize(relPath).replace(/^[\\/]+/, '');
    if (normRel.startsWith('..')) return { success: false, error: 'Invalid relPath' };
    const fullPath = path.join(bundlePath, normRel);
    const resolvedRoot = path.resolve(bundlePath);
    if (!path.resolve(fullPath).startsWith(resolvedRoot)) {
      return { success: false, error: 'Path traversal blocked' };
    }
    if (!fs.existsSync(fullPath)) return { success: false, error: 'Not found: ' + relPath };
    let buf = fs.readFileSync(fullPath);
    if (security && security.isUnlocked() && security.isEncryptedBuffer(buf)) {
      buf = security.decryptBuffer(buf);
    }
    const extLow = path.extname(fullPath).toLowerCase();
    const mimeMap = { '.json':'application/json','.html':'text/html','.txt':'text/plain','.pdf':'application/pdf' };
    const mimeType = mimeMap[extLow] || 'application/octet-stream';
    return { success: true, mimeType, dataBase64: buf.toString('base64'), size: buf.length };
  } catch (error) {
    console.error('warrant-read-bundle-file error:', error);
    return { success: false, error: error.message };
  }
});

/** The message text a 'messages' section shows for one item (body column). */
function _warrantMsgText(cfg, item) {
  if (!cfg || !item) return '';
  const cols = Array.isArray(cfg.columns) ? cfg.columns : [];
  const bodyF = (cols.find(c => c.type === 'longtext') || cols[cols.length - 1] || {}).field;
  const v = bodyF ? item[bodyF] : '';
  return String((v != null && v !== '' ? v : item.subject) || '');
}

function _buildWarrantReportHtml(report) {
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const fmtDate = (s) => {
    if (!s) return '';
    try { const d = new Date(s); if (!isNaN(d)) return d.toLocaleString(); } catch(_){}
    return s;
  };

  const fmtCell = (val, type) => {
    if (val == null || val === '') return '<span class="empty-cell">—</span>';
    if (Array.isArray(val)) return val.map(v => esc(v)).join('<br>');
    if (type === 'date') return esc(fmtDate(val));
    if (type === 'mono') return `<code>${esc(val)}</code>`;
    if (type === 'longtext') {
      const s = String(val);
      return `<div class="longtext">${esc(s).replace(/\n/g, '<br>')}</div>`;
    }
    if (type === 'pre') {
      let s = val;
      if (typeof s !== 'string') {
        try { s = JSON.stringify(s, null, 2); } catch(_) { s = String(s); }
      }
      return `<pre class="pre-cell">${esc(s)}</pre>`;
    }
    return esc(val);
  };

  // ── Source Validation (present only when the module opted in) ──
  const cites = (report.citations && typeof report.citations === 'object') ? report.citations : null;
  const MATCH_WORDS = {
    'exact': 'exact match',
    'case': 'same text, different capital letters',
    'spacing': 'same text, different spacing',
    'case+spacing': 'same text, different capitals and spacing',
  };
  const citeText = (c) => {
    if (!c) return '';
    if (c.notApplicable) return '';
    if (c.notChecked) return { cls: 'cite-unk', text: 'Not checked automatically — verify by hand in the original.' };
    if (!c.found) return { cls: 'cite-miss', text: 'Not found word-for-word in the original — verify by hand.' };
    // A database hit names its table and row; its `line` IS the row id, so it is not repeated.
    const where = (c.table
      ? [c.member ? String(c.member) : '', 'table ' + String(c.table), c.rowid != null ? 'row ' + Number(c.rowid).toLocaleString() : '']
      : [c.member ? String(c.member) : '', c.page ? 'page ' + Number(c.page).toLocaleString() : '', c.line ? 'line ' + Number(c.line).toLocaleString() : ''])
      .filter(Boolean).join(' › ');
    if (c.primaryFound === false) {
      // Lead with the negative: the value itself is NOT in the original.
      return { cls: 'cite-part', text: 'Not found word-for-word. A related record (matching ' +
        (c.corroborated >= 1 ? 'two or more of its other details' : 'one of its other details') + ') is at: ' + where + ' — verify by hand.' };
    }
    return { cls: 'cite-ok', text: 'Found in original: ' + where + ' (' + (MATCH_WORDS[c.matchKind] || 'match') + ')' };
  };
  const citeFor = (cfgId, i) => {
    if (!cites || !Array.isArray(cites[cfgId])) return null;
    return citeText(cites[cfgId][i]) || null;
  };
  const citeDiv = (cfgId, i) => {
    const c = citeFor(cfgId, i);
    return c ? `<div class="src-cite ${c.cls}">${c.cls === 'cite-ok' ? '✓ ' : c.cls === 'cite-part' ? '≈ ' : '⚠ '}${esc(c.text)}</div>` : '';
  };
  const sectionHasCites = (cfgId) => !!(cites && Array.isArray(cites[cfgId]) && cites[cfgId].some(c => c && !c.notApplicable));

  const renderSection = (cfg) => {
    const items = Array.isArray(report.sections[cfg.id]) ? report.sections[cfg.id] : [];
    const title = `${cfg.icon ? cfg.icon + ' ' : ''}${esc(cfg.title || cfg.id)}`;
    if (!items.length) {
      return `<h2>${title} <span class="count">(0)</span></h2>
        <div class="empty">${esc(cfg.emptyText || 'No items flagged.')}</div>`;
    }
    const cols = Array.isArray(cfg.columns) ? cfg.columns : [];
    const hint = cfg.renderHint || (cols.length ? 'table' : 'pre');

    if (hint === 'messages') {
      const timeF = (cols.find(c => c.type === 'date') || {}).field;
      const authorF = (cols.find(c => /author|from|sender|address/i.test(c.label || c.field || '')) || {}).field;
      const bodyF = (cols.find(c => c.type === 'longtext') || cols[cols.length-1] || {}).field;
      const idF = (cols.find(c => /id$/i.test(c.field || '')) || {}).field;
      const attachF = (cols.find(c => /attach/i.test((c.label || '') + ' ' + (c.field || ''))) || {}).field;
      const attKind = (url) => {
        const p = String(url).split('?')[0].toLowerCase();
        const m = p.match(/\.([a-z0-9]+)$/);
        const ext = m ? m[1] : '';
        if (['jpg','jpeg','png','gif','webp','bmp','svg','heic','heif','avif'].includes(ext)) return 'image';
        if (['mp4','webm','mov','m4v','mkv','avi'].includes(ext)) return 'video';
        if (['mp3','wav','ogg','m4a','aac','flac','opus'].includes(ext)) return 'audio';
        return 'link';
      };
      const renderAtts = (txt) => {
        const s = String(txt || '');
        const urls = s.split(/\s+/).filter(Boolean).filter(u => /^https?:\/\//i.test(u));
        if (!urls.length) return '';
        return `<div class="msg-attach">` + urls.map(u => {
          const k = attKind(u);
          const fname = (u.split('?')[0].split('/').pop()) || u;
          if (k === 'image') return `<div class="att att-img"><a href="${esc(u)}" target="_blank" rel="noopener"><img src="${esc(u)}" alt="${esc(fname)}" loading="lazy"/></a><div class="att-cap">📎 <a href="${esc(u)}" target="_blank" rel="noopener">${esc(fname)}</a></div></div>`;
          if (k === 'video') return `<div class="att att-video"><video controls preload="metadata" src="${esc(u)}"></video><div class="att-cap">🎬 <a href="${esc(u)}" target="_blank" rel="noopener">${esc(fname)}</a></div></div>`;
          if (k === 'audio') return `<div class="att att-audio"><audio controls preload="metadata" src="${esc(u)}"></audio><div class="att-cap">🔊 <a href="${esc(u)}" target="_blank" rel="noopener">${esc(fname)}</a></div></div>`;
          return `<div class="att att-link">📎 <a href="${esc(u)}" target="_blank" rel="noopener">${esc(fname)}</a></div>`;
        }).join('') + `</div>`;
      };
      const trSnap = report.translation && report.translation.sections ? report.translation : null;
      const trList = trSnap && Array.isArray(trSnap.sections[cfg.id]) ? trSnap.sections[cfg.id] : null;
      if (trList) {
        const dirF = (cols.find(c => /direction/i.test(c.field || '')) || {}).field;
        const html = items.map((item, i) => _trReportLib().messageHtml({
          n: i + 1, entry: trList[i], original: _warrantMsgText(cfg, item), snap: trSnap,
          head: { author: authorF ? String(item[authorF] || '') : '', time: timeF ? fmtDate(item[timeF]) : '', dir: dirF ? String(item[dirF] || '') : '' },
          extraHtml: (idF && item[idF] ? `<div class="msg-head"><span class="msg-id"><code>${esc(item[idF])}</code></span></div>` : '')
            + (attachF && item[attachF] ? renderAtts(item[attachF]) : '') + citeDiv(cfg.id, i),
        })).join('');
        return `<h2>${title} <span class="count">(${items.length})</span></h2>${html}`;
      }
      const html = items.map((item, i) => `
        <div class="msg">
          <div class="msg-head">
            ${authorF ? `<span class="msg-author">${esc(item[authorF] || '')}</span>` : ''}
            ${timeF ? `<span class="msg-time">${esc(fmtDate(item[timeF]))}</span>` : ''}
            ${idF ? `<span class="msg-id"><code>${esc(item[idF] || '')}</code></span>` : ''}
          </div>
          <div class="msg-body">${esc(item[bodyF] || '').replace(/\n/g, '<br>') || '<em class="muted">(no body)</em>'}</div>
          ${attachF && item[attachF] ? renderAtts(item[attachF]) : ''}
          ${citeDiv(cfg.id, i)}
        </div>
      `).join('');
      return `<h2>${title} <span class="count">(${items.length})</span></h2>${html}`;
    }

    if (hint === 'cards') {
      const html = items.map((item, i) => `
        <div class="warrant-card">
          ${cols.map(c => {
            const v = item[c.field];
            if (v == null || v === '') return '';
            return `<div class="kv-row">
              <div class="kv-label">${esc(c.label)}</div>
              <div class="kv-value">${fmtCell(v, c.type)}</div>
            </div>`;
          }).join('')}
          ${citeDiv(cfg.id, i)}
        </div>
      `).join('');
      return `<h2>${title} <span class="count">(${items.length})</span></h2>
        <div class="card-grid">${html}</div>`;
    }

    if (hint === 'gallery') {
      // Media grid: inlined data-URI preview (if the module supplied one) plus
      // the remaining columns as a metadata list underneath each thumbnail.
      const previewF = (cols.find(c => c.type === 'image') || {}).field;
      const metaCols = cols.filter(c => c.type !== 'image');
      const html = items.map((item, i) => {
        const src = previewF ? item[previewF] : '';
        const thumb = src
          ? `<a href="${esc(src)}" target="_blank" rel="noopener"><img class="gal-img" src="${esc(src)}" loading="lazy" alt=""/></a>`
          : `<div class="gal-noimg">${/^video\//i.test(String(item.mimeType || '')) ? '🎬' : '📄'}</div>`;
        return `<div class="gal-card">
          ${thumb}
          <div class="gal-meta">
            ${metaCols.map(c => {
              const v = item[c.field];
              if (v == null || v === '') return '';
              return `<div class="kv-row"><div class="kv-label">${esc(c.label)}</div><div class="kv-value">${fmtCell(v, c.type)}</div></div>`;
            }).join('')}
            ${citeDiv(cfg.id, i)}
          </div>
        </div>`;
      }).join('');
      return `<h2>${title} <span class="count">(${items.length})</span></h2>
        <div class="gal-grid">${html}</div>`;
    }

    if (hint === 'pre') {
      const html = items.map((item, i) => `<pre class="pre-cell">${esc(JSON.stringify(item, null, 2))}</pre>${citeDiv(cfg.id, i)}`).join('');
      return `<h2>${title} <span class="count">(${items.length})</span></h2>${html}`;
    }

    const withCites = sectionHasCites(cfg.id);
    const head = cols.map(c => `<th>${esc(c.label)}</th>`).join('') + (withCites ? '<th>Found in original</th>' : '');
    const rows = items.map((item, i) => `<tr>${cols.map(c => `<td>${fmtCell(item[c.field], c.type)}</td>`).join('')}${withCites ? `<td class="cite-cell">${citeDiv(cfg.id, i)}</td>` : ''}</tr>`).join('');
    return `<h2>${title} <span class="count">(${items.length})</span></h2>
      <table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
  };

  const subjectRows = Object.entries(report.subjectInfo || {})
    .filter(([_, v]) => v != null && v !== '')
    .map(([k, v]) => `
      <div>
        <div class="label">${esc(k)}</div>
        <div class="value">${esc(v)}</div>
      </div>
    `).join('');

  const pv = (report.provenance && typeof report.provenance === 'object') ? report.provenance : null;
  const INTEGRITY_WORDS = {
    match:    ['pv-ok',   '✓ Unchanged since import — the SHA-256 below matches the fingerprint VIPER recorded when this return was imported.'],
    mismatch: ['pv-bad',  '✗ CHANGED since import — the original no longer matches the fingerprint recorded when it was imported. Do not rely on the locations below until this is explained.'],
    none:     ['pv-unk',  'No fingerprint was recorded at import (this return was imported before VIPER recorded one). The SHA-256 below is the file as it is today.'],
    missing:  ['pv-bad',  'The original return was not found on disk when this report was made, so nothing could be checked.'],
    locked:   ['pv-unk',  'Field Security was locked, so the original could not be read. Unlock and push again to check it.'],
    unknown:  ['pv-unk',  'Integrity could not be confirmed automatically.'],
  };
  const provenanceHtml = !pv ? '' : (() => {
    const iw = INTEGRITY_WORDS[pv.integrity] || INTEGRITY_WORDS.unknown;
    const rows = [
      ['Original return', pv.fileName],
      ['Location', pv.path],
      ['Report inside it', pv.memberName || pv.entry || ''],
      ['SHA-256 (provider\u2019s original bytes)', pv.sha256 || ''],
      [pv.encryptedAtRest ? 'SHA-256 (as stored, encrypted by VIPER)' : '', pv.encryptedAtRest ? (pv.containerSha256 || '') : ''],
      ['SHA-256 (report inside it)', pv.memberSha256 || ''],
      ['Files in folder', pv.fileCount != null ? Number(pv.fileCount).toLocaleString() : ''],
      ['Fingerprint recorded at import', pv.recorded && pv.recorded.recordedAt ? fmtDate(pv.recorded.recordedAt) : ''],
      ['Checked', fmtDate(pv.checkedAt)],
    ].filter(r => r[0] && r[1] != null && r[1] !== '')
     .map(r => `<div class="kv-row"><div class="kv-label">${esc(r[0])}</div><div class="kv-value">${/SHA-256/.test(r[0]) ? `<code>${esc(r[1])}</code>` : esc(r[1])}</div></div>`).join('');
    const sm = pv.summary || {};
    const counts = [
      sm.found ? `${Number(sm.found).toLocaleString()} found in the original` : '',
      sm.related ? `${Number(sm.related).toLocaleString()} not found word-for-word, but a related record was located` : '',
      sm.notFound ? `${Number(sm.notFound).toLocaleString()} not found word-for-word` : '',
      sm.notChecked ? `${Number(sm.notChecked).toLocaleString()} not checked` : '',
      sm.notApplicable ? `${Number(sm.notApplicable).toLocaleString()} with no text to search for (a picture or video is itself the original)` : '',
    ].filter(Boolean).join(' · ');
    return `<h2>Source &amp; Integrity</h2>
<div class="provenance">
  <div class="pv-status ${iw[0]}">${esc(iw[1])}</div>
  ${rows}
  ${counts ? `<div class="pv-counts">${esc(counts)}</div>` : ''}
  <div class="pv-note">Each flagged item below was searched for, word for word, in the original return when this report was made. VIPER does not interpret or infer anything; a line number refers to the file named, counting from 1. Anything marked \u201cverify by hand\u201d should be checked against the original directly.</div>
</div>`;
  })();

  const countsBar = (report.sectionConfigs || [])
    .filter(c => (report.counts || {})[c.id] > 0)
    .map(c => `<span class="stat-pill">${(report.counts[c.id] || 0).toLocaleString()} ${esc(c.title)}</span>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8"/>
<title>${esc(report.moduleLabel || 'Warrant')} Evidence Report — ${esc(report.bundleLabel || report.bundleId || '')}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 28px 36px; background: #f7f8fa; color: #111827; line-height: 1.45; }
  h1 { font-size: 22px; margin: 0 0 6px; color: #0e7490; }
  h2 { font-size: 16px; margin: 28px 0 10px; padding-bottom: 6px; border-bottom: 2px solid #d1d5db; color: #111827; display:flex; align-items:baseline; gap:8px; }
  h2 .count { font-size: 12px; font-weight: 500; color: #6b7280; }
  .sub { color: #6b7280; font-size: 13px; margin-bottom: 18px; }
  .subject-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 14px 18px; display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px 24px; font-size: 13px; }
  .subject-card .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #6b7280; }
  .subject-card .value { font-weight: 500; word-break: break-word; }
  .stats { display: flex; gap: 10px; margin: 12px 0 22px; flex-wrap: wrap; }
  .stat-pill { background: #0e7490; color: #fff; padding: 6px 14px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; margin-bottom: 8px; }
  th, td { padding: 8px 12px; text-align: left; border-bottom: 1px solid #e5e7eb; font-size: 13px; vertical-align: top; }
  th { background: #f3f4f6; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #6b7280; }
  tr:last-child td { border-bottom: none; }
  td code, code { font-family: ui-monospace, "Menlo", monospace; font-size: 12px; background: #f3f4f6; padding: 1px 5px; border-radius: 3px; }
  .empty-cell { color: #d1d5db; }
  .longtext { white-space: pre-wrap; word-break: break-word; max-width: 600px; }
  .pre-cell { background: #f3f4f6; padding: 8px 10px; border-radius: 4px; font-size: 11px; max-height: 240px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
  .msg { background: #fff; border: 1px solid #e5e7eb; border-left: 4px solid #0e7490; border-radius: 8px; padding: 10px 14px; margin: 8px 0; }
  .msg-head { display: flex; gap: 10px; align-items: baseline; font-size: 11px; flex-wrap: wrap; margin-bottom: 4px; }
  .msg-author { font-weight: 700; color: #0e7490; }
  .msg-time { margin-left: auto; color: #6b7280; }
  .msg-id { font-size: 10px; color: #9ca3af; }
  .msg-body { font-size: 14px; white-space: pre-wrap; word-break: break-word; }
  .msg-attach { margin-top: 8px; padding-top: 8px; border-top: 1px dashed #e5e7eb; display: flex; flex-wrap: wrap; gap: 8px; }
  .att { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 6px; padding: 6px; max-width: 320px; }
  .att-img img { display: block; max-width: 100%; max-height: 240px; height: auto; border-radius: 4px; }
  .att-video video, .att-audio audio { display: block; width: 100%; max-width: 320px; border-radius: 4px; }
  .att-audio audio { height: 36px; }
  .att-link { padding: 8px 10px; word-break: break-all; }
  .att-cap { margin-top: 4px; font-size: 11px; color: #6b7280; word-break: break-all; line-height: 1.3; }
  .att-cap a, .att-link a { color: #0e7490; }
  .muted { color: #9ca3af; }
  .card-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; }
  .warrant-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px 14px; }
  .kv-row { display: flex; gap: 10px; padding: 4px 0; border-bottom: 1px dashed #e5e7eb; font-size: 12px; }
  .kv-row:last-child { border-bottom: none; }
  .kv-label { font-weight: 600; color: #6b7280; min-width: 110px; text-transform: uppercase; font-size: 10px; letter-spacing: 0.05em; }
  .kv-value { flex: 1; word-break: break-word; }
  .empty { color: #9ca3af; font-size: 13px; padding: 12px; background: #fff; border: 1px dashed #d1d5db; border-radius: 8px; text-align: center; }
  /* Media gallery sections (renderHint: 'gallery') */
  .gal-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 14px; }
  .gal-card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; overflow: hidden; }
  .gal-img { width: 100%; max-height: 320px; object-fit: contain; background: #111827; display: block; }
  .gal-noimg { width: 100%; height: 150px; display: flex; align-items: center; justify-content: center; font-size: 40px; background: #f3f4f6; color: #9ca3af; }
  .gal-meta { padding: 10px 12px; }
  .gal-meta .kv-label { min-width: 80px; }
  /* Source Validation */
  .provenance { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 12px 16px; font-size: 12px; }
  .provenance .kv-label { min-width: 230px; }
  .provenance code { word-break: break-all; }
  .pv-status { font-weight: 600; padding: 8px 10px; border-radius: 6px; margin-bottom: 8px; font-size: 13px; }
  .pv-ok { background: #ecfdf5; color: #065f46; border: 1px solid #a7f3d0; }
  .pv-bad { background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; }
  .pv-unk { background: #fffbeb; color: #92400e; border: 1px solid #fde68a; }
  .pv-counts { margin-top: 8px; font-weight: 600; color: #374151; }
  .pv-note { margin-top: 6px; color: #6b7280; font-size: 11px; }
  .src-cite { margin-top: 6px; font-size: 11px; line-height: 1.35; word-break: break-word; }
  .cite-cell .src-cite { margin-top: 0; }
  .cite-ok { color: #047857; }
  .cite-part { color: #b45309; }
  .cite-miss, .cite-unk { color: #b45309; }
  @media print { body { background: #fff; padding: 0.5in; } .warrant-card, .msg, table, .subject-card, .gal-card, .provenance { break-inside: avoid; } }
</style>
</head><body>

<h1>${esc(report.moduleLabel || 'Warrant')} Evidence Report</h1>
<div class="sub">
  ${esc(report.bundleLabel || report.bundleId)}${report.source && report.source.fileName ? ` · Source: ${esc(report.source.fileName)}` : ''}
  · Generated: ${esc(fmtDate(report.generatedAt))}
</div>

${subjectRows ? `<h2>Subject &amp; Account</h2>
<div class="subject-card">${subjectRows}</div>` : ''}

${countsBar ? `<div class="stats">${countsBar}</div>` : ''}

${provenanceHtml}

<!--viper-translation-summary-->
${(report.sectionConfigs || []).map(renderSection).join('\n')}

<div class="sub" style="margin-top:30px;border-top:1px solid #e5e7eb;padding-top:12px;">
  Generated by Project VIPER · ${esc(report.moduleLabel || 'Warrant')} Module · Bundle ${esc(report.bundleId)}
</div>

</body></html>`;
}


// ─── Cellebrite (Mobile Forensics) IPC ──────────────────────────────────
// New module — v3.6.0+. Distinct from the legacy `select-cellebrite-folder`
// CellebriteReader.exe launcher infra (lines 3970–4500).
try {
  const Cellebrite = require('./modules/cellebrite/cellebrite-main');
  Cellebrite.registerIpc(ipcMain);
  if (typeof Cellebrite.setSecurityManager === 'function') {
    Cellebrite.setSecurityManager(security);
  }
  if (typeof Cellebrite.setSourceFingerprint === 'function') {
    Cellebrite.setSourceFingerprint(_sourceFingerprint);
  }
  if (typeof Cellebrite.setCasesDirGetter === 'function') {
    // Flagged media is copied into the same Evidence bundle folder that
    // warrant-export-flags-bundle writes (casesDir can be moved in Settings).
    Cellebrite.setCasesDirGetter(() => casesDir);
  }
  console.log('[Cellebrite] Mobile Forensics IPC registered (security wired:',
    typeof Cellebrite.setSecurityManager === 'function', ')');
} catch (e) {
  console.error('[Cellebrite] Failed to register IPC handlers:', e);
}

// ─── CargoNet (Theft Alert Ingest) IPC ──────────────────────────────────
// Watches a user-configured Outlook drop folder for .eml files containing
// CargoNet alerts. Parses, dedupes, archives, and broadcasts to renderer.
try {
  const CargoNet = require('./modules/cargonet/cargonet-main');
  CargoNet.registerIpc(ipcMain);
  if (typeof CargoNet.setSecurityManager === 'function') {
    CargoNet.setSecurityManager(security);
  }
  if (typeof CargoNet.setMainWindow === 'function' && mainWindow) {
    CargoNet.setMainWindow(mainWindow);
  }
  if (typeof CargoNet.startIfEnabled === 'function') {
    CargoNet.startIfEnabled();
  }
  console.log('[CargoNet] Theft Alert ingest IPC registered (security wired:',
    typeof CargoNet.setSecurityManager === 'function', ')');
} catch (e) {
  console.error('[CargoNet] Failed to register IPC handlers:', e);
}

// ─── Warrant Author (Multi-Business ESP Warrants) IPC ───────────────────
// Standalone module — drafts ESP search warrants with one shared affidavit
// and N per-provider addendums (Multi-Business pattern). Sibling of the
// existing Warrants tab, NOT nested under it.
// Plan: plans/2026-06-05_21-49-56__warrant-author-v1/plan.md
try {
  const WarrantAuthor = require('./modules/warrant-author/warrant-author-main');
  WarrantAuthor.registerIpc(ipcMain);
  if (typeof WarrantAuthor.setCasesDirGetter === 'function') {
    // The renderer always sends the RELATIVE "cases/<caseNumber>". Without
    // this getter the module resolves it against process.cwd() — right by
    // accident in dev, wrong (install dir) in a packaged build, and fatal
    // for shell.openPath(), which does not honour cwd at all.
    WarrantAuthor.setCasesDirGetter(() => casesDir);
  }
  if (typeof WarrantAuthor.setSecurityManager === 'function') {
    WarrantAuthor.setSecurityManager(security);
  }
  if (typeof WarrantAuthor.setMainWindow === 'function' && mainWindow) {
    WarrantAuthor.setMainWindow(mainWindow);
  }
  console.log('[WarrantAuthor] IPC registered (security wired:',
    typeof WarrantAuthor.setSecurityManager === 'function',
    ', mainWindow wired:', !!mainWindow, ')');
} catch (e) {
  console.error('[WarrantAuthor] Failed to register IPC handlers:', e);
}

// ─── Supervisor Link (Push to V.I.P.E.R. — Supervisor Edition) IPC ───────
// Investigator side of the LAN delivery bridge. Discovers online supervisor
// machines on the LAN node and pushes datasets (stats / case-status digest)
// and OPS plan PDFs for digital approval. No case content is ever sent.
try {
  const SupervisorLink = require('./modules/supervisor-link/supervisor-link-main');
  SupervisorLink.registerIpc(ipcMain);
  console.log('[SupervisorLink] Push bridge IPC registered');
} catch (e) {
  console.error('[SupervisorLink] Failed to register IPC handlers:', e);
}

// ─── PULSE Import (ICAC P.U.L.S.E. → VIPER case migration) IPC ───────────
// Lets the handful of remaining PULSE users import their cases as PULSE is
// sunset. Decrypts the .pulse (AES-256-CBC) envelope, translates PULSE's
// relational schema into a VIPER per-case snapshot (ingested by
// case-snapshot.js recover()), and extracts case files to disk.
// Plan: plans/2026-07-18_10-00-00_pulse-import/plan.md
try {
  const PulseImport = require('./modules/pulse-import/pulse-import-main');
  PulseImport.setSecurityManager(security);
  PulseImport.setCasesDirGetter(() => casesDir);
  if (mainWindow) PulseImport.setMainWindow(mainWindow);
  PulseImport.registerIpc(ipcMain);
  console.log('[PulseImport] .pulse import IPC registered (mainWindow wired:', !!mainWindow, ')');
} catch (e) {
  console.error('[PulseImport] Failed to register IPC handlers:', e);
}
