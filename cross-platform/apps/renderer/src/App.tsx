import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { Button } from '@fluentui/react-components'
import { FullScreenMinimize20Regular } from '@fluentui/react-icons'
import type { PageSummary } from './model'
import { AIWorkspace } from './app/lazyPanels'
import { AppDialogs } from './app/AppDialogs'
import { countPendingProposals, filterPublicAutomationProposals, useSyncStatusAndRepair } from './app/automationProposals'
import { useNoteCreationFlows } from './app/useNoteCreationFlows'
import { SidebarNotebookTree, SyncStatusMenu, useStablePageTreeRowActions } from './app/SidebarNotebookTree'
import { NoteListPane, useListRowHandlers } from './app/NoteListPane'
import { EditorWorkspacePane } from './app/EditorWorkspacePane'
import { EDITOR_FONT_KEY, layoutForWidth, readPreference, writePreference, type EditorFont, type ShellLayout } from './shell/preferences'
import { useSyncCompletedFlash } from './hooks/useSyncCompletedFlash'
import { useReadingPositions } from './hooks/useReadingPositions'
import { useShellShortcuts } from './hooks/useShellShortcuts'
import { useNoteListBrowse } from './hooks/useNoteListBrowse'
import { useLifecycleSync } from './hooks/useLifecycleSync'
import { useDesktopMigrationAndUpdates } from './hooks/useDesktopMigrationAndUpdates'
import { OPEN_FULL_TEXT_SEARCH_EVENT } from './search/FullTextSearch'
import { useWorkspaceData, WORKSPACE_ID, automationRepository, STARTUP_NOTEBOOK_ID, STARTUP_PAGE_ID } from './data/useWorkspaceData'
import type { ImportFile } from './data/transfer'
import { useReminders } from './tasks/useReminders'
import { documentToMarkdown, htmlToDocument } from './editor/extensions'
import { decryptBackup } from './crypto/encryptedBackup'
import type { AccentColor } from './appearance/accent'
import type { ThemePreference } from './appearance/theme'
import { configurePrivacyLock, hasPrivacyLock, verifyPrivacyLock } from './crypto/privacyLock'
import { migrateSshToWebdav } from './sync/webdavSync'
import { configureReferenceRuntime } from './editor/referenceRuntime'
import { OPEN_REFERENCE_PICKER_EVENT } from './editor/referenceCommands'
import { ancestorsOf, descendantCountsOf, descendantsOf } from './pageTree'
import { isDocumentEmpty } from './editor/documentEmpty'
import { syncAbcInputSourceForVimNormal } from './editor/vimInputSource'
import { referenceTargetElement } from './editor/referenceContent'
import type { NotebookReferenceTarget } from '@notebook/sync-contract'
import { findQuickCaptureTarget, isPendingNotebook } from './workspaceNavigation'
import { usePendingFiling } from './ai-assistant/usePendingFiling'
import { emptyPageVisitHistory, pageVisitTarget, recordPageVisit } from './pageVisitHistory'
import { installRendererDiagnostics } from './diagnostics/diagnostics'
import { useAutomationBridge } from './automation/automationBridge'
import { requestConfirm } from './components/confirmDialog'
import { showToast } from './components/toast'
import type { ImportTarget } from './components/ImportDialog'
import { AssistantView, type AssistantTab } from './ai-assistant/AssistantView'
import { applyPlan } from './ai/organizeApply'
import type { AssistantScope } from './ai/assistant'
import type { PageTreeDropTarget } from './components/PageTreeRow'
import { PanelResizer } from './components/PanelResizer'
import { Sidebar, readScope, writeScope, type ListScope } from './shell/Sidebar'
import type { ListDensity } from './shell/NoteList'
import { loadPinyin, pinyinReady, type ListOrder } from './shell/browse'
import './shell/shell.css'
import { useCommandPaletteItems } from './hooks/useCommandPaletteItems'
import { usePageNavigation, type OpenPageOptions } from './hooks/usePageNavigation'
import { usePageTreeActions } from './hooks/usePageTreeActions'
import { chooseImport, exportMarkdownArchive, exportPageAsMarkdown, runEncryptedExport, runExport, runImport, saveCurrentDocument, type FileTransferContext } from './data/fileTransfer'
import { LAYOUT_KEY, RECENT_PAGES_KEY, VIM_MODE_KEY, readLayout, readRecentPageIds, readVimEnabled, type RightPanel } from './persistence/localLayout'
import type { SettingsPageId } from './settings/SettingsCenter'

const emptyPage: PageSummary = { id: '', sectionId: '', title: '未选择页面', preview: '', updatedLabel: '', tags: [], kind: 'document' }
const emptyPageList: PageSummary[] = []

export interface AppProps {
  theme?: 'light' | 'dark'
  themePreference?: ThemePreference
  accentColor?: AccentColor
  onAccentColorChange?: (color: AccentColor) => void
  onThemePreferenceChange?: (preference: ThemePreference) => void
}

