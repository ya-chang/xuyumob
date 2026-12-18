> **【存档】本文件为 2026-12-10 旧立项遗留，已被《絮语安卓移动端移植规范》与 S2/S3/S4 定版（2026-12-18 修正版）取代，仅作历史存档，不再作为任何开发依据。**

# 絮语 Xuyu Mobile — 立项文档

> 状态：立项（仅文档，不写代码、不打包）
> 决策日期：2026-12-10
> 上游：`<用户主目录>\Desktop\moli\moli-min`（絮语 Xuyu 桌面端 v1.4.2）
> 本仓库：`<用户主目录>\Desktop\moli\xuyumob`，独立新仓库，与上游平级

---

## 0. 一句话

Android 单平台首发，用 Tauri 2 Mobile 复用桌面端的 React 前端与插件契约，在独立仓库里先做一轮技术验证；验证通过与否决定要不要进入正式开发。本阶段只立项，不产出可运行程序。

---

## 1. 上游现状（已核实，不再重复调研）

| 项 | 事实 | 来源 |
|---|---|---|
| 桌面壳 | Tauri 2.x，WebView2，`decorations: false` + 自绘 TitleBar | `src-tauri/tauri.conf.json` |
| 前端 | React 19.2.7 + TS 5.8 + Vite 6.3 + Zustand 5.0.5，纯 Web 无原生 UI 依赖 | `package.json` |
| 后端 | Rust 引擎（router / sampling / quality / humanizer / intent / splitter）+ `plugin/` + `store/` | `src-tauri/src/` |
| 数据 | 本地 JSON：`global/kv.json`、`settings.json`、`characters/<id>/config.yaml`、`messages/`、无 DB、无云、无账号 | `README.md`、`data/` |
| 插件 | `.xuyu-plugin`（zip）+ `plugin.json` manifest 校验；主题包（CSS 变量白名单 + 九宫格气泡 + 字体）、提示词包（单角色注册） | `PROMPT-1.1.0-plugin-system.md` |
| 市场 | `registry.json` 双源：xuyu.lxi.be 主源 + GitHub raw / Pages 兜底；自定义源不兜底 | `README.md` |
| 安全 | 只接受数据值、拒绝 JS 执行、拒绝 provider 插件；zip-slip / 体积防护；asset protocol scope 指向 `$APPDATA/.../plugins/**` 与 `assets/**` | `tauri.conf.json`、插件系统文档 |
| 轻量化基线（2026-12-07 实测） | 主 exe 28.3 MiB；NSIS 安装包约 7 MB；常驻 WorkingSet 34.9 MiB；冷启动 449 ms | `README.md` |
| 跨平台现状 | 仅 Windows；`docs/CROSS-PLATFORM.md` 原定「2027-01 中旬前移动端不做」，本立项即对该共识的提前启动 | `docs/CROSS-PLATFORM.md` |

**结论**：前端与插件契约是可复用资产；桌面窗口壳（`decorations: false`、自绘标题栏、NSIS/MSI）不是，移动端不继承。

---

## 2. 决策日志（两轮 grill 收敛结果）

| 编号 | 决策 | 结论 | 备注 |
|---|---|---|---|
| Q1 | 首发平台 | Android 单平台，iOS 第二阶段 | — |
| Q2 | 技术路线 | Tauri 2 Mobile，复用 React 19 + Rust 引擎 + 插件系统 | — |
| Q3 | 首版范围 | 消息 / 通讯录 / 插件 + 朋友圈占位 | 本轮修订见下 |
| Q4 | 导航形态 | 底部 Tab + 列表→详情栈式导航 | 参考 TiebaLite 的 QQ 式观感 |
| Q5 | 数据策略 | 纯设备本地 + 手动 JSON 导入导出，不做云同步 | — |
| Q6 | 插件边界 | 沿用桌面端硬规则，移动端额外收紧 asset protocol scope | 不接受 JS 执行 / provider 插件 |
| Q7 | 启动方式 | 先立项；技术验证作为立项后的第一步 | 用户明确「时间先立项而已」 |
| Q8 | 本阶段产出 | 只出立项文档，不写代码、不打包 | — |
| Q9 | 联网边界 | 用户数据永不出设备；唯一联网是插件市场清单与包下载，双源兜底沿用桌面端 | — |
| Q10 | 仓库组织 | **另开独立仓库**（本项目 `xuyumob`），不原地改 moli-min | 本轮由「原地加平台配置」改为独立仓库 |
| Q11 | 数据目录 | 沿用桌面端相对结构，换根路径为应用私有目录 | — |
| Q12 | 底部 Tab | **消息 / 通讯录 / 朋友圈（占位）/ 插件**，共 4 个 | 本轮修订：取消「角色」独立 Tab，角色管理并入通讯录 |
| Q13 | 验证期 Rust 范围 | 先编 `plugin/` + `store/` + 最小 IPC 证明「插件能装、主题能生效」；`engine/` 第二阶段再接 | — |

### 本轮（第三轮）用户修订记录

