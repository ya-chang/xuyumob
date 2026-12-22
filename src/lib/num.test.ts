import { describe, expect, it } from "vitest";
import { clampNumStr, formatTokens } from "./num";

describe("formatTokens（Token 统一格式，1024 进制）", () => {
  it("小于 1024 原样整数", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(600)).toBe("600");
    expect(formatTokens(1000)).toBe("1000");
    expect(formatTokens(1023)).toBe("1023");
  });
  it("≥1024 用 K（1024 进制），一位小数去尾零", () => {
    expect(formatTokens(1024)).toBe("1K");
    expect(formatTokens(1200)).toBe("1.2K");
    expect(formatTokens(128000)).toBe("125K");
    expect(formatTokens(262144)).toBe("256K"); // 模型窗口标注口径
  });
  it("≥1024K 用 M", () => {
    expect(formatTokens(1048576)).toBe("1M");
    expect(formatTokens(1258291)).toBe("1.2M");
    expect(formatTokens(1_000_000)).toBe("976.6K");
  });
  it("进位边界不显示 1024K / 1024", () => {
    expect(formatTokens(1048575)).toBe("1M");
    expect(formatTokens(1023.6)).toBe("1K");
  });
  it("空值与负数", () => {
    expect(formatTokens(null)).toBe("—");
    expect(formatTokens(undefined)).toBe("—");
    expect(formatTokens(-1536)).toBe("-1.5K");
  });
});

describe("clampNumStr", () => {
  it("越界夹取、非法回空", () => {
    expect(clampNumStr("0", 1, 10)).toBe("1");
    expect(clampNumStr("99", 1, 10)).toBe("10");
    expect(clampNumStr("x", 1, 10)).toBe("");
    expect(clampNumStr("", 1, 10)).toBe("");
  });
});
