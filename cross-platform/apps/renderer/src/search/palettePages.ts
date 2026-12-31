import type { PageSummary } from '../model'
import type { PaletteItem } from '../CommandPalette'

export interface PalettePages {
  byId: ReadonlyMap<string, PageSummary>
  sectionNames: ReadonlyMap<string, string>
  recentIds: readonly string[]
  openPage: (id: string) => void
}

export const PAGE_ROWS = 10
const subtitle = (page: PageSummary, names: PalettePages['sectionNames']) =>
  `${page.kind === 'task' ? '任务' : '页面'} · ${names.get(page.sectionId) ?? '未分类'}`

/** Create actions only for visible rows. Always resolve IDs in the current privacy scope. */
export function paletteRows(pages: PalettePages, matches?: string[]): PaletteItem[] {
  const recent = new Set(pages.recentIds)
  const rows: PaletteItem[] = []
  const seen = new Set<string>()
  const append = (ids: Iterable<string>) => {
    for (const id of ids) {
      if (rows.length === PAGE_ROWS) break
      const page = pages.byId.get(id)
      if (!page || seen.has(id)) continue
      seen.add(id)
      rows.push({
        id: `page:${id}`, group: 'page', title: page.title, recent: recent.has(id),
        subtitle: subtitle(page, pages.sectionNames), run: () => pages.openPage(id),
      })
    }
  }
  if (matches) append(matches)
  else {
    append([...pages.recentIds].reverse())
    append(pages.byId.keys())
  }
  return rows
}

/** Exact and prefix titles are immediately actionable, even before the first worker reply. */
export function titleMatches(pages: PalettePages['byId'], query: string) {
  const exact: string[] = []
  const prefix: string[] = []
  const containing: string[] = []
  for (const page of pages.values()) {
    const title = page.title.trim().toLowerCase()
    if (title === query) exact.push(page.id)
    else if (prefix.length < PAGE_ROWS && title.startsWith(query)) prefix.push(page.id)
    else if (containing.length < PAGE_ROWS && title.includes(query)) containing.push(page.id)
    if (exact.length === PAGE_ROWS) break
  }
  return [...exact, ...prefix, ...containing].slice(0, PAGE_ROWS)
}

export type PaletteDocument = { id: string; title: string; subtitle: string; keywords: string }
export type PaletteRequest = { batch: PaletteDocument[] } | { id: number; query: string }
export type PaletteReply = { next: true } | { id: number; ids: string[] }

/**
 * One lazy title/tag/preview index per visible snapshot. Do not send documents,
 * action callbacks or private rows to this worker. Full bodies use SearchCache.
 */
export class PalettePageIndex {
  private worker?: Worker
  private nextId = 0
  private pending?: { id: number; query: string; show: (ids: string[]) => void }
  private ready = false
  private fallback = false
  private resume?: () => void

  constructor(private byId: PalettePages['byId'], private names: PalettePages['sectionNames']) {}

  private document(page: PageSummary): PaletteDocument {
    return { id: page.id, title: page.title, subtitle: subtitle(page, this.names), keywords: `${page.preview} ${page.tags.join(' ')}` }
  }

  private start() {
    try {
      this.worker = new Worker(new URL('./palette.worker.ts', import.meta.url), { type: 'module' })
      const worker = this.worker
      const iterator = this.byId.values()
      // Let the worker request each batch. This bounds cloning per turn,
      // avoids throttled timers and only sends the latest query at the end.
      const send = () => {
        if (!this.pending) { this.resume = send; return }
        this.resume = undefined
        const batch: PaletteDocument[] = []
        while (batch.length < 512) {
          const next = iterator.next()
          if (next.done) break
          batch.push(this.document(next.value))
        }
        if (batch.length) worker.postMessage({ batch } satisfies PaletteRequest)
        else {
          this.ready = true
          this.lookup()
        }
      }
      worker.addEventListener('message', ({ data }: MessageEvent<PaletteReply>) => {
        if (worker !== this.worker) return
        if ('next' in data) send()
        else if (this.pending?.id === data.id) this.pending.show(data.ids)
      })
      worker.addEventListener('error', (event) => {
        event.preventDefault()
        if (worker === this.worker) this.useFallback()
      })
      send()
    } catch {
      this.useFallback()
    }
  }

  private useFallback() {
    this.worker?.terminate()
    this.worker = undefined
    this.resume = undefined
    this.fallback = true
    this.lookup()
  }

  private lookup() {
    if (!this.pending) return
    const { id, query, show } = this.pending
    if (this.fallback) {
      // Keep single-character, tag and section lookups available if workers
      // are unavailable, without rebuilding a full index on the UI thread.
      const ids: string[] = []
      const iterator = this.byId.values()
      const scan = () => {
        if (id !== this.pending?.id) return
        const deadline = performance.now() + 5
        while (ids.length < PAGE_ROWS) {
          const next = iterator.next()
          if (next.done) break
          const doc = this.document(next.value)
          if ([doc.title, doc.subtitle, doc.keywords].some(field => field.toLowerCase().includes(query))) ids.push(doc.id)
          if (performance.now() >= deadline) { window.setTimeout(scan, 0); return }
        }
        show(ids)
      }
      scan()
    } else if (this.resume) {
      this.resume()
    } else if (this.ready) {
      this.worker?.postMessage({ id, query } satisfies PaletteRequest)
    }
  }

  search(query: string, show: (ids: string[]) => void) {
    const id = ++this.nextId
    this.pending = { id, query, show }
    if (!this.worker && !this.fallback) this.start()
    else this.lookup()
    return () => { if (this.pending?.id === id) this.pending = undefined }
  }

  close() {
    this.worker?.terminate()
    this.worker = undefined
    this.pending = undefined
    this.resume = undefined
    this.ready = false
  }
}
