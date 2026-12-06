import { describe, expect, it } from 'vitest'
import type { NotebookSummary, PageSummary } from '../model'
import {
  DEFAULT_FILING_SETTINGS,
  RETRY_DELAYS_MS,
  changeRatio,
  filingBasis,
  filingLocations,
  filingMessages,
  groupNewNotebookSuggestions,
  needsJudgement,
  notebookNameKey,
  parseFilingSuggestions,
  readyForFiling,
  shouldAutoFile,
  type PendingNote,
  type PendingSuggestion,
} from './pendingFiling'
import { PENDING_NOTEBOOK_ID } from '../workspaceNavigation'

const notebook = (id: string, name: string, sections: string[], locked = false): NotebookSummary => ({ id, name, emoji: '📒', locked, sections: sections.map((sectionId) => ({ id: sectionId, name: sectionId, color: '#000', pageCount: 0 })) })
const page = (id: string, sectionId: string, title: string, extra: Partial<PageSummary> = {}): PageSummary => ({ id, sectionId, title, preview: '', updatedLabel: '', tags: [], kind: 'document', ...extra })

const notebooks = [
  notebook('work', '工作', ['s-work']),
  notebook('reading', '读书', ['s-read']),
  notebook('secret', '日记', ['s-secret'], true),
  notebook(PENDING_NOTEBOOK_ID, '待处理', ['s-pending']),
]
const pages = [
  page('alpha', 's-work', '项目 Alpha', { notebookRoot: true }),
  page('book', 's-read', '三体', { notebookRoot: true }),
  page('diary', 's-secret', '十一月', { notebookRoot: true, locked: true }),
  page('draft', 's-pending', '随手记', { notebookRoot: true }),
]
const locations = filingLocations(pages, notebooks)
const keyOf = (key: string) => locations.findIndex((location) => location.key === key) + 1
const note = (id: string, title: string, markdown = ''): PendingNote => ({ id, title, markdown })

describe('readiness', () => {
  it('needs a real title or enough text', () => {
    expect(readyForFiling(note('a', '无标题页面'))).toBe(false)
    expect(readyForFiling(note('a', '无标题页面', '短'))).toBe(false)
    expect(readyForFiling(note('a', '周会'))).toBe(true)
    expect(readyForFiling(note('a', '', '今天和设计组讨论了下一版的导航结构，决定把收藏夹移到顶部'))).toBe(true)
  })

  it('judges settled notes once, and again after a real change', () => {
    const first = note('a', '周会', '讨论导航结构')
    expect(needsJudgement(first, undefined, false, 0)).toBe(false)
    expect(needsJudgement(first, undefined, true, 0)).toBe(true)
    const suggestion: PendingSuggestion = { kind: 'location', locationKey: 'notebook:work', confidence: 0.5, tags: [], alternatives: [] }
    const record = { basis: filingBasis(first), suggestion, failures: 0 }
    expect(needsJudgement(first, record, true, 0)).toBe(false)
    expect(needsJudgement(note('a', '周会', '讨论导航结构。'), record, true, 0)).toBe(false)
    expect(needsJudgement(note('a', '读书笔记：三体', '黑暗森林法则与猜疑链'), record, true, 0)).toBe(true)
  })

  it('stays dismissed until the content changes', () => {
    const current = note('a', '周会', '讨论导航结构')
    const record = { basis: filingBasis(current), dismissed: true, failures: 0 }
    expect(needsJudgement(current, record, true, 0)).toBe(false)
    expect(needsJudgement(note('a', '完全不同的主题', '菜谱：红烧肉的做法'), record, true, 0)).toBe(true)
  })

  it('backs off after failures and then waits for a manual retry', () => {
    const current = note('a', '周会', '讨论导航结构')
    const basis = filingBasis(current)
    expect(needsJudgement(current, { basis, failures: 1, retryAt: 1000 }, true, 999)).toBe(false)
    expect(needsJudgement(current, { basis, failures: 1, retryAt: 1000 }, true, 1000)).toBe(true)
    expect(needsJudgement(current, { basis, failures: RETRY_DELAYS_MS.length + 1 }, true, Number.MAX_SAFE_INTEGER)).toBe(false)
  })

  it('measures change between texts', () => {
    expect(changeRatio('abc', 'abc')).toBe(0)
    expect(changeRatio('今天开会', '明天吃饭')).toBeGreaterThan(0.9)
    expect(changeRatio('讨论导航结构和收藏夹', '讨论导航结构和收藏夹位置')).toBeLessThan(0.3)
  })
})

