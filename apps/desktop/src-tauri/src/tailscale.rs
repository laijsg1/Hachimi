use crate::agy_install::app_tools;
use crate::command_output::{run, CommandOutput};
use crate::i18n::{Locale, LocaleState};
use crate::local_gateway::{private_dir, terminate, LocalGatewayInfo, LocalGatewayState};
use crate::network::executable;
use crate::tailscale_install::install;
use crate::tailscale_status::{auth_url, backend_state, https_in_use, serve_origin};
use serde::Serialize;
use std::fs::{self, DirBuilder};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    NotInstalled,
    NeedsLogin,
    Configuring,
    Ready,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleStatus {
    status: Phase,
    auth_url: Option<String>,
    pub https_origin: Option<String>,
    message: Option<String>,
}

impl TailscaleStatus {
    fn new(status: Phase, message: &str) -> Self {
        Self { status, auth_url: None, https_origin: None, message: Some(message.into()) }
    }

    fn error(message: &str) -> Self {
        Self::new(Phase::Error, message)
    }

    fn ready(origin: String) -> Self {
        Self { status: Phase::Ready, auth_url: None, https_origin: Some(origin), message: None }
    }

    fn login(url: Option<String>, locale: Locale) -> Self {
        Self {
            auth_url: url,
            ..Self::new(
                Phase::NeedsLogin,
                locale.pick("请在浏览器完成 Tailscale 授权", "Please complete Tailscale authorization in your browser"),
            )
        }
    }

    fn configuring(locale: Locale) -> Self {
        Self::new(
            Phase::Configuring,
            locale.pick("正在配置 Tailscale", "Configuring Tailscale"),
        )
    }
}

#[derive(Clone, PartialEq, Eq)]
struct Cli {
    binary: PathBuf,
    socket: Option<PathBuf>,
}

impl Cli {
    fn run(&self, args: &[&str], seconds: u64) -> Option<CommandOutput> {
        let mut command = Command::new(&self.binary);
        if let Some(socket) = &self.socket {
            command.arg("--socket").arg(socket);
        }
        run(command.args(args).stdin(Stdio::null()), Duration::from_secs(seconds))
    }

    fn status(&self) -> Option<Vec<u8>> {
        self.run(&["status", "--json"], 2).map(|output| output.stdout)
            .filter(|output| backend_state(output).is_some())
    }

    fn serve(&self) -> Option<Vec<u8>> {
        self.run(&["serve", "status", "--json"], 2)
            .filter(|result| result.status.success()).map(|result| result.stdout)
    }
}

fn system_clis() -> impl Iterator<Item = Cli> {
    [
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
    ].into_iter().map(PathBuf::from).filter(|path| executable(path)).map(|binary| Cli { binary, socket: None })
}

struct Daemon {
    child: Child,
    directory: PathBuf,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = terminate(&mut self.child);
        let _ = fs::remove_dir_all(&self.directory);
    }
}

fn start_daemon(root: &Path, locale: Locale) -> Result<Daemon, String> {
    let state = root.join("state");
    private_dir(&state).map_err(|_| locale.pick("无法创建 Tailscale 状态目录", "Failed to create Tailscale state directory"))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| locale.pick("无法创建 Tailscale 套接字", "Failed to create Tailscale socket"))?
        .as_nanos();
    let directory = Path::new("/tmp").join(format!("hch-ts-{}-{stamp}", std::process::id()));
    DirBuilder::new()
        .mode(0o700)
        .create(&directory)
        .map_err(|_| locale.pick("无法创建 Tailscale 套接字目录", "Failed to create Tailscale socket directory"))?;
    let child = Command::new(root.join("tailscaled"))
        .arg("--tun=userspace-networking").arg("--statedir").arg(&state)
        .arg("--socket").arg(directory.join("t.sock"))
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0).spawn();
    match child {
        Ok(child) => Ok(Daemon { child, directory }),
        Err(_) => {
            let _ = fs::remove_dir(&directory);
            Err(locale.pick("无法启动应用内 Tailscale 服务", "Failed to start built-in Tailscale service").into())
        }
    }
}

fn managed_available(root: &Path) -> bool {
    executable(&root.join("tailscale")) && executable(&root.join("tailscaled"))
}

type Selection = (Cli, Vec<u8>);

#[derive(Default)]
struct Session {
    daemon: Option<Daemon>,
    served: Option<(Cli, u16)>,
    selected: Option<Cli>,
    auth_url: Option<String>,
    requested: bool,
    login_attempted: bool,
}

