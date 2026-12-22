import { Sheet } from "../components/Sheet";
// P07 朋友编辑页（F1A/F2B/F3C/F4A/F5A/F6B/F7A）：新建与编辑共用。
// 手动保存；有未保存修改时任何返回（页内返回/系统返回键/侧滑）都先弹三选一弹窗。
import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import { ImageCropper } from "../components/ImageCropper";
import { hideBrokenImg } from "../lib/img-fallback";
import { PageHeader } from "../components/ShellParts";
import {
  api,
  m9Api,
  pluginApi,
  roughTokens,
  type FriendInput,
  type LorebookInput,
  type PersonaInput,
  type PromptPackView,
  type SamplingInput,
} from "../lib/api";
import {
  forceLeave,
  goBack,
  replaceRoute,
  setLeaveGuard,
  type LeaveIntent,
  type TabKey,
} from "../lib/router";
import { takePendingDraft } from "../lib/pendingDraft";
import { clampNumStr, formatTokens } from "../lib/num";
import {
  normalizeRestReply,
  restReplyOverride,
  scheduleOnOverride,
  setRestReplyMode,
  setScheduleOn,
  type RestReplyMode,
} from "../lib/presence";

const REST_REPLY_OPTIONS: Array<[RestReplyMode, string, string]> = [
  ["normal", "正常回复", "休息时段也照常回复"],
  ["sleepy", "困倦简短", "回复变短、带一点睡意，像被吵醒但愿意陪你聊"],
  ["offline", "不回复", "休息时段发的消息先留着，对方在线后再回复，不消耗 Token"],
];

/** 采样拉条定义（定版 Demo）：通俗说明 + 推荐值；携带对话轮数无后端字段，不做假设置。 */
const SAMPLING_SLIDERS = [
  {
    key: "temperature", label: "温度 Temperature", min: 0, max: 2, step: 0.1, rec: 0.8,
    ends: ["← 稳定", "发散 →"],
    help: "控制「胡思乱想」的程度。调小：更稳、更贴人设，每次说法差不多；调大：更活泼有惊喜，太高会跑题、胡言乱语。推荐 0.7–0.9，日常聊天 0.8。",
  },
  {
    key: "topP", label: "Top P（选词范围）", min: 0, max: 1, step: 0.05, rec: 0.9,
    ends: ["← 保守", "丰富 →"],
    help: "每句话从多大的词库里选词。调小：只用最稳妥的说法，更保守；调大：可选的词更多，说法更丰富。推荐 0.9。它和温度作用相近，二选一调，别两个一起拉满。",
  },
  {
    key: "presencePenalty", label: "存在惩罚 Presence", min: -2, max: 2, step: 0.1, rec: 0.3,
    ends: ["← 爱聊旧话题", "爱换新话题 →"],
    help: "防「车轱辘话」（话题层面）。调大：更愿意聊没提过的新话题，不反复绕回同一件事；调小或负数：会一再提起聊过的事。推荐 0–0.5。",
  },
  {
    key: "frequencyPenalty", label: "频率惩罚 Frequency", min: -2, max: 2, step: 0.1, rec: 0.2,
    ends: ["← 允许复读", "不复读 →"],
    help: "防「复读机」（用词层面）。调大：越不重复同一个词和口头禅；太高说话会变得别扭、生硬。推荐 0–0.5；和存在惩罚别同时拉高。",
  },
] as const;

type EditTab = "basic" | "persona" | "advanced";

const ROUGH_TOKEN_WARN = 600;

function emptyPersona(): PersonaInput {
  return {
    mode: "structured",
    fields: { personality: "", background: "", speaking: "", relation: "", bottomLine: "" },
    text: "",
    greeting: "",
    examples: "",
    systemPromptOverride: "",
    sampling: null,
  };
}

export function emptyFriendDraft(): FriendInput {
  return {
    id: null,
    name: "",
    remark: null,
    avatar: null,
    cover: null,
    signature: null,
    gender: null,
    age: null,
    birthday: null,
    region: null,
    tags: [],
    groupName: null,
    persona: emptyPersona(),
    schedule: { start: "08:00", end: "22:00" },
  };
}

interface FriendEditPageProps {
  parentTab: TabKey;
  friendId: string;}

