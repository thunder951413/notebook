import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Asset, Notebook, Page, PageDocument, Section } from '@notebook/domain'
import { indexPageForRetrieval } from '../ai/client'
import { decodeImport, encodeExport, type ImportFile } from './transfer'
import { documentToMarkdown, markdownToDocument } from '../editor/extensions'
import type { NotebookSummary } from '../model'
import { legacyDeviceId } from '../sync/legacySshSettings'
import { normalizeReferenceTargetIds, renameWikiLinks } from '@notebook/sync-contract'
import { decodeImportedText, importedTitle, TEXT_IMPORT_MAX_BYTES, textImportKind, type TextImportSkip } from './textImport'
import { prepareImportedDocument } from './importedDocument'
import { isLargeDocument, LARGE_DOCUMENT_CHARACTERS, largeDocument, replaceMarkdownSection } from './largeDocument'
import { pageLinksFromMarkdown } from './referenceIndex'
import { findTitleBacklinks, planWikiLinkRename, wikiTitleResolver } from './wikiLinkMaintenance'
import { showToast } from '../components/toast'
import { applyPendingPatch, replaceById, withRecords, withoutIds } from './pageState'
import { notebookRootSectionId, withoutNotebookRootMarker } from './notebookPageRoots'
import { recordDiagnosticEvent, rendererErrorDetails } from '../diagnostics/diagnostics'
import { adoptOrphanPhoneSections, restoreBatchIds, treePageIds, WORKSPACE_ID, repository, db, REFERENCE_INDEX_VERSION_KEY, emptyEditorDocument, recordDocumentFailure, ensureNotebookPageRoots, ensurePagePrivacyMatchesNotebook, editorDocumentFromStorage, documentNeedsAssets, rebuildReferenceIndex, enqueuePageMutation, hasPendingPageMutation } from './workspaceStore'
import { seedNotebooks, seedSections, seedPages, tagMap, toPageSummary, demoSeedAllowed } from './workspaceSeed'
import { useWorkspaceSync } from './useWorkspaceSync'
import { PENDING_NOTEBOOK_EMOJI, PENDING_NOTEBOOK_ID, PENDING_NOTEBOOK_NAME } from '../workspaceNavigation'
import { usePageTreeMoves } from './usePageTreeMoves'

export { WORKSPACE_ID, STARTUP_NOTEBOOK_ID, STARTUP_SECTION_ID, STARTUP_PAGE_ID, automationRepository } from './workspaceStore'

export const MAX_LOADED_DOCUMENTS = 32
let lastDocumentSaveDiagnosticAt = 0

