'use strict';

const path = require('path');
const http = require('http');
const fs = require('fs');
const express = require('express');
const { WebSocketServer } = require('ws');

const vault = require('./vault');
const store = require('./store');
const commands = require('./commands');
const sftpops = require('./sftpops');
const { openSession, closeAll } = require('./session');
const { withClient, execOn } = require('./conn');

const PORT = Number(process.env.PORT) || 7788;
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.join(__dirname, '..');

/* 连接诊断日志：异步写流 + 默认只记关键事件
   注意：绝对不能用 appendFileSync —— 它在事件循环里做同步磁盘 IO，
   每敲一个键都会触发一次 open/write/close，Windows 上叠加杀毒扫描会明显卡顿 */
const LOG_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const LOG_FILE = path.join(LOG_DIR, 'connection.log');
const TRACE = process.env.SSH_TRACE === '1';

let logStream = null;
try {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 3 * 1024 * 1024) {
    fs.renameSync(LOG_FILE, LOG_FILE + '.old');
  }
  logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
} catch (_) {
  /* 日志不可用不影响主流程 */
}

const rawLog = console.log.bind(console);
console.log = (...args) => {
  const line = `[${new Date().toISOString()}] ${args.join(' ')}`;
  // 协议级细节只有显式开启时才落盘，否则日志会被按键刷爆
  if (line.includes('[ssh2]') && !TRACE) return;
  rawLog(line);
  if (logStream) logStream.write(line + '\n');
};

const app = express();
app.use(express.json({ limit: '4mb' }));

/* ------------------------------------------------------------------ */
/* 中间件                                                              */
/* ------------------------------------------------------------------ */

function wrap(fn) {
  return (req, res, next) => {
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch((err) => {
        const code = err.status || 500;
        res.status(code).json({ error: err.message || '服务器内部错误' });
      });
  };
}

function requireUnlock(req, res, next) {
  if (!vault.isUnlocked()) {
    return res.status(423).json({ error: '配置库已锁定，请先解锁', locked: true });
  }
  next();
}

/* ------------------------------------------------------------------ */
/* 静态资源                                                            */
/* ------------------------------------------------------------------ */

app.use(express.static(path.join(ROOT, 'public')));
app.use('/vendor/xterm', express.static(path.join(ROOT, 'node_modules', '@xterm', 'xterm')));
app.use('/vendor/addon-fit', express.static(path.join(ROOT, 'node_modules', '@xterm', 'addon-fit')));

/* ------------------------------------------------------------------ */
/* 配置库                                                              */
/* ------------------------------------------------------------------ */

app.get('/api/vault/status', (req, res) => {
  res.json(vault.status());
});

app.post(
  '/api/vault/init',
  wrap(async (req, res) => {
    const { password } = req.body || {};
    vault.init(password);
    store.migrateIfNeeded();
    res.json({ ok: true });
  })
);

app.post(
  '/api/vault/unlock',
  wrap(async (req, res) => {
    const { password } = req.body || {};
    vault.unlock(password);
    store.migrateIfNeeded();
    res.json({ ok: true });
  })
);

app.post('/api/vault/lock', (req, res) => {
  vault.lock();
  res.json({ ok: true });
});

app.post(
  '/api/vault/change-password',
  requireUnlock,
  wrap(async (req, res) => {
    const { oldPassword, newPassword } = req.body || {};
    vault.verify(oldPassword);
    const hosts = store.snapshotPlain();
    const cmds = commands.list();
    vault.resetKey(newPassword);
    store.restorePlain(hosts);
    res.json({ ok: true, hosts: hosts.length, commands: cmds.length });
  })
);

/* ------------------------------------------------------------------ */
/* 主机                                                                */
/* ------------------------------------------------------------------ */

app.get('/api/hosts', (req, res) => {
  res.json(store.list());
});

app.post(
  '/api/hosts',
  requireUnlock,
  wrap(async (req, res) => {
    if (!req.body || !req.body.host) {
      const err = new Error('主机地址不能为空');
      err.status = 400;
      throw err;
    }
    res.json(store.create(req.body));
  })
);

app.put(
  '/api/hosts/:id',
  requireUnlock,
  wrap(async (req, res) => {
    const updated = store.update(req.params.id, req.body || {});
    if (!updated) {
      const err = new Error('主机不存在');
      err.status = 404;
      throw err;
    }
    res.json(updated);
  })
);

app.delete(
  '/api/hosts/:id',
  requireUnlock,
  wrap(async (req, res) => {
    const ok = store.remove(req.params.id);
    res.status(ok ? 200 : 404).json({ ok });
  })
);

/* ------------------------------------------------------------------ */
/* 快捷命令                                                            */
/* ------------------------------------------------------------------ */

app.get('/api/commands', (req, res) => {
  res.json(commands.list());
});

app.post(
  '/api/commands',
  wrap(async (req, res) => {
    res.json(commands.create(req.body || {}));
  })
);

