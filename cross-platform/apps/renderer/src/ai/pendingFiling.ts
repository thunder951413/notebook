/**
 * 待处理 → AI 归类: notes written without choosing a place are filed into the
 * library afterwards. The AI picks an existing place with a confidence; above
 * the threshold the note moves by itself (with undo), below it — or when no
 * notebook fits and a new one is proposed — the note waits with a suggestion.
 *
 * Pure helpers: readiness, change detection, prompt, parsing, the decision
 * and the local (never synced) bookkeeping. The scheduler lives in
 * ai-assistant/usePendingFiling.ts.
 */
import type { NotebookSummary, PageSummary } from '../model'
import { inboxLocations, type InboxLocation } from './inbox'
import type { ChatMessage } from './organize'
import { isPendingNotebook } from '../workspaceNavigation'

export const DEFAULT_PAGE_TITLE = '无标题页面'
/** Enough to tell what a note is about. */
export const MIN_BODY_CHARACTERS = 20
/** A note being edited is filed only after this long without changes. */
export const IDLE_BEFORE_FILING_MS = 45_000
/** Retry delays after failed attempts; then it waits for a manual retry. */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000]
/** A suggestion is dropped once the note changed this much. */
export const STALE_CHANGE_RATIO = 0.3
export const MAX_NOTES_PER_REQUEST = 5
const EXCERPT = 1_500

export interface PendingNote { id: string; title: string; markdown: string }

interface SuggestionBase {
  confidence: number
  /** Proposed title, only for notes still called “无标题页面”. */
  title?: string
  tags: string[]
  reason?: string
  /** Other places the AI considered, best first (location keys). */
  alternatives: string[]
}

export type PendingSuggestion =
  | (SuggestionBase & { kind: 'location'; locationKey: string; newFolder?: string })
  | (SuggestionBase & { kind: 'newNotebook'; name: string; emoji: string })

export type FilingMode = 'auto' | 'suggest' | 'off'

export interface FilingSettings {
  mode: FilingMode
  threshold: number
  /** Tags the AI proposes are added (never removed). */
  addTags: boolean
}

export const DEFAULT_FILING_SETTINGS: FilingSettings = { mode: 'auto', threshold: 0.75, addTags: true }

/** What this device knows about one pending note. Local only. */
export interface PendingRecord {
  /** Text the last judgement was based on (title + body excerpt). */
  basis: string
  suggestion?: PendingSuggestion
  /** The user chose “暂不处理” for this content. */
  dismissed?: boolean
  /** Never move by itself (an automatic move was undone): only suggest. */
  manual?: boolean
  failures: number
  retryAt?: number
  error?: string
}

export interface FilingLogEntry { pageId: string; title: string; label: string; at: number }

// ------------------------------------------------------------ readiness

export const isUntitled = (title: string) => !title.trim() || title.trim() === DEFAULT_PAGE_TITLE

