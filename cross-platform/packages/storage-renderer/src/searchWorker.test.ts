import 'fake-indexeddb/auto'
import MiniSearch from 'minisearch'
import { afterEach, expect, test, vi } from 'vitest'
import type { Page } from '@notebook/domain'
import { DexieNotebookRepository, NotebookRendererDatabase } from './index'
import { SEARCH_INDEX_CHUNK_SIZE, SearchCache, searchQueryTerms, searchTokenize, type SearchIndex } from './search'
import { createSearchWorkerHandler, WorkerSearchIndex, type SearchWorkerRequest, type SearchWorkerResponse } from './searchWorker'

const opened: NotebookRendererDatabase[] = []
const indices: SearchIndex[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const index of indices.splice(0)) index.close()
  await Promise.all(opened.splice(0).map(async (db) => { db.close(); await db.delete() }))
})

const trackIndex = <T extends SearchIndex>(index: T): T => {
  indices.push(index)
  return index
}

const page = (id: string, title: string): Page => ({
  id, workspaceId: 'workspace-a', sectionId: 'section-a', kind: 'document', title, preview: '', favorite: false,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', syncStatus: 'local',
})

async function library() {
  const db = new NotebookRendererDatabase(`search-worker-${crypto.randomUUID()}`)
  opened.push(db)
  const repository = new DexieNotebookRepository(db)
  await repository.savePage(page('alpha', 'Alpha'), { pageId: 'alpha', schemaVersion: 1, markdown: 'notes about lighthouses', tiptapJson: { type: 'doc', content: [] }, updatedAt: '2026-01-02T00:00:00.000Z' })
  await repository.savePage(page('beta', 'Beta'))
  return db
}

/** Runs the real worker handler asynchronously, with structured-cloned messages, like a Worker. */
class FakeWorker {
  private readonly listeners = { message: [] as Array<(event: MessageEvent<SearchWorkerResponse>) => void>, error: [] as Array<(event: ErrorEvent) => void> }
  readonly received: SearchWorkerRequest[] = []
  terminated = false
  private readonly handle = createSearchWorkerHandler((message) => setTimeout(() => this.listeners.message.forEach((listener) => listener({ data: structuredClone(message) } as MessageEvent<SearchWorkerResponse>)), 0))
  addEventListener(type: 'message' | 'error', listener: never) { (this.listeners[type] as unknown[]).push(listener) }
  postMessage(message: SearchWorkerRequest) {
    this.received.push(message)
    const copy = structuredClone(message)
    if (copy.type === 'close') {
      this.handle(copy)
      return
    }
    setTimeout(() => this.handle(copy), 0)
  }
  fail() { this.listeners.error.forEach((listener) => listener({ preventDefault() {} } as ErrorEvent)) }
  terminate() { this.terminated = true }
}

const ids = (pages: Array<{ id: string }>) => pages.map((item) => item.id)

test('searches run in the worker and see the edits sent before them', async () => {
  const db = await library()
  const worker = new FakeWorker()
  const index = trackIndex(new WorkerSearchIndex(db, () => worker as unknown as Worker))
  expect(ids(await index.search(db, 'workspace-a', 'lighthouses'))).toEqual(['alpha'])
  index.upsert(page('beta', 'Beta about lighthouses'), 'no body')
  expect(ids(await index.search(db, 'workspace-a', 'lighthouses')).sort()).toEqual(['alpha', 'beta'])
  index.remove('workspace-a', 'alpha')
  expect(ids(await index.candidates(db, 'workspace-a', 'lighthouses'))).toEqual(['beta'])
  expect((await index.hits(db, 'workspace-a', 'lighthouses')).map((hit) => hit.page.id)).toEqual(['beta'])
  expect(worker.received[0]).toEqual({ type: 'init', dbName: db.name })
})

