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