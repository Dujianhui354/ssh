'use strict';

/**
 * 联动竞态回归：远端 SFTP 明显比本地慢时（模拟公网 ~700ms），
 * 用户在首屏 sftp:init 还没返回时就开始 cd，
 * 面板必须停在他 cd 的目录，不能被晚到的 init 结果刷回家目录。
 *
 *   MOCK_SFTP_LATENCY=700 APP_URL=http://127.0.0.1:7789 node test/ui-sync-race.js
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

process.env.MOCK_SFTP_LATENCY = process.env.MOCK_SFTP_LATENCY || '700';
const { startMock } = require('./mock-ssh');

const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.APP_URL || 'http://127.0.0.1:7788';
const OUT_DIR = path.join(__dirname, '..', '.tmp');
const PROFILE = path.join(OUT_DIR, 'chrome-profile-race');
const PORT = 9336;
const TEST_PASSWORD = process.env.VAULT_PASSWORD || 'test1234';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  await startMock(2222);
  console.log('mock ssh :2222，SFTP 延迟', process.env.MOCK_SFTP_LATENCY + 'ms');

  // 准备测试主机
  let hosts = await (await fetch(BASE + '/api/hosts')).json();
  let host = hosts.find((h) => h.host === '127.0.0.1' && Number(h.port) === 2222);
  if (!host) {
    host = await (await fetch(BASE + '/api/hosts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'mock-test', group: '本地测试', host: '127.0.0.1', port: 2222,
        username: 'tester', authType: 'password', password: 'secret',
      }),
    })).json();
  }
  if (!host || !host.id) throw new Error('无法准备测试主机');

  fs.mkdirSync(PROFILE, { recursive: true });
  const chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
    '--no-default-browser-check', `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${PROFILE}`, '--window-size=1360,820', 'about:blank'], { stdio: 'ignore' });

  let version = null;
  for (let i = 0; i < 60; i++) {
    try { version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json(); break; }
    catch (_) { await sleep(250); }
  }
  if (!version) throw new Error('Chrome 未就绪');

  const ws = new WebSocket(version.webSocketDebuggerUrl, { maxPayload: 1 << 27 });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  let seq = 0;
  const pending = new Map();
  ws.on('message', (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  });
  const cdp = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    const p = { id, method, params };
    if (sessionId) p.sessionId = sessionId;
    ws.send(JSON.stringify(p));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('CDP 超时 ' + method)); } }, 25000);
  });

  const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  await cdp('Page.enable', {}, sessionId);
  await cdp('Runtime.enable', {}, sessionId);
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: 'window.__errs=[];window.addEventListener("error",e=>window.__errs.push(e.message));',
  }, sessionId);
  await cdp('Page.navigate', { url: BASE + '/' }, sessionId);
  await sleep(1800);

  const ev = async (expr) => {
    const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expr, label, timeout = 30000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await ev(expr)) return true;
      await sleep(150);
    }
    throw new Error('等待超时: ' + label);
  };

  // 若在锁屏就解锁
  if (await ev(`(() => { const el = document.getElementById('lock-screen'); return el && !el.hidden; })()`)) {
    await ev(`(() => { document.getElementById('lock-password').value=${JSON.stringify(TEST_PASSWORD)}; document.getElementById('lock-form').requestSubmit(); return true; })()`);
  }

  await waitFor(`(() => !document.getElementById('app').hidden && document.querySelector('.host-item'))()`, '主界面');
  await ev(`(() => { const el = [...document.querySelectorAll('.host-item')].find(e => e.innerText.includes(${JSON.stringify(host.name)})); el && el.click(); return true; })()`);

  // 关键：shell 一就绪立刻 cd，赶在 sftp:init 返回之前
  await waitFor(`(() => { const t = document.querySelector('.pane.active .xterm-rows'); return t && t.innerText.includes('mock shell ready'); })()`, 'shell 就绪');
  console.log('  shell 就绪，立即输入 cd（此时 init 仍在路上）');

  await ev(`(() => { const ta = document.querySelector('.pane.active .xterm-helper-textarea'); if (ta) ta.focus(); return true; })()`);
  await cdp('Input.insertText', { text: 'cd /home/tester/sub' }, sessionId);
  await sleep(80);
  for (const type of ['rawKeyDown', 'char', 'keyUp']) {
    const params = { windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter' };
    if (type === 'char') params.text = '\r';
    await cdp('Input.dispatchKeyEvent', { type, ...params }, sessionId);
  }

  const read = () => ev(`(() => {
    const pane = document.querySelector('.pane.active');
    const c = pane.querySelector('.sftp-crumbs');
    return {
      crumb: c ? c.innerText.replace(/\\s+/g, '') : null,
      rows: pane.querySelectorAll('.sftp-row').length,
      cwd: state.tabs[0] && state.tabs[0].cwd,
      panelCwd: state.tabs[0] && state.tabs[0].sftp && state.tabs[0].sftp.cwd,
    };
  })()`);

  console.log('  途中:', JSON.stringify(await read()));
  await sleep(4000);
  const final = await read();
  console.log('  最终:', JSON.stringify(final));

  const shot = await cdp('Page.captureScreenshot', { format: 'png' }, sessionId);
  fs.writeFileSync(path.join(OUT_DIR, 'ui-race.png'), Buffer.from(shot.data, 'base64'));

  const errors = await ev('window.__errs || []');
  const ok = String(final.crumb || '').endsWith('/home/tester/sub')
    && final.rows === 1
    && final.cwd === '/home/tester/sub'
    && final.panelCwd === '/home/tester/sub'
    && errors.length === 0;

  console.log(ok ? 'PASS: 晚到的 init 没有抢走面板' : 'FAIL: 面板被刷回 ' + final.crumb);
  console.log('  页面异常:', JSON.stringify(errors));

  ws.close();
  chrome.kill();
  setTimeout(() => process.exit(ok ? 0 : 2), 200);
}

main().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
