use serde_json::Value;
use std::io::Read;
use std::net::Ipv4Addr;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use std::{env, fs};

fn output(program: &str, args: &[&str]) -> Option<Vec<u8>> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take().expect("stdout piped");
    let (send, receive) = mpsc::channel();
    thread::spawn(move || {
        let limit = 1024 * 1024;
        let mut bytes = Vec::new();
        if stdout.take(limit + 1).read_to_end(&mut bytes).is_ok() && bytes.len() as u64 <= limit {
            let _ = send.send(bytes);
        }
    });
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return status
                    .success()
                    .then(|| receive.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok())
                    .flatten();
            }
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

pub fn detect_lan_ipv4() -> Option<String> {
    for interface in ["en0", "en1"] {
        if let Some(ip) = output("/usr/sbin/ipconfig", &["getifaddr", interface])
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .and_then(|address| address.trim().parse::<Ipv4Addr>().ok())
            .filter(Ipv4Addr::is_private)
        {
            return Some(ip.to_string());
        }
    }
    None
}

fn dns_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 253
        && name.split('.').all(|part| {
            !part.is_empty()
                && part.len() <= 63
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

fn proxies_gateway(config: &Value, host: &str, gateway_port: u16) -> Option<String> {
    let sites = config.get("Web")?.as_object()?;
    for (address, site) in sites {
        let Some((name, port)) = address.rsplit_once(':') else { continue };
        let Ok(https_port) = port.parse::<u16>() else { continue };
        if name != host || https_port == 0
            || config["TCP"][port]["HTTPS"].as_bool() != Some(true)
        {
            continue;
        }
        let Some(proxy) = site["Handlers"]["/"]["Proxy"].as_str() else { continue };
        for loopback in ["127.0.0.1", "localhost"] {
            let target = format!("http://{loopback}:{gateway_port}");
            if proxy == target || proxy.strip_suffix('/') == Some(target.as_str()) {
                return Some(if https_port == 443 {
                    format!("https://{host}")
                } else {
                    format!("https://{host}:{https_port}")
                });
            }
        }
    }
    None
}

pub fn detect_tailscale_https_origin(gateway_port: u16) -> Option<String> {
    for binary in [
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
    ] {
        let Some(config) = output(binary, &["serve", "status", "--json"])
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()) else { continue };
        let Some(status) = output(binary, &["status", "--json"])
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok()) else { continue };
        if status["BackendState"].as_str() != Some("Running") {
            continue;
        }
        let Some(host) = status["Self"]["DNSName"].as_str().map(|name| name.trim_end_matches('.'))
            .filter(|name| dns_name(name) && name.ends_with(".ts.net")) else { continue };
        if let Some(origin) = proxies_gateway(&config, host, gateway_port).or_else(|| {
            config["Foreground"].as_object()?.values()
                .find_map(|serve| proxies_gateway(serve, host, gateway_port))
        }) {
            return Some(origin);
        }
    }
    None
}

fn valid_authority(authority: &str) -> bool {
    let (host, port) = if let Some(ipv6) = authority.strip_prefix('[') {
        let Some((address, tail)) = ipv6.split_once(']') else { return false };
        if address.parse::<std::net::Ipv6Addr>().is_err() {
            return false;
        }
        return tail.is_empty() || tail.strip_prefix(':').is_some_and(valid_port);
    } else {
        match authority.split_once(':') {
            Some((name, port)) => (name, Some(port)),
            None => (authority, None),
        }
    };
    dns_name(host.strip_suffix('.').unwrap_or(host)) && port.map_or(true, valid_port)
}

fn valid_port(port: &str) -> bool {
    !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|number| number != 0)
}

#[tauri::command]
pub async fn open_external_url(url: String) -> Result<(), String> {
    let authority = url.strip_prefix("https://")
        .and_then(|rest| rest.split(['/', '?', '#']).next());
    if url.chars().any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
        || !authority.is_some_and(valid_authority)
    {
        return Err("只能打开有效的 HTTPS 链接".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        match Command::new("/usr/bin/open").arg(url).status() {
            Ok(status) if status.success() => Ok(()),
            _ => Err("无法打开浏览器".into()),
        }
    })
    .await
    .map_err(|_| String::from("无法打开浏览器"))?
}

fn executable(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|info| info.is_file() && info.permissions().mode() & 0o111 != 0)
}

pub fn find_tool(variable: &str, name: &str, fallback: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    let path = env::var_os("PATH").unwrap_or_default();
    env::var_os(variable).map(PathBuf::from).into_iter()
        .chain(env::split_paths(&path).map(|dir| dir.join(name)))
        .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(|dir| Path::new(dir).join(name)))
        .chain(fallback)
        .find_map(|candidate| candidate.canonicalize().ok().filter(|path| executable(path)))
}

pub fn nvm_nodes(home: &Path) -> Vec<PathBuf> {
    let mut versions: Vec<_> = fs::read_dir(home.join(".nvm/versions/node")).into_iter().flatten()
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let mut parts = name.to_str()?.strip_prefix('v')?.split('.');
            let version = (parts.next()?.parse::<u32>().ok()?, parts.next()?.parse::<u32>().ok()?, parts.next()?.parse::<u32>().ok()?);
            parts.next().is_none().then(|| (version, entry.path().join("bin/node")))
        }).collect();
    versions.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    versions.into_iter().map(|(_, node)| node).collect()
}
