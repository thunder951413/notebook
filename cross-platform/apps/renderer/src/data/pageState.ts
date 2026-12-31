import type { Page } from '@notebook/domain'

/**
 * Local mirrors for fine-grained page mutations. Writing through the
 * repository and then applying these helpers keeps React state in sync
 * without scanning the whole library on every metadata toggle.
 */

/** Repository-shaped patch: identity locked to the stored record, change marked pending. */
export function applyPendingPatch(page: Page, patch: Partial<Page>, updatedAt: string): Page {
  return { ...page, ...patch, id: page.id, updatedAt, syncStatus: 'pending' }
}

export function replaceById<T extends { id: string }>(records: T[], updated: T): T[] {
  return records.map((record) => record.id === updated.id ? updated : record)
}

export function withoutIds<T extends { id: string }>(records: T[], ids: ReadonlySet<string>): T[] {
  return records.filter((record) => !ids.has(record.id))
}

// A refresh can already include a committed trash/restore batch before its
// local update runs. Replace those rows in place and append only new IDs.
export function withRecords<T extends { id: string }>(records: T[], added: T[]): T[] {
  if (!added.length) return records
  const incoming = new Map(added.map((record) => [record.id, record]))
  const next = records.map((record) => {
    const replacement = incoming.get(record.id)
    if (!replacement) return record
    incoming.delete(record.id)
    return replacement
  })
  for (const record of incoming.values()) next.push(record)
  return next
}
