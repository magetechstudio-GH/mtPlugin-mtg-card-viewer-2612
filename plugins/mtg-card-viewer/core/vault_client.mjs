import { canonicalReversibleName } from './cache_store.mjs';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { homedir } from 'node:os';
import { readFileSync, readdirSync, statSync, realpathSync, accessSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const engineEntryPath = fileURLToPath(new URL('../engine/mtg_cards.py', import.meta.url));
const run = promisify(execFile);
const priority = ['none', 'friend_deck_only', 'precon_maybe', 'proxy_or_transit', 'owned'];
const empty = () => ({
  vault_initialized: true, found: false, owned: false, is_game_changer: false, color_identity: '', binder_entries: [], binder_items: [],
  own_deck_cards: [], friend_deck_cards: [], idle_proxies: [], in_transit_items: [], unbound_transit_printings: [], precon_maybe_items: [],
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

export const validBinderId = id => typeof id === 'string' && /^bd_[0-9a-f]{2,29}$/.test(id);
export const validBinderScope = id => id === 'pool' || id === 'decks' || id === 'all' || validBinderId(id);

const maxBuffer = 32 * 1024 * 1024;

function childCommand(cmd, argv, { env, input, timeout, onWriteTimeout, detached = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { env, stdio: ['pipe', 'pipe', 'pipe'], detached });
    const output = { stdout: [], stderr: [] };
    let size = 0, failure;
    const timer = setTimeout(() => {
      if (onWriteTimeout) onWriteTimeout();
      else {
        failure = new Error('项目引擎查询超时');
        child.kill('SIGKILL');
      }
    }, timeout);
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', chunk => {
        size += chunk.length;
        if (size <= maxBuffer) output[stream].push(chunk);
        else failure ??= new Error('项目引擎输出过长');
      });
    }
    child.on('error', error => { failure = error; });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') failure = error; });
    child.once('close', () => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      const stdout = Buffer.concat(output.stdout).toString();
      if (!stdout) return reject(new Error(Buffer.concat(output.stderr).toString() || '项目引擎无输出'));
      resolve({ stdout });
    });
    child.stdin.end(input);
  });
}

