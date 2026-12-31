import type { EntityTable } from 'dexie'
import MiniSearch from 'minisearch'
import type { Page, PageDocument } from '@notebook/domain'
import { extractText } from './util'

/** Minimal read-only database slice needed by full-text search (keeps the search worker free of schema/editor bundles). */
export interface SearchDatabase {
  pages: EntityTable<Page, 'id'>
  documents: EntityTable<PageDocument, 'pageId'>
}

export const SEARCH_INDEX_CHUNK_SIZE = 24
/** Bound transient IndexedDB clones even when loading a large workspace. */
const SEARCH_READ_BATCH = 96
/** Past this many changed pages a full rebuild is cheaper than refreshing them one by one. */
const SEARCH_REFRESH_LIMIT = 300
// WebKit throttles even zero-delay timers in background windows. A posted
// message still yields to pending input/abort events without a timer clamp.
const yieldToEventLoop = () => new Promise<void>((resolve) => {
  if (typeof MessageChannel === 'undefined') { setTimeout(resolve, 0); return }
  const { port1, port2 } = new MessageChannel()
  port1.addEventListener('message', () => {
    port1.close()
    port2.close()
    resolve()
  }, { once: true })
  port1.start()
  port2.postMessage(null)
})

export const normalizeSearch = (value: string) => value.trim().toLocaleLowerCase()
// Dictionary-based word segmentation (ICU, the jieba-like segmenter built
// into WebKit and V8) when available. Overlapping CJK bigrams keep recall for
// words the dictionary splits differently.
const wordSegmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl
  ? new Intl.Segmenter('zh', { granularity: 'word' })
  : undefined
const CJK_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

export const searchTokenize = (value: string) => {
  const normalized = value.normalize('NFKC').toLocaleLowerCase()
  const words = normalized.match(/[\p{L}\p{N}_-]+/gu) ?? []
  const cjk = [...normalized.matchAll(CJK_RUN)].flatMap((match) => {
    const characters = [...match[0]]
    const bigrams = characters.length === 1 ? characters : characters.slice(0, -1).map((character, index) => character + characters[index + 1])
    if (!wordSegmenter || characters.length < 3) return bigrams
    const segmented = [...wordSegmenter.segment(match[0])]
      .filter((segment) => segment.isWordLike && [...segment.segment].length > 2)
      .map((segment) => segment.segment)
    return [...bigrams, ...segmented]
  })
  return [...words, ...cjk]
}

type SearchFields = { id: string; title: string; preview: string; content: string }
const createInvertedIndex = () => new MiniSearch<SearchFields>({ fields: ['title', 'preview', 'content'], storeFields: ['id'], tokenize: searchTokenize })

export interface SearchCacheEntry {
  pages: Page[]
  /** Match against normalized text but excerpt the original Markdown without another read. */
  bodies: Map<string, { source: string; normalized: string }>
  /** Share repeated backlink lookups without retaining an index for every term. */
  lastCandidates?: { query: string; pages: Promise<Page[]> }
}

const normalizeHaystack = (value: string) => value.normalize('NFKC').toLocaleLowerCase()

/**
 * What the repository needs from full-text search. `SearchCache` keeps the
 * index on the calling thread; `WorkerSearchIndex` (searchWorker.ts) keeps it
 * in a Web Worker, so building it never blocks typing.
 */
export interface SearchIndex {
  upsert(page: Page, text?: string): void
  remove(workspaceId: string, pageId: string): void
  refresh(workspaceId: string, pageIds: Iterable<string>, db: SearchDatabase): Promise<void>
  invalidate(workspaceId: string): void
  close(): void
  search(db: SearchDatabase, workspaceId: string, query: string, limit?: number, signal?: AbortSignal, lockedSections?: ReadonlySet<string>): Promise<Page[]>
  candidates(db: SearchDatabase, workspaceId: string, query: string, limit?: number): Promise<Page[]>
  hits(db: SearchDatabase, workspaceId: string, query: string, limit?: number, signal?: AbortSignal, lockedSections?: ReadonlySet<string>, offset?: number): Promise<SearchHit[]>
}

type QueuedMutation = (entry: SearchCacheEntry) => Promise<void> | void

