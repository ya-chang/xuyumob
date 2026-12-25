// 批次D theme 深拆（第一步）：纯配置类型与定版预设从 theme.ts 抽出，
// 无副作用、无 IO；theme.ts 转出（re-export）保持既有 import 路径不变。

export interface ThemeConfig {
  dark: "system" | "light" | "dark";
  accent: string; // 预设色板 hex
  smooth: number; // 0-100 圆滑程度（全局含导航栏/弹窗/输入栏）
  fontScale: number; // 85-130 应用字号（%）：唯一倍率 --font-scale，tokens --fs-* 阶梯同源乘算；系统字号（textZoom）在其外叠加
  chatBg: string | null; // 全局聊天背景（压缩后 data URL）
  /** P11 主题包叠加变量（白名单已在 Rust 侧校验，含 1.0.22 玻璃/气泡/基础色变量）；空对象=未启用主题包 */
  cssVars?: Record<string, string>;
  /** 1.0.27 链路修复：手调变量子集（cssVars 里属于用户而非主题包的键）。
   *  随主题镜像进 settings/备份，是恢复后区分「手调」与「包变量」的溯源；
   *  缺失（旧备份）时对账按手调键白名单保守保留，其余无包对应键清除。 */
  cssUserVars?: Record<string, string>;
  /** 1.0.27：已启用主题包叠加顺序（后者覆盖同名变量）。随主题进备份，
   *  恢复/换机后冲突赢家不翻转；localStorage packOrder 为运行时副本。 */
  packOrder?: string[];
}

/** 定版强调色五色（06 Demo）：蓝灰 / 松绿 / 陶土 / 黛紫 / 墨灰，全 App 唯一强调。 */
export const ACCENT_PRESETS: Array<[string, string]> = [
  ["#476b9c", "蓝灰"],
  ["#5f7d6a", "松绿"],
  ["#8d6a5f", "陶土"],
  ["#6a5f8d", "黛紫"],
  ["#4a4f55", "墨灰"],
];

export const DEFAULT_THEME: ThemeConfig = {
  dark: "system",
  accent: "#476b9c",
  smooth: 50,
  fontScale: 100,
  chatBg: null,
};
