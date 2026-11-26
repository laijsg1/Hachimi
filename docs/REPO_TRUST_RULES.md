# Hachimi 可信代码仓库规则（建仓基线）

> **依据**：结合 可信代码仓库调研报告 的「信任倒金字塔」方法论与 [ARCHITECTURE_PROPOSAL.md](./ARCHITECTURE_PROPOSAL.md)（v2.1），在写第一行产品代码前确立整个仓库的确定性护栏。
> **核心铁律**：**纠正即检查**——凡是纠正过 Agent 的问题，优先转化为架构边界、ESLint/依赖图规则、或确定性剧本/属性测试，而不是往 `AGENTS.md` 里堆文字。

---

## 一、第一层：代码库设计与架构边界（让错误写不出来）

### 1. Monorepo 目录与单向依赖矩阵（由 `dependency-cruiser` 强制拦截）

```text
packages/protocol          # 纯 TypeScript 类型 + Zod Schema（零运行时外部依赖）
apps/web/src/framework/    # 基础设施层（WS/同步引擎、Capacitor/Tauri 桥、DotComposerInput）
apps/web/src/product/      # 业务 UI 层（Dot 对话流、侧边栏、确认卡、云桌面抽屉）
apps/server/src/db/        # 唯一允许操作 SQLite 的数据访问层
apps/server/src/acp/       # 唯一允许拉起子进程与消费 ACP 协议的引擎层
apps/server/src/push/      # 嵌入式 APNs HTTP/2 发送层（仅通过本机替身参与测试）
apps/server/src/proactive/ # 主动性三开关（Cron / 定时提醒 / Heartbeat）
apps/server/src/services/  # 领域编排层（SessionInbox、审批裁决、宕机清扫、租约锁）
apps/server/src/http/      # HTTP REST + Native WS 接入层
tools/fake-agy/            # 协议兼容假进程（冒充 agy acp --mode auto，用于零成本确定性验证）
tools/hachimi-ctl/         # 唯一验证控制 CLI（启动隔离实例、发消息、等待状态、落盘检查）
```

| 源目录 | **严禁依赖** | 报错提示词（直接指路给 Agent） |
| :--- | :--- | :--- |
| `packages/protocol/**` | `node:*`、`react`、`dom`、`apps/**`（仅允许 `zod`） | `protocol 包必须跨端纯净（仅允许 zod），严禁引入 Node/浏览器/应用层模块` |
| `apps/web/**` | `apps/server/**`、`@agentclientprotocol/sdk` | `前端禁止直接引用服务端或原始 ACP SDK，所有事件必须经 packages/protocol 折叠类型传输` |
| `apps/web/src/product/**` | `apps/web/src/framework/` 以外的底层网络/原生 API | `业务组件禁止直连 WebSocket/Capacitor/Tauri/noVNC，请使用 framework/ 封装接口` |
| `apps/server/src/http/**` | `apps/server/src/db/**`、`apps/server/src/acp/**` | `HTTP/WS 接入层必须经由 services/ 调用业务，禁止直接操作 SQLite 或 ACP 子进程` |
| `apps/server/src/acp/**` | `apps/server/src/http/**`、`apps/server/src/push/**` | `ACP 引擎层只产出折叠后的领域事件，禁止直接耦合网络或推送` |
| 除 `acp/process-launcher.ts` 与受限测试入口 `tools/hachimi-ctl/**` 外全仓 | `node:child_process` | `禁止私自 spawn 子进程，生产启动必须走 acp/process-launcher.ts 最小 env 白名单，隔离测试启动走 tools/hachimi-ctl` |
| 除 `db/**` 外全仓 | `better-sqlite3` / `bun:sqlite` | `禁止绕过 db/ 目录直接执行 SQL` |

### 2. 文件规模硬上限（Day 1 零技术债，拒绝巨型文件）
- **自研生产源码单文件上限 ≤ 400 行**（排除自动生成物、上游 vendor 拷贝如 `framework/vendor/prompt-kit/`、锁文件与测试 fixture），由 CI 守卫脚本强制检查，避免演化出 1.5 万行 `server/index.ts`。

---

## 二、第二层：确定性静态检查（报错即提示词，封死逃生口）

### 1. TypeScript 严格模式
- 全仓开启：`strict: true`、`noUncheckedIndexedAccess: true`、`noImplicitOverride: true`、`verbatimModuleSyntax: true`。
- 禁止 `any`、`@ts-ignore`、`@ts-nocheck`（仅允许极少数写明理由的 `@ts-expect-error`）。

### 2. ESLint Flat Config 自定义业务护栏（内置给 Agent 的修正指南）
- **`apps/web/src/product/**` 禁用裸 `useEffect`**（借鉴 Grokbot）：
  - 报错信息：`产品组件禁用 useEffect。派生状态请直接计算，服务端同步与订阅请走 framework/sync；确需 DOM/原生副作用请在 framework/ 下封装并补单测。`
- **`apps/web/**` 禁用 `document.cookie`、原生 `window.alert/confirm/prompt`**：
  - 报错信息：`Capacitor/Tauri 环境下禁用 cookie 与原生弹窗，持久化请用 framework/storage，确认交互请用 Dot 确认卡。`
- **`apps/web/src/product/**` 禁止裸写 `<textarea>` 处理 Enter 提交**：
  - 报错信息：`请使用 framework/components/DotComposerInput（已内置中文 IME isComposing 防误发与 16px 防 iOS 缩放）。`
