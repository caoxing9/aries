import {
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Copy,
  Download,
  FileText,
  FolderOpen,
  Folder,
  FolderPlus,
  File as FileIcon,
  Pencil,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { ContextMenu as CM } from 'radix-ui'
import { type KeyboardEvent, type ReactNode, useMemo, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { PromptDialog } from '@/components/ui/prompt-dialog'
import { t, tf } from '@/i18n'
import type { Workspace } from '@aries/core/model'
import { revealLabel } from '@/lib/reveal'
import { cn } from '@/lib/utils'
import { notify } from '@/store/app'
import { onAnotherComputer, useHosts } from '../hosts/store'
import { usePanes } from '../tabs/store'
import { ConfirmDialog } from './ConfirmDialog'
import { downloadFile, fileOp, loadDir, openFile, revealFile, select, toggleDir, useFiles } from './files'
import { type Entry, flatten, nameProblem, parentOf, ROOT, type Row } from './paths'
import { WorkingMark } from '@/features/shell/Mark'

const EMPTY: string[] = []

/** What a name dialog is open for. */
type Asking = { op: 'create-file' | 'create-dir'; dir: string } | { op: 'rename'; entry: Entry } | null

/** A row of the tree's menu. */
function MenuItem({
  icon,
  children,
  onSelect,
  destructive,
}: {
  icon: ReactNode
  children: ReactNode
  onSelect: () => void
  destructive?: boolean
}) {
  return (
    <CM.Item
      onSelect={onSelect}
      className={cn(
        'relative flex h-8 items-center gap-2.5 rounded-lg px-2 text-[14px] outline-none select-none',
        'data-[highlighted]:bg-accent data-[disabled]:opacity-50 [&_svg]:size-4 [&_svg]:text-muted-foreground',
        destructive && 'text-destructive [&_svg]:text-destructive',
      )}
    >
      {icon}
      {children}
    </CM.Item>
  )
}

const MenuSeparator = () => <CM.Separator className="mx-1 my-1 h-px bg-border" />

function TreeRow({
  row,
  selected,
  focusable,
  onPick,
  onKeyDown,
  onContextMenu,
}: {
  row: Row
  selected: boolean
  /** The row Tab lands on: the selected one, else the first. */
  focusable: boolean
  onPick: () => void
  onKeyDown: (e: KeyboardEvent) => void
  onContextMenu: () => void
}) {
  const { entry, depth, expanded } = row
  // As an editor's tree: a folder's chevron and its folder, a file's room
  // for a chevron and its page, the names in one column whichever it is.
  const Icon = entry.isDir ? (expanded ? FolderOpen : Folder) : FileText
  const Chevron = expanded ? ChevronDown : ChevronRight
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
        'mx-2 flex h-7 items-center gap-1.5 rounded-lg pr-2 outline-none transition-colors',
        'hover:bg-foreground/[0.06] focus-visible:ring-1 focus-visible:ring-ring/50 focus-visible:ring-inset',
        selected && 'bg-foreground/[0.06]',
      )}
      style={{ paddingLeft: 8 + depth * 14 }}
    >
      <span className="flex shrink-0 items-center gap-1">
        {entry.isDir ? <Chevron className="size-3 text-muted-foreground/60" /> : <span className="w-3" />}
        <Icon className="size-[15px] text-muted-foreground" strokeWidth={1.75} />
      </span>
      <span className="min-w-0 flex-1 truncate text-[14px]">{entry.name}</span>
    </div>
  )
}

