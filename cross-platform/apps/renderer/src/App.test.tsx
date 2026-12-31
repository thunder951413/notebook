import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { FluentProvider, webLightTheme } from '@fluentui/react-components'
import { vi } from 'vitest'
import { App } from './App'

// This full session takes ~28s on shared CI runners. Keep per-interaction
// waits short, with room for the combined cost of all the DOM queries.
test('three panes: sidebar collections, note list and editor', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({ matches: query.includes('1301px'), media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
  const { container } = render(<FluentProvider theme={webLightTheme}><App /></FluentProvider>)
  const sidebar = screen.getByRole('navigation', { name: '导航' })
  expect(within(sidebar).getByRole('button', { name: /全部笔记/ })).toHaveAttribute('aria-current', 'page')
  const noteList = screen.getByRole('region', { name: '笔记列表' })
  expect(within(noteList).getByRole('heading', { name: '全部笔记' })).toBeInTheDocument()
  expect(within(noteList).getAllByText('Notebook Next 产品愿景').length).toBeGreaterThanOrEqual(1)
  expect(await screen.findByLabelText('页面正文')).toBeInTheDocument()
  expect(screen.getByLabelText('页面标题')).toHaveValue('Notebook Next 产品愿景')
  expect(screen.queryByRole('complementary', { name: '大纲与引用' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '大纲' }))
  expect(screen.getByRole('complementary', { name: '大纲与引用' })).toBeInTheDocument()
  // The outline panel is lazily loaded.
  expect(await screen.findByRole('region', { name: '页面大纲' })).toBeInTheDocument()
  expect(container.querySelector('.app-rail')).not.toBeInTheDocument()

  // Search: several words must all match; Escape clears.
  const search = within(noteList).getByRole('textbox', { name: '搜索' })
  fireEvent.change(search, { target: { value: '愿景 产品' } })
  expect(within(noteList).getAllByText(/找到 \d+ 项/).length).toBeGreaterThanOrEqual(1)
  expect(within(noteList).getAllByText('愿景').length).toBeGreaterThanOrEqual(1)
  fireEvent.change(search, { target: { value: '完全不存在的词' } })
  expect(within(noteList).getByText('没有找到“完全不存在的词”')).toBeInTheDocument()
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(search).toHaveValue('')

  const editorActions = container.querySelector('.editor-actions') as HTMLElement
  fireEvent.click(within(editorActions).getByRole('button', { name: 'AI' }))
  // The note's AI button opens the assistant scoped to this note.
  const noteAssistant = await screen.findByRole('region', { name: 'AI 助手' })
  expect(within(noteAssistant).getByRole('button', { name: /范围：/ })).toHaveTextContent('篇')
  fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: /全部笔记/ }))
  expect(screen.getByRole('button', { name: '版本' })).toBeInTheDocument()
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

  // New note from the list header lands in the quick-capture notebook.
  fireEvent.click(within(screen.getByRole('region', { name: '笔记列表' })).getByRole('button', { name: '新建笔记' }))
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('无标题页面'))
  expect(await screen.findByLabelText('页面正文')).toBeInTheDocument()
  // A scope change can auto-open the first page in that notebook. Jump
  // directly so the previous visit is unambiguously the new note.
  const navigation = screen.getByRole('navigation', { name: '导航' })
  expect(within(navigation).getByRole('button', { name: '我的笔记本' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(within(screen.getByRole('region', { name: '笔记列表' })).getByText('Notebook Next 产品愿景'))
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('Notebook Next 产品愿景'), { timeout: 5000 })
  const backPageButton = screen.getByRole('button', { name: '后退到上一笔记' })
  const forwardPageButton = screen.getByRole('button', { name: '前进到下一笔记' })
  expect(backPageButton).toBeEnabled()
  fireEvent.click(backPageButton)
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('无标题页面'))
  expect(forwardPageButton).toBeEnabled()
  fireEvent.click(forwardPageButton)
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('Notebook Next 产品愿景'), { timeout: 5000 })

  fireEvent.click(within(navigation).getByRole('button', { name: '我的笔记本' }))
  fireEvent.click(within(navigation).getByRole('button', { name: '产品团队' }))
  fireEvent.click(await within(navigation).findByRole('treeitem', { name: 'Notebook Next 产品愿景' }))
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('Notebook Next 产品愿景'))

  fireEvent.keyDown(window, { key: 'p', metaKey: true })
  let commandPalette = screen.getByRole('dialog', { name: '命令面板' })
  expect(within(commandPalette).getByText('命令')).toBeInTheDocument()
  expect(within(commandPalette).getByText('页面')).toBeInTheDocument()
  expect(within(commandPalette).getByText('设置')).toBeInTheDocument()
  expect(within(commandPalette).getAllByText('最近').length).toBeGreaterThan(0)
  const paletteSearch = within(commandPalette).getByRole('textbox', { name: '搜索命令、页面和设置' })
  fireEvent.change(paletteSearch, { target: { value: 'Notebook Next 产品愿景' } })
  fireEvent.keyDown(paletteSearch, { key: 'Enter' })
  expect(screen.queryByRole('dialog', { name: '命令面板' })).not.toBeInTheDocument()
  expect(screen.getByLabelText('页面标题')).toHaveValue('Notebook Next 产品愿景')

  fireEvent.keyDown(window, { key: 'p', metaKey: true })
  commandPalette = screen.getByRole('dialog', { name: '命令面板' })
  fireEvent.click(within(commandPalette).getByRole('button', { name: '固定命令：新建页面' }))
  expect(within(commandPalette).getByRole('button', { name: '取消固定：新建页面' })).toBeInTheDocument()
  fireEvent.change(within(commandPalette).getByRole('textbox', { name: '搜索命令、页面和设置' }), { target: { value: '将当前页面移到回收站' } })
  fireEvent.keyDown(within(commandPalette).getByRole('textbox', { name: '搜索命令、页面和设置' }), { key: 'Enter' })
  // Moving to the Trash is undone from the toast rather than confirmed twice.
  expect(screen.queryByRole('dialog', { name: '命令面板' })).not.toBeInTheDocument()
  const undo = await screen.findByText('撤销', { selector: 'button' }, { timeout: 5000 })
  expect(undo).toHaveAccessibleName('撤销')
  fireEvent.click(undo)
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('Notebook Next 产品愿景'), { timeout: 5000 })

  fireEvent.keyDown(window, { key: 'p', metaKey: true })
  commandPalette = screen.getByRole('dialog', { name: '命令面板' })
  fireEvent.change(within(commandPalette).getByRole('textbox', { name: '搜索命令、页面和设置' }), { target: { value: '同步与连结' } })
  fireEvent.click(within(commandPalette).getByRole('button', { name: /同步与连接/ }))
  // The first open also loads the settings chunk on a cold CI runner.
  const settingsFromPalette = await screen.findByRole('dialog', { name: '设置' }, { timeout: 5_000 })
  expect(within(settingsFromPalette).getByRole('tab', { name: '同步与连接' })).toHaveAttribute('aria-selected', 'true')
  fireEvent.click(within(settingsFromPalette).getByRole('button', { name: '关闭设置' }))

  fireEvent.keyDown(window, { key: 'p', metaKey: true })
  commandPalette = screen.getByRole('dialog', { name: '命令面板' })
  const referenceHelpSearch = within(commandPalette).getByRole('textbox', { name: '搜索命令、页面和设置' })
  fireEvent.change(referenceHelpSearch, { target: { value: '双链说明' } })
  fireEvent.click(within(commandPalette).getByRole('button', { name: /^双链使用说明/ }))
  const referenceHelp = await screen.findByRole('dialog', { name: '双链使用说明' })
  expect(within(referenceHelp).getByText('把笔记连接成自己的知识网络')).toBeInTheDocument()
  expect(within(referenceHelp).getByText('只显示链接')).toBeInTheDocument()
  expect(within(referenceHelp).getByText('嵌入原文内容')).toBeInTheDocument()
  expect(within(referenceHelp).getByText('固定显示文字')).toBeInTheDocument()
  expect(within(referenceHelp).getByText(/目标改名、移动到其他分区/)).toBeInTheDocument()
  fireEvent.click(within(referenceHelp).getByRole('button', { name: '知道了' }))
  expect(screen.queryByRole('dialog', { name: '双链使用说明' })).not.toBeInTheDocument()

  expect(screen.queryByRole('button', { name: /^源码$/ })).not.toBeInTheDocument()
  expect(screen.queryByRole('group', { name: 'Markdown 编辑视图' })).not.toBeInTheDocument()
  const vimToggle = screen.getByRole('button', { name: 'Vim' })
  fireEvent.click(vimToggle)
  expect(vimToggle).toHaveAttribute('aria-pressed', 'true')
  expect(vimToggle).toHaveClass('selected')
  expect(container.querySelector('.vim-status')).not.toBeInTheDocument()
  let renderedEditor = await screen.findByLabelText('页面正文')
  const beforeVimNavigation = renderedEditor.textContent
  fireEvent.keyDown(renderedEditor, { key: '0' })
  fireEvent.keyDown(renderedEditor, { key: '$' })
  fireEvent.keyDown(renderedEditor, { key: 'p', ctrlKey: true })
  fireEvent.keyDown(renderedEditor, { key: 'n', ctrlKey: true })
  expect(renderedEditor.textContent).toBe(beforeVimNavigation)
  expect(screen.queryByRole('dialog', { name: '命令面板' })).not.toBeInTheDocument()
  renderedEditor = await screen.findByLabelText('页面正文', {}, { timeout: 5_000 })
  fireEvent.keyDown(renderedEditor, { key: '/' })
  expect(screen.getByRole('search')).toBeInTheDocument()
  expect(screen.getByLabelText('Vim 搜索')).toBeInTheDocument()
  fireEvent.keyDown(screen.getByLabelText('Vim 搜索'), { key: 'Escape' })
  fireEvent.keyDown(renderedEditor, { key: 'i' })
  expect(vimToggle).not.toHaveClass('selected')
  fireEvent.keyDown(renderedEditor, { key: 'Escape' })
  expect(vimToggle).toHaveClass('selected')
  for (const key of ['a', 'A', 'I', 's', 'S']) {
    fireEvent.keyDown(renderedEditor, { key })
    expect(vimToggle).not.toHaveClass('selected')
    fireEvent.keyDown(renderedEditor, { key: 'Escape' })
    expect(vimToggle).toHaveClass('selected')
  }
  const blocksBeforeOpenLine = renderedEditor.childElementCount
  fireEvent.keyDown(renderedEditor, { key: 'o' })
  expect(vimToggle).not.toHaveClass('selected')
  expect(renderedEditor.childElementCount).toBeGreaterThan(blocksBeforeOpenLine)
  fireEvent.keyDown(renderedEditor, { key: 'Escape' })
  const blocksBeforeOpenLineAbove = renderedEditor.childElementCount
  fireEvent.keyDown(renderedEditor, { key: 'O' })
  expect(vimToggle).not.toHaveClass('selected')
  expect(renderedEditor.childElementCount).toBeGreaterThan(blocksBeforeOpenLineAbove)
  fireEvent.keyDown(renderedEditor, { key: 'Escape' })
  fireEvent.click(vimToggle)
  const syncButton = within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: '同步状态：仅保存在本机' })
  fireEvent.click(syncButton)
  const syncDetails = await within(container).findByRole('dialog', { name: '同步状态详情' })
  expect(within(syncDetails).getByText('自动同步未启用或尚未配置，当前修改保存在本机。')).toBeInTheDocument()
  fireEvent.keyDown(document, { key: 'Escape' })

  const pageList = screen.getByRole('navigation', { name: '导航' })
  const visionTreeItem = within(pageList).getByRole('treeitem', { name: 'Notebook Next 产品愿景' })
  fireEvent.contextMenu(visionTreeItem)
  const pageActions = await within(container).findByRole('dialog', { name: 'Notebook Next 产品愿景页面操作' })
  expect(within(pageActions).getByRole('button', { name: '新建子页面' })).toBeInTheDocument()
  expect(within(pageActions).getByRole('button', { name: '取消置顶' })).toBeInTheDocument()
  expect(container.querySelector('.app-shell')).not.toHaveAttribute('aria-hidden', 'true')
  expect(within(pageActions).getByRole('button', { name: '创建副本' })).toBeInTheDocument()
  fireEvent.click(within(pageActions).getByRole('button', { name: '移动到…' }))
  const moveDialog = await within(container).findByRole('dialog', { name: '移动页面' })
  expect(within(moveDialog).getByRole('combobox', { name: '目标页面' })).toBeInTheDocument()
  expect(within(moveDialog).getByRole('combobox', { name: '放置位置' })).toHaveValue('inside')
  expect(within(moveDialog).getByRole('option', { name: '作为目标页面的子页面' })).toBeInTheDocument()
  expect(within(moveDialog).getByRole('option', { name: '放在目标页面之前' })).toBeInTheDocument()
  expect(within(moveDialog).getByRole('option', { name: '放在目标页面之后' })).toBeInTheDocument()
  fireEvent.click(within(moveDialog).getByRole('button', { name: '取消' }))
  fireEvent.keyDown(visionTreeItem, { key: 'F10', shiftKey: true })
  expect(await within(container).findByRole('dialog', { name: 'Notebook Next 产品愿景页面操作' })).toBeInTheDocument()
  fireEvent.keyDown(document, { key: 'Escape' })

  const notebookTree = within(pageList).getByRole('tree', { name: '笔记本' })
  fireEvent.contextMenu(within(notebookTree).getByRole('button', { name: '我的笔记本' }))
  expect(await within(container).findByRole('button', { name: '删除笔记本及全部内容' })).toBeInTheDocument()
  fireEvent.keyDown(document, { key: 'Escape' })
  const productRoot = within(notebookTree).getByText('产品设计').closest('[role="treeitem"]') as HTMLElement
  const expandProduct = within(productRoot).queryByRole('button', { name: '展开子页面' })
  if (expandProduct) fireEvent.click(expandProduct)
  expect(within(notebookTree).getByRole('treeitem', { name: 'Notebook Next 产品愿景' })).toBeInTheDocument()
  fireEvent.click(within(productRoot).getByRole('button', { name: '折叠子页面' }))
  expect(within(notebookTree).queryByRole('treeitem', { name: 'Notebook Next 产品愿景' })).not.toBeInTheDocument()
  fireEvent.click(productRoot)
  expect(await within(notebookTree).findByRole('treeitem', { name: 'Notebook Next 产品愿景' })).toBeInTheDocument()
  const directoryHint = await screen.findByRole('note', { name: '目录页提示' })
  expect(within(directoryHint).getByText('这是一个目录页')).toBeInTheDocument()
  const childNav = within(directoryHint).getByRole('navigation', { name: '子笔记快捷入口' })
  expect(within(childNav).getAllByRole('button').length).toBeGreaterThan(0)
  expect(within(directoryHint).getByRole('button', { name: '添加正文…' })).toBeInTheDocument()
  // The blank editor is not shown until the user chooses to write a body.
  expect(document.querySelector('.document-editor-content')).toBeNull()
  fireEvent.click(within(productRoot).getByRole('button', { name: '折叠子页面' }))
  fireEvent.contextMenu(productRoot)
  const rootActions = await within(container).findByRole('dialog', { name: '产品设计页面操作' })
  fireEvent.click(within(rootActions).getByRole('button', { name: '更换图标…' }))
  const iconDialog = await within(container).findByRole('dialog', { name: '更换“产品设计”的图标' })
  expect(within(iconDialog).getByRole('heading', { name: '文档' })).toBeInTheDocument()
  expect(within(iconDialog).getByRole('heading', { name: '工作' })).toBeInTheDocument()
  expect(within(iconDialog).getByRole('heading', { name: '主题' })).toBeInTheDocument()
  expect(within(iconDialog).getAllByRole('button', { name: /^使用 / })).toHaveLength(36)
  fireEvent.click(within(iconDialog).getByRole('button', { name: '取消' }))
  fireEvent.contextMenu(productRoot)
  const reopenedRootActions = await within(container).findByRole('dialog', { name: '产品设计页面操作' })
  expect(within(reopenedRootActions).queryByRole('button', { name: '创建副本' })).not.toBeInTheDocument()
  fireEvent.keyDown(document, { key: 'Escape' })

  fireEvent.click(within(productRoot).getByRole('button', { name: '展开子页面' }))
  fireEvent.click(within(pageList).getByRole('treeitem', { name: /AI 工作流设计/ }))
  expect(screen.getByLabelText('页面标题')).toHaveValue('AI 工作流设计')

  // A root page is still a normal page: dragging its row into another page
  // demotes it to a child and keeps the target expanded.
  const dragValues = new Map<string, string>()
  const dataTransfer = {
    effectAllowed: 'none',
    dropEffect: 'none',
    setData: (type: string, value: string) => dragValues.set(type, value),
    getData: (type: string) => dragValues.get(type) ?? '',
  } as unknown as DataTransfer
  const meetingRoot = within(notebookTree).getByRole('treeitem', { name: '会议记录' })
  const productDropTarget = within(notebookTree).getByText('产品设计').closest('[role="treeitem"]') as HTMLElement
  expect(meetingRoot).toHaveAttribute('draggable', 'true')
  fireEvent.dragStart(meetingRoot, { dataTransfer })
  fireEvent.dragOver(productDropTarget, { dataTransfer, clientY: 0.5 })
  fireEvent.drop(productDropTarget, { dataTransfer, clientY: 0.5 })
  await waitFor(
    () => expect(within(notebookTree).getByRole('treeitem', { name: '会议记录' })).toHaveAttribute('aria-level', '3'),
    { timeout: 5_000 },
  )

  fireEvent.click(screen.getByRole('button', { name: '设置' }))
  const settings = screen.getByRole('dialog', { name: '设置' })
  expect(within(settings).getByText('Notebook 设置')).toBeInTheDocument()
  expect(settings).toHaveAttribute('aria-modal', 'true')
  const closeSettings = within(settings).getByRole('button', { name: '关闭设置' })
  await waitFor(() => expect(closeSettings).toHaveFocus())
  expect(within(settings).getByRole('tab', { name: '常规' })).toBeInTheDocument()
  const accentOptions = within(settings).getByRole('radiogroup', { name: '高亮色' })
  expect(within(accentOptions).getAllByRole('radio')).toHaveLength(7)
  expect(within(accentOptions).getByRole('radio', { name: '紫色' })).toHaveAttribute('aria-checked', 'true')
  expect(within(accentOptions).getByRole('radio', { name: '蓝色' })).toBeInTheDocument()
  fireEvent.click(within(settings).getByRole('tab', { name: '数据与备份' }))
  expect(within(settings).getByRole('button', { name: '选择文件并导入' })).toBeInTheDocument()
  expect(within(settings).getByRole('button', { name: '导出完整备份 (.zip)' })).toBeInTheDocument()
  expect(within(settings).getByRole('button', { name: '导出加密备份 (.nbx)' })).toBeInTheDocument()
  expect(within(settings).getByRole('button', { name: '删除旧历史并重建基线' })).toBeInTheDocument()
  expect(within(settings).getByRole('button', { name: '导出 Markdown (.md)' })).toBeInTheDocument()
  fireEvent.click(within(settings).getByRole('tab', { name: '同步与连接' }))
  expect(within(settings).getByText('WebDAV 同步')).toBeInTheDocument()
  expect(within(settings).getByLabelText('WebDAV 服务器地址')).toBeInTheDocument()
  expect(within(settings).getByLabelText('远端同步目录')).toHaveValue('notebook_backup')
  expect(within(settings).getByLabelText('WebDAV 应用密码')).toBeInTheDocument()
  expect(within(settings).queryByText('Notebook Next HTTP API')).not.toBeInTheDocument()
  expect(within(settings).queryByLabelText('同步服务地址')).not.toBeInTheDocument()
  expect(within(settings).getByRole('button', { name: '检测服务器连接' })).toBeInTheDocument()
  expect(within(settings).getByRole('button', { name: '立即同步' })).toBeInTheDocument()
  // SSH compatibility tools are desktop-only and intentionally collapsed;
  // browser/WebDAV users are never guided toward the legacy backend.
  expect(within(settings).queryByText('从旧 SSH 迁移 / 兼容工具')).not.toBeInTheDocument()
  const automaticSync = within(settings).getByRole('switch', { name: '启用自动同步' })
  // WebDAV is the default backend, so auto-sync starts enabled; toggling it
  // off must persist across reopening the settings dialog.
  expect(automaticSync).toBeChecked()
  fireEvent.click(automaticSync)
  await waitFor(() => expect(automaticSync).not.toBeChecked())
  const focusableControls = [...settings.querySelectorAll<HTMLElement>('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter((control) => control.getAttribute('aria-hidden') !== 'true' && !control.hasAttribute('data-tabster-dummy'))
  const lastFocusableControl = focusableControls[focusableControls.length - 1]!
  closeSettings.focus()
  fireEvent.keyDown(closeSettings, { key: 'Tab', shiftKey: true })
  await waitFor(() => expect(lastFocusableControl).toHaveFocus())
  fireEvent.keyDown(lastFocusableControl, { key: 'Tab' })
  await waitFor(() => expect(closeSettings).toHaveFocus())
  fireEvent.keyDown(settings, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: '设置' })).not.toBeInTheDocument()
  await waitFor(() => expect(screen.getByRole('button', { name: '设置' })).toHaveFocus())
  fireEvent.click(screen.getByRole('button', { name: '设置' }))
  const reopenedSettings = screen.getByRole('dialog', { name: '设置' })
  fireEvent.click(within(reopenedSettings).getByRole('tab', { name: '同步与连接' }))
  expect(within(reopenedSettings).getByRole('switch', { name: '启用自动同步' })).not.toBeChecked()
  fireEvent.click(within(reopenedSettings).getByRole('button', { name: '关闭设置' }))

  // Sidebar width and hiding.
  const sidebarResizer = screen.getByRole('separator', { name: '调整边栏宽度' })
  expect(sidebarResizer).toHaveAttribute('aria-valuenow', '248')
  fireEvent.keyDown(sidebarResizer, { key: 'ArrowRight' })
  expect(sidebarResizer).toHaveAttribute('aria-valuenow', '258')
  fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: '隐藏边栏' }))
  expect(container.querySelector('.workspace-grid')).toHaveClass('sidebar-closed')
  fireEvent.click(within(screen.getByRole('region', { name: '笔记列表' })).getByRole('button', { name: '显示边栏' }))
  expect(container.querySelector('.workspace-grid')).toHaveClass('sidebar-open')

  // Todos: badge counts actionable items; rows have a completion circle.
  fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: /^待办/ }))
  const todoList = screen.getByRole('region', { name: '笔记列表' })
  expect(within(todoList).getByRole('heading', { name: '待办' })).toBeInTheDocument()
  expect(within(todoList).getAllByRole('button', { name: '标记为完成' }).length).toBeGreaterThanOrEqual(1)
  const taskRow = within(todoList).getByText('完成跨平台编辑器验收').closest('[role="option"]') as HTMLElement
  fireEvent.contextMenu(taskRow)
  const taskActions = await within(container).findByRole('dialog', { name: '完成跨平台编辑器验收操作' })
  expect(within(taskActions).getByRole('button', { name: '标记为完成' })).toBeInTheDocument()
  expect(within(taskActions).getByRole('button', { name: '取消重要' })).toBeInTheDocument()
  expect(within(taskActions).getByRole('button', { name: '1 小时后提醒' })).toBeInTheDocument()
  fireEvent.keyDown(document, { key: 'Escape' })
  fireEvent.click(taskRow)
  expect(await screen.findByLabelText('待办事项')).toHaveValue('完成跨平台编辑器验收')
  fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: /全部笔记/ }))
  expect(within(screen.getByRole('region', { name: '笔记列表' })).getByRole('heading', { name: '全部笔记' })).toBeInTheDocument()

  // Switching to To-dos folds notebook trees shut; expanding a notebook opens
  // its inline accordion, and clicking a page from the tree hides the duplicate
  // note list and leaves To-dos.
  fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: /^待办/ }))
  expect(container.querySelector('.sidebar-page-tree')).toBeNull()
  fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: '产品团队' }))
  fireEvent.click(container.querySelector('.sidebar-page-tree [role="treeitem"]') as HTMLElement)
  expect(container.querySelector('.workspace-grid')).toHaveClass('list-closed')
  expect(screen.queryByText('选择一项待办')).not.toBeInTheDocument()
  expect(screen.getByLabelText('页面标题')).toBeInTheDocument()
  fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: /全部笔记/ }))
  expect(container.querySelector('.workspace-grid')).toHaveClass('list-open')

  // AI assistant: opens in place of the editor; merging needs no AI service.
  fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: /AI 助手/ }))
  const assistantView = screen.getByRole('region', { name: 'AI 助手' })
  expect(container.querySelector('.workspace-grid')).toHaveClass('list-closed')
  fireEvent.click(within(assistantView).getByRole('tab', { name: '合并' }))
  fireEvent.click(within(assistantView).getByRole('button', { name: '合并' }))
  expect(await within(assistantView).findByText(/篇 · 约/)).toBeInTheDocument()
  fireEvent.click(within(screen.getByRole('navigation', { name: '导航' })).getByRole('button', { name: /全部笔记/ }))
  expect(screen.queryByRole('region', { name: 'AI 助手' })).not.toBeInTheDocument()

  fireEvent.click(within(container.querySelector('.editor-actions') as HTMLElement).getByRole('button', { name: '大纲' }))
  expect(screen.queryByRole('region', { name: '页面大纲' })).not.toBeInTheDocument()
  fireEvent.click(within(container.querySelector('.editor-actions') as HTMLElement).getByRole('button', { name: '大纲' }))
  // The outline panel is lazily loaded.
  expect(await screen.findByRole('region', { name: '页面大纲' })).toBeInTheDocument()

  fireEvent.keyDown(window, { key: 'F11' })
  expect(container.querySelector('.app-shell')).toHaveClass('focus-mode')
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(container.querySelector('.app-shell')).not.toHaveClass('focus-mode')
}, 60_000)

