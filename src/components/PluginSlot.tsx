// 插件 UI 挂点宿主（Demo 定版 12 slot，注册表见 src/lib/theme.ts PLUGIN_SLOT_IDS）。
// 定版规格（06-定版Demo 插件扩展位表）：
// - 已安装且启用（且作用域覆盖当前朋友）才渲染真实入口；未装/停用不占位、不留空洞。
//   mine.entries 无入口整区不渲染（宫格已有插件中心，不再重复空态）；
//   例外发现入口保留克制空态：chat.emoji。
// - 上限：tabbar.slot / topbar.slot 各最多 1 个；chat.attach 最多 4 个，超出折叠「更多插件」。
// - 形状与内置项一致：底栏 Tab 形（图标+字，位于「我的」之前由 TabBar 排位）、
//   顶栏纯图标钮、附件面板网格格、消息/设置菜单行、我的页入口行。
// - mine.entries 点按进已安装插件详情（启用范围可切换）；底栏/顶栏点按打开插件页面容器。
// 安全界限：纯数据条目（文字/图标/白名单动作），无脚本、不联网、永不接触 API Key；
// 插件治理受限模式：official 全部挂点；verified（签名有效非官方）禁高风险挂点
// （底栏/顶栏/消息菜单/设置/市场）；unverified（未签名/被篡改）全部不注入。
// 条目渲染异常→自动停用回滚。
// 启用范围：用户切换存 settings 表（key plugin.scope.<id>，随备份），覆盖 manifest.scope，
// 立即影响各 slot 出现位置并广播刷新；旧 localStorage 覆盖首次读取时迁移进 settings。
// 提示词包的自动注入仍按包内范围，不在此伪造。
import { HoldConfirmButton } from "./HoldConfirm";
import { SegmentedThumb } from "./SegmentedThumb";
import { Component, useCallback, useEffect, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { Icon } from "./Icon";
import type { IconName } from "./Icon";
import { Sheet } from "./Sheet";
import { api, pluginApi, type FriendListItem, type InstalledPluginInfo, type PluginUiEntry } from "../lib/api";
import { STORAGE_KEYS } from "../lib/storage-keys";
import { displayName } from "../lib/display";
import { pluginTrust, slotAllowed, trustDetailText, TRUST_BADGE } from "../lib/plugin-trust";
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
  "/market",
];

const SCOPE_KEY_PREFIX = STORAGE_KEYS.pluginScopePrefix;
const TABBAR_KEY_PREFIX = STORAGE_KEYS.pluginTabbarPrefix;
/** settings 表口径（随备份）：启用范围 / 底栏显示的唯一数据源。 */
export const pluginScopeSettingKey = (pluginId: string): string => `plugin.scope.${pluginId}`;
export const pluginTabbarSettingKey = (pluginId: string): string => `plugin.tabbar.${pluginId}`;
/** settings 读回的内存缓存：同步渲染（effectivePluginScope/tabbarShown）读缓存，
 *  loadPluginPrefs 异步回填；写入先更缓存+广播，再落 settings。 */
const scopeCache = new Map<string, string>();
const tabbarCache = new Map<string, boolean>();

function legacyLocal(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function mirrorLocal(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* 镜像失败不影响 settings 口径 */ }
}

/** 从 settings 回填全部插件的启用范围/底栏显示（旧 localStorage 值顺带迁移落库）。
 *  所有挂点 consumer 与插件中心详情共用此口径；settingGet 不可用时回退旧镜像。 */
export async function loadPluginPrefs(plugins: Array<Pick<InstalledPluginInfo, "id">>): Promise<void> {
  await Promise.all(plugins.map(async (plugin) => {
    const legacyScope = legacyLocal(SCOPE_KEY_PREFIX + plugin.id);
    const legacyTab = legacyLocal(TABBAR_KEY_PREFIX + plugin.id);
    try {
      const [scope, tab] = await Promise.all([
        api.settingGet?.(pluginScopeSettingKey(plugin.id)) ?? Promise.resolve(null),
        api.settingGet?.(pluginTabbarSettingKey(plugin.id)) ?? Promise.resolve(null),
      ]);
      if (scope) { scopeCache.set(plugin.id, scope); mirrorLocal(SCOPE_KEY_PREFIX + plugin.id, scope); }
      else if (legacyScope) {
        scopeCache.set(plugin.id, legacyScope);
        void api.settingSet?.(pluginScopeSettingKey(plugin.id), legacyScope).catch(() => undefined);
      } else scopeCache.delete(plugin.id); // settings 无覆盖 → 回落 manifest，不留旧缓存
      if (tab != null && tab !== "") { tabbarCache.set(plugin.id, tab !== "0"); mirrorLocal(TABBAR_KEY_PREFIX + plugin.id, tab); }
      else if (legacyTab != null) {
        tabbarCache.set(plugin.id, legacyTab !== "0");
        void api.settingSet?.(pluginTabbarSettingKey(plugin.id), legacyTab).catch(() => undefined);
      } else tabbarCache.delete(plugin.id);
    } catch {
      if (legacyScope) scopeCache.set(plugin.id, legacyScope);
      if (legacyTab != null) tabbarCache.set(plugin.id, legacyTab !== "0");
    }
  }));
}

