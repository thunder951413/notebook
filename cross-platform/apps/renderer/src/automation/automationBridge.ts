import { useCallback, useEffect, useState } from 'react'
import { z } from 'zod'
import type {
  AutomationProposal,
  AutomationProposalChange,
  AutomationProposalContainerChange,
  Notebook,
  Page,
  PageDocument,
  Section,
} from '@notebook/domain'
import { markdownToPlainText } from '@notebook/storage-renderer'
import { LARGE_DOCUMENT_CHARACTERS } from '../data/largeDocument'
import { NOTEBOOK_ROOT_SECTION_KEY, notebookRootSectionId, withoutNotebookRootMarker } from '../data/notebookPageRoots'
import { automationRepository, WORKSPACE_ID } from '../data/useWorkspaceData'
import { documentToMarkdown, markdownToDocument } from '../editor/extensions'
import { recordDiagnosticEvent } from '../diagnostics/diagnostics'
import { legacyDeviceId } from '../sync/legacySshSettings'

const safeTitle = z.string().trim().min(1).max(500).refine(
  (value) => [...value].every((character) => character.codePointAt(0)! >= 32 && character.codePointAt(0) !== 127),
  '标题不能包含控制字符',
)
const safeId = z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/, 'ID 只能包含字母、数字、下划线或连字符')
const safeEmoji = z.string().trim().min(1).max(16)
const safeColor = z.string().trim().min(1).max(32)
const MAX_PROPOSAL_MARKDOWN_CHARACTERS = 8_000_000

const updateOperationSchema = z.object({
  type: z.literal('update-page'),
  pageId: z.string().min(1),
  expectedUpdatedAt: z.string().min(1),
  title: safeTitle.optional(),
  markdown: z.string().max(2_000_000).optional(),
  sectionId: z.string().min(1).optional(),
  parentPageId: z.string().min(1).nullable().optional(),
  sortOrder: z.number().finite().optional(),
}).refine((value) => ['title', 'markdown', 'sectionId', 'parentPageId', 'sortOrder'].some((key) => key in value), '更新操作没有任何变化')

const createOperationSchema = z.object({
  type: z.literal('create-page'),
  pageId: safeId.optional(),
  title: safeTitle,
  markdown: z.string().max(2_000_000).default(''),
  sectionId: z.string().min(1),
  parentPageId: z.string().min(1).nullable().optional(),
  sortOrder: z.number().finite().optional(),
})

const deleteOperationSchema = z.object({
  type: z.literal('delete-page'),
  pageId: z.string().min(1),
  expectedUpdatedAt: z.string().min(1),
})

const createNotebookOperationSchema = z.object({
  type: z.literal('create-notebook'),
  notebookId: safeId.optional(),
  name: safeTitle,
  emoji: safeEmoji.optional(),
  color: safeColor.optional(),
  sortOrder: z.number().finite().optional(),
})

const updateNotebookOperationSchema = z.object({
  type: z.literal('update-notebook'),
  notebookId: z.string().min(1),
  expectedUpdatedAt: z.string().min(1).optional(),
  name: safeTitle.optional(),
  emoji: safeEmoji.optional(),
  color: safeColor.optional(),
  sortOrder: z.number().finite().optional(),
}).refine((value) => ['name', 'emoji', 'color', 'sortOrder'].some((key) => key in value), '更新笔记本操作没有任何变化')

const deleteNotebookOperationSchema = z.object({
  type: z.literal('delete-notebook'),
  notebookId: z.string().min(1),
  expectedUpdatedAt: z.string().min(1).optional(),
})

const createSectionOperationSchema = z.object({
  type: z.literal('create-section'),
  sectionId: safeId.optional(),
  rootPageId: safeId.optional(),
  notebookId: z.string().min(1),
  name: safeTitle,
  color: safeColor.optional(),
  sortOrder: z.number().finite().optional(),
  markdown: z.string().max(2_000_000).default(''),
})

const updateSectionOperationSchema = z.object({
  type: z.literal('update-section'),
  sectionId: z.string().min(1),
  expectedUpdatedAt: z.string().min(1).optional(),
  notebookId: z.string().min(1).optional(),
  name: safeTitle.optional(),
  color: safeColor.optional(),
  sortOrder: z.number().finite().optional(),
}).refine((value) => ['notebookId', 'name', 'color', 'sortOrder'].some((key) => key in value), '更新分区操作没有任何变化')

const deleteSectionOperationSchema = z.object({
  type: z.literal('delete-section'),
  sectionId: z.string().min(1),
  fallbackSectionId: z.string().min(1),
})

const proposalOperationUnion = z.discriminatedUnion('type', [
  updateOperationSchema,
  createOperationSchema,
  deleteOperationSchema,
  createNotebookOperationSchema,
  updateNotebookOperationSchema,
  deleteNotebookOperationSchema,
  createSectionOperationSchema,
  updateSectionOperationSchema,
  deleteSectionOperationSchema,
])

const proposalSchema = z.object({
  title: z.string().trim().min(1).max(200),
  explanation: z.string().max(4_000).optional(),
  source: z.string().min(1).max(200).default('external-ai'),
  operations: z.array(proposalOperationUnion).min(1).max(200),
})

const agentUpdateOperationSchema = z.object({
  type: z.literal('update-page'),
  pageId: z.string().min(1),
  title: safeTitle.optional(),
  markdown: z.string().max(2_000_000).optional(),
  sectionId: z.string().min(1).optional(),
  parentPageId: z.string().min(1).nullable().optional(),
  sortOrder: z.number().finite().optional(),
}).refine((value) => ['title', 'markdown', 'sectionId', 'parentPageId', 'sortOrder'].some((key) => key in value), '更新操作没有任何变化')
const agentDeleteOperationSchema = z.object({
  type: z.literal('delete-page'),
  pageId: z.string().min(1),
})
const agentProposalSchema = z.object({
  title: z.string().trim().min(1).max(200),
  explanation: z.string().max(4_000).optional(),
  operations: z.array(z.discriminatedUnion('type', [agentUpdateOperationSchema, createOperationSchema, agentDeleteOperationSchema])).min(1).max(200),
})
export type NotebookAgentProposalInput = z.input<typeof agentProposalSchema>
let automationApplyRunning = false

function referencedAssetIds(markdown: string) {
  return new Set([...markdown.matchAll(/\bnotebook-asset:([a-z0-9._:-]+)/gi)].map((match) => match[1]!))
}

function referencedImageTargets(markdown: string) {
  return new Set([...markdown.matchAll(/!\[[^\]\n]*\]\(\s*<?([^)\s>]+)/g)].map((match) => match[1]!))
}

