import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { domNode, textNode, interactiveNode, eventTarget } from './viewer_dom.mjs';

const asset = name => readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/' + name, import.meta.url), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const front = {
  name: 'Return', printed_type_line: '法术', mana_cost: '{2}{G}',
  printed_text: '移回一张牌。\n地\n{T}：加{G}。', oracle_text: 'Return a card.',
  image_url_en: '/api/image?id=front', image_url_zh: '/api/image?id=front-zh',
};
const back = {
  name: 'Sanctuary', printed_type_line: '地',
  printed_text: '{T}：加{G}。\n法术\n{2}{G}', oracle_text: '{T}: Add {G}.',
  image_url_en: '/api/image?id=back',
};
const printing = { set_code: 'cmm', collector_number: '123★', lang: 'zhs', finish: 'etched', qty: 1 };
const stockedVault = () => ({
  found: true, owned: true,
  own_deck_cards: [{ deck_id: '01', deck_title: '测试套牌', qty: 1, physical_status: 'genuine', printings: [printing] }],
  binder_items: [{ qty: 1 }],
  binder_entries: [{ binder_id: 'bd_12', binder_name: '主卡本', page: 3, pocket: 2, qty: 1 }],
  friend_deck_cards: [{ deck_id: '02', qty: 1, physical_status: 'untracked' }],
  idle_proxies: [], in_transit_items: [], precon_maybe_items: [],
});

function fixture({ keywords = false, ...options } = {}) {
  const nodes = new Map();
  const el = (tag, text = '', className = '') => Object.assign(interactiveNode(tag), {
    textContent: text, className, attrs: {}, style: {},
    showModal() { this.open = true; }, close() { this.open = false; },
    focus() { this.focused = true; }, select() { this.selected = true; },
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, el('div'));
    return nodes.get(id);
  };
  const modes = Object.fromEntries(['zh', 'en'].map(mode => [mode, Object.assign(el('button'), { dataset: { mode } })]));
  const document = { getElementById: get, createElement: el, createTextNode: textNode,
    querySelectorAll: () => Object.values(modes), body: el('body') };
  const navigator = {};
  let blobs = 0;
  class ArtURL extends URL {
    static createObjectURL() { return 'blob:art-' + ++blobs; }
    static revokeObjectURL() {}
  }
  const window = eventTarget({ innerWidth: 400, innerHeight: 600 });
  eventTarget(document);
  const context = { window, document, navigator, URL: ArtURL, URLSearchParams, Blob, AbortController, setTimeout, clearTimeout,
    location: new URL('http://viewer/') };
  runInNewContext(asset('mana_symbols.js'), context);
  if (keywords) runInNewContext(asset('keyword_tooltips.js'), context);
  runInNewContext(asset('card_detail.js'), context);
  const { create, printingLabel, safeExternalLink } = window.MTGCardDetail;
  const manaSymbols = window.MTGManaSymbols.createRenderer();
  const extract = window.MTGManaSymbols.extractText;
  const state = {
    selected: 'Return', vault: {},
    card: { id: 'card-id', en_name: 'Return // Sanctuary', layout: 'modal_dfc', separate_images: true,
      has_zh_print: true, faces: [front, back] },
  };
  const detail = create({
    state: () => state, manaSymbols, el, badge: (text, cls) => el('span', text, cls),
    deckLink: (_, label) => el('a', label), wireBinderLink() {},
    api: assert.fail, request: () => new Response('art'), ...options,
  });
  detail.resetForCard({ keepView: false });
  detail.syncCardId(state.card.id);
  return { detail, get, modes, state, document, navigator, extract, printingLabel, safeExternalLink,
    lightboxRotation: window.MTGCardDetail.lightboxRotation };
}

