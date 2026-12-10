import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { homedir } from 'node:os';
import { readFileSync, readdirSync, statSync, realpathSync, accessSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const engineEntryPath = fileURLToPath(new URL('../engine/mtg_cards.py', import.meta.url));
const run = promisify(execFile);
const priority = ['none', 'friend_deck_only', 'precon_maybe', 'proxy_or_transit', 'owned'];
const empty = () => ({
  vault_initialized: true, found: false, owned: false, is_game_changer: false, color_identity: '', binder_items: [],
  own_deck_cards: [], friend_deck_cards: [], idle_proxies: [], in_transit_items: [], precon_maybe_items: [],
});

function hint(row, decks) {
  switch (row.location) {
    case 'binder_items': return row.qty >= 1 ? 'owned' : 'none';
    case 'idle_proxies': return 'proxy_or_transit';
    case 'precon_maybe_items': return 'precon_maybe';
    case 'in_transit_items': return row.status === 'ordered' ? 'proxy_or_transit' : 'none';
    case 'deck_cards': {
      if (row.physical_status === 'unowned') return 'none';
      const owner = decks.get(row.deck_id)?.is_owner_deck;
      if (owner === 0) return 'friend_deck_only';
      if (owner !== 1) return 'none';
      if (row.physical_status === 'genuine') return 'owned';
      if (['proxy', 'in_transit'].includes(row.physical_status)) return 'proxy_or_transit';
    }
  }
  return 'none';
}

export const validDeckId = id => typeof id === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(id);

export function isInitialized(repoDir) {
  if (!repoDir) return false;
  const inside = (root, path) => {
    const rel = relative(root, path);
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  };
  try {
    const root = realpathSync(repoDir);
    const config = realpathSync(join(root, '.mtg-vault.json'));
    if (!inside(root, config) || !statSync(config).isFile()) return false;
    const { db = '.mtg-vault/vault.sqlite3' } = JSON.parse(readFileSync(config, 'utf8'));
    const path = realpathSync(resolve(root, db));
    return inside(root, path) && statSync(path).isFile();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false;
    throw error;
  }
}

function isAppleStub(cmd, env) {
  const paths = cmd.includes('/') ? [cmd] : (env.PATH || '').split(delimiter).map(dir => join(dir, cmd));
  for (const path of paths) {
    try {
      accessSync(path, constants.X_OK);
      return realpathSync(path) === '/usr/bin/python3';
    } catch { /* Continue PATH resolution. */ }
  }
  return false;
}

function bundledWorkBuddyPythons(env, platform) {
  const wbDir = (env.WORKBUDDY_CONFIG_DIR || '').trim() || join(homedir(), '.workbuddy');
  const versionsDir = join(wbDir, 'binaries', 'python', 'versions');
  const toExecs = version => (platform === 'win32'
    ? [join(versionsDir, version, 'python.exe'), join(versionsDir, version, 'bin', 'python3')]
    : [join(versionsDir, version, 'bin', 'python3'), join(versionsDir, version, 'bin', 'python')]);
  const found = [];
  try {
    const current = readFileSync(join(versionsDir, 'current'), 'utf8').trim();
    if (/^[0-9A-Za-z._-]+$/.test(current)) found.push(...toExecs(current));
  } catch { /* No current version marker file. */ }
  try {
    const entries = readdirSync(versionsDir, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^[0-9A-Za-z._-]+$/.test(entry.name))
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const ver of entries) found.push(...toExecs(ver));
  } catch { /* No bundled WorkBuddy Python directory. */ }
  return found.filter(candidate => {
    try { return statSync(candidate).isFile(); } catch { return false; }
  });
}

