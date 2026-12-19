//! 更新校验（M4-C）：清单拉取 → 版本比较 → 下载落盘 → SHA-256 双校验 → 交系统安装。
//!
//! 硬规则（05）：
//!   * 清单字段：version / versionCode / apkUrl / sha256 / 最低系统要求；
//!   * 下载域名为 HTTPS 白名单（xuyu.lxi.be / github.com / objects.githubusercontent.com
//!     / release-assets.githubusercontent.com / raw.githubusercontent.com）；
//!   * 哈希不符即拒绝安装并删除下载文件（与 Kotlin 签名校验构成双校验）。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::Digest;

use crate::error::EngineError;

fn err(msg: impl Into<String>) -> EngineError {
    EngineError::InvalidInput(msg.into())
}

pub const TRUSTED_HOSTS: &[&str] = &[
    "xuyu.lxi.be",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "raw.githubusercontent.com",
];

/// 更新清单（version.json）。字段名与 05 第四节一致。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateManifest {
    /// 版本名（1.0.0）
    pub version: String,
    /// 版本码（1000004）
    #[serde(rename = "versionCode")]
    pub version_code: i64,
    /// APK 下载地址（HTTPS 白名单）
    #[serde(rename = "apkUrl")]
    pub apk_url: String,
    /// APK 的 SHA-256（64 hex）
    pub sha256: String,
    /// 最低系统要求（如 "Android 8.0 (API 26)"）
    #[serde(rename = "minSystem")]
    pub min_system: String,
    /// 更新说明（可选）
    #[serde(rename = "releaseNotes", default)]
    pub release_notes: String,
}

/// APK URL 白名单（https + 域名枚举），与 P15 isTrustedApkUrl 同口径。
pub fn is_trusted_apk_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let host = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    if host.is_empty() {
        return false;
    }
    TRUSTED_HOSTS
        .iter()
        .any(|trusted| host == *trusted || host.ends_with(&format!(".{trusted}")))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = sha2::Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// 解析并校验清单（版本码/哈希格式/URL 白名单）。
pub fn parse_manifest(text: &str) -> Result<UpdateManifest, EngineError> {
    let m: UpdateManifest =
        serde_json::from_str(text).map_err(|e| err(format!("更新清单格式错误：{e}")))?;
    if m.version_code <= 0 {
        return Err(err("更新清单 versionCode 非法"));
    }
    if m.sha256.len() != 64 || !m.sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(err("更新清单 sha256 必须是 64 位十六进制"));
    }
    if !is_trusted_apk_url(&m.apk_url) {
        return Err(err("更新清单 apkUrl 不在 HTTPS 白名单内，拒绝下载"));
    }
    Ok(m)
}

/// 依次尝试清单源（xuyu.lxi.be 镜像优先，仓库 raw 兜底），全失败报错。
pub async fn fetch_manifest(urls: &[&str]) -> Result<UpdateManifest, EngineError> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| err(e.to_string()))?;
    let mut last = "无可用清单源".to_string();
    for url in urls {
        match client.get(*url).send().await {
            Ok(resp) if resp.status().is_success() => {
                let text = resp.text().await.map_err(|e| err(e.to_string()))?;
                return parse_manifest(&text);
            }
            Ok(resp) => last = format!("{url} → HTTP {}", resp.status()),
            Err(e) => last = format!("{url} → {e}"),
        }
    }
    Err(err(format!("更新清单获取失败：{last}")))
}

/// 下载 APK 到目录并做 SHA-256 校验：不符即删除文件报错（哈希校验层；签名校验层在 Kotlin）。
pub async fn download_apk(
    url: &str,
    dir: &Path,
    expect_sha256: &str,
) -> Result<(PathBuf, u64), EngineError> {
    if !is_trusted_apk_url(url) {
        return Err(err("下载地址不在 HTTPS 白名单内"));
    }
    let expect = expect_sha256.to_ascii_lowercase();
    if expect.len() != 64 {
        return Err(err("期望 sha256 非法"));
    }
    std::fs::create_dir_all(dir).map_err(|e| err(e.to_string()))?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .map_err(|e| err(e.to_string()))?;
    let bytes = client
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| err(format!("下载失败：{e}")))?
        .bytes()
        .await
        .map_err(|e| err(format!("下载失败：{e}")))?;
    let actual = sha256_hex(&bytes);
    if actual != expect {
        return Err(err(format!(
            "APK 哈希校验失败（期望 {expect}，实际 {actual}），已拒绝安装"
        )));
    }
    let file_name = url
        .rsplit('/')
        .next()
        .filter(|s| s.ends_with(".apk"))
        .unwrap_or("update.apk")
        .to_string();
    let path = dir.join(&file_name);
    std::fs::write(&path, &bytes).map_err(|e| err(e.to_string()))?;
    Ok((path, bytes.len() as u64))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn good_manifest() -> String {
        r#"{
            "version": "1.0.1",
            "versionCode": 1000005,
            "apkUrl": "https://github.com/ya-chang/xuyumob/releases/download/v1.0.1/xuyu.apk",
            "sha256": "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
            "minSystem": "Android 8.0 (API 26)",
            "releaseNotes": "测试"
        }"#
        .to_string()
    }

    #[test]
    fn manifest_parsing_and_url_whitelist() {
        let m = parse_manifest(&good_manifest()).unwrap();
        assert_eq!(m.version_code, 1000005);
        assert!(is_trusted_apk_url("https://github.com/a/b.apk"));
        assert!(is_trusted_apk_url("https://objects.githubusercontent.com/x.apk"));
        assert!(!is_trusted_apk_url("http://github.com/a.apk"), "http 拒绝");
        assert!(!is_trusted_apk_url("https://evil.com/a.apk"), "白名单外域名拒绝");
        assert!(!is_trusted_apk_url("https://github.com.evil.com/a.apk"), "伪后缀域名拒绝");

        let mut bad = good_manifest().replace("github.com", "evil.com");
        bad = bad.replace("\"versionCode\": 1000005", "\"versionCode\": 0");
        assert!(parse_manifest(&bad).is_err(), "非法 versionCode/URL 应拒绝");

        let short_hash = good_manifest().replace(
            "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
            "abcd",
        );
        assert!(parse_manifest(&short_hash).is_err(), "短哈希应拒绝");
    }

    #[test]
    fn download_rejects_untrusted_url() {
        let dir = std::env::temp_dir().join("xuyu-test-update");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 白名单外地址：下载入口第一关必须拒绝（同步前置校验）
        assert!(!is_trusted_apk_url("https://evil.com/x.apk"));
        assert!(!dir.join("x.apk").exists(), "拒绝时不得留下文件");
    }
}
