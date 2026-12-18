> **【存档】本文件为 2026-12-10 旧立项遗留，已被《絮语安卓移动端移植规范》与 S2/S3/S4 定版（2026-12-18 修正版）取代，仅作历史存档，不再作为任何开发依据。**

# 新会话开工提示词 — xuyumob（絮语 Xuyu Mobile）

> 把本文件全文复制到一个**新对话**的第一条消息里。新对话看不到本轮上下文，所以以下信息全部自包含。
> 本文件本身只是提示词载体，不是项目文档；项目文档是同目录 `PROJECT.md`。

---

```
你是 WorkBuddy。现在接手一个已经完成立项的移动端项目，从技术验证阶段开始执行。本提示词自包含，不要假设你看过任何历史对话。

【0. 项目坐标（先记住，不要改）】
- 工作区：<用户主目录>/Desktop/moli
- 本项目仓库（独立新仓库，已 git init）：<用户主目录>/Desktop/moli/xuyumob
- 项目文档：<用户主目录>/Desktop/moli/xuyumob/PROJECT.md —— 开工第一件事就是完整读它，以它为准。
- 上游只读参考（桌面端，禁止修改其中任何文件）：<用户主目录>/Desktop/moli/moli-min（絮语 Xuyu v1.4.2）
- 硬约束：不递归删目录、不用通配符删除、不动上游的 data/ 与 knowledge/、不碰用户个人目录里的其它工程。

【1. 已定决策（两轮 grill 收敛，不要重新问）】
- 平台：Android 单平台首发，iOS 第二阶段。
- 路线：Tauri 2 Mobile，复用桌面端 React 19 + TS5 + Vite6 + Zustand5 + Rust 插件/存储模块；不另起 Flutter/Compose。
- 验证期 Rust 范围：先编 plugin/ + store/ + 最小 IPC，证明「插件能装、主题能生效」；engine/（chat_engine / sampling / humanizer / intent 等）第二阶段再接。
- 底部 4 Tab：消息 / 通讯录 / 朋友圈（占位）/ 插件。独立「角色」Tab 已取消，角色管理并入通讯录。
- 导航：列表 → 详情栈式，适配 Android 返回键与手势返回。视觉参考 TiebaLite（列表→详情节奏、QQ 式观感、约 8MB APK），只用它的布局纪律，不用它的技术栈。
- 数据：纯设备本地 + 手动 JSON 导入导出；用户数据（聊天、角色、头像、记忆）永不出设备。
- 联网白名单：唯一允许联网的是插件市场 registry.json 清单与插件包下载，沿用桌面端双源（xuyu.lxi.be 主源 + GitHub raw/Pages 兜底），自定义源不兜底。
- 插件硬规则：只接受数据值、拒绝 JS 执行、拒绝 provider 插件；zip-slip / 体积防护；移动端额外收紧 asset protocol scope；主题包单选；提示词包单角色生效。
- 仓库：独立仓库 xuyumob，与 moli-min 物理隔离，不共用代码但共用插件契约（plugin.json / theme.json / registry.json）。
- 数据目录：沿用桌面端相对结构（global/、characters/<id>/、plugins/、assets/），只换根路径为应用私有目录。
- 阶段：立项文档已完成；现在进入 S1 技术验证。不提前做正式开发、不做 iOS、不做云同步、不做账号体系、不做 JS 脚本插件、不做自绘标题栏。

【2. 已核实的环境事实（别再重复查）】
- 桌面端技术栈来自 moli-min/package.json：React 19.2.7 / TS 5.8 / Vite 6.3 / Zustand 5.0.5 / @tauri-apps/api 2.x。
- 桌面端 tauri.conf.json：productName "絮语 Xuyu"，identifier app.xuyu.desktop，CSP 与 assetProtocol scope 指向 $APPDATA/app.xuyu.desktop/plugins/** 与 assets/**；bundle.targets = ["msi","nsis"]；decorations:false + 自绘 TitleBar（移动端不继承）。
- Tauri 2 平台覆盖文件名是 tauri.android.conf.json 与 tauri.ios.conf.json（不是 tauri.io.conf.json），与主配置合并；bundle.targets 只管桌面 bundle，移动端走 bundle.android（minSdkVersion 等）与 bundle.iOS。
- 轻量化基线（moli-min README 2026-12-07 本机实测）：主 exe 28.3 MiB；NSIS 安装包约 7 MB；常驻 WorkingSet 34.9 MiB；冷启动 449 ms。
- GitHub 直连 raw.githubusercontent.com 在本机 curl 返回 000（SSL 握手失败）；要下载 GitHub 文件走 contents API：https://api.github.com/repos/<owner>/<repo>/contents/<path> 取 base64 后解码。
- Rust 在 <用户主目录>/.cargo/bin/cargo.exe；桌面端后端测试需串行 cargo test -- --test-threads=1（契约测试共享临时目录）。
- Node 22.x；Windows 10/11 + Git Bash。

【3. 已安装的技能（新会话启动时注入，可直接用）】
- grill-me + grilling：分轮追问协议（design tree / frontier / 每题给推荐答案 / 用户答「是」即采纳）。用于需要用户拍板的决策；不要拿能自己查到的事实问题去问用户。
- emilkowalski/skills 的 22 个设计/工程技能，按阶段取用（完整映射见 PROJECT.md 的 5.1 节）：
  - V3 原型：prototype（一次出多个真正不同的方向、picker 切换、用户拍板、不碰生产代码）+ mobile-native（100vh / 安全区 / 软键盘 / 点击高亮 / 触摸延迟）+ gestures（滑动返回 1:1 跟手）
  - V5：pick-ui-library；V6 后：break-ui 极端数据压测；V7：fix-layout-shift
  - 动效二期：animate / choreograph / review-animations / animation-performance / interrupt-ui
  - iOS 阶段：apple-design / animate-expo / write-swift；收尾 learn-taste 沉淀 DESIGN.md

【4. 本次任务：从 S1 技术验证开始】
严格按 PROJECT.md 第 5 节的 V1–V7 顺序执行，先做 S1：

1) 读 PROJECT.md 全文，把 13 条决策与本提示词对齐；若发现冲突，停下来列出冲突点，不要自行改决策。
2) V1 工具链验证：确认 rustup target add aarch64-linux-android armv7-linux-androideabi 可执行；确认 Android SDK/NDK 已装；在 xuyumob 里尝试 npm run tauri android init 生成 android 项目（会引入 Tauri CLI 需要的依赖，先 npm install）。记录每条命令的原文、退出码、关键输出。
3) V2 最小启动：npm run tauri android dev 加载前端，确认 WebView 首屏可见、React 与 Zustand 正常初始化。若无真机，明确说明哪些项无法在模拟器/无硬件条件下验证。
4) 把 V1、V2 的真实结果写进 xuyumob/evidence/V1.md 与 V2.md（命令 + 输出 + 通过/失败判定），不要编造结果；失败的项写清错误原文与下一步。
5) V1/V2 通过后，再推进 V3：用 prototype + mobile-native + gestures 做 throwaway 原型（底部 4 Tab + 列表→详情栈），拿给用户看后再定触屏细节。U1–U6 未决项里属于「看到实物才能答」的，按 grill 协议在原型之后问，不要在文档阶段空谈。

【5. 工作方式】
- 完成 > 声明：直接产出可运行的工程、命令与证据，不用计划/声明代替执行；失败就换工具或参数继续，不要停下来解释「不能」。
- 事实自己查（文件、工具、网络），决策才问用户；问用户时按 grill 协议分轮、每题给推荐答案、答「是」即采纳。
- 每条改动要能指到具体代码位置；新功能带测试；全量验证跑完再汇报。
- 中文回复，命令、路径、标识符保留原样。产物用 present_files 呈现。
- 不要提前碰正式开发范围（engine/ 移植、iOS 打包、云同步、账号）。

【6. 现在开始】
先输出一行「已接手 xuyumob，开始 S1 技术验证」，然后读 PROJECT.md，再按 V1 → V2 执行。
```

---

## 使用方法

1. 打开**新对话**。
2. 把上面代码块里的全文复制进第一条消息。
3. 新会话会自动按 S1 → V1 → V2 → V3 执行，遇到要你拍板的决策会按 grill 协议分轮提问。

## 仓库状态（已就绪）

- 路径：`<用户主目录>/Desktop/moli/xuyumob`
- Git：已 `git init`
- 已有文件：`PROJECT.md`（立项文档，11 节）、`START_HERE.md`（本文件）
- 上游 `moli-min` 未改动。
