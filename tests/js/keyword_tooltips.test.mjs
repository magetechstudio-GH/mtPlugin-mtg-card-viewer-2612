import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { eventTarget, interactiveNode, textNode } from './viewer_dom.mjs';

const asset = name => readFileSync(new URL('../../plugins/mtg-card-viewer/core/public/' + name, import.meta.url), 'utf8');
const script = asset('keyword_tooltips.js');
const browser = {};
runInNewContext(script, { window: browser });
const { GLOSSARY_META, KEYWORDS, parseParentheticalSpans, tokenizeRulesText, detectChineseVariant } = browser.MTGKeywordTooltips;
function terms(text, lang = 'en', cardNames = []) {
  const tokens = Array.from(tokenizeRulesText(text, { lang, cardNames }));
  assert.equal(tokens.map(t => t.text).join(''), text);
  for (const token of tokens) assert.equal(text.slice(token.start, token.end), token.text);
  return tokens.filter(t => t.type === 'keyword').map(t => t.text);
}

test('三语词库完整、条款与语义线索有效，每个词条能在三种语言独立命中', () => {
  assert.doesNotMatch(script, new RegExp('inner' + 'HTML'));
  assert.match(GLOSSARY_META.source, /Wizards of the Coast.*Comprehensive Rules.*701\/702/);
  assert.match(GLOSSARY_META.version, /2026-11-06/);
  const required = `
    deathtouch defender double-strike enchant equip first-strike flash flying haste hexproof indestructible
    intimidate landwalk lifelink protection-from reach shroud trample vigilance ward banding cumulative-upkeep
    flanking phasing buyback shadow cycling typecycling echo horsemanship fading kicker multikicker flashback
    madness fear morph megamorph storm affinity-for modular sunburst bushido soulshift splice ninjutsu convoke
    dredge transmute bloodthirst haunt replicate forecast graft recover ripple split-second suspend vanishing
    aura-swap delve fortify frenzy gravestorm poisonous transfigure champion changeling evoke hideaway prowl
    reinforce conspire persist wither devour exalted unearth cascade annihilator umbra-armor infect battle-cry
    living-weapon undying miracle soulbond overload scavenge unleash cipher evolve extort fuse bestow tribute
    dethrone outlast prowess dash exploit menace renown awaken devoid ingest myriad surge skulk emerge escalate
    melee crew fabricate partner partner-with choose-a-background undaunted improvise aftermath embalm eternalize
    afflict ascend assist jump-start mentor afterlife riot spectacle escape companion mutate encore boast foretell
    daybound nightbound disturb decayed cleave training compleated reconfigure blitz casualty enlist read-ahead
    ravenous squad prototype living-metal for-mirrodin toxic backup bargain craft disguise plot saddle spree
    freerunning gift offspring impending exhaust start-your-engines harmonize mobilize station warp eminence renew
    behold fight goad investigate mill regenerate scry surveil fateseal clash proliferate detain populate
    monstrosity bolster manifest support exert explore adapt amass venture-into-the-dungeon connive time-travel
    discover cloak collect-evidence suspect forage manifest-dread endure
  `.trim().split(/\s+/);
  const available = new Set(KEYWORDS.map(k => k.id));
  assert.deepEqual(required.filter(id => !available.has(id)), []);
  assert.equal(new Set(KEYWORDS.map(k => k.id)).size, KEYWORDS.length);
  const patterns = {
    '反……保护': '反红保护', '反……保護': '反紅保護', '……亲和': '神器亲和', '……親和': '神器親和',
    '……行者': '平原行者', '……循环': '海岛循环', '……循環': '海島循環', '拍档……': '拍档～甲', '拍檔……': '拍檔～甲',
  };
  for (const entry of KEYWORDS) {
    assert.match(entry.rule, /^(70[12]\.\d+[a-z]?|207\.2c)$/);
    assert.ok(entry.reminderHints.length);
    for (const re of entry.reminderHints) assert.ok(!re.test('') && !re.test("It's still a land."), entry.id);
    for (const lang of ['en', 'zhs', 'zht']) {
      const { name, text } = entry[lang];
      assert.ok(name && text, entry.id);
      const hit = tokenizeRulesText(patterns[name] || name, { lang })[0];
      assert.equal(hit?.id, entry.id, lang + ' ' + name);
    }
    // 放逐 is also the official Traditional Chinese spelling.
    assert.doesNotMatch(entry.zht.name + entry.zht.text,
      /法[术術]|抓|战场|坟墓|咒语|异能|阻挡|攻击|横置|牺牲|目标|牺|弃|置于|场|坟|张|进|库|牌手|[飞筹谋连击触灭势术费获动对从护献]/);
  }
  const byId = Object.fromEntries(KEYWORDS.map(e => [e.id, e]));
  assert.equal(byId.flying.rule, '702.9');
  assert.equal(byId.connive.rule, '701.50');
  assert.equal(byId.convoke.rule, '702.51');
  assert.match(byId.convoke.zht.text, /魔法力/);
  assert.match(byId.connive.zht.text, /抽一張牌/);
  assert.match(byId.equip.zht.text, /巫術/);
  assert.equal(byId.lifelink.zht.name, '繫命');
});

