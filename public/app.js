'use strict';

/* ================= 状态 ================= */

const state = {
  hosts: [],
  commands: [],
  tabs: [],
  activeId: null,
  editingHostId: null,
  editingHost: null,
  bound: false,
  booted: false,
};

let tabSeq = 0;
let reqSeq = 0;

const TERM_THEME = {
  background: '#101317',
  foreground: '#d7dbe4',
  cursor: '#4c9aff',
  cursorAccent: '#101317',
  selectionBackground: 'rgba(76,154,255,0.28)',
  black: '#1f232b',
  red: '#f85149',
  green: '#3fb950',
  yellow: '#d29922',
  blue: '#4c9aff',
  magenta: '#bc8cff',
  cyan: '#39c5cf',
  white: '#d7dbe4',
  brightBlack: '#79828f',
  brightRed: '#ff7b72',
  brightGreen: '#56d364',
  brightYellow: '#e3b341',
  brightBlue: '#79b8ff',
  brightMagenta: '#d2a8ff',
  brightCyan: '#56d4dd',
  brightWhite: '#f0f6fc',
};

const $ = (sel, root = document) => root.querySelector(sel);
const activeTab = () => state.tabs.find((t) => t.id === state.activeId) || null;

/* ================= 启动与锁定 ================= */

async function boot() {
  let st = { initialized: false, unlocked: false };
  try {
    st = await UI.api('/api/vault/status');
  } catch (err) {
    console.error(err);
  }

  if (!st.initialized || !st.unlocked) {
    showLock(st);
  } else {
    enterApp();
  }
  state.booted = true;
}

function showLock(st) {
  document.getElementById('app').hidden = true;
  const screen = document.getElementById('lock-screen');
  screen.hidden = false;

  const init = !st.initialized;
  document.getElementById('lock-title').textContent = init ? '创建主密码' : '解锁配置库';
  document.getElementById('lock-desc').textContent = init
    ? '第一次使用，请设置一个主密码，用于加密服务器密码与私钥'
    : '输入主密码解密已保存的服务器凭据';
  document.getElementById('lock-password2').hidden = !init;
  document.getElementById('lock-submit').textContent = init ? '创建并进入' : '解锁';
  document.getElementById('lock-password').value = '';
  document.getElementById('lock-password2').value = '';
  document.getElementById('lock-error').hidden = true;

  setTimeout(() => document.getElementById('lock-password').focus(), 60);
  screen.dataset.mode = init ? 'init' : 'unlock';
}

document.getElementById('lock-form').onsubmit = async (e) => {
  e.preventDefault();
  const screen = document.getElementById('lock-screen');
  const init = screen.dataset.mode === 'init';
  const pw = document.getElementById('lock-password').value;
  const pw2 = document.getElementById('lock-password2').value;
  const errEl = document.getElementById('lock-error');
  const btn = document.getElementById('lock-submit');

  errEl.hidden = true;

  if (init) {
    if (pw.length < 4) {
      errEl.textContent = '主密码至少 4 位';
      errEl.hidden = false;
      return;
    }
    if (pw !== pw2) {
      errEl.textContent = '两次输入不一致';
      errEl.hidden = false;
      return;
    }
  }

  btn.disabled = true;
  btn.textContent = init ? '创建中…' : '解锁中…';

  try {
    await UI.api(init ? '/api/vault/init' : '/api/vault/unlock', {
      method: 'POST',
      body: { password: pw },
    });
    screen.hidden = true;
    enterApp();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = init ? '创建并进入' : '解锁';
  }
};

async function enterApp() {
  document.getElementById('lock-screen').hidden = true;
  document.getElementById('app').hidden = false;
  bindOnce();
  await Promise.all([loadHosts(), loadCommands()]);
}

async function doLock() {
  try {
    await UI.api('/api/vault/lock', { method: 'POST' });
  } catch (_) {
    /* noop */
  }
  for (const tab of [...state.tabs]) closeTab(tab.id, true);
  document.getElementById('app').hidden = true;
  showLock({ initialized: true, unlocked: false });
}

/* ================= 主机 ================= */

async function loadHosts() {
  try {
    state.hosts = await UI.api('/api/hosts');
  } catch (err) {
    state.hosts = [];
    if (err.locked) return doLock();
    UI.toast('加载主机失败：' + err.message, 'err');
  }
  renderHosts();
}

function renderHosts() {
  const box = $('#host-list');

  if (!state.hosts.length) {
    box.innerHTML = '<p class="empty">还没有主机<br /><span>点右上角 + 添加</span></p>';
    return;
  }

  box.innerHTML = '';
  let lastGroup = null;

  for (const host of state.hosts) {
    if (host.group && host.group !== lastGroup) {
      const title = document.createElement('div');
      title.className = 'group-title';
      title.textContent = host.group;
      box.appendChild(title);
      lastGroup = host.group;
    }

    const item = document.createElement('div');
    item.className = 'host-item';
    item.dataset.id = host.id;

    const dot = document.createElement('span');
    dot.className = 'dot offline';
    dot.dataset.dotFor = host.id;

    const meta = document.createElement('div');
    meta.className = 'meta';

    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = host.name;

    const addr = document.createElement('div');
    addr.className = 'addr';
    addr.textContent = `${host.username}@${host.host}:${host.port}`;

    meta.append(name, addr);

    const ops = document.createElement('div');
    ops.className = 'host-ops';

    const editBtn = document.createElement('button');
    editBtn.title = '编辑主机';
    editBtn.textContent = '✎';
    editBtn.onclick = (e) => {
      e.stopPropagation();
      openHostModal(host);
    };

    const delBtn = document.createElement('button');
    delBtn.className = 'del';
    delBtn.title = '删除主机';
    delBtn.textContent = '×';
    delBtn.onclick = async (e) => {
      e.stopPropagation();
      const ok = await UI.askConfirm('删除主机', `确定删除「${host.name}」？保存的凭据会一并移除。`, '删除');
      if (!ok) return;
      try {
        await UI.api(`/api/hosts/${host.id}`, { method: 'DELETE' });
        UI.toast('主机已删除', 'ok');
        await loadHosts();
      } catch (err) {
        UI.toast('删除失败：' + err.message, 'err');
      }
    };

    ops.append(editBtn, delBtn);
    item.append(dot, meta, ops);
    item.onclick = () => openHost(host);
    box.appendChild(item);
  }

  refreshDots();
}

