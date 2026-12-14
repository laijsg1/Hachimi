use crate::agy_install::find_agy;
use crate::command_output::{capture_stderr, format_startup_error};
use crate::i18n::{Locale, LocaleState};
use crate::keychain::{ensure_vault_keys, gateway_token};
use crate::network::{detect_lan_ipv4, executable, find_tool, nvm_nodes};
use crate::tailscale::{TailscaleState, TailscaleStatus};
use serde::{Deserialize, Serialize};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs::{self, DirBuilder};
use std::io::{self, BufRead, BufReader, Read};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

const SIGTERM: i32 = 15;
const DEFAULT_COMPOSIO_BROKER_URL: &str = "https://composio.hachimi-agent.com";
const DEFAULT_STT_BROKER_URL: &str = "https://stt.hachimi-agent.com";
const DEFAULT_PUSH_RELAY_URL: &str = "https://push.hachimi-agent.com";
const HOST_SETTINGS: &[&str] = &[
    "HACHIMI_PROJECT_EXECUTION_VERIFIED",
    "HACHIMI_PROJECT_ROOTS",
    "HACHIMI_PROJECT_RUNTIME",
    "HACHIMI_ROUTER_VERIFIED",
    "HACHIMI_ROUTER_VERIFIED_FINGERPRINT",
    "HACHIMI_ROUTER_MODEL_COORDINATION",
    "HACHIMI_ROUTER_MODEL",
    "HACHIMI_ROUTER_THOUGHT_LEVEL",
    "HACHIMI_ROUTER_COORD_PORT",
    "HACHIMI_ISOLATED",
    "HACHIMI_COMPOSIO_BROKER_URL",
    "HACHIMI_COMPOSIO_BROKER_REGISTRATION_TOKEN",
    "HACHIMI_STT_BROKER_URL",
    "HACHIMI_STT_BROKER_REGISTRATION_TOKEN",
    "HACHIMI_PUSH_RELAY_URL",
    "HACHIMI_PUSH_RELAY_REGISTRATION_TOKEN",
    "HACHIMI_APNS_KEY_ID",
    "HACHIMI_APNS_TEAM_ID",
    "HACHIMI_APNS_KEY_PATH",
    "HACHIMI_APNS_TOPIC",
    "HACHIMI_APNS_ENV",
    "HACHIMI_OAUTH_REDIRECT_URI",
    "HACHIMI_DESKTOP_ENABLED",
    "HACHIMI_DESKTOP_MCP_URL",
    "HACHIMI_WORKBENCH_DESKTOP_VERIFIED",
    "HACHIMI_WORKBENCH_DESKTOP_EXECUTOR_SOCKET",
    "HACHIMI_HEARTBEAT_ENABLED",
    "HACHIMI_HEARTBEAT_TIME_ZONE",
];

fn is_allowed_host_env(key: &str) -> bool {
    HOST_SETTINGS.contains(&key)
}

fn resolve_default_composio_broker_url(
    explicit: Option<String>,
    isolated: Option<String>,
    compiled: Option<&'static str>,
) -> Option<&'static str> {
    if explicit.is_some() || isolated.as_deref() == Some("1") {
        return None;
    }
    Some(compiled.filter(|value| !value.trim().is_empty()).unwrap_or(DEFAULT_COMPOSIO_BROKER_URL))
}

fn resolve_default_stt_broker_url(
    explicit: Option<String>,
    isolated: Option<String>,
    compiled: Option<&'static str>,
) -> Option<&'static str> {
    if explicit.is_some() || isolated.as_deref() == Some("1") {
        return None;
    }
    Some(compiled.filter(|value| !value.trim().is_empty()).unwrap_or(DEFAULT_STT_BROKER_URL))
}

fn resolve_default_push_relay_url(
    explicit: Option<String>,
    isolated: Option<String>,
    compiled: Option<&'static str>,
) -> Option<&'static str> {
    if explicit.is_some() || isolated.as_deref() == Some("1") {
        return None;
    }
    Some(compiled.filter(|value| !value.trim().is_empty()).unwrap_or(DEFAULT_PUSH_RELAY_URL))
}
const SIGKILL: i32 = 9;
const EPERM: i32 = 1;
const ESRCH: i32 = 3;
const PROXY_KEYS: [&str; 8] = [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
];

