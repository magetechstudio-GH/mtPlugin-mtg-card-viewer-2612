'use strict';

// All three pages use the project in their link, including for reconnect probes.
window.createViewerConnection = function ({ project, host, meta, inactive, interruptStream, stop, recover }) {
  const usesCustomTransport = Boolean(host.symbolFetch || host.imageFetch || host.fetch);
  const offlineNotice = document.getElementById('server-offline');
  let serverOffline = false, conflict = false;
  const conflictMessage = '该链接属于另一项目，请在当前对话重新打开';
  function resetOffline() {
    serverOffline = false;
    offlineNotice.hidden = true;
  }
  function showConflict() {
    conflict = true;
    resetOffline();
    document.getElementById('conflict').hidden = false;
    stop();
  }
  function markOffline(signal) {
    if (host.skipSse || signal?.aborted || conflict || inactive()) return;
    if (!serverOffline) {
      serverOffline = true;
      offlineNotice.hidden = false;
      interruptStream();
    }
  }
  function networkFailure(error, signal) {
    if (signal?.aborted || error?.name === 'AbortError') throw error;
    markOffline(signal);
    throw Object.assign(new Error('无法连接本地查牌服务'), { networkOffline: true });
  }
  async function request(path, query, body, signal) {
    if (conflict) throw new Error(conflictMessage);
    const token = meta('viewer-token');
    const transport = (path === '/api/image' && host.imageFetch) || host.fetch || fetch;
    const url = path + '?' + new URLSearchParams({ ...query, ...(project && { project }) });
    const options = { signal, method: body ? 'POST' : 'GET',
      headers: { ...(token && { 'X-Viewer-Token': token }), ...(body && { 'Content-Type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined };
    let response;
    try { response = await transport(url, options); }
    catch (error) { networkFailure(error, signal); }
    if (!signal?.aborted && response.status === 409 && path !== '/api/binders/apply') showConflict();
    return response;
  }
  async function requestSymbol(code, { signal, refresh = false, retry = 0 } = {}) {
    if (conflict) return null;
    const token = meta('viewer-token');
    const transport = host.symbolFetch || host.imageFetch || host.fetch || fetch;
    const url = '/api/symbol?' + new URLSearchParams({ code, ...(refresh && { refresh: '1' }),
      ...(retry && { _r: String(retry) }), ...(project && { project }) });
    const options = { signal, method: 'GET', headers: { ...(token && { 'X-Viewer-Token': token }) } };
    let response;
    try { response = await transport(url, options); }
    catch { return null; }
    if (!signal?.aborted && response?.status === 409) {
      showConflict();
      return null;
    }
    return response?.ok ? response : null;
  }

  async function read(reader, signal) {
    let part;
    try { part = await reader.read(); }
    catch (error) { networkFailure(error, signal); }
    if (part.done) markOffline(signal);
    return part;
  }
  async function readJson(response, signal) {
    try { return await response.json(); }
    catch (error) {
      if (error?.name === 'TypeError') networkFailure(error, signal);
      throw error;
    }
  }
  async function connected(signal) {
    if (signal.aborted || conflict || inactive()) return false;
    if (!serverOffline) return true;
    const response = await request('/api/health', {}, null, signal);
    let data;
    try { data = await response.json(); } catch { return false; }
    if (signal.aborted || conflict || inactive()) return false;
    if (project) {
      if (typeof data?.project_id !== 'string' || !data.project_id.length) return false;
      if (data.project_id !== project) { showConflict(); return false; }
    }
    if (!response.ok || data?.ok !== true) return false;
    resetOffline();
    recover();
    return true;
  }
  return { request, requestSymbol, read, readJson, connected, showConflict,
    get usesCustomTransport() { return usesCustomTransport; },
    get offline() { return serverOffline; }, get conflict() { return conflict; } };
};
