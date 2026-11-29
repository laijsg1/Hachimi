#[cfg(not(target_os = "macos"))]
fn main() {
    println!("Skipping desktop_shell WKWebView test on non-macOS platform.");
}

#[cfg(target_os = "macos")]
fn main() {
    if std::env::var("HACHIMI_RUN_DESKTOP_SHELL").as_deref() != Ok("1") {
        println!("Skipping desktop_shell WKWebView test (set HACHIMI_RUN_DESKTOP_SHELL=1 to run).");
        return;
    }
    macos::run();
}

#[cfg(target_os = "macos")]
mod macos {
    use serde::Deserialize;
    use std::fs;
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
    use tauri::webview::PageLoadEvent;

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ShellReport {
        ok: bool,
        error: Option<String>,
        gateway_port: Option<u16>,
        restart_port: Option<u16>,
        capabilities_ok: bool,
        saved_first: Option<String>,
        saved_second: Option<String>,
        profile_roundtrip_ok: bool,
    }

    fn read_http_body(mut stream: TcpStream) -> Option<String> {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let mut header_end = None;
        let mut content_length = 0usize;
        while let Ok(n) = stream.read(&mut tmp) {
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&tmp[..n]);
            if header_end.is_none() {
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let headers = String::from_utf8_lossy(&buf[..pos]);
                    for line in headers.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.eq_ignore_ascii_case("content-length") {
                                content_length = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if buf.len() >= end + content_length {
                    break;
                }
            }
        }
        let _ = stream.write_all(
            b"HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
        );
        let end = header_end?;
        String::from_utf8(buf[end..buf.len().min(end + content_length)].to_vec()).ok()
    }