fn explicit_proxy_environment(get: impl Fn(&str) -> Option<String>) -> Vec<(&'static str, String)> {
    if get("HACHIMI_ISOLATED").as_deref() == Some("1") {
        return Vec::new();
    }
    PROXY_KEYS
        .into_iter()
        .filter_map(|key| {
            get(key)
                .filter(|value| !value.trim().is_empty())
                .map(|value| (key, value))
        })
        .collect()
}

fn apply_explicit_proxy_env(command: &mut Command) {
    for key in PROXY_KEYS {
        command.env_remove(key);
    }
    for (key, value) in explicit_proxy_environment(|key| env::var(key).ok()) {
        command.env(key, value);
    }
}

fn extract_iana_from_zoneinfo_path(path: &Path) -> Option<String> {
    let text = path.to_str()?;
    let (_, iana) = text.rsplit_once("/zoneinfo/")?;
    let trimmed = iana.trim_matches('/');
    if trimmed.is_empty() || trimmed.starts_with(['+', '-']) || !trimmed.is_ascii() {
        return None;
    }
    Some(trimmed.to_string())
}

fn detect_system_iana_timezone() -> Option<String> {
    if let Ok(target) = fs::read_link("/etc/localtime") {
        if let Some(iana) = extract_iana_from_zoneinfo_path(&target) {
            return Some(iana);
        }
    }
    if let Ok(canonical) = fs::canonicalize("/etc/localtime") {
        if let Some(iana) = extract_iana_from_zoneinfo_path(&canonical) {
            return Some(iana);
        }
    }
    None
}

fn is_iana_tz_env(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with([':', '+', '-'])
        && (trimmed == "UTC" || trimmed.contains('/'))
}

fn resolve_heartbeat_time_zone(
    explicit: Option<String>,
    tz_env: Option<String>,
    system_iana: Option<String>,
) -> Option<String> {
    explicit
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            tz_env
                .map(|value| value.trim().to_string())
                .filter(|value| is_iana_tz_env(value))
        })
        .or(system_iana)
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalGatewayInfo {
    origin: String,
    bearer_token: String,
    pub port: u16,
    allow_lan: bool,
    agy_path: Option<String>,
    lan_origin: Option<String>,
    tailscale_origin: Option<String>,
    tailscale: Option<TailscaleStatus>,
    workspace_dir: String,
}

impl LocalGatewayInfo {
    pub fn set_tailscale(&mut self, status: TailscaleStatus) {
        self.tailscale_origin = status.https_origin.clone();
        self.tailscale = Some(status);
    }
}

struct ManagedGateway {
    child: Child,
    _stdin: Option<ChildStdin>,
    info: LocalGatewayInfo,
}

#[derive(Clone, Default)]
pub struct LocalGatewayState {
    gateway: Arc<Mutex<Option<ManagedGateway>>>,
    exiting: Arc<AtomicBool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ready {
    host: String,
    port: u16,
}

extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
}

fn signal_group(child: &Child, signal: i32) -> io::Result<()> {
    let pid = i32::try_from(child.id()).map_err(io::Error::other)?;
    if unsafe { kill(-pid, signal) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if matches!(error.raw_os_error(), Some(ESRCH | EPERM)) { Ok(()) } else { Err(error) }
}

pub(crate) fn terminate(child: &mut Child) -> io::Result<()> {
    if child.try_wait()?.is_some() {
        let _ = signal_group(child, SIGKILL);
        return Ok(());
    }
    let _ = signal_group(child, SIGTERM);
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline && child.try_wait()?.is_none() {
        thread::sleep(Duration::from_millis(25));
    }
    if child.try_wait()?.is_none() {
        let _ = signal_group(child, SIGKILL);
        let _ = child.kill();
    }
    let _ = child.wait();
    Ok(())
}

fn stop(gateway: &mut Option<ManagedGateway>, locale: Locale) -> Result<(), String> {
    if let Some(current) = gateway {
        terminate(&mut current.child).map_err(|_| locale.pick("无法停止本地网关", "Failed to stop local gateway"))?;
        *gateway = None;
    }
    Ok(())
}

fn status(gateway: &mut Option<ManagedGateway>, locale: Locale) -> Result<Option<LocalGatewayInfo>, String> {
    if let Some(current) = gateway {
        if current
            .child
            .try_wait()
            .map_err(|_| locale.pick("无法检查本地网关状态", "Failed to check local gateway status"))?
            .is_none()
        {
            return Ok(Some(current.info.clone()));
        }
        signal_group(&current.child, SIGKILL)
            .map_err(|_| locale.pick("无法清理本地网关进程", "Failed to clean up local gateway process"))?;
        *gateway = None;
    }
    Ok(None)
}

pub fn private_dir(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)?;
    if !fs::symlink_metadata(path)?.is_dir() {
        return Err(io::Error::other("invalid private directory"));
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
}

#[cfg(debug_assertions)]
fn dev_manifest_dir() -> Option<&'static Path> {
    Some(Path::new(env!("CARGO_MANIFEST_DIR")))
}

