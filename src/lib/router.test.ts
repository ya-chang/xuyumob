import { describe, expect, it } from "vitest";
import {
  HOME_PATH,
  SECONDARY_ROUTES,
  TABS,
  getNavSnapshot,
  goBack,
  initRouter,
  matchRoute,
  navigate,
  resetRouterForTests,
} from "./router";

function reset(locationPath = "/"): void {
  resetRouterForTests();
  window.history.replaceState(null, "", locationPath);
}

describe("router 基础匹配", () => {
  it("四个一级 Tab 路径全部可匹配", () => {
    expect(TABS.map((t) => t.key)).toEqual(["messages", "contacts", "moments", "me"]);
    expect(matchRoute("/messages")).toEqual({ kind: "tab", tab: "messages" });
    expect(matchRoute("/contacts/")).toEqual({ kind: "tab", tab: "contacts" });
    expect(matchRoute("/moments")).toEqual({ kind: "tab", tab: "moments" });
    expect(matchRoute("/me")).toEqual({ kind: "tab", tab: "me" });
  });

  it("11 个二级页占位路由齐全（P05–P15）", () => {
    const ids = SECONDARY_ROUTES.map((r) => r.pageId);
    expect(ids).toEqual(["P05", "P06", "P07", "P08", "P09", "P10", "P11", "P12", "P13", "P14", "P15"]);
    for (const r of SECONDARY_ROUTES) {
      const route = matchRoute(r.path);
      expect(route?.kind).toBe("secondary");
    }
  });

  it("未知路径返回 null", () => {
    expect(matchRoute("/nope")).toBeNull();
    expect(matchRoute("/")).toBeNull();
  });
});

describe("router 导航与返回", () => {
  it("首次启动落在消息页并写入 depth=0", () => {
    reset("/");
    initRouter();
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "messages" });
    expect(window.location.pathname).toBe(HOME_PATH);
    expect((window.history.state as { depth: number }).depth).toBe(0);
  });

  it("未知路径回落消息页", () => {
    reset("/unknown/path");
    initRouter();
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "messages" });
    expect(window.location.pathname).toBe(HOME_PATH);
  });

  it("Tab 切换用 replaceState，不堆历史栈", () => {
    reset("/");
    initRouter();
    const lenBefore = window.history.length;
    navigate("/contacts");
    navigate("/moments");
    navigate("/me");
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "me" });
    expect(window.location.pathname).toBe("/me");
    expect(window.history.length).toBe(lenBefore);
    expect((window.history.state as { depth: number }).depth).toBe(0);
  });

  it("进入二级页压栈，goBack 退栈回原 Tab", async () => {
    reset("/");
    initRouter();
    navigate("/contacts");
    navigate("/friend");
    expect(getNavSnapshot().route.kind).toBe("secondary");
    expect(window.location.pathname).toBe("/friend");
    expect((window.history.state as { depth: number }).depth).toBe(1);
    expect(getNavSnapshot().activeTab).toBe("contacts");

    goBack();
    await new Promise((r) => setTimeout(r, 20));
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "contacts" });
    expect(window.location.pathname).toBe("/contacts");
  });

  it("连续进入两个二级页可逐级返回", async () => {
    reset("/");
    initRouter();
    navigate("/me");
    navigate("/settings");
    navigate("/about");
    expect((window.history.state as { depth: number }).depth).toBe(2);

    window.history.back();
    await new Promise((r) => setTimeout(r, 20));
    { const r = getNavSnapshot().route; expect(r.kind === "secondary" ? r.pageId : null).toBe("P14"); }

    window.history.back();
    await new Promise((r) => setTimeout(r, 20));
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "me" });
  });

  it("深链直开二级页时补哨兵：系统返回回消息页而非退出", async () => {
    reset("/about");
    initRouter();
    { const r = getNavSnapshot().route; expect(r.kind === "secondary" ? r.pageId : null).toBe("P15"); }
    expect(window.location.pathname).toBe("/about");
    expect((window.history.state as { depth: number }).depth).toBe(1);

    window.history.back();
    await new Promise((r) => setTimeout(r, 20));
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "messages" });
  });

  it("栈底调用 goBack 回落对应一级 Tab", () => {
    reset("/about");
    initRouter();
    // 人为把 depth 清 0，模拟没有可退历史
    window.history.replaceState({ xuyu: true, depth: 0 }, "", "/about");
    goBack("me");
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "me" });
    expect(window.location.pathname).toBe("/me");
  });
});