test('a superseded search is rejected at once and posts abort to cancel in-flight worker work', async () => {
  const db = await library()
  for (let i = 0; i < SEARCH_INDEX_CHUNK_SIZE * 3; i += 1) {
    const id = `extra-${i}`
    await db.pages.put(page(id, `Extra ${i}`))
    await db.documents.put({ pageId: id, schemaVersion: 3, markdown: `harbor entry ${i}`, tiptapJson: { type: 'doc', content: [] }, updatedAt: '2026-01-02T00:00:00.000Z' })
  }
  const worker = new FakeWorker()
  const index = trackIndex(new WorkerSearchIndex(db, () => worker as unknown as Worker))
  // Warm up the worker index so the subsequent query exercises chunked search cancellation.
  expect(ids(await index.search(db, 'workspace-a', 'lighthouses'))).toEqual(['alpha'])

  const originalSearch = SearchCache.prototype.search
  let workerStarted!: () => void
  const started = new Promise<void>((resolve) => { workerStarted = resolve })
  let workerOutcome: 'resolved' | 'aborted' | undefined
  vi.spyOn(SearchCache.prototype, 'search').mockImplementationOnce(async function (this: SearchCache, ...args) {
    workerStarted()
    try {
      const result = await originalSearch.apply(this, args)
      workerOutcome = 'resolved'
      return result
    } catch (error) {
      workerOutcome = 'aborted'
      throw error
    }
  })

  const controller = new AbortController()
  const search = index.search(db, 'workspace-a', 'lighthouses', 50, controller.signal)
  await started
  controller.abort()
  await expect(search).rejects.toThrow()

  const searchMsg = worker.received.find((msg): msg is SearchWorkerRequest & { id: number } => msg.type === 'search' && msg.id > 1)
  expect(searchMsg).toBeDefined()
  expect(worker.received).toContainEqual({ type: 'abort', id: searchMsg!.id })

  // A follow-up search runs cleanly after the aborted worker search settles.
  expect(ids(await index.search(db, 'workspace-a', 'lighthouses'))).toEqual(['alpha'])
  expect(workerOutcome).toBe('aborted')
})

test('a search sent immediately after refresh waits for the refreshed DB content', async () => {
  const db = await library()
  const worker = new FakeWorker()
  const index = trackIndex(new WorkerSearchIndex(db, () => worker as unknown as Worker))
  expect(ids(await index.search(db, 'workspace-a', 'lighthouses'))).toEqual(['alpha'])

  // Simulate a sync write directly to IndexedDB (without calling index.upsert).
  await db.pages.put(page('gamma', 'Gamma'))
  await db.documents.put({
    pageId: 'gamma',
    schemaVersion: 3,
    markdown: 'submarines and periscopes',
    tiptapJson: { type: 'doc', content: [] },
    updatedAt: '2026-01-03T00:00:00.000Z',
  })

  const originalRefresh = SearchCache.prototype.refresh
  vi.spyOn(SearchCache.prototype, 'refresh').mockImplementationOnce(async function (this: SearchCache, ...args) {
    await new Promise((resolve) => setTimeout(resolve, 25))
    return originalRefresh.apply(this, args)
  })

  void index.refresh('workspace-a', ['gamma'], db)
  expect(ids(await index.search(db, 'workspace-a', 'periscopes'))).toEqual(['gamma'])

  // Also verify the local SearchCache fallback guards concurrent searches during refresh.
  const local = trackIndex(new SearchCache())
  expect(ids(await local.search(db, 'workspace-a', 'lighthouses'))).toEqual(['alpha'])
  await db.pages.put(page('delta', 'Delta'))
  await db.documents.put({
    pageId: 'delta',
    schemaVersion: 3,
    markdown: 'observatory telescopes',
    tiptapJson: { type: 'doc', content: [] },
    updatedAt: '2026-01-04T00:00:00.000Z',
  })
  const refreshing = local.refresh('workspace-a', ['delta'], db)
  const concurrentSearch = local.search(db, 'workspace-a', 'telescopes')
  expect(ids(await concurrentSearch)).toEqual(['delta'])
  await refreshing
})

test('close terminates the worker and cleans up repository resources', async () => {
  const db = await library()
  const worker = new FakeWorker()
  const index = new WorkerSearchIndex(db, () => worker as unknown as Worker)
  expect(ids(await index.search(db, 'workspace-a', 'lighthouses'))).toEqual(['alpha'])
  index.close()
  expect(worker.terminated).toBe(true)
  expect(worker.received).toContainEqual({ type: 'close' })
})

