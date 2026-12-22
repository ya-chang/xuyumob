use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use tauri::async_runtime::JoinHandle;
use xuyu_engine::db::Database;
use xuyu_engine::engine::chat_engine::ChatEngine;
use xuyu_engine::time::now_ms;


/// 锁中毒恢复：持锁线程 panic 后 Mutex 中毒，旧代码 expect/map_err 会让之后
/// 每次点按钮都 panic/报错（偶发闪退后连环闪退）。数据本身（SQLite 连接/任务表）
/// 在中毒后仍可用，恢复 guard 继续服务；panic 本身由 panic hook 落日志定位。
pub fn lock_recover<'a, T>(m: &'a Mutex<T>) -> MutexGuard<'a, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// panic 日志目录（init_state 时注入；hook 在此之前触发则只走默认输出）。
static PANIC_LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 安装 panic hook：把 panic 位置/信息脱敏后追加到 logs/app.log（与业务日志同文件，
/// 前端 log_tail 可直接读到），再链回默认 hook。轻量：无新依赖、单次追加写。
pub fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if let Some(dir) = PANIC_LOG_DIR.get() {
            let loc = info
                .location()
                .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
                .unwrap_or_else(|| "unknown".to_string());
            let msg = if let Some(s) = info.payload().downcast_ref::<&str>() {
                s.to_string()
            } else if let Some(s) = info.payload().downcast_ref::<String>() {
                s.clone()
            } else {
                "non-string panic payload".to_string()
            };
            let thread = std::thread::current()
                .name()
                .unwrap_or("unnamed")
                .to_string();
            let _ = append_log(dir, "PANIC", &format!("thread={thread} at {loc}: {msg}"));
        }
        default_hook(info);
    }));
}

/// 一条正在进行的生成任务（Rust 持有请求；切后台/切页不丢结果）。
pub struct ChatJob {
    /// 引擎调用任务（可中止；中止后由外层任务落库已生成内容并标记 stopped）。
    pub inner: JoinHandle<()>,
    pub cancelled: Arc<AtomicBool>,
}

/// 应用全局状态：数据目录、数据库句柄（Mutex 串行化写入）、聊天引擎与日志目录。
#[allow(dead_code)]
pub struct AppState {
    /// 应用私有数据目录（预留：后续备份/导入导出用）
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    /// 迁移前快照目录
    pub snapshot_dir: PathBuf,
    pub log_dir: PathBuf,
    pub db: Arc<Mutex<Database>>,
    /// M5 修复轮 P1-24：坏库自愈说明（None=正常启动；Some=已重建空库，需从备份恢复）。
    pub db_recovery: Option<String>,
    /// 聊天引擎（记忆 NMAFC + 情感 11 维 + 管线），朋友级状态互不串。
    pub engine: Arc<ChatEngine>,
    /// 朋友 ID → 生成中任务
    pub jobs: Arc<Mutex<HashMap<String, ChatJob>>>,
    /// 全局生成锁（M2 审计④）：Memory/Emotion 的「当前角色」是共享状态，
    /// 两位朋友同时生成会把记录/情感串到对方头上；整条生成管线持锁串行执行。
    pub gen_lock: Arc<tokio::sync::Mutex<()>>,
    /// 数据纪元：清空/导入时递增，在途生成任务收尾时据此放弃落库，
    /// 防清空/恢复后被旧回复写回（复活已删数据）。
    pub data_epoch: Arc<AtomicU64>,
}

impl AppState {
    pub fn log(&self, level: &str, message: &str) {
        let _ = append_log(&self.log_dir, level, message);
    }
}

