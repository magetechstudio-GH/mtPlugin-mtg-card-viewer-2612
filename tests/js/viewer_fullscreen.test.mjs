import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/viewer_fullscreen.js', import.meta.url), 'utf8');

function panel(mode, saved = new Map(), dark = false) {
  const attrs = new Set();
  const root = {
    dataset: {},
    toggleAttribute(key, value) { if (value) attrs.add(key); else attrs.delete(key); },
    hasAttribute: key => attrs.has(key),
  };
  const listeners = {};
  const listen = (event, fn) => { listeners[event] = fn; };
  const button = { hidden: true, textContent: '大屏展开', addEventListener: listen };
  const status = { hidden: true };
  const theme = {};
  const window = { addEventListener: listen, matchMedia: () => ({ matches: dark, addEventListener: listen }) };
  const localStorage = { getItem: k => saved.get(k), setItem: (k, v) => saved.set(k, v) };
  let parsed = false;
  const document = {
    documentElement: root, fullscreenElement: null, fullscreenEnabled: mode !== 'unavailable',
    getElementById: id => parsed ? { 'panel-fullscreen': button, 'fullscreen-status': status, theme }[id] : null, addEventListener: listen,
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
  runInNewContext(script, { document, window, localStorage });
  const initialTheme = root.dataset.theme;
  parsed = true;
  listeners.DOMContentLoaded();
  return { theme, initialTheme, listeners, document, button, click: listeners.click, expanded: () => root.hasAttribute('data-panel-expanded') };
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

test('首屏应用深色，切页沿用手动主题，展开收起与跨页主题同步互不干扰', async () => {
  const saved = new Map();
  const card = panel('unavailable', saved, true);
  assert.equal(card.initialTheme, 'dark');
  assert.equal(card.theme.textContent, '浅色');
  card.theme.onclick();
  const deck = panel('denied', saved, true);
  assert.equal(deck.initialTheme, 'light');
  await deck.click();
  assert.equal(deck.document.documentElement.dataset.theme, 'light');
  const binder = panel('unavailable', saved, true);
  binder.theme.onclick();
  for (const view of [card, deck]) {
    view.listeners.storage({ key: 'viewer-theme', newValue: saved.get('viewer-theme') });
    assert.equal(view.theme.textContent, '浅色');
  }
  assert.equal(deck.expanded(), true);
  await deck.click();
  assert.equal(deck.document.documentElement.dataset.theme, 'dark');
  assert.equal(panel('unavailable', saved).initialTheme, 'dark');
});
