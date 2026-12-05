/**
 * Resource Hub — Unified Investigative Resources drawer
 * Self-contained: injects FAB + drawer DOM, manages BrowserView positioning,
 * Trace Network Search UI, FMCSA Carrier Lookup UI.
 *
 * Include on any page AFTER viper-ui.js and trace-search-api.js:
 *   <script src="modules/resource-hub.js"></script>
 *
 * Requires: window.electronAPI (preload), TraceSearch, viperToast
 */
(function () {
  'use strict';

  /* ── Resource definitions ─────────────────────────────────── */
  const BUILTIN_RESOURCES = [
    { id: 'flock',    label: 'Flock Safety',        enabledKey: 'flockEnabled',        isBV: true },
    { id: 'tlo',      label: 'TLO / TransUnion',    enabledKey: 'tloEnabled',          isBV: true },
    { id: 'accurint', label: 'LexisNexis Accurint', enabledKey: 'accurintEnabled',     isBV: true },
    { id: 'whooster', label: 'Whooster',           enabledKey: 'whoosterEnabled',     isBV: true },
    { id: 'vigilant', label: 'Vigilant LPR',        enabledKey: 'vigilantEnabled',     isBV: true },
    { id: 'icacDataSystem', label: 'ICAC Data System',  enabledKey: 'icacDataSystemEnabled', isBV: true },
    { id: 'icacCops',       label: 'ICACCOPS',          enabledKey: 'icacCopsEnabled',       isBV: true },
    { id: 'gridcop',        label: 'Gridcop',           enabledKey: 'gridcopEnabled',        isBV: true },
    { id: 'callyo',         label: 'Callyo',            enabledKey: 'callyoEnabled',         isBV: true },
    { id: 'outlook',        label: 'Outlook Email',     enabledKey: 'outlookEnabled',        isBV: true },
    { id: 'leadsOnline',    label: 'LeadsOnline',       enabledKey: 'leadsOnlineEnabled',    isBV: true },
    { id: 'claimSearch',    label: 'ISO ClaimSearch',   enabledKey: 'claimSearchEnabled',    isBV: true },
    { id: 'osintIndustries',label: 'OSINT Industries',  enabledKey: 'osintIndustriesEnabled',isBV: true },
    { id: 'idiCore',        label: 'idiCORE',           enabledKey: 'idiCoreEnabled',        isBV: true },
    { id: 'trace',    label: 'TRACE Network',       enabledKey: 'traceSearch_enabled', isBV: false },
    { id: 'fmcsa',    label: 'FMCSA Carrier',       enabledKey: 'fmcsaEnabled',        isBV: false },
  ];

  // RESOURCES is rebuilt (not replaced in place) by syncResources() so
  // that user-defined tools appear alongside the built-ins without every
  // existing `RESOURCES.find/forEach/filter` call site needing to know
  // custom tools exist.
  let RESOURCES = BUILTIN_RESOURCES.slice();

  /** Custom tools, shaped to look like a built-in resource descriptor. */
  function customResourceDefs() {
    const CT = window.CustomTools;
    if (!CT) return [];
    let tools = [];
    try { tools = CT.list(); } catch (_) { return []; }
    return tools.map(t => ({
      id: t.id,
      label: t.label,
      isBV: true,
      custom: true,
      url: t.url,
      color: t.color,
      description: t.description,
      enabledKey: null,
      enabled: t.enabled !== false,
    }));
  }

  function syncResources() {
    RESOURCES = BUILTIN_RESOURCES.concat(customResourceDefs());
    ensureCustomPanels();
    return RESOURCES;
  }

  let rhOpen = false;
  let rhExpanded = false;
  let rhActiveTab = null;

  function enabled() {
    syncResources();
    return RESOURCES.filter(r => r.custom
      ? r.enabled !== false
      : localStorage.getItem(r.enabledKey) === 'true');
  }

  /**
   * Custom tools have no hand-written panel in the injected DOM, so build
   * one per tool on demand and tear down panels for tools that have been
   * deleted. Also injects the per-tool tab underline color, which cannot
   * be done inline because it lives on a ::after pseudo-element.
   */
  function ensureCustomPanels() {
    const content = document.getElementById('rhContent');
    if (!content) return;
    // Only tools that are actually in the tray get a panel. A disabled
    // tool has no tab, so a panel for it is unreachable — and leaving one
    // behind means disabling a tool never cleans up its DOM.
    const defs = RESOURCES.filter(r => r.custom && r.enabled !== false);
    const live = new Set(defs.map(d => d.id));

    // Remove panels for deleted tools.
    Array.from(content.querySelectorAll('[data-ct-panel]')).forEach(el => {
      if (!live.has(el.getAttribute('data-ct-panel'))) el.remove();
    });

    let css = '';
    defs.forEach(d => {
      css += `.rh-tab[data-res="${d.id}"].rh-active::after{width:100%;background:${d.color || '#38bdf8'}}`;
      if (document.getElementById('rhPanel_' + d.id)) return;
      const panel = document.createElement('div');
      panel.id = 'rhPanel_' + d.id;
      panel.setAttribute('data-ct-panel', d.id);
      panel.className = 'absolute inset-0 hidden';
      const inner = document.createElement('div');
      inner.id = 'rhBV_' + d.id;
      inner.className = 'rh-bv-placeholder w-full h-full flex items-center justify-center';
      const p = document.createElement('p');
      p.className = 'text-gray-600 text-xs';
      p.textContent = 'Loading ' + d.label + '…';
      inner.appendChild(p);
      panel.appendChild(inner);
      content.appendChild(panel);
    });

    let styleEl = document.getElementById('rh-custom-styles');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'rh-custom-styles';
      document.head.appendChild(styleEl);
    }
    if (styleEl.textContent !== css) styleEl.textContent = css;
  }

  /* ── Inject CSS ───────────────────────────────────────────── */
  function injectStyles() {
    if (document.getElementById('rh-styles')) return;
    const s = document.createElement('style');
    s.id = 'rh-styles';
    s.textContent = `
      #resourceHubFab{transition:transform .2s,box-shadow .2s;animation:rhGlow 3s ease-in-out infinite}
      #resourceHubFab:hover{transform:scale(1.05);box-shadow:0 0 28px rgba(236,72,153,.45),0 0 8px rgba(236,72,153,.25)}
      #resourceHubFab .fab-badge{animation:rhPulse 2s infinite}
      @keyframes rhPulse{0%,100%{opacity:1}50%{opacity:.6}}
      @keyframes rhGlow{0%,100%{box-shadow:0 0 12px rgba(236,72,153,.25),inset 0 0 8px rgba(236,72,153,.08)}50%{box-shadow:0 0 18px rgba(236,72,153,.35),inset 0 0 12px rgba(236,72,153,.12)}}
      #resourceHubDrawer{transition:transform .3s cubic-bezier(.4,0,.2,1)}
      #resourceHubDrawer.rh-open{transform:translateX(0)!important}
      .rh-tab{transition:all .15s;position:relative}
      .rh-tab::after{content:'';position:absolute;bottom:0;left:50%;width:0;height:2px;transition:all .2s;transform:translateX(-50%)}
      .rh-tab.rh-active{color:#fff}
      .rh-tab[data-res=flock].rh-active::after{width:100%;background:#2dd4bf}
      .rh-tab[data-res=tlo].rh-active::after{width:100%;background:#818cf8}
      .rh-tab[data-res=accurint].rh-active::after{width:100%;background:#60a5fa}
      .rh-tab[data-res=whooster].rh-active::after{width:100%;background:#e879f9}
      .rh-tab[data-res=vigilant].rh-active::after{width:100%;background:#f87171}
      .rh-tab[data-res=trace].rh-active::after{width:100%;background:#fbbf24}
      .rh-tab[data-res=fmcsa].rh-active::after{width:100%;background:#60a5fa}
      .rh-tab[data-res=icacDataSystem].rh-active::after{width:100%;background:#fbbf24}
      .rh-tab[data-res=icacCops].rh-active::after{width:100%;background:#22d3ee}
      .rh-tab[data-res=gridcop].rh-active::after{width:100%;background:#a855f7}
      .rh-tab[data-res=callyo].rh-active::after{width:100%;background:#fb923c}
      .rh-tab[data-res=outlook].rh-active::after{width:100%;background:#38bdf8}
      .rh-tab[data-res=leadsOnline].rh-active::after{width:100%;background:#f59e0b}
      .rh-tab[data-res=claimSearch].rh-active::after{width:100%;background:#34d399}
      .rh-tab[data-res=osintIndustries].rh-active::after{width:100%;background:#c084fc}
      .rh-tab[data-res=idiCore].rh-active::after{width:100%;background:#f87171}
      .rh-bv-placeholder{background:rgba(10,15,28,.5);border:1px dashed rgba(255,255,255,.08);border-radius:8px}
      .rh-result-card{background:rgba(255,255,255,.03);border:1px solid rgba(255,255,255,.06);border-radius:10px;padding:14px;transition:border-color .15s}
      .rh-result-card:hover{border-color:rgba(255,255,255,.12)}
    `;
    document.head.appendChild(s);
  }

  /* ── Inject DOM ───────────────────────────────────────────── */
  function injectDOM() {
    if (document.getElementById('resourceHubFab')) return;

    // FAB
    const fab = document.createElement('button');
    fab.id = 'resourceHubFab';
    // z-index: above every app overlay (Connection Board 9999, P2P / BitTorrent
    // viewers and lightboxes 10000-10050) so the tray is reachable from any
    // screen, but below viper-ui's confirm (99998) and toasts (99999).
    fab.className = 'fixed w-12 h-12 rounded-xl flex items-center justify-center text-pink-300';
    fab.style.cssText = 'z-index:99990;bottom:24px;right:24px;display:none;background:rgba(236,72,153,.12);border:1px solid rgba(236,72,153,.30);backdrop-filter:blur(8px);';
    fab.title = 'Investigative Resources';
    fab.onclick = toggle;
    fab.innerHTML = `
      <svg class="w-5 h-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24">
        <path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/>
      </svg>
      <span id="resourceHubBadge" class="fab-badge absolute -top-1.5 -right-1.5 rounded-full bg-pink-500 text-white font-bold flex items-center justify-center border-2 border-[#0a0e14]" style="display:none;width:18px;height:18px;font-size:10px;">0</span>`;
    document.body.appendChild(fab);

    // Drawer
    const drawer = document.createElement('div');
    drawer.id = 'resourceHubDrawer';
    drawer.className = 'fixed top-0 right-0 h-full';
    drawer.style.cssText = 'z-index:99991;width:560px;transform:translateX(100%);';
    drawer.innerHTML = `
      <div class="h-full flex flex-col border-l border-cyan-500/20" style="background:rgba(10,14,22,.97);backdrop-filter:blur(24px);">
        <div class="flex items-center justify-between px-5 py-3 border-b border-white/5 flex-shrink-0">
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-lg bg-gradient-to-br from-cyan-500/20 to-blue-500/20 flex items-center justify-center border border-cyan-500/20">
              <svg class="w-4 h-4 text-cyan-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>
            </div>
            <h3 class="text-sm font-bold text-white tracking-wide">INVESTIGATIVE RESOURCES</h3>
          </div>
          <div class="flex items-center gap-1">
            <button id="rhZoomOut" class="p-2 rounded-lg hover:bg-white/5 text-gray-500 hover:text-white transition" title="Zoom out" onclick="window._rhZoomStep(-1)">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-4.35-4.35M11 8v0M7 11h8a4 4 0 100-8 4 4 0 000 8z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7h6"/></svg>
            </button>
            <span id="rhZoomLabel" class="text-[10px] font-mono text-gray-400 min-w-[34px] text-center select-none" title="Click to reset" onclick="window._rhZoomReset()" style="cursor:pointer;">100%</span>
            <button id="rhZoomIn" class="p-2 rounded-lg hover:bg-white/5 text-gray-500 hover:text-white transition" title="Zoom in" onclick="window._rhZoomStep(1)">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-4.35-4.35M11 8v0M7 11h8a4 4 0 100-8 4 4 0 000 8z"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M11 5v6M8 8h6"/></svg>
            </button>
            <div class="w-px h-5 bg-white/10 mx-1"></div>
            <button id="rhCapturePdfBtn" class="p-2 rounded-lg hover:bg-white/5 text-gray-500 hover:text-white transition disabled:opacity-30 disabled:cursor-not-allowed" title="Save current view as PDF → Evidence" onclick="window._rhCapturePdf()">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
            </button>
            <button id="rhCaptureHtmlBtn" class="p-2 rounded-lg hover:bg-white/5 text-gray-500 hover:text-white transition disabled:opacity-30 disabled:cursor-not-allowed" title="Save current view as SingleFile HTML (inlined assets) → Evidence" onclick="window._rhCaptureHtml()">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4"/></svg>
            </button>
            <button id="rhSendBoardBtn" class="p-2 rounded-lg hover:bg-white/5 text-gray-500 hover:text-white transition disabled:opacity-30 disabled:cursor-not-allowed" title="Send to Connection Board: snapshot this page as a card (saved to Evidence, linked to a pin)" onclick="window._rhSendToBoard()" style="display:none;">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="14" rx="2" stroke-width="2"/><circle cx="8" cy="9" r="1.5" fill="currentColor"/><circle cx="16" cy="13" r="1.5" fill="currentColor"/><path stroke-linecap="round" stroke-width="1.6" d="M8 9l8 4"/><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 18v3m-3 0h6"/></svg>
            </button>
            <button id="rhExpandBtn" class="p-2 rounded-lg hover:bg-white/5 text-gray-500 hover:text-white transition" title="Expand" onclick="window._rhToggleExpand()">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4"/></svg>
            </button>
            <button class="p-2 rounded-lg hover:bg-white/5 text-gray-500 hover:text-white transition" title="Close" onclick="window._rhClose()">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>
            </button>
          </div>
        </div>
        <div id="rhTabBar" class="flex border-b border-white/5 px-3 flex-shrink-0 gap-1 overflow-x-auto" style="min-height:42px;"></div>
        <div id="rhContent" class="flex-1 min-h-0 relative">
          <div id="rhPanel_flock" class="absolute inset-0 hidden">
            <div id="rhBV_flock" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading Flock Safety…</p></div>
          </div>
          <div id="rhPanel_tlo" class="absolute inset-0 hidden">
            <div id="rhBV_tlo" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading TLO / TransUnion…</p></div>
          </div>
          <div id="rhPanel_accurint" class="absolute inset-0 hidden">
            <div id="rhBV_accurint" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading LexisNexis Accurint…</p></div>
          </div>
          <div id="rhPanel_whooster" class="absolute inset-0 hidden">
            <div id="rhBV_whooster" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading Whooster…</p></div>
          </div>
          <div id="rhPanel_vigilant" class="absolute inset-0 hidden">
            <div id="rhBV_vigilant" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading Vigilant VehicleManager…</p></div>
          </div>
          <div id="rhPanel_icacDataSystem" class="absolute inset-0 hidden">
            <div id="rhBV_icacDataSystem" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading ICAC Data System…</p></div>
          </div>
          <div id="rhPanel_icacCops" class="absolute inset-0 hidden">
            <div id="rhBV_icacCops" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading ICACCOPS…</p></div>
          </div>
          <div id="rhPanel_gridcop" class="absolute inset-0 hidden">
            <div id="rhBV_gridcop" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading Gridcop…</p></div>
          </div>
          <div id="rhPanel_callyo" class="absolute inset-0 hidden">
            <div id="rhBV_callyo" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading Callyo…</p></div>
          </div>
          <div id="rhPanel_outlook" class="absolute inset-0 hidden">
            <div id="rhBV_outlook" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading Outlook Email…</p></div>
          </div>
          <div id="rhPanel_leadsOnline" class="absolute inset-0 hidden">
            <div id="rhBV_leadsOnline" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading LeadsOnline…</p></div>
          </div>
          <div id="rhPanel_claimSearch" class="absolute inset-0 hidden">
            <div id="rhBV_claimSearch" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading ISO ClaimSearch…</p></div>
          </div>
          <div id="rhPanel_osintIndustries" class="absolute inset-0 hidden">
            <div id="rhBV_osintIndustries" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading OSINT Industries…</p></div>
          </div>
          <div id="rhPanel_idiCore" class="absolute inset-0 hidden">
            <div id="rhBV_idiCore" class="rh-bv-placeholder w-full h-full flex items-center justify-center"><p class="text-gray-600 text-xs">Loading idiCORE…</p></div>
          </div>
          <div id="rhPanel_trace" class="absolute inset-0 hidden overflow-y-auto">
            <div class="p-5 space-y-4">
              <div class="flex items-center gap-2 mb-1">
                <div class="w-7 h-7 rounded-lg bg-amber-500/15 flex items-center justify-center border border-amber-500/20">
                  <svg class="w-3.5 h-3.5 text-amber-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"/></svg>
                </div>
                <div>
                  <h4 class="text-sm font-bold text-white">TRACE Network</h4>
                  <p class="text-[10px] text-gray-500" id="rhTraceStatus">Not connected</p>
                </div>
              </div>
              <div class="space-y-3">
                <select id="rhTraceType" class="w-full px-3 py-2 rounded-lg bg-white/5 border border-white/10 text-white text-xs focus:border-amber-400/50 outline-none">
                  <option value="plate">License Plate</option>
                  <option value="name">Person Name</option>
                  <option value="mc">MC / MX Number</option>
                  <option value="dot">USDOT Number</option>
                  <option value="trailer">Trailer Plate</option>
                  <option value="dl">Driver License #</option>
                  <option value="serial">Serial Number</option>
                </select>
                <div class="flex gap-2">
                  <input id="rhTraceInput" type="text" placeholder="Enter search term…" class="flex-1 px-3 py-2 rounded-lg bg-white/5 border border-white/10 text-white text-xs placeholder-gray-500 focus:border-amber-400/50 outline-none" onkeydown="if(event.key==='Enter') window._rhTraceSearch()">
                  <input id="rhTraceState" type="text" placeholder="State" maxlength="2" class="w-16 px-2 py-2 rounded-lg bg-white/5 border border-white/10 text-white text-xs placeholder-gray-500 focus:border-amber-400/50 outline-none uppercase" style="display:none;" onkeydown="if(event.key==='Enter') window._rhTraceSearch()">
                  <button onclick="window._rhTraceSearch()" class="px-4 py-2 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 text-xs font-medium border border-amber-500/20 transition flex items-center gap-1.5">
                    <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>Search
                  </button>
                </div>
              </div>
              <div id="rhTraceResults" class="space-y-3"></div>
            </div>
          </div>
          <div id="rhPanel_fmcsa" class="absolute inset-0 hidden overflow-y-auto">
            <div class="p-5 space-y-4">
              <div class="flex items-center gap-2 mb-1">
                <div class="w-7 h-7 rounded-lg bg-blue-500/15 flex items-center justify-center border border-blue-500/20">
                  <svg class="w-3.5 h-3.5 text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4"/></svg>
                </div>
                <div>
                  <h4 class="text-sm font-bold text-white">FMCSA Carrier Lookup</h4>
                  <p class="text-[10px] text-gray-500">SAFER Database</p>
                </div>
              </div>
              <div class="space-y-3">
                <select id="rhFmcsaType" class="w-full px-3 py-2 rounded-lg bg-white/5 border border-white/10 text-white text-xs focus:border-blue-400/50 outline-none">
                  <option value="NAME">Company Name</option>
                  <option value="USDOT">USDOT Number</option>
                  <option value="MC_MX">MC/MX Number</option>
                </select>
                <div class="flex gap-2">
                  <input id="rhFmcsaInput" type="text" placeholder="Search carrier name, DOT#, or MC/MX#" class="flex-1 px-3 py-2 rounded-lg bg-white/5 border border-white/10 text-white text-xs placeholder-gray-500 focus:border-blue-400/50 outline-none" onkeydown="if(event.key==='Enter') window._rhFmcsaSearch()">
                  <button onclick="window._rhFmcsaSearch()" class="px-4 py-2 rounded-lg bg-blue-500/20 hover:bg-blue-500/30 text-blue-300 text-xs font-medium border border-blue-500/20 transition flex items-center gap-1.5">
                    <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>Search
                  </button>
                </div>
              </div>
              <div id="rhFmcsaResults" class="space-y-3"></div>
            </div>
          </div>
        </div>
      </div>`;
    document.body.appendChild(drawer);
  }

  /* ── FAB visibility ───────────────────────────────────────── */
  function updateFab() {
    const active = enabled();
    const fab = document.getElementById('resourceHubFab');
    const badge = document.getElementById('resourceHubBadge');
    if (!fab) return;
    fab.style.display = active.length > 0 ? 'flex' : 'none';
    if (active.length > 1) {
      badge.style.display = 'flex';
      badge.textContent = active.length;
    } else {
      badge.style.display = 'none';
    }
  }

  /* ── Tab bar ──────────────────────────────────────────────── */
  function buildTabBar() {
    const bar = document.getElementById('rhTabBar');
    if (!bar) return;
    const active = enabled();
    const tabFor = (r) =>
      `<button class="rh-tab px-4 py-2.5 text-xs font-semibold text-gray-500 hover:text-gray-300 whitespace-nowrap transition" data-res="${esc(r.id)}" onclick="window._rhSwitchTab('${esc(r.id)}')"${r.custom ? ` title="${esc(r.description || r.url)}"` : ''}>${esc(r.label)}</button>`;

    const builtins = active.filter(r => !r.custom);
    const customs = active.filter(r => r.custom);

    // Custom tools get their own labelled group at the end of the bar so
    // an examiner can tell at a glance which resources are agency-issued
    // and which they added themselves.
    let html = builtins.map(tabFor).join('');
    if (customs.length) {
      html += `<div class="flex items-center gap-2 pl-3 pr-1 flex-shrink-0" title="Tools you added yourself">
          <div class="w-px h-5 bg-white/10"></div>
          <span class="text-[9px] font-bold uppercase tracking-widest text-cyan-500/70 whitespace-nowrap">My Tools</span>
        </div>` + customs.map(tabFor).join('');
    }
    bar.innerHTML = html;
    if (!active.find(r => r.id === rhActiveTab) && active.length) rhActiveTab = active[0].id;
    highlightTab();
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function highlightTab() {
    document.querySelectorAll('.rh-tab').forEach(t =>
      t.classList.toggle('rh-active', t.dataset.res === rhActiveTab)
    );
  }

  /* ── Panel switching ──────────────────────────────────────── */
  function showPanel(resId) {
    RESOURCES.forEach(r => {
      const p = document.getElementById('rhPanel_' + r.id);
      if (p) p.classList.add('hidden');
      if (r.isBV) hideBV(r.id);
    });
    const panel = document.getElementById('rhPanel_' + resId);
    if (panel) panel.classList.remove('hidden');
    const res = RESOURCES.find(r => r.id === resId);
    if (res && res.isBV && rhOpen) {
      requestAnimationFrame(() => positionBV(resId));
    }
    rhActiveTab = resId;
    highlightTab();
    if (resId === 'trace') updateTraceStatus();
  }

  /* ── BrowserView positioning ──────────────────────────────── */
  function positionBV(resId) {
    const el = document.getElementById('rhBV_' + resId);
    if (!el || !window.electronAPI) return;
    const r = el.getBoundingClientRect();
    // viper-prefs.js applies CSS `zoom` on <body> for font scaling.
    // In Chromium, getBoundingClientRect for elements inside a zoomed
    // ancestor returns layout-pixel (pre-zoom) coordinates, while
    // BrowserView.setBounds expects the window's CSS pixels (the
    // post-zoom space the user sees). Multiply by the live body zoom
    // so the BV lines up with the drawer at any font scale.
    let z = 1;
    try {
      const cz = parseFloat(getComputedStyle(document.body).zoom);
      if (cz && !Number.isNaN(cz) && cz > 0) z = cz;
    } catch (_) { /* ignore */ }
    const b = {
      x: Math.round(r.x * z),
      y: Math.round(r.y * z),
      width: Math.round(r.width * z),
      height: Math.round(r.height * z)
    };
    if (b.width < 10 || b.height < 10) return;
    const res = RESOURCES.find(r => r.id === resId);
    if (res && res.custom) {
      // One generic bridge for every user-added tool. The url + label ride
      // along because main creates the view lazily on first show and has
      // no other source for them (the metadata lives in localStorage).
      window.electronAPI.customToolSetBounds({ id: resId, bounds: b });
      window.electronAPI.customToolSetVisible({
        id: resId, visible: true, url: res.url, label: res.label, bounds: b,
      });
      return;
    }
    if (resId === 'flock') { window.electronAPI.flockSetBounds(b); window.electronAPI.flockSetVisible(true); }
    if (resId === 'tlo')   { window.electronAPI.tloSetBounds(b);   window.electronAPI.tloSetVisible(true); }
    if (resId === 'accurint') { window.electronAPI.accurintSetBounds(b); window.electronAPI.accurintSetVisible(true); }
    if (resId === 'whooster') { window.electronAPI.whoosterSetBounds(b); window.electronAPI.whoosterSetVisible(true); }
    if (resId === 'vigilant') { window.electronAPI.vigilantSetBounds(b); window.electronAPI.vigilantSetVisible(true); }
    if (resId === 'icacDataSystem') { window.electronAPI.icacDataSystemSetBounds(b); window.electronAPI.icacDataSystemSetVisible(true); }
    if (resId === 'icacCops')       { window.electronAPI.icacCopsSetBounds(b);       window.electronAPI.icacCopsSetVisible(true); }
    if (resId === 'gridcop')        { window.electronAPI.gridcopSetBounds(b);        window.electronAPI.gridcopSetVisible(true); }
    if (resId === 'callyo')         { window.electronAPI.callyoSetBounds(b);         window.electronAPI.callyoSetVisible(true); }
    if (resId === 'outlook')        { window.electronAPI.outlookSetBounds(b);        window.electronAPI.outlookSetVisible(true); }
    if (resId === 'leadsOnline')    { window.electronAPI.leadsOnlineSetBounds(b);    window.electronAPI.leadsOnlineSetVisible(true); }
    if (resId === 'claimSearch')    { window.electronAPI.claimSearchSetBounds(b);    window.electronAPI.claimSearchSetVisible(true); }
    if (resId === 'osintIndustries'){ window.electronAPI.osintIndustriesSetBounds(b); window.electronAPI.osintIndustriesSetVisible(true); }
    if (resId === 'idiCore')        { window.electronAPI.idiCoreSetBounds(b);        window.electronAPI.idiCoreSetVisible(true); }
    // Re-assert the persisted per-BV zoom every time a BV is shown so it
    // survives reloads, lazy-init, and tab switches.
    if (window.electronAPI && window.electronAPI.rhSetZoom) {
      try { window.electronAPI.rhSetZoom(resId, getZoomFactor(resId)); } catch (_) {}
    }
  }

  function hideBV(resId) {
    if (!window.electronAPI) return;
    if (window.CustomTools && window.CustomTools.isCustomId(resId)) {
      if (window.electronAPI.customToolSetVisible) {
        window.electronAPI.customToolSetVisible({ id: resId, visible: false });
      }
      return;
    }
    if (resId === 'flock') window.electronAPI.flockSetVisible(false);
    if (resId === 'tlo')   window.electronAPI.tloSetVisible(false);
    if (resId === 'accurint') window.electronAPI.accurintSetVisible(false);
    if (resId === 'whooster') window.electronAPI.whoosterSetVisible(false);
    if (resId === 'vigilant') window.electronAPI.vigilantSetVisible(false);
    if (resId === 'icacDataSystem') window.electronAPI.icacDataSystemSetVisible(false);
    if (resId === 'icacCops')       window.electronAPI.icacCopsSetVisible(false);
    if (resId === 'gridcop')        window.electronAPI.gridcopSetVisible(false);
    if (resId === 'callyo')         window.electronAPI.callyoSetVisible(false);
    if (resId === 'outlook')        window.electronAPI.outlookSetVisible(false);
    if (resId === 'leadsOnline')    window.electronAPI.leadsOnlineSetVisible(false);
    if (resId === 'claimSearch')    window.electronAPI.claimSearchSetVisible(false);
    if (resId === 'osintIndustries')window.electronAPI.osintIndustriesSetVisible(false);
    if (resId === 'idiCore')        window.electronAPI.idiCoreSetVisible(false);
  }

  function hideAllBVs() { RESOURCES.filter(r => r.isBV).forEach(r => hideBV(r.id)); }

  /**
   * A resource can be turned off (or a custom tool deleted) while its
   * BrowserView is on screen. A BrowserView is an OS-level overlay, not a
   * DOM node, so simply rebuilding the tab bar leaves it floating over the
   * app with no tab to close it — the drawer looks wedged. Always hide the
   * departing view and move to a tab that still exists.
   */
  function refreshAfterResourceChange() {
    const previous = rhActiveTab;
    const active = enabled();               // also runs syncResources()
    updateFab();

    const stillThere = active.some(r => r.id === previous);
    if (!stillThere && previous) hideBV(previous);

    if (!rhOpen) return;

    if (!active.length) { close(); return; }
    if (stillThere) { buildTabBar(); return; }

    // buildTabBar re-points rhActiveTab at the first surviving resource;
    // switchTab then does the show/position dance.
    buildTabBar();
    switchTab(rhActiveTab || active[0].id);
  }

  /* ── Open / Close / Toggle ────────────────────────────────── */
  function toggle() { rhOpen ? close() : open(); }

  function open() {
    const active = enabled();
    if (!active.length) return;
    buildTabBar();
    if (!rhActiveTab || !active.find(r => r.id === rhActiveTab)) rhActiveTab = active[0].id;
    const drawer = document.getElementById('resourceHubDrawer');
    drawer.classList.add('rh-open');
    rhOpen = true;
    const res = RESOURCES.find(r => r.id === rhActiveTab);
    if (res && res.isBV) {
      RESOURCES.forEach(r => { const p = document.getElementById('rhPanel_' + r.id); if (p) p.classList.add('hidden'); });
      const panel = document.getElementById('rhPanel_' + rhActiveTab);
      if (panel) panel.classList.remove('hidden');
      highlightTab();
      setTimeout(() => { if (rhOpen) positionBV(rhActiveTab); }, 350);
    } else {
      showPanel(rhActiveTab);
    }
    updateZoomLabel();
  }

  function close() {
    const drawer = document.getElementById('resourceHubDrawer');
    drawer.classList.remove('rh-open');
    hideAllBVs();
    rhOpen = false;
    if (rhExpanded) { rhExpanded = false; drawer.style.width = '560px'; }
  }

  function toggleExpand() {
    const drawer = document.getElementById('resourceHubDrawer');
    rhExpanded = !rhExpanded;
    drawer.style.width = rhExpanded ? 'calc(100vw - 256px)' : '560px';
    setTimeout(() => {
      const res = RESOURCES.find(r => r.id === rhActiveTab);
      if (res && res.isBV && rhOpen) positionBV(rhActiveTab);
    }, 320);
  }

  function switchTab(resId) {
    showPanel(resId);
    const res = RESOURCES.find(r => r.id === resId);
    if (res && res.isBV && rhOpen) setTimeout(() => positionBV(resId), 50);
    updateZoomLabel();
  }

  /* ── Per-BV zoom controls ─────────────────────────────────── */
  // Persisted zoom factor per resource id, e.g. { flock: 1.1, tlo: 0.9 }
  const RH_ZOOM_KEY = 'viperRhZoomFactors';
  function loadZoomMap() {
    try { return JSON.parse(localStorage.getItem(RH_ZOOM_KEY)) || {}; }
    catch (_) { return {}; }
  }
  function saveZoomMap(m) {
    try { localStorage.setItem(RH_ZOOM_KEY, JSON.stringify(m)); } catch (_) {}
  }
  function getZoomFactor(resId) {
    const m = loadZoomMap();
    const v = parseFloat(m[resId]);
    return (v && !Number.isNaN(v)) ? v : 1.0;
  }
  function setZoomFactor(resId, f) {
    const clamped = Math.max(0.5, Math.min(2.0, f));
    const m = loadZoomMap();
    m[resId] = clamped;
    saveZoomMap(m);
    if (window.electronAPI && window.electronAPI.rhSetZoom) {
      window.electronAPI.rhSetZoom(resId, clamped);
    }
    updateZoomLabel();
  }
  function applyZoomToActive() {
    const res = RESOURCES.find(r => r.id === rhActiveTab);
    if (!res || !res.isBV) return;
    const f = getZoomFactor(rhActiveTab);
    if (window.electronAPI && window.electronAPI.rhSetZoom) {
      window.electronAPI.rhSetZoom(rhActiveTab, f);
    }
  }
  function updateZoomLabel() {
    const lbl = document.getElementById('rhZoomLabel');
    const out = document.getElementById('rhZoomOut');
    const inn = document.getElementById('rhZoomIn');
    const cap = document.getElementById('rhCapturePdfBtn');
    const caph = document.getElementById('rhCaptureHtmlBtn');
    if (!lbl) return;
    const res = RESOURCES.find(r => r.id === rhActiveTab);
    const isBV = !!(res && res.isBV);
    // Zoom + Capture controls only meaningful for BV-backed tabs
    [lbl, out, inn, cap, caph].forEach(el => { if (el) el.style.display = isBV ? '' : 'none'; });
    const sb = document.getElementById('rhSendBoardBtn');
    if (sb) sb.style.display = (isBV && window.CBImport && window.ConnectionBoard && window.electronAPI && window.electronAPI.resourceHubCapturePng) ? '' : 'none';
    if (isBV) {
      const f = getZoomFactor(rhActiveTab);
      lbl.textContent = Math.round(f * 100) + '%';
    }
  }
  function zoomStep(delta) {
    const res = RESOURCES.find(r => r.id === rhActiveTab);
    if (!res || !res.isBV) return;
    const cur = getZoomFactor(rhActiveTab);
    setZoomFactor(rhActiveTab, cur + (delta * 0.1));
  }
  function zoomReset() {
    const res = RESOURCES.find(r => r.id === rhActiveTab);
    if (!res || !res.isBV) return;
    setZoomFactor(rhActiveTab, 1.0);
  }

  /* ── Capture current BrowserView as PDF ────────────────────
   * Routes through the same destination-picker modal as
   * intercepted downloads (rh-download-ready). */
  async function capturePdf() {
    const res = RESOURCES.find(r => r.id === rhActiveTab);
    if (!res || !res.isBV) {
      viperToast('Switch to a web resource tab first.', 'warning');
      return;
    }
    if (!window.electronAPI || !window.electronAPI.resourceHubCapturePdf) {
      viperToast('PDF capture unavailable (electronAPI missing).', 'error');
      return;
    }
    const btn = document.getElementById('rhCapturePdfBtn');
    if (btn) btn.disabled = true;
    try {
      viperToast(`Capturing ${res.label} as PDF…`, 'info');
      const r = await window.electronAPI.resourceHubCapturePdf({ resourceId: res.id });
      if (!r || !r.success) {
        viperToast('PDF capture failed: ' + ((r && r.error) || 'unknown'), 'error');
      }
      // On success the main process emits rh-download-ready,
      // which opens the destination-picker modal automatically.
    } catch (e) {
      console.error('[ResourceHub] capturePdf', e);
      viperToast('PDF capture error: ' + (e.message || e), 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ── Capture current BrowserView as SingleFile HTML ──────── */
  async function captureHtml() {
    const res = RESOURCES.find(r => r.id === rhActiveTab);
    if (!res || !res.isBV) {
      viperToast('Switch to a web resource tab first.', 'warning');
      return;
    }
    if (!window.electronAPI || !window.electronAPI.resourceHubCaptureHtml) {
      viperToast('HTML capture unavailable (electronAPI missing).', 'error');
      return;
    }
    const btn = document.getElementById('rhCaptureHtmlBtn');
    if (btn) btn.disabled = true;
    try {
      viperToast(`Archiving ${res.label} as SingleFile HTML… (this can take ~10–20s)`, 'info');
      const r = await window.electronAPI.resourceHubCaptureHtml({ resourceId: res.id });
      if (!r || !r.success) {
        viperToast('HTML archive failed: ' + ((r && r.error) || 'unknown'), 'error');
      }
    } catch (e) {
      console.error('[ResourceHub] captureHtml', e);
      viperToast('HTML archive error: ' + (e.message || e), 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ── Trace Network Search ─────────────────────────────────── */
  /* ── Send current BrowserView to the Connection Board ───────
   * Snapshots the visible page as a PNG, hides the native view (it sits
   * above all DOM) while the card modal is up, then restores it. */
  async function sendToBoard() {
    const res = RESOURCES.find(r => r.id === rhActiveTab);
    if (!res || !res.isBV) { viperToast('Switch to a web resource tab first.', 'warning'); return; }
    if (!window.CBImport || !window.electronAPI || !window.electronAPI.resourceHubCapturePng) {
      viperToast('Connection Board is not available on this page.', 'warning'); return;
    }
    if (typeof currentCase === 'undefined' || !currentCase) { viperToast('Open a case first.', 'warning'); return; }
    const btn = document.getElementById('rhSendBoardBtn');
    if (btn) btn.disabled = true;
    const resId = res.id;
    try {
      const r = await window.electronAPI.resourceHubCapturePng({ resourceId: resId });
      if (!r || !r.success || !r.dataUrl) { viperToast('Snapshot failed: ' + ((r && r.error) || 'unknown'), 'error'); return; }
      hideBV(resId);
      window.CBImport.openCardModal({
        image: r.dataUrl,
        source: res.label || r.label || resId,
        sourceUrl: r.url || '',
        title: r.title || '',
        kind: 'tray',
        onClose: function () {
          if (rhOpen && rhActiveTab === resId) requestAnimationFrame(() => positionBV(resId));
        }
      });
    } catch (e) {
      console.error('[ResourceHub] sendToBoard', e);
      viperToast('Send to board failed: ' + (e.message || e), 'error');
      if (rhOpen && rhActiveTab === resId) positionBV(resId);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* ── Trace Network Search ─────────────────────────────────── */
  function updateTraceStatus() {
    const el = document.getElementById('rhTraceStatus');
    if (!el) return;
    if (typeof TraceSearch === 'undefined') { el.textContent = 'Module not loaded'; return; }
    const st = TraceSearch.connectionStatus();
    if (!st.enabled) el.textContent = 'Disabled — enable in Settings';
    else if (!st.registered) el.textContent = 'Not registered';
    else el.textContent = 'Connected — ' + st.agency;
  }

  async function traceSearch() {
    const type = document.getElementById('rhTraceType').value;
    const input = document.getElementById('rhTraceInput').value.trim();
    const state = document.getElementById('rhTraceState').value.trim().toUpperCase();
    const out = document.getElementById('rhTraceResults');
    if (!input) { viperToast('Enter a search term.', 'error'); return; }
    if (typeof TraceSearch === 'undefined' || !TraceSearch.isEnabled()) { viperToast('TRACE Network is not enabled. Turn it on in Settings.', 'warning'); return; }
    if (!TraceSearch.isRegistered()) { viperToast('Register with TRACE Network first in Settings.', 'warning'); return; }

    let tokens = [];
    try {
      switch (type) {
        case 'plate': { const k = state ? input.toUpperCase() + ':' + state : input.toUpperCase(); tokens = [{ token_hash: await TraceSearch.sha256(k), token_type: 'vehicle_plate', tier: 1, case_type: 'cargo' }]; break; }
        case 'name':  { const p = input.trim().split(/\s+/), f = p.join(' ').toUpperCase(); tokens = [{ token_hash: await TraceSearch.sha256(f), token_type: 'suspect_exact', tier: 1, case_type: 'cargo' }]; if (p.length >= 2) tokens.push({ token_hash: await TraceSearch.sha256(p[p.length - 1].toUpperCase()), token_type: 'suspect_desc', tier: 2, case_type: 'cargo' }); break; }
        case 'mc':      tokens = [{ token_hash: await TraceSearch.sha256(input.toUpperCase()), token_type: 'cargo_mc',      tier: 1, case_type: 'cargo' }]; break;
        case 'dot':     tokens = [{ token_hash: await TraceSearch.sha256(input.toUpperCase()), token_type: 'cargo_mc',      tier: 1, case_type: 'cargo' }]; break;
        case 'trailer': { const k = state ? input.toUpperCase() + ':' + state : input.toUpperCase(); tokens = [{ token_hash: await TraceSearch.sha256(k), token_type: 'cargo_trailer', tier: 1, case_type: 'cargo' }]; break; }
        case 'dl':      tokens = [{ token_hash: await TraceSearch.sha256(input.toUpperCase()), token_type: 'cargo_dl',      tier: 1, case_type: 'cargo' }]; break;
        case 'serial':  tokens = [{ token_hash: await TraceSearch.sha256(input.toUpperCase()), token_type: 'serial_number', tier: 1, case_type: 'cargo' }]; break;
      }
    } catch (e) { viperToast('Error hashing tokens.', 'error'); return; }

    out.innerHTML = '<div class="flex flex-col items-center justify-center py-12 text-gray-500"><svg class="w-7 h-7 animate-spin text-amber-400 mb-3" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"/><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/></svg><p class="text-xs">Searching TRACE Network…</p></div>';

    try {
      const result = await TraceSearch.search(tokens, 'VIPER-SEARCH', 'Resource Hub search', 'manual');
      if (!result.match_count) {
        out.innerHTML = '<div class="flex flex-col items-center py-12 text-center"><svg class="w-10 h-10 text-gray-600 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M9.172 16.172a4 4 0 015.656 0M9 10h.01M15 10h.01M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z"/></svg><p class="text-sm text-gray-400 font-medium">No matches found</p><p class="text-xs text-gray-600 mt-1">' + tokens.length + ' token(s) searched</p></div>';
      } else {
        const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const TIERS = {
          red:    { label: 'STRONG CONNECTION — HIGH',     dot: 'bg-red-400',   band: 'border-red-500/50',   head: 'from-red-500/15',   text: 'text-red-300' },
          green:  { label: 'POTENTIAL CONNECTION — MODERATE', dot: 'bg-green-400', band: 'border-green-500/50', head: 'from-green-500/15', text: 'text-green-300' },
          orange: { label: 'POSSIBLE CONNECTION — LOW',    dot: 'bg-amber-400', band: 'border-amber-500/50', head: 'from-amber-500/15', text: 'text-amber-300' },
        };
        const CASE_TYPE = { retail: { tag: 'RETAIL', label: 'Retail Theft', icon: '🛒' }, cargo: { tag: 'CARGO', label: 'Cargo Theft', icon: '🚛' } };
        const fmtDist = (d) => {
          const n = (typeof d === 'number') ? d : parseFloat(d);
          if (isNaN(n)) return '';
          const r = Math.round(n);
          return (r < 1 ? '<1' : r) + ' mi';
        };
        out.innerHTML = '<p class="text-xs text-amber-400/80 font-medium mb-3">' + result.match_count + ' match(es) across TRACE network</p>' +
          (result.matches || []).map(m => {
            const tier = TIERS[String(m.confidence || '').toLowerCase()] || { label: 'POTENTIAL CONNECTION', dot: 'bg-gray-400', band: 'border-gray-600/50', head: 'from-gray-500/10', text: 'text-gray-300' };
            const ct = CASE_TYPE[String(m.case_type || '').toLowerCase()] || null;
            const chips = (Array.isArray(m.matched_on) ? m.matched_on : (m.matched_on ? [m.matched_on] : []))
              .map(c => '<span class="inline-block px-2 py-0.5 rounded bg-white/5 border border-white/10 text-[10px] text-gray-300 mr-1 mb-1">' + esc(c) + '</span>').join('');
            const dist = fmtDist(m.distance_miles);
            const loc = [m.city ? esc(m.city) + (m.state ? ', ' + esc(m.state) : '') : '', dist].filter(Boolean).join(' · ');

            const colMatched = chips
              ? '<div><div class="text-[10px] uppercase tracking-wider text-gray-500 mb-1.5">Matched On</div><div class="flex flex-wrap">' + chips + '</div></div>'
              : '';
            const colStore =
              '<div><div class="text-[10px] uppercase tracking-wider text-gray-500 mb-1.5">Reporting Store</div>' +
              '<div class="text-white text-sm font-bold leading-tight">' + esc(m.store_name || 'Unknown Store') + '</div>' +
              (loc ? '<div class="text-xs text-gray-500 mt-1">📍 ' + loc + '</div>' : '') + '</div>';

            const hasContact = m.contact_name || m.contact_phone || m.contact_email;
            const colContact = hasContact
              ? '<div><div class="text-[10px] uppercase tracking-wider text-gray-500 mb-1.5">Contact to Verify</div>' +
                (m.contact_name ? '<div class="text-white text-sm font-semibold">' + esc(m.contact_name) + '</div>' : '') +
                (m.contact_phone ? '<div class="text-xs mt-1"><span class="text-pink-400">📞</span> <a href="tel:' + esc(m.contact_phone) + '" class="text-gray-300 hover:text-white">' + esc(m.contact_phone) + '</a></div>' : '') +
                (m.contact_email ? '<div class="text-xs mt-0.5"><span class="text-gray-400">✉</span> <a href="mailto:' + esc(m.contact_email) + '" class="text-gray-300 hover:text-white break-all">' + esc(m.contact_email) + '</a></div>' : '') +
                '<div class="text-[10px] text-gray-600 italic mt-1.5 leading-snug">Contact this party to independently verify before taking action.</div></div>'
              : '<div><div class="text-[10px] uppercase tracking-wider text-gray-500 mb-1.5">Contact to Verify</div><div class="text-xs text-gray-600 italic">No contact published by reporting party.</div></div>';

            const colCase =
              '<div><div class="text-[10px] uppercase tracking-wider text-gray-500 mb-1.5">Their Case</div>' +
              (m.case_ref ? '<div class="text-cyan-400 text-sm font-bold font-mono">' + esc(m.case_ref) + '</div>' : '<div class="text-gray-600 text-sm">—</div>') +
              (ct ? '<div class="text-xs text-gray-400 mt-1">' + ct.icon + ' ' + ct.label + '</div>' : (m.case_type ? '<div class="text-xs text-gray-400 mt-1">' + esc(m.case_type) + '</div>' : '')) +
              (m.distant_flag ? '<div class="text-[10px] text-amber-400/80 mt-1">⚠ Outside normal range</div>' : '') + '</div>';

            return '<div class="rh-result-card mb-3 border ' + tier.band + ' rounded-lg overflow-hidden">' +
              '<div class="flex items-center justify-between px-3 py-2 bg-gradient-to-r ' + tier.head + ' to-transparent border-b ' + tier.band + '">' +
                '<div class="flex items-center gap-2"><span class="w-2 h-2 rounded-full ' + tier.dot + '"></span>' +
                  '<span class="text-[11px] font-bold uppercase tracking-wider ' + tier.text + '">' + tier.label + '</span></div>' +
                (ct ? '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-white/5 border border-white/10 text-gray-300">' + ct.icon + ' ' + ct.tag + '</span>' : '') +
              '</div>' +
              '<div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 p-3">' +
                colMatched + colStore + colContact + colCase +
              '</div></div>';
          }).join('');
      }
    } catch (e) {
      out.innerHTML = '<div class="flex flex-col items-center py-12 text-center"><svg class="w-10 h-10 text-red-400 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z"/></svg><p class="text-sm text-red-400 font-medium">' + (e.message || 'Search failed') + '</p></div>';
    }
  }

  /* ── FMCSA Search ─────────────────────────────────────────── */
  async function fmcsaSearch() {
    const type = document.getElementById('rhFmcsaType').value;
    const input = document.getElementById('rhFmcsaInput').value.trim();
    const out = document.getElementById('rhFmcsaResults');
    if (!input) { viperToast('Enter a search term.', 'error'); return; }

    out.innerHTML = '<div class="flex flex-col items-center py-12 text-gray-500"><svg class="w-7 h-7 animate-spin text-blue-400 mb-3" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"/><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/></svg><p class="text-xs">Searching FMCSA for "' + input + '"…</p></div>';

    try {
      const result = await window.electronAPI.fmcsaLookup({ type, query: input });
      if (!result.success) { fmcsaError(out, result.error); return; }
      fmcsaRender(out, result.carriers, input, result.isList);
    } catch (e) { fmcsaError(out, e.message || 'Lookup failed'); }
  }

  async function fmcsaLookupByDot(dot) {
    const out = document.getElementById('rhFmcsaResults');
    out.innerHTML = '<div class="flex flex-col items-center py-12 text-gray-500"><svg class="w-7 h-7 animate-spin text-blue-400 mb-3" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"/><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/></svg><p class="text-xs">Loading DOT# ' + dot + '…</p></div>';
    try {
      const result = await window.electronAPI.fmcsaLookup({ type: 'USDOT', query: dot });
      if (result.success) fmcsaRender(out, result.carriers, dot);
      else fmcsaError(out, result.error);
    } catch (e) { fmcsaError(out, e.message); }
  }

  function fmcsaError(el, msg) {
    el.innerHTML = '<div class="flex flex-col items-center py-12 text-center"><svg class="w-10 h-10 text-red-400 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L4.082 16.5c-.77.833.192 2.5 1.732 2.5z"/></svg><p class="text-sm text-red-400 font-medium">' + msg + '</p></div>';
  }

  function fmcsaRender(el, carriers, term, isList) {
    if (!carriers || !carriers.length) { el.innerHTML = '<p class="text-gray-500 text-xs text-center py-8">No carriers found.</p>'; return; }
    if (isList) {
      el.innerHTML = '<p class="text-xs text-gray-500 mb-3">' + carriers.length + ' matches for "' + term + '"</p><div class="space-y-2">' +
        carriers.map(cr => '<button onclick="window._rhFmcsaDot(\'' + cr.dotNumber + '\')" class="w-full text-left rounded-lg p-3 border border-blue-500/15 hover:border-blue-500/30 transition" style="background:rgba(59,130,246,.04);"><p class="text-white font-semibold text-sm">' + (cr.legalName || 'Unknown') + '</p><p class="text-xs text-gray-500 font-mono">USDOT# ' + cr.dotNumber + '</p></button>').join('') + '</div>';
      return;
    }
    el.innerHTML = carriers.map(cr => {
      const sb = cr.outOfServiceDate && cr.outOfServiceDate !== 'None'
        ? '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-red-500/20 text-red-400 border border-red-500/40">OUT OF SERVICE</span>'
        : cr.status === 'ACTIVE'
          ? '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-green-500/20 text-green-400 border border-green-500/40">' + cr.status + '</span>'
          : '<span class="px-2 py-0.5 rounded text-[10px] font-bold bg-yellow-500/20 text-yellow-400 border border-yellow-500/40">' + (cr.status || 'UNKNOWN') + '</span>';
      let insp = '';
      if (cr.inspections) {
        const ins = cr.inspections.inspections, pct = cr.inspections.oosPercent;
        insp = '<div class="mt-3 pt-3 border-t border-white/5"><h5 class="text-[10px] font-bold text-blue-300 mb-2 uppercase tracking-wider">Inspections (24 Mo)</h5><div class="grid grid-cols-3 gap-2 text-xs"><div><span class="text-gray-500">Vehicle</span><p class="text-white">' + (ins?.[1] || '—') + ' <span class="text-gray-600">(' + (pct?.[1] || '—') + ' OOS)</span></p></div><div><span class="text-gray-500">Driver</span><p class="text-white">' + (ins?.[2] || '—') + ' <span class="text-gray-600">(' + (pct?.[2] || '—') + ' OOS)</span></p></div><div><span class="text-gray-500">Hazmat</span><p class="text-white">' + (ins?.[3] || '—') + '</p></div></div></div>';
      }
      let crash = '';
      if (cr.crashes && cr.crashes.data) {
        const d = cr.crashes.data;
        crash = '<div class="mt-3 pt-3 border-t border-white/5"><h5 class="text-[10px] font-bold text-blue-300 mb-2 uppercase tracking-wider">Crashes (24 Mo)</h5><div class="grid grid-cols-4 gap-2 text-xs"><div><span class="text-gray-500">Fatal</span><p class="' + (d[1] !== '0' ? 'text-red-400 font-bold' : 'text-white') + '">' + (d[1] || '0') + '</p></div><div><span class="text-gray-500">Injury</span><p class="text-white">' + (d[2] || '0') + '</p></div><div><span class="text-gray-500">Tow</span><p class="text-white">' + (d[3] || '0') + '</p></div><div><span class="text-gray-500">Total</span><p class="text-white font-bold">' + (d[4] || '0') + '</p></div></div></div>';
      }
      const cargo = cr.cargoCarried && cr.cargoCarried.length
        ? '<div class="mt-3 pt-3 border-t border-white/5"><h5 class="text-[10px] font-bold text-blue-300 mb-1 uppercase tracking-wider">Cargo Carried</h5><div class="flex flex-wrap gap-1">' + cr.cargoCarried.map(c => '<span class="px-1.5 py-0.5 rounded text-[10px] bg-blue-500/10 text-blue-300 border border-blue-500/15">' + c + '</span>').join('') + '</div></div>' : '';
      const ops = cr.operationClassification && cr.operationClassification.length
        ? '<div class="mt-3 pt-3 border-t border-white/5"><h5 class="text-[10px] font-bold text-blue-300 mb-1 uppercase tracking-wider">Operations</h5><div class="flex flex-wrap gap-1">' + cr.operationClassification.map(o => '<span class="px-1.5 py-0.5 rounded text-[10px] bg-indigo-500/10 text-indigo-300 border border-indigo-500/15">' + o + '</span>').join('') + '</div></div>' : '';
      return '<div class="rh-result-card"><div class="flex items-start justify-between mb-2"><div><h4 class="text-white font-bold text-sm">' + (cr.legalName || 'Unknown') + '</h4>' + (cr.dbaName ? '<p class="text-[10px] text-gray-500 mt-0.5">DBA: ' + cr.dbaName + '</p>' : '') + '</div>' + sb + '</div>' +
        (cr.opAuthority ? '<p class="text-[10px] mb-2"><span class="text-gray-500">Authority:</span> <span class="text-white">' + cr.opAuthority + '</span></p>' : '') +
        '<div class="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs"><div><span class="text-gray-500">USDOT#</span><p class="text-white font-mono font-bold">' + (cr.dotNumber || '—') + '</p></div><div><span class="text-gray-500">MC/MX#</span><p class="text-white font-mono">' + (cr.mcNumber || '—') + '</p></div><div><span class="text-gray-500">Power Units</span><p class="text-white">' + (cr.powerUnits || '—') + '</p></div><div><span class="text-gray-500">Drivers</span><p class="text-white">' + (cr.drivers || '—') + '</p></div><div><span class="text-gray-500">Phone</span><p class="text-white">' + (cr.phone || '—') + '</p></div><div><span class="text-gray-500">Entity</span><p class="text-white">' + (cr.entityType || '—') + '</p></div><div><span class="text-gray-500">Safety Rating</span><p class="text-white">' + (cr.safetyRating || 'None') + '</p></div><div><span class="text-gray-500">MCS-150</span><p class="text-white">' + (cr.mcsDate || '—') + '</p></div></div>' +
        (cr.address ? '<div class="mt-2 pt-2 border-t border-white/5"><p class="text-[10px] text-gray-500">Address</p><p class="text-xs text-white mt-0.5">' + cr.address + '</p></div>' : '') +
        insp + crash + cargo + ops +
        '<div class="mt-3 pt-2 border-t border-white/5"><button onclick="if(window.electronAPI&&window.electronAPI.openExternalUrl)window.electronAPI.openExternalUrl(\'https://safer.fmcsa.dot.gov/query.asp?searchtype=ANY&query_type=queryCarrierSnapshot&query_param=USDOT&query_string=' + cr.dotNumber + '\')" class="text-[10px] text-blue-400 hover:text-blue-300 underline transition">View on SAFER ↗</button></div></div>';
    }).join('');
  }

  /* ── Public API (on window for onclick handlers) ──────────── */
  window.toggleResourceHub   = toggle;
  window.openResourceHub     = open;
  window.closeResourceHub    = close;
  window._rhClose            = close;
  window._rhToggleExpand     = toggleExpand;
  window._rhSwitchTab        = switchTab;
  window._rhTraceSearch      = traceSearch;
  window._rhFmcsaSearch      = fmcsaSearch;
  window._rhFmcsaDot         = fmcsaLookupByDot;
  window._rhZoomStep         = zoomStep;
  window._rhZoomReset        = zoomReset;
  window._rhCapturePdf       = capturePdf;
  window._rhCaptureHtml      = captureHtml;
  window._rhSendToBoard      = sendToBoard;

  /* ── Download routing modal ─────────────────────────────────
   * When the main process intercepts a Resource Hub BrowserView
   * download, it emits `rh-download-ready` with the temp file
   * path.  We surface a routing prompt so the user can send the
   * file straight to a case's Evidence module or Warrants/
   * Production folder, bypassing ~/Downloads entirely. */
  let _rhPendingDownload = null;

  function injectDownloadRouter() {
    if (document.getElementById('rhDlRouter')) return;
    const wrap = document.createElement('div');
    wrap.id = 'rhDlRouter';
    wrap.className = 'fixed inset-0 hidden items-center justify-center';
    wrap.style.cssText = 'z-index:99995;background:rgba(2,6,18,.78);backdrop-filter:blur(6px);';
    wrap.innerHTML = `
      <div class="w-full max-w-lg rounded-2xl p-6 border border-pink-400/30" style="background:linear-gradient(160deg,#0f172a 0%,#0b1220 100%);box-shadow:0 24px 64px rgba(236,72,153,.18);">
        <div class="flex items-start justify-between mb-4">
          <div>
            <div class="text-[10px] uppercase tracking-[0.25em] text-pink-300/80 mb-1">Resource Hub Download</div>
            <h3 class="text-xl font-bold text-white">Route this file</h3>
            <p class="text-xs text-gray-400 mt-1" id="rhDlSource">From: —</p>
          </div>
          <button type="button" onclick="window._rhDlAction('cancel')" class="text-gray-500 hover:text-gray-200 text-2xl leading-none">×</button>
        </div>

        <div class="rounded-lg p-3 mb-4 border border-gray-700/60" style="background:rgba(15,23,42,.6);">
          <div class="text-[11px] uppercase tracking-wider text-gray-500 mb-0.5">File</div>
          <div id="rhDlFileName" class="text-sm text-white font-medium break-all">—</div>
          <div class="text-[11px] text-gray-500 mt-1"><span id="rhDlSize">—</span> · <span id="rhDlMime" class="text-gray-400">—</span></div>
        </div>

        <label class="block text-[11px] uppercase tracking-wider text-gray-500 mb-1">Case</label>
        <select id="rhDlCase" class="w-full mb-3 px-3 py-2 rounded-lg bg-[#0b1220] border border-gray-700 text-sm text-white focus:border-pink-400 focus:outline-none"></select>

        <label class="block text-[11px] uppercase tracking-wider text-gray-500 mb-1">Destination</label>
        <div class="grid grid-cols-2 gap-2 mb-3">
          <label class="flex items-center gap-2 px-3 py-2 rounded-lg border border-gray-700 cursor-pointer hover:border-pink-400/60" style="background:rgba(15,23,42,.6);">
            <input type="radio" name="rhDlDest" value="evidence" checked class="accent-pink-400">
            <span class="text-sm text-white">Evidence module</span>
          </label>
          <label class="flex items-center gap-2 px-3 py-2 rounded-lg border border-gray-700 cursor-pointer hover:border-pink-400/60" style="background:rgba(15,23,42,.6);">
            <input type="radio" name="rhDlDest" value="warrant-production" class="accent-pink-400">
            <span class="text-sm text-white">Warrants / Production</span>
          </label>
        </div>

        <label class="block text-[11px] uppercase tracking-wider text-gray-500 mb-1" id="rhDlTagLabel">Evidence Tag (subfolder)</label>
        <input id="rhDlTag" type="text" class="w-full mb-3 px-3 py-2 rounded-lg bg-[#0b1220] border border-gray-700 text-sm text-white focus:border-pink-400 focus:outline-none" placeholder="e.g., Flock-Reports">

        <label class="block text-[11px] uppercase tracking-wider text-gray-500 mb-1">Description (optional)</label>
        <textarea id="rhDlDesc" rows="2" class="w-full mb-4 px-3 py-2 rounded-lg bg-[#0b1220] border border-gray-700 text-sm text-white focus:border-pink-400 focus:outline-none resize-none" placeholder="Auto-generated from source"></textarea>

        <div class="flex items-center justify-between gap-2">
          <button type="button" onclick="window._rhDlAction('downloads')" class="px-3 py-2 rounded-lg text-xs text-gray-300 hover:text-white border border-gray-700 hover:border-gray-500">
            Save to Downloads instead
          </button>
          <div class="flex gap-2">
            <button type="button" onclick="window._rhDlAction('cancel')" class="px-4 py-2 rounded-lg text-sm text-gray-300 hover:text-white border border-gray-700 hover:border-gray-500">Cancel</button>
            <button type="button" onclick="window._rhDlAction('save')" class="px-4 py-2 rounded-lg text-sm font-semibold text-[#0b1220] bg-gradient-to-r from-pink-300 to-pink-400 hover:from-pink-200 hover:to-pink-300">
              Save to Case
            </button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(wrap);

    // Destination radio → toggle Tag label
    wrap.querySelectorAll('input[name="rhDlDest"]').forEach(r => {
      r.addEventListener('change', () => {
        const isWarr = r.checked && r.value === 'warrant-production';
        const tagLbl = document.getElementById('rhDlTagLabel');
        const tagInp = document.getElementById('rhDlTag');
        if (!tagLbl || !tagInp) return;
        if (isWarr) {
          tagLbl.textContent = 'Production folder (filename only — no subfolder)';
          tagInp.style.display = 'none';
        } else {
          tagLbl.textContent = 'Evidence Tag (subfolder)';
          tagInp.style.display = '';
        }
      });
    });
  }

  function handleResourceDownloadReady(payload) {
    if (!payload) return;
    if (!payload.success) {
      const msg = `Download from ${payload.resource || 'Resource Hub'} was ${payload.state || 'cancelled'}`;
      if (typeof viperToast === 'function') viperToast(msg, 'error');
      else console.warn('[ResourceHub-DL]', msg);
      return;
    }
    _rhPendingDownload = payload;

    // Populate case list — most-recently-touched first
    const cases = (() => {
      try { return JSON.parse(localStorage.getItem('viperCases') || '[]'); } catch { return []; }
    })();
    cases.sort((a, b) => {
      const da = new Date(a.lastUpdated || a.createdAt || 0).getTime();
      const db = new Date(b.lastUpdated || b.createdAt || 0).getTime();
      return db - da;
    });

    const sel = document.getElementById('rhDlCase');
    sel.innerHTML = cases.length
      ? cases.map(c => `<option value="${_rhEsc(c.caseNumber)}">${_rhEsc(c.caseNumber)} — ${_rhEsc((c.synopsis||'').slice(0,60))}</option>`).join('')
      : '<option value="">No cases yet — create one first</option>';

    document.getElementById('rhDlSource').textContent   = `From: ${payload.resource || 'Resource Hub'}`;
    document.getElementById('rhDlFileName').textContent = payload.fileName || 'download';
    document.getElementById('rhDlSize').textContent     = _rhFmtSize(payload.size || 0);
    document.getElementById('rhDlMime').textContent     = payload.mime || 'application/octet-stream';
    document.getElementById('rhDlTag').value            = payload.defaultTag || 'Imports';
    document.getElementById('rhDlDesc').value           = `Downloaded from ${payload.resource || 'Resource Hub'} on ${new Date().toLocaleString()}`;
    // Reset destination to Evidence
    const evRadio = document.querySelector('input[name="rhDlDest"][value="evidence"]');
    if (evRadio) { evRadio.checked = true; evRadio.dispatchEvent(new Event('change')); }

    // Hide ALL BrowserViews so the modal isn't covered by the native
    // overlay.  Restored in _rhDlAction's finally block.
    hideAllBVs();
    // Other modules own their own BrowserViews (e.g. UC Chat's embedded
    // platform view).  Native BVs render above ALL DOM regardless of
    // z-index, so broadcast a suspend request so they hide too — otherwise
    // this routing modal opens *behind* them and can't be reached.
    try { window.dispatchEvent(new CustomEvent('pulse:bv-suspend', { detail: { source: 'rh-download-router' } })); } catch (_) {}

    const router = document.getElementById('rhDlRouter');
    router.classList.remove('hidden');
    router.classList.add('flex');
  }

  function _rhEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  }
  function _rhFmtSize(n) {
    if (!n || n < 1024) return (n || 0) + ' B';
    if (n < 1024*1024) return (n/1024).toFixed(1) + ' KB';
    if (n < 1024*1024*1024) return (n/1024/1024).toFixed(1) + ' MB';
    return (n/1024/1024/1024).toFixed(2) + ' GB';
  }

  async function _rhDlAction(action) {
    const router = document.getElementById('rhDlRouter');
    const dl = _rhPendingDownload;
    if (!dl) {
      router.classList.add('hidden');
      router.classList.remove('flex');
      return;
    }

    try {
      if (action === 'cancel') {
        await window.electronAPI.resourceHubRouteDownload({ action: 'cancel', tempPath: dl.tempPath, fileName: dl.fileName });
        if (typeof viperToast === 'function') viperToast('Download discarded', 'info');
        return;
      }

      if (action === 'downloads') {
        const res = await window.electronAPI.resourceHubRouteDownload({ action: 'downloads', tempPath: dl.tempPath, fileName: dl.fileName });
        if (res && res.success) {
          if (typeof viperToast === 'function') viperToast(`Saved to Downloads folder`, 'success');
        } else {
          if (typeof viperToast === 'function') viperToast(`Save failed: ${(res && res.error) || 'unknown error'}`, 'error');
        }
        return;
      }

      // action === 'save' → resolve destination from the radio group
      const dest = document.querySelector('input[name="rhDlDest"]:checked');
      const destAction = dest ? dest.value : 'evidence';
      const caseNumber = document.getElementById('rhDlCase').value;
      if (!caseNumber) {
        if (typeof viperToast === 'function') viperToast('Pick a case first (or create one).', 'error');
        return;
      }
      const tagInput = (document.getElementById('rhDlTag').value || '').trim();
      const evidenceTag = destAction === 'evidence' ? (tagInput || dl.defaultTag || 'Imports') : '';

      const res = await window.electronAPI.resourceHubRouteDownload({
        action: destAction,
        tempPath: dl.tempPath,
        caseNumber,
        evidenceTag,
        fileName: dl.fileName,
      });

      if (!res || !res.success) {
        if (typeof viperToast === 'function') viperToast(`Save failed: ${(res && res.error) || 'unknown error'}`, 'error');
        return;
      }

      if (destAction === 'evidence') {
        // Persist a viperCaseEvidence entry so it appears on the case
        // Evidence tab without a manual import step.
        try {
          const desc = (document.getElementById('rhDlDesc').value || '').trim();
          const ev = {
            id: Date.now(),
            type: 'digital',
            tag: evidenceTag,
            description: desc || `Downloaded from ${dl.resource || 'Resource Hub'}`,
            fileCount: 1,
            totalSize: res.size || dl.size || 0,
            files: [{
              name: res.fileName || dl.fileName,
              path: res.path,
              size: res.size || dl.size || 0,
              type: dl.mime || '',
              lastModified: Date.now(),
            }],
            source: dl.resource || 'Resource Hub',
            sourceUrl: dl.sourceUrl || '',
            createdAt: new Date().toISOString(),
            dateAdded: new Date().toISOString(),
            metadata: {
              kind: 'resource-hub-download',
              resource: dl.resource,
              tag: evidenceTag,
            },
          };
          const all = JSON.parse(localStorage.getItem('viperCaseEvidence') || '{}');
          if (!Array.isArray(all[caseNumber])) all[caseNumber] = [];
          all[caseNumber].push(ev);
          localStorage.setItem('viperCaseEvidence', JSON.stringify(all));
          // If the case-detail page is open in this window, refresh
          try {
            if (typeof window.refreshCaseEvidenceFromStorage === 'function') {
              window.refreshCaseEvidenceFromStorage();
            }
          } catch (_) {}
          if (typeof viperToast === 'function') viperToast(`Saved to Evidence (${evidenceTag})`, 'success');
        } catch (e) {
          console.error('[ResourceHub-DL] viperCaseEvidence update failed', e);
          if (typeof viperToast === 'function') viperToast('Saved file, but Evidence index update failed — see console', 'error');
        }
      } else if (destAction === 'warrant-production') {
        if (typeof viperToast === 'function') viperToast(`Saved to ${caseNumber} / Warrants / Production`, 'success');
      }
    } catch (err) {
      console.error('[ResourceHub-DL] route error', err);
      if (typeof viperToast === 'function') viperToast('Routing error: ' + (err.message || err), 'error');
    } finally {
      _rhPendingDownload = null;
      router.classList.add('hidden');
      router.classList.remove('flex');
      // Restore the active BrowserView that was hidden when the modal opened.
      try {
        const res = RESOURCES.find(r => r.id === rhActiveTab);
        if (res && res.isBV && rhOpen) {
          requestAnimationFrame(() => positionBV(rhActiveTab));
        }
      } catch (_) {}
      // Let other modules (e.g. UC Chat) restore their own BrowserViews.
      try { window.dispatchEvent(new CustomEvent('pulse:bv-resume', { detail: { source: 'rh-download-router' } })); } catch (_) {}
    }
  }
  window._rhDlAction = _rhDlAction;

  /* ── Init ─────────────────────────────────────────────────── */
  function init() {
    injectStyles();
    injectDOM();
    injectDownloadRouter();
    updateFab();

    // Trace type → show/hide state input
    const sel = document.getElementById('rhTraceType');
    if (sel) sel.addEventListener('change', function () {
      const st = document.getElementById('rhTraceState');
      if (st) st.style.display = (this.value === 'plate' || this.value === 'trailer') ? 'block' : 'none';
    });

    // Resize → reposition BV
    window.addEventListener('resize', () => {
      if (!rhOpen) return;
      const res = RESOURCES.find(r => r.id === rhActiveTab);
      if (res && res.isBV) positionBV(rhActiveTab);
    });

    // Settings changes → update FAB + tabs
    window.addEventListener('storage', (e) => {
      // `viperCustomTools` covers add/edit/delete/enable of user tools,
      // which arrive from the settings page in another renderer.
      if (e.key === (window.CustomTools && window.CustomTools.STORE_KEY) ||
          RESOURCES.some(r => r.enabledKey === e.key)) {
        refreshAfterResourceChange();
      }
    });

    // Same-page notification (settings.html hosts the tray too, and
    // `storage` does not fire in the window that made the change).
    window.addEventListener('viper:custom-tools-changed', refreshAfterResourceChange);

    // Listen for downloads intercepted from Resource Hub BrowserViews
    // (Flock, ICACCOPS, ICAC Data System, Gridcop, TLO, Accurint,
    // Vigilant). Main process saves them to a temp file, then we
    // present a routing modal so the user can drop the file into a
    // case's Evidence or Warrants/Production folder without going
    // through ~/Downloads first.
    try {
      if (window.electronAPI && typeof window.electronAPI.onResourceHubDownloadReady === 'function') {
        window.electronAPI.onResourceHubDownloadReady(handleResourceDownloadReady);
      }
    } catch (e) { console.error('[ResourceHub-DL] listener attach failed', e); }
  }

  /* ── Public hook ──────────────────────────────────────────── */
  // Other pages (SAK kit notices, etc.) open the tray on a given resource.
  // Returns false when that resource is not enabled, so callers can fall back.
  window.ResourceHub = Object.assign(window.ResourceHub || {}, {
    openTab: function (resId) {
      if (!enabled().some(r => r.id === resId)) return false;
      try {
        if (rhOpen) { buildTabBar(); switchTab(resId); }
        else { rhActiveTab = resId; open(); }
        return true;
      } catch (e) {
        console.error('[ResourceHub] openTab failed', e);
        return false;
      }
    },
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
