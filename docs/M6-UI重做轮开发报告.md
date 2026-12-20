# 絮语 Xuyu 安卓移动端 · M6 UI 重做轮开发报告

> 范围声明：本轮**只做 UI 与前端优化**，不动业务逻辑、数据层与延期清单（群聊 / 云同步 / 语音 / 主动消息等）；桌面端零改动；四核心不变（少 Token、轻量化、数据本地化、高度自定义）。
> 基线 HEAD f2c110f（versionCode 1000006）→ 本轮 HEAD 见文末提交记录，出包 versionCode **1000007**（versionName 1.0.0）。

---

## 〇、开工前 skill 安装清单（按 05 提示词 GitHub 地址安装，落地于本机用户级 skills 目录）

| skill | 来源 | 本轮实际引用的规则（原文要点） | 引用位置 |
| --- | --- | --- | --- |
| web-design-guidelines（Vercel） | vercel-labs/agent-skills | Anti-patterns：`user-scalable=no` / `maximum-scale=1` 禁缩放；「Gesture-only action without tap/click and keyboard alternative」；「Async updates … need aria-live="polite"」；「overscroll-behavior: contain in modals/drawers/sheets」；Forms：「Use correct type (number) and inputmode」；A11y：「Icon-only buttons need aria-label」、图片需 alt；Anti-pattern「Images without dimensions」 | 第二节 P05 / 无障碍 P1 各项 |
| frontend-design（Anthropic） | anthropics/skills | 「be careful of structuring your CSS selector specificities… generate CSS classes that cancel each other out」；质量底线「responsive down to mobile, visible keyboard focus… visually accessible」 | 第一节 .sheet 冲突根因；第二节整体质量底线 |
| shadcn | shadcn-ui/ui | Critical Rules—Composition：「Dialog, Sheet, and Drawer always need a Title」；「Avatar always needs AvatarFallback. For when the image fails to load」；「Option sets (2–7 choices) use ToggleGroup. Don't loop Button with manual active state」 | 第一节 Sheet 组件（强制 title）；第二节图片 onError 兜底；P13/P14/P10 分段控件 |
| frontend-design-review（Microsoft） | microsoft/skills | 三支柱评审框架（Frictionless / Quality Craft / Trustworthy）作为逐页自查口径 | 报告自查口径 |
| taste-skill | Leonxlnx/taste-skill | 留白、去装饰性元素、避免模板化布局（长列表→分段/折叠即为此条落地） | 第二节一屏三页 |
| security-audit（Cloudflare） | cloudflare/security-audit-skill | 交付前自审：切分、独立复核、证据回源 | 第三节发布门禁 + 报告证据栏 |
| code-review-and-quality（Addy Osmani） | addyosmani/agent-skills | 标题级规则清单（review checklist） | 发布门禁章节 |
| security-and-hardening / performance-optimization（Addy Osmani） | addyosmani/agent-skills | 标题级规则清单 | 发布门禁 / 字号缩放口径 |
| webapp-testing（Anthropic） | anthropics/skills | Playwright 截图验收方法（真机截图销账的对照方法论） | 验收章节（真机欠账自测步骤） |
| ui-ux-pro-max / impeccable / apple-design / material-3 / composition-patterns / react-best-practices / react-view-transitions / awesome-code-review | 各仓库 | 标题级规则清单（组件一致性、触控目标、层级、动效节制） | 按项取用 |

> 安装过程记录：12 个仓库浅克隆（Windows 长路径 >170 字符会 `unable to create directory`，改用系统临时目录短路径稀疏克隆解决），最终 19 个 skill 落地；awesome-code-review 的两份 `.instructions.md` 从 git 对象提取。每项改动对应规则见下文各表「skill 规则」列。

---

## 一、第一节：根因修复（commit a3e95aa，已推送）

