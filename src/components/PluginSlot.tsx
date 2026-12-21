// 插件 UI 挂点宿主（Demo 定版 12 slot，注册表见 src/lib/theme.ts PLUGIN_SLOT_IDS）。
// 宿主页面在对应位置渲染 <PluginSlot id="..." /> 即声明挂点：
// chat.attach / chat.emoji（聊天输入区）、message.actions（消息操作）、
// chat.settings（聊天设置）、friend.detail（朋友详情）、moments.compose（发动态）、
// mine.entries（我的页入口）、settings.plugins（设置·插件）、
// tabbar.slot / topbar.slot（栏位）、market.theme-packs / market.prompt-packs（市场入口）。
//
// M9⑫ 注入消费者：启用且签名有效（verified）的插件，其声明式 UI 条目（manifest.ui）
// 按挂点注入渲染，安全界限：
// - 纯数据条目（文字 / 图标 / 白名单动作），无脚本执行、不联网、
//   永不接触 API Key 与未授权聊天数据；
// - 未签名 / 被篡改的包（verified=false）隔离运行：UI 条目不注入，宿主保持原版；
// - 条目渲染异常 → 自动停用该插件并回滚（撤下注入，恢复原版）。
// 无条目时渲染 hidden 空节点：不占视觉、无占位文案。
import { Component, useEffect, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { Icon } from "./Icon";
import type { IconName } from "./Icon";
import { pluginApi, type PluginUiEntry } from "../lib/api";
import { navigate } from "../lib/router";
import type { PluginSlotId } from "../lib/theme";

/** open: 动作的路由白名单（与后端 plugin.rs PLUGIN_UI_ROUTES 同口径）。 */
const OPEN_ROUTES = [
  "/moments",
  "/me",
  "/settings",
  "/plugins",
  "/backup",
  "/about",
  "/tokenspec",
  "/market",
];

interface SlotItem {
  key: string;
  pluginId: string;
  entry: PluginUiEntry;
}

/** M9⑫：异常回滚边界——条目渲染出错即撤下该插件注入并自动停用（回滚原版）。 */
class PluginEntryBoundary extends Component<
  { pluginId: string; onRollback: (pluginId: string) => void; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(): void {
    this.props.onRollback(this.props.pluginId);
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

/** 白名单动作派发：open:<路由> 跳页；prompt:<文本> 由聊天页监听插入输入框。越界一律忽略。 */
function runAction(action: string): void {
  if (action.startsWith("open:")) {
    const route = action.slice(5);
    if (OPEN_ROUTES.includes(route)) navigate(route);
    return;
  }
  if (action.startsWith("prompt:")) {
    const text = action.slice(7);
    if (text && text.length <= 40) {
      window.dispatchEvent(new CustomEvent("xuyu-prompt-insert", { detail: { text } }));
    }
  }
}

export function PluginSlot({ id }: { id: PluginSlotId }): ReactElement {
  const [items, setItems] = useState<SlotItem[]>([]);

  useEffect(() => {
    let alive = true;
    const reload = () => {
      void Promise.resolve()
        .then(() => pluginApi.list())
        .then((list) => {
          if (!alive) return;
          const out: SlotItem[] = [];
          for (const p of list) {
            // 隔离运行：未签名 / 被篡改的包不注入 UI 扩展位（资产类功能不受影响）
            if (!p.enabled || !p.verified) continue;
            const ui = p.manifest?.ui ?? [];
            for (const e of ui) {
              if (e.slot === id && e.label) {
                out.push({ key: `${p.id}:${e.label}`, pluginId: p.id, entry: e });
              }
            }
          }
          setItems(out);
        })
        .catch(() => {
          if (alive) setItems([]);
        });
    };
    const onChange = () => reload();
    reload();
    window.addEventListener("xuyu-plugins-changed", onChange);
    return () => {
      alive = false;
      window.removeEventListener("xuyu-plugins-changed", onChange);
    };
  }, [id]);

  /** 异常回滚：自动停用该插件（用户可在插件中心重新启用），并广播刷新撤下全部注入。 */
  const rollback = (pluginId: string) => {
    void Promise.resolve()
      .then(() => pluginApi.setEnabled(pluginId, false))
      .catch(() => undefined)
      .finally(() => window.dispatchEvent(new CustomEvent("xuyu-plugins-changed")));
  };

  if (items.length === 0) {
    return <div data-plugin-slot={id} hidden aria-hidden="true" />;
  }
  return (
    <div className="plugin-slot" data-plugin-slot={id} data-testid={`plugin-slot-${id}`}>
      {items.map((it) => (
        <PluginEntryBoundary key={it.key} pluginId={it.pluginId} onRollback={rollback}>
          <button
            type="button"
            className="ghost-button ghost-button--sm plugin-slot__item"
            data-testid={`plugin-slot-item-${it.key}`}
            onClick={() => runAction(it.entry.action)}
          >
            {it.entry.icon ? <Icon name={it.entry.icon as IconName} size={16} /> : null}
            <span>{it.entry.label}</span>
          </button>
        </PluginEntryBoundary>
      ))}
    </div>
  );
}
