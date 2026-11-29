use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn sanitize_file_name(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed == "."
        || trimmed == ".."
        || trimmed.len() > 255
        || trimmed.chars().any(|ch| ch.is_control() || matches!(ch, '/' | '\\' | ':' | '\0'))
    {
        return Err("文件名无效".into());
    }
    Ok(trimmed.to_owned())
}

fn decode_base64_byte(byte: u8) -> Option<u8> {
    match byte {
        b'A'..=b'Z' => Some(byte - b'A'),
        b'a'..=b'z' => Some(byte - b'a' + 26),
        b'0'..=b'9' => Some(byte - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let clean: Vec<u8> = input
        .bytes()
        .filter(|byte| !matches!(byte, b' ' | b'\t' | b'\r' | b'\n'))
        .collect();
    if !clean.len().is_multiple_of(4) {
        return Err("文件内容编码无效".into());
    }
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    let mut output = Vec::with_capacity((clean.len() / 4) * 3);
    for (index, chunk) in clean.as_chunks::<4>().0.iter().enumerate() {
        let is_last = (index + 1) * 4 == clean.len();
        let a = decode_base64_byte(chunk[0]).ok_or("文件内容编码无效")?;
        let b = decode_base64_byte(chunk[1]).ok_or("文件内容编码无效")?;
        match (chunk[2], chunk[3]) {
            (b'=', b'=') if is_last => {
                if (b & 0x0f) != 0 {
                    return Err("文件内容编码无效".into());
                }
                output.push((a << 2) | (b >> 4));
            }
            (c3, b'=') if is_last => {
                let c = decode_base64_byte(c3).ok_or("文件内容编码无效")?;
                if (c & 0x03) != 0 {
                    return Err("文件内容编码无效".into());
                }
                output.push((a << 2) | (b >> 4));
                output.push((b << 4) | (c >> 2));
            }
            (c3, c4) => {
                let c = decode_base64_byte(c3).ok_or("文件内容编码无效")?;
                let d = decode_base64_byte(c4).ok_or("文件内容编码无效")?;
                output.push((a << 2) | (b >> 4));
                output.push((b << 4) | (c >> 2));
                output.push((c << 6) | d);
            }
        }
    }
    Ok(output)
}

fn candidate_name(base: &str, attempt: usize) -> String {
    if attempt == 0 {
        return base.to_owned();
    }
    match base.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            format!("{stem} ({attempt}).{ext}")
        }
        _ => format!("{base} ({attempt})"),
    }
}

fn create_temp_file(dir: &Path) -> Result<PathBuf, String> {
    let pid = std::process::id();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    for _ in 0..16 {
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = dir.join(format!(".hachimi-download-{pid}-{nanos}-{seq}.tmp"));
        if fs::symlink_metadata(&path).is_err() {
            return Ok(path);
        }
    }
    Err("无法创建下载临时文件".into())
}

fn save_to_dir(dir: &Path, file_name: &str, bytes_base64: &str) -> Result<String, String> {
    let clean = sanitize_file_name(file_name)?;
    let bytes = decode_base64(bytes_base64)?;
    fs::create_dir_all(dir).map_err(|_| "无法创建下载目录")?;
    let temp = create_temp_file(dir)?;
    let write_result = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|_| "无法写入下载文件")?;
        file.write_all(&bytes).map_err(|_| "无法写入下载文件")?;
        file.sync_all().map_err(|_| "无法写入下载文件")?;
        Ok(())
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp);
        return Err(error);
    }
    for attempt in 0..10_000 {
        let target = dir.join(candidate_name(&clean, attempt));
        match fs::hard_link(&temp, &target) {
            Ok(()) => {
                let _ = fs::remove_file(&temp);
                return Ok(target.to_string_lossy().into_owned());
            }
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => {
                let _ = fs::remove_file(&temp);
                return Err("无法保存下载文件".into());
            }
        }
    }
    let _ = fs::remove_file(&temp);
    Err("下载目录存在过多同名文件".into())
}

