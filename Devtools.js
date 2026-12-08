// ==UserScript==
// @name         DevTools Sidebar
// @namespace    http://tampermonkey.net/
// @version      3.6.32
// @description  Some tools for web development
// @author       MrNosferatu
// @match        http://*/*
// @match        https://*/*
// @noframes
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==
//
// NOTE: This file is the MAIN body and is loaded as the LAST @require by the
// installable entry script, Devtools.user.js. Install/host that file — its
// header owns the real @require list, @version, and @update/@downloadURL.
// Tampermonkey ignores the metadata block above when this file is @require'd.

(function () {
  'use strict';

  // Run ONLY in the top-level document. `@match http(s)://*/*` also matches every
  // same-scheme iframe on a page (reCAPTCHA widgets, some embedded video players,
  // ad/analytics frames, …), so without this each of those frames would run the
  // script and inject its own duplicate sidebar/tab — exactly the "multiple
  // sidebars" seen on captchas and certain players. `@noframes` in the metadata
  // stops compliant managers from running us in frames at all; this is the
  // runtime backstop for the rest, and also avoids needlessly patching fetch/XHR
  // inside subframes (there's no UI there to service an intercept anyway).
  // Comparing the window *references* is safe cross-origin (no property access).
  if (window.top !== window.self) return;

  // Some userscript managers (Tampermonkey/Violentmonkey, depending on their
  // Sandbox Mode setting) run this script in an isolated JS realm where `window`
  // is a wrapper, not the page's real global object. Mutating a shared prototype
  // (XMLHttpRequest.prototype.send, etc.) still reaches the page either way, but
  // assigning a plain property like `window.fetch = ...` does NOT — it only
  // shadows fetch inside our own sandbox, leaving the page's real fetch calls
  // completely unpatched and invisible to us. `unsafeWindow` (when available) is
  // the actual page window and is required to patch fetch reliably.
  const realWindow = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;

  // ─── Store ────────────────────────────────────────────────────────────────────
  const Store = {
    get(k, fb) { try { return GM_getValue(k, fb); } catch { try { const v = localStorage.getItem('__dt_'+k); return v===null?fb:JSON.parse(v); } catch { return fb; } } },
    set(k, v)  { try { GM_setValue(k, v); } catch { try { localStorage.setItem('__dt_'+k, JSON.stringify(v)); } catch {} } },
    // Debounced write, keyed by storage key. GM_setValue serializes the value and
    // writes to backing storage synchronously (notably slow in Firefox), so doing
    // it on every keystroke of a text field floods the main thread and drops
    // characters. This coalesces bursts to a single write ~300ms after the last
    // change. Only for values where a brief persistence delay is harmless (live
    // text/color editing); use set() directly when the write must be immediate.
    _t: {},
    setSoon(k, v, ms) { clearTimeout(this._t[k]); this._t[k] = setTimeout(() => { this._t[k] = null; this.set(k, v); }, ms || 300); }
  };

  // ─── Edit Memory store (localStorage) ─────────────────────────────────────────
  // Deliberately localStorage (not GM storage / sessionStorage): the user wants
  // recorded edits to survive a browser restart, and to be removable one-by-one
  // or all at once from the UI. Kept separate from `Store` so it's trivially
  // clearable and never entangled with the interceptor's own settings.
  const EDIT_MEM_KEY = '__dt_edit_memory';
  const EDIT_MEM_MAX = 40; // cap so the list (and localStorage) can't grow unbounded
  function loadEditMemory() { try { const v = localStorage.getItem(EDIT_MEM_KEY); return v ? JSON.parse(v) : []; } catch { return []; } }
  function saveEditMemory(arr) { try { localStorage.setItem(EDIT_MEM_KEY, JSON.stringify(arr)); } catch {} }

  // ─── State ────────────────────────────────────────────────────────────────────
  const state = {
    sidebarOpen: false,
    req: {
      enabled:  Store.get('req.enabled', false),
      persist:  Store.get('req.persist', false),
      mode:     Store.get('req.mode', 'auto'),
      urlRegex: Store.get('req.urlRegex', ''),
      methods:  Store.get('req.methods', ['POST','PUT','PATCH']),
      // "Mock Fail" (request modal): status + default body of the fabricated
      // failure response. Empty body = built-in fallback; the body can also be
      // overridden per Base URL group / URL entry (see resolveMockFailure).
      mockStatus: Store.get('req.mockStatus', 500),
      mockBody:   Store.get('req.mockBody', ''),
      // {{code}}/{{message}} are substituted into the body when the mock is
      // served (see applyMockTemplate). mockFailMode: 'hard' answers with the
      // configured status; 'soft' forces a 200 OK carrying the same body (for
      // testing "success-shaped error" payloads). mockHistory keeps recently
      // applied mocks per endpoint (METHOD path) as click-to-fill shortcuts.
      mockCode:     Store.get('req.mockCode', ''),
      mockMessage:  Store.get('req.mockMessage', ''),
      mockFailMode: Store.get('req.mockFailMode', 'hard'),
      mockHistory:  Store.get('req.mockHistory', {}),
    },
    res: {
      enabled:       Store.get('res.enabled', false),
      persist:       Store.get('res.persist', false),
      mode:          Store.get('res.mode', 'auto'),
      urlRegex:      Store.get('res.urlRegex', ''),
      methods:       Store.get('res.methods', ['GET','POST','PUT','PATCH','DELETE']),
      autoTransform: Store.get('res.autoTransform', false),
    },
    editorSettings: {
      theme:      Store.get('ed.theme', 'catppuccin'),
      font:       Store.get('ed.font', 'ibm'),
      fontSize:   Store.get('ed.fontSize', 12),
      customBg:   Store.get('ed.customBg', ''),
      customText: Store.get('ed.customText', ''),
    },
    layout: {
      side:       Store.get('layout.side', 'right'),
      width:      Store.get('layout.width', 360),
      appearance: Store.get('layout.appearance', 'light'), // 'light'|'dark'|'auto'|'custom'
      sbTheme:    Store.get('layout.sbTheme', 'default'),   // sidebar color palette key
      _customBase: Store.get('layout.customBase', 'light'), // which variant custom overrides sit on
      customBg:   Store.get('layout.customBg', ''),
      customSf:   Store.get('layout.customSf', ''),
      customTx:   Store.get('layout.customTx', ''),
      customBd:   Store.get('layout.customBd', ''),
    },
    // ── Interface (whole UI, not the code editor) ─────────────────────────────
    // fontScale is a percentage multiplier on every UI font size: all CSS
    // font-sizes are written as calc(Npx*var(--dt-fs,1)), and --dt-fs is set on
    // #dt-root by applyInterfaceSettings().
    ui: {
      fontScale:    Store.get('ui.fontScale', 100),
      font:         Store.get('ui.font', 'plex'),
      reduceMotion: Store.get('ui.reduceMotion', false),
    },
    resPresets: Store.get('res.presets', []),
    // ── Keyboard shortcuts ────────────────────────────────────────────────────
    // Global hotkeys for quickly toggling interception without opening the
    // Network panel. Combos are stored as normalized strings (e.g. "Alt+Shift+I").
    // Defaults are a left-hand-only cluster (left Alt + Q/W/A/S) so every
    // shortcut can be triggered one-handed while the other hand stays on the
    // mouse. They avoid the browser's own Ctrl+Shift+I / Alt+D style shortcuts.
    keybinds: {
      toggleBoth:    Store.get('keybinds.toggleBoth',    'Alt+Q'),
      toggleReq:     Store.get('keybinds.toggleReq',     'Alt+W'),
      toggleRes:     Store.get('keybinds.toggleRes',     'Alt+A'),
      holdIntercept: Store.get('keybinds.holdIntercept', 'Alt+S'),
      holdReq:       Store.get('keybinds.holdReq',       'Alt+D'),
      holdRes:       Store.get('keybinds.holdRes',       'Alt+F'),
    },
    _captureKeybind: null, // set while the settings UI is recording a new combo
    editMemory: loadEditMemory(), // recent request/response edits (see Edit Memory)
    reqSearch: { term:'', matchIndex:0, matches:[] },
    resSearch: { term:'', matchIndex:0, matches:[] },
    pendingReqs: [],
    pendingRes:  [],
    currentRes: null,
    // Per-plugin state (e.g. state.recorder, state.monitor, state.bench) is
    // filled in below, once plugin factories have run — see "Plugins" section.
  };
  if (!state.req.persist) state.req.enabled = false;
  if (!state.res.persist) state.res.enabled = false;

  // ─── Cross-tab settings sync ─────────────────────────────────────────────────
  // GM storage is shared across every tab running this script, but without this,
  // a change in one tab only updates that tab's in-memory `state` — other open
  // tabs keep showing stale values until reloaded. GM_addValueChangeListener
  // fires in ALL tabs (including the one that didn't make the change) whenever a
  // value changes; `remote === true` tells us it came from elsewhere, so we pull
  // the new value and refresh whatever UI depends on it. We skip remote===false
  // because that tab already updated its own state directly when it made the change.
  const STORAGE_SYNC_HANDLERS = {
    'req.enabled':  () => { state.req.enabled = Store.get('req.enabled', false); syncNetworkPanel(); },
    'req.persist':  () => { state.req.persist = Store.get('req.persist', false); syncNetworkPanel(); },
    'req.mode':     () => { state.req.mode = Store.get('req.mode', 'auto'); syncNetworkPanel(); },
    'req.urlRegex': () => { state.req.urlRegex = Store.get('req.urlRegex', ''); syncNetworkPanel(); },
    'req.methods':  () => { state.req.methods = Store.get('req.methods', ['POST','PUT','PATCH']); syncNetworkPanel(); },
    'req.mockStatus': () => { state.req.mockStatus = Store.get('req.mockStatus', 500); syncNetworkPanel(); },
    'req.mockBody':   () => { state.req.mockBody = Store.get('req.mockBody', ''); syncNetworkPanel(); },
    'req.mockCode':    () => { state.req.mockCode = Store.get('req.mockCode', ''); syncNetworkPanel(); },
    'req.mockMessage': () => { state.req.mockMessage = Store.get('req.mockMessage', ''); syncNetworkPanel(); },
    'req.mockFailMode':() => { state.req.mockFailMode = Store.get('req.mockFailMode', 'hard'); syncNetworkPanel(); },
    'req.mockHistory': () => { state.req.mockHistory = Store.get('req.mockHistory', {}); syncNetworkPanel(); },

    'res.enabled':  () => { state.res.enabled = Store.get('res.enabled', false); syncNetworkPanel(); },
    'res.persist':  () => { state.res.persist = Store.get('res.persist', false); syncNetworkPanel(); },
    'res.mode':     () => { state.res.mode = Store.get('res.mode', 'auto'); syncNetworkPanel(); },
    'res.urlRegex': () => { state.res.urlRegex = Store.get('res.urlRegex', ''); syncNetworkPanel(); },
    'res.methods':  () => { state.res.methods = Store.get('res.methods', ALL_METHODS); syncNetworkPanel(); },
    'res.autoTransform': () => { state.res.autoTransform = Store.get('res.autoTransform', false); syncAutoTransformUI(); },
    'res.presets':  () => { state.resPresets = Store.get('res.presets', []); renderPresetsList(); },

    'keybinds.toggleBoth': () => { state.keybinds.toggleBoth = Store.get('keybinds.toggleBoth', 'Alt+Q'); syncKeybindUI(); },
    'keybinds.toggleReq':  () => { state.keybinds.toggleReq  = Store.get('keybinds.toggleReq',  'Alt+W'); syncKeybindUI(); },
    'keybinds.toggleRes':  () => { state.keybinds.toggleRes  = Store.get('keybinds.toggleRes',  'Alt+A'); syncKeybindUI(); },
    'keybinds.holdIntercept': () => { state.keybinds.holdIntercept = Store.get('keybinds.holdIntercept', 'Alt+S'); syncKeybindUI(); },
    'keybinds.holdReq':    () => { state.keybinds.holdReq = Store.get('keybinds.holdReq', 'Alt+D'); syncKeybindUI(); },
    'keybinds.holdRes':    () => { state.keybinds.holdRes = Store.get('keybinds.holdRes', 'Alt+F'); syncKeybindUI(); },

    // Per-plugin storage-sync handlers (e.g. 'rec.*', 'mon.*', 'baseurl.*',
    // 'bench.*') are merged in below, once plugin factories have run.

    'forceDark.origins':  () => { applyForceDarkIfEnabled(); updateForceDarkBtn(); },
    'forceDark.engine':   () => { applyForceDarkIfEnabled(); syncForceDarkEngineUI(); },

    'layout.side':        () => { state.layout.side = Store.get('layout.side', 'right'); applyLayout(true); },
    'layout.width':       () => { state.layout.width = Store.get('layout.width', 360); applyLayout(true); },
    'layout.appearance':  () => { state.layout.appearance = Store.get('layout.appearance', 'light'); applySidebarTheme(); },
    'layout.sbTheme':     () => { state.layout.sbTheme = Store.get('layout.sbTheme', 'default'); applySidebarTheme(); },
    'layout.customBase':  () => { state.layout._customBase = Store.get('layout.customBase', 'light'); applySidebarTheme(); },
    'layout.customBg':    () => { state.layout.customBg = Store.get('layout.customBg', ''); applySidebarTheme(); },
    'layout.customSf':    () => { state.layout.customSf = Store.get('layout.customSf', ''); applySidebarTheme(); },
    'layout.customTx':    () => { state.layout.customTx = Store.get('layout.customTx', ''); applySidebarTheme(); },
    'layout.customBd':    () => { state.layout.customBd = Store.get('layout.customBd', ''); applySidebarTheme(); },

    'ui.fontScale':    () => { state.ui.fontScale = Store.get('ui.fontScale', 100); applyInterfaceSettings(); },
    'ui.font':         () => { state.ui.font = Store.get('ui.font', 'plex'); applyInterfaceSettings(); },
    'ui.reduceMotion': () => { state.ui.reduceMotion = Store.get('ui.reduceMotion', false); applyInterfaceSettings(); },

    'ed.theme':      () => { state.editorSettings.theme = Store.get('ed.theme', 'catppuccin'); applyEditorTheme(); },
    'ed.font':       () => { state.editorSettings.font = Store.get('ed.font', 'ibm'); applyEditorTheme(); },
    'ed.fontSize':   () => { state.editorSettings.fontSize = Store.get('ed.fontSize', 12); applyEditorTheme(); },
    'ed.customBg':   () => { state.editorSettings.customBg = Store.get('ed.customBg', ''); applyEditorTheme(); },
    'ed.customText': () => { state.editorSettings.customText = Store.get('ed.customText', ''); applyEditorTheme(); },
  };
  function initStorageSync() {
    if (typeof GM_addValueChangeListener !== 'function') return;
    Object.keys(STORAGE_SYNC_HANDLERS).forEach(key => {
      try {
        GM_addValueChangeListener(key, (name, oldVal, newVal, remote) => {
          if (!remote) return;
          try { STORAGE_SYNC_HANDLERS[name](); } catch (e) { console.warn('[DevTools] cross-tab sync failed for', name, e); }
        });
      } catch (e) { /* manager doesn't support it — sync just won't happen, no crash */ }
    });
  }
  // initStorageSync() is called further down, after plugins have merged their
  // own storage-sync handlers into STORAGE_SYNC_HANDLERS (see "Plugins" section).

  // Legacy Base URL group data migration (older versions stored one color per
  // group + an activeIdx + a regex matchPattern) now lives in the Base URL
  // plugin's getDefaultState — see Devtools_baseurl.js.

  // ─── Shadow root ──────────────────────────────────────────────────────────────
  // The entire UI is mounted inside a shadow root so host-page CSS cannot reach
  // it — not even rules with !important, aggressive resets, or `#app *` blanket
  // styles. A shadow boundary only lets INHERITED properties (font/color/…)
  // through; `all:initial` on the host severs that too (see the `:host` rule in
  // Devtools_css.js). Everything the UI creates at runtime (overlays, the tip
  // portal, the toast, the recorder's kebab menu) appends into this root, and
  // every UI lookup goes through the `$`/`$$`/`$1` helpers below, which query
  // the shadow tree instead of `document`. Page-scoped queries (Form Autofill's
  // form detection) deliberately keep using `document`.
  let dtHost = null, dtRoot = null;
  function ensureRoot() {
    if (dtRoot) return dtRoot;
    if (!document.documentElement) return null;
    dtHost = document.createElement('div');
    dtHost.id = 'dt-host';
    // Block inherited page styles from bleeding into the shadow tree. `!important`
    // is required: some sites set broad rules like `* { pointer-events:none
    // !important }` that would otherwise override a plain inline `all:initial`
    // on the host and inherit inward (making our inputs unclickable/"disabled").
    // Author rules can't target shadow descendants directly, so resetting the
    // host's own inherited props is enough to fully isolate the UI.
    dtHost.style.cssText = 'all:initial!important';
    dtRoot = dtHost.attachShadow({ mode: 'open' });
    // Single wrapper so descendant-combinator and :has() selectors (e.g. the
    // overlay-open z-index bump) have an element to scope against — a ShadowRoot
    // isn't itself selectable.
    const wrap = document.createElement('div');
    wrap.id = 'dt-root';
    dtRoot.appendChild(wrap);
    document.documentElement.appendChild(dtHost);
    return dtRoot;
  }
  // Where UI nodes mount (the #dt-root wrapper), falling back to the shadow root.
  function rootMount() { const r = ensureRoot(); return r ? (r.getElementById('dt-root') || r) : null; }

  // ─── DOM helpers (scoped to the shadow root) ──────────────────────────────────
  const $  = id  => dtRoot ? dtRoot.getElementById(id) : null;
  const $$ = sel => dtRoot ? dtRoot.querySelectorAll(sel) : [];
  const $1 = sel => dtRoot ? dtRoot.querySelector(sel) : null;

  // ─── Editor theme helpers ─────────────────────────────────────────────────────
  function getEditorTheme() {
    const key = state.editorSettings.theme;
    if (key === 'custom') {
      // Build a full theme from catppuccin as structural base, override bg/text only
      const base = { ...ED_THEMES.catppuccin };
      if (state.editorSettings.customBg)   base.bg   = state.editorSettings.customBg;
      if (state.editorSettings.customText) base.text = state.editorSettings.customText;
      return base;
    }
    const base = ED_THEMES[key] || ED_THEMES.catppuccin;
    const out = { ...base };
    // customBg/customText are only used in custom mode; named themes use their own colors
    return out;
  }
  function getEditorFont() {
    return (ED_FONTS.find(x => x.id === state.editorSettings.font) || ED_FONTS[0]).css;
  }

  // ─── Inject ───────────────────────────────────────────────────────────────────
  // ─── Critical flash-guard ─────────────────────────────────────────────────────
  // A tiny stylesheet injected as early as possible (document-start), long before
  // the ~80KB main stylesheet is parsed. It hides every top-level element until
  // it's explicitly revealed with .dt-ready. Why this is needed: the main
  // stylesheet's own `visibility:hidden` rules only prevent a flash if they're
  // applied in the SAME frame the elements first paint — but on a cold (uncached)
  // load the big stylesheet can land a frame late, and a host page's own CSS can
  // override a non-!important rule. This rule is trivially fast to parse and uses
  // !important, so neither race can let the UI paint for even one frame. Once
  // .dt-ready is added the `:not(.dt-ready)` selector stops matching and the
  // normal (transitioned) styles take over.
  function injectCriticalHide() {
    const root = ensureRoot();
    if (!root || root.getElementById('dt-critical-hide')) return;
    const s = document.createElement('style');
    s.id = 'dt-critical-hide';
    s.textContent = '#dt-sidebar:not(.dt-ready),#dt-tab:not(.dt-ready),#dt-req-overlay:not(.dt-ready),#dt-res-overlay:not(.dt-ready),#dt-presets-overlay:not(.dt-ready),#dt-save-preset-overlay:not(.dt-ready),#dt-baseurl-fab:not(.dt-ready){visibility:hidden!important;}';
    root.appendChild(s);
  }

  // Web fonts — a document-level <link>, deliberately NOT an @import inside
  // the shadow stylesheet: (1) the @import made the whole sheet wait on the
  // network before applying, flashing an unstyled skeleton on cold loads;
  // (2) @font-face inside a shadow tree doesn't register fonts in Chromium,
  // so document level is the only place they reliably load from anyway. If a
  // host page's CSP blocks the CDN, the UI just falls back to system fonts.
  function injectFonts() {
    if (document.getElementById('dt-fonts')) return;
    const link = document.createElement('link');
    link.id = 'dt-fonts';
    link.rel = 'stylesheet';
    link.href = 'https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=IBM+Plex+Mono:wght@300;400;500&display=swap';
    (document.head || document.documentElement).appendChild(link);
  }

  // ─── Page isolation (events + focus) ─────────────────────────────────────────
  // The shadow root isolates our CSS, but DOM events fired inside it are still
  // `composed`: they travel window → document → … → our host, so any page
  // listener on window/document sees them first and can swallow keystrokes
  // (global shortcuts), cancel clicks/focus ("click outside" handlers and
  // focus-trap libraries), block selection/copy/paste/right-click, hijack the
  // wheel, or yank focus back into its own modal.
  //
  // To make the UI behave as if it lived in its own document, a single
  // window-CAPTURE listener (registered at document-start, so it runs before
  // anything the page adds) intercepts those events when they originate inside
  // our host and:
  //   1. stopImmediatePropagation()s the real event — no page listener, on any
  //      node or phase, ever sees it. Its default action (typing, focusing,
  //      activating a button, scrolling) still happens: defaults don't depend
  //      on propagation.
  //   2. re-dispatches a NON-composed replica on the true inner target, so the
  //      event runs capture → target → bubble entirely inside the shadow root
  //      and reaches our own handlers (and CodeMirror's). preventDefault() on
  //      the replica is forwarded to the real event.
  // The replica is a plain Event carrying the original's fields (not a real
  // MouseEvent — a synthetic MouseEvent 'click' would run the element's
  // activation behaviour a second time, e.g. toggling a checkbox twice).
  //
  // mouseup / mousemove / pointerup / pointermove are deliberately NOT tunnelled:
  // drag handlers (ours and CodeMirror's) listen for them on `document`, and a
  // page can't do harm with them.
  //
  // Our own document-level listeners that must also see events from inside the
  // UI register through onDoc(), which additionally binds on the shadow root
  // (where the replicas bubble to).
  const ISO_TYPES = ['keydown','keypress','keyup','beforeinput','input','compositionstart','compositionupdate','compositionend',
    'mousedown','pointerdown','click','dblclick','auxclick','contextmenu','paste','copy','cut','selectstart',
    'focusin','focusout','focus','blur'];
  const ISO_EDITABLE = 'input,textarea,select,[contenteditable]';
  const iso = { outsideAt: 0, tabAt: 0, reclaims: [], lost: null, lostAt: 0 };
  function isoReplica(e) {
    const c = new Event(e.type, { bubbles: e.bubbles, cancelable: e.cancelable, composed: false });
    for (const k in e) {
      if (k in Event.prototype || k === 'isTrusted') continue;
      let v; try { v = e[k]; } catch { continue; }
      try { Object.defineProperty(c, k, { value: typeof v === 'function' ? v.bind(e) : v, configurable: true, writable: true }); } catch {}
    }
    return c;
  }
  // Focus was taken from one of our fields without the user asking for it (a
  // page script calling someInput.focus() — re-render autofocus, a polling
  // focus trap, …): take it back. Only when a page ELEMENT now holds focus;
  // never after a click/tap outside us, a Tab, into an iframe, or when our
  // field is gone/hidden (modal closed).
  function isoReclaim(el) {
    const now = Date.now();
    if (now - iso.outsideAt < 600 || now - iso.tabAt < 600) return;
    if (!el || !el.isConnected || !el.matches || !el.matches(ISO_EDITABLE) || !el.getClientRects().length) return;
    const a = document.activeElement;
    if (!a || a === dtHost || a === document.body || a === document.documentElement || /^(IFRAME|FRAME|OBJECT|EMBED)$/.test(a.tagName)) return;
    try { if (!document.hasFocus()) return; } catch {}
    // Bounded, so a page that polls focus can't lock us into an endless tug of war.
    iso.reclaims = iso.reclaims.filter(t => now - t < 2000);
    if (iso.reclaims.length >= 40) return;
    iso.reclaims.push(now);
    try { el.focus({ preventScroll: true }); } catch {}
  }
  function isoGuard(e) {
    if (!dtHost) return;
    const path = e.composedPath ? e.composedPath() : [];
    const inUs = path.indexOf(dtHost) > 0; // > 0: originated INSIDE the shadow tree
    const type = e.type;
    if (!inUs) {
      if (type === 'mousedown' || type === 'pointerdown') iso.outsideAt = Date.now();
      // Focus just landed on a page element straight from one of our fields:
      // reclaim right here, in the same task, so not even one keystroke lands
      // in the page.
      else if (type === 'focusin' && iso.lost && Date.now() - iso.lostAt < 100) { const el = iso.lost; iso.lost = null; isoReclaim(el); }
      return;
    }
    if (type === 'keydown' && e.key === 'Tab') iso.tabAt = Date.now();
    if (type === 'mousedown' || type === 'pointerdown') iso.reclaims.length = 0;
    const target = path[0];
    let replica;
    try { replica = isoReplica(e); } catch { return; } // can't replicate → leave the event alone
    e.stopImmediatePropagation();
    let ok = true;
    try { ok = target.dispatchEvent(replica); } catch (err) { console.warn('[DevTools] isolated event handler failed:', err); }
    if (!ok) e.preventDefault();
    if (type === 'focusout') { iso.lost = target; iso.lostAt = Date.now(); setTimeout(() => { if (iso.lost === target) { iso.lost = null; isoReclaim(target); } }, 0); }
  }
  function installIsolation() {
    if (installIsolation._done) return;
    installIsolation._done = true;
    // The extension bundle reserves the first window-capture slot synchronously
    // at document-start (its sources run later, after an async storage handshake)
    // — plug into that instead of registering behind the page's listeners.
    const early = (typeof __dtIsoEarly !== 'undefined' && __dtIsoEarly) || null;
    if (early) early.handler = isoGuard;
    ISO_TYPES.forEach(type => {
      if (early && early.types.indexOf(type) !== -1) return;
      try { window.addEventListener(type, isoGuard, true); } catch {}
    });
    // Touch taps outside us also count as "the user moved on" for focus reclaim.
    try { window.addEventListener('touchstart', e => { if (dtHost && e.composedPath().indexOf(dtHost) === -1) iso.outsideAt = Date.now(); }, { capture: true, passive: true }); } catch {}
  }
  // Wheel is isolated too (scroll-hijack libraries preventDefault it), but the
  // listener has to be non-passive to forward preventDefault — which would cost
  // every page its fast scrolling. So it's only attached while the pointer is
  // actually over our UI.
  function installHostGuards() {
    if (!dtHost || installHostGuards._done) return;
    installHostGuards._done = true;
    const opts = { capture: true, passive: false };
    dtHost.addEventListener('mouseenter', () => { try { window.addEventListener('wheel', isoGuard, opts); } catch {} });
    dtHost.addEventListener('mouseleave', () => { try { window.removeEventListener('wheel', isoGuard, opts); } catch {} });
    // Modal libraries mark every sibling of their dialog inert / aria-hidden, and
    // some pages restyle or drop unknown top-level nodes. Undo all of that.
    const HOST_STYLE = 'all:initial!important';
    const heal = () => {
      ['inert', 'hidden', 'aria-hidden', 'class'].forEach(a => { if (dtHost.hasAttribute(a)) dtHost.removeAttribute(a); });
      if (dtHost.getAttribute('style') !== dtHost._dtStyle) { dtHost.style.cssText = HOST_STYLE; dtHost._dtStyle = dtHost.getAttribute('style'); }
    };
    dtHost._dtStyle = dtHost.getAttribute('style');
    try {
      new MutationObserver(heal).observe(dtHost, { attributes: true });
      let readds = 0;
      new MutationObserver(() => {
        if (dtHost.parentNode === document.documentElement || !document.documentElement || readds > 20) return;
        readds++;
        document.documentElement.appendChild(dtHost);
      }).observe(document, { childList: true, subtree: false });
      new MutationObserver(() => {
        if (dtHost.isConnected || !document.documentElement || readds > 20) return;
        readds++;
        document.documentElement.appendChild(dtHost);
      }).observe(document.documentElement, { childList: true });
    } catch {}
  }
  // Document-level listener that also fires for events from inside our UI (see
  // the isolation notes above). Use instead of document.addEventListener for
  // anything that must react to keys/clicks regardless of where they land.
  function onDoc(type, fn, capture) {
    document.addEventListener(type, fn, !!capture);
    const r = ensureRoot(); if (r) r.addEventListener(type, fn, !!capture);
  }
  function offDoc(type, fn, capture) {
    document.removeEventListener(type, fn, !!capture);
    if (dtRoot) dtRoot.removeEventListener(type, fn, !!capture);
  }

  function inject() {
    injectCriticalHide(); // safety: ensure the guard exists before any element is inserted
    installIsolation(); installHostGuards(); // keep page scripts out of our events/focus (see "Page isolation")
    injectFonts();
    const mount = rootMount();
    const style = document.createElement('style');
    style.textContent = CSS;
    mount.appendChild(style);
    const wrap = document.createElement('div');
    const pluginNavHtml = plugins.map(p => p.navLabel
      ? `<button class="dt-nav-btn" data-panel="${p.id}">${p.navIcon ? icon(p.navIcon, 13, 1.9) : ''}<span>${escHtml(p.navLabel)}</span></button>` : '').join('');
    const pluginPanelHtml = plugins.map(p => p.buildPanel
      ? `<div class="dt-panel" id="dt-panel-${p.id}">${p.buildPanel()}</div>` : '').join('');
    wrap.innerHTML = HTML
      .replace('<!--dt-nav-plugins-->', pluginNavHtml)
      .replace('<!--dt-panel-plugins-->', pluginPanelHtml);
    while (wrap.firstChild) mount.appendChild(wrap.firstChild);

    // Reveal only once the main stylesheet is OBSERVABLY applied, not after a
    // fixed frame count. The old double-rAF reveal assumed injection implies
    // application, but engines can hold a sheet pending (historically: the
    // Google-Fonts @import that used to sit at its top) — the hide guard then
    // expired while the sidebar was still unstyled, flashing a raw HTML
    // skeleton on cold loads. Probe a rule the sheet is known to set and lift
    // the guard only when it's live, with a 3s hard cap so the UI can never
    // be lost outright if a host page interferes with the probe.
    const revealStart = performance.now();
    const tryReveal = () => {
      const sb = $('dt-sidebar');
      const applied = sb && getComputedStyle(sb).position === 'fixed';
      if (!applied && performance.now() - revealStart < 3000) { requestAnimationFrame(tryReveal); return; }
      ['dt-sidebar','dt-tab','dt-req-overlay','dt-res-overlay','dt-presets-overlay','dt-save-preset-overlay']
        .forEach(id => { const el=$(id); if(el) { el.style.display=''; el.classList.add('dt-ready'); } });
      const fab=$('dt-baseurl-fab'); if(fab) fab.classList.add('dt-ready');
    };
    requestAnimationFrame(tryReveal);

    bindUI();
    syncNetworkPanel();
    applyEditorTheme();
    applyInterfaceSettings();
    applyLayout();
    populateSidebarSettings();
    syncAutoTransformUI();
    plugins.forEach(p => { if (p.initPanel) p.initPanel(); });
  }

  // ─── Apply editor theme to all editors ───────────────────────────────────────
  function applyEditorTheme() {
    const t = getEditorTheme(), f = getEditorFont(), fs = state.editorSettings.fontSize;
    let styleTag = $('dt-editor-theme-style');
    if (!styleTag) { styleTag = document.createElement('style'); styleTag.id='dt-editor-theme-style'; rootMount().appendChild(styleTag); }
    styleTag.textContent = `
      #dt-tab, #dt-sidebar, .dt-overlay, #dt-baseurl-fab, .dt-rec-kebab-menu { --dt-ed-bg:${t.bg}; --dt-ed-text:${t.text}; --dt-ed-font:${f}; --dt-ed-fs:${fs}px; --er:${t.invalid}; }
      .dt-editor-wrap { background:${t.bg}; border-color:${t.bdr}; }
      .dt-editor { color:${t.text}; font-family:${f}; font-size:${fs}px; caret-color:${t.caret}; background:${t.bg}; }
      .dt-hl-overlay { font-family:${f}; font-size:${fs}px; }
      .dt-hl-overlay mark { background:${t.hlMark}; }
      .dt-hl-overlay mark.current { background:${t.hlCurrent}; }
      .dt-editor-bar { background:${t.bar}; border-top-color:${t.bdr}; }
      .dt-editor-btn { color:${t.sMuColor}; border-color:${t.sBdr}; background:transparent; }
      .dt-editor-btn:hover { color:${t.sTxt}; border-color:${t.bdr}; }
      .dt-search-toggle-btn { color:${t.sMuColor}; border-color:${t.sBdr}; }
      .dt-search-toggle-btn:hover,.dt-search-toggle-btn.active { color:${t.caret}; border-color:${t.caret}; background:${t.caret}18; }
      .dt-json-badge { color:${t.sMuColor}; }
      .dt-json-badge.valid { color:${t.valid}; }
      .dt-json-badge.invalid { color:${t.invalid}; }
      .dt-search-bar { background:${t.bar}; border-top-color:${t.bdr}; }
      .dt-search-wrap { background:${t.sWrap}; border:1px solid ${t.sWrapBdr}; }
      .dt-search-wrap:focus-within { border-color:${t.caret}; }
      .dt-search-icon { color:${t.sMuColor}; }
      .dt-search-input { color:${t.sTxt}; caret-color:${t.caret}; }
      .dt-search-count { color:${t.sMuColor}; }
      .dt-search-count.found { color:${t.valid}; }
      .dt-snav { border:1px solid ${t.sBdr}; color:${t.sMuColor}; }
      .dt-snav:hover { border-color:${t.bdr}; color:${t.sTxt}; }
      .dt-sclose { color:${t.sMuColor}; }
      .dt-sclose:hover { color:${t.sTxt}; }

      /* CodeMirror surface — themed from the EDITOR theme (not the sidebar
         palette), so the code editor matches the chosen editor theme. Token
         colours reuse the theme's own caret/valid/invalid so they always
         contrast with its background. Selectors mirror the static ones in
         Devtools_css.js at equal specificity, and this stylesheet is appended
         later, so these win. */
      .dt-editor-outer .CodeMirror { background:${t.bg}; color:${t.text}; caret-color:${t.caret}; font-family:${f}; font-size:${fs}px; }
      .dt-editor-outer .CodeMirror-gutters { background:${t.bar}; border-right-color:${t.bdr}; }
      .dt-editor-outer .CodeMirror-linenumber { color:${t.sMuColor}; }
      .dt-editor-outer .CodeMirror-cursor { border-left-color:${t.caret}; }
      .dt-editor-outer .CodeMirror-selected { background:${t.caret}2b; }
      .dt-editor-outer .CodeMirror-focused .CodeMirror-selected { background:${t.caret}40; }
      .dt-editor-outer .CodeMirror-line::selection, .dt-editor-outer .CodeMirror-line > span::selection, .dt-editor-outer .CodeMirror-line > span > span::selection { background:${t.caret}40; }
      .dt-editor-outer .CodeMirror-activeline-background { background:${t.bar}; }
      .dt-editor-outer .cm-searching { background:${t.hlMark}; }
      .dt-editor-outer .CodeMirror .cm-string { color:${t.valid}; }
      .dt-editor-outer .CodeMirror .cm-number { color:${t.caret}; }
      .dt-editor-outer .CodeMirror .cm-atom { color:${t.invalid}; }
      .dt-editor-outer .CodeMirror .cm-keyword { color:${t.caret}; }
      .dt-editor-outer .CodeMirror .cm-property { color:${t.text}; font-weight:500; }
      .dt-editor-outer .CodeMirror .cm-error { color:${t.invalid}; }
      .dt-editor-outer div.CodeMirror span.CodeMirror-matchingbracket { color:${t.valid}; font-weight:600; }
      .dt-editor-outer .CodeMirror-foldmarker { color:${t.caret}; background:${t.caret}1f; border-color:${t.bdr}; text-shadow:none; }
      .dt-editor-outer .CodeMirror-foldgutter-open:after, .dt-editor-outer .CodeMirror-foldgutter-folded:after { color:${t.sMuColor}; }
    `;
  }

  // ─── Interface settings (UI font size / font / motion) ───────────────────────
  // Everything the UI renders mounts inside #dt-root, so custom properties set
  // there reach the sidebar, modals, FAB, tooltips and plugin overlays alike.
  // The code editor keeps its own size (--dt-ed-fs / Editor Font Size).
  const UI_FONT_SCALE_MIN = 80, UI_FONT_SCALE_MAX = 150;
  function applyInterfaceSettings() {
    const mount = rootMount(); if (!mount) return;
    const { fontScale, font, reduceMotion } = state.ui;
    const scale = Math.max(UI_FONT_SCALE_MIN, Math.min(UI_FONT_SCALE_MAX, parseInt(fontScale) || 100)) / 100;
    const uiFont = (UI_FONTS.find(x => x.id === font) || UI_FONTS[0]).css;
    let styleTag = $('dt-ui-settings-style');
    if (!styleTag) { styleTag = document.createElement('style'); styleTag.id = 'dt-ui-settings-style'; mount.appendChild(styleTag); }
    styleTag.textContent = `
      #dt-root { --dt-fs:${scale}; --dt-ui-font:${uiFont}; }
      ${reduceMotion ? `#dt-root *, #dt-root *::before, #dt-root *::after { transition-duration:0s !important; transition-delay:0s !important; animation-duration:0s !important; animation-iteration-count:1 !important; }` : ''}
    `;
    syncInterfaceSettingControls();
  }
  function syncInterfaceSettingControls() {
    const { fontScale, font, reduceMotion } = state.ui;
    const sl = $('dt-ui-fs-slider'), vi = $('dt-ui-fs-val');
    if (sl) sl.value = fontScale; if (vi) vi.value = fontScale + '%';
    $$('#dt-ui-font-toggle .dt-side-btn').forEach(b => b.classList.toggle('active', b.dataset.uifont === font));
    const rm = $('dt-ui-reduce-motion'); if (rm) rm.checked = !!reduceMotion;
  }

  // ─── Force Dark (per-site) ────────────────────────────────────────────────────
  // A "dark mode" for sites that ship no dark theme. NOT the site's own dark
  // mode — a userscript can't force prefers-color-scheme — so this is the
  // universal fallback. Persisted per origin and applied at document-start.
  // Two engines (Settings → Force Dark):
  //   'smart'  (default) — DT_createDarkEngine in Devtools_darkmode.js rewrites
  //            the page's colours and classifies icons/SVGs/images individually,
  //            so media keep their true colours and dark icons turn light.
  //   'filter' (legacy)  — inverts the whole page with a CSS filter and
  //            re-inverts media. Works on anything (canvas UIs, unreadable
  //            styles) but can't restore saturated media colours — see the
  //            header of Devtools_darkmode.js for why.
  //
  // Filter engine: the invert is applied to `html > :not(#dt-host)`, NOT to `html` itself, so
  // our shadow host (#dt-host) is excluded — this both keeps the sidebar's own
  // colours intact and avoids a root-level filter reparenting the sidebar's
  // position:fixed layers. Media re-inversion targets light-DOM elements only;
  // the sidebar's own images live in the shadow tree, which page CSS can't reach.
  // Per-origin store maps to a MODE, not a bare boolean:
  //   'invert' — the site was light when enabled, so invert it to make it dark.
  //   'asis'   — the site was ALREADY dark when enabled; inverting it would turn
  //              it white, so we keep it on (button lit) but apply no filter.
  // The mode is decided ONCE, when the toggle is switched on (the page is loaded
  // then, so luminance is measurable). On later loads we just replay the stored
  // mode at document-start — no re-measure, no flash, and never a wrongly
  // whitened dark site.
  const FORCE_DARK_KEY = 'forceDark.origins';
  const FORCE_DARK_CSS =
    'html{background:#111 !important;}' +
    'html>:not(#dt-host){filter:invert(1) hue-rotate(180deg) !important;}' +
    'img,picture,video,canvas,svg image,iframe,embed,object,' +
    '[style*="background-image"],[style*="url("]{filter:invert(1) hue-rotate(180deg) !important;}' +
    // Media nested inside re-inverted media (<picture><img>, an <img> in an
    // inline background-image box) would be inverted a THIRD time — undo that.
    ':is(img,picture,video,canvas,iframe,embed,object,[style*="background-image"],[style*="url("]) :is(img,picture,video,canvas,iframe,embed,object){filter:none !important;}';
  const FORCE_DARK_ENGINE_KEY = 'forceDark.engine';
  function forceDarkEngineName() { return Store.get(FORCE_DARK_ENGINE_KEY, 'smart') === 'filter' ? 'filter' : 'smart'; }
  let _darkEngine = null;
  function darkEngine() {
    if (!_darkEngine && typeof DT_createDarkEngine === 'function') {
      _darkEngine = DT_createDarkEngine({
        window: realWindow,
        // Stylesheet fetches must bypass our own interceptor (no modal, no Monitor rows).
        fetch: (...args) => (_nativeFetch || _fetch || realWindow.fetch)(...args),
        // Provided by the browser-extension build: fetches cross-origin CSS and
        // icons through the extension, so they can be read without CORS.
        fetchExternal: typeof DT_extFetch === 'function' ? DT_extFetch : null,
      });
    }
    return _darkEngine;
  }
  function forceDarkOrigins() { const v = Store.get(FORCE_DARK_KEY, {}); return (v && typeof v === 'object') ? v : {}; }
  function forceDarkMode() {
    const v = forceDarkOrigins()[location.origin];
    if (v === 'invert' || v === 'asis') return v;
    if (v === true) return 'invert'; // migrate legacy boolean entries
    return null;
  }
  function isForceDarkOn() { try { return forceDarkMode() !== null; } catch { return false; } }
  // Relative luminance of the page's effective background, to decide if the site
  // is already dark. Falls back to text colour, then the OS colour-scheme.
  function _fdParseRgb(str) {
    const m = str && str.match(/rgba?\(([\d.\s,]+)\)/i);
    if (!m) return null;
    const p = m[1].split(',').map(s => parseFloat(s));
    if (p.length < 3 || p.slice(0, 3).some(isNaN)) return null;
    if (p.length > 3 && p[3] === 0) return null; // fully transparent — no signal
    return [p[0], p[1], p[2]];
  }
  function _fdLum(rgb) { return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255; }
  function detectSiteIsDark() {
    try {
      for (const el of [document.body, document.documentElement]) {
        if (!el) continue;
        const rgb = _fdParseRgb(getComputedStyle(el).backgroundColor);
        if (rgb) return _fdLum(rgb) < 0.5;
      }
      // No opaque page background — infer from text colour (light text ⇒ dark page).
      const tEl = document.body || document.documentElement;
      if (tEl) { const rgb = _fdParseRgb(getComputedStyle(tEl).color); if (rgb) return _fdLum(rgb) > 0.5; }
    } catch {}
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }
  function applyForceDarkStyle(active) {
    const engine = active && forceDarkEngineName() === 'smart' ? darkEngine() : null;
    if (engine) engine.enable(); else if (_darkEngine) _darkEngine.disable();
    applyForceDarkFilter(active && !engine);
  }
  function applyForceDarkFilter(active) {
    const ID = 'dt-force-dark-style';
    let el = document.getElementById(ID);
    if (active) {
      if (!el) {
        el = document.createElement('style');
        el.id = ID;
        (document.head || document.documentElement || document).appendChild(el);
      }
      if (el.textContent !== FORCE_DARK_CSS) el.textContent = FORCE_DARK_CSS;
    } else if (el) {
      el.remove();
    }
  }
  // Called at document-start (before the sidebar exists) so a remembered site
  // darkens before it paints. Only the 'invert' mode applies a filter.
  function applyForceDarkIfEnabled() { try { applyForceDarkStyle(forceDarkMode() === 'invert'); } catch {} }
  function setForceDark(on) {
    const map = forceDarkOrigins();
    if (on) {
      const mode = detectSiteIsDark() ? 'asis' : 'invert';
      map[location.origin] = mode;
      Store.set(FORCE_DARK_KEY, map);
      applyForceDarkStyle(mode === 'invert');
      if (mode === 'asis') showInterceptToast('Site is already dark — leaving it as-is', true);
    } else {
      delete map[location.origin];
      Store.set(FORCE_DARK_KEY, map);
      applyForceDarkStyle(false);
    }
    updateForceDarkBtn();
  }
  function syncForceDarkEngineUI() {
    const name = forceDarkEngineName();
    $$('#dt-fd-engine-toggle .dt-side-btn').forEach(b => b.classList.toggle('active', b.dataset.fdengine === name));
  }
  function updateForceDarkBtn() {
    const btn = $('dt-force-dark-btn'); if (!btn) return;
    const on = isForceDarkOn();
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.title = on ? 'Force dark: on for this site (click to turn off)' : 'Force dark mode for this site';
  }

  // Sidebar color palettes — like the editor themes, but each ships BOTH a
  // light and a dark variant; the appearance mode (light/dark/auto/custom)
  // decides which variant is active, so a palette always works in both modes.
  const SB_PALETTES = {
    default: { name:'Default',
      light: { bg:'#fff', sf:'#f7f7f7', sf2:'#efefef', bd:'#e2e2e2', bd2:'#cacaca', tx:'#111', tx2:'#444', mu:'#777', fa:'#bbb', ac:'#3b6ef5' },
      dark:  { bg:'#1a1b1e', sf:'#222327', sf2:'#2a2b2f', bd:'#333540', bd2:'#4a4d5a', tx:'#e4e6f0', tx2:'#b0b3c6', mu:'#6b6f82', fa:'#454760', ac:'#6a9bff' } },
    catppuccin: { name:'Catppuccin',
      light: { bg:'#eff1f5', sf:'#e6e9ef', sf2:'#dce0e8', bd:'#ccd0da', bd2:'#acb0be', tx:'#4c4f69', tx2:'#5c5f77', mu:'#8c8fa1', fa:'#bcc0cc', ac:'#1e66f5' },
      dark:  { bg:'#1e1e2e', sf:'#181825', sf2:'#313244', bd:'#313244', bd2:'#45475a', tx:'#cdd6f4', tx2:'#bac2de', mu:'#6c7086', fa:'#45475a', ac:'#89b4fa' } },
    nord: { name:'Nord',
      light: { bg:'#eceff4', sf:'#e5e9f0', sf2:'#d8dee9', bd:'#d8dee9', bd2:'#aeb8cc', tx:'#2e3440', tx2:'#434c5e', mu:'#7b88a1', fa:'#c2cbdc', ac:'#5e81ac' },
      dark:  { bg:'#2e3440', sf:'#3b4252', sf2:'#434c5e', bd:'#434c5e', bd2:'#4c566a', tx:'#eceff4', tx2:'#d8dee9', mu:'#7b88a1', fa:'#4c566a', ac:'#88c0d0' } },
    dracula: { name:'Dracula',
      light: { bg:'#f8f8f2', sf:'#efefe9', sf2:'#e5e5df', bd:'#dcdcd4', bd2:'#b8b8ae', tx:'#282a36', tx2:'#44475a', mu:'#90918b', fa:'#c9c9c1', ac:'#6f42c1' },
      dark:  { bg:'#282a36', sf:'#21222c', sf2:'#343746', bd:'#44475a', bd2:'#6272a4', tx:'#f8f8f2', tx2:'#cfcfc5', mu:'#6272a4', fa:'#44475a', ac:'#bd93f9' } },
    monokai: { name:'Monokai',
      light: { bg:'#fafaf5', sf:'#f0f0e8', sf2:'#e6e6dc', bd:'#d9d9cc', bd2:'#b5b5a4', tx:'#272822', tx2:'#49483e', mu:'#8a8873', fa:'#cfcfc0', ac:'#c91f5f' },
      dark:  { bg:'#272822', sf:'#1e1f1c', sf2:'#33342c', bd:'#3e3d32', bd2:'#57584a', tx:'#f8f8f2', tx2:'#d5d5cd', mu:'#75715e', fa:'#49483e', ac:'#f92672' } },
  };
  function sbPalette() { return SB_PALETTES[state.layout.sbTheme] || SB_PALETTES.default; }

  // Color helpers for palette-derived accent tints. --ac-bg/--ac-bd/--ring are
  // blends of the accent with the palette background; --ac-tx is black or
  // white, whichever contrasts against the SOLID accent (light accents like
  // Nord's cyan or Catppuccin Mocha's blue need dark text, not white).
  function hexToRgb(h) {
    h = h.replace('#', '');
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    const n = parseInt(h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function mixHex(a, b, t) {
    const A = hexToRgb(a), B = hexToRgb(b);
    return '#' + A.map((v, i) => Math.round(v + (B[i] - v) * t).toString(16).padStart(2, '0')).join('');
  }
  function hexLum(h) {
    const [r, g, b] = hexToRgb(h).map(v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); });
    return .2126 * r + .7152 * g + .0722 * b;
  }
  // Rotate a color's hue by `deg` degrees, preserving saturation/lightness.
  // Used to derive the response modal's secondary accent (--vi) from the palette
  // accent, so it stays visually distinct from the request accent yet on-theme.
  function rotateHue(hex, deg) {
    let [r, g, b] = hexToRgb(hex).map(v => v / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    let h = 0; const l = (max + min) / 2;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    if (d !== 0) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60; if (h < 0) h += 360;
    }
    h = (h + deg) % 360;
    const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
    let rp = 0, gp = 0, bp = 0;
    if (h < 60) [rp, gp, bp] = [c, x, 0];
    else if (h < 120) [rp, gp, bp] = [x, c, 0];
    else if (h < 180) [rp, gp, bp] = [0, c, x];
    else if (h < 240) [rp, gp, bp] = [0, x, c];
    else if (h < 300) [rp, gp, bp] = [x, 0, c];
    else [rp, gp, bp] = [c, 0, x];
    return '#' + [rp, gp, bp].map(v => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('');
  }

  function applySidebarTheme() {
    const { appearance, sbTheme, customBg, customSf, customTx, customBd } = state.layout;
    // Resolve dark-ness first (custom keeps the base it was created from), then
    // pick that variant of the active palette. Custom color overrides sit on top.
    const isDark = appearance === 'dark'
      || (appearance === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)
      || (appearance === 'custom' && state.layout._customBase === 'dark');
    const tokens = { ...(isDark ? sbPalette().dark : sbPalette().light) };
    if (appearance === 'custom') {
      if (customBg) tokens.bg = customBg;
      if (customSf) { tokens.sf = customSf; tokens.sf2 = customSf; }
      if (customTx) { tokens.tx = customTx; tokens.tx2 = customTx; }
      if (customBd) { tokens.bd = customBd; tokens.bd2 = customBd; }
    }
    // Non-default palettes and custom overrides need inline vars; the plain
    // default palette is fully covered by the stylesheet (+ .dt-dark).
    const useInlineVars = appearance === 'custom' || (sbTheme && sbTheme !== 'default');
    // Derive an accent's tint set (bg/bd/contrast-text/ring) from a solid color.
    const deriveAccent = ac => ({
      bg:   mixHex(tokens.bg, ac, isDark ? 0.22 : 0.10),
      bd:   mixHex(tokens.bg, ac, isDark ? 0.45 : 0.32),
      tx:   hexLum(ac) > 0.36 ? '#14161c' : '#ffffff',
      ring: `rgba(${hexToRgb(ac).join(',')},.3)`,
    });
    const acDerived = tokens.ac ? deriveAccent(tokens.ac) : null;
    // Secondary accent for the response modal (--vi). Hue-rotated from the
    // palette accent so it stays distinct from the request accent but tracks
    // the chosen system theme instead of a hardcoded violet.
    const vi = tokens.ac ? rotateHue(tokens.ac, 45) : null;
    const viDerived = vi ? deriveAccent(vi) : null;

    // All themed elements: sidebar, tab, and all modal overlays
    const themedEls = [
      $('dt-sidebar'), $('dt-tab'),
      $('dt-req-overlay'), $('dt-res-overlay'),
      $('dt-presets-overlay'), $('dt-save-preset-overlay'),
      $('dt-baseurl-fab'), // its dropdown menu uses --bg/--bd — was stuck light in dark mode
      $('dt-ff-overlay'),  // Form Autofill config modal — created at runtime by its
                           // plugin, so it must be themed live here too, not just
                           // mirrored once when it opens.
      $('dt-mockpick-overlay'), // Mock Fail picker — a .dt-overlay, needs dt-dark
                                // + custom vars toggled like the rest.
    ].filter(Boolean);

    themedEls.forEach(el => {
      // dt-dark now follows the RESOLVED dark-ness, including in custom mode —
      // previously custom always fell back to the light base class, which
      // wiped the dark styling ("theme hidden when custom").
      el.classList.toggle('dt-dark', isDark);
      if (useInlineVars) {
        el.style.setProperty('--bg', tokens.bg);
        el.style.setProperty('--sf', tokens.sf);
        el.style.setProperty('--sf2', tokens.sf2);
        el.style.setProperty('--tx', tokens.tx);
        el.style.setProperty('--tx2', tokens.tx2);
        el.style.setProperty('--bd', tokens.bd);
        el.style.setProperty('--bd2', tokens.bd2);
        el.style.setProperty('--mu', tokens.mu);
        if (tokens.fa) el.style.setProperty('--fa', tokens.fa);
        if (acDerived) {
          el.style.setProperty('--ac', tokens.ac);
          el.style.setProperty('--ac-bg', acDerived.bg);
          el.style.setProperty('--ac-bd', acDerived.bd);
          el.style.setProperty('--ac-tx', acDerived.tx);
          el.style.setProperty('--ring', acDerived.ring);
        }
        if (viDerived) {
          el.style.setProperty('--vi', vi);
          el.style.setProperty('--vi-bg', viDerived.bg);
          el.style.setProperty('--vi-bd', viDerived.bd);
          el.style.setProperty('--vi-tx', viDerived.tx);
        }
      } else {
        ['--bg','--sf','--sf2','--tx','--tx2','--bd','--bd2','--mu','--fa','--ac','--ac-bg','--ac-bd','--ac-tx','--ring','--vi','--vi-bg','--vi-bd','--vi-tx'].forEach(v => el.style.removeProperty(v));
      }
    });

    // Sync appearance tab UI
    $$('.dt-appearance-tab').forEach(b => b.classList.toggle('active', b.dataset.sbmode === appearance));
    $$('.dt-sb-palette').forEach(b => b.classList.toggle('active', b.dataset.sbtheme === (sbTheme || 'default')));
    const customPanel = $('dt-sb-custom-colors');
    if (customPanel) customPanel.style.display = appearance === 'custom' ? '' : 'none';
    // The system-theme palettes only drive the light/dark/auto modes — in
    // custom (manual) mode the user's own colors rule, so hide the picker.
    const sysTheme = $('dt-sb-system-theme');
    if (sysTheme) sysTheme.style.display = appearance === 'custom' ? 'none' : '';
  }

  // ─── Layout (side + width) ────────────────────────────────────────────────────
  function applyLayout(animate) {
    applySidebarTheme();
    const { side, width } = state.layout;
    const sb = $('dt-sidebar'), tab = $('dt-tab');
    const isLeft = side === 'left';

    // Width CSS var
    document.documentElement.style.setProperty('--dt-w', width + 'px');

    // Sidebar side
    if (sb) {
      sb.style.left  = isLeft ? '0' : '';
      sb.style.right = isLeft ? '' : '0';
      sb.style.boxShadow = isLeft
        ? '4px 0 24px rgba(0,0,0,.10),1px 0 0 var(--bd)'
        : '-4px 0 24px rgba(0,0,0,.10),-1px 0 0 var(--bd)';
      // Slide direction: left sidebar slides left when closed
      if (isLeft) {
        sb.style.transform = state.sidebarOpen ? 'translateX(0)' : `translateX(-${width}px)`;
      } else {
        sb.style.transform = state.sidebarOpen ? 'translateX(0)' : `translateX(${width}px)`;
      }
    }

    // Tab side — only add position transition during open/close, not during drag
    if (tab) {
      tab.style.left  = isLeft ? '0' : '';
      tab.style.right = isLeft ? '' : '0';
      tab.style.borderRadius = isLeft ? '0 10px 10px 0' : '10px 0 0 10px';
      tab.style.borderRight  = isLeft ? 'none' : '';
      tab.style.borderLeft   = isLeft ? '' : 'none';
      tab.style.boxShadow    = isLeft ? '2px 0 10px rgba(0,0,0,.07)' : '-2px 0 10px rgba(0,0,0,.07)';
      // Tab chevron direction
      const chevron = $('dt-tab-chevron');
      if (chevron) chevron.style.transform = isLeft ? 'scaleX(-1)' : '';
      // Tab offset when open — animate only during open/close toggle, not drag
      // or side-switch. The offset is a TRANSFORM (not left/right): the sidebar
      // slides with a composited transform, so the tab must too, or the two run
      // on different threads (compositor vs main-thread layout) and visibly
      // drift apart whenever the host page is busy.
      if (animate) {
        tab.classList.add('dt-tab-animate');
        // Remove after transition completes so drag doesn't get the slow transition
        clearTimeout(tab._animTimeout);
        tab._animTimeout = setTimeout(() => tab.classList.remove('dt-tab-animate'), 350);
      }
      const off = state.sidebarOpen ? width : 0;
      tab.style.transform = `translate(${isLeft ? off : -off}px, -50%)`;
    }

    // Drag handle side
    const handle = $('dt-sb-drag-handle');
    if (handle) {
      handle.style.left  = isLeft ? 'auto' : '0';
      handle.style.right = isLeft ? '0' : 'auto';
    }

    // Base URL FAB — keep it off the sidebar. The FAB lives at the bottom-right;
    // an open right-side sidebar would sit on top of it, so slide it left to rest
    // just past the sidebar's inner edge (the CSS `right` transition animates it
    // in step with the panel). A left-side or closed sidebar never overlaps the
    // bottom-right corner, so it returns to its default 24px inset.
    const fab = $('dt-baseurl-fab');
    if (fab) {
      const pushLeft = state.sidebarOpen && !isLeft;
      fab.style.right = pushLeft ? (width + 24) + 'px' : '';
      // Close the switcher menu on any layout change so it never animates
      // mid-slide from a stale anchor position.
      const fabMenu = $('dt-baseurl-fab-menu');
      if (fabMenu) fabMenu.classList.remove('open');
    }

    // Sync settings UI
    const slider = $('dt-sb-width-slider');
    if (slider) { slider.value = width; const wv = $('dt-sb-width-val'); if (wv) wv.value = width; }
    $$('#dt-sb-side-toggle .dt-side-btn').forEach(b => b.classList.toggle('active', b.dataset.side === side));
  }

  // Wires a show/hide eye-icon toggle for a CSS-masked (not type=password) input —
  // see the comment on .dt-rec-secret-input for why it's not a real password field.
  function bindSecretToggle(inputId, toggleId) {
    const input = $(inputId), toggle = $(toggleId);
    if (!input || !toggle) return;
    const EYE_ICON = '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>';
    const EYE_OFF_ICON = '<path d="M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a18.5 18.5 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/>';
    toggle.addEventListener('click', () => {
      const visible = input.classList.toggle('dt-rec-secret-visible');
      toggle.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${visible ? EYE_OFF_ICON : EYE_ICON}</svg>`;
    });
  }

  // Reflects whether a Postman API key is set onto any "Push to Postman" kebab
  // item currently in the DOM (handles the edge case where the kebab menu
  // happens to be open at the exact moment the key changes, e.g. via cross-tab
  // sync) — disables it and sets a tooltip pointing at Settings.
  function updatePostmanKeyWarning() {
    // state.recorder only exists when the Recorder plugin is installed —
    // plugins are optional, so never assume it.
    const hasKey = !!((state.recorder && state.recorder.postmanApiKey) || '').trim();
    $$('[data-act="postman"]').forEach(btn => {
      btn.disabled = !hasKey;
      btn.title = hasKey ? '' : 'Add a Postman API key in Settings (gear icon, top right) to enable this';
    });
  }

  // ─── Keyboard shortcuts settings ──────────────────────────────────────────────
  // Reflect current combos into the settings rows. Safe to call before the panel
  // exists (used by cross-tab storage sync) — it no-ops if the DOM isn't there.
  function syncKeybindUI() {
    KEYBIND_DEFS.forEach(def => {
      const row = $1(`.dt-kb-row[data-kb="${def.id}"]`);
      if (!row) return;
      const combo = row.querySelector('.dt-kb-combo');
      const btn = row.querySelector('.dt-kb-input');
      const capturing = state._captureKeybind === def.id;
      if (capturing) {
        btn.classList.add('capturing');
        combo.innerHTML = `<em class="dt-kb-hint">Press keys…</em>`;
      } else {
        btn.classList.remove('capturing');
        const val = state.keybinds[def.id];
        combo.innerHTML = val ? renderComboKeys(val) : `<em class="dt-kb-hint">Not set</em>`;
      }
      // The reset button is only meaningful when the current combo differs from
      // the default (or is empty).
      const reset = row.querySelector('.dt-kb-reset');
      if (reset) reset.classList.toggle('dt-kb-reset-hidden', state.keybinds[def.id] === def.def);
    });
  }
  // Render "Alt+Shift+I" as individual <kbd> chips.
  function renderComboKeys(combo) {
    return combo.split('+').map(k => `<kbd class="dt-kbd">${escHtml(k)}</kbd>`).join('<span class="dt-kb-plus">+</span>');
  }
  function bindKeybindSettings() {
    // Cancel capture on any outside click.
    KEYBIND_DEFS.forEach(def => {
      const btn = $1(`.dt-kb-input[data-kb-btn="${def.id}"]`);
      const reset = $1(`.dt-kb-reset[data-kb-reset="${def.id}"]`);
      if (btn) btn.addEventListener('click', e => { e.stopPropagation(); startKeybindCapture(def.id); });
      if (reset) reset.addEventListener('click', e => {
        e.stopPropagation();
        state.keybinds[def.id] = def.def;
        Store.set('keybinds.' + def.id, def.def);
        cancelKeybindCapture();
        syncKeybindUI();
      });
    });
    syncKeybindUI();
  }
  function startKeybindCapture(id) {
    state._captureKeybind = id;
    syncKeybindUI();
    // Attach a one-shot capture-phase listener. Escape cancels; Backspace/Delete
    // clears the binding; anything else with a non-modifier key is recorded.
    const onKey = e => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') { finish(); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        state.keybinds[id] = '';
        Store.set('keybinds.' + id, '');
        finish();
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo) return; // modifier-only press — keep waiting
      // Prevent binding the same combo to two different actions.
      const clash = KEYBIND_DEFS.find(d => d.id !== id && state.keybinds[d.id] === combo);
      if (clash) state.keybinds[clash.id] = '';
      state.keybinds[id] = combo;
      Store.set('keybinds.' + id, combo);
      if (clash) Store.set('keybinds.' + clash.id, '');
      finish();
    };
    const finish = () => {
      offDoc('keydown', onKey, true);
      offDoc('mousedown', onOutside, true);
      state._captureKeybind = null;
      state._captureCancel = null;
      syncKeybindUI();
    };
    const onOutside = e => { const t = (e.composedPath && e.composedPath()[0]) || e.target; if (!t.closest || !t.closest(`.dt-kb-row[data-kb="${id}"]`)) finish(); };
    // Store the cancel fn so cancelKeybindCapture() can reach it.
    state._captureCancel = finish;
    onDoc('keydown', onKey, true);
    onDoc('mousedown', onOutside, true);
  }
  function cancelKeybindCapture() {
    if (state._captureCancel) { const c = state._captureCancel; state._captureCancel = null; c(); }
  }

  function populateSidebarSettings() {
    bindKeybindSettings();
    const pmKey = $('dt-set-postman-key');
    if (pmKey && state.recorder) { // key belongs to the (optional) Recorder plugin
      pmKey.value = state.recorder.postmanApiKey || '';
      pmKey.addEventListener('change', e => {
        state.recorder.postmanApiKey = e.target.value.trim();
        Store.set('rec.postmanApiKey', state.recorder.postmanApiKey);
        updatePostmanKeyWarning();
      });
      bindSecretToggle('dt-set-postman-key', 'dt-set-postman-key-toggle');
    } else if (pmKey) {
      pmKey.disabled = true;
      pmKey.placeholder = 'API Recorder plugin not installed';
    }

    // ── Position & drag ──────────────────────────────────────────────────────────
    $$('#dt-sb-side-toggle .dt-side-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const tab = $('dt-tab');
        // Instantly reposition without transition when switching sides
        if (tab) {
          tab.classList.remove('dt-tab-animate');
          clearTimeout(tab._animTimeout);
        }
        state.layout.side = btn.dataset.side;
        Store.set('layout.side', state.layout.side);
        applyLayout(false); // false = no position animation on side-switch
      });
    });
    const handle = $('dt-sb-drag-handle');
    if (handle) {
      // Attach the document move/up listeners only for the duration of a drag,
      // instead of leaving an always-on `mousemove` handler on the host page.
      let startX = 0, startW = 0;
      const onMove = e => { const isLeft=state.layout.side==='left'; const delta=isLeft?e.clientX-startX:startX-e.clientX; setLayoutWidth(Math.max(280,Math.min(720,startW+delta))); };
      const onUp = () => { document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onUp); document.body.style.userSelect=''; document.body.style.cursor=''; };
      handle.addEventListener('mousedown', e => { startX=e.clientX; startW=state.layout.width; document.body.style.userSelect='none'; document.body.style.cursor='ew-resize'; document.addEventListener('mousemove', onMove); document.addEventListener('mouseup', onUp); e.preventDefault(); });
    }

    // ── Width slider + stepper + input ───────────────────────────────────────────
    function setLayoutWidth(w) {
      w = Math.max(280, Math.min(720, Math.round(w / 4) * 4));
      state.layout.width = w; Store.set('layout.width', w);
      const sl=$('dt-sb-width-slider'), vi=$('dt-sb-width-val');
      if(sl) sl.value = w; if(vi) vi.value = w;
      applyLayout();
    }
    const wSlider=$('dt-sb-width-slider'), wVal=$('dt-sb-width-val');
    if(wSlider){ wSlider.value=state.layout.width; wSlider.addEventListener('input',()=>setLayoutWidth(parseInt(wSlider.value))); }
    if(wVal){ wVal.value=state.layout.width; wVal.addEventListener('change',()=>setLayoutWidth(parseInt(wVal.value)||360)); }
    const wdDec = $('dt-sb-width-dec'), wdInc = $('dt-sb-width-inc');
    if(wdDec) wdDec.addEventListener('click',()=>setLayoutWidth(state.layout.width-4));
    if(wdInc) wdInc.addEventListener('click',()=>setLayoutWidth(state.layout.width+4));

    // ── Interface: UI font size / font / reduce motion ───────────────────────────
    function commitInterfaceSettings(patch) {
      Object.assign(state.ui, patch);
      Object.keys(patch).forEach(k => Store.set('ui.' + k, state.ui[k]));
      applyInterfaceSettings();
    }
    const setUiFontScale = v => commitInterfaceSettings({
      fontScale: Math.max(UI_FONT_SCALE_MIN, Math.min(UI_FONT_SCALE_MAX, Math.round((parseInt(v) || 100) / 5) * 5)),
    });
    const uiFsSlider = $('dt-ui-fs-slider'), uiFsVal = $('dt-ui-fs-val');
    if (uiFsSlider) uiFsSlider.addEventListener('input', () => setUiFontScale(uiFsSlider.value));
    if (uiFsVal) uiFsVal.addEventListener('change', () => setUiFontScale(uiFsVal.value)); // parseInt tolerates a trailing "%"
    const uiFsDec = $('dt-ui-fs-dec'), uiFsInc = $('dt-ui-fs-inc');
    if (uiFsDec) uiFsDec.addEventListener('click', () => setUiFontScale(state.ui.fontScale - 5));
    if (uiFsInc) uiFsInc.addEventListener('click', () => setUiFontScale(state.ui.fontScale + 5));
    $$('#dt-ui-font-toggle .dt-side-btn').forEach(btn =>
      btn.addEventListener('click', () => commitInterfaceSettings({ font: btn.dataset.uifont })));
    const uiRm = $('dt-ui-reduce-motion');
    if (uiRm) uiRm.addEventListener('change', () => commitInterfaceSettings({ reduceMotion: uiRm.checked }));
    const uiReset = $('dt-ui-settings-reset');
    if (uiReset) uiReset.addEventListener('click', () => commitInterfaceSettings({ fontScale: 100, font: 'plex', reduceMotion: false }));
    syncInterfaceSettingControls();

    // ── Force Dark engine ────────────────────────────────────────────────────────
    $$('#dt-fd-engine-toggle .dt-side-btn').forEach(btn => btn.addEventListener('click', () => {
      Store.set(FORCE_DARK_ENGINE_KEY, btn.dataset.fdengine);
      applyForceDarkIfEnabled();
      syncForceDarkEngineUI();
    }));
    syncForceDarkEngineUI();

    // ── Appearance mode tabs ─────────────────────────────────────────────────────
    $$('.dt-appearance-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        const prev = state.layout.appearance;
        state.layout.appearance = btn.dataset.sbmode;
        // When switching TO custom, pre-fill with current theme colors
        if (btn.dataset.sbmode === 'custom') {
          const isDark = prev === 'dark' || (prev === 'auto' && window.matchMedia('(prefers-color-scheme:dark)').matches);
          // Remember which base to use so applySidebarTheme picks the right defaults
          state.layout._customBase = isDark ? 'dark' : 'light';
          Store.set('layout.customBase', state.layout._customBase);
          // Never-configured custom mode starts as the style currently on
          // screen (active palette + resolved light/dark). Persist the seeded
          // values — previously they lived only in memory, so custom came back
          // empty after a reload.
          const base = isDark ? sbPalette().dark : sbPalette().light;
          if (!state.layout.customBg) { state.layout.customBg = base.bg; Store.set('layout.customBg', base.bg); }
          if (!state.layout.customSf) { state.layout.customSf = base.sf; Store.set('layout.customSf', base.sf); }
          if (!state.layout.customTx) { state.layout.customTx = base.tx; Store.set('layout.customTx', base.tx); }
          if (!state.layout.customBd) { state.layout.customBd = base.bd; Store.set('layout.customBd', base.bd); }
          syncSbCustomColorInputs();
        }
        Store.set('layout.appearance', state.layout.appearance);
        applySidebarTheme();
      });
    });
    // Sidebar custom color inputs
    function bindSbColor(prefix, stateKey) {
      const picker=$(`dt-sb-${prefix}-picker`), hex=$(`dt-sb-${prefix}-hex`), clear=$(`dt-sb-${prefix}-clear`);
      if(!picker) return;
      picker.addEventListener('input',()=>{ hex.value=picker.value; state.layout[stateKey]=picker.value; Store.setSoon('layout.'+stateKey,picker.value); applySidebarTheme(); });
      hex.addEventListener('change',()=>{ const v=hex.value.trim(); if(/^#[0-9a-f]{3,6}$/i.test(v)){picker.value=v;state.layout[stateKey]=v;Store.set('layout.'+stateKey,v);applySidebarTheme();} });
      clear.addEventListener('click',()=>{ hex.value='';state.layout[stateKey]='';Store.set('layout.'+stateKey,'');applySidebarTheme(); });
    }
    bindSbColor('sbg','customBg'); bindSbColor('ssf','customSf'); bindSbColor('stx','customTx'); bindSbColor('sbd','customBd');
    function syncSbCustomColorInputs() {
      const map = {sbg:'customBg',ssf:'customSf',stx:'customTx',sbd:'customBd'};
      Object.entries(map).forEach(([p,k])=>{ const v=state.layout[k]||''; const h=$(`dt-sb-${p}-hex`),pi=$(`dt-sb-${p}-picker`); if(h)h.value=v; if(pi&&v)pi.value=v; });
    }
    syncSbCustomColorInputs();
    applySidebarTheme(); // set correct initial state

    // Auto mode: listen for system color scheme change
    window.matchMedia('(prefers-color-scheme:dark)').addEventListener('change',()=>{ if(state.layout.appearance==='auto') applySidebarTheme(); });

    // ── Editor theme grid ────────────────────────────────────────────────────────
    // Editor settings commit immediately on change — same behavior as the
    // appearance/layout controls; there is no staging + Apply step anymore.
    function commitEditorSettings(patch) {
      Object.assign(state.editorSettings, patch);
      const KEYS = { theme:'ed.theme', font:'ed.font', fontSize:'ed.fontSize', customBg:'ed.customBg', customText:'ed.customText' };
      Object.keys(patch).forEach(k => Store.set(KEYS[k], state.editorSettings[k]));
      applyEditorTheme();
      updateSbPreview();
    }
    buildThemeGrid('dt-sb-theme-grid', k => {
      const isCustom = k === 'custom';
      const eccDiv = $('dt-sb-editor-custom-colors');
      if(eccDiv) eccDiv.style.display = isCustom ? '' : 'none';
      const patch = { theme: k };
      if(isCustom && !state.editorSettings.customBg) {
        // Pre-fill custom colors from last non-custom theme
        const last = Object.keys(ED_THEMES).filter(x=>x!=='custom').slice(-1)[0];
        const base = ED_THEMES[last] || ED_THEMES.catppuccin;
        patch.customBg = base.bg; patch.customText = base.text;
        syncColorInputsToState('dt-sb-bg', base.bg);
        syncColorInputsToState('dt-sb-text', base.text);
      }
      commitEditorSettings(patch);
    });

    // ── Font list (styled per-font) ──────────────────────────────────────────────
    buildFontList('dt-sb-font-list', fId => commitEditorSettings({ font: fId }));

    // ── Font size slider + stepper + input ───────────────────────────────────────
    function setSizeVal(v) {
      v = Math.max(8, Math.min(24, parseInt(v)||12));
      const sl=$('dt-sb-size-slider'), vi=$('dt-sb-size-val');
      if(sl) sl.value = v; if(vi) vi.value = v;
      commitEditorSettings({ fontSize: v });
    }
    const sSlider=$('dt-sb-size-slider'), sVal=$('dt-sb-size-val');
    if(sSlider){ sSlider.value=state.editorSettings.fontSize; sSlider.addEventListener('input',()=>setSizeVal(sSlider.value)); }
    if(sVal){ sVal.value=state.editorSettings.fontSize; sVal.addEventListener('change',()=>setSizeVal(sVal.value)); }
    const sdDec = $('dt-sb-size-dec'), sdInc = $('dt-sb-size-inc');
    if(sdDec) sdDec.addEventListener('click',()=>setSizeVal(state.editorSettings.fontSize-1));
    if(sdInc) sdInc.addEventListener('click',()=>setSizeVal(state.editorSettings.fontSize+1));

    // ── Editor custom colors ─────────────────────────────────────────────────────
    bindColorInputs('dt-sb-bg',   v => commitEditorSettings({ customBg: v }));
    bindColorInputs('dt-sb-text', v => commitEditorSettings({ customText: v }));
    syncColorInputsToState('dt-sb-bg',   state.editorSettings.customBg);
    syncColorInputsToState('dt-sb-text', state.editorSettings.customText);

    // Show/hide custom editor colors based on current theme selection
    const eccDiv = $('dt-sb-editor-custom-colors');
    if(eccDiv) eccDiv.style.display = state.editorSettings.theme === 'custom' ? '' : 'none';

    // ── Reset (settings apply instantly on change; the Apply button is gone) ────
    const resetBtn = $('dt-sb-settings-reset');
    if(resetBtn) resetBtn.addEventListener('click', () => {
      commitEditorSettings({ theme:'catppuccin', font:'ibm', fontSize:12, customBg:'', customText:'' });
      syncEditorSettingControls();
    });

    buildSbPaletteGrid();
    updateSbPreview();
  }

  function syncEditorSettingControls() {
    const es = state.editorSettings;
    $$('.dt-theme-swatch').forEach(s => s.classList.toggle('active', s.dataset.theme === es.theme));
    $$('#dt-sb-font-list .dt-font-opt').forEach(o => o.classList.toggle('active', o.dataset.font === es.font));
    const sl=$('dt-sb-size-slider'), vi=$('dt-sb-size-val');
    if(sl) sl.value=es.fontSize; if(vi) vi.value=es.fontSize;
    syncColorInputsToState('dt-sb-bg', es.customBg||'');
    syncColorInputsToState('dt-sb-text', es.customText||'');
    const eccDiv = $('dt-sb-editor-custom-colors');
    if(eccDiv) eccDiv.style.display = es.theme === 'custom' ? '' : 'none';
  }

  function updateSbPreview() {
    const es = state.editorSettings;
    const t   = ED_THEMES[es.theme] || ED_THEMES.catppuccin;
    // For a named theme, always use its bg/text. For custom, overlay the custom values.
    const bg  = (es.theme === 'custom' && es.customBg)   ? es.customBg   : t.bg;
    const txt = (es.theme === 'custom' && es.customText) ? es.customText : t.text;
    const f   = (ED_FONTS.find(x => x.id === es.font) || ED_FONTS[0]).css;
    const fs  = es.fontSize;
    // Apply to both the outer wrap (overrides the applyEditorTheme stylesheet) and inner text
    const wrap = $('dt-sb-preview');
    const inn  = $('dt-sb-preview-inner');
    if (wrap) {
      wrap.style.background = bg;
      // Also target the dt-editor-wrap inside so the CSS class rule is overridden
      const edWrap = wrap.querySelector('.dt-editor-wrap');
      if (edWrap) edWrap.style.background = bg;
    }
    if (inn) {
      inn.style.color = txt;
      inn.style.fontFamily = f;
      inn.style.fontSize = fs + 'px';
      inn.style.background = bg;
    }
  }

  // ─── Reusable: build theme grid & font list ───────────────────────────────────
  function buildThemeGrid(containerId, onChange) {
    const grid = $(containerId); if (!grid) return;
    grid.innerHTML = '';
    const allThemes = { ...ED_THEMES, custom: { name:'Custom', bg:'#1e1e2e', text:'#cdd6f4', bdr:'#313145' } };
    Object.entries(allThemes).forEach(([key, t]) => {
      const el = document.createElement('div');
      el.className = 'dt-theme-swatch' + (state.editorSettings.theme===key?' active':'');
      el.dataset.theme = key;
      el.innerHTML = `<div class="dt-swatch-preview" style="background:${t.bg}"><span class="dt-swatch-preview-inner" style="color:${t.text};font-family:'IBM Plex Mono',monospace">{…}</span></div><div class="dt-swatch-name" style="color:${t.text||'inherit'};background:${t.bg}">${t.name}</div>`;
      el.addEventListener('click', () => {
        $$(`#${containerId} .dt-theme-swatch`).forEach(s=>s.classList.remove('active'));
        el.classList.add('active');
        onChange(key);
      });
      grid.appendChild(el);
    });
  }

  // Sidebar palette picker — a chip per palette showing its light/dark halves.
  function buildSbPaletteGrid() {
    const grid = $('dt-sb-palette-grid'); if (!grid) return;
    grid.innerHTML = '';
    Object.entries(SB_PALETTES).forEach(([key, pal]) => {
      const el = document.createElement('button');
      el.className = 'dt-sb-palette' + ((state.layout.sbTheme || 'default') === key ? ' active' : '');
      el.dataset.sbtheme = key;
      el.title = `${pal.name} — adapts to light & dark mode`;
      el.innerHTML = `
        <span class="dt-sb-palette-chip">
          <span class="dt-sb-palette-half" style="background:${pal.light.bg};color:${pal.light.tx};border-right:1px solid ${pal.light.bd}">A</span>
          <span class="dt-sb-palette-half" style="background:${pal.dark.bg};color:${pal.dark.tx}">a</span>
        </span>
        <span class="dt-sb-palette-name">${pal.name}</span>`;
      el.addEventListener('click', () => {
        state.layout.sbTheme = key;
        Store.set('layout.sbTheme', key);
        applySidebarTheme();
      });
      grid.appendChild(el);
    });
  }

  function buildFontList(containerId, onChange) {
    const list = $(containerId); if (!list) return;
    list.innerHTML = '';
    ED_FONTS.forEach(f => {
      const el = document.createElement('div');
      el.className = 'dt-font-opt' + (state.editorSettings.font===f.id?' active':'');
      el.dataset.font = f.id;
      el.innerHTML = `<div class="dt-font-opt-radio"></div><span class="dt-font-opt-name" style="font-family:${f.css}">${f.name}</span><span class="dt-font-opt-preview" style="font-family:${f.css}">const x = 1;</span>`;
      el.addEventListener('click', () => {
        $$(`#${containerId} .dt-font-opt`).forEach(o=>o.classList.remove('active'));
        el.classList.add('active');
        onChange(f.id);
      });
      list.appendChild(el);
    });
  }

  // ─── Reusable: bind color picker + hex input + clear ─────────────────────────
  function bindColorInputs(prefix, onchange) {
    const picker = $(`${prefix}-picker`), hexEl = $(`${prefix}-hex`), clearBtn = $(`${prefix}-clear`);
    picker.addEventListener('input', () => { hexEl.value = picker.value; onchange(picker.value); });
    hexEl.addEventListener('input', () => {
      const v = hexEl.value.trim();
      if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) { picker.value = v; onchange(v); }
    });
    clearBtn.addEventListener('click', () => { hexEl.value = ''; picker.value = '#000000'; onchange(''); });
  }

  function syncColorInputsToState(prefix, value) {
    const hexEl = $(`${prefix}-hex`), picker = $(`${prefix}-picker`);
    if (hexEl) hexEl.value = value || '';
    if (picker && value) picker.value = value;
  }

  // ─── Bind UI ─────────────────────────────────────────────────────────────────
  function bindUI() {
    $('dt-tab').addEventListener('click', toggleSidebar);
    $('dt-close-btn').addEventListener('click', closeSidebar);

    // Global intercept hotkeys — capture phase so they fire even when a page
    // element (or the intercept modal's editor) has focus, and before the host
    // page can swallow the event. Only preventDefault/stopPropagation when a
    // combo actually matches one of ours (see handleGlobalHotkey), so unrelated
    // page shortcuts are left untouched.
    onDoc('keydown', handleGlobalHotkey, true);
    onDoc('keyup', handleGlobalHotkeyUp, true);
    // If focus leaves the page mid-hold (e.g. Alt-Tab), the keyup may never
    // arrive — end the hold defensively so intercept doesn't get stuck on.
    realWindow.addEventListener('blur', endHold);

    // Edit Memory management (Network panel)
    const memClear = $('dt-edit-mem-clear');
    if (memClear) memClear.addEventListener('click', clearEditMemory);
    renderEditMemoryList();

    // Portal tooltip — the tip text is rendered into #dt-tip-portal appended
    // directly to <html>, OUTSIDE #dt-sidebar. The sidebar has a `transform`
    // (translateX for the slide animation), which makes position:fixed resolve
    // against the sidebar's box instead of the viewport — so the old inline
    // tooltip was pushed off-screen whenever the sidebar sat on the right. A
    // portal at document root has no transformed ancestor, so fixed positioning
    // is true viewport-relative and works on either side. Delegated mouseover/
    // mouseout also covers tips added later by plugins.
    let tipPortal = $('dt-tip-portal');
    if (!tipPortal) {
      tipPortal = document.createElement('div');
      tipPortal.id = 'dt-tip-portal';
      rootMount().appendChild(tipPortal);
    }
    function hideTip() { tipPortal.classList.remove('visible'); }
    function showTip(tipEl) {
      const text = tipEl.querySelector('.dt-tip-text');
      if (!text) return;
      tipPortal.innerHTML = text.innerHTML;
      tipPortal.classList.toggle('dt-dark', $('dt-sidebar').classList.contains('dt-dark'));
      // Reveal off-screen first so we can measure the real size before placing it
      tipPortal.style.left = '-9999px';
      tipPortal.style.top = '-9999px';
      tipPortal.classList.add('visible');
      const icon = tipEl.querySelector('.dt-tip-icon') || tipEl;
      const ir = icon.getBoundingClientRect();
      const tw = tipPortal.offsetWidth || 230;
      const th = tipPortal.offsetHeight || 80;
      let left = ir.left;
      let top  = ir.bottom + 8;
      if (left + tw > window.innerWidth - 8) left = window.innerWidth - tw - 8;
      if (left < 8) left = 8;
      if (top + th > window.innerHeight - 8) top = ir.top - th - 8;
      if (top < 8) top = 8;
      tipPortal.style.left = left + 'px';
      tipPortal.style.top  = top + 'px';
    }
    // Scope the hover listeners to our own roots (sidebar + modal overlays)
    // rather than `document`. Every `.dt-tip` lives inside one of these, and
    // mouseover/mouseout otherwise fire for EVERY element the cursor crosses on
    // the host page — pure overhead on a script that loads on every site. Bound
    // to the containers, the handler only runs while the cursor is over our UI.
    ['dt-sidebar','dt-req-overlay','dt-res-overlay','dt-presets-overlay','dt-save-preset-overlay']
      .map(id => $(id)).filter(Boolean).forEach(root => {
        root.addEventListener('mouseover', e => {
          const t = e.target.closest && e.target.closest('.dt-tip');
          if (t) showTip(t);
        });
        root.addEventListener('mouseout', e => {
          const t = e.target.closest && e.target.closest('.dt-tip');
          if (t && (!e.relatedTarget || !t.contains(e.relatedTarget))) hideTip();
        });
      });

    onDoc('click', e => {
      // Fires for every click on the host page. When the sidebar is closed (the
      // overwhelmingly common state) there's nothing to close — bail before doing
      // any DOM lookups or classList/contains checks.
      if (!state.sidebarOpen) return;
      const sb=$('dt-sidebar'), tab=$('dt-tab');
      // Only close sidebar on outside click if no modal is open — matched by
      // class so plugin-created overlays (e.g. Form Autofill's config modal,
      // which isn't part of the static HTML template) count too.
      const anyModalOpen = !!$1('.dt-overlay.visible');
      // Under shadow DOM a click inside our UI retargets `e.target` to the host,
      // so use composedPath()[0] — the true innermost node — for the hit tests.
      const t = (e.composedPath && e.composedPath()[0]) || e.target;
      if (!anyModalOpen && sb && !sb.contains(t) && !tab.contains(t) && !(t.closest && t.closest('#dt-rec-kebab-portal'))) closeSidebar();
    }, true);

    // Nav
    function switchToPanel(panelName) {
      $$('.dt-nav-btn').forEach(b => b.classList.remove('active'));
      $$('.dt-panel').forEach(p => p.classList.remove('active'));
      const btn = $1(`.dt-nav-btn[data-panel="${panelName}"]`);
      // The nav scrolls horizontally (6+ tabs overflow narrow sidebars) — keep
      // the selected tab in view.
      if (btn) { btn.classList.add('active'); btn.scrollIntoView && btn.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
      const panel = $('dt-panel-' + panelName);
      if (panel) panel.classList.add('active');
      const gearBtn = $('dt-settings-btn');
      if (gearBtn) gearBtn.classList.toggle('active', panelName === 'settings');
    }
    $$('.dt-nav-btn').forEach(btn => btn.addEventListener('click', () => switchToPanel(btn.dataset.panel)));
    // The nav overflows horizontally once plugins add their tabs, but a mouse
    // wheel over it only jiggled the strip vertically (see the .dt-nav
    // overflow-y note in the CSS) — translate vertical wheel motion into a
    // horizontal slide. Trackpad horizontal pans (deltaX) keep native behavior.
    const navStrip = $1('.dt-nav');
    if (navStrip) navStrip.addEventListener('wheel', e => {
      if (navStrip.scrollWidth <= navStrip.clientWidth) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      navStrip.scrollLeft += e.deltaY;
    }, { passive: false });
    const settingsBtn = $('dt-settings-btn');
    if (settingsBtn) settingsBtn.addEventListener('click', () => switchToPanel('settings'));
    // Force Dark sun/moon toggle (header) — per-site, reflects current origin.
    const forceDarkBtn = $('dt-force-dark-btn');
    if (forceDarkBtn) {
      updateForceDarkBtn();
      forceDarkBtn.addEventListener('click', () => setForceDark(!isForceDarkOn()));
    }
    // The About panel has no nav button — previously it was dead, unreachable
    // markup. The header icon/title now opens it.
    const headIcon = $1('#dt-sidebar .dt-head-icon');
    const headTitle = $1('#dt-sidebar .dt-head-title');
    [headIcon, headTitle].forEach(el => {
      if (!el) return;
      el.style.cursor = 'pointer';
      el.title = 'About DevTools Sidebar';
      el.addEventListener('click', () => switchToPanel('about'));
    });

    // ── Network filters: a Global block ('net') that writes to BOTH req & res,
    // plus independent 'req' and 'res' blocks. state.req.* / state.res.* have
    // always been stored separately; 'net' is a UI convenience that mirrors into
    // both. shouldIntercept() already reads each namespace's own values, so the
    // request and response interceptors can now use different method sets and
    // regexes. See buildFilterBlock() in Devtools_html.js.
    ['net', 'req', 'res'].forEach(bindFilterNs);
    $$('.dt-disclosure-hd').forEach(hd =>
      hd.addEventListener('click', () => hd.closest('.dt-disclosure').classList.toggle('open')));
    ['net', 'req', 'res'].forEach(applyFilterToUI);
    updateFilterHints();

    // ── Request interceptor enable/persist ────────────────────────────────────
    $('dt-req-enabled').addEventListener('change', e => {
      state.req.enabled = e.target.checked;
      if (state.req.persist) Store.set('req.enabled', state.req.enabled);
      syncNetworkPanel();
    });
    $('dt-req-persist').addEventListener('change', e => {
      state.req.persist = e.target.checked;
      Store.set('req.persist', state.req.persist);
      if (state.req.persist) Store.set('req.enabled', state.req.enabled);
      syncNetworkPanel();
    });

    // ── Server Action mock mode toggle (request modal) ────────────────────────
    $$('#dt-req-action-mode .dt-side-btn').forEach(btn => btn.addEventListener('click', () => setServerActionMode(btn.dataset.actmode)));

    // ── Mock failure response (drives the request modal's "Mock Fail") ────────
    const mockStatusIn = $('dt-req-mock-status');
    if (mockStatusIn) mockStatusIn.addEventListener('input', e => {
      const n = parseInt(e.target.value, 10);
      state.req.mockStatus = (n >= 200 && n <= 599) ? n : 500;
      Store.setSoon('req.mockStatus', state.req.mockStatus);
      updateMockFailureHint();
    });
    const mockBodyIn = $('dt-req-mock-body');
    if (mockBodyIn) mockBodyIn.addEventListener('input', e => {
      state.req.mockBody = e.target.value;
      Store.setSoon('req.mockBody', state.req.mockBody);
      updateMockFailureHint();
    });
    const mockCodeIn = $('dt-req-mock-code');
    if (mockCodeIn) mockCodeIn.addEventListener('input', e => {
      state.req.mockCode = e.target.value;
      Store.setSoon('req.mockCode', state.req.mockCode);
    });
    const mockMessageIn = $('dt-req-mock-message');
    if (mockMessageIn) mockMessageIn.addEventListener('input', e => {
      state.req.mockMessage = e.target.value;
      Store.setSoon('req.mockMessage', state.req.mockMessage);
    });
    // Hard/soft mode toggle (mirrors the Server Action mode toggle above).
    $$('#dt-req-fail-mode .dt-side-btn').forEach(btn => btn.addEventListener('click', () => setMockFailMode(btn.dataset.failmode)));

    // ── Response interceptor enable/persist ───────────────────────────────────
    $('dt-res-enabled').addEventListener('change', e => {
      state.res.enabled = e.target.checked;
      if (state.res.persist) Store.set('res.enabled', state.res.enabled);
      syncNetworkPanel();
    });
    $('dt-res-persist').addEventListener('change', e => {
      state.res.persist = e.target.checked;
      Store.set('res.persist', state.res.persist);
      if (state.res.persist) Store.set('res.enabled', state.res.enabled);
      syncNetworkPanel();
    });

    // Headers toggles (modal)
    ['req', 'res'].forEach(ns => {
      $(`dt-${ns}-htoggle`).addEventListener('click', () => {
        $(`dt-${ns}-htoggle`).classList.toggle('open');
        $(`dt-${ns}-hbody`).classList.toggle('open');
      });
    });

    // Editor bindings
    $('dt-req-add-param').addEventListener('click', () => { addParamRow('dt-req-params-list','',''); pruneParamSuggestions('dt-req-params-list'); });
    // Catches a manually-typed key that duplicates a pending suggestion, on
    // either list (a real row's key field) or editor (body JSON) edits.
    $('dt-req-params-list').addEventListener('input', e => { if (e.target.dataset.role === 'key') pruneParamSuggestions('dt-req-params-list'); });
    $('dt-req-ed').addEventListener('input', () => renderBodySuggestions(state._lastReqDocSuggestions ? state._lastReqDocSuggestions.body : null));
    // Re-evaluate applicable Edit Memory suggestions as the body is edited (its
    // shape can change what matches). Debounced lightly so typing stays smooth.
    let _reqSugT, _resSugT;
    $('dt-req-ed').addEventListener('input', () => { clearTimeout(_reqSugT); _reqSugT=setTimeout(()=>renderEditSuggestions('req'), 250); });
    $('dt-res-ed').addEventListener('input', () => { clearTimeout(_resSugT); _resSugT=setTimeout(()=>{renderEditSuggestions('res');autoSizeResEditor();}, 250); });
    bindEditor('dt-req-ed','reqSearch');
    bindEditor('dt-res-ed','resSearch');
    $('dt-req-modal').addEventListener('keydown', e => { if((e.ctrlKey||e.metaKey)&&e.key==='f'){e.preventDefault();openSearch('dt-req-ed');} });
    $('dt-res-modal').addEventListener('keydown', e => { if((e.ctrlKey||e.metaKey)&&e.key==='f'){e.preventDefault();openSearch('dt-res-ed');} });
    bindModalResize('dt-req-modal');
    bindModalResize('dt-res-modal');

    // Response mode tabs
    $$('.dt-res-tab').forEach(tab => tab.addEventListener('click', () => {
      $$('.dt-res-tab').forEach(t=>t.classList.remove('active'));
      tab.classList.add('active');
      const mode = tab.dataset.restab;
      $('dt-res-manual').style.display = mode==='manual' ? 'flex' : 'none';
      $('dt-res-gui').style.display    = mode==='gui'    ? 'flex' : 'none';
      $('dt-res-code').style.display   = mode==='code'   ? 'flex' : 'none';
      if (mode==='gui' && state.currentRes) buildResTree(state.currentRes.body);
      if (mode==='code') updateTransformPreview();
    }));

    // GUI path actions
    $('dt-res-extract-btn').addEventListener('click', () => {
      const path = $('dt-res-path-display').textContent;
      if (!path || path==='—') return;
      try {
        const val = getByPath(JSON.parse(state.currentRes?.body||'{}'), path);
        $('dt-res-ed').value = typeof val==='string' ? val : JSON.stringify(val, null, 2);
        updateBadge('dt-res-ed');
        switchResTab('manual');
      } catch(e) { console.warn('DevTools: extract failed', e); }
    });
    $('dt-res-wrap-btn').addEventListener('click', () => {
      const ki = $('dt-res-wrap-key');
      if (ki.style.display==='none') { ki.style.display='block'; ki.focus(); return; }
      const key = ki.value.trim(); if (!key) return;
      try {
        const data = JSON.parse(state.currentRes?.body||'{}');
        const path = $('dt-res-path-display').textContent;
        const val  = path==='—' ? data : getByPath(data, path);
        $('dt-res-ed').value = JSON.stringify({ [key]: val }, null, 2);
        updateBadge('dt-res-ed');
        ki.style.display='none'; ki.value='';
        switchResTab('manual');
      } catch(e) { console.warn('DevTools: wrap failed', e); }
    });

    // JS Transform
    $('dt-res-run-btn').addEventListener('click', () => {
      const errEl = $('dt-res-transform-err');
      try {
        const raw  = state.currentRes?.body || '{}';
        let data; try { data = JSON.parse(raw); } catch { data = raw; }
        const meta = { url: state.currentRes?.url, method: state.currentRes?.method, status: state.currentRes?.status };
        // eslint-disable-next-line no-new-func
        const result = new Function('data','res', $('dt-res-code-editor').value)(data, meta);
        $('dt-res-ed').value = typeof result==='string' ? result : JSON.stringify(result, null, 2);
        updateBadge('dt-res-ed');
        errEl.textContent = ''; errEl.className='dt-transform-err';
        updateTransformPreview();
        switchResTab('manual');
      } catch(e) {
        errEl.textContent = e.message; errEl.className='dt-transform-err show';
      }
    });

    // Presets management
    $('dt-res-presets-btn').addEventListener('click', () => { openPresetsModal(); });
    $('dt-presets-close').addEventListener('click', () => { closePresetsModal(); });
    $('dt-res-save-preset').addEventListener('click', () => { savePresetDialog(); });
    $('dt-presets-overlay').addEventListener('click', e => { if(e.target.id==='dt-presets-overlay') closePresetsModal(); });
    // Mock Fail picker (secondary modal)
    $('dt-mockpick-close').addEventListener('click', () => closeMockPicker());
    $('dt-mockpick-add').addEventListener('click', () => openMockPickAdd());
    $('dt-mockpick-overlay').addEventListener('click', e => { if(e.target.id==='dt-mockpick-overlay') closeMockPicker(); });
    $('dt-mockpick-delsel').addEventListener('click', () => {
      if (!_mockPick) return;
      const { req, selected } = _mockPick;
      collectMockCandidates(req.url, req.method).forEach(c => {
        const rid = c.ref.kind + ':' + (c.ref.id || c.ref.ts || c.ref.groupId || '');
        if (selected.has(rid)) deleteMockCandidate(req.url, req.method, c.ref);
      });
      selected.clear();
      renderMockPicker();
    });
    // Preset editor sub-view (rename / edit URL patterns of an existing preset)
    $('dt-pe-cancel').addEventListener('click', () => closePresetEditor());
    $('dt-pe-save').addEventListener('click', () => commitPresetEditor());

    // Mini save preset overlay
    $('dt-spe-cancel').addEventListener('click', () => closeSavePresetOverlay());
    $('dt-spe-save').addEventListener('click', () => commitSavePreset());
    $('dt-spe-add-pattern').addEventListener('click', () => addSavePatternRow(''));
    $('dt-save-preset-overlay').addEventListener('click', e => { if(e.target.id==='dt-save-preset-overlay') closeSavePresetOverlay(); });

    // Auto-transform toggle
    const atToggle = $('dt-res-auto-transform');
    if (atToggle) {
      atToggle.checked = state.res.autoTransform;
      atToggle.addEventListener('change', e => {
        state.res.autoTransform = e.target.checked;
        Store.set('res.autoTransform', state.res.autoTransform);
        syncAutoTransformUI();
      });
    }

    // Show preview on code editor changes
    $('dt-res-code-editor').addEventListener('input', () => updateTransformPreview());
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────────
  function switchResTab(mode) {
    $$('.dt-res-tab').forEach(t=>t.classList.remove('active'));
    $1(`.dt-res-tab[data-restab="${mode}"]`).classList.add('active');
    $('dt-res-manual').style.display=mode==='manual'?'flex':'none';
    $('dt-res-gui').style.display=mode==='gui'?'flex':'none';
    $('dt-res-code').style.display=mode==='code'?'flex':'none';
  }

  function bindEditor(id, searchKey) {
    $(id).addEventListener('input', () => onEditorChange(id, searchKey));
    $(id).addEventListener('scroll', () => syncOvScroll(id));
    $(`${id}-fmt`).addEventListener('click', () => { try { $(id).value=JSON.stringify(JSON.parse($(id).value),null,2); onEditorChange(id,searchKey); } catch {} });
    $(`${id}-min`).addEventListener('click', () => { try { $(id).value=JSON.stringify(JSON.parse($(id).value)); onEditorChange(id,searchKey); } catch {} });
    $(`${id}-stoggle`).addEventListener('click', () => toggleSearch(id));
    $(`${id}-sinput`).addEventListener('input', e => runSearch(id, searchKey, e.target.value));
    $(`${id}-sinput`).addEventListener('keydown', e => {
      if(e.key==='Enter'){e.shiftKey?searchPrev(id,searchKey):searchNext(id,searchKey);}
      if(e.key==='Escape') closeSearch(id,searchKey);
    });
    $(`${id}-sprev`).addEventListener('click', () => searchPrev(id,searchKey));
    $(`${id}-snext`).addEventListener('click', () => searchNext(id,searchKey));
    $(`${id}-sclose`).addEventListener('click', () => closeSearch(id,searchKey));

    // Feature 3: Line wrap toggle — drives CodeMirror's lineWrapping when CM is
    // mounted, else falls back to toggling the textarea's white-space.
    const wrapBtn = $(`${id}-wrap-toggle`);
    if (wrapBtn) {
      let wrapOn = false;
      wrapBtn.addEventListener('click', () => {
        wrapOn = !wrapOn;
        wrapBtn.classList.toggle('active', wrapOn);
        const cm = cmEditors[id];
        if (cm) { cm.setOption('lineWrapping', wrapOn); return; }
        const ed = $(id), ov = $(`${id}-hl`);
        if (wrapOn) {
          ed.style.whiteSpace = 'pre-wrap';
          ed.style.overflowX = 'hidden';
          if (ov) { ov.style.whiteSpace = 'pre-wrap'; ov.style.overflowX = 'hidden'; }
        } else {
          ed.style.whiteSpace = 'pre';
          ed.style.overflowX = '';
          if (ov) { ov.style.whiteSpace = 'pre'; ov.style.overflowX = ''; }
        }
      });
    }

    // Fold all / Unfold all — drive the CodeMirror fold gutter (see mountCodeEditor).
    const foldAllBtn = $(`${id}-fold-all`), unfoldAllBtn = $(`${id}-unfold-all`);
    if (foldAllBtn) foldAllBtn.addEventListener('click', () => cmFoldAll(id, true));
    if (unfoldAllBtn) unfoldAllBtn.addEventListener('click', () => cmFoldAll(id, false));

    // Feature 4: Vertical resize handle — remembered per-editor across reloads
    const resizeHandle = $(`${id}-resize`);
    const edWrap = $(`${id}-wrap`);
    if (resizeHandle && edWrap) {
      const heightKey = `ed.height.${id}`;
      const savedHeight = Store.get(heightKey, null);
      if (savedHeight) { edWrap.style.height = savedHeight + 'px'; edWrap.style.flex = 'none'; }

      // Move/up listeners live only for the duration of a drag. bindEditor runs
      // once per editor, so the old always-on handlers meant a permanent
      // document `mousemove` listener for every editor on every page.
      let startY = 0, startH = 0;
      const onMove = e => {
        const newH = Math.max(120, startH + (e.clientY - startY));
        edWrap.style.height = newH + 'px';
        edWrap.style.flex = 'none';
        const cm = cmEditors[id]; if (cm) cm.setSize(null, '100%');
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        document.body.style.userSelect = '';
        document.body.style.cursor = '';
        Store.set(heightKey, edWrap.offsetHeight);
        const cm = cmEditors[id]; if (cm) cm.refresh();
      };
      resizeHandle.addEventListener('mousedown', e => {
        startY = e.clientY;
        startH = edWrap.offsetHeight;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'ns-resize';
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        e.preventDefault();
      });
    }

    // Mount CodeMirror last, after the bar/search/wrap/resize handlers are wired
    // (they read cmEditors[id] at event time). Falls back to the textarea if the
    // library didn't load.
    mountCodeEditor(id);
  }

  // Modal size (the native CSS `resize:both` drag handle in its bottom-right
  // corner) is remembered per-modal across reloads, the same way the editor's
  // own resize handle is above.
  function bindModalResize(modalId) {
    const modal = $(modalId);
    if (!modal) return;
    const sizeKey = `ed.modalSize.${modalId}`;
    const saved = Store.get(sizeKey, null);
    if (saved && saved.w && saved.h) {
      modal.style.width = saved.w + 'px';
      modal.style.height = saved.h + 'px';
    }
    let saveTimer = null;
    new ResizeObserver(entries => {
      const { width, height } = entries[0].contentRect;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        Store.set(sizeKey, { w: Math.round(width), h: Math.round(height) });
      }, 300);
    }).observe(modal);
  }

  function toggleSidebar() {
    state.sidebarOpen = !state.sidebarOpen;
    $('dt-sidebar').classList.toggle('open', state.sidebarOpen);
    $('dt-tab').classList.toggle('active', state.sidebarOpen);
    applyLayout(true);
  }
  function closeSidebar() {
    state.sidebarOpen = false;
    $('dt-sidebar').classList.remove('open');
    $('dt-tab').classList.remove('active');
    applyLayout(true);
  }

  // ── Network filter helpers (global 'net' + independent 'req'/'res') ─────────
  function setRegexDot(dot, val) {
    if (!dot) return;
    if (!val) { dot.className = 'dt-regex-dot'; return; }
    // Keep the raw value even while invalid: empty means "match ALL", so a
    // half-typed regex must NOT fall back to matching everything. The dot shows
    // validity; shouldIntercept()'s try/catch matches nothing until it parses.
    try { new RegExp(val); dot.className = 'dt-regex-dot valid'; }
    catch { dot.className = 'dt-regex-dot invalid'; }
  }
  // For the global block: a value is shown only when req & res agree on it.
  function netMethodOn(m) { return state.req.methods.includes(m) && state.res.methods.includes(m); }
  function netMode()  { return state.req.mode === state.res.mode ? state.req.mode : 'auto'; }
  function netRegex() { return state.req.urlRegex === state.res.urlRegex ? state.req.urlRegex : ''; }

  function applyFilterToUI(ns) {
    const isNet = ns === 'net';
    const s = isNet ? null : state[ns];
    ALL_METHODS.forEach(m => {
      const el = $(`dt-${ns}-m-${m}`);
      if (el) el.checked = isNet ? netMethodOn(m) : s.methods.includes(m);
    });
    const mode = isNet ? netMode() : s.mode;
    $$(`.dt-mode-btn[data-ns="${ns}"]`).forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
    const chip = $(`dt-${ns}-chip`); if (chip) chip.textContent = mode === 'auto' ? 'Auto' : 'Regex';
    const rw = $(`dt-${ns}-rwrap`); if (rw) rw.classList.toggle('visible', mode === 'manual');
    const ri = $(`dt-${ns}-regex`);
    if (ri) {
      const rx = isNet ? netRegex() : s.urlRegex;
      // Don't stomp the caret if the user is actively typing in this field.
      // Focus inside a shadow tree surfaces on the shadow root, not document.
      if (dtRoot.activeElement !== ri) ri.value = rx;
      setRegexDot($(`dt-${ns}-rdot`), ri.value);
    }
  }

  function bindFilterNs(ns) {
    ALL_METHODS.forEach(m => {
      const el = $(`dt-${ns}-m-${m}`);
      if (!el) return;
      el.addEventListener('change', () => {
        const selected = ALL_METHODS.filter(x => $(`dt-${ns}-m-${x}`).checked);
        if (ns === 'net') {
          state.req.methods = selected.slice(); state.res.methods = selected.slice();
          Store.set('req.methods', state.req.methods); Store.set('res.methods', state.res.methods);
        } else {
          state[ns].methods = selected; Store.set(`${ns}.methods`, selected);
        }
        refreshFilters();
      });
    });
    $$(`.dt-mode-btn[data-ns="${ns}"]`).forEach(btn => btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      if (ns === 'net') {
        state.req.mode = mode; state.res.mode = mode;
        Store.set('req.mode', mode); Store.set('res.mode', mode);
      } else {
        state[ns].mode = mode; Store.set(`${ns}.mode`, mode);
      }
      refreshFilters();
    }));
    const ri = $(`dt-${ns}-regex`);
    if (ri) ri.addEventListener('input', e => {
      const val = e.target.value.trim();
      setRegexDot($(`dt-${ns}-rdot`), val);
      if (ns === 'net') {
        state.req.urlRegex = val; state.res.urlRegex = val;
        Store.setSoon('req.urlRegex', val); Store.setSoon('res.urlRegex', val);
      } else {
        state[ns].urlRegex = val; Store.setSoon(`${ns}.urlRegex`, val);
      }
      // Update sibling blocks without touching this field's caret.
      applyFilterToUI('net'); applyFilterToUI('req'); applyFilterToUI('res');
      updateFilterHints();
    });
  }

  function filterSummary(ns) {
    const s = state[ns];
    const methods = s.methods.length === ALL_METHODS.length ? 'All methods'
      : (s.methods.length ? s.methods.join(' ') : 'No methods');
    const url = s.mode === 'manual' ? (s.urlRegex ? `/${s.urlRegex}/` : 'regex: —') : 'all URLs';
    return `${methods} · ${url}`;
  }
  function updateFilterHints() {
    const rh = $('dt-req-filter-hint'); if (rh) rh.textContent = filterSummary('req');
    const sh = $('dt-res-filter-hint'); if (sh) sh.textContent = filterSummary('res');
  }
  function refreshFilters() {
    ['net', 'req', 'res'].forEach(applyFilterToUI);
    updateFilterHints();
  }

  function syncNetworkPanel() {
    refreshFilters();
    // Req
    const re=$('dt-req-enabled'); if(re) re.checked=state.req.enabled;
    const rp=$('dt-req-persist'); if(rp) rp.checked=state.req.persist;
    const reqPersistRow=$('dt-req-persist-row');
    if(reqPersistRow) reqPersistRow.classList.toggle('dt-row-disabled', !state.req.enabled);
    // Mock failure config — don't stomp the caret while the user is typing here
    // (this also runs on cross-tab sync); same guard as the regex fields.
    const ms=$('dt-req-mock-status'); if(ms && dtRoot.activeElement!==ms) ms.value=state.req.mockStatus;
    const mb=$('dt-req-mock-body'); if(mb && dtRoot.activeElement!==mb) mb.value=state.req.mockBody||'';
    const mc=$('dt-req-mock-code'); if(mc && dtRoot.activeElement!==mc) mc.value=state.req.mockCode||'';
    const mm=$('dt-req-mock-message'); if(mm && dtRoot.activeElement!==mm) mm.value=state.req.mockMessage||'';
    const soft=state.req.mockFailMode==='soft';
    $$('#dt-req-fail-mode .dt-side-btn').forEach(b=>b.classList.toggle('active', b.dataset.failmode===(soft?'soft':'hard')));
    const msRow=$('dt-req-mock-status-row'); if(msRow) msRow.classList.toggle('dt-row-disabled', soft);
    renderMockHistory();
    updateMockFailureHint();
    updateQueueUI('req');
    const se=$('dt-res-enabled'); if(se) se.checked=state.res.enabled;
    const sp=$('dt-res-persist'); if(sp) sp.checked=state.res.persist;
    const resPersistRow=$('dt-res-persist-row');
    if(resPersistRow) resPersistRow.classList.toggle('dt-row-disabled', !state.res.enabled);
    updateQueueUI('res');
  }

  function updateQueueUI(ns) {
    const arr=ns==='req'?state.pendingReqs:state.pendingRes, n=arr.length;
    const dot=$(`dt-${ns}-qdot`), txt=$(`dt-${ns}-qtext`);
    if(!dot||!txt) return;
    dot.className=n>0?'dt-queue-dot active':'dt-queue-dot';
    txt.innerHTML=n>0?`<strong>${n}</strong> ${ns==='res'?'response':'request'}${n!==1?'s':''} waiting`:`No ${ns==='res'?'responses':'requests'} waiting`;
    updateModalCounts();
  }

  // ─── Editor helpers ───────────────────────────────────────────────────────────
  // jump=false here: re-running search on every keystroke keeps highlights/count
  // accurate as matches shift, but must NOT move the caret away from wherever
  // the user is actually typing (that's a content edit, not a search action).
  // Search visibility is the single source of truth: only re-highlight while
  // the Find bar is open, so a stale term can never keep "searching" (marks /
  // live re-highlight) under a hidden bar.
  function isSearchOpen(id) { const b=$(`${id}-sbar`); return !!b && !b.classList.contains('hidden'); }
  function onEditorChange(id, sk) { updateBadge(id); if(isSearchOpen(id) && state[sk].term) runSearch(id,sk,state[sk].term,false); else renderHL(id,sk,''); }
  function updateBadge(id) {
    const el=$(`${id}-badge`); if(!el) return;
    const val=$(id).value;
    if(!val.trim()){el.textContent='—';el.className='dt-json-badge';return;}
    try{JSON.parse(val);el.textContent='✓ valid json';el.className='dt-json-badge valid';}
    catch{el.textContent='✗ invalid json';el.className='dt-json-badge invalid';}
  }
  function syncOvScroll(id) { const ed=$(id),ov=$(`${id}-hl`); if(ov&&ed){ov.scrollTop=ed.scrollTop;ov.scrollLeft=ed.scrollLeft;} }

  // ─── Search ───────────────────────────────────────────────────────────────────
  function openSearch(id) { $(`${id}-sbar`).classList.remove('hidden'); $(`${id}-stoggle`).classList.add('active'); const inp=$(`${id}-sinput`);inp.focus();inp.select(); }
  function closeSearch(id,sk) { $(`${id}-sbar`).classList.add('hidden'); $(`${id}-stoggle`).classList.remove('active'); if(cmEditors[id])cmClearMarks(sk); state[sk]={term:'',matchIndex:0,matches:[]}; const si=$(`${id}-sinput`); if(si)si.value=''; if(!cmEditors[id])renderHL(id,sk,''); const c=$(`${id}-scount`);if(c){c.textContent='—';c.className='dt-search-count';} }
  function toggleSearch(id) { const bar=$(`${id}-sbar`); const sk=id.startsWith('dt-req')?'reqSearch':'resSearch'; bar.classList.contains('hidden')?openSearch(id):closeSearch(id,sk); }
  // Realign search state to the bar's visibility when a modal (re)opens for new
  // content: hidden bar ⇒ no active search; open bar ⇒ re-run against the new
  // text. Prevents the bar/search-state desync across modal open and queue nav.
  function syncEditorSearch(id, sk) {
    if (isSearchOpen(id)) { const term = ($(`${id}-sinput`)||{}).value || ''; state[sk].term = term; runSearch(id, sk, term, false); }
    else { if (cmEditors[id]) cmClearMarks(sk); state[sk] = { term:'', matchIndex:0, matches:[] }; renderHL(id, sk, ''); const c=$(`${id}-scount`); if(c){c.textContent='—';c.className='dt-search-count';} }
  }
  function runSearch(id,sk,term,jump) { if(jump===undefined)jump=true; if(cmEditors[id]){cmRunSearch(id,sk,term,jump);return;} state[sk].term=term;state[sk].matches=[];state[sk].matchIndex=0; if(!term){renderHL(id,sk,'');updateSCount(id,sk);return;} const text=$(id).value,lower=text.toLowerCase(),q=term.toLowerCase();let pos=0;while((pos=lower.indexOf(q,pos))!==-1){state[sk].matches.push(pos);pos+=q.length;} renderHL(id,sk,term);updateSCount(id,sk);if(jump)scrollToMatch(id,sk); }
  function renderHL(id,sk,term) { if(cmEditors[id]){if(!term)cmClearMarks(sk);return;} const ov=$(`${id}-hl`),ed=$(id);if(!ov||!ed)return; if(!term||!state[sk].matches.length){ov.innerHTML=escHtml(ed.value);return;} const text=ed.value,q=term.toLowerCase(),ql=q.length;let res='',cur=0;state[sk].matches.forEach((pos,i)=>{res+=escHtml(text.slice(cur,pos));res+=`<mark class="${i===state[sk].matchIndex?'current':''}">${escHtml(text.slice(pos,pos+ql))}</mark>`;cur=pos+ql;});res+=escHtml(text.slice(cur));ov.innerHTML=res;syncOvScroll(id); }
  function searchNext(id,sk) { if(!state[sk].matches.length)return;state[sk].matchIndex=(state[sk].matchIndex+1)%state[sk].matches.length; if(cmEditors[id]){updateSCount(id,sk);cmScrollToMatch(id,sk);return;} renderHL(id,sk,state[sk].term);updateSCount(id,sk);scrollToMatch(id,sk); }
  function searchPrev(id,sk) { if(!state[sk].matches.length)return;state[sk].matchIndex=(state[sk].matchIndex-1+state[sk].matches.length)%state[sk].matches.length; if(cmEditors[id]){updateSCount(id,sk);cmScrollToMatch(id,sk);return;} renderHL(id,sk,state[sk].term);updateSCount(id,sk);scrollToMatch(id,sk); }
  function updateSCount(id,sk) { const c=$(`${id}-scount`);if(!c)return;const n=state[sk].matches.length;if(!state[sk].term||n===0){c.textContent=n===0&&state[sk].term?'0 results':'—';c.className='dt-search-count';}else{c.textContent=`${state[sk].matchIndex+1}/${n}`;c.className='dt-search-count found';} }
  function scrollToMatch(id,sk) { const ed=$(id);if(!ed||!state[sk].matches.length)return;const pos=state[sk].matches[state[sk].matchIndex];const lh=parseFloat(getComputedStyle(ed).lineHeight)||20;const lines=ed.value.slice(0,pos).split('\n').length-1;ed.scrollTop=Math.max(0,lines*lh-ed.clientHeight/2);ed.setSelectionRange(pos,pos+state[sk].term.length);syncOvScroll(id); }

  // ─── CodeMirror (inline JSON folding for the req/res body editors) ────────────
  // The two body editors mount a CodeMirror instance (loaded via @require) for
  // gutter line-folding of any {} / [] block, matching brackets and JSON syntax
  // colouring — the jsonformatter.org-style edit experience. The original
  // <textarea> stays in the DOM (hidden) as the value carrier: its `.value` is
  // proxied to CodeMirror so every existing `$(id).value` read/write (queue
  // resolve, Format/Minify, Revert, badge, suggestions) keeps working untouched.
  // If CodeMirror failed to load, the editors fall back to the plain textarea.
  const cmEditors = {};
  function getCM() {
    if (typeof CodeMirror !== 'undefined' && CodeMirror) return CodeMirror;
    try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow.CodeMirror) return unsafeWindow.CodeMirror; } catch {}
    return (realWindow && realWindow.CodeMirror) || null;
  }
  function mountCodeEditor(id) {
    const CM = getCM(), ta = $(id), outer = $(`${id}-outer`);
    if (!CM || !ta || !outer || cmEditors[id]) return;
    let cm;
    try {
      cm = CM(outer, {
        value: ta.value || '',
        mode: { name:'javascript', json:true },
        lineNumbers: true,
        foldGutter: true,
        gutters: ['CodeMirror-linenumbers', 'CodeMirror-foldgutter'],
        matchBrackets: true,
        lineWrapping: false,
        tabSize: 2, indentUnit: 2,
        viewportMargin: 30,
        // brace-fold handles {}/[]; fall back to CM's auto range-finder if the
        // addon shape differs across builds.
        foldOptions: { rangeFinder: (CM.fold && CM.fold.brace) || undefined, widget: '…' },
      });
    } catch (e) { console.warn('[DevTools] CodeMirror init failed — using plain textarea:', e); return; }
    cmEditors[id] = cm;
    ta.style.display = 'none';
    const ov = $(`${id}-hl`); if (ov) ov.style.display = 'none';
    // Proxy the (hidden) textarea's value to CodeMirror so all existing call
    // sites keep reading/writing `$(id).value` with no changes.
    try {
      Object.defineProperty(ta, 'value', {
        configurable: true,
        get() { return cm.getValue(); },
        set(v) { const s = v == null ? '' : String(v); if (s !== cm.getValue()) cm.setValue(s); },
      });
    } catch (e) { console.warn('[DevTools] editor value proxy failed:', e); }
    // Mirror CM edits as a native `input` event on the textarea, so the badge,
    // edit-suggestions and live search fire exactly as they did before.
    cm.on('change', () => { try { ta.dispatchEvent(new Event('input', { bubbles: true })); } catch {} });
    cm.setOption('extraKeys', { 'Ctrl-F': () => openSearch(id), 'Cmd-F': () => openSearch(id) });
  }
  function refreshCM(id) { const cm = cmEditors[id]; if (cm) requestAnimationFrame(() => { try { cm.refresh(); } catch {} }); }
  // Grow the response body editor to fit its content (with a floor and a
  // viewport-relative cap, beyond which it scrolls) instead of the fixed small
  // box that needed manual resizing. Only the response manual editor — its
  // section doesn't flex-fill the modal the way the request editor does.
  function autoSizeResEditor() {
    const wrap = $('dt-res-ed-wrap'), outer = $('dt-res-ed-outer'), ta = $('dt-res-ed'), cm = cmEditors['dt-res-ed'];
    let vh = 600; try { vh = (dtRoot && dtRoot.ownerDocument.defaultView || window).innerHeight || 600; } catch {}
    const maxH = Math.max(220, Math.round(vh * 0.55)), minH = 160;
    requestAnimationFrame(() => {
      try {
        // Size the editor AREA (the -outer box) only, and let the wrap grow to
        // its content. The toolbar (Format/Minify/Find) and the Find bar are
        // siblings BELOW the editor inside the overflow:hidden wrap — sizing the
        // wrap itself to the editor height (as before) clipped them, which hid
        // the Find bar while its search stayed active.
        if (wrap) { wrap.style.flex = 'none'; wrap.style.height = 'auto'; }
        if (cm) {
          const lineH = cm.defaultTextHeight() || 18;
          const h = Math.min(maxH, Math.max(minH, cm.lineCount() * lineH + 26));
          if (outer) { outer.style.flex = 'none'; outer.style.height = h + 'px'; }
          cm.setSize(null, h); cm.refresh();
        } else if (ta) {
          if (outer) { outer.style.flex = 'none'; outer.style.height = 'auto'; }
          ta.style.height = 'auto';
          ta.style.height = Math.min(maxH, Math.max(minH, ta.scrollHeight + 8)) + 'px';
        }
      } catch {}
    });
  }
  function cmFoldAll(id, fold) {
    const cm = cmEditors[id], CM = getCM();
    if (!cm || !CM) return;
    cm.operation(() => {
      for (let i = cm.firstLine(); i <= cm.lastLine(); i++) {
        try { cm.foldCode(CM.Pos(i, 0), null, fold ? 'fold' : 'unfold'); } catch {}
      }
    });
  }
  // CodeMirror-backed search (used instead of the textarea overlay when CM is on).
  function cmClearMarks(sk) { (state[sk]._marks || []).forEach(m => { try { m.clear(); } catch {} }); state[sk]._marks = []; }
  function cmRunSearch(id, sk, term, jump) {
    const cm = cmEditors[id], CM = getCM();
    cmClearMarks(sk);
    state[sk].term = term || ''; state[sk].matches = []; state[sk].matchIndex = 0; state[sk]._marks = [];
    if (!term) { updateSCount(id, sk); return; }
    const sc = cm.getSearchCursor(term, CM.Pos(cm.firstLine(), 0), true);
    const marks = [];
    while (sc.findNext()) {
      const from = sc.from(), to = sc.to();
      state[sk].matches.push({ from, to });
      marks.push(cm.markText(from, to, { className: 'cm-searching' }));
      if (marks.length > 5000) break;
    }
    state[sk]._marks = marks;
    updateSCount(id, sk);
    if (jump && state[sk].matches.length) cmScrollToMatch(id, sk);
  }
  function cmScrollToMatch(id, sk) {
    const cm = cmEditors[id], m = state[sk].matches[state[sk].matchIndex];
    if (!cm || !m) return;
    cm.setSelection(m.from, m.to); cm.scrollIntoView({ from: m.from, to: m.to }, 60);
  }

  // ─── GET Params ───────────────────────────────────────────────────────────────
  function addParamRow(listId,key,val) { const list=$(listId);const row=document.createElement('div');row.className='dt-param-row';row.innerHTML=`<input class="dt-param-input" placeholder="key" value="${escHtml(key)}" data-role="key"><span class="dt-param-eq">=</span><input class="dt-param-input" placeholder="value" value="${escHtml(val)}" data-role="val"><button class="dt-param-dup" title="Duplicate row">${icon('copy',13,1.8)}</button><button class="dt-param-del" title="Remove row">${icon('x',13,2.2)}</button>`;row.querySelector('.dt-param-del').addEventListener('click',()=>row.remove());row.querySelector('.dt-param-dup').addEventListener('click',()=>{const k=row.querySelector('[data-role=key]').value;const v=row.querySelector('[data-role=val]').value;const newRow=row.cloneNode(true);newRow.querySelector('[data-role=key]').value=k;newRow.querySelector('[data-role=val]').value=v;newRow.querySelector('.dt-param-del').addEventListener('click',()=>newRow.remove());newRow.querySelector('.dt-param-dup').addEventListener('click',function(){const k2=newRow.querySelector('[data-role=key]').value;const v2=newRow.querySelector('[data-role=val]').value;addParamRow(listId,k2,v2);});row.after(newRow);});list.appendChild(row); }
  // Suggested rows are excluded — they're inert until the user clicks "+ Add".
  function buildEditedUrl(originalUrl,listId) { try{const u=new URL(originalUrl.startsWith('http')?originalUrl:'https://x.com'+originalUrl);u.search='';$$(`#${listId} .dt-param-row:not(.dt-param-row-suggested)`).forEach(r=>{const k=r.querySelector('[data-role=key]').value.trim(),v=r.querySelector('[data-role=val]').value;if(k)u.searchParams.append(k,v);});return originalUrl.startsWith('http')?u.toString():u.pathname+u.search;}catch{return originalUrl;} }

  // ─── API Docs cross-check (request interceptor) ────────────────────────────────
  // Cross-checks a pending request against whatever the API Recorder plugin has
  // already documented for that endpoint, and surfaces documented fields that
  // are missing from the current payload — greyed-out param rows for GET,
  // click-to-add chips below the editor for everything else. Purely additive:
  // if the Recorder plugin isn't installed or has no docs for this endpoint,
  // none of this renders anything.
  function addSuggestedParamRow(listId, key, val) {
    const list = $(listId);
    const row = document.createElement('div');
    row.className = 'dt-param-row dt-param-row-suggested';
    row.dataset.suggestKey = key;
    row.innerHTML = `<input class="dt-param-input" value="${escHtml(key)}" data-role="key" disabled><span class="dt-param-eq">=</span><input class="dt-param-input" value="${escHtml(val)}" data-role="val" disabled><button class="dt-param-add-suggested" title="Add to request">+ Add</button>`;
    row.querySelector('.dt-param-add-suggested').addEventListener('click', () => {
      // addParamRow always appends at the end of the list — swap the new real
      // row into the suggested row's own slot instead, so activating one
      // suggestion doesn't jump below any suggestions still pending below it.
      addParamRow(listId, key, val);
      const newRow = list.lastElementChild;
      row.replaceWith(newRow);
      const valInput = newRow.querySelector('[data-role=val]');
      valInput.focus(); valInput.select();
    });
    list.appendChild(row);
  }
  function renderParamSuggestions(listId, fields) {
    if (!fields || !fields.length) return;
    const list = $(listId);
    const existingKeys = new Set([...list.querySelectorAll('.dt-param-row:not(.dt-param-row-suggested) [data-role=key]')].map(i => i.value.trim()).filter(Boolean));
    fields.forEach(f => { if (f.key && !existingKeys.has(f.key)) addSuggestedParamRow(listId, f.key, f.value); });
  }
  // Catches a key typed (or pasted) into a real row that happens to match a
  // pending suggestion, so the same field never ends up listed twice.
  function pruneParamSuggestions(listId) {
    const list = $(listId);
    if (!list) return;
    const realKeys = new Set([...list.querySelectorAll('.dt-param-row:not(.dt-param-row-suggested) [data-role=key]')].map(i => i.value.trim()).filter(Boolean));
    list.querySelectorAll('.dt-param-row-suggested').forEach(row => { if (realKeys.has(row.dataset.suggestKey)) row.remove(); });
  }

  function getReqBodyObjectSafe() {
    try { const v = JSON.parse($('dt-req-ed').value || '{}'); return (v && typeof v === 'object' && !Array.isArray(v)) ? v : null; } catch { return null; }
  }
  // Selects the value that was just inserted for `key` so the user can type
  // straight over it without hunting through the JSON for where it landed.
  function focusJsonValue(ed, key) {
    const text = ed.value;
    const re = new RegExp(`"${key.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}"\\s*:\\s*`);
    const m = re.exec(text);
    if (!m) return;
    const valStart = m.index + m[0].length;
    let valEnd = valStart, depth = 0;
    for (let i = valStart; i < text.length; i++) {
      const ch = text[i];
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') { if (depth === 0) { valEnd = i; break; } depth--; }
      else if (ch === ',' && depth === 0) { valEnd = i; break; }
      valEnd = i + 1;
    }
    const cm = cmEditors[ed.id];
    if (cm) {
      const from = cm.posFromIndex(valStart), to = cm.posFromIndex(valEnd);
      cm.focus(); cm.setSelection(from, to); cm.scrollIntoView({ from, to }, 60);
      return;
    }
    ed.focus();
    ed.setSelectionRange(valStart, valEnd);
    const lh = parseFloat(getComputedStyle(ed).lineHeight) || 20;
    const lines = text.slice(0, valStart).split('\n').length - 1;
    ed.scrollTop = Math.max(0, lines * lh - ed.clientHeight / 2);
  }
  function renderBodySuggestions(fields) {
    const wrap = $('dt-req-body-suggestions');
    if (!wrap) return;
    if (!fields || !fields.length) { wrap.style.display = 'none'; wrap.innerHTML = ''; return; }
    const bodyObj = getReqBodyObjectSafe();
    const existingKeys = new Set(bodyObj ? Object.keys(bodyObj) : []);
    const remaining = fields.filter(f => f.key && !existingKeys.has(f.key));
    if (!remaining.length) { wrap.style.display = 'none'; wrap.innerHTML = ''; return; }
    wrap.style.display = '';
    wrap.innerHTML = `<div class="dt-flabel" style="margin:8px 0 6px">Documented fields not in payload</div>`
      + `<div class="dt-body-suggestions-row">${remaining.map(f => `<button type="button" class="dt-body-suggestion-chip" data-key="${escHtml(f.key)}">${escHtml(f.key)}</button>`).join('')}</div>`;
    wrap.querySelectorAll('.dt-body-suggestion-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const field = remaining.find(f => f.key === btn.dataset.key);
        const ed = $('dt-req-ed');
        const obj = getReqBodyObjectSafe() || {};
        obj[field.key] = field.value;
        ed.value = JSON.stringify(obj, null, 2);
        onEditorChange('dt-req-ed', 'reqSearch');
        focusJsonValue(ed, field.key);
        renderBodySuggestions(fields);
      });
    });
  }

  // ─── Headers ─────────────────────────────────────────────────────────────────
  function populateHeaders(innerId, countId, obj, revertBtnId) {
    const inner=$(innerId), count=$(countId);
    inner.innerHTML='';
    const entries=Object.entries(obj||{});
    entries.forEach(([k,v])=>{
      const row=document.createElement('div');
      row.className='dt-header-row dt-header-row-edit';
      row.innerHTML=`
        <input class="dt-hkey-input" value="${escHtml(k)}" spellcheck="false" placeholder="Header name">
        <input class="dt-hval-input" value="${escHtml(v)}" spellcheck="false" placeholder="Value">
        <button class="dt-hrow-del" title="Remove header">
          <svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="currentColor" stroke-width="1.7"><line x1="1" y1="1" x2="8" y2="8"/><line x1="8" y1="1" x2="1" y2="8"/></svg>
        </button>
      `;
      const markChanged = () => { if(revertBtnId) $(revertBtnId) && ($(revertBtnId).style.display=''); };
      row.querySelector('.dt-hkey-input').addEventListener('input', markChanged);
      row.querySelector('.dt-hval-input').addEventListener('input', markChanged);
      row.querySelector('.dt-hrow-del').addEventListener('click', () => { row.remove(); if(count) count.textContent=inner.querySelectorAll('.dt-header-row').length||''; markChanged(); });
      inner.appendChild(row);
    });
    // Add row button
    const addRow = document.createElement('button');
    addRow.className='dt-hadd-btn';
    addRow.innerHTML=`<svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.7"><line x1="5" y1="1" x2="5" y2="9"/><line x1="1" y1="5" x2="9" y2="5"/></svg> Add header`;
    addRow.addEventListener('click', () => {
      const row=document.createElement('div');
      row.className='dt-header-row dt-header-row-edit';
      row.innerHTML=`<input class="dt-hkey-input" spellcheck="false" placeholder="Header name"><input class="dt-hval-input" spellcheck="false" placeholder="Value"><button class="dt-hrow-del" title="Remove"><svg width="9" height="9" viewBox="0 0 9 9" fill="none" stroke="currentColor" stroke-width="1.7"><line x1="1" y1="1" x2="8" y2="8"/><line x1="8" y1="1" x2="1" y2="8"/></svg></button>`;
      row.querySelector('.dt-hrow-del').addEventListener('click', () => { row.remove(); if(count) count.textContent=inner.querySelectorAll('.dt-header-row').length||''; });
      inner.insertBefore(row, addRow);
      row.querySelector('.dt-hkey-input').focus();
      if(revertBtnId) $(revertBtnId) && ($(revertBtnId).style.display='');
    });
    inner.appendChild(addRow);
    if(count) count.textContent=entries.length||'';
    if(revertBtnId) $(revertBtnId) && ($(revertBtnId).style.display='none');
  }

  function collectHeaders(innerId) {
    const headers={};
    $$(`#${innerId} .dt-header-row-edit`).forEach(row => {
      const k=row.querySelector('.dt-hkey-input')?.value.trim();
      const v=row.querySelector('.dt-hval-input')?.value??'';
      if(k) headers[k]=v;
    });
    return headers;
  }

  // ─── Response tree (GUI) ──────────────────────────────────────────────────────
  let currentResPath = [];
  function buildResTree(bodyStr) {
    const tree=$('dt-res-tree'); if(!tree) return;
    tree.innerHTML=''; currentResPath=[];
    $('dt-res-path-display').textContent='—';
    let data; try{data=JSON.parse(bodyStr);}catch{tree.textContent='(not valid JSON)';return;}
    renderNode(tree,data,[],0);
  }
  function renderNode(container,val,path,depth) {
    if(typeof val!=='object'||val===null||Array.isArray(val)&&val.length===0){container.appendChild(makeTreeNode(path,depth,path[path.length-1],val,typeof val));return;}
    const entries=Array.isArray(val)?val.map((v,i)=>[i,v]):Object.entries(val);
    entries.slice(0,80).forEach(([k,v])=>{
      const isObj=typeof v==='object'&&v!==null;
      const childPath=[...path,String(k)];
      const node=makeTreeNode(childPath,depth,k,v,isObj?(Array.isArray(v)?'array':'object'):(typeof v));
      container.appendChild(node);
      if(isObj){
        const children=document.createElement('div');children.style.display='none';node._children=children;node._expanded=false;
        const arrow=node.querySelector('.dt-tree-arrow');if(arrow)arrow.textContent='▶';
        node.addEventListener('click',e=>{e.stopPropagation();selectPath(childPath);if(!node._expanded){renderNode(children,v,childPath,depth+1);node._expanded=true;}children.style.display=children.style.display==='none'?'block':'none';if(arrow)arrow.textContent=children.style.display==='none'?'▶':'▼';});
        container.appendChild(children);
      }else{node.addEventListener('click',e=>{e.stopPropagation();selectPath(childPath);});}
    });
    if(Array.isArray(val)&&val.length>80){const more=document.createElement('div');more.className='dt-tree-node';more.style.color='var(--fa)';more.style.paddingLeft=(depth*14+4)+'px';more.textContent=`… +${val.length-80} more`;container.appendChild(more);}
  }
  function makeTreeNode(path,depth,key,val,type){const node=document.createElement('div');node.className='dt-tree-node';node.style.paddingLeft=(depth*14+4)+'px';const preview=type==='object'?'{…}':type==='array'?`[${val.length}]`:String(val).slice(0,24)+(String(val).length>24?'…':'');node.innerHTML=`<span class="dt-tree-arrow" style="width:10px;flex-shrink:0"></span><span class="dt-tree-key">${escHtml(String(key))}</span><span class="dt-tree-type">${type}</span><span class="dt-tree-val">${escHtml(preview)}</span>`;return node;}
  function selectPath(path){currentResPath=path;const display=$('dt-res-path-display');if(display)display.textContent='data.'+path.join('.');$$('.dt-tree-node').forEach(n=>n.classList.remove('selected'));}
  function getByPath(obj,pathStr){if(!pathStr||pathStr==='—')return obj;const parts=pathStr.replace(/^data\./,'').split('.');let cur=obj;for(const p of parts){if(cur===null||cur===undefined)return undefined;cur=cur[p];}return cur;}

  // ─── Presets management ───────────────────────────────────────────────────────
  function syncAutoTransformUI() {
    const atToggle = $('dt-res-auto-transform');
    if (atToggle) atToggle.checked = state.res.autoTransform;
    const hint = $('dt-res-auto-transform-hint');
    if (hint) {
      const activeCount = state.resPresets.filter(p => p.enabled !== false).length;
      hint.textContent = state.res.autoTransform
        ? (activeCount ? `${activeCount} preset${activeCount!==1?'s':''} active — responses won't show modal` : 'No active presets — modal will still show')
        : 'Off — intercept modal will always open';
      hint.className = 'dt-row-sub dt-at-hint' + (state.res.autoTransform && activeCount ? ' on' : '');
    }
  }

  // ─── Preset save/edit panel ───────────────────────────────────────────────────
  let _editingPresetIdx = null; // null = new, number = editing

  function stripQueryParams(url) {
    try { const u = new URL(url); u.search = ''; u.hash = ''; return u.toString(); } catch { return url.split('?')[0]; }
  }

  function openPresetEditor(idx) {
    _editingPresetIdx = idx;
    const isNew = idx === null;
    const p = isNew ? null : state.resPresets[idx];

    $('dt-pe-title') && ($('dt-pe-title').textContent = isNew ? 'Save Preset' : 'Edit Preset');
    $('dt-pe-name').value = p ? p.name : 'My Transform';

    const patterns = p && p.urlPatterns && p.urlPatterns.length
      ? p.urlPatterns
      : (isNew && state.currentRes ? [stripQueryParams(state.currentRes.url)] : ['']);
    renderPatternRows(patterns);

    $('dt-presets-list-view').style.display = 'none';
    $('dt-preset-editor-view').style.display = '';
    $('dt-presets-foot-list').style.display = 'none';
    $('dt-presets-foot-editor').style.display = '';
    $('dt-presets-modal-title').textContent = isNew ? 'Save Preset' : 'Edit Preset';
    $('dt-pe-save').textContent = isNew ? 'Save Preset' : 'Save Changes';
    setTimeout(() => $('dt-pe-name').focus(), 50);
  }

  function closePresetEditor() {
    $('dt-presets-list-view').style.display = '';
    $('dt-preset-editor-view').style.display = 'none';
    $('dt-presets-foot-list').style.display = '';
    $('dt-presets-foot-editor').style.display = 'none';
    $('dt-presets-modal-title').textContent = 'Response Transform Presets';
    _editingPresetIdx = null;
    // Show load hint if there are presets
    const hint = $('dt-preset-load-hint');
    if (hint) hint.style.display = state.resPresets.length ? '' : 'none';
  }

  function renderPatternRows(patterns) {
    const list = $('dt-pe-patterns');
    list.innerHTML = '';
    (patterns.length ? patterns : ['']).forEach(pat => addPatternRow(pat));
  }

  // Shared builder for a single regex-pattern row (a live-validated /…/ input
  // with a remove button). Both the full presets editor (#dt-pe-patterns) and
  // the mini save-preset overlay (#dt-spe-patterns) use it via the thin wrappers
  // below — the only difference between them was the target list id.
  function buildPatternRow(listId, value) {
    const list = $(listId);
    const row = document.createElement('div');
    row.className = 'dt-pe-pattern-row';
    row.innerHTML = `
      <span class="dt-regex-delim">/</span>
      <input class="dt-regex-input dt-pe-pattern-input" type="text" placeholder="api\\/v\\d+\\/.*" spellcheck="false" value="${escHtml(value||'')}">
      <span class="dt-regex-delim">/</span>
      <div class="dt-pe-pattern-dot"></div>
      <button class="dt-pe-pattern-remove" title="Remove">
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.8"><line x1="1" y1="1" x2="9" y2="9"/><line x1="9" y1="1" x2="1" y2="9"/></svg>
      </button>
    `;
    const input = row.querySelector('.dt-pe-pattern-input');
    const dot = row.querySelector('.dt-pe-pattern-dot');
    input.addEventListener('input', () => {
      const v = input.value.trim();
      if (!v) { dot.className = 'dt-pe-pattern-dot'; return; }
      try { new RegExp(v); dot.className = 'dt-pe-pattern-dot valid'; }
      catch { dot.className = 'dt-pe-pattern-dot invalid'; }
    });
    // Trigger initial dot state
    if (value) input.dispatchEvent(new Event('input'));
    row.querySelector('.dt-pe-pattern-remove').addEventListener('click', () => {
      if (list.querySelectorAll('.dt-pe-pattern-row').length > 1) row.remove();
      else input.value = '';
    });
    list.appendChild(row);
  }
  function addPatternRow(value) { buildPatternRow('dt-pe-patterns', value); }

  function collectPatterns() {
    return [...$('dt-pe-patterns').querySelectorAll('.dt-pe-pattern-input')]
      .map(i => i.value.trim()).filter(Boolean);
  }

  function commitPresetEditor() {
    const name = $('dt-pe-name').value.trim();
    if (!name) { $('dt-pe-name').focus(); return; }

    const patterns = collectPatterns();
    // Validate all patterns
    for (const pat of patterns) {
      try { new RegExp(pat); } catch(e) { alert(`Invalid regex: ${pat}\n${e.message}`); return; }
    }

    const isNew = _editingPresetIdx === null;
    if (isNew) {
      const code = $('dt-res-code-editor') ? $('dt-res-code-editor').value.trim() : '';
      if (!code) { alert('No transform code to save. Write code in the JS Transform tab first.'); return; }
      const preset = { id: Date.now(), name, type: 'code', code, urlPatterns: patterns, enabled: true };
      state.resPresets.push(preset);
    } else {
      const p = state.resPresets[_editingPresetIdx];
      p.name = name;
      p.urlPatterns = patterns;
    }

    Store.set('res.presets', state.resPresets);
    closePresetEditor();
    renderPresetsList();
    syncAutoTransformUI();
  }

  function openPresetsModal() { $('dt-presets-overlay').classList.add('visible'); closePresetEditor(); renderPresetsList(); }
  function closePresetsModal() { $('dt-presets-overlay').classList.remove('visible'); closePresetEditor(); }

  function renderPresetsList() {
    const list = $('dt-presets-list'), empty = $('dt-presets-empty');
    list.innerHTML = '';
    if (state.resPresets.length === 0) { empty.style.display='block'; return; }
    empty.style.display='none';
    state.resPresets.forEach((p, idx) => {
      const isEnabled = p.enabled !== false;
      const item = document.createElement('div');
      item.className = 'dt-preset-item' + (isEnabled ? '' : ' dt-preset-disabled');
      const typeLabel = p.type === 'code' ? 'JS Transform' : p.type === 'gui' ? 'GUI Extract' : 'Manual Edit';
      const patternDesc = p.urlPatterns && p.urlPatterns.length
        ? p.urlPatterns.map(r => `/${r}/`).join(', ')
        : (p.urlRegex ? `/${p.urlRegex}/` : 'All URLs');
      item.innerHTML = `
        <label class="dt-toggle dt-preset-toggle" title="${isEnabled?'Enabled':'Disabled'}">
          <input type="checkbox" class="dt-preset-enabled-chk" ${isEnabled?'checked':''}>
          <div class="dt-toggle-track"><div class="dt-toggle-thumb"></div></div>
        </label>
        <div class="dt-preset-info">
          <div class="dt-preset-name">${escHtml(p.name)}</div>
          <div class="dt-preset-desc">${typeLabel} · ${escHtml(patternDesc)}</div>
        </div>
        <div class="dt-preset-actions">
          <button class="dt-preset-btn load-btn" data-idx="${idx}" title="Load code into JS Transform editor">Load</button>
          <button class="dt-preset-btn edit-btn" data-idx="${idx}" title="Edit preset name & URL patterns">Edit</button>
          <button class="dt-preset-btn delete-btn delete" data-idx="${idx}">Delete</button>
        </div>
      `;
      item.querySelector('.dt-preset-enabled-chk').addEventListener('change', e => {
        state.resPresets[idx].enabled = e.target.checked;
        Store.set('res.presets', state.resPresets);
        item.classList.toggle('dt-preset-disabled', !e.target.checked);
        syncAutoTransformUI();
      });
      item.querySelector('.load-btn').addEventListener('click', () => loadPreset(idx));
      item.querySelector('.edit-btn').addEventListener('click', () => openPresetEditor(idx));
      item.querySelector('.delete-btn').addEventListener('click', () => deletePreset(idx));
      list.appendChild(item);
    });
  }

  function savePresetDialog() {
    // Show the inline save overlay — does NOT open the full presets modal
    _editingPresetIdx = null;
    const overlay = $('dt-save-preset-overlay');
    if (!overlay) return;
    $('dt-spe-name').value = 'My Transform';
    const patterns = state.currentRes ? [stripQueryParams(state.currentRes.url)] : [''];
    renderSavePresetPatterns(patterns);
    overlay.classList.add('visible');
    setTimeout(() => $('dt-spe-name').focus(), 50);
  }

  function closeSavePresetOverlay() {
    $('dt-save-preset-overlay').classList.remove('visible');
  }

  function renderSavePresetPatterns(patterns) {
    const list = $('dt-spe-patterns');
    list.innerHTML = '';
    (patterns.length ? patterns : ['']).forEach(pat => addSavePatternRow(pat));
  }

  function addSavePatternRow(value) { buildPatternRow('dt-spe-patterns', value); }

  function commitSavePreset() {
    const name = $('dt-spe-name').value.trim();
    if (!name) { $('dt-spe-name').focus(); return; }
    const patterns = [...$('dt-spe-patterns').querySelectorAll('.dt-pe-pattern-input')]
      .map(i => i.value.trim()).filter(Boolean);
    for (const pat of patterns) {
      try { new RegExp(pat); } catch(e) { alert(`Invalid regex: ${pat}\n${e.message}`); return; }
    }
    const code = $('dt-res-code-editor') ? $('dt-res-code-editor').value.trim() : '';
    if (!code) { alert('No transform code to save. Write code in the JS Transform tab first.'); return; }
    const preset = { id: Date.now(), name, type: 'code', code, urlPatterns: patterns, enabled: true };
    state.resPresets.push(preset);
    Store.set('res.presets', state.resPresets);
    syncAutoTransformUI();
    closeSavePresetOverlay();
  }

  function loadPreset(idx) {
    const p = state.resPresets[idx];
    if (!p) return;
    if (!state.currentRes) {
      alert('Load applies the preset\'s JS code into the transform editor.\nOpen a response intercept modal first, then load the preset.');
      return;
    }
    $('dt-res-code-editor').value = p.code;
    switchResTab('code');
    closePresetsModal();
    updateTransformPreview();
  }
  function deletePreset(idx) {
    if (!confirm('Delete this preset?')) return;
    state.resPresets.splice(idx, 1);
    Store.set('res.presets', state.resPresets);
    renderPresetsList();
  }
  function updateTransformPreview() {
    const origDisplay = $('dt-res-preview-original'), transDisplay = $('dt-res-preview-transformed');
    if (!origDisplay || !transDisplay) return;

    // Always show original
    const raw = (state.currentRes && state.currentRes.body) || '';
    let data;
    try { data = JSON.parse(raw); } catch { data = raw; }
    const origStr = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
    origDisplay.textContent = origStr || '(empty)';

    const code = $('dt-res-code-editor').value;
    if (!code.trim()) {
      transDisplay.textContent = '(no transform)';
      transDisplay.style.opacity = '0.4';
      transDisplay.style.fontStyle = 'italic';
      return;
    }
    try {
      const meta = { url: state.currentRes?.url, method: state.currentRes?.method, status: state.currentRes?.status };
      const result = new Function('data', 'res', code)(data, meta);
      const resultStr = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      transDisplay.textContent = resultStr;
      transDisplay.style.opacity = '';
      transDisplay.style.fontStyle = '';
      transDisplay.style.color = '';
    } catch(e) {
      transDisplay.textContent = 'Invalid transform: ' + e.message;
      transDisplay.style.opacity = '1';
      transDisplay.style.fontStyle = 'italic';
      transDisplay.style.color = 'var(--er, #f38ba8)';
    }
  }

  // ─── Modal helpers ────────────────────────────────────────────────────────────
  function bindModalActions(sendId, abortId, onSend, onAbort) {
    const ns = $(sendId).cloneNode(true), na = $(abortId).cloneNode(true);
    $(sendId).replaceWith(ns); $(abortId).replaceWith(na);
    ns.addEventListener('click', onSend);
    na.addEventListener('click', onAbort);
  }

  // ─── cURL helpers ────────────────────────────────────────────────────────────
  function buildCurlCommand(req, isGET, editedUrl) {
    const url = isGET ? editedUrl : req.url;
    const method = req.method;
    const headers = req.headers || {};
    let body = '';

    if (!isGET) {
      const ed = $('dt-req-ed');
      body = ed ? ed.value : '';
    }

    let curl = `curl -X ${method} '${url.replace(/'/g, "'\"'\"'")}'`;

    Object.entries(headers).forEach(([key, val]) => {
      curl += ` -H '${key.replace(/'/g, "'\"'\"'")}: ${String(val).replace(/'/g, "'\"'\"'")}'`;
    });

    if (!isGET && body) {
      curl += ` -d '${body.replace(/'/g, "'\"'\"'")}'`;
    }

    return curl;
  }

  // Copy `text` and flash "Copied! ✓" on the button (an element or its id).
  // The button is resolved synchronously — never read event.currentTarget in an
  // async callback, it's null once dispatch ends. Falls back to execCommand
  // (inside our shadow root, so page focus handlers never see the helper
  // textarea) when the async Clipboard API is missing or blocked by the site's
  // permissions policy.
  function copyToClipboard(text, btnOrId) {
    const btn = typeof btnOrId === 'string' ? $(btnOrId) : btnOrId;
    const flash = label => {
      if (!btn) return;
      if (btn._dtCopyTimer) clearTimeout(btn._dtCopyTimer); else btn._dtCopyOrig = btn.textContent;
      btn.textContent = label;
      btn._dtCopyTimer = setTimeout(() => { btn.textContent = btn._dtCopyOrig; btn._dtCopyTimer = null; }, 1800);
    };
    const fallback = () => {
      let ok = false;
      try {
        const ta = document.createElement('textarea');
        ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        const mount = rootMount() || document.body; mount.appendChild(ta);
        ta.select(); ok = document.execCommand('copy'); ta.remove();
      } catch {}
      flash(ok ? 'Copied! ✓' : 'Copy failed');
    };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(() => flash('Copied! ✓'), fallback);
      else fallback();
    } catch { fallback(); }
  }

  // ─── Request Modal ────────────────────────────────────────────────────────────
  // ─── Modal coordinator ────────────────────────────────────────────────────────
  // Request & response modals share one gate: an OPEN modal is never preempted.
  // New intercepts only enqueue (badges/counters update); whenever a modal
  // closes — or something arrives while idle — the next item is surfaced,
  // responses first: a held response belongs to a request the user already
  // approved and may be the only thing blocking the page on sequential sites,
  // while for parallel bursts (Promise.all) the order is neutral anyway.
  // FIFO within each type.
  function anyInterceptModalOpen() {
    const rq = $('dt-req-overlay'), rs = $('dt-res-overlay');
    return !!((rq && rq.classList.contains('visible')) || (rs && rs.classList.contains('visible')));
  }
  function showNextModal() {
    if (anyInterceptModalOpen()) return;
    if (state.pendingRes.length > 0) showResModal(state.pendingRes[0]);
    else if (state.pendingReqs.length > 0) showReqModal(state.pendingReqs[0]);
  }
  // Keeps "N of M · K waiting" counters and the queue-nav arrows live while a
  // modal is open and the queues grow behind it.
  function updateModalCounts() {
    const rq = $('dt-req-overlay'), rs = $('dt-res-overlay');
    if (rq && rq.classList.contains('visible') && state.currentReq) {
      const i = state.pendingReqs.indexOf(state.currentReq);
      const w = state.pendingRes.length;
      const el = $('dt-req-count');
      if (el && i !== -1) el.textContent = `${i + 1} of ${state.pendingReqs.length}${w ? ` · ${w} response${w === 1 ? '' : 's'} waiting` : ''}`;
      const nav = state.pendingReqs.length > 1 ? '' : 'none';
      const pb = $('dt-req-prev'), nb = $('dt-req-next');
      if (pb) pb.style.display = nav;
      if (nb) nb.style.display = nav;
    }
    if (rs && rs.classList.contains('visible') && state.currentRes) {
      const i = state.pendingRes.indexOf(state.currentRes);
      const w = state.pendingReqs.length;
      const el = $('dt-res-count');
      if (el && i !== -1) el.textContent = `${i + 1} of ${state.pendingRes.length}${w ? ` · ${w} request${w === 1 ? '' : 's'} waiting` : ''}`;
    }
  }

  // Server Action panel in the request modal: mode (return value / throw) and
  // the mocked result, prefilled from this action's last real response.
  function renderServerActionSection(req) {
    const sec = $('dt-req-action-section');
    if (!sec) return;
    sec.style.display = req.actionId ? '' : 'none';
    if (!req.actionId) return;
    $('dt-req-action-id').textContent = req.actionId;
    $('dt-req-action-id').title = 'Action ID ' + req.actionId;
    $('dt-req-action-readonly').style.display = req.bodyReadonly ? '' : 'none';
    const learned = loadActionResult(req.actionId);
    const valueEl = $('dt-req-action-value'), hint = $('dt-req-action-hint');
    if (req._actionDraft) {
      valueEl.value = req._actionDraft.value;
      $('dt-req-action-error').value = req._actionDraft.message;
      setServerActionMode(req._actionDraft.mode);
    } else {
      valueEl.value = learned && learned.kind === 'return'
        ? learned.json
        : (state.req.mockBody || '').trim() || '{\n  "success": false,\n  "error": "Request failed (mocked by DevTools)"\n}';
      $('dt-req-action-error').value = '';
      setServerActionMode(learned && learned.kind === 'throw' ? 'throw' : 'return');
    }
    hint.textContent = learned
      ? `Prefilled from this action's last real ${learned.kind === 'throw' ? 'response (it threw)' : 'result'} — edit it into the failure your action returns.`
      : 'No real result seen for this action yet — send it once to prefill its actual shape.';
    valueEl.classList.remove('dt-mock-invalid');
    valueEl.oninput = () => { req._actionDraft = null; valueEl.classList.remove('dt-mock-invalid'); };
  }
  function setServerActionMode(mode) {
    $$('#dt-req-action-mode .dt-side-btn').forEach(b => b.classList.toggle('active', b.dataset.actmode === mode));
    $('dt-req-action-return').style.display = mode === 'return' ? '' : 'none';
    $('dt-req-action-throw').style.display = mode === 'throw' ? '' : 'none';
  }
  function readServerActionMock() {
    const mode = $1('#dt-req-action-mode .dt-side-btn.active')?.dataset.actmode || 'return';
    if (mode === 'throw') return { kind: 'throw', message: $('dt-req-action-error').value.trim() };
    const el = $('dt-req-action-value'), text = el.value.trim();
    if (text === '' || text === 'undefined') return { kind: 'return', value: undefined };
    try { return { kind: 'return', value: JSON.parse(text) }; }
    catch { el.classList.add('dt-mock-invalid'); el.focus(); return null; }
  }

  function showReqModal(req) {
    const ov=$('dt-req-overlay');
    state.currentReq=req; // used by Edit Memory to scope suggestions to this endpoint
    renderMockHistory(); // scope Mock Fail history shortcuts to this endpoint
    $('dt-req-url').textContent=req.url;
    const mt=$('dt-req-method');mt.textContent=req.method;mt.className=`dt-method-tag ${req.method}`;
    const isGET=req.method==='GET';
    // API Recorder docs for this endpoint (if any) — used below to surface
    // documented fields missing from the current payload.
    const recorderPlugin = plugins.find(p => p.id === 'recorder');
    const docSuggestions = recorderPlugin && recorderPlugin.getRequestSuggestions ? recorderPlugin.getRequestSuggestions(req.url, req.method) : null;
    state._lastReqDocSuggestions = docSuggestions;
    // Hoisted out of the else-branch below: the Revert handler further down
    // closes over `body`, and a block-scoped `let` inside the branch left it
    // out of scope there — clicking Revert threw a ReferenceError.
    let body = req.body || '';
    try { body = JSON.stringify(JSON.parse(body), null, 2); } catch {}
    const isAction = !!req.actionId;
    renderServerActionSection(req);
    if(isAction && req.bodyReadonly){
      $('dt-req-editor-section').style.display='none';$('dt-req-params-section').style.display='none';
    }else if(isGET){
      $('dt-req-editor-section').style.display='none';$('dt-req-params-section').style.display='flex';$('dt-req-params-list').innerHTML='';
      const paramsUrl = req._draftUrl || req.url; // queue-nav parks edits as a draft
      try{const u=new URL(paramsUrl.startsWith('http')?paramsUrl:'https://x.com'+paramsUrl);u.searchParams.forEach((v,k)=>addParamRow('dt-req-params-list',k,v));}catch{addParamRow('dt-req-params-list','','');}
      if (docSuggestions) renderParamSuggestions('dt-req-params-list', docSuggestions.query);
    }else{
      $('dt-req-editor-section').style.display='flex';$('dt-req-params-section').style.display='none';
      $('dt-req-ed').value=req._draftBody!=null?req._draftBody:body;updateBadge('dt-req-ed');renderHL('dt-req-ed','reqSearch','');refreshCM('dt-req-ed');syncEditorSearch('dt-req-ed','reqSearch');
      renderBodySuggestions(docSuggestions ? docSuggestions.body : null);
      renderEditSuggestions('req');
    }
    // Show/hide cURL button: only useful for POST/PUT/PATCH where the editor is visible
    const curlBtn = $('dt-req-copy-curl');
    if (curlBtn) curlBtn.style.display = isGET ? 'none' : '';

    populateHeaders('dt-req-hinner','dt-req-hcount',req._draftHeaders||req.headers,'dt-req-hrevert');
    // Body revert
    const reqRevert=$('dt-req-ed-revert');
    if(reqRevert){reqRevert.onclick=()=>{$('dt-req-ed').value=body;updateBadge('dt-req-ed');renderHL('dt-req-ed','reqSearch','');};}
    // Header revert
    const reqHRevert=$('dt-req-hrevert');
    if(reqHRevert){reqHRevert.onclick=(e)=>{e.stopPropagation();populateHeaders('dt-req-hinner','dt-req-hcount',req.headers,'dt-req-hrevert');};}
    // Prev/next queue navigation — parallel bursts (Promise.all) have no
    // meaningful order, so let the user pick which request to handle first.
    // Current edits are parked on the request object and restored on return.
    const bindNav = (id, dir) => {
      const btn = $(id);
      if (!btn) return;
      const clone = btn.cloneNode(true);
      btn.replaceWith(clone);
      clone.addEventListener('click', () => {
        const list = state.pendingReqs;
        if (list.length < 2) return;
        if (isGET) req._draftUrl = buildEditedUrl(req.url, 'dt-req-params-list');
        else if (!req.bodyReadonly) req._draftBody = $('dt-req-ed').value;
        if (req.actionId) req._actionDraft = { mode: $1('#dt-req-action-mode .dt-side-btn.active')?.dataset.actmode || 'return', value: $('dt-req-action-value').value, message: $('dt-req-action-error').value };
        req._draftHeaders = collectHeaders('dt-req-hinner');
        showReqModal(list[(list.indexOf(req) + dir + list.length) % list.length]);
      });
    };
    bindNav('dt-req-prev', -1);
    bindNav('dt-req-next', 1);
    ov.classList.add('visible');
    updateModalCounts(); // counter/nav need the visible flag set
    bindModalActions('dt-req-send','dt-req-abort',
      () => { ov.classList.remove('visible');removeFromQueue('pendingReqs',req);const editedHeaders=collectHeaders('dt-req-hinner');if(isGET)req.resolve({editedUrl:buildEditedUrl(req.url,'dt-req-params-list'),editedHeaders});else if(req.bodyReadonly){req.resolve({editedHeaders});}else{recordEditFromModal('req',req.url,req.method,req.body,$('dt-req-ed').value);req.resolve({editedBody:$('dt-req-ed').value,editedHeaders});}showNextModal(); },
      // Aborting a Server Action crashes the page (see "Next.js Server
      // Actions"), so for actions this button is "Hang": never answer.
      // Abort now answers with a generic mock failure (500 "Request aborted")
      // through the same path as Mock Fail — one code path, two entry points.
      // Actions still "Hang" (a fabricated response would crash the page).
      () => { ov.classList.remove('visible');removeFromQueue('pendingReqs',req);if(isAction)req.resolve({hang:true});else req.resolve({mock:resolveMockFailure()});showNextModal(); }
    );
    const abortBtnEl = $('dt-req-abort');
    abortBtnEl.textContent = isAction ? 'Hang' : 'Abort';
    abortBtnEl.title = isAction ? "Never answer — the action stays pending, so you can test loading states. (Aborting a Server Action would crash the page.)" : 'Abort — answer with a generic 500 “Request aborted” failure';
    // Mock Fail — never send the request; answer it with the configured mock
    // failure response instead (fetch/XHR paths fabricate the response from
    // result.mock). Resolved per-URL so Environments overrides apply.
    const mockFailBtn = $('dt-req-mock');
    if (mockFailBtn) {
      const newMockFail = mockFailBtn.cloneNode(true);
      mockFailBtn.replaceWith(newMockFail);
      // Answering an RSC/navigation/prefetch request with a fabricated JSON
      // failure crashes a frontend-server (e.g. Next.js) page — the caller
      // expects a streamed text/x-component or HTML payload. Leave the request
      // fully editable, but disable Mock Fail for it so it can't be delivered.
      newMockFail.textContent = isAction ? 'Mock Result' : 'Mock Fail';
      if (isAction) {
        newMockFail.title = "Don't send — answer with the mocked action result (or thrown error) set above";
        newMockFail.addEventListener('click', () => {
          const mock = readServerActionMock();
          if (!mock) return; // invalid JSON — the editor is flagged
          ov.classList.remove('visible');
          removeFromQueue('pendingReqs', req);
          req.resolve({ actionMock: mock });
          showNextModal();
        });
      } else if (isMockUnsafeReq(req.url, req.headers)) {
        newMockFail.disabled = true;
        newMockFail.title = "Mock Fail is disabled for framework/navigation requests — a fabricated failure would crash the page. Edit and Send instead.";
      } else {
        newMockFail.title = "Don't send — pick a mocked failure response to answer with";
        newMockFail.addEventListener('click', () => openMockPicker(req, ov));
      }
    }
    // Skip — pass original through unmodified
    const skipBtn = $('dt-req-skip');
    if (skipBtn) {
      const newSkip = skipBtn.cloneNode(true);
      skipBtn.replaceWith(newSkip);
      newSkip.addEventListener('click', () => {
        ov.classList.remove('visible');
        removeFromQueue('pendingReqs', req);
        if (isGET) req.resolve({ editedUrl: req.url, editedHeaders: req.headers });
        else req.resolve({ editedBody: req.bodyReadonly ? undefined : req.body, editedHeaders: req.headers });
        showNextModal();
      });
    }
    // Skip All — disable intercept and pass through everything
    const skipAllBtn = $('dt-req-skip-all');
    if (skipAllBtn) {
      const newSkipAll = skipAllBtn.cloneNode(true);
      skipAllBtn.replaceWith(newSkipAll);
      newSkipAll.addEventListener('click', () => {
        // Drain queue: resolve all with original
        const queue = [...state.pendingReqs];
        state.pendingReqs = [];
        queue.forEach(r => {
          const rIsGET = r.method === 'GET';
          if (rIsGET) r.resolve({ editedUrl: r.url, editedHeaders: r.headers });
          else r.resolve({ editedBody: r.bodyReadonly ? undefined : r.body, editedHeaders: r.headers });
        });
        // Disable request interceptor
        state.req.enabled = false;
        if (state.req.persist) Store.set('req.enabled', false);
        syncNetworkPanel();
        ov.classList.remove('visible');
        updateQueueUI('req');
        showNextModal(); // surface any responses held while this queue drained
      });
    }

    if (curlBtn) {
      curlBtn.removeEventListener('click', curlBtn._clickHandler);
      curlBtn._clickHandler = () => {
        const editedUrl = isGET ? buildEditedUrl(req.url, 'dt-req-params-list') : req.url;
        copyToClipboard(buildCurlCommand(req, isGET, editedUrl), 'dt-req-copy-curl');
      };
      curlBtn.addEventListener('click', curlBtn._clickHandler);
    }
  }

  // ─── Response Modal ───────────────────────────────────────────────────────────
  function showResModal(res) {
    const ov=$('dt-res-overlay');
    state.currentRes=res;
    $('dt-res-url').textContent=res.url;
    const mt=$('dt-res-method');mt.textContent=res.method;mt.className=`dt-method-tag ${res.method}`;
    const cls=res.status>=200&&res.status<300?'ok':res.status>=400?'err':'oth';
    const stEl=$('dt-res-status');
    stEl.className=`dt-res-status-pill ${cls}`;
    stEl.textContent=`${res.status}${res.statusText?' '+res.statusText:''}`;
    stEl.title=`${res.status} ${res.statusText||''}`.trim();
    switchResTab('manual');
    $('dt-res-transform-err').className='dt-transform-err';
    $('dt-res-wrap-key').style.display='none';
    let body=res.body||'';try{body=JSON.stringify(JSON.parse(body),null,2);}catch{}
    $('dt-res-ed').value=body;updateBadge('dt-res-ed');renderHL('dt-res-ed','resSearch','');refreshCM('dt-res-ed');syncEditorSearch('dt-res-ed','resSearch');
    autoSizeResEditor();
    renderEditSuggestions('res');
    populateHeaders('dt-res-hinner','dt-res-hcount',res.headers,'dt-res-hrevert');
    // Body revert
    const resRevert=$('dt-res-ed-revert');
    if(resRevert){resRevert.onclick=()=>{let b=res.body||'';try{b=JSON.stringify(JSON.parse(b),null,2);}catch{}$('dt-res-ed').value=b;updateBadge('dt-res-ed');renderHL('dt-res-ed','resSearch','');};}
    // Header revert
    const resHRevert=$('dt-res-hrevert');
    if(resHRevert){resHRevert.onclick=(e)=>{e.stopPropagation();populateHeaders('dt-res-hinner','dt-res-hcount',res.headers,'dt-res-hrevert');};}
    // counter text handled by updateModalCounts() once the overlay is visible
    updateTransformPreview();
    ov.classList.add('visible');
    updateModalCounts();
    bindModalActions('dt-res-send','dt-res-abort',
      () => { ov.classList.remove('visible');removeFromQueue('pendingRes',res);recordEditFromModal('res',res.url,res.method,res.body,$('dt-res-ed').value);res.resolve($('dt-res-ed').value);showNextModal(); },
      () => { ov.classList.remove('visible');removeFromQueue('pendingRes',res);res.resolve(res.body);showNextModal(); }
    );
  }

  // ─── Edit Memory: diff → classify → apply ─────────────────────────────────────
  // Records what changed between the original body and the user's edited body,
  // classifies each change (add/remove/rename/type-transform/value), remembers it
  // in localStorage, and offers a one-click button to replay the same change on
  // the current data. Structural ops (add/remove/rename) generalize cleanly; type
  // transforms are re-derived from the CURRENT value (e.g. re-split a string),
  // and are only recognized when the before/after matches a known operation.

  function jType(v) { if (Array.isArray(v)) return 'array'; if (v === null) return 'null'; return typeof v; }
  function deepEqual(a, b) {
    if (a === b) return true;
    if (jType(a) !== jType(b)) return false;
    if (Array.isArray(a)) { if (a.length !== b.length) return false; for (let i=0;i<a.length;i++) if (!deepEqual(a[i],b[i])) return false; return true; }
    if (a && typeof a === 'object') {
      const ak=Object.keys(a), bk=Object.keys(b);
      if (ak.length !== bk.length) return false;
      for (const k of ak) { if (!Object.prototype.hasOwnProperty.call(b,k) || !deepEqual(a[k],b[k])) return false; }
      return true;
    }
    return false;
  }
  function pathGet(obj, path) { let cur=obj; for (const k of path) { if (cur==null || typeof cur!=='object') return undefined; cur=cur[k]; } return cur; }
  function pathExists(obj, path) { let cur=obj; for (const k of path) { if (cur==null || typeof cur!=='object' || !(k in cur)) return false; cur=cur[k]; } return true; }
  function setPath(obj, path, value) {
    let cur=obj;
    for (let i=0;i<path.length-1;i++) { const k=path[i]; if (cur[k]==null || typeof cur[k]!=='object') cur[k]= typeof path[i+1]==='number'?[]:{}; cur=cur[k]; }
    cur[path[path.length-1]]=value;
  }
  function pathLabel(path) { return path.map((k,i)=> typeof k==='number' ? `[${k}]` : (i? '.'+k : k)).join(''); }
  function shortVal(v) { let s; try { s=JSON.stringify(v); } catch { s=String(v); } if (s==null) s=String(v); return s.length>24 ? s.slice(0,23)+'…' : s; }
  function truncate(s,n) { return s.length>n ? s.slice(0,n-1)+'…' : s; }

  // Structural diff → JSON-Patch-ish ops.
  function diffJson(before, after, path=[]) {
    if (deepEqual(before, after)) return [];
    const tb=jType(before), ta=jType(after);
    if (tb!==ta || (tb!=='object' && tb!=='array')) return [{op:'replace', path, from:before, to:after}];
    const ops=[];
    if (tb==='array') {
      const n=Math.max(before.length, after.length);
      for (let i=0;i<n;i++) {
        if (i>=before.length) ops.push({op:'add', path:[...path,i], value:after[i]});
        else if (i>=after.length) ops.push({op:'remove', path:[...path,i], value:before[i]});
        else ops.push(...diffJson(before[i], after[i], [...path,i]));
      }
      return ops;
    }
    for (const k of Object.keys(before)) {
      if (!(k in after)) ops.push({op:'remove', path:[...path,k], value:before[k]});
      else ops.push(...diffJson(before[k], after[k], [...path,k]));
    }
    for (const k of Object.keys(after)) if (!(k in before)) ops.push({op:'add', path:[...path,k], value:after[k]});
    return ops;
  }

  // Recognize a value transform from one before→after example. Only unambiguous
  // mappings become named transforms; everything else falls back to a literal set.
  function detectTransform(from, to) {
    if (typeof from==='string' && Array.isArray(to)) {
      for (const d of [', ', ',', ';', '|', '\n', ' ']) {
        if (deepEqual(from.split(d), to)) return { kind:'split', arg:d, note:`split on "${d==='\n'?'\\n':d}"` };
        if (deepEqual(from.split(d).map(s=>s.trim()), to)) return { kind:'splitTrim', arg:d, note:`split+trim on "${d}"` };
      }
      if (deepEqual([from], to)) return { kind:'wrap', note:'wrap in array' };
      try { if (deepEqual(JSON.parse(from), to)) return { kind:'jsonParse', note:'JSON.parse' }; } catch {}
    }
    if (Array.isArray(from) && typeof to==='string') {
      for (const d of [', ', ',', ';', '|', ' ']) if (from.join(d)===to) return { kind:'join', arg:d, note:`join on "${d}"` };
    }
    if (typeof from==='string' && typeof to==='number' && String(Number(from))===String(to)) return { kind:'toNumber', note:'to number' };
    if (typeof from==='number' && typeof to==='string' && String(from)===to) return { kind:'toString', note:'to string' };
    return { kind:'set', note:'set value' };
  }

  // Merge remove+add-of-same-value into renames, then tag each op with a type +
  // human-readable display string.
  function classifyOps(rawOps) {
    const used=new Set(), result=[];
    const sameParent=(a,b)=> a.length===b.length && a.every((x,i)=>x===b[i]);
    for (let i=0;i<rawOps.length;i++) {
      if (used.has(i) || rawOps[i].op!=='remove') continue;
      const rm=rawOps[i], parent=rm.path.slice(0,-1);
      for (let j=0;j<rawOps.length;j++) {
        if (j===i || used.has(j)) continue;
        const ad=rawOps[j];
        if (ad.op==='add' && sameParent(ad.path.slice(0,-1), parent) && deepEqual(ad.value, rm.value)) {
          used.add(i); used.add(j);
          const from=rm.path[rm.path.length-1], to=ad.path[ad.path.length-1];
          result.push({ type:'rename', parent, from, to, display:`Rename "${from}" → "${to}"` });
          break;
        }
      }
    }
    for (let i=0;i<rawOps.length;i++) {
      if (used.has(i)) continue;
      const o=rawOps[i], label=pathLabel(o.path);
      if (o.op==='remove') result.push({ type:'remove', path:o.path, display:`Delete "${label}"` });
      else if (o.op==='add') result.push({ type:'add', path:o.path, value:o.value, display:`Add "${label}"` });
      else if (o.op==='replace') {
        const tb=jType(o.from), ta=jType(o.to);
        if (tb!==ta) { const tr=detectTransform(o.from,o.to); result.push({ type:'transform', path:o.path, transform:tr.kind, arg:tr.arg, to:o.to, display:`"${label}": ${tb} → ${ta}${tr.note?' ('+tr.note+')':''}` }); }
        else result.push({ type:'replace', path:o.path, from:o.from, to:o.to, display:`Change "${label}": ${shortVal(o.from)} → ${shortVal(o.to)}` });
      }
    }
    return result;
  }

  function applyTransform(op, cur) {
    switch (op.transform) {
      case 'split':     return typeof cur==='string' ? cur.split(op.arg) : undefined;
      case 'splitTrim': return typeof cur==='string' ? cur.split(op.arg).map(s=>s.trim()) : undefined;
      case 'wrap':      return [cur];
      case 'jsonParse': try { return typeof cur==='string' ? JSON.parse(cur) : undefined; } catch { return undefined; }
      case 'join':      return Array.isArray(cur) ? cur.join(op.arg||',') : undefined;
      case 'toNumber':  return typeof cur==='string' ? Number(cur) : undefined;
      case 'toString':  return typeof cur==='number' ? String(cur) : undefined;
      default:          return op.to;
    }
  }

  // Replay a recorded edit's ops onto fresh data. Returns a new object + how many
  // ops actually applied (some may not match the current shape — that's fine).
  function applyOps(ops, data) {
    const out=JSON.parse(JSON.stringify(data));
    let applied=0;
    for (const op of ops) {
      try {
        if (op.type==='rename') {
          const parent=pathGet(out, op.parent);
          if (parent && typeof parent==='object' && (op.from in parent)) { parent[op.to]=parent[op.from]; delete parent[op.from]; applied++; }
        } else if (op.type==='remove') {
          const parent=pathGet(out, op.path.slice(0,-1)), key=op.path[op.path.length-1];
          if (Array.isArray(parent)) { if (key<parent.length) { parent.splice(key,1); applied++; } }
          else if (parent && typeof parent==='object' && (key in parent)) { delete parent[key]; applied++; }
        } else if (op.type==='add') { setPath(out, op.path, op.value); applied++; }
        else if (op.type==='replace') { if (pathExists(out, op.path)) { setPath(out, op.path, op.to); applied++; } }
        else if (op.type==='transform') {
          if (pathExists(out, op.path)) { const nv=applyTransform(op, pathGet(out, op.path)); if (nv!==undefined) { setPath(out, op.path, nv); applied++; } }
        }
      } catch {}
    }
    return { data:out, applied };
  }

  // How well a recorded edit fits the current data: fraction of its non-add ops
  // whose target path exists. Adds are always applicable, so they don't count.
  function opsApplicable(ops, data) {
    let total=0, ok=0;
    for (const op of ops) {
      if (op.type==='add') continue;
      total++;
      if (op.type==='rename') { const p=pathGet(data, op.parent); if (p && typeof p==='object' && (op.from in p)) ok++; }
      else if (pathExists(data, op.path)) ok++;
    }
    return total===0 ? 1 : ok/total;
  }

  function recordEditFromModal(ns, url, method, originalRaw, editedRaw) {
    let before, after;
    try { before=JSON.parse(originalRaw); after=JSON.parse(editedRaw); } catch { return; } // JSON-only
    const ops=classifyOps(diffJson(before, after));
    if (!ops.length) return;
    const entry={ id:'e'+Date.now().toString(36)+Math.random().toString(36).slice(2,6), ts:Date.now(), ns, url, method, ops, summary:ops.map(o=>o.display).join(', ') };
    state.editMemory.unshift(entry);
    if (state.editMemory.length>EDIT_MEM_MAX) state.editMemory.length=EDIT_MEM_MAX;
    saveEditMemory(state.editMemory);
    renderEditMemoryList();
  }

  // Normalized endpoint identity: host + pathname, ignoring the query string and
  // hash (query params vary per call; the endpoint is what makes two requests
  // "the same API"). Relative URLs are resolved against the current page.
  function endpointKey(url) {
    try { const u=new URL(url, location.href); return u.host + u.pathname; }
    catch { return String(url||'').split('?')[0].split('#')[0]; }
  }

  // ── Suggestion chips inside the intercept modals ──────────────────────────────
  function renderEditSuggestions(ns) {
    const cont=$(ns==='req'?'dt-req-edit-suggest':'dt-res-edit-suggest');
    if (!cont) return;
    const edId=ns==='req'?'dt-req-ed':'dt-res-ed';
    let data; try { data=JSON.parse($(edId).value); } catch { cont.style.display='none'; cont.innerHTML=''; return; }
    // Only suggest edits recorded on THIS same endpoint and same direction
    // (a request-body edit never makes sense on a response, and vice-versa).
    const curUrl = ns==='req' ? (state.currentReq && state.currentReq.url) : (state.currentRes && state.currentRes.url);
    const curKey = endpointKey(curUrl);
    const matches=[];
    for (const e of state.editMemory) {
      if (e.ns !== ns || endpointKey(e.url) !== curKey) continue;
      if (opsApplicable(e.ops, data) >= 0.5) matches.push(e);
      if (matches.length>=4) break;
    }
    if (!matches.length) { cont.style.display='none'; cont.innerHTML=''; return; }
    cont.style.display='';
    cont.innerHTML=`<div class="dt-es-label">Apply a recent edit</div>` +
      matches.map(m=>`<button class="dt-es-chip" data-es-id="${m.id}" title="${escHtml(m.summary)}"><span class="dt-es-chip-txt">${escHtml(truncate(m.summary,64))}</span><span class="dt-es-apply">Apply</span></button>`).join('');
    cont.querySelectorAll('.dt-es-chip').forEach(btn=>btn.addEventListener('click',()=>applyEditToEditor(ns, btn.dataset.esId)));
  }
  function applyEditToEditor(ns, id) {
    const entry=state.editMemory.find(e=>e.id===id); if (!entry) return;
    const edId=ns==='req'?'dt-req-ed':'dt-res-ed', sk=ns==='req'?'reqSearch':'resSearch';
    let data; try { data=JSON.parse($(edId).value); } catch { return; }
    const { data:out, applied }=applyOps(entry.ops, data);
    $(edId).value=JSON.stringify(out, null, 2);
    updateBadge(edId);
    renderHL(edId, sk, state[sk].term||'');
    showInterceptToast(applied ? `Applied ${applied} change${applied!==1?'s':''}` : 'No matching fields to change', applied>0);
    renderEditSuggestions(ns);
  }

  // ── Management list (Network panel) ───────────────────────────────────────────
  function memTimeAgo(ts) { const s=Math.max(0,Math.round((Date.now()-ts)/1000)); if (s<60) return s+'s ago'; const m=Math.round(s/60); if (m<60) return m+'m ago'; const h=Math.round(m/60); if (h<24) return h+'h ago'; return Math.round(h/24)+'d ago'; }
  function renderEditMemoryList() {
    const list=$('dt-edit-mem-list'); if (!list) return;
    const clearBtn=$('dt-edit-mem-clear'), countEl=$('dt-edit-mem-count');
    if (countEl) countEl.textContent=state.editMemory.length ? String(state.editMemory.length) : '';
    if (!state.editMemory.length) {
      list.innerHTML=`<div class="dt-edit-mem-empty">No edits recorded yet. Edit a request or response body in the intercept modal and click Send — the change is detected and saved here.</div>`;
      if (clearBtn) clearBtn.style.display='none';
      return;
    }
    if (clearBtn) clearBtn.style.display='';
    list.innerHTML=state.editMemory.map(e=>{
      let path=e.url; try { path=new URL(e.url, location.href).pathname; } catch {}
      return `<div class="dt-edit-mem-item">
        <div class="dt-edit-mem-main">
          <div class="dt-edit-mem-sum">${escHtml(truncate(e.summary,90))}</div>
          <div class="dt-edit-mem-meta"><span class="dt-edit-mem-ns dt-edit-mem-ns-${e.ns}">${e.ns==='req'?'REQ':'RES'}</span> ${escHtml(e.method)} <span class="dt-edit-mem-path">${escHtml(truncate(path,42))}</span> · ${memTimeAgo(e.ts)}</div>
        </div>
        <button class="dt-edit-mem-del" data-mem-del="${e.id}" title="Delete this entry">${icon('x',12,2.2)}</button>
      </div>`;
    }).join('');
    list.querySelectorAll('[data-mem-del]').forEach(b=>b.addEventListener('click',()=>deleteEditMemory(b.dataset.memDel)));
  }
  function deleteEditMemory(id) { state.editMemory=state.editMemory.filter(e=>e.id!==id); saveEditMemory(state.editMemory); renderEditMemoryList(); }
  function clearEditMemory() { state.editMemory=[]; saveEditMemory(state.editMemory); renderEditMemoryList(); }

  function removeFromQueue(key,item) { const i=state[key].indexOf(item);if(i!==-1)state[key].splice(i,1);updateQueueUI(key==='pendingReqs'?'req':'res'); }
  // Escapes quotes too — escHtml output is routinely interpolated into HTML
  // ATTRIBUTES (value="...", title="...") with network-derived strings; a `"`
  // in a captured URL/header would otherwise break out of the attribute and
  // allow attribute injection into this (privileged) userscript's UI.
  function escHtml(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
  // Shared by Monitor (here) and the Recorder plugin (via ctx) for the
  // labeled "headers/body" detail blocks both panels render.
  function schemaBlock(label, contentHtml) {
    return `<div class="dt-rec-schema-block"><div class="dt-rec-schema-label">${escHtml(label)}</div><div class="dt-rec-schema-pre">${contentHtml}</div></div>`;
  }
  // Shared by the Base URL plugin and the Recorder plugin (via ctx) — kept
  // here (rather than living in Devtools_baseurl.js) because ctx is built
  // once before any plugin factory runs, so a plugin can't hand a function
  // to ctx in time for other plugins in that same registration pass to use.
  function getGroupHosts(group) {
    const hosts = new Set();
    (group.entries || []).forEach(e => {
      if (!e.url) return;
      try {
        const u = new URL(e.url.includes('://') ? e.url : 'http://' + e.url);
        hosts.add(u.host);
      } catch {}
    });
    return hosts;
  }

  // ─── Framework-internal request detection ─────────────────────────────────────
  // Next.js (App Router) drives navigation, prefetch, and Server Actions through
  // its OWN fetch calls, marked with these request headers. They are NOT the
  // page's API calls — a Server Action POSTs to the current page URL and expects
  // a streamed `text/x-component` RSC payload back, so intercepting/holding/
  // mocking one corrupts Next's client runtime (seen as "requestData is null").
  // We pass them straight through, untouched and uncaptured, so the interceptor
  // only ever acts on the app's real data requests. Matched on headers (works
  // for both the fetch and XHR paths); response-side RSC is also skipped by
  // content-type below.
  const FRAMEWORK_REQ_HEADERS = ['rsc','next-router-prefetch','next-router-state-tree','next-action','next-url'];
  // Read a header value case-insensitively from either a Headers instance or a
  // plain object, so the value-based signals below work on both fetch and XHR
  // header shapes. Returns '' when absent.
  function readHeader(headers, name) {
    try {
      if (headers instanceof realWindow.Headers) return headers.get(name) || '';
      if (headers && typeof headers === 'object') {
        const want = name.toLowerCase();
        for (const k of Object.keys(headers)) if (k.toLowerCase() === want) return String(headers[k] ?? '');
      }
    } catch {}
    return '';
  }
  // A "framework internal" request is one Next.js's client runtime issues and
  // consumes itself (RSC/Server Action/prefetch), marked by the headers above.
  // Intercepting/holding/mutating one corrupts Next's runtime ("requestData is
  // null"), so these skip the intercept path entirely. Detection is header-only
  // and unchanged — the request-modification flow for everything else is exactly
  // as it was.
  function isFrameworkInternalReq(headers) {
    if (!headers) return false;
    try {
      if (headers instanceof realWindow.Headers) return FRAMEWORK_REQ_HEADERS.some(h => headers.has(h));
      if (typeof headers === 'object') {
        const keys = Object.keys(headers).map(k => k.toLowerCase());
        return FRAMEWORK_REQ_HEADERS.some(h => keys.includes(h));
      }
    } catch {}
    return false;
  }
  // Broader check used ONLY to disable Mock Fail (never to skip interception).
  // A request that expects a streamed text/x-component (RSC) or an HTML document
  // — an RSC navigation (`?_rsc=`), an RSC/prefetch fetch, or a navigation/
  // prefetch request — crashes the page if answered with a fabricated JSON
  // failure. Such requests still go through the normal modal and stay fully
  // editable; only the "Mock Fail" button is turned off for them.
  function isMockUnsafeReq(url, headers) {
    try { if (url && /[?&]_rsc=/.test(url)) return true; } catch {}
    if (isFrameworkInternalReq(headers)) return true;
    try {
      if (readHeader(headers, 'accept').toLowerCase().includes('text/x-component')) return true;
      if (readHeader(headers, 'sec-fetch-dest').toLowerCase() === 'document') return true;
      if (readHeader(headers, 'sec-purpose').toLowerCase().includes('prefetch')) return true;
      if (readHeader(headers, 'purpose').toLowerCase() === 'prefetch') return true;
    } catch {}
    return false;
  }

  // ─── Next.js Server Actions ───────────────────────────────────────────────────
  // A Server Action is the one framework request worth intercepting: the page
  // POSTs its arguments to the FE server (header `Next-Action: <id>`), the FE
  // server talks to the real backend, and answers with an RSC ("Flight")
  // payload the Next client decodes into the action's return value.
  //
  // Aborting it or answering with plain JSON can't simulate a backend failure:
  // Next 15/16 throw "An unexpected response was received from the server" and
  // Next 14 resolves the action with `undefined` — either way the page crashes
  // unless it happens to catch that. What the page would really see when the
  // backend fails is a VALID Flight response whose result is the error object
  // the action returns (or a thrown-error row). So for actions, "Mock Result"
  // fabricates exactly that, and "Hang" replaces Abort (never answers, for
  // testing pending/loading UI without crashing).
  //
  // Response root row, per Next's server-action reducer:
  //   Next ≥ 15: 0:{"a":<result>,"f":""}         (f "" = no UI/router update)
  //   Next ≤ 14: 0:[<result>,["",null]]          ([result, [buildId, flightData]])
  // A thrown error is `"a":"$@1"` plus `1:E{"digest":…}` — the production
  // client only reads `digest`, exactly like a real server-side throw.
  // Real action responses are also read (never modified) to learn each
  // action's actual result shape, which prefills the mock editor.
  function serverActionId(headers) { return readHeader(headers, 'next-action'); }
  const ACTION_RESULTS_KEY = 'next.actionResults';
  const ACTION_RESULTS_MAX = 40;
  let _learnedActionForm = null; // 'object' | 'array', from a real response on this page
  function nextActionRootForm() {
    if (_learnedActionForm) return _learnedActionForm;
    const major = parseInt(String((realWindow.next && realWindow.next.version) || ''), 10);
    return major && major < 15 ? 'array' : 'object';
  }
  function actionResultStoreKey(actionId) { return location.origin + '|' + actionId; }
  function loadActionResult(actionId) {
    const all = Store.get(ACTION_RESULTS_KEY, {});
    return (all && all[actionResultStoreKey(actionId)]) || null;
  }
  function saveActionResult(actionId, entry) {
    let all = Store.get(ACTION_RESULTS_KEY, {});
    if (!all || typeof all !== 'object') all = {};
    all[actionResultStoreKey(actionId)] = { ...entry, at: Date.now() };
    const keys = Object.keys(all);
    if (keys.length > ACTION_RESULTS_MAX) keys.sort((a, b) => (all[a].at || 0) - (all[b].at || 0)).slice(0, keys.length - ACTION_RESULTS_MAX).forEach(k => delete all[k]);
    Store.set(ACTION_RESULTS_KEY, all);
  }
  // Flight rows are `<hex id>:<payload>` lines; model rows are JSON.
  function parseFlightRows(text) {
    const rows = new Map();
    for (const line of text.split('\n')) {
      const m = /^([0-9a-f]+):(.*)$/.exec(line);
      if (m) rows.set(parseInt(m[1], 16), m[2]);
    }
    return rows;
  }
  // Best-effort decode for DISPLAY: follows "$1"/"$@1" references to JSON rows
  // and un-escapes "$$"; other special values ($D dates, $n bigints, …) stay as
  // their raw strings.
  function decodeFlightValue(v, rows, depth) {
    if (typeof v === 'string') {
      if (v[0] !== '$') return v;
      if (v === '$undefined') return undefined;
      if (v.startsWith('$$')) return v.slice(1);
      const ref = /^\$@?([0-9a-f]+)$/.exec(v);
      const raw = ref && rows.get(parseInt(ref[1], 16));
      if (raw && depth < 10 && /^[[{"0-9tfn-]/.test(raw)) { try { return decodeFlightValue(JSON.parse(raw), rows, depth + 1); } catch {} }
      return v;
    }
    if (Array.isArray(v)) return v.map(x => decodeFlightValue(x, rows, depth + 1));
    if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = decodeFlightValue(v[k], rows, depth + 1); return o; }
    return v;
  }
  function encodeFlightValue(v) {
    if (v === undefined) return '$undefined';
    if (typeof v === 'string') return v[0] === '$' ? '$' + v : v;
    if (Array.isArray(v)) return v.map(encodeFlightValue);
    if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = encodeFlightValue(v[k]); return o; }
    return v;
  }
  // Must be called synchronously when the response arrives (before Next reads
  // the body) — it tees the body with clone().
  function learnServerActionResponse(actionId, res) {
    let copy;
    try {
      if (!(res.headers.get('content-type') || '').startsWith('text/x-component') || res.headers.get('x-action-redirect')) return;
      copy = res.clone();
    } catch { return; }
    copy.text().then(text => {
      const rows = parseFlightRows(text);
      let root; try { root = JSON.parse(rows.get(0)); } catch { return; }
      if (!root || typeof root !== 'object') return;
      _learnedActionForm = Array.isArray(root) ? 'array' : 'object';
      const a = Array.isArray(root) ? root[0] : root.a;
      const ref = typeof a === 'string' && /^\$@([0-9a-f]+)$/.exec(a);
      const refRow = ref ? rows.get(parseInt(ref[1], 16)) || '' : '';
      if (refRow[0] === 'E') { saveActionResult(actionId, { kind: 'throw' }); return; }
      const value = decodeFlightValue(a, rows, 0);
      const json = value === undefined ? 'undefined' : JSON.stringify(value, null, 2);
      if (json && json.length <= 50000) saveActionResult(actionId, { kind: 'return', json });
    }).catch(() => {});
  }
  // mock: { kind: 'return', value } | { kind: 'throw', message }
  function buildServerActionResponse(mock) {
    const form = nextActionRootForm();
    const root = a => JSON.stringify(form === 'array' ? [a, ['', null]] : { a, f: '' });
    const rows = mock.kind === 'throw'
      ? [`0:${root('$@1')}`, `1:E${JSON.stringify({ digest: 'DEVTOOLS_MOCK', message: mock.message || 'Server action failed (mocked by DevTools)', stack: [], env: 'Server' })}`]
      : [`0:${root(encodeFlightValue(mock.value))}`];
    return new realWindow.Response(rows.join('\n') + '\n', { status: 200, headers: { 'content-type': 'text/x-component' } });
  }

  // ─── Intercept checks ─────────────────────────────────────────────────────────
  function shouldIntercept(ns,url,method){
    // Plugins can veto interception entirely (e.g. Bench, while a benchmark run
    // is in flight — its own fetch calls must never be edited/queued).
    if (plugins.some(p => p.suppressIntercept && p.suppressIntercept())) return false;
    const s=state[ns];if(!s.enabled)return false;if(!s.methods.includes(method.toUpperCase()))return false;if(s.mode==='manual'&&s.urlRegex){try{return new RegExp(s.urlRegex).test(url);}catch{return false;}}return true;
  }
  function shouldInterceptReq(url,method){return shouldIntercept('req',url,method);}
  function shouldInterceptRes(url,method){return shouldIntercept('res',url,method);}

  // ─── Keyboard shortcuts (quick intercept toggles) ─────────────────────────────
  // Each entry is a hotkey the user can trigger from anywhere on the page. The
  // labels/hints are reused verbatim by the Settings > Keyboard Shortcuts UI.
  const KEYBIND_DEFS = [
    { id:'toggleBoth',    label:'Toggle Intercept (Request + Response)', def:'Alt+Q' },
    { id:'toggleReq',     label:'Toggle Request Intercept',              def:'Alt+W' },
    { id:'toggleRes',     label:'Toggle Response Intercept',             def:'Alt+A' },
    // Momentary: interception is forced on only while the combo is held down,
    // then reverts — the enable toggles are never changed. See beginHold/endHold.
    // `sides` selects which interceptor(s) the hold forces on.
    { id:'holdIntercept', label:'Hold to Intercept (Request + Response)', def:'Alt+S', hold:true, sides:{req:true,  res:true } },
    { id:'holdReq',       label:'Hold to Intercept Request',             def:'Alt+D', hold:true, sides:{req:true,  res:false} },
    { id:'holdRes',       label:'Hold to Intercept Response',            def:'Alt+F', hold:true, sides:{req:false, res:true } },
  ];

  // Physical-key name for a KeyboardEvent, derived from e.code so the combo is
  // stable across layouts and unaffected by Alt producing special characters
  // (e.g. Alt+I emits a dead key on some layouts, but e.code stays "KeyI").
  function keyNameFromEvent(e) {
    const c = e.code || '';
    if (/^Key[A-Z]$/.test(c))    return c.slice(3);          // KeyI  -> I
    if (/^Digit\d$/.test(c))     return c.slice(5);          // Digit1 -> 1
    if (/^Numpad\d$/.test(c))    return 'Num' + c.slice(6);  // Numpad1 -> Num1
    if (/^F\d{1,2}$/.test(c))    return c;                   // F1..F12
    if (c === 'Space')           return 'Space';
    if (c === 'Enter')           return 'Enter';
    if (c === 'Backslash')       return '\\';
    if (c === 'Slash')           return '/';
    if (c.startsWith('Arrow'))   return c;                   // ArrowUp, ...
    // Fall back to the logical key for anything we don't special-case.
    const k = e.key || '';
    return k.length === 1 ? k.toUpperCase() : k;
  }

  // Build a normalized combo string ("Alt+Shift+I") from an event. Returns null
  // if only modifier keys are held (nothing to bind yet).
  function comboFromEvent(e) {
    const key = e.key;
    if (key === 'Control' || key === 'Alt' || key === 'Shift' || key === 'Meta') return null;
    const parts = [];
    if (e.ctrlKey)  parts.push('Ctrl');
    if (e.altKey)   parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    if (e.metaKey)  parts.push('Meta');
    parts.push(keyNameFromEvent(e));
    return parts.join('+');
  }

  // Apply an interceptor on/off. "Temporary" by default: the flag only persists
  // to storage when that namespace's Persist toggle is on — mirroring how the
  // Network panel's own enable checkbox behaves.
  function setInterceptorEnabled(ns, on) {
    state[ns].enabled = on;
    if (state[ns].persist) Store.set(ns + '.enabled', on);
    syncNetworkPanel();
  }

  function runKeybind(id) {
    if (id === 'toggleReq') {
      setInterceptorEnabled('req', !state.req.enabled);
      showInterceptToast(`Request intercept ${state.req.enabled ? 'ON' : 'OFF'}`, state.req.enabled);
    } else if (id === 'toggleRes') {
      setInterceptorEnabled('res', !state.res.enabled);
      showInterceptToast(`Response intercept ${state.res.enabled ? 'ON' : 'OFF'}`, state.res.enabled);
    } else if (id === 'toggleBoth') {
      // If either side is currently on, turn both off; otherwise turn both on.
      const turnOn = !(state.req.enabled || state.res.enabled);
      setInterceptorEnabled('req', turnOn);
      setInterceptorEnabled('res', turnOn);
      showInterceptToast(`Intercept ${turnOn ? 'ON' : 'OFF'} · Request + Response`, turnOn);
    }
  }

  // ── Momentary "hold to intercept" ─────────────────────────────────────────────
  // While held, force BOTH interceptors on without persisting; on release, put
  // enabled flags back exactly as they were. Triggered by a hold-type keybind
  // (key held down) or by pressing-and-holding the Network panel's Hold button.
  let _holdState = null; // { prevReq, prevRes, comboParts:[] } while active
  function beginHold(comboParts, sides) {
    if (_holdState) return; // already holding (keydown auto-repeat)
    sides = sides || { req: true, res: true };
    _holdState = { prevReq: state.req.enabled, prevRes: state.res.enabled, comboParts: comboParts || [] };
    if (sides.req) state.req.enabled = true;
    if (sides.res) state.res.enabled = true;
    syncNetworkPanel(); // NOTE: no Store.set — the hold must never persist
    const label = sides.req && sides.res ? 'Request + Response' : sides.req ? 'Request' : 'Response';
    showInterceptToast(`Hold intercept · ${label}`, true);
  }
  function endHold() {
    if (!_holdState) return;
    state.req.enabled = _holdState.prevReq;
    state.res.enabled = _holdState.prevRes;
    _holdState = null;
    syncNetworkPanel();
    showInterceptToast('Hold released', false);
  }
  // Normalized name of the key released in a keyup (modifiers included), so we
  // can tell when any part of the held chord has been let go.
  function releasedKeyName(e) {
    if (e.key === 'Control') return 'Ctrl';
    if (e.key === 'Alt')     return 'Alt';
    if (e.key === 'Shift')   return 'Shift';
    if (e.key === 'Meta')    return 'Meta';
    return keyNameFromEvent(e);
  }

  function handleGlobalHotkey(e) {
    // While the settings UI is recording a new combo, its own capture handler
    // owns the keyboard — don't also fire the (possibly matching) live binding.
    if (state._captureKeybind) return;
    const combo = comboFromEvent(e);
    if (!combo) return;
    for (const def of KEYBIND_DEFS) {
      if (!state.keybinds[def.id] || state.keybinds[def.id] !== combo) continue;
      e.preventDefault();
      e.stopPropagation();
      // beginHold() self-guards against keydown auto-repeat; toggles must ignore
      // it explicitly, or holding the key would flip the state on every repeat.
      if (def.hold) beginHold(combo.split('+'), def.sides);
      else if (!e.repeat) runKeybind(def.id);
      return;
    }
  }
  // Releasing ANY key that's part of the held chord ends the momentary hold.
  function handleGlobalHotkeyUp(e) {
    if (!_holdState) return;
    if (_holdState.comboParts.includes(releasedKeyName(e))) endHold();
  }

  // ─── Toast (hotkey feedback) ──────────────────────────────────────────────────
  // Self-contained colors (not theme tokens) so it reads on any host page. Kept
  // out of #dt-sidebar because that element carries a transform and can sit
  // off-screen; the toast lives at the document root instead.
  let _toastEl = null, _toastTimer = null;
  function showInterceptToast(msg, on) {
    if (!_toastEl) {
      _toastEl = document.createElement('div');
      _toastEl.id = 'dt-hotkey-toast';
      rootMount().appendChild(_toastEl);
    }
    _toastEl.innerHTML = `<span class="dt-hotkey-toast-dot${on ? ' on' : ''}"></span>${escHtml(msg)}`;
    _toastEl.classList.add('show');
    clearTimeout(_toastTimer);
    _toastTimer = setTimeout(() => _toastEl.classList.remove('show'), 1600);
  }

  function queueReq(url,method,headers,body,extra){return new Promise((resolve,reject)=>{const req={url,method,headers,body,...(extra||{}),resolve,reject};state.pendingReqs.push(req);updateQueueUI('req');showNextModal();});}

  // ─── Mock failure response ("Mock Fail" in the request modal) ─────────────────
  // Instead of terminating an intercepted request (Abort → the page sees a
  // network error), Mock Fail answers it with a fabricated failure response.
  // Body resolution, most specific first: matching Base URL entry override →
  // that entry's group override → the global default from the Network panel →
  // built-in fallback. An entry matches when its host equals the request's host.
  const MOCK_FAIL_FALLBACK_BODY = '{"success":false,"error":"Request failed (mocked by DevTools)"}';
  const MOCK_STATUS_TEXT = {400:'Bad Request',401:'Unauthorized',403:'Forbidden',404:'Not Found',408:'Request Timeout',409:'Conflict',422:'Unprocessable Entity',429:'Too Many Requests',500:'Internal Server Error',502:'Bad Gateway',503:'Service Unavailable',504:'Gateway Timeout'};
  // Clamp to [200,599]: the Response constructor (fetch path) rejects anything
  // outside that range, and sub-200 "statuses" aren't meaningful for mocking a
  // finished HTTP response anyway.
  function mockFailStatus() {
    const n = parseInt(state.req.mockStatus, 10);
    return (n >= 200 && n <= 599) ? n : 500;
  }
  // 204/205/304 forbid a body — the Response constructor throws if you pass one.
  const NULL_BODY_STATUSES = new Set([204, 205, 304]);
  // Build the fetch Response for a mock WITHOUT ever throwing. A raw
  // `new Response(body,{status})` throws on null-body statuses and out-of-range
  // codes; an uncaught throw here rejects the whole fetch, so the page sees a
  // network error / null instead of the mocked response the user configured.
  function buildMockFetchResponse(m) {
    const body = NULL_BODY_STATUSES.has(m.status) ? null : m.body;
    try {
      return new realWindow.Response(body, { status: m.status, statusText: m.statusText, headers: m.headers });
    } catch (e) {
      console.warn('[DevTools] Mock Fail: invalid status/body, serving 500 instead:', e);
      try { return new realWindow.Response(m.body, { status: 500, statusText: 'Internal Server Error', headers: m.headers }); }
      catch { return new realWindow.Response(m.body || ''); }
    }
  }
  // Generic mock used by the request modal's Abort button — a fixed failure,
  // never the user's custom code/message/body (see resolveMockFailure(generic)).
  const MOCK_ABORT_BODY = '{"success":false,"error":"Request aborted"}';
  // Substitute {{code}}/{{message}} placeholders in a mock body just before it
  // becomes the response. Applied in both hard and soft modes; the RAW body
  // (placeholders intact) is what gets stored/deduped/refilled by history.
  function applyMockTemplate(body, { code, message } = {}) {
    return String(body == null ? '' : body)
      .replace(/\{\{code\}\}/g, code == null ? '' : String(code))
      .replace(/\{\{message\}\}/g, message == null ? '' : String(message));
  }
  // Find the enabled Base URL group whose host matches this URL, if any — the
  // source of the group-level Mock Fail default (see collectMockCandidates).
  function matchMockOverride(url) {
    try {
      const host = new URL(url, location.href).host;
      for (const g of ((state.baseUrl && state.baseUrl.groups) || [])) {
        if (g.enabled === false) continue;
        for (const e of (g.entries || [])) {
          if (!e.url) continue;
          let h; try { h = new URL(e.url.includes('://') ? e.url : 'http://' + e.url).host; } catch { continue; }
          if (h === host) return { group: g, entry: e };
        }
      }
    } catch {}
    return { group: null, entry: null };
  }
  // The fixed generic mock served when the request modal's Abort answers a
  // request (a 500 "Request aborted") — never the user's custom fields.
  function resolveMockFailure() {
    const code = '', message = 'Request aborted';
    return {
      status: 500, editStatus: 500, statusText: MOCK_STATUS_TEXT[500] || 'Error',
      mode: 'hard', code, message, rawBody: MOCK_ABORT_BODY,
      body: applyMockTemplate(MOCK_ABORT_BODY, { code, message }),
      headers: { 'content-type': 'application/json' },
    };
  }
  // Endpoint key for per-endpoint history: METHOD + ' ' + pathname (query
  // stripped) so the same route reuses its shortcuts regardless of params.
  function mockEndpointKey(method, url) {
    let path;
    try { path = new URL(url, location.href).pathname; } catch { path = String(url || '').split('?')[0]; }
    return (method || 'GET').toUpperCase() + ' ' + path;
  }
  // Record an applied mock under its endpoint, storing the RAW body/fields.
  // Distinct only: two entries with identical raw template + code + message +
  // mode + status collapse to one (ts aside). Cap ~10, newest first.
  function recordMockHistory(method, url, mock) {
    if (!mock || mock.generic) return;
    const key = mockEndpointKey(method, url);
    const entry = { status: mock.editStatus, code: mock.code || '', message: mock.message || '', body: mock.rawBody || '', mode: mock.mode || 'hard', ts: Date.now() };
    const list = (state.req.mockHistory[key] || []).slice();
    const dup = list.some(e => e.body === entry.body && (e.code || '') === entry.code && (e.message || '') === entry.message && (e.mode || 'hard') === entry.mode && e.status === entry.status);
    if (dup) return;
    list.unshift(entry);
    if (list.length > 10) list.length = 10;
    state.req.mockHistory[key] = list;
    Store.setSoon('req.mockHistory', state.req.mockHistory);
    syncNetworkPanel();
  }

  // ─── Mock Fail picker (secondary modal) ─────────────────────────────────────
  // Clicking "Mock Fail" in the request modal opens a picker listing every
  // candidate failure for the endpoint, in priority order:
  //   Per-URL (API Docs endpoint mocks — or History when the URL isn't
  //   documented) → Group default → Generic global.
  // Clicking a row simulates that failure; rows can be edited (except History,
  // which is read-only) and deleted, individually or in bulk.
  const recorderPluginRef = () => plugins.find(p => p.id === 'recorder');
  // Turn a plain {status,code,message,body,mode} field set into the served mock.
  function buildMock(f) {
    const mode = f.mode === 'soft' ? 'soft' : 'hard';
    const n = parseInt(f.status, 10);
    const editStatus = (n >= 200 && n <= 599) ? n : 500;
    const status = mode === 'soft' ? 200 : editStatus;
    const code = f.code || '', message = f.message || '';
    const rawBody = (f.body || '').trim() || MOCK_FAIL_FALLBACK_BODY;
    return {
      status, editStatus, statusText: MOCK_STATUS_TEXT[status] || (mode === 'soft' ? 'OK' : 'Error'),
      mode, code, message, rawBody,
      body: applyMockTemplate(rawBody, { code, message }),
      headers: { 'content-type': 'application/json' },
    };
  }
  function globalMockFields() {
    return { status: mockFailStatus(), code: state.req.mockCode || '', message: state.req.mockMessage || '', body: (state.req.mockBody || '').trim(), mode: state.req.mockFailMode === 'soft' ? 'soft' : 'hard' };
  }
  // over[k] wins when non-empty, else fall back to base[k] — so a group that
  // only sets a message inherits the rest of the generic default.
  function mergeFields(base, over) {
    const pick = (k) => { const v = over[k]; return (v != null && String(v).trim() !== '') ? v : base[k]; };
    return { status: pick('status'), code: pick('code'), message: pick('message'), body: pick('body'), mode: pick('mode') };
  }
  function collectMockCandidates(url, method) {
    const out = [];
    const rec = recorderPluginRef();
    const glob = globalMockFields();
    // 1. Per-URL (API Docs) mocks, else History fallback when undocumented.
    let epMocks = [], documented = false;
    if (rec && rec.getEndpointMocks) {
      epMocks = rec.getEndpointMocks(url, method) || [];
      documented = rec.isEndpointDocumented ? rec.isEndpointDocumented(url, method) : false;
    }
    if (epMocks.length) {
      epMocks.forEach(m => out.push({ source: 'endpoint', label: 'Per-URL', editable: true, fields: { status: m.status, code: m.code, message: m.message, body: m.body, mode: m.mode }, ref: { kind: 'endpoint', id: m.id } }));
    } else if (!documented) {
      (state.req.mockHistory[mockEndpointKey(method, url)] || []).forEach(h =>
        out.push({ source: 'history', label: 'History', editable: false, fields: { status: h.status, code: h.code, message: h.message, body: h.body, mode: h.mode }, ref: { kind: 'history', ts: h.ts } }));
    }
    // 2. Group default.
    const { group } = matchMockOverride(url);
    if (group && (group.mockBody || group.mockCode || group.mockMessage || group.mockFailMode || group.mockStatus)) {
      out.push({ source: 'group', label: 'Group', editable: true, fields: mergeFields(glob, { status: group.mockStatus, code: group.mockCode, message: group.mockMessage, body: (group.mockBody || '').trim(), mode: group.mockFailMode }), ref: { kind: 'group', groupId: group.id } });
    }
    // 3. Generic global.
    out.push({ source: 'global', label: 'Generic', editable: true, fields: glob, ref: { kind: 'global' } });
    return out;
  }
  function deleteMockCandidate(url, method, ref) {
    const rec = recorderPluginRef();
    if (ref.kind === 'endpoint') { if (rec && rec.deleteEndpointMock) rec.deleteEndpointMock(url, method, ref.id); }
    else if (ref.kind === 'history') {
      const k = mockEndpointKey(method, url);
      state.req.mockHistory[k] = (state.req.mockHistory[k] || []).filter(h => h.ts !== ref.ts);
      Store.setSoon('req.mockHistory', state.req.mockHistory);
    } else if (ref.kind === 'group') {
      const g = (state.baseUrl.groups || []).find(x => x.id === ref.groupId);
      if (g) { g.mockBody = ''; g.mockCode = ''; g.mockMessage = ''; g.mockFailMode = ''; g.mockStatus = ''; Store.set('baseurl.groups', state.baseUrl.groups); }
    } else if (ref.kind === 'global') {
      state.req.mockCode = ''; state.req.mockMessage = ''; state.req.mockBody = ''; state.req.mockFailMode = 'hard';
      Store.setSoon('req.mockCode', ''); Store.setSoon('req.mockMessage', ''); Store.setSoon('req.mockBody', ''); Store.setSoon('req.mockFailMode', 'hard');
      syncNetworkPanel();
    }
  }
  // Persist an edited field set back to its source (History is never editable).
  function saveMockCandidate(url, method, ref, fields) {
    const rec = recorderPluginRef();
    if (ref.kind === 'endpoint') { if (rec && rec.updateEndpointMock) rec.updateEndpointMock(url, method, ref.id, fields); }
    else if (ref.kind === 'group') {
      const g = (state.baseUrl.groups || []).find(x => x.id === ref.groupId);
      if (g) { g.mockStatus = fields.status; g.mockCode = fields.code; g.mockMessage = fields.message; g.mockBody = fields.body; g.mockFailMode = fields.mode; Store.set('baseurl.groups', state.baseUrl.groups); }
    } else if (ref.kind === 'global') {
      state.req.mockStatus = (() => { const n = parseInt(fields.status, 10); return (n >= 200 && n <= 599) ? n : 500; })();
      state.req.mockCode = fields.code; state.req.mockMessage = fields.message; state.req.mockBody = fields.body; state.req.mockFailMode = fields.mode === 'soft' ? 'soft' : 'hard';
      ['mockStatus', 'mockCode', 'mockMessage', 'mockBody', 'mockFailMode'].forEach(k => Store.setSoon('req.' + k, state.req[k]));
      syncNetworkPanel();
    }
  }

  let _mockPick = null; // { req, overlay } while the picker is open
  function openMockPicker(req, reqOverlay) {
    _mockPick = { req, overlay: reqOverlay, selected: new Set() };
    const ov = $('dt-mockpick-overlay');
    const epLabel = $('dt-mockpick-endpoint');
    if (epLabel) epLabel.textContent = `${req.method} ${(() => { try { return new URL(req.url, location.href).pathname; } catch { return req.url; } })()}`;
    renderMockPicker();
    ov.classList.add('visible');
  }
  function closeMockPicker() { const ov = $('dt-mockpick-overlay'); if (ov) ov.classList.remove('visible'); _mockPick = null; }
  function applyMockCandidate(fields) {
    if (!_mockPick) return;
    const { req, overlay } = _mockPick;
    const mock = buildMock(fields);
    closeMockPicker();
    if (overlay) overlay.classList.remove('visible');
    removeFromQueue('pendingReqs', req);
    recordMockHistory(req.method, req.url, mock);
    req.resolve({ mock });
    showNextModal();
  }
  function renderMockPicker() {
    if (!_mockPick) return;
    const { req, selected } = _mockPick;
    const list = $('dt-mockpick-list');
    if (!list) return;
    const cands = collectMockCandidates(req.url, req.method);
    list.innerHTML = '';
    cands.forEach((c, i) => {
      const f = c.fields;
      const badge = f.mode === 'soft' ? '200·soft' : String((() => { const n = parseInt(f.status, 10); return (n >= 200 && n <= 599) ? n : 500; })());
      const desc = [f.code, f.message || (f.body || '').replace(/\s+/g, ' ').trim()].filter(Boolean).join(' · ').slice(0, 52) || '(default body)';
      const rid = c.ref.kind + ':' + (c.ref.id || c.ref.ts || c.ref.groupId || '');
      const row = document.createElement('div');
      row.className = 'dt-mockpick-row';
      row.innerHTML = `
        <input type="checkbox" class="dt-mockpick-check" ${selected.has(rid) ? 'checked' : ''}>
        <button class="dt-mockpick-apply" type="button" title="Simulate this failure">
          <span class="dt-mockpick-tag dt-mockpick-tag-${c.source}">${escHtml(c.label)}</span>
          <span class="dt-mockpick-badge">${escHtml(badge)}</span>
          <span class="dt-mockpick-desc">${escHtml(desc)}</span>
        </button>
        ${c.editable ? `<button class="dt-mockpick-edit" type="button" title="Edit">${icon('tool', 12, 1.9)}</button>` : ''}
        <button class="dt-mockpick-del" type="button" title="Delete">${icon('trash', 12, 1.9)}</button>`;
      row.querySelector('.dt-mockpick-apply').addEventListener('click', () => applyMockCandidate(c.fields));
      row.querySelector('.dt-mockpick-del').addEventListener('click', () => { deleteMockCandidate(req.url, req.method, c.ref); selected.delete(rid); renderMockPicker(); });
      const editBtn = row.querySelector('.dt-mockpick-edit');
      if (editBtn) editBtn.addEventListener('click', () => openMockPickEditor(row, c));
      row.querySelector('.dt-mockpick-check').addEventListener('change', e => { if (e.target.checked) selected.add(rid); else selected.delete(rid); updateMockPickBulk(cands); });
      list.appendChild(row);
    });
    if (!cands.length) { const e = document.createElement('div'); e.className = 'dt-rec-mock-empty'; e.textContent = 'No mocks configured.'; list.appendChild(e); }
    updateMockPickBulk(cands);
  }
  function updateMockPickBulk(cands) {
    const btn = $('dt-mockpick-delsel');
    if (btn) btn.disabled = !_mockPick || _mockPick.selected.size === 0;
  }
  // Inline status/code/message/body/mode form, shared by Edit and Add. Calls
  // onSave({status,code,message,body,mode}); Cancel just re-renders the list.
  function buildMockForm(f, saveLabel, onSave) {
    const form = document.createElement('div');
    form.className = 'dt-rec-mock-form';
    form.innerHTML = `
      <div class="dt-rec-mock-form-row">
        <div class="dt-side-toggle dt-mp-mode">
          <button class="dt-side-btn${f.mode==='soft'?'':' active'}" data-failmode="hard" type="button">Hard</button>
          <button class="dt-side-btn${f.mode==='soft'?' active':''}" data-failmode="soft" type="button">Soft</button>
        </div>
        <input class="dt-mock-status-input dt-mp-status" type="text" inputmode="numeric" maxlength="3" spellcheck="false" placeholder="500">
      </div>
      <input class="dt-baseurl-entry-url dt-mp-code" placeholder="code — fills {{code}}" spellcheck="false" autocomplete="off">
      <input class="dt-baseurl-entry-url dt-mp-msg" placeholder="message — fills {{message}}" spellcheck="false" autocomplete="off">
      <textarea class="dt-baseurl-mock-input dt-mp-body" placeholder='{"success":false,"error":"{{message}}"}' spellcheck="false"></textarea>
      <div class="dt-rec-mock-form-actions">
        <button class="dt-rec-mini-btn dt-mp-save" type="button">${escHtml(saveLabel)}</button>
        <button class="dt-rec-mini-btn dt-mp-cancel" type="button">Cancel</button>
      </div>`;
    form.querySelector('.dt-mp-status').value = f.status != null ? f.status : 500;
    form.querySelector('.dt-mp-code').value = f.code || '';
    form.querySelector('.dt-mp-msg').value = f.message || '';
    form.querySelector('.dt-mp-body').value = f.body || '';
    let mode = f.mode === 'soft' ? 'soft' : 'hard';
    form.querySelectorAll('.dt-mp-mode .dt-side-btn').forEach(b => b.addEventListener('click', () => { mode = b.dataset.failmode; form.querySelectorAll('.dt-mp-mode .dt-side-btn').forEach(x => x.classList.toggle('active', x === b)); }));
    form.querySelector('.dt-mp-cancel').addEventListener('click', () => renderMockPicker());
    form.querySelector('.dt-mp-save').addEventListener('click', () => onSave({
      status: form.querySelector('.dt-mp-status').value, code: form.querySelector('.dt-mp-code').value,
      message: form.querySelector('.dt-mp-msg').value, body: form.querySelector('.dt-mp-body').value, mode,
    }));
    return form;
  }
  // Inline editor row for an editable candidate (endpoint / group / global).
  function openMockPickEditor(row, c) {
    if (!_mockPick) return;
    const { req } = _mockPick;
    const form = buildMockForm(c.fields, 'Save', fields => { saveMockCandidate(req.url, req.method, c.ref, fields); renderMockPicker(); });
    row.replaceWith(form);
  }
  // Add a brand-new per-URL (API Docs endpoint) mock straight from the picker.
  function openMockPickAdd() {
    if (!_mockPick) return;
    const { req } = _mockPick;
    const list = $('dt-mockpick-list');
    if (!list) return;
    const rec = recorderPluginRef();
    const form = buildMockForm({ status: 500, code: '', message: '', body: '', mode: 'hard' }, 'Add', fields => {
      if (rec && rec.addEndpointMock) rec.addEndpointMock(req.url, req.method, fields);
      renderMockPicker();
    });
    list.insertBefore(form, list.firstChild);
    const s = form.querySelector('.dt-mp-status'); if (s) s.focus();
  }
  // A mock body that isn't valid JSON reads back as `null` for any consumer
  // using JSON parsing (fetch .json(), XHR responseType:'json', axios's default
  // JSON transform) — since we serve it with content-type: application/json.
  // That's the most common "the mocked response was null" cause, so flag it in
  // the UI (warn, don't block — a user may deliberately mock non-JSON).
  function updateMockFailureHint() {
    const el = $('dt-req-mock-hint');
    const body = (state.req.mockBody || '').trim();
    let bad = false;
    if (body) { try { JSON.parse(body); } catch { bad = true; } }
    const bodyEl = $('dt-req-mock-body');
    if (bodyEl) bodyEl.classList.toggle('dt-mock-invalid', bad);
    const soft = state.req.mockFailMode === 'soft';
    const statusLabel = soft ? '200 (soft)' : String(mockFailStatus());
    if (el) el.textContent = `${statusLabel} · ${body ? 'custom body' : 'default body'}${bad ? ' · ⚠ invalid JSON' : ''}`;
  }
  // Hard/soft fork. In soft mode the served status is forced to 200, so the
  // status field is greyed out (its value is ignored — see resolveMockFailure).
  function setMockFailMode(mode) {
    state.req.mockFailMode = mode === 'soft' ? 'soft' : 'hard';
    Store.setSoon('req.mockFailMode', state.req.mockFailMode);
    syncNetworkPanel();
  }
  // Refill the Mock Fail fields from a stored history entry — the RAW template
  // (placeholders intact), so it can be edited further before re-applying.
  function fillMockFromHistory(entry) {
    if (!entry) return;
    state.req.mockStatus = entry.status;
    state.req.mockCode = entry.code || '';
    state.req.mockMessage = entry.message || '';
    state.req.mockBody = entry.body || '';
    state.req.mockFailMode = entry.mode === 'soft' ? 'soft' : 'hard';
    Store.setSoon('req.mockStatus', state.req.mockStatus);
    Store.setSoon('req.mockCode', state.req.mockCode);
    Store.setSoon('req.mockMessage', state.req.mockMessage);
    Store.setSoon('req.mockBody', state.req.mockBody);
    Store.setSoon('req.mockFailMode', state.req.mockFailMode);
    syncNetworkPanel();
  }
  // Render the per-endpoint history as click-to-fill shortcuts. Scoped to the
  // request currently shown in the modal (state.currentReq); hidden otherwise.
  function renderMockHistory() {
    const wrap = $('dt-req-mock-history');
    if (!wrap) return;
    const req = state.currentReq;
    const key = req ? mockEndpointKey(req.method, req.url) : null;
    const list = key ? (state.req.mockHistory[key] || []) : [];
    if (!list.length) { wrap.innerHTML = ''; wrap.style.display = 'none'; return; }
    wrap.style.display = '';
    const rows = list.map((e, i) => {
      const badge = e.mode === 'soft' ? '200·soft' : String(e.status);
      const desc = (e.message || e.body || '').replace(/\s+/g, ' ').trim().slice(0, 44) || '(empty body)';
      return `<button class="dt-mock-hist-item" type="button" data-hist="${i}" title="Click to fill these fields">`
        + `<span class="dt-mock-hist-badge">${escHtml(badge)}</span>`
        + `<span class="dt-mock-hist-desc">${escHtml(desc)}</span></button>`;
    }).join('');
    wrap.innerHTML = `<div class="dt-flabel" style="margin:12px 0 5px">Recent — ${escHtml(key)}</div>${rows}`;
    $$('#dt-req-mock-history .dt-mock-hist-item').forEach(btn =>
      btn.addEventListener('click', () => fillMockFromHistory(list[+btn.dataset.hist])));
  }
  function tryAutoTransform(url, body) {
    if (!state.res.autoTransform) return null;
    const active = state.resPresets.filter(p => p.enabled !== false);
    if (!active.length) return null;
    const cleanUrl = url.split('?')[0];
    const preset = active.find(p => {
      const patterns = p.urlPatterns && p.urlPatterns.length ? p.urlPatterns
        : (p.urlRegex ? [p.urlRegex] : []);
      if (!patterns.length) return true; // no patterns = match all
      return patterns.some(pat => { try { return new RegExp(pat).test(cleanUrl); } catch { return false; } });
    });
    if (!preset || !preset.code) return null;
    try {
      let data; try { data = JSON.parse(body); } catch { data = body; }
      const result = new Function('data', 'res', preset.code)(data, {});
      return typeof result === 'string' ? result : JSON.stringify(result);
    } catch(e) {
      console.warn('[DevTools] Auto-transform failed:', e);
      return null;
    }
  }

  function queueRes(url,method,status,statusText,headers,body){
    const auto = tryAutoTransform(url, body);
    if (auto !== null) return Promise.resolve(auto);
    return new Promise(resolve=>{const res={url,method,status,statusText,headers,body,resolve};state.pendingRes.push(res);updateQueueUI('res');showNextModal();});
  }

  // ─── Patch fetch (robust with re-patching) ────────────────────────────────────
  let _fetch = null;       // what the outermost patch forwards to (may be a later site wrapper)
  let _nativeFetch = null; // the true native fetch, captured once at the FIRST patch and never replaced
  // Re-entrancy marker for the double-wrap case (see the guard in patchedFetch).
  // A WeakSet — NOT a property written onto the caller's Request/init — because
  // frameworks that wrap fetch (Next.js, Sentry) key their own per-request
  // metadata off the exact request/init object identity (and off non-enumerable
  // props). Mutating or shallow-copying those objects made their lookup miss
  // (e.g. Next.js threw "requestData is null" reading `.body`). We only ever ADD
  // objects we forward, then remove them once the downstream call settles.
  const _dtSeen = new WeakSet();
  function setupFetchPatch() {
    if (!realWindow.fetch) return; // fetch not available yet
    // Already our patched fetch — nothing to do. Re-wrapping fetch every tick
    // (even with an identical implementation) trips bot-management scripts
    // (e.g. Cloudflare) that watch for repeated fetch reassignment as a
    // tamper signal, causing endless challenge/verification loops.
    if (realWindow.fetch._dt_patched) return;
    // Only capture the native fetch if we haven't patched yet, or if the current
    // window.fetch is not our patched version (e.g. another script replaced it).
    // Never overwrite _fetch with our own wrapper — that causes infinite recursion.
    // Bind to the real window: _fetch is called detached (`_fetch(url)`), and an
    // unbound native fetch throws "TypeError: Illegal invocation" in some browsers.
    if (!_fetch || !realWindow.fetch._dt_patched) _fetch = realWindow.fetch.bind(realWindow);
    if (!_nativeFetch) _nativeFetch = _fetch;
    try {
      const patchedFetch = async function(input, init = {}) {
          const reqStart = performance.now();
          const isReqObj = input instanceof realWindow.Request;
          // Re-entrancy guard. Many sites wrap window.fetch AFTER we've patched
          // it (Sentry, Next.js dev, analytics SDKs); the re-patch tick below
          // then layers a fresh patch on top of their wrapper, so one page
          // request flows through TWO patched layers. Without this, every
          // intercepted request popped its modal twice — after "Send" the same
          // request immediately re-appeared, and aborting that phantom second
          // modal surfaced to the page as a fake network error (AbortError).
          // The outermost layer marks whatever it forwards (see below); inner
          // layers see the mark and pass straight through — to the NATIVE
          // fetch, not _fetch: after a re-patch, _fetch points at the site
          // wrapper that sits in front of this very layer, so forwarding there
          // would recurse forever.
          if ((input && typeof input === 'object' && _dtSeen.has(input)) || (init && typeof init === 'object' && _dtSeen.has(init))) {
            return (_nativeFetch || _fetch)(input, isReqObj ? undefined : init);
          }
          const url = typeof input === 'string' ? input : (input?.url || '');
          const method = ((init.method || (isReqObj ? input.method : 'GET')) || 'GET').toUpperCase();
          // Next.js framework request (RSC/prefetch/Server Action)? Never touch
          // it — pass straight through with no intercept, no capture.
          // Exception: Server Actions DO reach the request modal (see "Next.js
          // Server Actions") — RSC navigations/prefetches never do.
          const reqHeadersIn = init.headers || (isReqObj ? input.headers : null);
          const actionId = serverActionId(reqHeadersIn);
          if (isFrameworkInternalReq(reqHeadersIn) && !(actionId && shouldInterceptReq(url, method))) {
            const passthrough = _fetch(input, isReqObj ? undefined : init);
            if (actionId) passthrough.then(res => learnServerActionResponse(actionId, res), () => {});
            return passthrough;
          }
          let actualUrl = url, actualInit = init, intercepted = false;
          if (shouldInterceptReq(url, method)) {
            intercepted = true;
            let body = init.body;
            if (!body && isReqObj) { try { body = await input.clone().text(); } catch {} }
            if (body instanceof realWindow.Blob) { try { body = await body.text(); } catch {} }
            if (body instanceof realWindow.ArrayBuffer) body = new realWindow.TextDecoder().decode(body);
            let headers = {};
            if (init.headers instanceof realWindow.Headers) init.headers.forEach((v, k) => headers[k] = v);
            else if (init.headers) headers = { ...init.headers };
            else if (isReqObj) input.headers.forEach((v, k) => headers[k] = v);
            // A Server Action's multipart payload (FormData/File args) can't be
            // edited as text — show it read-only and always send the original.
            const bodyReadonly = !!actionId && body != null && typeof body !== 'string';
            const result = await queueReq(url, method, headers, bodyReadonly ? '' : (body || ''), actionId ? { actionId, bodyReadonly } : null);
            if (result.hang) return new realWindow.Promise(() => {});
            if (result.actionMock) return buildServerActionResponse(result.actionMock);
            // "Mock Fail": the request is never sent — the page receives this
            // fabricated failure response instead (and it deliberately skips
            // response interception: the user already chose the final body).
            if (result.mock) {
              const m = result.mock;
              // The request is answered locally — the script acts as the server
              // for it. Nothing hits the network, so fan out to capture plugins
              // (Monitor, ...) so the mocked exchange still shows in the log.
              const mockDuration = Math.round(performance.now() - reqStart);
              plugins.forEach(p => {
                if (p.wantsCapture && p.onResponseCapture && p.wantsCapture(url, method)) {
                  try { p.onResponseCapture(url, method, headers, typeof body === 'string' ? body : '', m.status, m.statusText, m.headers, m.body, mockDuration); }
                  catch (e) { console.warn('[DevTools] plugin capture failed:', e); }
                }
              });
              return buildMockFetchResponse(m);
            }
            // result.editedHeaders MUST be applied here — previously both
            // branches rebuilt actualInit without them, so header edits made
            // in the intercept modal were silently discarded.
            if (method === 'GET' && result.editedUrl) { actualUrl = result.editedUrl; const gi = { ...init, method: 'GET', headers: result.editedHeaders || headers }; delete gi.body; actualInit = gi; }
            else { actualInit = { ...init, method, headers: result.editedHeaders || headers, body: result.editedBody ?? body }; }
          }

          // CRITICAL: when interception never touched this request (the default,
          // most-common case — including EVERY request when the feature is
          // toggled off), pass `input`/`init` straight through completely
          // unmodified. Previously this unconditionally rebuilt `fetch(requestObj)`
          // calls as `new Request(url, {})`, silently dropping the original
          // Request's headers, credentials, body, and mode — breaking auth
          // (401s) and other behavior on any site using that pattern, regardless
          // of whether any interceptor was even enabled.
          let rawInput, fetchInit;
          if (!intercepted) {
            rawInput = input;
            fetchInit = isReqObj ? undefined : init;
          } else if (isReqObj) {
            // Interception ran — rebuild the Request, but preserve every property
            // of the ORIGINAL request we're not intentionally changing (headers,
            // credentials, mode, cache, etc.) instead of dropping them to defaults.
            const finalMethod = (actualInit.method || input.method || 'GET').toUpperCase();
            const reqInit = {
              method: finalMethod,
              headers: actualInit.headers || input.headers,
              credentials: input.credentials,
              mode: input.mode === 'navigate' ? 'same-origin' : input.mode, // 'navigate' is invalid here
              cache: input.cache,
              redirect: input.redirect,
              referrer: input.referrer,
              referrerPolicy: input.referrerPolicy,
              integrity: input.integrity,
              keepalive: input.keepalive,
              signal: input.signal,
            };
            if (finalMethod !== 'GET' && finalMethod !== 'HEAD' && actualInit.body !== undefined) reqInit.body = actualInit.body;
            try { rawInput = new realWindow.Request(actualUrl, reqInit); }
            catch { rawInput = new realWindow.Request(actualUrl, { method: finalMethod, headers: reqInit.headers, body: reqInit.body }); }
            fetchInit = undefined;
          } else {
            rawInput = actualUrl;
            fetchInit = actualInit;
          }
          // Mark the forwarded objects so an inner patched layer (if a site
          // wrapper sandwiched one — see the re-entrancy guard above) passes
          // them through untouched instead of intercepting/capturing again.
          // Done via the WeakSet so we never mutate/copy the caller's objects
          // (that broke Next.js's per-request metadata). Cleared once the
          // downstream call settles so a reused init object isn't skipped next
          // time.
          const _seenAdded = [];
          try {
            if (rawInput && typeof rawInput === 'object') { _dtSeen.add(rawInput); _seenAdded.push(rawInput); }
            if (fetchInit && typeof fetchInit === 'object') { _dtSeen.add(fetchInit); _seenAdded.push(fetchInit); }
          } catch {}
          let response;
          try { response = await _fetch(rawInput, fetchInit); }
          finally { _seenAdded.forEach(o => { try { _dtSeen.delete(o); } catch {} }); }
          if (actionId) learnServerActionResponse(actionId, response);
          // Streaming responses (SSE — chat UIs like claude.ai/ChatGPT stream
          // everything this way) must NEVER be cloned/read/held: clone().text()
          // buffers the stream and only resolves when it ENDS (never, for
          // keep-alive streams), so capturing froze the page and intercepting
          // hung it outright. Pass them through untouched.
          // Never hold/clone streaming or RSC responses: SSE (text/event-stream,
          // used by chat UIs) buffers forever, and text/x-component is Next.js's
          // RSC payload — reading/replacing it corrupts navigation.
          const _ct = (response.headers.get('content-type') || '').toLowerCase();
          const isEventStream = _ct.includes('text/event-stream') || _ct.includes('text/x-component');
          // Plugin capture (Bench, Recorder, Monitor, ...) — extract request headers properly
          const capturingPlugins = isEventStream ? [] : plugins.filter(p => p.wantsCapture && p.wantsCapture(url, method));
          if (capturingPlugins.length) {
            const capHeaders = {};
            if (actualInit.headers instanceof realWindow.Headers) actualInit.headers.forEach((v,k)=>capHeaders[k]=v);
            else if (actualInit.headers && typeof actualInit.headers === 'object') Object.assign(capHeaders, actualInit.headers);
            else if (isReqObj) input.headers.forEach((v,k)=>capHeaders[k]=v);
            const capBody = typeof actualInit.body === 'string' ? actualInit.body : '';
            const capDuration = Math.round(performance.now() - reqStart);
            const capClone = response.clone();
            // Fire-and-forget: capture is observational, so don't hold the
            // page's response hostage while the clone's body downloads — and
            // read the body/headers ONCE, not once per capturing plugin.
            (async () => {
              const resHeaders = {}; response.headers.forEach((v,k)=>resHeaders[k]=v);
              let resBody = ''; try { resBody = await capClone.text(); } catch {}
              for (const p of capturingPlugins) {
                try { p.onResponseCapture(url, method, capHeaders, capBody, response.status, response.statusText, resHeaders, resBody, capDuration); }
                catch (e) { console.warn('[DevTools] plugin capture failed:', e); }
              }
            })();
          }
          if (!isEventStream && shouldInterceptRes(url, method)) {
            const resHeaders = {}; response.headers.forEach((v, k) => resHeaders[k] = v);
            let resBody = ''; try { resBody = await response.clone().text(); } catch {}
            const editedBody = await queueRes(url, method, response.status, response.statusText, resHeaders, resBody);
            return new realWindow.Response(editedBody, { status: response.status, statusText: response.statusText, headers: response.headers });
          }
          return response;
      };
      patchedFetch._dt_patched = true;
      Object.defineProperty(realWindow, 'fetch', {
        value: patchedFetch,
        writable: true,
        configurable: true
      });
    } catch (e) {
      console.warn('[DevTools] Failed to patch fetch:', e);
    }
  }
  // Try to setup fetch patch immediately and on injection
  setupFetchPatch();
  // Re-patch if fetch gets redefined
  setInterval(setupFetchPatch, 1000);

  // ─── Patch XHR ───────────────────────────────────────────────────────────────
  const _open=XMLHttpRequest.prototype.open,_send=XMLHttpRequest.prototype.send,_setHdr=XMLHttpRequest.prototype.setRequestHeader;
  const _addEventListener=XMLHttpRequest.prototype.addEventListener,_removeEventListener=XMLHttpRequest.prototype.removeEventListener;

  XMLHttpRequest.prototype.open=function(m,u,...rest){this._dt_method=m;this._dt_url=u;this._dt_headers={};this._dt_res_hooked=false;this._dt_held_listeners={};this._dt_holding=false;return _open.call(this,m,u,...rest);};
  XMLHttpRequest.prototype.setRequestHeader=function(k,v){if(this._dt_headers)this._dt_headers[k]=v;return _setHdr.call(this,k,v);};

  // Override addEventListener on XHR instances that will be response-intercepted,
  // so we can hold response-related events until queueRes resolves.
  const RES_EVENTS = new Set(['readystatechange','load','loadend','progress']);
  XMLHttpRequest.prototype.addEventListener = function(type, listener, opts) {
    if (this._dt_holding && RES_EVENTS.has(type)) {
      if (!this._dt_held_listeners[type]) this._dt_held_listeners[type] = [];
      this._dt_held_listeners[type].push({ listener, opts });
      return;
    }
    return _addEventListener.call(this, type, listener, opts);
  };

  XMLHttpRequest.prototype.send=function(body){
    const method=(this._dt_method||'').toUpperCase(),url=this._dt_url||'',savedHeaders={...(this._dt_headers||{})},self=this;
    const _dtSendStart = performance.now();

    // Next.js framework request (RSC/prefetch/Server Action)? Leave it entirely
    // alone — no capture, no intercept, no response hold. See isFrameworkInternalReq.
    if (isFrameworkInternalReq(savedHeaders)) { _send.call(this, body); return; }

    // ── Independent plugin capture (e.g. API Recorder / Monitor) ──────────────
    // Decide up front which plugins actually want THIS url/method, then attach a
    // single readystatechange listener that reads the response once and fans out
    // to them. Previously every XHR got one listener PER capture-capable plugin
    // regardless of whether any wanted the URL, and each re-parsed the response
    // headers separately — dead work on every XHR the page makes.
    const _capturers = plugins.filter(p => p.wantsCapture && p.onResponseCapture && p.wantsCapture(url, method));
    if (_capturers.length) {
      _addEventListener.call(self,'readystatechange',function pluginCaptureHandler(){
        if(self.readyState!==4)return;
        _removeEventListener.call(self,'readystatechange',pluginCaptureHandler);
        const rh={};
        try{self.getAllResponseHeaders().split('\r\n').forEach(line=>{const idx=line.indexOf(':');if(idx>0)rh[line.slice(0,idx).trim()]=line.slice(idx+1).trim();});}catch{}
        const reqBody = typeof body==='string'?body:'';
        const dur = Math.round(performance.now() - _dtSendStart);
        for (const p of _capturers) {
          try { p.onResponseCapture(url, method, savedHeaders, reqBody, self.status, self.statusText, rh, self.responseText, dur); }
          catch(e){ console.warn('[DevTools] plugin capture failed:', e); }
        }
      });
    }

    if(shouldInterceptRes(url,method)&&!this._dt_res_hooked){
      this._dt_res_hooked=true;
      this._dt_holding=true; // intercept future addEventListener calls

      // Save and null out inline handlers
      const saved={
        onreadystatechange: self.onreadystatechange,
        onload: self.onload,
        onloadend: self.onloadend,
        onprogress: self.onprogress,
      };
      self.onreadystatechange=null; self.onload=null; self.onloadend=null; self.onprogress=null;

      // Watch for completion via a native listener registered before we set _dt_holding
      _addEventListener.call(self,'readystatechange',function nativeHandler(){
        if(self.readyState!==4)return;
        _removeEventListener.call(self,'readystatechange',nativeHandler);
        const rh={};
        self.getAllResponseHeaders().split('\r\n').forEach(line=>{const idx=line.indexOf(':');if(idx>0)rh[line.slice(0,idx).trim()]=line.slice(idx+1).trim();});

        const finish=editedBody=>{
          // Patch the body
          try{Object.defineProperty(self,'responseText',{get:()=>editedBody,configurable:true,enumerable:true});}catch{}
          try{Object.defineProperty(self,'response',{get:()=>editedBody,configurable:true,enumerable:true});}catch{}

          // Stop holding — future addEventListener calls go through normally
          self._dt_holding=false;

          // Replay inline handlers
          if(saved.onreadystatechange) try{saved.onreadystatechange.call(self);}catch{}
          if(saved.onload) try{saved.onload.call(self);}catch{}
          if(saved.onloadend) try{saved.onloadend.call(self);}catch{}

          // Replay held addEventListener listeners
          const held=self._dt_held_listeners||{};
          for(const [type,listeners] of Object.entries(held)){
            listeners.forEach(({listener,opts})=>{
              try{
                if(type==='readystatechange'||type==='load'||type==='loadend'){
                  // Fire immediately since XHR is already done
                  if(typeof listener==='function') listener.call(self, new Event(type));
                  else if(listener&&typeof listener.handleEvent==='function') listener.handleEvent(new Event(type));
                } else {
                  _addEventListener.call(self,type,listener,opts);
                }
              }catch(e){console.warn('[DevTools] XHR held listener error',e);}
            });
          }
          self._dt_held_listeners={};
        };
        // A "Mock Fail" answer already IS the final body the user chose —
        // release the held handlers with it directly instead of opening the
        // response intercept modal for our own fabricated response.
        if(self._dt_skip_res_intercept){finish(self.responseText);return;}
        queueRes(url,method,self.status,self.statusText,rh,self.responseText).then(finish);
      });
    }

    if(!shouldInterceptReq(url,method)){_send.call(this,body);return;}
    let bodyText=body??'';
    if(bodyText instanceof realWindow.FormData)bodyText='[FormData]';
    else if(bodyText instanceof realWindow.ArrayBuffer)bodyText=new realWindow.TextDecoder().decode(bodyText);
    else if(bodyText instanceof realWindow.Blob){bodyText.text().then(t=>doXHR(self,t,method,savedHeaders));return;}
    doXHR(self,String(bodyText),method,savedHeaders);
  };
  function doXHR(xhr,bodyText,method,savedHeaders){
    queueReq(xhr._dt_url,method,savedHeaders,bodyText).then(result=>{
      // "Mock Fail": never send — fabricate a completed failure response on the
      // page's XHR (the script answers it locally, as the server).
      if(result.mock){mockXHRResponse(xhr,result.mock);return;}
      // Headers on an already-opened XHR can't be replaced — if the user edited
      // them in the modal, re-open the request and set the edited set instead.
      // (Previously editedHeaders were ignored entirely on the XHR path.)
      const headers = result.editedHeaders || savedHeaders;
      const headersChanged = JSON.stringify(headers) !== JSON.stringify(savedHeaders);
      if(method==='GET'&&result.editedUrl){
        _open.call(xhr,method,result.editedUrl,true);
        Object.entries(headers).forEach(([k,v])=>_setHdr.call(xhr,k,v));
        _send.call(xhr,null);
      }else if(headersChanged){
        _open.call(xhr,method,xhr._dt_url,true);
        Object.entries(headers).forEach(([k,v])=>_setHdr.call(xhr,k,v));
        _send.call(xhr,result.editedBody??bodyText);
      }else{
        _send.call(xhr,result.editedBody??bodyText);
      }
    }).catch(()=>xhr.dispatchEvent(new ProgressEvent('abort')));
  }
  // Fabricates a completed failed response on an XHR that was never actually
  // sent ("Mock Fail"). dispatchEvent also invokes on* property handlers, so
  // pages using either registration style see a normal completion sequence —
  // and the plugin-capture readystatechange listener fires too, so the mocked
  // exchange still shows up in the Network Monitor.
  function mockXHRResponse(xhr, mock) {
    xhr._dt_skip_res_intercept = true; // don't re-open the response modal for our own mock
    const headerStr = Object.entries(mock.headers || {}).map(([k, v]) => `${k}: ${v}`).join('\r\n');
    const def = (prop, val) => { try { Object.defineProperty(xhr, prop, { get: () => val, configurable: true, enumerable: true }); } catch {} };
    let resVal = mock.body;
    if (xhr.responseType === 'json') { try { resVal = JSON.parse(mock.body); } catch { resVal = null; } }
    def('readyState', 4);
    def('status', mock.status);
    def('statusText', mock.statusText);
    def('responseText', mock.body);
    def('response', resVal);
    def('responseURL', xhr._dt_url || '');
    try { xhr.getAllResponseHeaders = () => headerStr; } catch {}
    try { xhr.getResponseHeader = k => { const v = (mock.headers || {})[String(k).toLowerCase()]; return v == null ? null : v; }; } catch {}
    xhr.dispatchEvent(new Event('readystatechange'));
    xhr.dispatchEvent(new ProgressEvent('load'));
    xhr.dispatchEvent(new ProgressEvent('loadend'));
  }

  const METHOD_COLORS = { GET:'#0891b2', POST:'#16a34a', PUT:'#2563eb', PATCH:'#7c3aed', DELETE:'#dc2626' };

  // ─── Plugins ──────────────────────────────────────────────────────────────────
  // Plugin scripts (e.g. Devtools_recorder.js) register a factory with
  // DT_registerPlugin before this script's IIFE runs (see Devtools_plugins.js).
  // We invoke each factory now, with a small capability object — this has to
  // happen down here (rather than right after `state`/`Store` are set up)
  // because the ctx below intentionally exposes things like METHOD_COLORS,
  // which aren't initialized yet earlier in the file.
  const ctx = {
    Store, state,
    // Shadow-scoped DOM access for plugins. `$`/`$$`/`$1` query the sidebar's
    // shadow tree; `root` is where plugin-created overlays/menus must mount
    // (page-level append would land outside the shadow and lose all styling).
    $: (id) => (dtRoot ? dtRoot.getElementById(id) : null),
    $$: (sel) => (dtRoot ? dtRoot.querySelectorAll(sel) : []),
    $1: (sel) => (dtRoot ? dtRoot.querySelector(sel) : null),
    root: () => rootMount(),
    escHtml, schemaBlock, tip, icon, METHOD_COLORS, ALL_METHODS, BASEURL_COLORS, getGroupHosts,
    // Plugins (e.g. Bench) want a RAW fetch that bypasses interception — hand
    // them the true native one, not _fetch, which after a site re-wrap can
    // point back INTO the patched chain.
    getFetch: () => _nativeFetch || _fetch,
    updatePostmanKeyWarning,
    notifyPluginsBaseUrlGroupsChanged,
    // document-level listeners that also see events from inside the (isolated) UI
    onDoc, offDoc,
    copyToClipboard,
  };
  const plugins = (window.__DT_PLUGIN_FACTORIES__ || []).map(factory => factory(ctx));
  plugins.forEach(p => { if (p.getDefaultState) state[p.id] = p.getDefaultState(); });
  plugins.forEach(p => { if (p.storageSyncHandlers) Object.assign(STORAGE_SYNC_HANDLERS, p.storageSyncHandlers); });
  initStorageSync();

  function notifyPluginsBaseUrlGroupsChanged() {
    plugins.forEach(p => p.onBaseUrlGroupsChanged && p.onBaseUrlGroupsChanged());
  }

  // ─── Boot ─────────────────────────────────────────────────────────────────────
  // @require scripts run synchronously before this script in normal conditions,
  // but on a cold cache (first ever page visit) the browser may still be fetching
  // them when document-start fires. Poll until CSS and HTML globals are available
  // before injecting, so we never render with undefined globals.
  function boot() {
    // Must check for STRING type, not just defined-ness: `CSS` is also a native
    // browser global (window.CSS, the CSSOM interface), so on a cold cache —
    // before the @require'd Devtools_css.js has loaded — `typeof CSS` is
    // already 'object' and the old `!== 'undefined'` check passed, injecting
    // the literal string "[object CSS]" as the stylesheet.
    if (typeof CSS === 'string' && typeof HTML === 'string') {
      if (document.documentElement) inject();
      else document.addEventListener('DOMContentLoaded', inject);
    } else {
      // Dependencies not ready yet — try again next microtask tick (max ~50 polls)
      if ((boot._tries = (boot._tries || 0) + 1) < 50) {
        setTimeout(boot, 20);
      } else {
        console.warn('[DevTools] Gave up waiting for @require dependencies (CSS/HTML) — sidebar not injected.');
      }
    }
  }
  // Put the flash-guard in place immediately (document-start), before boot() has
  // even finished waiting for the @require'd CSS/HTML on a cold cache.
  injectCriticalHide();
  // Claim first place in the window capture chain before any page script runs.
  installIsolation();
  // Apply a remembered per-site Force Dark before first paint (independent of the
  // sidebar, which may still be waiting on its @require'd CSS/HTML).
  applyForceDarkIfEnabled();
  boot();

})();