function refreshDots() {
  for (const host of state.hosts) {
    const dot = document.querySelector(`[data-dot-for="${host.id}"]`);
    if (!dot) continue;
    const tabs = state.tabs.filter((t) => t.host.id === host.id);
    let cls = 'offline';
    if (tabs.some((t) => t.status === 'ready')) cls = 'online';
    else if (tabs.some((t) => t.status === 'connecting')) cls = 'warn';
    dot.className = 'dot ' + cls;
  }
}

function openHost(host) {
  const needSecret =
    (host.authType === 'password' && !host.hasPassword) ||
    (host.authType === 'key' && !host.hasKey);

  if (needSecret) {
    openHostModal(host);
    return;
  }

  // 同一主机已有标签就复用，避免重复建连把服务器并发会话打满
  const existing = state.tabs.find((t) => t.host.id && t.host.id === host.id);
  if (existing) {
    activate(existing.id);
    if (existing.status === 'closed') reconnect(existing, true);
    return;
  }

  openSession(host);
}

/* ================= 主机表单 ================= */

function openHostModal(host) {
  state.editingHostId = host ? host.id : null;
  state.editingHost = host || null;

  const form = $('#host-form');
  const el = form.elements;
  form.reset();

  $('#host-form-title').textContent = host ? `编辑 ${host.name}` : '新建主机';
  $('#host-submit').textContent = host ? '保存并连接' : '连接';
  $('#btn-host-delete').hidden = !host;
  $('#host-error').hidden = true;

  if (host) {
    el.name.value = host.name || '';
    el.host.value = host.host || '';
    el.port.value = host.port || 22;
    el.username.value = host.username || '';
    el.group.value = host.group || '';
    const radio = form.querySelector(`input[name="authType"][value="${host.authType}"]`);
    if (radio) radio.checked = true;
    el.save.checked = true;
  } else {
    el.save.checked = true;
  }

  syncAuthFields();
  UI.open('modal-host');
  setTimeout(() => el.host.focus(), 40);
}

function syncAuthFields() {
  const form = $('#host-form');
  const type = form.querySelector('input[name="authType"]:checked').value;
  for (const el of form.querySelectorAll('[data-auth]')) {
    el.hidden = el.dataset.auth !== type;
  }
}

$('#host-form').querySelectorAll('input[name="authType"]').forEach((r) => {
  r.onchange = syncAuthFields;
});

$('#btn-host-delete').onclick = async () => {
  if (!state.editingHostId) return;
  const ok = await UI.askConfirm('删除主机', '确定删除这台主机？保存的凭据会一并移除。', '删除');
  if (!ok) return;
  try {
    await UI.api(`/api/hosts/${state.editingHostId}`, { method: 'DELETE' });
    UI.close('modal-host');
    UI.toast('主机已删除', 'ok');
    await loadHosts();
  } catch (err) {
    UI.toast('删除失败：' + err.message, 'err');
  }
};

$('#host-form').onsubmit = async (e) => {
  e.preventDefault();
  const form = $('#host-form');
  const fd = new FormData(form);
  const errEl = $('#host-error');
  errEl.hidden = true;

  const payload = {
    name: (fd.get('name') || '').trim(),
    host: (fd.get('host') || '').trim(),
    port: Number(fd.get('port')) || 22,
    username: (fd.get('username') || '').trim(),
    group: (fd.get('group') || '').trim(),
    authType: fd.get('authType'),
    password: fd.get('password') || '',
    privateKey: fd.get('privateKey') || '',
    passphrase: fd.get('passphrase') || '',
  };
  const shouldSave = fd.get('save') === 'on';
  const isEdit = Boolean(state.editingHostId);

  if (!payload.host || !payload.username) {
    errEl.textContent = '地址和用户名必填';
    errEl.hidden = false;
    return;
  }

  const prev = state.editingHost || {};
  if (payload.authType === 'password' && !payload.password && !prev.hasPassword && !isEdit) {
    errEl.textContent = '请输入登录密码';
    errEl.hidden = false;
    return;
  }
  if (payload.authType === 'key' && !payload.privateKey && !prev.hasKey && !isEdit) {
    errEl.textContent = '请粘贴私钥内容';
    errEl.hidden = false;
    return;
  }

  let resultHost = { ...payload, name: payload.name || payload.host, id: null };

  if (shouldSave || isEdit) {
    try {
      const url = isEdit ? `/api/hosts/${state.editingHostId}` : '/api/hosts';
      const saved = await UI.api(url, { method: isEdit ? 'PUT' : 'POST', body: payload });
      resultHost = { ...payload, ...saved, id: saved.id };
      await loadHosts();
    } catch (err) {
      if (err.locked) return doLock();
      errEl.textContent = err.message;
      errEl.hidden = false;
      return;
    }
  }

  UI.close('modal-host');
  openSession(resultHost);
};

