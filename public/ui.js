'use strict';

/** 通用交互小工具：toast、弹窗、请求封装 */

const UI = (() => {
  function toast(message, type = 'info', timeout = 2600) {
    const wrap = document.getElementById('toast-wrap');
    if (!wrap) return;
    const el = document.createElement('div');
    el.className = 'toast' + (type === 'ok' ? ' ok' : type === 'err' ? ' err' : '');
    el.textContent = message;
    wrap.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity .2s';
      setTimeout(() => el.remove(), 220);
    }, timeout);
  }

  function open(id) {
    const el = document.getElementById(id);
    if (el) el.hidden = false;
  }

  function close(id) {
    const el = document.getElementById(id);
    if (el) el.hidden = true;
  }

  function closeAll() {
    for (const el of document.querySelectorAll('.modal-backdrop')) el.hidden = true;
  }

  async function api(url, options = {}) {
    const opts = { ...options };
    if (opts.body && typeof opts.body === 'object' && !(opts.body instanceof FormData)) {
      opts.headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, opts).catch((e) => {
      // fetch 本身失败 = 本地服务没起来（或刚被重启），别把 "Failed to fetch" 直接甩给用户
      const err = new Error('无法连接本地服务 127.0.0.1:7788，请确认已在项目目录运行 npm start');
      err.offline = true;
      err.cause = e;
      throw err;
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      /* 非 JSON 响应 */
    }
    if (!res.ok) {
      const err = new Error((data && data.error) || `请求失败 (${res.status})`);
      err.status = res.status;
      err.locked = Boolean(data && data.locked);
      throw err;
    }
    return data;
  }

  /* ------- 确认框 ------- */
  let confirmResolver = null;

  function askConfirm(title, text, okText = '确定') {
    document.getElementById('confirm-title').textContent = title;
    document.getElementById('confirm-text').textContent = text;
    document.getElementById('confirm-ok').textContent = okText;
    open('modal-confirm');
    return new Promise((resolve) => {
      confirmResolver = resolve;
    });
  }

  function settleConfirm(value) {
    close('modal-confirm');
    if (confirmResolver) {
      confirmResolver(value);
      confirmResolver = null;
    }
  }

  /* ------- 输入框 ------- */
  let promptResolver = null;

  function askInput(title, label, value = '', placeholder = '') {
    document.getElementById('prompt-title').textContent = title;
    document.getElementById('prompt-label').childNodes[0].nodeValue = label;
    const input = document.getElementById('prompt-value');
    input.value = value;
    input.placeholder = placeholder;
    open('modal-prompt');
    setTimeout(() => {
      input.focus();
      input.select();
    }, 30);
    return new Promise((resolve) => {
      promptResolver = resolve;
    });
  }

  function settlePrompt(value) {
    close('modal-prompt');
    if (promptResolver) {
      promptResolver(value);
      promptResolver = null;
    }
  }

  function bind() {
    document.getElementById('confirm-ok').onclick = () => settleConfirm(true);
    document.getElementById('confirm-cancel').onclick = () => settleConfirm(false);

    document.getElementById('prompt-form').onsubmit = (e) => {
      e.preventDefault();
      const value = document.getElementById('prompt-value').value;
      settlePrompt(value.trim() || null);
    };

    for (const btn of document.querySelectorAll('[data-close]')) {
      btn.onclick = () => close(btn.dataset.close);
    }

    for (const backdrop of document.querySelectorAll('.modal-backdrop')) {
      backdrop.addEventListener('mousedown', (e) => {
        if (e.target === backdrop) {
          if (backdrop.id === 'modal-confirm') settleConfirm(false);
          else if (backdrop.id === 'modal-prompt') settlePrompt(null);
        }
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!document.getElementById('modal-confirm').hidden) settleConfirm(false);
      else if (!document.getElementById('modal-prompt').hidden) settlePrompt(null);
    });
  }

  return { toast, open, close, closeAll, api, askConfirm, askInput, bind, settleConfirm, settlePrompt };
})();

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', UI.bind);
else UI.bind();