/**
 * Share one text snapshot per workspace between interactive queries and
 * reference lookups. Both views receive the same edits, including those
 * queued during a cold read.
 */
export class SearchCache implements SearchIndex {
  private readonly cache = new Map<string, SearchCacheEntry>()
  private readonly pending = new Map<string, Promise<SearchCacheEntry>>()
  private readonly generations = new Map<string, number>()
  /**
   * Edits and refreshes that land while a build or refresh is running. They are
   * applied in arrival order once the in-flight operation completes; discarding
   * the build instead restarted it on every autosave.
   */
  private readonly queued = new Map<string, QueuedMutation[]>()

  private queue(workspaceId: string, apply: QueuedMutation) {
    const list = this.queued.get(workspaceId) ?? []
    list.push(apply)
    this.queued.set(workspaceId, list)
  }

  private async drainQueued(workspaceId: string, entry: SearchCacheEntry, generation: number) {
    while ((this.generations.get(workspaceId) ?? 0) === generation) {
      const list = this.queued.get(workspaceId)
      const next = list?.shift()
      if (!next) {
        this.queued.delete(workspaceId)
        return
      }
      await next(entry)
    }
  }

  private applyUpsert(entry: SearchCacheEntry, page: Page, text?: string) {
    entry.lastCandidates = undefined
    const position = entry.pages.findIndex((candidate) => candidate.id === page.id)
    if (page.deletedAt) {
      if (position >= 0) entry.pages.splice(position, 1)
      entry.bodies.delete(page.id)
      return
    }
    if (text !== undefined) entry.bodies.set(page.id, { source: text, normalized: normalizeHaystack(text) })
    if (position >= 0) entry.pages[position] = page
    else entry.pages.push(page)
  }

  private applyRemove(entry: SearchCacheEntry, pageId: string) {
    entry.lastCandidates = undefined
    const position = entry.pages.findIndex((candidate) => candidate.id === pageId)
    if (position >= 0) entry.pages.splice(position, 1)
    entry.bodies.delete(pageId)
  }

  search(db: SearchDatabase, workspaceId: string, query: string, limit?: number, signal?: AbortSignal, lockedSections?: ReadonlySet<string>) {
    return searchWorkspaceWith(db, this, workspaceId, query, limit, signal, lockedSections)
  }

  candidates(db: SearchDatabase, workspaceId: string, query: string, limit?: number) {
    return searchWorkspaceCandidatesWith(db, this, workspaceId, query, limit)
  }

  hits(db: SearchDatabase, workspaceId: string, query: string, limit?: number, signal?: AbortSignal, lockedSections?: ReadonlySet<string>, offset?: number) {
    return searchWorkspaceHitsWith(db, this, workspaceId, query, limit, signal, lockedSections, offset)
  }

  /**
   * Keeps a built index current after one page changed (an autosave), instead
   * of discarding it and re-reading every document on the next query.
   * `text` is the new body; omit it when only page metadata changed.
   */
  upsert(page: Page, text?: string) {
    const workspaceId = page.workspaceId
    if (this.pending.has(workspaceId)) {
      this.queue(workspaceId, (entry) => this.applyUpsert(entry, page, text))
      return
    }
    const entry = this.cache.get(workspaceId)
    if (!entry) return
    this.applyUpsert(entry, page, text)
  }

  /** Drops one page from a built index (the page was purged). */
  remove(workspaceId: string, pageId: string) {
    if (this.pending.has(workspaceId)) {
      this.queue(workspaceId, (entry) => this.applyRemove(entry, pageId))
      return
    }
    const entry = this.cache.get(workspaceId)
    if (!entry) return
    this.applyRemove(entry, pageId)
  }

