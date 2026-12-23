import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { plainTextPreview, renderRich, retryHintText } from "./chat-format";

function textOf(nodes: ReturnType<typeof renderRich>): string {
  const { container } = render(<div>{nodes}</div>);
  return container.textContent ?? "";
}

describe("Markdown 轻渲染扩展（1.0.18）", () => {
  it("分隔线/标题/列表/引用不露符号", () => {
    const out = textOf(renderRich("# 标题\n正文第一句。\n---\n- 第一项\n- **第二项**\n1. 序号项\n> 引用行"));
    expect(out).toContain("标题");
    expect(out).not.toContain("#");
    expect(out).not.toContain("---");
    expect(out).toContain("• 第一项");
    expect(out).toContain("第二项");
    expect(out).not.toContain("**");
    expect(out).toContain("1. 序号项");
    expect(out).toContain("引用行");
    expect(out).not.toContain(">");
  });

  it("粗体内含单个星号也能渲染", () => {
    const { container } = render(<div>{renderRich("**3*4=12** 是结论")}</div>);
    expect(container.querySelector("strong")?.textContent).toBe("3*4=12");
    expect(container.textContent).not.toContain("**");
  });

  it("标题渲染为粗体行不放大", () => {
    const { container } = render(<div>{renderRich("## 小节\n正文")}</div>);
    expect(container.querySelector("strong")?.textContent).toBe("小节");
  });
});

describe("plainTextPreview 预览剥离（复制仍用原文）", () => {
  it("剥离粗体/标题/分隔线/列表/链接/代码围栏", () => {
    const raw = "# 标题\n**要点**在这里。\n---\n- 第一项\n看 [文档](https://example.com) 和 `code`";
    const out = plainTextPreview(raw);
    expect(out).toContain("标题");
    expect(out).toContain("要点在这里。");
    expect(out).toContain("第一项");
    expect(out).toContain("看 文档 和 code");
    expect(out).not.toContain("**");
    expect(out).not.toContain("---");
    expect(out).not.toContain("#");
    expect(out).not.toContain("https://");
  });

  it("普通文本原样保留", () => {
    expect(plainTextPreview("好呀，那就这么定了。")).toBe("好呀，那就这么定了。");
  });
});

describe("retryHintText 重试提示", () => {
  it("原因+等待秒数+次数齐全，秒数向上取整至少 1 秒", () => {
    expect(
      retryHintText({ attempt: 1, maxAttempts: 3, delayMs: 500, reason: "请求太频繁（限流）" }),
    ).toBe("请求太频繁（限流），1 秒后自动重试（第 1/3 次）…");
    expect(
      retryHintText({ attempt: 2, maxAttempts: 3, delayMs: 30_000, reason: "服务繁忙" }),
    ).toContain("30 秒后自动重试（第 2/3 次）");
  });
});
