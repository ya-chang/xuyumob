import { Sheet } from "../components/Sheet";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/ShellParts";
import { api, socialApi, type FriendListItem, type MomentRow } from "../lib/api";
import { compressImage } from "../lib/image";
import { goBack, navigate, useNav } from "../lib/router";
import { Avatar } from "./TabPages";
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
      };
    }
  } catch {
    // 忽略坏草稿
  }
  return { content: "", images: [], location: "", authorFriendId: null };
}

// ---------------------------------------------------------------------------
// P09 发布动态（M2-4C：身份切换 / 草稿 / 防连点 / 返回拦截）
// ---------------------------------------------------------------------------

export function MomentPublishPage(): ReactElement {
  const [friends, setFriends] = useState<FriendListItem[]>([]);
  const [draft, setDraft] = useState<Draft>(loadDraft);
  const [publishing, setPublishing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [confirmLeave, setConfirmLeave] = useState(false);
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
    if (!files) return;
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
  };

  const publish = useCallback(async () => {
    if (publishing) return; // 防连点（M2-4C）
    if (!draft.content.trim() && draft.images.length === 0) {
      setToast("写点什么或加张图吧");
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
      );
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        // 忽略
      }
      setToast("已发布");
      setTimeout(() => navigate("/moments"), 400);
    } catch (e) {
      setToast(String(e));
      setPublishing(false);
    }
  }, [draft, publishing]);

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
            disabled={publishing}
            onClick={() => void publish()}
            data-testid="moment-publish-btn"
          >
            {publishing ? "发表中…" : "发表"}
          </button>
        }
      />
      <div className="page-scroll">
        {/* 身份切换（M2-4C：我 / 朋友代发） */}
        <div className="identity-switch" data-testid="moment-identity">
          <button
            type="button"
            className={`identity-chip ${draft.authorFriendId ? "" : "identity-chip--active"}`}
            onClick={() => setDraft((d) => ({ ...d, authorFriendId: null }))}
          >
            我
          </button>
          {friends.map((f) => (
            <button
              type="button"
              key={f.id}
              className={`identity-chip ${draft.authorFriendId === f.id ? "identity-chip--active" : ""}`}
              data-testid={`moment-identity-${f.id}`}
              onClick={() => setDraft((d) => ({ ...d, authorFriendId: f.id }))}
            >
              {displayName(f)}
            </button>
          ))}
        </div>

        <textarea
          className="moment-editor"
          placeholder="记录一段日常…"
          value={draft.content}
          onChange={(e) => setDraft((d) => ({ ...d, content: e.target.value }))}
          data-testid="moment-content"
        />

        <div className="moment-grid moment-grid--editable">
          {draft.images.map((img, i) => (
            <div className="moment-grid__cell" key={i}>
              <img src={img.thumb} alt="" className="moment-grid__img" onError={hideBrokenImg} />
              <button
                type="button"
                className="moment-grid__remove"
                aria-label="移除图片"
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
                  aria-label="左移"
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
                  aria-label="右移"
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

        {/* 插件宿主：动态发布区槽 */}
        <PluginSlot id="moments.compose" />

        <label className="moment-location">
          <Icon name="map-pin" size={16} />
          <input
            type="text"
            placeholder="地点（可选）"
            value={draft.location}
            onChange={(e) => setDraft((d) => ({ ...d, location: e.target.value }))}
            data-testid="moment-location"
          />
        </label>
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

export function MomentDetailPage({ momentId }: { parentTab?: string; momentId: string }): ReactElement {
  const [moment, setMoment] = useState<MomentRow | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [preview, setPreview] = useState<number | null>(null);
  const touchX = useRef<number | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const authorMap = useAuthorMap();

  useEffect(() => {
    void socialApi.momentGet(momentId).then(setMoment).catch(() => undefined);
  }, [momentId]);

  return (
    <section className="secondary-page" data-testid="moment-detail-page">
      <PageHeader title="动态详情" onBack={() => goBack("moments")} testId="moment-detail-header" />
      <div className="page-scroll">
        {moment ? (
          <article className="moment-card moment-card--detail" data-testid="moment-detail-card">
            <div className="moment-card__head">
              <Avatar src={moment.authorAvatar} name={authorDisplay(moment, authorMap)} size={40} />
              <div className="moment-card__who">
                <span className="moment-card__name">{authorDisplay(moment, authorMap)}</span>
                <span className="moment-card__time">
                  {new Date(moment.createdAt).toLocaleString("zh-CN")}
                </span>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label="删除动态"
                data-testid="moment-detail-delete"
                onClick={() => setConfirmDelete(true)}
              >
                <Icon name="trash" size={18} />
              </button>
            </div>
            {moment.content ? <p className="moment-card__text">{moment.content}</p> : null}
            {moment.images.length > 0 ? (
              <div className={`moment-grid moment-grid--${Math.min(moment.images.length, 9)}`}>
                {moment.images.map((img, i) => (
                  <img
                    key={i}
                    src={img}
                    alt=""
                    className="moment-grid__img"
                    data-testid={`moment-img-${i}`}
                    onClick={() => setPreview(i)}
                  />
                ))}
              </div>
            ) : null}
            {moment.location ? (
              <p className="moment-card__location">
                <Icon name="map-pin" size={13} /> {moment.location}
              </p>
            ) : null}
            <div className="detail-actions">
              <button
                type="button"
                className="ghost-button"
                data-testid="moment-copy-text"
                onClick={() => {
                  void navigator.clipboard?.writeText(moment.content).catch(() => undefined);
                  setToast("已复制文字");
                }}
              >
                复制文字
              </button>
            </div>
          </article>
        ) : (
          <div className="state-card">加载中…</div>
        )}
      </div>

      {/* 图片预览（点开可触摸左右滑，M3 审计⑪） */}
      {preview != null && moment ? (
        <div
          className="moment-preview"
          data-testid="moment-preview"
          onClick={() => setPreview(null)}
          onTouchStart={(e) => {
            touchX.current = e.touches[0]?.clientX ?? null;
          }}
          onTouchEnd={(e) => {
            const start = touchX.current;
            touchX.current = null;
            if (start == null) return;
            const delta = (e.changedTouches[0]?.clientX ?? 0) - start;
            if (Math.abs(delta) < 40) return; // 点按交给 onClick 关闭
            if (delta > 0) setPreview((p) => (p != null ? Math.max(0, p - 1) : p));
            else setPreview((p) => (p != null ? Math.min(moment.images.length - 1, p + 1) : p));
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") setPreview((p) => (p != null ? Math.max(0, p - 1) : p));
            if (e.key === "ArrowRight")
              setPreview((p) => (p != null ? Math.min(moment.images.length - 1, p + 1) : p));
          }}
          role="dialog"
          aria-label="图片预览"
        >
          <img src={moment.images[preview]} alt="" onError={hideBrokenImg} />
          <div className="moment-preview__nav">
            <button
              type="button"
              aria-label="上一张"
              data-testid="moment-preview-prev"
              disabled={preview <= 0}
              onClick={(e) => {
                e.stopPropagation();
                setPreview((p) => (p != null ? Math.max(0, p - 1) : p));
              }}
            >
              上一张
            </button>
            <span className="moment-preview__counter">
              {preview + 1}/{moment.images.length}
            </span>
            <button
              type="button"
              aria-label="下一张"
              data-testid="moment-preview-next"
              disabled={preview >= moment.images.length - 1}
              onClick={(e) => {
                e.stopPropagation();
                setPreview((p) => (p != null ? Math.min(moment.images.length - 1, p + 1) : p));
              }}
            >
              下一张
            </button>
            <button
              type="button"
              aria-label="关闭预览"
              onClick={(e) => {
                e.stopPropagation();
                setPreview(null);
              }}
            >
              关闭
            </button>
          </div>
        </div>
      ) : null}

      {toast ? (
        <div className="toast" role="status" data-testid="moment-detail-toast">
          {toast}
        </div>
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
                data-testid="moment-delete-confirm"
                onClick={() => {
                  void socialApi.momentDelete(moment.id).then(() => goBack("moments"));
                }}
              >
                确认删除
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
  const authorMap = useAuthorMap();

  useEffect(() => {
    const key = author || "me";
    void socialApi
      .momentList(key, 50)
      .then((list) => {
        setRows(list);
        setLoaded(true);
      })
      .catch(() => setLoaded(true));
  }, [author, route]);

  return (
    <section className="secondary-page" data-testid="moment-list-page">
      <PageHeader
        title={author && author !== "me" ? `${authorMap.get(author) ? displayName(authorMap.get(author)!) : "她"}的动态` : "我的动态"}
        onBack={() => goBack("me")}
        testId="moment-list-header"
      />
      <div className="page-scroll">
        {loaded && rows.length === 0 ? (
          <div className="state-card" data-testid="moment-list-empty">
            <Icon name="image" size={28} />
            <p>还没有动态</p>
          </div>
        ) : (
          <div className="moment-list">
            {rows.map((m) => (
              <article key={m.id} className="moment-card" onClick={() => navigate(`/moment/${m.id}`)}>
                <div className="moment-card__head">
                  <Avatar src={m.authorAvatar} name={authorDisplay(m, authorMap)} size={38} />
                  <div className="moment-card__who">
                    <span className="moment-card__name">{authorDisplay(m, authorMap)}</span>
                    <span className="moment-card__time">
                      {new Date(m.createdAt).toLocaleDateString("zh-CN")}
                    </span>
                  </div>
                </div>
                {m.content ? <p className="moment-card__text">{m.content}</p> : null}
                {(m.thumbs.length ? m.thumbs : m.images).length > 0 ? (
                  // 审计⑪：列表用缩略图渲染（thumbs），不全量读回大图
                  <div className={`moment-grid moment-grid--${Math.min((m.thumbs.length ? m.thumbs : m.images).length, 9)}`}>
                    {(m.thumbs.length ? m.thumbs : m.images).slice(0, 9).map((img, i) => (
                      <img key={i} src={img} alt="" className="moment-grid__img" onError={hideBrokenImg} />
                    ))}
                  </div>
                ) : null}
              </article>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