  /**
   * Brings a built index up to date for pages whose page or document record
   * was written outside the editor (a sync). Only those pages are re-read,
   * so a pull no longer forces the next search to rebuild the whole index on
   * the main thread. Without a built index there is nothing to keep current.
   */
  async refresh(workspaceId: string, pageIds: Iterable<string>, db: SearchDatabase) {
    const ids = [...new Set(pageIds)]
    if (!ids.length || (!this.cache.has(workspaceId) && !this.pending.has(workspaceId))) return
    if (ids.length > SEARCH_REFRESH_LIMIT) {
      this.invalidate(workspaceId)
      return
    }
    const generation = this.generations.get(workspaceId) ?? 0
    const step = async (entry: SearchCacheEntry) => {
      const pages = await db.pages.bulkGet(ids)
      const documents = await db.documents.bulkGet(ids)
      // The index was rebuilt or dropped while reading: it is already current or will be.
      if ((this.generations.get(workspaceId) ?? 0) !== generation || this.cache.get(workspaceId) !== entry) return
      ids.forEach((pageId, position) => {
        const page = pages[position]
        if (!page || page.workspaceId !== workspaceId) { this.applyRemove(entry, pageId); return }
        const document = documents[position]
        this.applyUpsert(entry, page, document ? document.markdown ?? extractText(document.tiptapJson) : '')
      })
    }
    const existing = this.pending.get(workspaceId)
    if (existing) {
      let stepError: unknown
      this.queue(workspaceId, async (entry) => {
        try {
          await step(entry)
        } catch (error) {
          stepError = error
          this.invalidate(workspaceId)
        }
      })
      await existing
      if (stepError !== undefined) throw stepError
      return
    }
    const entry = this.cache.get(workspaceId)
    if (!entry) return
    let refreshError: unknown
    let run: Promise<SearchCacheEntry> | undefined
    run = (async () => {
      try {
        await step(entry)
        await this.drainQueued(workspaceId, entry, generation)
        return entry
      } catch (error) {
        refreshError = error
        this.invalidate(workspaceId)
        return entry
      }
    })().finally(() => {
      if (this.pending.get(workspaceId) === run) {
        this.pending.delete(workspaceId)
      }
    })
    this.pending.set(workspaceId, run)
    await run
    if (refreshError !== undefined) throw refreshError
  }

  invalidate(workspaceId: string) {
    this.cache.delete(workspaceId)
    this.pending.delete(workspaceId)
    this.queued.delete(workspaceId)
    this.generations.set(workspaceId, (this.generations.get(workspaceId) ?? 0) + 1)
  }

  close() {
    for (const workspaceId of new Set([...this.cache.keys(), ...this.pending.keys(), ...this.queued.keys()])) {
      this.invalidate(workspaceId)
    }
    this.cache.clear()
    this.pending.clear()
    this.queued.clear()
    this.generations.clear()
  }

  private async readTexts(workspaceId: string, db: SearchDatabase): Promise<SearchCacheEntry> {
    const pages = (await db.pages.where('workspaceId').equals(workspaceId).toArray()).filter((page) => !page.deletedAt)
    const bodies: SearchCacheEntry['bodies'] = new Map()
    for (let offset = 0; offset < pages.length; offset += SEARCH_READ_BATCH) {
      const batch = pages.slice(offset, offset + SEARCH_READ_BATCH)
      const documents = await db.documents.bulkGet(batch.map((page) => page.id))
      for (const document of documents) {
        if (!document) continue
        const source = document.markdown ?? extractText(document.tiptapJson)
        bodies.set(document.pageId, { source, normalized: normalizeHaystack(source) })
      }
    }
    return { pages, bodies }
  }

  async get(workspaceId: string, db: SearchDatabase): Promise<SearchCacheEntry> {
    const pending = this.pending.get(workspaceId)
    if (pending) return pending
    const cached = this.cache.get(workspaceId)
    if (cached) return cached
    const generation = this.generations.get(workspaceId) ?? 0
    let build: Promise<SearchCacheEntry> | undefined
    build = (async () => {
      const result = await this.readTexts(workspaceId, db)
      if ((this.generations.get(workspaceId) ?? 0) === generation) {
        this.cache.set(workspaceId, result)
        await this.drainQueued(workspaceId, result, generation)
      }
      return result
    })().finally(() => {
      if (this.pending.get(workspaceId) === build) {
        this.pending.delete(workspaceId)
      }
    })
    this.pending.set(workspaceId, build)
    return build
  }
}

