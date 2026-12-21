// M7 表情包（用户素材「表情.zip」60 个 GIF，48×48 多帧，ISC/用户自有版权）。
// 文件名 = Unicode 码点 hex；点击面板插入对应 Unicode 字符，气泡内再映射回 GIF 渲染。
// 构建期由 vite 打包进产物（相对路径单份），不发网络请求。
const urls = import.meta.glob("../assets/emoji/*.gif", {
  eager: true,
  query: "?url",
  import: "default",
}) as Record<string, string>;

export interface Sticker {
  /** Unicode 字符（面板点击插入输入框，气泡里据此映射 GIF） */
  char: string;
  /** 素材原名（无障碍标签用） */
  name: string;
  /** 打包后的 GIF 地址 */
  url: string;
}

const MANIFEST: Array<[string, string, string]> = [
  ["1f600", "😀", "嘿嘿.gif"],
  ["1f603", "😃", "哈哈.gif"],
  ["1f604", "😄", "大笑.gif"],
  ["1f601", "😁", "嘻嘻.gif"],
  ["1f606", "😆", "斜眼笑.gif"],
  ["1f605", "😅", "苦笑.gif"],
  ["1f923", "🤣", "笑得满地打滚.gif"],
  ["1f602", "😂", "笑哭了.gif"],
  ["1f642", "🙂", "呵呵.gif"],
  ["1f643", "🙃", "倒脸.gif"],
  ["1f609", "😉", "眨眼.gif"],
  ["1f60a", "😊", "羞涩微笑.gif"],
  ["1f607", "😇", "微笑天使.gif"],
  ["1f970", "🥰", "喜笑颜开.gif"],
  ["1f60d", "😍", "花痴.gif"],
  ["1f929", "🤩", "好崇拜哦.gif"],
  ["1f618", "😘", "飞吻.gif"],
  ["1f617", "😗", "亲亲.gif"],
  ["263a-fe0f", "☺", "微笑.gif"],
  ["1f61a", "😚", "羞涩亲亲.gif"],
  ["1f619", "😙", "微笑亲亲.gif"],
  ["1f972", "🥲", "含泪的笑脸.gif"],
  ["1f60b", "😋", "好吃.gif"],
  ["1f61b", "😛", "吐舌.gif"],
  ["1f61c", "😜", "眨眼吐舌.gif"],
  ["1f92a", "🤪", "滑稽.gif"],
  ["1f61d", "😝", "眯眼吐舌.gif"],
  ["1f911", "🤑", "发财.gif"],
  ["1f917", "🤗", "抱抱.gif"],
  ["1f92d", "🤭", "不说.gif"],
  ["1f92b", "🤫", "安静的脸.gif"],
  ["1f914", "🤔", "想一想.gif"],
  ["1f910", "🤐", "闭嘴.gif"],
  ["1f928", "🤨", "挑眉.gif"],
  ["1f610", "😐", "冷漠.gif"],
  ["1f611", "😑", "无语.gif"],
  ["1f636", "😶", "沉默.gif"],
  ["1f60f", "😏", "得意.gif"],
  ["1f612", "😒", "不高兴.gif"],
  ["1f644", "🙄", "翻白眼.gif"],
  ["1f62c", "😬", "龇牙咧嘴.gif"],
  ["1f925", "🤥", "说谎.gif"],
  ["1f60c", "😌", "松了口气.gif"],
  ["1f614", "😔", "沉思.gif"],
  ["1f62a", "😪", "困.gif"],
  ["1f924", "🤤", "流口水.gif"],
  ["1f634", "😴", "睡着了.gif"],
  ["1f637", "😷", "感冒.gif"],
  ["1f912", "🤒", "发烧.gif"],
  ["1f915", "🤕", "受伤.gif"],
  ["1f922", "🤢", "恶心.gif"],
  ["1f92e", "🤮", "呕吐.gif"],
  ["1f927", "🤧", "打喷嚏.gif"],
  ["1f975", "🥵", "脸发烧.gif"],
  ["1f976", "🥶", "冷脸.gif"],
  ["1f974", "🥴", "头昏眼花.gif"],
  ["1f635", "😵", "晕头转向.gif"],
  ["1f92f", "🤯", "爆炸头.gif"],
  ["1f920", "🤠", "牛仔帽脸.gif"],
  ["1f973", "🥳", "聚会笑脸.gif"],
];

export const STICKERS: Sticker[] = MANIFEST.map(([hex, char, name]) => ({
  char,
  name,
  url: urls["../assets/emoji/" + hex + ".gif"] ?? "",
})).filter((s) => s.url);

/** 气泡内联渲染：消息文本里出现的包内表情字符替换为 GIF（32px，随行内文字基线）。 */
export const STICKER_BY_CHAR: Map<string, string> = new Map(
  STICKERS.map((s) => [s.char, s.url]),
);
const dataUrlCache = new Map<string, string>();

/**
 * 内置表情发送用：把打包内 GIF 读成本地 data URL（走现有 message_send_emoji，
 * contentType="emoji"）。只读应用自身资源、不发网络请求；按 url 缓存，
 * 避免每次点击重复读。失败抛错由调用方 toast，不静默吞。
 */
export async function stickerDataUrl(sticker: Sticker): Promise<string> {
  const hit = dataUrlCache.get(sticker.url);
  if (hit) return hit;
  const res = await fetch(sticker.url);
  if (!res.ok) throw new Error("表情读取失败，请重试");
  const blob = await res.blob();
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("表情读取失败，请重试"));
    reader.readAsDataURL(blob);
  });
  if (!dataUrl.startsWith("data:image/")) throw new Error("表情读取失败，请重试");
  dataUrlCache.set(sticker.url, dataUrl);
  return dataUrl;
}