/* ================= 会话 ================= */

function openSession(host) {
  const id = ++tabSeq;

  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  tabEl.innerHTML =
    '<span class="dot offline"></span><span class="tab-label"></span>' +
    '<span class="tab-retry" title="重新连接" hidden>↻</span>' +
    '<button class="tab-close" title="关闭">×</button>';
  tabEl.querySelector('.tab-label').textContent = host.name;
  tabEl.querySelector('.tab-close').onclick = (e) => {
    e.stopPropagation();
    closeTab(id);
  };
  tabEl.querySelector('.tab-retry').onclick = (e) => {
    e.stopPropagation();
    const tab = state.tabs.find((t) => t.id === id);
    if (tab) reconnect(tab, true);
  };
  tabEl.onclick = () => activate(id);

  const placeholder = $('.tab.placeholder');
  if (placeholder) placeholder.remove();
  $('#tabs').appendChild(tabEl);

  const paneEl = document.createElement('div');
  paneEl.className = 'pane';
  const termWrap = document.createElement('div');
  termWrap.className = 'term-wrap';
  const splitterEl = document.createElement('div');
  splitterEl.className = 'pane-splitter';
  splitterEl.title = '拖动调整宽度';
  paneEl.append(termWrap, splitterEl);
  $('#panes').appendChild(paneEl);

  const term = new Terminal({
    fontSize: 13,
    fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
    cursorBlink: true,
    lineHeight: 1.25,
    scrollback: 8000,
    theme: TERM_THEME,
  });
  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(termWrap);

  const tab = {
    id,
    host,
    term,
    fitAddon,
    paneEl,
    termWrap,
    splitterEl,
    tabEl,
    ws: null,
    status: 'connecting',
    fingerprint: '',
    view: window.innerWidth >= 1080 ? 'split' : 'term',
    pending: new Map(),
    retries: 0,
    flap: 0,
    autoReconnect: true,
    cmdBuffer: '',
    cmdDirty: false,
    pendingCd: '',
    cwdSeq: 0,
    syncCwd: true,
    syncSeq: 0,
    syncBusy: false,
    syncNext: null,
    cwd: null,
    home: null,
  };

  tab.sftp = new SftpPanel(tab);
  paneEl.appendChild(tab.sftp.el);

  // 恢复上次拖拽的宽度
  const savedWidth = Number(localStorage.getItem('sftp-width'));
  const initWidth = savedWidth > 220 ? savedWidth : Math.min(480, Math.round(window.innerWidth * 0.36));
  tab.sftp.setWidth(initWidth);

  splitterEl.addEventListener('mousedown', (e) => startSplitDrag(tab, e));

  tab.request = (type, data) => wsRequest(tab, type, data);

  state.tabs.push(tab);

  term.onData((data) => {
    trackTyping(tab, data);
    send(tab, { t: 'i', d: data });
  });
  term.onResize(({ cols, rows }) => send(tab, { t: 'r', d: [cols, rows] }));

  // 远端若配置了 OSC 7（部分发行版默认开启），直接拿到精确工作目录
  if (term.parser && typeof term.parser.registerOscHandler === 'function') {
    term.parser.registerOscHandler(7, (payload) => {
      const m = String(payload).match(/^file:\/\/[^/]*(\/.*)$/);
      if (m) {
        try {
          const dir = decodeURIComponent(m[1]);
          tab.cwd = dir;
          syncPanelTo(tab, dir);
        } catch (_) {
          /* 编码异常，忽略 */
        }
      }
      return true;
    });
  }

  connect(tab);
  activate(id);
  refreshDots();
  return tab;
}

function send(tab, payload) {
  if (tab.ws && tab.ws.readyState === 1) tab.ws.send(JSON.stringify(payload));
}

function wsRequest(tab, type, data) {
  return new Promise((resolve, reject) => {
    if (!tab.ws || tab.ws.readyState !== 1) {
      return reject(new Error('SSH 连接尚未就绪'));
    }
    const reqId = ++reqSeq;
    tab.pending.set(reqId, { resolve, reject });
    tab.ws.send(JSON.stringify({ t: type, reqId, d: data || {} }));
    setTimeout(() => {
      if (tab.pending.has(reqId)) {
        tab.pending.delete(reqId);
        reject(new Error('操作超时'));
      }
    }, 20000);
  });
}

/* ---------------- 终端与文件面板联动 ---------------- */

/** 逐字符跟踪用户键入，攒出完整命令行 */
function trackTyping(tab, data) {
  for (const ch of data) {
    if (ch === '\r' || ch === '\n') {
      const line = tab.cmdBuffer;
      tab.cmdBuffer = '';
      handleCommandLine(tab, line);
      continue;
    }

    if (ch === '\x7f' || ch === '\b') {
      tab.cmdBuffer = tab.cmdBuffer.slice(0, -1);
      continue;
    }

    if (ch === '\x03' || ch === '\x15' || ch === '\x0c') {
      // Ctrl+C / Ctrl+U / Ctrl+L：整行作废
      tab.cmdBuffer = '';
      continue;
    }

    if (ch === '\x1b') {
      // 方向键翻历史、光标移动等，无法还原真实行内容，标记不可靠
      tab.cmdBuffer = '';
      tab.cmdDirty = true;
      continue;
    }

    if (ch === '\t') {
      // Tab 补全由远端回填，我们只能看到补全前的片段；
      // 不标记作废，交给 syncPanelTo 里的前缀匹配兜底
      continue;
    }

    if (ch >= ' ') tab.cmdBuffer += ch;
  }
}

