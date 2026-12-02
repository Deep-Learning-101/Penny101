/* IndexedDB 薄封裝: 資料只存在使用者裝置的瀏覽器裡, 不上傳任何地方。 */
(function (global) {
  'use strict';
  var DB_NAME = 'penny101-pwa';
  var DB_VERSION = 1;
  var dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains('transactions')) db.createObjectStore('transactions', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('transfers')) db.createObjectStore('transfers', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbPromise;
  }

  function tx(storeNames, mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(storeNames, mode);
        var result;
        t.oncomplete = function () { resolve(result); };
        t.onerror = function () { reject(t.error); };
        t.onabort = function () { reject(t.error || new Error('交易中止')); };
        fn(t, function (v) { result = v; });
      });
    });
  }

  function getAll(store) {
    return tx([store], 'readonly', function (t, done) {
      var req = t.objectStore(store).getAll();
      req.onsuccess = function () { done(req.result); };
    });
  }

  function put(store, value) {
    return tx([store], 'readwrite', function (t) { t.objectStore(store).put(value); });
  }

  function putAll(store, values) {
    return tx([store], 'readwrite', function (t) {
      var os = t.objectStore(store);
      values.forEach(function (v) { os.put(v); });
    });
  }

  function remove(store, key) {
    return tx([store], 'readwrite', function (t) { t.objectStore(store).delete(key); });
  }

  function clearStore(store) {
    return tx([store], 'readwrite', function (t) { t.objectStore(store).clear(); });
  }

  function getMeta(key, fallback) {
    return tx(['meta'], 'readonly', function (t, done) {
      var req = t.objectStore('meta').get(key);
      req.onsuccess = function () { done(req.result ? req.result.value : fallback); };
    });
  }

  function setMeta(key, value) {
    return put('meta', { key: key, value: value });
  }

  /* 整批取代 (匯入與還原用) */
  function replaceAll(data, meta) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(['transactions', 'transfers', 'meta'], 'readwrite');
        t.oncomplete = resolve;
        t.onerror = function () { reject(t.error); };
        var txOs = t.objectStore('transactions');
        var trOs = t.objectStore('transfers');
        var metaOs = t.objectStore('meta');
        txOs.clear(); trOs.clear();
        data.transactions.forEach(function (x) { txOs.put(x); });
        data.transfers.forEach(function (x) { trOs.put(x); });
        Object.keys(meta).forEach(function (k) { metaOs.put({ key: k, value: meta[k] }); });
      });
    });
  }

  global.DB = {
    getAll: getAll, put: put, putAll: putAll, remove: remove,
    clearStore: clearStore, getMeta: getMeta, setMeta: setMeta, replaceAll: replaceAll
  };
})(window);
