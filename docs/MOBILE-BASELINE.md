# 絮语 Xuyu 安卓移动端 · M0 基线台账（MOBILE-BASELINE）

> 口径对齐桌面端 `docs/EVIDENCE.md`：**只写实测数字，不夸大、不外推；未实测的项目明确标注「未实测」并给出复测脚本**。
> 版本：1.0.0（versionCode 1000000）· 构建日期 2026-12-18 · Windows 11 x64 构建机 + Tauri 2.13 / Rust 1.100 / AGP 9.5.2 / NDK 27.2。

## 一、安装包体积（实测）

| 包 | 状态 | 体积 | 说明 |
|---|---|---|---|
| `xuyu-1.0.0-arm64-release.apk`（arm64-v8a） | 待构建回填 | — | M0 门禁 ≤20MB |
| `xuyu-1.0.0-universal-release.apk`（arm64-v8a + armeabi-v7a + x86_64） | 待构建回填 | — | 兜底包，不设体积门禁 |

口径：APK 文件字节数（`Get-Item` 实测），保留两位小数 MB（1 MB = 1,048,576 B）。原生库 release 已 `llvm-strip --strip-unneeded`，`jniLibs.useLegacyPackaging = true` 压缩存储。

## 二、冷启动与内存（待真机实测）

| 指标 | 实测值 | 设备 | 方法 |
|---|---|---|---|
| 冷启动到首帧（`am start -W` TotalTime，3 次中位） | **未实测**（当前构建机无真机/模拟器连接，`adb devices` 为空） | — | `scripts/measure-startup.ps1` |
| 冷启动到四 Tab 可交互 | **未实测**（门禁 ≤1.5s） | — | 同上 + WebView `performance.mark("xuyu:interactive")` / `window.__XUYU_READY__` |
| 内存占用（TOTAL PSS，预热 8s） | **未实测** | — | `adb shell dumpsys meminfo app.xuyu.mobile` |

复测方法：连接 Android 10+ 设备（开启 USB 调试）后执行：

```powershell
pwsh -NoProfile -File scripts/measure-startup.ps1 -Apk dist/android/xuyu-1.0.0-arm64-release.apk -Runs 3
```

脚本会安装 APK、循环 3 次 `am force-stop` → `am start -W` 解析 TotalTime 取中位，并采集预热 8 秒后的 `dumpsys meminfo`。

## 三、三档宽度布局实测（360 / 390 / 412dp 与键盘态）

| 项目 | 结果 | 方法 |
|---|---|---|
| 360dp / 390dp / 412dp 无横向滚动、无右侧截断 | 待审计回填（见 `docs/M0-ACCEPTANCE.md`） | 无头 Chrome 390/360/412 视口自动量测 `scrollWidth <= innerWidth` + 截图存 `docs/evidence/screens/` |
| 触控目标 ≥44dp（`--touch-min: 44px`） | 待审计回填 | 同上量测 tab / 返回 / 入口行 rect |
| 键盘弹起底栏不遮挡不上浮 | 待审计回填（Web 层：`html[data-keyboard="open"] .tabbar{display:none}` + 占位输入框） | 同上触发 `keyboard-probe-input` 验证 `data-keyboard=open` 与底栏隐藏；真机 IME 复核待设备 |

## 四、SQLite 与 Keystore 自动化测试（实测）

| 测试集 | 命令 | 结果 |
|---|---|---|
| 引擎数据层 + Keystore（Rust） | `cargo test -p xuyu-engine` | 12 passed（6 db：建表/FTS/事务回滚/迁移快照/迁移链/无明文列 + 6 keystore：存取删/密文不含明文/篡改拒绝/路径穿越/掩码/DB 与日志无明文） |
| Tauri 壳状态层（Rust） | `cargo test -p xuyumob --lib` | 2 passed（日志脱敏；初始化 DB/日志不含明文 Key） |
| 前端壳（Vitest） | `npm test` | 17 passed（路由 10 + 壳 7） |

## 五、签名与版本机制

- 正式签名：`apksigner verify --print-certs` 证书 SHA-256 指纹与 versionCode 递增验证记录见 `docs/M0-ACCEPTANCE.md`。
- 密钥位置（仓库外）：`仓库外密钥目录\release.jks` 与 `keystore.properties`；`.gitignore` 已覆盖 `*.jks` / `*.keystore` / `keystore.properties`。