export async function detectPython({ env = process.env, platform = process.platform, execute = run } = {}) {
  const candidates = [
    env.MTG_PYTHON,
    ...bundledWorkBuddyPythons(env, platform),
    'python3',
    ...(platform === 'win32' ? ['py'] : []),
    'python',
  ].filter(Boolean);
  for (const cmd of new Set(candidates)) {
    const prefixArgs = cmd === 'py' && platform === 'win32' ? ['-3'] : [];
    try {
      if (platform === 'darwin' && isAppleStub(cmd, env)) await execute('/usr/bin/xcode-select', ['-p'], { timeout: 3000 });
      const { stdout, stderr } = await execute(cmd, [...prefixArgs, '--version'], { timeout: 3000 });
      const match = /Python (\d+)\.(\d+)/.exec(stdout || stderr || '');
      if (match && (+match[1] > 3 || (+match[1] === 3 && +match[2] >= 10))) return { cmd, prefixArgs };
    } catch { /* Try the next installed interpreter. */ }
  }
  return null;
}

export async function buildWriteCommandPrefixes(repoDir, python = detectPython()) {
  const interpreter = await python;
  if (!interpreter || !repoDir) return { write_command_prefix: null, write_command_shell_prefix: null };
  const prefix = [interpreter.cmd, ...interpreter.prefixArgs, engineEntryPath, '--repo-dir', repoDir];
  return { write_command_prefix: prefix, write_command_shell_prefix: prefix.map(part => "'" + part.replaceAll("'", "'\"'\"'") + "'").join(' ') };
}

export class VaultClient {
  constructor(repoDir, { cliCommand = null, isInitializedFn = null, python = cliCommand ? null : detectPython(), execute = run } = {}) {
    this.repoDir = repoDir;
    this.cliCommand = cliCommand;
    this.isInitializedFn = isInitializedFn;
    this.python = python;
    this.execute = execute;
    this.active = 0;
    this.queue = [];
    this.dictionary = [];
    this.decks = new Map();
    this.lookups = new Map();
    this.ok = false;
    this.error = '';
    this.errorCode = '';
    this.version = 0;
  }

  checkInitialized() {
    return this.isInitializedFn ? Boolean(this.isInitializedFn()) : isInitialized(this.repoDir);
  }