test('the more menu switches light/dark/system appearance', () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
  const onThemePreferenceChange = vi.fn()
  const { container } = render(<FluentProvider theme={webLightTheme}><App themePreference="system" onThemePreferenceChange={onThemePreferenceChange} /></FluentProvider>)
  const editorActions = container.querySelector('.editor-actions') as HTMLElement
  fireEvent.click(within(editorActions).getByRole('button', { name: '更多操作' }))
  const menu = screen.getByRole('dialog', { name: '更多操作' })
  const light = within(menu).getByRole('button', { name: '浅色' })
  const dark = within(menu).getByRole('button', { name: '深色' })
  const system = within(menu).getByRole('button', { name: '跟随系统' })
  expect(light).not.toHaveClass('selected')
  expect(dark).not.toHaveClass('selected')
  expect(system).toHaveClass('selected')
  fireEvent.click(dark)
  expect(onThemePreferenceChange).toHaveBeenCalledWith('dark')
})

test('⌘⇧F opens full-text search and the note list offers it while searching', async () => {
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({ matches: query.includes('1301px'), media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
  render(<FluentProvider theme={webLightTheme}><App /></FluentProvider>)
  await screen.findByLabelText('页面正文')
  fireEvent.keyDown(window, { key: 'f', metaKey: true, shiftKey: true })
  expect(await screen.findByRole('dialog', { name: '全文搜索' })).toBeInTheDocument()
  fireEvent.keyDown(screen.getByRole('textbox', { name: '全文搜索' }), { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '全文搜索' })).not.toBeInTheDocument())
  fireEvent.change(screen.getByRole('textbox', { name: '搜索' }), { target: { value: '迁移' } })
  fireEvent.click(await screen.findByRole('button', { name: /在正文中搜索“迁移”/ }))
  expect(await screen.findByRole('dialog', { name: '全文搜索' })).toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: '全文搜索' })).toHaveValue('迁移')
}, 30_000)

