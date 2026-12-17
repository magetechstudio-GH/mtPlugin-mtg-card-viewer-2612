import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const backoff = new Int32Array(new SharedArrayBuffer(4));

function lockInfo(contents) {
  try {
    return JSON.parse(contents);
  } catch {
    // Another process may have just created the file and not yet written its token.
    return null;
  }
}

function processExited(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function lockSnapshot(lockPath) {
  const contents = readFileSync(lockPath, 'utf8');
  const { ino, size, mtimeMs } = statSync(lockPath);
  const digest = createHash('sha1').update(`${ino}:${size}:${contents}`).digest('hex').slice(0, 16);
  return { contents, mtimeMs, info: lockInfo(contents), digest };
}

function snapshotIsStale(snapshot, staleLockMs) {
  const { info, mtimeMs } = snapshot;
  if (info && Number.isInteger(info.pid) && info.pid > 0) return processExited(info.pid);
  // Only broken or empty lock files without a valid PID expire by age; live PIDs are never broken.
  return Date.now() - mtimeMs >= staleLockMs;
}

function isStaleLock(lockPath, staleLockMs) {
  return snapshotIsStale(lockSnapshot(lockPath), staleLockMs);
}

function tryAcquireFile(targetPath, sourcePath) {
  try {
    linkSync(sourcePath, targetPath);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

function reapPath(lockPath, digest, generation) {
  return `${lockPath}.reap.${digest}.${generation}`;
}

function reclaimStaleLock(lockPath, staleLockMs, staleDigest, sourcePath, owner) {
  // Monotonic per-instance reap chain: never unlink/rename an existing reap slot while D is live.
  // Slot k+1 can only be attempted after slot k's holder is confirmed dead (ESRCH) or corrupt-aged.
  let slot = -1;
  let reapFile = '';
  for (let k = 0; k < 64; k++) {
    const candidate = reapPath(lockPath, staleDigest, k);
    if (tryAcquireFile(candidate, sourcePath)) {
      slot = k;
      reapFile = candidate;
      break;
    }
    try {
      if (!isStaleLock(candidate, staleLockMs)) return false;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
  if (slot < 0) return false;
  let replacedStale = false;
  try {
    let current;
    try {
      current = lockSnapshot(lockPath);
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
    if (current.digest !== staleDigest || !snapshotIsStale(current, staleLockMs)) return false;
    rmSync(lockPath, { force: true });
    replacedStale = true;
    return tryAcquireFile(lockPath, sourcePath);
  } finally {
    if (replacedStale) {
      for (let k = slot; k >= 0; k--) rmSync(reapPath(lockPath, staleDigest, k), { force: true });
    } else {
      try {
        if (lockInfo(readFileSync(reapFile, 'utf8'))?.owner === owner) {
          rmSync(reapFile, { force: true });
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}

export function withFileLock(lockPath, fn, { lockTimeoutMs = 3000, staleLockMs = 10000 } = {}) {
  const dir = dirname(lockPath);
  mkdirSync(dir, { recursive: true });
  const owner = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, owner, ts: Date.now() });
  const sourcePath = join(dir, '.lock-' + owner + '.tmp');
  const deadline = Date.now() + lockTimeoutMs;
  let acquired = false;
  try {
    writeFileSync(sourcePath, payload, { mode: 0o600 });
    for (;;) {
      if (tryAcquireFile(lockPath, sourcePath)) {
        acquired = true;
        break;
      }
      try {
        const current = lockSnapshot(lockPath);
        if (snapshotIsStale(current, staleLockMs)) {
          if (reclaimStaleLock(lockPath, staleLockMs, current.digest, sourcePath, owner)) {
            acquired = true;
            break;
          }
        }
      } catch (error) {
        if (error.code === 'ENOENT') {
          if (Date.now() < deadline) continue;
        } else throw error;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('等待会话锁超时：' + lockPath);
      Atomics.wait(backoff, 0, 0, Math.min(10, remaining));
    }
  } finally {
    rmSync(sourcePath, { force: true });
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        if (lockInfo(readFileSync(lockPath, 'utf8'))?.owner === owner) {
          rmSync(lockPath, { force: true });
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}

function readWorkspaceBindings(cacheDir) {
  const valid = entry => typeof entry?.repoDir === 'string' && Number.isFinite(entry.updatedAt);
  try {
    const state = JSON.parse(readFileSync(join(cacheDir, 'workspace-bindings.json'), 'utf8'));
    if (state?.v === 1 && (state.last === null || valid(state.last)) &&
        state.sessions && typeof state.sessions === 'object' && !Array.isArray(state.sessions) &&
        Object.values(state.sessions).every(valid)) return state;
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return { v: 1, last: null, sessions: {} };
}

export function recordWorkspaceBinding(cacheDir, repoDir, sessionId) {
  withFileLock(join(cacheDir, '.workspace-bindings.lock'), () => {
    const state = readWorkspaceBindings(cacheDir);
    const entry = { repoDir, updatedAt: Date.now() };
    if (!state.last || entry.updatedAt >= (state.last.updatedAt ?? 0)) state.last = entry;
    if (typeof sessionId === 'string' && sessionId) {
      // Put the new entry first on timestamp ties, including numeric session IDs.
      const others = Object.entries(state.sessions).filter(([id]) => id !== sessionId);
      state.sessions = Object.fromEntries([[sessionId, entry], ...others]
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, 32));
    }
    const tmp = join(cacheDir, '.workspace-bindings-' + randomUUID() + '.tmp');
    try {
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, join(cacheDir, 'workspace-bindings.json'));
    } finally {
      rmSync(tmp, { force: true });
    }
  });
}

export function resolveCachedWorkspace(cacheDir, sessionId, directoryFn) {
  try {
    const { sessions, last } = readWorkspaceBindings(cacheDir);
    const entry = typeof sessionId === 'string' && sessionId && sessions[sessionId];
    return { sessionDir: entry?.repoDir ? directoryFn(entry.repoDir) : null,
      lastDir: last ? directoryFn(last.repoDir) : null };
  } catch { return { sessionDir: null, lastDir: null }; }
}

export class SessionMentions {
  constructor(cacheDir, projectId, sessionId = randomUUID(), { lockTimeoutMs = 3000, staleLockMs = 10000 } = {}) {
    this.id = sessionId;
    this.dir = join(cacheDir, projectId, 'sessions');
    this.path = join(this.dir, sessionId + '.json');
    const lockKey = createHash('sha256').update(String(sessionId).toLowerCase()).digest('hex');
    this.lockPath = join(this.dir, `.${lockKey}.lock`);
    this.lockTimeoutMs = lockTimeoutMs;
    this.staleLockMs = staleLockMs;
    this.state = this.readState();
    this.focusListeners = new Set();
    this.deckListeners = new Set();
    this.binderListeners = new Set();
    this.mentionsListeners = new Set();
  }

  reapPath(digest, generation) {
    return reapPath(this.lockPath, digest, generation);
  }

  withLock(fn) {
    return withFileLock(this.lockPath, fn, this);
  }

  update(change) {
    this.withLock(() => {
      const state = this.readState();
      change(state);
      this.save(state);
    });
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
    this.update(state => {
      state.deck_focus = { deck_id: deckId, seq: this.nextFocusSeq(state, 'deck_focus') };
    });
    for (const listener of this.deckListeners) listener(this.getDeckFocus());
  }

  onDeckFocusChange(listener) {
    this.deckListeners.add(listener);
    return () => this.deckListeners.delete(listener);
  }

  getBinderFocus() { return { ...this.state.binder_focus }; }

  setBinderFocus(binderId) {
    this.update(state => {
      state.binder_focus = { binder_id: binderId, seq: this.nextFocusSeq(state, 'binder_focus') };
    });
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
    this.update(state => {
      state.focus = this.nextCardFocus(state, cardName);
    });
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
    const tmp = join(this.dir, randomUUID() + '.tmp');
    try {
      writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
      renameSync(tmp, this.path);
      this.state = state;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  recordMentions(cards, source, { focusCard } = {}) {
    if (!cards.length && !focusCard) return [];
    const updated = [];
    this.update(state => {
      const entries = new Map(state.cards.map(row => [row.en_name.toLowerCase(), row]));
      const step = state.version + 1;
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
    });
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
    this.update(state => {
      state.cleared = Math.max(state.cleared, this.state.cleared) + 1;
      state.cards = [];
    });
    this.notifyMentions();
  }
}
