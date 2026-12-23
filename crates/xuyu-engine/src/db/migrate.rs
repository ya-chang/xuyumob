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
    Migration {
        version: 8,
        name: "0008_stats_indexes",
        sql: include_str!("../../migrations/0008_stats_indexes.sql"),
    },
];

/// 当前代码支持的最新 schema 版本。
pub const SCHEMA_VERSION: i64 = 8;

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

/// 把迁移 SQL 切成单条语句（尊重单引号字符串与 -- 行注释；迁移脚本不含
/// 触发器 BEGIN…END 多语句体——0001 的触发器是例外，见 split 兜底）。
/// 切分失败/含触发器时返回 None，调用方整段 execute_batch 原路径执行，
/// 绝不因加速改造改变语义。
fn split_statements(sql: &str) -> Option<Vec<String>> {
    if sql.to_ascii_uppercase().contains("CREATE TRIGGER") {
        return None;
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut chars = sql.chars().peekable();
    let mut in_str = false;
    while let Some(c) = chars.next() {
        if in_str {
            cur.push(c);
            if c == '\'' {
                if chars.peek() == Some(&'\'') {
                    cur.push(chars.next().unwrap());
                } else {
                    in_str = false;
                }
            }
            continue;
        }
        match c {
            '\'' => {
                in_str = true;
                cur.push(c);
            }
            '-' if chars.peek() == Some(&'-') => {
                // 行注释整段保留进当前语句（SQLite 可解析），避免注释里的 ; 切错。
                cur.push(c);
                for c2 in chars.by_ref() {
                    cur.push(c2);
                    if c2 == '\n' {
                        break;
                    }
                }
            }
            ';' => {
                cur.push(c);
                let stmt = cur.trim().to_string();
                if !stmt.trim_matches(|x: char| x == ';' || x.is_whitespace()).is_empty()
                    && stmt.lines().any(|l| !l.trim().is_empty() && !l.trim().starts_with("--"))
                {
                    out.push(stmt);
                }
                cur = String::new();
            }
            _ => cur.push(c),
        }
    }
    if in_str {
        return None;
    }
    let tail = cur.trim();
    if tail.lines().any(|l| !l.trim().is_empty() && !l.trim().starts_with("--")) {
        out.push(tail.to_string());
    }
    Some(out)
}

/// 语句是否为纯索引 DDL（CREATE [UNIQUE] INDEX / DROP INDEX）。
fn is_index_ddl(stmt: &str) -> bool {
    let body: String = stmt
        .lines()
        .filter(|l| !l.trim().starts_with("--"))
        .collect::<Vec<_>>()
        .join(" ");
    let up = body.trim_start().to_ascii_uppercase();
    up.starts_with("CREATE INDEX")
        || up.starts_with("CREATE UNIQUE INDEX")
        || up.starts_with("DROP INDEX")
}

/// 待执行迁移是否全部为纯索引 DDL：索引可重建、事务内原子，
/// 不触碰任何业务数据——此时跳过迁移前全库 VACUUM INTO 快照
/// （GB 级库上快照拷贝本身就是分钟级 + 双倍磁盘占用，如 0006/0008
/// 单独升级）。任一语句非索引 DDL（含切分兜底）即照常快照。
fn index_only(pending: &[&Migration]) -> bool {
    !pending.is_empty()
        && pending.iter().all(|m| match split_statements(m.sql) {
            Some(stmts) => !stmts.is_empty() && stmts.iter().all(|s| is_index_ddl(s)),
            None => false,
        })
}

/// 迁移期会话加速 PRAGMA（大表 CREATE INDEX 的 sorter 是主要耗时）：
/// 大 page cache + 排序临时 B 树驻内存 + mmap + 多线程排序（不支持时
/// SQLite 静默忽略 threads 设置）。synchronous 降为 NORMAL：WAL 下
/// 仍保证已提交事务不丢（仅断电可能丢最后一个 checkpoint 前的提交，
/// 而迁移每步单独事务、失败可重跑；且非索引迁移另有全库快照兜底）。
/// 返回恢复语句，迁移结束（含失败路径）必须执行，避免污染常驻连接。
fn apply_migration_pragmas(conn: &Connection) -> String {
    let read = |name: &str| -> i64 {
        conn.query_row(&format!("PRAGMA {name}"), [], |r| r.get(0))
            .unwrap_or(0)
    };
    let (cache, temp, sync, mmap) = (
        read("cache_size"),
        read("temp_store"),
        read("synchronous"),
        read("mmap_size"),
    );
    let _ = conn.execute_batch(
        "PRAGMA cache_size = -131072;\
         PRAGMA temp_store = MEMORY;\
         PRAGMA synchronous = NORMAL;\
         PRAGMA mmap_size = 268435456;\
         PRAGMA threads = 4;",
    );
    format!(
        "PRAGMA cache_size = {cache}; PRAGMA temp_store = {temp}; \
         PRAGMA synchronous = {sync}; PRAGMA mmap_size = {mmap}; PRAGMA threads = 0;"
    )
}

/// 执行单个迁移：非索引语句先行、索引 DDL 延后到本迁移末尾
/// （同一事务内，语义不变；建表/加列后的数据回填不再逐行维护
/// 本迁移新建的索引，大表迁移少一轮索引写放大）。
/// 可延后的索引 DDL：唯一索引不延后（后续语句可能依赖其冲突语义），
/// DROP INDEX 也不延后（后续建同名索引/依赖其不存在的语句语义优先）。
fn is_deferrable_index_ddl(stmt: &str) -> bool {
    let body: String = stmt
        .lines()
        .filter(|l| !l.trim().starts_with("--"))
        .collect::<Vec<_>>()
        .join(" ");
    body.trim_start()
        .to_ascii_uppercase()
        .starts_with("CREATE INDEX")
}

fn execute_migration(tx: &rusqlite::Transaction<'_>, m: &Migration) -> Result<()> {
    let map_err = |e: rusqlite::Error| {
        EngineError::Migration(format!("migration {} ({}) 失败: {e}", m.version, m.name))
    };
    match split_statements(m.sql) {
        Some(stmts) => {
            for stmt in stmts.iter().filter(|s| !is_deferrable_index_ddl(s)) {
                tx.execute_batch(stmt).map_err(map_err)?;
            }
            for stmt in stmts.iter().filter(|s| is_deferrable_index_ddl(s)) {
                tx.execute_batch(stmt).map_err(map_err)?;
            }
            Ok(())
        }
        None => tx.execute_batch(m.sql).map_err(map_err),
    }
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

    // 关键规则：已有数据的库在任何 DDL 之前先快照；新库（version 0）无数据可保，不产生空快照。
    // 例外：待执行全部为纯索引 DDL（如单独升 0008）时跳过全库快照——索引可重建、
    // 事务原子、不动业务数据，GB 级库省掉整库拷贝（见 index_only）。
    let snapshot = if from_version > 0 && !index_only(&pending) {
        Some(snapshot_database(conn, snapshot_dir, from_version, to_version)?)
    } else {
        None
    };

    let restore_pragmas = apply_migration_pragmas(conn);
    let run = (|| -> Result<Vec<i64>> {
        let mut applied = Vec::new();
        for m in &pending {
            // 每个迁移单独事务：任一语句失败整步回滚，schema_version 不前进
            let tx = conn.transaction()?;
            execute_migration(&tx, m)?;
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
        Ok(applied)
    })();
    // 无论成败恢复会话 PRAGMA，不把迁移期大 cache/弱同步留给常驻连接。
    let _ = conn.execute_batch(&restore_pragmas);
    let applied = run?;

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
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_statements_respects_strings_and_comments() {
        let stmts = split_statements(
            "-- 注释里有 ; 分号\nCREATE TABLE t (a TEXT DEFAULT 'x;y');\nCREATE INDEX i ON t (a);",
        )
        .unwrap();
        assert_eq!(stmts.len(), 2);
        assert!(is_index_ddl(&stmts[1]));
        assert!(!is_index_ddl(&stmts[0]));
        // 触发器多语句体走整段兜底
        assert!(split_statements(
            "CREATE TRIGGER tr AFTER INSERT ON t BEGIN SELECT 1; SELECT 2; END;"
        )
        .is_none());
    }

    #[test]
    fn index_only_migrations_are_detected() {
        // 0006/0008 单独升级 = 纯索引；0001/0002/0005 含建表加列，必须快照
        assert!(index_only(&[&MIGRATIONS[5]]));
        assert!(index_only(&[&MIGRATIONS[7]]));
        assert!(index_only(&[&MIGRATIONS[5], &MIGRATIONS[7]]));
        assert!(!index_only(&[&MIGRATIONS[0]]));
        assert!(!index_only(&[&MIGRATIONS[1]]));
        assert!(!index_only(&[&MIGRATIONS[4], &MIGRATIONS[5]]));
        assert!(!index_only(&[]));
    }

    #[test]
    fn upgrade_to_0008_skips_snapshot_and_keeps_data() {
        let dir = tempfile::tempdir().unwrap();
        let snap = dir.path().join("snap");
        let mut conn = Connection::open_in_memory().unwrap();
        // 先升到 v7（新库无快照），塞一行消息再升 v8
        migrate_with(&mut conn, None, &snap, &MIGRATIONS[..7]).unwrap();
        conn.execute(
            "INSERT INTO friends (id, name, created_at, updated_at) VALUES ('f1','甲',1,1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversations (id, friend_id, created_at, updated_at)
             VALUES ('c1','f1',1,1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages (id, friend_id, conversation_id, role, content, created_at, updated_at)
             VALUES ('m1','f1','c1','user','hi',1,1)",
            [],
        )
        .unwrap();
        let report = migrate_with(&mut conn, None, &snap, MIGRATIONS).unwrap();
        assert_eq!(report.applied, vec![8]);
        assert!(report.snapshot.is_none(), "纯索引迁移不应做全库快照拷贝");
        let n: i64 = conn
            .query_row("SELECT count(*) FROM messages", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1);
        for idx in [
            "idx_memories_friend_layer_weight",
            "idx_messages_api_usage_time",
            "idx_messages_system_alive",
        ] {
            let c: i64 = conn
                .query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='index' AND name=?1",
                    [idx],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(c, 1, "{idx} 应已创建");
        }
        // 迁移期 PRAGMA 已恢复（cache_size 回到默认值量级、非 -131072）
        let cache: i64 = conn
            .query_row("PRAGMA cache_size", [], |r| r.get(0))
            .unwrap();
        assert_ne!(cache, -131072);
    }

    #[test]
    fn data_migration_still_snapshots() {
        let dir = tempfile::tempdir().unwrap();
        let snap = dir.path().join("snap");
        let mut conn = Connection::open_in_memory().unwrap();
        migrate_with(&mut conn, None, &snap, &MIGRATIONS[..1]).unwrap();
        let report = migrate_with(&mut conn, None, &snap, &MIGRATIONS[..2]).unwrap();
        assert!(report.snapshot.is_some(), "含加列的迁移必须先快照");
    }
}