test('详情显示版本标签、六组资产标题和默认牌友文案', () => {
  const { detail, get, state, printingLabel } = fixture();
  state.vault = stockedVault();
  detail.renderAssets();
  const groups = get('assets').children;
  assert.deepEqual(groups.map(group => group.children[0].textContent), [
    '我的套牌 (1)', '卡本现货 (1)', '朋友套牌（仅参考，不计入持有） (1)',
    '闲置代牌 (0)', '在途（ordered） (0)', '预组可能清单 (0)',
  ]);
  assert.equal(groups[0].children[0].tag, 'summary');
  assert.equal(groups[0].querySelector('.printing-detail').textContent, 'CMM #123★ · 简中 · 蚀刻闪 ×1');
  assert.equal(groups[2].querySelector('.untracked').textContent, '牌友');
  assert.equal(printingLabel({ ...printing, lang: 'en', finish: 'glossy' }), 'CMM #123★ · 英 · 亮面');
  state.vault = { found: false, error_code: 'CARD_MISSING', error: '没有这张牌' };
  detail.renderAssets();
  assert.equal(get('assets').textContent, 'CARD_MISSING · 没有这张牌');
  state.vault = { found: false };
  detail.renderAssets();
  assert.equal(get('assets').textContent, '本地牌册未收录');
});

test('只有空资产组紧凑显示，两类套牌始终默认收起', () => {
  const { detail, get, state } = fixture();
  for (const empty of [false, true]) {
    state.vault = stockedVault();
    if (empty) Object.assign(state.vault, { own_deck_cards: [], friend_deck_cards: [] });
    detail.renderAssets();
    const groups = get('assets').children;
    assert.equal(groups.length, 6);
    groups.forEach((group, index) => {
      const deck = index === 0 || index === 2;
      assert.equal(group.tag, deck ? 'details' : 'div');
      assert.equal(group.children[0].tag, deck ? 'summary' : 'h3');
      assert.equal(group.className === 'asset-empty', index >= 3 || (deck && empty));
      if (deck) assert.ok(!group.open);
    });
  }
});

test('规则清掉双面牌角标，并随语言按钮和翻面更新', () => {
  const { detail, get, modes, extract } = fixture();
  const rules = () => extract(get('rule-text'));
  detail.render();
  assert.equal(rules(), '中文印刷文字\n移回一张牌。');
  modes.en.onclick();
  assert.equal(modes.en.attrs['aria-pressed'], 'true');
  assert.equal(rules(), '英文 Oracle\nReturn a card.');
  get('flip').onclick();
  assert.equal(detail.face(), 1);
  assert.equal(rules(), '英文 Oracle\n{T}: Add {G}.');
  modes.zh.onclick();
  assert.equal(rules(), '中文印刷文字\n{T}：加{G}。');
});

test('裁定展开读取，加载和翻译失败均可重试，译文与原文切换复用结果', async () => {
  const requests = [];
  const ruling = { comment: 'English ruling.', comment_zh: '中文裁定。', published_at: '2026-01-01' };
  const { detail, get } = fixture({
    async api(path, query) {
      requests.push([path, query.refresh]);
      if (requests.length === 1) throw Error('上游错误');
      if (requests.length === 2) return { rulings: [ruling], translation_error: 'offline' };
      return { rulings: [ruling], translated: true };
    },
  });
  detail.render();
  const box = get('rulings-box'), list = get('rulings-list'), label = get('rulings-label');
  assert.deepEqual(requests, []);
  box.open = true;
  const loading = box.ontoggle();
  assert.match(list.textContent, /正在加载并翻译/);
  await loading;
  assert.match(list.textContent, /上游错误/);
  await list.querySelector('button').onclick();
  assert.equal(list.querySelector('.ruling-comment').textContent, 'English ruling.');
  assert.equal(list.querySelector('button').textContent, '重试翻译');
  await list.querySelector('button').onclick();
  assert.equal(label.textContent, '收起规则 (1)');
  assert.equal(list.querySelector('.ruling-comment').textContent, '中文裁定。');
  list.querySelector('button').onclick();
  assert.equal(list.querySelector('.ruling-comment').textContent, 'English ruling.');
  list.querySelector('button').onclick();
  assert.equal(list.querySelector('.ruling-comment').textContent, '中文裁定。');
  box.open = false;
  box.ontoggle();
  box.open = true;
  await box.ontoggle();
  assert.deepEqual(requests, [['rulings', '0'], ['rulings', '1'], ['rulings', '1']]);
});

