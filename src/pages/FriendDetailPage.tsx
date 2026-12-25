import { HoldConfirmButton } from "../components/HoldConfirm";
import { Sheet } from "../components/Sheet";
import { ExportScanSheet } from "../components/ExportScanSheet";
import { exportScanNeedsConfirm, type ExportScanReport } from "../lib/export-scan";
import { SegmentedThumb } from "../components/SegmentedThumb";
import { PageSkeleton } from "../components/PageSkeleton";
import { useToast } from "../hooks/useToast";
// P06 朋友详情完整版（M2-B：封面头 / 关系数据 / 专属模型 / ···菜单）。
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "../components/Icon";
import { hideBrokenImg } from "../lib/img-fallback";
import { clampNumStr, formatTokens } from "../lib/num";
import { presetById } from "../data/providerPresets";
import {
  MEMORY_SUMMARY_TOKEN_BUDGET_DEFAULT,
  MEMORY_TOKEN_BUDGET_DEFAULT,
  SETTING_KEYS,
  api,
  parseMemoryTokenBudget,
  parseSummaryTokenBudget,
  socialApi,
  type FriendView,
  type ModelBinding,
  type PersonaInput,
  type ProviderView,
  type RelationStats,
} from "../lib/api";
import {
  m9Api,
  type FriendPackEstimateView,
  type FriendPackSectionsInput,
  type MemoryEntryView,
  type MemoryLayerStatsView,
} from "../lib/api";
import { goBack, navigate, type TabKey } from "../lib/router";
import { navHint } from "../lib/nav-hint";
import {
  isRestingEnabled,
  normalizeRestReply,
  restReplyOverride,
  scheduleOnOverride,
  setRestReplyMode,
  setScheduleOn,
  type RestReplyMode,
} from "../lib/presence";
import { displayName } from "../lib/display";
import { ModelSelect } from "../components/ModelSelect";
import { SelectSheet } from "../components/SelectSheet";
import { PluginSlot } from "../components/PluginSlot";
import { resolveModelWindow, windowSourceLabel, type WindowSource } from "../lib/model-window";
import type { ModelInfo } from "../lib/api";

const REST_REPLY_OPTIONS: Array<[RestReplyMode, string, string]> = [
  ["normal", "正常回复", "休息时段也照常回复"],
  ["sleepy", "困倦简短", "回复变短、带一点睡意"],
  ["offline", "不回复", "消息先留着，在线后再回，不消耗 Token"],
];

type LoadState = "loading" | "ready" | "error";

/** 记忆条目来源文案：可解析原文显示角色+日期+片段（最多 2 条）；
 * 原文已滚出本地缓冲只报条数；手动锚点（category=anchor 且无来源）明示手动。 */
function memorySourceLabel(e: MemoryEntryView): string | null {
  const srcIds = e.srcIds ?? [];
  const sources = e.sources ?? [];
  if (sources.length > 0) {
    const shown = sources.slice(0, 2).map((s) => {
      const who = s.role === "user" ? "我" : "对方";
      const d = s.ts > 0 ? new Date(s.ts) : null;
      const when = d ? ` ${d.getMonth() + 1}月${d.getDate()}日` : "";
      return `${who}${when}「${s.snippet}」`;
    });
    const rest = srcIds.length - shown.length;
    return `来源：${shown.join("；")}${rest > 0 ? `；等 ${srcIds.length} 条来源` : ""}`;
  }
  if (srcIds.length > 0) return `来源：${srcIds.length} 条对话原文（已滚出本地缓冲）`;
  if (e.category === "anchor") return "来源：手动添加";
  return null;
}

const PERSONA_FIELD_LABELS: Record<keyof PersonaInput["fields"], string> = {
  personality: "性格",
  background: "背景",
  speaking: "说话方式",
  relation: "关系定位",
  bottomLine: "底线",
};

interface FriendDetailPageProps {
  parentTab: TabKey;
  friendId: string;
}

