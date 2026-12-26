/* ===== client/solo-test.js ===== */
// ==========================================================================
//  武将单挑测试：后台快速模拟两武将 AI 对决（无动画），输出比分，可逐局回放。
//  依赖 shared/engine.js 暴露的 EvoEngine（_internal 里的 fastSim / soloEndRule / setRng）
//  以及 shared/rng.js 的 EvoRng.createRng(seed)。单机设置面板里的「武将单挑测试」按钮入口。
// ==========================================================================
(function () {
    'use strict';
    if (window.__EVO_ONLINE__) return;   // 联机模式下不显示这个入口

    var STYLE = ''
        + '.solo-test-modal{position:fixed;left:0;top:0;width:100%;height:100%;background:rgba(0,0,0,.72);z-index:400;display:flex;justify-content:center;align-items:center;}'
        + '.solo-test-panel{width:min(760px,94vw);max-height:92vh;overflow:auto;background:#223022;border:2px solid var(--gold);border-radius:20px;padding:22px 26px;color:#f0ead6;box-shadow:0 18px 60px rgba(0,0,0,.6);}'
        + '.solo-test-panel h2{margin:0 0 8px;color:var(--gold);text-align:center;letter-spacing:2px;}'
        + '.solo-test-hint{margin:0 0 14px;color:#c9c2a8;font-size:13px;text-align:center;}'
        + '.solo-test-row{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:10px 0;}'
        + '.solo-test-row label{display:flex;align-items:center;gap:6px;font-size:14px;}'
        + '.solo-test-row select{background:#162116;color:#f0ead6;border:1px solid #5a6b4a;border-radius:8px;padding:6px 8px;max-width:190px;}'
        + '.solo-test-row .btn{border:1px solid #d7b25a;border-radius:999px;padding:6px 16px;background:#33432f;color:#f0ead6;cursor:pointer;font-size:14px;}'
        + '.solo-test-row .btn:hover{background:#3f5439;}'
        + '.solo-test-row .btn.active{background:#c9a227;color:#1a1a1a;font-weight:700;}'
        + '.solo-test-row .btn:disabled{opacity:.45;cursor:default;}'
        + '.solo-test-row .btn.primary{background:#c9a227;color:#1a1a1a;font-weight:700;}'
        + '.solo-test-progress{font-size:14px;color:#e8dcb0;margin:10px 0 4px;min-height:20px;}'
        + '.solo-test-score{display:flex;align-items:center;justify-content:center;gap:14px;font-size:20px;font-weight:700;padding:10px 0;border-top:1px solid #415238;border-bottom:1px solid #415238;margin:6px 0 10px;min-height:28px;}'
        + '.solo-test-score .a{color:#8ecdf2;} .solo-test-score .b{color:#f29a8e;} .solo-test-score .draw{font-size:14px;color:#c9c2a8;font-weight:400;}'
        + '.solo-test-results{display:flex;flex-direction:column;gap:4px;max-height:34vh;overflow:auto;font-size:13px;}'
        + '.solo-test-result{display:flex;align-items:center;gap:10px;padding:4px 8px;border-radius:8px;background:rgba(255,255,255,.03);}'
        + '.solo-test-result .idx{color:#9aa88a;width:56px;flex:none;} .solo-test-result .win{flex:1;}'
        + '.solo-test-result .btn{border:1px solid #7a8a66;border-radius:999px;padding:2px 10px;background:#2c3a2a;color:#f0ead6;cursor:pointer;font-size:12px;}'
        + '.solo-test-result .btn:hover{background:#3f5439;}'
        + '.solo-replay-bar{position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:350;display:none;align-items:center;gap:12px;background:rgba(20,30,20,.94);border:1px solid var(--gold);border-radius:999px;padding:8px 16px;color:#f0ead6;font-size:14px;box-shadow:0 6px 24px rgba(0,0,0,.5);}'
        + '.solo-replay-bar .btn{border:1px solid #d7b25a;border-radius:999px;padding:3px 12px;background:#33432f;color:#f0ead6;cursor:pointer;font-size:13px;}';

    function ready(fn) {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
        else fn();
    }

    ready(function () {
        if (!window.EvoEngine || !window.EvoData || !window.EvoRng) return;
        var btnEntry = document.getElementById('btnSoloTest');
        if (!btnEntry) return;

        var styleEl = document.createElement('style');
        styleEl.id = 'soloTestStyle';
        styleEl.textContent = STYLE;
        document.head.appendChild(styleEl);

        var modal = document.createElement('div');
        modal.id = 'soloTestModal';
        modal.className = 'solo-test-modal';
        modal.style.display = 'none';
        modal.innerHTML = ''
            + '<div class="solo-test-panel">'
            + '  <h2>武将单挑测试</h2>'
            + '  <div class="solo-test-hint">后台快速模拟两武将 AI 对决（无动画），结束后可逐局回放；回放按正常流程实时渲染，使用同一随机种子。</div>'
            + '  <div class="solo-test-row">'
            + '    <label>武将 A：<select id="soloGeneralA"></select></label>'
            + '    <span>VS</span>'
            + '    <label>武将 B：<select id="soloGeneralB"></select></label>'
            + '  </div>'
            + '  <div class="solo-test-row">局数：'
            + '    <button class="btn" data-count="1">×1</button>'
            + '    <button class="btn" data-count="10">×10</button>'
            + '    <button class="btn" data-count="100">×100</button>'
            + '  </div>'
            + '  <div class="solo-test-row">'
            + '    <button class="btn primary" id="soloStartBtn">开始测试</button>'
            + '    <button class="btn" id="soloCloseBtn">关闭</button>'
            + '  </div>'
            + '  <div class="solo-test-progress" id="soloProgress"></div>'
            + '  <div class="solo-test-score" id="soloScore"></div>'
            + '  <div class="solo-test-results" id="soloResults"></div>'
            + '</div>';
        document.body.appendChild(modal);

        var bar = document.createElement('div');
        bar.id = 'soloReplayBar';
        bar.className = 'solo-replay-bar';
        bar.innerHTML = '<span id="soloReplayText"></span>'
            + '<button class="btn" id="soloReplayStop">停止回放</button>';
        document.body.appendChild(bar);

        var el = function (id) { return document.getElementById(id); };
        var selA = el('soloGeneralA'), selB = el('soloGeneralB');
        var countBtns = modal.querySelectorAll('[data-count]');
        var chosenCount = 1;
        var state = { running: false, aborted: false, generals: null, count: 0, results: [], startMs: 0 };
        var replay = { running: false, endEvt: null, timer: null };

        // ── 填充武将下拉 ──
        var names = Object.keys(EvoData.GENERALS);
        function fillSelect(sel, def) {
            sel.innerHTML = '';
            names.forEach(function (n) {
                var o = document.createElement('option');
                var def_ = EvoData.GENERALS[n];
                o.value = n; o.textContent = n + '（' + (def_.startHp !== undefined ? def_.startHp : def_.hp) + '/' + (isFinite(def_.hp) ? def_.hp : '∞') + '）';
                sel.appendChild(o);
            });
            if (def && EvoData.GENERALS[def]) sel.value = def;
        }
        var pg = (EvoEngine._internal.getPvpGenerals && EvoEngine._internal.getPvpGenerals()) || [];
        fillSelect(selA, pg[0] || '武诸葛');
        fillSelect(selB, pg[1] || '戴维');

        function setCount(n) {
            chosenCount = n;
            for (var i = 0; i < countBtns.length; i++) countBtns[i].classList.toggle('active', parseInt(countBtns[i].dataset.count, 10) === n);
        }
        for (var i = 0; i < countBtns.length; i++) {
            countBtns[i].addEventListener('click', function () { if (!state.running) setCount(parseInt(this.dataset.count, 10)); });
        }
        setCount(1);

        function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

        function renderScore() {
            var a = state.generals ? state.generals[0] : selA.value;
            var b = state.generals ? state.generals[1] : selB.value;
            var wa = 0, wb = 0, draw = 0;
            state.results.forEach(function (r) {
                if (r.winnerName === a) wa++; else if (r.winnerName === b) wb++; else draw++;
            });
            el('soloScore').innerHTML = '<span class="a">' + a + '</span> ' + wa + ' : ' + wb + ' <span class="b">' + b + '</span>'
                + (draw ? ' <span class="draw">平局 ' + draw + '</span>' : '');
        }
        function renderResults() {
            var box = el('soloResults');
            box.innerHTML = '';
            state.results.forEach(function (r, idx) {
                var row = document.createElement('div');
                row.className = 'solo-test-result';
                row.innerHTML = '<span class="idx">第' + (idx + 1) + '局</span><span class="win">' + (r.winnerName || '平局') + ' 胜</span>'
                    + '<button class="btn" data-replay="' + idx + '">回放</button>';
                box.appendChild(row);
            });
            var btns = box.querySelectorAll('[data-replay]');
            for (var k = 0; k < btns.length; k++) {
                btns[k].addEventListener('click', function () {
                    if (state.running || replay.running) return;
                    replayGame(parseInt(this.dataset.replay, 10));
                });
            }
        }

        function openModal() {
            modal.style.display = 'flex';
            el('soloProgress').textContent = state.running ? el('soloProgress').textContent : '';
            renderScore();
            renderResults();
        }
        btnEntry.addEventListener('click', openModal);
        el('soloCloseBtn').addEventListener('click', function () {
            if (state.running) { state.aborted = true; return; }
            modal.style.display = 'none';
            // 后台跑完批次后，把设置面板重新显示出来
            var setup = document.getElementById('setupModal');
            if (setup && setup.style.display === 'none') setup.style.display = 'flex';
        });

        async function runBatch() {
            if (state.running || replay.running) return;
            var a = selA.value, b = selB.value;
            var count = chosenCount;
            state.running = true;
            state.aborted = false;
            state.generals = [a, b];
            state.count = count;
            state.results = [];
            state.startMs = performance.now();
            el('soloStartBtn').disabled = true;
            var I = EvoEngine._internal;
            I.setGameMode('ai');
            I.setPvpGenerals([a, b]);
            I.setSoloEndRule(true);
            I.setFastSim(true);

            var endEvt = null;
            var off = EvoEngine.on(function (evt) { if (evt && evt.t === 'soloEnd') endEvt = evt; });

            for (var i = 0; i < count; i++) {
                if (state.aborted) break;
                var seed = 'solo-' + Date.now().toString(36) + '-' + i + '-' + Math.random().toString(36).slice(2, 10);
                I.clearFastQueue();
                I.setRng(EvoRng.createRng(seed));
                endEvt = null;
                EvoEngine.initGame(2, '阵营一', 0, a);
                var deadline = performance.now() + 30000;
                while (!endEvt && performance.now() < deadline) await sleep(4);
                if (!endEvt) {
                    state.results.push({ seed: seed, winnerName: '超时', winnerSeat: -1 });
                    break;
                }
                state.results.push({ seed: seed, winnerName: endEvt.winnerGeneral || '平局', winnerSeat: endEvt.winnerSeat });
                var done = state.results.length;
                var elapsed = ((performance.now() - state.startMs) / 1000).toFixed(1);
                el('soloProgress').textContent = '已完成 ' + done + ' / ' + count + ' 局（用时 ' + elapsed + ' 秒）';
                renderScore();
                if (done % (count > 20 ? 5 : 1) === 0) renderResults();
                // 让页面有机会更新进度
                if (done % 2 === 0) await sleep(0);
            }
            off();
            I.clearFastQueue();
            I.setFastSim(false);
            I.setRng(null);
            I.setSoloEndRule(false);
            state.running = false;
            el('soloStartBtn').disabled = false;
            var total = ((performance.now() - state.startMs) / 1000).toFixed(1);
            el('soloProgress').textContent = (state.aborted ? '已中止：' : '完成：') + state.results.length + ' / ' + count + ' 局（用时 ' + total + ' 秒）';
            renderScore();
            renderResults();
        }
        el('soloStartBtn').addEventListener('click', runBatch);

        async function replayGame(idx) {
            var r = state.results[idx];
            if (!r || !state.generals) return;
            var a = state.generals[0], b = state.generals[1];
            modal.style.display = 'none';
            var I = EvoEngine._internal;
            I.clearFastQueue();
            I.setFastSim(false);
            I.setGameMode('ai');
            I.setPvpGenerals([a, b]);
            I.setSoloEndRule(true);
            I.setRng(EvoRng.createRng(r.seed));
            replay.running = true;
            replay.endEvt = null;
            bar.style.display = 'flex';
            el('soloReplayText').textContent = '回放：第 ' + (idx + 1) + ' 局  ' + a + ' vs ' + b + '（' + r.winnerName + ' 胜）';
            el('soloReplayStop').style.display = 'none';
            var off = EvoEngine.on(function (evt) { if (evt && evt.t === 'soloEnd') replay.endEvt = evt; });
            EvoEngine.initGame(2, '阵营一', 0, a);
            replay.timer = setInterval(function () {
                if (!replay.endEvt) return;
                clearInterval(replay.timer); replay.timer = null;
                off();
                replay.running = false;
                I.setSoloEndRule(false);
                I.setRng(null);
                el('soloReplayText').textContent = '回放结束：' + (replay.endEvt.winnerGeneral || '平局') + ' 胜  ——  ' + a + ' vs ' + b + '（可点顶栏「重新开始」/关闭本提示条）';
                el('soloReplayStop').textContent = '关闭提示';
                el('soloReplayStop').style.display = '';
            }, 100);
            el('soloReplayText').textContent += '';
        }
        el('soloReplayStop').addEventListener('click', function () {
            if (replay.running) {
                // 中止回放：走引擎的「重新开始」逻辑（会把设置面板显示出来）
                if (replay.timer) { clearInterval(replay.timer); replay.timer = null; }
                replay.running = false;
                var rst = document.getElementById('btnRestart');
                if (rst) rst.click();
                var I = EvoEngine._internal;
                I.setSoloEndRule(false);
                I.setRng(null);
                bar.style.display = 'none';
                modal.style.display = 'flex';
            } else {
                bar.style.display = 'none';
                modal.style.display = 'flex';
            }
            el('soloReplayStop').textContent = '停止回放';
            el('soloReplayStop').style.display = '';
        });
    });
})();
