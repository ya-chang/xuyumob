import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderPage } from "./ProviderPage";

const mocks = vi.hoisted(() => ({
  providerList: vi.fn(),
  providerSave: vi.fn(),
  providerUsage: vi.fn(),
  providerDelete: vi.fn(),
  providerTest: vi.fn(),
  providerModels: vi.fn(),
  providerProbe: vi.fn(),
  providerFetchModels: vi.fn(),
  friendBindModel: vi.fn(),
  friendsUnbound: vi.fn(),
  settingGet: vi.fn(),
  settingSet: vi.fn(),
}));

vi.mock("../lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/api")>();
  return {
    ...orig,
    api: mocks,
    m9Api: {
      tokenBudget: vi.fn(() => Promise.resolve({ monthlyBudget: 2000000, monthUsed: 1000, monthRemaining: 1999000, warn80: false })),
      tokenBudgetSet: vi.fn(() => Promise.resolve(undefined)),
    },
  };
});

const KEY_STATUS = { keyRef: "provider:p1", exists: true, masked: "sk-…abcd", backend: "fileVault" };

function provider(id: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    presetId: "deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    keyStatus: KEY_STATUS,
    model: "deepseek-chat",
    contextWindow: 65536,
    enabled: true,
    sortOrder: 0,
    allowPrivateHttp: false,
    lastTest: null,
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.providerList.mockResolvedValue([]);
  mocks.friendsUnbound.mockResolvedValue([]);
  mocks.settingGet.mockResolvedValue(null);
  mocks.settingSet.mockResolvedValue(undefined);
  mocks.providerSave.mockResolvedValue(provider("p-new", "New"));
  mocks.providerUsage.mockResolvedValue([]);
  mocks.providerDelete.mockResolvedValue(undefined);
  mocks.providerProbe.mockResolvedValue({ ok: true, latencyMs: 120, errorKind: null, errorDetail: null, models: [{ id: "deepseek-chat", contextWindow: 65536 }] });
  mocks.providerTest.mockResolvedValue({ ok: true, latencyMs: 90, errorKind: null, errorDetail: null, models: [] });
  mocks.providerFetchModels.mockResolvedValue([{ id: "deepseek-chat", contextWindow: 65536 }, { id: "deepseek-reasoner", contextWindow: null }]);
});