for (const [input, lang, expected] of [
  ["Target land becomes a 3/3 creature with flying until end of turn. (It's still a land.)", 'en', ['flying']],
  ['目标地成为具有飞行异能的3/3生物直到回合结束。（它仍然是地。）', 'zhs', ['飞行']],
  ['Flying, reach (This creature can block creatures with flying.)', 'en', ['Flying', 'reach']],
  ['Reach, flying (This creature can block creatures with flying.)', 'en', ['Reach', 'flying']],
  ["Haste and shroud. (It can't be the target of spells or abilities.)", 'en', ['Haste', 'shroud']],
  ["Flying\n(This creature can't be blocked except by creatures with flying or reach.)", 'en', ['Flying']],
]) test('附带括号说明的关键字仍全部激活 · ' + input, () => assert.deepEqual(terms(input, lang), expected));

test('跨行闭合括号屏蔽括号内部文字，但外部关键字仍激活', () => {
  const text = '飞行（只有具飞行异能的生物，\n或具延势异能的生物才能阻挡此生物。）';
  assert.deepEqual(terms(text, 'zhs'), ['飞行']);
  assert.deepEqual({ ...parseParentheticalSpans(text)[0] }, {
    start: 2, end: text.length, content: text.slice(3, -1), lineIndex: 0, standaloneLine: false,
  });
  const nested = 'Flying\r\n  (Reminder （reach）\r\nand haste)  \r\nVigilance (Reminder.)';
  assert.deepEqual(Array.from(parseParentheticalSpans(nested), s => [s.content, s.lineIndex, s.standaloneLine]),
    [['Reminder （reach）\r\nand haste', 1, true], ['Reminder.', 3, false]]);
  assert.deepEqual(terms(nested), ['Flying', 'Vigilance']);
  assert.deepEqual(terms('Haste (unfinished\nFlying (Reminder.)\nReach'), ['Haste', 'Flying', 'Reach']);
});

test('Yorion 行侣附带括号说明时仍可悬停', () => {
  const en = 'Companion — Your starting deck contains at least twenty cards more than the minimum deck size.';
  const zhs = '行侣～你的起始套牌比套牌张数下限至少多二十张牌。';
  const zht = '行侶～你的起始牌組比牌組張數下限至少多二十張牌。';
  for (const [lang, condition, reminder] of [
    ['en', en, ' (If this card is your chosen companion, you may put it into your hand from outside the game for {3} as a sorcery.)'],
    ['zhs', zhs, '（若此牌是你的所选行侣，你可以于法术时机支付{3}将它从游戏外置于你手上。）'],
    ['zht', zht, '（若此牌是你的所選行侶，你可以於巫術時機支付{3}將它從遊戲外置於你手上。）'],
    ['en', en, ' (You may cast it once from outside the game.)'],
    ['zhs', zhs, '（你可以从游戏外施放此牌一次。）'],
    ['zht', zht, '（你可以從遊戲外施放此牌一次。）'],
  ]) {
    const keyword = condition.split(/[ ～]/)[0];
    assert.deepEqual(terms(condition, lang), [keyword]);
    assert.deepEqual(terms(condition + reminder, lang), [keyword], reminder);
  }
});

