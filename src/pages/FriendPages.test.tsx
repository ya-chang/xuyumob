import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetRouterForTests, initRouter, setLeaveGuard } from "../lib/router";
import { setPendingDraft } from "../lib/pendingDraft";
import { FriendEditPage } from "./FriendEditPage";
import { NewFriendPage } from "./NewFriendPage";

const mocks = vi.hoisted(() => ({
  friendList: vi.fn(),
  friendGet: vi.fn(),
  friendSave: vi.fn(),
  friendSaveLorebook: vi.fn(),
  friendSaveFull: vi.fn(),
  friendNameExists: vi.fn(),
  friendDelete: vi.fn(),
  charaParse: vi.fn(),
  providerList: vi.fn(),
  providerTest: vi.fn(),
  friendBindModel: vi.fn(),
}));

vi.mock("../lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/api")>();
  return { ...orig, api: mocks };
});

function boot(path: string) {
  resetRouterForTests();
  window.history.replaceState(null, "", path);
  initRouter();
}

beforeEach(() => {
  vi.clearAllMocks();
  setPendingDraft(null);
  mocks.friendGet.mockResolvedValue(null);
  mocks.friendSave.mockImplementation(async (input: { name: string }) => ({
    full: { id: "f-new", name: input.name, tags: [], persona: "{}", schedule: "{}", modelBinding: null },
    lorebook: [],
    modelBinding: null,
  }));
  mocks.friendSaveFull.mockImplementation(async (input: { name: string }) => ({
    full: { id: "f-new", name: input.name, tags: [], persona: "{}", schedule: "{}", modelBinding: null },
    lorebook: [],
    modelBinding: null,
  }));
  mocks.friendSaveLorebook.mockResolvedValue([]);
  mocks.friendNameExists.mockResolvedValue(null);
  mocks.friendList.mockResolvedValue([{ id: "f9", name: "阿棠", remark: null, groupName: "常聊" }]);
  mocks.charaParse.mockResolvedValue({
    name: "林小满",
    description: "插画师",
    personality: "慢热",
    scenario: "咖啡馆",
    firstMes: "嗨",
    mesExample: "示例",
    systemPrompt: "",
    tags: ["日常"],
    worldbook: [{ title: "咖啡馆", keys: [], keywords: ["咖啡"], content: "街角", enabled: true, constant: false }],
    sourceKind: "json",
    avatar: null,
  });
});

describe("P07 未保存守卫（F7A 三选一弹窗）", () => {
  it("页内返回弹三选一：继续编辑不退出，不保存退出离开", async () => {
    boot("/friend-edit/new");
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-name");
    await userEvent.type(screen.getByTestId("p07-name"), "小雨");

    await userEvent.click(screen.getByTestId("back-button"));
    const dialog = await screen.findByTestId("p07-leave-dialog");
    expect(dialog.textContent).toContain("未保存");
    // 继续编辑：留在页面
    await userEvent.click(screen.getByTestId("p07-leave-stay"));
    expect(screen.queryByTestId("p07-leave-dialog")).toBeNull();
    expect(screen.getByTestId("p07-name")).toBeInTheDocument();

    // 不保存退出：离开页面
    await userEvent.click(screen.getByTestId("back-button"));
    await screen.findByTestId("p07-leave-dialog");
    await userEvent.click(screen.getByTestId("p07-leave-discard"));
    await waitFor(() => expect(window.location.pathname).not.toContain("/friend-edit"));
  });

  it("保存并退出：保存成功后离开并落详情（G6B）", async () => {
    boot("/friend-edit/new");
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-name");
    await userEvent.type(screen.getByTestId("p07-name"), "小雨");
    await userEvent.click(screen.getByTestId("back-button"));
    await screen.findByTestId("p07-leave-dialog");
    await userEvent.click(screen.getByTestId("p07-leave-save"));
    await waitFor(() => expect(mocks.friendSaveFull).toHaveBeenCalled());
    await waitFor(() => expect(window.location.pathname).toBe("/friend/f-new"));
  });

  it("干净表单返回不弹窗", async () => {
    boot("/friend-edit/new");
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-name");
    await userEvent.click(screen.getByTestId("back-button"));
    await waitFor(() => expect(window.location.pathname).not.toContain("/friend-edit"));
    expect(screen.queryByTestId("p07-leave-dialog")).toBeNull();
  });
});

