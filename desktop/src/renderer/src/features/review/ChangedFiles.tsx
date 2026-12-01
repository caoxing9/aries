// ⌘P, as the NSH app's (`shortcuts.rs` `changed_files`): the files the
// open workspace changed, found by name or path; the one chosen opens as
// its diff.

import { Command } from 'cmdk'
import { FileDiff } from 'lucide-react'
import { useEffect } from 'react'
import { create } from 'zustand'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { t } from '@/i18n'
import type { Workspace } from '@sophon/core/model'
import { showPane } from '../tabs/store'
import { splitPath } from './diff'
import { useReview, watchChanges } from './store'

export const useChangedFiles = create<{ open: boolean }>(() => ({ open: false }))

export const openChangedFiles = (): void => useChangedFiles.setState({ open: true })

function List({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const files = useReview((s) => s.changes[cwd]?.files)
  // Live while it is open, as the Changes page's.
  useEffect(() => watchChanges(cwd), [cwd])
  const close = () => useChangedFiles.setState({ open: false })
  return (
    <Command
      label={t('Changed files')}
      className="flex flex-col"
      filter={(value, search, keywords) => {
        const q = search.toLowerCase()
        return [value, ...(keywords ?? [])].some((k) => k.toLowerCase().includes(q)) ? 1 : 0
      }}
    >
      <div className="flex h-14 shrink-0 items-center gap-3 border-b px-4">
        <FileDiff className="size-[17px] shrink-0 text-muted-foreground" />
        <Command.Input
          autoFocus
          placeholder={t('Find a changed file…')}
          className="h-full flex-1 bg-transparent text-[16px] outline-none placeholder:text-muted-foreground/80"
        />
      </div>
      <Command.List className="scroll-thin h-[364px] overflow-y-auto py-2">
        <Command.Empty className="p-4 text-[14px] text-muted-foreground">{t('No changed files')}</Command.Empty>
        {(files ?? []).map((f) => {
          const { name, dir } = splitPath(f.path)
          return (
            <Command.Item
              key={f.path}
              value={f.path}
              keywords={[name, dir]}
              onSelect={() => {
                close()
                showPane(cwd, { kind: 'diff', path: f.path })
              }}
              className="mx-2 flex h-9 cursor-default items-center gap-2 rounded-lg px-3 data-[selected=true]:bg-accent"
            >
              <span className="shrink-0 text-[14px]">{name}</span>
              <span className="min-w-0 flex-1 truncate text-[12px] text-muted-foreground/70">{dir}</span>
              <span className="font-mono text-[12px] text-success">+{f.additions}</span>
              <span className="font-mono text-[12px] text-destructive">−{f.deletions}</span>
            </Command.Item>
          )
        })}
      </Command.List>
    </Command>
  )
}

/** The dialog, mounted with the workspace's header items. */
export function ChangedFiles({ workspace }: { workspace: Workspace }) {
  const open = useChangedFiles((s) => s.open)
  return (
    <Dialog open={open} onOpenChange={(o) => useChangedFiles.setState({ open: o })}>
      <DialogContent
        showCloseButton={false}
        className="top-[18%] w-[560px] max-w-[92vw] translate-y-0 gap-0 overflow-hidden rounded-[22px] border-foreground/10 bg-popover/95 p-0 backdrop-blur-xl sm:max-w-[560px]"
      >
        <DialogTitle className="sr-only">{t('Changed files')}</DialogTitle>
        <DialogDescription className="sr-only">{t('Find a changed file…')}</DialogDescription>
        {open && <List workspace={workspace} />}
      </DialogContent>
    </Dialog>
  )
}
