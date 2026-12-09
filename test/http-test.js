'use strict';

/**
 * HTTP 侧自检：批量执行（/api/exec）、文件下载、文件上传。
 * 前置：node server/index.js 已运行且配置库已解锁。
 */

const { startMock } = require('./mock-ssh');

const APP = `http://127.0.0.1:${Number(process.env.PORT) || 7788}`;
const MOCK_PORT = 2222;

function fail(msg) {
  console.error('FAIL:', msg);
  process.exit(1);
}

async function main() {
  const mock = await startMock(MOCK_PORT);
  console.log('mock ssh 已启动 :' + MOCK_PORT);

  const hosts = await (await fetch(`${APP}/api/hosts`)).json();
  const host = hosts.find((h) => h.port === MOCK_PORT);
  if (!host) fail('没有指向 mock 的主机配置');

  // 1. 批量执行
  const execRes = await fetch(`${APP}/api/exec`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hostIds: [host.id], cmd: 'uptime' }),
  });
  const execList = await execRes.json();
  if (!Array.isArray(execList) || !execList[0]) fail('批量执行返回异常');
  if (execList[0].error) fail('批量执行失败: ' + execList[0].error);
  if (!execList[0].stdout.includes('mock exec: uptime')) {
    fail('批量执行输出不符合预期: ' + execList[0].stdout);
  }
  console.log('  批量执行:', JSON.stringify(execList[0].stdout.trim()), '退出码', execList[0].code);

  // 2. 下载
  const dl = await fetch(
    `${APP}/api/sftp/download?hostId=${host.id}&path=${encodeURIComponent('/home/tester/welcome.txt')}`
  );
  if (!dl.ok) fail('下载失败 HTTP ' + dl.status);
  const text = await dl.text();
  if (!text.includes('hello from mock sftp')) fail('下载内容不正确: ' + text);
  const disp = dl.headers.get('content-disposition') || '';
  if (!disp.includes('welcome.txt')) fail('下载响应缺少文件名: ' + disp);
  console.log('  下载 welcome.txt:', JSON.stringify(text.trim()), '|', disp);

  // 3. 上传
  const payload = 'uploaded by http test\n第二行中文\n';
  const up = await fetch(
    `${APP}/api/sftp/upload?hostId=${host.id}&path=${encodeURIComponent('/home/tester/uploaded.txt')}`,
    { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: payload }
  );
  if (!up.ok) fail('上传失败 HTTP ' + up.status + ' ' + (await up.text()));
  console.log('  上传 uploaded.txt: ok');

  // 4. 回读校验
  const back = await fetch(
    `${APP}/api/sftp/download?hostId=${host.id}&path=${encodeURIComponent('/home/tester/uploaded.txt')}`
  );
  const backText = await back.text();
  if (backText !== payload) fail('回读内容与上传内容不一致:\n' + backText);
  console.log('  回读校验一致（含中文）: ok');

  // 5. 清理
  const wsPayload = { hostIds: [host.id], cmd: 'rm -f /home/tester/uploaded.txt' };
  await fetch(`${APP}/api/exec`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(wsPayload),
  });

  console.log('PASS: HTTP 侧（批量执行 / 上传 / 下载）全部通过');
  mock.close();
  setTimeout(() => process.exit(0), 200);
}

main().catch((err) => fail(err.message));