  async command(args) {
    if (this.active >= 4) await new Promise(resolve => this.queue.push(resolve));
    else this.active++;
    try {
      if (!this.cliCommand && !this.repoDir) throw new Error('纯查牌模式未绑定项目');
      const runner = this.cliCommand || await this.python;
      if (!runner) throw new Error('需要 Python 3.10 或更高版本');
      const timeout = Number(process.env.MTG_VAULT_TIMEOUT_MS) || 8000;
      const engineArgs = this.cliCommand ? [] : [engineEntryPath, '--repo-dir', this.repoDir];
      const argv = [...(runner.prefixArgs || []), ...engineArgs, ...args, '--json'];
      let stdout;
      try {
        ({ stdout } = await this.execute(runner.cmd, argv, {
          timeout,
          maxBuffer: 32 * 1024 * 1024,
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
        }));
      } catch (error) {
        if (!error.stdout) throw new Error('项目引擎查询失败（' + (error.code || error.signal) + '）');
        stdout = error.stdout;
      }
      const report = JSON.parse(stdout);
      if (report.ok !== true) {
        throw Object.assign(new Error(report.errors?.join('；') || '项目引擎查询失败'), { code: report.data?.error_code });
      }
      return report.data;
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  refresh() {
    this.refreshing ??= this.loadDictionary().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async loadDictionary() {
    try {
      const [deckRows, inventory, gcRows] = await Promise.all([
        this.command(['deck', 'list']), this.command(['inventory', 'search', '', '--scope', 'all', '--include-unowned']),
        this.command(['inventory', 'search', '', '--scope', 'all', '--include-unowned', '--gc']),
      ]);
      const decks = new Map(deckRows.map(deck => [deck.deck_id, deck]));
      const gc = new Set(gcRows.map(row => row.en_name));
      const cards = new Map();
      const ownSlots = new Set();
      for (const row of inventory) {
        const card = cards.get(row.en_name) || {
          en_name: row.en_name, zh_name: (row.zh_name || '').replace(/\*+$/, ''), color_identity: row.color_identity || '',
          is_game_changer: gc.has(row.en_name), in_vault_hint: 'none',
        };
        if (row.location === 'deck_cards' && row.physical_status !== 'unowned' && decks.get(row.deck_id)?.is_owner_deck === 1) {
          ownSlots.add(row.en_name);
        }
        const value = hint(row, decks);
        if (priority.indexOf(value) > priority.indexOf(card.in_vault_hint)) card.in_vault_hint = value;
        cards.set(row.en_name, card);
      }
      for (const name of ownSlots) {
        if (cards.get(name).in_vault_hint === 'friend_deck_only') cards.get(name).in_vault_hint = 'none';
      }
      this.decks = decks;
      this.dictionary = [...cards.values()];
      this.lookups.clear();
      this.version++;
      this.ok = true;
      this.error = '';
      this.errorCode = '';
    } catch (error) {
      this.ok = false;
      this.error = error.message;
      this.errorCode = error.code || '';
    }
  }

  async syncDeckCache(decks, complete = true) {
    await this.refreshing;
    const changed = decks.some(d => {
      const old = this.decks.get(d.deck_id);
      return !old || ['updated_at', 'title', 'author', 'is_owner_deck'].some(key => old[key] !== d[key]);
    });
    if (!this.ok || changed || (complete && this.decks.size !== decks.length)) await this.refresh();
    if (!this.ok) throw Object.assign(new Error(this.error), { code: this.errorCode });
  }

  async listDecks() {
    if (!this.checkInitialized()) return { vault_initialized: false, decks: [] };
    const decks = await this.command(['deck', 'list']);
    await this.syncDeckCache(decks);
    return { vault_initialized: true, decks };
  }

  async getDeck(deckId) {
    if (!validDeckId(deckId)) throw new Error('无效的套牌 ID');
    if (!this.checkInitialized()) return { vault_initialized: false, deck: null, cards: [] };
    const data = await this.command(['deck', 'show', '--by-id', deckId]);
    await this.syncDeckCache([data.deck], false);
    return { vault_initialized: true, ...data };
  }

  async lookupCard(name, { refresh = false } = {}) {
    if (!this.checkInitialized()) return { ...empty(), vault_initialized: false };
    if (refresh || !this.version) await this.refresh();
    else await this.refreshing;
    if (!this.ok) return { ...empty(), error: this.error, ...(this.errorCode ? { error_code: this.errorCode } : {}) };
    const key = name.trim().toLowerCase();
    const cached = this.lookups.get(key);
    if (!refresh && cached && Date.now() - cached.time < 10000) return cached.value;
    const generation = this.version;
    const value = empty();
    try {
      const data = await this.command(['card', 'lookup', name]);
      const actual = data?.card?.en_name?.toLowerCase();
      if (!data?.ambiguous && actual && (data.card.zh_name?.replace(/\*+$/, '') === name || actual === key || actual.split(' // ')[0] === key || key.split(' // ')[0] === actual)) {
        const card = data.card;
        Object.assign(value, { found: true, zh_name: (card.zh_name || '').replace(/\*+$/, ''), mana_cost: card.mana_cost,
          is_game_changer: card.is_game_changer === 1, color_identity: card.color_identity || '',
          binder_items: data.binder_items || [], idle_proxies: data.idle_proxies || [],
          precon_maybe_items: data.precon_maybe_items || [],
          in_transit_items: (data.in_transit_items || []).filter(row => row.status === 'ordered'),
        });
        for (const row of data.deck_cards || []) {
          const deck = this.decks.get(row.deck_id);
          if (!deck) throw new Error('缺少套牌归属，请刷新库存');
          const group = deck.is_owner_deck === 1 ? value.own_deck_cards : value.friend_deck_cards;
          group.push({ ...row, deck_title: deck.title, deck_short_name: deck.short_name, deck_author: deck.author });
        }
        value.owned = value.binder_items.some(row => row.qty >= 1) || value.own_deck_cards.some(row => row.physical_status === 'genuine');
      }
    } catch (error) {
      if (error.code !== 'CARD_NOT_FOUND') {
        return { ...empty(), error: error.message, ...(error.code ? { error_code: error.code } : {}) };
      }
    }
    if (generation === this.version) this.lookups.set(key, { time: Date.now(), value });
    return value;
  }
}
