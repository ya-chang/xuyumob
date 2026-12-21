// 插件 UI 挂点宿主（Demo 定版 12 slot，注册表见 src/lib/theme.ts PLUGIN_SLOT_IDS）。
// 宿主页面在对应位置渲染 <PluginSlot id="..." /> 即声明挂点：
// chat.attach / chat.emoji（聊天输入区）、message.actions（消息操作）、
// chat.settings（聊天设置）、friend.detail（朋友详情）、moments.compose（发动态）、
// mine.entries（我的页入口）、settings.plugins（设置·插件）、tabbar / topbar（栏位）、
// theme.market / promptpack.market（市场入口）。
// 无插件启用时渲染 hidden 空节点：不占视觉、无占位文案；插件运行时按
// data-plugin-slot 定位挂点并注入其声明式 UI（启用后才解除 hidden）。
import type { ReactElement } from "react";
import type { PluginSlotId } from "../lib/theme";

export function PluginSlot({ id }: { id: PluginSlotId }): ReactElement {
  return <div data-plugin-slot={id} hidden aria-hidden="true" />;
}
