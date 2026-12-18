import { useCallback, useEffect } from 'react'
import Icon from './Icon'
import { TABS, getTab, type ListRow, type TabKey } from './data'
import { useAppStore, type Detail } from './store'

/* ---------- 列表行（头像 + 两行文字 + 右侧时间/角标/开关） ---------- */
function Row({ row, tab }: { row: ListRow; tab: TabKey }) {
  const push = useAppStore((s) => s.push)
  const toggles = useAppStore((s) => s.toggles)
  const togglePlugin = useAppStore((s) => s.togglePlugin)

  const open = () => {
    if (tab === 'moments') return
    const kind: Detail['kind'] =
      tab === 'messages' ? 'chat' : tab === 'contacts' ? 'contact' : 'plugin'
    push({ tab, rowId: row.id, title: row.title, avatar: row.avatar, color: row.color, kind })
  }

  return (
    <div className="row" onClick={open} role="button" tabIndex={0}
      onKeyDown={(e) => { if (e.key === 'Enter') open() }}>
      <div className="avatar" style={{ background: row.color }}>{row.avatar}</div>
      <div className="row-main">
        <div className="row-title">{row.title}</div>
        <div className="row-sub">{row.sub}</div>
      </div>
      <div className="row-tail" onClick={(e) => { if (row.toggle) e.stopPropagation() }}>
        {row.toggle ? (
          <button
            className="switch"
            role="switch"
            aria-checked={toggles[row.id] ?? row.on ?? false}
            aria-label={`${row.title} 开关`}
            onClick={() => togglePlugin(row.id)}
          />
        ) : (
          <>
            {row.badge ? <span className="badge">{row.badge}</span> : null}
            <span className="time">{row.tail}</span>
          </>
        )}
      </div>
    </div>
  )
}

/* ---------- 详情页 ---------- */
function DetailScreen({ detail }: { detail: Detail }) {
  const pop = useAppStore((s) => s.pop)

  const body = () => {
    if (detail.kind === 'chat') {
      return (
        <div className="chat">
          <div className="bubble them">你刚才那句，倒像是有心事。</div>
          <div className="bubble me">没有，只是觉得秋天来得早了些。</div>
          <div className="bubble them">那便添件衣裳，别着了凉。</div>
        </div>
      )
    }
    if (detail.kind === 'contact') {
      return (
        <div className="kv-list">
          <div className="kv"><span>类型</span><span>本地角色</span></div>
          <div className="kv"><span>提示词包</span><span>可单角色生效</span></div>
          <div className="kv"><span>记忆</span><span>仅存于此设备</span></div>
          <div className="kv"><span>数据导出</span><span>手动 JSON</span></div>
        </div>
      )
    }
    return (
      <div className="kv-list">
        <div className="kv"><span>类型</span><span>数据值插件</span></div>
        <div className="kv"><span>JS 执行</span><span>拒绝</span></div>
        <div className="kv"><span>provider</span><span>拒绝</span></div>
        <div className="kv"><span>来源</span><span>registry.json 双源</span></div>
      </div>
    )
  }

  return (
    <div className="screen detail-screen">
      <header className="navbar">
        <button className="nav-back" onClick={() => pop()} aria-label="返回">
          <Icon name="chevron-left" size={26} />
        </button>
        <h1>{detail.title}</h1>
        <span className="nav-spacer" />
      </header>
      <div className="scroll">
        <div className="detail-hero">
          <div className="avatar lg" style={{ background: detail.color }}>{detail.avatar}</div>
          <h2>{detail.title}</h2>
          <p>本地数据 · 仅存于此设备</p>
        </div>
        {body()}
      </div>
      {detail.kind === 'chat' && (
        <div className="composer">
          <input type="text" placeholder="发消息…" enterKeyHint="send" autoComplete="off" />
          <button aria-label="发送"><Icon name="send" size={18} /></button>
        </div>
      )}
    </div>
  )
}

/* ---------- 列表页 ---------- */
function ListScreen({ tab }: { tab: TabKey }) {
  const cfg = getTab(tab)
  return (
    <div className="screen list-screen">
      <header className="navbar">
        <span className="nav-spacer" />
        <h1>{cfg.title}</h1>
        <button className="nav-action" aria-label={cfg.action === 'plus' ? '添加' : '更多'}>
          <Icon name={cfg.action ?? 'more-horizontal'} size={24} />
        </button>
      </header>
      {tab === 'moments' ? (
        <div className="scroll">
          <div className="placeholder">
            <Icon name="camera" size={40} />
            <strong>朋友圈</strong>
            <span>首版占位，内容不做</span>
          </div>
        </div>
      ) : (
        <div className="scroll">
          <div className="rows">
            {cfg.rows.map((r) => <Row key={r.id} row={r} tab={tab} />)}
          </div>
        </div>
      )}
    </div>
  )
}

/* ---------- 应用根：全屏铺满，无手机外框 ---------- */
export default function App() {
  const { tab, stack, setTab, pop, markBooted, booted } = useAppStore()

  useEffect(() => { markBooted() }, [markBooted])

  // Android 硬件返回键 / 桌面调试 Escape：逐层退栈，不退应用
  const onKey = useCallback((e: KeyboardEvent) => {
    if (e.key === 'Escape' || e.key === 'Backspace') {
      const target = e.target as HTMLElement
      if (/INPUT|TEXTAREA/.test(target.tagName)) return
      if (pop()) e.preventDefault()
    }
  }, [pop])
  useEffect(() => {
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onKey])

  return (
    <div className="app" data-testid="boot-state" data-booted={booted}>
      <div className="stage">
        <ListScreen tab={tab} />
        {stack.map((d, i) => <DetailScreen key={`${d.rowId}-${i}`} detail={d} />)}
      </div>
      <nav className="tabbar">
        {TABS.map((t) => (
          <button
            key={t.key}
            className={`tab ${t.key === tab ? 'active' : ''}`}
            onClick={() => setTab(t.key)}
            aria-current={t.key === tab ? 'page' : undefined}
          >
            <Icon name={t.icon} size={23} />
            <span>{t.label}</span>
          </button>
        ))}
      </nav>
    </div>
  )
}
