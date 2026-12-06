use crate::i18n::{Locale, LocaleState};
use crate::local_gateway::{private_dir, LocalGatewayInfo, LocalGatewayState};
use crate::network::executable;
use crate::system_proxy;
use std::env;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

static INSTALLING: AtomicBool = AtomicBool::new(false);

pub fn app_tools(home: &Path) -> PathBuf {
    home.join("Library/Application Support/com.hachimiagent.app")
}

const SYSTEM_AGY_PATHS: [&str; 3] = [
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
];

fn discover(home: &Path, override_path: Option<PathBuf>, system: &[&str], path: &std::ffi::OsStr) -> Option<PathBuf> {
    override_path.into_iter().chain([
        app_tools(home).join("bin/agy"),
        home.join("Library/Application Support/local.hachimi/bin/agy"),
        home.join(".local/bin/agy"),
        home.join(".gemini/antigravity-cli/bin/agy"),
    ]).chain(system.iter().map(PathBuf::from)).chain(env::split_paths(path).filter(|dir| dir.is_absolute()).map(|dir| dir.join("agy")))
        .find_map(|file| file.canonicalize().ok().filter(|file| executable(file)))
}

pub fn find_agy(home: &Path) -> Option<PathBuf> {
    discover(home, env::var_os("HACHIMI_AGY").map(PathBuf::from), &SYSTEM_AGY_PATHS, &env::var_os("PATH").unwrap_or_default())
}

fn install(home: &Path, progress: &Channel<String>, locale: Locale) -> Result<(), String> {
    if find_agy(home).is_some() {
        return Ok(());
    }
    let home_tools = app_tools(home);
    let bin = home_tools.join("bin");
    private_dir(&bin).map_err(|_| locale.pick("无法创建 agy 安装目录", "Failed to create agy installation directory"))?;
    let proxy = system_proxy::detect();
    let mut installer = Command::new("/bin/bash");
    system_proxy::apply(&mut installer, &proxy);
    if let Some(command) = env::var_os("HACHIMI_AGY_INSTALL_CMD") {
        installer.args(["-c"]).arg(command);
    } else {
        let _ = progress.send(locale.pick("正在下载 Antigravity CLI 安装程序", "Downloading Antigravity CLI installer").into());
        let script = home_tools.join("agy-install.sh");
        let mut curl = Command::new("/usr/bin/curl");
        system_proxy::apply(&mut curl, &proxy);
        let downloaded = curl
            .args(["-fsSL", "--proto", "=https", "--max-time", "60", "-o"])
            .arg(&script).arg("https://antigravity.google/cli/install.sh").status();
        if !downloaded.is_ok_and(|status| status.success()) {
            let _ = std::fs::remove_file(&script);
            return Err(locale.pick("无法下载 Antigravity CLI", "Failed to download Antigravity CLI").into());
        }
        installer.arg(&script);
    }
    let _ = progress.send(locale.pick("正在安装 agy", "Installing agy").into());
    let result = installer.env("HOME", home).env("HACHIMI_AGY_BIN_DIR", &bin)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    let _ = std::fs::remove_file(home_tools.join("agy-install.sh"));
    if !result.is_ok_and(|status| status.success()) || find_agy(home).is_none() {
        return Err(locale.pick("agy 安装未完成，请重试", "agy installation did not complete, please try again").into());
    }
    Ok(())
}

#[tauri::command]
pub async fn install_agy(
    app: AppHandle,
    locale_state: tauri::State<'_, LocaleState>,
    progress: Channel<String>,
) -> Result<LocalGatewayInfo, String> {
    let locale = locale_state.current();
    tauri::async_runtime::spawn_blocking(move || {
        if INSTALLING.swap(true, Ordering::AcqRel) {
            return Err(locale.pick("agy 正在安装", "agy is already installing").into());
        }
        let result = (|| {
            let home = app.path().home_dir().map_err(|_| locale.pick("无法定位用户目录", "Unable to locate home directory"))?;
            install(&home, &progress, locale)?;
            let _ = progress.send(locale.pick("正在重启本地网关", "Restarting local gateway").into());
            let info = app.state::<LocalGatewayState>().restart_with_agy(&app, locale)?;
            let _ = progress.send(locale.pick("agy 已就绪", "agy is ready").into());
            Ok(info)
        })();
        INSTALLING.store(false, Ordering::Release);
        result
    }).await.map_err(|_| String::from(locale.pick("agy 安装任务失败", "agy installation task failed")))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn finds_supported_home_locations_and_skips_non_executable_files() {
        let home = env::temp_dir().join(format!("hachimi-agy-path-{}", std::process::id()));
        let locations = [app_tools(&home).join("bin/agy"), home.join(".local/bin/agy"), home.join(".gemini/antigravity-cli/bin/agy")];
        for file in &locations {
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "").unwrap();
            fs::set_permissions(file, fs::Permissions::from_mode(0o700)).unwrap();
        }
        for file in locations {
            assert_eq!(discover(&home, None, &[], "".as_ref()), Some(file.canonicalize().unwrap()));
            fs::set_permissions(file, fs::Permissions::from_mode(0o600)).unwrap();
        }
        let bin = home.join("other");
        fs::create_dir(&bin).unwrap();
        let file = bin.join("agy");
        fs::write(&file, "").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).unwrap();
        let fallback = discover(&home, Some(home.join("missing")), &[], bin.as_os_str()).unwrap();
        assert_eq!(fallback, file.canonicalize().unwrap());
        fs::remove_dir_all(home).unwrap();
    }
}
