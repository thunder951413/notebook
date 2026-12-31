import { afterEach, expect, test, vi } from 'vitest'
import { PalettePageIndex, type PaletteReply, type PaletteRequest } from './palettePages'

class MetadataWorker extends EventTarget {
  static latest: MetadataWorker
  messages: PaletteRequest[] = []
  terminate = vi.fn()
  constructor() {
    super()
    MetadataWorker.latest = this
  }
  postMessage(message: PaletteRequest) { this.messages.push(message) }
  reply(data: PaletteReply) { this.dispatchEvent(new MessageEvent('message', { data })) }
}

afterEach(() => { vi.unstubAllGlobals() })

const pages = new Map(Array.from({ length: 1100 }, (_, i) => [String(i), {
  id: String(i), sectionId: 's', title: '标题 ' + i, updatedLabel: '', tags: ['旅行'], preview: i === 1099 ? '特别摘要' : '',
}]))

test('the metadata worker batches only searchable fields and reuses the index for the latest query', () => {
  vi.stubGlobal('Worker', MetadataWorker)
  const index = new PalettePageIndex(pages, new Map([['s', '分区']]))
  const show = vi.fn()
  const cancel = index.search('摘要', show)
  const worker = MetadataWorker.latest
  const first = worker.messages[0]!
  if (!('batch' in first)) throw new Error('expected first metadata batch')
  expect(first.batch.length).toBeLessThan(pages.size)
  expect(first.batch[0]).toEqual({ id: '0', title: '标题 0', subtitle: '页面 · 分区', keywords: ' 旅行' })
  cancel()
  index.search('特别', show)
  for (let i = 0; i < 10 && 'batch' in worker.messages.at(-1)!; i++) worker.reply({ next: true })
  const batches = worker.messages.flatMap(message => 'batch' in message ? message.batch : [])
  expect(batches.map(page => page.id)).toEqual([...pages.keys()])
  expect(worker.messages.filter(message => 'query' in message)).toEqual([{ id: 2, query: '特别' }])
  const count = worker.messages.length
  index.search('旅行', show)
  expect(worker.messages.slice(count)).toEqual([{ id: 3, query: '旅行' }])
  worker.reply({ id: 2, ids: ['1099'] })
  expect(show).not.toHaveBeenCalled()
  worker.reply({ id: 3, ids: ['1'] })
  expect(show).toHaveBeenCalledExactlyOnceWith(['1'])
  index.close()
  expect(worker.terminate).toHaveBeenCalledOnce()
  worker.reply({ id: 3, ids: ['old'] })
  expect(show).toHaveBeenCalledOnce()
})

test('a failed metadata worker recovers the pending lookup and drops closed or stale replies', async () => {
  vi.stubGlobal('Worker', MetadataWorker)
  const index = new PalettePageIndex(pages, new Map())
  const show = vi.fn()
  index.search('特别摘要', show)
  const worker = MetadataWorker.latest
  worker.dispatchEvent(new Event('error'))
  await vi.waitFor(() => expect(show).toHaveBeenCalledExactlyOnceWith(['1099']))
  expect(worker.terminate).toHaveBeenCalledOnce()
  worker.reply({ id: 1, ids: ['stale'] })
  index.close()
  expect(show).toHaveBeenCalledOnce()
})
