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
  expect(search).toHaveBeenCalledExactlyOnceWith('报告', expect.any(AbortSignal))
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
