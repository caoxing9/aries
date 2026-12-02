// Changed files' diffs one under the other, each under its header (pressed,
// it folds): a patch read in one scroll
// rather than a file at a time. The explorer's Changes page and a diff tab
// both show them.

import { useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import type { DiffFile, LineComment } from './diff'
import { DiffView, type LineRange } from './DiffView'

/** A file with more diff lines than this starts folded. */
const FOLD_LINES = 800

function Header({ file, open, onToggle }: { file: DiffFile; open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      title={file.path}
      className="flex h-[22px] w-full items-center gap-2 bg-muted pr-3.5 pl-3 text-left outline-none hover:bg-accent focus-visible:bg-accent"
    >
      <span
        className={cn('w-2.5 shrink-0 text-[9px] text-muted-foreground transition-transform', !open && '-rotate-90')}
      >
        ▼
      </span>
      <span className="min-w-0 flex-1 truncate">{file.path}</span>
      {file.status === 'binary' ? null : (
        <span className="flex shrink-0 gap-1.5 tabular-nums">
          <span className="text-success">+{file.additions}</span>
          <span className="text-destructive">−{file.deletions}</span>
        </span>
      )}
    </button>
  )
}

export function DiffFiles({
  files,
  layout,
  wrap = true,
  className,
  comments,
  onComment,
  onRemoveComment,
  onQuote,
}: {
  files: DiffFile[]
  layout: 'unified' | 'split'
  wrap?: boolean
  className?: string
  /** All the comments; each file shows its own. */
  comments?: LineComment[]
  onComment?: (path: string, range: LineRange, text: string) => void
  onRemoveComment?: (id: string) => void
  onQuote?: (path: string, range: LineRange, words: string) => void
}) {
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const isFolded = (f: DiffFile) => folded[f.path] ?? f.hunks.reduce((n, h) => n + h.lines.length, 0) > FOLD_LINES
  const byFile = useMemo(() => {
    const map = new Map<string, LineComment[]>()
    for (const c of comments ?? []) map.set(c.path, [...(map.get(c.path) ?? []), c])
    return map
  }, [comments])
  return (
    // In Menlo, the code font.
    <div className={cn('font-[Menlo,ui-monospace,monospace]', className)}>
      {files.map((f) => {
        const open = !isFolded(f)
        return (
          <section key={f.path} data-file={f.path}>
            <Header file={f} open={open} onToggle={() => setFolded((s) => ({ ...s, [f.path]: open }))} />
            {open && (
              <DiffView
                file={f}
                layout={layout}
                wrap={wrap}
                comments={byFile.get(f.path)}
                onComment={onComment && ((r, text) => onComment(f.path, r, text))}
                onRemoveComment={onRemoveComment}
                onQuote={onQuote && ((r, words) => onQuote(f.path, r, words))}
              />
            )}
          </section>
        )
      })}
    </div>
  )
}
