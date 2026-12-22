import { Sheet } from "../components/Sheet";
import { useToast } from "../hooks/useToast";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { api, socialApi, type FriendListItem, type MomentRow } from "../lib/api";
import { m9Api, type MomentCommentView, type MomentSocialView } from "../lib/api";
import { compressImage } from "../lib/image";
import { goBack, navigate, useNav } from "../lib/router";
import { Avatar, LongPressable } from "./TabPages";
import { hideBrokenImg } from "../lib/img-fallback";
import { displayName } from "../lib/display";
import { PluginSlot } from "../components/PluginSlot";

/** 动态作者显示名：MomentRow 只有 authorName（网名），按 authorFriendId 映射备注。 */
function authorDisplay(m: MomentRow, map: Map<string, FriendListItem>): string {
  return m.authorFriendId ? displayName(map.get(m.authorFriendId) ?? { name: m.authorName }) : m.authorName;
}

/** 减少这类动态（定版 sheet-momentact）：按作者本机记录，信息流/列表/详情统一过滤，可恢复。
 *  集成轮已接 TabPages 动态信息流（读同一 key）。 */
export const REDUCED_AUTHORS_KEY = "xuyu.moments.reducedAuthors";
export function reducedAuthors(): string[] {
  try {
    const raw = localStorage.getItem(REDUCED_AUTHORS_KEY);
    const arr = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
export function reduceAuthor(authorKey: string): void {
  try {
    const next = [...new Set([...reducedAuthors(), authorKey])];
    localStorage.setItem(REDUCED_AUTHORS_KEY, JSON.stringify(next));
  } catch {
    // 存储失败仅本次提示
  }
}
export function clearReducedAuthors(): void {
  try {
    localStorage.removeItem(REDUCED_AUTHORS_KEY);
  } catch {
    // 忽略
  }
}
export function momentAuthorKey(m: MomentRow): string {
  return m.authorFriendId ?? "me";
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
    if (dirty) {
      setConfirmLeave(true);
      return;
    }
    goBack("moments");
  };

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
                  goBack("moments");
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
                  goBack("moments");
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

/** 图片全屏预览（定版 viewer）：黑底全屏，顶栏计数+关闭，底栏上一张/圆点/下一张，
 *  保存/复制；触摸左右滑、方向键翻页、Esc/点背景关闭。删单图后端无接口，不设假按钮。 */
export function MomentPreview({
  images,
  index,
  onIndex,
  onClose,
  onToast,
}: {
  images: string[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onToast: (msg: string) => void;
}): ReactElement {
  const touchX = useRef<number | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") onIndex(Math.max(0, index - 1));
      if (e.key === "ArrowRight") onIndex(Math.min(images.length - 1, index + 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [index, images.length, onClose, onIndex]);

  const save = () => {
    const a = document.createElement("a");
    a.href = images[index];
    a.download = `xuyu-moment-${index + 1}.jpg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    onToast("已保存图片");
  };
  const copy = () => {
    const src = images[index];
    const write = (blob: Blob) =>
      navigator.clipboard
        .write([new ClipboardItem({ [blob.type || "image/png"]: blob })])
        .then(() => onToast("已复制图片"), () => onToast("复制没成功，再试一次"));
    if (!navigator.clipboard || typeof ClipboardItem === "undefined") {
      onToast("这台设备不支持复制图片");
      return;
    }
    void fetch(src).then((r) => r.blob()).then(write).catch(() => onToast("复制没成功，再试一次"));
  };

  return (
    <div
      className="moment-preview"
      data-testid="moment-preview"
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      onClick={onClose}
      onTouchStart={(e) => {
        touchX.current = e.touches[0]?.clientX ?? null;
      }}
      onTouchEnd={(e) => {
        const start = touchX.current;
        touchX.current = null;
        if (start == null) return;
        const delta = (e.changedTouches[0]?.clientX ?? 0) - start;
        if (Math.abs(delta) < 40) return;
        if (delta > 0) onIndex(Math.max(0, index - 1));
        else onIndex(Math.min(images.length - 1, index + 1));
      }}
    >
      <div className="moment-preview__top" onClick={(e) => e.stopPropagation()}>
        <span className="moment-preview__counter" data-testid="moment-preview-counter">
          {index + 1} / {images.length}
        </span>
        <button type="button" aria-label="关闭预览" data-testid="moment-preview-close" onClick={onClose}>
          <Icon name="x" size={20} />
        </button>
      </div>
      <img src={images[index]} alt="" onError={hideBrokenImg} onClick={(e) => e.stopPropagation()} />
      <div className="moment-preview__nav" onClick={(e) => e.stopPropagation()}>
        <button type="button" aria-label="上一张" data-testid="moment-preview-prev"
          disabled={index <= 0} onClick={() => onIndex(Math.max(0, index - 1))}>
          ‹ 上一张
        </button>
        <span className="moment-preview__dots" aria-hidden="true">
          {images.map((_, i) => (
            <i key={`preview-dot-${i}`} style={{
              display: "inline-block", width: 7, height: 7, borderRadius: "50%", marginRight: 6,
              background: i === index ? "#fff" : "rgba(255,255,255,.35)",
            }} />
          ))}
        </span>
        <button type="button" aria-label="下一张" data-testid="moment-preview-next"
          disabled={index >= images.length - 1} onClick={() => onIndex(Math.min(images.length - 1, index + 1))}>
          下一张 ›
        </button>
      </div>
      <div className="moment-preview__nav" onClick={(e) => e.stopPropagation()}>
        <button type="button" data-testid="moment-preview-save" onClick={save}>保存</button>
        <button type="button" data-testid="moment-preview-copy" onClick={copy}>复制</button>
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
  const authorMap = useAuthorMap();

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
            <div className="moment-card__head">
              <Avatar src={moment.authorAvatar} name={moment.authorName} size={40} />
              <div className="moment-card__who">
                <span className="moment-card__name">{authorDisplay(moment, authorMap)}</span>
                <span className="moment-card__time">
                  {new Date(moment.createdAt).toLocaleString("zh-CN")}
                </span>
              </div>
            </div>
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
            {moment.location ? (
              <p className="moment-card__location">
                <Icon name="map-pin" size={13} /> <span>{moment.location}</span>
              </p>
            ) : null}
            {/* M9⑦：评论（上限 200 字）/ 点赞（仅自己）/ 「仅自己」标注全部走后端 */}
            {moment.visibility === "private" ? (
              <p className="moment-private-badge" data-testid="moment-private">仅自己</p>
            ) : null}
            <div className="moment-social" data-testid="moment-social">
              <button type="button" className={`ghost-button moment-like${social?.likedByMe ? " moment-like--on" : ""}`}
                data-testid="moment-like" disabled={likeBusy}
                aria-pressed={!!social?.likedByMe}
                aria-label={social?.likedByMe ? "取消点赞" : "点赞"}
                style={social?.likedByMe ? { color: "var(--danger)", fontWeight: 600 } : undefined}
                onClick={() => { if (likeBusy) return; setLikeBusy(true); void m9Api.momentLikeToggle(moment.id).then(() => reloadSocial()).catch(() => setToast("点赞没成功，再试一次")).finally(() => setLikeBusy(false)); }}>
                <Icon name="heart" size={16} /> {social?.likeCount ?? 0}</button>
              <span className="moment-social__count" data-testid="moment-comment-count">评论 {social?.commentCount ?? comments.length} 条</span>
            </div>
            <h3 className="section-title" data-testid="moment-comments-title">评论</h3>
            {comments.length === 0 ? (
              <p className="hint-line" data-testid="moment-comments-empty">还没有评论，来写第一条。</p>
            ) : null}
            <ul className="moment-comments" data-testid="moment-comments">
              {comments.map((c) => {
                const cName = c.authorFriendId
                  ? displayName(authorMap.get(c.authorFriendId) ?? { name: c.authorName })
                  : c.authorName;
                return (
                <li key={c.id}>
                  <b>{cName}：</b><span style={{ flex: 1 }}>{c.content}</span>
                  <button type="button" className="ghost-button" data-testid="moment-comment-reply"
                    onClick={() => setCommentText(`@${cName} `)}>回复</button>
                  {c.authorKind === "me" ? (
                    <button type="button" className="ghost-button" data-testid="moment-comment-del"
                      onClick={() => { void m9Api.momentCommentDelete(c.id).then(() => reloadSocial()).catch(() => setToast("删除评论没成功，再试一次")); }}>删除</button>
                  ) : null}
                </li>
                );
              })}
            </ul>
            <div className="moment-comment-input">
              <input className="text-input" data-testid="moment-comment-text" aria-label="写评论" value={commentText} maxLength={200}
                placeholder="写评论…" autoComplete="off" onChange={(e) => setCommentText(e.target.value)} />
              <button type="button" className="primary-button" data-testid="moment-comment-send"
                disabled={!commentText.trim() || commentText.length > 200 || commentBusy}
                onClick={() => {
                  const v = commentText.trim();
                  if (!v || commentBusy) return;
                  setCommentBusy(true);
                  void m9Api.momentCommentAdd(moment.id, v).then(() => { setCommentText(""); reloadSocial(); }).catch((e) => setToast(String(e))).finally(() => setCommentBusy(false));
                }} aria-label="发送评论">{commentBusy ? "…" : "↑"}</button>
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
        <Sheet onClose={() => setConfirmDelete(false)} closeOnMask={false} title={<>删除这条动态？</>}>
            <p className="form-error">删除后不可恢复。</p>
            <div className="form-actions">
              <button type="button" className="ghost-button" onClick={() => setConfirmDelete(false)}>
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
                      setConfirmDelete(false);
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
  const [menuFor, setMenuFor] = useState<MomentRow | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<MomentRow | null>(null);
  const [preview, setPreview] = useState<{ images: string[]; index: number } | null>(null);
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
        });
      })
      .catch(() => setLoaded(true));
  }, [author]);
  useEffect(() => {
    reload();
  }, [reload, route]);

  // 减少这类动态：该作者动态在此列表隐藏（可恢复）；单作者页被减少时同样隐藏并给恢复入口
  const visibleRows = rows.filter((m) => !reduced.includes(momentAuthorKey(m)));

  const toggleLike = (m: MomentRow) => {
    void m9Api
      .momentLikeToggle(m.id)
      .then(() => m9Api.momentSocial(m.id))
      .then((v) => setSocials((prev) => new Map(prev).set(m.id, v)))
      .catch(() => setToast("点赞没成功，再试一次"));
  };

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
              return (
                <LongPressable
                  key={m.id}
                  className="moment-card"
                  testId={`moment-list-${m.id}`}
                  nested
                  onClick={() => navigate(`/moment/${m.id}`)}
                  onLongPress={() => setMenuFor(m)}
                >
                  <div className="moment-card__head">
                    <Avatar src={m.authorAvatar} name={m.authorName} size={40} />
                    <div className="moment-card__who">
                      <span className="moment-card__name">{authorDisplay(m, authorMap)}</span>
                      <span className="moment-card__time">
                        {new Date(m.createdAt).toLocaleDateString("zh-CN")}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="icon-button moment-card__more"
                      aria-label="动态操作"
                      data-testid={`moment-list-more-${m.id}`}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        setMenuFor(m);
                      }}
                    >
                      <Icon name="more-horizontal" size={20} />
                    </button>
                  </div>
                  {m.content ? <p className="moment-card__text">{m.content}</p> : null}
                  {(m.thumbs.length ? m.thumbs : m.images).length > 0 ? (
                    // 审计⑪：列表用缩略图渲染；点图全屏预览大图（不进详情）
                    <div className={`moment-grid moment-grid--${Math.min((m.thumbs.length ? m.thumbs : m.images).length, 9)}`}>
                      {(m.thumbs.length ? m.thumbs : m.images).slice(0, 9).map((img, i) => (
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
                  <div className="moment-card__meta">
                    {m.location ? (
                      <span className="moment-card__location">
                        <Icon name="map-pin" size={13} /> <span>{m.location}</span>
                      </span>
                    ) : null}
                    {m.visibility === "private" ? <span className="tag-chip">仅自己</span> : null}
                    <button
                      type="button"
                      className={`ghost-button moment-like${social?.likedByMe ? " moment-like--on" : ""}`}
                      data-testid={`moment-list-like-${m.id}`}
                      aria-pressed={!!social?.likedByMe}
                      aria-label={social?.likedByMe ? "取消点赞" : "点赞"}
                      style={social?.likedByMe ? { color: "var(--danger)", fontWeight: 600 } : undefined}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleLike(m);
                      }}
                    >
                      <Icon name="heart" size={16} /> {social?.likeCount ?? 0}
                    </button>
                    <button type="button" className="moment-card__detail" data-testid={`moment-list-detail-${m.id}`} onClick={(e) => { e.stopPropagation(); navigate(`/moment/${m.id}`); }}>详情</button>
                  </div>
                </LongPressable>
              );
            })}
          </div>
        )}
      </div>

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
        <Sheet onClose={() => setConfirmDelete(null)} closeOnMask={false} title={<>删除这条动态？</>}>
          <p className="form-error">删除后不可恢复。</p>
          <div className="form-actions">
            <button type="button" className="ghost-button" onClick={() => setConfirmDelete(null)}>
              取消
            </button>
            <button
              type="button"
              className="danger-button"
              data-testid="moment-list-delete-confirm"
              onClick={() => {
                const target = confirmDelete;
                setConfirmDelete(null);
                void socialApi
                  .momentDelete(target.id)
                  .then(() => reload())
                  .catch(() => setToast("删除没成功，再试一次"));
              }}
            >
              确认删除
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
