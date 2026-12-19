// 导航提示（M3 审计⑨）：router 只解析路径参数，跨页一次性提示用模块单例传递。
// 消费方读取后必须清空，避免残留跳错页。
export const navHint: {
  /** P01 搜索命中聊天记录后，ChatPage 挂载时滚动定位并高亮该消息 */
  chatAnchor?: string;
  /** P01/P02「导入角色卡」入口：NewFriendPage 挂载时直接展开导入面板 */
  friendPageTab?: "import";
} = {};

export function takeChatAnchor(): string | undefined {
  const v = navHint.chatAnchor;
  delete navHint.chatAnchor;
  return v;
}

export function takeFriendPageTab(): "import" | undefined {
  const v = navHint.friendPageTab;
  delete navHint.friendPageTab;
  return v;
}