const plain = (markdown: string) => markdown
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/[#>*_`~|-]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()

/** Has the note enough content for the AI to judge? */
export function readyForFiling(note: PendingNote): boolean {
  return !isUntitled(note.title) || plain(note.markdown).length >= MIN_BODY_CHARACTERS
}

/** The text a judgement is based on; compared later to notice real edits. */
export function filingBasis(note: PendingNote): string {
  return `${isUntitled(note.title) ? '' : note.title.trim()}\n${plain(note.markdown).slice(0, EXCERPT)}`.trim()
}

function bigrams(text: string): Set<string> {
  const compact = text.replace(/\s+/g, '')
  const grams = new Set<string>()
  for (let index = 0; index < compact.length - 1; index += 1) grams.add(compact.slice(index, index + 2))
  if (compact.length === 1) grams.add(compact)
  return grams
}

/** 0 = same text, 1 = nothing in common (character bigram Jaccard distance). */
export function changeRatio(before: string, after: string): number {
  if (before === after) return 0
  const left = bigrams(before)
  const right = bigrams(after)
  if (!left.size && !right.size) return 0
  let shared = 0
  for (const gram of left) if (right.has(gram)) shared += 1
  return 1 - shared / (left.size + right.size - shared)
}

/**
 * Should this note be (re)judged now? `settled`: the user is not working on
 * it (left it, or idle long enough).
 */
export function needsJudgement(note: PendingNote, record: PendingRecord | undefined, settled: boolean, now: number): boolean {
  if (!settled || !readyForFiling(note)) return false
  if (!record) return true
  const basis = filingBasis(note)
  const changed = changeRatio(record.basis, basis) >= STALE_CHANGE_RATIO
  if (record.dismissed) return changed
  if (record.failures) {
    if (changed) return true
    return record.failures <= RETRY_DELAYS_MS.length && record.retryAt !== undefined && now >= record.retryAt
  }
  return changed || (!record.suggestion && record.basis !== basis)
}

// ------------------------------------------------------------ places

/** Places the AI may choose: every unlocked notebook except 待处理 itself. */
export function filingLocations(pages: PageSummary[], notebooks: NotebookSummary[]): InboxLocation[] {
  return inboxLocations(pages, notebooks.filter((notebook) => !isPendingNotebook(notebook.id)))
}

// ------------------------------------------------------------ prompt

export function filingMessages(notes: PendingNote[], locations: InboxLocation[], tags: string[]): ChatMessage[] {
  const places = locations.map((location, index) => `[${index + 1}] ${location.label}`).join('\n')
  const items = notes.map((note, index) => {
    const body = plain(note.markdown)
    return [
      `<${index + 1}> 标题：${isUntitled(note.title) ? '（未命名）' : note.title.trim()}`,
      body ? `内容：${body.slice(0, EXCERPT)}${body.length > EXCERPT ? '…' : ''}` : '',
    ].filter(Boolean).join('\n')
  }).join('\n\n')
  return [
    {
      role: 'system',
      content: '你帮用户把随手写下的笔记归档到他已有的笔记库。判断每篇最适合放在哪里。宁可给出建议让用户确认，也不要硬塞进不相关的地方。只输出一个 JSON 对象，不要输出其他文字。',
    },
    {
      role: 'user',
      content: `笔记库里可以放的位置（“笔记本（顶层）”是该笔记本下的一篇顶层笔记；放在某篇笔记“下面”就是成为它的子笔记）：
${places || '（还没有笔记本）'}

已有标签：${tags.join('、') || '无'}

待归档的笔记：
${items}

请输出 JSON：
{"items": [{"item": 笔记编号, "location": 位置编号或 null, "confidence": 0 到 1, "alternatives": [其他候选位置编号，最多 2 个], "newFolder": "可选：在该位置下新建的目录名", "newNotebook": {"name": "建议新建的笔记本名", "emoji": "一个 emoji"} 或 null, "title": "仅当笔记未命名时给出的标题", "tags": ["标签"], "reason": "一句话理由"}]}
要求：
- 每篇都要给出；location 只能用上面的编号。
- 主题明显一致时 confidence 才能 ≥ 0.75；只是沾边就给 0.4–0.7。
- 已有位置都不合适时，location 设为 null，并给出 newNotebook（名字简短，2–8 个字，能容纳同类笔记）。
- 几篇笔记属于同一个新主题时，给它们相同的 newNotebook 名字。
- 标签优先复用已有标签，每篇最多 3 个。`,
    },
  ]
}

// ------------------------------------------------------------ parsing

function jsonObject(content: string): Record<string, unknown> | undefined {
  const raw = /```(?:json)?\s*([\s\S]*?)```/.exec(content)?.[1] ?? /\{[\s\S]*\}/.exec(content)?.[0]
  if (!raw) return undefined
  try {
    const value = JSON.parse(raw) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

const text = (value: unknown, max: number) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined

/** The model's answer, checked against what it was shown; unusable items are left out. */
export function parseFilingSuggestions(content: string, notes: PendingNote[], locations: InboxLocation[]): Map<string, PendingSuggestion> {
  const result = new Map<string, PendingSuggestion>()
  const items = jsonObject(content)?.items
  if (!Array.isArray(items)) return result
  const locationAt = (value: unknown) => (typeof value === 'number' || typeof value === 'string') && String(value).trim() ? locations[Number(value) - 1] : undefined
  for (const raw of items as Array<Record<string, unknown>>) {
    if (!raw || typeof raw !== 'object') continue
    const note = notes[Number(raw.item) - 1]
    if (!note || result.has(note.id)) continue
    const rawConfidence = typeof raw.confidence === 'number' ? raw.confidence : Number(raw.confidence)
    const confidence = Number.isFinite(rawConfidence) ? Math.min(1, Math.max(0, rawConfidence > 1 && rawConfidence <= 100 ? rawConfidence / 100 : rawConfidence)) : 0.5
    const location = locationAt(raw.location)
    const alternatives = Array.isArray(raw.alternatives)
      ? [...new Set(raw.alternatives.map(locationAt).filter((item): item is InboxLocation => Boolean(item)).map((item) => item.key))].filter((key) => key !== location?.key).slice(0, 3)
      : []
    const tags = Array.isArray(raw.tags) ? [...new Set(raw.tags.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.trim().replace(/^#/, '').slice(0, 30)).filter(Boolean))].slice(0, 3) : []
    const base = {
      confidence,
      title: isUntitled(note.title) ? text(raw.title, 80) : undefined,
      tags,
      reason: text(raw.reason, 120),
      alternatives,
    }
    const proposed = raw.newNotebook && typeof raw.newNotebook === 'object' ? raw.newNotebook as Record<string, unknown> : undefined
    const notebookName = text(proposed?.name, 30)
    if (location) {
      result.set(note.id, { ...base, kind: 'location', locationKey: location.key, newFolder: text(raw.newFolder, 40) })
    } else if (notebookName) {
      result.set(note.id, { ...base, kind: 'newNotebook', name: notebookName, emoji: text(proposed?.emoji, 8) ?? '📒' })
    }
  }
  return result
}

// ------------------------------------------------------------ decision

/** Move by itself only into an existing place the AI is sure about. */
export function shouldAutoFile(suggestion: PendingSuggestion, settings: FilingSettings): boolean {
  return settings.mode === 'auto' && suggestion.kind === 'location' && !suggestion.newFolder && suggestion.confidence >= settings.threshold
}

export const notebookNameKey = (name: string) => {
  const normalized = name.trim().toLocaleLowerCase().replace(/\s+/g, '')
  const stripped = normalized.replace(/(笔记本|笔记)$/, '')
  return stripped || normalized
}

/** Pending notes that share a proposed new notebook, so one card files them together. */
export function groupNewNotebookSuggestions(entries: Array<{ pageId: string; suggestion: PendingSuggestion }>): Map<string, string[]> {
  const groups = new Map<string, string[]>()
  for (const { pageId, suggestion } of entries) {
    if (suggestion.kind !== 'newNotebook') continue
    const key = notebookNameKey(suggestion.name)
    if (!key) continue
    groups.set(key, [...(groups.get(key) ?? []), pageId])
  }
  return groups
}

// ------------------------------------------------------------ local storage

const SETTINGS_KEY = 'notebook-pending-filing-settings-v1'
const RECORDS_KEY = 'notebook-pending-filing-records-v1'
const LOCAL_KEY = 'notebook-pending-local-pages-v1'
const LOG_KEY = 'notebook-pending-filing-log-v1'
const LOG_LIMIT = 20

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    return raw ? JSON.parse(raw) as T : fallback
  } catch {
    return fallback
  }
}

function writeJson(key: string, value: unknown) {
  try { globalThis.localStorage?.setItem(key, JSON.stringify(value)) } catch { /* storage unavailable */ }
}

export function readFilingSettings(): FilingSettings {
  const stored = readJson<Partial<FilingSettings>>(SETTINGS_KEY, {})
  return {
    mode: stored.mode === 'suggest' || stored.mode === 'off' || stored.mode === 'auto' ? stored.mode : DEFAULT_FILING_SETTINGS.mode,
    threshold: typeof stored.threshold === 'number' && stored.threshold >= 0.5 && stored.threshold <= 1 ? stored.threshold : DEFAULT_FILING_SETTINGS.threshold,
    addTags: typeof stored.addTags === 'boolean' ? stored.addTags : DEFAULT_FILING_SETTINGS.addTags,
  }
}

export const saveFilingSettings = (settings: FilingSettings) => writeJson(SETTINGS_KEY, settings)

export const readPendingRecords = () => readJson<Record<string, PendingRecord>>(RECORDS_KEY, {})
export const savePendingRecords = (records: Record<string, PendingRecord>) => writeJson(RECORDS_KEY, records)

/** Pages created on this device: only these move by themselves (two devices never race). */
export const readLocalPendingIds = () => new Set(readJson<string[]>(LOCAL_KEY, []))
export function rememberLocalPending(pageId: string) {
  const ids = readLocalPendingIds()
  ids.add(pageId)
  writeJson(LOCAL_KEY, [...ids].slice(-500))
}
export function forgetLocalPending(pageIds: Iterable<string>) {
  const ids = readLocalPendingIds()
  for (const id of pageIds) ids.delete(id)
  writeJson(LOCAL_KEY, [...ids])
}

export const readFilingLog = () => readJson<FilingLogEntry[]>(LOG_KEY, [])
export function appendFilingLog(entry: FilingLogEntry): FilingLogEntry[] {
  const next = [entry, ...readFilingLog().filter((item) => item.pageId !== entry.pageId)].slice(0, LOG_LIMIT)
  writeJson(LOG_KEY, next)
  return next
}
export function removeFromFilingLog(pageId: string): FilingLogEntry[] {
  const next = readFilingLog().filter((item) => item.pageId !== pageId)
  writeJson(LOG_KEY, next)
  return next
}
