import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import type { Asset } from '@notebook/domain'
import type { NotebookSummary, PageSummary } from '../model'
import { stripRepeatedTitle } from './textImport'
import {
  buildMarkdownArchiveExport,
  buildSinglePageMarkdownExport,
  extractReferencedAssetIds,
  formatMarkdownForExport,
  relativeMarkdownPath,
  sanitizeExportFilename,
} from './markdownExport'
import { runImport, type FileTransferContext } from './fileTransfer'

const makePage = (overrides: Partial<PageSummary> & Pick<PageSummary, 'id' | 'sectionId' | 'title'>): PageSummary => ({
  preview: '',
  updatedLabel: '',
  tags: [],
  kind: 'document',
  ...overrides,
})

describe('markdownExport', () => {
  it('sanitizes filenames across macOS, Windows, and Linux constraints', () => {
    expect(sanitizeExportFilename('  A/B:C*D?"E"<F>|G..  ')).toBe('A_B_C_D__E__F__G')
    expect(sanitizeExportFilename('CON')).toBe('_CON')
    expect(sanitizeExportFilename('...')).toBe('无标题页面')
    expect(sanitizeExportFilename('')).toBe('无标题页面')
  })

  it('computes encoded POSIX relative paths for nested directories', () => {
    expect(relativeMarkdownPath('', 'assets/flow chart (1).png')).toBe('assets/flow%20chart%20%281%29.png')
    expect(relativeMarkdownPath('研发/编译', 'assets/arch.png')).toBe('../../assets/arch.png')
    expect(relativeMarkdownPath('研发/编译', '研发/编译/子笔记.md')).toBe('子笔记.md')
    expect(relativeMarkdownPath('研发/编译', '研发/调试/串口.md')).toBe('../调试/串口.md')
  })

  it('exports single-page Markdown with deduplicated H1 title, readable links, and untouched code blocks', () => {
    const page = makePage({ id: 'p-1', sectionId: 's-1', title: 'T6D 编译说明' })
    const raw = [
      '请参考 [[page:p-2]] 与 [[page:p-3|快速上手]]。',
      '',
      '![架构图](notebook-asset:asset-1 "主架构")',
      '',
      'Inline `[[page:p-2]]` and `notebook-asset:asset-1` stay literal.',
      '',
      '```md',
      '![示例](notebook-asset:asset-1)',
      '[[page:p-2]]',
      '```',
    ].join('\n')

    const single = buildSinglePageMarkdownExport({
      page,
      markdown: raw,
      assets: [{ id: 'asset-1', filename: 'board diagram.png' }],
      pageTitleById: new Map([
        ['p-2', '仓库配置'],
        ['p-3', '环境准备'],
      ]),
    })

    expect(single.filename).toBe('T6D 编译说明.md')
    expect(single.markdown).toContain('# T6D 编译说明\n\n请参考 [[仓库配置]] 与 [[环境准备|快速上手]]。')
    expect(single.markdown).toContain('![架构图](assets/board%20diagram.png "主架构")')
    expect(single.markdown).toContain('Inline `[[page:p-2]]` and `notebook-asset:asset-1` stay literal.')
    expect(single.markdown).toContain('```md\n![示例](notebook-asset:asset-1)\n[[page:p-2]]\n```')
    // Round-trip check with textImport's stripRepeatedTitle:
    expect(stripRepeatedTitle(single.markdown, page.title)).toContain('请参考 [[仓库配置]]')
    expect(stripRepeatedTitle(single.markdown, page.title)).not.toMatch(/^#\s+T6D 编译说明/)
  })

  it('does not duplicate leading H1 when body already starts with the exact page title', () => {
    const formatted = formatMarkdownForExport('项目周报', '# 项目周报\n\n本周完成导出模块。', {
      noteDir: '',
      assetArchivePathById: new Map(),
    })
    expect(formatted).toBe('# 项目周报\n\n本周完成导出模块。\n')
  })

  it('extracts only prose-referenced notebook-asset IDs', () => {
    const ids = extractReferencedAssetIds('![a](notebook-asset:img-1)\n`notebook-asset:ignored`\n```\nnotebook-asset:ignored-2\n```\n[pdf](notebook-asset:doc:2)')
    expect([...ids]).toEqual(['img-1', 'doc:2'])
  })

  it('builds structured ZIP archive with folder hierarchy, relative links, bundled assets, and privacy filtering', async () => {
    const notebooks: NotebookSummary[] = [
      {
        id: 'nb-work',
        name: '工作研发',
        emoji: '💻',
        sections: [{ id: 'sec-1', name: '编译与构建', color: '#7c3aed', pageCount: 4 }],
      },
      {
        id: 'nb-secret',
        name: '私密日记',
        emoji: '🔒',
        locked: true,
        sections: [{ id: 'sec-secret', name: '私密', color: '#000', pageCount: 1 }],
      },
    ]

    const pages: PageSummary[] = [
      makePage({ id: 'root-folder', sectionId: 'sec-1', title: '编译与构建', notebookRoot: true, sortOrder: 1000 }),
      makePage({ id: 'child-a', sectionId: 'sec-1', parentPageId: 'root-folder', title: 'T6D 编译', sortOrder: 1000 }),
      makePage({ id: 'child-b', sectionId: 'sec-1', parentPageId: 'root-folder', title: 'T6D 编译', sortOrder: 2000 }),
      makePage({ id: 'task-1', sectionId: 'sec-1', title: '待办事项', kind: 'task', sortOrder: 3000 }),
      makePage({ id: 'secret-1', sectionId: 'sec-secret', title: '不可导出', locked: true, sortOrder: 1000 }),
    ]

    const markdownById: Record<string, string> = {
      'root-folder': '',
      'child-a': '参见同级笔记 [[page:child-b|第二篇]]。\n\n![截图](notebook-asset:asset-png)',
      'child-b': '反向引用 [[page:child-a]]。',
      'secret-1': '机密内容',
    }

    const assetRecord: Asset = {
      id: 'asset-png',
      pageId: 'child-a',
      kind: 'image',
      filename: 'build log.png',
      mimeType: 'image/png',
      byteSize: 4,
      createdAt: '2026-11-12T00:00:00.000Z',
    }
    const orphanAsset: Asset = {
      id: 'asset-orphan',
      pageId: 'child-a',
      kind: 'file',
      filename: 'unused.pdf',
      mimeType: 'application/pdf',
      byteSize: 4,
      createdAt: '2026-11-12T00:00:00.000Z',
    }

    const result = await buildMarkdownArchiveExport({
      scope: { kind: 'all' },
      notebooks,
      pages,
      privacyUnlocked: false,
      exportedDate: '2026-11-12',
      getMarkdown: async (id) => markdownById[id] ?? '',
      listAssets: async (id) => (id === 'child-a' ? [assetRecord, orphanAsset] : []),
      getAssetBytes: async (id) => (id === 'asset-png' ? new Uint8Array([137, 80, 78, 71]) : new Uint8Array([1, 2])),
    })

    expect(result.filename).toBe('notebook-markdown-2026-11-12.zip')
    expect(result.pageCount).toBe(2)
    expect(result.assetCount).toBe(1)

    const unzipped = unzipSync(result.data)
    const paths = Object.keys(unzipped).sort()
    expect(paths).toEqual([
      'assets/build log.png',
      '工作研发/编译与构建/T6D 编译 (2).md',
      '工作研发/编译与构建/T6D 编译.md',
    ])

    const childAMd = strFromU8(unzipped['工作研发/编译与构建/T6D 编译.md']!)
    expect(childAMd).toContain('# T6D 编译')
    expect(childAMd).toContain('[第二篇](T6D%20编译%20%282%29.md)')
    expect(childAMd).toContain('![截图](../../assets/build%20log.png)')

    const childBMd = strFromU8(unzipped['工作研发/编译与构建/T6D 编译 (2).md']!)
    expect(childBMd).toContain('[T6D 编译](T6D%20编译.md)')
  })

  it('preserves parent page content alongside child folder in page-tree export', async () => {
    const notebooks: NotebookSummary[] = [
      { id: 'nb-1', name: '知识库', emoji: '📘', sections: [{ id: 'sec-1', name: '架构', color: '#000', pageCount: 2 }] },
    ]
    const pages: PageSummary[] = [
      makePage({ id: 'parent', sectionId: 'sec-1', title: '系统总览', notebookRoot: true, sortOrder: 1000 }),
      makePage({ id: 'leaf', sectionId: 'sec-1', parentPageId: 'parent', title: '存储层', sortOrder: 1000 }),
    ]

    const result = await buildMarkdownArchiveExport({
      scope: { kind: 'page-tree', pageId: 'parent' },
      notebooks,
      pages,
      getMarkdown: async (id) => (id === 'parent' ? '这是总览说明。' : '存储细节。'),
      listAssets: async () => [],
      getAssetBytes: async () => undefined,
    })

    expect(result.filename).toBe('系统总览-markdown.zip')
    const unzipped = unzipSync(result.data)
    expect(Object.keys(unzipped).sort()).toEqual([
      '系统总览.md',
      '系统总览/存储层.md',
    ])
    expect(strFromU8(unzipped['系统总览.md']!)).toContain('这是总览说明。')
    expect(strFromU8(unzipped['系统总览/存储层.md']!)).toContain('存储细节。')

    // Verify exported Markdown .zip can also be re-imported directly as loose Markdown notes!
    let importedTextFiles: Array<{ name: string; data: Uint8Array }> | undefined
    const context: FileTransferContext = {
      activeSectionId: 'sec-1',
      currentPageTitle: '系统总览',
      currentPageDocument: undefined,
      importFiles: async () => 0,
      exportWorkspace: async () => new Uint8Array(),
      onMessage: () => undefined,
      onEncryptedImportRequest: () => undefined,
      onTextImportRequest: (files) => { importedTextFiles = files },
      browserFileInput: { current: null },
    }
    await runImport(context, [{ name: result.filename, data: result.data }])
    expect(importedTextFiles?.map((item) => item.name).sort()).toEqual([
      '系统总览.md',
      '系统总览/存储层.md',
    ])
  })
})