describe("P12 模型服务页", () => {
  it("空状态显示添加引导；N5B 说明与未绑定提示可见", async () => {
    mocks.friendsUnbound.mockResolvedValue([{ id: "f1", name: "小雨", remark: null }]);
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-empty");
    expect(screen.getByTestId("p12-n5b-notice").textContent).toContain("没有全局默认模型");
    expect(screen.getByTestId("p12-unbound-hint").textContent).toContain("小雨");
    // 点添加弹出模板选择
    await userEvent.click(screen.getByTestId("p12-empty-add"));
    expect(screen.getByTestId("p12-preset-deepseek")).toBeTruthy();
  });

  it("列表渲染连接状态与模型；点击进编辑", async () => {
    mocks.providerList.mockResolvedValue([
      provider("p1", "DeepSeek", { lastTest: { ok: true, latencyMs: 88, atMs: 1, errorKind: null, errorDetail: null, modelCount: 4 } }),
      provider("p2", "Ollama", { presetId: "ollama", baseUrl: "http://localhost:11434/v1", allowPrivateHttp: true, model: null, lastTest: { ok: false, latencyMs: 0, atMs: 1, errorKind: "timeout", errorDetail: "超时：…", modelCount: 0 } }),
    ]);
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-list");
    const row1 = screen.getByTestId("p12-provider-p1");
    expect(row1.textContent).toContain("DeepSeek");
    expect(row1.textContent).toContain("88ms");
    const row2 = screen.getByTestId("p12-provider-p2");
    expect(screen.getByTestId("p12-card-p2").textContent).toContain("未选模型");
    expect(screen.getByTestId("p12-conn-p1").textContent).toContain("已连接");
    expect(screen.getByTestId("p12-card-test-p1")).toBeTruthy();
    expect(screen.getByTestId("p12-card-add-model-p1")).toBeTruthy();
    expect(screen.getByTestId("p12-card-edit-key-p1")).toBeTruthy();
    expect(row2.textContent).toContain("等太久没回应"); // 失败友好文案，不露 errorKind 原文
    await userEvent.click(row1);
    expect(screen.getByTestId("p12-editor")).toBeTruthy();
    // 编辑模式：Key 不回显明文（占位提示 + 空值）
    const keyInput = screen.getByTestId("p12-input-key") as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    expect(keyInput.value).toBe("");
  });

  it("测试连接四类错误文案逐一呈现（鉴权/限流/超时/地址）", async () => {
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-empty");
    await userEvent.click(screen.getByTestId("p12-empty-add"));
    await userEvent.click(screen.getByTestId("p12-preset-custom"));
    // 自检本地先拦空地址：先填地址+Key，逐类错误才走探测
    fireEvent.change(screen.getByTestId("p12-input-baseurl"), { target: { value: "https://hub.example.com/v1" } });
    fireEvent.change(screen.getByTestId("p12-input-key"), { target: { value: "sk-abcdefgh12345678" } });

    const cases: Array<[string, string]> = [
      ["auth", "鉴权失败"],
      ["rateLimited", "限流"],
      ["timeout", "超时"],
      ["address", "地址错误"],
    ];
    for (const [kind, text] of cases) {
      mocks.providerProbe.mockResolvedValueOnce({
        ok: false,
        latencyMs: 0,
        errorKind: kind,
        errorDetail: `${text}：详情`,
        models: [],
      });
      await userEvent.click(screen.getByTestId("p12-test"));
      await waitFor(() => expect(screen.getByTestId("p12-test-result").textContent).toContain(text));
    }
  });

  it("保存时 Key 只传一次；窗口未知留空不猜测", async () => {
    mocks.providerProbe.mockResolvedValue({
      ok: true,
      latencyMs: 50,
      errorKind: null,
      errorDetail: null,
      models: [{ id: "m-no-window", contextWindow: null }],
    });
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-empty");
    await userEvent.click(screen.getByTestId("p12-empty-add"));
    await userEvent.click(screen.getByTestId("p12-preset-custom"));
    fireEvent.change(screen.getByTestId("p12-input-name"), { target: { value: "MyHub" } });
    fireEvent.change(screen.getByTestId("p12-input-baseurl"), { target: { value: "https://hub.example.com/v1" } });
    fireEvent.change(screen.getByTestId("p12-input-key"), { target: { value: "sk-secret-key-123456789012" } });
    fireEvent.change(screen.getByTestId("p12-input-model"), { target: { value: "m-no-window" } });
    await userEvent.click(screen.getByTestId("p12-test"));
    await screen.findByTestId("p12-test-result");
    // 服务商标注缺失 → 窗口留空
    expect((screen.getByTestId("p12-input-window") as HTMLInputElement).value).toBe("");
    await userEvent.click(screen.getByTestId("p12-save"));
    await waitFor(() => expect(mocks.providerSave).toHaveBeenCalledTimes(1));
    const input = mocks.providerSave.mock.calls[0][0];
    expect(input.apiKey).toBe("sk-secret-key-123456789012");
    expect(input.contextWindow).toBeNull();
  });

  it("删除前提示受影响朋友并可确认删除", async () => {
    mocks.providerList.mockResolvedValue([provider("p1", "DeepSeek")]);
    mocks.providerUsage.mockResolvedValue([{ id: "f1", name: "小雨", remark: null }]);
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-list");
    await userEvent.click(screen.getByTestId("p12-provider-p1"));
    await userEvent.click(screen.getByTestId("p12-delete"));
    const affected = await screen.findByTestId("p12-delete-affected");
    expect(affected.textContent).toContain("小雨");
    fireEvent.pointerDown(screen.getByTestId("p12-delete-confirm")); // 长按门控 1.2s
    await waitFor(() => expect(mocks.providerDelete).toHaveBeenCalledWith("p1"), { timeout: 3000 });
  });

  it("Ollama 私网 http 需显式勾选；预算与摘要设置可保存", async () => {
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-empty");
    await userEvent.click(screen.getByTestId("p12-empty-add"));
    await userEvent.click(screen.getByTestId("p12-preset-ollama"));
    const check = screen.getByTestId("p12-allow-private").querySelector("input") as HTMLInputElement;
    // 审计⑪：Ollama 预设不得自动勾选放开明文，必须用户显式勾选。
    expect(check.checked).toBe(false);
    expect(screen.getByTestId("p12-allow-private").textContent).toContain("明文");
    await userEvent.click(check);
    expect(check.checked).toBe(true);
    // 审计⑪：改地址清理残留——地址离开私网范围即收回勾选。
    await userEvent.clear(screen.getByTestId("p12-input-baseurl"));
    await userEvent.type(screen.getByTestId("p12-input-baseurl"), "https://api.example.com/v1");
    expect(check.checked).toBe(false);

    await userEvent.click(screen.getByTestId("p12-editor-cancel"));
    // Token 预算区定版默认展开；月上限默认 2000K
    expect((screen.getByTestId("p12-budget-monthly-k") as HTMLInputElement).value).toBe("2000");
    await userEvent.type(screen.getByTestId("p12-budget-max-output"), "0");
    await userEvent.click(screen.getByTestId("p12-budget-save"));
    await waitFor(() => expect(mocks.settingSet).toHaveBeenCalled());
    const keys = mocks.settingSet.mock.calls.map((c) => c[0]);
    expect(keys).toContain("token.budget.max_output_tokens");
    expect(keys).not.toContain("chat.summary_mode"); // 摘要方式已移 P14 设置（定版位置）
  });
});

