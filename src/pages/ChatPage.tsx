import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../components/Icon";
import {
  chatApi,
  onChatEvent,
  type ChatFinishedEvent,
  type ChatInitView,
  type ChatMessageRow,
  type ChatStreamEvent,
} from "../lib/api";
import { goBack, navigate, type TabKey } from "../lib/router";
import "../styles/chat.css";

interface ChatPageProps {
  parentTab: TabKey;
  friendId: string;
}

interface TransientMessage {
  id: string;
  role: string;
  content: string;
  status: string;
  replyGroupId: string | null;
  usageInput: number | null;
  usageOutput: number | null;
  usageTotal: number | null;
  usageSource: string | null;
  model: string | null;
  meta: string | null;
  createdAt: number;
  reasoning?: string;
  streaming?: boolean;
}

function toTransient(row: ChatMessageRow): TransientMessage {
  return { ...row };
}

function errorText(kind: string | null | undefined): string {
  switch (kind) {
    case "auth":
      return "认证失败：请到「模型服务」检查 Key";
    case "rateLimited":
      return "触发限流：请稍后重试";
    case "timeout":
      return "请求超时：请检查网络后重试";
    case "contextTooLong":
      return "上下文过长：请点「立即压缩」或删减较早消息";
    case "address":
      return "无法连接服务商：请检查网络或 baseUrl";
    default:
      return "生成失败";
  }
}

function isResting(schedule: { start?: string; end?: string } | null): boolean {
  try {
    const parsed = schedule ?? {};
    const start = parsed.start;
    const end = parsed.end;
    if (!start || !end) return false;
    const now = new Date();
    const minutes = now.getHours() * 60 + now.getMinutes();
    const [sh, sm] = start.split(":").map(Number);
    const [eh, em] = end.split(":").map(Number);
    const s = sh * 60 + sm;
    const e = eh * 60 + em;
    return s <= e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
  } catch {
    return false;
  }
}

const ERROR_KIND_LABEL: Record<string, string> = {
  auth: "auth",
  rateLimited: "rateLimited",
  timeout: "timeout",
  contextTooLong: "contextTooLong",
  address: "address",
};