#[cfg(not(debug_assertions))]
fn dev_manifest_dir() -> Option<&'static Path> {
    None
}

fn gateway_entry(app: &AppHandle) -> Option<PathBuf> {
    let cwd = env::current_dir().ok();
    let source = dev_manifest_dir();
    env::var_os("HACHIMI_GATEWAY_ENTRY").map(PathBuf::from).into_iter()
        .chain(app.path().resource_dir().ok().map(|dir| dir.join("gateway/apps/server/src/http/main.mjs")))
        .chain(cwd.as_deref().into_iter().flat_map(Path::ancestors).chain(source.into_iter().flat_map(Path::ancestors))
            .map(|dir| dir.join("apps/server/src/http/main.ts")))
        .find_map(|path| path.canonicalize().ok().filter(|file| file.is_file()))
}

fn read_ready_line(mut reader: impl BufRead) -> Option<Ready> {
    let mut line = Vec::new();
    reader.by_ref().take(1024).read_until(b'\n', &mut line).ok()?;
    if !line.ends_with(b"\n") {
        return None;
    }
    serde_json::from_slice(&line).ok()
}

fn ready_port(ready: Option<Ready>, host: &str, locale: Locale) -> Result<u16, &'static str> {
    ready.filter(|ready| ready.port != 0 && ready.host == host)
        .map(|ready| ready.port)
        .ok_or(locale.pick("本地网关启动状态无效", "Invalid local gateway startup status"))
}

fn readiness(child: &mut Child, host: &str, locale: Locale) -> Result<u16, &'static str> {
    let stdout = child
        .stdout
        .take()
        .ok_or(locale.pick("本地网关未提供启动状态", "Local gateway did not report startup status"))?;
    let (send, receive) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let ready = read_ready_line(&mut reader);
        let _ = send.send(ready);
        let _ = io::copy(&mut reader, &mut io::sink());
    });
    ready_port(
        receive
            .recv_timeout(Duration::from_secs(15))
            .map_err(|_| locale.pick("等待本地网关启动超时", "Timed out waiting for local gateway to start"))?,
        host,
        locale,
    )
}

fn update_endpoints(info: &mut LocalGatewayInfo) {
    let port = info.port;
    info.lan_origin = info.allow_lan.then(detect_lan_ipv4).flatten().map(|ip| format!("http://{ip}:{port}"));
}

fn bundled_node_candidate(exe: &Path) -> Option<PathBuf> {
    Some(exe.parent()?.parent()?.join("Helpers/node"))
}

fn executable_candidate(path: PathBuf) -> Option<PathBuf> {
    path.canonicalize().ok().filter(|resolved| executable(resolved))
}

fn resolve_node_binary(
    explicit_node: Option<PathBuf>,
    current_exe: Option<PathBuf>,
    fallback: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    explicit_node
        .and_then(executable_candidate)
        .or_else(|| {
            current_exe
                .as_deref()
                .and_then(bundled_node_candidate)
                .and_then(executable_candidate)
        })
        .or_else(fallback)
}

fn build_gateway_path(node: &Path, inherited_path: &OsStr, home: &Path) -> OsString {
    env::join_paths(
        node.parent()
            .map(Path::to_path_buf)
            .into_iter()
            .chain(env::split_paths(inherited_path))
            .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from))
            .chain([".cargo/bin", ".local/bin", "Library/pnpm"].map(|dir| home.join(dir))),
    )
    .unwrap_or_else(|_| inherited_path.to_os_string())
}

