/* ===== shared/protocol.js ===== */
// ==========================================================================
//  shared/protocol.js —— 联机协议 v1（完整版）
//  Node / 浏览器共用（UMD）：Node 里 require，浏览器里挂 window.EvoProtocol
//
//  ┌─ 信封（所有消息统一）────────────────────────────────────────────────┐
//  │ { v, type, seq?, roomId?, data }                                     │
//  │   v        协议版本号，不匹配 → PROTOCOL_MISMATCH                     │
//  │   type     消息类型（C2S / S2C 常量）                                 │
//  │   seq      客户端自增序号（可选，服务端只回显不校验）                  │
//  │   roomId   房间号（有房间上下文时带，服务端不依赖它路由）              │
//  │   data     负载，见下方各消息的 schema                                │
//  └──────────────────────────────────────────────────────────────────────┘
//
//  设计约定：
//   1) 时间单位一律毫秒；座位号 seat 为 0 基整数；uid 为字符串且全局唯一不复用
//   2) 任何字段校验失败 → { code: BAD_MESSAGE, errors:[...] }，不进入业务逻辑
//   3) 业务拒绝（不是你的回合/牌不在手）用 ILLEGAL / NOT_YOUR_TURN 等专用码
//   4) 服务端从不信任客户端：手牌/牌堆等隐藏信息只以 snapshot 白名单下发
// ==========================================================================
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.EvoProtocol = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var PROTOCOL_VERSION = 1;
  var MAX_FRAME_BYTES = 64 * 1024;
  var MAX_NAME = 24;
  var MAX_UID = 48;
  var MAX_SEATS = 4;
  var MAX_DISCARD_BATCH = 20;

  /* ────────────────────────────── 消息类型 ────────────────────────────── */
  var C2S = {
    HELLO: 'hello',
    CREATE_ROOM: 'createRoom',
    JOIN_ROOM: 'joinRoom',
    LEAVE_ROOM: 'leaveRoom',
    PICK_GENERAL: 'pickGeneral',
    READY: 'ready',
    START: 'start',
    INTENT: 'intent',
    ANSWER: 'answer',
    RESTART: 'restart',
    PING: 'ping'
  };

  var S2C = {
    HELLO_ACK: 'helloAck',
    ROOM_STATE: 'roomState',
    GAME_START: 'gameStart',
    SNAPSHOT: 'snapshot',
    EVENTS: 'events',
    REQUEST: 'request',
    GAME_OVER: 'gameOver',
    ERROR: 'error',
    PONG: 'pong'
  };

  var INTENT_KINDS = {
    END_PHASE: 'endPhase',
    PLAY_CARD: 'playCard',
    PLAY_EQUIP: 'playEquip',
    RECAST: 'recast',
    DISCARD: 'discard',
    ACTIVATE_SKILL: 'activateSkill',
    RESPOND: 'respond',
    CHOOSE_OPTION: 'chooseOption',
    PICK_CARDS: 'pickCards',
    PICK_NUMBER: 'pickNumber',
    CONCEDE: 'concede'
  };

  var REQUEST_KINDS = {
    CHOICE: 'choice',
    NUMBER: 'number',
    MULTI_SELECT: 'multiSelect',
    SHOW: 'show',
    RESPONSE: 'response',
    DYING: 'dying'
  };

  var ERR = {
    BAD_MESSAGE: 'BAD_MESSAGE',
    PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',
    UNKNOWN_TYPE: 'UNKNOWN_TYPE',
    ROOM_NOT_FOUND: 'ROOM_NOT_FOUND',
    ROOM_FULL: 'ROOM_FULL',
    ALREADY_IN_ROOM: 'ALREADY_IN_ROOM',
    NOT_IN_ROOM: 'NOT_IN_ROOM',
    NOT_HOST: 'NOT_HOST',
    NOT_ENOUGH_PLAYERS: 'NOT_ENOUGH_PLAYERS',
    NOT_ALL_READY: 'NOT_ALL_READY',
    ALREADY_STARTED: 'ALREADY_STARTED',
    NOT_STARTED: 'NOT_STARTED',
    NOT_YOUR_TURN: 'NOT_YOUR_TURN',
    ILLEGAL: 'ILLEGAL',
    NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
    CARD_NOT_IN_HAND: 'CARD_NOT_IN_HAND',
    WRONG_COUNT: 'WRONG_COUNT',
    UNKNOWN_SKILL: 'UNKNOWN_SKILL',
    NO_PENDING_REQUEST: 'NO_PENDING_REQUEST',
    REQUEST_EXPIRED: 'REQUEST_EXPIRED',
    RATE_LIMITED: 'RATE_LIMITED'
  };

  /* ────────────────────────────── 基础断言 ────────────────────────────── */
  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function isInt(v) { return typeof v === 'number' && isFinite(v) && Math.floor(v) === v; }
  function isUint(v, max) { return isInt(v) && v >= 0 && (max === undefined || v <= max); }
  function isStr(v, max) { return typeof v === 'string' && v.length > 0 && v.length <= (max || 64); }
  function isBool(v) { return typeof v === 'boolean'; }
  function isUidStr(v) { return isStr(v, MAX_UID) && /^[\w\-:.]+$/.test(v); }
  function isArr(v, max) { return Array.isArray(v) && v.length <= max; }

  /* ────────────────────────── C2S 负载校验器 ──────────────────────────
     每个校验器返回 错误信息数组（空数组 = 通过）
     ─────────────────────────────────────────────────────────────────── */
  var C2S_VALIDATORS = {
    // { name?, token? }
    hello: function (d) {
      var e = [];
      if (d.name !== undefined && !isStr(d.name, MAX_NAME)) e.push('name 需为 1~' + MAX_NAME + ' 字符');
      if (d.token !== undefined && !isStr(d.token, 64)) e.push('token 需为 1~64 字符');
      return e;
    },
    // { maxSeats?:2..4, name? }
    createRoom: function (d) {
      var e = [];
      if (d.maxSeats !== undefined && !(isInt(d.maxSeats) && d.maxSeats >= 2 && d.maxSeats <= MAX_SEATS)) {
        e.push('maxSeats 需为 2~' + MAX_SEATS + ' 的整数');
      }
      if (d.name !== undefined && !isStr(d.name, MAX_NAME)) e.push('name 需为 1~' + MAX_NAME + ' 字符');
      return e;
    },
    // { roomId, name? }
    joinRoom: function (d) {
      var e = [];
      if (!isStr(d.roomId, 16)) e.push('roomId 必填（1~16 字符）');
      if (d.spectate !== undefined && !isBool(d.spectate)) e.push('spectate 需为布尔值');
      if (d.name !== undefined && !isStr(d.name, MAX_NAME)) e.push('name 需为 1~' + MAX_NAME + ' 字符');
      return e;
    },
    leaveRoom: function () { return []; },
    // { generalId }
    pickGeneral: function (d) {
      var e = [];
      if (!isStr(d.generalId, 32)) e.push('generalId 必填');
      return e;
    },
    // { ready }
    ready: function (d) {
      var e = [];
      if (!isBool(d.ready)) e.push('ready 需为布尔值');
      return e;
    },
    start: function () { return []; },
    restart: function () { return []; },
    // { kind, ... }
    intent: function (d) {
      var e = validateIntent(d || {});
      return e;
    },
    // { reqId, value }
    answer: function (d) {
      var e = [];
      if (!(isStr(d.reqId, 64) || isInt(d.reqId))) e.push('reqId 需为字符串或整数');
      if (!('value' in d)) e.push('缺少 value 字段（无应答请传 null）');
      return e;
    },
    // { t? }
    ping: function (d) {
      var e = [];
      if (d.t !== undefined && !isInt(d.t)) e.push('t 需为整数时间戳');
      return e;
    }
  };

  /* ─────────────────────────── intent 校验 ─────────────────────────── */
  function validateIntent(intent) {
    var e = [];
    if (!isObj(intent)) return ['intent 必须是对象'];
    if (!isStr(intent.kind, 32)) return ['intent.kind 必填'];
    switch (intent.kind) {
      case INTENT_KINDS.END_PHASE:
        break;
      case INTENT_KINDS.PLAY_CARD:
        if (!isUidStr(intent.uid)) e.push('playCard 需要 uid（字符串）');
        if (intent.targetSeat !== undefined && intent.targetSeat !== null && !isUint(intent.targetSeat, MAX_SEATS)) {
          e.push('targetSeat 需为 0~' + MAX_SEATS + ' 的整数');
        }
        if (intent.targetSeats !== undefined) {
          if (!isArr(intent.targetSeats, MAX_SEATS)) e.push('targetSeats 需为数组（最多 ' + MAX_SEATS + ' 项）');
          else if (!intent.targetSeats.every(n => isUint(n, MAX_SEATS))) e.push('targetSeats 元素需为 0~4 的整数');
        }
        break;
      case INTENT_KINDS.PLAY_EQUIP:
        if (!isUidStr(intent.uid)) e.push('playEquip 需要 uid（字符串）');
        break;
      case INTENT_KINDS.RECAST:
        if (!isUidStr(intent.uid)) e.push('recast 需要 uid（字符串）');
        break;
      case INTENT_KINDS.DISCARD:
        if (!isArr(intent.uids, MAX_DISCARD_BATCH)) e.push('discard 需要 uids 数组');
        else if (!intent.uids.every(isUidStr)) e.push('uids 里每个元素都必须是 uid 字符串');
        else if (intent.uids.length === 0) e.push('uids 不能为空');
        break;
      case INTENT_KINDS.ACTIVATE_SKILL:
        if (!isStr(intent.skillId, 32)) e.push('activateSkill 需要 skillId');
        if (intent.targetSeat !== undefined && !isUint(intent.targetSeat, MAX_SEATS)) e.push('targetSeat 需为 0~4 的整数');
        break;
      case INTENT_KINDS.RESPOND:
        if (intent.uid !== undefined && intent.uid !== null && !isUidStr(intent.uid)) e.push('respond.uid 需为 uid 字符串');
        if (intent.reqId !== undefined && !(isStr(intent.reqId, 64) || isInt(intent.reqId))) e.push('respond.reqId 不合法');
        break;
      case INTENT_KINDS.CHOOSE_OPTION:
        if (!('value' in intent)) e.push('chooseOption 需要 value');
        break;
      case INTENT_KINDS.PICK_CARDS:
        if (!isArr(intent.uids, MAX_DISCARD_BATCH)) e.push('pickCards 需要 uids 数组');
        else if (!intent.uids.every(isUidStr)) e.push('pickCards.uids 元素必须是 uid 字符串');
        break;
      case INTENT_KINDS.PICK_NUMBER:
        if (!isInt(intent.n)) e.push('pickNumber 需要整数 n');
        break;
      case INTENT_KINDS.CONCEDE:
        break;
      default:
        e.push('未知的 intent.kind：' + intent.kind);
    }
    return e;
  }

  /* ─────────────────────────── 请求(schema)说明 ───────────────────────────
     S→C request 的 payload 按 kind 约定（服务端填充，客户端据此渲染）：
       choice      { title, options:[{label, value}] }
       number      { title, min, max }
       multiSelect { title, count, cards:[{uid,name,suit,point}] }
       show        { title, cards:[...] }
       response    { title, names:[牌名], uid? }
       dying       { hp, canTao, canJiu }
     ─────────────────────────────────────────────────────────────────────── */

  /* ────────────────────────────── 信封工具 ────────────────────────────── */
  function envelope(type, data, extra) {
    var msg = { v: PROTOCOL_VERSION, type: type, data: data === undefined ? null : data };
    if (extra) {
      if (extra.seq !== undefined) msg.seq = extra.seq;
      if (extra.roomId !== undefined) msg.roomId = extra.roomId;
    }
    return msg;
  }

  function errorMsg(code, msg, detail, errors) {
    return envelope(S2C.ERROR, {
      code: code, msg: msg || code,
      detail: detail === undefined ? null : detail,
      errors: errors || null
    });
  }

  // 解析 + 校验一条原始帧：{ok:true,value} / {ok:false,code,msg,errors}
  function parse(raw) {
    if (typeof raw !== 'string') return { ok: false, code: ERR.BAD_MESSAGE, msg: '只接受文本帧' };
    if (raw.length > MAX_FRAME_BYTES) return { ok: false, code: ERR.BAD_MESSAGE, msg: '报文过大（>' + MAX_FRAME_BYTES + ' 字节）' };
    var obj;
    try { obj = JSON.parse(raw); } catch (err) { return { ok: false, code: ERR.BAD_MESSAGE, msg: '不是合法 JSON' }; }
    if (!isObj(obj)) return { ok: false, code: ERR.BAD_MESSAGE, msg: '报文必须是对象' };
    if (obj.v !== PROTOCOL_VERSION) {
      return { ok: false, code: ERR.PROTOCOL_MISMATCH, msg: '协议版本不一致（需要 v' + PROTOCOL_VERSION + '）' };
    }
    if (!isStr(obj.type, 32)) return { ok: false, code: ERR.BAD_MESSAGE, msg: '缺少 type' };
    return { ok: true, value: obj };
  }

  // 校验 data：{ok:true} / {ok:false, code, msg, errors}
  function validate(type, data) {
    var v = C2S_VALIDATORS[type];
    if (!v) return { ok: false, code: ERR.UNKNOWN_TYPE, msg: '未知消息类型：' + type };
    var d = (data === null || data === undefined) ? {} : data;
    if (!isObj(d)) return { ok: false, code: ERR.BAD_MESSAGE, msg: 'data 必须是对象', errors: ['data 必须是对象'] };
    var errors;
    try { errors = v(d) || []; } catch (e) { errors = ['校验器异常：' + (e && e.message || e)]; }
    if (errors.length) return { ok: false, code: ERR.BAD_MESSAGE, msg: '字段校验失败', errors: errors };
    return { ok: true };
  }

  return {
    PROTOCOL_VERSION: PROTOCOL_VERSION,
    MAX_FRAME_BYTES: MAX_FRAME_BYTES,
    MAX_SEATS: MAX_SEATS,
    C2S: C2S,
    S2C: S2C,
    INTENT_KINDS: INTENT_KINDS,
    REQUEST_KINDS: REQUEST_KINDS,
    ERR: ERR,
    envelope: envelope,
    errorMsg: errorMsg,
    parse: parse,
    validate: validate,
    validateIntent: validateIntent,
    // 供测试/文档用
    C2S_VALIDATORS: C2S_VALIDATORS
  };
});

