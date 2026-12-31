import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { FluentProvider, webLightTheme } from '@fluentui/react-components'
import { vi } from 'vitest'
import { CommandPalette, type PaletteItem } from './CommandPalette'

test('merges full-text page matches into Cmd+P results', async () => {
  const run = vi.fn()
  const items: PaletteItem[] = [
    {
      id: 'page:deep-note',
      group: 'page',
      title: '普通标题',
      subtitle: '页面 · 工作',
      keywords: '摘要没有目标词',
      run,
    },
  ]
  const searchPageIds = vi.fn(async (query: string) => query === '正文深处的唯一短语' ? ['deep-note'] : [])

  render(
    <FluentProvider theme={webLightTheme}>
      <CommandPalette open items={items} searchPageIds={searchPageIds} onClose={() => undefined} />
    </FluentProvider>,
  )

  const palette = screen.getByRole('dialog', { name: '命令面板' })
  const search = within(palette).getByRole('textbox', { name: '搜索命令、页面和设置' })
  fireEvent.change(search, { target: { value: '正文深处的唯一短语' } })

  await waitFor(() => expect(searchPageIds).toHaveBeenCalledWith('正文深处的唯一短语', expect.any(AbortSignal)))
  expect(await within(palette).findByRole('button', { name: /普通标题/ })).toBeInTheDocument()
  fireEvent.click(within(palette).getByRole('button', { name: /普通标题/ }))
  expect(run).toHaveBeenCalledOnce()
})

test('indexes a repeated page ID once and runs the latest action', () => {
  const first = vi.fn()
  const latest = vi.fn()
  render(
    <FluentProvider theme={webLightTheme}>
      <CommandPalette open items={[
        { id: 'page:vision', group: 'page', title: '旧标题', run: first },
        { id: 'page:vision', group: 'page', title: '更新的标题', run: latest },
      ]} onClose={() => undefined} />
    </FluentProvider>,
  )
  expect(screen.getAllByRole('option')).toHaveLength(1)
  expect(screen.queryByText('旧标题')).not.toBeInTheDocument()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '更新的标题' } })
  fireEvent.click(screen.getByRole('button', { name: /更新的标题/ }))
  expect(latest).toHaveBeenCalledOnce()
  expect(first).not.toHaveBeenCalled()
})

test('does not start a full-body search for the first character', async () => {
  const searchPageIds = vi.fn().mockResolvedValue([])
  render(
    <FluentProvider theme={webLightTheme}>
      <CommandPalette
        open
        items={[{ id: 'page:uboot', group: 'page', title: 'Uboot', subtitle: '页面 · 工作', run: vi.fn() }]}
        searchPageIds={searchPageIds}
        onClose={() => undefined}
      />
    </FluentProvider>,
  )
  fireEvent.change(screen.getByRole('textbox', { name: '搜索命令、页面和设置' }), { target: { value: 'u' } })
  expect(screen.getByRole('button', { name: /Uboot/ })).toBeInTheDocument()
  await new Promise((resolve) => window.setTimeout(resolve, 220))
  expect(searchPageIds).not.toHaveBeenCalled()
})

test('requires an explicit second confirmation before running a dangerous command', async () => {
  const run = vi.fn()
  render(
    <FluentProvider theme={webLightTheme}>
      <CommandPalette
        open
        items={[{
          id: 'delete:current-page',
          group: 'command',
          title: '删除当前页面',
          dangerous: true,
          confirmDescription: '页面及其子页面将移动到回收站。',
          confirmLabel: '确认删除',
          run,
        }]}
        onClose={() => undefined}
      />
    </FluentProvider>,
  )

  fireEvent.click(screen.getByRole('button', { name: '删除当前页面需确认' }))
  expect(run).not.toHaveBeenCalled()
  const confirmation = screen.getByRole('alertdialog', { name: '确认危险操作' })
  expect(within(confirmation).getByText('页面及其子页面将移动到回收站。')).toBeVisible()
  fireEvent.click(within(confirmation).getByRole('button', { name: '取消' }))
  expect(run).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '删除当前页面需确认' }))
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '确认删除' }))
  expect(run).toHaveBeenCalledOnce()
})

