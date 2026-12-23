import type { ReactElement } from "react";

/**
 * 同构骨架（1.0.19）：每个模块/页面按真实布局占位，数据到原位替换，
 * 不再全站共用「头像+双灰条」一种形状（动态闪成列表、我的闪成行组即乱闪）。
 * 显形时机不在这里管：Tab/页内靠 CSS 150ms 延迟、二级页 lazy fallback
 * 靠 SecondaryPage 逻辑延迟；缓存先渲染的页面根本不会挂骨架。
 */
export type PageSkeletonVariant =
  | "messages"
  | "contacts"
  | "moments"
  | "me"
  | "chat"
  | "friend-detail"
  | "friend-form"
  | "moment-detail"
  | "moment-publish"
  | "me-edit"
  | "appearance"
  | "plugins"
  | "provider"
  | "backup"
  | "settings"
  | "about"
  | "onboarding"
  | "list";

function Line({ w = "42%", h = 12, part }: { w?: string; h?: number; part?: string }): ReactElement {
  return <span className="iso-sk__line" style={{ width: w, height: h }} data-skeleton-part={part} />;
}

function Avatar({ size = 48, radius = 14, part = "avatar" }: { size?: number; radius?: number; part?: string }): ReactElement {
  return (
    <span
      className="iso-sk__avatar"
      style={{ width: size, height: size, borderRadius: radius }}
      data-skeleton-part={part}
    />
  );
}

/** 会话/朋友行：头像 + 名字/摘要双行（+右侧时间列） */
function PersonRow({ meta = false }: { meta?: boolean }): ReactElement {
  return (
    <div className="iso-sk__person-row" data-skeleton-part="person-row">
      <Avatar />
      <span className="iso-sk__lines">
        <Line w="38%" h={14} part="name" />
        <Line w="72%" part="preview" />
      </span>
      {meta ? (
        <span className="iso-sk__meta">
          <Line w="34px" h={10} part="time" />
          <span className="iso-sk__badge" data-skeleton-part="badge" />
        </span>
      ) : null}
    </div>
  );
}

/** 设置/服务商行：标题+副标题双行，右侧开关/徽标/箭头占位 */
function SettingRow({ tail = "chevron" }: { tail?: "chevron" | "switch" | "badge" | "none" }): ReactElement {
  return (
    <div className="iso-sk__setting-row" data-skeleton-part="setting-row">
      <span className="iso-sk__lines">
        <Line w="44%" h={14} part="row-title" />
        <Line w="68%" part="row-meta" />
      </span>
      {tail === "switch" ? <span className="iso-sk__switch" data-skeleton-part="switch" /> : null}
      {tail === "badge" ? <span className="iso-sk__pill" data-skeleton-part="pill" /> : null}
      {tail === "chevron" ? <span className="iso-sk__chevron" data-skeleton-part="chevron" /> : null}
    </div>
  );
}

function Segmented({ items = 3 }: { items?: number }): ReactElement {
  return (
    <div className="iso-sk__segmented" data-skeleton-part="segmented">
      {Array.from({ length: items }, (_, i) => (
        <span key={i} className={`iso-sk__segment${i === 0 ? " is-active" : ""}`} />
      ))}
    </div>
  );
}

function Field({ tall = false }: { tall?: boolean }): ReactElement {
  return (
    <div className="iso-sk__field" data-skeleton-part="field">
      <Line w="24%" part="field-label" />
      <span className={`iso-sk__input${tall ? " iso-sk__input--tall" : ""}`} data-skeleton-part="input" />
    </div>
  );
}

/** 动态条目：40 头像 + 昵称/正文/图片格/底部时间+·· */
function MomentCardSkeleton({ detail = false }: { detail?: boolean }): ReactElement {
  return (
    <div className="iso-sk__moment" data-skeleton-part="moment-card">
      <Avatar size={40} radius={6} />
      <span className="iso-sk__moment-body">
        <Line w="30%" h={14} part="moment-name" />
        <Line w="92%" part="moment-text" />
        <Line w="64%" part="moment-text" />
        <span className="iso-sk__moment-grid" data-skeleton-part="moment-grid">
          <span /><span /><span />
        </span>
        <span className="iso-sk__moment-foot">
          <Line w="18%" h={10} part="moment-time" />
          <span className="iso-sk__dots" data-skeleton-part="moment-dots" />
        </span>
        {detail ? <span className="iso-sk__interact" data-skeleton-part="moment-interact" /> : null}
      </span>
    </div>
  );
}

