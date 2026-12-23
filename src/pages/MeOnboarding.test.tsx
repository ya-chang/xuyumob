import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initRouter, resetRouterForTests } from "../lib/router";
import { MeEditPage } from "./MeEditPage";
import { OnboardingPage } from "./OnboardingPage";

const mocks = vi.hoisted(() => ({
  meProfileGet: vi.fn(),
  meProfileSet: vi.fn(),
}));

vi.mock("../lib/api", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/api")>();
  return {
    ...orig,
    socialApi: { ...orig.socialApi, meProfileGet: mocks.meProfileGet, meProfileSet: mocks.meProfileSet },
  };
});

function boot(path: string) {
  resetRouterForTests();
  window.history.replaceState(null, "", path);
  initRouter();
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.meProfileGet.mockResolvedValue({ name: "阿絮", avatar: null, signature: "把日子过成值得记录的样子" });
  mocks.meProfileSet.mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("编辑资料（定版）", () => {
  it("加载后显示昵称/签名；未保存返回弹三选，继续编辑留在页面", async () => {
    boot("/me-edit");
    render(<MeEditPage />);
    const name = (await screen.findByTestId("me-edit-name")) as HTMLInputElement;
    expect(name.value).toBe("阿絮");
    expect((screen.getByTestId("me-edit-signature") as HTMLTextAreaElement).maxLength).toBe(120);

    await userEvent.type(name, "子");
    await userEvent.click(screen.getByTestId("back-button"));
    const dialog = await screen.findByTestId("me-edit-leave-dialog");
    expect(dialog.textContent).toContain("保存并退出");
    expect(dialog.textContent).toContain("不保存退出");
    await userEvent.click(screen.getByTestId("me-edit-leave-stay"));
    expect(screen.queryByTestId("me-edit-leave-dialog")).toBeNull();
    expect(screen.getByTestId("me-edit-name")).toBeInTheDocument();
  });

  it("加载失败给重试，不以默认资料覆盖保存", async () => {
    mocks.meProfileGet.mockRejectedValueOnce(new Error("db"));
    boot("/me-edit");
    render(<MeEditPage />);
    expect(await screen.findByTestId("me-edit-error")).toBeTruthy();
    expect((screen.getByTestId("me-edit-save") as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByTestId("me-edit-retry"));
    expect(((await screen.findByTestId("me-edit-name")) as HTMLInputElement).value).toBe("阿絮");
    expect(mocks.meProfileSet).not.toHaveBeenCalled();
  });
});

describe("首次引导（定版一屏三步）", () => {
  it("三步同屏；创建第一位朋友落新建页并标记完成", async () => {
    boot("/onboarding");
    render(<OnboardingPage />);
    expect(screen.getByTestId("onboarding-step-1").textContent).toContain("示范朋友");
    expect(screen.getByTestId("onboarding-skip").textContent).toContain("示范朋友");
    expect(screen.getByTestId("onboarding-step-2").textContent).toContain("绑定模型");
    expect(screen.getByTestId("onboarding-step-3").textContent).toContain("开始聊天");
    expect(document.body.textContent).toContain("没有账号，也没有云同步");

    await userEvent.click(screen.getByTestId("onboarding-done"));
    await waitFor(() => expect(window.location.pathname).toBe("/friend-new"));
    expect(localStorage.getItem("xuyu.onboarding.done")).toBe("1");
  });

  it("看过即完成：只展示不点任何按钮也落标记，下次不再自动出现", async () => {
    boot("/onboarding");
    render(<OnboardingPage />);
    await waitFor(() => expect(localStorage.getItem("xuyu.onboarding.done")).toBe("1"));
  });

  it("先逛逛示范朋友：没建角色也能进通讯录看小语并落标记", async () => {
    boot("/onboarding");
    render(<OnboardingPage />);
    await userEvent.click(screen.getByTestId("onboarding-skip"));
    await waitFor(() => expect(window.location.pathname).toBe("/contacts"));
    expect(localStorage.getItem("xuyu.onboarding.done")).toBe("1");
  });

  it("先添加模型服务落模型页", async () => {
    boot("/onboarding");
    render(<OnboardingPage />);
    await userEvent.click(screen.getByTestId("onboarding-model"));
    await waitFor(() => expect(window.location.pathname).toBe("/model-service"));
  });
});
