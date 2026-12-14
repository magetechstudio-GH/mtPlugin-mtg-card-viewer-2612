import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { preferredPort, startHttp } from './http_server.mjs';
import { createViewerSession } from './viewer_session.mjs';

const usage = 'node server/manual_viewer.mjs --repo-dir "项目绝对路径" [--port 47001]';

async function main() {
  const { values } = parseArgs({ options: {
    'repo-dir': { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const path = values['repo-dir'];
  if (!path || !isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('请用 --repo-dir 指定已确认的项目绝对目录。');
  }
  const { projectId, api, token } = createViewerSession(realpathSync(path), {
    translationEnv: { MTG_TRANSLATE_DISABLED: '1' },
  });
  // Reserve a different range from MCP's preferred ports (48000–48999).
  const port = values.port === undefined ? preferredPort(projectId) - 1000 : Number(values.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || (port >= 48000 && port <= 48999)) {
    throw new Error('请选择 1024–65535 之间的端口，避开对话服务的 48000–48999。');
  }
  let http;
  try {
    http = await startHttp({ projectId, api, token, manualPort: port });
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error('端口 ' + port + ' 已占用。请检查已启动的面板或用 --port 指定其他端口。');
    throw error;
  }
  const stop = () => http.server.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  console.log('独立只读查牌（保持终端运行，按 Ctrl+C 停止）\n' + http.baseUrl + '/?project=' + projectId);
}

main().catch(error => {
  console.error(error.message + '\n' + usage);
  process.exitCode = 1;
});