describe('places', () => {
  it('never offers 待处理 itself or locked notebooks', () => {
    const keys = locations.map((location) => location.key)
    expect(keys).toContain('notebook:work')
    expect(keys).toContain('page:book')
    expect(keys.some((key) => key.includes(PENDING_NOTEBOOK_ID) || key === 'page:draft')).toBe(false)
    expect(keys.some((key) => key.includes('secret') || key === 'page:diary')).toBe(false)
  })

  it('lists the places and the notes in the prompt', () => {
    const [, user] = filingMessages([note('n1', '无标题页面', '会议纪要')], locations, ['会议'])
    expect(user!.content).toContain('工作（顶层）')
    expect(user!.content).toContain('（未命名）')
    expect(user!.content).toContain('已有标签：会议')
  })
})

describe('parsing', () => {
  const notes = [note('n1', '无标题页面', 'Alpha 接口评审'), note('n2', '读后感', '…'), note('n3', '红烧肉', '菜谱')]

  it('reads places, confidences, titles and new notebooks', () => {
    const answer = '```json\n' + JSON.stringify({ items: [
      { item: 1, location: keyOf('page:alpha'), confidence: 0.9, alternatives: [keyOf('notebook:work'), 99], title: 'Alpha 接口评审', tags: ['#评审', '评审', 'Alpha'], reason: '同一个项目' },
      { item: 2, location: keyOf('page:book'), confidence: 62, title: '不该改名' },
      { item: 3, location: null, newNotebook: { name: '菜谱', emoji: '🍳' }, confidence: 0.3 },
      { item: 4, location: 1 },
    ] }) + '\n```'
    const parsed = parseFilingSuggestions(answer, notes, locations)
    expect(parsed.size).toBe(3)
    expect(parsed.get('n1')).toMatchObject({ kind: 'location', locationKey: 'page:alpha', confidence: 0.9, title: 'Alpha 接口评审', tags: ['评审', 'Alpha'], alternatives: ['notebook:work'] })
    expect(parsed.get('n2')).toMatchObject({ kind: 'location', confidence: 0.62, title: undefined })
    expect(parsed.get('n3')).toMatchObject({ kind: 'newNotebook', name: '菜谱', emoji: '🍳' })
  })

  it('ignores garbage and unknown places', () => {
    expect(parseFilingSuggestions('不是 JSON', notes, locations).size).toBe(0)
    expect(parseFilingSuggestions(JSON.stringify({ items: [{ item: 1, location: 999 }] }), notes, locations).size).toBe(0)
    expect(parseFilingSuggestions(JSON.stringify({ items: [{ item: 1, location: keyOf('notebook:work') }] }), notes, locations).get('n1')?.confidence).toBe(0.5)
  })
})

describe('decision', () => {
  const sure: PendingSuggestion = { kind: 'location', locationKey: 'notebook:work', confidence: 0.8, tags: [], alternatives: [] }

  it('moves by itself only into existing places it is sure about', () => {
    expect(shouldAutoFile(sure, DEFAULT_FILING_SETTINGS)).toBe(true)
    expect(shouldAutoFile({ ...sure, confidence: 0.7 }, DEFAULT_FILING_SETTINGS)).toBe(false)
    expect(shouldAutoFile({ ...sure, newFolder: '新目录' }, DEFAULT_FILING_SETTINGS)).toBe(false)
    expect(shouldAutoFile({ kind: 'newNotebook', name: '菜谱', emoji: '🍳', confidence: 1, tags: [], alternatives: [] }, DEFAULT_FILING_SETTINGS)).toBe(false)
    expect(shouldAutoFile(sure, { ...DEFAULT_FILING_SETTINGS, mode: 'suggest' })).toBe(false)
  })

  it('groups notes proposing the same new notebook', () => {
    const proposal = (name: string): PendingSuggestion => ({ kind: 'newNotebook', name, emoji: '📚', confidence: 0.3, tags: [], alternatives: [] })
    const groups = groupNewNotebookSuggestions([
      { pageId: 'a', suggestion: proposal('读书笔记') },
      { pageId: 'b', suggestion: proposal('读书') },
      { pageId: 'c', suggestion: proposal('菜谱') },
      { pageId: 'd', suggestion: sure },
    ])
    expect(groups.get(notebookNameKey('读书'))).toEqual(['a', 'b'])
    expect(groups.get(notebookNameKey('菜谱'))).toEqual(['c'])
    expect(groups.size).toBe(2)
  })
})
