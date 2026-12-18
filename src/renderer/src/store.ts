import { create } from 'zustand'
import type { TabKey } from './data'

// 栈式导航：stack[0..n] 为 push 进来的详情页；列表页是栈底（stack 为空）。
// Android 返回键 / Escape 调用 pop() 逐层退栈；栈空时退栈无效（不退出应用，由 Tauri 壳处理）。
export interface Detail {
  tab: TabKey
  rowId: string
  title: string
  avatar: string
  color: string
  kind: 'chat' | 'contact' | 'plugin'
}

interface AppState {
  tab: TabKey
  stack: Detail[]
  booted: boolean
  // 插件开关状态（首版只做本地 UI 验证，未持久化，V4 再接本地存储）
  toggles: Record<string, boolean>
  setTab: (tab: TabKey) => void
  push: (detail: Detail) => void
  pop: () => boolean
  togglePlugin: (id: string) => void
  markBooted: () => void
}

export const useAppStore = create<AppState>((set, get) => ({
  tab: 'messages',
  stack: [],
  booted: false,
  toggles: {},
  setTab: (tab) => set({ tab, stack: [] }),
  push: (detail) => set((s) => ({ stack: [...s.stack, detail] })),
  pop: () => {
    const s = get()
    if (s.stack.length === 0) return false
    set({ stack: s.stack.slice(0, -1) })
    return true
  },
  togglePlugin: (id) =>
    set((s) => ({ toggles: { ...s.toggles, [id]: !(s.toggles[id] ?? true) } })),
  markBooted: () => set({ booted: true })
}))
