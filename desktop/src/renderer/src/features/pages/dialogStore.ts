import { create } from 'zustand'

export type PageDialog =
  | { kind: 'update' }
  | { kind: 'importProjects' }
  | { kind: 'renameProject'; id: string; name: string }
  | { kind: 'chooseFolder'; onPick: (path: string) => void }

export const useDialog = create<{ dialog: PageDialog | null }>(() => ({ dialog: null }))

export const openDialog = (dialog: PageDialog): void => useDialog.setState({ dialog })
export const closeDialog = (): void => useDialog.setState({ dialog: null })

export const openImportProjects = (): void => openDialog({ kind: 'importProjects' })
export const openUpdate = (): void => openDialog({ kind: 'update' })
export const openChooseFolder = (onPick: (path: string) => void): void => openDialog({ kind: 'chooseFolder', onPick })

if (typeof window !== 'undefined') Object.assign(window, { ariesDialogs: { open: openDialog, close: closeDialog } })