export function ChatPage({ parentTab, friendId }: ChatPageProps) {
  const [init, setInit] = useState<ChatInitView | null>(null);
  const [messages, setMessages] = useState<TransientMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [generating, setGenerating] = useState(false);
  const [stream, setStream] = useState<{ content: string; reasoning: string } | null>(null);
  const [quote, setQuote] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<TransientMessage | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [friend, setFriend] = useState<{ name: string; schedule: { start?: string; end?: string } | null } | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const reload = useCallback(async () => {
    const [initView, rows] = await Promise.all([chatApi.init(friendId), chatApi.messages(friendId)]);
    setInit(initView);
    setMessages(rows.map(toTransient).reverse());
    setGenerating(initView.generating);
  }, [friendId]);

  useEffect(() => {
    void reload().catch((e: unknown) => setError(String(e)));
    // 顶栏作息状态点需要朋友 schedule
    void import("../lib/api").then(({ api }) =>
      api
        .friendGet(friendId)
        .then((f) => {
          if (f) setFriend({ name: f.full.name, schedule: f.full.schedule ?? null });
        })
        .catch(() => undefined),
    );
  }, [friendId, reload]);

  // 流式事件：累积到临时气泡；finished 后用落库行替换
  useEffect(() => {
    const offs: Array<Promise<() => void>> = [
      onChatEvent<ChatStreamEvent>("chat://stream", (e) => {
        if (e.friendId !== friendId) return;
        if (e.reasoning) {
          setStream((s) => ({ content: s?.content ?? "", reasoning: (s?.reasoning ?? "") + e.reasoning }));
          return;
        }
        if (e.content) {
          if (e.replace) {
            setStream({ content: e.content, reasoning: "" });
          } else {
            setStream((s) => ({ content: (s?.content ?? "") + e.content, reasoning: s?.reasoning ?? "" }));
          }
        }
      }),
      onChatEvent<ChatFinishedEvent>("chat://finished", (e) => {
        if (e.friendId !== friendId) return;
        setStream(null);
        setGenerating(false);
        if (e.status === "failed") {
          setError(errorText(e.errorKind));
        } else if (e.status === "stopped") {
          setError(null);
        }
        void reload();
      }),
    ];
    return () => {
      void Promise.all(offs).then((fns) => fns.forEach((fn) => fn()));
    };
  }, [friendId, reload]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView?.({ block: "end" });
  }, [messages.length, stream?.content, generating]);

  const occupied = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.usageTotal != null) return m.usageTotal;
      if (m.usageInput != null) return m.usageInput + (m.usageOutput ?? 0);
    }
    return null;
  }, [messages]);

  const contextWindow = init?.contextWindow ?? null;
  const ratio = occupied != null && contextWindow ? occupied / contextWindow : null;

  async function send() {
    const text = draft.trim();
    if (!text || generating) return;
    setError(null);
    setDraft("");
    setGenerating(true);
    setStream({ content: "", reasoning: "" });
    try {
      await chatApi.send(friendId, text, quote ?? undefined);
      setQuote(null);
    } catch (e) {
      setGenerating(false);
      setStream(null);
      setError(String(e));
    }
  }

  async function stop() {
    try {
      await chatApi.stop(friendId);
    } catch (e) {
      setError(String(e));
    }
  }

  async function retry(m: TransientMessage) {
    if (!m.replyGroupId || generating) return;
    setError(null);
    setGenerating(true);
    setStream({ content: "", reasoning: "" });
    try {
      await chatApi.retry(friendId, m.replyGroupId);
    } catch (e) {
      setGenerating(false);
      setStream(null);
      setError(String(e));
    }
  }

  async function removeMessage(m: TransientMessage) {
    await chatApi.deleteMessage(friendId, m.id).catch((e: unknown) => setError(String(e)));
    setMenuFor(null);
    await reload();
  }

  async function compress() {
    try {
      await chatApi.compress(friendId);
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  }

  const resting = friend ? isResting(friend.schedule) : false;

  return (
    <section className="chat-page secondary-page" data-testid="chat-page" data-page-id="P05" data-friend-id={friendId}>
      <header className="chat-topbar">
        <button
          type="button"
          className="icon-button"
          aria-label="返回"
          data-testid="back-button"
          onClick={() => goBack(parentTab)}
        >
          <Icon name="arrow-left" size={22} />
        </button>
        <div className="chat-topbar__title">
          <span className="chat-topbar__name" data-testid="chat-friend-name">
            {friend?.name ?? init?.name ?? "朋友"}
          </span>
          <span
            className={`presence-dot ${resting ? "presence-dot--rest" : "presence-dot--awake"}`}
            data-testid="chat-presence"
            aria-label={resting ? "休息" : "清醒"}
          />
          <span className="presence-text">{resting ? "休息" : "清醒"}</span>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="更多"
          data-testid="chat-more"
          onClick={() => setSettingsOpen(true)}
        >
          <Icon name="more-horizontal" size={22} />
        </button>
      </header>

      {init && !init.bound ? (
        <div className="chat-banner" data-testid="chat-unbound-banner">
          <span>这位朋友还没绑定模型服务，无法开聊。</span>
          <button
            type="button"
            className="ghost-button"
            onClick={() => navigate(`/friend/${friendId}`)}
          >
            去绑定
          </button>
        </div>
      ) : null}

      <div className="context-bar" data-testid="chat-context-bar">
        {ratio == null ? (
          <span className="context-bar__hint" data-testid="context-hint">
            上下文占用：发送后显示
          </span>
        ) : (
          <span
            className={`context-bar__value ${
              ratio >= 0.9 ? "context-bar__value--danger" : ratio >= 0.7 ? "context-bar__value--warn" : ""
            }`}
            data-testid="context-value"
          >
            上下文 {occupied}/{contextWindow}（{Math.round(ratio * 100)}%）
          </span>
        )}
        <button type="button" className="ghost-button ghost-button--sm" onClick={() => void compress()} data-testid="context-compress">
          立即压缩
        </button>
      </div>

      <div className="chat-scroll" data-testid="chat-scroll">
        {messages.map((m) => (
          <div
            key={m.id}
            className={`bubble-row bubble-row--${m.role}`}
            data-testid={`chat-message-${m.id}`}
            data-status={m.status}
            onContextMenu={(e) => {
              e.preventDefault();
              setMenuFor(m);
            }}
          >
            <div
              className={`bubble bubble--${m.role} ${m.status === "failed" ? "bubble--failed" : ""} ${
                m.status === "stopped" ? "bubble--stopped" : ""
              }`}
            >
              <p className="bubble__text">{m.content}</p>
              {m.meta && m.status === "failed" ? (
                <p className="bubble__error" data-testid={`chat-error-${m.id}`}>
                  {errorText((JSON.parse(m.meta) as { errorKind?: string }).errorKind)}
                </p>
              ) : null}
              {m.usageTotal != null && init?.showTokenUsage ? (
                <p className="bubble__usage" data-testid={`chat-usage-${m.id}`}>
                  {m.model ? `${m.model} · ` : ""}↑{m.usageInput} ↓{m.usageOutput} 共{m.usageTotal}
                </p>
              ) : null}
              {m.usageTotal == null && m.role === "assistant" && m.status === "done" && init?.showTokenUsage ? (
                <p className="bubble__usage" data-testid={`chat-usage-none-${m.id}`}>
                  服务商未返回用量
                </p>
              ) : null}
              {m.status === "failed" && m.replyGroupId ? (
                <button type="button" className="ghost-button ghost-button--sm" onClick={() => void retry(m)} data-testid={`chat-retry-${m.id}`}>
                  重试
                </button>
              ) : null}
            </div>
          </div>
        ))}

        {stream ? (
          <div className="bubble-row bubble-row--assistant" data-testid="chat-streaming">
            {stream.reasoning && init?.showThinking ? (
              <details className="thinking">
                <summary>思考过程</summary>
                <p className="thinking__text">{stream.reasoning}</p>
              </details>
            ) : null}
            <div className="bubble bubble--assistant">
              <p className="bubble__text">
                {stream.content}
                {generating && !stream.content ? "正在思考…" : ""}
              </p>
            </div>
          </div>
        ) : null}
        <div ref={bottomRef} />
      </div>

      {error ? (
        <div className="chat-error-bar" data-testid="chat-error-bar">
          <span>{error}</span>
          <button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setError(null)}>
            <Icon name="x" size={16} />
          </button>
        </div>
      ) : null}

      {quote ? (
        <div className="chat-quote" data-testid="chat-quote">
          <span>引用：{quote.slice(0, 40)}</span>
          <button type="button" className="icon-button" aria-label="取消引用" onClick={() => setQuote(null)}>
            <Icon name="x" size={16} />
          </button>
        </div>
      ) : null}

      <div className="composer" data-testid="chat-composer">
        <textarea
          className="composer__input"
          rows={1}
          placeholder="说点什么…"
          aria-label="聊天输入框"
          data-testid="chat-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        {generating ? (
          <button type="button" className="icon-button icon-button--stop" aria-label="停止生成" data-testid="chat-stop" onClick={() => void stop()}>
            <Icon name="square" size={20} />
          </button>
        ) : (
          <button
            type="button"
            className="icon-button icon-button--send"
            aria-label="发送"
            data-testid="chat-send"
            disabled={!draft.trim()}
            onClick={() => void send()}
          >
            <Icon name="send" size={20} />
          </button>
        )}
      </div>

      {menuFor ? (
        <div className="sheet" data-testid="chat-menu">
          <div className="sheet__panel">
            <button type="button" className="sheet__item" onClick={() => void navigator.clipboard.writeText(menuFor.content).then(() => setMenuFor(null))}>
              复制
            </button>
            <button
              type="button"
              className="sheet__item"
              onClick={() => {
                setQuote(menuFor.content);
                setMenuFor(null);
              }}
            >
              引用
            </button>
            {menuFor.role === "assistant" && menuFor.replyGroupId ? (
              <button type="button" className="sheet__item" onClick={() => void retry(menuFor).then(() => setMenuFor(null))}>
                重新生成
              </button>
            ) : null}
            <button type="button" className="sheet__item sheet__item--danger" onClick={() => void removeMessage(menuFor)}>
              删除
            </button>
            <button type="button" className="sheet__item" onClick={() => setMenuFor(null)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      {settingsOpen && init ? (
        <div className="sheet" data-testid="chat-settings">
          <div className="sheet__panel">
            <h3 className="sheet__title">聊天设置</h3>
            <label className="setting-row">
              <span>显示 Token 用量</span>
              <input
                type="checkbox"
                data-testid="setting-show-token"
                checked={init.showTokenUsage}
                onChange={(e) => {
                  const next = { ...init, showTokenUsage: e.target.checked };
                  setInit(next);
                  void import("../lib/api").then(({ api }) => api.settingSet("chat.show_token_usage", String(e.target.checked)));
                }}
              />
            </label>
            <label className="setting-row">
              <span>显示思考过程</span>
              <input
                type="checkbox"
                data-testid="setting-show-thinking"
                checked={init.showThinking}
                onChange={(e) => {
                  const next = { ...init, showThinking: e.target.checked };
                  setInit(next);
                  void import("../lib/api").then(({ api }) => api.settingSet("chat.show_thinking", String(e.target.checked)));
                }}
              />
            </label>
            <label className="setting-row">
              <span>摘要方式（V4）</span>
              <select
                data-testid="setting-summary-mode"
                value={init.summaryMode}
                onChange={(e) => {
                  const next = { ...init, summaryMode: e.target.value };
                  setInit(next);
                  void import("../lib/api").then(({ api }) => api.settingSet("chat.summary_mode", e.target.value));
                }}
              >
                <option value="local">本地抽取（默认，不加调用）</option>
                <option value="llm">LLM 摘要（每约 50 轮一次额外调用）</option>
              </select>
            </label>
            <div className="usage-summary" data-testid="chat-usage-summary">
              <p>本对话：{init.usage.session.totalTokens} Token（{init.usage.session.turns} 次回复）</p>
              <p>近 7 天：{init.usage.last7Days.totalTokens} Token · 近 30 天：{init.usage.last30Days.totalTokens} Token</p>
              <p className="usage-summary__note">只统计服务商真实返回的用量；未返回不估算。</p>
            </div>
            <button
              type="button"
              className="ghost-button"
              onClick={() => {
                setSettingsOpen(false);
                navigate(`/friend-edit/${friendId}`);
              }}
            >
              编辑人设
            </button>
            <button type="button" className="sheet__item" onClick={() => setSettingsOpen(false)}>
              关闭
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export const CHAT_ERROR_KINDS = ERROR_KIND_LABEL;
