# 絮语插件开发手册（接口冻结版）

> 立规矩（2026-12-24，用户拍板）：**插件适配项目，禁止为插件改项目。**
> 以后叫做的插件包只上市场、不进项目本体；开发插件包一律按本手册的现有接口做，
> 不得因为某个插件想要新变量、新挂点、新字段，就去改项目代码再构建一个版本。
> 本手册以 1.0.27 项目接口为准。接口不够用时：插件降级实现、砍掉该效果，或等
> 项目自身的大版本规划统一扩接口——不为单个插件开后门。

## 0. 铁律

1. **插件包 ≠ 项目代码。** 插件包是 `.xuyu-plugin`（zip），只上市场/Release 附件，
   不进仓库源码、不进 App 本体。项目只保留「消费能力」（校验、变量消费点、详情展示）。
2. **先查手册，再动手。** 想要的效果先在本手册白名单里找：变量、variants、挂点、
   动作。找不到 = 现接口不支持，插件自己降级，不许改项目补接口。
3. **例外只有三种**，且都要用户明确点头：① 项目接口本身有 bug（装不上/串数据/
   安全漏洞）；② 安全修复；③ 项目大版本统一规划的接口扩展。例外也要先报利弊。
4. **装不上先查包。** 整包拒装九成是包违反本手册（越权变量、签名不符、registry
   sha 不对），先按第 9 节清单自查，不要先怀疑项目、更不要先改项目。
5. **官方包不搞特殊。** 官方插件和第三方走同一套校验；唯一区别是官方签名钉扎
   （第 6 节），那是信任分级，不是功能特权。

## 1. 包格式总览

- 文件名：`<id>.xuyu-plugin`，本质 zip，仅 stored/deflate 压缩。
- 根目录必须有 `manifest.json`。重名条目、路径穿越（`..`、绝对路径、反斜杠、
  盘符）、文件/目录路径冲突，整包拒装。
- 上限：整包 ≤50MB；单文件 ≤10MB；条目 ≤512；解压总量 ≤200MB（防 zip 炸弹，
  高压缩比也拦）。实际做包请远小于上限：主题包 KB 级、气泡包百 KB 级。
- 三种 kind，只许这三种：`theme`（主题）/ `prompt`（提示词）/ `emoji`（表情）。
  无脚本、无网络权限、无任意 CSS/HTML/JS——声明式数据 only。

| kind | 允许携带的文件 | 消费方式 |
|---|---|---|
| theme | `manifest.json`、`variables.json`（必填）、图片 png/jpg/jpeg/webp | 变量注入 CSS 变量；variants 切图 |
| prompt | `manifest.json`、`.txt`/`.md` 文本 | 文本按 scope 注入（总量 ≤4MB） |
| emoji | `manifest.json`、图片 png/jpg/jpeg/webp/gif | 表情面板（≤512 张、总量 ≤32MB） |

带了表外文件（如 theme 包里塞 `.css`/`.js`/`.html`）整包拒装。

## 2. manifest.json 字段

