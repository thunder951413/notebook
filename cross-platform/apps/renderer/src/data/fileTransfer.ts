import { unzipSync } from 'fflate'
import type { Asset } from '@notebook/domain'
import type { NotebookSummary, PageSummary } from '../model'
import { base64ToBytes, bytesToBase64, type ImportFile } from './transfer'
import { documentToHtml, documentToMarkdown } from '../editor/extensions'
import { encryptBackup } from '../crypto/encryptedBackup'
import { recordDiagnosticEvent } from '../diagnostics/diagnostics'
import { textImportKind } from './textImport'
import {
  buildMarkdownArchiveExport,
  buildSinglePageMarkdownExport,
  sanitizeExportFilename,
  type MarkdownExportScope,
} from './markdownExport'

const isBackupFile = (name: string) => /\.(json|zip|nbx)$/i.test(name)
const isBackupJsonEntry = (name: string) => /(^|\/)(notebook-next|manifest|library-envelope|note-index|reading-positions)\.json$/i.test(name)

export interface FileTransferContext {
  activeSectionId: string
  currentPage?: PageSummary
  currentPageTitle: string
  currentPageDocument: Record<string, unknown> | undefined
  notebooks?: ReadonlyArray<NotebookSummary>
  pages?: ReadonlyArray<PageSummary>
  privacyUnlocked?: boolean
  getPageMarkdown?: (pageId: string) => Promise<string>
  loadPageDocument?: (pageId: string) => Promise<Record<string, unknown> | undefined>
  listPageAssets?: (pageId: string) => Promise<Asset[]>
  getAssetBytes?: (assetId: string) => Promise<Uint8Array | undefined>
  importFiles: (files: ImportFile[], sectionId: string) => Promise<number>
  exportWorkspace: () => Promise<Uint8Array>
  onMessage: (message: string | undefined) => void
  onEncryptedImportRequest: (request: { file: ImportFile; rest: ImportFile[] }) => void
  /** Loose Markdown / text / HTML files: ask where to put them. */
  onTextImportRequest?: (files: ImportFile[]) => void
  /** Hidden file input used when the desktop bridge is unavailable. */
  browserFileInput: { current: HTMLInputElement | null }
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!)
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  Object.assign(document.createElement('a'), { href: url, download: filename }).click()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

async function saveOutputBytes(filename: string, data: Uint8Array, mimeType: string): Promise<boolean> {
  if (window.notebookDesktop) {
    return window.notebookDesktop.files.pickSave(filename, bytesToBase64(data))
  }
  downloadBlob(new Blob([data as BlobPart], { type: mimeType }), filename)
  return true
}

/**
 * If every file is either a loose text/Markdown/HTML file OR a plain `.zip`
 * archive of Markdown/text notes (with no backup JSON manifest), returns the
 * flattened note files so the user can import exported Markdown `.zip` packages
 * directly.
 */
function tryExtractPlainMarkdownImportFiles(files: ImportFile[]): ImportFile[] | undefined {
  if (!files.length) return undefined
  const extracted: ImportFile[] = []
  for (const file of files) {
    const lower = file.name.toLocaleLowerCase()
    if (lower.endsWith('.nbx') || lower.endsWith('.json')) return undefined
    if (lower.endsWith('.zip')) {
      let hasJsonEntry = false
      let entries: Record<string, Uint8Array>
      try {
        entries = unzipSync(file.data, {
          filter: (entry) => {
            if (isBackupJsonEntry(entry.name) || /\.json$/i.test(entry.name)) {
              hasJsonEntry = true
              return false
            }
            if (hasJsonEntry) return false
            return !entry.name.endsWith('/')
              && !/(^|\/)(__MACOSX|\.DS_Store|\.[^/]+)/.test(entry.name)
              && Boolean(textImportKind(entry.name))
          },
        })
      } catch {
        return undefined
      }
      if (hasJsonEntry) return undefined
      const textEntries = Object.entries(entries)
        .filter(([, bytes]) => bytes.byteLength > 0)
        .map(([name, data]) => ({ name, data }))
      if (!textEntries.length) return undefined
      extracted.push(...textEntries)
      continue
    }
    if (textImportKind(file.name) || !isBackupFile(file.name)) {
      extracted.push(file)
      continue
    }
    return undefined
  }
  return extracted.length ? extracted : undefined
}

