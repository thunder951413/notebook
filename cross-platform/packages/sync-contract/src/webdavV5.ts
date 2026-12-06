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
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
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
