import { describe, expect, it } from "vitest";
import { displayName } from "./display";

describe("displayName 备注优先、空回落网名", () => {
  it("有备注显示备注", () => {
    expect(displayName({ name: "苏蔓", remark: "蔓蔓" })).toBe("蔓蔓");
  });
  it("备注为空/null/纯空白回落网名", () => {
    expect(displayName({ name: "苏蔓", remark: "" })).toBe("苏蔓");
    expect(displayName({ name: "苏蔓", remark: null })).toBe("苏蔓");
    expect(displayName({ name: "苏蔓", remark: "   " })).toBe("苏蔓");
    expect(displayName({ name: "苏蔓" })).toBe("苏蔓");
  });
  it("两者皆空返回空串", () => {
    expect(displayName({})).toBe("");
    expect(displayName({ name: null, remark: null })).toBe("");
  });
});
