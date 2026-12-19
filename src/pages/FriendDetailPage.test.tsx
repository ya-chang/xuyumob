import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FriendDetailPage } from "./FriendDetailPage";

// M3 审计①回归：P06 ··· 菜单可开，清空记录/删除朋友两项可达（M2 修复后补断言）。
const mocks = vi.hoisted(() => ({
  friendGet: vi.fn(),
  providerList: vi.fn(),
  friendDelete: vi.fn(),
  conversationSetFlags: vi.fn(),
}));

vi.mock("../lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/api")>();
  return {
    ...orig,
    api: mocks,
    socialApi: {
      ...orig.socialApi,
      relationStats: vi.fn().mockResolvedValue({
        daysSinceMet: 1,
        messageCount: 0,
        memoryCount: 0,
        totalTokens: 0,
      }),
      conversationClear: vi.fn().mockResolvedValue(0),
      conversationSetFlags: mocks.conversationSetFlags,
    },
  };
});

const FULL = {
  id: "f1",
  name: "小雨",
  remark: null,
  avatarPath: null,
  coverPath: null,
  signature: "晴天见",
  gender: "",
  age: null,
  birthday: null,
  region: null,
  tags: [],
  groupName: null,
  persona: JSON.stringify({ mode: "structured", fields: { personality: "温柔" } }),
  schedule: JSON.stringify({ start: "08:00", end: "22:00" }),
  modelBinding: null,
  createdAt: Date.now() - 86400000,
  updatedAt: Date.now(),
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.friendGet.mockResolvedValue({ full: FULL, lorebook: [], modelBinding: null });
  mocks.providerList.mockResolvedValue([]);
});

afterEach(cleanup);

describe("P06 ··· 菜单（M3 审计①回归）", () => {
  it("点 ··· 打开菜单，清空会话与删除朋友两项可达", async () => {
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");

    await userEvent.click(screen.getByTestId("p06-more"));
    const clearBtn = await screen.findByTestId("p06-menu-clear");
    const deleteBtn = await screen.findByTestId("p06-menu-delete");
    expect(clearBtn).toBeTruthy();
    expect(deleteBtn).toBeTruthy();

    // 点清空会话 → 弹二次确认（三级文案分明）
    await userEvent.click(clearBtn);
    await waitFor(() => {
      const dialog = document.querySelector(".sheet-mask .sheet");
      expect(dialog?.textContent ?? "").toContain("清空");
    });
  });
});
