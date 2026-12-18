// P06 最小朋友详情（M1 口径 G6B：头像/名字/签名 + 未绑模型醒目提示 + 发消息/编辑人设双按钮）。
// 完整 P06（封面/关系数据/动态入口）是 M2，不提前做。
import { useCallback, useEffect, useState } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { presetById } from "../data/providerPresets";
import { api, type FriendView, type ModelBinding, type ProviderView } from "../lib/api";
import { goBack, navigate, type TabKey } from "../lib/router";

type LoadState = "loading" | "ready" | "error";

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
    const payload = {
      provider_id: pick.providerId,
      model: pick.model.trim(),
      context_window: pick.contextWindow.trim() ? Number(pick.contextWindow.trim()) : null,
    };
    try {
      await api.friendBindModel(friendId, JSON.stringify(payload));
      setBinding({ providerId: payload.provider_id, model: payload.model, contextWindow: payload.context_window });
      setBindingOpen(false);
    } catch (e) {
      setBindError(String(e));
    }
  };

  const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id;

  return (
    <section className="secondary-page" data-testid="secondary-P06" data-page-id="P06">
      <PageHeader title="朋友详情" onBack={() => goBack(parentTab)} testId="secondary-header-P06" />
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
            <div className="detail-head">
              {view.full.avatarPath ? (
                <img src={view.full.avatarPath} alt={view.full.name} className="detail-head__avatar" />
              ) : (
                <span className="detail-head__avatar detail-head__avatar--placeholder" aria-hidden="true">
                  <Icon name="user" size={30} />
                </span>
              )}
              <div className="detail-head__text">
                <h2 className="detail-head__name" data-testid="p06-name">{view.full.name}</h2>
                <p className="detail-head__sign" data-testid="p06-signature">{view.full.signature || "（还没有签名）"}</p>
              </div>
            </div>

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
            </div>
            <p className="hint-line">关系数据（相识天数/消息数/记忆数/累计 Token）与动态入口是 M2 完整详情内容。</p>
          </div>
        ) : null}
      </div>

      {bindingOpen ? (
        <div className="sheet-mask" data-testid="p06-binding-sheet">
          <div className="sheet sheet--tall">
            <h2 className="sheet__title">绑定模型（每位朋友单独绑定）</h2>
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
                      setPick((s) => ({ ...s, providerId: e.target.value, model: s.model || p?.model || "", models: [] }));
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
                    value={pick.contextWindow}
                    placeholder="留空用服务商配置"
                    onChange={(e) => setPick((s) => ({ ...s, contextWindow: e.target.value }))}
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
          </div>
        </div>
      ) : null}
    </section>
  );
}
