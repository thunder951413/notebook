import { useMemo, useRef } from 'react'
import type { AutomationProposal } from '@notebook/domain'
import type { NotebookSummary, PageSummary } from '../model'
import { WORKSPACE_ID, automationRepository } from '../data/useWorkspaceData'
import {
  queueFullWebdavRepublish,
  rebuildWebdavOwnJournal,
  resetWebdavReadPositions,
  retryWebdavQuarantine,
  webdavSyncIssues,
  type WebdavSyncIssues,
} from '../sync/webdavSync'
import { inspectDesktopLibrary } from '../sync/desktopRestore'
import { legacyDeviceId } from '../sync/legacySshSettings'
import { describeIssues } from '../sync/webdavIssues'
import { lastSyncSuccess, relativeTime } from '../sync/syncErrors'

export function filterPublicAutomationProposals(
  automationProposals: AutomationProposal[],
  notebooks: NotebookSummary[],
  pages: PageSummary[],
  trashPages: PageSummary[],
): AutomationProposal[] {
  const publicNotebookIds = new Set(notebooks.filter((notebook) => !notebook.locked).map((notebook) => notebook.id))
  const publicSectionIds = new Set(
    notebooks
      .filter((notebook) => !notebook.locked)
      .flatMap((notebook) => notebook.sections.map((section) => section.id)),
  )
  const publicPageIds = new Set([
    ...pages.filter((page) => !page.locked && publicSectionIds.has(page.sectionId)).map((page) => page.id),
    ...trashPages.filter((page) => !page.locked && publicSectionIds.has(page.sectionId)).map((page) => page.id),
  ])
  return automationProposals.filter((proposal) => {
    const createdNotebookIds = new Set<string>()
    const createdSectionIds = new Set<string>()
    for (const item of proposal.containerChanges ?? []) {
      if (item.type === 'create-notebook') createdNotebookIds.add(item.after.notebookId)
    }
    for (const item of proposal.containerChanges ?? []) {
      if (
        item.type === 'create-section'
        && (publicNotebookIds.has(item.after.notebookId) || createdNotebookIds.has(item.after.notebookId))
      ) {
        createdSectionIds.add(item.after.sectionId)
      }
    }
    const containersAllowed = (proposal.containerChanges ?? []).every((item) => {
      if (item.type === 'create-notebook') return true
      if (item.type === 'update-notebook' || item.type === 'delete-notebook') {
        return publicNotebookIds.has(item.after.notebookId) || proposal.status === 'applied'
      }
      if (item.type === 'create-section') {
        return publicNotebookIds.has(item.after.notebookId) || createdNotebookIds.has(item.after.notebookId)
      }
      if (item.type === 'update-section' || item.type === 'delete-section') {
        return publicSectionIds.has(item.after.sectionId) || proposal.status === 'applied'
      }
      return false
    })
    if (!containersAllowed) return false
    return proposal.changes.every((change) =>
      change.type === 'create-page'
        ? Boolean(change.after.sectionId && (publicSectionIds.has(change.after.sectionId) || createdSectionIds.has(change.after.sectionId)))
        : publicPageIds.has(change.after.pageId),
    )
  })
}

export function countPendingProposals(proposals: AutomationProposal[]): number {
  return proposals.filter((proposal) => proposal.status === 'pending').length
}

export function useSyncStatusAndRepair({
  pages,
  syncState,
  syncProgress,
  syncIssues,
  nowMs,
}: {
  pages: PageSummary[]
  syncState: 'offline' | 'syncing' | 'synced' | 'conflict' | 'error'
  syncProgress?: string
  syncIssues?: WebdavSyncIssues
  nowMs: number
}) {
  const pagesRef = useRef(pages)
  pagesRef.current = pages

  const syncRepair = useMemo(() => ({
    status: async () => ({
      pending: await automationRepository.db.syncOutbox.where('workspaceId').equals(WORKSPACE_ID).count(),
      conflictCopies: pagesRef.current.filter((page) => page.title.includes('（冲突副本')).length,
    }),
    desktopInventory: (includePrivate: boolean) => inspectDesktopLibrary(automationRepository, WORKSPACE_ID, includePrivate),
    resetReadPositions: () => resetWebdavReadPositions(automationRepository),
    republishAll: () => queueFullWebdavRepublish(automationRepository, WORKSPACE_ID),
    issues: async () => ({
      ...(await webdavSyncIssues(automationRepository)),
      items: await automationRepository.listQuarantine(),
      ownDeviceId: legacyDeviceId(),
    }),
    rebuildOwnJournal: () => rebuildWebdavOwnJournal(automationRepository, WORKSPACE_ID),
    retryIssues: async () => (await retryWebdavQuarantine(automationRepository, WORKSPACE_ID)).remaining,
    dismissIssues: (ids: string[]) => automationRepository.dismissQuarantine(ids),
  }), [])

  const syncIssueSummary = syncIssues ? describeIssues(syncIssues) : ''
  const syncDot = syncState === 'syncing'
    ? 'syncing'
    : syncState === 'error'
      ? 'error'
      : syncState === 'conflict' || (syncState === 'synced' && syncIssueSummary)
        ? 'conflict'
        : syncState === 'offline'
          ? 'offline'
          : 'synced'
  const syncText = syncState === 'syncing'
    ? (syncProgress ?? '正在同步…')
    : syncState === 'synced' && syncIssueSummary
      ? '已同步 · 有项目需要处理'
      : syncState === 'synced'
        ? `已同步 · ${relativeTime(lastSyncSuccess(), nowMs)}`
        : syncState === 'offline'
          ? '未开启同步'
          : syncState === 'conflict'
            ? '有同步冲突'
            : '同步未完成'

  return { syncRepair, syncIssueSummary, syncDot, syncText }
}
