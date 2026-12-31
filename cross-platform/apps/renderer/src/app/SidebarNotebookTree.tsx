import { useRef, type MutableRefObject } from 'react'
import {
  ChevronDown12Regular,
  ChevronRight12Regular,
  LockClosed16Regular,
  LockOpen16Regular,
} from '@fluentui/react-icons'
import type { NotebookSummary, PageSummary } from '../model'
import { ActionMenu, ActionMenuDivider } from '../ActionMenu'
import { flattenPageTree } from '../pageTree'
import { PageTreeRow, type PageTreeDropTarget, type PageTreeRowActions } from '../components/PageTreeRow'
import { chooseImport, exportMarkdownArchive, exportPageAsMarkdown, type FileTransferContext } from '../data/fileTransfer'
import type { ImportTarget } from '../components/ImportDialog'
import { requestConfirm } from '../components/confirmDialog'
import { showToast } from '../components/toast'
import { isPendingNotebook } from '../workspaceNavigation'
import type { ListScope } from '../shell/Sidebar'
import type { OpenPageOptions } from '../hooks/usePageNavigation'
import type { usePageTreeActions } from '../hooks/usePageTreeActions'
import type { useWorkspaceData } from '../data/useWorkspaceData'
import { syncLabels } from '../hooks/useCommandPaletteItems'
import { lastSyncSuccess, relativeTime } from '../sync/syncErrors'

type TreeActions = ReturnType<typeof usePageTreeActions>
type WorkspaceData = ReturnType<typeof useWorkspaceData>
const emptyPageList: PageSummary[] = []

export function useStablePageTreeRowActions({
  notebooks,
  activeNotebook,
  pagesBySection,
  createTreePage,
  setActiveNotebook,
  setCreateRequest,
  setIconPickerPage,
  updatePage,
  duplicatePage,
  openPage,
  movePageInTree,
  promotePageToNotebookRoot,
  setMovePageRequest,
  trashPage,
  pendingImportTarget,
  transferContextRef,
}: {
  notebooks: NotebookSummary[]
  activeNotebook: string
  pagesBySection: Map<string, PageSummary[]>
  createTreePage: TreeActions['createTreePage']
  setActiveNotebook: (id: string) => void
  setCreateRequest: (kind: 'notebook' | 'rootPage' | undefined) => void
  setIconPickerPage: (page: PageSummary | undefined) => void
  updatePage: WorkspaceData['updatePage']
  duplicatePage: WorkspaceData['duplicatePage']
  openPage: (pageId: string, options?: OpenPageOptions) => void
  movePageInTree: WorkspaceData['movePageInTree']
  promotePageToNotebookRoot: WorkspaceData['promotePageToNotebookRoot']
  setMovePageRequest: (page: PageSummary | undefined) => void
  trashPage: (pageId: string, alwaysConfirm?: boolean) => Promise<boolean>
  pendingImportTarget: MutableRefObject<ImportTarget | undefined>
  transferContextRef: MutableRefObject<FileTransferContext | undefined>
}): PageTreeRowActions {
  const latestRowHandlersRef = useRef<PageTreeRowActions | undefined>(undefined)
  latestRowHandlersRef.current = {
    createChildPage: (page) => { void createTreePage(page.id) },
    createSiblingPage: (page) => {
      if (page.notebookRoot) {
        setActiveNotebook(
          notebooks.find((owner) => owner.sections.some((ownerSection) => ownerSection.id === page.sectionId))?.id ?? activeNotebook,
        )
        setCreateRequest('rootPage')
        return
      }
      void createTreePage(page.parentPageId)
    },
    changeIcon: (page) => setIconPickerPage(page),
    updatePageProps: (page, patch) => { void updatePage(page.id, patch) },
    duplicatePage: (page) => { void duplicatePage(page.id).then((id) => openPage(id, { sectionId: page.sectionId, kind: 'document', trash: false })) },
    promoteToRoot: (page, variant) => {
      if (variant === 'pages') {
        const roots = (pagesBySection.get(page.sectionId) ?? emptyPageList).filter((item) => !item.parentPageId && item.id !== page.id)
        void movePageInTree(page.id, page.sectionId, undefined, Math.max(0, ...roots.map((item) => item.sortOrder ?? 0)) + 1000)
        return
      }
      void promotePageToNotebookRoot(page.id).then((sectionId) => openPage(page.id, { sectionId, kind: 'document', trash: false }))
    },
    requestMove: (page) => setMovePageRequest(page),
    trashPage: (page) => { void trashPage(page.id, true) },
    importInto: (page) => {
      pendingImportTarget.current = { sectionId: page.sectionId, parentPageId: page.id }
      chooseImport(transferContextRef.current!)
    },
    exportMarkdown: (page, includeChildren) => {
      if (includeChildren) void exportMarkdownArchive(transferContextRef.current!, { kind: 'page-tree', pageId: page.id })
      else void exportPageAsMarkdown(transferContextRef.current!, page)
    },
  }

  const rowActionsRef = useRef<PageTreeRowActions | undefined>(undefined)
  if (!rowActionsRef.current) {
    rowActionsRef.current = {
      createChildPage: (page) => latestRowHandlersRef.current?.createChildPage(page),
      createSiblingPage: (page) => latestRowHandlersRef.current?.createSiblingPage(page),
      changeIcon: (page) => latestRowHandlersRef.current?.changeIcon(page),
      updatePageProps: (page, patch) => latestRowHandlersRef.current?.updatePageProps(page, patch),
      duplicatePage: (page) => latestRowHandlersRef.current?.duplicatePage(page),
      promoteToRoot: (page, variant) => latestRowHandlersRef.current?.promoteToRoot(page, variant),
      requestMove: (page) => latestRowHandlersRef.current?.requestMove(page),
      trashPage: (page) => latestRowHandlersRef.current?.trashPage(page),
      importInto: (page) => latestRowHandlersRef.current?.importInto?.(page),
      exportMarkdown: (page, includeChildren) => latestRowHandlersRef.current?.exportMarkdown?.(page, includeChildren),
    }
  }
  return rowActionsRef.current
}

