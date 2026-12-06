import { useState, type ReactNode } from 'react'
import { ArrowUndo16Regular, Sparkle16Regular } from '@fluentui/react-icons'
import type { PageSummary } from '../model'
import type { FilingMode } from '../ai/pendingFiling'
import type { PendingFiling } from './usePendingFiling'
import { relativeTime } from '../sync/syncErrors'

const percent = (value: number) => `${Math.round(value * 100)}%`

/** Every place a note can go; the AI's candidates first. */
function LocationSelect({ filing, preferred, label, onPick, disabled }: { filing: PendingFiling; preferred: string[]; label: string; onPick(key: string): void; disabled?: boolean }) {
  const recommended = preferred.filter((key) => filing.locationLabel(key))
  return <select className="pending-location-select" aria-label={label} value="" disabled={disabled || !filing.locations.length} onChange={(event) => { const value = event.currentTarget.value; if (value) onPick(value) }}>
    <option value="">{filing.locations.length ? label : '还没有其他笔记本'}</option>
    {recommended.length > 0 && <optgroup label="AI 推荐">
      {recommended.map((key) => <option key={`ai-${key}`} value={key}>{filing.locationLabel(key)}</option>)}
    </optgroup>}
    <optgroup label="全部位置">
      {filing.locations.map((location) => <option key={location.key} value={location.key}>{location.label}</option>)}
    </optgroup>
  </select>
}

/**
 * Above a pending note: what the AI suggests (or why it has not yet), with
 * the ways to file it.
 */
export function PendingSuggestionCard({ page, filing, openAISettings }: { page: PageSummary; filing: PendingFiling; openAISettings(): void }) {
  const record = filing.records[page.id]
  const suggestion = record && !record.dismissed ? record.suggestion : undefined
  const busy = filing.filing.has(page.id)
  const judging = filing.judging.has(page.id)
  const [renaming, setRenaming] = useState<string>()
  const pickLocation = (key: string) => { void filing.file(page.id, { kind: 'location', locationKey: key }) }

  let body: ReactNode
  if (busy) {
    body = <span className="pending-card-text">正在移动…</span>
  } else if (judging) {
    body = <span className="pending-card-text assistant-busy">AI 正在判断该放到哪里…</span>
  } else if (suggestion?.kind === 'location') {
    const resolvedLabel = filing.locationLabel(suggestion.locationKey)
    const label = resolvedLabel ?? '（位置已不存在）'
    body = <>
      <div className="pending-card-text">
        <span>建议放到 <strong>{label}{suggestion.newFolder ? ` / ${suggestion.newFolder}（新目录）` : ''}</strong></span>
        <span className="pending-card-confidence" title="AI 的把握程度">{percent(suggestion.confidence)}</span>
        {suggestion.reason && <small>{suggestion.reason}</small>}
      </div>
      <div className="pending-card-actions">
        <button type="button" className="primary" disabled={!resolvedLabel} onClick={() => { void filing.file(page.id, { kind: 'location', locationKey: suggestion.locationKey, newFolder: suggestion.newFolder }) }}>放到这里</button>
        <LocationSelect filing={filing} preferred={suggestion.alternatives} label="换个位置…" onPick={pickLocation} />
        <button type="button" onClick={() => filing.dismiss(page.id)}>暂不处理</button>
      </div>
    </>
  } else if (suggestion?.kind === 'newNotebook') {
    const peers = filing.sameNotebookPeers(page.id)
    const name = renaming ?? suggestion.name
    body = <>
      <div className="pending-card-text">
        {renaming === undefined
          ? <span>没有合适的笔记本，建议新建 <strong>{suggestion.emoji} {suggestion.name}</strong></span>
          : <span>新笔记本名称 <input className="pending-rename" autoFocus value={renaming} aria-label="新笔记本名称" onChange={(event) => setRenaming(event.currentTarget.value)} onKeyDown={(event) => {
            if (event.key === 'Escape') setRenaming(undefined)
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && renaming.trim()) {
              const nextName = renaming.trim()
              setRenaming(undefined)
              void filing.fileIntoNewNotebook(peers, nextName, suggestion.emoji)
            }
          }} /></span>}
        {suggestion.reason && <small>{suggestion.reason}{peers.length > 1 ? `；待处理里还有 ${peers.length - 1} 篇同类` : ''}</small>}
      </div>
      <div className="pending-card-actions">
        <button type="button" className="primary" disabled={!name.trim()} onClick={() => { void filing.fileIntoNewNotebook(peers, name.trim(), suggestion.emoji) }}>{peers.length > 1 ? `新建并放入（共 ${peers.length} 篇）` : '新建并放入'}</button>
        {renaming === undefined && <button type="button" onClick={() => setRenaming(suggestion.name)}>改名…</button>}
        <LocationSelect filing={filing} preferred={suggestion.alternatives} label="放到已有位置…" onPick={pickLocation} />
        <button type="button" onClick={() => filing.dismiss(page.id)}>暂不处理</button>
      </div>
    </>
  } else {
    const message = !filing.configured ? '配置 AI 后，写好的笔记会自动归类到合适的笔记本。'
      : filing.settings.mode === 'off' ? '自动归类已关闭，可以手动选择位置。'
        : record?.dismissed ? '已保留在待处理。'
          : record?.error ? `没能判断：${record.error}`
            : '写下内容后离开这篇（或停一会儿），AI 会帮你放到合适的笔记本。'
    body = <>
      <span className="pending-card-text">{message}</span>
      <div className="pending-card-actions">
        {!filing.configured
          ? <button type="button" onClick={openAISettings}>配置 AI</button>
          : filing.settings.mode !== 'off' && <button type="button" onClick={() => filing.judgeNow([page.id])}>{record?.error ? '重试' : '立即归类'}</button>}
        <LocationSelect filing={filing} preferred={[]} label="放到…" onPick={pickLocation} />
      </div>
    </>
  }

  return <div className={`pending-card ${suggestion ? 'has-suggestion' : ''}`} role="region" aria-label="待处理：归类建议">
    <span className="pending-card-icon" aria-hidden="true"><Sparkle16Regular /></span>
    <div className="pending-card-body">{body}</div>
  </div>
}

