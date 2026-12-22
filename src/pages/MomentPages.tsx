import { Sheet } from "../components/Sheet";
import { useToast } from "../hooks/useToast";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactElement, RefObject } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { api, socialApi, type FriendListItem, type MomentRow } from "../lib/api";
import { m9Api, type MomentCommentView, type MomentReplyTo, type MomentSocialView } from "../lib/api";
import { compressImage } from "../lib/image";
import { forceLeave, goBack, navigate, setLeaveGuard, useNav, type LeaveIntent } from "../lib/router";
import { Avatar, LongPressable } from "../components/Avatar";
import { MomentPreview } from "../components/MomentPreview";
import { clearReducedAuthors, momentAuthorKey, reduceAuthor, reducedAuthors } from "../lib/moment-reduced";

export { MomentPreview } from "../components/MomentPreview";
export {
  REDUCED_AUTHORS_KEY,
  clearReducedAuthors,
  momentAuthorKey,
  reduceAuthor,
  reducedAuthors,
} from "../lib/moment-reduced";
import { hideBrokenImg } from "../lib/img-fallback";
import { displayName } from "../lib/display";
import { PluginSlot } from "../components/PluginSlot";

/** 动态作者显示名：MomentRow 只有 authorName（网名），按 authorFriendId 映射备注。 */
function authorDisplay(m: MomentRow, map: Map<string, FriendListItem>): string {
  return m.authorFriendId ? displayName(map.get(m.authorFriendId) ?? { name: m.authorName }) : m.authorName;
}

function useAuthorMap(): Map<string, FriendListItem> {
  const [map, setMap] = useState<Map<string, FriendListItem>>(new Map());
  useEffect(() => {
    void api.friendList().then((list) => setMap(new Map(list.map((f) => [f.id, f])))).catch(() => undefined);
  }, []);
  return map;
}

const DRAFT_KEY = "xuyu.moment.draft";

/** 草稿图片对（M3 审计⑪）：full=详情大图，thumb=列表缩略图 */
interface DraftImage {
  full: string;
  thumb: string;
}

interface Draft {
  content: string;
  images: DraftImage[];
  location: string;
  authorFriendId: string | null;
  /** M9⑦：可见范围 "all" | "private"（仅自己可见） */
  visibility: string;
}

function loadDraft(): Draft {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Draft>;
      const imgs: DraftImage[] = Array.isArray(parsed.images)
        ? parsed.images.map((it) =>
            typeof it === "string" ? { full: it, thumb: it } : { full: it.full, thumb: it.thumb || it.full },
          )
        : [];
      return {
        content: parsed.content ?? "",
        images: imgs,
        location: parsed.location ?? "",
        authorFriendId: parsed.authorFriendId ?? null,
        visibility: parsed.visibility === "private" ? "private" : "all",
      };
    }
  } catch {
    // 忽略坏草稿
  }
  return { content: "", images: [], location: "", authorFriendId: null, visibility: "all" };
}

// ---------------------------------------------------------------------------
// P09 发布动态（M2-4C：身份切换 / 草稿 / 防连点 / 返回拦截）
// ---------------------------------------------------------------------------

