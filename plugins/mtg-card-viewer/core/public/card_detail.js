'use strict';

window.MTGCardDetail = (() => {
  function safeExternalLink(value, hostname) {
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && !url.username && !url.password &&
          (!hostname || url.host === hostname)) return url.href;
    } catch {}
    return '';
  }

  function printingLabel(p) {
    const language = { en:'英', zhs:'简中', zht:'繁中', ja:'日' }[p.lang] || p.lang;
    const finish = { nonfoil:'平', foil:'闪', etched:'蚀刻闪', glossy:'亮面' }[p.finish] || p.finish;
    return [p.set_code.toUpperCase() + ' #' + p.collector_number, language, finish].filter(Boolean).join(' · ');
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* Try the selection-based clipboard API. */ }
    const area = document.createElement('textarea');
    try {
      area.readOnly = true;
      area.value = text;
      area.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.append(area);
      area.select();
      return document.execCommand('copy');
    } catch { return false; }
    finally { area.remove(); }
  }

  function lightboxRotation(card, faceIndex = 0, img = null) {
    if (img && img.naturalWidth > 0 && img.naturalHeight > 0 && img.naturalWidth > img.naturalHeight) return 0;
    if (!card) return 0;
    const f = card.faces?.[faceIndex] ?? card.faces?.[0];
    if (card.layout === 'planar' || card.layout === 'room') return 90;
    if (card.layout === 'split') {
      if (Array.isArray(card.faces) && card.faces.length > 1 &&
          card.faces.slice(1).some(face => /(?:^|\n)Aftermath\b/i.test(face?.oracle_text || ''))) return 0;
      return 90;
    }
    if (/\bBattle\b/i.test(f?.type_line || '') || (!f?.type_line && /战役/.test(f?.printed_type_line || ''))) return 90;
    return 0;
  }

  function create({
    state, api, request, manaSymbols, el, badge, deckLink, wireBinderLink,
    missingVaultText = vault => [vault.error_code, vault.error].filter(Boolean).join(' · ') || '本地牌册未收录',
    versionImage = ({ face, selectedSlot }) => face ? selectedSlot?.printing_image_url_back : selectedSlot?.printing_image_url,
    retryRulings,
    untrackedLabel = '牌友',
  }) {
    const $ = id => document.getElementById(id);
    const keywordTooltips = window.MTGKeywordTooltips?.create?.({ manaSymbols, container: $('rule-text') }) || null;
    const states = { genuine:'正版', proxy:'代牌', in_transit:'在途', in_binder:'在牌册中', unowned:'未持有', untracked:untrackedLabel };
    const rulingsBox = $('rulings-box'), rulingsList = $('rulings-list');
    let face = 0, artLang = 'en', mode = 'zh';
    let rulingsData = null, rulingsShowOriginal = false;
    let rulingsId, rulingsCount = null, rulingsLoading = false, rulingsSeq = 0;
    let artRequest, artObject, artController, printingFallback = false;
    const failedPrintingArt = new Set();
    retryRulings ??= () => loadRulings(true);

    function showPrintings(node, rows = [], qty) {
      let remaining = qty;
      for (const p of rows) {
        node.append(el('span', printingLabel(p) + ' ×' + p.qty, 'printing-detail'));
        remaining -= p.qty;
      }
      if (remaining > 0) node.append(el('span', '其余 ' + remaining + ' 张未指定版本', 'printing-detail'));
      return node;
    }

    function renderAssets() {
      const { vault } = state();
      const box = $('assets');
      box.replaceChildren();
      $('ownership').replaceChildren(...(vault.owned ? [badge('已持有 ✓','owned')] : []));
      if (vault.vault_initialized === false) {
        box.append(el('p', '当前项目尚未创建本地牌册。运行 /mtg-init 后点击「刷新库存」即可查看持有状态。', 'asset'));
        return;
      }
      if (!vault.found) {
        box.append(el('p', missingVaultText(vault), 'asset'));
        return;
      }
      function group(title, rows, render, fold = false) {
        const area = el(fold ? 'details' : 'div');
        if (!rows.length) area.className = 'asset-empty';
        area.append(el(fold ? 'summary' : 'h3', title + ' (' + rows.length + ')'));
        for (const row of rows) area.append(render(row));
        box.append(area);
      }
      const join = values => values.filter(Boolean).join(' · ');
      const hasBinderStock = (vault.binder_entries || []).length > 0 || (vault.binder_items || []).some(row => row.qty >= 1);
      const deck = r => {
        const node = el('p', '', 'asset');
        const label = join([String(r.deck_id ?? ''), r.deck_title || r.deck_short_name]);
        if (label) node.append(deckLink(r.deck_id, label));
        node.append(el('span', (label ? ' · ' : '') + join([r.deck_author,
          r.role === 'commander' ? '指挥官' : '主牌', r.qty + ' 张',
          r.physical_status === 'unowned' ? '' : r.collector_number, r.note])));
        const status = r.physical_status === 'unowned' && hasBinderStock ? 'in_binder' : r.physical_status;
        node.append(badge(states[status] || status, status === 'in_binder' ? 'in-binder' : status));
        return node;
      };
      group('我的套牌', vault.own_deck_cards, r => r.physical_status === 'unowned' ? deck(r) : showPrintings(deck(r), r.printings, r.qty), true);
      group('卡本现货', vault.binder_items, r => {
        const node = el('p', join([r.qty + (r.qty_at_least ? '+' : '') + ' 张', r.bucket, r.collector_number, r.source, r.notes]), 'asset');
        node.append(badge(r.qty_verified ? '已核' : '待核', r.qty_verified ? 'owned' : 'unverified'));
        for (const entry of vault.binder_entries || []) {
          const where = entry.binder_id ? entry.binder_name + ' P' + entry.page + '-#' + entry.pocket : '未入册牌仓';
          const link = el('a', where + ' ×' + entry.qty, 'deck-link');
          wireBinderLink(link, entry);
          node.append(el('span', ' · '), link);
        }
        return showPrintings(node, r.printings, r.qty);
      });
      group('朋友套牌（仅参考，不计入持有）', vault.friend_deck_cards, deck, true);
      group('闲置代牌', vault.idle_proxies, r => showPrintings(el('p', join([r.qty + ' 张', r.status_label, r.notes]), 'asset'), r.printings, r.qty));
      group('在途（ordered）', vault.in_transit_items, r => {
        const node = el('p', join([r.qty + ' 张', r.status_label]), 'asset');
        if (r.target_deck_id != null) node.append(el('span', ' · '), deckLink(r.target_deck_id, String(r.target_deck_id)));
        if (r.note) node.append(el('span', ' · ' + r.note));
        return node;
      });
      const unboundQty = vault.in_transit_items.filter(r => r.target_deck_id == null).reduce((n,r) => n + r.qty, 0);
      if (unboundQty || vault.unbound_transit_printings?.length) {
        box.append(showPrintings(el('p', '未绑定套牌的在途版本', 'asset'), vault.unbound_transit_printings, unboundQty));
      }
      group('预组可能清单', vault.precon_maybe_items, r => badge('可能存在（预组：' + r.precon_sources + '）', 'precon_maybe'));
    }

    function cleanPrintedText(card, face) {
      const text = face.printed_text;
      if (!text || card.layout !== 'modal_dfc' || card.faces.length !== 2) return text;

      const other = card.faces[0] === face ? card.faces[1] : card.faces[0];
      const type = other.printed_type_line?.trim();
      if (!type) return text;

      // The printed corner labels the opposite face, then gives its cost or mana ability.
      const corner = text.match(/(?:^|\r?\n)([^\r\n]+)\r?\n([^\r\n]+)(?:\r?\n)?$/);
      if (!corner) return text;
      const label = corner[1].trim();
      if (label !== type && label !== type.split(/[～—]/, 1)[0].trim()) return text;

      const reminder = corner[2].trim();
      const tapForMana = /^\{T\}\s*[：:]\s*加\s*(?:\{[WUBRGC]\}\s*)+(?:[或、]\s*\{[WUBRGC]\}\s*)*[。.]?$/;
      if (!reminder || (reminder !== other.mana_cost && !tapForMana.test(reminder))) return text;
      return text.slice(0, corner.index);
    }

    function aiNotice(message, action, onClick) {
      const notice = el('div', '', 'ai-notice');
      notice.append(el('span', message));
      if (action) {
        const button = el('button', action);
        button.onclick = onClick;
        notice.append(button);
      }
      return notice;
    }

    function renderRules() {
      keywordTooltips?.hide?.();
      const { card } = state();
      const box = $('rule-text');
      box.replaceChildren();
      const indices = card.separate_images ? [face] : card.faces.map((_, i) => i);
      const hasChineseText = f => card.has_zh_print && /[\u3400-\u9fff]/.test(f.printed_text || '');
      const chineseAvailable = card.faces.some(hasChineseText);
      const displayMode = chineseAvailable ? mode : 'en';
      const chinese = displayMode === 'zh';
      const sourceNote = card.zh_source === 'mtgch'
        ? ['mtgch.com', card.zh_print_set_name].filter(Boolean).join(' · ')
        : card.zh_print_set_name;
      const printedLabel = (card.zh_source === 'mtgch' ? '中文规则' : '中文印刷文字') + (sourceNote ? '（' + sourceNote + '）' : '');
      const mixed = chinese && !card.separate_images && !card.faces.every(hasChineseText);
      for (const i of indices) {
        const f = card.faces[i];
        const printed = chinese && hasChineseText(f);
        const label = printed ? printedLabel : '英文 Oracle';
        if (!mixed && i === indices[0]) box.append(el('h3', label));
        if (indices.length > 1) box.append(el('strong', chinese ? f.printed_name || f.name : f.name));
        if (mixed) box.append(el('small', label));
        const text = printed ? cleanPrintedText(card, f) : f.oracle_text;
        const paragraph = el('p');
        if (keywordTooltips && text) {
          const lang = !printed ? 'en' : card.zh_print_lang === 'zht' ? 'zht' : card.zh_print_lang === 'zhs' ? 'zhs'
            : (window.MTGKeywordTooltips?.detectChineseVariant?.(text) || 'zhs');
          keywordTooltips.renderText(paragraph, text, {
            lang, cardNames: [f.printed_name, f.name, card.zh_name, card.en_name],
          });
        } else manaSymbols.renderText(paragraph, text || '此面无规则文字');
        box.append(paragraph);
      }
      for (const b of document.querySelectorAll('[data-mode]')) {
        b.disabled = b.dataset.mode === 'zh' && !chineseAvailable;
        b.setAttribute('aria-pressed', String(b.dataset.mode === displayMode));
      }
      $('copy-status').textContent = '';
    }

    function updateRulingsLabel() {
      const action = rulingsBox.open ? '收起规则' : '展开规则';
      $('rulings-label').textContent = rulingsCount === null ? action : action + ' (' + rulingsCount + ')';
    }

    function resetRulings(id) {
      rulingsSeq++;
      rulingsId = id;
      rulingsData = null;
      rulingsShowOriginal = false;
      rulingsCount = null;
      rulingsLoading = false;
      rulingsBox.open = false;
      rulingsList.replaceChildren();
      updateRulingsLabel();
    }

    function renderRulings() {
      rulingsList.replaceChildren();
      if (rulingsData.translation_error) {
        rulingsList.append(aiNotice('原文无中文，AI 翻译暂不可用（显示英文原文）', '重试翻译', retryRulings));
      } else if (rulingsData.translated) {
        rulingsList.append(aiNotice(rulingsShowOriginal ? '原文无中文，当前显示英文原文' : '原文无中文，AI 翻译',
          rulingsShowOriginal ? '查看中文翻译' : '查看英文原文', () => {
            rulingsShowOriginal = !rulingsShowOriginal;
            renderRulings();
          }));
      }
      for (const { comment, comment_zh, published_at } of rulingsData.rulings) {
        const item = el('div', '', 'ruling-item');
        const date = el('time', '(' + published_at + ')', 'ruling-date');
        date.dateTime = published_at;
        const text = rulingsShowOriginal || rulingsData.translation_error ? comment : comment_zh || comment;
        const paragraph = el('p', '', 'ruling-comment');
        manaSymbols.renderText(paragraph, text);
        item.append(paragraph, date);
        rulingsList.append(item);
      }
      if (!rulingsData.rulings.length) rulingsList.append(el('p', '此牌暂无官方规则裁定。', 'rulings-status'));
    }

    async function loadRulings(refresh = false) {
      if (refresh) manaSymbols?.resetFailed();
      if (!rulingsId || (!refresh && (rulingsLoading || rulingsCount !== null))) return;
      const seq = ++rulingsSeq;
      rulingsLoading = true;
      rulingsCount = null;
      updateRulingsLabel();
      rulingsList.replaceChildren(el('p', '正在加载并翻译官方规则裁定…', 'rulings-status'));
      try {
        const { card, vault } = state();
        const data = await api('rulings', { id: rulingsId, name: card?.en_name || '',
          zhName: card?.zh_name || vault?.zh_name || '', refresh: refresh ? '1' : '0' });
        if (seq !== rulingsSeq) return;
        if (data.error) throw new Error(data.error);
        rulingsData = data;
        rulingsCount = data.rulings.length;
        renderRulings();
      } catch (error) {
        if (seq !== rulingsSeq) return;
        const message = el('p', '官方规则裁定加载失败 · ' + error.message, 'rulings-status');
        const retry = el('button', '重试');
        retry.onclick = retryRulings;
        message.append(retry);
        rulingsList.replaceChildren(message);
      } finally {
        if (seq === rulingsSeq) {
          rulingsLoading = false;
          updateRulingsLabel();
        }
      }
    }

    async function displayArt(src) {
      if (artRequest === src) return;
      artController?.abort();
      const controller = artController = new AbortController();
      artRequest = src;
      $('art').removeAttribute('src');
      if (artObject) URL.revokeObjectURL(artObject);
      artObject = null;
      if (!src) return;
      try {
        const url = new URL(src, location.href);
        if (url.origin !== location.origin || url.pathname !== '/api/image') return;
        const response = await request(url.pathname, Object.fromEntries(url.searchParams), null, controller.signal);
        if (!response.ok) throw Error();
        const blob = response.blob ? await response.blob() : new Blob([await response.arrayBuffer()]);
        if (!controller.signal.aborted) $('art').src = artObject = URL.createObjectURL(blob);
      } catch {
        if (!controller.signal.aborted) {
          artRequest = null;
          const { card } = state();
          if (artLang === 'printing' && card?.faces[face]?.image_url_en && src !== card.faces[face].image_url_en) {
            failedPrintingArt.add(src);
            printingFallback = true;
            artLang = 'en';
            render();
          } else $('zoom').hidden = true;
        }
      }
    }
    function render() {
      const { card, vault, selected, selectedSlot } = state();
      $('detail').hidden = false;
      $('rules').hidden = !card;
      rulingsBox.hidden = !card?.id;
      const f = card?.faces[face];
      const multiFaceShared = card?.faces?.length > 1 && !card.separate_images;
      $('title').textContent = (multiFaceShared ? card.zh_name || f?.printed_name : f?.printed_name || card?.zh_name)
        || vault.zh_name || card?.en_name || selected;
      const manaCost = card?.faces.length > 1 ? f?.mana_cost : f?.mana_cost || card?.mana_cost || vault.mana_cost;
      $('subtitle').textContent = (multiFaceShared ? card.en_name || f?.name : f?.name) || selected;
      manaSymbols.renderManaCost($('mana'), manaCost || '');
      $('mana').hidden = !manaCost;
      $('type-line').textContent = [f?.printed_type_line, f?.type_line].filter(Boolean).join(' · ');
      const traits = $('traits');
      traits.replaceChildren();
      const color = vault.color_identity || card?.color_identity;
      if (color) {
        const identity = badge('', 'identity');
        const icons = el('span', '', 'mana-identity-icons');
        manaSymbols.renderColorIdentity(icons, color);
        identity.append(el('span', '标识色'), icons);
        traits.append(identity);
      }
      if (f?.power != null) traits.append(badge(f.power + '/' + f.toughness));
      if (f?.loyalty != null) traits.append(badge('忠诚 ' + f.loyalty));
      const legality = card?.commander_legal;
      if (legality) traits.append(badge(({ legal: 'EDH 合法', banned: 'EDH 禁牌' })[legality] || 'Commander · ' + legality));
      if (vault.is_game_changer || card?.is_game_changer) traits.append(badge('GC', 'gc'));
      const rawVersionImage = versionImage({ vault, face, card, selected, selectedSlot });
      const availableVersion = rawVersionImage && !failedPrintingArt.has(rawVersionImage) ? rawVersionImage : null;
      $('art-printing').hidden = !availableVersion;
      const selectedArt = artLang === 'printing' && !availableVersion ? 'en' : artLang;
      const img = selectedArt === 'printing' ? availableVersion : f?.['image_url_' + selectedArt];
      $('zoom').hidden = !img;
      void displayArt(img);
      if (img) $('art').alt = (f?.name || selected) + ({ printing:' 牌册版本卡图', zh:' 中文卡图', en:' 英文卡图' })[selectedArt];
      $('art-en').disabled = !f?.image_url_en;
      $('art-zh').disabled = !f?.image_url_zh;
      for (const lang of ['printing','en','zh']) $('art-' + lang).setAttribute('aria-pressed', String(lang === selectedArt));
      $('flip').hidden = !card?.separate_images;
      const external = $('external');
      const href = safeExternalLink(card?.scryfall_uri, 'scryfall.com');
      external.hidden = !href;
      if (href) external.href = href;
      else external.removeAttribute('href');
      if (card) renderRules();
    }

    for (const lang of ['printing','en','zh']) $('art-' + lang).onclick = () => { printingFallback = false; artLang = lang; render(); };
    $('flip').onclick = () => {
      const { card } = state();
      face = (face + 1) % card.faces.length;
      if (artLang === 'zh' && !card.faces[face].image_url_zh) artLang = 'en';
      render();
    };
    for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => { mode = b.dataset.mode; renderRules(); };
    function applyLightboxRotation(img = $('art')) {
      const lightbox = $('lightbox');
      const deg = lightboxRotation(state().card, face, img);
      if (deg === 90) lightbox.dataset.rotate = '90';
      else delete lightbox.dataset.rotate;
    }

    $('zoom').onclick = () => {
      if (!artObject) return;
      keywordTooltips?.hide?.();
      $('large').src = artObject;
      $('large').alt = $('art').alt || '放大卡图';
      applyLightboxRotation($('art'));
      $('lightbox').showModal();
    };
    $('large').addEventListener('load', () => {
      if ($('lightbox').open && $('large').src === artObject) applyLightboxRotation($('large'));
    });
    $('lightbox').addEventListener('close', () => {
      if (!$('lightbox').open) delete $('lightbox').dataset.rotate;
    });
    $('close').onclick = () => $('lightbox').close();
    $('lightbox').onclick = e => { if (e.target === $('lightbox')) $('lightbox').close(); };
    $('copy').onclick = async () => {
      const text = window.MTGManaSymbols ? window.MTGManaSymbols.extractText($('rule-text')) : $('rule-text').innerText;
      $('copy-status').textContent = await copyText(text) ? '已复制' : '请划选正文复制';
      $('copy').focus();
    };

    rulingsBox.ontoggle = () => {
      updateRulingsLabel();
      if (rulingsBox.open) return loadRulings();
    };

    function retryFailedPrintingArt() {
      failedPrintingArt.clear();
      if (printingFallback) { printingFallback = false; artLang = 'printing'; }
    }

    function resetForCard({ keepView, refresh }) {
      keywordTooltips?.hide?.();
      if (refresh) {
        retryFailedPrintingArt();
        artRequest = null;
      }
      if (!keepView) {
        face = 0; mode = 'zh'; printingFallback = false; artLang = 'printing';
        resetRulings();
      }
    }

    function syncFace() {
      const { card } = state();
      if (!card?.faces[face]) face = 0;
      if (artLang === 'zh' && !card?.faces[face]?.image_url_zh) artLang = 'en';
    }

    function clearArt() { keywordTooltips?.hide?.(); void displayArt(null); }

    return {
      resetForCard, render, renderAssets, renderRules, syncFace, loadRulings, clearArt, retryFailedPrintingArt,
      syncCardId(id) { if (rulingsId !== id) resetRulings(id); },
      rulingsId: () => rulingsId,
      face: () => face,
      artLang: () => artLang,
      hideKeywordTooltip: () => keywordTooltips?.hide?.(),
      suspend() { keywordTooltips?.hide?.(); resetRulings(); void displayArt(null); },
    };
  }

  return { create, safeExternalLink, printingLabel, copyText, lightboxRotation };
})();
