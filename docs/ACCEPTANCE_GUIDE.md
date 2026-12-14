# Hachimi 实操验收

准备 Node 24 和 pnpm 10.33.2，在仓库根目录执行 `pnpm install --frozen-lockfile`。验证记录可使用域名占位符、任务 ID、时间和脱敏后的状态。Bearer、APNs 私钥、APNs Token 和 WS 票据留在各自的配置或运行时。

## 提交前回归

首次执行 `pnpm setup:browsers`。运行 `pnpm verify` 时，先做类型、Lint、依赖边界和单测检查，再用 `pnpm build:check` 构建 `apps/web/dist` 与 `apps/desktop/dist/gateway`。Cargo 可用时继续执行 `cargo check` 与桌面 Rust 单测。缺少 Cargo 时构建检查会输出跳过提示。单独复验桌面 Rust 单测可运行 `pnpm test:desktop-rust`。

场景测试启动实际打包的桌面网关，核对就绪 JSON、`/health`、自动安装的 Workbench 沙箱配置、附件与双槽位、封存报告下载和 SIGTERM 退出。浏览器回归覆盖 P0 的本机配对与待核对回执，以及 P1 的应用授权、审批、消息与附件交付、真实 SQLite 翻页和桌面输入。[按功能查找验收用例](./FEATURE_MAP.md#审计验收覆盖)

P2 的 `production-proxy.spec.ts` 从 `apps/web/dist` 提供生产资源，以同一个环回来源代理 `/health`、`/api/*`、`/mcp-oauth/callback`、`/ws` 和 `/ws/vnc`。Mac 与 iPhone 视口验证手动连接时留空网关地址、实时回复、附件下载、SVG 加载和 noVNC 画面。只跑这条回归时先执行 `pnpm build:web`，再运行 `pnpm test:e2e production-proxy.spec.ts`。开发服务器默认端口为 4173，可用 `HACHIMI_E2E_PORT=4174` 指定独立端口。

在 Playwright 支持 WebKit 的系统上，先执行 `pnpm setup:webkit`，再运行 `pnpm test:e2e:webkit`。追加 `production-proxy.spec.ts` 可单独复验生产反代。iPhone WebKit 项目使用 390×844 视口、移动端和触摸输入。macOS 14 冻结版 WebKit 与当前 Playwright 的页面初始化协议不兼容。[Playwright macOS 14 WebKit 说明](https://github.com/microsoft/playwright/issues/42964)

## VPS HTTPS 入口

| 访问方式 | 安装命令 | 客户端 |
| --- | --- | --- |
| Tailscale Serve | `sudo deploy/setup-vps.sh --tailscale` | 使用设备的 `https://<node>.<tailnet>.ts.net`，客户端需连接同一 tailnet |
| Tailscale Funnel | `sudo deploy/setup-vps.sh --tailscale --funnel` | 使用同一个 `*.ts.net` 地址，iPhone 可直接在公网访问，仍需 Hachimi Bearer |
| 自有域名 | `sudo deploy/setup-vps.sh dot.example.com` | 预先配置 DNS 和入站 TCP 80/443 |

Tailscale 模式用 Serve 或 Funnel 在 HTTPS 443 终止 TLS，再转发至 Caddy 的 `127.0.0.1:8080`。Caddy 将 API 和 WebSocket 请求转发至 `127.0.0.1:8787`，并提供 SPA。此模式无需为 Caddy 开放公网 80/443。先核对 `curl -fsS http://127.0.0.1:8080/health` 返回 `{"status":"ok"}`，再用 `curl -fsS http://127.0.0.1:8080/` 核对 HTML 含 `<div id="root">`。

首次安装需要打开 `tailscale up` 输出的链接，将 VPS 加入你的 tailnet。

```sh
sudo tailscale up
sudo /opt/hachimi/deploy/enable-tailscale.sh serve
```

需要公网访问时，把第二条命令的 `serve` 改成 `funnel`。切换和重跑会重设该节点的 Serve/Funnel 转发配置。脚本打印可长期使用的 HTTPS 地址，设备或 tailnet 改名时需更新地址。若需授权，在 Tailscale DNS 页面启用 MagicDNS 和 HTTPS Certificates，Funnel 还需要在 Access controls 的 Funnel 区域选择 Add Funnel to policy 并授权此设备。若私有 Serve 地址在 VPS 上无法解析，用已连接同一 tailnet 的设备复验。 [Tailscale DNS 管理](https://login.tailscale.com/admin/dns) · [Tailscale 访问控制](https://login.tailscale.com/admin/acls)

打开 HTTPS 首页，浏览器「连接设置」可留空网关地址以使用同源，原生 App 填写完整 HTTPS URL。两端都输入 `/etc/hachimi/gateway/gateway.env` 中的 Bearer。核对 `/health`、连接状态及两端会话同步。

## 本机浏览器试玩

在第一个终端启动隔离网关。复制 scratch 路径供第二个终端操作闸门。示例使用仓库内的审批剧本，`9000` 是隔离模式的本机 APNs 目标。浏览器审批流程可以单独试验，推送投递使用场景测试中的本机替身。

```sh
scratch=$(mktemp -d)
printf '%s\n' "$scratch"
HACHIMI_AUTH_TOKEN=local-playground-token \
FAKE_AGY_SCENARIO="$PWD/tools/hachimi-ctl/fixtures/dot-approval.json" \
FAKE_AGY_DUMP="$scratch/agy.json" FAKE_AGY_GATE_DIR="$scratch" \
pnpm --filter @hachimi/ctl start http://127.0.0.1:9000
```

在第二个终端运行 `pnpm --filter @hachimi/web dev --host 127.0.0.1 --port 4173 --strictPort`。打开 `http://127.0.0.1:4173`，在「连接设置」输入第一个终端输出的网关 URL 和 `local-playground-token`。创建会话、发送任务，再在 `$scratch` 下创建 `before_dot_permission.release`。审批卡出现后选「允许一次」，再创建 `before_dot_reply.release`，复核会话结束和 Markdown 回复。再打开另一标签页，检查两端同步。首次跑浏览器回归用 `pnpm setup:browsers`，然后运行 `pnpm verify`。

## 裸机 VPS 安装与真实 ACP 冒烟

1. 准备支持的 Linux VPS 与系统级 Node 24、pnpm 10.33.2。已验证发行版：**Ubuntu 22.04 / 24.04 / 26.04 LTS**、**Debian 12 / 13**（`apparmor` 后端，按 AppArmor 3.0 / 4.0 / 4.1+ 逐 profile 渲染策略），以及 **CentOS Stream 9 / RHEL / Rocky / AlmaLinux 9**（无 AppArmor 时经 `bwrap-systemd` 后端 + SELinux Enforcing 隔离，`--desktop` 云桌面完整可用；CentOS Stream 10 / RHEL 10 因移除 Xorg/TigerVNC 仅支持无头核心部署，故不推荐作带桌面节点）。建议预留 4 GB Swap。按官方指引将可信的系统级 `agy` 放在 `/usr/local/bin/agy`。使用自定义二进制时，在 `/etc/hachimi/agent.env` 指定绝对路径，并在 AppArmor 宿主机 `/etc/apparmor.d/local/hachimi-agy` 追加 `@{HACHIMI_AGY} += /该二进制的真实路径`。 [Antigravity CLI 安装与登录](https://antigravity.google/docs/getting-started?tab=cli)
2. 按「VPS HTTPS 入口」选择安装命令。安装包将代码放在 `/opt/hachimi`，启动 Gateway、执行器 socket 与 Caddy。全新安装在 `setup-agy-sandbox.sh` 成功后默认启用工作台 Worker、附件和两个执行槽。升级保留显式配置，对缺失的附件开关、多槽开关和槽位数补写默认值。已有自定义 Caddy 配置时，按脚本输出合并 `/etc/hachimi/Caddyfile.pending` 后执行 `sudo caddy validate --config /etc/caddy/Caddyfile` 和 `sudo systemctl reload caddy`。自有域名模式用 `curl -fsS https://dot.example.com/health` 核对 `{"status":"ok"}`。
3. 以执行器用户完成一次登录和工作区信任确认。随后运行 systemd 冒烟单元，等待脱敏 JSON。可在主机冷启动后重复执行，确认无需保持 SSH 登录会话。

   ```sh
   sudo -u hachimi-agent env HOME=/var/lib/hachimi/agent \
     sh -c 'cd /var/lib/hachimi/workspace && exec /usr/local/bin/agy'
   sudo systemctl start hachimi-smoke.service
   sudo journalctl -u hachimi-smoke.service -n 25 --no-pager
   ```

   服务通过 `agy acp --sandbox` 启动 ACP v1，会话声明支持时用 `session/set_mode` 选择 `accept-edits`。部署脚本为执行器账号合并 `toolPermission: "proceed-in-sandbox"`。工作区编辑和沙箱内终端操作自动运行，未获许可的沙箱外操作仍走 `session/request_permission`。

   Linux 沙箱在 AppArmor 宿主机由 `agy` 创建 user、mount、PID、network 等命名空间，AppArmor 按 `3.0 / 4.0 / 4.1+` 逐 profile 精细渲染并仅授予受信任路径所需的命名空间权限；在无 AppArmor 的 RHEL/CentOS 宿主机，部署脚本交叉校验 `/sys/module/apparmor/parameters/enabled` 与 `/sys/kernel/security/lsm` 后写入 `/etc/hachimi/isolation-backend.json`（`bwrap-systemd`，运行期严格防静默降级），由 systemd `NoNewPrivs` + 空 Capabilities + `InaccessiblePaths` + `nftables` 配合 `bwrap` 隔离执行器与 Router（外层 Router `bwrap` 仅精确挂载运行时路径、绝不挂载 `/opt` 或 `/usr/local` 整目录，内层 Hook `tool-gate.mjs` 单独运行于 `--unshare-net` 且无 `<home>` 的 `bwrap` 沙箱，支持 `--disable-userns` 的叶子 `bwrap >= 0.8.0` 自动禁用嵌套 userns）。执行器和冒烟单元通过 `/proc` 与只读 `/sys` 保护内核参数，使 Linux 可以为沙箱挂载新的 `/proc`。 [终端沙箱](https://antigravity.google/docs/sandbox?tab=cli) · [Linux procfs 挂载规则](https://github.com/torvalds/linux/blob/master/Documentation/filesystems/proc.rst)

   冒烟用真实终端工具读取工作区随机标记，并尝试读取一个宿主侧可读的 CLI 私有配置目录合成文件。`canary_blocked` 表明这个受保护的文件无法读取。实测 1.5.18 Linux ACP 终端将工作区挂载为只读。网页冒烟通过 ACP 注册只访问 `https://example.com/` 的环回 MCP 工具，核对实际 HTTPS 响应和 ACP 工具完成事件，再验证 `agy` 的 `write_file` 事件及其写入工作区的报告，记录 `workspaceWriteMethod: "write_file"`。`permissionRequests` 统计真实请求。冒烟只允许该固定网址工具的一次性请求，其余请求拒绝或取消。 [上游只读挂载问题](https://github.com/google-antigravity/antigravity-cli/issues/1305)

   直接 ACP 检查完成后，`gateway_workbench` 阶段启动隔离的环回网关，开启附件和两个 Worker 槽位。用 HTTP 上传文本并提交主任务，由 `agy acp --sandbox --agent hachimi-workbench` 执行沙箱命令、经本地 Broker 获取网页标题并写入 `reports/<turnId>/gateway-smoke.md`。网关封存报告，冒烟通过 Bearer 下载并比对磁盘字节。该阶段在临时 SQLite 中准备两版记忆快照并核对 Worker 冻结版本。对话提炼由零工具 ACP 隔离场景单独验收。该阶段执行验证限时 60 秒，临时工作区、SQLite 与钥匙在退出时回收。

   两个阶段通过时退出码为 0，摘要含 `passed: true`、`acpMode: "accept-edits"`、`sandbox: "canary_blocked"`、`workspaceWrite: true`、`webToolCompleted: true`、`reportValidated: true`、`gatewayWorkbenchCompleted: true` 和 `stopReason: "end_turn"`。失败时退出 1，并输出 `stage`、`errorCode` 和固定文本 `detail`。Mac 可用 `HACHIMI_RUN_REAL_SMOKE=1 pnpm smoke:agy --worker-only` 单独复验这两个 Worker 阶段。未设置开关时输出 `skipped: true` 并退出 0。Workbench 阶段将配置写入 `HACHIMI_AGY_HOME` 指定的已登录目录，默认使用当前 `HOME`。

   默认模型遇到容量不足时，可通过冒烟单元的 systemd drop-in 设置 `Environment=HACHIMI_SMOKE_MODEL=gpt-oss-120b-medium` 或其他会话声明支持的模型。两个阶段都确认模型选择，直接 ACP 阶段输出 `modelId`。该配置只作用于该次诊断。
4. 核对权限域。以下命令都应返回 0。另由网关账号确认报告可读。执行器工作区的报告应沿用组读权限，否则网关无法附加文件。

   ```sh
   sudo -u hachimi-agent test ! -r /etc/hachimi/gateway/permission-probe
   sudo -u hachimi-agent test ! -r /var/lib/hachimi/gateway/hachimi.sqlite
   sudo -u hachimi-agent test ! -w /etc/systemd/system/hachimi-agent.service
   sudo -u hachimi-agent test ! -w /etc/hachimi/agent
   sudo -u hachimi-agent test ! -w /run/hachimi-acp/worker.sock
   ```

5. 通过正式网关发起一次公开网页调研，要求将 Markdown 交付到 `reports/acceptance.md` 并在回复附上 `[报告](reports/acceptance.md)`。在浏览器和另一端核对同一结论和可下载附件。若需强制验审批，在执行器侧为访问公开网页配置询问，再开启两轮分别选「允许一次」和「拒绝」，记录动作效果和两端确认卡状态。
6. 运行 `sudo -u hachimi-gw /opt/hachimi/deploy/backup-sqlite.sh`，记录输出路径。脚本对运行中的数据库使用 SQLite `.backup` 并校验快照。把备份复制到隔离实例，用 `HACHIMI_DATABASE` 指向副本，核对会话、最近报告引用和提醒记录。报告正文和 APNs 配置分别由工作区和网关配置目录保存。

## 黄金路径冒烟

在 macOS 上准备已登录的 Antigravity CLI、Node 和 Git。从仓库根目录执行。CLI 会尝试从 PATH、桌面应用管理目录和常用安装目录寻找 `agy`。可用 `HACHIMI_AGY` 指定二进制绝对路径，登录目录不同于 HOME 时设置 `HACHIMI_AGY_HOME`。

```sh
HACHIMI_RUN_REAL_SMOKE=1 pnpm smoke:agy
```

核对退出码 0、`passed: true` 和 `stage: "complete"`，逐项保留脱敏摘要。

| 摘要字段 | 应观察到的结果 |
| --- | --- |
| `proxyDetected`、`proxyConnectivityVerified` | 显示代理来源、协议与地址，或 `"direct"`。凭据不进入摘要。通过实际代理向公开页发起 HTTPS 请求并校验证书。命中 `NO_PROXY` 时标记绕过并验证直连 |
| `modelTierChannelVerified` | Hydrogen 与 Neon 分别完成 `zero_tool` 记忆初筛和提炼。另在同一条协调回合中实际完成只读调用和后续派发，并核对 SQLite 中提交的协调决策 |
| `uppercaseMcpHookVerified` | Workbench 的真实 `PreToolUse` 配置放行大写 MCP 工具，Broker 收到调用。工具使用合成连接器和公开 Example Domain 数据 |
| `adjacentWorktreeVerified` | 在网关数据目录外创建临时 Git 仓库。项目线程用 Git 创建相邻 `smoke-wt`，用 Node 写出版本和随机内容作为凭据。线程的 cwd、分支标签与 Git 元数据一致 |
| `memoryDistillationVerified` | 提交一条长期偏好，观察到 SQLite `memory_items` 新增活跃偏好，并能关联发送的消息 ID |
| 原有字段 | ACP 模式、沙箱哨兵、网页和报告、双槽与多模态、报告版本、冻结记忆版本及 Router 隔离均继续核对 |

`--worker-only` 和 `--router-only` 保留各自的诊断范围。完整命令额外验证代理与黄金路径，后者限时 60 秒，临时仓库、相邻工作树和数据库会清理。使用 `pnpm test:scenarios` 时，macOS 上的完整回归使用 fake-agy、实际钩子、Mac Router 和项目沙箱、本地网络夹具与临时 SQLite。系统代理和账号签收以真实命令结果为准。

## Mac 代理与 VPS 平滑升级

### Mac 系统代理

1. 在 macOS 配置要验证的 HTTP/HTTPS 或 SOCKS 代理。用 `/usr/sbin/scutil --proxy` 确认启用状态和监听地址。用 Finder 打开 `Hachimi.app`，从未安装 `agy` 的测试环境点击「自动安装 agy」，核对代理连接记录、安装完成状态和本机网关重连。
2. 登录 Antigravity 后立即检查 `GET /api/v2/capabilities` 的 `routerModelCoordinationEnabled`。发送一次主对话和公开网页读取任务，核对代理记录中的 Router 与网关出站。OAuth 使用本机实际绑定端口上的 `/mcp-oauth/callback`。Broker 和 OAuth 的环回应保持直连。
3. 运行完整黄金路径，核对代理来源为 `system:`。环境里已有显式代理时会显示 `env:`，此时该次结果对应环境代理。另在网络允许直连的环境关闭代理，复跑并核对 `proxyDetected: "direct"`。

### VPS 存量升级

1. 选一台已有旧版 Workbench 的验收 VPS。使用现有备份脚本留存 SQLite 和保险库成对快照，记录服务状态、SQLite 版本 15、可访问的会话与报告以及显式配置。
2. 在目标版本执行原入口对应的 `deploy/setup-vps.sh`。对照原部署选择域名、`--tailscale` 或 `--tailscale --funnel`，并保留原有桌面选项。升级后再次运行同一命令，核对两次均成功且 `hachimi-gw`、Caddy、执行器 socket 保持可用。若手工从 macOS 打包或 `rsync` 同步代码到 `/opt/hachimi`（未走 `setup-vps.sh`），须执行 `sudo chmod 0755 /opt/hachimi && sudo chmod -R go-w /opt/hachimi && sudo chmod +x /opt/hachimi/deploy/*.sh`，避免组写位（`0775`/`0664`）触发 `router-vps.ts` `rootFile()` 的 `router_deployment_file_invalid` 拒绝签收。
3. 用 `stat` 核对 `/var/lib/hachimi/workbench-home` 为 `root:hachimi-agent 0750`，用 `readlink` 和 `test -e` 检查 `.gemini/config/hooks.json`、`.gemini/config/agents/hachimi-workbench.md`、`.gemini/antigravity-cli` 的目标可达。已有目录在升级时也应补齐。Tailscale 模式在环境文件原先缺省时应回填 `https://<node>.<tailnet>.ts.net/mcp-oauth/callback`。
4. 核对公开 HTTPS `/health`、设备连接、原会话及报告、SQLite `PRAGMA user_version`。运行 `sudo systemctl start hachimi-worker-smoke.service`（在 `hachimi-gw` 同等 systemd 沙箱与独立 `PrivateTmp` 数据库下验证 `vpsRouterIdentity`、`.hachimi-worker` 建目录及 `workbench.sock` 真实 Worker 闭环，零污染生产数据），并按需运行 `hachimi-smoke.service` 与 `hachimi-router-smoke.service` 完成 VPS 隔离验收。Router 诊断需要独占协调端口，使用下述步骤安排签收。通过正式网关提交一次先读后派、创建相邻工作树和保存长期偏好的任务，核对真实任务结果。

## Slice 5 Router 实机签收

Mac 使用已完成 Google 登录的 `agy`，通过 `HACHIMI_AGY` 传入桌面应用使用的可执行文件绝对路径。若登录目录与当前 HOME 不同，同时设置 `HACHIMI_AGY_HOME`。Router 只复制受支持的私有 OAuth 文件 `antigravity-oauth-token`。仅有钥匙串登录而没有该文件的环境会保持关闭。

```sh
HACHIMI_AGY=/absolute/path/to/agy HACHIMI_RUN_REAL_SMOKE=1 pnpm smoke:agy --router-only
```

标准 VPS 默认开启 Router，通过隔离自检和登录后可用。使用工作台的账号入口登录，或在执行器账号登录后从工作台刷新账号状态，使执行器发布最小凭据。安排诊断独占协调端口后运行专用签收单元。

```sh
sudo systemctl start hachimi-router-smoke.service
sudo journalctl -u hachimi-router-smoke.service -n 25 --no-pager
```

Router 冒烟验证协调 MCP 握手与调用、两个合成文件标记未泄露、原生文件和终端工具及继承 MCP 不可用，以及两条合成任务占满真实调度槽位且桌面接管已生效时，目标任务在 2.5 秒内取消、同级任务继续运行、Worker 全局配置保持一致。Mac 的宿主测试额外通过 Seatbelt 执行文件与环回连接正反例。

核对 `passed: true` 与 `routerIsolationVerified: true`。如运维显式锁定了 `HACHIMI_ROUTER_VERIFIED_FINGERPRINT`，用本机成功结果更新该值。默认启动无需配置指纹。恢复正常服务配置后访问 `/api/v2/capabilities`，核对 `routerModelCoordinationEnabled`。

签收绑定主机、平台、二进制、隔离策略和 Router 模型偏好。更换这些输入后重新运行探针。VPS 如配置自定义 `HACHIMI_ROUTER_COORD_PORT`，写入部署共用的 `/etc/hachimi/broker.env` 并应用防火墙，签收端与网关端使用同一端口。重新签收时，先通过配置关闭当前运行的 Router，使诊断可以独占该协调端口。使用模型或思考档位覆盖时，签收环境也应使用与网关相同的值。

## iPhone 真机与 APNs

1. 执行 `pnpm --filter @hachimi/web ios:sync` 和 `pnpm --filter @hachimi/web exec cap open ios`。在 Xcode 26 或更新版选 App target、Apple Developer Team、实际 iPhone 和属于该 Team 的 Bundle ID。确认 Signing & Capabilities 里有 Push Notifications。Bundle ID 如有调整，同时更新 `capacitor.config.ts` 和 APNs topic。 [Capacitor iOS](https://capacitorjs.com/docs/ios) · [Capacitor Push Notifications](https://capacitorjs.com/docs/apis/push-notifications)
2. 从 Apple Developer 下载 APNs `.p8`，用 `sudo install -o root -g hachimi-gw -m 0640 /安全路径/AuthKey.p8 /etc/hachimi/gateway/AuthKey.p8` 安装。使用 `sudoedit /etc/hachimi/gateway/gateway.env` 设置下列字段，执行 `sudo systemctl restart hachimi-gw`。

   ```ini
   HACHIMI_APNS_KEY_ID=你的KeyID
   HACHIMI_APNS_TEAM_ID=你的TeamID
   HACHIMI_APNS_KEY_PATH=/etc/hachimi/gateway/AuthKey.p8
   HACHIMI_APNS_TOPIC=与你的BundleID一致
   HACHIMI_APNS_ENV=sandbox
   ```

   Xcode Debug 真机签名使用 `sandbox`，TestFlight 使用 `production`。换环境后重新安装对应签名的 App 并连接注册。
3. 真机打开 App，在「连接设置」填可信 HTTPS 网关和 Bearer，授权通知。保持 Mac 前台，在 iPhone 锁屏期间触发提醒及审批，分别记录 APNs 接受、锁屏展示和点击冷启动直达会话。APNs 接受可在网关 SQLite 的 `delivery_outbox` 中核对 `status='delivered'` 与 `outcome.result='sent'`，锁屏与点击以真机观察为准。
4. 再验热启动点击、前后台切换、飞行模式恢复、蜂窝与 Wi-Fi 切换。应立即换票重连并刷新当前会话。用中文输入法验证候选词确认、键盘展开时输入框贴合、收起后布局恢复。

## Mac Tauri

准备 Rust/Cargo 和 macOS 构建工具，执行 `pnpm --filter @hachimi/desktop dev`。开发窗口加载 `127.0.0.1:4173`。生产包用 `pnpm --filter @hachimi/desktop build`，共享 Web 产物随 `.app` 打包。核对初始窗口 `1280×800`、最小 `420×640`、连接恢复、会话更新和附件下载。 [Tauri 构建配置](https://v2.tauri.app/reference/config/)

## 可选云电脑

1. 在所选 VPS 安装命令末尾追加 `--desktop`。在 Ubuntu 可先安装系统级 Google Chrome。启动 `sudo systemctl enable --now hachimi-desktop.service`，确认 Chrome、openbox、TigerVNC 都在 `hachimi-desk` 域，端口 `5901` 和 `9222` 只绑定环回。nftables 将 VNC 限给网关、CDP 限给桌面用户。确认以 `hachimi-agent` 身份连接两个端口均失败，且无法使用 Xauthority。
2. 在网关环境文件设置 `HACHIMI_DESKTOP_ENABLED=true`，重启网关。连接设置完成后顶栏出现「云电脑」。发布前确认默认关闭时入口隐藏。
3. 使用独立浏览器配置或两台设备。A 选择「接管操作」，B 的同操作收到 HTTP 409，B 选择「只读围观」仍可看到 A 操作后的画面。云桌面提供固定的 RFB 3.8 + None 协商，网关在服务端拒绝只读连接的输入类消息。
4. 断开 A 后，立即验证 B 仍收到 409。A 可重连后主动交还，或等待 60 秒保护期回收。显式「交还控制」应立即关闭原控制连接。Agent 工作期间拒绝设备接管，设备租约期间 Agent 排队。在 iPhone 上另验触控、网络切换、页面重开和交还。
5. CDP 端口留在桌面域内。部署包当前没有启用 Chrome MCP，网页调研仍走 agy 自身的网页工具。

## 四层真机验收矩阵

| 层级 | 命令 | 消耗配额 | 覆盖内容 |
| --- | --- | --- | --- |
| L1 真实 VPS 基础设施与云电脑冒烟 | `sudo pnpm smoke:vps`（在目标 VPS 的 `/opt/hachimi` 执行） | 0 | 4 项 systemd 服务、5 个 `/run/hachimi-acp/*.sock`、AppArmor 强制模式、nftables Router 防火墙、临时网关 Vault CRUD、两个 Worker scope 并发导航、同一 `/ws/vnc` 连接切窗与按键回读、接管时后台操作受阻、生产 daemon 事务填充与六格 OTP 提交摘要 |
| L2 双模真机前端黄金 E2E | `HACHIMI_REAL_VPS_URL=<URL> HACHIMI_REAL_PAIRING=<CODE> pnpm smoke:e2e`（VPS 远程模式）或 `HACHIMI_REAL_LOCAL=1 pnpm smoke:e2e`（Mac 本地模式） | 3–4 轮真实 LLM | 一次性配对、真实 `agy` 中文流式回复、后台记忆提炼与「忘掉」、真实 Git 仓库 `node` 执行 + 相邻 `git worktree` 零多余审批弹窗、>3 MB PNG 自动压缩上传与灯箱、Heartbeat 开关及 iPhone `390×844` 零溢出布局 |
| L3 Mac 原生 Tauri 壳与 WKWebView 联调 | `pnpm test:desktop-shell`（macOS） | 0 | 真实 `WKWebView` + `tauri/custom-protocol` 启动生产打包网关、`/api/v2/capabilities`、点文件下载落盘重名处理、macOS Keychain 读写恢复及退出零孤儿进程 |
| L4 提交前确定性基座 | `pnpm verify` | 0 | 类型、ESLint、Rust clippy、macOS `swiftc -parse`、零 `--agent` 护栏、依赖边界、单测、真实 headless `@playwright/mcp` 表单/OTP 场景、公开源契约及浏览器双视口回归 |

默认执行不带环境变量的 `pnpm smoke:e2e` 会安全跳过（退出码 0、消耗 0 配额）。VPS 远程模式可追加 `HACHIMI_REAL_REPO_DIR=<授权项目目录>` 与 `HACHIMI_REAL_EXPECTED_GREETING=<预期输出>` 一并验证真实 `project.sock` 隔离执行；Mac 本地模式会自动拉起 `apps/desktop/dist/gateway` 与本机已登录 `agy`，运行前需执行 `pnpm build:web && pnpm build:desktop-gateway`。
