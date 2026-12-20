/* ===== shared/p2p.js ===== */
// ==========================================================================
//  shared/p2p.js —— 浏览器内"房主即服务端"的对局控制（P2P 用）
//
//  用途：把 server/room.js + server/headless-engine.js 的职责搬进房主的浏览器。
//    * 房主页面跑真实引擎（shared/engine.js 已在页面里），负责权威状态
//    * 客人页面只收 snapshot / 发 intent（复用 shared/protocol.js 的消息形状）
//    * 传输层可换：WebRTC DataChannel、手动邀请码、甚至同页 loopback
//
//  对外：
//    EvoP2PHost.create({ engine, deliver, code, maxSeats, seed }) → host
//      host.handle(msg)          处理来自客人/本地 UI 的一条消息（WebSocket 同款形状）
//      host.setSeat(i, patch)    大厅里设置座位（名字/武将/准备）
//      host.start()              开始对局
//      host.answer(seat, reqId, value)
//      host.snapshotFor(seat)    给某个座位（-1=旁观）的快照
//
//  deliver(frame, seat)：frame 是完整协议帧；seat = null 表示广播给所有人，
//  数字表示只发给该座位。-1 表示旁观者。
// ==========================================================================
(function (root, factory) {
  var api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.EvoP2P = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  var P = root.EvoProtocol;
  var S2C = P ? P.S2C : {
    ROOM_STATE: 'roomState', GAME_START: 'gameStart', SNAPSHOT: 'snapshot',
    EVENTS: 'events', REQUEST: 'request', ERROR: 'error', GAME_OVER: 'gameOver'
  };
  var ASK_TIMEOUT = 45000;

  function env(type, data) { return { v: 1, type: type, data: data === undefined ? null : data }; }

  function createHost(opts) {
    var engine = opts.engine;
    var deliver = opts.deliver || function () {};
    var code = opts.code || ('P2P' + Math.floor(Math.random() * 89999 + 10000));
    var maxSeats = Math.max(2, Math.min(4, opts.maxSeats || 2));
    var seed = opts.seed || ('p2p-' + code + '-' + Date.now());

    var seats = [];          // {seat,name,generalId,ready}
    var state = 'lobby';     // lobby | playing | over
    var pending = new Map(); // reqId -> {seat, kind, payload, resolve, timer}
    var reqSeq = 0;
    var revision = 0;
    var askTargetGuess = 0;
    var pushTimer = null, lastPushSig = '';    // 定时推快照（引擎自动流转阶段时没人触发 push）

    /* ------------------------------------------------------------ 工具 */
    function seatOf(seat) { return seats.find(function (s) { return s.seat === seat; }) || null; }

    function roomStatePayload() {
      return {
        roomId: code, hostSeat: 0, maxSeats: maxSeats, state: state, spectators: 0,
        seats: seats.map(function (s) {
          return { seat: s.seat, name: s.name, generalId: s.generalId, ready: s.ready, online: true };
        })
      };
    }

    function broadcastRoomState() {
      // 每个座位单独发一份（带 you，客户端才知道自己是谁）
      seats.forEach(function (s) {
        var payload = Object.assign({}, roomStatePayload(), { you: s.seat });
        deliver(env(S2C.ROOM_STATE, payload), s.seat);
      });
    }

    function broadcastEvents(evt) {
      if (!evt) return;
      if (evt.t && evt.t !== 'log') revision++;
      deliver(env(S2C.EVENTS, { events: [evt] }), null);
    }

    function pushSnapshots(force) {
      if (state !== 'playing') return;
      // 内容没变化就跳过（客人端不用每 400ms 反序列化+重渲染，明显更顺）
      var sig = null;
      try {
        var sn0 = snapshotFor(-1);
        sig = [sn0.phase, sn0.currentSeat, sn0.deckCount, sn0.discardCount, sn0.needDiscard,
          JSON.stringify(sn0.pendingAsk || null),
          (sn0.players || []).map(function (q) {
            return q.seat + ':' + q.hp + ':' + q.handCount + ':' + (q.judgeCount || 0) +
              ':' + (q.equip || []).map(function (e) { return e.uid; }).join('') +
              ':' + (q.chained ? 'C' : '');
          }).join(',')
        ].join('|');
      } catch (e) { sig = null; }
      if (!force && sig && sig === lastPushSig) return;
      lastPushSig = sig;
      seats.forEach(function (s) {
        var snap = snapshotFor(s.seat);
        deliver(env(S2C.SNAPSHOT, snap), s.seat);
      });
    }

    function snapshotFor(viewerSeat) {
      if (!engine || !engine.snapshotFor) return { v: 'p2p', started: false, players: [] };
      var snap;
      try { snap = engine.snapshotFor(viewerSeat); } catch (e) { snap = { v: 'p2p', started: false, players: [] }; }
      snap.you = viewerSeat;
      snap.revision = revision;
      // 有待答询问？把"谁在答、答什么"放进快照：客户端由此派生"请等待"弹窗，
      // 不依赖 requestPending/requestDone 这两个可能丢掉的瞬时事件
      try {
        if (pending && pending.size > 0) {
          var e0 = null;
          pending.forEach(function (v) { if (!e0) e0 = v; });
          snap.pendingAsk = e0 ? { seat: e0.seat, kind: e0.kind } : null;
        } else {
          snap.pendingAsk = null;
        }
      } catch (e) { snap.pendingAsk = null; }
      try {
        var nd = engine._internal && engine._internal.needDiscard ? engine._internal.needDiscard() : null;
        if (nd) { snap.needDiscard = nd.need; snap.handLimit = nd.limit; }
      } catch (e) {}
      return snap;
    }

    /* -------------------------------------------------- 询问（ask）桥 */
    function wirePayload(kind, p) {
      p = p || {};
      function card(c) { return c ? { uid: c.uid, name: c.name, suit: c.suit, point: c.point, type: c.type } : null; }
      function cards(arr) { return Array.isArray(arr) ? arr.filter(Boolean).map(card) : []; }
      switch (kind) {
        case 'choice': return { title: p.title || '请选择', options: (p.options || []).map(function (o) { return { label: o.label }; }) };
        case 'number': return { title: p.title || '请选择数量', min: p.min, max: p.max, forSeat: (p.player && typeof p.player.id === 'number') ? p.player.id : null };
        case 'response': return { title: p.reason || '请打出牌', names: p.names || [], cards: cards(p.options || (p.player && p.player.hand)) };
        case 'show': return { title: p.reason || '请展示一张手牌', cards: cards(p.player && p.player.hand) };
        case 'discardFromHand': return { title: p.reason || '请弃置一张手牌', cards: cards(p.options) };
        case 'pickFromPool': return { title: '请选择一张牌获得', cards: cards(p.pool) };
        case 'pickOwnCard': return { title: p.reason || '请选择一张手牌', cards: cards(p.options || (p.player && p.player.hand)) };
        case 'multiSelect': return { title: p.reason || '请选择牌', count: p.count || 1, any: !!p.any, cards: cards(p.options) };
        case 'reorderTop': return { title: p.title || '请排序', top: cards(p.top), hand: p.allowHandSwap ? cards(p.hand) : [], allowHandSwap: !!p.allowHandSwap, allowBottom: !!p.allowBottom };
        case 'pickFaceDown': return { title: p.title || '请选择牌（牌背）', handCount: p.handCount || 0, topCount: p.topCount || 0, need: p.need || 1 };
        case 'dying': {
          var pl = p.player, hand = (pl && pl.hand) || [];
          return { hp: pl ? pl.hp : undefined, canTao: hand.some(function (c) { return c && c.name === '桃'; }), canJiu: hand.some(function (c) { return c && c.name === '酒'; }) };
        }
        default: return { title: kind, payload: null };
      }
    }

    function defaultAnswer(kind) {
      switch (kind) {
        case 'choice': return null;
        case 'number': return 0;
        case 'multiSelect': return null;
        case 'pickFaceDown': return [];
        case 'show': case 'response': case 'discardFromHand': case 'pickFromPool': case 'pickOwnCard': case 'reorderTop': return null;
        case 'dying': return 'giveup';
        default: return null;
      }
    }

    function translateAnswer(entry, value) {
      var p = entry.payload || {};
      var pools = [];
      if (p.options) pools.push(p.options);
      if (p.pool) pools.push(p.pool);
      if (p.top) pools.push(p.top);
      if (p.hand) pools.push(p.hand);
      if (p.player && p.player.hand) pools.push(p.player.hand);
      function byUid(uid) {
        for (var i = 0; i < pools.length; i++) {
          var pool = pools[i];
          if (!Array.isArray(pool)) continue;
          for (var j = 0; j < pool.length; j++) { if (pool[j] && pool[j].uid === uid) return pool[j]; }
        }
        return null;
      }
      switch (entry.kind) {
        case 'choice': {
          if (value && typeof value === 'object' && typeof value.optionIndex === 'number') {
            var opt = (p.options || [])[value.optionIndex];
            return opt ? opt.value : null;
          }
          return value;
        }
        case 'response': case 'show': case 'discardFromHand': case 'pickFromPool': case 'pickOwnCard': {
          if (value === null || value === undefined || value === '') return null;
          return (typeof value === 'object') ? value : byUid(value);
        }
        case 'multiSelect': {
          if (!Array.isArray(value)) return null;
          var out = [];
          value.forEach(function (v) { var c = (typeof v === 'object') ? v : byUid(v); if (c) out.push(c); });
          return out.length ? out : null;
        }
        case 'pickFaceDown': {
          if (!Array.isArray(value)) return null;
          var res = [];
          value.forEach(function (x) {
            if (!x || typeof x.idx !== 'number') return;
            var source = x.source === 'top' ? 'top' : 'hand';
            var limit = source === 'hand' ? (p.handCount || 0) : (p.topCount || 0);
            if (x.idx >= 0 && x.idx < limit) res.push({ source: source, idx: x.idx });
          });
          return res;
        }
        case 'reorderTop': {
          if (!value || typeof value !== 'object') return null;
          var topUids = (p.top || []).map(function (c) { return c.uid; });
          var handUids = p.allowHandSwap ? (p.hand || []).map(function (c) { return c.uid; }) : [];
          var order = (Array.isArray(value.order) ? value.order : []).filter(function (u) {
            return topUids.indexOf(u) !== -1 || handUids.indexOf(u) !== -1;
          });
          var bottom = p.allowBottom && Array.isArray(value.bottom) ? value.bottom.filter(function (u) {
            return topUids.indexOf(u) !== -1;
          }) : [];
          // 去重，并确保同一张牌不会既在牌堆顶顺序里又在牌堆底
          bottom = bottom.filter(function (u, i) { return bottom.indexOf(u) === i; });
          order = order.filter(function (u) { return bottom.indexOf(u) === -1; });
          return { order: order, bottom: bottom };
        }
        case 'dying': return (value === 'tao' || value === 'jiu') ? value : 'giveup';
        default: return value;
      }
    }

    function ask(kind, payload) {
      var p = payload || {};
      // 没有可选项 → 直接给默认值，不打扰玩家
      var arr = p.options || p.pool || p.top || (p.player && p.player.hand) || [];
      var empty = false;
      if (kind === 'choice' || kind === 'response' || kind === 'show' || kind === 'discardFromHand' ||
          kind === 'pickFromPool' || kind === 'pickOwnCard' || kind === 'multiSelect' || kind === 'reorderTop') {
        empty = !Array.isArray(arr) || arr.length === 0;
      } else if (kind === 'pickFaceDown') {
        empty = ((p.handCount || 0) + (p.topCount || 0)) <= 0;
      } else if (kind === 'number') {
        empty = typeof p.min !== 'number' || typeof p.max !== 'number' || p.max < p.min;
      }
      if (empty) return Promise.resolve(defaultAnswer(kind));

      // 优先用 payload 里的 player；否则用"引擎当前座位"（不是固定 0！）
      var curSeat = 0;
      try { curSeat = (engine._internals && typeof engine._internals.currentSeat === 'number') ? engine._internals.currentSeat : askTargetGuess; } catch (e) { curSeat = askTargetGuess; }
      var seat = (p.player && typeof p.player.id === 'number') ? p.player.id : curSeat;
      var reqId = 'r' + (++reqSeq);
      return new Promise(function (resolve) {
        var entry = { seat: seat, kind: kind, payload: p, resolve: resolve, timer: null, done: false };
        pending.set(reqId, entry);
        var finish = function (value) {
          if (entry.done) return;
          entry.done = true;
          if (entry.timer) clearTimeout(entry.timer);
          pending.delete(reqId);
          resolve(value);
          broadcastEvents({ t: 'requestDone', reqId: reqId, seat: seat, kind: kind });
        };
        entry.finish = finish;
        entry.timer = setTimeout(function () {
          finish(defaultAnswer(kind));
        }, ASK_TIMEOUT);
        deliver(env(S2C.REQUEST, {
          reqId: reqId, seat: seat, kind: kind,
          payload: wirePayload(kind, p), deadline: Date.now() + ASK_TIMEOUT
        }), seat);
        broadcastEvents({ t: 'requestPending', seat: seat, kind: kind, reqId: reqId });
      });
    }

    /* ---------------------------------------------------------- 对局 */
    function start() {
      if (state !== 'lobby') return { ok: false, code: 'ALREADY_STARTED' };
      if (seats.length < 2) return { ok: false, code: 'NOT_ENOUGH_PLAYERS' };
      if (!seats.every(function (s) { return s.ready; })) return { ok: false, code: 'NOT_ALL_READY' };
      if (!engine || !engine._internal) return { ok: false, code: 'NO_ENGINE' };

      state = 'playing';
      // ★ 每局重新取一个种子：否则"重新开始"会得到一模一样的牌序
      seed = 'p2p-' + code + '-' + Date.now() + '-' + Math.floor(Math.random() * 1e6);
      try {
        engine._internal.setGameMode('pvp');
        engine._internal.setPvpGenerals(seats.map(function (s) { return s.generalId || '白板'; }));
        if (root.EvoRng && root.EvoRng.createRng) engine.io.rng = root.EvoRng.createRng(seed);
        engine.io.askOverride = ask;          // 引擎要输入 → 走 P2P 询问
        // 事件 → 广播给客人（房主自己的 UI 也会收到同一份，交给上层派发）
        engine.on(function (evt) {
          if (!evt) return;
          broadcastEvents(evt);
        });
        // 拦掉默认 emit 的本地 log 写入，避免房主页面重复刷日志
        var rawEmit = engine.io.emit;
        engine.io.emit = function (evt) {
          if (evt && evt.t === 'log') { broadcastEvents(evt); return; }
          rawEmit.call(engine.io, evt);
        };
      } catch (e) {
        state = 'lobby';
        return { ok: false, code: 'ENGINE_FAILED', msg: String(e && e.message || e) };
      }

      engine.initGame(seats.length, '阵营', -1, seats[0].generalId || '白板');

      // ★ 关键：引擎会自动流转阶段/回合（摸牌→出牌、换人），这些没有 intent 事件，
      //   必须定时推快照，否则客人画面永远停在旧阶段（表现为"点不了/被判不是你的回合"）
      if (pushTimer) clearInterval(pushTimer);
      var tick = 0;
      pushTimer = setInterval(function () {
        if (state !== 'playing') return;
        tick++;
        try { pushSnapshots(tick % 8 === 0); } catch (e) {}   // 每 ~3.2s 强制同步一次
      }, 400);
      askTargetGuess = 0;

      deliver(env(S2C.GAME_START, {
        seed: seed,
        seats: seats.map(function (s) { return { seat: s.seat, name: s.name, generalId: s.generalId }; })
      }), null);
      broadcastRoomState();
      pushSnapshots();
      return { ok: true };
    }

    /* ------------------------------------------------------ 消息入口 */
    function handle(msg) {
      if (!msg || !msg.type) return { ok: false, code: 'BAD_MESSAGE' };
      var type = msg.type;
      var d = msg.data || {};
      try {
        switch (type) {
          case 'hello': {
            // 幂等：同一个客人重复 hello（重连/重复消息）时复用已有座位
            var existing = seats.find(function (x) { return x.seat > 0; });
            if (existing) { broadcastRoomState(); return { ok: true, seat: existing.seat, rejoin: true }; }
            // 客人进来：分配座位（房主占 0）
            var free = null;
            for (var i = 1; i < maxSeats; i++) { if (!seatOf(i)) { free = i; break; } }
            if (free === null) return { ok: false, code: 'ROOM_FULL' };
            seats.push({ seat: free, name: d.name || ('玩家' + (free + 1)), generalId: '白板', ready: false });
            seats.sort(function (a, b) { return a.seat - b.seat; });
            broadcastRoomState();
            return { ok: true, seat: free };
          }
          case 'pickGeneral': {
            var s = seatOf(d.seat);
            if (!s || state !== 'lobby') return { ok: false, code: 'ILLEGAL' };
            s.generalId = d.generalId || '白板';
            s.ready = false;
            broadcastRoomState();
            return { ok: true };
          }
          case 'ready': {
            var s2 = seatOf(d.seat);
            if (!s2 || state !== 'lobby') return { ok: false, code: 'ILLEGAL' };
            s2.ready = !!d.ready;
            broadcastRoomState();
            return { ok: true };
          }
          case 'start': {
            if (d.seat !== 0) return { ok: false, code: 'NOT_HOST' };
            return start();
          }
          case 'intent': {
            if (state !== 'playing') return { ok: false, code: 'NOT_STARTED' };
            var seat = d.seat;
            // 只有"发给同一个座位"的待答询问才阻塞；别人的询问不该影响你出牌
            // （旧逻辑 pending.size>0 会卡死全场，表现就是"点什么都是 ILLEGAL"）
            var mine = null;
            pending.forEach(function (e2) { if (e2.seat === seat) mine = e2; });
            if (mine) return { ok: false, code: 'ILLEGAL', msg: '请先完成当前选择（' + mine.kind + '）' };
            if (typeof seat !== 'number' || seat < 0) return { ok: false, code: 'ILLEGAL' };
            // 兼容两种写法：
            //   { data: { intent: {...} } }（内部调用）
            //   { data: { kind, uid, targetSeats, ... } }（client/online.js 直接发的）
            var intent = d.intent || (d.kind ? d : null);
            if (!intent) return { ok: false, code: 'BAD_MESSAGE' };
            var r = engine.actIntent(seat, intent);
            if (r && r.ok) pushSnapshots();
            return r || { ok: false, code: 'ILLEGAL' };
          }
          case 'answer': {
            var e = pending.get(d.reqId);
            if (!e) return { ok: false, code: 'NO_PENDING_REQUEST', msg: '该询问已过期' };
            if (d.seat !== e.seat) return { ok: false, code: 'ILLEGAL', msg: '不是发给你的请求' };
            var v = translateAnswer(e, d.value);
            (e.finish || e.resolve)(v);
            pushSnapshots();
            setTimeout(pushSnapshots, 250);
            return { ok: true };
          }
          case 'restart': {
            if (d.seat !== 0) return { ok: false, code: 'NOT_HOST' };
            if (pushTimer) { clearInterval(pushTimer); pushTimer = null; }
            state = 'lobby';
            seats.forEach(function (s) { s.ready = false; });
            pending.forEach(function (e) { try { if (e.finish) e.finish(null); } catch (err) {} });
            pending.clear();
            broadcastRoomState();
            return { ok: true };
          }
          case 'leave': {
            var idx = seats.findIndex(function (s) { return s.seat === d.seat; });
            if (idx !== -1) seats.splice(idx, 1);
            broadcastRoomState();
            return { ok: true };
          }
          default:
            return { ok: false, code: 'UNKNOWN_TYPE' };
        }
      } catch (err) {
        return { ok: false, code: 'INTERNAL', msg: String(err && err.message || err) };
      }
    }

    // 房主本地玩家：把自己也塞进 0 号座位
    seats.push({ seat: 0, name: opts.hostName || '房主', generalId: '白板', ready: false });

    return {
      code: code, maxSeats: maxSeats,
      get seed() { return seed; },   // 每局会换种子，用 getter 才拿得到最新的
      get state() { return state; },
      get seats() { return seats; },
      handle: handle,
      start: start,
      setSeat: function (seat, patch) {
        var s = seatOf(seat);
        if (!s) return false;
        Object.assign(s, patch || {});
        broadcastRoomState();
        return true;
      },
      answer: function (seat, reqId, value) {
        return handle({ type: 'answer', data: { seat: seat, reqId: reqId, value: value } });
      },
      snapshotFor: snapshotFor,
      pushSnapshots: pushSnapshots,
      roomStatePayload: roomStatePayload,
      setAskSeat: function (n) { askTargetGuess = n; },
      hasPending: function () { return pending.size > 0; },
      stop: function () { if (pushTimer) { clearInterval(pushTimer); pushTimer = null; } }
    };
  }

  return { createHost: createHost };
});