- 「消息/通讯录/角色」中取消「角色」独立入口：通讯录已承载角色信息，不重复设 Tab。
- 增加「朋友圈」占位 Tab。
- 插件 Tab 保留。
- 最终底部 4 Tab：**消息 / 通讯录 / 朋友圈（占位） / 插件**。

---

## 3. 项目范围

### 3.1 首版包含（MVP 边界）

1. 底部 4 Tab 骨架：消息、通讯录、朋友圈（占位）、插件。
2. 列表→详情栈式导航，适配 Android 返回键与手势返回。
3. 本地数据读写 + 手动 JSON 导入导出（与桌面端结构兼容）。
4. 插件中心：已安装 / 市场两页；`.xuyu-plugin` 安装、主题包生效、提示词包注册。
5. 主题包能力：颜色 / 间距白名单、气泡九宫格、聊天背景、字体，首屏无闪烁。

### 3.2 明确不做（本阶段 & 首版）

- 云同步、账号体系、任何服务端。
- JS 脚本插件、provider 插件、插件上传/审核/评分。
- 自绘标题栏、无边框窗口、桌面窗口管理（移动端不继承）。
- 聊天引擎 `engine/` 的完整移植（验证期只做最小 IPC）。
- iOS 打包、签名、公证（第二阶段）。
- 群聊、语音、TTS、通知、朋友圈真实内容（占位页）。

---

## 4. 目标形态

```
┌─────────────────────────────┐
│  Android 状态栏（系统默认） │
├─────────────────────────────┤
│                             │
│   列表页 → 详情页（栈式）    │
│   消息：会话列表 → 聊天      │
│   通讯录：角色列表 → 详情/编辑│
│   插件：插件中心 → 插件详情  │
│                             │
├─────────────────────────────┤
│ 消息 │ 通讯录 │ 朋友圈 │ 插件 │  ← 底部 4 Tab
└─────────────────────────────┘
```

- **视觉参考**：TiebaLite（Kotlin + Jetpack Compose，约 8 MB APK，列表→详情栈，无广告）。参考的是布局节奏与轻量化纪律，不复用其技术栈。
- **数据根**：应用私有目录；内部结构沿用 `global/`、`characters/<id>/`、`plugins/`、`assets/`。
- **联网白名单**：仅 `registry.json` 与插件包下载；其余请求一律拒绝。

---

## 5. 技术验证清单（立项通过后的第一步）

> 每项含：要回答的问题 / 验证方法 / 通过标准 / 依赖。命令为建议起点，实际以 Tauri 2 当前 CLI 为准。

| ID | 验证问题 | 方法（建议命令） | 通过标准 | 依赖 |
|---|---|---|---|---|
| V1 | Android 工具链能否就位 | `rustup target add aarch64-linux-android armv7-linux-androideabi`；确认 Android SDK/NDK 与 `npm run tauri android init` 可生成 android 项目 | 目标安装成功、android 项目生成、无缺失 SDK 组件报错 | — |
| V2 | 最小 WebView 能否启动 | `npm run tauri android dev`，加载 React 首页 | 真机/模拟器可见首屏，无白屏，Zustand store 初始化正常 | V1 |
| V3 | 底部 4 Tab + 栈式导航在窄屏的渲染 | 写 throwaway 原型，实测安全区、软键盘顶起、返回键退栈 | 4 Tab 可切换；返回键逐层退栈不退应用；输入框不被键盘遮挡 | V2 |
| V4 | 本地数据在 Android 私有目录可读写 | 用 `@tauri-apps/api` 的 fs / path 验证 `global/kv.json` 与 `characters/<id>/config.yaml` 读写、导出/导入 | 写入后重启仍在；导出的 JSON 能被桌面端导入 | V1 |
| V5 | 插件 asset protocol 在 Android 的等价写法 | 在 `tauri.android.conf.json` 配 scope，加载主题包内 png / woff2 | 图片与字体正常显示；CSP 无违规；路径越界被拒 | V2 |
| V6 | Rust 插件模块能否交叉编译并安装插件 | 编 `plugin/` + `store/` + 最小 IPC 到 Android target，安装一个真实 `.xuyu-plugin` | 安装成功；zip-slip / 超大文件 / 未知 type 被拒并有可读错误；主题生效 | V1、V5 |
| V7 | 体积与内存是否守住轻量基线 | `npm run tauri android build` 后测 APK 体积；真机测常驻内存 | APK 体积记录并对标 ≤ 15 MB（参照 TiebaLite 8 MB、桌面 NSIS 7 MB）；常驻内存不高于桌面端 34.9 MiB 的 1.5 倍 | V6 |

**验证顺序**：V1 → V2 → V3（并行 V4）→ V5 → V6 → V7。V3 属于「必须看到原型才能答」的那类，先出 throwaway 原型再判断交互细节。

### 5.1 技能映射（已装 22 个设计/工程技能，按阶段取用）

