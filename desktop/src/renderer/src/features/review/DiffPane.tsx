// A diff tab: one file's
// changes, or all of them, in a card with their name, totals and Unified /
// Split, then line comments as VS Code's and GitHub's reviews (the + beside
// a line, or a selection of lines, opens a draft under it); the bar under
// the card sends them all, with a note, to the agent.

import { ArrowUp, FileDiff, Pencil } from 'lucide-react'
import { type KeyboardEvent, useEffect, useMemo, useState } from 'react'
import { t, tf } from '@/i18n'
import type { Workspace } from '@aries/core/model'
import { cn } from '@/lib/utils'
import { updateSettings, useSettings } from '@/store/settings'
import { oneSided, splitPath, totals } from './diff'
import { DiffFiles } from './DiffFiles'
import { Segmented, Spinner, Stat } from './parts'
import { addComment, noteKey, quoteDiff, removeComment, sendReview, setNote, useReview, watchChanges } from './store'
import { WorkingMark } from '@/features/shell/Mark'
import { ReviewChangesButton } from '../orchestration'

const NONE: never[] = []

function ReviewBar({ workspace, path, count }: { workspace: Workspace; path: string | null; count: number }) {
  const cwd = workspace.directory
  const note = useReview((s) => s.notes[noteKey(cwd, path)] ?? '')
  const [sending, setSending] = useState(false)
  const empty = !note.trim() && count === 0
  const send = async () => {
    if (empty || sending) return
    setSending(true)
    await sendReview(workspace, path)
    setSending(false)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter') {
      e.preventDefault()
      void send()
    }
  }
  const placeholder =
    count === 0
      ? t('Ask the agent about these changes, or + on a line to comment…')
      : count === 1
        ? t('Send 1 line comment, with a note…')
        : tf('Send {} line comments, with a note…', count)
  return (
    <div className="flex h-12 w-full max-w-3xl shrink-0 items-center gap-2 self-center rounded-full border border-foreground/10 bg-popover/95 pr-1.5 pl-4 backdrop-blur-xl">
      <Pencil className="size-4 shrink-0 text-muted-foreground" />
      <input
        value={note}
        onChange={(e) => setNote(cwd, path, e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        aria-label={t('Review note')}
        className="selectable h-full min-w-0 flex-1 bg-transparent text-[14px] outline-none placeholder:text-muted-foreground/80"
      />
      <button
        type="button"
        aria-label={t('Send review')}
        title={t('Send review')}
        onClick={() => void send()}
        className={cn(
          'flex size-9 shrink-0 items-center justify-center rounded-full transition-colors hover:opacity-70',
          empty ? 'bg-foreground/[0.06] text-muted-foreground/60' : 'bg-primary text-primary-foreground',
        )}
      >
        {sending ? <WorkingMark className="size-4 text-current" /> : <ArrowUp className="size-[17px]" />}
      </button>
    </div>
  )
}

export function DiffPane({ workspace, path }: { workspace: Workspace; path: string | null }) {
  const cwd = workspace.directory
  const changes = useReview((s) => s.changes[cwd])
  const all = useReview((s) => s.comments[cwd] ?? NONE)
  const layout = useSettings((s) => s.diffLayout)
  useEffect(() => watchChanges(cwd), [cwd])

  const files = useMemo(() => (changes?.files ?? []).filter((f) => !path || f.path === path), [changes, path])
  const comments = useMemo(() => (path ? all.filter((c) => c.path === path) : all), [all, path])
  const sum = totals(files)
  // Split only means something with both sides: a new or deleted file shows one column.
  const single = files.length > 0 && files.every(oneSided)
  const { name, dir } = path ? splitPath(path) : { name: t('All changes'), dir: '' }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pt-1 pb-3" data-pane="diff">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[18px] border border-foreground/10 bg-popover/60">
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border/70 px-3">
          <FileDiff className="size-[15px] shrink-0 text-muted-foreground" />
          <span className="min-w-0 shrink truncate text-[14px] font-semibold">{name}</span>
          {dir && <span className="min-w-0 shrink truncate text-[12px] text-muted-foreground/70">{dir}</span>}
          <span className="flex-1" />
          {files.length > 0 && <ReviewChangesButton workspace={workspace} paths={files.map((file) => file.path)} />}
          <Stat {...sum} />
          {!single && (
            <div className="ml-2">
              <Segmented
                value={layout}
                options={[
                  ['unified', t('Unified')],
                  ['split', t('Split')],
                ]}
                onChange={(diffLayout) => updateSettings({ diffLayout })}
              />
            </div>
          )}
        </div>
        {!changes?.loaded ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner />
          </div>
        ) : !files.length ? (
          <div className="flex flex-1 items-center justify-center text-[14px] text-muted-foreground">
            {t('No changes')}
          </div>
        ) : (
          <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
            <DiffFiles
              files={files}
              layout={single ? 'unified' : layout}
              wrap={false}
              className="text-[12.5px]"
              comments={comments}
              onComment={(file, r, text) =>
                addComment(cwd, { path: file, side: r.side, start: r.start, end: r.end, text })
              }
              onRemoveComment={(id) => removeComment(cwd, id)}
              onQuote={(file, r, words) => quoteDiff(workspace, file, r, words)}
            />
          </div>
        )}
      </div>
      <ReviewBar workspace={workspace} path={path} count={comments.length} />
    </div>
  )
}
