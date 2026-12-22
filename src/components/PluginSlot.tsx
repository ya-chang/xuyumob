// 插件 UI 挂点宿主（Demo 定版 12 slot，注册表见 src/lib/theme.ts PLUGIN_SLOT_IDS）。
// 定版规格（06-定版Demo 插件扩展位表）：
// - 已安装且启用（且作用域覆盖当前朋友）才渲染真实入口；未装/停用不占位、不留空洞。
//   例外发现入口保留克制空态：chat.emoji、mine.entries（标题+空态行→插件中心）。
// - 上限：tabbar.slot / topbar.slot 各最多 1 个；chat.attach 最多 4 个，超出折叠「更多插件」。
// - 形状与内置项一致：底栏 Tab 形（图标+字，位于「我的」之前由 TabBar 排位）、
//   顶栏纯图标钮、附件面板网格格、消息/设置菜单行、我的页入口行。
// - mine.entries 点按进已安装插件详情（启用范围可切换）；底栏/顶栏点按打开插件页面容器。
// 安全界限：纯数据条目（文字/图标/白名单动作），无脚本、不联网、永不接触 API Key；
// 未签名/被篡改（verified=false）隔离：UI 条目不注入；条目渲染异常→自动停用回滚。
// 启用范围：后端暂无改 scope 的接口，用户切换保存在本机（localStorage 覆盖 manifest.scope），
// 立即影响各 slot 出现位置；提示词包的自动注入仍按 manifest.scope（后端），不在此伪造。
import { Component, useCallback, useEffect, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { Icon } from "./Icon";
import type { IconName } from "./Icon";
import { Sheet } from "./Sheet";
import { api, pluginApi, type FriendListItem, type InstalledPluginInfo, type PluginUiEntry } from "../lib/api";
import { displayName } from "../lib/display";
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

const SCOPE_KEY_PREFIX = "xuyu.plugin.scope.";
const TABBAR_KEY_PREFIX = "xuyu.plugin.tabbar.";

/** 定版上限：底栏/顶栏各 1，附件面板 4（超出折叠），其余不限。 */
export function pluginSlotLimit(id: PluginSlotId): number {
  if (id === "tabbar.slot" || id === "topbar.slot") return 1;
  if (id === "chat.attach") return 4;
  return Number.POSITIVE_INFINITY;
}

/** 本机启用范围覆盖（详情里切换）；无覆盖时用 manifest.scope，空 scope 视为全局。 */
export function effectivePluginScope(plugin: Pick<InstalledPluginInfo, "id" | "scope" | "manifest">): string {
  try {
    const override = localStorage.getItem(SCOPE_KEY_PREFIX + plugin.id);
    if (override) return override;
  } catch {
    // 存储不可用时按 manifest
  }
  return plugin.manifest?.scope || plugin.scope || "global";
}

/**
 * 作用域是否覆盖当前挂点：全局处处出现；按朋友只在该朋友的聊天/详情相关 slot 出现
 * （friendId 已知且匹配）。mine.entries 是管理快捷入口，恒显示（否则按朋友插件无处改回全局）。
 */
export function pluginScopeAllows(id: PluginSlotId, scope: string, friendId?: string): boolean {
  if (id === "mine.entries") return true;
  if (!scope || scope === "global") return true;
  if (scope.startsWith("friend:")) return !!friendId && scope === `friend:${friendId}`;
  return false;
}

/** 写入本机启用范围覆盖并广播刷新各挂点（插件中心详情与本详情共用同一口径）。 */
export function setPluginScopeOverride(pluginId: string, scope: string): void {
  try {
    localStorage.setItem(SCOPE_KEY_PREFIX + pluginId, scope);
  } catch {
    // 存储失败仅本次广播
  }
  broadcastPluginsChanged();
}

/** 底栏显示开关（插件详情「显示在底栏」，本机保存，默认开；关掉底栏恒为四项）。 */
function tabbarShown(pluginId: string): boolean {
  try {
    return localStorage.getItem(TABBAR_KEY_PREFIX + pluginId) !== "0";
  } catch {
    return true;
  }
}

interface SlotItem {
  key: string;
  plugin: InstalledPluginInfo;
  entry: PluginUiEntry;
}

/** 异常回滚边界——条目渲染出错即撤下该插件注入并自动停用（回滚原版）。 */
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

/** 白名单动作派发：open:<路由> 跳页；prompt:<文本> 由聊天页监听插入输入框。越界返回 false。 */
function runAction(action: string): boolean {
  if (action.startsWith("open:")) {
    const route = action.slice(5);
    if (OPEN_ROUTES.includes(route)) {
      navigate(route);
      return true;
    }
    return false;
  }
  if (action.startsWith("prompt:")) {
    const text = action.slice(7);
    if (text && text.length <= 40) {
      window.dispatchEvent(new CustomEvent("xuyu-prompt-insert", { detail: { text } }));
      return true;
    }
  }
  return false;
}

function broadcastPluginsChanged(): void {
  window.dispatchEvent(new CustomEvent("xuyu-plugins-changed"));
}

const KIND_LABEL: Record<string, string> = {
  theme: "主题包",
  prompt: "提示词包",
  emoji: "表情包",
};

/** 已安装插件详情（定版 sheet-plugindetail）：权限/扩展位/签名明示，启用范围可切换。 */
function PluginDetailSheet({
  plugin,
  friendId,
  onClose,
}: {
  plugin: InstalledPluginInfo;
  friendId?: string;
  onClose: () => void;
}): ReactElement {
  const [enabled, setEnabled] = useState(plugin.enabled);
  const [scope, setScope] = useState(() => effectivePluginScope(plugin));
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [showTabbar, setShowTabbar] = useState(() => tabbarShown(plugin.id));
  const [confirmUninstall, setConfirmUninstall] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const slots = [...new Set((plugin.manifest?.ui ?? []).map((e) => e.slot))];
  const perFriend = scope.startsWith("friend:");
  const scopeFriendId = perFriend ? scope.slice("friend:".length) : "";

  useEffect(() => {
    void api.friendList().then(setFriends).catch(() => undefined);
  }, []);

  const applyScope = (next: string) => {
    setScope(next);
    try {
      localStorage.setItem(SCOPE_KEY_PREFIX + plugin.id, next);
    } catch {
      // 存储失败仅本次生效
    }
    broadcastPluginsChanged();
    setNote(
      next === "global"
        ? "启用范围：全局，各入口立即出现"
        : next === "friend:"
          ? "启用范围：按朋友，请再选一位朋友"
          : "启用范围：按朋友，只在选定朋友处出现",
    );
  };

  return (
    <Sheet onClose={onClose} testId="plugin-detail" title={<>{plugin.name}</>}>
      <p className="sheet__hint">{plugin.description || "声明式插件包，权限在安装前明示，卸载不留数据。"}</p>
      <ul className="usage-list" data-testid="plugin-detail-kv">
        <li>版本：v{plugin.version}</li>
        <li>分类：{KIND_LABEL[plugin.kind] ?? plugin.kind}</li>
        <li>权限：{plugin.permissions?.length ? plugin.permissions.join("、") : "仅本地数据"}</li>
        <li>扩展位：{slots.length ? slots.join(" · ") : "无（仅插件中心内）"}</li>
        <li>入口出现条件：已安装且启用时</li>
        <li>网络访问：无 · 声明式包禁止联网</li>
        <li>数据边界：仅声明权限内 · 永不读 API Key</li>
        <li>来源与签名：{plugin.verified ? "市场审核 · sha256 校验" : "本地导入 · 未签名，隔离运行（入口不注入）"}</li>
      </ul>

      <div className="field" style={{ marginTop: 16 }}>
        <label>启用范围</label>
        <div className="segmented" role="group" aria-label="启用范围" data-testid="plugin-detail-scope">
          <button
            type="button"
            className={`segmented__item${!perFriend ? " segmented__item--active" : ""}`}
            aria-pressed={!perFriend}
            data-testid="plugin-scope-global"
            onClick={() => applyScope("global")}
          >
            全局
          </button>
          <button
            type="button"
            className={`segmented__item${perFriend ? " segmented__item--active" : ""}`}
            aria-pressed={perFriend}
            data-testid="plugin-scope-perf"
            onClick={() => applyScope(`friend:${scopeFriendId || friendId || ""}`)}
          >
            按朋友
          </button>
        </div>
        {perFriend ? (
          <div className="identity-switch" role="group" aria-label="选择朋友" data-testid="plugin-scope-friends">
            {friends.map((f) => (
              <button
                type="button"
                key={f.id}
                className={`identity-chip ${scopeFriendId === f.id ? "identity-chip--active" : ""}`}
                aria-pressed={scopeFriendId === f.id}
                data-testid={`plugin-scope-friend-${f.id}`}
                onClick={() => applyScope(`friend:${f.id}`)}
              >
                {displayName(f)}
              </button>
            ))}
            {friends.length === 0 ? <span className="sheet__hint">还没有朋友可选</span> : null}
          </div>
        ) : null}
        <p className="sheet__hint">启用范围保存在本机，立即影响各入口出现位置。</p>
      </div>

      {slots.includes("tabbar.slot") ? (
        <label className="switch-row" data-testid="plugin-detail-tabbar-row">
          <span>显示在底栏</span>
          <input
            type="checkbox"
            data-testid="plugin-detail-tabbar"
            checked={showTabbar}
            onChange={(e) => {
              const on = e.target.checked;
              setShowTabbar(on);
              try {
                localStorage.setItem(TABBAR_KEY_PREFIX + plugin.id, on ? "1" : "0");
              } catch {
                // 忽略
              }
              broadcastPluginsChanged();
            }}
          />
        </label>
      ) : null}

      <label className="switch-row" data-testid="plugin-detail-enabled-row">
        <span>{enabled ? "已启用" : "已停用"}</span>
        <input
          type="checkbox"
          data-testid="plugin-detail-enabled"
          checked={enabled}
          disabled={busy}
          onChange={(e) => {
            const on = e.target.checked;
            setBusy(true);
            void pluginApi
              .setEnabled(plugin.id, on)
              .then(() => {
                setEnabled(on);
                broadcastPluginsChanged();
                setNote(on ? `${plugin.name} 已启用` : `${plugin.name} 已停用，入口立即消失`);
              })
              .catch(() => setNote("切换没成功，再试一次"))
              .finally(() => setBusy(false));
          }}
        />
      </label>

      {note ? (
        <p className="sheet__hint" role="status" data-testid="plugin-detail-note">
          {note}
        </p>
      ) : null}

      <div className="form-actions">
        <button type="button" className="primary-button" disabled data-testid="plugin-detail-installed">
          已安装
        </button>
        {confirmUninstall ? (
          <button
            type="button"
            className="danger-button"
            disabled={busy}
            data-testid="plugin-detail-uninstall-confirm"
            onClick={() => {
              setBusy(true);
              void pluginApi
                .uninstall(plugin.id)
                .then(() => {
                  broadcastPluginsChanged();
                  onClose();
                })
                .catch(() => {
                  setBusy(false);
                  setNote("卸载没成功，再试一次");
                });
            }}
          >
            确认卸载
          </button>
        ) : (
          <button
            type="button"
            className="danger-button"
            data-testid="plugin-detail-uninstall"
            onClick={() => setConfirmUninstall(true)}
          >
            卸载
          </button>
        )}
      </div>
    </Sheet>
  );
}

/** 插件页面容器（定版 sheet-pluginpage）：底栏/顶栏入口点按打开，统一承载。 */
function PluginPageSheet({
  item,
  onClose,
  onDetail,
}: {
  item: SlotItem;
  onClose: () => void;
  onDetail: () => void;
}): ReactElement {
  const { plugin, entry } = item;
  const hasAction = entry.action.startsWith("open:") || entry.action.startsWith("prompt:");
  return (
    <Sheet onClose={onClose} testId="plugin-page" title={<>{plugin.name}</>}>
      <div className="state-card" style={{ margin: 0 }}>
        <p className="state-card__title">插件页面容器</p>
        <p className="state-card__hint">
          {plugin.description || "真实插件在此渲染自己的页面（声明式包，权限安装前明示）。"}
        </p>
        <p className="state-card__hint">入口：{entry.label} · v{plugin.version}</p>
      </div>
      <div className="leave-actions">
        {hasAction ? (
          <button
            type="button"
            className="primary-button"
            data-testid="plugin-page-action"
            onClick={() => {
              onClose();
              runAction(entry.action);
            }}
          >
            {entry.label}
          </button>
        ) : null}
        <button type="button" className="ghost-button" data-testid="plugin-page-detail" onClick={onDetail}>
          插件详情
        </button>
        <button
          type="button"
          className="ghost-button"
          data-testid="plugin-page-manage"
          onClick={() => {
            onClose();
            navigate("/plugins");
          }}
        >
          去插件中心管理
        </button>
      </div>
    </Sheet>
  );
}

export function PluginSlot({
  id,
  friendId,
  onAction,
}: {
  id: PluginSlotId;
  /** 当前朋友（聊天/详情相关 slot 传，作用域按朋友过滤）；全局 slot 不传。 */
  friendId?: string;
  /** 条目动作执行前回调（如聊天页先收面板）。 */
  onAction?: () => void;
}): ReactElement {
  const [items, setItems] = useState<SlotItem[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<InstalledPluginInfo | null>(null);
  const [page, setPage] = useState<SlotItem | null>(null);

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
            if (!pluginScopeAllows(id, effectivePluginScope(p), friendId)) continue;
            if (id === "tabbar.slot" && !tabbarShown(p.id)) continue;
            const ui = p.manifest?.ui ?? [];
            for (const e of ui) {
              if (e.slot === id && e.label) {
                out.push({ key: `${p.id}:${e.label}`, plugin: p, entry: e });
              }
            }
          }
          setItems(out);
          setLoaded(true);
        })
        .catch(() => {
          if (alive) {
            setItems([]);
            setLoaded(true);
          }
        });
    };
    reload();
    window.addEventListener("xuyu-plugins-changed", reload);
    return () => {
      alive = false;
      window.removeEventListener("xuyu-plugins-changed", reload);
    };
  }, [id, friendId]);

  /** 异常回滚：自动停用该插件（用户可在插件中心重新启用），并广播刷新撤下全部注入。 */
  const rollback = useCallback((pluginId: string) => {
    void Promise.resolve()
      .then(() => pluginApi.setEnabled(pluginId, false))
      .catch(() => undefined)
      .finally(broadcastPluginsChanged);
  }, []);

  const limit = pluginSlotLimit(id);
  const visible = expanded ? items : items.slice(0, limit);
  const folded = items.length - visible.length;

  const activate = (item: SlotItem) => {
    // 定版：我的页入口进插件详情；底栏/顶栏打开插件页面容器；其余执行白名单动作，
    // 无动作/越界动作落到页面容器，不出现点了没反应的入口。
    if (id === "mine.entries") {
      setDetail(item.plugin);
      return;
    }
    if (id === "tabbar.slot" || id === "topbar.slot") {
      setPage(item);
      return;
    }
    onAction?.();
    if (!runAction(item.entry.action)) setPage(item);
  };

  const sheets = (
    <>
      {page ? (
        <PluginPageSheet
          item={page}
          onClose={() => setPage(null)}
          onDetail={() => {
            setDetail(page.plugin);
            setPage(null);
          }}
        />
      ) : null}
      {detail ? (
        <PluginDetailSheet plugin={detail} friendId={friendId} onClose={() => setDetail(null)} />
      ) : null}
    </>
  );

  const entryButton = (item: SlotItem): ReactElement => {
    const { entry, plugin } = item;
    const icon = (entry.icon || "puzzle") as IconName;
    const common = {
      type: "button" as const,
      "data-testid": `plugin-slot-item-${item.key}`,
      "data-plugin-slot": id,
      onClick: () => activate(item),
    };
    switch (id) {
      case "tabbar.slot":
        // Tab 形：与内置四 Tab 完全一致（图标 23 + 标签），不加角标
        return (
          <button key={item.key} {...common} className="tab-item" aria-label={`${entry.label}（插件）`}>
            <Icon name={icon} size={23} />
            <span className="tab-item__label">{entry.label}</span>
          </button>
        );
      case "topbar.slot":
        // 顶栏纯图标钮（四主页顶栏右侧，最多 1 个）
        return (
          <button key={item.key} {...common} className="icon-button" aria-label={`${entry.label}（插件）`} title={entry.label}>
            <Icon name={icon} size={21} />
          </button>
        );
      case "chat.attach":
        // 附件面板网格格：与内置 7 项同形，无小字
        return (
          <button key={item.key} {...common} className="chat-attach-panel__item">
            <span className="chat-attach-panel__ic">
              <Icon name={icon} size={22} />
            </span>
            {entry.label}
          </button>
        );
      case "chat.emoji":
        return (
          <button key={item.key} {...common} className="chat-emoji-pack__item" aria-label={entry.label}>
            <Icon name={icon} size={28} />
            <span>{entry.label}</span>
          </button>
        );
      case "mine.entries":
        // 我的页入口行：插件名 + 描述 + 版本，点按进详情
        return (
          <button key={item.key} {...common} className="list-row plugin-slot__row"
            style={{ width: "100%" }}>
            <span style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
              {plugin.name}
              {plugin.description ? <small style={{ display: "block" }}>{plugin.description}</small> : null}
            </span>
            <span>v{plugin.version}</span>
            <span aria-hidden="true">›</span>
          </button>
        );
      default:
        // 菜单行形（message.actions / chat.settings / friend.detail / moments.compose /
        // settings.plugins / market.*）：图标块 + 标签，与内置菜单项一致
        return (
          <button key={item.key} {...common} className="ghost-button plugin-slot__item">
            <span className="chat-menu-item__ic">
              <Icon name={icon} size={20} />
            </span>
            <span>{entry.label}</span>
          </button>
        );
    }
  };

  // 我的页插件区：标题常驻（定版 group-h「插件入口」），无入口保留克制空态行
  if (id === "mine.entries") {
    return (
      <section data-plugin-slot={id} data-testid={`plugin-slot-${id}`}>
        <h3 className="section-title">插件入口</h3>
        {visible.map((item) => (
          <PluginEntryBoundary key={item.key} pluginId={item.plugin.id} onRollback={rollback}>
            {entryButton(item)}
          </PluginEntryBoundary>
        ))}
        {loaded && items.length === 0 ? (
          <button
            type="button"
            className="list-row plugin-slot__empty"
            style={{ width: "100%" }}
            data-testid="plugin-slot-empty-mine.entries"
            onClick={() => navigate("/plugins")}
          >
            <span style={{ flex: 1, textAlign: "left" }}>暂无插件入口，去插件中心看看</span>
            <span aria-hidden="true">›</span>
          </button>
        ) : null}
        {sheets}
      </section>
    );
  }

  // 表情包位：无插件保留克制空态（发现入口）
  if (id === "chat.emoji" && loaded && items.length === 0) {
    return (
      <>
        <button
          type="button"
          className="ghost-button plugin-slot__empty"
          style={{ gridColumn: "1 / -1" }}
          data-plugin-slot={id}
          data-testid="plugin-slot-empty-chat.emoji"
          onClick={() => {
            onAction?.();
            navigate("/plugins");
          }}
        >
          还没有表情包插件，去插件中心添加
        </button>
        {sheets}
      </>
    );
  }

  if (items.length === 0) {
    // 空槽不占位：hidden 空节点（仅供挂点核对），生产无视觉
    return (
      <>
        <div data-plugin-slot={id} hidden aria-hidden="true" />
        {sheets}
      </>
    );
  }

  // 其余 slot 返回片段：条目直接成为宿主容器子项（底栏 flex / 附件网格 / 菜单列），
  // 不套 wrapper 以免破坏宿主布局与菜单分隔线。
  return (
    <>
      {visible.map((item) => (
        <PluginEntryBoundary key={item.key} pluginId={item.plugin.id} onRollback={rollback}>
          {entryButton(item)}
        </PluginEntryBoundary>
      ))}
      {folded > 0 ? (
        <button
          type="button"
          className={id === "chat.attach" ? "chat-attach-panel__item" : "ghost-button"}
          data-testid={`plugin-slot-more-${id}`}
          aria-expanded={expanded}
          onClick={() => setExpanded(true)}
        >
          {id === "chat.attach" ? (
            <span className="chat-attach-panel__ic">
              <Icon name="puzzle" size={22} />
            </span>
          ) : null}
          更多插件（{folded}）
        </button>
      ) : null}
      {sheets}
    </>
  );
}
