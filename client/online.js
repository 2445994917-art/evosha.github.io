/* ===== client/online.js ===== */
// ==========================================================================
//  client/online.js —— 让单机版页面直接当联机对局页
//
//  用法：evosha.html?online=1&room=房间号&token=会话token&srv=ws://127.0.0.1:8790
//
//  分工：
//    * shared/engine.js 在 ONLINE 模式下**不绑定**单机版按钮，只提供渲染与状态
//    * 本文件负责：连服务端、把快照灌进引擎渲染、把按钮点击转成 intent
//  好处：联机界面 = 单机界面（同一份 DOM/CSS/渲染函数），不会两边跑偏。
// ==========================================================================
(function () {
  'use strict';
  if (!window.__EVO_ONLINE__) return;   // 单机模式：什么都不做

  var q = new URLSearchParams(location.search);
  var ROOM = (q.get('room') || '').toUpperCase();
  var TOKEN = q.get('token') || '';
  var waitingState = null;   // 当前等待谁响应（幂等用）
  var SPECTATE = q.get('spectate') === '1';      // 旁观者：只读，不参与响应
  var SRV = q.get('srv') || (function () {
    try {
      if (location.host) return ((location.protocol === 'https:') ? 'wss://' : 'ws://') + location.host;
    } catch (e) {}
    return 'ws://127.0.0.1:8790';
  })();

  var E = window.EvoEngine;
  if (!E || !E._render) { alert('引擎未以联机模式加载（缺少 shared/engine.js）'); return; }

  var $ = function (id) { return document.getElementById(id); };
  var ws = null, seq = 0, connected = false;
  // 座位号：先用大厅带过来的 seat 参数兜底，收到快照后再以服务端为准
  var mySeat = (function () { var n = parseInt(q.get('seat'), 10); return isNaN(n) ? null : n; })();
  if (typeof mySeat === 'number' && E._render.setMySeat) E._render.setMySeat(mySeat);
  var queue = [], activeReq = null;
  var reqUI = window.EvoRequestUI ? new window.EvoRequestUI({ answer: answer }) : null;

  /* ------------------------------------------------------------ 传输层 */
  function send(type, data) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify({ v: 1, type: type, seq: ++seq, data: data === undefined ? null : data }));
      return true;
    } catch (e) { return false; }
  }
  function answer(reqId, value) { return send('answer', { reqId: reqId, value: value }); }
  function intent(kind, extra) {
    var d = Object.assign({ kind: kind }, extra || {});
    return send('intent', d);
  }

  function status(text) { E._render.appendLog(text); }

  // ── 等待对方响应：横幅 + 禁用操作 ──
  var ACT_BTN_IDS = ['btnUse', 'btnPlayEquip', 'btnDiscard', 'btnEndPhase', 'btnCancel',
    'btnXingHun', 'btnZhiZhe', 'btnJiJiao', 'btnBoLie2', 'btnDuoWei', 'btnChuiFeng',
    'btnRanLie', 'btnYanFeng', 'btnJueYan', 'btnZhangBa', 'btnYaoWu'];
  var waitBanner = null;
  function ensureBanner() {
    if (waitBanner) return waitBanner;
    waitBanner = document.createElement('div');
    waitBanner.id = 'onlineWaitBanner';
    waitBanner.style.cssText = 'position:fixed;left:50%;bottom:90px;transform:translateX(-50%);' +
      'background:rgba(18,28,18,0.97);border:2px solid #d9b45a;color:#ffe9a8;padding:14px 26px;' +
      'border-radius:14px;font-size:0.95rem;z-index:5000;display:none;' +
      'box-shadow:0 10px 30px rgba(0,0,0,0.6);flex-direction:column;align-items:center;gap:6px;text-align:center;';
    document.body.appendChild(waitBanner);
    return waitBanner;
  }
  function setWaiting(on, seat, kind) {
    var b = ensureBanner();
    if (on) {
      if (waitingState && waitingState.seat === seat && waitingState.kind === kind) return;   // 幂等
      waitingState = { seat: seat, kind: kind };
      var label = { choice: '做出选择', number: '选择数量', multiSelect: '选择牌', show: '展示手牌',
        response: '响应（出闪/出杀等）', discardFromHand: '弃置手牌', pickFromPool: '选一张牌',
        pickOwnCard: '选择手牌', dying: '濒死处理', reorderTop: '排序牌堆顶', pickFaceDown: '盲选牌' }[kind] || '响应';
      b.innerHTML = '<div class="owm-title">请等待</div>' +
        '<div class="owm-text">座位 ' + (seat + 1) + ' 正在' + label + '…</div>' +
        '<div class="owm-hint">对方完成操作后，这个提示会自动消失</div>';
      b.style.display = 'flex';
      if (E._render.setUiLocked) E._render.setUiLocked(true);
      ACT_BTN_IDS.forEach(function (id) {
        var el2 = document.getElementById(id);
        if (el2 && !el2.disabled) { el2.dataset.wasEnabled = '1'; el2.disabled = true; }
      });
    } else {
      b.style.display = 'none';
      if (!waitingState) return;                 // 本来就没在等待 → 不重复解锁
      waitingState = null;
      if (E._render.setUiLocked) E._render.setUiLocked(false);
      ACT_BTN_IDS.forEach(function (id) {
        var el2 = document.getElementById(id);
        if (el2 && el2.dataset.wasEnabled) { el2.disabled = false; delete el2.dataset.wasEnabled; }
      });
      try { if (E._render && E._render.refreshButtons) E._render.refreshButtons(); } catch (e) {}
    }
  }

  function dispatch(ev) {

    var msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    var d = msg.data || {};
    switch (msg.type) {
      case 'helloAck':
        TOKEN = d.token || TOKEN;
        if (d.reconnected) status('已重连，恢复原座位');
        break;
      case 'snapshot':
        if (typeof d.you === 'number') mySeat = d.you;
        // ★ 先用快照派生"请等待"（房主/客人都要走这一段）
        if (d.pendingAsk && typeof d.pendingAsk.seat === 'number' && d.pendingAsk.seat !== mySeat) {
          setWaiting(true, d.pendingAsk.seat, d.pendingAsk.kind);
        } else if (!d.pendingAsk) {
          setWaiting(false);
        }
        // ★ P2P 房主：自己就是权威状态，绝不能把快照灌回引擎
        //   （否则 players 会被替换成"对手占位牌"，出牌/手牌显示全乱）
        if (window.__EVO_P2P_MODE__ === 'host') {
          if (E._render.setMySeat) E._render.setMySeat(mySeat);
          if (E._render.refreshView) E._render.refreshView();
          // 注意：这里不能再"轮到自己就清等待"——房主出杀、对方在出闪时
          // currentSeat 正好是房主自己，会把刚显示的"请等待"立刻清掉。
          // 等待状态统一由上面的 pendingAsk 派生。
          break;
        }
        E._render.applySnapshot(d);
        break;
      case 'events':
        (d.events || []).forEach(function (e2) {
          if (!e2) return;
          if (e2.t === 'log') { E._render.appendLog(e2.text); return; }
          if (e2.t === 'phase') { E._render.appendLog('进入【' + e2.phase + '】'); return; }
          if (e2.t === 'turnStart') { E._render.appendLog('—— 第 ' + e2.round + ' 轮 · 座位 ' + e2.seat + ' 的回合 ——'); return; }
          if (e2.t === 'damage') {
            E._render.appendLog('座位 ' + e2.seat + ' 受到 ' + e2.amount + ' 点伤害');
            if (!e2.silent) E._render.playDamageFx(e2.seat, e2.damageType, e2.fx);
            return;
          }
          if (e2.t === 'draw') { E._render.appendLog('座位 ' + e2.seat + ' 摸了 ' + e2.count + ' 张'); return; }
          if (e2.t === 'discard') { E._render.appendLog('座位 ' + e2.seat + ' 弃置 ' + e2.count + ' 张'); return; }
          if (e2.t === 'cardUsed') {
            E._render.appendLog('座位 ' + e2.seat + ' 使用 ' + (e2.name || '一张牌'));
            E._render.playCardUsedFx(e2.seat, e2.uid, e2.name);
            return;
          }
          if (e2.t === 'death') { E._render.appendLog('座位 ' + e2.seat + ' 阵亡'); return; }
          if (e2.t === 'requestPending') {
            if (typeof mySeat === 'number' && e2.seat !== mySeat) setWaiting(true, e2.seat, e2.kind);
            return;
          }
          if (e2.t === 'judge') { E._render.playJudgeFx(e2.card); return; }
          if (e2.t === 'revive') { E._render.playReviveFx(e2.seat, e2.card); return; }
          if (e2.t === 'skillFlash') { if (E._render.playSkillFlash) E._render.playSkillFlash(e2.seat, e2.label); return; }
          // requestDone 不再直接收起"请等待"：交给快照派生（可能还有别的询问挂着）
          if (e2.t === 'requestDone') { E._render.appendLog('✔ 响应完成'); return; }
        });
        break;
      case 'request':
        if (SPECTATE) break;
        if (typeof mySeat !== 'number' && typeof d.seat === 'number') {
          mySeat = d.seat;
          if (E._render.setMySeat) E._render.setMySeat(mySeat);
        }
        if (typeof d.seat === 'number' && d.seat !== mySeat) {
          // 别人需要响应 → 全场等他，提示并禁用操作
          setWaiting(true, d.seat, d.kind);
          E._render.appendLog('⏳ 等待座位 ' + (d.seat + 1) + ' 响应…');
          break;
        }
        setWaiting(false);
        queue.push(d);
        showNext();
        break;
      case 'error': {
        var msg = d.msg || d.code;
        if (d.code === 'NO_PENDING_REQUEST') msg = '这次询问已经过期/被处理，忽略本次回答';
        E._render.appendLog('⚠ ' + msg);
        break;
      }
      case 'roomState':
        if (typeof d.you === 'number') {
          mySeat = d.you;
          if (E._render && E._render.setMySeat) E._render.setMySeat(d.you);
        }
        // 房主重开成功 → 房间回到大厅，双方一起回大厅重新选将
        // （P2P 模式下没有独立大厅页，由 client/p2p.js 自己画大厅，不能跳转）
        if (d && d.state === 'lobby' && !window.__EVO_P2P_MODE__) {
          E._render.appendLog('房主已重开，正在返回大厅…');
          setTimeout(function () {
            var qq = new URLSearchParams();
            qq.set('room', ROOM);
            qq.set('srv', SRV);
            if (TOKEN) qq.set('token', TOKEN);     // ★ 带上会话 token，回去还是原座位
            location.href = 'client/index.html?' + qq.toString();
          }, 600);
        }
        break;
      case 'gameOver':
        E._render.appendLog('对局结束：胜者座位 ' + d.winnerSeat);
        break;
    }
  }

  function connect() {
    // 零服务器 P2P 模式：client/p2p.js 注入了一个"假 WebSocket"，走同一条收发路径
    // （脚本顺序若异常导致还没注入，就等一小会儿，千万别退回连 ws://）
    if (!window.__EVO_P2P_SOCKET__ && window.__EVO_P2P_MODE__) {
      status('等待 P2P 传输层初始化…');
      setTimeout(connect, 120);
      return;
    }
    if (window.__EVO_P2P_SOCKET__) {
      ws = window.__EVO_P2P_SOCKET__;
      ws.onopen = function () {
        connected = true;
        send('hello', { name: q.get('name') || '玩家', token: TOKEN || undefined });
        status('已建立点对点连接（P2P）');
      };
        ws.onmessage = function (ev) { dispatch(ev); };
      ws.onclose = function () { connected = false; status('P2P 连接已断开'); };
      if (ws.readyState === 1 && ws.onopen) ws.onopen({});   // 已经连上就直接触发
      return;
    }
    ws = new WebSocket(SRV);
    ws.onopen = function () {
      connected = true;
      send('hello', { name: q.get('name') || (SPECTATE ? '观众' : '玩家'), token: TOKEN || undefined });
      if (SPECTATE && ROOM) send('joinRoom', { roomId: ROOM, spectate: true, name: '观众' });
      status('已连接服务器 ' + SRV + (SPECTATE ? '（旁观模式）' : ''));
    };
    ws.onclose = function () {
      connected = false;
      status('连接已断开，3 秒后重连…');
      setTimeout(connect, 3000);
    };
    ws.onerror = function () { status('连接出错'); };
    ws.onmessage = function (ev) { dispatch(ev); };
;
  }

  /* --------------------------------------------------------- 询问队列 */
  function showNext() {
    if (activeReq) return;
    var req = queue.shift();
    if (!req) return;
    activeReq = req;
    try {
      if (!reqUI) { answer(req.reqId, null); activeReq = null; showNext(); return; }
      reqUI.handle(req);
    } catch (e) {
      console.error(e);
      answer(req.reqId, null);
      activeReq = null;
      showNext();
    }
  }
  if (reqUI) {
    reqUI.onAnswer = function () { activeReq = null; showNext(); };
  }

  /* --------------------------------------------------- 单机界面 → intent */
  function myTurn() {
    var s = E.snapshotFor(mySeat);
    return s && s.currentSeat === mySeat && s.started;
  }

  function bind(id, fn) {
    var el = $(id);
    if (!el) return;
    // 覆盖单机版绑定（ONLINE 模式下引擎没绑定，这里是唯一的监听）
    el.addEventListener('click', function (ev) { ev.preventDefault(); fn(); });
  }

  bind('btnEndPhase', function () {
    if (!myTurn()) { status('还没轮到你'); return; }
    intent('endPhase');
  });

  bind('btnUse', function () {
    var sel = E._render.getSelection();
    status('▶ 出牌按钮：牌=' + (sel.handName || '无') + ' uid=' + (sel.handUid || '无') +
      ' 目标=' + (sel.ironTargets.length ? sel.ironTargets.join('+') : (sel.targetSeat === null ? '无' : sel.targetSeat)));
    if (!sel.handUid) { status('请先选一张手牌'); return; }
    var targets = [];
    if (sel.targetSeat !== null) targets.push(sel.targetSeat);
    if (sel.ironTargets && sel.ironTargets.length) targets = sel.ironTargets.slice();
    var isChain = /铁索连环/.test(sel.handName || '');
    if (isChain && !targets.length) { status('铁索连环需要先点选 1~2 名角色作为目标'); return; }
    // 需要目标的牌：没点目标就别发（否则会被引擎拒绝，看起来像"没效果"）
    // 只有"必须指定 1 名敌人"的牌才拦；南蛮/万箭/桃园/五谷是群体牌，闪电是自己判定，都不要目标
    var NEEDS_TARGET = ['杀', '雷杀', '火杀', '决斗', '火攻', '顺手牵羊', '过河拆桥', '借刀杀人',
      '乐不思蜀', '兵粮寸断'];
    // 格定：非红桃手牌会被强制当作展示的牌使用 → 真正生效的牌名是展示名
    var effNm = (sel.geDingName && sel.handSuit && sel.handSuit !== '♥') ? sel.geDingName : (sel.handName || '');
    var nm = effNm;
    var needsTarget = NEEDS_TARGET.some(function (n) { return nm.indexOf(n) !== -1; });
    if (needsTarget && !targets.length && !isChain) {
      status('【' + nm + '】需要先点一名角色作为目标（点玩家卡）');
      return;
    }
    intent('playCard', { uid: sel.handUid, targetSeats: targets });
    // P2P 房主就是权威引擎：这里清空会把刚设好的目标抹掉（牌会"用了但没效果"）
    if (window.__EVO_P2P_MODE__ !== 'host') E._render.clearSelection();
  });

  bind('btnXiaoYao', function () {
    intent('activateSkill', { skillId: 'xiaoYao' });
  });

  bind('btnGeDing', function () {
    intent('activateSkill', { skillId: 'geDing' });
  });

  bind('btnRecast', function () {
    var sel = E._render.getSelection();
    if (!sel.handUid) { status('请先选择【铁索连环】'); return; }
    status('▶ 重铸：弃置【铁索连环】并摸一张牌');
    intent('recast', { uid: sel.handUid });
    E._render.clearSelection();
  });

  bind('btnPlayEquip', function () {
    var sel = E._render.getSelection();
    status('▶ 装备按钮：牌=' + (sel.handName || '无') + ' uid=' + (sel.handUid || '无'));
    if (!sel.handUid) { status('请先选一张装备牌'); return; }
    intent('playEquip', { uid: sel.handUid });
    if (window.__EVO_P2P_MODE__ !== 'host') E._render.clearSelection();
  });

  bind('btnDiscard', function () {
    var sel = E._render.getSelection();
    if (!sel.discardUids || !sel.discardUids.length) { status('请先点选手牌'); return; }
    intent('discard', { uids: sel.discardUids });
    E._render.clearSelection();
  });

  bind('btnCancel', function () { E._render.clearSelection(); });

  // 技能按钮（有就绑）：技能 id 走 activateSkill
  var SKILL_BTNS = {
    btnXingHun: 'xingHun', btnZhiZhe: 'zhiZhe', btnJiJiao: 'jiJiao',
    btnBoLie2: 'boLieSpendTwo', btnDuoWei: 'duoWei', btnChuiFeng: 'chuiFeng',
    btnRanLie: 'ranLie', btnYanFeng: 'yanFeng', btnJueYan: 'jueYan',
    btnZhengBai: 'zhengBai', btnTaoJin: 'taoJin', btnYaoWu: 'yaoWu'
  };
  Object.keys(SKILL_BTNS).forEach(function (id) {
    var el = $(id);
    if (!el) return;
    el.addEventListener('click', function (ev) {
      ev.preventDefault();
      intent('activateSkill', { skillId: SKILL_BTNS[id] });
    });
  });

  // 重开：联机模式里"重新开始"= 请求房主重开，然后回大厅重新选将
  bind('btnRestart', function () {
    if (!confirm('回到大厅重新选将？（仅房主可重开）')) return;
    // 注意：restart 是消息类型（C2S.RESTART），不是 intent kind
    if (!send('restart', {})) { E._render.appendLog('⚠ 与服务端断开，无法重开'); return; }
    E._render.appendLog('已请求重开，等待服务端确认…（非房主会收到拒绝提示）');
  });

  // 大厅/重开：联机模式里隐藏单机版设置面板，避免误触
  var setup = $('setupModal');
  if (setup) setup.style.display = 'none';

  connect();
  if (SPECTATE) {
    status('旁观模式：房间 ' + ROOM + '（只读，看不到他人手牌）');
    setTimeout(function () { if (E._render.setUiLocked) E._render.setUiLocked(true); }, 300);
  } else {
    status('联机模式：房间 ' + ROOM + '（界面与单机版一致）');
  }

  // 兜底：5 秒还没收到快照 → 提示（多半是 token 过期/房间已解散）
  setTimeout(function () {
    var got = E.snapshotFor(mySeat);
    if (!got || !got.started) {
      status('⚠ 还没收到对局快照：请确认服务端在运行，或返回大厅重新加入');
    }
  }, 5000);
})();
