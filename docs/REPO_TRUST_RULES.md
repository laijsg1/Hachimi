# Hachimi 可信代码仓库规则

> **依据**：结合 可信代码仓库调研报告 的「信任倒金字塔」方法论与 [ARCHITECTURE_PROPOSAL.md](./ARCHITECTURE_PROPOSAL.md)（v2.1），在写第一行产品代码前确立整个仓库的确定性护栏。
> 重复出现至少两次的问题再专项沉淀为架构边界、Lint 规则或确定性测试。新增经验类 Lint 规则默认允许带理由的局部豁免。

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
tools/fake-agy/            # 协议兼容假进程（模拟 agy acp --sandbox 与会话模式协商）
tools/hachimi-ctl/         # 唯一验证控制 CLI（启动隔离实例、发消息、等待状态、落盘检查）
```

| 源目录 | **严禁依赖** | 报错提示词（直接指路给 Agent） |
| :--- | :--- | :--- |
| `packages/protocol/**` | `node:*`、`react`、`dom`、`apps/**`（仅允许 `zod`） | `protocol 包必须跨端纯净（仅允许 zod），严禁引入 Node/浏览器/应用层模块` |
| `apps/web/**` | `apps/server/**`、`@agentclientprotocol/sdk` | `前端禁止直接引用服务端或原始 ACP SDK，所有事件必须经 packages/protocol 折叠类型传输` |
| `apps/web/src/product/**` | `apps/web/src/framework/` 以外的底层网络/原生 API | `业务组件禁止直连 WebSocket/Capacitor/Tauri/noVNC，请使用 framework/ 封装接口` |
| `apps/web/src/framework/**` | `apps/web/src/product/**` | `framework-no-product` |
| `apps/server/src/http/**` | `apps/server/src/db/**`、`apps/server/src/acp/**` | `HTTP/WS 接入层必须经由 services/ 调用业务，禁止直接操作 SQLite 或 ACP 子进程` |
| `apps/server/src/acp/**` | `apps/server/src/http/**`、`apps/server/src/push/**` | `ACP 引擎层只产出折叠后的领域事件，禁止直接耦合网络或推送` |
| `apps/server/src/{db,security,workspace}/**` | `apps/server/src/{services,http}/**` | `low-level-no-services-or-http` |
| `apps/server/src/{services,proactive,push}/**` | `apps/server/src/http/**` | `services-no-http` |
| 除 `acp/process-launcher.ts` 与受限测试入口 `tools/hachimi-ctl/**` 外全仓 | `node:child_process` | `禁止私自 spawn 子进程，生产启动必须走 acp/process-launcher.ts 最小 env 白名单，隔离测试启动走 tools/hachimi-ctl` |
| 除 `db/**` 外全仓 | `better-sqlite3` / `bun:sqlite` | `禁止绕过 db/ 目录直接执行 SQL` |

### 2. 文件规模硬上限（拒绝失控巨型文件）
- **自研生产源码单文件上限 ≤ 1000 行**（排除自动生成物、上游 vendor 拷贝如 `framework/vendor/prompt-kit/`、锁文件与测试 fixture），由 CI 守卫脚本强制检查，在保持适度内聚的同时避免演化出 1.5 万行 `server/index.ts`。

---

## 二、第二层：确定性静态检查（报错即提示词，封死逃生口）

### 1. TypeScript 与 React 正确性检查
- 全仓开启：`strict: true`、`noUncheckedIndexedAccess: true`、`noImplicitOverride: true`、`verbatimModuleSyntax: true`。
- 禁止 `any`、`@ts-ignore`、`@ts-nocheck`（仅允许极少数写明理由的 `@ts-expect-error`）。
- ESLint 启用基础正确性规则：`eqeqeq`、`no-unreachable`、`@typescript-eslint/no-floating-promises`（全生产源码）、`react-hooks/rules-of-hooks` 与 `react-hooks/exhaustive-deps`（`apps/web/src/**`）。
- 原生代码静态检查：`check-desktop-rust.mjs` 运行 `cargo check`、`cargo clippy --all-targets -- -D warnings`、`cargo test`，macOS 上同步校验 `swiftc -parse apps/web/ios/App/App/SceneDelegate.swift`。

### 2. 红线与可豁免规则

`tools/guards/policy.mjs` 的 `redLines` 含八条不可禁用规则。ESLint 和仓库守卫都会拒绝源码对红线的豁免、全局覆盖式 `eslint-disable` 和源码内的 ESLint 配置覆盖。

- 指令约束为 `hachimi/no-redline-directives`、`@eslint-community/eslint-comments/require-description`。
- 安全与架构边界为 `hachimi/no-spawn`、`hachimi/no-sqlite`、`hachimi/no-web-server`、`hachimi/no-product-transport`。
- 类型约束为 `@typescript-eslint/no-explicit-any`、`@typescript-eslint/ban-ts-comment`。

自研源码允许保留少量解释「为什么」的精炼注释；仍严禁无理由的 `@ts-expect-error` / `eslint-disable`、任何 `@ts-ignore` / `@ts-nocheck` 以及对红线规则的豁免。

`tools/guards/eslint-plugin.mjs` 的 `advisoryRule` 默认仍报错，提示在合理例外时用 `eslint-disable-next-line <规则名> -- 明确理由`，把豁免限定在触发位置。

| 规则 | 默认做法 |
| :--- | :--- |
| `hachimi/no-product-effect` | 派生值直接计算，同步和订阅使用 `framework/sync` |
| `hachimi/no-web-platform` | 持久化使用 `framework/storage`，交互确认使用 Dot 确认卡 |
| `hachimi/no-native-textarea-keyboard` | 使用内置 IME 防误发的 `DotComposerInput` |
| `hachimi/no-fixed-wait` | 测试用状态轮询断言或 fake-agy 闸门。规则也覆盖 timers promises 命名空间导入、`scheduler.wait` 和 `Atomics.wait` |

### 3. 豁免水位复审

`check-repo-guards.mjs` 按规则汇总各源码文件中合法且理由非空的 ESLint 豁免，通过时打印豁免总数。任一规则达到三处就输出 `Rule review suggested: <rule> has <count> exemptions`，退出码保持为 0。频繁出现合理豁免时，复审规则范围，必要时放宽或移除。

### 4. 个人信息与凭据防泄露护栏

`tools/guards/privacy-guard.mjs` 集成在 `check-repo-guards.mjs`（随 `pnpm lint`、`pnpm arch:check`、`pnpm verify` 与 CI 自动执行），同时由仓库钩子 `.githooks/pre-commit` 在每次提交前对暂存文件即时校验（执行 `git config core.hooksPath .githooks` 启用）。护栏会阻断以下内容进入仓库：
- 非占位符本机绝对路径（`/Users/<name>/...`、`/home/<name>/...`、`C:\Users\<name>\...`、`file:///Users/<name>/...`）；请使用仓库相对路径、`~/` 或 `/Users/example` 等占位符。
- 私钥 PEM、高置信度平台 Token（如 `ghp_`、`AIza`、`sk-`、`AKIA`）以及硬编码的 Apple `DEVELOPMENT_TEAM`。
- 文档或 SSH 命令中的非保留公网 IPv4（示例请统一使用 RFC 5737 网段如 `203.0.113.10` 或占位符）。
- 未忽略的本地交接文档与敏感凭据文件（`docs/HANDOFF.md`、`*.local.md`、`.env`、`*.p8`、`*.p12`、`*.mobileprovision`、`id_rsa`、`id_ed25519` 等）。

---

## 三、第三层：确定性验证体系（评测 Harness，不赌大模型）

### 1. 协议边界假引擎 `tools/fake-agy`（核心替代内存 `MOCK_ACP`）
不在业务代码里写 `if (MOCK_ACP)` 分支，而是把假引擎建在**真实子进程 + 真实 stdio ACP v1 NDJSON 协议边界**上，让 Gateway、Event Collapser、SQLite、WS、推送、前端的**每一行真实代码全部跑通**：
- **剧本化行为**：按场景 JSON 顺序输出流式文本、多步 `tool_call`/`tool_call_update`、`session/request_permission`（含缺 `title`、无 `allow_once` 等脏载荷）。
- **故障注入**：模拟进程卡死、提前异常退出、非法 JSON、未知 `sessionUpdate` 类型、限流报错、挂起超时。
- **闸门文件（Gate）**：在 `fake-agy` **以及 Gateway 测试进程的数据库提交前后/广播前**放置闸门——由外部测试控制器精准终止并重启 Gateway，**零 `sleep` 复现 4 个宕机时点与双端抢答**。
- **输入落盘（Dump）**记录 Fake AGY 的 argv、环境变量名、提示块与字符计数及上下文注入摘要。测试覆盖假密钥标记和提示正文均未落盘。

### 2. 隔离实例 + 本机替身 + 功能地图
- **隔离启动器（`tools/hachimi-ctl`）**使用临时 `HOME` 与 SQLite、自动分配端口，并用环境白名单把 `PATH` 限定为测试可执行文件目录。隔离态 `HACHIMI_ISOLATED=1` 封闭真实 SSH 和网关外部 HTTP 通道。
- **SSH 部署**需提供 `HACHIMI_TEST_VPS_PAIRING_FILE` 才能在隔离态启用，部署结果读取本机配对 fixture。直接构造无 fixture 的隔离部署运行器会抛错。
- **HTTPS 出站**由网关共享传输统一校验，包括 HTTPS Composio Broker。隔离态在 DNS 前拒绝与 `testLoopback` 不符的目标，匹配的主机也要求所有解析结果均为 `127.0.0.1` 才能建连。本机 HTTP Broker fixture 继续走环回传输，APNs 测试只允许 `http://127.0.0.1:<port>`。
- **功能地图（`docs/FEATURE_MAP.md`）**：维护所有核心用户入口的统一命名、驱动步骤与预期产物（Agent 和人共享同一份词汇表），配套 Playwright 双视口回归（Mac `1280×800` + iPhone `390×844`）。
- **真实 AGY 冒烟**由 `HACHIMI_RUN_REAL_SMOKE=1 pnpm smoke:agy` 或显式启动的 `hachimi-smoke.service` 启用。默认返回一行跳过 JSON，退出码为 0。`--web-tool` 是冒烟子进程入口，独立于该开关。

### 3. 属性测试与状态机测试（`fast-check`，零成本抓并发死角）
在 Day 3–6 与对应模块同步落地 3 组 `fast-check` 状态机/属性测试：
1. **同步游标状态机**：随机交错 `POST` 响应、WS 跳号/乱序/重复推送、断线 Delta 补拉 → 断言消息永不丢、永不重、绝不用自身 `POST` 推进接收游标。
2. **Event Collapser 属性测试**：随机生成含未知类型、乱序 patch、空 `title` 的 ACP 事件流 → 断言永不崩溃、永不向前端泄漏原始工具 JSON。
3. **审批与宕机状态机**：随机交错双端抢答、超时过期、取消、重启清扫 → 断言最多 1 个胜者、旧代次永不复活、副作用绝不自动重放。

### 4. 单一合入闸门命令：`pnpm verify`
GitHub Actions 在推送 `main` 和 PR 时使用 Ubuntu、Node 24、pnpm、stable Rust 和 Playwright Chromium 执行 `pnpm verify`，并安装保险库备份场景依赖的 `sqlite3` 命令。CI 设置 `HACHIMI_REQUIRE_CARGO=1`，缺少 Cargo 即失败。macOS 使用系统 Keychain，Ubuntu 编译和测试时 Keychain 凭据操作返回明确错误。

验证顺序如下。

1. `pnpm typecheck`（全仓严格类型检查）
2. `pnpm lint`（ESLint 业务规则 + 逃生口检查）
3. `pnpm arch:check`（`dependency-cruiser` 依赖图边界 + 1000 行文件上限守卫）
4. `pnpm test:unit`（Vitest 单测 + `fast-check` 属性/状态机测试）
5. `pnpm build:check`（Web 构建、桌面网关打包、`cargo check`、`cargo clippy`、`cargo test` 与 macOS `swiftc -parse`）
6. `pnpm test:scenarios`（基于 `fake-agy` 隔离实例的剧本场景与 4 宕机时点集成测试）
7. `pnpm test:e2e`（Playwright Mac `1280×800` + iPhone `390×844` 视觉与交互回归）

---

## 四、第四层：极简 `AGENTS.md` 原则
- 根目录 `AGENTS.md` 控制在 12 行以内，保留目录地图、功能地图、验证命令和护栏治理约定。普通功能修复保持护栏配置稳定，非预期返工或环境与协议问题在交付时简述根因。