export async function runImport(context: FileTransferContext, files: ImportFile[]) {
  try {
    const encryptedIndex = files.findIndex((file) => file.name.toLocaleLowerCase().endsWith('.nbx'))
    if (encryptedIndex >= 0) {
      const file = files[encryptedIndex]!
      context.onEncryptedImportRequest({ file, rest: files.filter((_, index) => index !== encryptedIndex) })
      return
    }
    const plainTextFiles = context.onTextImportRequest ? tryExtractPlainMarkdownImportFiles(files) : undefined
    if (context.onTextImportRequest && plainTextFiles) {
      context.onTextImportRequest(plainTextFiles)
      return
    }
    const count = await context.importFiles(files, context.activeSectionId)
    context.onMessage(`已导入 ${count} 个页面`)
  } catch (error) {
    const message = error instanceof Error ? error.message : '导入失败'
    context.onMessage(message)
    recordDiagnosticEvent({ level: 'error', category: 'data', action: 'import', status: 'failed', message })
  }
}

export function chooseImport(context: FileTransferContext) {
  if (window.notebookDesktop) {
    const pickStartedAt = performance.now()
    void window.notebookDesktop.files.pickOpen().then((files) => {
      const decodeStartedAt = performance.now()
      const decoded = files.map((file) => ({ name: file.name, data: base64ToBytes(file.dataBase64) }))
      const ms = (value: number) => `${Math.round(value)}ms`
      recordDiagnosticEvent({ level: 'info', category: 'data', action: 'import-read', status: 'info', durationMs: performance.now() - pickStartedAt,
        message: `${decoded.length} 个文件 · ${decoded.reduce((total, file) => total + file.data.byteLength, 0)} 字节 · 选择 ${ms(decodeStartedAt - pickStartedAt)} · 解码 ${ms(performance.now() - decodeStartedAt)}` })
      return runImport(context, decoded)
    }).catch((error) => {
      const message = error instanceof Error ? error.message : '无法读取所选文件'
      context.onMessage(message)
      recordDiagnosticEvent({ level: 'error', category: 'data', action: 'import-read', status: 'failed', message })
    })
  } else context.browserFileInput.current?.click()
}

export async function runExport(context: FileTransferContext) {
  const data = await context.exportWorkspace()
  const name = `notebook-next-${new Date().toISOString().slice(0, 10)}.zip`
  const saved = await saveOutputBytes(name, data, 'application/zip')
  context.onMessage(saved ? '备份已导出' : undefined)
  recordDiagnosticEvent({ level: 'info', category: 'data', action: 'save-export', status: saved ? 'success' : 'cancelled' })
}

export async function runEncryptedExport(context: FileTransferContext, passphrase: string) {
  const data = await encryptBackup(await context.exportWorkspace(), passphrase)
  const name = `notebook-next-${new Date().toISOString().slice(0, 10)}.nbx`
  const saved = await saveOutputBytes(name, data, 'application/octet-stream')
  if (!saved) {
    recordDiagnosticEvent({ level: 'info', category: 'data', action: 'encrypted-export', status: 'cancelled' })
    return
  }
  context.onMessage('加密备份已导出')
  recordDiagnosticEvent({ level: 'info', category: 'data', action: 'encrypted-export', status: 'success' })
}

