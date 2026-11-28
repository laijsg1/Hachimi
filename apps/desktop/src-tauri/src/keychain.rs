#[cfg(target_os = "macos")]
use security_framework::passwords::{
    delete_generic_password, get_generic_password, set_generic_password,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

const LEGACY: &str = "gateway";
const REMOTE: &str = "remote_profile";
#[cfg(target_os = "macos")]
const SERVICE: &str = "local.hachimi.desktop";
#[cfg(target_os = "macos")]
const ITEM_NOT_FOUND: i32 = -25300;
#[cfg(not(target_os = "macos"))]
const KEYCHAIN_UNAVAILABLE: &str = "当前平台没有 macOS Keychain";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Role {
    Owner,
    Device,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteProfile {
    origin: String,
    device_id: String,
    bearer: String,
    label: String,
    role: Role,
}

#[cfg(target_os = "macos")]
fn read(account: &str) -> Result<Option<Vec<u8>>, &'static str> {
    match get_generic_password(SERVICE, account) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
        Err(_) => Err("无法读取 Keychain"),
    }
}

#[cfg(target_os = "macos")]
fn write(account: &str, value: &[u8]) -> Result<(), &'static str> {
    set_generic_password(SERVICE, account, value).map_err(|_| "无法保存 Keychain 凭据")
}

#[cfg(target_os = "macos")]
fn delete(account: &str) -> Result<(), &'static str> {
    match delete_generic_password(SERVICE, account) {
        Ok(()) => Ok(()),
        Err(error) if error.code() == ITEM_NOT_FOUND => Ok(()),
        Err(_) => Err("无法删除 Keychain 凭据"),
    }
}

#[cfg(not(target_os = "macos"))]
fn read(_account: &str) -> Result<Option<Vec<u8>>, &'static str> {
    Err(KEYCHAIN_UNAVAILABLE)
}

#[cfg(not(target_os = "macos"))]
fn write(_account: &str, _value: &[u8]) -> Result<(), &'static str> {
    Err(KEYCHAIN_UNAVAILABLE)
}

#[cfg(not(target_os = "macos"))]
fn delete(_account: &str) -> Result<(), &'static str> {
    Err(KEYCHAIN_UNAVAILABLE)
}

#[tauri::command]
pub async fn read_bearer() -> Result<Option<String>, &'static str> {
    read(LEGACY)?
        .map(|value| String::from_utf8(value).map_err(|_| "Keychain 内容无效"))
        .transpose()
}

#[tauri::command]
pub async fn write_bearer(value: String) -> Result<(), &'static str> {
    if value.is_empty() {
        return delete(LEGACY);
    }
    write(LEGACY, value.as_bytes())
}

#[tauri::command]
pub async fn read_remote_profile() -> Result<Option<RemoteProfile>, &'static str> {
    read(REMOTE)?
        .map(|value| serde_json::from_slice(&value).map_err(|_| "Keychain 配对凭据无效"))
        .transpose()
}

#[tauri::command]
pub async fn write_remote_profile(profile: RemoteProfile) -> Result<(), &'static str> {
    let value = serde_json::to_vec(&profile).map_err(|_| "Keychain 配对凭据无效")?;
    write(REMOTE, &value)
}

#[tauri::command]
pub async fn delete_remote_profile() -> Result<(), &'static str> {
    delete(REMOTE)
}

fn random_bytes() -> io::Result<[u8; 32]> {
    let mut bytes = [0; 32];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes)
}

fn hex(bytes: [u8; 32]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn vault_key(bytes: [u8; 32]) -> String {
    let alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut value = String::with_capacity(44);
    for chunk in bytes.chunks(3) {
        let a = chunk[0];
        let b = chunk.get(1).copied().unwrap_or(0);
        let c = chunk.get(2).copied().unwrap_or(0);
        value.push(alphabet[(a >> 2) as usize] as char);
        value.push(alphabet[((a & 3) << 4 | b >> 4) as usize] as char);
        value.push(alphabet[((b & 15) << 2 | c >> 6) as usize] as char);
        value.push(if chunk.len() == 3 { alphabet[(c & 63) as usize] as char } else { '=' });
    }
    value
}

pub fn ensure_vault_keys(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => (),
        Err(error) => return Err(error),
    }
    let temp = path.with_extension(format!("{}.tmp", hex(random_bytes()?)));
    let content = json!({ "currentKeyId": "local", "keys": { "local": vault_key(random_bytes()?) } });
    let mut file = OpenOptions::new().mode(0o600).write(true).create_new(true).open(&temp)?;
    let result = file.write_all(content.to_string().as_bytes()).and_then(|()| file.sync_all())
        .and_then(|()| match fs::hard_link(&temp, path) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            result => result,
        });
    let cleanup = fs::remove_file(temp);
    result.and(cleanup)
}

pub fn gateway_token() -> io::Result<String> {
    random_bytes().map(hex)
}