| # | 项目 | 结果 | 代码位置 | skill 规则 |
| --- | --- | --- | --- | --- |
| 1 | `.sheet` 同名冲突根除：chat.css 的全屏遮罩式 `.sheet` 与 forms.css 的底部面板式 `.sheet` 叠加把 sheet-mask>sheet 压成竖排 | ✅ 删除 chat.css 整个 `.sheet/.sheet__panel/.sheet__item` 块（死代码/冲突源）；forms.css 保留唯一定义；全仓 grep 确认无同名冲突 | `src/styles/chat.css`（删 223 起整块）、`src/styles/forms.css:399`（唯一定义+增强：overscroll-behavior:contain、focus-visible、选项整行、主按钮整宽、表单单列） | frontend-design：「CSS selector specificities… classes that cancel each other out」；web-design-guidelines：「overscroll-behavior: contain in modals/drawers/sheets」 |
| 2 | 统一 Sheet 组件：34 处手写 sheet-mask>sheet 全部迁移 | ✅ 新建 `src/components/Sheet.tsx`（role=dialog、aria-modal、aria-labelledby、打开移焦/关闭还焦、Escape 关闭、遮罩关闭可选 closeOnMask、危险确认类 closeOnMask=false）；一次性 codemod `handover/sheet-codemod.mjs` 迁移 12 个页面共 34 处；FriendDetailPage ··· 菜单改条件渲染 | `src/components/Sheet.tsx`；`src/pages/{TabPages,ChatPage,ProviderPage,NewFriendPage,FriendDetailPage,BackupPage,FriendEditPage,MomentPages,AboutPage,MeEditPage,SettingsPage,PluginCenterPage}.tsx` | shadcn：「Dialog, Sheet, and Drawer always need a Title」+「Use existing components first / 组件不手写 markup」；web-design-guidelines：浮层 Escape/焦点规则 |
| 3 | 抽屉逐个验收 | ⏳ 部分：代码与无头走查全部通过（vitest 51/51 含 FriendDetailPage `.sheet-mask .sheet` 兼容断言）；**抽屉打开态真机截图待用户 15 页截图回传后逐张销账** | 同上 12 个页面 | webapp-testing：截图对照方法论 |

> 迁移兼容说明：`.sheet-mask`/`.sheet` 类名保留（测试选择器依赖）；`p07-leave-dialog / p07-dup-dialog / p08-* / p06-binding-sheet / p12-preset-sheet / p12-editor / p12-delete-dialog` 等危险/确认类统一 `closeOnMask={false}`（S2 浮层规则：点遮罩关闭，危险确认除外）。

---

## 二、第二节：一屏三页与逐页 UI 重做 + 无障碍 P1（commit 见文末）

### 4. 一屏三页

| 页面 | 结果 | 代码位置 | skill 规则 |
| --- | --- | --- | --- |
| P13 数据备份：导出/导入/自动/互通**分段**，快照与回滚归导入段 | ✅ `segmented` 四段切换（默认导出）；数据概览卡+坏库警示常驻；`fmtBytes` 加 NaN/负数防御（旧版 NaN 直接渲染「NaN MB」） | `src/pages/BackupPage.tsx`（`p13-tabs`/`p13-tab-*`、seg 状态、fmtBytes 头部） | shadcn：「Option sets (2–7 choices) use ToggleGroup，不循环 Button 手写激活态」；taste-skill：长列表去模板化 |
| P14 设置：**分组折叠**（FoldSection）：聊天细节/通知/语音/应用锁/语言/危险区 | ✅ 六组折叠（折叠即卸载，一屏收拢）；入口卡三行保留置顶；测试同步改「先展开 fold-header 再交互」，断言不弱化 | `src/pages/SettingsPage.tsx`（`p14-fold-chat/notify/tts/lock/language/danger`）；`src/pages/M3Pages.test.tsx:175-195` | taste-skill / frontend-design-review：一屏层级、去长滚动 |
| P10 主题外观：**分段**（样式 / 聊天背景 / 气泡与主题包），预览常驻置顶 | ✅ `p10-tabs` 三段；默认段含深色/强调色/圆滑/字号（测试 `.accent-swatch`、`p10-dark-dark`、`p10-reset` 不变绿）；P06「聊天背景」行直达自动切到背景段 | `src/pages/AppearancePage.tsx`（seg 状态、navHint 联动） | shadcn ToggleGroup 规则；web-design-guidelines：「URL/状态联动」就近原则 |

### 5. 聊天页（P05）

