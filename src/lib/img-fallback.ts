// UI 重做轮 M6U-B：图片 onError 兜底——加载失败隐藏，不显破图。
// 覆盖裸 <img>（头像/表情/图片格/预览）；Avatar 组件走自身降级占位。
export function hideBrokenImg(e: { currentTarget: HTMLImageElement }): void {
  e.currentTarget.style.display = "none";
}
