import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

// Construct sensitive detection patterns without embedding literal forbidden substrings.
const PUBLIC_TEXT_RULES = [
  { id: 'macos-user-path', re: new RegExp('/' + 'Users/', 'i') },
  { id: 'linux-root-path', re: new RegExp('/' + 'root/', 'i') },
  { id: 'windows-user-path', re: new RegExp('[A-Za-z]:[\\\\/]+' + 'Users(?:[\\\\/]|\\b)', 'i') },
  { id: 'linux-home-path', re: new RegExp('/' + 'home/(?!(?:<user>|user|example|runner|ubuntu)(?:[/\\s"\')`]|$))[^/\\s"\')`]+', 'i') },
  { id: 'icloud-path', re: new RegExp('iCloud~md~' + 'obsi' + 'dian', 'i') },
  { id: 'mobile-docs', re: new RegExp('Mobile' + ' Documents', 'i') },
  { id: 'legacy-protocol', re: new RegExp('sidecar:' + '//', 'i') },
  { id: 'legacy-upstream-doc', re: new RegExp('UPSTREAM' + '\\.md\\b') },
  { id: 'legacy-export-cmd', re: new RegExp('export-' + 'project\\b', 'i') },
  { id: 'legacy-note-col', re: new RegExp('obsi' + 'dian_' + 'note_name\\b', 'i') },
  { id: 'internal-rev-tag', re: new RegExp('\\br5' + '\\.1\\b') },
  { id: 'internal-phase-tag', re: new RegExp('\\bPhase ' + '0A\\b') },
  { id: 'openai-secret', re: new RegExp('\\b' + 'sk-[A-Za-z0-9_-]{20,}') },
  { id: 'google-secret', re: new RegExp('AI' + 'za[0-9A-Za-z_-]{35}') },
  { id: 'github-secret', re: new RegExp('\\b(?:gh' + 'p_|gh' + 'o_|github_' + 'pat_)[A-Za-z0-9_]{20,}') },
  { id: 'private-key', re: new RegExp('-----BEGIN (?:RSA |EC |OPENSSH |DSA )?' + 'PRIVATE KEY-----') },
];

const FORBIDDEN_FILE_RES = [
  new RegExp('^\\.e' + 'nv$', 'i'),
  new RegExp('^\\.e' + 'nv\\.(?!example$)', 'i'),
  new RegExp('^\\.e' + 'nvrc$', 'i'),
  new RegExp('\\.p' + 'em$', 'i'),
  new RegExp('^id_' + '(?:rsa|ed25519)', 'i'),
  new RegExp('^\\.npm' + 'rc$', 'i'),
  new RegExp('^\\.net' + 'rc$', 'i'),
  new RegExp('\\.py[co]$', 'i'),
  new RegExp('^__py' + 'cache__$', 'i'),
  new RegExp('\\.sqlite3(?:-wal|-shm|-journal|\\.lock)?$', 'i'),
  /^\.DS_Store$/,
  /^\._/,
];

const REQUIRED_PLUGIN_FILES = [
  '.codebuddy-plugin/plugin.json', 'mcp.json', 'ai.workbuddy/assets/icon.svg',
  'LICENSE', 'README.md', 'package.json',
  'skills/mtg-card-viewer/SKILL.md', 'skills/mtg-project-vault/SKILL.md',
  ...['api_handlers', 'binder_payload', 'deck_payload', 'payload_utils', 'tactics_guide', 'tag_utils', 'cache_store', 'card_matcher', 'scryfall_client', 'translator', 'vault_client', 'version'].map(n => `core/${n}.mjs`),
  'core/stopwords.json',
  ...['app.js', 'mana_symbols.js', 'keyword_tooltips.js', 'card_detail.js', 'tag_utils.js', 'viewer_connection.js', 'viewer_singleton.js', 'viewer_fullscreen.js', 'index.html', 'styles.css', 'decks.html', 'decks.css', 'decks.js', 'binders.html', 'binders.css', 'binder_pockets.js', 'binder_motion.js', 'binders.js'].map(n => `core/public/${n}`),
  ...['http_server', 'viewer_session', 'mcp_server', 'mcp_transport', 'session_mentions'].map(n => `server/${n}.mjs`),
  ...['mtg_cards.py', 'sync_spellbook_tactics.py', 'spellbook_api.py', 'tactics_lists.py'].map(n => `engine/${n}`),
  ...['__init__', 'binders', 'catalog', 'cli', 'colors', 'config', 'db', 'deck_edits', 'deck_input', 'formats', 'invariants', 'operations', 'printings', 'migrate', 'doctor', 'projections', 'queries', 'tags'].map(n => `engine/card_vault/${n}.py`),
  'engine/card_vault/data/game_changers.json',
];