/** The workspace's files as a tree, the explorer's Files page: folders open in place, a file opens as a tab. */
export function FileTree({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const listings = useFiles((s) => s.listings[cwd])
  const expanded = useFiles((s) => s.expanded[cwd] ?? EMPTY)
  const picked = useFiles((s) => s.selected[cwd])
  const shown = usePanes((s) => {
    const pane = s.shown[cwd]
    return pane?.kind === 'file' ? pane.path : undefined
  })
  const remote = useHosts((s) => onAnotherComputer(s.state))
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
      notify(t(problem), 'error')
      return
    }
    if (asking.op === 'rename') {
      if (name !== asking.entry.name) void fileOp(cwd, { op: 'rename', path: asking.entry.path, name })
    } else void fileOp(cwd, { op: asking.op, dir: asking.dir, name })
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-panel-page="files">
      <CM.Root>
        <CM.Trigger asChild>
          <div
            ref={list}
            role="tree"
            aria-label={t('Files')}
            className="scroll-thin min-h-0 flex-1 overflow-y-auto pt-1 pb-2"
            onContextMenu={(e) => {
              if (e.target === e.currentTarget) setTarget(null)
            }}
          >
            {!root?.entries ? (
              root?.error ? (
                <div className="flex flex-col items-center gap-3 px-6 pt-16 text-center">
                  <CircleAlert className="size-5 text-destructive" />
                  <p className="text-[12px] text-muted-foreground">{root.error}</p>
                  <Button size="sm" variant="outline" onClick={() => void loadDir(cwd, ROOT)}>
                    <RefreshCw />
                    {t('Try again')}
                  </Button>
                </div>
              ) : (
                <div className="flex h-full items-center justify-center pb-12">
                  <WorkingMark className="size-7" label="Loading" />
                </div>
              )
            ) : (
              rows.map((row, i) => (
                <TreeRow
                  key={row.entry.path}
                  row={row}
                  selected={row.entry.path === shown}
                  focusable={row.entry.path === picked || (i === 0 && !rows.some((r) => r.entry.path === picked))}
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
          <CM.Content className="z-50 min-w-[200px] overflow-hidden rounded-xl border bg-popover p-1 text-popover-foreground shadow-lg">
            <MenuItem icon={<FileIcon />} onSelect={() => setAsking({ op: 'create-file', dir: dirFor(target) })}>
              {t('New file…')}
            </MenuItem>
            <MenuItem icon={<FolderPlus />} onSelect={() => setAsking({ op: 'create-dir', dir: dirFor(target) })}>
              {t('New folder…')}
            </MenuItem>
            {target && (
              <>
                <MenuSeparator />
                <MenuItem icon={<Pencil />} onSelect={() => setAsking({ op: 'rename', entry: target })}>
                  {t('Rename…')}
                </MenuItem>
                <MenuItem icon={<Copy />} onSelect={() => void fileOp(cwd, { op: 'duplicate', path: target.path })}>
                  {t('Duplicate')}
                </MenuItem>
                {/* A copy here, of a file only: the host's, which may be another computer. */}
                {!target.isDir && (
                  <MenuItem icon={<Download />} onSelect={() => void downloadFile(cwd, target.path)}>
                    {t('Download…')}
                  </MenuItem>
                )}
                {/* Another computer's files are not on this one's disk. */}
                {!remote && (
                  <MenuItem icon={<FolderOpen />} onSelect={() => revealFile(cwd, target.path)}>
                    {revealLabel()}
                  </MenuItem>
                )}
                <MenuSeparator />
                <MenuItem icon={<Trash2 />} destructive onSelect={() => setDeleting(target)}>
                  {t('Delete')}
                </MenuItem>
              </>
            )}
          </CM.Content>
        </CM.Portal>
      </CM.Root>
      <PromptDialog
        open={!!asking}
        onOpenChange={(open) => !open && setAsking(null)}
        title={asking?.op === 'rename' ? t('Rename') : asking?.op === 'create-dir' ? t('New folder') : t('New file')}
        initial={asking?.op === 'rename' ? asking.entry.name : ''}
        confirm={t('Save')}
        onSubmit={submitName}
      />
      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={tf('Delete “{}”?', deleting?.name ?? '')}
        description={
          deleting?.isDir
            ? t('The folder and everything in it are removed from the disk. This cannot be undone.')
            : t('The file is removed from the disk. This cannot be undone.')
        }
        confirm={t('Delete')}
        onConfirm={() => deleting && void fileOp(cwd, { op: 'delete', path: deleting.path })}
      />
    </div>
  )
}
