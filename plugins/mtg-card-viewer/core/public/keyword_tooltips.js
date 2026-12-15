'use strict';

window.MTGKeywordTooltips = (() => {
  const GLOSSARY_META = {
    source: 'Wizards of the Coast — Magic: The Gathering Comprehensive Rules, CR 701/702, 207.2c',
    url: 'https://media.wizards.com/2026/downloads/MagicCompRules%2020261106.txt',
    version: '2026-11-06',
    localization: '三语释义按 CR 编写，中文用语参考威世智简繁中文牌面的标准提醒文字及机制说明。部分新机制的中文名称采用本词库译名。',
    glossaries: ['https://magic.wizards.com/zh-Hans/keyword-glossary', 'https://magic.wizards.com/zh-Hant/keyword-glossary'],
    cardText: 'https://gatherer.wizards.com/',
    chineseMechanics: ['https://magic.wizards.com/zh-Hans/news/feature/streets-of-new-capenna-mechanics',
      'https://magic.wizards.com/zh-Hant/news/feature/streets-of-new-capenna-mechanics'],
  };

  // Convert glossary data once, never the printed text. Phrases precede individual glyphs.
  const glyphPairs = [
    "与與 两兩 个個 临臨 为為 于於 亚亞 亲親 从從 仪儀 们們 优優 会會 传傳 伤傷 伪偽 体體 侣侶 侧側 倾傾",
    "兴興 内內 军軍 决決 减減 击擊 则則 刚剛 别別 剧劇 动動 励勵 势勢 区區 协協 单單 双雙 发發 变變",
    "叙敘 叠疊 号號 后後 吓嚇 员員 响響 唤喚 场場 坟墳 处處 复復 够夠 头頭 夸誇 对對 寻尋 导導 将將 尽盡",
    "属屬 岁歲 岛島 帅帥 带帶 帮幫 干乾 并並 库庫 应應 开開 异異 弃棄 张張 当當 征徵 态態 总總 惊驚 惧懼",
    "慑懾 戏戲 战戰 扬揚 扰擾 护護 报報 拥擁 择擇 挡擋 挥揮 换換 摄攝 数數 斗鬥 斩斬 无無 时時 昼晝 显顯",
    "术術 机機 杀殺 权權 条條 来來 构構 标標 树樹 档檔 检檢 横橫 欢歡 歼殲 气氣 没沒 泽澤 涌湧 涟漣 滞滯",
    "满滿 潜潛 灭滅 灵靈 点點 热熱 牺犧 状狀 独獨 献獻 环環 现現 电電 疯瘋 盘盤 码碼 礼禮 离離 种種 积積",
    "称稱 筑築 筹籌 类類 红紅 约約 纪紀 线線 练練 组組 结結 给給 统統 续續 维維 绿綠 缓緩 缠纏 缰繮 罗羅",
    "联聯 脉脈 脱脫 节節 获獲 蓝藍 虚虛 蛮蠻 装裝 规規 觅覓 视視 觉覺 触觸 计計 让讓 训訓 许許 设設 证證",
    "诈詐 词詞 试試 诚誠 该該 语語 诺諾 读讀 调調 谋謀 谐諧 贡貢 质質 贪貪 购購 贴貼 费費 赋賦 赠贈 赢贏",
    "跃躍 践踐 转轉 载載 较較 辉輝 边邊 迁遷 过過 还還 这這 进進 连連 迹跡 适適 选選 遗遺 闪閃 间間 队隊",
    "阶階 随隨 雏雛 韵韻 顶頂 顺順 须須 颂頌 预預 颜顏 额額 风風 飞飛 马馬 驰馳 驻駐 驾駕 骤驟 鹏鵬 黄黃",
    "龙龍 袭襲 师師 抓抽 里裡 余餘 万萬 丢丟 义義 习習 乱亂 夺奪 强強 炼煉 补補 见見 诵誦 贯貫 铭銘 隐隱 鸣鳴 远遠 仅僅 领領",
  ].join(' ').split(' ');
  const phrases = {
    法术师: "魔法師", 法术力: "魔法力", 法术: "巫術", 抓一张牌: "抽一張牌", 抓牌: "抽牌", 进战场: "進戰場",
    坟墓场: "墳墓場", 牌库: "牌庫", 咒语: "咒語", 异能: "異能", 系命: "繫命",
    魂系: "魂繫", 回响: "迴響", 干枯: "乾枯", 搜证: "蒐證", 奇迹: "奇蹟",
    征召: "徵召", 延势: "延勢", 死触: "死觸", 牌手: "玩家", 手牌或统帅区: "手牌或指揮官區", 统帅区: "統帥區",
    脱缰: "脫韁", 辟邪: "辟邪", 余响: "餘響", 复制: "複製", 复新: "復新",
    复原: "復原", 防御: "防禦", 反复: "反覆", 游戏: "遊戲", 合并: "合併",
  };
  const traditional = new Map(glyphPairs.map(pair => [pair[0], pair[1]]));
  for (const [from, to] of Object.entries(phrases)) traditional.set(from, to);
  const convert = new RegExp([...traditional.keys()].sort((a, b) => b.length - a.length).join('|'), 'g');
  const toTraditional = text => text.replace(convert, part => traditional.get(part));

  // Alternate names found on printed cards and in Chinese lookup records.
  const chineseAliases = {
    flanking: '侧面攻击', echo: '返响', megamorph: '威力变身', sunburst: '辉映',
    soulshift: '转生', replicate: '覆诵', recover: '复还', ripple: '涟动',
    'aura-swap': '灵气转换', fortify: '构工', transfigure: '易形', champion: '夺冠',
    prowl: '伺机', reinforce: '补强', conspire: '协力', unearth: '破坟',
    fuse: '融咒', tribute: '致敬', dethrone: '义勇', dash: '掩袭',
    renown: '铭勇', awaken: '醒转', escalate: '增效', melee: '乱斗',
    undaunted: '不屈', improvise: '拼造', assist: '助力', riot: '起事',
    boast: '炫威', cleave: '贯通', training: '见习', reconfigure: '重配',
    enlist: '征列', 'read-ahead': '跳读', 'for-mirrodin': '秘罗万岁！', bargain: '加码',
    craft: '化炼', spree: '追欢', freerunning: '自由奔跑', discover: '倾探',
    clash: '比点', cloak: '匿伏', blitz: '闪电', 'choose-a-background': '背景选择',
  };

  function kw(rule, context, paramStyle, name, zhName, text, zhText, enHint, zhHint) {
    const id = name.toLowerCase().replace(/[!']/g, '').replaceAll(' ', '-');
    const alias = chineseAliases[id];
    const zhtHint = new RegExp(toTraditional(zhHint.source), 'i');
    return { id, rule, context, paramStyle,
      en: { name, text, reminderHints: [enHint] },
      zhs: { name: zhName, alias, text: zhText, reminderHints: [zhHint] },
      zht: { name: toTraditional(zhName), alias: alias && toTraditional(alias), text: toTraditional(zhText), reminderHints: [zhtHint] },
      reminderHints: [enHint, zhHint, zhtHint] };
  }

  const KEYWORDS = [
    kw('702.2', 'any', 'none', "Deathtouch", "死触",
      "Damage this source deals to a creature is enough to destroy it, regardless of that creature’s toughness.",
      "此来源对生物造成的任意非零伤害均为致命伤害。", /any amount of damage/i, /任意数量的伤害|致命伤害/i),
    kw('702.3', 'any', 'none', "Defender", "守军",
      "This creature can’t attack.",
      "此生物不能攻击。", /(?:this creature|it) can['’]t attack\./i, /不能攻击。/i),
    kw('702.4', 'any', 'none', "Double strike", "连击",
      "It deals combat damage in both the first-strike and regular damage steps.",
      "它在先攻和通常的战斗伤害步骤中都造成战斗伤害。", /both first.strike/i, /先攻.{0,6}(?:普通|一般|通常)|造成两次战斗伤害/i),
    kw('702.5', 'ability', 'quality', "Enchant", "结附",
      "An Aura can target and stay attached only as specified by its enchant ability.",
      "灵气只能指定符合结附条件的目标，也只能结附于符合条件者。", /aura.{0,18}attached/i, /灵气.{0,10}结附/i),
    kw('702.6', 'ability', 'cost', "Equip", "佩带",
      "Pay the cost to attach this Equipment to target creature you control. Activate only as a sorcery.",
      "支付费用，将此武具贴附于目标由你操控的生物。只能于法术时机起动。", /attach (?:this equipment|to target creature)|equip only as a sorcery/i, /贴附(?:于|在)目标由你操控|只能于法术时机佩带/i),
    kw('702.7', 'any', 'none', "First strike", "先攻",
      "It deals combat damage before creatures without first or double strike.",
      "此生物比不具先攻或连击的生物先造成战斗伤害。", /combat damage before/i, /先造成战斗伤害|之前造成战斗伤害/i),
    kw('702.8', 'any', 'none', "Flash", "闪现",
      "You may cast this spell whenever you could cast an instant.",
      "你可以于能够施放瞬间的时机施放此咒语。", /any time you could cast an instant|any time you could play an instant/i, /施放瞬间的时机/i),
    kw('702.9', 'any', 'none', "Flying", "飞行",
      "Only creatures with flying or reach can block this creature.",
      "只有具飞行或延势异能的生物能阻挡此生物。", /(?:can['’]t|cannot) be blocked except by (?:creatures? with )?flying|(?:only|except by) creatures? with flying or reach/i, /(?:只能被|只有|除非|除).{0,10}飞行(?:或|和|与).{0,3}延势|飞行或延势.{0,14}(?:才能|能阻挡|阻挡它)|除非具有飞行或延势/i),
    kw('702.10', 'any', 'none', "Haste", "敏捷",
      "This creature can attack and activate its abilities with {T} or {Q} in their costs even if it just came under your control.",
      "即使此生物刚受你操控，它也能攻击，且你能起动其费用中含{T}或{Q}的异能。", /attack (?:and|or) .{0,24}(?:as soon|turn)|attack as soon/i, /能立刻攻击|进战场的回合.{0,8}攻击/i),
    kw('702.11', 'any', 'none', "Hexproof", "辟邪",
      "Opponents can’t target this permanent or player with their spells or abilities.",
      "对手操控的咒语或异能不能以此永久物或牌手为目标。", /(?:target|targeted).{0,45}(?:opponents? control|by your opponents?)/i, /对手.{0,9}(?:咒语|异能).{0,12}目标|不能成为.{0,5}对手/i),
    kw('702.12', 'any', 'none', "Indestructible", "不灭",
      "Destroy effects and lethal damage don’t destroy this permanent.",
      "消灭效应和致命伤害都不能消灭此永久物。", /can['’]t destroy|can['’]t be destroyed/i, /不能.{0,3}消灭/i),
    kw('702.13', 'ability', 'none', "Intimidate", "威吓",
      "Only artifact creatures and creatures sharing a color with it can block it.",
      "只有神器生物和与它有共通颜色的生物能阻挡它。", /artifact creatures.{0,25}share/i, /神器生物.{0,10}颜色/i),
    kw('702.14', 'pattern', 'quality', "Landwalk", "……行者",
      "It can’t be blocked if the defending player controls a land of the indicated kind.",
      "若防御牌手操控指定种类的地，此生物便不能被阻挡。", /defending player controls (?:an? )?(?:island|mountain|plains|forest|swamp|nonbasic)/i, /防御牌手操控.{0,8}地/i),
    kw('702.15', 'any', 'none', "Lifelink", "系命",
      "Damage dealt by this source also causes its controller to gain that much life.",
      "此来源造成伤害时，其操控者同时获得等量生命。", /(?:gain|gains) (?:that much|as much) life/i, /获得等量(?:的)?生命/i),
    kw('702.16', 'pattern', 'quality', "Protection from", "反……保护",
      "Prevent damage from sources of the stated quality. The protected object or player can’t be targeted, enchanted, equipped, fortified or blocked by the specified sources, as applicable.",
      "防止所述来源造成的伤害。具该特性的来源不能指定受保护者为目标。具该特性的灵气、武具或工事不能贴附于它，具该特性的生物不能阻挡它。", /blocked, targeted|targeted, dealt damage/i, /指定为目标.{0,12}造成伤害/i),
    kw('702.17', 'any', 'none', "Reach", "延势",
      "This creature can block creatures with flying.",
      "此生物能阻挡具飞行异能的生物。", /can block (?:creatures|a creature) with flying/i, /(?:能|可|可以)阻挡(?:具|有).{0,3}飞行/i),
    kw('702.18', 'any', 'none', "Shroud", "帷幕",
      "No spell or ability can target this permanent or player.",
      "任何咒语或异能都不能以此永久物或牌手为目标。", /(?:can.t|cannot) be the target of spells or abilities(?:[.,;)]|$)|(?:no|neither) (?:spells?|players?).{0,16}(?:target|abilities)/i, /(?:不能成为|不能是)(?:任何)?咒语或异能的目标|咒语或异能不能以.{0,8}为目标/i),
    kw('702.19', 'any', 'none', "Trample", "践踏",
      "After assigning lethal damage to all blockers, you may assign excess combat damage to what it attacks.",
      "向所有阻挡者分配致命伤害后，可将多余的战斗伤害分配给所攻击的对象。", /excess combat damage|excess damage to/i, /(?:多余|过量)的?(?:战斗)?伤害/i),
    kw('702.20', 'any', 'none', "Vigilance", "警戒",
      "Attacking doesn’t tap this creature.",
      "此生物攻击时不需横置。", /attacking doesn['’]t cause|attacking doesn['’]t tap/i, /攻击(?:时)?(?:不需|不会|无需)横置|攻击不会使.{0,6}横置/i),
    kw('702.21', 'any', 'cost', "Ward", "守护",
      "When an opponent’s spell or ability targets this permanent, counter it unless that opponent pays the ward cost.",
      "每当此永久物成为对手操控的咒语或异能的目标时，除非该对手支付守护费用，否则反击之。", /counter (?:it|that spell or ability) unless|unless.{0,32}pays?.{0,24}counter/i, /除非.{0,22}支付.{0,20}反击|counter it unless|counter that spell unless/i),
    kw('702.22', 'ability', 'none', "Banding", "联手",
      "Banding creatures and up to one other can attack as a band. Banding can let you assign opposing combat damage.",
      "具联手的生物可与至多一个其他生物结队攻击。联手也可让你决定对方如何分配战斗伤害。", /attack in a band/i, /结队攻击/i),
    kw('702.24', 'ability', 'cost', "Cumulative upkeep", "累积维持",
      "At your upkeep add an age counter, then sacrifice this unless you pay the cost for each age counter.",
      "在你的维持开始时，放一个岁月指示物，然后除非你为每个岁月指示物支付一次费用，否则牺牲之。", /age counter/i, /岁月指示物/i),
    kw('702.25', 'ability', 'none', "Flanking", "侧击",
      "Each creature without flanking that blocks this creature gets -1/-1 until end of turn when it blocks it.",
      "每当不具侧击的生物阻挡它，该阻挡者得-1/-1直到回合结束。", /without flanking/i, /不具侧击/i),
    kw('702.26', 'ability', 'none', "Phasing", "跃离",
      "Before you untap, this permanent phases out or returns if it phased out under your control. Phased-out objects are treated as nonexistent.",
      "在你的重置步骤重置前，此永久物跃离，或若在你操控下跃离则跃回。已跃离的物件视同不存在。", /as though (?:it|they) (?:doesn|don)/i, /视同不存在/i),
    kw('702.27', 'ability', 'cost', "Buyback", "购回",
      "Pay the additional cost as you cast this spell to return it to your hand as it resolves.",
      "施放时可支付此额外费用。若如此作，结算时将此咒语移回你手上。", /into your hand as it resolves/i, /结算时.{0,10}移回你手上/i),
    kw('702.28', 'ability', 'none', "Shadow", "次元幽影",
      "This creature can block or be blocked only by other creatures with shadow.",
      "此生物只能阻挡具次元幽影的生物，也只能被其阻挡。", /block or be blocked only by creatures with shadow/i, /只能阻挡具次元幽影/i),
    kw('702.29', 'ability', 'cost', "Cycling", "循环",
      "Pay the cost and discard this card from your hand to draw a card.",
      "支付费用并弃掉此牌来抓一张牌。", /discard this card: draw/i, /弃掉此牌[：:]抓/i),
    kw('702.29', 'pattern', 'cost', "Typecycling", "……循环",
      "Pay the cost and discard this card to find a card of the stated type in your library, reveal it, put it into your hand, then shuffle.",
      "支付费用并弃掉此牌，从牌库中搜寻指定类别的牌，展示并置于手上，然后洗牌。", /discard this card: search/i, /弃掉此牌[：:]从.{0,4}牌库/i),
    kw('702.30', 'ability', 'cost', "Echo", "回响",
      "At your upkeep, if this came under your control since your last upkeep began, sacrifice it unless you pay its echo cost.",
      "在你的维持开始时，若你从上次维持开始后才开始操控它，除非支付回响费用，否则牺牲之。", /since the beginning of your last upkeep/i, /上次维持/i),
    kw('702.31', 'ability', 'none', "Horsemanship", "马术",
      "Only creatures with horsemanship can block it.",
      "只有具马术的生物能阻挡它。", /except by creatures with horsemanship/i, /只有具马术/i),
    kw('702.32', 'ability', 'number', "Fading", "消退",
      "It enters with N fade counters. Remove one at your upkeep or sacrifice it if you can’t.",
      "它进战场时有N个消退指示物。在你的维持开始时移去一个，若无法移去则牺牲之。", /fade counter/i, /消退指示物/i),
    kw('702.33', 'ability', 'cost', "Kicker", "增幅",
      "You may pay this extra cost as you cast the spell. If you do, it’s kicked.",
      "施放咒语时可支付此额外费用。若如此作，它便已增幅。", /pay an additional [^.]* as you cast/i, /施放此咒语时.{0,8}额外支付/i),
    kw('702.33', 'ability', 'cost', "Multikicker", "多重增幅",
      "Pay this optional additional cost any number of times as you cast the spell.",
      "施放此咒语时可额外支付此费用任意多次。", /any number of times as you cast/i, /额外支付.{0,8}任意多次|任意次数地额外支付/i),
    kw('702.34', 'ability', 'cost', "Flashback", "返照",
      "Cast this card from your graveyard for its flashback cost. Exile it when it leaves the stack.",
      "可从坟墓场支付返照费用施放此牌。它离开堆叠时改为放逐之。", /exile it instead of putting it anywhere/i, /离开堆叠时.{0,6}放逐/i),
    kw('702.35', 'ability', 'cost', "Madness", "疯魔",
      "Discard this into exile. When you do, cast it for its madness cost or put it into your graveyard.",
      "弃掉此牌时将它弃到放逐区。如此作时，可支付疯魔费用施放它，否则置入坟墓场。", /discard (?:it|this card) into exile/i, /弃到放逐区/i),
    kw('702.36', 'ability', 'none', "Fear", "恐惧",
      "Only black creatures and artifact creatures can block it.",
      "只有黑色生物和神器生物能阻挡它。", /artifact creatures and.or black/i, /神器生物或黑色生物/i),
    kw('702.37', 'ability', 'cost', "Morph", "变身",
      "Cast this face down as a 2/2 for {3}. Turn it face up for its morph cost when you have priority.",
      "可支付{3}将此牌牌面朝下当作2/2生物施放。有优先权时可支付变身费用将它翻回正面。", /face down as a 2\/2 creature/i, /牌面朝下.{0,12}2\/2/i),
    kw('702.37', 'ability', 'cost', "Megamorph", "高阶变身",
      "Cast this face down as a 2/2 for {3}. Pay its megamorph cost to turn it face up with a +1/+1 counter.",
      "可支付{3}将它面朝下当作2/2生物施放。支付高阶变身费用翻回正面时放一个+1/+1指示物。", /its megamorph cost|turned face up.{0,25}counter/i, /翻回正面.{0,12}指示物/i),
    kw('702.40', 'ability', 'none', "Storm", "风暴",
      "When you cast this spell, copy it for each other spell cast earlier this turn. You may change targets.",
      "施放此咒语时，本回合在它之前每施放过一个咒语，便复制它一次。可另选目标。", /each spell cast before/i, /之前每施放/i),
    kw('702.41', 'pattern', 'quality', "Affinity for", "……亲和",
      "Each permanent of the specified kind you control reduces the cost to cast this spell by {1}.",
      "你每操控一个符合条件的永久物，施放此咒语便少支付{1}。", /less to cast for each/i, /每操控一个.{0,14}(?:少支付|减少)/i),
    kw('702.43', 'ability', 'number', "Modular", "套件",
      "It enters with N +1/+1 counters. When it goes from the battlefield to a graveyard, you may put a +1/+1 counter on target artifact creature for each +1/+1 counter it had.",
      "它进战场时上面有N个+1/+1指示物。当它从战场置入坟墓场时，可在目标神器生物上放等同数量的+1/+1指示物，数量以它离场时所具有的+1/+1指示物计算。", /its .1\/.1 counters on target artifact/i, /指示物.{0,8}目标神器生物/i),
    kw('702.44', 'ability', 'none', "Sunburst", "辉光",
      "For each color of mana spent to cast it, it enters with a +1/+1 counter if a creature, otherwise a charge counter.",
      "施放时每使用一种颜色的法术力，它进战场时便有一个指示物，生物用+1/+1指示物，其他用充电指示物。", /each color of mana spent/i, /每使用一种颜色/i),
    kw('702.45', 'ability', 'number', "Bushido", "武士道",
      "Whenever it blocks or becomes blocked, it gets +N/+N until end of turn.",
      "每当它阻挡或被阻挡时，便得+N/+N直到回合结束。", /blocks or becomes blocked, it gets/i, /阻挡或被阻挡时.{0,6}得/i),
    kw('702.46', 'ability', 'number', "Soulshift", "替身",
      "When this dies, you may return target Spirit card with mana value N or less from your graveyard to your hand.",
      "它死去时，可将目标法术力值不大于N的精怪牌从你的坟墓场移回手上。", /target spirit card/i, /目标精怪牌/i),
    kw('702.47', 'ability', 'quality_cost', "Splice", "通联",
      "As you cast a matching spell, reveal this card from hand and pay the splice cost to add its rules text to that spell.",
      "施放相符的咒语时，可展示手上此牌并支付通联费用，将此牌的规则叙述加到该咒语上。", /add this card.s effects/i, /规则叙述加/i),
    kw('702.49', 'ability', 'cost', "Ninjutsu", "忍术",
      "Pay the cost, reveal this card in hand and return an unblocked attacker you control to hand to put this onto the battlefield tapped and attacking.",
      "支付费用、展示手上此牌并将由你操控且未被阻挡的攻击生物移回手上，将此牌横置进战场且正进行攻击。", /return an unblocked/i, /未被阻挡.{0,8}移回/i),
    kw('702.49d', 'ability', 'cost', "Commander ninjutsu", "指挥官忍术",
      "While this card is in your hand or the command zone, pay the cost, reveal it, and return an unblocked attacker you control to its owner's hand. Put this card onto the battlefield tapped and attacking.",
      "此牌在手牌或统帅区时，可支付费用，展示此牌并将由你操控且未被阻挡的攻击生物移回其拥有者手上。将此牌横置进战场且正进行攻击。", /hand or (?:the )?command zone|return an unblocked/i, /手牌或统帅区|未被阻挡.{0,8}移回/i),
    kw('702.51', 'any', 'none', "Convoke", "召集",
      "Each untapped creature you control that you tap while paying for this spell pays for {1} or one mana of its color.",
      "施放此咒语时，你每横置一个由你操控的未横置生物，就能支付{1}或一点该生物颜色的法术力。", /creatures can help cast|each creature you tap/i, /生物能帮你施放|生物来协助施放|每横置一个.{0,10}生物.{0,20}(?:颜色|支付)/i),
    kw('702.52', 'ability', 'number', "Dredge", "发掘",
      "Instead of drawing, you may mill N cards to return this card from your graveyard to your hand if your library has at least N cards.",
      "若牌库至少有N张牌，可改为磨N张牌并将此牌从坟墓场移回手上，以此替代一次抓牌。", /instead mill/i, /改为磨/i),
    kw('702.53', 'ability', 'cost', "Transmute", "易质",
      "Pay the cost and discard this card to find a card with the same mana value in your library, reveal it, put it in hand and shuffle. Sorcery speed only.",
      "支付费用并弃掉此牌，从牌库搜寻法术力值相同的牌，展示并置于手上，然后洗牌。只能于法术时机起动。", /same mana value as this card|transmute only as a sorcery|search your library for a card with mana value/i, /法术力值相同|易质的时机视同法术/i),
    kw('702.54', 'ability', 'number', "Bloodthirst", "嗜血",
      "If an opponent took damage this turn, this creature enters with N +1/+1 counters.",
      "若对手本回合受过伤害，它进战场时有N个+1/+1指示物。", /opponent was dealt damage this turn/i, /对手本回合受过伤害/i),
    kw('702.55', 'ability', 'none', "Haunt", "缠身",
      "When this creature dies or this spell goes to the graveyard as it resolves, exile it haunting target creature.",
      "此生物死去或此咒语结算置入坟墓场时，将它放逐并缠身于目标生物。", /haunting target/i, /缠身于目标/i),
    kw('702.56', 'ability', 'cost', "Replicate", "复制",
      "Pay the additional cost any number of times. When you cast this, copy it once per payment and choose new targets if desired.",
      "施放时可反复支付额外费用。每支付一次便复制咒语一次，可另选目标。", /each time you paid/i, /每支付一次/i),
    kw('702.57', 'ability', 'none', "Forecast", "预报",
      "Activate this ability from hand only during your upkeep, once per turn, revealing the card until it leaves your hand or the step ends.",
      "只能在你的维持中从手上起动此异能，每回合一次。持续展示此牌直到它离开手牌或该步骤结束。", /only during your upkeep/i, /只能在你的维持/i),
    kw('702.58', 'ability', 'number', "Graft", "接殖",
      "It enters with N +1/+1 counters. As another creature enters, its arrival triggers the option to move one onto it.",
      "它进战场时有N个+1/+1指示物。每当另一个生物进战场时，可移一个给该生物。", /move a .1\/.1 counter from/i, /移一个.{0,6}指示物给/i),
    kw('702.59', 'ability', 'cost', "Recover", "复原",
      "When a creature goes to your graveyard from the battlefield, pay the cost to return this card from your graveyard to hand or exile it.",
      "生物从战场置入你的坟墓场时，可支付费用将此牌从坟墓场移回手上，否则放逐之。", /otherwise, exile this card/i, /否则放逐此牌/i),
    kw('702.60', 'ability', 'number', "Ripple", "涟漪",
      "When you cast it, you may reveal your top N cards, cast any with its name without paying its mana cost and put the rest on the bottom.",
      "施放时可展示牌库顶N张牌，不支付其法术力费用施放其中任意同名牌，其余置于牌库底。", /same name as this spell/i, /与此咒语同名/i),
    kw('702.61', 'ability', 'none', "Split second", "转瞬",
      "While this is on the stack, players can’t cast spells or activate nonmana abilities.",
      "只要此咒语在堆叠上，牌手就不能施放咒语或起动非法术力异能。", /activate abilities that aren.t mana/i, /起动非法术力异能/i),
    kw('702.62', 'ability', 'number_cost', "Suspend", "延缓",
      "When you could start casting it from hand, pay to exile it with N time counters. Remove one each upkeep of yours. You may play it without paying its mana cost when the last is removed. A creature gains haste while you control it.",
      "可从手上施放时，可支付费用将它放逐并放N个计时指示物。你的每次维持移去一个。移去最后一个时，可使用它且不支付其法术力费用。生物在你操控下获得敏捷。", /exile it with .{0,10}time counters/i, /放逐.{0,10}计时指示物/i),
    kw('702.63', 'ability', 'number', "Vanishing", "消逝",
      "It enters with N time counters if specified. Remove one at each upkeep of yours if possible. Sacrifice it when the last is removed.",
      "若有指定数量，进战场时有N个计时指示物。你的每次维持尽可能移去一个。移去最后一个时牺牲之。", /last is removed, sacrifice/i, /移去最后一个时牺牲/i),
    kw('702.65', 'ability', 'cost', "Aura swap", "灵气互换",
      "Pay the cost to exchange this Aura with an Aura card in your hand.",
      "支付费用，将此灵气与手上的一张灵气牌交换。", /exchange this aura/i, /此灵气与/i),
    kw('702.66', 'ability', 'none', "Delve", "掘穴",
      "Each card you exile from your graveyard while paying for this spell pays for {1}.",
      "施放此咒语时，每从你的坟墓场放逐一张牌便可支付{1}。", /each card you exile from your graveyard/i, /每从你的坟墓场放逐/i),
    kw('702.67', 'ability', 'cost', "Fortify", "筑防",
      "Pay the cost to attach this Fortification to target land you control. Sorcery speed only.",
      "支付费用，将此工事贴附于目标由你操控的地。只能于法术时机起动。", /attach.{0,18}target land/i, /贴附于目标由你操控的地/i),
    kw('702.68', 'ability', 'number', "Frenzy", "狂热",
      "When this attacks and isn’t blocked, it gets +N/+0 until end of turn.",
      "当它攻击且未被阻挡时，便得+N/+0直到回合结束。", /isn.t blocked, it gets/i, /未被阻挡时.{0,5}得/i),
    kw('702.69', 'ability', 'none', "Gravestorm", "坟场风暴",
      "When you cast it, copy it for each permanent put into a graveyard from the battlefield this turn. You may change targets.",
      "施放时，本回合每有一个永久物从战场置入坟墓场，便复制此咒语一次。可另选目标。", /each permanent put into a graveyard/i, /每有一个永久物从战场/i),
    kw('702.70', 'ability', 'number', "Poisonous", "剧毒",
      "When this deals combat damage to a player, that player gets N poison counters.",
      "每当它对牌手造成战斗伤害时，该牌手得到N个中毒指示物。", /whenever.{0,60}poison counters/i, /每当.{0,20}中毒指示物/i),
    kw('702.71', 'ability', 'cost', "Transfigure", "变形",
      "Pay and sacrifice this creature to search your library for a creature with the same mana value, put it onto the battlefield and shuffle. Sorcery speed only.",
      "支付费用并牺牲此生物，从牌库搜寻法术力值相同的生物牌放进战场，然后洗牌。只能于法术时机起动。", /same mana value as this creature/i, /法术力值相同的生物牌/i),
    kw('702.72', 'ability', 'quality', "Champion", "拥立",
      "When this enters, sacrifice it unless you exile another specified permanent you control. Return that card when this leaves.",
      "进战场时，除非放逐另一个由你操控的相符永久物，否则牺牲此永久物。它离开战场时，将该牌移回战场。", /sacrifice it unless you exile/i, /除非放逐另一个/i),
    kw('702.73', 'any', 'none', "Changeling", "化形",
      "This object has every creature type in every zone.",
      "此物件在所有区域中都具有所有生物类别。", /every creature type/i, /所有生物类别/i),
    kw('702.74', 'ability', 'cost', "Evoke", "呼魂",
      "You may cast this for its evoke cost. If you do, sacrifice it when it enters.",
      "可支付呼魂费用施放它。若如此作，在它进战场时牺牲之。", /sacrificed when it enters/i, /进战场时牺牲之/i),
    kw('702.75', 'ability', 'number', "Hideaway", "掩蔽",
      "When this enters, look at your top N cards, exile one face down and put the rest on the bottom in random order.",
      "进战场时，检视牌库顶N张牌，面朝下地放逐一张，其余以随机顺序置于牌库底。", /exile one face down/i, /面朝下地放逐一张/i),
    kw('702.76', 'ability', 'cost', "Prowl", "潜行",
      "Pay this alternate cost if a source you controlled dealt combat damage to a player this turn and had a creature type in common with this spell.",
      "若本回合由你操控且与此咒语有共通生物类别的来源对牌手造成过战斗伤害，可改付此费用施放。", /dealt combat damage to a player this turn with/i, /本回合曾以/i),
    kw('702.77', 'ability', 'number_cost', "Reinforce", "增援",
      "Pay and discard this card to put N +1/+1 counters on target creature.",
      "支付费用并弃掉此牌，在目标生物上放N个+1/+1指示物。", /discard this card: put/i, /弃掉此牌[：:]在/i),
    kw('702.78', 'ability', 'none', "Conspire", "密谋",
      "As you cast it, tap two untapped creatures you control that each share a color with it to copy it. You may change targets.",
      "施放时可横置两个由你操控且各与此咒语有共通颜色的未横置生物来复制它。可另选目标。", /tap two untapped creatures/i, /横置两个.{0,12}共通颜色/i),
    kw('702.79', 'ability', 'none', "Persist", "留存",
      "When this dies without a -1/-1 counter, return it under its owner’s control with a -1/-1 counter.",
      "若它死去时没有-1/-1指示物，将它移回战场，放一个-1/-1指示物，由拥有者操控。", /no -1\/-1 counters/i, /没有-1\/-1/i),
    kw('702.80', 'any', 'none', "Wither", "干枯",
      "It deals damage to creatures as -1/-1 counters.",
      "它以-1/-1指示物的形式对生物造成伤害。", /damage to creatures in the form as -1\/-1 counters/i, /以-1\/-1指示物的形式对生物/i),
    kw('702.82', 'ability', 'number', "Devour", "吞噬",
      "As this enters, you may sacrifice creatures. It enters with N +1/+1 counters per creature sacrificed this way.",
      "于它进战场时，可牺牲任意数量的生物。每牺牲一个，它进战场时便多N个+1/+1指示物。", /sacrifice any number of (?:creatures|artifacts)/i, /牺牲任意数量的(?:生物|神器)/i),
    kw('702.83', 'ability', 'none', "Exalted", "颂威",
      "Whenever a creature you control attacks alone, it gets +1/+1 until end of turn.",
      "每当由你操控的生物单独攻击时，它得+1/+1直到回合结束。", /attacks alone/i, /单独攻击/i),
    kw('702.84', 'ability', 'cost', "Unearth", "破土",
      "Pay at sorcery speed to return this from your graveyard with haste. Exile it at the next end step or if it would leave first.",
      "于法术时机支付费用将它从坟墓场移回战场。它获得敏捷。在下一个结束步骤开始时，或若它将先离开战场，放逐之。", /exile it at the beginning of the next end step or/i, /若它将离开战场/i),
    kw('702.85', 'any', 'none', "Cascade", "倾曳",
      "When cast, exile cards from the top until a cheaper nonland appears. You may cast it without paying its mana cost if the spell also has lower mana value. Randomize the rest on the bottom.",
      "施放时，从牌库顶放逐牌直到出现法术力值较小的非地牌。若所得咒语的法术力值也较小，可不支付其法术力费用施放之。其余随机置于牌库底。", /until you exile a nonland/i, /直到放逐一张.{0,12}非地牌/i),
    kw('702.86', 'ability', 'number', "Annihilator", "歼灭",
      "When this attacks, the defending player sacrifices N permanents.",
      "每当它攻击时，防御牌手牺牲N个永久物。", /defending player sacrifices/i, /防御牌手牺牲/i),
    kw('702.89', 'ability', 'none', "Umbra armor", "替身甲",
      "If the enchanted permanent would be destroyed, instead remove all damage from it and destroy this Aura.",
      "若所结附的永久物将被消灭，改为移除其所有伤害并消灭此灵气。", /destroy this aura/i, /消灭此灵气/i),
    kw('702.90', 'any', 'none', "Infect", "侵染",
      "Damage to creatures gives -1/-1 counters. Damage to players gives poison counters instead of life loss.",
      "对生物的伤害以-1/-1指示物体现。对牌手的伤害使其得到中毒指示物而非失去生命。", /to players in the form of poison/i, /以中毒指示物/i),
    kw('702.91', 'ability', 'none', "Battle cry", "战嚎",
      "When this attacks, each other attacking creature gets +1/+0 until end of turn.",
      "它攻击时，每个其他攻击生物得+1/+0直到回合结束。", /each other attacking creature gets/i, /其他攻击生物得/i),
    kw('702.92', 'ability', 'none', "Living weapon", "活化武器",
      "When this Equipment enters, create a 0/0 black Phyrexian Germ and attach it to that token.",
      "此武具进战场时，派出一个0/0黑色非瑞人病菌衍生生物，并将此武具贴附于其上。", /0\/0 black (?:phyrexian )?germ/i, /0\/0黑色.{0,4}病菌/i),
    kw('702.93', 'ability', 'none', "Undying", "不息",
      "When this dies without a +1/+1 counter, return it under its owner’s control with a +1/+1 counter.",
      "若它死去时没有+1/+1指示物，将它移回战场，放一个+1/+1指示物，由拥有者操控。", /no \+1\/\+1 counters/i, /没有\+1\/\+1/i),
    kw('702.94', 'ability', 'cost', "Miracle", "奇迹",
      "Reveal this as you draw it if it’s your first draw this turn. Its trigger lets you cast it for the miracle cost.",
      "若此牌是你本回合抓的第一张牌，抓到时可展示之。触发的异能让你可支付奇迹费用施放它。", /first card you drew/i, /抓的第一张牌/i),
    kw('702.95', 'ability', 'none', "Soulbond", "魂系",
      "When either enters, you may pair this unpaired creature with another unpaired creature you control while both stay creatures under your control.",
      "当两者之一进战场时，可将此未搭档的生物与另一个由你操控且未搭档的生物搭档，直到任一方不再是由你操控的生物。", /unpaired creature/i, /未搭档/i),
    kw('702.96', 'ability', 'cost', "Overload", "超载",
      "Cast for the alternate cost to replace each instance of “target” in the text with “each”.",
      "支付超载费用施放时，将规则叙述中每处「目标」改成「每个」。", /replacing all instances of/i, /每处.{0,3}目标/i),
    kw('702.97', 'ability', 'cost', "Scavenge", "食腐",
      "Pay and exile this card from your graveyard to put +1/+1 counters equal to its power on target creature. Sorcery speed only.",
      "支付费用并从坟墓场放逐此牌，在目标生物上放数量等同于此牌力量的+1/+1指示物。只能于法术时机起动。", /equal to this card.s power/i, /等同于此牌力量/i),
    kw('702.98', 'ability', 'none', "Unleash", "脱缰",
      "It may enter with an extra +1/+1 counter. It can’t block while it has a +1/+1 counter.",
      "可让它进战场时多一个+1/+1指示物。只要它有+1/+1指示物就不能阻挡。", /can.t block as long as it has/i, /指示物就不能阻挡/i),
    kw('702.99', 'ability', 'none', "Cipher", "暗码",
      "On resolution you may exile this card encoded on a creature you control. When it hits a player in combat, its controller may cast a copy without paying its mana cost.",
      "结算时可放逐此牌并赋码于由你操控的生物上。当该生物对牌手造成战斗伤害时，其操控者可不支付其法术力费用施放此牌的复制品。", /encoded on/i, /赋码于/i),
    kw('702.100', 'ability', 'none', "Evolve", "进化",
      "When another creature enters under your control, put a +1/+1 counter on this if the newcomer has greater power or toughness both then and on resolution.",
      "每当另一个生物在你操控下进战场时，若其力量或防御力较大，在此生物上放一个+1/+1指示物。结算时须仍满足条件。", /greater power or toughness/i, /力量或防御力.{0,3}(?:较大|大于)/i),
    kw('702.101', 'ability', 'none', "Extort", "敲诈",
      "Whenever you cast a spell, you may pay {W/B}. If paid, each opponent loses 1 life and you gain the total lost.",
      "每当你施放咒语时，可支付{W/B}。若如此作，每位对手失去1点生命，你获得等同于所失总数的生命。", /may pay \{W\/B\}/i, /可.{0,2}支付\{W\/B\}/i),
    kw('702.102', 'ability', 'none', "Fuse", "连体",
      "When casting this split card from hand, you may cast both halves together as one spell.",
      "从手上施放此连体牌时，可将两半合成一个咒语一起施放。", /both halves/i, /两半一起/i),
    kw('702.103', 'ability', 'cost', "Bestow", "神授",
      "Cast it for this cost as an Aura with enchant creature. It becomes a creature if its target is illegal on resolution or it falls off.",
      "可支付此费用当作结附于生物的灵气施放。若结算时目标不合法或后来不再贴附，它会成为生物。", /cast this card for its bestow/i, /支付(?:此牌的)?神授费用/i),
    kw('702.104', 'ability', 'number', "Tribute", "献贡",
      "As it enters, an opponent you choose may have it enter with N additional +1/+1 counters.",
      "于它进战场时，由你选择的一位对手可让它进战场时多N个+1/+1指示物。", /opponent of your choice may/i, /由你选择的一位对手可/i),
    kw('702.105', 'ability', 'none', "Dethrone", "篡位",
      "When it attacks a player tied for or at the highest life total, put a +1/+1 counter on it.",
      "它攻击生命最多或并列最多的牌手时，在它上面放一个+1/+1指示物。", /most life or tied/i, /生命最多/i),
    kw('702.107', 'ability', 'cost', "Outlast", "延生",
      "Pay and tap this creature to put a +1/+1 counter on it. Activate only as a sorcery.",
      "支付费用并横置此生物，在它上面放一个+1/+1指示物。只能于法术时机起动。", /\{T\}: put a \+1\/\+1 counter on/i, /横置此生物.{0,5}放一个/i),
    kw('702.108', 'any', 'none', "Prowess", "灵技",
      "Whenever you cast a noncreature spell, this gets +1/+1 until end of turn.",
      "每当你施放非生物咒语时，它得+1/+1直到回合结束。", /cast a noncreature spell, this creature gets/i, /施放非生物咒语时.{0,8}得/i),
    kw('702.109', 'ability', 'cost', "Dash", "疾驰",
      "When cast for this cost, it has haste and returns to its owner’s hand at the next end step.",
      "若以此费用施放，它具有敏捷，且于下一个结束步骤开始时移回拥有者手上。", /gains haste, and it.s returned/i, /具有敏捷.{0,16}移回/i),
    kw('702.110', 'ability', 'none', "Exploit", "榨取",
      "When it enters, you may sacrifice a creature.",
      "它进战场时，你可以牺牲一个生物。", /enters.{0,18}you may sacrifice a creature/i, /进战场时.{0,5}牺牲一个生物/i),
    kw('702.111', 'any', 'none', "Menace", "威慑",
      "This creature can’t be blocked by fewer than two creatures.",
      "此生物只能被两个或更多生物阻挡。", /except by two or more creatures/i, /两个或更多.{0,4}阻挡/i),
    kw('702.112', 'ability', 'number', "Renown", "名望",
      "When this deals combat damage to a player, if it isn’t renowned, it gets N +1/+1 counters and becomes renowned.",
      "每当它对牌手造成战斗伤害时，若它尚未享有名望，在其上放N个+1/+1指示物且它享有名望。", /becomes renowned/i, /享有名望/i),
    kw('702.113', 'ability', 'number_cost', "Awaken", "觉醒",
      "Cast for this cost to also put N +1/+1 counters on target land you control and make it a 0/0 Elemental with haste that’s still a land.",
      "若以此费用施放，另在目标由你操控的地上放N个+1/+1指示物。它成为具敏捷的0/0元素生物，且仍是地。", /0\/0 elemental creature with haste/i, /0\/0元素生物/i),
    kw('702.114', 'ability', 'none', "Devoid", "虚色",
      "This object is colorless in all zones.",
      "此物件在所有区域中都是无色。", /this card has no color/i, /此牌没有颜色/i),
    kw('702.115', 'ability', 'none', "Ingest", "摄食",
      "When it deals combat damage to a player, that player exiles the top card of their library.",
      "它对牌手造成战斗伤害时，该牌手放逐其牌库顶牌。", /that player exiles the top card/i, /该牌手放逐其牌库顶牌/i),
    kw('702.116', 'ability', 'none', "Myriad", "繁影",
      "When it attacks, for each opponent other than the defending player you may create a tapped copy attacking them or their planeswalker. Exile those tokens at end of combat.",
      "它攻击时，对防御牌手以外的每位对手，可派出一个横置的衍生复制品攻击该对手或其鹏洛客。战斗结束时放逐这些衍生物。", /other than defending player|other than (?:the )?defending player/i, /防御牌手以外/i),
    kw('702.117', 'ability', 'cost', "Surge", "潮涌",
      "You may cast for this cost if you or a teammate cast another spell this turn.",
      "若你或队友本回合施放过其他咒语，可支付此费用施放。", /you or a teammate/i, /你或队友/i),
    kw('702.118', 'any', 'none', "Skulk", "潜匿",
      "Creatures with greater power can’t block it.",
      "力量比它大的生物不能阻挡它。", /creatures with greater power/i, /力量比它大/i),
    kw('702.119', 'ability', 'cost', "Emerge", "化生",
      "You may cast this spell by sacrificing a permanent of the stated quality (usually a creature) and paying the emerge cost, reducing the spell's total cost in generic mana by that permanent's mana value.",
      "可牺牲一个符合所述类别的永久物（通常为生物）并支付化生费用来施放，此咒语总费用中的一般法术力减少该永久物的法术力值。", /sacrificing (?:a creature|an artifact) and paying/i, /牺牲一个生物并支付/i),
    kw('702.120', 'ability', 'cost', "Escalate", "扬威",
      "Choose one or more modes. Pay this extra cost for each mode beyond the first.",
      "可选择一个或多个模式。第一个以外每多选一个模式就支付一次此额外费用。", /each mode chosen beyond/i, /每多选一个模式/i),
    kw('702.121', 'ability', 'none', "Melee", "近战",
      "When it attacks, it gets +1/+1 until end of turn per opponent you attacked with a creature this combat.",
      "它攻击时，本次战斗中你每攻击过一位对手，它便得+1/+1直到回合结束。", /each opponent you attacked/i, /每攻击过一位对手/i),
    kw('702.122', 'ability', 'number', "Crew", "搭载",
      "Tap other untapped creatures you control with total power at least N. This Vehicle becomes an artifact creature until end of turn.",
      "横置任意数量由你操控且力量总和至少为N的其他未横置生物。此载具成为神器生物直到回合结束。", /this vehicle becomes/i, /此载具成为/i),
    kw('702.123', 'ability', 'number', "Fabricate", "装配",
      "When this enters, put N +1/+1 counters on it or create N 1/1 colorless Servo artifact creatures.",
      "进战场时，在它上面放N个+1/+1指示物，或派出N个1/1无色自动机衍生神器生物。", /servo artifact creature/i, /自动机衍生/i),
    kw('702.124', 'ability', 'none', "Partner", "拍档",
      "You may have two commanders if both have unrestricted partner.",
      "若两者均具有不附带条件的拍档异能，你可以有两名指挥官。", /two commanders if both have partner/i, /两者都有拍档/i),
    kw('702.124', 'pattern', 'quality', "Partner with", "拍档……",
      "Two legends naming one another may be co-commanders. When this enters, target player may search for the named card, reveal it, put it in hand and shuffle.",
      "互指的传奇牌可同为指挥官。此永久物进战场时，目标牌手可从牌库搜寻指定名称的牌，展示并置于手上，然后洗牌。", /target player may search their library for a card named|target player may put .{1,60} into their hand from their library/i, /目标牌手可.{0,30}从其牌库置于其手上/i),
    kw('702.124', 'ability', 'none', "Choose a Background", "选择身世",
      "You may have this card and a legendary Background enchantment as your two commanders.",
      "可让此牌和一个传奇身世结界同为你的指挥官。", /legendary background/i, /传奇背景|传奇身世/i),
    kw('702.124i', 'ability', 'none', "Friends forever", "永远的朋友",
      "You may have two commanders if both have friends forever.",
      "若两者均具有永远的朋友异能，你可以有两名指挥官。", /both have friends forever/i, /两者.{0,6}永远的朋友/i),
    kw('702.124m', 'ability', 'none', "Doctor's companion", "博士的旅伴",
      "You can have two commanders if the other is the Doctor (a legendary creature whose creature types are Time Lord and Doctor and no other creature types).",
      "若另一名指挥官是博士（生物类别仅有时间领主与博士的传奇生物），你可以有两名指挥官。", /the other is the doctor/i, /另一.{0,6}是博士/i),
    kw('702.125', 'ability', 'none', "Undaunted", "无畏",
      "Each opponent reduces the cost of this spell by {1}.",
      "每有一位对手，施放此咒语便少支付{1}。", /less to cast for each opponent/i, /每有一位对手/i),
    kw('702.126', 'ability', 'none', "Improvise", "即兴",
      "Each untapped artifact you control that you tap while paying for this spell pays for {1}.",
      "施放此咒语时，每横置一个由你操控的未横置神器便可支付{1}。", /artifacts can help cast/i, /神器能帮你施放/i),
    kw('702.127', 'ability', 'none', "Aftermath", "余响",
      "Cast this half only from your graveyard. Exile it as it leaves the stack if cast from there.",
      "此半边只能从你的坟墓场施放。若如此施放，离开堆叠时放逐之。", /cast this spell only from your graveyard/i, /只能从你的坟墓场施放/i),
    kw('702.128', 'ability', 'cost', "Embalm", "遗存",
      "At sorcery speed, pay and exile this card from your graveyard to create a copy that is also a Zombie, is white and has no mana cost.",
      "于法术时机支付费用并从坟墓场放逐此牌，派出其衍生复制品，但它是白色、没有法术力费用，且额外具有灵俑类别。", /white zombie/i, /白色灵俑/i),
    kw('702.129', 'ability', 'cost', "Eternalize", "永生",
      "At sorcery speed, pay and exile this from your graveyard to create a black 4/4 copy with no mana cost that is also a Zombie.",
      "于法术时机支付费用并从坟墓场放逐此牌，派出其衍生复制品，但它是黑色4/4、没有法术力费用，且额外具有灵俑类别。", /4\/4 black zombie/i, /4\/4黑色灵俑/i),
    kw('702.130', 'ability', 'number', "Afflict", "折磨",
      "When this becomes blocked, the defending player loses N life.",
      "每当它被阻挡时，防御牌手失去N点生命。", /defending player loses/i, /防御牌手失去/i),
    kw('702.131', 'ability', 'none', "Ascend", "登殿",
      "Gain the city’s blessing for the rest of the game if you control ten or more permanents while this permanent is in play or as this instant or sorcery resolves.",
      "此永久物在战场上时，或此瞬间或法术结算时，若你操控至少十个永久物，你获得黄金城祝福直到本盘游戏结束。", /city.s blessing/i, /黄金城祝福/i),
    kw('702.132', 'ability', 'none', "Assist", "协助",
      "One other player you choose may pay some or all of this spell’s generic mana cost.",
      "由你选择的一位其他牌手可支付此咒语的部分或全部一般法术力费用。", /another player can pay/i, /其他牌手可.{0,4}支付/i),
    kw('702.133', 'ability', 'none', "Jump-start", "再起",
      "Cast from your graveyard by discarding a card in addition to other costs. Exile this spell as it leaves the stack.",
      "可额外弃一张牌从坟墓场施放此牌，仍须支付其他费用。离开堆叠时放逐之。", /by discarding a card in addition/i, /额外弃一张牌/i),
    kw('702.134', 'ability', 'none', "Mentor", "训导",
      "When this attacks, put a +1/+1 counter on target attacking creature with lesser power.",
      "每当它攻击时，在目标力量较小的攻击生物上放一个+1/+1指示物。", /attacking creature with lesser power/i, /力量较小的攻击生物/i),
    kw('702.135', 'ability', 'number', "Afterlife", "往生",
      "When it dies, create N 1/1 white and black Spirit creature tokens with flying.",
      "它死去时，派出N个1/1白黑双色且具飞行的精怪衍生生物。", /white and black spirit/i, /白黑双色.{0,10}精怪/i),
    kw('702.136', 'ability', 'none', "Riot", "暴动",
      "It enters with your choice of an extra +1/+1 counter or haste.",
      "进战场时由你选择它多一个+1/+1指示物或具有敏捷。", /counter or haste/i, /指示物或.{0,2}敏捷/i),
    kw('702.137', 'ability', 'cost', "Spectacle", "揭幕",
      "You may cast this for its spectacle cost if an opponent lost life this turn.",
      "若对手本回合失去过生命，可支付揭幕费用施放此咒语。", /opponent lost life this turn/i, /对手本回合失去过生命/i),
    kw('702.138', 'ability', 'cost', "Escape", "逸脱",
      "You may cast this card from your graveyard by paying its escape cost.",
      "你可以支付逸脱费用从你的坟墓场施放此牌。", /for its escape cost/i, /支付逸脱费用/i),
    kw('702.139', 'ability', 'none', "Companion", "行侣",
      "If your starting deck meets its condition, reveal one companion from outside the game before play. Once, at sorcery speed, pay {3} to put it into your hand.",
      "若起始套牌符合条件，游戏开始前可从游戏外展示一张行侣。每盘一次，可于法术时机支付{3}将它置于手上。", /your starting deck|chosen companion|from outside the game for \{3\}|put it into your hand from outside the game|cast it once from outside the game/i, /起始套牌|所选行侣|从游戏外.{0,16}(?:置于你手上|施放此牌)/i),
    kw('702.140', 'ability', 'cost', "Mutate", "合变",
      "Cast for this cost targeting a non-Human creature with the same owner. Merge above or below it, keeping all abilities. If the target is illegal, resolve as a creature.",
      "以此费用施放，指定同一拥有者的非人类生物为目标。合并于其上或下，保留所有异能。目标不合法时作为生物结算。", /over or under target/i, /上方或下方/i),
    kw('702.141', 'ability', 'cost', "Encore", "返场",
      "At sorcery speed pay and exile this from your graveyard. Make a hasty copy per opponent that attacks them this turn if able. Sacrifice the copies at the next end step.",
      "于法术时机支付费用并从坟墓场放逐此牌。为每位对手派出一个具敏捷的衍生复制品，本回合须尽可能攻击该对手。下一个结束步骤开始时牺牲这些衍生物。", /attacks that opponent this turn/i, /本回合.{0,6}攻击该对手/i),
    kw('702.142', 'ability', 'none', "Boast", "夸耀",
      "Activate this ability only once each turn and only if this creature attacked this turn.",
      "只能在此生物攻击过的回合中起动此异能，每回合限一次。", /only if this creature attacked/i, /此生物攻击过的回合/i),
    kw('702.143', 'ability', 'cost', "Foretell", "预示",
      "During your turn, pay {2} to exile this from hand face down. You may cast it on a later turn for its foretell cost.",
      "在你的回合中可支付{2}从手上面朝下地放逐此牌。之后的回合可支付预示费用施放它。", /from your hand face down/i, /从手上面朝下/i),
    kw('702.145', 'ability', 'none', "Daybound", "昼形",
      "This establishes day if neither designation exists. It enters transformed at night and transforms as night falls, only this way.",
      "若尚无昼夜则成为白昼。于黑夜进战场时以已转化的状态进战场。变成黑夜时转化，且只能如此转化。", /casts? no spells.{0,50}(?:night|becomes night)/i, /没有施放咒语.{0,16}成为黑夜/i),
    kw('702.145', 'ability', 'none', "Nightbound", "夜形",
      "It transforms as day begins and can transform only this way. If neither designation exists, it establishes night in the absence of daybound.",
      "变成白昼时转化，且只能如此转化。若尚无昼夜且没有昼形永久物，则成为黑夜。", /casts? (?:two or more|at least two) spells.{0,50}(?:day|becomes day)/i, /施放至少两个咒语.{0,16}成为白昼/i),
    kw('702.146', 'ability', 'cost', "Disturb", "惊扰",
      "Cast this card transformed from your graveyard for its disturb cost.",
      "可支付惊扰费用从坟墓场施放此牌已转化的一面。", /graveyard transformed/i, /坟墓场施放此牌已转化/i),
    kw('702.147', 'ability', 'none', "Decayed", "腐朽",
      "It can’t block. When it attacks, sacrifice it at end of combat.",
      "它不能阻挡。当它攻击时，在战斗结束时牺牲之。", /attacks, sacrifice it at end of combat/i, /战斗结束时牺牲之/i),
    kw('702.148', 'ability', 'cost', "Cleave", "劈斩",
      "Cast it for this alternate cost to remove the bracketed text.",
      "可支付劈斩费用施放此咒语，以移除方括号内的文字。", /square brackets/i, /方括号/i),
    kw('702.149', 'ability', 'none', "Training", "训练",
      "When it attacks alongside a creature with greater power, put a +1/+1 counter on it.",
      "每当它与力量较大的生物一起攻击时，在它上面放一个+1/+1指示物。", /attacks with another creature with greater/i, /一起攻击时/i),
    kw('702.150', 'ability', 'none', "Compleated", "完化",
      "It enters with two fewer loyalty counters for each Phyrexian mana symbol paid for with life.",
      "每以生命支付一个非瑞克西亚法术力符号，它进战场时便少两个忠诚指示物。", /fewer loyalty counters/i, /少两个忠诚/i),
    kw('702.151', 'ability', 'cost', "Reconfigure", "重构",
      "At sorcery speed, pay to attach to target creature you control or to unattach. While attached this Equipment isn’t a creature.",
      "于法术时机支付费用，贴附于目标由你操控的生物或卸装。贴附期间此武具不是生物。", /unattach/i, /卸装/i),
    kw('702.152', 'ability', 'cost', "Blitz", "急袭",
      "If cast for this cost, it has haste and draws you a card when it dies. Sacrifice it at the next end step.",
      "若以此费用施放，它具有敏捷和「当此生物死去时，抓一张牌」。在下一个结束步骤开始时牺牲它。", /gains haste and .when/i, /敏捷和.{0,6}死去/i),
    kw('702.153', 'ability', 'number', "Casualty", "催命",
      "As an optional additional cost, sacrifice a creature with power at least N to copy this spell when cast. You may change targets.",
      "施放时可额外牺牲一个力量至少为N的生物来复制此咒语。可另选目标。", /sacrifice a creature with power/i, /牺牲一个力量/i),
    kw('702.154', 'ability', 'none', "Enlist", "征召",
      "As it attacks, you may tap another untapped, nonattacking creature you control that has haste or that you have controlled since your turn began. Add its power to this attacker’s power until end of turn.",
      "于它攻击时，可横置另一个由你操控、未攻击且不受召唤失调影响的未横置生物。此生物得+X/+0直到回合结束，X为所横置生物的力量。", /summoning sickness/i, /召唤失调/i),
    kw('702.155', 'ability', 'none', "Read ahead", "预读",
      "Choose the starting chapter as this Saga enters. Earlier chapters don’t trigger that turn.",
      "此传纪进战场时选择起始章节。本回合略过的章节不会触发。", /skipped chapters/i, /略过的章节/i),
    kw('702.156', 'ability', 'none', "Ravenous", "贪食",
      "It enters with X +1/+1 counters. When it enters, draw a card if X is at least five.",
      "进战场时有X个+1/+1指示物。当它进战场时，若X至少为5，抓一张牌。", /if X is 5 or more/i, /若X至少为5/i),
    kw('702.157', 'ability', 'cost', "Squad", "小队",
      "Pay the additional cost any number of times. When this enters, make a token copy per payment.",
      "施放时可多次支付额外费用。进战场时，每支付一次便派出一个衍生复制品。", /each time its squad/i, /每支付一次小队/i),
    kw('702.160', 'ability', 'cost', "Prototype", "试作",
      "Cast using the alternate mana cost, power and toughness. The alternate cost also determines color.",
      "可使用另一组法术力费用、力量及防御力施放。此费用也决定其颜色。", /different mana cost, color/i, /另一组法术力费用/i),
    kw('702.161', 'ability', 'none', "Living metal", "活体金属",
      "This Vehicle is also an artifact creature during your turn.",
      "在你的回合中，此载具也是神器生物。", /as long as it.s your turn, this vehicle/i, /在你的回合中，此载具/i),
    kw('702.163', 'ability', 'none', "For Mirrodin!", "为了秘罗地！",
      "When this Equipment enters, create a 2/2 red Rebel creature token and attach it to that token.",
      "此武具进战场时，派出一个2/2红色反抗军衍生生物，并将此武具贴附于其上。", /2\/2 red rebel/i, /2\/2红色反抗军/i),
    kw('702.164', 'ability', 'number', "Toxic", "下毒",
      "A player dealt combat damage by this creature also gets poison counters equal to its total toxic value.",
      "受到此生物战斗伤害的牌手还会得到数量等同于其下毒值总和的中毒指示物。", /players dealt combat damage.{0,36}poison/i, /受到此生物战斗伤害的牌手/i),
    kw('702.165', 'ability', 'number', "Backup", "后援",
      "When this enters, put N +1/+1 counters on target creature. If it’s another creature, it gains the abilities printed below backup until end of turn.",
      "进战场时，在目标生物上放N个+1/+1指示物。若是其他生物，它获得后援下方的异能直到回合结束。", /following abilities until/i, /下方的异能/i),
    kw('702.166', 'ability', 'none', "Bargain", "协约",
      "You may sacrifice an artifact, enchantment or token as an additional cost to cast this spell.",
      "施放时可额外牺牲一个神器、结界或衍生物。", /sacrifice an artifact, enchantment/i, /牺牲一个神器、结界/i),
    kw('702.167', 'ability', 'quality_cost', "Craft", "打造",
      "At sorcery speed pay and exile this permanent and the listed materials from your battlefield or graveyard. Return this card transformed under its owner’s control.",
      "于法术时机支付费用，放逐此永久物及指定素材。素材来自你操控的永久物或你的坟墓场。将此牌转化后移回战场，由拥有者操控。", /return this card transformed/i, /将此牌转化后/i),
    kw('702.168', 'ability', 'cost', "Disguise", "易容",
      "Cast face down for {3} as a 2/2 with ward {2}. While you have priority, pay its disguise cost to turn it face up.",
      "可支付{3}将它面朝下当作具守护{2}的2/2生物施放。有优先权时可支付易容费用翻回正面。", /2\/2.{0,18}with ward/i, /守护\{2\}.{0,8}2\/2/i),
    kw('702.170', 'ability', 'cost', "Plot", "设谋",
      "At sorcery speed pay to exile this from hand. On a later turn you may cast it at sorcery speed without paying its mana cost.",
      "可于法术时机支付费用，从手上放逐此牌。之后的回合可于法术时机施放它，不需支付法术力费用。", /plot only as a sorcery/i, /只能于法术时机设谋/i),
    kw('702.171', 'ability', 'number', "Saddle", "乘驾",
      "At sorcery speed tap other untapped creatures you control with total power at least N. This creature becomes saddled until end of turn.",
      "于法术时机横置任意数量由你操控且力量总和至少为N的其他未横置生物。此生物成为已乘驾直到回合结束。", /becomes saddled/i, /成为已乘驾/i),
    kw('702.172', 'ability', 'none', "Spree", "狂欢",
      "Choose at least one mode and pay each chosen mode’s additional cost.",
      "选择至少一个模式，额外支付每个所选模式的费用。", /additional costs? (?:of|for) (?:the )?(?:chosen|selected) modes/i, /所选模式的费用/i),
    kw('702.173', 'ability', 'cost', "Freerunning", "跑酷",
      "Pay this alternate cost if an Assassin or commander you controlled dealt combat damage to a player this turn.",
      "若本回合由你操控的杀手或指挥官对牌手造成过战斗伤害，可改付此费用施放。", /assassin or commander/i, /杀手或指挥官/i),
    kw('702.174', 'ability', 'quality', "Gift", "赠礼",
      "As you cast, you may promise an opponent the stated gift. Give it on resolution before other effects, or via an enters trigger for a permanent.",
      "施放时可许诺给对手指定赠礼。瞬间或法术结算时先送礼，永久物则在进战场时触发送礼异能。", /promise an opponent/i, /许诺.{0,6}对手/i),
    kw('702.175', 'ability', 'cost', "Offspring", "幼雏",
      "Pay the additional cost as you cast. When it enters, if paid, create a copy that’s 1/1.",
      "施放时可支付额外费用。若支付过，进战场时派出一个1/1的衍生复制品。", /copy of it, except it.s 1\/1/i, /1\/1的衍生复制品/i),
    kw('702.176', 'ability', 'number_cost', "Impending", "将临",
      "Cast for this cost to enter with N time counters. It isn’t a creature while they remain. Remove one at each of your end steps.",
      "以此费用施放时，进战场时有N个计时指示物。有这些指示物时不是生物。你的结束步骤开始时移去一个。", /isn.t a creature until/i, /计时指示物.{0,10}不是生物/i),
    kw('702.177', 'ability', 'none', "Exhaust", "竭力",
      "You may activate each exhaust ability of this object only once.",
      "此物件的每个竭力异能都只能起动一次。", /activate only once\./i, /只能起动一次/i),
    kw('702.179', 'ability', 'none', "Start your engines!", "发动引擎！",
      "If you have no speed, start at 1. Once on each of your turns, when an opponent loses life, increase your speed by one up to 4.",
      "若你尚无速度，速度成为1。你的回合中有对手失去生命时，速度加一，每回合限一次，最高为4。", /speed starts|speed is 1/i, /速度成为1/i),
    kw('702.180', 'ability', 'cost', "Harmonize", "谐韵",
      "Cast from your graveyard for this cost. You may tap one creature you control to reduce generic mana by its power. Exile this as it leaves the stack.",
      "从坟墓场以此费用施放时，可横置一个由你操控的未横置生物，少支付等同于其力量的一般法术力。此牌离开堆叠时放逐之。", /less to cast equal to its power/i, /少支付等同于其力量/i),
    kw('702.181', 'ability', 'number', "Mobilize", "动员",
      "When it attacks, create N tapped and attacking 1/1 red Warrior tokens. Sacrifice them at the next end step.",
      "它攻击时，派出N个横置且正进行攻击的1/1红色战士衍生生物。下一个结束步骤开始时牺牲它们。", /1\/1 red warrior/i, /1\/1红色战士/i),
    kw('702.184', 'ability', 'none', "Station", "驻防",
      "At sorcery speed tap another untapped creature you control to put charge counters equal to its power on this permanent.",
      "于法术时机横置另一个由你操控的未横置生物，在此永久物上放数量等同于该生物力量的充电指示物。", /charge counters.{0,24}power/i, /力量的充电指示物/i),
    kw('702.185', 'ability', 'cost', "Warp", "跃迁",
      "Cast this from hand for its warp cost. Exile the permanent at the next end step. Its owner may cast it from exile on a later turn.",
      "可从手上支付跃迁费用施放此牌。下一个结束步骤开始时放逐该永久物。之后的回合中，拥有者可从放逐区施放此牌。", /cast it from exile on a later turn/i, /拥有者可从放逐区施放/i),
    // Ability words describe a family of printed abilities (CR 207.2c).
    kw('207.2c', 'ability', 'none', "Eminence", "威仪",
      "An ability word for commander abilities that work from the command zone or battlefield. Follow the card’s specific conditions and effect.",
      "异能提示词。指挥官在统帅区或战场上时适用，条件与效应依牌面叙述。", /command zone or on the battlefield/i, /统帅区或战场/i),
    kw('207.2c', 'ability', 'none', "Renew", "复新",
      "An ability word for activating from the graveyard by exiling this card. The printed ability specifies the cost and effect.",
      "异能提示词。从坟墓场放逐此牌来起动异能，费用与效应依牌面叙述。", /renew only as a sorcery/i, /只能于法术时机复新/i),
    // CR 701 keyword actions.
    kw('701.4', 'action', 'quality', "Behold", "瞻仰",
      "Reveal a matching card from hand or choose a matching permanent you control.",
      "展示手上一张符合条件的牌，或选择一个由你操控且符合条件的永久物。", /reveal a .{1,20}card from your hand or choose/i, /展示手上.{0,12}或选择/i),
    kw('701.14', 'action', 'none', "Fight", "互斗",
      "Each creature deals damage equal to its power to the other. This isn’t combat damage.",
      "两个生物各向另一个造成等同于自身力量的伤害。这不是战斗伤害。", /each deals damage equal to its power/i, /各向另一个|互相造成等同/i),
    kw('701.15', 'action', 'none', "Goad", "煽惑",
      "Until your next turn it attacks each combat if able and attacks a player other than you if able.",
      "直到你的下个回合，它每次战斗都须尽可能攻击，且须尽可能攻击你以外的牌手。", /attacks a player other than you/i, /攻击你以外的牌手/i),
    kw('701.16', 'action', 'none', "Investigate", "探查",
      "Create a Clue artifact token with “{2}, Sacrifice this token: Draw a card.”",
      "派出一个线索衍生神器，具有「{2}，牺牲此衍生物：抓一张牌。」", /create a clue/i, /派出一个线索|无色线索衍生神器/i),
    kw('701.17', 'action', 'number', "Mill", "磨牌",
      "The player puts the stated number of cards from the top of their library into their graveyard.",
      "该牌手将指定数量的牌从其牌库顶置入其坟墓场。", /top .{0,20}cards? of .{0,10}library into .{0,10}graveyard/i, /牌库顶.{0,8}置入.{0,4}坟墓场/i),
    kw('701.19', 'action', 'quality', "Regenerate", "重生",
      "Replace the next destruction this turn by tapping it, removing all damage and removing it from combat if attacking or blocking.",
      "本回合中下一次它将被消灭时，改为横置它，移除其所有伤害，并将正在攻击或阻挡的它移出战斗。", /next time .{0,32}would be destroyed/i, /下一次.{0,8}将被消灭/i),
    kw('701.22', 'action', 'number', "Scry", "占卜",
      "Look at the top N cards of your library. Put any on the bottom and the rest on top, each in any order.",
      "检视牌库顶N张牌，将任意数量以任意顺序置于牌库底，其余以任意顺序置于牌库顶。", /(?:on|put it on) the bottom.{0,30}(?:rest|top)|may put (?:that card|it) on the bottom/i, /任意数量.{0,12}牌库底|可以将该牌置于牌库底/i),
    kw('701.25', 'action', 'number', "Surveil", "刺探",
      "Look at the top N cards of your library. Put any into your graveyard and the rest back on top in any order.",
      "检视牌库顶N张牌，将任意数量置入你的坟墓场，其余以任意顺序放回牌库顶。", /any number of them into your graveyard|may put (?:it|that card) into your graveyard/i, /任意数量.{0,6}坟墓场|可以将该牌置入你的坟墓场/i),
    kw('701.29', 'action', 'number', "Fateseal", "命定",
      "Look at the top N cards of an opponent’s library. Put any on the bottom and the rest on top in any order.",
      "检视一位对手的牌库顶N张牌，将任意数量以任意顺序置于牌库底，其余以任意顺序置于顶端。", /top .{0,15}of an opponent.s library/i, /检视一位对手的牌库/i),
    kw('701.30', 'action', 'none', "Clash", "拼点",
      "Each clashing player reveals their top card and may put it on the bottom. The unique highest mana value wins.",
      "各拼点牌手展示牌库顶牌，并可将其置于牌库底。展示的法术力值唯一最高者赢得拼点。", /wins the clash/i, /赢得拼点/i),
    kw('701.34', 'action', 'none', "Proliferate", "增殖",
      "Choose any permanents and players with counters. Give each one more of every kind already there.",
      "选择任意数量已有指示物的永久物和牌手。为其已有的每种指示物各加一个。", /another counter of each kind|each kind already there/i, /每种.{0,4}指示物.{0,6}一个|已有的每种|已有之(?:种类|类别)的指示物/i),
    kw('701.35', 'action', 'quality', "Detain", "滞留",
      "Until your next turn, it can’t attack or block, and its activated abilities can’t be activated.",
      "直到你的下个回合，它不能攻击或阻挡，其起动式异能也不能起动。", /can.t attack or block and its activated/i, /其起动式异能.{0,4}不能起动/i),
    kw('701.36', 'action', 'none', "Populate", "殖民",
      "Choose a creature token you control and create a token copy of it.",
      "选择一个由你操控的衍生生物，派出一个它的衍生复制品。", /copy of a creature token you control/i, /由你操控的(?:某|一个)?衍生生物.{0,8}复制品/i),
    kw('701.37', 'action', 'number', "Monstrosity", "蛮化",
      "If not already monstrous, this gets N +1/+1 counters and becomes monstrous.",
      "若此永久物尚未蛮化，在其上放N个+1/+1指示物，且它成为已蛮化。", /becomes monstrous/i, /成为已蛮化/i),
    kw('701.39', 'action', 'number', "Bolster", "振励",
      "Choose a creature you control tied for the least toughness and put N +1/+1 counters on it.",
      "从由你操控的生物中选择一个防御力最低者，在其上放N个+1/+1指示物。", /least toughness/i, /防御力最低/i),
    kw('701.40', 'action', 'quality', "Manifest", "显化",
      "Put it onto the battlefield face down as a 2/2 creature. If it’s a creature card, you may turn it face up for its mana cost when you have priority.",
      "将它面朝下当作2/2生物放进战场。若是生物牌，有优先权时可支付其法术力费用翻回正面。", /turn it face up.{0,24}if it.s a creature/i, /若是生物牌.{0,20}翻回正面/i),
    kw('701.41', 'action', 'number', "Support", "支援",
      "Put a +1/+1 counter on each of up to N target creatures, excluding the source of a support ability.",
      "在至多N个目标生物上各放一个+1/+1指示物。支援异能不能指定其来源本身。", /counter on each of up to/i, /目标生物上各放置?一个/i),
    kw('701.43', 'action', 'quality', "Exert", "耗竭",
      "It won’t untap during your next untap step.",
      "它于你的下一个重置步骤中不能重置。", /doesn.t untap during/i, /重置步骤中不能重置/i),
    kw('701.44', 'action', 'none', "Explore", "勘察",
      "Its controller reveals their top card and puts a land into hand. Otherwise add a +1/+1 counter to this and optionally put the card into their graveyard.",
      "其操控者展示牌库顶牌。若为地则置于手上，否则在此永久物上放一个+1/+1指示物，并可将该牌置入坟墓场。", /put that card into your hand if it.s a land/i, /若为地则置于手上/i),
    kw('701.46', 'action', 'number', "Adapt", "演化",
      "If this has no +1/+1 counters, put N +1/+1 counters on it.",
      "若此永久物上没有+1/+1指示物，则在其上放N个+1/+1指示物。", /if (?:this creature|it) has no \+1\/\+1/i, /若此.{0,5}上没有\+1\/\+1/i),
    kw('701.47', 'action', 'number', "Amass", "囤兵",
      "If you have no Army creature, create a 0/0 black Army of the stated subtype. Put N +1/+1 counters on an Army creature you control and add that subtype to it.",
      "若你没有军队生物，派出一个具指定副类别的0/0黑色军队衍生生物。在由你操控的一个军队生物上放N个+1/+1指示物，且它额外具有该副类别。", /army you control|control an army/i, /操控的军队/i),
    kw('701.49', 'action', 'none', "Venture into the dungeon", "深入地城",
      "Enter the first room of a dungeon if outside one. Otherwise follow an arrow to the next room. If already in the last room, finish it and enter a new dungeon.",
      "若尚未进入地城则进入一座地城的首个房间，否则沿箭头前进一个房间。若已在最后一个房间则完成该地城并进入新地城。", /first room|next room/i, /首个房间|下一个房间/i),
    kw('701.50', 'action', 'number', "Connive", "筹谋",
      "Its controller draws a card, then discards a card. Put a +1/+1 counter on it for a nonland discarded. For connive N, draw N, discard N and count each nonland discarded.",
      "其操控者抓一张牌，然后弃一张牌。若弃掉非地牌，在它上面放一个+1/+1指示物。筹谋N则抓N张、弃N张，每弃一张非地牌便放一个。", /draws? (?:a|one|x|\d+) cards?,? then discards?|discard(?:ed)? (?:a )?nonland/i, /抓.{0,8}弃.{0,8}牌|弃掉.{0,5}非地/i),
    kw('701.56', 'action', 'none', "Time travel", "时间旅行",
      "Choose any of your permanents or suspended cards you own in exile with time counters. Add or remove one time counter on each.",
      "从由你操控的永久物及放逐区中由你拥有的已延缓牌中，选择任意数量有计时指示物者，各增加或移去一个计时指示物。", /suspended cards/i, /已延缓牌/i),
    kw('701.57', 'action', 'number', "Discover", "发现",
      "Exile cards from the top until a nonland of mana value N or less appears. Cast it without paying its mana cost for a spell of value at most N or take it into hand. Randomize the rest on the bottom.",
      "从牌库顶放逐牌直到出现法术力值不大于N的非地牌。可不支付其法术力费用施放它且所得咒语法术力值须不大于N，否则置于手上。其余随机置于牌库底。", /or put it into your hand/i, /否则置于手上/i),
    kw('701.58', 'action', 'quality', "Cloak", "伪装",
      "Put the card onto the battlefield face down as a 2/2 with ward {2}. If a creature card, turn it face up for its mana cost when you have priority.",
      "将此牌面朝下当作具守护{2}的2/2生物放进战场。若为生物牌，有优先权时可支付其法术力费用翻回正面。", /onto the battlefield face down.{0,35}ward/i, /面朝下.{0,12}守护/i),
    kw('701.59', 'action', 'number', "Collect evidence", "搜证",
      "Exile cards from your graveyard with total mana value at least N.",
      "从你的坟墓场放逐法术力值总和至少为N的牌。", /total mana value/i, /法术力值总和/i),
    kw('701.60', 'action', 'quality', "Suspect", "嫌犯",
      "A suspected creature has menace and can’t block until it leaves or stops being suspected.",
      "嫌犯生物具有威慑且不能阻挡，直到它离开战场或不再是嫌犯。", /menace and can.t block/i, /威慑且不能阻挡/i),
    kw('701.61', 'action', 'none', "Forage", "觅食",
      "Exile three cards from your graveyard or sacrifice a Food.",
      "从你的坟墓场放逐三张牌或牺牲一个食品。", /or sacrifice a food/i, /或牺牲一个食品/i),
    kw('701.62', 'action', 'none', "Manifest dread", "显化惧象",
      "Look at your top two cards. Manifest one as a face-down 2/2 and put the rest into your graveyard. A manifested creature card can turn face up for its mana cost.",
      "检视牌库顶两张牌，将其中一张显化为面朝下的2/2生物，其余置入坟墓场。可支付生物牌的法术力费用翻回正面。", /manifest one/i, /显化其中一张/i),
    kw('701.63', 'action', 'number', "Endure", "忍耐",
      "Put N +1/+1 counters on this permanent or create an N/N white Spirit creature token.",
      "在此永久物上放N个+1/+1指示物，或派出一个N/N白色精怪衍生生物。", /or create a.{1,10}white spirit/i, /或派出一个.{0,8}白色精怪/i),
  ];

  const byId = new Map(KEYWORDS.map(entry => [entry.id, entry]));
  const escapeRegExp = value => value.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');

  // Only old cache entries lack a printing language. Shared glyphs default to simplified.
  const glyphScores = new Map(glyphPairs.flatMap(pair => [[pair[0], -1], [pair[1], 1]]));
  const traditionalOnly = /魔法力|巫術|玩家|繫|迴|蒐|蹟|韁|複|禦|遊|併/;
  function detectChineseVariant(text) {
    let score = 0;
    for (const char of text) score += glyphScores.get(char) || 0;
    return score > 0 || (score === 0 && traditionalOnly.test(text)) ? 'zht' : 'zhs';
  }

  function parseParentheticalSpans(text) {
    // Pair across lines first. An unmatched opener masks only its own line.
    const openings = [], stack = [];
    let lineIndex = 0;
    for (const line of text.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/g)) {
      const value = line[0].replace(/[\r\n]+$/, '');
      const lineEnd = line.index + value.length;
      for (let i = 0; i < value.length; ++i) {
        if (value[i] === '(' || value[i] === '（') {
          const open = { start: line.index + i, lineIndex, lineStart: line.index, lineEnd };
          openings.push(open);
          stack.push(open);
        } else if (stack.length && (value[i] === ')' || value[i] === '）')) {
          const open = stack.pop();
          open.close = line.index + i;
          open.lineEnd = lineEnd;
        }
      }
      lineIndex++;
    }
    const spans = [];
    for (const { start, close, lineIndex, lineStart, lineEnd } of openings) {
      if (spans.length && start < spans.at(-1).end) continue;
      const end = close === undefined ? lineEnd : close + 1;
      spans.push({ start, end, content: text.slice(start + 1, close ?? lineEnd), lineIndex,
        standaloneLine: !text.slice(lineStart, start).trim() && !text.slice(end, lineEnd).trim() });
    }
    return spans;
  }

  const enForms = {
    'friends-forever': '(?:partner\\s*[—–-]\\s*)?friends forever',
    'doctors-companion': "doctor['’]s companion",
    connive: 'conniv(?:e[sd]?|ing)', fight: 'fight(?:s|ing)?|fought',
    scry: 'scr(?:y(?:ing)?|ies|ied)', surveil: 'surveil(?:s|led|ling|ed|ing)?',
    mill: 'mill(?:s|ed|ing)?', amass: 'amass(?:es|ed|ing)?',
    'manifest-dread': 'manifest(?:s|ed|ing)? dread',
    'collect-evidence': 'collect(?:s|ed|ing)? evidence',
    'time-travel': 'time travel(?:s|l?ed|l?ing)?',
    'venture-into-the-dungeon': 'ventur(?:e[sd]?|ing) into the dungeon',
    behold: 'behold(?:s|ing)?|beheld', clash: 'clash(?:es|ed|ing)?',
    landwalk: '(?:snow |legendary |nonbasic )?(?:land|plains|island|swamp|mountain|forest|desert)walk',
    typecycling: '(?:type|plains|island|swamp|mountain|forest|basic land|land|wizard|sliver|artifact|creature|enchantment)cycling',
  };
  const lands = '平原|海岛|沼泽|山脉|树林|沙漠|非基本地|传奇地|雪境地|地';
  const zhForms = {
    'friends-forever': '(?:拍档\\s*[～—–-]\\s*)?永远的朋友',
    'protection-from': '反(?:所有|一切|多色|单色|无色|神器|生物|结界|瞬间|法术|龙|地|[白蓝黑红绿]色?){1,4}保护',
    'affinity-for': '(?:神器|平原|海岛|沼泽|山脉|树林|衍生物|结界|武具|生物|食品|地)(?:亲和|共鸣)',
    landwalk: '(?:' + lands + ')行者',
    typecycling: '(?:' + lands + '|基本地|神器|生物|结界|法术师|裂片妖)循环',
    'partner-with': '(?<=与[\\u3400-\\u9fff·]{1,24})拍档|拍档(?!异能|直到|的|且|并|时|或|和|与|及)(?=\\s*(?:～|[—：:]|[\\u3400-\\u9fff]))',
    blitz: '急袭|闪电(?!击)',
    disguise: '易容|伪装(?=\\s*\\{)',
    mill: '磨(?:牌|(?=[一二三四五六七八九十两Xx0-9]+张牌))',
  };

  function matcher(entry, lang) {
    const name = entry[lang].name;
    if (lang !== 'en') {
      const form = zhForms[entry.id];
      const literal = [name, entry[lang].alias].filter(Boolean).map(escapeRegExp).join('|');
      return new RegExp(form ? (lang === 'zht' ? toTraditional(form) : form) : literal, 'gi');
    }
    let form = enForms[entry.id];
    if (!form && entry.context === 'action' && entry.id !== 'monstrosity') {
      form = name.endsWith('e') ? name.slice(0, -1) + '(?:e[sd]?|ing)' : name + '(?:s|ed|ing)?';
    }
    return new RegExp('(?<![a-z0-9_])(?:' + (form || escapeRegExp(name)) + ')(?![a-z0-9_])', 'gi');
  }

  const matchers = Object.fromEntries(['en', 'zhs', 'zht'].map(lang =>
    [lang, KEYWORDS.map(entry => [entry, matcher(entry, lang)])]));
  const grant = /(?:\b(?:has|have|with|gains?|loses?|and|or)\s+|(?:具有?|[获獲]得|失去|及|或|和)\s*)["“「]?$/i;

  // A grant may use the same words as a card name (e.g. “has double strike”).
  // A longer name such as “Flying Ace” must still be masked after “with”.
  const abilityNames = Object.fromEntries(['en', 'zhs', 'zht'].map(lang => [lang,
    new RegExp(KEYWORDS.map(k => escapeRegExp(k[lang].name)).sort((a, b) => b.length - a.length).join('|'), 'gi'),
  ]));
  function nameMasks(text, cardNames, lang) {
    const masks = [];
    for (const name of new Set(cardNames.filter(Boolean).flatMap(n => n.split(' // ')))) {
      const short = name.split(/[,，]/)[0];
      for (const alias of new Set([name, short])) {
        if (!alias || (!/\s/.test(alias) && KEYWORDS.some(k => k[lang].name.toLowerCase() === alias.toLowerCase()))) continue;
        const source = (/^\w/.test(alias) ? '\\b' : '') + escapeRegExp(alias) + (/\w$/.test(alias) ? '\\b' : '');
        for (const match of text.matchAll(new RegExp(source, 'gi'))) {
          if (grant.test(text.slice(0, match.index)) && !alias.replace(abilityNames[lang], '')) continue;
          masks.push({ start: match.index, end: match.index + alias.length });
        }
      }
    }
    return masks;
  }

  function inContext(entry, before, after, surface) {
    if (entry.context === 'any' || entry.context === 'pattern') return true;
    if (entry.context === 'action') {
      if (entry.id === 'cloak' && (surface === '伪装' || surface === '偽裝') && /^\s*\{/.test(after)) return false;
      if (entry.id === 'support' && /^\s+(?:for|of)\b/i.test(after)) return false;
      return true;
    }
    if (entry.id === 'banding' && /^\s*[～—]\s*(?:每当|每當)/.test(after)) return false;
    if (entry.id === 'replicate' && /^[复複]/.test(surface) && /^\s*(?:目[标標]|此|該|该|一个|一個|任意)/.test(after)) return false;
    if (entry.id === 'craft' && /^\s*\{/.test(after)) return true;
    if (entry.id === 'enchant' && /^的/.test(after)) return false;
    if (entry.id === 'equip' && /^(?:此|该|該|的)/.test(after)) return false;
    return /(?:^|[\n\r:：、，,.。；;“「"—])[\t ]*$/.test(before) || grant.test(before) ||
      /^\s*(?:$|[\n\r,，、。；;（(])/.test(after);
  }

  function findMatches(text, lang, masks) {
    const candidates = [];
    for (const [entry, pattern] of matchers[lang]) {
      for (const hit of text.matchAll(pattern)) {
        const start = hit.index, end = start + hit[0].length;
        if (masks.some(m => start < m.end && end > m.start)) continue;
        if (inContext(entry, text.slice(0, start), text.slice(end), hit[0])) candidates.push({ start, end, id: entry.id, entry });
      }
    }
    // E.g. “manifest dread” and “partner with” take precedence over their prefixes.
    candidates.sort((a, b) => a.start - b.start || b.end - a.end ||
      Number(b.entry.context === 'pattern') - Number(a.entry.context === 'pattern'));
    const matches = [];
    for (const candidate of candidates) {
      if (!matches.length || matches.at(-1).end <= candidate.start) matches.push(candidate);
    }
    return matches;
  }

  function tokenizeRulesText(text, { lang = 'en', cardNames = [] } = {}) {
    const spans = parseParentheticalSpans(text);
    const matches = findMatches(text, lang, spans.concat(nameMasks(text, cardNames, lang)));
    const tokens = [];
    let cursor = 0;
    function plain(end) {
      if (cursor < end) tokens.push({ type: 'text', start: cursor, end, text: text.slice(cursor, end) });
    }
    for (const match of matches) {
      plain(match.start);
      tokens.push({ type: 'keyword', ...match, lang, text: text.slice(match.start, match.end) });
      cursor = match.end;
    }
    plain(text.length);
    return tokens;
  }

  function create({ manaSymbols, container }) {
    function element(tag, className, text) {
      const node = document.createElement(tag);
      node.className = className;
      if (text) node.textContent = text;
      return node;
    }
    const tip = element('div', 'kw-tooltip');
    tip.id = 'kw-tooltip';
    tip.hidden = true;
    tip.setAttribute('role', 'tooltip');
    let popover = typeof tip.showPopover === 'function' && typeof tip.hidePopover === 'function';
    if (popover) tip.setAttribute('popover', 'manual');
    document.body.append(tip);
    let activeTrigger, timer, dialog;

    function cancel() {
      if (timer != null) clearTimeout(timer);
      timer = null;
    }
    function hide() {
      cancel();
      activeTrigger?.removeAttribute('aria-describedby');
      activeTrigger = null;
      dialog?.removeEventListener('close', hide);
      dialog = null;
      if (popover && !tip.hidden) {
        try { tip.hidePopover(); } catch { /* The host may already have closed it. */ }
      }
      tip.hidden = true;
    }

    function show(trigger) {
      cancel();
      if (activeTrigger === trigger) return;
      hide();
      const entry = byId.get(trigger.dataset.kwId);
      const local = entry[trigger.dataset.kwLang];
      const head = element('div', 'kw-tooltip-head');
      const title = local.alias === trigger.textContent ? local.alias : local.name;
      head.append(element('span', 'kw-tooltip-title', title), element('span', 'kw-tooltip-rule', 'CR ' + entry.rule));
      const body = element('div', 'kw-tooltip-body');
      manaSymbols.appendText(body, local.text);
      tip.replaceChildren(head, body);
      dialog = trigger.closest?.('dialog[open]');
      dialog?.addEventListener('close', hide);
      const host = dialog || document.body;
      if (tip.parentNode !== host) host.append(tip);
      activeTrigger = trigger;
      trigger.setAttribute('aria-describedby', tip.id);
      tip.hidden = false;
      if (popover) {
        try { tip.showPopover(); } catch { popover = false; tip.removeAttribute('popover'); }
      }
      const rect = trigger.getBoundingClientRect();
      const { width, height } = tip.getBoundingClientRect();
      const x = rect.left + (rect.width - width) / 2;
      const above = rect.top - height - 6;
      tip.style.left = Math.max(8, Math.min(x, window.innerWidth - width - 8)) + 'px';
      tip.style.top = Math.max(8, Math.min(above >= 8 ? above : rect.bottom + 6, window.innerHeight - height - 8)) + 'px';
    }
    function term(event) {
      return event.target.closest?.('.kw-term');
    }
    function enter(event) {
      const trigger = term(event);
      if (trigger) show(trigger);
    }
    function leave() {
      cancel();
      timer = setTimeout(hide, 120);
    }
    container.addEventListener('mouseover', enter);
    container.addEventListener('mouseout', event => { if (term(event) === activeTrigger) leave(); });
    container.addEventListener('focusin', enter);
    container.addEventListener('focusout', event => { if (term(event) === activeTrigger) hide(); });
    tip.addEventListener('mouseenter', cancel);
    tip.addEventListener('mouseleave', leave);
    window.addEventListener('resize', hide);
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); });
    document.addEventListener('scroll', event => {
      if (event.target !== tip && !tip.contains?.(event.target)) hide();
    }, true);
    document.addEventListener('keydown', event => {
      if (!tip.hidden && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        hide();
      }
    }, true);

    function renderText(parent, text, options) {
      parent.replaceChildren();
      for (const token of tokenizeRulesText(text, options)) {
        if (token.type === 'text') manaSymbols.appendText(parent, token.text);
        else {
          const node = element('span', 'kw-term', token.text);
          node.tabIndex = 0;
          node.dataset.kwId = token.id;
          node.dataset.kwLang = token.lang;
          parent.append(node);
        }
      }
    }
    return { renderText, hide };
  }

  return { GLOSSARY_META, KEYWORDS, detectChineseVariant, parseParentheticalSpans, tokenizeRulesText, create };
})();
