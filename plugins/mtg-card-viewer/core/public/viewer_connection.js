'use strict';

// All three pages use the project in their link, including for reconnect probes.
window.createViewerConnection = function ({
  project, host, meta, manual, preserveDraft, inactive, stop, recover, onEvent, onStreamState, eventQuery, keepAliveWhenHidden,
}) {
  const businessConflictPaths = new Set(['/api/binders/apply', '/api/decks/apply']);
  const businessConflictResponses = new WeakSet();
  const usesCustomTransport = Boolean(host.symbolFetch || host.imageFetch || host.fetch);
  const offlineNotice = document.getElementById('server-offline');
  let serverOffline = false, conflict = false;
  let streamController, reconnectTimer, streamConnected = false, initial = true;
  const conflictMessage = manual ? '此地址现在属于另一项目，请核对终端显示的面板链接。' : '该链接属于另一项目，请在当前对话重新打开';
  if (manual) {
    offlineNotice.textContent = '独立面板服务已断开。' + (preserveDraft ? '未保存草稿已保留。' : '') + '请在终端用原命令重新启动，本页会自动重连。';
    document.getElementById('conflict').textContent = conflictMessage;
  }
  function resetOffline() {
    serverOffline = false;
    offlineNotice.hidden = true;
  }
  function showConflict() {
    conflict = true;
    resetOffline();
    document.getElementById('conflict').hidden = false;
    stopStream();
    stop();
  }
  function markOffline(signal) {
    if (host.skipSse || signal?.aborted || conflict || inactive()) return;
    if (!serverOffline) {
      serverOffline = true;
      offlineNotice.hidden = false;
      if (streamController?.signal !== signal) streamController?.abort();
    }
  }
  function networkFailure(error, signal) {
    if (signal?.aborted || error?.name === 'AbortError') throw error;
    markOffline(signal);
    throw Object.assign(new Error('无法连接本地查牌服务'), { networkOffline: true });
  }
  async function request(path, query, body, signal, { keepalive } = {}) {
    if (conflict) throw new Error(conflictMessage);
    const token = meta('viewer-token');
    const transport = (path === '/api/image' && host.imageFetch) || host.fetch || fetch;
    const url = path + '?' + new URLSearchParams({ ...query, ...(project && { project }) });
    const options = { signal, keepalive, method: body ? 'POST' : 'GET',
      headers: { ...(token && { 'X-Viewer-Token': token }), ...(body && { 'Content-Type': 'application/json' }) },
      body: body ? JSON.stringify(body) : undefined };
    let response;
    try { response = await transport(url, options); }
    catch (error) { networkFailure(error, signal); }
    if (!signal?.aborted && response.status === 409) {
      if (businessConflictPaths.has(path)) businessConflictResponses.add(response);
      else showConflict();
    }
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
    let data;
    try { data = await response.json(); }
    catch (error) {
      if (error?.name === 'TypeError') networkFailure(error, signal);
      throw error;
    }
    if (businessConflictResponses.has(response) && !signal?.aborted && !data?.error_code) showConflict();
    return data;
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
    await recover();
    return true;
  }

  const keepStream = () => !document.hidden || Boolean(keepAliveWhenHidden?.());
  const canStream = () => !host.skipSse && !conflict && !inactive() && keepStream();
  function setStreamConnected(value) {
    if (streamConnected === value) return;
    streamConnected = value;
    onStreamState?.(value);
  }
  function stopStream() {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    const controller = streamController;
    streamController = undefined;
    controller?.abort();
    setStreamConnected(false);
  }
  async function subscribe(retry = false) {
    if (!canStream() || streamController || reconnectTimer !== undefined) return;
    const controller = streamController = new AbortController();
    const { signal } = controller;
    try {
      // Verify the project on retry so REST can recover while the new stream is pending.
      if (retry && serverOffline && !await connected(signal)) return;
      if (signal.aborted || !canStream()) return;
      const query = eventQuery?.({ initial });
      initial = false;
      const response = await request('/api/events', query, null, signal);
      if (!response.ok || signal.aborted || !canStream()) return;
      if (serverOffline && !await connected(signal)) return;
      if (signal.aborted || !canStream()) return;
      const reader = response.body.getReader(), decoder = new TextDecoder();
      signal.addEventListener('abort', () => { void reader.cancel().catch(() => {}); }, { once: true });
      setStreamConnected(true);
      let buffer = '';
      readEvents: while (!signal.aborted) {
        const { value, done } = await read(reader, signal);
        if (done || signal.aborted) break;
        buffer += decoder.decode(value, { stream: true });
        let end;
        while (!signal.aborted && (end = buffer.indexOf('\n\n')) >= 0) {
          const lines = buffer.slice(0, end).split('\n');
          buffer = buffer.slice(end + 2);
          const event = lines.find(line => line.startsWith('event:'));
          const data = lines.find(line => line.startsWith('data:'));
          if (event && data) {
            onEvent(event.slice(6).trim(), JSON.parse(data.slice(5)));
            if (signal.aborted || !canStream()) break readEvents;
          }
        }
      }
    } catch { /* Retry while the page is active. */ }
    finally {
      controller.abort();
      if (streamController === controller) {
        streamController = undefined;
        if (canStream()) reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          void subscribe(true);
        }, 1500);
        setStreamConnected(false);
      }
    }
  }
  async function reportPageState(state, options) {
    try {
      const response = await request('/api/viewer-page', {}, state, undefined, options);
      if (!state.release && response.status === 403 &&
          (await response.json())?.error_code === 'VIEWER_TOKEN_INVALID' && canStream()) {
        stopStream();
        void subscribe();
      }
    } catch { /* Reconnection registers the current state, and a closed stream releases the page. */ }
  }
  function updateStreamVisibility() {
    if (!keepStream()) stopStream();
    else void subscribe();
  }

  return { request, requestSymbol, readJson, subscribe, stopStream, reportPageState, updateStreamVisibility, showConflict,
    get streamConnected() { return streamConnected; },
    get usesCustomTransport() { return usesCustomTransport; },
    get offline() { return serverOffline; }, get conflict() { return conflict; } };
};