/** 从一行命令里提取 cd 的目标；返回 null 表示不是切换目录 */
function extractCdTarget(line) {
  const text = String(line).trim();
  if (!text) return null;

  const m = text.match(/(?:^|[;&|]\s*)cd(?:\s+(.+?))?(?=\s*(?:[;&|]|$))/);
  if (!m) return null;

  const arg = (m[1] || '').trim();
  return arg || '~';
}

function normalizeRemotePath(p) {
  const isAbs = p.startsWith('/');
  const parts = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  const joined = parts.join('/');
  return isAbs ? '/' + joined : joined || '.';
}

function resolveRemotePath(raw, cwd, home) {
  let p = String(raw).trim();
  if (!p) return null;

  // 去掉包裹的引号
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }

  if (p === '~') return home || null;
  if (p.startsWith('~/')) return home ? normalizeRemotePath(home + '/' + p.slice(2)) : null;
  if (p === '-') return null; // cd - 依赖远端 OLDPWD，无法准确推断
  if (p.startsWith('/')) return normalizeRemotePath(p);
  if (!cwd) return null;
  return normalizeRemotePath(cwd + '/' + p);
}

function handleCommandLine(tab, line) {
  if (tab.cmdDirty) {
    tab.cmdDirty = false;
    return;
  }
  const target = extractCdTarget(line);
  if (!target) return;

  // 绝对路径（/x、~）不依赖基准目录，任何时候都能直接算；
  // 只有相对路径才需要 cwd，此时若基准还没到位就先暂存，等目录信息回来再补算
  const base = tab.cwd || tab.home;
  const path = resolveRemotePath(target, base, tab.home);
  if (!path) {
    tab.pendingCd = line;
    return;
  }

  // 乐观更新：远端 list 有几百毫秒往返，如果等结果回来才写 cwd，
  // 连续敲相对路径的 cd 会全部按旧目录去解析，一旦第一次算错，后面全错
  const prevCwd = tab.cwd;
  tab.cwd = path;
  tab.cwdSeq++; // 让还在途中的面板请求作废，别把终端算好的 cwd 覆盖回旧值
  syncPanelTo(tab, path, target, prevCwd);
}

/** 目录信息到位后，补算之前在“基准未知”时被暂存的 cd */
function replayPendingCd(tab) {
  const line = tab.pendingCd;
  if (!line) return;
  tab.pendingCd = '';
  handleCommandLine(tab, line);
}

/**
 * 目录不存在时的兜底：把最后一段当前缀，在远端列目录里找唯一匹配。
 * 主要用来处理 Tab 补全——我们只看到 "cd ho"，远端实际补成了 "cd home"。
 */
async function resolveByPrefix(tab, rawArg, baseCwd) {
  let p = String(rawArg).trim();
  if (!p || p === '-' || p === '~') return null;
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  // 末尾斜杠不影响前缀匹配：`cd home/` 的前缀依然是 home
  p = p.replace(/\/+$/, '');
  if (!p) return null;

  let dirPart = '';
  const slash = p.lastIndexOf('/');
  if (slash >= 0) {
    dirPart = p.slice(0, slash + 1);
    p = p.slice(slash + 1);
  }
  if (!p) return null;

  const baseDir = resolveRemotePath(dirPart || '.', baseCwd || tab.home, tab.home);
  if (!baseDir) return null;

  try {
    const res = await tab.request('sftp:list', { path: baseDir });
    const matches = res.entries.filter((e) => e.isDir && e.name.startsWith(p));
    if (matches.length === 1) return matches[0].path;
  } catch (_) {
    /* 父目录也读不到，放弃 */
  }
  return null;
}

function applyDir(tab, res) {
  tab.cwd = res.path;
  tab.cwdSeq++; // 远端已确认的目录，优先级高于任何在途请求
  if (res.home) tab.home = res.home;
  if (tab.sftp) tab.sftp.setDir(res.path, res.entries);
  replayPendingCd(tab);
}

/** 让右侧文件面板跳到指定目录；失败则尝试前缀匹配，仍失败就静默保持原状 */
function syncPanelTo(tab, path, rawArg, prevCwd) {
  if (!tab.syncCwd || !tab.host.id) return;
  if (!tab.ws || tab.ws.readyState !== 1) return;

  // 上一次请求还在路上：只记下最新目标，中间目录反正用户也看不到，
  // 否则连打几个 cd 会让请求排队，最后一条要等好几秒
  if (tab.syncBusy) {
    tab.syncNext = { path, rawArg, prevCwd };
    if (tab.sftp) tab.sftp.setPending(path);
    // 让在途请求的结果作废：它返回的是中间目录，不能覆盖这里的乐观 cwd
    tab.syncSeq++;
    return;
  }
  runSync(tab, path, rawArg, prevCwd);
}

async function runSync(tab, path, rawArg, prevCwd) {
  tab.syncBusy = true;
  try {
    await doSync(tab, path, rawArg, prevCwd);
  } finally {
    tab.syncBusy = false;
  }

  const next = tab.syncNext;
  if (next) {
    tab.syncNext = null;
    if (!tab.syncCwd || !tab.ws || tab.ws.readyState !== 1) return;
    runSync(tab, next.path, next.rawArg, next.prevCwd);
  }
}