#[tauri::command]
pub async fn save_download_file(
    app: AppHandle,
    file_name: String,
    bytes_base64: String,
) -> Result<String, String> {
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir().map(|home| home.join("Downloads")))
        .map_err(|_| String::from("无法定位下载目录"))?;
    tauri::async_runtime::spawn_blocking(move || save_to_dir(&dir, &file_name, &bytes_base64))
        .await
        .map_err(|_| String::from("无法保存下载文件"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_rejects_unsafe_file_names() {
        assert_eq!(sanitize_file_name("report.md").as_deref(), Ok("report.md"));
        assert_eq!(
            sanitize_file_name(".env.example").as_deref(),
            Ok(".env.example")
        );
        assert_eq!(sanitize_file_name(".gitignore").as_deref(), Ok(".gitignore"));
        assert_eq!(
            sanitize_file_name("  my summary (1).pdf  ").as_deref(),
            Ok("my summary (1).pdf")
        );
        let too_long = "a".repeat(256);
        for invalid in [
            "",
            "   ",
            ".",
            "..",
            "../secret.txt",
            "dir/file.txt",
            "dir\\file.txt",
            "bad:name.txt",
            "line\nbreak.txt",
            "null\0byte.txt",
            too_long.as_str(),
        ] {
            assert!(sanitize_file_name(invalid).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn decodes_valid_base64_and_rejects_malformed_input() {
        assert_eq!(decode_base64(""), Ok(Vec::new()));
        assert_eq!(decode_base64("SGVsbG8="), Ok(b"Hello".to_vec()));
        assert_eq!(decode_base64("SGVs\nbG8h"), Ok(b"Hello!".to_vec()));
        assert_eq!(decode_base64("YQ=="), Ok(b"a".to_vec()));
        for invalid in ["abc", "SGVs=G8=", "SGVsbG8*", "SGVsbG=="] {
            assert!(decode_base64(invalid).is_err(), "{invalid:?}");
        }
    }

    #[test]
    fn writes_atomically_and_deduplicates_existing_files() {
        let dir = std::env::temp_dir().join(format!("hachimi-dl-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let first = save_to_dir(&dir, "report.md", "Zmlyc3Q=").unwrap();
        let second = save_to_dir(&dir, "report.md", "c2Vjb25k").unwrap();
        let third = save_to_dir(&dir, "README", "dGhpcmQ=").unwrap();
        let fourth = save_to_dir(&dir, "README", "Zm91cnRo").unwrap();
        let fifth = save_to_dir(&dir, ".env.example", "Rk9PPTE=").unwrap();
        let sixth = save_to_dir(&dir, ".env.example", "Rk9PMj0y").unwrap();
        let seventh = save_to_dir(&dir, ".gitignore", "bm9kZV9tb2R1bGVzLw==").unwrap();
        let eighth = save_to_dir(&dir, ".gitignore", "ZGlzdC8=").unwrap();
        assert_eq!(Path::new(&first).file_name().unwrap(), "report.md");
        assert_eq!(Path::new(&second).file_name().unwrap(), "report (1).md");
        assert_eq!(Path::new(&third).file_name().unwrap(), "README");
        assert_eq!(Path::new(&fourth).file_name().unwrap(), "README (1)");
        assert_eq!(Path::new(&fifth).file_name().unwrap(), ".env.example");
        assert_eq!(Path::new(&sixth).file_name().unwrap(), ".env (1).example");
        assert_eq!(Path::new(&seventh).file_name().unwrap(), ".gitignore");
        assert_eq!(Path::new(&eighth).file_name().unwrap(), ".gitignore (1)");
        assert_eq!(fs::read(&first).unwrap(), b"first");
        assert_eq!(fs::read(&second).unwrap(), b"second");
        assert_eq!(fs::read(&fourth).unwrap(), b"fourth");
        assert_eq!(fs::read(&fifth).unwrap(), b"FOO=1");
        assert_eq!(fs::read(&sixth).unwrap(), b"FOO2=2");
        assert_eq!(fs::read(&seventh).unwrap(), b"node_modules/");
        assert_eq!(fs::read(&eighth).unwrap(), b"dist/");
        let _ = fs::remove_dir_all(&dir);
    }
}
