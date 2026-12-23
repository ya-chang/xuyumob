import { describe, expect, it } from "vitest";
import { builtinModelWindow, isLongFormReply, resolveModelWindow, windowSourceLabel } from "./model-window";

describe("内置窗口标注表", () => {
  it("精确匹配（大小写不敏感），未收录不猜测", () => {
    expect(builtinModelWindow("gpt-4o")).toBe(128000);
    expect(builtinModelWindow(" GPT-4o ")).toBe(128000);
    expect(builtinModelWindow("moonshot-v1-128k")).toBe(131072);
    expect(builtinModelWindow("gpt-4o-unknown-variant")).toBeNull();
    expect(builtinModelWindow("some-relay-model")).toBeNull();
    expect(builtinModelWindow(null)).toBeNull();
    expect(builtinModelWindow("")).toBeNull();
  });

  it("解析优先级：服务商标注 > 已保存 > 内置表 > 未知", () => {
    expect(resolveModelWindow({ model: "gpt-4o", stored: 64000, declared: 200000 }))
      .toEqual({ window: 200000, source: "declared" });
    expect(resolveModelWindow({ model: "gpt-4o", stored: 64000 }))
      .toEqual({ window: 64000, source: "stored" });
    expect(resolveModelWindow({ model: "gpt-4o", declared: 200000 }))
      .toEqual({ window: 200000, source: "declared" });
    expect(resolveModelWindow({ model: "gpt-4o" }))
      .toEqual({ window: 128000, source: "builtin" });
    expect(resolveModelWindow({ model: "unknown-model" }))
      .toEqual({ window: null, source: null });
    // 非法值不污染解析
    expect(resolveModelWindow({ model: "gpt-4o", stored: 0, declared: Number.NaN }))
      .toEqual({ window: 128000, source: "builtin" });
  });

  it("来源文案明示内置表与核对日期", () => {
    expect(windowSourceLabel("builtin")).toContain("内置标注表");
    expect(windowSourceLabel("declared")).toBe("服务商标注");
    expect(windowSourceLabel(null)).toBe("未知");
  });
});

describe("长文判定（单气泡不分条）", () => {
  it("短闲聊不算长文", () => {
    expect(isLongFormReply("好呀。那就这么定了！")).toBe(false);
    expect(isLongFormReply("嗯嗯，我在听。")).toBe(false);
    expect(isLongFormReply("")).toBe(false);
  });

  it("≥160 字 / 多行 / 块级 Markdown 算长文", () => {
    expect(isLongFormReply("话".repeat(160))).toBe(true);
    expect(isLongFormReply("一\n二\n三\n四\n五")).toBe(true);
    expect(isLongFormReply("前言。\n---\n**结论**在这里。")).toBe(true);
    expect(isLongFormReply("# 标题\n正文。")).toBe(true);
    expect(isLongFormReply("- 第一项\n- 第二项")).toBe(true);
    expect(isLongFormReply("1. 第一项\n2. 第二项")).toBe(true);
    expect(isLongFormReply("```\ncode\n```")).toBe(true);
  });
});