async function doSync(tab, path, rawArg, prevCwd) {
  const seq = ++tab.syncSeq;

  // 远端返回前先把面包屑指到目标，否则用户会看到「cd 了但面板没动」
  if (tab.sftp) tab.sftp.setPending(path);

  try {
    const res = await tab.request('sftp:list', { path });
    if (seq === tab.syncSeq) applyDir(tab, res);
    return;
  } catch (_) {
    /* 落到前缀匹配 */
  }

  if (rawArg) {
    const guess = await resolveByPrefix(tab, rawArg, prevCwd);
    if (guess && seq === tab.syncSeq) {
      try {
        const res = await tab.request('sftp:list', { path: guess });
        if (seq === tab.syncSeq) applyDir(tab, res);
        return;
      } catch (_) {
        /* 仍然失败，往下走回滚 */
      }
    }
  }

  // 彻底失败（目录不存在 / cd 本来就没成功）：把乐观更新回滚，
  // 否则下一步会继续按一个不存在的目录去解析相对路径
  if (seq === tab.syncSeq) {
    tab.cwd = prevCwd;
    if (tab.sftp) tab.sftp.clearPending();
  }
}

/** 程序化下发命令（快捷按钮、面板反向同步），同时更新联动状态 */
function sendCommand(tab, cmd) {
  if (!tab || tab.status !== 'ready') return false;
  send(tab, { t: 'i', d: cmd + '\r' });
  handleCommandLine(tab, cmd);
  return true;
}

function connect(tab) {
  // 重连前先关掉上一条 WebSocket，否则每次重连都留一个半开连接
  if (tab.ws && tab.ws.readyState <= 1) {
    const old = tab.ws;
    tab.ws = null;
    old.onopen = old.onmessage = old.onerror = old.onclose = null;
    try { old.close(); } catch (_) { /* 已经关了 */ }
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  tab.ws = ws;
  tab.status = 'connecting';
  tab.tabEl.querySelector('.tab-retry').hidden = true;
  updateTabDot(tab);

  ws.onopen = () => {
    const payload = { t: 'connect', cols: tab.term.cols, rows: tab.term.rows };
    if (tab.host.id) {
      payload.hostId = tab.host.id;
    } else {
      Object.assign(payload, {
        host: tab.host.host,
        port: tab.host.port,
        username: tab.host.username,
        authType: tab.host.authType,
        password: tab.host.password,
        privateKey: tab.host.privateKey,
        passphrase: tab.host.passphrase,
      });
    }
    ws.send(JSON.stringify(payload));
  };

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (_) {
      return;
    }

    if (msg.reqId && tab.pending.has(msg.reqId)) {
      const { resolve, reject } = tab.pending.get(msg.reqId);
      tab.pending.delete(msg.reqId);
      if (msg.t === 'err') reject(new Error(msg.d || '操作失败'));
      else resolve(msg.d);
      return;
    }

    if (msg.t === 'ready') {
      tab.status = 'ready';
      tab.retries = 0;
      updateTabDot(tab);
      tab.term.write('\x1b[32m● 已连接\x1b[0m \x1b[90m' + msg.d.target + '\x1b[0m\r\n');
      refreshDots();
      if (tab.view !== 'term') tab.sftp.setVisible(true);
      return;
    }

    if (msg.t === 'o') {
      tab.term.write(base64ToBytes(msg.d));
      return;
    }

    if (msg.t === 'fingerprint') {
      tab.fingerprint = msg.d;
      tab.tabEl.title = '主机指纹 ' + msg.d;
      if (tab.host.fingerprint && tab.host.fingerprint !== msg.d) {
        tab.term.write(
          '\r\n\x1b[31m⚠ 主机指纹已变化！\x1b[0m\r\n' +
            '\x1b[90m上次: ' + tab.host.fingerprint + '\x1b[0m\r\n' +
            '\x1b[90m本次: ' + msg.d + '\x1b[0m\r\n' +
            '\x1b[33m若非你主动更换了服务器密钥，可能存在中间人攻击，请立即断开。\x1b[0m\r\n'
        );
      } else if (!tab.host.fingerprint && tab.host.id) {
        UI.api(`/api/hosts/${tab.host.id}`, { method: 'PUT', body: { fingerprint: msg.d } })
          .then(() => {
            tab.host.fingerprint = msg.d;
            loadHosts();
          })
          .catch(() => {});
      }
      return;
    }

    if (msg.t === 'x') {
      tab.status = 'closed';
      updateTabDot(tab);

      // 服务端重启过、配置库已锁定：直接拉回锁屏，别让用户以为密码错了
      if (msg.d && msg.d.locked) {
        tab.term.write('\r\n\x1b[33m[需要解锁] 配置库已锁定\x1b[0m\r\n');
        UI.toast('配置库已锁定，请重新输入主密码', 'err');
        setTimeout(() => doLock(), 400);
        return;
      }

      const reason = (msg.d && msg.d.reason) || '连接已断开';
      const elapsed = Number(msg.d && msg.d.elapsed) || 0;
      tab.term.write(`\r\n\x1b[31m[会话结束] ${reason}\x1b[0m\r\n`);
      if (elapsed) {
        tab.term.write(`\x1b[90m会话存活 ${(elapsed / 1000).toFixed(1)} 秒\x1b[0m\r\n`);
      }

      // 连上就被断开的"抖动"计数，避免无限重连刷屏
      if (elapsed && elapsed < 5000) tab.flap = (tab.flap || 0) + 1;
      else tab.flap = 0;

      refreshDots();
      scheduleReconnect(tab, reason);
    }
  };

  ws.onclose = () => {
    if (tab.status === 'ready' || tab.status === 'connecting') {
      tab.status = 'closed';
      updateTabDot(tab);
      tab.term.write('\r\n\x1b[33m[连接已断开]\x1b[0m\r\n');
      refreshDots();
      scheduleReconnect(tab, '连接已断开');
    }
    for (const [, p] of tab.pending) p.reject(new Error('连接已断开'));
    tab.pending.clear();
  };

  ws.onerror = () => {
    tab.term.write('\r\n\x1b[31m[网络错误] 无法连接本地服务\x1b[0m\r\n');
  };
}