export function MomentPublishPage(): ReactElement {
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [draft, setDraft] = useState<Draft>(loadDraft);
  const [publishing, setPublishing] = useState(false);
  const publishLock = useRef(false);
  const [toast, setToast] = useToast();
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [leaveIntent, setLeaveIntent] = useState<LeaveIntent>({ kind: "back" });
  const publishedRef = useRef(false);
  const [picking, setPicking] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void api.friendList().then(setFriends).catch(() => undefined);
  }, []);

  // 草稿持久化（localStorage，切换页/杀进程不丢）
  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
      } catch {
        // 存储满忽略
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [draft]);

  const dirty = draft.content.trim().length > 0 || draft.images.length > 0 || draft.location.trim().length > 0;

  const back = () => {
    if (dirty && !publishedRef.current) {
      setLeaveIntent({ kind: "back" });
      setConfirmLeave(true);
      return;
    }
    goBack("moments");
  };

  // 系统返回/侧滑同样先过离开确认（草稿虽自动保存，不保存退出也要能选）
  useEffect(() => {
    setLeaveGuard((intent) => {
      if (!dirty || publishedRef.current) return true;
      setLeaveIntent(intent);
      setConfirmLeave(true);
      return false;
    });
    return () => setLeaveGuard(null);
  }, [dirty]);

  const pickImages = async (files: FileList | null) => {
    if (!files || picking) return;
    setPicking(true);
    try {
    const room = 9 - draft.images.length;
    const picked = [...files].slice(0, room);
    const compressed: DraftImage[] = [];
    for (const file of picked) {
      // 审计⑪：格式与单图大小上限校验（与后端口径一致：JPG/PNG/WebP，≤10MB）
      const okType = ["image/jpeg", "image/png", "image/webp"].includes(file.type);
      if (!okType) {
        setToast(`「${file.name}」格式不支持，仅 JPG/PNG/WebP`);
        continue;
      }
      if (file.size > 10 * 1024 * 1024) {
        setToast(`「${file.name}」超过 10MB 上限`);
        continue;
      }
      const { full, thumb } = await compressImage(file);
      if (full) compressed.push({ full, thumb: thumb || full });
    }
    setDraft((d) => ({ ...d, images: [...d.images, ...compressed].slice(0, 9) }));
    } catch {
      setToast("图片处理失败，请换一张再试");
    } finally {
      setPicking(false);
    }
  };

  const publish = useCallback(async () => {
    if (publishLock.current) return; // 防连点（ref 锁，同帧连点也拦）
    publishLock.current = true;
    if (!draft.content.trim() && draft.images.length === 0) {
      publishLock.current = false;
      setToast("写点什么，或加一张图片");
      return;
    }
    setPublishing(true);
    try {
      await socialApi.momentSave(
        draft.content,
        draft.images.map((it) => it.full),
        draft.images.map((it) => it.thumb),
        draft.location.trim() || null,
        draft.authorFriendId,
        draft.visibility,
      );
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        // 忽略
      }
      publishedRef.current = true;
      setToast("动态已发布");
      setTimeout(() => navigate("/moments"), 400);
    } catch (e) {
      setToast(String(e));
      setPublishing(false);
      publishLock.current = false;
    }
  }, [draft]);

  return (
    <section className="secondary-page" data-testid="moment-publish-page">
      <PageHeader
        title="发布动态"
        onBack={back}
        testId="moment-publish-header"
        right={
          <button
            type="button"
            className="send-button"
            disabled={publishing || picking}
            onClick={() => void publish()}
            data-testid="moment-publish-btn"
          >
            {publishing ? "发表中…" : picking ? "处理图片…" : "发表"}
          </button>
        }
      />
      <div className="page-scroll">
        {/* 身份切换（定版：以谁的身份发布，备注优先显示） */}
        <p className="moment-field-label">以谁的身份发布</p>
        <div className="identity-switch" role="group" aria-label="以谁的身份发布" data-testid="moment-identity">
          <button
            type="button"
            className={`identity-chip ${draft.authorFriendId ? "" : "identity-chip--active"}`}
            aria-pressed={!draft.authorFriendId}
            onClick={() => setDraft((d) => ({ ...d, authorFriendId: null }))}
          >
            我自己
          </button>
          {friends.map((f) => (
            <button
              type="button"
              key={f.id}
              className={`identity-chip ${draft.authorFriendId === f.id ? "identity-chip--active" : ""}`}
              aria-pressed={draft.authorFriendId === f.id}
              data-testid={`moment-identity-${f.id}`}
              onClick={() => setDraft((d) => ({ ...d, authorFriendId: f.id }))}
            >
              {displayName(f)}
            </button>
          ))}
        </div>
        <p className="moment-field-hint">以朋友身份发布时，内容由你代写，不消耗 Token。</p>

        <p className="moment-field-label">内容</p>
        <textarea
          className="moment-editor"
          aria-label="动态内容"
          rows={5}
          maxLength={500}
          placeholder="分享这一刻…"
          value={draft.content}
          onChange={(e) => setDraft((d) => ({ ...d, content: e.target.value }))}
          data-testid="moment-content"
        />

        <div className="moment-grid moment-grid--editable">
          {draft.images.map((img, i) => (
            <div className="moment-grid__cell" key={`draft-img-${i}-${img.thumb.slice(0, 32)}`}>
              <img src={img.thumb} alt="" className="moment-grid__img" onError={hideBrokenImg} />
              <button
                type="button"
                className="moment-grid__remove"
                aria-label={`移除第 ${i + 1} 张图片`}
                onClick={() =>
                  setDraft((d) => ({ ...d, images: d.images.filter((_, j) => j !== i) }))
                }
              >
                <Icon name="x" size={14} />
              </button>
              {i > 0 ? (
                <button
                  type="button"
                  className="moment-grid__move moment-grid__move--left"
                  aria-label={`第 ${i + 1} 张图片左移`}
                  data-testid={`moment-move-left-${i}`}
                  onClick={() =>
                    setDraft((d) => {
                      const images = [...d.images];
                      [images[i - 1], images[i]] = [images[i], images[i - 1]];
                      return { ...d, images };
                    })
                  }
                >
                  <Icon name="chevron-left" size={13} />
                </button>
              ) : null}
              {i < draft.images.length - 1 ? (
                <button
                  type="button"
                  className="moment-grid__move moment-grid__move--right"
                  aria-label={`第 ${i + 1} 张图片右移`}
                  data-testid={`moment-move-right-${i}`}
                  onClick={() =>
                    setDraft((d) => {
                      const images = [...d.images];
                      [images[i + 1], images[i]] = [images[i], images[i + 1]];
                      return { ...d, images };
                    })
                  }
                >
                  <Icon name="chevron-right" size={13} />
                </button>
              ) : null}
            </div>
          ))}
          {draft.images.length < 9 ? (
            <button
              type="button"
              className="moment-grid__add"
              aria-label="添加图片"
              data-testid="moment-add-image"
              disabled={picking}
              onClick={() => fileRef.current?.click()}
            >
              <Icon name="plus" size={22} />
            </button>
          ) : null}
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            void pickImages(e.target.files);
            e.target.value = "";
          }}
        />

        <label className="moment-location">
          <span className="moment-location__label">所在位置</span>
          <input
            type="text"
            aria-label="所在位置"
            maxLength={50}
            placeholder="不显示"
            value={draft.location}
            onChange={(e) => setDraft((d) => ({ ...d, location: e.target.value }))}
            data-testid="moment-location"
          />
        </label>
        {/* M9⑦：谁可以看（全部朋友 / 仅自己）真生效，随 moment_save 的 visibility 入库 */}
        <div className="moment-visibility" role="group" aria-label="谁可以看" data-testid="moment-visibility">
          <p className="moment-visibility__title">谁可以看</p>
          <div className="segmented moment-visibility__seg">
            <button type="button" data-testid="moment-visibility-all" aria-pressed={draft.visibility !== "private"}
              className={`segmented__item ${draft.visibility !== "private" ? "segmented__item--active" : ""}`}
              onClick={() => setDraft((d) => ({ ...d, visibility: "all" }))}>全部朋友</button>
            <button type="button" data-testid="moment-visibility-private" aria-pressed={draft.visibility === "private"}
              className={`segmented__item ${draft.visibility === "private" ? "segmented__item--active" : ""}`}
              onClick={() => setDraft((d) => ({ ...d, visibility: "private" }))}>仅自己</button>
          </div>
        </div>
        {/* 插件宿主：动态发布区槽 */}
        <PluginSlot id="moments.compose" />

        <button
          type="button"
          className="primary-button"
          disabled={publishing || picking}
          onClick={() => void publish()}
          data-testid="moment-publish-bottom"
        >
          {publishing ? "发表中…" : "发表"}
        </button>
      </div>

      {toast ? (
        <div className="toast" role="status" data-testid="moment-toast">
          {toast}
        </div>
      ) : null}

      {confirmLeave ? (
        // 审计⑪：返回三选一（保存草稿退出 / 不保存退出 / 继续编辑），非两选
        <Sheet onClose={() => setConfirmLeave(false)} title={<>离开发布页？</>}>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setConfirmLeave(false)}>
                继续编辑
              </button>
              <button
                type="button"
                className="danger-button"
                data-testid="moment-leave-discard"
                onClick={() => {
                  try {
                    localStorage.removeItem(DRAFT_KEY);
                  } catch {
                    // 忽略
                  }
                  setConfirmLeave(false);
                  publishedRef.current = true;
                  forceLeave(leaveIntent, "moments");
                }}
              >
                不保存退出
              </button>
              <button
                type="button"
                className="primary-button"
                data-testid="moment-leave-confirm"
                onClick={() => {
                  // 草稿本就自动保存，这里直接离开
                  setConfirmLeave(false);
                  publishedRef.current = true;
                  forceLeave(leaveIntent, "moments");
                }}
              >
                保存草稿退出
              </button>
            </div>
        </Sheet>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// P09 动态详情（M2-4C：自己/代发动态可删 + 确认）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 动态微信式互动（1.0.14 B 组，与 TabPages MomentsTab 同构复刻；二级页不
// import TabPages 以免破坏懒加载 chunk 边界）。后端 moment_social 回 likers
// 真名名单、comment 带 reply_to 回复对象（1.0.14 补齐，迁移 0007）。
// ---------------------------------------------------------------------------

const MOMENT_EMOJIS = ["😀","😂","😊","😍","😘","😎","😢","😭","😡","👍","👏","🙏","💪","❤️","🎉","🌹","☀️","🌙","🍻","☕","🐱","🐶","🌸","🍀"] as const;

function momentLikerText(social: MomentSocialView | null | undefined, meName: string): string | null {
  // 1.0.14：后端 likers 真名名单（备注优先）；旧后端无名单时回退计数文案。
  const likers = social?.likers ?? [];
  if (likers.length > 0) {
    return likers.map((l) => (l.kind === "me" ? meName : l.name)).join("，");
  }
  const count = social?.likeCount ?? 0;
  if (count <= 0) return null;
  if (social?.likedByMe) return count > 1 ? `${meName} 等${count}人` : meName;
  return `${count}人点赞`;
}

/** 点哪条评论回复哪条：回复对象标识+显示名，随评论落库（reply_to）。 */
function replyTargetOf(c: MomentCommentView, name: string): MomentReplyTo {
  return { kind: c.authorKind, friendId: c.authorFriendId, name };
}

function MomentInteract({
  momentId, social, comments, meName, authorNameOf, onReply, onDelete, testIdPrefix,
}: {
  momentId: string;
  social: MomentSocialView | null | undefined;
  comments: MomentCommentView[];
  meName: string;
  authorNameOf: (c: MomentCommentView) => string;
  onReply: (c: MomentCommentView) => void;
  onDelete?: (c: MomentCommentView) => void;
  testIdPrefix: string;
}) {
  const likers = momentLikerText(social, meName);
  if (!likers && comments.length === 0) return null;
  return (
    <div className="moment-interact" data-testid={`${testIdPrefix}-interact-${momentId}`}
      onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
      {likers ? (
        <p className="moment-interact__likes" data-testid={`${testIdPrefix}-likes-${momentId}`}>
          <span className="moment-interact__heart" aria-hidden="true">♡</span>
          <span className="moment-interact__likers">{likers}</span>
        </p>
      ) : null}
      {likers && comments.length > 0 ? <div className="moment-interact__divider" aria-hidden="true" /> : null}
      {comments.map((c) => {
        const name = authorNameOf(c);
        return (
          <div key={c.id} className="moment-interact__commentrow">
            <button type="button" className="moment-interact__comment"
              data-testid={`${testIdPrefix}-comment-${c.id}`}
              aria-label={`回复 ${name} 的评论`}
              onClick={() => onReply(c)}>
              <span className="moment-interact__cname">{name}</span>
            {c.replyToName ? (
                <>
                  <span className="moment-interact__ctext"> 回复 </span>
                  <span className="moment-interact__cname">{c.replyToName}</span>
                </>
            ) : null}
              <span className="moment-interact__ctext">: {c.content}</span>
            </button>
            {onDelete && c.authorKind === "me" ? (
              <button type="button" className="moment-interact__del"
                data-testid="moment-comment-del" aria-label="删除这条评论"
                onClick={() => onDelete(c)}>
                删除
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function MomentActionDots({
  open, liked, likeBusy, dotsTestId, likeTestId, commentTestId, onToggle, onToggleLike, onComment,
}: {
  open: boolean;
  liked: boolean;
  likeBusy: boolean;
  dotsTestId: string;
  likeTestId: string;
  commentTestId: string;
  onToggle: () => void;
  onToggleLike: () => void;
  onComment: () => void;
}) {
  return (
    <span className="moment-card__actions">
      {open ? (
        <span className="moment-actionbar" data-testid={`${dotsTestId}-bar`}
          onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" className="moment-actionbar__btn moment-actionbar__btn--like"
            data-testid={likeTestId} aria-pressed={liked} disabled={likeBusy}
            onClick={onToggleLike}>
            <span aria-hidden="true">♡</span>{liked ? "取消" : "赞"}
          </button>
          <span className="moment-actionbar__sep" aria-hidden="true" />
          <button type="button" className="moment-actionbar__btn"
            data-testid={commentTestId} onClick={onComment}>
            <span aria-hidden="true">💬</span>评论
          </button>
        </span>
      ) : null}
      <button type="button" className="moment-card__dots"
        aria-label="点赞或评论" aria-expanded={open} data-testid={dotsTestId}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); onToggle(); }}>
        <span aria-hidden="true">··</span>
      </button>
    </span>
  );
}

function MomentCommentBar({
  replyName, text, busy, emojiOpen, inputRef, inputTestId,
  onText, onEmojiOpen, onSend, onClose, onFocus,
}: {
  replyName?: string;
  text: string;
  busy: boolean;
  emojiOpen: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
  inputTestId: string;
  onText: (v: string) => void;
  onEmojiOpen: (v: boolean) => void;
  onSend: () => void;
  onClose: () => void;
  onFocus?: () => void;
}) {
  return (
    <div className="moment-commentbar" data-testid="moment-commentbar">
      {emojiOpen ? (
        <div className="moment-commentbar__emojis" data-testid="moment-commentbar-emojis">
          {MOMENT_EMOJIS.map((e) => (
            <button key={e} type="button" className="moment-commentbar__emoji"
              aria-label={`插入表情 ${e}`}
              onClick={() => { onText((text + e).slice(0, 200)); inputRef.current?.focus(); }}>
              {e}
            </button>
          ))}
        </div>
      ) : null}
      <div className="moment-commentbar__row">
        <input
          ref={inputRef}
          className="moment-commentbar__input"
          data-testid={inputTestId}
          aria-label={replyName ? `回复 ${replyName}` : "评论"}
          placeholder={replyName ? `回复 ${replyName}` : "评论"}
          value={text}
          maxLength={200}
          autoComplete="off"
          onChange={(e) => onText(e.target.value)}
          onFocus={onFocus}
          onKeyDown={(e) => { if (e.key === "Enter") onSend(); }}
        />
        <button type="button" className="moment-commentbar__icon"
          aria-label="表情" aria-expanded={emojiOpen} data-testid="moment-comment-emoji"
          onClick={() => onEmojiOpen(!emojiOpen)}>
          <span aria-hidden="true">😊</span>
        </button>
        <button type="button" className="moment-commentbar__send"
          data-testid="moment-comment-send"
          disabled={!text.trim() || busy}
          onClick={onSend}>
          {busy ? "发送中" : "发送"}
        </button>
        <button type="button" className="moment-commentbar__close"
          aria-label="关闭评论输入" data-testid="moment-comment-close"
          onClick={onClose}>
          ✕
        </button>
      </div>
    </div>
  );
}

export function MomentDetailPage({ momentId }: { parentTab?: string; momentId: string }): ReactElement {
  const [moment, setMoment] = useState<MomentRow | null>(null);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "missing">("loading");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  // M9⑦：评论 / 点赞 / 可见范围（后端真数据，评论上限 200 字）
  const [comments, setComments] = useState<MomentCommentView[]>([]);
  const [commentText, setCommentText] = useState("");
  const [social, setSocial] = useState<MomentSocialView | null>(null);
  const reloadSocial = useCallback(() => {
    const id = moment?.id;
    if (!id) return;
    void m9Api.momentCommentList(id).then(setComments).catch(() => undefined);
    void m9Api.momentSocial(id).then(setSocial).catch(() => undefined);
  }, [moment?.id]);
  useEffect(() => { reloadSocial(); }, [reloadSocial]);
  const [toast, setToast] = useToast();
  const [commentBusy, setCommentBusy] = useState(false);
  const [likeBusy, setLikeBusy] = useState(false);
  const [meName, setMeName] = useState("我");
  const [actionOpen, setActionOpen] = useState(false);
  const [commentOpen, setCommentOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<MomentReplyTo | undefined>(undefined);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const commentInputRef = useRef<HTMLInputElement>(null);
  const authorMap = useAuthorMap();
  useEffect(() => {
    void socialApi.meProfileGet?.().then((me) => { if (me?.name) setMeName(me.name); }).catch(() => undefined);
  }, []);
  const openComment = (reply?: MomentReplyTo) => {
    setActionOpen(false);
    setEmojiOpen(false);
    setReplyTarget(reply);
    setCommentOpen(true);
  };
  useEffect(() => {
    if (!commentOpen) return;
    commentInputRef.current?.focus();
    const scroll = () =>
      document.querySelector('[data-testid="moment-detail-card"]')?.scrollIntoView?.({ block: "end", behavior: "smooth" });
    const t = window.setTimeout(scroll, 320);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", scroll);
    return () => { window.clearTimeout(t); vv?.removeEventListener("resize", scroll); };
  }, [commentOpen]);
  const commentAuthorName = (c: MomentCommentView) =>
    c.authorKind === "me"
      ? meName
      : c.authorFriendId
        ? displayName(authorMap.get(c.authorFriendId) ?? { name: c.authorName })
        : c.authorName;

  useEffect(() => {
    setLoadState("loading");
    void socialApi
      .momentGet(momentId)
      .then((m) => {
        setMoment(m);
        setLoadState(m ? "ready" : "missing");
      })
      .catch(() => setLoadState("missing"));
  }, [momentId]);

  return (
    <section className="secondary-page" data-testid="moment-detail-page">
      <PageHeader
        title="动态详情"
        onBack={() => goBack("moments")}
        testId="moment-detail-header"
        right={
          moment ? (
            <button
              type="button"
              className="icon-button"
              aria-label="动态操作"
              data-testid="moment-detail-more"
              onClick={() => setActionsOpen(true)}
            >
              <Icon name="more-horizontal" size={22} />
            </button>
          ) : null
        }
      />
      <div className="page-scroll">
        {moment ? (
          <article className="moment-card moment-card--detail" data-testid="moment-detail-card">
            <Avatar src={moment.authorAvatar} name={moment.authorName} size={40} />
            <div className="moment-card__body">
              <p className="moment-card__name">{authorDisplay(moment, authorMap)}</p>
              {moment.content ? <p className="moment-card__text">{moment.content}</p> : null}
              {moment.images.length > 0 ? (
                <div className={`moment-grid moment-grid--${Math.min(moment.images.length, 9)}`}>
                  {moment.images.map((img, i) => (
                    <button
                      key={`img-${i}-${img.slice(0, 32)}`}
                      type="button"
                      className="moment-grid__imgbtn"
                      aria-label={`查看第 ${i + 1} 张图片`}
                      data-testid={`moment-img-${i}`}
                      onClick={() => setPreview(i)}
                    >
                      <img src={img} alt="" className="moment-grid__img" onError={hideBrokenImg} />
                    </button>
                  ))}
                </div>
              ) : null}
              <div className="moment-card__foot">
                <span className="moment-card__time">
                  {new Date(moment.createdAt).toLocaleString("zh-CN")}
                </span>
                {moment.location ? <span className="moment-card__location">{moment.location}</span> : null}
                {moment.visibility === "private" ? (
                  <span className="moment-card__private" data-testid="moment-private">仅自己</span>
                ) : null}
                <MomentActionDots
                  open={actionOpen}
                  liked={!!social?.likedByMe}
                  likeBusy={likeBusy}
                  dotsTestId="moment-dots"
                  likeTestId="moment-like"
                  commentTestId="moment-comment-btn"
                  onToggle={() => setActionOpen((v) => !v)}
                  onToggleLike={() => {
                    if (likeBusy) return;
                    setLikeBusy(true);
                    // 浮动条不卸载：赞/取消原地变字（旧 setActionOpen(false) 卸载重挂跑动画=双影，已删）
                    void m9Api.momentLikeToggle(moment.id).then(() => reloadSocial()).catch(() => setToast("点赞没成功，再试一次")).finally(() => setLikeBusy(false));
                  }}
                  onComment={() => openComment()}
                />
              </div>
              <MomentInteract
                momentId={moment.id}
                social={social}
                comments={comments}
                meName={meName}
                authorNameOf={commentAuthorName}
                onReply={(c) => openComment(replyTargetOf(c, commentAuthorName(c)))}
                onDelete={(c) => { void m9Api.momentCommentDelete(c.id).then(() => reloadSocial()).catch(() => setToast("删除评论没成功，再试一次")); }}
                testIdPrefix="moment"
              />
              {comments.length === 0 && (social?.likeCount ?? 0) === 0 ? (
                <p className="hint-line" data-testid="moment-comments-empty">还没有点赞和评论，点右下角 ·· 来互动。</p>
              ) : null}
            </div>
          </article>
        ) : loadState === "missing" ? (
          <div className="state-card" data-testid="moment-detail-missing">
            <p className="state-card__title">这条动态不存在了</p>
            <p className="state-card__hint">可能已被删除，回到动态列表看看其他的</p>
            <button type="button" className="primary-button" onClick={() => goBack("moments")}>
              回到动态
            </button>
          </div>
        ) : (
          <div className="state-card" role="status">加载中…</div>
        )}
      </div>

      {commentOpen && moment ? (
        <MomentCommentBar
          replyName={replyTarget?.name}
          text={commentText}
          busy={commentBusy}
          emojiOpen={emojiOpen}
          inputRef={commentInputRef}
          inputTestId="moment-comment-text"
          onText={setCommentText}
          onEmojiOpen={setEmojiOpen}
          onClose={() => { setCommentOpen(false); setEmojiOpen(false); }}
          onSend={() => {
            const v = commentText.trim();
            if (!v || commentBusy) return;
            setCommentBusy(true);
            void m9Api.momentCommentAdd(moment.id, v, replyTarget ?? null)
              .then((created) => {
                setComments((prev) => [...prev, created]);
                setCommentText("");
                setCommentOpen(false);
                setEmojiOpen(false);
                reloadSocial();
              })
              .catch((e) => setToast(String(e)))
              .finally(() => setCommentBusy(false));
          }}
        />
      ) : null}

      {preview != null && moment ? (
        <MomentPreview
          images={moment.images}
          index={preview}
          onIndex={setPreview}
          onClose={() => setPreview(null)}
          onToast={setToast}
        />
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="moment-detail-toast">
          {toast}
        </div>
      ) : null}
      {actionsOpen && moment ? (
        <Sheet onClose={() => setActionsOpen(false)} testId="moment-actions" title={<>动态操作</>}>
          <div className="leave-actions">
            <button
              type="button"
              className="ghost-button"
              data-testid="moment-action-copy"
              onClick={() => {
                setActionsOpen(false);
                if (!moment.content) { setToast("这条动态没有文字可复制"); return; }
                if (!navigator.clipboard) { setToast("这台设备不支持复制"); return; }
                void navigator.clipboard.writeText(moment.content).then(
                  () => setToast("已复制动态文字"),
                  () => setToast("复制没成功，再试一次"),
                );
              }}
            >
              <Icon name="copy" size={18} /> 复制文字
            </button>
            <button
              type="button"
              className="ghost-button"
              data-testid="moment-action-reduce"
              onClick={() => {
                reduceAuthor(momentAuthorKey(moment));
                setActionsOpen(false);
                setToast("已减少这类动态");
                setTimeout(() => goBack("moments"), 350);
              }}
            >
              <Icon name="eye-off" size={18} /> 减少这类动态
            </button>
            <button
              type="button"
              className="danger-button"
              data-testid="moment-detail-delete"
              onClick={() => {
                setActionsOpen(false);
                setConfirmDelete(true);
              }}
            >
              <Icon name="trash" size={18} /> 删除这条动态
            </button>
          </div>
        </Sheet>
      ) : null}
      {confirmDelete && moment ? (
        <Sheet onClose={() => setConfirmDelete(false)} closeOnMask={false} closeDisabled={deleteBusy} title={<>删除这条动态？</>}>
            <p className="form-error">删除后不可恢复。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" disabled={deleteBusy} onClick={() => setConfirmDelete(false)}>
                取消
              </button>
              <button
                type="button"
                className="danger-button"
                disabled={deleteBusy}
                data-testid="moment-delete-confirm"
                onClick={() => {
                  if (deleteBusy) return;
                  setDeleteBusy(true);
                  void socialApi
                    .momentDelete(moment.id)
                    .then(() => goBack("moments"))
                    .catch(() => {
                      setDeleteBusy(false);
                      setToast("删除没成功，再试一次");
                    });
                }}
              >
                {deleteBusy ? "删除中…" : "确认删除"}
              </button>
            </div>
        </Sheet>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// 动态列表（P04「我的动态」/ P06「她的动态」）
// ---------------------------------------------------------------------------

export function MomentListPage({ author }: { parentTab?: string; author: string }): ReactElement {
  const { route } = useNav();
  const [rows, setRows] = useState<MomentRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [socials, setSocials] = useState<Map<string, MomentSocialView>>(new Map());
  const [commentsMap, setCommentsMap] = useState<Map<string, MomentCommentView[]>>(new Map());
  const [meName, setMeName] = useState("我");
  const [actionFor, setActionFor] = useState<string | null>(null);
  const [commentTarget, setCommentTarget] = useState<{ id: string; replyName?: string; replyTo?: MomentReplyTo } | null>(null);
  const [commentText, setCommentText] = useState("");
  const [commentBusy, setCommentBusy] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const commentInputRef = useRef<HTMLInputElement>(null);
  const [menuFor, setMenuFor] = useState<MomentRow | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<MomentRow | null>(null);
  const [preview, setPreview] = useState<{ images: string[]; index: number } | null>(null);
  const [listDeleteBusy, setListDeleteBusy] = useState(false);
  const [reduced, setReduced] = useState<string[]>(() => reducedAuthors());
  const [toast, setToast] = useToast();
  const authorMap = useAuthorMap();

  const reload = useCallback(() => {
    const key = author || "me";
    void socialApi
      .momentList(key, 50)
      .then((list) => {
        setRows(list);
        setLoaded(true);
        // 点赞数/已赞态逐条取后端真数据（列表上限 50，本地调用）
        void Promise.all(
          list.map((m) =>
            m9Api.momentSocial(m.id).then((v) => [m.id, v] as const).catch(() => null),
          ),
        ).then((pairs) => {
          setSocials(new Map(pairs.filter((x): x is readonly [string, MomentSocialView] => x != null)));
          for (const pair of pairs) {
            if (pair && pair[1].commentCount > 0) {
              void m9Api.momentCommentList(pair[0])
                .then((cs) => setCommentsMap((prev) => new Map(prev).set(pair[0], cs)))
                .catch(() => undefined);
            }
          }
        });
      })
      .catch(() => setLoaded(true));
  }, [author]);
  useEffect(() => {
    reload();
  }, [reload, route]);

  // 减少这类动态：该作者动态在此列表隐藏（可恢复）；单作者页被减少时同样隐藏并给恢复入口
  const visibleRows = rows.filter((m) => !reduced.includes(momentAuthorKey(m)));

  useEffect(() => {
    void socialApi.meProfileGet?.().then((me) => { if (me?.name) setMeName(me.name); }).catch(() => undefined);
  }, []);
  const refreshSocial = (id: string) =>
    Promise.all([
      m9Api.momentSocial(id).catch(() => null),
      m9Api.momentCommentList(id).catch(() => null),
    ]).then(([social, cs]) => {
      if (social) setSocials((prev) => new Map(prev).set(id, social));
      if (cs) setCommentsMap((prev) => new Map(prev).set(id, cs));
    });
  const [likeBusy, setLikeBusy] = useState<string | null>(null);
  const toggleLike = (m: MomentRow) => {
    if (likeBusy) return;
    setLikeBusy(m.id);
    // 浮动条不卸载：赞/取消原地变字（旧 setActionFor(null) 卸载重挂跑动画=双影，已删）；
    // busy 只防连点（disabled），不降透明（social.css 已删 :disabled opacity）。
    void m9Api
      .momentLikeToggle(m.id)
      .then(() => refreshSocial(m.id))
      .catch(() => setToast("点赞没成功，再试一次"))
      .finally(() => setLikeBusy(null));
  };
  const scrollMomentIntoView = (id: string) =>
    document.querySelector(`[data-testid="moment-list-${id}"]`)?.scrollIntoView?.({ block: "end", behavior: "smooth" });
  const openComment = (id: string, reply?: MomentReplyTo) => {
    setActionFor(null);
    setEmojiOpen(false);
    setCommentTarget((prev) => {
      if (!prev || prev.id !== id) setCommentText("");
      return { id, replyName: reply?.name, replyTo: reply };
    });
  };
  useEffect(() => {
    if (!commentTarget) return;
    commentInputRef.current?.focus();
    const t = window.setTimeout(() => scrollMomentIntoView(commentTarget.id), 320);
    const vv = window.visualViewport;
    const onResize = () => scrollMomentIntoView(commentTarget.id);
    vv?.addEventListener("resize", onResize);
    return () => { window.clearTimeout(t); vv?.removeEventListener("resize", onResize); };
  }, [commentTarget]);
  const sendComment = () => {
    const v = commentText.trim();
    if (!v || !commentTarget || commentBusy) return;
    const id = commentTarget.id;
    setCommentBusy(true);
    void m9Api.momentCommentAdd(id, v, commentTarget.replyTo ?? null)
      .then((created) => {
        setCommentsMap((prev) => {
          const next = new Map(prev);
          next.set(id, [...(next.get(id) ?? []), created]);
          return next;
        });
        setCommentText("");
        setCommentTarget(null);
        setEmojiOpen(false);
        void refreshSocial(id);
      })
      .catch((e) => setToast(String(e)))
      .finally(() => setCommentBusy(false));
  };
  const commentAuthorName = (c: MomentCommentView) =>
    c.authorKind === "me"
      ? meName
      : c.authorFriendId
        ? displayName(authorMap.get(c.authorFriendId) ?? { name: c.authorName })
        : c.authorName;

  return (
    <section className="secondary-page" data-testid="moment-list-page">
      <PageHeader
        title={author && author !== "me" ? `${authorMap.get(author) ? displayName(authorMap.get(author)!) : "他"}的动态` : "我的动态"}
        onBack={() => goBack("me")}
        testId="moment-list-header"
      />
      <div className="page-scroll">
        {reduced.length > 0 ? (
          <div className="state-card" data-testid="moment-reduced-bar">
            <p className="state-card__hint">已减少 {reduced.length} 位作者的动态</p>
            <button
              type="button"
              className="ghost-button"
              data-testid="moment-reduced-restore"
              onClick={() => {
                clearReducedAuthors();
                setReduced([]);
                setToast("已恢复显示");
              }}
            >
              恢复显示
            </button>
          </div>
        ) : null}
        {loaded && visibleRows.length === 0 ? (
          <div className="state-card" data-testid="moment-list-empty">
            <Icon name="image" size={28} />
            <p className="state-card__title">{rows.length > 0 ? "这类动态已减少" : "还没有动态"}</p>
            {rows.length > 0 ? (
              <p className="state-card__hint">点上方「恢复显示」可以看回来</p>
            ) : author && author !== "me" ? (
              <>
                <p className="state-card__hint">替他发一条，或先去聊聊天</p>
                <button type="button" className="primary-button" onClick={() => navigate("/moment-publish")}>
                  发布动态
                </button>
                <button type="button" className="ghost-button" onClick={() => navigate(`/chat/${author}`)}>
                  发消息
                </button>
              </>
            ) : (
              <>
                <p className="state-card__hint">记录一段日常，只保存在本机</p>
                <button type="button" className="primary-button" onClick={() => navigate("/moment-publish")}>
                  发布动态
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="moment-list">
            {visibleRows.map((m) => {
              const social = socials.get(m.id);
              const images = m.thumbs.length ? m.thumbs : m.images;
              return (
                <LongPressable
                  key={m.id}
                  className="moment-card"
                  testId={`moment-list-${m.id}`}
                  nested
                  onClick={() => { if (actionFor === m.id) setActionFor(null); else navigate(`/moment/${m.id}`); }}
                  onLongPress={() => setMenuFor(m)}
                >
                  <Avatar src={m.authorAvatar} name={m.authorName} size={40} />
                  <div className="moment-card__body">
                    <p className="moment-card__name">{authorDisplay(m, authorMap)}</p>
                    {m.content ? <p className="moment-card__text">{m.content}</p> : null}
                    {images.length > 0 ? (
                      <div className={`moment-grid moment-grid--${Math.min(images.length, 9)}`}>
                        {images.slice(0, 9).map((img, i) => (
                          <button
                            key={`img-${i}-${img.slice(0, 32)}`}
                            type="button"
                            className="moment-grid__imgbtn"
                            aria-label={`查看第 ${i + 1} 张图片`}
                            data-testid={`moment-list-img-${m.id}-${i}`}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation();
                              setPreview({ images: m.images.length ? m.images : m.thumbs, index: i });
                            }}
                          >
                            <img src={img} alt="" className="moment-grid__img" onError={hideBrokenImg} />
                          </button>
                        ))}
                      </div>
                    ) : null}
                    <div className="moment-card__foot">
                      <span className="moment-card__time">
                        {new Date(m.createdAt).toLocaleDateString("zh-CN")}
                      </span>
                      {m.location ? <span className="moment-card__location">{m.location}</span> : null}
                      {m.visibility === "private" ? <span className="moment-card__private">仅自己</span> : null}
                      <MomentActionDots
                        open={actionFor === m.id}
                        liked={!!social?.likedByMe}
                        likeBusy={likeBusy === m.id}
                        dotsTestId={`moment-list-dots-${m.id}`}
                        likeTestId={`moment-list-like-${m.id}`}
                        commentTestId={`moment-list-comment-btn-${m.id}`}
                        onToggle={() => setActionFor((v) => (v === m.id ? null : m.id))}
                        onToggleLike={() => toggleLike(m)}
                        onComment={() => openComment(m.id)}
                      />
                    </div>
                    <MomentInteract
                      momentId={m.id}
                      social={social}
                      comments={commentsMap.get(m.id) ?? []}
                      meName={meName}
                      authorNameOf={commentAuthorName}
                      onReply={(c) => openComment(m.id, replyTargetOf(c, commentAuthorName(c)))}
                      testIdPrefix="moment-list"
                    />
                  </div>
                </LongPressable>
              );
            })}
          </div>
        )}
      </div>

      {commentTarget ? (
        <MomentCommentBar
          replyName={commentTarget.replyName}
          text={commentText}
          busy={commentBusy}
          emojiOpen={emojiOpen}
          inputRef={commentInputRef}
          inputTestId="moment-list-comment-input"
          onText={setCommentText}
          onEmojiOpen={setEmojiOpen}
          onClose={() => { setCommentTarget(null); setEmojiOpen(false); }}
          onFocus={() => window.setTimeout(() => scrollMomentIntoView(commentTarget.id), 320)}
          onSend={sendComment}
        />
      ) : null}

      {preview ? (
        <MomentPreview
          images={preview.images}
          index={preview.index}
          onIndex={(i) => setPreview((v) => (v ? { ...v, index: i } : v))}
          onClose={() => setPreview(null)}
          onToast={setToast}
        />
      ) : null}

      {menuFor ? (
        <Sheet onClose={() => setMenuFor(null)} testId="moment-list-actions" title={<>动态操作</>}>
          <div className="leave-actions">
            <button
              type="button"
              className="ghost-button"
              data-testid="moment-list-action-copy"
              onClick={() => {
                const target = menuFor;
                setMenuFor(null);
                if (!target.content) { setToast("这条动态没有文字可复制"); return; }
                if (!navigator.clipboard) { setToast("这台设备不支持复制"); return; }
                void navigator.clipboard.writeText(target.content).then(
                  () => setToast("已复制动态文字"),
                  () => setToast("复制没成功，再试一次"),
                );
              }}
            >
              <Icon name="copy" size={18} /> 复制文字
            </button>
            <button
              type="button"
              className="ghost-button"
              data-testid="moment-list-action-reduce"
              onClick={() => {
                reduceAuthor(momentAuthorKey(menuFor));
                setReduced(reducedAuthors());
                setMenuFor(null);
                setToast("已减少这类动态");
              }}
            >
              <Icon name="eye-off" size={18} /> 减少这类动态
            </button>
            <button
              type="button"
              className="danger-button"
              data-testid="moment-list-action-delete"
              onClick={() => {
                setConfirmDelete(menuFor);
                setMenuFor(null);
              }}
            >
              <Icon name="trash" size={18} /> 删除这条动态
            </button>
          </div>
        </Sheet>
      ) : null}

      {confirmDelete ? (
        <Sheet onClose={() => setConfirmDelete(null)} closeOnMask={false} closeDisabled={listDeleteBusy} title={<>删除这条动态？</>}>
          <p className="form-error">删除后不可恢复。</p>
          <div className="form-actions">
            <button type="button" className="ghost-button" disabled={listDeleteBusy} onClick={() => setConfirmDelete(null)}>
              取消
            </button>
            <button
              type="button"
              className="danger-button"
              data-testid="moment-list-delete-confirm"
              disabled={listDeleteBusy}
              onClick={() => {
                if (listDeleteBusy) return;
                const target = confirmDelete;
                setListDeleteBusy(true);
                void socialApi
                  .momentDelete(target.id)
                  .then(() => { setConfirmDelete(null); reload(); })
                  .catch(() => setToast("删除没成功，再试一次"))
                  .finally(() => setListDeleteBusy(false));
              }}
            >
              {listDeleteBusy ? "删除中…" : "确认删除"}
            </button>
          </div>
        </Sheet>
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="moment-list-toast">
          {toast}
        </div>
      ) : null}
    </section>
  );
}
