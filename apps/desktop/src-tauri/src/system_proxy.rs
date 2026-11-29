use std::env;
use std::net::Ipv6Addr;
use std::process::Command;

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

#[derive(Default)]
struct Proxies {
    https: Option<String>,
    http: Option<String>,
    all: Option<String>,
    exceptions: Vec<String>,
}

fn parse_scutil(output: &str) -> Proxies {
    let mut fields = std::collections::HashMap::new();
    let mut exceptions = Vec::new();
    let mut in_exceptions = false;
    for line in output.lines() {
        let trimmed = line.trim();
        if in_exceptions {
            if trimmed == "}" {
                in_exceptions = false;
                continue;
            }
            if let Some((_, value)) = trimmed.split_once(" : ") {
                let entry = value.trim();
                if !entry.is_empty()
                    && entry != "<local>"
                    && !entry.contains('<')
                    && !entry.contains('>')
                    && !entry.contains(',')
                    && !entry.chars().any(char::is_whitespace)
                {
                    exceptions.push(entry.to_owned());
                }
            }
            continue;
        }
        if trimmed == "ExceptionsList : <array> {" {
            in_exceptions = true;
            continue;
        }
        if let Some((key, value)) = trimmed.split_once(" : ") {
            fields.insert(key.trim(), value.trim());
        }
    }
    let endpoint = |enable, proxy, port, scheme| {
        if *fields.get(enable)? != "1" {
            return None;
        }
        let host = fields
            .get(proxy)?
            .trim_start_matches('[')
            .trim_end_matches(']');
        let port = fields
            .get(port)?
            .parse::<u16>()
            .ok()
            .filter(|port| *port != 0)?;
        if host.parse::<Ipv6Addr>().is_ok() {
            Some(format!("{scheme}://[{host}]:{port}"))
        } else if !host.is_empty()
            && host
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b".-_".contains(&byte))
        {
            Some(format!("{scheme}://{host}:{port}"))
        } else {
            None
        }
    };
    let https = endpoint("HTTPSEnable", "HTTPSProxy", "HTTPSPort", "http");
    let http = endpoint("HTTPEnable", "HTTPProxy", "HTTPPort", "http");
    let all = if https.is_none() && http.is_none() {
        endpoint("SOCKSEnable", "SOCKSProxy", "SOCKSPort", "socks5h")
    } else {
        None
    };
    Proxies { https, http, all, exceptions }
}

fn proxy_environment(
    get: impl Fn(&str) -> Option<String>,
    system: impl FnOnce() -> Option<String>,
) -> Vec<(&'static str, String)> {
    let read = |upper, lower| {
        get(lower)
            .filter(|value| !value.trim().is_empty())
            .or_else(|| get(upper).filter(|value| !value.trim().is_empty()))
    };
    let mut proxies = Proxies {
        https: read("HTTPS_PROXY", "https_proxy"),
        http: read("HTTP_PROXY", "http_proxy"),
        all: read("ALL_PROXY", "all_proxy"),
        ..Proxies::default()
    };
    if proxies.https.is_none() && proxies.http.is_none() && proxies.all.is_none() {
        if let Some(output) = system() {
            proxies = parse_scutil(&output);
        }
    }
    let https = proxies
        .https
        .as_ref()
        .or(proxies.http.as_ref())
        .or(proxies.all.as_ref());
    let http = proxies
        .http
        .as_ref()
        .or(proxies.https.as_ref())
        .or(proxies.all.as_ref());
    let mut bypass = Vec::new();
    for host in [
        get("NO_PROXY").unwrap_or_default(),
        get("no_proxy").unwrap_or_default(),
        proxies.exceptions.join(","),
        "127.0.0.1,localhost,::1".into(),
    ]
    .iter()
    .flat_map(|value| value.split(','))
    .map(str::trim)
    .filter(|host| !host.is_empty())
    {
        if !bypass
            .iter()
            .any(|value: &String| value.eq_ignore_ascii_case(host))
        {
            bypass.push(host.to_owned());
        }
    }
    let bypass = bypass.join(",");
    PROXY_KEYS
        .into_iter()
        .zip([
            https,
            https,
            http,
            http,
            proxies.all.as_ref(),
            proxies.all.as_ref(),
            Some(&bypass),
            Some(&bypass),
        ])
        .filter_map(|(key, value)| value.map(|value| (key, value.clone())))
        .collect()
}

