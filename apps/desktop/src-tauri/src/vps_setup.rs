use crate::command_output::run;
use crate::i18n::{Locale, LocaleState};
use crate::network::dns_name;
use serde::Deserialize;
use std::fs::File;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

static PROVISIONING: AtomicBool = AtomicBool::new(false);
const PROBE: &str = "if systemctl is-active --quiet hachimi-gw.service; then exit 0; else exit 42; fi";
const INSTALL: &str = include_str!("../../../../deploy/provision-vps-remote.sh");
const PAIR: &str = "sudo -n /opt/hachimi/deploy/pair-vps.sh --owner";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VpsRequest {
    host: String,
    user: String,
    port: u16,
    key_path: String,
}

fn validated_host(host: &str) -> Option<&str> {
    if host.parse::<Ipv4Addr>().is_ok() {
        return Some(host);
    }
    let bare = host.strip_prefix('[').and_then(|part| part.strip_suffix(']')).unwrap_or(host);
    if bare.parse::<Ipv6Addr>().is_ok() {
        return Some(bare);
    }
    (dns_name(host) && !host.bytes().all(|byte| byte.is_ascii_digit() || byte == b'.')).then_some(host)
}

fn validate<'a>(request: &'a VpsRequest, home: &Path, locale: Locale) -> Result<(&'a str, PathBuf), String> {
    let host = validated_host(&request.host)
        .ok_or(locale.pick("VPS IP / 主机无效", "Invalid VPS IP / host"))?;
    let mut user = request.user.bytes();
    if request.user.len() > 32 || !user.next().is_some_and(|byte| byte.is_ascii_lowercase() || byte == b'_')
        || !user.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_' || byte == b'-') {
        return Err(locale.pick("SSH 用户名无效", "Invalid SSH username").into());
    }
    if request.port == 0 {
        return Err(locale.pick("SSH 端口无效", "Invalid SSH port").into());
    }
    let key = Path::new(&request.key_path);
    if request.key_path.len() > 4096 || request.key_path.chars().any(char::is_control) {
        return Err(locale.pick("SSH 密钥路径无效", "Invalid SSH key path").into());
    }
    let key = if let Some(path) = request.key_path.strip_prefix("~/") {
        home.join(path)
    } else if key.is_absolute() {
        key.to_owned()
    } else {
        return Err(locale.pick("SSH 密钥必须使用绝对路径或 ~/ 路径", "SSH key must use an absolute path or ~/ path").into());
    };
    Ok((host, key))
}

fn pairing_from_output(output: &[u8], locale: Locale) -> Result<String, String> {
    let invalid = locale.pick("VPS 未返回有效配对码", "VPS did not return a valid pairing code");
    let text = std::str::from_utf8(output).map_err(|_| invalid)?;
    let mut lines = text.lines().filter_map(|line| line.strip_prefix("hachimi-pair-v1:").map(|encoded| (line, encoded)));
    let (line, encoded) = lines.next().ok_or(invalid)?;
    if encoded.is_empty() || line.len() > 2048 || lines.next().is_some()
        || !encoded.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_') {
        return Err(invalid.into());
    }
    Ok(line.to_owned())
}

fn redact_secrets(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    for word in line.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        let redacted = word.starts_with("hachimi-pair-v1:")
            || word.starts_with("ghp_")
            || word.starts_with("github_pat_")
            || word.starts_with("sk-")
            || word.starts_with("AIza")
            || word.starts_with("AKIA")
            || word.starts_with("xox")
            || word.split_once('=').is_some_and(|(key, value)| {
                !value.is_empty()
                    && (key.contains("TOKEN")
                        || key.contains("SECRET")
                        || key.contains("PASSWORD")
                        || key.contains("API_KEY"))
            });
        if redacted {
            out.push_str("[REDACTED]");
        } else {
            out.push_str(word);
        }
    }
    if out.to_ascii_lowercase().contains("bearer ") {
        let mut tokens = out.split_whitespace().peekable();
        let mut cleaned = String::with_capacity(out.len());
        while let Some(part) = tokens.next() {
            if !cleaned.is_empty() {
                cleaned.push(' ');
            }
            cleaned.push_str(part);
            if part.eq_ignore_ascii_case("Bearer") && tokens.peek().is_some() {
                tokens.next();
                cleaned.push_str(" [REDACTED]");
            }
        }
        out = cleaned;
    }
    out.chars().take(240).collect()
}