| 项 | 结果 | 代码位置 | skill 规则 |
| --- | --- | --- | --- |
| 顶栏去方框：头像+名字+状态点**同行**、模型名**次要行** | ✅ 去掉 `chat-topbar__friend` 边框/底色/投影（原「方框」）；新增 `chat-topbar__namerow`（名字+状态点同一行）；模型名降为名字下方 `chat-topbar__model` 灰色次要行（原 pill 胶囊边框移除） | `src/pages/ChatPage.tsx`（顶栏 JSX 重构）；`src/styles/social.css`（`chat-topbar__friend/__namerow/__model`） | frontend-design-review：层级主次；taste-skill：去装饰 |
| 上下文**细进度条**+占用明示（含提示词包） | ✅ `chat-ctxbar__track/__fill` 3px 细条，70% 黄 / 90% 红与文案同口径；文案保留「（上一轮真实用量）· 含提示词包 X Token」明示；`role="progressbar"` + aria 数值 | `src/pages/ChatPage.tsx`（ctxbar JSX）；`src/styles/social.css`（`chat-ctxbar__track/__fill`） | web-design-guidelines：async 状态可读（aria）；frontend-design-review：Trustworthy（口径明示） |
| 胶囊输入框占位不截断、表情条完整 | ✅ 未绑模型占位缩短为「未绑定模型」（原长句在 rows=1 内截断）；表情面板加 `overscroll-behavior:contain` + `env(safe-area-inset-bottom)` 底距，条目不被底边裁切 | `src/pages/ChatPage.tsx`（placeholder）；`src/styles/social.css`（`chat-emoji-panel`） | web-design-guidelines：「overscroll-behavior: contain in modals/drawers/sheets」+ safe-area 规则 |
| 空会话开场白 | ✅ 无消息且非流式时显示人设 `greeting` 气泡；无人设开场白则「和 {名字} 打个招呼吧」 | `src/pages/ChatPage.tsx`（`chat-empty-greeting`） | web-design-guidelines：「Handle empty states—don't render broken UI」 |
| 未绑模型引导可达 | ✅ 输入栏上方常驻引导条「尚未绑定模型…」+「去绑定」按钮（44dp）→ 打开既有 `chat-bind-guide` 弹层；模型名次要行同步显示「未绑模型」 | `src/pages/ChatPage.tsx`（`chat-unbound-bar`/`chat-unbound-bind`） | web-design-guidelines：错误信息含 next step |

### 6. 逐页 UI 病灶

| 项 | 结果 | 代码位置 | skill 规则 |
| --- | --- | --- | --- |
| 编辑资料单列统一（裸 textarea 修复） | ✅ 新增 `.form-field`（标签在上、输入整宽）与 `.text-area`（与 .text-input 同口径圆角填充）——原 `.text-area`/`.form-field` **无任何样式定义**（裸 textarea/字段横排根因） | `src/styles/shell.css`（新增通用表单区）；`src/pages/MeEditPage.tsx` 间接受益 | frontend-design 质量底线；web-design-guidelines：Forms 规则 |
| 插件中心搜索圆角填充 | ✅ `.search-bar` 容器改为 pill 圆角填充（surface-2 底、无边框），输入 44px、占位色统一 | `src/styles/social.css`（`search-bar/__input`）；`src/pages\PluginCenterPage.tsx` | web-design-guidelines：表单控件外观一致 |
| 通讯录删拼音说明段、入口卡紧凑 | ✅ 删「按名称首字母排序；未收录的字会归入 #」说明段（`contacts-pinyin-note`）；`contacts-action` 三卡 padding/间距收紧 | `src/pages/TabPages.tsx`（原 835 区段删除）；`src/styles/social.css`（`contacts-action`） | taste-skill：去模板化说明文案 |
| 开发文案清零（暂未生效段等） | ✅ P14 语言注记改「当前界面文案仅提供简体中文；选择「跟随系统」后，新增语言上线即自动随系统语言切换」（原「暂未生效（明示）…翻译就绪后此开关才会接线」）；TTS 注记改「音色跟随系统 TTS 设置；暂不支持语音输入」（原「暂无系统插件支持…不做假按钮」）；免打扰注记去 P01/P06 内部编号黑话 | `src/pages/SettingsPage.tsx`（`p14-language-note`/`p14-tts-note`/quiet label） | web-design-guidelines：Content & Copy（主动语态、具体文案） |
| fmtBytes NaN 防御 | ✅ 非有限数/负数 → 「—」 | `src/pages/BackupPage.tsx:23` | web-design-guidelines：数字格式化防 NaN |