- **禁止在测试里用硬编码 `sleep` / 固定 `setTimeout` 等异步状态**：
  - 报错信息：`禁止用 sleep 等待异步结果，请使用状态轮询断言或 fake-agy 闸门文件（Gate）。`
- **自研代码禁止写注释（Zero-Comment 强规则，借鉴 Grokbot）**：
  - 自研源码（`apps/**`、`packages/**`、`tools/**`，排除 `framework/vendor/**` 上游拷贝与自动生成文件）通过确定性 ESLint / AST 守卫规则**禁止一切普通行内与块级注释（`//`、`/* */`、`/** */`）**；
  - 唯一自洽白名单：带理由的 `@ts-expect-error`、非红线规则带理由的 `eslint-disable`（红线规则彻底禁止禁用）、文件头 shebang（`#!/usr/bin/env ...`）；
  - 报错信息：`本仓库禁止代码注释。请通过清晰命名、小函数、类型签名或测试表达意图，历史与决策交给 Git 与 docs/。`

### 3. 管住逃生口
- 启用 `@eslint-community/eslint-plugin-eslint-comments`：
  - 所有 `eslint-disable` 必须附带理由（`require-description`）；
  - **关键架构边界、子进程白名单、`no-explicit-any` 等红线规则彻底禁止行内禁用**（由守卫测试扫描零容忍）。

---

## 三、第三层：确定性验证体系（评测 Harness，不赌大模型）

### 1. 协议边界假引擎 `tools/fake-agy`（核心替代内存 `MOCK_ACP`）
不在业务代码里写 `if (MOCK_ACP)` 分支，而是把假引擎建在**真实子进程 + 真实 stdio ACP v1 NDJSON 协议边界**上，让 Gateway、Event Collapser、SQLite、WS、推送、前端的**每一行真实代码全部跑通**：
- **剧本化行为**：按场景 JSON 顺序输出流式文本、多步 `tool_call`/`tool_call_update`、`session/request_permission`（含缺 `title`、无 `allow_once` 等脏载荷）。
- **故障注入**：模拟进程卡死、提前异常退出、非法 JSON、未知 `sessionUpdate` 类型、限流报错、挂起超时。
- **闸门文件（Gate）**：在 `fake-agy` **以及 Gateway 测试进程的数据库提交前后/广播前**放置闸门——由外部测试控制器精准终止并重启 Gateway，**零 `sleep` 复现 4 个宕机时点与双端抢答**。
- **输入落盘（Dump）**：给测试父进程注入假密钥标记，Dump 仅记录**环境变量名列表与断言结果**（绝不把真实密钥落盘）以及 `SOUL.md`/`MEMORY.md` 注入摘要。

### 2. 隔离实例 + 本机替身 + 功能地图
- **隔离启动器（`tools/hachimi-ctl`）**：临时目录作 `HOME`/SQLite、自动分配空闲端口、封闭环境变量白名单、封住真实 `PATH`（测试期只认 `fake-agy`）；**APNs 发送目标在测试模式下强制校验必须为 `http://127.0.0.1:<port>` 本机替身，非本机地址直接拒绝启动**。
- **功能地图（`docs/FEATURE_MAP.md`）**：维护所有核心用户入口的统一命名、驱动步骤与预期产物（Agent 和人共享同一份词汇表），配套 Playwright 双视口回归（Mac `1280×800` + iPhone `390×844`）。

### 3. 属性测试与状态机测试（`fast-check`，零成本抓并发死角）
在 Day 3–6 与对应模块同步落地 3 组 `fast-check` 状态机/属性测试：
1. **同步游标状态机**：随机交错 `POST` 响应、WS 跳号/乱序/重复推送、断线 Delta 补拉 → 断言消息永不丢、永不重、绝不用自身 `POST` 推进接收游标。
2. **Event Collapser 属性测试**：随机生成含未知类型、乱序 patch、空 `title` 的 ACP 事件流 → 断言永不崩溃、永不向前端泄漏原始工具 JSON。
3. **审批与宕机状态机**：随机交错双端抢答、超时过期、取消、重启清扫 → 断言最多 1 个胜者、旧代次永不复活、副作用绝不自动重放。

### 4. 单一合入闸门命令：`pnpm verify`
任何 PR / 里程碑交付前必须全绿（无跳过、无无限重试）：
1. `pnpm typecheck`（全仓严格类型检查）
2. `pnpm lint`（ESLint 业务规则 + 逃生口检查）
3. `pnpm arch:check`（`dependency-cruiser` 依赖图边界 + 400 行文件上限守卫）
4. `pnpm test:unit`（Vitest 单测 + `fast-check` 属性/状态机测试）
5. `pnpm test:scenarios`（基于 `fake-agy` 隔离实例的剧本场景与 4 宕机时点集成测试）
6. `pnpm test:e2e`（Playwright Mac `1280×800` + iPhone `390×844` 视觉与交互回归）

---

## 四、第四层：极简 `AGENTS.md` 原则
- 仓库根目录 `AGENTS.md` 控制在 **60 行以内**：只写目录地图、唯一验证命令 `pnpm verify`、功能地图索引，以及一条元规则——**“每当发现重复错误或收到人工纠正，先补确定性规则/测试，再修业务代码。”**