fn ssh_error_for_locale(base: &str, stderr: &[u8], locale: Locale) -> String {
    let text = String::from_utf8_lossy(stderr);
    let Some(last) = text.lines().rev().map(str::trim).find(|line| !line.is_empty()) else {
        return base.to_owned();
    };
    let detail = redact_secrets(last);
    if detail.is_empty() {
        base.to_owned()
    } else {
        format!("{base}{}{detail}", locale.pick("：", ": "))
    }
}

#[cfg(test)]
fn ssh_error(base: &str, stderr: &[u8]) -> String {
    ssh_error_for_locale(base, stderr, Locale::ZhCn)
}

fn ssh(
    request: &VpsRequest,
    host: &str,
    key: &Path,
    remote: &str,
    source: Option<File>,
    seconds: u64,
    locale: Locale,
) -> Result<crate::command_output::CommandOutput, String> {
    let port = request.port.to_string();
    let key = key
        .to_str()
        .ok_or(locale.pick("SSH 密钥路径无效", "Invalid SSH key path"))?
        .replace('%', "%%");
    let mut command = Command::new("/usr/bin/ssh");
    command.args(["-F", "/dev/null", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new",
        "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=10",
        "-o", "ServerAliveCountMax=3", "-p", &port, "-i", &key, "-l", &request.user, "--", host, remote]);
    command.stdin(source.map_or_else(Stdio::null, Stdio::from));
    run(&mut command, Duration::from_secs(seconds))
        .ok_or_else(|| locale.pick("SSH 命令失败或超时", "SSH command failed or timed out").into())
}

fn provision(
    app: &AppHandle,
    request: VpsRequest,
    progress: Channel<String>,
    locale: Locale,
) -> Result<String, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|_| locale.pick("无法定位用户目录", "Unable to locate home directory"))?;
    let (host, key) = validate(&request, &home, locale)?;
    let key = key
        .canonicalize()
        .ok()
        .filter(|key| key.is_file())
        .ok_or(locale.pick("找不到 SSH 密钥文件", "SSH key file not found"))?;
    let _ = progress.send("connecting".into());
    let probe = ssh(&request, host, &key, PROBE, None, 20, locale)?;
    if probe.status.code() == Some(42) {
        let _ = progress.send("installing".into());
        let archive = app.path().resource_dir().ok().map(|dir| dir.join("gateway/deploy/vps-source.tar.gz"))
            .into_iter().chain([Path::new(env!("CARGO_MANIFEST_DIR")).join("../dist/gateway/deploy/vps-source.tar.gz")])
            .find_map(|path| File::open(path).ok())
            .ok_or(locale.pick("找不到 Hachimi VPS 部署包", "Hachimi VPS deployment package not found"))?;
        let command = format!("sudo -n /bin/bash -c '{}' hachimi {host}", INSTALL.replace('\'', "'\\''"));
        let installed = ssh(&request, host, &key, &command, Some(archive), 840, locale)?;
        if installed.status.code() == Some(45) {
            return Err(locale.pick("VPS 上已有部署任务，请稍后重试", "A deployment task is already running on the VPS, please try again later").into());
        }
        if installed.status.code() == Some(46) {
            return Err(locale.pick("VPS 已部署，正在等待 HTTPS 可用。请检查 DNS 与端口后重试", "VPS is deployed and waiting for HTTPS to become available. Please check DNS and ports and try again").into());
        }
        if !installed.status.success() {
            return Err(ssh_error_for_locale(
                locale.pick("VPS 安装失败，请检查系统和 SSH 用户的免密码 sudo 权限", "VPS installation failed, please check the OS and passwordless sudo permissions for the SSH user"),
                &installed.stderr,
                locale,
            ));
        }
    } else if !probe.status.success() {
        return Err(ssh_error_for_locale(
            locale.pick("SSH 连接失败，请检查主机、主机密钥和登录凭据", "SSH connection failed, please check the host, host key, and login credentials"),
            &probe.stderr,
            locale,
        ));
    }
    let _ = progress.send("pairing".into());
    let paired = ssh(&request, host, &key, PAIR, None, 90, locale)?;
    if !paired.status.success() {
        return Err(ssh_error_for_locale(
            locale.pick("VPS 生成配对码失败，请检查 HTTPS 配置和 sudo 权限", "Failed to generate VPS pairing code, please check HTTPS configuration and sudo permissions"),
            &paired.stderr,
            locale,
        ));
    }
    pairing_from_output(&paired.stdout, locale)
}

#[tauri::command]
pub async fn provision_vps(
    app: AppHandle,
    locale_state: tauri::State<'_, LocaleState>,
    request: VpsRequest,
    progress: Channel<String>,
) -> Result<String, String> {
    let locale = locale_state.current();
    tauri::async_runtime::spawn_blocking(move || {
        if PROVISIONING.swap(true, Ordering::AcqRel) {
            return Err(locale.pick("已有 VPS 配置正在运行", "A VPS setup task is already running").into());
        }
        let result = provision(&app, request, progress, locale);
        PROVISIONING.store(false, Ordering::Release);
        result
    })
    .await
    .map_err(|_| String::from(locale.pick("VPS 配置任务失败", "VPS setup task failed")))?
}