fn launch(app: &AppHandle, allow_lan: bool, locale: Locale) -> Result<ManagedGateway, String> {
    let home = app.path().home_dir().map_err(|_| locale.pick("无法定位用户目录", "Unable to locate home directory"))?;
    let root = home.join("Library/Application Support/Hachimi");
    let data = root.join("data");
    let workspace = root.join("workspace");
    for dir in [&root, &data, &workspace] {
        private_dir(dir).map_err(|_| locale.pick("无法准备本地网关目录", "Failed to prepare local gateway directory"))?;
    }
    let keys = data.join("vault.keys.json");
    ensure_vault_keys(&keys).map_err(|_| locale.pick("无法准备本地保险库钥匙", "Failed to prepare local vault keys"))?;
    let token = || gateway_token().map_err(|_| locale.pick("无法生成本地网关凭据", "Failed to generate local gateway credentials"));
    let bearer_token = token()?;
    let mut ops_token = token()?;
    while ops_token == bearer_token {
        ops_token = token()?;
    }
    let node = resolve_node_binary(
        env::var_os("HACHIMI_NODE").map(PathBuf::from),
        env::current_exe().ok(),
        || find_tool("HACHIMI_NODE", "node", nvm_nodes(&home)),
    )
    .ok_or(locale.pick("找不到 Node.js", "Node.js not found"))?;
    let agy = find_agy(&home);
    let entry = gateway_entry(app)
        .ok_or(locale.pick("找不到本地网关入口", "Local gateway entry point not found"))?;
    let host = if allow_lan { "0.0.0.0" } else { "127.0.0.1" };
    let inherited_path = env::var_os("PATH").unwrap_or_default();
    let path = build_gateway_path(&node, &inherited_path, &home);
    let mut command = Command::new(node);
    for (key, _) in env::vars_os().filter(|(key, _)| key.to_string_lossy().starts_with("HACHIMI_")) {
        if !key.to_str().is_some_and(is_allowed_host_env) {
            command.env_remove(key);
        }
    }
    if let Some(time_zone) = resolve_heartbeat_time_zone(
        env::var("HACHIMI_HEARTBEAT_TIME_ZONE").ok(),
        env::var("TZ").ok(),
        detect_system_iana_timezone(),
    ) {
        command.env("HACHIMI_HEARTBEAT_TIME_ZONE", time_zone);
    }
    if let Some(default_broker) = resolve_default_composio_broker_url(
        env::var("HACHIMI_COMPOSIO_BROKER_URL").ok(),
        env::var("HACHIMI_ISOLATED").ok(),
        option_env!("HACHIMI_DEFAULT_COMPOSIO_BROKER_URL"),
    ) {
        command.env("HACHIMI_DEFAULT_COMPOSIO_BROKER_URL", default_broker);
    }
    if let Some(default_stt_broker) = resolve_default_stt_broker_url(
        env::var("HACHIMI_STT_BROKER_URL").ok(),
        env::var("HACHIMI_ISOLATED").ok(),
        option_env!("HACHIMI_DEFAULT_STT_BROKER_URL"),
    ) {
        command.env("HACHIMI_DEFAULT_STT_BROKER_URL", default_stt_broker);
    }
    if let Some(default_push_relay) = resolve_default_push_relay_url(
        env::var("HACHIMI_PUSH_RELAY_URL").ok(),
        env::var("HACHIMI_ISOLATED").ok(),
        option_env!("HACHIMI_DEFAULT_PUSH_RELAY_URL"),
    ) {
        command.env("HACHIMI_DEFAULT_PUSH_RELAY_URL", default_push_relay);
    }
    apply_explicit_proxy_env(&mut command);
    command.arg(entry).current_dir(&workspace).env_remove("NODE_OPTIONS")
        .env("HOME", &home).env("PATH", path)
        .env("HACHIMI_LOCAL_MODE", "1").env("HACHIMI_PORT", "0").env("HACHIMI_BIND_HOST", host)
        .env("HACHIMI_ALLOW_LAN", if allow_lan { "1" } else { "0" })
        .env("HACHIMI_DATABASE", data.join("hachimi.sqlite")).env("HACHIMI_DATA_DIR", &data)
        .env("HACHIMI_VAULT_KEYS_PATH", keys).env("HACHIMI_WORKSPACE", &workspace)
        .env("HACHIMI_AUTH_TOKEN", &bearer_token).env("HACHIMI_VAULT_OPS_TOKEN", ops_token)
        .env("HACHIMI_WORKBENCH_ATTACHMENTS_VERIFIED", "true")
        .env("HACHIMI_EXIT_ON_STDIN_EOF", "1")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).process_group(0);
    if let Some(path) = &agy {
        command.env("HACHIMI_AGY", path);
    }
    let mut child = command.spawn().map_err(|_| locale.pick("无法启动本地网关", "Failed to start local gateway"))?;
    let stdin = child.stdin.take();
    let (stderr_buffer, stderr_handle) = capture_stderr(&mut child);
    let port = match readiness(&mut child, host, locale) {
        Ok(port) => port,
        Err(error) => {
            drop(stdin);
            terminate(&mut child).map_err(|_| locale.pick("无法清理本地网关进程", "Failed to clean up local gateway process"))?;
            if let Some(handle) = stderr_handle {
                let _ = handle.join();
            }
            return Err(format_startup_error(error, &stderr_buffer));
        }
    };
    let mut info = LocalGatewayInfo {
        origin: format!("http://127.0.0.1:{port}"), bearer_token, port, allow_lan,
        agy_path: agy.map(|path| path.to_string_lossy().into_owned()),
        lan_origin: None, tailscale_origin: None, tailscale: None,
        workspace_dir: workspace.to_string_lossy().into_owned(),
    };
    update_endpoints(&mut info);
    Ok(ManagedGateway { child, _stdin: stdin, info })
}