function ChatSkeleton(): ReactElement {
  return (
    <>
      <div className="iso-sk__chat-msgs" data-skeleton-part="chat-msgs">
        <div className="iso-sk__chat-row">
          <Avatar size={36} radius={10} />
          <span className="iso-sk__bubble iso-sk__bubble--other" data-skeleton-part="bubble-other" />
        </div>
        <div className="iso-sk__chat-row iso-sk__chat-row--mine">
          <span className="iso-sk__bubble iso-sk__bubble--self" data-skeleton-part="bubble-self" />
          <Avatar size={36} radius={10} />
        </div>
        <div className="iso-sk__chat-row">
          <Avatar size={36} radius={10} />
          <span className="iso-sk__bubble iso-sk__bubble--other iso-sk__bubble--short" data-skeleton-part="bubble-other" />
        </div>
      </div>
      <span className="iso-sk__composer" data-skeleton-part="composer" />
    </>
  );
}

function Body({ variant }: { variant: PageSkeletonVariant }): ReactElement {
  switch (variant) {
    case "messages":
      return (
        <div className="iso-sk__list" data-skeleton-part="conversation-list">
          {Array.from({ length: 6 }, (_, i) => <PersonRow key={i} meta />)}
        </div>
      );
    case "contacts":
      return (
        <>
          {[4, 3].map((rows, g) => (
            <div className="iso-sk__group" key={g} data-skeleton-part="contact-group">
              <Line w="18%" part="group-title" />
              {Array.from({ length: rows }, (_, i) => <PersonRow key={i} />)}
            </div>
          ))}
        </>
      );
    case "moments":
      // 封面是真实渲染（不在骨架内），骨架只占条目区
      return (
        <div className="iso-sk__moment-list" data-skeleton-part="moment-list">
          <MomentCardSkeleton />
          <MomentCardSkeleton />
        </div>
      );
    case "me":
      // 入口宫格真实渲染，骨架只占资料卡+Token 卡
      return (
        <>
          <div className="iso-sk__profile" data-skeleton-part="profile-card">
            <Avatar size={60} radius={16} />
            <span className="iso-sk__lines">
              <Line w="36%" h={16} part="profile-name" />
              <Line w="58%" part="profile-sign" />
            </span>
          </div>
          <div className="iso-sk__token" data-skeleton-part="token-card">
            <span className="iso-sk__token-head">
              <Line w="26%" part="token-title" />
              <Line w="20%" part="token-budget" />
            </span>
            <Line w="44%" h={26} part="token-big" />
            <span className="iso-sk__track" data-skeleton-part="token-track" />
            <Line w="72%" h={10} part="token-detail" />
          </div>
        </>
      );
    case "chat":
      return <ChatSkeleton />;
    case "friend-detail":
      return (
        <>
          <div className="iso-sk__detail-cover" data-skeleton-part="detail-cover">
            <span className="iso-sk__cover-media" data-skeleton-part="cover-media" />
            <span className="iso-sk__detail-body">
              <Avatar size={76} radius={20} part="detail-avatar" />
              <Line w="34%" h={18} part="detail-name" />
              <Line w="52%" part="detail-sign" />
            </span>
          </div>
          <div className="iso-sk__actions" data-skeleton-part="detail-actions">
            <span /><span />
          </div>
          <div className="iso-sk__card" data-skeleton-part="detail-rows">
            <SettingRow tail="badge" />
            <SettingRow />
            <SettingRow tail="switch" />
          </div>
        </>
      );
    case "friend-form":
      return (
        <>
          <Segmented items={3} />
          <div className="iso-sk__form-head" data-skeleton-part="form-head">
            <Avatar size={64} radius={16} />
            <span className="iso-sk__lines">
              <Line w="40%" h={14} />
              <Line w="64%" />
            </span>
          </div>
          <Field />
          <Field tall />
          <Field />
          <span className="iso-sk__button" data-skeleton-part="button" />
        </>
      );
    case "moment-detail":
      return <MomentCardSkeleton detail />;
    case "moment-publish":
      return (
        <>
          <span className="iso-sk__textarea" data-skeleton-part="publish-text" />
          <span className="iso-sk__publish-grid" data-skeleton-part="publish-grid">
            <span /><span /><span /><span />
          </span>
          <div className="iso-sk__card">
            <SettingRow />
            <SettingRow tail="switch" />
          </div>
          <span className="iso-sk__button" data-skeleton-part="button" />
        </>
      );
    case "me-edit":
      return (
        <>
          <div className="iso-sk__me-edit-head" data-skeleton-part="me-edit-head">
            <Avatar size={72} radius={20} />
            <Line w="22%" />
          </div>
          <Field />
          <Field />
          <Field tall />
          <span className="iso-sk__button" data-skeleton-part="button" />
        </>
      );
    case "appearance":
      return (
        <>
          <div className="iso-sk__preview" data-skeleton-part="theme-preview">
            <span className="iso-sk__bubble iso-sk__bubble--other" />
            <span className="iso-sk__bubble iso-sk__bubble--self" />
          </div>
          <Segmented items={3} />
          <div className="iso-sk__card">
            <SettingRow tail="badge" />
            <SettingRow tail="switch" />
            <SettingRow />
          </div>
        </>
      );
    case "plugins":
      return (
        <>
          <span className="iso-sk__search" data-skeleton-part="search" />
          <Segmented items={2} />
          <Segmented items={5} />
          <div className="iso-sk__card">
            <SettingRow tail="switch" />
            <SettingRow tail="switch" />
            <SettingRow tail="switch" />
          </div>
        </>
      );
    case "provider":
      return (
        <>
          <div className="iso-sk__card" data-skeleton-part="provider-list">
            <SettingRow tail="badge" />
            <SettingRow tail="badge" />
            <SettingRow tail="badge" />
          </div>
          <span className="iso-sk__button" data-skeleton-part="button" />
        </>
      );
    case "backup":
      return (
        <>
          <Segmented items={2} />
          <div className="iso-sk__card" data-skeleton-part="backup-rows">
            <SettingRow tail="none" />
            <SettingRow tail="none" />
            <SettingRow tail="none" />
            <SettingRow tail="none" />
          </div>
          <span className="iso-sk__button" data-skeleton-part="button" />
        </>
      );
    case "settings":
      return (
        <>
          <div className="iso-sk__card">
            <SettingRow />
            <SettingRow />
            <SettingRow />
          </div>
          <Segmented items={3} />
          <div className="iso-sk__card">
            <SettingRow tail="switch" />
            <SettingRow tail="switch" />
            <SettingRow tail="switch" />
          </div>
        </>
      );
    case "about":
      return (
        <>
          <div className="iso-sk__about-hero" data-skeleton-part="about-hero">
            <Avatar size={72} radius={20} part="about-logo" />
            <Line w="38%" h={18} part="about-name" />
            <Line w="24%" part="about-version" />
          </div>
          <div className="iso-sk__card">
            <SettingRow />
            <SettingRow />
            <SettingRow />
          </div>
        </>
      );
    case "onboarding":
      return (
        <>
          <Line w="72%" h={16} part="onboarding-line" />
          <div className="iso-sk__steps" data-skeleton-part="onboarding-steps">
            {[0, 1, 2].map((i) => (
              <div className="iso-sk__step" key={i}>
                <Avatar size={28} radius={14} part="step-num" />
                <span className="iso-sk__lines">
                  <Line w="46%" h={14} />
                  <Line w="78%" />
                </span>
              </div>
            ))}
          </div>
          <span className="iso-sk__button" data-skeleton-part="button" />
          <span className="iso-sk__button iso-sk__button--ghost" data-skeleton-part="button" />
        </>
      );
    default:
      return (
        <div className="iso-sk__card">
          <SettingRow />
          <SettingRow />
          <SettingRow />
        </div>
      );
  }
}

export function PageSkeleton({
  variant,
  testId,
  className = "",
}: {
  variant: PageSkeletonVariant;
  testId?: string;
  className?: string;
}): ReactElement {
  return (
    <div
      className={`page-skeleton iso-skeleton iso-skeleton--${variant} ${className}`.trim()}
      data-testid={testId}
      data-skeleton-shape={variant}
      role="status"
      aria-label="加载中"
      aria-busy="true"
    >
      <div aria-hidden="true" className="iso-sk__body">
        <Body variant={variant} />
      </div>
    </div>
  );
}

/** 二级页 pageId → 同构骨架形状（与 SecondaryPage 分发一一对应） */
export function skeletonVariantForPage(pageId: string): PageSkeletonVariant {
  switch (pageId) {
    case "P05": return "chat";
    case "P06": return "friend-detail";
    case "P07":
    case "P08": return "friend-form";
    case "P09":
    case "P03L": return "moment-detail";
    case "P09P": return "moment-publish";
    case "P04E": return "me-edit";
    case "P10": return "appearance";
    case "P11": return "plugins";
    case "P12": return "provider";
    case "P13": return "backup";
    case "P14": return "settings";
    case "P15": return "about";
    case "P00": return "onboarding";
    default: return "list";
  }
}
