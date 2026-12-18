import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import App from "./App";
import { SECONDARY_ROUTES, initRouter, resetRouterForTests } from "./lib/router";

function boot(locationPath = "/"): void {
  resetRouterForTests();
  window.history.replaceState(null, "", locationPath);
  initRouter();
  render(<App />);
}

beforeEach(() => {
  resetRouterForTests();
});

describe("移动壳骨架（M0）", () => {
  it("启动展示消息页：唯一标题 + 四个 Tab + 底栏", () => {
    boot();
    expect(screen.getByRole("heading", { level: 1, name: "消息" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const tabbar = screen.getByTestId("tabbar");
    expect(tabbar).toBeInTheDocument();
    for (const key of ["messages", "contacts", "moments", "me"]) {
      expect(screen.getByTestId(`tab-${key}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId("tab-messages")).toHaveAttribute("aria-current", "page");
  });

  it("四个 Tab 页面始终挂载，切换时非激活面板不可见但保留实例与滚动位置", () => {
    boot();
    const panels = ["messages", "contacts", "moments", "me"].map((key) =>
      document.querySelector(`.tab-panel[data-tab="${key}"]`) as HTMLElement,
    );
    for (const p of panels) expect(p).not.toBeNull();

    const scroll = screen.getByTestId("scroll-messages");
    scroll.scrollTop = 420;
    expect(scroll.scrollTop).toBe(420);

    fireEvent.click(screen.getByTestId("tab-contacts"));
    expect(screen.queryByTestId("tabbar")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "通讯录" })).toBeInTheDocument();
    expect(panels[0].dataset.active).toBe("false");
    expect(panels[0].getAttribute("aria-hidden")).toBe("true");
    expect(panels[1].dataset.active).toBe("true");

    fireEvent.click(screen.getByTestId("tab-messages"));
    // 同一 DOM 节点（未卸载重建），scrollTop 保持
    expect(document.querySelector('.tab-panel[data-tab="messages"]')).toBe(panels[0]);
    expect(screen.getByTestId("scroll-messages")).toBe(scroll);
    expect(scroll.scrollTop).toBe(420);
    // 四个面板都还在 DOM 里，但只有激活面板在无障碍树中可见（每页只有一个标题）
    expect(document.querySelectorAll("h1")).toHaveLength(4);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(panels.filter((p) => p.getAttribute("aria-hidden") !== "true")).toHaveLength(1);
  });

  it("所有二级页占位可进入：无底栏、标题唯一、页内返回回到原 Tab", async () => {
    boot();
    fireEvent.click(screen.getByTestId("tab-me"));
    for (const route of SECONDARY_ROUTES) {
      if (route.parentTab !== "me") continue;
      const entry = screen.getByTestId(`entry-${route.pageId.toLowerCase()}`);
      fireEvent.click(entry);
      expect(screen.getByTestId(`secondary-${route.pageId}`)).toBeInTheDocument();
      expect(screen.queryByTestId("tabbar")).not.toBeInTheDocument();
      expect(screen.getByTestId(`secondary-header-${route.pageId}`).querySelectorAll("h1")).toHaveLength(1);
      fireEvent.click(screen.getByTestId("back-button"));
      await waitFor(() => expect(screen.getByTestId("tabbar")).toBeInTheDocument());
      expect(screen.getByRole("heading", { level: 1, name: "我的" })).toBeInTheDocument();
      // 重置场景（避免实际 history.back 异步影响下一个断言）
      fireEvent.click(screen.getByTestId("tab-me"));
    }
  });

  it("一级页入口进入 P05 聊天占位并保留输入栏", () => {
    boot();
    fireEvent.click(screen.getByTestId("entry-chat"));
    expect(screen.getByTestId("secondary-P05")).toBeInTheDocument();
    expect(screen.getByTestId("chat-placeholder-input")).toBeInTheDocument();
    expect(screen.queryByTestId("tabbar")).not.toBeInTheDocument();
  });

  it("聚焦输入框时键盘状态打开（底栏据此隐藏），失焦后恢复", async () => {
    boot();
    const input = screen.getByTestId("keyboard-probe-input");
    fireEvent.focusIn(input);
    expect(document.documentElement.dataset.keyboard).toBe("open");
    fireEvent.focusOut(input);
    await waitFor(() => expect(document.documentElement.dataset.keyboard).toBe("closed"));
  });

  it("样式规则：键盘打开时底栏 display:none，触控目标 ≥44dp，尺寸全部走变量", () => {
    const root = __dirname;
    const shell = readFileSync(resolve(root, "styles/shell.css"), "utf8");
    const tokens = readFileSync(resolve(root, "styles/tokens.css"), "utf8");
    expect(shell).toMatch(/:root\[data-keyboard="open"\]\s*\.tabbar\s*\{\s*display:\s*none;/);
    expect(tokens).toMatch(/--touch-min:\s*44px;/);
    expect(shell).toMatch(/\.tabbar__item\s*\{[^}]*flex:\s*1 1 0;/);
    expect(shell).toMatch(/\.icon-button\s*\{[^}]*width:\s*var\(--touch-min\);[^}]*height:\s*var\(--touch-min\);/);
    expect(tokens).toMatch(/--safe-top:\s*env\(safe-area-inset-top/);
    expect(tokens).toMatch(/--safe-bottom:\s*env\(safe-area-inset-bottom/);
    // 不写死颜色十六进制以外的视觉常量：tokens.css 之外的颜色应全部来自 var()
    expect(shell).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it("四 Tab 文案与页面标题符合 S2 页面地图", () => {
    boot();
    const labels = ["tab-messages", "tab-contacts", "tab-moments", "tab-me"].map(
      (id) => screen.getByTestId(id).querySelector(".tabbar__label")?.textContent,
    );
    expect(labels).toEqual(["消息", "通讯录", "动态", "我的"]);
    const meScroll = screen.getByTestId("scroll-me");
    expect(meScroll.textContent).toContain("主题外观");
    expect(meScroll.textContent).toContain("插件中心");
    expect(meScroll.textContent).toContain("模型服务");
    expect(meScroll.textContent).toContain("数据备份");
    expect(meScroll.textContent).toContain("设置");
    expect(meScroll.textContent).toContain("关于");
  });
});

