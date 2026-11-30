// The explorer's Artifacts page (NSH's `artifacts_view`, after T3 Code's
// artifact wall): what the open conversation made, or every conversation
// of its project. A card shows the one picked (the newest picture to begin
// with) with what can be done with it; under it the files by day, each its
// kind, name, folder and time.

import { ExternalLink, FolderOpen, Info, Layers, LoaderCircle, Maximize2, Plus, RotateCw } from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { t, tf } from '@/i18n'
import { isRunning } from '@/lib/model'
import { cn } from '@/lib/utils'
import { useApp } from '@/store/app'
import { IconButton, PageEmpty } from './parts'
import {
  type Artifact,
  attachArtifact,
  badge,
  clock,
  dayOf,
  KINDS,
  knownKey,
  loadArtifacts,
  openArtifact,
  pickArtifact,
  revealArtifact,
  setArtifactsKind,
  setArtifactsScope,
  sizeOf,
  stamp,
  useArtifacts,
  useOnThisMac,
  viewArtifacts,
} from './store'
import { useBlobUrl } from './useBlobUrl'
import { ArtifactViewer } from './Viewer'

const EMPTY: Artifact[] = []

/** One of the scope's two words: pressed, the list is that scope's. */
function ScopeWord({ project, label }: { project: boolean; label: string }) {
  const on = useArtifacts((s) => s.project === project)
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={on}
      onClick={() => setArtifactsScope(project)}
      className={cn(
        'flex h-8 items-center rounded-lg text-[12px] font-medium outline-none hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring/40',
        on ? 'text-foreground' : 'text-muted-foreground/70',
      )}
    >
      {label}
    </button>
  )
}

/** "All N", then each kind there is with its count; the one shown tinted. */
function KindChips({ list, now }: { list: Artifact[]; now: string | null }) {
  const chip = (label: string, on: boolean, pick: string | null) => (
    <button
      key={pick ?? 'all'}
      type="button"
      aria-pressed={on}
      onClick={() => setArtifactsKind(pick)}
      className={cn(
        'flex h-8 items-center rounded-md px-2 text-[14px] font-medium outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/40',
        on ? 'bg-accent text-foreground' : 'text-foreground',
      )}
    >
      {label}
    </button>
  )
  return (
    <div className="flex flex-wrap gap-1 px-3 pb-2">
      {chip(tf('All {}', list.length), now === null, null)}
      {KINDS.map(([kind, word]) => {
        const count = list.filter((a) => a.kind === kind).length
        return count > 0 ? chip(`${t(word)} ${count}`, now === kind, kind) : null
      })}
    </div>
  )
}

/** One of the card's two wide buttons. */
function Wide({ label, filled, onClick, children }: { label: string; filled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={cn(
        'flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg text-[12px] font-medium outline-none hover:opacity-85 focus-visible:ring-2 focus-visible:ring-ring/40 [&_svg]:size-3.5 [&_svg]:shrink-0',
        filled ? 'bg-primary text-primary-foreground' : 'bg-foreground/[0.06] text-foreground',
      )}
    >
      {children}
      <span className="truncate">{label}</span>
    </button>
  )
}

/** The one picked: a picture shown, else its kind; its name, size and time; and what can be done with it. */
function PreviewCard({ artifact, list }: { artifact: Artifact; list: Artifact[] }) {
  const here = useOnThisMac()
  const picture = artifact.kind === 'image' && here
  const url = useBlobUrl(artifact, picture)
  const large = () => viewArtifacts(list, artifact.path)
  const meta =
    artifact.width && artifact.height
      ? `${artifact.width} × ${artifact.height} · ${stamp(artifact.modified)}`
      : `${sizeOf(artifact.size)} · ${stamp(artifact.modified)}`
  return (
    <div className="mb-2 overflow-hidden rounded-xl border bg-card shadow-sm" data-artifact-card={artifact.path}>
      <button type="button" aria-label={t('Preview large')} onClick={large} className="block w-full outline-none hover:opacity-[0.72]">
        {picture ? (
          <div className="h-[170px] overflow-hidden bg-foreground/[0.04]">
            {url && <img src={url} alt="" draggable={false} className="size-full object-cover" />}
          </div>
        ) : (
          <div className="flex h-24 items-center justify-center bg-foreground/[0.04] font-mono text-[16px] font-semibold text-muted-foreground">
            {badge(artifact)}
          </div>
        )}
      </button>
      <div className="flex flex-col gap-2 p-3">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[14px] font-semibold" title={artifact.path}>
            {artifact.name}
          </span>
          {artifact.kind === 'page' && here && (
            <IconButton label={t('Open')} onClick={() => void openArtifact(artifact.path)}>
              <ExternalLink />
            </IconButton>
          )}
          <IconButton label={t('Preview large')} onClick={large}>
            <Maximize2 />
          </IconButton>
        </div>
        <span className="text-[11px] text-muted-foreground">{meta}</span>
        {here && (
          <div className="flex gap-2">
            <Wide label={t('Attach to message')} filled onClick={() => void attachArtifact(artifact)}>
              <Plus />
            </Wide>
            <Wide label={t('Show in Finder')} onClick={() => void revealArtifact(artifact.path)}>
              <FolderOpen />
            </Wide>
          </div>
        )}
        <div className="flex items-center gap-[5px] text-[11px] text-muted-foreground/70">
          <Info className="size-3 shrink-0" />
          <span className="truncate">{t('A file being there does not mean it was checked')}</span>
        </div>
      </div>
    </div>
  )
}

