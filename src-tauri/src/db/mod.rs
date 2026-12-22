use std::collections::HashMap;
use std::fmt;
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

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

const MIGRATIONS: &[(i64, &str, &str)] = &[(1, "001_initial_schema", MIGRATION_001_INITIAL)];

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
    pub pinned_at: Option<i64>,
    pub last_opened_at: i64,
    pub created_at: i64,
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
        let mut stmt = conn.prepare(
            "SELECT id, path, name, head_label, pinned_at, last_opened_at, created_at
             FROM repositories
             ORDER BY (pinned_at IS NOT NULL) DESC, pinned_at DESC, last_opened_at DESC, created_at DESC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(RepoRecord {
                id: row.get(0)?,
                path: row.get(1)?,
                name: row.get(2)?,
                head_label: row.get(3)?,
                pinned_at: row.get(4)?,
                last_opened_at: row.get(5)?,
                created_at: row.get(6)?,
            })
        })?;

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
        let now = now_unix_millis();
        let new_id = Uuid::new_v4().to_string();

        conn.execute(
            "INSERT INTO repositories (id, path, name, head_label, pinned_at, last_opened_at, created_at)
             VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?5)
             ON CONFLICT(path) DO UPDATE SET
               name = excluded.name,
               head_label = excluded.head_label,
               last_opened_at = CASE
                 WHEN excluded.last_opened_at <= repositories.last_opened_at
                   THEN repositories.last_opened_at + 1
                 ELSE excluded.last_opened_at
               END",
            params![new_id, trimmed_path, effective_name, effective_head, now],
        )?;

        let record = conn.query_row(
            "SELECT id, path, name, head_label, pinned_at, last_opened_at, created_at
             FROM repositories
             WHERE path = ?1",
            params![trimmed_path],
            |row| {
                Ok(RepoRecord {
                    id: row.get(0)?,
                    path: row.get(1)?,
                    name: row.get(2)?,
                    head_label: row.get(3)?,
                    pinned_at: row.get(4)?,
                    last_opened_at: row.get(5)?,
                    created_at: row.get(6)?,
                })
            },
        )?;

        Ok(record)
    }

    pub fn repo_remove(&self, id: &str) -> Result<(), DbError> {
        let conn = self.lock_conn()?;
        conn.execute("DELETE FROM repositories WHERE id = ?1", params![id])?;
        Ok(())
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

        for expected in ["schema_migrations", "app_kv", "repositories"] {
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

        assert!(indexes.contains(&"idx_repositories_order".to_string()));

        let applied_version: i64 = conn
            .query_row("SELECT MAX(version) FROM schema_migrations", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(applied_version, 1);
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
        db.kv_set("monogit.gitTermMode", "en-verbs", true).unwrap();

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

        assert!(db.repo_upsert("   ", "blank", "main").is_err());
    }
}
