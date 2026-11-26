# Hachimi 功能地图

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 连接网关 | 在顶部或侧栏打开「连接设置」，保存网关地址和 Bearer Token | 地址可留空使用同源。连接状态显示「已连接」「重连中」或「未配置」，浏览器保存在当前浏览器，iOS 和 Mac 的 Bearer 保存在系统 Keychain | 双视口用真实隔离网关验证设置、刷新和重连 |
| 新建与切换会话 | 桌面展开侧栏，手机打开会话抽屉，选择「新建会话」或已有会话 | 当前会话可刷新恢复。空会话展示问候和任务建议，点击建议填入草稿 | 双视口重启用例通过侧栏或抽屉新建会话并刷新 |
| 发起对话 | 选择任务建议或在输入框输入任务，确认候选字后按 Enter 或点击发送 | 中文 IME 确认保留草稿，Shift+Enter 换行。收到持久化消息后显示用户气泡 | [输入框回归](../apps/web/tests/composer.spec.ts)，覆盖 16px、初始焦点、IME 和真实消息提交 |
| 后台任务与停止 | 发起任务，在进度区观察状态，必要时点击「停止」 | 呼吸动效展示柔和状态和后端耗时心跳。停止请求送达网关后显示「任务已停止」 | [双视口对话回归](../apps/web/tests/conversation.spec.ts)与[挂起剧本](../tools/hachimi-ctl/fixtures/dot-stop.json) |
| 工具审批 | 在两个标签页打开同一会话，从卡片选择「允许一次」「拒绝」或「取消」 | 有可辨认操作和单次授权选项时可允许一次，允许和拒绝回传各自的精确选项 ID。决定送达后双页实时收起卡片 | [双视口对话回归](../apps/web/tests/conversation.spec.ts)与[审批剧本](../tools/hachimi-ctl/fixtures/dot-approval.json) |
| 断线与中断恢复 | 打开一个有待审批项的会话，重启网关 | 自动换票重连并刷新会话增量、活动会话快照和连续消息。运行中断时显示「执行中断，外部结果待核对」，过期的待确认卡消失 | [游标属性测试](../apps/web/tests/sync-cursor.test.ts)与[双视口对话回归](../apps/web/tests/conversation.spec.ts) |
| 研究结果与附件 | 在对话中查看完成结果，点击报告链接下载 | 助手输出以无边框 Markdown 呈现。`[报告](reports/文件名.md)` 可关联工作区内的现有报告并通过 Bearer 下载，支持单层 `.md`、`.txt`、`.json`、`.png` 文件 | [隔离场景](../tools/hachimi-ctl/tests/proactive-push.test.ts)覆盖附件挂载、授权下载及路径越界拒绝 |
| 定时提醒 | 从顶部铃铛打开「定时提醒」，选择会话并设定内容、Cron 与 IANA 时区，可暂停、启用或删除 | 每次触发在会话显示「定时提醒」，同时写入发件箱，Mac 前台时仍推送。重启跳过离线时段，不重复生成已记录的触发点 | [双视口脚本](../apps/web/tests/reminders.spec.ts)及[隔离场景](../tools/hachimi-ctl/tests/proactive-push.test.ts) |
| 审批与任务通知 | iPhone App 注册 APNs Token 后接收网关通知 | 审批和定时提醒不受 Mac 前台影响。任务完成和 Heartbeat 只有在明确存在前台 UI 时抑制。通知携带会话 ID，点击后加载对应会话并去重。Token 轮换先注册新 Token，再注销旧 Token | [本机 HTTP/2 隔离场景](../tools/hachimi-ctl/tests/proactive-push.test.ts)覆盖推送、410 清理与中断投递。[原生桥单测](../apps/web/tests/capacitor-bridge.test.ts)覆盖轮换、冷热启动去重与回网唤醒。锁屏及 APNs 真机签收见验收指南 |
| 工作区记忆 | 编辑工作区的 `AGENTS.md`、`SOUL.md`、`USER.md` 或 `memory/MEMORY.md` 后开启新会话 | ACP 新建会话的首个 prompt 带上自定义内容，空文件和未修改的默认模板跳过 | [工作区单测](../apps/server/tests/workspace.test.ts)和[隔离场景](../tools/hachimi-ctl/tests/proactive-push.test.ts)核对摘要与首轮注入 |
| Heartbeat 巡检 | 在工作区 `HEARTBEAT.md` 的 `## Active Tasks` 写入任务，按需开启网关开关 | 默认关闭。活动时段内、任务有效且存在会话时才调用执行器，通知要求 evaluator 明确给出布尔值 true。触发限流、认证失效或连续失败时暂停并生成告警 | [门控和熔断单测](../apps/server/tests/heartbeat.test.ts)及[隔离场景](../tools/hachimi-ctl/tests/proactive-push.test.ts) |
| Mac 和 iPhone 原生壳 | 从 Xcode 安装 iOS App 或执行 Tauri 启动，在连接设置填写地址和 Bearer | 共用 Dot 界面。iPhone 回前台或联网恢复立即重连，键盘高度驱动输入框。Mac 窗口初始 `1280×800` | [验收指南](./ACCEPTANCE_GUIDE.md) |
| 云桌面查看与接管 | 网关启用后从顶部「云电脑」打开抽屉并选择模式 | 只读画面可共享。第二位控制者收到 409，断线保护 60 秒，交还立即关闭原控制连接 | [租约单测](../apps/server/tests/desktop-lease.test.ts)与[真实 WS/TCP 场景](../tools/hachimi-ctl/tests/desktop.test.ts) |
| 裸机部署与真实 agy 诊断 | 运行部署脚本，再运行 `sudo systemctl start hachimi-smoke.service`，或在已配置的执行器账号中运行 `pnpm smoke:agy` | `agy acp --sandbox` 协商 `accept-edits`。冒烟验证终端阻止读取外部合成标记、工作区可写、完成公开网页抓取及 Markdown 报告。脱敏 JSON 输出 `passed`，失败时附 `stage`、`errorCode` 和 `detail` | [部署和签收步骤](./ACCEPTANCE_GUIDE.md)及[执行器 socket 场景](../tools/hachimi-ctl/tests/executor-socket.test.ts) |

