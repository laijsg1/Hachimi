use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

const SERVICE: &str = "local.hachimi.desktop";
const ACCOUNT: &str = "gateway";
const ITEM_NOT_FOUND: i32 = -25300;

#[tauri::command]
async fn read_bearer() -> Result<Option<String>, &'static str> {
    match get_generic_password(SERVICE, ACCOUNT) {
        Ok(value) => String::from_utf8(value).map(Some).map_err(|_| "Keychain 内容无效"),
        Err(error) if error.code() == ITEM_NOT_FOUND => Ok(None),
        Err(_) => Err("无法读取 Keychain"),
    }
}

#[tauri::command]
async fn write_bearer(value: String) -> Result<(), &'static str> {
    if value.is_empty() {
        return match delete_generic_password(SERVICE, ACCOUNT) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == ITEM_NOT_FOUND => Ok(()),
            Err(_) => Err("无法删除 Keychain 凭据"),
        };
    }
    set_generic_password(SERVICE, ACCOUNT, value.as_bytes()).map_err(|_| "无法保存 Keychain 凭据")
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![read_bearer, write_bearer])
        .run(tauri::generate_context!())
        .expect("Hachimi 无法启动");
}