#[tauri::command]
pub async fn pick_ssh_key(locale_state: tauri::State<'_, LocaleState>) -> Result<Option<String>, String> {
    let locale = locale_state.current();
    let choose_file = format!(
        "POSIX path of (choose file with prompt \"{}\")",
        locale.pick("选择 SSH 私钥", "Select SSH Private Key")
    );
    tauri::async_runtime::spawn_blocking(move || {
        let output = Command::new("/usr/bin/osascript")
            .args(["-e", "try", "-e", &choose_file, "-e", "on error number -128", "-e", "return \"\"", "-e", "end try"])
            .output()
            .map_err(|_| locale.pick("无法打开文件选择器", "Unable to open file picker"))?;
        if !output.status.success() {
            return Err(locale.pick("无法打开文件选择器", "Unable to open file picker"));
        }
        let value = String::from_utf8(output.stdout)
            .map_err(|_| locale.pick("SSH 密钥路径无效", "Invalid SSH key path"))?;
        let value = value.strip_suffix('\n').unwrap_or(&value);
        Ok((!value.is_empty()).then(|| value.to_owned()))
    })
    .await
    .map_err(|_| String::from(locale.pick("无法打开文件选择器", "Unable to open file picker")))?
    .map_err(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_ssh_arguments_before_building_the_command() {
        let home = Path::new("/Users/example");
        let mut request = VpsRequest { host: "203.0.113.8".into(), user: "ubuntu".into(), port: 22, key_path: "~/.ssh/My Key.pem".into() };
        assert_eq!(validate(&request, home, Locale::ZhCn), Ok(("203.0.113.8", home.join(".ssh/My Key.pem"))));
        for host in ["-oProxyCommand=x", "a;id", "vps.invalid\n", "name@host", "1.2.3.999", "[]"] {
            request.host = host.into();
            assert_eq!(validate(&request, home, Locale::ZhCn), Err("VPS IP / 主机无效".into()), "{host}");
            assert_eq!(validate(&request, home, Locale::En), Err("Invalid VPS IP / host".into()), "{host}");
        }
        request.host = "[2001:db8::1]".into();
        assert_eq!(validate(&request, home, Locale::En).unwrap().0, "2001:db8::1");
        request.user = "a;id".into();
        assert_eq!(validate(&request, home, Locale::En), Err("Invalid SSH username".into()));
        request.user = "ubuntu".into();
        request.port = 0;
        assert_eq!(validate(&request, home, Locale::En), Err("Invalid SSH port".into()));
        request.port = 2222;
        request.key_path = "relative-key".into();
        assert_eq!(
            validate(&request, home, Locale::En),
            Err("SSH key must use an absolute path or ~/ path".into())
        );
    }

    #[test]
    fn accepts_one_bounded_pairing_line_among_ssh_output() {
        let line = "hachimi-pair-v1:abc_DEF-123";
        assert_eq!(pairing_from_output(format!("Notice\r\n{line}\r\nExpires\n").as_bytes(), Locale::ZhCn), Ok(line.into()));
        for invalid in ["None", "hachimi-pair-v1:", "hachimi-pair-v1:abc="] {
            assert_eq!(pairing_from_output(invalid.as_bytes(), Locale::ZhCn), Err("VPS 未返回有效配对码".into()));
            assert_eq!(pairing_from_output(invalid.as_bytes(), Locale::En), Err("VPS did not return a valid pairing code".into()));
        }
        assert!(pairing_from_output(format!("{line}\n{line}").as_bytes(), Locale::En).is_err());
    }

    #[test]
    fn preserves_last_stderr_line_and_redacts_tokens() {
        assert_eq!(ssh_error("安装失败", b"\n  \n"), "安装失败");
        let stderr = b"warn line\nsudo: a password is required Authorization: Bearer secret-value HACHIMI_AUTH_TOKEN=abc123\n\n";
        let formatted = ssh_error("安装失败", stderr);
        assert_eq!(
            formatted,
            "安装失败：sudo: a password is required Authorization: Bearer [REDACTED] [REDACTED]"
        );
        assert_eq!(
            ssh_error_for_locale("Setup failed", stderr, Locale::En),
            "Setup failed: sudo: a password is required Authorization: Bearer [REDACTED] [REDACTED]"
        );
    }
}
