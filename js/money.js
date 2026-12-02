/* 金額定點運算: 以 10^18 為縮放的 BigInt 整數運算, 避免浮點誤差。
   原始 Legacy 小計最多 15 位小數, 18 位縮放可精確表示。 */
(function (global) {
  'use strict';
  var SCALE_DIGITS = 18;
  var SCALE = 10n ** 18n;

  function parseDecimal(str) {
    if (str === null || str === undefined) return 0n;
    var s = String(str).trim().replace(/,/g, '');
    if (s === '' || s === '-' || s === '+') return 0n;
    var neg = false;
    if (s[0] === '-') { neg = true; s = s.slice(1); }
    else if (s[0] === '+') { s = s.slice(1); }
    var parts = s.split('.');
    var intPart = parts[0] === '' ? '0' : parts[0];
    var fracPart = parts.length > 1 ? parts[1] : '';
    if (fracPart.length > SCALE_DIGITS) {
      // 超過 18 位小數時四捨五入到 18 位 (原始資料不會發生)
      var keep = fracPart.slice(0, SCALE_DIGITS);
      if (fracPart[SCALE_DIGITS] >= '5') {
        var bumped = BigInt(keep) + 1n;
        if (bumped >= SCALE) { intPart = String(BigInt(intPart) + 1n); keep = '0'.repeat(SCALE_DIGITS); }
        else keep = bumped.toString().padStart(SCALE_DIGITS, '0');
      }
      fracPart = keep;
    }
    fracPart = fracPart.padEnd(SCALE_DIGITS, '0');
    var v = BigInt(intPart) * SCALE + BigInt(fracPart === '' ? '0' : fracPart);
    return neg ? -v : v;
  }

  /* BigInt 定點數 -> 精確小數字串 (去掉尾端 0, 至少保留 .0 對齊 Python Decimal 顯示習慣由呼叫端決定) */
  function formatDecimal(v) {
    var neg = v < 0n;
    var a = neg ? -v : v;
    var intPart = (a / SCALE).toString();
    var frac = (a % SCALE).toString().padStart(SCALE_DIGITS, '0').replace(/0+$/, '');
    var s = frac === '' ? intPart : intPart + '.' + frac;
    return neg ? '-' + s : s;
  }

  /* 顯示用: 千分位 + 最多 2 位小數 (四捨五入), 整數不顯示小數 */
  function formatDisplay(v) {
    var neg = v < 0n;
    var a = neg ? -v : v;
    // 換算到 cent (10^16) 四捨五入
    var centUnit = 10n ** 16n;
    var cents = a / centUnit;
    var rem = a % centUnit;
    if (rem >= centUnit / 2n) cents += 1n;
    var intPart = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    var frac = (cents % 100n).toString().padStart(2, '0');
    var s = (cents % 100n === 0n) ? intPart : intPart + '.' + frac;
    return (neg && cents !== 0n ? '-' : '') + s;
  }

  var api = {
    SCALE_DIGITS: SCALE_DIGITS,
    parseDecimal: parseDecimal,
    formatDecimal: formatDecimal,
    formatDisplay: formatDisplay
  };
  global.Money = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