    fn wait_port_closed(port: u16, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if TcpStream::connect(("127.0.0.1", port)).is_err() {
                return true;
            }
            thread::sleep(Duration::from_millis(50));
        }
        TcpStream::connect(("127.0.0.1", port)).is_err()
    }

    pub fn run() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id();
        let real_home = PathBuf::from(std::env::var_os("HOME").expect("HOME set"));
        let temp_home = std::env::temp_dir().join(format!("hachimi-desktop-shell-{pid}-{stamp}"));
        let downloads_dir = temp_home.join("Downloads");
        let temp_library = temp_home.join("Library");
        fs::create_dir_all(&downloads_dir).expect("create temp Downloads dir");
        fs::create_dir_all(&temp_library).expect("create temp Library dir");
        let real_keychains = real_home.join("Library/Keychains");
        if real_keychains.is_dir() {
            std::os::unix::fs::symlink(&real_keychains, temp_library.join("Keychains"))
                .expect("symlink macOS Keychains into temp home");
        }

        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let bundled_entry = manifest_dir.join("../dist/gateway/apps/server/src/http/main.mjs");
        assert!(
            bundled_entry.is_file(),
            "bundled gateway missing at {} (run pnpm build:desktop-gateway first)",
            bundled_entry.display()
        );

        let dotfile_name = format!(".hachimi-shell-{pid}.env.example");
        let dotfile_dedup = format!(".hachimi-shell-{pid}.env (1).example");

        std::env::set_var("HOME", &temp_home);
        std::env::set_var("HACHIMI_GATEWAY_ENTRY", &bundled_entry);

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind report listener");
        let report_port = listener.local_addr().expect("report addr").port();
        let outcome: Arc<Mutex<Option<Result<ShellReport, String>>>> = Arc::new(Mutex::new(None));
        let outcome_for_server = Arc::clone(&outcome);

        let mut context = hachimi_desktop::context();
        for window in &mut context.config_mut().app.windows {
            window.visible = false;
        }

        let script = format!(
            r#"(async () => {{
                const reportUrl = "http://127.0.0.1:{report_port}/done";
                const send = (payload) => fetch(reportUrl, {{ method: "POST", body: JSON.stringify(payload) }});
                try {{
                    const invoke = window.__TAURI_INTERNALS__.invoke;
                    const started = await invoke("start_local_gateway", {{ allowLan: false }});
                    const capRes = await fetch(started.origin + "/api/v2/capabilities", {{
                        headers: {{ Authorization: "Bearer " + started.bearerToken }}
                    }});
                    const caps = await capRes.json();
                    const capabilitiesOk = capRes.ok && Array.isArray(caps.protocolVersions) && caps.protocolVersions.includes(2);

                    const savedFirst = await invoke("save_download_file", {{
                        fileName: "{dotfile_name}",
                        bytesBase64: btoa("KEY=first\n")
                    }});
                    const savedSecond = await invoke("save_download_file", {{
                        fileName: "{dotfile_name}",
                        bytesBase64: btoa("KEY=second\n")
                    }});

                    const previousProfile = await invoke("read_remote_profile");
                    let profileRoundtripOk = false;
                    try {{
                        const sample = {{
                            origin: "https://shell-check.example.test",
                            deviceId: "shell-dev-1",
                            bearer: "shell-tok-1",
                            label: "Shell Check VPS",
                            role: "owner"
                        }};
                        await invoke("write_remote_profile", {{ profile: sample }});
                        const loaded = await invoke("read_remote_profile");
                        profileRoundtripOk = loaded?.origin === sample.origin && loaded?.deviceId === sample.deviceId;
                    }} finally {{
                        if (previousProfile) {{
                            await invoke("write_remote_profile", {{ profile: previousProfile }});
                        }} else {{
                            await invoke("delete_remote_profile");
                        }}
                    }}

                    await invoke("stop_local_gateway");
                    const restarted = await invoke("start_local_gateway", {{ allowLan: false }});
                    await send({{
                        ok: true,
                        error: null,
                        gatewayPort: started.port,
                        restartPort: restarted.port,
                        capabilitiesOk,
                        savedFirst,
                        savedSecond,
                        profileRoundtripOk
                    }});
                }} catch (err) {{
                    await send({{
                        ok: false,
                        error: String(err && err.stack ? err.stack : err),
                        gatewayPort: null,
                        restartPort: null,
                        capabilitiesOk: false,
                        savedFirst: null,
                        savedSecond: null,
                        profileRoundtripOk: false
                    }});
                }}
            }})();"#
        );

        let injected = Arc::new(AtomicBool::new(false));
        let expected_first = dotfile_name.clone();
        let expected_second = dotfile_dedup.clone();

        let app = hachimi_desktop::builder()
            .on_page_load(move |webview, payload| {
                if payload.event() == PageLoadEvent::Finished && !injected.swap(true, Ordering::SeqCst) {
                    let _ = webview.eval(&script);
                }
            })
            .setup(move |app| {
                let handle = app.handle().clone();
                let outcome_ref = Arc::clone(&outcome_for_server);
                let cleanup_home = temp_home.clone();
                thread::spawn(move || {
                    let _ = listener.set_nonblocking(true);
                    let deadline = Instant::now() + Duration::from_secs(30);
                    let report = loop {
                        match listener.accept() {
                            Ok((stream, _)) => {
                                if let Some(body) = read_http_body(stream) {
                                    break serde_json::from_str::<ShellReport>(&body)
                                        .map_err(|e| format!("invalid report json: {e}: {body}"));
                                }
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                                if Instant::now() >= deadline {
                                    break Err("timed out waiting for WKWebView IPC report".into());
                                }
                                thread::sleep(Duration::from_millis(50));
                            }
                            Err(err) => break Err(format!("accept failed: {err}")),
                        }
                    };
                    let mut saved_ok = false;
                    let mut orphan_ok = false;
                    if let Ok(ref parsed) = report {
                        if let (Some(first), Some(second)) = (&parsed.saved_first, &parsed.saved_second) {
                            let first_ok = Path::new(first).file_name().and_then(|n| n.to_str()) == Some(expected_first.as_str())
                                && fs::read_to_string(first).ok().as_deref() == Some("KEY=first\n");
                            let second_ok = Path::new(second).file_name().and_then(|n| n.to_str()) == Some(expected_second.as_str())
                                && fs::read_to_string(second).ok().as_deref() == Some("KEY=second\n");
                            saved_ok = first_ok && second_ok;
                            let _ = fs::remove_file(first);
                            let _ = fs::remove_file(second);
                        }
                        hachimi_desktop::shutdown_states(&handle);
                        orphan_ok = parsed
                            .restart_port
                            .is_some_and(|port| wait_port_closed(port, Duration::from_secs(3)));
                    } else {
                        hachimi_desktop::shutdown_states(&handle);
                    }
                    let exit_code = match &report {
                        Ok(r) if r.ok
                            && r.error.is_none()
                            && r.capabilities_ok
                            && r.profile_roundtrip_ok
                            && r.gateway_port.is_some()
                            && saved_ok
                            && orphan_ok =>
                        {
                            0
                        }
                        _ => 1,
                    };
                    *outcome_ref.lock().unwrap() = Some(report);
                    let _ = fs::remove_dir_all(&cleanup_home);
                    if exit_code == 0 {
                        println!("desktop_shell WKWebView IPC test passed (0 orphan gateways).");
                    } else {
                        eprintln!(
                            "desktop_shell WKWebView IPC test failed (saved_ok={saved_ok}, orphan_ok={orphan_ok}): {:?}",
                            *outcome_ref.lock().unwrap()
                        );
                    }
                    handle.exit(exit_code);
                });
                Ok(())
            })
            .build(context)
            .expect("build hidden tauri app");

        app.run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                hachimi_desktop::shutdown_states(app);
            }
        });
    }
}
