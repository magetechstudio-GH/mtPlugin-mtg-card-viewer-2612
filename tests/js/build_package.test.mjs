import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openClient } from './stdio_client.mjs';
import { detectPython } from '../../plugins/mtg-card-viewer/core/vault_client.mjs';
import { loadExtraBlocklist, scanDirectory, validateRepository } from '../../scripts/validate.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const pluginName = 'mtg-card-viewer';
const marketName = 'magetechstudio-mtg-plugins';
const src = join(root, 'plugins', pluginName);
const buildScript = join(root, 'scripts/build.mjs');
const installScript = join(root, 'scripts/install_local.mjs');

function walk(dir) {
  return readdirSync(dir).flatMap(n => {
    const file = join(dir, n);
    return lstatSync(file).isDirectory() ? walk(file) : [file];
  });
}

test('仓库与门禁脚本自身通过全量脱敏校验，零依赖且无硬编码敏感词', () => {
  for (const path of walk(join(src, 'core')).filter(n => /\.m?js$/.test(n))) {
    assert.doesNotMatch(readFileSync(path, 'utf8'), /process\s*\.\s*stdout\b|import\.meta\.main\b/);
  }
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
  assert.equal(pkg.scripts?.test, undefined);
  const res = validateRepository(root);
  assert.equal(res.version, '1.9.1');
  assert.equal(res.marketplace, marketName);
});

