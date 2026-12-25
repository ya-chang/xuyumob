import { describe, expect, it, vi } from "vitest";
import {
  HOME_PATH,
  handleSystemBack,
  registerBackInterceptor,
  setLeaveGuard,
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

  it("15 个二级页路由齐全（P05–P15 + M2 社交壳页 + 引导，规格页已删）", () => {
    const ids = SECONDARY_ROUTES.map((r) => r.pageId);
    expect(ids).toEqual([
      "P05", "P06", "P07", "P08", "P09", "P09P", "P03L", "P04E",
      "P10", "P11", "P12", "P13", "P14", "P15", "P00",
    ]);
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

    // 跳过 280ms 离场吞没锁（真实连点防跳级语义），不真实等待
    const nowSpy = vi.spyOn(performance, "now");
    nowSpy.mockReturnValue(performance.now() + 281);
    window.history.back();
    await new Promise((r) => setTimeout(r, 20));
    nowSpy.mockRestore();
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

describe("路由参数与 depth 语义", () => {
  it("/chat/:friendId 等参数深链可匹配并解析 params", () => {
    const chat = matchRoute("/chat/f-123");
    expect(chat?.kind).toBe("secondary");
    if (chat?.kind === "secondary") {
      expect(chat.pageId).toBe("P05");
      expect(chat.params).toEqual({ friendId: "f-123" });
    }
    const friend = matchRoute("/friend/abc");
    if (friend?.kind === "secondary") {
      expect(friend.pageId).toBe("P06");
      expect(friend.params).toEqual({ id: "abc" });
    }
    const edit = matchRoute("/friend-edit/a%20b");
    if (edit?.kind === "secondary") {
      expect(edit.pageId).toBe("P07");
      expect(edit.params).toEqual({ id: "a b" });
    }
    // 无参基础路径依旧可用，多余段与未知段不匹配
    expect(matchRoute("/chat")?.kind).toBe("secondary");
    expect(matchRoute("/chat/a/b")).toBeNull();
    expect(matchRoute("/nope/x")).toBeNull();
  });

  it("参数深链直开补哨兵：params 保留、返回回消息页", async () => {
    reset("/chat/f-123");
    initRouter();
    const r = getNavSnapshot().route;
    expect(r.kind === "secondary" ? r.pageId : null).toBe("P05");
    if (r.kind === "secondary") expect(r.params.friendId).toBe("f-123");
    expect((window.history.state as { depth: number }).depth).toBe(1);

    window.history.back();
    await new Promise((res) => setTimeout(res, 20));
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "messages" });
  });

  it("二级页内跳 Tab：depth 归零，goBack 不再误退历史", async () => {
    reset("/");
    initRouter();
    navigate("/contacts");
    navigate("/friend-edit/f1");
    expect((window.history.state as { depth: number }).depth).toBe(1);

    // 二级页内直接跳 Tab（如完成编辑回通讯录）
    navigate("/contacts");
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "contacts" });
    expect((window.history.state as { depth: number }).depth).toBe(0);

    // goBack 在 depth=0 不触发 history.back，不跳回二级页
    const lenBefore = window.history.length;
    goBack();
    await new Promise((res) => setTimeout(res, 20));
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "contacts" });
    expect(window.location.pathname).toBe("/contacts");
    expect(window.history.length).toBe(lenBefore);
  });

  it("不同朋友的聊天深链不互相顶替（参数化路径参与去重）", () => {
    reset("/");
    initRouter();
    navigate("/chat/f1");
    navigate("/chat/f2");
    expect((window.history.state as { depth: number }).depth).toBe(2);
    const r = getNavSnapshot().route;
    if (r.kind === "secondary") expect(r.params.friendId).toBe("f2");
  });
});

describe("handleSystemBack 系统返回接管（1.0.18）", () => {
  it("非消息 Tab 返回回消息 Tab，不退出", () => {
    reset("/");
    initRouter();
    navigate("/moments");
    let exited = false;
    expect(handleSystemBack({ exit: () => { exited = true; } })).toBe("home");
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "messages" });
    expect(exited).toBe(false);
  });

  it("消息 Tab 第一次提示、2s 内第二次才退出、超时重新提示", () => {
    reset("/");
    initRouter();
    let hints = 0;
    let exits = 0;
    const deps = { onExitHint: () => { hints += 1; }, exit: () => { exits += 1; } };
    expect(handleSystemBack({ ...deps, now: 10_000 })).toBe("exit-hint");
    expect(handleSystemBack({ ...deps, now: 13_000 })).toBe("exit-hint"); // 超时不退出
    expect(exits).toBe(0);
    expect(handleSystemBack({ ...deps, now: 14_000 })).toBe("exit");
    expect(hints).toBe(2);
    expect(exits).toBe(1);
  });

  it("顶层弹层优先于 Tab 语义，closeDisabled 吞掉可重复", () => {
    reset("/");
    initRouter();
    navigate("/moments");
    let closes = 0;
    const off = registerBackInterceptor(() => { closes += 1; return true; });
    expect(handleSystemBack()).toBe("layer");
    expect(handleSystemBack()).toBe("layer"); // 吞掉不消费状态，第二次仍是弹层
    expect(closes).toBe(2);
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "moments" });
    off();
    expect(handleSystemBack()).toBe("home");
  });

  it("二级页守卫拦截不退栈，放行后退栈", async () => {
    reset("/");
    initRouter();
    navigate("/contacts");
    navigate("/friend-edit/f1");
    setLeaveGuard(() => false);
    expect(handleSystemBack()).toBe("guard");
    expect(getNavSnapshot().route.kind).toBe("secondary");
    setLeaveGuard(() => true);
    expect(handleSystemBack()).toBe("back");
    await new Promise((r) => setTimeout(r, 20));
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "contacts" });
    setLeaveGuard(null);
  });
});
