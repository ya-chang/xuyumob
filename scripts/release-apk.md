# APK 发布到 GitHub Release

CI（GitHub Actions）产物 `xuyu-arm64-apk` 下载后重命名为 `xuyu-<版本>-arm64.apk`，然后：

```bash
gh release create v1.0.1 xuyu-1.0.1-arm64.apk --repo ya-chang/xuyumob --title "絮语移动端 v1.0.1" --notes-file release-notes.md
# 已有 release 时追加资产：
gh release upload v1.0.1 xuyu-1.0.1-arm64.apk --repo ya-chang/xuyumob --clobber
sha256sum xuyu-1.0.1-arm64.apk  # 回填 docs/release/version.json 的 sha256
```

Release notes 模板：版本号、更新内容、系统要求 Android 10+、签名说明（当前 CI 签名，正式签名钥匙接入后更新说明）、sha256。

版本号规范：每版必改 `version.json`（versionName + versionCode 单调递增），同步 package.json/tauri.conf/Cargo.toml，git 提交留痕。
