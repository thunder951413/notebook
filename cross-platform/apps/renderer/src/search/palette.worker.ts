import MiniSearch from 'minisearch'
import { PAGE_ROWS, type PaletteDocument, type PaletteReply, type PaletteRequest } from './palettePages'

const index = new MiniSearch<PaletteDocument>({
  fields: ['title', 'subtitle', 'keywords'],
  searchOptions: { fuzzy: 0.25, prefix: true, boost: { title: 4, keywords: 2 } },
})

self.addEventListener('message', ({ data }: MessageEvent<PaletteRequest>) => {
  if ('batch' in data) {
    index.addAll(data.batch)
    self.postMessage({ next: true } satisfies PaletteReply)
    return
  }
  const ids = index.search(data.query).slice(0, PAGE_ROWS).map(match => String(match.id))
  self.postMessage({ id: data.id, ids } satisfies PaletteReply)
})