export function validateAutomationMarkdown(markdown: string, baseline = '') {
  if (/<\s*(?:script|iframe|object|embed|link|meta|style|form|input|button|svg|math)\b/i.test(markdown)
    || /\bon[a-z]+\s*=/i.test(markdown)
    || /(?:\]\(\s*<?|(?:href|src)\s*=\s*["']?\s*)(?:javascript|vbscript|data):/i.test(markdown)) {
    throw new Error('AI Markdown 包含脚本、事件处理器或危险 URI')
  }
  if (/<\s*img\b/i.test(markdown)) throw new Error('AI Markdown 不能使用 HTML 图片')
  const baselineImages = referencedImageTargets(baseline)
  for (const target of referencedImageTargets(markdown)) {
    if (!target.toLowerCase().startsWith('notebook-asset:') && !baselineImages.has(target)) {
      throw new Error('AI Markdown 图片只能引用 notebook-asset 资源')
    }
  }
  const beforeAssets = referencedAssetIds(baseline)
  const afterAssets = referencedAssetIds(markdown)
  if ([...afterAssets].some((id) => !beforeAssets.has(id))) throw new Error('AI 不得新增或编造附件资源 ID')
  if ([...beforeAssets].some((id) => !afterAssets.has(id))) throw new Error('AI 不得删除已有附件资源引用')
}

export function validateProposalOperations(operations: z.infer<typeof proposalSchema>['operations']) {
  const existingPageIds = new Set<string>()
  const touchedNotebookIds = new Set<string>()
  const touchedSectionIds = new Set<string>()
  let markdownCharacters = 0
  for (const operation of operations) {
    if (operation.type === 'update-page' || operation.type === 'delete-page') {
      if (existingPageIds.has(operation.pageId)) throw new Error(`同一提案不能多次操作同一页面：${operation.pageId}`)
      existingPageIds.add(operation.pageId)
    } else if (operation.type === 'create-page' && operation.pageId) {
      if (existingPageIds.has(operation.pageId)) throw new Error(`同一提案包含重复页面 ID：${operation.pageId}`)
      existingPageIds.add(operation.pageId)
    } else if (operation.type === 'create-notebook' && operation.notebookId) {
      if (touchedNotebookIds.has(operation.notebookId)) throw new Error(`同一提案包含重复笔记本 ID：${operation.notebookId}`)
      touchedNotebookIds.add(operation.notebookId)
    } else if (operation.type === 'update-notebook' || operation.type === 'delete-notebook') {
      if (touchedNotebookIds.has(operation.notebookId)) throw new Error(`同一提案不能多次操作同一笔记本：${operation.notebookId}`)
      touchedNotebookIds.add(operation.notebookId)
    } else if (operation.type === 'create-section') {
      if (operation.sectionId) {
        if (touchedSectionIds.has(operation.sectionId)) throw new Error(`同一提案包含重复分区 ID：${operation.sectionId}`)
        touchedSectionIds.add(operation.sectionId)
      }
      if (operation.rootPageId) {
        if (existingPageIds.has(operation.rootPageId)) throw new Error(`同一提案包含重复根页面 ID：${operation.rootPageId}`)
        existingPageIds.add(operation.rootPageId)
      }
    } else if (operation.type === 'update-section' || operation.type === 'delete-section') {
      if (touchedSectionIds.has(operation.sectionId)) throw new Error(`同一提案不能多次操作同一分区：${operation.sectionId}`)
      touchedSectionIds.add(operation.sectionId)
    }
    if (operation.type === 'update-page' || operation.type === 'create-page' || operation.type === 'create-section') {
      markdownCharacters += operation.markdown?.length ?? 0
    }
  }
  if (markdownCharacters > MAX_PROPOSAL_MARKDOWN_CHARACTERS) throw new Error('AI 提案正文总量超过 8,000,000 字符限制')
}

export function isPublicAutomationPage(page: Page, publicSectionIds: Set<string>) {
  return !page.deletedAt && !page.locked && Boolean(page.sectionId && publicSectionIds.has(page.sectionId))
}

export function externalProposalView(
  proposal: AutomationProposal,
  accessiblePageIds: Set<string>,
  accessibleNotebookIds?: Set<string>,
  accessibleSectionIds?: Set<string>,
) {
  const containsProtectedPage = proposal.changes.some((change) => change.before && !accessiblePageIds.has(change.before.pageId))
  const containsProtectedContainer = (proposal.containerChanges ?? []).some((change) => {
    if (!change.before) return false
    if (change.type === 'update-notebook' || change.type === 'delete-notebook') {
      return accessibleNotebookIds ? !accessibleNotebookIds.has(change.before.notebookId) : false
    }
    if (change.type === 'update-section' || change.type === 'delete-section') {
      return accessibleSectionIds ? !accessibleSectionIds.has(change.before.sectionId) : false
    }
    return false
  })
  if (!containsProtectedPage && !containsProtectedContainer) return proposal
  const { changes, containerChanges, ...metadata } = proposal
  return { ...metadata, changeCount: changes.length, containerChangeCount: containerChanges?.length ?? 0, redacted: true }
}

export function validateAcceptedStructuralDependencies(
  proposal: AutomationProposal,
  acceptedIds: Set<string>,
  pages: Page[],
) {
  if (proposal.containerChanges?.length && acceptedIds.size !== proposal.changes.length) {
    throw new Error('包含笔记本或目录结构重组的提案需要整批接受，不能只跳过部分页面而留下空目录或孤立节点')
  }
  const acceptedChanges = proposal.changes.filter((change) => acceptedIds.has(change.id))
  for (const change of acceptedChanges) {
    const structural = change.type === 'delete-page' || (change.before && change.before.sectionId !== change.after.sectionId)
    if (!structural) continue
    for (const descendantId of descendantPageIds(pages, change.before?.pageId ?? change.after.pageId)) {
      const dependency = proposal.changes.find((item) => item.after.pageId === descendantId)
      const compatible = change.type === 'delete-page'
        ? dependency?.type === 'delete-page'
        : dependency?.type !== 'delete-page' && dependency?.after.sectionId === change.after.sectionId
      if (!dependency || !acceptedIds.has(dependency.id) || !compatible) {
        throw new Error(`“${change.before?.title ?? change.after.title}”的结构变化必须与全部子页面一起接受`)
      }
    }
  }
}

const GUIDE = `# Notebook Next 外部 AI 修改接口

## 工作方式
1. 先用 GET /v1/notebooks 读取公开笔记本与目录（分区 + 顶层根页面），再用 GET /v1/pages 分页读取页面与待办；需要正文时用 GET /v1/pages/{pageId}。
2. 修改已有页面时必须回传 expectedUpdatedAt。它是乐观并发基线，页面变化后旧提案不能应用。
3. 使用 POST /v1/proposals 提交修改提案（支持页面增删改移，也支持笔记本与目录的新建、改名、归类调整和空目录清理）。接口不会直接改写笔记。
4. 用户进入 Notebook AI 工作区或设置 → AI 与自动化查看完整结构与逐行差异，并批准或拒绝。
5. 批准时，每篇被修改的页面都会先保存手动历史版本，再写入 Markdown 正文并进入正常同步队列。

## 内容规则
- Markdown/GFM 是唯一正文格式；可使用标题、粗体、斜体、链接、代码块、表格、任务列表和引用。
- 图片与附件必须保留 notebook-asset: 资源引用，且原附件所属页面应保持原 pageId（通过 update-page 移动或整理），不得编造、改写或跨页删除资源 ID。
- 双链使用现有 Notebook 引用语法；不应把引用展开后的显示内容写回正文。
- 不得写入 HTML 脚本、javascript: 链接、data: 资源或外部追踪图片。
- 不得修改锁定/隐私笔记本或隐私页面；这些内容不会通过接口返回。
- 整理层级时可使用现有或本提案新建的 notebookId/sectionId/pageId，且不能把页面移动到其自身或后代下面。
- delete-section 仅允许清理在本提案迁移/移入回收站后已无任何存活页面或待办的空分区，并需提供 fallbackSectionId 承接回收站记录；delete-notebook 仅允许清理已无任何存活分区的空笔记本。
- 一次提案最多 200 项操作、每篇 Markdown 最大 2 MB。大批量整理应拆成主题明确的小提案。
- 页面删除只会作为“移到回收站”的红色提案出现，必须在 Notebook 中二次确认，不能永久删除。

## 提案示例
\`\`\`json
{
  "title": "整理项目笔记本与笔记",
  "explanation": "归并分散目录并合并重复笔记",
  "source": "my-ai-agent",
  "operations": [
    {
      "type": "create-notebook",
      "notebookId": "nb-work",
      "name": "工作与研发",
      "emoji": "💼",
      "sortOrder": 0
    },
    {
      "type": "create-section",
      "sectionId": "sec-t6d",
      "rootPageId": "root-t6d",
      "notebookId": "nb-work",
      "name": "三星 T6D 项目",
      "sortOrder": 0
    },
    {
      "type": "update-page",
      "pageId": "页面 UUID",
      "expectedUpdatedAt": "GET 页面时返回的 updatedAt",
      "sectionId": "sec-t6d",
      "parentPageId": "root-t6d",
      "title": "新标题",
      "markdown": "# 新标题\\n\\n整理后的正文"
    },
    {
      "type": "delete-page",
      "pageId": "重复页面 UUID",
      "expectedUpdatedAt": "GET 页面时返回的 updatedAt"
    }
  ]
}
\`\`\`
`

const openApi = {
  openapi: '3.1.0',
  info: { title: 'Notebook Next Local AI Automation API', version: '1.1.0', description: '本机、需 Bearer Token、所有写入先进入用户审阅提案。' },
  servers: [{ url: 'http://127.0.0.1:47831' }],
  security: [{ bearerAuth: [] }],
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
    schemas: {
      UpdatePage: { type: 'object', required: ['type', 'pageId', 'expectedUpdatedAt'], properties: { type: { const: 'update-page' }, pageId: { type: 'string' }, expectedUpdatedAt: { type: 'string', format: 'date-time' }, title: { type: 'string' }, markdown: { type: 'string' }, sectionId: { type: 'string' }, parentPageId: { type: ['string', 'null'] }, sortOrder: { type: 'number' } } },
      CreatePage: { type: 'object', required: ['type', 'sectionId', 'title'], properties: { type: { const: 'create-page' }, pageId: { type: 'string' }, sectionId: { type: 'string' }, parentPageId: { type: ['string', 'null'] }, title: { type: 'string' }, markdown: { type: 'string' }, sortOrder: { type: 'number' } } },
      DeletePage: { type: 'object', required: ['type', 'pageId', 'expectedUpdatedAt'], properties: { type: { const: 'delete-page' }, pageId: { type: 'string' }, expectedUpdatedAt: { type: 'string', format: 'date-time' } } },
      CreateNotebook: { type: 'object', required: ['type', 'name'], properties: { type: { const: 'create-notebook' }, notebookId: { type: 'string' }, name: { type: 'string' }, emoji: { type: 'string' }, color: { type: 'string' }, sortOrder: { type: 'number' } } },
      UpdateNotebook: { type: 'object', required: ['type', 'notebookId'], properties: { type: { const: 'update-notebook' }, notebookId: { type: 'string' }, expectedUpdatedAt: { type: 'string', format: 'date-time' }, name: { type: 'string' }, emoji: { type: 'string' }, color: { type: 'string' }, sortOrder: { type: 'number' } } },
      DeleteNotebook: { type: 'object', required: ['type', 'notebookId'], properties: { type: { const: 'delete-notebook' }, notebookId: { type: 'string' }, expectedUpdatedAt: { type: 'string', format: 'date-time' } } },
      CreateSection: { type: 'object', required: ['type', 'notebookId', 'name'], properties: { type: { const: 'create-section' }, sectionId: { type: 'string' }, rootPageId: { type: 'string' }, notebookId: { type: 'string' }, name: { type: 'string' }, color: { type: 'string' }, sortOrder: { type: 'number' }, markdown: { type: 'string' } } },
      UpdateSection: { type: 'object', required: ['type', 'sectionId'], properties: { type: { const: 'update-section' }, sectionId: { type: 'string' }, expectedUpdatedAt: { type: 'string', format: 'date-time' }, notebookId: { type: 'string' }, name: { type: 'string' }, color: { type: 'string' }, sortOrder: { type: 'number' } } },
      DeleteSection: { type: 'object', required: ['type', 'sectionId', 'fallbackSectionId'], properties: { type: { const: 'delete-section' }, sectionId: { type: 'string' }, fallbackSectionId: { type: 'string' } } },
    },
  },
  paths: {
    '/v1/guide': { get: { summary: '读取 AI 使用规则', responses: { '200': { description: '规则文档' } } } },
    '/v1/openapi.json': { get: { summary: '读取 OpenAPI 规范', responses: { '200': { description: 'OpenAPI' } } } },
    '/v1/notebooks': { get: { summary: '读取全部公开笔记本及其目录（分区与根页面）', responses: { '200': { description: '笔记本与目录结构' } } } },
    '/v1/pages': { get: { summary: '分页读取全部页面与待办，或按标题/正文/分区/类型筛选', parameters: [{ name: 'query', in: 'query', schema: { type: 'string' } }, { name: 'sectionId', in: 'query', schema: { type: 'string' } }, { name: 'kind', in: 'query', schema: { type: 'string', enum: ['document', 'task'] } }, { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 200 } }, { name: 'cursor', in: 'query', schema: { type: 'string' } }], responses: { '200': { description: '页面摘要与 nextCursor' } } } },
    '/v1/pages/{pageId}': { get: { summary: '读取单页 Markdown 与并发版本', parameters: [{ name: 'pageId', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: '页面正文' } } } },
    '/v1/proposals': {
      get: { summary: '列出修改提案', responses: { '200': { description: '提案列表' } } },
      post: { summary: '创建等待用户审阅的修改提案', requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['title', 'operations'], properties: { title: { type: 'string' }, explanation: { type: 'string' }, source: { type: 'string' }, operations: { type: 'array', maxItems: 200, items: { oneOf: [{ $ref: '#/components/schemas/UpdatePage' }, { $ref: '#/components/schemas/CreatePage' }, { $ref: '#/components/schemas/DeletePage' }, { $ref: '#/components/schemas/CreateNotebook' }, { $ref: '#/components/schemas/UpdateNotebook' }, { $ref: '#/components/schemas/DeleteNotebook' }, { $ref: '#/components/schemas/CreateSection' }, { $ref: '#/components/schemas/UpdateSection' }, { $ref: '#/components/schemas/DeleteSection' }] } } } } } } }, responses: { '201': { description: '提案已创建' }, '409': { description: '页面版本已变化' } } },
    },
    '/v1/proposals/{proposalId}': { get: { summary: '读取提案和审阅状态', parameters: [{ name: 'proposalId', in: 'path', required: true, schema: { type: 'string' } }], responses: { '200': { description: '提案详情' } } } },
  },
}

