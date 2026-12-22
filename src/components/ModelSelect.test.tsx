import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { ModelSelect } from "./ModelSelect";

// 自绘模型下拉：98 个模型可搜索过滤、按前缀分组、点选回填、可手动输入。
const OPTIONS = [
  ...Array.from({ length: 60 }, (_, i) => `deepseek/model-${i}`),
  ...Array.from({ length: 38 }, (_, i) => `openai/gpt-${i}`),
];

function Harness({ onChange }: { onChange: (m: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <ModelSelect
      value={value}
      options={OPTIONS}
      testId="model"
      onChange={(m) => {
        setValue(m);
        onChange(m);
      }}
    />
  );
}

afterEach(cleanup);

describe("ModelSelect 自绘模型下拉", () => {
  it("展开显示全部 98 个并分组，搜索过滤，点选回填", async () => {
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    await userEvent.click(screen.getByTestId("model-toggle"));
    expect(screen.getByTestId("model-panel").textContent).toContain("共 98 个模型");
    expect(screen.getAllByTestId("model-option")).toHaveLength(98);
    expect(screen.getByTestId("model-panel").textContent).toContain("deepseek");
    expect(screen.getByTestId("model-panel").textContent).toContain("openai");

    await userEvent.type(screen.getByTestId("model"), "gpt-7");
    const opts = screen.getAllByTestId("model-option");
    expect(opts).toHaveLength(1);
    await userEvent.click(opts[0]);
    expect((screen.getByTestId("model") as HTMLInputElement).value).toBe("openai/gpt-7");
    expect(screen.queryByTestId("model-panel")).toBeNull();
  });

  it("无匹配时提示可手动输入，手动值保留", async () => {
    render(<Harness onChange={vi.fn()} />);
    await userEvent.type(screen.getByTestId("model"), "my-custom-model");
    expect(screen.getByTestId("model-panel").textContent).toContain("没有匹配的模型");
    expect((screen.getByTestId("model") as HTMLInputElement).value).toBe("my-custom-model");
  });
});
