import { fireEvent, render, screen } from '@testing-library/react'
import { FluentProvider, webLightTheme } from '@fluentui/react-components'
import { describe, expect, it, vi } from 'vitest'
import type { AutomationProposal } from '@notebook/domain'
import { ProposalsPanel } from './ProposalsPanel'
import { countPendingProposals, filterPublicAutomationProposals } from '../app/automationProposals'
import type { NotebookSummary, PageSummary } from '../model'

const notebooks: NotebookSummary[] = [
  { id: 'nb-1', name: '工程笔记', emoji: '📘', locked: false, sections: [{ id: 'sec-1', name: '架构', color: '#4f6bed', pageCount: 1 }] },
  { id: 'nb-priv', name: '私密', emoji: '🔒', locked: true, sections: [{ id: 'sec-priv', name: '草稿', color: '#888888', pageCount: 1 }] },
]

const pages: PageSummary[] = [
  { id: 'p-1', sectionId: 'sec-1', title: '同步设计', preview: 'v4 日志', updatedLabel: '刚刚', tags: [], kind: 'document' },
  { id: 'p-priv', sectionId: 'sec-priv', title: '私密记录', preview: '密文', updatedLabel: '刚刚', tags: [], kind: 'document', locked: true },
]

const sampleProposal: AutomationProposal = {
  id: 'prop-1',
  workspaceId: 'ws-1',
  title: '补充 v5 分段说明',
  explanation: '整理设备头与快照规则',
  source: 'external-agent',
  status: 'pending',
  createdAt: '2026-12-05T10:00:00.000Z',
  changes: [
    {
      id: 'chg-1',
      type: 'update-page',
      before: { pageId: 'p-1', sectionId: 'sec-1', title: '同步设计', markdown: '# 同步设计\n\nv4 单文件日志\n', updatedAt: '2026-12-05T09:00:00.000Z' },
      after: { pageId: 'p-1', sectionId: 'sec-1', title: '同步设计', markdown: '# 同步设计\n\nv5 不可变分段与快照\n', updatedAt: '2026-12-05T10:00:00.000Z' },
    },
  ],
}

describe('ProposalsPanel & public proposal filtering', () => {
  it('filters out private notebook proposals and counts pending batches', () => {
    const privateProposal: AutomationProposal = {
      ...sampleProposal,
      id: 'prop-priv',
      changes: [
        {
          id: 'chg-priv',
          type: 'update-page',
          before: { pageId: 'p-priv', sectionId: 'sec-priv', title: '私密记录', markdown: 'a', updatedAt: '2026-12-05T09:00:00.000Z' },
          after: { pageId: 'p-priv', sectionId: 'sec-priv', title: '私密记录', markdown: 'b', updatedAt: '2026-12-05T10:00:00.000Z' },
        },
      ],
    }
    const visible = filterPublicAutomationProposals([sampleProposal, privateProposal], notebooks, pages, [])
    expect(visible.map((item) => item.id)).toEqual(['prop-1'])
    expect(countPendingProposals(visible)).toBe(1)
  })

  it('renders unified diff review inside AI assistant and toggles per-item acceptance', () => {
    render(
      <FluentProvider theme={webLightTheme}>
        <ProposalsPanel
          proposals={[sampleProposal]}
          notebooks={notebooks.filter((n) => !n.locked)}
          pages={pages.filter((p) => !p.locked)}
          openPage={vi.fn()}
          openAISettings={vi.fn()}
          onApplyProposal={vi.fn(async () => {})}
          onRejectProposal={vi.fn(async () => {})}
        />
      </FluentProvider>,
    )

    expect(screen.getByText('补充 v5 分段说明')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /应用 1 项/ })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: '忽略此项' }))
    expect(screen.getByRole('button', { name: /应用 0 项/ })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '恢复此项' }))
    expect(screen.getByRole('button', { name: /应用 1 项/ })).toBeEnabled()
  })
})
