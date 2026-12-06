use std::env;
use std::sync::RwLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Locale {
    ZhCn,
    En,
}

impl Locale {
    pub fn parse(raw: &str) -> Self {
        let normalized = raw.trim().replace('_', "-").to_ascii_lowercase();
        let primary = normalized.split(['-', '.', '@']).next().unwrap_or("");
        if primary == "zh" {
            Locale::ZhCn
        } else {
            Locale::En
        }
    }

    fn from_env_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        for key in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Some(value) = lookup(key) {
                let trimmed = value.trim();
                if trimmed.is_empty() || trimmed == "C" || trimmed == "POSIX" {
                    continue;
                }
                return Self::parse(trimmed);
            }
        }
        Locale::En
    }

    pub fn from_env() -> Self {
        Self::from_env_lookup(|key| env::var(key).ok())
    }

    pub fn pick<'a>(self, zh: &'a str, en: &'a str) -> &'a str {
        match self {
            Locale::ZhCn => zh,
            Locale::En => en,
        }
    }
}

pub struct LocaleState(RwLock<Locale>);

impl Default for LocaleState {
    fn default() -> Self {
        Self(RwLock::new(Locale::from_env()))
    }
}

impl LocaleState {
    pub fn current(&self) -> Locale {
        *self.0.read().unwrap_or_else(|error| error.into_inner())
    }

    pub fn set(&self, locale: Locale) {
        *self.0.write().unwrap_or_else(|error| error.into_inner()) = locale;
    }
}

#[tauri::command]
pub fn set_locale(state: tauri::State<'_, LocaleState>, locale: String) {
    state.set(Locale::parse(&locale));
}

#[cfg(test)]
mod tests {
    use super::{Locale, LocaleState};
    use std::sync::RwLock;

    #[test]
    fn parses_supported_and_fallback_locales() {
        for zh in [
            "zh-CN",
            "zh-TW",
            "zh_HK.UTF-8",
            "zh-Hans",
            "zh.UTF-8",
            "  ZH_sg  ",
            "zh",
        ] {
            assert_eq!(Locale::parse(zh), Locale::ZhCn, "{zh:?}");
        }

        for en in ["en", "en-US", "en_GB.UTF-8", "ja-JP", "fr-FR", "", "   ", "C", "POSIX"] {
            assert_eq!(Locale::parse(en), Locale::En, "{en:?}");
        }
    }

    #[test]
    fn picks_localized_text() {
        assert_eq!(Locale::ZhCn.pick("中文", "English"), "中文");
        assert_eq!(Locale::En.pick("中文", "English"), "English");
    }

    #[test]
    fn reads_locale_from_env_with_precedence_and_c_posix_skip() {
        let resolved = Locale::from_env_lookup(|key| match key {
            "LC_ALL" => Some("zh_CN.UTF-8".into()),
            "LC_MESSAGES" => Some("en_US.UTF-8".into()),
            "LANG" => Some("en_GB.UTF-8".into()),
            _ => None,
        });
        assert_eq!(resolved, Locale::ZhCn);

        let skipped = Locale::from_env_lookup(|key| match key {
            "LC_ALL" => Some("C".into()),
            "LC_MESSAGES" => Some("POSIX".into()),
            "LANG" => Some("zh-TW".into()),
            _ => None,
        });
        assert_eq!(skipped, Locale::ZhCn);

        let empty_skipped = Locale::from_env_lookup(|key| match key {
            "LC_ALL" => Some("   ".into()),
            "LC_MESSAGES" => Some("ja_JP.UTF-8".into()),
            _ => None,
        });
        assert_eq!(empty_skipped, Locale::En);

        assert_eq!(Locale::from_env_lookup(|_| None), Locale::En);
    }

    #[test]
    fn state_gets_and_sets_locale_and_recovers_from_poison() {
        let state = LocaleState(RwLock::new(Locale::En));
        assert_eq!(state.current(), Locale::En);

        state.set(Locale::ZhCn);
        assert_eq!(state.current(), Locale::ZhCn);

        state.set(Locale::En);
        assert_eq!(state.current(), Locale::En);

        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = state.0.write().unwrap();
            panic!("poison lock");
        }));
        assert_eq!(state.current(), Locale::En);
        state.set(Locale::ZhCn);
        assert_eq!(state.current(), Locale::ZhCn);
    }
}
