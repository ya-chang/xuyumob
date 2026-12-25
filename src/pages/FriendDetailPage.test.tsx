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
  friendSetGroup: vi.fn(),
  friendList: vi.fn(),
  charaExport: vi.fn(),
  charaExportScan: vi.fn(),
  settingGet: vi.fn(),
  memoryEntryUpdate: vi.fn(),
  memoryEntryDelete: vi.fn(),
}));

vi.mock("../lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/api")>();
  return {
    ...orig,
    api: mocks,
    m9Api: {
      ...orig.m9Api,
      memoryStats: vi.fn().mockResolvedValue({
        anchorCount: 1, activeCount: 1, ephemeralCount: 1, summaryCount: 2, lastInjectTokens: 548,
      }),
      memoryEntries: vi.fn().mockResolvedValue([
        { id: "a1", layer: 0, content: "喜欢旧书店", category: "anchor", importance: 1, createdAt: 1, srcIds: [], sources: [] },
        {
          id: "b1", layer: 1, content: "周末去拿书", category: "fact", importance: 0.5, createdAt: 2,
          srcIds: [7, 99],
          sources: [{ id: 7, role: "user", snippet: "周末去旧书店拿那本绝版书", ts: Date.now() }],
        },
        { id: "c1", layer: 2, content: "有点困", category: "state", importance: 0.3, createdAt: 3, srcIds: [8], sources: [] },
      ]),
      memoryAnchorAdd: vi.fn().mockResolvedValue("a2"),
      memoryAnchorDelete: vi.fn().mockResolvedValue(true),
      memoryEntryUpdate: mocks.memoryEntryUpdate,
      memoryEntryDelete: mocks.memoryEntryDelete,
      memoryAnchorClear: vi.fn().mockResolvedValue(1),
      friendPackEstimate: vi.fn().mockResolvedValue(null),
      friendPackScan: vi.fn().mockResolvedValue({ findings: [], total: 0, truncated: false }),
    },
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
  localStorage.clear();
  mocks.friendSetGroup.mockResolvedValue(1);
  mocks.friendList.mockResolvedValue([]);
  mocks.friendGet.mockResolvedValue({ full: FULL, lorebook: [], modelBinding: null });
  mocks.providerList.mockResolvedValue([]);
  mocks.charaExport.mockResolvedValue('{"spec":"chara_card_v2"}');
  mocks.charaExportScan.mockResolvedValue({ findings: [], total: 0, truncated: false });
  mocks.settingGet.mockResolvedValue(null); // memory.token_budget 未设置 → 默认 600
  mocks.memoryEntryUpdate.mockResolvedValue(true);
  mocks.memoryEntryDelete.mockResolvedValue(true);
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

describe("P06 定版：备注优先 / 状态点 / 作息总开关 / 记忆 / 导出数据", () => {
  it("标题显示备注、网名小字、无可见状态文字", async () => {
    mocks.friendGet.mockResolvedValue({
      full: { ...FULL, remark: "蔓蔓", groupName: "家人" },
      lorebook: [],
      modelBinding: null,
    });
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");
    expect(screen.getByTestId("p06-name").textContent).toContain("蔓蔓");
    expect(screen.getByTestId("p06-net-name").textContent).toContain("网名 · 小雨");
    expect(document.body.textContent).not.toContain("清醒");
    expect(["在线", "休息中"]).toContain(screen.getByTestId("p06-status").getAttribute("aria-label"));
    expect(screen.getByTestId("p06-group-row").textContent).toContain("家人");
  });

  it("关作息收起休息时回复子设置；记忆抽屉写明预算口径（默认 600+摘要 200）；导出数据可选范围", async () => {
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");
    expect(screen.getByTestId("p06-rest-reply-row")).toBeTruthy();
    await userEvent.click(screen.getByTestId("p06-schedule-toggle"));
    expect(screen.queryByTestId("p06-rest-reply-row")).toBeNull();
    expect(screen.getByTestId("p06-status").getAttribute("aria-label")).toBe("在线");

    await userEvent.click(screen.getByTestId("p06-memory-row"));
    expect((await screen.findByTestId("p06-memory-cap")).textContent).toContain("600 Token（只算记忆三层");
    // 分层明细 + 注入量 + 权重（批次C）
    expect((await screen.findByTestId("p06-memory-inject")).textContent).toContain("548 / 800 Token");
    // 三层明细收高级折叠，展开后可见且无本地估算数字
    expect(screen.queryByTestId("p06-memory-layer-0")).toBeNull();
    await userEvent.click(screen.getByTestId("p06-fold-memory-layers"));
    expect(screen.getByTestId("p06-memory-layer-0").textContent).toContain("喜欢旧书店");
    expect(screen.getByTestId("p06-memory-layer-0").textContent).not.toContain("估算");
    expect(screen.getByTestId("p06-memory-layer-1").textContent).toContain("权重中");
    expect(screen.getByTestId("p06-memory-regen-summary")).toBeTruthy();
  });

  it("记忆条目来源显示 + 任意层可编辑/删除", async () => {
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");
    await userEvent.click(screen.getByTestId("p06-memory-row"));
    await userEvent.click(await screen.findByTestId("p06-fold-memory-layers"));
    // 来源：手动锚点 / 可解析原文（含等 N 条）/ 原文已滚出缓冲
    expect(screen.getByTestId("p06-memory-src-a1").textContent).toContain("手动添加");
    expect(screen.getByTestId("p06-memory-src-b1").textContent).toContain("我");
    expect(screen.getByTestId("p06-memory-src-b1").textContent).toContain("周末去旧书店拿那本绝版书");
    expect(screen.getByTestId("p06-memory-src-b1").textContent).toContain("等 2 条来源");
    expect(screen.getByTestId("p06-memory-src-c1").textContent).toContain("已滚出本地缓冲");
    // 三层都有编辑/删除入口
    for (const id of ["a1", "b1", "c1"]) {
      expect(screen.getByTestId(`p06-memory-edit-${id}`)).toBeTruthy();
      expect(screen.getByTestId(`p06-memory-delete-${id}`)).toBeTruthy();
    }
    // 编辑 layer1 条目并保存
    await userEvent.click(screen.getByTestId("p06-memory-edit-b1"));
    const input = await screen.findByTestId("p06-memory-edit-input-b1");
    await userEvent.clear(input);
    await userEvent.type(input, "周六去拿书");
    await userEvent.click(screen.getByTestId("p06-memory-edit-save-b1"));
    await waitFor(() =>
      expect(mocks.memoryEntryUpdate).toHaveBeenCalledWith("f1", "b1", "周六去拿书"),
    );
    // 删除 layer2 条目
    await userEvent.click(await screen.findByTestId("p06-memory-delete-c1"));
    await waitFor(() =>
      expect(mocks.memoryEntryDelete).toHaveBeenCalledWith("f1", "c1"),
    );
  });

  it("记忆抽屉预算读设置值：memory.token_budget=1200 时上限 1200、注入合计分母 1400", async () => {
    mocks.settingGet.mockImplementation(async (k: string) => (k === "memory.token_budget" ? "1200" : null));
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");
    await userEvent.click(screen.getByTestId("p06-memory-row"));
    expect((await screen.findByTestId("p06-memory-cap")).textContent).toContain("1200 Token（只算记忆三层");
    expect((await screen.findByTestId("p06-memory-inject")).textContent).toContain("548 / 1400 Token");
  });

  it("1.0.21：摘要上限读设置值进分母：summary=500 时注入合计分母 600+500=1100", async () => {
    mocks.settingGet.mockImplementation(async (k: string) =>
      k === "memory.summary_token_budget" ? "500" : null,
    );
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");
    await userEvent.click(screen.getByTestId("p06-memory-row"));
    expect((await screen.findByTestId("p06-memory-cap")).textContent).toContain("摘要另有 500 Token 上限");
    expect((await screen.findByTestId("p06-memory-inject")).textContent).toContain("548 / 1100 Token");
  });

  it("分组可改并落接口；导出范围说明不含 API Key", async () => {
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");
    await userEvent.click(screen.getByTestId("p06-group-row"));
    await userEvent.type(await screen.findByTestId("p06-group-input"), "家人");
    await userEvent.click(screen.getByTestId("p06-group-save"));
    await waitFor(() => expect(mocks.friendSetGroup).toHaveBeenCalledWith("f1", "家人"));

    // 导出唯一入口在 ⋯ 菜单（主行组无导出行）
    await userEvent.click(screen.getByTestId("p06-more"));
    await userEvent.click(await screen.findByTestId("p06-menu-export"));
    expect((await screen.findByTestId("p06-export-scope-note")).textContent).toContain("绝不包含 API Key");
    expect(screen.getByTestId("p06-export-scope-chat")).toBeTruthy();
  });
});

describe("P06 导出数据与导出角色卡区别（定版）", () => {
  it("菜单只有一个导出入口；抽屉内切角色卡格式说明不含聊天/记忆/密钥", async () => {
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");
    await userEvent.click(screen.getByTestId("p06-more"));
    expect(await screen.findByTestId("p06-menu-export")).toBeTruthy();
    expect(screen.queryByTestId("p06-menu-export-data")).toBeNull();
    expect(screen.queryByTestId("p06-menu-export-card")).toBeNull();
    await userEvent.click(screen.getByTestId("p06-menu-export"));
    expect(await screen.findByTestId("p06-export-data-sheet")).toBeTruthy();
    // 世界书独立勾选已删（随人设导出）
    expect(screen.queryByTestId("p06-export-scope-lorebook")).toBeNull();
    await userEvent.click(screen.getByTestId("p06-pack-format-card"));
    const note = await screen.findByTestId("p06-export-card-note");
    expect(note.textContent).toContain("不包含聊天记录、记忆、API 密钥");
    expect(screen.queryByTestId("p06-export-scope-chat")).toBeNull();
  });

  it("删除朋友前可先导出他的数据", async () => {
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");
    await userEvent.click(screen.getByTestId("p06-more"));
    await userEvent.click(await screen.findByTestId("p06-menu-delete"));
    await userEvent.click(await screen.findByTestId("p06-delete-export-first"));
    expect(await screen.findByTestId("p06-export-data-sheet")).toBeTruthy();
  });
});

describe("P06 已绑定模型显示服务商名不露 UUID", () => {
  it("进页即拉服务商列表，已绑定行显示服务商名/模型名", async () => {
    mocks.friendGet.mockResolvedValue({
      full: FULL,
      lorebook: [],
      modelBinding: { providerId: "da25ba76-afd4-4d56-9ded-434d9fd7ae20", model: "deepseek/deepseek-v4.1-flash-1214", contextWindow: null },
    });
    mocks.providerList.mockResolvedValue([
      { id: "da25ba76-afd4-4d56-9ded-434d9fd7ae20", name: "我的中转站" },
    ]);
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    const bound = await screen.findByTestId("p06-bound");
    await waitFor(() => expect(bound.textContent).toContain("我的中转站"));
    expect(bound.textContent).toContain("deepseek/deepseek-v4.1-flash-1214");
    expect(bound.textContent).not.toContain("da25ba76");
  });

  it("服务商已被删时也不露 UUID", async () => {
    mocks.friendGet.mockResolvedValue({
      full: FULL,
      lorebook: [],
      modelBinding: { providerId: "da25ba76-afd4-4d56-9ded-434d9fd7ae20", model: "m1", contextWindow: null },
    });
    mocks.providerList.mockResolvedValue([]);
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    const bound = await screen.findByTestId("p06-bound");
    expect(bound.textContent).toContain("已绑定服务商");
    expect(bound.textContent).not.toContain("da25ba76");
  });
});

describe("P06 批次C 定版顺序", () => {
  it("三格统计 + 行组顺序 + 拍一拍预设 chips", async () => {
    render(<FriendDetailPage parentTab="contacts" friendId="f1" />);
    await screen.findByTestId("p06-profile");
    const rel = screen.getByTestId("p06-relation");
    expect(rel.textContent).toContain("往来消息");
    expect(rel.textContent).toContain("相识天数");
    expect(rel.textContent).toContain("累计 Token");
    expect(rel.querySelectorAll(".relation-cell").length).toBe(3);
    // 行组顺序：绑定 → 拍一拍 → 分组 → 他的动态 → 记忆 → 作息 → 置顶 → 免打扰 → 清空
    const order = ["p06-unbound", "p06-pat-row", "p06-group-row", "p06-moments", "p06-memory-row", "p06-schedule-row", "p06-pin-row", "p06-mute-row", "p06-clear-row"]
      .map((id) => screen.getByTestId(id));
    for (let i = 1; i < order.length; i += 1) {
      expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    await userEvent.click(screen.getByTestId("p06-pat-row"));
    await userEvent.click(await screen.findByTestId("p06-pat-preset-的脑袋"));
    expect(screen.getByTestId("p06-pat-preview").textContent).toContain("你拍了拍小雨的脑袋");
  });
});
