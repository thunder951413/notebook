import { Fragment, Suspense } from 'react'
import { Button } from '@fluentui/react-components'
import {
  Add16Regular,
  ArrowLeft20Regular,
  ArrowReply20Regular,
  ArrowRight20Regular,
  Bot20Regular,
  CheckmarkCircle20Regular,
  ChevronLeft20Regular,
  ChevronRight16Regular,
  Delete20Regular,
  Document20Regular,
  FullScreenMaximize20Regular,
  Link20Regular,
  MoreHorizontal20Regular,
  PanelLeft20Regular,
  TextBulletListLtr20Regular,
  TextBulletListSquare20Regular,
} from '@fluentui/react-icons'
import type { NotebookSummary, PageSummary } from '../model'
import { AttachmentPanel, BacklinksSidebar, OutlineSidebar, TaskDetail, VersionHistory } from './lazyPanels'
import { ActionMenu, ActionMenuDivider } from '../ActionMenu'
import { DocumentEditor } from '../editor/DocumentEditor'
import { LargeDocumentReader } from '../editor/LargeDocumentReader'
import { isLargeDocument } from '../data/largeDocument'
import { documentToMarkdown } from '../editor/extensions'
import { EmptyParentPage } from '../components/EmptyParentPageHint'
import { ModePlaceholder } from '../components/ModePlaceholder'
import { PanelResizer } from '../components/PanelResizer'
import { PendingSuggestionCard } from '../ai-assistant/PendingFiling'
import type { PendingFiling } from '../ai-assistant/usePendingFiling'
import { emptyScope, type AssistantScope } from '../ai/assistant'
import { WORKSPACE_ID, type useWorkspaceData } from '../data/useWorkspaceData'
import type { useReadingPositions } from '../hooks/useReadingPositions'
import { exportMarkdownArchive, exportPageAsMarkdown, saveCurrentDocument, type FileTransferContext } from '../data/fileTransfer'
import { requestConfirm } from '../components/confirmDialog'
import { showToast } from '../components/toast'
import { keyHint } from '../shell/keys'
import type { EditorFont, ShellLayout } from '../shell/preferences'
import type { RightPanel } from '../persistence/localLayout'
import type { ThemePreference } from '../appearance/theme'
import type { ListScope } from '../shell/Sidebar'
import type { OpenPageOptions } from '../hooks/usePageNavigation'

type WorkspaceData = ReturnType<typeof useWorkspaceData>
type ReadingState = ReturnType<typeof useReadingPositions>

