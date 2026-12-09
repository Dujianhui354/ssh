'use strict';

const { Client } = require('ssh2');

/** 把一条主机记录翻译成 ssh2 的连接参数 */
function buildOptions(record, extra = {}) {
  const opts = {
    host: record.host,
    port: Number(record.port) || 22,
    username: record.username,
    readyTimeout: 15000,
    keepaliveInterval: 20000,
    keepaliveCountMax: 3,
    ...extra,
  };

  if (record.authType === 'key' && record.privateKey) {
    opts.privateKey = record.privateKey;
    if (record.passphrase) opts.passphrase = record.passphrase;
  } else {
    opts.password = record.password || '';
  }

  return opts;
}

/**
 * 建一个短生命周期连接，交给 handler 用完即关。
 * 用于批量执行、文件上传下载这类"一次性"操作。
 */
function withClient(record, handler) {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      try {
        client.end();
      } catch (_) {
        /* noop */
      }
      if (err) reject(err);
      else resolve(value);
    };

    client.on('ready', () => {
      Promise.resolve()
        .then(() => handler(client))
        .then((v) => finish(null, v))
        .catch((e) => finish(e));
    });

    client.on('error', (err) => finish(err));
    client.on('timeout', () => finish(new Error('连接超时')));

    try {
      client.connect(buildOptions(record));
    } catch (err) {
      finish(err);
    }
  });
}

/** 在一个连接上跑一条命令，收集 stdout/stderr */
function execOn(client, command, maxBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) return reject(err);

      const outChunks = [];
      const errChunks = [];
      let outLen = 0;
      let errLen = 0;
      let truncated = false;

      stream.on('data', (d) => {
        if (outLen < maxBytes) {
          outChunks.push(d);
          outLen += d.length;
        } else {
          truncated = true;
        }
      });

      stream.stderr.on('data', (d) => {
        if (errLen < maxBytes) {
          errChunks.push(d);
          errLen += d.length;
        }
      });

      stream.on('close', (code) => {
        resolve({
          code,
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
          truncated,
        });
      });

      stream.on('error', reject);
    });
  });
}

module.exports = { buildOptions, withClient, execOn };
