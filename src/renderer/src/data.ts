// 首版本地数据占位。正式开发阶段替换为 global/kv.json + characters/<id>/config.yaml 的 Rust IPC 读写。
// 这里只放产品形状的假数据，验证栈式导航与列表布局，不接 engine/、不联网。

export type TabKey = 'messages' | 'contacts' | 'moments' | 'plugins'

export interface ListRow {
  id: string
  avatar: string
  color: string
  title: string
  sub: string
  tail: string
  badge?: number
  toggle?: boolean
  on?: boolean
}

export interface TabConfig {
  key: TabKey
  label: string
  icon: string
  title: string
  rows: ListRow[]
  action?: string
}

export const TABS: TabConfig[] = [
  {
    key: 'messages',
    label: '消息',
    icon: 'message-circle',
    title: '微信',
    action: 'plus',
    rows: [
      { id: 'm1', avatar: '絮', color: '#07c160', title: '絮语小助手', sub: '已为你导入 3 个角色，随时开始对话', tail: '刚刚', badge: 2 },
      { id: 'm2', avatar: '林', color: '#5b8cff', title: '林黛玉', sub: '你刚才说：这个秋天，倒是来得早了些…', tail: '10:32' },
      { id: 'm3', avatar: '诸', color: '#8a6bff', title: '诸葛亮', sub: '若按此法，胜负只在三回合之间', tail: '昨天' },
      { id: 'm4', avatar: '苏', color: '#ff7a45', title: '苏轼', sub: '哈哈哈，东坡肉净重三斤', tail: '周三' },
      { id: 'm5', avatar: '系', color: '#888', title: '系统通知', sub: '插件「暖色主题」已安装并生效', tail: '周一' }
    ]
  },
  {
    key: 'contacts',
    label: '通讯录',
    icon: 'users',
    title: '通讯录',
    action: 'plus',
    rows: [
      { id: 'c1', avatar: '林', color: '#5b8cff', title: '林黛玉', sub: '角色 · 温柔/敏感/诗词', tail: 'A' },
      { id: 'c2', avatar: '诸', color: '#8a6bff', title: '诸葛亮', sub: '角色 · 睿智/谨慎/谋略', tail: 'Z' },
      { id: 'c3', avatar: '苏', color: '#ff7a45', title: '苏轼', sub: '角色 · 豁达/幽默/美食', tail: 'S' },
      { id: 'c4', avatar: '武', color: '#ff4d4f', title: '武则天', sub: '角色 · 威严/果断/权谋', tail: 'W' },
      { id: 'c5', avatar: '李', color: '#20b2aa', title: '李白', sub: '角色 · 浪漫/豪放/酒脱', tail: 'L' }
    ]
  },
  {
    key: 'moments',
    label: '朋友圈',
    icon: 'camera',
    title: '朋友圈',
    rows: []
  },
  {
    key: 'plugins',
    label: '插件',
    icon: 'puzzle',
    title: '插件',
    action: 'more-horizontal',
    rows: [
      { id: 'p1', avatar: '安', color: '#07c160', title: '已安装', sub: '2 个插件 · 主题包单选生效中', tail: '' },
      { id: 'p2', avatar: '市', color: '#5b8cff', title: '插件市场', sub: 'registry.json · 双源兜底', tail: '' },
      { id: 'p3', avatar: '暖', color: '#ffb020', title: '暖色主题', sub: '主题包 · 颜色/间距/气泡已生效', tail: '', toggle: true, on: true },
      { id: 'p4', avatar: '古', color: '#8a6bff', title: '古风提示词', sub: '提示词包 · 仅对「林黛玉」生效', tail: '', toggle: true, on: true }
    ]
  }
]

export function getTab(key: TabKey): TabConfig {
  return TABS.find((t) => t.key === key)!
}
