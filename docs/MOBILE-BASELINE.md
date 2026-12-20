# 絮语 Xuyu 安卓移动端 · M0 基线台账（MOBILE-BASELINE）

> 口径对齐桌面端 `docs/EVIDENCE.md`：**只写实测数字，不夸大、不外推；未实测的项目明确标注「未实测」并给出复测脚本**。
> 版本：1.0.0（versionCode 1000003，经 1000000→1000001→1000002→1000003 递增）· M0 构建 2026-12-18 / M2 构建 2026-12-19 / M3 构建 2026-12-19 · Windows 11 x64 构建机 + Tauri 2.13 / Rust 1.100 / AGP 9.5.2 / NDK 27.2。

## 一、安装包体积（实测）

| 包 | 状态 | 体积 | 说明 |
|---|---|---|---|
| `xuyu-1.0.0-arm64-release.apk`（arm64-v8a） | ✅ 实测 | M0: **4.52 MB** → M1: **5.78 MB** → M2: **5.82 MB**（6,103,597 B） | 门禁 ≤20MB，通过（M2 增量为社交壳 + 修复） |
| `xuyu-1.0.0-universal-release.apk`（arm64-v8a + armeabi-v7a + x86_64） | ✅ 实测 | M0: **8.79 MB** → M1: **12.43 MB** → M2: **12.54 MB**（13,153,614 B） | 兜底包，不设体积门禁 |

> 签名（M2 实测，`apksigner verify`）：两包均 v3 scheme 通过，版本 `versionCode='1000002' versionName='1.0.0'`（aapt2 badging），debuggable 无标记。两包 Signer #1 证书 SHA-256 指纹一致：`1316D13FAAC12A78B4F384714134A46ECC79F0BC32458BAD11B7F52AB36C6F98`。⚠️ 指纹更正：早期台账（M0/M1 段）所记 `90BA7AB7…` 与当前 keystore 实测不符，已复核 keystore 文件（2026-12-17 创建、未改动）并以实测为准更正；如历史测试包覆盖安装出现签名冲突请反馈。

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

无头 Chrome（CDP，mobile 视口 820px 高，2x DPR）自动量测 `node scripts/ui-audit.mjs`，结果 `docs/evidence/ui-audit.json` 全部 **passed=true**：

| 项目 | 360dp | 390dp | 412dp |
|---|---|---|---|
| `documentElement` / `body` 横向滚动 | 无（360/360） | 无（390/390） | 无（412/412） |
| 元素超出视口（截断） | 0 | 0 | 0 |
| 可见触控目标（全部 ≥44px） | 8 个，违规 0 | 8 个，违规 0 | 8 个，违规 0 |
| 可见 h1 数量（单页标题） | 1 | 1 | 1 |
| 底栏可见且贴底 | 是（bottom 820/820） | 是 | 是 |
| 截图 | `docs/evidence/screens/shell-360.png` | `shell-390.png`、`shell-390-keyboard.png` | `shell-412.png` |

交互与键盘态实测（390dp）：

- 四 Tab 切换滚动保留：消息页 `scrollTop=240` → 切通讯录/动态/我的/回消息后 `240`，`preserved=true`。
- 二级页返回：消息页 → `/chat` → 页内返回回到 `/messages` 且激活 `tab-messages`；`/messages`→设置 `/settings` 返回 `/me` 激活 `tab-me`；其余 10 个二级页（P06–P15）均可渲染、无底栏、有返回按钮、可见 h1=1，返回后回到各自来源 Tab（`/contacts` / `/moments` / `/me`）。
- 键盘占位输入框真实点击聚焦：`html[data-keyboard="open"]`，底栏 `display: none`（不遮挡、不上浮）；失焦后恢复 `data-keyboard="closed"` 与 `display: flex`。
- `/chat` 二级页无底栏；聊天占位输入栏 `padding-bottom` 在 `--keyboard-inset: 300px` 时由 8px 增至 308px，按键盘高度避让。
- 控制台错误：0。
- 说明：以上为 Web 层无头浏览器实测；真机 WebView / 系统软键盘 IME 的 insets 桥（`SystemUiPlugin.getInsets`）需真机复核（当前无设备连接）。

## 四、SQLite 与 Keystore 自动化测试（实测）

| 测试集 | 命令 | 结果 |
|---|---|---|
| 引擎数据层 + Keystore（Rust） | `cargo test -p xuyu-engine` | 12 passed（6 db：建表/FTS/事务回滚/迁移快照/迁移链/无明文列 + 6 keystore：存取删/密文不含明文/篡改拒绝/路径穿越/掩码/DB 与日志无明文） |
| Tauri 壳状态层（Rust） | `cargo test -p xuyumob --lib` | 2 passed（日志脱敏；初始化 DB/日志不含明文 Key） |
| 前端壳（Vitest） | `npm test` | 17 passed（路由 10 + 壳 7） |

