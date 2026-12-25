<p align="center"><img src="assets/app-icon.png" width="120" alt="絮语 Xuyu 图标"></p>

# 絮语 Xuyu · 移动端

![version](https://img.shields.io/badge/version-1.0.29-blue) ![platform](https://img.shields.io/badge/Android-10%2B-green) ![license](https://img.shields.io/badge/license-see%20LICENSE-lightgrey)

**絮语**是本地优先的 AI 陪伴通讯应用：消息 / 通讯录 / 动态 / 我的社交壳里，对方是你自己设定人设的 AI 朋友。支持角色卡、世界书、记忆系统、提示词包与插件，BYOK 自带 API Key，数据本地化，无账号无云。

关键词：AI陪伴 · 角色卡 · 世界书 · 本地优先 · BYOK · 酒馆变体 · 虚拟社交

下载：[GitHub Releases](https://github.com/ya-chang/xuyumob/releases) · 桌面端与官网：[xuyu.lxi.be](https://xuyu.lxi.be)

> 当前代码版本 **1.0.29**（versionCode `1000039`，以 `version.json` 为准；GitHub Release 最新已发布版以 Releases 页为准）。每版发布必须改版本号并 git 提交留痕，防回退找不到版本。

## 目录结构

```
index.html / src/            移动壳前端（React 19 + TS + Vite）：四 Tab 壳、P01–P15 页面、设计变量主题（tokens.css）
src/components/              统一 UI 组件：Sheet（弹层）、FoldSection（折叠分组）、ShellParts、Icon
src/pages/                   P01–P15 页面与页面级测试（vitest）
src/assets/icons/            从上传的 lucide-static v1.88.0 图标包抽取的 SVG（ISC 许可）
crates/xuyu-engine/          共用 Rust 引擎 crate：SQLite schema + FTS5 + 迁移快照 + 事务 + Keystore 抽象
src-tauri/                   Tauri 2 壳：命令层（聊天/朋友/备份/插件/更新/系统外观等）
src-tauri/gen/android/       安卓工程（已定制 Manifest、签名配置、Kotlin Keystore / SystemUi / WebView 插件）
scripts/
  version.mjs                版本号唯一真源 version.json 的校验 / 同步 / 递增
  android-release.ps1        正式签名 arm64 + universal 双包构建与校验（发布门禁硬断言见下）
  patch-android-webview.ps1  修复 WebView viewport / textZoom 缩放
  measure-startup.ps1        真机冷启动（am start -W 3 次中位）与内存实测
  ui-audit*.mjs              无头 Chrome 自动量测三档宽度、触控、滚动保留、键盘态并截图（M2–M5 分轮审计）
  longchat-audit.mjs         长会话滚动/性能审计
docs/MOBILE-BASELINE.md      移动端基线台账（体积 / 冷启动 / 内存 / 自动化测试）
docs/release/version.json    发布台账（versionCode、下载地址、SHA-256、发布说明）
docs/evidence/               UI 审计 JSON 与三档宽度/键盘态截图
dist/android/                构建产物（gitignore，含各里程碑开发报告与双包 APK）
```

## 版本号机制

`version.json` 是唯一真源：

```json
{ "versionName": "1.0.0", "versionCode": 1000007 }
```

- `versionCode` 单调递增，语义公式 `major*1000000 + minor*1000 + patch` 作为下限，每次发版 `bump +1`。
- 常用命令：

```powershell
node scripts/version.mjs check              # 校验各配置文件版本一致、minSdk=29
node scripts/version.mjs bump               # versionCode + 1（发版前必跑）
node scripts/version.mjs bump patch         # 1.0.0 → 1.0.1，versionCode 取 max(旧+1, 语义公式)
node scripts/version.mjs sync               # 把 version.json 同步进 package.json / tauri.conf.json / Cargo.toml 等
```

## 构建与测试

本机工具链假设在 `D:\toolchain`（JDK 17、Android SDK/NDK 27.2、Gradle 9.9.2），cargo 在 `~/.cargo/bin`。

```powershell
npm install
npm test                                     # Vitest：路由 + 壳 + 页面（当前 248 passed）
npm run typecheck                            # tsc --noEmit 干净
npm run build:renderer                       # 前端产物 out/renderer

$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$env:CARGO_TARGET_DIR = 'D:\moli-cargo-target'
cargo test -p xuyu-engine                    # 数据层 + Keystore（当前 128 passed）
cargo test -p xuyumob --lib                  # 壳状态层（以 CI/本地实测为准）

# 正式签名双包（arm64 + universal），产物在 dist/android/（需先指定仓库外签名配置）
$env:XUYU_KEYSTORE_PROPERTIES = '<仓库外 keystore.properties 路径>'
pwsh -NoProfile -File scripts/android-release.ps1

# Web 层三档宽度 / 键盘 / 滚动保留自动审计与截图
node scripts/ui-audit.mjs

# 连接真机后的冷启动与内存实测
pwsh -NoProfile -File scripts/measure-startup.ps1
```

## 正式签名与密钥保管（必读）

- 正式密钥库**不进仓库**，放在仓库外的私密目录（**具体路径不入库、不进任何文档**）：`release.jks` + `keystore.properties`（PKCS12 / RSA 2048 / 有效期 10000 天 / alias `xuyumob`）。`.gitignore` 已覆盖 `*.jks`、`*.keystore`、`keystore.properties`。
- 构建脚本通过环境变量 `XUYU_KEYSTORE_PROPERTIES`（或 `-ReleaseProps` 参数）把 properties 路径交给 Gradle；`app/build.gradle.kts` 在缺少正式签名配置时会让任何 `assemble/bundle/package *Release` 任务**直接失败**，绝不退化为 debug 签名。release 构建 `debuggable=false`、`usesCleartextTraffic=false`、`allowBackup=false`。
- **保管要求**：密钥与密码必须做**双备份**（例如两份离线加密介质 / 密码管理器 + 离线介质），且密钥与 `keystore.properties` 分开存放；丢失正式密钥将无法对已上架应用发布更新。禁止提交到任何 Git 仓库、云盘公共链接或聊天工具。
- `version.json` 是 versionCode 唯一来源；`scripts/android-release.ps1` 每次构建会把 `versionName/versionCode` 写入 `src-tauri/gen/android/app/tauri.properties` 供 Gradle 读取，并在构建后用 `aapt2` 与 `apksigner` 回读校验。

## 发布门禁（打包脚本硬断言）

`scripts/android-release.ps1` 在双包构建后逐包执行以下硬断言，任一失败即中止发布：

1. 签名证书 SHA-256 指纹与正式签名台账一致（指纹不写进 README）；
2. APK `versionCode` 与 `version.json` 一致；
3. `native-code` ABI 集与 variant 匹配（arm64 包仅 `arm64-v8a`；universal 包三 ABI）；
4. `zipalign -c -P 16 4` 通过（16KB 页对齐）；
5. 前端产物单份进包（`assets/index.html` + `assets/assets/<hash>.js|css` 为 vite 相对路径布局，非双份；重复 bundle 直接失败）；
6. `apksigner verify` 通过、非 `debuggable`、`assets/index.html` 存在。

## 安全边界（M0）

- 前端不直连模型 API / 不直连数据库 / 不接触 Key 明文；API Key 由 Android Keystore 主密钥（AES-256-GCM）加密保存，`keystore_get` 只返回掩码状态（`sk-…abcd`），明文不落盘、不进日志；`providers` 表只存 `key_ref`。
- 权限最小化：仅 `INTERNET`；M0 不申请通讯录、定位、短信、相册、通知等任何运行时权限。
- 网络：`network_security_config.xml` 全域 `cleartextTrafficPermitted=false`，`usesCleartextTraffic=false`；HTTPS 强制。局域网 Ollama 例外属于 M1。
- 系统返回键 / 侧滑返回走 WebView History，由前端路由统一处理：一级 Tab 之间切换不压栈，二级页返回回到来源 Tab。

## 当前状态（2026-12-25）

- 五核心：少 Token 消耗、轻量化、简洁、数据本地化、高度自定义；每位朋友人设/记忆/历史/上下文占用/模型绑定隔离，用户昵称为共享身份。
- APK 体积门禁 ≤40MB（1.0.29 CI artifact 约 7.43MB）。
- 插件包只上市场、不进项目本体，适配 `docs/PLUGIN-DEVELOPMENT.md` 接口；主题/气泡插件带预览图与作者。
- 记忆三层注入上限默认 600、摘要 200、最近 15 轮，均可调；原文本地保留不删。
- 备份默认加密、API Key 不进备份；导出做密钥形态扫描确认，不静默删除。
- 桌面端与官网：[xuyu.lxi.be](https://xuyu.lxi.be)（桌面 v2.2.15）；移动端下载见 GitHub Releases。

## 未包含（明确边界）

- 延期：群聊、云同步/账号、实时语音、主动消息、AI 朋友互认、端侧大模型。动态点赞评论与液态玻璃主题插件已落地。
- 桌面端仓库未改动；本仓库只含安卓移动端。