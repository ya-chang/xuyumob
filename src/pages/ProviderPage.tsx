import { HoldConfirmButton } from "../components/HoldConfirm";
import { Sheet } from "../components/Sheet";
import { SegmentedThumb } from "../components/SegmentedThumb";
import { PageSkeleton } from "../components/PageSkeleton";
import { useToast } from "../hooks/useToast";
// P12 模型服务页（S2 2L：N1A N2A N3A N4A N5B N6A N7A）。
// 打开页面零请求零 Token：只读本地 DB（服务商/设置），测试连接是用户主动动作。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FoldSection } from "../components/FoldSection";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { PROVIDER_PRESETS, presetById, type ProviderPreset } from "../data/providerPresets";
import {
  KEY_GUIDE_STEPS,
  deriveProviderName,
  friendlyProbeError,
  friendlyProbeLine,
  normalizeQuickBaseUrl,
  parseQuickPaste,
  selfCheckItems,
} from "../lib/provider-quick";
import {
  api,
  DEFAULT_BUDGET,
  SETTING_KEYS,
  type FriendBrief,
  type ProviderInput,
  type ProviderView,
  type TestResult,
  m9Api,
  type TokenBudgetStatusView,
} from "../lib/api";
import { goBack, navigate, type TabKey } from "../lib/router";
import { clampNumStr, formatTokens } from "../lib/num";
import { displayName } from "../lib/display";
import { ModelSelect } from "../components/ModelSelect";
import { builtinModelWindow, resolveModelWindow, windowSourceLabel, type WindowSource } from "../lib/model-window";
import type { ModelInfo } from "../lib/api";

type LoadState = "loading" | "ready" | "error";

interface Draft {
  id: string | null;
  name: string;
  presetId: string | null;
  baseUrl: string;
  model: string;
  contextWindow: string;
  /** 窗口来源（服务商标注/内置表/手填/已保存），界面明示不冒充 */
  contextWindowSource: WindowSource | null;
  /** 用户手填过窗口：自动回填不覆盖，换模型时提示可能失效 */
  windowManual: boolean;
  apiKey: string;
  clearKey: boolean;
  allowPrivateHttp: boolean;
  /** 「已保存」徽标以真实 keyStatus 为准（M3 审计⑫），非 draft 局部状态 */
  keyExists: boolean;
}

function emptyDraft(): Draft {
  return {
    id: null,
    name: "",
    presetId: null,
    baseUrl: "",
    model: "",
    contextWindow: "",
    contextWindowSource: null,
    windowManual: false,
    apiKey: "",
    clearKey: false,
    allowPrivateHttp: false,
    keyExists: false,
  };
}

function draftFromPreset(p: ProviderPreset): Draft {
  // 1.0.18：预设默认模型命中内置标注表即回填窗口并标来源，不再等 /models 标注
  const builtin = builtinModelWindow(p.defaultModel);
  return {
    ...emptyDraft(),
    name: p.name,
    presetId: p.id,
    baseUrl: p.baseUrl,
    model: p.defaultModel,
    contextWindow: builtin != null ? String(builtin) : "",
    contextWindowSource: builtin != null ? "builtin" : null,
    // 审计⑪：Ollama 等私网预设不自动勾选放开明文，必须用户显式勾选。
    allowPrivateHttp: false,
  };
}

function draftFromProvider(p: ProviderView): Draft {
  return {
    id: p.id,
    name: p.name,
    presetId: p.presetId,
    baseUrl: p.baseUrl,
    model: p.model ?? "",
    // 已保存窗口优先；存量为空时内置表兜底回填（保存后落库，来源明示）
    contextWindow: p.contextWindow != null ? String(p.contextWindow) : builtinModelWindow(p.model) != null ? String(builtinModelWindow(p.model)) : "",
    contextWindowSource: p.contextWindow != null ? "stored" : builtinModelWindow(p.model) != null ? "builtin" : null,
    windowManual: false,
    apiKey: "",
    clearKey: false,
    allowPrivateHttp: p.allowPrivateHttp,
    keyExists: p.keyStatus.exists,
  };
}

/** 私网 http 判定（与 Rust 同口径的提示用前端近似：localhost / 内网 IP / .local）。 */
function looksPrivateHttp(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl.trim());
    if (u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    return (
      h === "localhost" ||
      h.endsWith(".local") ||
      h.endsWith(".lan") ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    );
  } catch {
    return false;
  }
}

function isPrivateCandidate(baseUrl: string, presetId: string | null): boolean {
  return looksPrivateHttp(baseUrl) || Boolean(presetId && presetById(presetId)?.privateHttp);
}

interface ProviderPageProps {
  parentTab: TabKey;
}

