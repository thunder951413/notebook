import { ChevronRight16Regular, Document20Regular, FolderOpen20Regular } from '@fluentui/react-icons'
import { useEffect, useRef, useState } from 'react'
import type { PageSummary } from '../model'

const CHILD_BATCH_SIZE = 60

export interface EmptyParentPageProps {
  title: string
  icon?: string
  pages: PageSummary[]
  /** Direct children per page id, for the "N 个子笔记" of children that are folders themselves. */
  childCounts: ReadonlyMap<string, number>
  /** Omit the standalone title block when rendered beneath the paper header. */
  embeddedHeader?: boolean
  onOpen: (pageId: string) => void
  /** Start writing a body: the overview gives way to the editor. */
  onCompose: () => void
}

/**
 * What a note with no body but sub-notes shows instead of a blank editor: its
 * sub-notes, as a list. Writing a body stays one click away.
 */
export function EmptyParentPage({ title, icon, pages, childCounts, embeddedHeader = false, onOpen, onCompose }: EmptyParentPageProps) {
  const name = title.trim() || '无标题'
  // A restored notebook root can have thousands of children. Don't mount
  // them all while the user is trying to open search during startup.
  const [limit, setLimit] = useState(CHILD_BATCH_SIZE)
  const moreRef = useRef<HTMLButtonElement>(null)
  const hasMore = pages.length > limit
  useEffect(() => {
    const button = moreRef.current
    if (!button || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setLimit(limit + CHILD_BATCH_SIZE)
    }, { root: button.closest('.paper-overview-scroll'), rootMargin: '600px 0px' })
    observer.observe(button)
    return () => observer.disconnect()
  }, [hasMore, limit])
  return <aside className={`empty-parent-page ${embeddedHeader ? 'embedded' : ''}`} role="note" aria-label="目录页提示">
    {embeddedHeader ? <p className="empty-parent-page-caption"><strong>这是一个目录页</strong> · {pages.length} 个子笔记</p> : <header className="empty-parent-page-head">
      <span className="empty-parent-page-icon" aria-hidden="true">{icon || <FolderOpen20Regular />}</span>
      <div>
        <h2>{name}</h2>
        <p><strong>这是一个目录页</strong> · {pages.length} 个子笔记</p>
      </div>
    </header>}
    <nav aria-label="子笔记快捷入口">
      <ul>
        {pages.slice(0, limit).map((page) => {
          const nested = childCounts.get(page.id) ?? 0
          return <li key={page.id}>
            <button type="button" onClick={() => onOpen(page.id)}>
              <span className="empty-parent-page-glyph" aria-hidden="true">{page.icon || (nested ? <FolderOpen20Regular /> : <Document20Regular />)}</span>
              <span className="empty-parent-page-text">
                <span className="empty-parent-page-name">{page.title.trim() || '无标题页面'}</span>
                <small>{page.preview.trim() || (nested ? `${nested} 个子笔记` : '没有更多内容')}</small>
              </span>
              {nested > 0 && <span className="empty-parent-page-count" title={`${nested} 个子笔记`}>{nested}</span>}
              <ChevronRight16Regular aria-hidden="true" />
            </button>
          </li>
        })}
      </ul>
      {hasMore && <button type="button" ref={moreRef} onClick={() => setLimit(limit + CHILD_BATCH_SIZE)}>显示更多子笔记</button>}
    </nav>
    <button type="button" className="empty-parent-page-compose" onClick={onCompose}>添加正文…</button>
  </aside>
}
