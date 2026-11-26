# Hachimi

- `packages/protocol/` 定义跨端共享协议。
- `apps/web/src/framework/` 封装平台能力和通用交互；`apps/web/src/product/` 实现用户功能。
- `apps/server/src/` 下的 `http/` 接入请求，`services/` 编排业务，`db/` 管 SQLite，`acp/` 驱动执行器，`push/` 管推送，`proactive/` 管主动任务。
- `tools/fake-agy/` 提供 ACP 假进程；`tools/hachimi-ctl/` 启动隔离实例；`tools/guards/` 实现仓库护栏。
- 按 [功能地图](docs/FEATURE_MAP.md) 查用户入口、驱动步骤和验收结果。
- 提交前运行 `pnpm verify`。
- 纠正即检查。每当发现重复错误或收到人工纠正，先补确定性规则或测试，再修业务代码。