describe("P07 人设双模式（F3C/F4A）", () => {
  it("结构化↔自由文本切换数据不丢；只报字数不做本地 Token 估算", async () => {
    boot("/friend-edit/new");
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-tab-persona");
    await userEvent.click(screen.getByTestId("p07-tab-persona"));
    await userEvent.type(screen.getByTestId("p07-field-personality"), "温柔细腻");
    const note = screen.getByTestId("p07-token-note");
    expect(note.textContent).toContain("字");
    expect(note.textContent).not.toContain("粗略估算");

    await userEvent.click(screen.getByTestId("p07-persona-mode-toggle")); // 自由文本收折叠
    await userEvent.click(screen.getByTestId("p07-persona-text"));
    await userEvent.click(screen.getByTestId("p07-persona-structured"));
    expect((screen.getByTestId("p07-field-personality") as HTMLTextAreaElement).value).toBe("温柔细腻");
  });

  it("重名走三选一（覆盖/副本/取消）", async () => {
    mocks.friendNameExists.mockResolvedValue("f-old");
    boot("/friend-edit/new");
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-name");
    await userEvent.type(screen.getByTestId("p07-name"), "小雨");
    await userEvent.click(screen.getByTestId("p07-save"));
    const dup = await screen.findByTestId("p07-dup-dialog");
    expect(dup.textContent).toContain("小雨");
    await userEvent.click(screen.getByTestId("p07-dup-cancel"));
    expect(mocks.friendSave).not.toHaveBeenCalled();
    expect(mocks.friendSaveFull).not.toHaveBeenCalled();
  });
});

describe("P08 新建/导入页（G1A/G3A/G4A）", () => {
  it("三路可达：模板/空白进编辑页，导入解析失败给明确原因", async () => {
    boot("/friend-new");
    const { container } = render(<NewFriendPage parentTab="contacts" />);
    await screen.findByTestId("p08-blank");

    // 模板 → 先预览 → 用这个模板创建 → /friend-edit/new 预填
    await userEvent.click(screen.getByTestId("p08-template-warm-friend"));
    expect(await screen.findByTestId("p08-template-preview")).toBeTruthy();
    await userEvent.click(screen.getByTestId("p08-template-use"));
    await waitFor(() => expect(window.location.pathname).toBe("/friend-edit/new"));

    cleanup();
    boot("/friend-new");
    const second = render(<NewFriendPage parentTab="contacts" />);
    await screen.findByTestId("p08-blank");
    await userEvent.click(screen.getByTestId("p08-blank"));
    await userEvent.click(screen.getByTestId("p08-blank-create"));
    await waitFor(() => expect(window.location.pathname).toBe("/friend-edit/new"));

    // 导入失败：明确原因弹窗，不产生半成品（不调保存）
    cleanup();
    boot("/friend-new");
    render(<NewFriendPage parentTab="contacts" />);
    mocks.charaParse.mockRejectedValueOnce("角色卡缺少名字（name）字段");
    const input = container.ownerDocument.querySelector('[data-testid="p08-file-input"]') as HTMLInputElement;
    const file = new File([new Uint8Array([0x7b])], "bad.json", { type: "application/json" });
    await userEvent.upload(input, file);
    const err = await screen.findByTestId("p08-import-error");
    expect(err.textContent).toContain("缺少名字");
    expect(mocks.friendSave).not.toHaveBeenCalled();
    expect(mocks.friendSaveFull).not.toHaveBeenCalled();
    void second;
  });

  it("导入先预览再确认；确认后创建朋友并落详情", async () => {
    boot("/friend-new");
    const { container } = render(<NewFriendPage parentTab="contacts" />);
    await screen.findByTestId("p08-blank");
    const input = container.ownerDocument.querySelector('[data-testid="p08-file-input"]') as HTMLInputElement;
    const file = new File([new Uint8Array([0x7b])], "card.json", { type: "application/json" });
    await userEvent.upload(input, file);
    const preview = await screen.findByTestId("p08-preview");
    expect(preview.textContent).toContain("林小满");
    expect(screen.getByTestId("p08-preview-tokens").textContent).toContain("不做本地估算");
    expect(screen.getByTestId("p08-preview-worldbook").textContent).toContain("1 条");

    await userEvent.click(screen.getByTestId("p08-preview-confirm"));
    // 审计⑪：朋友 + 世界书同事务原子落库（一次 friend_save_full 调用）
    await waitFor(() => expect(mocks.friendSaveFull).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(window.location.pathname).toBe("/friend/f-new"));
    // 导入内容不带 API 信息（白名单映射）
    const saved = mocks.friendSaveFull.mock.calls[0][0];
    expect(JSON.stringify(saved)).not.toMatch(/apiKey|baseUrl/);
  });
});

