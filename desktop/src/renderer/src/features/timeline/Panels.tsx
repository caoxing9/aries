// The right panel's pages of this area (the explorer): the
// browser beside the conversation (a reply's links open in it), and the
// Artifacts page (what the conversation, or its whole project, made); the
// artifacts shown large, and the question of where links open.

import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileText,
  FolderOpen,
  Globe,
  Info,
  Layers,
  Maximize2,
  Plus,
  RotateCw,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { t, tf } from '@/i18n'
import { isRunning } from '@aries/core/model'
import { revealLabel } from '@/lib/reveal'
import { cn } from '@/lib/utils'
import { openAgentId, useApp } from '@/store/app'
import { addFiles } from '../conversation/store'
import {
  addressUrl,
  type Artifact,
  artifactsKey,
  BROWSER_PANEL,
  browserNavigated,
  chooseLinkOpen,
  closeArtifacts,
  closeLinkDialog,
  loadArtifacts,
  NO_PAGE,
  openInBrowser,
  openPath,
  pickArtifact,
  setArtifactsKind,
  setArtifactsScope,
  stepArtifact,
  useTimelineUi,
  viewArtifacts,
} from './store'
import { Markdown } from './Markdown'
import { textKind } from './shown'
import { extOf, fileUrl } from '@aries/core/text'
import { WorkingMark } from '@/features/shell/Mark'

/** An empty panel's message, centred: a glyph on a soft disc, a title and a line under it. */
export function EmptyState({ icon, title, detail }: { icon: React.ReactNode; title: string; detail: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 pb-12 text-center">
      <span className="mb-1 flex size-11 items-center justify-center rounded-full bg-secondary text-muted-foreground [&_svg]:size-5">
        {icon}
      </span>
      <span className="text-[14px] font-semibold text-foreground">{title}</span>
      <span className="text-[12px] leading-[19px] text-muted-foreground">{detail}</span>
    </div>
  )
}

function Nav({
  label,
  enabled,
  onClick,
  children,
}: {
  label: string
  enabled: boolean
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => enabled && onClick()}
      className={cn(
        'flex size-[26px] shrink-0 items-center justify-center rounded-md hover:bg-(--hl) [&_svg]:size-[15px]',
        enabled ? 'text-muted-foreground' : 'text-(--fg-faint)',
      )}
    >
      {children}
    </button>
  )
}

type WebView = HTMLElement & {
  goBack(): void
  goForward(): void
  reload(): void
  stop(): void
  canGoBack(): boolean
  canGoForward(): boolean
  getURL(): string
  getTitle(): string
}

/** A browser tab's name: its page's title, else its host, else "Browser". */
export function BrowserTabLabel({ tab = BROWSER_PANEL }: { tab?: string }) {
  const browser = useTimelineUi((s) => s.browsers[tab])
  let host = ''
  try {
    host = browser?.url ? new URL(browser.url).host : ''
  } catch {}
  const name = browser?.title || host || t('Browser')
  return <span title={browser?.url || undefined}>{name}</span>
}