/** 定版上限：底栏/顶栏各 1，附件面板 4（超出折叠），其余不限。 */
export function pluginSlotLimit(id: PluginSlotId): number {
  if (id === "tabbar.slot" || id === "topbar.slot") return 1;
  if (id === "chat.attach") return 4;
  return Number.POSITIVE_INFINITY;
}

/** 本机启用范围覆盖（详情里切换）；无覆盖时用 manifest.scope，空 scope 视为全局。 */
export function effectivePluginScope(plugin: Pick<InstalledPluginInfo, "id" | "scope" | "manifest">): string {
  const cached = scopeCache.get(plugin.id);
  if (cached) return cached;
  const legacy = legacyLocal(SCOPE_KEY_PREFIX + plugin.id);
  if (legacy) return legacy;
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

/** 写入启用范围（settings 表 plugin.scope.<id>）并广播刷新各挂点；
 *  插件中心详情与本详情共用同一口径。落库失败时缓存仍生效并在下次读取时以 settings 为准。 */
export function setPluginScopeOverride(pluginId: string, scope: string): void {
  scopeCache.set(pluginId, scope);
  mirrorLocal(SCOPE_KEY_PREFIX + pluginId, scope);
  broadcastPluginsChanged();
  void api.settingSet?.(pluginScopeSettingKey(pluginId), scope).catch(() => undefined);
}

/** 写入底栏显示开关（settings 表 plugin.tabbar.<id>）并广播。 */
export function setPluginTabbarShown(pluginId: string, on: boolean): void {
  tabbarCache.set(pluginId, on);
  mirrorLocal(TABBAR_KEY_PREFIX + pluginId, on ? "1" : "0");
  broadcastPluginsChanged();
  void api.settingSet?.(pluginTabbarSettingKey(pluginId), on ? "1" : "0").catch(() => undefined);
}

/** 底栏显示开关（插件详情「显示在底栏」，本机保存，默认开；关掉底栏恒为四项）。 */
function tabbarShown(pluginId: string): boolean {
  const cached = tabbarCache.get(pluginId);
  if (cached != null) return cached;
  return legacyLocal(TABBAR_KEY_PREFIX + pluginId) !== "0";
}

interface SlotItem {
  /** testid 用稳定标识（插件id:标签） */
  key: string;
  /** React key：同插件同标签多条目时仍唯一 */
  uid: string;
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
  // 变更广播使在途共享加载失效：广播后发起的 reload 必须重新取数，
  // 不能搭上变更前那次请求的旧结果。
  sharedLoad = null;
  window.dispatchEvent(new CustomEvent("xuyu-plugins-changed"));
}

/**
 * 共享在途加载：同一页多个挂点（聊天页 4 个、底栏+顶栏+我的页入口…）
 * 同时挂载/收到广播时，只发一次 plugin_list + 一轮偏好回填，
 * 旧实现每挂点各发一遍（list + 每插件 2 次 settingGet）。
 * 只合并在途请求、不做结果缓存：请求落定后下一次挂载仍重新取数。
 */
let sharedLoad: Promise<InstalledPluginInfo[]> | null = null;
function loadPluginsShared(): Promise<InstalledPluginInfo[]> {
  if (!sharedLoad) {
    const p = (async () => {
      const list = await pluginApi.list();
      await loadPluginPrefs(list);
      return list;
    })();
    sharedLoad = p;
    void p.catch(() => undefined).finally(() => {
      if (sharedLoad === p) sharedLoad = null;
    });
  }
  return sharedLoad;
}
// 插件中心等外部派发的变更事件同样使在途加载失效（本监听注册于模块加载期，
// 先于各挂点 mount 时注册的 reload 监听执行，reload 不会搭上旧请求）。
if (typeof window !== "undefined") {
  window.addEventListener("xuyu-plugins-changed", () => {
    sharedLoad = null;
  });
}

/** 显示扩展位标注（定版插件中心开关）：开=空槽虚线占位+slot 名（核对用）；
 *  关=生产样子（空槽不占位）。默认关，本机保存，广播即时联动各挂点。 */
export const SLOT_MARKS_KEY = "xuyu.plugins.slotMarks";
export function slotMarksOn(): boolean {
  try { return localStorage.getItem(SLOT_MARKS_KEY) === "1"; } catch { return false; }
}
export function setSlotMarks(on: boolean): void {
  try { localStorage.setItem(SLOT_MARKS_KEY, on ? "1" : "0"); } catch { /* 忽略 */ }
  window.dispatchEvent(new CustomEvent("xuyu-slot-marks-changed"));
}

const SLOT_LABEL: Record<string, string> = {
  "chat.attach": "聊天附件面板", "chat.emoji": "表情面板", "message.actions": "消息菜单",
  "chat.settings": "聊天设置", "friend.detail": "朋友详情", "moments.compose": "发动态",
  "mine.entries": "我的页入口", "settings.plugins": "设置页", "tabbar.slot": "底栏",
  "topbar.slot": "顶栏", "market.theme-packs": "主题市场", "market.prompt-packs": "提示词市场",
};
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
    void loadPluginPrefs([plugin]).then(() => {
      setScope(effectivePluginScope(plugin));
      setShowTabbar(tabbarShown(plugin.id));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 详情挂载时按 plugin.id 回填一次，plugin 对象引用变化不重读
  }, [plugin.id]);

  const applyScope = (next: string) => {
    setScope(next);
    // 未选朋友时不落 friend:（空）——那会让入口在所有朋友处消失且关抽屉不回滚；
    // 与插件中心详情同口径，选了朋友再落。
    if (next !== "friend:") setPluginScopeOverride(plugin.id, next);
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
        <li>出现位置：{slots.length ? slots.map((x) => SLOT_LABEL[x] ?? "其他入口").join(" · ") : "无（仅插件中心内）"}</li>
        <li>入口出现条件：已安装且启用时{plugin.blockedSlots?.length ? `（受限模式拦截：${plugin.blockedSlots.map((x) => SLOT_LABEL[x] ?? "其他入口").join("、")}）` : ""}</li>
        <li>网络访问：无 · 声明式包禁止联网</li>
        <li>数据边界：仅声明权限内 · 永不读 API Key</li>
        <li data-testid="plugin-detail-trust">
          来源与签名：<span className={`plugin-trust-badge plugin-trust-badge--${pluginTrust(plugin)}`}>{TRUST_BADGE[pluginTrust(plugin)]}</span>{" "}
          {trustDetailText(pluginTrust(plugin))}
        </li>
      </ul>

      <div className="field" style={{ marginTop: 16 }}>
        <label>启用范围</label>
        <div className="segmented" role="group" aria-label="启用范围" data-testid="plugin-detail-scope">
<SegmentedThumb />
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
        <p className="sheet__hint">启用范围随数据一起保存，立即影响各入口出现位置。</p>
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
              setPluginTabbarShown(plugin.id, on);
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
          <HoldConfirmButton className="danger-button pressable hold-confirm" disabled={busy} testId="plugin-detail-uninstall-confirm" onConfirm={() => {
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
            }}>
            确认卸载
          </HoldConfirmButton>
        ) : (
          <button
            type="button"
            className="danger-button"
            disabled={busy}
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

/** 插件页面容器：底栏/顶栏入口点按打开，标题/关闭/内容区统一承载。 */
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
      <div className="plugin-page__head">
        <span className="plugin-page__meta">插件页面容器 · v{plugin.version}</span>
        <button type="button" className="ghost-button ghost-button--sm" data-testid="plugin-page-close" onClick={onClose}>
          关闭
        </button>
      </div>
      <div className="plugin-page__body" data-testid="plugin-page-body">
        <p className="plugin-page__desc">{plugin.description || "这个插件没有填写介绍。"}</p>
        <ul className="usage-list">
          <li>入口：{entry.label}</li>
          <li>分类：{KIND_LABEL[plugin.kind] ?? plugin.kind}</li>
          <li>权限：{plugin.permissions?.length ? plugin.permissions.join("、") : "仅本地数据"}</li>
          <li>来源与签名：<span className={`plugin-trust-badge plugin-trust-badge--${pluginTrust(plugin)}`}>{TRUST_BADGE[pluginTrust(plugin)]}</span> {trustDetailText(pluginTrust(plugin))}</li>
        </ul>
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
  const [marks, setMarks] = useState<boolean>(slotMarksOn);
  useEffect(() => {
    const onMarks = () => setMarks(slotMarksOn());
    window.addEventListener("xuyu-slot-marks-changed", onMarks);
    return () => window.removeEventListener("xuyu-slot-marks-changed", onMarks);
  }, []);

  useEffect(() => {
    let alive = true;
    const reload = () => {
      void loadPluginsShared()
        .then((list) => {
          if (!alive) return;
          const out: SlotItem[] = [];
          for (const p of list) {
            // 受限模式：unverified 全部不注入；verified 禁高风险挂点；
            // official 全部放行（资产类功能不受挂点拦截影响）
            if (!p.enabled || !slotAllowed(pluginTrust(p), id)) continue;
            if (!pluginScopeAllows(id, effectivePluginScope(p), friendId)) continue;
            if (id === "tabbar.slot" && !tabbarShown(p.id)) continue;
            const ui = p.manifest?.ui ?? [];
            ui.forEach((e, idx) => {
              if (e.slot === id && e.label) {
                out.push({ key: `${p.id}:${e.label}`, uid: `${p.id}:${id}:${idx}`, plugin: p, entry: e });
              }
            });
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
          <button key={item.uid} {...common} className="tab-item" aria-label={`${entry.label}（插件）`}>
            <Icon name={icon} size={23} />
            <span className="tab-item__label">{entry.label}</span>
          </button>
        );
      case "topbar.slot":
        // 顶栏纯图标钮（四主页顶栏右侧，最多 1 个）
        return (
          <button key={item.uid} {...common} className="icon-button" aria-label={`${entry.label}（插件）`} title={entry.label}>
            <Icon name={icon} size={21} />
          </button>
        );
      case "chat.attach":
        // 附件面板网格格：与内置 7 项同形，无小字
        return (
          <button key={item.uid} {...common} className="chat-attach-panel__item">
            <span className="chat-attach-panel__ic">
              <Icon name={icon} size={22} />
            </span>
            {entry.label}
          </button>
        );
      case "chat.emoji":
        return (
          <button key={item.uid} {...common} className="chat-emoji-pack__item" aria-label={entry.label}>
            <Icon name={icon} size={28} />
            <span>{entry.label}</span>
          </button>
        );
      case "mine.entries":
        // 我的页入口行：插件名 + 描述 + 版本，点按进详情
        return (
          <button key={item.uid} {...common} className="list-row plugin-slot__row"
            style={{ width: "100%" }}>
            <span style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
              {plugin.name}
              <span className={`plugin-trust-badge plugin-trust-badge--${pluginTrust(plugin)}`}>{TRUST_BADGE[pluginTrust(plugin)]}</span>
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
          <button key={item.uid} {...common} className="ghost-button plugin-slot__item">
            <span className="chat-menu-item__ic">
              <Icon name={icon} size={20} />
            </span>
            <span>{entry.label}</span>
          </button>
        );
    }
  };

  // 我的页插件区：有启用插件入口才渲染（标题+入口行，page-x 边距见
  // shell.css .plugin-slot-mine）；无入口整区不渲染——宫格已有「插件中心」，
  // 不再留常驻标题与空态行。扩展点语义保留：装了插件入口自动出现。
  // 扩展位标注（marks）开时落到下方通用虚线占位，核对口径与其它 slot 一致。
  if (id === "mine.entries" && items.length > 0) {
    return (
      <section className="plugin-slot-mine" data-plugin-slot={id} data-testid={`plugin-slot-${id}`}>
        <h3 className="section-title">插件入口</h3>
        {visible.map((item) => (
          <PluginEntryBoundary key={item.uid} pluginId={item.plugin.id} onRollback={rollback}>
            {entryButton(item)}
          </PluginEntryBoundary>
        ))}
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
    if (marks && loaded) {
      // 扩展位标注开：虚线占位 + slot 名（Demo 核对用），点按去插件中心；关掉即生产样子。
      return (
        <>
          <button
            type="button"
            className={`plugin-slot-mark plugin-slot-mark--${id.replace(".", "-")}`}
            data-plugin-slot={id}
            data-testid={`plugin-slot-mark-${id}`}
            aria-label={`插件扩展位 ${id}，去插件中心`}
            onClick={() => { onAction?.(); navigate("/plugins"); }}
          >
            <span aria-hidden="true">＋</span>
            <span>插件位</span>
            <code>{id}</code>
          </button>
          {sheets}
        </>
      );
    }
    // 空槽不占位：mine.entries 整区不渲染（1.0.14 定版）；其余 hidden 空节点供挂点核对。
    if (id === "mine.entries") return <>{sheets}</>;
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
        <PluginEntryBoundary key={item.uid} pluginId={item.plugin.id} onRollback={rollback}>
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
