// Git's dialogs: the commit message, the branch to switch to, and the
// yes-or-no before a merge. One at a time, opened through `openDialog`.

import { Check, GitBranch, Loader2, Search } from 'lucide-react'
import { Dialog as D } from 'radix-ui'
import { type FormEvent, type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { defaultCommitMessage, totals } from './diff'
import { branchChoices } from './git'
import { Stat } from './parts'
import { type Dialog, openDialog, runGit, searchBranches, useReview } from './store'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'

function Shell({ title, description, children, wide }: { title: string; description?: string; children: ReactNode; wide?: boolean }) {
  return (
    <D.Portal>
      <D.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-[1px]" />
      <D.Content
        className={cn(
          'fixed top-[22%] left-1/2 z-50 -translate-x-1/2 rounded-xl border bg-popover p-5 shadow-2xl outline-none',
          wide ? 'w-[460px]' : 'w-[400px]',
        )}
      >
        <D.Title className="text-[15px] font-semibold">{title}</D.Title>
        <D.Description className={description ? 'mt-1 text-[12.5px] leading-[1.5] text-muted-foreground' : 'sr-only'}>
          {description ?? title}
        </D.Description>
        {children}
      </D.Content>
    </D.Portal>
  )
}

function CommitDialog({ cwd }: { cwd: string }) {
  const files = useReview((s) => s.changes[cwd]?.files)
  const [message, setMessage] = useState('')
  const fallback = files ? defaultCommitMessage(files) : 'Update'
  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    openDialog(null)
    void runGit(cwd, { kind: 'commit', message: message.trim() || fallback })
  }
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit()
  }
  const sum = files ? totals(files) : null
  return (
    <Shell title="Commit all changes" wide>
      <form onSubmit={submit} className="mt-4 flex flex-col gap-3">
        {files && sum && (
          <div className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
            {files.length} file{files.length === 1 ? '' : 's'}
            <Stat {...sum} />
          </div>
        )}
        <Textarea
          autoFocus
          rows={4}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={fallback}
          aria-label="Commit message"
          className="selectable resize-none rounded-md border bg-background px-3 py-2 text-[13px] leading-[1.5] outline-none placeholder:text-muted-foreground/70 focus:ring-2 focus:ring-ring/40"
        />
        <div className="flex items-center justify-end gap-2">
          <span className="mr-auto text-[11.5px] text-muted-foreground">⌘Enter to commit</span>
          <Button variant="secondary" onClick={() => openDialog(null)}>
            Cancel
          </Button>
          <Button variant="ghost" type="submit">
            Commit
          </Button>
        </div>
      </form>
    </Shell>
  )
}

function BranchDialog({ cwd }: { cwd: string }) {
  const current = useReview((s) => s.status[cwd]?.branch)
  const [query, setQuery] = useState('')
  const [list, setList] = useState<string[] | null>(null)
  const [error, setError] = useState<string>()
  const [at, setAt] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let live = true
    const timer = setTimeout(() => {
      searchBranches(cwd, query.trim())
        .then((b) => {
          if (!live) return
          setList(branchChoices(b))
          setAt(0)
          setError(undefined)
        })
        .catch((e: Error) => live && setError(e.message))
    }, 120)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [cwd, query])

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${at}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [at])

  const pick = (branch: string) => {
    openDialog(null)
    if (branch !== current) void runGit(cwd, { kind: 'switch', branch: branch.replace(/^origin\//, '') })
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!list?.length) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setAt((i) => Math.min(list.length - 1, i + 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setAt((i) => Math.max(0, i - 1))
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const b = list[at]
      if (b) pick(b)
    }
  }
  return (
    <Shell title="Switch branch" description="Uncommitted changes go with you, unless they would be overwritten.">
      <div className="mt-4 flex h-9 items-center gap-2 rounded-md border bg-background px-2.5 focus-within:ring-2 focus-within:ring-ring/40">
        <Search className="size-4 shrink-0 text-muted-foreground" />
        <Input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="Find a branch"
          aria-label="Find a branch"
          className="h-full flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted-foreground/70"
        />
      </div>
      <div ref={listRef} className="scroll-thin mt-2 -mx-1 max-h-72 overflow-y-auto">
        {error ? (
          <div className="px-2 py-3 text-[12.5px] text-destructive">{error}</div>
        ) : !list ? (
          <div className="flex justify-center py-4">
            <Loader2 className="size-4 animate-spin text-muted-foreground" />
          </div>
        ) : !list.length ? (
          <div className="px-2 py-3 text-[12.5px] text-muted-foreground">No branch matches</div>
        ) : (
          list.map((b, i) => (
            <button
              key={b}
              type="button"
              data-index={i}
              onMouseMove={() => setAt(i)}
              onClick={() => pick(b)}
              className={cn('flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] outline-none', i === at && 'bg-accent')}
            >
              <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate font-mono text-[12.5px]">{b}</span>
              {b === current && <Check className="ml-auto size-3.5 shrink-0 text-muted-foreground" />}
            </button>
          ))
        )}
      </div>
    </Shell>
  )
}

function ConfirmDialog({ dialog }: { dialog: Extract<Dialog, { kind: 'confirm' }> }) {
  return (
    <Shell title={dialog.title} description={dialog.detail}>
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="secondary" onClick={() => openDialog(null)}>
          Cancel
        </Button>
        <Button
          autoFocus
          onClick={() => {
            openDialog(null)
            void runGit(dialog.cwd, dialog.action)
          }}
        >
          {dialog.confirm}
        </Button>
      </div>
    </Shell>
  )
}

/** Whichever of git's dialogs is open. */
export function ReviewDialogs() {
  const dialog = useReview((s) => s.dialog)
  return (
    <D.Root open={!!dialog} onOpenChange={(open) => !open && openDialog(null)}>
      {dialog?.kind === 'commit' && <CommitDialog key={dialog.cwd} cwd={dialog.cwd} />}
      {dialog?.kind === 'branch' && <BranchDialog key={dialog.cwd} cwd={dialog.cwd} />}
      {dialog?.kind === 'confirm' && <ConfirmDialog dialog={dialog} />}
    </D.Root>
  )
}
