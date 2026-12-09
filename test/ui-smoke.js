'use strict';

/**
 * UI 冒烟测试：驱动系统 Chrome（CDP，无需额外依赖）走一遍
 * 解锁 → 连接主机 → 终端渲染 → 切换文件面板，并逐步截图。
 * 前置：node server/index.js 已在 7788 运行，data 里存在指向 127.0.0.1:2222 的主机。
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { startMock } = require('./mock-ssh');

const CHROME =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const BASE = process.env.APP_URL || 'http://127.0.0.1:7788';
const APP = BASE + '/';
const PASSWORD = process.env.VAULT_PASSWORD || 'test1234';
const OUT_DIR = path.join(__dirname, '..', '.tmp');
const PROFILE = path.join(OUT_DIR, 'chrome-profile');
const PORT = 9333;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }

  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP 超时: ' + method));
        }
      }, 20000);
    });
  }
}

async function main() {
  await startMock(2222);
  console.log('mock ssh 已启动 :2222');

  // 测试主机可能被用户在界面上删掉，缺了就补一条
  async function ensureMockHost() {
    const list = await (await fetch(BASE + '/api/hosts')).json();
    const found = Array.isArray(list)
      ? list.find((h) => h.host === '127.0.0.1' && Number(h.port) === 2222)
      : null;
    if (found) return found;
    const res = await fetch(BASE + '/api/hosts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'mock-test',
        group: '本地测试',
        host: '127.0.0.1',
        port: 2222,
        username: 'tester',
        authType: 'password',
        password: 'secret',
      }),
    });
    const created = await res.json();
    if (created.error) throw new Error('创建测试主机失败：' + created.error);
    console.log('  已补建测试主机:', created.name || created.id);
    return created;
  }
  const mockHost = await ensureMockHost();
  console.log('  测试主机:', mockHost.name, mockHost.host + ':' + mockHost.port);

  // 先把配置库锁定，保证能从锁屏开始走完整流程（SKIP_LOCK=1 时复用当前已解锁会话）
  const skipLock = process.env.SKIP_LOCK === '1';
  if (!skipLock) {
    await fetch(BASE + '/api/vault/lock', { method: 'POST' });
  }

  fs.mkdirSync(PROFILE, { recursive: true });
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${PROFILE}`,
      '--window-size=1360,820',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  let version = null;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      version = await r.json();
      break;
    } catch (_) {
      await sleep(250);
    }
  }
  if (!version) throw new Error('Chrome 调试端口未就绪');

  const ws = new WebSocket(version.webSocketDebuggerUrl, { maxPayload: 128 * 1024 * 1024 });
  await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
  });
  const cdp = new CDP(ws);

  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });

  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send(
    'Page.addScriptToEvaluateOnNewDocument',
    { source: 'window.__errs=[];window.addEventListener("error",e=>window.__errs.push(String(e.message)));' },
    sessionId
  );
  await cdp.send(
    'Emulation.setDeviceMetricsOverride',
    { width: 1360, height: 820, deviceScaleFactor: 1, mobile: false },
    sessionId
  );
  await cdp.send('Page.navigate', { url: APP }, sessionId);
  await sleep(1500);

  const evaluate = async (expression) => {
    const res = await cdp.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      sessionId
    );
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text);
    return res.result.value;
  };

  const waitFor = async (expression, label, timeout = 12000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const v = await evaluate(expression);
      if (v) return v;
      await sleep(200);
    }
    throw new Error('等待超时: ' + label);
  };

  const shot = async (name) => {
    const res = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const file = path.join(OUT_DIR, name);
    fs.writeFileSync(file, Buffer.from(res.data, 'base64'));
    console.log('  截图:', file);
  };

  // 1. 解锁（跳过则直接等主界面）
  if (!skipLock) {
    const lockVisible = await waitFor(
      `(() => { const el = document.getElementById('lock-screen'); return el && !el.hidden; })()`,
      '锁屏出现'
    );
    console.log('  锁屏已出现:', lockVisible);
    await shot('ui-1-lock.png');

    await evaluate(`(() => {
      const isInit = document.getElementById('lock-screen').dataset.mode === 'init';
      document.getElementById('lock-password').value = ${JSON.stringify(PASSWORD)};
      if (isInit) document.getElementById('lock-password2').value = ${JSON.stringify(PASSWORD)};
      document.getElementById('lock-form').requestSubmit();
      return true;
    })()`);
  }

  await waitFor(
    `(() => !document.getElementById('app').hidden && document.querySelector('.host-item'))()`,
    '进入主界面'
  );
  console.log('  已进入主界面');

  // 2. 连接主机（按名字找，避免第一项不是测试主机）
  const clicked = await evaluate(`(() => {
    const items = [...document.querySelectorAll('.host-item')];
    const target = items.find(el => el.innerText.includes(${JSON.stringify(mockHost.name)}));
    if (!target) return items.map(e => e.innerText.split('\\n')[0]).join(' | ');
    target.click();
    return 'ok';
  })()`);
  if (clicked !== 'ok') throw new Error('未找到测试主机，当前列表: ' + clicked);
  await waitFor(
    `(() => { const t = document.querySelector('.pane.active .xterm-rows'); return t && t.innerText.includes('mock shell ready'); })()`,
    '终端输出'
  );
  console.log('  终端已渲染 shell 输出');
  await sleep(500);
  await shot('ui-2-terminal.png');

  // 3. 分屏下的文件面板（默认就是分屏，无需切换）
  const names = await waitFor(
    `(() => { const rows = [...document.querySelectorAll('.sftp-row .fname span:last-child')].map(e => e.textContent); return rows.length ? rows.join(',') : null; })()`,
    '文件列表'
  );
  console.log('  文件列表:', names);
  await sleep(500);
  await shot('ui-3-split.png');

  // 3.1 拖拽分隔条，文件面板宽度应该变化（宽度会被记到 localStorage，
  //     连续跑测试时可能已经接近上限，所以按当前宽度决定往哪个方向拖）
  const dragResult = await evaluate(`(() => {
    const pane = document.querySelector('.pane.active');
    const splitter = pane.querySelector('.pane-splitter');
    const sftp = pane.querySelector('.sftp');
    const before = sftp.offsetWidth;
    const rect = splitter.getBoundingClientRect();
    const delta = before > window.innerWidth * 0.42 ? 140 : -140;
    splitter.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: rect.x + 2, clientY: rect.y + 80 }));
    window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: rect.x + delta, clientY: rect.y + 80 }));
    window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return { before, after: sftp.offsetWidth };
  })()`);
  console.log('  拖拽宽度:', dragResult.before, '->', dragResult.after);

  // 3.2 终端里 cd，右侧文件面板应联动跳转
  await evaluate(
    `(() => { const ta = document.querySelector('.pane.active .xterm-helper-textarea'); if (ta) ta.focus(); return !!ta; })()`
  );
  await cdp.send('Input.insertText', { text: 'cd /home/tester/sub' }, sessionId);
  await sleep(150);
  await cdp.send(
    'Input.dispatchKeyEvent',
    { type: 'rawKeyDown', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter' },
    sessionId
  );
  await cdp.send(
    'Input.dispatchKeyEvent',
    { type: 'char', text: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter' },
    sessionId
  );
  await cdp.send(
    'Input.dispatchKeyEvent',
    { type: 'keyUp', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, key: 'Enter', code: 'Enter' },
    sessionId
  );

  const syncedPath = await waitFor(
    `(() => { const c = document.querySelector('.pane.active .sftp-crumbs'); if (!c) return null; const t = c.innerText.replace(/\\s+/g, ''); return t.endsWith('/home/tester/sub') ? t : null; })()`,
    '文件面板跟随终端 cd'
  );
  console.log('  联动后的路径:', syncedPath);
  await sleep(300);
  await shot('ui-3b-synced.png');

  // 3.3 Tab 补全场景：路径只敲了一半，应按前缀猜到目录
  const typeCommand = async (text) => {
    await evaluate(
      `(() => { const ta = document.querySelector('.pane.active .xterm-helper-textarea'); if (ta) ta.focus(); return true; })()`
    );
    await cdp.send('Input.insertText', { text }, sessionId);
    await sleep(120);
    for (const type of ['rawKeyDown', 'char', 'keyUp']) {
      const params = {
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        key: 'Enter',
        code: 'Enter',
      };
      if (type === 'char') params.text = '\r';
      await cdp.send('Input.dispatchKeyEvent', { type, ...params }, sessionId);
    }
  };

  await typeCommand('cd /home/te');
  const guessedPath = await waitFor(
    `(() => { const c = document.querySelector('.pane.active .sftp-crumbs'); if (!c) return null; const t = c.innerText.replace(/\\s+/g, ''); return t.endsWith('/home/tester') ? t : null; })()`,
    '前缀补全联动'
  );
  console.log('  前缀补全后的路径:', guessedPath);

  // 3.4 快速连打相对路径：远端 list 有往返延迟，若 cwd 等结果回来才更新，
  //     第二次 cd 就会按旧目录解析，随后整条链路全部失联（回归用例）
  const readCrumb = () =>
    evaluate(
      `(() => { const c = document.querySelector('.pane.active .sftp-crumbs'); return c ? c.innerText.replace(/\\s+/g, '') : null; })()`
    );
  for (const cmd of ['cd /', 'cd home/', 'cd tester/', 'cd sub/']) {
    await typeCommand(cmd);
    await sleep(250); // 故意短于远端往返，模拟真人手速
  }
  const rapidPath = await waitFor(
    `(() => {
       const pane = document.querySelector('.pane.active');
       const c = pane.querySelector('.sftp-crumbs');
       if (!c) return null;
       const t = c.innerText.replace(/\\s+/g, '');
       const rows = pane.querySelectorAll('.sftp-row').length;
       // 面包屑是乐观渲染的，必须等到真实数据（sub 里只有 inner.log 一项）一起到位
       return t.endsWith('/home/tester/sub') && rows === 1 ? t : null;
     })()`,
    '快速连续 cd 联动',
    10000
  );
  console.log('  连续 cd 后的路径:', rapidPath, '| 实际 crumb:', await readCrumb());

  // 3.5 再退一级，验证 ../ 解析
  await typeCommand('cd ..');
  const backPath = await waitFor(
    `(() => { const c = document.querySelector('.pane.active .sftp-crumbs'); if (!c) return null; const t = c.innerText.replace(/\\s+/g, ''); return t.endsWith('/home/tester') ? t : null; })()`,
    'cd .. 联动',
    10000
  );
  console.log('  cd .. 后的路径:', backPath);
  await shot('ui-3c-rapid-cd.png');

  // 4. 命令视图
  await evaluate(`document.querySelector('.side-switch button[data-side="cmds"]').click()`);
  await sleep(400);
  const cmdCount = await evaluate(`document.querySelectorAll('#cmd-manage-list .cmd-item').length`);
  console.log('  命令管理条目:', cmdCount);
  await shot('ui-4-commands.png');

  // 5. 批量执行弹窗
  await evaluate(`document.getElementById('btn-batch').click()`);
  await sleep(500);
  await shot('ui-5-batch.png');
  await evaluate(`document.getElementById('modal-batch').hidden = true`);

  const errors = await evaluate('window.__errs || []');
  console.log('  页面错误:', JSON.stringify(errors));

  const pass =
    String(names).includes('welcome.txt') &&
    cmdCount > 0 &&
    errors.length === 0 &&
    dragResult.after !== dragResult.before &&
    Boolean(syncedPath) &&
    Boolean(guessedPath) &&
    Boolean(rapidPath) &&
    Boolean(backPath);
  console.log(pass ? 'PASS: UI 冒烟通过' : 'FAIL: UI 冒烟未通过');

  ws.close();
  chrome.kill();
  setTimeout(() => process.exit(pass ? 0 : 2), 300);
}

main().catch((err) => {
  console.error('FAIL:', err.message);
  process.exit(1);
});
