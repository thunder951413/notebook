import { useLayoutEffect } from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { FluentProvider, webLightTheme } from '@fluentui/react-components'
import { App } from './App'

test('Cmd+P accepts input as soon as the shell mounts, before passive workspace effects', async () => {
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: (query: string) => ({
    matches: query.includes('1301px'), media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
  }) })
  const shortcut = new KeyboardEvent('keydown', { key: 'p', metaKey: true, cancelable: true })
  function FirstFrame() {
    // A parent's layout effect runs after its children commit and before
    // their passive effects. This exercises registration without a sleep.
    useLayoutEffect(() => { window.dispatchEvent(shortcut) }, [])
    return <App />
  }
  render(<FluentProvider theme={webLightTheme}><FirstFrame /></FluentProvider>)
  expect(shortcut.defaultPrevented).toBe(true)
  const input = await screen.findByRole('textbox', { name: '搜索命令、页面和设置' }, { timeout: 5000 })
  fireEvent.change(input, { target: { value: '旧关键词' } })
  fireEvent.change(input, { target: { value: '产品愿景' } })
  const list = screen.getByRole('listbox', { name: '命令面板结果' })
  expect(within(list).getByRole('option', { name: /^Notebook Next 产品愿景/ })).toHaveAttribute('id', 'palette-page:vision')
  expect(input).toHaveValue('产品愿景')
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: '命令面板' })).toBeNull()
}, 10_000)