function scheduleReconnect(tab, reason) {
  if (!tab.autoReconnect) {
    tab.tabEl.querySelector('.tab-retry').hidden = false;
    return;
  }

  // 连续两次"连上就断"，说明不是网络抖动，而是服务器或账号侧的限制，停下来交给用户判断
  if (tab.flap >= 2) {
    tab.autoReconnect = false;
    tab.tabEl.querySelector('.tab-retry').hidden = false;
    tab.term.write(
      '\x1b[33m● 连续多次刚建立连接就被服务器断开，已停止自动重连。\x1b[0m\r\n' +
        '\x1b[90m排查方向：\x1b[0m\r\n' +
        '\x1b[90m  · 服务器 sshd 的 MaxSessions / MaxStartups 是否过小（多开窗口时容易触发）\x1b[0m\r\n' +
        '\x1b[90m  · 该账号是否被限制登录来源或并发数（如阿里云安全组、PAM、云锁类软件）\x1b[0m\r\n' +
        '\x1b[90m  · 同一账号是否已在别处保持大量会话\x1b[0m\r\n' +
        '\x1b[90m修正后点右上角 ↻ 手动重连。\x1b[0m\r\n'
    );
    return;
  }

  if (tab.retries >= 3) {
    tab.tabEl.querySelector('.tab-retry').hidden = false;
    tab.term.write('\x1b[90m自动重连已达上限，点标签上的 ↻ 可手动重试。\x1b[0m\r\n');
    return;
  }

  const delay = 1000 * Math.pow(2, tab.retries);
  tab.retries++;
  tab.term.write(`\x1b[90m${Math.round(delay / 1000)} 秒后自动重连（第 ${tab.retries} 次）…\x1b[0m\r\n`);
  tab.reconnectTimer = setTimeout(() => {
    if (!state.tabs.includes(tab)) return;
    reconnect(tab);
  }, delay);
}

function reconnect(tab, manual = false) {
  if (tab.reconnectTimer) clearTimeout(tab.reconnectTimer);
  tab.reconnectTimer = null;
  tab.autoReconnect = true;
  tab.retries = 0;
  if (manual) tab.flap = 0;
  if (tab.ws) {
    try {
      tab.ws.close();
    } catch (_) {
      /* noop */
    }
  }
  tab.term.write('\r\n\x1b[90m--- 正在重新连接 ---\x1b[0m\r\n');
  connect(tab);
}

function updateTabDot(tab) {
  const dot = tab.tabEl.querySelector('.dot');
  if (!dot) return;
  dot.className =
    'dot ' + (tab.status === 'ready' ? 'online' : tab.status === 'connecting' ? 'warn' : 'offline');
}

function activate(id) {
  state.activeId = id;
  for (const tab of state.tabs) {
    const on = tab.id === id;
    tab.tabEl.classList.toggle('active', on);
    tab.paneEl.classList.toggle('active', on);
  }

  for (const item of document.querySelectorAll('.host-item')) item.classList.remove('active');
  const tab = state.tabs.find((t) => t.id === id);
  if (!tab) return;

  const item = document.querySelector(`.host-item[data-id="${tab.host.id}"]`);
  if (item) item.classList.add('active');

  updateViewSwitch();
  applyView(tab, tab.view);
}

