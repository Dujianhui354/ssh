'use strict';

/**
 * 内存版模拟 SSH 服务端，仅用于本地自检，不参与生产逻辑。
 * - shell：输入 ping 返回 pong
 * - sftp：提供 /home/tester 下的一棵小目录树，支持完整读写
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Server, utils } = require('ssh2');

const { STATUS_CODE, OPEN_MODE } = utils.sftp;
const USER = 'tester';
const PASS = 'secret';
const HOME = '/home/tester';
const KEY_FILE = path.join(__dirname, 'mock-host-key.pem');

/** 固定主机密钥，让指纹在多次测试间保持稳定 */
function loadHostKey() {
  if (fs.existsSync(KEY_FILE)) return fs.readFileSync(KEY_FILE, 'utf8');
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' });
  fs.writeFileSync(KEY_FILE, pem, 'utf8');
  return pem;
}

function resolvePath(input) {
  if (!input || input === '.') return HOME;
  const raw = input.startsWith('/') ? input : HOME + '/' + input;
  const parts = [];
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

function createFs() {
  const now = Date.now();
  const map = new Map();

  const put = (p, content, isDir = false) => {
    map.set(p, {
      content: isDir ? Buffer.alloc(0) : Buffer.from(content, 'utf8'),
      isDir,
      mode: isDir ? 0o040755 : 0o100644,
      mtime: now,
    });
  };

  put('/home', '', true);
  put(HOME, '', true);
  put(HOME + '/sub', '', true);
  put(HOME + '/welcome.txt', 'hello from mock sftp\n');
  put(
    HOME + '/notes.md',
    '# 模拟文件\n\n这是用于测试文件面板的示例内容。\n第二行。\n'
  );
  put(HOME + '/sub/inner.log', 'line1\nline2\nline3\n');

  return map;
}

function attrsOf(entry) {
  return {
    mode: entry.mode,
    uid: 1000,
    gid: 1000,
    size: entry.isDir ? 4096 : entry.content.length,
    atime: Math.floor(entry.mtime / 1000),
    mtime: Math.floor(entry.mtime / 1000),
  };
}

function startMock(port) {
  const hostKey = loadHostKey();

  // 所有连接共享同一份虚拟文件系统，否则上传与下载会落在不同副本里
  const vfs = createFs();

  const server = new Server({ hostKeys: [hostKey] }, (client) => {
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
        const handles = new Map();
        let handleSeq = 0;

        const newHandle = (payload) => {
          const id = ++handleSeq;
          const buf = Buffer.alloc(4);
          buf.writeUInt32BE(id, 0);
          handles.set(id, payload);
          return buf;
        };

        session.on('pty', (a) => a && a());
        session.on('window-change', (a) => a && a());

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

        session.on('exec', (accept, reject, info) => {
          const stream = accept();
          stream.write('mock exec: ' + info.command + '\n');
          stream.stderr.write('');
          stream.exit(0);
          stream.end();
        });

        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();

          const childrenOf = (dir) => {
            const prefix = dir === '/' ? '/' : dir + '/';
            const out = [];
            for (const [p, entry] of vfs) {
              if (p === dir) continue;
              if (!p.startsWith(prefix)) continue;
              if (p.slice(prefix.length).includes('/')) continue;
              out.push([p, entry]);
            }
            return out;
          };

          const sendStat = (reqid, entry) => {
            if (!entry) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
            sftp.attrs(reqid, attrsOf(entry));
          };

          // 模拟公网往返，用来复现「远端慢、本地先动」的竞态
          const LATENCY = Number(process.env.MOCK_SFTP_LATENCY || 0);
          const later = (fn) => (LATENCY ? setTimeout(fn, LATENCY) : fn());

          sftp.on('REALPATH', (reqid, path) => {
            later(() => {
              const resolved = resolvePath(path);
              const entry = vfs.get(resolved) || { isDir: true, mode: 0o040755, content: Buffer.alloc(0), mtime: Date.now() };
              sftp.name(reqid, [
                { filename: resolved, longname: resolved, attrs: attrsOf(entry) },
              ]);
            });
          });

          sftp.on('OPENDIR', (reqid, path) => {
            later(() => {
              const dir = resolvePath(path);
              const entry = vfs.get(dir);
              if (!entry || !entry.isDir) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
              sftp.handle(reqid, newHandle({ type: 'dir', path: dir, served: false }));
            });
          });

          sftp.on('READDIR', (reqid, handle) => {
            const h = handles.get(handle.readUInt32BE(0));
            if (!h || h.type !== 'dir') return sftp.status(reqid, STATUS_CODE.FAILURE);
            if (h.served) return sftp.status(reqid, STATUS_CODE.EOF);
            h.served = true;

            const selfEntry = vfs.get(h.path) || {
              isDir: true,
              mode: 0o040755,
              content: Buffer.alloc(0),
              mtime: Date.now(),
            };
            const names = [
              { filename: '.', longname: '.', attrs: attrsOf(selfEntry) },
              { filename: '..', longname: '..', attrs: attrsOf(selfEntry) },
            ];

            for (const [p, entry] of childrenOf(h.path)) {
              const name = p.split('/').pop();
              names.push({ filename: name, longname: name, attrs: attrsOf(entry) });
            }

            sftp.name(reqid, names);
          });

          sftp.on('OPEN', (reqid, filename, flags) => {
            const target = resolvePath(filename);
            let entry = vfs.get(target);

            if (!entry) {
              if (!(flags & OPEN_MODE.CREAT)) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
              entry = { content: Buffer.alloc(0), isDir: false, mode: 0o100644, mtime: Date.now() };
              vfs.set(target, entry);
            } else if (entry.isDir) {
              return sftp.status(reqid, STATUS_CODE.FAILURE);
            } else if (flags & OPEN_MODE.TRUNC) {
              entry.content = Buffer.alloc(0);
              entry.mtime = Date.now();
            }

            sftp.handle(reqid, newHandle({ type: 'file', path: target, entry, dirty: false }));
          });

          sftp.on('READ', (reqid, handle, offset, length) => {
            const h = handles.get(handle.readUInt32BE(0));
            if (!h || h.type !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE);
            const slice = h.entry.content.slice(offset, offset + length);
            if (!slice.length) return sftp.status(reqid, STATUS_CODE.EOF);
            sftp.data(reqid, slice);
          });

          sftp.on('WRITE', (reqid, handle, offset, data) => {
            const h = handles.get(handle.readUInt32BE(0));
            if (!h || h.type !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE);
            const needed = offset + data.length;
            if (h.entry.content.length < needed) {
              const grown = Buffer.alloc(needed);
              h.entry.content.copy(grown, 0);
              h.entry.content = grown;
            }
            data.copy(h.entry.content, offset);
            h.entry.mtime = Date.now();
            sftp.status(reqid, STATUS_CODE.OK);
          });

          sftp.on('FSTAT', (reqid, handle) => {
            const h = handles.get(handle.readUInt32BE(0));
            if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE);
            sendStat(reqid, h.type === 'file' ? h.entry : vfs.get(h.path));
          });

          sftp.on('STAT', (reqid, path) => {
            sendStat(reqid, vfs.get(resolvePath(path)));
          });

          sftp.on('LSTAT', (reqid, path) => {
            sendStat(reqid, vfs.get(resolvePath(path)));
          });

          sftp.on('CLOSE', (reqid, handle) => {
            handles.delete(handle.readUInt32BE(0));
            sftp.status(reqid, STATUS_CODE.OK);
          });

          sftp.on('MKDIR', (reqid, path) => {
            const target = resolvePath(path);
            if (vfs.has(target)) return sftp.status(reqid, STATUS_CODE.FAILURE);
            vfs.set(target, {
              content: Buffer.alloc(0),
              isDir: true,
              mode: 0o040755,
              mtime: Date.now(),
            });
            sftp.status(reqid, STATUS_CODE.OK);
          });

          sftp.on('RMDIR', (reqid, path) => {
            const target = resolvePath(path);
            const entry = vfs.get(target);
            if (!entry || !entry.isDir) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
            if (childrenOf(target).length) return sftp.status(reqid, STATUS_CODE.FAILURE);
            vfs.delete(target);
            sftp.status(reqid, STATUS_CODE.OK);
          });

          sftp.on('REMOVE', (reqid, path) => {
            const target = resolvePath(path);
            if (!vfs.has(target)) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
            vfs.delete(target);
            sftp.status(reqid, STATUS_CODE.OK);
          });

          sftp.on('RENAME', (reqid, from, to) => {
            const src = resolvePath(from);
            const dst = resolvePath(to);
            const entry = vfs.get(src);
            if (!entry) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
            vfs.delete(src);
            vfs.set(dst, entry);
            sftp.status(reqid, STATUS_CODE.OK);
          });

          sftp.on('SETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
          sftp.on('FSETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
        });
      });
    });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

module.exports = { startMock, USER, PASS, HOME };

if (require.main === module) {
  const port = Number(process.env.MOCK_PORT) || 2222;
  startMock(port).then(() => {
    console.log(`模拟 SSH 服务已启动  127.0.0.1:${port}`);
    console.log(`账号 ${USER} / 密码 ${PASS}`);
    console.log(`SFTP 家目录 ${HOME}`);
  });
}