describe("未保存守卫的路由原语", () => {
  it("setLeaveGuard 拦截 navigate，forceLeave 执行原意图", async () => {
    boot("/messages");
    setLeaveGuard(() => false);
    const { navigate, forceLeave } = await import("../lib/router");
    navigate("/contacts");
    expect(window.location.pathname).toBe("/messages");
    forceLeave({ kind: "nav", path: "/contacts" });
    expect(window.location.pathname).toBe("/contacts");
    setLeaveGuard(null);
  });
});


describe("P07 简洁：资料字段删编辑、数据透传（1.0.16）", () => {
  it("性别/年龄/生日/地区/标签无编辑入口，保存时原值透传不丢", async () => {
    boot("/friend-edit/new");
    const { emptyFriendDraft } = await import("./FriendEditPage");
    const d = emptyFriendDraft();
    d.name = "小雨";
    d.gender = "女"; d.age = 24; d.birthday = "2002-01-01"; d.region = "苏州"; d.tags = ["猫系", "冷淡"];
    d.persona.sampling = { temperature: 0.8, topP: 0.7, presencePenalty: 0.1, frequencyPenalty: 0.1, maxReplyTokens: null };
    setPendingDraft(d);
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-name");
    for (const id of ["p07-gender", "p07-age", "p07-birthday", "p07-region", "p07-tags"]) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
    await userEvent.click(screen.getByTestId("p07-save"));
    await waitFor(() => expect(mocks.friendSaveFull).toHaveBeenCalled());
    const saved = mocks.friendSaveFull.mock.calls[0][0];
    expect(saved.gender).toBe("女");
    expect(saved.age).toBe(24);
    expect(saved.birthday).toBe("2002-01-01");
    expect(saved.region).toBe("苏州");
    expect(saved.tags).toEqual(["猫系", "冷淡"]);
    // TopP/双惩罚删 UI 后存量值透传，不静默置空
    expect(saved.persona.sampling.topP).toBe(0.7);
    expect(saved.persona.sampling.presencePenalty).toBe(0.1);
  });
});

