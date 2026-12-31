import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { vi } from 'vitest'
import type { SearchHit } from '@notebook/storage-renderer'
import { DocumentEditor } from '../editor/DocumentEditor'
import { markdownToDocument } from '../editor/extensions'
import { FullTextSearch, findInDocument } from './FullTextSearch'

vi.mock('../collaboration/useCollaborativeDocument', () => ({
  useCollaborativeDocument: () => ({ document: {}, status: 'offline', readOnly: false }),
}))

const hit = (id: string, title: string, snippet: string, terms: string[]): SearchHit => ({
  page: { id, workspaceId: 'w', sectionId: 'notes', kind: 'document', title, preview: '', favorite: false, createdAt: '', updatedAt: '', syncStatus: 'synced' },
  snippet,
  terms,
})

test('searches as you type, highlights hits and opens the chosen note', async () => {
  const search = vi.fn(async (query: string) => query === '同步冲突'
    ? [hit('a', '周会纪要', '…讨论了同步冲突的处理方式…', ['同步冲突']), hit('b', '同步冲突说明', '冲突副本的由来', ['同步冲突'])]
    : [])
  const onOpen = vi.fn()
  render(<FullTextSearch search={search} notebookName={() => '工作'} onOpen={onOpen} onClose={vi.fn()} />)
  const input = screen.getByRole('textbox', { name: '全文搜索' })
  expect(input).toHaveFocus()
  fireEvent.change(input, { target: { value: '同步冲突' } })
  const options = await screen.findAllByRole('option')
  expect(options).toHaveLength(2)
  expect(options[0]!.querySelector('mark')?.textContent).toBe('同步冲突')
  expect(options[1]!.querySelectorAll('mark')).toHaveLength(1)
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(options[1]).toHaveAttribute('aria-selected', 'true')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ page: expect.objectContaining({ id: 'b' }) }))
  fireEvent.change(input, { target: { value: '不存在' } })
  expect(await screen.findByText('没有找到包含“不存在”的笔记。')).toBeInTheDocument()
})

test('the opened note highlights the hit and selects the first occurrence', async () => {
  findInDocument({ pageId: 'notes-page', terms: ['同步冲突'] })
  render(<DocumentEditor workspaceId="w" pageId="notes-page" pageTitle="周会" content={markdownToDocument('开头。\n\n讨论了同步冲突，以及第二次同步冲突。')} />)
  const body = await screen.findByLabelText('页面正文')
  await waitFor(() => expect(body.querySelectorAll('.search-hit-highlight')).toHaveLength(2))
  const editor = (body as HTMLElement & { editor: import('@tiptap/core').Editor }).editor
  const { from, to } = editor.state.selection
  expect(editor.state.doc.textBetween(from, to)).toBe('同步冲突')
  // The next edit clears the highlight.
  act(() => { editor.chain().focus('end').insertContent('。').run() })
  expect(body.querySelectorAll('.search-hit-highlight')).toHaveLength(0)
})

test('changing, clearing and dismissing the query stop pending work and ignore late replies', async () => {
  const requests: { query: string; signal?: AbortSignal; finish: (hits: SearchHit[]) => void }[] = []
  const search = (query: string, signal?: AbortSignal) => new Promise<SearchHit[]>((finish) => requests.push({ query, signal, finish }))
  const onOpen = vi.fn()
  const view = render(<FullTextSearch initialQuery="旧词" search={search} notebookName={() => ''} onOpen={onOpen} onClose={vi.fn()} />)
  const input = screen.getByRole('textbox', { name: '全文搜索' })
  const change = (value: string) => fireEvent.change(input, { target: { value } })
  await waitFor(() => expect(requests).toHaveLength(1))
  change('新词')
  expect(requests[0]?.signal?.aborted).toBe(true)
  await waitFor(() => expect(requests).toHaveLength(2))
  await act(async () => requests[1]!.finish([hit('new', '新词', '', ['新词'])]))
  await act(async () => requests[0]!.finish([hit('old', '旧词', '', ['旧词'])]))
  expect(screen.getByRole('option')).toHaveTextContent('新词')
  change('继续输入')
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onOpen).not.toHaveBeenCalled()
  expect(screen.queryByRole('option')).toBeNull()
  await waitFor(() => expect(requests).toHaveLength(3))
  change('  ')
  expect(requests[2]?.signal?.aborted).toBe(true)
  expect(screen.queryByText('正在搜索…')).toBeNull()
  change('关闭时')
  await waitFor(() => expect(requests).toHaveLength(4))
  view.unmount()
  expect(requests[3]?.signal?.aborted).toBe(true)
})

