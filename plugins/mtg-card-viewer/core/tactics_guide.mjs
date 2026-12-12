import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const list = value => Array.isArray(value) ? value : [];
const strings = value => (typeof value === 'string' ? [value] : list(value)).filter(s => typeof s === 'string' && s.trim());
const rows = value => list(value).filter(v => v && typeof v === 'object');
const unique = values => [...new Set(values)];
const plain = text => ({ text });
const ref = (card, text = card) => ({ card, text });
const mv = n => Number.isFinite(n) ? 'MV ' + n : '';

export function safeUrl(value, combo = false) {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password &&
      (!combo || u.hostname === 'commanderspellbook.com') ? u.href : '';
  } catch { return ''; }
}

// The callback can reuse a cached result after fstat, before reading the descriptor.
export async function withTacticsFile(directory, file, consume) {
  let handle, stat, path;
  try {
    if (directory && typeof file === 'string' && /^[^/\\\0]+\.txt$/u.test(file)) {
      const root = join(await realpath(dirname(directory)), basename(directory));
      path = join(root, file.slice(0, -4) + '.tactics.json');
      if (await realpath(path) === path) {
        handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        stat = await handle.stat();
      }
    }
  } catch { /* Missing and inaccessible snapshots use the current deck. */ }
  try {
    const valid = stat?.isFile() && stat.size <= 2 * 1024 * 1024;
    return await consume([path || '', valid ? stat.mtimeMs : null, valid ? stat.size : null], async () => {
      if (!valid) return {};
      try {
        const bytes = await handle.readFile();
        if (bytes.length !== stat.size) return {};
        return JSON.parse(bytes.toString()) || {};
      } catch { return {}; }
    });
  } finally { await handle?.close(); }
}

