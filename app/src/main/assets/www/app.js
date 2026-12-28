(function () {
  'use strict';

  if (typeof Node !== 'undefined' && Node.prototype && !Node.prototype.closest) {
    Node.prototype.closest = function (sel) {
      const el = this.nodeType === 1 ? this : this.parentElement;
      return el && el.closest ? el.closest(sel) : null;
    };
  }

  let DEFAULT_LAN_URL = localStorage.getItem('itk_mob_lan_url') || 'http://192.168.20.150:8790';
  const DEFAULT_CLOUD_URL = 'https://desktop-04jeumk.tail0632e0.ts.net';
  const LIVE_TUNNEL_JSON_URL = 'https://raw.githubusercontent.com/aswahba262-lab/it-elkhawga-mobile/main/tunnel/live-endpoint.json';
  let cachedCloudflareUrl = localStorage.getItem('itk_mob_cf_url') || '';
  const TAB_SID = 'mob_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  // --- App State ---
  let serverMode = localStorage.getItem('itk_mob_srv_mode') || 'auto';
  let customServerUrl = localStorage.getItem('itk_mob_srv_custom') || '';
  let activeBaseUrl = DEFAULT_CLOUD_URL;
  let activeConnType = 'cloud'; // 'lan' | 'cloud' | 'custom'

  let authToken = localStorage.getItem('itk_mob_token') || sessionStorage.getItem('itk_mob_token') || '';
  let currentUser = localStorage.getItem('itk_mob_user') || 'admin';
  let currentRole = localStorage.getItem('itk_mob_role') || 'super';
  let currentScopePerms = {
    allow_audio: true,
    allow_playback: true,
    allow_clip_download: false,
    allow_talk: false,
    allow_ptz: false,
    allow_ai_vms: false,
    allow_biometrics: false,
  };
  try {
    const savedPerms = JSON.parse(localStorage.getItem('itk_mob_scope_perms') || 'null');
    if (savedPerms && typeof savedPerms === 'object') currentScopePerms = Object.assign({}, currentScopePerms, savedPerms);
  } catch (_) { }
  let activeUiSkin = localStorage.getItem('itk_mob_ui_skin') || 'executive';
  document.documentElement.setAttribute('data-ui-skin', activeUiSkin === 'classic' ? 'classic' : 'executive');

  let currentTab = 'cameras';
  let appVisible = true;

  // Data caches
  let dvrsList = [];
  let camSelectedBranch = 'all';
  let camActiveZone = 'all'; // 'all' | 'favorites' | 'cashier' | 'entrance' | 'sales' | 'warehouse' | 'audio'
  let camSearchQuery = '';
  let mobFavorites = new Set(); // `${dvrId}:${ch}`
  let theaterHudTimer = null;
  let camCols = 2; // 2x2 default for mobile
  let camPage = 0;
  let camLivePlaying = true;
  let camEpoch = 0;
  let activeWallSession = null;
  let camModalState = null; // { tiles, index, hd, epoch, player }
  let noSignalChannels = new Map();

  let devicesList = [];
  let groupsList = [];
  let allowedSites = [];
  let alertsList = [];
  let archiveList = [];
  let waStatus = null;
  let bioDevices = [];
  let bioLogs = [];
  let bioSummary = {};

  // --- Toast ---
  let toastTimer = null;
  function toast(msg) {
    const el = $('toastBox');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  // --- Server Resolution ---
  async function probeHealth(baseUrl, timeoutMs) {
    if (!baseUrl) return false;
    const ctrl = new AbortController();
    const tm = setTimeout(() => {
      try { ctrl.abort(); } catch (_) { }
    }, timeoutMs);
    try {
      const r = await fetch(baseUrl.replace(/\/+$/, '') + '/healthz', {
        method: 'GET',
        signal: ctrl.signal,
      });
      clearTimeout(tm);
      return Boolean(r && r.ok);
    } catch (_) {
      clearTimeout(tm);
      return false;
    }
  }

  async function fetchLiveCloudflareUrl() {
    const ctrl = new AbortController();
    const tm = setTimeout(() => { try { ctrl.abort(); } catch (_) { } }, 3800);
    try {
      const r = await fetch(LIVE_TUNNEL_JSON_URL + '?t=' + Date.now(), {
        method: 'GET',
        cache: 'no-store',
        signal: ctrl.signal,
      });
      clearTimeout(tm);
      if (!r.ok) return cachedCloudflareUrl;
      const j = await r.json();
      if (j && j.lanUrl && String(j.lanUrl).startsWith('http')) {
        DEFAULT_LAN_URL = String(j.lanUrl).trim().replace(/\/+$/, '');
        localStorage.setItem('itk_mob_lan_url', DEFAULT_LAN_URL);
      }
      if (j && j.cloudUrl && String(j.cloudUrl).startsWith('https://')) {
        cachedCloudflareUrl = String(j.cloudUrl).trim().replace(/\/+$/, '');
        localStorage.setItem('itk_mob_cf_url', cachedCloudflareUrl);
        return cachedCloudflareUrl;
      }
    } catch (_) {
      clearTimeout(tm);
    }
    return cachedCloudflareUrl;
  }

  async function resolveBestServer() {
    const badge = $('loginConnBadge');
    if (badge) {
      badge.style.display = 'none';
      badge.textContent = '';
    }

    if (serverMode === 'custom' && customServerUrl.trim()) {
      const cand = customServerUrl.trim().replace(/\/+$/, '');
      if (await probeHealth(cand, 3200)) {
        activeBaseUrl = cand;
        activeConnType = 'custom';
        updateConnUi(true);
        return true;
      }
      // Auto-heal if custom URL is unreachable (e.g. outside LAN / rotated IP)
    }

    if (serverMode === 'lan') {
      if (await probeHealth(DEFAULT_LAN_URL, 1800)) {
        activeBaseUrl = DEFAULT_LAN_URL;
        activeConnType = 'lan';
        updateConnUi(true);
        return true;
      }
      // Auto-heal to Cloud if currently outside company LAN
    }

    if (serverMode !== 'cloud') {
      const lanOk = await probeHealth(DEFAULT_LAN_URL, 1000);
      if (lanOk) {
        activeBaseUrl = DEFAULT_LAN_URL;
        activeConnType = 'lan';
        updateConnUi(true);
        return true;
      }
    }

    // Primary Cloud Path: Cloudflare Cairo Edge HTTPS Tunnel (100% unblocked on all Egypt Wi-Fi & 4G ISPs!)
    if (cachedCloudflareUrl && (await probeHealth(cachedCloudflareUrl, 2500))) {
      activeBaseUrl = cachedCloudflareUrl;
      activeConnType = 'cloud';
      updateConnUi(true);
      fetchLiveCloudflareUrl().catch(() => { });
      return true;
    }

    const freshCfUrl = await fetchLiveCloudflareUrl();
    if (freshCfUrl && (await probeHealth(freshCfUrl, 4500))) {
      activeBaseUrl = freshCfUrl;
      activeConnType = 'cloud';
      updateConnUi(true);
      return true;
    }

    // Secondary Cloud Backup: Tailscale Funnel HTTPS
    activeBaseUrl = DEFAULT_CLOUD_URL;
    activeConnType = 'cloud';
    const cloudOk = await probeHealth(DEFAULT_CLOUD_URL, 5000);
    updateConnUi(cloudOk);
    return cloudOk;
  }

  function updateConnUi(ok) {
    const badge = $('loginConnBadge');
    const lbl = $('activeConnLabel');

    if (badge) {
      if (ok) {
        badge.style.display = 'none';
        badge.textContent = '';
      } else {
        badge.style.display = 'block';
        badge.className = 'conn-pill err';
        badge.textContent = '🔴 لا يوجد اتصال بالإنترنت حالياً';
      }
    }
    if (lbl) {
      lbl.textContent = ok ? ('● ' + currentUser) : '⚠️ جاري إعادة الاتصال...';
      lbl.style.color = ok ? '#34d399' : '#fca5a5';
    }
  }

  // --- RPC Helper (with automatic LAN <-> Cloud HTTPS failover!) ---
  async function rpc(cmd, args) {
    const headers = { 'Content-Type': 'application/json' };
    if (authToken) headers['Authorization'] = 'Bearer ' + authToken;
    const bodyStr = JSON.stringify({ cmd, args: args || {} });

    let resp;
    try {
      resp = await fetch(activeBaseUrl + '/api/rpc', {
        method: 'POST',
        headers,
        body: bodyStr,
      });
    } catch (netErr) {
      // Automatic seamless failover across LAN -> Live Cloudflare HTTPS -> Tailscale HTTPS
      const freshCf = await fetchLiveCloudflareUrl().catch(() => cachedCloudflareUrl);
      const candidates = [freshCf, DEFAULT_LAN_URL, DEFAULT_CLOUD_URL].filter((u) => u && u !== activeBaseUrl);
      let connected = false;
      for (const fallbackUrl of candidates) {
        try {
          resp = await fetch(fallbackUrl + '/api/rpc', {
            method: 'POST',
            headers,
            body: bodyStr,
          });
          activeBaseUrl = fallbackUrl;
          activeConnType = fallbackUrl === DEFAULT_LAN_URL ? 'lan' : 'cloud';
          updateConnUi(true);
          connected = true;
          break;
        } catch (_) { }
      }
      if (!connected) throw netErr;
    }
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401) {
      handleForceLogout('انتهت الجلسة، يرجى تسجيل الدخول مجدداً');
      throw new Error('Unauthorized');
    }
    if (!resp.ok) {
      throw new Error(data.error || ('HTTP ' + resp.status));
    }
    return data.result;
  }

  const MOB_SCOPED_ROLES = new Set(['branch_manager', 'area_manager', 'sales_manager']);

  function normalizeMobScopePerms(raw, bioArr) {
    const o = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const hasExplicit = Object.keys(o).length > 0;
    const hasBios = Array.isArray(bioArr) && bioArr.length > 0;
    return {
      allow_audio: o.allow_audio !== undefined ? Boolean(o.allow_audio) : true,
      allow_playback: o.allow_playback !== undefined ? Boolean(o.allow_playback) : true,
      allow_clip_download: Boolean(o.allow_clip_download),
      allow_talk: true,
      allow_ptz: Boolean(o.allow_ptz),
      allow_ai_vms: Boolean(o.allow_ai_vms),
      allow_biometrics: o.allow_biometrics !== undefined
        ? Boolean(o.allow_biometrics)
        : (hasExplicit ? false : hasBios),
    };
  }

  function saveSession(tok, user, role, remember, scopePerms, allowedBios) {
    authToken = tok || '';
    currentUser = user || 'admin';
    currentRole = role || 'admin';
    if (MOB_SCOPED_ROLES.has(String(currentRole || '').trim().toLowerCase())) {
      currentScopePerms = normalizeMobScopePerms(scopePerms || {}, allowedBios || []);
    } else {
      currentScopePerms = {
        allow_audio: true,
        allow_playback: true,
        allow_clip_download: true,
        allow_talk: true,
        allow_ptz: true,
        allow_ai_vms: true,
        allow_biometrics: true,
      };
    }
    sessionStorage.setItem('itk_mob_token', authToken);
    try { localStorage.setItem('itk_mob_scope_perms', JSON.stringify(currentScopePerms)); } catch (_) { }
    if (remember !== false) {
      localStorage.setItem('itk_mob_token', authToken);
      localStorage.setItem('itk_mob_user', currentUser);
      localStorage.setItem('itk_mob_role', currentRole);
    } else {
      localStorage.removeItem('itk_mob_token');
    }
  }

  function handleForceLogout(msg) {
    stopWallStreams();
    closeCamModal();
    authToken = '';
    localStorage.removeItem('itk_mob_token');
    sessionStorage.removeItem('itk_mob_token');
    $('appShell').style.display = 'none';
    $('loginScreen').style.display = 'flex';
    $('logoutBtn').style.display = 'none';
    syncMobileSkinUi();
    if (msg) {
      const eb = $('loginError');
      eb.textContent = msg;
      eb.style.display = 'block';
    }
  }

  // =========================================================================
  // 1. LIVE CAMERAS ENGINE (1-Socket fMP4/MSE + Touch Theater Pro + Smart Zones)
  // =========================================================================
  function getMobFavStorageKey() {
    return 'itk_mob_favs_' + String(currentUser || 'admin').trim().toLowerCase();
  }

  function updateMobFavCountBadge() {
    const b = $('mobFavCntBadge');
    if (!b) return;
    const cnt = mobFavorites.size;
    b.textContent = String(cnt);
    b.style.display = cnt > 0 ? 'inline-flex' : 'none';
  }

  function loadLocalMobFavorites() {
    mobFavorites = new Set();
    try {
      const arr = JSON.parse(localStorage.getItem(getMobFavStorageKey()) || '[]');
      if (Array.isArray(arr)) {
        arr.forEach((k) => { if (k && typeof k === 'string') mobFavorites.add(k); });
      }
    } catch (_) { }
    updateMobFavCountBadge();
  }

  function saveLocalMobFavorites() {
    try {
      localStorage.setItem(getMobFavStorageKey(), JSON.stringify(Array.from(mobFavorites)));
    } catch (_) { }
    updateMobFavCountBadge();
  }

  async function syncMobFavoritesFromServer() {
    loadLocalMobFavorites();
    try {
      const res = await rpc('cctv_action', { action: 'get_settings', payload: {} });
      const srvFavs = res && res.settings && Array.isArray(res.settings.favorites) ? res.settings.favorites : null;
      if (srvFavs && srvFavs.length) {
        let changed = false;
        srvFavs.forEach((f) => {
          const k = typeof f === 'string'
            ? f
            : (f && f.dvr_id && f.channel ? (String(f.dvr_id) + ':' + Number(f.channel)) : '');
          if (k && !mobFavorites.has(k)) {
            mobFavorites.add(k);
            changed = true;
          }
        });
        if (changed) saveLocalMobFavorites();
      }
    } catch (_) { }
  }

  function isMobFavorite(dvrId, ch) {
    return mobFavorites.has(String(dvrId) + ':' + Number(ch));
  }

  function toggleMobFavorite(dvrId, ch, label) {
    const key = String(dvrId) + ':' + Number(ch);
    const added = !mobFavorites.has(key);
    if (added) mobFavorites.add(key);
    else mobFavorites.delete(key);
    saveLocalMobFavorites();
    toast(added ? ('⭐ تمت إضافة «' + (label || ('كاميرا ' + ch)) + '» للمفضلة') : 'تمت الإزالة من المفضلة');

    // Sync to server per-user favorites in background (non-blocking)
    const favPayload = Array.from(mobFavorites).map((k) => {
      const p = k.lastIndexOf(':');
      return p > 0 ? { dvr_id: k.slice(0, p), channel: Number(k.slice(p + 1)) || 1 } : null;
    }).filter(Boolean);
    rpc('cctv_action', { action: 'save_favorites', payload: { favorites: favPayload } }).catch(() => { });

    document.querySelectorAll('[data-cam-fav="' + key + '"]').forEach((el) => {
      el.classList.toggle('is-fav', added);
      el.textContent = added ? '★' : '☆';
    });
    if ($('camModalFavBtn') && camModalState && camModalState.tile && camModalState.tile.key === key) {
      $('camModalFavBtn').classList.toggle('is-fav', added);
      $('camModalFavBtn').textContent = added ? '★' : '☆';
    }
    if (camActiveZone === 'favorites') {
      renderCameraWall();
    }
  }

  function classifyMobCamZone(tile) {
    const txt = String((tile && tile.label) || '') + ' ' + String((tile && tile.dvrName) || '');
    if (/كاشير|خزن|صراف|حساب|cash|pos|safe|till/i.test(txt)) return 'cashier';
    if (/مدخل|باب|بواب|دخول|استقبال|ريسبشن|واجه|entrance|door|gate|lobby|reception/i.test(txt)) return 'entrance';
    if (/صال|معرض|مبيع|عرض|قماش|ستائر|سيلز|showroom|sales|hall|floor/i.test(txt)) return 'sales';
    if (/مخزن|مستودع|مصنع|ورشة|تحميل|بضاع|warehouse|storage|factory|stock/i.test(txt)) return 'warehouse';
    return 'other';
  }

  function getAllCameraTiles() {
    const out = [];
    const q = String(camSearchQuery || '').trim().toLowerCase();
    for (const dvr of dvrsList) {
      if (dvr.enabled === false) continue;
      if (camSelectedBranch !== 'all' && dvr.id !== camSelectedBranch) continue;
      const chCount = Math.max(1, Math.min(64, Number(dvr.channels_count || dvr.channels || 8)));
      const names = (dvr && dvr.channel_names) || {};
      const hidden = Array.isArray(dvr.hidden_channels) ? dvr.hidden_channels.map(Number) : [];
      const dead = Array.isArray(dvr.dead_channels) ? dvr.dead_channels.map(Number) : [];
      for (let ch = 1; ch <= chCount; ch++) {
        // Hide only manually hidden or live-dead channels (never stale health.offline_channels from hours ago!)
        if (hidden.includes(ch) || dead.includes(ch)) continue;
        const key = dvr.id + ':' + ch;
        const ns = noSignalChannels.get(key);
        if (ns && ns > Date.now()) continue;
        const customName = names[String(ch)] || names[ch] || '';
        const audArr = Array.isArray(dvr.audio_channels) ? dvr.audio_channels.map(Number) : [];
        const tileObj = {
          key,
          dvrId: dvr.id,
          dvrName: dvr.name || 'فرع',
          dvr,
          channel: ch,
          hasMic: audArr.includes(ch),
          isFav: mobFavorites.has(key),
          label: customName ? customName : ('كاميرا ' + ch),
        };
        if (camActiveZone === 'favorites' && !tileObj.isFav) continue;
        if (camActiveZone === 'audio' && !tileObj.hasMic) continue;
        if (camActiveZone !== 'all' && camActiveZone !== 'favorites' && camActiveZone !== 'audio') {
          if (classifyMobCamZone(tileObj) !== camActiveZone) continue;
        }
        if (q) {
          const hay = (tileObj.dvrName + ' ' + tileObj.label + ' كاميرا ' + ch + ' ch' + ch).toLowerCase();
          if (!hay.includes(q)) continue;
        }
        out.push(tileObj);
      }
    }
    return out;
  }

  async function loadCamerasConfig(silent) {
    try {
      const res = await rpc('cctv_list_dvrs', {});
      if (res && Array.isArray(res.dvrs)) {
        dvrsList = res.dvrs;
      }
      renderCamBranchBar();
      renderCameraWall();
    } catch (e) {
      if (!silent) toast('تعذر جلب قائمة الكاميرات: ' + (e.message || e));
    }
  }

  function renderBranchSheetList() {
    const listEl = $('branchSheetList');
    if (!listEl) return;
    const enabledDvrs = dvrsList.filter((d) => d.enabled !== false);
    const q = String(($('branchSheetSearchInp') && $('branchSheetSearchInp').value) || '').trim().toLowerCase();
    const filtered = q ? enabledDvrs.filter((d) => String(d.name || '').toLowerCase().includes(q)) : enabledDvrs;
    const totalCams = enabledDvrs.reduce((acc, d) => acc + Math.max(1, Number(d.channels_count || d.channels || 8)), 0);

    const cards = [];
    if (!q) {
      cards.push(
        `<button type="button" class="branch-sheet-card hero-span ${camSelectedBranch === 'all' && camActiveZone !== 'favorites' ? 'active' : ''}" data-sheet-br="all">` +
        `<div class="bsc-name">🏢 كل الفروع (${enabledDvrs.length} فرع)</div>` +
        `<div class="bsc-meta">${totalCams} كاميرا</div>` +
        `</button>`
      );
      if (mobFavorites.size > 0) {
        cards.push(
          `<button type="button" class="branch-sheet-card hero-span ${camActiveZone === 'favorites' ? 'active' : ''}" data-sheet-fav="1">` +
          `<div class="bsc-name">⭐ مفضلاتي السريعة</div>` +
          `<div class="bsc-meta">${mobFavorites.size} كاميرات مختارة</div>` +
          `</button>`
        );
      }
    }
    for (const d of filtered) {
      const chCnt = Math.max(1, Number(d.channels_count || d.channels || 8));
      const audCnt = Array.isArray(d.audio_channels) ? d.audio_channels.length : 0;
      const isOnline = Boolean(d.router_direct_online || d.autoregister_online || d.connection_mode === 'direct');
      const actCls = camSelectedBranch === d.id ? 'active' : '';
      cards.push(
        `<button type="button" class="branch-sheet-card ${actCls}" data-sheet-br="${esc(d.id)}">` +
        `<div class="bsc-name"><span class="bsc-dot ${isOnline ? '' : 'amber'}"></span><span>${esc(d.name)}</span></div>` +
        `<div class="bsc-meta"><span>🎥 ${chCnt}</span>${audCnt > 0 ? `<span>· 🎙️ ${audCnt}</span>` : ''}</div>` +
        `</button>`
      );
    }
    if (!cards.length) {
      listEl.innerHTML = '<div class="empty-state" style="grid-column:span 2;padding:18px;">لا يوجد فرع مطابق للبحث</div>';
      return;
    }
    listEl.innerHTML = cards.join('');
  }

  function openBranchSheet() {
    if ($('branchSheetSearchInp')) $('branchSheetSearchInp').value = '';
    renderBranchSheetList();
    if ($('branchPickerModal')) $('branchPickerModal').style.display = 'flex';
  }

  function closeBranchSheet() {
    if ($('branchPickerModal')) $('branchPickerModal').style.display = 'none';
  }

  function renderCamBranchBar() {
    const enabledDvrs = dvrsList.filter((d) => d.enabled !== false);
    const pickerLbl = $('camBranchPickerLabel');
    if (pickerLbl) {
      if (camSelectedBranch === 'all') {
        pickerLbl.textContent = 'كل الفروع (' + enabledDvrs.length + ')';
      } else {
        const sel = enabledDvrs.find((d) => d.id === camSelectedBranch);
        pickerLbl.textContent = sel ? (sel.name + ' · ' + Number(sel.channels_count || sel.channels || 8) + ' كاميرا') : 'كل الفروع';
      }
    }
    document.querySelectorAll('#camZoneBar [data-zone]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-zone') === camActiveZone);
    });
    updateMobFavCountBadge();

    const bar = $('camBranchBar');
    if (!bar) return;
    const pills = [
      `<button type="button" class="branch-pill ${camSelectedBranch === 'all' ? 'active' : ''}" data-br="all">🏢 كل الفروع (${enabledDvrs.length})</button>`,
    ];
    for (const d of enabledDvrs) {
      const active = camSelectedBranch === d.id ? 'active' : '';
      const chCnt = Number(d.channels_count || d.channels || 8);
      pills.push(
        `<button type="button" class="branch-pill ${active}" data-br="${esc(d.id)}">${esc(d.name)} (${chCnt})</button>`
      );
    }
    bar.innerHTML = pills.join('');
  }

  const RING_CIRC = 125.66;
  let theaterRingCtrl = null;

  function buildMobRingHtml(label, large) {
    return (
      `<div class="mob-ring-wrap${large ? ' lg' : ''}">` +
      `<div class="mob-ring-box">` +
      `<svg class="mob-ring-svg" viewBox="0 0 46 46">` +
      `<circle class="mob-ring-track" cx="23" cy="23" r="20"></circle>` +
      `<circle class="mob-ring-fill" cx="23" cy="23" r="20"></circle>` +
      `</svg>` +
      `<span class="mob-ring-pct">0%</span>` +
      `</div>` +
      (label ? `<div class="mob-ring-lbl">${esc(label)}</div>` : '') +
      `</div>`
    );
  }

  function startMobRingProgress(containerEl, expectedMs) {
    if (!containerEl) return { setLabel() {}, finish(cb) { if (cb) cb(); }, stop() {} };
    const fill = containerEl.querySelector('.mob-ring-fill');
    const pctEl = containerEl.querySelector('.mob-ring-pct');
    const lblEl = containerEl.querySelector('.mob-ring-lbl');
    let stopped = false;
    let curPct = 6;
    const t0 = Date.now();
    const dur = Math.max(900, Number(expectedMs || 2200));

    const applyPct = (p) => {
      const clamped = Math.max(0, Math.min(100, Math.round(p)));
      if (pctEl) pctEl.textContent = clamped + '%';
      if (fill) fill.style.strokeDashoffset = (RING_CIRC * (1 - clamped / 100)).toFixed(2);
    };
    applyPct(curPct);

    const iv = setInterval(() => {
      if (stopped) { clearInterval(iv); return; }
      const elapsed = Date.now() - t0;
      const target = Math.min(96, 8 + 88 * (1 - Math.exp(-elapsed / (dur * 0.72))));
      if (target > curPct) {
        curPct = target;
        applyPct(curPct);
      }
    }, 90);

    return {
      setLabel(txt) {
        if (!stopped && lblEl && txt) lblEl.textContent = txt;
      },
      finish(hideFn) {
        if (stopped) return;
        stopped = true;
        clearInterval(iv);
        applyPct(100);
        setTimeout(() => {
          if (typeof hideFn === 'function') hideFn();
        }, 120);
      },
      stop() {
        if (stopped) return;
        stopped = true;
        clearInterval(iv);
      },
    };
  }

  function showTheaterRing(label, expectedMs, opaque) {
    if (theaterRingCtrl) {
      try { theaterRingCtrl.stop(); } catch (_) { }
      theaterRingCtrl = null;
    }
    const ov = $('camModalRingOverlay');
    if (!ov) return;
    ov.classList.toggle('opaque', Boolean(opaque));
    ov.innerHTML = `<div class="mob-theater-ring-card">${buildMobRingHtml(label || 'جاري التحميل...', true)}</div>`;
    ov.style.opacity = '1';
    ov.style.display = 'flex';
    theaterRingCtrl = startMobRingProgress(ov, expectedMs || 2200);
  }

  function finishTheaterRing() {
    const ov = $('camModalRingOverlay');
    const ctrl = theaterRingCtrl;
    theaterRingCtrl = null;
    if (ctrl) {
      ctrl.finish(() => {
        if (ov) {
          ov.style.opacity = '0';
          setTimeout(() => {
            if (!theaterRingCtrl && ov) ov.style.display = 'none';
          }, 180);
        }
      });
    } else if (ov) {
      ov.style.display = 'none';
    }
  }

  function hideTheaterRing() {
    if (theaterRingCtrl) {
      try { theaterRingCtrl.stop(); } catch (_) { }
      theaterRingCtrl = null;
    }
    const ov = $('camModalRingOverlay');
    if (ov) ov.style.display = 'none';
  }

  function mobPad2(n) {
    return String(n).padStart(2, '0');
  }

  function mobFmtDt(d) {
    return (
      d.getFullYear() + '-' + mobPad2(d.getMonth() + 1) + '-' + mobPad2(d.getDate()) + ' ' +
      mobPad2(d.getHours()) + ':' + mobPad2(d.getMinutes()) + ':' + mobPad2(d.getSeconds())
    );
  }

  function stopWallStreams() {
    camEpoch += 1;
    if (activeWallSession && typeof activeWallSession.stop === 'function') {
      try { activeWallSession.stop(); } catch (_) { }
    }
    activeWallSession = null;
  }

  function renderCameraWall() {
    stopWallStreams();
    const grid = $('camGrid');
    if (!grid) return;

    grid.className = 'cam-grid cols-' + camCols;
    document.querySelectorAll('[data-cam-cols]').forEach((b) => {
      b.classList.toggle('active', Number(b.getAttribute('data-cam-cols')) === camCols);
    });

    const playBtn = $('camPlayToggleBtn');
    if (playBtn) {
      playBtn.textContent = camLivePlaying ? '⏸' : '▶';
      playBtn.classList.toggle('live-on', camLivePlaying);
    }

    const allTiles = getAllCameraTiles();
    const dotsBar = $('camSwipeDotsBar');
    if (!allTiles.length) {
      $('camPagerWrap').style.display = 'none';
      if (dotsBar) dotsBar.style.display = 'none';
      grid.className = 'cam-grid cols-1';
      const emptyMsg = camActiveZone === 'favorites'
        ? '⭐ لا توجد كاميرات في المفضلة بعد — اضغط على أيقونة النجمة ☆ على أي كاميرا لحفظها هنا'
        : (camSearchQuery
          ? '🔍 لا توجد كاميرات مطابقة للبحث «' + esc(camSearchQuery) + '»'
          : 'لا توجد كاميرات متاحة في هذا التصنيف حالياً');
      grid.innerHTML = '<div class="empty-state">' + emptyMsg + '</div>';
      return;
    }

    const perPage = camCols * camCols;
    const totalPages = Math.max(1, Math.ceil(allTiles.length / perPage));
    if (camPage >= totalPages) camPage = 0;
    if (camPage < 0) camPage = totalPages - 1;
    const pageTiles = allTiles.slice(camPage * perPage, (camPage + 1) * perPage);

    const pager = $('camPagerWrap');
    if (totalPages > 1) {
      pager.style.display = 'inline-flex';
      $('camPageText').textContent = (camPage + 1) + '/' + totalPages;
      if (dotsBar) {
        dotsBar.style.display = 'flex';
        let dotsHtml = '';
        for (let p = 0; p < totalPages; p++) {
          dotsHtml += `<button type="button" class="cam-dot-pill ${p === camPage ? 'active' : ''}" data-cam-dot="${p}" aria-label="صفحة ${p + 1}"></button>`;
        }
        dotsBar.innerHTML = dotsHtml;
      }
    } else {
      pager.style.display = 'none';
      if (dotsBar) dotsBar.style.display = 'none';
    }

    grid.innerHTML = pageTiles
      .map((t, idx) => {
        const domId = 'mcam_' + idx;
        const fullIdx = camPage * perPage + idx;
        const shortTitle = camSelectedBranch === 'all' ? (t.dvrName + ' · ' + t.label) : t.label;
        const audOn = isMobAudioPlaying(t.dvrId, t.channel);
        const favOn = isMobFavorite(t.dvrId, t.channel);
        const showMicBtn = audOn || t.hasMic;
        const micCls = audOn ? 'playing' : 'has-mic';
        const micTxt = audOn ? '🔊' : '🎙️';
        return (
          `<div class="cam-tile" data-open-idx="${fullIdx}">` +
          `<canvas id="${domId}_cvs" style="display:none;"></canvas>` +
          `<video id="${domId}_vid" muted playsinline autoplay style="display:none;"></video>` +
          `<img id="${domId}_img" alt="" style="display:none;" />` +
          `<button type="button" class="cam-tile-fav ${favOn ? 'is-fav' : ''}" data-cam-fav="${esc(t.key)}" data-cam-fav-lbl="${esc(shortTitle)}" title="مفضلة">${favOn ? '★' : '☆'}</button>` +
          (showMicBtn ? `<button type="button" class="cam-tile-mic ${micCls}" data-cam-mic="${fullIdx}">${micTxt}</button>` : '') +
          `<div id="${domId}_msg" class="cam-tile-msg">${camLivePlaying ? buildMobRingHtml('', false) : '⏸ متوقف مؤقتاً'}</div>` +
          `<div class="cam-tile-label"><span id="${domId}_dot" class="cam-dot"></span><span>${esc(shortTitle)}</span></div>` +
          `</div>`
        );
      })
      .join('');

    if (!camLivePlaying || !appVisible || currentTab !== 'cameras') return;

    const myEpoch = camEpoch;
    activeWallSession = startMobileMuxSession(pageTiles, myEpoch);
  }

  // --- Ultra-Light fMP4 -> WebCodecs H.264 0-Copy Parser (~90 kbps/cam vs 500 kbps JPEG!) ---
  function readU32BE(u8, p) {
    return (((u8[p] << 24) >>> 0) + ((u8[p + 1] << 16) >>> 0) + ((u8[p + 2] << 8) >>> 0) + (u8[p + 3] >>> 0)) >>> 0;
  }

  function boxType4(u8, p) {
    return String.fromCharCode(u8[p], u8[p + 1], u8[p + 2], u8[p + 3]);
  }

  function findIsoBox(u8, start, end, targetType) {
    let p = start;
    while (p + 8 <= end) {
      let sz = readU32BE(u8, p);
      const tp = boxType4(u8, p + 4);
      let hdr = 8;
      if (sz === 1) {
        if (p + 16 > end) break;
        sz = readU32BE(u8, p + 12);
        hdr = 16;
      } else if (sz === 0) {
        sz = end - p;
      }
      if (sz < hdr || p + sz > end) break;
      if (tp === targetType) return { start: p, payload: p + hdr, end: p + sz };
      p += sz;
    }
    return null;
  }

  function parseAvccFromInitSegment(u8) {
    const moov = findIsoBox(u8, 0, u8.byteLength, 'moov');
    if (!moov) return null;
    // Scan inside moov for avc1/avc3 -> avcC box directly (fast & structure-agnostic)
    for (let i = moov.payload; i + 12 < moov.end; i++) {
      if (u8[i + 4] === 0x61 && u8[i + 5] === 0x76 && u8[i + 6] === 0x63 && u8[i + 7] === 0x43) {
        const sz = readU32BE(u8, i);
        if (sz >= 15 && sz < 4096 && i + sz <= moov.end && u8[i + 8] === 1) {
          const avcc = u8.slice(i + 8, i + sz);
          const prof = avcc[1].toString(16).padStart(2, '0');
          const compat = avcc[2].toString(16).padStart(2, '0');
          const lvl = avcc[3].toString(16).padStart(2, '0');
          const nalLenSize = (avcc[4] & 0x03) + 1;
          return {
            codec: 'avc1.' + prof + compat + lvl,
            avcc,
            nalLenSize,
            afterMoov: moov.end,
          };
        }
      }
    }
    return null;
  }

  function hasAvccIdrSlice(u8, start, end, nalLenSize) {
    let p = start;
    while (p + nalLenSize < end) {
      let nLen = 0;
      for (let k = 0; k < nalLenSize; k++) nLen = (nLen * 256) + u8[p + k];
      p += nalLenSize;
      if (nLen <= 0 || p + nLen > end) break;
      const nalType = u8[p] & 0x1f;
      if (nalType === 5) return true;
      p += nLen;
    }
    return false;
  }

  function extractFmp4VideoSamples(u8, startOffset, nalLenSize) {
    const out = [];
    let p = startOffset || 0;
    const end = u8.byteLength;
    let moofBox = null;

    while (p + 8 <= end) {
      let sz = readU32BE(u8, p);
      const tp = boxType4(u8, p + 4);
      if (sz < 8 || p + sz > end) break;
      if (tp === 'moof') {
        moofBox = { start: p, payload: p + 8, end: p + sz };
      } else if (tp === 'mdat' && moofBox) {
        const traf = findIsoBox(u8, moofBox.payload, moofBox.end, 'traf');
        if (traf) {
          const tfhd = findIsoBox(u8, traf.payload, traf.end, 'tfhd');
          const trun = findIsoBox(u8, traf.payload, traf.end, 'trun');
          let defDur = 3600;
          let defSize = 0;
          let defFlags = 0;
          if (tfhd && tfhd.payload + 8 <= tfhd.end) {
            const tfFlags = (u8[tfhd.payload + 1] << 16) | (u8[tfhd.payload + 2] << 8) | u8[tfhd.payload + 3];
            let q = tfhd.payload + 8;
            if (tfFlags & 0x01) q += 8;
            if (tfFlags & 0x02) q += 4;
            if ((tfFlags & 0x08) && q + 4 <= tfhd.end) { defDur = readU32BE(u8, q); q += 4; }
            if ((tfFlags & 0x10) && q + 4 <= tfhd.end) { defSize = readU32BE(u8, q); q += 4; }
            if ((tfFlags & 0x20) && q + 4 <= tfhd.end) { defFlags = readU32BE(u8, q); q += 4; }
          }
          if (trun && trun.payload + 8 <= trun.end) {
            const trFlags = (u8[trun.payload + 1] << 16) | (u8[trun.payload + 2] << 8) | u8[trun.payload + 3];
            const count = readU32BE(u8, trun.payload + 4);
            let q = trun.payload + 8;
            let dataOff = 0;
            let hasDataOff = false;
            let firstSampleFlags = -1;
            if ((trFlags & 0x01) && q + 4 <= trun.end) {
              dataOff = readU32BE(u8, q) | 0;
              hasDataOff = true;
              q += 4;
            }
            if ((trFlags & 0x04) && q + 4 <= trun.end) {
              firstSampleFlags = readU32BE(u8, q);
              q += 4;
            }
            let dataPos = hasDataOff ? (moofBox.start + dataOff) : (p + 8);
            if (dataPos < p + 8 || dataPos > p + sz) dataPos = p + 8;
            for (let i = 0; i < count && count < 240; i++) {
              let sDur = defDur;
              let sSize = defSize;
              let sFlags = (i === 0 && firstSampleFlags !== -1) ? firstSampleFlags : defFlags;
              if ((trFlags & 0x100) && q + 4 <= trun.end) { sDur = readU32BE(u8, q); q += 4; }
              if ((trFlags & 0x200) && q + 4 <= trun.end) { sSize = readU32BE(u8, q); q += 4; }
              if ((trFlags & 0x400) && q + 4 <= trun.end) { sFlags = readU32BE(u8, q); q += 4; }
              if ((trFlags & 0x800) && q + 4 <= trun.end) { q += 4; }
              if (sSize > 0 && dataPos + sSize <= p + sz) {
                const isSyncFlag = ((sFlags >>> 16) & 0x01) === 0 && sFlags !== 0;
                const isIdr = hasAvccIdrSlice(u8, dataPos, dataPos + sSize, nalLenSize || 4) || isSyncFlag;
                out.push({
                  data: u8.subarray(dataPos, dataPos + sSize),
                  isKey: isIdr,
                  durUs: Math.max(10000, Math.min(200000, Math.round((sDur || 3600) * 11.111))),
                });
                dataPos += sSize;
              } else {
                break;
              }
            }
          }
        }
        moofBox = null;
      }
      p += sz;
    }
    return out;
  }

  function startMobileMuxSession(pageTiles, boundEpoch) {
    let cancelled = false;
    const ctrl = new AbortController();
    let healthTimer = null;
    const hasWebCodecs = typeof window.VideoDecoder === 'function' && typeof window.EncodedVideoChunk === 'function';

    const slots = pageTiles.map((t, idx) => {
      const domId = 'mcam_' + idx;
      const cvs = $(domId + '_cvs');
      const msgEl = $(domId + '_msg');
      return {
        idx,
        tile: t,
        cvs,
        ctx: cvs ? cvs.getContext('2d', { alpha: false, desynchronized: true }) : null,
        vid: $(domId + '_vid'),
        img: $(domId + '_img'),
        msg: msgEl,
        ring: startMobRingProgress(msgEl, 2400),
        dot: $(domId + '_dot'),
        wcDecoder: null,
        wcInfo: null,
        wcGotKey: false,
        wcTsUs: 0,
        wcMode: false,
        ms: null,
        sb: null,
        msUrl: '',
        queue: [],
        appending: false,
        playing: false,
        failed: false,
        lastPos: -1,
        stallTicks: 0,
      };
    });

    const pump = (st) => {
      if (cancelled || st.failed || !st.sb || !st.ms || st.ms.readyState !== 'open') return;
      if (st.appending || st.sb.updating || !st.queue.length) return;
      st.appending = true;
      let chunk;
      if (st.queue.length === 1) {
        chunk = st.queue.shift();
      } else {
        let len = 0;
        for (let i = 0; i < st.queue.length; i++) len += st.queue[i].byteLength;
        chunk = new Uint8Array(len);
        let off = 0;
        while (st.queue.length) {
          const p = st.queue.shift();
          chunk.set(p, off);
          off += p.byteLength;
        }
      }
      try {
        st.sb.appendBuffer(chunk);
      } catch (_) {
        st.appending = false;
      }
    };

    const closeSlotWebCodecs = (st) => {
      if (st && st.wcDecoder) {
        try {
          if (st.wcDecoder.state !== 'closed') st.wcDecoder.close();
        } catch (_) { }
        st.wcDecoder = null;
      }
      st.wcMode = false;
      st.wcInfo = null;
      st.wcGotKey = false;
    };

    const switchSlotToJpegFallback = (st) => {
      if (cancelled || st.fallbackRunning) return;
      st.failed = true;
      st.fallbackRunning = true;
      st.queue.length = 0;
      closeSlotWebCodecs(st);
      if (st.cvs) st.cvs.style.display = 'none';
      if (st.vid) {
        try { st.vid.pause(); } catch (_) { }
        st.vid.style.display = 'none';
      }
      startFallbackSnapshotLoop(st, boundEpoch, () => cancelled);
    };

    const initSlotWebCodecs = (st) => {
      if (cancelled || st.failed || !hasWebCodecs || !st.ctx) {
        initSlotMse(st, {});
        return;
      }
      st.wcMode = true;
      st.wcGotKey = false;
      st.wcInfo = null;
      st.wcTsUs = 0;

      setTimeout(() => {
        if (!cancelled && boundEpoch === camEpoch && !st.playing && !st.fallbackRunning) {
          switchSlotToJpegFallback(st);
        }
      }, 9500);

      try {
        st.wcDecoder = new window.VideoDecoder({
          output: (frame) => {
            try {
              if (cancelled || st.failed || !st.ctx || !st.cvs) return;
              const fw = frame.displayWidth || frame.codedWidth || 640;
              const fh = frame.displayHeight || frame.codedHeight || 360;
              if (st.cvs.width !== fw || st.cvs.height !== fh) {
                st.cvs.width = fw;
                st.cvs.height = fh;
              }
              st.ctx.drawImage(frame, 0, 0, fw, fh);
              if (!st.playing) {
                st.playing = true;
                st.cvs.style.display = 'block';
                if (st.vid) st.vid.style.display = 'none';
                if (st.img) st.img.style.display = 'none';
                if (st.ring) {
                  const r = st.ring;
                  st.ring = null;
                  r.finish(() => { if (st.msg) st.msg.style.display = 'none'; });
                } else if (st.msg) st.msg.style.display = 'none';
                if (st.dot) st.dot.style.background = '#10b981';
              }
            } catch (_) {
            } finally {
              try { frame.close(); } catch (_) { }
            }
          },
          error: () => {
            if (!st.playing) switchSlotToJpegFallback(st);
          },
        });
      } catch (_) {
        st.wcMode = false;
        switchSlotToJpegFallback(st);
      }
    };

    const feedSlotWebCodecsChunk = (st, payload) => {
      if (cancelled || st.failed || !st.wcDecoder) return;
      let sampleOffset = 0;
      if (!st.wcInfo) {
        const info = parseAvccFromInitSegment(payload);
        if (!info) return;
        st.wcInfo = info;
        sampleOffset = info.afterMoov || 0;
        try {
          st.wcDecoder.configure({
            codec: info.codec,
            description: info.avcc,
            optimizeForLatency: true,
            hardwareAcceleration: slots.length >= 2 ? 'prefer-software' : 'no-preference',
          });
        } catch (_) {
          try {
            st.wcDecoder.configure({
              codec: info.codec,
              description: info.avcc,
              optimizeForLatency: true,
            });
          } catch (_2) {
            switchSlotToJpegFallback(st);
            return;
          }
        }
      }
      if (!st.wcDecoder || st.wcDecoder.state !== 'configured' || sampleOffset >= payload.byteLength) return;
      const samples = extractFmp4VideoSamples(payload, sampleOffset, st.wcInfo.nalLenSize);
      for (let i = 0; i < samples.length; i++) {
        const smp = samples[i];
        if (!st.wcDecoder || st.wcDecoder.state !== 'configured') break;
        if (st.wcDecoder.decodeQueueSize > 8 && !smp.isKey) {
          st.wcGotKey = false;
          continue;
        }
        if (!st.wcGotKey) {
          if (!smp.isKey) continue;
          st.wcGotKey = true;
        }
        try {
          st.wcDecoder.decode(
            new window.EncodedVideoChunk({
              type: smp.isKey ? 'key' : 'delta',
              timestamp: st.wcTsUs,
              duration: smp.durUs,
              data: smp.data,
            })
          );
          st.wcTsUs += smp.durUs;
        } catch (_) {
          st.wcGotKey = false;
        }
      }
    };

    const initSlotMse = (st, meta) => {
      const mime = (meta && meta.mime) || 'video/mp4; codecs="avc1.640020"';
      if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(mime)) {
        switchSlotToJpegFallback(st);
        return;
      }
      const ms = new MediaSource();
      st.ms = ms;
      st.msUrl = URL.createObjectURL(ms);
      st.vid.src = st.msUrl;

      st.vid.addEventListener('error', () => {
        if (!st.playing) switchSlotToJpegFallback(st);
      }, { once: true });

      // 9.5s watchdog: give remote VDSL branch routers (3.5-5s handshake) full time before switching to fallback
      setTimeout(() => {
        if (!cancelled && boundEpoch === camEpoch && !st.playing && !st.fallbackRunning) {
          switchSlotToJpegFallback(st);
        }
      }, 9500);

      ms.addEventListener(
        'sourceopen',
        () => {
          if (cancelled || st.failed || ms.readyState !== 'open') return;
          try {
            const sb = ms.addSourceBuffer(mime);
            sb.mode = 'segments';
            st.sb = sb;
            const openedAt = Date.now();

            const tryPlay = () => {
              if (st.playing || cancelled || !st.vid || st.vid.readyState < 2 || !(st.vid.videoWidth > 0)) return;
              let span = 0;
              try {
                if (st.vid.buffered && st.vid.buffered.length > 0) {
                  const bi = st.vid.buffered.length - 1;
                  const b0 = st.vid.buffered.start(bi);
                  const b1 = st.vid.buffered.end(bi);
                  span = b1 - b0;
                  if (span > 0.9) st.vid.currentTime = Math.max(b0, b1 - 0.42);
                  else if (st.vid.currentTime < b0) st.vid.currentTime = b0;
                }
              } catch (_) { }
              if (span >= 0.2 || Date.now() - openedAt > 1300) {
                st.playing = true;
                st.vid.style.display = 'block';
                if (st.img) st.img.style.display = 'none';
                if (st.ring) {
                  const r = st.ring;
                  st.ring = null;
                  r.finish(() => { if (st.msg) st.msg.style.display = 'none'; });
                } else if (st.msg) st.msg.style.display = 'none';
                if (st.dot) st.dot.style.background = '#10b981';
                st.vid.play().catch(() => { });
              }
            };

            let lastSlotTrimAt = 0;
            sb.addEventListener('updateend', () => {
              st.appending = false;
              tryPlay();
              const nowT = Date.now();
              if (nowT - lastSlotTrimAt > 3200) {
                lastSlotTrimAt = nowT;
                try {
                  if (!sb.updating && st.vid.buffered && st.vid.buffered.length > 0) {
                    const s0 = st.vid.buffered.start(0);
                    if (st.vid.currentTime - s0 > 14) {
                      sb.remove(s0, st.vid.currentTime - 7);
                      return;
                    }
                  }
                } catch (_) { }
              }
              pump(st);
            });

            st.vid.addEventListener('canplay', tryPlay);
            pump(st);
          } catch (_) {
            switchSlotToJpegFallback(st);
          }
        },
        { once: true }
      );
    };

    // Gap healer & lag keeper
    healthTimer = setInterval(() => {
      if (cancelled || boundEpoch !== camEpoch) return;
      for (const st of slots) {
        if (!st.playing || !st.vid || !st.vid.buffered || !st.vid.buffered.length) continue;
        try {
          const bLen = st.vid.buffered.length;
          const firstStart = st.vid.buffered.start(0);
          const lastStart = st.vid.buffered.start(bLen - 1);
          const bufEnd = st.vid.buffered.end(bLen - 1);
          if (st.vid.currentTime < firstStart - 0.05) {
            st.vid.currentTime = firstStart + 0.04;
          } else if (bLen > 1 && st.vid.currentTime < lastStart - 0.05 && st.vid.currentTime >= st.vid.buffered.end(0) - 0.15) {
            st.vid.currentTime = Math.max(lastStart, bufEnd - 0.4);
          }
          const cur = Number(st.vid.currentTime || 0);
          if (Math.abs(cur - st.lastPos) < 0.02) {
            st.stallTicks += 1;
            if (st.stallTicks >= 2 && bufEnd - cur > 0.35) {
              st.vid.currentTime = Math.max(lastStart, bufEnd - 0.35);
              st.vid.play().catch(() => { });
              st.stallTicks = 0;
            }
          } else {
            st.lastPos = cur;
            st.stallTicks = 0;
          }
          const lag = bufEnd - st.vid.currentTime;
          if (lag > 8.0) {
            st.vid.currentTime = Math.max(lastStart, bufEnd - 1.2);
          } else if (lag > 2.8 && st.vid.playbackRate !== 1.03) {
            st.vid.playbackRate = 1.03;
          } else if (lag <= 1.3 && st.vid.playbackRate !== 1.0) {
            st.vid.playbackRate = 1.0;
          }
        } catch (_) { }
      }
    }, 1300);

    (async () => {
      // Ultra-Fast Mobile Streaming v1.6 Turbo:
      // - When WebCodecs (`window.VideoDecoder`) is available (Android System WebView 94+), stream 0-Copy H.264 (`~90 kbps`/cam)
      //   over 1 multiplexed fMP4 socket and render directly onto `<canvas>` with 0ms MSE buffer lag and 0 decoder count limits!
      // - Only fall back to `mjpeg-mux` on legacy WebViews without WebCodecs.
      const useBinaryJpegGrid = !hasWebCodecs && slots.length >= 2;
      const qs = new URLSearchParams({ tab_sid: TAB_SID });
      if (useBinaryJpegGrid) qs.set('format', 'mjpeg-mux');
      if (authToken) qs.set('token', authToken);
      const url = activeBaseUrl + '/api/cctv/mse-mux?' + qs.toString();
      const items = slots.map((s) => ({
        dvr_id: s.tile.dvrId,
        channel: s.tile.channel,
        hd: false,
        mode: 'h264',
      }));

      const paintBinaryJpegToSlot = (st, jpgBytes) => {
        if (!st || !st.img || st.decodingJpg) return;
        st.decodingJpg = true;
        const blob = new Blob([jpgBytes], { type: 'image/jpeg' });
        const nextUrl = URL.createObjectURL(blob);
        const prevUrl = st.jpgObjUrl || '';
        st.jpgObjUrl = nextUrl;
        const done = () => {
          st.decodingJpg = false;
          if (prevUrl) {
            try { URL.revokeObjectURL(prevUrl); } catch (_) { }
          }
        };
        st.img.onload = () => {
          st.playing = true;
          st.img.style.display = 'block';
          if (st.vid) st.vid.style.display = 'none';
          if (st.ring) {
            const r = st.ring;
            st.ring = null;
            r.finish(() => { if (st.msg) st.msg.style.display = 'none'; });
          } else if (st.msg) st.msg.style.display = 'none';
          if (st.dot) st.dot.style.background = '#10b981';
          done();
        };
        st.img.onerror = done;
        st.img.src = nextUrl;
      };

      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}),
          },
          body: JSON.stringify({ exclusive: false, items }),
          signal: ctrl.signal,
        });
        if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);

        const reader = resp.body.getReader();
        const dec = new TextDecoder('utf-8');
        let acc = new Uint8Array(0);

        while (!cancelled && boundEpoch === camEpoch) {
          const { done, value } = await reader.read();
          if (done || cancelled) break;
          if (!value || !value.byteLength) continue;

          if (acc.byteLength === 0) acc = value;
          else {
            const m = new Uint8Array(acc.byteLength + value.byteLength);
            m.set(acc, 0);
            m.set(value, acc.byteLength);
            acc = m;
          }

          let off = 0;
          while (off + 6 <= acc.byteLength) {
            const slotIdx = acc[off];
            const pktType = acc[off + 1];
            const len =
              ((acc[off + 2] << 24) >>> 0) +
              ((acc[off + 3] << 16) >>> 0) +
              ((acc[off + 4] << 8) >>> 0) +
              (acc[off + 5] >>> 0);
            if (off + 6 + len > acc.byteLength) break;

            if (slotIdx !== 0xff && pktType !== 0) {
              const payload = acc.slice(off + 6, off + 6 + len);
              const st = slots[slotIdx];
              if (st && !st.failed) {
                if (pktType === 4 && payload.byteLength > 12) {
                  paintBinaryJpegToSlot(st, payload.subarray(9));
                } else if (pktType === 1) {
                  let meta = {};
                  try { meta = JSON.parse(dec.decode(payload)); } catch (_) { }
                  if (hasWebCodecs && st.ctx) initSlotWebCodecs(st);
                  else initSlotMse(st, meta);
                } else if (pktType === 2) {
                  if (st.wcMode) {
                    feedSlotWebCodecsChunk(st, payload);
                  } else {
                    st.queue.push(payload);
                    if (st.queue.length > 30) st.queue.splice(0, st.queue.length - 16);
                    pump(st);
                  }
                } else if (pktType === 3) {
                  let errObj = {};
                  try { errObj = JSON.parse(dec.decode(payload)); } catch (_) { }
                  if (errObj.code === 'no_signal') {
                    st.failed = true;
                    noSignalChannels.set(st.tile.key, Date.now() + 180000);
                    setTimeout(() => {
                      if (!cancelled && boundEpoch === camEpoch) renderCameraWall();
                    }, 50);
                  } else if (errObj.code === 'bridge_fallback') {
                    st.failed = true;
                    startFallbackSnapshotLoop(st, boundEpoch, () => cancelled);
                  } else if (!st.playing) {
                    // Self-heal transient RTSP port/socket hiccups automatically (fall back to live snapshot poll + retry once)
                    st.transientRetries = (st.transientRetries || 0) + 1;
                    if (st.transientRetries <= 1 && !st.fallbackRunning) {
                      st.fallbackRunning = true;
                      if (st.ring) st.ring.setLabel('جاري إعادة الاتصال...');
                      startFallbackSnapshotLoop(st, boundEpoch, () => cancelled);
                      setTimeout(() => {
                        if (!cancelled && boundEpoch === camEpoch && !st.playing) {
                          if (st.ring) { st.ring.stop(); st.ring = null; }
                          if (st.dot) st.dot.style.background = '#ef4444';
                          if (st.msg) st.msg.textContent = '📵 ' + (errObj.error || 'تعذر الاتصال حالياً');
                        }
                      }, 7500);
                    } else {
                      if (st.ring) { st.ring.stop(); st.ring = null; }
                      if (st.dot) st.dot.style.background = '#ef4444';
                      if (st.msg) st.msg.textContent = '📵 ' + (errObj.error || 'بلا إشارة');
                    }
                  }
                }
              }
            }
            off += 6 + len;
          }
          if (off > 0) acc = off === acc.byteLength ? new Uint8Array(0) : acc.slice(off);
        }
      } catch (_) {
        if (!cancelled && boundEpoch === camEpoch) {
          slots.forEach((st) => {
            if (!st.playing) startFallbackSnapshotLoop(st, boundEpoch, () => cancelled);
          });
        }
      }
    })();

    return {
      stop: () => {
        cancelled = true;
        if (healthTimer) clearInterval(healthTimer);
        try { ctrl.abort(); } catch (_) { }
        for (const st of slots) {
          if (st.ring) { st.ring.stop(); st.ring = null; }
          closeSlotWebCodecs(st);
          if (st.vid) {
            try { st.vid.pause(); } catch (_) { }
            try { st.vid.removeAttribute('src'); } catch (_) { }
          }
          if (st.msUrl) {
            try { URL.revokeObjectURL(st.msUrl); } catch (_) { }
          }
          if (st.jpgObjUrl) {
            try { URL.revokeObjectURL(st.jpgObjUrl); } catch (_) { }
          }
          st.queue.length = 0;
        }
      },
    };
  }

  function startFallbackSnapshotLoop(st, boundEpoch, isCancelledFn) {
    let sinceSeq = 0;
    const loop = async () => {
      if (isCancelledFn() || boundEpoch !== camEpoch || !appVisible) return;
      try {
        const res = await rpc('cctv_action', {
          action: 'poll_wall_frames',
          payload: {
            exclusive: false,
            items: [{ dvr_id: st.tile.dvrId, channel: st.tile.channel, hd: false, since_seq: sinceSeq }],
          },
        });
        const f = res && res.frames && res.frames[st.tile.key];
        if (f && f.ok && f.image) {
          if (f.latest_seq) sinceSeq = Number(f.latest_seq);
          st.playing = true;
          st.img.src = 'data:' + (f.mime || 'image/jpeg') + ';base64,' + f.image;
          st.img.style.display = 'block';
          if (st.ring) {
            const r = st.ring;
            st.ring = null;
            r.finish(() => { if (st.msg) st.msg.style.display = 'none'; });
          } else if (st.msg) st.msg.style.display = 'none';
          if (st.dot) st.dot.style.background = '#10b981';
        }
      } catch (_) { }
      if (!isCancelledFn() && boundEpoch === camEpoch) {
        setTimeout(loop, 280);
      }
    };
    loop();
  }

  // --- Live Camera Audio Engine (AAC + PCM16 G.711 @ Web Audio API with Volume Boost up to 250%) ---
  let mobAudioCtx = null;
  let mobAudioGain = null;
  let mobAudioTarget = null; // { dvrId, channel, label }
  let mobAudioEpoch = 0;
  let mobAudioNextTime = 0;
  let mobAudioAdtsTail = null;
  let mobAudioVolume = 1.5;

  function isMobAudioPlaying(dvrId, ch) {
    return Boolean(mobAudioTarget && mobAudioTarget.dvrId === dvrId && Number(mobAudioTarget.channel) === Number(ch));
  }

  function ensureMobAudioContext() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('متصفح الهاتف لا يدعم تشغيل الصوت الحي');
    if (!mobAudioCtx || mobAudioCtx.state === 'closed') {
      mobAudioCtx = new Ctx();
      mobAudioGain = mobAudioCtx.createGain();
      mobAudioGain.gain.value = mobTalkTarget ? Math.min(mobAudioVolume, 0.95) : mobAudioVolume;
      if (typeof mobAudioCtx.createDynamicsCompressor === 'function') {
        const lim = mobAudioCtx.createDynamicsCompressor();
        lim.threshold.value = -3;
        lim.knee.value = 6;
        lim.ratio.value = 12;
        lim.attack.value = 0.002;
        lim.release.value = 0.08;
        mobAudioGain.connect(lim);
        lim.connect(mobAudioCtx.destination);
        mobAudioCtx._itkLimiter = lim;
      } else {
        mobAudioGain.connect(mobAudioCtx.destination);
      }
    }
    if (mobAudioCtx.state === 'suspended') {
      mobAudioCtx.resume().catch(() => { });
    }
  }

  function sliceTailAdts(u8, maxFrames) {
    const slices = [];
    let i = 0;
    while (i + 7 <= u8.length) {
      if (u8[i] === 0xff && (u8[i + 1] & 0xf0) === 0xf0) {
        const len = ((u8[i + 3] & 0x03) << 11) | (u8[i + 4] << 3) | ((u8[i + 5] & 0xe0) >> 5);
        if (len >= 7 && i + len <= u8.length) {
          slices.push(u8.subarray(i, i + len));
          i += len;
          continue;
        }
      }
      i += 1;
    }
    if (!slices.length) return null;
    const picked = slices.slice(-maxFrames);
    let total = 0;
    picked.forEach((s) => { total += s.length; });
    const out = new Uint8Array(total);
    let off = 0;
    picked.forEach((s) => { out.set(s, off); off += s.length; });
    return { bytes: out, count: picked.length };
  }

  async function playMobAudioChunk(chunk, boundEpoch) {
    if (!chunk || !chunk.data_b64 || !mobAudioCtx || !mobAudioGain) return;
    if (boundEpoch !== mobAudioEpoch || !mobAudioTarget) return;
    const bin = atob(chunk.data_b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    if (!u8.length) return;

    if (chunk.format === 'aac') {
      const prev = mobAudioAdtsTail;
      mobAudioAdtsTail = sliceTailAdts(u8, 2);
      let decU8 = u8;
      let warmCnt = 0;
      if (prev && prev.bytes && prev.bytes.length) {
        decU8 = new Uint8Array(prev.bytes.length + u8.length);
        decU8.set(prev.bytes, 0);
        decU8.set(u8, prev.bytes.length);
        warmCnt = prev.count;
      }
      try {
        const ab = await mobAudioCtx.decodeAudioData(decU8.buffer.slice(0));
        if (boundEpoch !== mobAudioEpoch || !mobAudioTarget) return;
        const sr = Math.max(8000, Number(chunk.sample_rate || 16000) || 16000);
        const fc = Math.max(1, Number(chunk.frame_count || 1) || 1);
        const expDur = (fc * 1024) / sr;
        const warmOff = warmCnt > 0 ? Math.max(0, Math.min(Math.max(0, ab.duration - expDur), (warmCnt * 1024) / sr)) : 0;
        const playDur = Math.max(0.01, Math.min(expDur, ab.duration - warmOff));
        const nowC = mobAudioCtx.currentTime;
        if (mobAudioNextTime < nowC + 0.06) mobAudioNextTime = nowC + 0.44;
        else if (mobAudioNextTime > nowC + 2.2) mobAudioNextTime = nowC + 0.48;
        const src = mobAudioCtx.createBufferSource();
        src.buffer = ab;
        src.connect(mobAudioGain);
        src.start(mobAudioNextTime, warmOff, playDur);
        mobAudioNextTime += playDur;
      } catch (_) { }
      return;
    }

    const cnt = Math.floor(u8.length / 2);
    if (cnt <= 0) return;
    const sr = Math.max(8000, Number(chunk.sample_rate || 8000) || 8000);
    const ab = mobAudioCtx.createBuffer(1, cnt, sr);
    const chD = ab.getChannelData(0);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    for (let i = 0; i < cnt; i++) chD[i] = dv.getInt16(i * 2, true) / 32768;
    const nowC = mobAudioCtx.currentTime;
    const jumped = (mobAudioNextTime < nowC + 0.03) || (mobAudioNextTime > nowC + 1.8);
    if (jumped) {
      mobAudioNextTime = nowC + 0.28;
      const ramp = Math.min(64, cnt);
      for (let i = 0; i < ramp; i++) chD[i] *= (i / ramp);
    }
    const src = mobAudioCtx.createBufferSource();
    src.buffer = ab;
    src.connect(mobAudioGain);
    src.start(mobAudioNextTime);
    mobAudioNextTime += ab.duration;
  }

  function syncMobAudioUi() {
    const allT = getAllCameraTiles();
    document.querySelectorAll('[data-cam-mic]').forEach((btn) => {
      const idx = Number(btn.getAttribute('data-cam-mic') || 0);
      const t = allT[idx];
      if (!t) return;
      const on = isMobAudioPlaying(t.dvrId, t.channel);
      btn.className = 'cam-tile-mic ' + (on ? 'playing' : 'has-mic');
      btn.textContent = on ? '🔊' : '🎙️';
    });

    const isScopedNow = isMobScopedRole();
    const roleLowerNow = String(currentRole || '').toLowerCase();
    const mBtn = $('camModalAudioBtn');
    const vBar = $('camAudioVolBar');
    if (mBtn && camModalState && camModalState.tile) {
      if (isScopedNow && !currentScopePerms.allow_audio) {
        mBtn.style.display = 'none';
        if (vBar) vBar.style.display = 'none';
      } else if (camModalState.playback) {
        // In Playback mode: control the RECORDED video's audio (never Live mic!)
        const pbVid = $('camModalVideo');
        const pbSoundOn = Boolean(pbVid && !pbVid.muted);
        mBtn.style.display = 'inline-flex';
        mBtn.innerHTML = pbSoundOn
          ? '<span class="td-ico">🔊</span><span class="td-lbl">كتم</span>'
          : '<span class="td-ico">🔇</span><span class="td-lbl">صوت</span>';
        mBtn.style.background = pbSoundOn ? 'rgba(16,185,129,0.9)' : '';
        mBtn.style.color = pbSoundOn ? '#ffffff' : '#34d399';
        if (vBar) vBar.style.display = 'none';
      } else {
        mBtn.style.display = 'inline-flex';
        const on = isMobAudioPlaying(camModalState.tile.dvrId, camModalState.tile.channel);
        mBtn.innerHTML = on
          ? '<span class="td-ico">🔊</span><span class="td-lbl">كتم</span>'
          : '<span class="td-ico">🔇</span><span class="td-lbl">صوت</span>';
        mBtn.style.background = on ? 'rgba(16,185,129,0.9)' : '';
        mBtn.style.color = on ? '#ffffff' : '#34d399';
        if (vBar) vBar.style.display = on ? 'flex' : 'none';
      }
    }

    const tBtn = $('camModalTalkBtn');
    if (tBtn && camModalState && camModalState.tile) {
      tBtn.style.display = 'inline-flex';
      const talking = isMobTalkActive(camModalState.tile.dvrId, camModalState.tile.channel);
      tBtn.className = 'mini-btn theater-dock-btn' + (talking ? ' mob-talk-live' : '');
      tBtn.innerHTML = talking
        ? '<span class="td-ico">🔴</span><span class="td-lbl">إيقاف</span>'
        : '<span class="td-ico">🎙️</span><span class="td-lbl">تحدث</span>';
    }

    const pbBtn = $('camPlaybackToggleBtn');
    if (pbBtn) {
      const hidePb = isScopedNow && !currentScopePerms.allow_playback;
      pbBtn.style.display = hidePb ? 'none' : 'inline-flex';
      if (hidePb && $('camPlaybackBar')) $('camPlaybackBar').style.display = 'none';
    }

    const ptzToggle = $('camPtzToggleBtn');
    if (ptzToggle) {
      const hidePtz = roleLowerNow === 'viewer' || (isScopedNow && !currentScopePerms.allow_ptz);
      ptzToggle.style.display = hidePtz ? 'none' : 'inline-flex';
      if (hidePtz && $('camPtzBar')) $('camPtzBar').style.display = 'none';
    }
  }

  // --- Two-Way Audio Talkback on Mobile (Phone Mic -> 8kHz G.711A -> Dahua Speaker) ---
  let mobTalkTarget = null; // { dvrId, channel, label }
  let mobTalkEpoch = 0;
  let mobTalkStream = null;
  let mobTalkCtx = null;
  let mobTalkProc = null;
  let mobTalkBusy = false;
  let mobTalkQueue = [];

  function isMobTalkActive(dvrId, ch) {
    return Boolean(mobTalkTarget && mobTalkTarget.dvrId === dvrId && Number(mobTalkTarget.channel) === Number(ch));
  }

  function encodeMobFloat32ToAlaw8k(float32Arr, inRate) {
    const sr = Math.max(8000, Number(inRate || 48000) || 48000);
    const ratio = sr / 8000;
    const outLen = Math.floor(float32Arr.length / ratio);
    if (outLen <= 0) return null;
    const out = new Uint8Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const st = Math.floor(i * ratio);
      const en = Math.min(float32Arr.length, Math.max(st + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = st; j < en; j++) sum += float32Arr[j];
      let sample = (sum / (en - st)) * 1.7;
      if (sample > 1) sample = 1;
      else if (sample < -1) sample = -1;
      let pcm = Math.round(sample * 32767);
      let mask = 0xd5;
      if (pcm < 0) {
        pcm = -pcm - 1;
        mask = 0x55;
      }
      if (pcm > 32635) pcm = 32635;
      let aval;
      if (pcm >= 256) {
        let exp = 7;
        for (let expMask = 0x4000; (pcm & expMask) === 0 && exp > 0; exp--, expMask >>= 1) { /* seg */ }
        aval = (exp << 4) | ((pcm >> (exp + 3)) & 0x0f);
      } else {
        aval = pcm >> 4;
      }
      out[i] = (aval ^ mask) & 0xff;
    }
    return out;
  }

  function mobUint8ToB64(u8) {
    let bin = '';
    const step = 4096;
    for (let i = 0; i < u8.length; i += step) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, Math.min(u8.length, i + step)));
    }
    return btoa(bin);
  }

  function stopMobTalk(notifyServer) {
    const prev = mobTalkTarget;
    mobTalkEpoch += 1;
    mobTalkTarget = null;
    mobTalkQueue = [];
    mobTalkBusy = false;
    if (mobTalkProc) {
      try { mobTalkProc.onaudioprocess = null; mobTalkProc.disconnect(); } catch (_) { }
      mobTalkProc = null;
    }
    if (mobTalkStream) {
      try { mobTalkStream.getTracks().forEach((tr) => tr.stop()); } catch (_) { }
      mobTalkStream = null;
    }
    if (mobTalkCtx && mobTalkCtx.state !== 'closed') {
      try { mobTalkCtx.close(); } catch (_) { }
    }
    mobTalkCtx = null;
    if (mobAudioGain) {
      mobAudioGain.gain.value = mobAudioVolume;
    }
    syncMobAudioUi();
    if (notifyServer && prev) {
      rpc('cctv_action', { action: 'talk_stop', payload: { dvr_id: prev.dvrId } }).catch(() => { });
    }
  }

  async function toggleMobTalk(tile) {
    if (!tile) return;
    if (camModalState && camModalState.playback) {
      toast('⏪ أنت تشاهد تسجيلاً قديماً — اضغط «🔴 مباشر» أولاً للتحدث الحي');
      return;
    }
    if (isMobTalkActive(tile.dvrId, tile.channel)) {
      stopMobTalk(true);
      toast('🔇 تم إيقاف التحدث عبر الكاميرا');
      return;
    }
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      toast('🔒 يرجى تثبيت آخر تحديث APK لتفعيل صلاحية مايكروفون الهاتف');
      return;
    }

    stopMobTalk(true);

    // Pre-unlock WebAudio contexts synchronously inside tap gesture BEFORE any await!
    let preTalkCtx = null;
    try {
      const CtxPre = window.AudioContext || window.webkitAudioContext;
      if (CtxPre) {
        preTalkCtx = new CtxPre();
        if (preTalkCtx.state === 'suspended') preTalkCtx.resume().catch(() => { });
      }
    } catch (_) { }
    try { ensureMobAudioContext(); } catch (_) { }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (e) {
      if (preTalkCtx && preTalkCtx.state !== 'closed') { try { preTalkCtx.close(); } catch (_) { } }
      toast('⚠️ يرجى السماح بصلاحية المايكروفون للتطبيق من إعدادات الهاتف');
      return;
    }

    const myEpoch = ++mobTalkEpoch;
    mobTalkTarget = { dvrId: tile.dvrId, channel: tile.channel, label: tile.dvrName + ' · ' + tile.label };
    mobTalkStream = stream;
    // Gentle echo-safe ducking while talking in Full-Duplex
    if (mobAudioGain) mobAudioGain.gain.value = Math.min(mobAudioVolume, 0.95);
    syncMobAudioUi();

    try {
      const stRes = await rpc('cctv_action', {
        action: 'talk_start',
        payload: { dvr_id: tile.dvrId, channel: tile.channel },
      });
      if (myEpoch !== mobTalkEpoch) return;
      if (!stRes || !stRes.ok) {
        stopMobTalk(false);
        if (preTalkCtx && preTalkCtx.state !== 'closed') { try { preTalkCtx.close(); } catch (_) { } }
        toast((stRes && stRes.error) || 'هذه الكاميرا لا تدعم التحدث الصوتي حالياً');
        return;
      }
    } catch (err) {
      stopMobTalk(false);
      if (preTalkCtx && preTalkCtx.state !== 'closed') { try { preTalkCtx.close(); } catch (_) { } }
      toast('تعذر فتح التحدث: ' + (err.message || err));
      return;
    }

    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      const ctx = (preTalkCtx && preTalkCtx.state !== 'closed') ? preTalkCtx : new Ctx();
      if (ctx.state === 'suspended') ctx.resume().catch(() => { });
      const src = ctx.createMediaStreamSource(stream);
      const proc = ctx.createScriptProcessor(4096, 1, 1);
      const zero = ctx.createGain();
      zero.gain.value = 0;
      src.connect(proc);
      proc.connect(zero);
      zero.connect(ctx.destination);
      mobTalkCtx = ctx;
      mobTalkProc = proc;

      const pumpQueue = async () => {
        if (mobTalkBusy || myEpoch !== mobTalkEpoch || !mobTalkTarget || !mobTalkQueue.length) return;
        mobTalkBusy = true;
        while (myEpoch === mobTalkEpoch && mobTalkTarget && mobTalkQueue.length > 0) {
          let total = 0;
          for (let i = 0; i < mobTalkQueue.length; i++) total += mobTalkQueue[i].length;
          const merged = new Uint8Array(total);
          let off = 0;
          while (mobTalkQueue.length > 0) {
            const c = mobTalkQueue.shift();
            merged.set(c, off);
            off += c.length;
          }
          const r = await rpc('cctv_action', {
            action: 'talk_chunk',
            payload: { dvr_id: tile.dvrId, channel: tile.channel, data_b64: mobUint8ToB64(merged), format: 'g711a' },
          }).catch((e) => ({ ok: false, error: e.message }));
          if (!r || !r.ok) {
            if (myEpoch === mobTalkEpoch) {
              stopMobTalk(false);
              toast((r && r.error) || 'انقطع اتصال التحدث مع الكاميرا');
            }
            break;
          }
        }
        mobTalkBusy = false;
      };

      proc.onaudioprocess = (ev) => {
        if (myEpoch !== mobTalkEpoch || !mobTalkTarget || !camModalState) {
          if (!camModalState) stopMobTalk(true);
          return;
        }
        const alaw = encodeMobFloat32ToAlaw8k(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
        if (alaw && alaw.length > 0) {
          mobTalkQueue.push(alaw);
          if (mobTalkQueue.length > 10) mobTalkQueue.splice(0, mobTalkQueue.length - 6);
          pumpQueue();
        }
      };

      // Full-Duplex Intercom: auto-open live camera audio if not already listening so you hear the employee live!
      if (!isMobAudioPlaying(tile.dvrId, tile.channel) && (!isMobScopedRole() || currentScopePerms.allow_audio)) {
        toggleMobAudio(tile);
      }
      toast('🎙️🔊 المايك والصوت مفتوحان معاً — تحدث واسمع الموظف الآن');
    } catch (e) {
      stopMobTalk(true);
      toast('تعذر تشغيل المايكروفون: ' + (e.message || e));
    }
  }

  function stopMobAudio(notifyServer) {
    const prev = mobAudioTarget;
    mobAudioEpoch += 1;
    mobAudioTarget = null;
    mobAudioNextTime = 0;
    mobAudioAdtsTail = null;
    if (mobAudioCtx && mobAudioCtx.state === 'running') {
      try {
        if (mobAudioGain) mobAudioGain.disconnect();
        mobAudioGain = mobAudioCtx.createGain();
        mobAudioGain.gain.value = mobTalkTarget ? Math.min(mobAudioVolume, 0.95) : mobAudioVolume;
        mobAudioGain.connect(mobAudioCtx._itkLimiter || mobAudioCtx.destination);
      } catch (_) { }
    }
    syncMobAudioUi();
    if (notifyServer && prev) {
      rpc('cctv_action', { action: 'stop_audio', payload: { dvr_id: prev.dvrId } }).catch(() => { });
    }
  }

  function toggleMobAudio(tile) {
    if (!tile) return;
    if (isMobAudioPlaying(tile.dvrId, tile.channel)) {
      stopMobAudio(true);
      toast('🔇 تم كتم صوت الكاميرا');
      return;
    }
    try {
      ensureMobAudioContext();
    } catch (e) {
      toast(e.message || 'تعذر تشغيل الصوت');
      return;
    }
    if (mobAudioTarget && mobAudioTarget.dvrId !== tile.dvrId) {
      rpc('cctv_action', { action: 'stop_audio', payload: { dvr_id: mobAudioTarget.dvrId } }).catch(() => { });
    }
    mobAudioEpoch += 1;
    const myEpoch = mobAudioEpoch;
    mobAudioTarget = { dvrId: tile.dvrId, channel: tile.channel, label: tile.dvrName + ' · ' + tile.label };
    mobAudioNextTime = 0;
    mobAudioAdtsTail = null;
    syncMobAudioUi();
    toast('🔊 جاري تشغيل صوت: ' + mobAudioTarget.label);

    let lastSeq = 0;
    const poll = async () => {
      if (myEpoch !== mobAudioEpoch || !mobAudioTarget) return;
      if (!appVisible || (currentTab !== 'cameras' && !camModalState)) {
        stopMobAudio(true);
        return;
      }
      try {
        const res = await rpc('cctv_action', {
          action: 'poll_audio',
          payload: { dvr_id: tile.dvrId, channel: tile.channel, since_seq: lastSeq },
        });
        if (myEpoch !== mobAudioEpoch || !mobAudioTarget) return;
        if (!res || !res.ok) {
          stopMobAudio(false);
          toast((res && res.error) || 'هذه الكاميرا لا تحتوي على مايكروفون');
          return;
        }
        if (typeof res.seq === 'number' && res.seq > lastSeq) lastSeq = res.seq;
        if (Array.isArray(res.chunks)) {
          for (const c of res.chunks) await playMobAudioChunk(c, myEpoch);
        }
      } catch (_) { }
      if (myEpoch === mobAudioEpoch && mobAudioTarget) {
        setTimeout(poll, lastSeq === 0 ? 180 : 280);
      }
    };
    poll();
  }

  // --- Fullscreen Helpers (True 100% Edge-to-Edge Android Immersive Fullscreen — NEVER traps Snapshot modals!) ---
  let theaterLandscape = true;
  async function enterNativeFs(_el, wantLandscape) {
    try {
      const hasNative = Boolean(window.AndroidUpdater && typeof window.AndroidUpdater.setImmersiveMode === 'function');
      if (hasNative) {
        window.AndroidUpdater.setImmersiveMode(true, Boolean(wantLandscape));
      } else {
        // Always fullscreen documentElement (never #camModal) so #mediaViewerModal & #toastBox stay visible on top!
        if (!document.fullscreenElement && document.documentElement && document.documentElement.requestFullscreen) {
          document.documentElement.requestFullscreen().catch(() => { });
        }
        if (screen.orientation && screen.orientation.lock) {
          screen.orientation.lock(wantLandscape ? 'landscape' : 'portrait').catch(() => { });
        }
      }
    } catch (_) { }
  }

  function exitNativeFs() {
    try {
      if (window.AndroidUpdater && typeof window.AndroidUpdater.setImmersiveMode === 'function') {
        window.AndroidUpdater.setImmersiveMode(false, false);
      }
    } catch (_) { }
    try {
      if (screen.orientation && screen.orientation.unlock) screen.orientation.unlock();
    } catch (_) { }
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => { });
      }
    } catch (_) { }
  }

  function setWallFullscreen(on) {
    document.body.classList.toggle('wall-fullscreen', Boolean(on));
    if ($('camExitWallFsBtn')) $('camExitWallFsBtn').style.display = on ? 'block' : 'none';
    if (on) {
      enterNativeFs(document.documentElement, true);
    } else {
      if (mobTalkTarget) stopMobTalk(true);
      if (mobAudioTarget) stopMobAudio(true);
      exitNativeFs();
    }
  }

  // --- Enlarged Camera Theater Modal (Main Stream HD + Pinch Zoom + Swipe) ---
  let zoomScale = 1;
  let panX = 0;
  let panY = 0;

  function applyTheaterTransform() {
    const v = $('camModalVideo');
    const im = $('camModalImg');
    const tr = `translate(${panX}px, ${panY}px) scale(${zoomScale})`;
    if (v) v.style.transform = tr;
    if (im) im.style.transform = tr;
    if ($('camResetZoomBtn')) {
      $('camResetZoomBtn').innerHTML = '<span class="td-ico">🔍</span><span class="td-lbl">' + zoomScale.toFixed(1) + 'x</span>';
    }
  }

  function captureWarmPreviewDataUrl(tile) {
    try {
      // 1. If switching SD <-> HD on the same camera inside modal, capture current modal video frame
      const mv = $('camModalVideo');
      if (camModalState && camModalState.tile && camModalState.tile.key === tile.key && mv && mv.style.display !== 'none' && mv.videoWidth > 0) {
        const c = document.createElement('canvas');
        c.width = mv.videoWidth;
        c.height = mv.videoHeight;
        c.getContext('2d').drawImage(mv, 0, 0, c.width, c.height);
        return c.toDataURL('image/jpeg', 0.82);
      }
      // 2. Capture live frame from grid tile canvas/video/img before stopping wall streams (0ms instant open!)
      const allTiles = getAllCameraTiles();
      const perPage = camCols * camCols;
      const pageStart = camPage * perPage;
      for (let i = 0; i < perPage; i++) {
        const pt = allTiles[pageStart + i];
        if (pt && pt.key === tile.key) {
          const cvs = $('mcam_' + i + '_cvs');
          if (cvs && cvs.style.display !== 'none' && cvs.width > 0) {
            return cvs.toDataURL('image/jpeg', 0.82);
          }
          const gv = $('mcam_' + i + '_vid');
          if (gv && gv.style.display !== 'none' && gv.videoWidth > 0) {
            const c = document.createElement('canvas');
            c.width = gv.videoWidth;
            c.height = gv.videoHeight;
            c.getContext('2d').drawImage(gv, 0, 0, c.width, c.height);
            return c.toDataURL('image/jpeg', 0.82);
          }
          const gi = $('mcam_' + i + '_img');
          if (gi && gi.style.display !== 'none' && gi.src) {
            return gi.src;
          }
        }
      }
    } catch (_) { }
    return '';
  }

  function isTheaterPanelOpen() {
    const ptzOpen = $('camPtzBar') && $('camPtzBar').style.display !== 'none';
    const pbOpen = $('camPlaybackBar') && $('camPlaybackBar').style.display !== 'none';
    // Only keep bars pinned when PTZ wheel or Playback timeline is explicitly open; allow clean auto-hide even when Sound or Mic is ON!
    return Boolean(ptzOpen || pbOpen);
  }

  function scheduleTheaterHudAutoHide() {
    if (theaterHudTimer) clearTimeout(theaterHudTimer);
    theaterHudTimer = setTimeout(() => {
      const m = $('camModal');
      if (!m || !camModalState || isTheaterPanelOpen()) return;
      m.classList.add('hud-hidden');
    }, 2600);
  }

  function showTheaterHud(keepOpen) {
    const m = $('camModal');
    if (m) m.classList.remove('hud-hidden');
    if (theaterHudTimer) clearTimeout(theaterHudTimer);
    if (!keepOpen && camModalState) scheduleTheaterHudAutoHide();
  }

  function toggleTheaterHud() {
    const m = $('camModal');
    if (!m) return;
    if (m.classList.contains('hud-hidden') || m.classList.contains('immersive')) {
      m.classList.remove('hud-hidden');
      m.classList.remove('immersive');
      scheduleTheaterHudAutoHide();
    } else if (!isTheaterPanelOpen()) {
      m.classList.add('hud-hidden');
      if (theaterHudTimer) clearTimeout(theaterHudTimer);
    }
  }

  async function captureTheaterSnapshotNow() {
    if (!camModalState || !camModalState.tile) return;
    const tile = camModalState.tile;
    const mv = $('camModalVideo');
    const mi = $('camModalImg');
    let srcW = 0;
    let srcH = 0;
    let drawEl = null;
    if (mv && mv.style.display !== 'none' && mv.videoWidth > 0) {
      drawEl = mv;
      srcW = mv.videoWidth;
      srcH = mv.videoHeight;
    } else if (mi && mi.style.display !== 'none' && mi.naturalWidth > 0) {
      drawEl = mi;
      srcW = mi.naturalWidth;
      srcH = mi.naturalHeight;
    }
    if (!drawEl) {
      toast('⏳ انتظر ظهور صورة الكاميرا أولاً');
      return;
    }
    try {
      const c = document.createElement('canvas');
      c.width = srcW;
      c.height = srcH;
      const ctx = c.getContext('2d');
      ctx.drawImage(drawEl, 0, 0, srcW, srcH);
      // Clean subtle executive watermark bar at bottom
      const barH = Math.max(26, Math.round(srcH * 0.055));
      ctx.fillStyle = 'rgba(4, 9, 18, 0.72)';
      ctx.fillRect(0, srcH - barH, srcW, barH);
      ctx.fillStyle = '#f6cf86';
      ctx.font = 'bold ' + Math.max(12, Math.round(barH * 0.54)) + 'px sans-serif';
      const stamp = new Date().toLocaleString('ar-EG');
      ctx.fillText('ELKHAWAGA · ' + tile.dvrName + ' - ' + tile.label + ' · ' + stamp, 12, srcH - Math.round(barH * 0.28));

      const dataUrl = c.toDataURL('image/jpeg', 0.92);
      const fname = 'ELKHAWAGA_' + String(tile.dvrName || 'cam').replace(/\s+/g, '_') + '_CH' + tile.channel + '_' + Date.now() + '.jpg';
      if ($('mediaViewerTitle')) $('mediaViewerTitle').textContent = '📸 لقطة: ' + tile.dvrName + ' · ' + tile.label;
      if ($('mediaViewerBody')) {
        $('mediaViewerBody').innerHTML =
          '<div style="display:flex;flex-direction:column;gap:10px;width:100%;">' +
          '<img src="' + dataUrl + '" style="max-width:100%;border-radius:12px;border:1px solid rgba(234,192,137,0.35);" />' +
          '<div style="display:flex;gap:8px;">' +
          '<a href="' + dataUrl + '" download="' + esc(fname) + '" class="btn btn-gold btn-sm" style="flex:1;text-decoration:none;">⬇️ حفظ بالهاتف</a>' +
          '<button type="button" id="shareSnapBtn" class="btn btn-primary btn-sm" style="flex:1;">📤 مشاركة (واتساب)</button>' +
          '</div></div>';
        on('shareSnapBtn', 'click', async () => {
          try {
            const resp = await fetch(dataUrl);
            const blob = await resp.blob();
            const file = new File([blob], fname, { type: 'image/jpeg' });
            if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
              await navigator.share({ title: tile.dvrName + ' · ' + tile.label, files: [file] });
            } else {
              toast('استخدم زر «حفظ بالهاتف» ثم شاركها على واتساب');
            }
          } catch (_) { }
        });
      }
      if ($('mediaViewerModal')) $('mediaViewerModal').style.display = 'flex';
      toast('📸 تم التقاط اللقطة بدقة عالية');
    } catch (e) {
      toast('تعذر التقاط اللقطة: ' + (e.message || e));
    }
  }

  function openCamModal(allTiles, index, forceHd) {
    if (!allTiles || !allTiles.length) return;
    const safeIdx = ((index % allTiles.length) + allTiles.length) % allTiles.length;
    const tile = allTiles[safeIdx];
    // DMSS Mobile Fluent Mode: open Warm Sub-Stream SD in 0.1s by default (zero black screen!), and switch to HD on tap!
    const wantHd = forceHd !== undefined ? Boolean(forceHd) : false;
    const previewUrl = captureWarmPreviewDataUrl(tile);

    stopWallStreams();
    if (camModalState && camModalState.player) {
      try { camModalState.player.stop(); } catch (_) { }
    }

    const wasAudioOn = Boolean(mobAudioTarget);
    const nextEpoch = ((camModalState && camModalState.epoch) || 0) + 1;
    camModalState = { tiles: allTiles, index: safeIdx, tile, hd: wantHd, epoch: nextEpoch, player: null };

    // Always stop previous camera's Mic & Audio when switching to a DIFFERENT channel (keep only if toggling SD <-> HD on the exact same camera)
    if (mobTalkTarget && !isMobTalkActive(tile.dvrId, tile.channel)) {
      stopMobTalk(true);
    }
    if (mobAudioTarget && !isMobAudioPlaying(tile.dvrId, tile.channel)) {
      stopMobAudio(true);
    }

    zoomScale = 1;
    panX = 0;
    panY = 0;
    applyTheaterTransform();

    $('camModalTitle').textContent = tile.dvrName + ' — ' + tile.label;
    if ($('camModalCounter')) $('camModalCounter').textContent = (safeIdx + 1) + '/' + allTiles.length;
    if ($('camModalFavBtn')) {
      const fOn = isMobFavorite(tile.dvrId, tile.channel);
      $('camModalFavBtn').classList.toggle('is-fav', fOn);
      $('camModalFavBtn').textContent = fOn ? '★' : '☆';
    }
    $('camModalSub').textContent = wantHd
      ? '⏳ جاري الترقية إلى الدقة العالية HD...'
      : '⚡ بث فوري سلس (Fluent SD) · اضغط HD لأعلى دقة';
    const hdBtn = $('camModalHdBtn');
    hdBtn.textContent = wantHd ? '✨ HD' : '⚡ HD';
    hdBtn.classList.toggle('hd-active', wantHd);

    const mv = $('camModalVideo');
    if (mv) {
      mv.controls = false;
      mv.muted = true;
      mv.style.display = 'none';
    }
    if ($('camPbBackLiveBtn')) $('camPbBackLiveBtn').style.display = 'none';
    if ($('camPbPrevMinBtn')) $('camPbPrevMinBtn').style.display = 'none';
    if ($('camPbNextMinBtn')) $('camPbNextMinBtn').style.display = 'none';
    const mImg = $('camModalImg');
    $('camModalStatus').style.display = 'none';
    if (previewUrl && mImg) {
      mImg.src = previewUrl;
      mImg.style.display = 'block';
      showTheaterRing(wantHd ? 'جاري تحميل الدقة العالية HD...' : 'جاري فتح البث المباشر...', wantHd ? 2400 : 1600, false);
    } else {
      if (mImg) mImg.style.display = 'none';
      showTheaterRing(wantHd ? 'جاري تحميل الدقة العالية HD...' : 'جاري فتح البث المباشر...', 2400, true);
    }
    $('camModal').style.display = 'flex';
    // Direct 1-Tap Fullscreen Cinema: open immediately in true edge-to-edge Landscape fullscreen (no redundant portrait step!)
    enterNativeFs(document.documentElement, theaterLandscape);
    if ($('camModalFsBtn')) {
      $('camModalFsBtn').textContent = theaterLandscape ? '📱' : '↻';
      $('camModalFsBtn').title = theaterLandscape ? 'الوضع العمودي' : 'الوضع الأفقي العريض';
    }
    showTheaterHud(false);
    syncMobAudioUi();

    camModalState.player = startSingleMsePlayer(tile, wantHd, nextEpoch);
  }

  function closeCamModal() {
    if (!camModalState) return;
    hideTheaterRing();
    if (theaterHudTimer) { clearTimeout(theaterHudTimer); theaterHudTimer = null; }
    if (mobTalkTarget) stopMobTalk(true);
    if (mobAudioTarget) stopMobAudio(true);
    if (camModalState.player) {
      try { camModalState.player.stop(); } catch (_) { }
    }
    camModalState = null;
    theaterLandscape = true;
    const mv = $('camModalVideo');
    if (mv) { mv.controls = false; mv.muted = true; }
    $('camModal').classList.remove('immersive');
    $('camModal').classList.remove('hud-hidden');
    $('camModal').style.display = 'none';
    $('camPtzBar').style.display = 'none';
    if ($('camPlaybackBar')) $('camPlaybackBar').style.display = 'none';
    if ($('camPbBackLiveBtn')) $('camPbBackLiveBtn').style.display = 'none';
    if ($('camPbPrevMinBtn')) $('camPbPrevMinBtn').style.display = 'none';
    if ($('camPbNextMinBtn')) $('camPbNextMinBtn').style.display = 'none';
    if ($('camAudioVolBar')) $('camAudioVolBar').style.display = 'none';
    if (!document.body.classList.contains('wall-fullscreen')) exitNativeFs();
    syncMobAudioUi();
    if (currentTab === 'cameras' && camLivePlaying) {
      renderCameraWall();
    }
  }

  function startSingleMsePlayer(tile, wantHd, myModalEpoch) {
    let cancelled = false;
    let ctrl = null;
    const vid = $('camModalVideo');
    const statusEl = $('camModalStatus');
    let msUrl = '';
    let healthTimer = null;
    let retryTimer = null;
    let fallbackWatchdog = null;
    let activeCanPlayFn = null;
    let activeErrFn = null;
    let mseRetryCount = 0;

    const detachVidHandlers = () => {
      if (vid && activeCanPlayFn) {
        try { vid.removeEventListener('canplay', activeCanPlayFn); } catch (_) { }
        activeCanPlayFn = null;
      }
      if (vid && activeErrFn) {
        try { vid.removeEventListener('error', activeErrFn); } catch (_) { }
        activeErrFn = null;
      }
    };

    const cleanupMseAttempt = () => {
      detachVidHandlers();
      if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
      if (ctrl) { try { ctrl.abort(); } catch (_) { } ctrl = null; }
      if (vid) {
        try { vid.pause(); } catch (_) { }
        try {
          if (vid.hasAttribute('src') || vid.src) {
            vid.removeAttribute('src');
            vid.load();
          }
        } catch (_) { }
      }
      if (msUrl) {
        try { URL.revokeObjectURL(msUrl); } catch (_) { }
        msUrl = '';
      }
    };

    let modalFallbackActive = false;
    const fbCtrl = new AbortController();
    let modalJpgUrl = '';

    const scheduleMseSelfHeal = (reason) => {
      if (cancelled || modalFallbackActive || !camModalState || camModalState.epoch !== myModalEpoch) return;
      cleanupMseAttempt();
      mseRetryCount += 1;
      if (mseRetryCount > 4) {
        startModalJpegFallback();
        return;
      }
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        if (!cancelled && !modalFallbackActive && camModalState && camModalState.epoch === myModalEpoch) {
          runMseAttempt();
        }
      }, mseRetryCount === 1 ? 300 : Math.min(2500, mseRetryCount * 700));
    };

    const runMseAttempt = async () => {
      if (cancelled || modalFallbackActive || !camModalState || camModalState.epoch !== myModalEpoch) return;
      cleanupMseAttempt();
      ctrl = new AbortController();
      const myCtrl = ctrl;

      const qs = new URLSearchParams({
        dvr_id: tile.dvrId,
        channel: String(tile.channel),
        hd: wantHd ? '1' : '0',
        mode: 'h264',
        tab_sid: TAB_SID,
        _t: String(Date.now()),
      });
      if (authToken) qs.set('token', authToken);
      const url = activeBaseUrl + '/api/cctv/mse?' + qs.toString();

      try {
        const resp = await fetch(url, {
          method: 'GET',
          headers: authToken ? { Authorization: 'Bearer ' + authToken } : {},
          signal: myCtrl.signal,
        });
        if (cancelled || myCtrl.signal.aborted) return;
        if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);

        const mime = resp.headers.get('X-Codec-Mime') || 'video/mp4; codecs="avc1.640020"';
        const codec = resp.headers.get('X-Video-Codec') || 'H.264';
        if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(mime)) {
          throw new Error('MSE unsupported');
        }

        const ms = new MediaSource();
        msUrl = URL.createObjectURL(ms);
        vid.src = msUrl;

        await new Promise((resolve, reject) => {
          const tm = setTimeout(() => reject(new Error('sourceopen timeout')), 3000);
          ms.addEventListener('sourceopen', () => { clearTimeout(tm); resolve(); }, { once: true });
        });
        if (cancelled || myCtrl.signal.aborted) return;

        const sb = ms.addSourceBuffer(mime);
        sb.mode = 'segments';
        const queue = [];
        let appending = false;
        let started = false;
        const t0 = Date.now();
        let lastTrimAt = 0;

        const pump = () => {
          if (cancelled || myCtrl.signal.aborted || !sb || ms.readyState !== 'open' || appending || sb.updating || !queue.length) return;
          appending = true;
          let chunk;
          if (queue.length === 1) chunk = queue.shift();
          else {
            let total = 0;
            for (let i = 0; i < queue.length; i++) total += queue[i].byteLength;
            chunk = new Uint8Array(total);
            let off = 0;
            while (queue.length) { const p = queue.shift(); chunk.set(p, off); off += p.byteLength; }
          }
          try {
            sb.appendBuffer(chunk);
          } catch (err) {
            appending = false;
            // CRITICAL ANDROID WEBVIEW FIX: NEVER drop raw fMP4 bytes on QuotaExceededError (dropping mid-box bytes causes MEDIA_ERR_DECODE -> black screen at ~30s)!
            const isQuota = Boolean(err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || ''))));
            if (isQuota && vid && vid.buffered && vid.buffered.length > 0 && !sb.updating) {
              const s0 = vid.buffered.start(0);
              const safeCut = vid.currentTime - 7;
              if (safeCut > s0 + 1) {
                queue.unshift(chunk);
                try { sb.remove(s0, safeCut); return; } catch (_) { }
              }
            }
            scheduleMseSelfHeal('quota_or_append_err');
          }
        };

        const maybePlay = () => {
          if (started || cancelled || myCtrl.signal.aborted || modalFallbackActive || vid.readyState < 2 || !(vid.videoWidth > 0)) return;
          let span = 0;
          try {
            if (vid.buffered && vid.buffered.length > 0) {
              const bi = vid.buffered.length - 1;
              const b0 = vid.buffered.start(bi);
              const b1 = vid.buffered.end(bi);
              span = b1 - b0;
              if (span > 0.65) vid.currentTime = Math.max(b0, b1 - 0.28);
              else if (vid.currentTime < b0) vid.currentTime = b0;
            }
          } catch (_) { }
          if (span >= 0.08 || vid.readyState >= 3 || Date.now() - t0 > 950) {
            started = true;
            mseRetryCount = 0;
            vid.style.display = 'block';
            if ($('camModalImg')) $('camModalImg').style.display = 'none';
            statusEl.style.display = 'none';
            finishTheaterRing();
            $('camModalSub').textContent = `● LIVE ${wantHd ? 'HD' : 'SD'} · ${codec} · ${vid.videoWidth}×${vid.videoHeight}`;
            vid.play().catch(() => { });
          }
        };

        sb.addEventListener('updateend', () => {
          appending = false;
          maybePlay();
          const nowT = Date.now();
          if (nowT - lastTrimAt > 3000) {
            lastTrimAt = nowT;
            try {
              if (!sb.updating && vid.buffered && vid.buffered.length > 0) {
                const s0 = vid.buffered.start(0);
                // Proactive 7-14s GOP-safe mobile ring buffer keeps Android WebView well below its ~12-15MB MSE quota forever!
                if (vid.currentTime - s0 > 14) {
                  sb.remove(s0, vid.currentTime - 7);
                  return;
                }
              }
            } catch (_) { }
          }
          pump();
        });

        activeCanPlayFn = maybePlay;
        activeErrFn = () => {
          if (cancelled || myCtrl.signal.aborted) return;
          scheduleMseSelfHeal('video_decode_err');
        };
        vid.addEventListener('canplay', activeCanPlayFn);
        vid.addEventListener('error', activeErrFn);

        let lastPos = -1;
        let stalls = 0;
        let emptyBufTicks = 0;
        healthTimer = setInterval(() => {
          if (cancelled || myCtrl.signal.aborted) return;
          if (vid.error || ms.readyState !== 'open') {
            scheduleMseSelfHeal('ms_closed_or_err');
            return;
          }
          if (!started) return;
          if (!vid.buffered || !vid.buffered.length) {
            emptyBufTicks += 1;
            if (emptyBufTicks >= 5) scheduleMseSelfHeal('empty_buf');
            return;
          }
          emptyBufTicks = 0;
          try {
            const bLen = vid.buffered.length;
            const firstStart = vid.buffered.start(0);
            const lastStart = vid.buffered.start(bLen - 1);
            const bufEnd = vid.buffered.end(bLen - 1);
            if (vid.currentTime < firstStart - 0.05) {
              vid.currentTime = firstStart + 0.04;
            } else if (bLen > 1 && vid.currentTime < lastStart - 0.05 && vid.currentTime >= vid.buffered.end(0) - 0.15) {
              vid.currentTime = Math.max(lastStart, bufEnd - 0.35);
            }
            const cur = Number(vid.currentTime || 0);
            const lag = bufEnd - cur;
            if (lag > 2.4) {
              vid.currentTime = Math.max(lastStart, bufEnd - 0.35);
            } else if (lag > 1.05 && vid.playbackRate !== 1.04) {
              vid.playbackRate = 1.04;
            } else if (lag <= 0.55 && vid.playbackRate !== 1.0) {
              vid.playbackRate = 1.0;
            }
            if (Math.abs(cur - lastPos) < 0.02) {
              stalls += 1;
              if (stalls >= 6) {
                stalls = 0;
                scheduleMseSelfHeal('frozen_playhead');
                return;
              }
              if (stalls >= 2 && lag > 0.3) {
                vid.currentTime = Math.max(lastStart, bufEnd - 0.3);
                vid.play().catch(() => { });
              }
            } else {
              lastPos = cur;
              stalls = 0;
            }
          } catch (_) { }
        }, 1000);

        const reader = resp.body.getReader();
        while (!cancelled && !myCtrl.signal.aborted && camModalState && camModalState.epoch === myModalEpoch) {
          const { done, value } = await reader.read();
          if (done || cancelled || myCtrl.signal.aborted) break;
          if (value && value.byteLength) {
            queue.push(value);
            // NEVER splice raw fMP4 bytes mid-box! If decoder falls severely behind, cleanly reconnect on a fresh keyframe.
            if (queue.length > 150) {
              scheduleMseSelfHeal('queue_overflow');
              return;
            }
            pump();
          }
        }
        // If stream ended naturally (e.g., transient server/DVR drop), seamlessly self-heal instead of leaving screen black!
        if (!cancelled && !myCtrl.signal.aborted && camModalState && camModalState.epoch === myModalEpoch) {
          scheduleMseSelfHeal('stream_eof');
        }
      } catch (_) {
        if (cancelled || myCtrl.signal.aborted || !camModalState || camModalState.epoch !== myModalEpoch) return;
        scheduleMseSelfHeal('fetch_err');
      }
    };

    runMseAttempt();

    function startModalJpegFallback() {
      if (cancelled || modalFallbackActive || !camModalState || camModalState.epoch !== myModalEpoch) return;
      modalFallbackActive = true;
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
      cleanupMseAttempt();
      vid.style.display = 'none';
      const im = $('camModalImg');
      (async () => {
        const qs = new URLSearchParams({ tab_sid: TAB_SID + '_mod', format: 'mjpeg-mux' });
        if (authToken) qs.set('token', authToken);
        try {
          const resp = await fetch(activeBaseUrl + '/api/cctv/mse-mux?' + qs.toString(), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}),
            },
            body: JSON.stringify({
              exclusive: false,
              // Always use Sub-Stream SD for JPEG fallback so 91KB 3MP frames never choke the office 5 Mbps upload!
              items: [{ dvr_id: tile.dvrId, channel: tile.channel, hd: false }],
            }),
            signal: fbCtrl.signal,
          });
          if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);
          const reader = resp.body.getReader();
          const dec = new TextDecoder('utf-8');
          let acc = new Uint8Array(0);
          let decoding = false;
          while (!cancelled && camModalState && camModalState.epoch === myModalEpoch) {
            const { done, value } = await reader.read();
            if (done || cancelled) break;
            if (!value || !value.byteLength) continue;
            if (acc.byteLength === 0) acc = value;
            else {
              const m = new Uint8Array(acc.byteLength + value.byteLength);
              m.set(acc, 0);
              m.set(value, acc.byteLength);
              acc = m;
            }
            let off = 0;
            while (off + 6 <= acc.byteLength) {
              const slotIdx = acc[off];
              const pktType = acc[off + 1];
              const len =
                ((acc[off + 2] << 24) >>> 0) +
                ((acc[off + 3] << 16) >>> 0) +
                ((acc[off + 4] << 8) >>> 0) +
                (acc[off + 5] >>> 0);
              if (off + 6 + len > acc.byteLength) break;
              if (slotIdx !== 0xff && pktType === 4 && len > 12 && !decoding) {
                decoding = true;
                const jpg = acc.slice(off + 6 + 9, off + 6 + len);
                const nextUrl = URL.createObjectURL(new Blob([jpg], { type: 'image/jpeg' }));
                const prevUrl = modalJpgUrl;
                modalJpgUrl = nextUrl;
                const finish = () => {
                  decoding = false;
                  if (prevUrl) { try { URL.revokeObjectURL(prevUrl); } catch (_) { } }
                };
                im.onload = () => {
                  im.style.display = 'block';
                  statusEl.style.display = 'none';
                  finishTheaterRing();
                  $('camModalSub').textContent = `● LIVE ${wantHd ? 'HD' : 'SD'} · بث مباشر فائق التوافق`;
                  finish();
                };
                im.onerror = finish;
                im.src = nextUrl;
              } else if (slotIdx !== 0xff && pktType === 3 && im.style.display === 'none') {
                try {
                  const eo = JSON.parse(dec.decode(acc.slice(off + 6, off + 6 + len)));
                  if (eo && eo.error) {
                    hideTheaterRing();
                    statusEl.style.display = 'flex';
                    statusEl.textContent = '⚠️ ' + eo.error;
                  }
                } catch (_) { }
              }
              off += 6 + len;
            }
            if (off > 0) acc = off === acc.byteLength ? new Uint8Array(0) : acc.slice(off);
          }
        } catch (_) { }
      })();
    }

    fallbackWatchdog = setTimeout(() => {
      if (!cancelled && camModalState && camModalState.epoch === myModalEpoch && vid.style.display === 'none' && !modalFallbackActive) {
        startModalJpegFallback();
      }
    }, 11000);

    return {
      stop: () => {
        cancelled = true;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        if (fallbackWatchdog) { clearTimeout(fallbackWatchdog); fallbackWatchdog = null; }
        cleanupMseAttempt();
        try { fbCtrl.abort(); } catch (_) { }
        if (modalJpgUrl) {
          try { URL.revokeObjectURL(modalJpgUrl); } catch (_) { }
        }
      },
    };
  }

  // =========================================================================
  // 2. DEVICES, GROUPS & ALLOWED SITES
  // =========================================================================
  async function loadDevicesAndGroups(silent) {
    try {
      const [relDevs, lanDevs, grps, sites] = await Promise.all([
        rpc('get_relay_devices', {}).catch(() => []),
        rpc('get_devices', {}).catch(() => []),
        rpc('get_relay_groups', {}).catch(() => ({ groups: [] })),
        rpc('get_allowed_sites', {}).catch(() => []),
      ]);

      const rArr = (Array.isArray(relDevs) ? relDevs : (relDevs && relDevs.devices) || []).map((d) => ({ ...d, _src: 'relay' }));
      const lArr = (Array.isArray(lanDevs) ? lanDevs : (lanDevs && lanDevs.devices) || []).map((d) => ({ ...d, _src: 'lan' }));
      devicesList = rArr.concat(lArr);
      groupsList = (grps && Array.isArray(grps.groups)) ? grps.groups : [];
      allowedSites = Array.isArray(sites) ? sites : [];

      renderDevicesKpis();
      syncGroupDropdown();
      renderDevicesCards();
      renderGroupsCards();
      renderAllowedSites();
    } catch (e) {
      if (!silent) toast('تعذر تحديث الأجهزة: ' + (e.message || e));
    }
  }

  function renderDevicesKpis() {
    const tot = devicesList.length;
    const onl = devicesList.filter((d) => d.online).length;
    const blk = devicesList.filter((d) => d.blocked).length;
    const opn = Math.max(0, tot - blk);
    $('devKpiTotal').textContent = tot;
    $('devKpiOnline').textContent = onl;
    $('devKpiBlocked').textContent = blk;
    $('devKpiOpen').textContent = opn;
  }

  function syncGroupDropdown() {
    const sel = $('devGroupFilter');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML =
      '<option value="">كل الفروع</option>' +
      groupsList.map((g) => `<option value="${esc(g.group_id || g.id)}">${esc(g.name)}</option>`).join('');
    if (prev) sel.value = prev;
  }

  function getGroupName(gid) {
    const g = groupsList.find((x) => (x.group_id || x.id) === gid);
    return g ? g.name : 'بدون مجموعة';
  }

  function renderDevicesCards() {
    const box = $('devicesCardsList');
    if (!box) return;
    const q = ($('devSearchInput').value || '').trim().toLowerCase();
    const gf = $('devGroupFilter').value || '';

    const filtered = devicesList.filter((d) => {
      if (gf && d.group_id !== gf) return false;
      if (q) {
        const hay = `${d.label || ''} ${d.hostname || ''} ${d.ip || ''} ${getGroupName(d.group_id)}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      box.innerHTML = '<div class="empty-state">لا توجد أجهزة مطابقة للبحث</div>';
      return;
    }

    box.innerHTML = filtered
      .map((d) => {
        const id = d.device_id || d.id;
        const title = d.label || d.hostname || id;
        const grp = getGroupName(d.group_id);
        const onlineB = d.online
          ? '<span class="badge green">🟢 متصل</span>'
          : '<span class="badge gray">⚫ غير متصل</span>';
        const netB = d.blocked
          ? '<span class="badge red">🔒 النت مقفول</span>'
          : '<span class="badge blue">🌐 النت مفتوح</span>';
        const usbB = d.usb_blocked ? '<span class="badge amber">🔌 USB مقفول</span>' : '';
        const rdId = String(d.rustdesk_id || '').trim();
        const rdPw = String(d.rustdesk_password || 'KH2027kh').trim();

        const isOwner = isMobExecutiveOwner();
        if (document.documentElement.getAttribute('data-ui-skin') === 'executive') {
          const ramPct = Number(d.ram_used_pct || 0);
          const diskTot = Number(d.disk_total_gb || 0);
          const diskFree = Number(d.disk_free_gb || 0);
          const diskUsedPct = diskTot > 0 ? Math.round(((diskTot - diskFree) / diskTot) * 100) : 0;
          const isOpen = d.online && !d.blocked;
          const stCls = !d.online ? 'is-offline' : (d.blocked ? 'is-blocked' : 'is-open');
          return (
            `<div class="card mob-sp-devcard ${stCls}">` +
            `<div class="mob-sp-devtop">` +
            `<div class="mob-sp-devico">💻</div>` +
            `<div style="flex:1;min-width:0;">` +
            `<div class="dev-title" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(title)}</div>` +
            `<div class="dev-meta" style="margin:2px 0 0;">🏢 ${esc(grp)} · <span dir="ltr">${esc(d.ip || '—')}</span></div>` +
            `</div>` +
            onlineB +
            `</div>` +
            ((ramPct > 0 || diskTot > 0)
              ? `<div class="mob-sp-bars">` +
              `<div class="mob-sp-bar-item"><span>RAM ${ramPct || 0}%</span><div class="mob-sp-track"><i style="width:${Math.min(100, ramPct)}%;background:${ramPct >= 88 ? '#ef4444' : '#34d399'}"></i></div></div>` +
              `<div class="mob-sp-bar-item"><span>C: ${diskTot ? (diskFree + 'G حر') : '—'}</span><div class="mob-sp-track"><i style="width:${Math.min(100, diskUsedPct)}%;background:${diskFree < 12 && diskTot ? '#ef4444' : '#EAC089'}"></i></div></div>` +
              `</div>`
              : '') +
            (isOwner
              ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin:8px 0;">${netB}${usbB}</div>` +
                `<div class="mob-sp-pills-row">` +
                `<button type="button" class="mob-sp-act gold" data-dev-shot="${esc(id)}" data-title="${esc(title)}" data-src="${d._src}">📸 عرض شاشة الموظف</button>` +
                `</div>`
              : `<div class="mob-sp-toggles-row">` +
                `<div class="mob-sp-swwrap">` +
                `<span>${d.blocked ? '🔒 النت مقفول' : '🌐 النت مفتوح'}</span>` +
                `<button type="button" class="mob-ios-sw ${isOpen ? 'on' : ''}" ${!d.online ? 'disabled' : ''} data-dev-cmd="${d.blocked ? 'unblock' : 'block'}" data-id="${esc(id)}" data-src="${d._src}"></button>` +
                `</div>` +
                `<div class="mob-sp-swwrap">` +
                `<span>${d.usb_blocked ? '🔌 USB محمي' : '🔓 USB مفتوح'}</span>` +
                `<button type="button" class="mob-ios-sw ${d.usb_blocked ? 'gold' : ''}" ${!d.online ? 'disabled' : ''} data-dev-cmd="${d.usb_blocked ? 'usb_unblock' : 'usb_block'}" data-id="${esc(id)}" data-src="${d._src}"></button>` +
                `</div>` +
                `</div>` +
                `<div class="mob-sp-pills-row">` +
                `<button type="button" class="mob-sp-act" data-dev-shot="${esc(id)}" data-title="${esc(title)}" data-src="${d._src}">📸 شاشة</button>` +
                `<button type="button" class="mob-sp-act" data-dev-cmd="optimize_pc" data-id="${esc(id)}" data-src="${d._src}">🧹 تسريع</button>` +
                (rdId ? `<button type="button" class="mob-sp-act gold" data-rd-id="${esc(rdId)}" data-rd-pw="${esc(rdPw)}">🛠️ RustDesk</button>` : '') +
                `</div>`) +
            `</div>`
          );
        }

        return (
          `<div class="card">` +
          `<div class="card-head-row">` +
          `<div class="dev-title">${esc(title)}</div>` +
          `<div style="display:flex;gap:4px;flex-wrap:wrap;">${onlineB}${netB}${usbB}</div>` +
          `</div>` +
          `<div class="dev-meta">🏢 ${esc(grp)} · 💻 ${esc(d.hostname || '—')} · 🌐 <span dir="ltr">${esc(d.ip || '—')}</span></div>` +
          `<div class="act-row">` +
          (isOwner
            ? `<button type="button" class="act-btn" data-dev-shot="${esc(id)}" data-title="${esc(title)}" data-src="${d._src}">📸 عرض شاشة الموظف</button>`
            : `<button type="button" class="act-btn lock" data-dev-cmd="block" data-id="${esc(id)}" data-src="${d._src}">🔒 قفل النت</button>` +
              `<button type="button" class="act-btn unlock" data-dev-cmd="unblock" data-id="${esc(id)}" data-src="${d._src}">🌐 فتح النت</button>` +
              `<button type="button" class="act-btn" data-dev-cmd="${d.usb_blocked ? 'usb_unblock' : 'usb_block'}" data-id="${esc(id)}" data-src="${d._src}">${d.usb_blocked ? '🔓 فتح USB' : '🔌 قفل USB'}</button>` +
              `<button type="button" class="act-btn" data-dev-shot="${esc(id)}" data-title="${esc(title)}" data-src="${d._src}">📸 شاشة</button>` +
              `<button type="button" class="act-btn" data-dev-cmd="optimize_pc" data-id="${esc(id)}" data-src="${d._src}">🧹 تسريع</button>` +
              (rdId ? `<button type="button" class="act-btn" data-rd-id="${esc(rdId)}" data-rd-pw="${esc(rdPw)}">🛠️ RustDesk</button>` : '')) +
          `</div>` +
          `</div>`
        );
      })
      .join('');
  }

  function renderGroupsCards() {
    const box = $('groupsCardsList');
    if (!box) return;
    if (!groupsList.length) {
      box.innerHTML = '<div class="empty-state">لا توجد مجموعات فروع مسجلة</div>';
      return;
    }

    const isOwner = isMobExecutiveOwner();
    box.innerHTML = groupsList
      .map((g) => {
        const gid = g.group_id || g.id;
        const count = devicesList.filter((d) => d.group_id === gid).length;
        const onCnt = devicesList.filter((d) => d.group_id === gid && d.online).length;
        return (
          `<div class="card">` +
          `<div class="card-head-row">` +
          `<div class="dev-title">🏢 ${esc(g.name)}</div>` +
          `<span class="badge blue">${onCnt}/${count} جهاز</span>` +
          `</div>` +
          (isOwner
            ? `<div class="dev-meta">🛡️ وضع المتابعة الآمن للمالك</div>`
            : `<div class="act-row">` +
              `<button type="button" class="act-btn lock" data-grp-cmd="block" data-gid="${esc(gid)}">🔒 قفل الفرع</button>` +
              `<button type="button" class="act-btn unlock" data-grp-cmd="unblock" data-gid="${esc(gid)}">🌐 فتح الفرع</button>` +
              `<button type="button" class="act-btn" data-grp-cmd="usb_block" data-gid="${esc(gid)}">🔌 قفل USB</button>` +
              `<button type="button" class="act-btn" data-grp-msg="${esc(gid)}" data-gname="${esc(g.name)}">📢 رسالة للفرع</button>` +
              `</div>`) +
          `</div>`
        );
      })
      .join('');
  }

  function renderAllowedSites() {
    const box = $('allowedSitesChips');
    if (!box) return;
    if (!allowedSites.length) {
      box.innerHTML = '<div class="empty-state" style="width:100%;padding:12px;">لا توجد مواقع مضافة</div>';
      return;
    }
    box.innerHTML = allowedSites
      .map(
        (s) =>
          `<span class="chip" dir="ltr"><span>${esc(s)}</span><button type="button" data-rm-site="${esc(s)}">✕</button></span>`
      )
      .join('');
  }

  // =========================================================================
  // 3. DLP ALERTS, UPLOADED ARCHIVE & WHATSAPP BOT
  // =========================================================================
  async function loadAlertsAndArchive(silent) {
    try {
      const ackFilter = $('alertAckSelect').value;
      const [alrRes, upRes, waRes] = await Promise.all([
        rpc('get_relay_alerts', { alertType: null, acked: ackFilter === '' ? null : ackFilter }).catch(() => ({ alerts: [], unacked: 0 })),
        rpc('get_uploaded_files', {
          channel: $('archiveChannelSel').value || null,
          search: ($('archiveSearchInp').value || '').trim() || null,
          page: 1,
          pageSize: 50,
          tzOffsetMins: new Date().getTimezoneOffset(),
        }).catch(() => ({ files: [] })),
        rpc('get_wa_bot_status', {}).catch(() => null),
      ]);

      alertsList = Array.isArray(alrRes) ? alrRes : (alrRes && alrRes.alerts) || [];
      const unacked = Number((alrRes && alrRes.unacked) || 0);
      const nb = $('navUnreadBadge');
      if (nb) {
        nb.textContent = unacked > 99 ? '99+' : String(unacked);
        nb.style.display = unacked > 0 ? 'inline-block' : 'none';
      }

      archiveList = (upRes && Array.isArray(upRes.files)) ? upRes.files : [];
      waStatus = waRes;

      renderAlertsCards();
      renderArchiveCards();
      renderWaCard();
    } catch (e) {
      if (!silent) toast('تعذر جلب التنبيهات: ' + (e.message || e));
    }
  }

  function renderAlertsCards() {
    const box = $('alertsCardsList');
    if (!box) return;
    if (!alertsList.length) {
      box.innerHTML = '<div class="empty-state">🎉 لا توجد تنبيهات غير مقروءة حالياً</div>';
      return;
    }

    box.innerHTML = alertsList
      .slice(0, 80)
      .map((a) => {
        const id = a.id || a.alert_id;
        const dt = a.created_at ? new Date(a.created_at).toLocaleString('ar-EG') : '';
        const sev = String(a.severity || 'high').toLowerCase();
        const badgeCls = sev === 'critical' || sev === 'high' ? 'red' : 'amber';
        return (
          `<div class="card">` +
          `<div class="card-head-row">` +
          `<span class="badge ${badgeCls}">${esc(a.alert_type || 'تنبيه أمني')}</span>` +
          `<span style="font-size:11px;color:#94a3b8;">${esc(dt)}</span>` +
          `</div>` +
          `<div style="font-size:13px;font-weight:700;margin-top:6px;line-height:1.5;">${esc(a.message || a.title || '')}</div>` +
          `<div class="dev-meta">💻 ${esc(a.device_label || a.hostname || a.device_id || '—')}</div>` +
          `<div class="act-row">` +
          (a.has_screenshot || a.screenshot_b64 || a.alert_type === 'exfil'
            ? `<button type="button" class="act-btn" data-alr-media="${esc(id)}">🖼️ عرض اللقطة</button>`
            : '') +
          (!a.acked
            ? `<button type="button" class="act-btn unlock" data-alr-ack="${esc(id)}">✓ تأكيد القراءة</button>`
            : `<span class="badge gray">مقروء</span>`) +
          `</div>` +
          `</div>`
        );
      })
      .join('');
  }

  function renderArchiveCards() {
    const box = $('archiveCardsList');
    if (!box) return;
    if (!archiveList.length) {
      box.innerHTML = '<div class="empty-state">لا توجد ملفات مؤرشفة مطابقة</div>';
      return;
    }

    box.innerHTML = archiveList
      .map((f) => {
        const fid = f.file_id || f.id;
        const kb = Math.max(1, Math.round(Number(f.file_size || f.size_bytes || 0) / 1024));
        const dt = f.uploaded_at || f.created_at ? new Date(f.uploaded_at || f.created_at).toLocaleString('ar-EG') : '';
        const dlUrl =
          activeBaseUrl +
          '/api/uploads/' +
          encodeURIComponent(fid) +
          '?inline=1' +
          (authToken ? '&token=' + encodeURIComponent(authToken) : '');
        const chBadge = String(f.channel || '').includes('whatsapp')
          ? '<span class="badge green">واتساب ويب</span>'
          : '<span class="badge blue">متصفح</span>';

        return (
          `<div class="card">` +
          `<div class="card-head-row">` +
          `<div class="dev-title" style="word-break:break-all;">📄 ${esc(f.file_name || fid)}</div>` +
          chBadge +
          `</div>` +
          `<div class="dev-meta">💻 ${esc(f.device_label || f.hostname || '—')} · ${kb} KB · ${esc(dt)}</div>` +
          (f.recipient ? `<div class="dev-meta">👤 المستلم: ${esc(f.recipient)}</div>` : '') +
          `<div class="act-row">` +
          `<a href="${esc(dlUrl)}" target="_blank" class="act-btn unlock" style="text-decoration:none;">⬇ فتح / تحميل الملف الأصلي</a>` +
          `</div>` +
          `</div>`
        );
      })
      .join('');
  }

  function renderWaCard() {
    const box = $('waStatusCard');
    if (!box) return;
    if (!waStatus) {
      box.innerHTML = '<div class="empty-state">تعذر جلب حالة بوت الواتساب</div>';
      return;
    }
    const connected = Boolean(waStatus.connected || waStatus.ready);
    box.innerHTML =
      `<div class="card-head-row">` +
      `<strong>💬 بوت تنبيهات الواتساب</strong>` +
      `<span class="badge ${connected ? 'green' : 'red'}">${connected ? '🟢 متصل ويعمل' : '🔴 غير متصل'}</span>` +
      `</div>` +
      `<div class="dev-meta" style="margin-top:8px;">يرسل التنبيهات المصوّرة وتقارير رفع الملفات تلقائياً للإدارة.</div>` +
      `<div class="act-row">` +
      `<button type="button" id="waTestMsgBtn" class="act-btn unlock">📨 إرسال رسالة اختبارية الآن</button>` +
      `</div>`;
    const btn = $('waTestMsgBtn');
    if (btn) {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await rpc('send_wa_bot_test', {});
          toast('✅ تم إرسال رسالة الاختبار على الواتساب');
        } catch (e) {
          toast('فشل الإرسال: ' + (e.message || e));
        }
        btn.disabled = false;
      });
    }
  }

  // =========================================================================
  // 4. BIOMETRICS ATTENDANCE CENTER
  // =========================================================================
  async function loadBiometricsData(silent) {
    try {
      const devId = $('bioDeviceSel').value || '';
      const q = ($('bioSearchInp').value || '').trim();
      const res = await rpc('biometrics_action', {
        action: 'overview',
        payload: { device_id: devId, search: q, limit: 200 },
      });
      if (res && res.ok) {
        bioDevices = Array.isArray(res.devices) ? res.devices : [];
        bioLogs = Array.isArray(res.logs) ? res.logs : [];
        bioSummary = res.summary || {};
        renderBioKpis();
        syncBioDeviceSelect();
        renderBioLogs();
        renderBioMachines();
      }
    } catch (e) {
      if (!silent) toast('تعذر تحميل بيانات البصمة: ' + (e.message || e));
    }
  }

  function renderBioKpis() {
    const tot = Number(bioSummary.total_devices || bioDevices.length || 0);
    const onl = Number(bioSummary.online_devices != null ? bioSummary.online_devices : bioDevices.filter((d) => d.online).length);
    $('bioTotDev').textContent = tot;
    $('bioOnDev').textContent = onl;
    $('bioOffDev').textContent = Math.max(0, tot - onl);
    $('bioTodayCnt').textContent = Number(bioSummary.today_logs || 0);
  }

  function syncBioDeviceSelect() {
    const sel = $('bioDeviceSel');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML =
      '<option value="">كل الماكينات (' + bioDevices.length + ')</option>' +
      bioDevices.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
    if (prev) sel.value = prev;
  }

  function renderBioLogs() {
    const box = $('bioLogsList');
    if (!box) return;
    const q = ($('bioSearchInp').value || '').trim().toLowerCase();
    const devF = $('bioDeviceSel').value || '';

    const list = bioLogs.filter((r) => {
      if (devF && r.device_id !== devF) return false;
      if (q) {
        const hay = `${r.employee_id || ''} ${r.employee_name || ''} ${r.branch || ''} ${r.device_name || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!list.length) {
      box.innerHTML = '<div class="empty-state">لا توجد حركات بصمة مطابقة</div>';
      return;
    }

    box.innerHTML = list
      .slice(0, 150)
      .map((r) => {
        const isOut = String(r.punch_type || '').includes('out');
        const pBadge = isOut
          ? '<span class="badge amber">انصراف</span>'
          : '<span class="badge green">حضور</span>';
        return (
          `<div class="card" style="padding:10px 12px;">` +
          `<div class="card-head-row">` +
          `<div class="dev-title">👤 ${esc(r.employee_name || ('موظف #' + r.employee_id))} <span style="color:#94a3b8;font-size:11.5px;">(#${esc(r.employee_id)})</span></div>` +
          pBadge +
          `</div>` +
          `<div class="dev-meta">🏢 ${esc(r.device_name || r.branch || '—')} · 🕒 <span dir="ltr">${esc(r.punch_time || '')}</span></div>` +
          `</div>`
        );
      })
      .join('');
  }

  function renderBioMachines() {
    const box = $('bioMachinesList');
    if (!box) return;
    if (!bioDevices.length) {
      box.innerHTML = '<div class="empty-state">لا توجد ماكينات بصمة مضافة</div>';
      return;
    }
    box.innerHTML = bioDevices
      .map((d) => {
        const stB = d.online
          ? `<span class="badge green">🟢 متصل (${Number(d.latency_ms || 1)}ms)</span>`
          : `<span class="badge red">🔴 مفصول</span>`;
        return (
          `<div class="card">` +
          `<div class="card-head-row">` +
          `<div class="dev-title">🕒 ${esc(d.name)}</div>` +
          stB +
          `</div>` +
          `<div class="dev-meta">${esc(d.vendor === 'hikvision' ? 'Hikvision' : 'ZKTeco')} · <span dir="ltr">${esc(d.ip)}:${esc(d.port)}</span></div>` +
          `<div class="act-row">` +
          `<button type="button" class="act-btn unlock" data-bio-pull="${esc(d.id)}">🔄 سحب البصمات</button>` +
          `<button type="button" class="act-btn" data-bio-probe="${esc(d.id)}">📡 فحص الاتصال</button>` +
          `</div>` +
          `</div>`
        );
      })
      .join('');
  }

  // =========================================================================
  // 5. EXECUTIVE HOME TAB
  // =========================================================================
  function renderHomeOverview() {
    const onDevs = devicesList.filter((d) => d.online).length;
    const blkDevs = devicesList.filter((d) => d.blocked).length;
    const totalCams = dvrsList.filter((d) => d.enabled !== false).reduce((acc, d) => acc + Number(d.channels_count || d.channels || 0), 0);
    const bioOn = bioDevices.filter((d) => d.online).length;

    const roleLbl = MOB_ROLE_LABELS[String(currentRole || '').toLowerCase()] || currentRole;
    $('homeHeroCard').innerHTML =
      `<div style="font-size:12px;color:var(--gold);font-weight:800;">👋 مرحباً ${esc(currentUser)} · ${esc(roleLbl)}</div>` +
      `<div style="font-size:17px;font-weight:900;margin-top:4px;">${isMobExecutiveOwner() ? 'لوحة المتابعة التنفيذية الآمنة' : 'لوحة تحكم الموبايل الموحّدة'}</div>`;

    $('homeSummaryGrid').innerHTML =
      `<div class="card"><div style="font-size:22px;font-weight:900;color:#34d399;">${onDevs}/${devicesList.length}</div><div class="dev-meta">أجهزة الفروع المتصلة (${blkDevs} مقفول)</div></div>` +
      `<div class="card"><div style="font-size:22px;font-weight:900;color:#38bdf8;">${dvrsList.length} فروع</div><div class="dev-meta">إجمالي ${totalCams} قناة كاميرا مراقبة</div></div>` +
      `<div class="card"><div style="font-size:22px;font-weight:900;color:#e3b94e;">${bioOn}/${bioDevices.length}</div><div class="dev-meta">ماكينات البصمة المتصلة الآن</div></div>` +
      `<div class="card"><div style="font-size:22px;font-weight:900;color:#fca5a5;">${alertsList.filter((a) => !a.acked).length}</div><div class="dev-meta">تنبيهات أمنية بانتظار المراجعة</div></div>`;
  }

  // =========================================================================
  // NAVIGATION & EVENT BINDINGS
  // =========================================================================
  const MOB_ROLE_LABELS = {
    super: '👑 سوبر أدمن',
    owner: '👑 المالك التنفيذي · وضع آمن',
    admin: '🛡️ مدير النظام',
    branch_manager: '🏢 مدير فرع',
    area_manager: '🗺️ مدير منطقة',
    sales_manager: '📊 مدير مبيعات',
  };

  function isMobExecutiveOwner(r = currentRole) {
    return Boolean(authToken) && String(r || '').trim().toLowerCase() === 'owner';
  }

  function isMobScopedRole(r = currentRole) {
    return Boolean(authToken) && MOB_SCOPED_ROLES.has(String(r || '').trim().toLowerCase());
  }

  async function pullMyMobileScope() {
    if (!activeBaseUrl || !authToken) return;
    try {
      const r = await fetch(activeBaseUrl.replace(/\/+$/, '') + '/api/my-scope?t=' + Date.now(), {
        headers: { Authorization: 'Bearer ' + authToken },
        cache: 'no-store',
      });
      if (!r.ok) return;
      const d = await r.json();
      if (d && d.ok) {
        if (d.role) {
          currentRole = String(d.role).toLowerCase();
          try { localStorage.setItem('itk_mob_role', currentRole); } catch (_) { }
        }
        if (isMobScopedRole(currentRole)) {
          currentScopePerms = normalizeMobScopePerms(d.scope_perms || {}, d.allowed_bio_ids || []);
        } else {
          currentScopePerms = {
            allow_audio: true,
            allow_playback: true,
            allow_clip_download: true,
            allow_talk: true,
            allow_ptz: true,
            allow_ai_vms: true,
            allow_biometrics: true,
          };
        }
        try { localStorage.setItem('itk_mob_scope_perms', JSON.stringify(currentScopePerms)); } catch (_) { }
      }
    } catch (_) { }
  }

  function switchMainTab(tab) {
    if (isMobScopedRole()) {
      const allowBio = Boolean(currentScopePerms && currentScopePerms.allow_biometrics);
      if (tab !== 'cameras' && (tab !== 'biometrics' || !allowBio)) {
        tab = 'cameras';
      }
    }
    currentTab = tab;
    document.querySelectorAll('.nav-tab').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-tab') === tab);
    });
    document.querySelectorAll('.tab-view').forEach((s) => {
      s.classList.toggle('active', s.id === 'tab-' + tab);
    });

    if (tab === 'cameras') {
      if (!dvrsList.length) loadCamerasConfig(true);
      else renderCameraWall();
    } else {
      stopWallStreams();
    }

    if (tab === 'devices' && !isMobScopedRole()) loadDevicesAndGroups(true);
    if (tab === 'alerts' && !isMobScopedRole()) loadAlertsAndArchive(true);
    if (tab === 'biometrics') loadBiometricsData(true);
    if (tab === 'home' && !isMobScopedRole()) renderHomeOverview();
  }

  // --- Central System Skin (Controlled by Super Admin Only, Synced Across Web & Mobile) ---
  function isMobSuperAdmin() {
    return Boolean(authToken) && String(currentRole || '').toLowerCase() === 'super';
  }

  function applyMobileSkin(skin) {
    const safe = skin === 'executive' ? 'executive' : 'classic';
    activeUiSkin = safe;
    document.documentElement.setAttribute('data-ui-skin', safe);
    try { localStorage.setItem('itk_mob_ui_skin', safe); } catch (_) { }
    syncMobileSkinUi();
  }

  function syncMobileSkinUi() {
    const isSuper = isMobSuperAdmin();
    const isOwner = isMobExecutiveOwner();
    const isScoped = isMobScopedRole();
    const isViewerOrScoped = isScoped || isOwner || String(currentRole || '').toLowerCase() === 'viewer';
    document.body.classList.toggle('mob-scoped-role', isScoped);
    document.body.classList.toggle('mob-owner-role', isOwner);
    document.body.classList.toggle('mob-scoped-no-bio', isScoped && !currentScopePerms.allow_biometrics);
    document.body.classList.toggle('mob-scoped-no-audio', isScoped && !currentScopePerms.allow_audio);
    document.body.classList.remove('mob-scoped-no-talk');
    document.body.classList.toggle('mob-scoped-no-playback', isScoped && !currentScopePerms.allow_playback);
    document.body.classList.toggle('mob-scoped-allow-ptz', isScoped && Boolean(currentScopePerms.allow_ptz));
    if ($('mobDvrAdminBtn')) {
      $('mobDvrAdminBtn').style.display = isViewerOrScoped ? 'none' : 'inline-flex';
    }
    const topBtn = $('topSkinBtn');
    const card = $('superSkinCard');
    const lbl = $('superSkinStateLbl');
    if (topBtn) {
      topBtn.style.display = isSuper ? 'inline-flex' : 'none';
      topBtn.textContent = activeUiSkin === 'executive' ? '✨' : '🎨';
    }
    if (card) {
      card.style.display = isSuper ? 'flex' : 'none';
    }
    if (lbl) {
      lbl.textContent = activeUiSkin === 'executive'
        ? 'المظهر الحالي: هوية الخواجة الرسمية ✨'
        : 'المظهر الحالي: الثيم الأصلي الكلاسيكي 🏛️';
    }
    const subEl = document.querySelector('.brand-sub');
    if (subEl) {
      subEl.textContent = isScoped
        ? (MOB_ROLE_LABELS[String(currentRole || '').toLowerCase()] || 'متابعة الفروع') + (currentScopePerms.allow_biometrics ? ' · الكاميرات والحضور' : ' · الكاميرات')
        : (isOwner ? '👑 المالك التنفيذي · وضع المتابعة الآمن' : 'الإدارة الذكية والكاميرات المباشرة');
    }
  }

  async function pullCentralSkin() {
    if (!activeBaseUrl) return;
    try {
      const r = await fetch(activeBaseUrl.replace(/\/+$/, '') + '/api/ui-skin?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      if (d && (d.skin === 'classic' || d.skin === 'executive') && d.skin !== activeUiSkin) {
        applyMobileSkin(d.skin);
      }
    } catch (_) { }
  }

  async function toggleCentralSkinBySuper() {
    if (!isMobSuperAdmin()) return;
    const next = activeUiSkin === 'executive' ? 'classic' : 'executive';
    applyMobileSkin(next);
    try {
      const r = await fetch(activeBaseUrl.replace(/\/+$/, '') + '/api/ui-skin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}),
        },
        body: JSON.stringify({ skin: next }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        toast('⚠️ ' + (d.error || 'تعذر حفظ المظهر على السيرفر'));
        return;
      }
      toast(
        next === 'executive'
          ? '✨ تم تفعيل «هوية الخواجة الرسمية» للجميع (موبايل + ويب)'
          : '🏛️ تمت العودة لـ «الثيم الأصلي» للجميع (موبايل + ويب)'
      );
    } catch (_) {
      toast('🎨 تم تبديل المظهر محلياً');
    }
  }

  if ($('topSkinBtn')) {
    $('topSkinBtn').addEventListener('click', toggleCentralSkinBySuper);
  }
  if ($('toggleSuperSkinModalBtn')) {
    $('toggleSuperSkinModalBtn').addEventListener('click', toggleCentralSkinBySuper);
  }

  async function bootAppAfterLogin() {
    await pullMyMobileScope();
    $('loginScreen').style.display = 'none';
    $('appShell').style.display = 'flex';
    $('logoutBtn').style.display = 'inline-flex';
    updateConnUi(true);
    syncMobileSkinUi();
    pullCentralSkin();
    syncMobFavoritesFromServer().catch(() => { });

    if (isMobScopedRole()) {
      dvrsList = [];
      switchMainTab('cameras');
      await loadCamerasConfig(true);
      if (currentScopePerms && currentScopePerms.allow_biometrics) {
        loadBiometricsData(true);
      }
      return;
    }

    // Load Cameras immediately + background prefetch other tabs
    await loadCamerasConfig(true);
    loadDevicesAndGroups(true);
    loadAlertsAndArchive(true);
    loadBiometricsData(true);
  }

  function on(id, ev, fn) {
    const el = $(id);
    if (el) el.addEventListener(ev, fn);
  }

  // Bind UI listeners
  document.addEventListener('click', async (e) => {
    const target = (e.target && e.target.nodeType === 3) ? e.target.parentElement : e.target;
    if (!target || !target.closest) return;

    const navBtn = target.closest('.nav-tab');
    if (navBtn) {
      switchMainTab(navBtn.getAttribute('data-tab'));
      return;
    }

    const jumpBtn = target.closest('[data-jump-tab]');
    if (jumpBtn) {
      switchMainTab(jumpBtn.getAttribute('data-jump-tab'));
      return;
    }

    const brBtn = target.closest('[data-br]');
    if (brBtn) {
      camSelectedBranch = brBtn.getAttribute('data-br');
      camPage = 0;
      renderCamBranchBar();
      renderCameraWall();
      return;
    }

    const sheetBrBtn = target.closest('[data-sheet-br]');
    if (sheetBrBtn) {
      camSelectedBranch = sheetBrBtn.getAttribute('data-sheet-br') || 'all';
      if (camActiveZone === 'favorites') camActiveZone = 'all';
      camPage = 0;
      closeBranchSheet();
      renderCamBranchBar();
      renderCameraWall();
      return;
    }

    const sheetFavBtn = target.closest('[data-sheet-fav]');
    if (sheetFavBtn) {
      camSelectedBranch = 'all';
      camActiveZone = 'favorites';
      camPage = 0;
      closeBranchSheet();
      renderCamBranchBar();
      renderCameraWall();
      return;
    }

    const zoneBtn = target.closest('#camZoneBar [data-zone]');
    if (zoneBtn) {
      camActiveZone = zoneBtn.getAttribute('data-zone') || 'all';
      camPage = 0;
      renderCamBranchBar();
      renderCameraWall();
      return;
    }

    const favTileBtn = target.closest('[data-cam-fav]');
    if (favTileBtn) {
      e.stopPropagation();
      if (Date.now() - lastCamGridSwipeAt < 360) return;
      const key = favTileBtn.getAttribute('data-cam-fav') || '';
      const lbl = favTileBtn.getAttribute('data-cam-fav-lbl') || '';
      const p = key.lastIndexOf(':');
      if (p > 0) toggleMobFavorite(key.slice(0, p), Number(key.slice(p + 1)), lbl);
      return;
    }

    const pbPresetBtn = target.closest('[data-pb-preset]');
    if (pbPresetBtn && camModalState && camModalState.tile) {
      const preset = pbPresetBtn.getAttribute('data-pb-preset');
      document.querySelectorAll('[data-pb-preset]').forEach((b) => b.classList.toggle('active', b === pbPresetBtn));
      showTheaterHud(true);
      const nowD = new Date();
      if ($('camPbDateInp')) $('camPbDateInp').value = mobFmtDt(nowD).slice(0, 10);
      let startD = new Date(nowD.getFullYear(), nowD.getMonth(), nowD.getDate(), 0, 0, 0);
      if (preset === '15m') startD = new Date(nowD.getTime() - 15 * 60 * 1000);
      else if (preset === '60m') startD = new Date(nowD.getTime() - 60 * 60 * 1000);
      else if (preset === '180m') startD = new Date(nowD.getTime() - 180 * 60 * 1000);

      // Instant streaming for 15m / 60m / 180m without waiting on DVR mediaFileFind!
      if (preset !== 'today') {
        const endD = new Date(Math.min(nowD.getTime(), startD.getTime() + 60000));
        startMobilePlaybackStream(camModalState.tile, mobFmtDt(startD), mobFmtDt(endD));
      }
      searchMobileRecordingsRange(camModalState.tile, mobFmtDt(startD), mobFmtDt(nowD), preset === 'today');
      return;
    }

    const colBtn = target.closest('[data-cam-cols]');
    if (colBtn) {
      camCols = Number(colBtn.getAttribute('data-cam-cols') || 2);
      camPage = 0;
      renderCameraWall();
      return;
    }

    const dotBtn = target.closest('[data-cam-dot]');
    if (dotBtn) {
      const nextP = Number(dotBtn.getAttribute('data-cam-dot') || 0);
      if (nextP !== camPage) {
        camPage = nextP;
        renderCameraWall();
      }
      return;
    }

    const micBtn = target.closest('[data-cam-mic]');
    if (micBtn) {
      e.stopPropagation();
      if (Date.now() - lastCamGridSwipeAt < 360) return;
      const idx = Number(micBtn.getAttribute('data-cam-mic') || 0);
      const t = getAllCameraTiles()[idx];
      if (t) toggleMobAudio(t);
      return;
    }

    const tileEl = target.closest('[data-open-idx]');
    if (tileEl) {
      if (Date.now() - lastCamGridSwipeAt < 360) return;
      const idx = Number(tileEl.getAttribute('data-open-idx') || 0);
      openCamModal(getAllCameraTiles(), idx, true);
      return;
    }

    const ptzBtn = target.closest('[data-ptz]');
    if (ptzBtn) {
      // Handled by continuous DMSS 360° wheel & hold controller
      return;
    }

    // Device subtabs
    const devSub = target.closest('[data-dev-sub]');
    if (devSub) {
      const k = devSub.getAttribute('data-dev-sub');
      document.querySelectorAll('[data-dev-sub]').forEach((b) => b.classList.toggle('active', b === devSub));
      if ($('devSubList')) $('devSubList').style.display = k === 'list' ? 'block' : 'none';
      if ($('devSubGroups')) $('devSubGroups').style.display = k === 'groups' ? 'block' : 'none';
      if ($('devSubSites')) $('devSubSites').style.display = k === 'sites' ? 'block' : 'none';
      return;
    }

    // Device command
    const devCmdBtn = target.closest('[data-dev-cmd]');
    if (devCmdBtn) {
      if (isMobExecutiveOwner()) {
        toast('👑 وضع المتابعة الآمن للمالك — لا يمكن تعديل أو قفل/فتح الأجهزة');
        return;
      }
      const id = devCmdBtn.getAttribute('data-id');
      const cmd = devCmdBtn.getAttribute('data-dev-cmd');
      const src = devCmdBtn.getAttribute('data-src');
      devCmdBtn.disabled = true;
      try {
        await rpc(src === 'lan' ? 'send_device_command' : 'send_relay_command', {
          deviceId: id,
          command: cmd,
          token: authToken,
          actorUsername: currentUser,
          actorRole: currentRole,
        });
        toast('✅ تم إرسال الأمر للجهاز بنجاح');
        setTimeout(() => loadDevicesAndGroups(true), 900);
      } catch (err) {
        toast('فشل إرسال الأمر: ' + (err.message || err));
      }
      devCmdBtn.disabled = false;
      return;
    }

    // Device live screenshot
    const shotBtn = target.closest('[data-dev-shot]');
    if (shotBtn) {
      const id = shotBtn.getAttribute('data-dev-shot');
      const title = shotBtn.getAttribute('data-title');
      const src = shotBtn.getAttribute('data-src');
      if ($('mediaViewerTitle')) $('mediaViewerTitle').textContent = '📸 شاشة: ' + title;
      if ($('mediaViewerBody')) $('mediaViewerBody').innerHTML = '<div style="color:#94a3b8;">⏳ جاري التقاط صورة حية لشاشة الجهاز...</div>';
      if ($('mediaViewerModal')) $('mediaViewerModal').style.display = 'flex';
      try {
        await rpc('request_screenshot', { deviceId: id, transport: src, mode: 'once' });
        await new Promise((r) => setTimeout(r, 2400));
        const shot = await rpc('get_screenshot', { deviceId: id, transport: src });
        const b64 = (shot && (shot.image || shot.screenshot_b64 || shot.data)) || '';
        if (b64) {
          const srcUrl = b64.startsWith('data:') ? b64 : 'data:image/jpeg;base64,' + b64;
          if ($('mediaViewerBody')) $('mediaViewerBody').innerHTML = `<img src="${srcUrl}" style="max-width:100%;border-radius:10px;" />`;
        } else {
          if ($('mediaViewerBody')) $('mediaViewerBody').innerHTML = '<div style="color:#fca5a5;">لم تصل اللقطة بعد — تأكد أن الجهاز متصل ثم حاول ثانية</div>';
        }
      } catch (err) {
        if ($('mediaViewerBody')) $('mediaViewerBody').innerHTML = `<div style="color:#fca5a5;">${esc(err.message || err)}</div>`;
      }
      return;
    }

    // RustDesk mobile deep link
    const rdBtn = target.closest('[data-rd-id]');
    if (rdBtn) {
      const rdId = rdBtn.getAttribute('data-rd-id').replace(/\s+/g, '');
      const rdPw = rdBtn.getAttribute('data-rd-pw') || 'KH2027kh';
      window.location.href = 'rustdesk://connect/' + encodeURIComponent(rdId) + '?password=' + encodeURIComponent(rdPw);
      return;
    }

    // Group command
    const grpCmdBtn = target.closest('[data-grp-cmd]');
    if (grpCmdBtn) {
      if (isMobExecutiveOwner()) {
        toast('👑 وضع المتابعة الآمن للمالك — لا يمكن تعديل أو قفل/فتح الفروع');
        return;
      }
      const gid = grpCmdBtn.getAttribute('data-gid');
      const cmd = grpCmdBtn.getAttribute('data-grp-cmd');
      grpCmdBtn.disabled = true;
      try {
        await rpc('send_group_command', {
          groupId: gid,
          command: cmd,
          token: authToken,
          actorUsername: currentUser,
          actorRole: currentRole,
        });
        toast('✅ تم إرسال الأمر لجميع أجهزة الفرع');
        setTimeout(() => loadDevicesAndGroups(true), 900);
      } catch (err) {
        toast('فشل: ' + (err.message || err));
      }
      grpCmdBtn.disabled = false;
      return;
    }

    const grpMsgBtn = target.closest('[data-grp-msg]');
    if (grpMsgBtn) {
      const gid = grpMsgBtn.getAttribute('data-gid');
      const gname = grpMsgBtn.getAttribute('data-gname');
      const txt = prompt('اكتب نص الرسالة الفورية لأجهزة فرع «' + gname + '»:');
      if (txt && txt.trim()) {
        try {
          await rpc('send_group_command', {
            groupId: gid,
            command: 'msg:' + txt.trim(),
            token: authToken,
            actorUsername: currentUser,
            actorRole: currentRole,
          });
          toast('📢 تم إرسال الرسالة لشاشات الفرع');
        } catch (err) {
          toast('فشل: ' + (err.message || err));
        }
      }
      return;
    }

    const rmSiteBtn = target.closest('[data-rm-site]');
    if (rmSiteBtn) {
      if (isMobExecutiveOwner()) return;
      const site = rmSiteBtn.getAttribute('data-rm-site');
      try {
        await rpc('remove_site', { site });
        toast('🗑 تم حذف الموقع');
        loadDevicesAndGroups(true);
      } catch (err) {
        toast('فشل: ' + (err.message || err));
      }
      return;
    }

    // Alerts subtabs
    const alrSub = target.closest('[data-alr-sub]');
    if (alrSub) {
      const k = alrSub.getAttribute('data-alr-sub');
      document.querySelectorAll('[data-alr-sub]').forEach((b) => b.classList.toggle('active', b === alrSub));
      if ($('alrSubDlp')) $('alrSubDlp').style.display = k === 'dlp' ? 'block' : 'none';
      if ($('alrSubArchive')) $('alrSubArchive').style.display = k === 'archive' ? 'block' : 'none';
      if ($('alrSubWhatsapp')) $('alrSubWhatsapp').style.display = k === 'whatsapp' ? 'block' : 'none';
      return;
    }

    const ackBtn = target.closest('[data-alr-ack]');
    if (ackBtn) {
      const id = ackBtn.getAttribute('data-alr-ack');
      try {
        await rpc('ack_alert', { alertId: id });
        loadAlertsAndArchive(true);
      } catch (_) { }
      return;
    }

    const mediaBtn = target.closest('[data-alr-media]');
    if (mediaBtn) {
      const id = mediaBtn.getAttribute('data-alr-media');
      if ($('mediaViewerTitle')) $('mediaViewerTitle').textContent = '🖼️ لقطة التنبيه الأمني';
      if ($('mediaViewerBody')) $('mediaViewerBody').innerHTML = '<div style="color:#94a3b8;">⏳ جاري تحميل الصورة...</div>';
      if ($('mediaViewerModal')) $('mediaViewerModal').style.display = 'flex';
      try {
        const m = await rpc('get_alert_media', { alertId: id });
        const img = (m && (m.screenshot_b64 || m.camera_b64 || m.image)) || '';
        if (img) {
          const url = img.startsWith('data:') ? img : 'data:image/jpeg;base64,' + img;
          if ($('mediaViewerBody')) $('mediaViewerBody').innerHTML = `<img src="${url}" style="max-width:100%;border-radius:10px;" />`;
        } else {
          if ($('mediaViewerBody')) $('mediaViewerBody').innerHTML = '<div style="color:#94a3b8;">لا توجد لقطة محفوظة لهذا التنبيه</div>';
        }
      } catch (err) {
        if ($('mediaViewerBody')) $('mediaViewerBody').innerHTML = `<div style="color:#fca5a5;">${esc(err.message || err)}</div>`;
      }
      return;
    }

    // Biometrics subtabs & actions
    const bioSub = target.closest('[data-bio-sub]');
    if (bioSub) {
      const k = bioSub.getAttribute('data-bio-sub');
      document.querySelectorAll('[data-bio-sub]').forEach((b) => b.classList.toggle('active', b === bioSub));
      if ($('bioSubLogs')) $('bioSubLogs').style.display = k === 'logs' ? 'block' : 'none';
      if ($('bioSubMachines')) $('bioSubMachines').style.display = k === 'machines' ? 'block' : 'none';
      return;
    }

    const bioPullBtn = target.closest('[data-bio-pull]');
    if (bioPullBtn) {
      const id = bioPullBtn.getAttribute('data-bio-pull');
      bioPullBtn.disabled = true;
      toast('⏳ جاري سحب البصمات من الماكينة...');
      try {
        await rpc('biometrics_action', { action: 'pull_logs', payload: { id } });
        toast('✅ تم سحب البصمات بنجاح');
        loadBiometricsData(true);
      } catch (err) {
        toast('تعذر السحب: ' + (err.message || err));
      }
      bioPullBtn.disabled = false;
      return;
    }

    const bioProbeBtn = target.closest('[data-bio-probe]');
    if (bioProbeBtn) {
      const id = bioProbeBtn.getAttribute('data-bio-probe');
      try {
        const r = await rpc('biometrics_action', { action: 'probe_one', payload: { id } });
        if (r && r.device && r.device.online) toast('🟢 الماكينة متصلة (' + r.device.latency_ms + 'ms)');
        else toast('🔴 الماكينة غير متصلة حالياً');
        loadBiometricsData(true);
      } catch (_) { }
      return;
    }
  });

  // Camera controls + DMSS Horizontal Touch Swipe Pagination on #camGrid
  let lastCamGridSwipeAt = 0;
  on('camPrevPage', 'click', () => {
    const totalPages = Math.max(1, Math.ceil(getAllCameraTiles().length / (camCols * camCols)));
    if (totalPages <= 1) return;
    camPage = (camPage - 1 + totalPages) % totalPages;
    renderCameraWall();
  });
  on('camNextPage', 'click', () => {
    const totalPages = Math.max(1, Math.ceil(getAllCameraTiles().length / (camCols * camCols)));
    if (totalPages <= 1) return;
    camPage = (camPage + 1) % totalPages;
    renderCameraWall();
  });

  (function initCamGridTouchSwipe() {
    const grid = $('camGrid');
    if (!grid) return;
    let startX = 0;
    let startY = 0;
    let startAt = 0;
    let swipingHoriz = false;

    grid.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) {
        swipingHoriz = false;
        grid.style.transition = '';
        grid.style.transform = '';
        return;
      }
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      startAt = Date.now();
      swipingHoriz = false;
      grid.classList.remove('swipe-anim-next', 'swipe-anim-prev');
      grid.style.transition = 'none';
    }, { passive: true });

    grid.addEventListener('touchmove', (e) => {
      if (e.touches.length !== 1) return;
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (!swipingHoriz) {
        if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.2) {
          swipingHoriz = true;
        } else {
          return;
        }
      }
      const totalPages = Math.max(1, Math.ceil(getAllCameraTiles().length / (camCols * camCols)));
      if (totalPages <= 1) return;
      const damped = Math.max(-75, Math.min(75, dx * 0.35));
      grid.style.transform = `translate3d(${damped}px, 0, 0)`;
    }, { passive: true });

    const resetDrag = () => {
      grid.style.transition = 'transform 0.16s ease-out';
      grid.style.transform = '';
    };

    grid.addEventListener('touchend', (e) => {
      if (!e.changedTouches.length) {
        resetDrag();
        return;
      }
      const dx = e.changedTouches[0].clientX - startX;
      const dy = Math.abs(e.changedTouches[0].clientY - startY);
      const dt = Date.now() - startAt;
      const totalPages = Math.max(1, Math.ceil(getAllCameraTiles().length / (camCols * camCols)));
      resetDrag();

      const isFlick = Math.abs(dx) > 28 && dt < 240 && Math.abs(dx) > dy * 1.2;
      const isDrag = Math.abs(dx) > 44 && Math.abs(dx) > dy * 1.15;
      if (totalPages > 1 && (swipingHoriz || isFlick || isDrag) && (isFlick || isDrag)) {
        lastCamGridSwipeAt = Date.now();
        // Match natural RTL & Theater swipe: drag right (dx > 0) or left (dx < 0) cycles smoothly with wrap-around!
        const goNext = dx > 0;
        camPage = goNext
          ? ((camPage + 1) % totalPages)
          : ((camPage - 1 + totalPages) % totalPages);
        renderCameraWall();
        grid.classList.remove('swipe-anim-next', 'swipe-anim-prev');
        void grid.offsetWidth;
        grid.classList.add(goNext ? 'swipe-anim-next' : 'swipe-anim-prev');
      }
      swipingHoriz = false;
    }, { passive: true });

    grid.addEventListener('touchcancel', () => {
      swipingHoriz = false;
      resetDrag();
    }, { passive: true });
  })();
  on('camPlayToggleBtn', 'click', () => {
    camLivePlaying = !camLivePlaying;
    if (!camLivePlaying) stopMobAudio(true);
    renderCameraWall();
  });
  on('camWallFsBtn', 'click', () => setWallFullscreen(true));
  on('camExitWallFsBtn', 'click', () => setWallFullscreen(false));

  on('camBranchPickerBtn', 'click', openBranchSheet);
  on('closeBranchSheetBtn', 'click', closeBranchSheet);
  on('branchPickerModal', 'click', (ev) => {
    if (ev.target === $('branchPickerModal')) closeBranchSheet();
  });
  on('branchSheetSearchInp', 'input', renderBranchSheetList);
  on('camSearchToggleBtn', 'click', () => {
    const w = $('camSearchWrap');
    if (!w) return;
    const show = w.style.display === 'none';
    w.style.display = show ? 'flex' : 'none';
    if (show && $('camSearchInp')) $('camSearchInp').focus();
    if (!show && camSearchQuery) {
      camSearchQuery = '';
      if ($('camSearchInp')) $('camSearchInp').value = '';
      camPage = 0;
      renderCameraWall();
    }
  });
  on('camSearchInp', 'input', (ev) => {
    camSearchQuery = String((ev.target && ev.target.value) || '').trim();
    camPage = 0;
    renderCameraWall();
  });
  on('camSearchClearBtn', 'click', () => {
    camSearchQuery = '';
    if ($('camSearchInp')) $('camSearchInp').value = '';
    if ($('camSearchWrap')) $('camSearchWrap').style.display = 'none';
    camPage = 0;
    renderCameraWall();
  });
  on('loginPassToggleBtn', 'click', () => {
    const inp = $('loginPass');
    const btn = $('loginPassToggleBtn');
    if (!inp || !btn) return;
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    btn.textContent = show ? '🙈 إخفاء' : '👁️ إظهار';
  });
  on('camModalFavBtn', 'click', () => {
    showTheaterHud(false);
    if (camModalState && camModalState.tile) {
      toggleMobFavorite(camModalState.tile.dvrId, camModalState.tile.channel, camModalState.tile.dvrName + ' · ' + camModalState.tile.label);
    }
  });
  on('camModalSnapBtn', 'click', () => {
    showTheaterHud(true);
    captureTheaterSnapshotNow();
  });
  on('camModalClose', 'click', closeCamModal);
  on('camModalAudioBtn', 'click', () => {
    if (!camModalState || !camModalState.tile) return;
    if (camModalState.playback) {
      const vid = $('camModalVideo');
      if (vid) {
        vid.muted = !vid.muted;
        if (!vid.muted) vid.play().catch(() => { });
        toast(vid.muted ? '🔇 تم كتم صوت التسجيل' : '🔊 تم فتح صوت التسجيل');
      }
      syncMobAudioUi();
      return;
    }
    toggleMobAudio(camModalState.tile);
    scheduleTheaterHudAutoHide();
  });
  on('camModalTalkBtn', 'click', () => {
    if (camModalState && camModalState.tile) {
      toggleMobTalk(camModalState.tile);
      scheduleTheaterHudAutoHide();
    }
  });
  on('camAudioVolSlider', 'input', (ev) => {
    const pct = Number(ev.target.value || 150);
    mobAudioVolume = pct / 100;
    if ($('camAudioVolVal')) $('camAudioVolVal').textContent = pct + '%';
    if (mobAudioGain) mobAudioGain.gain.value = mobAudioVolume;
    scheduleTheaterHudAutoHide();
  });
  on('camModalFsBtn', 'click', () => {
    theaterLandscape = !theaterLandscape;
    if (theaterLandscape) {
      enterNativeFs(document.documentElement, true);
    } else {
      exitNativeFs();
    }
    if ($('camModalFsBtn')) {
      $('camModalFsBtn').textContent = theaterLandscape ? '📱' : '↻';
      $('camModalFsBtn').title = theaterLandscape ? 'الوضع العمودي' : 'الوضع الأفقي العريض';
    }
    toast(theaterLandscape ? '📺 الوضع الأفقي العريض (ملء الشاشة)' : '📱 الوضع العمودي');
  });
  on('camPrevBtn', 'click', () => {
    if (camModalState) openCamModal(camModalState.tiles, camModalState.index - 1, camModalState.hd);
  });
  on('camNextBtn', 'click', () => {
    if (camModalState) openCamModal(camModalState.tiles, camModalState.index + 1, camModalState.hd);
  });
  on('camModalHdBtn', 'click', () => {
    if (camModalState) openCamModal(camModalState.tiles, camModalState.index, !camModalState.hd);
  });
  on('camResetZoomBtn', 'click', () => {
    zoomScale = zoomScale > 1.1 ? 1 : 2.2;
    panX = 0;
    panY = 0;
    applyTheaterTransform();
  });
  on('camPtzToggleBtn', 'click', () => {
    const b = $('camPtzBar');
    if (b) {
      const show = b.style.display === 'none';
      b.style.display = show ? 'flex' : 'none';
      showTheaterHud(show);
    }
  });

  // Modern DMSS 360° PTZ Circular Wheel + Continuous Hold Controller for Mobile
  (function initMobDmssPtzWheel() {
    const bar = $('camPtzBar');
    const wheel = $('mobPtzWheel');
    const puck = $('mobPtzPuck');
    const statusLbl = $('mobPtzStatusLbl');
    if (!bar || !wheel || !puck) return;

    const LABELS = {
      Up: 'أعلى ▲',
      RightUp: 'أعلى يمين ◥',
      Right: 'يمين ▶',
      RightDown: 'أسفل يمين ◢',
      Down: 'أسفل ▼',
      LeftDown: 'أسفل يسار ◣',
      Left: 'يسار ◀',
      LeftUp: 'أعلى يسار ◤',
      ZoomTele: 'تقريب ＋',
      ZoomWide: 'تبعيد －',
      FocusNear: 'تركيز ＋',
      FocusFar: 'تركيز －',
    };

    let activeCode = '';
    let activeSpd = 4;
    let startedAt = 0;
    let stopTimer = null;
    let dragging = false;

    const highlight = (code) => {
      bar.querySelectorAll('[data-ptz]').forEach((el) => {
        el.classList.toggle('active', Boolean(code && el.getAttribute('data-ptz') === code));
      });
      if (statusLbl) statusLbl.textContent = code ? ('🕹️ ' + (LABELS[code] || code)) : '🕹️ بكرة DMSS 360°';
    };

    const sendCmd = (state, code, speed) => {
      if (!camModalState || !camModalState.tile) return;
      rpc('cctv_action', {
        action: 'ptz',
        payload: {
          dvr_id: camModalState.tile.dvrId,
          channel: camModalState.tile.channel,
          code: code || activeCode || 'Up',
          speed: speed || 4,
          state,
        },
      }).catch(() => { });
    };

    const startMove = (code, speed) => {
      if (!code) return;
      if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
      const spd = Math.max(1, Math.min(8, Number(speed || 5) || 5));
      if (activeCode === code && Math.abs(activeSpd - spd) <= 1) return;
      activeCode = code;
      activeSpd = spd;
      startedAt = Date.now();
      highlight(code);
      sendCmd('start', code, spd);
    };

    const stopMove = () => {
      if (!activeCode) { highlight(''); return; }
      const prevC = activeCode;
      const prevS = activeSpd;
      const elapsed = Date.now() - startedAt;
      activeCode = '';
      highlight('');
      if (elapsed < 230) {
        stopTimer = setTimeout(() => sendCmd('stop', prevC, prevS), 230 - elapsed);
      } else {
        sendCmd('stop', prevC, prevS);
      }
    };

    const angleToCode = (dx, dy) => {
      const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
      const norm = (deg + 360) % 360;
      if (norm >= 337.5 || norm < 22.5) return 'Right';
      if (norm >= 22.5 && norm < 67.5) return 'RightDown';
      if (norm >= 67.5 && norm < 112.5) return 'Down';
      if (norm >= 112.5 && norm < 157.5) return 'LeftDown';
      if (norm >= 157.5 && norm < 202.5) return 'Left';
      if (norm >= 202.5 && norm < 247.5) return 'LeftUp';
      if (norm >= 247.5 && norm < 292.5) return 'Up';
      return 'RightUp';
    };

    const updatePuck = (clientX, clientY) => {
      const r = wheel.getBoundingClientRect();
      let dx = clientX - (r.left + r.width / 2);
      let dy = clientY - (r.top + r.height / 2);
      const maxR = Math.max(24, (r.width / 2) - 26);
      const dist = Math.hypot(dx, dy);
      if (dist > maxR && dist > 0) {
        dx = (dx / dist) * maxR;
        dy = (dy / dist) * maxR;
      }
      puck.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
      const cDist = Math.min(dist, maxR);
      if (cDist < 10) {
        if (activeCode) stopMove();
        return;
      }
      const code = angleToCode(dx, dy);
      const spd = Math.max(2, Math.min(8, Math.round((cDist / maxR) * 7) + 1));
      startMove(code, spd);
    };

    puck.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      dragging = true;
      puck.classList.add('dragging');
      try { puck.setPointerCapture(e.pointerId); } catch (_) { }
    });
    puck.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      e.preventDefault();
      updatePuck(e.clientX, e.clientY);
    });
    const endPuck = () => {
      if (!dragging) return;
      dragging = false;
      puck.classList.remove('dragging');
      puck.style.transform = 'translate(0px, 0px)';
      stopMove();
    };
    puck.addEventListener('pointerup', endPuck);
    puck.addEventListener('pointercancel', endPuck);

    bar.querySelectorAll('[data-ptz]').forEach((btn) => {
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        try { btn.setPointerCapture(e.pointerId); } catch (_) { }
        startMove(btn.getAttribute('data-ptz'), 5);
      });
      const release = (e) => {
        if (e) e.stopPropagation();
        stopMove();
      };
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
      btn.addEventListener('lostpointercapture', release);
    });
  })();

  // Mobile Recording Playback Engine (Zero-Prebuffer fMP4/MSE + DHAV Turbo + -1m/+1m Stepper)
  async function searchMobileRecordingsRange(tile, startStr, endStr, newestFirst) {
    const listEl = $('camPbClipsList');
    if (!tile || !listEl) return;
    listEl.innerHTML = '<span style="font-size:11.5px;color:#94a3b8;white-space:nowrap;">⏳ جاري جلب قائمة التسجيلات...</span>';
    try {
      const res = await rpc('cctv_action', {
        action: 'search_recordings',
        payload: {
          dvr_id: tile.dvrId,
          channel: tile.channel,
          start_time: startStr,
          end_time: endStr,
        },
      });
      const rawItems = (res && Array.isArray(res.items)) ? res.items : [];
      if (!rawItems.length) {
        listEl.innerHTML = '<span style="font-size:11.5px;color:#fca5a5;white-space:nowrap;">لا توجد مقاطع مفهرسة — يمكنك استخدام أزرار «قبل 15 د / قبل ساعة» للتشغيل المباشر</span>';
        return;
      }
      const sliced = newestFirst ? rawItems.slice(-48).reverse() : rawItems.slice(0, 48);
      listEl.innerHTML = sliced.map((it) => {
        const st = String(it.start_time || it.startTime || '');
        const et = String(it.end_time || it.endTime || '');
        const lbl = st.slice(11, 16) + ' ← ' + et.slice(11, 16);
        return `<button type="button" class="mini-btn pb-clip-pill" data-mob-clip-st="${esc(st)}" data-mob-clip-et="${esc(et)}">▶ ${esc(lbl)}</button>`;
      }).join('');
    } catch (e) {
      listEl.innerHTML = `<span style="font-size:11.5px;color:#fca5a5;white-space:nowrap;">تعذر البحث: ${esc(e.message || e)}</span>`;
    }
  }

  function startMobilePlaybackStream(tile, startTimeStr, endTimeStr) {
    if (!tile || !camModalState) return;
    if (camModalState.player) {
      try { camModalState.player.stop(); } catch (_) { }
      camModalState.player = null;
    }
    if (mobAudioTarget) stopMobAudio(true);
    if (mobTalkTarget) stopMobTalk(true);

    // Keep segments agile (60s default, max 90s) so Relay hits Ultra-Fast HTTP DHAV Direct Pipe (5x-13x faster) & 1ms RAM Cache!
    const stDate = new Date(String(startTimeStr || '').replace(' ', 'T'));
    const etDate = new Date(String(endTimeStr || startTimeStr || '').replace(' ', 'T'));
    let safeEt = endTimeStr;
    if (!isNaN(stDate.getTime()) && (isNaN(etDate.getTime()) || etDate.getTime() <= stDate.getTime() || (etDate.getTime() - stDate.getTime()) > 90000)) {
      safeEt = mobFmtDt(new Date(stDate.getTime() + 60000));
    }

    const myEpoch = ++camModalState.epoch;
    camModalState.playback = { startTime: startTimeStr, endTime: safeEt };

    const base = activeBaseUrl.replace(/\/+$/, '');
    const qsStream = new URLSearchParams({
      dvr_id: String(tile.dvrId),
      channel: String(tile.channel),
      start_time: startTimeStr,
      end_time: safeEt,
      quality: 'fast',
      _t: String(Date.now()),
    });
    const qsClip = new URLSearchParams({
      dvr_id: String(tile.dvrId),
      channel: String(tile.channel),
      start_time: startTimeStr,
      end_time: safeEt,
      _t: String(Date.now()),
    });
    if (authToken) {
      qsStream.set('token', authToken);
      qsClip.set('token', authToken);
    }
    const streamUrl = base + '/api/cctv/playback-stream?' + qsStream.toString();
    const clipUrl = base + '/api/cctv/clip?' + qsClip.toString();

    const vid = $('camModalVideo');
    const img = $('camModalImg');
    const stEl = $('camModalStatus');
    if (img) img.style.display = 'none';
    if (stEl) stEl.style.display = 'none';
    if ($('camModalSub')) $('camModalSub').textContent = '⏪ تسجيل: ' + startTimeStr.slice(11, 16) + ' - ' + safeEt.slice(11, 16);
    if ($('camPbBackLiveBtn')) $('camPbBackLiveBtn').style.display = 'inline-flex';
    if ($('camPbPrevMinBtn')) $('camPbPrevMinBtn').style.display = 'inline-flex';
    if ($('camPbNextMinBtn')) $('camPbNextMinBtn').style.display = 'inline-flex';
    showTheaterHud(true);
    showTheaterRing('جاري استرجاع التسجيل...', 2800, true);

    if (!vid) return;
    vid.style.display = 'block';
    vid.controls = true;
    vid.playsInline = true;
    // Start playback muted by default on all cameras so analog BNC channels never crackle; user taps 🔇/🔊 to listen on mic cameras
    vid.muted = true;
    vid.onvolumechange = () => syncMobAudioUi();
    vid.onloadeddata = null;
    vid.onerror = null;
    syncMobAudioUi();
    try { vid.pause(); } catch (_) { }

    let cancelled = false;
    let started = false;
    let fallbackRunning = false;
    let msUrl = '';
    let watchdog = null;
    const ctrl = new AbortController();

    const showPbError = (msg) => {
      if (cancelled || !camModalState || camModalState.epoch !== myEpoch) return;
      hideTheaterRing();
      if (stEl) {
        stEl.style.display = 'flex';
        stEl.innerHTML = `<div style="padding:14px 18px;text-align:center;max-width:300px;line-height:1.55;">⚠️ ${esc(msg || 'لا توجد تسجيلات متاحة لهذه الدقيقة على جهاز الـ DVR')}</div>`;
      }
      toast('⚠️ ' + (msg || 'تعذر تشغيل التسجيل لهذه الفترة'));
    };

    const markPbPlaying = () => {
      if (cancelled || started || !camModalState || camModalState.epoch !== myEpoch) return;
      started = true;
      if (watchdog) { clearTimeout(watchdog); watchdog = null; }
      if (stEl) stEl.style.display = 'none';
      finishTheaterRing();
      try {
        if (vid.buffered && vid.buffered.length > 0 && vid.currentTime < vid.buffered.start(0)) {
          vid.currentTime = vid.buffered.start(0) + 0.04;
        }
      } catch (_) { }
      const p = vid.play();
      if (p && typeof p.catch === 'function') {
        p.catch(() => {
          if (cancelled) return;
          try { vid.muted = true; vid.play().catch(() => { }); } catch (_) { }
        });
      }
    };

    const runNativeFallback = (useClipDirectly) => {
      if (cancelled || fallbackRunning || !camModalState || camModalState.epoch !== myEpoch) return;
      fallbackRunning = true;
      if (watchdog) { clearTimeout(watchdog); watchdog = null; }
      try { ctrl.abort(); } catch (_) { }
      if (msUrl) { try { URL.revokeObjectURL(msUrl); } catch (_) { } msUrl = ''; }
      let triedClip = Boolean(useClipDirectly);
      vid.src = triedClip ? clipUrl : streamUrl;
      vid.load();
      vid.onloadeddata = markPbPlaying;
      vid.oncanplay = markPbPlaying;
      vid.onerror = () => {
        if (cancelled) return;
        if (!triedClip) {
          triedClip = true;
          if (theaterRingCtrl) theaterRingCtrl.setLabel('جاري المحاولة بالوضع الاحتياطي...');
          vid.src = clipUrl;
          vid.load();
          return;
        }
        showPbError('لا توجد بيانات مسجلة في هذه الدقيقة أو أن بورت الاسترجاع مغلق بالفرع');
      };
    };

    const playerObj = {
      stop() {
        cancelled = true;
        if (watchdog) { clearTimeout(watchdog); watchdog = null; }
        try { ctrl.abort(); } catch (_) { }
        try { vid.onloadeddata = null; vid.oncanplay = null; vid.onerror = null; } catch (_) { }
        try { vid.pause(); } catch (_) { }
        try { vid.removeAttribute('src'); vid.load(); } catch (_) { }
        if (msUrl) { try { URL.revokeObjectURL(msUrl); } catch (_) { } msUrl = ''; }
      },
    };
    camModalState.player = playerObj;

    watchdog = setTimeout(() => {
      if (!cancelled && !started && camModalState && camModalState.epoch === myEpoch) {
        runNativeFallback(false);
      }
    }, 14000);

    (async () => {
      const MseCtor = window.MediaSource || window.ManagedMediaSource;
      if (!MseCtor) {
        runNativeFallback(false);
        return;
      }
      try {
        const resp = await fetch(streamUrl, {
          method: 'GET',
          headers: authToken ? { Authorization: 'Bearer ' + authToken } : {},
          signal: ctrl.signal,
        });
        if (cancelled || fallbackRunning || !camModalState || camModalState.epoch !== myEpoch) return;
        if (!resp.ok || !resp.body) {
          let errMsg = 'تعذر استرجاع التسجيل (HTTP ' + resp.status + ')';
          try {
            const ej = await resp.json();
            if (ej && ej.error) errMsg = ej.error;
          } catch (_) { }
          showPbError(errMsg);
          return;
        }

        const isCached = resp.headers.get('X-Clip-Cached') === '1';
        const mime = resp.headers.get('X-Codec-Mime') || 'video/mp4; codecs="avc1.4d401f"';
        if (isCached || !MseCtor.isTypeSupported(mime)) {
          try { resp.body.cancel(); } catch (_) { }
          runNativeFallback(false);
          return;
        }

        const ms = new MseCtor();
        msUrl = URL.createObjectURL(ms);
        vid.src = msUrl;
        await new Promise((resolve, reject) => {
          const tm = setTimeout(() => reject(new Error('sourceopen timeout')), 3500);
          ms.addEventListener('sourceopen', () => { clearTimeout(tm); resolve(); }, { once: true });
        });
        if (cancelled || fallbackRunning) return;

        const sb = ms.addSourceBuffer(mime);
        sb.mode = 'segments';
        const queue = [];
        let appending = false;
        let streamEnded = false;

        const pump = () => {
          if (cancelled || fallbackRunning || ms.readyState !== 'open' || appending || sb.updating) return;
          if (!queue.length) {
            if (streamEnded) {
              try { ms.endOfStream(); } catch (_) { }
            }
            return;
          }
          appending = true;
          let chunk;
          if (queue.length === 1) chunk = queue.shift();
          else {
            let total = 0;
            for (let i = 0; i < queue.length; i++) total += queue[i].byteLength;
            chunk = new Uint8Array(total);
            let off = 0;
            while (queue.length) { const p = queue.shift(); chunk.set(p, off); off += p.byteLength; }
          }
          try { sb.appendBuffer(chunk); } catch (_) { appending = false; }
        };

        sb.addEventListener('updateend', () => {
          appending = false;
          if (!started && vid.buffered && vid.buffered.length > 0) {
            const span = vid.buffered.end(0) - vid.buffered.start(0);
            if (span >= 0.15 || vid.readyState >= 2) markPbPlaying();
          }
          pump();
        });
        vid.addEventListener('canplay', markPbPlaying, { once: true });

        const reader = resp.body.getReader();
        let totalBytes = 0;
        while (!cancelled && !fallbackRunning && camModalState && camModalState.epoch === myEpoch) {
          const { done, value } = await reader.read();
          if (done) {
            streamEnded = true;
            pump();
            break;
          }
          if (value && value.byteLength) {
            totalBytes += value.byteLength;
            queue.push(value);
            pump();
          }
        }
        if (!cancelled && !started && totalBytes === 0) {
          showPbError('لم يُرسل جهاز الـ DVR أي فيديو مسجل في هذه الفترة');
        }
      } catch (err) {
        if (cancelled || fallbackRunning || (err && err.name === 'AbortError')) return;
        runNativeFallback(false);
      }
    })();
  }

  function stepMobilePlayback(deltaSec) {
    if (!camModalState || !camModalState.tile || !camModalState.playback) return;
    const baseD = new Date(String(camModalState.playback.startTime || '').replace(' ', 'T'));
    if (isNaN(baseD.getTime())) return;
    const nextMs = Math.min(Date.now() - 15000, baseD.getTime() + deltaSec * 1000);
    const nextSt = new Date(nextMs);
    const nextEt = new Date(Math.min(Date.now(), nextMs + 60000));
    startMobilePlaybackStream(camModalState.tile, mobFmtDt(nextSt), mobFmtDt(nextEt));
  }

  on('camPlaybackToggleBtn', 'click', () => {
    const pb = $('camPlaybackBar');
    if (!pb) return;
    const show = pb.style.display === 'none';
    pb.style.display = show ? 'flex' : 'none';
    showTheaterHud(show);
    if (show && camModalState && camModalState.tile) {
      const todayStr = mobFmtDt(new Date()).slice(0, 10);
      if ($('camPbDateInp') && !$('camPbDateInp').value) {
        $('camPbDateInp').value = todayStr;
      }
      const listEl = $('camPbClipsList');
      if (listEl && !listEl.querySelector('[data-mob-clip-st]')) {
        const dayVal = ($('camPbDateInp') && $('camPbDateInp').value) || todayStr;
        searchMobileRecordingsRange(camModalState.tile, dayVal + ' 00:00:00', dayVal + ' 23:59:59', true);
      }
    }
  });
  on('camPbSearchBtn', 'click', () => {
    if (!camModalState || !camModalState.tile) return;
    const dayStr = ($('camPbDateInp') && $('camPbDateInp').value) || mobFmtDt(new Date()).slice(0, 10);
    searchMobileRecordingsRange(camModalState.tile, dayStr + ' 00:00:00', dayStr + ' 23:59:59', true);
  });
  on('camPbPrevMinBtn', 'click', () => stepMobilePlayback(-60));
  on('camPbNextMinBtn', 'click', () => stepMobilePlayback(60));
  on('camPbBackLiveBtn', 'click', () => {
    if ($('camPbBackLiveBtn')) $('camPbBackLiveBtn').style.display = 'none';
    if ($('camPbPrevMinBtn')) $('camPbPrevMinBtn').style.display = 'none';
    if ($('camPbNextMinBtn')) $('camPbNextMinBtn').style.display = 'none';
    const vid = $('camModalVideo');
    if (vid) { vid.controls = false; vid.muted = true; }
    if (camModalState) openCamModal(camModalState.tiles, camModalState.index, camModalState.hd);
  });
  document.addEventListener('click', (e) => {
    const t = (e.target && e.target.nodeType === 3) ? e.target.parentElement : e.target;
    const clipBtn = t && t.closest && t.closest('[data-mob-clip-st]');
    if (!clipBtn || !camModalState || !camModalState.tile) return;
    document.querySelectorAll('#camPbClipsList .pb-clip-pill').forEach((b) => b.classList.toggle('active', b === clipBtn));
    const st = clipBtn.getAttribute('data-mob-clip-st');
    const et = clipBtn.getAttribute('data-mob-clip-et');
    startMobilePlaybackStream(camModalState.tile, st, et);
  });

  // Touch Pinch-to-Zoom & Swipe on Theater Stage
  (function initStageTouch() {
    const stage = $('camTheaterStage');
    if (!stage) return;
    let startDist = 0;
    let startZoom = 1;
    let touchStartX = 0;
    let touchStartY = 0;
    let startPanX = 0;
    let startPanY = 0;
    let lastTapAt = 0;

    stage.addEventListener('touchstart', (e) => {
      if (e.touches.length === 2) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        startDist = Math.hypot(dx, dy);
        startZoom = zoomScale;
      } else if (e.touches.length === 1) {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        startPanX = panX;
        startPanY = panY;
        const now = Date.now();
        if (now - lastTapAt < 280) {
          zoomScale = zoomScale > 1.1 ? 1 : 2.2;
          panX = 0;
          panY = 0;
          applyTheaterTransform();
        }
        lastTapAt = now;
      }
    }, { passive: true });

    stage.addEventListener('touchmove', (e) => {
      if (e.touches.length === 2 && startDist > 10) {
        const dx = e.touches[0].clientX - e.touches[1].clientX;
        const dy = e.touches[0].clientY - e.touches[1].clientY;
        const dist = Math.hypot(dx, dy);
        zoomScale = Math.min(4.5, Math.max(1, startZoom * (dist / startDist)));
        if (zoomScale <= 1.02) { panX = 0; panY = 0; }
        applyTheaterTransform();
      } else if (e.touches.length === 1 && zoomScale > 1.05) {
        panX = startPanX + (e.touches[0].clientX - touchStartX);
        panY = startPanY + (e.touches[0].clientY - touchStartY);
        applyTheaterTransform();
      }
    }, { passive: true });

    stage.addEventListener('touchend', (e) => {
      if (e.changedTouches.length === 1 && camModalState) {
        const dx = e.changedTouches[0].clientX - touchStartX;
        const dy = Math.abs(e.changedTouches[0].clientY - touchStartY);
        if (zoomScale <= 1.05 && Math.abs(dx) > 65 && dy < 70) {
          if (dx > 0) openCamModal(camModalState.tiles, camModalState.index + 1, camModalState.hd);
          else openCamModal(camModalState.tiles, camModalState.index - 1, camModalState.hd);
        } else if (Math.abs(dx) < 12 && dy < 12 && (Date.now() - lastTapAt > 240 || Date.now() - lastTapAt < 200)) {
          toggleTheaterHud();
        }
      }
    }, { passive: true });
  })();

  // Filter inputs
  on('devSearchInput', 'input', renderDevicesCards);
  on('devGroupFilter', 'change', renderDevicesCards);
  on('addAllowedSiteBtn', 'click', async () => {
    const inp = $('newAllowedSiteInp');
    const val = (inp && inp.value || '').trim();
    if (!val) return;
    try {
      await rpc('add_site', { site: val });
      if (inp) inp.value = '';
      toast('✅ تمت إضافة الموقع');
      loadDevicesAndGroups(true);
    } catch (e) {
      toast('فشل: ' + (e.message || e));
    }
  });
  on('syncPolicyBtn', 'click', async () => {
    try {
      await rpc('sync_policy_now', {});
      toast('⚡ تمت مزامنة السياسات مع الفروع');
    } catch (_) { }
  });

  on('alertAckSelect', 'change', () => loadAlertsAndArchive(false));
  on('ackAllAlertsBtn', 'click', async () => {
    try {
      await rpc('ack_all_alerts', { alertType: null });
      toast('✓ تم تأكيد قراءة جميع التنبيهات');
      loadAlertsAndArchive(true);
    } catch (_) { }
  });
  on('archiveSearchInp', 'input', () => loadAlertsAndArchive(true));
  on('archiveChannelSel', 'change', () => loadAlertsAndArchive(true));

  on('bioSearchInp', 'input', renderBioLogs);
  on('bioDeviceSel', 'change', renderBioLogs);
  on('bioPullAllBtn', 'click', async () => {
    toast('⏳ جاري سحب البصمات من جميع الفروع...');
    try {
      await rpc('biometrics_action', { action: 'pull_logs', payload: {} });
      toast('✅ اكتمل سحب البصمات');
      loadBiometricsData(true);
    } catch (e) {
      toast('تعذر السحب: ' + (e.message || e));
    }
  });

  on('closeMediaViewerBtn', 'click', () => {
    if ($('mediaViewerModal')) $('mediaViewerModal').style.display = 'none';
  });

  // Topbar & Server Config Modal
  on('topRefreshBtn', 'click', () => {
    toast('🔄 جاري تحديث البيانات...');
    switchMainTab(currentTab);
  });

  const openServerSheet = () => {
    if ($('serverModeSelect')) $('serverModeSelect').value = serverMode;
    if ($('customServerInp')) $('customServerInp').value = customServerUrl;
    if ($('customServerWrap')) $('customServerWrap').style.display = serverMode === 'custom' ? 'block' : 'none';
    if ($('serverModal')) $('serverModal').style.display = 'flex';
  };
  on('openServerCfgBtn', 'click', openServerSheet);
  on('topServerBtn', 'click', openServerSheet);
  on('closeServerModalBtn', 'click', () => {
    if ($('serverModal')) $('serverModal').style.display = 'none';
  });
  on('serverModeSelect', 'change', (e) => {
    if ($('customServerWrap')) $('customServerWrap').style.display = e.target.value === 'custom' ? 'block' : 'none';
  });
  on('saveServerCfgBtn', 'click', async () => {
    if ($('serverModeSelect')) serverMode = $('serverModeSelect').value;
    if ($('customServerInp')) customServerUrl = ($('customServerInp').value || '').trim();
    localStorage.setItem('itk_mob_srv_mode', serverMode);
    localStorage.setItem('itk_mob_srv_custom', customServerUrl);
    if ($('serverModal')) $('serverModal').style.display = 'none';
    const ok = await resolveBestServer();
    toast(ok ? '🟢 تم الاتصال بالسيرفر بنجاح' : '🔴 تعذر الوصول للسيرفر المحدد');
    if (ok && authToken) switchMainTab(currentTab);
  });
  on('logoutBtn', 'click', () => {
    if ($('serverModal')) $('serverModal').style.display = 'none';
    handleForceLogout('');
  });

  // Login Form
  on('loginForm', 'submit', async (e) => {
    e.preventDefault();
    const eb = $('loginError');
    eb.style.display = 'none';
    const btn = $('loginSubmitBtn');
    const username = ($('loginUser').value || '').trim();
    const password = $('loginPass').value || '';
    const remember = $('loginRemember').checked;

    btn.disabled = true;
    btn.textContent = '⏳ جاري التحقق والدخول...';
    try {
      await resolveBestServer();
      const res = await rpc('admin_login', { username, password });
      if (res && res.success && res.token) {
        saveSession(res.token, res.username || username, res.role || 'admin', remember, res.scope_perms || null, res.allowed_bio_ids || []);
        if (remember) localStorage.setItem('itk_mob_saved_u', username);
        await bootAppAfterLogin();
      } else {
        eb.textContent = (res && res.error) || 'اسم المستخدم أو كلمة المرور غير صحيحة';
        eb.style.display = 'block';
      }
    } catch (err) {
      eb.textContent = 'تعذر الاتصال بالسيرفر: ' + (err.message || err);
      eb.style.display = 'block';
    }
    btn.disabled = false;
    btn.textContent = 'تسجيل الدخول';
  });

  // --- Mobile Full Dahua DVR Remote Control Sheet ---
  async function loadMobDvrAdminState(prefDvrId) {
    const sel = $('mobDadmBranchSel');
    const info = $('mobDadmInfoBox');
    const chList = $('mobDadmChList');
    if (!sel || !info) return;
    if (!dvrsList.length) {
      sel.innerHTML = '<option value="">— لا توجد أجهزة DVR —</option>';
      info.textContent = '⚠ لا توجد أجهزة DVR مسجلة.';
      return;
    }
    const curId = prefDvrId || sel.value || ((camSelectedBranch !== 'all') ? camSelectedBranch : dvrsList[0].id);
    sel.innerHTML = dvrsList.map((d) => '<option value="' + esc(d.id) + '">🏢 ' + esc(d.name) + '</option>').join('');
    sel.value = dvrsList.some((d) => d.id === curId) ? curId : dvrsList[0].id;
    const dvrId = sel.value;
    info.innerHTML = '⏳ جاري قراءة إعدادات الوقت، الموديل، وقنوات الـ DVR...';
    try {
      const res = await rpc('cctv_action', { action: 'dvr_get_admin_state', payload: { dvr_id: dvrId } });
      if (!res || !res.ok) throw new Error((res && res.error) || 'تعذر الاتصال بالـ DVR');
      const sys = res.system || {};
      const net = res.network || {};
      const tm = res.time || {};
      const drift = Number(tm.drift_sec || 0);
      info.innerHTML =
        '<div style="color:#34d399;font-weight:800;">🟢 متصل: ' + esc(res.dvr_name) + ' · <span dir="ltr">' + esc(sys.device_model || 'Dahua') + '</span></div>' +
        '<div>🕒 ساعة الـ DVR: <strong dir="ltr">' + esc(tm.dvr_time || '—') + '</strong> ' +
        (Math.abs(drift) <= 30 ? '<span style="color:#34d399;">(✓ مضبوط)</span>' : '<span style="color:#fbbf24;">(فرق ' + drift + 'ث)</span>') + '</div>' +
        '<div>🌐 الشبكة الداخلية: <span dir="ltr">' + esc(net.ip || '—') + '</span> · السعة: ' + (sys.max_channels || 16) + ' قناة</div>';

      const chSel = $('mobDadmCamChSel');
      if (chSel && Array.isArray(res.channels)) {
        const freeIp = res.channels.find((c) => c.slot_kind === 'ip_slot' && (!c.remote || !c.remote.enable));
        chSel.innerHTML = res.channels.map((c) => {
          const rem = c.remote;
          const lbl = (rem && rem.enable && rem.address && rem.address !== '192.168.0.0')
            ? ('IP: ' + rem.address)
            : (c.slot_kind === 'ip_slot' ? 'خانة IP متاحة' : (c.osd_name || ('CH' + c.channel)));
          return '<option value="' + c.channel + '">CH ' + c.channel + ' · ' + esc(lbl) + '</option>';
        }).join('');
        if (freeIp) chSel.value = String(freeIp.channel);
      }

      if (chList && Array.isArray(res.channels)) {
        chList.innerHTML = res.channels.map((c) => {
          const enc = c.encode || {};
          const audOn = Boolean(enc.main_audio || enc.sub_audio);
          const rem = c.remote;
          const ipTag = (rem && rem.enable && rem.address && rem.address !== '192.168.0.0')
            ? '<span style="color:#34d399;font-size:10.5px;" dir="ltr">🌐 ' + esc(rem.address) + '</span>'
            : '<span style="color:#94a3b8;font-size:10.5px;">' + (c.slot_kind === 'ip_slot' ? '➕ IP فارغة' : '🔌 BNC') + '</span>';
          return (
            '<div style="display:flex;align-items:center;gap:6px;padding:6px 8px;border-radius:8px;background:rgba(15,23,42,0.72);border:1px solid rgba(148,163,184,0.18);">' +
              '<div style="min-width:56px;"><strong style="color:#fbbf24;font-size:11.5px;" dir="ltr">CH ' + c.channel + '</strong><br/>' + ipTag + '</div>' +
              '<input type="text" class="inp inp-sm" data-mob-dadm-osd="' + c.channel + '" value="' + esc(c.osd_name || '') + '" style="flex:1;height:30px;font-size:11.5px;" />' +
              '<label style="display:inline-flex;align-items:center;gap:3px;font-size:11px;white-space:nowrap;"><input type="checkbox" data-mob-dadm-mic="' + c.channel + '"' + (audOn ? ' checked' : '') + ' />🎙️</label>' +
              '<button type="button" class="mini-btn" data-mob-dadm-save-ch="' + c.channel + '" style="padding:4px 8px;font-size:11px;">💾</button>' +
            '</div>'
          );
        }).join('');
      }
    } catch (err) {
      info.innerHTML = '<span style="color:#f87171;">⚠ ' + esc(err.message || err) + '</span>';
      if (chList) chList.innerHTML = '';
    }
  }

  on('mobDvrAdminBtn', 'click', () => {
    if (isMobScopedRole() || String(currentRole || '').toLowerCase() === 'viewer') return;
    if ($('mobDvrAdminModal')) {
      $('mobDvrAdminModal').style.display = 'flex';
      loadMobDvrAdminState();
    }
  });
  on('closeMobDvrAdminBtn', 'click', () => {
    if ($('mobDvrAdminModal')) $('mobDvrAdminModal').style.display = 'none';
  });
  on('mobDadmBranchSel', 'change', () => {
    loadMobDvrAdminState($('mobDadmBranchSel').value);
  });
  on('mobDadmReloadBtn', 'click', () => {
    loadMobDvrAdminState();
  });
  on('mobDadmSyncOneBtn', 'click', async () => {
    const dvrId = ($('mobDadmBranchSel') && $('mobDadmBranchSel').value) || '';
    if (!dvrId) return;
    const btn = $('mobDadmSyncOneBtn');
    btn.disabled = true;
    try {
      const res = await rpc('cctv_action', {
        action: 'dvr_sync_time',
        payload: { dvrId, syncAll: false, ntpEnable: true, ntpServer: 'time.google.com' },
      });
      if (!res || !res.ok) throw new Error((res && res.error) || 'فشل ضبط الوقت');
      toast('✅ تمت مطابقة وقت وتاريخ الـ DVR بنجاح');
      await loadMobDvrAdminState(dvrId);
    } catch (e) {
      toast('⚠️ ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  });
  on('mobDadmApplyNozhaBtn', 'click', async () => {
    const btn = $('mobDadmApplyNozhaBtn');
    btn.disabled = true;
    try {
      const res = await rpc('cctv_action', {
        action: 'dvr_apply_nozha_profile',
        payload: { applyAll: true },
      });
      if (!res || !res.ok) throw new Error((res && res.error) || 'تعذر توحيد الإعدادات');
      toast(res.message || '⚡ تم توحيد وتسريع الفروع بنمط النزهة بنجاح');
      await loadMobDvrAdminState();
    } catch (e) {
      toast('⚠️ ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  });
  on('mobDadmSyncAllBtn', 'click', async () => {
    const btn = $('mobDadmSyncAllBtn');
    btn.disabled = true;
    try {
      const res = await rpc('cctv_action', {
        action: 'dvr_sync_time',
        payload: { syncAll: true, ntpEnable: true, ntpServer: 'time.google.com' },
      });
      if (!res || !res.ok) throw new Error((res && res.error) || 'فشل مزامنة الفروع');
      toast('⚡ تم ضبط ومزامنة وقت ' + (res.synced_count || 0) + '/' + (res.total_count || 0) + ' فروع بنجاح');
      await loadMobDvrAdminState();
    } catch (e) {
      toast('⚠️ ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  });
  on('mobDadmSaveCamBtn', 'click', async () => {
    const dvrId = ($('mobDadmBranchSel') && $('mobDadmBranchSel').value) || '';
    const ip = (($('mobDadmCamIpInp') && $('mobDadmCamIpInp').value) || '').trim();
    if (!dvrId || !ip) {
      toast('⚠️ أدخل عنوان IP الداخلي للكاميرا بالفرع');
      return;
    }
    const ch = Number(($('mobDadmCamChSel') && $('mobDadmCamChSel').value) || 9);
    const proto = ($('mobDadmCamProtoSel') && $('mobDadmCamProtoSel').value) || 'Private';
    const username = ($('mobDadmCamUserInp') && $('mobDadmCamUserInp').value) || 'admin';
    const password = ($('mobDadmCamPassInp') && $('mobDadmCamPassInp').value) || '';
    const osdName = ($('mobDadmCamOsdInp') && $('mobDadmCamOsdInp').value) || '';
    const btn = $('mobDadmSaveCamBtn');
    btn.disabled = true;
    try {
      const res = await rpc('cctv_action', {
        action: 'dvr_save_ip_camera',
        payload: {
          dvrId,
          channel: ch,
          enable: true,
          ip,
          protocol: proto,
          tcpPort: proto === 'Onvif' ? 80 : 37777,
          httpPort: 80,
          rtspPort: 554,
          username,
          password,
          osdName,
          enableAudio: true,
        },
      });
      if (!res || !res.ok) throw new Error((res && res.error) || 'تعذر تسجيل الكاميرا');
      if (Array.isArray(res.dvrs)) {
        dvrsList = res.dvrs;
        renderCameraWall();
      }
      if ($('mobDadmCamPassInp')) $('mobDadmCamPassInp').value = '';
      toast(res.message || '✅ تمت إضافة الكاميرا داخل الـ DVR');
      await loadMobDvrAdminState(dvrId);
    } catch (e) {
      toast('⚠️ ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  });
  on('mobDadmRebootBtn', 'click', async () => {
    const dvrId = ($('mobDadmBranchSel') && $('mobDadmBranchSel').value) || '';
    if (!dvrId) return;
    if (!window.confirm('هل أنت متأكد من إعادة تشغيل جهاز الـ DVR عن بُعد؟')) return;
    const btn = $('mobDadmRebootBtn');
    btn.disabled = true;
    try {
      const res = await rpc('cctv_action', { action: 'dvr_reboot', payload: { dvr_id: dvrId } });
      if (!res || !res.ok) throw new Error((res && res.error) || 'تعذر إعادة التشغيل');
      toast(res.message || '🔄 تم إرسال أمر إعادة التشغيل');
    } catch (e) {
      toast('⚠️ ' + (e.message || e));
    } finally {
      btn.disabled = false;
    }
  });
  document.addEventListener('click', async (ev) => {
    const t = (ev.target && ev.target.nodeType === 3) ? ev.target.parentElement : ev.target;
    const chBtn = t && t.closest ? t.closest('[data-mob-dadm-save-ch]') : null;
    if (!chBtn) return;
    const ch = Number(chBtn.getAttribute('data-mob-dadm-save-ch') || 1);
    const dvrId = ($('mobDadmBranchSel') && $('mobDadmBranchSel').value) || '';
    if (!dvrId) return;
    const osdEl = document.querySelector('[data-mob-dadm-osd="' + ch + '"]');
    const micEl = document.querySelector('[data-mob-dadm-mic="' + ch + '"]');
    chBtn.disabled = true;
    try {
      const aud = micEl ? Boolean(micEl.checked) : undefined;
      const res = await rpc('cctv_action', {
        action: 'dvr_save_channel_config',
        payload: {
          dvrId,
          channel: ch,
          osdName: osdEl ? osdEl.value : undefined,
          mainAudio: aud,
          subAudio: aud,
        },
      });
      if (!res || !res.ok) throw new Error((res && res.error) || 'تعذر الحفظ');
      if (Array.isArray(res.dvrs)) dvrsList = res.dvrs;
      toast('✅ تم حفظ إعدادات الكاميرا ' + ch);
    } catch (e) {
      toast('⚠️ ' + (e.message || e));
    } finally {
      chBtn.disabled = false;
    }
  });

  // Native Android Hardware Back Button & Visibility Hooks
  window.__handleAndroidBack = function () {
    if ($('mobDvrAdminModal') && $('mobDvrAdminModal').style.display !== 'none') {
      $('mobDvrAdminModal').style.display = 'none';
      return true;
    }
    if ($('mediaViewerModal').style.display !== 'none') {
      $('mediaViewerModal').style.display = 'none';
      return true;
    }
    if ($('serverModal').style.display !== 'none') {
      $('serverModal').style.display = 'none';
      return true;
    }
    if (camModalState) {
      if ($('camModal').classList.contains('immersive')) {
        $('camModal').classList.remove('immersive');
        exitNativeFs();
        return true;
      }
      closeCamModal();
      return true;
    }
    if (document.body.classList.contains('wall-fullscreen')) {
      setWallFullscreen(false);
      return true;
    }
    if (currentTab !== 'cameras' && authToken) {
      switchMainTab('cameras');
      return true;
    }
    return false;
  };

  window.__onAppVisibility = function (visible) {
    appVisible = Boolean(visible);
    if (!appVisible) {
      stopMobTalk(true);
      stopMobAudio(true);
      stopWallStreams();
      if (camModalState && camModalState.player) {
        try { camModalState.player.stop(); } catch (_) { }
      }
    } else if (authToken) {
      if (camModalState) {
        openCamModal(camModalState.tiles, camModalState.index, camModalState.hd);
      } else if (currentTab === 'cameras' && camLivePlaying) {
        renderCameraWall();
      }
    }
  };

  // Native Android OTA Auto-Updater Bridge
  function refreshOtaVersionUi() {
    try {
      if (window.AndroidUpdater && typeof window.AndroidUpdater.getActiveVersion === 'function') {
        const vStr = window.AndroidUpdater.getActiveVersion();
        if ($('otaVerInfoLbl')) $('otaVerInfoLbl').textContent = 'الإصدار النشط: v' + vStr;
      }
    } catch (_) { }
  }

  if ($('checkOtaNowBtn')) {
    $('checkOtaNowBtn').addEventListener('click', () => {
      if (window.AndroidUpdater && typeof window.AndroidUpdater.checkNow === 'function') {
        $('checkOtaNowBtn').disabled = true;
        $('checkOtaNowBtn').textContent = '⏳ جاري الفحص...';
        toast('⏳ جاري فحص التحديثات التلقائية...');
        window.AndroidUpdater.checkNow();
        setTimeout(() => {
          if ($('checkOtaNowBtn')) {
            $('checkOtaNowBtn').disabled = false;
            $('checkOtaNowBtn').textContent = '🔄 فحص الآن';
          }
        }, 4500);
      } else {
        window.location.reload();
      }
    });
  }

  window.__onOtaStatus = function (state, version, notes, apkUrl) {
    if ($('checkOtaNowBtn')) {
      $('checkOtaNowBtn').disabled = false;
      $('checkOtaNowBtn').textContent = '🔄 فحص الآن';
    }
    refreshOtaVersionUi();
    const banner = $('otaUpdateBanner');
    const bTxt = $('otaBannerText');
    const bBtn = $('otaBannerActionBtn');

    if (state === 'downloading') {
      toast('⬇️ جاري تنزيل تحديث جديد للتطبيق (v' + version + ') في الخلفية...');
      return;
    }
    if (state === 'up_to_date') {
      toast('✅ التطبيق محدّث بالفعل لآخر إصدار (v' + version + ')');
      return;
    }
    if (state === 'offline') {
      toast('⚠️ تعذر الوصول لخادم التحديثات حالياً — تحقق من الإنترنت');
      return;
    }
    if (state === 'apk_required' && apkUrl) {
      if (banner && bTxt && bBtn) {
        bTxt.textContent = '📲 يتوفر تحديث رئيسي للتطبيق (v' + version + ')' + (notes ? ' — ' + notes : '');
        bBtn.textContent = 'تنزيل التحديث';
        bBtn.onclick = () => {
          if (window.AndroidUpdater && window.AndroidUpdater.openExternalUrl) {
            window.AndroidUpdater.openExternalUrl(apkUrl);
          }
        };
        banner.style.display = 'flex';
      }
      return;
    }
    if (state === 'applied') {
      if (!camModalState) {
        toast('✨ تم تنزيل التحديث (v' + version + ') تلقائياً — جاري التفعيل...');
        setTimeout(() => {
          if (window.AndroidUpdater && window.AndroidUpdater.reloadClean) {
            window.AndroidUpdater.reloadClean();
          } else {
            window.location.reload();
          }
        }, 900);
      } else if (banner && bTxt && bBtn) {
        bTxt.textContent = '✨ تم تجهيز التحديث (v' + version + ') بنجاح' + (notes ? ' · ' + notes : '');
        bBtn.textContent = 'تفعيل الآن';
        bBtn.onclick = () => {
          banner.style.display = 'none';
          if (window.AndroidUpdater && window.AndroidUpdater.reloadClean) {
            window.AndroidUpdater.reloadClean();
          } else {
            window.location.reload();
          }
        };
        banner.style.display = 'flex';
      }
    }
  };

  // Boot
  (async function init() {
    refreshOtaVersionUi();
    const savedU = localStorage.getItem('itk_mob_saved_u');
    if (savedU && $('loginUser')) $('loginUser').value = savedU;
    const ok = await resolveBestServer();
    if (ok) pullCentralSkin();
    setInterval(() => {
      if (appVisible) pullCentralSkin();
    }, 20000);
    if (ok && authToken) {
      try {
        await rpc('get_mode', {});
        await bootAppAfterLogin();
        return;
      } catch (_) {
        handleForceLogout('');
      }
    }
  })();

  // --- ELKHAWAGA Spatial Mobile OS Widget Enhancer (Clean Login — no redundant clock or duplicate footer!) ---
  function mountMobileLockScreen() {
    var ls = document.getElementById('loginScreen');
    if (!ls || ls.querySelector('.mob-sp-lock-rings')) return;
    var rings = document.createElement('div');
    rings.className = 'mob-sp-lock-rings mob-spatial-only';
    rings.innerHTML = '<div class="r1"></div><div class="r2"></div>';
    ls.insertBefore(rings, ls.firstChild);
  }

  function syncMobileLockClock() {
    // Removed clock clutter from login screen by executive design preference
  }

  function mountMobileRadar() {
    var home = document.getElementById('tab-home');
    if (!home || document.getElementById('mobSpatialRadarWidget')) return;
    var box = document.createElement('div');
    box.id = 'mobSpatialRadarWidget';
    box.className = 'mob-sp-radar-card mob-spatial-only';
    box.innerHTML =
      '<div class="mob-sp-radar"><div class="mob-sp-sweep"></div></div>' +
      '<div style="flex:1;min-width:0;">' +
      '<div style="font-size:11px;font-weight:800;color:#EAC089;letter-spacing:0.04em;" dir="ltr">ELKHAWAGA SPATIAL OS</div>' +
      '<div style="font-size:15px;font-weight:900;color:#F4FBF9;margin:2px 0 4px;">رادار الشبكة وأمن الفروع</div>' +
      '<div id="mobSpRadarSummary" style="font-size:12px;color:#98B0A9;font-weight:700;">🛡️ حماية USB والـ DLP والبث المباشر نشطة</div>' +
      '</div>';
    home.insertBefore(box, home.firstChild);
  }

  function syncMobileRadar() {
    var sum = document.getElementById('mobSpRadarSummary');
    if (!sum) return;
    var onCnt = (document.getElementById('devKpiOnline') || {}).textContent || '0';
    var blCnt = (document.getElementById('devKpiBlocked') || {}).textContent || '0';
    sum.textContent = '🟢 ' + onCnt + ' جهاز متصل · 🔒 ' + blCnt + ' مقفول · درع USB نشط';
  }

  mountMobileLockScreen();
  mountMobileRadar();
  setInterval(() => { syncMobileRadar(); syncMobileLockClock(); }, 2500);
})();