describe("P12 更新可用模型", () => {
  it("拉取后填充模型下拉并 toast；失败 toast 报错", async () => {
    mocks.providerList.mockResolvedValue([provider("p1", "DeepSeek", { model: "" })]);
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-list");
    await userEvent.click(screen.getByTestId("p12-provider-p1"));
    await userEvent.click(screen.getByTestId("p12-fetch-models"));
    await waitFor(() =>
      expect(mocks.providerFetchModels).toHaveBeenCalledWith({
        providerId: "p1",
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: null,
        allowPrivateHttp: false,
      }),
    );
    expect((await screen.findByTestId("p12-toast")).textContent).toContain("已更新 2 个可用模型");
    expect(screen.getByTestId("p12-fetched-count").textContent).toContain("2 个可用模型");
    // 模型为空时自动选第一个拉取结果
    expect((screen.getByTestId("p12-input-model") as HTMLInputElement).value).toBe("deepseek-chat");
    // 1.0.18：拉模型保留 ModelInfo 窗口标注并回填，来源明示
    expect((screen.getByTestId("p12-input-window") as HTMLInputElement).value).toBe("65536");
    expect(screen.getByTestId("p12-window-source").textContent).toContain("服务商标注");
    // 自绘下拉（替代原生 datalist）：展开后选项可点选回填
    await userEvent.click(screen.getByTestId("p12-input-model-toggle"));
    const options = Array.from(document.querySelectorAll("[data-testid='p12-input-model-option']")).map(
      (o) => (o as HTMLElement).dataset.model,
    );
    expect(options).toContain("deepseek-reasoner");
    await userEvent.click(
      document.querySelector("[data-model='deepseek-reasoner']") as HTMLElement,
    );
    expect((screen.getByTestId("p12-input-model") as HTMLInputElement).value).toBe("deepseek-reasoner");
    // 换模型回填：无标注时内置标注表兜底，旧窗口不串
    expect((screen.getByTestId("p12-input-window") as HTMLInputElement).value).toBe("128000");
    expect(screen.getByTestId("p12-window-source").textContent).toContain("内置标注表");

    mocks.providerFetchModels.mockRejectedValueOnce(new Error("鉴权失败"));
    await userEvent.click(screen.getByTestId("p12-fetch-models"));
    await waitFor(() => expect(screen.getByTestId("p12-toast").textContent).toContain("更新可用模型失败"));
  });
});

describe("P12 预算推荐值", () => {
  it("恢复推荐值真实改值", async () => {
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-empty");
    const input = screen.getByTestId("p12-budget-max-output") as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, "4096");
    expect(input.value).toBe("4096");
    await userEvent.click(screen.getByTestId("p12-budget-reset-rec"));
    expect((screen.getByTestId("p12-budget-max-output") as HTMLInputElement).value).toBe("1024");
    expect(screen.getByTestId("p12-budget").textContent).toContain("推荐");
  });
});

