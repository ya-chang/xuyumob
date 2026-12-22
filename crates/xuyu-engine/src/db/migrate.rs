//! 迁移框架：schema_version（schema_meta）+ 迁移脚本链 + 迁移前自动快照。

use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{EngineError, Result};
use crate::time::now_ms;
use crate::DATA_FORMAT_VERSION;

#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    pub sql: &'static str,
}

/// 迁移脚本链（只增不改：新版本只能往末尾追加）。
pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "0001_init",
        sql: include_str!("../../migrations/0001_init.sql"),
    },
    Migration {
        version: 2,
        name: "0002_memory_nmafc",
        sql: include_str!("../../migrations/0002_memory_nmafc.sql"),
    },
    Migration {
        version: 3,
        name: "0003_m2_social",
        sql: include_str!("../../migrations/0003_m2_social.sql"),
    },
    Migration {
        version: 4,
        name: "0004_interop_meta",
        sql: include_str!("../../migrations/0004_interop_meta.sql"),
    },
    Migration {
        version: 5,
        name: "0005_m9_backend",
        sql: include_str!("../../migrations/0005_m9_backend.sql"),
    },
    Migration {
        version: 6,
        name: "0006_perf_indexes",
        sql: include_str!("../../migrations/0006_perf_indexes.sql"),
    },
    Migration {
        version: 7,
        name: "0007_moment_reply",
        sql: include_str!("../../migrations/0007_moment_reply.sql"),
    },
];

/// 当前代码支持的最新 schema 版本。
pub const SCHEMA_VERSION: i64 = 7;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationReport {
    pub from_version: i64,
    pub to_version: i64,
    pub applied: Vec<i64>,
    pub snapshot: Option<PathBuf>,
}

/// 迁移前快照保留上限：超出后删最旧（仅限本框架产出的 pre-migrate-*.db）。
pub const SNAPSHOT_RETENTION: usize = 5;

/// 按文件修改时间排序，只保留最新 `keep` 份快照（仅限本框架产出的 pre-migrate-*.db）。
pub fn prune_snapshots(snapshot_dir: &Path, keep: usize) {
    let Ok(rd) = std::fs::read_dir(snapshot_dir) else {
        return;
    };
    let mut snaps: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for entry in rd.flatten() {
        let p = entry.path();
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if entry.file_type().map(|t| t.is_file() && !t.is_symlink()).unwrap_or(false)
            && p.extension().map(|e| e == "db").unwrap_or(false)
            && name.starts_with("pre-migrate-v")
        {
            let ts = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            snaps.push((ts, p));
        }
    }
    if snaps.len() <= keep {
        return;
    }
    snaps.sort_by_key(|(ts, _)| *ts);
    for (_, p) in snaps.iter().take(snaps.len() - keep) {
        let _ = std::fs::remove_file(p);
    }
}

pub fn bootstrap(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS schema_meta (
            key   TEXT PRIMARY KEY NOT NULL,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version    INTEGER PRIMARY KEY NOT NULL,
            name       TEXT NOT NULL,
            applied_at INTEGER NOT NULL
        );",
    )?;
    Ok(())
}

