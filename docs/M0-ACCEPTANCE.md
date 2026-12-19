# 絮语 Xuyu 安卓移动端 · M0 地基验收报告

> 版本 1.0.0（versionCode 1000000）· 2026-12-18 · 口径：只写实测，未实测明确标注。
> 仓库：`github.com/ya-chang/xuyumob`（main）· 桌面端回归对象：`moli-min`（HEAD 411ed71，零改动）。

## 一、改动文件清单

### 移动端（xuyumob 新增/修改）

- **前端壳**：`src/`（App、router、useKeyboardWatcher、Icon/ShellParts/TabBar、TabPages/SecondaryPage 共 11 个二级页、tokens/base/shell.css 原版主题 CSS 变量、图标 `src/assets/icons/*.svg` ×31 取自上传图标包）、`index.html`、`package.json`、`vite.config.ts`、`vitest.config.ts`。
- **Tauri 壳**：`src-tauri/src/`（main/lib/state/commands、keystore_bridge 双后端、system_ui_bridge WindowInsets）、`tauri.conf.json`、`tauri.android.conf.json`、`capabilities/default.json`、`build.rs`、`icons/`。
- **Android 工程**：`src-tauri/gen/android/`（AndroidManifest 仅 INTERNET/禁备份/cleartext 全关、app/build.gradle.kts 正式签名门禁+缺签名拒绝打包、network_security_config.xml、mipmap 启动图标（来自 src-tauri/icons/android）、`app/src/main/java/app/xuyu/mobile/` MainActivity + KeystorePlugin + SystemUiPlugin；`generated/` 与 `jniLibs/` 按 .gitignore 不入库）。
- **脚本**：`scripts/android-release.ps1`（三 ABI 交叉编译→strip→jniLibs→gradle 双包→apksigner/aapt2 校验）、`scripts/version.mjs`（check/bump）、`scripts/ui-audit.mjs`（无头 Chrome UI 自动审计）、`scripts/measure-startup.ps1`（真机冷启动/内存实测，未运行）、`scripts/patch-android-webview.ps1`（WebView 缩放修复）。
- **文档**：`README.md`、`docs/MOBILE-BASELINE.md`、`docs/M0-ACCEPTANCE.md`（本文件）、`docs/evidence/`（ui-audit.json + 4 张截图）。
- **版本真源**：`version.json`（versionName 1.0.0 / versionCode 1000000，major×1000000+minor×1000+patch 规则）。

### 共用（Rust 引擎 crate）

- `crates/xuyu-engine/`：`migrations/0001_init.sql`（schema v1 全 11 表 + friends/messages FTS5 + 触发器）、`src/db/`（migrate 迁移链 + 迁移前快照 + 事务回滚）、`src/keystore/`（file_vault AES-256-GCM、key_ref 校验防路径穿越、掩码输出）、`tests/`（db_tests ×6 + keystore_tests ×6）。

### 桌面（moli-min）

- **零改动**（`git status` 干净，HEAD 411ed71 未动）；仅执行回归测试验证未被破坏（见验收第 8 项）。

## 二、验收八项逐项结果

| # | 标准 | 结果 | 实测数据 |
|---|---|---|---|
| 1 | arm64 APK 可装可启，≤20MB | ✅ 体积通过；⚠️ 安装/启动待真机 | `xuyu-1.0.0-arm64-release.apk` = **4.52 MB**（远低于 20MB）；apksigner v3 校验通过。本机 adb 无设备，真机安装启动未实测 |
| 2 | 冷启动 ≤1.5s，3 次中位 | ⚠️ 未实测 | 构建机无真机/模拟器（`adb devices` 空、SDK 无 emulator）。复测脚本已交付：`scripts/measure-startup.ps1`（am start -W TotalTime×3 取中位 + dumpsys meminfo） |
| 3 | Tab 切换保滚动 / 返回正确 | ✅ 通过（Web 层实测） | `docs/evidence/ui-audit.json` passed=true：scrollTop=240 四 Tab 循环后 preserved=true；10 个二级页 + /chat 返回均回正确来源 Tab；系统返回键/侧滑手势属真机 WebView 行为，未实测 |
| 4 | 键盘不遮挡底栏 + 三档截图 | ✅ 通过 | 360/390/412dp 均无横滚（doc==innerWidth）、0 截断、触控 8/8 ≥44px；键盘态 tabbar display:none、/chat composer padding-bottom 8→308px 避让；截图见 `docs/evidence/screens/`（shell-360/390/412 + shell-390-keyboard） |
| 5 | SQLite 建表/FTS/事务/迁移测试 | ✅ 通过 | `cargo test -p xuyu-engine` **12 passed**（含建表、FTS5 搜索、事务回滚、迁移前快照、迁移链） |
| 6 | Key 存取测试 + DB/日志无明文 | ✅ 通过 | keystore 测试 6 项通过（存取删、密文不含明文、篡改拒绝、路径穿越拦截、掩码输出、DB 与日志断言无明文）；壳层另有 2 测试（日志脱敏 sk- 密钥） |
| 7 | 双包 + 正式签名指纹 + versionCode 递增 | ✅ 通过 | arm64 **4.52MB** + universal **8.79MB**；v3 签名，证书 SHA-256 定案指纹 `1316D13FAAC12A78B4F384714134A46ECC79F0BC32458BAD11B7F52AB36C6F98`（DN: CN=Xuyu, OU=Mobile, O=Xuyu, L=Hangzhou, ST=Zhejiang, C=CN）；⚠️ 本表早期誊抄值 `90BA7AB7…` 作废（M3 审计②复核定案）；bump 1000000→1000001 重打后 aapt2 读到 versionCode='1000001'，验证后回滚首发并 `version.mjs check` 通过 |
| 8 | 桌面 cargo test + vitest 全绿 | ✅ 通过（cargo 需链接参数，见问题 6） | moli-min `cargo test` **170 passed / 0 failed**（lib 133 + audit_optimize 3 + commands_contract 16 + concurrency_contract 6 + engine_contract 12）；`npm test`（vitest）**56 files / 339 passed**，退出码 0 |

