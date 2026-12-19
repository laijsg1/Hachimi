# Hachimi 功能地图

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| Mac 本机模式与 agy | 首次启动 Mac 客户端默认进入远程 VPS，在「通用 → 运行模式」可切换至本机模式（后续启动自动恢复已保存的运行模式）。未检测到 agy 时，点击「自动安装 agy」，查看下载、安装和网关重启进度 | 查找应用管理目录、`~/.local/bin`、Gemini CLI 目录、Homebrew、系统目录、Antigravity 应用和 PATH。默认运行 Google 官方安装器，安装完成后重新连接本机网关并显示路径。开发测试可用 `HACHIMI_AGY_INSTALL_CMD` 和 `HACHIMI_AGY_BIN_DIR` | [路径发现](../apps/desktop/src-tauri/src/agy_install.rs)、[安装与网关重连](../apps/web/tests/vps-mobile-pairing.spec.ts) |
| 一次性与长效配对、设备撤销 | 在「远程配对」粘贴 `hachimi-pair-v1:…`，核对目标主机并确认。VPS 部署与初始化请参考 [Hachimi 部署 Skill](../skills/hachimi-deploy/SKILL.md)；可在 VPS 执行 `sudo /opt/hachimi/deploy/pair-vps.sh` 签发普通设备配对码，使用 `--owner` 签发主设备配对码；运维普通设备配对支持可选 `--ttl-days <1..30>` / `--ttl-hours <1..720>` 与 `--max-uses <1..20>` | 默认配对码 5 分钟内可兑换一次；指定 `--ttl-days` / `--ttl-hours` 与 `--max-uses` 时仅限运维签发普通设备码（禁止与 `--owner` 组合）。设备配对长期有效，重开客户端或重启网关后自动恢复。主设备管理设备，普通设备可撤销自身。服务端撤销会断开设备并提示重新配对。「取消配对」移除当前客户端保存的凭据 | [双视口配对与撤销](../apps/web/tests/pairing-auth.spec.ts)、[长效多用配对单测](../apps/server/tests/pairing-devices.test.ts)、[隔离运维监听器](../tools/hachimi-ctl/tests/pairing-auth.test.ts)、[VPS 配对脚本](../deploy/pair-vps.sh)、[CLI 测试](../deploy/tests/pair-vps.sh) |
| Mac 系统代理与默认启动 | 从 Finder 打开应用，首次安装 `agy` 或启动本地网关。在 Antigravity 登录前后查看能力 | 显式代理环境优先，否则读取 `scutil --proxy`。代理覆盖 `agy` 下载和安装、本机网关、`agy` 子进程、`RouterHttpsProxy` 与 `OutboundHttp`，环回保持直连。默认启用的 `ModelTierChannel` 在平台自检和登录后动态就绪。本机 OAuth 回调使用 `http://127.0.0.1:<port>/mcp-oauth/callback` | [Rust 系统代理](../apps/desktop/src-tauri/src/system_proxy.rs)、[打包网关验收](../tools/hachimi-ctl/tests/bundled-gateway.test.ts) |
| Mac 本机 Tailscale | 「配对 iPhone / 移动设备 → 一键启用 Tailscale 远程连接」。可复用已有系统 Tailscale。缺少客户端时弹出 macOS 授权并运行官方安装包，也可使用应用目录中的 userspace 客户端和守护进程。按提示完成系统及浏览器授权 | 登录后自动设置 Tailscale Serve，显示网关的 HTTPS 地址与状态。客户端退出时关闭应用启动的守护进程并清理应用创建的 Serve 入口。移动设备可通过同一 tailnet 连接，也可在 Mac 另行开启同 Wi‑Fi 配对。开发测试可用 `HACHIMI_TAILSCALE_INSTALL_CMD` 和 `HACHIMI_TAILSCALE_DIR` | [Tailscale 状态解析](../apps/desktop/src-tauri/src/tailscale_status.rs)、[授权与地址刷新](../apps/web/tests/vps-mobile-pairing.spec.ts) |
| Mac 与 iPhone 二维码配对 | Mac 本机通过已启用的 Tailscale 或同 Wi‑Fi 地址生成二维码。Mac 配对远程 VPS 后，主设备也可在「配对 iPhone / 移动设备」生成 VPS 的二维码。iPhone 可用「扫描 Mac 二维码」自动兑换，也可用「输入配对码」独立连接 | 网关为手机签发普通设备配对码。手机直连二维码内的 Mac 或 VPS，二维码与可复制文本使用同一个单次兑换码。iOS 客户端使用原生相机，支持 BarcodeDetector 的移动浏览器可扫码。相机不可用时可粘贴配对码 | [主设备签发](../apps/server/tests/pairing-devices.test.ts)、[QR 矩阵与 SVG](../apps/web/tests/qr-code.test.ts)、[手机扫码与输入](../apps/web/tests/vps-mobile-pairing.spec.ts) |
| Antigravity 登录 | 在「账号 → Antigravity 登录」使用 Google 登录，或从欢迎页启动登录。支持浏览器时优先走浏览器。授权码模式可打开或复制授权链接，粘贴授权码或回调链接后完成登录 | 本机模式与远程 VPS 共用账号状态和操作。主设备可以登录、取消及二次确认退出，普通设备查看状态。执行槽忙时网关保护正在运行的任务 | [双视口登录、对话和退出](../apps/web/tests/pairing-auth.spec.ts)、[隔离认证与 Worker 生命周期](../tools/hachimi-ctl/tests/pairing-auth.test.ts) |
| Antigravity 套餐用量 | 网关连接且已登录后，打开「账号 → 套餐用量」。先显示最近的快照，再自动刷新。点「刷新」可立即重新查询。 | 网关确认已登录后空闲预热，之后每 5 分钟空闲时探测一次。缓存读取无需等待在途探测，强制刷新复用在途探测。登出或切换账号清除执行器缓存。客户端保留本次连接的快照，刷新失败时继续展示。VPS 由认证 Unix socket 调用执行器，Mac 同进程探测。 | [双视口套餐用量](../apps/web/tests/agy-usage.spec.ts)、[执行器与 HTTP 验收](../apps/server/tests/agy-usage.test.ts) |
| 单窗口长期对话 | 打开工作台即进入同一条对话，向上滚动后点「加载更早消息」，或在历史窗口点「返回最新」。重新打开或离开前台超过 30 分钟且无进行中任务、待审批与草稿时，落到底部欢迎画布，向上滚动（iOS 下拉）或点「历史对话」展开先前记录 | 刷新恢复同一条时间线。首屏一次读取 50 条，常驻消息和 DOM 最多 200 条。向上分页与断线补拉各自使用独立水位。发送新消息后收起欢迎画布并连续接入同一时间线 | [双视口 10 万条历史](../apps/web/tests/history.spec.ts)、[游标单测](../apps/web/tests/sync-cursor.test.ts)、[重启恢复](../apps/web/tests/conversation.spec.ts)、[软欢迎回归](../apps/web/tests/welcome-return.spec.ts)、[软欢迎单测](../apps/web/tests/welcome-return.test.ts) |
| 提交对话与语音 | 在欢迎页或对话中输入任务、发送纯附件，或用「语音输入」发起 AI 实时流式识别追加草稿；在「通用 → 语音识别」查看生效通道、切换引擎模式及配置保险库自定义 Key | IME 候选确认保留草稿，Shift+Enter 换行。后台执行时可继续提交。录音状态条显示实际识别通道（托管服务 / 自定义 OpenAI / 自定义 Gemini），定稿保护与手改重锚定不覆写用户编辑；不可用或无有效通道时自动隐藏按钮，离开前台、发送、取消或切换网关时立即停止语音并释放麦克风 | [输入框](../apps/web/tests/composer.spec.ts)、[语音浏览器回归](../apps/web/tests/voice.spec.ts)、[语音控制器](../apps/web/tests/voice-controller.test.ts)、[语音草稿状态机](../apps/web/tests/voice-draft.test.ts) |
| 助手开场、进度和结果 | 在主对话发送请求，观察流式开场、任务抽屉及最终 Markdown 消息。 | Router 直答只保存一条回复。单条请求派发时将开场和新 Worker 一起提交，多条合批由共享 Worker 交付一条结果。主会话任务抽屉和子会话顶栏显示执行进度。并发请求的消息按时间顺序展示，交错完成的回复和底部流式预览标注所属原请求，刷新后消息顺序和引用一致。可见预览在完成事件之后继续显示，直至同一回合的正式消息替换。 | [假时钟单测](../apps/server/tests/primary-worker.test.ts)、[ACP 信息脱敏](../apps/server/tests/event-collapser.test.ts)、[聊天时间线](../apps/web/tests/conversation.spec.ts)、[Router 开场与终稿](../apps/web/tests/router-coordination.spec.ts) |
| 后台任务与定向控制 | 点击顶栏「后台进行中」查看详情。iPhone 可从屏幕右边缘左滑打开任务抽屉，在抽屉内右滑关闭。 | 抽屉保留进度、耗时、停止、插话以及进行中和近期子会话。停止与插话按目标任务和代次执行，兄弟任务保持运行。 | [并发、停止与插话](../apps/web/tests/conversation.spec.ts)、[iPhone 触摸手势](../apps/web/tests/task-thread-mobile.spec.ts) |
| 项目开发与验证 | 在主会话或子会话里要求在工作区项目安装依赖、构建、跑测试或无头浏览器。可在等待时切换会话。 | 助理通过 `wait_for` 选择[命令环境](COMMAND_WAIT.md#开发命令)，主、子会话在同一执行端复用[已安装工具和登录配置](TOOL_HOME.md)，按需使用一次性干净环境。项目文件跨命令保留，长命令退出后原任务自动继续。 |
| 工具审批与恢复 | 在两个标签页打开同一工作台，处理带任务上下文的「操作确认」卡片 | 单次允许、本会话允许同类、拒绝与取消实时同步。重启后过期审批消失。网关保留外部操作回执并阻止重复执行。Worker 正常结束时保留结果与附件，同时提示仍待核对的操作；执行器真正中断时显示中断结果 | [双页审批与重启](../apps/web/tests/conversation.spec.ts)、[审批剧本](../tools/hachimi-ctl/fixtures/dot-approval.json) |
| 研究结果与附件 | 发起网页查阅或追问，在对话读取结论与来源。明确要求可下载文件时从消息链接获取。也可上传图片或文本文件 | 优先原生搜索与网页读取。原生读取不可用时，用工作台直读公开 HTTPS 网页。公开正文不足、需要交互或视觉信息时使用浏览器。文件按回合封存，Bearer 鉴权。 | [首轮与续接提示](../apps/server/tests/a4c-append.test.ts)、[公开页面读取](../apps/server/tests/public-page-reader.test.ts)、[附件下载](../apps/web/tests/attachments.spec.ts) |
| 自动化与定时提醒 | 在对话中说明提醒或例程的内容、计划与时区，确认创建、更新及取消。进入「自动化」查看统一列表 | 提醒与例程按类型标记，展示计划、状态和近期运行。提醒归属主会话，每次触发写入时间线并推送 | [统一列表与聊天管理](../apps/web/tests/automation.spec.ts)、[双视口提醒](../apps/web/tests/reminders.spec.ts)、[调度与推送](../tools/hachimi-ctl/tests/proactive-push.test.ts) |
| 审批与任务通知 | iPhone App 注册 APNs Token 后接收网关通知 | 默认经托管零留存 APNs 中转（可通过自有 `.p8` 凭据直连或设 `HACHIMI_PUSH_RELAY_URL=off` 停用）。审批和提醒不受 Mac 前台影响。任务完成和 Heartbeat 在明确存在前台 UI 时抑制推送。打开通知进入主对话，Token 轮换先注册新 Token，再注销旧 Token | [原生桥单测](../apps/web/tests/capacitor-bridge.test.ts)、[推送中转单测](../apps/server/tests/push-relay.test.ts)、[隔离推送](../tools/hachimi-ctl/tests/proactive-push.test.ts)、[锁屏签收指南](./ACCEPTANCE_GUIDE.md) |
| 记忆中心 | 在设置中打开「记忆」，切换「记忆条目」（全部、偏好与风格、长期笔记，支持「立即整理」或「忘掉」）与「预期关注」 | 双桶展示已用 UTF-8 字节、上限及占比，支持 390×844。整理返回后同步列表及上次 Dream 时间；遗忘当前版本时连同历史版本一起清除；「预期关注」集中查看追踪主题与取消追踪 | [面板与实时更新](../apps/web/tests/settings.spec.ts)、[预期关注与感知](../apps/web/tests/ambient-automation.spec.ts)、[双模验收](../apps/web/tests/dual-mode-acceptance.spec.ts) |
| 模型与思考档位 | 主对话采用自动路由；子会话输入框上方可独立选择模型与思考档位（默认「自动（自适配）」），待启动子会话卡片亦可在启动前调整目录、模型与思考档位 | 网关按全局/子会话持久化配置并通过 WebSocket 同步。旧配置中已有模型或档位时，升级保留为锁定选择。已排队任务执行入队时冻结的策略。锁定项未获确认或仍限流时明确报错 | [Mac / iPhone 持久化](../apps/web/tests/settings.spec.ts)、[子会话 v24 单测](../apps/server/tests/task-threads-v24.test.ts)、[并发协商与限流场景](../tools/hachimi-ctl/tests/model-routing.test.ts) |
| 导航与外观 | 点桌面顶栏中央或手机顶栏左侧的 Hachimi 胶囊打开管理面板。通过「通用 → 外观」选择浅色、深色或跟随系统。 | 主题跨刷新保留，跟随系统即时响应变化。通用保留连接和外观设置。应用分为「连接应用」（已连接应用卡片内嵌「数据源感知」控制）和「自定义 MCP」，保险库在就绪时直接展示凭据管理。 | [双视口主题持久化与 4.5:1 对比度](../apps/web/tests/settings.spec.ts)、[聊天布局与管理面板截图](../apps/web/tests/chat-layout.spec.ts) |
| Heartbeat 巡检 | 在对话中配置巡检清单或启停巡检（后台静默运行，不在「自动化」页展示卡片）。运维可在 `HEARTBEAT.md` 的 `## Active Tasks` 提供初始清单 | 首次确认通过聊天保存清单后，以网关保存的任务为准，清空清单可取消巡检任务。活动时段内、任务有效且存在会话时才调用执行器，通知要求 evaluator 明确给出布尔值 true。触发限流、认证失效或连续失败时暂停并生成告警 | [门控和熔断单测](../apps/server/tests/heartbeat.test.ts)及[隔离场景](../tools/hachimi-ctl/tests/proactive-push.test.ts) |
| Mac 和 iPhone 原生壳 | 从 Xcode 安装 iOS App 或执行 Tauri 启动，使用本机模式或远程配对入口 | 共用 Hachimi 工作台。iPhone 回前台或联网恢复立即重连，输入框响应原生键盘高度。Mac 窗口初始 `1280×800`，交通灯覆盖在可拖动的标题区域上，设置遮罩贴合窗口顶边 | [Mac 设置遮罩](../apps/web/tests/settings.spec.ts)、[验收指南](./ACCEPTANCE_GUIDE.md)、[iOS 权限说明](../apps/web/ios/App/App/Info.plist) |
| 云电脑多窗口、查看与接管 | 发起两个浏览器任务，打开顶栏「云电脑」。桌面并排、手机全高，使用窗口胶囊栏选择主浏览器或任务窗口，点「接管操作」后可在同一画布切窗 | 每个 Worker 在自己的 Chrome 窗口操作，页面严格限定 `http:` / `https:` / `about:blank`（拦截 `file://` 等本地协议且错误不回显原始载荷），子 iframe 下载归属对应 Worker scope 且未知归属隔离清理。`browser_evaluate` 与 `browser_wait_for` 具超时与取消传播，人工接管或撤权时在宽限后中止卡死操作且不误伤普通重连。只读选窗指定下次接管目标，接管时所有 Worker 受围栏保护，交还后可继续，第二台设备争抢接管返回 409 | [桌面和手机真实手势](../apps/web/tests/screen.spec.ts)、[daemon 安全与隔离](../apps/server/tests/desktop-daemon-security.test.ts)、[双 Worker 与接管](../tools/hachimi-ctl/tests/desktop-browser.test.ts)、[RFB 握手与切窗](../tools/hachimi-ctl/tests/desktop.test.ts) |
| 裸机部署与真实 agy 诊断 | 运行部署脚本（支持 Ubuntu 22.04/24.04/26.04、Debian 12/13 与 CentOS Stream 9 / RHEL / Rocky / Alma 9；EL10 无 Xorg/TigerVNC 仅支持无头核心部署），再运行 `sudo systemctl start hachimi-smoke.service`，或在已配置的执行器账号中运行 `HACHIMI_RUN_REAL_SMOKE=1 pnpm smoke:agy --worker-only` | 自动识别 `apparmor`（按 3.0/4.0/4.1+ 逐 profile 渲染）或无 AppArmor 的 `bwrap-systemd` 隔离后端并写入 `/etc/hachimi/isolation-backend.json`；`agy acp --sandbox` 协商 `accept-edits`，验证沙箱外合成标记不可读、网页工具和报告。通过本机网关提交 PNG 与 `报价 北京.txt`，验证 Worker 读取内容、调用 Broker、按两版预置记忆快照写出同名报告并鉴权下载。JSON 保留 `passed`、`gatewayWorkbenchCompleted` 和原有诊断字段 | [部署和签收步骤](./ACCEPTANCE_GUIDE.md)、[双阶段自动化场景](../tools/hachimi-ctl/tests/smoke-real-agy.test.ts) |

开发时，Vite 将同源的 `/api` 和 `/ws` 默认代理到 `http://127.0.0.1:8787`。设置 `HACHIMI_GATEWAY_URL` 可覆盖代理目标。前端可从 `VITE_HACHIMI_SERVER_URL` 读取构建默认地址。Playwright 默认使用端口 4173，可通过 `HACHIMI_E2E_PORT` 改用其他端口。

Mac `1280×800` 和 iPhone `390×844` 回归共用 [隔离网关夹具](../apps/web/tests/fixtures/isolated-gateway.ts)。每个用例通过 `hachimi-ctl` 启动真实网关和 fake-agy，使用独立 SQLite 与闸门目录，并签发一次性配对码连接远程网关。首次运行先用 `pnpm setup:browsers` 准备 Chromium，再运行 `pnpm verify`。关键状态截图和可回放 trace 落在 Playwright 的 `test-results/`。历史压力回归用分页生成的合成数据，只生成请求涉及的消息；聊天布局用例向隔离网关的 bootstrap 响应注入固定对话和模型选项，核对气泡分组、悬停操作与输入栏尺寸。模型协商、消息投递和操作回执由对应的隔离网关用例覆盖。默认双视口使用 Chromium。可选 iPhone WebKit 用于引擎回归，Safari 与安装版 iPhone 语音在对应设备签收。

## 审计验收覆盖

| 审计级别 | 驱动步骤与预期结果 | 验收入口 |
| --- | --- | --- |
| P0 本机与 VPS 就绪 | 启动本机网关，自动安装 Workbench 沙箱配置并开启附件和两个槽位。派发获准的写操作后中断网关，重启和刷新恢复待核对回执。部署断言覆盖 VPS 新装默认能力和升级保留配置 | [本机工作台场景](../tools/hachimi-ctl/tests/local-workbench.test.ts)、[浏览器回执恢复](../apps/web/tests/conversation.spec.ts)、[部署断言](../tools/guards/tests/vps-deploy.sh) |
| P1 配置、执行与交付 | 授权连接器后回主对话发起工具调用，验证只读直通、允许一次与拒绝。托管 Composio 在应用面板直接显示可搜索的目录，点击连接即可打开 OAuth。验证空欢迎页直接发送、失败任务、助手正文鉴权下载、SQLite 历史翻页与实时回合、云电脑键鼠透传 | [应用](../apps/web/tests/apps.spec.ts)、[保险库](../apps/web/tests/vault.spec.ts)、[附件](../apps/web/tests/attachments.spec.ts)、[历史](../apps/web/tests/history.spec.ts)、[云电脑](../apps/web/tests/screen.spec.ts) |
| P2 生产构建与桌面网关 | `pnpm build:check` 构建 Web 和桌面网关，Cargo 可用时执行 Rust check 和单测。场景测试启动桌面包里的网关，检查就绪行、健康、Workbench 配置、报告下载和 SIGTERM 退出 | [构建入口](../package.json)、[打包网关场景](../tools/hachimi-ctl/tests/bundled-gateway.test.ts)、[Rust 网络解析](../apps/desktop/src-tauri/src/network.rs)、[Rust 网关就绪](../apps/desktop/src-tauri/src/local_gateway.rs) |
| P2 生产 Web 同源反代 | 从 `apps/web/dist` 打开生产页面，粘贴指向页面同源网关的一次性配对码后连接。检查同源 WS 回复、附件上传下载、SVG 和动态 noVNC 画面。Mac 与 iPhone Chromium 随 `pnpm verify` 执行，iPhone WebKit 用 `pnpm test:e2e:webkit` | [生产反代 E2E](../apps/web/tests/production-proxy.spec.ts)、[Playwright 配置](../playwright.config.ts) |
| P2 真实 agy 全栈冒烟 | `HACHIMI_RUN_REAL_SMOKE=1 pnpm smoke:agy --worker-only` 的两个阶段共享 90 秒运行预算。Workbench 上传 PNG 和中文带空格的文本，在临时数据库准备两版记忆快照，提交两回合并通过 Bearer 下载两份同名 `周报.md`。第二回合完成后重下旧链接，逐字节确认原版。JSON 新增 `multimodalAttachmentVerified`、`reportVersioningVerified` 和 `memoryRevisionVerified`。日常场景通过 fake-agy 驱动相同 CLI，并验证沿用旧版报告内容会失败 | [验收指南](./ACCEPTANCE_GUIDE.md)、[冒烟自动化](../tools/hachimi-ctl/tests/smoke-real-agy.test.ts) |

Task 2B 从 [prompt-kit 源码](../references/prompt-kit/components/prompt-kit/)移植对话容器、滚动按钮、消息、Markdown、加载动效、系统消息和建议胶囊，从其 shadcn 原语中提取 `cn` 与 Button。排版参考 [Zola 全局样式](../references/zola/app/globals.css)及其[对话与消息](../references/zola/app/components/chat/)，同步参考 [Happy InvalidateSync](../references/happy/packages/happy-cli/src/utils/sync.ts)、[LocalStore](../references/happy/packages/happy-ios/Sources/HappyStore/LocalStore.swift)、[apiSession](../references/happy/packages/happy-cli/src/api/apiSession.ts) 和 [SocketIOClient](../references/happy/packages/happy-ios/Sources/HappyCore/Realtime/SocketIOClient.swift)。

## 双视口边界场景 01–08

运行 `HACHIMI_E2E_PORT=4174 pnpm test:e2e edge-cases`，在 Mac 与 iPhone Chromium 各执行四项测试。执行器用闸门固定并发顺序，并断言实际收到的附件和记忆正文。

| 场景 | 驱动步骤与验收结果 |
| --- | --- |
| 01、02、06 | 占满双槽后排队，单独停止甲，乙交付报告且丙只执行一次。对运行中的带附件任务插话，只有接续代次交付且兄弟任务正常完成。占满双槽时通过对话覆盖回应风格，另一标签页实时更新。Q、N 各按入队版本读取对应正文。 |
| 03、08 | 网关持久化后丢弃 A 的发送回包，B 继续发送。A 重连原样重试，同一个 localId 对应一条消息和一个 Worker，两页时间线一致。独立浏览器上下文配对为普通设备，在线被主设备撤销后立即断开，刷新仍要求配对，新码配对后补齐历史。 |
| 04、05 | 提交 PNG 和两份中文文件，第四份明确拒绝，空正文仍可发送。刷新后验证缩略图、Bearer 下载、文件名和原始字节。两回合写入同名 `周报.md`，旧消息与新消息分别下载周三版与周五版。 |
| 07 | 关闭唯一的页面及 WS 后，提醒和例程分别触发一次，重开后可见提醒、运行记录与总结。暂停清空下次执行时间并跨过一个计划槽位，恢复后重新排定未来时间。 |

[Playwright 场景](../apps/web/tests/edge-cases.spec.ts) · [fake-agy 输入](../tools/hachimi-ctl/fixtures/edge-cases.json)

## Task 3 网关配置

- 工作区由 `HACHIMI_WORKSPACE` 指定，默认使用网关当前目录。单份记忆和巡检 Markdown 文件限 32 KiB，单份报告限 8 MiB。定时提醒支持标准五段 Cron，也支持带秒的六段表达式。提醒的四个 REST 操作均使用 Bearer 鉴权。
- 交互由 `HACHIMI_INTERACTIVE_ENABLED` 控制，调度由 `HACHIMI_REMINDERS_ENABLED` 控制，两项默认开启。Heartbeat 由 `HACHIMI_HEARTBEAT_ENABLED` 控制，生产环境默认开启（设为 `false` 关闭），隔离测试环境默认关闭（设为 `true` 开启）。
- 启用 Heartbeat 时可配置 `HACHIMI_HEARTBEAT_ACTIVE_HOURS`（默认 `08:00-22:00`，起止相同表示全天）、`HACHIMI_HEARTBEAT_TIME_ZONE`（默认 UTC）、`HACHIMI_HEARTBEAT_INTERVAL_MS`（默认 30 分钟）、`HACHIMI_HEARTBEAT_DAILY_LIMIT`（默认 12 次执行器调用，巡检和判定分别计数）及 `HACHIMI_HEARTBEAT_ERROR_LIMIT`（默认连续 3 次）。熔断状态跨重启保留。恢复时显式设为 `false` 启动一次以解除暂停，再设为 `true` 启动。
- 生产 APNs 默认经由 `HACHIMI_PUSH_RELAY_URL`（Mac 与 VPS 默认注入 `https://push.hachimi-agent.com`，设为 `off` 或空值可停用，可选 `HACHIMI_PUSH_RELAY_REGISTRATION_TOKEN`）转发至 Apple APNs；亦可配置自有 APNs 凭据 `HACHIMI_APNS_KEY_ID`、`HACHIMI_APNS_TEAM_ID`、`HACHIMI_APNS_KEY_PATH` 和 `HACHIMI_APNS_TOPIC`（通过 `HACHIMI_APNS_ENV=production|sandbox` 选择 Apple 主机）直连覆盖中转。隔离启动器设置 `HACHIMI_ISOLATED=1`，只允许 `HACHIMI_APNS_URL=http://127.0.0.1:<port>`。

## 工作台 Phase 1A 后端

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 唯一主会话与同步 | 迁移含历史会话、空会话及提醒的 v1/v2 库。拉取 bootstrap、向上分页、断线后按 `after_seq` 续接 | 优先选择最近的非空会话并迁入活跃提醒。保留旧会话及历史链接。首屏在同一 SQLite 读事务返回有界尾页、任务、审批和最近 20 条结果待核对的操作回执。v1 事件与 REST 序号连续，主会话旧取消恒为 409 | [迁移、WAL 交错与 10 万条后端尾页](../apps/server/tests/workbench-db.test.ts)、[v1 重连](../tools/hachimi-ctl/tests/workbench-api.test.ts) |
| Router 派发与隔离 | `POST /api/primary/messages` 投递文本或附件。占满 Worker 并接管桌面，再发明确停止指令 | 确定性派发即时写入开场。启用 Router 时由独立通道处理定向操作，模型派发时同事务写入开场和子任务。工具回包丢失且重启后只有一次执行。仅有不可信标题、附件或 Worker 回流时，额外变更次数为零 | [编排隔离场景](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| Worker 预算与止停 | 并发投递、取消 A、审批 B、触发共享进程退出或等待审批过期 | 逻辑入队无人工上限。Mac 本机模式和全新 VPS 安装默认两槽，各槽须先预留内存。A 停不下来时隔离 A，B 的审批、结果及桌面租约正常。共享进程异常退出逐回合记为结果未知。看门狗记录超时通知 | [预算单测](../apps/server/tests/workbench-budget.test.ts)、[编排隔离场景](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| 停后插话与操作回执 | 对 Worker 按 ID 和代次插话，在正常结束与失去操作回执时分别重启 | 审批即时失效。旧执行排空后才用新 ACP 会话推进。已确认操作进入接续上下文。未知操作留待人工核对且禁止重放 | [编排隔离场景](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| Memory V2 三速记忆 | 主 Router 与交互子会话主动调用 `memory`；单会话按轮数、空闲或压缩触发窗口批量复盘；全局 Dream 综合已复盘的跨会话证据 | 主动写入随热会话下一轮增量可见，压缩后重注入。Hydrogen 初筛、Neon 提炼。手动 `POST /api/memory/consolidate` 先处理待复盘窗口再尝试 Dream，返回记忆快照与处理结果。`GET /api/memory?format=items&memoryV2=1` 与 WS 同步条目、预算和整理时间。按条目 ID 遗忘会追到当前链头并清除前序版本，Router 主动遗忘可正常交付当轮回复 | [记忆推理场景](../tools/hachimi-ctl/tests/memory-inference.test.ts)、[真实双模 Smoke](../apps/web/e2e-real/real-acceptance-smoke.spec.ts) |
| 上传、封存与下载 | `POST /api/attachments`、`GET /api/attachments/:id`。Worker 产出报告后修改源文件 | 鉴权后读取上传，检查格式、图像尺寸及五层预算。支持纯附件入队，重复 localId 更改载荷返回 409。报告下载继续返回先前封存的字节 | [附件 API 与预算](../tools/hachimi-ctl/tests/workbench-api.test.ts)、[磁盘配额和安全目录](../apps/server/tests/workbench-attachments.test.ts)、[不可变报告](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| ACP 协商 | `GET /api/agy/auth/status`、`GET /api/v2/capabilities`（亦可用 `/api/workbench/capabilities`）、`GET/PATCH /api/primary/config` | 登录探测从 `session/new` 读取选择项、写入 SQLite 并发出 `config.updated`。无法确认 accept-edits 时拒绝执行。模型与思考档位按实际选项切换并核对回包。使用量落库。并发回合各自过滤 ACP 文本开头的转义残留 | [协商隔离场景](../tools/hachimi-ctl/tests/workbench-api.test.ts)、[独立过滤器](../apps/server/tests/workbench-budget.test.ts) |
| 模型用量与缓存命中 | 带 Bearer 请求 `GET /api/v2/model-usage?fromMs=…&toMs=…`，或用 `HACHIMI_AUTH_TOKEN` 与 `pnpm --filter @hachimi/ctl usage-stats --url <gateway> --from-ms <ms> --to-ms <ms>` | 用 prompt 开始时间按左闭右开窗口统计，默认按角色和实际模型分组。可按 `role`、`origin`、`model` 筛选，`groupBy` 支持 `role`、`model`、`role,model`。输出调用基数覆盖率、计数配对覆盖率及按输入 token 加权命中率。模型筛选前的 attempt 范围单列，采集失败会保留缺口 | [迁移和统计](../apps/server/tests/model-usage-db.test.ts)、[WAL 与 V5 对账](../apps/server/tests/model-usage-reconciliation.test.ts)、[网关与 CLI](../tools/hachimi-ctl/tests/model-usage.test.ts) |

VPS 工作台 Worker 使用独立的 `workbench.sock` 和 `hachimi-workbench` 工具白名单。全新安装在沙箱配置成功后默认启用 Worker、附件和两槽。Mac 本机模式在启动时安装同一份工具白名单并写入 CLI 沙箱权限设置。目标 VPS 签收包括 `agy 1.5.18` 的模式与配置回包、工具禁用及报告目录写入边界、图片与嵌入文本消费、usage 更新、正式套接字上多槽重叠和隔离取消。浏览器 DOM、Safari、iPhone 语音和 Phase 2 的业务 MCP Broker 由对应阶段签收。 [Antigravity ACP flags](https://antigravity.google/docs/ide/extensions/acp) · [Custom agent tool allowlists](https://antigravity.google/docs/build-plugins/)

Mac 本机与标准 VPS 的 ACP 模型协调默认开启，通过平台隔离自检并登录 Antigravity 后动态可用。可设 `HACHIMI_ROUTER_MODEL_COORDINATION=false` 关闭。协调走 Neon，意图核验与记忆初筛走 Hydrogen，记忆提炼走 Neon。普通请求跳过前置核验。存在控制上下文且协调失败或桌面拟直派时，只有核验明确无关才允许兜底派工。已签收的 ACP 模型通道记录实际型号、思考档和降级原因，并按档位和会话模式记录首个成功回合的会话新建与换档耗时、提示推理耗时。停止按钮、定向 REST 与合法精确命令由网关按归属与代次提交。聊天中可发 `/stop <turnId> <generation>` 或 `/steer <turnId> <generation> <instruction>`，准入提交固定回执，命令回合不发起协调、核验或记忆初筛。

VPS 部署传入 `--desktop` 并启用 `HACHIMI_WORKBENCH_DESKTOP_VERIFIED` 后，用户 Worker 自动获得浏览器 MCP 工具。普通请求优先复用已配置的隔离 Worker，兼容 `desktop: true` 与 `/desktop` 的执行器选择。VPS 可配置 `HACHIMI_WORKBENCH_DESKTOP_EXECUTOR_SOCKET` 指定桌面执行器套接字，Mac 本机模式直接启动 ACP。网关发现并冻结工具清单，首个浏览器调用激活对应任务的 scope。MCP 会话绑定 scope 与授权代次，同一 scope 的操作按序执行，不同 scope 可并发。回合结束撤销授权，窗口可供后续回合复用。部署的 daemon 由 `hachimi-desk` 运行，连接桌面可见的 Chrome，并在自己的 HOME 暂存文件。Vault 通过一次性 inspect token 将填充绑定到已核对的目标文档和来源。 [桌面执行与模型协商](../apps/server/tests/desktop-executor.test.ts)、[daemon 与 Vault 事务](../apps/server/tests/desktop-daemon.test.ts)

Linux VPS 部署后，在 `/opt/hachimi` 运行 `sudo systemctl start hachimi-worker-smoke.service` 和 `sudo pnpm smoke:vps`。前者在网关沙箱验证 Router 身份、工作目录与真实 `workbench.sock`。桌面探针要求两个独立窗口的导航同时到达测试站点，通过网关列出两个视图，接管后在同一条 RFB 连接切窗，并从各自页面读回不同的键入文本。Vault 探针在一次性 HTTPS 表单核对用户名、密码和六格 OTP 的提交摘要。CRUD 使用临时网关数据库，结束时关闭测试窗口并撤销 scope。 [Worker 沙箱验收](../tools/hachimi-ctl/src/smoke-worker-vps.ts)、[VPS 桌面验收](../tools/hachimi-ctl/src/smoke-vps-live.ts)

## 工作台 Phase 2A 凭据与 Gateway MCP Broker

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 保险库状态与轮换 | `GET /api/v2/capabilities` 看 `vaultStatus`，`GET /api/vault/status` 看密文库元数据。VPS 上执行 `sudo /opt/hachimi/deploy/rotate-vault-key.sh` | AES-256-GCM 密文独立存储于 `vault.enc`，文件权限 0600。轮换先持久化新旧双钥，再验签、同步并原子替换密文。部署脚本用新钥独立读取全库并同步父目录后才退役旧钥。中途退出可重跑 | [保险库单测](../apps/server/tests/vault-store.test.ts)、[隔离运维 API](../tools/hachimi-ctl/tests/mcp-broker.test.ts)、[轮换脚本](../deploy/rotate-vault-key.sh) |
| 登录凭据与 TOTP 只写保管 | 打开「保险库 → 登录凭据（只写保管）」，录入标签、用户名、密码，以及可选站点和 Base32 TOTP 种子。种子支持带空格和连字符的分组格式。通过「编辑 / 轮换」更新，通过「删除凭据」确认移除 | 卡片与 API 仅展示元数据。保存后，云电脑 Worker 可通过 `list_vault_logins` 获取元数据，经 `browser_fill_vault_login` / `browser_fill_vault_totp` 免批填入密码或动态码。活动页面必须使用 HTTPS。配置站点后必须完全同源，页面填入前再次核对 origin。密钥仅在网关内存解密后交给浏览器桥，模型上下文、ACP 报文、SQLite 和日志均无密码或种子。锁定时返回 503 | [API、SQLite/WAL 与密钥恢复](../apps/server/tests/vault-templates.test.ts)、[Mac 与 iPhone](../apps/web/tests/vault.spec.ts) |
| 固定 API 操作模板 | 在「保险库 → API 凭据与操作模板」录入密钥，绑定 HTTPS origin、方法、路径、认证请求头、参数类型与输出字段，保存后显式授权 | Worker 只收到声明过的参数。已授权的只读 `GET` 免批执行。写入显示 Dot 卡，包含凭据、目标 origin、方法、解析后的路径、参数 SHA-256 与凭据版本。审批只消费一次，TLS 校验后才注入凭据。输出仅投影指定的标量字段，以点路径为键。越权路径、主机、端口与额外参数产生零请求。目标或执行契约变化会撤销授权，轮换密钥会使旧代次令牌失效。远程 MCP、Composio 和模板随 Worker 原生 MCP 懒加载全量挂载 | [模板单测](../apps/server/tests/vault-templates.test.ts)、[TLS 与七类哨兵扫描](../tools/hachimi-ctl/tests/vault-operations.test.ts)、[双视口](../apps/web/tests/vault.spec.ts) |
| 保险库成对备份与恢复 | 运行 `deploy/backup-vault.sh [数据库] [SQLite 备份目录] [密文备份目录] [vault.enc]` 获取 manifest。停止网关后运行 `deploy/restore-paired-backup.sh <manifest> [SQLite 备份目录] [数据库] [密文所在目录]`，再启动网关 | 单独保存 0600 密文和双 SHA-256 manifest，钥匙原地保管。恢复先校验哈希及 SQLite 完整性。持久标记阻止网关读取替换到一半的快照。首次启动作废旧代次令牌和待批卡，取消 Vault 模板授权，并要求核验外部账号 | [部署脚本确定性检查](../tools/guards/tests/vps-deploy.sh)、[真实网关成对恢复](../tools/hachimi-ctl/tests/vault-operations.test.ts) |
| 密钥丢失与恢复 SQLite | 密钥缺失、错误或验签失败后检查状态。确认丢失时带独立运维 Bearer 提交 `POST /api/vault/reset-locked` 和 `{"confirm":"reset_locked_vault"}`。恢复前停止网关，再替换数据库并启动 | 锁定返回 `503 vault_locked`，保留原密文。显式重置增加 epoch，作废授权与待批卡，外部账号要求重连。SQLite 备份不包含保险库密文，恢复已标记快照会作废在途授权和待批卡并要求重新核验外部账号 | [锁定、审批及恢复](../apps/server/tests/mcp-broker.test.ts)、[隔离恢复](../tools/hachimi-ctl/tests/mcp-broker.test.ts)、[SQLite 备份](../deploy/backup-sqlite.sh) |
| 统一 HTTPS 出站 | Broker 的上游请求与生产 APNs 通过统一客户端。以受控 DNS 和 TLS 模拟公共地址、私有地址及混合 A/AAAA 应答 | 直连使用系统 DNS 并按已验证地址回退，以原主机名校验证书。本机模式接受域名的 TUN Fake-IP 解析。非隔离网关可经系统代理 CONNECT，并继续进行端到端 TLS 校验。直连拒绝私网与 Tailnet、映射 IPv6、元数据和混合 DNS。代理只接收通过目标名称校验的 CONNECT，服务器证书校验后才发送请求。所有路径均拒绝明文 HTTP、URL 用户信息和重定向。限制连接和总时长、解压后字节和并发 | [出站 HTTPS 与 HTTP/2 单测](../apps/server/tests/outbound-http.test.ts) |
| Worker 单代授权 | 为授权 Worker 代次配置 HTTP MCP。运行只读工具，再取消任务或插话，在旧 ACP 会话发起迟到调用 | Broker 使用单独的 `127.0.0.1` 监听，拒绝浏览器 Origin 和错误 Host。本机提醒、例程、Heartbeat 和自定义 MCP 配置、测试及工具授权免批。主对话和子会话读取公开网页免批，外部写入保留单次确认。Linux 只允许执行器 UID 连接。取消、切代、闲置、断开、编辑凭据和重启使旧授权失效，旧调用触发零上游请求 | [Broker 鉴权单测](../apps/server/tests/mcp-broker.test.ts)、[真实 ACP 与环回 Broker 场景](../tools/hachimi-ctl/tests/mcp-broker.test.ts)、[部署检查](../tools/guards/tests/vps-deploy.sh) |
| Broker 写审批与未知结果 | 在两个 Dot 页面批准同一写操作，或让网关在上游收到操作后、回包前退出 | Dot 卡和 APNs 引导用户检查真实账号、目的主机、动作和涉及字段。冻结参数和凭据版本，SQLite 原子消费并先写回执。双端只有一个批准成功。回包丢失保留 `dispatched_unknown`，任务进入 `interrupted_unknown`，重启或插话不重放 | [篡改与并发单测](../apps/server/tests/mcp-broker.test.ts)、[双端审批与 SIGKILL 恢复](../tools/hachimi-ctl/tests/mcp-broker.test.ts) |
| 原生 MCP 懒加载与全量挂载 | Worker 挂载超 48KB 授权工具或调用懒加载 `call_mcp_tool`，或在隔离实例显式设置 `FAKE_AGY_TOOL_BUDGET` 验证旧行为 | Gateway 不再做前景预选、48KB 字节裁剪或发现代理，而是按 `account.id` 与工具字典序确定性全量挂载全部已授权连接器与内置工具（单 Worker 上限 128 个 MCP Server），并在 `tools/list` 时脱敏附加 `[<账号标签>]` 前缀。由 `agy 1.5.26+` 原生按需读取 `--gemini-dir` 落盘 schema 并经 `call_mcp_tool` 走同一门禁与写审批链；`fake-agy` 默认无字节丢弃，仅在显式设置 `FAKE_AGY_TOOL_BUDGET` 时模拟旧版 `#1530` 丢工具 | [ACP MCP 全量挂载与懒加载场景](../tools/hachimi-ctl/tests/mcp-broker.test.ts) |

生产部署由 `/etc/hachimi/broker.env` 为 Gateway、防火墙和 ACP 执行器配置同一个 `HACHIMI_BROKER_PORT`（默认 18788）。部署脚本为根只写的钥匙文件配置 `0640 root:hachimi-gw`，安装隔离规则，并在 `/etc/hachimi/gateway/gateway.env` 配置独立的 `HACHIMI_VAULT_OPS_TOKEN`。`POST /api/vault/rotate` 触发网关重写，钥匙的持久分阶段操作由部署脚本完成。普通 SQLite 备份由 `deploy/backup-sqlite.sh` 标记供网关启动时核验。若自行制作或还原未标记的 v4 快照，停机恢复后在启动前设置 `vault_state.backup_restore_pending = 1`。保险库密文和匹配的钥匙由运维单独保管。若旧快照使用已退役的钥匙，启动会显示锁定，恢复对应钥匙后才能重新授权。若恢复进程被强制终止，确认网关与恢复进程均已停止后移除数据目录中的空 `.vault-maintenance` 目录，并使用原 manifest 重跑恢复，再启动网关。

Phase 2A 的上游工具回包仅投影执行状态。连接器接入和字段投影遵循 Phase 2B 的放行条件。真实 agy/VPS 与 Linux UID 防火墙需在目标机器签收。

## 工作台 Phase 2B 应用与输出边界

| 功能 | 用户入口与验证步骤 | 验收结果 | 证据 |
| --- | --- | --- | --- |
| 远程 HTTPS MCP | 在对话发送 HTTPS 地址或不含凭据的单服务器 JSON，确认保存和测试。再从对话启用服务器并明确授权指定工具。连接需要授权时可请求 OAuth 链接 | 草稿停用。拒绝 stdio、命令、环境变量、HTTP 和 URL 凭据。支持 Streamable HTTP 的 JSON 与 SSE 回包，以及同源 HTTPS SSE 端点，新工具与变更 schema 的工具均需显式授权。换端点或凭据、停用和断开即撤销旧 Broker 授权；停用/启用、旧迁移与重测均保留用户显式收紧的 `read → write` 审批覆盖，同时重置放宽过的 `write → read` 豁免 | [解析、覆盖与全量挂载](../apps/server/tests/apps-mcp-composio.test.ts)、[受控 TLS 与 ACP](../tools/hachimi-ctl/tests/apps-connectors.test.ts)、[双视口](../apps/web/tests/apps.spec.ts) |
| 全量挂载和写审批 | 对两个来源分别授权大量工具（超 48KB），在 Worker 发起只读和写入调用 | 两类连接器与内置工作台、浏览器、回忆工具均全量挂载（受 128 Server 上限约束），无需前景工具预选或发现代理。写入由 Dot 审批一次，上游只收到一次调用。撤权后旧代次票据收到拒绝，上游请求数为零 | [单测](../apps/server/tests/apps-mcp-composio.test.ts)、[受控 TLS 与 ACP](../tools/hachimi-ctl/tests/apps-connectors.test.ts) |
| OAuth 与粘贴回调 | 启动 OAuth，在浏览器授权，或粘贴完整回调 URL。本机使用实际监听端口的环回回调。标准 VPS 安装或 Tailscale Serve/Funnel 自动写入 HTTPS 回调 | 两份 Caddy 配置都将精确路径转发至 Gateway。GET 无需 Bearer，API 粘贴走相同校验。五分钟 TTL，校验 issuer、resource、redirect URI 和 S256 绑定后原子消费，GET 与 POST 并发仅一次成功。MCP 使用提供方公开客户端动态注册。Composio 托管第三方 OAuth，Gateway 用本地 S256 绑定及服务端查询核对返回账号。托管 Broker 通过安装身份核对账号所有权、工具包及启用状态 | [部署断言](../tools/guards/tests/vps-deploy.sh)、[OAuth 单测](../apps/server/tests/apps-mcp-composio.test.ts)、[回调竞争场景](../tools/hachimi-ctl/tests/apps-connectors.test.ts) |
| 托管 Composio 应用与多账号 | 打开「应用 → 连接应用」，搜索目录并发起 OAuth。已连接账号卡提供断开操作。工具启停与审批模式可在对话中调整。 | 搜索保留上次结果直到新结果到达。OAuth 完成自动同步工具，只读默认启用。对话中开启写入工具或改为免逐次确认时弹出权限卡。写入默认执行前确认。断开账号后撤回授权。 | [Broker 场景](../tools/hachimi-ctl/tests/composio-broker.test.ts)、[双视口应用验收](../apps/web/tests/apps.spec.ts) |
| 自定义 Composio 项目 | 未配置 Broker 时可从常用应用预览进入项目密钥表单，保存后选应用或输入工具包。托管模式也可展开「高级」保存自己的密钥，用于后续连接 | 密钥仅写入 Vault，界面只显示尾号。既有托管账号继续使用原安装身份。移除自定义密钥后可恢复托管目录 | [账号单测](../apps/server/tests/apps-mcp-composio.test.ts)、[自定义密钥与托管切换](../tools/hachimi-ctl/tests/composio-broker.test.ts) |
| 工具输出和锁屏元数据 | 用 TLS 替身在成功结果和错误响应中返回同一个合成哨兵，执行读、写和错误路径并检查各输出边界 | 普通远程 MCP 和 Composio 成功结果保留嵌套 JSON，递归脱敏凭据，输出上限为 64 KiB。Vault 模板仍按声明的点路径投影标量，Ambient 保留专用字段投影。审批、完成、提醒及巡检锁屏推送使用固定标题和动作文字。ACP 线报文、SQLite/WAL、v1/v2 WS、APNs、封存报告、SQLite 快照和 agy stderr 日志均无哨兵 | [输出边界单测](../apps/server/tests/exfil-canary.test.ts)、[七类证据扫描](../tools/hachimi-ctl/tests/apps-connectors.test.ts) |
| 助手图片与 Vault 锁定 | 让助手返回 Markdown、引用式和原始 HTML 图片，或锁定 Vault 后打开应用面板 | v1 投影与 Web 助手正文取消图片自动加载。Mac/iPhone 双视口均无外链图片元素且零外链请求。显式附件仍从 Bearer 鉴权后的 blob URL 渲染。Vault 锁定时面板显示 `vault_locked` | [v1 与 APNs](../apps/server/tests/exfil-canary.test.ts)、[双视口应用验收](../apps/web/tests/apps.spec.ts)、[附件回归](../apps/web/tests/attachments.spec.ts) |

已有域名部署和 Tailscale 部署可在 `/etc/hachimi/gateway/gateway.env` 中加入实际对外 HTTPS 回调地址，然后重启网关。同机 Broker 由 `deploy/setup-vps.sh` 安装，运维人员在权限为 0600 的 `/etc/hachimi/composio-broker.env` 中配置一次服务端项目密钥。使用独立 HTTPS Broker 时在 Gateway 环境中指定对应 origin。网关与浏览器场景由独立 Broker 连接测试上游，覆盖免用户密钥连接、授权和执行。真实提供商及生产 agy/VPS 仍需实机签收。[Broker 部署说明](../apps/composio-broker/README.md)

## 工作台 Phase 3B 自动化例程与 Heartbeat

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 共享 Cron 调度与预览 | 在对话中说明计划与 IANA 时区并保存例程变更，在「自动化」查看下次运行和最近记录。可用预览 API 核对未来 3 次执行时间 | 提醒和例程使用同一个计算器。跳过春季不存在的时间，秋季重复时间只在第一次出现时触发。无效 Cron、随机 `H` 和纯数字时差返回 400。预览同时返回毫秒时间戳和 ISO 时间 | [假时钟与双调度一致性](../apps/server/tests/routines-heartbeat.test.ts)、[Mac / iPhone 视口](../apps/web/tests/automation.spec.ts)、[原有提醒回归](../apps/web/tests/reminders.spec.ts) |
| 运行记录与重启 | 通过对话暂停、恢复或删除例程。让网关错过一个计划时间后重启。重复同一槽位或通过 API 使用同一个试跑幂等键 | SQLite v7 保留旧库数据。暂停清空下次运行，恢复从未来开始。停机错过的槽位不补跑。同例程忙时记录跳过。运行记录、任务、来源消息和下一槽位同事务提交。重复试跑返回同一条记录 | [迁移、幂等和事务回滚](../apps/server/tests/routines-heartbeat.test.ts)、[网关与 fake-agy](../tools/hachimi-ctl/tests/routines-automation.test.ts) |
| 任务优先级、审批和止停 | 占住 Worker 槽位，依次提交例程和新的用户任务。用试跑触发审批超时，或按精确代次停止与插话 | 共享 Worker 预算内，待运行用户任务优先于例程，例程优先于巡检。例程审批至多 15 分钟，超时后释放任务槽位。外部回执未知时显示「需核对」，原操作不重放 | [优先级和代次状态](../apps/server/tests/routines-heartbeat.test.ts)、[真实网关与 fake-agy](../tools/hachimi-ctl/tests/routines-automation.test.ts) |
| Heartbeat 巡检 | 通过对话修改巡检清单与启停，或模拟执行器限流（后台静默运行，前端「自动化」不展示卡片） | 后台状态涵盖运维禁用、用户关闭、熔断暂停、运行中。用户设置持久化。巡检没有工具授权，审批一律取消。启用请求无法解除熔断，运维禁用重启后按恢复流程启用 | [状态单测](../apps/server/tests/routines-heartbeat.test.ts)、[限流与协议兼容](../tools/hachimi-ctl/tests/routines-automation.test.ts)、[Mac / iPhone 视口](../apps/web/tests/automation.spec.ts) |

## Slice 1 消息引用与上下文

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 消息引用 | 在主对话的用户消息、助理答复或提醒上点「引用」，触屏可先点按气泡。检查输入框上方的预览，可取消或随消息发送 | 发送后的气泡显示引用摘要，刷新和重启后保留。非法目标和同一 localId 更改引用返回 409。v2 的 POST、历史与实时事件携带相同摘要，v1 保持原协议 | [双视口](../apps/web/tests/message-references.spec.ts)、[协议、图片和准入](../apps/server/tests/message-references.test.ts) |
| 冻结上下文 | 引用历史原图、更新记忆后运行已排队任务，或将运行中的 Worker 取消并插话 | 根任务在准入时冻结记忆版本、Checkpoint、热对话、Worker 指针和引用。子任务与改派继承快照。历史原图按只读方式加载，缺失时给出文本提示 | [快照与代次](../apps/server/tests/context-history.test.ts)、[原图与 XML 分层](../apps/server/tests/message-references.test.ts) |
| 已结案归档及 Checkpoint | 让晚入队的 B 先完成，随后静默取消 A。也可用已有 v8 数据库启动网关 | B 完成后可被合格新回合召回。Checkpoint 等待 A，保留最后 12 组已结案交换。A 结案后前沿继续推进，旧回合的冻结视图不变。v9 回填归档并保留旧快照 | [乱序、属性和 v8 升级](../apps/server/tests/context-history.test.ts) |
| 只读召回 | 让隔离 Worker 生成报告，再在后续任务中按 Worker ID、消息序号或关键词查询细节 | `recall_context` 仅访问该回合冻结范围内的已结案记录，支持中文短词与标点。结果脱敏并限制为 6 KiB。取消、断连或终态使授权失效，保险库锁定时返回不可用状态 | [Scoped ACP、报告封存、检索及撤权](../tools/hachimi-ctl/tests/context-recall.test.ts) |


## Slice 3 Router 协调与任务控制（数据库 v11）

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 排队、直答与派发 | 发起简单问答或后台任务，Router 忙时仍可继续发送或刷新。 | 排队和运行提示由 bootstrap 恢复。直答预览由正式回复替换。派发的开场、Worker 与决策同事务落库，开场发布后停止 Router 预览。任务分类和复杂度通过工具结构化参数传递。 | [双视口排队与预览](../apps/web/tests/router-coordination.spec.ts)、[事务、重放和改派预算](../apps/server/tests/router-decisions.test.ts)、[快速 Worker 与超时](../apps/server/tests/primary-router.test.ts) |
| 主会话连发 | 在一秒内发出三条兼容消息，等待处理，刷新或重连 | 每条消息即时确认并保留原气泡。固定窗口到期或满四条只领取末条回合，整批只回复一次。派工、引用原消息和召回经成员关系访问共享结果。精确停止或改向立即执行并切批 | [可控时钟及归档](../apps/server/tests/router-batches.test.ts)、[用量及重启场景](../tools/hachimi-ctl/tests/router-batches.test.ts)、[双视口连发](../apps/web/tests/router-coordination.spec.ts) |
| 引用停止和改向 | 引用目标任务消息，发出明确的停止或改向请求，或在已有对话选项基础上用短回复确认。单个活动任务也可直接控制 | 精确命令直接按冻结引用与代次提交。主 Router 可直接原子提交 `stop_worker` / `steer_worker` / `append_worker`，结合上下文展开清晰指令并返回确认文本（工具前未确认预览清零，无收尾文本时回退固定回执），同时受 `worker_handback` 禁控、可见目标快照、引用匹配、单轮单变更与批次一致性五道确定性校验保护。主 Router 故障或桌面直派兜底路径仍由零工具 Hydrogen 核验。 | [纯净意图与代次](../apps/server/tests/router-decisions.test.ts)、[隔离网关重启](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| 能力固化与协调通道 | 从主对话发送任务，或通过已授权的 Router Socket / 环回 MCP 协调 | 按网关配置给用户 Worker 挂载工作台和浏览器工具，附件读取仍受原请求约束。环回 MCP 校验单回合凭证，Socket 校验路径和权限。明确设置 `HACHIMI_ROUTER_MODEL_COORDINATION=false` 可禁用所有模型协调。旧通道静止撤权且符合准入条件时，失败后最多直派一次 | [能力绑定与关闭开关](../apps/server/tests/primary-router.test.ts)、[MCP 鉴权与 Socket 背压](../apps/server/tests/router-transports.test.ts) |

自然语言控制由主 Router 结合确定性边界（非 handback 回合、可见目标快照、引用匹配、单轮单变更及多消息批次引用一致性）直接提交。确定性控制使用停止按钮或精确命令。


## Task Threads T1 后端

| 功能 | 入口与操作 | 验收结果 | 证据 |
| --- | --- | --- | --- |
| 派生与直建 | `POST /api/task-threads` 传 `fromMessageId`，或提交首条消息。主 Router 也可调用 `open_task_thread` | 首条消息、任务和唯一主线锚点在同一事务落库。相同创建请求重试返回原会话。派生简报与问答带原始来源，仅真实用户文本进入记忆。直建可用零工具 Hydrogen 补标题 | [建线程、重开与兼容场景](../tools/hachimi-ctl/tests/task-threads.test.ts)、[v13 → v14 迁移](../apps/server/tests/task-thread-db.test.ts) |
| 查看与恢复 | `GET /api/task-threads`，每线程 `/bootstrap` 和 `/messages`。主线使用 `/api/primary/bootstrap?taskThreads=1`、消息分页和同能力的 `/ws?protocol=2&taskThreads=1` | 七天窗口由服务端时间计算，运行和待审批任务继续显示。查看不续期，真实发言或输出刷新活跃时间。旧客户端收到同 ID 和序号的系统摘要，新客户端通过 `task_thread.updated` 原地更新。历史锚点可恢复当前版本 | [归档、分页与 WS 场景](../tools/hachimi-ctl/tests/task-threads.test.ts) |
| 跨线程读取与控制 | Router 通过 `read_task_thread`（支持 `beforeSeq` 向前翻页与头尾保尾预览）读取本主会话的活跃或历史子线程，通过 `reply_task_thread` 将主会话中的用户回复转告对应子线程并继续推进。子线程通过 `/stop` 或 `/turns/:turnId/cancel\|steer` 控制 | 有界原文保留角色和来源，返回 `oldestSeq` 与 `hasMore`；用户通过主会话转发的回复写入 `task_thread_router_forwards` 并在 Worker 提示词中保留用户原话溯源，重置连续代回计数并消解未决 Checkin。停止与改向须有入口授权，绑定会话、任务与代次。主线和子线程共享内存、Worker 槽位和桌面租约，同线程依次执行 | [跨线程注入与只读问答](../tools/hachimi-ctl/tests/task-threads.test.ts)、[主会话监督与转发](../apps/server/tests/subsession-supervisor.test.ts)、[单槽、双槽及重启](../tools/hachimi-ctl/tests/task-thread-scheduler.test.ts) |
| 项目执行与报告 | 本机 Mac 默认允许全目录访问并从用户 Home 开始，可用 `HACHIMI_PROJECT_ROOTS` 指定冒号分隔的根目录。Mac 使用 Seatbelt，标准 VPS 部署使用工作区和 `/run/hachimi-acp/project.sock` | 项目 Worker 在批准根内读写及创建相邻 worktree，更新锚点目录和分支。网关数据、内部套接字与仓库 hook 保留隔离。Mac 默认项目根为 `/`，保留宿主 PATH、Node、pnpm、Cargo、Git 配置和 Keychain 只读登录能力。报告按回合封存，Router 无项目文件访问权 | [macOS ACP 和工作区签收场景](../tools/hachimi-ctl/tests/task-thread-project.test.ts)、[Router 隔离场景](../tools/hachimi-ctl/tests/router-isolation.test.ts) |

VPS 的 Gateway 和 ACP 执行器使用同一组宿主路径。自定义根同时写入 Gateway 配置与 `/etc/hachimi/project.env`，由主机为 `hachimi-agent.service` 授予对应的 `ReadWritePaths` 及文件权限。项目执行器要求 Bubblewrap、AppArmor 强制模式和每轮独立的报告挂载。标准部署默认启用项目执行。改动部署边界后可用 Router smoke 核查七工具策略。

## Task Threads T2 / T3 前端

| 功能 | 入口与操作 | 验收结果 | 证据 |
| --- | --- | --- | --- |
| 主线锚点和七天快切 | 从主线问答的「转入子会话」派生，或用输入区「+ 新任务」及 `Cmd+N` 打开草稿。可选最近目录，首发时建会话 | 主线每个子会话一张可点击的卡，实时更新状态、分支和安全预览。前三个活跃线程直达，其余在「近期任务」中按目录归组。无活跃任务时顶栏没有占位，归档线程仍可通过锚点打开 | [双入口与锚点](../apps/web/tests/task-threads.spec.ts) |
| 独立同步、单线程配置与 `/compact` | 在主线和两个子会话间切换，可继续发言、分页、停止、插话、处理审批，并在输入区调整单线程模型/思考档位 | 一个认证 WebSocket 按会话分发，各自保存消息水位、幂等键、草稿、引用、附件、阅读位置与单线程模型/思考档位（DB v24）。热/冷 `/compact` 在多片压缩前、排队 `beforePrompt` 与返回后复检记忆隐私版本号，冷续接胶囊保留未结案 `dispatched_unknown` 外部操作告警且控容在信封预算内 | [v24 配置与压缩单测](../apps/server/tests/task-threads-v24.test.ts)、[多副本回归](../apps/web/tests/task-thread-replica.test.ts)、[切换、分页与压缩](../apps/web/tests/task-threads.spec.ts) |
| 子会话交互与步骤 | 发消息开始协作。运行中阅读展开的 Markdown 步骤和当前输出，结束后点「已完成 N 个步骤」回看 | 刷新恢复进度，插话后同一请求的步骤接续显示。最终正文和附件独立于步骤，停止或失败通知也可回看已有步骤。手机在上方阅读时保留阅读锚点。旧网关继续显示回复预览 | [同步与交接](../apps/web/tests/task-thread-replica.test.ts)、[时间线渲染](../apps/web/tests/dot-typing.test.ts) |
| 停止与即时插话 | 普通任务执行时，草稿和附件均为空可点「停止」。输入文字或添加附件后按钮切为「发送」 | V3 子会话即时追加文本、引用、图片、文件或纯附件。仅排队、压缩中、手动停止收尾中及旧网关按 FIFO 等待。取消中停止按钮禁用 | [子会话同步](../apps/web/tests/task-thread-replica.test.ts)、[服务端插话](../apps/server/tests/interactive-subsession.test.ts) |
| 子会话命令菜单 | 在已启动子会话输入 `/`，点选或按回车补全 `/compact `。可继续填写整理侧重，再发送 | 普通任务在途时显示「当前任务执行完成后可用」。手机点选保留输入焦点，Shift+Enter 换行。仅自动压缩在途时仍可发言或提交命令 | [命令菜单与压缩](../apps/web/tests/task-threads.spec.ts) |
| 30 分钟闲置自动压缩 | 子会话默认闲置满 30 分钟、上下文至少 60,000 tokens 且距热缓存淘汰至少 5 分钟时，后台有空闲槽位即可开始整理 | 顶栏显示「正在自动压缩上下文…」。新消息排队续接，手动压缩可复用结果。完成提示留在时间线，侧栏排序、最新预览和系统推送均保持原状 | [闲置压缩](../apps/server/tests/thread-auto-compact.test.ts)、[排队续接](../tools/hachimi-ctl/tests/interactive-subsession.test.ts) |
| 子会话轮次结束主会话统一接管 | 子会话 Worker 回合结束且用户未正在查看该子会话时，经单道 Router 队列直接唤醒常驻主会话 Router（复用热 Prompt Cache，按线程合并待处理作业），严格走二路闭环（无 `silent` 静默丢弃）：有明确依据时调用受限 `reply_task_thread` 自动代回续跑（连续最多 5 轮），否则直接输出自然 Markdown 助理消息向用户汇报进展、选项并等待用户在主会话直接回复转告 | 自动代回使用 `<primary_assistant_reply>` 隔离边界、脱敏并校验记忆隐私版本、不触发记忆提炼，并渲染「主助理已代回」气泡；异常/超时兜底仍发汇报消息绝不静默。主会话汇报作为正常助理消息按时序渲染并附顶部紧凑子会话跳转链接（`afterSeq` 就地锚定流式预览，不再压住后到消息），协议能力位升级至 `taskThreadsLevel = 5` 并向 level 4 及以下安全降级，Router 驻留事件租约与水位不变式由 `RouterResident.tla` 覆盖 | [核心监督单测](../apps/server/tests/subsession-supervisor.test.ts)、[前端气泡与流式锚定](../apps/web/tests/dot-typing.test.ts)、[监督闭环 E2E](../apps/web/tests/subsession-supervisor.spec.ts) |
| 子会话「事项」Tab 与关键节点打点 | 在子会话顶部切换「聊天 / 事项」双 Tab；执行中由子会话主代理调用 `record_thread_item` 追加记录 `progress` / `decision` / `blocker` 节点（单回合软上限 20 条，支持非阻塞 `advice` 与相邻去重）；在「事项」Tab 点「引用纠偏」绑定结构化 `quotedItemId` 发送纠偏消息 | 独立不可变表 `task_thread_items` + `message_item_quotes`（DB v44），不随 `/compact` 丢失、保留主会话零 UI 侵入与人类 `messages.text` 纯净度；`record_thread_item` 仅挂载于子会话 Worker（`access: 'internal'`，零外部调用标记、ACP 静默不切碎回复）；双 Tab 保留草稿/ChoiceCard/滚动位置、双向未读圆点、≥ 4 条显示类型筛选、共享底部审批卡与等待条；协议升级至 `taskThreadsLevel = 8` 并向 level 7 及以下安全降级 | [协议单测](../packages/protocol/tests/task-thread-items.test.ts)、[服务端与迁移单测](../apps/server/tests/task-thread-items.test.ts)、[隔离同步与 UI 单测](../apps/web/tests/task-thread-items-sync.test.ts)、[全链路 E2E](../apps/web/tests/task-thread-items.spec.ts)、[双模验收与真机 Smoke](../apps/web/e2e-real/real-acceptance-smoke.spec.ts) |
| 桌面与手机布局 | 960px 起支持「窄栏」「对开」「专注铺满」，对开可拖动或用方向键调整。窄屏使用全屏视图，左缘 24px 右滑返回，点标题打开底部快切面板 | 布局和分栏宽度记忆在设备端。布局切换与设置弹层保持云电脑控制状态。手机复用安全区与键盘高度，手势让出代码横滚和纵向滚动 | [桌面和断点](../apps/web/tests/task-threads.spec.ts)、[iPhone 交互](../apps/web/tests/task-thread-mobile.spec.ts) |
| APNs 子会话深链 | 点按完成或审批通知，配对和同步后进入对应子会话 | APNs 仅携带固定提示与所属会话 UUID 等路由标识。冷热回调去重。点击只导航，仍可定位归档线程。目标已处理时打开会话查看结果 | [隔离 APNs](../tools/hachimi-ctl/tests/task-thread-push.test.ts)、[原生桥回调单测](../apps/web/tests/capacitor-bridge.test.ts)、[浏览器原生桥模拟](../apps/web/tests/task-thread-mobile.spec.ts) |

## S4 自适配 Worker 模型路由

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 在线选模 | 保持「自动（自适配）」并提交任务。Router 派发时可提供复杂度，独立线程可调用 Hydrogen 分类，缺少分数时取 0.5 | ACP 按模型协商实际思考档位，能力缓存按执行器版本隔离。已验证不支持图片或云电脑的模型会被排除。现有套餐用量是分组配额，路由按中性压力处理。汤普森采样结合复杂度、模型档位的交付质量与延迟 | [收敛与能力](../apps/server/tests/adaptive-model-router.test.ts)、[账本迁移](../apps/server/tests/migration-model-routing-v2.test.ts)、[实际 ACP 候选臂](../tools/hachimi-ctl/tests/model-routing.test.ts) |
| 限流与安全重试 | 等待 Worker 执行，或锁定一个当前处于冷却的模型 | 上游 ACP 429 为实际模型档位设置指数冷却，Broker 429 不进入模型账本。自动模式只在旧执行已静止、无操作回执且能确认没有外部副作用时重试一次。结果不明的操作保留待核对回执 | [自动绕行、固定锁定与重试场景](../tools/hachimi-ctl/tests/model-routing.test.ts)、[Broker 429](../tools/hachimi-ctl/tests/mcp-broker.test.ts) |
| 交付反馈 | 完成任务、主动下载封存报告、插话改派，或紧接着引用明确要求重做或纠错 | 按实际执行尝试幂等计分，DB v17 按模型和思考档位累计反馈。引用纠错撤回已计入的干净交付奖励。下载奖励独立记录，失败、超时和空交付产生失败反馈 | [反馈回放与超时](../apps/server/tests/adaptive-model-router.test.ts)、[插话、引用和封存报告下载](../tools/hachimi-ctl/tests/model-routing.test.ts) |

## Session-cache Slice 5 · Worker 任务链

| 用户入口 | 驱动步骤 | 验收点 |
|---|---|---|
| 子会话连续发言 | 创建子会话，等待首轮结束，再发送只引用首轮随机回执的新问题。普通 scoped 和项目工作区均走同一入口。 | 同一任务链和 agy session ID，进程换代且新增 `session/new` 为零。第二轮只发本条认证原文及必要的引用、附件、时间和本轮报告路径。验证旧报告与其他链的库存不可读写。[产品场景](../tools/hachimi-ctl/tests/worker-session-cache.test.ts) |
| 改向与停止 | 在 Worker 执行中调用任务的停止或改向入口，检查代次及旧、新 MCP 凭据。 | 排空原 prompt、Broker 调用和 G 窗口后才领取后继。同链后继为 `generation+1`，旧 bearer 返回 401。外写结果未知、取消超时或报告未封存时挂起改向。[Broker 与改向](../tools/hachimi-ctl/tests/mcp-broker.test.ts)、[故障及未知回执](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts) |
| 缓存退路与用量 | 损坏库存后发送新消息，或在恢复后的真实提示窗口追加新的 SQLite rowid。 | setup 失败时只切一次新物理库并带交接胶囊。恢复响应允许省略 ID，G 只记窗口新增的物理行，跨进程按 `home_scope/acp_session_id/gen_rowid` 去重。socket 收到持久化 ACK 后才接收缓存库存。[本地产品场景](../tools/hachimi-ctl/tests/worker-session-cache.test.ts)、[socket 收存与 ACK](../tools/hachimi-ctl/tests/worker-session-cache-socket.test.ts)、[迁移与单写](../apps/server/tests/session-cache-db.test.ts) |

普通 Worker 首轮即使用链稳定 cwd。各 attempt 使用独立报告目录。默认空闲阈值为 60 分钟，上下文阈值为 200,000 token，可通过服务配置 `HACHIMI_WORKER_CACHE_IDLE_MS` 和 `HACHIMI_WORKER_CACHE_CONTEXT_TOKENS` 调节。网关退出、启动与登录身份失效时清除库，无法验证登录身份时使用新会话。v20 同时预建 Router 长会话表，Router 的协调续接由 session-cache Slice 6 接入。

## Session-cache Slice 6 · Router 长会话

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 连续协调和微决策 | 通过 `POST /api/primary/messages` 发送十条相隔合批窗口的请求，期间创建带自动标题的子任务。 | 内建 ACP 协调为一次 `session/new` 加九次 `session/resume`。每次恢复在确认旧进程退出后启动，并重新绑定本轮 grant。零工具推理始终新建独立 HOME 和 ACP 会话。外接 RouterModel 和普通 socket 接收完整上下文。 | [十轮 ACP 与 G 逐行对账](../tools/hachimi-ctl/tests/router-session-cache.test.ts)、[门卫与轮次授权](../apps/server/tests/router-session-cache.test.ts) |
| 输入与投递 | 上一轮派工后，在 Worker 仍运行时继续发言，或者在一秒内发送三条兼容消息。 | 续轮投递本轮原文、逐条来源及目录差分，冷轮补充未归档的先前原文。Worker 结果即时交付，结案摘要和指针随下一轮协调发送。超长原文、文本附件与召回结果可用 `recall_context` 的 `pointer + cursor` 分页。 | [在途引用和轮换](../tools/hachimi-ctl/tests/router-session-cache.test.ts)、[合批与崩溃恢复](../tools/hachimi-ctl/tests/router-batches.test.ts) |
| 收尾与隐私 | 发送精确控制、提交自然语言控制、遗忘记忆，或暂停、撤销及等待雷达到期。 | 精确命令零模型调用；主 Router 直接提交控制并收口自然确认或模板回执，仅故障兜底核验先停协调再由独立 Hydrogen 核验。投递水位在业务终态事务内提交，结果不明的发送进入 `unknown`。可见性收窄后重建种子。 | [D、H 与重启](../tools/hachimi-ctl/tests/workbench-orchestration.test.ts)、[隐私投影](../tools/hachimi-ctl/tests/router-session-privacy.test.ts) |
| Mac 和 VPS 隔离 | Mac 本机和标准 VPS 在平台自检通过、Antigravity 登录后自动就绪。在账号页登出可撤销 Router | Mac 由 Seatbelt 锁定文件与协调端口。VPS 独立系统账号、AppArmor 和 nftables 守住文件与网络边界。启动、登出和关闭清理当前网关掌管的缓存库存和凭据副本。平台边界或显式配置的指纹校验失败时，保留确定性派发和工作台控制 | [分平台签收步骤](./ACCEPTANCE_GUIDE.md#slice-5-router-实机签收)、[宿主边界与部署检查](../tools/hachimi-ctl/tests/router-isolation.test.ts) |


Router 默认连续闲置 30 分钟后收存。实测上下文达到 30,000 token 且有内存余量时先执行 `/compact`。新消息会等待进行中的收存，再从已确认的库存续接。可用 `HACHIMI_ROUTER_CACHE_IDLE_MS`、`HACHIMI_ROUTER_COMPACT_THRESHOLD_TOKENS` 和 `HACHIMI_ROUTER_COMPACT_TIMEOUT_MS` 调整计时和阈值。每个进程默认预留 288 MiB，可用 `HACHIMI_ROUTER_RESIDENT_RESERVE_MIB` 调整。用户停止已续接的回合且没有新增受限资料、已提交操作或待核验兜底核查时，保留已排空的健康进程。下一条消息带有停止标注，沿用上次成功提交的水位。

Router 冷启动与压缩后首轮注入双桶记忆快照，热会话用 handle 对比新增、替换和移除的条目。偏好与风格预算为 3584 字节，长期笔记为 7168 字节。[记忆投影与召回测试](../apps/server/tests/router-memory.test.ts)

## Session-cache Slice 7A · 主线追问续链与追加信息（数据库 v21）

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 主线追问续接原任务链（A4c） | 主线 Worker 结案后在主对话发送追问，或引用其回复追问 | 经 Router 统一决策（不跳过 Router）；`routerHandoffs` 与引用上下文附带 `chainId` 与 `settledWorker`。`dispatch_worker` 校验归属、非子线程、无在途回合/锁态/steer 且未被当前请求以 `wrong_chain` 退回后入同一 `task_chains`。60 分钟/200K 内走 `session/resume` + 新 `reportScope` 且零新增 `session/new`；超时退回冷启动与交接胶囊 | [A4c 与 E 单测](../apps/server/tests/a4c-append.test.ts)、[v21 迁移与链校验](../apps/server/tests/session-cache-db.test.ts)、[隔离场景](../tools/hachimi-ctl/tests/a4c-append-worker.test.ts) |
| 运行中 Worker 追加信息（E） | Worker 运行中通过自然语言追加补充条件或新要求 | 主 Router 调用 `append_worker` 直接原子提交（可结合上下文展开清晰指令，`/stop`、`/steer` 精确命令入口不变）。支持工具返回后输出自然确认文本（无文本时回退固定回执「已提交追加信息请求。」），排空后同链 `generation + 1` 续接并保留原目标（`workerDelta` 仅注追加段，冷退路保留原目标+胶囊+追加段，不计 `corrected` 纠错惩罚），旧代 Bearer 立即 401；未知外写转 `needs_review` 并提示暂缓 | [A4c 与 E 单测](../apps/server/tests/a4c-append.test.ts)、[Router 策略与门禁](../apps/server/tests/native-tool-gates.test.ts)、[隔离场景](../tools/hachimi-ctl/tests/a4c-append-worker.test.ts) |

## Session-cache Slice 7B · Worker 退回与网关重启恢复（数据库 v21）

| 用户功能 | 入口与驱动步骤 | 预期结果 | 验收入口 |
| --- | --- | --- | --- |
| 主线 Worker 退回 Router（N） | 主线 Worker 在未发生外部写入、无操作回执与审批记录前调用 `handback_to_router`（子会话、例程、巡检与 Router 均不挂载） | 工具免 48 KB 预算裁剪、自动放行且不记外部调用；接受后 2 秒内抑制预览/报告与用户回复，撤销其余外部授权。单事务将 `W1` 标为 `cancelled`（`handed_back_to_router`）、作废其已投递物理绑定，同 `origin_user_message_id` 至多退回一次并入队 `R_handback`（带 `<worker_handback>`、禁用兜底派发、`wrong_chain` 禁止回派原链）。已发生外写或存在未知回执时明确拒绝 | [单测与边界守卫](../apps/server/tests/handback-recovery.test.ts)、[真实网关 E2E](../tools/hachimi-ctl/tests/handback-and-restart.test.ts) |
| 网关重启保留并恢复 Worker 缓存（O） | 网关平滑关闭后重启（新 `runEpoch`），继续向已结案任务链、子会话、未发首条 prompt 排队任务或已外写中断任务续接 | 持久化 `.cache-anchor.json`（`0600` + `O_NOFOLLOW`）并按 `last_run_epoch` / `expectedEpoch` 校验复用 `ready` Worker 缓存（仅 Router 缓存在关闭时清空，真实登录变更/锁库重置/锚点篡改时轮换并降级冷启动交接胶囊）。启动双向对账物理目录与绑定；未触达 ACP 的 `prepared` 任务自动重新入队，已触达或含未知外写的运行中任务标为 `interrupted_unknown` 且不重放 | [锚点、凭证与对账单测](../apps/server/tests/handback-recovery.test.ts)、[重启续接与篡改 E2E](../tools/hachimi-ctl/tests/handback-and-restart.test.ts) |

## Slice 6 数据源感知与预期关注（数据库 v15）

| 用户入口 | 驱动步骤 | 验收结果 |
| --- | --- | --- |
| 主对话 → 只读感知邀请 | 连接 Gmail、Drive、Slack、Notion、Calendar、GitHub、Linear、Outlook、Confluence 或 Todoist 后批准、收窄或暂不开启 | 系统消息和授权代次一起去重。两阶段读取先检查账号、授权范围和时间窗，对列表无正文摘要的已授权文档源（如 Google Drive、Notion 页面）会在初筛前预读脱敏正文前缀并缓存复用，其余按模型筛出的记录拉详情。暂停即时中止新读取，恢复后继续未完成的回扫 |
| 设置 → 应用 → 连接应用（已连接卡片内嵌「数据源感知」） | 查看回扫进度、主动回扫或升级旧范围 | SQLite v16 保留旧授权和关注项。同账号可原地升级。高频源向前回扫至 60 天，低频源按量级最多 365 天，无历史接口的来源显示有界快照。单次与每日预算按调用和字节预留并跨重启持久化 |
| 设置 → 记忆 → 预期关注 | 查看关注主题、批准旧版待批查询或取消追踪 | GitHub、arXiv、Hacker News 和 Google News RSS 以无凭据 GET 巡航。私有 GitHub 仓只提炼公开技术主题。相同新闻集合的排名变化保持静默 |
| 主对话 → 管理关注雷达 | 让助理查询、创建、修改或取消指定的关注项 | 创建和修改沿用已启用的数据源授权。更改公开查询重新建立进展基线，取消或撤销来源后停止巡检与后续提醒。[工作台 Broker 验证](../apps/server/tests/apps-mcp-composio.test.ts) |
| 主对话 → 关注雷达 | 查看有具体主题的回扫汇总或引用公开进展追问 | Router 和 Worker 按需读取仍获授权的近期雷达，暂停或撤销后下一轮移除。公开更新需要有可核对的新证据。APNs 仅显示泛型提醒 |
| 主对话 → 数据源重要增量主动播报 | 已启用数据源收到 12 小时内入站重要增量（如紧急生产告警、关键审批截止或匹配记忆的阻塞解除），且处于活动时段与配额内 | Hydrogen 初筛 + Neon 结合脱敏记忆复核后合并同批播报，过滤外发送信/超期/HTML 与 Markdown 注入，事务内原子校验同对象 4 小时冷却、版本永久去重与单源/全局频控并写入 APNs 推送（带截断后的来源、紧急度、标题、发件人与摘要预览，无预览时回退泛型提醒；跳过历史回扫与超 12 小时滞留推送） |
| 运维配置 | 可设置 `HACHIMI_AMBIENT_ACTIVE_HOURS`（默认本地 08:00–22:00）和 `HACHIMI_AMBIENT_TIME_ZONE` | 交互和静默时段暂停后台工作。配额不可用时暂停回扫并延长实时与巡航间隔，五小时配额低于 25% 时按四倍间隔检查 |

验收入口为 [迁移与巡航](../apps/server/tests/ambient.test.ts)、[回扫与授权](../apps/server/tests/ambient-v3.test.ts)、[十源脱敏样本](../apps/server/tests/ambient-connector.test.ts)、[重要增量播报](../apps/server/tests/ambient-alerts.test.ts)、[出站与推送哨兵](../apps/server/tests/exfil-canary.test.ts) 和 [桌面与手机交互](../apps/web/tests/ambient-automation.spec.ts)。


## 实际上手验收（Wave 1–3）

| 功能 | 入口与结果 | 验收入口 |
| --- | --- | --- |
| Mac 代理与 VPS 升级 | Finder 启动后安装 `agy`，登录后检查 Router 与本机 OAuth。旧 VPS 重跑部署时补齐 Workbench 目录、钩子与 CLI 链接，保留显式配置，Tailscale 模式补齐缺失的 HTTPS OAuth 回调 | [代理与升级步骤](./ACCEPTANCE_GUIDE.md#mac-代理与-vps-平滑升级)、[部署回归](../tools/guards/tests/vps-deploy.sh) |
| Memory V2 | 子会话写入后在热 Router 查询，压缩后再次验证记忆注入。在记忆中心整理跨会话记录、遗忘链头，并验证 Router 主动遗忘后正常回复 | [双模 E2E](../apps/web/tests/dual-mode-acceptance.spec.ts)、[真实隔离验收](../apps/web/e2e-real/real-acceptance-smoke.spec.ts) |
| 外链、报告和图片 | 助手外链通过系统浏览器或新页打开。报告链接兼容相对路径、前导斜杠、仅文件名及 URL 编码。附件缩略图可打开灯箱，iPhone 可下载或分享报告与图片。混合剪贴板保留纯文本，超过 3 MB 的截图上传前等比压缩 | [跨端操作回归](../apps/web/tests/wave2c.spec.ts)、[附件与下载](../apps/web/tests/attachments.spec.ts) |
| 子会话 Path A / Path B | Path A 从气泡转入子会话，沿用来源上下文并自动拟标题，可点「直接开始对话」，再点同一来源进入原会话。Path B 从 `+ 新任务` 或 `Cmd+N` 打开并聚焦子会话输入框，可填路径或在 Mac 选择目录。两条路径均显示执行进度和流式 Markdown | [子会话入口与同步](../apps/web/tests/task-threads.spec.ts)、[手机手势](../apps/web/tests/task-thread-mobile.spec.ts) |
| iPhone 云电脑与设置 | 接管后用「唤起键盘」发送文字、退格和回车。关闭设置后 VPS 配对与 `agy` 安装继续。自动化面板提供暂停、试跑和删除，撤销设备前二次确认 | [跨端操作回归](../apps/web/tests/wave2c.spec.ts)、[安装与配对](../apps/web/tests/vps-mobile-pairing.spec.ts) |
| 黄金路径冒烟 | `HACHIMI_RUN_REAL_SMOKE=1 pnpm smoke:agy` 核对出站、双档推理、同轮先读后派、大写 MCP 钩子、相邻 Git 工作树和 SQLite 记忆落库，保留 ACP 沙箱、工作台多模态与 Router 隔离的原有摘要 | [签收清单](./ACCEPTANCE_GUIDE.md#黄金路径冒烟)、[场景回归](../tools/hachimi-ctl/tests/smoke-real-agy.test.ts) |
| 四层真机验收（VPS + Mac） | VPS `sudo pnpm smoke:vps` 核对零配额设施/VNC/真实 Chrome OTP；`pnpm smoke:e2e` 支持 VPS 远程模式与 `HACHIMI_REAL_LOCAL=1` Mac 本地模式全链路真机 E2E；`pnpm test:desktop-shell` 核对真实 Mac `WKWebView` Tauri IPC 与 Keychain | [四层真机验收矩阵](./ACCEPTANCE_GUIDE.md#四层真机验收矩阵)、[双模黄金 E2E](../apps/web/e2e-real/real-golden.spec.ts)、[VPS 实机冒烟](../tools/hachimi-ctl/src/smoke-vps-live.ts)、[Mac 桌面壳联调](../apps/desktop/src-tauri/tests/desktop_shell.rs) |