test('版本图失败回退英文，刷新重试并按选中槽位切换双面版本图', async () => {
  let fail = true;
  const requests = [];
  const { detail, get, state } = fixture({
    request(path, query) {
      requests.push([path, query.id]);
      return fail && query.id === 'printing-front' ? new Response(null, { status: 404 }) : new Response('art');
    },
  });
  state.selectedSlot = { printing_image_url: '/api/image?id=printing-front', printing_image_url_back: '/api/image?id=printing-back' };
  detail.render();
  await settle();
  assert.deepEqual(requests.map(([, id]) => id), ['printing-front', 'front']);
  assert.equal(get('art-printing').hidden, true);
  assert.equal(detail.artLang(), 'en');
  detail.render();
  assert.equal(requests.length, 2);
  fail = false;
  detail.resetForCard({ keepView: true, refresh: true });
  detail.render();
  await settle();
  assert.equal(detail.artLang(), 'printing');
  assert.equal(get('art-printing').hidden, false);
  assert.equal(get('art-printing').attrs['aria-pressed'], 'true');
  get('flip').onclick();
  await settle();
  assert.deepEqual(requests.slice(2), [['/api/image', 'printing-front'], ['/api/image', 'printing-back']]);
});

const battle = { layout: 'transform', faces: [
  { ...front, type_line: 'Battle — Siege' }, { ...back, type_line: 'Legendary Creature — Dinosaur' },
] };

test('大图方向按布局、当前牌面和原图尺寸判定', () => {
  const { lightboxRotation: rotation } = fixture();
  const split = { layout: 'split', faces: [{ name: 'Wear' }, { name: 'Tear', oracle_text: 'Fuse' }] };
  assert.equal(rotation(split), 90);
  assert.equal(rotation({ layout: 'split', faces: [{ type_line: 'Enchantment — Room' }, {}] }), 90);
  for (const type_line of ['Plane', 'Phenomenon']) {
    assert.equal(rotation({ layout: 'planar', faces: [{ type_line }] }), 90);
  }
  assert.equal(rotation(battle, 0), 90);
  assert.equal(rotation(battle, 1), 0);
  assert.equal(rotation({ faces: [{ printed_type_line: '战役 ～ 围攻' }] }), 90);
  assert.equal(rotation({ layout: 'split', faces: [{}, { oracle_text: 'Draw a card.\nAftermath (Cast from your graveyard.)' }] }), 0);
  for (const layout of ['flip', 'modal_dfc', 'adventure', 'normal']) assert.equal(rotation({ layout }), 0, layout);
  assert.equal(rotation(null), 0);
  for (const card of [split, battle, { layout: 'room' }]) {
    assert.equal(rotation(card, 0, { naturalWidth: 680, naturalHeight: 488 }), 0);
    assert.equal(rotation(card, 0, { naturalWidth: 488, naturalHeight: 680 }), 90);
    assert.equal(rotation(card, 0, { naturalWidth: 0, naturalHeight: 0 }), 90);
  }
});

test('战役放大同步替代文本，延迟关闭事件保留重开方向，翻面后恢复直立', async () => {
  const { detail, get, state } = fixture();
  Object.assign(state.card, battle);
  detail.render();
  await settle();
  const box = get('lightbox'), large = get('large');
  get('zoom').onclick();
  assert.equal(box.dataset.rotate, '90');
  assert.equal(large.alt, get('art').alt);
  box.onclick({ target: large });
  assert.equal(box.open, true);
  box.onclick({ target: box });
  assert.equal(box.open, false);
  get('zoom').onclick();
  box.emit('close');
  assert.equal(box.dataset.rotate, '90');
  get('close').onclick();
  get('flip').onclick();
  await settle();
  get('zoom').onclick();
  assert.equal(box.open, true);
  assert.equal(box.dataset.rotate, undefined);
});

