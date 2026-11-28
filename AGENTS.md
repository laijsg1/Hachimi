# Hachimi

- `packages/protocol/` 定义跨端共享协议。
- `apps/web/src/framework/` 封装平台能力和通用交互；`apps/web/src/product/` 实现用户功能。
- `apps/server/src/` 下的 `http/` 接入请求，`services/` 编排业务，`db/` 管 SQLite，`acp/` 驱动执行器，`push/` 管推送，`proactive/` 管主动任务。
- `tools/fake-agy/` 提供 ACP 假进程；`tools/hachimi-ctl/` 启动隔离实例；`tools/guards/` 实现仓库护栏。
- 按 [功能地图](docs/FEATURE_MAP.md) 查用户入口、驱动步骤和验收结果。
- 提交前运行 `pnpm verify`。
- 普通功能与修复任务勿自行修改 `tools/guards/`、`eslint.config.mjs`、`.dependency-cruiser.cjs`。遇到非预期返工或环境/协议坑，在交付说明末尾用 1–2 行注明根因。
- 重复出现 ≥ 2 次的问题再专项沉淀为规则或测试。新增经验类 Lint 规则默认归入可带理由豁免档，若某规则频繁触发合理豁免则及时放宽或移除。
- 最高优先级是保证 AI 实际效果与用户少打扰：严禁为了边缘/低风险安全性弹窗打断或让用户反复审批（正常浏览网页/点击导航、读取项目文件、创建子任务、常规公开检索巡航等一律无感直通；仅对密钥物理隔离与真正不可逆的高风险外部写操作保留确认）。
- 代码只做 UI 容器、状态同步与底线安全（密钥隔离、不可逆外部写确认）；语义理解、记忆提炼、意图判断、目录与 worktree 管理等交由模型自主完成（`Neon` 与 `Hydrogen` 结合：复杂语境理解、提炼与洞察用 `Neon`，简单分类与微核验交给 `Hydrogen`；不为省 Token 写正则规则、前置藏工具或拍平裁剪工具输出）。
- 交互保持唯一助理心智、跨会话自动感知与零手动维护负担，不限制用户工作流，桌面弹性布局与 iOS 原生手感同步设计。