/** A web page beside the conversation, one browser tab's: an address bar over it (back, forward, reload, the default browser), the page under it. */
export function BrowserPanel({ tab = BROWSER_PANEL }: { tab?: string }) {
  const browser = useTimelineUi((s) => s.browsers[tab]) ?? NO_PAGE
  const page = useRef<WebView | null>(null)
  const [typed, setTyped] = useState<string | null>(null)
  useEffect(() => {
    const view = page.current
    if (!view) return
    const update = (loading: boolean) => () => {
      try {
        browserNavigated(tab, {
          url: view.getURL(),
          title: view.getTitle(),
          loading,
          canBack: view.canGoBack(),
          canForward: view.canGoForward(),
        })
      } catch {}
    }
    const start = update(true)
    const done = update(false)
    view.addEventListener('did-start-loading', start)
    view.addEventListener('did-stop-loading', done)
    view.addEventListener('did-navigate', done)
    view.addEventListener('did-navigate-in-page', done)
    view.addEventListener('page-title-updated', done)
    return () => {
      view.removeEventListener('did-start-loading', start)
      view.removeEventListener('did-stop-loading', done)
      view.removeEventListener('did-navigate', done)
      view.removeEventListener('did-navigate-in-page', done)
      view.removeEventListener('page-title-updated', done)
    }
  }, [browser.source, tab])
  const go = () => {
    const url = typed !== null ? addressUrl(typed) : null
    if (url) openInBrowser(url, { tab })
    setTyped(null)
  }
  return (
    <div className="flex h-full flex-col" data-testid="browser-panel">
      <div className="flex h-10 shrink-0 items-center gap-0.5 border-b px-2">
        <Nav label={t('Back')} enabled={browser.canBack} onClick={() => page.current?.goBack()}>
          <ChevronLeft />
        </Nav>
        <Nav label={t('Forward')} enabled={browser.canForward} onClick={() => page.current?.goForward()}>
          <ChevronRight />
        </Nav>
        <Nav label={t('Reload')} enabled={!!browser.source} onClick={() => page.current?.reload()}>
          <RotateCw />
        </Nav>
        <div className="mx-1 flex h-7 min-w-0 flex-1 items-center rounded-lg bg-(--surface1,var(--card)) px-2">
          <input
            value={typed ?? browser.url}
            onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) go()
              else if (e.key === 'Escape') setTyped(null)
            }}
            onBlur={() => setTyped(null)}
            autoFocus={!browser.source}
            placeholder={t('Search or type a URL')}
            aria-label={t('Search or type a URL')}
            className="w-full bg-transparent text-[12px] text-foreground outline-none placeholder:text-muted-foreground"
          />
        </div>
        <Nav
          label={t('Open in default browser')}
          enabled={!!browser.url}
          onClick={() => void window.aries.openExternal(browser.url)}
        >
          <ExternalLink />
        </Nav>
      </div>
      <div className="relative flex min-h-0 flex-1 flex-col">
        {browser.source ? (
          // `<webview>`: the page in a process of its own, no Node, no preload (`will-attach-webview`).
          <webview
            ref={page as never}
            src={browser.source}
            className="absolute inset-0 flex"
            partition="persist:browser"
            // Without it a page's new windows (`target=_blank`, `window.open`) are dropped before main sees them; main turns each into a new tab.
            // A string: React's types say boolean, but React drops a boolean `true` on an attribute it does not know.
            allowpopups={'true' as unknown as boolean}
            data-browser-tab={tab}
          />
        ) : (
          <EmptyState
            icon={<Globe />}
            title={t('Browser')}
            detail={t('Type an address, or open a link from a reply here.')}
          />
        )}
      </div>
    </div>
  )
}

/** The kinds a list can be narrowed to, in order, with their words. */
const KINDS: [string, string][] = [
  ['image', 'Images'],
  ['page', 'Pages'],
  ['video', 'Videos'],
  ['document', 'Documents'],
]

const badge = (a: Artifact) => a.extension.replace(/^\./, '').toUpperCase().slice(0, 4)

const pad = (n: number) => String(n).padStart(2, '0')
const clock = (ms: number) => {
  const d = new Date(ms)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}
const stamp = (ms: number) => {
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()} ${clock(ms)}`
}
function dayOf(ms: number): string {
  const d = new Date(ms)
  const today = new Date()
  const days = Math.round(
    (new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000,
  )
  if (days === 0) return t('Today')
  if (days === 1) return t('Yesterday')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}
const size = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.ceil(bytes / 1024))} KB`

/** What is read of a text file to show: its start (a preview, not the whole of a large one). */
const TEXT_LIMIT = 200_000
/** A Markdown file's front matter (`---` … `---`) is not part of what it reads as. */
const withoutFrontMatter = (text: string) => text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')

/** A text file's text, read once for each path; `null` while it is read or when it cannot be. */
function useFileText(path: string, enabled: boolean): string | null {
  const [text, setText] = useState<{ path: string; text: string } | null>(null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    void fetch(fileUrl(path))
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => live && setText({ path, text: t.slice(0, TEXT_LIMIT) }))
      .catch(() => live && setText(null))
    return () => {
      live = false
    }
  }, [path, enabled])
  return text?.path === path ? text.text : null
}

