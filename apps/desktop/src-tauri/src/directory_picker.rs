use std::process::Command;

fn normalize_picked_directory(raw: &str) -> Option<String> {
    let trimmed = raw.trim_end_matches(['\r', '\n']);
    if trimmed.is_empty() {
        return None;
    }
    if trimmed == "/" {
        return Some(String::from("/"));
    }
    let stripped = trimmed.trim_end_matches('/');
    Some(if stripped.is_empty() {
        String::from("/")
    } else {
        stripped.to_owned()
    })
}

#[tauri::command]
pub async fn pick_directory() -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let output = Command::new("/usr/bin/osascript")
            .args([
                "-e", "try",
                "-e", "activate",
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
        Ok(normalize_picked_directory(&value))
    })
    .await
    .map_err(|_| String::from("无法打开目录选择器"))?
    .map_err(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::normalize_picked_directory;

    #[test]
    fn normalizes_trailing_slashes_while_preserving_root_and_empty() {
        assert_eq!(normalize_picked_directory(""), None);
        assert_eq!(normalize_picked_directory("\n"), None);
        assert_eq!(normalize_picked_directory("/\n").as_deref(), Some("/"));
        assert_eq!(normalize_picked_directory("///\n").as_deref(), Some("/"));
        assert_eq!(
            normalize_picked_directory("/Users/example/repo/\n").as_deref(),
            Some("/Users/example/repo")
        );
        assert_eq!(
            normalize_picked_directory("/Users/example/repo//\r\n").as_deref(),
            Some("/Users/example/repo")
        );
        assert_eq!(
            normalize_picked_directory("/Users/example/repo").as_deref(),
            Some("/Users/example/repo")
        );
    }
}
