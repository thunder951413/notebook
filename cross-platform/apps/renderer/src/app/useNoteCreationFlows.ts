import { useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from 'react'
import type { NotebookSummary, PageSummary } from '../model'
import { documentFromMarkdown } from '../data/importedDocument'
import { documentToMarkdown, htmlToDocument } from '../editor/extensions'
import type { PlanApi } from '../ai/organizeApply'
import type { InboxFiling } from '../ai-assistant/InboxDialog'
import { fileInbox } from '../ai-assistant/fileInbox'
import { useInbox } from '../ai-assistant/useInbox'
import { findQuickCaptureTarget, isPendingNotebook } from '../workspaceNavigation'
import type { ListScope } from '../shell/Sidebar'
import type { OpenPageOptions } from '../hooks/usePageNavigation'
import { showToast } from '../components/toast'
import type { useWorkspaceData } from '../data/useWorkspaceData'

type WorkspaceData = ReturnType<typeof useWorkspaceData>

export function markdownPreview(markdown: string): string {
  return markdown.replace(/[#>*_`\-[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 180)
}

export interface NoteCreationFlowsOptions {
  workspace: Pick<
    WorkspaceData,
    | 'notebooks'
    | 'createPage'
    | 'createSection'
    | 'ensurePendingNotebook'
    | 'updatePage'
    | 'saveDocument'
    | 'saveAsset'
    | 'movePageInTree'
    | 'moveToTrash'
    | 'createManualRevision'
    | 'getPageUpdatedAt'
    | 'setPageTagNames'
    | 'reloadWorkspace'
  >
  accessiblePages: PageSummary[]
  currentSection: { id: string; name: string } | undefined
  activeSection: string
  listScope: ListScope
  scopeNotebook: NotebookSummary | undefined
  createTopLevelPage: () => Promise<void>
  openPage: (pageId: string, options?: OpenPageOptions) => void
  openRecentPage: (pageId: string) => void
  rememberPendingCreated: (pageId: string) => void
  focusEditor: () => void
  notifyTransfer: (message: string | undefined) => void
  setQuery: Dispatch<SetStateAction<string>>
  setScope: Dispatch<SetStateAction<ListScope>>
  setCreateRequest: Dispatch<SetStateAction<'notebook' | 'rootPage' | undefined>>
  setExpandedPageIds: Dispatch<SetStateAction<Set<string>>>
  onCommandPaletteShortcut: () => void
}

export function useNoteCreationFlows(options: NoteCreationFlowsOptions) {
  const {
    workspace,
    accessiblePages,
    currentSection,
    activeSection,
    listScope,
    scopeNotebook,
    createTopLevelPage,
    openPage,
    openRecentPage,
    rememberPendingCreated,
    focusEditor,
    notifyTransfer,
    setQuery,
    setScope,
    setCreateRequest,
    setExpandedPageIds,
    onCommandPaletteShortcut,
  } = options
  const {
    notebooks,
    createPage,
    createSection,
    ensurePendingNotebook,
    updatePage,
    saveDocument,
    saveAsset,
    movePageInTree,
    moveToTrash,
    createManualRevision,
    getPageUpdatedAt,
    setPageTagNames,
    reloadWorkspace,
  } = workspace

  const writeMarkdownPage = async (sectionId: string, title: string, markdown: string, parentPageId?: string): Promise<string> => {
    const pageId = await createPage(sectionId, 'document', parentPageId)
    if (parentPageId) {
      setExpandedPageIds((current) => (current.has(parentPageId) ? current : new Set([...current, parentPageId])))
    }
    await updatePage(pageId, { title, preview: markdownPreview(markdown) })
    await saveDocument(pageId, documentFromMarkdown(markdown))
    return pageId
  }

  const createPageFromMarkdown = async (title: string, markdown: string) => {
    if (!currentSection) return
    const pageId = await writeMarkdownPage(currentSection.id, title, markdown)
    openPage(pageId, { sectionId: currentSection.id, kind: 'document', trash: false })
  }

  const createNoteFromAssistant = async (title: string, markdown: string, target?: { sectionId: string; parentPageId?: string }) => {
    const sectionId = target?.sectionId ?? currentSection?.id ?? notebooks.find((notebook) => !notebook.locked)?.sections[0]?.id
    if (!sectionId) throw new Error('还没有笔记本')
    return writeMarkdownPage(sectionId, title, markdown, target?.parentPageId)
  }

  const planOps = useRef({
    createPage,
    createSection,
    updatePage,
    saveDocument,
    saveAsset,
    movePageInTree,
    moveToTrash,
    createManualRevision,
    getPageUpdatedAt,
    setPageTagNames,
  })
  planOps.current = {
    createPage,
    createSection,
    updatePage,
    saveDocument,
    saveAsset,
    movePageInTree,
    moveToTrash,
    createManualRevision,
    getPageUpdatedAt,
    setPageTagNames,
  }

  const planApi = useMemo<PlanApi>(() => ({
    pageUpdatedAt: (pageId) => planOps.current.getPageUpdatedAt(pageId),
    async createPage(title, markdown, sectionId, parentPageId) {
      const pageId = await planOps.current.createPage(sectionId, 'document', parentPageId)
      await planOps.current.updatePage(pageId, { title, preview: markdownPreview(markdown) })
      await planOps.current.saveDocument(pageId, documentFromMarkdown(markdown))
      return pageId
    },
    async updatePage(pageId, change) {
      await planOps.current.updatePage(pageId, {
        ...(change.title !== undefined ? { title: change.title } : {}),
        ...(change.markdown !== undefined ? { preview: markdownPreview(change.markdown) } : {}),
      })
      if (change.markdown !== undefined) await planOps.current.saveDocument(pageId, documentFromMarkdown(change.markdown))
    },
    movePage: (pageId, sectionId, parentPageId, sortOrder) => planOps.current.movePageInTree(pageId, sectionId, parentPageId, sortOrder),
    setTags: (pageId, tagNames) => planOps.current.setPageTagNames(pageId, tagNames),
    trash: (pageId) => planOps.current.moveToTrash(pageId),
    snapshot: async (pageId) => { await planOps.current.createManualRevision(pageId) },
  }), [])

  const inbox = useInbox((html) => documentToMarkdown(htmlToDocument(html)))
  const fileInboxItems = (items: InboxFiling[], onProgress: (done: number, total: number) => void) =>
    fileInbox(items, onProgress, {
      ops: planOps.current,
      pages: accessiblePages,
      notebooks,
      reload: reloadWorkspace,
      expandPage: (pageId) => setExpandedPageIds((current) => (current.has(pageId) ? current : new Set([...current, pageId]))),
    })

  const openingDaily = useRef(false)
  const openDailyNote = async () => {
    if (openingDaily.current) return
    openingDaily.current = true
    try { await openOrCreateDailyNote() }
    catch (error) { showToast(error instanceof Error ? error.message : '无法打开日记', { kind: 'error' }) }
    finally { openingDaily.current = false }
  }
  const openOrCreateDailyNote = async () => {
    const now = new Date()
    const date = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(now).replaceAll('/', '-')
    const title = `${date} 日记`
    const existing = accessiblePages.find((page) => page.kind !== 'task' && page.title === title)
    if (existing) {
      openRecentPage(existing.id)
      return
    }
    const available = notebooks.filter(book => !book.locked && !isPendingNotebook(book.id))
    // The global shortcut should keep a journal together even when today's
    // first open page belongs to another project.
    const roots = accessiblePages.filter(page => page.kind !== 'task' && !page.parentPageId && page.title === '日记')
    const journalSections = new Set(roots.map(page => page.sectionId))
    const previous = available.find(book => book.sections.some(section => journalSections.has(section.id)))
    const preferredId = findQuickCaptureTarget(available)?.notebookId
    const targetNotebook = previous ?? available.find(book => book.id === preferredId) ?? available[0]
    if (!targetNotebook) {
      showToast('请先创建一个普通笔记本来保存日记')
      setCreateRequest('notebook')
      return
    }
    const targetSectionIds = new Set(targetNotebook.sections.map((section) => section.id))
    const journalRoot = roots.find(page => targetSectionIds.has(page.sectionId))
    let sectionId = journalRoot?.sectionId
    let parentPageId = journalRoot?.id
    if (!journalRoot) {
      const createdRoot = await createSection(targetNotebook.id, '日记')
      await updatePage(createdRoot.pageId, { icon: '📅' })
      sectionId = createdRoot.sectionId
      parentPageId = createdRoot.pageId
    }
    if (!sectionId) return
    const pageId = await writeMarkdownPage(
      sectionId,
      title,
      `## 今日重点\n\n- [ ] \n\n## 随手记录\n\n\n## 今日回顾\n\n`,
      parentPageId,
    )
    openPage(pageId, { sectionId, kind: 'document', trash: false, focus: true })
  }

  const clipFromClipboard = async () => {
    if (!currentSection) return
    try {
      let html = ''
      let text = ''
      if (navigator.clipboard.read) {
        for (const item of await navigator.clipboard.read()) {
          if (!html && item.types.includes('text/html')) html = await (await item.getType('text/html')).text()
          if (!text && item.types.includes('text/plain')) text = await (await item.getType('text/plain')).text()
        }
      } else {
        text = await navigator.clipboard.readText()
      }
      if (!html && !text.trim()) throw new Error('剪贴板中没有可剪藏的文字或网页内容')
      const parsed = html ? new DOMParser().parseFromString(html, 'text/html') : undefined
      const title =
        parsed?.querySelector('h1')?.textContent?.trim()
        || parsed?.title.trim()
        || text.trim().split(/\r?\n/)[0]?.slice(0, 80)
        || '网页剪藏'
      const pageId = await createPage(currentSection.id)
      const documentJson = html ? htmlToDocument(html) : documentFromMarkdown(text)
      await updatePage(pageId, { title, preview: (parsed?.body.textContent ?? text).replace(/\s+/g, ' ').trim().slice(0, 180) })
      await saveDocument(pageId, documentJson)
      openPage(pageId, { sectionId: currentSection.id, kind: 'document', trash: false })
      notifyTransfer('已从剪贴板剪藏为 Markdown；网页字体、颜色和布局已移除')
    } catch (error) {
      notifyTransfer(error instanceof Error ? error.message : '无法读取剪贴板')
    }
  }

  const lastPendingCreate = useRef(0)
  const createPendingNote = async () => {
    if (Date.now() - lastPendingCreate.current < 800) return
    lastPendingCreate.current = Date.now()
    setQuery('')
    try {
      const notebookId = await ensurePendingNotebook()
      const created = await createSection(notebookId, '无标题页面')
      rememberPendingCreated(created.pageId)
      openPage(created.pageId, { sectionId: created.sectionId, kind: 'document', trash: false, focus: true })
      setScope((current) => (current.kind === 'all' || current.kind === 'pending' ? current : { kind: 'pending' }))
    } catch (error) {
      showToast(error instanceof Error ? error.message : '无法新建笔记', { kind: 'error' })
    }
  }
  const createPendingNoteRef = useRef(createPendingNote)
  createPendingNoteRef.current = createPendingNote
  const onPaletteRef = useRef(onCommandPaletteShortcut)
  onPaletteRef.current = onCommandPaletteShortcut

  useEffect(() => window.notebookDesktop?.events.onQuickCapture(() => { void createPendingNoteRef.current() }), [])
  useEffect(() => window.notebookDesktop?.events.onCommandPalette(() => onPaletteRef.current()), [])

  const createInScope = async () => {
    setQuery('')
    try {
      if (listScope.kind === 'tasks') {
        const sectionId = activeSection || findQuickCaptureTarget(notebooks)?.sectionId
        if (!sectionId) {
          showToast('请先创建一个笔记本', { kind: 'error' })
          return
        }
        openPage(await createPage(sectionId, 'task'), { sectionId, kind: 'task', trash: false })
      } else if (listScope.kind === 'pending') {
        await createPendingNote()
      } else if (listScope.kind === 'notebook' && scopeNotebook) {
        await createTopLevelPage()
        focusEditor()
      } else {
        const target = findQuickCaptureTarget(notebooks)
        if (!target) {
          setCreateRequest('notebook')
          return
        }
        openPage(await createPage(target.sectionId), { sectionId: target.sectionId, kind: 'document', trash: false, focus: true })
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '无法新建', { kind: 'error' })
    }
  }

  const addTodo = async (title: string) => {
    const sectionId = activeSection || findQuickCaptureTarget(notebooks)?.sectionId
    if (!sectionId) {
      showToast('请先创建一个笔记本', { kind: 'error' })
      return false
    }
    try {
      const id = await createPage(sectionId, 'task')
      await updatePage(id, { title })
      return true
    } catch (error) {
      showToast(error instanceof Error ? error.message : '无法添加待办', { kind: 'error' })
      return false
    }
  }

  return {
    createPageFromMarkdown,
    createNoteFromAssistant,
    planApi,
    inbox,
    fileInboxItems,
    openDailyNote,
    clipFromClipboard,
    createPendingNote,
    createInScope,
    addTodo,
  }
}
