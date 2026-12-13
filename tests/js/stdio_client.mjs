import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

export function openClient(t, {env = {}, cwd, entry = new URL('../../plugins/mtg-card-viewer/server/mcp_server.mjs',import.meta.url), roots, preload = '', expectedExit = 0} = {}) {
  const opts = { ...process.env, WORKBUDDY_WORKSPACE_DIR:'', MTG_WORKBUDDY_REPO_DIR:'', ...env };
  const offline = "globalThis.fetch = async () => { throw Error('外部网络已在测试中禁用'); };";
  const proc = spawn(process.execPath,['--import','data:text/javascript,' + encodeURIComponent(offline + "\n" + preload),fileURLToPath(entry)],{cwd,env:opts,stdio:'pipe'});
  let serial = 0, stderr = '';
  const pending = new Map(), noise = [];
  const exit = once(proc,'exit');
  proc.stderr.on('data', chunk => { stderr += chunk; });
  const send = msg => proc.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
  createInterface({input:proc.stdout}).on('line',line=>{
    let msg;
    try { msg = JSON.parse(line); } catch { noise.push(line); return; }
    if (msg.jsonrpc !== '2.0') { noise.push(line); return; }
    if (msg.method === 'roots/list') {
      const list = typeof roots === 'function' ? roots(msg.id) : roots || [];
      if (list === undefined) return; // 测试自行控制响应时机
      return send({id:msg.id,result:{roots:list}});
    }
    const cb = pending.get(msg.id);
    if (cb) { pending.delete(msg.id); cb(msg); } else noise.push(line);
  });
  function rpc(method,params={}) {
    const id = ++serial;
    return new Promise((resolve,reject)=>{
      const timeout = setTimeout(()=>reject(Error('超时 '+method+' '+stderr)),8000);
      pending.set(id,msg=>{clearTimeout(timeout);resolve(msg)});
      send({id,method,params});
    });
  }
  t.after(async()=>{
    proc.stdin.end();
    const kill = setTimeout(()=>proc.kill(),4000);
    try { const [code] = await exit; assert.equal(code,expectedExit,stderr); assert.deepEqual(noise,[]); }
    finally { clearTimeout(kill); }
  });
  return { rpc,send,proc,exit,init:async(version='2024-11-05')=>{
    const response = await rpc('initialize',{protocolVersion:version,capabilities:roots ? {roots:{}} : {},clientInfo:{name:'offline-test',version:'1'}});
    send({method:'notifications/initialized'});
    return response.result;
  }, call:async(name,args={})=>{
    const response = await rpc('tools/call',{name,arguments:args});
    assert.ok(response.result && !response.result.isError,JSON.stringify(response));
    return JSON.parse(response.result.content[0].text);
  }};
}