## 五、签名与版本机制

- 正式签名（实测，`apksigner verify --print-certs`，两包一致）：v3 scheme 通过，Signer #1 DN `CN=Xuyu, OU=Mobile, O=Xuyu, L=Hangzhou, ST=Zhejiang, C=CN`，证书 SHA-256 指纹 `1316D13FAAC12A78B4F384714134A46ECC79F0BC32458BAD11B7F52AB36C6F98`（定案）。⚠️ 历史台账此处曾记 `90BA7AB7…27B83`，为誊抄误记，**作废**，以 1316D13F… 为准。
- versionCode 递增验证（实测）：`node scripts/version.mjs bump` 1000000 → 1000001 后重打 arm64 包，`aapt2 dump badging` 读到 `versionCode='1000001'`，递增链路生效；验证后已回滚首发 1000000 并重打，`version.mjs check` 通过。
- 密钥位置（仓库外）：`仓库外密钥目录\release.jks` 与 `keystore.properties`；`.gitignore` 已覆盖 `*.jks` / `*.keystore` / `keystore.properties`。密钥需另行双备份（README 有要求）。

## 六、M1 Token 基准（**构造估算 / mock 口径，非真实 Tokenizer 实测**，待接真实 Key 后重测）

- 场景（固定）：人设约 500 字（「你是一位温柔细致的陪伴者，说话简短自然。」× 28）、无世界书、3 轮对话（「今天过得怎么样？/有点累。/谢谢你陪着我。」），mock 服务商本地 SSE 回显 usage。
- 口径披露：mock 的 `prompt_tokens = rough_tokens(请求体) + 64`（模板开销近似），`completion_tokens = rough_tokens(回复)`；`rough_tokens` 为项目内估算器（CJK≈1 字符/Token、其他≈0.25），**非服务商真实 tokenizer**，仅作版本间趋势对照。真实服务商口径待接 Key 后补测。
- 实测（`cargo test --lib token_baseline -- --nocapture`，2026-12-18）：

| 轮次 | 输入 Token（prompt） | 输出 Token（completion） |
|---|---|---|
| 第 1 轮 | 791 | 10 |
| 第 2 轮 | 851 | 10 |
| 第 3 轮 | 893 | 10 |
| **单轮平均** | **845** | **10** |

- 趋势断言已入测试：历史累积后输入逐轮不降（791→851→893）；记忆注入 600 Token 预算见引擎 `token_budget` 测试。

## 七、测试数量（M1 实测 2026-12-18；M2 实测 2026-12-19）

| 测试集 | 命令 | 结果 |
|---|---|---|
| xuyu-engine（lib + db + friend + keystore + chara） | `cargo test -p xuyu-engine` | **57 passed**（32+11+6+5+3） |
| Tauri 壳（含 mock 服务商 usage 落库 3 例） | `cargo test --lib`（src-tauri） | **9 passed** |
| 前端（Vitest） | `npx vitest run` | **40 passed**（router 21 + ProviderPage 6 + FriendPages 8 + ChatPage 5） |

### M2 实测（2026-12-19）

| 测试集 | 命令 | 结果 |
|---|---|---|
| xuyu-engine（lib + db + friend + keystore + chara + social） | `cargo test -p xuyu-engine` | **63 passed**（38+11+6+5+3） |
| Tauri 壳（含 gen_lock 并发串行） | `cargo test --lib`（src-tauri） | **13 passed** |
| 前端（Vitest） | `npx vitest run` | **40 passed**（App 7 + FriendPages 8 + ProviderPage 6 + router 14 + ChatPage 5） |

M2 UI 审计（无头 Chrome + 构造 mock 数据，非业务实测数据）：`node scripts/ui-audit-m2.mjs`，结果 `docs/evidence/ui-audit-m2.json` **passed=true**，社交壳 8 页 × 3 档（360/390/412）无横向滚动、无元素越界、可见触控目标 ≥44px（例外：字母索引滑条条目为 demo 同款窄条、switch 原生 checkbox 由 ≥44px 行容器承载，已在审计报告注明）、控制台报错 0；截图 `docs/evidence/screens/m2-p01|p02|p03|p04|p06|p09-publish|p09-detail|p04e-{360,390,412}.png`。

## 八、M1 工程口径