impl LocalGatewayState {
    fn with_gateway<T>(
        &self,
        locale: Locale,
        work: impl FnOnce(&mut Option<ManagedGateway>) -> Result<T, String>,
    ) -> Result<T, String> {
        let mut gateway = self
            .gateway
            .lock()
            .map_err(|_| locale.pick("本地网关状态不可用", "Local gateway state is unavailable"))?;
        work(&mut gateway)
    }

    pub fn current(&self, locale: Locale) -> Result<Option<LocalGatewayInfo>, String> {
        self.with_gateway(locale, |gateway| status(gateway, locale))
    }

    pub fn restart_with_agy(&self, app: &AppHandle, locale: Locale) -> Result<LocalGatewayInfo, String> {
        self.with_gateway(locale, |gateway| {
            if self.exiting.load(Ordering::Acquire) {
                return Err(locale.pick("Hachimi 正在退出", "Hachimi is exiting").into());
            }
            let current = status(gateway, locale)?
                .ok_or(locale.pick("本地网关已停止，请重新启动", "Local gateway has stopped, please restart it"))?;
            if current.agy_path.is_some() {
                return Ok(current);
            }
            stop(gateway, locale)?;
            let restarted = launch(app, current.allow_lan, locale)?;
            let info = restarted.info.clone();
            *gateway = Some(restarted);
            Ok(info)
        })
    }

    pub fn shutdown(&self) {
        self.exiting.store(true, Ordering::Release);
        let _ = self.with_gateway(Locale::En, |gateway| stop(gateway, Locale::En));
    }
}

#[tauri::command]
pub async fn start_local_gateway(
    app: AppHandle,
    locale_state: tauri::State<'_, LocaleState>,
    allow_lan: bool,
) -> Result<LocalGatewayInfo, String> {
    let locale = locale_state.current();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<LocalGatewayState>();
        state.with_gateway(locale, |gateway| {
            if state.exiting.load(Ordering::Acquire) {
                return Err(locale.pick("Hachimi 正在退出", "Hachimi is exiting").into());
            }
            if let Some(info) = status(gateway, locale)?.filter(|info| info.allow_lan == allow_lan) {
                return Ok(info);
            }
            stop(gateway, locale)?;
            let started = launch(&app, allow_lan, locale)?;
            let info = started.info.clone();
            *gateway = Some(started);
            Ok(info)
        })
    })
    .await
    .map_err(|_| String::from(locale.pick("本地网关启动任务失败", "Local gateway startup task failed")))?
}

#[tauri::command]
pub async fn stop_local_gateway(
    app: AppHandle,
    locale_state: tauri::State<'_, LocaleState>,
) -> Result<(), String> {
    let locale = locale_state.current();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<LocalGatewayState>()
            .with_gateway(locale, |gateway| stop(gateway, locale))?;
        app.state::<TailscaleState>().stop();
        Ok(())
    })
    .await
    .map_err(|_| String::from(locale.pick("本地网关停止任务失败", "Local gateway stop task failed")))?
}

