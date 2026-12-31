import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { NotebookSummary, PageSummary } from '../model'
import { AI_NOT_CONFIGURED, aiConfigured, completeAI } from '../ai/completion'
import { locationsForModel, type InboxLocation } from '../ai/inbox'
import {
  IDLE_BEFORE_FILING_MS,
  MAX_NOTES_PER_REQUEST,
  RETRY_DELAYS_MS,
  appendFilingLog,
  filingBasis,
  filingLocations,
  filingMessages,
  forgetLocalPending,
  isUntitled,
  needsJudgement,
  notebookNameKey,
  parseFilingSuggestions,
  readyForFiling,
  readFilingLog,
  readFilingSettings,
  readLocalPendingIds,
  readPendingRecords,
  rememberLocalPending,
  removeFromFilingLog,
  saveFilingSettings,
  savePendingRecords,
  shouldAutoFile,
  type FilingLogEntry,
  type FilingSettings,
  type PendingNote,
  type PendingRecord,
  type PendingSuggestion,
} from '../ai/pendingFiling'
import { isPendingNotebook, PENDING_NOTEBOOK_ID } from '../workspaceNavigation'
import { failureMessage } from './OrganizePanel'
import { showToast } from '../components/toast'

/** Workspace writes the filer needs (always the latest functions). */
export interface PendingFilingOps {
  loadMarkdown(pageId: string): Promise<string | undefined>
  createNotebook(name: string, emoji?: string): Promise<string>
  createSection(notebookId: string, name: string): Promise<{ sectionId: string; pageId: string }>
  createPage(sectionId: string, kind: 'document', parentPageId?: string, title?: string): Promise<string>
  updatePage(pageId: string, patch: { title?: string }): Promise<void>
  setPageTagNames(pageId: string, names: string[]): Promise<void>
  movePageInTree(pageId: string, sectionId: string, parentPageId: string | undefined, sortOrder: number): Promise<void>
  movePageToNotebookTop(pageId: string, notebookId: string): Promise<string>
  openPage(pageId: string): void
}

/** Where to file one note: an existing place (optionally in a new folder there) or a new notebook. */
export type FilingTarget =
  | { kind: 'location'; locationKey: string; newFolder?: string }
  | { kind: 'newNotebook'; name: string; emoji: string }

export interface PendingFiling {
  /** Top-level notes in 待处理 (children move with them). */
  pendingPages: PageSummary[]
  records: Record<string, PendingRecord>
  judging: ReadonlySet<string>
  filing: ReadonlySet<string>
  locations: InboxLocation[]
  locationLabel(key: string): string | undefined
  configured: boolean
  settings: FilingSettings
  setSettings(settings: FilingSettings): void
  log: FilingLogEntry[]
  /** Notes with a suggestion waiting for the user. */
  attentionCount: number
  /** Pending notes sharing the same proposed new notebook (by page). */
  sameNotebookPeers(pageId: string): string[]
  file(pageId: string, target: FilingTarget): Promise<void>
  /** Create one new notebook and file every given note into it. */
  fileIntoNewNotebook(pageIds: string[], name: string, emoji: string): Promise<void>
  fileAllSuggested(): Promise<void>
  dismiss(pageId: string): void
  judgeNow(pageIds?: string[]): void
  undo(pageId: string): Promise<void>
  rememberCreated(pageId: string): void
}

const TICK_MS = 15_000

/**
 * The 待处理 filer: decides when a pending note is settled, asks the AI where
 * it belongs, moves it by itself when sure (notes created on this device
 * only, never the one being edited) and otherwise keeps a suggestion.
 */
