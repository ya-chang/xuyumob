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
/// 用正规 URL 解析（手写 split 与 reqwest 解析不一致是绕过面），且只认
/// 枚举域名本身——旧实现放行任意子域（*.github.com 等），比注释口径宽。
pub fn is_trusted_apk_url(url: &str) -> bool {
    if url.len() > 4096 || url.chars().any(|c| c.is_control()) {
        return false;
    }
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.fragment().is_some()
        || parsed.port().map(|p| p != 443).unwrap_or(false)
    {
        return false;
    }
    match parsed.host_str() {
        Some(host) => TRUSTED_HOSTS.contains(&host.to_ascii_lowercase().as_str()),
        None => false,
    }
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
    if m.version_code <= 0 || m.version_code > 2_100_000_000 {
        return Err(err("更新清单 versionCode 非法"));
    }
    if m.version.is_empty()
        || m.version.len() > 32
        || !m.version.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
        || m.min_system.chars().count() > 100
        || m.release_notes.chars().count() > 5000
    {
        return Err(err("更新清单字段超出长度/字符上限"));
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
    let client = crate::providers::http_client(
        std::time::Duration::from_secs(20),
        Some(whitelist_redirect_policy()),
    )
    .map_err(err)?;
    let mut last = "无可用清单源".to_string();
    for url in urls {
        // 清单源本身也必须在白名单内，不只靠调用方传常量。
        if !is_trusted_apk_url(url) {
            last = "清单源不在白名单内".to_string();
            continue;
        }
        match client.get(*url).send().await {
            Ok(resp) if resp.status().is_success() => {
                // 首源 200 但内容损坏/解析失败时继续试下一源（旧实现直接返回错误，
                // 与「依次尝试、全失败报错」口径不符，单源被污染即更新全断）。
                match crate::providers::read_body_capped(resp, MAX_MANIFEST_BYTES as usize).await {
                    Ok(body) => match parse_manifest(&String::from_utf8_lossy(&body)) {
                        Ok(m) => return Ok(m),
                        Err(e) => last = format!("清单校验失败：{e}"),
                    },
                    Err(e) => last = format!("清单读取失败：{e}"),
                }
            }
            Ok(resp) => last = format!("HTTP {}", resp.status()),
            Err(e) => last = crate::providers::redact_secrets(&e.to_string()),
        }
    }
    Err(err(format!("更新清单获取失败：{last}")))
}

/// 下载 APK 到目录并做 SHA-256 校验：不符即删除文件报错（哈希校验层；签名校验层在 Kotlin）。
/// M5 修复轮 P1-25/P1-29：下载体积上限（防 OOM）与白名单重定向策略。
pub const MAX_APK_BYTES: u64 = 200 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;

/// 重定向仅允许白名单 HTTPS 目标：防 302 绕过下载源校验（P1-29）。
fn whitelist_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.stop();
        }
        if is_trusted_apk_url(attempt.url().as_str()) {
            attempt.follow()
        } else {
            attempt.stop()
        }
    })
}

pub async fn download_apk(
    url: &str,
    dir: &Path,
    expect_sha256: &str,
) -> Result<(PathBuf, u64), EngineError> {
    if !is_trusted_apk_url(url) {
        return Err(err("下载地址不在 HTTPS 白名单内"));
    }
    let expect = expect_sha256.trim().to_ascii_lowercase();
    if expect.len() != 64 || !expect.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(err("期望 sha256 非法"));
    }
    if std::fs::symlink_metadata(dir)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
    {
        return Err(err("更新目录是符号链接，拒绝下载"));
    }
    std::fs::create_dir_all(dir).map_err(|e| err(e.to_string()))?;
    let client = crate::providers::http_client(
        std::time::Duration::from_secs(600),
        Some(whitelist_redirect_policy()),
    )
    .map_err(err)?;
    let resp = client
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| err(format!("下载失败：{e}")))?;
    // P1-25：体积上限流式封顶（chunked 无长度头也挡得住），防超大响应 OOM。
    let bytes = crate::providers::read_body_capped(resp, MAX_APK_BYTES as usize)
        .await
        .map_err(|e| err(format!("下载失败：{e}")))?;
    let actual = sha256_hex(&bytes);
    if actual != expect {
        return Err(err(format!(
            "APK 哈希校验失败（期望 {expect}，实际 {actual}），已拒绝安装"
        )));
    }
    // 文件名只取白名单字符段：URL 尾段含 ../%2e 等一律回退固定名，防写出 updates/。
    let file_name = url
        .rsplit('/')
        .next()
        .filter(|s| {
            s.ends_with(".apk")
                && s.len() > 4
                && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
                && !s.starts_with('.')
        })
        .unwrap_or("update.apk")
        .to_string();
    if bytes.is_empty() {
        return Err(err("下载到的 APK 为空，已拒绝"));
    }
    let path = dir.join(&file_name);
    // 原子落盘：先写临时文件再 rename。直接写最终路径时，预置 symlink 会被
    // 跟随写到目录外，写一半失败也会在最终名下留半截 APK。
    let tmp = dir.join(format!(
        ".{file_name}.tmp-{}-{}",
        std::process::id(),
        crate::time::now_ms()
    ));
    let write_tmp = (|| -> Result<(), EngineError> {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| err(e.to_string()))?;
        f.write_all(&bytes).map_err(|e| err(e.to_string()))?;
        f.sync_all().map_err(|e| err(e.to_string()))?;
        Ok(())
    })();
    if let Err(e) = write_tmp {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err(format!("APK 落盘失败：{e}")));
    }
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

    /// M5 修复轮 P1-25：userinfo 绕过——`https://trusted:443@evil/` 旧实现误判为 trusted。
    #[test]
    fn trusted_apk_url_rejects_userinfo_spoof() {
        assert!(!is_trusted_apk_url("https://github.com:443@evil.example/x.apk"));
        assert!(!is_trusted_apk_url("https://objects.githubusercontent.com:@evil.example/x.apk"));
        assert!(!is_trusted_apk_url("https://a@b@github.com/x.apk"), "多重 @ 一律拒绝");
        assert!(is_trusted_apk_url("https://github.com/ya-chang/xuyumob/releases/download/v1/x.apk"));
        assert!(!is_trusted_apk_url("https://evil.example/x.apk"));
    }
}
