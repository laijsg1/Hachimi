use crate::i18n::LocaleState;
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
pub async fn pick_directory(locale_state: tauri::State<'_, LocaleState>) -> Result<Option<String>, String> {
    let locale = locale_state.current();
    let choose_folder = format!(
        "POSIX path of (choose folder with prompt \"{}\")",
        locale.pick("选择项目目录", "Select Project Folder")
    );
    tauri::async_runtime::spawn_blocking(move || {
        let output = Command::new("/usr/bin/osascript")
            .args([
                "-e", "try",
                "-e", "activate",
                "-e", &choose_folder,
                "-e", "on error number -128",
                "-e", "return \"\"",
                "-e", "end try",
            ])
            .output()
            .map_err(|_| locale.pick("无法打开目录选择器", "Unable to open folder picker"))?;
        if !output.status.success() {
            return Err(locale.pick("无法打开目录选择器", "Unable to open folder picker"));
        }
        let value = String::from_utf8(output.stdout)
            .map_err(|_| locale.pick("目录路径无效", "Invalid folder path"))?;
        Ok(normalize_picked_directory(&value))
    })
    .await
    .map_err(|_| String::from(locale.pick("无法打开目录选择器", "Unable to open folder picker")))?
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