app.put(
  '/api/commands/:id',
  wrap(async (req, res) => {
    const updated = commands.update(req.params.id, req.body || {});
    if (!updated) {
      const err = new Error('命令不存在');
      err.status = 404;
      throw err;
    }
    res.json(updated);
  })
);

app.delete(
  '/api/commands/:id',
  wrap(async (req, res) => {
    const ok = commands.remove(req.params.id);
    res.status(ok ? 200 : 404).json({ ok });
  })
);

/* ------------------------------------------------------------------ */
/* 批量执行                                                            */
/* ------------------------------------------------------------------ */

app.post(
  '/api/exec',
  requireUnlock,
  wrap(async (req, res) => {
    const { hostIds, cmd } = req.body || {};
    if (!Array.isArray(hostIds) || !hostIds.length) {
      const err = new Error('请至少选择一台主机');
      err.status = 400;
      throw err;
    }
    if (!cmd || !String(cmd).trim()) {
      const err = new Error('命令不能为空');
      err.status = 400;
      throw err;
    }

    const results = await Promise.all(
      hostIds.map(async (id) => {
        const record = store.findById(id);
        if (!record) return { hostId: id, name: id, error: '主机不存在' };
        try {
          const r = await withClient(record, (client) => execOn(client, String(cmd)));
          return { hostId: id, name: record.name, ...r };
        } catch (err) {
          return { hostId: id, name: record.name, error: err.message };
        }
      })
    );

    res.json(results);
  })
);

/* ------------------------------------------------------------------ */
/* SFTP：下载 / 上传（流式，走 HTTP 更适合大文件）                      */
/* ------------------------------------------------------------------ */

app.get(
  '/api/sftp/download',
  requireUnlock,
  wrap(async (req, res) => {
    const { hostId, path: remotePath } = req.query;
    const record = store.findById(hostId);
    if (!record) {
      const err = new Error('主机不存在');
      err.status = 404;
      throw err;
    }
    if (!remotePath) {
      const err = new Error('缺少文件路径');
      err.status = 400;
      throw err;
    }

    const filename = path.posix.basename(remotePath);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
    );

    await withClient(record, (client) => {
      return new Promise((resolve, reject) => {
        client.sftp((err, sftp) => {
          if (err) return reject(err);
          const rs = sftp.createReadStream(remotePath);
          rs.on('error', reject);
          rs.on('end', resolve);
          rs.pipe(res);
          res.on('close', () => {
            try {
              rs.destroy();
            } catch (_) {
              /* noop */
            }
            resolve();
          });
        });
      });
    });
  })
);

app.post(
  '/api/sftp/upload',
  requireUnlock,
  wrap(async (req, res) => {
    const { hostId, path: remotePath } = req.query;
    const record = store.findById(hostId);
    if (!record) {
      const err = new Error('主机不存在');
      err.status = 404;
      throw err;
    }
    if (!remotePath) {
      const err = new Error('缺少目标路径');
      err.status = 400;
      throw err;
    }

    await withClient(record, (client) => {
      return new Promise((resolve, reject) => {
        client.sftp((err, sftp) => {
          if (err) return reject(err);
          const ws = sftp.createWriteStream(remotePath);
          ws.on('error', reject);
          ws.on('close', resolve);
          req.on('error', reject);
          req.pipe(ws);
        });
      });
    });

    res.json({ ok: true });
  })
);