#[tauri::command]
pub async fn get_local_gateway_status(
    app: AppHandle,
    locale_state: tauri::State<'_, LocaleState>,
) -> Result<Option<LocalGatewayInfo>, String> {
    let locale = locale_state.current();
    tauri::async_runtime::spawn_blocking(move || {
        let mut current = app.state::<LocalGatewayState>().current(locale)?;
        if let Some(info) = &mut current {
            update_endpoints(info);
            let home = app
                .path()
                .home_dir()
                .map_err(|_| locale.pick("无法定位用户目录", "Unable to locate home directory"))?;
            info.set_tailscale(app.state::<TailscaleState>().status(&home, info.port, locale));
        }
        Ok(current)
    })
    .await
    .map_err(|_| String::from(locale.pick("无法检查本地网关状态", "Failed to check local gateway status")))?
}

#[cfg(test)]
mod tests {
    use super::{
        build_gateway_path, explicit_proxy_environment, extract_iana_from_zoneinfo_path,
        is_allowed_host_env, read_ready_line, ready_port, resolve_default_composio_broker_url,
        resolve_default_push_relay_url, resolve_default_stt_broker_url,
        resolve_heartbeat_time_zone, resolve_node_binary, DEFAULT_COMPOSIO_BROKER_URL,
        DEFAULT_PUSH_RELAY_URL, DEFAULT_STT_BROKER_URL,
    };
    use crate::command_output::{format_startup_error, push_stderr_line};
    use crate::i18n::Locale;
    use std::collections::{HashMap, VecDeque};
    use std::env;
    use std::ffi::OsStr;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn resolves_default_composio_broker_url_unless_explicit_or_isolated() {
        assert_eq!(
            resolve_default_composio_broker_url(None, None, None),
            Some(DEFAULT_COMPOSIO_BROKER_URL)
        );
        assert_eq!(
            resolve_default_composio_broker_url(None, None, Some("https://override.example")),
            Some("https://override.example")
        );
        assert_eq!(
            resolve_default_composio_broker_url(Some("https://explicit.example".into()), None, None),
            None
        );
        assert_eq!(
            resolve_default_composio_broker_url(None, Some("1".into()), None),
            None
        );
    }

    #[test]
    fn resolves_default_stt_broker_url_unless_explicit_or_isolated() {
        assert_eq!(
            resolve_default_stt_broker_url(None, None, None),
            Some(DEFAULT_STT_BROKER_URL)
        );
        assert_eq!(
            resolve_default_stt_broker_url(None, None, Some("   ")),
            Some(DEFAULT_STT_BROKER_URL)
        );
        assert_eq!(
            resolve_default_stt_broker_url(None, None, Some("https://stt.example")),
            Some("https://stt.example")
        );
        assert_eq!(
            resolve_default_stt_broker_url(
                Some("https://explicit-stt.example".into()),
                None,
                Some("https://stt.example")
            ),
            None
        );
        assert_eq!(
            resolve_default_stt_broker_url(None, Some("1".into()), Some("https://stt.example")),
            None
        );
    }

    #[test]
    fn resolves_default_push_relay_url_unless_explicit_or_isolated() {
        assert_eq!(
            resolve_default_push_relay_url(None, None, None),
            Some(DEFAULT_PUSH_RELAY_URL)
        );
        assert_eq!(
            resolve_default_push_relay_url(None, None, Some("   ")),
            Some(DEFAULT_PUSH_RELAY_URL)
        );
        assert_eq!(
            resolve_default_push_relay_url(None, None, Some("https://push.example")),
            Some("https://push.example")
        );
        assert_eq!(
            resolve_default_push_relay_url(
                Some("off".into()),
                None,
                Some("https://push.example")
            ),
            None
        );
        assert_eq!(
            resolve_default_push_relay_url(None, Some("1".into()), Some("https://push.example")),
            None
        );
    }

    #[test]
    fn allows_byok_apns_and_push_relay_env_vars_while_stripping_unrelated_hachimi_vars() {
        for allowed in [
            "HACHIMI_APNS_KEY_ID",
            "HACHIMI_APNS_TEAM_ID",
            "HACHIMI_APNS_KEY_PATH",
            "HACHIMI_APNS_TOPIC",
            "HACHIMI_APNS_ENV",
            "HACHIMI_PUSH_RELAY_URL",
            "HACHIMI_PUSH_RELAY_REGISTRATION_TOKEN",
        ] {
            assert!(is_allowed_host_env(allowed), "expected {allowed} to be preserved");
        }
        for stripped in [
            "HACHIMI_AUTH_TOKEN",
            "HACHIMI_VAULT_OPS_TOKEN",
            "HACHIMI_DEFAULT_PUSH_RELAY_URL",
            "HACHIMI_APNS_URL",
            "HACHIMI_UNKNOWN_SETTING",
        ] {
            assert!(!is_allowed_host_env(stripped), "expected {stripped} to be stripped");
        }
    }

