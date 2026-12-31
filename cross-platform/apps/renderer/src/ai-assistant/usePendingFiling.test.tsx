import { act, renderHook, waitFor } from '@testing-library/react'
import { vi } from 'vitest'
import type { NotebookSummary, PageSummary } from '../model'
import { PENDING_NOTEBOOK_ID } from '../workspaceNavigation'
import { rememberLocalPending } from '../ai/pendingFiling'
import { usePendingFiling, type PendingFilingOps } from './usePendingFiling'

const completeAI = vi.fn<(messages: unknown, signal: AbortSignal) => Promise<string>>()
vi.mock('../ai/completion', () => ({
  AI_NOT_CONFIGURED: 'AI_NOT_CONFIGURED',
  aiConfigured: () => true,
  completeAI: (messages: unknown, signal: AbortSignal) => completeAI(messages, signal),
}))

const section = (id: string) => ({ id, name: id, color: '#000', pageCount: 0 })
const notebooks: NotebookSummary[] = [
  { id: 'work', name: '工作', emoji: '💼', sections: [section('s-work')] },
  { id: PENDING_NOTEBOOK_ID, name: '待处理', emoji: '📥', sections: [section('s-a'), section('s-b'), section('s-c')] },
]
const long = new Date(Date.now() - 10 * 60_000).toISOString()
const page = (id: string, sectionId: string, title: string, preview = ''): PageSummary => ({ id, sectionId, title, preview, updatedLabel: '', tags: [], kind: 'document', notebookRoot: true, updatedAt: long })
const pages = [
  page('alpha', 's-work', '项目 Alpha'),
  page('sure', 's-a', 'Alpha 周会', '接口评审结论'),
  page('unsure', 's-b', '买菜清单', '西红柿 鸡蛋'),
  page('synced', 's-c', 'Alpha 复盘', '手机上写的'),
]

function makeOps(): PendingFilingOps {
  return {
    loadMarkdown: vi.fn(async () => undefined),
    createNotebook: vi.fn(async () => 'new-notebook'),
    createSection: vi.fn(async () => ({ sectionId: 's-new', pageId: 'p-new' })),
    createPage: vi.fn(async () => 'p-child'),
    updatePage: vi.fn(async () => undefined),
    setPageTagNames: vi.fn(async () => undefined),
    movePageInTree: vi.fn(async () => undefined),
    movePageToNotebookTop: vi.fn(async () => 's-x'),
    openPage: vi.fn(),
  }
}

beforeEach(() => {
  localStorage.clear()
  completeAI.mockReset()
})

test('startup counts do not build all filing paths and the picker reuses them until the workspace changes', () => {
  const title = vi.fn(() => '项目 Alpha')
  const initialPages = [{ ...page('alpha', 's-work', ''), get title() { return title() } }]
  const ops = makeOps()
  const { result, rerender } = renderHook((items: PageSummary[]) => usePendingFiling({ pages: items, notebooks, tags: [], ops }), { initialProps: initialPages })
  expect(result.current.pendingPages).toHaveLength(0)
  expect(title).not.toHaveBeenCalled()
  expect(result.current.locationLabel('page:alpha')).toBe('工作 / 项目 Alpha')
  expect(title).toHaveBeenCalledTimes(1)
  expect(result.current.locations).toHaveLength(2)
  expect(title).toHaveBeenCalledTimes(1)
  rerender([page('alpha', 's-work', '改名后')])
  expect(result.current.locationLabel('page:alpha')).toBe('工作 / 改名后')
})

test('moves sure notes created here, keeps suggestions for the rest', async () => {
  rememberLocalPending('sure')
  rememberLocalPending('unsure')
  // Locations shown to the model: [1] 工作（顶层） [2] 工作 / 项目 Alpha
  completeAI.mockResolvedValue(JSON.stringify({ items: [
    { item: 1, location: 1, confidence: 0.92, reason: 'Alpha 项目' },
    { item: 2, location: 1, confidence: 0.4 },
    { item: 3, location: 1, confidence: 0.95 },
  ] }))
  const ops = makeOps()
  const { result } = renderHook(() => usePendingFiling({ pages, notebooks, tags: [], ops }))

  await waitFor(() => expect(ops.movePageToNotebookTop).toHaveBeenCalledWith('sure', 'work'))
  expect(completeAI).toHaveBeenCalledTimes(1)
  // Low confidence: a suggestion. Synced from another device: never moved by itself.
  expect(result.current.records.unsure?.suggestion).toMatchObject({ kind: 'location', locationKey: 'notebook:work', confidence: 0.4 })
  expect(result.current.records.synced?.suggestion?.confidence).toBe(0.95)
  expect(ops.movePageToNotebookTop).toHaveBeenCalledTimes(1)
  expect(result.current.attentionCount).toBe(2)
  expect(result.current.log[0]).toMatchObject({ pageId: 'sure', label: '工作（顶层）' })

  // Undo puts it back and only suggests from then on.
  await act(() => result.current.undo('sure'))
  expect(ops.movePageToNotebookTop).toHaveBeenLastCalledWith('sure', PENDING_NOTEBOOK_ID)
  expect(result.current.records.sure?.manual).toBe(true)
  expect(result.current.log).toHaveLength(0)
})

test('never moves the note being edited, and files new notebooks together', async () => {
  rememberLocalPending('sure')
  completeAI.mockResolvedValue(JSON.stringify({ items: [
    { item: 1, location: 1, confidence: 0.99 },
    { item: 2, location: null, newNotebook: { name: '生活', emoji: '🏠' } },
    { item: 3, location: null, newNotebook: { name: '生活笔记', emoji: '🏠' } },
  ] }))
  const ops = makeOps()
  const { result } = renderHook(() => usePendingFiling({ pages, notebooks, tags: [], activePageId: 'sure', ops }))
  // The open note was edited long ago, so it is judged, but stays put while open.
  await waitFor(() => expect(result.current.records.unsure?.suggestion?.kind).toBe('newNotebook'))
  expect(ops.movePageToNotebookTop).not.toHaveBeenCalled()
  expect(result.current.sameNotebookPeers('unsure')).toEqual(['unsure', 'synced'])

  await act(() => result.current.fileIntoNewNotebook(['unsure', 'synced'], '生活', '🏠'))
  expect(ops.createNotebook).toHaveBeenCalledTimes(1)
  expect(ops.movePageToNotebookTop).toHaveBeenCalledWith('unsure', 'new-notebook')
  expect(ops.movePageToNotebookTop).toHaveBeenCalledWith('synced', 'new-notebook')
})