/* ------------------------------------------------------------------ */
/* WebSocket：终端 + SFTP 请求                                          */
/* ------------------------------------------------------------------ */

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws) => {
  let session = null;
  let keepalive = null;
  let homeDir = null;

  const cleanup = () => {
    if (keepalive) clearInterval(keepalive);
    keepalive = null;
    if (session) session.close();
    session = null;
  };

  const reply = (payload) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(payload));
  };

  const replyError = (reqId, message) => {
    reply({ t: 'err', reqId, d: message });
  };

  async function handleSftp(msg) {
    if (!session) return replyError(msg.reqId, 'SSH 尚未连接');
    const d = msg.d || {};

    try {
      const sftp = await session.getSftp();

      // realpath('.') 拿家目录最省事，但个别服务器或通道刚建好时会失败。
      // 失败绝不能退成 '/' —— 那会让面板伪装成根目录，用户看到的就是「文件不对」
      const ensureHome = async () => {
        if (homeDir) return homeDir;
        let resolved = await sftpops.realpath(sftp, '.').catch(() => null);
        if (!resolved) {
          const r = await session.exec('printf %s "$HOME"').catch(() => null);
          const fromShell = r && String(r.stdout || '').trim();
          if (fromShell && fromShell.startsWith('/')) resolved = fromShell;
        }
        if (!resolved) throw new Error('无法确定远端家目录，请点「刷新」重试');
        homeDir = resolved;
        return homeDir;
      };

      switch (msg.t) {
        case 'sftp:init': {
          const home = await ensureHome();
          const entries = await sftpops.listDir(sftp, home);
          return reply({
            t: 'sftp:init',
            reqId: msg.reqId,
            d: { path: home, home, entries },
          });
        }

        case 'sftp:list': {
          const dir = d.path || (await ensureHome());
          const entries = await sftpops.listDir(sftp, dir);
          return reply({
            t: 'sftp:list',
            reqId: msg.reqId,
            d: { path: dir, home: homeDir, entries },
          });
        }

        case 'sftp:read': {
          const buf = await sftpops.readFile(sftp, d.path);
          return reply({
            t: 'sftp:read',
            reqId: msg.reqId,
            d: { path: d.path, content: buf.toString('utf8'), size: buf.length },
          });
        }

        case 'sftp:write': {
          await sftpops.writeFile(sftp, d.path, d.content || '');
          return reply({ t: 'sftp:write', reqId: msg.reqId, d: { ok: true, path: d.path } });
        }

        case 'sftp:mkdir': {
          await sftpops.mkdir(sftp, d.path);
          return reply({ t: 'sftp:mkdir', reqId: msg.reqId, d: { ok: true } });
        }

        case 'sftp:rm': {
          if (d.isDir) await sftpops.rmdir(sftp, d.path);
          else await sftpops.unlink(sftp, d.path);
          return reply({ t: 'sftp:rm', reqId: msg.reqId, d: { ok: true } });
        }

        case 'sftp:rename': {
          await sftpops.rename(sftp, d.from, d.to);
          return reply({ t: 'sftp:rename', reqId: msg.reqId, d: { ok: true } });
        }

        default:
          return replyError(msg.reqId, '未知的文件操作: ' + msg.t);
      }
    } catch (err) {
      return replyError(msg.reqId, err.message || String(err));
    }
  }

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }

    if (msg.t === 'connect') {
      if (session) return;

      let target = {
        host: msg.host,
        port: msg.port,
        username: msg.username,
        authType: msg.authType,
        password: msg.password,
        privateKey: msg.privateKey,
        passphrase: msg.passphrase,
        cols: msg.cols,
        rows: msg.rows,
      };

      if (msg.hostId) {
        // 服务重启后配置库会回到锁定状态，此时凭据取不出来，
        // 直接告诉前端去解锁，别让用户误以为密码错了
        if (!vault.isUnlocked()) {
          return reply({
            t: 'x',
            d: { code: 2, reason: '配置库已锁定，请重新输入主密码', locked: true },
          });
        }

        const saved = store.findById(msg.hostId);
        if (!saved) return reply({ t: 'x', d: { code: 1, reason: '主机配置不存在' } });
        target = {
          host: saved.host,
          port: saved.port,
          username: saved.username,
          authType: saved.authType,
          password: saved.password,
          privateKey: saved.privateKey,
          passphrase: saved.passphrase,
          cols: msg.cols,
          rows: msg.rows,
        };
        if (!saved.password && !saved.privateKey && vault.isUnlocked()) {
          return reply({ t: 'x', d: { code: 1, reason: '该主机没有可用凭据，请编辑后补充密码或私钥' } });
        }
      }

      if (!target.host || !target.username) {
        return reply({ t: 'x', d: { code: 1, reason: '主机地址和用户名不能为空' } });
      }

      session = openSession(ws, target);

      keepalive = setInterval(() => {
        if (ws.readyState === 1) ws.ping();
      }, 25000);
      return;
    }

    if (msg.t && String(msg.t).startsWith('sftp:')) {
      handleSftp(msg);
      return;
    }

    if (msg.t === 'exec' && session) {
      session
        .exec(msg.d && msg.d.cmd ? msg.d.cmd : '')
        .then((r) => reply({ t: 'exec', reqId: msg.reqId, d: r }))
        .catch((err) => replyError(msg.reqId, err.message));
      return;
    }

    if (msg.t === 'i' && session) {
      session.write(Buffer.from(msg.d, 'utf8'));
      return;
    }

    if (msg.t === 'r' && session && Array.isArray(msg.d)) {
      session.resize(Number(msg.d[0]) || 80, Number(msg.d[1]) || 24);
      return;
    }

    if (msg.t === 'c') {
      cleanup();
      try {
        ws.close();
      } catch (_) {
        /* noop */
      }
    }
  });

  ws.on('close', cleanup);
  ws.on('error', cleanup);
});

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

server.listen(PORT, HOST, () => {
  const st = vault.status();
  console.log('');
  console.log('  SSH Console 已启动');
  console.log(`  地址   http://${HOST}:${PORT}`);
  console.log(`  配置库 ${st.initialized ? (st.unlocked ? '已解锁' : '已初始化，等待解锁') : '未初始化（首次访问时设置主密码）'}`);
  console.log('');
});

function shutdown() {
  closeAll();
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
