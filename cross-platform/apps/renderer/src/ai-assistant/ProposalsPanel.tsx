import { useEffect, useMemo, useState } from 'react'
import { Badge, Button } from '@fluentui/react-components'
import { Checkmark20Regular, Dismiss20Regular } from '@fluentui/react-icons'
import type { AutomationProposal, AutomationProposalChange } from '@notebook/domain'
import { diffLines } from 'diff'
import type { NotebookSummary, PageSummary } from '../model'
import { AutomationWorkspaceReview } from '../automation/AutomationWorkspaceReview'
import { compactDiffParts, changeSummary } from '../ai-workspace/AIWorkspace'
import { applyProposalContainerChanges, buildAutomationWorkspaceReview } from '../automation/workspaceReview'
import { requestConfirm } from '../components/confirmDialog'

export interface ProposalsPanelProps {
  proposals: AutomationProposal[]
  notebooks: NotebookSummary[]
  pages: PageSummary[]
  openPage(pageId: string): void
  openAISettings(): void
  openFullWorkspace?(): void
  onApplyProposal(proposalId: string, acceptedChangeIds?: string[]): Promise<void>
  onRejectProposal(proposalId: string): Promise<void>
}

type ReviewDecision = 'accepted' | 'rejected'

function statusLabel(status: AutomationProposal['status']) {
  return status === 'pending'
    ? '待审阅'
    : status === 'applied'
      ? '已应用'
      : status === 'rejected'
        ? '已拒绝'
        : '已过期'
}