    #[test]
    fn resolves_iana_timezone_from_zoneinfo_and_host_preferences() {
        assert_eq!(
            extract_iana_from_zoneinfo_path(Path::new("/var/db/timezone/zoneinfo/Asia/Shanghai")),
            Some("Asia/Shanghai".into())
        );
        assert_eq!(
            extract_iana_from_zoneinfo_path(Path::new("/usr/share/zoneinfo/America/Argentina/Buenos_Aires")),
            Some("America/Argentina/Buenos_Aires".into())
        );
        assert_eq!(extract_iana_from_zoneinfo_path(Path::new("/var/db/timezone/zoneinfo/+08:00")), None);
        assert_eq!(extract_iana_from_zoneinfo_path(Path::new("/etc/localtime")), None);

        assert_eq!(
            resolve_heartbeat_time_zone(
                Some("Europe/London".into()),
                Some("America/New_York".into()),
                Some("Asia/Shanghai".into()),
            ),
            Some("Europe/London".into())
        );
        assert_eq!(
            resolve_heartbeat_time_zone(
                Some("  ".into()),
                Some("America/New_York".into()),
                Some("Asia/Shanghai".into()),
            ),
            Some("America/New_York".into())
        );
        assert_eq!(
            resolve_heartbeat_time_zone(
                None,
                Some(":/etc/localtime".into()),
                Some("Asia/Shanghai".into()),
            ),
            Some("Asia/Shanghai".into())
        );
        assert_eq!(
            resolve_heartbeat_time_zone(None, Some("CST-8".into()), Some("Asia/Shanghai".into())),
            Some("Asia/Shanghai".into())
        );
        assert_eq!(resolve_heartbeat_time_zone(None, Some("UTC".into()), None), Some("UTC".into()));
        assert_eq!(resolve_heartbeat_time_zone(None, None, None), None);
    }

    #[test]
    fn explicit_proxy_env_forwards_only_present_non_empty_vars_and_never_bakes_scutil() {
        let none: HashMap<_, _> = explicit_proxy_environment(|_| None).into_iter().collect();
        assert!(none.is_empty());

        let blank: HashMap<_, _> = explicit_proxy_environment(|key| match key {
            "HTTPS_PROXY" => Some("   ".into()),
            "NO_PROXY" => Some(String::new()),
            _ => None,
        })
        .into_iter()
        .collect();
        assert!(blank.is_empty());

        let explicit: HashMap<_, _> = explicit_proxy_environment(|key| match key {
            "HTTPS_PROXY" => Some("http://127.0.0.1:7897".into()),
            "http_proxy" => Some("http://127.0.0.1:8080".into()),
            "NO_PROXY" => Some("localhost,127.0.0.1".into()),
            _ => None,
        })
        .into_iter()
        .collect();
        assert_eq!(explicit.len(), 3);
        assert_eq!(explicit["HTTPS_PROXY"], "http://127.0.0.1:7897");
        assert_eq!(explicit["http_proxy"], "http://127.0.0.1:8080");
        assert_eq!(explicit["NO_PROXY"], "localhost,127.0.0.1");

        let isolated: HashMap<_, _> = explicit_proxy_environment(|key| match key {
            "HACHIMI_ISOLATED" => Some("1".into()),
            "HTTPS_PROXY" => Some("http://127.0.0.1:7897".into()),
            _ => None,
        })
        .into_iter()
        .collect();
        assert!(isolated.is_empty());
    }

    #[test]
    fn readiness_accepts_the_expected_host_and_bound_port() {
        let line = b"{\"host\":\"127.0.0.1\",\"port\":65535}\nother output\n";
        assert_eq!(ready_port(read_ready_line(&line[..]), "127.0.0.1", Locale::ZhCn), Ok(65535));
        let line = b"{\"host\":\"0.0.0.0\",\"port\":8787}\r\n";
        assert_eq!(ready_port(read_ready_line(&line[..]), "0.0.0.0", Locale::En), Ok(8787));
    }