export function SidebarNotebookTree({
  notebooks,
  normalizedTreeFilter,
  privacyUnlocked,
  expandedNotebookId,
  setExpandedNotebookId,
  pagesBySection,
  notebookCounts,
  effectiveExpandedPageIds,
  pageDescendantCounts,
  activePage,
  pageDropTarget,
  setPageDropTarget,
  rowActions,
  onTreeActivate,
  treeActions,
  scheduleDocumentPrefetch,
  stopDocumentPrefetch,
  clearDropTarget,
  requestPrivacyAccess,
  chooseScope,
  setRenameRequest,
  setActiveNotebook,
  setCreateRequest,
  pendingImportTarget,
  transferContext,
  deleteNotebook,
}: {
  notebooks: NotebookSummary[]
  normalizedTreeFilter: string
  privacyUnlocked: boolean
  expandedNotebookId: string | undefined
  setExpandedNotebookId: (id: string | undefined) => void
  pagesBySection: Map<string, PageSummary[]>
  notebookCounts: Map<string, number>
  effectiveExpandedPageIds: Set<string>
  pageDescendantCounts: Map<string, number>
  activePage: string
  pageDropTarget: PageTreeDropTarget | undefined
  setPageDropTarget: (target: PageTreeDropTarget | undefined) => void
  rowActions: PageTreeRowActions
  onTreeActivate: (page: PageSummary, hasChildren: boolean) => void
  treeActions: Pick<TreeActions, 'togglePageExpanded' | 'setDropPosition' | 'dropPage'>
  scheduleDocumentPrefetch: (pageId: string) => void
  stopDocumentPrefetch: () => void
  clearDropTarget: () => void
  requestPrivacyAccess: (notebookId?: string) => void
  chooseScope: (scope: ListScope) => void
  setRenameRequest: (request: { kind: 'notebook'; id: string; name: string } | undefined) => void
  setActiveNotebook: (id: string) => void
  setCreateRequest: (kind: 'notebook' | 'rootPage' | undefined) => void
  pendingImportTarget: MutableRefObject<ImportTarget | undefined>
  transferContext: FileTransferContext
  deleteNotebook: WorkspaceData['deleteNotebook']
}) {
  const treeNotebooks = notebooks.filter((notebook) => !isPendingNotebook(notebook.id))
  const filteredNotebooks = normalizedTreeFilter
    ? treeNotebooks.filter((notebook) => {
        if (notebook.name.toLocaleLowerCase().includes(normalizedTreeFilter)) return true
        if (notebook.locked && !privacyUnlocked) return false
        return notebook.sections.some((section) =>
          (pagesBySection.get(section.id) ?? emptyPageList).some((page) => page.title.toLocaleLowerCase().includes(normalizedTreeFilter)),
        )
      })
    : treeNotebooks

  return (
    <div
      className="sidebar-tree"
      role="tree"
      aria-label="笔记本"
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setPageDropTarget(undefined)
      }}
    >
      {filteredNotebooks.length === 0 && <p className="sidebar-filter-empty">没有匹配的目录或页面</p>}
      {filteredNotebooks.map((notebook) => {
        const unlocked = !notebook.locked || privacyUnlocked
        const notebookNameMatches = Boolean(normalizedTreeFilter) && notebook.name.toLocaleLowerCase().includes(normalizedTreeFilter)
        const expanded = unlocked && (normalizedTreeFilter ? true : expandedNotebookId === notebook.id)
        const hasPages = unlocked && notebook.sections.some((section) => pagesBySection.get(section.id)?.length)
        return (
          <div key={notebook.id} className={`notebook-drive ${expanded ? 'expanded' : ''}`}>
            <ActionMenu
              openOnContext
              label={`${notebook.name}笔记本操作`}
              trigger={
                <button
                  type="button"
                  className={`sidebar-item notebook-item ${expanded ? 'selected' : ''} ${notebook.locked ? 'private' : ''}`}
                  aria-pressed={expanded}
                  aria-label={notebook.locked && !privacyUnlocked ? `${notebook.name}（已锁定）` : notebook.name}
                  onClick={() => {
                    if (notebook.locked && !privacyUnlocked) {
                      requestPrivacyAccess(notebook.id)
                      return
                    }
                    if (!normalizedTreeFilter && expandedNotebookId === notebook.id) {
                      setExpandedNotebookId(undefined)
                      return
                    }
                    chooseScope({ kind: 'notebook', id: notebook.id })
                  }}
                >
                  <span className="notebook-chevron" aria-hidden="true">
                    {expanded ? <ChevronDown12Regular /> : <ChevronRight12Regular />}
                  </span>
                  <span className="sidebar-item-icon notebook-emoji">{notebook.emoji || '📒'}</span>
                  <span className="sidebar-item-label">{notebook.name}</span>
                  {notebook.locked && (
                    <span className="notebook-lock-state" title={privacyUnlocked ? '已解锁' : '已锁定'}>
                      {privacyUnlocked ? <LockOpen16Regular /> : <LockClosed16Regular />}
                    </span>
                  )}
                  {unlocked && <span className="sidebar-count">{notebookCounts.get(notebook.id) ?? 0}</span>}
                </button>
              }
            >
              {notebook.locked && !privacyUnlocked ? (
                <button onClick={() => requestPrivacyAccess(notebook.id)}>解锁笔记本</button>
              ) : (
                <>
                  <button onClick={() => setRenameRequest({ kind: 'notebook', id: notebook.id, name: notebook.name })}>重命名笔记本</button>
                  <button onClick={() => { setActiveNotebook(notebook.id); setExpandedNotebookId(notebook.id); setCreateRequest('rootPage') }}>新建顶层页面</button>
                  {notebook.sections[0] && (
                    <button onClick={() => { pendingImportTarget.current = { sectionId: notebook.sections[0]!.id }; chooseImport(transferContext) }}>
                      导入 Markdown / 文本…
                    </button>
                  )}
                  <button onClick={() => { void exportMarkdownArchive(transferContext, { kind: 'notebook', notebookId: notebook.id }) }}>
                    导出笔记本为 Markdown (.zip)
                  </button>
                  <ActionMenuDivider />
                  <button
                    className="destructive-menu-item"
                    onClick={() => {
                      void (async () => {
                        if (!(await requestConfirm({ title: `删除笔记本“${notebook.name}”？`, description: '将删除其中全部页面、任务、附件和历史版本，此操作无法撤销。', confirmLabel: '删除笔记本', destructive: true }))) return
                        try {
                          await deleteNotebook(notebook.id)
                        } catch (error) {
                          showToast(error instanceof Error ? error.message : '无法删除笔记本', { kind: 'error' })
                        }
                      })()
                    }}
                  >
                    删除笔记本及全部内容
                  </button>
                </>
              )}
            </ActionMenu>
            {expanded && (
              <div className="sidebar-notebook-tree" role="group" aria-label={notebook.name}>
                {!hasPages && !normalizedTreeFilter && (
                  <button
                    type="button"
                    className="sidebar-more sidebar-drive-empty"
                    onClick={() => {
                      setActiveNotebook(notebook.id)
                      setExpandedNotebookId(notebook.id)
                      setCreateRequest('rootPage')
                    }}
                  >
                    还没有页面 · 新建页面
                  </button>
                )}
                {notebook.sections.map((section) => {
                  const pagesInSection = pagesBySection.get(section.id) ?? emptyPageList
                  const sectionMatchingIds =
                    normalizedTreeFilter && !notebookNameMatches
                      ? new Set(pagesInSection.filter((page) => page.title.toLocaleLowerCase().includes(normalizedTreeFilter)).map((page) => page.id))
                      : undefined
                  if (sectionMatchingIds && sectionMatchingIds.size === 0) return null
                  const treeRows = flattenPageTree(pagesInSection, effectiveExpandedPageIds, sectionMatchingIds)
                  if (treeRows.length === 0) return null
                  return (
                    <div key={section.id} className="sidebar-page-tree">
                      {treeRows.map(({ page, depth, hasChildren }) => (
                        <PageTreeRow
                          key={page.id}
                          page={page}
                          depth={depth}
                          hasChildren={hasChildren}
                          childCount={pageDescendantCounts.get(page.id) ?? 0}
                          pagesInSection={pagesInSection}
                          variant="navigation"
                          selected={activePage === page.id}
                          expanded={effectiveExpandedPageIds.has(page.id) || Boolean(sectionMatchingIds)}
                          dropTarget={pageDropTarget?.id === page.id ? pageDropTarget : undefined}
                          actions={rowActions}
                          onActivate={onTreeActivate}
                          onToggleExpanded={treeActions.togglePageExpanded}
                          onPrefetch={scheduleDocumentPrefetch}
                          onPrefetchStop={stopDocumentPrefetch}
                          onDropPosition={treeActions.setDropPosition}
                          onDrop={treeActions.dropPage}
                          onDragEnd={clearDropTarget}
                        />
                      ))}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function SyncStatusMenu({
  syncState,
  syncProgress,
  syncError,
  syncIssueSummary,
  showSyncCompleted,
  syncDot,
  syncText,
  accessiblePages,
  onSyncNow,
  onOpenSyncSettings,
}: {
  syncState: keyof typeof syncLabels
  syncProgress?: string
  syncError?: string
  syncIssueSummary: string
  showSyncCompleted: boolean
  syncDot: string
  syncText: string
  accessiblePages: PageSummary[]
  onSyncNow: () => void
  onOpenSyncSettings: () => void
}) {
  return (
    <ActionMenu
      label="同步状态详情"
      trigger={
        <button
          type="button"
          className={`sidebar-sync ${showSyncCompleted ? 'synced just-finished' : syncDot}`}
          aria-label={`同步状态：${syncIssueSummary || syncLabels[syncState]}`}
        >
          <span className="sync-dot" aria-hidden="true" />
          <span className="sidebar-sync-text">{showSyncCompleted ? '同步完成' : syncText}</span>
        </button>
      }
    >
      <div className="sync-status-detail">
        <strong>{syncLabels[syncState]}</strong>
        <span>
          {syncState === 'offline'
            ? '自动同步未启用或尚未配置，当前修改保存在本机。'
            : syncState === 'syncing'
              ? (syncProgress ?? '正在与坚果云交换最新数据。')
              : syncState === 'synced'
                ? `本机与坚果云已同步（${relativeTime(lastSyncSuccess())}）。${syncIssueSummary ? `但${syncIssueSummary}，请到同步设置处理。` : ''}`
                : syncState === 'conflict'
                  ? '同步版本存在冲突，自动重试已暂停。请到同步设置选择处理方式。'
                  : `最近一次同步没有完成，本机修改已安全保存，稍后会自动重试。上次成功：${relativeTime(lastSyncSuccess())}。`}
        </span>
        {(syncState === 'error' || syncState === 'conflict') && (
          <code>
            {syncError
              ?? (syncState === 'conflict'
                ? accessiblePages.filter((page) => page.syncStatus === 'conflict').map((page) => page.title).join('、') || '存在尚未处理的同步冲突。'
                : '没有提供更详细的错误信息。')}
          </code>
        )}
      </div>
      <ActionMenuDivider />
      <button disabled={syncState === 'syncing'} onClick={onSyncNow}>
        {syncState === 'syncing' ? '正在同步…' : '立即同步'}
      </button>
      <button onClick={onOpenSyncSettings}>打开同步设置</button>
    </ActionMenu>
  )
}