test('a new notebook opens empty and its first page lands in it', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({ matches: query.includes('1301px'), media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
  const { container } = render(<FluentProvider theme={webLightTheme}><App /></FluentProvider>)
  await screen.findByLabelText('页面正文')
  const navigation = screen.getByRole('navigation', { name: '导航' })
  fireEvent.click(within(navigation).getByRole('button', { name: '新建笔记本' }))
  const dialog = screen.getByRole('dialog', { name: '新建笔记本' })
  fireEvent.change(within(dialog).getByRole('textbox', { name: '笔记本名称' }), { target: { value: '读书笔记' } })
  fireEvent.click(within(dialog).getByRole('button', { name: '创建' }))

  // The new notebook is chosen right away; the editor says how to begin
  // instead of keeping a note from another notebook.
  await waitFor(() => expect(within(navigation).getByRole('button', { name: '读书笔记' })).toHaveAttribute('aria-pressed', 'true'), { timeout: 5000 })
  expect(await screen.findByText('这个笔记本还没有页面', undefined, { timeout: 5000 })).toBeInTheDocument()
  expect(screen.queryByLabelText('页面标题')).not.toBeInTheDocument()
  fireEvent.click(within(container.querySelector('.document-surface') as HTMLElement).getByRole('button', { name: '新建页面' }))
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('无标题页面'), { timeout: 5000 })
  expect(container.querySelector('.breadcrumb')).toHaveTextContent('读书笔记')
}, 30_000)

