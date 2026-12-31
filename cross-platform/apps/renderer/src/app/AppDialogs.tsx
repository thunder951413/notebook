import { Suspense, type ComponentProps } from 'react'
import { CommandPalette, ReferenceHelpDialog, ReferencePicker, SettingsCenter } from './lazyPanels'
import { FullTextSearch, findInDocument } from '../search/FullTextSearch'
import { CreateItemDialog } from '../components/CreateItemDialog'
import { RenameItemDialog } from '../components/RenameItemDialog'
import { InboxDialog } from '../ai-assistant/InboxDialog'
import { ImportDialog, type ImportTarget } from '../components/ImportDialog'
import { MovePageDialog } from '../components/MovePageDialog'
import { PageIconPicker } from '../components/PageIconPicker'
import { BackupPasswordDialog } from '../components/BackupPasswordDialog'
import { PrivacyPasswordDialog } from '../components/PrivacyPasswordDialog'
import { ConfirmDialogHost } from '../components/confirmDialog'
import { ToastHost } from '../components/toast'
import type { NotebookSummary, PageSummary } from '../model'
import type { PaletteItem } from '../CommandPalette'
import type { ImportFile } from '../data/transfer'
import type { TextImportSkip } from '../data/textImport'

export interface AppDialogsProps {
  settingsOpen: boolean
  settingsProps: ComponentProps<typeof SettingsCenter>
  fullTextQuery: string | undefined
  searchHits: ComponentProps<typeof FullTextSearch>['search']
  notebookNameForSection: (sectionId: string) => string
  onCloseFullText: () => void
  onOpenPage: (pageId: string) => void
  commandPaletteOpen: boolean
  paletteItems: PaletteItem[]
  palettePages: ComponentProps<typeof CommandPalette>['pages']
  searchPalettePageIds: (query: string, signal?: AbortSignal) => Promise<string[]>
  onCloseCommandPalette: () => void
  referenceHelpOpen: boolean
  onCloseReferenceHelp: () => void
  createRequest: 'notebook' | 'rootPage' | undefined
  onCloseCreateRequest: () => void
  onCreateItem: (name: string) => Promise<void>
  renameRequest: { kind: 'notebook'; id: string; name: string } | undefined
  onCloseRenameRequest: () => void
  onRenameItem: (name: string) => Promise<void>
  inboxProps?: ComponentProps<typeof InboxDialog>
  textImport: { files: ImportFile[]; target?: ImportTarget } | undefined
  accessiblePages: PageSummary[]
  unlockedNotebooks: NotebookSummary[]
  onCloseTextImport: () => void
  onImportTextFiles: (files: ImportFile[], target: ImportTarget) => Promise<{ createdIds: string[]; skipped: TextImportSkip[] }>
  movePageRequest: PageSummary | undefined
  onCloseMovePage: () => void
  onMovePage: (targetPageId: string, position: 'before' | 'inside' | 'after') => Promise<void>
  iconPickerPage: PageSummary | undefined
  onCloseIconPicker: () => void
  onSelectIcon: (icon: string | undefined) => Promise<void>
  encryptedExportOpen: boolean
  onCloseEncryptedExport: () => void
  onSubmitEncryptedExport: (passphrase: string) => Promise<void>
  encryptedImportRequest: { file: ImportFile; rest: ImportFile[] } | undefined
  onCloseEncryptedImport: () => void
  onSubmitEncryptedImport: (passphrase: string) => Promise<void>
  privacyPrompt: { mode: 'setup' | 'unlock'; notebookId?: string } | undefined
  onClosePrivacyPrompt: () => void
  onSubmitPrivacyPrompt: (passphrase: string) => Promise<void>
  referencePickerOpen: boolean
  currentPageId: string
  loadDocument: (pageId: string) => Promise<Record<string, unknown> | undefined>
  saveDocument: (pageId: string, document: Record<string, unknown>) => Promise<void>
  onCloseReferencePicker: () => void
}

/**
 * Hosts all application modal dialogs, palettes, confirm prompts and toasts
 * outside App's main workspace tree.
 */
export function AppDialogs(props: AppDialogsProps) {
  return (
    <>
      {props.settingsOpen && (
        <Suspense fallback={null}>
          <SettingsCenter {...props.settingsProps} />
        </Suspense>
      )}
      {props.fullTextQuery !== undefined && (
        <FullTextSearch
          initialQuery={props.fullTextQuery}
          search={props.searchHits}
          notebookName={props.notebookNameForSection}
          onClose={props.onCloseFullText}
          onOpen={(hit) => {
            props.onCloseFullText()
            props.onOpenPage(hit.page.id)
            findInDocument({ pageId: hit.page.id, terms: hit.terms })
          }}
        />
      )}
      <Suspense fallback={null}>
        <CommandPalette
          open={props.commandPaletteOpen}
          items={props.paletteItems}
          pages={props.palettePages}
          searchPageIds={props.searchPalettePageIds}
          onClose={props.onCloseCommandPalette}
        />
      </Suspense>
      {props.referenceHelpOpen && (
        <Suspense fallback={null}>
          <ReferenceHelpDialog onClose={props.onCloseReferenceHelp} />
        </Suspense>
      )}
      {props.createRequest && (
        <CreateItemDialog
          kind={props.createRequest}
          onClose={props.onCloseCreateRequest}
          onCreate={props.onCreateItem}
        />
      )}
      {props.renameRequest && (
        <RenameItemDialog
          request={props.renameRequest}
          onClose={props.onCloseRenameRequest}
          onRename={props.onRenameItem}
        />
      )}
      {props.inboxProps && <InboxDialog {...props.inboxProps} />}
      {props.textImport && (
        <ImportDialog
          files={props.textImport.files}
          pages={props.accessiblePages}
          notebooks={props.unlockedNotebooks}
          initialTarget={props.textImport.target}
          onClose={props.onCloseTextImport}
          onImport={props.onImportTextFiles}
        />
      )}
      {props.movePageRequest && (
        <MovePageDialog
          page={props.movePageRequest}
          pages={props.accessiblePages.filter((page) => page.kind !== 'task')}
          notebooks={props.unlockedNotebooks}
          onClose={props.onCloseMovePage}
          onMove={props.onMovePage}
        />
      )}
      {props.iconPickerPage && (
        <PageIconPicker
          page={props.iconPickerPage}
          onClose={props.onCloseIconPicker}
          onSelect={props.onSelectIcon}
        />
      )}
      {props.encryptedExportOpen && (
        <BackupPasswordDialog
          mode="create"
          onClose={props.onCloseEncryptedExport}
          onSubmit={props.onSubmitEncryptedExport}
        />
      )}
      {props.encryptedImportRequest && (
        <BackupPasswordDialog
          mode="unlock"
          filename={props.encryptedImportRequest.file.name}
          onClose={props.onCloseEncryptedImport}
          onSubmit={props.onSubmitEncryptedImport}
        />
      )}
      {props.privacyPrompt && (
        <PrivacyPasswordDialog
          mode={props.privacyPrompt.mode}
          onClose={props.onClosePrivacyPrompt}
          onSubmit={props.onSubmitPrivacyPrompt}
        />
      )}
      {props.referencePickerOpen && (
        <Suspense fallback={null}>
          <ReferencePicker
            pages={props.accessiblePages}
            currentPageId={props.currentPageId}
            loadDocument={props.loadDocument}
            saveDocument={props.saveDocument}
            onClose={props.onCloseReferencePicker}
          />
        </Suspense>
      )}
      <ConfirmDialogHost />
      <ToastHost />
    </>
  )
}