function databasePath(repoDir) {
  if (!repoDir) return null;
  const inside = (root, path) => {
    const rel = relative(root, path);
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  };
  try {
    const root = realpathSync(repoDir);
    const config = realpathSync(join(root, '.mtg-vault.json'));
    if (!inside(root, config) || !statSync(config).isFile()) return null;
    const { db = '.mtg-vault/vault.sqlite3' } = JSON.parse(readFileSync(config, 'utf8'));
    const path = realpathSync(resolve(root, db));
    return inside(root, path) && statSync(path).isFile() ? path : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

export const isInitialized = repoDir => databasePath(repoDir) !== null;

function databaseToken(repoDir) {
  const path = databasePath(repoDir);
  if (!path) return null;
  const stamp = file => {
    const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
    return stat && [String(stat.mtimeNs), String(stat.size), String(stat.ino)];
  };
  const main = stamp(path);
  return main && JSON.stringify([path, main, stamp(path + '-wal'), stamp(path + '-journal'),
    stamp(join(repoDir, '.mtg-vault.json'))]);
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
  constructor(repoDir, { cliCommand = null, isInitializedFn = null, python, execute = run } = {}) {
    this.repoDir = repoDir;
    this.cliCommand = cliCommand;
    this.isInitializedFn = isInitializedFn;
    this.pythonRunner = python;
    this.execute = execute;
    this.active = 0;
    this.queue = [];
    this.writeQueue = Promise.resolve();
    this.dictionary = [];
    this.decks = new Map();
    this.lookups = new Map();
    this.ok = false;
    this.error = '';
    this.errorCode = '';
    this.version = 0;
  }

  get python() {
    if (this.pythonRunner === undefined) this.pythonRunner = this.cliCommand ? null : detectPython();
    return this.pythonRunner;
  }

  set python(value) { this.pythonRunner = value; }

  checkInitialized() {
    const ready = this.isInitializedFn ? Boolean(this.isInitializedFn()) : isInitialized(this.repoDir);
    if (!ready && (this.ok || this.error)) {
      this.dictionary = [];
      this.decks.clear();
      this.lookups.clear();
      this.token = null;
      this.ok = false;
      this.error = this.errorCode = '';
      this.version++;
    }
    return ready;
  }

  async command(args, { input, timeout, write = false } = {}) {
    const stdin = input === undefined || typeof input === 'string' ? input : JSON.stringify(input);
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
    const runCommand = async onWriteTimeout => {
      if (!this.cliCommand && !this.repoDir) throw new Error('纯查牌模式未绑定项目');
      const runner = this.cliCommand || await this.python;
      if (!runner) throw new Error('需要 Python 3.10 或更高版本');
      const engineArgs = this.cliCommand ? [] : [engineEntryPath, '--repo-dir', this.repoDir];
      const argv = [...(runner.prefixArgs || []), ...engineArgs, ...args, '--json'];
      const options = { env, maxBuffer, timeout: timeout ?? (write
        ? Number(env.MTG_VAULT_WRITE_TIMEOUT_MS) || 60000 : Number(env.MTG_VAULT_TIMEOUT_MS) || 8000) };
      let stdout;
      try {
        ({ stdout } = input !== undefined || write
          ? await childCommand(runner.cmd, argv, { ...options, input: stdin, onWriteTimeout,
            // POSIX 终端的 Ctrl+C 发给整个前台进程组，正式写入要等引擎自行结束。
            detached: Boolean(write && process.platform !== 'win32') })
          : await this.execute(runner.cmd, argv, options));
      } catch (error) {
        if (!error.stdout) throw error;
        stdout = error.stdout;
      }
      const report = JSON.parse(stdout);
      if (report.ok !== true) {
        const error = Object.assign(new Error(report.errors?.join('；') || '项目引擎查询失败'), { code: report.data?.error_code });
        const details = {};
        for (const key of ['cards', 'path', 'issues', 'candidates', 'en_name', 'side', 'qty', 'available', 'required', 'printing']) {
          if (Object.hasOwn(report.data ?? {}, key)) details[key] = report.data[key];
        }
        if (Object.keys(details).length) error.details = details;
        throw error;
      }
      return report.data;
    };
    try {
      if (write) {
        return await new Promise((resolve, reject) => {
          const timeoutError = () => reject(Object.assign(new Error('写入耗时超时，请刷新核对最终状态'), { code: 'VAULT_WRITE_TIMEOUT' }));
          this.writeQueue = this.writeQueue.then(() => runCommand(timeoutError)).then(resolve, reject);
        });
      }
      if (this.active >= 4) await new Promise(resolve => this.queue.push(resolve));
      else this.active++;
      try { return await runCommand(); }
      finally {
        const next = this.queue.shift();
        if (next) next();
        else this.active--;
      }
    } catch (error) {
      if (/database(?: table| schema)? is (?:locked|busy)|SQLITE_(?:BUSY|LOCKED)/i.test([error.message, error.stderr, error.code].join(' '))) {
        error.code = 'VAULT_LOCKED';
      }
      throw error;
    }
  }

  async whenWritesDrained() {
    while (true) {
      const pending = this.writeQueue;
      await pending.catch(() => {});
      if (this.writeQueue === pending) return;
    }
  }

  async listBinders() {
    const emptyStats = { entry_count: 0, card_count: 0, unique_cards: 0 };
    if (!this.checkInitialized()) return { vault_initialized: false, migration_required: false, state_revision: null,
      deck_pool: { entry_count: 0, total_qty: 0, deck_count: 0 }, deck_pool_revision: null,
      binders: [], pool_stats: { ...emptyStats }, total_stats: { ...emptyStats } };
    return this.command(['binder', 'list']);
  }

  async getBinder(scope) {
    if (!validBinderScope(scope)) throw Object.assign(new Error('无效的牌册 ID'), { code: 'INVALID_INPUT' });
    return this.command(['binder', 'show', ...(validBinderId(scope) ? ['--by-id', scope] : ['--' + scope])]);
  }

  async applyBinderChanges(payload, { dryRun = false } = {}) {
    const result = await this.command(['binder', 'apply', '--payload-stdin', '--agent=binders-ui',
      '--reason=牌册页面保存修改', ...(dryRun ? ['--dry-run'] : [])], { input: JSON.stringify(payload), write: !dryRun });
    if (!dryRun) {
      await this.refreshing;
      await this.refresh();
    }
    return result;
  }

  async applyDeckChanges(payload, { dryRun = false } = {}) {
    const cliReason = typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : '套牌页面保存修改';
    const result = await this.command(['deck', 'apply', '--payload-stdin', '--agent=decks-ui',
      '--reason=' + cliReason, ...(dryRun ? ['--dry-run'] : [])], { input: JSON.stringify(payload), write: !dryRun });
    if (!dryRun) {
      await this.refreshing;
      await this.refresh();
    }
    return result;
  }

  // An injected CLI can use a different database and only support the original commands.
  async legacySnapshot() {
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
    return { decks: deckRows, cards: [...cards.values()] };
  }

  dataToken() {
    return this.cliCommand ? null : databaseToken(this.repoDir);
  }

  refresh() {
    const token = this.dataToken();
    if (this.refreshing) {
      if (token === this.refreshToken) return this.refreshing;
      return this.refreshing.then(() => this.refresh());
    }
    if (token && this.ok && token === this.token) return Promise.resolve(false);
    this.refreshToken = token;
    this.refreshing = this.loadDictionary(token).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async loadDictionary(token) {
    try {
      const { cards, decks } = await (token ? this.command(['viewer', 'snapshot']) : this.legacySnapshot());
      this.decks = new Map(decks.map(deck => [deck.deck_id, deck]));
      this.dictionary = cards;
      // Associate the result with the state before the read, never a later write.
      this.token = token;
      this.schema = null;
      this.lookups.clear();
      this.version++;
      this.ok = true;
      this.error = '';
      this.errorCode = '';
      return true;
    } catch (error) {
      this.ok = false;
      this.error = error.message;
      this.errorCode = error.code || '';
    }
  }

  async syncLegacyDeckCache(decks, complete = true) {
    await this.refreshing;
    const changed = decks.some(d => {
      const old = this.decks.get(d.deck_id);
      return !old || ['updated_at', 'title', 'author', 'is_owner_deck'].some(key => old[key] !== d[key])
        || JSON.stringify(old.tags || []) !== JSON.stringify(d.tags || []);
    });
    if (!this.ok || changed || (complete && this.decks.size !== decks.length)) await this.refresh();
    this.requireDictionary();
  }

  requireDictionary() {
    if (!this.ok) throw Object.assign(new Error(this.error), { code: this.errorCode });
  }

  async status() {
    if (!this.checkInitialized()) return {};
    await this.refresh();
    try {
      const version = this.version;
      let schema;
      if (this.ok) schema = this.schema || await this.command(['status']);
      else if (this.errorCode === 'UNSUPPORTED_SCHEMA') schema = await this.command(['schema', 'status']);
      else throw Object.assign(new Error(this.error), { code: this.errorCode });
      if (this.ok && this.token && this.version === version) this.schema = schema;
      return { vault_schema_version: schema.schema_version, migration_required: schema.migration_required };
    } catch (error) {
      return { vault_error: error.message, ...(error.code && { vault_error_code: error.code }) };
    }
  }

  async listDecks() {
    if (!this.checkInitialized()) return { vault_initialized: false, decks: [] };
    if (this.dataToken()) {
      await this.refresh();
      this.requireDictionary();
      return { vault_initialized: true, decks: [...this.decks.values()] };
    }
    const decks = await this.command(['deck', 'list']);
    await this.syncLegacyDeckCache(decks);
    return { vault_initialized: true, decks };
  }

  async getDeck(deckId) {
    if (!validDeckId(deckId)) throw new Error('无效的套牌 ID');
    if (!this.checkInitialized()) return { vault_initialized: false, deck: null, cards: [] };
    const data = await this.command(['deck', 'show', '--by-id', deckId]);
    if (this.dataToken()) {
      await this.refresh();
      this.requireDictionary();
    } else await this.syncLegacyDeckCache([data.deck], false);
    return { vault_initialized: true, ...data };
  }

  async lookupCard(name, { refresh = false } = {}) {
    const query = name.trim();
    if (!this.checkInitialized()) return { ...empty(), vault_initialized: false };
    if (this.dataToken() || refresh || !this.version || (!this.ok && !this.error)) await this.refresh();
    else await this.refreshing;
    if (!this.ok) return { ...empty(), error: this.error, ...(this.errorCode ? { error_code: this.errorCode } : {}) };
    const key = query.toLowerCase();
    const cached = this.lookups.get(key);
    if (cached && (this.token || (!refresh && Date.now() - cached.time < 10000))) return cached.value;
    const generation = this.version;
    const value = empty();
    try {
      const data = await this.command(['card', 'lookup', query]);
      const actual = data?.card?.en_name?.toLowerCase();
      const actualCanon = canonicalReversibleName(data?.card?.en_name).toLowerCase();
      const keyCanon = canonicalReversibleName(query).toLowerCase();
      if (!data?.ambiguous && actual && (data.card.zh_name?.replace(/\*+$/, '') === query || actual === key ||
          actualCanon === keyCanon || actual.split(' // ')[0] === key || key.split(' // ')[0] === actual ||
          actualCanon.split(' // ')[0] === keyCanon || keyCanon.split(' // ')[0] === actualCanon)) {
        const card = data.card;
        Object.assign(value, { found: true, en_name: card.en_name, zh_name: (card.zh_name || '').replace(/\*+$/, ''), mana_cost: card.mana_cost,
          is_game_changer: card.is_game_changer === 1, color_identity: card.color_identity || '',
          binder_entries: data.binder_entries || [], binder_items: data.binder_items || [], idle_proxies: data.idle_proxies || [],
          unbound_transit_printings: data.unbound_transit_printings || [],
          precon_maybe_items: data.precon_maybe_items || [],
          in_transit_items: (data.in_transit_items || []).filter(row => row.status === 'ordered'),
        });
        for (const row of data.deck_cards || []) {
          const group = row.is_owner_deck === 1 ? value.own_deck_cards : value.friend_deck_cards;
          group.push(row);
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
