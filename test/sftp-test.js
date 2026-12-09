'use strict';

/**
 * SFTP 链路自检：通过 WebSocket 走一遍列目录 / 读取 / 写入 / 新建 / 改名 / 删除。
 * 前置：node server/index.js 已运行且配置库已解锁，存在指向 127.0.0.1:2222 的主机。
 */

const WebSocket = require('ws');
const { startMock } = require('./mock-ssh');

const APP_PORT = Number(process.env.PORT) || 7788;
const MOCK_PORT = 2222;

function fail(msg) {
  console.error('FAIL:', msg);
  process.exit(1);
}

async function main() {
  await startMock(MOCK_PORT);
  console.log('mock ssh (含 sftp) 已启动 :' + MOCK_PORT);

  const hosts = await (await fetch(`http://127.0.0.1:${APP_PORT}/api/hosts`)).json();
  const host = hosts.find((h) => h.port === MOCK_PORT);
  if (!host) fail('没有找到指向 mock 服务的主机，请先添加');

  const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws`);
  const pending = new Map();
  let seq = 0;

  const request = (t, d) =>
    new Promise((resolve, reject) => {
      const reqId = ++seq;
      pending.set(reqId, { resolve, reject });
      ws.send(JSON.stringify({ t, reqId, d }));
      setTimeout(() => {
        if (pending.has(reqId)) {
          pending.delete(reqId);
          reject(new Error('超时: ' + t));
        }
      }, 10000);
    });

  const ready = new Promise((resolve) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.reqId && pending.has(msg.reqId)) {
        const { resolve: res, reject } = pending.get(msg.reqId);
        pending.delete(msg.reqId);
        if (msg.t === 'err') reject(new Error(msg.d));
        else res(msg.d);
        return;
      }
      if (msg.t === 'ready') resolve();
      if (msg.t === 'x') fail('会话提前结束: ' + JSON.stringify(msg.d));
    });
  });

  await new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
  });

  ws.send(JSON.stringify({ t: 'connect', hostId: host.id, cols: 100, rows: 30 }));
  await ready;
  console.log('  终端会话已建立');

  const init = await request('sftp:init', {});
  console.log('  家目录:', init.path, '条目:', init.entries.map((e) => e.name).join(', '));
  if (!init.entries.some((e) => e.name === 'welcome.txt')) fail('家目录里没有 welcome.txt');

  const read = await request('sftp:read', { path: init.path + '/welcome.txt' });
  if (!read.content.includes('hello from mock sftp')) fail('读取内容不正确: ' + read.content);
  console.log('  读取 welcome.txt:', JSON.stringify(read.content.trim()));

  const file = init.path + '/e2e-created.txt';
  await request('sftp:write', { path: file, content: 'created by e2e\n' });
  console.log('  写入 e2e-created.txt 成功');

  let list = await request('sftp:list', { path: init.path });
  const created = list.entries.find((e) => e.name === 'e2e-created.txt');
  if (!created) fail('新文件未出现在列表中');
  console.log('  列表已包含新文件, 大小', created.size);

  const back = await request('sftp:read', { path: file });
  if (!back.content.includes('created by e2e')) fail('回读内容不一致');
  console.log('  回读校验通过');

  const dir = init.path + '/e2e-dir';
  await request('sftp:mkdir', { path: dir });
  list = await request('sftp:list', { path: init.path });
  const dirEntry = list.entries.find((e) => e.name === 'e2e-dir');
  if (!dirEntry || !dirEntry.isDir) fail('目录创建失败或未识别为目录');
  console.log('  新建目录并识别为目录: ok');

  await request('sftp:rename', { from: file, to: init.path + '/e2e-renamed.txt' });
  list = await request('sftp:list', { path: init.path });
  if (!list.entries.some((e) => e.name === 'e2e-renamed.txt')) fail('重命名失败');
  console.log('  重命名: ok');

  await request('sftp:rm', { path: init.path + '/e2e-renamed.txt', isDir: false });
  await request('sftp:rm', { path: dir, isDir: true });
  list = await request('sftp:list', { path: init.path });
  if (list.entries.some((e) => e.name === 'e2e-renamed.txt' || e.name === 'e2e-dir')) {
    fail('删除后仍存在');
  }
  console.log('  删除文件与目录: ok');

  console.log('PASS: SFTP 全流程通过');
  ws.close();
  setTimeout(() => process.exit(0), 200);
}

main().catch((err) => fail(err.message));
