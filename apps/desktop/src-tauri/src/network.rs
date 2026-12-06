use crate::i18n::LocaleState;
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

fn parse_lan_ipv4(bytes: &[u8]) -> Option<Ipv4Addr> {
    std::str::from_utf8(bytes).ok()?.trim().parse().ok().filter(Ipv4Addr::is_private)
}

pub fn detect_lan_ipv4() -> Option<String> {
    for interface in ["en0", "en1"] {
        if let Some(ip) = output("/usr/sbin/ipconfig", &["getifaddr", interface])
            .and_then(|bytes| parse_lan_ipv4(&bytes))
        {
            return Some(ip.to_string());
        }
    }
    None
}

pub fn dns_name(name: &str) -> bool {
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
    dns_name(host.strip_suffix('.').unwrap_or(host)) && port.is_none_or(valid_port)
}

fn valid_port(port: &str) -> bool {
    !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok_and(|number| number != 0)
}

pub fn valid_https_url(url: &str) -> bool {
    let authority = url.strip_prefix("https://")
        .and_then(|rest| rest.split(['/', '?', '#']).next());
    !url.chars().any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
        && authority.is_some_and(valid_authority)
}

fn valid_external_url(url: &str) -> bool {
    if valid_https_url(url) {
        return true;
    }
    if let Some(rest) = url.strip_prefix("http://") {
        return valid_https_url(&format!("https://{rest}"));
    }
    url.strip_prefix("mailto:").is_some_and(|address| {
        !address.split('?').next().unwrap_or_default().is_empty()
            && !address.chars().any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
    })
}

#[tauri::command]
pub async fn open_external_url(
    locale_state: tauri::State<'_, LocaleState>,
    url: String,
) -> Result<(), String> {
    let locale = locale_state.current();
    if !valid_external_url(&url) {
        return Err(locale.pick("外部链接无效", "Invalid external URL").into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        match Command::new("/usr/bin/open").arg(url).status() {
            Ok(status) if status.success() => Ok(()),
            _ => Err(locale.pick("无法打开浏览器", "Unable to open browser").into()),
        }
    })
    .await
    .map_err(|_| String::from(locale.pick("无法打开浏览器", "Unable to open browser")))?
}

pub fn executable(path: &Path) -> bool {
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
    versions.sort_unstable_by_key(|a| std::cmp::Reverse(a.0));
    versions.into_iter().map(|(_, node)| node).collect()
}

#[cfg(test)]
mod tests {
    use super::{parse_lan_ipv4, valid_external_url, valid_https_url};
    use std::net::Ipv4Addr;

    #[test]
    fn lan_ipv4_accepts_private_addresses_only() {
        assert_eq!(parse_lan_ipv4(b"192.168.1.7\n"), Some(Ipv4Addr::new(192, 168, 1, 7)));
        assert_eq!(parse_lan_ipv4(b" 10.0.0.8 \r\n"), Some(Ipv4Addr::new(10, 0, 0, 8)));
        for invalid in ["127.0.0.1", "8.8.8.8", "100.64.0.1", "::1", "10.0.0.999", ""] {
            assert_eq!(parse_lan_ipv4(invalid.as_bytes()), None, "{invalid}");
        }
        assert_eq!(parse_lan_ipv4(&[255]), None);
    }

    #[test]
    fn external_handler_accepts_web_and_mail_links_only() {
        assert!(valid_external_url("http://example.com/path"));
        assert!(valid_external_url("mailto:person@example.com?subject=Hello"));
        assert!(!valid_external_url("mailto:?subject=Hello"));
        assert!(!valid_external_url("file:///tmp/document"));
        assert!(!valid_external_url("http://user@example.com"));
    }

    #[test]
    fn external_urls_require_a_valid_https_authority() {
        for valid in ["https://example.com/some%20path?q=1#link", "https://[::1]:8443/", "https://example.com."] {
            assert!(valid_https_url(valid), "{valid}");
        }
        for invalid in ["http://example.com", "https://", "https://user@example.com", "https://example.com:0",
            "https://example.com:65536", "https://example.com/a b", "https://example.com/\u{00a0}",
            "https://example.com/\n", "https://example.com/\0", "https://example.com\\path"] {
            assert!(!valid_https_url(invalid), "{invalid:?}");
        }
    }
}
