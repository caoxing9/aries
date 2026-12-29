import { useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import type { DiffFile, LineComment } from '@aries/core/diffRows'
import { DiffView, type LineRange } from './DiffView'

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
  comments?: LineComment[]
  onComment?: (path: string, range: LineRange, text: string) => void
  onRemoveComment?: (id: string) => void
  onQuote?: (path: string, range: LineRange, words: string) => void
}) {
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const isFolded = (f: DiffFile) => folded[f.path] ?? f.hunks.reduce((n, h) => n + h.lines.length, 0) > FOLD_LINES
  const byFile = useMemo(() => {
    const map = new Map<string, LineComment[]>()
    for (const c of comments ?? []) {
      const bucket = map.get(c.path)
      if (bucket) bucket.push(c)
      else map.set(c.path, [c])
    }
    return map
  }, [comments])
  return (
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
