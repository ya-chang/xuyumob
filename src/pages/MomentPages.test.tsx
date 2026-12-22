import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MomentDetailPage, MomentListPage, reducedAuthors } from "./MomentPages";

const socialApiMock = vi.hoisted(() => ({
  momentGet: vi.fn(),
  momentList: vi.fn(),
  momentDelete: vi.fn().mockResolvedValue(true),
  momentSave: vi.fn(),
  meProfileGet: vi.fn().mockResolvedValue({ name: "我", avatar: null, signature: "" }),
}));
const m9ApiMock = vi.hoisted(() => ({
  momentCommentList: vi.fn().mockResolvedValue([]),
  momentCommentAdd: vi.fn(),
  momentCommentDelete: vi.fn().mockResolvedValue(true),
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
    onLongPress,
    testId,
  }: {
    children: React.ReactNode;
    onClick: () => void;
    onLongPress?: () => void;
    testId?: string;
  }) => (
    <div data-testid={testId} onClick={onClick}>
      {children}
      <button type="button" data-testid={`${testId}-longpress`} onClick={(e) => { e.stopPropagation(); onLongPress?.(); }}>
        长按
      </button>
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
      likers: [
        { kind: "friend", friendId: "f2", name: "小暖", avatar: null },
        { kind: "friend", friendId: "f3", name: "阿澈", avatar: null },
        { kind: "friend", friendId: "f4", name: "林晚", avatar: null },
      ],
    });
    m9ApiMock.momentCommentList.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("详情：微信式··浮动条点赞/取消、互动区点赞行、底部评论条发送追加，⋯抽屉含复制/减少这类/删除", async () => {
    render(<MomentDetailPage momentId="m1" />);
    // 互动区点赞行：后端 likers 真名名单（1.0.14），不再「N人点赞」
    const likes = await screen.findByTestId("moment-likes-m1");
    expect(likes.textContent).toContain("小暖，阿澈，林晚");
    // 点 ·· 左侧滑出深色浮动条，点赞后变取消
    fireEvent.click(screen.getByTestId("moment-dots"));
    const like = await screen.findByTestId("moment-like");
    expect(like.textContent).toContain("赞");
    expect(like.getAttribute("aria-pressed")).toBe("false");
    m9ApiMock.momentSocial.mockResolvedValue({
      commentCount: 0, likeCount: 4, likedByMe: true, visibility: "all",
      likers: [
        { kind: "friend", friendId: "f2", name: "小暖", avatar: null },
        { kind: "friend", friendId: "f3", name: "阿澈", avatar: null },
        { kind: "friend", friendId: "f4", name: "林晚", avatar: null },
        { kind: "me", friendId: null, name: "我", avatar: null },
      ],
    });
    fireEvent.click(like);
    await waitFor(() => expect(m9ApiMock.momentLikeToggle).toHaveBeenCalledWith("m1"));
    await waitFor(() => expect(screen.getByTestId("moment-likes-m1").textContent).toContain("小暖，阿澈，林晚，我"));
    fireEvent.click(screen.getByTestId("moment-dots"));
    expect((await screen.findByTestId("moment-like")).textContent).toContain("取消");
    expect(screen.getByTestId("moment-like").getAttribute("aria-pressed")).toBe("true");

    // 浮动条点评论 → 底部评论条（placeholder 评论）→ 发送后追加到互动区
    const created = {
      id: "c1", momentId: "m1", authorKind: "me", authorFriendId: null,
      authorName: "我", content: "好看", createdAt: Date.now(),
    };
    m9ApiMock.momentCommentAdd.mockResolvedValue(created);
    m9ApiMock.momentCommentList.mockResolvedValue([created]);
    fireEvent.click(screen.getByTestId("moment-comment-btn"));
    const input = await screen.findByTestId("moment-comment-text");
    expect(input.getAttribute("placeholder")).toBe("评论");
    fireEvent.change(input, { target: { value: "好看" } });
    fireEvent.click(screen.getByTestId("moment-comment-send"));
    await waitFor(() => expect(m9ApiMock.momentCommentAdd).toHaveBeenCalledWith("m1", "好看", null));
    expect((await screen.findByTestId("moment-comment-c1")).textContent).toContain("我: 好看");
    // 点评论回复：placeholder 变「回复 昵称」
    fireEvent.click(screen.getByTestId("moment-comment-c1"));
    const replyInput = await screen.findByTestId("moment-comment-text");
    expect(replyInput.getAttribute("placeholder")).toBe("回复 我");
    // 回复发送带 reply_to 对象落库（1.0.14），互动区显「我 回复 我」
    const replied = { ...created, id: "c2", content: "同感", replyToKind: "me", replyToFriendId: null, replyToName: "我" };
    m9ApiMock.momentCommentAdd.mockResolvedValue(replied);
    m9ApiMock.momentCommentList.mockResolvedValue([created, replied]);
    fireEvent.change(replyInput, { target: { value: "同感" } });
    fireEvent.click(screen.getByTestId("moment-comment-send"));
    await waitFor(() => expect(m9ApiMock.momentCommentAdd).toHaveBeenCalledWith(
      "m1", "同感", { kind: "me", friendId: null, name: "我" },
    ));
    expect((await screen.findByTestId("moment-comment-c2")).textContent).toContain("我 回复 我: 同感");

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

  it("列表：微信式··浮动条点赞/点图预览/长按减少这类后隐藏且可恢复", async () => {
    render(<MomentListPage author="f1" />);
    expect((await screen.findByTestId("moment-list-likes-m1")).textContent).toContain("小暖，阿澈，林晚");
    fireEvent.click(screen.getByTestId("moment-list-dots-m1"));
    const like = await screen.findByTestId("moment-list-like-m1");
    expect(like.textContent).toContain("赞");
    fireEvent.click(like);
    await waitFor(() => expect(m9ApiMock.momentLikeToggle).toHaveBeenCalledWith("m1"));

    fireEvent.click(screen.getByTestId("moment-list-img-m1-1"));
    expect(await screen.findByTestId("moment-preview")).toBeTruthy();
    expect(screen.getByTestId("moment-preview-counter").textContent).toContain("2 / 2");
    fireEvent.click(screen.getByTestId("moment-preview-close"));

    fireEvent.click(screen.getByTestId("moment-list-m1-longpress"));
    fireEvent.click(await screen.findByTestId("moment-list-action-reduce"));
    await waitFor(() => expect(screen.queryByTestId("moment-list-m1")).toBeNull());
    expect(reducedAuthors()).toEqual(["f1"]);
    fireEvent.click(screen.getByTestId("moment-reduced-restore"));
    expect(await screen.findByTestId("moment-list-m1")).toBeTruthy();
    expect(reducedAuthors()).toEqual([]);
  });
});