### 7. 无障碍 P1（九项）

| 项 | 结果 | 代码位置 | skill 规则 |
| --- | --- | --- | --- |
| 图片 onError 兜底 | ✅ `Avatar` 组件单点降级为首字占位（覆盖全仓头像）；裸 `<img>` 14 处统一 `hideBrokenImg`（加载失败隐藏不显破图） | `src/pages/TabPages.tsx:24`（Avatar）；`src/lib/img-fallback.ts`；ChatPage/FriendDetailPage/FriendEditPage/MomentPages/PluginCenterPage/NewFriendPage | shadcn：「Avatar always needs AvatarFallback. For when the image fails to load」；web-design-guidelines：Anti-pattern「Images without dimensions」 |
| 长按替代入口（菜单按钮） | ✅ 会话行已有「会话操作」按钮；新增朋友行「朋友操作」、动态卡「动态操作」、消息气泡「消息操作」⋯ 按钮（均 44×44、aria-label、stopPropagation） | `src/pages/TabPages.tsx`（`contacts-more-*`/`moment-more-*`）；`src/pages/ChatPage.tsx`（`msg-menu-*`） | web-design-guidelines：「Gesture-only action without tap/click and keyboard alternative」（Anti-pattern） |
| 动态卡片键盘可达 | ✅ `moment-card` 加 role="button"、tabIndex=0、Enter/Space 打开详情 | `src/pages/TabPages.tsx`（moment-card） | web-design-guidelines：「Interactive elements need keyboard handlers」 |
| 字号缩放口径统一且系统放大生效 | ✅ 新增 `--font-scale` 唯一缩放倍率（theme.ts 写入）；全样式表 23 处裸 `font-size: Npx` 改 `calc(Npx * var(--font-scale, 1))`，与 tokens 字号变量同源缩放；系统放大由 WebView textZoom 在其上叠加（互不冲突，patch-android-webview.ps1 已保证 textZoom 开启） | `src/lib/theme.ts`（`--font-scale`）；`src/styles/{chat,forms,social}.css`（23 处） | frontend-design 质量底线（accessible）；performance-optimization（单变量缩放口径） |
| viewport 放开缩放 | ✅ 删除 `maximum-scale=1.0, user-scalable=no` | `index.html:7` | web-design-guidelines Anti-patterns：「`user-scalable=no` or `maximum-scale=1` disabling zoom」 |
| 设置竞态回滚 | ✅ `set()` 乐观更新 + `settingSet` 失败回滚旧值 + toast「保存失败，已还原上一个值」 | `src/pages/SettingsPage.tsx`（set()） | code-review-and-quality：乐观更新需失败回滚 |
| 数字输入校验 | ✅ 8 处 `type="number"` 统一 min/max + 失焦夹取（非法回空）：P06 上下文窗口、P07 年龄/采样四项/回复上限、P12 单轮上限/日阈值/压缩阈值/上下文窗口 | `src/lib/num.ts`（clampNumStr）；FriendDetailPage/FriendEditPage/ProviderPage | web-design-guidelines Forms：「Use correct type (number) and inputmode」 |
| 流式 aria-live | ✅ 流式思考条与流式气泡容器加 `aria-live="polite" role="status"` | `src/pages/ChatPage.tsx`（`msg-thinking--streaming`/`stream-bubble`） | web-design-guidelines：「Async updates … need aria-live="polite"」 |
| 状态点带文本 | ✅ 会话行状态点补 sr-only 文本（清醒/休息）；朋友行 meta 本有文本；顶栏状态点同行带文本；新增 `.sr-only` 工具类 | `src/pages/TabPages.tsx`（conv-status）；`src/styles/social.css`（`.sr-only`） | web-design-guidelines：状态不靠颜色单通道传达 |

