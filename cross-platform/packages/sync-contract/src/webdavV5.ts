import { z } from 'zod'
import { sha256Hex } from './markdownRepository'

export const WEBDAV_V5_SCHEMA_VERSION = 5 as const
export const MAX_V5_HEAD_BYTES = 128 * 1024
export const SNAPSHOT_SEGMENT_COUNT_THRESHOLD = 64
export const SNAPSHOT_SEGMENT_BYTES_THRESHOLD = 8 * 1024 * 1024
export const SAFE_V5_DEVICE_COUNT_LIMIT = 64

const HEX64_RE = /^[0-9a-f]{64}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function protocolManifestPathV5(root: string): string {
  return `${root}/protocol.json`
}

export function deviceHeadPathV5(root: string, deviceId: string): string {
  return `${root}/devices/${deviceId}/head.json`
}

export function segmentPathV5(
  root: string,
  deviceId: string,
  generation: number,
  firstSeq: number,
  lastSeq: number,
  sha256: string,
): string {
  return `${root}/devices/${deviceId}/segments/${generation}-${firstSeq}-${lastSeq}-${sha256}.jsonl`
}

export function snapshotPathV5(
  root: string,
  deviceId: string,
  generation: number,
  lastSeq: number,
  sha256: string,
): string {
  return `${root}/devices/${deviceId}/snapshots/${generation}-${lastSeq}-${sha256}.jsonl.gz`
}

export function objectPathV5(root: string, sha256: string): string {
  return `${root}/objects/${sha256.slice(0, 2)}/${sha256}`
}

export function quarantinePathV5(root: string, fileName: string): string {
  return `${root}/quarantine/${fileName}`
}

export const snapshotRefV5Schema = z.object({
  lastSeq: z.number().int().positive(),
  path: z.string().min(1),
  sha256: z.string().regex(HEX64_RE),
  byteSize: z.number().int().positive(),
})

export const segmentRefV5Schema = z.object({
  firstSeq: z.number().int().positive(),
  lastSeq: z.number().int().positive(),
  path: z.string().min(1),
  sha256: z.string().regex(HEX64_RE),
  byteSize: z.number().int().positive(),
})

export const deviceHeadV5Schema = z.object({
  schemaVersion: z.literal(WEBDAV_V5_SCHEMA_VERSION),
  deviceId: z.string().regex(UUID_RE),
  generation: z.number().int().positive(),
  lastSeq: z.number().int().nonnegative(),
  updatedAt: z.string().min(1),
  snapshot: snapshotRefV5Schema.optional(),
  segments: z.array(segmentRefV5Schema),
})

export const parentRefV5Schema = z.object({
  deviceId: z.string().regex(UUID_RE),
  seq: z.number().int().positive(),
  segment: z.string().min(1).optional(),
  entryHash: z.string().regex(HEX64_RE),
})

export const segmentEntryV5Schema = z.object({
  seq: z.number().int().positive(),
  operationId: z.string().min(1),
  deviceId: z.string().regex(UUID_RE),
  ts: z.string().min(1),
  type: z.string().min(1),
  id: z.string().min(1),
  op: z.enum(['upsert', 'delete']),
  parent: parentRefV5Schema.nullable().optional(),
  entryHash: z.string().regex(HEX64_RE),
  payload: z.record(z.string(), z.unknown()),
  objectHash: z.string().regex(HEX64_RE).optional(),
})

export const protocolManifestV5Schema = z.object({
  readProtocol: z.union([z.literal(4), z.literal(5)]),
  writeProtocol: z.union([z.literal(4), z.literal(5)]),
  migrationId: z.string().min(1).optional(),
  v4Fingerprint: z.string().min(1).optional(),
  v5BaselineSha256: z.string().regex(HEX64_RE).optional(),
  updatedAt: z.string().min(1),
})