    #[test]
    fn readiness_rejects_unexpected_or_incomplete_lines() {
        for invalid in [
            "{\"host\":\"0.0.0.0\",\"port\":8787}\n",
            "{\"host\":\"127.0.0.1\",\"port\":0}\n",
            "{\"host\":\"127.0.0.1\",\"port\":65536}\n",
            "{\"host\":\"127.0.0.1\",\"port\":\"8787\"}\n",
            "{\"host\":\"127.0.0.1\",\"port\":8787,\"extra\":true}\n",
            "{\"port\":8787}\n",
            "{\"host\":\"127.0.0.1\",\"port\":8787}",
            "not json\n{\"host\":\"127.0.0.1\",\"port\":8787}\n",
        ] {
            assert_eq!(
                ready_port(read_ready_line(invalid.as_bytes()), "127.0.0.1", Locale::ZhCn),
                Err("本地网关启动状态无效"),
                "{invalid:?}"
            );
            assert_eq!(
                ready_port(read_ready_line(invalid.as_bytes()), "127.0.0.1", Locale::En),
                Err("Invalid local gateway startup status"),
                "{invalid:?}"
            );
        }
        let oversized = " ".repeat(1024) + "{\"host\":\"127.0.0.1\",\"port\":8787}\n";
        assert!(ready_port(read_ready_line(oversized.as_bytes()), "127.0.0.1", Locale::En).is_err());
    }

    #[test]
    fn stderr_ring_keeps_last_twenty_non_empty_lines() {
        let buffer = Arc::new(Mutex::new(VecDeque::new()));
        assert_eq!(format_startup_error("启动失败", &buffer), "启动失败");
        {
            let mut guard = buffer.lock().unwrap();
            for index in 1..=25 {
                push_stderr_line(&mut guard, &format!("line {index}\n"));
                push_stderr_line(&mut guard, "   \n");
            }
        }
        let formatted = format_startup_error("启动失败", &buffer);
        assert!(!formatted.contains("line 5\n"));
        assert!(formatted.contains("line 6\n"));
        assert!(formatted.ends_with("line 25"));
    }

    #[test]
    fn node_discovery_prefers_explicit_env_then_bundled_helper_then_fallback() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = env::temp_dir().join(format!("hachimi-node-discovery-{}-{stamp}", std::process::id()));
        let explicit = root.join("override/node");
        let exe = root.join("Hachimi.app/Contents/MacOS/Hachimi");
        let bundled = root.join("Hachimi.app/Contents/Helpers/node");
        let fallback = root.join("fallback/node");
        for path in [&explicit, &exe, &bundled, &fallback] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"#!/bin/sh\n").unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let explicit_canon = explicit.canonicalize().unwrap();
        let bundled_canon = bundled.canonicalize().unwrap();
        let fallback_canon = fallback.canonicalize().unwrap();

        assert_eq!(
            resolve_node_binary(Some(explicit.clone()), Some(exe.clone()), || Some(fallback_canon.clone())),
            Some(explicit_canon)
        );
        assert_eq!(
            resolve_node_binary(None, Some(exe.clone()), || Some(fallback_canon.clone())),
            Some(bundled_canon)
        );

        fs::set_permissions(&bundled, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            resolve_node_binary(None, Some(exe.clone()), || Some(fallback_canon.clone())),
            Some(fallback_canon.clone())
        );

        fs::remove_file(&bundled).unwrap();
        assert_eq!(
            resolve_node_binary(None, Some(exe), || Some(fallback_canon.clone())),
            Some(fallback_canon)
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn gateway_path_prepends_node_parent_before_inherited_path() {
        let node = PathBuf::from("/Applications/Hachimi.app/Contents/Helpers/node");
        let inherited = OsStr::new("/usr/bin:/bin");
        let home = PathBuf::from("/Users/example");
        let built = build_gateway_path(&node, inherited, &home);
        let entries: Vec<PathBuf> = env::split_paths(&built).collect();
        assert_eq!(entries.first().map(PathBuf::as_path), Some(Path::new("/Applications/Hachimi.app/Contents/Helpers")));
        assert!(entries.iter().position(|p| p == Path::new("/Applications/Hachimi.app/Contents/Helpers"))
            < entries.iter().position(|p| p == Path::new("/usr/bin")));
    }
}
