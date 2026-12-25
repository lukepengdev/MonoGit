use std::sync::atomic::{AtomicBool, Ordering};

#[cfg(target_os = "macos")]
use tauri::menu::AboutMetadata;
#[cfg(target_os = "macos")]
use tauri::menu::{Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, CloseRequestApi, Emitter, Manager};

use crate::db::Database;
use crate::i18n::AppLocale;
use crate::AppState;

pub const MAIN_WINDOW_LABEL: &str = "main";
pub const TRAY_ICON_ID: &str = "monogit-tray";
pub const TRAY_SHOW_ID: &str = "tray_show_window";
pub const TRAY_HIDE_ID: &str = "tray_hide_window";
pub const TRAY_SETTINGS_ID: &str = "tray_open_settings";
pub const APP_SETTINGS_ID: &str = "app_open_settings";
pub const APP_CHECK_UPDATE_ID: &str = "app_check_update";
pub const TRAY_QUIT_ID: &str = "tray_quit";
pub const FLUSH_DRAFTS_EVENT: &str = "monogit://flush-drafts";
pub const OPEN_SETTINGS_EVENT: &str = "monogit://open-settings";
pub const OPEN_UPDATER_EVENT: &str = "monogit://open-updater";

pub const KEY_CLOSE_TO_TRAY: &str = "monogit.desktop.closeToTray";
pub const KEY_HIDE_DOCK_WHEN_CLOSED: &str = "monogit.desktop.hideDockWhenClosed";

/// 无锁桌面窗口关闭与后台驻留行为状态，由 SQLite `app_kv` 初始化并在 KV 变更时实时同步。
pub struct DesktopBehavior {
    close_to_tray: AtomicBool,
    hide_dock_when_closed: AtomicBool,
    is_quitting: AtomicBool,
}

