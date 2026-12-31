import type { AutomationProposal, Notebook, NotebookRepository, Page, PageDocument, Section, UUID, Tombstone, PageRevision } from '@notebook/domain'
import { legacyTiptapToCanonicalMarkdown } from '@notebook/sync-contract'
import { TransferRepository } from './repository/transfer'

export type { RemoteSyncChange, RemoteApplyResult, RemoteQuarantineInput } from './remotePayload'
export { isSupportedSyncEntityType, MAX_QUARANTINE_ITEMS } from './repository/sync'
export type { QuarantineReason, SyncOutboxItem, SyncQuarantineItem } from './database'
export { NotebookRendererDatabase, MAX_AUTOSAVE_REVISIONS_PER_PAGE, MAX_EDITOR_CACHE_BYTES, MAX_PINNED_REVISIONS_PER_PAGE, MAX_REVISIONS_PER_PAGE } from './database'
export { preserveChangesSinceSnapshot } from './rebase'
export { markdownToPlainText, matchedTerms, parseSearchQuery, searchQueryTerms, searchSnippet, searchTokenize, type SearchHit } from './search'

/**
 * The renderer's IndexedDB repository. Responsibilities are layered in
 * ./repository (core → content → sync → transfer); this class adds
 * automation proposals and search and is the public entry point.
 */
