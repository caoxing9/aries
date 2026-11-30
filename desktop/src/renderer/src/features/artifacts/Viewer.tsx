// The files a conversation made, large, over the whole window (NSH's
// `artifacts::viewer`): the one shown, its name and place among them over
// it, arrows (and ← →) to the ones beside it, Escape or the cross to
// close. A picture zooms, turns and flips as a message's does.

import { ChevronLeft, ChevronRight, FlipHorizontal, FolderOpen, Maximize2, Minus, Plus, RotateCw, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from '@/i18n'
import { cn } from '@/lib/utils'
import { useBlobUrl } from './useBlobUrl'
import {
  type Artifact,
  attachArtifact,
  badge,
  bytesOf,
  closeViewer,
  openArtifact,
  revealArtifact,
  stepArtifact,
  useArtifacts,
  useOnThisMac,
} from './store'

function Round({
  label,
  size,
  enabled = true,
  onClick,
  children,
}: {
  label: string
  size: number
  enabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-disabled={!enabled}
      onClick={(e) => {
        e.stopPropagation()
        if (enabled) onClick()
      }}
      className={cn(
        'pointer-events-auto flex shrink-0 items-center justify-center rounded-full bg-black/45 text-white outline-none hover:bg-black/70 focus-visible:ring-2 focus-visible:ring-white/60',
        !enabled && 'opacity-30',
      )}
      style={{ width: size, height: size }}
    >
      <span className="flex [&_svg]:size-full" style={{ width: size * 0.45, height: size * 0.45 }}>
        {children}
      </span>
    </button>
  )
}

const STEP = 1.25
const LIMITS = [0.25, 8] as const

/** A picture to zoom (the buttons, ⌘ and the wheel), drag about once zoomed, turn and flip; a press beside it closes. */
function Picture({ url }: { url: string | null }) {
  const [scale, setScale] = useState(1)
  const [turns, setTurns] = useState(0)
  const [mirrored, setMirrored] = useState(false)
  const [at, setAt] = useState({ x: 0, y: 0 })
  const drag = useRef<{ x: number; y: number; from: { x: number; y: number }; moved: boolean } | null>(null)
  const zoom = (to: number) => {
    const next = Math.min(LIMITS[1], Math.max(LIMITS[0], to))
    setScale(next)
    if (next <= 1) setAt({ x: 0, y: 0 })
  }
  const tool = (label: string, icon: ReactNode, onClick: () => void) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className="flex size-8 items-center justify-center rounded-full text-white outline-none hover:bg-white/16 [&_svg]:size-4"
    >
      {icon}
    </button>
  )
  return (
    <div className="absolute inset-0 bg-black/55">
      <div
        className={cn('absolute inset-0 overflow-hidden', scale > 1 && 'cursor-grab')}
        onClick={() => {
          if (!drag.current?.moved) closeViewer()
        }}
        onWheel={(e) => zoom(scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1))}
        onPointerDown={(e) => {
          if (scale <= 1) return
          drag.current = { x: e.clientX, y: e.clientY, from: at, moved: false }
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d) return
          const dx = e.clientX - d.x
          const dy = e.clientY - d.y
          if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true
          setAt({ x: d.from.x + dx, y: d.from.y + dy })
        }}
        onPointerUp={() => {
          setTimeout(() => (drag.current = null))
        }}
      >
        <div
          className="absolute inset-4 flex items-center justify-center transition-transform duration-200 ease-out motion-reduce:transition-none"
          style={{ transform: `translate(${at.x}px, ${at.y}px) scale(${scale}) rotate(${turns * 90}deg)` }}
        >
          {url && (
            <img
              src={url}
              alt=""
              draggable={false}
              className="size-full object-contain"
              style={{ transform: mirrored ? 'scaleX(-1)' : undefined }}
            />
          )}
        </div>
      </div>
      <div className="pointer-events-none absolute right-0 bottom-5 left-0 flex justify-center">
        <div className="pointer-events-auto flex items-center gap-0.5 rounded-full bg-black/60 p-1">
          {tool(t('Zoom out'), <Minus />, () => zoom(scale / STEP))}
          {tool(t('Zoom in'), <Plus />, () => zoom(scale * STEP))}
          {tool(t('Rotate'), <RotateCw />, () => setTurns((n) => n + 1))}
          {tool(t('Flip'), <FlipHorizontal />, () => setMirrored((m) => !m))}
          {tool(t('Actual fit'), <Maximize2 />, () => {
            zoom(1)
            setTurns(0)
            setMirrored(false)
          })}
        </div>
      </div>
    </div>
  )
}

/** A file this preview does not draw: its kind, its name, why, and its app. */
function KindOnly({ artifact, why }: { artifact: Artifact; why?: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <span className="font-mono text-[28px] font-bold text-muted-foreground">{badge(artifact)}</span>
      <span className="text-[14px] text-foreground">{artifact.name}</span>
      <span className="text-[12px] text-muted-foreground">{why ?? t("This file can't be shown here")}</span>
      <button
        type="button"
        onClick={() => void openArtifact(artifact.path)}
        className="mt-1 h-8 rounded-lg bg-secondary px-3 text-[13px] font-medium text-secondary-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {t('Open in its app')}
      </button>
    </div>
  )
}