```json
{
  "id": "liquid-glass",
  "name": "液态玻璃",
  "version": "1.2.2",
  "kind": "theme",
  "author": "絮语官方",
  "description": "一句话说清装上后的效果",
  "permissions": ["外观主题变量"],
  "scope": "",
  "ui": [],
  "variants": [],
  "signature": "<64 位小写 hex，见第 6 节>"
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| id | ✅ | 1–64 位 `[A-Za-z0-9_-]`，全市场唯一，发布后不改 |
| name | ✅ | 非空，≤80 字，无控制字符 |
| version | ✅ | semver 字符集 `[A-Za-z0-9.+-]`，≤32 位；更新比较按 semver（预发布 < 正式版） |
| kind | ✅ | `theme` / `prompt` / `emoji` |
| author | 建议 | ≤80 字；详情页作者行显示它（见第 7 节徽标口径） |
| description | 建议 | ≤500 字 |
| permissions | 建议 | 字符串数组，≤20 项、每项 ≤100 字；详情页先看权限再装，如实写 |
| scope | prompt 必填 | `global` 或 `friend:<friendId>`；theme/emoji 留空。用户可在详情改范围，覆盖 manifest |
| ui | 可选 | 声明式挂点条目，≤24 个，见第 5 节 |
| variants | 仅 theme | 多样式变体，≤32 个，见第 4 节 |
| signature | 强烈建议 | 内容完整性签名，见第 6 节；空 = 未签名（受限运行） |

未知字段会被忽略，但**不要靠未知字段传效果**——项目不会消费，等于没写。

## 3. 主题包 variables.json（白名单全表）

`variables.json` 是扁平对象：键 = CSS 变量名，值 = 字符串（≤400 字符）。
**键必须落在下面白名单内，越权一个变量整包拒装。**

### 3.1 前缀段（7 段，段内可自创后缀）

```
--color-*   --radius-*   --shadow-*   --font-*   --space-*   --glass-*   --bubble-*
```

注意：自创后缀只有项目 CSS 真正消费的才有效果；项目没消费的变量写了等于没写
（不会报错，也不会有效果）。已确认被消费的玻璃/气泡变量见 3.3。

### 3.2 精确名单（30 个，逐字照抄）

```
--glass        --bg-ambient   --bg           --surface      --surface-2
--surface-3    --ink          --ink-2        --ink-3        --text
--text-2       --text-3       --text-4       --accent       --accent-soft
--accent-ink   --accent-2     --accent-2-soft --on-accent   --line
--line-2       --danger       --danger-soft  --warn         --warning
--warning-soft --ok           --ok-soft      --badge-bg     --mask
```

布局/动效/字号类 token（如 `--tab-h`、`--dur-*`）**不开放**，不要写。
变量名只许小写字母、数字、`-`。

### 3.3 项目已消费的玻璃/气泡变量（做主题优先用这些）

玻璃（液态玻璃包实测口径）：`--glass`、`--glass-blur`、`--glass-saturate`、
`--glass-border`、`--glass-edge`、`--glass-rim`、`--glass-sheen`、`--glass-topbar`、
`--glass-composer`、`--glass-input`、`--glass-input-border`、`--glass-search`、
`--glass-search-border`、`--glass-search-h`、`--glass-sheet`、`--glass-cover`、
`--glass-plus`、`--glass-shadow`、`--glass-bar-shadow`、`--glass-card-shadow`、
`--glass-float-x`、`--glass-float-gap`、`--glass-float-bottom`、`--glass-float-radius`、
`--glass-float-radius-bottom`、`--glass-bar-pad-x`、`--glass-tab-h`、`--glass-top-h`、
`--glass-empty-action-h`、`--glass-empty-action-min-w`（空态操作按钮尺寸）、
`--bg-ambient`（环境渐变，≤400 字符，多光斑渐变约 340 字符装得下）。

气泡：`--bubble-self`、`--bubble-other`、`--bubble-self-text`、`--bubble-other-text`、
`--bubble-radius`、`--bubble-radius-me`、`--bubble-corner`、`--bubble-corner-me`、
`--bubble-blur`。

**保留名**：`--bubble-bg-image` 是引擎 variants 注入专用，variables.json 里写它
整包拒装。气泡背景图只走 variants（第 4 节）。

### 3.4 值的安全规则（违反整包拒装）

值里禁止：`url(`、`image-set(`、`cross-fade(`、`element(`、`image(`、`@import`、
`expression`、`javascript:`，以及字符 `; < > { } \ @ \` " '` 和 `/*`、控制字符。
即：不能外链图片/字体、不能拼规则、不能逃逸。渐变（`linear-gradient(...)` 等）
合法。颜色/尺寸/阴影/模糊量正常写。

### 3.5 视觉口径（官方包与推荐第三方遵守）

- 克制灰白底、单蓝灰 `#476b9c`；禁彩色光晕/霓虹玻璃；玻璃靠 blur+saturate+
  半透明白+亮边高光+环境光斑，不靠饱和色。
- SVG 位移折射变量包做不到，不要承诺；口径是 blur+saturate+sheen+rim。
- 文字对比度自查：深底配浅字、浅底配深字，正文尽量 ≥4.5:1。
- 停用/卸载必须零残留：这是项目对账保证的，插件不要试图常驻任何东西。

## 4. variants（一个包多套样式，如洒金气泡）

仅 theme 包。manifest 里声明，详情页出切换 chips，用户选择会被记住；
未选时取第一个；选中的变体图由引擎读为 data URI 注入 `--bubble-bg-image`，
`textColor` 同时注入 `--bubble-self-text` 与 `--bubble-other-text`。

```json
"variants": [
  {"id": "brown", "name": "棕金", "asset": "assets/brown.webp", "textColor": "#fff7e6"}
]
```

规则：

- ≤32 个；id 唯一且合规（同插件 id 规则）；name 非空 ≤40 字。
- asset 是包内相对路径（拒 `..`/盘符/反斜杠/空段/`./`），文件必须真在包里。
- 只许 webp/png/jpg/jpeg；扩展名必须与文件魔数一致（改名冒充拒装）；单图 ≤512KB。
  推荐 480×640 WebP，单图压到 13–28KB 量级。
- textColor 只认 `#hex`（3/4/6/8 位），可省略。
- **当前是整包单选**（我的/对方同一款、同一字色）。想要双选/分侧字色 = 现接口
  不支持，降级为单选，不许为它改项目（等大版本统一规划）。

## 5. 声明式 UI 挂点（ui 字段）

纯数据条目，无脚本。`slot` 只许定版 12 个挂点：

```
chat.attach  chat.emoji  message.actions  chat.settings  friend.detail
moments.compose  mine.entries  settings.plugins  tabbar.slot  topbar.slot
market.theme-packs  market.prompt-packs
```

- `label`：1–20 字纯文本（禁 `<>&"\``）；`icon`：≤24 位 `[a-z0-9-]`，取下表官方图标名；
  表外名字不报错，兜底渲染 `message-circle`（不空块，但别依赖兜底当设计）。

官方图标名（63 个，含 5 个旧别名；本体未用到的名字同样保证可用，不会随版本删名，
删名视为破坏契约）：

```
aperture arrow-left arrow-up bell camera check chevron-down chevron-left
chevron-right circle-alert circle-plus copy crop database download eye eye-off
file folder-open globe hard-drive heart history image image-plus info key-round
lock map-pin message-circle message-square mic monitor moon more-horizontal
palette pencil pin plus plus-circle puzzle rotate-ccw save search send server
settings shield smile sparkles square trash trash-2 triangle-alert user users
volume volume-2 warning wifi-off x zoom-in alert
```

别名：`alert`/`warning`→triangle-alert 图形，`plus-circle`→circle-plus，
`volume`→volume-2，`pin`→map-pin。新包优先用正名，别名只为兼容旧包保留。
- `action` 只许两种动词：`open:<route>`（route 白名单：`/moments` `/me`
  `/settings` `/plugins` `/backup` `/about` `/market`）；`prompt:<文本>`
  （1–40 字纯文本，仅 `chat.*` 挂点，插入输入框）。
- 受限模式（第 6 节）：非 official 包高风险挂点（tabbar/topbar/message.actions/
  settings.plugins/market.*）不注入；unverified 全部挂点不注入。
  **做包时按「挂点可能不出现」设计**，核心功能不要只靠挂点。

## 6. 签名与信任分级

### 6.1 内容签名 signature（每个包都应有）

`signature = SHA-256(除 manifest.json 外全部条目，按名字排序，
逐条拼接「名字 + 0x00 + 内容 + 0x00」)`，小写 hex 64 位。
签名非空却验不过 = 整包拒装（防篡改）。改任何文件必须重算签名。

```python
import hashlib, zipfile, json
def sign(entries):  # entries: {name: bytes}，不含 manifest.json
    h = hashlib.sha256()
    for name in sorted(entries):
        h.update(name.encode()); h.update(b"\0")
        h.update(entries[name]); h.update(b"\0")
    return h.hexdigest()
```

### 6.2 三级信任（后端唯一口径，自声明不算数）

| 等级 | 条件 | 受限 |
|---|---|---|
| official | 签名有效 + 官方摘要命中 App 内置钉扎表 | 不受限，可自动/批量更新 |
| verified | 签名有效，非官方 | 禁高风险挂点、禁自动更新（手动逐包可装） |
| unverified | 未签名/签名无效/落盘被篡改 | 全部挂点不注入、禁自动更新 |

- `author` 写「絮语官方」**不提升等级**；市场徽标还要下载源在
  `github.com/ya-chang/` 或 `xuyu.lxi.be`。不要冒充官方。
- 官方钉扎表在项目代码里（`OFFICIAL_SIGNATURE_PINS`），摘要覆盖全部 manifest
  字段（含 ui、variants）+ 内容签名。**新官方包/官方包改版要进钉扎表，
  本质需要项目发版**——这是第 0 节例外③的规划事项：攒批随项目版本走，
  不为单个插件临时构建。在钉扎进版之前，官方包以 verified 运行，功能不受影响
  （仅自动更新与高风险挂点受限），做包时按此预期。
- 改官方包内容/manifest：重算 signature → 更新钉扎摘要 → 同步 registry
  size/sha256 → 重传 Release 附件，四处缺一市场必拒或降级。
- 消费侧查签名（1.0.27）：带签名包在主题变量被读取时按落盘内容验签，
  variables/变体图被改或落盘 manifest 与登记不一致 → 变量拒绝加载并明示，
  须重装修复；未签名包（用户手动装）变量照常、按受限运行。
- 重装/更新保启停态（1.0.27）：停用中的包重装修复后仍停用，不顺带启用；
  新装默认启用。变体 chips 停用时可预选，启用后生效。
- 多主题包冲突（1.0.27）：同名变量以后启用的包为准，插件中心明示冲突项
  与赢家；叠加顺序随备份保存，恢复后不翻转。外观页手调优先于主题包。
  备份恢复到无插件环境时，无对应已装包的主题变量会被清除（不留幽灵主题），
  手调样式保留。

## 7. 上市场：plugins-registry.json 条目

市场清单是仓库根 `plugins-registry.json`（JSON 数组，≤500 条，id 不许重复），
App 按三源降级拉取（https only）。每条：

```json
{
  "id": "liquid-glass", "name": "液态玻璃", "version": "1.2.2", "kind": "theme",
  "author": "絮语官方", "description": "装上后的效果一句话",
  "permissions": ["外观主题变量"], "size": 1367,
  "downloadUrl": "https://github.com/ya-chang/xuyumob/releases/download/v1.0.27/liquid-glass.xuyu-plugin",
  "previewUrl": "https://github.com/ya-chang/xuyumob/releases/download/v1.0.27/liquid-glass-preview.png",
  "sha256": "<包文件 SHA-256，64 位 hex>"
}
```

- 必填：id/name（≤80 字）/version/kind/downloadUrl（https、带主机、无 userinfo、
  无片段、≤2048）/sha256。kind 只许 theme/prompt/emoji。
- 可选：author（≤80，详情作者行+列表行显示，**必填心态填**）、description（≤500）、
  permissions（≤20 项）、size（非负整数、≤50MB，如实填字节数）、
  previewUrl（https，详情顶部大预览图，**装上后的界面模样**，不是宣传图；
  建议 780×700 左右）、icon（≤8 字）、scope（global 或 friend:<id>）。
- **条目与包内 manifest 必须一致**：id/kind/version 对不上拒装；sha256/size 与
  实际附件对不上拒装。发版顺序：先传 Release 附件 → 再改 registry 指向它，
  不要让 registry 先指向不存在的附件（市场下载 404/sha 拒）。
- 预览图和作者名是详情页标配，没有预览图就先做一张装上后的截图再上架，
  不要留空（两官方包预览图均已补齐，780×700）。

## 8. 提示词包与表情包要点

- prompt：scope 必填（global / friend:<id>，隔离原则：默认想清楚再给 global）；
  文本 `.txt`/`.md`，文件名作标题，嵌套目录可读（深度 ≤3），总量 ≤4MB；
  注入耗 Token，写包时克制长度，description 明示。
- emoji：图片 png/jpg/jpeg/webp/gif，≤512 张、总量 ≤32MB、单张 ≤10MB；
  文件名即表情名，起短名。

## 9. 打包与自测清单（交付前逐项过）

1. demo 先行：先做 demo 空间给用户确认效果，再 1:1 做包；demo 只含本轮内容。
2. manifest 字段逐项对第 2 节；id/version 与 registry 条目一致。
3. variables.json 每个键对白名单（3.1/3.2），值对 3.4；没写保留名。
4. variants 图片真在包里、魔数对、≤512KB；textColor 对比度自查。
5. 重算 signature 写回 manifest；算包文件 sha256 + size 写 registry。
6. 真包校验：用项目引擎 `validate_package`/`inspect_package` 跑一遍真包
   （不是只看 JSON），确认 trust 等级符合预期。
7. 装测模拟：装 → 启用 → 切变体 → 更新 → 停用（零残留）→ 再启用 → 卸载，
   截图同尺寸（390×844）对比 demo。
8. Release 附件与 registry 同步：附件先传、sha 对齐、previewUrl 可达。
9. 全程没改项目代码。若发现必须改项目：停，按第 0 节例外报利弊等用户点头。

## 10. 常见拒装原因速查

| 现象 | 多半是 |
|---|---|
| 主题包含越权变量 | 键不在白名单（查 3.1/3.2，含拼写） |
| 主题变量的值不安全 | 值含 url(/外链/禁用字符/超 400 字符 |
| 签名校验失败 | 改了文件没重算 signature |
| 市场下载后拒装 | registry sha256/size 与附件不一致，或条目 id/kind/version 与包内不一致 |
| 变体图片不合规 | asset 不在包里/魔数不符/超 512KB/路径写法非法 |
| 装上没反应 | 旧版应用 bug 已修（1.0.23 起安装自动应用+对账自愈）；先确认 App 版本，再查包 |
| 没官方徽标/不能一键更新 | 未签名或未钉扎（第 6 节），不是包坏了 |