export class DexieNotebookRepository extends TransferRepository implements NotebookRepository {
  saveAutomationProposal(proposal: AutomationProposal) { return this.db.automationProposals.put(proposal) }
  getAutomationProposal(id: UUID) { return this.db.automationProposals.get(id) }
  listAutomationProposals(workspaceId: UUID) {
    return this.db.automationProposals.where('workspaceId').equals(workspaceId).reverse().sortBy('createdAt')
  }
  async updateAutomationProposalStatus(id: UUID, status: AutomationProposal['status']) {
    const proposal = await this.db.automationProposals.get(id)
    if (!proposal) throw new Error('AI 修改提案不存在')
    await this.db.automationProposals.put({ ...proposal, status, reviewedAt: new Date().toISOString() })
  }
  async applyAutomationProposal(
    proposalId: UUID,
    prepared: Array<{ page: Page; document?: PageDocument; previousPageId?: UUID; delete?: boolean; deviceId?: string }>,
    acceptedChangeIds?: UUID[],
    containerOps?: {
      notebooksToSave?: Notebook[]
      notebooksToDelete?: UUID[]
      sectionsToSave?: Section[]
      sectionsToDelete?: Array<{ sectionId: UUID; fallbackSectionId: UUID }>
      deletedAt?: string
      deviceId?: string
    },
  ) {
    let invalidatedWorkspaceId = prepared[0]?.page.workspaceId ?? containerOps?.notebooksToSave?.[0]?.workspaceId ?? ''
    return this.db.transaction('rw', [this.db.automationProposals, this.db.notebooks, this.db.sections, this.db.pages, this.db.documents, this.db.revisions, this.db.tombstones, this.db.syncOutbox, this.db.syncVersions, this.db.drafts], async () => {
      const proposal = await this.db.automationProposals.get(proposalId)
      if (!proposal || proposal.status !== 'pending') throw new Error('AI 修改提案不存在或已经审阅')
      invalidatedWorkspaceId = invalidatedWorkspaceId || proposal.workspaceId
      const acceptedIds = new Set(acceptedChangeIds ?? proposal.changes.map((change) => change.id))
      const acceptedChanges = proposal.changes.filter((change) => acceptedIds.has(change.id))
      const hasContainerOps = Boolean(
        containerOps
        && (
          containerOps.notebooksToSave?.length
          || containerOps.notebooksToDelete?.length
          || containerOps.sectionsToSave?.length
          || containerOps.sectionsToDelete?.length
        ),
      )
      if (!acceptedChanges.length && !hasContainerOps) throw new Error('至少需要接受一项 AI 修改')
      for (const change of acceptedChanges) {
        if (!change.before) continue
        const current = await this.db.pages.get(change.before.pageId)
        if (!current || current.updatedAt !== change.before.updatedAt) throw Object.assign(new Error(`“${change.before.title}”在提案生成后已变化`), { code: 'stale' })
      }
      for (const notebook of containerOps?.notebooksToSave ?? []) {
        await this.db.notebooks.put(notebook)
        await this.enqueueChange(notebook.workspaceId, 'notebook', notebook.id, 'upsert', { ...notebook })
      }
      for (const section of containerOps?.sectionsToSave ?? []) {
        const notebook = await this.db.notebooks.get(section.notebookId)
        if (!notebook) throw new Error(`Notebook not found: ${section.notebookId}`)
        await this.db.sections.put(section)
        await this.enqueueChange(notebook.workspaceId, 'section', section.id, 'upsert', { ...section })
      }
      for (const value of prepared) {
        const existing = value.previousPageId ? await this.db.pages.get(value.previousPageId) : undefined
        const existingDocument = value.previousPageId ? await this.db.documents.get(value.previousPageId) : undefined
        if (existing && existingDocument) {
          const revision: PageRevision = {
            id: crypto.randomUUID(),
            pageId: existing.id,
            pageIcon: existing.icon ?? null,
            document: {
              ...existingDocument,
              markdown: existingDocument.markdown ?? legacyTiptapToCanonicalMarkdown(existingDocument.tiptapJson),
              tiptapJson: { type: 'doc', content: [] },
              yjsState: undefined,
            },
            createdAt: value.document?.updatedAt ?? value.page.updatedAt,
            reason: 'manual',
          }
          await this.db.revisions.put(revision)
          await this.enqueueChange(existing.workspaceId, 'revision', revision.id, 'upsert', revision as unknown as Record<string, unknown>)
          await this.pruneRevisionRing(existing.workspaceId, existing.id)
        }
        if (value.delete) {
          const deletedAt = value.page.deletedAt ?? value.page.updatedAt
          const tombstone: Tombstone = {
            id: `page:${value.page.id}`,
            workspaceId: value.page.workspaceId,
            entityType: 'page',
            entityId: value.page.id,
            deletedAt,
            deviceId: value.deviceId ?? 'electron-ai',
          }
          const trashed: Page = { ...value.page, deletedAt, syncStatus: 'pending', updatedAt: deletedAt }
          await this.db.pages.put(trashed)
          await this.db.tombstones.put(tombstone)
          await this.db.drafts.delete(value.page.id)
          await this.enqueueChange(value.page.workspaceId, 'page', value.page.id, 'upsert', trashed as unknown as Record<string, unknown>)
          continue
        }
        if (!value.document && !value.previousPageId) throw new Error(`AI 修改缺少页面正文：${value.page.title}`)
        await this.db.pages.put(value.page)
        if (value.document) {
          await this.db.documents.put(value.document)
        }
        await this.db.drafts.delete(value.page.id)
        await this.enqueueChange(value.page.workspaceId, 'page', value.page.id, 'upsert', value.page as unknown as Record<string, unknown>)
        if (value.document) {
          await this.enqueueChange(value.page.workspaceId, 'document', value.page.id, 'upsert', { ...value.document, yjsState: undefined })
        }
      }
      const deletedAt = containerOps?.deletedAt ?? new Date().toISOString()
      const deviceId = containerOps?.deviceId ?? 'electron-ai'
      for (const { sectionId, fallbackSectionId } of containerOps?.sectionsToDelete ?? []) {
        const section = await this.db.sections.get(sectionId)
        if (!section) continue
        const notebook = await this.db.notebooks.get(section.notebookId)
        const remainingPages = await this.db.pages.where('sectionId').equals(sectionId).toArray()
        if (remainingPages.some((item) => !item.deletedAt)) {
          throw new Error(`分区“${section.name}”仍包含未迁移页面或待办，已停止移除空分区`)
        }
        for (const trashedPage of remainingPages) {
          const nextMetadata = trashedPage.legacyMetadata ? { ...trashedPage.legacyMetadata } : undefined
          if (nextMetadata) delete nextMetadata.notebookRootSectionId
          const reassigned: Page = {
            ...trashedPage,
            sectionId: fallbackSectionId,
            parentPageId: undefined,
            legacyMetadata: nextMetadata && Object.keys(nextMetadata).length ? nextMetadata : undefined,
            syncStatus: 'pending',
            updatedAt: deletedAt,
          }
          await this.db.pages.put(reassigned)
          await this.enqueueChange(reassigned.workspaceId, 'page', reassigned.id, 'upsert', reassigned as unknown as Record<string, unknown>)
        }
        const workspaceId = notebook?.workspaceId ?? proposal.workspaceId
        const tombstone: Tombstone = { id: `section:${sectionId}`, workspaceId, entityType: 'section', entityId: sectionId, deletedAt, deviceId }
        await this.db.sections.delete(sectionId)
        await this.db.tombstones.put(tombstone)
        await this.enqueueChange(workspaceId, 'section', sectionId, 'delete', { notebookId: section.notebookId, locked: Boolean(notebook?.locked) })
      }
      for (const notebookId of containerOps?.notebooksToDelete ?? []) {
        const notebook = await this.db.notebooks.get(notebookId)
        if (!notebook) continue
        const liveSections = (await this.db.sections.where('notebookId').equals(notebookId).toArray()).filter((item) => !item.deletedAt)
        if (liveSections.length) throw new Error(`笔记本“${notebook.name}”仍包含未迁移目录，已停止移除空笔记本`)
        await this.db.notebooks.delete(notebookId)
        await this.enqueueChange(notebook.workspaceId, 'notebook', notebookId, 'delete', { locked: Boolean(notebook.locked) })
      }
      await this.db.automationProposals.put({
        ...proposal,
        status: 'applied',
        acceptedChangeIds: acceptedChanges.map((change) => change.id),
        rejectedChangeIds: proposal.changes.filter((change) => !acceptedIds.has(change.id)).map((change) => change.id),
        reviewedAt: new Date().toISOString(),
      })
    }).finally(() => {
      if (invalidatedWorkspaceId) this.searchIndex.invalidate(invalidatedWorkspaceId)
    })
  }
  async searchWorkspace(workspaceId: UUID, query: string, limit = 50, signal?: AbortSignal, lockedSections?: ReadonlySet<string>): Promise<Page[]> {
    return this.searchIndex.search(this.db, workspaceId, query, limit, signal, lockedSections)
  }

  /**
   * Returns candidates from a query-specific inverted index over cached text.
   * Unlike the user-facing search this skips literal ranking. Callers verify the result
   * set before presenting an exact semantic such as an unlinked mention.
   */
  async searchWorkspaceCandidates(workspaceId: UUID, query: string, limit = 200): Promise<Page[]> {
    return this.searchIndex.candidates(this.db, workspaceId, query, limit)
  }

  /** Full-text hits with excerpts for the search panel (title, preview and body). */
  async searchWorkspaceHits(workspaceId: UUID, query: string, limit = 30, signal?: AbortSignal, lockedSections?: ReadonlySet<string>, offset = 0) {
    return this.searchIndex.hits(this.db, workspaceId, query, limit, signal, lockedSections, offset)
  }
}