/** Keep exact title, containing title, then exact body hits ahead of token matches. */
async function exactMatchesFor(entry: SearchCacheEntry, query: string, signal?: AbortSignal) {
  const needle = normalizeHaystack(query).trim()
  const matches: { page: Page; rank: number }[] = []
  let lastYield = performance.now()
  for (const page of entry.pages) {
    const title = normalizeHaystack(page.title)
    const rank = title === needle ? 2 : title.includes(needle) ? 1 : 0
    if (rank || normalizeHaystack(page.preview).includes(needle) || entry.bodies.get(page.id)?.normalized.includes(needle)) {
      matches.push({ page, rank })
    }
    if (performance.now() - lastYield >= 8) {
      await yieldToEventLoop()
      signal?.throwIfAborted()
      lastYield = performance.now()
    }
  }
  return matches.sort((a, b) => b.rank - a.rank || b.page.updatedAt.localeCompare(a.page.updatedAt)).map(({ page }) => page)
}

const FUZZINESS = 0.15
const MAX_EDITS = 6

/**
 * A token within d edits of the query must contain at least one of d+1
 * disjoint fragments intact. The same holds for prefix hits. Filter *before*
 * Chinese segmentation: the common case never tokenizes a book at all.
 * MiniSearch still decides which of the candidate words actually match.
 */
function queryFragments(query: string) {
  const fragments = new Set<string>()
  for (const token of searchTokenize(query)) {
    const count = 1 + Math.min(MAX_EDITS, Math.round(token.length * FUZZINESS))
    for (let i = 0; i < count; i++) {
      fragments.add(token.slice(Math.floor(i * token.length / count), Math.floor((i + 1) * token.length / count)))
    }
  }
  return [...fragments]
}

/** Retain whole word runs where possible, so ICU sees the original boundaries. */
function candidateText(value: string, fragments: string[], context: number) {
  const possible = (text: string) => fragments.some((part) => text.includes(part))
  if (!possible(value)) return ''
  if (value.length <= 256) return value
  const words = new Set<string>()
  for (const match of value.matchAll(/[\p{L}\p{N}_-]+/gu)) {
    const word = match[0]
    if (!possible(word)) continue
    if (word.length <= 2048) {
      words.add(word)
      continue
    }
    // A single run without punctuation can span a whole book. Keep its
    // prefix for whole-word matches and overlapping contexts for CJK
    // bigrams and dictionary words. Never feed the entire run to ICU.
    const prefix = word.slice(0, context)
    if (possible(prefix)) words.add(prefix)
    for (const [run] of word.matchAll(CJK_RUN)) {
      for (const part of fragments) {
        let at = run.indexOf(part)
        while (at >= 0) {
          words.add(run.slice(Math.max(0, at - context), at + part.length + context))
          at = run.indexOf(part, at + Math.floor(context / 2))
        }
      }
    }
  }
  return [...words].join(' ')
}

async function queryIndex(entry: SearchCacheEntry, query: string, exact?: ReadonlySet<string>, signal?: AbortSignal) {
  const index = createInvertedIndex()
  const fragments = queryFragments(query)
  if (!fragments.length) return index
  const context = Math.max(64, normalizeHaystack(query).length + MAX_EDITS + 1)
  let lastYield = performance.now()
  for (const page of entry.pages) {
    if (exact?.has(page.id)) continue
    const title = candidateText(normalizeHaystack(page.title), fragments, context)
    const preview = candidateText(normalizeHaystack(page.preview), fragments, context)
    const content = candidateText(entry.bodies.get(page.id)?.normalized ?? '', fragments, context)
    if (title || preview || content) index.add({ id: page.id, title, preview, content })
    if (performance.now() - lastYield >= 8) {
      await yieldToEventLoop()
      signal?.throwIfAborted()
      lastYield = performance.now()
    }
  }
  return index
}

