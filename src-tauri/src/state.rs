use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::async_runtime::JoinHandle;
use xuyu_engine::db::Database;
use xuyu_engine::engine::chat_engine::ChatEngine;
use xuyu_engine::time::now_ms;

/// 一条正在进行的生成任务（Rust 持有请求；切后台/切页不丢结果）。
pub struct ChatJob {
    /// 引擎调用任务（可中止；中止后由外层任务落库已生成内容并标记 stopped）。
    pub inner: JoinHandle<()>,
    pub cancelled: Arc<AtomicBool>,
    pub partial: Arc<Mutex<String>>,
}

impl ChatJob {
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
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
    /// 聊天引擎（记忆 NMAFC + 情感 11 维 + 管线），朋友级状态互不串。
    pub engine: Arc<ChatEngine>,
    /// 朋友 ID → 生成中任务
    pub jobs: Arc<Mutex<HashMap<String, ChatJob>>>,
    /// 全局生成锁（M2 审计④）：Memory/Emotion 的「当前角色」是共享状态，
    /// 两位朋友同时生成会把记录/情感串到对方头上；整条生成管线持锁串行执行。
    pub gen_lock: Arc<tokio::sync::Mutex<()>>,
}

impl AppState {
    pub fn log(&self, level: &str, message: &str) {
        let _ = append_log(&self.log_dir, level, message);
    }
}

/// 日志脱敏：把形似 `sk-xxxx` 的长串替换为 [REDACTED]，日志永不落 Key 明文。
pub fn sanitize_log_message(message: &str) -> String {
    let bytes = message.as_bytes();
    let mut out = String::with_capacity(message.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let rest = &message[i..];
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
        let ch = rest.chars().next().unwrap();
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
    fs::create_dir_all(log_dir)?;
    let path = log_dir.join("app.log");
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() >= MAX_LOG_BYTES {
            rotate_logs(log_dir);
        }
    }
    let clean = sanitize_log_message(message).replace(['\r', '\n'], " ");
    let line = format!("{} {} {}\n", now_ms(), level, clean);
    let mut file = fs::OpenOptions::new().create(true).append(true).open(path)?;
    file.write_all(line.as_bytes())
}

/// 初始化数据目录：建库、跑迁移链（迁移前自动快照）、写启动日志。
pub fn init_state(data_dir: &Path) -> Result<AppState, String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    let db_path = data_dir.join("xuyu.db");
    let snapshot_dir = data_dir.join("snapshots");
    let log_dir = data_dir.join("logs");

    let mut db = Database::open(&db_path).map_err(|e| format!("打开数据库失败: {e}"))?;
    let report = db
        .migrate(&snapshot_dir)
        .map_err(|e| format!("数据库迁移失败: {e}"))?;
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
    };

    // P02 D7A：首次启动预置 1 位可删示例朋友（删除后不复活、升级不重复预置）。
    {
        let db_guard = state.db.lock().expect("db mutex poisoned");
        let _ = xuyu_engine::db::social_ops::seed_example_friend_if_needed(db_guard.conn());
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