test('构建确定性市场 zip、校验 Unix 权限、独立目录启动 MCP 服务', async t => {
  execFileSync(process.execPath, [buildScript], { cwd: tmpdir() });
  const distPlugin = join(root, 'dist', pluginName);
  const distMarket = join(root, 'dist', 'marketplace');
  const manifest = JSON.parse(readFileSync(join(distPlugin, '.codebuddy-plugin/plugin.json'), 'utf8'));
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(manifest.name, basename(distPlugin));
  assert.equal(manifest.version, '1.9.1');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.author?.name, 'MageTech Studio');

  const market = JSON.parse(readFileSync(join(distMarket, '.codebuddy-plugin/marketplace.json'), 'utf8'));
  assert.equal(market.name, marketName);
  assert.equal(market.version, manifest.version);
  assert.equal(market.plugins[0].source, './plugins/mtg-card-viewer');

  const zipPath = join(root, 'dist', `${pluginName}-marketplace-v${manifest.version}.zip`);
  assert.ok(lstatSync(zipPath).isFile());
  assert.ok(lstatSync(join(root, 'dist', 'SHA256SUMS.txt')).isFile());

  const extension = manifest.extensions['ai.workbuddy'];
  assert.equal(extension.schemaVersion, '1.0.0');
  assert.deepEqual(extension.connectors.map(c => [c.id, c.name, c.provider, c.auth]), [
    ['mtg-card-viewer.mtg-card-viewer', 'mtg-card-viewer', 'mtg-card-viewer-local', undefined],
  ]);

  const mcp = JSON.parse(readFileSync(join(distPlugin, 'mcp.json'), 'utf8'));
  const service = mcp.mcpServers[extension.connectors[0].name];
  assert.deepEqual(mcp, {
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: {
      'mtg-card-viewer': {
        type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server/mcp_server.mjs'],
        env: { WORKBUDDY_MTG_CACHE_DIR: '${PLUGIN_DATA}/cache' }, cwd: '${PLUGIN_ROOT}',
      },
    },
  });

  for (const file of ['LICENSE', 'README.md', 'ai.workbuddy/assets/icon.svg', 'core/tag_utils.mjs', 'core/public/tag_utils.js', 'core/public/viewer_singleton.js', 'core/public/viewer_fullscreen.js']) {
    assert.ok(lstatSync(join(distPlugin, file)).isFile(), file);
  }
  for (const obsolete of ['server/manual_viewer.mjs', 'commands', '.mcp.json', 'tests', 'core/' + 'UPSTREAM' + '.md', 'engine/' + 'UPSTREAM' + '.md', 'engine/DESIGN.md']) {
    assert.ok(!existsSync(join(distPlugin, obsolete)), obsolete);
  }

  for (const page of ['index', 'decks', 'binders']) {
    const html = readFileSync(join(distPlugin, 'core/public', page + '.html'), 'utf8');
    assert.match(html, /id="panel-fullscreen" hidden>大屏展开<\/button>/);
    assert.ok(html.includes('src="/viewer_fullscreen.js"'));
    assert.doesNotMatch(html, /viewer-browser-url|id="(?:open-wide|copy-wide|wide-url-fallback)"/);
  }

  for (const [skill, triggers] of [
    ['mtg-project-vault', ['/mtg-setup', '/mtg-init', '/mtg-deck-import', '/mtg-vault']],
    ['mtg-card-viewer', ['/mtg-card', '套牌构筑', '换牌对比', '组合技', '卡牌分析']],
  ]) {
    const content = readFileSync(join(distPlugin, 'skills', skill, 'SKILL.md'), 'utf8');
    const [, header, body] = content.split(/^---$/m);
    assert.ok(header.split('\n').includes('name: ' + skill));
    const description = header.split('\n').find(line => line.startsWith('description: '));
    assert.match(body, /确认工作区/);
    assert.match(body, /`mtg_vault_status`.*`workspace_dir`/);
    assert.match(body, /用户明确确认后.*`init`/);
    assert.match(body, /牌名默认带查牌链接/);
    assert.match(body, /回复前必须调用 `mtg_open_viewer`.*全部单卡英文名.*`cards`.*`card`/);
    assert.ok(body.includes('[中文名 (English Name)](<card_url>)'));
    assert.ok(!body.includes('](<panel_url>)'), skill);
    assert.match(body, /`card_links` 中该牌对应的 `url`（按 `en_name` 或 `zh_name` 匹配）/, skill);
    assert.ok(body.includes('禁止手工拼接或自行 URL 编码'), skill);
    assert.match(body, /逐字复制工具返回的 `card_links\[\]\.url`/, skill);
    assert.match(body, /先调用 `mtg_record_mentions` 补登记.*不得退回.*`panel_url`/, skill);
    assert.ok(!body.includes('direct_url'), skill);
    assert.ok(!body.includes('或重新调用 `mtg_open_viewer`'), skill);
    for (const trigger of triggers) {
      assert.ok(description.includes(trigger), trigger);
      if (trigger.startsWith('/')) assert.ok(body.includes(trigger), trigger);
    }
  }

  const tmp = mkdtempSync(join(tmpdir(), 'wb-installed-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const installed = join(tmp, 'installed plugin');
  const repo = join(tmp, 'project');
  cpSync(distPlugin, installed, { recursive: true });
  mkdirSync(repo);
  const python = await detectPython();
  const entry = join(installed, 'engine/mtg_cards.py');
  const initOut = execFileSync(python.cmd, [...python.prefixArgs, entry, '--repo-dir', repo, 'init', '--agent', 'test-agent', '--reason', '测试分发件', '--json'], { cwd: installed, encoding: 'utf8' });
  assert.equal(JSON.parse(initOut).ok, true);

  const data = join(tmp, 'plugin data');
  const expand = value => value.replace('${PLUGIN_ROOT}', installed).replace('${PLUGIN_DATA}', data);
  const client = openClient(t, {
    cwd: expand(service.cwd), entry: pathToFileURL(expand(service.args[0])),
    env: { WORKBUDDY_MTG_CACHE_DIR: expand(service.env.WORKBUDDY_MTG_CACHE_DIR) },
    roots: [{ uri: pathToFileURL(repo).href }],
  });
  assert.equal((await client.init()).serverInfo.version, manifest.version);
  const status = await client.call('mtg_vault_status');
  assert.equal(status.vault_initialized, true);
  assert.ok(status.write_command_prefix.includes(realpathSync(entry)));
});

test('脱敏门禁拦截路径、密钥、旧协议、URL 编码与私有屏蔽词（且不回显私有词原文）', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'wb-scan-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const synthetic = [
    ['.e' + 'nv', ''],
    ['.e' + 'nv.local', ''],
    ['.e' + 'nvrc', ''],
    ['leak.py' + 'c', 'bin'],
    ['a.txt', '/' + 'Users/' + 'alice'],
    ['b.txt', '%2F' + 'Users%2F' + 'alice'],
    ['c.txt', 'C:\\' + 'Users\\Alice'],
    ['d.txt', '/' + 'home/alice/work'],
    ['e.txt', 'sidecar:' + '//mtg-card-viewer/card_viewer/'],
    ['f.txt', 'sk-' + '1234567890abcdefghij1234'],
    ['g.txt', 'AI' + 'za' + '12345678901234567890123456789012345'],
    ['h.txt', '-----BEGIN ' + 'PRIVATE KEY-----'],
  ];
  for (const [name, text] of synthetic) {
    const dir = mkdtempSync(join(tmp, 'case-'));
    writeFileSync(join(dir, name), text);
    assert.throws(() => scanDirectory(dir), /门禁|禁止/, name);
  }

  // Allowed Linux placeholder & harmless words containing "sk-"
  const cleanDir = mkdtempSync(join(tmp, 'clean-'));
  writeFileSync(join(cleanDir, 'ok.md'), 'Run task-runner on disk-cache with mask-image under /home/<user>/proj\n');
  assert.equal(scanDirectory(cleanDir), 1);

  // Private blocklist must never leak matched text or regex in error message
  const privList = join(tmp, 'priv.txt');
  const secretToken = 'INTERNAL_' + 'MARKER_991';
  writeFileSync(privList, secretToken + '\n');
  const privDir = mkdtempSync(join(tmp, 'priv-'));
  writeFileSync(join(privDir, 'note.txt'), 'hello ' + secretToken + '\n');
  assert.throws(
    () => scanDirectory(privDir, { privateRules: loadExtraBlocklist(privList) }),
    err => /private-rule #1/.test(err.message) && !err.message.includes(secretToken),
  );
});

