'use strict';

/** 单会话的文件面板：浏览 / 上传 / 下载 / 重命名 / 删除 / 在线编辑 */

const ICONS = {
  dir: '▸',
  file: '·',
  up: '↑',
};

function formatSize(bytes) {
  if (bytes === null || bytes === undefined) return '';
  if (bytes < 1024) return bytes + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return value.toFixed(value >= 10 ? 0 : 1) + ' ' + units[i];
}

function formatTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  // 同一年省掉年份，窄面板里才放得下
  const datePart =
    d.getFullYear() === now.getFullYear()
      ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      : `${String(d.getFullYear()).slice(2)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${datePart} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

class SftpPanel {
  constructor(tab) {
    this.tab = tab;
    this.cwd = null;
    this.home = null;
    this.entries = [];
    this.loaded = false;
    this.loading = false;
    this.pendingPath = null;
    this.editing = null;

    this.el = document.createElement('div');
    this.el.className = 'sftp';
    this.el.hidden = true;
    this.build();

    // 面板变窄时自动收起次要列
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(() => {
        const w = this.el.offsetWidth;
        this.el.classList.toggle('narrow', w > 0 && w < 340);
      });
      this.ro.observe(this.el);
    }
  }

  setWidth(width) {
    this.width = width;
    if (this.tab.view !== 'files') {
      this.el.style.width = width + 'px';
      this.el.classList.toggle('narrow', width < 340);
    }
  }

  build() {
    const bar = document.createElement('div');
    bar.className = 'sftp-bar';

    this.upBtn = document.createElement('button');
    this.upBtn.className = 'sftp-btn';
    this.upBtn.textContent = '↑ 上级';
    this.upBtn.onclick = () => this.goUp();

    this.refreshBtn = document.createElement('button');
    this.refreshBtn.className = 'sftp-btn';
    this.refreshBtn.textContent = '刷新';
    this.refreshBtn.onclick = () => this.load(this.cwd);

    this.crumbs = document.createElement('div');
    this.crumbs.className = 'sftp-crumbs';

    this.uploadBtn = document.createElement('button');
    this.uploadBtn.className = 'sftp-btn primary';
    this.uploadBtn.textContent = '上传';
    this.uploadBtn.onclick = () => this.pickFiles();

    this.mkdirBtn = document.createElement('button');
    this.mkdirBtn.className = 'sftp-btn';
    this.mkdirBtn.textContent = '新建目录';
    this.mkdirBtn.onclick = () => this.mkdir();

    this.followBtn = document.createElement('button');
    this.followBtn.className = 'sftp-btn';
    this.followBtn.textContent = '↳';
    this.followBtn.title = '让终端切换到当前目录';
    this.followBtn.onclick = () => this.cdTerminal();

    this.fileInput = document.createElement('input');
    this.fileInput.type = 'file';
    this.fileInput.multiple = true;
    this.fileInput.style.display = 'none';
    this.fileInput.onchange = () => {
      const files = [...this.fileInput.files];
      this.fileInput.value = '';
      if (files.length) this.uploadFiles(files);
    };

    bar.append(this.upBtn, this.refreshBtn, this.crumbs, this.followBtn, this.uploadBtn, this.mkdirBtn, this.fileInput);

    const head = document.createElement('div');
    head.className = 'sftp-head';
    head.innerHTML = '<span>名称</span><span>大小</span><span>修改时间</span><span></span>';

    this.list = document.createElement('div');
    this.list.className = 'sftp-list';

    this.status = document.createElement('div');
    this.status.className = 'sftp-status';
    this.statusText = document.createElement('span');
    this.progressWrap = document.createElement('div');
    this.progressWrap.className = 'sftp-progress';
    this.progressBar = document.createElement('i');
    this.progressWrap.appendChild(this.progressBar);
    this.progressWrap.hidden = true;
    this.status.append(this.statusText, this.progressWrap);

    this.el.append(bar, head, this.list, this.status);
  }

  setVisible(visible) {
    this.el.hidden = !visible;
    if (!visible) return;

    if (!this.tab.host.id) {
      this.renderNotice('此会话未保存为主机配置，文件管理暂不可用。请先保存该主机再连接。');
      return;
    }
    if (!this.loaded) {
      // 连接尚未就绪时先占位，等 ready 事件再真正拉取
      if (this.tab.status === 'ready') this.load();
      else this.statusText.textContent = '等待连接…';
      return;
    }
    this.render();
  }

  renderNotice(text) {
    this.list.innerHTML = '';
    const p = document.createElement('div');
    p.className = 'sftp-empty';
    p.textContent = text;
    this.list.appendChild(p);
    this.statusText.textContent = '';
    this.crumbs.innerHTML = '';
  }

  async load(path) {
    if (!this.tab.host.id) return;
    if (this.loading) return;
    this.loading = true;
    this.statusText.textContent = '读取中…';

    try {
      const type = path ? 'sftp:list' : 'sftp:init';
      // 请求在途期间终端可能又 cd 过，回来时若版本号变了就不能覆盖
      const cwdSeq = this.tab.cwdSeq;
      const res = await this.tab.request(type, path ? { path } : {});
      // 请求在途期间终端已经 cd 走了：这份结果属于旧目录，直接丢弃。
      // 之前无条件覆盖，就会出现「面板突然跳回 /root 或 /」
      if (this.tab.cwdSeq !== cwdSeq || this.pendingPath) return;
      this.cwd = res.path;
      if (res.home) this.home = res.home;
      this.entries = res.entries;
      this.loaded = true;
      this.tab.cwd = res.path;
      if (res.home) this.tab.home = res.home;
      this.statusText.textContent = `${res.entries.length} 项`;
      this.render();
      // 首屏之前用户可能已经敲过相对路径的 cd，补算一下
      if (typeof replayPendingCd === 'function') replayPendingCd(this.tab);
    } catch (err) {
      this.statusText.textContent = '';
      this.list.innerHTML = '';
      const p = document.createElement('div');
      p.className = 'sftp-empty';
      p.textContent = '读取目录失败：' + err.message;
      this.list.appendChild(p);
    } finally {
      this.loading = false;
    }
  }

  /** 由终端 cd 联动触发：直接用已取到的数据渲染，不再重复请求 */
  setDir(path, entries) {
    this.cwd = path;
    this.entries = entries;
    this.loaded = true;
    this.pendingPath = null;
    this.statusText.textContent = `${entries.length} 项`;
    if (!this.el.hidden) this.render();
    else this.renderCrumbs();
  }

  /**
   * 远端列目录有几百毫秒往返。这期间若还挂着上一个目录的文件，
   * 用户看到的就是「面包屑是 A、文件是 B」。宁可先空着，也不能显示错的。
   */
  setPending(path) {
    if (!path) return;
    this.pendingPath = path;
    this.renderCrumbs(path);
    this.statusText.textContent = '载入中…';
    if (!this.el.hidden) this.renderLoading();
  }

  renderLoading() {
    this.list.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'sftp-loading';
    const dot = document.createElement('span');
    dot.className = 'spin';
    const text = document.createElement('span');
    text.textContent = '载入中…';
    box.append(dot, text);
    this.list.appendChild(box);
  }

  /** 跳转失败：把面包屑和列表都退回真实当前目录 */
  clearPending() {
    if (!this.pendingPath) return;
    this.pendingPath = null;
    this.renderCrumbs();
    if (!this.el.hidden) this.render();
    this.statusText.textContent = this.entries.length ? `${this.entries.length} 项` : '';
  }

  render() {
    this.renderCrumbs();
    this.list.innerHTML = '';

    if (!this.entries.length) {
      const p = document.createElement('div');
      p.className = 'sftp-empty';
      p.textContent = '空目录';
      this.list.appendChild(p);
      return;
    }

    // 大目录（如 /usr/bin 数千项）一次性铺满 DOM 会拖慢整个页面，包括终端输入
    const MAX_ROWS = 800;
    const shown = this.entries.slice(0, MAX_ROWS);

    for (const entry of shown) {
      this.list.appendChild(this.renderRow(entry));
    }

    if (this.entries.length > shown.length) {
      const more = document.createElement('div');
      more.className = 'sftp-empty';
      more.textContent = `共 ${this.entries.length} 项，仅显示前 ${shown.length} 项`;
      this.list.appendChild(more);
    }
  }

  renderCrumbs(pathOverride) {
    const target = pathOverride || this.cwd;
    this.crumbs.innerHTML = '';
    if (!target) return;

    const parts = target.split('/').filter(Boolean);
    const rootBtn = document.createElement('button');
    rootBtn.className = 'crumb root';
    rootBtn.textContent = '/';
    rootBtn.onclick = () => this.load('/');
    this.crumbs.appendChild(rootBtn);

    let acc = '';
    parts.forEach((part, index) => {
      acc += '/' + part;
      const target = acc;
      // 根按钮已经表达了一次分隔，第一段紧跟其后即可
      if (index > 0) {
        const sep = document.createElement('span');
        sep.className = 'sep';
        sep.textContent = '/';
        this.crumbs.appendChild(sep);
      }
      const btn = document.createElement('button');
      btn.className = 'crumb';
      btn.textContent = part;
      btn.onclick = () => this.load(target);
      this.crumbs.appendChild(btn);
    });

    // 路径过长时滚到末尾，保证当前目录始终可见
    requestAnimationFrame(() => {
      this.crumbs.scrollLeft = this.crumbs.scrollWidth;
    });
  }

  renderRow(entry) {
    const row = document.createElement('div');
    row.className = 'sftp-row' + (entry.isDir ? ' dir' : '');

    const nameCell = document.createElement('div');
    nameCell.className = 'fname';
    const icon = document.createElement('span');
    icon.className = 'ficon';
    icon.textContent = entry.isDir ? ICONS.dir : entry.isLink ? '↗' : ICONS.file;
    const label = document.createElement('span');
    label.textContent = entry.name;
    label.title = entry.path;
    nameCell.append(icon, label);

    nameCell.ondblclick = () => {
      if (entry.isDir) this.load(entry.path);
      else this.editFile(entry);
    };
    nameCell.onclick = () => {
      if (entry.isDir) this.load(entry.path);
    };

    const sizeCell = document.createElement('div');
    sizeCell.className = 'fsize';
    sizeCell.textContent = entry.isDir ? '—' : formatSize(entry.size);

    const timeCell = document.createElement('div');
    timeCell.className = 'ftime';
    timeCell.textContent = formatTime(entry.mtime);
    if (entry.mtime) timeCell.title = new Date(entry.mtime).toLocaleString();

    const ops = document.createElement('div');
    ops.className = 'fops';

    if (!entry.isDir) {
      ops.appendChild(this.opBtn('↓', '下载', () => this.download(entry)));
      ops.appendChild(this.opBtn('✎', '编辑', () => this.editFile(entry)));
    }
    ops.appendChild(this.opBtn('⇄', '重命名', () => this.rename(entry)));
    const del = this.opBtn('×', '删除', () => this.remove(entry));
    del.classList.add('del');
    ops.appendChild(del);

    row.append(nameCell, sizeCell, timeCell, ops);
    return row;
  }

  opBtn(text, title, handler) {
    const b = document.createElement('button');
    b.textContent = text;
    b.title = title;
    b.onclick = (e) => {
      e.stopPropagation();
      handler();
    };
    return b;
  }

  goUp() {
    if (!this.cwd || this.cwd === '/') return;
    const idx = this.cwd.replace(/\/+$/, '').lastIndexOf('/');
    const parent = idx <= 0 ? '/' : this.cwd.slice(0, idx);
    this.load(parent);
  }

  pickFiles() {
    this.fileInput.click();
  }

  async uploadFiles(files) {
    if (!this.cwd) return;
    let done = 0;
    for (const file of files) {
      const target = this.cwd === '/' ? '/' + file.name : this.cwd + '/' + file.name;
      try {
        await this.uploadOne(file, target);
        done++;
        UI.toast(`已上传 ${file.name}`, 'ok');
      } catch (err) {
        UI.toast(`上传 ${file.name} 失败：${err.message}`, 'err');
      } finally {
        this.progressWrap.hidden = true;
      }
    }
    if (done) this.load(this.cwd);
  }

  uploadOne(file, remotePath) {
    return new Promise((resolve, reject) => {
      const url = `/api/sftp/upload?hostId=${encodeURIComponent(this.tab.host.id)}&path=${encodeURIComponent(remotePath)}`;
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        const pct = Math.round((e.loaded / e.total) * 100);
        this.progressWrap.hidden = false;
        this.progressBar.style.width = pct + '%';
        this.statusText.textContent = `${file.name} ${pct}%`;
      };
      xhr.onload = () => {
        if (xhr.status === 200) resolve();
        else {
          let msg = `HTTP ${xhr.status}`;
          try {
            msg = JSON.parse(xhr.responseText).error || msg;
          } catch (_) {
            /* noop */
          }
          reject(new Error(msg));
        }
      };
      xhr.onerror = () => reject(new Error('网络错误'));
      xhr.send(file);
    });
  }

  download(entry) {
    const url = `/api/sftp/download?hostId=${encodeURIComponent(this.tab.host.id)}&path=${encodeURIComponent(entry.path)}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = entry.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    UI.toast(`开始下载 ${entry.name}`);
  }

  /** 反向联动：让终端切换到文件面板当前目录 */
  cdTerminal() {
    if (!this.cwd) return;
    if (this.tab.status !== 'ready') {
      UI.toast('会话未连接', 'err');
      return;
    }
    const quoted = "'" + this.cwd.replace(/'/g, "'\\''") + "'";
    // 标记 dirty，避免这条自己发出的 cd 又触发一次联动
    this.tab.cmdDirty = true;
    sendCommand(this.tab, 'cd ' + quoted);
    UI.toast('终端已切换到 ' + this.cwd, 'ok');
  }

  async mkdir() {
    const name = await UI.askInput('新建目录', '目录名称', '', 'logs');
    if (!name) return;
    const target = this.cwd === '/' ? '/' + name : this.cwd + '/' + name;
    try {
      await this.tab.request('sftp:mkdir', { path: target });
      UI.toast('目录已创建', 'ok');
      this.load(this.cwd);
    } catch (err) {
      UI.toast('创建失败：' + err.message, 'err');
    }
  }

  async rename(entry) {
    const name = await UI.askInput('重命名', '新名称', entry.name);
    if (!name || name === entry.name) return;
    const idx = entry.path.lastIndexOf('/');
    const dir = idx <= 0 ? '/' : entry.path.slice(0, idx);
    const target = dir === '/' ? '/' + name : dir + '/' + name;
    try {
      await this.tab.request('sftp:rename', { from: entry.path, to: target });
      UI.toast('已重命名', 'ok');
      this.load(this.cwd);
    } catch (err) {
      UI.toast('重命名失败：' + err.message, 'err');
    }
  }

  async remove(entry) {
    const ok = await UI.askConfirm(
      '删除确认',
      `确定删除${entry.isDir ? '目录' : '文件'}「${entry.name}」？此操作不可撤销。`,
      '删除'
    );
    if (!ok) return;
    try {
      await this.tab.request('sftp:rm', { path: entry.path, isDir: entry.isDir });
      UI.toast('已删除', 'ok');
      this.load(this.cwd);
    } catch (err) {
      UI.toast('删除失败：' + err.message, 'err');
    }
  }

  async editFile(entry) {
    this.editing = entry;
    document.getElementById('file-title').textContent = entry.name;
    document.getElementById('file-meta').textContent = entry.path;
    document.getElementById('file-error').hidden = true;
    const ta = document.getElementById('file-content');
    ta.value = '读取中…';
    ta.readOnly = true;
    UI.open('modal-file');

    try {
      const res = await this.tab.request('sftp:read', { path: entry.path });
      ta.value = res.content;
      ta.readOnly = false;
      document.getElementById('file-meta').textContent = `${entry.path}  ·  ${formatSize(res.size)}`;
    } catch (err) {
      ta.value = '';
      document.getElementById('file-error').textContent = err.message;
      document.getElementById('file-error').hidden = false;
    }
  }

  async saveEdit() {
    if (!this.editing) return;
    const ta = document.getElementById('file-content');
    try {
      await this.tab.request('sftp:write', { path: this.editing.path, content: ta.value });
      UI.toast('已保存', 'ok');
      UI.close('modal-file');
    } catch (err) {
      document.getElementById('file-error').textContent = '保存失败：' + err.message;
      document.getElementById('file-error').hidden = false;
    }
  }
}