describe("P12 首启降门槛（向导/自检/示范朋友）", () => {
  it("空状态：四步向导默认展开 + 示范朋友入口 + 添加服务商", async () => {
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-empty");
    const guide = screen.getByTestId("p12-key-guide-steps");
    expect(guide.textContent).toContain("选一家模型服务商注册");
    expect(guide.textContent).toContain("在控制台创建 API Key");
    expect(guide.textContent).toContain("只完整显示这一次");
    expect(screen.getByTestId("p12-empty-demo").textContent).toContain("示范朋友");
    expect(screen.getByTestId("p12-empty-add")).toBeTruthy();
    // 不预置中转：空状态无置顶中转卡
    expect(screen.queryByTestId("p12-quick-custom")).toBeNull();
  });

  it("整段粘贴地址+Key 自动拆分，一步保存并测试自动选模型", async () => {
    mocks.providerProbe.mockResolvedValue({
      ok: true, latencyMs: 66, errorKind: null, errorDetail: null,
      models: [{ id: "relay-model-a", contextWindow: 131072 }, { id: "relay-model-b", contextWindow: null }],
    });
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-empty");
    await userEvent.click(screen.getByTestId("p12-empty-add"));
    await userEvent.click(screen.getByTestId("p12-preset-custom"));
    expect(screen.getByTestId("p12-quick-hint").textContent).toContain("一步完成");
    expect(screen.getByTestId("p12-selfcheck-address").textContent).toContain("接口地址格式");
    // 模拟整段粘贴（单次 change）：没写协议 + 带标签 + Key 一整段
    fireEvent.change(screen.getByTestId("p12-input-baseurl"), {
      target: { value: "地址：hub.example.com/v1 Key：sk-abcdefgh12345678" },
    });
    expect((screen.getByTestId("p12-input-baseurl") as HTMLInputElement).value).toBe("hub.example.com/v1");
    expect((screen.getByTestId("p12-input-key") as HTMLInputElement).value).toBe("sk-abcdefgh12345678");
    await userEvent.click(screen.getByTestId("p12-save"));
    await waitFor(() => expect(mocks.providerSave).toHaveBeenCalledTimes(1));
    expect(mocks.providerProbe).toHaveBeenCalledWith("https://hub.example.com/v1", "sk-abcdefgh12345678", false);
    const input = mocks.providerSave.mock.calls[0][0];
    expect(input).toMatchObject({
      name: "hub.example.com",
      baseUrl: "https://hub.example.com/v1",
      apiKey: "sk-abcdefgh12345678",
      model: "relay-model-a",
      contextWindow: 131072,
    });
    await waitFor(() => expect(screen.getByTestId("p12-toast").textContent).toContain("已保存并连通"));
  });

  it("一步保存失败不落库、留页友好文案+自检拆分，可仍要保存", async () => {
    mocks.providerProbe.mockResolvedValue({
      ok: false, latencyMs: 0, errorKind: "auth", errorDetail: "HTTP 401 鉴权失败", models: [],
    });
    render(<ProviderPage parentTab="me" />);
    await screen.findByTestId("p12-empty");
    await userEvent.click(screen.getByTestId("p12-empty-add"));
    await userEvent.click(screen.getByTestId("p12-preset-custom"));
    fireEvent.change(screen.getByTestId("p12-input-baseurl"), { target: { value: "https://hub.example.com/v1" } });
    fireEvent.change(screen.getByTestId("p12-input-key"), { target: { value: "sk-abcdefgh12345678" } });
    await userEvent.click(screen.getByTestId("p12-save"));
    const result = await screen.findByTestId("p12-test-result");
    expect(result.textContent).toContain("Key 没通过验证");
    expect(result.textContent).toContain("还没保存");
    expect(mocks.providerSave).not.toHaveBeenCalled();
    expect(screen.getByTestId("p12-editor")).toBeTruthy();
    // 自检：地址能通（reach ok 文案），问题定位到 Key
    expect(screen.getByTestId("p12-selfcheck-reach").textContent).toContain("地址能通");
    expect(screen.getByTestId("p12-selfcheck-key").textContent).toContain("Key 没通过验证");
    await userEvent.click(screen.getByTestId("p12-save-anyway"));
    await waitFor(() => expect(mocks.providerSave).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId("p12-toast").textContent).toContain("未测试"));
  });
});
