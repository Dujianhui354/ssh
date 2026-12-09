'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vault = require('./vault');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'hosts.json');

const SECRET_FIELDS = ['password', 'privateKey', 'passphrase'];

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readRaw() {
  ensureDir();
  if (!fs.existsSync(FILE)) return [];
  try {
    const text = fs.readFileSync(FILE, 'utf8').trim();
    if (!text) return [];
    const list = JSON.parse(text);
    return Array.isArray(list) ? list : [];
  } catch (err) {
    console.error('[store] hosts.json 解析失败，按空列表处理:', err.message);
    return [];
  }
}

/** 读盘并解密；未解锁时敏感字段返回空，同时用标记说明"存在凭据" */
function readAll() {
  const raw = readRaw();
  const unlocked = vault.isUnlocked();

  return raw.map((h) => {
    const out = {
      ...h,
      _hasPassword: Boolean(h.password),
      _hasKey: Boolean(h.privateKey),
    };
    if (unlocked) {
      out.password = vault.decrypt(h.password);
      out.privateKey = vault.decrypt(h.privateKey);
      out.passphrase = vault.decrypt(h.passphrase);
    } else {
      for (const f of SECRET_FIELDS) out[f] = '';
    }
    return out;
  });
}

function writeAll(list) {
  ensureDir();
  const payload = list.map((h) => {
    const { _hasPassword, _hasKey, ...rest } = h;
    const out = { ...rest };
    for (const f of SECRET_FIELDS) {
      const value = rest[f];
      out[f] = value ? vault.encrypt(value) : '';
    }
    return out;
  });

  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, FILE);
}

/** 把历史明文数据一次性迁移成密文 */
function migrateIfNeeded() {
  if (!vault.isUnlocked()) return 0;
  const raw = readRaw();
  let changed = 0;

  for (const h of raw) {
    for (const f of SECRET_FIELDS) {
      if (h[f] && !vault.isCipher(h[f])) {
        h[f] = vault.encrypt(h[f]);
        changed++;
      }
    }
  }

  if (changed) {
    ensureDir();
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), 'utf8');
    fs.renameSync(tmp, FILE);
    console.log(`[store] 已把 ${changed} 个明文凭据迁移为密文`);
  }
  return changed;
}

function publicView(h) {
  const { password, privateKey, passphrase, _hasPassword, _hasKey, ...rest } = h;
  return {
    ...rest,
    hasPassword: Boolean(_hasPassword),
    hasKey: Boolean(_hasKey),
  };
}

function list() {
  return readAll().map(publicView);
}

/** 内部使用：返回含明文凭据的完整记录 */
function findById(id) {
  return readAll().find((h) => h.id === id) || null;
}

function create(input) {
  const list = readAll();
  const host = {
    id: crypto.randomUUID(),
    name: (input.name || input.host || '未命名').trim(),
    group: (input.group || '').trim(),
    host: (input.host || '').trim(),
    port: Number(input.port) || 22,
    username: (input.username || '').trim(),
    authType: input.authType === 'key' ? 'key' : 'password',
    password: input.password || '',
    privateKey: input.privateKey || '',
    passphrase: input.passphrase || '',
    fingerprint: input.fingerprint || '',
    createdAt: new Date().toISOString(),
  };
  list.push(host);
  writeAll(list);
  return publicView(host);
}

function update(id, patch) {
  const list = readAll();
  const idx = list.findIndex((h) => h.id === id);
  if (idx === -1) return null;

  const next = { ...list[idx] };

  for (const key of ['name', 'group', 'host', 'username', 'authType', 'fingerprint']) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  if (patch.port !== undefined) next.port = Number(patch.port) || 22;

  // 凭据留空表示"保持原值"，避免编辑其它字段时把密码清空
  for (const f of SECRET_FIELDS) {
    if (patch[f]) next[f] = patch[f];
  }

  list[idx] = next;
  writeAll(list);
  return publicView(next);
}

function remove(id) {
  const list = readAll();
  const next = list.filter((h) => h.id !== id);
  if (next.length === list.length) return false;
  writeAll(next);
  return true;
}

/** 修改主密码时用：取出全部明文、重写全部密文 */
function snapshotPlain() {
  return readAll();
}

function restorePlain(list) {
  writeAll(list);
}

module.exports = {
  list,
  findById,
  create,
  update,
  remove,
  readAll,
  migrateIfNeeded,
  snapshotPlain,
  restorePlain,
};
