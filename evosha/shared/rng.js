/* ===== shared/rng.js ===== */
// ==========================================================================
//  shared/rng.js —— 可复现的伪随机数
//  联机权威端必须"可复现"：同一 seed + 同一 intent 序列 → 同一局。
//  单机版暂时不接线，等第 1a 步再把 Math.random() 全量替换成 io.rng()。
//  用法：
//    const rng = EvoRng.createRng('room-123-seed');
//    rng();            // 0~1 浮点
//    rng.int(10);      // 0~9 整数
//    rng.pick(arr);    // 随机取一个元素
//    rng.shuffle(arr); // 原地洗牌
//    const s = rng.state();  // 序列化（存档 / 快照）
//    rng.setState(s);        // 恢复（重连 / 回放）
// ==========================================================================
(function (root) {
  'use strict';

  // 字符串种子 → 32 位整数（xmur3）
  function xmur3(str) {
    var h = 1779033703 ^ str.length;
    for (var i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    return function () {
      h = Math.imul(h ^ (h >>> 16), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      h ^= h >>> 16;
      return h >>> 0;
    };
  }

  function createRng(seed) {
    var init;
    if (typeof seed === 'number' && isFinite(seed)) init = seed >>> 0;
    else init = xmur3(String(seed === undefined || seed === null ? 'evo' : seed))();

    var s = init >>> 0;

    // mulberry32
    function next() {
      s = (s + 0x6D2B79F5) | 0;
      var t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    next.int = function (n) {
      if (!n || n <= 0) return 0;
      return Math.floor(next() * n);
    };
    next.pick = function (arr) {
      if (!arr || arr.length === 0) return undefined;
      return arr[next.int(arr.length)];
    };
    next.shuffle = function (arr) {
      for (var i = arr.length - 1; i > 0; i--) {
        var j = next.int(i + 1);
        var tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
      }
      return arr;
    };
    next.state = function () { return s >>> 0; };
    next.setState = function (v) { s = (v | 0) >>> 0; };
    next.seedState = init >>> 0;
    return next;
  }

  root.EvoRng = { createRng: createRng };
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));

