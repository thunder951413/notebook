import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  buildSegmentEntriesV5,
  canonicalJsonV5,
  canClientWriteRepositoryV5,
  classifyCausalRelationV5,
  computeEntryHashV5,
  deviceHeadPathV5,
  normalizeV5RolloutMode,
  objectPathV5,
  parseDeviceHeadV5,
  parseProtocolManifestV5,
  parseSegmentV5,
  planDevicePullV5,
  protocolManifestPathV5,
  protocolManifestV5Schema,
  quarantinePathV5,
  segmentPathV5,
  shouldCreateSnapshotV5,
  snapshotPathV5,
  type DeviceHeadV5,
  type LogicalEntryInputV5,
} from './webdavV5'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixturesDir = path.resolve(here, '../../../../SyncContractFixtures/webdav-v5')

function loadFixture<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(fixturesDir, name), 'utf8')) as T
}

describe('WebDAV v5 shared sync-contract fixtures', () => {
  it('accepts Android reading positions and writes plain decimal fractions', () => {
    for (const name of ['fraction-v5.jsonl', 'small-fraction-v5.jsonl']) {
      const text = fs.readFileSync(path.join(fixturesDir, name), 'utf8')
      expect(parseSegmentV5(text, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 1, 1)).toHaveLength(1)
    }
    expect(canonicalJsonV5([-0, 1e-8, -1.2e21])).toBe('[0,0.00000001,-1200000000000000000000]')
  })

  it('matches layout-v5.json paths', () => {
    const data = loadFixture<{
      cases: Array<{
        name: string
        root: string
        deviceId: string
        generation: number
        firstSeq: number
        lastSeq: number
        snapshotLastSeq: number
        segmentSha256: string
        snapshotSha256: string
        objectSha256: string
        quarantineFile: string
        expected: {
          protocolPath: string
          headPath: string
          segmentPath: string
          snapshotPath: string
          objectPath: string
          quarantinePath: string
        }
      }>
    }>('layout-v5.json')

    for (const item of data.cases) {
      expect(protocolManifestPathV5(item.root), item.name).toBe(item.expected.protocolPath)
      expect(deviceHeadPathV5(item.root, item.deviceId), item.name).toBe(item.expected.headPath)
      expect(
        segmentPathV5(item.root, item.deviceId, item.generation, item.firstSeq, item.lastSeq, item.segmentSha256),
        item.name,
      ).toBe(item.expected.segmentPath)
      expect(
        snapshotPathV5(item.root, item.deviceId, item.generation, item.snapshotLastSeq, item.snapshotSha256),
        item.name,
      ).toBe(item.expected.snapshotPath)
      expect(objectPathV5(item.root, item.objectSha256), item.name).toBe(item.expected.objectPath)
      expect(quarantinePathV5(item.root, item.quarantineFile), item.name).toBe(item.expected.quarantinePath)
    }
  })

  it('validates head-v5.json commit markers and invariants', () => {
    const data = loadFixture<{
      deviceId: string
      cases: Array<{
        name: string
        text: string
        ok: boolean
        expectedLastSeq?: number
        expectedSegmentCount?: number
      }>
    }>('head-v5.json')

    for (const item of data.cases) {
      if (!item.ok) {
        expect(() => parseDeviceHeadV5(item.text, data.deviceId), item.name).toThrow()
        continue
      }
      const head = parseDeviceHeadV5(item.text, data.deviceId)
      expect(head.lastSeq, item.name).toBe(item.expectedLastSeq)
      expect(head.segments.length, item.name).toBe(item.expectedSegmentCount)
    }
  })

  it('verifies canonical entryHash, segment bounds and causal fork detection in causal-v5.json', () => {
    const data = loadFixture<{
      deviceId: string
      entryHashCases: Array<{
        name: string
        variantA: LogicalEntryInputV5
        variantB: LogicalEntryInputV5
        expectedHash: string
      }>
      segmentCases: Array<{
        name: string
        firstSeq: number
        lastSeq: number
        text: string
        ok: boolean
        expectedSeqs?: number[]
      }>
      causalCases: Array<{
        name: string
        localHeadHash: string | null
        incomingHash: string
        incomingParentHash: string | null
        knownAncestors: string[]
        expected: string
      }>
    }>('causal-v5.json')

    for (const item of data.entryHashCases) {
      const hashA = computeEntryHashV5(item.variantA)
      const hashB = computeEntryHashV5(item.variantB)
      expect(hashA, item.name).toBe(item.expectedHash)
      expect(hashB, item.name).toBe(item.expectedHash)
    }

    for (const item of data.segmentCases) {
      if (!item.ok) {
        expect(() => parseSegmentV5(item.text, data.deviceId, item.firstSeq, item.lastSeq), item.name).toThrow()
        continue
      }
      const entries = parseSegmentV5(item.text, data.deviceId, item.firstSeq, item.lastSeq)
      expect(entries.map((entry) => entry.seq), item.name).toEqual(item.expectedSeqs)
    }

    for (const item of data.causalCases) {
      const relation = classifyCausalRelationV5(
        item.localHeadHash,
        {
          entryHash: item.incomingHash,
          parent: item.incomingParentHash
            ? { deviceId: data.deviceId, seq: 1, entryHash: item.incomingParentHash }
            : null,
        },
        new Set(item.knownAncestors),
      )
      expect(relation, item.name).toBe(item.expected)
    }
  })

  it('plans incremental pulls, snapshot compactions and migration write gates in pull-plan-v5.json', () => {
    const data = loadFixture<{
      head: DeviceHeadV5
      pullCases: Array<{
        name: string
        knownSeq: number
        cachedEtag: string | null
        listedEtag: string | null
        expected: {
          skipHeadFetch: boolean
          resetCursor: boolean
          downloadSnapshotLastSeq: number | null
          downloadSegmentFirstSeqs: number[]
        }
      }>
      snapshotTriggerCases: Array<{
        name: string
        segmentCount: number
        segmentByteSize: number
        serializedHeadBytes: number
        expected: boolean
      }>
      migrationGateCases: Array<{
        name: string
        manifest: unknown
        clientSupportsV5Write: boolean
        expectedCanWrite: boolean
      }>
    }>('pull-plan-v5.json')

    for (const item of data.pullCases) {
      const plan = planDevicePullV5(data.head, item.knownSeq, item.cachedEtag, item.listedEtag)
      expect(plan.skipHeadFetch, item.name).toBe(item.expected.skipHeadFetch)
      expect(plan.resetCursor, item.name).toBe(item.expected.resetCursor)
      expect(plan.downloadSnapshot?.lastSeq ?? null, item.name).toBe(item.expected.downloadSnapshotLastSeq)
      expect(plan.downloadSegments.map((segment) => segment.firstSeq), item.name).toEqual(
        item.expected.downloadSegmentFirstSeqs,
      )
    }

    for (const item of data.snapshotTriggerCases) {
      const syntheticHead: DeviceHeadV5 = {
        schemaVersion: 5,
        deviceId: data.head.deviceId,
        generation: 1,
        lastSeq: item.segmentCount,
        updatedAt: '2026-12-05T08:00:00.000Z',
        segments: Array.from({ length: item.segmentCount }, (_, index) => ({
          firstSeq: index + 1,
          lastSeq: index + 1,
          path: `devices/${data.head.deviceId}/segments/1-${index + 1}-${index + 1}-${'a'.repeat(64)}.jsonl`,
          sha256: 'a'.repeat(64),
          byteSize: item.segmentByteSize,
        })),
      }
      expect(shouldCreateSnapshotV5(syntheticHead, item.serializedHeadBytes), item.name).toBe(item.expected)
    }

    for (const item of data.migrationGateCases) {
      const manifest = protocolManifestV5Schema.parse(item.manifest)
      expect(canClientWriteRepositoryV5(manifest, item.clientSupportsV5Write), item.name).toBe(
        item.expectedCanWrite,
      )
    }
  })

  it('normalizes Phase C rollout modes and builds causal v5 segment entries', () => {
    expect(normalizeV5RolloutMode(undefined)).toBe('off')
    expect(normalizeV5RolloutMode('read-only')).toBe('read-only')
    expect(normalizeV5RolloutMode('v5-dual')).toBe('dual-write')
    expect(normalizeV5RolloutMode('unknown')).toBe('off')

    const manifest = parseProtocolManifestV5(
      JSON.stringify({ readProtocol: 5, writeProtocol: 4, updatedAt: '2026-12-06T00:00:00.000Z' }),
    )
    expect(manifest.readProtocol).toBe(5)
    expect(canClientWriteRepositoryV5(manifest, false)).toBe(true)

    const devId = '11111111-2222-4333-8444-555555555555'
    const entries = buildSegmentEntriesV5(devId, 1, [
      { seq: 1, ts: '2026-12-06T00:00:00.000Z', op: 'upsert', type: 'page', id: 'p-1', ver: 0, payload: { title: 'A' } },
      { seq: 2, ts: '2026-12-06T00:00:01.000Z', op: 'upsert', type: 'page', id: 'p-1', ver: 1, payload: { title: 'B' } },
    ])
    expect(entries).toHaveLength(2)
    expect(entries[0]!.parent).toBeNull()
    expect(entries[1]!.parent?.entryHash).toBe(entries[0]!.entryHash)
    const serialized = entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    const roundTrip = parseSegmentV5(serialized, devId, 1, 2)
    expect(roundTrip.map((e) => e.entryHash)).toEqual(entries.map((e) => e.entryHash))
  })
})