export function App({ theme = 'light', themePreference = 'system', accentColor = 'purple', onAccentColorChange, onThemePreferenceChange }: AppProps) {
  const workspace = useWorkspaceData()
  const { emptyTrash, notebooks, pages, trashPages, documents, setActiveDocument, syncState, syncError, syncProgress, syncIssues, syncNow, requestBoundarySync, reloadWorkspace, loadDocument, saveDocument, loadBacklinks, createPage, createNotebook, createSection, renameNotebook, deleteNotebook, duplicatePage, updatePage, movePageInTree, promotePageToNotebookRoot, reorderNotebookRoot, movePageToNotebookTop, importFiles, importTextFiles, exportWorkspace, loadAssets, getAssetContent, searchWorkspace, searchWorkspaceHits, searchWorkspaceCandidates, moveToTrash, restorePage, purgePage, resetRevisionHistory, loadReadingPosition, saveReadingPosition, setPageTagNames } = workspace
  const { proposals: automationProposals, createAutomationAgentProposal, createAutomationWriteback, applyAutomationProposal, rejectAutomationProposal } = useAutomationBridge(reloadWorkspace)

  const importInput = useRef<HTMLInputElement>(null)
  const documentPrefetchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [activeArea, setActiveArea] = useState('notes')
  const [activeNotebook, setActiveNotebook] = useState(STARTUP_NOTEBOOK_ID)
  const [activePage, setActivePage] = useState(() => new URLSearchParams(location.hash.slice(1)).get('page') ?? STARTUP_PAGE_ID)
  const [pageHistory, setPageHistory] = useState(emptyPageVisitHistory)
  const activePageRef = useRef(activePage)
  activePageRef.current = activePage

  useEffect(() => installRendererDiagnostics(), [])
  const showSyncCompleted = useSyncCompletedFlash(syncState)
  const [recentPageIds, setRecentPageIds] = useState<string[]>(() => readRecentPageIds())
  const [vimEnabled, setVimEnabled] = useState(readVimEnabled)
  const [vimCommandMode, setVimCommandMode] = useState(readVimEnabled)
  const [aiOpen, setAiOpen] = useState(() => readLayout().aiOpen ?? false)
  const [rightPanel, setRightPanel] = useState<RightPanel>(() => {
    const saved = readLayout().rightPanel
    return saved === 'outline' || saved === 'backlinks' ? saved : 'outline'
  })
  const [aiWorkspaceOpen, setAiWorkspaceOpen] = useState(false)
  const [navOpen, setNavOpen] = useState(() => readLayout().navOpen ?? true)
  const [pagesOpen, setPagesOpen] = useState(() => readLayout().pagesOpen ?? true)
  const [browse, setBrowse] = useState<'tree' | 'list'>(() => readLayout().browse ?? 'list')
  const [assistant, setAssistant] = useState<{ key: number; scope?: AssistantScope; tab?: AssistantTab }>()
  const [focusMode, setFocusMode] = useState(false)
  const [sidebarWidth, setSidebarWidth] = useState(() => Math.min(360, Math.max(200, readLayout().sidebarWidth ?? 248)))
  const [listWidth, setListWidth] = useState(() => Math.min(480, Math.max(260, readLayout().listWidth ?? 320)))
  const [aiWidth, setAiWidth] = useState(() => readLayout().aiWidth ?? 320)
  const [query, setQuery] = useState('')
  const [transferMessage, setTransferMessage] = useState<string>()
  const [restoreToken, setRestoreToken] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsPage, setSettingsPage] = useState<SettingsPageId>('general')
  const settingsTriggerRef = useRef<HTMLButtonElement | null>(null)
  const closeSettings = useCallback(() => {
    setSettingsOpen(false)
    requestAnimationFrame(() => settingsTriggerRef.current?.focus())
  }, [])
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [fullTextQuery, setFullTextQuery] = useState<string>()
  useLayoutEffect(() => {
    const open = (event: Event) => setFullTextQuery(String((event as CustomEvent<string>).detail ?? ''))
    window.addEventListener(OPEN_FULL_TEXT_SEARCH_EVENT, open)
    return () => window.removeEventListener(OPEN_FULL_TEXT_SEARCH_EVENT, open)
  }, [])
  const [dataRoot, setDataRoot] = useState<{ path: string; source: 'default' | 'environment' | 'command-line' | 'saved' }>()
  const [createRequest, setCreateRequest] = useState<'notebook' | 'rootPage'>()
  const [renameRequest, setRenameRequest] = useState<{ kind: 'notebook'; id: string; name: string }>()
  const [movePageRequest, setMovePageRequest] = useState<PageSummary>()
  const [iconPickerPage, setIconPickerPage] = useState<PageSummary>()
  const [encryptedExportOpen, setEncryptedExportOpen] = useState(false)
  const [encryptedImportRequest, setEncryptedImportRequest] = useState<{ file: ImportFile; rest: ImportFile[] }>()
  const [privacyUnlocked, setPrivacyUnlocked] = useState(false)
  const searchHits = useMemo(() => searchWorkspaceHits && ((text: string, signal?: AbortSignal, limit?: number, offset?: number) =>
    searchWorkspaceHits(text, privacyUnlocked, signal, limit, offset)), [privacyUnlocked, searchWorkspaceHits])
  const [privacyConfigured, setPrivacyConfigured] = useState(() => hasPrivacyLock())
  const [privacyPrompt, setPrivacyPrompt] = useState<{ mode: 'setup' | 'unlock'; notebookId?: string }>()
  const [referencePickerOpen, setReferencePickerOpen] = useState(false)
  const [referenceHelpOpen, setReferenceHelpOpen] = useState(false)
  const [expandedPageIds, setExpandedPageIds] = useState<Set<string>>(() => new Set())
  const [expandedNotebookId, setExpandedNotebookId] = useState<string | undefined>(() => {
    const initial = readScope()
    return initial.kind === 'notebook' ? initial.id : STARTUP_NOTEBOOK_ID
  })
  const [treeFilter, setTreeFilter] = useState('')
  const [paperScrolled, setPaperScrolled] = useState(false)
  const [editorFont, setEditorFont] = useState<EditorFont>(() => readPreference(EDITOR_FONT_KEY, 'sans', ['sans', 'serif'] as const))
  const changeEditorFont = useCallback((next: EditorFont) => { setEditorFont(next); writePreference(EDITOR_FONT_KEY, next) }, [])
  const [pageDropTarget, setPageDropTarget] = useState<PageTreeDropTarget>()
  const [referenceNavigationTarget, setReferenceNavigationTarget] = useState<NotebookReferenceTarget>()
  const [scope, setScope] = useState<ListScope>(readScope)
  const [searchAll, setSearchAll] = useState(false)
  const [notesOrder, setNotesOrder] = useState<ListOrder>(() => readPreference('notebook-notes-order', 'updated', ['updated', 'created', 'title'] as const))
  const [tasksOrder, setTasksOrder] = useState<ListOrder>(() => readPreference('notebook-tasks-order', 'due', ['due', 'updated', 'created', 'title'] as const))
  const [density, setDensity] = useState<ListDensity>(() => readPreference('notebook-list-density', 'cards', ['cards', 'compact'] as const))
  const [grouped, setGrouped] = useState(() => readPreference('notebook-list-grouped', 'on', ['on', 'off'] as const) === 'on')
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [pinyinVersion, setPinyinVersion] = useState(0)
  const [layout, setLayout] = useState<ShellLayout>(() => layoutForWidth(window.innerWidth))
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [stackView, setStackView] = useState<'list' | 'editor'>('list')
  const listSearchRef = useRef<HTMLInputElement>(null)

  const openAssistant = useCallback((nextScope?: AssistantScope, tab: AssistantTab = 'ask') => {
    setAiWorkspaceOpen(false)
    setAssistant({ key: Date.now(), scope: nextScope, tab })
    setStackView('editor')
  }, [])
  const openProposalReview = useCallback(() => {
    setSettingsOpen(false)
    if (layout !== 'wide') setDrawerOpen(false)
    setExpandedNotebookId(undefined)
    openAssistant(undefined, 'proposals')
  }, [layout, openAssistant])

  const accessiblePages = useMemo(() => (privacyUnlocked ? pages : pages.filter((page) => !page.locked)), [pages, privacyUnlocked])
  const accessibleTrashPages = useMemo(() => (privacyUnlocked ? trashPages : trashPages.filter((page) => !page.locked)), [privacyUnlocked, trashPages])
  const publicAutomationProposals = useMemo(() => filterPublicAutomationProposals(automationProposals, notebooks, pages, trashPages), [automationProposals, notebooks, pages, trashPages])
  const pendingProposalCount = useMemo(() => countPendingProposals(publicAutomationProposals), [publicAutomationProposals])
  const { syncRepair, syncIssueSummary, syncDot, syncText } = useSyncStatusAndRepair({ pages, syncState, syncProgress, syncIssues, nowMs })

  const handleReminderUpdate = useCallback((pageId: string, patch: { reminderAt?: string }) => updatePage(pageId, patch), [updatePage])
  useReminders(accessiblePages, handleReminderUpdate)
  const browseState = useNoteListBrowse({ notebooks, accessiblePages, accessibleTrashPages, scope, privacyUnlocked, query, searchAll, notesOrder, tasksOrder, grouped, nowMs, pinyinVersion })
  const { notebookBySection, documentPages, taskPages, scopeNotebook, listScope, listPages, tags, digest, scopeTitle, openTodoCount, recentCount, favoriteCount, notebookCounts } = browseState

  useEffect(() => { syncAbcInputSourceForVimNormal(vimEnabled, vimCommandMode) }, [vimCommandMode, vimEnabled])
  const notifyTransfer = useCallback((message: string | undefined) => { setTransferMessage(message); if (message) showToast(message) }, [])
  useEffect(() => {
    const onRejection = (event: PromiseRejectionEvent) => {
      if (event.reason instanceof DOMException && event.reason.name === 'AbortError') return
      const message = event.reason instanceof Error ? event.reason.message : typeof event.reason === 'string' && event.reason ? event.reason : undefined
      if (message) showToast(message, { kind: 'error' })
    }
    window.addEventListener('unhandledrejection', onRejection)
    return () => window.removeEventListener('unhandledrejection', onRejection)
  }, [])

  const pagesBySection = useMemo(() => {
    const map = new Map<string, PageSummary[]>()
    for (const page of accessiblePages) {
      if (page.kind === 'task') continue
      const bucket = map.get(page.sectionId) ?? []
      bucket.push(page)
      map.set(page.sectionId, bucket)
    }
    return map
  }, [accessiblePages])

  const currentPage = useMemo(() => [...accessiblePages, ...accessibleTrashPages].find((page) => page.id === activePage) ?? accessiblePages[0] ?? accessibleTrashPages[0] ?? emptyPage, [activePage, accessiblePages, accessibleTrashPages])
  const hasCurrentPage = Boolean(currentPage.id)
  const currentNotebook = notebooks.find((notebook) => notebook.id === activeNotebook) ?? notebooks[0]
  const pageNotebook = hasCurrentPage ? notebookBySection.get(currentPage.sectionId) : undefined
  const currentSection = pageNotebook?.sections.find((section) => section.id === currentPage.sectionId) ?? currentNotebook?.sections[0]
  const activeSection = currentSection?.id ?? ''
  const sectionPages = useMemo(() => pagesBySection.get(currentPage.sectionId) ?? emptyPageList, [currentPage.sectionId, pagesBySection])
  const pageDescendantCounts = useMemo(() => {
    const merged = new Map<string, number>()
    for (const sectionPagesList of pagesBySection.values()) {
      for (const [pageId, count] of descendantCountsOf(sectionPagesList)) merged.set(pageId, count)
    }
    return merged
  }, [pagesBySection])

  const currentDocument = documents[currentPage.id]
  const pageOutsideNotebook = listScope.kind === 'notebook' && pageNotebook?.id !== listScope.id
  const hasActivePage = hasCurrentPage && (activeArea === 'notes'
    ? !pageOutsideNotebook && accessiblePages.some((page) => page.id === currentPage.id && page.kind !== 'task')
    : activeArea === 'tasks'
      ? accessiblePages.some((page) => page.id === currentPage.id && page.kind === 'task')
      : accessibleTrashPages.some((page) => page.id === currentPage.id))

  const openAISettings = useCallback(() => { setSettingsPage('automation'); setSettingsOpen(true) }, [])
  const focusEditor = useCallback(() => {
    requestAnimationFrame(() => requestAnimationFrame(() => { document.querySelector<HTMLElement>('.document-editor-content')?.focus({ preventScroll: true }) }))
  }, [])
  const revealEditor = () => {
    if (layout !== 'wide') setDrawerOpen(false)
    if (layout === 'narrow') setStackView('editor')
  }

  const openPageNow = (pageId: string, options: OpenPageOptions = {}) => {
    const known = accessiblePages.find((page) => page.id === pageId)
    const inTrash = options.trash ?? (!known && accessibleTrashPages.some((page) => page.id === pageId))
    const page = known ?? accessibleTrashPages.find((candidate) => candidate.id === pageId)
    const kind = options.kind ?? page?.kind ?? 'document'
    const sectionId = options.sectionId ?? page?.sectionId
    const owner = sectionId ? notebookBySection.get(sectionId) : undefined
    const area = inTrash ? 'trash' : kind === 'task' ? 'tasks' : 'notes'
    setActiveArea(area)
    setActivePage(pageId)
    setAssistant(undefined)
    const pendingOwner = isPendingNotebook(owner?.id)
    if (area === 'notes' && owner && !pendingOwner) {
      setActiveNotebook(owner.id)
      if (!options.keepSidebarCollapsed) setExpandedNotebookId(owner.id)
      else setExpandedNotebookId((current) => (current ? owner.id : undefined))
      if (!options.preserveTreeExpansion && sectionId) {
        const inSection = pagesBySection.get(sectionId) ?? emptyPageList
        const hasChildren = inSection.some((candidate) => candidate.parentPageId === pageId)
        setExpandedPageIds(new Set(hasChildren ? [...ancestorsOf(inSection, pageId), pageId] : ancestorsOf(inSection, pageId)))
      }
    }
    setScope((current) => {
      if (area === 'notes') {
        if (current.kind === 'tasks' || current.kind === 'trash') return { kind: 'all' }
        if (pendingOwner) return current.kind === 'notebook' ? { kind: 'pending' } : current
        if (current.kind === 'pending' && owner) return { kind: 'notebook', id: owner.id }
        if (current.kind === 'notebook' && owner && current.id !== owner.id) return { kind: 'notebook', id: owner.id }
      } else if (area === 'tasks' && (current.kind === 'trash' || current.kind === 'notebook' || current.kind === 'pending')) {
        return { kind: 'tasks' }
      }
      return current
    })
    if (options.reveal !== false) revealEditor()
    if (options.focus && kind !== 'task' && !inTrash) focusEditor()
  }
  const openPageRef = useRef(openPageNow)
  openPageRef.current = openPageNow
  const openPage = useCallback((pageId: string, options?: OpenPageOptions) => openPageRef.current(pageId, options), [])

  const libraryTagNames = useMemo(() => tags.map((tag) => tag.name), [tags])
  const pendingFiling = usePendingFiling({
    pages: accessiblePages,
    notebooks,
    tags: libraryTagNames,
    activePageId: activeArea === 'notes' && hasActivePage ? currentPage.id : undefined,
    ops: {
      loadMarkdown: async (pageId) => (await automationRepository.getPageDocument(pageId))?.markdown,
      createNotebook,
      createSection,
      createPage: (sectionId, kind, parentPageId, title) => createPage(sectionId, kind, parentPageId, title),
      updatePage: (pageId, patch) => updatePage(pageId, patch),
      setPageTagNames,
      movePageInTree,
      movePageToNotebookTop,
      openPage: (pageId) => openPage(pageId),
    },
  })
  const currentPageIsPending = hasActivePage && activeArea === 'notes' && isPendingNotebook(pageNotebook?.id)
  const navigationOpen = navOpen || pagesOpen
  const currentPageAncestors = useMemo(() => ancestorsOf(sectionPages, currentPage.id).flatMap((id) => sectionPages.find((page) => page.id === id) ?? []), [currentPage.id, sectionPages])
  const currentPageChildren = useMemo(() => accessiblePages.filter((page) => page.kind !== 'task' && page.parentPageId === currentPage.id).sort((left, right) => (left.sortOrder ?? 0) - (right.sortOrder ?? 0)), [accessiblePages, currentPage.id])
  const currentDocumentIsEmpty = useMemo(() => (currentDocument ? isDocumentEmpty(currentDocument) : false), [currentDocument])
  const directChildCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const page of accessiblePages) if (page.parentPageId && page.kind !== 'task') counts.set(page.parentPageId, (counts.get(page.parentPageId) ?? 0) + 1)
    return counts
  }, [accessiblePages])
  const [composingPageId, setComposingPageId] = useState<string>()
  const showChildOverview = currentDocumentIsEmpty && currentPageChildren.length > 0 && composingPageId !== currentPage.id
  useEffect(() => { if (composingPageId && composingPageId !== currentPage.id) setComposingPageId(undefined) }, [composingPageId, currentPage.id])
  useEffect(() => {
    if (!composingPageId) return
    const frame = window.requestAnimationFrame(() => document.querySelector<HTMLElement>('.document-editor-content[contenteditable="true"], .document-editor-content [contenteditable="true"]')?.focus())
    return () => window.cancelAnimationFrame(frame)
  }, [composingPageId])

  const accessibleDocumentPageIds = useMemo(() => new Set(accessiblePages.filter((page) => page.kind !== 'task').map((page) => page.id)), [accessiblePages])
  const previousPageVisit = pageVisitTarget(pageHistory, -1, (pageId) => accessibleDocumentPageIds.has(pageId)).pageId
  const nextPageVisit = pageVisitTarget(pageHistory, 1, (pageId) => accessibleDocumentPageIds.has(pageId)).pageId

  const revealedAnchorKeyRef = useRef('')
  const effectiveExpandedPageIds = useMemo(() => {
    if (activeArea !== 'notes' || !activePage) return expandedPageIds
    const ancestors = ancestorsOf(sectionPages, activePage)
    const key = `${activePage}:${ancestors.join('/')}`
    if (revealedAnchorKeyRef.current === key) return expandedPageIds
    const next = new Set(ancestors)
    if (expandedPageIds.has(activePage)) next.add(activePage)
    return next
  }, [activeArea, activePage, expandedPageIds, sectionPages])
  useEffect(() => {
    if (activeArea !== 'notes' || !activePage) return
    const ancestors = ancestorsOf(sectionPages, activePage)
    const key = `${activePage}:${ancestors.join('/')}`
    if (revealedAnchorKeyRef.current === key) return
    revealedAnchorKeyRef.current = key
    setExpandedPageIds((current) => {
      const next = new Set(ancestors)
      if (current.has(activePage)) next.add(activePage)
      return next
    })
  }, [activeArea, activePage, sectionPages])
  useEffect(() => { setPaperScrolled(false) }, [currentPage.id])

  const previousOpenPage = useRef(currentPage.id)
  useEffect(() => {
    if (previousOpenPage.current === currentPage.id) return
    previousOpenPage.current = currentPage.id
    requestBoundarySync()
  }, [currentPage.id, requestBoundarySync])
  useEffect(() => {
    setActiveDocument(hasCurrentPage ? currentPage.id : undefined)
    if (!hasCurrentPage) return
    void loadDocument(currentPage.id)
  }, [currentPage.id, hasCurrentPage, loadDocument, setActiveDocument])
  useEffect(() => () => clearTimeout(documentPrefetchTimer.current), [])

  const readingState = useReadingPositions({ activeArea, pageId: currentPage.id, hasCurrentPage, loadReadingPosition, saveReadingPosition })
  useLifecycleSync(syncNow, readingState.flushDirtyReadingPositions)

  useEffect(() => {
    if (activeArea !== 'notes' || !hasCurrentPage || currentPage.kind === 'task') return
    setRecentPageIds((current) => {
      if (current.at(-1) === currentPage.id) return current
      const next = [...current.filter(id => id !== currentPage.id), currentPage.id].slice(-12)
      try { globalThis.localStorage?.setItem(RECENT_PAGES_KEY, JSON.stringify(next)) } catch { /* session only */ }
      return next
    })
  }, [activeArea, currentPage.id, currentPage.kind, hasCurrentPage])

  useEffect(() => {
    const target = referenceNavigationTarget
    if (!target || target.pageId !== currentPage.id || target.kind === 'page' || !documents[target.pageId]) return
    let frame = 0
    let attempts = 0
    const locate = () => {
      const element = referenceTargetElement(document, target)
      if (!element && attempts++ < 30) { frame = requestAnimationFrame(locate); return }
      if (!element) { notifyTransfer('引用的段落或连续内容已经不存在'); setReferenceNavigationTarget(undefined); return }
      element.scrollIntoView({ block: 'center', behavior: 'smooth' })
      element.classList.add('reference-target-highlight')
      window.setTimeout(() => element.classList.remove('reference-target-highlight'), 1_800)
      setReferenceNavigationTarget(undefined)
    }
    frame = requestAnimationFrame(locate)
    return () => cancelAnimationFrame(frame)
  }, [currentPage.id, documents, notifyTransfer, referenceNavigationTarget])

  useEffect(() => { if (settingsOpen && window.notebookDesktop) void window.notebookDesktop.storage.getInfo().then(setDataRoot) }, [settingsOpen])
  useEffect(() => {
    const followHash = () => { const pageId = new URLSearchParams(location.hash.slice(1)).get('page'); if (pageId) setActivePage(pageId) }
    window.addEventListener('hashchange', followHash)
    return () => window.removeEventListener('hashchange', followHash)
  }, [])
  useEffect(() => { globalThis.localStorage?.setItem(LAYOUT_KEY, JSON.stringify({ navOpen, pagesOpen, aiOpen, rightPanel, sidebarWidth, listWidth, aiWidth, browse })) }, [aiOpen, aiWidth, browse, listWidth, navOpen, pagesOpen, rightPanel, sidebarWidth])
  useEffect(() => { globalThis.localStorage?.setItem(VIM_MODE_KEY, vimEnabled ? 'true' : 'false') }, [vimEnabled])
  useEffect(() => {
    const open = () => { if (hasActivePage && activeArea === 'notes') setReferencePickerOpen(true) }
    window.addEventListener(OPEN_REFERENCE_PICKER_EVENT, open)
    return () => window.removeEventListener(OPEN_REFERENCE_PICKER_EVENT, open)
  }, [activeArea, hasActivePage])

  useEffect(() => {
    const panelQuery = window.matchMedia('(max-width: 1300px)')
    const adaptLayout = () => { if (panelQuery.matches) setAiOpen(false) }
    adaptLayout()
    panelQuery.addEventListener('change', adaptLayout)
    return () => panelQuery.removeEventListener('change', adaptLayout)
  }, [])
  const showRightPanel = useCallback((open: boolean) => setAiOpen(open), [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null
      const editingWithVim = Boolean(target?.closest('.document-editor-content'))
      const paletteShortcut = event.key.toLocaleLowerCase() === 'p' && (event.metaKey || (event.ctrlKey && (event.shiftKey || !editingWithVim)))
      if (paletteShortcut) { event.preventDefault(); setCommandPaletteOpen((value) => !value); return }
      if (event.key === 'Escape' && focusMode) setFocusMode(false)
      if (event.key === 'F11') { event.preventDefault(); setFocusMode((value) => !value) }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [focusMode])

  useDesktopMigrationAndUpdates(syncNow, () => { setSettingsPage('general'); setSettingsOpen(true) })

  const documentsRef = useRef(documents)
  documentsRef.current = documents
  const scheduleDocumentPrefetch = useCallback((pageId: string, delay = 160) => {
    clearTimeout(documentPrefetchTimer.current)
    if (documentsRef.current[pageId]) return
    documentPrefetchTimer.current = setTimeout(() => { void loadDocument(pageId) }, delay)
  }, [loadDocument])
  const stopDocumentPrefetch = useCallback(() => clearTimeout(documentPrefetchTimer.current), [])
  const clearDropTarget = useCallback(() => setPageDropTarget(undefined), [])

  const { toggleNavigation, openRecentPage, navigatePageHistory, activateTreePage, historyNavigationTarget } = usePageNavigation({
    accessiblePages, accessibleDocumentPageIds, activeArea, activePage, navigationOpen, pageHistory, setNavOpen, setPagesOpen, setPageHistory, setExpandedPageIds, openPage,
  })
  useEffect(() => {
    if (activeArea !== 'notes' || !hasCurrentPage || currentPage.kind === 'task') return
    if (historyNavigationTarget.current === currentPage.id) { historyNavigationTarget.current = undefined; return }
    setPageHistory((history) => recordPageVisit(history, currentPage.id))
  }, [activeArea, currentPage.id, currentPage.kind, hasCurrentPage, historyNavigationTarget])

  const treeActions = usePageTreeActions({
    accessiblePages, currentSection, currentNotebook, expandedPageIds: effectiveExpandedPageIds, activePage, pageDropTarget,
    createPage, createSection, movePageInTree, promotePageToNotebookRoot, reorderNotebookRoot, setActivePage, openPage, setExpandedPageIds, setPageDropTarget,
    onMoveError: (message) => showToast(message, { kind: 'error' }),
  })

  const { createPageFromMarkdown, createNoteFromAssistant, planApi, inbox, fileInboxItems, openDailyNote, clipFromClipboard, createPendingNote, createInScope, addTodo } = useNoteCreationFlows({
    workspace, accessiblePages, currentSection, activeSection, listScope, scopeNotebook,
    createTopLevelPage: treeActions.createTopLevelPage, openPage, openRecentPage,
    rememberPendingCreated: (pageId) => pendingFiling.rememberCreated(pageId),
    focusEditor, notifyTransfer, setQuery, setScope, setCreateRequest, setExpandedPageIds,
    onCommandPaletteShortcut: () => setCommandPaletteOpen(true),
  })

  const trashPage = async (pageId: string, alwaysConfirm = false): Promise<boolean> => {
    const page = accessiblePages.find((candidate) => candidate.id === pageId)
    if (!page) return false
    const backlinks = await loadBacklinks(pageId, { indexedOnly: true })
    const referencedBy = new Set(backlinks.map((link) => link.sourcePageId)).size
    const descendantCount = descendantsOf(accessiblePages, pageId).size
    const description = referencedBy > 0
      ? `“${page.title}”被 ${referencedBy} 篇页面引用${descendantCount ? `，并包含 ${descendantCount} 篇子页面` : ''}。移到回收站后，这些位置会显示为失效引用，但恢复页面即可重新生效。仍要继续吗？`
      : descendantCount ? `将“${page.title}”及其 ${descendantCount} 篇子页面一起移到回收站？` : `将“${page.title}”移到回收站？`
    if ((alwaysConfirm || referencedBy > 0 || descendantCount > 0) && !(await requestConfirm({ title: '移到回收站', description, confirmLabel: '移到回收站', destructive: true }))) return false
    await moveToTrash(pageId)
    if (pageId === currentPage.id) setActivePage(accessiblePages.find((candidate) => candidate.id !== pageId)?.id ?? '')
    return true
  }

  const pendingImportTarget = useRef<ImportTarget | undefined>(undefined)
  const [textImport, setTextImport] = useState<{ files: ImportFile[]; target?: ImportTarget }>()

  const getPageMarkdownForExport = useCallback(async (pageId: string) => {
    const inMemory = documentsRef.current[pageId]
    if (inMemory) return documentToMarkdown(inMemory)
    const stored = await automationRepository.getPageDocument(pageId)
    if (!stored) return ''
    return stored.markdown ?? (stored.tiptapJson ? documentToMarkdown(stored.tiptapJson) : '')
  }, [])
  const getAssetBytesForExport = useCallback(async (assetId: string) => {
    const blob = await getAssetContent(assetId)
    return blob ? new Uint8Array(await blob.arrayBuffer()) : undefined
  }, [getAssetContent])

  const currentPageDocument = documents[currentPage.id]
  const transferContext = useMemo<FileTransferContext>(() => ({
    activeSectionId: activeSection, currentPage, currentPageTitle: currentPage.title, currentPageDocument, notebooks, pages: accessiblePages, privacyUnlocked,
    getPageMarkdown: getPageMarkdownForExport, loadPageDocument: loadDocument, listPageAssets: loadAssets, getAssetBytes: getAssetBytesForExport,
    importFiles, exportWorkspace, onMessage: notifyTransfer, onEncryptedImportRequest: setEncryptedImportRequest,
    onTextImportRequest: (files) => {
      const target = pendingImportTarget.current ?? (hasActivePage && activeArea === 'notes' ? { sectionId: currentPage.sectionId, parentPageId: currentPage.parentPageId } : activeSection ? { sectionId: activeSection } : undefined)
      pendingImportTarget.current = undefined
      setTextImport({ files, target })
    },
    browserFileInput: importInput,
  }), [accessiblePages, activeArea, activeSection, currentPage, currentPageDocument, exportWorkspace, getAssetBytesForExport, getPageMarkdownForExport, hasActivePage, importFiles, importInput, loadAssets, loadDocument, notebooks, notifyTransfer, privacyUnlocked])
  const transferContextRef = useRef<FileTransferContext | undefined>(undefined)
  transferContextRef.current = transferContext

  const rowActions = useStablePageTreeRowActions({
    notebooks, activeNotebook, pagesBySection, createTreePage: treeActions.createTreePage,
    setActiveNotebook, setCreateRequest, setIconPickerPage, updatePage, duplicatePage, openPage,
    movePageInTree, promotePageToNotebookRoot, setMovePageRequest, trashPage, pendingImportTarget, transferContextRef,
  })
  const { listHandlersRef, openFromList, toggleTodoFromList, removeFromList, listMenu } = useListRowHandlers({
    listScope, listPages, activePage, directChildCounts, transferContextRef, openPage, workspace, trashPage, setMovePageRequest,
  })

  const chooseScope = (next: ListScope) => {
    setScope(next)
    writeScope(next)
    setQuery('')
    setSearchAll(false)
    setAssistant(undefined)
    if (next.kind !== 'notebook') setPagesOpen(true)
    setBrowse(next.kind === 'notebook' ? 'tree' : 'list')
    if (next.kind === 'notebook') {
      setActiveNotebook(next.id)
      setExpandedNotebookId(next.id)
      const targetNotebook = notebooks.find((notebook) => notebook.id === next.id)
      const activeSectionInNotebook = targetNotebook?.sections.find((section) => section.id === currentPage.sectionId)
      if (activeSectionInNotebook) {
        const inSection = pagesBySection.get(activeSectionInNotebook.id) ?? emptyPageList
        const hasChildren = inSection.some((candidate) => candidate.parentPageId === currentPage.id)
        setExpandedPageIds(new Set(hasChildren ? [...ancestorsOf(inSection, currentPage.id), currentPage.id] : ancestorsOf(inSection, currentPage.id)))
      } else setExpandedPageIds(new Set())
    } else setExpandedNotebookId(undefined)
    setActiveArea(next.kind === 'tasks' ? 'tasks' : next.kind === 'trash' ? 'trash' : 'notes')
    if (layout !== 'wide') setDrawerOpen(false)
    if (layout === 'narrow') setStackView('list')
  }
  const chooseScopeRef = useRef(chooseScope)
  chooseScopeRef.current = chooseScope
  useEffect(() => window.notebookDesktop?.events.onOpenTasks?.(() => chooseScopeRef.current({ kind: 'tasks' })), [])

  const accessiblePagesById = useMemo(() => new Map(accessiblePages.map(page => [page.id, page])), [accessiblePages])
  const recentNotes = useMemo(() => {
    return [...recentPageIds].reverse().flatMap(id => {
      const note = accessiblePagesById.get(id)
      if (!note || note.kind === 'task' || (hasActivePage && activePage === id && !assistant)) return []
      const location = notebookBySection.get(note.sectionId)?.name
      return [{ id, label: note.title.trim() || '无标题页面', location }]
    }).slice(0, 3)
  }, [accessiblePagesById, recentPageIds, hasActivePage, activePage, notebookBySection, assistant])
  const exportNotebookTarget = hasActivePage && pageNotebook ? pageNotebook : currentNotebook
  const { paletteItems, palettePages, searchPalettePageIds } = useCommandPaletteItems({
    open: commandPaletteOpen, createPendingNote, syncState, currentSection, activeArea, currentNotebook, hasActivePage, focusMode, vimEnabled, privacyUnlocked, navigationOpen, recentPageIds, accessiblePagesById, accessibleTrashPages, notebooks, currentPage, createPage, openDailyNote, createPageFromMarkdown, clipFromClipboard,
    selectArea: (area) => chooseScope(area === 'notes' ? { kind: 'all' } : { kind: area }),
    openPage, toggleNavigation, syncNow,
    chooseImport: () => chooseImport(transferContext),
    runExport: () => runExport(transferContext),
    exportCurrentPageMarkdown: () => exportPageAsMarkdown(transferContext, currentPage),
    exportCurrentNotebookMarkdown: exportNotebookTarget && (!exportNotebookTarget.locked || privacyUnlocked) ? () => exportMarkdownArchive(transferContext, { kind: 'notebook', notebookId: exportNotebookTarget.id }) : undefined,
    exportAllMarkdown: () => exportMarkdownArchive(transferContext, { kind: 'all' }),
    trashPage: (pageId) => { const page = accessiblePages.find((candidate) => candidate.id === pageId); if (page) listHandlersRef.current.remove(page) },
    restorePage, purgePage, deleteNotebook, searchWorkspace, setCreateRequest, setReferenceHelpOpen, setVimEnabled, setAiWorkspaceOpen,
    openAssistant: () => openAssistant(), openProposalReview, setFocusMode, setSettingsPage, setSettingsOpen, setActivePage,
  })

  useEffect(() => {
    configureReferenceRuntime({
      pages, accessiblePageIds: new Set(accessiblePages.map((page) => page.id)), documents, loadDocument,
      openPage: (target) => { if (!accessiblePages.some((candidate) => candidate.id === target.pageId)) return; setReferenceNavigationTarget(target); openPage(target.pageId) },
      createPageForTitle: async (title) => {
        const source = accessiblePages.find((candidate) => candidate.id === activePageRef.current)
        const sectionId = source?.kind !== 'task' && source?.sectionId ? source.sectionId : findQuickCaptureTarget(notebooks)?.sectionId
        if (!sectionId) { showToast('请先创建一个笔记本', { kind: 'error' }); return }
        try {
          const pageId = await createPage(sectionId, 'document', undefined, title)
          openPage(pageId, { sectionId, kind: 'document', trash: false })
          showToast(`已创建笔记“${title}”`)
        } catch (error) { showToast(error instanceof Error ? error.message : '无法创建笔记', { kind: 'error' }) }
      },
    })
  }, [accessiblePages, createPage, documents, loadDocument, notebooks, openPage, pages])

  const activateNotebook = (notebookId: string) => chooseScope({ kind: 'notebook', id: notebookId })
  useEffect(() => {
    if (notebooks.some((notebook) => notebook.id === activeNotebook) || !notebooks[0]) return
    const notebook = notebooks[0]
    setActiveNotebook(notebook.id)
    setExpandedNotebookId((current) => (current && !notebooks.some((candidate) => candidate.id === current) ? notebook.id : current))
    if (pages.some((page) => page.id === activePageRef.current)) return
    const firstSection = notebook.sections[0]
    const page = firstSection && pages.find((candidate) => candidate.kind !== 'task' && candidate.sectionId === firstSection.id)
    setActivePage(page ? page.id : '')
  }, [activeNotebook, notebooks, pages])

  const requestPrivacyAccess = (notebookId?: string) => {
    if (privacyUnlocked) { if (notebookId) activateNotebook(notebookId); return }
    setPrivacyPrompt({ mode: privacyConfigured ? 'unlock' : 'setup', notebookId })
  }
  const lockPrivacy = () => {
    setPrivacyUnlocked(false)
    const privateNotebook = notebooks.find((notebook) => notebook.id === activeNotebook && notebook.locked)
    if (!privateNotebook) return
    const fallbackNotebook = notebooks.find((notebook) => !notebook.locked)
    if (fallbackNotebook) activateNotebook(fallbackNotebook.id)
  }

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000)
    const onResize = () => setLayout(layoutForWidth(window.innerWidth))
    window.addEventListener('resize', onResize)
    return () => { window.clearInterval(timer); window.removeEventListener('resize', onResize) }
  }, [])
  useEffect(() => { if (layout === 'wide') setDrawerOpen(false) }, [layout])
  useEffect(() => {
    if (!query.trim() || pinyinReady()) return
    let cancelled = false
    void loadPinyin().then(() => { if (!cancelled) setPinyinVersion((value) => value + 1) })
    return () => { cancelled = true }
  }, [query])

  const scopeKey = `${listScope.kind}:${listScope.kind === 'notebook' ? listScope.id : listScope.kind === 'tag' ? listScope.name : ''}`
  const scopeSwitchRef = useRef({ listPages, layout, activePage })
  scopeSwitchRef.current = { listPages, layout, activePage }
  useEffect(() => {
    const { listPages: current, layout: currentLayout, activePage: selected } = scopeSwitchRef.current
    if (currentLayout === 'narrow' || current.some((page) => page.id === selected)) return
    const first = current[0]
    if (first) listHandlersRef.current.open(first, false)
  }, [scopeKey, listHandlersRef])

  const sidebarVisible = layout === 'wide' ? navOpen : drawerOpen
  const toggleSidebar = () => { if (layout === 'wide') setNavOpen((value) => !value); else setDrawerOpen((value) => !value) }
  const normalizedTreeFilter = treeFilter.trim().toLocaleLowerCase()
  const collapseAllDirectories = useCallback(() => { setTreeFilter(''); setExpandedPageIds(new Set()); setExpandedNotebookId(undefined) }, [])
  const locateActivePageInTree = useCallback(() => {
    if (activeArea !== 'notes' || !hasActivePage || !pageNotebook) return
    setTreeFilter('')
    setExpandedNotebookId(pageNotebook.id)
    const inSection = pagesBySection.get(currentPage.sectionId) ?? emptyPageList
    const hasChildren = inSection.some((candidate) => candidate.parentPageId === currentPage.id)
    setExpandedPageIds(new Set(hasChildren ? [...ancestorsOf(inSection, currentPage.id), currentPage.id] : ancestorsOf(inSection, currentPage.id)))
    requestAnimationFrame(() => { document.querySelector<HTMLElement>('.sidebar-notebook-tree .page-tree-row.selected')?.scrollIntoView?.({ block: 'nearest' }) })
  }, [activeArea, currentPage.id, currentPage.sectionId, hasActivePage, pageNotebook, pagesBySection])
  const listVisible = !assistant && (layout === 'narrow' ? stackView === 'list' : pagesOpen && browse === 'list')
  const showList = () => { setBrowse('list'); setPagesOpen(true) }
  const onTreeActivate = useCallback((page: PageSummary, hasChildren: boolean) => { setBrowse('tree'); activateTreePage(page, hasChildren) }, [activateTreePage])

  useShellShortcuts({
    create: () => { void createInScope() },
    createPending: () => { void createPendingNote() },
    toggleSidebar,
    toggleList: () => { if (layout === 'narrow') setStackView((view) => (view === 'list' ? 'editor' : 'list')); else if (listVisible) setPagesOpen(false); else showList() },
    search: () => {
      if (layout === 'narrow') setStackView('list')
      else showList()
      requestAnimationFrame(() => { listSearchRef.current?.focus(); listSearchRef.current?.select() })
    },
    settings: () => { setSettingsPage('general'); setSettingsOpen(true) },
    fullTextSearch: () => setFullTextQuery((current) => current ?? (query.trim() || '')),
  })

  const confirmEmptyTrash = async () => {
    const targets = accessibleTrashPages
    if (!targets.length) return
    if (!(await requestConfirm({ title: '清空回收站？', description: `将永久删除回收站中的 ${targets.length} 个页面，此操作无法撤销。`, confirmLabel: '清空回收站', destructive: true }))) return
    try {
      const count = await emptyTrash(new Set(targets.map((page) => page.id)))
      showToast(`已永久删除 ${count} 个页面`)
    } catch (error) { showToast(error instanceof Error ? error.message : '无法清空回收站', { kind: 'error' }) }
  }

  return (
    <div className={`app-shell ${focusMode ? 'focus-mode' : ''}`} data-editor-font={editorFont}>
      <input ref={importInput} hidden type="file" accept=".md,.markdown,.txt,.html,.htm,.json,.zip,.nbx,application/json,application/zip" multiple onChange={(event) => { const selected = [...(event.target.files ?? [])]; void Promise.all(selected.map(async (file) => ({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) }))).then((files) => runImport(transferContext, files)); event.target.value = '' }} />
      {aiWorkspaceOpen ? (
        <Suspense fallback={null}>
          <AIWorkspace
            currentPage={currentPage} pages={accessiblePages.filter((page) => page.kind !== 'task')} trashPages={accessibleTrashPages}
            notebooks={notebooks.filter((notebook) => !notebook.locked || privacyUnlocked)} proposals={publicAutomationProposals}
            documents={documents} privacyUnlocked={privacyUnlocked} loadDocument={loadDocument} loadAssets={loadAssets}
            searchWorkspace={async (searchText, limit) => { const summaries = new Map(accessiblePages.map((page) => [page.id, page])); return (await searchWorkspaceCandidates(searchText, limit)).flatMap((page) => summaries.get(page.id) ?? []) }}
            onClose={() => setAiWorkspaceOpen(false)}
            onOpenPage={(pageId) => { setAiWorkspaceOpen(false); openRecentPage(pageId) }}
            onCreateWriteback={createAutomationWriteback} onCreateAgentProposal={createAutomationAgentProposal}
            onApplyProposal={applyAutomationProposal} onRejectProposal={rejectAutomationProposal}
          />
        </Suspense>
      ) : (
        <div className={`workspace-grid shell layout-${layout} ${sidebarVisible ? 'sidebar-open' : 'sidebar-closed'} ${listVisible ? 'list-open' : 'list-closed'} ${!assistant && aiOpen && activeArea === 'notes' && hasActivePage ? 'inspector-open' : ''} ${layout === 'narrow' ? `stack-${stackView}` : ''} ${assistant ? 'assistant-open' : ''}`} style={{ '--sidebar-width': `${sidebarWidth}px`, '--list-width': `${listWidth}px`, '--ai-pane-width': `${aiWidth}px` } as CSSProperties}>
          {layout !== 'wide' && drawerOpen && <div className="drawer-scrim" onClick={() => setDrawerOpen(false)} />}
          <Sidebar
            scope={layout !== 'narrow' && !listVisible ? { kind: 'notebook', id: '' } : listScope}
            onScope={chooseScope}
            recentNotes={recentNotes}
            onResume={id => { setQuery(''); setSearchAll(false); openRecentPage(id) }}
            onFind={() => { setDrawerOpen(false); setFullTextQuery(query.trim()) }}
            onToday={() => { setQuery(''); void openDailyNote() }}
            onQuickTask={() => {
              chooseScope({ kind: 'tasks' })
              requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.todo-quick-add input')?.focus())
            }}
            counts={{ all: documentPages.length, recent: recentCount, favorites: favoriteCount, pending: pendingFiling.pendingPages.length, pendingBadge: pendingFiling.attentionCount, tasks: openTodoCount, taskBadge: digest.badge, taskOverdue: digest.overdue.length > 0, trash: accessibleTrashPages.length }}
            tags={tags} settingsRef={settingsTriggerRef}
            onSettings={() => { setSettingsPage('general'); setSettingsOpen(true) }}
            onHide={toggleSidebar} onNewNotebook={() => setCreateRequest('notebook')} onNewNote={() => { void createPendingNote() }}
            onCollapseAll={collapseAllDirectories} canCollapseAll={Boolean(expandedNotebookId) || effectiveExpandedPageIds.size > 0 || Boolean(normalizedTreeFilter)}
            onLocateActive={locateActivePageInTree} canLocateActive={activeArea === 'notes' && hasActivePage && Boolean(pageNotebook)}
            treeFilter={treeFilter} onTreeFilterChange={setTreeFilter}
            assistantOpen={Boolean(assistant)} assistantBadge={pendingProposalCount || undefined}
            onAssistant={() => { if (layout !== 'wide') setDrawerOpen(false); setExpandedNotebookId(undefined); openAssistant() }}
            notebooks={
              <SidebarNotebookTree
                notebooks={notebooks} normalizedTreeFilter={normalizedTreeFilter} privacyUnlocked={privacyUnlocked}
                expandedNotebookId={expandedNotebookId} setExpandedNotebookId={setExpandedNotebookId} pagesBySection={pagesBySection}
                notebookCounts={notebookCounts} effectiveExpandedPageIds={effectiveExpandedPageIds} pageDescendantCounts={pageDescendantCounts}
                activePage={activePage} pageDropTarget={pageDropTarget} setPageDropTarget={setPageDropTarget}
                rowActions={rowActions} onTreeActivate={onTreeActivate} treeActions={treeActions}
                scheduleDocumentPrefetch={scheduleDocumentPrefetch} stopDocumentPrefetch={stopDocumentPrefetch} clearDropTarget={clearDropTarget}
                requestPrivacyAccess={requestPrivacyAccess} chooseScope={chooseScope} setRenameRequest={setRenameRequest}
                setActiveNotebook={setActiveNotebook} setCreateRequest={setCreateRequest} pendingImportTarget={pendingImportTarget}
                transferContext={transferContext} deleteNotebook={deleteNotebook}
              />
            }
            syncStatus={
              <SyncStatusMenu
                syncState={syncState} syncProgress={syncProgress} syncError={syncError} syncIssueSummary={syncIssueSummary}
                showSyncCompleted={showSyncCompleted && !syncIssueSummary} syncDot={syncDot} syncText={syncText} accessiblePages={accessiblePages}
                onSyncNow={() => void syncNow({ force: true })}
                onOpenSyncSettings={() => { setSettingsPage('services'); setSettingsOpen(true) }}
              />
            }
            resizer={layout === 'wide' && sidebarVisible ? <PanelResizer label="调整边栏宽度" value={sidebarWidth} min={200} max={360} onChange={setSidebarWidth} resetValue={248} /> : undefined}
          />

          <NoteListPane
            browseState={browseState} sidebarVisible={sidebarVisible} toggleSidebar={toggleSidebar}
            setTasksOrder={setTasksOrder} setNotesOrder={setNotesOrder} grouped={grouped} setGrouped={setGrouped}
            density={density} setDensity={setDensity} accessibleTrashPages={accessibleTrashPages}
            confirmEmptyTrash={confirmEmptyTrash} createInScope={createInScope} createPendingNote={createPendingNote}
            listSearchRef={listSearchRef} query={query} setQuery={setQuery} openFromList={openFromList}
            searchAll={searchAll} setSearchAll={setSearchAll} nowMs={nowMs} toggleTodoFromList={toggleTodoFromList}
            chooseScope={chooseScope} pendingFiling={pendingFiling} openAISettings={openAISettings}
            openPage={(pageId) => openPage(pageId)} addTodo={addTodo} activePage={activePage}
            removeFromList={removeFromList} directChildCounts={directChildCounts} scheduleDocumentPrefetch={scheduleDocumentPrefetch}
            listMenu={listMenu} scopeKey={scopeKey} notebooks={notebooks}
            onOpenServicesSettings={() => { setSettingsPage('services'); setSettingsOpen(true) }}
            layout={layout} listVisible={listVisible} listWidth={listWidth} setListWidth={setListWidth}
          />

          {assistant ? (
            <main className="content-pane assistant-pane">
              <AssistantView
                key={assistant.key} pages={accessiblePages} notebooks={notebooks.filter((notebook) => !notebook.locked || privacyUnlocked)}
                tags={tags} initialScope={assistant.scope} initialTab={assistant.tab} proposals={publicAutomationProposals}
                openFullWorkspace={() => { setAssistant(undefined); setAiWorkspaceOpen(true) }}
                onApplyProposal={applyAutomationProposal} onRejectProposal={rejectAutomationProposal}
                loadMarkdown={async (pageId) => { const loaded = await loadDocument(pageId); return loaded ? documentToMarkdown(loaded) : undefined }}
                loadDocument={loadDocument}
                openPage={(pageId) => { setAssistant(undefined); setBrowse('tree'); openRecentPage(pageId) }}
                createNote={createNoteFromAssistant} openAISettings={openAISettings}
                applyPlan={async (groups, onProgress) => { try { return await applyPlan(groups, planApi, onProgress) } finally { await reloadWorkspace() } }}
              />
            </main>
          ) : (
            <EditorWorkspacePane
              workspace={workspace} readingState={readingState} layout={layout} scopeTitle={scopeTitle} setStackView={setStackView}
              listVisible={listVisible} sidebarVisible={sidebarVisible} toggleSidebar={toggleSidebar} showList={showList}
              activeArea={activeArea} hasActivePage={hasActivePage} previousPageVisit={previousPageVisit} nextPageVisit={nextPageVisit}
              navigatePageHistory={navigatePageHistory} pageNotebook={pageNotebook} currentNotebook={currentNotebook}
              currentPageAncestors={currentPageAncestors} openPage={openPage} currentPage={currentPage}
              currentPageChildren={currentPageChildren} currentPageIsPending={currentPageIsPending} pendingFiling={pendingFiling}
              openAISettings={openAISettings} chooseScope={chooseScope} setIconPickerPage={setIconPickerPage} focusEditor={focusEditor}
              restoreToken={restoreToken} setRestoreToken={setRestoreToken} aiOpen={aiOpen} rightPanel={rightPanel}
              setRightPanel={setRightPanel} showRightPanel={showRightPanel} setReferencePickerOpen={setReferencePickerOpen}
              vimEnabled={vimEnabled} vimCommandMode={vimCommandMode} setVimEnabled={setVimEnabled} setVimCommandMode={setVimCommandMode}
              openAssistant={(nextScope) => openAssistant(nextScope)} setMovePageRequest={setMovePageRequest} transferContext={transferContext}
              setFocusMode={setFocusMode} setPagesOpen={setPagesOpen} themePreference={themePreference}
              onThemePreferenceChange={onThemePreferenceChange} editorFont={editorFont} changeEditorFont={changeEditorFont}
              onRemoveCurrentPage={() => listHandlersRef.current.remove(currentPage)} paperScrolled={paperScrolled}
              setPaperScrolled={setPaperScrolled} accessibleTrashPages={accessibleTrashPages} accessiblePages={accessiblePages}
              setActivePage={setActivePage} taskPages={taskPages} createInScope={createInScope} setCreateRequest={setCreateRequest}
              scopeNotebook={scopeNotebook} notebookCounts={notebookCounts} documentPages={documentPages} currentDocument={currentDocument}
              showChildOverview={showChildOverview} directChildCounts={directChildCounts} openRecentPage={openRecentPage}
              setComposingPageId={setComposingPageId} aiWidth={aiWidth} setAiWidth={setAiWidth}
            />
          )}
        </div>
      )}
      {focusMode && <Button className="focus-exit" appearance="primary" shape="circular" icon={<FullScreenMinimize20Regular />} aria-label="退出聚焦模式" title="退出聚焦模式（Esc）" onClick={() => setFocusMode(false)} />}
      <AppDialogs
        settingsOpen={settingsOpen}
        settingsProps={{
          initialPage: settingsPage, theme, themePreference, accentColor, editorFont, syncState, syncError, syncProgress,
          currentPageTitle: currentPage.title, currentNotebookName: exportNotebookTarget && (!exportNotebookTarget.locked || privacyUnlocked) ? exportNotebookTarget.name : undefined,
          transferMessage, dataRoot, desktop: Boolean(window.notebookDesktop), aiService: import.meta.env.VITE_NOTEBOOK_AI_URL, collaborationService: import.meta.env.VITE_NOTEBOOK_COLLAB_URL,
          automationProposals: publicAutomationProposals, automationNotebooks: notebooks.filter((notebook) => !notebook.locked), automationPages: pages.filter((page) => !page.locked),
          onApplyAutomationProposal: applyAutomationProposal, onRejectAutomationProposal: rejectAutomationProposal, onOpenProposalReview: openProposalReview,
          privacyAvailable: notebooks.some((notebook) => notebook.locked), privacyConfigured, privacyUnlocked, onClose: closeSettings,
          onThemePreferenceChange: (preference) => onThemePreferenceChange?.(preference), onAccentColorChange: (color) => onAccentColorChange?.(color),
          onEditorFontChange: changeEditorFont, onSyncNow: async (mode) => Boolean(await syncNow({ force: true, mode })),
          onMigrateFromSsh: async () => migrateSshToWebdav(automationRepository, WORKSPACE_ID), syncRepair,
          onImport: () => chooseImport(transferContext), onExportPage: (format) => { void saveCurrentDocument(transferContext, format) },
          onExportPageArchive: hasActivePage && activeArea === 'notes' ? () => { void exportMarkdownArchive(transferContext, { kind: 'page-tree', pageId: currentPage.id }) } : undefined,
          onExportNotebookMarkdown: exportNotebookTarget && (!exportNotebookTarget.locked || privacyUnlocked) ? () => { void exportMarkdownArchive(transferContext, { kind: 'notebook', notebookId: exportNotebookTarget.id }) } : undefined,
          onExportAllMarkdown: () => { void exportMarkdownArchive(transferContext, { kind: 'all' }) },
          onPrint: () => { setSettingsOpen(false); window.setTimeout(() => window.print(), 0) },
          onExportWorkspace: () => { void runExport(transferContext).catch((error: unknown) => notifyTransfer(error instanceof Error ? error.message : '导出失败')) },
          onExportEncrypted: () => { setSettingsOpen(false); setEncryptedExportOpen(true) },
          onResetHistory: resetRevisionHistory,
          onChooseDataRoot: window.notebookDesktop ? () => { void window.notebookDesktop?.storage.chooseDataRoot().catch((error: unknown) => notifyTransfer(error instanceof Error ? error.message : '数据目录更改失败')) } : undefined,
          onPrivacyAction: () => { if (privacyUnlocked) lockPrivacy(); else { setSettingsOpen(false); requestPrivacyAccess() } },
        }}
        fullTextQuery={fullTextQuery} searchHits={searchHits} notebookNameForSection={(sectionId) => notebookBySection.get(sectionId)?.name ?? ''}
        onCloseFullText={() => setFullTextQuery(undefined)} onOpenPage={openPage}
        commandPaletteOpen={commandPaletteOpen} paletteItems={paletteItems} palettePages={palettePages} searchPalettePageIds={searchPalettePageIds} onCloseCommandPalette={() => setCommandPaletteOpen(false)}
        referenceHelpOpen={referenceHelpOpen} onCloseReferenceHelp={() => setReferenceHelpOpen(false)}
        createRequest={createRequest} onCloseCreateRequest={() => setCreateRequest(undefined)}
        onCreateItem={async (name) => {
          if (createRequest === 'notebook') chooseScope({ kind: 'notebook', id: await createNotebook(name) })
          else { const created = await createSection(activeNotebook, name); openPage(created.pageId, { sectionId: created.sectionId, kind: 'document', trash: false }) }
          setCreateRequest(undefined)
        }}
        renameRequest={renameRequest} onCloseRenameRequest={() => setRenameRequest(undefined)}
        onRenameItem={async (name) => { if (!renameRequest) return; await renameNotebook(renameRequest.id, name); setRenameRequest(undefined) }}
        inboxProps={inbox.entries ? {
          entries: inbox.entries, onEntriesChange: inbox.setEntries, pages: accessiblePages, notebooks: notebooks.filter((notebook) => !notebook.locked || privacyUnlocked),
          tags: tags.map((tag) => tag.name), htmlToMarkdown: (html) => documentToMarkdown(htmlToDocument(html)),
          onReadClipboard: window.notebookDesktop?.clipboard.snapshot ? inbox.readClipboardNow : undefined, onPickFiles: () => void inbox.pickFiles(),
          onFile: fileInboxItems, onOpenPage: (pageId) => { inbox.close(); setAssistant(undefined); setBrowse('tree'); openRecentPage(pageId) },
          onClose: inbox.close, openAISettings,
        } : undefined}
        textImport={textImport} accessiblePages={accessiblePages} unlockedNotebooks={notebooks.filter((notebook) => !notebook.locked || privacyUnlocked)}
        onCloseTextImport={() => setTextImport(undefined)}
        onImportTextFiles={async (files, target) => {
          const outcome = await importTextFiles(files, target)
          if (target.parentPageId) setExpandedPageIds((current) => (current.has(target.parentPageId!) ? current : new Set([...current, target.parentPageId!])))
          if (outcome.createdIds[0]) openRecentPage(outcome.createdIds[0])
          return outcome
        }}
        movePageRequest={movePageRequest} onCloseMovePage={() => setMovePageRequest(undefined)}
        onMovePage={async (targetPageId, position) => {
          if (!movePageRequest) return
          const target = accessiblePages.find((page) => page.id === targetPageId)
          if (!target) throw new Error('目标页面不存在')
          await treeActions.movePageRelative(movePageRequest.id, target, position)
          setMovePageRequest(undefined)
        }}
        iconPickerPage={iconPickerPage} onCloseIconPicker={() => setIconPickerPage(undefined)}
        onSelectIcon={async (icon) => { if (!iconPickerPage) return; await updatePage(iconPickerPage.id, { icon }); setIconPickerPage(undefined) }}
        encryptedExportOpen={encryptedExportOpen} onCloseEncryptedExport={() => setEncryptedExportOpen(false)}
        onSubmitEncryptedExport={async (passphrase) => { await runEncryptedExport(transferContext, passphrase); setEncryptedExportOpen(false) }}
        encryptedImportRequest={encryptedImportRequest} onCloseEncryptedImport={() => setEncryptedImportRequest(undefined)}
        onSubmitEncryptedImport={async (passphrase) => {
          if (!encryptedImportRequest) return
          const request = encryptedImportRequest
          const decrypted = await decryptBackup(request.file.data, passphrase)
          setEncryptedImportRequest(undefined)
          await runImport(transferContext, [...request.rest, { name: request.file.name.replace(/\.nbx$/i, '.zip'), data: decrypted }])
        }}
        privacyPrompt={privacyPrompt} onClosePrivacyPrompt={() => setPrivacyPrompt(undefined)}
        onSubmitPrivacyPrompt={async (passphrase) => {
          if (!privacyPrompt) return
          if (privacyPrompt.mode === 'setup') { await configurePrivacyLock(passphrase); setPrivacyConfigured(true) }
          else if (!(await verifyPrivacyLock(passphrase))) throw new Error('密码不正确')
          const notebookId = privacyPrompt.notebookId
          setPrivacyUnlocked(true)
          setPrivacyPrompt(undefined)
          if (notebookId) window.setTimeout(() => activateNotebook(notebookId), 0)
        }}
        referencePickerOpen={referencePickerOpen} currentPageId={currentPage.id} loadDocument={loadDocument} saveDocument={saveDocument} onCloseReferencePicker={() => setReferencePickerOpen(false)}
      />
    </div>
  )
}