export function FriendEditPage({ parentTab, friendId }: FriendEditPageProps) {
  const isNew = friendId === "new";
  const [loaded, setLoaded] = useState(isNew);
  const [loadError, setLoadError] = useState(false);
  const [draft, setDraft] = useState<FriendInput>(emptyFriendDraft);
  const [lorebook, setLorebook] = useState<LorebookInput[]>([]);
  const [baseline, setBaseline] = useState("");
  const [tab, setTab] = useState<EditTab>("basic");
  const [leaveDialog, setLeaveDialog] = useState<LeaveIntent | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // M5 修复轮 P1-32：标签输入本地文本态——旧实现每敲一个逗号立即 split 回渲染，
  // 逗号被吞、无法连续输入；失焦/保存时才解析回 tags。
  const [tagsText, setTagsText] = useState<string | null>(null);
  // M5 修复轮 P1-32：世界书关键词同款本地文本态（逗号不被吞）。
  const [kwText, setKwText] = useState<Record<number, string>>({});
  const parseTags = (text: string): string[] =>
    text.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  const [dup, setDup] = useState<{ id: string; name: string } | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState({ worldbook: false, opening: false, params: false });
  // 作息总开关 + 休息时回复：编辑段本地态，保存时随 schedule JSON 写后端
  // （M9② enabled/restReply，进备份）；初值先用存量 localStorage 显式值/缺省，
  // 加载完成后以后端 schedule 为准（存量显式值优先，保存时回写后端收敛）。
  const [scheduleOn, setScheduleOnState] = useState(() =>
    isNew ? true : (scheduleOnOverride(friendId) ?? true),
  );
  const [restMode, setRestModeState] = useState<RestReplyMode>(() =>
    isNew ? "normal" : (restReplyOverride(friendId) ?? "normal"),
  );
  const [groupOptions, setGroupOptions] = useState<string[]>([]);
  // 批次C 高级区：绑定行（详情同源）/ 删除朋友确认
  const [boundModel, setBoundModel] = useState<string | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editToast, setEditToast] = useState<string | null>(null);
  // 注入记忆开关（per-friend settings memory.inject.<friendId>，默认开）：
  // 切换即落库（不走草稿保存），失败回滚开关态。
  const [memoryInject, setMemoryInject] = useState(true);
  const [memoryInjectBusy, setMemoryInjectBusy] = useState(false);
  useEffect(() => {
    if (isNew) return;
    let alive = true;
    api.settingGet(`memory.inject.${friendId}`)
      .then((v) => { if (alive) setMemoryInject(v !== "0" && v !== "false"); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [friendId, isNew]);
  const avatarInput = useRef<HTMLInputElement>(null);
  const coverInput = useRef<HTMLInputElement>(null);
  // 头像（方形）/封面背景（宽幅）裁剪：选图先进裁剪组件，确认后写入草稿
  const [cropTarget, setCropTarget] = useState<{ file: File; kind: "avatar" | "cover" } | null>(null);

  const snapshot = JSON.stringify([draft, lorebook, scheduleOn, restMode, tagsText, kwText]);
  const dirty = loaded && snapshot !== baseline;

  useEffect(() => {
    let alive = true;
    (async () => {
      if (isNew) {
        const pending = takePendingDraft();
        const d = pending ?? emptyFriendDraft();
        if (!alive) return;
        // 新建作息初值来自草稿 schedule（导入/模板可带），保存走后端
        const on = d.schedule.enabled ?? true;
        const rest = normalizeRestReply(d.schedule.restReply);
        setScheduleOnState(on);
        setRestModeState(rest);
        setDraft(d);
        setLorebook([]);
        setBaseline(JSON.stringify([d, [], on, rest, null, {}]));
        setLoaded(true);
        return;
      }
      try {
        const view = await api.friendGet(friendId);
        if (!alive) return;
        if (!view) {
          setLoadError(true);
          return;
        }
        const f = view.full;
        const d: FriendInput = {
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
          schedule: f.schedule,
        };
        // 作息读后端 schedule；存量 localStorage 显式值（旧版假设置）优先展示，
        // 保存时回写后端完成迁移，之后以后端为准。
        const on = scheduleOnOverride(friendId) ?? f.schedule.enabled ?? true;
        const rest = restReplyOverride(friendId) ?? normalizeRestReply(f.schedule.restReply);
        setScheduleOnState(on);
        setRestModeState(rest);
        setDraft(d);
        setBoundModel(view.modelBinding?.model ?? null);
        setLorebook(view.lorebook);
        setBaseline(JSON.stringify([d, view.lorebook, on, rest, null, {}]));
        setLoaded(true);
      } catch {
        if (alive) setLoadError(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [friendId, isNew]);

  // 未保存守卫：注册期间任何返回路径都会先弹三选一弹窗（弹窗出现前不退出页面）
  useEffect(() => {
    if (!dirty) {
      setLeaveGuard(null);
      return;
    }
    setLeaveGuard((intent) => {
      setLeaveDialog(intent);
      return false;
    });
    return () => setLeaveGuard(null);
  }, [dirty]);

  // 分组选项与通讯录同源（现有分组点选 + 手填新建；读取失败只保留手填）
  useEffect(() => {
    if (typeof api.friendList !== "function") return;
    void api
      .friendList()
      .then((list) =>
        setGroupOptions(Array.from(new Set(list.map((f) => f.groupName?.trim()).filter((g): g is string => Boolean(g))))),
      )
      .catch(() => undefined);
  }, []);

  const personaText = useMemo(() => {
    const p = draft.persona;
    return p.mode === "structured"
      ? Object.values(p.fields).join("\n")
      : p.text;
  }, [draft.persona]);

  const setP = (patch: Partial<PersonaInput>) =>
    setDraft((d) => ({ ...d, persona: { ...d.persona, ...patch } }));

  const setField = (key: keyof PersonaInput["fields"], value: string) =>
    setDraft((d) => ({ ...d, persona: { ...d.persona, fields: { ...d.persona.fields, [key]: value } } }));

  // M5 修复轮 P1-16：单朋友提示词包生效顺序（可改可排序；生效范围在插件中心改）。
  const [packList, setPackList] = useState<Array<{ id: string; name: string }>>([]);
  useEffect(() => {
    void (async () => {
      try {
        const packs = await pluginApi.list();
        setPackList(
          packs
            .filter((p) => p.enabled && (p.scope === "global" || p.scope === `friend:${friendId}`))
            .map((p) => ({ id: p.id, name: p.name })),
        );
      } catch {
        // 插件读取失败不阻塞编辑
      }
    })();
  }, [friendId]);
  const packOrder = useMemo(() => {
    const order = draft.persona.promptPacks ?? [];
    const ids = packList.map((p) => p.id);
    const head = order.filter((id) => ids.includes(id));
    const rest = ids.filter((id) => !head.includes(id));
    return [...head, ...rest];
  }, [draft.persona.promptPacks, packList]);
  // 批次C：自建提示词包（prompt_packs 表）——可编辑/启停/删除，计数含自建。
  // 插件包（pluginApi）与自建包同列展示：启用即每轮自动注入，芯片只临时插入一次。
  const [dbPacks, setDbPacks] = useState<PromptPackView[]>([]);
  const [packEdit, setPackEdit] = useState<null | {
    id: string | null;
    name: string;
    content: string;
    scope: "global" | "friend";
    enabled: boolean;
  }>(null);
  const [packBusy, setPackBusy] = useState(false);
  const reloadDbPacks = () => {
    if (typeof m9Api.promptPackList !== "function") return;
    void m9Api
      .promptPackList()
      .then((list) =>
        setDbPacks(list.filter((p) => p.scope === "global" || p.friendId === friendId)),
      )
      .catch(() => undefined);
  };
  useEffect(reloadDbPacks, [friendId]);
  const enabledPackCount =
    packList.length + dbPacks.filter((p) => p.enabled).length;

  const movePack = (index: number, delta: number) => {
    const next = [...packOrder];
    const j = index + delta;
    if (j < 0 || j >= next.length) return;
    const tmp = next[index];
    next[index] = next[j];
    next[j] = tmp;
    setP({ promptPacks: next });
  };

  const setSampling = (patch: Partial<SamplingInput>) =>
    setDraft((d) => ({
      ...d,
      persona: {
        ...d.persona,
        sampling: {
          temperature: null,
          topP: null,
          presencePenalty: null,
          frequencyPenalty: null,
          maxReplyTokens: null,
          ...(d.persona.sampling ?? {}),
          ...patch,
        },
      },
    }));

  /** 保存；返回朋友 id。重名走覆盖/副本/取消弹窗（创建流程 G4A）。 */
  const save = async (): Promise<string | null> => {
    if (!loaded) return null; // 审计⑪：加载完成前不可编辑保存
    if (saving) return null; // M5 修复轮 P1-32：保存连点防重（旧连点触发两次提交）
    setSaveError(null);
    const name = draft.name.trim();
    if (!name) {
      setSaveError("请填写网名");
      return null;
    }
    // 世界书上限（定版）：单个触发词 ≤20 字、条目内容 ≤500 字；超限不静默截断，定位到高级段改
    const loreMergedEarly = lorebook.map((x, i) =>
      kwText[i] !== undefined ? { ...x, keywords: parseTags(kwText[i]) } : x,
    );
    const badKw = loreMergedEarly.findIndex((x) => x.keywords.some((k) => k.length > 20));
    const badContent = loreMergedEarly.findIndex((x) => x.content.length > 500);
    if (badKw >= 0 || badContent >= 0) {
      setTab("advanced");
      setAdvancedOpen((o) => ({ ...o, worldbook: true }));
      setSaveError(
        badKw >= 0
          ? `世界书第 ${badKw + 1} 条有触发词超过 20 字，请缩短后再保存`
          : `世界书第 ${badContent + 1} 条内容超过 500 字，请缩短后再保存`,
      );
      return null;
    }
    setSaving(true);
    try {
      const target: FriendInput = {
        ...draft,
        name,
        remark: draft.remark?.trim() || null,
        groupName: draft.groupName?.trim() || null,
        // 标签输入未失焦时以文本为准（P1-32：逗号不被吞）
        tags: tagsText !== null ? parseTags(tagsText) : draft.tags,
        // 作息总开关/休息时回复随 schedule 写后端（新建同样走这里落库）
        schedule: { ...draft.schedule, enabled: scheduleOn, restReply: restMode },
      };
      if (isNew) {
        const dupId = await api.friendNameExists(name);
        if (dupId) {
          setDup({ id: dupId, name });
          return null;
        }
      }
      // 审计⑪：朋友 + 世界书同事务原子落库，失败不留半成品。
      // 世界书关键词未失焦的输入同样以文本为准（M5 修复轮 P1-32）
      const loreMerged = loreMergedEarly;
      const saved = await api.friendSaveFull(target, loreMerged);
      // 作息已随 target.schedule 写后端；localStorage 仅同步镜像供列表状态点
      setScheduleOn(saved.full.id, scheduleOn);
      setRestReplyMode(saved.full.id, restMode);
      setLorebook(loreMerged);
      setTagsText(null);
      setKwText({});
      setBaseline(JSON.stringify([target, loreMerged, scheduleOn, restMode, null, {}]));
      setDraft(target);
      return saved.full.id;
    } catch (e) {
      setSaveError(String(e));
      return null;
    } finally {
      setSaving(false);
    }
  };

  /** 重名三选一：覆盖（写入已有朋友）/ 副本（改名新建）/ 取消。 */
  const resolveDup = async (mode: "replace" | "copy" | "cancel") => {
    if (!dup) return;
    if (mode === "cancel") {
      if (!saving) setDup(null);
      return;
    }
    if (saving) return;
    setSaving(true);
    try {
      // M5 修复轮 P1-32：重名覆盖且编辑页世界书为空时保留原世界书（旧：静默清空）。
      let lore = lorebook;
      let keptLorebook = false;
      if (mode === "replace" && lore.length === 0) {
        try {
          const existing = await api.friendGet(dup.id);
          if (existing && existing.lorebook.length > 0) {
            lore = existing.lorebook;
            keptLorebook = true;
          }
        } catch {
          // 拉取失败按当前编辑内容落库
        }
      }
      const target: FriendInput =
        mode === "replace"
          ? { ...draft, id: dup.id, name: dup.name, tags: tagsText !== null ? parseTags(tagsText) : draft.tags, schedule: { ...draft.schedule, enabled: scheduleOn, restReply: restMode } }
          : { ...draft, id: null, name: `${dup.name}(副本)`, tags: tagsText !== null ? parseTags(tagsText) : draft.tags, schedule: { ...draft.schedule, enabled: scheduleOn, restReply: restMode } };
      // 审计⑪：原子落库。
      const saved = await api.friendSaveFull(target, lore);
      setScheduleOn(saved.full.id, scheduleOn);
      setRestReplyMode(saved.full.id, restMode);
      setDup(null);
      setLeaveGuard(null);
      if (keptLorebook) {
        setSaveError("已保留原世界书（本次编辑未修改世界书内容）");
      }
      replaceRoute(`/friend/${saved.full.id}`);
    } catch (e) {
      setSaveError(String(e));
    } finally {
      setSaving(false);
    }
  };

  const saveAndExit = async (intent: LeaveIntent) => {
    const id = await save();
    if (!id) return;
    setLeaveGuard(null);
    setLeaveDialog(null);
    if (isNew) {
      // G6B：创建完成落朋友详情
      replaceRoute(`/friend/${id}`);
    } else {
      forceLeave(intent, parentTab);
    }
  };

  const headerSave = async () => {
    const id = await save();
    if (!id) return;
    setLeaveGuard(null);
    if (isNew) {
      replaceRoute(`/friend/${id}`);
    } else {
      goBack(parentTab);
    }
  };

  if (loadError) {
    return (
      <section className="secondary-page" data-testid="secondary-P07" data-page-id="P07">
        <PageHeader title="编辑朋友" onBack={() => goBack(parentTab)} testId="secondary-header-P07" />
        <div className="state-card" data-testid="p07-load-error">
          <p>朋友不存在或加载失败</p>
          <button type="button" className="ghost-button" onClick={() => goBack(parentTab)}>
            返回
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="secondary-page" data-testid="secondary-P07" data-page-id="P07">
      <div className="page-scroll" data-testid="secondary-scroll-P07">
              <PageHeader
          title={isNew ? "新建朋友" : "编辑朋友"}
          onBack={() => goBack(parentTab)}
          testId="secondary-header-P07"
          right={
            <button type="button" className="text-button" onClick={() => void headerSave()} disabled={!loaded || saving} data-testid="p07-save">
              保存
            </button>
          }
        />
        {!loaded ? (
          <div className="skeleton-list" data-testid="p07-loading" aria-label="加载中">
            <div className="skeleton-row" />
            <div className="skeleton-row" />
          </div>
        ) : null}
        {saveError ? (
          <div className="form-error" role="alert" data-testid="p07-save-error">
            {saveError}
          </div>
        ) : null}
        <div className="segmented" role="tablist" aria-label="编辑分段">
          {(["basic", "persona", "advanced"] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              aria-selected={tab === t}
              className={`segmented__item ${tab === t ? "segmented__item--active" : ""}`}
              onClick={() => setTab(t)}
              data-testid={`p07-tab-${t}`}
            >
              {t === "basic" ? "基础" : t === "persona" ? "人设" : "高级"}
            </button>
          ))}
        </div>

        {tab === "basic" ? (
          <div data-testid="p07-basic">
            <div className="avatar-row">
              <button
                type="button"
                className="avatar-picker"
                onClick={() => avatarInput.current?.click()}
                aria-label="更换头像（可裁剪）"
                data-testid="p07-avatar"
              >
                {draft.avatar ? (
                  <img src={draft.avatar} alt="头像" className="avatar-picker__img" onError={hideBrokenImg} />
                ) : (
                  <Icon name="user" size={26} />
                )}
                <span>头像</span>
              </button>
              <button
                type="button"
                className="cover-picker"
                onClick={() => coverInput.current?.click()}
                aria-label="更换封面背景（可裁剪）"
                data-testid="p07-cover"
              >
                {draft.cover ? (
                  <img src={draft.cover} alt="封面" className="cover-picker__img" onError={hideBrokenImg} />
                ) : (
                  <span>选封面</span>
                )}
              </button>
              <input
                ref={avatarInput}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) setCropTarget({ file: f, kind: "avatar" });
                }}
              />
              <input
                ref={coverInput}
                type="file"
                accept="image/*"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) setCropTarget({ file: f, kind: "cover" });
                }}
              />
            </div>
            <label className="field">
              <span className="field__label">网名（必填）</span>
              <input className="field__input" value={draft.name} maxLength={40} onChange={(e) => setDraft({ ...draft, name: e.target.value })} data-testid="p07-name" />
              <span className="hint-line">他自己的昵称。详情页能看到，各处显示的不是它。</span>
            </label>
            <label className="field">
              <span className="field__label">备注（显示名）</span>
              <input className="field__input" value={draft.remark ?? ""} maxLength={40} placeholder="你给他起的备注" onChange={(e) => setDraft({ ...draft, remark: e.target.value })} data-testid="p07-remark" />
              <span className="hint-line">备注优先：消息列表、通讯录、聊天、动态各处显示的都是备注；留空则显示网名。</span>
            </label>
            <label className="field">
              <span className="field__label">签名</span>
              <input className="field__input" value={draft.signature ?? ""} maxLength={60} onChange={(e) => setDraft({ ...draft, signature: e.target.value })} data-testid="p07-signature" />
            </label>
            <label className="field">
              <span className="field__label">标签（逗号分隔）</span>
              <input
                className="field__input"
                value={tagsText ?? draft.tags.join(",")}
                onChange={(e) => setTagsText(e.target.value)}
                onBlur={() => {
                  if (tagsText !== null) {
                    setDraft({ ...draft, tags: parseTags(tagsText) });
                    setTagsText(null);
                  }
                }}
                data-testid="p07-tags"
              />
            </label>
            <div className="field">
              <label className="field__label" htmlFor="p07-group-input">分组</label>
              <div className="group-chip-row" role="group" aria-label="选择分组">
                {groupOptions.map((g) => (
                  <button
                    key={g}
                    type="button"
                    className={`friend-chip ${(draft.groupName ?? "") === g ? "friend-chip--active" : ""}`}
                    aria-pressed={(draft.groupName ?? "") === g}
                    data-testid={`p07-group-chip-${g}`}
                    onClick={() => setDraft({ ...draft, groupName: g })}
                  >
                    {g}
                  </button>
                ))}
                <button
                  type="button"
                  className={`friend-chip ${!(draft.groupName ?? "").trim() ? "friend-chip--active" : ""}`}
                  aria-pressed={!(draft.groupName ?? "").trim()}
                  data-testid="p07-group-chip-default"
                  onClick={() => setDraft({ ...draft, groupName: "" })}
                >
                  未分组
                </button>
              </div>
              <input id="p07-group-input" className="field__input" value={draft.groupName ?? ""} maxLength={20} placeholder="或输入新分组名（留空为未分组）" onChange={(e) => setDraft({ ...draft, groupName: e.target.value })} data-testid="p07-group" />
              <span className="hint-line">一位朋友只在一个分组；新建默认未分组，保存后通讯录筛选与分组段立即同步。</span>
            </div>
            <div className="field">
              <label className="field__label" htmlFor="p07-pat-input">拍一拍后缀</label>
              <input
                id="p07-pat-input"
                className="field__input"
                value={draft.schedule.patSuffix ?? ""}
                maxLength={12}
                placeholder="例如：的肩膀"
                onChange={(e) => setDraft({ ...draft, schedule: { ...draft.schedule, patSuffix: e.target.value } })}
                data-testid="p07-pat-suffix"
              />
              <div className="group-chip-row" role="group" aria-label="常用后缀">
                {["的肩膀", "的脑袋", "的后背", "的手", ""].map((preset) => (
                  <button
                    key={preset || "none"}
                    type="button"
                    className={`friend-chip ${(draft.schedule.patSuffix ?? "") === preset ? "friend-chip--active" : ""}`}
                    aria-pressed={(draft.schedule.patSuffix ?? "") === preset}
                    data-testid={`p07-pat-preset-${preset || "none"}`}
                    onClick={() => setDraft({ ...draft, schedule: { ...draft.schedule, patSuffix: preset } })}
                  >
                    {preset || "无后缀"}
                  </button>
                ))}
              </div>
              <span className="hint-line">聊天里双击头像拍一拍时跟在备注后面（无备注跟在网名后面），留空只显示名字。详情页也可改。</span>
            </div>
            <h3 className="section-title" data-testid="p07-schedule-title">作息</h3>
            <div className="field">
              <label className="switch-row" data-testid="p07-schedule-row">
                <span>
                  作息
                  <small>{scheduleOn ? "开启：按起床 / 睡觉时间走，休息时段灰点" : "关闭：没有作息，随时都能聊，恒绿点"}</small>
                </span>
                <input
                  type="checkbox"
                  aria-label="作息总开关"
                  checked={scheduleOn}
                  data-testid="p07-schedule-toggle"
                  onChange={(e) => setScheduleOnState(e.target.checked)}
                />
              </label>
              {scheduleOn ? (
                <>
                  <div className="field__row">
                    <label className="field">
                      <span className="field__label">起床</span>
                      <input
                        className="field__input"
                        type="time"
                        value={draft.schedule.start}
                        onChange={(e) => setDraft({ ...draft, schedule: { ...draft.schedule, start: e.target.value } })}
                        data-testid="p07-wake-start"
                      />
                    </label>
                    <label className="field">
                      <span className="field__label">睡觉</span>
                      <input
                        className="field__input"
                        type="time"
                        value={draft.schedule.end}
                        onChange={(e) => setDraft({ ...draft, schedule: { ...draft.schedule, end: e.target.value } })}
                        data-testid="p07-wake-end"
                      />
                    </label>
                  </div>
                  <span className="field__label">休息时回复</span>
                  <div className="segmented segmented--sub" role="group" aria-label="休息时回复" data-testid="p07-rest-reply">
                    {REST_REPLY_OPTIONS.map(([mode, label]) => (
                      <button
                        key={mode}
                        type="button"
                        className={`segmented__item ${restMode === mode ? "segmented__item--active" : ""}`}
                        data-testid={`p07-rest-reply-${mode}`}
                        aria-pressed={restMode === mode}
                        onClick={() => setRestModeState(mode)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <span className="hint-line" data-testid="p07-rest-reply-hint">
                    {restMode === "offline"
                      ? "未启用：休息时不回复，消息留着、对方在线后再回，不消耗 Token。"
                      : restMode === "sleepy"
                        ? "困倦简短：回复变短、带一点睡意，像被吵醒但愿意陪你聊。"
                        : "启用：休息时段（灰点）发消息也照常回复。"}
                  </span>
                </>
              ) : (
                <span className="hint-line" data-testid="p07-schedule-off-hint">
                  已关闭作息：这位朋友没有作息，随时随地都能聊，状态点恒为绿点，永不进入休息。
                  起床 / 睡觉时间与休息时回复设置保留，重新开启作息后恢复。保存后生效。
                </span>
              )}
            </div>
            <div className="field__row">
              <label className="field">
                <span className="field__label">性别</span>
                <input className="field__input" value={draft.gender ?? ""} maxLength={20} onChange={(e) => setDraft({ ...draft, gender: e.target.value })} data-testid="p07-gender" />
              </label>
              <label className="field">
                <span className="field__label">年龄</span>
                <input
                  className="field__input"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={999}
                  value={draft.age ?? ""}
                  onChange={(e) => setDraft({ ...draft, age: e.target.value === "" ? null : Number(e.target.value) })}
                  onBlur={(e) => {
                    const v = clampNumStr(e.target.value, 0, 999);
                    if (v !== e.target.value) setDraft({ ...draft, age: v === "" ? null : Number(v) });
                  }}
                  data-testid="p07-age"
                />
              </label>
            </div>
            <div className="field__row">
              <label className="field">
                <span className="field__label">生日</span>
                <input className="field__input" type="date" value={draft.birthday ?? ""} onChange={(e) => setDraft({ ...draft, birthday: e.target.value || null })} data-testid="p07-birthday" />
              </label>
              <label className="field">
                <span className="field__label">地区</span>
                <input className="field__input" value={draft.region ?? ""} maxLength={40} onChange={(e) => setDraft({ ...draft, region: e.target.value })} data-testid="p07-region" />
              </label>
            </div>
          </div>
        ) : null}

        {tab === "basic" ? (
          <button type="button" className="primary-button" disabled={!loaded || saving} data-testid="p07-save-bottom-basic" onClick={() => void headerSave()}>
            {saving ? "保存中…" : "保存"}
          </button>
        ) : null}

        {tab === "persona" ? (
          <div data-testid="p07-persona">
            <div className="segmented segmented--sub" role="group" aria-label="人设写法">
              <button
                type="button"
                className={`segmented__item ${draft.persona.mode === "structured" ? "segmented__item--active" : ""}`}
                onClick={() => setP({ mode: "structured" })}
                data-testid="p07-persona-structured"
              >
                结构化
              </button>
              <button
                type="button"
                className={`segmented__item ${draft.persona.mode === "text" ? "segmented__item--active" : ""}`}
                onClick={() => setP({ mode: "text" })}
                data-testid="p07-persona-text"
              >
                自由文本
              </button>
            </div>
            <p className="hint-line">两种写法数据互通（切回不丢内容）；高级区可用角色卡/世界书术语。</p>
            {draft.persona.mode === "structured" ? (
              <>
                {([
                  ["personality", "性格", 3],
                  ["background", "背景", 3],
                  ["speaking", "说话方式", 2],
                  ["relation", "关系定位", 2],
                ] as const).map(([key, label, rows]) => (
                  <label className="field" key={key}>
                    <span className="field__label">{label}</span>
                    <textarea
                      className="field__input field__input--area"
                      rows={rows}
                      value={draft.persona.fields[key]}
                      onChange={(e) => setField(key, e.target.value)}
                      data-testid={`p07-field-${key}`}
                    />
                    {key === "personality" ? (
                      <span className="hint-line">结构化人设分字段注入，比一整段自由文本更省 Token。</span>
                    ) : null}
                  </label>
                ))}
                <label className="field">
                  <span className="field__label">开场白</span>
                  <textarea
                    className="field__input field__input--area"
                    rows={2}
                    value={draft.persona.greeting}
                    onChange={(e) => setP({ greeting: e.target.value })}
                    data-testid="p07-greeting-persona"
                  />
                  <span className="hint-line">新会话第一条由他先说；导出角色卡时一并带上。</span>
                </label>
                <label className="field">
                  <span className="field__label">底线</span>
                  <textarea
                    className="field__input field__input--area"
                    rows={2}
                    value={draft.persona.fields.bottomLine}
                    onChange={(e) => setField("bottomLine", e.target.value)}
                    data-testid="p07-field-bottomLine"
                  />
                </label>
              </>
            ) : (
              <label className="field">
                <span className="field__label">自由文本人设</span>
                <textarea
                  className="field__input field__input--area"
                  rows={10}
                  value={draft.persona.text}
                  onChange={(e) => setP({ text: e.target.value })}
                  data-testid="p07-persona-free"
                />
              </label>
            )}
            <div className="token-note" data-testid="p07-token-note">
              {personaText.length} 字 · 粗略估算约 {formatTokens(roughTokens(personaText))} Token（粗略估算，不计量不落库）
              {roughTokens(personaText) > ROUGH_TOKEN_WARN ? (
                <span className="form-error" data-testid="p07-token-warn">
                  人设偏长：建议把细节移到世界书按触发注入，更省 Token
                </span>
              ) : null}
            </div>
            {/* 提示词包（定版 sheet-packs）：启用的包每轮自动注入并计入上下文条
                （不占记忆的 600）；表情面板芯片只临时插入一次。计数含自建包。 */}
            <div className="token-note" data-testid="p07-pack-order">
              <div className="field__label" data-testid="p07-pack-count">
                提示词包（已启用 {enabledPackCount} 个，含自建 {dbPacks.filter((p) => p.enabled).length} 个）
              </div>
              <p className="hint-line">启用的包每轮自动注入，占用计入上下文条；临时芯片只插入一次。插件包可调生效顺序，自建包可直接编辑。</p>
              {packOrder.map((pid, i) => (
                <div key={pid} className="prompt-order-row">
                  <span>{packList.find((x) => x.id === pid)?.name ?? pid}（插件）</span>
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={i === 0}
                    aria-label={`上移提示词包 ${packList.find((x) => x.id === pid)?.name ?? pid}`}
                    onClick={() => movePack(i, -1)}
                  >
                    上移
                  </button>
                  <button
                    type="button"
                    className="ghost-button"
                    disabled={i === packOrder.length - 1}
                    aria-label={`下移提示词包 ${packList.find((x) => x.id === pid)?.name ?? pid}`}
                    onClick={() => movePack(i, 1)}
                  >
                    下移
                  </button>
                </div>
              ))}
              {dbPacks.map((p) => (
                <div key={p.id} className="prompt-order-row" data-testid={`p07-pack-row-${p.id}`}>
                  <span>
                    {p.name}
                    <small className="menu-item__hint">
                      自建 · {p.scope === "global" ? "全局" : "仅当前朋友"} · 约 {roughTokens(p.content)} Token/轮
                    </small>
                  </span>
                  <label className="pack-switch">
                    <input
                      type="checkbox"
                      aria-label={`启用提示词包 ${p.name}`}
                      checked={p.enabled}
                      data-testid={`p07-pack-enabled-${p.id}`}
                      onChange={async (e) => {
                        const next = e.target.checked;
                        setDbPacks((list) => list.map((x) => (x.id === p.id ? { ...x, enabled: next } : x)));
                        try {
                          await m9Api.promptPackSetEnabled(p.id, next);
                        } catch {
                          setDbPacks((list) => list.map((x) => (x.id === p.id ? { ...x, enabled: !next } : x)));
                          setEditToast("启停没成功，再试一次");
                        }
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    className="ghost-button"
                    data-testid={`p07-pack-edit-${p.id}`}
                    onClick={() =>
                      setPackEdit({ id: p.id, name: p.name, content: p.content, scope: p.scope, enabled: p.enabled })
                    }
                  >
                    编辑
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="ghost-button"
                data-testid="p07-pack-new"
                onClick={() => setPackEdit({ id: null, name: "", content: "", scope: "global", enabled: true })}
              >
                新建提示词包
              </button>
            </div>
          </div>
        ) : null}

        {tab === "persona" ? (
          <>
            <div className="detail-actions detail-actions--switches">
              <button
                type="button"
                className="switch-row switch-row--link"
                data-testid="p07-persona-worldbook"
                onClick={() => {
                  setTab("advanced");
                  setAdvancedOpen((o) => ({ ...o, worldbook: true }));
                }}
              >
                <span>
                  世界书条目（高级 · 触发式注入）
                  <small>{lorebook.length > 0 ? `已添加 ${lorebook.length} 条，点按查看与编辑` : "还没有条目，点按去添加"}</small>
                </span>
                <span className="row-value">＋ 添加</span>
                <Icon name="chevron-right" size={18} className="entry-row__chevron" />
              </button>
            </div>
            <button type="button" className="primary-button" disabled={!loaded || saving} data-testid="p07-save-bottom-persona" onClick={() => void headerSave()}>
              {saving ? "保存中…" : "保存"}
            </button>
          </>
        ) : null}

        {tab === "advanced" ? (
          <div data-testid="p07-advanced">
            <p className="hint-line">这六个拉条只影响这位朋友怎么说话、每轮花多少 Token。不懂就别动，默认值就是推荐值；调乱了点最下面「恢复推荐值」。</p>

            <button
              type="button"
              className="fold-header"
              onClick={() => setAdvancedOpen((s) => ({ ...s, worldbook: !s.worldbook }))}
              aria-expanded={advancedOpen.worldbook}
              data-testid="p07-fold-worldbook"
            >
              世界书（{lorebook.length} 条）<Icon name="chevron-right" size={16} className="fold-header__chevron" />
            </button>
            {advancedOpen.worldbook ? (
              <div data-testid="p07-worldbook">
                <p className="hint-line">对话里出现触发词时，这条设定才注入，平时不占 Token。单个触发词最多 20 字，条目内容最多 500 字。</p>
                {lorebook.length === 0 ? (
                  <div className="worldbook-empty" data-testid="p07-worldbook-empty">
                    <p className="worldbook-empty__title">还没有世界书条目</p>
                    <p className="worldbook-empty__hint">把不常提到的设定放这里，触发时才注入，更省 Token。</p>
                    <button
                      type="button"
                      className="worldbook-add"
                      onClick={() => setLorebook((list) => [...list, { id: null, title: "", keywords: [], content: "", enabled: true, constant: false }])}
                      data-testid="p07-wb-add"
                    >
                      <Icon name="plus" size={16} /> 添加条目
                    </button>
                  </div>
                ) : null}
                {lorebook.map((e, i) => (
                  <div className="worldbook-item" key={e.id ?? i}>
                    <label className="field">
                      <span className="field__label">条目名</span>
                      <input className="field__input" value={e.title} onChange={(ev) => setLorebook((list) => list.map((x, j) => (j === i ? { ...x, title: ev.target.value } : x)))} data-testid={`p07-wb-title-${i}`} />
                    </label>
                    <label className="field">
                      <span className="field__label">触发词（逗号分隔，单个 ≤20 字；常驻条目可不填）</span>
                      <input
                        className="field__input"
                        value={kwText[i] ?? e.keywords.join(",")}
                        onChange={(ev) => setKwText((m) => ({ ...m, [i]: ev.target.value }))}
                        onBlur={() => {
                          if (kwText[i] !== undefined) {
                            const kws = parseTags(kwText[i]);
                            setLorebook((list) => list.map((x, j) => (j === i ? { ...x, keywords: kws } : x)));
                            setKwText((m) => {
                              const { [i]: _drop, ...rest } = m;
                              return rest;
                            });
                          }
                        }}
                        data-testid={`p07-wb-keys-${i}`}
                        aria-invalid={parseTags(kwText[i] ?? e.keywords.join(",")).some((k) => k.length > 20)}
                      />
                      {parseTags(kwText[i] ?? e.keywords.join(",")).some((k) => k.length > 20) ? (
                        <span className="form-error" data-testid={`p07-wb-keys-error-${i}`}>有触发词超过 20 字，保存前请缩短</span>
                      ) : null}
                    </label>
                    <label className="field">
                      <span className="field__label">设定内容（{e.content.length}/500）</span>
                      <textarea className="field__input field__input--area" rows={3} maxLength={500} value={e.content} onChange={(ev) => setLorebook((list) => list.map((x, j) => (j === i ? { ...x, content: ev.target.value } : x)))} data-testid={`p07-wb-content-${i}`} />
                      {e.content.length > 500 ? (
                        <span className="form-error" data-testid={`p07-wb-content-error-${i}`}>内容超过 500 字，保存前请缩短</span>
                      ) : null}
                    </label>
                    <div className="field__row">
                      <label className="check-row">
                        <input type="checkbox" aria-label="启用这条世界书" checked={e.enabled} onChange={(ev) => setLorebook((list) => list.map((x, j) => (j === i ? { ...x, enabled: ev.target.checked } : x)))} />
                        <span>启用</span>
                      </label>
                      <label className="check-row">
                        <input type="checkbox" aria-label="常驻注入这条世界书" checked={e.constant} onChange={(ev) => setLorebook((list) => list.map((x, j) => (j === i ? { ...x, constant: ev.target.checked } : x)))} />
                        <span>常驻注入</span>
                      </label>
                      <button
                        type="button"
                        className="ghost-button ghost-button--sm"
                        onClick={() => { setKwText({}); setLorebook((list) => list.filter((_, j) => j !== i)); }}
                        data-testid={`p07-wb-delete-${i}`}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))}
                {lorebook.length > 0 ? (
                  <button
                    type="button"
                    className="worldbook-add worldbook-add--block"
                    onClick={() => setLorebook((list) => [...list, { id: null, title: "", keywords: [], content: "", enabled: true, constant: false }])}
                    data-testid="p07-wb-add"
                  >
                    <Icon name="plus" size={16} /> 添加条目
                  </button>
                ) : null}
              </div>
            ) : null}

            <button
              type="button"
              className="fold-header"
              onClick={() => setAdvancedOpen((s) => ({ ...s, opening: !s.opening }))}
              aria-expanded={advancedOpen.opening}
              data-testid="p07-fold-opening"
            >
              开场白 / 示例对话 / 系统提示词覆盖<Icon name="chevron-right" size={16} className="fold-header__chevron" />
            </button>
            {advancedOpen.opening ? (
              <div data-testid="p07-opening">
                <label className="field">
                  <span className="field__label">开场白（第一条消息）</span>
                  <textarea className="field__input field__input--area" rows={3} value={draft.persona.greeting} onChange={(e) => setP({ greeting: e.target.value })} data-testid="p07-greeting" />
                </label>
                <label className="field">
                  <span className="field__label">示例对话</span>
                  <textarea className="field__input field__input--area" rows={4} value={draft.persona.examples} onChange={(e) => setP({ examples: e.target.value })} data-testid="p07-examples" />
                </label>
                <label className="field">
                  <span className="field__label">系统提示词覆盖（留空用默认规则）</span>
                  <textarea className="field__input field__input--area" rows={3} value={draft.persona.systemPromptOverride} onChange={(e) => setP({ systemPromptOverride: e.target.value })} data-testid="p07-sysprompt" />
                </label>
              </div>
            ) : null}

            <button
              type="button"
              className="fold-header"
              onClick={() => setAdvancedOpen((s) => ({ ...s, params: !s.params }))}
              aria-expanded={advancedOpen.params}
              data-testid="p07-fold-params"
            >
              采样参数 / 回复长度上限<Icon name="chevron-right" size={16} className="fold-header__chevron" />
            </button>
            {advancedOpen.params ? (
              <div data-testid="p07-params">
                <p className="hint-line">
                  未单独设置时按推荐值显示，拖动后才单独保存；单轮上限留空为不限。
                </p>
                {SAMPLING_SLIDERS.map(({ key, label, min, max, step, rec, ends, help }) => {
                  const value = draft.persona.sampling?.[key] ?? rec;
                  return (
                    <div className="field" key={key} data-testid={`p07-slider-${key}`}>
                      <span className="field__label">
                        {label}：{value}
                        {value === rec ? "（推荐）" : `（推荐 ${rec}）`}
                      </span>
                      <input
                        className="field__input"
                        type="range"
                        min={min}
                        max={max}
                        step={step}
                        value={value}
                        aria-label={label}
                        aria-valuetext={`${value}${value === rec ? "，推荐值" : `，推荐 ${rec}`}`}
                        onChange={(e) => setSampling({ [key]: Number(e.target.value) } as Partial<SamplingInput>)}
                        data-testid={`p07-sampling-${key}`}
                      />
                      <span className="slider-ends"><span>{ends[0]}</span><span>{ends[1]}</span></span>
                      <span className="hint-line">{help}</span>
                      <button
                        type="button"
                        className="ghost-button ghost-button--sm"
                        data-testid={`p07-sampling-reset-${key}`}
                        onClick={() => setSampling({ [key]: rec } as Partial<SamplingInput>)}
                      >
                        恢复推荐值 {rec}
                      </button>
                    </div>
                  );
                })}
                <div className="field" data-testid="p07-slider-maxReplyTokens">
                  <span className="field__label">
                    单轮最大输出 Token：{draft.persona.sampling?.maxReplyTokens != null ? formatTokens(draft.persona.sampling.maxReplyTokens) : "不限"}
                    {draft.persona.sampling?.maxReplyTokens === 1024 ? "（推荐）" : "（推荐 1K，留空不限）"}
                  </span>
                  <input
                    className="field__input"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    placeholder="留空为不限（推荐 1024）"
                    value={draft.persona.sampling?.maxReplyTokens ?? ""}
                    aria-label="单轮最大输出 Token（留空不限）"
                    onChange={(e) => {
                      const v = e.target.value.trim();
                      setSampling({ maxReplyTokens: v === "" ? null : Math.max(1, Math.floor(Number(v)) || 1) });
                    }}
                    data-testid="p07-max-reply"
                  />
                  <span className="hint-line">
                    一条回复最多能写多长，这是上限、不是目标。调小：回复更短、更省 Token，但长话可能被截断；
                    调大能写长篇，每轮也更贵；留空则不限（由模型自身上限决定）。推荐 512–1024。
                  </span>
                  <div className="field__row">
                    <button
                      type="button"
                      className="ghost-button ghost-button--sm"
                      data-testid="p07-sampling-reset-maxReplyTokens"
                      onClick={() => setSampling({ maxReplyTokens: 1024 })}
                    >
                      恢复推荐值 1024
                    </button>
                    <button
                      type="button"
                      className="ghost-button ghost-button--sm"
                      data-testid="p07-max-reply-unlimited"
                      onClick={() => setSampling({ maxReplyTokens: null })}
                    >
                      不限
                    </button>
                  </div>
                </div>
                {/* M9⑪：采样「携带对话轮数」入库生效（一问一答=1 轮；决定发给模型的最近历史长度） */}
                <div className="field" data-testid="p07-slider-carryTurns">
                  <span className="field__label">
                    历史携带轮数：{draft.persona.sampling?.carryTurns ?? 15}
                    {(draft.persona.sampling?.carryTurns ?? 15) === 15 ? "（推荐）" : "（推荐 15）"}
                  </span>
                  <input
                    className="field__input"
                    type="range"
                    min={5}
                    max={100}
                    step={5}
                    value={draft.persona.sampling?.carryTurns ?? 15}
                    aria-label="历史携带轮数"
                    aria-valuetext={`${draft.persona.sampling?.carryTurns ?? 15} 轮${(draft.persona.sampling?.carryTurns ?? 15) === 15 ? "，推荐值" : "，推荐 15"}`}
                    onChange={(e) => setSampling({ carryTurns: Number(e.target.value) })}
                    data-testid="p07-carry-turns"
                  />
                  <span className="slider-ends"><span>← 省 Token</span><span>记得住上文 · 更贵 →</span></span>
                  <span className="hint-line">
                    每轮把最近多少轮对话原样带给模型。调大：更记得住上文，但每轮输入更贵；调小：省 Token，更早的内容靠摘要与记忆补。推荐 10–20，默认 15。
                  </span>
                  <button
                    type="button"
                    className="ghost-button ghost-button--sm"
                    data-testid="p07-sampling-reset-carryTurns"
                    onClick={() => setSampling({ carryTurns: 15 })}
                  >
                    恢复推荐值 15
                  </button>
                </div>
                <button
                  type="button"
                  className="ghost-button"
                  data-testid="p07-params-reset-all"
                  onClick={() =>
                    setSampling({
                      temperature: 0.8,
                      topP: 0.9,
                      presencePenalty: 0.3,
                      frequencyPenalty: 0.2,
                      maxReplyTokens: 1024,
                      carryTurns: 15,
                    })
                  }
                >
                  恢复推荐值
                </button>
              </div>
            ) : null}

            {/* 定版高级区末尾：注入记忆 / 绑定模型行组 + 导出 + 删除 */}
            <div className="detail-actions detail-actions--switches" data-testid="p07-advanced-rows">
              <label className="switch-row" data-testid="p07-memory-inject-row">
                <span>
                  注入记忆
                  <small>{isNew
                    ? "NMAFC 三层衰减；每轮上限 600 Token，只算记忆。保存这位朋友后可关闭"
                    : "NMAFC 三层衰减；每轮上限 600 Token，只算记忆。关闭后聊天不再注入记忆与摘要（记录不停）"}</small>
                </span>
                <input
                  type="checkbox"
                  aria-label="注入记忆"
                  data-testid="p07-memory-inject-switch"
                  checked={memoryInject}
                  disabled={isNew || memoryInjectBusy}
                  onChange={async (e) => {
                    const next = e.target.checked;
                    setMemoryInject(next);
                    setMemoryInjectBusy(true);
                    try {
                      await api.settingSet(`memory.inject.${friendId}`, next ? "1" : "0");
                      setEditToast(next ? "已开启注入记忆" : "已关闭注入记忆");
                    } catch {
                      setMemoryInject(!next);
                      setEditToast("设置保存失败，已还原");
                    } finally {
                      setMemoryInjectBusy(false);
                    }
                  }}
                />
              </label>
              {!isNew ? (
                <button
                  type="button"
                  className="switch-row switch-row--link"
                  data-testid="p07-bind-row"
                  onClick={() => {
                    if (dirty) setLeaveDialog({ kind: "nav", path: `/friend/${friendId}` });
                    else replaceRoute(`/friend/${friendId}`);
                  }}
                >
                  <span>绑定模型<small>点按去朋友详情更换</small></span>
                  <span className="row-value">{boundModel ?? "未绑定"}</span>
                  <Icon name="chevron-right" size={18} className="entry-row__chevron" />
                </button>
              ) : null}
            </div>
            {!isNew ? (
              <div className="advanced-danger-zone">
                <button
                  type="button"
                  className="ghost-button"
                  data-testid="p07-goto-detail-export"
                  onClick={() => {
                    if (dirty) setLeaveDialog({ kind: "nav", path: `/friend/${friendId}` });
                    else replaceRoute(`/friend/${friendId}`);
                  }}
                >
                  导出这位朋友的数据
                </button>
                <p className="hint-line">
                  导出数据是这位朋友自己的留底/换机包（人设、聊天、记忆、动态可选范围，永不含 API 密钥与他人数据）；
                  导出角色卡只含人设、开场白与世界书，适合分享。两者都在朋友详情 ⋯ 菜单里。
                </p>
                <button
                  type="button"
                  className="danger-button"
                  data-testid="p07-delete-friend"
                  onClick={() => setDeleteOpen(true)}
                >
                  删除这位朋友
                </button>
              </div>
            ) : null}
          </div>
        ) : null}

      </div>

      {packEdit ? (
        <Sheet
          onClose={() => setPackEdit(null)}
          testId="p07-pack-edit-sheet"
          tall
          closeOnMask={false}
          closeDisabled={packBusy}
          title={<>{packEdit.id ? "编辑提示词包" : "新建提示词包"}</>}
        >
          <label className="field">
            <span className="field__label">名称</span>
            <input
              className="field__input"
              value={packEdit.name}
              maxLength={16}
              placeholder="例如：温柔语气"
              data-testid="p07-pack-name"
              onChange={(e) => setPackEdit({ ...packEdit, name: e.target.value })}
            />
          </label>
          <label className="field">
            <span className="field__label">内容</span>
            <textarea
              className="field__input field__input--area"
              rows={4}
              maxLength={1000}
              placeholder="每轮注入的提示词…"
              data-testid="p07-pack-content"
              value={packEdit.content}
              onChange={(e) => setPackEdit({ ...packEdit, content: e.target.value })}
            />
            <span className="hint-line">
              预计每轮约 {roughTokens(packEdit.content)} Token（按字数粗估，实际以接口 usage 为准）
            </span>
          </label>
          <div className="field">
            <span className="field__label">适用范围</span>
            <div className="segmented segmented--sub" role="group" aria-label="适用范围">
              <button
                type="button"
                className={`segmented__item ${packEdit.scope === "global" ? "segmented__item--active" : ""}`}
                aria-pressed={packEdit.scope === "global"}
                data-testid="p07-pack-scope-global"
                onClick={() => setPackEdit({ ...packEdit, scope: "global" })}
              >
                全局
              </button>
              <button
                type="button"
                className={`segmented__item ${packEdit.scope === "friend" ? "segmented__item--active" : ""}`}
                aria-pressed={packEdit.scope === "friend"}
                data-testid="p07-pack-scope-friend"
                disabled={isNew}
                onClick={() => setPackEdit({ ...packEdit, scope: "friend" })}
              >
                仅当前朋友
              </button>
            </div>
            <span className="hint-line">启用的包每轮自动注入并计入上下文条；表情面板芯片只临时插入一次。</span>
          </div>
          <label className="switch-row">
            <span>启用（每轮自动注入）</span>
            <input
              type="checkbox"
              aria-label="启用提示词包"
              checked={packEdit.enabled}
              data-testid="p07-pack-enabled"
              onChange={(e) => setPackEdit({ ...packEdit, enabled: e.target.checked })}
            />
          </label>
          <div className="form-actions">
            <button type="button" className="ghost-button" disabled={packBusy} onClick={() => setPackEdit(null)}>
              取消
            </button>
            <button
              type="button"
              className="primary-button"
              data-testid="p07-pack-save"
              disabled={packBusy || !packEdit.name.trim() || !packEdit.content.trim()}
              onClick={async () => {
                setPackBusy(true);
                try {
                  await m9Api.promptPackSave({
                    id: packEdit.id,
                    name: packEdit.name.trim(),
                    content: packEdit.content,
                    scope: packEdit.scope,
                    friendId: packEdit.scope === "friend" ? friendId : null,
                    enabled: packEdit.enabled,
                  });
                  setPackEdit(null);
                  reloadDbPacks();
                  setEditToast("提示词包已保存");
                } catch (e) {
                  setEditToast(`保存没成功：${String(e)}`);
                } finally {
                  setPackBusy(false);
                }
              }}
            >
              {packBusy ? "保存中…" : "保存"}
            </button>
          </div>
          {packEdit.id ? (
            <button
              type="button"
              className="danger-button"
              data-testid="p07-pack-delete"
              disabled={packBusy}
              onClick={async () => {
                setPackBusy(true);
                try {
                  await m9Api.promptPackDelete(packEdit.id!);
                  setPackEdit(null);
                  reloadDbPacks();
                  setEditToast("提示词包已删除");
                } catch {
                  setEditToast("删除没成功，再试一次");
                } finally {
                  setPackBusy(false);
                }
              }}
            >
              删除这个包
            </button>
          ) : null}
        </Sheet>
      ) : null}

      {deleteOpen ? (
        <Sheet onClose={() => setDeleteOpen(false)} testId="p07-delete-sheet" closeOnMask={false} closeDisabled={deleting} title={<>删除这位朋友？</>}>
          <p className="form-error">
            人设、记忆、聊天记录与他的动态会一并删除，无法恢复。建议先把这位朋友的数据单独导出留底。
          </p>
          <div className="leave-actions">
            <button
              type="button"
              className="ghost-button"
              data-testid="p07-delete-export-first"
              onClick={() => {
                setDeleteOpen(false);
                if (dirty) setLeaveDialog({ kind: "nav", path: `/friend/${friendId}` });
                else replaceRoute(`/friend/${friendId}`);
              }}
            >
              先导出他的数据
            </button>
            <button
              type="button"
              className="danger-button"
              data-testid="p07-delete-confirm"
              disabled={deleting}
              onClick={async () => {
                if (deleting) return;
                setDeleting(true);
                try {
                  await api.friendDelete(friendId);
                  setLeaveGuard(null);
                  goBack("contacts");
                } catch (e) {
                  setEditToast(`删除没成功：${String(e)}`);
                  setDeleting(false);
                }
              }}
            >
              {deleting ? "删除中…" : "确认删除"}
            </button>
            <button type="button" className="ghost-button" disabled={deleting} onClick={() => setDeleteOpen(false)}>
              取消
            </button>
          </div>
        </Sheet>
      ) : null}

      {editToast ? (
        <div className="toast" role="status" data-testid="p07-toast" onClick={() => setEditToast(null)}>
          {editToast}
        </div>
      ) : null}

      {cropTarget ? (
        <ImageCropper
          file={cropTarget.file}
          aspect={cropTarget.kind === "avatar" ? "square" : "wide"}
          title={cropTarget.kind === "avatar" ? "裁剪头像" : "裁剪封面背景"}
          onCancel={() => setCropTarget(null)}
          onConfirm={(dataUrl) => {
            setDraft((d) => ({ ...d, [cropTarget.kind]: dataUrl }));
            setCropTarget(null);
          }}
        />
      ) : null}
      {leaveDialog ? (
        <Sheet onClose={() => setLeaveDialog(null)} testId="p07-leave-dialog" closeOnMask={false} closeDisabled={saving} title={<>有未保存的修改</>}>
            <p className="hint-line">离开前要保存对这位朋友的修改吗？</p>
            <div className="leave-actions">
              <button type="button" className="primary-button" disabled={saving} onClick={() => void saveAndExit(leaveDialog)} data-testid="p07-leave-save">
                <Icon name="save" size={20} />
                保存并退出
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={saving}
                onClick={() => {
                  setLeaveGuard(null);
                  setLeaveDialog(null);
                  forceLeave(leaveDialog, parentTab);
                }}
                data-testid="p07-leave-discard"
              >
                <Icon name="trash-2" size={20} />
                不保存退出
              </button>
              <button type="button" className="ghost-button" disabled={saving} onClick={() => setLeaveDialog(null)} data-testid="p07-leave-stay">
                <Icon name="pencil" size={20} />
                继续编辑
              </button>
            </div>
        </Sheet>
      ) : null}

      {dup ? (
        <Sheet onClose={() => void resolveDup("cancel")} testId="p07-dup-dialog" closeOnMask={false} closeDisabled={saving} title={<>已有同网名朋友「{dup.name}」</>}>
            <div className="leave-actions">
              <button type="button" className="primary-button" disabled={saving} onClick={() => void resolveDup("replace")} data-testid="p07-dup-replace">
                覆盖（用当前内容替换他）
              </button>
              <button type="button" className="ghost-button" disabled={saving} onClick={() => void resolveDup("copy")} data-testid="p07-dup-copy">
                存为副本
              </button>
              <button type="button" className="ghost-button" disabled={saving} onClick={() => void resolveDup("cancel")} data-testid="p07-dup-cancel">
                取消
              </button>
            </div>
        </Sheet>
      ) : null}

      {saving ? <div className="saving-tip" data-testid="p07-saving">保存中…</div> : null}
    </section>
  );
}