test('只有仍在显示的同一张大图可以在解码后撤回旋转', async () => {
  const { detail, get, state } = fixture();
  state.card.layout = 'planar';
  detail.render();
  await settle();
  const box = get('lightbox'), large = get('large');
  get('zoom').onclick();
  Object.assign(large, { naturalWidth: 680, naturalHeight: 488, src: 'blob:stale' });
  large.emit('load');
  assert.equal(box.dataset.rotate, '90');
  large.src = get('art').src;
  get('close').onclick();
  large.emit('load');
  assert.equal(box.dataset.rotate, '90');
  box.emit('close');
  assert.equal(box.dataset.rotate, undefined);
  get('zoom').onclick();
  assert.equal(box.dataset.rotate, '90');
  large.emit('load');
  assert.equal(box.dataset.rotate, undefined);
});

test('版本图未加载时放大不打开，完成后可打开并关闭', async () => {
  const { detail, get } = fixture();
  detail.render();
  const lightbox = get('lightbox');
  get('zoom').onclick();
  assert.ok(!lightbox.open);
  await settle();
  get('zoom').onclick();
  assert.equal(lightbox.open, true);
  assert.equal(get('large').src, get('art').src);
  get('close').onclick();
  assert.equal(lightbox.open, false);
  detail.clearArt();
  get('zoom').onclick();
  assert.equal(lightbox.open, false);
});

test('剪贴板拒绝时用内联样式的选区复制，两条路径均恢复按钮焦点', async () => {
  const { detail, get, document, navigator } = fixture();
  const copy = get('copy');
  get('flip').onclick();
  detail.renderRules();
  const expected = '中文印刷文字\n{T}：加{G}。';
  navigator.clipboard = { async writeText(text) { assert.equal(text, expected); throw Error('denied'); } };
  document.execCommand = command => {
    assert.equal(command, 'copy');
    const [area] = document.body.children;
    assert.equal(area.tag, 'textarea');
    assert.equal(area.value, expected);
    assert.equal(area.readOnly, true);
    assert.equal(area.selected, true);
    assert.match(area.style.cssText, /position:fixed;left:-9999px;top:0/);
    return true;
  };
  await copy.onclick();
  assert.equal(get('copy-status').textContent, '已复制');
  assert.equal(document.body.children.length, 0);
  assert.equal(copy.focused, true);
  copy.focused = false;
  document.execCommand = assert.fail;
  let text;
  navigator.clipboard.writeText = value => { text = value; };
  await copy.onclick();
  assert.equal(text, expected);
  assert.equal(get('copy-status').textContent, '已复制');
  assert.equal(copy.focused, true);
});

test('页面可注入套牌链接、牌册定位、未收录文案、版本图、裁定重试与状态文案', async () => {
  const wired = [], imageQueries = [];
  let imageState, retried = 0;
  const { detail, get, state } = fixture({
    deckLink: (id, label) => Object.assign(domNode('a'), { href: '/test/deck/' + id, textContent: label }),
    wireBinderLink: (link, entry) => { link.onclick = () => wired.push(entry); },
    missingVaultText: vault => vault.error,
    versionImage: view => { imageState = view; return '/api/image?id=injected'; },
    request: (_, query) => { imageQueries.push(query.id); return new Response('art'); },
    api: () => ({ error: 'failed' }),
    retryRulings: () => { retried++; },
    untrackedLabel: '未追踪',
  });
  state.vault = stockedVault();
  state.selectedSlot = { printing_image_url: '/api/image?id=ignored' };
  detail.renderAssets();
  const [own, binder, friend] = get('assets').children;
  assert.equal(own.querySelector('a').href, '/test/deck/01');
  binder.querySelector('a').onclick();
  assert.deepEqual(wired, state.vault.binder_entries);
  assert.equal(friend.querySelector('.untracked').textContent, '未追踪');
  detail.render();
  assert.deepEqual({ ...imageState }, { ...state, face: 0 });
  assert.deepEqual(imageQueries, ['injected']);
  state.vault = { found: false, error_code: 'IGNORED', error: '定制未收录' };
  detail.renderAssets();
  assert.equal(get('assets').textContent, '定制未收录');
  await detail.loadRulings();
  get('rulings-list').querySelector('button').onclick();
  assert.equal(retried, 1);
});

