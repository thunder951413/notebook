import { strToU8, zipSync } from 'fflate'
import type { Asset } from '@notebook/domain'
import type { NotebookSummary, PageSummary } from '../model'
import { descendantsOf } from '../pageTree'

const INVALID_FILENAME_CHARS = /[\\/:*?"<>|]/g
const CONTROL_CHARS = /\p{Cc}/gu
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const MAX_SEGMENT_LENGTH = 100

export type MarkdownExportScope =
  | { kind: 'all' }
  | { kind: 'notebook'; notebookId: string }
  | { kind: 'page-tree'; pageId: string }

export interface SingleMarkdownExportInput {
  page: Pick<PageSummary, 'id' | 'title' | 'tags'>
  markdown: string
  assets?: ReadonlyArray<Pick<Asset, 'id' | 'filename'>>
  pageTitleById?: ReadonlyMap<string, string>
}

export interface SingleMarkdownExportResult {
  filename: string
  markdown: string
  data: Uint8Array
}

export interface MarkdownArchiveExportInput {
  scope: MarkdownExportScope
  notebooks: ReadonlyArray<NotebookSummary>
  pages: ReadonlyArray<PageSummary>
  privacyUnlocked?: boolean
  exportedDate?: string
  getMarkdown: (pageId: string) => Promise<string>
  listAssets: (pageId: string) => Promise<Asset[]>
  getAssetBytes: (assetId: string) => Promise<Uint8Array | undefined>
}

export interface MarkdownArchiveExportResult {
  filename: string
  data: Uint8Array
  pageCount: number
  assetCount: number
}

const MIME_EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'audio/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'text/plain': '.txt',
  'text/markdown': '.md',
}

const compareTreePages = (left: PageSummary, right: PageSummary) =>
  (left.sortOrder ?? Number.MAX_SAFE_INTEGER) - (right.sortOrder ?? Number.MAX_SAFE_INTEGER)
  || left.title.localeCompare(right.title, 'zh-CN')

export function sanitizeExportFilename(raw: string, fallback = '无标题页面'): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(CONTROL_CHARS, '_')
    .replace(INVALID_FILENAME_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.]+$/, '')
    .replace(/[. ]+$/g, '')
    .slice(0, MAX_SEGMENT_LENGTH)
    .replace(/[. ]+$/g, '')

  const base = cleaned || fallback
  return WINDOWS_RESERVED_NAME.test(base) ? `_${base}` : base
}

function splitAssetFilename(filename: string, mimeType?: string): { stem: string; ext: string } {
  const raw = filename.split(/[\\/]/).pop()?.trim() ?? ''
  const dotIndex = raw.lastIndexOf('.')
  if (dotIndex > 0 && dotIndex < raw.length - 1 && raw.length - dotIndex <= 12) {
    const ext = raw.slice(dotIndex).replace(/[^.a-zA-Z0-9_-]/g, '')
    if (ext.length > 1) {
      return {
        stem: sanitizeExportFilename(raw.slice(0, dotIndex), 'attachment'),
        ext,
      }
    }
  }
  const normalizedMime = mimeType?.split(';')[0]?.trim().toLowerCase() ?? ''
  return {
    stem: sanitizeExportFilename(raw, 'attachment'),
    ext: MIME_EXTENSIONS[normalizedMime] ?? '',
  }
}

function allocateUniqueName(usedLower: Set<string>, stem: string, extension = ''): string {
  const safeStem = sanitizeExportFilename(stem)
  let candidate = `${safeStem}${extension}`
  let suffix = 2
  while (usedLower.has(candidate.toLocaleLowerCase())) {
    candidate = `${safeStem} (${suffix})${extension}`
    suffix += 1
  }
  usedLower.add(candidate.toLocaleLowerCase())
  return candidate
}

function encodeMarkdownLinkSegment(segment: string): string {
  return segment
    .replace(/%/g, '%25')
    .replace(/ /g, '%20')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/</g, '%3C')
    .replace(/>/g, '%3E')
    .replace(/\[/g, '%5B')
    .replace(/\]/g, '%5D')
}