/** Both interactive entry points scope the same snapshot before ranking or limiting it. */
async function rankedPages(snapshot: SearchCacheEntry, parsed: ReturnType<typeof parseSearchQuery>, limit: number, signal?: AbortSignal, lockedSections?: ReadonlySet<string>) {
  if (!parsed.terms.length || limit <= 0) return []
  // A phrase must be contiguous in one field. For a phrase-only query the
  // literal pass below checks the first phrase and supplies the title ranking.
  const literalOnly = !parsed.words.length
  const query = literalOnly ? parsed.phrases[0]! : parsed.words.join(' ')
  const required = parsed.phrases.slice(literalOnly ? 1 : 0).map(normalizeHaystack)
  const entry = lockedSections || required.length ? {
    ...snapshot,
    pages: snapshot.pages.filter((page) => {
      if (lockedSections && (page.locked || lockedSections.has(page.sectionId ?? ''))) return false
      return required.every(phrase => normalizeHaystack(page.title).includes(phrase)
        || normalizeHaystack(page.preview).includes(phrase)
        || snapshot.bodies.get(page.id)?.normalized.includes(phrase))
    }),
  } : snapshot
  const exact = await exactMatchesFor(entry, query, signal)
  if (literalOnly || exact.length >= limit) return exact.slice(0, limit)
  // Let the worker receive a queued cancellation before doing fuzzy work,
  // even when the literal pass was fast enough to finish in one turn.
  if (signal && entry.pages.length >= SEARCH_INDEX_CHUNK_SIZE) await yieldToEventLoop()
  signal?.throwIfAborted()
  const ids = new Set(exact.map((page) => page.id))
  const index = await queryIndex(entry, query, ids, signal)
  if (!index.documentCount) return exact
  const byId = new Map(entry.pages.map((page) => [page.id, page]))
  // A short Chinese bigram on its own is a weak match. Require every token
  // before filling the remaining slots with looser suggestions.
  for (const combineWith of ['AND', 'OR'] as const) {
    const results = index.search(query, { prefix: true, fuzzy: FUZZINESS, maxFuzzy: MAX_EDITS, combineWith })
    for (const result of results) {
      const id = String(result.id)
      const page = byId.get(id)
      if (!page || ids.has(id)) continue
      ids.add(id)
      exact.push(page)
      if (exact.length >= limit) return exact
    }
  }
  return exact
}

export async function searchWorkspaceWith(db: SearchDatabase, searchIndex: SearchCache, workspaceId: string, query: string, limit = 50, signal?: AbortSignal, lockedSections?: ReadonlySet<string>): Promise<Page[]> {
  signal?.throwIfAborted()
  const entry = await searchIndex.get(workspaceId, db)
  signal?.throwIfAborted()
  return rankedPages(entry, parseSearchQuery(query), limit, signal, lockedSections)
}

async function referenceCandidates(entry: SearchCacheEntry, query: string): Promise<Page[]> {
  // Restoring a visible backlinks panel can be the first search at startup.
  // It must not queue a full-library tokenization ahead of the user's query.
  const index = await queryIndex(entry, query)
  const strict = index.search(query, { prefix: true, fuzzy: false, combineWith: 'AND' })
  const results = strict.length ? strict : index.search(query, { prefix: true, fuzzy: FUZZINESS, maxFuzzy: MAX_EDITS })
  const byId = new Map(entry.pages.map((page) => [page.id, page]))
  return results.flatMap((result) => byId.get(String(result.id)) ?? [])
}

export async function searchWorkspaceCandidatesWith(db: SearchDatabase, searchIndex: SearchCache, workspaceId: string, query: string, limit = 200): Promise<Page[]> {
  const entry = await searchIndex.get(workspaceId, db)
  if (entry.lastCandidates?.query !== query) {
    entry.lastCandidates = { query, pages: referenceCandidates(entry, query) }
  }
  const request = entry.lastCandidates
  try {
    return (await request.pages).slice(0, limit)
  } catch (error) {
    if (entry.lastCandidates === request) entry.lastCandidates = undefined
    throw error
  }
}

export interface SearchHit {
  page: Page
  /** Plain-text excerpt around the first match (or the preview). */
  snippet: string
  /** Strings to highlight in the title and snippet. */
  terms: string[]
}