const MODE_LABEL: Record<FilingMode, string> = { auto: '有把握时自动归类', suggest: '只给建议', off: '关闭 AI 归类' }

/** Above the 待处理 list: batch actions, the mode, and recent automatic moves. */
export function PendingToolbar({ filing, openAISettings, onOpenPage }: { filing: PendingFiling; openAISettings(): void; onOpenPage(pageId: string): void }) {
  const [showLog, setShowLog] = useState(false)
  const ready = filing.attentionCount
  return <div className="pending-toolbar">
    <div className="pending-toolbar-row">
      {filing.configured ? <>
        <button type="button" className="primary" disabled={!ready || filing.filing.size > 0} onClick={() => { void filing.fileAllSuggested() }}>{ready ? `全部按建议放好（${ready}）` : '暂无建议'}</button>
        <button type="button" disabled={!filing.pendingPages.length || filing.judging.size > 0 || filing.settings.mode === 'off'} onClick={() => filing.judgeNow()}>{filing.judging.size ? '判断中…' : '重新判断'}</button>
        <select aria-label="AI 归类方式" value={filing.settings.mode} onChange={(event) => filing.setSettings({ ...filing.settings, mode: event.currentTarget.value as FilingMode })}>
          {(Object.keys(MODE_LABEL) as FilingMode[]).map((mode) => <option key={mode} value={mode}>{MODE_LABEL[mode]}</option>)}
        </select>
      </> : <span className="pending-toolbar-hint">配置 AI 后，待处理的笔记会自动归类。<button type="button" onClick={openAISettings}>配置 AI</button></span>}
    </div>
    {filing.log.length > 0 && <div className="pending-log">
      <button type="button" className="pending-log-toggle" aria-expanded={showLog} onClick={() => setShowLog((value) => !value)}>最近归类（{filing.log.length}）{showLog ? '▴' : '▾'}</button>
      {showLog && <ul>
        {filing.log.map((entry) => <li key={entry.pageId}>
          <button type="button" className="pending-log-title" onClick={() => onOpenPage(entry.pageId)} title={entry.label}>{entry.title}</button>
          <span className="pending-log-meta">→ {entry.label} · {relativeTime(new Date(entry.at))}</span>
          <button type="button" className="pending-log-undo" aria-label={`撤销：把“${entry.title}”移回待处理`} title="移回待处理" onClick={() => { void filing.undo(entry.pageId) }}><ArrowUndo16Regular /></button>
        </li>)}
      </ul>}
    </div>}
  </div>
}