开发时，Vite 将同源的 `/api` 和 `/ws` 默认代理到 `http://127.0.0.1:8787`。设置 `HACHIMI_GATEWAY_URL` 可覆盖代理目标。前端可从 `VITE_HACHIMI_SERVER_URL` 读取构建默认地址。真实 Bearer 通过连接设置输入。

Mac `1280×800` 和 iPhone `390×844` 回归共用 [隔离网关夹具](../apps/web/tests/fixtures/isolated-gateway.ts)。每个用例通过 `hachimi-ctl` 启动真实网关和 fake-agy，使用独立 SQLite 与闸门目录。首次运行先用 `pnpm setup:browsers` 准备 Chromium，再运行 `pnpm verify`。关键状态截图落在 Playwright 的 `test-results/`。

Task 2B 从 [prompt-kit 源码](../references/prompt-kit/components/prompt-kit/)移植对话容器、滚动按钮、消息、Markdown、加载动效、系统消息和建议胶囊，从其 shadcn 原语中提取 `cn` 与 Button。排版参考 [Zola 全局样式](../references/zola/app/globals.css)及其[对话与消息](../references/zola/app/components/chat/)，同步参考 [Happy InvalidateSync](../references/happy/packages/happy-cli/src/utils/sync.ts)、[LocalStore](../references/happy/packages/happy-ios/Sources/HappyStore/LocalStore.swift)、[apiSession](../references/happy/packages/happy-cli/src/api/apiSession.ts) 和 [SocketIOClient](../references/happy/packages/happy-ios/Sources/HappyCore/Realtime/SocketIOClient.swift)。

## Task 3 网关配置

- 工作区由 `HACHIMI_WORKSPACE` 指定，默认使用网关当前目录。单份记忆和巡检 Markdown 文件限 32 KiB，单份报告限 8 MiB。定时提醒支持标准五段 Cron，也支持带秒的六段表达式。提醒的四个 REST 操作均使用 Bearer 鉴权。
- 交互由 `HACHIMI_INTERACTIVE_ENABLED` 控制，调度由 `HACHIMI_REMINDERS_ENABLED` 控制，两项默认开启。Heartbeat 由 `HACHIMI_HEARTBEAT_ENABLED` 控制，默认关闭。
- 启用 Heartbeat 时可配置 `HACHIMI_HEARTBEAT_ACTIVE_HOURS`（默认 `08:00-22:00`，起止相同表示全天）、`HACHIMI_HEARTBEAT_TIME_ZONE`（默认 UTC）、`HACHIMI_HEARTBEAT_INTERVAL_MS`（默认 30 分钟）、`HACHIMI_HEARTBEAT_DAILY_LIMIT`（默认 12 次执行器调用，巡检和判定分别计数）及 `HACHIMI_HEARTBEAT_ERROR_LIMIT`（默认连续 3 次）。熔断状态跨重启保留。恢复时显式设为 `false` 启动一次以解除暂停，再设为 `true` 启动。
- 生产 APNs 使用 `HACHIMI_APNS_KEY_ID`、`HACHIMI_APNS_TEAM_ID`、`HACHIMI_APNS_KEY_PATH` 和 `HACHIMI_APNS_TOPIC`，通过 `HACHIMI_APNS_ENV=production|sandbox` 选择 Apple 主机。隔离启动器设置 `HACHIMI_ISOLATED=1`，只允许 `HACHIMI_APNS_URL=http://127.0.0.1:<port>`。
