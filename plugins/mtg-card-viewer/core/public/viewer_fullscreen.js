(() => {
  'use strict';
  const root = document.documentElement;
  // Resolve the saved palette in <head>, before any of the three views can paint.
  const preferred = window.matchMedia('(prefers-color-scheme: dark)');
  let manual;
  try { manual = localStorage.getItem('viewer-theme'); } catch {}
  function applyTheme() {
    const dark = manual ? manual === 'dark' : preferred.matches;
    root.dataset.theme = dark ? 'dark' : 'light';
    const toggle = document.getElementById('theme');
    if (toggle) {
      toggle.textContent = dark ? '浅色' : '深色';
      toggle.title = '切换到' + toggle.textContent + '主题';
    }
  }
  applyTheme();
  preferred.addEventListener('change', applyTheme);
  window.addEventListener('storage', event => {
    if (event.key !== 'viewer-theme') return;
    manual = event.newValue;
    applyTheme();
  });

  document.addEventListener('DOMContentLoaded', () => {
    applyTheme();
    const reload = document.getElementById('reload');
    if (reload) reload.title = reload.textContent;
    document.getElementById('theme').onclick = () => {
      manual = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem('viewer-theme', manual); } catch {}
      applyTheme();
    };
    bindFullscreen();
  });

  function bindFullscreen() {
    const button = document.getElementById('panel-fullscreen');
    const status = document.getElementById('fullscreen-status');

    function render(expanded) {
      root.toggleAttribute('data-panel-expanded', expanded);
      button.textContent = expanded ? '收起大屏' : '大屏展开';
      button.title = expanded && !document.fullscreenElement ? '已在当前窗口内展开，点击收起' : button.textContent;
      status.hidden = true;
    }

    // The host can also leave full screen via Esc or its own window controls.
    document.addEventListener('fullscreenchange', () => render(document.fullscreenElement === root));
    button.addEventListener('click', async () => {
      if (document.fullscreenElement === root) {
        try { await document.exitFullscreen(); }
        catch {
          status.textContent = '未能退出全屏，请按 Esc。';
          status.hidden = false;
        }
        return;
      }
      if (root.hasAttribute('data-panel-expanded')) return render(false);

      // A WebView can advertise full screen but reject the request on click.
      if (document.fullscreenEnabled && root.requestFullscreen && document.exitFullscreen) {
        button.disabled = true;
        try { await root.requestFullscreen(); }
        catch { /* Keep the expanded layout within the current panel. */ }
        finally { button.disabled = false; }
      }
      render(true);
    });
    button.title = button.textContent;
    button.hidden = false;
  }
})();
