import { useCallback, useRef, type MutableRefObject, type RefObject } from 'react'
import {
  ArrowSortDownLines20Regular,
  Compose20Regular,
  Delete20Regular,
  Dismiss12Regular,
  PanelLeft20Regular,
  Search16Regular,
} from '@fluentui/react-icons'
import type { NotebookSummary, PageSummary } from '../model'
import { ActionMenu, ActionMenuDivider } from '../ActionMenu'
import { writePreference, type ShellLayout } from '../shell/preferences'
import { openFullTextSearch } from '../search/FullTextSearch'
import { PendingToolbar } from '../ai-assistant/PendingFiling'
import type { PendingFiling } from '../ai-assistant/usePendingFiling'
import { PanelResizer } from '../components/PanelResizer'
import type { ListScope } from '../shell/Sidebar'
import { VirtualNoteList, type ListDensity, type NoteMenuItem } from '../shell/NoteList'
import type { useNoteListBrowse } from '../hooks/useNoteListBrowse'
import type { useWorkspaceData } from '../data/useWorkspaceData'
import { DueBanner } from '../shell/DueBanner'
import { listOrderLabels, type ListOrder } from '../shell/browse'
import { findQuickCaptureTarget } from '../workspaceNavigation'
import { keyHint } from '../shell/keys'
import { requestConfirm } from '../components/confirmDialog'
import { showToast } from '../components/toast'
import { exportMarkdownArchive, exportPageAsMarkdown, type FileTransferContext } from '../data/fileTransfer'
import type { OpenPageOptions } from '../hooks/usePageNavigation'

type BrowseState = ReturnType<typeof useNoteListBrowse>
type WorkspaceData = ReturnType<typeof useWorkspaceData>

export function useListRowHandlers({
  listScope,
  listPages,
  activePage,
  directChildCounts,
  transferContextRef,
  openPage,
  workspace,
  trashPage,
  setMovePageRequest,
}: {
  listScope: ListScope
  listPages: PageSummary[]
  activePage: string
  directChildCounts: Map<string, number>
  transferContextRef: MutableRefObject<FileTransferContext | undefined>
  openPage: (pageId: string, options?: OpenPageOptions) => void
  workspace: Pick<WorkspaceData, 'updatePage' | 'restorePage' | 'purgePage' | 'duplicatePage'>
  trashPage: (pageId: string, alwaysConfirm?: boolean) => Promise<boolean>
  setMovePageRequest: (page: PageSummary | undefined) => void
}) {
  const { updatePage, restorePage, purgePage, duplicatePage } = workspace
  const listHandlersRef = useRef({
    open: (_page: PageSummary, _focus: boolean) => {},
    toggleTodo: (_page: PageSummary) => {},
    remove: (_page: PageSummary) => {},
    menu: (_page: PageSummary): NoteMenuItem[] => [],
  })
  listHandlersRef.current = {
    open: (page, focus) => openPage(page.id, { trash: listScope.kind === 'trash', focus, keepSidebarCollapsed: listScope.kind !== 'notebook' }),
    toggleTodo: (page) => {
      const completedAt = page.completedAt ? undefined : new Date().toISOString()
      void updatePage(page.id, { completedAt }).then(() => {
        if (completedAt) {
          showToast(`已完成“${page.title || '待办'}”`, {
            action: { label: '撤销', run: () => { void updatePage(page.id, { completedAt: undefined }) } },
          })
        }
      })
    },
    remove: (page) => {
      if (listScope.kind === 'trash') return
      const position = listPages.findIndex((candidate) => candidate.id === page.id)
      const neighbor = listPages[position + 1] ?? listPages[position - 1]
      void trashPage(page.id)
        .then((trashed) => {
          if (!trashed) return
          if (page.id === activePage && neighbor) listHandlersRef.current.open(neighbor, false)
          showToast(`已将“${page.title || '无标题'}”移到回收站`, {
            action: {
              label: '撤销',
              run: () => {
                void restorePage(page.id).then(() =>
                  openPage(page.id, { sectionId: page.sectionId, kind: page.kind === 'task' ? 'task' : 'document', trash: false, reveal: false }),
                )
              },
            },
          })
        })
        .catch((error: unknown) => showToast(error instanceof Error ? error.message : '无法移到回收站', { kind: 'error' }))
    },
    menu: (page) =>
      listScope.kind === 'trash'
        ? [
            { label: '恢复', run: () => { void restorePage(page.id) } },
            'divider',
            {
              label: '永久删除',
              destructive: true,
              run: () => {
                void (async () => {
                  if (!(await requestConfirm({ title: `永久删除“${page.title}”？`, description: '此操作无法撤销。', confirmLabel: '永久删除', destructive: true }))) return
                  try { await purgePage(page.id) } catch (error) { showToast(error instanceof Error ? error.message : '无法永久删除', { kind: 'error' }) }
                })()
              },
            },
          ]
        : page.kind === 'task'
          ? [
              { label: page.completedAt ? '标记为未完成' : '标记为完成', run: () => listHandlersRef.current.toggleTodo(page) },
              { label: page.important ? '取消重要' : '标记为重要', run: () => { void updatePage(page.id, { important: !page.important }) } },
              page.reminderAt
                ? { label: '清除提醒', run: () => { void updatePage(page.id, { reminderAt: undefined, recurrenceRule: undefined }) } }
                : { label: '1 小时后提醒', run: () => { void updatePage(page.id, { reminderAt: new Date(Date.now() + 60 * 60 * 1000).toISOString() }) } },
              'divider',
              { label: '移到回收站', destructive: true, run: () => listHandlersRef.current.remove(page) },
            ]
          : [
              { label: page.favorite ? '取消置顶' : '置顶', run: () => { void updatePage(page.id, { favorite: !page.favorite }) } },
              { label: '创建副本', run: () => { void duplicatePage(page.id).then((id) => openPage(id, { sectionId: page.sectionId, kind: 'document', trash: false })) } },
              { label: '移动到…', run: () => setMovePageRequest(page) },
              { label: '导出为 Markdown (.md)', run: () => { void exportPageAsMarkdown(transferContextRef.current!, page) } },
              ...((directChildCounts.get(page.id) ?? 0) > 0
                ? [{ label: '导出含子页面 (.zip)', run: () => { void exportMarkdownArchive(transferContextRef.current!, { kind: 'page-tree', pageId: page.id }) } }]
                : []),
              'divider',
              { label: '移到回收站', destructive: true, run: () => listHandlersRef.current.remove(page) },
            ],
  }

  const openFromList = useCallback((page: PageSummary, focus: boolean) => listHandlersRef.current.open(page, focus), [])
  const toggleTodoFromList = useCallback((page: PageSummary) => listHandlersRef.current.toggleTodo(page), [])
  const removeFromList = useCallback((page: PageSummary) => listHandlersRef.current.remove(page), [])
  const listMenu = useCallback((page: PageSummary) => listHandlersRef.current.menu(page), [])

  return { listHandlersRef, openFromList, toggleTodoFromList, removeFromList, listMenu }
}

