import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import { sha256Hex } from '@notebook/sync-contract'
import type { NotebookDataBundle } from '@notebook/domain'
import { desktopInventory, desktopRestoreCode } from './desktopRestore'

const fixture = JSON.parse(readFileSync('../../../SyncContractFixtures/desktop-restore.json', 'utf8'))
const data: NotebookDataBundle = fixture.bundle
const hash = async () => sha256Hex(fixture.attachment)
const settings = { baseUrl: 'https://example.invalid/', username: 'test', remotePath: 'test' }

test('desktop and Android compare the same notes, tasks, trash, tags and attachment bytes', async () => {
  const inventory = await desktopInventory(data, hash, false)
  expect(inventory).toEqual(fixture.inventory)
  expect(await desktopInventory({ ...data, pages: [...data.pages].reverse() }, hash, false)).toEqual(inventory)
  const code = desktopRestoreCode(settings, 'example', '', inventory)
  expect(JSON.parse(code)).toMatchObject({ type: 'notebook-desktop-restore', inventory })
  expect(code).not.toContain(data.pages[0]!.title)
  expect(() => desktopRestoreCode({ ...settings, v5Mode: 'dual-write' }, 'example', '', inventory)).toThrow()
})

test('same-length edits, missing tasks and missing tags prevent a match', async () => {
  for (const change of [
    { documents: data.documents.map(doc => ({ ...doc, markdown: doc.markdown!.replace('周六', '周日') })) },
    { taskSteps: [] }, { pageTags: [] }, { assets: [] },
  ]) expect(await desktopInventory({ ...data, ...change }, hash, false)).not.toEqual(fixture.inventory)
  expect(await desktopInventory(data, async () => sha256Hex('offline-attachment-v2'), false)).not.toEqual(fixture.inventory)
})

test('empty or only partially shareable libraries never replace the phone', async () => {
  await expect(desktopInventory({ ...data, pages: [] }, hash, false)).rejects.toThrow('还没有')
  const locked = { ...data, notebooks: data.notebooks.map(book => ({ ...book, locked: true })) }
  await expect(desktopInventory(locked, hash, false)).rejects.toThrow('隐私')
  expect(await desktopInventory(locked, hash, true)).not.toEqual(fixture.inventory)
})
