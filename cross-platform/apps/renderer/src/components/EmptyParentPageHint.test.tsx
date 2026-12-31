import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import type { PageSummary } from '../model'
import { notePreview } from '../shell/NoteList'
import { EmptyParentPage } from './EmptyParentPageHint'

const page = (id: string, title: string, preview = ''): PageSummary => ({ id, sectionId: 's', title, preview, updatedLabel: '', tags: [], parentPageId: 'parent' })

test('an empty parent lists its sub-notes and offers to write a body', () => {
  const onOpen = vi.fn()
  const onCompose = vi.fn()
  render(<EmptyParentPage title="uboot" pages={[page('a', '编译', '先装交叉编译器'), page('b', '烧录'), page('c', '调试')]} childCounts={new Map([['c', 2]])} onOpen={onOpen} onCompose={onCompose} />)
  const overview = screen.getByRole('note', { name: '目录页提示' })
  expect(within(overview).getByRole('heading', { name: 'uboot' })).toBeInTheDocument()
  expect(within(overview).getByText(/3 个子笔记/)).toBeInTheDocument()
  // A child with a body shows its start, a blank leaf says so, a child folder says how many it holds.
  expect(within(overview).getByText('先装交叉编译器')).toBeInTheDocument()
  expect(within(overview).getByText('没有更多内容')).toBeInTheDocument()
  expect(within(overview).getByText('2 个子笔记')).toBeInTheDocument()
  fireEvent.click(within(overview).getByRole('button', { name: /烧录/ }))
  expect(onOpen).toHaveBeenCalledWith('b')
  fireEvent.click(within(overview).getByRole('button', { name: '添加正文…' }))
  expect(onCompose).toHaveBeenCalledTimes(1)
})

test('a list row shows the body, or how many sub-notes a body-less note holds', () => {
  expect(notePreview('  开头一行 ', 3)).toBe('开头一行')
  expect(notePreview('', 3)).toBe('3 个子笔记')
  expect(notePreview('  ', 0)).toBe('没有更多内容')
})

test('a large directory renders progressively, with a button when observation is unavailable', () => {
  const pages = Array.from({ length: 80 }, (_, i) => page(String(i), `子笔记 ${i}`))
  const onOpen = vi.fn()
  render(<EmptyParentPage title="目录" pages={pages} childCounts={new Map()} onOpen={onOpen} onCompose={vi.fn()} />)
  expect(screen.getByText(/80 个子笔记/)).toBeInTheDocument()
  expect(screen.getAllByRole('listitem').length).toBeLessThan(pages.length)
  expect(screen.queryByText('子笔记 79')).toBeNull()
  fireEvent.click(screen.getByText('显示更多子笔记'))
  fireEvent.click(screen.getByText('子笔记 79'))
  expect(onOpen).toHaveBeenCalledWith('79')
  expect(screen.queryByText('显示更多子笔记')).toBeNull()
})

test('scrolling near the last child loads the next batch and releases the observer', () => {
  const pages = Array.from({ length: 80 }, (_, i) => page(String(i), `子笔记 ${i}`))
  let notify!: (entries: Partial<IntersectionObserverEntry>[]) => void
  const disconnect = vi.fn()
  const observe = vi.fn()
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: typeof notify) { notify = callback }
    disconnect = disconnect
    observe = observe
  })
  try {
    render(<EmptyParentPage title="目录" pages={pages} childCounts={new Map()} onOpen={vi.fn()} onCompose={vi.fn()} />)
    expect(observe).toHaveBeenCalledWith(screen.getByText('显示更多子笔记'))
    act(() => notify([{ isIntersecting: false }]))
    expect(screen.queryByText('子笔记 79')).toBeNull()
    act(() => notify([{ isIntersecting: true }]))
    expect(screen.getByText('子笔记 79')).toBeInTheDocument()
    expect(disconnect).toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})