test('falls back to searching on this thread when the worker cannot start or fails', async () => {
  const db = await library()
  const unavailable = trackIndex(new WorkerSearchIndex(db, () => { throw new Error('no workers here') }))
  expect(ids(await unavailable.search(db, 'workspace-a', 'lighthouses'))).toEqual(['alpha'])

  const worker = new FakeWorker()
  worker.postMessage = () => {} // the worker never answers…
  const failing = trackIndex(new WorkerSearchIndex(db, () => worker as unknown as Worker))
  const waiting = failing.search(db, 'workspace-a', 'lighthouses')
  worker.fail() // …and then dies: the waiting search is answered here.
  expect(ids(await waiting)).toEqual(['alpha'])
})

test('edits made while the index is building are applied instead of restarting the build', async () => {
  const db = await library()
  const cache = trackIndex(new SearchCache())
  const fullReads = vi.spyOn(db.documents, 'bulkGet')
  const building = cache.search(db, 'workspace-a', 'lighthouses')
  cache.upsert(page('gamma', 'Gamma'), 'lighthouses again')
  cache.remove('workspace-a', 'alpha')
  // Applied as soon as the build is done, so even the search that waited for it sees them.
  expect(ids(await building)).toEqual(['gamma'])
  expect(ids(await cache.search(db, 'workspace-a', 'lighthouses'))).toEqual(['gamma'])
  expect(fullReads).toHaveBeenCalledTimes(1)
})

test('worker database initialization failure retries the queued search using the open window database', async () => {
  const db = await library()
  const worker = new FakeWorker()
  const post = worker.postMessage.bind(worker)
  worker.postMessage = (message) => post(message.type === 'init' ? { ...message, dbName: 'missing-' + crypto.randomUUID() } : message)
  const index = trackIndex(new WorkerSearchIndex(db, () => worker as unknown as Worker))
  expect((await index.hits(db, 'workspace-a', 'lighthouses'))[0]?.page.id).toBe('alpha')
  expect(worker.terminated).toBe(true)
  expect(ids(await index.search(db, 'workspace-a', 'beta'))).toEqual(['beta'])
})

test('cold full-text search finds the end of a book without segmenting it or re-reading it for excerpts', async () => {
  const db = await library()
  const cache = trackIndex(new SearchCache())
  const put = (id: string, markdown: string) => db.documents.put({
    pageId: id, schemaVersion: 3, markdown, tiptapJson: { type: 'doc', content: [] }, updatedAt: '2026-01-02T00:00:00.000Z',
  })
  await put('alpha', '第一章\n\n' + '山间有风，谷底有雾。\n'.repeat(130_000) + '\n读到这里，发现 **月桂实验室** 的记录与 MixedCase-123。')
  await put('beta', '遥远的另一座城市。'.repeat(25_000))
  const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment')
  const reads = vi.spyOn(db.documents, 'bulkGet')
  const [book] = await cache.hits(db, 'workspace-a', '月桂实验室')
  expect(book?.page.id).toBe('alpha')
  expect(book?.snippet).toContain('发现 月桂实验室 的记录与 MixedCase-123')
  expect(book?.snippet).not.toContain('**')
  expect(book?.snippet.length).toBeLessThan(180)
  expect((await cache.hits(db, 'workspace-a', 'mixedcase-123'))[0]?.snippet).toContain('MixedCase-123')
  expect((await cache.hits(db, 'workspace-a', '谷'))[0]?.page.id).toBe('alpha')
  expect(await cache.hits(db, 'workspace-a', '完全未出现的关键词')).toEqual([])
  expect(reads).toHaveBeenCalledTimes(1)
  expect(segment.mock.calls.every(([run]) => run.length < 50)).toBe(true)
})