function closeTab(id, silent = false) {
  const idx = state.tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const tab = state.tabs[idx];

  tab.autoReconnect = false;
  if (tab.reconnectTimer) clearTimeout(tab.reconnectTimer);
  send(tab, { t: 'c' });
  try {
    tab.ws && tab.ws.close();
  } catch (_) {
    /* noop */
  }
  for (const [, p] of tab.pending) p.reject(new Error('会话已关闭'));
  tab.pending.clear();

  tab.term.dispose();
  tab.tabEl.remove();
  tab.paneEl.remove();
  state.tabs.splice(idx, 1);

  if (state.activeId === id) {
    const next = state.tabs[Math.max(0, idx - 1)];
    if (next) activate(next.id);
    else {
      state.activeId = null;
      updateViewSwitch();
      if (!state.tabs.length && !silent) {
        const ph = document.createElement('div');
        ph.className = 'tab placeholder';
        ph.textContent = '选择左侧主机开始连接';
        $('#tabs').appendChild(ph);
      }
    }
  }
  refreshDots();
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* ================= 终端 / 文件 视图切换 ================= */

function updateViewSwitch() {
  const tab = activeTab();
  const bar = $('#tabs');
  let sw = bar.querySelector('.view-switch');

  if (!tab) {
    if (sw) sw.remove();
    return;
  }

  if (!sw) {
    sw = document.createElement('div');
    sw.className = 'view-switch';
    sw.innerHTML =
      '<button data-view="term">终端</button>' +
      '<button data-view="split">分屏</button>' +
      '<button data-view="files">文件</button>';
    for (const btn of sw.querySelectorAll('button')) {
      btn.onclick = () => setView(btn.dataset.view);
    }
    bar.appendChild(sw);
  }

  for (const btn of sw.querySelectorAll('button')) {
    btn.classList.toggle('active', btn.dataset.view === tab.view);
  }
}

function setView(view) {
  const tab = activeTab();
  if (!tab) return;
  applyView(tab, view);
}

function applyView(tab, view) {
  tab.view = view;
  const showTerm = view !== 'files';
  const showFiles = view !== 'term';

  tab.termWrap.style.display = showTerm ? '' : 'none';
  tab.splitterEl.style.display = view === 'split' ? '' : 'none';
  tab.sftp.setVisible(showFiles);

  if (view === 'files') {
    // 独占整块区域
    tab.sftp.el.style.flex = '1';
    tab.sftp.el.style.width = 'auto';
  } else if (showFiles) {
    tab.sftp.el.style.flex = 'none';
    tab.sftp.setWidth(tab.sftp.width || 480);
  }

  if (tab.id === state.activeId) updateViewSwitch();

  if (showTerm) {
    requestAnimationFrame(() => {
      try {
        tab.fitAddon.fit();
      } catch (_) {
        /* noop */
      }
      tab.term.focus();
    });
  }
}

/* 分屏拖拽 */
let splitDrag = null;
let fitFrame = null;

function startSplitDrag(tab, e) {
  e.preventDefault();
  splitDrag = { tab, startX: e.clientX, startWidth: tab.sftp.el.offsetWidth };
  tab.splitterEl.classList.add('dragging');
  document.body.style.cursor = 'col-resize';
  document.body.style.userSelect = 'none';
}

function onSplitMove(e) {
  if (!splitDrag) return;
  const delta = splitDrag.startX - e.clientX;
  const max = Math.max(280, window.innerWidth - 420);
  const width = Math.max(260, Math.min(splitDrag.startWidth + delta, max));
  splitDrag.tab.sftp.setWidth(width);

  // 拖动时终端宽度变了，用 rAF 节流重算 cols
  if (fitFrame) return;
  fitFrame = requestAnimationFrame(() => {
    fitFrame = null;
    if (splitDrag) {
      try {
        splitDrag.tab.fitAddon.fit();
      } catch (_) {
        /* noop */
      }
    }
  });
}

function onSplitUp() {
  if (!splitDrag) return;
  const width = splitDrag.tab.sftp.el.offsetWidth;
  splitDrag.tab.splitterEl.classList.remove('dragging');
  document.body.style.cursor = '';
  document.body.style.userSelect = '';
  localStorage.setItem('sftp-width', String(width));
  splitDrag = null;
}

/* ================= 快捷命令 ================= */

async function loadCommands() {
  try {
    state.commands = await UI.api('/api/commands');
  } catch (err) {
    state.commands = [];
  }
  renderQuickbar();
  renderCmdManage();
}

function renderQuickbar() {
  const box = $('#quick-list');
  box.innerHTML = '';
  for (const cmd of state.commands) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.textContent = cmd.label;
    chip.title = cmd.cmd;
    chip.onclick = () => runQuick(cmd);
    box.appendChild(chip);
  }
}

function runQuick(cmd) {
  const tab = activeTab();
  if (!tab) {
    UI.toast('请先打开一个会话', 'err');
    return;
  }
  if (tab.view === 'files') setView('split');
  if (tab.status !== 'ready') {
    UI.toast('会话未连接，无法执行', 'err');
    return;
  }
  sendCommand(tab, cmd.cmd);
  tab.term.focus();
}

function renderCmdManage() {
  const box = $('#cmd-manage-list');
  box.innerHTML = '';

  if (!state.commands.length) {
    box.innerHTML = '<p class="empty">还没有命令<br /><span>点上方按钮添加</span></p>';
    return;
  }

  for (const cmd of state.commands) {
    const item = document.createElement('div');
    item.className = 'cmd-item';

    const text = document.createElement('div');
    text.className = 'cmd-text';
    const label = document.createElement('div');
    label.className = 'cmd-label';
    label.textContent = cmd.label;
    const body = document.createElement('div');
    body.className = 'cmd-body';
    body.textContent = cmd.cmd;
    text.append(label, body);

    const ops = document.createElement('div');
    ops.className = 'host-ops';
    ops.style.opacity = '1';

    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '×';
    del.title = '删除命令';
    del.onclick = async (e) => {
      e.stopPropagation();
      const ok = await UI.askConfirm('删除命令', `确定删除「${cmd.label}」？`, '删除');
      if (!ok) return;
      try {
        await UI.api(`/api/commands/${cmd.id}`, { method: 'DELETE' });
        await loadCommands();
      } catch (err) {
        UI.toast('删除失败：' + err.message, 'err');
      }
    };

    ops.append(del);
    item.append(text, ops);
    item.onclick = () => editCommand(cmd);
    box.appendChild(item);
  }
}

async function editCommand(cmd) {
  const label = await UI.askInput('编辑命令', '名称', cmd.label);
  if (!label) return;
  const body = await UI.askInput('编辑命令', '命令内容', cmd.cmd);
  if (!body) return;
  try {
    await UI.api(`/api/commands/${cmd.id}`, { method: 'PUT', body: { label, cmd: body } });
    await loadCommands();
    UI.toast('已保存', 'ok');
  } catch (err) {
    UI.toast('保存失败：' + err.message, 'err');
  }
}

