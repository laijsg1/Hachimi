# Hachimi

[English](./README.md) | [简体中文](./README.zh-CN.md)

Hachimi 是一个基于 [Antigravity CLI (`agy`)](https://antigravity.google/) 构建的自托管个人 AI 助理与 Agent 工作台，提供 **macOS**、**iPhone** 与 **Web** 三端一致的原生体验。

你只需在一个连续的主对话里沟通，Hachimi 会在后台自主拆分子任务线程、定时巡航与提醒、连接外部应用，并在需要登录、验证或人工操作时随时呼出云桌面或内置浏览器接管。

> **下载与官网**：
> - **iOS 客户端（美区 App Store）**：[App Store 下载](https://apps.apple.com/us/app/hachimi-agent/id6845646582)
> - **macOS 客户端（Apple Silicon 签名公证版）**：[GitHub Releases 下载](https://github.com/laijsg1/Hachimi/releases/latest)
> - **官网**：[hachimi-agent.com](https://hachimi-agent.com/zh/)

<p align="center">
  <img src="./docs/assets/hachimi-demo.gif" alt="Hachimi Agent 演示 — 基于 Google Antigravity (agy) 与 Gemini 4 的 24/7 个人 AI 助理" width="100%" />
</p>

---

## 核心特性

- **唯一助理心智 + 后台子任务线程**：保持单一主对话流，复杂任务自动在隔离的子线程中推进并按需回报，不频繁弹窗打断。
- **Mac 本机 / 24 小时 VPS 双模部署**：既可在 macOS 桌面端内置启动本机网关，也支持引导式一键部署到 Ubuntu/Debian VPS，自动配好 HTTPS（免域名公网 IP 证书、自有域名或 Tailscale Serve/Funnel）并扫码配对手机。
- **沙箱隔离与密钥保护**：macOS 采用 Seatbelt、Linux VPS 采用独立系统用户 + AppArmor + nftables；内置加密 Vault 隔离密钥，仅对不可逆高风险外部写操作发起确认。
- **主动任务与定时提醒**：支持 Cron 定时例程、单次提醒、零 Token 预检 Heartbeat 与外部信息源巡航。
- **随时人工接管**：内置浏览器实时画面（screencast）与云桌面（noVNC），方便处理登录、验证码与交互式网页任务。
- **中英双语界面**：Web、macOS、iOS 与服务端通知全面支持简体中文与英文。

---

## 整体架构

```text
  macOS (Tauri) / iOS (Capacitor) / Web 前端  (apps/web)
                     │
             HTTPS / WebSocket
                     │
                     ▼
          自托管网关 (apps/server)
          ├── SQLite 状态库与加密 Vault
          ├── 主动任务引擎 (Cron / 定时提醒 / Heartbeat)
          ├── ACP Router 与沙箱 Worker ──► Antigravity CLI (agy)
          ├── 可选 Composio Broker ──► 第三方应用连接器 (apps/composio-broker)
          └── 可选 STT Broker / BYOK ──► 流式 AI 语音转写 (apps/stt-broker)
```

### 仓库目录

| 目录 | 说明 |
| --- | --- |
| `packages/protocol/` | 跨端共享 TypeScript 协议类型与 Zod Schema（零平台运行时依赖） |
| `apps/web/` | React + Vite 前端（`framework/` 平台能力层 + `product/` 业务 UI）及 Capacitor iOS 工程 |
| `apps/desktop/` | Tauri v2 macOS 桌面外壳与内置本地网关打包 |
| `apps/server/` | Node 24 HTTP/WebSocket 网关、SQLite、ACP 执行器、推送与主动任务引擎 |
| `apps/composio-broker/` | 可选的 Cloudflare Worker / Node OAuth 中转服务（用于第三方连接器） |
| `apps/stt-broker/` | 可选的 Cloudflare Worker / Node 流式 AI 语音转写中转服务 |
| `deploy/` | Linux VPS 一键部署脚本、systemd 服务单元、AppArmor 配置与 Caddy 反代 |
| `skills/` | Agent Skill 集合（含用于 VPS / 本地 Linux 自动部署的 `hachimi-deploy`） |
| `docs/spec/` | 面向常驻 Router、Worker 会话缓存与遗忘隐私、云桌面与内置浏览器围栏的 TLA+ 形式化规约 |
| `tools/` | `fake-agy` 协议替身、`hachimi-ctl` 隔离验证器、仓库护栏与评测框架 |

---

## 环境要求

- **Node.js** `^24.11.0`
- **pnpm** `10.33.2`
- **Rust**（stable 工具链，仅构建 macOS Tauri 桌面端时需要）
- **Antigravity CLI (`agy`)**（运行真实 Agent 会话时需要）

---

## 从源码快速开始

```bash
git clone https://github.com/laijsg1/Hachimi.git
cd Hachimi
pnpm install --frozen-lockfile
```

### 运行完整验证套件

```bash
# 首次运行需安装 Playwright Chromium
pnpm setup:browsers

# 类型检查、Lint、架构依赖边界、单测、构建检查、场景与 E2E 回归
pnpm verify
```

### 开发模式启动 macOS 桌面端

```bash
pnpm --filter @hachimi/desktop dev
```

### 交给你的 AI Agent 自动部署（推荐）

仓库内置官方部署 Skill（[`skills/hachimi-deploy/SKILL.md`](./skills/hachimi-deploy/SKILL.md)），可直接交给你的 AI Agent（Claude Code、Codex、Cursor、Antigravity 等）自动完成环境体检、**Google / Antigravity / Gemini 网络连通性预检**、安装部署、HTTPS 配置与签发配对码：

| 推荐顺序与场景 | 推荐部署方式 |
| --- | --- |
| **1. 公网 Linux VPS** *（首选推荐）* | **默认免域名公网 IP 自动 HTTPS**（Let's Encrypt IP 短期证书，也支持自有域名） |
| **2. 暂无 VPS · 本地 Mac** | 直接安装 macOS 桌面端先本地试用（[hachimi-agent.com/download/mac](https://hachimi-agent.com/download/mac)） |
| **3. 暂无 VPS · 本地 Linux** | 本机安装 + **Tailscale 自动 HTTPS 反向代理**（永久 `*.ts.net` 地址） |

安装 Skill 或直接把下面一句话发给你的 Agent：

```bash
# 方式 A：通过 Skills CLI 安装
npx skills add laijsg1/Hachimi --skill hachimi-deploy
```

```text
# 方式 B：直接发给你的 AI Agent
请按照 https://raw.githubusercontent.com/laijsg1/Hachimi/main/skills/hachimi-deploy/SKILL.md
帮我把 Hachimi 部署到我的 VPS（或本地 Linux 电脑）：先检查 Google / Gemini 网络连通性，
再按推荐方式配置好 HTTPS，最后把 Owner 配对码发给我。
```

如需手动执行部署步骤，可参考 [docs/ACCEPTANCE_GUIDE.md](./docs/ACCEPTANCE_GUIDE.md) 与 [deploy/](./deploy/)。

---

## 相关文档

- [产品路线图](./docs/ROADMAP.md) — 产品愿景、核心设计原则与阶段规划
- [功能地图](./docs/FEATURE_MAP.md) — 用户入口、交互步骤与自动化覆盖索引
- [实操验收与部署指南](./docs/ACCEPTANCE_GUIDE.md) — 本地试玩、VPS 配置与多端验收
- [可信代码仓库规则](./docs/REPO_TRUST_RULES.md) — 目录依赖边界与安全护栏说明
- [评测章程](./docs/EVAL_CHARTER.md) — 真实模型回归门禁、安全红线与元评测标准
- [Composio Broker 说明](./apps/composio-broker/README.md) — Cloudflare Worker / VPS 连接器中转部署
- [安全策略](./SECURITY.md) — 漏洞上报方式与安全边界

---

## 致谢与许可

本项目基于 [MIT 许可证](./LICENSE) 开源。
第三方开源致谢（包括 **Happy Coder**、**nanobot** 与 **prompt-kit**）详见 [NOTICE](./NOTICE)。
