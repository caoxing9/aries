import { CircleAlert, Download, File, FileImage, FolderTree, LoaderCircle, RefreshCw, TriangleAlert, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Workspace } from '@/lib/model'
import { cn } from '@/lib/utils'
import { CodeEditor, forgetEditor } from './CodeEditor'
import { ConfirmDialog } from './ConfirmDialog'
import {
  closeFile,
  downloadFile,
  editFile,
  fileKey,
  isDirty,
  loadDir,
  type OpenFile,
  refreshTree,
  reloadFile,
  saveFile,
  showFile,
  showTree,
  useFiles,
} from './files'
import { FileTree } from './FileTree'
import { formatSize, imageType, nameOf, ROOT } from './paths'
import { FilePreview, previewType } from '../timeline/Preview'

const EMPTY: string[] = []

function FileTab({
  cwd,
  path,
  active,
  onClose,
}: {
  cwd: string
  path: string
  active: boolean
  onClose: () => void
}) {
  const dirty = useFiles((s) => isDirty(s.files[fileKey(cwd, path)]))
  const Icon = imageType(path) ? FileImage : File
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [active])
  return (
    <div
      ref={ref}
      role="tab"
      aria-selected={active}
      tabIndex={0}
      title={path}
      onClick={() => showFile(cwd, path)}
      onAuxClick={(e) => e.button === 1 && onClose()}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          showFile(cwd, path)
        }
      }}
      className={cn(
        'group flex h-7 max-w-44 min-w-0 shrink-0 items-center gap-1.5 rounded-md pr-1 pl-2 text-[12.5px] outline-none',
        'focus-visible:ring-2 focus-visible:ring-ring/40',
        active ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
      )}
    >
      <Icon className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{nameOf(path)}</span>
      <button
        type="button"
        aria-label={`Close ${nameOf(path)}`}
        title={dirty ? 'Unsaved changes' : 'Close'}
        onClick={(e) => {
          e.stopPropagation()
          onClose()
        }}
        className="group/x relative flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-foreground/10 hover:text-foreground"
      >
        {dirty ? (
          <>
            <span className="size-2 rounded-full bg-foreground/60 group-hover/x:hidden" />
            <X className="hidden size-3 group-hover/x:block" />
          </>
        ) : (
          <X className={cn('size-3', active ? 'opacity-70' : 'opacity-0 group-hover:opacity-70')} />
        )}
      </button>
    </div>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">{children}</div>
}

function Note({ icon, title, detail, children }: { icon: React.ReactNode; title: string; detail?: string; children?: React.ReactNode }) {
  return (
    <Centered>
      <div className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">{icon}</div>
      <div>
        <p className="text-[13px] font-medium">{title}</p>
        {detail && <p className="mt-0.5 text-[12.5px] text-muted-foreground">{detail}</p>}
      </div>
      {children && <div className="flex gap-2">{children}</div>}
    </Centered>
  )
}

/** A small image (an icon) is shown larger, in whole steps, its pixels kept sharp. */
function scaleOf(size: { w: number; h: number } | null): number {
  if (!size) return 1
  const longest = Math.max(size.w, size.h)
  return longest > 0 && longest < 96 ? Math.min(8, Math.floor(160 / longest)) : 1
}

function ImagePreview({ file }: { file: OpenFile }) {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const scale = scaleOf(size)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"
        style={{
          backgroundColor: 'var(--muted)',
          backgroundImage:
            'linear-gradient(45deg, var(--accent) 25%, transparent 25%), linear-gradient(-45deg, var(--accent) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--accent) 75%), linear-gradient(-45deg, transparent 75%, var(--accent) 75%)',
          backgroundSize: '16px 16px',
          backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0',
        }}
      >
        <img
          src={file.imageUrl}
          alt={nameOf(file.path)}
          onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
          className="max-h-full max-w-full rounded-sm object-contain shadow-sm"
          style={scale > 1 && size ? { width: size.w * scale, height: size.h * scale, imageRendering: 'pixelated' } : undefined}
          draggable={false}
        />
      </div>
      <div className="flex h-7 shrink-0 items-center gap-3 border-t px-3 text-[11.5px] text-muted-foreground tabular-nums">
        {size && (
          <span>
            {size.w} × {size.h}
          </span>
        )}
        <span>{formatSize(file.size)}</span>
        {scale > 1 && <span>shown at {scale}×</span>}
      </div>
    </div>
  )
}

