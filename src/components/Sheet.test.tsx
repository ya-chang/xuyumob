import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { getNavSnapshot, initRouter, navigate, resetRouterForTests } from "../lib/router";
import { Sheet } from "./Sheet";

function boot(path = "/"): void {
  resetRouterForTests();
  window.history.replaceState(null, "", path);
  initRouter();
}

function Harness({ closeDisabled = false }: { closeDisabled?: boolean }) {
  const [open, setOpen] = useState(true);
  return open ? (
    <Sheet title={<>测试抽屉</>} testId="test-sheet" closeDisabled={closeDisabled} onClose={() => setOpen(false)}>
      <button type="button" onClick={() => setOpen(false)}>
        关闭
      </button>
    </Sheet>
  ) : (
    <p>已关闭</p>
  );
}

describe("Sheet 关闭路径（审计修复 B 组）", () => {
  it("二级页抽屉开着按系统返回：只关抽屉不退页，再返回才退页", async () => {
    boot("/");
    navigate("/me");
    navigate("/settings");
    render(<Harness />);
    expect(screen.getByTestId("test-sheet")).toBeInTheDocument();

    window.history.back();
    await waitFor(() => expect(screen.getByText("已关闭")).toBeInTheDocument());
    const route = getNavSnapshot().route;
    expect(route.kind === "secondary" ? route.pageId : null).toBe("P14");
    expect(window.location.pathname).toBe("/settings");

    window.history.back();
    await waitFor(() => expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "me" }));
  });

  it("Tab 层抽屉自压历史条目：系统返回关抽屉不退出，UI 关闭消费条目", async () => {
    boot("/");
    render(<Harness />);
    window.history.back();
    await waitFor(() => expect(screen.getByText("已关闭")).toBeInTheDocument());
    expect(getNavSnapshot().route).toEqual({ kind: "tab", tab: "messages" });
    expect(window.location.pathname).toBe("/messages");
  });

  it("closeDisabled（异步中）：Esc 与遮罩都不关", () => {
    boot("/");
    render(<Harness closeDisabled />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("test-sheet")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("test-sheet"));
    expect(screen.getByTestId("test-sheet")).toBeInTheDocument();
  });

  it("嵌套抽屉 Esc 只关最上层", async () => {
    boot("/");
    function Nested() {
      const [outer, setOuter] = useState(true);
      const [inner, setInner] = useState(true);
      return (
        <>
          {outer ? (
            <Sheet title={<>外层</>} testId="outer-sheet" onClose={() => setOuter(false)}>
              <span>外层内容</span>
            </Sheet>
          ) : null}
          {inner ? (
            <Sheet title={<>内层</>} testId="inner-sheet" onClose={() => setInner(false)}>
              <span>内层内容</span>
            </Sheet>
          ) : null}
        </>
      );
    }
    render(<Nested />);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("inner-sheet")).not.toBeInTheDocument());
    expect(screen.getByTestId("outer-sheet")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("outer-sheet")).not.toBeInTheDocument());
  });
});