test('三语标题与正文不含正则源码，化生按所牺牲永久物的法术力值减费', () => {
  for (const entry of KEYWORDS) {
    for (const lang of ['en', 'zhs', 'zht']) {
      for (const field of ['name', 'text']) {
        assert.doesNotMatch(entry[lang][field], /\(\?|\\[bBdDsSwW]|[|]|\.\*|\.\+|\{\d+,\d*\}/, entry.id + ' ' + lang + ' ' + field);
      }
    }
  }
  const emerge = KEYWORDS.find(entry => entry.id === 'emerge');
  assert.equal(emerge.rule, '702.119');
  assert.match(emerge.en.text, /sacrificing a permanent of the stated quality \(usually a creature\).*emerge cost.*reducing the spell's total cost in generic mana by that permanent's mana value/i);
  assert.match(emerge.zhs.text, /牺牲一个符合所述类别的永久物（通常为生物）.*化生费用.*此咒语总费用中的一般法术力减少该永久物的法术力值/);
  assert.match(emerge.zht.text, /犧牲一個符合所述類別的永久物（通常為生物）.*化生費用.*此咒語總費用中的一般魔法力減少該永久物的魔法力值/);
});

test('Raffine 的筹谋 X 附带括号时仍可悬停，并覆盖全部词形', () => {
  const en = 'Flying, ward {1}\nWhenever you attack, target attacking creature connives X, where X is the number of attacking creatures.';
  const zh = '飞行，守护{1}\n每当你攻击时，目标进行攻击的生物筹谋X，X为进行攻击的生物数量。';
  assert.deepEqual(terms(en), ['Flying', 'ward', 'connives']);
  assert.deepEqual(terms(en + ' (Draw X cards, then discard X cards. Put a +1/+1 counter on that creature for each nonland card discarded this way.)\nConnive.'), ['Flying', 'ward', 'connives', 'Connive']);
  assert.deepEqual(terms(zh + '（抓X张牌，然后弃X张牌。每以此法弃掉一张非地牌，便在该生物上放置一个+1/+1指示物。）', 'zhs'), ['飞行', '守护', '筹谋']);
  assert.deepEqual(terms('Connive connives connived conniving'), ['Connive', 'connives', 'connived', 'conniving']);
  assert.deepEqual(terms('籌謀X。（抽X張牌，然後棄X張牌。）', 'zht'), ['籌謀']);
  assert.deepEqual(terms('筹谋', 'zhs'), ['筹谋']);
});

test('Atraxa、Chord of Calling 与 Lightning Greaves 有无括号均激活外部关键字', () => {
  assert.deepEqual(terms('Flying, vigilance, deathtouch, lifelink\nAt the beginning of your end step, proliferate.'),
    ['Flying', 'vigilance', 'deathtouch', 'lifelink', 'proliferate']);
  assert.deepEqual(terms('Convoke (Your creatures can help cast this spell. Each creature you tap while casting this spell pays for {1} or one mana of that creature’s color.)\nSearch your library.'), ['Convoke']);
  assert.deepEqual(terms('召集（你的生物能帮你施放此咒语。）\n飞行', 'zhs'), ['召集', '飞行']);
  assert.deepEqual(terms('Equipped creature has haste and shroud. (It can’t be the target of spells or abilities.)\nEquip {0}'), ['haste', 'shroud', 'Equip']);
  assert.deepEqual(terms('延勢，飛行（此生物能阻擋具飛行異能的生物。）', 'zht'), ['延勢', '飛行']);
});

test('括号半全角嵌套、独立行与换行截断只屏蔽括号内部文字', () => {
  const s = 'Haste （x (flying） y)\r\n  (reach）  \n(ward\nFlying';
  const spans = Array.from(parseParentheticalSpans(s), x => ({ ...x }));
  assert.deepEqual(spans[0], { start: 6, end: s.indexOf('\r'), content: 'x (flying） y', lineIndex: 0, standaloneLine: false });
  assert.deepEqual(spans.map(x => [x.content, x.standaloneLine, x.lineIndex]), [
    ['x (flying） y', false, 0], ['reach', true, 1], ['ward', true, 2],
  ]);
  assert.deepEqual(terms(s), ['Haste', 'Flying']);
  assert.deepEqual(terms('Flying, reach (can block creatures with flying), haste (reminder), ward {1}'), ['Flying', 'reach', 'haste', 'ward']);
  assert.deepEqual(terms('Flying\r\n \r\n(Reminder.)\nHaste'), ['Flying', 'Haste']);
  assert.deepEqual(terms('Flying (This creature can block creatures with flying.)'), ['Flying']);
  assert.deepEqual(terms('Flying. (Unrelated.)\nFlying'), ['Flying', 'Flying']);
  assert.deepEqual(terms('Flying (Reminder.)\nIt has flying.'), ['Flying', 'flying']);
});

test('各类带参数关键字附带括号说明时均保持激活', () => {
  for (const [phrase, expected] of [
    ['Flying', ['Flying']],
    ['Scry X', ['Scry']],
    ['Ward—Pay 2 life', ['Ward']],
    ['Equip {2}{W}', ['Equip']],
    ['Suspend 3—{1}{U}', ['Suspend']],
    ['Protection from red', ['Protection from']],
    ['Splice onto Arcane {U}', ['Splice']],
    ['Enchant creature', ['Enchant']],
  ]) {
    assert.deepEqual(terms(phrase + ' (Reminder.)'), expected, phrase);
  }
  assert.deepEqual(terms('结附于生物直到回合结束（它仍是地。）', 'zhs'), ['结附']);
});

test('牌名转义、传奇短名、同名关键字和授予异能的例外', () => {
  assert.deepEqual(terms('Flying [A+B]? has flying. Flying [A+B]? attacks.', 'en', ['Flying [A+B]?']), ['flying']);
  assert.deepEqual(terms('Storm Crow has flying. Storm Crow attacks.', 'en', ['Storm Crow']), ['flying']);
  assert.deepEqual(terms('Flying Ace attacks. Flying Ace, the Swift gains haste.', 'en', ['Flying Ace, the Swift']), ['haste']);
  assert.deepEqual(terms('Flying', 'en', ['Flying']), ['Flying']);
  assert.deepEqual(terms('Double strike has double strike.', 'en', ['Double Strike']), ['double strike']);
  assert.deepEqual(terms('飞行先攻具有飞行先攻。', 'zhs', ['飞行先攻']), ['飞行', '先攻']);
});

test('上下文与复合词边界保留原始切片', () => {
  assert.deepEqual(terms('Equipped creature. Enchanted creature. towards flight. Flashback {2}, multikicker {1}'), ['Flashback', 'multikicker']);
  assert.deepEqual(terms('复制目标咒语。闪电击。所结附的生物具有飞行。', 'zhs'), ['飞行']);
  assert.deepEqual(terms('目标生物获得反红保护及海岛循环{2}，具有神器亲和与沼泽行者。', 'zhs'),
    ['反红保护', '海岛循环', '神器亲和', '沼泽行者']);
  assert.deepEqual(terms('它反击一个咒语并受到保护。', 'zhs'), []);
  assert.deepEqual(terms('Protection from red, affinity for artifacts, islandwalk, basic landcycling {2}, Partner with Bob'),
    ['Protection from', 'affinity for', 'islandwalk', 'basic landcycling', 'Partner with']);
  assert.deepEqual(terms('Manifest dread, manifest. It explores and investigates.'), ['Manifest dread', 'manifest', 'explores', 'investigates']);
  assert.deepEqual(terms('显化惧象。显化。', 'zhs'), ['显化惧象', '显化']);
  assert.equal(detectChineseVariant('召集'), 'zhs');
  assert.equal(detectChineseVariant('目标生物具有飞行。'), 'zhs');
  assert.equal(detectChineseVariant('目標生物具有飛行。'), 'zht');
});

function fixture(popover = true) {
  const calls = [], timers = new Map();
  const window = eventTarget({ innerWidth: 320, innerHeight: 400 });
  const document = eventTarget({
    body: interactiveNode('body'), createTextNode: textNode,
    createElement(tag) {
      const node = interactiveNode(tag);
      if (popover) {
        node.showPopover = () => { calls.push(['show', node.hidden]); node.open = true; };
        node.hidePopover = () => { calls.push(['hide', node.hidden]); node.open = false; };
      }
      return node;
    },
  });
  const context = { window, document, URLSearchParams,
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); } };
  runInNewContext(asset('mana_symbols.js'), context);
  runInNewContext(script, context);
  const container = interactiveNode('div');
  const manaSymbols = window.MTGManaSymbols.createRenderer();
  const api = window.MTGKeywordTooltips.create({ manaSymbols, container });
  const tip = document.body.querySelector('.kw-tooltip');
  tip.rect = { width: 160, height: 50 };
  const text = 'Convoke, haste, ward {1}.\n{T}: Add {G}.';
  api.renderText(container, text, { lang: 'en' });
  const [first, second] = container.children.filter(n => n.className === 'kw-term');
  const enter = (node = first) => container.emit('mouseover', { target: node });
  return { api, calls, container, document, enter, first, second, text, timers, tip, window };
}