export function NoteListPane({
  browseState,
  sidebarVisible,
  toggleSidebar,
  setTasksOrder,
  setNotesOrder,
  grouped,
  setGrouped,
  density,
  setDensity,
  accessibleTrashPages,
  confirmEmptyTrash,
  createInScope,
  createPendingNote,
  listSearchRef,
  query,
  setQuery,
  openFromList,
  searchAll,
  setSearchAll,
  nowMs,
  toggleTodoFromList,
  chooseScope,
  pendingFiling,
  openAISettings,
  openPage,
  addTodo,
  activePage,
  removeFromList,
  directChildCounts,
  scheduleDocumentPrefetch,
  listMenu,
  scopeKey,
  notebooks,
  onOpenServicesSettings,
  layout,
  listVisible,
  listWidth,
  setListWidth,
}: {
  browseState: BrowseState
  sidebarVisible: boolean
  toggleSidebar: () => void
  setTasksOrder: (order: ListOrder) => void
  setNotesOrder: (order: ListOrder) => void
  grouped: boolean
  setGrouped: (grouped: boolean) => void
  density: ListDensity
  setDensity: (density: ListDensity) => void
  accessibleTrashPages: PageSummary[]
  confirmEmptyTrash: () => Promise<void>
  createInScope: () => Promise<void>
  createPendingNote: () => Promise<void>
  listSearchRef: RefObject<HTMLInputElement | null>
  query: string
  setQuery: (value: string) => void
  openFromList: (page: PageSummary, focus: boolean) => void
  searchAll: boolean
  setSearchAll: (value: boolean) => void
  nowMs: number
  toggleTodoFromList: (page: PageSummary) => void
  chooseScope: (scope: ListScope) => void
  pendingFiling: PendingFiling
  openAISettings: () => void
  openPage: (pageId: string) => void
  addTodo: (title: string) => Promise<boolean>
  activePage: string
  removeFromList: (page: PageSummary) => void
  directChildCounts: Map<string, number>
  scheduleDocumentPrefetch: (pageId: string) => void
  listMenu: (page: PageSummary) => NoteMenuItem[]
  scopeKey: string
  notebooks: NotebookSummary[]
  onOpenServicesSettings: () => void
  layout: ShellLayout
  listVisible: boolean
  listWidth: number
  setListWidth: (width: number) => void
}) {
  const { scopeTitle, scopeSubtitle, listScope, listOrder, listPages, searching, bannerItems, banner, listSections, listTerms, notebookName, listTimeOf, documentPages } = browseState

  const creatingTask = useRef(false)
  const quickTarget = findQuickCaptureTarget(notebooks)
  const destination = listScope.kind === 'pending' ? '待处理'
    : listScope.kind === 'notebook' ? scopeTitle
    : notebooks.find(book => book.id === quickTarget?.notebookId)?.name
  const createTitle = listScope.kind === 'tasks' ? '新建待办' : destination ? `新建笔记到「${destination}」` : '新建笔记本'
  return (
    <section className="note-list-pane" aria-label="笔记列表">
      <header className="note-list-header" data-tauri-drag-region>
        {!sidebarVisible && (
          <button type="button" className="toolbar-icon-button" aria-label="显示边栏" title={`显示边栏（${keyHint('sidebar')}）`} onClick={toggleSidebar}>
            <PanelLeft20Regular />
          </button>
        )}
        <div className="note-list-titles" data-tauri-drag-region>
          <h2 data-tauri-drag-region>{scopeTitle}</h2>
          <span data-tauri-drag-region>{scopeSubtitle}</span>
        </div>
        <ActionMenu
          label="排序与显示"
          trigger={<button type="button" className="toolbar-icon-button" aria-label="排序与显示" title="排序与显示"><ArrowSortDownLines20Regular /></button>}
        >
          <span className="action-menu-heading">排序方式</span>
          {(listScope.kind === 'tasks' ? (['due', 'updated', 'created', 'title'] as const) : (['updated', 'created', 'title'] as const)).map((order) => (
            <button
              key={order}
              className={listOrder === order ? 'selected' : undefined}
              onClick={() => {
                if (listScope.kind === 'tasks') {
                  setTasksOrder(order)
                  writePreference('notebook-tasks-order', order)
                } else {
                  setNotesOrder(order)
                  writePreference('notebook-notes-order', order)
                }
              }}
            >
              {listOrderLabels[order]}
            </button>
          ))}
          <ActionMenuDivider />
          <button className={grouped ? 'selected' : undefined} onClick={() => { setGrouped(!grouped); writePreference('notebook-list-grouped', grouped ? 'off' : 'on') }}>
            {listScope.kind === 'tasks' ? '按截止状态分组' : '按日期分组'}
          </button>
          <button className={density === 'compact' ? 'selected' : undefined} onClick={() => { const next = density === 'compact' ? 'cards' : 'compact'; setDensity(next); writePreference('notebook-list-density', next) }}>
            紧凑列表
          </button>
        </ActionMenu>
        {listScope.kind === 'trash' && accessibleTrashPages.length > 0 && (
          <button type="button" className="toolbar-icon-button" aria-label="清空回收站" title="清空回收站" onClick={() => void confirmEmptyTrash()}>
            <Delete20Regular />
          </button>
        )}
        {listScope.kind !== 'trash' && (
          <button
            type="button"
            className="toolbar-icon-button"
            aria-label={listScope.kind === 'tasks' ? '新建待办' : '新建笔记'}
            title={`${createTitle}（${keyHint('newNote')}）`}
            onClick={() => { void createInScope() }}
          >
            <Compose20Regular />
          </button>
        )}
      </header>
      <div className="note-list-search">
        <Search16Regular aria-hidden="true" />
        <input
          ref={listSearchRef}
          type="text"
          value={query}
          spellCheck={false}
          placeholder={listScope.kind === 'tasks' ? '搜索待办' : listScope.kind === 'trash' ? '搜索回收站' : '搜索：多个词、"短语"、-排除、#标签'}
          aria-label="搜索"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setQuery('')
              event.currentTarget.blur()
            } else if ((event.key === 'ArrowDown' || event.key === 'Enter') && listPages[0]) {
              event.preventDefault()
              openFromList(listPages[0], event.key === 'Enter')
              if (event.key === 'ArrowDown') document.querySelector<HTMLElement>('.note-list-scroll')?.focus()
            }
          }}
        />
        {query ? (
          <button type="button" className="search-clear" aria-label="清除搜索" onClick={() => { setQuery(''); listSearchRef.current?.focus() }}>
            <Dismiss12Regular />
          </button>
        ) : (
          <kbd>{keyHint('search')}</kbd>
        )}
      </div>
      {searching && listScope.kind !== 'all' && listScope.kind !== 'trash' && (
        <div className="search-scope" role="radiogroup" aria-label="搜索范围">
          <button type="button" role="radio" aria-checked={!searchAll} className={!searchAll ? 'selected' : undefined} onClick={() => setSearchAll(false)}>仅{scopeTitle}</button>
          <button type="button" role="radio" aria-checked={searchAll} className={searchAll ? 'selected' : undefined} onClick={() => setSearchAll(true)}>全部笔记</button>
        </div>
      )}
      {searching && (
        <button type="button" className="search-full-text" onClick={() => openFullTextSearch(query.trim())}>
          <Search16Regular aria-hidden="true" />在正文中搜索“{query.trim()}”<kbd>{keyHint('fullText')}</kbd>
        </button>
      )}
      {!searching && (listScope.kind === 'all' || listScope.kind === 'tasks') && (
        <DueBanner
          items={bannerItems}
          now={nowMs}
          onOpen={(page) => openFromList(page, false)}
          onComplete={(page) => toggleTodoFromList(page)}
          onSnooze={(page) => banner.snooze(page, 60)}
          onDismiss={(page) => banner.dismiss(page)}
          onShowAll={() => { chooseScope({ kind: 'tasks' }); setTasksOrder('due') }}
        />
      )}
      {listScope.kind === 'pending' && !searching && (
        <PendingToolbar filing={pendingFiling} openAISettings={openAISettings} onOpenPage={openPage} />
      )}
      {listScope.kind === 'tasks' && !searching && (
        <form
          className="todo-quick-add"
          onSubmit={(event) => {
            event.preventDefault()
            const input = event.currentTarget.elements.namedItem('todo-title') as HTMLInputElement
            const title = input.value.trim()
            if (!title || creatingTask.current) return
            creatingTask.current = true
            const submitted = input.value
            void addTodo(title).then(saved => {
              if (saved && input.value === submitted) input.value = ''
            }).finally(() => { creatingTask.current = false })
          }}
        >
          <span className="todo-check" aria-hidden="true" />
          <input name="todo-title" type="text" placeholder="添加待办，按回车保存" aria-label="添加待办" autoComplete="off" />
        </form>
      )}
      {listPages.length ? (
        <VirtualNoteList
          sections={listSections}
          density={density}
          selectedId={activePage}
          terms={listTerms}
          showNotebook={listScope.kind !== 'notebook'}
          notebookName={notebookName}
          timeOf={listTimeOf}
          now={nowMs}
          onOpen={openFromList}
          onToggleTodo={toggleTodoFromList}
          onDelete={removeFromList}
          childCounts={directChildCounts}
          onPrefetch={scheduleDocumentPrefetch}
          menu={listMenu}
          resetKey={`${scopeKey}|${searching ? 'search' : listOrder}`}
        />
      ) : (
        <div className="note-list-empty">
          {searching ? (
            <>
              <strong>没有找到“{query.trim()}”</strong>
              <span>试试更短的关键词或拼音首字母。</span>
              {listScope.kind !== 'all' && !searchAll && <button type="button" onClick={() => setSearchAll(true)}>搜索全部笔记</button>}
            </>
          ) : listScope.kind === 'tasks' ? (
            <>
              <strong>没有待办</strong>
              <span>记下要做的事，到期前会在这里提醒。</span>
              <button type="button" onClick={() => { void createInScope() }}>新建待办</button>
            </>
          ) : listScope.kind === 'trash' ? (
            <>
              <strong>回收站是空的</strong>
              <span>移到回收站的笔记会保留在这里，可以随时恢复。</span>
            </>
          ) : listScope.kind === 'recent' ? (
            <>
              <strong>还没有同步过的笔记</strong>
              <span>连接坚果云后，同步完成的笔记会出现在这里。</span>
            </>
          ) : listScope.kind === 'favorites' ? (
            <>
              <strong>还没有置顶的笔记</strong>
              <span>在笔记上点右键，选择“置顶”。</span>
            </>
          ) : listScope.kind === 'pending' ? (
            <>
              <strong>待处理是空的</strong>
              <span>{`点边栏的“随手记”或按 ${keyHint('newPendingNote')} 随手记下想法，AI 会帮你放到合适的笔记本。`}</span>
              <button type="button" onClick={() => { void createPendingNote() }}>新建笔记</button>
            </>
          ) : (
            <>
              <strong>这里还没有笔记</strong>
              <span>{documentPages.length ? `按 ${keyHint('newNote')} 新建一篇。` : '已经在坚果云保存过笔记？连接后会自动恢复到这里。'}</span>
              {notebooks.length > 0 && <button type="button" onClick={() => { void createInScope() }}>新建笔记</button>}
              {!documentPages.length && <button type="button" className="secondary" onClick={onOpenServicesSettings}>连接坚果云</button>}
            </>
          )}
        </div>
      )}
      {layout !== 'narrow' && listVisible && (
        <PanelResizer label="调整笔记列表宽度" value={listWidth} min={260} max={480} onChange={setListWidth} resetValue={320} />
      )}
    </section>
  )
}