pub fn get_meta(conn: &Connection, key: &str) -> Result<Option<String>> {
    let value = conn
        .query_row(
            "SELECT value FROM schema_meta WHERE key = ?1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    Ok(value)
}

pub fn set_meta(conn: &Connection, key: &str, value: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO schema_meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

pub fn current_version(conn: &Connection) -> Result<i64> {
    bootstrap(conn)?;
    let raw = get_meta(conn, "schema_version")?;
    match raw {
        None => Ok(0),
        Some(v) => v
            .parse::<i64>()
            .ok()
            .filter(|n| *n >= 0)
            .ok_or_else(|| EngineError::Migration(format!("schema_version 非法: {v}"))),
    }
}

/// 迁移前快照：用 `VACUUM INTO` 产出完整一致的数据库副本（WAL 下也包含最新已提交数据）。
fn snapshot_database(
    conn: &Connection,
    snapshot_dir: &Path,
    from_version: i64,
    to_version: i64,
) -> Result<PathBuf> {
    if std::fs::symlink_metadata(snapshot_dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(EngineError::Migration("快照目录是符号链接，拒绝迁移快照".into()));
    }
    std::fs::create_dir_all(snapshot_dir)?;
    let mut target = snapshot_dir.join(format!(
        "pre-migrate-v{from_version}-to-v{to_version}-{}.db",
        now_ms()
    ));
    let mut n = 0u32;
    while std::fs::symlink_metadata(&target).is_ok() {
        n += 1;
        target = snapshot_dir.join(format!(
            "pre-migrate-v{from_version}-to-v{to_version}-{}-{n}.db",
            now_ms()
        ));
    }
    // 快照前把 WAL 刷进主库，保证快照与当前已提交状态一致
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    let escaped = target.to_string_lossy().replace('\'', "''");
    conn.execute_batch(&format!("VACUUM INTO '{escaped}'"))?;
    Ok(target)
}

pub fn migrate_with(
    conn: &mut Connection,
    _db_path: Option<&Path>,
    snapshot_dir: &Path,
    migrations: &[Migration],
) -> Result<MigrationReport> {
    bootstrap(conn)?;
    let from_version = current_version(conn)?;

    // M5 修复轮 P1-24：降级拒绝（旧实现 from_version 高于支持版本静默放行，
    // 新库被旧代码读写即损坏）。现在明确报错，由启动层提示升级应用，绝不重建清库。
    let max_supported = migrations.iter().map(|m| m.version).max().unwrap_or(0);
    if from_version > max_supported {
        return Err(EngineError::Migration(format!(
            "数据来自更新版本的应用（库版本 {from_version} > 本版支持 {max_supported}），已拒绝打开以防数据损坏。请升级应用后重试。"
        )));
    }

    let mut pending: Vec<&Migration> = migrations
        .iter()
        .filter(|m| m.version > from_version)
        .collect();
    pending.sort_by_key(|m| m.version);

    if pending.is_empty() {
        return Ok(MigrationReport {
            from_version,
            to_version: from_version,
            applied: Vec::new(),
            snapshot: None,
        });
    }

    // 迁移链必须严格递增，禁止重复/倒序版本号
    let mut prev = from_version;
    for m in &pending {
        if m.version <= prev {
            return Err(EngineError::Migration(format!(
                "迁移版本号必须严格递增：{} 紧跟在 {} 之后",
                m.version, prev
            )));
        }
        prev = m.version;
    }

    let to_version = pending.last().map(|m| m.version).unwrap_or(from_version);

    // 关键规则：已有数据的库在任何 DDL 之前先快照；新库（version 0）无数据可保，不产生空快照
    let snapshot = if from_version > 0 {
        Some(snapshot_database(conn, snapshot_dir, from_version, to_version)?)
    } else {
        None
    };

    let mut applied = Vec::new();
    for m in pending {
        // 每个迁移单独事务：任一语句失败整步回滚，schema_version 不前进
        let tx = conn.transaction()?;
        tx.execute_batch(m.sql)
            .map_err(|e| EngineError::Migration(format!("migration {} ({}) 失败: {e}", m.version, m.name)))?;
        tx.execute(
            "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
            params![m.version, m.name, now_ms()],
        )?;
        tx.execute(
            "INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![m.version.to_string()],
        )?;
        tx.commit()?;
        applied.push(m.version);
    }

    // 新库首次迁移补齐元信息
    if get_meta(conn, "data_format_version")?.is_none() {
        set_meta(conn, "data_format_version", &DATA_FORMAT_VERSION.to_string())?;
    }
    if get_meta(conn, "created_at")?.is_none() {
        set_meta(conn, "created_at", &now_ms().to_string())?;
    }

    // 迁移成功后清理旧快照，保留最近 SNAPSHOT_RETENTION 份
    prune_snapshots(snapshot_dir, SNAPSHOT_RETENTION);

    Ok(MigrationReport {
        from_version,
        to_version,
        applied,
        snapshot,
    })
}