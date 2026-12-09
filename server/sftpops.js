'use strict';

/** 基于 ssh2 SFTPWrapper 的一层薄封装，统一 Promise 化 */

function joinPath(dir, name) {
  if (dir === '/') return '/' + name;
  return dir.replace(/\/+$/, '') + '/' + name;
}

function parentOf(dir) {
  if (!dir || dir === '/') return '/';
  const trimmed = dir.replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx <= 0) return '/';
  return trimmed.slice(0, idx);
}

function listDir(sftp, dirPath) {
  return new Promise((resolve, reject) => {
    sftp.readdir(dirPath, (err, list) => {
      if (err) return reject(err);

      const entries = list.map((item) => {
        const attrs = item.attrs || {};
        let isDir = false;
        try {
          isDir = typeof attrs.isDirectory === 'function' ? attrs.isDirectory() : false;
        } catch (_) {
          isDir = String(item.longname || '').startsWith('d');
        }
        return {
          name: item.filename,
          path: joinPath(dirPath, item.filename),
          size: attrs.size || 0,
          mtime: (attrs.mtime || 0) * 1000,
          isDir,
          isLink: typeof item.longname === 'string' && item.longname.startsWith('l'),
        };
      });

      entries.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name, 'zh-CN');
      });

      resolve(entries);
    });
  });
}

function realpath(sftp, p) {
  return new Promise((resolve, reject) => {
    sftp.realpath(p, (err, resolved) => (err ? reject(err) : resolve(resolved)));
  });
}

function readFile(sftp, p, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    const rs = sftp.createReadStream(p);

    rs.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        rs.destroy();
        reject(new Error(`文件超过 ${Math.round(maxBytes / 1024 / 1024)}MB，建议下载后编辑`));
        return;
      }
      chunks.push(chunk);
    });

    rs.on('error', (err) => {
      if (!failed) reject(err);
    });

    rs.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
  });
}

function writeFile(sftp, p, content) {
  return new Promise((resolve, reject) => {
    const ws = sftp.createWriteStream(p);
    ws.on('error', reject);
    ws.on('close', () => resolve({ ok: true }));
    ws.end(Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'));
  });
}

function mkdir(sftp, p) {
  return new Promise((resolve, reject) => {
    sftp.mkdir(p, (err) => (err ? reject(err) : resolve({ ok: true })));
  });
}

function unlink(sftp, p) {
  return new Promise((resolve, reject) => {
    sftp.unlink(p, (err) => (err ? reject(err) : resolve({ ok: true })));
  });
}

function rmdir(sftp, p) {
  return new Promise((resolve, reject) => {
    sftp.rmdir(p, (err) => (err ? reject(err) : resolve({ ok: true })));
  });
}

function rename(sftp, from, to) {
  return new Promise((resolve, reject) => {
    sftp.rename(from, to, (err) => (err ? reject(err) : resolve({ ok: true })));
  });
}

function stat(sftp, p) {
  return new Promise((resolve, reject) => {
    sftp.stat(p, (err, attrs) => (err ? reject(err) : resolve(attrs)));
  });
}

module.exports = {
  listDir,
  realpath,
  readFile,
  writeFile,
  mkdir,
  unlink,
  rmdir,
  rename,
  stat,
  joinPath,
  parentOf,
};