function markdownOf(document: PageDocument | undefined) {
  return document?.markdown ?? (document ? documentToMarkdown(document.tiptapJson) : '')
}

function plainText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(plainText).join(' ')
  if (!value || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  return [record.text, record.content].map(plainText).filter(Boolean).join(' ')
}

export function prepareProposalDocument(markdown: string) {
  if (markdown.length >= LARGE_DOCUMENT_CHARACTERS) {
    return {
      tiptapJson: { type: 'doc', content: [] } as Record<string, unknown>,
      preview: markdownToPlainText(markdown.slice(0, 4096)).slice(0, 240),
    }
  }
  const editor = markdownToDocument(markdown)
  return {
    tiptapJson: editor,
    preview: plainText(editor).replace(/\s+/g, ' ').trim().slice(0, 240),
  }
}

async function publicWorkspace() {
  const allNotebooks = await automationRepository.listNotebooks(WORKSPACE_ID)
  const notebooks = allNotebooks.filter((item) => !item.locked && !item.deletedAt)
  const notebookIds = new Set(notebooks.map((item) => item.id))
  const allSections = (await Promise.all(allNotebooks.map((item) => automationRepository.listSections(item.id)))).flat()
  const sections = allSections.filter((item) => notebookIds.has(item.notebookId) && !item.deletedAt)
  const sectionIds = new Set(sections.map((item) => item.id))
  const allPages: Page[] = []
  let cursor: string | undefined
  do {
    const batch = await automationRepository.listPages({ workspaceId: WORKSPACE_ID, includeDeleted: true, limit: 500, cursor })
    allPages.push(...batch.items)
    cursor = batch.nextCursor
  } while (cursor)
  const pagesInPublicSections = allPages.filter((page) => !page.deletedAt && Boolean(page.sectionId && sectionIds.has(page.sectionId)))
  const visiblePages = pagesInPublicSections.filter((page) => isPublicAutomationPage(page, sectionIds))
  return {
    notebooks,
    notebookIds,
    allNotebookIds: new Set(allNotebooks.map((item) => item.id)),
    sections,
    sectionIds,
    allSectionIds: new Set(allSections.map((item) => item.id)),
    pages: visiblePages,
    pageIds: new Set(visiblePages.map((page) => page.id)),
    allPageIds: new Set(allPages.map((page) => page.id)),
    protectedPageIds: new Set(pagesInPublicSections.filter((page) => page.locked).map((page) => page.id)),
    pagesInPublicSections,
  }
}

