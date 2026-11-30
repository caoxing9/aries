// The dialog the pages show over the app, one at a time, as the NSH app's
// modals (`src/ui/shared/modals.rs`): which one is open, with what it needs.

import { create } from 'zustand'

export type PageDialog =
  | { kind: 'report' }
  | { kind: 'openLink'; url: string }
  | { kind: 'update' }
  | { kind: 'labels'; workspaceId: string }
  | { kind: 'importProjects' }
  | { kind: 'renameProject'; id: string; name: string }
  /** Another computer's folder, for whoever asked (the new conversation's project). */
  | { kind: 'chooseFolder'; onPick: (path: string) => void }

export const useDialog = create<{ dialog: PageDialog | null }>(() => ({ dialog: null }))

export const openDialog = (dialog: PageDialog): void => useDialog.setState({ dialog })
export const closeDialog = (): void => useDialog.setState({ dialog: null })

/** Feedback: an issue for Sophon's developers. */
export const openReportIssue = (): void => openDialog({ kind: 'report' })
/** The projects to import from Claude Code's and Codex's history. */
export const openImportProjects = (): void => openDialog({ kind: 'importProjects' })
/** What a downloaded update changes, and the restart into it. */
export const openUpdate = (): void => openDialog({ kind: 'update' })
/** A workspace's labels. */
export const openLabels = (workspaceId: string): void => openDialog({ kind: 'labels', workspaceId })
/** A folder on the connected computer (when it is not this Mac), for `onPick`. */
export const openChooseFolder = (onPick: (path: string) => void): void => openDialog({ kind: 'chooseFolder', onPick })

// The e2e opens the dialogs no button of this area leads to (a reply's link, an update) by this.
if (typeof window !== 'undefined') Object.assign(window, { sophonDialogs: { open: openDialog, close: closeDialog } })
