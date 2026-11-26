# Hachimi 功能地图

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 连接网关 | 在「设置 → 连接网关」保存地址和 Bearer Token | 空地址使用当前站点。远程地址需要 HTTPS。本机原生壳的 Bearer 存在系统钥匙串 | [游标与 HTTPS 单测](../apps/web/tests/sync-cursor.test.ts)、[双视口隔离网关夹具](../apps/web/tests/fixtures/isolated-gateway.ts) |
| 单窗口长期对话 | 打开「对话」，向上滚动后点「加载更早消息」，或在历史窗口点「返回最新」 | 刷新恢复同一条时间线。首屏一次读取 50 条，常驻消息和 DOM 最多 200 条。向上分页与断线补拉各自使用独立水位 | [双视口 10 万条历史](../apps/web/tests/history.spec.ts)、[游标单测](../apps/web/tests/sync-cursor.test.ts)、[重启恢复](../apps/web/tests/conversation.spec.ts) |
| 提交对话与语音 | 点击建议、输入任务、从附件发送纯附件，或用「语音输入」追加草稿 | IME 候选确认保留草稿，Shift+Enter 换行。后台执行时可继续提交。语音不可用时隐藏按钮，离开前台、发送、取消或切换网关时停止语音 | [输入框](../apps/web/tests/composer.spec.ts)、[语音浏览器回归](../apps/web/tests/voice.spec.ts)、[语音控制器](../apps/web/tests/voice-controller.test.ts) |
| 后台任务与定向控制 | 在顶部任务条观察状态与经过时间，通过胶囊「停止」「插话」或「查看全部 N 项」 | 无任务时零占位，有任务时首屏最多 5 个胶囊。每次操作给网关发送目标任务和代次，停止一个任务时兄弟任务保持运行 | [并发、停止与插话](../apps/web/tests/conversation.spec.ts) |
| 工具审批与恢复 | 在两个标签页打开同一工作台，处理带任务上下文的「操作确认」卡片 | 精确的单次允许、拒绝与取消选项实时同步。重启后过期审批消失，时间线保留需核对的外部结果 | [双页审批与重启](../apps/web/tests/conversation.spec.ts)、[审批剧本](../tools/hachimi-ctl/fixtures/dot-approval.json) |
| 研究结果与附件 | 选择、粘贴或拖放最多三个图片或文本文件、预览并发送。通过消息里的链接下载 | Bearer 鉴权读取预览与下载。支持封存附件和旧工作区文件。助手 Markdown 使用正文或附件链接呈现外部图片引用 | [上传、预览、纯附件投递与下载](../apps/web/tests/attachments.spec.ts)、[旧工作区报告](../tools/hachimi-ctl/tests/proactive-push.test.ts) |
| 自动化与定时提醒 | 在导航打开「自动化」，设置提醒内容、Cron、IANA 时区，或暂停、启用、删除 | 提醒自动归属主会话，每次触发写入时间线并推送。例程与 Heartbeat 管理留给 Phase 3B | [双视口提醒](../apps/web/tests/reminders.spec.ts)、[调度与推送](../tools/hachimi-ctl/tests/proactive-push.test.ts) |
| 审批与任务通知 | iPhone App 注册 APNs Token 后接收网关通知 | 审批和提醒不受 Mac 前台影响。任务完成和 Heartbeat 在明确存在前台 UI 时抑制推送。打开通知进入主对话，Token 轮换先注册新 Token，再注销旧 Token | [原生桥单测](../apps/web/tests/capacitor-bridge.test.ts)、[隔离推送](../tools/hachimi-ctl/tests/proactive-push.test.ts)、[锁屏签收指南](./ACCEPTANCE_GUIDE.md) |
| 记忆中心 | 在「记忆」编辑并保存 SOUL.md、USER.md 或 MEMORY.md | 新版本通过 WS 更新。过期草稿收到 409 时仍可查看，点「重新加载」同步最新版本后再编辑 | [双视口实时更新与冲突恢复](../apps/web/tests/settings.spec.ts)、[记忆隔离 API](../tools/hachimi-ctl/tests/workbench-api.test.ts) |
| 模型与思考档位 | 从输入框下方选择模型和思考档位 | 协商后才显示网关实际提供的选项，保存后刷新仍生效 | [双视口配置协商](../apps/web/tests/settings.spec.ts)、[配置隔离 API](../tools/hachimi-ctl/tests/workbench-api.test.ts) |
| 导航与外观 | 桌面展开 56px 导航栏至 180px，手机打开导航抽屉。打开「设置 → 外观主题」选择浅色、深色或跟随系统 | 主题跨刷新保留，跟随系统即时响应变化。应用和保险库分别注明 Phase 2B 与 Phase 3A 的入口用途 | [双视口主题持久化与 4.5:1 对比度](../apps/web/tests/settings.spec.ts) |
| Heartbeat 巡检 | 在工作区 `HEARTBEAT.md` 的 `## Active Tasks` 写入任务，按需开启网关开关 | 默认关闭。活动时段内、任务有效且存在会话时才调用执行器，通知要求 evaluator 明确给出布尔值 true。触发限流、认证失效或连续失败时暂停并生成告警 | [门控和熔断单测](../apps/server/tests/heartbeat.test.ts)及[隔离场景](../tools/hachimi-ctl/tests/proactive-push.test.ts) |
| Mac 和 iPhone 原生壳 | 从 Xcode 安装 iOS App 或执行 Tauri 启动，在「连接网关」填写地址和 Bearer | 共用 Hachimi 工作台。iPhone 回前台或联网恢复立即重连，输入框响应原生键盘高度。Mac 窗口初始 `1280×800` | [验收指南](./ACCEPTANCE_GUIDE.md)、[iOS 权限说明](../apps/web/ios/App/App/Info.plist) |
| 云电脑查看与接管 | 启用能力后从顶部打开「云电脑」，在桌面并排查看、在手机全高抽屉查看 | 默认折叠与只读。第二位控制者收到 409，交还或主动关窗立即释放控制。断线保护 60 秒 | [双视口 RFB 分栏与接管](../apps/web/tests/screen.spec.ts)、[真实 WS/TCP 场景](../tools/hachimi-ctl/tests/desktop.test.ts) |
| 裸机部署与真实 agy 诊断 | 运行部署脚本，再运行 `sudo systemctl start hachimi-smoke.service`，或在已配置的执行器账号中运行 `pnpm smoke:agy` | `agy acp --sandbox` 协商 `accept-edits`。冒烟验证终端阻止读取外部合成标记、工作区可写、完成公开网页抓取及 Markdown 报告。脱敏 JSON 输出 `passed`，失败时附 `stage`、`errorCode` 和 `detail` | [部署和签收步骤](./ACCEPTANCE_GUIDE.md)及[执行器 socket 场景](../tools/hachimi-ctl/tests/executor-socket.test.ts) |

