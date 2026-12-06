use crate::i18n::LocaleState;
use crate::network::valid_https_url;
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppUpdateInfo {
    pub configured: bool,
    pub available: bool,
    pub version: Option<String>,
    pub notes: Option<String>,
}

fn is_valid_https_endpoint(value: &Value) -> bool {
    value
        .as_str()
        .map(str::trim)
        .is_some_and(valid_https_url)
}

pub fn is_updater_plugin_value(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    let has_pubkey = obj
        .get("pubkey")
        .and_then(Value::as_str)
        .is_some_and(|key| !key.trim().is_empty());
    let has_https_endpoints = obj
        .get("endpoints")
        .and_then(Value::as_array)
        .is_some_and(|endpoints| {
            !endpoints.is_empty() && endpoints.iter().all(is_valid_https_endpoint)
        });
    has_pubkey && has_https_endpoints
}

pub fn is_configured(config: &tauri::Config) -> bool {
    config
        .plugins
        .0
        .get("updater")
        .is_some_and(is_updater_plugin_value)
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    locale_state: tauri::State<'_, LocaleState>,
) -> Result<AppUpdateInfo, String> {
    let locale = locale_state.current();
    if !is_configured(app.config()) {
        return Ok(AppUpdateInfo {
            configured: false,
            available: false,
            version: None,
            notes: None,
        });
    }
    let updater = app
        .updater()
        .map_err(|_| locale.pick("自动更新尚未就绪", "Updater is unavailable"))?;
    let update = updater.check().await.map_err(|err| {
        format!(
            "{}: {err}",
            locale.pick("检查更新失败", "Failed to check for updates")
        )
    })?;
    Ok(match update {
        Some(found) => AppUpdateInfo {
            configured: true,
            available: true,
            version: Some(found.version),
            notes: found.body,
        },
        None => AppUpdateInfo {
            configured: true,
            available: false,
            version: None,
            notes: None,
        },
    })
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    locale_state: tauri::State<'_, LocaleState>,
) -> Result<(), String> {
    let locale = locale_state.current();
    if !is_configured(app.config()) {
        return Err(locale
            .pick(
                "自动更新仅在正式签名发布版中可用",
                "Updates are available in signed release builds",
            )
            .into());
    }
    let updater = app
        .updater()
        .map_err(|_| locale.pick("自动更新尚未就绪", "Updater is unavailable"))?;
    let update = updater
        .check()
        .await
        .map_err(|err| {
            format!(
                "{}: {err}",
                locale.pick("检查更新失败", "Failed to check for updates")
            )
        })?
        .ok_or_else(|| locale.pick("当前已是最新版本", "No update is available"))?;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|err| {
            format!(
                "{}: {err}",
                locale.pick("安装更新失败", "Failed to install update")
            )
        })?;
    crate::shutdown_states(&app);
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::{is_configured, is_updater_plugin_value, AppUpdateInfo};
    use serde_json::json;

    #[test]
    fn unconfigured_default_tauri_config_is_detected_cleanly() {
        let config = tauri::Config::default();
        assert!(!is_configured(&config));
    }

    #[test]
    fn updater_plugin_config_requires_non_empty_pubkey_and_https_endpoints() {
        assert!(!is_updater_plugin_value(&json!(null)));
        assert!(!is_updater_plugin_value(&json!({})));
        assert!(!is_updater_plugin_value(&json!({
            "pubkey": "   ",
            "endpoints": ["https://github.com/example/Hachimi/releases/latest/download/latest.json"]
        })));
        assert!(!is_updater_plugin_value(&json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ=",
            "endpoints": []
        })));
        assert!(!is_updater_plugin_value(&json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ=",
            "endpoints": ["http://github.com/example/latest.json"]
        })));
        assert!(!is_updater_plugin_value(&json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ=",
            "endpoints": ["https://"]
        })));
        assert!(is_updater_plugin_value(&json!({
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ=",
            "endpoints": ["https://github.com/example/Hachimi/releases/latest/download/latest.json"]
        })));
    }

    #[test]
    fn update_info_serializes_expected_camel_case_shape() {
        let info = AppUpdateInfo {
            configured: true,
            available: true,
            version: Some("0.2.0".into()),
            notes: Some("Release notes".into()),
        };
        assert_eq!(
            serde_json::to_value(info).unwrap(),
            json!({
                "configured": true,
                "available": true,
                "version": "0.2.0",
                "notes": "Release notes"
            })
        );
    }
}