test('opening a 10k-page palette only formats the first screen and never indexes previews', async () => {
  const readPreview = vi.fn(() => '远端摘要')
  const openPage = vi.fn()
  const byId = new Map(Array.from({ length: 10_000 }, (_, i) => [String(i), {
    id: String(i), sectionId: 's', title: '记录 ' + i, updatedLabel: '', tags: [],
    get preview() { return readPreview() },
  }]))
  const items: PaletteItem[] = [{ id: 'command:test', group: 'command', title: '打开设置', run: vi.fn() }]
  const pages = { byId, sectionNames: new Map([['s', '测试']]), recentIds: ['500', '800'], openPage }
  const searchPageIds = vi.fn().mockResolvedValue([])
  const view = render(<CommandPalette open items={items} pages={pages} searchPageIds={searchPageIds} onClose={vi.fn()} />)
  expect(screen.getAllByRole('option')).toHaveLength(11)
  expect(screen.getAllByRole('option')[1]).toHaveTextContent('记录 800')
  expect(readPreview).not.toHaveBeenCalled()
  expect(searchPageIds).not.toHaveBeenCalled()
  view.rerender(<CommandPalette open items={[...items]} pages={pages} searchPageIds={searchPageIds} onClose={vi.fn()} />)
  expect(readPreview).not.toHaveBeenCalled()
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: '记录 9999' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(openPage).toHaveBeenCalledWith('9999')
  view.unmount()
})

test('palette looks up tags, sections, single characters and full-body matches outside the recent list', async () => {
  const byId = new Map(Array.from({ length: 32 }, (_, i) => [String(i), {
    id: String(i), sectionId: i === 31 ? 'rare' : 's', title: i === 31 ? '特别笔记' : '记录 ' + i, updatedLabel: '',
    tags: i === 31 ? ['手账计划'] : [], preview: i === 31 ? '星空探索计划' : '',
  }]))
  const pages = { byId, sectionNames: new Map([['rare', '散文']]), recentIds: [], openPage: vi.fn() }
  const searchPageIds = vi.fn(async (q: string) => q === '深处目标' ? ['31', '31', 'private'] : [])
  render(<CommandPalette open items={[]} pages={pages} searchPageIds={searchPageIds} onClose={vi.fn()} />)
  const input = screen.getByRole('textbox')
  for (const q of ['特', '手账', '散文', '星空', '深处目标']) {
    fireEvent.change(input, { target: { value: q } })
    expect(await screen.findByRole('option')).toHaveTextContent('特别笔记')
  }
  fireEvent.change(input, { target: { value: '"星空计划"' } })
  expect(screen.queryByRole('option')).toBeNull()
  await waitFor(() => expect(searchPageIds).toHaveBeenCalledWith('"星空计划"', expect.any(AbortSignal)))
  expect(screen.queryByRole('option')).toBeNull()
})

test('palette never uses a previous scope or query to open a stale result', async () => {
  const run = vi.fn()
  const item: PaletteItem = { id: 'page:private', title: '仅解锁后可见', group: 'page', run }
  const unlocked = vi.fn().mockResolvedValue(['private'])
  const locked = vi.fn().mockResolvedValue([])
  const view = render(<CommandPalette open items={[item]} searchPageIds={unlocked} onClose={vi.fn()} />)
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: '正文关键词' } })
  await screen.findByRole('option')
  view.rerender(<CommandPalette open items={[item]} searchPageIds={locked} onClose={vi.fn()} />)
  expect(screen.queryByRole('option')).toBeNull()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(run).not.toHaveBeenCalled()
  expect(unlocked.mock.calls[0]?.[1].aborted).toBe(true)
})

test('a composing palette waits for the committed phrase and distinguishes pending searches from failures', async () => {
  const search = vi.fn().mockRejectedValue(new Error('unavailable'))
  const run = vi.fn()
  const onClose = vi.fn()
  render(<CommandPalette open items={[{ id: 'command:new', title: '新建', group: 'command', run }]} searchPageIds={search} onClose={onClose} />)
  const input = screen.getByRole('textbox')
  fireEvent.compositionStart(input)
  fireEvent.change(input, { target: { value: 'jilu' } })
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
  expect(run).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
  expect(search).not.toHaveBeenCalled()
  fireEvent.compositionEnd(input, { target: { value: '记录' } })
  expect(screen.getByRole('status')).toHaveTextContent('正在搜索')
  expect(await screen.findByText(/暂时无法搜索正文/)).toBeInTheDocument()
  expect(search).toHaveBeenCalledExactlyOnceWith('记录', expect.any(AbortSignal))
})
