import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { preferredPort, startHttp } from './http_server.mjs';
import { createViewerSession } from './viewer_session.mjs';

const usage = 'node server/manual_viewer.mjs --repo-dir "项目绝对路径" [--port 47001] [--read-only] [--allow-translate]';
const shutdownController = new AbortController();
let stopping = false, exitCode = 0;
let http, vault, serverClosed;

async function shutdown() {
  http.server.close();
  await Promise.allSettled([http.server.whenWritesDrained(), vault.whenWritesDrained()]);
  // 只给剩余连接设退出期限，不限制已经开始的写入。
  setTimeout(() => process.exit(exitCode), 1000).unref();
  await serverClosed;
  process.exit(exitCode);
}

function stop(sig) {
  if (stopping) return console.error('正在等待当前牌册写入完成，请稍候…');
  stopping = true;
  exitCode = sig === 'SIGINT' ? 130 : 143;
  shutdownController.abort();
  if (!http) process.exit(exitCode);
  void shutdown();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

async function main() {
  const { values } = parseArgs({ options: {
    'repo-dir': { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean' },
    'read-only': { type: 'boolean', default: false }, 'allow-translate': { type: 'boolean', default: false },
  } });
  if (values.help) return console.log(usage);
  const path = values['repo-dir'];
  if (!path || !isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('请用 --repo-dir 指定已确认的项目绝对目录。');
  }
  const session = createViewerSession(realpathSync(path), {
    allowCatalogFallback: true,
    translationEnv: values['allow-translate'] ? undefined : { MTG_TRANSLATE_DISABLED: '1' },
    binderAgent: 'manual-binders-ui', binderReason: '独立面板保存修改',
    deckAgent: 'manual-decks-ui', deckReason: '独立面板修改套牌',
  });
  const { projectId, api, token } = session;
  vault = session.vault;
  // Reserve a different range from MCP's preferred ports (48000–48999).
  const port = values.port === undefined ? preferredPort(projectId) - 1000 : Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || (port >= 48000 && port <= 48999)) {
    throw new Error('请选择 1024–65535 之间的端口，避开对话服务的 48000–48999。');
  }
  let summary = '未初始化';
  try {
    if (vault.checkInitialized()) {
      const status = await vault.status();
      summary = status.vault_error ? '读取失败' : status.migration_required ? '需要迁移' : '已就绪';
    }
  } catch {
    summary = '读取失败';
  }
  if (stopping) process.exit(exitCode);
  const readOnly = Boolean(values['read-only']);
  try {
    http = await startHttp({ projectId, api, token, manualPort: port, readOnly,
      signal: shutdownController.signal, onDrainWrites: () => vault.whenWritesDrained() });
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error('端口 ' + port + ' 已占用。请检查已启动的面板或用 --port 指定其他端口。');
    throw error;
  }
  serverClosed = new Promise(resolve => http.server.once('close', resolve));
  if (stopping) return shutdown();
  const link = path => http.baseUrl + path + '?project=' + projectId;
  console.log([
    (readOnly ? '独立面板 · 只读' : '独立面板') + '（保持终端运行，按 Ctrl+C 停止）',
    '项目牌册：' + summary,
    '单卡 ' + link('/'), '套牌 ' + link('/decks'), '牌册 ' + link('/binders'),
  ].join('\n'));
}

main().catch(error => {
  if (stopping || error?.name === 'AbortError') process.exit(exitCode || 130);
  console.error(error.message + '\n' + usage);
  process.exitCode = 1;
});
