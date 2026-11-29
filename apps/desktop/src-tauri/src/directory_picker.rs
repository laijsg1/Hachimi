use std::process::Command;

#[tauri::command]
pub async fn pick_directory() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let output = Command::new("/usr/bin/osascript")
            .args([
                "-e", "try",
                "-e", "POSIX path of (choose folder with prompt \"选择项目目录\")",
                "-e", "on error number -128",
                "-e", "return \"\"",
                "-e", "end try",
            ])
            .output()
            .map_err(|_| "无法打开目录选择器")?;
        if !output.status.success() {
            return Err("无法打开目录选择器");
        }
        let value = String::from_utf8(output.stdout).map_err(|_| "目录路径无效")?;
        let path = value.strip_suffix('\n').unwrap_or(&value);
        Ok((!path.is_empty()).then(|| path.to_owned()))
    })
    .await
    .map_err(|_| String::from("无法打开目录选择器"))?
    .map_err(str::to_owned)
}