test('永远的朋友连同拍档前缀整体命中，附带提醒文字时仍保留整体悬停且不拆出普通拍档', () => {
  for (const [lang, name, reminder] of [
    ['en', 'Partner—Friends forever', ' (You can have two commanders if both have friends forever.)'],
    ['zhs', '拍档～永远的朋友', '（若两者均具有永远的朋友异能，你可以有两名指挥官。）'],
    ['zht', '拍檔—永遠的朋友', '（若兩者均具有永遠的朋友異能，你可以有兩名指揮官。）'],
  ]) {
    for (const input of [name, name + reminder]) {
      const hits = Array.from(tokenizeRulesText(input, { lang })).filter(t => t.type === 'keyword');
      assert.deepEqual(hits.map(t => [t.id, t.text]), [['friends-forever', name]], input);
    }
  }
});

test('博士的旅伴要求另一名指挥官是生物类别仅有时间领主与博士的传奇生物', () => {
  const companion = KEYWORDS.find(entry => entry.id === 'doctors-companion');
  assert.match(companion.en.text, /a legendary creature whose creature types are Time Lord and Doctor and no other creature types/);
  assert.match(companion.zhs.text, /另一名指挥官是博士（生物类别仅有时间领主与博士的传奇生物）/);
  assert.match(companion.zht.text, /另一名指揮官是博士（生物類別僅有時間領主與博士的傳奇生物）/);
});

