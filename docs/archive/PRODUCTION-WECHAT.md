> **【存档】本文件为 2026-12-10 旧立项遗留，已被《絮语安卓移动端移植规范》与 S2/S3/S4 定版（2026-12-18 修正版）取代，仅作历史存档，不再作为任何开发依据。**

# 生产实现 — WeChat 稳（唯一主题）

> 日期：2026-12-10
> 来源：V3 原型三变体中用户选定「WeChat 稳」，指示「按微信的来进行生产，其他的主题先不要了」
> 状态：已集成进 `src/renderer/`，throwaway 原型面已按 prototype 技能 Phase 6 清理

## 用户诉求与落实

| 诉求 | 落实 |
|---|---|
| 布局太窄、不是手机布局 | 原型那个 480px 居中手机外框是"窄"的来源。**生产代码全屏铺满**：`.app { width:100%; height:100dvh }`，无 `max-width`、无外框；真机 WebView 100% 屏宽 |
| 按微信的来进行生产 | 导航栏（标题居中、左右对称 44px 操作区）、微信灰底 `#ededed`、绿色强调 `#07c160`、48px 圆角头像行、72px 行高、底部 4 Tab、列表→详情栈式导航 |
| 其他的主题先不要了 | 生产代码只有 WeChat 一套 token，**无主题切换按钮、无 QQ 轻快/Tieba 密变体**；V3.md 保留三变体决策记录供回溯 |

## 代码落点

| 文件 | 内容 |
|---|---|
| `src/renderer/src/icons.ts` | 从 `Downloads/图标包.zip`（Lucide v1.88.0, ISC）提取 21 个 SVG path：`message-circle` `users` `camera` `puzzle` `chevron-left` `plus` `search` `more-horizontal` `plug` `plug-zap` `store` `sparkles` `check` `bell` `settings` `user-round` `image` `smile` `send` `x` `info` |
| `src/renderer/src/Icon.tsx` | 内联 SVG 组件，`stroke=currentColor` 随主题色 |
| `src/renderer/src/data.ts` | 4 Tab 配置 + 产品形状假数据；插件行带 `toggle` 标记 |
| `src/renderer/src/store.ts` | Zustand：tab / 导航栈 `Detail[]` / 插件开关 / booted；`push` `pop` `setTab`（切 tab 清栈）`togglePlugin` |
| `src/renderer/src/App.tsx` | `Row`（头像+两行+右侧时间/角标/开关）、`DetailScreen`（chat/contact/plugin 三类正文 + 聊天输入栏）、`ListScreen`（含朋友圈占位）、根组件（栈渲染 + 返回键监听） |
| `src/renderer/src/style.css` | 微信风格全量样式；mobile-native 基线（100dvh / safe-area / 16px 输入 / 去点击高亮 / manipulation / overscroll-behavior）；栈入动画 `push-in` 260ms + reduced-motion |
| `src/renderer/index.html` | `viewport-fit=cover` + `interactive-widget=resizes-content` + theme-color |

## 交互实现（用户反馈的第二轮）

- **插件市场列表右侧开关**：`Row` 内 `row.toggle` 渲染 `.switch`（44×26，微信绿），点击 `togglePlugin(id)` 切 `aria-checked`，`stopPropagation` 防止误入详情。状态在 Zustand `toggles`，首版不持久化（V4 再接本地存储）。
- **列表→详情栈式导航**：点行 `push(Detail)`，详情绝对定位覆盖，`push-in` 从右滑入；左上返回按钮或 `Escape`/`Backspace` 触发 `pop()` 逐层退栈，栈空时不退应用（交 Tauri 壳）。切 Tab 清栈。
- **Android 返回键**：键盘事件监听仅作桌面调试与 WebView 兜底；真机硬件返回键行为待 V3 真机补验（见 V2.md 设备限制）。

## 验证

| 项 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run build:renderer` | exit 0（36 模块，index.html 0.59 kB / CSS 5.40 kB / JS 235.95 kB） |
| 生产产物静态服务 | HTTP 200 |
| 手机尺寸预览壳 | `out/renderer/preview.html`（390×844 iframe，**仅桌面预览用，不进生产 bundle 引用**） |

> 预览说明：生产页是真机全屏铺满。桌面查看时用 `preview.html` 把它框进 390×844 手机壳；该壳在 `out/`（构建产物目录，gitignore），下次 `npm run build` 会清掉，不影响生产。

## 清理

- `prototypes/v3-nav/`（15 个文件：index.html + 14 个 SVG）已按 prototype 技能 Phase 6 逐个明确路径删除，无递归 wipe。
- 图标资产已转入生产 `src/renderer/src/icons.ts`，无丢失。