补充：xuyumob 自身测试全绿——引擎 12、壳 2、前端 vitest 17（路由 10 + 壳 7）、`ui-audit.mjs` passed=true、`version.mjs check` 通过。

## 三、遇到的问题与处理

1. **`tauri android android-studio-script` 单独执行必败**（缺 `.tauri/cli-options-server.json`，须由 `tauri android dev/build` 持有）→ Kotlin 已生成则跳过补生成，生成物入库管理。
2. **`tauri android build` 尾段 jniLibs 符号链接报 os error 6**（本机已知问题）→ 产物照常落盘，流水线改为手动复制进 jniLibs；曾遇 tauri 留下的 0 字节自引用 SymbolicLink 挡 Copy-Item，脚本先检测 LinkType/0 字节残留并清除。
3. **build.gradle.kts 脚本编译错误**：Kotlin DSL 里 `java.io.File` 的 `java` 被解析为 `JavaPluginExtension` → 改用 `file()`（Gradle 自动处理绝对/相对路径）。
4. **正式签名解锁失败**（"Given final block not properly padded"）：keystore.properties 的 keyPassword 与密钥库实际密码不一致 → keytool importkeystore 实证后修正，gradle 打包通过。
5. **`-PxuyuReleaseProps=C:\...` 被 PowerShell 拆断**成 gradle 任务名（"project 'C' not found"）→ 改走 `XUYU_KEYSTORE_PROPERTIES` 环境变量传入（build.gradle.kts 原生支持）。
6. **桌面 cargo test 链接失败**：moli-min 自身 commit 411ed71 为产安卓 .so 给 lib 加了 `staticlib/cdylib` crate-type，windows-gnu 的 ld.lld 对 cdylib 自动导出全部符号超上限（got 148883, max 65535）→ 以 `RUSTFLAGS=-C link-arg=-Wl,--exclude-all-symbols` 跑测试（测试只链 rlib，不受影响），170 项全绿。此为 moli-min 侧工具链问题，非 M0 引入（见遗留风险）。
7. **无头 Chrome `input.focus()` 不触发 focusin**（headless 焦点模拟）→ 启用 CDP `Emulation.setFocusEmulationEnabled` + 真实鼠标事件点击；另修正 chat composer 的 testid 为 `chat-composer`。

## 四、遗留风险与 M1 前置

- **真机指标全部未实测**（安装/启动、冷启动 ≤1.5s、内存、IME insets 桥、系统返回键/侧滑）：构建机无设备，复测脚本已备好，M1 开工前建议先连真机跑一轮。
- **桌面 cargo test 需带 `--exclude-all-symbols` 链接参数**（windows-gnu + cdylib 导出上限，源自 moli-min 411ed71）：建议后续在 moli-min 侧 `.cargo/config.toml` 固化该参数或调整 crate-type 策略，属桌面仓库自身优化项。
- **密钥双备份未完成**：`release.jks` 目前仅本机 `仓库外密钥目录\` 一处，README 已写明双备份要求，请尽快异地备份。
- **表情包.zip / 提示音.mp3 暂搁置**（按指示），M1+ 再接入。
- **M1 前置条件就绪**：SQLite schema v1 + 迁移链/快照、Keystore 桥（前端永不见明文）、主题变量体系、四 Tab 路由骨架、正式签名流水线、版本机制均已落地可用。

## 五、声明

1. **未实现任何 M1+ 功能**：M0 范围外的功能一概未做。
2. **未碰延期清单**：S4 标注延期的项目均未触碰。
3. **桌面端未被破坏**：moli-min 零改动（git status 干净），vitest 339 全绿、cargo test 170 全绿。
