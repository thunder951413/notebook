import { afterEach, describe, expect, test, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { SettingsCenter } from './SettingsCenter'

function renderSettingsCenter() {
  return render(
    <SettingsCenter
      initialPage="services"
      theme="light"
      themePreference="system"
      accentColor="purple"
      syncState="offline"
      currentPageTitle="测试页面"
      currentNotebookName="测试笔记本"
      desktop={false}
      privacyAvailable={false}
      privacyConfigured={false}
      privacyUnlocked={false}
      automationProposals={[]}
      automationNotebooks={[]}
      automationPages={[]}
      onClose={vi.fn()}
      onThemePreferenceChange={vi.fn()}
      onAccentColorChange={vi.fn()}
      onSyncNow={vi.fn(async () => true)}
      onImport={vi.fn()}
      onExportPage={vi.fn()}
      onExportPageArchive={vi.fn()}
      onPrint={vi.fn()}
      onExportWorkspace={vi.fn()}
      onExportEncrypted={vi.fn()}
      onResetHistory={vi.fn(async () => ({ pageCount: 0, removedRevisionCount: 0 }))}
      onPrivacyAction={vi.fn()}
      onMigrateFromSsh={vi.fn(async () => ({ published: 0 }))}
      onApplyAutomationProposal={vi.fn(async () => {})}
      onRejectAutomationProposal={vi.fn(async () => {})}
    />,
  )
}

describe('SettingsCenter WebDAV QR code', () => {
  afterEach(() => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    vi.restoreAllMocks()
  })

  test('shows validation error when generating QR code with missing credentials', async () => {
    renderSettingsCenter()
    fireEvent.click(screen.getByRole('button', { name: '生成配置二维码' }))
    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent(/请先填写 WebDAV 用户名/)
    })
    expect(screen.queryByRole('dialog', { name: '坚果云配置二维码' })).not.toBeInTheDocument()
  })

  test('opens QR code dialog with configuration summary when fields are valid', async () => {
    renderSettingsCenter()
    fireEvent.change(screen.getByLabelText('WebDAV 用户名'), { target: { value: 'user@example.com' } })
    fireEvent.change(screen.getByLabelText('WebDAV 应用密码'), { target: { value: 'app-secret-123' } })
    fireEvent.change(screen.getByLabelText('远端同步目录'), { target: { value: 'notebook_sync' } })
    fireEvent.change(screen.getByLabelText('同步密码'), { target: { value: 'privacy-key-456' } })

    fireEvent.click(screen.getByRole('button', { name: '生成配置二维码' }))

    const qrDialog = await screen.findByRole('dialog', { name: '坚果云配置二维码' })
    const img = await within(qrDialog).findByRole('img', { name: '坚果云 WebDAV 配置二维码' })
    expect(img.getAttribute('src')).toMatch(/^data:image\/png;base64,/)
    expect(qrDialog).toHaveTextContent('https://dav.jianguoyun.com/dav')
    expect(qrDialog).toHaveTextContent('user@example.com')
    expect(qrDialog).toHaveTextContent('notebook_sync')
    expect(qrDialog).toHaveTextContent('已包含')
  })
})
