import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MomentDetailPage, MomentListPage, reducedAuthors } from "./MomentPages";

const socialApiMock = vi.hoisted(() => ({
  momentGet: vi.fn(),
  momentList: vi.fn(),
  momentDelete: vi.fn().mockResolvedValue(true),
  momentSave: vi.fn(),
}));
const m9ApiMock = vi.hoisted(() => ({
  momentCommentList: vi.fn().mockResolvedValue([]),
  momentCommentAdd: vi.fn(),
  momentCommentDelete: vi.fn(),
  momentLikeToggle: vi.fn().mockResolvedValue(true),
  momentSocial: vi.fn(),
}));

vi.mock("../lib/api", () => ({
  api: { friendList: vi.fn().mockResolvedValue([]) },
  socialApi: socialApiMock,
  m9Api: m9ApiMock,
}));
vi.mock("../lib/router", () => ({
  registerBackInterceptor: () => () => undefined,
  suppressNextPopstate: vi.fn(),
  setLeaveGuard: vi.fn(),
  forceLeave: vi.fn(),
  goBack: vi.fn(),
  navigate: vi.fn(),
  useNav: () => ({ route: { kind: "secondary" } }),
}));
vi.mock("./TabPages", () => ({
  Avatar: ({ name }: { name: string }) => <span>{name}</span>,
  LongPressable: ({
    children,
    onClick,
    testId,
  }: {
    children: React.ReactNode;
    onClick: () => void;
    testId?: string;
  }) => (
    <div data-testid={testId} onClick={onClick}>
      {children}
    </div>
  ),
}));

const moment = {
  id: "m1",
  authorFriendId: "f1",
  authorName: "小雨",
  authorAvatar: null,
  content: "海边日落",
  images: ["data:image/png;base64,aaa", "data:image/png;base64,bbb"],
  thumbs: ["data:image/png;base64,aaa", "data:image/png;base64,bbb"],
  location: "海边",
  visibility: "all",
  createdAt: Date.now(),
};

describe("MomentPages 批次A", () => {
  beforeEach(() => {
    localStorage.clear();
    socialApiMock.momentGet.mockResolvedValue(moment);
    socialApiMock.momentList.mockResolvedValue([moment]);
    m9ApiMock.momentSocial.mockResolvedValue({
      commentCount: 0,
      likeCount: 3,
      likedByMe: false,
      visibility: "all",
    });
    m9ApiMock.momentCommentList.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("详情：点赞心形+计数可切换，⋯抽屉含复制/减少这类/删除", async () => {
    render(<MomentDetailPage momentId="m1" />);
    const like = await screen.findByTestId("moment-like");
    await waitFor(() => expect(like.textContent).toContain("3"));
    expect(like.getAttribute("aria-pressed")).toBe("false");
    m9ApiMock.momentSocial.mockResolvedValue({
      commentCount: 0, likeCount: 4, likedByMe: true, visibility: "all",
    });
    fireEvent.click(like);
    await waitFor(() => expect(m9ApiMock.momentLikeToggle).toHaveBeenCalledWith("m1"));
    await waitFor(() => expect(screen.getByTestId("moment-like").getAttribute("aria-pressed")).toBe("true"));

    fireEvent.click(screen.getByTestId("moment-detail-more"));
    expect(await screen.findByTestId("moment-actions")).toBeTruthy();
    expect(screen.getByTestId("moment-action-copy")).toBeTruthy();
    expect(screen.getByTestId("moment-detail-delete")).toBeTruthy();
    fireEvent.click(screen.getByTestId("moment-action-reduce"));
    expect(reducedAuthors()).toEqual(["f1"]);
    await waitFor(() => expect(screen.getByTestId("moment-detail-toast").textContent).toContain("已减少这类动态"));
  });

  it("详情：图片全屏预览计数/翻页/关闭", async () => {
    render(<MomentDetailPage momentId="m1" />);
    fireEvent.click(await screen.findByTestId("moment-img-0"));
    expect(await screen.findByTestId("moment-preview")).toBeTruthy();
    expect(screen.getByTestId("moment-preview-counter").textContent).toContain("1 / 2");
    fireEvent.click(screen.getByTestId("moment-preview-next"));
    expect(screen.getByTestId("moment-preview-counter").textContent).toContain("2 / 2");
    fireEvent.click(screen.getByTestId("moment-preview-close"));
    await waitFor(() => expect(screen.queryByTestId("moment-preview")).toBeNull());
  });

  it("列表：点赞/点图预览/⋯减少这类后隐藏且可恢复", async () => {
    render(<MomentListPage author="f1" />);
    const like = await screen.findByTestId("moment-list-like-m1");
    await waitFor(() => expect(like.textContent).toContain("3"));
    fireEvent.click(like);
    await waitFor(() => expect(m9ApiMock.momentLikeToggle).toHaveBeenCalledWith("m1"));

    fireEvent.click(screen.getByTestId("moment-list-img-m1-1"));
    expect(await screen.findByTestId("moment-preview")).toBeTruthy();
    expect(screen.getByTestId("moment-preview-counter").textContent).toContain("2 / 2");
    fireEvent.click(screen.getByTestId("moment-preview-close"));

    fireEvent.click(screen.getByTestId("moment-list-more-m1"));
    fireEvent.click(await screen.findByTestId("moment-list-action-reduce"));
    await waitFor(() => expect(screen.queryByTestId("moment-list-m1")).toBeNull());
    expect(reducedAuthors()).toEqual(["f1"]);
    fireEvent.click(screen.getByTestId("moment-reduced-restore"));
    expect(await screen.findByTestId("moment-list-m1")).toBeTruthy();
    expect(reducedAuthors()).toEqual([]);
  });
});
