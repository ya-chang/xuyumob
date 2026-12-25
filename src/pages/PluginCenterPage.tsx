import { HoldConfirmButton } from "../components/HoldConfirm";
import { Sheet } from "../components/Sheet";
import { SegmentedThumb } from "../components/SegmentedThumb";
import { useToast } from "../hooks/useToast";
// P11 插件中心（M3，L1A–L7A 全 A）：五分类页签 / 紧凑行卡片 / 搜索 / 本地导入 /
// 详情先看权限再装 / 启停卸载更新红点 / registry 两源降级 + 缓存 + 重试不白屏 /
// 包校验回滚（Rust 侧 manifest/zip-slip/上限/sha256）/ 浏览零 Token。
import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import {
  api,
  m9Api,
  pluginApi,
  type InstalledPluginInfo,
  type PromptPackView,
} from "../lib/api";
import { goBack, type TabKey } from "../lib/router";
import { currentPackConflicts, packVariantKey, reconcileThemePacks, syncThemePack } from "../lib/theme";
import { hideBrokenImg } from "../lib/img-fallback";
import { PluginSlot, effectivePluginScope, loadPluginPrefs, setPluginScopeOverride, setSlotMarks, slotMarksOn } from "../components/PluginSlot";
import { displayName } from "../lib/display";
import { autoUpdateAllowed, pluginTrust, trustDetailText, TRUST_BADGE, type PluginTrust } from "../lib/plugin-trust";
import { FILE_LIMITS, fileTooLarge } from "../lib/file-limit";
import { STORAGE_KEYS } from "../lib/storage-keys";
import type { FriendListItem } from "../lib/api";

/** 官方市场 registry 两源降级（强制 https，1.0.22）：
 *  GitHub 仓库根 raw 第一（实测可达），官网 /plugins/ 第二；
 *  cdn.xuyu.lxi.be 为死源（空回复，每次刷新白等超时）已移除。 */
const REGISTRY_SOURCES = [
  "https://raw.githubusercontent.com/ya-chang/xuyumob/main/plugins-registry.json",
  "https://xuyu.lxi.be/plugins/registry.json",
];
const CACHE_KEY = STORAGE_KEYS.pluginRegistryCache;
/** 批次D 缓存 TTL 口径：7 天内标「缓存」，超期标「过期缓存」——仍显示
 *  （离线可用优先），但不冒充新鲜数据；刷新成功即覆盖。 */
const REGISTRY_CACHE_TTL_MS = 7 * 24 * 60 * 60_000;
const cacheSourceLabel = (sourceUrl: string, at: number): string =>
  sourceUrl + (Date.now() - at >= REGISTRY_CACHE_TTL_MS ? "（过期缓存）" : "（缓存）");

interface MarketItem {
  id: string;
  name: string;
  version: string;
  kind: "theme" | "prompt" | "emoji";
  author: string;
  description: string;
  permissions: string[];
  scope?: string;
  size: number;
  icon?: string;
  /** M4 审计③：详情预览图（仅 https 显示） */
  previewUrl?: string;
  downloadUrl: string;
  sha256: string;
  /** 信任分级（仅已安装/本地预览有后端判定；市场条目安装前不预判、不自称官方） */
  trust?: PluginTrust;
  blockedSlots?: string[];
}

/** 定版分类（06 Demo P11）：市场/已安装分段 + 全部/聊天/外观/语音/高级 chips。
 *  后端 kind 只有 theme/prompt/emoji，分类按 kind + 名称/描述关键词归类：
 *  外观=theme；语音=语音/音色/朗读；高级=世界书/高级/编辑器；其余 prompt/emoji=聊天。 */
type Seg = "market" | "installed";
type Cat = "all" | "chat" | "appearance" | "voice" | "advanced";
const CATS: Array<[Cat, string]> = [
  ["all", "全部"], ["chat", "聊天"], ["appearance", "外观"], ["voice", "语音"], ["advanced", "高级"],
];
export function pluginCategory(kind: string, name: string, description = ""): Exclude<Cat, "all"> {
  const text = `${name} ${description}`;
  if (/语音|音色|朗读|voice/i.test(text)) return "voice";
  if (/世界书|高级|编辑器/.test(text)) return "advanced";
  if (kind === "theme") return "appearance";
  return "chat";
}

const KIND_LABEL: Record<string, string> = {
  theme: "主题",
  prompt: "提示词",
  emoji: "表情",
};

/** 扩展位用户文案（不把内部 slot id 摆上屏）。 */
const SLOT_LABEL: Record<string, string> = {
  "chat.attach": "聊天附件面板",
  "chat.emoji": "表情面板",
  "message.actions": "消息菜单",
  "chat.settings": "聊天设置",
  "friend.detail": "朋友详情",
  "moments.compose": "发动态",
  "mine.entries": "我的页入口",
  "settings.plugins": "设置页",
  "tabbar.slot": "底栏",
  "topbar.slot": "顶栏",
  "market.theme-packs": "主题市场",
  "market.prompt-packs": "提示词市场",
};

/** 官方作者标识（仅展示，不提升信任等级）：后端判定 official，或市场条目
 *  来自官方 registry 且作者为「絮语官方」。本地导入包自称官方不显示，
 *  防 manifest 作者名冒充；信任/受限逻辑仍只认后端 trust（plugin-trust）。 */
export function isOfficialAuthor(
  item: Pick<MarketItem, "author" | "trust"> & { downloadUrl?: string },
  fromMarket: boolean,
): boolean {
  if (item.trust === "official") return true;
  if (!fromMarket || item.author?.trim() !== "絮语官方") return false;
  // 市场条目自称官方还须下载源在官方域：registry 第二源/缓存被污染时，
  // 任意条目写 author=絮语官方 + 外链包不得挂官方徽标（展示防冒充）。
  try {
    const u = new URL(item.downloadUrl ?? "");
    return u.protocol === "https:"
      && ((u.hostname === "github.com" && u.pathname.startsWith("/ya-chang/"))
        || u.hostname === "xuyu.lxi.be");
  } catch {
    return false;
  }
}

/** 市场条目规范化（fetch 与 localStorage 缓存共用）：后端已校验 registry，
 *  但缓存可能来自旧版/被改写，缺字段条目旧实现会在搜索/详情崩
 *  （m.author.toLowerCase / permissions.map）。不合规条目丢弃，字段兜底。 */
