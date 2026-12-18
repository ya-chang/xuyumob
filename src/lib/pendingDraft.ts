// P08 → P07 的预填草稿暂存（模板创建 / 导入预览确认后进入编辑页）。
import type { FriendInput } from "./api";

let pending: FriendInput | null = null;

export function setPendingDraft(draft: FriendInput | null): void {
  pending = draft;
}

export function takePendingDraft(): FriendInput | null {
  const d = pending;
  pending = null;
  return d;
}