test('指挥官复合关键字显示各自的名称、条款与说明', () => {
  const { api, container, enter, tip } = fixture();
  for (const [id, rule, en, zhs, zht, meaning] of [
    ['commander-ninjutsu', '702.49d', 'Commander ninjutsu', '指挥官忍术', '指揮官忍術', /hand or the command zone.*unblocked.*tapped and attacking/i],
    ['friends-forever', '702.124i', 'Friends forever', '永远的朋友', '永遠的朋友', /two commanders if both have friends forever/i],
    ['doctors-companion', '702.124m', "Doctor's companion", '博士的旅伴', '博士的旅伴', /two commanders if the other is the Doctor/i],
  ]) {
    const forms = [['en', en], ['zhs', zhs], ['zht', zht]];
    if (id === 'doctors-companion') forms.push(['en', 'Doctor’s companion']);
    for (const [lang, name] of forms) {
      api.renderText(container, name + (id === 'commander-ninjutsu' ? ' {U}{B}' : ''), { lang });
      const triggers = container.children.filter(n => n.className === 'kw-term');
      assert.deepEqual(triggers.map(n => [n.dataset.kwId, n.textContent]), [[id, name]]);
      enter(triggers[0]);
      assert.equal(tip.querySelector('.kw-tooltip-title').textContent, lang === 'en' ? en : name);
      assert.equal(tip.querySelector('.kw-tooltip-rule').textContent, 'CR ' + rule);
      const body = tip.querySelector('.kw-tooltip-body').textContent;
      if (lang === 'en') assert.match(body, meaning);
      else if (id === 'commander-ninjutsu') assert.match(body, lang === 'zhs' ? /手牌或统帅区/ : /手牌或指揮官區/);
    }
  }
});

