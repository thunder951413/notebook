import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { parseSearchQuery } from '@notebook/storage-renderer'
import MiniSearch from 'minisearch'
import { Button, Input } from '@fluentui/react-components'
import {
  Document20Regular,
  Search20Regular,
  Settings20Regular,
  Star16Filled,
  Star16Regular,
  WindowConsole20Regular,
} from '@fluentui/react-icons'
import { keyHint } from './shell/keys'
import { PAGE_ROWS, PalettePageIndex, paletteRows, titleMatches, type PalettePages } from './search/palettePages'

export type PaletteGroup = 'command' | 'page' | 'setting'

export interface PaletteItem {
  id: string
  group: PaletteGroup
  title: string
  subtitle?: string
  keywords?: string
  recent?: boolean
  dangerous?: boolean
  confirmDescription?: string
  confirmLabel?: string
  run: () => void | Promise<void>
}

interface CommandPaletteProps {
  open: boolean
  items: PaletteItem[]
  pages?: PalettePages
  searchPageIds?: (query: string, signal?: AbortSignal) => Promise<string[]>
  onClose: () => void
}

const PINNED_KEY = 'notebook-command-pins-v1'
const RECENT_COMMANDS_KEY = 'notebook-recent-commands-v1'
const groupLabels: Record<PaletteGroup, string> = { command: '命令', page: '页面', setting: '设置' }
const groupIcons = { command: <WindowConsole20Regular />, page: <Document20Regular />, setting: <Settings20Regular /> }

