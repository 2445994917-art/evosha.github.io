  // 联机模式开关：?online=1 时由 client/online.js 接管输入与渲染（界面仍是单机版这套）
  (function () {
    try {
      var q = new URLSearchParams(location.search);
      if (q.get('online') === '1') window.__EVO_ONLINE__ = true;
      // 零服务器联机：?p2p=host 建房 / ?p2p=join 加入（同样走 ONLINE 渲染模式）
      var p2p = q.get('p2p');
      if (p2p === 'host' || p2p === 'join') {
        window.__EVO_ONLINE__ = true;
        window.__EVO_P2P_MODE__ = p2p;
        window.__EVO_BUILD__ = '2026-12-18 14:28:20';
      }

      // ── 启动面板：没有任何参数时（比如直接双击打开 html）给三个入口 ──
      if (!window.__EVO_ONLINE__) {
        window.addEventListener('load', function () {
          var box = document.createElement('div');
          box.id = 'p2pLauncher';
          var boxTitle = document.createElement('div');
          boxTitle.className = 'p2p-title';
          boxTitle.textContent = '联机 · 对战入口';
          box.appendChild(boxTitle);
          function mk(label, fn, primary) {
            var b = document.createElement('button');
            b.textContent = label;
            if (primary) b.className = 'p2p-primary';
            b.onclick = fn;
            return b;
          }
          box.appendChild(mk('本机单机玩', function () {
            box.style.display = 'none';
            handle.textContent = '☰ 联机';
          }, false));
          box.appendChild(mk('① 创建联机房间（房主）', function () {
            location.href = location.pathname + '?p2p=host';
          }, true));
          box.appendChild(mk('② 加入联机房间（客人）', function () {
            location.href = location.pathname + '?p2p=join';
          }, true));
          var stat = document.createElement('div');
          try {
            var G = (window.EvoData && window.EvoData.GENERALS) ? window.EvoData.GENERALS : {};
            var keys = Object.keys(G);
            stat.textContent = '武将 ' + keys.length + ' 个' + (G['传说郭嘉'] ? '（含传说郭嘉）' : '（旧数据！）');
          } catch (e) { stat.textContent = '武将表读取失败'; }
          stat.className = 'p2p-stat';
          box.appendChild(stat);
          var tip = document.createElement('div');
          tip.textContent = '联机=两个浏览器直接连，不需要服务器';
          tip.className = 'p2p-tip';
          box.appendChild(tip);
          // 右上角留一个可收起的小把手，避免任何情况挡住顶部按钮
          var handle = document.createElement('button');
          handle.id = 'p2pHandle';
          handle.textContent = '✕ 收起';
          handle.onclick = function () {
            var hidden = box.style.display === 'none';
            box.style.display = hidden ? '' : 'none';
            handle.textContent = hidden ? '✕ 收起' : '☰ 联机';
          };
          document.body.appendChild(box);
          document.body.appendChild(handle);
          // 设置界面显示入口；进入对局后自动收起，避免挡住操作区与日志
          var setupEl = document.getElementById('setupModal');
          function syncLauncher() {
            var open = !!setupEl && getComputedStyle(setupEl).display !== 'none';
            // 窄屏下设置面板较宽，联机面板默认收起（仍可点把手手动展开）
            var wantOpen = open && window.innerWidth > 900;
            box.style.display = wantOpen ? '' : 'none';
            handle.textContent = wantOpen ? '✕ 收起' : '☰ 联机';
          }
          if (setupEl) {
            syncLauncher();
            new MutationObserver(syncLauncher).observe(setupEl, { attributes: true, attributeFilter: ['style', 'class'] });
          }
        });
      }
    } catch (e) {}
  })();
