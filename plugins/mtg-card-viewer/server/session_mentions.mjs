import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export class SessionMentions {
  constructor(cacheDir, projectId, sessionId = randomUUID()) {
    this.id = sessionId;
    this.dir = join(cacheDir, projectId, 'sessions');
    this.path = join(this.dir, sessionId + '.json');
    this.state = this.readState();
    this.focusListeners = new Set();
    this.deckListeners = new Set();
    this.binderListeners = new Set();
    this.mentionsListeners = new Set();
  }

  readState() {
    let state = {};
    try {
      state = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return {
      version: state.version ?? 0,
      cards: state.cards ?? [],
      focus: { card: null, seq: 0, updatedAt: 0, ...state.focus },
      deck_focus: { deck_id: '', seq: 0, ...state.deck_focus },
      binder_focus: { binder_id: '', seq: 0, ...state.binder_focus },
      cleared: state.cleared ?? 0,
    };
  }

  getDeckFocus() { return { ...this.state.deck_focus }; }

  setDeckFocus(deckId) {
    const state = this.readState();
    state.deck_focus = { deck_id: deckId, seq: this.nextFocusSeq(state, 'deck_focus') };
    this.save(state);
    for (const listener of this.deckListeners) listener(this.getDeckFocus());
  }

  onDeckFocusChange(listener) {
    this.deckListeners.add(listener);
    return () => this.deckListeners.delete(listener);
  }

  getBinderFocus() { return { ...this.state.binder_focus }; }

  setBinderFocus(binderId) {
    const state = this.readState();
    state.binder_focus = { binder_id: binderId, seq: this.nextFocusSeq(state, 'binder_focus') };
    this.save(state);
    for (const listener of this.binderListeners) listener(this.getBinderFocus());
  }

  onBinderFocusChange(listener) {
    this.binderListeners.add(listener);
    return () => this.binderListeners.delete(listener);
  }

  getFocus() { return { ...this.state.focus }; }

  onFocusChange(listener) {
    this.focusListeners.add(listener);
    return () => this.focusListeners.delete(listener);
  }

  setFocus(cardName) {
    const state = this.readState();
    state.focus = this.nextCardFocus(state, cardName);
    this.save(state);
    for (const listener of this.focusListeners) listener(this.getFocus());
  }

  nextFocusSeq(state, field) {
    return Math.max(state[field].seq, this.state[field].seq) + 1;
  }

  nextCardFocus(state, cardName) {
    return { card: cardName, seq: this.nextFocusSeq(state, 'focus'), updatedAt: Date.now() };
  }

  save(state) {
    state.version++;
    mkdirSync(this.dir, { recursive: true });
    const tmp = join(this.dir, randomUUID() + '.tmp');
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, this.path);
    this.state = state;
  }

  recordMentions(cards, source, { focusCard } = {}) {
    if (!cards.length && !focusCard) return [];
    const state = this.readState();
    const entries = new Map(state.cards.map(row => [row.en_name.toLowerCase(), row]));
    const step = state.version + 1;
    const updated = [];
    for (const item of cards) {
      const card = typeof item === 'string' ? { en_name: item } : item;
      const name = card.en_name.trim();
      const key = name.toLowerCase();
      const old = entries.get(key);
      const row = { ...old, ...card, en_name: name, source, first_step: old?.first_step ?? step,
        last_step: step, last_order: updated.length, mentions: (old?.mentions || 0) + (card.mentions || 1) };
      entries.set(key, row);
      updated.push(row);
    }
    state.cards = [...entries.values()];
    if (focusCard) state.focus = this.nextCardFocus(state, focusCard);
    this.save(state);
    if (focusCard) for (const listener of this.focusListeners) listener(this.getFocus());
    this.notifyMentions();
    return updated;
  }

  extractAndRecord(text, matcher) {
    return this.recordMentions(matcher.match([{ step_index: 0, text }]), 'paste');
  }

  listMentions() { return this.state.cards.slice(); }

  onMentionsChange(listener) {
    this.mentionsListeners.add(listener);
    return () => this.mentionsListeners.delete(listener);
  }

  notifyMentions() {
    const { version } = this.state;
    for (const listener of this.mentionsListeners) listener({ version });
  }

  clearMentions() {
    const state = this.readState();
    state.cleared = Math.max(state.cleared, this.state.cleared) + 1;
    state.cards = [];
    this.save(state);
    this.notifyMentions();
  }
}
