'use strict';

/**
 * 测试前置：等服务就绪 → 初始化/解锁配置库 → 确保存在指向 mock 的主机。
 * 本地和 CI 都用它，避免每套测试各自假设环境状态。
 *
 *   node test/bootstrap.js
 */

const BASE = process.env.APP_URL || `http://127.0.0.1:${Number(process.env.PORT) || 7788}`;
const PASSWORD = process.env.VAULT_PASSWORD || 'test1234';
const MOCK_PORT = Number(process.env.MOCK_PORT) || 2222;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, options) {
  const res = await fetch(BASE + path, options);
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (_) {
    data = text;
  }
  if (!res.ok) {
    const method = (options && options.method) || 'GET';
    const msg = (data && data.error) || `HTTP ${res.status}`;
    throw new Error(`${method} ${path} -> ${msg}`);
  }
  return data;
}

const post = (path, body) =>
  api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });

async function waitForServer(timeoutMs = 40000) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < timeoutMs) {
    try {
      return await api('/api/vault/status');
    } catch (err) {
      last = err;
      await sleep(500);
    }
  }
  throw new Error(`服务未就绪（${BASE}）：${last && last.message}`);
}

(async () => {
  const status = await waitForServer();
  console.log('服务就绪:', BASE);

  if (!status.initialized) {
    await post('/api/vault/init', { password: PASSWORD });
    console.log('配置库已初始化');
  } else if (!status.unlocked) {
    await post('/api/vault/unlock', { password: PASSWORD });
    console.log('配置库已解锁');
  } else {
    console.log('配置库已解锁（复用当前会话）');
  }

  const hosts = await api('/api/hosts');
  const found = Array.isArray(hosts)
    ? hosts.find((h) => h.host === '127.0.0.1' && Number(h.port) === MOCK_PORT)
    : null;
  if (found) {
    console.log('测试主机已存在:', found.name);
    return;
  }

  const created = await post('/api/hosts', {
    name: 'mock-test',
    group: '本地测试',
    host: '127.0.0.1',
    port: MOCK_PORT,
    username: 'tester',
    authType: 'password',
    password: 'secret',
  });
  console.log('已创建测试主机:', created.name || created.id);
})().catch((err) => {
  console.error('FAIL:', err.message);
  process.exit(1);
});