test('外链要求 HTTPS、无帐号密码且匹配含端口的主机', () => {
  const { safeExternalLink } = fixture();
  const host = 'scryfall.com';
  assert.equal(safeExternalLink('https://SCRYFALL.com:443/card/a', host), 'https://scryfall.com/card/a');
  for (const value of ['https://scryfall.com:444/card/a', 'https://user@scryfall.com/card/a',
    'https://user:pass@scryfall.com/card/a', 'https://scryfall.com.example/card/a', 'http://scryfall.com/card/a']) {
    assert.equal(safeExternalLink(value, host), '');
  }
});

test('召集按印刷语言解释，同字形旧缓存回退，正文复制保留符号', () => {
  for (const [recordLang, text, expectedLang] of [
    ['zhs', '召集', 'zhs'], ['zht', '召集', 'zht'],
    [undefined, '召集\n抽一張牌。', 'zht'], ['', '召集\n抓一张牌。', 'zhs'], [undefined, '召集', 'zhs'],
  ]) {
    const { detail, document, state, get, extract } = fixture({ keywords: true });
    state.card.zh_print_lang = recordLang;
    state.card.faces = [{ ...front, printed_text: text + '\n{T}' }];
    detail.renderRules();
    const rules = get('rule-text'), trigger = rules.querySelector('.kw-term');
    assert.equal(trigger.dataset.kwLang, expectedLang);
    rules.emit('focusin', { target: trigger });
    const body = document.body.querySelector('.kw-tooltip-body');
    assert.match(extract(body), expectedLang === 'zht' ? /魔法力/ : /法术力/);
    assert.equal(extract(rules), '中文印刷文字\n' + text + '\n{T}');
  }
});

test('共享卡图双面牌逐面判定语言，附带括号说明的关键字仍可悬停', () => {
  const { detail, state, get, modes } = fixture({ keywords: true });
  Object.assign(state.card, { zh_print_lang: 'zht', separate_images: false, layout: 'split', faces: [
    { name: 'Front', printed_text: '召集（此咒語能用你的生物來協助施放。）', oracle_text: 'Convoke (Your creatures can help cast this spell.)' },
    { name: 'Back', printed_text: '', oracle_text: 'Convoke' },
  ] });
  const terms = () => get('rule-text').children.filter(n => n.tag === 'p').map(n => n.querySelector('.kw-term')?.dataset.kwLang);
  detail.renderRules();
  assert.deepEqual(terms(), ['zht', 'en']);
  modes.en.onclick();
  assert.deepEqual(terms(), ['en', 'en']);
});

test('未加载词库的宿主仍能查看、复制规则与费用符号', () => {
  const { detail, get, document, state, extract } = fixture();
  state.card.faces = [{ ...front, printed_text: '飞行\n{T}：加{G}。' }];
  detail.renderRules();
  const rules = get('rule-text');
  assert.equal(rules.querySelector('.kw-term'), undefined);
  assert.equal(document.body.querySelector('.kw-tooltip'), undefined);
  assert.equal(extract(rules), '中文印刷文字\n飞行\n{T}：加{G}。');
  detail.hideKeywordTooltip();
});

test('切语言、翻面、放大、清图、切牌等待及休眠都清理当前提示', async () => {
  const { detail, get, state, document, modes } = fixture({ keywords: true });
  state.card.faces = [front, back].map(f => ({ ...f, printed_text: '召集', oracle_text: 'Convoke' }));
  detail.render();
  await settle();
  const rules = get('rule-text'), tip = document.body.querySelector('.kw-tooltip');
  function verify(action) {
    const trigger = rules.querySelector('.kw-term');
    rules.emit('focusin', { target: trigger });
    assert.equal(trigger.attrs['aria-describedby'], tip.id);
    action();
    assert.equal(tip.hidden, true);
    assert.equal(trigger.attrs['aria-describedby'], undefined);
  }
  verify(modes.en.onclick);
  assert.equal(rules.querySelector('.kw-term').dataset.kwLang, 'en');
  verify(get('flip').onclick);
  await settle();
  verify(get('zoom').onclick);
  assert.equal(get('lightbox').open, true);
  get('close').onclick();
  verify(() => detail.resetForCard({ keepView: true, refresh: true }));
  verify(() => detail.resetForCard({ keepView: false }));
  verify(detail.clearArt);
  verify(detail.hideKeywordTooltip);
  verify(detail.suspend);
});
