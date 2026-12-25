//! 絮语共用 Rust 引擎 crate（M0 地基）。
//!
//! 桌面壳与移动壳共用本 crate 的数据层与密钥保管抽象；移动壳只负责 Tauri 命令与 Android 桥接。
//! M0 只提供地基能力：SQLite schema v1 / 迁移 / FTS / 事务与 Keystore 抽象，不含任何对话业务。

pub mod backup;
pub mod chara;
pub mod db;
pub mod desktop;
pub mod engine;
pub mod error;
pub mod export_scan;
pub mod keystore;
pub mod paths;
pub mod plugin;
pub mod providers;
pub mod time;
pub mod update;

pub use error::{EngineError, Result};

/// 数据格式版本（写入 schema_meta，与 S3 U 批对齐）。
pub const DATA_FORMAT_VERSION: i64 = 1;