import { describe, expect, it } from "vitest";
import { TtlCache } from "./ttl-cache";

describe("TtlCache", () => {
  it("TTL 内命中、过期失效并移除", () => {
    let t = 1000;
    const c = new TtlCache<string, number>({ ttlMs: 500, maxEntries: 0, now: () => t });
    c.set("a", 1);
    t = 1499; expect(c.get("a")).toBe(1);
    t = 1500; expect(c.get("a")).toBeUndefined();
    expect(c.size).toBe(0);
  });
  it("容量上限 LRU 淘汰最久未用，命中刷新新近度", () => {
    const c = new TtlCache<string, number>({ ttlMs: 0, maxEntries: 2 });
    c.set("a", 1); c.set("b", 2);
    expect(c.get("a")).toBe(1); // a 变最新
    c.set("c", 3); // 淘汰 b
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe(1);
    expect(c.get("c")).toBe(3);
    expect(c.size).toBe(2);
  });
  it("同键覆盖不增容；delete/clear 生效", () => {
    const c = new TtlCache<string, number>({ ttlMs: 0, maxEntries: 0 });
    c.set("a", 1); c.set("a", 2);
    expect(c.size).toBe(1); expect(c.get("a")).toBe(2);
    expect(c.delete("a")).toBe(true);
    c.set("b", 3); c.clear(); expect(c.size).toBe(0);
  });
});
