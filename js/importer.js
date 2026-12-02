/* Legacy CSV 匯入邏輯, 與 Python 版 import_penny101.py 等價:
   - 轉帳以連續三列出現 (轉出=支出/分類空白, 轉入=收入/分類空白,
     手續費列=支出/金融保險/掛轉出帳戶), 列序不固定但一定連續成組。
   - 手續費 0 元丟棄, 大於 0 另記一筆 expense (transfer_fee_of)。
   - 主分類「異常轉帳資料」照一般收支匯入, 加 abnormal 旗標。
   - 金額取「小計」欄 (原檔已驗證 小計 = 金額 * 匯率)。 */
(function (global) {
  'use strict';
  var Money = global.Money || (typeof require !== 'undefined' ? require('./money.js') : null);
  var CsvUtil = global.CsvUtil || (typeof require !== 'undefined' ? require('./csv.js') : null);

  function baseRow(r) {
    return {
      date: r['日期'].replace(/\//g, '-'),
      main_category: r['主分類'],
      sub_category: r['子分類'],
      account: r['帳戶'],
      project: r['專案'],
      amount_twd: Money.formatDecimal(Money.parseDecimal(r['小計'])),
      currency_amount: Money.formatDecimal(Money.parseDecimal(r['金額'])),
      fx_rate: r['匯率'],
      address: r['地址'],
      invoice_no: r['發票號碼'],
      note: r['備註'],
      abnormal: r['主分類'] === '異常轉帳資料'
    };
  }

  function importLegacyRows(rows) {
    var transactions = [];
    var transfers = [];
    var feeKept = 0;
    var feeZero = 0;
    var i = 0;
    while (i < rows.length) {
      var r = rows[i];
      if (r['轉帳'] === '是') {
        var group = rows.slice(i, i + 3);
        if (group.length !== 3 || !group.every(function (g) { return g['轉帳'] === '是'; })) {
          throw new Error('轉帳三列群組不完整, 列 ' + i);
        }
        var outs = group.filter(function (g) { return g['主分類'] === '' && g['類別'] === '支出'; });
        var ins = group.filter(function (g) { return g['主分類'] === '' && g['類別'] === '收入'; });
        var fees = group.filter(function (g) { return g['主分類'] === '金融保險'; });
        if (outs.length !== 1 || ins.length !== 1 || fees.length !== 1) {
          throw new Error('轉帳三列結構異常, 列 ' + i);
        }
        var o = outs[0], inR = ins[0], fee = fees[0];
        if (!(o['日期'] === inR['日期'] && inR['日期'] === fee['日期'])) throw new Error('轉帳三列日期不一致, 列 ' + i);
        if (Money.parseDecimal(o['小計']) !== Money.parseDecimal(inR['小計'])) throw new Error('轉帳金額不一致, 列 ' + i);
        if (fee['帳戶'] !== o['帳戶']) throw new Error('手續費列帳戶不是轉出帳戶, 列 ' + i);
        var tid = 'T' + String(transfers.length + 1).padStart(4, '0');
        transfers.push({
          id: tid,
          date: o['日期'].replace(/\//g, '-'),
          from_account: o['帳戶'],
          to_account: inR['帳戶'],
          amount_twd: Money.formatDecimal(Money.parseDecimal(o['小計'])),
          project: o['專案'],
          note: o['備註'] || inR['備註']
        });
        if (Money.parseDecimal(fee['小計']) > 0n) {
          var fr = baseRow(fee);
          fr.id = 'F' + String(transfers.length).padStart(4, '0');
          fr.type = 'expense';
          fr.transfer_fee_of = tid;
          transactions.push(fr);
          feeKept++;
        } else {
          feeZero++;
        }
        i += 3;
      } else {
        var t = baseRow(r);
        t.id = 'R' + String(transactions.length + 1).padStart(5, '0');
        t.type = r['類別'] === '支出' ? 'expense' : 'income';
        transactions.push(t);
        i += 1;
      }
    }
    return {
      transactions: transactions,
      transfers: transfers,
      stats: { sourceRows: rows.length, feeKept: feeKept, feeZeroDropped: feeZero }
    };
  }

  function importLegacyCSV(text) {
    return importLegacyRows(CsvUtil.parseCSVText(text));
  }

  /* 由匯入結果推導分類/帳戶/專案清單 */
  function deriveMeta(data) {
    var catMap = new Map();
    var accounts = new Set();
    var projects = new Set();
    data.transactions.forEach(function (t) {
      if (!catMap.has(t.main_category)) catMap.set(t.main_category, new Set());
      if (t.sub_category) catMap.get(t.main_category).add(t.sub_category);
      if (t.account) accounts.add(t.account);
      if (t.project) projects.add(t.project);
    });
    data.transfers.forEach(function (t) {
      accounts.add(t.from_account); accounts.add(t.to_account);
      if (t.project) projects.add(t.project);
    });
    return {
      categories: Array.from(catMap.entries()).map(function (e) { return { name: e[0], subs: Array.from(e[1]) }; }),
      accounts: Array.from(accounts),
      projects: Array.from(projects)
    };
  }

  var LEGACY_HEADERS = ['日期', '類別', '主分類', '子分類', '帳戶', '專案', '金額', '匯率', '小計', '更新時間', '地址', '發票號碼', '轉帳', '備註'];

  /* 匯出成 Legacy 格式列 (轉帳還原成三列, 手續費列帶回實際手續費) */
  function exportLegacyRows(data) {
    var feeByTransfer = new Map();
    data.transactions.forEach(function (t) { if (t.transfer_fee_of) feeByTransfer.set(t.transfer_fee_of, t); });
    var rows = [];
    function txRow(t, isTransfer, feeOverride) {
      var row = {};
      row['日期'] = t.date.replace(/-/g, '/');
      row['類別'] = t.type === 'expense' ? '支出' : '收入';
      row['主分類'] = t.main_category || '';
      row['子分類'] = t.sub_category || '';
      row['帳戶'] = t.account;
      row['專案'] = t.project || '';
      row['金額'] = feeOverride !== undefined ? feeOverride : (t.currency_amount || t.amount_twd);
      row['匯率'] = feeOverride !== undefined ? '1.0' : (t.fx_rate || '1.0');
      row['小計'] = feeOverride !== undefined ? feeOverride : t.amount_twd;
      row['更新時間'] = t.date.replace(/-/g, '/');
      row['地址'] = t.address || '';
      row['發票號碼'] = t.invoice_no || '';
      row['轉帳'] = isTransfer ? '是' : '否';
      row['備註'] = t.note || '';
      return row;
    }
    data.transactions.forEach(function (t) {
      if (t.transfer_fee_of) return; // 手續費跟著轉帳一起匯出
      rows.push({ date: t.date, ord: 0, row: txRow(t, false) });
    });
    data.transfers.forEach(function (tr) {
      var fee = feeByTransfer.get(tr.id);
      var out = { date: tr.date, main_category: '', sub_category: '', account: tr.from_account, project: tr.project || '', amount_twd: tr.amount_twd, currency_amount: tr.amount_twd, fx_rate: '1.0', address: '', invoice_no: '', note: tr.note || '', type: 'expense' };
      var inT = { date: tr.date, main_category: '', sub_category: '', account: tr.to_account, project: tr.project || '', amount_twd: tr.amount_twd, currency_amount: tr.amount_twd, fx_rate: '1.0', address: '', invoice_no: '', note: tr.note || '', type: 'income' };
      rows.push({ date: tr.date, ord: 1, row: txRow(out, true) });
      rows.push({ date: tr.date, ord: 1, row: txRow(inT, true) });
      var feeAmt = fee ? fee.amount_twd : '0';
      var feeRowSrc = { date: tr.date, main_category: '金融保險', sub_category: fee ? fee.sub_category : '銀行手續', account: tr.from_account, project: tr.project || '', amount_twd: feeAmt, currency_amount: feeAmt, fx_rate: '1.0', address: '', invoice_no: '', note: fee ? (fee.note || '') : '', type: 'expense' };
      rows.push({ date: tr.date, ord: 1, row: txRow(feeRowSrc, true, feeAmt) });
    });
    rows.sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : a.ord - b.ord); });
    return rows.map(function (x) { return x.row; });
  }

  var api = {
    importLegacyRows: importLegacyRows,
    importLegacyCSV: importLegacyCSV,
    deriveMeta: deriveMeta,
    exportLegacyRows: exportLegacyRows,
    LEGACY_HEADERS: LEGACY_HEADERS
  };
  global.Importer = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