/** An open file: its path, Save and Download, then the editor or the image. */
function FileView({ cwd, path }: { cwd: string; path: string }) {
  const key = fileKey(cwd, path)
  const file = useFiles((s) => s.files[key])
  if (!file) return null
  const dirty = isDirty(file)
  const parts = path.split('/')
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b pr-2 pl-3">
        <div className="selectable flex min-w-0 flex-1 items-center gap-1 truncate font-mono text-[12px]" title={path}>
          {parts.map((part, i) => (
            <span key={`${i}-${part}`} className={cn('shrink-0', i < parts.length - 1 ? 'text-muted-foreground' : 'text-foreground')}>
              {part}
              {i < parts.length - 1 && <span className="ml-1 text-muted-foreground/50">/</span>}
            </span>
          ))}
        </div>
        {file.saving ? (
          <span className="flex items-center gap-1 text-[12px] text-muted-foreground">
            <LoaderCircle className="size-3 animate-spin" />
            Saving…
          </span>
        ) : (
          dirty && <span className="text-[12px] text-muted-foreground">Unsaved</span>
        )}
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground" title="Download…" aria-label="Download" onClick={() => void downloadFile(cwd, path)}>
          <Download className="size-3.5" />
        </Button>
        {file.kind === 'text' && file.status === 'ready' && (
          <Button size="sm" variant={dirty ? 'default' : 'secondary'} disabled={!dirty || file.saving} title="Save (⌘S)" onClick={() => void saveFile(cwd, path)}>
            Save
          </Button>
        )}
      </div>
      {file.conflict && (
        <div className="flex shrink-0 items-start gap-2 border-b border-warning/30 bg-warning/10 px-3 py-2 text-[12.5px]">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span className="min-w-0 flex-1">This file changed on disk since you opened it. Reload it to see the latest, or overwrite it with yours.</span>
          <Button size="sm" variant="outline" className="h-6 px-2" onClick={() => void reloadFile(cwd, path)}>
            Reload
          </Button>
          <Button size="sm" variant="outline" className="h-6 px-2" onClick={() => void saveFile(cwd, path, { overwrite: true })}>
            Overwrite
          </Button>
        </div>
      )}
      {file.status === 'loading' ? (
        <Centered>
          <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
        </Centered>
      ) : file.status === 'error' ? (
        <Note icon={<CircleAlert className="size-5 text-destructive" />} title={`Could not open ${nameOf(path)}`} detail={file.error}>
          <Button size="sm" variant="outline" onClick={() => void reloadFile(cwd, path)}>
            <RefreshCw />
            Try again
          </Button>
          <Button size="sm" variant="outline" onClick={() => void downloadFile(cwd, path)}>
            <Download />
            Download…
          </Button>
        </Note>
      ) : file.kind === 'image' ? (
        previewType(path) && file.imageUrl ? (
          <FilePreview url={file.imageUrl} type={previewType(path) as string} name={nameOf(path)} />
        ) : (
          <ImagePreview file={file} />
        )
      ) : file.kind === 'binary' ? (
        <Note icon={<File className="size-5" />} title="This file can’t be shown as text" detail={formatSize(file.size)}>
          <Button size="sm" variant="outline" onClick={() => void downloadFile(cwd, path)}>
            <Download />
            Download…
          </Button>
        </Note>
      ) : (
        <div className="min-h-0 flex-1">
          <CodeEditor
            stateKey={key}
            version={file.version}
            fileName={nameOf(path)}
            doc={file.draft}
            onChange={(text) => editFile(cwd, path, text)}
            onSave={() => void saveFile(cwd, path)}
          />
        </div>
      )}
    </div>
  )
}

/** The right panel: the workspace's tree, and the files opened from it as tabs. */
export function FilesPanel({ workspace }: { workspace: Workspace }) {
  const cwd = workspace.directory
  const tabs = useFiles((s) => s.tabs[cwd] ?? EMPTY)
  const active = useFiles((s) => s.active[cwd] ?? null)
  const [closing, setClosing] = useState<string | null>(null)

  useEffect(() => {
    // Read the first time, read again each time the panel opens.
    if (useFiles.getState().listings[cwd]?.[ROOT]) void refreshTree(cwd)
    else void loadDir(cwd, ROOT)
  }, [cwd])

  const close = (path: string) => {
    if (isDirty(useFiles.getState().files[fileKey(cwd, path)])) setClosing(path)
    else discard(path)
  }
  const discard = (path: string) => {
    forgetEditor(fileKey(cwd, path))
    closeFile(cwd, path)
  }

  return (
    <div className="flex h-full flex-col bg-background" data-panel="files">
      <div role="tablist" aria-label="Files" className="flex h-10 shrink-0 items-center gap-0.5 overflow-x-auto border-b pr-1.5 [scrollbar-width:none]">
        {/* The tree's tab stays in reach however far the file tabs scroll. */}
        <div className="sticky left-0 z-10 flex shrink-0 items-center self-stretch bg-background pl-1.5">
          <button
            type="button"
            role="tab"
            aria-selected={active === null}
            onClick={() => showTree(cwd)}
            className={cn(
              'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12.5px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/40',
              active === null ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
            )}
          >
            <FolderTree className="size-3.5" />
            Files
          </button>
          {tabs.length > 0 && <div className="mx-1 h-4 w-px shrink-0 bg-border" />}
        </div>
        {tabs.map((path) => (
          <FileTab key={path} cwd={cwd} path={path} active={path === active} onClose={() => close(path)} />
        ))}
      </div>
      {active ? <FileView key={active} cwd={cwd} path={active} /> : <FileTree workspace={workspace} />}
      <ConfirmDialog
        open={!!closing}
        onOpenChange={(open) => !open && setClosing(null)}
        title={`Close ${closing ? nameOf(closing) : ''} without saving?`}
        description="What you changed since the last save will be lost."
        confirm="Discard changes"
        onConfirm={() => closing && discard(closing)}
      />
    </div>
  )
}
