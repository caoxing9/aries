// Artifacts: everything the agents made, on every project, in one list (as
// Magpie's Artifacts page): the pages, pictures, videos and documents their
// conversations wrote or named that are on this computer now, newest first.
// Pressing one shows it large; its menu opens it, shows it in the Finder or
// goes to the conversation that made it.

import {
  AppWindow,
  Check,
  ChevronDown,
  ExternalLink,
  FileText,
  Film,
  FolderOpen,
  Globe,
  Image,
  Layers,
  MessageSquare,
  MoreHorizontal,
  RotateCw,
} from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Segmented } from '@/components/blocks'
import { WorkingMark } from '@/features/shell/Mark'
import { t } from '@/i18n'
import { registerCommands, registerPage } from '@/lib/registry'
import { revealLabel } from '@/lib/reveal'
import { cn } from '@/lib/utils'
import { client, onConnected, openAgent, showPage, useApp } from '@/store/app'
import { fileUrl } from '@aries/core/text'
import { ProviderMark } from '../ProviderMark'
import { ArtifactsViewer, EmptyState } from '../timeline/Panels'
import { type Artifact, artifactOf, openPath, viewArtifacts } from '../timeline/store'
import { inTab, MEDIA, tabShown, whenLabel } from './artifactsLib'
import { SectionCard, TitledPage } from './frame'
import { create } from 'zustand'

type Json = Record<string, unknown>

interface State {
  /** Everything made, newest first; `null` until the first answer. */
  list: Artifact[] | null
  failed: boolean
  /** The tab: `media` (pages, pictures, videos) or a kind. */
  kind: string
  /** The agent (provider id) that made them. */
  provider: string | null
  query: string
}

const useArtifacts = create<State>(() => ({ list: null, failed: false, kind: MEDIA, provider: null, query: '' }))

/** Asks the service for what every conversation made. */
export function loadAllArtifacts(): void {
  client
    .request('agent.artifacts.request', { scope: 'all' })
    .then((p) => {
      const list = (Array.isArray(p.artifacts) ? (p.artifacts as Json[]) : [])
        .map(artifactOf)
        .filter((a): a is Artifact => !!a)
      useArtifacts.setState({ list, failed: false })
    })
    .catch(() => useArtifacts.setState((s) => ({ list: s.list ?? [], failed: true })))
}

/** The kinds a list can be narrowed to, in order, with their words. */
const KINDS: [string, string][] = [
  ['page', 'Pages'],
  ['image', 'Images'],
  ['video', 'Videos'],
  ['document', 'Documents'],
]

const KIND_ICON: Record<string, typeof FileText> = { page: Globe, image: Image, video: Film, document: FileText }

function Thumb({ artifact }: { artifact: Artifact }) {
  if (artifact.kind === 'image')
    return (
      <span className="size-9 shrink-0 overflow-hidden rounded-md bg-foreground/[0.05]">
        <img src={fileUrl(artifact.path)} alt="" loading="lazy" className="size-full object-cover" />
      </span>
    )
  const Icon = KIND_ICON[artifact.kind] ?? FileText
  return (
    <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-foreground/[0.05] text-muted-foreground">
      <Icon className="size-4" />
    </span>
  )
}

function providerName(id: string, providers: { id: string; label?: string }[]): string {
  const known = providers.find((p) => p.id === id)?.label
  return known ?? (id ? id.charAt(0).toUpperCase() + id.slice(1) : '')
}