开发时，Vite 将同源的 `/api` 和 `/ws` 默认代理到 `http://127.0.0.1:8787`。设置 `HACHIMI_GATEWAY_URL` 可覆盖代理目标。前端可从 `VITE_HACHIMI_SERVER_URL` 读取构建默认地址。真实 Bearer 通过连接设置输入。

Mac `1280×800` 和 iPhone `390×844` 回归共用 [隔离网关夹具](../apps/web/tests/fixtures/isolated-gateway.ts)。每个用例通过 `hachimi-ctl` 启动真实网关和 fake-agy，使用独立 SQLite 与闸门目录。首次运行先用 `pnpm setup:browsers` 准备 Chromium，再运行 `pnpm verify`。关键状态截图和可回放 trace 落在 Playwright 的 `test-results/`。历史压力回归用分页生成的合成数据，只生成请求涉及的消息；其余工作台回归使用真实隔离网关。两个视口使用 Chromium，Safari 与安装版 iPhone 语音需要在对应设备单独签收。

Task 2B 从 [prompt-kit 源码](../references/prompt-kit/components/prompt-kit/)移植对话容器、滚动按钮、消息、Markdown、加载动效、系统消息和建议胶囊，从其 shadcn 原语中提取 `cn` 与 Button。排版参考 [Zola 全局样式](../references/zola/app/globals.css)及其[对话与消息](../references/zola/app/components/chat/)，同步参考 [Happy InvalidateSync](../references/happy/packages/happy-cli/src/utils/sync.ts)、[LocalStore](../references/happy/packages/happy-ios/Sources/HappyStore/LocalStore.swift)、[apiSession](../references/happy/packages/happy-cli/src/api/apiSession.ts) 和 [SocketIOClient](../references/happy/packages/happy-ios/Sources/HappyCore/Realtime/SocketIOClient.swift)。

## Task 3 网关配置

- 工作区由 `HACHIMI_WORKSPACE` 指定，默认使用网关当前目录。单份记忆和巡检 Markdown 文件限 32 KiB，单份报告限 8 MiB。定时提醒支持标准五段 Cron，也支持带秒的六段表达式。提醒的四个 REST 操作均使用 Bearer 鉴权。
- 交互由 `HACHIMI_INTERACTIVE_ENABLED` 控制，调度由 `HACHIMI_REMINDERS_ENABLED` 控制，两项默认开启。Heartbeat 由 `HACHIMI_HEARTBEAT_ENABLED` 控制，默认关闭。
- 启用 Heartbeat 时可配置 `HACHIMI_HEARTBEAT_ACTIVE_HOURS`（默认 `08:00-22:00`，起止相同表示全天）、`HACHIMI_HEARTBEAT_TIME_ZONE`（默认 UTC）、`HACHIMI_HEARTBEAT_INTERVAL_MS`（默认 30 分钟）、`HACHIMI_HEARTBEAT_DAILY_LIMIT`（默认 12 次执行器调用，巡检和判定分别计数）及 `HACHIMI_HEARTBEAT_ERROR_LIMIT`（默认连续 3 次）。熔断状态跨重启保留。恢复时显式设为 `false` 启动一次以解除暂停，再设为 `true` 启动。
- 生产 APNs 使用 `HACHIMI_APNS_KEY_ID`、`HACHIMI_APNS_TEAM_ID`、`HACHIMI_APNS_KEY_PATH` 和 `HACHIMI_APNS_TOPIC`，通过 `HACHIMI_APNS_ENV=production|sandbox` 选择 Apple 主机。隔离启动器设置 `HACHIMI_ISOLATED=1`，只允许 `HACHIMI_APNS_URL=http://127.0.0.1:<port>`。