const PLUGIN_TOP_KEYS = new Set(['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions']);
const WB_EXT_KEYS = new Set(['schemaVersion', 'display', 'connectors', 'setup', 'policy', 'auth']);
const CONNECTOR_KEYS = new Set(['id', 'name', 'displayName', 'description', 'provider', 'auth', 'minWorkbuddyVersion', 'maxWorkbuddyVersion']);

function safeDecode(text) {
  return text.replace(/%[0-9A-Fa-f]{2}/g, token => {
    try { return decodeURIComponent(token); } catch { return token; }
  });
}

export function loadExtraBlocklist(filePath) {
  if (!filePath) return [];
  const raw = readFileSync(filePath, 'utf8');
  return raw.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    .map((pattern, index) => ({ index: index + 1, re: new RegExp(pattern, 'i') }));
}

function checkFileName(relPath, privateRules = []) {
  const normalized = relPath.normalize('NFC');
  const segments = normalized.split(/[\\/]/);
  for (const seg of segments) {
    if (FORBIDDEN_FILE_RES.some(re => re.test(seg))) {
      throw new Error(`禁止的文件名或产物：${normalized}`);
    }
  }
  const decoded = safeDecode(normalized);
  for (const rule of PUBLIC_TEXT_RULES) {
    if (rule.re.test(normalized) || rule.re.test(decoded)) {
      throw new Error(`路径未通过脱敏门禁 (${rule.id})：${normalized}`);
    }
  }
  for (const pRule of privateRules) {
    if (pRule.re.test(normalized) || pRule.re.test(decoded)) {
      throw new Error(`私有屏蔽词路径拦截：${normalized} (private-rule #${pRule.index})`);
    }
  }
}

function checkFileContent(fullPath, relPath, privateRules = []) {
  const buf = readFileSync(fullPath);
  if (buf.includes(0)) return; // Skip binary files (e.g., images).
  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const decoded = safeDecode(raw);
    for (const rule of PUBLIC_TEXT_RULES) {
      if (rule.re.test(raw) || rule.re.test(decoded)) {
        throw new Error(`脱敏门禁拦截 (${rule.id})：${relPath}:${i + 1}`);
      }
    }
    for (const pRule of privateRules) {
      if (pRule.re.test(raw) || pRule.re.test(decoded)) {
        // Never print matched text or regex for private rules.
        throw new Error(`私有屏蔽词拦截：${relPath}:${i + 1} (private-rule #${pRule.index})`);
      }
    }
  }
}

function walkFiles(rootDir, base = rootDir, skipDirs = new Set(['.git', 'dist', 'node_modules'])) {
  const list = [];
  for (const entry of readdirSync(base)) {
    const full = join(base, entry);
    const rel = relative(rootDir, full).replace(/\\/g, '/');
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error(`禁止符号链接：${rel}`);
    if (stat.isDirectory()) {
      if (skipDirs.has(entry)) continue;
      if (FORBIDDEN_FILE_RES.some(re => re.test(entry.normalize('NFC')))) {
        throw new Error(`禁止目录：${rel}`);
      }
      list.push(...walkFiles(rootDir, full, skipDirs));
    } else if (stat.isFile()) {
      list.push({ full, rel });
    }
  }
  return list;
}