export function CommandPalette({ open, items, pages, searchPageIds, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [activeId, setActiveId] = useState<string>()
  const [confirmItem, setConfirmItem] = useState<PaletteItem>()
  const [composing, setComposing] = useState(false)
  const [content, setContent] = useState<{ text: string; search: typeof searchPageIds; ids: string[]; failed?: boolean }>()
  const [metadata, setMetadata] = useState<{ text: string; index: PalettePageIndex; ids: string[] }>()
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => readStringList(PINNED_KEY))
  const [recentCommandIds, setRecentCommandIds] = useState<string[]>(() => readStringList(RECENT_COMMANDS_KEY))
  const inputRef = useRef<HTMLInputElement>(null)
  const selectedRef = useRef<HTMLDivElement>(null)

  const text = open && !composing ? query.trim() : ''
  const normalized = text.toLowerCase()
  const quoted = useMemo(() => parseSearchQuery(text).phrases.length > 0, [text])
  const pageMap = pages?.byId
  const names = pages?.sectionNames
  const pageIndex = useMemo(() => pageMap?.size && names ? new PalettePageIndex(pageMap, names) : undefined, [pageMap, names])
  useEffect(() => () => pageIndex?.close(), [pageIndex])
  const direct = useMemo(() => pageMap && normalized && !quoted ? titleMatches(pageMap, normalized) : [], [pageMap, normalized, quoted])
  const currentContent = content?.text === text && content.search === searchPageIds ? content : undefined
  const currentMetadata = metadata?.text === normalized && metadata.index === pageIndex ? metadata : undefined
  const searching = (searchPageIds && text.length >= 2 && !currentContent)
    || (pageIndex && normalized && !quoted && direct.length < PAGE_ROWS && !currentMetadata)

  useEffect(() => {
    setMetadata(undefined)
    if (!pageIndex || !normalized || quoted || direct.length >= PAGE_ROWS) return
    return pageIndex.search(normalized, ids => setMetadata({ text: normalized, index: pageIndex, ids }))
  }, [pageIndex, normalized, quoted, direct])

  // Only the small set of commands and settings is indexed on the UI thread.
  const byId = useMemo(() => new Map(items.map((item) => [item.id, item])), [items])
  const index = useMemo(() => {
    const next = new MiniSearch({ fields: ['title', 'subtitle', 'keywords'], storeFields: ['id'], searchOptions: { fuzzy: 0.25, prefix: true, boost: { title: 4, keywords: 2 } } })
    next.addAll(Array.from(byId.values(), (item) => ({ id: item.id, title: item.title, subtitle: item.subtitle ?? '', keywords: item.keywords ?? '' })))
    return next
  }, [byId])

  const visibleItems = useMemo(() => {
    if (composing) return []
    if (normalized) {
      // Quoted page matches must come from the same literal check as full-text search.
      const localMatches = quoted ? [] : index.search(normalized)
        .map((result) => byId.get(String(result.id)))
        .filter((item): item is PaletteItem => Boolean(item))
      const contentPageIds = currentContent?.ids ?? []
      const metadataIds = currentMetadata?.ids ?? []
      const contentMatches = pages
        ? paletteRows(pages, [...direct, ...metadataIds, ...contentPageIds])
        : contentPageIds.flatMap((id) => byId.get(`page:${id}`) ?? [])
      return [...new Map([...localMatches, ...contentMatches].map((item) => [item.id, item])).values()]
        .sort((left, right) => matchPriority(left, normalized) - matchPriority(right, normalized))
    }
    const pinned = new Map(pinnedIds.map((id, position) => [id, position]))
    const recentCommands = new Map(recentCommandIds.map((id, position) => [id, position]))
    return [...byId.values(), ...(open && pages ? paletteRows(pages) : [])].sort((left, right) => {
      if (left.group !== right.group) return groupOrder(left.group) - groupOrder(right.group)
      if (left.group === 'command') {
        const leftPinned = pinned.get(left.id)
        const rightPinned = pinned.get(right.id)
        if (leftPinned !== undefined || rightPinned !== undefined) return (leftPinned ?? Number.MAX_SAFE_INTEGER) - (rightPinned ?? Number.MAX_SAFE_INTEGER)
        const leftRecent = recentCommands.get(left.id)
        const rightRecent = recentCommands.get(right.id)
        if (leftRecent !== undefined || rightRecent !== undefined) return (leftRecent ?? Number.MAX_SAFE_INTEGER) - (rightRecent ?? Number.MAX_SAFE_INTEGER)
      }
      if (left.group === 'page' && left.recent !== right.recent) return left.recent ? -1 : 1
      return 0
    })
  }, [open, composing, byId, currentContent, direct, index, currentMetadata, normalized, pages, pinnedIds, quoted, recentCommandIds])

  const grouped = useMemo(() => (['command', 'page', 'setting'] as PaletteGroup[]).map((group) => ({
    group,
    items: visibleItems.filter((item) => item.group === group).slice(0, group === 'setting' ? 6 : PAGE_ROWS),
  })).filter((section) => section.items.length), [visibleItems])
  const flatItems = grouped.flatMap((section) => section.items)

  useLayoutEffect(() => {
    if (open) inputRef.current?.focus()
    else {
      setQuery('')
      setComposing(false)
      setConfirmItem(undefined)
    }
  }, [open])

  useEffect(() => {
    setContent(undefined)
    // Single characters use only the light page metadata search.
    if (text.length < 2 || !searchPageIds) return
    // Deleting one character at a time starts a search on every pause; abort
    // the superseded one so stale full-body scans do not pile up.
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      void searchPageIds(text, controller.signal).then((ids) => {
        if (!controller.signal.aborted) setContent({ text, search: searchPageIds, ids })
      }).catch(() => {
        if (!controller.signal.aborted) setContent({ text, search: searchPageIds, ids: [], failed: true })
      })
    }, 160)
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [text, searchPageIds])

  useEffect(() => {
    if (!open) return
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== 'Escape' || composing || event.isComposing) return
      event.preventDefault()
      if (confirmItem) { setConfirmItem(undefined); window.requestAnimationFrame(() => inputRef.current?.focus()) }
      else onClose()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [composing, confirmItem, onClose, open])

  useEffect(() => {
    if (!open || !flatItems.length) { setActiveId(undefined); return }
    if (!flatItems.some((item) => item.id === activeId)) {
      const directPage = normalized ? flatItems.find((item) => item.group === 'page' && item.title.trim().toLocaleLowerCase() === normalized)
        ?? flatItems.find((item) => item.group === 'page' && item.title.trim().toLocaleLowerCase().startsWith(normalized)) : undefined
      setActiveId((directPage ?? flatItems[0])?.id)
    }
  }, [activeId, flatItems, open, normalized])

  useLayoutEffect(() => {
    selectedRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [activeId])

  if (!open) return null

  const execute = (item: PaletteItem) => {
    if (item.dangerous) {
      setConfirmItem(item)
      return
    }
    if (item.group === 'command') {
      setRecentCommandIds((current) => {
        const next = [item.id, ...current.filter((id) => id !== item.id)].slice(0, 12)
        globalThis.localStorage?.setItem(RECENT_COMMANDS_KEY, JSON.stringify(next))
        return next
      })
    }
    onClose()
    void Promise.resolve(item.run())
  }

  const confirmDangerous = () => {
    if (!confirmItem) return
    const item = confirmItem
    setConfirmItem(undefined)
    onClose()
    void Promise.resolve(item.run())
  }

  const togglePinned = (id: string) => {
    setPinnedIds((current) => {
      const next = current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
      globalThis.localStorage?.setItem(PINNED_KEY, JSON.stringify(next))
      window.requestAnimationFrame(() => inputRef.current?.focus())
      return next
    })
  }

  const moveActive = (direction: -1 | 1) => {
    if (!flatItems.length) return
    const current = Math.max(0, flatItems.findIndex((item) => item.id === activeId))
    setActiveId(flatItems[(current + direction + flatItems.length) % flatItems.length]?.id)
  }

  return <div className="command-palette-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <section className="command-palette" role="dialog" aria-modal="true" aria-label="命令面板">
      {confirmItem ? <div className="command-confirmation" role="alertdialog" aria-modal="true" aria-label="确认危险操作" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setConfirmItem(undefined); window.requestAnimationFrame(() => inputRef.current?.focus()) } }}>
        <div className="command-confirmation-icon">!</div>
        <h2>{confirmItem.title}</h2>
        <p>{confirmItem.confirmDescription ?? '这项操作会修改或删除数据，请确认是否继续。'}</p>
        <div><Button autoFocus onClick={() => { setConfirmItem(undefined); window.requestAnimationFrame(() => inputRef.current?.focus()) }}>取消</Button><Button appearance="primary" onClick={confirmDangerous}>{confirmItem.confirmLabel ?? '确认执行'}</Button></div>
      </div> : <>
        <div className="command-palette-search"><Search20Regular /><Input ref={inputRef} value={query} onChange={(_, data) => { setQuery(data.value); setActiveId(undefined) }}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={(event) => { setQuery(event.currentTarget.value); setComposing(false) }}
          placeholder="搜索命令、页面标题、正文和设置…" aria-label="搜索命令、页面和设置" onKeyDown={(event) => {
          if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'ArrowDown') { event.preventDefault(); moveActive(1) }
          if (event.key === 'ArrowUp') { event.preventDefault(); moveActive(-1) }
          if (event.key === 'Enter') { event.preventDefault(); const item = flatItems.find((candidate) => candidate.id === activeId); if (item) execute(item) }
          if (event.key === 'Escape') { event.preventDefault(); onClose() }
        }} /><kbd>{keyHint('palette')}</kbd></div>
        <div className="command-palette-results" role="listbox" aria-label="命令面板结果" aria-activedescendant={activeId ? `palette-${activeId}` : undefined}>
          {grouped.length ? grouped.map((section) => <section key={section.group} className="command-palette-group">
            <header>{groupIcons[section.group]}<span>{groupLabels[section.group]}</span></header>
            {section.items.map((item) => <div key={item.id} ref={activeId === item.id ? selectedRef : undefined} id={`palette-${item.id}`} className={`command-palette-row ${activeId === item.id ? 'active' : ''} ${item.dangerous ? 'dangerous' : ''}`} role="option" aria-selected={activeId === item.id} onMouseMove={() => setActiveId(item.id)}>
              <button className="command-palette-main-action" onClick={() => execute(item)}><span><strong>{item.title}</strong>{item.subtitle && <small>{item.subtitle}</small>}</span>{item.recent && item.group === 'page' && <em>最近</em>}{item.dangerous && <em>需确认</em>}</button>
              {item.group === 'command' && <button className="command-pin" aria-label={pinnedIds.includes(item.id) ? `取消固定：${item.title}` : `固定命令：${item.title}`} title={pinnedIds.includes(item.id) ? '取消固定' : '固定到顶部'} onClick={() => togglePinned(item.id)}>{pinnedIds.includes(item.id) ? <Star16Filled /> : <Star16Regular />}</button>}
            </div>)}
          </section>) : <div className="command-palette-empty" role="status">
            <Search20Regular />
            <strong>{composing ? '正在输入…' : searching ? '正在搜索…' : currentContent?.failed ? '暂时无法搜索正文，请稍后重试。' : '没有匹配结果'}</strong>
            {!composing && !searching && !currentContent?.failed && <span>尝试输入页面标题、正文内容、功能名称或设置项。</span>}
          </div>}
        </div>
        <footer><span><kbd>↑</kbd><kbd>↓</kbd> 选择</span><span><kbd>Enter</kbd> 打开</span><span><kbd>Esc</kbd> 关闭</span></footer>
      </>}
    </section>
  </div>
}

function readStringList(key: string): string[] {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(key) ?? '[]') as unknown
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function groupOrder(group: PaletteGroup) {
  return group === 'command' ? 0 : group === 'page' ? 1 : 2
}

function matchPriority(item: PaletteItem, query: string) {
  const title = item.title.trim().toLocaleLowerCase()
  if (title === query) return item.group === 'page' ? 0 : 1
  if (title.startsWith(query)) return item.group === 'page' ? 2 : 3
  return 4
}
