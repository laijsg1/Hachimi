# Hachimi

- `packages/protocol/` 定义跨端共享协议。
- `apps/web/src/framework/` 封装平台能力和通用交互；`apps/web/src/product/` 实现用户功能。
- `apps/server/src/` 下的 `http/` 接入请求，`services/` 编排业务，`db/` 管 SQLite，`acp/` 驱动执行器，`push/` 管推送，`proactive/` 管主动任务。
- `tools/fake-agy/` 提供 ACP 假进程（当真实 `agy` 与 `fake-agy` 行为出现差异时，须同步更新 `tools/fake-agy/` 并补单测以对齐真实表现）；`tools/hachimi-ctl/` 启动隔离实例；`tools/guards/` 实现仓库护栏。
- 按 [功能地图](docs/FEATURE_MAP.md) 查用户入口、驱动步骤和验收结果。
- 提交前运行 `pnpm verify`。
- 普通功能与修复任务勿自行修改 `tools/guards/`、`eslint.config.mjs`、`.dependency-cruiser.cjs`。遇到非预期返工或环境/协议坑，在交付说明末尾用 1–2 行注明根因。
- 重复出现 ≥ 2 次的问题再专项沉淀为规则或测试。新增经验类 Lint 规则默认归入可带理由豁免档，若某规则频繁触发合理豁免则及时放宽或移除。
- 最高优先级是保证 AI 实际效果与用户少打扰：严禁为了边缘/低风险安全性弹窗打断或让用户反复审批（正常浏览网页/点击导航、读取项目文件、创建子任务、常规公开检索巡航等一律无感直通；仅对密钥物理隔离与真正不可逆的高风险外部写操作保留确认）；本机与 VPS 统一同一套权限与执行架构（仅底层 OS 沙箱实现不同）。
- 代码只做 UI 容器、状态同步与底线安全（密钥隔离、不可逆外部写确认）；语义理解、记忆提炼、意图判断、目录与 worktree 管理等交由模型自主完成（`Neon` 与 `Hydrogen` 结合：复杂语境理解、提炼与洞察用 `Neon`，简单分类与微核验交给 `Hydrogen`；不为省 Token 写正则规则、前置藏工具或拍平裁剪工具输出）。
- Prompt Cache 优先原则（红线）：任何架构、会话生命周期与提示词设计都必须优先保护 Prompt Cache（KV Cache）前缀稳定与命中率。严禁在 `systemPrompt` / 工具声明 / 会话前序上下文中塞入高频变动字段，亦严禁因非安全边界的轻量状态变更（如切换 UI 语言、普通配置微调等）令 `digest` / `environmentDigest` 失效从而重建常驻 Router/Worker 会话；静态指导与初始环境仅在新建/冷启动会话（或压缩后首轮）注入，会话中途的轻量状态变化一律通过当轮一次性增量消息通知模型，待下次进程自然重建时再写入新会话的 `systemPrompt`。
- 交互保持唯一助理心智、跨会话自动感知与零手动维护负担，不限制用户工作流，桌面弹性布局与 iOS 原生手感同步设计。
- 严禁为迁就安全测试写出「静态玩具白名单、只写不可用空壳、封死先读后派、默认关闭门禁或测试专属特权开关」：功能须零额外环境变量开箱即用，测试夹具须复用生产默认启动配置，并以源码未出现的动态输入与真实手势链验证泛化能力。
- 评测留出集隔离（硬约束）：严禁任何负责开发、调优或排障的 Agent 读取、搜索、打印或分析 `tools/evals/datasets/holdout/` 题目内容，亦严禁查看 `holdout` 运行产出的 `records.local.json` 与逐题明细；`holdout` 仅允许通过 `pnpm eval:run --split holdout` 与 `pnpm eval:compare` 消费汇总门禁判定，严禁针对 `holdout` 调参或改提示词。`holdout` 运行仅落盘汇总数字（通过数与判定），禁止输出单题内容及写入 `records.local.json`、`telemetry.local.json`、`outputs.local.jsonl` 等明细，由 ESLint 红线规则 `hachimi/no-holdout-detail-output` 强制执行。
- 双端真实环境隔离回归约束：凡改动涉及 ACP/Worker/Router 执行器、MCP 工具 Schema、沙箱、`deploy/`、`desktop-daemon/`、持久化目录权限或跨端核心交互，不得仅凭 `fake-agy` 单测签收——须在不中断生产服务、零污染生产库前提下，并行完成 ① macOS 本机模式隔离网关 + 真实 `agy` 前端实测 与 ② VPS 远端零停机隔离栈实测（部署后另在 VPS 执行 `sudo systemctl start hachimi-worker-smoke.service` 与 `pnpm smoke:vps` 验证真实沙箱、`workbench.sock` 与持久化 `HOME`）；前端实测不得只验单一模块（如仅验云电脑），须按需覆盖子会话、`/compact`、模型/档位、配对撤销、i18n 与移动端 `390×844`，并将新增高价值验收路径同步沉淀为 `fake-agy` E2E（`apps/web/tests/dual-mode-acceptance.spec.ts`）与真实隔离双模 Smoke（`apps/web/e2e-real/real-acceptance-smoke.spec.ts` / `pnpm smoke:e2e`）。
- 并发状态机与 TLA+ 模型同步约束：改动涉及 `docs/spec/*.tla` 所建模的并发边界（云电脑/内置浏览器租约、围栏、切窗、模式切换、Worker 会话缓存、Router 驻留生命周期）时，须同步更新对应 TLA+ 规约与配置并跑通 `bash tools/spec/check-models.sh`（或对应专项检查脚本），保持生产代码与形式化模型严格一致。
