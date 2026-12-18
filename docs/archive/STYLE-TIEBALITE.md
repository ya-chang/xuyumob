> **【存档】本文件为 2026-12-10 旧立项遗留，已被《絮语安卓移动端移植规范》与 S2/S3/S4 定版（2026-12-18 修正版）取代，仅作历史存档，不再作为任何开发依据。**

# 主题切换 — WeChat → TiebaLite 风格

> 日期：2026-12-11
> 来源：用户「前端页面要不然就像 tiebalite 一样，主题配色也是。试一下」
> 状态：已改生产 `src/renderer/src/style.css` + `index.html`，typecheck/build 通过

## TiebaLite 视觉依据（查证）

- 仓库 `HuanCheng65/TiebaLite` 已停更且源码树仅剩 LICENSE/README，拿不到精确色值常量。
- 多来源描述一致：Material Design / MD2 风格、**浅灰蓝主色调**、**深灰蓝字体**（护眼、减轻视觉疲劳）、**卡片式布局**、多主题配色、约 6–8 MB 轻量。
- 由此确定配色：贴吧蓝主色 `#3f7cf0`（深 `#2f66d8`）、浅灰蓝底 `#eef1f7`、深灰蓝字 `#2e3b4e`、卡片白 `#fff`、圆角 12px + 轻阴影（MD2 elevation 近似）。

## 改动落点

| 项 | 原（WeChat） | 现（TiebaLite） |
|---|---|---|
| 页面底 | `#ededed` 灰 | `#eef1f7` 浅灰蓝 |
| 主色/强调 | `#07c160` 绿 | `#3f7cf0` 贴吧蓝 |
| 正文 | `#181818` 纯深灰 | `#2e3b4e` 深灰蓝 |
| 顶栏 | `#f7f7f7` 浅底 + 居中标题 | `#3f7cf0` 蓝底白字 + 左对齐标题（MD2 AppBar），带投影 |
| 列表 | 整块白底 + 分隔线 | 分离卡片 + 圆角 12 + 轻阴影，卡片间距 8px（MD2 卡片式） |
| 头像 | 5px 圆角 | 10px 圆角 |
| 开关 | 微信绿 | 贴吧蓝 |
| 底部 Tab | 浅底 + 绿选中 | 白底 + 蓝选中 |
| theme-color | `#f7f7f7` | `#3f7cf0` |

保留不变：全屏铺满（无外框）、4 Tab、列表→详情栈式导航与 push-in 动画、返回键退栈、插件开关、mobile-native 基线（100dvh / 安全区 / 16px 输入 / touch-action / overscroll-behavior / reduced-motion）。

## 验证

- `npm run typecheck` → exit 0
- `npm run build:renderer` → exit 0（36 模块；CSS 6.21 kB / JS 235.95 kB）
- 手机预览壳 `out/renderer/preview.html` → HTTP 200（390×844 iframe）
- 状态：**试做版**，待用户看过实物后决定是否保留或再调色值。