/** A page, as it is, scripts off as every preview's. */
function Page({ artifact }: { artifact: Artifact }) {
  const [html, setHtml] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    bytesOf(artifact)
      .then((b) => live && setHtml(new TextDecoder().decode(b)))
      .catch((e: Error) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [artifact.path, artifact.modified])
  if (error) return <KindOnly artifact={artifact} why={error} />
  if (html === null) return null
  return <iframe title={artifact.name} sandbox="" srcDoc={html} className="size-full flex-1 border-0" />
}

/** A PDF in Chromium's viewer. */
function Pdf({ artifact }: { artifact: Artifact }) {
  const url = useBlobUrl(artifact)
  if (!url) return null
  return <iframe title={artifact.name} src={`${url}#toolbar=0&navpanes=0`} className="absolute inset-0 size-full border-0" />
}

function Media({ artifact }: { artifact: Artifact }) {
  const url = useBlobUrl(artifact)
  if (!url) return null
  return <video src={url} controls className="size-full flex-1 bg-black object-contain" />
}

/** `artifact` as it is: a page, a PDF or a video drawn from its file; anything else its kind and its app. */
function Shown({ artifact, here }: { artifact: Artifact; here: boolean }) {
  const ext = artifact.extension.replace(/^\./, '').toLowerCase()
  let inner: ReactNode
  if (artifact.kind === 'page' || ext === 'html' || ext === 'htm') inner = <Page artifact={artifact} />
  else if (ext === 'pdf' && here)
    inner = <Pdf artifact={artifact} />
  else if (artifact.kind === 'video') inner = <Media artifact={artifact} />
  else inner = <KindOnly artifact={artifact} />
  // In a sheet of the page's colour, the arrows' room on either side.
  return (
    <div className="absolute inset-0 flex bg-black/55 px-[72px] pt-16 pb-6" onClick={closeViewer}>
      <div className="relative flex flex-1 overflow-hidden rounded-lg bg-background" onClick={(e) => e.stopPropagation()}>
        {inner}
      </div>
    </div>
  )
}

export function ArtifactViewer() {
  const viewer = useArtifacts((s) => s.viewer)
  const here = useOnThisMac()
  const artifact = viewer?.list[viewer.at]
  const picture = !!artifact && artifact.kind === 'image'
  const pictureUrl = useBlobUrl(artifact ?? { path: '', name: '', folder: '', extension: '', kind: '', source: '', size: 0, modified: 0 }, picture)

  useEffect(() => {
    if (!viewer) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') stepArtifact(-1)
      else if (e.key === 'ArrowRight') stepArtifact(1)
      else if (e.key === 'Escape') closeViewer()
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [!!viewer])

  if (!viewer || !artifact) return null
  const count = viewer.list.length
  const at = viewer.at
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={artifact.name} className="fixed inset-0 z-50 select-none" data-artifact-viewer>
      {picture ? <Picture key={artifact.path} url={pictureUrl} /> : <Shown key={artifact.path} artifact={artifact} here={here} />}
      <div className="pointer-events-none absolute top-4 right-4 left-4 flex items-center gap-3">
        <div className="flex h-8 min-w-0 shrink items-center gap-2 rounded-full bg-black/45 px-3">
          <span className="truncate text-[12px] font-medium text-white">{artifact.name}</span>
          {count > 1 && (
            <span className="shrink-0 font-mono text-[11px] text-white/70">
              {at + 1} / {count}
            </span>
          )}
        </div>
        <div className="flex-1" />
        <div className="flex items-center gap-2">
          {here && (
            <>
              <Round
                label={t('Attach to message')}
                size={32}
                onClick={() => {
                  void attachArtifact(artifact)
                  closeViewer()
                }}
              >
                <Plus />
              </Round>
              <Round label={t('Show in Finder')} size={32} onClick={() => void revealArtifact(artifact.path)}>
                <FolderOpen />
              </Round>
            </>
          )}
          <Round label={t('Close')} size={32} onClick={closeViewer}>
            <X />
          </Round>
        </div>
      </div>
      {count > 1 && (
        <>
          <div className="pointer-events-none absolute top-0 bottom-0 left-4 flex items-center">
            <Round label={t('Previous')} size={40} enabled={at > 0} onClick={() => stepArtifact(-1)}>
              <ChevronLeft />
            </Round>
          </div>
          <div className="pointer-events-none absolute top-0 right-4 bottom-0 flex items-center">
            <Round label={t('Next file')} size={40} enabled={at + 1 < count} onClick={() => stepArtifact(1)}>
              <ChevronRight />
            </Round>
          </div>
        </>
      )}
    </div>,
    document.body,
  )
}
