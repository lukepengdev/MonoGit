use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::git::platform::{RepoPlatformInfo, RepoPlatformKind};
use crate::i18n::{pick, AppLocale, LocaleState};

const SCHEMA_MIGRATIONS_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
);
"#;

const MIGRATION_001_INITIAL: &str = r#"
CREATE TABLE app_kv (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    is_raw INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

CREATE TABLE repositories (
    id TEXT PRIMARY KEY NOT NULL,
    path TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    head_label TEXT,
    pinned_at INTEGER,
    last_opened_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX idx_repositories_order ON repositories(pinned_at DESC, last_opened_at DESC);
"#;

const MIGRATION_002_REPO_GROUPS_AND_ORDER: &str = r#"
CREATE TABLE repo_groups (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    collapsed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

ALTER TABLE repositories ADD COLUMN group_id TEXT REFERENCES repo_groups(id) ON DELETE SET NULL;
ALTER TABLE repositories ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;

UPDATE repositories
SET sort_order = (
    SELECT COUNT(*)
    FROM repositories AS r2
    WHERE
        (r2.pinned_at IS NOT NULL) > (repositories.pinned_at IS NOT NULL)
        OR (
            (r2.pinned_at IS NOT NULL) = (repositories.pinned_at IS NOT NULL)
            AND COALESCE(r2.pinned_at, 0) > COALESCE(repositories.pinned_at, 0)
        )
        OR (
            (r2.pinned_at IS NOT NULL) = (repositories.pinned_at IS NOT NULL)
            AND COALESCE(r2.pinned_at, 0) = COALESCE(repositories.pinned_at, 0)
            AND r2.last_opened_at > repositories.last_opened_at
        )
        OR (
            (r2.pinned_at IS NOT NULL) = (repositories.pinned_at IS NOT NULL)
            AND COALESCE(r2.pinned_at, 0) = COALESCE(repositories.pinned_at, 0)
            AND r2.last_opened_at = repositories.last_opened_at
            AND (
                r2.created_at > repositories.created_at
                OR (r2.created_at = repositories.created_at AND r2.id < repositories.id)
            )
        )
);

CREATE INDEX idx_repo_groups_order ON repo_groups(sort_order ASC, created_at ASC);
CREATE INDEX idx_repositories_group_order ON repositories(group_id, sort_order ASC);
"#;

const MIGRATION_003_REPO_STATS_CACHE: &str = r#"
CREATE TABLE repo_stats_cache (
    cache_key TEXT PRIMARY KEY NOT NULL,
    repo_path TEXT NOT NULL,
    kind TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX idx_repo_stats_cache_repo ON repo_stats_cache(repo_path, kind);
"#;

const MIGRATION_004_REPO_PLATFORM: &str = r#"
ALTER TABLE repositories ADD COLUMN platform_auto_json TEXT;
ALTER TABLE repositories ADD COLUMN platform_override TEXT;
"#;

const MIGRATIONS: &[(i64, &str, &str)] = &[
    (1, "001_initial_schema", MIGRATION_001_INITIAL),
    (
        2,
        "002_repo_groups_and_order",
        MIGRATION_002_REPO_GROUPS_AND_ORDER,
    ),
    (3, "003_repo_stats_cache", MIGRATION_003_REPO_STATS_CACHE),
    (4, "004_repo_platform", MIGRATION_004_REPO_PLATFORM),
];

#[derive(Debug)]
pub enum DbError {
    Io(std::io::Error),
    Sqlite(rusqlite::Error),
    InvalidInput(String),
    LockPoisoned,
}

impl DbError {
    pub fn to_localized_string(&self, locale: AppLocale) -> String {
        match self {
            DbError::Io(err) => match locale {
                AppLocale::ZhCn => format!("数据库文件操作失败: {err}"),
                AppLocale::En => format!("Database file operation failed: {err}"),
            },
            DbError::Sqlite(err) => match locale {
                AppLocale::ZhCn => format!("SQLite 执行失败: {err}"),
                AppLocale::En => format!("SQLite execution failed: {err}"),
            },
            DbError::InvalidInput(msg) => msg.clone(),
            DbError::LockPoisoned => pick(
                locale,
                "数据库连接锁异常",
                "Database connection lock poisoned",
            )
            .to_string(),
        }
    }
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.to_localized_string(AppLocale::ZhCn))
    }
}

impl std::error::Error for DbError {}

impl From<std::io::Error> for DbError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

impl From<rusqlite::Error> for DbError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Sqlite(value)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KvEntry {
    pub value: String,
    pub is_raw: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoRecord {
    pub id: String,
    pub path: String,
    pub name: String,
    pub head_label: Option<String>,
    pub group_id: Option<String>,
    pub sort_order: i64,
    pub pinned_at: Option<i64>,
    pub last_opened_at: i64,
    pub created_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_auto: Option<RepoPlatformInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_override: Option<RepoPlatformKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoGroupRecord {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    pub collapsed: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoOrderItem {
    pub id: String,
    pub group_id: Option<String>,
    pub sort_order: i64,
    pub pinned_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedBatchImportItem {
    pub root_path: String,
    pub name: String,
    pub head_label: String,
    pub group_id: Option<String>,
    pub group_name: Option<String>,
    pub platform_auto: Option<RepoPlatformInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BatchImportDbResult {
    pub imported_repos: Vec<RepoRecord>,
    pub created_groups: Vec<RepoGroupRecord>,
    pub skipped_existing_count: usize,
}

const REPO_SELECT_COLUMNS: &str =
    "id, path, name, head_label, group_id, sort_order, pinned_at, last_opened_at, created_at, platform_auto_json, platform_override";

fn map_repo_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RepoRecord> {
    let platform_auto_json: Option<String> = row.get(9)?;
    let platform_override_raw: Option<String> = row.get(10)?;
    let platform_auto = platform_auto_json
        .as_deref()
        .and_then(|raw| serde_json::from_str::<RepoPlatformInfo>(raw).ok());
    let platform_override = platform_override_raw
        .as_deref()
        .and_then(RepoPlatformKind::parse);

    Ok(RepoRecord {
        id: row.get(0)?,
        path: row.get(1)?,
        name: row.get(2)?,
        head_label: row.get(3)?,
        group_id: row.get(4)?,
        sort_order: row.get(5)?,
        pinned_at: row.get(6)?,
        last_opened_at: row.get(7)?,
        created_at: row.get(8)?,
        platform_auto,
        platform_override,
    })
}

fn map_repo_group_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RepoGroupRecord> {
    let collapsed: i64 = row.get(3)?;
    Ok(RepoGroupRecord {
        id: row.get(0)?,
        name: row.get(1)?,
        sort_order: row.get(2)?,
        collapsed: collapsed != 0,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

pub struct Database {
    conn: Mutex<Connection>,
    db_path: String,
    data_dir: String,
    locale: Arc<LocaleState>,
}

impl Database {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, DbError> {
        let path = path.as_ref();
        let data_dir = match path.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => {
                fs::create_dir_all(parent)?;
                parent.to_string_lossy().into_owned()
            }
            _ => String::new(),
        };

        let mut conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )?;
        run_migrations(&mut conn)?;

        Ok(Self {
            conn: Mutex::new(conn),
            db_path: path.to_string_lossy().into_owned(),
            data_dir,
            locale: Arc::new(LocaleState::default()),
        })
    }

    pub fn open_in_memory() -> Result<Self, DbError> {
        let mut conn = Connection::open_in_memory()?;
        conn.execute_batch("PRAGMA foreign_keys = ON;")?;
        run_migrations(&mut conn)?;

        Ok(Self {
            conn: Mutex::new(conn),
            db_path: ":memory:".to_string(),
            data_dir: String::new(),
            locale: Arc::new(LocaleState::default()),
        })
    }

    pub fn set_locale_state(&mut self, locale: Arc<LocaleState>) {
        self.locale = locale;
    }

    pub fn locale(&self) -> AppLocale {
        self.locale.current()
    }

    pub fn db_path(&self) -> &str {
        &self.db_path
    }

    pub fn data_dir(&self) -> &str {
        &self.data_dir
    }

    fn lock_conn(&self) -> Result<MutexGuard<'_, Connection>, DbError> {
        self.conn.lock().map_err(|_| DbError::LockPoisoned)
    }

    pub fn kv_get(&self, key: &str) -> Result<Option<KvEntry>, DbError> {
        let conn = self.lock_conn()?;
        let entry = conn
            .query_row(
                "SELECT value, is_raw FROM app_kv WHERE key = ?1",
                params![key],
                |row| {
                    let value: String = row.get(0)?;
                    let is_raw: i64 = row.get(1)?;
                    Ok(KvEntry {
                        value,
                        is_raw: is_raw != 0,
                    })
                },
            )
            .optional()?;
        Ok(entry)
    }

    pub fn kv_set(&self, key: &str, value: &str, is_raw: bool) -> Result<(), DbError> {
        if key.trim().is_empty() {
            return Err(DbError::InvalidInput(
                pick(self.locale(), "配置键不能为空", "Config key cannot be empty").to_string(),
            ));
        }
        let conn = self.lock_conn()?;
        let now = now_unix_millis();
        conn.execute(
            "INSERT INTO app_kv (key, value, is_raw, updated_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(key) DO UPDATE SET
               value = excluded.value,
               is_raw = excluded.is_raw,
               updated_at = excluded.updated_at",
            params![key, value, i64::from(is_raw), now],
        )?;
        Ok(())
    }

    pub fn kv_get_all(&self) -> Result<HashMap<String, KvEntry>, DbError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare("SELECT key, value, is_raw FROM app_kv")?;
        let rows = stmt.query_map([], |row| {
            let key: String = row.get(0)?;
            let value: String = row.get(1)?;
            let is_raw: i64 = row.get(2)?;
            Ok((
                key,
                KvEntry {
                    value,
                    is_raw: is_raw != 0,
                },
            ))
        })?;

        let mut map = HashMap::new();
        for row in rows {
            let (key, entry) = row?;
            map.insert(key, entry);
        }
        Ok(map)
    }

    pub fn kv_delete(&self, key: &str) -> Result<(), DbError> {
        let conn = self.lock_conn()?;
        conn.execute("DELETE FROM app_kv WHERE key = ?1", params![key])?;
        Ok(())
    }

    pub fn repo_list(&self) -> Result<Vec<RepoRecord>, DbError> {
        let conn = self.lock_conn()?;
        let sql = format!(
            "SELECT {REPO_SELECT_COLUMNS}
             FROM repositories
             ORDER BY (pinned_at IS NOT NULL) DESC, sort_order ASC, pinned_at DESC, last_opened_at DESC, created_at DESC"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], map_repo_row)?;

        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        Ok(items)
    }

    pub fn repo_upsert(
        &self,
        path: &str,
        name: &str,
        head_label: &str,
    ) -> Result<RepoRecord, DbError> {
        self.repo_upsert_in_group(path, name, head_label, None)
    }

    pub fn repo_upsert_in_group(
        &self,
        path: &str,
        name: &str,
        head_label: &str,
        group_id: Option<&str>,
    ) -> Result<RepoRecord, DbError> {
        let trimmed_path = path.trim();
        if trimmed_path.is_empty() {
            return Err(DbError::InvalidInput(
                pick(self.locale(), "仓库路径不能为空", "Repository path cannot be empty")
                    .to_string(),
            ));
        }

        let trimmed_name = name.trim();
        let effective_name = if trimmed_name.is_empty() {
            trimmed_path
        } else {
            trimmed_name
        };
        let effective_head = head_label.trim();
        let target_group_id = group_id.map(str::trim).filter(|s| !s.is_empty());

        let conn = self.lock_conn()?;
        if let Some(gid) = target_group_id {
            ensure_group_exists(&conn, self.locale(), gid)?;
        }

        let now = now_unix_millis();
        let select_by_path_sql =
            format!("SELECT {REPO_SELECT_COLUMNS} FROM repositories WHERE path = ?1");
        let existing: Option<RepoRecord> = conn
            .query_row(&select_by_path_sql, params![trimmed_path], map_repo_row)
            .optional()?;

        if let Some(prev) = existing {
            let next_opened = if now <= prev.last_opened_at {
                prev.last_opened_at + 1
            } else {
                now
            };
            let (next_group_id, next_pinned_at, next_sort_order) = match target_group_id {
                Some(gid) => {
                    if prev.group_id.as_deref() == Some(gid) && prev.pinned_at.is_none() {
                        (Some(gid.to_string()), None, prev.sort_order)
                    } else {
                        let next_sort = next_group_append_order(&conn, Some(gid))?;
                        (Some(gid.to_string()), None, next_sort)
                    }
                }
                None => {
                    let next_sort = if prev.group_id.is_none() && prev.pinned_at.is_none() {
                        next_bucket_prepend_order(&conn, None, false)?
                    } else {
                        prev.sort_order
                    };
                    (prev.group_id, prev.pinned_at, next_sort)
                }
            };

            conn.execute(
                "UPDATE repositories
                 SET name = ?1,
                     head_label = ?2,
                     group_id = ?3,
                     sort_order = ?4,
                     pinned_at = ?5,
                     last_opened_at = ?6
                 WHERE id = ?7",
                params![
                    effective_name,
                    effective_head,
                    next_group_id,
                    next_sort_order,
                    next_pinned_at,
                    next_opened,
                    prev.id
                ],
            )?;
        } else {
            let new_id = Uuid::new_v4().to_string();
            let sort_order = match target_group_id {
                Some(gid) => next_group_append_order(&conn, Some(gid))?,
                None => next_bucket_prepend_order(&conn, None, false)?,
            };
            conn.execute(
                "INSERT INTO repositories (id, path, name, head_label, group_id, sort_order, pinned_at, last_opened_at, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?7)",
                params![
                    new_id,
                    trimmed_path,
                    effective_name,
                    effective_head,
                    target_group_id,
                    sort_order,
                    now
                ],
            )?;
        }

        let record = conn.query_row(&select_by_path_sql, params![trimmed_path], map_repo_row)?;

        Ok(record)
    }

    pub fn repo_remove(&self, id: &str) -> Result<(), DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let removed_path: Option<String> = tx
            .query_row(
                "SELECT path FROM repositories WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        tx.execute("DELETE FROM repositories WHERE id = ?1", params![id])?;
        if let Some(path) = removed_path {
            tx.execute(
                "DELETE FROM repo_stats_cache WHERE repo_path = ?1",
                params![path],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// 就地更新已有仓库书签的本地路径、名称与分支标签，保留原 ID、分组、置顶状态与排序位置。
    pub fn repo_relocate(
        &self,
        id: &str,
        path: &str,
        name: &str,
        head_label: &str,
    ) -> Result<RepoRecord, DbError> {
        let trimmed_path = path.trim();
        if trimmed_path.is_empty() {
            return Err(DbError::InvalidInput(
                pick(self.locale(), "仓库路径不能为空", "Repository path cannot be empty")
                    .to_string(),
            ));
        }

        let trimmed_name = name.trim();
        let effective_name = if trimmed_name.is_empty() {
            trimmed_path
        } else {
            trimmed_name
        };
        let effective_head = head_label.trim();

        let conn = self.lock_conn()?;
        let select_by_id_sql =
            format!("SELECT {REPO_SELECT_COLUMNS} FROM repositories WHERE id = ?1");
        let current: Option<RepoRecord> = conn
            .query_row(&select_by_id_sql, params![id], map_repo_row)
            .optional()?;

        let current = current.ok_or_else(|| {
            DbError::InvalidInput(
                pick(self.locale(), "目标仓库不存在", "Repository does not exist").to_string(),
            )
        })?;

        let conflict_name: Option<String> = conn
            .query_row(
                "SELECT name FROM repositories WHERE path = ?1 AND id != ?2",
                params![trimmed_path, id],
                |row| row.get(0),
            )
            .optional()?;

        if let Some(other_name) = conflict_name {
            let msg = match self.locale() {
                AppLocale::ZhCn => format!(
                    "该目录已在仓库列表中（{other_name}），请直接打开已有仓库或移除当前书签"
                ),
                AppLocale::En => format!(
                    "This folder is already in your repository list ({other_name}). Open it directly or remove this bookmark instead."
                ),
            };
            return Err(DbError::InvalidInput(msg));
        }

        let now = now_unix_millis();
        let next_opened = if now <= current.last_opened_at {
            current.last_opened_at + 1
        } else {
            now
        };

        conn.execute(
            "UPDATE repositories
             SET path = ?1,
                 name = ?2,
                 head_label = ?3,
                 last_opened_at = ?4
             WHERE id = ?5",
            params![
                trimmed_path,
                effective_name,
                effective_head,
                next_opened,
                id
            ],
        )?;

        if current.path != trimmed_path {
            conn.execute(
                "DELETE FROM repo_stats_cache WHERE repo_path = ?1",
                params![current.path],
            )?;
        }

        let updated = conn.query_row(&select_by_id_sql, params![id], map_repo_row)?;

        Ok(updated)
    }

    pub fn repo_find_id_by_path(&self, path: &str) -> Result<Option<String>, DbError> {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let conn = self.lock_conn()?;
        conn.query_row(
            "SELECT id FROM repositories WHERE path = ?1",
            params![trimmed],
            |row| row.get(0),
        )
        .optional()
        .map_err(Into::into)
    }

    pub fn repo_update_head(&self, path: &str, head_label: &str) -> Result<(), DbError> {
        let trimmed_path = path.trim();
        let trimmed_head = head_label.trim();
        if trimmed_path.is_empty() || trimmed_head.is_empty() {
            return Ok(());
        }
        let conn = self.lock_conn()?;
        conn.execute(
            "UPDATE repositories SET head_label = ?1 WHERE path = ?2",
            params![trimmed_head, trimmed_path],
        )?;
        Ok(())
    }

    pub fn repo_set_pinned(&self, id: &str, pinned: bool) -> Result<RepoRecord, DbError> {
        let conn = self.lock_conn()?;
        let select_by_id_sql =
            format!("SELECT {REPO_SELECT_COLUMNS} FROM repositories WHERE id = ?1");
        let existing: Option<RepoRecord> = conn
            .query_row(&select_by_id_sql, params![id], map_repo_row)
            .optional()?;

        let current = existing.ok_or_else(|| {
            DbError::InvalidInput(
                pick(self.locale(), "目标仓库不存在", "Repository does not exist").to_string(),
            )
        })?;

        if current.pinned_at.is_some() == pinned {
            return Ok(current);
        }

        let (next_pinned_at, next_sort_order) = if pinned {
            (
                Some(now_unix_millis()),
                next_bucket_prepend_order(&conn, None, true)?,
            )
        } else {
            (
                None,
                next_bucket_prepend_order(&conn, current.group_id.as_deref(), false)?,
            )
        };

        conn.execute(
            "UPDATE repositories SET pinned_at = ?1, sort_order = ?2 WHERE id = ?3",
            params![next_pinned_at, next_sort_order, id],
        )?;

        let updated = conn.query_row(&select_by_id_sql, params![id], map_repo_row)?;

        Ok(updated)
    }

    pub fn repo_set_platform_override(
        &self,
        id: &str,
        platform_override: Option<RepoPlatformKind>,
    ) -> Result<RepoRecord, DbError> {
        let conn = self.lock_conn()?;
        let select_by_id_sql =
            format!("SELECT {REPO_SELECT_COLUMNS} FROM repositories WHERE id = ?1");
        let existing: Option<RepoRecord> = conn
            .query_row(&select_by_id_sql, params![id], map_repo_row)
            .optional()?;

        if existing.is_none() {
            return Err(DbError::InvalidInput(
                pick(self.locale(), "目标仓库不存在", "Repository does not exist").to_string(),
            ));
        }

        let override_str = platform_override.map(RepoPlatformKind::as_str);
        conn.execute(
            "UPDATE repositories SET platform_override = ?1 WHERE id = ?2",
            params![override_str, id],
        )?;

        let updated = conn.query_row(&select_by_id_sql, params![id], map_repo_row)?;
        Ok(updated)
    }

    pub fn repo_update_platform_auto(
        &self,
        id: &str,
        platform_auto: &RepoPlatformInfo,
    ) -> Result<Option<RepoRecord>, DbError> {
        let json = serde_json::to_string(platform_auto).map_err(|err| {
            DbError::InvalidInput(format!("Failed to serialize platform info: {err}"))
        })?;
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "UPDATE repositories SET platform_auto_json = ?1 WHERE id = ?2",
            params![json, id],
        )?;
        if affected == 0 {
            return Ok(None);
        }
        let select_by_id_sql =
            format!("SELECT {REPO_SELECT_COLUMNS} FROM repositories WHERE id = ?1");
        conn.query_row(&select_by_id_sql, params![id], map_repo_row)
            .optional()
            .map_err(Into::into)
    }

    pub fn repo_update_platform_auto_batch(
        &self,
        updates: &[(String, RepoPlatformInfo)],
    ) -> Result<Vec<RepoRecord>, DbError> {
        if updates.is_empty() {
            return Ok(Vec::new());
        }
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let select_by_id_sql =
            format!("SELECT {REPO_SELECT_COLUMNS} FROM repositories WHERE id = ?1");
        let mut updated_records = Vec::with_capacity(updates.len());

        for (id, info) in updates {
            let json = serde_json::to_string(info).map_err(|err| {
                DbError::InvalidInput(format!("Failed to serialize platform info: {err}"))
            })?;
            let affected = tx.execute(
                "UPDATE repositories SET platform_auto_json = ?1 WHERE id = ?2",
                params![json, id],
            )?;
            if affected > 0 {
                if let Some(rec) = tx
                    .query_row(&select_by_id_sql, params![id], map_repo_row)
                    .optional()?
                {
                    updated_records.push(rec);
                }
            }
        }

        tx.commit()?;
        Ok(updated_records)
    }

    pub fn repo_group_list(&self) -> Result<Vec<RepoGroupRecord>, DbError> {
        let conn = self.lock_conn()?;
        let mut stmt = conn.prepare(
            "SELECT id, name, sort_order, collapsed, created_at, updated_at
             FROM repo_groups
             ORDER BY sort_order ASC, created_at ASC",
        )?;
        let rows = stmt.query_map([], map_repo_group_row)?;
        let mut items = Vec::new();
        for row in rows {
            items.push(row?);
        }
        Ok(items)
    }

    pub fn repo_group_create(&self, name: &str) -> Result<RepoGroupRecord, DbError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(DbError::InvalidInput(
                pick(self.locale(), "分组名称不能为空", "Group name cannot be empty")
                    .to_string(),
            ));
        }

        let conn = self.lock_conn()?;
        let duplicate: Option<String> = conn
            .query_row(
                "SELECT id FROM repo_groups WHERE LOWER(name) = LOWER(?1)",
                params![trimmed],
                |row| row.get(0),
            )
            .optional()?;
        if duplicate.is_some() {
            return Err(DbError::InvalidInput(
                pick(
                    self.locale(),
                    "分组名称已存在",
                    "A group with this name already exists",
                )
                .to_string(),
            ));
        }

        let next_order: i64 = conn.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM repo_groups",
            [],
            |row| row.get(0),
        )?;
        let id = Uuid::new_v4().to_string();
        let now = now_unix_millis();

        conn.execute(
            "INSERT INTO repo_groups (id, name, sort_order, collapsed, created_at, updated_at)
             VALUES (?1, ?2, ?3, 0, ?4, ?4)",
            params![id, trimmed, next_order, now],
        )?;

        let created = conn.query_row(
            "SELECT id, name, sort_order, collapsed, created_at, updated_at
             FROM repo_groups
             WHERE id = ?1",
            params![id],
            map_repo_group_row,
        )?;
        Ok(created)
    }

    pub fn repo_group_rename(&self, id: &str, name: &str) -> Result<RepoGroupRecord, DbError> {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(DbError::InvalidInput(
                pick(self.locale(), "分组名称不能为空", "Group name cannot be empty")
                    .to_string(),
            ));
        }

        let conn = self.lock_conn()?;
        ensure_group_exists(&conn, self.locale(), id)?;

        let duplicate: Option<String> = conn
            .query_row(
                "SELECT id FROM repo_groups WHERE LOWER(name) = LOWER(?1) AND id != ?2",
                params![trimmed, id],
                |row| row.get(0),
            )
            .optional()?;
        if duplicate.is_some() {
            return Err(DbError::InvalidInput(
                pick(
                    self.locale(),
                    "分组名称已存在",
                    "A group with this name already exists",
                )
                .to_string(),
            ));
        }

        let now = now_unix_millis();
        conn.execute(
            "UPDATE repo_groups SET name = ?1, updated_at = ?2 WHERE id = ?3",
            params![trimmed, now, id],
        )?;

        let updated = conn.query_row(
            "SELECT id, name, sort_order, collapsed, created_at, updated_at
             FROM repo_groups
             WHERE id = ?1",
            params![id],
            map_repo_group_row,
        )?;
        Ok(updated)
    }

    pub fn repo_group_toggle_collapse(&self, id: &str, collapsed: bool) -> Result<(), DbError> {
        let conn = self.lock_conn()?;
        let affected = conn.execute(
            "UPDATE repo_groups SET collapsed = ?1, updated_at = ?2 WHERE id = ?3",
            params![i64::from(collapsed), now_unix_millis(), id],
        )?;
        if affected == 0 {
            return Err(DbError::InvalidInput(
                pick(self.locale(), "目标分组不存在", "Target group does not exist")
                    .to_string(),
            ));
        }
        Ok(())
    }

    pub fn repo_group_delete(&self, id: &str) -> Result<(), DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;

        let unpinned_ids: Vec<String> = {
            let mut stmt = tx.prepare(
                "SELECT id FROM repositories
                 WHERE group_id = ?1 AND pinned_at IS NULL
                 ORDER BY sort_order ASC, last_opened_at DESC, created_at DESC",
            )?;
            let rows = stmt.query_map(params![id], |row| row.get(0))?;
            let mut ids = Vec::new();
            for row in rows {
                ids.push(row?);
            }
            ids
        };

        if !unpinned_ids.is_empty() {
            let base_order: i64 = tx.query_row(
                "SELECT COALESCE(MAX(sort_order), -1) + 1
                 FROM repositories
                 WHERE pinned_at IS NULL AND group_id IS NULL",
                [],
                |row| row.get(0),
            )?;
            for (idx, repo_id) in unpinned_ids.iter().enumerate() {
                tx.execute(
                    "UPDATE repositories SET group_id = NULL, sort_order = ?1 WHERE id = ?2",
                    params![base_order + idx as i64, repo_id],
                )?;
            }
        }

        tx.execute("DELETE FROM repo_groups WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn repo_reorder(
        &self,
        group_ids: &[String],
        repo_orders: &[RepoOrderItem],
    ) -> Result<(), DbError> {
        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let now = now_unix_millis();

        for (idx, gid) in group_ids.iter().enumerate() {
            tx.execute(
                "UPDATE repo_groups SET sort_order = ?1, updated_at = ?2 WHERE id = ?3",
                params![idx as i64, now, gid],
            )?;
        }

        for item in repo_orders {
            if let Some(ref gid) = item.group_id {
                ensure_group_exists(&tx, self.locale(), gid)?;
            }
            tx.execute(
                "UPDATE repositories
                 SET group_id = ?1, sort_order = ?2, pinned_at = ?3
                 WHERE id = ?4",
                params![item.group_id, item.sort_order, item.pinned_at, item.id],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    pub fn repo_import_batch(
        &self,
        items: &[ResolvedBatchImportItem],
    ) -> Result<BatchImportDbResult, DbError> {
        if items.is_empty() {
            return Ok(BatchImportDbResult::default());
        }

        let mut conn = self.lock_conn()?;
        let tx = conn.transaction()?;
        let now = now_unix_millis();

        let mut group_map: HashMap<String, String> = {
            let mut stmt = tx.prepare("SELECT id, name FROM repo_groups")?;
            let rows = stmt.query_map([], |row| {
                let id: String = row.get(0)?;
                let name: String = row.get(1)?;
                Ok((id, name))
            })?;
            let mut map = HashMap::new();
            for row in rows {
                let (id, name) = row?;
                map.insert(name.to_lowercase(), id);
            }
            map
        };

        let mut next_group_order: i64 = tx.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM repo_groups",
            [],
            |row| row.get(0),
        )?;

        let mut existing_paths: HashSet<String> = {
            let mut stmt = tx.prepare("SELECT path FROM repositories")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            let mut set = HashSet::new();
            for row in rows {
                set.insert(row?);
            }
            set
        };

        let mut imported_repos = Vec::new();
        let mut created_groups = Vec::new();
        let mut skipped_existing_count = 0usize;

        for item in items {
            let trimmed_path = item.root_path.trim();
            if trimmed_path.is_empty() {
                continue;
            }
            if existing_paths.contains(trimmed_path) {
                skipped_existing_count += 1;
                continue;
            }

            let explicit_gid = item
                .group_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let target_group_id: Option<String> = if let Some(gid) = explicit_gid {
                ensure_group_exists(&tx, self.locale(), gid)?;
                Some(gid.to_string())
            } else if let Some(gname) = item
                .group_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                let key = gname.to_lowercase();
                if let Some(existing_gid) = group_map.get(&key) {
                    Some(existing_gid.clone())
                } else {
                    let new_gid = Uuid::new_v4().to_string();
                    tx.execute(
                        "INSERT INTO repo_groups (id, name, sort_order, collapsed, created_at, updated_at)
                         VALUES (?1, ?2, ?3, 0, ?4, ?4)",
                        params![new_gid, gname, next_group_order, now],
                    )?;
                    let created_group = tx.query_row(
                        "SELECT id, name, sort_order, collapsed, created_at, updated_at
                         FROM repo_groups
                         WHERE id = ?1",
                        params![new_gid],
                        map_repo_group_row,
                    )?;
                    next_group_order += 1;
                    group_map.insert(key, created_group.id.clone());
                    created_groups.push(created_group);
                    Some(new_gid)
                }
            } else {
                None
            };

            let trimmed_name = item.name.trim();
            let effective_name = if trimmed_name.is_empty() {
                trimmed_path
            } else {
                trimmed_name
            };
            let effective_head = item.head_label.trim();
            let sort_order = next_group_append_order(&tx, target_group_id.as_deref())?;
            let new_repo_id = Uuid::new_v4().to_string();
            let platform_auto_json = item
                .platform_auto
                .as_ref()
                .and_then(|info| serde_json::to_string(info).ok());

            tx.execute(
                "INSERT INTO repositories (id, path, name, head_label, group_id, sort_order, pinned_at, last_opened_at, created_at, platform_auto_json)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7, ?7, ?8)",
                params![
                    new_repo_id,
                    trimmed_path,
                    effective_name,
                    effective_head,
                    target_group_id,
                    sort_order,
                    now,
                    platform_auto_json
                ],
            )?;

            let select_by_id_sql =
                format!("SELECT {REPO_SELECT_COLUMNS} FROM repositories WHERE id = ?1");
            let inserted = tx.query_row(&select_by_id_sql, params![new_repo_id], map_repo_row)?;
            existing_paths.insert(trimmed_path.to_string());
            imported_repos.push(inserted);
        }

        tx.commit()?;
        Ok(BatchImportDbResult {
            imported_repos,
            created_groups,
            skipped_existing_count,
        })
    }

    pub fn stats_cache_get(
        &self,
        cache_key: &str,
        fingerprint: &str,
    ) -> Result<Option<String>, DbError> {
        let conn = self.lock_conn()?;
        let payload = conn
            .query_row(
                "SELECT payload_json FROM repo_stats_cache WHERE cache_key = ?1 AND fingerprint = ?2",
                params![cache_key, fingerprint],
                |row| row.get(0),
            )
            .optional()?;
        Ok(payload)
    }

    pub fn stats_cache_set(
        &self,
        cache_key: &str,
        repo_path: &str,
        kind: &str,
        fingerprint: &str,
        payload_json: &str,
    ) -> Result<(), DbError> {
        if cache_key.trim().is_empty() || repo_path.trim().is_empty() || kind.trim().is_empty() {
            return Err(DbError::InvalidInput(
                pick(
                    self.locale(),
                    "统计缓存键或仓库路径不能为空",
                    "Stats cache key or repository path cannot be empty",
                )
                .to_string(),
            ));
        }
        let conn = self.lock_conn()?;
        let now = now_unix_millis();
        conn.execute(
            "INSERT INTO repo_stats_cache (cache_key, repo_path, kind, fingerprint, payload_json, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(cache_key) DO UPDATE SET
                 repo_path = excluded.repo_path,
                 kind = excluded.kind,
                 fingerprint = excluded.fingerprint,
                 payload_json = excluded.payload_json,
                 updated_at = excluded.updated_at",
            params![cache_key, repo_path, kind, fingerprint, payload_json, now],
        )?;
        Ok(())
    }

    pub fn stats_cache_delete_repo(&self, repo_path: &str) -> Result<(), DbError> {
        let conn = self.lock_conn()?;
        conn.execute(
            "DELETE FROM repo_stats_cache WHERE repo_path = ?1",
            params![repo_path],
        )?;
        Ok(())
    }
}

fn ensure_group_exists(conn: &Connection, locale: AppLocale, id: &str) -> Result<(), DbError> {
    let found: Option<String> = conn
        .query_row(
            "SELECT id FROM repo_groups WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .optional()?;
    if found.is_none() {
        return Err(DbError::InvalidInput(
            pick(locale, "目标分组不存在", "Target group does not exist").to_string(),
        ));
    }
    Ok(())
}

fn next_bucket_prepend_order(
    conn: &Connection,
    group_id: Option<&str>,
    pinned: bool,
) -> Result<i64, DbError> {
    let order = if pinned {
        conn.query_row(
            "SELECT COALESCE(MIN(sort_order), 1) - 1
             FROM repositories
             WHERE pinned_at IS NOT NULL",
            [],
            |row| row.get(0),
        )?
    } else if let Some(gid) = group_id {
        conn.query_row(
            "SELECT COALESCE(MIN(sort_order), 1) - 1
             FROM repositories
             WHERE pinned_at IS NULL AND group_id = ?1",
            params![gid],
            |row| row.get(0),
        )?
    } else {
        conn.query_row(
            "SELECT COALESCE(MIN(sort_order), 1) - 1
             FROM repositories
             WHERE pinned_at IS NULL AND group_id IS NULL",
            [],
            |row| row.get(0),
        )?
    };
    Ok(order)
}

fn next_group_append_order(conn: &Connection, group_id: Option<&str>) -> Result<i64, DbError> {
    let order = if let Some(gid) = group_id {
        conn.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) + 1
             FROM repositories
             WHERE pinned_at IS NULL AND group_id = ?1",
            params![gid],
            |row| row.get(0),
        )?
    } else {
        conn.query_row(
            "SELECT COALESCE(MAX(sort_order), -1) + 1
             FROM repositories
             WHERE pinned_at IS NULL AND group_id IS NULL",
            [],
            |row| row.get(0),
        )?
    };
    Ok(order)
}

fn run_migrations(conn: &mut Connection) -> Result<(), DbError> {
    conn.execute_batch(SCHEMA_MIGRATIONS_DDL)?;

    let current_version: i64 = conn.query_row(
        "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
        [],
        |row| row.get(0),
    )?;

    for &(version, name, sql) in MIGRATIONS {
        if version > current_version {
            let tx = conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
                params![version, name, now_unix_millis()],
            )?;
            tx.commit()?;
        }
    }

    Ok(())
}

pub(crate) fn now_unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn migrations_create_all_tables_and_indexes() {
        let db = Database::open_in_memory().expect("open in-memory db");
        let conn = db.conn.lock().unwrap();

        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .unwrap();
        let tables: Vec<String> = stmt
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        for expected in [
            "schema_migrations",
            "app_kv",
            "repositories",
            "repo_groups",
            "repo_stats_cache",
        ] {
            assert!(
                tables.contains(&expected.to_string()),
                "missing table {expected}, got {tables:?}"
            );
        }

        let mut idx_stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
            .unwrap();
        let indexes: Vec<String> = idx_stmt
            .query_map([], |row| row.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();

        for expected_idx in [
            "idx_repositories_order",
            "idx_repo_groups_order",
            "idx_repositories_group_order",
            "idx_repo_stats_cache_repo",
        ] {
            assert!(
                indexes.contains(&expected_idx.to_string()),
                "missing index {expected_idx}, got {indexes:?}"
            );
        }

        let applied_version: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(applied_version, 4);
    }

    #[test]
    fn migration_001_to_002_backfills_sort_order() {
        let dir = tempdir().expect("create temp dir");
        let db_file = dir.path().join("legacy.sqlite");

        {
            let conn = Connection::open(&db_file).expect("open legacy sqlite");
            conn.execute_batch(SCHEMA_MIGRATIONS_DDL).unwrap();
            conn.execute_batch(MIGRATION_001_INITIAL).unwrap();
            conn.execute(
                "INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, '001_initial_schema', 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO repositories (id, path, name, head_label, pinned_at, last_opened_at, created_at)
                 VALUES ('r1', '/tmp/r1', 'r1', 'main', NULL, 200, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO repositories (id, path, name, head_label, pinned_at, last_opened_at, created_at)
                 VALUES ('r2', '/tmp/r2', 'r2', 'dev', 500, 150, 100)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO repositories (id, path, name, head_label, pinned_at, last_opened_at, created_at)
                 VALUES ('r3', '/tmp/r3', 'r3', 'feat', NULL, 300, 100)",
                [],
            )
            .unwrap();
        }

        let db = Database::open(&db_file).expect("upgrade to v2");
        let list = db.repo_list().unwrap();
        assert_eq!(
            list.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["r2", "r3", "r1"]
        );
        assert_eq!(list[0].sort_order, 0);
        assert_eq!(list[1].sort_order, 1);
        assert_eq!(list[2].sort_order, 2);
        assert!(list.iter().all(|r| r.group_id.is_none()));
    }

    #[test]
    fn repo_groups_pinning_reorder_and_safe_delete() {
        let db = Database::open_in_memory().unwrap();

        let core = db.repo_group_create("Core").unwrap();
        let tools = db.repo_group_create("Tools").unwrap();
        assert!(db.repo_group_create("core").is_err());
        assert!(db.repo_group_create("   ").is_err());

        let renamed = db.repo_group_rename(&tools.id, "DevTools").unwrap();
        assert_eq!(renamed.name, "DevTools");
        assert!(db.repo_group_rename(&tools.id, "CORE").is_err());

        db.repo_group_toggle_collapse(&core.id, true).unwrap();
        let groups = db.repo_group_list().unwrap();
        assert_eq!(groups.len(), 2);
        assert!(groups[0].collapsed);

        let a = db
            .repo_upsert_in_group("/repos/a", "a", "main", Some(&core.id))
            .unwrap();
        let b = db
            .repo_upsert_in_group("/repos/b", "b", "dev", Some(&core.id))
            .unwrap();
        assert_eq!(a.group_id.as_deref(), Some(core.id.as_str()));
        assert_eq!(b.group_id.as_deref(), Some(core.id.as_str()));

        // Pinning keeps group_id intact; unpinning keeps it in the original group
        let pinned_a = db.repo_set_pinned(&a.id, true).unwrap();
        assert!(pinned_a.pinned_at.is_some());
        assert_eq!(pinned_a.group_id.as_deref(), Some(core.id.as_str()));

        let unpinned_a = db.repo_set_pinned(&a.id, false).unwrap();
        assert!(unpinned_a.pinned_at.is_none());
        assert_eq!(unpinned_a.group_id.as_deref(), Some(core.id.as_str()));

        // Atomic reorder across groups & repos
        db.repo_reorder(
            &[tools.id.clone(), core.id.clone()],
            &[
                RepoOrderItem {
                    id: b.id.clone(),
                    group_id: Some(tools.id.clone()),
                    sort_order: 0,
                    pinned_at: None,
                },
                RepoOrderItem {
                    id: a.id.clone(),
                    group_id: Some(core.id.clone()),
                    sort_order: 0,
                    pinned_at: Some(999),
                },
            ],
        )
        .unwrap();

        let reordered_groups = db.repo_group_list().unwrap();
        assert_eq!(reordered_groups[0].id, tools.id);
        assert_eq!(reordered_groups[1].id, core.id);

        // Deleting a group preserves repositories and returns them to ungrouped
        db.repo_group_delete(&tools.id).unwrap();
        db.repo_group_delete(&core.id).unwrap();
        assert!(db.repo_group_list().unwrap().is_empty());

        let final_repos = db.repo_list().unwrap();
        assert_eq!(final_repos.len(), 2);
        assert!(final_repos.iter().all(|r| r.group_id.is_none()));
    }

    #[test]
    fn persistence_survives_reopen_and_migrations_are_idempotent() {
        let dir = tempdir().expect("create temp dir");
        let db_file = dir.path().join("nested").join("monogit.sqlite");

        {
            let db = Database::open(&db_file).expect("open file db");
            db.kv_set("monogit.theme", "dark", true)
                .expect("set raw theme");
            db.repo_upsert("/tmp/repo-a", "repo-a", "main")
                .expect("insert repo");
        }

        let reopened = Database::open(&db_file).expect("reopen file db");
        assert_eq!(
            reopened.kv_get("monogit.theme").unwrap(),
            Some(KvEntry {
                value: "dark".to_string(),
                is_raw: true,
            })
        );
        let repos = reopened.repo_list().unwrap();
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].name, "repo-a");
        assert_eq!(repos[0].head_label.as_deref(), Some("main"));
    }

    #[test]
    fn kv_crud_roundtrip() {
        let db = Database::open_in_memory().unwrap();

        assert_eq!(db.kv_get("missing").unwrap(), None);
        assert!(db.kv_get_all().unwrap().is_empty());

        db.kv_set("monogit.theme", "light", true).unwrap();
        db.kv_set("monogit.locale", "zh-CN", true).unwrap();

        assert_eq!(
            db.kv_get("monogit.theme").unwrap(),
            Some(KvEntry {
                value: "light".to_string(),
                is_raw: true,
            })
        );

        db.kv_set("monogit.theme", "system", true).unwrap();
        assert_eq!(
            db.kv_get("monogit.theme").unwrap(),
            Some(KvEntry {
                value: "system".to_string(),
                is_raw: true,
            })
        );

        assert_eq!(db.kv_get_all().unwrap().len(), 2);

        db.kv_delete("monogit.theme").unwrap();
        assert_eq!(db.kv_get("monogit.theme").unwrap(), None);
        assert_eq!(db.kv_get_all().unwrap().len(), 1);

        assert!(db.kv_set("   ", "x", true).is_err());
    }

    #[test]
    fn repo_upsert_deduplicates_path_orders_recent_and_removes() {
        let db = Database::open_in_memory().unwrap();

        let first = db.repo_upsert("/repos/alpha", "alpha", "main").unwrap();
        let second = db.repo_upsert("/repos/beta", "beta", "dev").unwrap();
        assert_ne!(first.id, second.id);

        // Re-upserting alpha updates head_label, preserves id, and bumps recency
        let updated = db
            .repo_upsert("/repos/alpha", "alpha", "feat/ui")
            .unwrap();
        assert_eq!(updated.id, first.id);
        assert_eq!(updated.head_label.as_deref(), Some("feat/ui"));

        let list = db.repo_list().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, first.id);
        assert_eq!(list[1].id, second.id);

        db.repo_remove(&first.id).unwrap();
        let after = db.repo_list().unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, second.id);

        assert_eq!(
            db.repo_find_id_by_path("/repos/beta").unwrap().as_deref(),
            Some(second.id.as_str())
        );
        assert_eq!(db.repo_find_id_by_path("/repos/alpha").unwrap(), None);
        assert_eq!(db.repo_find_id_by_path("   ").unwrap(), None);

        assert!(db.repo_upsert("   ", "blank", "main").is_err());
    }

    #[test]
    fn repo_import_batch_creates_and_reuses_groups_and_skips_existing_safely() {
        let db = Database::open_in_memory().unwrap();

        let existing_group = db.repo_group_create("Work").unwrap();
        let existing_repo = db
            .repo_upsert_in_group("/repos/existing", "existing", "main", Some(&existing_group.id))
            .unwrap();
        let pinned_existing = db.repo_set_pinned(&existing_repo.id, true).unwrap();

        let res = db
            .repo_import_batch(&[
                // Existing repo must be skipped without altering pinned_at/group/name
                ResolvedBatchImportItem {
                    root_path: "/repos/existing".to_string(),
                    name: "renamed-ignored".to_string(),
                    head_label: "other".to_string(),
                    group_id: None,
                    group_name: Some("Other".to_string()),
                    platform_auto: None,
                },
                // Case-insensitive match to existing "Work" group
                ResolvedBatchImportItem {
                    root_path: "/repos/app-a".to_string(),
                    name: "app-a".to_string(),
                    head_label: "main".to_string(),
                    group_id: None,
                    group_name: Some("work".to_string()),
                    platform_auto: Some(RepoPlatformInfo {
                        primary: RepoPlatformKind::Ios,
                        sub_platforms: vec![],
                        framework: Some("Xcode · iOS".to_string()),
                    }),
                },
                // Creates new group "Client / iOS" once and reuses it for app-c
                ResolvedBatchImportItem {
                    root_path: "/repos/app-b".to_string(),
                    name: "app-b".to_string(),
                    head_label: "develop".to_string(),
                    group_id: None,
                    group_name: Some("Client / iOS".to_string()),
                    platform_auto: None,
                },
                ResolvedBatchImportItem {
                    root_path: "/repos/app-c".to_string(),
                    name: "app-c".to_string(),
                    head_label: "main".to_string(),
                    group_id: None,
                    group_name: Some("client / ios".to_string()),
                    platform_auto: None,
                },
                // Duplicate inside same batch skipped
                ResolvedBatchImportItem {
                    root_path: "/repos/app-b".to_string(),
                    name: "app-b-dup".to_string(),
                    head_label: "main".to_string(),
                    group_id: None,
                    group_name: None,
                    platform_auto: None,
                },
                // Ungrouped
                ResolvedBatchImportItem {
                    root_path: "/repos/app-d".to_string(),
                    name: "app-d".to_string(),
                    head_label: "main".to_string(),
                    group_id: None,
                    group_name: None,
                    platform_auto: None,
                },
            ])
            .unwrap();

        assert_eq!(res.skipped_existing_count, 2);
        assert_eq!(res.created_groups.len(), 1);
        assert_eq!(res.created_groups[0].name, "Client / iOS");
        assert_eq!(res.imported_repos.len(), 4);

        let all_groups = db.repo_group_list().unwrap();
        assert_eq!(all_groups.len(), 2);

        let all_repos = db.repo_list().unwrap();
        assert_eq!(all_repos.len(), 5);
        let kept = all_repos.iter().find(|r| r.id == pinned_existing.id).unwrap();
        assert_eq!(kept.name, "existing");
        assert!(kept.pinned_at.is_some());
        assert_eq!(kept.group_id.as_deref(), Some(existing_group.id.as_str()));

        let app_a = all_repos.iter().find(|r| r.path == "/repos/app-a").unwrap();
        assert_eq!(app_a.group_id.as_deref(), Some(existing_group.id.as_str()));

        let app_b = all_repos.iter().find(|r| r.path == "/repos/app-b").unwrap();
        let app_c = all_repos.iter().find(|r| r.path == "/repos/app-c").unwrap();
        assert_eq!(app_b.group_id, Some(res.created_groups[0].id.clone()));
        assert_eq!(app_c.group_id, Some(res.created_groups[0].id.clone()));

        let app_d = all_repos.iter().find(|r| r.path == "/repos/app-d").unwrap();
        assert_eq!(app_d.group_id, None);
    }

    #[test]
    fn repo_relocate_preserves_metadata_handles_same_path_and_rejects_duplicate() {
        let db = Database::open_in_memory().unwrap();
        let group = db.repo_group_create("Core").unwrap();
        let first = db
            .repo_upsert_in_group("/repos/old-alpha", "old-alpha", "main", Some(&group.id))
            .unwrap();
        let pinned_first = db.repo_set_pinned(&first.id, true).unwrap();
        let second = db
            .repo_upsert("/repos/beta", "beta", "develop")
            .unwrap();

        // Relocate to a brand-new folder preserves id, group_id, sort_order, pinned_at, created_at
        let relocated = db
            .repo_relocate(&pinned_first.id, "/repos/new-alpha", "new-alpha", "feat/relocate")
            .unwrap();
        assert_eq!(relocated.id, pinned_first.id);
        assert_eq!(relocated.path, "/repos/new-alpha");
        assert_eq!(relocated.name, "new-alpha");
        assert_eq!(relocated.head_label.as_deref(), Some("feat/relocate"));
        assert_eq!(relocated.group_id, pinned_first.group_id);
        assert_eq!(relocated.sort_order, pinned_first.sort_order);
        assert_eq!(relocated.pinned_at, pinned_first.pinned_at);
        assert_eq!(relocated.created_at, pinned_first.created_at);
        assert!(relocated.last_opened_at > pinned_first.last_opened_at);

        // Relocating to the exact same path succeeds (e.g., folder restored in place)
        let restored = db
            .repo_relocate(&relocated.id, "/repos/new-alpha", "new-alpha", "main")
            .unwrap();
        assert_eq!(restored.id, relocated.id);
        assert_eq!(restored.head_label.as_deref(), Some("main"));

        // Relocating to another bookmark's path returns a clear conflict error
        let dup_err = db
            .repo_relocate(&relocated.id, &second.path, "beta", "develop")
            .unwrap_err();
        assert!(dup_err.to_localized_string(AppLocale::ZhCn).contains("beta"));

        // Nonexistent bookmark id returns an error
        assert!(db
            .repo_relocate("nonexistent-id", "/repos/gamma", "gamma", "main")
            .is_err());
    }

    #[test]
    fn stats_cache_hits_invalidates_overwrites_and_cleans_up_on_repo_remove() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("cache.sqlite");

        {
            let db = Database::open(&db_path).unwrap();
            let repo_a = db.repo_upsert("/repos/alpha", "alpha", "main").unwrap();
            let repo_b = db.repo_upsert("/repos/beta", "beta", "main").unwrap();

            db.stats_cache_set("code:alpha", &repo_a.path, "code_stats", "fp1", "{\"sloc\":10}")
                .unwrap();
            db.stats_cache_set("heat:alpha", &repo_a.path, "activity_heatmap", "fp1", "{\"totalCommits\":1}")
                .unwrap();
            db.stats_cache_set("code:beta", &repo_b.path, "code_stats", "fp2", "{\"sloc\":20}")
                .unwrap();

            // 指纹匹配命中，指纹变化未命中
            assert_eq!(
                db.stats_cache_get("code:alpha", "fp1").unwrap().as_deref(),
                Some("{\"sloc\":10}")
            );
            assert_eq!(db.stats_cache_get("code:alpha", "fp-stale").unwrap(), None);

            // 同 cache_key UPSERT 覆盖旧指纹与负载
            db.stats_cache_set("code:alpha", &repo_a.path, "code_stats", "fp1-next", "{\"sloc\":15}")
                .unwrap();
            assert_eq!(db.stats_cache_get("code:alpha", "fp1").unwrap(), None);
            assert_eq!(
                db.stats_cache_get("code:alpha", "fp1-next").unwrap().as_deref(),
                Some("{\"sloc\":15}")
            );

            // 删除 alpha 书签时连带清理 alpha 的全部缓存，不影响 beta
            db.repo_remove(&repo_a.id).unwrap();
            assert_eq!(db.stats_cache_get("code:alpha", "fp1-next").unwrap(), None);
            assert_eq!(db.stats_cache_get("heat:alpha", "fp1").unwrap(), None);
            assert_eq!(
                db.stats_cache_get("code:beta", "fp2").unwrap().as_deref(),
                Some("{\"sloc\":20}")
            );

            // 显式清理 beta 缓存
            db.stats_cache_delete_repo(&repo_b.path).unwrap();
            assert_eq!(db.stats_cache_get("code:beta", "fp2").unwrap(), None);
        }

        // 重开数据库确认迁移幂等
        let reopened = Database::open(&db_path).unwrap();
        assert_eq!(reopened.repo_list().unwrap().len(), 1);
    }

    #[test]
    fn repo_platform_override_persists_across_auto_updates() {
        let db = Database::open_in_memory().unwrap();
        let repo = db.repo_upsert("/repos/fitbuddy", "FitBuddy", "main").unwrap();
        assert!(repo.platform_auto.is_none());
        assert!(repo.platform_override.is_none());

        let auto_info = RepoPlatformInfo {
            primary: RepoPlatformKind::CrossPlatform,
            sub_platforms: vec![RepoPlatformKind::Ios, RepoPlatformKind::Android],
            framework: Some("Flutter".to_string()),
        };
        let with_auto = db
            .repo_update_platform_auto(&repo.id, &auto_info)
            .unwrap()
            .unwrap();
        assert_eq!(with_auto.platform_auto.as_ref(), Some(&auto_info));
        assert_eq!(with_auto.platform_override, None);

        // User manually overrides to HarmonyOS
        let overridden = db
            .repo_set_platform_override(&repo.id, Some(RepoPlatformKind::Harmony))
            .unwrap();
        assert_eq!(overridden.platform_override, Some(RepoPlatformKind::Harmony));
        assert_eq!(overridden.platform_auto.as_ref(), Some(&auto_info));

        // Subsequent auto re-detection updates platform_auto_json without clearing override
        let next_auto = RepoPlatformInfo {
            primary: RepoPlatformKind::Ios,
            sub_platforms: vec![],
            framework: Some("Xcode · iOS".to_string()),
        };
        let batch_updated = db
            .repo_update_platform_auto_batch(&[(repo.id.clone(), next_auto.clone())])
            .unwrap();
        assert_eq!(batch_updated.len(), 1);
        assert_eq!(batch_updated[0].platform_auto.as_ref(), Some(&next_auto));
        assert_eq!(
            batch_updated[0].platform_override,
            Some(RepoPlatformKind::Harmony)
        );

        // Clearing override falls back to auto
        let cleared = db.repo_set_platform_override(&repo.id, None).unwrap();
        assert_eq!(cleared.platform_override, None);
        assert_eq!(cleared.platform_auto.as_ref(), Some(&next_auto));

        assert!(db
            .repo_set_platform_override("missing-id", Some(RepoPlatformKind::Web))
            .is_err());
    }
}
