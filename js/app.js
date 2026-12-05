/* 主程式: 快速記帳、月曆、報表、搜尋、帳戶、分類、預算、匯入匯出。
   資料全部存在 IndexedDB, 本程式不連任何伺服器。 */
(function () {
  'use strict';
  var M = window.Money;
  var state = {
    transactions: [],
    transfers: [],
    categories: [],   // [{name, subs:[]}]
    accounts: [],
    projects: [],
    budgets: {},      // { 'YYYY-MM': { total: '金額字串', categories: {主分類: '金額字串'} } }
    accountSettings: {}, // { 帳戶名: { initial_balance: '金額字串', include_in_totals: bool } }, 缺漏者用預設 (0, true)
    view: 'home',
    homeMonth: monthStr(new Date()),
    calMonth: monthStr(new Date()),
    calSelected: null,
    reportMonth: monthStr(new Date()),
    reportType: 'expense',   // 報表頁籤: 'expense' | 'income'
    reportPeriod: 'month',   // 報表期間: 'month' | 'year'
    reportYear: String(new Date().getFullYear()),
    reportExpanded: {},      // 報表分類清單展開中的主分類 { 名稱: true }
    reportSelectedSub: null, // 報表子分類明細: { main: 主分類, sub: 子分類 }
    budgetMonth: monthStr(new Date()),
    editing: null     // {kind:'tx'|'transfer', id}
  };

  // ---------- 日期工具 (一律本地日期, 不用 UTC 換算) ----------
  function pad(n) { return String(n).padStart(2, '0'); }
  function dateStr(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function monthStr(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1); }
  function todayStr() { return dateStr(new Date()); }
  function shiftMonth(ym, delta) {
    var p = ym.split('-'); var d = new Date(Number(p[0]), Number(p[1]) - 1 + delta, 1);
    return monthStr(d);
  }
  function esc(s) {
    return String(s === null || s === undefined ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function $(id) { return document.getElementById(id); }
  function amt(t) { return M.parseDecimal(t.amount_twd); }

  // ---------- 資料載入 ----------
  function loadAll() {
    return Promise.all([
      DB.getAll('transactions'), DB.getAll('transfers'),
      DB.getMeta('categories', null), DB.getMeta('accounts', null),
      DB.getMeta('projects', null), DB.getMeta('budgets', {}),
      DB.getMeta('accountSettings', {})
    ]).then(function (r) {
      state.transactions = r[0];
      state.transfers = r[1];
      state.budgets = r[5] || {};
      state.accountSettings = normalizeAccountSettings(r[6] || {});
      if (r[2]) { state.categories = r[2]; state.accounts = r[3] || []; state.projects = r[4] || []; }
      else if (state.transactions.length || state.transfers.length) {
        var meta = Importer.deriveMeta({ transactions: state.transactions, transfers: state.transfers });
        state.categories = meta.categories; state.accounts = meta.accounts; state.projects = meta.projects;
        return saveMeta();
      }
    });
  }
  function saveMeta() {
    return Promise.all([
      DB.setMeta('categories', state.categories),
      DB.setMeta('accounts', state.accounts),
      DB.setMeta('projects', state.projects),
      DB.setMeta('budgets', state.budgets),
      DB.setMeta('accountSettings', state.accountSettings)
    ]);
  }
  /* 帳戶設定正規化: 外部格式 (Python 產出 / 本 App 備份) 與內部格式相同,
     { 帳戶名: { initial_balance: '金額字串', include_in_totals: bool } }。
     缺漏欄位補預設: 初始餘額 0、計入統計。 */
  function normalizeAccountSettings(raw) {
    var out = {};
    if (!raw || typeof raw !== 'object') return out;
    Object.keys(raw).forEach(function (name) {
      var s = raw[name] || {};
      out[name] = {
        initial_balance: s.initial_balance === undefined || s.initial_balance === null ? '0' : String(s.initial_balance),
        include_in_totals: s.include_in_totals !== false
      };
    });
    return out;
  }
  function accountSetting(name) {
    return state.accountSettings[name] || { initial_balance: '0', include_in_totals: true };
  }
  function isIncluded(name) { return accountSetting(name).include_in_totals !== false; }
  function isEmpty() { return state.transactions.length === 0 && state.transfers.length === 0; }

  // ---------- 計算 ----------
  function monthTxs(ym) { return state.transactions.filter(function (t) { return t.date.slice(0, 7) === ym; }); }
  function sumBy(txs, type) {
    return txs.reduce(function (s, t) { return t.type === type ? s + amt(t) : s; }, 0n);
  }
  function accountBalance(name) {
    var bal = M.parseDecimal(accountSetting(name).initial_balance);
    state.transactions.forEach(function (t) { if (t.account === name) bal += t.type === 'income' ? amt(t) : -amt(t); });
    state.transfers.forEach(function (t) {
      if (t.from_account === name) bal -= amt(t);
      if (t.to_account === name) bal += amt(t);
    });
    return bal;
  }
  /* 只計入統計的帳戶的收支 (首頁、報表、預算實際數用) */
  function includedOnly(txs) { return txs.filter(function (t) { return isIncluded(t.account); }); }
  function monthTxsIncluded(ym) { return includedOnly(monthTxs(ym)); }
  function yearTxsIncluded(year) {
    return includedOnly(state.transactions.filter(function (t) { return t.date.slice(0, 4) === year; }));
  }
  /* 總資產: 只加總計入統計的帳戶餘額 (含初始餘額) */
  function totalAssets() {
    return state.accounts.reduce(function (s, a) { return isIncluded(a) ? s + accountBalance(a) : s; }, 0n);
  }
  function sortedDesc(list) {
    return list.slice().sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); });
  }

  // ---------- 共用渲染 ----------
  function txItemHtml(t) {
    var sign = t.type === 'income' ? '+' : '-';
    var cls = t.type === 'income' ? 'inc' : 'exp';
    var cat = esc(t.main_category) + (t.sub_category ? ' / ' + esc(t.sub_category) : '');
    var badges = '';
    if (t.abnormal) badges += ' <span class="badge">異常轉帳資料</span>';
    if (t.transfer_fee_of) badges += ' <span class="badge">轉帳手續費</span>';
    return '<button class="item" data-edit-tx="' + esc(t.id) + '">' +
      '<span class="item-main"><span class="item-cat">' + cat + badges + '</span>' +
      '<span class="item-sub">' + esc(t.date) + ' · ' + esc(t.account) + (t.note ? ' · ' + esc(t.note) : '') + '</span></span>' +
      '<span class="item-amt ' + cls + '">' + sign + M.formatDisplay(amt(t)) + '</span></button>';
  }
  function transferItemHtml(t) {
    return '<button class="item" data-edit-transfer="' + esc(t.id) + '">' +
      '<span class="item-main"><span class="item-cat">轉帳</span>' +
      '<span class="item-sub">' + esc(t.date) + ' · ' + esc(t.from_account) + ' → ' + esc(t.to_account) + (t.note ? ' · ' + esc(t.note) : '') + '</span></span>' +
      '<span class="item-amt">' + M.formatDisplay(amt(t)) + '</span></button>';
  }
  function bindItemClicks(root) {
    root.querySelectorAll('[data-edit-tx]').forEach(function (b) {
      b.addEventListener('click', function () { openTxModal(state.transactions.find(function (t) { return t.id === b.dataset.editTx; })); });
    });
    root.querySelectorAll('[data-edit-transfer]').forEach(function (b) {
      b.addEventListener('click', function () { openTransferModal(state.transfers.find(function (t) { return t.id === b.dataset.editTransfer; })); });
    });
  }
  function dayDetailHtml(date) {
    var txs = sortedDesc(state.transactions.filter(function (t) { return t.date === date; }));
    var trs = state.transfers.filter(function (t) { return t.date === date; });
    if (!txs.length && !trs.length) return '<p class="muted">' + esc(date) + ' 沒有紀錄</p>';
    return '<h3>' + esc(date) + '</h3>' + txs.map(txItemHtml).join('') + trs.map(transferItemHtml).join('');
  }

  // ---------- 首頁 ----------
  function renderHome() {
    var ym = state.homeMonth;
    $('home-month').value = ym;
    var txs = monthTxsIncluded(ym);
    var exp = sumBy(txs, 'expense'), inc = sumBy(txs, 'income');
    $('home-summary').innerHTML =
      '<div class="card"><span class="card-label">本月支出</span><span class="card-value exp">' + M.formatDisplay(exp) + '</span></div>' +
      '<div class="card"><span class="card-label">本月收入</span><span class="card-value inc">' + M.formatDisplay(inc) + '</span></div>' +
      '<div class="card"><span class="card-label">本月結餘</span><span class="card-value">' + M.formatDisplay(inc - exp) + '</span></div>' +
      '<div class="card"><span class="card-label">總資產</span><span class="card-value">' + M.formatDisplay(totalAssets()) + '</span></div>';
    $('home-budget').innerHTML = budgetProgressHtml(ym);
    var guideBtn = $('btn-goto-budget');
    if (guideBtn) guideBtn.addEventListener('click', function () { state.budgetMonth = ym; switchView('more'); });
    var list = sortedDesc(monthTxs(ym)).slice(0, 50);
    var trs = sortedDesc(state.transfers.filter(function (t) { return t.date.slice(0, 7) === ym; })).slice(0, 20);
    $('home-list').innerHTML = (list.length || trs.length)
      ? list.map(txItemHtml).join('') + trs.map(transferItemHtml).join('')
      : '<p class="muted">這個月還沒有紀錄</p>';
    bindItemClicks($('home-list'));
    $('empty-state').style.display = isEmpty() ? 'block' : 'none';
  }
  function budgetBarHtml(label, spent, limitStr) {
    var limit = M.parseDecimal(limitStr);
    var pct = limit > 0n ? Number(spent * 10000n / limit) / 100 : 0;
    var over = spent > limit;
    return '<div class="budget-head"><span>' + esc(label) + '</span>' +
      '<span>已花 ' + M.formatDisplay(spent) + ' / 預算 ' + M.formatDisplay(limit) +
      (over ? ' (超支 ' + M.formatDisplay(spent - limit) + ')' : '，剩 ' + M.formatDisplay(limit - spent)) + '</span></div>' +
      '<div class="bar"><div class="bar-fill' + (over ? ' over' : '') + '" style="width:' + Math.min(100, pct) + '%"></div></div>';
  }
  /* 首頁本月預算比較: 總預算 + 有設預算的主分類, 實際支出只計入統計的帳戶 */
  function budgetProgressHtml(ym) {
    var b = state.budgets[ym] || { total: '', categories: {} };
    var catBudgets = Object.keys(b.categories || {}).filter(function (k) { return b.categories[k] !== '' && b.categories[k] !== null && b.categories[k] !== undefined; });
    if (!b.total && !catBudgets.length) {
      return '<div class="budget-box"><div class="budget-head"><span>本月預算</span><span class="muted">尚未設定預算</span></div>' +
        '<p class="muted small">設定每月總預算或分類預算後，這裡會顯示預算與實際支出的比較。</p>' +
        '<button id="btn-goto-budget" class="ghost">前往設定預算</button></div>';
    }
    var txs = monthTxsIncluded(ym);
    var html = '<div class="budget-box"><h3 class="budget-title">本月預算比較</h3>';
    if (b.total) html += budgetBarHtml('總預算', sumBy(txs, 'expense'), b.total);
    catBudgets.sort().forEach(function (cat) {
      var spent = txs.reduce(function (s, t) { return (t.type === 'expense' && t.main_category === cat) ? s + amt(t) : s; }, 0n);
      html += '<div class="budget-cat">' + budgetBarHtml(cat, spent, b.categories[cat]) + '</div>';
    });
    return html + '</div>';
  }

  // ---------- 月曆 ----------
  function renderCalendar() {
    var ym = state.calMonth;
    $('cal-month').value = ym;
    var p = ym.split('-'); var year = Number(p[0]), mon = Number(p[1]) - 1;
    var first = new Date(year, mon, 1);
    var startDay = first.getDay();
    var days = new Date(year, mon + 1, 0).getDate();
    var byDay = {};
    state.transactions.forEach(function (t) {
      if (t.date.slice(0, 7) !== ym) return;
      var d = t.date; byDay[d] = byDay[d] || { exp: 0n, inc: 0n };
      byDay[d][t.type === 'income' ? 'inc' : 'exp'] += amt(t);
    });
    var cells = '';
    ['日', '一', '二', '三', '四', '五', '六'].forEach(function (w) { cells += '<div class="cal-head">' + w + '</div>'; });
    for (var i = 0; i < startDay; i++) cells += '<div class="cal-cell empty"></div>';
    for (var d = 1; d <= days; d++) {
      var ds = ym + '-' + pad(d);
      var s = byDay[ds];
      cells += '<button class="cal-cell' + (ds === state.calSelected ? ' selected' : '') + '" data-day="' + ds + '">' +
        '<span class="cal-day">' + d + '</span>' +
        (s ? '<span class="cal-exp">' + M.formatDisplay(s.exp) + '</span><span class="cal-inc">' + M.formatDisplay(s.inc) + '</span>' : '') +
        '</button>';
    }
    $('cal-grid').innerHTML = cells;
    $('cal-grid').querySelectorAll('[data-day]').forEach(function (b) {
      b.addEventListener('click', function () {
        state.calSelected = b.dataset.day;
        renderCalendar();
      });
    });
    $('cal-detail').innerHTML = state.calSelected && state.calSelected.slice(0, 7) === ym ? dayDetailHtml(state.calSelected) : '<p class="muted">點任一天看當日明細</p>';
    bindItemClicks($('cal-detail'));
  }

  // ---------- 報表 ----------
  var RA = window.ReportAgg;
  var WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
  function weekdayOf(ds) {
    var p = ds.split('-');
    return WEEKDAYS[new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2])).getDay()];
  }
  /* 長條數值標籤格式 (邏輯在 report.js, 有 Node 測試覆蓋) */
  function fmtShort(v) { return RA.formatShort(v); }
  function renderReports() {
    var ym = state.reportMonth;
    $('report-month').value = ym;
    var type = state.reportType;
    var isYear = state.reportPeriod === 'year';
    $('report-tab-expense').classList.toggle('active', type === 'expense');
    $('report-tab-income').classList.toggle('active', type === 'income');
    $('report-period-month').classList.toggle('active', !isYear);
    $('report-period-year').classList.toggle('active', isYear);
    $('report-month').style.display = isYear ? 'none' : '';
    var yearSel = $('report-year');
    yearSel.style.display = isYear ? '' : 'none';
    if (isYear) {
      var years = RA.yearsOf(state.transactions);
      var curYear = String(new Date().getFullYear());
      if (years.indexOf(curYear) < 0) years.unshift(curYear);
      var yearsKey = years.join(',');
      if (yearSel.dataset.years !== yearsKey) {
        yearSel.innerHTML = years.map(function (y) { return '<option value="' + y + '">' + y + ' 年</option>'; }).join('');
        yearSel.dataset.years = yearsKey;
      }
      if (years.indexOf(state.reportYear) < 0) state.reportYear = years[0];
      yearSel.value = state.reportYear;
    }
    $('report-cat-title').textContent = (isYear ? state.reportYear + ' 年' : '當月') + (type === 'expense' ? '支出' : '收入') + '分類占比';
    $('report-daily-title').textContent = isYear ? '每月趨勢' : '每日趨勢';
    var txs = (isYear ? yearTxsIncluded(state.reportYear) : monthTxsIncluded(ym))
      .filter(function (t) { return t.type === type; });
    var entries = RA.byCategory(txs);
    var total = entries.reduce(function (s, e) { return s + e.total; }, 0n);
    $('report-pie').innerHTML = donutSvg(entries, total, type);
    $('report-legend').innerHTML = legendHtml(entries, total, type);
    [$('report-legend'), $('report-pie')].forEach(function (root) {
      if (!root) return;
      root.querySelectorAll('[data-cat-toggle]').forEach(function (row) {
        row.addEventListener('click', function () {
          var name = row.dataset.catToggle;
          if (state.reportExpanded[name]) {
            delete state.reportExpanded[name];
            if (state.reportSelectedSub && state.reportSelectedSub.main === name) state.reportSelectedSub = null;
          } else state.reportExpanded[name] = true;
          renderReports();
        });
      });
    });
    $('report-legend').querySelectorAll('[data-sub-select]').forEach(function (row) {
      row.addEventListener('click', function () {
        var main = row.dataset.main;
        var sub = row.dataset.sub || '';
        if (state.reportSelectedSub && state.reportSelectedSub.main === main && state.reportSelectedSub.sub === sub) {
          state.reportSelectedSub = null;
        } else {
          state.reportExpanded[main] = true;
          state.reportSelectedSub = { main: main, sub: sub };
        }
        renderReports();
      });
    });
    $('report-sub-detail').innerHTML = reportSubDetailHtml(txs);
    bindItemClicks($('report-sub-detail'));
    if (isYear) {
      $('report-daily').innerHTML = yearMonthlySvg(state.reportYear, type);
      $('report-days').innerHTML = yearMonthsListHtml(state.reportYear, type, total);
    } else {
      $('report-daily').innerHTML = dailySvg(ym, txs, type);
      $('report-days').innerHTML = dailyListHtml(ym, txs, type, total);
    }
    $('report-trend').innerHTML = trendSvg();
  }
  function legendHtml(entries, total, type) {
    if (!entries.length) return '<p class="muted">' + (state.reportPeriod === 'year' ? '這一年沒有' : '這個月沒有') + (type === 'expense' ? '支出' : '收入') + '</p>';
    return entries.map(function (e, i) {
      var pct = RA.pctOf(e.total, total).toFixed(1);
      var open = !!state.reportExpanded[e.name];
      var html = '<button type="button" class="legend-row clickable" data-cat-toggle="' + esc(e.name) +
        '" aria-expanded="' + (open ? 'true' : 'false') + '" title="點按展開或收合子分類">' +
        '<span class="dot" style="background:' + COLORS[i % COLORS.length] + '"></span>' +
        '<span class="legend-name">' + esc(e.name) +
        ' <span class="legend-caret">' + (open ? '▾' : '▸') + '</span></span>' +
        '<span>' + M.formatDisplay(e.total) + ' (' + pct + '%)</span></button>';
      if (open) {
        html += '<div class="legend-subs">' + e.subs.map(function (s) {
          var spct = RA.pctOf(s.total, e.total).toFixed(1);
          var selected = state.reportSelectedSub && state.reportSelectedSub.main === e.name && state.reportSelectedSub.sub === s.name;
          return '<button type="button" class="legend-sub-row' + (selected ? ' selected' : '') + '" data-sub-select' +
            ' data-main="' + esc(e.name) + '" data-sub="' + esc(s.name) + '" title="點按看這個子分類的逐筆明細">' +
            '<span class="legend-name">' + esc(s.name || '未填子分類') + '</span>' +
            '<span>' + M.formatDisplay(s.total) + ' (' + spct + '%)</span></button>';
        }).join('') + '</div>';
      }
      return html;
    }).join('');
  }
  /* 子分類逐筆明細: 點子分類後列出所選期間、該類型、該主/子分類的每一筆, 可直接點開編輯。
     年檢視時單一子分類可能有數百筆, 最多列最近 200 筆並註明總筆數。 */
  var SUB_DETAIL_LIMIT = 200;
  function reportSubDetailHtml(txs) {
    var sel = state.reportSelectedSub;
    if (!sel) {
      return '<p class="muted small">點主分類可展開子分類；再點子分類，這裡會列出該子分類在所選期間的每一筆紀錄。</p>';
    }
    var rows = sortedDesc(txs.filter(function (t) {
      return t.main_category === sel.main && (t.sub_category || '') === sel.sub;
    }));
    var subTotal = rows.reduce(function (s, t) { return s + amt(t); }, 0n);
    var cls = state.reportType === 'income' ? 'inc' : 'exp';
    var sign = state.reportType === 'income' ? '+' : '-';
    var shown = rows.slice(0, SUB_DETAIL_LIMIT);
    return '<div class="row-line"><strong>' + esc(sel.main) + ' / ' + esc(sel.sub || '未填子分類') + '</strong>' +
      '<strong class="' + cls + '">' + sign + M.formatDisplay(subTotal) + ' · ' + rows.length + ' 筆</strong></div>' +
      (rows.length ? shown.map(txItemHtml).join('') : '<p class="muted">這個子分類在所選期間沒有紀錄</p>') +
      (rows.length > SUB_DETAIL_LIMIT ? '<p class="muted small">共 ' + rows.length + ' 筆，僅顯示最近 ' + SUB_DETAIL_LIMIT + ' 筆；要看全部請切回月檢視逐月看。</p>' : '');
  }
  /* 當月每日長條圖 (SVG): 非零日子畫長條, 前 5 大與達最大值一半者標金額 */
  function dailySvg(ym, txs, type) {
    var series = RA.dailySeries(txs, ym);
    var max = 0n;
    series.forEach(function (v) { if (v > max) max = v; });
    if (max === 0n) return '<p class="muted">這個月沒有' + (type === 'expense' ? '支出' : '收入') + '紀錄</p>';
    var W = 640, top = 22, chartH = 110, axisY = top + chartH, H = axisY + 16;
    var slot = W / series.length, barW = Math.max(6, slot * 0.58);
    var color = type === 'expense' ? '#c62828' : '#2e7d32';
    var ranked = series.map(function (v, i) { return { d: i, v: v }; })
      .filter(function (x) { return x.v > 0n; })
      .sort(function (a, b) { return a.v < b.v ? 1 : -1; });
    var labelDays = {};
    ranked.slice(0, 5).forEach(function (x) { labelDays[x.d] = true; });
    ranked.forEach(function (x) { if (x.v * 2n >= max) labelDays[x.d] = true; });
    var parts = '';
    series.forEach(function (v, i) {
      var x = i * slot + slot / 2;
      var ds = ym + '-' + pad(i + 1);
      if (v > 0n) {
        var h = Number(v * 10000n / max) / 10000 * chartH;
        parts += '<rect x="' + (x - barW / 2).toFixed(1) + '" y="' + (axisY - h).toFixed(1) +
          '" width="' + barW.toFixed(1) + '" height="' + Math.max(1, h).toFixed(1) + '" fill="' + color + '">' +
          '<title>' + esc(ds + ' (星期' + weekdayOf(ds) + ') ' + (type === 'expense' ? '支出 ' : '收入 ') + M.formatDisplay(v)) + '</title></rect>';
        if (labelDays[i]) {
          parts += '<text x="' + x.toFixed(1) + '" y="' + (axisY - h - 4).toFixed(1) + '" text-anchor="middle" class="svg-label">' + fmtShort(v) + '</text>';
        }
      }
      parts += '<text x="' + x.toFixed(1) + '" y="' + (axisY + 12) + '" text-anchor="middle" class="svg-axis">' + (i + 1) + '</text>';
    });
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="chart-svg" role="img">' +
      '<line x1="0" y1="' + axisY + '" x2="' + W + '" y2="' + axisY + '" stroke="#e0e0e0"></line>' + parts + '</svg>';
  }
  /* 整月逐日清單 (日期大到小): 0 元的日子也列, 灰字, 方便看出哪天沒記帳 */
  function dailyListHtml(ym, txs, type, total) {
    var series = RA.dailySeries(txs, ym);
    var cls = type === 'expense' ? 'exp' : 'inc';
    var sign = type === 'expense' ? '-' : '';
    var html = '<div class="row-line"><strong>全月' + (type === 'expense' ? '總支出' : '總收入') + '</strong>' +
      '<strong class="' + cls + '">' + sign + M.formatDisplay(total) + '</strong></div>';
    for (var d = series.length; d >= 1; d--) {
      var ds = ym + '-' + pad(d);
      var v = series[d - 1];
      var amtHtml = v === 0n ? '<span class="muted">0</span>'
        : '<span class="' + cls + '">' + sign + M.formatDisplay(v) + '</span>';
      html += '<div class="row-line"><span>' + ds + ' 星期' + weekdayOf(ds) + '</span>' + amtHtml + '</div>';
    }
    return html;
  }
  var COLORS = ['#2e7d32', '#1565c0', '#ef6c00', '#6a1b9a', '#c62828', '#00838f', '#558b2f', '#4527a0', '#ad1457', '#37474f', '#827717', '#0277bd'];
  function donutSvg(entries, total, type) {
    if (!entries.length || total === 0n) return '<p class="muted">沒有資料</p>';
    var cx = 100, cy = 100, r = 80, inner = 48;
    var acc = 0n; var paths = ''; var labels = '';
    entries.forEach(function (e, i) {
      var start = Number(acc) / Number(total) * Math.PI * 2 - Math.PI / 2;
      acc += e.total;
      var end = Number(acc) / Number(total) * Math.PI * 2 - Math.PI / 2;
      if (entries.length === 1) end = start + Math.PI * 2 - 0.001;
      var large = (end - start) > Math.PI ? 1 : 0;
      var x1 = cx + r * Math.cos(start), y1 = cy + r * Math.sin(start);
      var x2 = cx + r * Math.cos(end), y2 = cy + r * Math.sin(end);
      var x3 = cx + inner * Math.cos(end), y3 = cy + inner * Math.sin(end);
      var x4 = cx + inner * Math.cos(start), y4 = cy + inner * Math.sin(start);
      paths += '<path d="M' + x1 + ' ' + y1 + ' A' + r + ' ' + r + ' 0 ' + large + ' 1 ' + x2 + ' ' + y2 +
        ' L' + x3 + ' ' + y3 + ' A' + inner + ' ' + inner + ' 0 ' + large + ' 0 ' + x4 + ' ' + y4 + ' Z" fill="' + COLORS[i % COLORS.length] +
        '" data-cat-toggle="' + esc(e.name) + '" style="cursor:pointer"><title>' + esc(e.name + ' ' + M.formatDisplay(e.total)) + '</title></path>';
      var pct = RA.pctOf(e.total, total);
      if (pct >= 3) {
        var mid = (start + end) / 2;
        var lr = (r + inner) / 2;
        labels += '<text x="' + (cx + lr * Math.cos(mid)).toFixed(1) + '" y="' + (cy + lr * Math.sin(mid) + 3.5).toFixed(1) +
          '" text-anchor="middle" class="donut-pct">' + pct.toFixed(1) + '%</text>';
      }
    });
    return '<svg viewBox="0 0 200 200" class="donut" role="img">' + paths + labels +
      '<text x="100" y="96" text-anchor="middle" class="donut-label">' + (type === 'income' ? '總收入' : '總支出') + '</text>' +
      '<text x="100" y="116" text-anchor="middle" class="donut-value">' + M.formatDisplay(total) + '</text></svg>';
  }
  /* 近 12 個月收支趨勢 (SVG): 每根長條上方標金額, 長條內含 title 完整金額 */
  /* 年檢視: 該年 12 個月長條 (只畫所選類型), 每柱標金額 */
  function yearMonthlySvg(year, type) {
    var included = state.transactions.filter(function (t) { return isIncluded(t.account); });
    var data = RA.monthlyTotalsOfYear(included, year);
    var key = type === 'income' ? 'inc' : 'exp';
    var max = 0n;
    data.forEach(function (d) { if (d[key] > max) max = d[key]; });
    if (max === 0n) return '<p class="muted">' + year + ' 年沒有' + (type === 'expense' ? '支出' : '收入') + '紀錄</p>';
    var W = 640, top = 26, chartH = 120, axisY = top + chartH, H = axisY + 16;
    var slot = W / 12, barW = Math.max(10, slot * 0.55);
    var color = type === 'expense' ? '#c62828' : '#2e7d32';
    var parts = '';
    data.forEach(function (d, i) {
      var v = d[key];
      var x = i * slot + (slot - barW) / 2;
      if (v > 0n) {
        var h = Number(v * 10000n / max) / 10000 * chartH;
        parts += '<rect x="' + x.toFixed(1) + '" y="' + (axisY - h).toFixed(1) + '" width="' + barW.toFixed(1) +
          '" height="' + Math.max(1, h).toFixed(1) + '" fill="' + color + '"><title>' + esc(d.ym + ' ' + M.formatDisplay(v)) + '</title></rect>' +
          '<text x="' + (i * slot + slot / 2).toFixed(1) + '" y="' + (axisY - h - 4).toFixed(1) + '" text-anchor="middle" class="svg-label">' + esc(fmtShort(v)) + '</text>';
      }
      parts += '<text x="' + (i * slot + slot / 2).toFixed(1) + '" y="' + (axisY + 13) + '" text-anchor="middle" class="svg-axis">' + (i + 1) + '月</text>';
    });
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="chart" role="img" aria-label="' + year + ' 年每月' + (type === 'expense' ? '支出' : '收入') + '">' + parts + '</svg>';
  }
  /* 年檢視: 逐月清單 (12 個月全列, 含 0 的月份) */
  function yearMonthsListHtml(year, type, yearTotal) {
    var included = state.transactions.filter(function (t) { return isIncluded(t.account); });
    var data = RA.monthlyTotalsOfYear(included, year);
    var key = type === 'income' ? 'inc' : 'exp';
    var cls = type === 'income' ? 'inc' : 'exp';
    var sign = type === 'income' ? '+' : '-';
    return data.map(function (d) {
      var v = d[key];
      var pct = RA.pctOf(v, yearTotal).toFixed(1);
      return '<div class="row-line"><span>' + d.ym.slice(5) + ' 月</span>' +
        (v === 0n ? '<span class="muted">$0</span>' :
          '<span class="' + cls + '">' + sign + M.formatDisplay(v) + ' (' + pct + '%)</span>') + '</div>';
    }).join('');
  }
  function trendSvg() {
    var months = [];
    for (var i = 11; i >= 0; i--) months.push(shiftMonth(monthStr(new Date()), -i));
    var included = state.transactions.filter(function (t) { return isIncluded(t.account); });
    var data = RA.monthlyTotals(included, months);
    var max = 0n;
    data.forEach(function (d) { if (d.inc > max) max = d.inc; if (d.exp > max) max = d.exp; });
    if (max === 0n) return '<p class="muted">近 12 個月沒有資料</p>';
    var W = 640, top = 40, chartH = 160, axisY = top + chartH, H = axisY + 18;
    var slot = W / 12, barW = 15;
    var parts = '<text x="0" y="14" class="svg-legend-inc">■ 收入</text>' +
      '<text x="54" y="14" class="svg-legend-exp">■ 支出</text>';
    data.forEach(function (d, i) {
      var gx = i * slot + slot / 2;
      var ih = Number(d.inc * 10000n / max) / 10000 * chartH;
      var eh = Number(d.exp * 10000n / max) / 10000 * chartH;
      if (d.inc > 0n) {
        parts += '<rect x="' + (gx - barW - 2).toFixed(1) + '" y="' + (axisY - ih).toFixed(1) + '" width="' + barW +
          '" height="' + Math.max(1, ih).toFixed(1) + '" fill="#2e7d32"><title>' + esc(d.ym + ' 收入 ' + M.formatDisplay(d.inc)) + '</title></rect>';
      }
      if (d.exp > 0n) {
        parts += '<rect x="' + (gx + 2).toFixed(1) + '" y="' + (axisY - eh).toFixed(1) + '" width="' + barW +
          '" height="' + Math.max(1, eh).toFixed(1) + '" fill="#c62828"><title>' + esc(d.ym + ' 支出 ' + M.formatDisplay(d.exp)) + '</title></rect>';
      }
      var iy = axisY - ih - 4, ey = axisY - eh - 4;
      if (d.inc > 0n && d.exp > 0n && Math.abs(iy - ey) < 12) {
        if (ih <= eh) iy = ey - 12; else ey = iy - 12;
      }
      if (d.inc > 0n) parts += '<text x="' + (gx - 2 - barW / 2).toFixed(1) + '" y="' + iy.toFixed(1) + '" text-anchor="middle" class="svg-label">' + fmtShort(d.inc) + '</text>';
      if (d.exp > 0n) parts += '<text x="' + (gx + 2 + barW / 2).toFixed(1) + '" y="' + ey.toFixed(1) + '" text-anchor="middle" class="svg-label">' + fmtShort(d.exp) + '</text>';
      parts += '<text x="' + gx.toFixed(1) + '" y="' + (axisY + 13) + '" text-anchor="middle" class="svg-axis">' + d.ym.slice(5) + '</text>';
    });
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="chart-svg" role="img">' +
      '<line x1="0" y1="' + axisY + '" x2="' + W + '" y2="' + axisY + '" stroke="#e0e0e0"></line>' + parts + '</svg>';
  }

  // ---------- 搜尋 ----------
  function renderSearch() {
    var kw = $('search-kw').value.trim();
    var from = $('search-from').value, to = $('search-to').value;
    var type = $('search-type').value, cat = $('search-cat').value, acc = $('search-account').value;
    var results = state.transactions.filter(function (t) {
      if (from && t.date < from) return false;
      if (to && t.date > to) return false;
      if (type && t.type !== type) return false;
      if (cat && t.main_category !== cat) return false;
      if (acc && t.account !== acc) return false;
      if (kw) {
        var hay = (t.note || '') + ' ' + t.main_category + ' ' + (t.sub_category || '') + ' ' + t.account + ' ' + (t.project || '');
        if (hay.indexOf(kw) === -1) return false;
      }
      return true;
    });
    var exp = sumBy(results, 'expense'), inc = sumBy(results, 'income');
    $('search-count').textContent = '共 ' + results.length + ' 筆，支出 ' + M.formatDisplay(exp) + '，收入 ' + M.formatDisplay(inc);
    $('search-list').innerHTML = sortedDesc(results).slice(0, 200).map(txItemHtml).join('') || '<p class="muted">沒有符合的紀錄</p>';
    bindItemClicks($('search-list'));
  }
  function fillFilterSelects() {
    $('search-cat').innerHTML = '<option value="">全部分類</option>' + state.categories.map(function (c) { return '<option>' + esc(c.name) + '</option>'; }).join('');
    $('search-account').innerHTML = '<option value="">全部帳戶</option>' + state.accounts.map(function (a) { return '<option>' + esc(a) + '</option>'; }).join('');
  }

  // ---------- 更多: 帳戶 / 分類 / 預算 / 資料 ----------
  function renderMore() {
    var rows = state.accounts.map(function (a) {
      var bal = accountBalance(a);
      var badge = isIncluded(a) ? '' : ' <span class="badge">不計入統計</span>';
      return '<div class="row-line"><span>' + esc(a) + badge + '</span>' +
        '<span><span class="' + (bal < 0n ? 'exp' : '') + '">' + M.formatDisplay(bal) + '</span> ' +
        '<button class="mini" data-acct-setting="' + esc(a) + '">設定</button></span></div>';
    });
    if (state.accounts.length) {
      rows.push('<div class="row-line"><strong>總資產 (僅計入統計的帳戶)</strong><strong>' + M.formatDisplay(totalAssets()) + '</strong></div>');
    }
    $('account-list').innerHTML = rows.join('') || '<p class="muted">尚無帳戶</p>';
    $('account-list').querySelectorAll('[data-acct-setting]').forEach(function (b) {
      b.addEventListener('click', function () { openAccountModal(b.dataset.acctSetting); });
    });
    $('category-list').innerHTML = state.categories.map(function (c) {
      return '<div class="cat-block"><div class="row-line"><strong>' + esc(c.name) + '</strong>' +
        '<span><button class="mini" data-rename-cat="' + esc(c.name) + '">改名</button> ' +
        '<button class="mini" data-add-sub="' + esc(c.name) + '">加子分類</button></span></div>' +
        '<div class="muted small">' + c.subs.map(esc).join('、') + '</div></div>';
    }).join('');
    $('category-list').querySelectorAll('[data-rename-cat]').forEach(function (b) {
      b.addEventListener('click', function () { renameCategory(b.dataset.renameCat); });
    });
    $('category-list').querySelectorAll('[data-add-sub]').forEach(function (b) {
      b.addEventListener('click', function () { addSubCategory(b.dataset.addSub); });
    });
    renderBudgetEditor();
  }
  function renameCategory(oldName) {
    var name = prompt('主分類「' + oldName + '」改名為', oldName);
    if (!name || name === oldName) return;
    name = name.trim(); if (!name) return;
    if (state.categories.some(function (c) { return c.name === name; })) { alert('已有同名分類'); return; }
    state.categories.forEach(function (c) { if (c.name === oldName) c.name = name; });
    var changed = [];
    state.transactions.forEach(function (t) { if (t.main_category === oldName) { t.main_category = name; changed.push(t); } });
    DB.putAll('transactions', changed).then(saveMeta).then(function () { renderAll(); dataChanged(); });
  }
  // ---------- 帳戶設定 (初始餘額 / 是否計入統計) ----------
  var editingAccount = null;
  function openAccountModal(name) {
    editingAccount = name;
    var s = accountSetting(name);
    $('a-name').textContent = name;
    $('a-initial').value = s.initial_balance === '0' ? '' : s.initial_balance;
    $('a-include').checked = s.include_in_totals !== false;
    $('account-modal').style.display = 'flex';
  }
  function closeAccountModal() { $('account-modal').style.display = 'none'; editingAccount = null; }
  function saveAccountSettings() {
    if (!editingAccount) return;
    var raw = $('a-initial').value.trim();
    var initial = '0';
    if (raw !== '') {
      initial = M.formatDecimal(M.parseDecimal(raw));
    }
    state.accountSettings[editingAccount] = {
      initial_balance: initial,
      include_in_totals: $('a-include').checked
    };
    DB.setMeta('accountSettings', state.accountSettings).then(function () { closeAccountModal(); renderAll(); dataChanged(); });
  }
  function addSubCategory(main) {
    var name = prompt('在「' + main + '」底下新增子分類');
    if (!name) return; name = name.trim(); if (!name) return;
    state.categories.forEach(function (c) { if (c.name === main && c.subs.indexOf(name) === -1) c.subs.push(name); });
    saveMeta().then(function () { renderMore(); dataChanged(); });
  }
  function renderBudgetEditor() {
    var ym = state.budgetMonth;
    $('budget-month').value = ym;
    var b = state.budgets[ym] || { total: '', categories: {} };
    $('budget-total').value = b.total || '';
    var txs = monthTxsIncluded(ym);
    $('budget-cats').innerHTML = state.categories.map(function (c) {
      var spent = txs.reduce(function (s, t) { return (t.type === 'expense' && t.main_category === c.name) ? s + amt(t) : s; }, 0n);
      var limit = (b.categories || {})[c.name] || '';
      var html = '<div class="budget-row"><label>' + esc(c.name) + '</label>' +
        '<input type="number" min="0" step="1" data-budget-cat="' + esc(c.name) + '" value="' + esc(limit) + '" placeholder="未設定">' +
        '<span class="small muted">已用 ' + M.formatDisplay(spent) + '</span></div>';
      if (limit) {
        var lv = M.parseDecimal(limit);
        var pct = lv > 0n ? Math.min(100, Number(spent * 10000n / lv) / 100) : 0;
        html += '<div class="bar"><div class="bar-fill' + (spent > lv ? ' over' : '') + '" style="width:' + pct + '%"></div></div>';
      }
      return html;
    }).join('');
  }
  function saveBudgets() {
    var ym = state.budgetMonth;
    var cats = {};
    document.querySelectorAll('[data-budget-cat]').forEach(function (inp) {
      if (inp.value !== '') cats[inp.dataset.budgetCat] = String(inp.value);
    });
    state.budgets[ym] = { total: $('budget-total').value ? String($('budget-total').value) : '', categories: cats };
    DB.setMeta('budgets', state.budgets).then(function () { alert('預算已儲存'); renderAll(); dataChanged(); });
  }

  // ---------- 記帳表單 (modal) ----------
  function fillFormSelects() {
    $('f-main').innerHTML = state.categories.map(function (c) { return '<option>' + esc(c.name) + '</option>'; }).join('');
    $('f-account').innerHTML = state.accounts.map(function (a) { return '<option>' + esc(a) + '</option>'; }).join('');
    $('t-from').innerHTML = $('f-account').innerHTML;
    $('t-to').innerHTML = $('f-account').innerHTML;
    $('project-list').innerHTML = state.projects.map(function (p) { return '<option value="' + esc(p) + '">'; }).join('');
    updateSubList();
  }
  function updateSubList() {
    var main = $('f-main').value;
    var cat = state.categories.find(function (c) { return c.name === main; });
    $('sub-list').innerHTML = (cat ? cat.subs : []).map(function (s) { return '<option value="' + esc(s) + '">'; }).join('');
  }
  function switchFormTab(kind) {
    $('tab-tx').classList.toggle('active', kind === 'tx');
    $('tab-transfer').classList.toggle('active', kind === 'transfer');
    $('form-tx').style.display = kind === 'tx' ? 'block' : 'none';
    $('form-transfer').style.display = kind === 'transfer' ? 'block' : 'none';
  }
  function openTxModal(t) {
    fillFormSelects();
    state.editing = t ? { kind: 'tx', id: t.id } : null;
    $('modal-title').textContent = t ? '編輯紀錄' : '快速記帳';
    $('f-type').value = t ? t.type : 'expense';
    $('f-amount').value = t ? t.amount_twd : '';
    $('f-date').value = t ? t.date : todayStr();
    if (t && state.categories.some(function (c) { return c.name === t.main_category; })) $('f-main').value = t.main_category;
    updateSubList();
    $('f-sub').value = t ? (t.sub_category || '') : '';
    if (t) $('f-account').value = t.account;
    $('f-project').value = t ? (t.project || '') : (state.projects.indexOf('每月開銷') >= 0 ? '每月開銷' : '');
    $('f-note').value = t ? (t.note || '') : '';
    $('f-delete').style.display = t ? 'inline-block' : 'none';
    switchFormTab('tx');
    $('record-modal').style.display = 'flex';
    setTimeout(function () { $('f-amount').focus(); }, 50);
  }
  function openTransferModal(t) {
    fillFormSelects();
    state.editing = t ? { kind: 'transfer', id: t.id } : null;
    $('modal-title').textContent = t ? '編輯轉帳' : '新增轉帳';
    $('t-amount').value = t ? t.amount_twd : '';
    $('t-date').value = t ? t.date : todayStr();
    if (t) { $('t-from').value = t.from_account; $('t-to').value = t.to_account; }
    $('t-note').value = t ? (t.note || '') : '';
    $('f-delete').style.display = t ? 'inline-block' : 'none';
    switchFormTab('transfer');
    $('record-modal').style.display = 'flex';
  }
  function closeModal() { $('record-modal').style.display = 'none'; state.editing = null; }
  function newId(prefix) { return prefix + Date.now().toString(36) + Math.floor(Math.random() * 1e6).toString(36); }
  function ensureCategory(main, sub) {
    var cat = state.categories.find(function (c) { return c.name === main; });
    if (!cat) { cat = { name: main, subs: [] }; state.categories.push(cat); }
    if (sub && cat.subs.indexOf(sub) === -1) cat.subs.push(sub);
  }
  function ensureListValue(list, v) { if (v && list.indexOf(v) === -1) list.push(v); }
  function saveTx() {
    var amount = M.parseDecimal($('f-amount').value);
    if (amount <= 0n) { alert('請輸入大於 0 的金額'); return; }
    var main = $('f-main').value, sub = $('f-sub').value.trim();
    var rec = {
      id: state.editing && state.editing.kind === 'tx' ? state.editing.id : newId('U'),
      type: $('f-type').value,
      date: $('f-date').value || todayStr(),
      main_category: main,
      sub_category: sub,
      account: $('f-account').value,
      project: $('f-project').value.trim(),
      amount_twd: M.formatDecimal(amount),
      currency_amount: M.formatDecimal(amount),
      fx_rate: '1.0', address: '', invoice_no: '',
      note: $('f-note').value.trim(),
      abnormal: false
    };
    if (state.editing && state.editing.kind === 'tx') {
      var old = state.transactions.find(function (t) { return t.id === rec.id; });
      if (old) { rec.abnormal = !!old.abnormal; rec.address = old.address || ''; rec.invoice_no = old.invoice_no || ''; if (old.transfer_fee_of) rec.transfer_fee_of = old.transfer_fee_of; }
      state.transactions = state.transactions.map(function (t) { return t.id === rec.id ? rec : t; });
    } else {
      state.transactions.push(rec);
    }
    ensureCategory(main, sub); ensureListValue(state.projects, rec.project);
    DB.put('transactions', rec).then(saveMeta).then(function () { closeModal(); renderAll(); dataChanged(); });
  }
  function saveTransfer() {
    var amount = M.parseDecimal($('t-amount').value);
    if (amount <= 0n) { alert('請輸入大於 0 的金額'); return; }
    if ($('t-from').value === $('t-to').value) { alert('轉出與轉入帳戶不能相同'); return; }
    var rec = {
      id: state.editing && state.editing.kind === 'transfer' ? state.editing.id : newId('V'),
      date: $('t-date').value || todayStr(),
      from_account: $('t-from').value,
      to_account: $('t-to').value,
      amount_twd: M.formatDecimal(amount),
      project: '', note: $('t-note').value.trim()
    };
    if (state.editing && state.editing.kind === 'transfer') {
      state.transfers = state.transfers.map(function (t) { return t.id === rec.id ? rec : t; });
    } else state.transfers.push(rec);
    DB.put('transfers', rec).then(function () { closeModal(); renderAll(); dataChanged(); });
  }
  function deleteEditing() {
    if (!state.editing) return;
    if (!confirm('確定刪除這筆紀錄？')) return;
    var e = state.editing;
    if (e.kind === 'tx') {
      state.transactions = state.transactions.filter(function (t) { return t.id !== e.id; });
      DB.remove('transactions', e.id).then(function () { closeModal(); renderAll(); dataChanged(); });
    } else {
      state.transfers = state.transfers.filter(function (t) { return t.id !== e.id; });
      DB.remove('transfers', e.id).then(function () { closeModal(); renderAll(); dataChanged(); });
    }
  }

  // ---------- 匯入 / 匯出 ----------
  function download(name, text, mime) {
    var blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 400);
  }
  function applyImported(data, metaOverride, opts) {
    opts = opts || {};
    var meta = metaOverride || Importer.deriveMeta(data);
    state.transactions = data.transactions; state.transfers = data.transfers;
    state.categories = meta.categories; state.accounts = meta.accounts; state.projects = meta.projects;
    if (metaOverride && metaOverride.budgets) state.budgets = metaOverride.budgets;
    /* 帳戶設定: JSON 匯入有帶就套用; CSV 匯入 (metaOverride 為 null) 維持預設, 先清空 */
    state.accountSettings = (metaOverride && metaOverride.accountSettings)
      ? normalizeAccountSettings(metaOverride.accountSettings) : {};
    return DB.replaceAll({ transactions: state.transactions, transfers: state.transfers },
      { categories: state.categories, accounts: state.accounts, projects: state.projects, budgets: state.budgets, accountSettings: state.accountSettings })
      .then(function () {
        if (!opts.silent) alert('匯入完成：收支 ' + state.transactions.length + ' 筆，轉帳 ' + state.transfers.length + ' 筆');
        renderAll();
        if (!opts.remote) dataChanged();
      });
  }
  function handleImportFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var text = String(reader.result);
        if (/\.json$/i.test(file.name) || text.trim()[0] === '{') {
          var json = JSON.parse(text);
          if (json && Array.isArray(json.transactions) && Array.isArray(json.transfers)) {
            if (!confirm('JSON 匯入會取代目前全部資料，確定？')) return;
            var meta = null;
            if (Array.isArray(json.categories) && Array.isArray(json.accounts)) {
              meta = { categories: json.categories, accounts: json.accounts, projects: json.projects || [], budgets: json.budgets || null };
            }
            /* Python 產出與本 App 備份都用 account_settings 欄位; 舊備份可能用 accountSettings */
            var acctSettings = json.account_settings || json.accountSettings || null;
            if (acctSettings) {
              if (!meta) {
                var derived = Importer.deriveMeta({ transactions: json.transactions, transfers: json.transfers });
                meta = { categories: derived.categories, accounts: derived.accounts, projects: derived.projects, budgets: null };
              }
              meta.accountSettings = acctSettings;
            }
            applyImported({ transactions: json.transactions, transfers: json.transfers }, meta);
            return;
          }
          throw new Error('JSON 格式不符：需要 transactions 與 transfers 陣列');
        }
        var data = Importer.importLegacyCSV(text);
        if (!confirm('舊 App CSV 匯入會取代目前全部資料 (收支 ' + data.transactions.length + ' 筆，轉帳 ' + data.transfers.length + ' 筆)，確定？')) return;
        applyImported(data, null);
      } catch (err) {
        alert('匯入失敗：' + err.message);
      }
    };
    reader.readAsText(file, 'UTF-8');
  }
  function exportCSV() {
    var rows = Importer.exportLegacyRows({ transactions: state.transactions, transfers: state.transfers });
    var csv = CsvUtil.serializeCSV(Importer.LEGACY_HEADERS, rows);
    download('penny101-export-' + todayStr() + '.csv', '﻿' + csv, 'text/csv;charset=utf-8');
  }
  /* 全備份 JSON 的唯一組裝點: 匯出備份與 Drive 同步共用同一份格式 */
  function buildBackupObject() {
    return {
      app: 'penny101-pwa', version: 1, exported_at: new Date().toISOString(),
      transactions: state.transactions, transfers: state.transfers,
      categories: state.categories, accounts: state.accounts,
      projects: state.projects, budgets: state.budgets,
      account_settings: state.accountSettings
    };
  }
  function exportJSON() {
    download('penny101-backup-' + todayStr() + '.json', JSON.stringify(buildBackupObject(), null, 1), 'application/json;charset=utf-8');
  }

  // ---------- Google Drive 同步 ----------
  var sync = null;
  var syncGisFailed = false;
  /* 資料異動通知: 已連接 Drive 時由 sync 模組 debounce 自動上傳。
     套用遠端資料時 (applySyncPayload) 不觸發, 避免來回回圈。 */
  function dataChanged() { if (sync) sync.markDirty(); }
  function applySyncPayload(payload) {
    if (!payload || !Array.isArray(payload.transactions) || !Array.isArray(payload.transfers)) {
      return Promise.reject(new Error('雲端資料格式不符'));
    }
    var meta = null;
    if (Array.isArray(payload.categories) && Array.isArray(payload.accounts)) {
      meta = { categories: payload.categories, accounts: payload.accounts, projects: payload.projects || [], budgets: payload.budgets || null };
    }
    var acct = payload.account_settings || payload.accountSettings || null;
    if (acct) {
      if (!meta) {
        var derived = Importer.deriveMeta({ transactions: payload.transactions, transfers: payload.transfers });
        meta = { categories: derived.categories, accounts: derived.accounts, projects: derived.projects, budgets: null };
      }
      meta.accountSettings = acct;
    }
    return applyImported({ transactions: payload.transactions, transfers: payload.transfers }, meta, { silent: true, remote: true });
  }
  function renderSync() {
    var box = $('sync-status');
    if (!box) return;
    var s = sync ? sync.getStatus() : null;
    var connBtn = $('btn-sync-connect'), nowBtn = $('btn-sync-now'), disBtn = $('btn-sync-disconnect');
    var primaryBox = $('sync-primary');
    if (!s) { box.textContent = '同步模組未載入'; return; }
    if (primaryBox) primaryBox.checked = !!s.isPrimary;
    var text;
    if (!s.configured) text = '同步尚未設定 (程式尚未填入 Google Client ID)';
    else if (syncGisFailed && !s.connected) text = '同步元件載入失敗 (請檢查網路後重新整理；記帳功能不受影響)';
    else if (!s.connected) text = '未連接';
    else if (s.needsReconnect) text = '需要重新連接 (Google 授權已過期，點「連接」重新授權)';
    else {
      text = '已連接';
      if (s.lastSyncAt) {
        text += ' · 上次同步 ' + new Date(s.lastSyncAt).toLocaleString() +
          ' · 上次來源 ' + (s.lastOriginPrimary ? '主要裝置' : '一般裝置');
      }
      if (s.dirty) text += ' · 有未同步的變更';
      if (s.loginHint) text += ' · 帳號 ' + s.loginHint;
      if (s.pendingAuth) text += ' · 授權已過期 (約 1 小時)，按「立即同步」時會請你確認一次 Google 登入';
    }
    if (s.note && !s.configured) text = s.note;
    box.textContent = text;
    if (connBtn) {
      connBtn.textContent = s.needsReconnect ? '重新連接 Google Drive' : '連接 Google Drive';
      connBtn.style.display = (!s.connected || s.needsReconnect) ? '' : 'none';
    }
    if (nowBtn) nowBtn.style.display = s.connected ? '' : 'none';
    if (disBtn) disBtn.style.display = s.connected ? '' : 'none';
  }
  function initSync() {
    if (!window.DriveSync || !window.DriveSync.create) { renderSync(); return; }
    sync = window.DriveSync.create({
      getMeta: DB.getMeta, setMeta: DB.setMeta,
      collectPayload: buildBackupObject,
      applyPayload: applySyncPayload,
      confirmDialog: function (msg) { return window.confirm(msg); },
      isOnline: function () { return navigator.onLine; },
      onStatus: renderSync,
      onApplied: function () { renderAll(); }
    });
    $('btn-sync-connect').addEventListener('click', function () { sync.connect(); });
    $('btn-sync-now').addEventListener('click', function () {
      if (sync.syncNowUser) sync.syncNowUser(); else sync.syncNow();
    });
    $('btn-sync-disconnect').addEventListener('click', function () {
      if (confirm('中斷 Google Drive 連接？只會停止同步，雲端與本機資料都不會刪除。')) sync.disconnect();
    });
    $('sync-primary').addEventListener('change', function () { sync.setPrimary(this.checked); });
    window.addEventListener('online', function () { sync.notifyOnline(); });
    var gisCheck = function () {
      setTimeout(function () {
        if (!sync.isGisLoaded()) { syncGisFailed = true; renderSync(); }
      }, 3000);
    };
    if (document.readyState === 'complete') gisCheck();
    else window.addEventListener('load', gisCheck);
    sync.init().then(function () {
      renderSync();
      if (sync.getStatus().connected) sync.reconcile();
    }).catch(function () { renderSync(); });
  }

  // ---------- 導覽與事件 ----------
  function switchView(view) {
    state.view = view;
    ['home', 'calendar', 'reports', 'search', 'more'].forEach(function (v) {
      $('view-' + v).style.display = v === view ? 'block' : 'none';
      $('nav-' + v).classList.toggle('active', v === view);
    });
    renderAll();
  }
  function renderAll() {
    if (state.view === 'home') renderHome();
    if (state.view === 'calendar') renderCalendar();
    if (state.view === 'reports') renderReports();
    if (state.view === 'search') { fillFilterSelects(); renderSearch(); }
    if (state.view === 'more') renderMore();
  }
  function init() {
    ['home', 'calendar', 'reports', 'search', 'more'].forEach(function (v) {
      $('nav-' + v).addEventListener('click', function () { switchView(v); });
    });
    $('btn-add').addEventListener('click', function () { openTxModal(null); });
    $('btn-add2').addEventListener('click', function () { openTxModal(null); });
    $('home-month').addEventListener('change', function () { state.homeMonth = this.value || monthStr(new Date()); renderHome(); });
    $('cal-month').addEventListener('change', function () { state.calMonth = this.value || monthStr(new Date()); state.calSelected = null; renderCalendar(); });
    $('report-month').addEventListener('change', function () { state.reportMonth = this.value || monthStr(new Date()); state.reportExpanded = {}; state.reportSelectedSub = null; renderReports(); });
    $('report-period-month').addEventListener('click', function () { state.reportPeriod = 'month'; state.reportExpanded = {}; state.reportSelectedSub = null; renderReports(); });
    $('report-period-year').addEventListener('click', function () { state.reportPeriod = 'year'; state.reportYear = state.reportMonth.slice(0, 4); state.reportExpanded = {}; state.reportSelectedSub = null; renderReports(); });
    $('report-year').addEventListener('change', function () { state.reportYear = this.value; state.reportExpanded = {}; state.reportSelectedSub = null; renderReports(); });
    $('report-tab-expense').addEventListener('click', function () { state.reportType = 'expense'; state.reportExpanded = {}; state.reportSelectedSub = null; renderReports(); });
    $('report-tab-income').addEventListener('click', function () { state.reportType = 'income'; state.reportExpanded = {}; state.reportSelectedSub = null; renderReports(); });
    $('budget-month').addEventListener('change', function () { state.budgetMonth = this.value || monthStr(new Date()); renderBudgetEditor(); });
    ['search-kw', 'search-from', 'search-to', 'search-type', 'search-cat', 'search-account'].forEach(function (id) {
      $(id).addEventListener('input', renderSearch);
      $(id).addEventListener('change', renderSearch);
    });
    $('tab-tx').addEventListener('click', function () { switchFormTab('tx'); });
    $('tab-transfer').addEventListener('click', function () { switchFormTab('transfer'); });
    $('f-main').addEventListener('change', updateSubList);
    $('f-save').addEventListener('click', function () {
      if ($('form-tx').style.display !== 'none') saveTx(); else saveTransfer();
    });
    $('f-cancel').addEventListener('click', closeModal);
    $('f-delete').addEventListener('click', deleteEditing);
    $('record-modal').addEventListener('click', function (e) { if (e.target === this) closeModal(); });
    $('import-file').addEventListener('change', function () { if (this.files[0]) handleImportFile(this.files[0]); this.value = ''; });
    $('import-file2').addEventListener('change', function () { if (this.files[0]) handleImportFile(this.files[0]); this.value = ''; });
    $('btn-export-csv').addEventListener('click', exportCSV);
    $('btn-export-json').addEventListener('click', exportJSON);
    $('btn-save-budget').addEventListener('click', saveBudgets);
    $('a-save').addEventListener('click', saveAccountSettings);
    $('a-cancel').addEventListener('click', closeAccountModal);
    $('account-modal').addEventListener('click', function (e) { if (e.target === this) closeAccountModal(); });
    $('btn-add-account').addEventListener('click', function () {
      var name = prompt('新增帳戶名稱'); if (!name) return; name = name.trim(); if (!name) return;
      ensureListValue(state.accounts, name); saveMeta().then(function () { renderAll(); dataChanged(); });
    });
    $('btn-add-cat').addEventListener('click', function () {
      var name = prompt('新增主分類名稱'); if (!name) return; name = name.trim(); if (!name) return;
      if (!state.categories.some(function (c) { return c.name === name; })) state.categories.push({ name: name, subs: [] });
      saveMeta().then(function () { renderAll(); dataChanged(); });
    });
    $('btn-wipe').addEventListener('click', function () {
      if (!confirm('確定清除這台裝置上的全部記帳資料？此動作無法復原 (建議先匯出備份)')) return;
      DB.replaceAll({ transactions: [], transfers: [] }, { categories: [], accounts: [], projects: [], budgets: {}, accountSettings: {} }).then(function () { location.reload(); });
    });
    loadAll().then(function () {
      state.calSelected = todayStr();
      renderAll();
      initSync();
    }).catch(function (err) {
      document.body.innerHTML = '<p style="padding:20px">資料庫開啟失敗：' + esc(err.message) + '</p>';
    });
  }
  document.addEventListener('DOMContentLoaded', init);
})();