test('restoring backlinks before search never segments an entire unbroken book or caches stale references', async () => {
  const db = await library()
  const cache = trackIndex(new SearchCache())
  const body = '湖边白色的沙滩旁有船只正准备离港'.repeat(70_000) + '秋季观测站'
  await db.documents.put({ pageId: 'alpha', schemaVersion: 3, markdown: body, tiptapJson: {}, updatedAt: '2026-01-02' })
  const segment = vi.spyOn(Intl.Segmenter.prototype, 'segment')
  const reads = vi.spyOn(db.documents, 'bulkGet')
  expect(ids(await cache.candidates(db, 'workspace-a', '秋季观测站'))).toEqual(['alpha'])
  const count = segment.mock.calls.length
  expect(ids(await cache.candidates(db, 'workspace-a', '秋季观测站', 1))).toEqual(['alpha'])
  expect(segment.mock.calls.length).toBe(count)
  expect((await cache.hits(db, 'workspace-a', '湖边建筑'))[0]?.page.id).toBe('alpha')
  expect((await cache.hits(db, 'workspace-a', '观测站'))[0]?.snippet).toContain('秋季观测站')
  expect(segment.mock.calls.every(([run]) => run.length <= 200)).toBe(true)
  expect(reads).toHaveBeenCalledTimes(1)
  cache.upsert(page('alpha', 'Alpha'), '修改过的正文')
  expect(await cache.candidates(db, 'workspace-a', '秋季观测站')).toEqual([])
  cache.upsert(page('beta', 'Beta'), '秋季观测站')
  expect(ids(await cache.candidates(db, 'workspace-a', '秋季观测站'))).toEqual(['beta'])
  cache.remove('workspace-a', 'beta')
  expect(await cache.candidates(db, 'workspace-a', '秋季观测站')).toEqual([])
})

test('batch reads and queued mutations keep both the source and normalized body current', async () => {
  const db = await library()
  const cache = trackIndex(new SearchCache())
  const pages = Array.from({ length: 315 }, (_, i) => page('batch-' + i, '记录 ' + i))
  await db.pages.bulkPut(pages)
  const reads = vi.spyOn(db.documents, 'bulkGet')
  const lookup = cache.hits(db, 'workspace-a', 'Chalkboard')
  cache.upsert(pages.at(-1)!, 'The **Chalkboard** is green')
  const hits = await lookup
  expect(hits[0]?.snippet).toContain('Chalkboard is green')
  expect(reads.mock.calls.length).toBeGreaterThan(1)
  expect(reads.mock.calls.every(([keys]) => keys.length <= 100)).toBe(true)
  const count = reads.mock.calls.length
  cache.upsert({ ...pages.at(-1)!, title: '新标题' })
  expect((await cache.hits(db, 'workspace-a', 'chalkboard'))[0]?.page.title).toBe('新标题')
  cache.upsert(pages.at(-1)!, '')
  expect(await cache.hits(db, 'workspace-a', 'chalkboard')).toEqual([])
  expect(reads).toHaveBeenCalledTimes(count)
})

