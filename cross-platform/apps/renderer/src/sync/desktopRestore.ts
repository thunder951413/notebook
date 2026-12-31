import type { NotebookDataBundle } from '@notebook/domain'
import type { DexieNotebookRepository } from '@notebook/storage-renderer'
import { legacyTiptapToCanonicalMarkdown, sha256Hex } from '@notebook/sync-contract'
import { buildWebdavQrPayload } from './webdavQrConfig'
import type { WebdavSettings } from './webdavSettings'

export interface DesktopInventory {
  pages: number
  tasks: number
  assets: number
  digest: string
}

// Each field has a fixed-width digest. Sorting ASCII row hashes avoids locale,
// insertion order and JSON number/escape differences between Kotlin and JS.
const row = (...fields: string[]) => sha256Hex(fields.map(field => sha256Hex(field)).join(''))

export async function desktopInventory(
  data: Pick<NotebookDataBundle, 'pages' | 'documents' | 'assets' | 'taskSteps' | 'sections' | 'notebooks' | 'pageTags'>,
  assetHash: (id: string) => Promise<string>,
  includePrivate: boolean,
): Promise<DesktopInventory> {
  const rows: string[] = []
  const docs = new Map(data.documents.map(doc => [doc.pageId, doc]))
  const privateBooks = new Set(data.notebooks.filter(book => book.locked).map(book => book.id))
  const sections = new Map(data.sections.map(section => [section.id, section]))
  let pages = 0
  let tasks = 0
  for (const page of data.pages) {
    const section = sections.get(page.sectionId ?? '')
    const locked = page.locked || (section && privateBooks.has(section.notebookId))
    if (locked && !includePrivate) throw new Error('存在仅本机保存的隐私笔记。请先配置隐私同步密钥并完成同步。')
    const doc = docs.get(page.id)
    const body = doc ? doc.markdown ?? legacyTiptapToCanonicalMarkdown(doc.tiptapJson) : ''
    if (!page.deletedAt) {
      if (page.kind === 'task') tasks++
      else pages++
    }
    rows.push(row('page', page.id, page.title, page.kind === 'task' ? 'task' : 'note',
      page.sectionId ?? '', page.parentPageId ?? '', page.deletedAt ? '1' : '0',
      page.completedAt ? '1' : '0', locked ? '1' : '0', body))
  }
  if (!pages && !tasks) throw new Error('电脑还没有可恢复的笔记或待办，未生成重同步码。')
  for (const step of data.taskSteps) rows.push(row('step', step.id, step.pageId, step.text, step.checked ? '1' : '0'))
  for (const tag of data.pageTags) rows.push(row('tag', tag.pageId, tag.tagId))
  for (const asset of data.assets) rows.push(row('asset', asset.id, asset.pageId, await assetHash(asset.id)))
  return { pages, tasks, assets: data.assets.length, digest: sha256Hex(rows.sort().join('')) }
}

export async function inspectDesktopLibrary(repo: DexieNotebookRepository, workspaceId: string, includePrivate: boolean) {
  const data = await repo.db.transaction('r', repo.db.tables, () => repo.exportData(workspaceId))
  return desktopInventory(data, async id => {
    const bytes = await repo.getAssetContent(id)
    if (!bytes) throw new Error('电脑上有附件尚未下载，请先完成同步再试。')
    return sha256Hex(new Uint8Array(await bytes.arrayBuffer()))
  }, includePrivate)
}

export function desktopRestoreCode(settings: WebdavSettings, appPassword: string, syncPassword: string, inventory: DesktopInventory) {
  if (settings.v5Mode && settings.v5Mode !== 'off') throw new Error('从电脑重新同步仅支持稳定版 v4.1。')
  const connection = buildWebdavQrPayload(settings, appPassword, syncPassword)
  // Old readers must reject this code rather than starting a bidirectional sync.
  return JSON.stringify({ ...connection, type: 'notebook-desktop-restore', inventory, issuedAt: Date.now() })
}
