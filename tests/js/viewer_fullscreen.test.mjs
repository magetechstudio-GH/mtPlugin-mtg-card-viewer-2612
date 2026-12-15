import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/viewer_fullscreen.js', import.meta.url), 'utf8');

function panel(mode) {
  const attrs = new Set();
  const root = {
    toggleAttribute(key, value) { if (value) attrs.add(key); else attrs.delete(key); },
    hasAttribute: key => attrs.has(key),
  };
  const listeners = {};
  const listen = (event, fn) => { listeners[event] = fn; };
  const button = { hidden: true, textContent: '大屏展开', addEventListener: listen };
  const status = { hidden: true };
  const document = {
    documentElement: root, fullscreenElement: null, fullscreenEnabled: mode !== 'unavailable',
    getElementById: id => id === 'panel-fullscreen' ? button : status, addEventListener: listen,
  };
  if (document.fullscreenEnabled) {
    root.requestFullscreen = async () => {
      if (mode === 'denied') throw new Error('Full screen denied');
      document.fullscreenElement = root;
      listeners.fullscreenchange();
    };
    document.exitFullscreen = async () => {
      document.fullscreenElement = null;
      listeners.fullscreenchange();
    };
  }
  runInNewContext(script, { document });
  return { document, button, click: listeners.click, expanded: () => root.hasAttribute('data-panel-expanded') };
}

test('全屏和宿主主动退出都在当前文档同步大屏按钮', async () => {
  const { document, button, click, expanded } = panel('native');
  assert.equal(button.hidden, false);
  await click();
  assert.equal(document.fullscreenElement, document.documentElement);
  assert.equal(expanded(), true);
  assert.equal(button.textContent, '收起大屏');
  await click();
  assert.equal(document.fullscreenElement, null);
  assert.equal(expanded(), false);
  await click();
  await document.exitFullscreen();
  assert.equal(expanded(), false);
  assert.equal(button.textContent, '大屏展开');
});

for (const mode of ['denied', 'unavailable']) test('全屏受限时在原窗口展开和收起 · ' + mode, async () => {
  const { document, button, click, expanded } = panel(mode);
  assert.equal(button.hidden, false);
  await click();
  assert.equal(document.fullscreenElement, null);
  assert.equal(expanded(), true);
  assert.equal(button.textContent, '收起大屏');
  assert.ok(!button.disabled);
  await click();
  assert.equal(expanded(), false);
  assert.equal(button.textContent, '大屏展开');
});