export function ProviderPage({ parentTab }: ProviderPageProps) {
  const [state, setState] = useState<LoadState>("loading");
  const [providers, setProviders] = useState<ProviderView[]>([]);
  const [unbound, setUnbound] = useState<FriendBrief[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftPicking, setDraftPicking] = useState(false);
  const [probe, setProbe] = useState<TestResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ProviderView | null>(null);
  const [deleteTargets, setDeleteTargets] = useState<FriendBrief[] | null>(null);
  const [deleteQueryFailed, setDeleteQueryFailed] = useState(false);
  const [keyVisible, setKeyVisible] = useState(false);
  const [budget, setBudget] = useState({ ...DEFAULT_BUDGET });
  const [budgetSaved, setBudgetSaved] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<ModelInfo[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [toast, setToast] = useToast();
  const [saving, setSaving] = useState(false);
  // 一步保存并测试失败后才出现的逃生口：接口不支持 /models 探测时仍可先保存
  const [probeFailed, setProbeFailed] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const draftKeyRef = useRef<string>("");
  useEffect(() => { draftKeyRef.current = draft ? `${draft.id ?? "new"}|${draft.baseUrl}` : ""; }, [draft?.id, draft?.baseUrl]);
  const [budgetSaving, setBudgetSaving] = useState(false);
  // 定版 P12：服务商卡模型清单的在用朋友数（本地 DB 查询，零 Token）
  const [usageCounts, setUsageCounts] = useState<Record<string, number>>({});
  const [cardTesting, setCardTesting] = useState<string | null>(null);
  const [editorIntent, setEditorIntent] = useState<"edit" | "add-model" | "edit-key">("edit");
  // 定版预算：每月上限默认 2000K，达到 80% 提醒（后端 token_budget 真口径）
  const [monthlyK, setMonthlyK] = useState("2000");
  const [budgetStatus, setBudgetStatus] = useState<TokenBudgetStatusView | null>(null);

  const reload = useCallback(async () => {
    setState("loading");
    try {
      const [list, un, s1, s2, s3, s4] = await Promise.all([
        api.providerList(),
        api.friendsUnbound(),
        api.settingGet(SETTING_KEYS.maxOutputTokens),
        api.settingGet(SETTING_KEYS.dailyWarnTokens),
        api.settingGet(SETTING_KEYS.compressPct),
        api.settingGet(SETTING_KEYS.summaryMode),
      ]);
      setProviders(list);
      setUnbound(un);
      setBudget({
        maxOutputTokens: s1 ?? DEFAULT_BUDGET.maxOutputTokens,
        dailyWarnTokens: s2 ?? DEFAULT_BUDGET.dailyWarnTokens,
        compressPct: s3 ?? DEFAULT_BUDGET.compressPct,
        summaryMode: s4 ?? DEFAULT_BUDGET.summaryMode,
      });
      setState("ready");
      void Promise.all(
        list.map(async (p) => [p.id, (await api.providerUsage(p.id).catch(() => [])).length] as const),
      ).then((rows) => setUsageCounts(Object.fromEntries(rows)));
      void m9Api.tokenBudget().then((st) => {
        setBudgetStatus(st);
        if (st.monthlyBudget > 0) setMonthlyK(String(Math.round(st.monthlyBudget / 1000)));
      }).catch(() => undefined);
    } catch {
      setState("error");
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const startAdd = () => {
    setEditorIntent("edit");
    setProbeFailed(false);
    setProbe(null);
    setFetchedModels([]);
    setSaveError(null);
    setDraftPicking(true);
    setDraft(emptyDraft());
  };

  const pickPreset = (p: ProviderPreset) => {
    setEditorIntent("edit");
    setProbeFailed(false);
    setDraft(draftFromPreset(p));
    setDraftPicking(false);
    setProbe(null);
    setFetchedModels([]);
    setSaveError(null);
    setKeyVisible(false); // 审计⑫：Key 显隐状态不跨 draft 残留
  };

  const startEdit = (p: ProviderView, intent: "edit" | "add-model" | "edit-key" = "edit") => {
    setEditorIntent(intent);
    setProbeFailed(false);
    setProbe(null);
    setFetchedModels([]);
    setSaveError(null);
    setDraftPicking(false);
    setDraft(draftFromProvider(p));
    setKeyVisible(false); // 审计⑫：Key 显隐状态不跨 draft 残留
  };

  const runProbe = async () => {
    if (!draft || probing) return;
    // 粘贴形态先收敛（补 https/截完整端点/Key 去空白），收敛不了直接人话提示不发请求
    const norm = normalizeQuickBaseUrl(draft.baseUrl);
    if (!norm.ok) {
      setProbe({ ok: false, latencyMs: 0, errorKind: "address", errorDetail: norm.message, models: [] });
      setProbeFailed(true);
      return;
    }
    const baseUrl = norm.url;
    const apiKey = draft.apiKey.trim();
    if (baseUrl !== draft.baseUrl || apiKey !== draft.apiKey) {
      setDraft({ ...draft, baseUrl, apiKey });
    }
    const key = `${draft.id ?? "new"}|${baseUrl}`;
    draftKeyRef.current = key;
    setProbing(true);
    setProbe(null);
    try {
      let result: TestResult;
      if (draft.id && !apiKey) {
        // 编辑且未重填 Key：用 Keystore 里的 Key 测试（同时刷新连接状态）
        result = await api.providerTest(draft.id);
      } else {
        result = await api.providerProbe(baseUrl, apiKey || null, draft.allowPrivateHttp);
      }
      if (draftKeyRef.current !== key) return; // 已切换/关闭草稿，旧结果不回填
      setProbe(result);
      setProbeFailed(!result.ok);
      if (result.ok) {
        setDraft((d) => {
          if (!d) return d;
          const next = { ...d };
          // 模型：保留手填；列表里没有当前值时补默认
          const ids = result.models.map((m) => m.id);
          if (!next.model && ids.length > 0) {
            const fallback = presetById(d.presetId ?? "")?.defaultModel;
            next.model = fallback && ids.includes(fallback) ? fallback : ids[0];
          }
          // 上下文窗口：服务商标注 > 内置标注表 > 未知；手填值不被自动回填覆盖
          if (!next.windowManual) {
            const chosen = result.models.find((m) => m.id === next.model);
            const resolved = resolveModelWindow({ model: next.model, declared: chosen?.contextWindow });
            next.contextWindow = resolved.window != null ? String(resolved.window) : "";
            next.contextWindowSource = resolved.source;
          }
          return next;
        });
      }
    } catch (e) {
      if (draftKeyRef.current !== key) return;
      // 不吞错误：超时/后端异常原文回显，用户能判断是网络还是地址问题
      setProbeFailed(true);
      setProbe({
        ok: false,
        latencyMs: 0,
        errorKind: "unknown",
        errorDetail: e instanceof Error && e.message ? e.message : String(e) || "测试连接失败，请稍后重试",
        models: [],
      });
    } finally {
      setProbing(false);
    }
  };

  /** 「更新可用模型」：调后端 provider_fetch_models 拉模型 id 列表填充下拉；
   *  已保存且未重填 Key 时只传 providerId（后端用密钥库 Key），否则传 baseUrl+Key。 */
  const fetchModels = async () => {
    if (!draft || fetchingModels) return;
    const norm = normalizeQuickBaseUrl(draft.baseUrl);
    if (!norm.ok) {
      setToast(norm.message);
      return;
    }
    const key = `${draft.id ?? "new"}|${draft.baseUrl}`;
    draftKeyRef.current = key;
    setFetchingModels(true);
    try {
      const models = await api.providerFetchModels({
        providerId: draft.id && !draft.apiKey ? draft.id : null,
        baseUrl: norm.url,
        apiKey: draft.apiKey.trim() || null,
        allowPrivateHttp: draft.allowPrivateHttp,
      });
      if (draftKeyRef.current !== key) return;
      if (models.length === 0) {
        setToast("服务商没有返回可用模型，可手动填写模型名");
        return;
      }
      // 1.0.18：保留 ModelInfo 窗口标注，当前模型即时回填（手填不覆盖）
      setFetchedModels(models);
      setDraft((d) => {
        if (!d) return d;
        const model = d.model || models[0].id;
        if (d.windowManual) return { ...d, model };
        const chosen = models.find((m) => m.id === model);
        const resolved = resolveModelWindow({ model, declared: chosen?.contextWindow });
        return {
          ...d,
          model,
          contextWindow: resolved.window != null ? String(resolved.window) : "",
          contextWindowSource: resolved.source,
        };
      });
      setToast(`已更新 ${models.length} 个可用模型，点模型框搜索选择`);
    } catch (e) {
      setToast(`更新可用模型失败：${friendlyProbeLine(null, String(e), { hasKey: Boolean(draft.apiKey.trim()) || draft.keyExists })}`);
    } finally {
      setFetchingModels(false);
    }
  };

  /**
   * 保存。新建 = 一步「保存并测试连接」：先探测（/models，零 Token），
   * 通了自动选模型再保存并落连接状态；没通不落库、编辑器留页给友好文案，
   * 改完再点即可（另有「仍要保存」逃生口给不支持探测的接口）。
   * 编辑已有服务商保持原口径：只保存，不强测（改名/加模型不该被网络拦）。
   */
  const save = async (opts: { skipProbe?: boolean } = {}) => {
    if (!draft || saving) return;
    setSaveError(null);
    // 审计⑫：删后不复活——保存前校验编辑对象仍存在，写回已删对象被拒绝。
    if (draft.id && !providers.some((p) => p.id === draft.id)) {
      setSaveError("该服务商已被删除，未保存修改");
      setDraft(null);
      return;
    }
    const norm = normalizeQuickBaseUrl(draft.baseUrl);
    if (!norm.ok) {
      setSaveError(norm.message);
      return;
    }
    const baseUrl = norm.url;
    const apiKey = draft.apiKey.trim();
    // 名称不拦首启：留空/通用模板名自动用域名，多个服务分得清
    const name = deriveProviderName(baseUrl, draft.name, presetById(draft.presetId ?? "")?.name);
    let model = draft.model.trim();
    let contextWindow = draft.contextWindow.trim();

    setSaving(true);
    try {
      if (!draft.id && !opts.skipProbe) {
        let result: TestResult;
        try {
          result = await api.providerProbe(baseUrl, apiKey || null, draft.allowPrivateHttp);
        } catch (e) {
          result = {
            ok: false,
            latencyMs: 0,
            errorKind: "unknown",
            errorDetail: e instanceof Error && e.message ? e.message : String(e),
            models: [],
          };
        }
        setProbe(result);
        if (!result.ok) {
          // 没通不保存坏记录：留页、字段原样保留，用户照提示改完再点
          setProbeFailed(true);
          setDraft({ ...draft, baseUrl, apiKey, name });
          return;
        }
        setProbeFailed(false);
        const ids = result.models.map((m) => m.id);
        if (!model && ids.length > 0) {
          const fallback = presetById(draft.presetId ?? "")?.defaultModel;
          model = fallback && ids.includes(fallback) ? fallback : ids[0];
        }
        if (!draft.windowManual && model) {
          const chosen = result.models.find((m) => m.id === model);
          const resolved = resolveModelWindow({ model, declared: chosen?.contextWindow });
          contextWindow = resolved.window != null ? String(resolved.window) : "";
        }
      }
      const input: ProviderInput = {
        id: draft.id,
        name,
        presetId: draft.presetId,
        baseUrl,
        model: model || null,
        contextWindow: contextWindow ? Number(contextWindow) : null,
        allowPrivateHttp: draft.allowPrivateHttp,
        apiKey: draft.clearKey ? "" : apiKey ? apiKey : null,
      };
      const saved = await api.providerSave(input);
      const isNew = !draft.id;
      setDraft(null);
      setProbeFailed(false);
      await reload();
      if (isNew && saved?.id) {
        if (opts.skipProbe) {
          setToast(model ? `已保存「${name}」（未测试，点卡片「测试连接」可验）` : `已保存「${name}」（未测试），记得选模型并测试连接`);
        } else {
          // 落 lastTest 连接状态（卡片绿点口径）；探测已通，这里失败也不回滚保存
          try {
            const r = await api.providerTest(saved.id);
            setToast(
              r.ok
                ? `已保存并连通「${name}」${model ? ` · 模型 ${model}` : ""} · ${r.latencyMs}ms，去朋友详情绑定吧`
                : `已保存「${name}」，但复测没通：${friendlyProbeLine(r.errorKind, r.errorDetail, { hasKey: Boolean(apiKey) })}`,
            );
            await reload();
          } catch {
            setToast(`已保存「${name}」${model ? ` · 模型 ${model}` : ""}，去朋友详情绑定吧`);
          }
        }
      }
    } catch (e) {
      // 保存本身失败也给人话 + 原始报错脱敏次行，不甩裸异常
      const f = friendlyProbeError("unknown", String(e), { hasKey: Boolean(apiKey) });
      setSaveError(`没保存上：${f.hint}${f.detail ? `（原始报错：${f.detail}）` : ""}`);
    } finally {
      setSaving(false);
    }
  };

  const askDelete = async (p: ProviderView) => {
    setDeleting(p);
    setDeleteTargets(null);
    setDeleteQueryFailed(false);
    try {
      setDeleteTargets(await api.providerUsage(p.id));
    } catch {
      // 审计⑪：查询失败不得伪装"无人使用"；确认按钮在查询完成前禁用。
      setDeleteQueryFailed(true);
    }
  };

  const confirmDelete = async () => {
    if (!deleting || deleteBusy) return;
    setDeleteBusy(true);
    try {
      await api.providerDelete(deleting.id);
    } catch (e) {
      setToast(`删除失败：${String(e)}`);
      setDeleteBusy(false);
      return;
    }
    setDeleteBusy(false);
    // 审计⑫：删除后关闭该对象的编辑器，防止旧草稿保存「复活」已删服务商
    setDraft((d) => (d && d.id === deleting.id ? null : d));
    setDeleting(null);
    setDeleteTargets(null);
    await reload();
  };

  const [budgetError, setBudgetError] = useState<string | null>(null);
  // 「已保存」是轻提示不是常驻状态：2.6s 自动消失（saveBudget 先置 false，重复保存重新计时）
  useEffect(() => {
    if (!budgetSaved) return;
    const t = setTimeout(() => setBudgetSaved(false), 2600);
    return () => clearTimeout(t);
  }, [budgetSaved]);
  const saveBudget = async () => {
    if (budgetSaving) return;
    setBudgetSaving(true);
    // 保存前统一钳制（手输越界/空值不落库）；计数只认接口 usage，这里只是阈值。
    const next = {
      maxOutputTokens: clampNumStr(budget.maxOutputTokens, 1, Number.MAX_SAFE_INTEGER) || DEFAULT_BUDGET.maxOutputTokens,
      dailyWarnTokens: clampNumStr(budget.dailyWarnTokens, 1, Number.MAX_SAFE_INTEGER) || DEFAULT_BUDGET.dailyWarnTokens,
      compressPct: clampNumStr(budget.compressPct, 50, 95) || DEFAULT_BUDGET.compressPct,
      summaryMode: budget.summaryMode,
    };
    setBudget(next);
    setBudgetSaved(false);
    setBudgetError(null);
    try {
      await Promise.all([
        api.settingSet(SETTING_KEYS.maxOutputTokens, next.maxOutputTokens),
        api.settingSet(SETTING_KEYS.dailyWarnTokens, next.dailyWarnTokens),
        api.settingSet(SETTING_KEYS.compressPct, next.compressPct),
        // 月上限（K→Token）走后端 token_budget_set；80% 提醒线由后端判定
        m9Api.tokenBudgetSet(Math.max(0, Math.round(Number(monthlyK) || 0)) * 1000),
      ]);
      void m9Api.tokenBudget().then(setBudgetStatus).catch(() => undefined);
      setBudgetSaved(true);
    } catch (e) {
      setBudgetError(`预算保存失败：${String(e)}`);
    } finally {
      setBudgetSaving(false);
    }
  };

  const modelOptions = useMemo(() => {
    const base = presetById(draft?.presetId ?? "")?.models ?? [];
    const probed = probe?.ok ? probe.models.map((m) => m.id) : [];
    // 拉取到的可用模型优先，其次测试连接结果，最后预设列表
    return Array.from(new Set([...fetchedModels.map((m) => m.id), ...probed, ...base].filter(Boolean)));
  }, [draft?.presetId, probe, fetchedModels]);

  /** 图文向导：去哪拿 Key（四步）。空状态/模板抽屉/编辑器共用，折叠不占一屏。 */
  const renderKeyGuide = (testId: string, defaultOpen = false) => (
    <FoldSection title="不知道去哪拿 Key？四步向导" testId={testId} defaultOpen={defaultOpen}>
      <ol className="key-guide" data-testid={`${testId}-steps`}>
        {KEY_GUIDE_STEPS.map((step, i) => (
          <li className="key-guide__step" key={step.title}>
            <span className="key-guide__icon" aria-hidden="true">
              <Icon name={step.icon} size={18} />
            </span>
            <span className="key-guide__text">
              <span className="key-guide__title">{i + 1} · {step.title}</span>
              <span className="key-guide__line">{step.line}</span>
            </span>
          </li>
        ))}
      </ol>
    </FoldSection>
  );

  return (
    <section className="secondary-page page-push" data-testid="secondary-P12" data-page-id="P12" aria-label="模型服务">
      <PageHeader
        title="模型服务"
        onBack={() => goBack(parentTab)}
        testId="secondary-header-P12"
        right={
          <button type="button" className="icon-button" aria-label="添加服务商" onClick={startAdd} data-testid="p12-add">
            <Icon name="plus" size={22} />
          </button>
        }
      />
      <div className="page-scroll" data-testid="secondary-scroll-P12">
        {unbound.length > 0 ? (
          <div className="notice-card notice-card--warn" data-testid="p12-unbound-hint">
            <Icon name="user" size={16} />
            <span>
              还有 {unbound.length} 位朋友未绑定模型：{unbound.map((f) => displayName(f)).join("、")}
            </span>
            <button type="button" className="ghost-button ghost-button--sm" onClick={() => navigate("/contacts")} data-testid="p12-unbound-go">
              去绑定
            </button>
          </div>
        ) : null}

        {state === "loading" ? (
          <PageSkeleton variant="provider" testId="p12-loading" />
        ) : null}

        {state === "error" ? (
          <div className="state-card" data-testid="p12-error">
            <p>加载失败，请重试</p>
            <button type="button" className="ghost-button" onClick={() => void reload()}>
              重试
            </button>
          </div>
        ) : null}

        {state === "ready" && providers.length === 0 ? (
          <div className="state-card" data-testid="p12-empty">
            <Icon name="server" size={28} />
            <p>还没有模型服务商</p>
            <p className="state-card__hint">添加服务商后，朋友就能绑定模型开始聊天；还没 Key 先看下方四步向导</p>
            <button type="button" className="primary-button" onClick={startAdd} data-testid="p12-empty-add">
              添加服务商
            </button>
            <button type="button" className="ghost-button" onClick={() => navigate("/contacts")} data-testid="p12-empty-demo">
              先逛逛示范朋友（无需模型）
            </button>
          </div>
        ) : null}

        {state === "ready" && providers.length === 0 ? renderKeyGuide("p12-key-guide", true) : null}

        {state === "ready" && providers.length > 0 ? (
          <div className="provider-list" data-testid="p12-list">
            {providers.map((p) => {
              const models = Array.from(new Set([p.model, ...(presetById(p.presetId ?? "")?.models ?? [])].filter(Boolean))) as string[];
              const host = (() => { try { return new URL(p.baseUrl).host; } catch { return p.baseUrl; } })();
              const conn = p.lastTest ? (p.lastTest.ok ? "已连接" : "未连接") : "未测试";
              return (
              <div key={p.id} className="card" data-testid={`p12-card-${p.id}`}>
                <button type="button" className="provider-row" onClick={() => startEdit(p)} data-testid={`p12-provider-${p.id}`}>
                  <span className={`status-dot status-dot--${p.lastTest ? (p.lastTest.ok ? "ok" : "fail") : "idle"}`} />
                  <span className="provider-row__text">
                    <span className="provider-row__name">{p.name}</span>
                    <span className="provider-row__meta">
                      {host} · {p.keyStatus.exists ? `密钥 ${p.keyStatus.masked || "••••"}` : "免密钥"}
                      {p.lastTest ? ` · ${p.lastTest.ok ? `${p.lastTest.latencyMs}ms` : friendlyProbeError(p.lastTest.errorKind, p.lastTest.errorDetail).title}` : ""}
                    </span>
                  </span>
                  <span className="entry-grid__badge" data-testid={`p12-conn-${p.id}`}>{conn}</span>
                  <Icon name="chevron-right" size={18} className="entry-row__chevron" />
                </button>
                <div data-testid={`p12-models-${p.id}`}>
                  {!p.model ? <p className="hint-line">未选模型（下方为可选模型）</p> : null}
                  {models.map((m) => (
                    <div className="provider-row" key={m}>
                      <span className="provider-row__text">
                        <span className="provider-row__name">{m}{m === p.model ? "（当前）" : ""}</span>
                        <span className="provider-row__meta">
                          {m === p.model ? (() => { const r = resolveModelWindow({ model: m, stored: p.contextWindow }); return r.window ? `${formatTokens(r.window)} 上下文（${windowSourceLabel(r.source)}） · ` : "窗口未知 · "; })() : ""}
                          {m === p.model ? `${usageCounts[p.id] ?? 0} 位朋友在用` : "可选模型"}
                        </span>
                      </span>
                    </div>
                  ))}
                </div>
                <div className="form-actions">
                  <button type="button" className="ghost-button ghost-button--sm" data-testid={`p12-card-test-${p.id}`}
                    disabled={cardTesting === p.id}
                    onClick={async () => {
                      setCardTesting(p.id);
                      try {
                        const r = await api.providerTest(p.id);
                        setToast(r.ok ? `「${p.name}」连接成功 · ${r.latencyMs}ms` : `「${p.name}」${friendlyProbeLine(r.errorKind, r.errorDetail, { hasKey: p.keyStatus.exists })}`);
                        await reload();
                      } catch (e) { setToast(String(e)); } finally { setCardTesting(null); }
                    }}>{cardTesting === p.id ? "测试中…" : "测试连接"}</button>
                  <button type="button" className="ghost-button ghost-button--sm" data-testid={`p12-card-add-model-${p.id}`} onClick={() => startEdit(p, "add-model")}>添加模型</button>
                  <button type="button" className="ghost-button ghost-button--sm" data-testid={`p12-card-edit-key-${p.id}`} onClick={() => startEdit(p, "edit-key")}>编辑密钥</button>
                </div>
              </div>
              );
            })}
          </div>
        ) : null}

        {state === "ready" ? (
          <FoldSection title="Token 预算提醒线" testId="p12-budget-fold" defaultOpen>
          <section className="budget-card" data-testid="p12-budget">
            <p className="hint-line">每月上限默认 2,000K，达到 80% 时提醒（只提醒、不停聊）。计数只来自接口返回的真实用量，不做本地估算。</p>
            {budgetStatus ? (
              <p className="hint-line" data-testid="p12-budget-month-used">
                本月已用 {formatTokens(budgetStatus.monthUsed)}
                {budgetStatus.monthlyBudget > 0 ? ` / 上限 ${formatTokens(budgetStatus.monthlyBudget)}，剩余 ${formatTokens(Math.max(0, budgetStatus.monthRemaining))}` : "（未设月上限，保存后按下方数值生效）"}
              </p>
            ) : null}
            {budgetStatus?.warn80 ? (
              <p className="form-error" role="alert" data-testid="p12-budget-warn80">本月用量已达到月上限的 80%，请留意。</p>
            ) : null}
            <label className="field">
              <span className="field__label">每月上限（K Token，定版默认 2000K；0 = 不限）</span>
              <input className="field__input" type="number" inputMode="numeric" min={0} value={monthlyK}
                onChange={(e) => { setBudgetSaved(false); setMonthlyK(e.target.value); }} data-testid="p12-budget-monthly-k" />
              <span className="hint-line">达到上限 80% 时在本页与用量处提醒；提醒阈值固定 80%，与定版一致。</span>
            </label>
            <label className="field">
              <span className="field__label">单轮回复上限（Token，推荐 {formatTokens(Number(DEFAULT_BUDGET.maxOutputTokens))}，前端不设上限）</span>
              <input
                className="field__input"
                type="number"
                inputMode="numeric"
                min={1}
                value={budget.maxOutputTokens}
                onChange={(e) => { setBudgetSaved(false); setBudget({ ...budget, maxOutputTokens: e.target.value }); }}
                onBlur={(e) => {
                  const v = clampNumStr(e.target.value, 1, Number.MAX_SAFE_INTEGER);
                  if (v !== e.target.value) setBudget({ ...budget, maxOutputTokens: v });
                }}
                data-testid="p12-budget-max-output"
              />
              <span className="hint-line">一条回复最多写多长，这是上限不是目标，前端不设上限。调小更省 Token 但可能截断长话；调大能写长篇、每轮更贵。推荐 512–1024。</span>
            </label>
            <label className="field">
              <span className="field__label">每日用量提醒阈值（Token，推荐 {formatTokens(Number(DEFAULT_BUDGET.dailyWarnTokens))}）</span>
              <input
                className="field__input"
                type="number"
                inputMode="numeric"
                min={1}
                value={budget.dailyWarnTokens}
                onChange={(e) => setBudget({ ...budget, dailyWarnTokens: e.target.value })}
                onBlur={(e) => {
                  const v = clampNumStr(e.target.value, 1, Number.MAX_SAFE_INTEGER);
                  if (v !== e.target.value) setBudget({ ...budget, dailyWarnTokens: v });
                }}
                data-testid="p12-budget-daily-warn"
              />
              <span className="hint-line">一天累计用量超过这个数就提醒你（只提醒，不停聊）。怕花超就调小，嫌烦就调大。</span>
            </label>
            <label className="field">
              <span className="field__label">上下文自动压缩阈值（%，推荐 {DEFAULT_BUDGET.compressPct}%）</span>
              <input
                className="field__input"
                type="number"
                inputMode="numeric"
                min={50}
                max={95}
                value={budget.compressPct}
                onChange={(e) => setBudget({ ...budget, compressPct: e.target.value })}
                onBlur={(e) => {
                  const v = clampNumStr(e.target.value, 50, 95);
                  if (v !== e.target.value) setBudget({ ...budget, compressPct: v });
                }}
                data-testid="p12-budget-compress"
              />
              <span className="hint-line">上下文占用到这个比例就把旧对话压成摘要。调小：更早压缩、更省 Token，但细节丢得早；调大：记得更全，接近上限时更贵。</span>
            </label>
            <button
              type="button"
              className="ghost-button"
              data-testid="p12-budget-reset-rec"
              onClick={() => { setBudget({ ...DEFAULT_BUDGET }); setMonthlyK("2000"); setBudgetSaved(false); }}
            >
              恢复推荐值（月上限 2,000K / 单轮上限 {formatTokens(Number(DEFAULT_BUDGET.maxOutputTokens))} / 每日提醒 {formatTokens(Number(DEFAULT_BUDGET.dailyWarnTokens))} / 压缩 {DEFAULT_BUDGET.compressPct}%）
            </button>

            <button type="button" className="primary-button" disabled={budgetSaving} onClick={() => void saveBudget()} data-testid="p12-budget-save">
              保存预算设置
            </button>
            {budgetSaved ? (
              <p className="form-ok" role="status" data-testid="p12-budget-saved">
                已保存
              </p>
            ) : null}
            {budgetError ? (
              <p className="form-error" role="alert" data-testid="p12-budget-error">
                {budgetError}
              </p>
            ) : null}
          </section>
          </FoldSection>
        ) : null}
        <div className="notice-card" data-testid="p12-n5b-notice">
          <Icon name="info" size={16} />
          <span>没有全局默认模型：每位朋友单独绑定服务商与模型，未绑定的朋友发送前会先提示绑定。</span>
        </div>
      </div>

      {draftPicking && draft ? (
        <Sheet onClose={() => setDraftPicking(false)} testId="p12-preset-sheet" closeOnMask={false} title={<>选择服务商模板</>}>
            {renderKeyGuide("p12-preset-guide")}
            <div className="preset-grid">
              {PROVIDER_PRESETS.map((p) => (
                <button
                  type="button"
                  key={p.id}
                  className="preset-chip"
                  onClick={() => pickPreset(p)}
                  data-testid={`p12-preset-${p.id}`}
                >
                  {p.name}
                </button>
              ))}
            </div>
            <button type="button" className="ghost-button" onClick={() => setDraftPicking(false)}>
              取消
            </button>
        </Sheet>
      ) : null}

      {draft && !draftPicking ? (
        <Sheet onClose={() => setDraft(null)} testId="p12-editor" tall closeOnMask={false} closeDisabled={saving} title={<>{!draft.id ? "添加服务商" : editorIntent === "add-model" ? "添加模型" : editorIntent === "edit-key" ? "编辑密钥" : "编辑服务商"}</>}>
            {!draft.id ? (
              <p className="hint-line" data-testid="p12-quick-hint">
                {draft.presetId === "custom"
                  ? "把服务商给你的接口地址和 Key 粘进来（整段一起粘进地址框也能自动拆开），点「保存并测试连接」一步完成；模型留空会自动选第一个可用模型。"
                  : "地址已填好，只粘 Key，点「保存并测试连接」一步完成；模型留空会自动选。Key 只存本机安全区。"}
              </p>
            ) : null}
            {!draft.id ? renderKeyGuide("p12-editor-guide") : null}
            {editorIntent === "add-model" ? <p className="hint-line" data-testid="p12-intent-add-model">填模型名与上下文窗口，保存后即可在朋友详情绑定；当前模型会被新模型替换。</p> : null}
            {editorIntent === "edit-key" ? <p className="hint-line" data-testid="p12-intent-edit-key">密钥只存本机安全区，永不进入备份包；留空不改，清除后需重新填写。</p> : null}
            <label className="field">
              <span className="field__label">名称</span>
              <input
                className="field__input"
                value={draft.name}
                placeholder="留空自动用域名"
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                data-testid="p12-input-name"
              />
            </label>
            <label className="field">
              <span className="field__label">接口地址 baseUrl</span>
              <input
                className="field__input"
                value={draft.baseUrl}
                placeholder="https://api.example.com/v1"
                onChange={(e) => {
                  const raw = e.target.value;
                  // 服务商整段「地址 + Key」粘进来自动拆：Key 进 Key 框，地址只留地址
                  const split = parseQuickPaste(raw);
                  const baseUrl = split.baseUrl ?? raw;
                  setDraft((d) => {
                    if (!d) return d;
                    // 审计⑪：改地址清理残留——新地址不在私网放开范围时收回勾选。
                    return {
                      ...d,
                      baseUrl,
                      apiKey: split.apiKey ?? d.apiKey,
                      clearKey: split.apiKey ? false : d.clearKey,
                      allowPrivateHttp: looksPrivateHttp(baseUrl) ? d.allowPrivateHttp : false,
                    };
                  });
                  if (split.apiKey) setToast("已拆开地址和 Key，点「保存并测试连接」即可");
                }}
                onBlur={() => {
                  // 离开输入框即收敛粘贴形态（补 https/截完整端点），用户看得见改了什么
                  const norm = normalizeQuickBaseUrl(draft.baseUrl);
                  if (norm.ok && norm.url !== draft.baseUrl) setDraft({ ...draft, baseUrl: norm.url });
                }}
                data-testid="p12-input-baseurl"
              />
            </label>
            <label className="field">
              <span className="field__label">API Key（只进系统密钥库，永不回显明文）</span>
              <div className="field__row field__row--key">
                <input
                  className="field__input"
                  type={keyVisible ? "text" : "password"}
                  value={draft.apiKey}
                  placeholder={draft.id ? "已保存，留空不改" : "sk-..."}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const split = parseQuickPaste(raw);
                    if (split.apiKey || split.baseUrl) {
                      setDraft({
                        ...draft,
                        apiKey: split.apiKey ?? raw.trim(),
                        baseUrl: split.baseUrl ?? draft.baseUrl,
                        clearKey: false,
                      });
                      if (split.baseUrl) setToast("已拆开地址和 Key，点「保存并测试连接」即可");
                    } else {
                      setDraft({ ...draft, apiKey: raw, clearKey: false });
                    }
                  }}
                  onBlur={() => {
                    if (draft.apiKey !== draft.apiKey.trim()) setDraft({ ...draft, apiKey: draft.apiKey.trim() });
                  }}
                  data-testid="p12-input-key"
                />
                {draft.apiKey ? (
                  <button
                    type="button"
                    className="ghost-button ghost-button--sm"
                    aria-label={keyVisible ? "隐藏" : "显示"}
                    data-testid="p12-key-toggle-vis"
                    onClick={() => setKeyVisible((v) => !v)}
                  >
                    <Icon name={keyVisible ? "eye-off" : "eye"} size={16} />
                  </button>
                ) : null}
                {draft.id ? (
                  <>
                    <span className="key-masked-badge" data-testid="p12-key-masked">
                      {/* 审计⑫：徽标以真实 keyStatus 为准 */}
                      {draft.clearKey ? "将清除" : draft.keyExists ? "已保存 ••••" : "未设置 Key"}
                    </span>
                    <button
                      type="button"
                      className="ghost-button ghost-button--sm"
                      onClick={() => setDraft({ ...draft, clearKey: true, apiKey: "" })}
                      data-testid="p12-key-clear"
                    >
                      清除
                    </button>
                  </>
                ) : null}
              </div>
            </label>

            {isPrivateCandidate(draft.baseUrl, draft.presetId) ? (
              <label className="check-row" data-testid="p12-allow-private">
                <input
                  type="checkbox"
                  checked={draft.allowPrivateHttp}
                  onChange={(e) => setDraft({ ...draft, allowPrivateHttp: e.target.checked })}
                />
                <span>
                  允许局域网 http 明文连接（仅 Ollama 等本地服务）：明文传输可被局域网窃听，确认在可信网络使用。其他地址一律强制 https。
                </span>
              </label>
            ) : null}

            <div className="field">
              <span className="field__label">模型（可搜索选择，也可手动输入{draft.id ? "" : "；留空保存时自动选"}）</span>
              <ModelSelect
                value={draft.model}
                options={modelOptions}
                onChange={(model) => {
                  setDraft((d) => {
                    if (!d) return d;
                    // 1.0.18 换模型回填：拉取/探测标注 > 内置表 > 清空（旧窗口不串新模型）；
                    // 手填值保留不覆盖，来源行提示换模型后可能失效。
                    if (d.windowManual) return { ...d, model };
                    const chosen = fetchedModels.find((m) => m.id === model) ?? probe?.models.find((m) => m.id === model);
                    const resolved = resolveModelWindow({ model, declared: chosen?.contextWindow });
                    return {
                      ...d,
                      model,
                      contextWindow: resolved.window != null ? String(resolved.window) : "",
                      contextWindowSource: resolved.source,
                    };
                  });
                }}
                testId="p12-input-model"
              />
              <button
                type="button"
                className="ghost-button ghost-button--sm"
                onClick={() => void fetchModels()}
                disabled={fetchingModels}
                data-testid="p12-fetch-models"
              >
                {fetchingModels ? "更新中…" : "更新可用模型"}
              </button>
              {fetchedModels.length > 0 ? (
                <span className="hint-line" data-testid="p12-fetched-count">
                  已拉取 {fetchedModels.length} 个可用模型，点上方模型框搜索选择，也可继续手动输入。
                </span>
              ) : null}
            </div>
            <label className="field">
              <span className="field__label">上下文窗口（服务商标注或内置标注表自动填，未知请手动填写）</span>
              <div className="segmented" data-testid="p12-window-presets">
<SegmentedThumb />
                {([[32768, "32K"], [131072, "128K"], [262144, "256K"], [1000000, "1M"]] as const).map(([v, label]) => (
                  <button key={v} type="button" className={`segmented__item ${draft.contextWindow === String(v) ? "is-active" : ""}`}
                    aria-pressed={draft.contextWindow === String(v)} data-testid={`p12-window-${label}`}
                    onClick={() => setDraft({ ...draft, contextWindow: String(v), contextWindowSource: "manual", windowManual: true })}>{label}</button>
                ))}
              </div>
              <input
                className="field__input"
                type="number"
                inputMode="numeric"
                min={1}
                max={1000000}
                value={draft.contextWindow}
                placeholder="例如 131072"
                onChange={(e) => setDraft({ ...draft, contextWindow: e.target.value, contextWindowSource: e.target.value.trim() ? "manual" : null, windowManual: e.target.value.trim() !== "" })}
                onBlur={(e) => {
                  const v = clampNumStr(e.target.value, 1, 1000000);
                  if (v !== e.target.value) setDraft({ ...draft, contextWindow: v });
                }}
                data-testid="p12-input-window"
              />
              <span className="hint-line" data-testid="p12-window-source">
                {draft.contextWindow.trim()
                  ? `窗口来源：${windowSourceLabel(draft.contextWindowSource)}${draft.windowManual ? "（手填值不会被自动回填覆盖，换模型后请确认仍适用）" : ""}`
                  : "窗口未知：服务商未标注、内置标注表未收录，可手动填写；未知时占用条只显示用量不显示占比。"}
              </span>
            </label>

            <div className="self-check" data-testid="p12-selfcheck" aria-label="连通性自检">
              <p className="self-check__title">连通性自检</p>
              <ul className="self-check__list">
                {selfCheckItems({
                  baseUrl: draft.baseUrl,
                  hasKey: Boolean(draft.apiKey.trim()) || draft.keyExists,
                  probe,
                }).map((item) => (
                  <li key={item.id} className={`self-check__item self-check__item--${item.state}`} data-testid={`p12-selfcheck-${item.id}`}>
                    <Icon name={item.state === "ok" ? "check" : item.state === "bad" ? "circle-alert" : "info"} size={16} />
                    <span className="self-check__text">
                      <span className="self-check__label">{item.label}</span>
                      <span className="self-check__hint">{item.hint}</span>
                    </span>
                  </li>
                ))}
              </ul>
            </div>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => void runProbe()} disabled={probing} data-testid="p12-test">
                {probing ? "自检中…" : "连通性自检"}
              </button>
              <button type="button" className="primary-button" disabled={saving} onClick={() => void save()} data-testid="p12-save">
                {saving ? (draft.id ? "保存中…" : "测试并保存中…") : draft.id ? "保存" : "保存并测试连接"}
              </button>
            </div>

            {probe ? (
              <div className={`form-result ${probe.ok ? "form-ok" : "form-error"}`} data-testid="p12-test-result" role={probe.ok ? "status" : "alert"}>
                {probe.ok
                  ? `连接成功 · ${probe.latencyMs}ms · ${probe.models.length} 个模型${draft.id ? "" : "，点「保存并测试连接」完成接入"}`
                  : (() => {
                      const f = friendlyProbeError(probe.errorKind, probe.errorDetail, {
                        hasKey: Boolean(draft.apiKey.trim()) || draft.keyExists,
                      });
                      return `${f.title}。${f.hint}${f.detail ? `（原始报错：${f.detail}）` : ""}${draft.id ? "" : " 还没保存，改完再点一次即可。"}`;
                    })()}
              </div>
            ) : null}
            {!draft.id && probeFailed && probe && !probe.ok ? (
              <button
                type="button"
                className="ghost-button"
                disabled={saving}
                onClick={() => void save({ skipProbe: true })}
                data-testid="p12-save-anyway"
              >
                仍要保存（稍后再测）
              </button>
            ) : null}
            {saveError ? (
              <div className="form-error" data-testid="p12-save-error">
                {saveError}
              </div>
            ) : null}

            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={saving} onClick={() => setDraft(null)} data-testid="p12-editor-cancel">
                取消
              </button>
              {draft.id ? (
                <button type="button" className="danger-button" disabled={saving} onClick={() => void askDelete(providers.find((p) => p.id === draft.id)!)} data-testid="p12-delete">
                  删除服务商
                </button>
              ) : null}
            </div>
        </Sheet>
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="p12-toast">
          {toast}
        </div>
      ) : null}

      {deleting ? (
        <Sheet onClose={() => { setDeleting(null); setDeleteTargets(null); }} testId="p12-delete-dialog" closeOnMask={false} closeDisabled={deleteBusy} title={<>删除服务商？</>}>
            {deleteQueryFailed ? (
              <p className="form-error" data-testid="p12-delete-query-failed">
                使用情况查询失败，无法确认是否有朋友正在使用。请重试，避免误删。
              </p>
            ) : deleteTargets && deleteTargets.length > 0 ? (
              <p className="form-error" data-testid="p12-delete-affected">
                以下 {deleteTargets.length} 位朋友正在使用它，删除后需要重新绑定：{deleteTargets.map((f) => displayName(f)).join("、")}
              </p>
            ) : deleteTargets ? (
              <p data-testid="p12-delete-safe">当前没有朋友在使用它。</p>
            ) : (
              <p data-testid="p12-delete-querying">正在查询使用情况…</p>
            )}
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={deleteBusy} onClick={() => { setDeleting(null); setDeleteTargets(null); }}>
                取消
              </button>
              <HoldConfirmButton className="danger-button pressable hold-confirm" disabled={deleteQueryFailed || deleteTargets == null || deleteBusy} testId="p12-delete-confirm" onConfirm={() => void confirmDelete()}>
                确认删除
              </HoldConfirmButton>
            </div>
        </Sheet>
      ) : null}
    </section>
  );
}
