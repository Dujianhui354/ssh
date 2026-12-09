'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'commands.json');

const DEFAULTS = [
  { label: '负载', cmd: 'uptime' },
  { label: '磁盘', cmd: 'df -h' },
  { label: '内存', cmd: 'free -m' },
  { label: '进程 TOP', cmd: 'ps aux --sort=-%cpu | head -10' },
  { label: '监听端口', cmd: 'ss -tlnp 2>/dev/null || netstat -tlnp' },
];

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function writeAll(list) {
  ensureDir();
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
  fs.renameSync(tmp, FILE);
}

function readAll() {
  ensureDir();
  if (!fs.existsSync(FILE)) {
    const seeded = DEFAULTS.map((c) => ({ id: crypto.randomUUID(), ...c }));
    writeAll(seeded);
    return seeded;
  }
  try {
    const text = fs.readFileSync(FILE, 'utf8').trim();
    if (!text) return [];
    const list = JSON.parse(text);
    return Array.isArray(list) ? list : [];
  } catch (err) {
    console.error('[commands] 解析失败，按空列表处理:', err.message);
    return [];
  }
}

function list() {
  return readAll();
}

function create(input) {
  const list = readAll();
  const item = {
    id: crypto.randomUUID(),
    label: (input.label || '未命名').trim().slice(0, 20),
    cmd: (input.cmd || '').trim(),
  };
  if (!item.cmd) throw new Error('命令内容不能为空');
  list.push(item);
  writeAll(list);
  return item;
}

function update(id, patch) {
  const list = readAll();
  const idx = list.findIndex((c) => c.id === id);
  if (idx === -1) return null;
  if (patch.label !== undefined) list[idx].label = String(patch.label).trim().slice(0, 20) || list[idx].label;
  if (patch.cmd !== undefined) {
    const cmd = String(patch.cmd).trim();
    if (!cmd) throw new Error('命令内容不能为空');
    list[idx].cmd = cmd;
  }
  writeAll(list);
  return list[idx];
}

function remove(id) {
  const list = readAll();
  const next = list.filter((c) => c.id !== id);
  if (next.length === list.length) return false;
  writeAll(next);
  return true;
}

module.exports = { list, create, update, remove, DEFAULTS };