export function ProposalsPanel({
  proposals,
  notebooks,
  pages,
  openPage,
  openAISettings,
  openFullWorkspace,
  onApplyProposal,
  onRejectProposal,
}: ProposalsPanelProps) {
  const pending = useMemo(() => proposals.filter((item) => item.status === 'pending'), [proposals])
  const [selectedId, setSelectedId] = useState<string | undefined>(() => (pending[0] ?? proposals[0])?.id)
  const proposal = proposals.find((item) => item.id === selectedId) ?? pending[0] ?? proposals[0]
  const [decisions, setDecisions] = useState<Record<string, ReviewDecision>>({})
  const [busy, setBusy] = useState(false)
  const [statusMessage, setStatusMessage] = useState<string>()

  useEffect(() => {
    if (!proposal) return
    setSelectedId(proposal.id)
    setDecisions(
      Object.fromEntries(
        proposal.changes.map((change) => [
          change.id,
          proposal.rejectedChangeIds?.includes(change.id) || proposal.status === 'rejected' ? 'rejected' : 'accepted',
        ]),
      ),
    )
  }, [proposal])

  const afterNotebooks = useMemo(
    () => (proposal ? applyProposalContainerChanges(notebooks, proposal.containerChanges) : notebooks),
    [notebooks, proposal],
  )
  const afterPages = useMemo(
    () => (proposal ? buildAutomationWorkspaceReview(pages, proposal).afterPages : pages),
    [pages, proposal],
  )

  if (!proposals.length) {
    return (
      <div className="assistant-empty">
        <strong>还没有待校订的 AI 修改提案</strong>
        <span>外部 AI 通过本地自动化接口提交的修改草案会集中出现在这里，逐项审阅批准后才会写入笔记与同步队列。</span>
        <div className="settings-action-grid">
          <Button size="small" onClick={openAISettings}>配置本地 AI 自动化接口</Button>
          {openFullWorkspace && <Button size="small" appearance="subtle" onClick={openFullWorkspace}>打开三栏校订台</Button>}
        </div>
      </div>
    )
  }

  const containerCount = proposal?.containerChanges?.length ?? 0
  const acceptedIds = proposal?.changes.filter((change) => decisions[change.id] !== 'rejected').map((change) => change.id) ?? []
  const acceptedTotal = acceptedIds.length + containerCount

  const toggleDecision = (change: AutomationProposalChange) => {
    setDecisions((current) => ({
      ...current,
      [change.id]: current[change.id] === 'rejected' ? 'accepted' : 'rejected',
    }))
  }

  const handleApply = async () => {
    if (!proposal || proposal.status !== 'pending' || busy) return
    if (!acceptedTotal) {
      setStatusMessage('当前没有勾选保留的修改项；如需放弃整批提案请点“拒绝提案”。')
      return
    }
    const deletes = proposal.changes.filter((item) => acceptedIds.includes(item.id) && item.type === 'delete-page')
    const confirmed = await requestConfirm({
      title: deletes.length ? `应用修改并将 ${deletes.length} 篇移到回收站？` : `应用“${proposal.title}”的 ${acceptedTotal} 项修改？`,
      description: '应用前会自动为受影响的现有页面保存手动历史快照，并检查版本未过期。',
      confirmLabel: '应用已保留修改',
      destructive: deletes.length > 0,
    })
    if (!confirmed) return
    setBusy(true)
    setStatusMessage(undefined)
    try {
      await onApplyProposal(proposal.id, acceptedIds)
      setStatusMessage(`已应用 ${acceptedIds.length} 项页面变化${containerCount ? `与 ${containerCount} 项目录结构调整` : ''}。`)
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : '应用提案失败')
    } finally {
      setBusy(false)
    }
  }

  const handleReject = async () => {
    if (!proposal || proposal.status !== 'pending' || busy) return
    if (!(await requestConfirm({ title: `拒绝提案“${proposal.title}”？`, description: '现有笔记与同步记录不会发生任何改动。', confirmLabel: '拒绝提案', destructive: true }))) {
      return
    }
    setBusy(true)
    setStatusMessage(undefined)
    try {
      await onRejectProposal(proposal.id)
      setStatusMessage('已拒绝该批次提案，笔记未发生改动。')
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : '拒绝提案失败')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="assistant-results">
      <div className="assistant-results-bar">
        <select
          aria-label="选择 AI 修改提案"
          value={proposal?.id ?? ''}
          onChange={(event) => {
            setSelectedId(event.currentTarget.value)
            setStatusMessage(undefined)
          }}
        >
          {proposals.map((item) => (
            <option key={item.id} value={item.id}>
              {statusLabel(item.status)} · {item.title}（{item.changes.length} 项）
            </option>
          ))}
        </select>
        <div className="assistant-merge-actions">
          {openFullWorkspace && (
            <button type="button" onClick={openFullWorkspace}>
              三栏校订视图
            </button>
          )}
          {proposal?.status === 'pending' && (
            <>
              <Button size="small" disabled={busy} onClick={() => void handleReject()}>
                拒绝提案
              </Button>
              <Button
                size="small"
                appearance="primary"
                icon={<Checkmark20Regular />}
                disabled={busy || !acceptedTotal}
                onClick={() => void handleApply()}
              >
                应用 {acceptedTotal} 项
              </Button>
            </>
          )}
        </div>
      </div>

      {statusMessage && <div className="sync-settings-result" role="status">{statusMessage}</div>}

      {proposal && (
        <div className="automation-proposals" style={{ padding: '12px 16px 24px' }}>
          <div className={`automation-proposal ${proposal.status}`}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 14px' }}>
              <div>
                <strong>{proposal.title}</strong>
                <div style={{ fontSize: 12, opacity: 0.72 }}>
                  {proposal.source} · {new Date(proposal.createdAt).toLocaleString()}
                </div>
              </div>
              <Badge
                appearance="tint"
                color={
                  proposal.status === 'pending'
                    ? 'warning'
                    : proposal.status === 'applied'
                      ? 'success'
                      : proposal.status === 'stale'
                        ? 'danger'
                        : 'informative'
                }
              >
                {statusLabel(proposal.status)}
              </Badge>
            </div>
            {proposal.explanation && <p>{proposal.explanation}</p>}
            <AutomationWorkspaceReview proposal={proposal} notebooks={notebooks} pages={pages} />
            <div className="automation-change-list">
              {proposal.changes.map((change) => {
                const rejected = decisions[change.id] === 'rejected'
                const diffParts = compactDiffParts(
                  diffLines(change.before?.markdown ?? '', change.type === 'delete-page' ? '' : change.after.markdown),
                )
                return (
                  <article key={change.id} className="automation-change" style={{ opacity: rejected ? 0.58 : 1 }}>
                    <header>
                      <div>
                        <strong>
                          {change.type === 'create-page' ? '新增' : change.type === 'delete-page' ? '移到回收站' : '修改'} · {change.after.title}
                        </strong>
                        <div style={{ fontSize: 12, opacity: 0.75 }}>
                          {changeSummary(change, pages, notebooks, afterPages, afterNotebooks)}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                        {change.type !== 'create-page' && (
                          <Button size="small" appearance="subtle" onClick={() => openPage(change.after.pageId)}>
                            打开原笔记
                          </Button>
                        )}
                        {proposal.status === 'pending' && (
                          <Button
                            size="small"
                            appearance={rejected ? 'primary' : 'secondary'}
                            icon={rejected ? <Checkmark20Regular /> : <Dismiss20Regular />}
                            onClick={() => toggleDecision(change)}
                          >
                            {rejected ? '恢复此项' : '忽略此项'}
                          </Button>
                        )}
                      </div>
                    </header>
                    <div className="automation-diff" aria-label={`${change.after.title} 正文差异`}>
                      {diffParts.map((part, index) =>
                        part.kind === 'omitted' ? (
                          <div key={index} className="ai-diff-omitted">
                            ··· {part.omittedLines} 行未变化已折叠 ···
                          </div>
                        ) : (
                          <pre key={index} className={part.kind}>
                            {part.value
                              .split('\n')
                              .map((line, lineIndex, lines) =>
                                lineIndex < lines.length - 1
                                  ? `${part.kind === 'added' ? '+ ' : part.kind === 'removed' ? '- ' : '  '}${line}\n`
                                  : line,
                              )
                              .join('')}
                          </pre>
                        ),
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
