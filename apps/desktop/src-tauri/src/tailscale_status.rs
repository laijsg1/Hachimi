use crate::network::{dns_name, valid_https_url};
use serde_json::Value;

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

fn tailscale_https_origin(config: &Value, status_json: &[u8], gateway_port: u16) -> Option<String> {
    let status: Value = serde_json::from_slice(status_json).ok()?;
    if status["BackendState"].as_str() != Some("Running") {
        return None;
    }
    let host = status["Self"]["DNSName"].as_str()?.trim_end_matches('.');
    if !dns_name(host) || !host.ends_with(".ts.net") {
        return None;
    }
    proxies_gateway(config, host, gateway_port).or_else(|| {
        config["Foreground"].as_object()?.values()
            .find_map(|serve| proxies_gateway(serve, host, gateway_port))
    })
}

fn parse_tailscale_config(bytes: &[u8]) -> Option<Value> {
    serde_json::from_slice(bytes).ok()
}

pub fn serve_origin(config: &[u8], status: &[u8], port: u16) -> Option<String> {
    tailscale_https_origin(&parse_tailscale_config(config)?, status, port)
}

pub fn backend_state(status: &[u8]) -> Option<String> {
    let status: Value = serde_json::from_slice(status).ok()?;
    status["BackendState"].as_str().map(str::to_owned)
}

pub fn auth_url(output: &[u8]) -> Option<String> {
    let json = serde_json::from_slice::<Value>(output).ok();
    let text = String::from_utf8_lossy(output);
    let value = json.as_ref().and_then(|status| status["AuthURL"].as_str());
    value.into_iter().chain(text.split_whitespace()).find_map(|url| {
        (url.starts_with("https://login.tailscale.com/") && valid_https_url(url)).then(|| url.to_owned())
    })
}

pub fn https_in_use(config: &[u8]) -> bool {
    parse_tailscale_config(config).is_some_and(|value| {
        fn occupied(config: &Value) -> bool {
            config["TCP"]["443"].is_object()
        }
        occupied(&value) || value["Foreground"].as_object().is_some_and(|items| items.values().any(occupied))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tailscale_origin_requires_https_for_the_local_gateway() {
        let status = b"{\"BackendState\":\"Running\",\"Self\":{\"DNSName\":\"mac.tailnet.ts.net.\"}}";
        let serve = "{\"TCP\":{\"443\":{\"HTTPS\":true}},\"Web\":{\"mac.tailnet.ts.net:443\":{\"Handlers\":{\"/\":{\"Proxy\":\"http://127.0.0.1:8787\"}}}}}";
        let origin = |input: &str, status: &[u8], port| {
            parse_tailscale_config(input.as_bytes()).and_then(|config| tailscale_https_origin(&config, status, port))
        };
        assert_eq!(origin(serve, status, 8787).as_deref(), Some("https://mac.tailnet.ts.net"));
        let foreground = format!("{{\"Foreground\":{{\"session\":{serve}}}}}")
            .replace("443", "8443").replace("127.0.0.1:8787", "localhost:8787/");
        assert_eq!(origin(&foreground, status, 8787).as_deref(), Some("https://mac.tailnet.ts.net:8443"));
        assert_eq!(origin(serve, status, 8788), None);
        assert_eq!(origin(&serve.replace("true", "false"), status, 8787), None);
        assert_eq!(origin(serve, b"{\"BackendState\":\"Stopped\"}", 8787), None);
        assert_eq!(origin(serve, b"{\"BackendState\":\"Running\",\"Self\":{\"DNSName\":\"other.ts.net\"}}", 8787), None);
        assert_eq!(origin("invalid", status, 8787), None);
    }

    #[test]
    fn parses_login_state_and_only_accepts_official_auth_links() {
        let json = b"{\"BackendState\":\"NeedsLogin\",\"AuthURL\":\"https://login.tailscale.com/a/example\"}";
        assert_eq!(backend_state(json).as_deref(), Some("NeedsLogin"));
        assert_eq!(auth_url(json).as_deref(), Some("https://login.tailscale.com/a/example"));
        assert_eq!(auth_url(b"Open:\n https://login.tailscale.com/f/serve\n").as_deref(), Some("https://login.tailscale.com/f/serve"));
        assert_eq!(auth_url(b"https://login.tailscale.com.evil/a https://login.tailscale.com"), None);
        assert_eq!(backend_state(b"{}"), None);
        assert!(https_in_use(b"{\"TCP\":{\"443\":{\"HTTPS\":true}}}"));
        assert!(!https_in_use(b"{\"TCP\":{\"8443\":{\"HTTPS\":true}}}"));
    }
}