export function usePendingFiling({ pages, notebooks, tags, activePageId, ops }: {
  pages: PageSummary[]
  notebooks: NotebookSummary[]
  tags: string[]
  activePageId?: string
  ops: PendingFilingOps
}): PendingFiling {
  const [records, setRecords] = useState<Record<string, PendingRecord>>(readPendingRecords)
  const [settings, setSettingsState] = useState<FilingSettings>(readFilingSettings)
  const [log, setLog] = useState<FilingLogEntry[]>(readFilingLog)
  const [judging, setJudging] = useState<ReadonlySet<string>>(() => new Set())
  const [filing, setFiling] = useState<ReadonlySet<string>>(() => new Set())
  const [forced, setForced] = useState<ReadonlySet<string>>(() => new Set())
  const [now, setNow] = useState(() => Date.now())
  const configured = aiConfigured()

  const latestOps = useRef(ops)
  latestOps.current = ops
  const recordsRef = useRef(records)
  recordsRef.current = records
  const activePageIdRef = useRef(activePageId)
  activePageIdRef.current = activePageId
  const running = useRef<AbortController | undefined>(undefined)
  const filingRef = useRef(new Set<string>())
  const autoQueued = useRef(new Set<string>())
  useEffect(() => () => running.current?.abort(), [])

  const pendingNotebook = notebooks.find((notebook) => isPendingNotebook(notebook.id))
  const pendingSections = useMemo(() => new Set(pendingNotebook?.sections.map((section) => section.id) ?? []), [pendingNotebook])
  const inPending = useMemo(() => pages.filter((page) => page.kind !== 'task' && pendingSections.has(page.sectionId) && !page.parentPageId), [pages, pendingSections])
  // Filed notes can linger in a stale snapshot for a moment; hide them meanwhile.
  const [filed, setFiled] = useState<ReadonlySet<string>>(() => new Set())
  const pendingPages = useMemo(() => filed.size ? inPending.filter((page) => !filed.has(page.id)) : inPending, [filed, inPending])
  useEffect(() => {
    if (!filed.size) return
    const live = new Set(inPending.map((page) => page.id))
    if ([...filed].some((id) => !live.has(id))) setFiled((current) => new Set([...current].filter((id) => live.has(id))))
  }, [filed, inPending])
  // The sidebar needs the pending count on every launch. Build the paths
  // only when a picker, a suggestion or an actual filing needs them.
  const getLocations = useMemo(() => {
    let cached: InboxLocation[] | undefined
    return () => cached ??= filingLocations(pages, notebooks)
  }, [notebooks, pages])
  const locationLabel = useCallback((key: string) => getLocations().find((location) => location.key === key)?.label, [getLocations])

  const updateRecords = useCallback((change: (current: Record<string, PendingRecord>) => Record<string, PendingRecord>) => {
    setRecords((current) => {
      const next = change(current)
      savePendingRecords(next)
      recordsRef.current = next
      return next
    })
  }, [])

  const setSettings = useCallback((next: FilingSettings) => {
    saveFilingSettings(next)
    setSettingsState(next)
  }, [])

  useEffect(() => {
    if (!configured || settings.mode === 'off' || !pendingPages.length) return
    const timer = window.setInterval(() => setNow(Date.now()), TICK_MS)
    return () => window.clearInterval(timer)
  }, [configured, pendingPages.length, settings.mode])

  // Forget notes that left 待处理 some other way (moved by hand, deleted, synced).
  useEffect(() => {
    if (!pendingNotebook) return
    const live = new Set(pendingPages.map((page) => page.id))
    const gone = Object.keys(recordsRef.current).filter((id) => !live.has(id) && !filingRef.current.has(id))
    if (gone.length) updateRecords((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !gone.includes(id))))
  }, [pendingNotebook, pendingPages, updateRecords])

  const summaryNote = (page: PageSummary): PendingNote => ({ id: page.id, title: page.title, markdown: page.preview })

  // ------------------------------------------------------------ filing

  type FilingBatchCache = {
    notebookIds: Map<string, string>
    folderIds: Map<string, { sectionId: string; pageId: string }>
    nextSortOrder: Map<string, number>
  }
  const createBatchCache = (): FilingBatchCache => ({
    notebookIds: new Map(),
    folderIds: new Map(),
    nextSortOrder: new Map(),
  })

  const sortAfterChildren = (parentPageId: string, cache: FilingBatchCache) => {
    const existingNext = cache.nextSortOrder.get(parentPageId)
    const next = existingNext ?? (Math.max(0, ...pages.filter((page) => page.parentPageId === parentPageId).map((page) => page.sortOrder ?? 0)) + 1000)
    cache.nextSortOrder.set(parentPageId, next + 1000)
    return next
  }

  const placeInto = async (pageId: string, target: FilingTarget, cache: FilingBatchCache): Promise<string> => {
    const run = latestOps.current
    if (target.kind === 'newNotebook') {
      const key = notebookNameKey(target.name)
      const existing = cache.notebookIds.get(key)
        ?? notebooks.find((notebook) => !notebook.locked && !isPendingNotebook(notebook.id) && notebookNameKey(notebook.name) === key)?.id
      const notebookId = existing ?? await run.createNotebook(target.name, target.emoji)
      cache.notebookIds.set(key, notebookId)
      await run.movePageToNotebookTop(pageId, notebookId)
      return `${target.emoji} ${target.name}`
    }
    const location = getLocations().find((item) => item.key === target.locationKey)
    if (!location) throw new Error('建议的位置已经不存在了，请重新选择')
    if (target.newFolder) {
      const folder = target.newFolder.trim()
      const folderCacheKey = `${location.key}\0${folder.toLocaleLowerCase()}`
      const cachedParent = cache.folderIds.get(folderCacheKey)
      const existing = cachedParent ? undefined : pages.find((page) => page.kind !== 'task' && page.title.trim() === folder && (location.parentPageId
        ? page.parentPageId === location.parentPageId
        : page.notebookRoot && notebooks.find((notebook) => notebook.id === location.notebookId)?.sections.some((section) => section.id === page.sectionId)))
      let parent: { sectionId: string; pageId: string }
      if (cachedParent) parent = cachedParent
      else if (existing) parent = { sectionId: existing.sectionId, pageId: existing.id }
      else if (location.notebookId && !location.parentPageId) parent = await run.createSection(location.notebookId, folder)
      else parent = { sectionId: location.sectionId, pageId: await run.createPage(location.sectionId, 'document', location.parentPageId, folder) }
      cache.folderIds.set(folderCacheKey, parent)
      await run.movePageInTree(pageId, parent.sectionId, parent.pageId, sortAfterChildren(parent.pageId, cache))
      return `${location.label} / ${folder}`
    }
    if (location.notebookId && !location.parentPageId) await run.movePageToNotebookTop(pageId, location.notebookId)
    else await run.movePageInTree(pageId, location.sectionId, location.parentPageId, sortAfterChildren(location.parentPageId!, cache))
    return location.label
  }

  /** Title and tags first (while the note is still where it was), then the move. */
  const fileOne = async (pageId: string, target: FilingTarget, cache: FilingBatchCache, automatic: boolean) => {
    if (filingRef.current.has(pageId)) return
    const page = pages.find((item) => item.id === pageId)
    if (!page) return
    filingRef.current.add(pageId)
    setFiling(new Set(filingRef.current))
    try {
      const suggestion = recordsRef.current[pageId]?.suggestion
      const run = latestOps.current
      if (suggestion?.title && isUntitled(page.title)) await run.updatePage(pageId, { title: suggestion.title })
      if (settings.addTags && suggestion?.tags.length) {
        const merged = [...new Set([...page.tags, ...suggestion.tags])]
        if (merged.length !== page.tags.length) await run.setPageTagNames(pageId, merged)
      }
      const label = await placeInto(pageId, target, cache)
      const title = suggestion?.title && isUntitled(page.title) ? suggestion.title : page.title || '无标题'
      setFiled((current) => new Set([...current, pageId]))
      updateRecords((current) => { const next = { ...current }; delete next[pageId]; return next })
      forgetLocalPending([pageId])
      setLog(appendFilingLog({ pageId, title, label, at: Date.now() }))
      showToast(`${automatic ? '已自动归入' : '已放到'}《${label}》`, {
        durationMs: 8_000,
        action: { label: '撤销', run: () => { void undoRef.current(pageId) } },
      })
    } finally {
      filingRef.current.delete(pageId)
      setFiling(new Set(filingRef.current))
    }
  }

  const file = async (pageId: string, target: FilingTarget) => {
    try {
      await fileOne(pageId, target, createBatchCache(), false)
    } catch (error) {
      showToast(error instanceof Error ? error.message : '无法移动笔记', { kind: 'error' })
    }
  }

  const fileIntoNewNotebook = async (pageIds: string[], name: string, emoji: string) => {
    const cache = createBatchCache()
    for (const pageId of pageIds) {
      try {
        await fileOne(pageId, { kind: 'newNotebook', name, emoji }, cache, false)
      } catch (error) {
        showToast(error instanceof Error ? error.message : '无法移动笔记', { kind: 'error' })
        return
      }
    }
  }

  const fileAllSuggested = async () => {
    const cache = createBatchCache()
    let done = 0
    for (const page of pendingPages) {
      const record = recordsRef.current[page.id]
      if (!record?.suggestion || record.dismissed) continue
      const suggestion = record.suggestion
      try {
        await fileOne(page.id, suggestion.kind === 'location' ? { kind: 'location', locationKey: suggestion.locationKey, newFolder: suggestion.newFolder } : { kind: 'newNotebook', name: suggestion.name, emoji: suggestion.emoji }, cache, false)
        done += 1
      } catch (error) {
        showToast(error instanceof Error ? error.message : '无法移动笔记', { kind: 'error' })
      }
    }
    if (done > 1) showToast(`已按建议放好 ${done} 篇笔记`)
  }

  const undo = async (pageId: string) => {
    try {
      await latestOps.current.movePageToNotebookTop(pageId, PENDING_NOTEBOOK_ID)
      setFiled((current) => { const next = new Set(current); next.delete(pageId); return next })
      setLog(removeFromFilingLog(pageId))
      updateRecords((current) => ({ ...current, [pageId]: { ...(current[pageId] ?? { basis: '', failures: 0 }), manual: true } }))
      showToast('已移回待处理')
    } catch (error) {
      showToast(error instanceof Error ? error.message : '无法撤销', { kind: 'error' })
    }
  }
  const undoRef = useRef(undo)
  undoRef.current = undo

  const dismiss = (pageId: string) => updateRecords((current) => {
    const page = pages.find((item) => item.id === pageId)
    const previous = current[pageId]
    return { ...current, [pageId]: { ...(previous ?? { failures: 0 }), basis: page ? filingBasis(summaryNote(page)) : previous?.basis ?? '', dismissed: true } }
  })

  const judgeNow = (pageIds?: string[]) => {
    const wanted = new Set(pageIds ?? pendingPages.map((page) => page.id))
    const ids = pendingPages.filter((page) => wanted.has(page.id) && readyForFiling(summaryNote(page))).map((page) => page.id)
    if (!ids.length) {
      showToast('先写点内容，AI 才能判断该放哪里')
      return
    }
    updateRecords((current) => {
      const next = { ...current }
      for (const id of ids) if (next[id]) next[id] = { ...next[id]!, dismissed: false, failures: 0, retryAt: undefined, error: undefined }
      return next
    })
    setForced((current) => new Set([...current, ...ids]))
  }

  // ------------------------------------------------------------ judging

  const judge = useCallback(async (targets: PageSummary[]) => {
    const controller = new AbortController()
    running.current = controller
    const ids = targets.map((page) => page.id)
    setJudging(new Set(ids))
    setForced((current) => { const next = new Set(current); for (const id of ids) next.delete(id); return next })
    const bases = new Map(targets.map((page) => [page.id, filingBasis(summaryNote(page))]))
    const fail = (message: string, which: string[]) => updateRecords((current) => {
      const next = { ...current }
      const at = Date.now()
      for (const id of which) {
        const failures = (current[id]?.failures ?? 0) + 1
        const delay = RETRY_DELAYS_MS[failures - 1]
        next[id] = { ...current[id], basis: bases.get(id) ?? '', failures, retryAt: delay === undefined ? undefined : at + delay, error: message, suggestion: current[id]?.suggestion }
      }
      return next
    })
    try {
      const notes: PendingNote[] = []
      for (const page of targets) {
        if (controller.signal.aborted) return
        notes.push({ id: page.id, title: page.title, markdown: (await latestOps.current.loadMarkdown(page.id)) ?? page.preview })
      }
      if (controller.signal.aborted) return
      const shown = locationsForModel(getLocations(), pages)
      const answer = await completeAI(filingMessages(notes, shown, tags), controller.signal)
      const parsed = parseFilingSuggestions(answer, notes, shown)
      updateRecords((current) => {
        const next = { ...current }
        for (const [id, suggestion] of parsed) next[id] = { basis: bases.get(id) ?? '', suggestion, failures: 0, manual: current[id]?.manual }
        return next
      })
      const missing = ids.filter((id) => !parsed.has(id))
      if (missing.length) fail('AI 没有给出这篇的位置', missing)
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof Error && error.message === AI_NOT_CONFIGURED) return
      fail(failureMessage(error), ids)
    } finally {
      if (running.current === controller) running.current = undefined
      setJudging(new Set())
    }
  }, [getLocations, pages, tags, updateRecords])

  // Pick settled notes that need a (new) judgement, a few at a time.
  useEffect(() => {
    if (!configured || settings.mode === 'off' || running.current || !pendingPages.length) return
    const due = pendingPages.filter((page) => {
      const record = records[page.id]
      if (forced.has(page.id)) return true
      const updatedMs = Date.parse(page.updatedAt ?? '')
      const idle = !Number.isFinite(updatedMs) || now - updatedMs >= IDLE_BEFORE_FILING_MS
      const settled = page.id !== activePageId || idle
      return needsJudgement(summaryNote(page), record, settled, now)
    }).slice(0, MAX_NOTES_PER_REQUEST)
    if (due.length) void judge(due)
  }, [activePageId, configured, forced, judge, now, pendingPages, records, settings.mode])

  // Sure suggestions for notes created here move once the user is not on them.
  // fileOne reads the latest render, so the pass runs through a ref.
  const autoFile = () => {
    if (settings.mode !== 'auto') return
    const local = readLocalPendingIds()
    const ready = pendingPages.filter((page) => {
      const record = records[page.id]
      return record?.suggestion && !record.dismissed && !record.manual && page.id !== activePageId
        && local.has(page.id) && !filingRef.current.has(page.id) && !autoQueued.current.has(page.id) && shouldAutoFile(record.suggestion, settings)
    })
    if (!ready.length) return
    for (const page of ready) autoQueued.current.add(page.id)
    void (async () => {
      const cache = createBatchCache()
      for (const page of ready) {
        if (activePageIdRef.current === page.id) {
          autoQueued.current.delete(page.id)
          continue
        }
        const record = recordsRef.current[page.id]
        const suggestion = record?.dismissed || record?.manual ? undefined : record?.suggestion
        try {
          if (suggestion?.kind === 'location') await fileOne(page.id, { kind: 'location', locationKey: suggestion.locationKey }, cache, true)
        } catch (error) {
          updateRecords((current) => {
            const existing = current[page.id]
            if (!existing) return current
            return { ...current, [page.id]: { ...existing, manual: true, error: error instanceof Error ? error.message : '无法自动移动' } }
          })
        } finally {
          autoQueued.current.delete(page.id)
        }
      }
    })()
  }
  const autoFileRef = useRef(autoFile)
  autoFileRef.current = autoFile
  useEffect(() => { autoFileRef.current() }, [activePageId, pendingPages, records, settings])

  const peersByKey = useMemo(() => {
    const groups = new Map<string, string[]>()
    for (const page of pendingPages) {
      const suggestion: PendingSuggestion | undefined = records[page.id]?.dismissed ? undefined : records[page.id]?.suggestion
      if (suggestion?.kind !== 'newNotebook') continue
      const key = notebookNameKey(suggestion.name)
      if (!key) continue
      groups.set(key, [...(groups.get(key) ?? []), page.id])
    }
    return groups
  }, [pendingPages, records])
  const sameNotebookPeers = useCallback((pageId: string) => {
    const suggestion = records[pageId]?.suggestion
    return suggestion?.kind === 'newNotebook' ? peersByKey.get(notebookNameKey(suggestion.name)) ?? [pageId] : [pageId]
  }, [peersByKey, records])

  const attentionCount = pendingPages.filter((page) => records[page.id]?.suggestion && !records[page.id]?.dismissed).length

  return {
    pendingPages,
    records,
    judging,
    filing,
    get locations() { return getLocations() },
    locationLabel,
    configured,
    settings,
    setSettings,
    log,
    attentionCount,
    sameNotebookPeers,
    file,
    fileIntoNewNotebook,
    fileAllSuggested,
    dismiss,
    judgeNow,
    undo,
    rememberCreated: rememberLocalPending,
  }
}