/// 日志脱敏：永不落 Key 明文。覆盖形态（M5 修复轮 P1-28）：
/// ① `sk-xxxx` 长串；② `Bearer <token>`（含小写 bearer）；③ 疑似密钥长串
/// （≥40 位 base64/hex 字符且大小写+数字混合）。普通句子/URL 不受影响。
pub fn sanitize_log_message(message: &str) -> String {
    // 先走引擎统一脱敏（api_key/apiKey/x-api-key/Authorization Basic 等赋值形态），
    // 再走下方长串启发式。
    let message = &xuyu_engine::providers::redact_secrets(message);
    let bytes = message.as_bytes();
    let mut out = String::with_capacity(message.len());
    let mut i = 0usize;
    let is_token_char = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'-' || c == b'+' || c == b'=' || c == b'/';
    while i < bytes.len() {
        let rest = &message[i..];
        // ① sk- 前缀
        if rest.starts_with("sk-") {
            let tail = &rest[3..];
            let run = tail
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                .count();
            if run >= 12 {
                out.push_str("[REDACTED]");
                i += 3 + run;
                continue;
            }
        }
        // ② Bearer <token>（字节级大小写不敏感；旧实现每位置整串
        // to_ascii_lowercase，长消息 O(n²) 分配）
        if rest.len() >= 7 && rest.as_bytes()[..7].eq_ignore_ascii_case(b"bearer ") {
            let tail = &rest[7..];
            let run = tail
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-' || *c == '.' || *c == '+' || *c == '=' || *c == '/')
                .count();
            if run >= 12 {
                out.push_str("Bearer [REDACTED]");
                i += 7 + run;
                continue;
            }
        }
        // ③ 疑似密钥长串：≥40 连续 token 字符且含大小写字母+数字（避免误伤中文/URL 短段）
        if is_token_char(bytes[i]) {
            let run = rest
                .bytes()
                .take_while(|b| is_token_char(*b))
                .count();
            let seg = &rest[..run];
            let mixed = run >= 40
                && seg.bytes().any(|b| b.is_ascii_uppercase())
                && seg.bytes().any(|b| b.is_ascii_lowercase())
                && seg.bytes().any(|b| b.is_ascii_digit());
            if mixed {
                out.push_str("[REDACTED]");
                i += run;
                continue;
            }
            out.push_str(seg);
            i += run;
            continue;
        }
        let Some(ch) = rest.chars().next() else { break };
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 单个日志文件上限：超过后轮转（app.log → app.log.1 → …）。
pub const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
/// 轮转文件保留上限（app.log.1 … app.log.N，超出删最旧）。
pub const MAX_LOG_ROTATED: u32 = 3;

fn rotate_logs(log_dir: &Path) {
    let _ = fs::remove_file(log_dir.join(format!("app.log.{MAX_LOG_ROTATED}")));
    for i in (1..MAX_LOG_ROTATED).rev() {
        let _ = fs::rename(
            log_dir.join(format!("app.log.{i}")),
            log_dir.join(format!("app.log.{}", i + 1)),
        );
    }
    let _ = fs::rename(log_dir.join("app.log"), log_dir.join("app.log.1"));
}

pub fn append_log(log_dir: &Path, level: &str, message: &str) -> std::io::Result<()> {
    if fs::symlink_metadata(log_dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "日志目录是符号链接",
        ));
    }
    fs::create_dir_all(log_dir)?;
    let path = log_dir.join("app.log");
    if fs::symlink_metadata(&path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "日志文件是符号链接",
        ));
    }
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() >= MAX_LOG_BYTES {
            rotate_logs(log_dir);
        }
    }
    let capped: String = message.chars().take(8192).collect();
    let clean = sanitize_log_message(&capped).replace(['\r', '\n'], " ");
    let level = match level {
        "INFO" | "WARN" | "ERROR" | "PANIC" | "DEBUG" => level,
        _ => "INFO",
    };
    let line = format!("{} {} {}\n", now_ms(), level, clean);
    let mut file = fs::OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(line.as_bytes())
}

