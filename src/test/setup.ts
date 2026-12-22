import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { resetRouterForTests } from "../lib/router";

afterEach(() => {
  cleanup();
  resetRouterForTests();
  document.documentElement.dataset.keyboard = "closed";
  window.history.replaceState(null, "", "/");
});

// M8：测试环境预置「引导已完成」标记，避免启动引导重定向干扰页面测试
try {
  localStorage.setItem("xuyu.onboarding.done", "1");
  localStorage.setItem("xuyu.app.language", "zh-CN");
} catch {
  // jsdom localStorage 不可用时跳过
}