/* ===== client/request-ui.js ===== */
// ==========================================================================
//  client/request-ui.js —— 联机询问弹窗（外观与单机版完全一致）
//
//  单机版的询问框是 .response-modal + .response-cards + .response-card，
//  濒死是 .dying-modal —— 这里复用同一套 class，视觉/交互与单机版一致，
//  只是把"点选结果"通过 answer 发回服务端。
//
//  处理 11 种 kind：
//    choice / number / multiSelect / show / response / discardFromHand
//    pickFromPool / pickOwnCard / dying / reorderTop / pickFaceDown
// ==========================================================================
(function (root) {
  'use strict';

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function byUid(top, hand, uid) {
    var all = (top || []).concat(hand || []);
    for (var i = 0; i < all.length; i++) if (all[i] && all[i].uid === uid) return all[i];
    return null;
  }

  function RequestUI(net) {
    this.net = net;
    this.box = null;
    this.body = null;
    this.current = null;
    this.deadline = null;
    this.deadlineTimer = null;
    this.onAnswer = null;
  }

  /* ------------------------------------------------------------- 基础容器 */
  RequestUI.prototype._open = function (title, opts) {
    this.close();
    opts = opts || {};
    var modal = document.createElement('div');
    modal.className = opts.dying ? 'dying-modal' : 'response-modal';
    if (opts.minWidth) modal.style.minWidth = opts.minWidth;

    modal.appendChild(el('h3', null, title || '请选择'));
    if (opts.para) modal.appendChild(el('p', null, opts.para));

    var body = el('div');
    modal.appendChild(body);

    var cd = el('div', null, '');
    cd.style.cssText = 'font-size:0.78rem;color:#9fb89f;margin-top:10px;';
    modal.appendChild(cd);

    document.body.appendChild(modal);
    this.box = modal;
    this.body = body;
    this.cd = cd;

    var self = this;
    if (this.deadlineTimer) { clearInterval(this.deadlineTimer); this.deadlineTimer = null; }
    var tick = function () {
      var left = Math.max(0, Math.round((self.deadline - Date.now()) / 1000));
      cd.textContent = left > 0 ? ('还剩 ' + left + ' 秒（超时系统自动代答）') : '已超时，等待服务端处理…';
      cd.style.color = left <= 3 ? '#ff8a6a' : '#9fb89f';
      if (left <= 0 && self.deadlineTimer) { clearInterval(self.deadlineTimer); self.deadlineTimer = null; }
    };
    if (this.deadline) { this.deadlineTimer = setInterval(tick, 250); tick(); }
    return modal;
  };

  RequestUI.prototype.close = function () {
    if (this.box && this.box.parentNode) this.box.parentNode.removeChild(this.box);
    this.box = null;
    if (this.deadlineTimer) { clearInterval(this.deadlineTimer); this.deadlineTimer = null; }
  };

  RequestUI.prototype._answer = function (value) {
    var req = this.current;
    this.current = null;
    this.close();
    if (typeof this.onAnswer === 'function') this.onAnswer(req, value);
    if (req && this.net && this.net.answer) this.net.answer(req.reqId, value);
    else console.warn('[request-ui] 没有待答请求，答案被丢弃', value);
  };

  // 单机版风格的按钮
  RequestUI.prototype._btn = function (label, fn, disabled) {
    var b = document.createElement('button');
    b.textContent = label;
    b.className = 'btn';
    b.style.margin = '6px 6px 0 0';
    if (disabled) b.disabled = true;
    b.onclick = fn;
    return b;
  };

  /* ------------------------------------------------------------------ 分发 */
  RequestUI.prototype.handle = function (req) {
    this.current = req;
    this.deadline = (req && typeof req.deadline === 'number') ? req.deadline : null;
    if (!req || typeof req.kind !== 'string') { this._answer(null); return; }
    var self = this;
    var p = req.payload || {};
    var kind = req.kind;
    var title = p.title || '请选择';

    /* ---------- 选项按钮（choice） ---------- */
    if (kind === 'choice') {
      this._open(title);
      var opts = p.options || [];
      if (!opts.length) { this._answer(null); return; }
      var wrap = el('div', 'response-cards');
      opts.forEach(function (o, i) {
        var b = el('div', 'response-card', o.label);
        b.onclick = function () { self._answer({ optionIndex: i }); };
        wrap.appendChild(b);
      });
      this.body.appendChild(wrap);
      this.body.appendChild(this._btn('取消', function () { self._answer(null); }));
      return;
    }

    /* ---------- 数字（number） ---------- */
    if (kind === 'number') {
      this._open(title, { para: '选择数量（' + p.min + '~' + p.max + '）' });
      var wrapN = el('div', 'response-cards');
      for (var n = (p.min || 0); n <= (p.max || 0); n++) {
        (function (val) {
          var b = el('div', 'response-card', String(val));
          b.onclick = function () { self._answer(val); };
          wrapN.appendChild(b);
        })(n);
      }
      this.body.appendChild(wrapN);
      this.body.appendChild(this._btn('取消', function () { self._answer(null); }));
      return;
    }

    /* ---------- 濒死（dying） ---------- */
    if (kind === 'dying') {
      this._open('你进入濒死状态！', { dying: true, para: '当前体力: ' + (p.hp === undefined ? '?' : p.hp) });
      var mk = function (label, val, enabled) {
        var b = document.createElement('button');
        b.textContent = label;
        b.disabled = !enabled;
        b.onclick = function () { self._answer(val); };
        self.body.appendChild(b);
      };
      mk('使用桃回复1体力', 'tao', p.canTao !== false);
      mk('使用酒回复1体力', 'jiu', p.canJiu !== false);
      mk('放弃', 'giveup', true);
      return;
    }

    /* ---------- 选牌类（单选点牌即提交；多选按确定） ---------- */
    if (kind === 'response' || kind === 'show' || kind === 'multiSelect' ||
        kind === 'discardFromHand' || kind === 'pickFromPool' || kind === 'pickOwnCard') {
      var multi = (kind === 'multiSelect');
      var anyCount = multi && (p.any === true || p.count === -1);   // 任意张（万叶/文澜）
      var need = multi ? (anyCount ? Infinity : (p.count || 1)) : 1;
      var para =
        kind === 'response' ? ('请选择一张牌打出（或放弃）' + ((p.names && p.names.length) ? '：需要【' + p.names.join('/') + '】' : '')) :
        kind === 'show' ? '请选择一张手牌展示' :
        kind === 'discardFromHand' ? '请选择一张手牌弃置（或放弃）' :
        kind === 'pickFromPool' ? '从亮出的牌中选一张' :
        kind === 'pickOwnCard' ? '请选择一张手牌' :
        (anyCount ? '请选择任意张牌（至少 0 张）' : ('请选择 ' + need + ' 张牌'));
      this._open(title, { para: para });

      var picked = [];
      var confirmBtn = null;
      var cards = p.cards || [];
      var wrapC = el('div', 'response-cards');
      if (!cards.length) wrapC.appendChild(el('div', 'response-card', '没有可选的牌'));
      cards.forEach(function (c) {
        var chip = el('div', 'response-card',
          (c.suit || '') + (c.point || '') + ' ' + (c.name || ''));
        chip.onclick = function () {
          if (multi) {
            var idx = picked.indexOf(c.uid);
            if (idx === -1) { if (picked.length < need) picked.push(c.uid); }
            else picked.splice(idx, 1);
            chip.classList.toggle('multi-selected', picked.indexOf(c.uid) !== -1);
            // 任意张：确定按钮永远可点；固定张数：必须刚好选够才能确定
            if (confirmBtn) confirmBtn.disabled = anyCount ? false : (picked.length !== need);
          } else {
            self._answer(c.uid);       // 单选：点牌立即提交
          }
        };
        wrapC.appendChild(chip);
      });
      this.body.appendChild(wrapC);

      if (multi) {
        // 任意张：一开始就可点；固定张数：选够之前禁用
        confirmBtn = this._btn('确定', function () { self._answer(picked.slice()); }, anyCount ? false : (need > 0));
        this.body.appendChild(confirmBtn);
      }
      var cancelLabel = kind === 'response' ? '放弃' : (kind === 'show' ? '关闭' : '取消');
      this.body.appendChild(this._btn(cancelLabel, function () { self._answer(null); }));
      return;
    }

    /* ---------- 排序（reorderTop：尽瘁 / 星魂步骤1） ---------- */
    if (kind === 'reorderTop') {
      var top = p.top || [];
      var hand = p.hand || [];
      this._open(title, {
        para: (p.allowHandSwap ? '点两张牌交换位置（牌堆顶 ↔ 手牌也可以换），排好后点确认。' : '点两张牌交换位置，排好后点确认。') + (p.allowBottom ? ' 点牌上的「↓」可把它放到牌堆底。' : ''),
        minWidth: '620px'
      });
      var order = top.map(function (c) { return c.uid; });
      var bottom = [];
      var pickedIdx = [];
      var zone = el('div', 'response-cards');
      var zoneB = el('div', 'response-cards');
      var labelB = el('p', null, '');
      var drawBottom = function () {
        zoneB.innerHTML = '';
        labelB.textContent = '';
        if (!bottom.length) { labelB.style.display = 'none'; zoneB.style.display = 'none'; return; }
        labelB.style.display = '';
        zoneB.style.display = '';
        labelB.textContent = '—— 牌堆底（左为最底，点击可移回牌堆顶）——';
        bottom.forEach(function (uid, i) {
          var c = byUid(top, hand, uid);
          var chip = el('div', 'response-card',
            (c && c.suit || '') + (c && c.point || '') + ' ' + (c && c.name || ''));
          chip.onclick = function () {
            order.push(uid);
            bottom.splice(i, 1);
            pickedIdx = [];
            drawTop(); drawBottom();
          };
          zoneB.appendChild(chip);
        });
      };
      var drawTop = function () {
        zone.innerHTML = '';
        order.forEach(function (uid, i) {
          var c = byUid(top, hand, uid);
          var chip = el('div', 'response-card' + (pickedIdx.indexOf(i) !== -1 ? ' multi-selected' : ''),
            (i + 1) + '. ' + ((c && c.suit) || '') + ((c && c.point) || '') + ' ' + ((c && c.name) || '?'));
          if (p.allowBottom) {
            var b = el('span', 'ec-rt-to-bottom', ' ↓');
            b.onclick = function (ev) {
              ev.stopPropagation();
              bottom.push(uid);
              order.splice(i, 1);
              pickedIdx = [];
              drawTop(); drawBottom();
            };
            chip.appendChild(b);
          }
          chip.onclick = function () {
            var pos = pickedIdx.indexOf(i);
            if (pos !== -1) { pickedIdx.splice(pos, 1); drawTop(); return; }
            pickedIdx.push(i);
            if (pickedIdx.length === 2) {
              var a = pickedIdx[0], b = pickedIdx[1];
              var t = order[a]; order[a] = order[b]; order[b] = t;
              pickedIdx = [];
            }
            drawTop();
          };
          zone.appendChild(chip);
        });
      };
      this.body.appendChild(zone);
      drawTop();
      if (p.allowBottom) {
        this.body.appendChild(labelB);
        this.body.appendChild(zoneB);
        drawBottom();
      }
      if (p.allowHandSwap && hand.length) {
        this.body.appendChild(el('p', null, '—— 你的手牌（先选一个牌堆顶位置，再点手牌即可交换）——'));
        var zoneH = el('div', 'response-cards');
        hand.forEach(function (c) {
          var inTop = order.indexOf(c.uid) !== -1;
          var chip = el('div', 'response-card' + (inTop ? ' multi-selected' : ''),
            (c.suit || '') + (c.point || '') + ' ' + (c.name || '') + (inTop ? '（已在顶）' : ''));
          chip.onclick = function () {
            if (inTop || !pickedIdx.length) return;
            order[pickedIdx[0]] = c.uid;
            pickedIdx = [];
            drawTop();
          };
          zoneH.appendChild(chip);
        });
        this.body.appendChild(zoneH);
      }
      this.body.appendChild(this._btn('确认', function () { self._answer({ order: order.slice(), bottom: bottom.slice() }); }));
      return;
    }

    /* ---------- 盲选（pickFaceDown：星魂步骤2） ---------- */
    if (kind === 'pickFaceDown') {
      var need2 = p.need || 1;
      this._open(title, { para: '请选择 ' + need2 + ' 张（看不见牌面）', minWidth: '600px' });
      var chosen = [];
      var confirm2 = null;
      var zone2 = el('div');
      var render2 = function () {
        zone2.innerHTML = '';
        var mkPile = function (label, count, source) {
          if (!count) return;
          zone2.appendChild(el('p', null, label + '（' + count + ' 张）'));
          var line = el('div', 'response-cards');
          for (var i = 0; i < count; i++) {
            (function (idx) {
              var on = chosen.some(function (x) { return x.source === source && x.idx === idx; });
              var chip = el('div', 'response-card' + (on ? ' multi-selected' : ''), '牌背');
              chip.onclick = function () {
                var at = chosen.findIndex(function (x) { return x.source === source && x.idx === idx; });
                if (at === -1) { if (chosen.length < need2) chosen.push({ source: source, idx: idx }); }
                else chosen.splice(at, 1);
                if (confirm2) confirm2.disabled = chosen.length !== need2;
                render2();
              };
              line.appendChild(chip);
            })(i);
          }
          zone2.appendChild(line);
        };
        mkPile('对手手牌', p.handCount || 0, 'hand');
        mkPile('牌堆顶', p.topCount || 0, 'top');
      };
      this.body.appendChild(zone2);
      render2();
      confirm2 = this._btn('确认', function () { self._answer(chosen.slice()); }, true);
      this.body.appendChild(confirm2);
      this.body.appendChild(this._btn('不选', function () { self._answer([]); }));
      return;
    }

    // 未知类型：直接回 null，避免服务端卡住
    this._answer(null);
  };

  root.EvoRequestUI = RequestUI;
})(typeof window !== 'undefined' ? window : this);

