import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { PageSkeleton, skeletonVariantForPage, type PageSkeletonVariant } from "./PageSkeleton";

afterEach(() => cleanup());

function parts(variant: PageSkeletonVariant): string[] {
  const { container } = render(<PageSkeleton variant={variant} testId="sk" />);
  const root = container.querySelector('[data-testid="sk"]');
  expect(root?.getAttribute("data-skeleton-shape")).toBe(variant);
  return Array.from(container.querySelectorAll("[data-skeleton-part]")).map(
    (el) => el.getAttribute("data-skeleton-part") as string,
  );
}

describe("同构骨架：每模块/页面各自形状", () => {
  it("四 Tab 形状互不相同且对应真实布局", () => {
    const messages = parts("messages"); cleanup();
    const contacts = parts("contacts"); cleanup();
    const moments = parts("moments"); cleanup();
    const me = parts("me");
    expect(messages).toContain("conversation-list");
    expect(messages).toContain("badge"); // 未读位
    expect(contacts).toContain("group-title");
    expect(contacts).not.toContain("badge");
    expect(moments).toContain("moment-card");
    expect(moments).toContain("moment-grid");
    expect(moments).toContain("moment-dots");
    expect(moments).not.toContain("person-row"); // 动态不再闪成列表行
    expect(me).toContain("profile-card");
    expect(me).toContain("token-card");
    expect(me).toContain("token-track");
    expect(me).not.toContain("person-row");
  });

  it("聊天/朋友详情/动态详情同构", () => {
    const chat = parts("chat"); cleanup();
    expect(chat).toContain("bubble-other");
    expect(chat).toContain("bubble-self");
    expect(chat).toContain("composer");
    const detail = parts("friend-detail"); cleanup();
    expect(detail).toContain("cover-media");
    expect(detail).toContain("detail-avatar");
    expect(detail).toContain("detail-actions");
    const moment = parts("moment-detail");
    expect(moment).toContain("moment-interact");
  });

  it("二级页 pageId 映射齐全", () => {
    expect(skeletonVariantForPage("P05")).toBe("chat");
    expect(skeletonVariantForPage("P06")).toBe("friend-detail");
    expect(skeletonVariantForPage("P07")).toBe("friend-form");
    expect(skeletonVariantForPage("P08")).toBe("friend-form");
    expect(skeletonVariantForPage("P09")).toBe("moment-detail");
    expect(skeletonVariantForPage("P03L")).toBe("moment-detail");
    expect(skeletonVariantForPage("P09P")).toBe("moment-publish");
    expect(skeletonVariantForPage("P04E")).toBe("me-edit");
    expect(skeletonVariantForPage("P10")).toBe("appearance");
    expect(skeletonVariantForPage("P11")).toBe("plugins");
    expect(skeletonVariantForPage("P12")).toBe("provider");
    expect(skeletonVariantForPage("P13")).toBe("backup");
    expect(skeletonVariantForPage("P14")).toBe("settings");
    expect(skeletonVariantForPage("P15")).toBe("about");
    expect(skeletonVariantForPage("P00")).toBe("onboarding");
  });
});