### 附：对比度实测（WCAG 2.1 相对亮度公式，逐值计算）

| 前景 / 背景 | 浅色 | 判定 | 深色 | 判定 |
| --- | --- | --- | --- | --- |
| 正文 `#1c1c1e` / 页面底 `#f2f3f5` | **15.32:1** | ✅ | 正文 `#f2f2f4` / `#121214` **16.74:1** | ✅ |
| 正文 / 卡面白 | **17.01:1** | ✅ | 正文 / `#1e1e21` **14.87:1** | ✅ |
| 次要 `#63666d` / 白 | **5.75:1** | ✅ | 次要 `#a4a6ad` / `#1e1e21` **6.84:1** | ✅ |
| 次要 / 页面底 | **5.18:1** | ✅ | 次要 / `#121214` **7.69:1** | ✅ |
| 三级 `#6a6d74`（M6U-B 提对比后）/ 页面底 | **4.67:1** | ✅ | 三级 `#84878e`（提对比后）/ `#1e1e21` **4.62:1** | ✅ |
| 三级 / 白 | **5.19:1** | ✅ | 三级 / `#121214` **5.20:1** | ✅ |
| 白字 / 强调色 `#2f6fed` | **4.55:1** | ✅ | `#0d1424` / `#5b8df5` **5.75:1** | ✅ |
| 强调色 / 白 | **4.55:1** | ✅ | `#5b8df5` / `#1e1e21` **5.21:1** | ✅ |

> 说明：旧三级灰 `#9a9da4`（2.45:1）/`#74767d`（3.67:1）不满足 4.5:1，M6U-B 已在 `src/styles/tokens.css` 提对比（上述数值为改后实测计算值）；正文与次要文本原本即达标。触控目标 ≥44dp 由样式硬约束（`--touch-min`、`segmented__item/min-height:44px`、按钮 min 44），真机复核见验收欠账。

---

## 三、第三节：发布门禁补漏（`scripts/android-release.ps1`）

| # | 项目 | 结果 | 代码位置 |
| --- | --- | --- | --- |
| 1 | 签名指纹硬断言：APK 证书 SHA-256 与台账 `1316D13F…36C6F98` 比对，不符即抛错 | ✅ | `android-release.ps1`（`$expectedCertSha256` + apksigner digest 解析断言） |
| 2 | versionCode 硬断言：APK badging `versionCode` == `version.json` | ✅ | 同上（硬断言②） |
| 3 | ABI 与 variant 匹配：arm64 包仅 `arm64-v8a`；universal 包三 ABI，native-code 集合逐一比对 | ✅ | 同上（硬断言③） |
| 4 | 16KB 页对齐校验：`zipalign -c -P 16 4` 通过才放行 | ✅ | 同上（硬断言④） |
| 5 | 前端产物双份去重：**说明+断言**——`assets/index.html` + `assets/assets/<hash>.js\|css` 是 vite 相对路径布局的**单份**（实测 1.0.0 双包均仅一份 bundle）；脚本新增「同名去哈希后重复 bundle 直接失败」断言防旧哈希残留双份 | ✅ | 同上（硬断言⑤） |
| 6 | LICENSE 补齐 | ✅ MIT（Copyright 絮语 Xuyu 2026） | `LICENSE` |
| 7 | 台账头部 versionCode 更新 | ✅ 1000006 → 1000007（含发布说明、双包 SHA-256） | `docs/release/version.json`、`version.json` |
| 8 | README 与现状对齐 | ✅ 里程碑/版本/目录/测试基线（108/21/51）/发布门禁章节全部更新 | `README.md` |

---

## 四、测试五通道与出包（本轮全绿不回退）

| 通道 | 结果 |
| --- | --- |
| `cargo test -p xuyu-engine` | ✅ 108 passed（51+5+21+3+10+6+5+7 分目标合计，1 ignored） |
| `cargo test -p xuyumob --lib` | ✅ 21 passed |
| `npm test`（vitest） | ✅ 51 passed（P14 两用例改为「先展开折叠组再交互」，断言未弱化） |
| `npx tsc --noEmit` | ✅ 干净 |
| `npm run build:renderer` | ✅ 通过 |

