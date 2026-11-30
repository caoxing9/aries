import {
  ChevronRight,
  ChevronsDownUp,
  CircleAlert,
  ClipboardCopy,
  Copy,
  Download,
  File,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { ContextMenu as CM } from 'radix-ui'
import { type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import { folderName, type Workspace } from '@/lib/model'
import { cn } from '@/lib/utils'
import { notify } from '@/store/app'
import { ConfirmDialog } from './ConfirmDialog'
import { collapseAll, downloadFile, fileOp, loadDir, openFile, refreshTree, select, toggleDir, useFiles } from './files'
import { type Entry, flatten, nameProblem, parentOf, ROOT, type Row } from './paths'

const EMPTY: string[] = []

/** What a name dialog is open for. */
type Asking = { op: 'create-file' | 'create-dir'; dir: string } | { op: 'rename'; entry: Entry } | null

function MenuItem({ icon, children, onSelect, destructive }: { icon: ReactNode; children: ReactNode; onSelect: () => void; destructive?: boolean }) {
  return (
    <CM.Item
      onSelect={onSelect}
      className={cn(
        'relative flex items-center gap-2 rounded-md px-2 py-1.5 text-[13px] outline-none select-none',
        'data-[highlighted]:bg-accent data-[disabled]:opacity-50 [&_svg]:size-4 [&_svg]:text-muted-foreground',
        destructive && 'text-destructive [&_svg]:text-destructive',
      )}
    >
      {icon}
      {children}
    </CM.Item>
  )
}

const MenuSeparator = () => <CM.Separator className="-mx-1 my-1 h-px bg-border" />

function TreeRow({
  row,
  selected,
  focusable,
  loading,
  onPick,
  onKeyDown,
  onContextMenu,
}: {
  row: Row
  selected: boolean
  /** The row Tab lands on: the selected one, else the first. */
  focusable: boolean
  loading: boolean
  onPick: () => void
  onKeyDown: (e: KeyboardEvent) => void
  onContextMenu: () => void
}) {
  const { entry, depth, expanded } = row
  const Icon = entry.isDir ? (expanded ? FolderOpen : Folder) : File
  return (
    <div
      role="treeitem"
      aria-level={depth + 1}
      aria-selected={selected}
      aria-expanded={entry.isDir ? expanded : undefined}
      tabIndex={focusable ? 0 : -1}
      data-path={entry.path}
      onClick={onPick}
      onKeyDown={onKeyDown}
      onContextMenu={onContextMenu}
      title={entry.path}
      className={cn(
        'mx-1.5 flex h-7 items-center gap-1 rounded-md pr-2 text-[13px] outline-none',
        'focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:ring-inset',
        selected ? 'bg-accent text-foreground' : 'text-foreground/85 hover:bg-accent/60',
      )}
      style={{ paddingLeft: 6 + depth * 14 }}
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground/80">
        {entry.isDir &&
          (loading ? (
            <LoaderCircle className="size-3 animate-spin" />
          ) : (
            <ChevronRight className={cn('size-3.5 transition-transform duration-150', expanded && 'rotate-90')} />
          ))}
      </span>
      <Icon className={cn('size-4 shrink-0', entry.isDir ? 'text-primary/75' : 'text-muted-foreground')} />
      <span className="ml-0.5 min-w-0 truncate">{entry.name}</span>
    </div>
  )
}

/** The workspace's files as a tree: folders open in place, files open in a tab. */
export function FileTree({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const listings = useFiles((s) => s.listings[cwd])
  const expanded = useFiles((s) => s.expanded[cwd] ?? EMPTY)
  const selected = useFiles((s) => s.selected[cwd])
  const list = useRef<HTMLDivElement>(null)
  const [target, setTarget] = useState<Entry | null>(null)
  const [asking, setAsking] = useState<Asking>(null)
  const [deleting, setDeleting] = useState<Entry | null>(null)

  const rows = useMemo(() => {
    const entries = Object.fromEntries(Object.entries(listings ?? {}).map(([dir, l]) => [dir, l.entries]))
    return flatten(entries, new Set(expanded))
  }, [listings, expanded])
  const root = listings?.[ROOT]

  const focusRow = (path: string) => {
    select(cwd, path)
    const row = () => list.current?.querySelector<HTMLElement>(`[data-path="${CSS.escape(path)}"]`)
    // At once when the row is there, so the next key lands on it; else once it is drawn.
    const now = row()
    if (now) now.focus()
    else requestAnimationFrame(() => row()?.focus())
  }

  const pick = (entry: Entry) => {
    select(cwd, entry.path)
    if (entry.isDir) toggleDir(cwd, entry.path)
    else openFile(cwd, entry.path)
  }

  /** A folder to create in: the folder itself, or the one holding the file. */
  const dirFor = (entry: Entry | null) => (!entry ? ROOT : entry.isDir ? entry.path : parentOf(entry.path))

  const onKeyDown = (e: KeyboardEvent, index: number) => {
    const row = rows[index]
    const go = (i: number) => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, i))]
      if (next) focusRow(next.entry.path)
    }
    switch (e.key) {
      case 'ArrowDown':
        go(index + 1)
        break
      case 'ArrowUp':
        go(index - 1)
        break
      case 'Home':
        go(0)
        break
      case 'End':
        go(rows.length - 1)
        break
      case 'ArrowRight':
        if (row.entry.isDir && !row.expanded) toggleDir(cwd, row.entry.path, true)
        else if (row.entry.isDir) go(index + 1)
        break
      case 'ArrowLeft':
        if (row.entry.isDir && row.expanded) toggleDir(cwd, row.entry.path, false)
        else if (row.depth > 0) focusRow(parentOf(row.entry.path))
        break
      case 'Enter':
      case ' ':
        pick(row.entry)
        break
      case 'F2':
        setAsking({ op: 'rename', entry: row.entry })
        break
      case 'Delete':
      case 'Backspace':
        if (e.key === 'Delete' || e.metaKey) setDeleting(row.entry)
        else return
        break
      default:
        return
    }
    e.preventDefault()
  }

  const submitName = (name: string) => {
    if (!asking) return
    const problem = nameProblem(name)
    if (problem) {
      notify(problem, 'error')
      return
    }
    if (asking.op === 'rename') {
      if (name !== asking.entry.name) void fileOp(cwd, { op: 'rename', path: asking.entry.path, name })
    } else void fileOp(cwd, { op: asking.op, dir: asking.dir, name })
  }

  const absolute = (entry: Entry) => `${cwd.replace(/\/+$/, '')}/${entry.path}`

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-0.5 pr-1.5 pl-3">
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-semibold tracking-wide text-muted-foreground uppercase" title={cwd}>
          {folderName(cwd)}
        </span>
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground" title="New file" aria-label="New file" onClick={() => setAsking({ op: 'create-file', dir: dirFor(selectedEntry(rows, selected)) })}>
          <FilePlus className="size-3.5" />
        </Button>
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground" title="New folder" aria-label="New folder" onClick={() => setAsking({ op: 'create-dir', dir: dirFor(selectedEntry(rows, selected)) })}>
          <FolderPlus className="size-3.5" />
        </Button>
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground" title="Refresh" aria-label="Refresh" onClick={() => void refreshTree(cwd)}>
          <RefreshCw className={cn('size-3.5', root?.loading && 'animate-spin')} />
        </Button>
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground" title="Collapse folders" aria-label="Collapse folders" onClick={() => collapseAll(cwd)}>
          <ChevronsDownUp className="size-3.5" />
        </Button>
      </div>
      <CM.Root>
        <CM.Trigger asChild>
          <div
            ref={list}
            role="tree"
            aria-label="Files"
            className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-3"
            onContextMenu={(e) => {
              if (e.target === e.currentTarget) setTarget(null)
            }}
          >
            {!root?.entries ? (
              root?.error ? (
                <div className="flex flex-col items-center gap-3 px-6 pt-16 text-center">
                  <CircleAlert className="size-5 text-destructive" />
                  <p className="text-[12.5px] text-muted-foreground">{root.error}</p>
                  <Button size="sm" variant="outline" onClick={() => void loadDir(cwd, ROOT)}>
                    <RefreshCw />
                    Try again
                  </Button>
                </div>
              ) : (
                <div className="flex items-center justify-center gap-2 pt-16 text-[12.5px] text-muted-foreground">
                  <LoaderCircle className="size-3.5 animate-spin" />
                  Loading files…
                </div>
              )
            ) : rows.length === 0 ? (
              <div className="flex flex-col items-center gap-1 px-6 pt-16 text-center">
                <p className="text-[13px] font-medium">This folder is empty</p>
                <p className="text-[12.5px] text-muted-foreground">Right-click to add a file or a folder.</p>
              </div>
            ) : (
              rows.map((row, i) => (
                <TreeRow
                  key={row.entry.path}
                  row={row}
                  selected={row.entry.path === selected}
                  focusable={row.entry.path === selected || (i === 0 && !rows.some((r) => r.entry.path === selected))}
                  loading={row.entry.isDir && row.expanded && !!listings?.[row.entry.path]?.loading && !listings?.[row.entry.path]?.entries}
                  onPick={() => pick(row.entry)}
                  onKeyDown={(e) => onKeyDown(e, i)}
                  onContextMenu={() => {
                    setTarget(row.entry)
                    select(cwd, row.entry.path)
                  }}
                />
              ))
            )}
          </div>
        </CM.Trigger>
        <CM.Portal>
          <CM.Content className="z-50 min-w-48 overflow-hidden rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg">
            <MenuItem icon={<FilePlus />} onSelect={() => setAsking({ op: 'create-file', dir: dirFor(target) })}>
              New file…
            </MenuItem>
            <MenuItem icon={<FolderPlus />} onSelect={() => setAsking({ op: 'create-dir', dir: dirFor(target) })}>
              New folder…
            </MenuItem>
            {target ? (
              <>
                <MenuSeparator />
                <MenuItem icon={<Pencil />} onSelect={() => setAsking({ op: 'rename', entry: target })}>
                  Rename…
                </MenuItem>
                <MenuItem icon={<Copy />} onSelect={() => void fileOp(cwd, { op: 'duplicate', path: target.path })}>
                  Duplicate
                </MenuItem>
                {!target.isDir && (
                  <MenuItem icon={<Download />} onSelect={() => void downloadFile(cwd, target.path)}>
                    Download…
                  </MenuItem>
                )}
                <MenuSeparator />
                <MenuItem icon={<ClipboardCopy />} onSelect={() => void navigator.clipboard.writeText(target.path)}>
                  Copy relative path
                </MenuItem>
                <MenuItem icon={<FolderSearch />} onSelect={() => void window.sophon.revealPath(absolute(target))}>
                  Reveal in Finder
                </MenuItem>
                <MenuSeparator />
                <MenuItem icon={<Trash2 />} destructive onSelect={() => setDeleting(target)}>
                  Delete…
                </MenuItem>
              </>
            ) : (
              <>
                <MenuSeparator />
                <MenuItem icon={<RefreshCw />} onSelect={() => void refreshTree(cwd)}>
                  Refresh
                </MenuItem>
              </>
            )}
          </CM.Content>
        </CM.Portal>
      </CM.Root>
      <PromptDialog
        open={!!asking}
        onOpenChange={(open) => !open && setAsking(null)}
        title={
          asking?.op === 'rename'
            ? `Rename ${asking.entry.isDir ? 'folder' : 'file'}`
            : `New ${asking?.op === 'create-dir' ? 'folder' : 'file'}${asking && asking.dir !== ROOT ? ` in ${asking.dir}` : ''}`
        }
        initial={asking?.op === 'rename' ? asking.entry.name : ''}
        confirm={asking?.op === 'rename' ? 'Rename' : 'Create'}
        onSubmit={submitName}
      />
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete “${deleting?.name ?? ''}”?`}
        description={
          deleting?.isDir
            ? 'The folder and everything in it are removed from the disk. This cannot be undone.'
            : 'The file is removed from the disk. This cannot be undone.'
        }
        confirm="Delete"
        onConfirm={() => deleting && void fileOp(cwd, { op: 'delete', path: deleting.path })}
      />
    </div>
  )
}

function selectedEntry(rows: Row[], path: string | undefined): Entry | null {
  return rows.find((r) => r.entry.path === path)?.entry ?? null
}