async function addCommand() {
  const label = await UI.askInput('新建快捷命令', '名称', '', '看日志');
  if (!label) return;
  const body = await UI.askInput('新建快捷命令', '命令内容', '', 'tail -n 100 /var/log/syslog');
  if (!body) return;
  try {
    await UI.api('/api/commands', { method: 'POST', body: { label, cmd: body } });
    await loadCommands();
    UI.toast('命令已添加', 'ok');
  } catch (err) {
    UI.toast('添加失败：' + err.message, 'err');
  }
}

/* ================= 批量执行 ================= */

function openBatch() {
  if (!state.hosts.length) {
    UI.toast('先添加至少一台主机', 'err');
    return;
  }

  const box = $('#batch-hosts');
  box.innerHTML = '';
  for (const host of state.hosts) {
    const row = document.createElement('label');
    row.className = 'batch-host';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = host.id;
    const info = document.createElement('div');
    info.innerHTML =
      '<div>' + host.name + '</div><div class="bh-addr">' + host.username + '@' + host.host + '</div>';
    row.append(cb, info);
    box.appendChild(row);
  }

  $('#batch-results').innerHTML = '';
  $('#batch-hint').textContent = '选择主机后执行';
  if (!document.getElementById('batch-cmd').value && state.commands.length) {
    document.getElementById('batch-cmd').value = state.commands[0].cmd;
  }
  UI.open('modal-batch');
}

async function runBatch() {
  const ids = [...document.querySelectorAll('#batch-hosts input:checked')].map((c) => c.value);
  const cmd = document.getElementById('batch-cmd').value.trim();

  if (!ids.length) {
    UI.toast('请至少勾选一台主机', 'err');
    return;
  }
  if (!cmd) {
    UI.toast('命令不能为空', 'err');
    return;
  }

  const btn = document.getElementById('batch-run');
  btn.disabled = true;
  $('#batch-hint').textContent = `正在 ${ids.length} 台主机上执行…`;
  const results = $('#batch-results');
  results.innerHTML = '';

  try {
    const list = await UI.api('/api/exec', { method: 'POST', body: { hostIds: ids, cmd } });

    for (const r of list) {
      const card = document.createElement('div');
      card.className = 'batch-result';

      const head = document.createElement('div');
      head.className = 'br-head';
      const nameEl = document.createElement('span');
      nameEl.textContent = r.name || r.hostId;
      const codeEl = document.createElement('span');
      codeEl.className = 'code';
      codeEl.textContent = r.error ? '失败' : `退出码 ${r.code}`;
      if (r.error) codeEl.style.color = 'var(--err)';
      head.append(nameEl, codeEl);

      const pre = document.createElement('pre');
      pre.textContent = r.error ? r.error : r.stdout + (r.stderr ? '\n' + r.stderr : '') || '(无输出)';

      card.append(head, pre);
      results.appendChild(card);
    }

    $('#batch-hint').textContent = `完成，共 ${list.length} 台`;
  } catch (err) {
    $('#batch-hint').textContent = '执行失败';
    if (err.locked) return doLock();
    UI.toast(err.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

/* ================= 修改主密码 ================= */

$('#password-form').onsubmit = async (e) => {
  e.preventDefault();
  const form = e.target;
  const fd = new FormData(form);
  const errEl = $('#password-error');
  errEl.hidden = true;

  const oldPassword = fd.get('oldPassword');
  const newPassword = fd.get('newPassword');
  const confirmPassword = fd.get('confirmPassword');

  if (newPassword !== confirmPassword) {
    errEl.textContent = '两次输入的新密码不一致';
    errEl.hidden = false;
    return;
  }

  try {
    await UI.api('/api/vault/change-password', {
      method: 'POST',
      body: { oldPassword, newPassword },
    });
    form.reset();
    UI.close('modal-password');
    UI.toast('主密码已修改', 'ok');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
};

/* ================= 事件绑定 ================= */

function bindOnce() {
  if (state.bound) return;
  state.bound = true;

  $('#btn-add').onclick = () => openHostModal(null);
  $('#btn-add-cmd').onclick = addCommand;
  $('#btn-edit-cmds').onclick = () => switchSide('cmds');
  $('#btn-batch').onclick = openBatch;
  $('#batch-run').onclick = runBatch;
  $('#btn-lock').onclick = async () => {
    const ok = await UI.askConfirm('锁定配置库', '锁定后需要重新输入主密码，所有会话将断开。', '锁定');
    if (ok) doLock();
  };
  $('#btn-change-pw').onclick = () => {
    $('#password-form').reset();
    $('#password-error').hidden = true;
    UI.open('modal-password');
  };

  for (const btn of document.querySelectorAll('.side-switch button')) {
    btn.onclick = () => switchSide(btn.dataset.side);
  }

  $('#file-save').onclick = () => {
    const tab = activeTab();
    if (tab) tab.sftp.saveEdit();
  };

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      const tab = activeTab();
      if (tab && tab.view !== 'files') {
        try {
          tab.fitAddon.fit();
        } catch (_) {
          /* noop */
        }
      }
    }, 80);
  });

  window.addEventListener('mousemove', onSplitMove);
  window.addEventListener('mouseup', onSplitUp);
}

function switchSide(view) {
  for (const btn of document.querySelectorAll('.side-switch button')) {
    btn.classList.toggle('active', btn.dataset.side === view);
  }
  $('#host-list').hidden = view !== 'hosts';
  $('#cmd-view').hidden = view !== 'cmds';
  if (view === 'cmds') renderCmdManage();
}

/* ================= 启动 ================= */

boot();
