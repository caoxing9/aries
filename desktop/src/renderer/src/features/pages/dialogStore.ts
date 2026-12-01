// The dialog the pages show over the app, one at a time, as the NSH app's
// modals (`src/ui/shared/modals.rs`): which one is open, with what it needs.

import { create } from 'zustand'

export type PageDialog =
  | { kind: 'update' }
  | { kind: 'importProjects' }
  | { kind: 'renameProject'; id: string; name: string }
  /** Another computer's folder, for whoever asked (the new conversation's project). */
  | { kind: 'chooseFolder'; onPick: (path: string) => void }

export const useDialog = create<{ dialog: PageDialog | null }>(() => ({ dialog: null }))

export const openDialog = (dialog: PageDialog): void => useDialog.setState({ dialog })
export const closeDialog = (): void => useDialog.setState({ dialog: null })

/** The projects to import from Claude Code's and Codex's history. */
export const openImportProjects = (): void => openDialog({ kind: 'importProjects' })
/** What a downloaded update changes, and the restart into it. */
export const openUpdate = (): void => openDialog({ kind: 'update' })
/** A folder on the connected computer (when it is not this Mac), for `onPick`. */
export const openChooseFolder = (onPick: (path: string) => void): void => openDialog({ kind: 'chooseFolder', onPick })

// The e2e opens the dialogs no button of this area leads to (an update) by this.
if (typeof window !== 'undefined') Object.assign(window, { sophonDialogs: { open: openDialog, close: closeDialog } })
