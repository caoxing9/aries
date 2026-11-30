import { Dialog as D } from 'radix-ui'
import { CircleAlert, FileText, LoaderCircle, MessagesSquare, Paperclip, X } from 'lucide-react'
import { type DragEvent, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { fileSize } from './lib'
import { addFiles, type Attachment, removeAttachment, useConversation } from './store'

const NONE: Attachment[] = []

/** What waits in a composer to go with the message: pictures as thumbnails, files with their state. */
export function AttachmentChips({ attachKey }: { attachKey: string }) {
  const list = useConversation((s) => s.attachments[attachKey] ?? NONE)
  const [shown, setShown] = useState<string | null>(null)
  if (list.length === 0) return null
  return (
    <div className="flex flex-wrap gap-2 px-3 pt-3" data-testid="attachments">
      {list.map((a) =>
        a.kind === 'image' ? (
          <div key={a.id} className="group/chip relative">
            <button
              type="button"
              title={a.name}
              onClick={() => setShown(a.url)}
              className="block size-14 overflow-hidden rounded-lg border bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <img src={a.url} alt={a.name} className="size-full object-cover" />
            </button>
            <RemoveButton onClick={() => removeAttachment(attachKey, a.id)} name={a.name} />
          </div>
        ) : (
          <div
            key={a.id}
            className={cn(
              'group/chip relative flex h-14 max-w-60 items-center gap-2.5 rounded-lg border bg-background py-2 pr-3 pl-2',
              a.status === 'failed' && 'border-destructive/40',
            )}
            title={a.name}
          >
            <span
              className={cn(
                'flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground',
                a.context && 'bg-primary/10 text-primary',
              )}
            >
              {a.status === 'uploading' ? (
                <LoaderCircle className="size-4 animate-spin" />
              ) : a.status === 'failed' ? (
                <CircleAlert className="size-4 text-destructive" />
              ) : a.context ? (
                <MessagesSquare className="size-4" />
              ) : (
                <FileText className="size-4" />
              )}
            </span>
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-[12.5px] font-medium">{a.name}</span>
              <span className="truncate text-[11.5px] text-muted-foreground">
                {a.context
                  ? 'Earlier conversation'
                  : a.status === 'uploading'
                    ? 'Uploading…'
                    : a.status === 'failed'
                      ? 'Upload failed'
                      : fileSize(a.size)}
              </span>
            </span>
            <RemoveButton onClick={() => removeAttachment(attachKey, a.id)} name={a.name} />
          </div>
        ),
      )}
      <ImageViewer url={shown} onClose={() => setShown(null)} />
    </div>
  )
}

function RemoveButton({ onClick, name }: { onClick: () => void; name: string }) {
  return (
    <button
      type="button"
      title={`Remove ${name}`}
      aria-label={`Remove ${name}`}
      onClick={onClick}
      className={cn(
        'absolute -top-1.5 -right-1.5 flex size-5 items-center justify-center rounded-full border bg-popover text-muted-foreground shadow-sm',
        'opacity-0 transition-opacity group-hover/chip:opacity-100 hover:text-foreground focus-visible:opacity-100',
      )}
    >
      <X className="size-3" />
    </button>
  )
}

/** A picture, large, over everything; Esc or a click puts it away. */
export function ImageViewer({ url, onClose }: { url: string | null; onClose: () => void }) {
  return (
    <D.Root open={!!url} onOpenChange={(open) => !open && onClose()}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[2px]" onClick={onClose} />
        <D.Content
          className="fixed top-1/2 left-1/2 z-50 max-h-[88vh] max-w-[88vw] -translate-x-1/2 -translate-y-1/2 outline-none"
          onClick={onClose}
        >
          <D.Title className="sr-only">Picture</D.Title>
          <D.Description className="sr-only">The picture, full size</D.Description>
          {url && <img src={url} alt="" className="max-h-[88vh] max-w-[88vw] rounded-lg object-contain shadow-2xl" />}
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}

/** The + in the composer's toolbar: files from the computer (pictures go as pictures). */
export function AttachButton({ attachKey }: { attachKey: string }) {
  const input = useRef<HTMLInputElement>(null)
  return (
    <>
      <Button variant="ghost"
        size="icon"
        className="size-7 rounded-md text-muted-foreground hover:text-foreground"
        title="Attach files or pictures"
        aria-label="Attach files or pictures"
        onClick={() => input.current?.click()}
      >
        <Paperclip className="size-4" />
      </Button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        data-testid="attach-input"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (files.length) void addFiles(attachKey, files)
        }}
      />
    </>
  )
}

const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files')

/** Files dragged over an area: where they are dropped, they attach to composer `key`. */
export function useFileDrop(key: string | undefined) {
  const [over, setOver] = useState(false)
  const depth = useRef(0)
  if (!key) return { over: false, handlers: {} }
  return {
    over,
    handlers: {
      onDragEnter: (e: DragEvent) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        depth.current += 1
        setOver(true)
      },
      onDragOver: (e: DragEvent) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
      },
      onDragLeave: (e: DragEvent) => {
        if (!hasFiles(e)) return
        depth.current = Math.max(0, depth.current - 1)
        if (depth.current === 0) setOver(false)
      },
      onDrop: (e: DragEvent) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        depth.current = 0
        setOver(false)
        const files = Array.from(e.dataTransfer.files)
        if (files.length) void addFiles(key, files)
      },
    },
  }
}

/** Over an area while files are dragged onto it. */
export function DropOverlay({ shown }: { shown: boolean }) {
  if (!shown) return null
  return (
    <div className="pointer-events-none absolute inset-2 z-30 flex items-center justify-center rounded-2xl border-2 border-dashed border-primary/50 bg-background/80 backdrop-blur-[1px]">
      <div className="flex flex-col items-center gap-2 text-[13.5px] text-muted-foreground">
        <Paperclip className="size-6 text-primary" />
        Drop to attach
      </div>
    </div>
  )
}
