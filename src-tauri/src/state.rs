use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use xuyu_engine::db::Database;
use xuyu_engine::time::now_ms;

/// 应用全局状态：数据目录、数据库句柄（Mutex 串行化写入）与日志目录。
#[allow(dead_code)]
pub struct AppState {
    /// 应用私有数据目录（预留：后续备份/导入导出用）
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
    /// 迁移前快照目录
    pub snapshot_dir: PathBuf,
    pub log_dir: PathBuf,
    pub db: Mutex<Database>,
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

pub fn append_log(log_dir: &Path, level: &str, message: &str) -> std::io::Result<()> {
    fs::create_dir_all(log_dir)?;
    let clean = sanitize_log_message(message).replace(['\r', '\n'], " ");
    let line = format!("{} {} {}\n", now_ms(), level, clean);
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_dir.join("app.log"))?;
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

    let state = AppState {
        data_dir: data_dir.to_path_buf(),
        db_path,
        snapshot_dir,
        log_dir,
        db: Mutex::new(db),
    };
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