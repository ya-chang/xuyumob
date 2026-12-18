# 絮语 Xuyu · 安卓移动端（M0 地基）

本地优先的 AI 朋友通讯社交 App 的安卓端，Tauri 2 壳 + React 19 移动壳 + 共用 Rust 引擎 crate（`crates/xuyu-engine`，SQLite 数据层与 Keystore 抽象）。

> 当前版本 **1.0.0**（versionCode `1000000`）。当前里程碑为 **M0 地基**：只含工程骨架、数据层、Keystore 桥、签名流水线与基线文档，**不含任何 M1+ 业务功能**。

## 目录结构

```
index.html / src/            移动壳前端（React 19 + TS + Vite）：四 Tab 壳、11 个二级页占位、原版主题 CSS 变量
src/assets/icons/            从上传的 lucide-static v1.88.0 图标包抽取的 31 个 SVG（ISC 许可）
crates/xuyu-engine/          共用 Rust 引擎 crate：SQLite schema v1 + FTS5 + 迁移快照 + 事务 + Keystore 抽象
src-tauri/                   Tauri 2 壳：命令层（app_info / db_status / keystore_* / log_line / system_insets）
src-tauri/gen/android/       安卓工程（已定制 Manifest、签名配置、Kotlin Keystore / SystemUi 插件）
scripts/
  version.mjs                版本号唯一真源 version.json 的校验 / 同步 / 递增
  android-release.ps1        正式签名 arm64 + universal 双包构建与校验
  patch-android-webview.ps1  修复 WebView viewport / textZoom 缩放
  measure-startup.ps1        真机冷启动（am start -W 3 次中位）与内存实测
  ui-audit.mjs               无头 Chrome 自动量测 360/390/412dp、触控、滚动保留、键盘态并截图
docs/MOBILE-BASELINE.md      移动端基线台账（体积 / 冷启动 / 内存 / 自动化测试）
docs/M0-ACCEPTANCE.md        M0 验收八项逐项结果与实测数据
docs/evidence/               UI 审计 JSON 与三档宽度/键盘态截图
```

表情包（`表情.zip`）与提示音（`提示音.mp3`）M0 阶段用不上，已按约定搁置，未引入工程。

## 版本号机制

`version.json` 是唯一真源：

```json
{ "versionName": "1.0.0", "versionCode": 1000000 }
```

- `versionCode` 单调递增，M0 规则为每次发版 `+1`（`1000000 → 1000001`），预留语义公式 `major*1000000 + minor*1000 + patch` 作为下限。
- 常用命令：

```powershell
node scripts/version.mjs check              # 校验各配置文件版本一致、minSdk=29
node scripts/version.mjs bump               # versionCode + 1
node scripts/version.mjs bump patch         # 1.0.0 → 1.0.1，versionCode 取 max(旧+1, 语义公式)
node scripts/version.mjs sync               # 把 version.json 同步进 package.json / tauri.conf.json / Cargo.toml 等
```

## 构建与测试

本机工具链假设在 `D:\toolchain`（JDK 17、Android SDK/NDK 27.2、Gradle 9.9.2），cargo 在 `~/.cargo/bin`。

```powershell
npm install
npm test                                     # Vitest：路由 + 壳（M0 为 17 passed）
npm run typecheck
npm run build:renderer                       # 前端产物 out/renderer

$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$env:CARGO_TARGET_DIR = 'D:\moli-cargo-target'
cargo test -p xuyu-engine                    # 数据层 + Keystore 12 passed
cargo test -p xuyumob --lib                  # 壳状态层 2 passed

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

## 安全边界（M0）

- 前端不直连模型 API / 不直连数据库 / 不接触 Key 明文；API Key 由 Android Keystore 主密钥（AES-256-GCM）加密保存，`keystore_get` 只返回掩码状态（`sk-…abcd`），明文不落盘、不进日志；`providers` 表只存 `key_ref`。
- 权限最小化：仅 `INTERNET`；M0 不申请通讯录、定位、短信、相册、通知等任何运行时权限。
- 网络：`network_security_config.xml` 全域 `cleartextTrafficPermitted=false`，`usesCleartextTraffic=false`；HTTPS 强制。局域网 Ollama 例外属于 M1。
- 系统返回键 / 侧滑返回走 WebView History，由前端路由统一处理：一级 Tab 之间切换不压栈，二级页返回回到来源 Tab。

## 未包含（明确边界）

- 不做任何 M1+ 功能：不接模型、不实现聊天、不做朋友 CRUD 业务、不做插件市场。
- 未触碰延期清单：群聊、AI 互认、主动消息、动态点赞评论、液态玻璃/Lite 主题、AI 生成人设、云同步/账号、实时语音、端侧大模型、能力插件。
- 桌面端仓库未改动；共用 crate 改动仅新增本次 M0 所需数据层与 Keystore 抽象，桌面回归结果见 `docs/M0-ACCEPTANCE.md`。