/** A file of the list: a thumbnail (a picture's) or its kind, its name and folder, its time; pressed, it is the card's. */
function ArtifactRow({ artifact }: { artifact: Artifact }) {
  const on = useArtifacts((s) => s.picked === artifact.path)
  const here = useOnThisMac()
  const picture = artifact.kind === 'image' && here
  const url = useBlobUrl(artifact, picture)
  return (
    <button
      type="button"
      aria-label={artifact.name}
      aria-pressed={on}
      title={artifact.path}
      onClick={() => pickArtifact(artifact.path)}
      className={cn(
        'flex w-full items-center gap-2 rounded-lg px-1 py-[5px] text-left outline-none hover:bg-foreground/[0.05] focus-visible:ring-2 focus-visible:ring-ring/40',
        on && 'bg-foreground/[0.05]',
      )}
    >
      {picture ? (
        <span className="h-7 w-10 shrink-0 overflow-hidden rounded-[4px] bg-foreground/[0.05]">
          {url && <img src={url} alt="" draggable={false} className="size-full object-cover" />}
        </span>
      ) : (
        <span className="flex h-7 w-10 shrink-0 items-center justify-center rounded-[4px] bg-primary/10 text-[9px] font-bold text-primary">
          {badge(artifact)}
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span className="truncate text-[12px] text-foreground">{artifact.name}</span>
        {artifact.folder && <span className="truncate text-[11px] text-muted-foreground/70">{artifact.folder}</span>}
      </span>
      <span className="shrink-0 font-mono text-[11px] text-muted-foreground/70">{clock(artifact.modified)}</span>
    </button>
  )
}

export function ArtifactsPanel() {
  const agentId = useApp((s) => (s.view.kind === 'workspace' ? s.view.agentId : undefined))
  // Asked again when the page shows, the conversation changes, or its turn ends (what it made is there then).
  const running = useApp((s) => (agentId && s.agents[agentId] ? isRunning(s.agents[agentId]) : false))
  const project = useArtifacts((s) => s.project)
  const all = useArtifacts((s) => (agentId ? s.known[knownKey(agentId, project)] : undefined))
  const kind = useArtifacts((s) => s.kind)
  const picked = useArtifacts((s) => s.picked)

  useEffect(() => {
    void loadArtifacts()
  }, [agentId, running, project])

  const listed = useMemo(() => (all ?? EMPTY).filter((a) => kind === null || a.kind === kind), [all, kind])
  const card = (picked ? listed.find((a) => a.path === picked) : undefined) ?? listed.find((a) => a.kind === 'image')
  const kinds = KINDS.filter(([k]) => (all ?? EMPTY).some((a) => a.kind === k)).length

  const days: { day: string; items: Artifact[] }[] = []
  for (const a of listed) {
    const day = dayOf(a.modified)
    if (days[days.length - 1]?.day !== day) days.push({ day, items: [] })
    days[days.length - 1].items.push(a)
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-panel="artifacts">
      <div className="flex h-8 shrink-0 items-center gap-3 pr-2 pl-4">
        <ScopeWord project={false} label={t('This conversation')} />
        <ScopeWord project label={t('This project')} />
        <span className="flex-1" />
        <span className="font-mono text-[12px] text-muted-foreground/70">{all?.length ? all.length : ''}</span>
        <IconButton label={t('Refresh')} onClick={() => void loadArtifacts()}>
          <RotateCw />
        </IconButton>
      </div>
      {kinds > 1 && <KindChips list={all ?? EMPTY} now={kind} />}
      {!agentId || all === undefined ? (
        agentId ? (
          <div className="flex items-center justify-center py-8 text-muted-foreground">
            <LoaderCircle className="size-5 animate-spin" />
          </div>
        ) : (
          <PageEmpty
            icon={<Layers />}
            title={t('Nothing made yet')}
            detail={t('Files a conversation writes or names (pages, pictures, documents) show here once they are on the computer')}
          />
        )
      ) : listed.length === 0 ? (
        <PageEmpty
          icon={<Layers />}
          title={t('Nothing made yet')}
          detail={t('Files a conversation writes or names (pages, pictures, documents) show here once they are on the computer')}
        />
      ) : (
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          <div className="flex flex-col gap-1 px-3 pt-1 pb-4">
            {card && <PreviewCard key={card.path} artifact={card} list={listed} />}
            {days.map(({ day, items }) => (
              <div key={day} className="flex flex-col gap-1">
                <div className="px-1 pt-3 pb-1 text-[11px] text-muted-foreground/70">{day}</div>
                {items.map((a) => (
                  <ArtifactRow key={a.path} artifact={a} />
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
      <ArtifactViewer />
    </div>
  )
}