export function FriendDetailPage({ parentTab, friendId }: FriendDetailPageProps) {
  const [state, setState] = useState<LoadState>("loading");
  const [view, setView] = useState<FriendView | null>(null);
  const [binding, setBinding] = useState<ModelBinding | null>(null);
  const [bindingOpen, setBindingOpen] = useState(false);
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [pick, setPick] = useState<{
    providerId: string;
    model: string;
    contextWindow: string;
    contextWindowSource: WindowSource | null;
    windowManual: boolean;
    models: ModelInfo[];
  }>({
    providerId: "",
    model: "",
    contextWindow: "",
    contextWindowSource: null,
    windowManual: false,
    models: [],
  });
  const [bindError, setBindError] = useState<string | null>(null);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [stats, setStats] = useState<RelationStats | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<"clear" | "delete" | null>(null);
  const [toast, setToast] = useToast();
  const [personaFull, setPersonaFull] = useState(false);
  const [flags, setFlags] = useState<{ pinned: boolean; muted: boolean }>({ pinned: false, muted: false });
  // 作息总开关 + 休息时回复子设置：后端 schedule 为准，详情切换即写后端；
  // 初值用存量 localStorage 显式值即时呈现，加载后以后端校准并迁移存量。
  const [scheduleOn, setScheduleOnState] = useState(() => scheduleOnOverride(friendId) ?? true);
  const [restMode, setRestModeState] = useState<RestReplyMode>(() => restReplyOverride(friendId) ?? "normal");
  const [groupOpen, setGroupOpen] = useState(false);
  const [groupDraft, setGroupDraft] = useState("");
  const [groupOptions, setGroupOptions] = useState<string[]>([]);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryLayersOpen, setMemoryLayersOpen] = useState(false); // 记忆三层明细默认折叠（高级）
  const [exportOpen, setExportOpen] = useState(false);
  const [exportScope, setExportScope] = useState({ profile: true, chat: true, moments: true, stats: true });
  const [exporting, setExporting] = useState(false);
  // M9⑩：单朋友包格式（.xuyu 可加密 / JSON 明文）与可选密码、预计大小
  const [packFormat, setPackFormat] = useState<"xuyu" | "json" | "card">("xuyu"); // 导出唯一抽屉三格式，角色卡为高级格式
  const [packPw, setPackPw] = useState("");
  const [packPw2, setPackPw2] = useState("");
  const [packEstimate, setPackEstimate] = useState<FriendPackEstimateView | null>(null);
  const [exportingCard, setExportingCard] = useState(false);
  // 导出前扫描命中待确认（不静默删改）：确认后带 scanConfirmed 原样导出
  const [scanPending, setScanPending] = useState<{ report: ExportScanReport; kind: "pack" | "card" } | null>(null);
  const [groupSaving, setGroupSaving] = useState(false);
  const [bindingSaving, setBindingSaving] = useState(false);
  // 批次C：拍一拍后缀行 + 预设 chips（schedule.patSuffix 后端为准）
  const [patOpen, setPatOpen] = useState(false);
  const [patDraft, setPatDraft] = useState("");
  const [patSaving, setPatSaving] = useState(false);
  // 定版 sheet-pat 含「拍自己时」：与编辑资料同源 settings me.pat_suffix
  const [selfPatDraft, setSelfPatDraft] = useState("");
  // 批次C：记忆抽屉分层明细（memory_stats / memory_entries 真数据）
  const [memStats, setMemStats] = useState<MemoryLayerStatsView | null>(null);
  // 记忆三层注入预算（settings memory.token_budget，默认 600、200–2000）+
  // 摘要上限（settings memory.summary_token_budget，默认 200、0–1000）：
  // 抽屉/记忆行文案与注入合计分母读设置值，不写死。
  const [memoryBudget, setMemoryBudget] = useState(MEMORY_TOKEN_BUDGET_DEFAULT);
  const [summaryBudget, setSummaryBudget] = useState(MEMORY_SUMMARY_TOKEN_BUDGET_DEFAULT);
  const [memEntries, setMemEntries] = useState<MemoryEntryView[] | null>(null);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [editEntryDraft, setEditEntryDraft] = useState("");
  const [anchorDraft, setAnchorDraft] = useState("");
  const [memBusy, setMemBusy] = useState(false);
  const [memClearConfirm, setMemClearConfirm] = useState(false);
  const [memLoadError, setMemLoadError] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [providersLoadError, setProvidersLoadError] = useState(false);

  // M9⑩：导出弹层打开时按勾选范围估大小（后端 friend_pack_estimate）
  useEffect(() => {
    if (!exportOpen || !friendId) return;
    const sections: FriendPackSectionsInput = {
      persona: exportScope.profile, // 世界书随人设一并导出（原独立勾选无独立效果，已删）
      chat: exportScope.chat,
      memories: exportScope.stats,
      moments: exportScope.moments,
    };
    let alive = true;
    m9Api.friendPackEstimate(friendId, sections)
      .then((v) => { if (alive) setPackEstimate(v); })
      .catch(() => { if (alive) setPackEstimate(null); });
    return () => { alive = false; };
  }, [exportOpen, exportScope, friendId]);

  // 人设简介摘要（M2-B）：结构化取背景/性格，自由文本取全文。
  const personaSummary = useMemo(() => {
    const p = view?.full.persona;
    if (!p) return "";
    return p.mode === "structured"
      ? [p.fields.background, p.fields.personality].filter(Boolean).join(" · ")
      : p.text;
  }, [view]);

  // 作息写后端（schedule JSON 随 friend_save 落库、进备份；localStorage 同步镜像）
  const persistSchedule = useCallback(
    async (base: FriendView, patch: { enabled?: boolean; restReply?: string; patSuffix?: string }) => {
      const f = base.full;
      try {
        const saved = await api.friendSave({
          id: f.id,
          name: f.name,
          remark: f.remark,
          avatar: f.avatarPath,
          cover: f.coverPath,
          signature: f.signature,
          gender: f.gender,
          age: f.age,
          birthday: f.birthday,
          region: f.region,
          tags: f.tags,
          groupName: f.groupName,
          persona: f.persona,
          schedule: {
            ...f.schedule,
            enabled: patch.enabled ?? f.schedule.enabled ?? true,
            restReply: patch.restReply ?? f.schedule.restReply ?? "normal",
            patSuffix: patch.patSuffix ?? f.schedule.patSuffix ?? "",
          },
        });
        setView((cur) => (cur ? { ...cur, full: saved.full } : cur));
        return true;
      } catch {
        setToast("作息设置保存失败，请重试");
        return false;
      }
    },
    [],
  );

  const reload = useCallback(async () => {
    setState("loading");
    try {
      const v = await api.friendGet(friendId);
      if (!v) {
        setState("error");
        return;
      }
      // 作息以后端为准；存量 localStorage 显式值不一致时迁移回写后端
      {
        const backendOn = v.full.schedule.enabled ?? true;
        const backendRest = normalizeRestReply(v.full.schedule.restReply);
        const on = scheduleOnOverride(friendId) ?? backendOn;
        const rest = restReplyOverride(friendId) ?? backendRest;
        setScheduleOnState(on);
        setRestModeState(rest);
        setScheduleOn(friendId, on);
        setRestReplyMode(friendId, rest);
        if (on !== backendOn || rest !== backendRest) {
          void persistSchedule(v, { enabled: on, restReply: rest });
        }
      }
      setView(v);
      setBinding(v.modelBinding);
      // 已绑定行要显示服务商名：进页即拉服务商列表（此前只在点「更换」时拉，
      // 首屏 providers 为空，providerName 回退把 UUID 直接露在界面上）
      api.providerList().then(setProviders).catch(() => undefined);
      socialApi.relationStats(friendId).then(setStats).catch(() => undefined);
      // 记忆行副文案：核心锚点条数 + 本轮注入量（后端 memory_stats）
      if (typeof m9Api.memoryStats === "function") {
        m9Api.memoryStats(friendId).then(setMemStats).catch(() => undefined);
      }
      if (typeof api.settingGet === "function") {
        api.settingGet(SETTING_KEYS.memoryTokenBudget)
          .then((v) => setMemoryBudget(parseMemoryTokenBudget(v)))
          .catch(() => undefined);
        api.settingGet(SETTING_KEYS.summaryTokenBudget)
          .then((v) => setSummaryBudget(parseSummaryTokenBudget(v)))
          .catch(() => undefined);
      }
      socialApi
        .conversationList()
        .then((list) => {
          const mine = list.find((c) => c.friendId === friendId);
          if (mine) setFlags({ pinned: mine.pinned, muted: mine.muted });
        })
        .catch(() => undefined);
      setState("ready");
    } catch {
      setState("error");
    }
  }, [friendId, persistSchedule]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const openBinding = async () => {
    setBindError(null);
    let loadFailed = false;
    const list = await api.providerList().catch(() => { loadFailed = true; return [] as ProviderView[]; });
    setProvidersLoadError(loadFailed);
    setProviders(list);
    const first = list[0];
    setPick({
      providerId: binding?.providerId ?? first?.id ?? "",
      model: binding?.model ?? first?.model ?? "",
      contextWindow: binding?.contextWindow != null ? String(binding.contextWindow) : "",
      contextWindowSource: binding?.contextWindow != null ? "stored" : null,
      windowManual: false,
      models: [],
    });
    setBindingOpen(true);
  };

  const fetchModels = async () => {
    if (!pick.providerId || fetchingModels) return;
    const providerId = pick.providerId;
    setFetchingModels(true);
    try {
      // 用该服务商已存 Key 拉模型列表（用户主动动作；结果刷新连接状态）
      const result = await api.providerTest(providerId);
      if (!result.ok) setBindError(result.errorDetail ?? "拉取模型列表失败");
      // 1.0.18：保留 ModelInfo 窗口标注（不再降为 id 数组）；当前模型即时回填
      // （标注 > 内置表），手填/已保存覆盖不被覆盖；拉取期间切服务商不串。
      setPick((p) => {
        if (p.providerId !== providerId) return p;
        if (p.windowManual || p.contextWindowSource === "stored") return { ...p, models: result.models };
        const chosen = result.models.find((m) => m.id === p.model.trim());
        const resolved = resolveModelWindow({ model: p.model.trim(), declared: chosen?.contextWindow });
        return {
          ...p,
          models: result.models,
          contextWindow: resolved.window != null ? String(resolved.window) : "",
          contextWindowSource: resolved.source,
        };
      });
    } catch (e) {
      setBindError(String(e));
    } finally {
      setFetchingModels(false);
    }
  };

  const saveBinding = async () => {
    if (bindingSaving) return;
    if (!pick.providerId) {
      setBindError("请先添加并选择一个模型服务商");
      return;
    }
    if (!pick.model.trim()) {
      setBindError("请填写或选择模型名");
      return;
    }
    // M5 修复轮 P0-1：统一 camelCase 口径（与 Rust ModelBinding rename_all 对齐，兼容旧 snake_case 读取）
    const payload = {
      providerId: pick.providerId,
      model: pick.model.trim(),
      contextWindow: pick.contextWindow.trim() ? Number(pick.contextWindow.trim()) : null,
    };
    setBindingSaving(true);
    try {
      await api.friendBindModel(friendId, JSON.stringify(payload));
      setBinding({ providerId: payload.providerId, model: payload.model, contextWindow: payload.contextWindow });
      setBindingOpen(false);
    } catch (e) {
      setBindError(String(e));
    } finally {
      setBindingSaving(false);
    }
  };

  // 界面永不露内部 ID：服务商被删/列表未到时用中性文案，不回退 UUID
  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? "已绑定服务商";

  // 拍一拍后缀保存：写后端 schedule.patSuffix + 聊天页本地镜像同步
  const savePat = async () => {
    if (!view || patSaving) return;
    setPatSaving(true);
    try {
      const ok = await persistSchedule(view, { patSuffix: patDraft.trim() });
      if (!ok) return; // 失败不关抽屉、不报假成功，草稿保留可重试
      try {
        localStorage.setItem(`xuyu.chat.patSuffix.${friendId}`, patDraft.trim());
      } catch { /* 镜像失败以后端为准 */ }
      if (typeof api.settingSet === "function") {
        try {
          await api.settingSet("me.pat_suffix", selfPatDraft.trim());
        } catch {
          setToast("朋友后缀已保存，但「拍自己」后缀保存失败，请重试");
          return;
        }
      }
      setPatOpen(false);
      setToast("拍一拍后缀已保存");
    } finally {
      setPatSaving(false);
    }
  };

  // 记忆抽屉打开：拉三层条数/注入量 + 逐条明细（权重=importance）
  const openMemory = () => {
    setMemoryOpen(true);
    setMemClearConfirm(false);
    setEditingEntryId(null);
    if (typeof m9Api.memoryStats === "function") {
      m9Api.memoryStats(friendId).then(setMemStats).catch(() => undefined);
    }
    if (typeof api.settingGet === "function") {
      api.settingGet(SETTING_KEYS.memoryTokenBudget)
        .then((v) => setMemoryBudget(parseMemoryTokenBudget(v)))
        .catch(() => undefined);
      api.settingGet(SETTING_KEYS.summaryTokenBudget)
        .then((v) => setSummaryBudget(parseSummaryTokenBudget(v)))
        .catch(() => undefined);
    }
    setMemLoadError(false);
    if (typeof m9Api.memoryEntries === "function") {
      m9Api.memoryEntries(friendId).then(setMemEntries).catch(() => { setMemEntries([]); setMemLoadError(true); });
    } else {
      setMemEntries([]);
    }
    socialApi.relationStats(friendId).then(setStats).catch(() => undefined);
  };

  const refreshMemory = async () => {
    const [st, entries] = await Promise.all([
      m9Api.memoryStats(friendId).catch(() => null),
      m9Api.memoryEntries(friendId).catch(() => [] as MemoryEntryView[]),
    ]);
    if (st) setMemStats(st);
    setMemEntries(entries);
    socialApi.relationStats(friendId).then(setStats).catch(() => undefined);
  };

  const openGroup = () => {
    setGroupDraft(view?.full.groupName ?? "");
    setGroupOpen(true);
    // 现有分组供点选（读取失败只保留手填，不阻塞）
    if (typeof api.friendList === "function") {
      void api
        .friendList()
        .then((list) =>
          setGroupOptions(Array.from(new Set(list.map((f) => f.groupName?.trim()).filter((g): g is string => Boolean(g))))),
        )
        .catch(() => undefined);
    }
  };

  const saveGroup = async () => {
    if (groupSaving) return;
    setGroupSaving(true);
    const next = groupDraft.trim() || null;
    try {
      await api.friendSetGroup(friendId, next);
      setView((v) => (v ? { ...v, full: { ...v.full, groupName: next } } : v));
      setGroupOpen(false);
      setToast(next ? `已移到分组「${next}」` : "已移到「未分组」");
    } catch (e) {
      setToast(`分组保存失败：${String(e)}`);
    } finally {
      setGroupSaving(false);
    }
  };

  /**
   * 每角色导出数据（区别于导出角色卡）：M9⑩ 后端 .xuyu 单朋友包（可选密码加密）/JSON，
   * 只含这位朋友，绝不含 API Key。格式 / 加密 / 预计大小走后端 friend_pack_*。
   */
  const doExportData = async (scanConfirmed = false) => {
    if (!view || exporting) return;
    if (packPw && packPw.length < 6) { setToast("密码至少 6 位，或留空不加密"); return; }
    if (packPw && packPw !== packPw2) { setToast("两次输入的密码不一致"); return; }
    setExporting(true);
    try {
      const sections: FriendPackSectionsInput = {
        persona: exportScope.profile, // 世界书随人设一并导出（原独立勾选无独立效果，已删）
        chat: exportScope.chat,
        memories: exportScope.stats,
        moments: exportScope.moments,
      };
      // 导出前扫描：无命中直出；有命中弹确认抽屉，不静默删改原文。
      // 预扫干净与确认命中都传 scanConfirmed=true 消双扫（后端只兜底未预扫调用方）。
      if (!scanConfirmed) {
        const report = await m9Api.friendPackScan(friendId, sections, packFormat !== "json");
        if (exportScanNeedsConfirm(report)) {
          setScanPending({ report, kind: "pack" });
          return;
        }
      }
      const res = await m9Api.friendPackExport(friendId, sections, packPw || null, packFormat === "card" ? "json" : packFormat, true);
      if (!res.b64) {
        // 大包流式落盘、b64 为空：不分享/下载空文件，只报已存路径
        setToast(`数据包较大，已保存：${res.savedPath}`);
        setExportOpen(false);
        return;
      }
      const bin = Uint8Array.from(atob(res.b64), (c) => c.charCodeAt(0));
      const mime = packFormat === "xuyu" ? "application/octet-stream" : "application/json";
      const file = new File([bin], res.fileName, { type: mime });
      const nav = navigator as Navigator & {
        canShare?: (d: { files: File[] }) => boolean;
        share?: (d: { files: File[]; title?: string }) => Promise<void>;
      };
      if (nav.canShare?.({ files: [file] }) && nav.share) {
        await nav.share({ files: [file], title: "絮语朋友数据" });
        setToast(`已调起系统分享（${res.encrypted ? "已加密" : "未加密"}，不含 API Key）`);
      } else if (typeof URL.createObjectURL === "function") {
        const url = URL.createObjectURL(file);
        const a = document.createElement("a");
        a.href = url;
        a.download = res.fileName;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setToast(`已导出 ${res.fileName}（${res.encrypted ? "已加密" : "未加密"}，不含 API Key）`);
      } else {
        setToast(`已保存：${res.savedPath}`);
      }
      setExportOpen(false);
    } catch (e) {
      setToast(`导出失败：${String(e)}`);
    } finally {
      setExporting(false);
    }
  };

  /** 导出角色卡（区别于导出数据）：只含人设/开场白/世界书，适合分享；不含聊天/记忆/密钥。 */
  const doExportCard = async (scanConfirmed = false) => {
    if (exportingCard) return;
    setExportingCard(true);
    try {
      // 导出前扫描：无命中直出；有命中弹确认抽屉，不静默删改原文（消双扫同上）。
      if (!scanConfirmed) {
        const report = await api.charaExportScan(friendId);
        if (exportScanNeedsConfirm(report)) {
          setScanPending({ report, kind: "card" });
          return;
        }
      }
      const json = await api.charaExport(friendId, true);
      const blob = new Blob([json], { type: "application/json" });
      const file = new File([blob], "xuyu-character.card.json", { type: "application/json" });
      const nav = navigator as Navigator & {
        canShare?: (d: { files: File[] }) => boolean;
        share?: (d: { files: File[]; title?: string }) => Promise<void>;
      };
      if (nav.canShare?.({ files: [file] }) && nav.share) {
        await nav.share({ files: [file], title: "絮语角色卡" });
        setToast("已调起系统分享（角色卡 V2，不含聊天与密钥）");
      } else if (typeof URL.createObjectURL === "function") {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setToast("已导出角色卡 JSON（不含聊天与密钥）");
      } else if (navigator.clipboard) {
        await navigator.clipboard.writeText(json);
        setToast("已复制角色卡 V2 JSON 到剪贴板");
      } else {
        setToast("当前环境不支持分享/下载/复制");
      }
      setExportOpen(false);
    } catch (e) {
      setToast(`导出角色卡失败：${String(e)}`);
    } finally {
      setExportingCard(false);
    }
  };

  const resting = view
    ? isRestingEnabled(scheduleOn, {
        wakeStart: view.full.schedule?.start ?? "08:00",
        wakeEnd: view.full.schedule?.end ?? "22:00",
      })
    : false;
  const patSuffix = view?.full.schedule?.patSuffix ?? "";

  return (
    <section className="secondary-page page-push" data-testid="secondary-P06" data-page-id="P06">
      <div className="page-scroll" data-testid="secondary-scroll-P06">
        {/* 透明顶栏叠封面（定版 P06）：无标题、白图标、随滚常驻于封面之上 */}
        <header className="detail-topbar" data-testid="secondary-header-P06">
          <button
            type="button"
            className="icon-button detail-topbar__btn"
            aria-label="返回"
            data-testid="back-button"
            onClick={() => goBack(parentTab)}
          >
            <Icon name="chevron-left" size={22} />
          </button>
          <span className="detail-topbar__spacer" />
          <button
            type="button"
            className="icon-button detail-topbar__btn"
            aria-label="更多操作"
            data-testid="p06-more"
            onClick={() => setMenuOpen(true)}
          >
            <Icon name="more-horizontal" size={22} />
          </button>
        </header>
        {state === "loading" ? (
          <PageSkeleton variant="friend-detail" testId="p06-loading" />
        ) : null}

        {state === "error" ? (
          <div className="state-card" data-testid="p06-error">
            <Icon name="circle-alert" size={28} />
            <p>朋友不存在或加载失败</p>
            <button type="button" className="ghost-button" onClick={() => void reload()}>
              重试
            </button>
          </div>
        ) : null}

        {state === "ready" && view ? (
          <div data-testid="p06-profile">
            {/* 封面头（定版）：170 封面 + 76 圆角20 头像左对齐压边 30 */}
            <div className="detail-cover" data-testid="p06-cover">
              <div className="detail-cover__media" aria-hidden="true">
                {view.full.coverPath ? (
                  <img src={view.full.coverPath} alt="" className="detail-cover__img" onError={hideBrokenImg} />
                ) : null}
              </div>
              <div className="detail-cover__body">
                {view.full.avatarPath ? (
                  <img src={view.full.avatarPath} alt={displayName(view.full)} className="detail-cover__avatar" onError={hideBrokenImg} />
                ) : (
                  <span className="detail-cover__avatar detail-cover__avatar--placeholder" aria-hidden="true">
                    {view.full.name.slice(0, 1)}
                  </span>
                )}
                <h1 className="detail-cover__name" data-testid="p06-name">
                  {displayName(view.full)}
                  <span
                    className={`status-dot ${resting ? "" : "status-dot--ok"}`}
                    data-testid="p06-status"
                    role="img"
                    aria-label={resting ? "休息中" : "在线"}
                  />
                </h1>
                {view.full.remark?.trim() && view.full.remark.trim() !== view.full.name ? (
                  <p className="detail-cover__sign" data-testid="p06-net-name">网名 · {view.full.name}</p>
                ) : null}
                {view.full.signature ? (
                  <p className="detail-cover__sign" data-testid="p06-signature">
                    {view.full.signature}
                  </p>
                ) : null}
                {view.full.tags.length > 0 ? (
                  <div className="detail-cover__tags">
                    {view.full.tags.map((t) => (
                      <span className="tag-chip" key={t}>
                        {t}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>

            {/* 双钮（定版顺序：发消息 / 编辑朋友） */}
            <div className="detail-btnrow">
              <button
                type="button"
                className="primary-button"
                onClick={() => navigate(`/chat/${friendId}`)}
                data-testid="p06-message"
              >
                发消息
              </button>
              <button
                type="button"
                className="ghost-button"
                onClick={() => navigate(`/friend-edit/${friendId}`)}
                data-testid="p06-edit"
              >
                编辑朋友
              </button>
            </div>

            {/* 三格统计（定版：往来消息 / 相识天数 / 累计 Token） */}
            <div className="relation-row" data-testid="p06-relation">
              <div className="relation-cell">
                <span className="relation-cell__num">{(stats?.messageCount ?? 0).toLocaleString("zh-CN")}</span>
                <span className="relation-cell__label">往来消息</span>
              </div>
              <div className="relation-cell">
                <span className="relation-cell__num">{stats?.daysSinceMet ?? 0} 天</span>
                <span className="relation-cell__label">相识天数</span>
              </div>
              <div className="relation-cell">
                <span className="relation-cell__num">{formatTokens(stats?.totalTokens ?? 0)}</span>
                <span className="relation-cell__label">累计 Token</span>
              </div>
            </div>

            {/* 设置行组（定版顺序） */}
            <div className="detail-actions detail-actions--switches">
              <button
                type="button"
                className="switch-row switch-row--link pressable"
                data-testid={binding ? "p06-bound" : "p06-unbound"}
                onClick={() => void openBinding()}
              >
                <span>
                  绑定模型
                  <small>每位朋友单独绑定，没有全局默认</small>
                </span>
                <span className="row-value">
                  {binding
                    ? `${providerName(binding.providerId)} / ${binding.model ?? "未选模型"}${(() => { const r = resolveModelWindow({ model: binding.model, stored: binding.contextWindow ?? providers.find((x) => x.id === binding.providerId)?.contextWindow }); return r.window ? `（上下文 ${formatTokens(r.window)} · ${windowSourceLabel(r.source)}）` : "（窗口未知）"; })()}`
                    : "未绑定"}
                </span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
              <button
                type="button"
                className="switch-row switch-row--link pressable"
                data-testid="p06-pat-row"
                onClick={() => {
                  setPatDraft(patSuffix);
                  if (typeof api.settingGet === "function") void api.settingGet("me.pat_suffix").then((v) => setSelfPatDraft(v ?? "")).catch(() => undefined);
                  setPatOpen(true);
                }}
              >
                <span>
                  拍一拍后缀
                  <small>聊天里双击头像拍一拍，单击头像看详情</small>
                </span>
                <span className="row-value">{patSuffix || "无后缀"}</span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
              <button type="button" className="switch-row switch-row--link pressable" data-testid="p06-group-row" onClick={openGroup}>
                <span>
                  分组
                  <small>点按切换或新建分组，通讯录立即同步</small>
                </span>
                <span className="row-value">{view.full.groupName?.trim() || "未分组"}</span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
              <button
                type="button"
                className="switch-row switch-row--link pressable"
                data-testid="p06-moments"
                onClick={() => navigate(`/moment-list/${friendId}`)}
              >
                <span>他的动态</span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
              <button
                type="button"
                className="switch-row switch-row--link pressable"
                data-testid="p06-memory-row"
                onClick={openMemory}
              >
                <span>
                  记忆
                  <small>
                    {memStats
                      ? `核心锚点 ${memStats.anchorCount} 条 · 本轮注入 ${memStats.lastInjectTokens} / ${memoryBudget + summaryBudget} Token`
                      : `${stats?.memoryCount ?? 0} 条`}
                  </small>
                </span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
              <label className="switch-row toggle" data-testid="p06-schedule-row">
                <span>
                  作息
                  <small>
                    {scheduleOn
                      ? `开启：${view.full.schedule?.end ?? "22:00"}–${view.full.schedule?.start ?? "08:00"} 休息，灰点时按休息时回复设置`
                      : "关闭：没有作息，随时都能聊，恒绿点"}
                  </small>
                </span>
                <input
                  type="checkbox"
                  aria-label="作息总开关"
                  checked={scheduleOn}
                  data-testid="p06-schedule-toggle"
                  onChange={(e) => {
                    setScheduleOn(friendId, e.target.checked);
                    setScheduleOnState(e.target.checked);
                    if (view) void persistSchedule(view, { enabled: e.target.checked });
                  }}
                />
              </label>
              {scheduleOn ? (
                <button
                  type="button"
                  className="switch-row switch-row--link pressable"
                  data-testid="p06-rest-reply-row"
                  onClick={() => navigate(`/friend-edit/${friendId}`)}
                >
                  <span>
                    休息时回复
                    <small>作息的子设置 · 点按去编辑里改时段与回复方式</small>
                  </span>
                  <span className="row-value">
                    {view.full.schedule?.end ?? "22:00"}–{view.full.schedule?.start ?? "08:00"} ·{" "}
                    {REST_REPLY_OPTIONS.find(([m]) => m === restMode)?.[1] ?? "正常回复"}
                  </span>
                  <Icon name="chevron-right" size={18} className="entry-row__chevron" />
                </button>
              ) : null}
              <label className="switch-row toggle" data-testid="p06-pin-row">
                <span>置顶会话</span>
                <input
                  type="checkbox"
                  aria-label="置顶会话"
                  checked={flags.pinned}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setFlags((f) => ({ ...f, pinned: next }));
                    void socialApi.conversationSetFlags(friendId, next, null).catch(() => {
                      setFlags((f) => ({ ...f, pinned: !next }));
                      setToast("置顶没成功，再试一次");
                    });
                  }}
                />
              </label>
              <label className="switch-row toggle" data-testid="p06-mute-row">
                <span>消息免打扰</span>
                <input
                  type="checkbox"
                  aria-label="消息免打扰"
                  checked={flags.muted}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setFlags((f) => ({ ...f, muted: next }));
                    void socialApi.conversationSetFlags(friendId, null, next).catch(() => {
                      setFlags((f) => ({ ...f, muted: !next }));
                      setToast("免打扰没成功，再试一次");
                    });
                  }}
                />
              </label>
              <button
                type="button"
                className="switch-row switch-row--link pressable"
                data-testid="p06-clear-row"
                onClick={() => setConfirmAction("clear")}
              >
                <span className="row-danger-label">清空聊天记录</span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
            </div>

            {/* 插件宿主：朋友详情槽 */}
            <PluginSlot id="friend.detail" friendId={friendId} />

            {/* 人设摘要卡（定版末位；空人设也保留卡与下一步指引） */}
              <div className="persona-card" data-testid="p06-persona">
                <div className="persona-card__head">
                  <span className="persona-card__title">人设摘要</span>
                  <button
                    type="button"
                    className="ghost-button ghost-button--sm"
                    data-testid="p06-persona-toggle"
                    aria-expanded={personaFull}
                    onClick={() => setPersonaFull((v) => !v)}
                  >
                    {personaFull ? "收起" : "查看完整"}
                  </button>
                </div>
                <p className="persona-card__text">
                  {!personaSummary
                    ? "还没有人设摘要，去「编辑朋友」补充性格与背景。"
                    : personaSummary.length > 48 && !personaFull
                      ? `${personaSummary.slice(0, 48)}…`
                      : personaSummary}
                </p>
                {personaFull ? (
                  <div className="persona-full" data-testid="p06-persona-full">
                    {view.full.persona.mode === "structured" ? (
                      <>
                        {(Object.entries(PERSONA_FIELD_LABELS) as [keyof PersonaInput["fields"], string][])
                          .filter(([k]) => Boolean(view.full.persona.fields[k]))
                          .map(([k, label]) => (
                            <div className="persona-full__row" key={k}>
                              <span className="persona-full__label">{label}</span>
                              <span className="persona-full__value">{view.full.persona.fields[k]}</span>
                            </div>
                          ))}
                        {view.full.persona.greeting ? (
                          <div className="persona-full__row">
                            <span className="persona-full__label">开场白</span>
                            <span className="persona-full__value">{view.full.persona.greeting}</span>
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="persona-full__row">
                        <span className="persona-full__value">{view.full.persona.text}</span>
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
          </div>
        ) : null}
      </div>

      {/* ··· 菜单（M2-B）：编辑人设 / 清空会话 / 删除朋友（UI 重做轮：条件渲染，去掉 display 开关） */}
      {menuOpen ? (
        <Sheet onClose={() => setMenuOpen(false)} title={<>朋友操作</>}>
          <div className="leave-actions">
            <button
              type="button"
              className="ghost-button"
              onClick={() => {
                setMenuOpen(false);
                navigate(`/friend-edit/${friendId}`);
              }}
            >
              编辑朋友
              <small className="menu-item__hint">网名、备注、人设、作息与分组</small>
            </button>
            <button
              type="button"
              className="ghost-button"
              data-testid="p06-menu-group"
              onClick={() => {
                setMenuOpen(false);
                openGroup();
              }}
            >
              设置分组
              <small className="menu-item__hint">当前「{view?.full.groupName?.trim() || "未分组"}」，可切换或新建</small>
            </button>
            <button
              type="button"
              className="ghost-button pressable"
              data-testid="p06-menu-export"
              onClick={() => {
                setMenuOpen(false);
                setExportOpen(true);
              }}
            >
              导出
              <small className="menu-item__hint">唯一导出处：数据包 / JSON / 角色卡 V2（高级）</small>
            </button>
            <button
              type="button"
              className="ghost-button"
              data-testid="p06-chat-bg"
              onClick={() => {
                setMenuOpen(false);
                navHint.appearanceFriend = friendId;
                navigate("/appearance");
              }}
            >
              聊天背景
            </button>
            <button
              type="button"
              className="danger-button"
              data-testid="p06-menu-clear"
              onClick={() => {
                setMenuOpen(false);
                setConfirmAction("clear");
              }}
            >
              清空聊天记录
            </button>
            <button
              type="button"
              className="danger-button"
              data-testid="p06-menu-delete"
              onClick={() => {
                setMenuOpen(false);
                setConfirmAction("delete");
              }}
            >
              删除朋友
            </button>
            <button type="button" className="ghost-button" onClick={() => setMenuOpen(false)}>
              取消
            </button>
          </div>
        </Sheet>
      ) : null}

      {confirmAction ? (
        <Sheet onClose={() => setConfirmAction(null)} closeOnMask={false} closeDisabled={confirmBusy} title={<>{confirmAction === "clear" ? "清空聊天记录？" : "删除这位朋友？"}</>}>
            <p className="form-error">
              {confirmAction === "clear"
                ? "与这位朋友的对话会被删除，朋友人设与记忆保留。上下文占用随之归零。"
                : "人设、记忆、聊天记录与他的动态会一并删除，无法恢复。建议先把这位朋友的数据单独导出留底。"}
            </p>
            {confirmAction === "delete" ? (
              <button
                type="button"
                className="ghost-button"
                data-testid="p06-delete-export-first"
                onClick={() => {
                  setConfirmAction(null);
                  setExportOpen(true);
                }}
              >
                先导出他的数据
              </button>
            ) : null}
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={confirmBusy} onClick={() => setConfirmAction(null)}>
                取消
              </button>
              <HoldConfirmButton className="danger-button hold-confirm" disabled={confirmBusy} testId="p06-confirm-yes" onConfirm={async () => {
                  if (confirmBusy) return;
                  const action = confirmAction;
                  setConfirmBusy(true);
                  try {
                    if (action === "clear") {
                      await socialApi.conversationClear(friendId);
                      setConfirmAction(null);
                      setToast("已清空会话");
                    } else {
                      await api.friendDelete(friendId);
                      goBack("contacts");
                      return;
                    }
                  } catch (e) {
                    setToast(String(e));
                  } finally {
                    setConfirmBusy(false);
                  }
                }}>
                {confirmBusy ? "处理中…" : confirmAction === "clear" ? "确认清空" : "确认删除"}
              </HoldConfirmButton>
            </div>
        </Sheet>
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="p06-toast">
          {toast}
        </div>
      ) : null}

      {groupOpen ? (
        <Sheet onClose={() => setGroupOpen(false)} testId="p06-group-sheet" closeDisabled={groupSaving} title={<>分组</>}>
          <p className="hint-line">一位朋友只在一个分组；切换或新建后通讯录立即同步。留空为未分组。</p>
          <div className="group-chip-row" role="group" aria-label="选择分组">
            {groupOptions.map((g) => (
              <button
                key={g}
                type="button"
                className={`friend-chip ${groupDraft === g ? "friend-chip--active" : ""}`}
                data-testid={`p06-group-chip-${g}`}
                aria-pressed={groupDraft === g}
                onClick={() => setGroupDraft(g)}
              >
                {g}
              </button>
            ))}
            <button
              type="button"
              className={`friend-chip ${groupDraft === "" ? "friend-chip--active" : ""}`}
              data-testid="p06-group-chip-default"
              aria-pressed={groupDraft === ""}
              onClick={() => setGroupDraft("")}
            >
              未分组
            </button>
          </div>
          <input
            className="text-input"
            placeholder="分组名（留空为未分组）"
            aria-label="分组名"
            data-testid="p06-group-input"
            maxLength={20}
            value={groupDraft}
            onChange={(e) => setGroupDraft(e.target.value)}
          />
          <div className="form-actions">
            <button type="button" className="ghost-button" disabled={groupSaving} onClick={() => setGroupOpen(false)}>
              取消
            </button>
            <button type="button" className="primary-button" data-testid="p06-group-save" disabled={groupSaving} onClick={() => void saveGroup()}>
              {groupSaving ? "保存中…" : "保存分组"}
            </button>
          </div>
        </Sheet>
      ) : null}

      {patOpen ? (
        <Sheet onClose={() => setPatOpen(false)} testId="p06-pat-sheet" closeDisabled={patSaving} title={<>拍一拍后缀</>}>
          <label className="field">
            <span className="field__label">拍{view ? displayName(view.full) : ""}时</span>
            <input
              className="field__input"
              value={patDraft}
              maxLength={12}
              placeholder="例如：的肩膀"
              aria-label="拍一拍后缀"
              data-testid="p06-pat-input"
              onChange={(e) => setPatDraft(e.target.value)}
            />
            <span className="hint-line" data-testid="p06-pat-preview">
              预览：你拍了拍{view ? displayName(view.full) : ""}{patDraft.trim()}。留空则只显示「你拍了拍{view ? displayName(view.full) : ""}」。
            </span>
          </label>
          <div className="group-chip-row" role="group" aria-label="常用后缀">
            {["的肩膀", "的脑袋", "的后背", "的手", ""].map((preset) => (
              <button
                key={preset || "none"}
                type="button"
                className={`friend-chip ${patDraft.trim() === preset ? "friend-chip--active" : ""}`}
                aria-pressed={patDraft.trim() === preset}
                data-testid={`p06-pat-preset-${preset || "none"}`}
                onClick={() => setPatDraft(preset)}
              >
                {preset || "无后缀"}
              </button>
            ))}
          </div>
          <label className="field">
            <span className="field__label">拍自己时</span>
            <input
              className="field__input"
              value={selfPatDraft}
              maxLength={12}
              placeholder="例如：的脑袋"
              aria-label="拍自己时的后缀"
              data-testid="p06-pat-self-input"
              onChange={(e) => setSelfPatDraft(e.target.value)}
            />
            <span className="hint-line">预览：你拍了拍自己{selfPatDraft.trim()}</span>
          </label>
          <div className="form-actions">
            <button type="button" className="ghost-button" disabled={patSaving} onClick={() => setPatOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="primary-button"
              data-testid="p06-pat-save"
              disabled={patSaving}
              onClick={() => void savePat()}
            >
              {patSaving ? "保存中…" : "保存后缀"}
            </button>
          </div>
          <p className="hint-line">聊天里双击头像拍一拍，单击对方头像打开朋友详情、单击自己头像打开「我的」。每位朋友的后缀单独保存。</p>
        </Sheet>
      ) : null}

      {memoryOpen ? (
        <Sheet onClose={() => setMemoryOpen(false)} testId="p06-memory-sheet" tall title={<>记忆</>}>
          <p className="hint-line">
            沿用桌面版 NMAFC 三层衰减，本地运行、不调模型、不耗 Token。每位朋友一份，互不串话。
          </p>
          <p className="hint-line" data-testid="p06-memory-cap">
            每轮注入上限 {memoryBudget} Token（只算记忆三层：核心锚点 / 活跃上下文 / 临时状态，可在设置里调整）。
            人设、世界书、已启用提示词包、最近对话与摘要不占这 {memoryBudget}，另行计入上下文；摘要另有 {summaryBudget} Token 上限（可在设置里调整）。
            超限时先裁临时状态、再裁活跃命中的低权重条，核心锚点最后裁；单条记忆最长 120 字。
          </p>
          {memStats ? (
            <div data-testid="p06-memory-stats">
              <div className="memory-kv"><span>① 核心锚点 · 长期保留</span><b>{memStats.anchorCount} 条</b></div>
              <div className="memory-kv"><span>② 活跃上下文 · 随对话更新</span><b>{memStats.activeCount} 条</b></div>
              <div className="memory-kv"><span>③ 临时状态 · 当下情绪与场景</span><b>{memStats.ephemeralCount} 项</b></div>
              <div className="memory-kv"><span>对话摘要</span><b>{memStats.summaryCount} 条</b></div>
              <div className="memory-kv" data-testid="p06-memory-inject">
                <span>本轮记忆注入合计（含摘要）</span>
                <b>{memStats.lastInjectTokens} / {memoryBudget + summaryBudget} Token</b>
              </div>
            </div>
          ) : (
            <p className="hint-line" data-testid="p06-memory-count">已有 {stats?.memoryCount ?? 0} 条记忆，聊天时按三层衰减自动注入。</p>
          )}
          <div className="accordion" data-testid="p06-accordion-memory-layers">
            <button
              type="button"
              className="fold-header pressable"
              aria-expanded={memoryLayersOpen}
              data-testid="p06-fold-memory-layers"
              onClick={() => setMemoryLayersOpen((v) => !v)}
            >
              记忆三层明细与手动管理（高级）<Icon name="chevron-right" size={16} className="fold-header__chevron" />
            </button>
            {memoryLayersOpen ? (
              <>
          {memLoadError ? (
            <p className="form-error" role="alert">记忆明细读取失败，下方为空不代表没有记忆，关掉重开再试。</p>
          ) : memEntries === null ? (
            <p className="hint-line">正在读取记忆明细…</p>
          ) : memEntries.length === 0 ? (
            <div className="state-card" data-testid="p06-memory-empty">
              <p>还没有记忆</p>
              <p className="state-card__hint">聊得多了，重要的事会被记下来，之后每轮自动带上（上限见上）。</p>
            </div>
          ) : (
            ([0, 1, 2] as const).map((layer) => {
              const rows = memEntries.filter((e) => e.layer === layer);
              const activeRows = rows.filter((e) => !e.superseded).length;
              const layerName = ["核心锚点", "活跃上下文", "临时状态"][layer];
              return (
                <div className="memory-layer" key={layer} data-testid={`p06-memory-layer-${layer}`}>
                  <div className="memory-layer__head">
                    <span>{layerName} · {activeRows} 条{rows.length > activeRows ? `（另有 ${rows.length - activeRows} 条已被替代）` : ""}</span>
                  </div>
                  {rows.length === 0 ? (
                    <p className="hint-line">这一层暂无条目。</p>
                  ) : (
                    rows.map((e) => {
                      const sourceLabel = memorySourceLabel(e);
                      const editing = editingEntryId === e.id;
                      return (
                      <div className="memory-entry" key={e.id} data-testid={`p06-memory-entry-${e.id}`}>
                        <div className="memory-entry__main">
                          {editing ? (
                            <>
                              <textarea
                                className="text-input memory-entry__edit-input"
                                value={editEntryDraft}
                                maxLength={2000}
                                rows={3}
                                aria-label="编辑记忆内容"
                                data-testid={`p06-memory-edit-input-${e.id}`}
                                onChange={(ev) => setEditEntryDraft(ev.target.value)}
                              />
                              <div className="memory-entry__edit-actions">
                                <button
                                  type="button"
                                  className="ghost-button ghost-button--sm"
                                  data-testid={`p06-memory-edit-cancel-${e.id}`}
                                  disabled={memBusy}
                                  onClick={() => setEditingEntryId(null)}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="ghost-button ghost-button--sm"
                                  data-testid={`p06-memory-edit-save-${e.id}`}
                                  disabled={memBusy || !editEntryDraft.trim()}
                                  onClick={async () => {
                                    setMemBusy(true);
                                    try {
                                      const ok = await m9Api.memoryEntryUpdate(friendId, e.id, editEntryDraft.trim());
                                      if (!ok) throw new Error("条目不存在");
                                      setEditingEntryId(null);
                                      await refreshMemory();
                                      setToast("记忆已修改，下一轮按新内容注入");
                                    } catch (err) {
                                      setToast(`修改没成功：${String(err)}`);
                                    } finally {
                                      setMemBusy(false);
                                    }
                                  }}
                                >
                                  保存
                                </button>
                              </div>
                            </>
                          ) : (
                            <>
                              <span className="memory-entry__text">{e.superseded ? `（已被新值替代，不注入）${e.content}` : e.content}</span>
                              {e.title && e.title !== e.content ? (
                                <span className="memory-entry__src" data-testid={`p06-memory-title-${e.id}`}>标题卡：{e.title}</span>
                              ) : null}
                              {sourceLabel ? (
                                <span className="memory-entry__src" data-testid={`p06-memory-src-${e.id}`}>{sourceLabel}</span>
                              ) : null}
                            </>
                          )}
                        </div>
                        <div className="memory-entry__side">
                          <span className="memory-entry__w">
                            权重{e.importance >= 0.75 ? "高" : e.importance >= 0.4 ? "中" : "低"} · {e.importance.toFixed(2)}
                          </span>
                          {!editing ? (
                            <span className="memory-entry__actions">
                              <button
                                type="button"
                                className="ghost-button ghost-button--sm"
                                data-testid={`p06-memory-edit-${e.id}`}
                                disabled={memBusy}
                                onClick={() => {
                                  setEditingEntryId(e.id);
                                  setEditEntryDraft(e.content);
                                }}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                className="ghost-button ghost-button--sm"
                                data-testid={`p06-memory-delete-${e.id}`}
                                disabled={memBusy}
                                onClick={async () => {
                                  setMemBusy(true);
                                  try {
                                    const ok = await m9Api.memoryEntryDelete(friendId, e.id);
                                    if (!ok) throw new Error("条目不存在");
                                    if (editingEntryId === e.id) setEditingEntryId(null);
                                    await refreshMemory();
                                    setToast("已删除这条记忆，不再注入");
                                  } catch {
                                    setToast("删除没成功，再试一次");
                                  } finally {
                                    setMemBusy(false);
                                  }
                                }}
                              >
                                删除
                              </button>
                            </span>
                          ) : null}
                        </div>
                      </div>
                      );
                    })
                  )}
                </div>
              );
            })
          )}
          <div className="memory-add-row">
            <input
              className="text-input"
              value={anchorDraft}
              maxLength={120}
              placeholder="手动添加一条锚点（最长 120 字）"
              aria-label="手动添加锚点"
              data-testid="p06-anchor-input"
              onChange={(e) => setAnchorDraft(e.target.value)}
            />
            <button
              type="button"
              className="ghost-button"
              data-testid="p06-anchor-add"
              disabled={memBusy || !anchorDraft.trim()}
              onClick={async () => {
                setMemBusy(true);
                try {
                  await m9Api.memoryAnchorAdd(friendId, anchorDraft.trim());
                  setAnchorDraft("");
                  await refreshMemory();
                  setToast("锚点已添加");
                } catch (err) {
                  setToast(`添加没成功：${String(err)}`);
                } finally {
                  setMemBusy(false);
                }
              }}
            >
              添加
            </button>
          </div>
          <p className="hint-line">常被提及的记忆会强化、久未提及的逐步淡出；每 10 轮在本地做一次巩固整理（去重、合并、清理），全程不调用模型。</p>
          <button
            type="button"
            className="ghost-button memory-action"
            disabled={memBusy}
            data-testid="p06-memory-regen-summary"
            onClick={async () => {
              setMemBusy(true);
              try {
                const r = await m9Api.memoryRegenerateSummary(friendId);
                await refreshMemory();
                setToast(r.summaryCount > 0
                  ? `已用本地抽取重新生成 ${r.summaryCount} 条摘要（零 Token）`
                  : "暂无可摘要的对话，旧摘要保留");
              } catch (err) {
                setToast(`重新生成摘要失败：${String(err)}`);
              } finally {
                setMemBusy(false);
              }
            }}
          >
            重新生成摘要
            <small className="menu-item__hint">本地抽取最近对话重生成，零 Token，不联网</small>
          </button>
          {memClearConfirm ? (
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setMemClearConfirm(false)}>
                取消
              </button>
              <HoldConfirmButton className="danger-button hold-confirm" disabled={memBusy} testId="p06-memory-clear-anchors-confirm" onConfirm={async () => {
                  setMemBusy(true);
                  try {
                    const r = await m9Api.memoryClearLayers(friendId);
                    setMemClearConfirm(false);
                    await refreshMemory();
                    setToast(`已清空记忆 ${r.memoryCount} 条、摘要 ${r.summaryCount} 条（人设保留）`);
                  } catch {
                    setToast("清空没成功，再试一次");
                  } finally {
                    setMemBusy(false);
                  }
                }}>
                确认清空记忆
              </HoldConfirmButton>
            </div>
          ) : (
            <button
              type="button"
              className="danger-button memory-action"
              data-testid="p06-memory-clear-anchors"
              disabled={memBusy || ((memStats?.anchorCount ?? 0) + (memStats?.activeCount ?? 0) + (memStats?.ephemeralCount ?? 0) + (memStats?.summaryCount ?? 0)) === 0}
              onClick={() => setMemClearConfirm(true)}
            >
              清空记忆三层
              <small className="menu-item__hint">核心锚点、活跃上下文、临时状态与摘要一并清空，人设不受影响</small>
            </button>
          )}
              </>
            ) : null}
          </div>
          <div className="form-actions">
            <button type="button" className="ghost-button pressable" onClick={() => setMemoryOpen(false)}>
              关闭
            </button>
          </div>
        </Sheet>
      ) : null}

      {exportOpen ? (
        <Sheet onClose={() => setExportOpen(false)} testId="p06-export-data-sheet" tall closeOnMask={false} closeDisabled={exporting || exportingCard} title={<>导出</>}>
          <p className="hint-line" data-testid="p06-export-scope-note">
            唯一导出处。数据包 / JSON 只导出这位朋友，可连聊天、记忆、动态一起带走，绝不包含 API Key，也不包含其他朋友的数据；
            角色卡 V2（高级）只带人设、开场白与世界书，适合分享。换机后在「备份 · 导入」里用「恢复单朋友数据包」找回。
          </p>
          {packFormat !== "card"
            ? ([
                ["profile", "人设与设置（含世界书）"],
                ["chat", "聊天记录"],
                ["stats", "记忆"],
                ["moments", "他的动态"],
              ] as const
              ).map(([key, label]) => (
            <label className="switch-row toggle" key={key} data-testid={`p06-export-scope-${key}`}>
              <span>
                {label}
                <small>
                  {key === "profile"
                    ? "性格、背景、说话方式、世界书、作息、网名、备注与分组"
                    : key === "chat"
                        ? "与他的全部对话"
                        : key === "stats"
                          ? "核心锚点与活跃上下文"
                          : "他发布的动态与图片"}
                </small>
              </span>
              <input
                type="checkbox"
                checked={exportScope[key]}
                onChange={(e) => setExportScope((sc) => ({ ...sc, [key]: e.target.checked }))}
              />
                </label>
              ))
            : null}
          {/* 格式（数据包 / JSON / 角色卡 V2）+ 可选密码 + 预计大小（后端估算） */}
          <div className="segmented" data-testid="p06-pack-format">
<SegmentedThumb />
            {(["xuyu", "json", "card"] as const).map((f) => (
              <button
                key={f}
                type="button"
                className={`segmented__item ${packFormat === f ? "segmented__item--active" : ""}`}
                data-testid={`p06-pack-format-${f}`}
                onClick={() => setPackFormat(f)}
              >
                {f === "xuyu" ? "絮语数据包" : f === "json" ? "通用 JSON" : "角色卡 V2（高级）"}
              </button>
            ))}
          </div>
          <p className="hint-line" data-testid={packFormat === "card" ? "p06-export-card-note" : undefined}>
            {packFormat === "xuyu"
              ? "数据包（.xuyu）可再导入絮语恢复这位朋友，可选密码加密。"
              : packFormat === "json"
                ? "JSON 是通用文本，方便自己查看或迁移到别处。"
                : "格式：角色卡 V2（高级）。包含人设、开场白、世界书；不包含聊天记录、记忆、API 密钥。想连聊天和记忆一起带走，选数据包。"}
          </p>
          {packFormat === "xuyu" ? (
            <>
              <label className="field">
                <span className="field__label">密码（可选；留空不加密）</span>
                <input className="field__input" type="password" value={packPw} autoComplete="new-password"
                  placeholder="设了密码，导入时要输；忘记无法恢复" onChange={(e) => setPackPw(e.target.value)} />
              </label>
              {packPw ? (
                <label className="field">
                  <span className="field__label">再输一遍密码</span>
                  <input className="field__input" type="password" value={packPw2} autoComplete="new-password"
                    placeholder="两次要一致" onChange={(e) => setPackPw2(e.target.value)} />
                </label>
              ) : null}
            </>
          ) : null}
          {packFormat !== "card" && packEstimate ? (
            <p className="hint-line" data-testid="p06-pack-estimate">
              预计大小：{Math.max(1, Math.round(packEstimate.sizeBytes / 1024))} KB
              {Object.entries(packEstimate.counts)
                .map(([k, n]) => `${{ persona: "人设", chat: "聊天", memories: "记忆", moments: "动态", lorebook: "世界书" }[k] ?? k} ${n} 条`)
                .join("，")}
            </p>
          ) : null}
          <div className="memory-kv"><span>永不包含</span><b>API 密钥、其他朋友的数据</b></div>
          <div className="form-actions">
            <button type="button" className="ghost-button" disabled={exporting} onClick={() => setExportOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className={`primary-button${exporting || exportingCard ? " btn-loading" : ""}`}
              data-testid="p06-export-data-confirm"
              disabled={exporting || exportingCard || (packFormat !== "card" && !Object.values(exportScope).some(Boolean))}
              onClick={() => void (packFormat === "card" ? doExportCard() : doExportData())}
            >
              {exporting || exportingCard ? "导出中…" : packFormat === "card" ? "导出角色卡文件" : "导出文件"}
            </button>
          </div>
        </Sheet>
      ) : null}

      {scanPending ? (
        <ExportScanSheet
          report={scanPending.report}
          busy={exporting || exportingCard}
          onCancel={() => setScanPending(null)}
          onConfirm={() => {
            const kind = scanPending.kind;
            setScanPending(null);
            void (kind === "card" ? doExportCard(true) : doExportData(true));
          }}
        />
      ) : null}

      {bindingOpen ? (
        <Sheet onClose={() => setBindingOpen(false)} testId="p06-binding-sheet" tall closeOnMask={false} closeDisabled={bindingSaving} title={<>为{view ? displayName(view.full) : ""}绑定模型</>}>
            {providers.length === 0 ? (
              <p data-testid="p06-binding-empty">
                {providersLoadError ? "服务商列表读取失败，关掉重开再试。" : "还没有模型服务商。"}
                <button type="button" className="ghost-button ghost-button--sm" onClick={() => navigate("/model-service")}>
                  去添加
                </button>
              </p>
            ) : (
              <>
                {/* 列表点选（定版 sheet-bind）：点一行即选该服务商+模型，再保存绑定 */}
                <div className="bind-list" data-testid="p06-bind-list" role="listbox" aria-label="选择模型">
                  {providers.flatMap((p) => {
                    const models = Array.from(
                      new Set(
                        [
                          p.model ?? "",
                          ...(presetById(p.presetId ?? "")?.models ?? []),
                          ...(pick.providerId === p.id ? pick.models.map((m) => m.id) : []),
                        ].filter(Boolean),
                      ),
                    );
                    return models.map((model) => {
                      const using = binding?.providerId === p.id && binding?.model === model;
                      const selected = pick.providerId === p.id && pick.model === model;
                      return (
                        <button
                          key={`${p.id}:${model}`}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className={`bind-opt ${selected ? "bind-opt--selected" : ""}`}
                          data-testid={`p06-bind-opt-${model}`}
                          onClick={() =>
                            setPick((s) => {
                              // 1.0.18 换模型回填窗口：拉取标注 > 服务商已保存（该模型为服务商当前模型时）
                              // > 内置表 > 清空；旧模型窗口不串新模型，手填值保留并提示。
                              if (s.windowManual) {
                                return { ...s, providerId: p.id, model, models: s.providerId === p.id ? s.models : [] };
                              }
                              const declared = s.providerId === p.id ? s.models.find((m) => m.id === model)?.contextWindow : null;
                              const resolved = resolveModelWindow({
                                model,
                                declared,
                                stored: model === p.model ? p.contextWindow : null,
                              });
                              return {
                                ...s,
                                providerId: p.id,
                                model,
                                contextWindow: resolved.window != null ? String(resolved.window) : "",
                                contextWindowSource: resolved.source,
                                models: s.providerId === p.id ? s.models : [],
                              };
                            })
                          }
                        >
                          <span className="bind-opt__ava" aria-hidden="true">{p.name.slice(0, 1)}</span>
                          <span className="bind-opt__text">
                            {model}
                            <small>{p.name}</small>
                          </span>
                          {using ? <span className="tag-chip">使用中</span> : null}
                        </button>
                      );
                    });
                  })}
                </div>
                <p className="hint-line">每位朋友单独绑定，没有全局默认模型。未绑定的朋友会在聊天前提示绑定。</p>
                <div className="field">
                  <span className="field__label">服务商</span>
                  <SelectSheet
                    title="选择服务商"
                    ariaLabel="服务商"
                    triggerClassName="field__input pressable"
                    testId="p06-binding-provider"
                    value={pick.providerId}
                    options={providers.map((p) => ({ value: p.id, label: p.name }))}
                    onChange={(providerId) => {
                      const p = providers.find((x) => x.id === providerId);
                      // 切换服务商：模型与窗口按新服务商回填（已保存 > 内置表），旧残留不串。
                      setPick((st) => {
                        const model = p?.model ?? "";
                        const resolved = st.windowManual
                          ? null
                          : resolveModelWindow({ model, stored: p?.contextWindow });
                        return {
                          ...st,
                          providerId,
                          model,
                          contextWindow: resolved ? (resolved.window != null ? String(resolved.window) : "") : st.contextWindow,
                          contextWindowSource: resolved ? resolved.source : st.contextWindowSource,
                          models: [],
                        };
                      });
                    }}
                  />
                </div>
                <div className="field">
                  <span className="field__label">模型（可搜索选择，也可手动输入）</span>
                  <ModelSelect
                    value={pick.model}
                    options={[
                      ...pick.models.map((m) => m.id),
                      ...(presetById(providers.find((p) => p.id === pick.providerId)?.presetId ?? "")?.models ?? []),
                      providers.find((p) => p.id === pick.providerId)?.model ?? "",
                    ]}
                    onChange={(model) => setPick((s) => {
                      if (s.windowManual) return { ...s, model };
                      const provider = providers.find((x) => x.id === s.providerId);
                      const resolved = resolveModelWindow({
                        model,
                        declared: s.models.find((m) => m.id === model)?.contextWindow,
                        stored: provider && model === provider.model ? provider.contextWindow : null,
                      });
                      return {
                        ...s,
                        model,
                        contextWindow: resolved.window != null ? String(resolved.window) : "",
                        contextWindowSource: resolved.source,
                      };
                    })}
                    testId="p06-binding-model"
                  />
                </div>
                <button type="button" className="ghost-button" onClick={() => void fetchModels()} disabled={fetchingModels} data-testid="p06-fetch-models">
                  {fetchingModels ? "拉取中…" : "拉取模型列表"}
                </button>
                <label className="field">
                  <span className="field__label">上下文窗口覆盖（拉取标注/内置表自动填，未知留空用服务商配置）</span>
                  <input
                    className="field__input"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={1000000}
                    value={pick.contextWindow}
                    placeholder="留空用服务商配置"
                    onChange={(e) => setPick((s) => ({ ...s, contextWindow: e.target.value, contextWindowSource: e.target.value.trim() ? "manual" : null, windowManual: e.target.value.trim() !== "" }))}
                    onBlur={(e) => {
                      const v = clampNumStr(e.target.value, 1, 1000000);
                      if (v !== e.target.value) setPick((s) => ({ ...s, contextWindow: v }));
                    }}
                    data-testid="p06-binding-window"
                  />
                  <span className="hint-line" data-testid="p06-window-source">
                    {pick.contextWindow.trim()
                      ? `窗口来源：${windowSourceLabel(pick.contextWindowSource)}${pick.windowManual ? "（手填值不会被自动回填覆盖，换模型后请确认仍适用）" : ""}`
                      : (() => {
                          const provider = providers.find((x) => x.id === pick.providerId);
                          const r = resolveModelWindow({ model: pick.model.trim(), stored: provider?.contextWindow });
                          return r.window
                            ? `留空时实际窗口 ${formatTokens(r.window)}（${windowSourceLabel(r.source)}）`
                            : "窗口未知：服务商未标注、内置标注表未收录，可手动填写。";
                        })()}
                  </span>
                </label>
                {bindError ? (
                  <div className="form-error" data-testid="p06-binding-error">
                    {bindError}
                  </div>
                ) : null}
                <div className="form-actions">
                  <button type="button" className="ghost-button" disabled={bindingSaving} onClick={() => setBindingOpen(false)}>
                    取消
                  </button>
                  <button type="button" className="primary-button" disabled={bindingSaving} onClick={() => void saveBinding()} data-testid="p06-binding-save">
                    {bindingSaving ? "保存中…" : "保存绑定"}
                  </button>
                </div>
              </>
            )}
        </Sheet>
      ) : null}
    </section>
  );
}