impl DesktopBehavior {
    pub fn parse_bool_pref(raw: Option<&str>, default: bool) -> bool {
        match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("true" | "1") => true,
            Some("false" | "0") => false,
            _ => default,
        }
    }

    pub fn from_db(db: &Database) -> Self {
        let close_raw = db
            .kv_get(KEY_CLOSE_TO_TRAY)
            .ok()
            .flatten()
            .map(|entry| entry.value);
        let hide_dock_raw = db
            .kv_get(KEY_HIDE_DOCK_WHEN_CLOSED)
            .ok()
            .flatten()
            .map(|entry| entry.value);

        Self {
            close_to_tray: AtomicBool::new(Self::parse_bool_pref(close_raw.as_deref(), true)),
            hide_dock_when_closed: AtomicBool::new(Self::parse_bool_pref(
                hide_dock_raw.as_deref(),
                false,
            )),
            is_quitting: AtomicBool::new(false),
        }
    }

    pub fn sync_kv(&self, key: &str, value: Option<&str>) {
        match key {
            KEY_CLOSE_TO_TRAY => {
                self.close_to_tray
                    .store(Self::parse_bool_pref(value, true), Ordering::Release);
            }
            KEY_HIDE_DOCK_WHEN_CLOSED => {
                self.hide_dock_when_closed
                    .store(Self::parse_bool_pref(value, false), Ordering::Release);
            }
            _ => {}
        }
    }

    pub fn should_hide_on_close(&self) -> bool {
        !self.is_quitting.load(Ordering::Acquire) && self.close_to_tray.load(Ordering::Acquire)
    }

    pub fn should_hide_dock_when_closed(&self) -> bool {
        self.hide_dock_when_closed.load(Ordering::Acquire)
    }

    pub fn mark_quitting(&self) {
        self.is_quitting.store(true, Ordering::Release);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayClickAction {
    Show,
    Hide,
}

/// 左键点击状态栏图标时的切换决策：仅当主窗口当前可见、未最小化且处于聚焦状态时收起隐藏，其余情况均显示并置顶聚焦。
pub fn decide_tray_left_click(
    is_visible: bool,
    is_minimized: bool,
    is_focused: bool,
) -> TrayClickAction {
    if is_visible && !is_minimized && is_focused {
        TrayClickAction::Hide
    } else {
        TrayClickAction::Show
    }
}

struct TrayMenuState<R: tauri::Runtime = tauri::Wry> {
    _menu: Menu<R>,
    show_item: MenuItem<R>,
    hide_item: MenuItem<R>,
    settings_item: MenuItem<R>,
    quit_item: MenuItem<R>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrayLabels {
    pub show: &'static str,
    pub hide: &'static str,
    pub settings: &'static str,
    pub quit: &'static str,
}

pub fn tray_labels(locale: AppLocale) -> TrayLabels {
    match locale {
        AppLocale::ZhCn => TrayLabels {
            show: "显示主窗口",
            hide: "隐藏主窗口",
            settings: "设置…",
            quit: "退出 MonoGit",
        },
        AppLocale::En => TrayLabels {
            show: "Show Main Window",
            hide: "Hide Main Window",
            settings: "Settings…",
            quit: "Quit MonoGit",
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AppMenuLabels {
    pub about: &'static str,
    pub check_updates: &'static str,
    pub settings: &'static str,
    pub services: &'static str,
    pub hide: &'static str,
    pub hide_others: &'static str,
    pub show_all: &'static str,
    pub quit: &'static str,
    pub file: &'static str,
    pub close_window: &'static str,
    pub edit: &'static str,
    pub undo: &'static str,
    pub redo: &'static str,
    pub cut: &'static str,
    pub copy: &'static str,
    pub paste: &'static str,
    pub select_all: &'static str,
    pub view: &'static str,
    pub fullscreen: &'static str,
    pub window: &'static str,
    pub minimize: &'static str,
    pub zoom: &'static str,
    pub help: &'static str,
}

pub fn app_menu_labels(locale: AppLocale) -> AppMenuLabels {
    match locale {
        AppLocale::ZhCn => AppMenuLabels {
            about: "关于 MonoGit",
            check_updates: "检查更新…",
            settings: "设置…",
            services: "服务",
            hide: "隐藏 MonoGit",
            hide_others: "隐藏其他",
            show_all: "全部显示",
            quit: "退出 MonoGit",
            file: "文件",
            close_window: "关闭窗口",
            edit: "编辑",
            undo: "撤销",
            redo: "重做",
            cut: "剪切",
            copy: "复制",
            paste: "粘贴",
            select_all: "全选",
            view: "视图",
            fullscreen: "进入全屏",
            window: "窗口",
            minimize: "最小化",
            zoom: "缩放",
            help: "帮助",
        },
        AppLocale::En => AppMenuLabels {
            about: "About MonoGit",
            check_updates: "Check for Updates…",
            settings: "Settings…",
            services: "Services",
            hide: "Hide MonoGit",
            hide_others: "Hide Others",
            show_all: "Show All",
            quit: "Quit MonoGit",
            file: "File",
            close_window: "Close Window",
            edit: "Edit",
            undo: "Undo",
            redo: "Redo",
            cut: "Cut",
            copy: "Copy",
            paste: "Paste",
            select_all: "Select All",
            view: "View",
            fullscreen: "Enter Full Screen",
            window: "Window",
            minimize: "Minimize",
            zoom: "Zoom",
            help: "Help",
        },
    }
}

#[cfg(target_os = "macos")]
fn build_app_menu(app: &AppHandle, locale: AppLocale) -> tauri::Result<Menu<tauri::Wry>> {
    let labels = app_menu_labels(locale);
    let pkg_info = app.package_info();
    let config = app.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };

    let app_submenu = Submenu::with_items(
        app,
        pkg_info.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app, Some(labels.about), Some(about_metadata))?,
            &MenuItem::with_id(app, APP_CHECK_UPDATE_ID, labels.check_updates, true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, APP_SETTINGS_ID, labels.settings, true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, Some(labels.services))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some(labels.hide))?,
            &PredefinedMenuItem::hide_others(app, Some(labels.hide_others))?,
            &PredefinedMenuItem::show_all(app, Some(labels.show_all))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some(labels.quit))?,
        ],
    )?;

    let file_submenu = Submenu::with_items(
        app,
        labels.file,
        true,
        &[&PredefinedMenuItem::close_window(
            app,
            Some(labels.close_window),
        )?],
    )?;

    let edit_submenu = Submenu::with_items(
        app,
        labels.edit,
        true,
        &[
            &PredefinedMenuItem::undo(app, Some(labels.undo))?,
            &PredefinedMenuItem::redo(app, Some(labels.redo))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, Some(labels.cut))?,
            &PredefinedMenuItem::copy(app, Some(labels.copy))?,
            &PredefinedMenuItem::paste(app, Some(labels.paste))?,
            &PredefinedMenuItem::select_all(app, Some(labels.select_all))?,
        ],
    )?;

    let view_submenu = Submenu::with_items(
        app,
        labels.view,
        true,
        &[&PredefinedMenuItem::fullscreen(
            app,
            Some(labels.fullscreen),
        )?],
    )?;

    let window_submenu = Submenu::with_id_and_items(
        app,
        WINDOW_SUBMENU_ID,
        labels.window,
        true,
        &[
            &PredefinedMenuItem::minimize(app, Some(labels.minimize))?,
            &PredefinedMenuItem::maximize(app, Some(labels.zoom))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, Some(labels.close_window))?,
        ],
    )?;

    let help_submenu = Submenu::with_id_and_items(app, HELP_SUBMENU_ID, labels.help, true, &[])?;

    Menu::with_items(
        app,
        &[
            &app_submenu,
            &file_submenu,
            &edit_submenu,
            &view_submenu,
            &window_submenu,
            &help_submenu,
        ],
    )
}