test('selective completions retain the full index match set across prefixes, typos, CJK, phrases and multiple words', async () => {
  const db = await library()
  const cache = trackIndex(new SearchCache())
  const samples = [
    '海边的图书馆，代号灯塔。\n\nA Lighthouse stands here. Historical archive.',
    '一场关于资料迁移和冲突处理的会议。\n\nPublic libraries and lightboats.',
    '小说写作和提示收集。\n\nFound the archival document.',
    '小说提示词 会议记录。\n\nＡＢＣ　XYZ and butterfly.',
    '第一批待办都要处理。\n\nPlease identify the unique climate observatory.',
    '历史导入数据迁移流程。\n\nThe quick brown fox jumped into the woods.',
  ]
  for (const [i, body] of samples.entries()) {
    const p = page('example-' + i, '合成笔记 ' + i)
    await db.pages.put(p)
    await db.documents.put({ pageId: p.id, schemaVersion: 3, markdown: '普通背景和一段插曲。\n'.repeat(85) + body, tiptapJson: {}, updatedAt: p.updatedAt })
  }
  const queries = ['小说提示词', '资料迁移', '迁移 冲突', '会议', '档案', 'light', 'lighthuuse', 'observatxry', 'Abc XYZ', '"quick brown"', 'archive', 'climate observatory', 'butterflz']
  const matches = async (query: string) => (await cache.hits(db, 'workspace-a', query, 50)).map((hit) => hit.page.id).sort()
  const cold = await Promise.all(queries.map(matches))
  expect(cold[0]).toEqual(['example-2', 'example-3'])
  expect(cold[6]).toContain('example-0')
  expect(cold[7]).toContain('example-4')
  expect(cold[8]).toContain('example-3')
  expect((await cache.candidates(db, 'workspace-a', '资料迁移')).map((p) => p.id)).toContain('example-1')
  const { pages, bodies } = await cache.get('workspace-a', db)
  const full = new MiniSearch({ fields: ['title', 'preview', 'content'], tokenize: searchTokenize })
  full.addAll(pages.map((item) => ({ ...item, content: bodies.get(item.id)?.normalized ?? '' })))
  for (const [i, query] of queries.entries()) {
    const text = searchQueryTerms(query).join(' ')
    const literal = pages.filter((p) => [p.title, p.preview, bodies.get(p.id)?.normalized ?? '']
      .some((field) => field.toLocaleLowerCase().includes(text.toLocaleLowerCase()))).map((p) => p.id)
    const fuzzy = full.search(text, { prefix: true, fuzzy: 0.15 }).map((result) => String(result.id))
    expect(cold[i], query).toEqual([...new Set([...literal, ...fuzzy])].sort())
    const strict = full.search(text, { prefix: true, fuzzy: false, combineWith: 'AND' }).map((result) => String(result.id))
    expect(ids(await cache.candidates(db, 'workspace-a', text)).sort(), query).toEqual((strict.length ? strict : fuzzy).sort())
  }
})

test('the worker applies both page and section locks before the limit, even after a reference lookup', async () => {
  const db = await library()
  const worker = new FakeWorker()
  const index = trackIndex(new WorkerSearchIndex(db, () => worker as unknown as Worker))
  await db.pages.bulkPut([
    { ...page('private', 'lighthouses'), locked: true },
    { ...page('private-section', 'lighthouses'), sectionId: 'secret' },
    { ...page('gone', 'lighthouses'), deletedAt: '2026-01-02T00:00:00.000Z' },
    { ...page('foreign', 'lighthouses'), workspaceId: 'workspace-b' },
  ])
  const locked = () => index.hits(db, 'workspace-a', 'lighthouses', 1, undefined, new Set(['secret']))
  expect((await locked()).map((hit) => hit.page.id)).toEqual(['alpha'])
  await index.candidates(db, 'workspace-a', 'lighthouses')
  expect((await locked()).map((hit) => hit.page.id)).toEqual(['alpha'])
  expect((await index.hits(db, 'workspace-a', 'lighthouses')).map((hit) => hit.page.id).sort()).toEqual(['alpha', 'private', 'private-section'])
  expect((await locked()).map((hit) => hit.page.id)).toEqual(['alpha'])
})

test('aborting a cold hits request promptly drops its reply and the next query still sees edits', async () => {
  const db = await library()
  const worker = new FakeWorker()
  const index = trackIndex(new WorkerSearchIndex(db, () => worker as unknown as Worker))
  const controller = new AbortController()
  const first = index.hits(db, 'workspace-a', 'lighthouses', 40, controller.signal)
  controller.abort()
  await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  expect(worker.received).toContainEqual({ type: 'abort', id: 1 })
  await expect(index.hits(db, 'workspace-a', 'lighthouses', 40, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  expect(worker.received.filter((request) => request.type === 'hits')).toHaveLength(1)
  expect((await index.hits(db, 'workspace-a', 'lighthouses'))[0]?.page.id).toBe('alpha')
  index.upsert(page('alpha', 'Alpha'), '观星台')
  expect(await index.hits(db, 'workspace-a', 'lighthouses')).toEqual([])
  expect((await index.hits(db, 'workspace-a', '观星台'))[0]?.snippet).toContain('观星台')
})
