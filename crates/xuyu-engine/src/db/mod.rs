//! SQLite 数据层：打开/配置连接、迁移、事务与朋友隔离的业务查询原语。

pub mod chat_ops;
pub mod m9_ops;
pub mod memory_store;
pub mod migrate;
pub mod ops;
pub mod social_ops;

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, Transaction};

use crate::error::Result;
use migrate::{migrate_with, Migration, MigrationReport};

/// 数据库句柄。所有写操作都通过事务（`with_transaction`）或迁移链执行。
pub struct Database {
    conn: Connection,
    path: Option<PathBuf>,
}

impl Database {
    /// 打开（或创建）文件数据库：自动建父目录，启用外键、WAL、busy_timeout。
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        let db = Self {
            conn,
            path: Some(path.to_path_buf()),
        };
        db.configure()?;
        Ok(db)
    }

    /// 内存数据库（单测用）。外键同样开启，保证隔离/约束测试与真库一致。
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        let db = Self { conn, path: None };
        db.configure()?;
        Ok(db)
    }

    fn configure(&self) -> Result<()> {
        self.conn.pragma_update(None, "foreign_keys", "ON")?;
        // secure_delete：删除时覆写旧内容，清空/删朋友后 freelist 不留可恢复原文。
        self.conn.pragma_update(None, "secure_delete", "ON")?;
        self.conn.busy_timeout(Duration::from_secs(5))?;
        if self.path.is_some() {
            let _: String = self
                .conn
                .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
            self.conn.pragma_update(None, "synchronous", "NORMAL")?;
        }
        Ok(())
    }

    /// 按迁移链升级到最新版本；已有数据的库在升级前自动快照到 `snapshot_dir`。
    pub fn migrate(&mut self, snapshot_dir: &Path) -> Result<MigrationReport> {
        let path = self.path.clone();
        migrate_with(&mut self.conn, path.as_deref(), snapshot_dir, migrate::MIGRATIONS)
    }

    /// 自定义迁移链（测试迁移框架 / 快照 / 回滚用）。
    pub fn migrate_with(
        &mut self,
        snapshot_dir: &Path,
        migrations: &[Migration],
    ) -> Result<MigrationReport> {
        let path = self.path.clone();
        migrate_with(&mut self.conn, path.as_deref(), snapshot_dir, migrations)
    }

    pub fn conn(&self) -> &Connection {
        &self.conn
    }

    pub fn conn_mut(&mut self) -> &mut Connection {
        &mut self.conn
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn schema_version(&self) -> Result<i64> {
        migrate::current_version(&self.conn)
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>> {
        migrate::get_meta(&self.conn, key)
    }

    /// 所有写操作的统一入口：闭包返回 Err 时事务自动回滚，返回 Ok 时提交。
    pub fn with_transaction<T>(&mut self, f: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let tx = self.conn.transaction()?;
        let value = f(&tx)?;
        tx.commit()?;
        Ok(value)
    }
}
/// COMMIT 失败时尝试 ROLLBACK：手写事务的 COMMIT 本身失败若直接返回，
/// 事务可能仍悬空，后续无关写操作提交时会把本应回滚的数据一并带上。
pub fn commit_or_rollback(conn: &Connection) -> Result<()> {
    if let Err(e) = conn.execute("COMMIT", []) {
        let _ = conn.execute("ROLLBACK", []);
        return Err(e.into());
    }
    Ok(())
}