export type SnapshotRefV5 = z.infer<typeof snapshotRefV5Schema>
export type SegmentRefV5 = z.infer<typeof segmentRefV5Schema>
export type DeviceHeadV5 = z.infer<typeof deviceHeadV5Schema>
export type ParentRefV5 = z.infer<typeof parentRefV5Schema>
export type SegmentEntryV5 = z.infer<typeof segmentEntryV5Schema>
export type ProtocolManifestV5 = z.infer<typeof protocolManifestV5Schema>

const utf8Encoder = new TextEncoder()

/**
 * Deterministic key-sorted JSON serializer shared across Rust, TypeScript and
 * Kotlin so `entryHash` is byte-identical across runtimes and retries.
 */
export function canonicalJsonV5(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('v5 数值超出范围')
    const text = String(value)
    if (!text.includes('e')) return text
    const [mantissa, exponent] = Math.abs(value).toExponential().split('e')
    const digits = mantissa!.replace('.', '')
    const point = Number(exponent) + 1
    const sign = value < 0 ? '-' : ''
    return point <= 0 ? sign + '0.' + '0'.repeat(-point) + digits
      : sign + digits.padEnd(point, '0')
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonV5(item ?? null)).join(',')}]`
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonV5(record[key])}`).join(',')}}`
  }
  return 'null'
}

export interface LogicalEntryInputV5 {
  operationId: string
  deviceId: string
  type: string
  id: string
  op: 'upsert' | 'delete'
  parent?: ParentRefV5 | null
  payload: Record<string, unknown>
  objectHash?: string | null
}

/**
 * Computes the logical `entryHash` of a v5 change, deliberately excluding
 * transport sequence (`seq`) and retry wall-clock (`ts`) so retries never mint
 * a competing logical revision.
 */
export function computeEntryHashV5(input: LogicalEntryInputV5): string {
  const normalized = {
    deviceId: input.deviceId,
    id: input.id,
    objectHash: input.objectHash ?? null,
    op: input.op,
    operationId: input.operationId,
    parent: input.parent
      ? {
          deviceId: input.parent.deviceId,
          entryHash: input.parent.entryHash,
          segment: input.parent.segment ?? null,
          seq: input.parent.seq,
        }
      : null,
    payload: input.payload,
    type: input.type,
  }
  return sha256Hex(canonicalJsonV5(normalized))
}

export function parseDeviceHeadV5(text: string, expectedDeviceId: string): DeviceHeadV5 {
  const byteLength = utf8Encoder.encode(text).byteLength
  if (byteLength > MAX_V5_HEAD_BYTES) {
    throw new Error(`设备头超过 128 KiB 上限（${byteLength} 字节）`)
  }
  const parsed = deviceHeadV5Schema.parse(JSON.parse(text))
  if (parsed.deviceId.toLowerCase() !== expectedDeviceId.toLowerCase()) {
    throw new Error(`设备头 deviceId 不匹配：期望 ${expectedDeviceId}，实际 ${parsed.deviceId}`)
  }
  let prevLastSeq = 0
  for (const segment of parsed.segments) {
    if (segment.firstSeq > segment.lastSeq) {
      throw new Error(`分段序号范围非法：${segment.firstSeq}..${segment.lastSeq}`)
    }
    if (segment.firstSeq <= prevLastSeq) {
      throw new Error(`分段序号重叠或乱序：${segment.firstSeq} <= ${prevLastSeq}`)
    }
    prevLastSeq = segment.lastSeq
  }
  if (parsed.snapshot && parsed.snapshot.lastSeq > parsed.lastSeq) {
    throw new Error('快照 lastSeq 超过设备头提交点')
  }
  const highestCommitted = Math.max(parsed.snapshot?.lastSeq ?? 0, prevLastSeq)
  if (parsed.lastSeq === 0) {
    if (parsed.snapshot || parsed.segments.length > 0) {
      throw new Error('lastSeq 为 0 的空设备头不应包含快照或分段')
    }
  } else if (highestCommitted !== parsed.lastSeq) {
    throw new Error(`设备头 lastSeq（${parsed.lastSeq}）与快照/分段末尾（${highestCommitted}）不一致`)
  }
  return parsed
}

export function parseSegmentV5(text: string, expectedDeviceId: string, expectedFirstSeq: number, expectedLastSeq: number): SegmentEntryV5[] {
  const entries: SegmentEntryV5[] = []
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const entry = segmentEntryV5Schema.parse(JSON.parse(trimmed))
    if (entry.deviceId.toLowerCase() !== expectedDeviceId.toLowerCase()) {
      throw new Error(`分段记录 deviceId 不匹配：${entry.deviceId}`)
    }
    if (entry.seq < expectedFirstSeq || entry.seq > expectedLastSeq) {
      throw new Error(`分段记录序号 ${entry.seq} 超出声明区间 ${expectedFirstSeq}..${expectedLastSeq}`)
    }
    const expectedHash = computeEntryHashV5(entry)
    if (entry.entryHash !== expectedHash) {
      throw new Error(`分段记录 ${entry.seq} 的 entryHash 校验失败`)
    }
    entries.push(entry)
  }
  if (!entries.length) {
    throw new Error('分段文件不能为空')
  }
  return entries
}

function strongEtagV5(etag?: string | null): string | undefined {
  const trimmed = etag?.trim()
  if (!trimmed || /^w\//i.test(trimmed)) return undefined
  return trimmed.replaceAll('"', '')
}

export interface PullPlanV5 {
  skipHeadFetch: boolean
  effectiveKnownSeq: number
  resetCursor: boolean
  downloadSnapshot: SnapshotRefV5 | null
  downloadSegments: SegmentRefV5[]
}

export function planDevicePullV5(
  head: DeviceHeadV5 | null,
  knownSeq: number,
  cachedEtag?: string | null,
  listedEtag?: string | null,
): PullPlanV5 {
  const cachedStrong = strongEtagV5(cachedEtag)
  const listedStrong = strongEtagV5(listedEtag)
  if (cachedStrong && listedStrong && cachedStrong === listedStrong) {
    return {
      skipHeadFetch: true,
      effectiveKnownSeq: knownSeq,
      resetCursor: false,
      downloadSnapshot: null,
      downloadSegments: [],
    }
  }
  if (!head) {
    return {
      skipHeadFetch: false,
      effectiveKnownSeq: knownSeq,
      resetCursor: false,
      downloadSnapshot: null,
      downloadSegments: [],
    }
  }
  const resetCursor = head.lastSeq < knownSeq
  const effectiveKnownSeq = resetCursor ? 0 : knownSeq
  if (head.lastSeq <= effectiveKnownSeq) {
    return {
      skipHeadFetch: false,
      effectiveKnownSeq,
      resetCursor,
      downloadSnapshot: null,
      downloadSegments: [],
    }
  }
  if (head.snapshot && effectiveKnownSeq < head.snapshot.lastSeq) {
    return {
      skipHeadFetch: false,
      effectiveKnownSeq,
      resetCursor,
      downloadSnapshot: head.snapshot,
      downloadSegments: head.segments.filter((segment) => segment.lastSeq > head.snapshot!.lastSeq),
    }
  }
  return {
    skipHeadFetch: false,
    effectiveKnownSeq,
    resetCursor,
    downloadSnapshot: null,
    downloadSegments: head.segments.filter((segment) => segment.lastSeq > effectiveKnownSeq),
  }
}

export function shouldCreateSnapshotV5(head: DeviceHeadV5, serializedHeadBytes?: number): boolean {
  if (head.segments.length >= SNAPSHOT_SEGMENT_COUNT_THRESHOLD) return true
  const totalSegmentBytes = head.segments.reduce((sum, segment) => sum + segment.byteSize, 0)
  if (totalSegmentBytes >= SNAPSHOT_SEGMENT_BYTES_THRESHOLD) return true
  const headBytes = serializedHeadBytes ?? utf8Encoder.encode(JSON.stringify(head)).byteLength
  return headBytes >= MAX_V5_HEAD_BYTES
}

export type CausalRelationV5 = 'idempotent' | 'fast-forward' | 'ancestor-or-known' | 'concurrent-conflict'

export function classifyCausalRelationV5(
  localHeadEntryHash: string | null,
  incoming: Pick<SegmentEntryV5, 'entryHash' | 'parent'>,
  knownAncestorHashes: ReadonlySet<string> = new Set(),
): CausalRelationV5 {
  if (localHeadEntryHash === incoming.entryHash) return 'idempotent'
  if (knownAncestorHashes.has(incoming.entryHash)) return 'ancestor-or-known'
  if (localHeadEntryHash === null) return 'fast-forward'
  if (incoming.parent?.entryHash === localHeadEntryHash) return 'fast-forward'
  return 'concurrent-conflict'
}

export function canClientWriteRepositoryV5(manifest: ProtocolManifestV5, clientSupportsV5Write: boolean): boolean {
  if (manifest.writeProtocol === 5 && !clientSupportsV5Write) return false
  return true
}

export type V5RolloutMode = 'off' | 'read-only' | 'dual-write'

export function normalizeV5RolloutMode(raw?: string | null): V5RolloutMode {
  const trimmed = raw?.trim()
  if (trimmed === 'read-only' || trimmed === 'readonly' || trimmed === 'v5-read') return 'read-only'
  if (trimmed === 'dual-write' || trimmed === 'dual' || trimmed === 'v5-dual') return 'dual-write'
  return 'off'
}

export function parseProtocolManifestV5(text: string): ProtocolManifestV5 {
  const byteLength = utf8Encoder.encode(text).byteLength
  if (byteLength > MAX_V5_HEAD_BYTES) {
    throw new Error(`protocol.json 超过 128 KiB 上限（${byteLength} 字节）`)
  }
  return protocolManifestV5Schema.parse(JSON.parse(text))
}

export interface V5DeviceSummary {
  deviceId: string
  generation: number
  lastSeq: number
  segmentCount: number
  hasSnapshot: boolean
}

export interface V5RepositoryStatus {
  mode: V5RolloutMode
  manifest?: ProtocolManifestV5
  v4DeviceCount: number
  v5DeviceCount: number
  v5Devices: V5DeviceSummary[]
  canWriteV4: boolean
}

export interface BuildSegmentEntryInputV5 {
  seq: number
  ts: string
  op: 'upsert' | 'delete'
  type: string
  id: string
  ver?: number
  hash?: string
  operationId?: string
  payload: Record<string, unknown>
}

export function buildSegmentEntriesV5(
  deviceId: string,
  generation: number,
  rows: readonly BuildSegmentEntryInputV5[],
  entityHeads: Map<string, ParentRefV5> = new Map(),
): SegmentEntryV5[] {
  const built: SegmentEntryV5[] = []
  for (const row of rows) {
    const operationId = row.operationId?.trim() || `${deviceId}:${generation}:${row.seq}:${row.type}:${row.id}`
    const objectHash = row.hash && HEX64_RE.test(row.hash.toLowerCase()) ? row.hash.toLowerCase() : undefined
    const payload: Record<string, unknown> = { ...row.payload }
    if (typeof row.ver === 'number' && Number.isInteger(row.ver) && row.ver >= 0 && payload.$v4Ver === undefined) {
      payload.$v4Ver = row.ver
    }
    const entityKey = `${row.type}:${row.id}`
    const parent = entityHeads.get(entityKey) ?? null
    const entryHash = computeEntryHashV5({
      operationId,
      deviceId,
      type: row.type,
      id: row.id,
      op: row.op,
      parent,
      payload,
      objectHash: objectHash ?? null,
    })
    const entry: SegmentEntryV5 = {
      seq: row.seq,
      operationId,
      deviceId,
      ts: row.ts,
      type: row.type,
      id: row.id,
      op: row.op,
      parent,
      entryHash,
      payload,
      ...(objectHash ? { objectHash } : {}),
    }
    entityHeads.set(entityKey, { deviceId, seq: row.seq, entryHash })
    built.push(entry)
  }
  return built
}