/// 初始化数据目录：建库、跑迁移链（迁移前自动快照）、写启动日志。
/// M5 修复轮 P1-24：数据库损坏启动自愈。打开/迁移失败时把坏库改名备份（保留证据），
/// 新建空库并返回说明（None=正常）。坏库不再让应用启动即死。
fn open_or_recover(
    db_path: &Path,
    snapshot_dir: &Path,
) -> Result<
    (
        Database,
        xuyu_engine::db::migrate::MigrationReport,
        Option<String>,
    ),
    String,
> {
    let try_open = || -> Result<(Database, xuyu_engine::db::migrate::MigrationReport), String> {
        let mut db = Database::open(db_path).map_err(|e| format!("打开失败: {e}"))?;
        let report = db.migrate(snapshot_dir).map_err(|e| format!("迁移失败: {e}"))?;
        Ok((db, report))
    };
    match try_open() {
        Ok((db, report)) => Ok((db, report, None)),
        Err(reason) => {
            // 只有明确的损坏类错误才重建：降级、磁盘满、权限、快照失败等
            // 非损坏错误直接失败明示，绝不把好库改名成 corrupt 造成「数据全丢」。
            let lower = reason.to_ascii_lowercase();
            let is_corrupt = lower.contains("not a database")
                || lower.contains("database disk image is malformed")
                || lower.contains("file is encrypted")
                || lower.contains("database header")
                || reason.contains("schema_version 非法");
            if !is_corrupt {
                return Err(reason);
            }
            let ts = xuyu_engine::time::now_ms();
            let corrupt = db_path.with_file_name(format!("xuyu.db.corrupt-{ts}"));
            std::fs::rename(db_path, &corrupt)
                .map_err(|e| format!("{reason}；坏库改名保留失败：{e}"))?;
            // WAL/SHM 随坏库一并改名保留（可能含最新提交，不直接删除）。
            let _ = std::fs::rename(
                db_path.with_extension("db-wal"),
                corrupt.with_extension("corrupt-wal"),
            );
            let _ = std::fs::rename(
                db_path.with_extension("db-shm"),
                corrupt.with_extension("corrupt-shm"),
            );
            prune_corrupt_backups(db_path, 5);
            let mut db = Database::open(db_path).map_err(|e| format!("重建数据库失败: {e}"))?;
            let report = db
                .migrate(snapshot_dir)
                .map_err(|e| format!("重建迁移失败: {e}"))?;
            let name = corrupt
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "xuyu.db.corrupt".to_string());
            Ok((
                db,
                report,
                Some(format!(
                    "数据库损坏已重建（原因：{reason}；原文件已备份为 {name}）。聊天与设置为空，请到「数据备份」导入最近备份恢复。"
                )),
            ))
        }
    }
}

/// 坏库证据保留上限：超出删最旧（只删 xuyu.db.corrupt-* 普通文件）。
fn prune_corrupt_backups(db_path: &Path, keep: usize) {
    let Some(dir) = db_path.parent() else { return };
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter(|e| {
            e.file_type().map(|t| t.is_file() && !t.is_symlink()).unwrap_or(false)
                && e.file_name().to_string_lossy().starts_with("xuyu.db.corrupt-")
                && !e.file_name().to_string_lossy().ends_with("-wal")
                && !e.file_name().to_string_lossy().ends_with("-shm")
        })
        .map(|e| {
            (
                e.metadata()
                    .and_then(|m| m.modified())
                    .unwrap_or(std::time::SystemTime::UNIX_EPOCH),
                e.path(),
            )
        })
        .collect();
    if files.len() <= keep {
        return;
    }
    files.sort_by_key(|(ts, _)| *ts);
    for (_, p) in files.iter().take(files.len() - keep) {
        let _ = fs::remove_file(p);
    }
}