test('随手记 writes into 待处理 without asking where', async () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({ matches: query.includes('1301px'), media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
  render(<FluentProvider theme={webLightTheme}><App /></FluentProvider>)
  await screen.findByLabelText('页面正文')
  const navigation = screen.getByRole('navigation', { name: '导航' })
  fireEvent.click(within(navigation).getByRole('button', { name: '随手记' }))

  // The note opens for writing at once. 待处理 is a collection with a count;
  // the notebook tree does not list it as a notebook.
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('无标题页面'), { timeout: 5000 })
  const pending = within(navigation).getByRole('button', { name: /待处理/ })
  await waitFor(() => expect(pending).toHaveTextContent('1'), { timeout: 5000 })
  expect(screen.queryByRole('tree', { name: '笔记本' }) && within(screen.getByRole('tree', { name: '笔记本' })).queryByRole('button', { name: '待处理' })).toBeFalsy()
  fireEvent.click(pending)
  const noteList = screen.getByRole('region', { name: '笔记列表' })
  expect(within(noteList).getByRole('heading', { name: '待处理' })).toBeInTheDocument()
  expect(within(noteList).getAllByText('无标题页面').length).toBeGreaterThanOrEqual(1)
  expect(within(noteList).getByRole('button', { name: '配置 AI' })).toBeInTheDocument()
  // Without AI the note still explains what happens and can be filed by hand.
  const card = await screen.findByRole('region', { name: '待处理：归类建议' })
  expect(within(card).getByRole('button', { name: '配置 AI' })).toBeInTheDocument()
  expect(within(card).getByRole('combobox', { name: '放到…' })).toBeInTheDocument()
}, 30_000)

