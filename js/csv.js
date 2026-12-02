/* CSV 解析與序列化: 支援引號、欄位內逗號與換行、UTF-8 BOM。 */
(function (global) {
  'use strict';

  function parseCSVText(text) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    var rows = [];
    var row = [];
    var field = '';
    var inQuotes = false;
    var i = 0;
    function endField() { row.push(field); field = ''; }
    function endRow() { endField(); rows.push(row); row = []; }
    while (i < text.length) {
      var c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
          inQuotes = false; i++; continue;
        }
        field += c; i++; continue;
      }
      if (c === '"') { inQuotes = true; i++; continue; }
      if (c === ',') { endField(); i++; continue; }
      if (c === '\r') { i++; continue; }
      if (c === '\n') { endRow(); i++; continue; }
      field += c; i++;
    }
    if (field !== '' || row.length > 0) endRow();
    // 去掉尾端全空列
    while (rows.length && rows[rows.length - 1].every(function (x) { return x === ''; })) rows.pop();
    if (rows.length === 0) return [];
    var headers = rows[0];
    var out = [];
    for (var r = 1; r < rows.length; r++) {
      var obj = {};
      for (var c2 = 0; c2 < headers.length; c2++) obj[headers[c2]] = rows[r][c2] === undefined ? '' : rows[r][c2];
      out.push(obj);
    }
    return out;
  }

  function escapeField(v) {
    var s = v === null || v === undefined ? '' : String(v);
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function serializeCSV(headers, rows) {
    var lines = [headers.map(escapeField).join(',')];
    rows.forEach(function (r) {
      lines.push(headers.map(function (h) { return escapeField(r[h]); }).join(','));
    });
    return lines.join('\r\n') + '\r\n';
  }

  var api = { parseCSVText: parseCSVText, serializeCSV: serializeCSV };
  global.CsvUtil = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
