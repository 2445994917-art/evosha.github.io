/* ===== client/p2p.js ===== */
// ==========================================================================
//  client/p2p.js —— 零服务器联机（房主即服务端）
//
//  用法（两个浏览器都打开同一个 evosha.html）：
//    房主：  evosha.html?p2p=host
//    客人：  evosha.html?p2p=join
//
//  原理：
//    * 房主页面跑真引擎（shared/engine.js）+ shared/p2p.js 里的房间逻辑
//    * 两人之间建一条 WebRTC DataChannel（点对点，加密）
//    * 信令（交换 SDP）默认用"复制粘贴邀请码"，无需任何第三方服务器
//    * 对 client/online.js 暴露一个"假 WebSocket"，所以那边的收发逻辑一行没改
//
//  注意：严格对称 NAT（部分公司/校园网）下 P2P 可能打不通，需要 TURN 中继。
// ==========================================================================
(function () {
  'use strict';
  var MODE = window.__EVO_P2P_MODE__;        // 'host' | 'join'
  if (!MODE) return;

  var E = window.EvoEngine;
  var P2P = window.EvoP2P;
  if (!E || !P2P) { alert('P2P 模式缺少依赖（需要 shared/engine.js 与 shared/p2p.js）'); return; }

  /* ---------------------------------------------------------------- UI */
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  var panel = null, bodyEl = null, logEl = null;
  function ui(title) {
    if (panel) { panel.querySelector('.p2p-title').textContent = title; return; }
    panel = el('div');
    panel.style.cssText = 'position:fixed;left:50%;top:16px;transform:translateX(-50%);' +
      'background:rgba(16,26,16,0.97);border:2px solid #d9b45a;border-radius:14px;padding:14px 18px;' +
      'color:#d8e6d8;font-size:0.88rem;max-width:min(720px,92vw);box-shadow:0 12px 34px rgba(0,0,0,0.6);' +
      'z-index:4000';   // 必须低于询问弹窗(~5000)，否则会挡住「请出闪」这类弹窗
    var h = el('div', 'p2p-title', title);
    var _rawBuild = window.__EVO_BUILD__;
    var build = (_rawBuild && String(_rawBuild).indexOf('2026-12-18 14:28:20') === -1) ? _rawBuild : 'dev';
    h.setAttribute('data-build', build);
    h.style.cssText = 'color:#ffd479;font-weight:bold;margin-bottom:8px;font-size:1rem;';
    bodyEl = el('div');
    logEl = el('div');
    logEl.style.cssText = 'margin-top:8px;color:#9fb89f;font-size:0.78rem;max-height:90px;overflow:auto';
    var genCount = 0, hasGJ = false;
    try {
      var G = (window.EvoData && window.EvoData.GENERALS) ? window.EvoData.GENERALS : {};
      genCount = Object.keys(G).length; hasGJ = !!G['传说郭嘉'];
    } catch (e) {}
    var vEl = el('div', null, '构建: ' + build + '　武将 ' + genCount + (hasGJ ? '（含传说郭嘉）' : ''));
    vEl.style.cssText = 'color:#6f8a6f;font-size:0.68rem;margin-top:4px';
    panel.appendChild(h); panel.appendChild(bodyEl); panel.appendChild(logEl); panel.appendChild(vEl);
    document.body.appendChild(panel);
  }
  function log(t) { if (logEl) { logEl.appendChild(el('div', null, t)); logEl.scrollTop = logEl.scrollHeight; } }
  function clearBody() { if (bodyEl) bodyEl.innerHTML = ''; }
  function row() { var r = el('div'); r.style.cssText = 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:6px 0'; return r; }
  function btn(label, fn) {
    var b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'padding:7px 14px;background:#1d2f1d;border:1px solid #5d7a4a;color:#d8f0c8;border-radius:8px;cursor:pointer';
    b.onclick = fn;
    return b;
  }
  function area(placeholder, readonly) {
    var t = document.createElement('textarea');
    t.placeholder = placeholder || '';
    t.readOnly = !!readonly;
    t.style.cssText = 'width:100%;height:74px;background:#0b140b;color:#bfd4bf;border:1px solid #3c523c;' +
      'border-radius:8px;padding:6px;font-size:0.72rem;font-family:monospace;margin:4px 0';
    return t;
  }

  /* --------------------------------------------------- 假 WebSocket（给 online.js 用） */
  var sock = {
    readyState: 0,
    onopen: null, onmessage: null, onclose: null, onerror: null,
    send: function (str) { try { outbound(str); } catch (e) { log('发送失败：' + e.message); } },
    close: function () { this.readyState = 3; if (this.onclose) this.onclose({}); }
  };
  window.__EVO_P2P_SOCKET__ = sock;

  var lastHostSnapSig = '';
  function hostSnapSig(d) {
    // ★ 必须把 pendingAsk 算进签名：否则"有人开始/结束响应"这一帧会被当成
    //   重复内容而丢掉 → 房主自己不显示"请等待"、也不暂停操作
    return [d.phase, d.currentSeat, d.deckCount, d.discardCount, d.needDiscard,
      JSON.stringify(d.pendingAsk || null),
      (d.players || []).map(function (p) { return p.seat + ':' + p.hp + ':' + p.handCount + ':' + (p.judgeCount || 0); }).join(',')
    ].join('|');
  }
  function toUI(frame) {
    if (sock.readyState !== 1) return;
    // 房主每 300ms 会收到自己的快照，内容没变就别重画（省性能、不打断点击）
    if (MODE === 'host' && frame && frame.type === 'snapshot' && frame.data) {
      var sig = hostSnapSig(frame.data);
      if (sig === lastHostSnapSig) return;
      lastHostSnapSig = sig;
    }
    if (sock.onmessage) sock.onmessage({ data: JSON.stringify(frame) });
  }
  function openUI() {
    if (sock.readyState === 1) return;
    sock.readyState = 1;
    if (sock.onopen) sock.onopen({});
  }

  /* ---------------------------------------------------------- 传输：DataChannel */
  var pc = null, dc = null;

  function attachChannel(channel) {
    dc = channel;
    dc.onopen = function () {
      log('已连接（P2P 直连）');
      openUI();
      // 注意：hello 由 client/online.js 的 onopen 统一发送，这里不要再发（重复会让房主判 Room full）
      if (MODE === 'host') renderHostLobby();
    };
    dc.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type !== 'snapshot') log('⇠ ' + (msg.type || '?'));
      if (MODE === 'host') { hostInbound(msg); return; }
      // 客人：大厅状态自己画（对局页没有独立大厅）
      if (msg.type === 'snapshot' && msg.data && panel) {
        var sn = msg.data;
        var t = panel.querySelector('.p2p-title');
        if (t) t.textContent = 'P2P 客人 · ' + (sn.phase || '?') + ' · ' +
          (sn.currentSeat === mySeat ? '轮到你' : '等待座位' + ((sn.currentSeat | 0) + 1));
      }
      if (msg.type === 'request') {
        log('⇠ request ' + (msg.data && msg.data.kind) + ' seat' + (msg.data && msg.data.seat));
        if (msg.data && msg.data.seat === mySeat) {
          // 轮到我响应：弹窗由 request-ui 负责，这里把"请等待"关掉
          if (typeof setWaitingHostFlag === 'function') setWaitingHostFlag(false);
        }
      }
      if (msg.type === 'error') showError((msg.data && msg.data.code) || '?', (msg.data && msg.data.msg) || '');
      if (msg.type === 'roomState' && msg.data) {
        if (typeof msg.data.you === 'number') mySeat = msg.data.you;
        renderLobbyPanel(msg.data);
      }
      if (msg.type === 'gameStart' && panel) panel.style.display = 'none';
      toUI(msg);
    };
    dc.onclose = function () { log('对方已断开'); };
  }
  function send(obj) {
    if (dc && dc.readyState === 'open') {
      try { dc.send(JSON.stringify(obj)); if (obj.type !== 'snapshot') log('⇢ ' + (obj.type || '?')); return true; } catch (e) {}
    }
    log('⇢ ' + (obj.type || '?') + '（通道未就绪，丢弃）');
    return false;
  }

  function waitIce(p) {
    return new Promise(function (res) {
      if (p.iceGatheringState === 'complete') { res(); return; }
      var done = false;
      p.onicegatheringstatechange = function () { if (p.iceGatheringState === 'complete' && !done) { done = true; res(); } };
      setTimeout(function () { if (!done) { done = true; res(); } }, 4000);
    });
  }
  function packCode(obj) { return btoa(unescape(encodeURIComponent(JSON.stringify(obj)))); }
  function unpackCode(str) {
    var s = String(str || '').trim().replace(/\s+/g, '');
    return JSON.parse(decodeURIComponent(escape(atob(s))));
  }

  function rtcConfig() {
    return {
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun.cloudflare.com:3478' }
      ]
    };
  }

  /* ============================================================ 房主模式 */
  var host = null, peerSeat = 1, pendingStartRender = false;
  var mySeat = 0;                       // 我的座位（房主固定 0；客人在 roomState 里更新）

  function hostInbound(msg) {
    if (!msg || !msg.type) return;
    // 客人的消息统一盖上它的座位号
    var data = Object.assign({}, msg.data || {});
    if (msg.type === 'hello') {
      var r = host.handle({ type: 'hello', data: data });
      if (r && r.ok) { peerSeat = r.seat; data.seat = peerSeat; renderHostLobby(); }
      else log('客人进房失败：' + (r && r.code));
      return;
    }
    data.seat = peerSeat;
    var res = host.handle({ type: msg.type, data: data });
    if (msg.type === 'intent' || msg.type === 'answer') {
      log('[客人] ' + msg.type + ' ' + (data.kind || '') + ' → ' +
        (res && res.ok ? 'ok' : ((res && res.code) || 'err') + (res && res.msg ? '：' + res.msg : '')));
    }
    if (res && res.ok === false) {
      send({ v: 1, type: 'error', data: { code: res.code || 'ILLEGAL', msg: res.msg || res.code || '操作被拒绝' } });
    }
    if (!pendingStartRender) renderHostLobby();
  }

  function outbound(str) {
    var msg; try { msg = JSON.parse(str); } catch (e) { return; }
    // 房主 UI 发的消息 = 0 号座位
    var data = Object.assign({}, msg.data || {});
    if (msg.type === 'hello') { openUIHostSelf(); return; }
    data.seat = 0;
    var res = host.handle({ type: msg.type, data: data });
    if (res && res.ok === false) {
      toUI({ v: 1, type: 'error', data: { code: res.code || 'ILLEGAL', msg: res.msg || res.code } });
    }
  }

  function openUIHostSelf() {
    // 房主点"连接"时：本地直接算已连接（没有网络层）
    openUI();
    if (host.state === 'lobby') renderHostLobby();
  }


  /* --------------------------------------------------- 显眼的错误横幅 */
  var errBanner = null, errTimer = null;
  function showError(code, msg) {
    if (!errBanner) {
      errBanner = el('div');
      errBanner.style.cssText = 'position:fixed;left:50%;top:8px;transform:translateX(-50%);z-index:6000;' +
        'background:rgba(70,14,14,0.97);border:2px solid #ff6b6b;color:#ffd6d6;padding:10px 16px;' +
        'border-radius:10px;font-size:0.86rem;max-width:92vw;box-shadow:0 10px 26px rgba(0,0,0,0.6);display:none';
      document.body.appendChild(errBanner);
    }
    errBanner.textContent = '⚠ ' + (code || '出错') + (msg ? '：' + msg : '');
    errBanner.style.display = 'block';
    if (errTimer) clearTimeout(errTimer);
    errTimer = setTimeout(function () { if (errBanner) errBanner.style.display = 'none'; }, 8000);
    log('⚠ ' + (code || '') + ' ' + (msg || ''));
  }

  /* ------------------------------------------------- 双方共用的大厅面板 */
  var lastRS = null, logOpen = true;

  function generalOptions(selected) {
    var sel = document.createElement('select');
    sel.style.cssText = 'padding:6px 8px;background:#0d170d;color:#d8e6d8;border:1px solid #3c523c;border-radius:8px';
    var G = window.EvoData && window.EvoData.GENERALS ? window.EvoData.GENERALS : {};
    Object.keys(G).forEach(function (k) {
      var def = G[k];
      var o = document.createElement('option');
      o.value = k;
      o.textContent = (def.name || k) + '（' + (isFinite(def.hp) ? def.hp : '∞') + '）';
      if (k === selected) o.selected = true;
      sel.appendChild(o);
    });
    return sel;
  }

  function mySeatInfo(rs) {
    var you = (typeof rs.you === 'number') ? rs.you : 0;
    return rs.seats.find(function (x) { return x.seat === you; }) || null;
  }

  function renderLobbyPanel(rs) {
    if (!rs || !bodyEl) return;
    lastRS = rs;
    if (rs.state === 'playing') {
      // 开局了：大厅部分收起，但保留一个可折叠的状态条（否则出错码/日志全看不见）
      if (panel) {
        panel.style.display = '';
        panel.style.left = '10px';
        panel.style.top = 'auto';
        panel.style.bottom = '10px';
        panel.style.transform = 'none';
        panel.style.maxWidth = 'min(460px, 92vw)';
        panel.style.padding = '8px 10px';
        panel.style.pointerEvents = 'none';           // 不挡牌桌点击
        if (logEl) logEl.style.pointerEvents = 'auto';
        // 注意：子节点必须"追加之后再开"，否则新加的按钮点不动
      }
      clearBody();
      var st = row();
      st.appendChild(btn('复制诊断', function () {
        var api = E._internal;
        var dump = {
          role: MODE, status: api && api.statusLine ? api.statusLine() : null,
          pending: MODE === 'host' && host ? host.hasPending() : null,
          players: (function () {
            try { return (E._internals.players || []).map(function (q) { return { seat: q.id + 1, hp: q.hp, hand: (q.hand || []).length, chained: (E._internals.chained || []).indexOf(q.id) !== -1 }; }); } catch (e) { return null; }
          })(),
          dc: dc ? dc.readyState : 'none',
          log: logEl ? logEl.textContent.slice(-700) : '',
          gameLog: (E._render && E._render.logTail) ? E._render.logTail(24) : ''
        };
        var text = JSON.stringify(dump);
        try { navigator.clipboard.writeText(text); log('已复制'); } catch (e) { log(text); }
      }));
      st.appendChild(btn('P2P 日志 ' + (logOpen ? '▾' : '▸'), function () {
        logOpen = !logOpen;
        logEl.style.display = logOpen ? '' : 'none';
        if (lastRS) renderLobbyPanel(lastRS);
      }));
      bodyEl.appendChild(st);
      st.style.pointerEvents = 'auto';
      if (!logOpen) logEl.style.display = 'none';
      return;
    }
    if (panel) {
      panel.style.display = '';
      panel.style.pointerEvents = 'auto';
      panel.style.left = '50%';
      panel.style.top = '16px';
      panel.style.bottom = 'auto';
      panel.style.transform = 'translateX(-50%)';
      panel.style.maxWidth = 'min(720px,92vw)';
    }
    clearBody();
    var connected = !!(dc && dc.readyState === 'open');

    // 标题行
    bodyEl.appendChild(el('div', null,
      '房间码 ' + (rs.roomId || '') + '　' + (connected ? '【已连上对手】' : '【等待对手连接…】')));

    // 座位列表
    var list = el('div');
    list.style.cssText = 'margin:6px 0;line-height:1.7';
    (rs.seats || []).forEach(function (x) {
      var mark = x.seat === rs.hostSeat ? '（房主）' : '';
      list.appendChild(el('div', null,
        '座位' + (x.seat + 1) + ' ' + x.name + mark + '　武将：' + (x.generalId || '白板') + '　' + (x.ready ? '✔ 已准备' : '未准备')));
    });
    bodyEl.appendChild(list);

    // 我的武将 + 准备
    var me = mySeatInfo(rs);
    var r = row();
    r.appendChild(el('span', null, '我的武将：'));
    var sel = generalOptions(me ? me.generalId : '白板');
    sel.onchange = function () {
      if (MODE === 'host') {
        host.handle({ type: 'pickGeneral', data: { seat: 0, generalId: sel.value } });
        renderHostLobby();
      } else {
        send({ v: 1, type: 'pickGeneral', data: { generalId: sel.value } });
        log('已选择武将：' + sel.value + '（换将要重新准备）');
      }
    };
    r.appendChild(sel);
    var readyBtn = btn(me && me.ready ? '取消准备' : '准备', function () {
      var next = !(me && me.ready);
      if (MODE === 'host') {
        host.handle({ type: 'ready', data: { seat: 0, ready: next } });
        renderHostLobby();
      } else {
        send({ v: 1, type: 'ready', data: { ready: next } });
        log(next ? '已发送「准备」' : '已取消准备');
      }
    });
    readyBtn.disabled = !connected && MODE === 'join';
    r.appendChild(readyBtn);

    // 房主：开始对局
    if (MODE === 'host') {
      var canStart = (rs.seats || []).length >= 2 && (rs.seats || []).every(function (x) { return x.ready; });
      var startBtn = btn('开始对局', function () {
        var res = host.start();
        if (!res.ok) log('开始失败：' + (res.msg || res.code));
        else renderLobbyPanel(host.roomStatePayload());
      });
      startBtn.disabled = !canStart;
      r.appendChild(startBtn);
    }
    bodyEl.appendChild(r);

    if (MODE === 'join' && !connected) bodyEl.appendChild(el('div', null, '等待与房主建立连接…'));

    // 诊断：状态行 + 一键 dump（排查"点了没效果"）
    if (MODE === 'host') {
      var diag = row();
      diag.appendChild(btn('复制诊断', function () {
        var api = E._internal;
        var dump = {
          role: 'host', status: api.statusLine ? api.statusLine() : null,
          pending: host.hasPending(), peerSeat: peerSeat, dc: dc ? dc.readyState : 'none',
          frames: logEl ? logEl.textContent.slice(-800) : ''
        };
        var text = JSON.stringify(dump);
        try { navigator.clipboard.writeText(text); log('诊断已复制到剪贴板'); } catch (e) { log(text); }
      }));
      diag.appendChild(btn('诊断', function () {
        var api = E._internal;
        var info = {
          mode: MODE, engineStarted: api.isGameStarted ? api.isGameStarted() : null,
          status: api.statusLine ? api.statusLine() : null,
          pending: host.hasPending(), peerSeat: peerSeat,
          dcState: dc ? dc.readyState : 'none',
          mySeat: 0, seats: host.seats.length
        };
        log('[诊断] ' + JSON.stringify(info));
      }));
      bodyEl.appendChild(diag);
    } else {
      var diag2 = row();
      diag2.appendChild(btn('诊断', function () {
        var info = {
          mode: MODE, mySeat: mySeat, dcState: dc ? dc.readyState : 'none',
          snapSeat: (E.snapshotFor ? (function () { try { var sn = E.snapshotFor(mySeat); return sn ? { started: sn.started, cur: sn.currentSeat, phase: sn.phase } : null; } catch (e) { return 'err'; } })() : null)
        };
        log('[诊断] ' + JSON.stringify(info));
      }));
      bodyEl.appendChild(diag2);
    }
  }

  function renderHostLobby() {
    if (!host) return;
    var rs = host.roomStatePayload();
    rs.you = 0;
    renderLobbyPanel(rs);
  }

  function startHost() {
    ui('零服务器联机 · 房主');
    host = P2P.createHost({
      engine: E,
      code: 'R' + Math.floor(Math.random() * 90000 + 10000),
      maxSeats: 2,
      hostName: '房主',
      deliver: function (frame, seat) {
        // 发给房主自己
        // 房主的座位可能被【逍遙】换掉，所以不能写死 0：
        //   2 人局里"不是客人的那个座位"就是房主自己
        if (seat === null || seat !== peerSeat) toUI(frame);
        // 发给客人
        if (seat === null || seat === peerSeat) send(frame);
      }
    });
    if (E._render && E._render.setMySeat) E._render.setMySeat(0);   // 房主 = 0 号座位
    // 引擎结算异常 → 红幅 + 日志（以前会被 setTimeout 吞掉）
    if (E.io) E.io.onError = function (err) { showError('出牌结算异常', err && err.message ? err.message : String(err)); };
    openUIHostSelf();
    renderHostLobby();
    // 对局中：把状态写进面板标题（谁在操作、什么阶段）
    setInterval(function () {
      if (!panel || !host || host.state !== 'playing') return;
      try {
        var sn = host.snapshotFor(0);
        var t = panel.querySelector('.p2p-title');
        if (t) t.textContent = 'P2P 房主 · ' + (sn.phase || '?') + ' · ' +
          (sn.currentSeat === 0 ? '轮到你' : '等待座位' + (sn.currentSeat + 1)) +
          (host.hasPending() ? ' · ⏳有询问未答' : '');
      } catch (e) {}
    }, 800);

    clearBody();
    bodyEl.appendChild(el('div', null, '① 点"生成邀请码"→ 复制给朋友'));
    var codeArea = area('生成后这里会出现邀请码', true);
    var r1 = row();
    r1.appendChild(btn('生成邀请码', function () {
      pc = new RTCPeerConnection(rtcConfig());
      attachChannel(pc.createDataChannel('evosha'));
      pc.createOffer().then(function (off) { return pc.setLocalDescription(off); })
        .then(function () { return waitIce(pc); })
        .then(function () {
          codeArea.value = packCode({ type: 'offer', sdp: pc.localDescription });
          log('邀请码已生成，发给朋友');
        })
        .catch(function (e) { log('生成失败：' + e.message); });
    }));
    r1.appendChild(btn('复制', function () { codeArea.select(); document.execCommand('copy'); log('已复制'); }));
    bodyEl.appendChild(r1);
    bodyEl.appendChild(codeArea);

    bodyEl.appendChild(el('div', null, '② 把朋友回传的"应答码"粘贴到这里 → 点连接'));
    var ansArea = area('粘贴朋友的应答码');
    var r2 = row();
    r2.appendChild(btn('连接', function () {
      try {
        var obj = unpackCode(ansArea.value);
        if (!pc) { log('请先生成邀请码'); return; }
        // ★ 信令状态检查：重复点"连接"或用旧应答码会报
        //   "Called in wrong state: stable"
        if (pc.signalingState === 'stable' && pc.remoteDescription) {
          showError('已经连接过了', '如果要重新连接，请点「重置连接」后重新交换邀请码');
          return;
        }
        if (pc.signalingState !== 'have-local-offer') {
          showError('邀请码已失效', '当前信令状态是「' + pc.signalingState + '」，请点「重置连接」重新生成邀请码');
          return;
        }
        log('信令状态：' + pc.signalingState + ' → 设置应答');
        pc.setRemoteDescription(new RTCSessionDescription(obj.sdp))
          .then(function () { log('应答已设置（' + pc.signalingState + '），等待点对点连接…'); })
          .catch(function (e) {
            log('连接失败：' + e.message);
            showError('连接失败', '多半是应答码与当前邀请码不匹配，请「重置连接」后重来一次');
          });
      } catch (e) { log('应答码格式不对'); }
    }));
    r2.appendChild(btn('重置连接', function () {
      try { if (pc) pc.close(); } catch (e) {}
      pc = null; dc = null;
      codeArea.value = ''; ansArea.value = '';
      log('已重置连接，请重新点「生成邀请码」');
    }));
    r2.appendChild(btn('信令状态', function () {
      log('pc=' + (pc ? pc.signalingState : 'null') + ' dc=' + (dc ? dc.readyState : 'null') +
        ' 本地=' + (pc && pc.localDescription ? '有' : '无') + ' 远端=' + (pc && pc.remoteDescription ? '有' : '无'));
    }));
    bodyEl.appendChild(r2);
    bodyEl.appendChild(ansArea);
  }

  /* ============================================================ 客人模式 */
  function outboundJoin(str) {
    try { send(JSON.parse(str)); } catch (e) {}
  }

  function startJoin() {
    ui('零服务器联机 · 加入');
    bodyEl.appendChild(el('div', null, '① 粘贴房主给的"邀请码" → 点"生成应答码"'));
    var offerArea = area('粘贴房主的邀请码');
    var answerArea = area('生成后把这段发回给房主', true);
    var r1 = row();
    r1.appendChild(btn('生成应答码', function () {
      try {
        if (pc && pc.signalingState !== 'stable' && pc.signalingState !== 'closed') {
          showError('已经生成过了', '请先点「重置连接」，再粘贴新的邀请码');
          return;
        }
        var obj = unpackCode(offerArea.value);
        try { if (pc) pc.close(); } catch (e) {}
        pc = new RTCPeerConnection(rtcConfig());
        pc.ondatachannel = function (ev) { attachChannel(ev.channel); };
        pc.setRemoteDescription(new RTCSessionDescription(obj.sdp))
          .then(function () { return pc.createAnswer(); })
          .then(function (ans) { return pc.setLocalDescription(ans); })
          .then(function () { return waitIce(pc); })
          .then(function () {
            answerArea.value = packCode({ type: 'answer', sdp: pc.localDescription });
            log('应答码已生成，发回给房主');
          })
          .catch(function (e) { log('生成失败：' + e.message); });
      } catch (e) { log('邀请码格式不对'); }
    }));
    r1.appendChild(btn('复制', function () { answerArea.select(); document.execCommand('copy'); log('已复制'); }));
    r1.appendChild(btn('重置连接', function () {
      try { if (pc) pc.close(); } catch (e) {}
      pc = null; dc = null;
      offerArea.value = ''; answerArea.value = '';
      log('已重置，请重新粘贴房主的邀请码');
    }));
    bodyEl.appendChild(r1);
    bodyEl.appendChild(offerArea);
    bodyEl.appendChild(el('div', null, '② 把上面这段发回房主，等房主点"连接"'));
    bodyEl.appendChild(answerArea);
  }

  /* ------------------------------------------------------------- 启动 */
  if (MODE === 'host') { outbound = function (s) { outboundHostReal(s); }; }
  function outboundHostReal(str) {
    var msg; try { msg = JSON.parse(str); } catch (e) { return; }
    if (msg.type === 'hello') { openUIHostSelf(); return; }
    var data = Object.assign({}, msg.data || {});
    data.seat = 0;
    var res = host.handle({ type: msg.type, data: data });
    if (msg.type === 'intent') log('[房主] intent ' + (data.kind || '') + ' → ' +
      (res && res.ok ? 'ok' : ((res && res.code) || 'err') + (res && res.msg ? '：' + res.msg : '')));
    // 自检：受理后 900ms 核对"牌是否离手 / 目标体力是否变化"，把结果写进日志
    if (res && res.ok && data.kind === 'playCard' && data.uid) {
      (function (uid, targets) {
        var hpBefore = {};
        try { (E._internals.players || []).forEach(function (q) { hpBefore[q.id] = q.hp; }); } catch (e) {}
        setTimeout(function () {
          try {
            var stillThere = (E._internals.players || []).some(function (q) {
              return (q.hand || []).some(function (c) { return c.uid === uid; });
            });
            var hpNow = (E._internals.players || []).map(function (q) {
              var delta = (hpBefore[q.id] === undefined) ? '' : ('(' + hpBefore[q.id] + '→' + q.hp + ')');
              return '座位' + (q.id + 1) + ':' + q.hp + delta;
            }).join(' ');
            if (stillThere) {
              showError('未生效', '牌还在手里；状态：' + E._internal.statusLine());
            } else {
              log('[核对] 牌已离手，目标=' + JSON.stringify(targets || []) + ' 体力 ' + hpNow +
                ' 弃牌堆=' + (E._internals.discard || []).length);
            }
          } catch (e) { log('[核对] 失败：' + e.message); }
        }, 900);
      })(data.uid, data.targetSeats);
    }
    if (res && res.ok === false) {
      showError(res.code || 'ILLEGAL', res.msg || '');
    }
    if (host && host.state === 'lobby') renderHostLobby();
  }
  if (MODE === 'join') { outbound = outboundJoin; }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { (MODE === 'host' ? startHost : startJoin)(); });
  } else {
    (MODE === 'host' ? startHost : startJoin)();
  }
})();