test('focus accordion, directory micro-tools and editorial font toggle keep navigation calm', async () => {
  window.localStorage.clear()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({ matches: query.includes('1301px'), media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) })
  const { container } = render(<FluentProvider theme={webLightTheme}><App /></FluentProvider>)
  await screen.findByLabelText('页面正文')

  const navigation = screen.getByRole('navigation', { name: '导航' })
  const teamButton = within(navigation).getByRole('button', { name: '产品团队' })
  const personalButton = within(navigation).getByRole('button', { name: '我的笔记本' })

  // Startup focuses only the active note's notebook and ancestor branch.
  expect(teamButton).toHaveAttribute('aria-pressed', 'true')
  expect(personalButton).toHaveAttribute('aria-pressed', 'false')
  await waitFor(() => expect(within(navigation).getByRole('treeitem', { name: 'Notebook Next 产品愿景' })).toBeInTheDocument())

  // Switching to another notebook folds the previous one; clicking again folds it shut.
  fireEvent.click(personalButton)
  expect(personalButton).toHaveAttribute('aria-pressed', 'true')
  expect(teamButton).toHaveAttribute('aria-pressed', 'false')
  fireEvent.click(personalButton)
  expect(personalButton).toHaveAttribute('aria-pressed', 'false')
  expect(container.querySelector('.sidebar-notebook-tree')).toBeNull()

  // Locate Active re-expands the open note's notebook and ancestor chain; Collapse All shuts everything.
  fireEvent.click(teamButton)
  await waitFor(() => expect(within(navigation).getByRole('treeitem', { name: 'Notebook Next 产品愿景' })).toBeInTheDocument())
  fireEvent.click(within(navigation).getByRole('button', { name: '收起全部目录' }))
  expect(container.querySelector('.sidebar-notebook-tree')).toBeNull()
  fireEvent.click(within(navigation).getByRole('button', { name: '定位当前笔记' }))
  await waitFor(() => expect(within(navigation).getByRole('treeitem', { name: 'Notebook Next 产品愿景' })).toBeInTheDocument())

  // Inline directory filter narrows visible pages and clears on Escape.
  fireEvent.click(within(navigation).getByRole('button', { name: '筛选目录' }))
  const filterInput = within(navigation).getByRole('textbox', { name: '筛选笔记本与目录' })
  fireEvent.change(filterInput, { target: { value: '迁移' } })
  expect(within(navigation).getByRole('treeitem', { name: '旧版本数据迁移' })).toBeInTheDocument()
  expect(within(navigation).queryByRole('treeitem', { name: 'AI 工作流设计' })).not.toBeInTheDocument()
  fireEvent.keyDown(filterInput, { key: 'Escape' })
  expect(within(navigation).queryByRole('textbox', { name: '筛选笔记本与目录' })).not.toBeInTheDocument()

  // Editorial font toggle switches between sans and serif.
  const appShell = container.querySelector('.app-shell') as HTMLElement
  expect(appShell).toHaveAttribute('data-editor-font', 'sans')
  const editorActions = container.querySelector('.editor-actions') as HTMLElement
  fireEvent.click(within(editorActions).getByRole('button', { name: '更多操作' }))
  const moreMenu = screen.getByRole('dialog', { name: '更多操作' })
  fireEvent.click(within(moreMenu).getByRole('button', { name: '书刊衬线' }))
  expect(appShell).toHaveAttribute('data-editor-font', 'serif')
}, 30_000)