function ArtifactsPage() {
  const { list, failed, kind: chosen, provider, query } = useArtifacts()
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const providers = useApp((s) => s.providers)
  // `onConnected` fires immediately when already connected, and again on reconnect.
  useEffect(() => onConnected(loadAllArtifacts), [])
  const rows = useMemo(
    () =>
      (list ?? []).map((artifact) => {
        const agent = artifact.agentId ? agents[artifact.agentId] : undefined
        const project = agent?.workspaceId ? workspaces[agent.workspaceId]?.projectName : ''
        const made = [agent ? providerName(agent.provider, providers) : '', project].filter(Boolean)
        return {
          artifact,
          agent,
          made,
          provider: agent?.provider ?? '',
          haystackLower: [artifact.name, artifact.folder, agent?.title ?? '', ...made].join('\n').toLowerCase(),
        }
      }),
    [list, agents, workspaces, providers],
  )
  const kind = useMemo(
    () =>
      tabShown(
        chosen,
        rows.map((r) => r.artifact.kind),
      ),
    [chosen, rows],
  )
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    return rows.filter(
      (r) =>
        inTab(kind, r.artifact.kind) &&
        (!provider || r.provider === provider) &&
        words.every((w) => r.haystackLower.includes(w)),
    )
  }, [rows, kind, provider, query])
  const tabs = useMemo(() => {
    const allTabs: [string, string][] = [[MEDIA, 'Pages & media'], ...KINDS]
    return allTabs
      .map(([k, w]) => {
        let count = 0
        for (const r of rows) if (inTab(k, r.artifact.kind)) count += 1
        return { id: k, label: w, count }
      })
      .filter((tab) => tab.count > 0)
  }, [rows])
  const { agentsMade, providerCounts } = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of rows) {
      if (!r.provider) continue
      counts.set(r.provider, (counts.get(r.provider) ?? 0) + 1)
    }
    return { agentsMade: [...counts.keys()], providerCounts: counts }
  }, [rows])
  const view = useMemo(() => shown.map((r) => r.artifact), [shown])
  return (
    <TitledPage
      title={t('Artifacts')}
      about={t('Everything your agents made, on every project')}
      actions={
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t('Refresh')}
          title={t('Refresh')}
          onClick={loadAllArtifacts}
        >
          <RotateCw className="size-3.5" />
        </Button>
      }
      toolbar={
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={query}
            onChange={(e) => useArtifacts.setState({ query: e.target.value })}
            placeholder={t('Find an artifact')}
            aria-label={t('Find an artifact')}
            className="w-[220px]"
          />
          {tabs.length > 1 && (
            <Segmented
              value={kind}
              onChange={(k) => useArtifacts.setState({ kind: k })}
              options={tabs.map((tab) => ({
                id: tab.id,
                label: `${t(tab.label)} ${tab.count}`,
              }))}
            />
          )}
          <span className="flex-1" />
          {agentsMade.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={t('Agent')}
                  className="flex h-7 items-center gap-1.5 rounded-md px-2 text-[12px] text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {provider && <ProviderMark family={provider} size={14} />}
                  {provider ? providerName(provider, providers) : t('All agents')}
                  <ChevronDown className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                {[null, ...agentsMade].map((id) => (
                  <DropdownMenuItem key={id ?? 'all'} onSelect={() => useArtifacts.setState({ provider: id })}>
                    <span className="flex size-4 items-center justify-center">
                      {id && <ProviderMark family={id} size={14} />}
                    </span>
                    <span className="flex-1">{id ? providerName(id, providers) : t('All agents')}</span>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {id ? (providerCounts.get(id) ?? 0) : rows.length}
                    </span>
                    {provider === id && <Check className="size-3.5" />}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      }
    >
      <div data-testid="artifacts-page" className="flex flex-col gap-3">
        {!list ? (
          <div className="flex justify-center py-12">
            <WorkingMark className="size-5" />
          </div>
        ) : shown.length === 0 ? (
          <EmptyState
            icon={<Layers />}
            title={rows.length === 0 ? t('Nothing made yet') : t('No artifact matches')}
            detail={
              failed
                ? t('Could not read what the agents made')
                : t(
                    'Files a conversation writes or names (pages, pictures, documents) show here once they are on the computer',
                  )
            }
          />
        ) : (
          <SectionCard>
            {shown.map(({ artifact, agent, made }, i) => (
              <div
                key={artifact.path}
                className={cn('group flex items-center gap-3 px-3 py-2.5 hover:bg-accent/40', i > 0 && 'border-t')}
              >
                <button
                  type="button"
                  aria-label={artifact.name}
                  title={artifact.path}
                  onClick={() => viewArtifacts(view, artifact.path)}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                >
                  <Thumb artifact={artifact} />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[14px] leading-tight">{artifact.name}</span>
                    <span className="truncate text-[12px] leading-tight text-muted-foreground">
                      {[...made, agent?.title, whenLabel(artifact.modified)].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label={t('More')}
                      title={t('More')}
                      className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      <MoreHorizontal className="size-4" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-52">
                    <DropdownMenuItem onSelect={() => openPath(artifact.path)}>
                      <ExternalLink className="size-4" />
                      {t('Open in its app')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => openPath(artifact.path, true)}>
                      <FolderOpen className="size-4" />
                      {revealLabel()}
                    </DropdownMenuItem>
                    {agent?.workspaceId && (
                      <DropdownMenuItem onSelect={() => openAgent(agent.id)}>
                        <MessageSquare className="size-4" />
                        {t('Go to the conversation')}
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            ))}
          </SectionCard>
        )}
      </div>
      {/* The viewer is the conversation's header item: on this page nothing else mounts it. */}
      <ArtifactsViewer />
    </TitledPage>
  )
}

registerPage({
  id: 'artifacts',
  label: 'Artifacts',
  icon: <AppWindow />,
  component: ArtifactsPage,
  sidebarOrder: 40,
})
registerCommands([
  {
    id: 'page.artifacts',
    label: 'Artifacts',
    group: 'Go to',
    keywords: ['artifacts', 'files', 'pages', 'pictures', 'made', '产物'],
    run: () => showPage('artifacts'),
  },
])
