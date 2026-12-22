// 导航提示（M3 审计⑨）：router 只解析路径参数，跨页一次性提示用模块单例传递。
// 消费方读取后必须清空，避免残留跳错页。
export const navHint: {
  /** P01 搜索命中聊天记录后，ChatPage 挂载时滚动定位并高亮该消息 */
  chatAnchor?: string;
  /** P01/P02 新建抽屉入口：NewFriendPage 挂载时直达对应分段（空白/模板/导入；
   *  persona = 导入人设文件行，1.0.15 B 组） */
  friendPageTab?: "blank" | "template" | "import" | "persona";
  /** P06「聊天背景」行：进入 P10 时定位到该朋友的单独聊天背景设置 */
  appearanceFriend?: string;
} = {};

export function takeChatAnchor(): string | undefined {
  const v = navHint.chatAnchor;
  delete navHint.chatAnchor;
  return v;
}

export function takeFriendPageTab(): "blank" | "template" | "import" | "persona" | undefined {
  const v = navHint.friendPageTab;
  delete navHint.friendPageTab;
  return v;
}