impl Session {
    fn select(&mut self, root: &Path, locale: Locale) -> Option<Selection> {
        if let Some(cli) = &self.selected {
            if let Some(status) = cli.status() {
                if cli.socket.is_some() || backend_state(&status).as_deref() == Some("Running") || !self.requested || !managed_available(root) {
                    return Some((cli.clone(), status));
                }
            }
        }
        let mut system = None;
        for cli in system_clis() {
            let Some(status) = cli.status() else { continue };
            if backend_state(&status).as_deref() == Some("Running") {
                self.daemon = None;
                return Some((cli, status));
            }
            if system.is_none() {
                system = Some((cli, status));
            }
        }
        if !self.requested || !managed_available(root) {
            return system;
        }
        if self.daemon.as_mut().is_some_and(|daemon| !matches!(daemon.child.try_wait(), Ok(None))) {
            self.daemon = None;
        }
        if self.daemon.is_none() {
            self.daemon = start_daemon(root, locale).ok();
        }
        let daemon = self.daemon.as_ref()?;
        let cli = Cli { binary: root.join("tailscale"), socket: Some(daemon.directory.join("t.sock")) };
        for _ in 0..10 {
            if let Some(status) = cli.status() {
                return Some((cli, status));
            }
            thread::sleep(Duration::from_millis(100));
        }
        system
    }

    fn remove_serve(&mut self) {
        let Some((cli, port)) = self.served.take() else { return };
        if let (Some(status), Some(config)) = (cli.status(), cli.serve()) {
            if serve_origin(&config, &status, port).is_some() {
                let _ = cli.run(&["serve", "--bg", "--set-path=/", "off"], 3);
            }
        }
    }

    fn refresh(&mut self, root: &Path, port: u16, interactive: bool, locale: Locale) -> TailscaleStatus {
        if self.served.as_ref().is_some_and(|(_, previous)| *previous != port) {
            self.remove_serve();
        }
        let Some((cli, status)) = self.select(root, locale) else {
            if system_clis().next().is_some() {
                return if self.requested {
                    TailscaleStatus::login(None, locale)
                } else {
                    TailscaleStatus::new(
                        Phase::Configuring,
                        locale.pick("Tailscale 已安装", "Tailscale is installed"),
                    )
                };
            }
            if managed_available(root) {
                return if self.requested {
                    TailscaleStatus::error(locale.pick("无法连接应用内 Tailscale 服务", "Failed to connect to built-in Tailscale service"))
                } else {
                    TailscaleStatus::new(
                        Phase::Configuring,
                        locale.pick("Tailscale 已安装，可启用远程连接", "Tailscale is installed and ready to enable remote access"),
                    )
                };
            }
            return TailscaleStatus::new(
                Phase::NotInstalled,
                locale.pick("可安装并启用 Tailscale", "Tailscale can be installed and enabled"),
            );
        };
        self.selected = Some(cli.clone());
        if backend_state(&status).as_deref() != Some("Running") {
            let link = auth_url(&status).or_else(|| self.auth_url.clone());
            if !self.requested || (!interactive && (self.login_attempted || link.is_some() || backend_state(&status).as_deref() == Some("NeedsMachineAuth"))) {
                return TailscaleStatus::login(link, locale);
            }
            self.login_attempted = true;
            let up = cli.run(&["up", "--timeout=3s"], 5);
            let link = up.as_ref().and_then(|result| auth_url(&result.stdout).or_else(|| auth_url(&result.stderr))).or(link);
            self.auth_url = link.clone();
            if cli.status().is_some_and(|status| backend_state(&status).as_deref() == Some("Running")) {
                return self.refresh(root, port, false, locale);
            }
            return if link.is_some() || up.is_some_and(|result| result.status.success()) {
                TailscaleStatus::login(link, locale)
            } else {
                TailscaleStatus::new(
                    Phase::NeedsLogin,
                    locale.pick("请在 Tailscale 中完成登录或系统授权", "Please sign in or grant system permission in Tailscale"),
                )
            };
        }
        self.login_attempted = false;
        let Some(config) = cli.serve() else {
            return TailscaleStatus::error(locale.pick("无法读取 Tailscale Serve 配置", "Failed to read Tailscale Serve configuration"));
        };
        if let Some(origin) = serve_origin(&config, &status, port) {
            self.auth_url = None;
            return TailscaleStatus::ready(origin);
        }
        if !self.requested {
            return TailscaleStatus::new(
                Phase::Configuring,
                locale.pick("Tailscale 已安装，可启用 HTTPS 连接", "Tailscale is installed and ready to enable HTTPS"),
            );
        }
        if https_in_use(&config) {
            return TailscaleStatus::error(locale.pick("Tailscale HTTPS 端口已被其他服务使用", "Tailscale HTTPS port is already in use by another service"));
        }
        let proxy = format!("http://127.0.0.1:{port}");
        let output = cli.run(&["serve", "--bg", &proxy], 8);
        if let Some(config) = cli.serve() {
            if let Some(origin) = serve_origin(&config, &status, port) {
                self.served = Some((cli, port));
                self.auth_url = None;
                return TailscaleStatus::ready(origin);
            }
        }
        if let Some(url) = output.and_then(|result| auth_url(&result.stdout).or_else(|| auth_url(&result.stderr))) {
            self.auth_url = Some(url.clone());
            return TailscaleStatus::login(Some(url), locale);
        }
        TailscaleStatus::error(locale.pick("无法启用 Tailscale HTTPS 服务", "Failed to enable Tailscale HTTPS service"))
    }
}