export function relativeMarkdownPath(fromDir: string, toPath: string): string {
  const fromParts = fromDir.split('/').filter(Boolean)
  const toParts = toPath.split('/').filter(Boolean)
  let common = 0
  while (
    common < fromParts.length
    && common < toParts.length - 1
    && fromParts[common] === toParts[common]
  ) {
    common += 1
  }
  const up = Array.from({ length: fromParts.length - common }, () => '..')
  const down = toParts.slice(common).map(encodeMarkdownLinkSegment)
  return [...up, ...down].join('/')
}

/**
 * Applies `transform` only to prose segments outside fenced code blocks and
 * inline code spans so code examples containing `[[page:...]]` or
 * `notebook-asset:...` remain untouched.
 */
function transformParagraphOutsideInlineCode(paragraph: string, transform: (segment: string) => string): string {
  let result = ''
  let proseStart = 0
  let i = 0
  while (i < paragraph.length) {
    if (paragraph[i] !== '`') {
      i += 1
      continue
    }
    let tickEnd = i
    while (tickEnd < paragraph.length && paragraph[tickEnd] === '`') tickEnd += 1
    const tickLen = tickEnd - i
    // Find matching closing run of exact length `tickLen` per CommonMark.
    let scan = tickEnd
    let closeStart = -1
    while (scan < paragraph.length) {
      if (paragraph[scan] !== '`') {
        scan += 1
        continue
      }
      let closeEnd = scan
      while (closeEnd < paragraph.length && paragraph[closeEnd] === '`') closeEnd += 1
      if (closeEnd - scan === tickLen) {
        closeStart = scan
        break
      }
      scan = closeEnd
    }
    if (closeStart >= 0) {
      if (i > proseStart) result += transform(paragraph.slice(proseStart, i))
      const spanEnd = closeStart + tickLen
      result += paragraph.slice(i, spanEnd)
      proseStart = spanEnd
      i = spanEnd
    } else {
      // Unmatched backtick run is literal text, not a code span.
      i = tickEnd
    }
  }
  if (proseStart < paragraph.length) result += transform(paragraph.slice(proseStart))
  return result
}

function transformOutsideCode(markdown: string, transform: (segment: string) => string): string {
  const lines = markdown.split('\n')
  const output: string[] = []
  let proseBuffer: string[] = []
  let activeFence: { char: '`' | '~'; length: number } | undefined

  const flushProse = () => {
    if (!proseBuffer.length) return
    const block = proseBuffer.join('\n')
    proseBuffer = []
    // Process per paragraph (separated by blank lines) so an unmatched backtick
    // never suppresses link rewriting in subsequent paragraphs.
    const parts = block.split(/(\n[ \t]*\n)/)
    output.push(parts.map((part, index) => (index % 2 === 1 ? part : transformParagraphOutsideInlineCode(part, transform))).join(''))
  }

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (!activeFence) {
      if (fenceMatch) {
        const marker = fenceMatch[1]!
        const char = marker[0] as '`' | '~'
        const rest = fenceMatch[2] ?? ''
        // Backtick info strings cannot contain backticks per CommonMark.
        if (char === '~' || !rest.includes('`')) {
          flushProse()
          activeFence = { char, length: marker.length }
          output.push(line)
          continue
        }
      }
      proseBuffer.push(line)
    } else {
      output.push(line)
      const closeMatch = new RegExp(`^ {0,3}${activeFence.char}{${activeFence.length},}\\s*$`).exec(line)
      if (closeMatch) activeFence = undefined
    }
  }
  flushProse()
  return output.join('\n')
}

export function extractReferencedAssetIds(markdown: string): Set<string> {
  const ids = new Set<string>()
  transformOutsideCode(markdown, (segment) => {
    for (const match of segment.matchAll(/\bnotebook-asset:([a-z0-9._:-]+)/gi)) {
      ids.add(match[1]!)
    }
    return segment
  })
  return ids
}

function ensureLeadingTitleHeading(markdown: string, title: string): string {
  const cleanTitle = title.trim() || '无标题页面'
  const normalized = markdown.replace(/\r\n?/g, '\n')
  const trimmedStart = normalized.replace(/^\n+/, '')
  const headingMatch = /^#\s+(.+?)\s*#*\s*(?:\n|$)/.exec(trimmedStart)
  if (headingMatch && headingMatch[1]!.trim() === cleanTitle) {
    return `${trimmedStart.trimEnd()}\n`
  }
  if (!trimmedStart.trim()) {
    return `# ${cleanTitle}\n`
  }
  return `# ${cleanTitle}\n\n${trimmedStart.trimEnd()}\n`
}