/** A text file's start in a card: Markdown small and rendered, code as it is; faded out at the foot. */
function TextPreview({ artifact, kind }: { artifact: Artifact; kind: 'markdown' | 'text' }) {
  const text = useFileText(artifact.path, true)
  return (
    <div className="relative h-[170px] overflow-hidden bg-background text-left">
      {text === null ? (
        <div className="flex size-full items-center justify-center font-mono text-[16px] font-semibold text-muted-foreground">
          {badge(artifact)}
        </div>
      ) : kind === 'markdown' ? (
        <Markdown
          text={withoutFrontMatter(text).slice(0, 4000)}
          className="pointer-events-none px-4 pt-3 text-[12px] leading-[18px] [&_h1]:mt-0 [&_h1]:text-[15px] [&_h2]:mt-3 [&_h2]:text-[13.5px] [&_h3]:text-[12.5px] [&_li]:my-0.5 [&_ol]:my-1.5 [&_p]:my-1.5 [&_pre]:text-[11px] [&_ul]:my-1.5"
        />
      ) : (
        <pre className="px-4 pt-3 font-mono text-[11px] leading-[16px] whitespace-pre-wrap text-foreground/85">
          {text.slice(0, 4000)}
        </pre>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-card to-transparent" />
    </div>
  )
}

/** A file of this Mac's attached to the next message, as a dropped one is. */
async function attach(path: string): Promise<void> {
  const agentId = openAgentId()
  if (!agentId) return
  const response = await fetch(fileUrl(path)).catch(() => null)
  if (!response?.ok) return
  const blob = await response.blob()
  await addFiles(agentId, [new File([blob], path.split('/').pop() ?? 'file', { type: blob.type })])
}

function PreviewCard({ artifact, list }: { artifact: Artifact; list: Artifact[] }) {
  const meta =
    artifact.width && artifact.height
      ? `${artifact.width} × ${artifact.height} · ${stamp(artifact.modified)}`
      : `${size(artifact.size)} · ${stamp(artifact.modified)}`
  const large = () => viewArtifacts(list, artifact.path)
  return (
    <div className="mb-2 overflow-hidden rounded-xl border bg-card shadow-sm">
      <button
        type="button"
        aria-label={t('Preview large')}
        onClick={large}
        className="block w-full hover:opacity-[0.72]"
      >
        {artifact.kind === 'image' ? (
          <div className="h-[170px] overflow-hidden bg-foreground/[0.04]">
            <img src={fileUrl(artifact.path)} alt="" className="size-full object-cover" />
          </div>
        ) : textKind(artifact) ? (
          <TextPreview artifact={artifact} kind={textKind(artifact)!} />
        ) : artifact.kind === 'page' ? (
          // The page at half size (scripts off, as shown large), not to be pressed into: the card opens it large.
          <div className="pointer-events-none relative h-[170px] overflow-hidden bg-white">
            <iframe
              title={artifact.name}
              src={fileUrl(artifact.path)}
              sandbox=""
              tabIndex={-1}
              className="absolute top-0 left-0 h-[340px] w-[200%] origin-top-left scale-50 border-0"
            />
          </div>
        ) : (
          <div className="flex h-24 items-center justify-center bg-foreground/[0.04] font-mono text-[16px] font-semibold text-muted-foreground">
            {badge(artifact)}
          </div>
        )}
      </button>
      <div className="flex flex-col gap-2 p-3">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[14px] font-semibold">{artifact.name}</span>
          {artifact.kind === 'page' && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={t('Open')}
              title={t('Open')}
              onClick={() => openPath(artifact.path)}
            >
              <ExternalLink className="size-3.5" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('Preview large')}
            title={t('Preview large')}
            onClick={large}
          >
            <Maximize2 className="size-3.5" />
          </Button>
        </div>
        <span className="text-[11px] text-muted-foreground">{meta}</span>
        {/* Each label on one line: too narrow for both side by side, the second goes under the first. */}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => void attach(artifact.path)}
            className="flex h-8 min-w-fit flex-1 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-[12px] font-medium whitespace-nowrap text-primary-foreground hover:opacity-85"
          >
            <Plus className="size-3.5" />
            {t('Attach to message')}
          </button>
          <button
            type="button"
            onClick={() => openPath(artifact.path, true)}
            className="flex h-8 min-w-fit flex-1 items-center justify-center gap-1.5 rounded-lg bg-foreground/[0.06] px-3 text-[12px] font-medium whitespace-nowrap text-foreground hover:opacity-85"
          >
            <FolderOpen className="size-3.5" />
            {revealLabel()}
          </button>
        </div>
        <div className="flex items-start gap-[5px]">
          <Info className="mt-[2px] size-3 shrink-0 text-(--fg-faint)" />
          <span className="text-[11px] leading-[15px] text-(--fg-faint)">
            {t('A file being there does not mean it was checked')}
          </span>
        </div>
      </div>
    </div>
  )
}

const NO_ARTIFACTS: Artifact[] = []

/** The explorer's "Artifacts" page (as T3 Code's artifact wall): what the open conversation made, or every conversation of its project. */
export function ArtifactsPanel() {
  const agentId = useApp((s) => (s.view.kind === 'workspace' ? s.view.agentId : undefined))
  const running = useApp((s) => (agentId && s.agents[agentId] ? isRunning(s.agents[agentId]) : false))
  const project = useTimelineUi((s) => s.artifactsProject)
  const all = useTimelineUi((s) => (agentId ? s.artifacts[artifactsKey(agentId, project)] : undefined))
  const kind = useTimelineUi((s) => s.artifactsKind)
  const picked = useTimelineUi((s) => s.pickedArtifact)
  // Asked again when the page shows, the conversation changes, or its turn ends (what it made is there then).
  useEffect(() => {
    if (agentId) loadArtifacts()
  }, [agentId, running, project])
  const list = (all ?? NO_ARTIFACTS).filter((a) => !kind || a.kind === kind)
  const card = list.find((a) => a.path === picked) ?? list.find((a) => a.kind === 'image') ?? list[0]
  const kinds = KINDS.filter(([k]) => (all ?? []).some((a) => a.kind === k))
  let day = ''
  return (
    <div className="flex h-full flex-col" data-testid="artifacts-panel">
      <div className="flex h-8 shrink-0 items-center gap-3 pr-2 pl-4">
        {[false, true].map((p) => (
          <button
            key={String(p)}
            type="button"
            onClick={() => setArtifactsScope(p)}
            className={cn(
              'h-8 rounded-lg text-[12px] font-medium',
              project === p ? 'text-foreground' : 'text-(--fg-faint)',
            )}
          >
            {p ? t('This project') : t('This conversation')}
          </button>
        ))}
        <span className="flex-1" />
        {!!all?.length && <span className="font-mono text-[12px] text-(--fg-faint)">{all.length}</span>}
        <Button variant="ghost" size="icon-xs" aria-label={t('Refresh')} title={t('Refresh')} onClick={loadArtifacts}>
          <RotateCw className="size-3.5" />
        </Button>
      </div>
      {kinds.length > 1 && (
        <div className="flex flex-wrap gap-1 px-3 pb-2">
          {[
            [null, tf('All {}', all?.length ?? 0)] as const,
            ...kinds.map(([k, w]) => [k, `${t(w)} ${(all ?? []).filter((a) => a.kind === k).length}`] as const),
          ].map(([k, label]) => (
            <button
              key={k ?? 'all'}
              type="button"
              aria-pressed={kind === k}
              onClick={() => setArtifactsKind(k)}
              className={cn(
                'h-7 rounded-md px-2 text-[12px] hover:bg-accent',
                kind === k ? 'bg-accent text-foreground' : 'text-muted-foreground',
              )}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {!all ? (
        <div className="flex justify-center py-8">
          <WorkingMark className="size-5" />
        </div>
      ) : list.length === 0 ? (
        <EmptyState
          icon={<Layers />}
          title={t('Nothing made yet')}
          detail={t(
            'Files a conversation writes or names (pages, pictures, documents) show here once they are on the computer',
          )}
        />
      ) : (
        <div className="scroll-thin flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 pt-1 pb-4">
          {card && <PreviewCard artifact={card} list={list} />}
          {list.map((a) => {
            const thisDay = dayOf(a.modified)
            const head = thisDay !== day
            day = thisDay
            return (
              <div key={a.path} className="flex flex-col">
                {head && (
                  <span className="px-1 pt-3 pb-1.5 text-[11px] leading-4 font-medium text-(--fg-faint)">
                    {thisDay}
                  </span>
                )}
                <button
                  type="button"
                  aria-label={a.name}
                  onClick={() => {
                    pickArtifact(a.path)
                    viewArtifacts(list, a.path)
                  }}
                  className={cn(
                    'flex items-center gap-2 rounded-lg px-1 py-[5px] text-left hover:bg-(--hl)',
                    card?.path === a.path && picked && 'bg-(--hl)',
                  )}
                >
                  {a.kind === 'image' ? (
                    <span className="h-7 w-10 shrink-0 overflow-hidden rounded-sm bg-foreground/[0.05]">
                      <img src={fileUrl(a.path)} alt="" className="size-full object-cover" />
                    </span>
                  ) : (
                    <span className="flex h-7 w-10 shrink-0 items-center justify-center rounded-sm bg-primary/10 text-[9px] font-bold text-primary">
                      {badge(a)}
                    </span>
                  )}
                  <span className="flex min-w-0 flex-1 flex-col gap-px">
                    <span className="truncate text-[12px] text-foreground">{a.name}</span>
                    {a.folder && <span className="truncate text-[11px] text-(--fg-faint)">{a.folder}</span>}
                  </span>
                  <span className="font-mono text-[11px] text-(--fg-faint)">{clock(a.modified)}</span>
                </button>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** An artifact as it is: a picture, a page (scripts off), a PDF, a video; anything else its kind and its app. */
function Shown({ artifact, scripts = false }: { artifact: Artifact; scripts?: boolean }) {
  const ext = extOf(artifact.name || artifact.path) || artifact.extension.replace(/^\./, '').toLowerCase()
  if (artifact.kind === 'image')
    return <img src={fileUrl(artifact.path)} alt={artifact.name} className="max-h-full max-w-full object-contain" />
  let inner: React.ReactNode
  if (artifact.kind === 'page' || ext === 'html' || ext === 'htm')
    inner = (
      <iframe
        title={artifact.name}
        src={fileUrl(artifact.path)}
        // `allow-same-origin` gives the page its own origin (`aries-file://local`, not the app's), so
        // `localStorage` and the like work; it still cannot reach the app's window.
        sandbox={scripts ? 'allow-scripts allow-same-origin' : ''}
        className="size-full border-0 bg-white"
      />
    )
  else if (ext === 'pdf')
    inner = <iframe title={artifact.name} src={fileUrl(artifact.path)} className="size-full border-0" />
  else if (artifact.kind === 'video')
    inner = <video src={fileUrl(artifact.path)} controls className="size-full bg-black" />
  else if (textKind(artifact)) inner = <TextShown artifact={artifact} kind={textKind(artifact)!} />
  else
    inner = (
      <div className="flex size-full flex-col items-center justify-center gap-3 p-6 text-center">
        <span className="font-mono text-[28px] font-bold text-muted-foreground">{badge(artifact)}</span>
        <span className="text-[14px] text-foreground">{artifact.name}</span>
        <span className="text-[12px] text-muted-foreground">{t("This file can't be shown here")}</span>
        <Button variant="secondary" onClick={() => openPath(artifact.path)}>
          {t('Open in its app')}
        </Button>
      </div>
    )
  return <div className="size-full overflow-hidden rounded-lg bg-background">{inner}</div>
}

/** A text file large: Markdown as a page to read, code as it is; scrolled. */
function TextShown({ artifact, kind }: { artifact: Artifact; kind: 'markdown' | 'text' }) {
  const text = useFileText(artifact.path, true)
  if (text === null)
    return (
      <div className="flex size-full items-center justify-center">
        <WorkingMark className="size-5" />
      </div>
    )
  return (
    <div className="scroll-thin size-full overflow-y-auto">
      {kind === 'markdown' ? (
        <Markdown text={withoutFrontMatter(text)} className="mx-auto max-w-[760px] px-10 py-8" />
      ) : (
        <pre className="selectable px-6 py-5 font-mono text-[12.5px] leading-[19px] whitespace-pre-wrap">{text}</pre>
      )}
    </div>
  )
}

/** The right panel's Preview tab: the file a reply named, pressed; a page runs its scripts (in a sandbox of its own), as a browser would. */
export function PreviewPanel() {
  const agentId = useApp((s) => (s.view.kind === 'workspace' ? s.view.agentId : undefined))
  const artifact = useTimelineUi((s) => (agentId ? s.previews[agentId] : undefined))
  if (!artifact)
    return (
      <EmptyState
        icon={<FileText />}
        title={t('Preview')}
        detail={t('Press a file named in a reply to show it here')}
      />
    )
  return (
    <div className="flex h-full flex-col" data-testid="preview-panel">
      <div className="flex h-8 shrink-0 items-center gap-1 pr-2 pl-4">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium" title={artifact.path}>
          {artifact.name}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('Open in its app')}
          title={t('Open in its app')}
          onClick={() => openPath(artifact.path)}
        >
          <ExternalLink className="size-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={revealLabel()}
          title={revealLabel()}
          onClick={() => openPath(artifact.path, true)}
        >
          <FolderOpen className="size-3.5" />
        </Button>
      </div>
      <div className={cn('min-h-0 flex-1', artifact.kind === 'image' && 'flex items-center justify-center p-3')}>
        <Shown key={artifact.path} artifact={artifact} scripts />
      </div>
    </div>
  )
}

/** The files a conversation made, large, over the whole window: arrows (and ← →) to the ones beside it, Escape or the cross to close. */
export function ArtifactsViewer() {
  const viewing = useTimelineUi((s) => s.viewing)
  useEffect(() => {
    if (!viewing) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') stepArtifact(-1)
      else if (e.key === 'ArrowRight') stepArtifact(1)
      else if (e.key === 'Escape') closeArtifacts()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [viewing])
  if (!viewing) return null
  const { list, at } = viewing
  const artifact = list[at]
  if (!artifact) return null
  const round = (label: string, enabled: boolean, onClick: () => void, icon: React.ReactNode, big = false) => (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => enabled && onClick()}
      className={cn(
        'pointer-events-auto flex items-center justify-center rounded-full bg-black/45 text-white hover:bg-black/70',
        big ? 'size-10' : 'size-8',
        !enabled && 'opacity-30',
      )}
    >
      {icon}
    </button>
  )
  // On the body, and no-drag: the title bars' drag strips (the explorer's runs under the buttons in the
  // top right corner) take a press as a drag of the window even under an element drawn over them.
  return createPortal(
    <div className="no-drag fixed inset-0 z-50 flex bg-black/55" data-testid="artifacts-viewer">
      {/* A press on the dark around the file closes it, as Quick Look's. */}
      <div
        className={cn(
          'flex flex-1 items-center justify-center px-[72px] pt-16 pb-6',
          artifact.kind === 'image' && 'p-16',
        )}
        onClick={(e) => e.target === e.currentTarget && closeArtifacts()}
      >
        <Shown artifact={artifact} scripts />
      </div>
      {/* The name sits in the middle: the corner on the left is the window's traffic lights. Only the pill and the
          buttons take a press: the strips around them (and the arrows' full-height columns below) let it through to
          the dark, so it closes there as anywhere else. */}
      <div className="pointer-events-none absolute inset-x-4 top-4 grid grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-3">
        <span />
        <div className="pointer-events-auto flex h-8 min-w-0 items-center gap-2 rounded-full bg-black/45 px-3">
          <span className="truncate text-[12px] font-medium text-white">{artifact.name}</span>
          {list.length > 1 && (
            <span className="font-mono text-[11px] text-white/70">{`${at + 1} / ${list.length}`}</span>
          )}
        </div>
        <div className="flex items-center justify-end gap-2">
          {round(
            t('Attach to message'),
            true,
            () => {
              void attach(artifact.path)
              closeArtifacts()
            },
            <Plus className="size-3.5" />,
          )}
          {round(t('Open in its app'), true, () => openPath(artifact.path), <ExternalLink className="size-3.5" />)}
          {round(revealLabel(), true, () => openPath(artifact.path, true), <FolderOpen className="size-3.5" />)}
          {round(t('Close'), true, closeArtifacts, <X className="size-3.5" />)}
        </div>
      </div>
      {list.length > 1 && (
        <>
          <div className="pointer-events-none absolute inset-y-0 left-4 flex items-center">
            {round(t('Previous'), at > 0, () => stepArtifact(-1), <ChevronLeft className="size-[18px]" />, true)}
          </div>
          <div className="pointer-events-none absolute inset-y-0 right-4 flex items-center">
            {round(
              t('Next file'),
              at + 1 < list.length,
              () => stepArtifact(1),
              <ChevronRight className="size-[18px]" />,
              true,
            )}
          </div>
        </>
      )}
    </div>,
    document.body,
  )
}

/** Where a reply's links open: asked the first time (Claude's dialog), then as chosen (Settings). */
export function LinkDialog() {
  const url = useTimelineUi((s) => s.askLink)
  return (
    <Dialog open={!!url} onOpenChange={(open) => !open && closeLinkDialog()}>
      <DialogContent showCloseButton={false} className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle className="text-[15px]">{t('Where should links open?')}</DialogTitle>
          <DialogDescription className="text-[14px] leading-5">
            {t(
              'Links in replies can open beside the conversation, or in your default browser. You can change this in Settings.',
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="secondary" onClick={() => chooseLinkOpen('system')}>
            {t('Default browser')}
          </Button>
          <Button onClick={() => chooseLinkOpen('aries')}>{t('In Aries')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
