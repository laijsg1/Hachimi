# Hachimi 实操验收

准备 Node 24 和 pnpm 10.33.2，在仓库根目录执行 `pnpm install --frozen-lockfile`。验证记录可使用域名占位符、任务 ID、时间和脱敏后的状态。Bearer、APNs 私钥、APNs Token 和 WS 票据留在各自的配置或运行时。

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

1. 准备启用 AppArmor 的 Linux 裸机和系统级 Node、pnpm。执行器配置已在 Ubuntu 26.04 LTS 和 `agy 1.5.18` 实测。建议预留 4 GB Swap。按官方指引将可信的系统级 `agy` 放在 `/usr/local/bin/agy`。使用自定义二进制时，在 `/etc/hachimi/agent.env` 指定绝对路径，并在 `/etc/apparmor.d/local/hachimi-agy` 追加 `@{HACHIMI_AGY} += /该二进制的真实路径`。 [Antigravity CLI 安装与登录](https://antigravity.google/docs/getting-started?tab=cli)
2. 按「VPS HTTPS 入口」选择安装命令。安装包将代码放在 `/opt/hachimi`，启动 Gateway、执行器 socket 与 Caddy。已有自定义 Caddy 配置时，按脚本输出合并 `/etc/hachimi/Caddyfile.pending` 后执行 `sudo caddy validate --config /etc/caddy/Caddyfile` 和 `sudo systemctl reload caddy`。自有域名模式用 `curl -fsS https://dot.example.com/health` 核对 `{"status":"ok"}`。
3. 以执行器用户完成一次登录和工作区信任确认。随后运行 systemd 冒烟单元，等待脱敏 JSON。可在主机冷启动后重复执行，确认无需保持 SSH 登录会话。

   ```sh
   sudo -u hachimi-agent env HOME=/var/lib/hachimi/agent \
     sh -c 'cd /var/lib/hachimi/workspace && exec /usr/local/bin/agy'
   sudo systemctl start hachimi-smoke.service
   sudo journalctl -u hachimi-smoke.service -n 25 --no-pager
   ```

   服务通过 `agy acp --sandbox` 启动 ACP v1，会话声明支持时用 `session/set_mode` 选择 `accept-edits`。部署脚本为执行器账号合并 `toolPermission: "proceed-in-sandbox"`。工作区编辑和沙箱内终端操作自动运行，未获许可的沙箱外操作仍走 `session/request_permission`。

   Linux 沙箱由 `agy` 创建 user、mount、PID、network 等命名空间。AppArmor 仅为受信任的 `agy` 可执行文件授予所需的命名空间权限，启动的工具进程受附加权限限制。执行器和冒烟单元通过 AppArmor 保护 `/proc` 内核参数，通过 systemd 将 `/sys` 挂载为只读。这样 Linux 可以为沙箱挂载新的 `/proc`。保留 Ubuntu 的全局 AppArmor 用户命名空间限制。 [终端沙箱](https://antigravity.google/docs/sandbox?tab=cli) · [Linux procfs 挂载规则](https://github.com/torvalds/linux/blob/master/Documentation/filesystems/proc.rst)

   冒烟用真实终端工具读取工作区随机标记，并尝试读取一个宿主侧可读的 CLI 私有配置目录合成文件。`canary_blocked` 表明这个受保护的文件无法读取。实测 1.5.18 Linux ACP 终端将工作区挂载为只读。网页冒烟通过 ACP 注册只访问 `https://example.com/` 的 MCP 工具，核对实际 HTTPS 响应和 ACP 工具完成事件，再验证 `agy` 的 `write_file` 事件及其写入工作区的报告，记录 `workspaceWriteMethod: "write_file"`。`permissionRequests` 统计真实请求。冒烟只允许该固定网址工具的一次性请求，其余请求拒绝或取消。 [上游只读挂载问题](https://github.com/google-antigravity/antigravity-cli/issues/1305)

   通过时退出码为 0，摘要含 `passed: true`、`acpMode: "accept-edits"`、`sandbox: "canary_blocked"`、`workspaceWrite: true`、`webToolCompleted: true`、`reportValidated: true` 和 `stopReason: "end_turn"`。失败时退出 1，并输出 `stage`、`errorCode` 和固定文本 `detail`。Mac 上可登录 CLI 后运行 `pnpm smoke:agy`，并在专用执行器账号中配置相同的工具权限。

   默认模型遇到容量不足时，可通过冒烟单元的 systemd drop-in 设置 `Environment=HACHIMI_SMOKE_MODEL=gpt-oss-120b-medium` 或其他会话声明支持的模型。冒烟通过 `session/set_config_option` 确认选择并输出 `modelId`。该配置只作用于该次诊断会话。
4. 核对权限域。以下命令都应返回 0。另由网关账号确认报告可读。执行器工作区的报告应沿用组读权限，否则网关无法附加文件。

   ```sh
   sudo -u hachimi-agent test ! -r /etc/hachimi/gateway/permission-probe
   sudo -u hachimi-agent test ! -r /var/lib/hachimi/gateway/hachimi.sqlite
   sudo -u hachimi-agent test ! -w /etc/systemd/system/hachimi-agent.service
   sudo -u hachimi-agent test ! -w /etc/hachimi/agent
   sudo -u hachimi-agent test ! -w /run/hachimi-acp/worker.sock
   ```

5. 通过正式网关发起一次公开网页调研，要求将 Markdown 交付到 `reports/acceptance.md` 并在回复附上 `[报告](reports/acceptance.md)`。在浏览器和另一端核对同一结论和可下载附件。若需强制验审批，在执行器侧为一个无害、只读动作配置询问，再开启两轮分别选「允许一次」和「拒绝」，记录动作效果和两端确认卡状态。
6. 运行 `sudo -u hachimi-gw /opt/hachimi/deploy/backup-sqlite.sh`，记录输出路径。脚本对运行中的数据库使用 SQLite `.backup` 并校验快照。把备份复制到隔离实例，用 `HACHIMI_DATABASE` 指向副本，核对会话、最近报告引用和提醒记录。报告正文和 APNs 配置分别由工作区和网关配置目录保存。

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
