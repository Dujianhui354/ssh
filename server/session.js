'use strict';

const crypto = require('crypto');
const { Client } = require('ssh2');
const { buildOptions, execOn } = require('./conn');

const active = new Set();

function fingerprintOf(keyBuf) {
  if (!keyBuf) return '';
  const digest = crypto
    .createHash('sha256')
    .update(keyBuf)
    .digest('base64')
    .replace(/=+$/, '');
  return 'SHA256:' + digest;
}

function send(ws, payload) {
  if (ws.readyState === 1) {
    try {
      ws.send(JSON.stringify(payload));
    } catch (_) {
      /* socket gone */
    }
  }
}

/**
 * 打开一个 SSH 会话：建连 -> 申请 pty shell -> 双向转发。
 * 同一个 client 上还挂着 sftp 通道和 exec，供文件面板与批量命令复用。
 */
function openSession(ws, opts) {
  const client = new Client();
  const session = { client, stream: null, sftpHandle: null, done: false };

  active.add(session);

  const t0 = Date.now();
  const tag = `${opts.username}@${opts.host}:${opts.port || 22}`;
  const log = (ev, extra) => {
    console.log(`[ssh ${tag}] ${ev} (+${Date.now() - t0}ms)${extra ? ' ' + extra : ''}`);
  };
  const elapsed = () => Date.now() - t0;

  log('dial', `auth=${opts.authType || 'password'}`);

  let readyResolve;
  let readyReject;
  const ready = new Promise((res, rej) => {
    readyResolve = res;
    readyReject = rej;
  });
  ready.catch(() => {});

  const role = `${opts.username}@${opts.host}:${opts.port || 22}`;
  let exitSignal = null;

  const finish = (code, reason) => {
    if (session.done) return;
    session.done = true;
    active.delete(session);
    log('session end', `reason="${reason}" code=${code} elapsed=${elapsed()}ms`);
    send(ws, { t: 'x', d: { code, reason, elapsed: elapsed() } });
    try {
      client.end();
    } catch (_) {
      /* noop */
    }
  };

  client.on('banner', (msg) => log('banner', JSON.stringify(String(msg).trim().slice(0, 80))));
  client.on('greeting', (msg) => log('greeting', JSON.stringify(String(msg).trim().slice(0, 80))));
  client.on('handshake', (neg) => log('handshake', `hostKey=${neg && neg.serverHostKey ? neg.serverHostKey : 'n/a'}`));

  client.on('ready', () => {
    log('authenticated');
    readyResolve();

    const sock = client._sock;
    if (sock) {
      sock.on('end', () => log('socket end'));
      sock.on('close', () => log('socket close'));
      sock.on('timeout', () => log('socket timeout'));
      sock.on('error', (e) => log('socket error', e.code || e.message));
    }

    client.shell(
      {
        term: 'xterm-256color',
        cols: opts.cols || 80,
        rows: opts.rows || 24,
      },
      (err, stream) => {
        if (err) {
          log('shell failed', err.message);
          finish(1, '无法申请终端：' + err.message);
          return;
        }

        log('shell opened', `pty=${opts.cols || 80}x${opts.rows || 24}`);
        session.stream = stream;

        // 输出做 8ms 合批：ls/cat 这类大段输出能把几十条 WS 消息压成一条，
        // 显著降低前端 base64 解码与重绘压力
        let outBuf = [];
        let outTimer = null;

        const flushOut = () => {
          if (outTimer) {
            clearTimeout(outTimer);
            outTimer = null;
          }
          if (!outBuf.length) return;
          const merged = outBuf.length === 1 ? outBuf[0] : Buffer.concat(outBuf);
          outBuf = [];
          send(ws, { t: 'o', d: merged.toString('base64') });
        };

        const pushOut = (chunk) => {
          outBuf.push(chunk);
          if (!outTimer) outTimer = setTimeout(flushOut, 8);
        };

        stream.on('data', pushOut);
        stream.stderr.on('data', pushOut);

        stream.on('exit', (code, signal) => {
          exitSignal = signal;
          log('stream exit', `code=${code} signal=${signal || 'none'}`);
        });
        stream.on('eof', () => log('stream eof'));
        stream.on('error', (e) => log('stream error', e.message));
        stream.on('close', () => {
          flushOut();
          log('stream close');
          const detail = exitSignal
            ? `远端 shell 关闭（收到信号 ${exitSignal}，常见于服务器踢人/资源限制）`
            : '远端 shell 已关闭';
          finish(0, detail);
        });

        send(ws, { t: 'ready', d: { target: role } });
      }
    );
  });

  client.on('keyboard-interactive', (name, instructions, lang, prompts, done) => {
    log('keyboard-interactive', `prompts=${prompts.map((p) => p.prompt).join('|')}`);
    // 有些服务器把密码二次确认走 kbd-interactive，用相同密码应答
    done(prompts.map(() => opts.password || '')); 
  });

  client.on('error', (err) => {
    log('client error', `${err.code || ''} ${err.message}`);
    readyReject(err);
    const msg = err.message || 'connection error';
    const friendly = /authentication|All configured authentication/i.test(msg)
      ? '认证失败：用户名、密码或私钥不正确'
      : /ECONNREFUSED/.test(msg)
        ? '连接被拒绝：目标端口未开放或 SSH 服务未启动'
        : /ENOTFOUND|EAI_AGAIN/.test(msg)
          ? '无法解析主机地址'
          : /ETIMEDOUT|timeout/i.test(msg)
            ? '连接超时，检查网络或安全组'
            : msg;
    finish(1, friendly);
  });

  client.on('close', (hadError) => {
    log('client close', `hadError=${hadError}`);
    finish(0, '连接已关闭');
  });

  client.on('end', () => {
    log('client end');
    finish(0, '服务器主动断开了连接');
  });

  try {
    client.connect(
      buildOptions(opts, {
        hostVerifier: (keyBuf) => {
          send(ws, { t: 'fingerprint', d: fingerprintOf(keyBuf) });
          return true;
        },
        // 协议级日志只留给排查时用（SSH_TRACE=1），否则每个按键都会刷日志拖慢输入
        ...(process.env.SSH_TRACE === '1' ? { debug: (msg) => log('ssh2', msg) } : {}),
      })
    );
  } catch (err) {
    log('connect throw', err.message);
    readyReject(err);
    finish(1, err.message);
  }

  async function getSftp() {
    await ready;
    // 用 Promise 缓存，避免并发调用各自 client.sftp() 建出多条通道（多余的那条会泄漏，
    // 服务器 MaxSessions 吃满之后所有 SFTP 请求都会失败）
    if (!session.sftpPromise) {
      session.sftpPromise = new Promise((res, rej) => {
        client.sftp((err, sftp) => (err ? rej(err) : res(sftp)));
      }).then((sftp) => {
        // 通道意外关闭时清掉缓存，下一次自动重建，而不是一直用死句柄
        sftp.on('close', () => {
          session.sftpPromise = null;
          session.sftpHandle = null;
        });
        return sftp;
      });
      session.sftpPromise.catch(() => {
        session.sftpPromise = null;
      });
    }
    session.sftpHandle = await session.sftpPromise;
    return session.sftpHandle;
  }

  return {
    role,
    write(data) {
      if (session.stream && session.stream.writable) session.stream.write(data);
    },
    resize(cols, rows) {
      if (session.stream) {
        try {
          session.stream.setWindow(rows, cols, 0, 0);
        } catch (_) {
          /* noop */
        }
      }
    },
    getSftp,
    exec(command) {
      return ready.then(() => execOn(client, command));
    },
    close() {
      finish(0, 'closed by client');
    },
  };
}

function closeAll() {
  for (const s of active) {
    try {
      s.client.end();
    } catch (_) {
      /* noop */
    }
  }
  active.clear();
}

module.exports = { openSession, closeAll, fingerprintOf };