test('悬停使用共享提示框、原文与符号可复制、延时可撤销、左右夹紧及上下翻转', () => {
  const { calls, container, enter, first, second, text, timers, tip, window } = fixture();
  assert.equal(tip.attrs.role, 'tooltip');
  assert.equal(tip.attrs.popover, 'manual');
  assert.ok(tip.hidden);
  assert.equal(first.tag, 'span');
  assert.equal(first.tabIndex, 0);
  assert.equal(first.attrs['aria-describedby'], undefined);
  assert.deepEqual(first.dataset, { kwId: 'convoke', kwLang: 'en' });
  enter();
  assert.equal(first.attrs['aria-describedby'], 'kw-tooltip');
  assert.equal(tip.hidden, false);
  assert.equal(tip.open, true);
  assert.equal(tip.querySelector('.kw-tooltip-head').querySelector('.kw-tooltip-title').textContent, 'Convoke');
  assert.equal(tip.querySelector('.kw-tooltip-rule').textContent, 'CR 702.51');
  assert.equal(tip.querySelector('.kw-tooltip-body').querySelector('img').alt, '{1}');
  assert.equal(window.MTGManaSymbols.extractText(container), text);
  assert.deepEqual(tip.style, { left: '8px', top: '44px' });
  container.emit('mouseout', { target: first });
  assert.deepEqual([...timers.values()], [120]);
  tip.emit('mouseenter');
  assert.equal(timers.size, 0);
  second.rect = { top: 10, bottom: 30, left: 270, width: 50 };
  enter(second);
  assert.equal(first.attrs['aria-describedby'], undefined);
  assert.equal(second.attrs['aria-describedby'], 'kw-tooltip');
  assert.equal(tip.querySelector('.kw-tooltip-body').querySelector('img').alt, '{T}');
  assert.deepEqual(tip.style, { left: '152px', top: '36px' });
  tip.emit('mouseleave');
  [...timers.keys()][0]();
  assert.ok(tip.hidden && !tip.open);
  assert.equal(second.attrs['aria-describedby'], undefined);
  assert.deepEqual(calls, [['show', false], ['hide', false], ['show', false], ['hide', false]]);
});

test('键盘 Escape 仅在提示可见时拦截，对话框关闭、失焦和无 Popover 宿主', () => {
  const { container, document, first, tip } = fixture(false);
  const dialog = first.dialog = interactiveNode('dialog');
  let prevented = 0, stopped = 0;
  const key = key => document.emit('keydown', { key, preventDefault() { prevented++; }, stopPropagation() { stopped++; } });
  assert.equal(document.captures('keydown'), true);
  const focus = () => container.emit('focusin', { target: first });
  focus();
  assert.equal(tip.attrs.popover, undefined);
  assert.equal(dialog.querySelector('.kw-tooltip'), tip);
  assert.equal(document.body.querySelector('.kw-tooltip'), undefined);
  key('Enter');
  assert.equal(tip.hidden, false);
  key('Escape');
  assert.equal(tip.hidden, true);
  key('Escape');
  assert.deepEqual([prevented, stopped], [1, 1]);
  focus();
  container.emit('focusout', { target: first });
  assert.ok(tip.hidden);
  focus();
  dialog.emit('close');
  assert.ok(tip.hidden);
  assert.equal(first.attrs['aria-describedby'], undefined);
});

test('滚动排除提示框及其子节点，视口、后台和主动清理同步取消计时与关联', () => {
  const { api, container, document, enter, first, timers, tip, window } = fixture();
  assert.equal(document.captures('scroll'), true);
  enter();
  for (const target of [tip, tip.querySelector('img')]) document.emit('scroll', { target });
  document.emit('visibilitychange');
  assert.ok(!tip.hidden);
  document.hidden = true;
  for (const close of [() => document.emit('scroll', { target: container }), () => window.emit('resize'),
    () => document.emit('visibilitychange'), () => window.emit('pagehide'), api.hide]) {
    enter();
    container.emit('mouseout', { target: first });
    close();
    assert.equal(timers.size, 0);
    assert.ok(tip.hidden && !tip.open);
    assert.equal(first.attrs['aria-describedby'], undefined);
  }
});