pub fn init_state(data_dir: &Path) -> Result<AppState, String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    let db_path = data_dir.join("xuyu.db");
    let snapshot_dir = data_dir.join("snapshots");
    let log_dir = data_dir.join("logs");
    let _ = PANIC_LOG_DIR.set(log_dir.clone());

    // M5 修复轮 P1-24：数据库损坏启动自愈——旧实现 open/migrate 失败即启动死（白屏）；
    // 现备份损坏文件（保留证据）后新建空库，recovery_note 供 UI 明示需从备份恢复。
    let (db, report, db_recovery) = open_or_recover(&db_path, &snapshot_dir)?;
    let schema = db.schema_version().unwrap_or(-1);

    let db = Arc::new(Mutex::new(db));
    let memory = Arc::new(xuyu_engine::engine::memory::Memory::with_store(Arc::new(
        xuyu_engine::db::memory_store::SqliteMemoryStore::new(db.clone()),
    )));
    let emotion = Arc::new(xuyu_engine::engine::emotion::Emotion::with_base(
        data_dir.join("emotions"),
    ));
    let engine = Arc::new(ChatEngine::new(memory, emotion));

    let state = AppState {
        data_dir: data_dir.to_path_buf(),
        db_path,
        snapshot_dir,
        log_dir,
        db,
        engine,
        jobs: Arc::new(Mutex::new(HashMap::new())),
        gen_lock: Arc::new(tokio::sync::Mutex::new(())),
        data_epoch: Arc::new(AtomicU64::new(0)),
        db_recovery,
    };

    // P02 D7A：首次启动预置 1 位可删示例朋友（删除后不复活、升级不重复预置）。
    {
        let db_guard = lock_recover(&state.db);
        if let Err(e) = xuyu_engine::db::social_ops::seed_example_friend_if_needed(db_guard.conn()) {
            let _ = append_log(&state.log_dir, "WARN", &format!("示例朋友预置失败：{e}"));
        }
    }

    state.log(
        "INFO",
        &format!(
            "app started version={} versionCode={} schema={} migratedFrom={} migratedTo={} applied={:?}",
            env!("CARGO_PKG_VERSION"),
            env!("XUYU_VERSION_CODE"),
            schema,
            report.from_version,
            report.to_version,
            report.applied
        ),
    );
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use xuyu_engine::keystore::{status_of, FileVault, KeyBackend};

    fn dir_contains(root: &Path, needle: &[u8]) -> Vec<String> {
        let mut hits = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else { continue };
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if let Ok(bytes) = fs::read(&p) {
                    if bytes.windows(needle.len()).any(|w| w == needle) {
                        hits.push(p.to_string_lossy().into_owned());
                    }
                }
            }
        }
        hits
    }

    #[test]
    fn sanitize_log_message_redacts_key_like_tokens() {
        let raw = "call provider with sk-abcdefghijklmnop1234567890 and Bearer token";
        let clean = sanitize_log_message(raw);
        assert!(!clean.contains("abcdefghijklmnop"));
        assert!(clean.contains("[REDACTED]"));
        assert!(clean.contains("call provider with"));
        // 普通短横线文本不受影响
        assert_eq!(sanitize_log_message("key_ref=provider:openai masked=sk-…7766"), "key_ref=provider:openai masked=sk-…7766");
    }

    #[test]
    fn append_log_rotates_and_caps_files() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        // 造一个超过上限的日志
        let big = "x".repeat((MAX_LOG_BYTES + 16) as usize);
        append_log(&log_dir, "INFO", &big).unwrap();
        assert!(log_dir.join("app.log").exists());

        // 再写一条触发轮转
        append_log(&log_dir, "INFO", "after-rotate").unwrap();
        assert!(log_dir.join("app.log.1").exists(), "旧日志应轮转为 app.log.1");
        let current = fs::read_to_string(log_dir.join("app.log")).unwrap();
        assert!(current.contains("after-rotate"));
        assert!(current.len() < 512, "轮转后当前日志不应还带着超限内容");

        // 反复轮转不超上限：最多 MAX_LOG_ROTATED 个轮转文件
        for i in 0..(MAX_LOG_ROTATED + 2) {
            let _ = fs::write(log_dir.join("app.log"), "x".repeat(MAX_LOG_BYTES as usize + 1));
            append_log(&log_dir, "INFO", &format!("turn-{i}")).unwrap();
        }
        let rotated = fs::read_dir(&log_dir)
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with("app.log.")
            })
            .count();
        assert!(rotated <= MAX_LOG_ROTATED as usize, "轮转文件超过上限：{rotated}");
    }

    /// M5 修复轮 P1-24：坏库启动自愈——旧实现 open 失败即启动死；现备份坏库+新建空库+明示。
    #[test]
    fn init_state_recovers_from_corrupt_db_and_keeps_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("appdata");
        fs::create_dir_all(&data_dir).unwrap();
        fs::write(data_dir.join("xuyu.db"), b"NOT A SQLITE DATABASE - garbage bytes").unwrap();
        let state = init_state(&data_dir).expect("坏库不再让启动失败");
        let note = state.db_recovery.as_deref().expect("应给出自愈说明");
        assert!(note.contains("数据库损坏"), "说明应明示损坏重建: {note}");
        // 证据保留：坏库改名备份
        let kept = fs::read_dir(&data_dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.file_name().to_string_lossy().contains("xuyu.db.corrupt-"));
        assert!(kept, "坏库应改名保留证据");
        // 新库可正常读写（迁移完成、schema 可查）
        let ver: String = state
            .db
            .lock()
            .unwrap()
            .conn()
            .query_row(
                "SELECT value FROM schema_meta WHERE key = 'schema_version'",
                [],
                |r| r.get(0),
            )
            .expect("新库 schema 可查");
        assert!(!ver.is_empty());
    }

    #[test]
    fn init_state_creates_db_and_logs_never_contain_plaintext_key() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("appdata");
        let state = init_state(&data_dir).unwrap();
        let log = fs::read_to_string(state.log_dir.join("app.log")).unwrap();
        assert!(log.contains("app started"));
        assert!(log.contains(&format!("version={}", env!("CARGO_PKG_VERSION"))));

        let secret = "sk-xuyu-HOST-TEST-0123456789abcdef-SECRET";
        let vault = FileVault::open(data_dir.join("keystore")).unwrap();
        vault.put("provider:openai", secret).unwrap();
        let st = status_of(&vault, "provider:openai").unwrap();
        assert!(st.exists);
        state.log(
            "INFO",
            &format!(
                "keystore store key_ref={} masked={} backend={} raw={}",
                st.key_ref,
                st.masked.clone().unwrap_or_default(),
                st.backend,
                secret
            ),
        );
        let hits = dir_contains(&data_dir, secret.as_bytes());
        assert!(hits.is_empty(), "数据目录中出现明文 Key：{hits:?}");
        assert!(vault.get("provider:openai").unwrap().as_deref() == Some(secret));
    }
}

    /// M5 修复轮 P1-28：日志脱敏补 Bearer 与疑似密钥长串（大小写+数字混合 ≥40）。
    #[test]
    fn sanitize_log_covers_bearer_and_long_secret() {
        let bearer = "Authorization: Bearer abcdefghijklmnop123456 ok";
        let s = sanitize_log_message(bearer);
        assert!(!s.contains("abcdefghijklmnop123456"), "Bearer token 须脱敏: {s}");
        assert!(s.contains("Bearer [REDACTED]"), "{s}");
        let long = "kQ3fRt9xLm2Zp7Wv8Yb4Nc6Hd1Gs5Jf0Aa9Bb8Cc7Dd6Ee5Ff4Gg3Hh2Ii1Jj0Kk9Ll8Mm7Nn";
        let s2 = sanitize_log_message(&format!("meta={long}"));
        assert!(!s2.contains(long), "疑似密钥长串须脱敏: {s2}");
        let plain = "用户在 2026-12-20 12 时发送了一条 normal message with url https://api.example.com/v1 chat";
        assert_eq!(sanitize_log_message(plain), plain, "普通文本不得误伤");
        assert!(sanitize_log_message("sk-xuyu-TEST-0123456789abcd").contains("[REDACTED]"));
    }
