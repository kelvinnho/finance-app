// cloud.js · Stage 5 r4 (GitHub Private Gist Multi-Year Sync + Optional AES-256-GCM E2EE)
(function () {
  'use strict';

  const CLOUD_CFG_KEY = 'wealth_cloud_cfg_v1';
  const GIST_API_BASE = 'https://api.github.com';
  const MANIFEST_FILE = 'wealth_manifest.json';
  const CORE_FILE = 'wealth_core.json';
  const PBKDF2_ITER = 100000;

  const DEFAULT_CFG = {
    token: '',
    gistId: '',
    passphrase: '',
    username: '',
    autoDaily: true,
    autoOnChange: false,
    lastSyncAt: null,
    lastSyncDate: null,
    lastSyncDirection: null, // PUSH | PULL
    lastRemoteUpdatedAt: null,
    lastSyncedEncrypted: null,
    lastError: null
  };

  let cfg = (function loadCfg() {
    try {
      const raw = localStorage.getItem(CLOUD_CFG_KEY);
      if (raw) return Object.assign({}, DEFAULT_CFG, JSON.parse(raw));
    } catch (e) {}
    return Object.assign({}, DEFAULT_CFG);
  })();

  let syncBusy = false;
  let autoInitDone = false;
  let changeDebounceTimer = null;
  let toastHandler = null;
  const listeners = new Set();

  function saveCfg(patch) {
    cfg = Object.assign({}, cfg, patch || {});
    try {
      localStorage.setItem(CLOUD_CFG_KEY, JSON.stringify(cfg));
    } catch (e) {}
    emit();
    return cfg;
  }

  function emit() {
    const snap = getStatus();
    listeners.forEach((fn) => {
      try { fn(snap); } catch (e) {}
    });
  }

  function todayStr() {
    return window.WealthStore ? window.WealthStore.todayISO() : new Date().toISOString().slice(0, 10);
  }

  function isConfigured(c) {
    const target = c || cfg;
    return Boolean(target && target.token && target.token.trim() && target.gistId && target.gistId.trim());
  }

  function getStatus() {
    const today = todayStr();
    return {
      configured: isConfigured(cfg),
      hasToken: Boolean(cfg.token && cfg.token.trim()),
      gistId: cfg.gistId || '',
      username: cfg.username || '',
      encrypted: Boolean(cfg.passphrase && cfg.passphrase.length > 0),
      autoDaily: cfg.autoDaily !== false,
      autoOnChange: Boolean(cfg.autoOnChange),
      syncedToday: Boolean(cfg.lastSyncDate === today),
      lastSyncAt: cfg.lastSyncAt,
      lastSyncDate: cfg.lastSyncDate,
      lastSyncDirection: cfg.lastSyncDirection,
      lastRemoteUpdatedAt: cfg.lastRemoteUpdatedAt,
      lastError: cfg.lastError,
      busy: syncBusy
    };
  }

  // ---- Lightweight Deterministic Fingerprint for Yearly Shard Diffing ----
  function fastHash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36) + '_' + str.length;
  }

  // ---- Web Crypto API: AES-256-GCM + PBKDF2-SHA256 Zero-Knowledge Encryption ----
  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }

  async function deriveAesKey(passphrase, saltBytes) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error('此瀏覽環境不支援加密功能（請於 HTTPS 網址下使用）');
    }
    const enc = new TextEncoder();
    const keyMaterial = await window.crypto.subtle.importKey(
      'raw',
      enc.encode(passphrase),
      { name: 'PBKDF2' },
      false,
      ['deriveKey']
    );
    return window.crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: PBKDF2_ITER,
        hash: 'SHA-256'
      },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encodeFileObject(obj, passphrase) {
    const plainJson = JSON.stringify(obj);
    if (!passphrase) return plainJson;

    const salt = window.crypto.getRandomValues(new Uint8Array(16));
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(passphrase, salt);
    const cipherBuf = await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      new TextEncoder().encode(plainJson)
    );
    return JSON.stringify({
      encrypted: true,
      v: 1,
      alg: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256',
      iter: PBKDF2_ITER,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(cipherBuf))
    });
  }

  async function decodeFileText(text, passphrase) {
    const parsed = JSON.parse(text);
    if (!parsed || !parsed.encrypted) return parsed;

    if (!passphrase) {
      throw new Error('此雲端備份已啟用端對端加密，請先輸入「同步加密密碼」');
    }
    try {
      const salt = base64ToBytes(parsed.salt);
      const iv = base64ToBytes(parsed.iv);
      const ct = base64ToBytes(parsed.ct);
      const key = await deriveAesKey(passphrase, salt);
      const plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        key,
        ct
      );
      return JSON.parse(new TextDecoder().decode(plainBuf));
    } catch (e) {
      throw new Error('解密失敗：同步加密密碼不正確或雲端檔案受損');
    }
  }

  // ---- Multi-Year Sharding Helper ----
  function partitionState(st) {
    const core = Object.assign({}, st);
    const txs = Array.isArray(st.transactions) ? st.transactions : [];
    delete core.transactions;

    const byYear = {};
    txs.forEach((tx) => {
      const y = tx && tx.date && /^\d{4}/.test(tx.date) ? tx.date.slice(0, 4) : 'other';
      if (!byYear[y]) byYear[y] = [];
      byYear[y].push(tx);
    });

    const years = Object.keys(byYear).sort();
    const yearHashes = {};
    years.forEach((y) => {
      yearHashes[y] = fastHash(JSON.stringify(byYear[y]));
    });

    const manifest = {
      schema: 'wealth-gist-v1',
      schemaVersion: (st.meta && st.meta.schemaVersion) || '1.9',
      appVersion: (st.meta && st.meta.appVersion) || '',
      updatedAt: (st.meta && st.meta.updatedAt) || new Date().toISOString(),
      revision: (st.meta && st.meta.revision) || 0,
      encrypted: false,
      years,
      yearHashes,
      txCount: txs.length,
      accountCount: (st.accounts || []).length,
      cardCount: (st.cards || []).length,
      investmentCount: (st.investments || []).length
    };

    return { manifest, core, byYear };
  }

  // ---- GitHub REST API Wrapper ----
  async function ghFetch(path, opts, tokenOverride) {
    const tk = String(tokenOverride != null ? tokenOverride : cfg.token || '').trim();
    if (!tk) throw new Error('尚未填入 GitHub Token');

    const headers = Object.assign(
      {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${tk}`,
        'X-GitHub-Api-Version': '2022-11-28'
      },
      (opts && opts.headers) || {}
    );
    if (opts && opts.body) {
      headers['Content-Type'] = 'application/json';
    }

    const url = path.startsWith('http') ? path : `${GIST_API_BASE}${path}`;
    const res = await fetch(url, {
      method: (opts && opts.method) || 'GET',
      headers,
      body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store'
    });

    if (res.status === 401) {
      throw new Error('GitHub Token 無效或已過期，請重新檢查權限');
    }
    if (res.status === 403) {
      throw new Error('GitHub Token 權限不足（請確認已開啟 Gists 讀寫權限）');
    }
    if (res.status === 404) {
      throw new Error('找不到指定的私有 Gist（請確認 Gist ID 或留空自動尋找）');
    }
    if (!res.ok) {
      let msg = `GitHub API 錯誤 (${res.status})`;
      try {
        const errJson = await res.json();
        if (errJson && errJson.message) msg = `${msg}: ${errJson.message}`;
      } catch (_) {}
      throw new Error(msg);
    }
    return res.json();
  }

  async function readGistFileContent(fileObj) {
    if (!fileObj) return null;
    if (!fileObj.truncated && typeof fileObj.content === 'string') {
      return fileObj.content;
    }
    if (fileObj.raw_url) {
      const res = await fetch(fileObj.raw_url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`讀取大型分年檔失敗 (${res.status})`);
      return res.text();
    }
    return fileObj.content || null;
  }

  function parseManifestSafe(gistObj) {
    try {
      const mf = gistObj && gistObj.files && gistObj.files[MANIFEST_FILE];
      if (!mf || typeof mf.content !== 'string') return null;
      const parsed = JSON.parse(mf.content);
      return parsed && parsed.schema === 'wealth-gist-v1' ? parsed : null;
    } catch (e) {
      return null;
    }
  }

  // ---- Public Operations ----

  async function testAndConnect(input) {
    const token = String((input && input.token) || '').trim();
    const rawGistId = String((input && input.gistId) || '').trim();
    const passphrase = String((input && input.passphrase) != null ? input.passphrase : cfg.passphrase || '');
    const autoDaily = input && 'autoDaily' in input ? Boolean(input.autoDaily) : cfg.autoDaily;
    const autoOnChange = input && 'autoOnChange' in input ? Boolean(input.autoOnChange) : cfg.autoOnChange;

    if (!token) throw new Error('請先輸入 GitHub Personal Access Token');

    syncBusy = true;
    emit();

    try {
      // 1. Validate Token & get username
      const user = await ghFetch('/user', { method: 'GET' }, token);
      const username = (user && user.login) || '';

      let gistId = rawGistId;
      let gistObj = null;
      let mode = 'LINKED';

      if (gistId) {
        gistObj = await ghFetch(`/gists/${encodeURIComponent(gistId)}`, { method: 'GET' }, token);
        mode = 'LINKED';
      } else {
        // Auto-discover existing Wealth Private Gist on this GitHub account (huge UX win for new phone!)
        const list = await ghFetch('/gists?per_page=30', { method: 'GET' }, token);
        const existing = Array.isArray(list)
          ? list.find((g) => g && g.files && g.files[MANIFEST_FILE])
          : null;

        if (existing) {
          gistId = existing.id;
          gistObj = await ghFetch(`/gists/${encodeURIComponent(gistId)}`, { method: 'GET' }, token);
          mode = 'FOUND_EXISTING';
        } else {
          // Create brand-new Private Gist (public: false)
          const st = window.WealthStore.getState();
          const isOnboarded = Boolean(st && st.meta && st.meta.onboardingDone);
          const filesPayload = {};

          if (isOnboarded) {
            const { manifest, core, byYear } = partitionState(st);
            manifest.encrypted = Boolean(passphrase);
            filesPayload[MANIFEST_FILE] = { content: JSON.stringify(manifest, null, 2) };
            filesPayload[CORE_FILE] = { content: await encodeFileObject(core, passphrase) };
            for (const y of manifest.years) {
              filesPayload[`tx_${y}.json`] = { content: await encodeFileObject(byYear[y], passphrase) };
            }
          } else {
            const initManifest = {
              schema: 'wealth-gist-v1',
              schemaVersion: window.WealthStore.SCHEMA_VERSION,
              appVersion: window.WealthStore.APP_VERSION,
              updatedAt: null,
              revision: 0,
              encrypted: Boolean(passphrase),
              years: [],
              yearHashes: {},
              txCount: 0
            };
            filesPayload[MANIFEST_FILE] = { content: JSON.stringify(initManifest, null, 2) };
          }

          gistObj = await ghFetch('/gists', {
            method: 'POST',
            body: {
              description: 'Wealth PWA Private Ledger Backup (Auto-Managed)',
              public: false,
              files: filesPayload
            }
          }, token);
          gistId = gistObj.id;
          mode = 'CREATED_NEW';
        }
      }

      const remoteManifest = parseManifestSafe(gistObj);
      const nowIso = new Date().toISOString();

      saveCfg({
        token,
        gistId,
        passphrase,
        username,
        autoDaily,
        autoOnChange,
        lastError: null,
        lastSyncAt: mode === 'CREATED_NEW' ? nowIso : cfg.lastSyncAt,
        lastSyncDate: mode === 'CREATED_NEW' ? todayStr() : cfg.lastSyncDate,
        lastSyncDirection: mode === 'CREATED_NEW' ? 'PUSH' : cfg.lastSyncDirection,
        lastRemoteUpdatedAt: remoteManifest ? remoteManifest.updatedAt : null,
        lastSyncedEncrypted: mode === 'CREATED_NEW' ? Boolean(passphrase) : cfg.lastSyncedEncrypted
      });

      return { ok: true, mode, username, gistId, remoteManifest };
    } catch (err) {
      saveCfg({ lastError: err && err.message ? err.message : '連線測試失敗' });
      throw err;
    } finally {
      syncBusy = false;
      emit();
    }
  }

  async function pushToCloud(opts) {
    const o = opts || {};
    if (!isConfigured(cfg)) {
      throw new Error('請先於設定頁完成 GitHub 雲端連線');
    }
    const Store = window.WealthStore;
    const st = Store.getState();
    if (!st || !st.meta || !st.meta.onboardingDone) {
      throw new Error('目前為空白未初始化帳本，為防止覆蓋已阻止上傳');
    }
    if (syncBusy) return { ok: false, skipped: true };

    syncBusy = true;
    emit();

    try {
      // 1. Pre-flight remote check (Anti-Overwrite Guard + Incremental Year Diff)
      const remoteGist = await ghFetch(`/gists/${encodeURIComponent(cfg.gistId)}`, { method: 'GET' });
      const remoteManifest = parseManifestSafe(remoteGist);

      const localUpdatedAt = (st.meta && st.meta.updatedAt) || '';
      const remoteUpdatedAt = (remoteManifest && remoteManifest.updatedAt) || '';
      const localMs = Date.parse(localUpdatedAt) || 0;
      const remoteMs = Date.parse(remoteUpdatedAt) || 0;

      if (!o.force && remoteManifest && remoteMs > 0) {
        const remoteIsNewer = remoteMs > localMs + 1000 && remoteUpdatedAt !== cfg.lastRemoteUpdatedAt;
        const localLooksEmpty = (st.transactions || []).length === 0 && (remoteManifest.txCount || 0) > 0 && !cfg.lastSyncAt;
        if (remoteIsNewer || localLooksEmpty) {
          saveCfg({ lastError: '偵測到雲端有更新的備份版本，已暫停自動覆蓋' });
          return { ok: false, conflict: true, remoteManifest };
        }
      }

      // 2. Partition state into core + yearly shards
      const { manifest, core, byYear } = partitionState(st);
      const wantEncrypted = Boolean(cfg.passphrase && cfg.passphrase.length > 0);
      manifest.encrypted = wantEncrypted;

      const remoteEncrypted = remoteManifest ? Boolean(remoteManifest.encrypted) : null;
      const encChanged = remoteEncrypted !== null && remoteEncrypted !== wantEncrypted;
      const prevHashes = (remoteManifest && remoteManifest.yearHashes) || {};
      const existingRemoteFiles = Object.keys((remoteGist && remoteGist.files) || {});

      const filesPatch = {};
      filesPatch[MANIFEST_FILE] = { content: JSON.stringify(manifest, null, 2) };
      filesPatch[CORE_FILE] = { content: await encodeFileObject(core, cfg.passphrase) };

      let uploadedYears = 0;
      for (const y of manifest.years) {
        const fname = `tx_${y}.json`;
        const needsUpload = o.force || encChanged || !existingRemoteFiles.includes(fname) || prevHashes[y] !== manifest.yearHashes[y];
        if (needsUpload) {
          filesPatch[fname] = { content: await encodeFileObject(byYear[y], cfg.passphrase) };
          uploadedYears++;
        }
      }

      // Clean up year files that no longer have any transactions
      existingRemoteFiles.forEach((fname) => {
        if (/^tx_(\d{4}|other)\.json$/.test(fname)) {
          const y = fname.slice(3, -5);
          if (!byYear[y]) {
            filesPatch[fname] = null;
          }
        }
      });

      await ghFetch(`/gists/${encodeURIComponent(cfg.gistId)}`, {
        method: 'PATCH',
        body: { files: filesPatch }
      });

      const nowIso = new Date().toISOString();
      saveCfg({
        lastSyncAt: nowIso,
        lastSyncDate: todayStr(),
        lastSyncDirection: 'PUSH',
        lastRemoteUpdatedAt: manifest.updatedAt,
        lastSyncedEncrypted: wantEncrypted,
        lastError: null
      });

      return {
        ok: true,
        uploadedYears,
        totalYears: manifest.years.length,
        txCount: manifest.txCount,
        accountCount: manifest.accountCount || 0,
        cardCount: manifest.cardCount || 0,
        investmentCount: manifest.investmentCount || 0,
        encrypted: wantEncrypted
      };
    } catch (err) {
      saveCfg({ lastError: err && err.message ? err.message : '雲端上傳失敗' });
      throw err;
    } finally {
      syncBusy = false;
      emit();
    }
  }

  async function pullFromCloud(opts) {
    const o = opts || {};
    const token = String(o.token != null ? o.token : cfg.token || '').trim();
    const rawGistId = String(o.gistId != null ? o.gistId : cfg.gistId || '').trim();
    const passphrase = String(o.passphrase != null ? o.passphrase : cfg.passphrase || '');
    const sha = o.sha || null;

    if (!token) throw new Error('請先輸入 GitHub Token');
    if (syncBusy) return { ok: false, skipped: true };

    syncBusy = true;
    emit();

    try {
      let gistId = rawGistId;
      let username = cfg.username || '';

      if (!username || o.token) {
        const user = await ghFetch('/user', { method: 'GET' }, token);
        username = (user && user.login) || username;
      }

      if (!gistId) {
        const list = await ghFetch('/gists?per_page=30', { method: 'GET' }, token);
        const existing = Array.isArray(list)
          ? list.find((g) => g && g.files && g.files[MANIFEST_FILE])
          : null;
        if (!existing) {
          throw new Error('在此 GitHub 帳號找不到 Wealth 私有備份 Gist，請手動輸入 Gist ID');
        }
        gistId = existing.id;
      }

      const endpoint = sha
        ? `/gists/${encodeURIComponent(gistId)}/${encodeURIComponent(sha)}`
        : `/gists/${encodeURIComponent(gistId)}`;
      const gistObj = await ghFetch(endpoint, { method: 'GET' }, token);
      const files = (gistObj && gistObj.files) || {};

      const manifestText = await readGistFileContent(files[MANIFEST_FILE]);
      if (!manifestText) {
        throw new Error('此 Gist 中找不到有效的 wealth_manifest.json 備份檔');
      }
      const manifest = JSON.parse(manifestText);
      const coreText = await readGistFileContent(files[CORE_FILE]);
      if (!coreText) {
        throw new Error('此備份版本尚未包含帳本主資料（wealth_core.json）');
      }

      const coreObj = await decodeFileText(coreText, passphrase);
      const allTxs = [];

      const txFileNames = Object.keys(files).filter((f) => /^tx_(\d{4}|other)\.json$/.test(f)).sort();
      for (const fname of txFileNames) {
        const txt = await readGistFileContent(files[fname]);
        if (!txt) continue;
        const arr = await decodeFileText(txt, passphrase);
        if (Array.isArray(arr)) {
          for (let i = 0; i < arr.length; i++) allTxs.push(arr[i]);
        }
      }

      // Sort transactions newest first consistently
      allTxs.sort((a, b) => {
        const da = `${a.date || ''} ${a.time || ''}`;
        const db = `${b.date || ''} ${b.time || ''}`;
        return da < db ? 1 : (da > db ? -1 : 0);
      });

      const reconstructed = Object.assign({}, coreObj, { transactions: allTxs });
      window.WealthStore.hydrateFromCloudState(reconstructed);

      const nowIso = new Date().toISOString();
      saveCfg({
        token,
        gistId,
        passphrase,
        username,
        lastSyncAt: nowIso,
        lastSyncDate: todayStr(),
        lastSyncDirection: 'PULL',
        lastRemoteUpdatedAt: manifest.updatedAt || nowIso,
        lastSyncedEncrypted: Boolean(manifest.encrypted),
        lastError: null
      });

      return {
        ok: true,
        gistId,
        username,
        txCount: allTxs.length,
        yearsCount: txFileNames.length,
        updatedAt: manifest.updatedAt
      };
    } catch (err) {
      saveCfg({ lastError: err && err.message ? err.message : '雲端還原失敗' });
      throw err;
    } finally {
      syncBusy = false;
      emit();
    }
  }

  async function listRevisions() {
    if (!isConfigured(cfg)) return [];
    const commits = await ghFetch(`/gists/${encodeURIComponent(cfg.gistId)}/commits?per_page=15`, { method: 'GET' });
    if (!Array.isArray(commits)) return [];
    return commits.map((c) => ({
      sha: c.version,
      committedAt: c.committed_at,
      additions: (c.change_status && c.change_status.additions) || 0,
      deletions: (c.change_status && c.change_status.deletions) || 0
    }));
  }

  function disconnect() {
    cfg = Object.assign({}, DEFAULT_CFG);
    try {
      localStorage.removeItem(CLOUD_CFG_KEY);
    } catch (e) {}
    emit();
  }

  // ---- Daily & On-Change Auto-Sync Scheduler ----
  async function maybeAutoDailySync() {
    if (!isConfigured(cfg) || cfg.autoDaily === false || syncBusy) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const st = window.WealthStore && window.WealthStore.getState();
    if (!st || !st.meta || !st.meta.onboardingDone) return;
    if (cfg.lastSyncDate === todayStr()) return;

    try {
      const res = await pushToCloud({ force: false, reason: 'DAILY' });
      if (res && res.ok && toastHandler) {
        toastHandler('今日帳本已自動備份至雲端');
      } else if (res && res.conflict && toastHandler) {
        toastHandler('雲端有更新備份，請至設定頁確認還原');
      }
    } catch (_) {
      // Silent on background failure; error is persisted to lastError for Settings view
    }
  }

  function initAutoSync(onToast) {
    toastHandler = onToast || null;
    if (autoInitDone) return;
    autoInitDone = true;

    // Wait 2.5s on boot so IndexedDB hydration finishes cleanly before evaluating daily sync
    setTimeout(() => {
      maybeAutoDailySync();
    }, 2500);

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          maybeAutoDailySync();
        }
      });
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('online', () => {
        maybeAutoDailySync();
      });
    }

    if (window.WealthStore && window.WealthStore.subscribe) {
      window.WealthStore.subscribe((st, info) => {
        if (!info || info.source !== 'LOCAL') return;
        if (!isConfigured(cfg) || !cfg.autoOnChange) return;
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
        if (changeDebounceTimer) clearTimeout(changeDebounceTimer);
        changeDebounceTimer = setTimeout(() => {
          pushToCloud({ force: false, reason: 'AUTO' }).catch(() => {});
        }, 15000);
      });
    }
  }

  window.WealthCloud = {
    getConfig() {
      return Object.assign({}, cfg);
    },
    getStatus,
    updatePreferences(patch) {
      const allowed = {};
      if ('autoDaily' in patch) allowed.autoDaily = Boolean(patch.autoDaily);
      if ('autoOnChange' in patch) allowed.autoOnChange = Boolean(patch.autoOnChange);
      return saveCfg(allowed);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    testAndConnect,
    pushToCloud,
    pullFromCloud,
    listRevisions,
    disconnect,
    maybeAutoDailySync,
    initAutoSync
  };
})();
