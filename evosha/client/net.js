/* ===== client/net.js ===== */
// ==========================================================================
//  client/net.js —— 浏览器端 WebSocket 客户端
//
//  职责：
//    - 连接 / 自动重连（指数退避）+ token 续座
//    - 收发协议（shared/protocol.js），seq 自增，revision 对齐
//    - 对外只暴露事件：on('roomState'|'snapshot'|'events'|'error'|'open'|'closed')
//  注意：本文件不碰游戏规则，只做"运输层"。
// ==========================================================================
(function (root) {
  'use strict';
  var P = root.EvoProtocol;
  var C2S = P.C2S, S2C = P.S2C;

  function NetClient(opts) {
    opts = opts || {};
    this.url = opts.url || 'ws://127.0.0.1:8790';
    this.name = opts.name || '玩家';
    this.ws = null;
    this.token = null;
    this.sid = null;
    this.seq = 0;
    this.connected = false;
    this.rooms = new Set();
    this.handlers = {};
    this.retry = 0;
    this.wantClose = false;
    this.pending = [];       // 未连接时排队的消息
  }

  NetClient.prototype.on = function (type, fn) {
    (this.handlers[type] = this.handlers[type] || []).push(fn);
    return this;
  };

  NetClient.prototype._emit = function (type, payload) {
    var list = this.handlers[type] || [];
    for (var i = 0; i < list.length; i++) {
      try { list[i](payload); } catch (e) { console.error('[net] handler error', type, e); }
    }
  };

  NetClient.prototype.connect = function () {
    var self = this;
    this.wantClose = false;
    this._emit('connecting', null);
    var ws;
    try { ws = new WebSocket(this.url); } catch (e) {
      this._emit('error', { code: 'CONNECT_FAILED', msg: String(e && e.message || e) });
      this._scheduleReconnect();
      return this;
    }
    this.ws = ws;

    ws.onopen = function () {
      self.connected = true;
      self.retry = 0;
      self._emit('open', null);
      // 握手：带 token 可续座
      self._raw(C2S.HELLO, { name: self.name, token: self.token || undefined });
      // 补发排队消息
      var q = self.pending.slice();
      self.pending.length = 0;
      q.forEach(function (item) { self._raw(item.type, item.data); });
    };

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      self._dispatch(msg);
    };

    ws.onclose = function () {
      self.connected = false;
      self.ws = null;
      self._emit('closed', { wantClose: self.wantClose });
      if (!self.wantClose) self._scheduleReconnect();
    };

    ws.onerror = function () {
      self._emit('error', { code: 'WS_ERROR', msg: '连接出错' });
    };
    return this;
  };

  NetClient.prototype._scheduleReconnect = function () {
    var self = this;
    if (this.wantClose) return;
    this.retry++;
    var delay = Math.min(8000, 500 * Math.pow(1.6, this.retry));
    this._emit('reconnecting', { attempt: this.retry, delay: delay });
    setTimeout(function () { if (!self.wantClose) self.connect(); }, delay);
  };

  NetClient.prototype.close = function () {
    this.wantClose = true;
    if (this.ws) { try { this.ws.close(); } catch (e) {} }
  };

  NetClient.prototype._raw = function (type, data) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    var msg = P.envelope(type, data === undefined ? null : data, { seq: ++this.seq });
    try { this.ws.send(JSON.stringify(msg)); return true; } catch (e) { return false; }
  };

  // 统一发送：没连上就排队（等 open 后自动补发）
  NetClient.prototype.send = function (type, data) {
    if (!this._raw(type, data)) this.pending.push({ type: type, data: data });
    return this;
  };

  NetClient.prototype._dispatch = function (msg) {
    var self = this;
    switch (msg.type) {
      case S2C.HELLO_ACK:
        this.sid = msg.data.sid;
        this.token = msg.data.token;
        this._emit('helloAck', msg.data);
        break;
      case S2C.ROOM_STATE:
        this._emit('roomState', msg.data);
        break;
      case S2C.GAME_START:
        this._emit('gameStart', msg.data);
        break;
      case S2C.SNAPSHOT:
        // 不再按 revision 去重：服务端每次推送都是权威状态（每秒心跳 + 事件驱动），
        // 去过重会导致"拆牌/顺牌后手牌不变"这类问题。
        this.lastRevision = msg.data.revision;
        this._emit('snapshot', msg.data);
        break;
      case S2C.EVENTS:
        this._emit('events', msg.data && msg.data.events || []);
        break;
      case S2C.REQUEST:
        this._emit('request', msg.data);
        break;
      case S2C.GAME_OVER:
        this._emit('gameOver', msg.data);
        break;
      case S2C.ERROR:
        this._emit('error', msg.data);
        break;
      case S2C.PONG:
        this._emit('pong', msg.data);
        break;
      default:
        // 未知类型忽略（向前兼容）
        break;
    }
  };

  // 常用快捷方法
  NetClient.prototype.createRoom = function (maxSeats) { return this.send(C2S.CREATE_ROOM, { maxSeats: maxSeats, name: this.name }); };
  NetClient.prototype.joinRoom = function (roomId) { return this.send(C2S.JOIN_ROOM, { roomId: roomId, name: this.name }); };
  NetClient.prototype.leaveRoom = function () { return this.send(C2S.LEAVE_ROOM, {}); };
  NetClient.prototype.pickGeneral = function (generalId) { return this.send(C2S.PICK_GENERAL, { generalId: generalId }); };
  NetClient.prototype.ready = function (v) { return this.send(C2S.READY, { ready: v !== false }); };
  NetClient.prototype.start = function () { return this.send(C2S.START, {}); };
  NetClient.prototype.restart = function () { return this.send(C2S.RESTART, {}); };
  NetClient.prototype.intent = function (kind, extra) {
    var data = Object.assign({ kind: kind }, extra || {});
    return this.send(C2S.INTENT, data);
  };
  NetClient.prototype.answer = function (reqId, value) { return this.send(C2S.ANSWER, { reqId: reqId, value: value }); };

  root.EvoNet = { NetClient: NetClient };
})(typeof window !== 'undefined' ? window : this);

