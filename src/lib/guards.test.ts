// 批次E-40 lint 三条（vitest 守卫实现，零新依赖；落仓放 src/lib/guards.test.ts）。
// 三条均为「现存即通过、新增即拦截」：白名单外新增违规直接红，登记白名单须注明理由。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "assets" ? [] : walk(p);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

const files = walk(SRC).map((p) => ({
  rel: relative(SRC, p).replace(/\\/g, "/"),
  text: readFileSync(p, "utf8"),
}));

/** 去掉注释行，避免注释里提及禁用写法被误报（如 SelectSheet 说明文字）。 */
function codeOnly(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join("\n");
}

describe("lint 守卫（批次E-40）", () => {
  it("1. 零原生 <select>/<datalist>（全站自定义抽屉）", () => {
    const bad = files
      .filter((f) => /<(select|datalist)[\s>]/.test(codeOnly(f.text)))
      .map((f) => f.rel);
    expect(bad).toEqual([]);
  });

  it("2. dangerouslySetInnerHTML 白名单仅 Icon.tsx（内联自有 SVG）", () => {
    const ALLOW = new Set(["components/Icon.tsx"]);
    const bad = files
      .filter((f) => f.text.includes("dangerouslySetInnerHTML") && !ALLOW.has(f.rel))
      .map((f) => f.rel);
    expect(bad).toEqual([]);
  });

  it("3. tsx 硬编码 hex 色值白名单（防深色不可见复发；新色值走 token 或登记）", () => {
    // Avatar 色板（白字均 ≥4.5:1）/ Appearance 气泡预览 / ChatPage 头像底色。
    const ALLOW = new Set([
      "components/Avatar.tsx",
      "components/ImageCropper.tsx", // 仅注释提及 #476b9c
      "pages/AppearancePage.tsx",
      "pages/ChatPage.tsx",
    ]);
    const bad = files
      .filter((f) => f.rel.endsWith(".tsx") && /#[0-9a-fA-F]{6}\b/.test(f.text) && !ALLOW.has(f.rel))
      .map((f) => f.rel);
    expect(bad).toEqual([]);
  });
});
