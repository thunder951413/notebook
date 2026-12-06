import type { NotebookSummary } from './model'

/**
 * 待处理: the system notebook that “新建笔记” writes to without asking where.
 * The ID is fixed so every device converges on the same notebook through
 * sync instead of each creating its own. Desktop hides it from the notebook
 * tree and lists it as a smart collection; to other clients it is an
 * ordinary notebook.
 */
export const PENDING_NOTEBOOK_ID = '0b7d5e1a-4c2f-4e8a-9d3b-70656e64696e'
export const PENDING_NOTEBOOK_NAME = '待处理'
export const PENDING_NOTEBOOK_EMOJI = '📥'

export const isPendingNotebook = (notebookId: string | undefined) => notebookId === PENDING_NOTEBOOK_ID

export interface QuickCaptureTarget {
  notebookId: string
  sectionId: string
}

export function findQuickCaptureTarget(notebooks: NotebookSummary[]): QuickCaptureTarget | undefined {
  const available = notebooks.filter((notebook) => !notebook.locked && notebook.sections.length > 0 && !isPendingNotebook(notebook.id))
  const preferred = available
    .flatMap((notebook) => notebook.sections.map((section) => ({ notebook, section })))
    .find(({ section }) => /(^|[\s_-])(inbox|quick)([\s_-]|$)|快速记录|收件箱/i.test(`${section.id} ${section.name}`))
  const fallbackNotebook = available[0]
  const fallbackSection = fallbackNotebook?.sections[0]
  const target = preferred ?? (fallbackNotebook && fallbackSection ? { notebook: fallbackNotebook, section: fallbackSection } : undefined)
  return target ? { notebookId: target.notebook.id, sectionId: target.section.id } : undefined
}
