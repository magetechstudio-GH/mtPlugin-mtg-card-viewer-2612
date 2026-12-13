import { createInterface } from 'node:readline';

export class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// MCP stdio uses one UTF-8 JSON-RPC message per line in both supported versions.
export function connectStdio(dispatch, onClose) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Map(), active = new Map();
  let serial = 0, closedByCaller = false;
  const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const fail = (id, code, message) => send({ id, error: { code, message } });
  const request = (method, params) => new Promise((resolve, reject) => {
    if (lines.closed) return reject(new Error('服务正在关闭'));
    const id = 'server-' + ++serial;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('客户端未响应 ' + method)); }, 3000);
    const respond = msg => {
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
    };
    pending.set(id, { respond, timer });
    send({ id, method, params });
  });
  lines.on('line', async line => {
    let msg;
    try { msg = JSON.parse(line); }
    catch { fail(null, -32700, 'Parse error'); return; }
    if (msg?.jsonrpc !== '2.0' || !msg || Array.isArray(msg)) return fail(null, -32600, 'Invalid Request');
    if (!('method' in msg) && pending.has(msg.id)) {
      const { respond, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      respond(msg);
      return;
    }
    if (typeof msg.method !== 'string' || ('id' in msg && !['number','string'].includes(typeof msg.id))) {
      return fail(null, -32600, 'Invalid Request');
    }
    if (msg.method === 'notifications/cancelled' && !('id' in msg)) {
      active.get(msg.params?.requestId)?.abort();
      return;
    }
    const notification = !('id' in msg);
    const controller = new AbortController();
    if (!notification) active.set(msg.id, controller);
    try {
      if ('params' in msg && (!msg.params || typeof msg.params !== 'object' || Array.isArray(msg.params))) {
        throw new RpcError(-32602, 'Invalid params');
      }
      const result = await dispatch(msg.method, msg.params || {}, { request, signal: controller.signal, notification });
      if (!notification && !controller.signal.aborted) send({ id: msg.id, result });
    } catch (error) {
      if (!notification && !controller.signal.aborted) fail(msg.id, Number.isInteger(error.code) ? error.code : -32603, error.message);
    } finally { active.delete(msg.id); }
  });
  function cancelAll(message) {
    for (const controller of active.values()) controller.abort();
    active.clear();
    for (const { respond, timer } of pending.values()) {
      clearTimeout(timer);
      respond({ error: { message } });
    }
    pending.clear();
  }
  function close() {
    if (closedByCaller) return;
    closedByCaller = true;
    cancelAll('服务正在关闭');
    lines.close();
    process.stdin.pause();
    process.stdin.unref?.();
  }
  lines.on('close', () => {
    cancelAll('客户端已关闭');
    if (!closedByCaller) onClose();
  });
  return { close, request };
}