pub fn init_app_menu(app: &tauri::App) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    {
        let locale = app
            .try_state::<AppState>()
            .map(|s| s.locale.current())
            .unwrap_or(AppLocale::ZhCn);
        let menu = build_app_menu(app.handle(), locale)?;
        app.set_menu(menu)?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Ok(())
}

pub fn update_tray_locale(app: &AppHandle, locale: AppLocale) {
    if let Some(menu_state) = app.try_state::<TrayMenuState>() {
        let labels = tray_labels(locale);
        let _ = menu_state.show_item.set_text(labels.show);
        let _ = menu_state.hide_item.set_text(labels.hide);
        let _ = menu_state.settings_item.set_text(labels.settings);
        let _ = menu_state.quit_item.set_text(labels.quit);
    }

    #[cfg(target_os = "macos")]
    if let Ok(menu) = build_app_menu(app, locale) {
        let _ = app.set_menu(menu);
    }
}

pub fn update_tray_settings_accelerator(app: &AppHandle, accelerator: Option<&str>) {
    if let Some(menu_state) = app.try_state::<TrayMenuState>() {
        let _ = menu_state.settings_item.set_accelerator(accelerator);
    }
}

pub fn init_tray(app: &tauri::App) -> tauri::Result<()> {
    let locale = app
        .try_state::<AppState>()
        .map(|s| s.locale.current())
        .unwrap_or(AppLocale::ZhCn);
    let labels = tray_labels(locale);

    let show_item = MenuItem::with_id(app, TRAY_SHOW_ID, labels.show, true, None::<&str>)?;
    let hide_item = MenuItem::with_id(app, TRAY_HIDE_ID, labels.hide, true, None::<&str>)?;
    let sep_actions = PredefinedMenuItem::separator(app)?;
    let settings_item = MenuItem::with_id(
        app,
        TRAY_SETTINGS_ID,
        labels.settings,
        true,
        Some("CmdOrCtrl+,"),
    )?;
    let sep_quit = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(
        app,
        TRAY_QUIT_ID,
        labels.quit,
        true,
        Some("CmdOrCtrl+Q"),
    )?;

    let menu = Menu::with_items(
        app,
        &[
            &show_item,
            &hide_item,
            &sep_actions,
            &settings_item,
            &sep_quit,
            &quit_item,
        ],
    )?;

    let builder = TrayIconBuilder::with_id(TRAY_ICON_ID);

    #[cfg(target_os = "macos")]
    let builder = builder.icon_templated(tauri::include_image!("icons/tray-icon.png"));

    #[cfg(not(target_os = "macos"))]
    let builder = if let Some(icon) = app.default_window_icon().cloned() {
        builder.icon(icon)
    } else {
        builder.icon(tauri::include_image!("icons/tray-icon.png"))
    };

    builder
        .tooltip("MonoGit")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            TRAY_SHOW_ID => show_main_window(app),
            TRAY_HIDE_ID => hide_main_window(app),
            TRAY_SETTINGS_ID | APP_SETTINGS_ID => open_settings(app),
            APP_CHECK_UPDATE_ID => open_updater(app),
            TRAY_QUIT_ID => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        })
        .build(app)?;

    app.manage(TrayMenuState {
        _menu: menu,
        show_item,
        hide_item,
        settings_item,
        quit_item,
    });

    Ok(())
}