- versionName 1.0.0（首发版本），versionCode 1000001（`version.mjs bump` 递增一次），`version.mjs check` 同步通过。
- 真机项（冷启动/内存/真机布局/键盘 IME）沿用「未实测」口径：当前构建机无设备连接（`adb devices` 为空），复测脚本 `scripts/measure-startup.ps1`；布局三档为无头 Chrome 实测（`docs/evidence/screens/m1-p05|p07|p12-{360,390,412}.png`）。
- 桌面端 moli-min 全程只读，零改动。

## 九、M3 实测（2026-12-19，versionCode 1000003）

### 9.1 安装包（实测，`dist/android/build-m3-final.log` + aapt2/apksigner）

| 包 | 体积 | 签名 | 前端资源 |
|---|---|---|---|
| `xuyu-1.0.0-arm64-release.apk` | **5.98 MB**（门禁 ≤20MB 通过） | v3 scheme ✓，指纹 `1316d13f…36c6f98` | `assets/index.html ✓, js/css 3 个 ✓` |
| `xuyu-1.0.0-universal-release.apk` | **12.79 MB** | v3 scheme ✓，同指纹 | 同上 ✓ |

- `aapt2 dump badging`：`versionCode='1000003' versionName='1.0.0'`，无 `application-debuggable`；权限仅 INTERNET + DYNAMIC_RECEIVER（M3 未新增权限）。
- **P0 白屏修复出包验证（M4 更正）**：M3 记载「不再引用 devUrl」表述失实——M3 打包脚本绕开 tauri CLI、未启用 `custom-protocol` feature，打包二进制仍连 `devUrl` 致白屏（M4 审计判定「有条件不通过」）。M4 真修复：`src-tauri/Cargo.toml` 增 `[features] default = ["custom-protocol"]`，此后 cargo 直编任意构建路径均按打包协议解析前端资源（代价：`tauri dev` 模式 devUrl 不可用，开发请用 `npm run dev` + 浏览器预览或打包安装验证）；M4 出包冒烟实测见 M4 报告。
- 签名指纹定案（M3 审计②）：真值 `1316D13F…36C6F98`（keystore 与两代 APK 实测一致）；历史台账 `90BA7AB7…` 为誊抄误记，已统一更正；覆盖升级影响=无。tmp 误提交文件含密码字段，已换 keystore storepass（新密码仅存仓库外 keystore.properties）。

### 9.2 测试（M3 实测 2026-12-19）

| 测试集 | 命令 | 结果 |
|---|---|---|
| xuyu-engine（lib+db+friend+keystore+chara+social+plugin） | `cargo test -p xuyu-engine` | **75 passed**（38+5+11+3+6+5+7；新增 plugin_tests 5 例：包校验/zip-slip/主题变量白名单/提示词 scope/坏包回滚） |
| Tauri 壳（state/keystore/social bridge） | `cargo test -p xuyumob --lib` | **14 passed**（注：Windows 宿主 cdylib 链接触发 PE 导出符号上限，测试用 --lib 目标；Android ELF 不受影响） |
| 前端（Vitest） | `npm test` | **50 passed**（App 7 + FriendPages 8 + ProviderPage 6 + router 14 + ChatPage 7 + FriendDetailPage 1 + M3Pages 7） |

### 9.3 M3 UI 审计（无头 Chrome + 构造 mock，非业务实测数据）

`node scripts/ui-audit-m3.mjs` → `docs/evidence/ui-audit-m3.json` **passed=true**：P10/P11/P14/P15 × 360/390/412 三档 + 390 深色档（16 张截图 `docs/evidence/screens/m3-*.png`），无横向滚动、无元素越界、触控目标全部 ≥44px（M3 新控件初版违规已修正）、每页 h1=1、控制台报错 0；交互流断言通过：P10 深色切换/强调色持久化/恢复默认、P11 详情先看权限+安装入口在详情内、P14 清空勾选前禁确认。深色对比度 4.5:1 未做工具化逐对测量（截图人工检视），列 M4。

### 9.4 真机补测口径（沿用「未实测」，`adb devices` 为空）

覆盖升级 1000002→1000003、冷启动 3 次中位（`scripts/measure-startup.ps1`）、内存、系统返回/侧滑、IME、完整闭环（绑模型多轮聊天+发带图动态+装主题包/表情包）——步骤见上文第二节与脚本；应用锁指纹待 M4 接通后测。Token 基准继续标注构造估算口径（无真实 Key）。

### 9.5 M4 真机补测清单（**全部未实测**，M4 出包时模拟器不可用：BIOS 虚拟化未开启，硬件加速/软件加速/TCG 三路均失败，无 adb 真机）

