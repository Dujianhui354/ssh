# SSH Console

[![CI](https://github.com/Dujianhui354/ssh/actions/workflows/ci.yml/badge.svg)](https://github.com/Dujianhui354/ssh/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

浏览器里的 SSH 客户端。单进程 Node 服务，打开网页就能连服务器：左边终端、右边文件管理，`cd` 时两边自动联动。

不需要装客户端软件，也不需要额外数据库——主机配置和凭据存在本地，用主密码加密。

## 特性

**终端**

- 基于 xterm.js，多标签并行会话
- 断线自动重连（连续快速闪断会停止重连并提示排查方向）
- 主机指纹 TOFU 校验：首次连接记录 `SHA256:` 指纹，变化时终端内红色告警
- 支持密码和私钥（含 passphrase）两种认证，兼容 `keyboard-interactive` 服务器
- 输出按 base64 传输，中文/多字节字符不会被 TCP 分片切断

**文件管理（SFTP）**

- 与终端左右分屏，`cd` 双向联动；支持 Tab 补全后的前缀匹配
- 浏览、上传、下载、新建目录、重命名、删除
- 小文件在线编辑（上限 2MB，超过建议下载后改）
- 大文件走 HTTP 流式端点，不经过 WebSocket
- 超大目录只渲染前 800 项，避免卡死主线程
- 远端响应慢时先显示「载入中」，绝不把上一个目录的文件留在新面包屑下

**其它**

- 快捷命令管理，一键下发到当前会话
- 批量执行：选多台主机并发跑同一条命令
- 深色主题，窄屏下面板自动收起次要列，分屏宽度可拖拽并记忆

## 环境要求

- Node.js 18 及以上（`npm run dev` 用到 `--watch`，需要 18.11+）
- 现代浏览器（Chrome / Edge / Firefox）

## 快速开始

```bash
npm install
npm start
```

打开 http://127.0.0.1:7788

首次访问是「设置主密码」界面，输入两次后进入。这个密码只用于派生加密密钥，**不会写入磁盘**，忘了只能重置并重新录入主机凭据。

然后左侧「主机」→ 新建，填地址、端口、用户名、密码或私钥，点主机条目即可连接。

## 命令

| 命令 | 作用 |
|---|---|
| `npm start` | 启动服务 |
| `npm run dev` | 启动并监听服务端代码改动，自动重启 |
| `npm run mock` | 只起本地模拟 SSH 服务器（`127.0.0.1:2222`，`tester` / `secret`） |
| `npm run test:e2e` | 终端连接、输出、输入回显 |
| `npm run test:sftp` | SFTP 增删改查全流程 |
| `npm run test:http` | 批量执行与上传下载 |
| `npm run test:ui` | 无头 Chrome 走完整界面流程并截图 |
| `npm run test:race` | 联动竞态：远端慢时 `cd` 不能被晚到的首页请求抢走 |
| `npm test` | 一次跑完终端 / SFTP / HTTP 三套（无需浏览器） |
| `npm run test:all` | 全部五套 |
| `npm run bootstrap` | 测试前置：等待服务就绪、初始化配置库、建测试主机 |

跑测试前服务要在 7788 上启动着，配置库需要已解锁。`npm run bootstrap` 会把这两件事都准备好。

Windows 上还可以直接运行 `restart.bat`：自动结束占用 7788 的旧进程再启动。

## CI

推送到 `main` 或提 PR 时自动运行 [`.github/workflows/ci.yml`](.github/workflows/ci.yml)：

- Node 18 / 20 / 22 三版本矩阵
- 五套测试全覆盖，含无头 Chrome 的界面流程与联动竞态
- 失败时自动上传服务端日志和界面截图作为 artifact

## 配置

通过环境变量调整，都有默认值：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `7788` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址，默认只允许本机访问 |
| `DATA_DIR` | `./data` | 数据目录，可用于多环境隔离 |
| `SSH_TRACE` | 未设置 | 设为 `1` 打开 ssh2 协议级日志 |

> `SSH_TRACE` 平时不要开。协议日志量极大，且写盘会拖慢终端输入。

## 安全模型

**凭据存储**

- 主密码经 scrypt（N=16384, r=8, p=1, keylen=32）派生出 256 位密钥
- 主机密码、私钥、passphrase 逐字段加密，算法 AES-256-GCM
- 密文格式 `enc:v1:<iv>:<tag>:<ciphertext>`，带版本号便于将来换算法
- 密钥只驻留进程内存；主密码本身不落盘
- `data/vault.json` 只保存盐和 KDF 参数

**访问控制**

- 服务默认只监听 `127.0.0.1`，外部无法直接访问
- 配置库锁定时，连接请求直接返回「请先解锁」，不会误报成密码错误
- 写操作统一要求已解锁，否则返回 423

**主机指纹**

首次连接记录 `SHA256:` 指纹（标准 OpenSSH 格式），后续指纹变化会在终端里红色告警。这能发现中间人攻击，但首次连接本身是「信任即接受」，请自行核对。

**风险提示**

把 `HOST` 改成 `0.0.0.0` 等于把这个 SSH 客户端暴露到局域网——任何能访问该端口的人都能通过它连你的服务器。真要远程使用，请在前面加一层带认证的反向代理，不要直接暴露。

## 数据结构

```
data/
├── vault.json       主密码的盐与 KDF 参数（不含密码）
├── hosts.json       主机配置，密码/私钥字段为密文
├── commands.json    快捷命令
└── connection.log   连接诊断日志，超过 3MB 自动轮转
```

整个 `data/` 已在 `.gitignore` 中，不会进版本库。备份只需拷这个目录，但没有主密码解不开。

## 项目结构

```
server/
├── index.js      HTTP + WebSocket 路由
├── session.js    交互式 shell 会话（含输出合批、kbd-interactive）
├── conn.js       主机记录 → ssh2 参数，短连接封装
├── sftpops.js    SFTPWrapper 的 Promise 封装
├── store.js      主机读写，自动加解密
├── vault.js      主密码派生与字段级加解密
└── commands.js   快捷命令 CRUD

public/
├── index.html    页面骨架与弹窗
├── app.js        终端、标签、联动、重连
├── ui.js         通用 UI（toast、弹窗、请求封装）
├── sftp.js       文件面板
└── style.css     主题与布局

test/             终端 / SFTP / HTTP / UI / 竞态 五套测试
```

前端不依赖任何 CDN，xterm.js 从 `node_modules` 直接静态托管。

## WebSocket 协议简述

一个连接对应一个 SSH 会话，消息为 `{ t, d }`，请求-响应用 `reqId` 配对。

| `t` | 方向 | 说明 |
|---|---|---|
| `connect` | C→S | 建立会话（`hostId` 或直接给凭据） |
| `ready` | S→C | 认证完成，shell 就绪 |
| `i` / `r` | C→S | 键盘输入 / 窗口尺寸变化 |
| `o` | S→C | 终端输出，`d` 为 base64 |
| `x` | S→C | 会话结束或错误（含 `locked` 标记） |
| `sftp:*` | 双向 | 目录、读、写、建、删、改名 |

## 已知限制

- 方向键翻历史后无法还原真实命令行，那一条不触发联动（基于键入内容推断，跳错比不跳更干扰）
- `cd -` 依赖远端 `OLDPWD`，不做联动
- 文件面板单目录最多渲染 800 项
- 在线编辑限 2MB
- 不做端口转发、不支持 SFTP 之外的子系统

## 技术栈

Express 5 · ws 8 · ssh2 1.17 · @xterm/xterm 5 · 原生前端（无框架、无构建步骤）

## License

[MIT](LICENSE) © 2026 Dujianhui354

可以自由使用、修改、分发、商用，保留版权声明即可。软件按「原样」提供，不附带任何担保。