const common = [
  'Orcish Bowmasters','Drannith Magistrate','Collector Ouphe','Null Rod','Rule of Law','Deafening Silence',
  'Archon of Emeria','Rest in Peace',"Grafdigger's Cage",'Cursed Totem','Opposition Agent','Aven Mindcensor',
  'Torpor Orb','Notion Thief','Narset, Parter of Veils','Stony Silence','Karn, the Great Creator',
  'Dauthi Voidwalker','Soul-Guide Lantern','Blood Moon','Linvala, Keeper of Silence',
  'Darksteel Mutation','Imprisoned in the Moon',
];
const han = /\p{Script=Han}/u;
function shadow(s) {
  return Array.from(s.normalize('NFC'), c => {
    if ("’ʼ＇".includes(c)) return "'";
    if (c === '　') return ' ';
    const lower = c.toLowerCase();
    return lower.length === c.length ? lower : c;
  }).join('');
}
export function tokenContext(cards = [], explicit = [], names = new Map()) {
  const lookup = new Map(), lengths = new Map();
  function add(alias, card, level) {
    if (!alias || !card) return;
    const key = shadow(alias.replace(/\*+$/, '').trim());
    if (!key || lookup.has(key)) return;
    const chinese = han.test(key);
    const free = chinese ? (key.match(/\p{Script=Han}/gu) || []).length >= 3 : key.includes(' ');
    lookup.set(key, { card, level, chinese, free });
    if (!free && (level === 4 || (level !== 1 && chinese))) return;
    if (!lengths.has(key[0])) lengths.set(key[0], new Set());
    lengths.get(key[0]).add(key.length);
  }
  for (const c of cards) {
    for (const name of [c.en_name,c.zh_name,c.full_name,c.vault_zh_name].filter(Boolean)) {
      add(name,c.en_name,1);
      add(name.split(' // ')[0],c.en_name,1);
    }
  }
  const declared = new Set([...common, ...strings(explicit)]);
  for (const name of declared) {
    add(name,name,2);
    add(name.split(' // ')[0],name,2);
  }
  for (const [alias, c] of names) add(alias,c.en_name,declared.has(c.en_name) ? 2 : 4);
  for (const [first, sizes] of lengths) lengths.set(first, [...sizes].sort((a,b) => b-a));
  return { lookup, lengths };
}
const word = c => !!c && /[\p{Script=Latin}\p{N}_]/u.test(c);
export function tokenizeRichText(value, ctx, allowFree = true) {
  const source = (typeof value === 'string' ? value : '').normalize('NFC'), s = shadow(source);
  const tokens = [], urls = [...source.matchAll(/https?:\/\/[^\s<>）)]+/gi)];
  let start = 0, url = 0;
  const marker = /\[\[([^\]\n]+)\]\]|\x60([^\x60\n]+)\x60|「([^」\n]+)」/gy;
  for (let i = 0; i < source.length;) {
    if (urls[url]?.index === i) { i += urls[url++][0].length; continue; }
    const limit = urls[url]?.index ?? s.length;
    let end, card, label;
    marker.lastIndex = i;
    const m = marker.exec(source);
    if (m && marker.lastIndex <= limit) {
      label = m[1] ?? m[2] ?? m[3];
      card = ctx.lookup.get(shadow(label))?.card;
      if (!card && m[1] && /^[A-Z][A-Za-z0-9 ',.：:/!?-]{0,120}$/.test(label)) card = label;
      if (card) end = marker.lastIndex;
    }
    if (!end) {
      let bestLevel = Infinity;
      for (const n of ctx.lengths.get(s[i]) || []) {
        if (i+n > limit) continue;
        const hit = ctx.lookup.get(s.slice(i,i+n));
        if (!hit || hit.level >= bestLevel || (hit.chinese && !hit.free && hit.level !== 1) || (hit.level === 4 && (!allowFree || !hit.free))) continue;
        if (!hit.chinese && (word(s[i-1]) || word(s[i+n]))) continue;
        end = i+n; card = hit.card; label = source.slice(i,end); bestLevel = hit.level;
        if (bestLevel === 1) break;
      }
    }
    if (!end) { i++; continue; }
    if (start < i) tokens.push(plain(source.slice(start,i)));
    tokens.push(ref(card,label));
    start = i = end;
  }
  if (start < source.length) tokens.push(plain(source.slice(start)));
  return tokens;
}

const separatedCards = (names, separator) => names.flatMap((n,i) => i ? [plain(separator),ref(n)] : [ref(n)]);
const categories = { direct_win:'直接致胜', conditional_win:'条件致胜', resource_engine:'资源引擎', synergy:'局部配合' };
const tiers = { game_winning:'direct_win', infinite_engine:'resource_engine', value:'synergy' };
const zones = { H:'手牌', B:'战场', G:'坟场', C:'统帅区', L:'牌库', E:'放逐区' };
const outputs = { 'Win the game':'赢得游戏', 'Infinite turns':'无限额外回合', 'Infinite card draw':'无限抓牌',
  'Infinite colored mana':'无限有色法术力', 'Infinite colorless mana':'无限无色法术力',
  'Infinite damage':'无限伤害', 'Infinite storm count':'无限风暴数','Exile your library':'放逐自己的牌库' };
function comboView(c, custom, rich) {
  const category = Object.hasOwn(categories,c.classification) ? c.classification : tiers[c.tier] || 'synergy';
  const uses = list(c.uses || c.cards).map(v => typeof v === 'string' ? {card:v} : v).filter(v => v?.card);
  const lines = v => strings(v).flatMap(s => s.split(/\r?\n/)).filter(Boolean).map(s => rich(s,false));
  return { id:String(c.id ?? c.name ?? ''), title:c.name ? rich(c.name,false) : separatedCards(uses.map(u => u.card),' + '),
    category, category_label:categories[category], custom, mana_needed:c.manaNeeded || mv(c.manaValueNeeded),
    needs_cmd:!!c.needs_cmd, needs_gy:!!c.needs_gy, groups:list(c.groups).map(strings),
    uses:uses.map(u => ({card:u.card, quantity:u.quantity ?? 1, zones:strings(u.zones).map(z => zones[z] || z),
      state:lines([u.battlefieldCardState,u.graveyardCardState,u.exileCardState,u.libraryCardState])})),
    produces:strings(c.produces).map(s => outputs[s] || s), url:safeUrl(c.url,true),
    prerequisites:lines([...strings(c.easyPrerequisites),...strings(c.notablePrerequisites),...strings(c.prerequisites)]),
    steps:lines(strings(c.steps).length ? c.steps : c.description), note:lines(c.notes || c.note) };
}
const typeTests = {
  creature:/\bCreature\b|生物/i, enchantment:/\bEnchantment\b|结界/i, artifact:/\bArtifact\b|神器/i,
  spell:/\b(?:Instant|Sorcery)\b|瞬间|法术(?!力)/i, land:/\bLand\b|地牌/i,
};
const tutorRules = new Map();
function rule(names, scope, accepts) { for (const name of names) tutorRules.set(name,{scope, accepts}); }
const typed = (...kinds) => c => kinds.some(k => typeTests[k].test(c.type_line || c.primary_category));
rule(['Demonic Tutor','Vampiric Tutor','Imperial Seal','Profane Tutor'],'任意牌',() => true);
rule(['Enlightened Tutor'],'神器或结界，置于牌库顶',typed('artifact','enchantment'));
rule(['Mystical Tutor'],'瞬间或法术，置于牌库顶',typed('spell'));
rule(['Worldly Tutor',"Eladamri's Call",'Formidable Speaker'],'生物牌',typed('creature'));
rule(['Finale of Devastation',"Nature's Rhythm",'Chord of Calling'],'生物，须支付相应的 X',typed('creature'));
rule(["Green Sun's Zenith"],'绿色生物，须支付相应的 X');
rule(['Tolaria West'],'易质找法术力值为 0 的牌',c => c.cmc === 0);
rule(["Urza's Saga"],'印制法术力费用恰为 {0} 或 {1} 的神器',c => typed('artifact')(c) && !typed('creature')(c) &&
  [0,1].includes(c.cmc) && /^\{[01]\}$/.test(c.mana_cost));
rule(['Sterling Grove'],'结界，置于牌库顶',typed('enchantment'));
rule(['Crop Rotation'],'牺牲一块地，找地进战场',typed('land'));
rule(['Moonsilver Key'],'有法术力异能的神器或基本地');
rule(['Intuition','Gifts Ungiven'],'分堆检索，须考虑对手的选择');
rule(["Praetor's Grasp"],'检索对手的牌库');
rule(['Wishclaw Talisman'],'找任意牌，结算后对手获得护符');
rule(['Beseech the Mirror'],'任意牌，议价可免费施放法术力值至多 4 的牌');

function threatProfiles(summary, synergies, cards) {
  const artifacts = cards.filter(typed('artifact')).reduce((n,c) => n+(c.qty || 1),0);
  return [
    [summary.gy_dependent === true,'坟场封锁',['Rest in Peace',"Grafdigger's Cage",'Dauthi Voidwalker','Soul-Guide Lantern'],'路线需要从坟场回收或施放组件。'],
    [strings(synergies.fast_mana).length >= 5 || artifacts >= 14,'神器封锁',['Collector Ouphe','Null Rod','Stony Silence','Karn, the Great Creator'],'核对神器法术力被关停后还能支付的费用。'],
    [strings(synergies.draw_engines).length >= 6,'抓牌惩罚',['Orcish Bowmasters','Notion Thief','Narset, Parter of Veils'],'额外抓牌可能受限，或给对手创造伤害。'],
    [strings(synergies.tutors).length >= 5,'检索封锁',['Opposition Agent','Aven Mindcensor'],'启动导师前先确认能否正常检索。'],
    [summary.cmd_dependent === true,'主将封锁',['Drannith Magistrate','Darksteel Mutation','Imprisoned in the Moon'],'主将无法施放或失去异能时，相关路线会中断。'],
    [summary.win_line_count >= 2 && Number.isFinite(summary.fastest_mv) && summary.fastest_mv <= 4,'连咒限制',['Rule of Law','Deafening Silence','Archon of Emeria'],'同回合多次施咒的路线需要先解除限制。'],
  ].filter(r => r[0]).slice(0,5);
}

// Only nominate answers with a known applicable target; a disruption bucket alone is insufficient.
const creatureHate = new Set(['Dauthi Voidwalker','Collector Ouphe','Orcish Bowmasters','Notion Thief',
  'Opposition Agent','Aven Mindcensor','Drannith Magistrate','Archon of Emeria']);
function answersFor(threats, disruption, inDeck) {
  const candidates = inDeck(['spot_removal','wipes_and_art_ench_removal','free_counters','cheap_counters_and_blasts']
    .flatMap(k => strings(disruption[k])));
  const universal = ['Cyclonic Rift','Otawara, Soaring City','Void Rend','Chaos Warp','Force of Will','Pact of Negation'];
  const creature = ['Swords to Plowshares','Path to Exile','Deadly Rollick','Toxic Deluge'];
  const choices = candidates.filter(n => universal.includes(n) || threats.some(c => creatureHate.has(c)) && creature.includes(n));
  return choices.slice(0,4);
}

function autoCounterplay(threats, disruption, inDeck) {
  const candidates = answersFor(threats,disruption,inDeck);
  const counters = candidates.filter(n => ['Force of Will','Pact of Negation'].includes(n));
  const removal = candidates.filter(n => !counters.includes(n));
  const result = [];
  if (counters.length) result.push(plain('锁件仍在堆叠时可用 '), ...separatedCards(counters,'、'), plain('。'));
  if (removal.length) result.push(plain('进场后按永久物类型选用 '), ...separatedCards(removal,'、'), plain('。'));
  return result.length ? result : [plain('当前资料未确认可直接移除该锁件的牌。')];
}

export function buildTacticsGuide(raw, deck, cards, dictionaryNames = new Map()) {
  const t = raw ?? {};
  const guide = t.guide || {};
  // True and legacy omissions use the authored guide. False, null and malformed flags fall back.
  const { reviewed_list = true } = t;
  const guideApproved = raw?.reviewed_list !== false && raw?.reviewed_list !== null;
  const hand = guideApproved && typeof reviewed_list === 'boolean' ? guide.tactical_guide || {} : {};
  const core = hand.core_plan || {}, mull = hand.mulligan || {}, tutors = hand.tutors || {}, hate = hand.hate_strategy || {};
  const profile = t.tactical_profile || {}, syn = profile.synergies || {}, disruption = profile.disruption || {};
  const win = profile.win_lines || {}, summary = win.summary || {}, opening = t.strategy?.mulligan || {};
  const custom = rows(t.custom_combos), spellbook = rows(t.spellbook_combos);
  const byName = new Map(cards.map(c => [c.en_name,c]));
  const inDeck = names => unique(strings(names).filter(n => byName.has(n)));
  const commanderNames = cards.filter(c => c.role === 'commander').map(c => c.en_name);
  const packages = rows(mull.packages ?? opening.packages);
  const explicit = [...strings(core.key_cards), ...rows(core.win_lines).flatMap(l => strings(l.cards)),
    ...rows(hate.threats).flatMap(v => [...strings(v.cards), ...strings(v.answers)]),
    ...rows(tutors.items).flatMap(v => [v.card,...rows(v.targets).flatMap(g => strings(g.cards))]),
    ...rows(guide.reminders).map(r => r.watch),...strings(guide.pilot_targets),
    ...rows(win.lines).flatMap(l => strings(l.cards)),
    ...packages.flatMap(p => list(p.groups).flatMap(strings)),...strings(mull.bottom),
    ...custom.flatMap(c => [...strings(c.cards),...list(c.groups).flatMap(strings)]),
    ...spellbook.flatMap(c => list(c.uses).map(v => typeof v === 'string' ? v : v?.card))].filter(Boolean);
  const ctx = tokenContext(cards,explicit,dictionaryNames);
  const rich = (s,free) => tokenizeRichText(s,ctx,free);
  const paragraphs = v => strings(v).flatMap(s => s.split(/\r?\n/)).filter(Boolean).map(s => rich(s));
  const sequence = names => separatedCards(names,'、');
  const fallbackLines = [...custom, ...rows(win.lines).filter(l => ['direct_win','conditional_win'].includes(l.classification))];
  if (win.combat_or_voltron_plan) fallbackLines.push(win.combat_or_voltron_plan);
  const winLines = rows(core.win_lines ?? fallbackLines).map(l => ({
    title:l.title || l.name ? rich(l.title || l.name) : [plain(l === win.combat_or_voltron_plan ? '战斗路线' : '组件路线')],
    kind:l.classification || l.kind || 'synergy', cards:strings(l.cards),
    mana_needed:typeof l.mana_needed === 'string' ? l.mana_needed : mv(l.mana_needed ?? l.manaValueNeeded),
    description:rich(l.description || l.note), needs_cmd:!!l.needs_cmd, needs_gy:!!l.needs_gy, url:safeUrl(l.url,true),
  }));
  const keyCards = inDeck(core.key_cards ?? [...strings(guide.pilot_targets),...strings(summary.key_threat_cards)]).slice(0,12);
  const plans = paragraphs(core.summary ?? strings(guide.plan).map(s => s.replace(/^来源观点[：:]\s*/, '')));
  if (!plans.length) plans.push([...sequence(commanderNames),plain(winLines.length ? '可围绕下列路线推进。' : '暂未记录明确的致胜路线。')]);
  const lands = list(opening.lands).length || cards.filter(c => c.note_section_label === '地牌').reduce((n,c) => n+c.qty,0);
  const suggestions = inDeck([...strings(syn.fast_mana).slice(0,3),...strings(syn.draw_engines).slice(0,3)]);
  const mullSummary = paragraphs(mull.summary);
  if (!mullSummary.length) mullSummary.push([plain('地牌位 '+lands+' 张。先核对起手颜色与前两回合费用。'),
    ...(suggestions.length ? [plain('可考虑的起手件：'),...sequence(suggestions)] : [])]);

  const namePool = inDeck([...strings(t.strategy?.tutors),...strings(syn.tutors),...cards.map(c=>c.en_name).filter(n=>tutorRules.has(n))]);
  const targets = inDeck([...keyCards,...strings(syn.draw_engines),...strings(disruption.spot_removal)]);
  const items = tutors.items != null ? rows(tutors.items).filter(i => byName.has(i.card)).map(i => ({
    card:i.card, scope:rich(i.scope), targets:rows(i.targets).map(g => ({
      scenario:rich(g.scenario), cards:inDeck(g.cards), reason:rich(g.reason),
    })),
  })) : namePool.map(card => {
    const rule = tutorRules.get(card);
    const options = targets.filter(n => {
      const c = byName.get(n);
      return n !== card && c.role !== 'commander' && Object.values(typeTests).some(re => re.test(c.type_line || c.primary_category)) &&
        rule?.accepts?.(c);
    });
    return {card, scope:[plain(rule?.scope || '依牌面检索条件选择')],
      targets:options.length ? [{scenario:[plain('可检索的组件')],cards:options.slice(0,5),reason:[]}] : []};
  });
  const autoThreats = threatProfiles(summary,syn,cards);
  const threats = hate.threats ? rows(hate.threats).map(h => ({category:rich(h.category), severity:h.severity, cards:strings(h.cards), impact:rich(h.impact),
    answers:inDeck(h.answers), counterplay:rich(h.counterplay)})) : autoThreats.map(([,category,names,impact],i) => ({
      category:[plain(category)],severity:i < 2 ? 'high' : 'medium', cards:names, impact:[plain(impact)],
      answers:answersFor(names,disruption,inDeck), counterplay:autoCounterplay(names,disruption,inDeck) }));
  return {
    core_plan:{summary:plans,win_lines:winLines,key_cards:keyCards,notes:paragraphs(deck.notes_markdown)},
    mulligan:{summary:mullSummary,keep_criteria:paragraphs(mull.keep_criteria),ship_criteria:paragraphs(mull.ship_criteria),
      packages:packages.map(p => ({name:rich(p.name),groups:list(p.groups).map(g=>inDeck(g)),sameTurn:!!(p.sameTurn ?? p.same_turn),note:rich(p.note)})),
      bottom:inDeck(mull.bottom ?? opening.bottom), lands},
    tutors:{summary:paragraphs(tutors.summary),items},
    hate_strategy:{summary:paragraphs(hate.summary),threats,stax_locks:inDeck(disruption.stax_locks),
      reminders:rows(guide.reminders).map(r => ({watch:r.watch,response:rich(r.response),url:safeUrl(r.source)}))},
    combos:[...custom.map(c=>comboView(c,true,rich)),...spellbook.map(c=>comboView(c,false,rich))]
      .sort((a,b)=>Object.keys(categories).indexOf(a.category)-Object.keys(categories).indexOf(b.category)),
  };
}
