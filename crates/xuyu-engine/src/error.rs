use thiserror::Error;

#[derive(Debug, Error)]
pub enum EngineError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("serialization error: {0}")]
    Serde(#[from] serde_json::Error),
    #[error("migration error: {0}")]
    Migration(String),
    #[error("invalid key_ref: {0}")]
    InvalidKeyRef(String),
    #[error("keystore error: {0}")]
    Keystore(String),
}

pub type Result<T> = std::result::Result<T, EngineError>;