export function normalizeMarketItems(raw: unknown): MarketItem[] {
  const list = Array.isArray(raw) ? raw : [];
  const out: MarketItem[] = [];
  const seen = new Set<string>();
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    const m = r as Record<string, unknown>;
    const str = (k: string) => (typeof m[k] === "string" ? (m[k] as string) : "");
    const id = str("id");
    const kind = str("kind");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || seen.has(id)) continue;
    if (kind !== "theme" && kind !== "prompt" && kind !== "emoji") continue;
    if (!str("name") || !str("version") || !str("downloadUrl") || !/^[0-9a-fA-F]{64}$/.test(str("sha256"))) continue;
    seen.add(id);
    const preview = str("previewUrl");
    out.push({
      id,
      name: str("name"),
      version: str("version"),
      kind,
      author: str("author"),
      description: str("description"),
      permissions: Array.isArray(m.permissions)
        ? m.permissions.filter((x): x is string => typeof x === "string")
        : [],
      scope: str("scope") || undefined,
      size: typeof m.size === "number" && Number.isFinite(m.size) && m.size > 0 ? m.size : 0,
      icon: str("icon") || undefined,
      previewUrl: preview.startsWith("https://") ? preview : undefined,
      downloadUrl: str("downloadUrl"),
      sha256: str("sha256"),
    });
  }
  return out;
}

function fmtSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "—";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** M4 审计③：semver 比较——仅市场版本更高才提示更新（同版本/降级不提示）。 */
export function compareSemver(a: string, b: string): number {
  // semver：主版本逐段数值比；预发布版 < 正式版（旧实现 1.0.0-alpha > 1.0.0，
  // 会把降级到预发布提示为更新）；build 元数据（+）不参与比较。
  const parse = (v: string) => {
    const clean = v.trim().replace(/^v/i, "").split("+")[0];
    const dash = clean.indexOf("-");
    const core = (dash >= 0 ? clean.slice(0, dash) : clean)
      .split(".")
      .map((x) => (/^\d+$/.test(x) ? Number(x) : x));
    const pre = dash >= 0 ? clean.slice(dash + 1).split(".") : null;
    return { core, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  const n = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < n; i++) {
    const x = pa.core[i] ?? 0;
    const y = pb.core[i] ?? 0;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x > y ? 1 : -1;
    return String(x) > String(y) ? 1 : -1;
  }
  if (pa.pre === null && pb.pre === null) return 0;
  if (pa.pre === null) return 1;
  if (pb.pre === null) return -1;
  const m = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < m; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = /^\d+$/.test(x) ? Number(x) : null;
    const yn = /^\d+$/.test(y) ? Number(y) : null;
    if (xn !== null && yn !== null) return xn > yn ? 1 : -1;
    if (xn !== null) return -1;
    if (yn !== null) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

/** 1.0.26：已装包未签名（旧版未签名包/落盘被改）且市场有同版或更高版时，
 *  同版本也要给手动重装修复入口——否则 semver 同版不提示更新，用户被困在
 *  「未签名·受限」无路可走（官方包补签名同版发布即此情形）。仅手动逐包
 *  通道（doInstall），不进一键/自动更新；重装后信任仍以后端签名校验为准。 */
export function needsReinstall(
  p: Pick<InstalledPluginInfo, "trust" | "verified" | "version">,
  remote?: { version: string } | null,
): boolean {
  return !!remote && pluginTrust(p) === "unverified" && compareSemver(remote.version, p.version) >= 0;
}

export function PluginCenterPage({ parentTab }: { parentTab?: TabKey } = {}): ReactElement {
  const [seg, setSeg] = useState<Seg>("market");
  const [cat, setCat] = useState<Cat>("all");
  const [marks, setMarks] = useState<boolean>(slotMarksOn);
  const [search, setSearch] = useState("");
  const [market, setMarket] = useState<MarketItem[]>([]);
  const [marketAt, setMarketAt] = useState<number | null>(null);
  const [marketSource, setMarketSource] = useState<string | null>(null);
  const [marketError, setMarketError] = useState<string | null>(null);
  const [installed, setInstalled] = useState<InstalledPluginInfo[]>([]);
  const [detail, setDetail] = useState<MarketItem | null>(null);
  const [detailKind, setDetailKind] = useState<"market" | "local" | "installed">("market");
  const [detailInstalled, setDetailInstalled] = useState<InstalledPluginInfo | null>(null);
  /** 气泡变体当前选择（洒金气泡 chips 高亮；持久化在 localStorage xuyu.theme.variant.<id>） */
  const [variantSel, setVariantSel] = useState<{ pluginId: string; variantId: string } | null>(null);
  const [scopeChoice, setScopeChoice] = useState<"global" | "friend">("global");
  const [scopeFriendId, setScopeFriendId] = useState("");
  const [scopeFriends, setScopeFriends] = useState<FriendListItem[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useToast();
  const [confirmRemove, setConfirmRemove] = useState<InstalledPluginInfo | null>(null);
  /** M4 审计③：本地导入先解析展示权限，用户确认后才安装。 */
  const [pendingLocal, setPendingLocal] = useState<{ b64: string } | null>(null);
  const [marketBusy, setMarketBusy] = useState(false);
  const [toggling, setToggling] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  /** 自建提示词包（落库 prompt_packs；与插件包同计入启用数）。 */
  const [ownPacks, setOwnPacks] = useState<PromptPackView[]>([]);
  const [packEdit, setPackEdit] = useState<{ id: string | null; name: string; content: string; scope: "global" | "friend"; friendId: string; enabled: boolean } | null>(null);
  const [packBusy, setPackBusy] = useState(false);
  const refreshOwnPacks = async () => {
    try { setOwnPacks((await m9Api?.promptPackList?.()) ?? []); } catch { setOwnPacks([]); }
  };
  const fileRef = useRef<HTMLInputElement>(null);

  const refreshInstalled = async () => {
    try {
      const list = await pluginApi.list();
      await loadPluginPrefs(list);
      setInstalled(list);
      // 主题对账自愈：以后端登记为准补应用已启用包、清停用/卸载幽灵、
      // 刷新已更新包变量（theme.reconcileThemePacks，启动时 App 也跑）。
      // 对账提示经 xuyu-theme-pack-notice 事件明示（见下方监听），不静默兜底
      await reconcileThemePacks().catch(() => undefined);
    } catch {
      setInstalled([]);
    }
  };

  const loadMarket = async () => {
    if (marketBusy) return;
    setMarketBusy(true);
    setMarketError(null);
    try {
      const res = await pluginApi.registryFetch(REGISTRY_SOURCES);
      const items = (res.items as MarketItem[] | { items?: MarketItem[] }) ?? [];
      const list = normalizeMarketItems(Array.isArray(items) ? items : (items.items ?? []));
      setMarket(list);
      setMarketSource(res.sourceUrl);
      setMarketAt(Date.now());
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), sourceUrl: res.sourceUrl, items: list }));
      } catch { /* 缓存写满不算市场失败（旧实现会误报连接失败） */ }
    } catch {
      // 市场失败：显示缓存 + 重试，不白屏（L5A）；错误原文含 URL，不直出给用户
      try {
        const cache = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null") as {
          at: number;
          sourceUrl: string;
          items: MarketItem[];
        } | null;
        if (cache?.items?.length) {
          setMarket(normalizeMarketItems(cache.items));
          setMarketSource(cacheSourceLabel(cache.sourceUrl, cache.at));
          setMarketAt(cache.at);
          setMarketError("市场连接失败，已显示上次缓存列表，可点重试。");
        } else {
          setMarketError("市场连接失败，可点重试，或使用「本地导入」安装 .xuyu-plugin。");
        }
      } catch {
        setMarketError("市场连接失败，可点重试。");
      }
    } finally {
      setMarketBusy(false);
    }
  };

  useEffect(() => {
    const onNotice = (e: Event) => {
      const detail = (e as CustomEvent<string[]>).detail;
      if (detail?.length) setToast(detail.join(" "));
    };
    window.addEventListener("xuyu-theme-pack-notice", onNotice);
    return () => window.removeEventListener("xuyu-theme-pack-notice", onNotice);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setToast 稳定
  }, []);

  useEffect(() => {
    void refreshInstalled();
    // 1.0.16 简洁/本地化：市场不自动联网，点「刷新市场」才拉 registry（缓存先显）。
    try { const c = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null"); if (c?.items?.length) { setMarket(normalizeMarketItems(c.items)); setMarketSource(cacheSourceLabel(c.sourceUrl, c.at)); setMarketAt(c.at); } } catch { /* 无缓存 */ }
    void refreshOwnPacks();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 挂载时拉取一次市场/已安装/自建包，刷新走显式调用
  }, []);

  const installedIds = useMemo(() => new Set(installed.map((p) => p.id)), [installed]);

  const visibleMarket = useMemo(() => {
    let list = market;
    if (cat !== "all") list = list.filter((m) => pluginCategory(m.kind, m.name, m.description) === cat);
    const q = search.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (m) =>
          m.name.toLowerCase().includes(q) ||
          m.description.toLowerCase().includes(q) ||
          m.author.toLowerCase().includes(q),
      );
    }
    return list;
  }, [market, cat, search]);

  const visibleInstalled = useMemo(() => {
    let list = installed;
    if (cat !== "all") list = list.filter((p) => pluginCategory(p.kind, p.name, p.description) === cat);
    const q = search.trim().toLowerCase();
    if (q) list = list.filter((p) => p.name.toLowerCase().includes(q));
    return list;
  }, [installed, cat, search]);

  const doInstall = async (item: MarketItem) => {
    if (busy) return;
    setBusy(item.id);
    try {
      // 市场包：下载 → sha256 校验（不一致拒绝）→ 核对包内 manifest 与市场
      // 条目 id/kind/version 一致才安装（registry 条目指错包/被污染时，
      // 旧实现会装进另一个 id 还提示已安装本条目）→ 安装（失败回滚）。
      const b64 = await pluginApi.download(item.downloadUrl, item.sha256);
      const inspected = await pluginApi.inspectB64(b64);
      if (inspected.id !== item.id || inspected.kind !== item.kind || inspected.version !== item.version) {
        throw new Error(`市场条目与插件包不一致（条目 ${item.id} v${item.version}，包内 ${inspected.id} v${inspected.version}），已拒绝安装`);
      }
      // 重装/更新保停用态（后端 install 不再顺带启用）：先记旧状态定文案，
      // 停用中的包点「重装修复」修完仍停用，不擅自应用主题。
      const wasDisabled = installed.find((p) => p.id === item.id)?.enabled === false;
      await pluginApi.installB64(b64);
      window.dispatchEvent(new CustomEvent("xuyu-plugins-changed"));
      let applied = true;
      if (item.kind === "theme") {
        applied = await syncThemePack(item.id, true).then(() => true, () => false);
      } else {
        // 同 id 旧版是主题包、新版换类型：对账清幽灵主题变量
        await reconcileThemePacks().catch(() => undefined);
      }
      setToast(wasDisabled
        ? `已重装「${item.name}」，保持停用状态，需要时手动启用`
        : item.kind === "theme"
          ? (applied ? `已安装并应用「${item.name}」` : `已安装「${item.name}」，但主题应用失败，重启后自动对账`)
          : `已安装「${item.name}」`);
      setDetail(null);
      await refreshInstalled();
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(null);
    }
  };

  const doLocalImport = async (file: File) => {
    const tooLarge = fileTooLarge(file, FILE_LIMITS.plugin, "插件包");
    if (tooLarge) { setToast(tooLarge); return; }
    setBusy("local");
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("读取文件失败"));
        reader.readAsDataURL(file);
      });
      const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      // M4 审计③：先解析 manifest 展示权限，用户在详情弹窗确认后才安装。
      const manifest = await pluginApi.inspectB64(b64);
      setPendingLocal({ b64 });
      setDetail({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        kind: manifest.kind as MarketItem["kind"],
        author: manifest.author,
        description: manifest.description,
        permissions: manifest.permissions ?? [],
        scope: manifest.scope,
        size: file.size,
        downloadUrl: "",
        sha256: "",
        trust: manifest.trust,
        blockedSlots: manifest.blockedSlots,
      });
      setDetailKind("local");
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(null);
    }
  };

  /** M4 审计③：确认后才真正安装本地包。 */
  const doInstallLocal = async () => {
    if (!pendingLocal || !detail) return;
    setBusy(detail.id);
    try {
      const wasDisabled = installed.find((p) => p.id === detail.id)?.enabled === false;
      const installedManifest = await pluginApi.installB64(pendingLocal.b64);
      window.dispatchEvent(new CustomEvent("xuyu-plugins-changed"));
      let applied = true;
      if (installedManifest.kind === "theme") {
        applied = await syncThemePack(installedManifest.id, true).then(() => true, () => false);
      } else {
        await reconcileThemePacks().catch(() => undefined);
      }
      setToast(wasDisabled
        ? `已导入「${detail.name}」，保持停用状态，需要时手动启用`
        : installedManifest.kind === "theme"
          ? (applied ? `已导入并应用「${detail.name}」` : `已导入「${detail.name}」，但主题应用失败，重启后自动对账`)
          : `已导入安装「${detail.name}」`);
      setDetail(null);
      setPendingLocal(null);
      await refreshInstalled();
    } catch (e) {
      setToast(String(e));
    } finally {
      setBusy(null);
    }
  };

  const doUpdate = async (p: InstalledPluginInfo) => {
    const remote = market.find((m) => m.id === p.id);
    if (!remote) {
      setToast("市场中未找到该插件的更新源");
      return;
    }
    // M4 审计③：仅市场版本更高才更新（semver）；例外：已装未签名且市场
    // 同版/更高 → 手动重装修复签名（needsReinstall），不算自动更新。
    if (compareSemver(remote.version, p.version) <= 0 && !needsReinstall(p, remote)) {
      setToast(`「${p.name}」已是最新（v${p.version}）`);
      return;
    }
    await doInstall(remote);
  };

  /** 一键更新全部 = 自动/批量通道：受限模式下仅 official 放行（后端同步拦截），
   *  非 official 跳过并明示，须逐包手动更新。顺序执行，逐个报告结果。 */
  const doUpdateAll = async () => {
    const withUpdate = installed.filter((p) => {
      const remote = market.find((m) => m.id === p.id);
      return remote && compareSemver(remote.version, p.version) > 0;
    });
    const updatables = withUpdate.filter((p) => autoUpdateAllowed(p));
    const skipped = withUpdate.length - updatables.length;
    if (updatables.length === 0) {
      setToast(skipped > 0
        ? `有 ${skipped} 个更新，但非官方插件受限模式禁止自动更新，请逐包手动更新`
        : "没有可更新的插件");
      return;
    }
    if (busy) return;
    setBusy("update-all");
    let okCount = 0;
    try {
    for (const p of updatables) {
      try {
        const remote = market.find((m) => m.id === p.id)!;
        const b64 = await pluginApi.download(remote.downloadUrl, remote.sha256);
        const inspected = await pluginApi.inspectB64(b64);
        if (inspected.id !== remote.id || inspected.kind !== remote.kind || inspected.version !== remote.version) {
          throw new Error("市场条目与插件包不一致");
        }
        await pluginApi.installB64(b64, true);
        if (p.kind === "theme" && p.enabled) await syncThemePack(p.id, true).catch(() => undefined);
        okCount += 1;
      } catch {
        // 单个失败不中断，最终统一报告
      }
    }
    window.dispatchEvent(new CustomEvent("xuyu-plugins-changed"));
    await refreshInstalled();
    setToast(`一键更新完成：${okCount}/${updatables.length} 个成功${skipped > 0 ? `；${skipped} 个非官方受限跳过，请逐包手动更新` : ""}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="secondary-page page-push" data-testid="secondary-P11" data-page-id="P11">
      <PageHeader title="插件中心" onBack={() => goBack(parentTab ?? "me")} testId="secondary-header-P11" />
      <div className="page-scroll" data-testid="secondary-scroll-P11">
        <div className="search-bar">
          <Icon name="search" size={18} />
          <input
            className="search-bar__input"
            placeholder="搜索插件" aria-label="搜索插件" enterKeyHint="search"
            value={search}
            data-testid="p11-search"
            onChange={(e) => setSearch(e.target.value)}
          />
          <button
            type="button"
            className="ghost-button ghost-button--sm"
            data-testid="p11-import"
            disabled={busy === "local"}
            onClick={() => fileRef.current?.click()}
          >
            {busy === "local" ? "解析中…" : "导入本地插件包"}
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".xuyu-plugin"
            style={{ display: "none" }}
            data-testid="p11-import-input"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void doLocalImport(f);
              e.target.value = "";
            }}
          />
        </div>

        <div className="segmented" data-testid="p11-seg">
<SegmentedThumb />
          {([["market", "市场"], ["installed", "已安装"]] as const).map(([v, label]) => (
            <button key={v} type="button" className={`segmented__item ${seg === v ? "is-active" : ""}`}
              aria-pressed={seg === v} data-testid={`p11-seg-${v}`} onClick={() => setSeg(v)}>{label}</button>
          ))}
        </div>
        <div className="detail-actions detail-actions--switches">
          <label className="switch-row" data-testid="p11-slot-marks">
            <span>显示插件入口位置<small>用虚线标出插件入口会出现在哪里；关掉后恢复日常样子</small></span>
            <input type="checkbox" checked={marks} aria-label="显示扩展位标注"
              onChange={(e) => { setMarks(e.target.checked); setSlotMarks(e.target.checked); }} />
          </label>
        </div>
        <p className="hint-line" data-testid="p11-instant-note">开关即时生效：关掉表情类插件，聊天表情面板立刻变空态；启用带入口的插件，底栏与顶栏立刻多出入口。</p>
        <div className="segmented segmented--scroll" data-testid="p11-cats">
<SegmentedThumb />
          {CATS.map(([v, label]) => (
            <button key={v} type="button" className={`segmented__item ${cat === v ? "is-active" : ""}`}
              aria-pressed={cat === v} data-testid={`p11-cat-${v}`} onClick={() => setCat(v)}>{label}</button>
          ))}
        </div>

        <div className="notice-card" data-testid="p11-safety-note">
          <Icon name="shield" size={16} />
          <span>
            插件为声明式包：禁止脚本与联网，永不读取 API Key 与未授权的聊天数据。安装前先看权限与出现位置；
            异常会自动停用并恢复原样，卸载不留数据与空位。信任分三级：官方 / 已签名·受限 / 未签名·受限——
            非官方禁高风险入口（底栏、顶栏、消息菜单、设置、市场）且不自动更新，未签名入口全部不注入。
            未装/停用时各处入口不占位。
          </span>
        </div>

        {/* 插件宿主：主题市场 / 提示词包市场槽（按当前分类呈现，全部页两者都放） */}
        {seg === "market" && (cat === "all" || cat === "appearance") ? <PluginSlot id="market.theme-packs" /> : null}
        {seg === "market" && (cat === "all" || cat === "chat") ? <PluginSlot id="market.prompt-packs" /> : null}

        {seg === "market" && (cat === "all" || cat === "chat") ? (
          <>
            <h3 className="section-title section-title--row">
              <span>我的提示词包</span>
              <span className="hint-line" data-testid="p11-pack-count">
                已启用 {ownPacks.filter((x) => x.enabled).length + installed.filter((x) => x.kind === "prompt" && x.enabled).length} 个
                （自建 {ownPacks.filter((x) => x.enabled).length} · 插件包 {installed.filter((x) => x.kind === "prompt" && x.enabled).length}）
              </span>
            </h3>
            <div className="entry-list" data-testid="p11-own-packs">
              {ownPacks.map((pack) => (
                <div className="provider-row" key={pack.id} data-testid={`p11-own-pack-${pack.id}`}>
                  <Icon name="message-square" size={20} />
                  <button type="button" className="provider-row__text" data-testid={`p11-own-pack-edit-${pack.id}`}
                    onClick={() => {
                      setPackEdit({ id: pack.id, name: pack.name, content: pack.content, scope: pack.scope, friendId: pack.friendId ?? "", enabled: pack.enabled });
                      void api.friendList().then(setScopeFriends).catch(() => undefined);
                    }}>
                    <span className="provider-row__name">{pack.name}<span className="entry-grid__badge">自建</span></span>
                    <span className="provider-row__meta">
                      {pack.scope === "global" ? "全局" : "单朋友"} · {pack.enabled ? "已启用，每轮自动带上" : "已停用"}
                    </span>
                  </button>
                  <button type="button" role="switch" aria-checked={pack.enabled}
                    aria-label={`${pack.enabled ? "停用" : "启用"}提示词包 ${pack.name}`}
                    className={`plugin-switch ${pack.enabled ? "is-on" : ""}`}
                    data-testid={`p11-own-pack-toggle-${pack.id}`}
                    onClick={async () => {
                      try { await m9Api.promptPackSetEnabled(pack.id, !pack.enabled); await refreshOwnPacks(); }
                      catch { setToast("切换没成功，再试一次"); }
                    }}>
                    <span className="sr-only">{pack.enabled ? "停用" : "启用"}</span>
                  </button>
                </div>
              ))}
              <button type="button" className="provider-row" data-testid="p11-own-pack-new"
                onClick={() => {
                  setPackEdit({ id: null, name: "", content: "", scope: "global", friendId: "", enabled: true });
                  void api.friendList().then(setScopeFriends).catch(() => undefined);
                }}>
                <Icon name="plus" size={20} />
                <span className="provider-row__text">
                  <span className="provider-row__name">新建提示词包</span>
                  <span className="provider-row__meta">写一段固定要求，启用后每轮自动带上</span>
                </span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
            </div>
          </>
        ) : null}

        {marketError ? (
          <div className="notice-card notice-card--warn" data-testid="p11-market-error">
            <Icon name="circle-alert" size={16} />
            <span>{marketError}</span>
            <button type="button" className="ghost-button ghost-button--sm" data-testid="p11-market-retry" disabled={marketBusy} onClick={() => void loadMarket()}>
              重试
            </button>
          </div>
        ) : null}

        {seg === "installed" && visibleInstalled.length === 0 ? (
          <div className="empty-block" data-testid="p11-installed-empty">
            <p>{installed.length === 0 ? "还没有已安装的插件。去「市场」看看官方市场，或本地导入插件包。" : "没有匹配的已安装插件。"}</p>
            <button type="button" className="ghost-button" onClick={() => setSeg("market")}>
              去看市场
            </button>
          </div>
        ) : null}
        {seg === "installed" ? (
          visibleInstalled.length > 0 ? (
            <>
                <h3 className="section-title section-title--row">
                  <span>已安装</span>
                  <button
                    type="button"
                    className="ghost-button ghost-button--sm"
                    data-testid="p11-update-all"
                    disabled={busy === "update-all"}
                    onClick={() => void doUpdateAll()}
                  >
                    {busy === "update-all" ? "更新中…" : "一键更新全部"}
                  </button>
                </h3>
              {(() => {
                // 多主题包同名变量冲突明示：后启用（order 靠后）者赢，
                // 被覆盖项逐项列出，不让用户猜样式为什么不是某个包的。
                const conflicts = currentPackConflicts();
                if (!conflicts.length) return null;
                const nameOf = (id: string) => installed.find((x) => x.id === id)?.name ?? id;
                const winners = [...new Set(conflicts.map((c) => c.winnerId))];
                return (
                  <div className="notice-card" data-testid="p11-theme-conflicts">
                    <Icon name="palette" size={16} />
                    <span>
                      多个主题包同时启用，有 {conflicts.length} 项同名样式冲突，
                      以{winners.map((w) => `「${nameOf(w)}」`).join("、")}为准（后启用的优先；
                      想换优先顺序，把想要的包停用再启用）。被覆盖：
                      {conflicts.map((c) => `${c.key}（${c.loserIds.map(nameOf).join("、")}）`).join("、")}。
                      外观页手调的样式优先于主题包。
                    </span>
                  </div>
                );
              })()}
              <div className="entry-list" data-testid="p11-installed-list">
                {visibleInstalled.map((p) => {
                  const remote = market.find((m) => m.id === p.id);
                  const reinstall = needsReinstall(p, remote);
                  const updatable = (!!remote && compareSemver(remote.version, p.version) > 0) || reinstall;
                  return (
                    <div className="provider-row" key={p.id} data-testid={`p11-installed-${p.id}`}>
                      <Icon name={(p.kind === "theme" ? "palette" : p.kind === "prompt" ? "message-square" : "smile")} size={20} />
                      <button type="button" className="provider-row__text" data-testid={`p11-detail-open-${p.id}`}
                        onClick={() => {
                          setDetailInstalled(p);
                          setDetail({ id: p.id, name: p.name, version: p.version, kind: p.kind, author: p.author, description: p.description, permissions: p.permissions ?? [], scope: p.scope, size: 0, downloadUrl: "", sha256: "", trust: pluginTrust(p), blockedSlots: p.blockedSlots });
                          setDetailKind("installed");
                          const applyEff = () => {
                            const eff = effectivePluginScope(p);
                            setScopeChoice(eff.startsWith("friend:") ? "friend" : "global");
                            setScopeFriendId(eff.startsWith("friend:") ? eff.slice("friend:".length) : "");
                          };
                          applyEff();
                          void loadPluginPrefs([p]).then(applyEff);
                          void api.friendList().then(setScopeFriends).catch(() => undefined);
                        }}>
                        <span className="provider-row__name">
                          {p.name}
                          <span className="entry-grid__badge">{KIND_LABEL[p.kind]}</span>
                          <span className={`plugin-trust-badge plugin-trust-badge--${pluginTrust(p)}`} data-testid={`p11-trust-${p.id}`}>{TRUST_BADGE[pluginTrust(p)]}</span>
                          {updatable ? (
                            <span className="badge badge--danger" data-testid={`p11-update-dot-${p.id}`}>
                              {reinstall && compareSemver(remote!.version, p.version) <= 0 ? "可重装修复" : "有更新"}
                            </span>
                          ) : null}
                        </span>
                        <span className="provider-row__meta" data-testid={`p11-installed-author-${p.id}`}>
                          <span className="plugin-row__author">{p.author?.trim() || "未知作者"}</span>
                          {" "}· v{p.version} · {p.enabled ? "已启用" : "已停用"}
                          {p.kind === "prompt" ? ` · 范围：${effectivePluginScope(p) === "global" ? "全局" : "单朋友"}` : ""}
                        </span>
                      </button>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={p.enabled}
                        aria-label={`${p.enabled ? "停用" : "启用"}插件 ${p.name}`}
                        className={`plugin-switch ${p.enabled ? "is-on" : ""}`}
                        data-testid={`p11-toggle-${p.id}`}
                        disabled={toggling === p.id}
                        onClick={async () => {
                          if (toggling) return;
                          setToggling(p.id);
                          try {
                            await pluginApi.setEnabled(p.id, !p.enabled);
                            // M9⑫：启停即时生效——广播刷新各挂点注入
                            window.dispatchEvent(new CustomEvent("xuyu-plugins-changed"));
                          } catch (e) {
                            setToast(String(e));
                            setToggling(null);
                            return;
                          }
                          if (p.kind === "theme") await syncThemePack(p.id, !p.enabled).catch(() =>
                            setToast("插件已切换，但主题同步失败，重启后生效"),
                          );
                          await refreshInstalled();
                          setToggling(null);
                        }}
                      >
                        <span className="sr-only">{p.enabled ? "停用" : "启用"}</span>
                      </button>
                      {updatable ? (
                        <button
                          type="button"
                          className="primary-button primary-button--sm"
                          data-testid={`p11-update-${p.id}`}
                          disabled={busy === p.id}
                          onClick={() => void doUpdate(p)}
                        >
                          {reinstall && compareSemver(remote!.version, p.version) <= 0 ? "重装修复" : "更新"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ghost-button ghost-button--sm"
                        data-testid={`p11-remove-${p.id}`}
                        onClick={() => setConfirmRemove(p)}
                      >
                        卸载
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          ) : null
        ) : null}

        {seg === "market" ? (
          <>
            <h3 className="section-title section-title--row">
              <span>官方市场</span>
              <span className="hint-line">
                {marketAt
                  ? `更新于 ${new Date(marketAt).toLocaleDateString()} · 源：${(() => {
                      try {
                        return marketSource ? new URL(marketSource).hostname : "未知";
                      } catch {
                        return "未知";
                      }
                    })()}`
                  : ""}
              </span>
              <button type="button" className="ghost-button ghost-button--sm pressable" data-testid="p11-market-refresh" disabled={marketBusy} onClick={() => void loadMarket()}>
                刷新市场（手动，零 Token）
              </button>
            </h3>
            {visibleMarket.length === 0 && !marketError ? (
              <div className="empty-block" data-testid="p11-market-empty">
                <p>{market.length === 0
                  ? marketAt
                    ? "已刷新，市场暂无插件，可稍后再来，或用「本地导入」安装 .xuyu-plugin。"
                    : "市场未联网拉取，点下方刷新（手动，零 Token）。"
                  : "没有匹配的插件。"}</p>
                <button type="button" className="ghost-button" disabled={marketBusy} onClick={() => void loadMarket()}>
                  刷新市场（手动，零 Token）
                </button>
              </div>
            ) : (
              <div className="entry-list" data-testid="p11-market-list">
                {visibleMarket.map((m) => (
                  <button
                    type="button"
                    className="provider-row"
                    key={m.id}
                    data-testid={`p11-item-${m.id}`}
                    // 详情先看权限再装（L2A）：点行只进详情，安装按钮在详情里
                    onClick={() => {
                      setDetail(m);
                      setDetailKind("market");
                    }}
                  >
                    <Icon name={(m.kind === "theme" ? "palette" : m.kind === "prompt" ? "message-square" : "smile")} size={20} />
                    <span className="provider-row__text">
                      <span className="provider-row__name">
                        {m.icon ?? m.name.slice(0, 1)} {m.name}
                        <span className="entry-grid__badge">{KIND_LABEL[m.kind]}</span>
                        {installedIds.has(m.id) ? <span className="badge">已安装</span> : null}
                      </span>
                      <span className="provider-row__meta" data-testid={`p11-item-author-${m.id}`}>
                        <span className="plugin-row__author">{m.author?.trim() || "未知作者"}</span>
                        {isOfficialAuthor(m, true) ? (
                          <span className="plugin-author__official">官方作者</span>
                        ) : null}
                        {" "}· v{m.version} · {fmtSize(m.size)}
                      </span>
                      <span className="provider-row__meta">{m.description}</span>
                    </span>
                    <Icon name="chevron-right" size={18} className="entry-row__chevron" />
                  </button>
                ))}
              </div>
            )}
          </>
        ) : null}
      </div>

      {toast ? (
        <div className="toast" role="status" data-testid="p11-toast" onClick={() => setToast(null)}>
          {toast}
        </div>
      ) : null}

      {detail ? (
        <Sheet onClose={() => setDetail(null)} testId="p11-detail" closeDisabled={busy === detail.id || toggling != null} title={<>{detail.name}</>}>
            {detail.previewUrl && detail.previewUrl.startsWith("https://") ? (
              <div className="plugin-detail__preview-wrap">
                <img
                  src={detail.previewUrl}
                  alt={`${detail.name} 预览`}
                  data-testid="p11-detail-preview"
                  className="plugin-detail__preview"
                  referrerPolicy="no-referrer"
                  loading="lazy"
                  onError={(e) => {
                    // 整包隐藏（含玻璃徽标），不留空框
                    const wrap = e.currentTarget.parentElement;
                    if (wrap) wrap.style.display = "none";
                    else hideBrokenImg(e);
                  }}
                />
                <span className="plugin-detail__preview-badge">装上后 · 预览</span>
              </div>
            ) : null}
            <div className="plugin-author" data-testid="p11-detail-author">
              <span className="plugin-author__avatar" aria-hidden="true">
                {(detail.author?.trim() || "未").slice(0, 1)}
              </span>
              <span className="plugin-author__text">
                <span className="plugin-author__name">
                  {detail.author?.trim() || "未知作者"}
                  {isOfficialAuthor(detail, detailKind === "market") ? (
                    <span className="plugin-author__official" data-testid="p11-detail-official">官方作者</span>
                  ) : null}
                </span>
                <span className="plugin-author__sub">
                  {isOfficialAuthor(detail, detailKind === "market")
                    ? `官方发布 · 持续维护 · v${detail.version}`
                    : `插件作者 · v${detail.version} · ${KIND_LABEL[detail.kind]} · ${fmtSize(detail.size)}`}
                </span>
              </span>
            </div>
            <p>{detail.description}</p>
            {detailKind === "installed" && detailInstalled && (detailInstalled.manifest.variants?.length ?? 0) > 1 ? (
              <div className="field-note" data-testid="plugin-variant-switch">
                <span>气泡样式{detailInstalled.enabled ? "" : "（预选，启用后生效）"}：</span>
                {detailInstalled.manifest.variants!.map((v) => {
                  const current = variantSel?.pluginId === detailInstalled.id
                    ? variantSel.variantId
                    : localStorage.getItem(packVariantKey(detailInstalled.id)) || detailInstalled.manifest.variants![0].id;
                  return (
                    <button key={v.id} type="button"
                      className={current === v.id ? "chip chip--active" : "chip"}
                      aria-pressed={current === v.id}
                      onClick={async () => {
                        const prevVariant = localStorage.getItem(packVariantKey(detailInstalled.id));
                        localStorage.setItem(packVariantKey(detailInstalled.id), v.id);
                        setVariantSel({ pluginId: detailInstalled.id, variantId: v.id });
                        if (!detailInstalled.enabled) {
                          // 停用态预选：只记选择，启用时对账按此变体应用
                          setToast(`已预选「${v.name}」，启用后生效`);
                          return;
                        }
                        try {
                          await syncThemePack(detailInstalled.id, true);
                        } catch {
                          // 切换失败回滚选择，不留「选中了但没生效」
                          if (prevVariant) localStorage.setItem(packVariantKey(detailInstalled.id), prevVariant);
                          else localStorage.removeItem(packVariantKey(detailInstalled.id));
                          setVariantSel(null);
                          setToast("气泡样式切换失败，再试一次");
                        }
                      }}>
                      {v.name}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {detailKind === "installed" && detail.kind === "theme" && detailInstalled?.enabled ? (() => {
              const mine = currentPackConflicts().filter(
                (c) => c.winnerId === detail.id || c.loserIds.includes(detail.id));
              if (!mine.length) return null;
              const nameOf = (id: string) => installed.find((x) => x.id === id)?.name ?? id;
              const wins = mine.filter((c) => c.winnerId === detail.id);
              const loses = mine.filter((c) => c.loserIds.includes(detail.id));
              return (
                <p className="field-note" data-testid="p11-detail-conflicts">
                  样式冲突：{wins.length ? `${wins.length} 项以本包为准（覆盖${[...new Set(wins.flatMap((c) => c.loserIds))].map(nameOf).join("、")}）` : ""}
                  {wins.length && loses.length ? "；" : ""}
                  {loses.length ? `${loses.length} 项被${[...new Set(loses.map((c) => c.winnerId))].map(nameOf).join("、")}覆盖（${loses.map((c) => c.key).join("、")}），停用再启用本包可改为优先` : ""}
                </p>
              );
            })() : null}
            {detail.kind === "prompt" ? (
              <p className="field-note" data-testid="p11-detail-scope">
                生效范围：{detail.scope === "global" ? "全局（所有朋友共用）" : `仅指定朋友（${detail.scope ?? ""}）`}，
                不会串入其他人设。
              </p>
            ) : null}
            <ul className="perm-list" data-testid="p11-detail-fields">
              <li>版本：v{detail.version}</li>
              <li>分类：{KIND_LABEL[detail.kind]}</li>
              <li>出现位置：{detailInstalled?.manifest.ui?.length ? [...new Set(detailInstalled.manifest.ui.map((u) => SLOT_LABEL[u.slot] ?? "其他入口"))].join("、") : "—"}</li>
              <li>入口出现条件：已安装且启用时{detail.blockedSlots?.length ? `（受限模式拦截：${detail.blockedSlots.map((x) => SLOT_LABEL[x] ?? "其他入口").join("、")}）` : ""}</li>
              <li data-testid="p11-detail-trust">
                信任等级：{detail.trust ? (
                  <><span className={`plugin-trust-badge plugin-trust-badge--${detail.trust}`}>{TRUST_BADGE[detail.trust]}</span> {trustDetailText(detail.trust)}</>
                ) : "安装后按签名校验判定（市场清单不预判官方身份）"}
              </li>
              <li>更新方式：{detail.trust === "official" ? "可自动/一键更新" : "禁止自动更新，须逐包手动确认更新"}</li>
              <li>网络访问：无 · 声明式包禁止联网</li>
              <li>数据边界：仅声明权限内 · 永不读 API Key</li>
            </ul>
            {detailKind === "installed" ? (
            <div className="form-field">
              <span className="form-label">启用范围<small>随数据一起保存，立即影响各入口出现位置；提示词包自动注入仍按包内范围。</small></span>
              <div className="segmented" data-testid="p11-detail-scope-switch">
<SegmentedThumb />
                {([["global", "全局"], ["friend", "按朋友"]] as const).map(([v, label]) => (
                  <button key={v} type="button" className={`segmented__item ${scopeChoice === v ? "is-active" : ""}`}
                    aria-pressed={scopeChoice === v}
                    onClick={() => {
                      setScopeChoice(v);
                      // 与 PluginSlot 详情同一口径：settings 表 plugin.scope.<id> + 广播刷新各挂点
                      // 未选朋友时不写 friend:（空）——那会让入口在所有朋友处消失；选了朋友再落
                      if (v === "global") setPluginScopeOverride(detail.id, "global");
                      else if (scopeFriendId) setPluginScopeOverride(detail.id, `friend:${scopeFriendId}`);
                    }}>{label}</button>
                ))}
              </div>
              {scopeChoice === "friend" ? (
                <div className="identity-switch" role="group" aria-label="选择朋友" data-testid="p11-detail-scope-friends">
                  {scopeFriends.map((f) => (
                    <button
                      type="button"
                      key={f.id}
                      className={`identity-chip ${scopeFriendId === f.id ? "identity-chip--active" : ""}`}
                      aria-pressed={scopeFriendId === f.id}
                      data-testid={`p11-detail-scope-friend-${f.id}`}
                      onClick={() => {
                        setScopeFriendId(f.id);
                        setPluginScopeOverride(detail.id, `friend:${f.id}`);
                      }}
                    >
                      {displayName(f)}
                    </button>
                  ))}
                  {scopeFriends.length === 0 ? <span className="sheet__hint">还没有朋友可选</span> : null}
                </div>
              ) : null}
            </div>
            ) : null}
            <h3 className="section-title">权限（先看再装）</h3>
            <ul className="perm-list" data-testid="p11-detail-perms">
              {(detail.permissions?.length ? detail.permissions : ["无额外权限（仅本地样式/文本/图片）"]).map((perm) => (
                <li key={perm}>
                  <Icon name="check" size={14} /> {perm}
                </li>
              ))}
              {detail.kind === "theme" ? <li><Icon name="shield" size={14} /> 仅样式变量白名单（颜色/圆角/阴影/字体/间距），无脚本、无网络</li> : null}
              <li><Icon name="shield" size={14} /> 网络访问：无 · 声明式包禁止联网与外链</li>
              <li><Icon name="shield" size={14} /> 数据边界：仅声明权限内 · 永不读 API Key</li>
              <li>
                <Icon name="shield" size={14} />{" "}
                {detailKind === "local"
                  ? `来源与签名：本地导入 · ${detail.trust ? trustDetailText(detail.trust) : "签名校验后判定等级"}`
                  : detailKind === "installed" && detail.trust
                    ? `来源与签名：${trustDetailText(detail.trust)}`
                    : "来源与签名：市场清单 sha256 校验，校验不过不安装；信任等级以安装后签名校验为准，非官方按受限模式运行"}
              </li>
            </ul>
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={busy === detail.id || toggling != null} onClick={() => setDetail(null)}>
                取消
              </button>
              {detailKind === "installed" && detailInstalled ? (
                <>
                <button type="button" className="ghost-button" data-testid="p11-detail-toggle" disabled={toggling === detailInstalled.id}
                  onClick={async () => {
                    const target = detailInstalled; const next = !target.enabled;
                    setToggling(target.id);
                    try {
                      await pluginApi.setEnabled(target.id, next);
                      window.dispatchEvent(new CustomEvent("xuyu-plugins-changed"));
                      if (target.kind === "theme") await syncThemePack(target.id, next).catch(() =>
                        setToast("插件已切换，但主题同步失败，重启后自动对账"),
                      );
                      setDetailInstalled({ ...target, enabled: next });
                      await refreshInstalled();
                    } catch (e) { setToast(String(e)); } finally { setToggling(null); }
                  }}>{detailInstalled.enabled ? "停用" : "启用"}</button>
                {needsReinstall(detailInstalled, market.find((m) => m.id === detailInstalled.id)) ? (
                  <button type="button" className="primary-button" data-testid="p11-detail-reinstall"
                    disabled={busy === detailInstalled.id}
                    onClick={() => void doUpdate(detailInstalled)}>
                    {busy === detailInstalled.id ? "重装中…" : "重装修复签名"}
                  </button>
                ) : null}
                <button type="button" className="danger-button" data-testid="p11-detail-uninstall"
                  onClick={() => { setConfirmRemove(detailInstalled); setDetail(null); }}>卸载</button>
                </>
              ) : detailKind === "market" ? (
                <button
                  type="button"
                  className="primary-button"
                  data-testid="p11-detail-install"
                  disabled={busy === detail.id}
                  onClick={() => void doInstall(detail)}
                >
                  {busy === detail.id ? "安装中…" : !installedIds.has(detail.id) ? "安装"
                    : compareSemver(detail.version, installed.find((p) => p.id === detail.id)?.version ?? "0") > 0 ? "更新安装"
                    : compareSemver(detail.version, installed.find((p) => p.id === detail.id)?.version ?? "0") < 0 ? "降级安装（旧版本）"
                    : "重新安装"}
                </button>
              ) : (
                <button
                  type="button"
                  className="primary-button"
                  data-testid="p11-detail-install-local"
                  disabled={busy === detail.id}
                  onClick={() => void doInstallLocal()}
                >
                  {busy === detail.id ? "安装中…" : "确认安装"}
                </button>
              )}
            </div>
        </Sheet>
      ) : null}

      {packEdit ? (
        <Sheet onClose={() => setPackEdit(null)} testId="p11-pack-edit" tall closeOnMask={false} closeDisabled={packBusy}
          title={<>{packEdit.id ? "编辑提示词包" : "新建提示词包"}</>}>
          <label className="field"><span className="field__label">名称</span>
            <input className="field__input" value={packEdit.name} maxLength={30} data-testid="p11-pack-name" placeholder="比如：说话简短些"
              onChange={(e) => setPackEdit({ ...packEdit, name: e.target.value })} /></label>
          <label className="field"><span className="field__label">内容</span>
            <textarea className="text-input" rows={5} maxLength={2000} value={packEdit.content} data-testid="p11-pack-content"
              placeholder="启用后每轮都会带上这段要求"
              onChange={(e) => setPackEdit({ ...packEdit, content: e.target.value })} /></label>
          <p className="hint-line" data-testid="p11-pack-estimate">预计每轮约 {Math.ceil(packEdit.content.length / 2)} Token（按字数粗估，实际以接口 usage 为准）；启用的包每轮自动注入并计入上下文条，表情面板芯片只临时插入一次。</p>
          <div className="form-field"><span className="form-label">生效范围</span>
            <div className="segmented" data-testid="p11-pack-scope">
<SegmentedThumb />
              {([["global", "全局"], ["friend", "按朋友"]] as const).map(([v, label]) => (
                <button key={v} type="button" className={`segmented__item ${packEdit.scope === v ? "is-active" : ""}`}
                  aria-pressed={packEdit.scope === v} data-testid={`p11-pack-scope-${v}`}
                  onClick={() => setPackEdit({ ...packEdit, scope: v })}>{label}</button>
              ))}
            </div>
            {packEdit.scope === "friend" ? (
              <div className="identity-switch" role="group" aria-label="选择朋友" data-testid="p11-pack-friends">
                {scopeFriends.map((f) => (
                  <button type="button" key={f.id}
                    className={`identity-chip ${packEdit.friendId === f.id ? "identity-chip--active" : ""}`}
                    aria-pressed={packEdit.friendId === f.id} data-testid={`p11-pack-friend-${f.id}`}
                    onClick={() => setPackEdit({ ...packEdit, friendId: f.id })}>{displayName(f)}</button>
                ))}
                {scopeFriends.length === 0 ? <span className="sheet__hint">还没有朋友可选</span> : null}
              </div>
            ) : null}
          </div>
          <label className="switch-row" data-testid="p11-pack-enabled-row">
            <span>{packEdit.enabled ? "已启用" : "已停用"}</span>
            <input type="checkbox" data-testid="p11-pack-enabled" checked={packEdit.enabled}
              onChange={(e) => setPackEdit({ ...packEdit, enabled: e.target.checked })} />
          </label>
          <div className="form-actions">
            {packEdit.id ? (
              <HoldConfirmButton className="danger-button pressable hold-confirm" disabled={packBusy} testId="p11-pack-delete" onConfirm={async () => {
                  setPackBusy(true);
                  try { await m9Api.promptPackDelete(packEdit.id!); setPackEdit(null); await refreshOwnPacks(); setToast("已删除"); }
                  catch { setToast("删除没成功，再试一次"); } finally { setPackBusy(false); }
                }}>删除</HoldConfirmButton>
            ) : null}
            <button type="button" className="ghost-button" disabled={packBusy} onClick={() => setPackEdit(null)}>取消</button>
            <button type="button" className="primary-button" data-testid="p11-pack-save" disabled={packBusy}
              onClick={async () => {
                if (!packEdit.name.trim() || !packEdit.content.trim()) { setToast("名称和内容都要填"); return; }
                if (packEdit.scope === "friend" && !packEdit.friendId) { setToast("按朋友生效时请先选一位朋友"); return; }
                setPackBusy(true);
                try {
                  await m9Api.promptPackSave({
                    id: packEdit.id, name: packEdit.name.trim(), content: packEdit.content.trim(),
                    scope: packEdit.scope, friendId: packEdit.scope === "friend" ? packEdit.friendId : null,
                    enabled: packEdit.enabled,
                  });
                  setPackEdit(null);
                  await refreshOwnPacks();
                  setToast("已保存");
                } catch (e) { setToast(String(e)); } finally { setPackBusy(false); }
              }}>{packBusy ? "保存中…" : "保存"}</button>
          </div>
        </Sheet>
      ) : null}

      {confirmRemove ? (
        <Sheet onClose={() => setConfirmRemove(null)} testId="p11-remove-dialog" closeOnMask={false} closeDisabled={removing} title={<>卸载「{confirmRemove.name}」？</>}>
            <p className="form-error">将删除插件文件并恢复原有外观/提示词/表情状态，不影响聊天数据。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={removing} onClick={() => setConfirmRemove(null)}>
                取消
              </button>
              <HoldConfirmButton className="danger-button pressable hold-confirm" disabled={removing} testId="p11-remove-confirm" onConfirm={async () => {
                  if (removing) return;
                  setRemoving(true);
                  let uninstallError: string | null = null;
                  try {
                    await pluginApi.uninstall(confirmRemove.id);
                  } catch (e) {
                    // 后端先删登记再删目录：目录删失败时登记已没，旧实现直接
                    // 返回留幽灵主题/列表。无论成败都清本地残留并刷新对账。
                    uninstallError = String(e);
                  }
                  try { localStorage.removeItem(packVariantKey(confirmRemove.id)); } catch { /* 忽略 */ }
                  window.dispatchEvent(new CustomEvent("xuyu-plugins-changed"));
                  await reconcileThemePacks().catch(() => undefined);
                  setToast(uninstallError ?? "已卸载，入口与样式已移除");
                  setConfirmRemove(null);
                  await refreshInstalled();
                  setRemoving(false);
                }}>
                {removing ? "卸载中…" : "确认卸载"}
              </HoldConfirmButton>
            </div>
        </Sheet>
      ) : null}
    </section>
  );
}