export function useWorkspaceData() {
  const [notebookRecords, setNotebookRecords] = useState<Notebook[]>(() => demoSeedAllowed() ? seedNotebooks : [])
  const [sectionRecords, setSectionRecords] = useState<Section[]>(() => demoSeedAllowed() ? seedSections : [])
  const [pageRecords, setPageRecords] = useState<Page[]>(() => demoSeedAllowed() ? seedPages : [])
  const [trashRecords, setTrashRecords] = useState<Page[]>([])
  const [pageTags, setPageTags] = useState<Record<string, string[]>>(tagMap)
  const [documents, setDocuments] = useState<Record<string, Record<string, unknown>>>({})
  const [referenceIndexRevision, setReferenceIndexRevision] = useState(0)
  const [initialLoad, setInitialLoad] = useState<'loading' | 'ready' | 'failed'>('loading')
  const documentsRef = useRef(documents)
  const loadedDocumentIds = useRef(new Set<string>())
  const inFlightLoads = useRef(new Map<string, Promise<Record<string, unknown>>>())
  const pinnedDocumentId = useRef<string | undefined>(undefined)
  const mountedRef = useRef(true)
  // Latest-record mirrors for callbacks that must not depend on state identity.
  const sectionRecordsRef = useRef(sectionRecords)
  const pageRecordsRef = useRef(pageRecords)
  const trashRecordsRef = useRef(trashRecords)
  sectionRecordsRef.current = sectionRecords
  pageRecordsRef.current = pageRecords
  trashRecordsRef.current = trashRecords
  const privateNotebookIds = useMemo(() => new Set(notebookRecords.filter((notebook) => notebook.locked).map((notebook) => notebook.id)), [notebookRecords])
  const privateSectionIds = useMemo(() => new Set(sectionRecords.filter((section) => privateNotebookIds.has(section.notebookId)).map((section) => section.id)), [privateNotebookIds, sectionRecords])

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    documentsRef.current = documents
  }, [documents])

  const pruneLoadedDocumentSet = useCallback((protectId?: string) => {
    const evicted: string[] = []
    if (loadedDocumentIds.current.size > MAX_LOADED_DOCUMENTS) {
      for (const candidate of loadedDocumentIds.current) {
        if (loadedDocumentIds.current.size <= MAX_LOADED_DOCUMENTS) break
        if (
          candidate === protectId
          || candidate === pinnedDocumentId.current
          || hasPendingPageMutation(candidate)
          || inFlightLoads.current.has(candidate)
        ) continue
        loadedDocumentIds.current.delete(candidate)
        evicted.push(candidate)
      }
    }
    return evicted
  }, [])

  const putLoadedDocument = useCallback((pageId: string, tiptapJson: Record<string, unknown>) => {
    loadedDocumentIds.current.delete(pageId)
    loadedDocumentIds.current.add(pageId)
    const evicted = pruneLoadedDocumentSet(pageId)
    const apply = (current: Record<string, Record<string, unknown>>) => {
      if (current[pageId] === tiptapJson && evicted.length === 0 && Object.keys(current).length <= loadedDocumentIds.current.size) {
        return current
      }
      const next = { ...current, [pageId]: tiptapJson }
      for (const id of evicted) delete next[id]
      for (const id of Object.keys(next)) {
        if (
          !loadedDocumentIds.current.has(id)
          && id !== pageId
          && id !== pinnedDocumentId.current
          && !hasPendingPageMutation(id)
        ) {
          delete next[id]
        }
      }
      return next
    }
    documentsRef.current = apply(documentsRef.current)
    if (!mountedRef.current) return
    setDocuments((current) => {
      const next = apply(current)
      documentsRef.current = next
      return next
    })
  }, [pruneLoadedDocumentSet])

  const dropLoadedDocuments = useCallback((ids: ReadonlySet<string>) => {
    let removed = false
    for (const id of ids) {
      if (hasPendingPageMutation(id)) continue
      if (loadedDocumentIds.current.delete(id)) removed = true
    }
    if (!removed && ![...ids].some((id) => id in documentsRef.current)) return
    const apply = (current: Record<string, Record<string, unknown>>) => {
      let changed = false
      const next = { ...current }
      for (const id of ids) {
        if (hasPendingPageMutation(id) || !(id in next)) continue
        delete next[id]
        changed = true
      }
      return changed ? next : current
    }
    documentsRef.current = apply(documentsRef.current)
    if (!mountedRef.current) return
    setDocuments((current) => {
      const next = apply(current)
      documentsRef.current = next
      return next
    })
  }, [])

  const setActiveDocument = useCallback((pageId: string | undefined) => {
    pinnedDocumentId.current = pageId
    if (pageId && loadedDocumentIds.current.has(pageId)) {
      loadedDocumentIds.current.delete(pageId)
      loadedDocumentIds.current.add(pageId)
    }
  }, [])

  const reload = useCallback(async () => {
    await adoptOrphanPhoneSections().catch((error: unknown) => recordDiagnosticEvent({ level: 'error', category: 'sync', action: 'adopt-phone-sections', status: 'failed', ...rendererErrorDetails(error) }))
    pruneLoadedDocumentSet()
    const documentIds = [...loadedDocumentIds.current]
    const [loadedNotebooks, rawPages, loadedDocuments] = await Promise.all([
      repository.listNotebooks(WORKSPACE_ID),
      repository.listAllPages({ workspaceId: WORKSPACE_ID, includeDeleted: true }),
      Promise.all(documentIds.map(async (pageId) => {
        const document = await repository.getPageDocument(pageId)
        if (!document) return { document, assets: [] as Asset[] }
        const assets = documentNeedsAssets(document) ? await repository.listAssets(pageId) : []
        return { document: { ...document, tiptapJson: await editorDocumentFromStorage(document, assets) }, assets }
      })),
    ])
    const loadedSections = (await Promise.all(loadedNotebooks.map((item) => repository.listSections(item.id)))).flat()
    const pagesWithRoots = await ensureNotebookPageRoots({ sections: loadedSections, pages: rawPages })
    const loadedPages = await ensurePagePrivacyMatchesNotebook({ notebooks: loadedNotebooks, sections: loadedSections, pages: pagesWithRoots })
    const livePages = loadedPages.filter((page) => !page.deletedAt)
    // Callers that chain several mutations (AI organizing) read the mirror
    // before React has re-rendered.
    sectionRecordsRef.current = loadedSections
    pageRecordsRef.current = livePages
    const tags = await repository.listTags(WORKSPACE_ID)
    const names = new Map(tags.map((tag) => [tag.id, tag.name]))
    const tagNameSet = new Set(tags.map((tag) => tag.name))
    const livePageIds = new Set(livePages.map((page) => page.id))
    const repoWithBulkTags = repository as unknown as {
      listWorkspacePageTags?: (workspaceId: string) => Promise<Record<string, string[]> | Array<{ pageId: string; tagId: string }>>
      db?: { pageTags?: { toArray?: () => Promise<Array<{ pageId: string; tagId: string }>> } }
    }
    let nextPageTags: Record<string, string[]>
    if (typeof repoWithBulkTags.listWorkspacePageTags === 'function') {
      const bulk = await repoWithBulkTags.listWorkspacePageTags(WORKSPACE_ID)
      nextPageTags = {}
      if (Array.isArray(bulk)) {
        for (const item of bulk) {
          if (!livePageIds.has(item.pageId)) continue
          const tagName = names.get(item.tagId)
          if (!tagName) continue
          const bucket = nextPageTags[item.pageId]
          if (bucket) bucket.push(tagName)
          else nextPageTags[item.pageId] = [tagName]
        }
      } else {
        for (const [pageId, values] of Object.entries(bulk)) {
          if (!livePageIds.has(pageId)) continue
          const resolved = values.flatMap((value) => {
            const mapped = names.get(value) ?? (tagNameSet.has(value) ? value : undefined)
            return mapped ? [mapped] : []
          })
          if (resolved.length) nextPageTags[pageId] = resolved
        }
      }
    } else if (typeof repoWithBulkTags.db?.pageTags?.toArray === 'function') {
      const rows = await repoWithBulkTags.db.pageTags.toArray()
      nextPageTags = {}
      for (const item of rows) {
        if (!livePageIds.has(item.pageId)) continue
        const tagName = names.get(item.tagId)
        if (!tagName) continue
        const bucket = nextPageTags[item.pageId]
        if (bucket) bucket.push(tagName)
        else nextPageTags[item.pageId] = [tagName]
      }
    } else {
      const associations = await Promise.all(livePages.map(async (page) => [page.id, (await repository.listPageTags(page.id)).flatMap((item) => names.get(item.tagId) ?? [])] as const))
      nextPageTags = Object.fromEntries(associations)
    }
    if (!mountedRef.current) return
    setNotebookRecords(loadedNotebooks)
    setSectionRecords(loadedSections)
    setPageRecords(livePages)
    setTrashRecords(loadedPages.filter((page) => page.deletedAt))
    setPageTags(nextPageTags)
    setInitialLoad('ready')
    if (documentIds.length) {
      setDocuments((current) => {
        const next: Record<string, Record<string, unknown>> = {}
        for (const id of Object.keys(current)) {
          if (loadedDocumentIds.current.has(id) || id === pinnedDocumentId.current || hasPendingPageMutation(id)) {
            next[id] = current[id]!
          }
        }
        documentIds.forEach((pageId, index) => {
          if (!loadedDocumentIds.current.has(pageId) && pageId !== pinnedDocumentId.current && !hasPendingPageMutation(pageId)) return
          const { document } = loadedDocuments[index]!
          if (document) next[pageId] = document.tiptapJson
          // A legacy/seed page may not have a persisted body yet. Keep the
          // already-open empty editor instead of replacing it with a permanent
          // loading placeholder during an overlapping library refresh.
          else if (!next[pageId]) next[pageId] = emptyEditorDocument()
        })
        documentsRef.current = next
        return next
      })
    }
    setReferenceIndexRevision((current) => current + 1)
  }, [pruneLoadedDocumentSet])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      await repository.recoverDrafts()
      if (demoSeedAllowed() && (await repository.listNotebooks(WORKSPACE_ID)).length === 0 && await db.tombstones.count() === 0) {
        await db.transaction('rw', db.notebooks, db.sections, db.pages, async () => {
          await db.notebooks.bulkPut(seedNotebooks)
          await db.sections.bulkPut(seedSections)
          await db.pages.bulkPut(seedPages)
        })
      }
      if (!cancelled) await reload()
      if (!cancelled) recordDiagnosticEvent({ level: 'info', category: 'workspace', action: 'loaded', status: 'success' })
      if (!cancelled && globalThis.localStorage?.getItem(REFERENCE_INDEX_VERSION_KEY) !== '2') {
        await rebuildReferenceIndex()
        globalThis.localStorage?.setItem(REFERENCE_INDEX_VERSION_KEY, '2')
      }
    })().catch((error: unknown) => {
      if (cancelled) return
      setInitialLoad((current) => current === 'loading' ? 'failed' : current)
      recordDiagnosticEvent({ level: 'error', category: 'workspace', action: 'startup', status: 'failed', ...rendererErrorDetails(error) })
    })
    return () => { cancelled = true }
  }, [reload])

  const { syncState, syncError, syncProgress, syncIssues, syncNow, requestBoundarySync } = useWorkspaceSync(reload)


  const notebooks = useMemo<NotebookSummary[]>(() => notebookRecords.map((notebook) => ({
    id: notebook.id,
    name: notebook.name,
    emoji: notebook.emoji ?? '📒',
    locked: notebook.locked,
    sections: sectionRecords.filter((section) => section.notebookId === notebook.id).map((section) => ({
      id: section.id,
      name: section.name,
      color: section.color ?? '#7c3aed',
      pageCount: pageRecords.filter((page) => page.sectionId === section.id && page.kind !== 'task' && !page.deletedAt).length,
    })),
  })), [notebookRecords, sectionRecords, pageRecords])

  const pages = useMemo(() => pageRecords.map((page) => {
    const summary = toPageSummary(page)
    return { ...summary, tags: pageTags[page.id] ?? summary.tags, locked: page.locked || privateSectionIds.has(page.sectionId ?? '') }
  }), [pageRecords, pageTags, privateSectionIds])
  const trashPages = useMemo(() => trashRecords.map((page) => ({ ...toPageSummary(page), locked: page.locked || privateSectionIds.has(page.sectionId ?? '') })), [privateSectionIds, trashRecords])

  const loadDocument = useCallback(async (pageId: string) => {
    const cached = documentsRef.current[pageId]
    if (loadedDocumentIds.current.has(pageId) && cached) {
      loadedDocumentIds.current.delete(pageId)
      loadedDocumentIds.current.add(pageId)
      return cached
    }
    const inFlight = inFlightLoads.current.get(pageId)
    if (inFlight) return inFlight
    const operation = (async () => {
      const document = await repository.getPageDocument(pageId)
      if (!document) {
        const empty = emptyEditorDocument()
        putLoadedDocument(pageId, empty)
        return empty
      }
      const openStartedAt = performance.now()
      const assets = documentNeedsAssets(document)
        ? await repository.listAssets(pageId)
        : []
      const tiptapJson = await editorDocumentFromStorage(document, assets)
      const openMs = performance.now() - openStartedAt
      if (openMs > 250) recordDiagnosticEvent({ level: 'info', category: 'document', action: 'open', status: 'info', durationMs: openMs, message: `${isLargeDocument(tiptapJson) ? 'large' : 'rich'} · ${document.markdown?.length ?? 0} chars` })
      putLoadedDocument(pageId, tiptapJson)
      return tiptapJson
    })()
    inFlightLoads.current.set(pageId, operation)
    try {
      return await operation
    } finally {
      if (inFlightLoads.current.get(pageId) === operation) inFlightLoads.current.delete(pageId)
    }
  }, [putLoadedDocument])

  const saveDocument = useCallback(async (pageId: string, tiptapJson: Record<string, unknown>) => {
    const startedAt = Date.now()
    try {
      loadedDocumentIds.current.delete(pageId)
      loadedDocumentIds.current.add(pageId)
      const updatedAt = new Date().toISOString()
      const normalized = normalizeReferenceTargetIds(tiptapJson)
      const document: PageDocument = { pageId, schemaVersion: 3, markdown: documentToMarkdown(normalized), tiptapJson: isLargeDocument(normalized) ? { type: 'doc', content: [] } : normalized, updatedAt }
      await repository.stageDraft(document)
      await enqueuePageMutation(pageId, async () => {
        const page = await repository.getPage(pageId)
        if (!page) return
        // Opening a note can normalize the editor structure without changing
        // its text. That is not an edit: keep the note's date and do not
        // queue an upload.
        const stored = await repository.getPageDocument(pageId)
        if (stored?.markdown !== undefined && stored.markdown === document.markdown) {
          const draft = await repository.db?.drafts.get(pageId)
          if (draft && draft.document.updatedAt === updatedAt) await repository.db?.drafts.delete(pageId)
          putLoadedDocument(pageId, normalized)
          return
        }
        await repository.savePage({ ...page, updatedAt, syncStatus: 'pending' }, document)
        await repository.replaceDerivedPageLinks(pageId, pageLinksFromMarkdown(pageId, document.markdown!, updatedAt, wikiTitleResolver(pageRecordsRef.current)))
        setReferenceIndexRevision((current) => current + 1)
        putLoadedDocument(pageId, normalized)
        if (Date.now() - lastDocumentSaveDiagnosticAt > 30_000) {
          lastDocumentSaveDiagnosticAt = Date.now()
          recordDiagnosticEvent({ level: 'info', category: 'page', action: 'autosave', status: 'success' })
        }
        if (!page.locked && !privateSectionIds.has(page.sectionId ?? '')) void indexPageForRetrieval(WORKSPACE_ID, pageId, page.title, extractDocumentText(normalized)).catch(() => undefined)
      })
    } catch (error) {
      recordDocumentFailure('autosave', error, startedAt)
      throw error
    }
  }, [privateSectionIds, putLoadedDocument])

  const stageDocument = useCallback(async (pageId: string, tiptapJson: Record<string, unknown>) => {
    const startedAt = Date.now()
    try {
      const updatedAt = new Date().toISOString()
      await repository.stageDraft({ pageId, schemaVersion: 3, markdown: documentToMarkdown(tiptapJson), tiptapJson: isLargeDocument(tiptapJson) ? { type: 'doc', content: [] } : tiptapJson, updatedAt })
    } catch (error) {
      recordDocumentFailure('draft-stage', error, startedAt)
      throw error
    }
  }, [])

  const saveDocumentSection = useCallback(async (pageId: string, source: string, start: number, end: number, replacement: string) => {
    const merged = replaceMarkdownSection(source, start, end, replacement)
    await enqueuePageMutation(pageId, async () => {
      const conflict = await db.transaction('rw', db.tables, async () => {
        const page = await repository.getPage(pageId)
        const stored = await repository.getPageDocument(pageId)
        if (!page || page.deletedAt || !stored) throw new Error('笔记已被移走或删除，无法保存章节')
        const current = stored.markdown ?? documentToMarkdown(stored.tiptapJson)
        const updatedAt = new Date().toISOString()
        if (current !== source && current !== merged.markdown) {
          // A recovery version survives page switches; never overwrite an
          // intervening sync/AI edit with our older whole-document snapshot.
          await db.revisions.put({ id: `chapter-recovery:${pageId}`, pageId, pageIcon: page.icon ?? null,
            document: { pageId, schemaVersion: 3, markdown: merged.markdown, tiptapJson: { type: 'doc', content: [] }, updatedAt }, createdAt: updatedAt, reason: 'manual' })
          return true
        }
        if (current !== merged.markdown) {
          await repository.savePage({ ...page, updatedAt, syncStatus: 'pending' }, { pageId, schemaVersion: 3, markdown: merged.markdown, tiptapJson: { type: 'doc', content: [] }, updatedAt })
          await repository.replaceDerivedPageLinks(pageId, pageLinksFromMarkdown(pageId, merged.markdown, updatedAt, wikiTitleResolver(pageRecordsRef.current)))
        }
        return false
      })
      if (conflict) throw new Error('正文已有其他更新，未覆盖。本次修改已保存在版本历史中，请返回阅读后重新打开章节。')
      const assets = await repository.listAssets(pageId)
      putLoadedDocument(pageId, largeDocument(merged.markdown, assets))
      setReferenceIndexRevision((current) => current + 1)
    })
    return merged
  }, [putLoadedDocument])

  const loadBacklinks = useCallback(async (pageId: string, options?: { indexedOnly?: boolean }) => {
    const indexed = await repository.listBacklinks(pageId)
    const target = pageRecordsRef.current.find((page) => page.id === pageId)
    if (!target || options?.indexedOnly) return indexed
    // Title links to a page created after the linking note was saved are not
    // in the stored index yet; find them by title.
    const byTitle = await findTitleBacklinks(repository, target, pageRecordsRef.current, (page) => Boolean(page.locked) || privateSectionIds.has(page.sectionId ?? ''))
    const known = new Set(indexed.map((link) => link.id))
    return [...indexed, ...byTitle.filter((link) => !known.has(link.id))]
  }, [privateSectionIds])
  const loadUnlinkedMentions = useCallback(async (pageId: string, signal?: AbortSignal) => {
    const target = pageRecords.find((page) => page.id === pageId)
    const title = target?.title.trim()
    if (!target || !title || title.length < 2) return []
    const normalizedTitle = title.toLocaleLowerCase()
    if (signal?.aborted) return []
    const candidateIds = new Set(pageRecords
      .filter((source) => source.id !== pageId && !source.deletedAt && !source.locked && !privateSectionIds.has(source.sectionId ?? ''))
      .map((source) => source.id))
    // Reuse the incremental workspace search cache to narrow the candidate
    // set. Exact verification below prevents fuzzy search results from being
    // reported as mentions while avoiding one IndexedDB read per page.
    const candidates = (await repository.searchWorkspaceCandidates(WORKSPACE_ID, title, Math.max(50, candidateIds.size)))
      .filter((source) => candidateIds.has(source.id))
    const mentions: { pageId: string; excerpt: string }[] = []
    for (let offset = 0; offset < candidates.length; offset += 8) {
      if (signal?.aborted) return []
      const batch = candidates.slice(offset, offset + 8)
      const candidateDocuments = await Promise.all(batch.map((source) => repository.getPageDocument(source.id)))
      batch.forEach((source, index) => {
        const document = candidateDocuments[index]
        if (!document) return
        const markdown = document.markdown ?? documentToMarkdown(document.tiptapJson)
        const withoutReferences = markdown.replace(/!?\[\[[^\]]+\]\]/g, '')
        const matchIndex = withoutReferences.toLocaleLowerCase().indexOf(normalizedTitle)
        if (matchIndex < 0) return
        mentions.push({
          pageId: source.id,
          excerpt: withoutReferences.slice(Math.max(0, matchIndex - 38), matchIndex + title.length + 70).replace(/\s+/g, ' ').trim(),
        })
      })
      if (offset + 8 < candidates.length) await new Promise<void>((resolve) => window.setTimeout(resolve, 0))
    }
    return mentions
  }, [pageRecords, privateSectionIds])

  const createPage = useCallback(async (sectionId: string, kind: Page['kind'] = 'document', parentPageId?: string, title?: string) => {
    const now = new Date().toISOString()
    const siblings = pageRecords.filter((item) => item.sectionId === sectionId && item.parentPageId === parentPageId && !item.deletedAt)
    const sortOrder = Math.max(0, ...siblings.map((item) => item.sortOrder ?? 0)) + 1000
    const page: Page = { id: crypto.randomUUID(), workspaceId: WORKSPACE_ID, sectionId, parentPageId, sortOrder, treeUpdatedAt: now, kind, title: title?.trim() || (kind === 'task' ? '' : '无标题页面'), preview: '', favorite: false, createdAt: now, updatedAt: now, syncStatus: 'pending', locked: privateSectionIds.has(sectionId) }
    const tiptapJson = emptyEditorDocument()
    const document: PageDocument = { pageId: page.id, schemaVersion: 3, markdown: '', tiptapJson, updatedAt: now }
    // Create the page and its canonical empty body together. Updating the local
    // React state directly avoids a full-library reload and ensures a new page
    // opens as an editor immediately rather than showing a loading placeholder.
    await repository.savePage(page, document)
    // A concurrent reload may already have read this newly saved page.
    setPageRecords((current) => current.some((item) => item.id === page.id) ? current : [page, ...current])
    putLoadedDocument(page.id, tiptapJson)
    recordDiagnosticEvent({ level: 'info', category: 'page', action: 'create', status: 'success', message: kind })
    return page.id
  }, [pageRecords, privateSectionIds, putLoadedDocument])

  const createNotebook = useCallback(async (name: string, emoji = '📒') => {
    const now = new Date().toISOString()
    const notebook: Notebook = { id: crypto.randomUUID(), workspaceId: WORKSPACE_ID, name, emoji, sortOrder: notebookRecords.length, createdAt: now, updatedAt: now }
    await repository.saveNotebook(notebook); await reload(); return notebook.id
  }, [notebookRecords.length, reload])

  /** The 待处理 system notebook, created on first use (same ID on every device). */
  const ensurePendingNotebook = useCallback(async () => {
    if (notebookRecords.some((notebook) => notebook.id === PENDING_NOTEBOOK_ID)) return PENDING_NOTEBOOK_ID
    const now = new Date().toISOString()
    await repository.saveNotebook({ id: PENDING_NOTEBOOK_ID, workspaceId: WORKSPACE_ID, name: PENDING_NOTEBOOK_NAME, emoji: PENDING_NOTEBOOK_EMOJI, sortOrder: -1, createdAt: now, updatedAt: now })
    await reload()
    return PENDING_NOTEBOOK_ID
  }, [notebookRecords, reload])

  const createSection = useCallback(async (notebookId: string, name: string) => {
    const now = new Date().toISOString()
    const section: Section = { id: crypto.randomUUID(), notebookId, name, color: '#7c3aed', sortOrder: sectionRecords.filter((item) => item.notebookId === notebookId).length, createdAt: now, updatedAt: now }
    const root: Page = {
      id: crypto.randomUUID(),
      workspaceId: WORKSPACE_ID,
      sectionId: section.id,
      sortOrder: section.sortOrder * 1000,
      treeUpdatedAt: now,
      kind: 'document',
      title: name,
      preview: '',
      favorite: false,
      createdAt: now,
      updatedAt: now,
      syncStatus: 'pending',
      legacyMetadata: { notebookRootSectionId: section.id },
    }
    const tiptapJson = emptyEditorDocument()
    await repository.saveSection(section)
    await repository.savePage(root, { pageId: root.id, schemaVersion: 3, markdown: '', tiptapJson, updatedAt: now })
    putLoadedDocument(root.id, tiptapJson)
    await reload()
    return { sectionId: section.id, pageId: root.id }
  }, [putLoadedDocument, reload, sectionRecords])

  const renameNotebook = useCallback(async (notebookId: string, name: string) => {
    const notebook = notebookRecords.find((item) => item.id === notebookId)
    if (!notebook) throw new Error('笔记本不存在')
    await repository.saveNotebook({ ...notebook, name, updatedAt: new Date().toISOString() })
    await reload()
  }, [notebookRecords, reload])

  const deleteNotebook = useCallback(async (notebookId: string) => {
    await repository.deleteNotebook(notebookId, new Date().toISOString(), legacyDeviceId())
    recordDiagnosticEvent({ level: 'warning', category: 'notebook', action: 'delete', status: 'success' })
    await reload()
  }, [reload])

  const renameSection = useCallback(async (sectionId: string, name: string) => {
    const section = sectionRecords.find((item) => item.id === sectionId)
    if (!section) throw new Error('分区不存在')
    await repository.saveSection({ ...section, name, updatedAt: new Date().toISOString() })
    await reload()
  }, [reload, sectionRecords])

  const deleteSection = useCallback(async (sectionId: string) => {
    await repository.deleteSection(sectionId, new Date().toISOString(), legacyDeviceId())
    recordDiagnosticEvent({ level: 'warning', category: 'section', action: 'delete', status: 'success' })
    await reload()
  }, [reload])

  const duplicatePage = useCallback(async (pageId: string) => {
    const id = crypto.randomUUID()
    const copy = await repository.duplicatePage(pageId, id, new Date().toISOString())
    const legacyMetadata = withoutNotebookRootMarker(copy.legacyMetadata)
    if (legacyMetadata !== copy.legacyMetadata) await repository.savePage({ ...copy, legacyMetadata })
    await reload()
    return id
  }, [reload])

  /** Keeps `[[old title]]` links pointing at a renamed page. */
  const updateTitleLinksAfterRename = useCallback(async (oldTitle: string, newTitle: string, pagesAfterRename: Page[]) => {
    const plan = await planWikiLinkRename(repository, oldTitle, newTitle, pagesAfterRename)
    let updatedPages = 0
    for (const item of plan) {
      await enqueuePageMutation(item.page.id, async () => {
        const current = await repository.getPage(item.page.id)
        const stored = await repository.getPageDocument(item.page.id)
        if (!current || stored?.markdown === undefined) return
        // Rewrite the stored body: it may have changed since the scan.
        const fresh = renameWikiLinks(stored.markdown, oldTitle, newTitle)
        if (!fresh.count) return
        const updatedAt = new Date().toISOString()
        const large = fresh.markdown.length >= LARGE_DOCUMENT_CHARACTERS
        const tiptapJson = large ? { type: 'doc', content: [] } : normalizeReferenceTargetIds(markdownToDocument(fresh.markdown))
        await repository.savePage({ ...current, updatedAt, syncStatus: 'pending' }, { pageId: current.id, schemaVersion: 3, markdown: fresh.markdown, tiptapJson, updatedAt })
        await repository.replaceDerivedPageLinks(current.id, pageLinksFromMarkdown(current.id, fresh.markdown, updatedAt, wikiTitleResolver(pagesAfterRename)))
        setPageRecords((records) => records.map((page) => page.id === current.id ? { ...page, updatedAt, syncStatus: 'pending' } : page))
        if (loadedDocumentIds.current.has(current.id)) {
          const editorDoc = large ? largeDocument(fresh.markdown, await repository.listAssets(current.id)) : tiptapJson
          putLoadedDocument(current.id, editorDoc)
        }
        updatedPages += 1
      })
    }
    if (updatedPages) {
      setReferenceIndexRevision((current) => current + 1)
      showToast(`已更新 ${updatedPages} 篇笔记中指向“${newTitle}”的链接`)
    }
    return updatedPages
  }, [putLoadedDocument])

  const updatePage = useCallback(async (pageId: string, patch: Partial<Page>) => {
    const renamed = await enqueuePageMutation(pageId, async () => {
      const page = await repository.getPage(pageId)
      if (!page) throw new Error(`Page not found: ${pageId}`)
      if (Object.prototype.hasOwnProperty.call(patch, 'icon') && patch.icon !== page.icon) {
        await repository.createManualRevision(pageId)
      }
      const updatedAt = new Date().toISOString()
      const saved = applyPendingPatch(page, patch, updatedAt)
      await repository.savePage(saved)
      // A top-level page owns a transparent legacy Section whose name follows
      // the title, so the rename touches two records.
      let renamedSection: Section | undefined
      const rootSectionId = notebookRootSectionId(page)
      if (rootSectionId && typeof patch.title === 'string') {
        const section = sectionRecordsRef.current.find((item) => item.id === rootSectionId)
        if (section) {
          renamedSection = { ...section, name: patch.title, updatedAt }
          await repository.saveSection(renamedSection)
        }
      }
      // Mirror just the touched records; reloading the entire library for a
      // favorite/icon/reminder toggle cost a full scan plus one read per page.
      setPageRecords((current) => replaceById(current, saved))
      if (renamedSection) setSectionRecords((current) => replaceById(current, renamedSection))
      setReferenceIndexRevision((current) => current + 1)
      return typeof patch.title === 'string' && page.title !== saved.title ? { from: page.title, to: saved.title, saved } : undefined
    })
    if (renamed) await updateTitleLinksAfterRename(renamed.from, renamed.to, replaceById(pageRecordsRef.current, renamed.saved))
  }, [updateTitleLinksAfterRename])

  const { movePageInTree, promotePageToNotebookRoot, reorderNotebookRoot, movePageToNotebookTop } = usePageTreeMoves({ notebookRecords, sectionRecords, pageRecords, reload })


  const loadTaskSteps = useCallback((pageId: string) => repository.listTaskSteps(pageId), [])
  const saveTaskSteps = useCallback((pageId: string, steps: import('@notebook/domain').TaskStep[]) => repository.saveTaskSteps(pageId, steps), [])

  const importFiles = useCallback(async (files: ImportFile[], sectionId: string) => {
    const textFiles = files.filter((file) => /\.(md|markdown|txt|html?)$/i.test(file.name))
    const firstOrder = Math.max(0, ...pageRecords.filter((page) => page.sectionId === sectionId && !page.parentPageId && !page.deletedAt).map((page) => page.sortOrder ?? 0)) + 1000
    for (const [index, file] of textFiles.entries()) {
      const now = new Date().toISOString()
      const id = crypto.randomUUID()
      const source = decodeImportedText(file.data)
      const { markdown, tiptapJson, preview } = prepareImportedDocument(source, textImportKind(file.name)!)
      const title = file.name.replace(/\.(md|markdown|txt|html?)$/i, '') || '导入页面'
      const page: Page = { id, workspaceId: WORKSPACE_ID, sectionId, sortOrder: firstOrder + index * 1000, treeUpdatedAt: now, kind: 'document', title, preview, favorite: false, createdAt: now, updatedAt: now, syncStatus: 'pending' }
      await repository.savePage(page, { pageId: id, schemaVersion: 3, markdown, tiptapJson, updatedAt: now })
      await repository.replaceDerivedPageLinks(id, pageLinksFromMarkdown(id, markdown, now, wikiTitleResolver(pageRecordsRef.current)))
    }
    const bundleFiles = files.filter((file) => !/\.(md|markdown|txt|html?)$/i.test(file.name))
    const decoded = bundleFiles.length ? await decodeImport(bundleFiles, WORKSPACE_ID) : undefined
    if (decoded) await repository.restoreCompleteBackup(decoded.bundle, decoded.assetContents)
    await reload()
    const imported = textFiles.length + (decoded?.bundle.pages.length ?? 0)
    recordDiagnosticEvent({ level: 'info', category: 'data', action: 'import', status: 'success', message: `${imported} 个页面` })
    return imported
  }, [pageRecords, reload])

  /**
   * Imports loose Markdown / plain-text / HTML files as notes under a chosen
   * place in the tree (a notebook's top level, or inside a page). Files that
   * cannot be imported are reported instead of failing the whole batch.
   */
  const importTextFiles = useCallback(async (files: ImportFile[], target: { sectionId: string; parentPageId?: string }) => {
    const skipped: TextImportSkip[] = []
    const createdIds: string[] = []
    const siblings = pageRecordsRef.current.filter((page) => page.sectionId === target.sectionId && page.parentPageId === target.parentPageId && !page.deletedAt)
    let sortOrder = Math.max(0, ...siblings.map((page) => page.sortOrder ?? 0)) + 1000
    const locked = privateSectionIds.has(target.sectionId) || Boolean(target.parentPageId && pageRecordsRef.current.find((page) => page.id === target.parentPageId)?.locked)
    const stages = { prepare: 0, save: 0, links: 0 }
    const importStartedAt = performance.now()
    for (const file of files) {
      const kind = textImportKind(file.name)
      if (!kind) { skipped.push({ name: file.name, reason: '不支持的格式' }); continue }
      if (file.data.byteLength > TEXT_IMPORT_MAX_BYTES) { skipped.push({ name: file.name, reason: '超过 5 MB' }); continue }
      let mark = performance.now()
      const source = decodeImportedText(file.data)
      if (!source.trim()) { skipped.push({ name: file.name, reason: '空文件' }); continue }
      try {
        const title = importedTitle(file.name, source, kind)
        const { markdown, tiptapJson, preview } = prepareImportedDocument(source, kind, title)
        stages.prepare += performance.now() - mark
        const now = new Date().toISOString()
        const id = crypto.randomUUID()
        const page: Page = { id, workspaceId: WORKSPACE_ID, sectionId: target.sectionId, parentPageId: target.parentPageId, sortOrder, treeUpdatedAt: now, kind: 'document', title, preview, favorite: false, createdAt: now, updatedAt: now, syncStatus: 'pending', ...(locked ? { locked: true } : {}) }
        mark = performance.now()
        await repository.savePage(page, { pageId: id, schemaVersion: 3, markdown, tiptapJson, updatedAt: now })
        stages.save += performance.now() - mark
        mark = performance.now()
        await repository.replaceDerivedPageLinks(id, pageLinksFromMarkdown(id, markdown, now, wikiTitleResolver(pageRecordsRef.current)))
        stages.links += performance.now() - mark
        createdIds.push(id)
        sortOrder += 1000
      } catch (error) {
        skipped.push({ name: file.name, reason: error instanceof Error ? error.message.slice(0, 60) : '无法解析' })
      }
    }
    const reloadStartedAt = performance.now()
    if (createdIds.length) await reload()
    const ms = (value: number) => `${Math.round(value)}ms`
    recordDiagnosticEvent({ level: 'info', category: 'data', action: 'import-stages', status: 'info', durationMs: performance.now() - importStartedAt,
      message: `prepare ${ms(stages.prepare)} · save ${ms(stages.save)} · links ${ms(stages.links)} · reload ${ms(performance.now() - reloadStartedAt)}` })
    recordDiagnosticEvent({ level: skipped.length ? 'warning' : 'info', category: 'data', action: 'import', status: 'success', message: `${createdIds.length} 个页面，跳过 ${skipped.length} 个` })
    return { createdIds, skipped }
  }, [privateSectionIds, reload])

  const exportWorkspace = useCallback(async () => {
    const startedAt = performance.now()
    const bundle = await repository.exportData(WORKSPACE_ID)
    const result = await encodeExport(bundle, await repository.exportAssetContents(new Set(bundle.pages.map((page) => page.id))))
    recordDiagnosticEvent({ level: 'info', category: 'data', action: 'export', status: 'success', message: `${bundle.pages.length} 个页面`, durationMs: performance.now() - startedAt })
    return result
  }, [])
  const loadAssets = useCallback((pageId: string) => repository.listAssets(pageId), [])
  const saveAsset = useCallback(async (pageId: string, file: File) => {
    const kind: Asset['kind'] = file.type.startsWith('image/') ? 'image' : file.type.startsWith('audio/') ? 'audio' : file.type.startsWith('video/') ? 'video' : 'file'
    const asset: Asset = { id: crypto.randomUUID(), pageId, kind, filename: file.name, mimeType: file.type || 'application/octet-stream', byteSize: file.size, createdAt: new Date().toISOString() }
    await repository.saveAsset(asset, file)
    recordDiagnosticEvent({ level: 'info', category: 'asset', action: 'save', status: 'success', message: `${kind} · ${file.size} bytes` })
    return asset
  }, [])
  const openAsset = useCallback(async (asset: Asset) => {
    const content = await repository.getAssetContent(asset.id)
    if (!content) throw new Error('附件内容尚未下载到本机')
    const url = URL.createObjectURL(content)
    const link = Object.assign(document.createElement('a'), { href: url, download: asset.filename })
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }, [])
  const getAssetContent = useCallback((assetId: string) => repository.getAssetContent(assetId), [])
  const searchWorkspace = useCallback(async (query: string, limit?: number, includeLocked = false, signal?: AbortSignal) => {
    if (initialLoad !== 'ready') return []
    const results = await repository.searchWorkspace(WORKSPACE_ID, query, limit, signal, includeLocked ? undefined : privateSectionIds)
    const visible = includeLocked ? results : results.filter((page) => !page.locked && !privateSectionIds.has(page.sectionId ?? ''))
    return limit == null ? visible : visible.slice(0, limit)
  }, [initialLoad, privateSectionIds])
  // The panel accepts input immediately. Do not query with an empty privacy
  // scope while the first workspace snapshot is still loading.
  const searchWorkspaceHits = useMemo(() => {
    if (initialLoad === 'loading') return undefined
    return async (query: string, includeLocked = false, signal?: AbortSignal, limit = 40, offset = 0) => {
      if (initialLoad === 'failed') throw new Error('工作区尚未加载')
      const hits = await repository.searchWorkspaceHits(WORKSPACE_ID, query, limit, signal, includeLocked ? undefined : privateSectionIds, offset)
      return includeLocked ? hits : hits.filter(({ page }) => !page.locked && !privateSectionIds.has(page.sectionId ?? ''))
    }
  }, [initialLoad, privateSectionIds])
  const searchWorkspaceCandidates = useCallback(async (query: string, limit = 50) => {
    const results = await repository.searchWorkspaceCandidates(WORKSPACE_ID, query, limit)
    return results.filter((page) => !page.locked && !privateSectionIds.has(page.sectionId ?? '')).slice(0, limit)
  }, [privateSectionIds])
  const moveToTrash = useCallback(async (pageId: string) => {
    const ids = new Set(treePageIds(pageRecordsRef.current, pageId))
    const deletedAt = new Date().toISOString()
    for (const id of [...ids].reverse()) await repository.movePageToTrash(id, deletedAt, legacyDeviceId())
    recordDiagnosticEvent({ level: 'warning', category: 'page', action: 'trash', status: 'success', message: `${ids.size} 个页面` })
    // Read the moved records back so the mirror matches storage exactly.
    const trashed: Page[] = []
    for (const id of ids) {
      const page = await repository.getPage(id)
      if (page?.deletedAt) trashed.push(page)
    }
    setPageRecords((current) => withoutIds(current, ids))
    setTrashRecords((current) => withRecords(current, trashed))
    setReferenceIndexRevision((current) => current + 1)
  }, [])
  const restorePage = useCallback(async (pageId: string) => {
    const ids = new Set(restoreBatchIds(trashRecordsRef.current, pageId))
    for (const id of ids) await repository.restorePage(id)
    recordDiagnosticEvent({ level: 'info', category: 'page', action: 'restore', status: 'success', message: `${ids.size} 个页面` })
    const restored: Page[] = []
    for (const id of ids) {
      const page = await repository.getPage(id)
      if (page && !page.deletedAt) restored.push(page)
    }
    setTrashRecords((current) => withoutIds(current, ids))
    setPageRecords((current) => withRecords(current, restored))
    setReferenceIndexRevision((current) => current + 1)
  }, [])
    const purgePage = useCallback(async (pageId: string) => {
    const page = trashRecordsRef.current.find((item) => item.id === pageId) ?? await repository.getPage(pageId)
    const rootSectionId = page ? notebookRootSectionId(page) : undefined
    if (rootSectionId) {
      const removedIds = new Set([
        ...pageRecordsRef.current.filter((item) => item.sectionId === rootSectionId).map((item) => item.id),
        ...trashRecordsRef.current.filter((item) => item.sectionId === rootSectionId).map((item) => item.id),
      ])
      await repository.deleteSection(rootSectionId, new Date().toISOString(), legacyDeviceId())
      // The section cascade purges every page that lives in it, trashed or not.
      setPageRecords((current) => current.filter((item) => item.sectionId !== rootSectionId))
      setSectionRecords((current) => current.filter((item) => item.id !== rootSectionId))
      setTrashRecords((current) => current.filter((item) => item.sectionId !== rootSectionId))
      dropLoadedDocuments(removedIds)
      recordDiagnosticEvent({ level: 'warning', category: 'page', action: 'purge', status: 'success' })
      setReferenceIndexRevision((current) => current + 1)
      return
    }
    const ids = new Set(treePageIds(trashRecordsRef.current, pageId))
    const deletedAt = new Date().toISOString()
    for (const id of [...ids].reverse()) await repository.purgePage(id, deletedAt, legacyDeviceId())
    dropLoadedDocuments(ids)
    recordDiagnosticEvent({ level: 'warning', category: 'page', action: 'purge', status: 'success', message: `${ids.size} 个页面` })
    setTrashRecords((current) => withoutIds(current, ids))
    setReferenceIndexRevision((current) => current + 1)
  }, [dropLoadedDocuments])
  /**
   * Permanently deletes the given trashed pages (children first). A trashed
   * section root takes its section with it only when nothing else lives there;
   * a root whose section still holds live pages is purged alone, so emptying
   * the trash never cascades into notes that were not trashed.
   */
  const emptyTrash = useCallback(async (only: ReadonlySet<string>) => {
    const trash = trashRecordsRef.current.filter((page) => only.has(page.id))
    if (!trash.length) return 0
    const byId = new Map(trash.map((page) => [page.id, page]))
    const depth = (page: Page) => {
      let level = 0
      for (let parent = page.parentPageId ? byId.get(page.parentPageId) : undefined; parent && level < 64; parent = parent.parentPageId ? byId.get(parent.parentPageId) : undefined) level += 1
      return level
    }
    const deletedAt = new Date().toISOString()
    const purged = new Set<string>()
    for (const page of [...trash].sort((a, b) => depth(b) - depth(a))) {
      await repository.purgePage(page.id, deletedAt, legacyDeviceId())
      purged.add(page.id)
    }
    const emptiedSections = new Set<string>()
    for (const page of trash) {
      const sectionId = notebookRootSectionId(page)
      if (!sectionId) continue
      const stillUsed = pageRecordsRef.current.some((item) => item.sectionId === sectionId)
        || trashRecordsRef.current.some((item) => item.sectionId === sectionId && !purged.has(item.id))
      if (!stillUsed) emptiedSections.add(sectionId)
    }
    for (const sectionId of emptiedSections) await repository.deleteSection(sectionId, deletedAt, legacyDeviceId())
    dropLoadedDocuments(purged)
    recordDiagnosticEvent({ level: 'warning', category: 'page', action: 'empty-trash', status: 'success', message: `${purged.size} 个页面` })
    setTrashRecords((current) => withoutIds(current, purged))
    if (emptiedSections.size) setSectionRecords((current) => current.filter((item) => !emptiedSections.has(item.id)))
    setReferenceIndexRevision((current) => current + 1)
    return purged.size
  }, [dropLoadedDocuments])
  const loadRevisions = useCallback((pageId: string) => repository.listRevisions(pageId), [])
  const createManualRevision = useCallback((pageId: string) => repository.createManualRevision(pageId), [])
  /** The stored modification time (for "changed since the plan was made" checks). */
  const getPageUpdatedAt = useCallback(async (pageId: string) => {
    const page = await repository.getPage(pageId)
    return page && !page.deletedAt ? page.updatedAt : undefined
  }, [])
  /** Sets a page's tags by name, creating tags that do not exist yet. */
  const setPageTagNames = useCallback(async (pageId: string, names: string[]) => {
    const tags = await repository.ensureTags(WORKSPACE_ID, names)
    await repository.savePageTags(pageId, tags.map((tag) => tag.id))
    setPageTags((current) => ({ ...current, [pageId]: tags.map((tag) => tag.name) }))
  }, [])
  const resetRevisionHistory = useCallback(async () => {
    const result = await repository.resetRevisionHistory(WORKSPACE_ID)
    await reload()
    return result
  }, [reload])
  const restoreRevision = useCallback(async (revisionId: string) => {
    const document = await repository.restoreRevision(revisionId)
    const assets = documentNeedsAssets(document) ? await repository.listAssets(document.pageId) : []
    putLoadedDocument(document.pageId, await editorDocumentFromStorage(document, assets))
    await reload()
    return document.pageId
  }, [putLoadedDocument, reload])
  const loadReadingPosition = useCallback((pageId: string) => repository.getReadingPosition(pageId), [])
  const saveReadingPosition = useCallback(async (pageId: string, viewportOffsetFraction: number, anchorUtf16Offset?: number) => {
    await repository.saveReadingPosition({
      id: pageId,
      pageId,
      // Only the large-note reader knows an exact offset; a stale one next to a
      // new fraction would send another device to the wrong place.
      anchorUtf16Offset: anchorUtf16Offset !== undefined && Number.isInteger(anchorUtf16Offset) && anchorUtf16Offset > 0 ? anchorUtf16Offset : 0,
      viewportOffsetFraction: Math.max(0, Math.min(1, viewportOffsetFraction)),
      updatedAt: new Date().toISOString(),
      deviceId: legacyDeviceId(),
    })
  }, [])
  return { emptyTrash, notebooks, pages, trashPages, documents, setActiveDocument, referenceIndexRevision, syncState, syncError, syncProgress, syncIssues, syncNow, requestBoundarySync, reloadWorkspace: reload, loadDocument, saveDocument, saveDocumentSection, stageDocument, loadBacklinks, loadUnlinkedMentions, createPage, createNotebook, ensurePendingNotebook, createSection, renameNotebook, deleteNotebook, renameSection, deleteSection, duplicatePage, updatePage, movePageInTree, promotePageToNotebookRoot, reorderNotebookRoot, movePageToNotebookTop, loadTaskSteps, saveTaskSteps, importFiles, importTextFiles, exportWorkspace, loadAssets, saveAsset, openAsset, getAssetContent, searchWorkspace, searchWorkspaceHits, searchWorkspaceCandidates, moveToTrash, restorePage, purgePage, loadRevisions, createManualRevision, resetRevisionHistory, restoreRevision, loadReadingPosition, saveReadingPosition, getPageUpdatedAt, setPageTagNames }
}


function extractDocumentText(value: unknown): string {
  if (isLargeDocument(value)) return value.markdown
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(extractDocumentText).join(' ')
  if (!value || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  return [record.text, record.content].map(extractDocumentText).filter(Boolean).join(' ')
}
