import { describe, expect, it } from "vitest";
import {
  PAGE_EXIT_MS,
  isExitActive,
  pageInstanceKey,
  reducedMotion,
  routeIdentity,
  shouldExitPage,
  type PageExit,
} from "./page-exit";

const chat = { kind: "secondary", path: "/chat/a", pageId: "P05" } as const;
const friend = { kind: "secondary", path: "/friend/a", pageId: "P06" } as const;
const messages = { kind: "tab", tab: "messages" } as const;

describe("shouldExitPage 退出候选判定（reduced-motion 由 router 短路）", () => {
  it("二级页 pop 回 Tab / 回上一级二级页：候选", () => {
    expect(shouldExitPage(chat, messages, "pop")).toBe(true);
    expect(shouldExitPage(chat, friend, "pop")).toBe(true);
  });

  it("push/replace/init/tab、Tab 离场、无离场页、同身份：不候选", () => {
    for (const d of ["push", "replace", "init", "tab"] as const) {
      expect(shouldExitPage(chat, messages, d)).toBe(false);
    }
    expect(shouldExitPage(messages, chat, "pop")).toBe(false);
    expect(shouldExitPage(null, messages, "pop")).toBe(false);
    expect(shouldExitPage(chat, chat, "pop")).toBe(false);
  });
});

describe("isExitActive 统一截止时刻（锁与卸载共用）", () => {
  const exit: PageExit = {
    route: chat,
    key: pageInstanceKey(chat, 3),
    until: 1000 + PAGE_EXIT_MS,
    startedSeq: 4,
  };
  it("截止前活跃、到点失效、null 不活跃", () => {
    expect(isExitActive(exit, 1000)).toBe(true);
    expect(isExitActive(exit, 1279)).toBe(true);
    expect(isExitActive(exit, 1280)).toBe(false);
    expect(isExitActive(null, 1000)).toBe(false);
  });
});

describe("身份/key/reduced-motion", () => {
  it("参数化路径区分身份；同路径不同 seq key 不同", () => {
    expect(routeIdentity(chat)).toBe("sec:/chat/a");
    expect(routeIdentity(messages)).toBe("tab:messages");
    expect(pageInstanceKey(chat, 3)).toBe("sec:/chat/a#3");
    expect(pageInstanceKey(chat, 3)).not.toBe(pageInstanceKey(chat, 5));
  });

  it("reducedMotion 可注入、异常兜底 false", () => {
    expect(reducedMotion(() => ({ matches: true }))).toBe(true);
    expect(reducedMotion(() => ({ matches: false }))).toBe(false);
    expect(
      reducedMotion(() => {
        throw new Error("no");
      }),
    ).toBe(false);
  });
});