出包（`pwsh -NoProfile -File scripts\android-release.ps1 -ReleaseProps <仓库外 keystore.properties>`）：见下方「出包实录」。

---

## 五、验收欠账（如实标注，禁止「全落」汇总）

1. **UI 病灶真机截图销账（用户欠账）**：等你提供 15 页真机同尺寸截图（含全部抽屉打开态）后逐张对照销账；headless 截图与 ui-audit 脚本结果**不作验收依据**。自测步骤：取 xuyu-1.0.0-*-1000007-release.apk 装真机，按 P01–P15 顺序逐页截图 360/390/412 三档 + 每个抽屉打开态，重点核对：抽屉贴底满宽、标题横排、表单单列、无竖排文字、无整屏白空、无横滚截断。
2. **真机 10 项 + Token 真 Key 基准（报告第六节欠账，无设备未实测）**：冷启动/内存/长会话滚动/键盘顶起/通知权限弹窗/应用锁生物验证/背景落盘/更新安装/分享导出/真 Key 真实 usage 对照——逐项自测步骤见 `docs/MOBILE-BASELINE.md` 与 `dist/android/M5修复轮开发报告.md` 第六节；无 adb 设备时打包脚本会打印「[未实测]」提示。
3. **触控 ≥44dp / 对比度**：对比度已附计算数值（上表）；触控为样式硬约束，真机复核随 15 页截图一并销账。
4. **P2 八项延期清单（M6 排期，本轮零触碰）**：自动备份测试 / 搜索竞态 / 动态分页 / presence / 字号安全区矩阵 / Kotlin 测试 / IPC 确认令牌，见 `dist/android/M5修复轮开发报告.md` 第四节。

---

## 六、出包实录（versionCode 1000007 / versionName 1.0.0，双包正式签名）

| 项 | arm64 包 | universal 包 |
| --- | --- | --- |
| 产物 | `dist/android/xuyu-1.0.0-arm64-release.apk`（6.71 MB） | `dist/android/xuyu-1.0.0-universal-release.apk`（14.71 MB） |
| SHA-256 | `368A1D6610FA605BB5BDD6D6197471833FAA349EEAA2E67CF10BBCBB3C30AF06` | `7C3A3EF3E01CBFF99CDF49C9467DD937ED645A4A25C4C56BD69FCAFD9599DA08` |
| 签名 | v3，证书 SHA-256 `1316D13F…36C6F98` ✓ 与台账一致 | 同左 ✓ |
| versionCode | 1000007 ✓ 与 version.json 一致 | 1000007 ✓ |
| ABI | 仅 arm64-v8a ✓ | arm64-v8a,armeabi-v7a,x86_64 ✓ |
| 16KB 页对齐 | `zipalign -c -P 16 4` ✓ | ✓ |
| 前端产物 | assets 单份（index.html + 3 个 js/css，无重复 bundle）✓；打包 CSS 实测含 `#6a6d74`/`#84878e`（对比度修正已进包） | 同左 ✓ |
| 安装冒烟 | [未实测] 无 adb 设备连接，装机冒烟待真机复核（步骤见 MOBILE-BASELINE） | 同左 |

> 发布门禁五项硬断言在本次出包中全部实跑通过（日志 `tmp/release-m6u.log`）。`docs/release/version.json` 已更新至 1000007（sha256 取 universal 包）；apkUrl 指向 `v1.0.0-beta.6` Release 资产，**上传 GitHub Release 附件后生效**。构建后已按铁律跑 `clean-target.ps1` 清 cargo 缓存（释放 3.15 GB）。

---

## 提交记录

- a3e95aa：M6U-A 第一节根因修复（.sheet 冲突 + Sheet 组件统一迁移 34 处）
- 74e4f6c：M6U-B 第二节一屏三页与逐页 UI 重做 + 无障碍 P1（20 files，+719/-281）
- f2d9927：M6U-C 第三节发布门禁硬断言 + 对比度提标 + README/LICENSE + M6 报告（首版）
- （本次）M6U-D 出包 1000007 双包 + 台账/报告出包实录更新
