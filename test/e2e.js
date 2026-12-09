'use strict';

/**
 * 端到端自检：起一个内存里的模拟 SSH 服务端，然后用真实的前后端协议走一遍。
 * 运行：node test/e2e.js
 */

const crypto = require('crypto');
const { Server } = require('ssh2');
const WebSocket = require('ws');

const MOCK_PORT = Number(process.env.MOCK_PORT) || 2222;
const APP_PORT = Number(process.env.PORT) || 7788;
const USER = 'tester';
const PASS = 'secret';

const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const hostKey = privateKey.export({ type: 'pkcs1', format: 'pem' });

const mock = new Server({ hostKeys: [hostKey] }, (client) => {
  client.on('authentication', (ctx) => {
    if (ctx.method === 'password' && ctx.username === USER && ctx.password === PASS) {
      ctx.accept();
    } else {
      ctx.reject();
    }
  });

  client.on('ready', () => {
    client.on('session', (accept) => {
      const session = accept();

      session.on('pty', (acceptPty) => acceptPty && acceptPty());
      session.on('window-change', (acceptWin) => acceptWin && acceptWin());

      session.on('shell', (acceptShell) => {
        const stream = acceptShell();
        stream.write('mock shell ready\r\n$ ');

        stream.on('data', (chunk) => {
          const text = chunk.toString();
          if (text.includes('ping')) {
            stream.write('\r\npong\r\n$ ');
          } else if (text.includes('exit')) {
            stream.exit(0);
            stream.end();
          } else {
            stream.write(text.replace(/[\r\n]+/g, ''));
          }
        });
      });
    });
  });
});

function fail(msg) {
  console.error('FAIL:', msg);
  process.exit(1);
}

mock.listen(MOCK_PORT, '127.0.0.1', () => {
  console.log(`mock ssh server on 127.0.0.1:${MOCK_PORT}`);

  const ws = new WebSocket(`ws://127.0.0.1:${APP_PORT}/ws`);
  let sawReady = false;
  let sawBanner = false;
  let sawPong = false;

  const timer = setTimeout(() => fail('超时：未在 12 秒内完成全部阶段'), 12000);

  const done = () => {
    if (sawReady && sawBanner && sawPong) {
      clearTimeout(timer);
      console.log('PASS: 连接 / 输出 / 输入回显 全部通过');
      ws.close();
      mock.close();
      setTimeout(() => process.exit(0), 200);
    }
  };

  ws.on('open', () => {
    ws.send(
      JSON.stringify({
        t: 'connect',
        host: '127.0.0.1',
        port: MOCK_PORT,
        username: USER,
        password: PASS,
        authType: 'password',
        cols: 100,
        rows: 30,
      })
    );
  });

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());

    if (msg.t === 'fingerprint') {
      console.log('  指纹:', msg.d);
    }

    if (msg.t === 'ready') {
      sawReady = true;
      console.log('  ready:', msg.d.target);
      done();
    }

    if (msg.t === 'o') {
      const text = Buffer.from(msg.d, 'base64').toString('utf8');

      if (!sawBanner && text.includes('mock shell ready')) {
        sawBanner = true;
        console.log('  收到 shell 欢迎信息');
        ws.send(JSON.stringify({ t: 'r', d: [120, 32] }));
        ws.send(JSON.stringify({ t: 'i', d: 'ping\r' }));
        done();
      }

      if (text.includes('pong')) {
        sawPong = true;
        console.log('  收到 pong，回显正常');
        done();
      }
    }

    if (msg.t === 'x') {
      fail('服务端提前结束会话: ' + JSON.stringify(msg.d));
    }
  });

  ws.on('error', (err) => fail('websocket 错误: ' + err.message));
});