test('resume a note, search, focus and add a task from the sidebar', async () => {
  window.localStorage.clear()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 })
  render(<FluentProvider theme={webLightTheme}><App /></FluentProvider>)
  await screen.findByLabelText('页面正文')
  const sidebar = within(screen.getByRole('navigation', { name: '导航' }))
  // The initial sample rows are replaced when the stored notebook roots load.
  await sidebar.findByText('产品设计', {}, { timeout: 5000 })
  const list = screen.getByRole('region', { name: '笔记列表' })
  // The virtualized list may not render this row in JSDOM's zero-height
  // viewport. The current notebook's expanded tree displays the same note.
  fireEvent.click(sidebar.getByRole('treeitem', { name: 'AI 工作流设计' }))
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('AI 工作流设计'))
  const recent = within(await sidebar.findByRole('group', { name: '最近打开' }))
  fireEvent.click(recent.getByRole('button', { name: 'Notebook Next 产品愿景' }))
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue('Notebook Next 产品愿景'))
  fireEvent.click(screen.getByRole('button', { name: '专注写作' }))
  fireEvent.click(await screen.findByRole('button', { name: '退出聚焦模式' }))
  fireEvent.click(sidebar.getByRole('button', { name: '全文搜索' }))
  fireEvent.keyDown(await screen.findByRole('textbox', { name: '全文搜索' }), { key: 'Escape' })
  const daily = sidebar.getByRole('button', { name: '今日日记' })
  fireEvent.click(daily)
  fireEvent.click(daily)
  await waitFor(() => expect(screen.getByLabelText('页面标题')).toHaveValue(
    new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()).replaceAll('/', '-') + ' 日记',
  ), { timeout: 5000 })
  expect(within(list).getAllByText(/^\d{4}-\d{2}-\d{2} 日记$/)).toHaveLength(1)
  fireEvent.click(sidebar.getByRole('button', { name: '快速添加待办' }))
  await waitFor(() => expect(screen.getByLabelText('添加待办')).toHaveFocus())
}, 30_000)
