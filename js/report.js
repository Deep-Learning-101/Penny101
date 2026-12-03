/* 報表彙總邏輯: 純函式, 只吃交易陣列與 Money 模組, 不碰 DOM 與全域狀態。
   app.js 傳入的 txs 應已先過 monthTxsIncluded (計入統計篩選) 與月份/類型篩選。
   Node 測試 (tools/test-reports.mjs) 直接 require 本檔驗證彙總結果。 */
(function (global) {
  'use strict';
  var M = global.Money || (typeof require !== 'undefined' ? require('./money.js') : null);

  function amt(t) { return M.parseDecimal(t.amount_twd); }

  /* 指定類型的總額 (BigInt 定點) */
  function sumByType(txs, type) {
    return txs.reduce(function (s, t) { return t.type === type ? s + amt(t) : s; }, 0n);
  }

  /* 主分類彙總 (含子分類明細), 依金額大到小排序。
     回傳 [{ name, total, subs: [{ name, total }] }], sub name 為 '' 代表未填子分類。 */
  function byCategory(txs) {
    var map = new Map();
    txs.forEach(function (t) {
      var cat = map.get(t.main_category);
      if (!cat) { cat = { name: t.main_category, total: 0n, subs: new Map() }; map.set(t.main_category, cat); }
      var a = amt(t);
      cat.total += a;
      var sub = t.sub_category || '';
      cat.subs.set(sub, (cat.subs.get(sub) || 0n) + a);
    });
    return Array.from(map.values()).map(function (c) {
      return {
        name: c.name, total: c.total,
        subs: Array.from(c.subs.entries()).map(function (e) { return { name: e[0], total: e[1] }; })
          .sort(function (a, b) { return a.total < b.total ? 1 : (a.total > b.total ? -1 : 0); })
      };
    }).sort(function (a, b) { return a.total < b.total ? 1 : (a.total > b.total ? -1 : 0); });
  }

  function daysInMonth(ym) {
    var p = ym.split('-');
    return new Date(Number(p[0]), Number(p[1]), 0).getDate();
  }

  /* 當月每日總額陣列 (index 0 = 1 日), txs 由呼叫端先篩月份與類型 */
  function dailySeries(txs, ym) {
    var days = daysInMonth(ym);
    var arr = [];
    for (var i = 0; i < days; i++) arr.push(0n);
    txs.forEach(function (t) {
      var d = Number(t.date.slice(8, 10));
      if (d >= 1 && d <= days) arr[d - 1] += amt(t);
    });
    return arr;
  }

  /* 多個月分的收支總額: months 為 ['YYYY-MM', ...], allTxs 為已篩計入統計的全部交易。
     回傳 [{ ym, inc, exp }] 順序同 months。 */
  function monthlyTotals(allTxs, months) {
    return months.map(function (ym) {
      var txs = allTxs.filter(function (t) { return t.date.slice(0, 7) === ym; });
      return { ym: ym, inc: sumByType(txs, 'income'), exp: sumByType(txs, 'expense') };
    });
  }

  /* 指定年份 12 個月的收支總額: 回傳 [{ ym, inc, exp }] (1 月到 12 月) */
  function monthlyTotalsOfYear(allTxs, year) {
    var months = [];
    for (var m = 1; m <= 12; m++) months.push(year + '-' + (m < 10 ? '0' : '') + m);
    return monthlyTotals(allTxs, months);
  }

  /* 資料裡出現過的年份 (新到舊) */
  function yearsOf(allTxs) {
    var set = {};
    allTxs.forEach(function (t) { set[t.date.slice(0, 4)] = true; });
    return Object.keys(set).sort().reverse();
  }

  /* 百分比 (一位小數的數字), total 為 0 時回 0, 不產生 NaN */
  function pctOf(part, total) {
    if (total === 0n) return 0;
    return Number(part * 10000n / total) / 100;
  }

  /* 長條數值標籤格式: >= 10000 顯示 x.x 萬 (概略值, 一位小數), 其餘用完整千分位顯示 */
  function formatShort(v) {
    var neg = v < 0n; var a = neg ? -v : v;
    var intPart = M.formatDecimal(a).split('.')[0];
    if (intPart.length >= 5) return (neg ? '-' : '') + (Number(intPart) / 10000).toFixed(1) + ' 萬';
    return (neg ? '-' : '') + M.formatDisplay(a);
  }

  var api = {
    sumByType: sumByType,
    byCategory: byCategory,
    daysInMonth: daysInMonth,
    dailySeries: dailySeries,
    monthlyTotals: monthlyTotals,
    monthlyTotalsOfYear: monthlyTotalsOfYear,
    yearsOf: yearsOf,
    pctOf: pctOf,
    formatShort: formatShort
  };
  global.ReportAgg = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
