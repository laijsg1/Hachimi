use crate::local_gateway::private_dir;
use std::env;
use std::path::Path;
use std::process::{Command, Stdio};

pub fn install(root: &Path) -> Result<(), String> {
    private_dir(root).map_err(|_| "无法创建 Tailscale 安装目录")?;
    if let Some(script) = env::var_os("HACHIMI_TAILSCALE_INSTALL_CMD") {
        return Command::new("/bin/bash").arg("-c").arg(script)
            .env("HACHIMI_TAILSCALE_DIR", root).stdin(Stdio::null()).status()
            .ok().filter(|result| result.success()).map(|_| ()).ok_or("Tailscale 安装失败".into());
    }
    let package = root.join("Tailscale.pkg");
    let result = (|| {
        let downloaded = Command::new("/usr/bin/curl")
            .args(["-fsSL", "--proto", "=https", "--max-time", "120", "-o"])
            .arg(&package).arg("https://pkgs.tailscale.com/stable/Tailscale-latest-macos.pkg").status();
        if !downloaded.is_ok_and(|status| status.success()) {
            return Err("无法下载 Tailscale 安装包".into());
        }
        let verified = Command::new("/usr/sbin/spctl").args(["--assess", "--type", "install"]).arg(&package).status();
        if !verified.is_ok_and(|status| status.success()) {
            return Err("无法验证 Tailscale 安装包".into());
        }
        let installed = Command::new("/usr/bin/osascript").args([
            "-e", "on run argv",
            "-e", "do shell script \"/usr/sbin/installer -pkg \" & quoted form of item 1 of argv & \" -target /\" with administrator privileges",
            "-e", "end run",
        ]).arg(&package).status();
        if !installed.is_ok_and(|status| status.success()) {
            return Err("Tailscale 安装未获授权或未完成".into());
        }
        Ok(())
    })();
    let _ = std::fs::remove_file(package);
    result
}