export function scanDirectory(rootDir, { privateRules = [], skipDirs = new Set(['.git', 'dist', 'node_modules']), useGitLsFiles = false } = {}) {
  let entries;
  if (useGitLsFiles && existsSync(join(rootDir, '.git'))) {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: rootDir });
    entries = out.toString('utf8').split('\0').filter(Boolean).map(rel => {
      const full = join(rootDir, rel);
      if (lstatSync(full).isSymbolicLink()) throw new Error(`禁止符号链接：${rel}`);
      return { full, rel };
    });
  } else {
    entries = walkFiles(rootDir, rootDir, skipDirs);
  }
  for (const { full, rel } of entries) {
    checkFileName(rel, privateRules);
    checkFileContent(full, rel, privateRules);
  }
  return entries.length;
}

export function validatePluginManifest(pluginDir) {
  const manifestPath = join(pluginDir, '.codebuddy-plugin/plugin.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.$schema !== 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json') {
    throw new Error('plugin.json $schema 无效');
  }
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(manifest.name || '') || /\.\.|--/.test(manifest.name)) {
    throw new Error(`plugin.json name 不合规：${manifest.name}`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version || '')) {
    throw new Error(`plugin.json version 非语义化版本：${manifest.version}`);
  }
  for (const key of Object.keys(manifest)) {
    if (!PLUGIN_TOP_KEYS.has(key)) throw new Error(`plugin.json 含未允许顶层字段：${key}`);
  }
  const wb = manifest.extensions?.['ai.workbuddy'];
  if (!wb || wb.schemaVersion !== '1.0.0') throw new Error('plugin.json 缺少合法 extensions["ai.workbuddy"]');
  for (const key of Object.keys(wb)) {
    if (!WB_EXT_KEYS.has(key)) throw new Error(`extensions["ai.workbuddy"] 含未允许字段：${key}`);
  }
  if (!wb.display?.displayName?.zh || !wb.display?.displayName?.en) {
    throw new Error('extensions["ai.workbuddy"].display.displayName 必须含 zh/en');
  }
  const mcp = JSON.parse(readFileSync(join(pluginDir, 'mcp.json'), 'utf8'));
  if (mcp.$schema !== 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json') {
    throw new Error('mcp.json $schema 无效');
  }
  const mcpNames = new Set(Object.keys(mcp.mcpServers || {}));
  for (const conn of wb.connectors || []) {
    for (const key of Object.keys(conn)) {
      if (!CONNECTOR_KEYS.has(key)) throw new Error(`connector 含未允许字段：${key}`);
    }
    if (!mcpNames.has(conn.name)) throw new Error(`connector ${conn.name} 未在 mcp.json 声明`);
  }
  if (!manifest.license || !manifest.repository || !manifest.author?.name) {
    throw new Error('plugin.json 缺少公开开源元数据 (author/license/repository)');
  }
  return manifest;
}

export const ALLOWED_PLUGIN_FILES = new Set(REQUIRED_PLUGIN_FILES);

export function validatePluginDir(pluginDir, { privateRules = [] } = {}) {
  const files = scanDirectory(pluginDir, { privateRules, skipDirs: new Set() });
  for (const req of REQUIRED_PLUGIN_FILES) {
    const target = join(pluginDir, req);
    if (!existsSync(target) || !lstatSync(target).isFile()) throw new Error(`插件缺少必需文件：${req}`);
  }
  const actualFiles = walkFiles(pluginDir, pluginDir, new Set()).map(f => f.rel);
  for (const rel of actualFiles) {
    if (!ALLOWED_PLUGIN_FILES.has(rel)) throw new Error(`插件包包含未登记的额外文件：${rel}`);
  }
  const pluginReadme = readFileSync(join(pluginDir, 'README.md'), 'utf8');
  if (!/Wizards of the Coast Fan Content Policy/i.test(pluginReadme)) {
    throw new Error('插件包 README.md 缺少 WotC Fan Content Policy 声明');
  }
  if (existsSync(join(pluginDir, '.mcp.json')) || existsSync(join(pluginDir, 'commands')) || existsSync(join(pluginDir, 'tests'))) {
    throw new Error('插件包内含遗留入口或测试目录');
  }
  const manifest = validatePluginManifest(pluginDir);
  const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
  if (pkg.version !== manifest.version) throw new Error('插件 package.json 与 plugin.json 版本不一致');
  if (pkg.scripts?.test) throw new Error('运行时插件 package.json 不应包含测试脚本');
  return { files, manifest };
}