#[derive(Default)]
pub struct TailscaleState {
    session: Mutex<Session>,
    installing: AtomicBool,
    exiting: AtomicBool,
}

impl TailscaleState {
    pub fn status(&self, home: &Path, port: u16, locale: Locale) -> TailscaleStatus {
        if self.installing.load(Ordering::Acquire) {
            return TailscaleStatus::configuring(locale);
        }
        let Ok(mut session) = self.session.try_lock() else {
            return TailscaleStatus::configuring(locale);
        };
        let root = app_tools(home).join("tailscale");
        session.requested |= root.join("enabled").is_file();
        session.refresh(&root, port, false, locale)
    }

    fn setup(&self, home: &Path, port: u16, locale: Locale) -> TailscaleStatus {
        let root = app_tools(home).join("tailscale");
        if self.installing.swap(true, Ordering::AcqRel) {
            return TailscaleStatus::configuring(locale);
        }
        let installed = if system_clis().next().is_none() && !managed_available(&root) {
            install(&root, locale)
        } else {
            Ok(())
        };
        self.installing.store(false, Ordering::Release);
        if let Err(error) = installed {
            return TailscaleStatus::error(&error);
        }
        let Ok(mut session) = self.session.lock() else {
            return TailscaleStatus::error(locale.pick("Tailscale 状态不可用", "Tailscale state is unavailable"));
        };
        if self.exiting.load(Ordering::Acquire) {
            return TailscaleStatus::error(locale.pick("Hachimi 正在退出", "Hachimi is exiting"));
        }
        session.requested = true;
        if private_dir(&root).and_then(|_| fs::write(root.join("enabled"), [])).is_err() {
            return TailscaleStatus::error(locale.pick("无法保存 Tailscale 设置", "Failed to save Tailscale settings"));
        }
        let status = session.refresh(&root, port, true, locale);
        if status.status == Phase::NeedsLogin && status.auth_url.is_none() && session.selected.is_none() {
            let _ = Command::new("/usr/bin/open").args(["-a", "Tailscale"]).status();
        }
        status
    }

    pub fn stop(&self) {
        if let Ok(mut session) = self.session.lock() {
            session.remove_serve();
            session.daemon = None;
            session.selected = None;
            session.auth_url = None;
            session.login_attempted = false;
        }
    }

    pub fn shutdown(&self) {
        self.exiting.store(true, Ordering::Release);
        self.stop();
    }
}

#[tauri::command]
pub async fn setup_tailscale(
    app: AppHandle,
    locale_state: tauri::State<'_, LocaleState>,
) -> Result<LocalGatewayInfo, String> {
    let locale = locale_state.current();
    tauri::async_runtime::spawn_blocking(move || {
        let home = app
            .path()
            .home_dir()
            .map_err(|_| locale.pick("无法定位用户目录", "Unable to locate home directory"))?;
        let gateway = app.state::<LocalGatewayState>();
        let mut info = gateway
            .current(locale)?
            .ok_or(locale.pick("请先启动本地网关", "Please start the local gateway first"))?;
        let state = app.state::<TailscaleState>();
        let status = state.setup(&home, info.port, locale);
        if gateway.current(locale)?.as_ref().map(|current| current.port) != Some(info.port) {
            state.stop();
            return Err(locale.pick("本地网关已切换，请重试", "Local gateway changed, please try again").into());
        }
        info.set_tailscale(status);
        Ok(info)
    })
    .await
    .map_err(|_| String::from(locale.pick("Tailscale 配置任务失败", "Tailscale setup task failed")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_localized_status_messages() {
        let zh_login = TailscaleStatus::login(Some("https://login.tailscale.com/a/1".into()), Locale::ZhCn);
        assert_eq!(zh_login.status, Phase::NeedsLogin);
        assert_eq!(zh_login.message.as_deref(), Some("请在浏览器完成 Tailscale 授权"));

        let en_login = TailscaleStatus::login(Some("https://login.tailscale.com/a/1".into()), Locale::En);
        assert_eq!(en_login.status, Phase::NeedsLogin);
        assert_eq!(en_login.message.as_deref(), Some("Please complete Tailscale authorization in your browser"));

        assert_eq!(TailscaleStatus::configuring(Locale::ZhCn).message.as_deref(), Some("正在配置 Tailscale"));
        assert_eq!(TailscaleStatus::configuring(Locale::En).message.as_deref(), Some("Configuring Tailscale"));
    }
}