用户级技能来自 `emilkowalski/skills`（Emil Kowalski，Vercel / Linear 背景），已装入 `<用户主目录>\.workbuddy\skills\`。本项目按需调用，不一次性全跑：

| 阶段 | 调用技能 | 用途 |
|---|---|---|
| 立项（已完成） | `grill-me` → `grilling` | 分轮追问收敛决策 |
| V3 原型 | `prototype` | 一次出多个真正不同的 UI 方向，用 picker 切换后由用户拍板；不碰生产代码 |
| V3 / V7 | `mobile-native` | 100vh、安全区、软键盘缩放、点击高亮、触摸延迟、下拉刷新劫持等移动端「原生感」清单 |
| V3 | `gestures` | 滑动返回、拖拽、底部 sheet 的 1:1 跟手与速度继承 |
| V5 | `pick-ui-library` | 选可信 UI 库，避免手搓组件 |
| V6 后 | `break-ui` | 用极端数据压测插件中心：超长名字、空列表、巨大计数 |
| V7 | `fix-layout-shift` | 慢速网络 + 移动/桌面宽度下记录并修复布局抖动 |
| 动效（第二阶段） | `animate` / `choreograph` / `review-animations` / `animation-performance` / `interrupt-ui` | 构建、编排、审查、性能修复、打断测试 |
| iOS 阶段 | `apple-design` / `animate-expo` / `write-swift` | Apple 设计原则、Expo 动效、Swift 代码 |
| 收尾 | `learn-taste` | 把每轮设计纠正沉淀成 `DESIGN.md` 规则 |

> 技能清单在会话启动时注入；新装技能需开新会话才会出现在可调用列表。

---

## 6. 风险表

| ID | 风险 | 触发条件 | 缓解 |
|---|---|---|---|
| R1 | Tauri 2 Mobile 成熟度不足，Android 插件/权限行为与桌面不一致 | V2 / V5 阶段 | 验证期就把 asset scope 与权限列为硬门槛；不通过则不进入开发 |
| R2 | WebView 差异（Android Chromium vs 桌面 WebView2）导致 CSS 主题包观感不一致 | 主题包实测 | 主题只用 CSS 变量白名单，避免依赖 WebView 特有行为 |
| R3 | 自绘标题栏思维惯性被带入移动端 | 设计阶段 | 明确移动端用系统状态栏，不移植 TitleBar 组件 |
| R4 | 「本地数据」与「插件市场联网」边界被实现时模糊 | 插件中心联调 | 代码层白名单联网，用户数据不走网络；评审时逐条核对 Q9 |
| R5 | 独立仓库导致插件契约与桌面端漂移 | 后续迭代 | 以 `plugin.json` / `theme.json` / `registry.json` 契约文本为准，双端同时改需同步 |
| R6 | 触屏交互（长按、滑动返回、软键盘）在抽象层谈不清 | V3 | 先做 throwaway 原型再决策，不在文档阶段空谈 |

---

## 7. 排期（相对周次，具体日期启动后定档）

| 阶段 | 相对时长 | 产出 | 通过门 |
|---|---|---|---|
| S0 立项 | 当前 | 本文档 | 用户确认 |
| S1 工具链与最小启动 | 第 1 周前半 | V1、V2 结果记录 | Android WebView 起得来 |
| S2 原型与数据 | 第 1 周后半 | V3、V4 结果记录 + throwaway 原型 | 导航/数据可用 |
| S3 插件闭环 | 第 2 周前半 | V5、V6 结果记录 | 主题包能装上并生效 |
| S4 体积与结论 | 第 2 周后半 | V7 结果 + 继续/停止建议 | 轻量基线达标 |
| S5 正式开发 | 待 S4 结论后另立 | 另行立项 | — |

> 用户明确「时间先立项而已」：本文档不承诺开发排期，S1–S4 为验证计划，启动时间另行确认。

---

## 8. 验收门槛

立项阶段完成的定义（DoS）：

1. 本文档覆盖两轮 grill 的全部已定决策，且本轮修订已并入。
2. 独立仓库已建立（`xuyumob`），与上游 `moli-min` 物理隔离。
3. 技术验证清单 V1–V7 每项有可执行的通过标准。
4. 风险表 R1–R6 每项有缓解动作。
5. 未决项明确列出，且不阻塞 S1 启动。

**注意**：立项完成 ≠ 技术验证通过。V1–V7 的结论出来后，才决定是否进入 S5 正式开发。

---

## 9. 未决项（frontier 剩余，不阻塞 S1）

| ID | 待定 | 何时决定 |
|---|---|---|
| U1 | 底部 Tab 的具体图标与文案（消息/通讯录/朋友圈/插件） | V3 原型后 |
| U2 | 触屏细节：长按菜单、滑动返回、软键盘顶起策略 | V3 原型后 |
| U3 | 应用私有目录的具体路径策略（内部存储 vs 外部私有目录） | V4 实测后 |
| U4 | 市场 `registry.json` 在移动端的 URL 配置是否复用桌面端默认源 | V6 联调时 |
| U5 | 提示词包在移动端的编辑入口放在通讯录详情还是插件中心 | V6 原型后 |
| U6 | iOS 第二阶段的时间与签名账号 | S5 之后 |

> 上述属于「看到实物才能定」或「依赖后续阶段」的决策，不在本阶段空谈。按 grill 协议，frontier 未空时不下最终结论；但 U1–U6 均不阻塞 S1 工具链验证启动。