test('install_local 仅注册单一市场，不污染全局 mcp/skills，且拦截 zip 订阅冲突', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'wb-install-test-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const wb = join(tmp, 'wb-config');
  const install = (...args) => execFileSync(process.execPath, [installScript, '--workbuddy-dir', wb, '--validator', '', ...args], { encoding: 'utf8' });
  mkdirSync(wb);
  const settingsPath = join(wb, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', enabledPlugins: { other: false } }));

  install();
  const targetMarket = join(wb, 'plugins/marketplaces', marketName);
  assert.ok(existsSync(join(targetMarket, '.codebuddy-plugin/marketplace.json')));
  assert.ok(existsSync(join(targetMarket, 'plugins', pluginName, '.codebuddy-plugin/plugin.json')));
  assert.equal(existsSync(join(wb, 'mcp.json')), false);
  assert.equal(existsSync(join(wb, 'skills')), false);

  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  assert.equal(settings.enabledPlugins[`${pluginName}@${marketName}`], true);
  assert.deepEqual(settings.extraKnownMarketplaces[marketName], {
    source: { source: 'directory', path: targetMarket },
  });

  // Conflict guard when already subscribed via zip
  writeFileSync(join(wb, 'plugins/known_marketplaces.json'), JSON.stringify({
    [marketName]: { type: 'zip', source: { source: 'zip', url: 'https://example.test/marketplace.zip' } },
  }));
  assert.notEqual(spawnSync(process.execPath, [installScript, '--workbuddy-dir', wb, '--validator', '']).status, 0);
  install('--force');

  // Symlink guard on settings.json
  const outside = join(tmp, 'outside.json');
  writeFileSync(outside, '{}');
  rmSync(settingsPath);
  symlinkSync(outside, settingsPath);
  assert.notEqual(spawnSync(process.execPath, [installScript, '--workbuddy-dir', wb, '--validator', '', '--force']).status, 0);
  assert.equal(readFileSync(outside, 'utf8'), '{}');
});

test('首次 install_local 写入 settings.json 失败时撤回半安装市场目录', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'wb-install-fail-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const wb = join(tmp, 'wb');
  mkdirSync(wb);
  writeFileSync(join(wb, 'settings.json'), '{bad-json');
  const res = spawnSync(process.execPath, [installScript, '--workbuddy-dir', wb, '--validator', '']);
  assert.notEqual(res.status, 0);
  assert.equal(existsSync(join(wb, 'plugins/marketplaces', marketName)), false);
});