/** Readable text of canonical Markdown for excerpts (links show their labels). */
export function markdownToPlainText(markdown: string) {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^```[^\n]*$/gm, ' ')
    .replace(/!?\[\[page:[^\]|]*\|((?:\\.|[^\]\\])+)\]\]/g, '$1')
    .replace(/!?\[\[page:[^\]]*\]\]/g, ' ')
    .replace(/\[\[([^\]|\n]+)\|([^\]\n]+)\]\]/g, '$2')
    .replace(/\[\[([^\]|\n]+)\]\]/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[ \t]+\^[A-Za-z0-9][A-Za-z0-9._:-]*[ \t]*$/gm, '')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Keep the original order for highlighting and retain which terms require a literal match. */
export function parseSearchQuery(query: string) {
  const terms: string[] = []
  const phrases: string[] = []
  const words: string[] = []
  for (const match of query.matchAll(/"([^"]*)"|“([^”]*)”|＂([^＂]*)＂|([^\s"“＂]+)/gu)) {
    const term = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? '').trim()
    if (!term) continue
    terms.push(term)
    if (match[4] === undefined) phrases.push(term)
    else words.push(term)
  }
  return { terms, phrases, words }
}

export function searchQueryTerms(query: string) {
  return parseSearchQuery(query).terms
}

/** Terms present in `text`; long CJK terms fall back to their bigrams. */
export function matchedTerms(text: string, terms: string[]) {
  const lower = text.toLocaleLowerCase()
  return matchingTerms(terms, (word) => lower.includes(word.toLocaleLowerCase()))
}

function matchingTerms(terms: string[], contains: (word: string) => boolean) {
  const found: string[] = []
  for (const term of terms) {
    if (contains(term)) { found.push(term); continue }
    const characters = [...term]
    if (characters.length > 2 && /\p{Script=Han}/u.test(term)) {
      for (let index = 0; index < characters.length - 1; index += 1) {
        const bigram = characters[index]! + characters[index + 1]!
        if (!found.includes(bigram) && contains(bigram)) found.push(bigram)
      }
    }
  }
  return found
}

export function searchSnippet(text: string, terms: string[], radius = 48) {
  return excerpt(text, text.toLocaleLowerCase(), terms, radius)
}

function excerpt(text: string, lower: string, terms: string[], radius: number) {
  let first = -1
  let length = 0
  for (const term of terms) {
    const index = lower.indexOf(term.toLocaleLowerCase())
    if (index >= 0 && (first < 0 || index < first)) { first = index; length = term.length }
  }
  if (first < 0) return text.slice(0, radius * 3)
  const start = Math.max(0, first - radius)
  const end = Math.min(text.length, first + length + radius * 2)
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`
}

/** Ranked full-text hits with highlighted excerpts. */
export async function searchWorkspaceHitsWith(db: SearchDatabase, searchIndex: SearchCache, workspaceId: string, query: string, limit = 30, signal?: AbortSignal, lockedSections?: ReadonlySet<string>, offset = 0): Promise<SearchHit[]> {
  signal?.throwIfAborted()
  const parsed = parseSearchQuery(query)
  const { terms } = parsed
  if (!terms.length || limit <= 0) return []
  const entry = await searchIndex.get(workspaceId, db)
  signal?.throwIfAborted()
  // Excerpt and transfer only the requested window, not every preceding page.
  const start = Math.max(0, offset)
  const ranked = await rankedPages(entry, parsed, start + limit, signal, lockedSections)
  const pages = ranked.slice(start)
  signal?.throwIfAborted()
  const hits: SearchHit[] = []
  let lastYield = performance.now()
  for (const page of pages) {
    const body = entry.bodies.get(page.id)
    let raw = body?.source ?? ''
    let found: string[] | undefined
    if (body && raw.length > 8192) {
      // Locate the hit across the entire book, but strip Markdown only around
      // it. Keep distant terms for highlighting after the note is opened.
      const lower = body.normalized.length === raw.length ? body.normalized : raw.toLocaleLowerCase()
      const title = page.title.toLocaleLowerCase()
      found = matchingTerms(terms, (word) => title.includes(word.toLocaleLowerCase()) || lower.includes(word.toLocaleLowerCase()))
      raw = excerpt(raw, lower, found, 320)
    }
    const text = markdownToPlainText(raw)
    found ??= matchedTerms(`${page.title}\n${text}`, terms)
    hits.push({ page, snippet: found.length ? searchSnippet(text, found) : (page.preview || text.slice(0, 140)), terms: found })
    if (performance.now() - lastYield >= 8) {
      await yieldToEventLoop()
      signal?.throwIfAborted()
      lastYield = performance.now()
    }
  }
  return hits
}