export function validateMarketplaceDir(marketDir, { privateRules = [] } = {}) {
  const marketPath = join(marketDir, '.codebuddy-plugin/marketplace.json');
  checkFileName('.codebuddy-plugin/marketplace.json', privateRules);
  checkFileContent(marketPath, '.codebuddy-plugin/marketplace.json', privateRules);
  const market = JSON.parse(readFileSync(marketPath, 'utf8'));
  if (!market.name || !/^\d+\.\d+\.\d+$/.test(market.version || '')) {
    throw new Error('marketplace.json 缺少顶层 name 或语义化 version');
  }
  if (!Array.isArray(market.plugins) || market.plugins.length === 0) {
    throw new Error('marketplace.json plugins 为空');
  }
  const entry = market.plugins[0];
  if (entry.source !== './plugins/mtg-card-viewer') {
    throw new Error(`marketplace.json source 应为 ./plugins/mtg-card-viewer，实际为 ${entry.source}`);
  }
  const pluginDir = join(marketDir, entry.source);
  const { files, manifest } = validatePluginDir(pluginDir, { privateRules });
  if (market.version !== manifest.version || entry.version !== manifest.version) {
    throw new Error('marketplace.json 与 plugin.json 版本不一致');
  }
  if (entry.name !== manifest.name) throw new Error('marketplace.json 插件名与 plugin.json 不一致');
  return { files, market, manifest };
}

export function validateRepository(repoRoot = REPO_ROOT, { privateRules = [] } = {}) {
  const scanned = scanDirectory(repoRoot, { privateRules, useGitLsFiles: true });
  const { manifest, market } = validateMarketplaceDir(repoRoot, { privateRules });
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  if (rootPkg.version !== manifest.version) throw new Error('根 package.json 与 plugin.json 版本不一致');

  const pyCfg = readFileSync(join(repoRoot, 'plugins/mtg-card-viewer/engine/card_vault/config.py'), 'utf8');
  const pyVer = /PLUGIN_VERSION_FALLBACK\s*=\s*"([^"]+)"/.exec(pyCfg)?.[1];
  if (pyVer !== manifest.version) throw new Error(`config.py 回退版本 (${pyVer}) 与 plugin.json (${manifest.version}) 不一致`);

  const jsVersion = readFileSync(join(repoRoot, 'plugins/mtg-card-viewer/core/version.mjs'), 'utf8');
  const jsFallback = /^\s*return\s+(['"])(\d+\.\d+\.\d+)\1\s*;/m.exec(jsVersion)?.[2];
  if (jsFallback !== manifest.version) throw new Error(`version.mjs 回退版本 (${jsFallback}) 与 plugin.json (${manifest.version}) 不一致`);

  const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
  const clVer = /^## \[([^\]]+)\]/m.exec(changelog)?.[1];
  if (clVer !== manifest.version) throw new Error(`CHANGELOG.md 最新版本 (${clVer}) 与 plugin.json (${manifest.version}) 不一致`);

  return { scanned, version: manifest.version, marketplace: market.name };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  let extraPath = '';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--extra-blocklist') extraPath = args[++i] || '';
  }
  const privateRules = loadExtraBlocklist(extraPath);
  const result = validateRepository(REPO_ROOT, { privateRules });
  console.log(`校验通过：扫描 ${result.scanned} 个仓库文件，版本 ${result.version}，市场 ${result.marketplace}，0 违规`);
}
