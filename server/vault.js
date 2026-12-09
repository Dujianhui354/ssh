'use strict';

/**
 * 配置库：用主密码保护敏感字段（登录密码、私钥、私钥口令）。
 *
 * 设计要点：
 * - 主密码从不落盘，只存 scrypt 派生出的 salt 与一个"验证串"密文
 * - 解锁后派生密钥只驻留进程内存，服务重启即失效，需要重新输入
 * - 字段级 AES-256-GCM，密文格式 enc:v1:<iv>:<tag>:<ciphertext>，便于将来换算法
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const VAULT_FILE = path.join(DATA_DIR, 'vault.json');
const VERIFIER_PLAIN = 'ssh-console::vault::v1';

// scrypt 参数：约 16MB 内存、百毫秒级，兼顾抗爆破与打开速度
const KDF = { name: 'scrypt', N: 16384, r: 8, p: 1, keylen: 32 };
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

let unlockedKey = null;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function derive(password, salt, kdf) {
  const params = kdf || KDF;
  return crypto.scryptSync(Buffer.from(password, 'utf8'), salt, params.keylen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: SCRYPT_MAXMEM,
  });
}

function readMeta() {
  if (!fs.existsSync(VAULT_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(VAULT_FILE, 'utf8'));
  } catch (err) {
    throw new Error('vault.json 已损坏：' + err.message);
  }
}

function writeMeta(meta) {
  ensureDir();
  const tmp = VAULT_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(tmp, VAULT_FILE);
}

/** 用给定密钥加密，返回 enc:v1:... 字符串；空值原样返回 */
function encryptWith(key, plain) {
  if (plain === undefined || plain === null || plain === '') return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['enc', 'v1', iv.toString('base64'), tag.toString('base64'), ct.toString('base64')].join(':');
}

function decryptWith(key, payload) {
  if (!payload) return '';
  if (!String(payload).startsWith('enc:v1:')) {
    // 兼容早期明文数据，交由上层决定是否迁移
    return payload;
  }
  const parts = String(payload).split(':');
  const iv = Buffer.from(parts[2], 'base64');
  const tag = Buffer.from(parts[3], 'base64');
  const ct = Buffer.from(parts[4], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function isInitialized() {
  const meta = readMeta();
  return Boolean(meta && meta.salt && meta.verifier);
}

function isUnlocked() {
  return Boolean(unlockedKey);
}

function status() {
  return { initialized: isInitialized(), unlocked: isUnlocked() };
}

function init(password) {
  if (!password || String(password).length < 4) {
    throw new Error('主密码至少 4 位');
  }
  if (isInitialized()) {
    throw new Error('配置库已初始化，请直接解锁');
  }
  const salt = crypto.randomBytes(16);
  const key = derive(password, salt, KDF);
  const meta = {
    version: 1,
    kdf: KDF,
    salt: salt.toString('base64'),
    verifier: encryptWith(key, VERIFIER_PLAIN),
    createdAt: new Date().toISOString(),
  };
  writeMeta(meta);
  unlockedKey = key;
  return { ok: true };
}

function unlock(password) {
  const meta = readMeta();
  if (!meta) throw new Error('配置库尚未初始化');

  const salt = Buffer.from(meta.salt, 'base64');
  const key = derive(password, salt, meta.kdf || KDF);

  let plain;
  try {
    plain = decryptWith(key, meta.verifier);
  } catch (_) {
    throw new Error('主密码错误');
  }
  if (plain !== VERIFIER_PLAIN) throw new Error('主密码错误');

  unlockedKey = key;
  return { ok: true };
}

function lock() {
  if (unlockedKey) unlockedKey.fill(0);
  unlockedKey = null;
  return { ok: true };
}

/** 校验主密码是否正确，不改动当前解锁状态 */
function verify(password) {
  const meta = readMeta();
  if (!meta) throw new Error('配置库尚未初始化');
  const key = derive(password, Buffer.from(meta.salt, 'base64'), meta.kdf || KDF);
  try {
    if (decryptWith(key, meta.verifier) !== VERIFIER_PLAIN) throw new Error('bad');
  } catch (_) {
    throw new Error('原主密码不正确');
  }
  return key;
}

/** 重置主密码：调用方需先把明文数据读进内存，重置后再写回 */
function resetKey(newPassword) {
  if (!newPassword || String(newPassword).length < 4) {
    throw new Error('新主密码至少 4 位');
  }
  const salt = crypto.randomBytes(16);
  const key = derive(newPassword, salt, KDF);
  writeMeta({
    version: 1,
    kdf: KDF,
    salt: salt.toString('base64'),
    verifier: encryptWith(key, VERIFIER_PLAIN),
    createdAt: new Date().toISOString(),
    rotatedAt: new Date().toISOString(),
  });
  if (unlockedKey) unlockedKey.fill(0);
  unlockedKey = key;
}

function encrypt(plain) {
  if (!plain) return '';
  if (!unlockedKey) throw new Error('配置库已锁定，无法加密敏感字段');
  return encryptWith(unlockedKey, plain);
}

function decrypt(payload) {
  if (!payload) return '';
  if (!unlockedKey) return '';
  try {
    return decryptWith(unlockedKey, payload);
  } catch (err) {
    console.error('[vault] 字段解密失败:', err.message);
    return '';
  }
}

/** 判断字符串是否是本系统密文（用于迁移识别） */
function isCipher(value) {
  return typeof value === 'string' && value.startsWith('enc:v1:');
}

module.exports = {
  status,
  init,
  unlock,
  lock,
  verify,
  resetKey,
  encrypt,
  decrypt,
  isInitialized,
  isUnlocked,
  isCipher,
  KDF,
};