test('Chinese composition does not submit a partial spelling or open the prior result', async () => {
  vi.useFakeTimers()
  try {
    const search = vi.fn(async (word: string) => [hit('target', word, '', [word])])
    const onOpen = vi.fn()
    render(<FullTextSearch initialQuery="之前" search={search} notebookName={() => ''} onOpen={onOpen} onClose={vi.fn()} />)
    const input = screen.getByRole('textbox', { name: '全文搜索' })
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(screen.getByRole('option')).toHaveTextContent('之前')
    fireEvent.compositionStart(input)
    fireEvent.change(input, { target: { value: 'sousuo' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(onOpen).not.toHaveBeenCalled()
    expect(search).toHaveBeenCalledTimes(1)
    fireEvent.compositionEnd(input, { target: { value: '搜索' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(search.mock.calls.map(([word]) => word)).toEqual(['之前', '搜索'])
    expect(screen.getByRole('option')).toHaveTextContent('搜索')
  } finally {
    vi.useRealTimers()
  }
})

test('the search field stays usable until startup supplies the privacy scope, then runs only the latest query', async () => {
  const props = { onClose: vi.fn(), onOpen: vi.fn(), notebookName: () => '' }
  const search = vi.fn(async () => [hit('public', '公开报告', '', ['报告'])])
  const view = render(<FullTextSearch {...props} search={undefined} />)
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: '内容' } })
  fireEvent.change(input, { target: { value: '报告' } })
  expect(screen.getByText('正在搜索…')).toBeInTheDocument()
  expect(screen.queryByText(/没有找到/)).toBeNull()
  view.rerender(<FullTextSearch {...props} search={search} />)
  expect(await screen.findByRole('option')).toHaveTextContent('公开报告')
  expect(search).toHaveBeenCalledExactlyOnceWith('报告', expect.any(AbortSignal), 41, 0)
})

test('a changed privacy scope hides previous hits immediately and a failed lookup is distinct from no matches', async () => {
  const props = { initialQuery: '报告', onClose: vi.fn(), onOpen: vi.fn(), notebookName: () => '' }
  const view = render(<FullTextSearch {...props} search={async () => [hit('private', '内部报告', '', [])]} />)
  await screen.findByRole('option')
  view.rerender(<FullTextSearch {...props} search={async () => { throw new Error('database closed') }} />)
  expect(screen.queryByRole('option')).toBeNull()
  expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法搜索')
  expect(screen.queryByText(/没有找到/)).toBeNull()
})

const reports = Array.from({ length: 159 }, (_, i) => hit(String(i), '周报摘录第' + i + '篇', '', ['周报摘录']))
const searchReports = async (_text: string, _signal?: AbortSignal, limit = 40, offset = 0) => reports.slice(offset, offset + limit)

test('loads every page of results, follows arrow keys and opens the selection past the first 40', async () => {
  const onOpen = vi.fn()
  const search = vi.fn(searchReports)
  render(<FullTextSearch initialQuery="周报摘录" search={search} notebookName={() => ''} onOpen={onOpen} onClose={vi.fn()} />)
  const input = screen.getByRole('textbox')
  const options = await screen.findAllByRole('option')
  expect(options).toHaveLength(40)
  expect(screen.getByText(/已显示 40 篇笔记/)).toBeInTheDocument()
  const scroll = vi.fn()
  options[18]!.scrollIntoView = scroll
  for (let i = 0; i < 18; i++) fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
  expect(options[18]).toHaveAttribute('aria-selected', 'true')
  for (let i = 18; i < 40; i++) fireEvent.keyDown(input, { key: 'ArrowDown' })
  await waitFor(() => expect(input).toHaveAttribute('aria-activedescendant', 'full-text-hit-40'))
  const more = () => screen.getByRole('button', { name: '加载更多' })
  fireEvent.click(more())
  await screen.findByText(/已显示 120 篇笔记/)
  fireEvent.click(more())
  await screen.findByText(/159 篇笔记/)
  expect(screen.queryByRole('button', { name: '加载更多' })).toBeNull()
  expect(new Set(screen.getAllByRole('option').map(el => el.id)).size).toBe(159)
  expect(search.mock.calls.map(call => call.slice(2))).toEqual([[41, 0], [41, 40], [41, 80], [41, 120]])
  expect(input).toHaveFocus()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(onOpen).toHaveBeenCalledWith(reports[120])
})

test('exactly 40 hits have no load-more control and navigation wraps at the end', async () => {
  render(<FullTextSearch initialQuery="周报" search={async () => reports.slice(0, 40)} notebookName={() => ''} onOpen={vi.fn()} onClose={vi.fn()} />)
  const input = screen.getByRole('textbox')
  await screen.findByText(/40 篇笔记/)
  expect(screen.queryByText('加载更多')).toBeNull()
  fireEvent.keyDown(input, { key: 'ArrowUp' })
  expect(input).toHaveAttribute('aria-activedescendant', 'full-text-hit-39')
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  expect(input).toHaveAttribute('aria-activedescendant', 'full-text-hit-0')
})

test('a failed later page is retryable and a late reply cannot reintroduce private results', async () => {
  const props = { initialQuery: '周报', onClose: vi.fn(), onOpen: vi.fn(), notebookName: () => '' }
  let resolve!: (hits: SearchHit[]) => void
  const search = vi.fn(searchReports)
    .mockResolvedValueOnce(reports.slice(0, 41))
    .mockRejectedValueOnce(new Error('closed'))
    .mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const view = render(<FullTextSearch {...props} search={search} />)
  fireEvent.click(await screen.findByRole('button', { name: '加载更多' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('加载失败')
  expect(screen.getAllByRole('option')).toHaveLength(40)
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await waitFor(() => expect(search).toHaveBeenCalledTimes(3))
  view.rerender(<FullTextSearch {...props} search={async () => [hit('public', '公开结果', '', [])]} />)
  expect(search.mock.calls[2]?.[1]?.aborted).toBe(true)
  expect(screen.queryByRole('option')).toBeNull()
  await act(async () => resolve(reports.slice(40)))
  expect(await screen.findByRole('option')).toHaveTextContent('公开结果')
})
