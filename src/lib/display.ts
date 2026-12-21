// 显示名口径（定版 Demo）：名字是网名，备注是显示名——
// 备注优先显示（消息列表/通讯录/详情标题/动态作者全域一致），
// 备注为空（null/空串/纯空白）时回落网名；搜索仍同时匹配网名与备注。

export function displayName(f: { name?: string | null; remark?: string | null }): string {
  const remark = f.remark?.trim();
  if (remark) return remark;
  return f.name?.trim() ?? "";
}