export async function exportPageAsMarkdown(context: FileTransferContext, page: PageSummary) {
  try {
    const startedAt = performance.now()
    const markdown = context.getPageMarkdown
      ? await context.getPageMarkdown(page.id)
      : (context.currentPage?.id === page.id && context.currentPageDocument
        ? documentToMarkdown(context.currentPageDocument)
        : '')
    const assets = context.listPageAssets ? await context.listPageAssets(page.id) : []
    const pageTitleById = context.pages
      ? new Map(context.pages.map((item) => [item.id, item.title]))
      : undefined
    const exported = buildSinglePageMarkdownExport({
      page,
      markdown,
      assets,
      pageTitleById,
    })
    const saved = await saveOutputBytes(exported.filename, exported.data, 'text/markdown;charset=utf-8')
    if (!saved) {
      recordDiagnosticEvent({ level: 'info', category: 'data', action: 'export-markdown-page', status: 'cancelled' })
      return
    }
    context.onMessage(`已导出“${exported.filename}”`)
    recordDiagnosticEvent({
      level: 'info',
      category: 'data',
      action: 'export-markdown-page',
      status: 'success',
      durationMs: performance.now() - startedAt,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Markdown 导出失败'
    context.onMessage(message)
    recordDiagnosticEvent({ level: 'error', category: 'data', action: 'export-markdown-page', status: 'failed', message })
  }
}

export async function exportMarkdownArchive(context: FileTransferContext, scope: MarkdownExportScope) {
  try {
    if (!context.notebooks || !context.pages || !context.getPageMarkdown || !context.listPageAssets || !context.getAssetBytes) {
      throw new Error('当前环境尚未就绪，无法导出 Markdown 压缩包')
    }
    const startedAt = performance.now()
    const result = await buildMarkdownArchiveExport({
      scope,
      notebooks: context.notebooks,
      pages: context.pages,
      privacyUnlocked: context.privacyUnlocked,
      getMarkdown: context.getPageMarkdown,
      listAssets: context.listPageAssets,
      getAssetBytes: context.getAssetBytes,
    })
    const saved = await saveOutputBytes(result.filename, result.data, 'application/zip')
    if (!saved) {
      recordDiagnosticEvent({ level: 'info', category: 'data', action: 'export-markdown-archive', status: 'cancelled' })
      return
    }
    const detail = result.assetCount > 0
      ? `已导出 ${result.pageCount} 篇 Markdown 笔记（含 ${result.assetCount} 个附件）`
      : `已导出 ${result.pageCount} 篇 Markdown 笔记`
    context.onMessage(detail)
    recordDiagnosticEvent({
      level: 'info',
      category: 'data',
      action: 'export-markdown-archive',
      status: 'success',
      durationMs: performance.now() - startedAt,
      message: `${scope.kind} · ${result.pageCount} 篇 · ${result.assetCount} 个附件`,
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Markdown 压缩包导出失败'
    context.onMessage(message)
    recordDiagnosticEvent({ level: 'error', category: 'data', action: 'export-markdown-archive', status: 'failed', message })
  }
}

export async function saveCurrentDocument(context: FileTransferContext, format: 'md' | 'html') {
  if (format === 'md' && context.currentPage?.id) {
    await exportPageAsMarkdown(context, context.currentPage)
    return
  }
  try {
    const loadedDoc = context.currentPageDocument
      ?? (context.currentPage?.id && context.loadPageDocument ? await context.loadPageDocument(context.currentPage.id) : undefined)
      ?? { type: 'doc', content: [{ type: 'paragraph' }] }
    const title = context.currentPageTitle || '无标题页面'
    const text = format === 'md'
      ? buildSinglePageMarkdownExport({ page: { id: '', title, tags: [] }, markdown: documentToMarkdown(loadedDoc) }).markdown
      : `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{max-width:820px;margin:40px auto;font:16px/1.7 system-ui}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:8px}</style><body><h1>${escapeHtml(title)}</h1>${documentToHtml(loadedDoc)}</body></html>`
    const bytes = new TextEncoder().encode(text)
    const filename = `${sanitizeExportFilename(title)}.${format}`
    const saved = await saveOutputBytes(filename, bytes, format === 'md' ? 'text/markdown;charset=utf-8' : 'text/html;charset=utf-8')
    if (saved) context.onMessage(`已导出“${filename}”`)
  } catch (error) {
    const message = error instanceof Error ? error.message : '导出失败'
    context.onMessage(message)
  }
}