interface RewriteLinksOptions {
  noteDir: string
  assetArchivePathById: ReadonlyMap<string, string>
  pageArchivePathById?: ReadonlyMap<string, string>
  pageTitleById?: ReadonlyMap<string, string>
}

export function formatMarkdownForExport(
  title: string,
  rawMarkdown: string,
  options: RewriteLinksOptions,
): string {
  const normalized = rawMarkdown.replace(/\r\n?/g, '\n')
  const assetPathLower = new Map(
    [...options.assetArchivePathById.entries()].map(([id, path]) => [id.toLowerCase(), path]),
  )

  const rewritten = transformOutsideCode(normalized, (segment) => {
    const withAssets = segment.replace(/\bnotebook-asset:([a-z0-9._:-]+)/gi, (full, assetId: string) => {
      const targetPath = options.assetArchivePathById.get(assetId) ?? assetPathLower.get(assetId.toLowerCase())
      if (!targetPath) return full
      return relativeMarkdownPath(options.noteDir, targetPath)
    })

    return withAssets.replace(
      /(!?)\[\[page:([^\]#|]+)(?:#([^\]|]*))?(?:\|([^\]]*))?\]\]/g,
      (_full, _bang: string, rawTargetId: string, _anchor: string | undefined, rawLabel: string | undefined) => {
        const targetId = rawTargetId.trim()
        const targetTitle = options.pageTitleById?.get(targetId)?.trim() || targetId
        const label = rawLabel?.trim() || targetTitle
        const archivePath = options.pageArchivePathById?.get(targetId)
        if (archivePath) {
          const rel = relativeMarkdownPath(options.noteDir, archivePath)
          const safeLabel = label.replace(/([[\]])/g, '\\$1')
          return `[${safeLabel}](${rel})`
        }
        return label === targetTitle ? `[[${targetTitle}]]` : `[[${targetTitle}|${label}]]`
      },
    )
  })

  return ensureLeadingTitleHeading(rewritten, title)
}

export function buildSinglePageMarkdownExport(input: SingleMarkdownExportInput): SingleMarkdownExportResult {
  const usedAssetNames = new Set<string>()
  const assetArchivePathById = new Map<string, string>()
  for (const asset of input.assets ?? []) {
    const { stem, ext } = splitAssetFilename(asset.filename)
    const uniqueName = allocateUniqueName(usedAssetNames, stem, ext)
    assetArchivePathById.set(asset.id, `assets/${uniqueName}`)
  }
  const markdown = formatMarkdownForExport(input.page.title, input.markdown, {
    noteDir: '',
    assetArchivePathById,
    pageTitleById: input.pageTitleById,
  })
  const filename = `${sanitizeExportFilename(input.page.title)}.md`
  return {
    filename,
    markdown,
    data: strToU8(markdown),
  }
}

interface PlannedPageEntry {
  page: PageSummary
  rawMarkdown: string
  archivePath: string
  dirPath: string
}

export async function buildMarkdownArchiveExport(
  input: MarkdownArchiveExportInput,
): Promise<MarkdownArchiveExportResult> {
  const { scope, notebooks, pages, privacyUnlocked = false } = input
  const dateStamp = input.exportedDate ?? new Date().toISOString().slice(0, 10)

  const unlockedNotebooks = notebooks.filter((notebook) => !notebook.locked || privacyUnlocked)
  const unlockedSectionIds = new Set(unlockedNotebooks.flatMap((notebook) => notebook.sections.map((section) => section.id)))
  const visibleDocPages = pages.filter(
    (page) => page.kind !== 'task' && (!page.locked || privacyUnlocked) && unlockedSectionIds.has(page.sectionId),
  )
  const pageTitleById = new Map(
    pages
      .filter((page) => (!page.locked || privacyUnlocked) && unlockedSectionIds.has(page.sectionId))
      .map((page) => [page.id, page.title]),
  )

  let candidatePages: PageSummary[] = []
  let archiveFilename = `notebook-markdown-${dateStamp}.zip`

  if (scope.kind === 'all') {
    candidatePages = visibleDocPages
    archiveFilename = `notebook-markdown-${dateStamp}.zip`
  } else if (scope.kind === 'notebook') {
    const notebook = unlockedNotebooks.find((item) => item.id === scope.notebookId)
    if (!notebook) throw new Error('找不到要导出的笔记本，或该隐私笔记本尚未解锁')
    const sectionIds = new Set(notebook.sections.map((section) => section.id))
    candidatePages = visibleDocPages.filter((page) => sectionIds.has(page.sectionId))
    archiveFilename = `${sanitizeExportFilename(notebook.name, '笔记本')}-markdown.zip`
  } else {
    const rootPage = visibleDocPages.find((page) => page.id === scope.pageId)
    if (!rootPage) throw new Error('找不到要导出的页面，或该页面受隐私保护尚未解锁')
    const inSection = visibleDocPages.filter((page) => page.sectionId === rootPage.sectionId)
    const descendantIds = descendantsOf(inSection, rootPage.id)
    candidatePages = inSection.filter((page) => page.id === rootPage.id || descendantIds.has(page.id))
    archiveFilename = `${sanitizeExportFilename(rootPage.title, '笔记')}-markdown.zip`
  }

  // Load canonical Markdown for every candidate page in bounded batches.
  const rawMarkdownById = new Map<string, string>()
  for (let index = 0; index < candidatePages.length; index += 16) {
    const batch = candidatePages.slice(index, index + 16)
    const loaded = await Promise.all(batch.map((page) => input.getMarkdown(page.id)))
    batch.forEach((page, batchIndex) => {
      rawMarkdownById.set(page.id, loaded[batchIndex] ?? '')
    })
  }

  const dirUsedNames = new Map<string, Set<string>>()
  const usedInDir = (dir: string) => {
    let set = dirUsedNames.get(dir)
    if (!set) {
      set = new Set<string>()
      dirUsedNames.set(dir, set)
    }
    return set
  }
  const joinPath = (dir: string, leaf: string) => (dir ? `${dir}/${leaf}` : leaf)

  const planned: PlannedPageEntry[] = []

  const planSectionTree = (sectionPages: PageSummary[], baseDir: string, forcedRootIds?: ReadonlySet<string>) => {
    const byId = new Map(sectionPages.map((page) => [page.id, page]))
    const childrenMap = new Map<string, PageSummary[]>()
    const roots: PageSummary[] = []
    for (const page of sectionPages) {
      if (forcedRootIds?.has(page.id) || !page.parentPageId || !byId.has(page.parentPageId)) {
        roots.push(page)
      } else {
        const list = childrenMap.get(page.parentPageId) ?? []
        list.push(page)
        childrenMap.set(page.parentPageId, list)
      }
    }
    roots.sort(compareTreePages)
    for (const list of childrenMap.values()) list.sort(compareTreePages)

    const visited = new Set<string>()
    const visit = (page: PageSummary, parentDir: string) => {
      if (visited.has(page.id)) return
      visited.add(page.id)
      const children = childrenMap.get(page.id) ?? []
      const rawMarkdown = rawMarkdownById.get(page.id) ?? ''
      const hasBody = rawMarkdown.trim().length > 0

      if (children.length > 0) {
        const folderName = allocateUniqueName(usedInDir(parentDir), page.title || '无标题目录')
        const childDir = joinPath(parentDir, folderName)
        if (hasBody) {
          const fileName = allocateUniqueName(usedInDir(parentDir), page.title || '无标题页面', '.md')
          planned.push({
            page,
            rawMarkdown,
            archivePath: joinPath(parentDir, fileName),
            dirPath: parentDir,
          })
        }
        for (const child of children) visit(child, childDir)
      } else {
        // Skip completely empty synthetic notebookRoot placeholders when exporting an entire workspace/notebook
        // unless it is the sole page requested in a page-tree export.
        if (page.notebookRoot && !hasBody && scope.kind !== 'page-tree') {
          return
        }
        const fileName = allocateUniqueName(usedInDir(parentDir), page.title || '无标题页面', '.md')
        planned.push({
          page,
          rawMarkdown,
          archivePath: joinPath(parentDir, fileName),
          dirPath: parentDir,
        })
      }
    }

    for (const root of roots) visit(root, baseDir)
  }

  if (scope.kind === 'all') {
    // Reserve top-level `assets` directory so no notebook folder collides with `assets/`.
    usedInDir('').add('assets')
    for (const notebook of unlockedNotebooks) {
      const sectionIds = new Set(notebook.sections.map((section) => section.id))
      const notebookPages = candidatePages.filter((page) => sectionIds.has(page.sectionId))
      if (!notebookPages.length) continue
      const notebookFolder = allocateUniqueName(usedInDir(''), notebook.name || '未命名笔记本')
      for (const section of notebook.sections) {
        const inSection = notebookPages.filter((page) => page.sectionId === section.id)
        if (inSection.length) planSectionTree(inSection, notebookFolder)
      }
    }
  } else if (scope.kind === 'notebook') {
    usedInDir('').add('assets')
    const notebook = unlockedNotebooks.find((item) => item.id === scope.notebookId)!
    for (const section of notebook.sections) {
      const inSection = candidatePages.filter((page) => page.sectionId === section.id)
      if (inSection.length) planSectionTree(inSection, '')
    }
  } else {
    usedInDir('').add('assets')
    const rootPage = candidatePages.find((page) => page.id === scope.pageId)!
    const hasSubpages = candidatePages.some((page) => page.id !== rootPage.id)
    if (!hasSubpages) {
      const fileName = allocateUniqueName(usedInDir(''), rootPage.title || '无标题页面', '.md')
      planned.push({
        page: rootPage,
        rawMarkdown: rawMarkdownById.get(rootPage.id) ?? '',
        archivePath: fileName,
        dirPath: '',
      })
    } else {
      planSectionTree(candidatePages, '', new Set([rootPage.id]))
    }
  }

  // Fallback if a notebook/folder only contained empty placeholder root pages: emit them so the archive is never empty.
  if (planned.length === 0 && candidatePages.length > 0) {
    const first = candidatePages[0]!
    const fileName = allocateUniqueName(usedInDir(''), first.title || '无标题页面', '.md')
    planned.push({
      page: first,
      rawMarkdown: rawMarkdownById.get(first.id) ?? '',
      archivePath: fileName,
      dirPath: '',
    })
  }

  // Collect referenced assets across all planned pages and bundle their bytes under `assets/`.
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 | 6 }]> = {}
  const PRECOMPRESSED_EXT = /\.(png|jpe?g|gif|webp|avif|heic|pdf|zip|gz|mp3|m4a|aac|ogg|mp4|webm|mov|woff2?)$/i
  const usedAssetNames = new Set<string>()
  const assetArchivePathById = new Map<string, string>()
  let assetCount = 0

  for (const entry of planned) {
    const referencedIds = extractReferencedAssetIds(entry.rawMarkdown)
    if (referencedIds.size === 0) continue
    const referencedLower = new Set([...referencedIds].map((id) => id.toLowerCase()))
    const pageAssets = await input.listAssets(entry.page.id)
    for (const asset of pageAssets) {
      if (!referencedLower.has(asset.id.toLowerCase())) continue
      if (assetArchivePathById.has(asset.id)) continue
      const bytes = await input.getAssetBytes(asset.id)
      if (!bytes) continue
      const { stem, ext } = splitAssetFilename(asset.filename, asset.mimeType)
      const uniqueAssetName = allocateUniqueName(usedAssetNames, stem, ext)
      const archiveAssetPath = `assets/${uniqueAssetName}`
      assetArchivePathById.set(asset.id, archiveAssetPath)
      files[archiveAssetPath] = PRECOMPRESSED_EXT.test(uniqueAssetName) ? [bytes, { level: 0 }] : [bytes, { level: 6 }]
      assetCount += 1
    }
  }

  const pageArchivePathById = new Map(planned.map((entry) => [entry.page.id, entry.archivePath]))

  for (const entry of planned) {
    const formatted = formatMarkdownForExport(entry.page.title, entry.rawMarkdown, {
      noteDir: entry.dirPath,
      assetArchivePathById,
      pageArchivePathById,
      pageTitleById,
    })
    files[entry.archivePath] = strToU8(formatted)
  }

  return {
    filename: archiveFilename,
    data: zipSync(files, { level: 6 }),
    pageCount: planned.length,
    assetCount,
  }
}
