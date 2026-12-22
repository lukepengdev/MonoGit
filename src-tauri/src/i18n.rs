use std::sync::atomic::{AtomicU8, Ordering};

use crate::db::Database;

pub const KEY_LOCALE: &str = "monogit.locale";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum AppLocale {
    ZhCn = 0,
    En = 1,
}

impl AppLocale {
    pub fn from_u8(val: u8) -> Self {
        match val {
            1 => Self::En,
            _ => Self::ZhCn,
        }
    }
}

pub struct LocaleState(AtomicU8);

impl Default for LocaleState {
    fn default() -> Self {
        Self::new(AppLocale::ZhCn)
    }
}

impl LocaleState {
    pub fn new(locale: AppLocale) -> Self {
        Self(AtomicU8::new(locale as u8))
    }

    pub fn from_db(db: &Database) -> Self {
        let raw = db.kv_get(KEY_LOCALE).ok().flatten().map(|entry| entry.value);
        let locale = match raw.as_deref().map(str::trim) {
            Some("zh-CN") => AppLocale::ZhCn,
            Some("en") => AppLocale::En,
            _ => Self::detect_system_locale(),
        };
        Self::new(locale)
    }

    pub fn current(&self) -> AppLocale {
        AppLocale::from_u8(self.0.load(Ordering::Acquire))
    }

    pub fn set(&self, locale: AppLocale) {
        self.0.store(locale as u8, Ordering::Release);
    }

    pub fn sync_kv(&self, key: &str, value: Option<&str>) {
        if key != KEY_LOCALE {
            return;
        }
        let next = match value.map(str::trim) {
            Some("zh-CN") => AppLocale::ZhCn,
            Some("en") => AppLocale::En,
            Some("system") | None => Self::detect_system_locale(),
            Some(other) => Self::parse_locale(other).unwrap_or_else(Self::detect_system_locale),
        };
        self.set(next);
    }

    pub fn parse_locale(raw: &str) -> Option<AppLocale> {
        let norm = raw.trim().to_ascii_lowercase();
        if norm.is_empty() {
            return None;
        }
        if norm == "zh" || norm.starts_with("zh-") || norm.starts_with("zh_") {
            return Some(AppLocale::ZhCn);
        }
        if norm == "en" || norm.starts_with("en-") || norm.starts_with("en_") {
            return Some(AppLocale::En);
        }
        None
    }

    pub fn detect_system_locale() -> AppLocale {
        for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(val) = std::env::var(var) {
                let norm = val.trim().to_ascii_lowercase();
                if norm.is_empty() || norm == "c" || norm == "posix" {
                    continue;
                }
                if norm == "zh" || norm.starts_with("zh_") || norm.starts_with("zh-") {
                    return AppLocale::ZhCn;
                }
                return AppLocale::En;
            }
        }
        AppLocale::En
    }
}

pub fn pick<'a>(locale: AppLocale, zh: &'a str, en: &'a str) -> &'a str {
    match locale {
        AppLocale::ZhCn => zh,
        AppLocale::En => en,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_locale_recognizes_zh_en_and_rejects_unknown() {
        assert_eq!(LocaleState::parse_locale("zh-CN"), Some(AppLocale::ZhCn));
        assert_eq!(LocaleState::parse_locale("zh_Hans"), Some(AppLocale::ZhCn));
        assert_eq!(LocaleState::parse_locale("ZH"), Some(AppLocale::ZhCn));
        assert_eq!(LocaleState::parse_locale("en"), Some(AppLocale::En));
        assert_eq!(LocaleState::parse_locale("en-US"), Some(AppLocale::En));
        assert_eq!(LocaleState::parse_locale("fr"), None);
        assert_eq!(LocaleState::parse_locale("  "), None);
    }

    #[test]
    fn pick_selects_matching_language_copy() {
        assert_eq!(pick(AppLocale::ZhCn, "中文", "English"), "中文");
        assert_eq!(pick(AppLocale::En, "中文", "English"), "English");
    }

    #[test]
    fn locale_state_from_db_and_sync_kv_handle_explicit_locales() {
        let db = Database::open_in_memory().unwrap();
        db.kv_set(KEY_LOCALE, "en", true).unwrap();
        let state = LocaleState::from_db(&db);
        assert_eq!(state.current(), AppLocale::En);

        state.sync_kv("unrelated.key", Some("zh-CN"));
        assert_eq!(state.current(), AppLocale::En);

        state.sync_kv(KEY_LOCALE, Some("zh-CN"));
        assert_eq!(state.current(), AppLocale::ZhCn);

        state.sync_kv(KEY_LOCALE, Some("en"));
        assert_eq!(state.current(), AppLocale::En);
    }
}