1. **安装冒烟（P0 白屏验证）**：`adb install -r dist/android/xuyu-1.0.0-universal-release.apk` → 断网冷启动 → 四 Tab（消息/通讯录/动态/我的）各截一张——白屏即 P0 未修复；截图存 `docs/evidence/screens/m4-smoke-*.png`。
2. **P14 开关逐项真生效**：应用锁（锁屏后返回要生物识别）、通知开关（关=不弹）、清空数据勾选流、诊断复制——逐项开关截图。
3. **P13 端上操作**：导出全量备份→`unzip -l` + 解包 grep 无 Key/密钥字段；改坏 zip 一字节→导入拒绝且数据不变；导入前自动快照→手动回滚成功。
4. **更新全链路真安装**：本地起静态服务放 `docs/release/version.json` + APK（或发 GitHub Release）→ 检查更新→下载→验签（改 APK 字节应拒）→FileProvider 安装成功→升级后数据（朋友/聊天/记忆）不丢。
5. **W5A 性能**：冷启动 3 次中位（`scripts/measure-startup.ps1`）、内存（dumpsys meminfo）、返回/侧滑、IME、升级 1000003→1000004 不丢数据——回填本表。
6. 应用锁指纹真机全链路（M3 欠账一并还）。
## 十、M5 实测（2026-12-20，versionName 1.0.0 / versionCode 1000005）

### 10.1 安装包（实测，`dist/android/build-m5.log` + aapt2 badging + apksigner）

| 包 | 体积 | SHA-256（文件） |
|---|---|---|
| xuyu-1.0.0-arm64-release.apk | 6.48 MB（6,797,245 B，≤20MB 达标） | 6e0e6d79095757c79f5a0dbfb603a01f65f41654fcedc42488b14780437d2572 |
| xuyu-1.0.0-universal-release.apk | 13.94 MB（14,619,738 B） | 7e362fca6a8630dd2257d74e2efdf5865432a8a5aa49e8187148c58480e89100 |

- badging：package app.xuyu.mobile，versionCode=1000005，versionName=1.0.0，compileSdk 37；native-code universal=arm64-v8a/armeabi-v7a/x86_64（arm64 包=arm64-v8a）。
- 签名（apksigner 输出口径）：DN: CN=Xuyu Mobile, OU=Xuyu, O=Xuyu, L=Hangzhou, ST=Zhejiang, C=CN；证书 SHA-256 指纹 1316d13faac12a78b4f384714134a46ecc79f0bc32458bad11b7f52ab36c6f98（与 M0 基线一致）。
- 权限清单（badging 实测，最小化核查）：POST_NOTIFICATIONS、USE_BIOMETRIC、USE_FINGERPRINT + DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION（系统注入）。M5 无新增权限。
- 发布：GitHub Release v1.0.0-beta.5（内测版，prerelease），双资产上传核对 size 一致；更新清单 docs/release/version.json sha256 与 universal 包一致、apkUrl 指向真实资产、versionCode 同批（0.8 清单核对 ✅）。

### 10.2 测试（M5 实测 2026-12-20）

- cargo test -p xuyu-engine：全绿（db_tests 8 + interop 7 + 离线/备份/记忆等 8 套件共 44+，1 ignored=real_desktop 需数据目录）。
- cargo test -p xuyumob --lib：14/14。
- vitest：50/50（7 文件）；tsc --noEmit 干净。
- UI 审计（构造 mock）：ui-audit-m5.json passed=true（15+1 页深浅双主题、360/390/412、触控 0 违规）。
- 长聊压测（构造 mock 500 条）：longchat-audit.json passed=true（msgNodes=500、scrollHeight=66275px、DOM 5215 节点、无横滚）。
- 真实桌面导入：real_desktop（脱敏目录 34 文件）→ friends:2/memories:11/messages:195/orphan_friends:5，file_errors=[]。

### 10.3 真机补测清单（M5 口径，**全部未实测**——本机无 adb 真机、BIOS 虚拟化关闭无模拟器；沿用 9.5 步骤，M5 补充）

1. 安装冒烟（M5 最高优先欠账）：装 universal 包→断网冷启动四 Tab 截图→覆盖升级旧包查数据保留；**M5 内测用户首装即为真实冒烟，按《内测分发说明》执行并回收截图**。
2. 冷启动 3 次中位 ≤1.5s、内存 dumpsys、W5A 帧率：见 9.5-5 步骤。
3. 应用锁指纹全链路（遮罩行为：取消/失败保持遮罩、点击重弹）：见 9.5-6。
4. P14 开关逐项真生效、更新真安装（从 v1.0.0-beta.5 起链路可端到端实测）、P13 端上导出/解包/回滚：见 9.5-2/3/4。