fn sync_hide_menu_enabled(app: &AppHandle, visible: bool) {
    if let Some(menu_state) = app.try_state::<TrayMenuState>() {
        let _ = menu_state.hide_item.set_enabled(visible);
    }
}

pub fn show_main_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
    }

    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        let _ = window.set_focus();
    }

    if let Some(state) = app.try_state::<AppState>() {
        state.watcher.set_window_visible(app, true);
        state.auto_fetch.set_window_visible(true);
    }

    sync_hide_menu_enabled(app, true);
}

pub fn open_settings(app: &AppHandle) {
    show_main_window(app);
    let _ = app.emit_to(MAIN_WINDOW_LABEL, OPEN_SETTINGS_EVENT, ());
}

pub fn open_updater(app: &AppHandle) {
    show_main_window(app);
    let _ = app.emit_to(MAIN_WINDOW_LABEL, OPEN_UPDATER_EVENT, ());
}

pub fn hide_main_window(app: &AppHandle) {
    let _ = app.emit_to(MAIN_WINDOW_LABEL, FLUSH_DRAFTS_EVENT, ());
    if let Some(state) = app.try_state::<AppState>() {
        state.watcher.set_window_visible(app, false);
        state.auto_fetch.set_window_visible(false);
    }

    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.hide();
    }

    sync_hide_menu_enabled(app, false);

    #[cfg(target_os = "macos")]
    if app
        .try_state::<AppState>()
        .is_some_and(|state| state.desktop_behavior.should_hide_dock_when_closed())
    {
        let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }
}

pub fn toggle_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };

    let is_visible = window.is_visible().unwrap_or(false);
    let is_minimized = window.is_minimized().unwrap_or(false);
    let is_focused = window.is_focused().unwrap_or(false);

    match decide_tray_left_click(is_visible, is_minimized, is_focused) {
        TrayClickAction::Hide => hide_main_window(app),
        TrayClickAction::Show => show_main_window(app),
    }
}

pub fn quit_app(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.desktop_behavior.mark_quitting();
    }
    let _ = app.emit_to(MAIN_WINDOW_LABEL, FLUSH_DRAFTS_EVENT, ());
    app.exit(0);
}