test('宿主拒绝 Popover 时仍可显示普通提示并清理', () => {
  const { api, tip, enter } = fixture();
  tip.showPopover = () => { throw Error('unavailable'); };
  enter();
  assert.equal(tip.attrs.popover, undefined);
  assert.equal(tip.hidden, false);
  api.hide();
  assert.equal(tip.hidden, true);
});

test('繁中词形与规则说明沿用万智牌词汇，包括旧印次别名', () => {
  const byId = new Map(KEYWORDS.map(entry => [entry.id, entry]));
  for (const [id, title] of Object.entries({
    'lifelink': '繫命', 'soulbond': '魂繫', 'echo': '迴響', 'wither': '乾枯', 'miracle': '奇蹟',
    'collect-evidence': '蒐證', 'enlist': '徵召', 'reach': '延勢', 'deathtouch': '死觸', 'scry': '占卜',
  })) assert.equal(byId.get(id).zht.name, title);
  const mainland = /法[术術]力|法[术術]时机|法術時機|抓|牌手|回響|搜證|奇跡|征召|系命|魂系|防御|合並|游戲|[筹谋环语异术战坟场库费击蓝进飞闪独个标伤张弃获从后]/;
  for (const entry of KEYWORDS) {
    const { name, text, alias, reminderHints } = entry.zht;
    for (const value of [name, text, alias || '', ...reminderHints.map(r => r.source)]) {
      assert.doesNotMatch(value, mainland, entry.id);
    }
    if (alias) {
      const found = tokenizeRulesText(alias, { lang: 'zht' }).find(t => t.id === entry.id);
      assert.ok(found, entry.id + ' ' + alias);
    }
  }
  assert.deepEqual(terms('蒐證6，迴響{1}，奇蹟{W}，徵召，乾枯，魂繫', 'zht'), ['蒐證', '迴響', '奇蹟', '徵召', '乾枯', '魂繫']);
  for (const [text, lang, expected] of [
    ['伪装{5}{G}\n匿伏你的牌库顶牌。', 'zhs', ['disguise', 'cloak']],
    ['选择身世，背景选择，急袭{R}，闪电击', 'zhs', ['choose-a-background', 'choose-a-background', 'blitz']],
    ['神器共鳴，與誘敵手勞琳拍檔，見習', 'zht', ['affinity-for', 'partner-with', 'training']],
    ['联手～每当另一个生物在你的操控下进战场时，抓一张牌。', 'zhs', []],
    ['具有拍檔異能', 'zht', ['partner']],
    ['以神器化炼{3}{W}', 'zhs', ['craft']],
  ]) assert.deepEqual(Array.from(tokenizeRulesText(text, { lang })).filter(t => t.id).map(t => t.id), expected);
});

test('实牌规则正文关键字均激活，括号内不重复标亮，牌名只掩码自引用', () => {
  assert.deepEqual(terms('飞行，警戒，死触，系命\n在你的结束步骤开始时，增殖。（你选择任意数量其上有指示物的永久物和／或牌手，然后在其上放置一个它已有之种类的指示物。）', 'zhs'), ['飞行', '警戒', '死触', '系命', '增殖']);
  assert.deepEqual(terms('佩带此武具的生物具有敏捷与帷幕异能。（它不能成为咒语或异能的目标。）\n佩带{0}', 'zhs'), ['敏捷', '帷幕', '佩带']);
  assert.deepEqual(terms('帷幕，辟邪（它不能成为由对手操控之咒语或异能的目标。）', 'zhs'), ['帷幕', '辟邪']);
  assert.deepEqual(terms('Equip target creature with Flying Ace. It gains flying.', 'en', ['Flying Ace']), ['Equip', 'flying']);
  assert.deepEqual(terms('Artifacts have islandwalk (Reminder.) and flying.'), ['islandwalk', 'flying']);
  assert.deepEqual(terms('它获得反红保护（规则提示）。', 'zhs'), ['反红保护']);
  assert.deepEqual(terms('飞行\n（说明（套叠)）', 'zhs'), ['飞行']);
  assert.deepEqual(terms('Hexproof, shroud (This creature can’t be the target of spells or abilities your opponents control.)'), ['Hexproof', 'shroud']);
});
