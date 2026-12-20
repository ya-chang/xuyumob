import { Sheet } from "../components/Sheet";
// P06 朋友详情完整版（M2-B：封面头 / 关系数据 / 专属模型 / ···菜单）。
import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "../components/Icon";
import { hideBrokenImg } from "../lib/img-fallback";
import { clampNumStr } from "../lib/num";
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
import { goBack, navigate, type TabKey } from "../lib/router";
import { navHint } from "../lib/nav-hint";
import { isAwake } from "../lib/presence";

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
  const [toast, setToast] = useState<string | null>(null);
  const [personaFull, setPersonaFull] = useState(false);
  const [flags, setFlags] = useState<{ pinned: boolean; muted: boolean }>({ pinned: false, muted: false });

  // 人设简介摘要（M2-B）：结构化取背景/性格，自由文本取全文。
  const personaSummary = useMemo(() => {
    const p = view?.full.persona;
    if (!p) return "";
    return p.mode === "structured"
      ? [p.fields.background, p.fields.personality].filter(Boolean).join(" · ")
      : p.text;
  }, [view]);

  const reload = useCallback(async () => {
    setState("loading");
    try {
      const v = await api.friendGet(friendId);
      if (!v) {
        setState("error");
        return;
      }
      setView(v);
      setBinding(v.modelBinding);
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
  }, [friendId]);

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
    try {
      await api.friendBindModel(friendId, JSON.stringify(payload));
      setBinding({ providerId: payload.providerId, model: payload.model, contextWindow: payload.contextWindow });
      setBindingOpen(false);
    } catch (e) {
      setBindError(String(e));
    }
  };

  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;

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
              {view.full.coverPath ? (
                <img src={view.full.coverPath} alt="" className="detail-cover__img" onError={hideBrokenImg} />
              ) : (
                <div className="detail-cover__fallback" />
              )}
              <div className="detail-cover__body">
                {view.full.avatarPath ? (
                  <img src={view.full.avatarPath} alt={view.full.name} className="detail-cover__avatar" onError={hideBrokenImg} />
                ) : (
                  <span className="detail-cover__avatar detail-cover__avatar--placeholder" aria-hidden="true">
                    {view.full.name.slice(0, 1)}
                  </span>
                )}
                <h2 className="detail-cover__name" data-testid="p06-name">{view.full.name}</h2>
                {/* E1A 头部作息状态（M3 审计⑫）：清醒/休息由人设作息推导，非真人在线 */}
                <p className="detail-cover__status" data-testid="p06-status">
                  <span
                    className={`status-dot ${
                      isAwake({ wakeStart: view.full.schedule.start, wakeEnd: view.full.schedule.end }) ? "status-dot--ok" : ""
                    }`}
                  />
                  {isAwake({ wakeStart: view.full.schedule.start, wakeEnd: view.full.schedule.end }) ? "清醒" : "休息"}
                </p>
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
                <span className="relation-cell__num">{stats?.totalTokens ?? 0}</span>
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
                  checked={flags.pinned}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setFlags((f) => ({ ...f, pinned: next }));
                    void socialApi.conversationSetFlags(friendId, next, null).catch(() => undefined);
                  }}
                />
              </label>
              <label className="switch-row" data-testid="p06-mute-row">
                <span>免打扰</span>
                <input
                  type="checkbox"
                  checked={flags.muted}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setFlags((f) => ({ ...f, muted: next }));
                    void socialApi.conversationSetFlags(friendId, null, next).catch(() => undefined);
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

            {/* 专属模型（M2-B） */}
            {binding ? (
              <div className="notice-card" data-testid="p06-bound">
                <Icon name="check" size={16} />
                <span>
                  已绑定模型：{providerName(binding.providerId)} / {binding.model ?? "未选模型"}
                  {binding.contextWindow != null ? `（上下文 ${binding.contextWindow}）` : ""}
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
        <Sheet onClose={() => setMenuOpen(false)} title={<>{view?.full.name}</>}>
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
        <Sheet onClose={() => setConfirmAction(null)} closeOnMask={false} title={<>{confirmAction === "clear" ? "清空与他的会话？" : `删除朋友「${view?.full.name}」？`}</>}>
            <p className="form-error">
              {confirmAction === "clear"
                ? "只删除聊天记录，朋友与记忆保留。"
                : "他的人设、记忆与全部聊天记录都会删除，不可恢复。"}
            </p>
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
                <label className="field">
                  <span className="field__label">模型（可手动输入）</span>
                  <input
                    className="field__input"
                    list="p06-model-options"
                    value={pick.model}
                    onChange={(e) => setPick((s) => ({ ...s, model: e.target.value }))}
                    data-testid="p06-binding-model"
                  />
                  <datalist id="p06-model-options">
                    {Array.from(
                      new Set([
                        ...pick.models,
                        ...(presetById(providers.find((p) => p.id === pick.providerId)?.presetId ?? "")?.models ?? []),
                        providers.find((p) => p.id === pick.providerId)?.model ?? "",
                      ]),
                    )
                      .filter(Boolean)
                      .map((m) => (
                        <option key={m} value={m} />
                      ))}
                  </datalist>
                </label>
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
                  <button type="button" className="primary-button" onClick={() => void saveBinding()} data-testid="p06-binding-save">
                    保存绑定
                  </button>
                </div>
              </>
            )}
        </Sheet>
      ) : null}
    </section>
  );
}