pub fn handle_main_window_close_requested(app: &AppHandle, api: &CloseRequestApi) {
    let should_hide = app
        .try_state::<AppState>()
        .is_some_and(|state| state.desktop_behavior.should_hide_on_close());

    if should_hide {
        api.prevent_close();
        hide_main_window(app);
    } else {
        let _ = app.emit_to(MAIN_WINDOW_LABEL, FLUSH_DRAFTS_EVENT, ());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_bool_pref_handles_valid_and_fallback_values() {
        assert!(DesktopBehavior::parse_bool_pref(Some("true"), false));
        assert!(DesktopBehavior::parse_bool_pref(Some(" TRUE "), false));
        assert!(DesktopBehavior::parse_bool_pref(Some("1"), false));
        assert!(!DesktopBehavior::parse_bool_pref(Some("false"), true));
        assert!(!DesktopBehavior::parse_bool_pref(Some(" False "), true));
        assert!(!DesktopBehavior::parse_bool_pref(Some("0"), true));
        assert!(DesktopBehavior::parse_bool_pref(None, true));
        assert!(!DesktopBehavior::parse_bool_pref(None, false));
        assert!(DesktopBehavior::parse_bool_pref(Some("invalid"), true));
        assert!(!DesktopBehavior::parse_bool_pref(Some(""), false));
    }

    #[test]
    fn desktop_behavior_loads_from_db_and_syncs_kv_updates() {
        let db = Database::open_in_memory().unwrap();
        let default_behavior = DesktopBehavior::from_db(&db);
        assert!(default_behavior.should_hide_on_close());
        assert!(!default_behavior.should_hide_dock_when_closed());

        db.kv_set(KEY_CLOSE_TO_TRAY, "false", true).unwrap();
        db.kv_set(KEY_HIDE_DOCK_WHEN_CLOSED, "true", true).unwrap();
        let loaded = DesktopBehavior::from_db(&db);
        assert!(!loaded.should_hide_on_close());
        assert!(loaded.should_hide_dock_when_closed());

        loaded.sync_kv("unrelated.key", Some("false"));
        assert!(!loaded.should_hide_on_close());
        assert!(loaded.should_hide_dock_when_closed());

        loaded.sync_kv(KEY_CLOSE_TO_TRAY, Some("true"));
        loaded.sync_kv(KEY_HIDE_DOCK_WHEN_CLOSED, None);
        assert!(loaded.should_hide_on_close());
        assert!(!loaded.should_hide_dock_when_closed());

        loaded.mark_quitting();
        assert!(!loaded.should_hide_on_close());
    }

    #[test]
    fn decide_tray_left_click_toggles_only_when_visible_unminimized_and_focused() {
        assert_eq!(
            decide_tray_left_click(true, false, true),
            TrayClickAction::Hide
        );
        assert_eq!(
            decide_tray_left_click(true, false, false),
            TrayClickAction::Show
        );
        assert_eq!(
            decide_tray_left_click(true, true, true),
            TrayClickAction::Show
        );
        assert_eq!(
            decide_tray_left_click(false, false, false),
            TrayClickAction::Show
        );
        assert_eq!(
            decide_tray_left_click(false, false, true),
            TrayClickAction::Show
        );
    }

    #[test]
    fn tray_labels_returns_localized_menu_strings() {
        assert_eq!(
            tray_labels(AppLocale::ZhCn),
            TrayLabels {
                show: "显示主窗口",
                hide: "隐藏主窗口",
                settings: "设置…",
                quit: "退出 MonoGit",
            }
        );
        assert_eq!(
            tray_labels(AppLocale::En),
            TrayLabels {
                show: "Show Main Window",
                hide: "Hide Main Window",
                settings: "Settings…",
                quit: "Quit MonoGit",
            }
        );
    }

    #[test]
    fn app_menu_labels_returns_localized_menu_strings() {
        let zh = app_menu_labels(AppLocale::ZhCn);
        assert_eq!(zh.check_updates, "检查更新…");
        assert_eq!(zh.settings, "设置…");
        assert_eq!(zh.file, "文件");
        assert_eq!(zh.edit, "编辑");
        assert_eq!(zh.window, "窗口");

        let en = app_menu_labels(AppLocale::En);
        assert_eq!(en.check_updates, "Check for Updates…");
        assert_eq!(en.settings, "Settings…");
        assert_eq!(en.file, "File");
        assert_eq!(en.edit, "Edit");
        assert_eq!(en.window, "Window");
    }
}
