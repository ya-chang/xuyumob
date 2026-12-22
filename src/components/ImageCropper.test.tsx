import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ImageCropper } from "./ImageCropper";

function pngFile(): File {
  return new File([new Uint8Array([137, 80, 78, 71])], "a.png", { type: "image/png" });
}

describe("ImageCropper", () => {
  it("方形头像：滑杆缩放、取消与确认（canvas 不可用退化原图 data URL）", async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ImageCropper file={pngFile()} aspect="square" title="裁剪头像" onCancel={onCancel} onConfirm={onConfirm} />,
    );
    expect(screen.getByTestId("image-cropper")).toBeTruthy();
    expect(screen.getByTestId("cropper-stage")).toBeTruthy();
    const zoom = screen.getByTestId("cropper-zoom") as HTMLInputElement;
    fireEvent.change(zoom, { target: { value: "2" } });
    expect(Number(zoom.value)).toBe(2);
    fireEvent.click(screen.getByTestId("cropper-reset"));
    expect(Number((screen.getByTestId("cropper-zoom") as HTMLInputElement).value)).toBe(1);
    fireEvent.click(screen.getByTestId("cropper-confirm"));
    await vi.waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(String(onConfirm.mock.calls[0][0]).startsWith("data:image/png")).toBe(true);
    // 处理中取消禁用（防取消后确认回调又写入），处理完恢复
    await vi.waitFor(() => expect(screen.getByTestId("cropper-cancel")).not.toBeDisabled());
    fireEvent.click(screen.getByTestId("cropper-cancel"));
    expect(onCancel).toHaveBeenCalled();
  });

  it("宽幅背景：16:9 舞台", () => {
    render(
      <ImageCropper file={pngFile()} aspect="wide" title="裁剪封面" onCancel={() => undefined} onConfirm={() => undefined} />,
    );
    const stage = screen.getByTestId("cropper-stage") as HTMLElement;
    expect(stage.className).toContain("cropper__stage--wide");
    expect(stage.style.aspectRatio).toBe(String(16 / 9));
  });
});