## 工作台 Phase 1A 后端

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 唯一主会话与同步 | 迁移含历史会话、空会话及提醒的 v1/v2 库。拉取 bootstrap、向上分页、断线后按 `after_seq` 续接 | 优先选择最近的非空会话并迁入活跃提醒。保留旧会话及历史链接。首屏在同一 SQLite 读事务返回有界尾页、任务和审批。v1 事件与 REST 序号连续，主会话旧取消恒为 409 | [迁移、WAL 交错与 10 万条后端尾页](../apps/server/tests/workbench-db.test.ts)、[v1 重连](../tools/hachimi-ctl/tests/workbench-api.test.ts) |
| Router 派发与隔离 | `POST /api/primary/messages` 投递文本或附件。占满 Worker 并接管桌面，再发明确停止指令 | 默认短事务入队并生成回执。启用 Router 时通过独立通道处理定向操作，子任务幂等。工具回包丢失且重启后只有一次执行。仅有不可信标题、附件或 Worker 回流时，额外变更次数为零 | [编排隔离场景](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| Worker 预算与止停 | 并发投递、取消 A、审批 B、触发共享进程退出或等待审批过期 | 逻辑入队无人工上限，默认一槽且内存原子预留。A 停不下来时隔离 A，B 的审批、结果及桌面租约正常。共享进程异常退出逐回合记为结果未知。看门狗记录超时通知 | [预算单测](../apps/server/tests/workbench-budget.test.ts)、[编排隔离场景](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| 停后插话与操作回执 | 对 Worker 按 ID 和代次插话，在正常结束与失去操作回执时分别重启 | 审批即时失效。旧执行排空后才用新 ACP 会话推进。已确认操作进入接续上下文。未知操作留待人工核对且禁止重放 | [编排隔离场景](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| 记忆中心 | `GET /api/memory`、`PATCH /api/memory/:key` | 跳过未修改模板，迁移和标记同事务。过期文档版本返回 409，清空后重启仍为空。回合读取入队时冻结的记忆版本 | [记忆 API 隔离场景](../tools/hachimi-ctl/tests/workbench-api.test.ts)、[上下文水位](../apps/server/tests/workbench-db.test.ts) |
| 上传、封存与下载 | `POST /api/attachments`、`GET /api/attachments/:id`。Worker 产出报告后修改源文件 | 鉴权后读取上传，检查格式、图像尺寸及五层预算。支持纯附件入队，重复 localId 更改载荷返回 409。报告下载继续返回先前封存的字节 | [附件 API 与预算](../tools/hachimi-ctl/tests/workbench-api.test.ts)、[磁盘配额和安全目录](../apps/server/tests/workbench-attachments.test.ts)、[不可变报告](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| ACP 协商 | `GET /api/v2/capabilities`、`GET/PATCH /api/primary/config` | 无法确认 accept-edits 时拒绝执行。模型与思考档位按实际选项切换并核对回包。使用量落库。并发回合各自过滤 ACP 文本开头的转义残留 | [协商隔离场景](../tools/hachimi-ctl/tests/workbench-api.test.ts)、[独立过滤器](../apps/server/tests/workbench-budget.test.ts) |

正式环境的工作台 Worker 使用独立的 `workbench.sock` 和 `hachimi-workbench` 工具白名单。目标 VPS 签收包括 `agy 1.5.18` 的模式与配置回包、工具禁用及报告目录写入边界、图片与嵌入文本消费、usage 更新、正式套接字上多槽重叠和隔离取消。验证后分别启用 `HACHIMI_WORKBENCH_WORKER_VERIFIED`、`HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED`、`HACHIMI_WORKBENCH_MULTISLOT_VERIFIED`。默认 `HACHIMI_MAX_WORKER_SLOTS=1`。浏览器 DOM、Safari、iPhone 语音和 Phase 2 的业务 MCP Broker 由对应阶段签收。 [Antigravity ACP flags](https://antigravity.google/docs/ide/extensions/acp) · [Custom agent tool allowlists](https://antigravity.google/docs/build-plugins/)

模型协调默认关闭。启用时 `HACHIMI_ROUTER_MODEL_SOCKET` 指向可信的纯模型服务，网关用换行分隔的 JSON 发送 `prompt`，接收 `text`、`tool`、`done`，并将 `tool_result` 回传。连接只传当前用户输入、该消息的附件 ID 和四个协调工具名。用户可以用 `/stop <turnId> <generation>` 或 `/steer <turnId> <generation> <instruction>` 明确授权，也可通过定向 REST 操作。接入生产桌面 Worker 时需配置独立的 `HACHIMI_WORKBENCH_DESKTOP_EXECUTOR_SOCKET`，并签收该通道后启用 `HACHIMI_WORKBENCH_DESKTOP_VERIFIED`。正文以 `/desktop` 明确请求该能力。