function assertValidParent(pageId: string | undefined, sectionId: string, parentPageId: string | undefined, pages: Page[]) {
  if (!parentPageId) return
  const parent = pages.find((page) => page.id === parentPageId)
  if (!parent || parent.sectionId !== sectionId) throw new Error(`目标父页面不存在或不在同一分区：${parentPageId}`)
  if (parent.kind === 'task') throw new Error(`不能把页面挂在待办事项下面：${parent.title}`)
  const byId = new Map(pages.map((page) => [page.id, page]))
  let cursor: Page | undefined = parent
  const seen = new Set<string>()
  while (cursor) {
    if (cursor.id === pageId) throw new Error('不能把页面移动到它自身或后代下面')
    if (seen.has(cursor.id)) throw new Error('现有页面层级包含循环，已拒绝继续修改')
    seen.add(cursor.id)
    cursor = cursor.parentPageId ? byId.get(cursor.parentPageId) : undefined
  }
}

function descendantPageIds(pages: Page[], pageId: string) {
  const children = new Map<string, string[]>()
  for (const page of pages) {
    if (!page.parentPageId) continue
    const values = children.get(page.parentPageId) ?? []
    values.push(page.id)
    children.set(page.parentPageId, values)
  }
  const result: string[] = []
  const queue = [...(children.get(pageId) ?? [])]
  const seen = new Set<string>()
  while (queue.length) {
    const id = queue.shift()!
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
    queue.push(...(children.get(id) ?? []))
  }
  return result
}

function proposalTopology(pages: Page[], changes: AutomationProposalChange[]) {
  const result = new Map(pages.map((page) => [page.id, page]))
  for (const change of changes) {
    if (change.type === 'delete-page' || change.after.deletedAt) {
      result.delete(change.after.pageId)
      continue
    }
    const current = result.get(change.after.pageId)
    result.set(change.after.pageId, {
      ...(current ?? {
        id: change.after.pageId,
        workspaceId: WORKSPACE_ID,
        kind: change.after.kind ?? 'document',
        preview: '',
        favorite: false,
        createdAt: change.after.updatedAt,
        syncStatus: 'pending' as const,
      }),
      title: change.after.title,
      sectionId: change.after.sectionId,
      parentPageId: change.after.parentPageId,
      sortOrder: change.after.sortOrder,
      updatedAt: change.after.updatedAt,
    })
  }
  return [...result.values()]
}

function containerTopology(
  notebooks: Notebook[],
  sections: Section[],
  containerChanges: AutomationProposalContainerChange[] | undefined,
) {
  const notebookMap = new Map(notebooks.map((item) => [item.id, item]))
  const sectionMap = new Map(sections.map((item) => [item.id, item]))
  const deletedSectionFallbacks = new Map<string, string>()
  const deletedNotebookIds = new Set<string>()
  for (const change of containerChanges ?? []) {
    if (change.type === 'create-notebook' || change.type === 'update-notebook') {
      const existing = notebookMap.get(change.after.notebookId)
      notebookMap.set(change.after.notebookId, {
        id: change.after.notebookId,
        workspaceId: existing?.workspaceId ?? WORKSPACE_ID,
        name: change.after.name,
        emoji: change.after.emoji ?? existing?.emoji,
        color: change.after.color ?? existing?.color,
        sortOrder: change.after.sortOrder,
        createdAt: existing?.createdAt ?? change.after.updatedAt,
        updatedAt: change.after.updatedAt,
      })
    } else if (change.type === 'delete-notebook') {
      notebookMap.delete(change.after.notebookId)
      deletedNotebookIds.add(change.after.notebookId)
    } else if (change.type === 'create-section' || change.type === 'update-section') {
      const existing = sectionMap.get(change.after.sectionId)
      sectionMap.set(change.after.sectionId, {
        id: change.after.sectionId,
        notebookId: change.after.notebookId,
        name: change.after.name,
        color: change.after.color ?? existing?.color ?? '#7c3aed',
        sortOrder: change.after.sortOrder,
        createdAt: existing?.createdAt ?? change.after.updatedAt,
        updatedAt: change.after.updatedAt,
      })
    } else if (change.type === 'delete-section') {
      sectionMap.delete(change.after.sectionId)
      if (change.after.fallbackSectionId) deletedSectionFallbacks.set(change.after.sectionId, change.after.fallbackSectionId)
    }
  }
  return {
    finalNotebooks: [...notebookMap.values()],
    finalNotebookIds: new Set(notebookMap.keys()),
    finalSections: [...sectionMap.values()],
    finalSectionIds: new Set(sectionMap.keys()),
    deletedSectionFallbacks,
    deletedNotebookIds,
  }
}