pub fn detect() -> Vec<(&'static str, String)> {
    if env::var("HACHIMI_ISOLATED").as_deref() == Ok("1") {
        return proxy_environment(|_| None, || None);
    }
    proxy_environment(
        |key| env::var(key).ok(),
        || {
            if !cfg!(target_os = "macos") {
                return None;
            }
            let result = Command::new("/usr/sbin/scutil")
                .arg("--proxy")
                .output()
                .ok()?;
            result
                .status
                .success()
                .then(|| String::from_utf8_lossy(&result.stdout).into_owned())
        },
    )
}

pub fn apply(command: &mut Command, settings: &[(&str, String)]) {
    for key in PROXY_KEYS {
        command.env_remove(key);
    }
    command.envs(settings.iter().map(|(key, value)| (*key, value)));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(output: &str) -> std::collections::HashMap<&'static str, String> {
        proxy_environment(|_| None, || Some(output.into()))
            .into_iter()
            .collect()
    }

    #[test]
    fn parses_distinct_https_and_http_endpoints() {
        let env = settings("<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7890\n  HTTPEnable : 1\n  HTTPProxy : proxy.lan\n  HTTPPort : 8080\n}");
        assert_eq!(env["HTTPS_PROXY"], "http://127.0.0.1:7890");
        assert_eq!(env["https_proxy"], env["HTTPS_PROXY"]);
        assert_eq!(env["HTTP_PROXY"], "http://proxy.lan:8080");
        assert_eq!(env["http_proxy"], env["HTTP_PROXY"]);
        assert!(!env.contains_key("ALL_PROXY"));
    }

    #[test]
    fn falls_back_to_http_or_socks_and_brackets_ipv6() {
        let env = settings("HTTPEnable : 1\nHTTPProxy : ::1\nHTTPPort : 3128");
        assert_eq!(env["HTTPS_PROXY"], "http://[::1]:3128");
        assert_eq!(env["HTTP_PROXY"], env["HTTPS_PROXY"]);
        let env =
            settings("HTTPSEnable : 0\nSOCKSEnable : 1\nSOCKSProxy : [::1]\nSOCKSPort : 1080");
        assert_eq!(env["HTTPS_PROXY"], "socks5h://[::1]:1080");
        assert_eq!(env["ALL_PROXY"], env["HTTPS_PROXY"]);
        assert_eq!(env["all_proxy"], env["ALL_PROXY"]);
    }

    #[test]
    fn disabled_and_invalid_settings_only_add_loopback_bypasses() {
        let env = settings(
            "HTTPSEnable : 0\nHTTPEnable : 1\nHTTPProxy : proxy.lan\nHTTPPort : 0\nSOCKSEnable : 0",
        );
        assert_eq!(env.len(), 2);
        assert_eq!(env["no_proxy"], "127.0.0.1,localhost,::1");
        assert_eq!(env["NO_PROXY"], env["no_proxy"]);
    }

    #[test]
    fn environment_wins_and_merges_bypass_lists() {
        let env: std::collections::HashMap<_, _> = proxy_environment(
            |key| match key {
                "https_proxy" => Some("http://proxy.example:8080".into()),
                "NO_PROXY" => Some(".example.org, localhost".into()),
                "no_proxy" => Some("127.0.0.1, .example.org, example.test".into()),
                _ => None,
            },
            || panic!("must not inspect system configuration"),
        )
        .into_iter()
        .collect();
        assert_eq!(env["HTTPS_PROXY"], "http://proxy.example:8080");
        assert_eq!(
            env["NO_PROXY"],
            ".example.org,localhost,127.0.0.1,example.test,::1"
        );
    }

    #[test]
    fn merges_scutil_exceptions_list_and_skips_local_token() {
        let env = settings(
            "<dictionary> {\n  ExceptionsList : <array> {\n    0 : 127.0.0.1\n    1 : 192.168.0.0/16\n    2 : *.local\n    3 : <local>\n  }\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7897\n}",
        );
        assert_eq!(env["HTTPS_PROXY"], "http://127.0.0.1:7897");
        assert_eq!(env["NO_PROXY"], "127.0.0.1,192.168.0.0/16,*.local,localhost,::1");
        assert_eq!(env["no_proxy"], env["NO_PROXY"]);
    }
}
