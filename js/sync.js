/* Google Drive 同步: 把整本備份 JSON 存到使用者自己 Google Drive 的
   appDataFolder (App 專屬隱藏資料夾, 碰不到 Drive 其他檔案)。
   本機優先不變: 沒連接、離線或同步失敗時, App 功能完全不受影響。
   同步格式與「匯出 JSON 全備份」完全一致, 外面包一層信封 (版本/時間/來源裝置)。 */
(function (global) {
  'use strict';

  /* Google Cloud OAuth 2.0 用戶端編號 (網頁應用程式)。主代理部署時替換。 */
  var DRIVE_CLIENT_ID = "325390798649-vkankd7922bkbcmmmfjj4l6mf4lh3j09.apps.googleusercontent.com";
  var SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  var MAIN_NAME = 'penny101-sync.json';
  var BACKUP_PREFIX = 'penny101-backup-';
  var CONFLICT_PREFIX = 'penny101-conflict-';
  var BACKUP_KEEP = 5;
  var API = 'https://www.googleapis.com/drive/v3';
  var UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';

  function stamp() { return new Date().toISOString().replace(/[:.]/g, '-'); }
  function httpError(status, msg) { var e = new Error(msg || ('HTTP ' + status)); e.status = status; return e; }

  /* deps: { getMeta(key, fallback), setMeta(key, value), collectPayload(),
            applyPayload(payload) -> Promise, confirmDialog(msg) -> bool,
            isOnline() -> bool, onStatus(status), onApplied(), debounceMs? } */
  function createDriveSync(deps) {
    var clientId = (deps && deps.clientId) || DRIVE_CLIENT_ID;
    var token = null;
    var tokenExp = 0;
    var timer = null;
    var st = {
      configured: !!clientId && clientId.length > 20,
      connected: false,
      needsReconnect: false,
      pendingAuth: false,
      loginHint: '',
      isPrimary: false,
      dirty: false,
      deviceId: '',
      lastSyncAt: '',
      lastOriginPrimary: false,
      baseUpdatedAt: '',
      note: ''
    };

    function status() {
      return {
        configured: st.configured, connected: st.connected,
        needsReconnect: st.needsReconnect, pendingAuth: st.pendingAuth, loginHint: st.loginHint, isPrimary: st.isPrimary,
        dirty: st.dirty, lastSyncAt: st.lastSyncAt,
        lastOriginPrimary: st.lastOriginPrimary, note: st.note,
        gisLoaded: gisAvailable()
      };
    }
    function emit() { if (deps.onStatus) deps.onStatus(status()); }
    function gisAvailable() {
      return !!(global.google && global.google.accounts && global.google.accounts.oauth2);
    }
    function online() { return deps.isOnline ? deps.isOnline() : true; }

    function saveMeta() {
      return Promise.all([
        deps.setMeta('syncDeviceId', st.deviceId),
        deps.setMeta('syncIsPrimary', st.isPrimary),
        deps.setMeta('syncConnected', st.connected),
        deps.setMeta('syncLastAt', st.lastSyncAt),
        deps.setMeta('syncLastOriginPrimary', st.lastOriginPrimary),
        deps.setMeta('syncDirty', st.dirty),
        deps.setMeta('syncBaseUpdatedAt', st.baseUpdatedAt),
        deps.setMeta('syncLoginHint', st.loginHint)
      ]);
    }
    function init() {
      return Promise.all([
        deps.getMeta('syncDeviceId', ''), deps.getMeta('syncIsPrimary', false),
        deps.getMeta('syncConnected', false), deps.getMeta('syncLastAt', ''),
        deps.getMeta('syncLastOriginPrimary', false), deps.getMeta('syncDirty', false),
        deps.getMeta('syncBaseUpdatedAt', ''), deps.getMeta('syncLoginHint', '')
      ]).then(function (r) {
        st.deviceId = r[0] || '';
        if (!st.deviceId) {
          st.deviceId = 'dev-' + Date.now().toString(36) + Math.floor(Math.random() * 1e9).toString(36);
        }
        st.isPrimary = !!r[1];
        st.connected = !!r[2];
        st.lastSyncAt = r[3] || '';
        st.lastOriginPrimary = !!r[4];
        st.dirty = !!r[5];
        st.baseUpdatedAt = r[6] || '';
        st.loginHint = r[7] || '';
        return saveMeta();
      }).then(function () { emit(); return status(); });
    }

    // ---------- Google 授權 (GIS token client) ----------
    /* 只有使用者主動點「連接/重新連接/立即同步」時才能跳 Google 授權畫面。
       App 啟動、記帳後自動上傳、網路恢復等背景同步一律用 prompt:'none':
       能無聲取得 token 就同步, 不能就標記 pendingAuth, 絕不打斷使用者。
       無聲授權帶 login_hint (連接時記下的帳號 email): 手機上同時登入多個
       Google 帳號時, 沒有 hint 的無聲請求常因無法自動選帳號而失敗。 */
    function ensureToken(interactive) {
      if (token && Date.now() < tokenExp - 60000) return Promise.resolve(token);
      if (!gisAvailable()) {
        var e = new Error('同步元件尚未載入'); e.code = 'GIS_NOT_LOADED';
        return Promise.reject(e);
      }
      return new Promise(function (resolve, reject) {
        var client = global.google.accounts.oauth2.initTokenClient({
          client_id: clientId,
          scope: SCOPE,
          login_hint: st.loginHint || undefined,
          callback: function (resp) {
            if (resp && resp.access_token) {
              token = resp.access_token;
              tokenExp = Date.now() + (Number(resp.expires_in) || 3600) * 1000;
              st.needsReconnect = false;
              st.pendingAuth = false;
              if (!st.loginHint) refreshLoginHint();
              resolve(token);
            } else {
              var err = new Error('Google 授權失敗'); err.code = 'AUTH';
              reject(err);
            }
          },
          error_callback: function (err) {
            var e2 = err instanceof Error ? err : new Error('Google 授權失敗');
            if (!e2.code) e2.code = 'AUTH';
            reject(e2);
          }
        });
        client.requestAccessToken({ prompt: interactive ? 'consent' : 'none' });
      });
    }

    /* 用 Drive about.get 拿目前授權帳號的 email 存起來, 當之後無聲授權的 login_hint。
       失敗就安靜放棄 (下次拿到 token 再試), 不影響同步本身。 */
    function refreshLoginHint() {
      if (st.loginHint || !token) return Promise.resolve(false);
      return apiFetch('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)')
        .then(function (res) { return res.json(); })
        .then(function (j) {
          var email = j && j.user && j.user.emailAddress;
          if (!email) return false;
          st.loginHint = email;
          return saveMeta().then(function () { emit(); return true; });
        })
        .catch(function () { return false; });
    }

    // ---------- Drive API ----------
    function apiFetch(url, opts) {
      opts = opts || {};
      opts.headers = Object.assign({}, opts.headers || {}, { Authorization: 'Bearer ' + token });
      return fetch(url, opts).then(function (res) {
        if (res.status === 401) throw httpError(401, '授權已過期');
        if (!res.ok) throw httpError(res.status, 'Drive API 錯誤 (' + res.status + ')');
        return res;
      });
    }
    /* 401 時安靜地重取 token 再試一次。背景授權拿不到時只標記 pendingAuth
       (待使用者下次按「立即同步」時再授權), 不升級成「需要重新連接」的警報狀態:
       Google 給瀏覽器 App 的 token 只有約 1 小時, 又沒有 refresh token,
       在手機 PWA 上無聲續約常被瀏覽器擋下, 這是常態而不是故障。 */
    function callApi(fn) {
      return ensureToken(false).then(fn).catch(function (e) {
        if (e && e.status === 401) {
          token = null; tokenExp = 0;
          return ensureToken(false).then(fn).catch(function (e2) {
            st.pendingAuth = true; emit();
            throw e2;
          });
        }
        if (e && e.code === 'AUTH') { st.pendingAuth = true; emit(); }
        throw e;
      });
    }
    function listFiles() {
      var url = API + '/files?spaces=appDataFolder&fields=files(id,name,modifiedTime)&pageSize=100';
      return apiFetch(url).then(function (res) { return res.json(); })
        .then(function (j) { return j.files || []; });
    }
    function findMain() {
      return listFiles().then(function (files) {
        return files.find(function (f) { return f.name === MAIN_NAME; }) || null;
      });
    }
    function downloadRaw(id) {
      return apiFetch(API + '/files/' + encodeURIComponent(id) + '?alt=media')
        .then(function (res) { return res.text(); });
    }
    function downloadEnvelope(id) {
      return downloadRaw(id).then(function (text) { return JSON.parse(text); });
    }
    function createFile(name, content) {
      var body = typeof content === 'string' ? content : JSON.stringify(content);
      var boundary = 'penny101boundary' + Date.now().toString(36);
      var meta = JSON.stringify({ name: name, parents: ['appDataFolder'] });
      var multipart = '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta +
        '\r\n--' + boundary + '\r\nContent-Type: application/json\r\n\r\n' + body +
        '\r\n--' + boundary + '--';
      return apiFetch(UPLOAD_API + '/files?uploadType=multipart', {
        method: 'POST',
        headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
        body: multipart
      }).then(function (res) { return res.json(); });
    }
    function updateFile(id, content) {
      var body = typeof content === 'string' ? content : JSON.stringify(content);
      return apiFetch(UPLOAD_API + '/files/' + encodeURIComponent(id) + '?uploadType=media', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: body
      }).then(function (res) { return res.json(); });
    }
    function deleteFile(id) {
      return apiFetch(API + '/files/' + encodeURIComponent(id), { method: 'DELETE' })
        .then(function () { return true; });
    }
    function pruneBackups() {
      return listFiles().then(function (files) {
        var backups = files.filter(function (f) { return f.name.indexOf(BACKUP_PREFIX) === 0; })
          .sort(function (a, b) { return a.modifiedTime < b.modifiedTime ? 1 : -1; });
        var extra = backups.slice(BACKUP_KEEP);
        return Promise.all(extra.map(function (f) { return deleteFile(f.id).catch(function () {}); }));
      }).catch(function () {});
    }

    // ---------- 同步核心 ----------
    function buildEnvelope() {
      return {
        version: 1,
        updated_at: new Date().toISOString(),
        origin_device_id: st.deviceId,
        origin_is_primary: st.isPrimary,
        payload: deps.collectPayload()
      };
    }
    function markSynced(envelope) {
      st.baseUpdatedAt = envelope.updated_at;
      st.lastSyncAt = new Date().toISOString();
      st.lastOriginPrimary = !!envelope.origin_is_primary;
      st.dirty = false;
      return saveMeta().then(function () { emit(); });
    }
    function uploadNow(opts) {
      opts = opts || {};
      if (!st.connected || !online()) return Promise.resolve(false);
      var envelope = buildEnvelope();
      return callApi(function () {
        return findMain().then(function (main) {
          if (!main) return createFile(MAIN_NAME, envelope);
          var chain = Promise.resolve();
          if (!opts.skipBackup) {
            chain = downloadRaw(main.id).then(function (raw) {
              return createFile(BACKUP_PREFIX + stamp() + '.json', raw);
            });
          }
          return chain.then(function () { return updateFile(main.id, envelope); })
            .then(function () { return pruneBackups(); });
        });
      }).then(function () {
        return markSynced(envelope).then(function () { return true; });
      }).catch(function (e) {
        if (typeof console !== 'undefined') console.warn('Penny101 同步上傳失敗', e);
        emit();
        return false;
      });
    }
    function applyRemote(envelope) {
      return Promise.resolve(deps.applyPayload(envelope.payload)).then(function () {
        st.baseUpdatedAt = envelope.updated_at;
        st.lastSyncAt = new Date().toISOString();
        st.lastOriginPrimary = !!envelope.origin_is_primary;
        st.dirty = false;
        return saveMeta();
      }).then(function () {
        emit();
        if (deps.onApplied) deps.onApplied();
        return true;
      });
    }
    /* 開啟 App / 立即同步: 比對遠端與本機, 必要時下載、上傳或解衝突 */
    function reconcile() {
      if (!st.connected || !online()) return Promise.resolve(false);
      return callApi(function () {
        return findMain().then(function (main) {
          if (!main) return { action: 'seed' };
          return downloadEnvelope(main.id).then(function (env) {
            return { action: 'check', main: main, env: env };
          });
        });
      }).then(function (r) {
        if (r.action === 'seed') return uploadNow();
        var env = r.env;
        if (!env || env.updated_at === st.baseUpdatedAt) {
          return st.dirty ? uploadNow() : false;
        }
        if (env.updated_at < st.baseUpdatedAt) {
          return st.dirty ? uploadNow() : false;
        }
        /* 遠端比本機基底新 */
        if (!st.dirty) return applyRemote(env);
        /* 衝突: 兩邊都改了 */
        if (env.origin_is_primary || !st.isPrimary) {
          /* 遠端勝: 本機現況先存成衝突備份, 再套用遠端 */
          var localEnv = buildEnvelope();
          return callApi(function () {
            return createFile(CONFLICT_PREFIX + stamp() + '.json', localEnv);
          }).then(function () { return applyRemote(env); });
        }
        /* 本機是主要裝置且遠端不是: 遠端內容先存成衝突備份, 再上傳本機版 */
        return callApi(function () {
          return downloadRaw(r.main.id).then(function (raw) {
            return createFile(CONFLICT_PREFIX + stamp() + '.json', raw);
          });
        }).then(function () { return uploadNow({ skipBackup: true }); });
      }).catch(function (e) {
        if (typeof console !== 'undefined') console.warn('Penny101 同步檢查失敗', e);
        emit();
        return false;
      });
    }

    // ---------- 對外操作 ----------
    function connect() {
      if (!st.configured) {
        st.note = '同步尚未設定 (程式尚未填入 Google Client ID)';
        emit();
        return Promise.resolve(false);
      }
      return ensureToken(true).then(function () {
        return callApi(function () {
          return findMain().then(function (main) {
            if (!main) return { action: 'seed' };
            return downloadEnvelope(main.id).then(function (env) {
              return { action: 'ask', main: main, env: env };
            });
          });
        });
      }).then(function (r) {
        if (r.action === 'seed') {
          st.connected = true;
          return saveMeta().then(function () { return uploadNow(); });
        }
        var when = r.env && r.env.updated_at ? new Date(r.env.updated_at).toLocaleString() : '未知時間';
        var useRemote = deps.confirmDialog(
          'Google Drive 上已有一份 Penny101 資料 (最後更新：' + when + ')。\n' +
          '按「確定」：以雲端為準，本機目前的資料會被雲端那份取代。\n' +
          '按「取消」：下一步再決定。');
        if (useRemote) {
          st.connected = true;
          return saveMeta().then(function () { return applyRemote(r.env); });
        }
        var useLocal = deps.confirmDialog(
          '改以本機為準嗎？雲端那份會先另存成備份，再被本機資料覆蓋。\n' +
          '按「確定」：以本機為準。按「取消」：取消連接。');
        if (!useLocal) { emit(); return false; }
        st.connected = true;
        return saveMeta().then(function () { return uploadNow(); });
      }).catch(function (e) {
        if (typeof console !== 'undefined') console.warn('Penny101 Drive 連接失敗', e);
        if (e && (e.code === 'AUTH' || e.status === 401)) st.needsReconnect = true;
        emit();
        return false;
      });
    }
    /* 使用者主動按「立即同步」: 這是使用者手勢, 可以跳一次 Google 授權。
       token 還有效時 ensureToken 直接用快取, 不會跳畫面。 */
    function syncNowUser() {
      if (!st.connected) return Promise.resolve(false);
      return ensureToken(true).then(function () { return reconcile(); })
        .catch(function (e) {
          if (typeof console !== 'undefined') console.warn('Penny101 手動同步授權失敗', e);
          if (e && (e.code === 'AUTH' || e.status === 401)) st.needsReconnect = true;
          emit();
          return false;
        });
    }
    function disconnect() {
      st.connected = false;
      st.pendingAuth = false;
      st.needsReconnect = false;
      st.loginHint = '';
      token = null; tokenExp = 0;
      if (timer) { clearTimeout(timer); timer = null; }
      return saveMeta().then(function () { emit(); return true; });
    }
    function setPrimary(v) {
      st.isPrimary = !!v;
      return saveMeta().then(function () { emit(); return st.isPrimary; });
    }
    function scheduleUpload() {
      if (timer) clearTimeout(timer);
      if (!st.connected || !online()) return;
      timer = setTimeout(function () { timer = null; uploadNow(); }, deps.debounceMs || 5000);
    }
    function markDirty() {
      st.dirty = true;
      saveMeta().then(function () { emit(); });
      scheduleUpload();
    }
    function notifyOnline() { if (st.dirty) scheduleUpload(); }

    return {
      CLIENT_ID: DRIVE_CLIENT_ID,
      init: init,
      connect: connect,
      disconnect: disconnect,
      setPrimary: setPrimary,
      syncNow: reconcile,
      syncNowUser: syncNowUser,
      reconcile: reconcile,
      markDirty: markDirty,
      notifyOnline: notifyOnline,
      getStatus: status,
      isGisLoaded: gisAvailable,
      /* 測試用 */
      _setDirty: function (v) { st.dirty = !!v; return saveMeta(); },
      _uploadNow: uploadNow
    };
  }

  var api = { create: createDriveSync, CLIENT_ID: DRIVE_CLIENT_ID, SCOPE: SCOPE };
  global.DriveSync = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