async function handleRequest(operation: string, payload: unknown) {
  if (operation === 'guide') return { format: 'markdown', content: GUIDE }
  if (operation === 'openapi') return openApi
  if (operation === 'list-notebooks') {
    const workspace = await publicWorkspace()
    return {
      items: workspace.notebooks.map((notebook) => ({
        id: notebook.id,
        name: notebook.name,
        emoji: notebook.emoji,
        color: notebook.color,
        sortOrder: notebook.sortOrder,
        updatedAt: notebook.updatedAt,
        sections: workspace.sections
          .filter((section) => section.notebookId === notebook.id)
          .map((section) => {
            const sectionPages = workspace.pages.filter((page) => page.sectionId === section.id)
            const rootPage = sectionPages.find((page) => notebookRootSectionId(page) === section.id)
            return {
              id: section.id,
              name: section.name,
              color: section.color,
              sortOrder: section.sortOrder,
              updatedAt: section.updatedAt,
              rootPageId: rootPage?.id,
              documentCount: sectionPages.filter((page) => page.kind !== 'task').length,
              taskCount: sectionPages.filter((page) => page.kind === 'task').length,
            }
          }),
      })),
    }
  }
  if (operation === 'list-pages') {
    const value = z.object({
      query: z.string().default(''),
      limit: z.number().finite().default(100),
      cursor: z.string().optional(),
      sectionId: z.string().optional(),
      kind: z.enum(['document', 'task']).optional(),
    }).parse(payload)
    const limit = Math.max(1, Math.min(200, Math.round(value.limit)))
    const workspace = await publicWorkspace()
    const offset = Math.max(0, Number.parseInt(value.cursor ?? '0', 10) || 0)
    let candidates = value.query.trim()
      ? (await automationRepository.searchWorkspace(WORKSPACE_ID, value.query, offset + limit + 200)).filter((page) => workspace.pageIds.has(page.id))
      : workspace.pages
    if (value.sectionId) candidates = candidates.filter((page) => page.sectionId === value.sectionId)
    if (value.kind) candidates = candidates.filter((page) => page.kind === value.kind)
    const visible = candidates.slice(offset, offset + limit)
    return {
      items: await Promise.all(visible.map(async (page) => {
        const document = await automationRepository.getPageDocument(page.id)
        return {
          id: page.id,
          title: page.title,
          kind: page.kind,
          preview: page.preview,
          sectionId: page.sectionId,
          parentPageId: page.parentPageId,
          sortOrder: page.sortOrder,
          notebookRootSectionId: notebookRootSectionId(page),
          updatedAt: page.updatedAt,
          markdownBytes: new TextEncoder().encode(markdownOf(document)).byteLength,
        }
      })),
      nextCursor: offset + limit < candidates.length ? String(offset + limit) : undefined,
    }
  }
  if (operation === 'get-page') {
    const { pageId } = z.object({ pageId: z.string().min(1) }).parse(payload)
    const [{ pageIds }, page, document] = await Promise.all([publicWorkspace(), automationRepository.getPage(pageId), automationRepository.getPageDocument(pageId)])
    if (!page || !pageIds.has(page.id)) throw Object.assign(new Error('页面不存在或不可由外部 AI 访问'), { code: 'not_found' })
    return {
      id: page.id,
      title: page.title,
      kind: page.kind,
      markdown: markdownOf(document),
      sectionId: page.sectionId,
      parentPageId: page.parentPageId,
      sortOrder: page.sortOrder,
      notebookRootSectionId: notebookRootSectionId(page),
      updatedAt: page.updatedAt,
    }
  }
  if (operation === 'create-proposal') {
    const value = proposalSchema.parse(payload)
    validateProposalOperations(value.operations)
    const {
      notebooks,
      notebookIds,
      allNotebookIds,
      sections,
      sectionIds,
      allSectionIds,
      pages,
      pageIds,
      allPageIds,
      pagesInPublicSections,
      protectedPageIds,
    } = await publicWorkspace()
    const now = new Date().toISOString()
    const containerChanges: AutomationProposalContainerChange[] = []
    const changes: AutomationProposalChange[] = []
    const explicitPageIds = new Set(value.operations.flatMap((item) => (
      item.type === 'update-page' || item.type === 'delete-page' ? [item.pageId] : []
    )))

    // Pass 1: Notebook & Section container operations
    for (const item of value.operations) {
      if (item.type === 'create-notebook') {
        const notebookId = item.notebookId ?? crypto.randomUUID()
        if (allNotebookIds.has(notebookId)) throw new Error(`笔记本 ID 已存在：${notebookId}`)
        containerChanges.push({
          id: crypto.randomUUID(),
          type: 'create-notebook',
          after: {
            notebookId,
            name: item.name.trim(),
            emoji: item.emoji ?? '📒',
            color: item.color,
            sortOrder: item.sortOrder ?? notebooks.length + containerChanges.length,
            updatedAt: now,
          },
        })
      } else if (item.type === 'update-notebook') {
        const current = notebooks.find((notebook) => notebook.id === item.notebookId)
        if (!current || !notebookIds.has(current.id)) throw Object.assign(new Error(`笔记本不存在或属于隐私空间：${item.notebookId}`), { code: 'not_found' })
        if (item.expectedUpdatedAt && current.updatedAt !== item.expectedUpdatedAt) throw Object.assign(new Error(`笔记本已变化：${current.name}`), { code: 'stale' })
        const before = { notebookId: current.id, name: current.name, emoji: current.emoji, color: current.color, sortOrder: current.sortOrder, updatedAt: current.updatedAt }
        containerChanges.push({
          id: crypto.randomUUID(),
          type: 'update-notebook',
          before,
          after: {
            ...before,
            name: item.name?.trim() || before.name,
            emoji: item.emoji ?? before.emoji,
            color: item.color ?? before.color,
            sortOrder: item.sortOrder ?? before.sortOrder,
            updatedAt: now,
          },
        })
      } else if (item.type === 'delete-notebook') {
        const current = notebooks.find((notebook) => notebook.id === item.notebookId)
        if (!current || !notebookIds.has(current.id)) throw Object.assign(new Error(`笔记本不存在或不可删除：${item.notebookId}`), { code: 'not_found' })
        if (item.expectedUpdatedAt && current.updatedAt !== item.expectedUpdatedAt) throw Object.assign(new Error(`笔记本已变化：${current.name}`), { code: 'stale' })
        const before = { notebookId: current.id, name: current.name, emoji: current.emoji, color: current.color, sortOrder: current.sortOrder, updatedAt: current.updatedAt }
        containerChanges.push({ id: crypto.randomUUID(), type: 'delete-notebook', before, after: { ...before, deletedAt: now, updatedAt: now } })
      } else if (item.type === 'create-section') {
        const sectionId = item.sectionId ?? crypto.randomUUID()
        const rootPageId = item.rootPageId ?? crypto.randomUUID()
        if (allSectionIds.has(sectionId)) throw new Error(`分区 ID 已存在：${sectionId}`)
        if (allPageIds.has(rootPageId)) throw new Error(`根页面 ID 已存在：${rootPageId}`)
        validateAutomationMarkdown(item.markdown)
        const sortOrder = item.sortOrder ?? sections.length + containerChanges.length
        containerChanges.push({
          id: crypto.randomUUID(),
          type: 'create-section',
          after: {
            sectionId,
            notebookId: item.notebookId,
            name: item.name.trim(),
            color: item.color ?? '#7c3aed',
            sortOrder,
            updatedAt: now,
          },
        })
        changes.push({
          id: crypto.randomUUID(),
          type: 'create-page',
          after: {
            pageId: rootPageId,
            title: item.name.trim(),
            markdown: item.markdown,
            kind: 'document',
            sectionId,
            parentPageId: undefined,
            sortOrder: sortOrder * 1000,
            notebookRootSectionId: sectionId,
            updatedAt: now,
          },
        })
      } else if (item.type === 'update-section') {
        const current = sections.find((section) => section.id === item.sectionId)
        if (!current || !sectionIds.has(current.id)) throw Object.assign(new Error(`分区不存在或属于隐私笔记本：${item.sectionId}`), { code: 'not_found' })
        if (item.expectedUpdatedAt && current.updatedAt !== item.expectedUpdatedAt) throw Object.assign(new Error(`分区已变化：${current.name}`), { code: 'stale' })
        const before = { sectionId: current.id, notebookId: current.notebookId, name: current.name, color: current.color, sortOrder: current.sortOrder, updatedAt: current.updatedAt }
        const nextName = item.name?.trim() || before.name
        containerChanges.push({
          id: crypto.randomUUID(),
          type: 'update-section',
          before,
          after: {
            ...before,
            notebookId: item.notebookId ?? before.notebookId,
            name: nextName,
            color: item.color ?? before.color,
            sortOrder: item.sortOrder ?? before.sortOrder,
            updatedAt: now,
          },
        })
        if (nextName !== before.name) {
          const rootPage = pages.find((page) => notebookRootSectionId(page) === current.id)
          if (rootPage && !explicitPageIds.has(rootPage.id)) {
            const document = await automationRepository.getPageDocument(rootPage.id)
            const rootBefore = {
              pageId: rootPage.id,
              title: rootPage.title,
              markdown: markdownOf(document),
              kind: rootPage.kind,
              sectionId: rootPage.sectionId,
              parentPageId: rootPage.parentPageId,
              sortOrder: rootPage.sortOrder,
              notebookRootSectionId: current.id,
              updatedAt: rootPage.updatedAt,
            }
            changes.push({
              id: crypto.randomUUID(),
              type: 'update-page',
              before: rootBefore,
              after: { ...rootBefore, title: nextName, updatedAt: now },
            })
            explicitPageIds.add(rootPage.id)
          }
        }
      } else if (item.type === 'delete-section') {
        const current = sections.find((section) => section.id === item.sectionId)
        if (!current || !sectionIds.has(current.id)) throw Object.assign(new Error(`分区不存在或不可移除：${item.sectionId}`), { code: 'not_found' })
        if (item.fallbackSectionId === item.sectionId) throw new Error('被移除分区的 fallbackSectionId 不能指向自身')
        const protectedInSection = pagesInPublicSections.filter((page) => page.sectionId === current.id && protectedPageIds.has(page.id))
        if (protectedInSection.length) throw new Error(`分区“${current.name}”包含锁定页面，不能移除`)
        const before = { sectionId: current.id, notebookId: current.notebookId, name: current.name, color: current.color, sortOrder: current.sortOrder, updatedAt: current.updatedAt }
        containerChanges.push({
          id: crypto.randomUUID(),
          type: 'delete-section',
          before,
          after: { ...before, fallbackSectionId: item.fallbackSectionId, deletedAt: now, updatedAt: now },
        })
      }
    }

    const { finalNotebookIds, finalSections, finalSectionIds, deletedSectionFallbacks } = containerTopology(notebooks, sections, containerChanges)
    for (const section of finalSections) {
      if (!finalNotebookIds.has(section.notebookId)) {
        throw new Error(`分区“${section.name}”指向的笔记本不存在或已被删除：${section.notebookId}`)
      }
    }
    for (const [removedSectionId, fallbackSectionId] of deletedSectionFallbacks) {
      if (!finalSectionIds.has(fallbackSectionId)) {
        throw new Error(`移除分区 ${removedSectionId} 的 fallbackSectionId 无效或已被删除：${fallbackSectionId}`)
      }
    }

    // Pass 2: Page operations
    for (const item of value.operations) {
      if (item.type === 'update-page') {
        const [page, document] = await Promise.all([automationRepository.getPage(item.pageId), automationRepository.getPageDocument(item.pageId)])
        if (!page || !pageIds.has(page.id)) throw Object.assign(new Error(`页面不可修改：${item.pageId}`), { code: 'not_found' })
        if (page.updatedAt !== item.expectedUpdatedAt) throw Object.assign(new Error(`页面已变化，请重新读取后生成提案：${page.title}`), { code: 'stale' })
        if (item.sectionId && !finalSectionIds.has(item.sectionId)) throw new Error(`目标分区不存在、已删除或属于隐私笔记本：${item.sectionId}`)
        const targetSectionId = item.sectionId ?? page.sectionId
        const targetParentId = item.parentPageId === undefined ? page.parentPageId : item.parentPageId ?? undefined
        const existingRootMarker = notebookRootSectionId(page)
        const before = {
          pageId: page.id,
          title: page.title,
          markdown: markdownOf(document),
          kind: page.kind,
          sectionId: page.sectionId,
          parentPageId: page.parentPageId,
          sortOrder: page.sortOrder,
          notebookRootSectionId: existingRootMarker,
          updatedAt: page.updatedAt,
        }
        if (item.markdown !== undefined) validateAutomationMarkdown(item.markdown, before.markdown)
        if ((item.sectionId && item.sectionId !== page.sectionId) || item.parentPageId !== undefined) {
          const protectedDescendants = descendantPageIds(pagesInPublicSections, page.id).filter((id) => protectedPageIds.has(id))
          if (protectedDescendants.length) throw new Error('页面包含锁定子页，AI 不能移动它的层级或分区')
        }
        const retainsRootMarker = Boolean(existingRootMarker && targetSectionId === existingRootMarker && !targetParentId)
        const nextTitle = item.title?.trim() || before.title
        changes.push({
          id: crypto.randomUUID(),
          type: 'update-page',
          before,
          after: {
            ...before,
            title: nextTitle,
            markdown: item.markdown ?? before.markdown,
            sectionId: targetSectionId,
            parentPageId: targetParentId,
            sortOrder: item.sortOrder ?? before.sortOrder,
            notebookRootSectionId: retainsRootMarker ? existingRootMarker : undefined,
            updatedAt: now,
          },
        })
        if (retainsRootMarker && nextTitle !== before.title && existingRootMarker && !containerChanges.some((c) => 'sectionId' in c.after && c.after.sectionId === existingRootMarker)) {
          const section = sections.find((candidate) => candidate.id === existingRootMarker)
          if (section) {
            const secBefore = { sectionId: section.id, notebookId: section.notebookId, name: section.name, color: section.color, sortOrder: section.sortOrder, updatedAt: section.updatedAt }
            containerChanges.push({ id: crypto.randomUUID(), type: 'update-section', before: secBefore, after: { ...secBefore, name: nextTitle, updatedAt: now } })
          }
        }
      } else if (item.type === 'create-page') {
        const createdPageId = item.pageId ?? crypto.randomUUID()
        if (allPageIds.has(createdPageId)) throw new Error(`页面 ID 已存在：${createdPageId}`)
        if (!finalSectionIds.has(item.sectionId)) throw new Error(`目标分区不存在、已删除或属于隐私笔记本：${item.sectionId}`)
        validateAutomationMarkdown(item.markdown)
        changes.push({
          id: crypto.randomUUID(),
          type: 'create-page',
          after: {
            pageId: createdPageId,
            title: item.title.trim(),
            markdown: item.markdown,
            kind: 'document',
            sectionId: item.sectionId,
            parentPageId: item.parentPageId ?? undefined,
            sortOrder: item.sortOrder,
            updatedAt: now,
          },
        })
      } else if (item.type === 'delete-page') {
        const [page, document] = await Promise.all([automationRepository.getPage(item.pageId), automationRepository.getPageDocument(item.pageId)])
        if (!page || !pageIds.has(page.id)) throw Object.assign(new Error(`页面不可删除：${item.pageId}`), { code: 'not_found' })
        if (page.updatedAt !== item.expectedUpdatedAt) throw Object.assign(new Error(`页面已变化，请重新读取后生成提案：${page.title}`), { code: 'stale' })
        const protectedDescendants = descendantPageIds(pagesInPublicSections, page.id).filter((id) => protectedPageIds.has(id))
        if (protectedDescendants.length) throw new Error('页面包含锁定子页，AI 不能将其移到回收站')
        const before = {
          pageId: page.id,
          title: page.title,
          markdown: markdownOf(document),
          kind: page.kind,
          sectionId: page.sectionId,
          parentPageId: page.parentPageId,
          sortOrder: page.sortOrder,
          notebookRootSectionId: notebookRootSectionId(page),
          updatedAt: page.updatedAt,
        }
        changes.push({
          id: crypto.randomUUID(),
          type: 'delete-page',
          before,
          after: { ...before, deletedAt: now, updatedAt: now },
        })
      }
    }

    // Moving a parent across sections is one tree operation. Expand all
    // implicit descendant moves into explicit proposal changes so users can
    // see the complete impact before approval and the apply step cannot leave
    // children behind in the old section.
    const explicitChangeCount = changes.length
    for (let changeIndex = 0; changeIndex < explicitChangeCount; changeIndex += 1) {
      const change = changes[changeIndex]!
      if (change.type === 'delete-page') {
        for (const descendantId of descendantPageIds(pages, change.before?.pageId ?? change.after.pageId)) {
          if (explicitPageIds.has(descendantId) || changes.some((item) => item.after.pageId === descendantId)) continue
          const descendant = pages.find((page) => page.id === descendantId)
          if (!descendant) continue
          const document = await automationRepository.getPageDocument(descendant.id)
          const before = {
            pageId: descendant.id,
            title: descendant.title,
            markdown: markdownOf(document),
            kind: descendant.kind,
            sectionId: descendant.sectionId,
            parentPageId: descendant.parentPageId,
            sortOrder: descendant.sortOrder,
            notebookRootSectionId: notebookRootSectionId(descendant),
            updatedAt: descendant.updatedAt,
          }
          changes.push({ id: crypto.randomUUID(), type: 'delete-page', before, after: { ...before, deletedAt: now, updatedAt: now } })
        }
        continue
      }
      if (!change.before || change.before.sectionId === change.after.sectionId) continue
      for (const descendantId of descendantPageIds(pages, change.before.pageId)) {
        if (explicitPageIds.has(descendantId) || changes.some((item) => item.after.pageId === descendantId)) continue
        const descendant = pages.find((page) => page.id === descendantId)
        if (!descendant) continue
        const document = await automationRepository.getPageDocument(descendant.id)
        const before = {
          pageId: descendant.id,
          title: descendant.title,
          markdown: markdownOf(document),
          kind: descendant.kind,
          sectionId: descendant.sectionId,
          parentPageId: descendant.parentPageId,
          sortOrder: descendant.sortOrder,
          notebookRootSectionId: notebookRootSectionId(descendant),
          updatedAt: descendant.updatedAt,
        }
        changes.push({
          id: crypto.randomUUID(),
          type: 'update-page',
          before,
          after: { ...before, sectionId: change.after.sectionId, notebookRootSectionId: undefined, updatedAt: now },
        })
      }
    }

    const finalContainerState = containerTopology(notebooks, sections, containerChanges)
    const finalPages = proposalTopology(pages, changes)
    for (const change of changes) {
      if (change.type === 'delete-page') continue
      if (!change.after.sectionId || !finalContainerState.finalSectionIds.has(change.after.sectionId)) {
        throw new Error(`页面目标分区不存在或已被移除：${change.after.title}`)
      }
      assertValidParent(change.before?.pageId, change.after.sectionId, change.after.parentPageId, finalPages)
    }
    for (const [removedSectionId] of finalContainerState.deletedSectionFallbacks) {
      const remaining = finalPages.filter((page) => page.sectionId === removedSectionId)
      if (remaining.length) {
        const sample = remaining.slice(0, 3).map((page) => `“${page.title || page.id}”(${page.kind})`).join('、')
        throw new Error(`不能移除非空分区 ${removedSectionId}，仍有 ${remaining.length} 项未迁移（如 ${sample}）`)
      }
    }
    for (const removedNotebookId of finalContainerState.deletedNotebookIds) {
      const remainingSections = finalContainerState.finalSections.filter((section) => section.notebookId === removedNotebookId)
      if (remainingSections.length) {
        throw new Error(`不能移除非空笔记本 ${removedNotebookId}，仍有 ${remainingSections.length} 个目录未迁移`)
      }
    }

    const proposal: AutomationProposal = {
      id: crypto.randomUUID(),
      workspaceId: WORKSPACE_ID,
      title: value.title,
      explanation: value.explanation,
      source: value.source,
      status: 'pending',
      changes,
      ...(containerChanges.length ? { containerChanges } : {}),
      createdAt: now,
    }
    await automationRepository.saveAutomationProposal(proposal)
    recordDiagnosticEvent({ level: 'info', category: 'automation', action: 'proposal-create', status: 'success', message: `${changes.length} 页 / ${containerChanges.length} 目录 · ${value.source}` })
    return {
      id: proposal.id,
      status: proposal.status,
      changeCount: changes.length,
      containerChangeCount: containerChanges.length,
      review: '请在 Notebook AI 工作区或设置 → AI 与自动化中审阅差异',
    }
  }
  if (operation === 'list-proposals') {
    const proposals = await automationRepository.listAutomationProposals(WORKSPACE_ID)
    return { items: proposals.map(({ changes, containerChanges, ...proposal }) => ({ ...proposal, changeCount: changes.length, containerChangeCount: containerChanges?.length ?? 0 })) }
  }
  if (operation === 'get-proposal') {
    const { proposalId } = z.object({ proposalId: z.string().min(1) }).parse(payload)
    const proposal = await automationRepository.getAutomationProposal(proposalId)
    if (!proposal) throw Object.assign(new Error('提案不存在'), { code: 'not_found' })
    const { pageIds, notebookIds, sectionIds } = await publicWorkspace()
    return externalProposalView(proposal, pageIds, notebookIds, sectionIds)
  }
  throw new Error(`不支持的自动化操作：${operation}`)
}

