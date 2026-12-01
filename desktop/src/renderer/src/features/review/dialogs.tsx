// Git's dialogs, as the NSH app's sheets (`modals.rs` `commit`,
// `switch_branch`): the commit message, and the branch to switch to. One
// at a time, opened through `openDialog` (the palette's commands).

import { GitBranch, GitCommitHorizontal, Loader2 } from 'lucide-react'
import { type FormEvent, type KeyboardEvent, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { t } from '@/i18n'
import { openDialog, runGit, searchBranches, useReview } from './store'

function Sheet({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <DialogContent className="flex w-[420px] max-w-[92vw] flex-col gap-4 sm:max-w-[420px]">
      <DialogHeader>
        <DialogTitle className="text-[18px]">{title}</DialogTitle>
        <DialogDescription className="sr-only">{title}</DialogDescription>
      </DialogHeader>
      {children}
    </DialogContent>
  )
}

function CommitDialog({ cwd }: { cwd: string }) {
  const [message, setMessage] = useState('')
  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    openDialog(null)
    // Left empty, the service writes one.
    void runGit(cwd, { kind: 'commit', message })
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit()
  }
  return (
    <Sheet title={t('Commit all changes')}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Textarea
          autoFocus
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t('Commit message (leave empty to generate one)')}
          aria-label={t('Commit message')}
          className="selectable h-24 resize-none py-2 text-[14px]"
        />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={() => openDialog(null)}>
            {t('Cancel')}
          </Button>
          <Button type="submit">
            <GitCommitHorizontal />
            {t('Commit')}
          </Button>
        </div>
      </form>
    </Sheet>
  )
}

function BranchDialog({ cwd }: { cwd: string }) {
  const [query, setQuery] = useState('')
  const [list, setList] = useState<string[] | null>(null)
  const [error, setError] = useState<string>()

  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      searchBranches(cwd, query.trim())
        .then((b) => {
          if (!live) return
          setList(b)
          setError(undefined)
        })
        .catch((e: Error) => live && setError(e.message))
    }, 120)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [cwd, query])

  const pick = (branch: string) => {
    openDialog(null)
    void runGit(cwd, { kind: 'switch', branch: branch.replace(/^origin\//, '') })
  }
  return (
    <Sheet title={t('Switch branch')}>
      <Input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && list?.[0]) pick(list[0])
        }}
        placeholder={t('Search branches')}
        aria-label={t('Search branches')}
        className="h-9 text-[14px]"
      />
      <div className="scroll-thin flex max-h-80 flex-col gap-0.5 overflow-y-auto">
        {error ? (
          <div className="px-2 py-2 text-[12px] text-destructive">{error}</div>
        ) : !list ? (
          <div className="flex justify-center py-3">
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          </div>
        ) : (
          list.map((b) => (
            <button
              key={b}
              type="button"
              onClick={() => pick(b)}
              className="flex h-8 w-full shrink-0 items-center gap-2 rounded-lg px-3 text-left outline-none hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.06]"
            >
              <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-mono text-[14px]">{b}</span>
            </button>
          ))
        )}
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => openDialog(null)}>
          {t('Cancel')}
        </Button>
      </div>
    </Sheet>
  )
}

/** Whichever of git's dialogs is open. */
export function ReviewDialogs() {
  const dialog = useReview((s) => s.dialog)
  return (
    <Dialog open={!!dialog} onOpenChange={(open) => !open && openDialog(null)}>
      {dialog?.kind === 'commit' && <CommitDialog key={dialog.cwd} cwd={dialog.cwd} />}
      {dialog?.kind === 'branch' && <BranchDialog key={dialog.cwd} cwd={dialog.cwd} />}
    </Dialog>
  )
}
