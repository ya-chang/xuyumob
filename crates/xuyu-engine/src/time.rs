use std::time::{SystemTime, UNIX_EPOCH};

/// 当前毫秒时间戳（全库统一时间口径）。
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 生成 UUID v4 字符串主键。
pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}