export function useAutomationBridge(onApplied: () => Promise<void>) {
  const [proposals, setProposals] = useState<AutomationProposal[]>([])
  const refresh = useCallback(async () => setProposals(await automationRepository.listAutomationProposals(WORKSPACE_ID)), [])

  useEffect(() => {
    void refresh()
    const automation = window.notebookDesktop?.automation
    if (!automation) return
    return automation.onRequest((request) => {
      void handleRequest(request.operation, request.payload).then(
        (result) => {
          automation.respond({ id: request.id, ok: true, result })
          if (request.operation === 'create-proposal') void refresh()
        },
        (error: unknown) => automation.respond({ id: request.id, ok: false, error: { code: (error as { code?: string }).code ?? (error instanceof z.ZodError ? 'validation_error' : 'request_error'), message: error instanceof z.ZodError ? error.issues.map((issue) => issue.message).join('；') : error instanceof Error ? error.message : '自动化请求失败' } }),
      )
    })
  }, [refresh])

  const reject = useCallback(async (proposalId: string) => {
    await automationRepository.updateAutomationProposalStatus(proposalId, 'rejected')
    await refresh()
    recordDiagnosticEvent({ level: 'info', category: 'automation', action: 'proposal-reject', status: 'success' })
  }, [refresh])

  const create = useCallback(async (payload: unknown) => {
    const result = await handleRequest('create-proposal', payload) as { id: string }
    await refresh()
    return result.id
  }, [refresh])

  const createWriteback = useCallback(async (input: { pageId: string; markdown: string; title: string; explanation?: string }) => {
    const page = await handleRequest('get-page', { pageId: input.pageId }) as { id: string; updatedAt: string }
    return create({
      title: input.title,
      explanation: input.explanation,
      source: 'notebook-ai',
      operations: [{ type: 'update-page', pageId: page.id, expectedUpdatedAt: page.updatedAt, markdown: input.markdown }],
    })
  }, [create])

  const createAgentProposal = useCallback(async (input: NotebookAgentProposalInput) => {
    const value = agentProposalSchema.parse(input)
    const operations = await Promise.all(value.operations.map(async (operation) => {
      if (operation.type === 'create-page') return operation
      const page = await handleRequest('get-page', { pageId: operation.pageId }) as { id: string; updatedAt: string }
      return { ...operation, pageId: page.id, expectedUpdatedAt: page.updatedAt }
    }))
    return create({
      title: value.title,
      explanation: value.explanation,
      source: 'notebook-ai-agent',
      operations,
    })
  }, [create])

  const apply = useCallback(async (proposalId: string, acceptedChangeIds?: string[]) => {
    if (automationApplyRunning) throw new Error('已有 AI 修改正在应用，请稍后再试')
    automationApplyRunning = true
    try {
      const proposal = await automationRepository.getAutomationProposal(proposalId)
      if (!proposal || proposal.status !== 'pending') throw new Error('提案不存在或已经审阅')
      const acceptedIds = new Set(acceptedChangeIds ?? proposal.changes.map((change) => change.id))
      const acceptedChanges = proposal.changes.filter((change) => acceptedIds.has(change.id))
      const containerChanges = proposal.containerChanges ?? []
      if (!acceptedChanges.length && !containerChanges.length) throw new Error('至少需要接受一项 AI 修改')
      const { notebooks, notebookIds, allNotebookIds, sections, sectionIds, allSectionIds, pages, allPageIds } = await publicWorkspace()
      validateAcceptedStructuralDependencies(proposal, acceptedIds, pages)
      const now = new Date().toISOString()

      // Validate container changes against live workspace
      for (const containerChange of containerChanges) {
        if (containerChange.type === 'create-notebook') {
          if (allNotebookIds.has(containerChange.after.notebookId)) throw new Error(`笔记本 ID 已存在：${containerChange.after.notebookId}`)
        } else if (containerChange.type === 'update-notebook' || containerChange.type === 'delete-notebook') {
          const current = notebooks.find((item) => item.id === containerChange.after.notebookId)
          if (!current || !notebookIds.has(current.id)) throw new Error(`目标笔记本不存在或属于隐私空间：${containerChange.after.name}`)
          if (containerChange.before?.updatedAt && current.updatedAt !== containerChange.before.updatedAt) {
            await automationRepository.updateAutomationProposalStatus(proposal.id, 'stale')
            await refresh()
            throw new Error(`笔记本“${containerChange.before.name}”在提案生成后已变化，请让 AI 重新读取并提交`)
          }
        } else if (containerChange.type === 'create-section') {
          if (allSectionIds.has(containerChange.after.sectionId)) throw new Error(`分区 ID 已存在：${containerChange.after.sectionId}`)
        } else if (containerChange.type === 'update-section' || containerChange.type === 'delete-section') {
          const current = sections.find((item) => item.id === containerChange.after.sectionId)
          if (!current || !sectionIds.has(current.id)) throw new Error(`目标分区不存在或属于隐私空间：${containerChange.after.name}`)
          if (containerChange.before?.updatedAt && current.updatedAt !== containerChange.before.updatedAt) {
            await automationRepository.updateAutomationProposalStatus(proposal.id, 'stale')
            await refresh()
            throw new Error(`分区“${containerChange.before.name}”在提案生成后已变化，请让 AI 重新读取并提交`)
          }
        }
      }

      const finalContainerState = containerTopology(notebooks, sections, containerChanges)
      for (const section of finalContainerState.finalSections) {
        if (!finalContainerState.finalNotebookIds.has(section.notebookId)) {
          throw new Error(`分区“${section.name}”的目标笔记本不存在`)
        }
      }
      for (const [, fallbackSectionId] of finalContainerState.deletedSectionFallbacks) {
        if (!finalContainerState.finalSectionIds.has(fallbackSectionId)) {
          throw new Error(`分区清理的 fallbackSectionId 已不存在：${fallbackSectionId}`)
        }
      }

      const finalPages = proposalTopology(pages, acceptedChanges)
      for (const change of acceptedChanges) {
        if (change.type === 'delete-page') {
          if (!change.before) throw new Error(`删除提案缺少原始页面：${change.after.title}`)
        } else {
          if (!change.before && allPageIds.has(change.after.pageId)) throw new Error(`新建页面 ID 已冲突：${change.after.pageId}`)
          if (!change.after.sectionId || !finalContainerState.finalSectionIds.has(change.after.sectionId)) {
            throw new Error(`目标分区已经不存在：${change.after.title}`)
          }
          safeTitle.parse(change.after.title)
          if (!change.before || change.after.markdown !== change.before.markdown) {
            validateAutomationMarkdown(change.after.markdown, change.before?.markdown ?? '')
          }
          assertValidParent(change.before?.pageId, change.after.sectionId, change.after.parentPageId, finalPages)
        }
        if (!change.before) continue
        const current = await automationRepository.getPage(change.before.pageId)
        if (!current || current.updatedAt !== change.before.updatedAt) {
          await automationRepository.updateAutomationProposalStatus(proposal.id, 'stale')
          await refresh()
          throw new Error(`“${change.before.title}”在提案生成后已变化，请让 AI 重新读取并提交`)
        }
      }

      for (const [removedSectionId] of finalContainerState.deletedSectionFallbacks) {
        if (finalPages.some((page) => page.sectionId === removedSectionId)) {
          throw new Error(`分区 ${removedSectionId} 仍有存活页面或待办，无法清理`)
        }
      }
      for (const removedNotebookId of finalContainerState.deletedNotebookIds) {
        if (finalContainerState.finalSections.some((section) => section.notebookId === removedNotebookId)) {
          throw new Error(`笔记本 ${removedNotebookId} 仍有存活目录，无法清理`)
        }
      }

      const notebooksToSave: Notebook[] = []
      const notebooksToDelete: string[] = []
      const sectionsToSaveMap = new Map<string, Section>()
      const sectionsToDelete: Array<{ sectionId: string; fallbackSectionId: string }> = []

      for (const containerChange of containerChanges) {
        if (containerChange.type === 'create-notebook') {
          notebooksToSave.push({
            id: containerChange.after.notebookId,
            workspaceId: WORKSPACE_ID,
            name: containerChange.after.name,
            emoji: containerChange.after.emoji ?? '📒',
            color: containerChange.after.color,
            sortOrder: containerChange.after.sortOrder,
            createdAt: now,
            updatedAt: now,
          })
        } else if (containerChange.type === 'update-notebook') {
          const current = notebooks.find((item) => item.id === containerChange.after.notebookId)!
          notebooksToSave.push({
            ...current,
            name: containerChange.after.name,
            emoji: containerChange.after.emoji ?? current.emoji,
            color: containerChange.after.color ?? current.color,
            sortOrder: containerChange.after.sortOrder,
            updatedAt: now,
          })
        } else if (containerChange.type === 'delete-notebook') {
          notebooksToDelete.push(containerChange.after.notebookId)
        } else if (containerChange.type === 'create-section') {
          sectionsToSaveMap.set(containerChange.after.sectionId, {
            id: containerChange.after.sectionId,
            notebookId: containerChange.after.notebookId,
            name: containerChange.after.name,
            color: containerChange.after.color ?? '#7c3aed',
            sortOrder: containerChange.after.sortOrder,
            createdAt: now,
            updatedAt: now,
          })
        } else if (containerChange.type === 'update-section') {
          const current = sections.find((item) => item.id === containerChange.after.sectionId)!
          sectionsToSaveMap.set(containerChange.after.sectionId, {
            ...current,
            notebookId: containerChange.after.notebookId,
            name: containerChange.after.name,
            color: containerChange.after.color ?? current.color,
            sortOrder: containerChange.after.sortOrder,
            updatedAt: now,
          })
        } else if (containerChange.type === 'delete-section' && containerChange.after.fallbackSectionId) {
          sectionsToDelete.push({ sectionId: containerChange.after.sectionId, fallbackSectionId: containerChange.after.fallbackSectionId })
        }
      }

      const deviceId = legacyDeviceId()
      const prepared: Array<{ page: Page; document?: PageDocument; previousPageId?: string; delete?: boolean; deviceId?: string }> = []
      for (const change of acceptedChanges) {
        if (change.type === 'delete-page') {
          const page = await automationRepository.getPage(change.after.pageId)
          if (!page) throw new Error(`页面不存在：${change.after.title}`)
          prepared.push({
            page: { ...page, deletedAt: now, updatedAt: now, syncStatus: 'pending' },
            previousPageId: page.id,
            delete: true,
            deviceId,
          })
          continue
        }
        if (change.before) {
          const page = await automationRepository.getPage(change.before.pageId)
          if (!page) throw new Error(`页面不存在：${change.before.title}`)
          const markdownChanged = change.after.markdown !== change.before.markdown
          const parsed = markdownChanged ? prepareProposalDocument(change.after.markdown) : undefined
          const oldRootSectionId = notebookRootSectionId(page)
          const retainsRootMarker = Boolean(oldRootSectionId && change.after.sectionId === oldRootSectionId && !change.after.parentPageId)
          const legacyMetadata = retainsRootMarker
            ? page.legacyMetadata
            : withoutNotebookRootMarker(page.legacyMetadata)
          const updated: Page = {
            ...page,
            title: change.after.title,
            preview: !parsed ? page.preview : (page.kind === 'task' && !change.after.markdown ? page.preview : parsed.preview),
            sectionId: change.after.sectionId,
            parentPageId: change.after.parentPageId,
            sortOrder: change.after.sortOrder,
            legacyMetadata,
            treeUpdatedAt: now,
            updatedAt: now,
            syncStatus: 'pending',
          }
          if (retainsRootMarker && oldRootSectionId && page.title !== updated.title && !sectionsToSaveMap.has(oldRootSectionId) && !finalContainerState.deletedSectionFallbacks.has(oldRootSectionId)) {
            const section = sections.find((item) => item.id === oldRootSectionId)
            if (section) sectionsToSaveMap.set(oldRootSectionId, { ...section, name: updated.title, updatedAt: now })
          }
          prepared.push({
            page: updated,
            document: parsed ? { pageId: page.id, schemaVersion: 3, markdown: change.after.markdown, tiptapJson: parsed.tiptapJson, updatedAt: now } : undefined,
            previousPageId: page.id,
          })
        } else {
          const { tiptapJson: editor, preview } = prepareProposalDocument(change.after.markdown)
          const page: Page = {
            id: change.after.pageId,
            workspaceId: WORKSPACE_ID,
            sectionId: change.after.sectionId,
            parentPageId: change.after.parentPageId,
            sortOrder: change.after.sortOrder ?? Date.now(),
            treeUpdatedAt: now,
            kind: change.after.kind ?? 'document',
            title: change.after.title,
            preview,
            favorite: false,
            createdAt: now,
            updatedAt: now,
            syncStatus: 'pending',
            ...(change.after.notebookRootSectionId
              ? { legacyMetadata: { [NOTEBOOK_ROOT_SECTION_KEY]: change.after.notebookRootSectionId } }
              : {}),
          }
          prepared.push({ page, document: { pageId: page.id, schemaVersion: 3, markdown: change.after.markdown, tiptapJson: editor, updatedAt: now } })
        }
      }

      await automationRepository.applyAutomationProposal(
        proposal.id,
        prepared,
        acceptedChanges.map((change) => change.id),
        {
          notebooksToSave,
          notebooksToDelete,
          sectionsToSave: [...sectionsToSaveMap.values()],
          sectionsToDelete,
          deletedAt: now,
          deviceId,
        },
      )
      await onApplied()
      await refresh()
      recordDiagnosticEvent({ level: 'info', category: 'automation', action: 'proposal-apply', status: 'success', message: `${acceptedChanges.length}/${proposal.changes.length} 项 · ${containerChanges.length} 容器` })
    } finally {
      automationApplyRunning = false
    }
  }, [onApplied, refresh])

  return {
    proposals,
    refreshAutomationProposals: refresh,
    createAutomationProposal: create,
    createAutomationWriteback: createWriteback,
    createAutomationAgentProposal: createAgentProposal,
    applyAutomationProposal: apply,
    rejectAutomationProposal: reject,
  }
}
