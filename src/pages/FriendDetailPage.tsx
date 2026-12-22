import { Sheet } from "../components/Sheet";
import { useToast } from "../hooks/useToast";
// P06 朋友详情完整版（M2-B：封面头 / 关系数据 / 专属模型 / ···菜单）。
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "../components/Icon";
import { hideBrokenImg } from "../lib/img-fallback";
import { clampNumStr, formatTokens } from "../lib/num";
import { PageHeader } from "../components/ShellParts";
import { presetById } from "../data/providerPresets";
import {
  api,
  socialApi,
  type FriendView,
  type ModelBinding,
  type PersonaInput,
  type ProviderView,
  type RelationStats,
} from "../lib/api";
import { m9Api, type FriendPackEstimateView, type FriendPackSectionsInput } from "../lib/api";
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
import { PluginSlot } from "../components/PluginSlot";

const REST_REPLY_OPTIONS: Array<[RestReplyMode, string, string]> = [
  ["normal", "正常回复", "休息时段也照常回复"],
  ["sleepy", "困倦简短", "回复变短、带一点睡意"],
  ["offline", "不回复", "消息先留着，在线后再回，不消耗 Token"],
];

type LoadState = "loading" | "ready" | "error";

const PERSONA_FIELD_LABELS: Record<keyof PersonaInput["fields"], string> = {
  personality: "性格",
  background: "背景",
  speaking: "说话风格",
  relation: "关系",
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
  const [pick, setPick] = useState<{ providerId: string; model: string; contextWindow: string; models: string[] }>({
    providerId: "",
    model: "",
    contextWindow: "",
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
  const [exportOpen, setExportOpen] = useState(false);
  const [exportScope, setExportScope] = useState({ profile: true, lorebook: true, chat: true, moments: true, stats: true });
  const [exporting, setExporting] = useState(false);
  // M9⑩：单朋友包格式（.xuyu 可加密 / JSON 明文）与可选密码、预计大小
  const [packFormat, setPackFormat] = useState<"xuyu" | "json">("xuyu");
  const [packPw, setPackPw] = useState("");
  const [packPw2, setPackPw2] = useState("");
  const [packEstimate, setPackEstimate] = useState<FriendPackEstimateView | null>(null);
  const [cardOpen, setCardOpen] = useState(false);
  const [exportingCard, setExportingCard] = useState(false);
  const [groupSaving, setGroupSaving] = useState(false);
  const [bindingSaving, setBindingSaving] = useState(false);

  // M9⑩：导出弹层打开时按勾选范围估大小（后端 friend_pack_estimate）
  useEffect(() => {
    if (!exportOpen || !friendId) return;
    const sections: FriendPackSectionsInput = {
      persona: exportScope.profile || exportScope.lorebook,
      chat: exportScope.chat,
      memories: exportScope.stats,
      moments: exportScope.moments,
    };
    m9Api.friendPackEstimate(friendId, sections).then(setPackEstimate).catch(() => setPackEstimate(null));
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
    async (base: FriendView, patch: { enabled?: boolean; restReply?: string }) => {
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
          },
        });
        setView((cur) => (cur ? { ...cur, full: saved.full } : cur));
      } catch {
        setToast("作息设置保存失败，请重试");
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
    const list = await api.providerList().catch(() => [] as ProviderView[]);
    setProviders(list);
    const first = list[0];
    setPick({
      providerId: binding?.providerId ?? first?.id ?? "",
      model: binding?.model ?? first?.model ?? "",
      contextWindow: binding?.contextWindow != null ? String(binding.contextWindow) : "",
      models: [],
    });
    setBindingOpen(true);
  };

  const fetchModels = async () => {
    if (!pick.providerId) return;
    setFetchingModels(true);
    try {
      // 用该服务商已存 Key 拉模型列表（用户主动动作；结果刷新连接状态）
      const result = await api.providerTest(pick.providerId);
      setPick((p) => ({ ...p, models: result.models.map((m) => m.id) }));
      if (!result.ok) setBindError(result.errorDetail ?? "拉取模型列表失败");
      else {
        // 审计⑪：服务商标注的窗口要带入绑定，不得丢弃自动识别结果。
        const chosen = result.models.find((m) => m.id === pick.model.trim());
        if (chosen && chosen.contextWindow != null) {
          setPick((p) => ({ ...p, contextWindow: String(chosen.contextWindow) }));
        }
      }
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
  const doExportData = async () => {
    if (!view || exporting) return;
    if (packPw && packPw.length < 6) { setToast("密码至少 6 位，或留空不加密"); return; }
    if (packPw && packPw !== packPw2) { setToast("两次输入的密码不一致"); return; }
    setExporting(true);
    try {
      const sections: FriendPackSectionsInput = {
        persona: exportScope.profile || exportScope.lorebook,
        chat: exportScope.chat,
        memories: exportScope.stats,
        moments: exportScope.moments,
      };
      const res = await m9Api.friendPackExport(friendId, sections, packPw || null, packFormat);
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
  const doExportCard = async () => {
    if (exportingCard) return;
    setExportingCard(true);
    try {
      const json = await api.charaExport(friendId);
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
      setCardOpen(false);
    } catch (e) {
      setToast(`导出角色卡失败：${String(e)}`);
    } finally {
      setExportingCard(false);
    }
  };

  return (
    <section className="secondary-page" data-testid="secondary-P06" data-page-id="P06">
      <PageHeader
        title="朋友详情"
        onBack={() => goBack(parentTab)}
        testId="secondary-header-P06"
        right={
          <button type="button" className="icon-button" aria-label="更多" data-testid="p06-more" onClick={() => setMenuOpen(true)}>
            <Icon name="more-horizontal" size={22} />
          </button>
        }
      />
      <div className="page-scroll" data-testid="secondary-scroll-P06">
        {state === "loading" ? (
          <div className="skeleton-list" data-testid="p06-loading">
            <div className="skeleton-row" />
            <div className="skeleton-row" />
          </div>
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
            {/* 封面头（M2-B）：封面渐变 + 头像 + 名字 + 签名 */}
            <div className="detail-cover" data-testid="p06-cover">
              {/* 封面定高容器 + 渐变兜底垫底 + img 绝对铺满：图片迟到/加载失败
                  都不改变高度，滚动时封面与内容不重叠跳动，破图露渐变不塌陷 */}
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
                    {displayName(view.full).slice(0, 1)}
                  </span>
                )}
                <h2 className="detail-cover__name" data-testid="p06-name">
                  {displayName(view.full)}
                  {/* 状态只用绿/灰点（定版）：关作息恒绿；无可见状态文字 */}
                  <span
                    className={`status-dot ${
                      isRestingEnabled(scheduleOn, {
                        wakeStart: view.full.schedule?.start ?? "08:00",
                        wakeEnd: view.full.schedule?.end ?? "22:00",
                      })
                        ? ""
                        : "status-dot--ok"
                    }`}
                    data-testid="p06-status"
                    role="img"
                    aria-label={
                      isRestingEnabled(scheduleOn, {
                        wakeStart: view.full.schedule?.start ?? "08:00",
                        wakeEnd: view.full.schedule?.end ?? "22:00",
                      })
                        ? "休息中"
                        : "在线"
                    }
                  />
                </h2>
                {view.full.remark?.trim() && view.full.remark.trim() !== view.full.name ? (
                  <p className="detail-cover__sign" data-testid="p06-net-name">网名 · {view.full.name}</p>
                ) : null}
                <p className="detail-cover__sign" data-testid="p06-signature">
                  {view.full.signature || "（还没有签名）"}
                </p>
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

            {/* 关系数据（M2-B）：相识天数 / 消息 / 记忆 / 累计 Token */}
            <div className="relation-row" data-testid="p06-relation">
              <div className="relation-cell">
                <span className="relation-cell__num">{stats?.daysSinceMet ?? 0}</span>
                <span className="relation-cell__label">相识天数</span>
              </div>
              <div className="relation-cell">
                <span className="relation-cell__num">{stats?.messageCount ?? 0}</span>
                <span className="relation-cell__label">消息</span>
              </div>
              <div className="relation-cell">
                <span className="relation-cell__num">{stats?.memoryCount ?? 0}</span>
                <span className="relation-cell__label">记忆</span>
              </div>
              <div className="relation-cell">
                <span className="relation-cell__num">{formatTokens(stats?.totalTokens ?? 0)}</span>
                <span className="relation-cell__label">累计 Token</span>
              </div>
            </div>

            {/* 人设简介摘要 + 查看完整（M2-B） */}
            {personaSummary ? (
              <div className="notice-card" data-testid="p06-persona">
                <Icon name="user" size={16} />
                <span>
                  {personaSummary.length > 48 && !personaFull
                    ? `${personaSummary.slice(0, 48)}…`
                    : personaSummary}
                </span>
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
            ) : null}
            {personaFull && view ? (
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

            {/* 会话设置：置顶 / 免打扰（M2-B） */}
            <div className="detail-actions detail-actions--switches">
              <label className="switch-row" data-testid="p06-pin-row">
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
              <label className="switch-row" data-testid="p06-mute-row">
                <span>免打扰</span>
                <input
                  type="checkbox"
                  aria-label="免打扰"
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
              {/* 聊天背景行（M3 审计⑫）：与 P10 主题外观联动（全局 + 每位朋友单独） */}
              <button
                type="button"
                className="switch-row switch-row--link"
                data-testid="p06-chat-bg"
                onClick={() => {
                  navHint.appearanceFriend = friendId;
                  navigate("/appearance");
                }}
              >
                <span>聊天背景</span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
            </div>

            {/* 分组 / 作息 / 记忆 / 导出数据（定版） */}
            <div className="detail-actions detail-actions--switches">
              <button type="button" className="switch-row switch-row--link" data-testid="p06-group-row" onClick={openGroup}>
                <span>分组</span>
                <span className="row-value">{view.full.groupName?.trim() || "未分组"}</span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
              <label className="switch-row" data-testid="p06-schedule-row">
                <span>
                  作息
                  <small>
                    {scheduleOn
                      ? `开启：${view.full.schedule?.start ?? "08:00"}–${view.full.schedule?.end ?? "22:00"} 在线，其余时段灰点`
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
                <div className="switch-row" data-testid="p06-rest-reply-row">
                  <span>休息时回复</span>
                  <div className="segmented segmented--sub" role="group" aria-label="休息时回复">
                    {REST_REPLY_OPTIONS.map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        className={`segmented__item ${restMode === mode ? "segmented__item--active" : ""}`}
                        data-testid={`p06-rest-reply-${mode}`}
                        aria-pressed={restMode === mode}
                        onClick={() => {
                          setRestReplyMode(friendId, mode);
                          setRestModeState(mode);
                          if (view) void persistSchedule(view, { restReply: mode });
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {scheduleOn ? (
                <p className="hint-line" data-testid="p06-rest-reply-hint">
                  {REST_REPLY_OPTIONS.find(([m]) => m === restMode)?.[2]}
                </p>
              ) : null}
              <button
                type="button"
                className="switch-row switch-row--link"
                data-testid="p06-memory-row"
                onClick={() => {
                  setMemoryOpen(true);
                  socialApi.relationStats(friendId).then(setStats).catch(() => undefined);
                }}
              >
                <span>记忆</span>
                <span className="row-value">{stats?.memoryCount ?? 0} 条</span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
              <button
                type="button"
                className="switch-row switch-row--link"
                data-testid="p06-export-data-row"
                onClick={() => setExportOpen(true)}
              >
                <span>
                  导出数据
                  <small>只导出这位朋友，可选范围；不含 API Key（与导出角色卡不同）</small>
                </span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
            </div>

            {/* 插件宿主：朋友详情槽 */}
            <PluginSlot id="friend.detail" />

            {/* 专属模型（M2-B） */}
            {binding ? (
              <div className="notice-card" data-testid="p06-bound">
                <Icon name="check" size={16} />
                <span>
                  已绑定模型：{providerName(binding.providerId)} / {binding.model ?? "未选模型"}
                  {binding.contextWindow != null ? `（上下文 ${formatTokens(binding.contextWindow)}）` : ""}
                </span>
                <button type="button" className="ghost-button ghost-button--sm" onClick={() => void openBinding()} data-testid="p06-rebind">
                  更换
                </button>
              </div>
            ) : (
              <div className="notice-card notice-card--warn" data-testid="p06-unbound">
                <Icon name="circle-alert" size={16} />
                <span>还没绑定模型：绑定后才能开始聊天</span>
                <button type="button" className="primary-button primary-button--sm" onClick={() => void openBinding()} data-testid="p06-bind">
                  绑定模型
                </button>
              </div>
            )}

            <div className="detail-actions">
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
                编辑人设
              </button>
              <button
                type="button"
                className="ghost-button"
                onClick={() => navigate(`/moment-list/${friendId}`)}
                data-testid="p06-moments"
              >
                她的动态
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* ··· 菜单（M2-B）：编辑人设 / 清空会话 / 删除朋友（UI 重做轮：条件渲染，去掉 display 开关） */}
      {menuOpen ? (
        <Sheet onClose={() => setMenuOpen(false)} title={<>{view ? displayName(view.full) : ""}</>}>
          <div className="leave-actions">
            <button
              type="button"
              className="ghost-button"
              onClick={() => {
                setMenuOpen(false);
                navigate(`/friend-edit/${friendId}`);
              }}
            >
              编辑人设
            </button>
            <button
              type="button"
              className="ghost-button"
              data-testid="p06-menu-export-data"
              onClick={() => {
                setMenuOpen(false);
                setExportOpen(true);
              }}
            >
              导出数据
              <small className="menu-item__hint">只导出这位朋友：人设 / 聊天 / 记忆 / 动态可选范围</small>
            </button>
            <button
              type="button"
              className="ghost-button"
              data-testid="p06-menu-export-card"
              onClick={() => {
                setMenuOpen(false);
                setCardOpen(true);
              }}
            >
              导出角色卡
              <small className="menu-item__hint">高级 · V2 格式，只含人设，适合分享</small>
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
              清空会话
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
        <Sheet onClose={() => setConfirmAction(null)} closeOnMask={false} title={<>{confirmAction === "clear" ? "清空与他的会话？" : `删除朋友「${view ? displayName(view.full) : ""}」？`}</>}>
            <p className="form-error">
              {confirmAction === "clear"
                ? "只删除聊天记录，朋友与记忆保留。"
                : "他的人设、记忆、聊天记录与他的动态会一并删除，无法恢复。建议先把这位朋友的数据单独导出留底。"}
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
              <button type="button" className="ghost-button" onClick={() => setConfirmAction(null)}>
                取消
              </button>
              <button
                type="button"
                className="danger-button"
                data-testid="p06-confirm-yes"
                onClick={async () => {
                  const action = confirmAction;
                  setConfirmAction(null);
                  try {
                    if (action === "clear") {
                      await socialApi.conversationClear(friendId);
                      setToast("已清空会话");
                    } else {
                      await api.friendDelete(friendId);
                      goBack("contacts");
                      return;
                    }
                  } catch (e) {
                    setToast(String(e));
                  }
                }}
              >
                确认
              </button>
            </div>
        </Sheet>
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="p06-toast">
          {toast}
        </div>
      ) : null}

      {groupOpen ? (
        <Sheet onClose={() => setGroupOpen(false)} testId="p06-group-sheet" title={<>分组</>}>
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
            <button type="button" className="ghost-button" onClick={() => setGroupOpen(false)}>
              取消
            </button>
            <button type="button" className="primary-button" data-testid="p06-group-save" disabled={groupSaving} onClick={() => void saveGroup()}>
              {groupSaving ? "保存中…" : "保存分组"}
            </button>
          </div>
        </Sheet>
      ) : null}

      {memoryOpen ? (
        <Sheet onClose={() => setMemoryOpen(false)} testId="p06-memory-sheet" tall title={<>记忆</>}>
          <p className="hint-line" data-testid="p06-memory-cap">
            每轮注入上限 600 Token（只算记忆三层：核心锚点 / 活跃上下文 / 临时状态）。
            人设、世界书、已启用提示词包、最近对话与摘要不占这 600，另行计入上下文。
            超限时先裁临时状态，核心锚点最后裁。
          </p>
          {(stats?.memoryCount ?? 0) > 0 ? (
            <div data-testid="p06-memory-count">
              <p>已有 {stats?.memoryCount} 条记忆，聊天时按三层衰减自动注入。</p>
              <p className="hint-line">当前版本只显示条数，逐条明细暂不可查看。</p>
            </div>
          ) : (
            <div className="state-card" data-testid="p06-memory-empty">
              <p>还没有记忆</p>
              <p className="state-card__hint">聊得多了，重要的事会被记下来，之后每轮自动带上（上限见上）。</p>
            </div>
          )}
          <div className="form-actions">
            <button type="button" className="ghost-button" onClick={() => setMemoryOpen(false)}>
              关闭
            </button>
          </div>
        </Sheet>
      ) : null}

      {exportOpen ? (
        <Sheet onClose={() => setExportOpen(false)} testId="p06-export-data-sheet" tall closeOnMask={false} title={<>导出数据</>}>
          <p className="hint-line" data-testid="p06-export-scope-note">
            只导出这位朋友的数据，生成单朋友数据包在本机分享/保存（.xuyu 可选密码加密 / JSON 明文）。
            绝不包含 API Key，也不包含其他朋友的数据。这与「导出角色卡」不同：
            角色卡只带人设与世界书，这里可连聊天、记忆、动态一起带走；
            换机后在「备份 · 导入」里用「恢复单朋友数据包」找回。
          </p>
          {(
            [
              ["profile", "资料与人设（网名/备注/分组/作息/人设）"],
              ["lorebook", "世界书"],
              ["chat", "聊天记录（最近 1000 条）"],
              ["moments", "她的动态（最近 200 条）"],
              ["stats", "长期记忆（给她的记忆条目）"],
            ] as const
          ).map(([key, label]) => (
            <label className="switch-row" key={key} data-testid={`p06-export-scope-${key}`}>
              <span>{label}</span>
              <input
                type="checkbox"
                checked={exportScope[key]}
                onChange={(e) => setExportScope((sc) => ({ ...sc, [key]: e.target.checked }))}
              />
            </label>
          ))}
          {/* M9⑩：格式（.xuyu / JSON）+ 可选密码 + 预计大小（后端估算） */}
          <div className="segmented" data-testid="p06-pack-format">
            {(["xuyu", "json"] as const).map((f) => (
              <button
                key={f}
                type="button"
                className={`segmented__item ${packFormat === f ? "segmented__item--active" : ""}`}
                data-testid={`p06-pack-format-${f}`}
                onClick={() => setPackFormat(f)}
              >
                {f === "xuyu" ? ".xuyu（可加密）" : "JSON（明文）"}
              </button>
            ))}
          </div>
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
          {packEstimate ? (
            <p className="hint-line" data-testid="p06-pack-estimate">
              预计大小：{Math.max(1, Math.round(packEstimate.sizeBytes / 1024))} KB
              {Object.entries(packEstimate.counts)
                .map(([k, n]) => `${k} ${n} 条`)
                .join("，")}
            </p>
          ) : null}
          <div className="form-actions">
            <button type="button" className="ghost-button" onClick={() => setExportOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="primary-button"
              data-testid="p06-export-data-confirm"
              disabled={exporting || !Object.values(exportScope).some(Boolean)}
              onClick={() => void doExportData()}
            >
              {exporting ? "导出中…" : "导出数据包"}
            </button>
          </div>
        </Sheet>
      ) : null}

      {cardOpen ? (
        <Sheet onClose={() => setCardOpen(false)} testId="p06-export-card-sheet" closeOnMask={false} title={<>导出角色卡</>}>
          <p className="hint-line" data-testid="p06-export-card-note">
            格式：角色卡 V2（高级）。包含人设、开场白、世界书；
            不包含聊天记录、记忆、API 密钥。角色卡适合把人设分享给别人；
            想连聊天记录和记忆一起带走（换机、留底），用「导出数据」。
          </p>
          <div className="leave-actions">
            <button
              type="button"
              className="primary-button"
              data-testid="p06-export-card-confirm"
              disabled={exportingCard}
              onClick={() => void doExportCard()}
            >
              {exportingCard ? "导出中…" : "导出角色卡文件"}
            </button>
            <button
              type="button"
              className="ghost-button"
              data-testid="p06-export-card-to-data"
              onClick={() => {
                setCardOpen(false);
                setExportOpen(true);
              }}
            >
              改为导出数据（可选范围）
            </button>
            <button type="button" className="ghost-button" onClick={() => setCardOpen(false)}>
              取消
            </button>
          </div>
        </Sheet>
      ) : null}

      {bindingOpen ? (
        <Sheet onClose={() => setBindingOpen(false)} testId="p06-binding-sheet" tall closeOnMask={false} title={<>绑定模型（每位朋友单独绑定）</>}>
            {providers.length === 0 ? (
              <p data-testid="p06-binding-empty">
                还没有模型服务商。
                <button type="button" className="ghost-button ghost-button--sm" onClick={() => navigate("/model-service")}>
                  去添加
                </button>
              </p>
            ) : (
              <>
                <label className="field">
                  <span className="field__label">服务商</span>
                  <select
                    className="field__input"
                    value={pick.providerId}
                    onChange={(e) => {
                      const p = providers.find((x) => x.id === e.target.value);
                      // 审计⑪：切换服务商清旧模型与旧窗口，避免残留串到新服务商。
                      setPick((s) => ({
                        ...s,
                        providerId: e.target.value,
                        model: p?.model ?? "",
                        contextWindow: "",
                        models: [],
                      }));
                    }}
                    data-testid="p06-binding-provider"
                  >
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="field">
                  <span className="field__label">模型（可搜索选择，也可手动输入）</span>
                  <ModelSelect
                    value={pick.model}
                    options={[
                      ...pick.models,
                      ...(presetById(providers.find((p) => p.id === pick.providerId)?.presetId ?? "")?.models ?? []),
                      providers.find((p) => p.id === pick.providerId)?.model ?? "",
                    ]}
                    onChange={(model) => setPick((s) => ({ ...s, model }))}
                    testId="p06-binding-model"
                  />
                </div>
                <button type="button" className="ghost-button" onClick={() => void fetchModels()} disabled={fetchingModels} data-testid="p06-fetch-models">
                  {fetchingModels ? "拉取中…" : "拉取模型列表"}
                </button>
                <label className="field">
                  <span className="field__label">上下文窗口覆盖（未知留空，禁止猜测）</span>
                  <input
                    className="field__input"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={1000000}
                    value={pick.contextWindow}
                    placeholder="留空用服务商配置"
                    onChange={(e) => setPick((s) => ({ ...s, contextWindow: e.target.value }))}
                    onBlur={(e) => {
                      const v = clampNumStr(e.target.value, 1, 1000000);
                      if (v !== e.target.value) setPick((s) => ({ ...s, contextWindow: v }));
                    }}
                    data-testid="p06-binding-window"
                  />
                </label>
                {bindError ? (
                  <div className="form-error" data-testid="p06-binding-error">
                    {bindError}
                  </div>
                ) : null}
                <div className="form-actions">
                  <button type="button" className="ghost-button" onClick={() => setBindingOpen(false)}>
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