export function EditorWorkspacePane({
  workspace,
  readingState,
  layout,
  scopeTitle,
  setStackView,
  listVisible,
  sidebarVisible,
  toggleSidebar,
  showList,
  activeArea,
  hasActivePage,
  previousPageVisit,
  nextPageVisit,
  navigatePageHistory,
  pageNotebook,
  currentNotebook,
  currentPageAncestors,
  openPage,
  currentPage,
  currentPageChildren,
  currentPageIsPending,
  pendingFiling,
  openAISettings,
  chooseScope,
  setIconPickerPage,
  focusEditor,
  restoreToken,
  setRestoreToken,
  aiOpen,
  rightPanel,
  setRightPanel,
  showRightPanel,
  setReferencePickerOpen,
  vimEnabled,
  vimCommandMode,
  setVimEnabled,
  setVimCommandMode,
  openAssistant,
  setMovePageRequest,
  transferContext,
  setFocusMode,
  setPagesOpen,
  themePreference,
  onThemePreferenceChange,
  editorFont,
  changeEditorFont,
  onRemoveCurrentPage,
  paperScrolled,
  setPaperScrolled,
  accessibleTrashPages,
  accessiblePages,
  setActivePage,
  taskPages,
  createInScope,
  setCreateRequest,
  scopeNotebook,
  notebookCounts,
  documentPages,
  currentDocument,
  showChildOverview,
  directChildCounts,
  openRecentPage,
  setComposingPageId,
  aiWidth,
  setAiWidth,
}: {
  workspace: Pick<
    WorkspaceData,
    | 'notebooks'
    | 'documents'
    | 'referenceIndexRevision'
    | 'updatePage'
    | 'loadAssets'
    | 'saveAsset'
    | 'openAsset'
    | 'getAssetContent'
    | 'loadRevisions'
    | 'saveDocument'
    | 'saveDocumentSection'
    | 'stageDocument'
    | 'createManualRevision'
    | 'restoreRevision'
    | 'restorePage'
    | 'purgePage'
    | 'loadTaskSteps'
    | 'saveTaskSteps'
    | 'loadBacklinks'
    | 'loadUnlinkedMentions'
  >
  readingState: Pick<ReadingState, 'loadedReadingPosition' | 'recordViewportPosition'>
  layout: ShellLayout
  scopeTitle: string
  setStackView: (view: 'list' | 'editor') => void
  listVisible: boolean
  sidebarVisible: boolean
  toggleSidebar: () => void
  showList: () => void
  activeArea: string
  hasActivePage: boolean
  previousPageVisit: string | undefined
  nextPageVisit: string | undefined
  navigatePageHistory: (delta: -1 | 1) => void
  pageNotebook: NotebookSummary | undefined
  currentNotebook: NotebookSummary | undefined
  currentPageAncestors: PageSummary[]
  openPage: (pageId: string, options?: OpenPageOptions) => void
  currentPage: PageSummary
  currentPageChildren: PageSummary[]
  currentPageIsPending: boolean
  pendingFiling: PendingFiling
  openAISettings: () => void
  chooseScope: (scope: ListScope) => void
  setIconPickerPage: (page: PageSummary | undefined) => void
  focusEditor: () => void
  restoreToken: string
  setRestoreToken: (token: string) => void
  aiOpen: boolean
  rightPanel: RightPanel
  setRightPanel: (panel: RightPanel) => void
  showRightPanel: (open: boolean) => void
  setReferencePickerOpen: (open: boolean) => void
  vimEnabled: boolean
  vimCommandMode: boolean
  setVimEnabled: (updater: (value: boolean) => boolean) => void
  setVimCommandMode: (enabled: boolean) => void
  openAssistant: (scope?: AssistantScope) => void
  setMovePageRequest: (page: PageSummary | undefined) => void
  transferContext: FileTransferContext
  setFocusMode: (enabled: boolean) => void
  setPagesOpen: (open: boolean) => void
  themePreference: ThemePreference
  onThemePreferenceChange?: (preference: ThemePreference) => void
  editorFont: EditorFont
  changeEditorFont: (font: EditorFont) => void
  onRemoveCurrentPage: () => void
  paperScrolled: boolean
  setPaperScrolled: (scrolled: boolean) => void
  accessibleTrashPages: PageSummary[]
  accessiblePages: PageSummary[]
  setActivePage: (pageId: string) => void
  taskPages: PageSummary[]
  createInScope: () => Promise<void>
  setCreateRequest: (kind: 'notebook' | 'rootPage' | undefined) => void
  scopeNotebook: NotebookSummary | undefined
  notebookCounts: Map<string, number>
  documentPages: PageSummary[]
  currentDocument: Record<string, unknown> | undefined
  showChildOverview: boolean
  directChildCounts: Map<string, number>
  openRecentPage: (pageId: string) => void
  setComposingPageId: (pageId: string | undefined) => void
  aiWidth: number
  setAiWidth: (width: number) => void
}) {
  const {
    notebooks,
    documents,
    referenceIndexRevision,
    updatePage,
    loadAssets,
    saveAsset,
    openAsset,
    getAssetContent,
    loadRevisions,
    saveDocument,
    saveDocumentSection,
    stageDocument,
    createManualRevision,
    restoreRevision,
    restorePage,
    purgePage,
    loadTaskSteps,
    saveTaskSteps,
    loadBacklinks,
    loadUnlinkedMentions,
  } = workspace
  const { loadedReadingPosition, recordViewportPosition } = readingState

  const paperHeader =
    activeArea === 'notes' && hasActivePage ? (
      <header className="paper-header">
        {!currentPage.icon && (
          <div className="paper-header-affordances">
            <button type="button" className="paper-add-icon" onClick={() => setIconPickerPage(currentPage)}>
              <Add16Regular aria-hidden="true" />
              <span>添加图标</span>
            </button>
          </div>
        )}
        <div className="paper-title-row">
          {currentPage.icon && (
            <button
              type="button"
              className="paper-icon-button"
              aria-label={`更换图标（当前：${currentPage.icon}）`}
              title="更换页面图标"
              onClick={() => setIconPickerPage(currentPage)}
            >
              {currentPage.icon}
            </button>
          )}
          <input
            key={`${currentPage.id}:${currentPage.title}`}
            type="text"
            className="paper-title-input"
            defaultValue={currentPage.title}
            placeholder="无标题页面"
            aria-label="页面标题"
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return
              if (event.key === 'Enter' || event.key === 'ArrowDown') {
                event.preventDefault()
                event.currentTarget.blur()
                focusEditor()
              } else if (event.key === 'Escape') {
                event.currentTarget.value = currentPage.title
                event.currentTarget.blur()
              }
            }}
            onBlur={(event) => {
              const title = event.currentTarget.value.trim()
              if (title && title !== currentPage.title) void updatePage(currentPage.id, { title })
            }}
          />
        </div>
        {(currentPage.updatedLabel || currentPageChildren.length > 0 || currentPage.tags.length > 0) && (
          <div className="paper-meta">
            {pageNotebook && <button type="button" className="paper-location" aria-label="移动当前笔记"
              title={`已放在「${currentPageIsPending ? '待处理' : pageNotebook.name}」，点击移动`} onClick={() => setMovePageRequest(currentPage)}>
              {currentPageIsPending ? '待处理' : pageNotebook.name}
            </button>}
            {currentPage.updatedLabel && <span className="paper-meta-item">更新于 {currentPage.updatedLabel}</span>}
            {currentPageChildren.length > 0 && <span className="paper-meta-item">{currentPageChildren.length} 篇子笔记</span>}
            {currentPage.tags.map((tag) => (
              <button key={tag} type="button" className="paper-tag" onClick={() => chooseScope({ kind: 'tag', name: tag })}>
                #{tag}
              </button>
            ))}
          </div>
        )}
        {currentPageIsPending && <PendingSuggestionCard key={currentPage.id} page={currentPage} filing={pendingFiling} openAISettings={openAISettings} />}
      </header>
    ) : undefined

  return (
    <>
      <main className="content-pane">
        <div className={`editor-toolbar ${paperScrolled ? 'scrolled' : ''}`} data-tauri-drag-region>
          <div className="toolbar-leading" data-tauri-drag-region>
            {layout === 'narrow' && (
              <button type="button" className="toolbar-back" onClick={() => setStackView('list')}>
                <ChevronLeft20Regular />
                <span>{scopeTitle}</span>
              </button>
            )}
            {layout !== 'narrow' && !listVisible && !sidebarVisible && (
              <button type="button" className="toolbar-icon-button" aria-label="显示边栏" title={`显示边栏（${keyHint('sidebar')}）`} onClick={toggleSidebar}>
                <PanelLeft20Regular />
              </button>
            )}
            {layout !== 'narrow' && !listVisible && (
              <button type="button" className="toolbar-icon-button" aria-label="显示笔记列表" title={`显示笔记列表（${keyHint('list')}）`} onClick={showList}>
                <TextBulletListLtr20Regular />
              </button>
            )}
            {activeArea === 'notes' && hasActivePage && (
              <div className="page-history-controls" role="group" aria-label="笔记浏览历史">
                <Button appearance="subtle" size="small" icon={<ArrowLeft20Regular />} aria-label="后退到上一笔记" title="后退到上一笔记" disabled={!previousPageVisit} onClick={() => navigatePageHistory(-1)} />
                <Button appearance="subtle" size="small" icon={<ArrowRight20Regular />} aria-label="前进到下一笔记" title="前进到下一笔记" disabled={!nextPageVisit} onClick={() => navigatePageHistory(1)} />
              </div>
            )}
          </div>
          <div className="breadcrumb" data-tauri-drag-region>
            <span>{activeArea === 'notes' ? ((hasActivePage ? pageNotebook : currentNotebook)?.name ?? '工作区') : '我的知识库'}</span>
            {activeArea === 'notes' &&
              hasActivePage &&
              currentPageAncestors.map((ancestor) => (
                <Fragment key={ancestor.id}>
                  <ChevronRight16Regular />
                  <button className="breadcrumb-page" title={ancestor.title} onClick={() => openPage(ancestor.id)}>
                    {ancestor.title}
                  </button>
                </Fragment>
              ))}
            <ChevronRight16Regular />
            {activeArea === 'notes' ? (
              <span className="breadcrumb-current">{hasActivePage ? (currentPage.title || '无标题页面') : '未选择页面'}</span>
            ) : (
              <span>{activeArea === 'tasks' ? '所有任务' : '已删除页面'}</span>
            )}
          </div>
          <div className="editor-actions">
            {activeArea === 'notes' && hasActivePage && (
              <>
                <div className="page-utilities">
                  <Suspense fallback={null}>
                    <AttachmentPanel pageId={currentPage.id} loadAssets={loadAssets} saveAsset={saveAsset} openAsset={openAsset} />
                    <VersionHistory
                      pageId={currentPage.id}
                      getCurrentMarkdown={() => (documents[currentPage.id] ? documentToMarkdown(documents[currentPage.id]!) : '')}
                      load={loadRevisions}
                      create={async (pageId) => {
                        const current = documents[pageId]
                        if (current) await saveDocument(pageId, current)
                        return createManualRevision(pageId)
                      }}
                      restore={(revisionId) =>
                        restoreRevision(revisionId).then((pageId) => {
                          setRestoreToken(`${pageId}:${Date.now()}`)
                        })
                      }
                    />
                  </Suspense>
                </div>
                <button
                  type="button"
                  className={`toolbar-icon-button ${aiOpen && rightPanel === 'outline' ? 'selected' : ''}`}
                  aria-label="大纲"
                  title="大纲"
                  aria-pressed={aiOpen && rightPanel === 'outline'}
                  onClick={() => {
                    if (aiOpen && rightPanel === 'outline') showRightPanel(false)
                    else { setRightPanel('outline'); showRightPanel(true) }
                  }}
                >
                  <TextBulletListSquare20Regular />
                </button>
                <button
                  type="button"
                  className={`toolbar-icon-button ${aiOpen && rightPanel === 'backlinks' ? 'selected' : ''}`}
                  aria-label="引用"
                  title="被哪些笔记引用"
                  aria-pressed={aiOpen && rightPanel === 'backlinks'}
                  onClick={() => {
                    if (aiOpen && rightPanel === 'backlinks') showRightPanel(false)
                    else { setRightPanel('backlinks'); showRightPanel(true) }
                  }}
                >
                  <ArrowReply20Regular />
                </button>
                <button type="button" className="toolbar-icon-button enter-focus" aria-label="专注写作" title="专注写作（F11），按 Esc 退出" onClick={() => setFocusMode(true)}>
                  <FullScreenMaximize20Regular />
                </button>
                <button type="button" className="toolbar-icon-button" aria-label="插入双链" title="插入双链，或输入 [[" onClick={() => setReferencePickerOpen(true)}>
                  <Link20Regular />
                </button>
                <button
                  type="button"
                  className={`vim-chip ${vimEnabled ? 'enabled' : ''} ${vimEnabled && vimCommandMode ? 'selected' : ''}`}
                  aria-pressed={vimEnabled}
                  title={vimEnabled ? (vimCommandMode ? 'Vim NORMAL：i 进入编辑，点击关闭 Vim' : 'Vim INSERT：Esc 返回普通模式，点击关闭 Vim') : '启用 Vim 模式'}
                  onClick={() =>
                    setVimEnabled((value) => {
                      const next = !value
                      setVimCommandMode(next)
                      return next
                    })
                  }
                >
                  Vim
                </button>
              </>
            )}
            {activeArea === 'notes' && hasActivePage && (
              <button type="button" className="toolbar-icon-button" aria-label="AI" title="用 AI 处理这篇笔记（含子笔记）" onClick={() => openAssistant({ ...emptyScope(), pageIds: [currentPage.id] })}>
                <Bot20Regular />
              </button>
            )}
            <ActionMenu label="更多操作" trigger={<button type="button" className="toolbar-icon-button" aria-label="更多操作" title="更多操作"><MoreHorizontal20Regular /></button>}>
              {activeArea === 'notes' && hasActivePage && (
                <>
                  <button type="button" onClick={() => void updatePage(currentPage.id, { favorite: !currentPage.favorite })}>{currentPage.favorite ? '取消置顶' : '置顶'}</button>
                  <button type="button" onClick={() => setMovePageRequest(currentPage)}>移动到…</button>
                  <ActionMenuDivider />
                  <span className="action-menu-heading">导出</span>
                  <button type="button" onClick={() => { void exportPageAsMarkdown(transferContext, currentPage) }}>导出为 Markdown (.md)</button>
                  <button type="button" onClick={() => { void exportMarkdownArchive(transferContext, { kind: 'page-tree', pageId: currentPage.id }) }}>
                    {currentPageChildren.length > 0 ? '导出含子页面与附件 (.zip)' : '导出含附件压缩包 (.zip)'}
                  </button>
                  <button type="button" onClick={() => { void saveCurrentDocument(transferContext, 'html') }}>导出为 HTML (.html)</button>
                  <button type="button" onClick={() => window.setTimeout(() => window.print(), 0)}>打印 / 导出 PDF</button>
                  <ActionMenuDivider />
                </>
              )}
              <button type="button" onClick={() => setFocusMode(true)}>专注模式（F11）</button>
              {layout !== 'narrow' && (
                <button type="button" onClick={() => { if (listVisible) setPagesOpen(false); else showList() }}>
                  {listVisible ? '隐藏笔记列表' : '显示笔记列表'}（{keyHint('list')}）
                </button>
              )}
              <ActionMenuDivider />
              <span className="action-menu-heading">外观</span>
              <button type="button" className={themePreference === 'light' ? 'selected' : undefined} onClick={() => onThemePreferenceChange?.('light')}>浅色</button>
              <button type="button" className={themePreference === 'dark' ? 'selected' : undefined} onClick={() => onThemePreferenceChange?.('dark')}>深色</button>
              <button type="button" className={themePreference === 'system' ? 'selected' : undefined} onClick={() => onThemePreferenceChange?.('system')}>跟随系统</button>
              <ActionMenuDivider />
              <span className="action-menu-heading">正文字体</span>
              <button type="button" className={editorFont === 'sans' ? 'selected' : undefined} onClick={() => changeEditorFont('sans')}>现代无衬线</button>
              <button type="button" className={editorFont === 'serif' ? 'selected' : undefined} onClick={() => changeEditorFont('serif')}>书刊衬线</button>
              {(activeArea === 'notes' || activeArea === 'tasks') && hasActivePage && (
                <>
                  <ActionMenuDivider />
                  <button type="button" className="destructive-menu-item" onClick={onRemoveCurrentPage}>移到回收站</button>
                </>
              )}
            </ActionMenu>
          </div>
        </div>
        <section className="document-surface" onScroll={(event) => setPaperScrolled(event.currentTarget.scrollTop > 8)}>
          {currentPage.syncStatus === 'conflict' && (
            <div className="sync-conflict-banner" role="alert">
              <strong>此笔记存在尚未处理的同步冲突</strong>
              <span>本机内容未被覆盖。请到“设置 → 同步状态与修复”处理；继续编辑不会自动解决冲突。</span>
            </div>
          )}
          {activeArea === 'trash' ? (
            accessibleTrashPages.length ? (
              <div className="trash-detail">
                <Delete20Regular />
                <h2>{currentPage.title}</h2>
                <p>页面仍保留在本机，可以恢复到原分区或永久删除。</p>
                <div>
                  <Button
                    appearance="primary"
                    onClick={() => {
                      const page = currentPage
                      void restorePage(page.id).then(() => openPage(page.id, { sectionId: page.sectionId, kind: page.kind === 'task' ? 'task' : 'document', trash: false }))
                    }}
                  >
                    恢复页面
                  </Button>
                  <Button
                    appearance="secondary"
                    onClick={() => {
                      void (async () => {
                        if (!(await requestConfirm({ title: `永久删除“${currentPage.title}”？`, description: '永久删除后无法恢复，确定继续吗？', confirmLabel: '永久删除', destructive: true }))) return
                        try {
                          await purgePage(currentPage.id)
                          setActivePage(accessibleTrashPages.find((page) => page.id !== currentPage.id)?.id ?? accessiblePages[0]?.id ?? '')
                        } catch (error) {
                          showToast(error instanceof Error ? error.message : '无法永久删除页面', { kind: 'error' })
                        }
                      })()
                    }}
                  >
                    永久删除
                  </Button>
                </div>
              </div>
            ) : (
              <ModePlaceholder icon={<Delete20Regular />} title="回收站是空的" description="移到回收站的页面会显示在这里。" />
            )
          ) : activeArea === 'tasks' ? (
            hasActivePage ? (
              <Suspense fallback={null}>
                <TaskDetail
                  key={currentPage.id}
                  task={currentPage}
                  loadSteps={loadTaskSteps}
                  saveSteps={saveTaskSteps}
                  updateTask={async (patch) => { await updatePage(currentPage.id, patch) }}
                />
              </Suspense>
            ) : (
              <ModePlaceholder
                icon={<CheckmarkCircle20Regular />}
                title={taskPages.length ? '选择一项待办' : '还没有待办'}
                description={taskPages.length ? `从列表中选择，或按 ${keyHint('newNote')} 新建。` : '记下要做的事，可以设置截止时间和提醒。'}
                actionLabel="新建待办"
                onAction={() => { void createInScope() }}
              />
            )
          ) : !notebooks.length ? (
            <ModePlaceholder icon={<Document20Regular />} title="还没有笔记本" description="新建一个笔记本，或在设置中连接坚果云恢复已有笔记。" actionLabel="新建笔记本" onAction={() => setCreateRequest('notebook')} />
          ) : !hasActivePage ? (
            scopeNotebook && !notebookCounts.get(scopeNotebook.id) ? (
              <ModePlaceholder icon={<Document20Regular />} title="这个笔记本还没有页面" description="新建一个页面开始记录，之后可以在边栏里为它添加子页面。" actionLabel="新建页面" onAction={() => { void createInScope() }} />
            ) : (
              <ModePlaceholder
                icon={<Document20Regular />}
                title={documentPages.length ? '选择一篇笔记' : '这里还没有笔记'}
                description={documentPages.length ? `从列表中选择，或按 ${keyHint('newNote')} 新建。` : '新建第一篇笔记，开始记录想法、会议或资料。'}
                actionLabel="新建笔记"
                onAction={() => { void createInScope() }}
              />
            )
          ) : (
            <div key={currentPage.id} className="document-transition">
              {!currentDocument ? (
                <>
                  {paperHeader}
                  <div className="document-loading" role="status" aria-live="polite">
                    <span className="document-loading-spinner" />
                    <strong>正在准备笔记…</strong>
                    <span>正在读取正文，大型笔记会按需显示。</span>
                  </div>
                </>
              ) : showChildOverview ? (
                <div className="paper-overview-scroll" onScroll={(event) => setPaperScrolled(event.currentTarget.scrollTop > 8)}>
                  {paperHeader}
                  <EmptyParentPage key={currentPage.id} embeddedHeader title={currentPage.title} icon={currentPage.icon} pages={currentPageChildren} childCounts={directChildCounts} onOpen={openRecentPage} onCompose={() => setComposingPageId(currentPage.id)} />
                </div>
              ) : isLargeDocument(currentDocument) ? (
                <LargeDocumentReader
                  key={`${currentPage.id}:${restoreToken}`}
                  workspaceId={WORKSPACE_ID}
                  pageId={currentPage.id}
                  pageTitle={currentPage.title}
                  header={paperHeader}
                  content={currentDocument}
                  loadAsset={getAssetContent}
                  saveAsset={saveAsset}
                  vimEnabled={vimEnabled}
                  onVimCommandModeChange={setVimCommandMode}
                  onSaveSection={(source, start, end, replacement) => saveDocumentSection(currentPage.id, source, start, end, replacement)}
                  viewportPosition={loadedReadingPosition?.pageId === currentPage.id ? loadedReadingPosition.position : undefined}
                  onViewportChange={(position) => {
                    setPaperScrolled((position.scrollTop ?? 0) > 8)
                    recordViewportPosition(currentPage.id, position)
                  }}
                />
              ) : (
                <DocumentEditor
                  key={`${currentPage.id}:${restoreToken.startsWith(`${currentPage.id}:`) ? restoreToken : ''}`}
                  workspaceId={WORKSPACE_ID}
                  pageId={currentPage.id}
                  pageTitle={currentPage.title}
                  header={paperHeader}
                  content={currentDocument}
                  onDraft={(json) => stageDocument(currentPage.id, json)}
                  onChange={(json) => saveDocument(currentPage.id, json)}
                  loadAsset={getAssetContent}
                  saveAsset={saveAsset}
                  forceRestore={restoreToken.startsWith(`${currentPage.id}:`)}
                  vimEnabled={vimEnabled}
                  onVimCommandModeChange={setVimCommandMode}
                  viewportPosition={loadedReadingPosition?.pageId === currentPage.id ? loadedReadingPosition.position : undefined}
                  onViewportChange={(position) => {
                    setPaperScrolled((position.scrollTop ?? 0) > 8)
                    recordViewportPosition(currentPage.id, position)
                  }}
                />
              )}
            </div>
          )}
        </section>
      </main>
      {aiOpen && activeArea === 'notes' && hasActivePage && (
        <aside className="right-sidebar open" aria-label="大纲与引用">
          <div className="right-sidebar-panel">
            <PanelResizer label="调整右侧面板宽度" value={aiWidth} min={240} max={460} onChange={setAiWidth} resetValue={280} side="left" />
            {rightPanel === 'outline' && (
              <Suspense fallback={null}>
                <OutlineSidebar pageId={currentPage.id} document={documents[currentPage.id]} onClose={() => showRightPanel(false)} />
              </Suspense>
            )}
            {rightPanel === 'backlinks' && (
              <Suspense fallback={null}>
                <BacklinksSidebar pageId={currentPage.id} pages={accessiblePages} load={loadBacklinks} loadMentions={loadUnlinkedMentions} openPage={openRecentPage} refreshKey={referenceIndexRevision} />
              </Suspense>
            )}
          </div>
        </aside>
      )}
    </>
  )
}