describe("P07 定版：网名/备注、作息总开关、采样拉条", () => {
  it("字段改名网名/备注（显示名）；关作息收起时段与休息时回复", async () => {
    localStorage.clear();
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-name");
    expect(document.body.textContent).toContain("网名（必填）");
    expect(document.body.textContent).toContain("备注（显示名）");
    expect(document.body.textContent).toContain("备注优先");
    expect(screen.getByTestId("p07-wake-start")).toBeTruthy();
    expect(screen.getByTestId("p07-rest-reply")).toBeTruthy();
    await userEvent.click(screen.getByTestId("p07-schedule-toggle"));
    expect(screen.queryByTestId("p07-wake-start")).toBeNull();
    expect(screen.queryByTestId("p07-rest-reply")).toBeNull();
    expect(screen.getByTestId("p07-schedule-off-hint").textContent).toContain("恒为绿点");
  });

  it("采样拉条有说明与推荐值，恢复推荐真实改值", async () => {
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-name");
    await userEvent.click(screen.getByTestId("p07-tab-advanced"));
    await userEvent.click(screen.getByTestId("p07-fold-params"));
    const temp = (await screen.findByTestId("p07-sampling-temperature")) as HTMLInputElement;
    expect(temp.type).toBe("range");
    expect(screen.getByTestId("p07-slider-temperature").textContent).toContain("推荐");
    fireEvent.change(temp, { target: { value: "1.5" } });
    expect((screen.getByTestId("p07-sampling-temperature") as HTMLInputElement).value).toBe("1.5");
    await userEvent.click(screen.getByTestId("p07-sampling-reset-temperature"));
    expect((screen.getByTestId("p07-sampling-temperature") as HTMLInputElement).value).toBe("0.8");
    expect(screen.queryByTestId("p07-sampling-topP")).toBeNull();
    expect(screen.queryByTestId("p07-sampling-presencePenalty")).toBeNull();
    expect(screen.queryByTestId("p07-sampling-frequencyPenalty")).toBeNull();
    await userEvent.click(screen.getByTestId("p07-params-reset-all"));
    expect((screen.getByTestId("p07-max-reply") as HTMLInputElement).value).toBe("1024");
    // 提示词包收高级区默认折叠
    expect(screen.queryByTestId("p07-pack-order")).toBeNull();
    await userEvent.click(screen.getByTestId("p07-fold-packs"));
    expect(await screen.findByTestId("p07-pack-order")).toBeTruthy();
  });
});

describe("P07 世界书上限与分组点选（定版）", () => {
  it("分组 chip 可点选；世界书空态与上限说明可见", async () => {
    boot("/friend-edit/new");
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-name");
    await userEvent.click(await screen.findByTestId("p07-group-chip-常聊"));
    expect((screen.getByTestId("p07-group") as HTMLInputElement).value).toBe("常聊");
    expect(screen.getByTestId("p07-group-chip-常聊").getAttribute("aria-pressed")).toBe("true");

    await userEvent.click(screen.getByTestId("p07-tab-advanced"));
    await userEvent.click(screen.getByTestId("p07-fold-worldbook"));
    expect(await screen.findByTestId("p07-worldbook-empty")).toBeTruthy();
    expect(screen.getByTestId("p07-worldbook").textContent).toContain("单个触发词最多 20 字");
    expect(screen.getByTestId("p07-worldbook").textContent).toContain("内容最多 500 字");
  });

  it("触发词超 20 字保存被拦并定位，不落库；参数区无携带轮数假拉条", async () => {
    boot("/friend-edit/new");
    render(<FriendEditPage parentTab="contacts" friendId="new" />);
    await screen.findByTestId("p07-name");
    await userEvent.type(screen.getByTestId("p07-name"), "小雨");
    await userEvent.click(screen.getByTestId("p07-tab-advanced"));
    await userEvent.click(screen.getByTestId("p07-fold-worldbook"));
    await userEvent.click(await screen.findByTestId("p07-wb-add"));
    fireEvent.change(screen.getByTestId("p07-wb-keys-0"), { target: { value: "这是一个超过二十个字的触发词啊啊啊啊啊啊啊啊" } });
    expect(await screen.findByTestId("p07-wb-keys-error-0")).toBeTruthy();
    const content = screen.getByTestId("p07-wb-content-0") as HTMLTextAreaElement;
    expect(content.maxLength).toBe(500);
    await userEvent.click(screen.getByTestId("p07-save"));
    expect((await screen.findByTestId("p07-save-error")).textContent).toContain("触发词超过 20 字");
    expect(mocks.friendSaveFull).not.toHaveBeenCalled();

    await userEvent.click(screen.getByTestId("p07-fold-params"));
    const params = await screen.findByTestId("p07-params");
    expect(params.textContent).toContain("历史携带轮数");
    expect(params.textContent).toContain("留空为不限");
    expect(screen.queryByTestId("p07-sampling-carryRounds")).toBeNull();
  });
});
