# Hachimi 功能地图

| 用户功能 | 入口与驱动步骤 | 预期结果 | Task 2B 验收入口 |
| --- | --- | --- | --- |
| 连接网关 | 在顶部或侧栏打开「连接设置」，保存网关地址和 Bearer Token | 地址可留空使用同源。连接状态显示「已连接」「重连中」或「未配置」，设置保存在当前浏览器 | 双视口用真实隔离网关验证设置、刷新和重连 |
| 新建与切换会话 | 桌面展开侧栏，手机打开会话抽屉，选择「新建会话」或已有会话 | 当前会话可刷新恢复。空会话展示问候和任务建议，点击建议填入草稿 | 双视口重启用例通过侧栏或抽屉新建会话并刷新 |
| 发起对话 | 选择任务建议或在输入框输入任务，确认候选字后按 Enter 或点击发送 | 中文 IME 确认保留草稿，Shift+Enter 换行。收到持久化消息后显示用户气泡 | [输入框回归](../apps/web/tests/composer.spec.ts)，覆盖 16px、初始焦点、IME 和真实消息提交 |
| 后台任务与停止 | 发起任务，在进度区观察状态，必要时点击「停止」 | 呼吸动效展示柔和状态和后端耗时心跳。停止请求送达网关后显示「任务已停止」 | [双视口对话回归](../apps/web/tests/conversation.spec.ts)与[挂起剧本](../tools/hachimi-ctl/fixtures/dot-stop.json) |
| 工具审批 | 在两个标签页打开同一会话，从卡片选择「允许一次」「拒绝」或「取消」 | 有可辨认操作和单次授权选项时可允许一次，允许和拒绝回传各自的精确选项 ID。决定送达后双页实时收起卡片 | [双视口对话回归](../apps/web/tests/conversation.spec.ts)与[审批剧本](../tools/hachimi-ctl/fixtures/dot-approval.json) |
| 断线与中断恢复 | 打开一个有待审批项的会话，重启网关 | 自动换票重连并刷新会话增量、活动会话快照和连续消息。运行中断时显示「执行中断，外部结果待核对」，过期的待确认卡消失 | [游标属性测试](../apps/web/tests/sync-cursor.test.ts)与[双视口对话回归](../apps/web/tests/conversation.spec.ts) |
| 研究结果与附件 | 在对话中查看完成结果 | 助手输出以无边框 Markdown 呈现标题、列表和链接 | [审批剧本](../tools/hachimi-ctl/fixtures/dot-approval.json)包含 Markdown 结果。附件生成与打开待接入 |
| 定时提醒 | 设置提醒，点击锁屏通知打开对应会话 | 按计划提醒一次，冷启动定位到会话 | 调度与真机推送待接入 |
| 云桌面查看与接管 | 从会话进入云桌面抽屉 | 查看远端画面，持有租约时可操作 | 独立签收项 |

开发时，Vite 将同源的 `/api` 和 `/ws` 默认代理到 `http://127.0.0.1:8787`。设置 `HACHIMI_GATEWAY_URL` 可覆盖代理目标。前端可从 `VITE_HACHIMI_SERVER_URL` 和 `VITE_HACHIMI_BEARER_TOKEN` 读取构建默认值，真实 Token 可直接在连接设置中输入。

Mac `1280×800` 和 iPhone `390×844` 回归共用 [隔离网关夹具](../apps/web/tests/fixtures/isolated-gateway.ts)。每个用例通过 `hachimi-ctl` 启动真实网关和 fake-agy，使用独立 SQLite 与闸门目录。首次运行先用 `pnpm setup:browsers` 准备 Chromium，再运行 `pnpm verify`。关键状态截图落在 Playwright 的 `test-results/`。

Task 2B 从 [prompt-kit 源码](../references/prompt-kit/components/prompt-kit/)移植对话容器、滚动按钮、消息、Markdown、加载动效、系统消息和建议胶囊，从其 shadcn 原语中提取 `cn` 与 Button。排版参考 [Zola 全局样式](../references/zola/app/globals.css)及其[对话与消息](../references/zola/app/components/chat/)，同步参考 [Happy InvalidateSync](../references/happy/packages/happy-cli/src/utils/sync.ts)、[LocalStore](../references/happy/packages/happy-ios/Sources/HappyStore/LocalStore.swift)、[apiSession](../references/happy/packages/happy-cli/src/api/apiSession.ts) 和 [SocketIOClient](../references/happy/packages/happy-ios/Sources/HappyCore/Realtime/SocketIOClient.swift)。
