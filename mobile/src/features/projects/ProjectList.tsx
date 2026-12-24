// The projects, each a folding group. The Projects tab lists every
// conversation in them newest first, one row each, its workspace's name
// under its title when the project has more than one; a workspace with no
// conversation yet is a row that starts one, a worktree with none not shown
// (one left behind). A new conversation picks a workspace to start in: there
// a workspace's row has its branch or folder, how many agents it has and
// when it was last active. A project with no workspace yet offers a new
// conversation in its own folder.

import { memo, useCallback, useEffect, useMemo } from 'react'
import { Pressable, SectionList, Text, View } from 'react-native'
import { router } from 'expo-router'
import type { Agent, Project, Workspace } from '@aries/core/model'
import { conversationTitle, type RowStatus, workspaceConversations, workspaceStatus } from '@aries/core/sidebar'
import { AgoText } from '@/components/AgoText'
import { Icon } from '@/components/Icon'
import { promptName } from '@/components/NamePrompt'
import { RowMenu, rowLongPress } from '@/components/RowMenu'
import { archiveWithUndo } from '@/features/chat/store'
import { useLink } from '@/lib/link'
import type { usePullToSearch } from '@/lib/pullToSearch'
import { session, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { loadFolded, projectGroups, toggleFolded, useFolded } from './store'
import { WorkingMark } from '@/components/WorkingMark'
import { StatusGlyph } from '@/components/StatusGlyph'
import { ProviderStack } from '@/features/orchestration/ProviderStack'
import { indexSupervisedWorkers, rowStatusFromWorkers, summarizeSquadFromWorkers } from '@/features/orchestration/store'

const NO_WORKERS: Agent[] = []

type Item =
  | { kind: 'workspace'; workspace: Workspace }
  | { kind: 'start'; project: Project }
  /** `workspace`: the one it runs in, under its title, when its project has more than one. */
  | { kind: 'conversation'; agent: Agent; workspace?: Workspace }

const itemKey = (item: Item) => {
  switch (item.kind) {
    case 'workspace':
      return item.workspace.id
    case 'start':
      return `start:${item.project.id}`
    case 'conversation':
      return `agent:${item.agent.id}`
  }
}

const newestFirst = (a: Agent, b: Agent) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt)

interface Section {
  key: string
  project: Project
  count: number
  folded: boolean
  data: Item[]
}

const openConversation = (agentId: string) => router.push({ pathname: '/chat/[agentId]', params: { agentId } })

export function ProjectList({
  query,
  header,
  onWorkspace,
  onProject,
  bottomInset = 128,
  underBar = false,
  conversations = false,
  onConversation = openConversation,
  scroll,
}: {
  query: string
  header?: React.ReactElement
  onWorkspace: (w: Workspace) => void
  /** A project with no workspace: a new conversation in its folder. */
  onProject: (p: Project) => void
  bottomInset?: number
  /** Under a navigation bar: the system insets the list past it. */
  underBar?: boolean
  /** Each workspace's conversations as rows of their own (the Projects tab), not one row per workspace. */
  conversations?: boolean
  /** A conversation's row pressed: opened over the list unless the caller goes there another way. */
  onConversation?: (agentId: string) => void
  /** The screen's pull-to-search (`usePullToSearch`), when the list has one. */
  scroll?: ReturnType<typeof usePullToSearch>
}) {
  useZh()
  const projects = useApp((s) => s.projects)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  const folded = useFolded((s) => s.folded)
  useEffect(loadFolded, [])
  const searching = !!query.trim()
  const workersByParent = useMemo(() => indexSupervisedWorkers(agents), [agents])
  // Each workspace's conversations counted in one pass (as `agentsOfWorkspace` counts them), not a scan of
  // every agent for each workspace row.
  const workspaceCounts = useMemo(() => countWorkspaceAgents(agents), [agents])

  const sections = useMemo<Section[]>(
    () =>
      projectGroups({ projects, workspaces, agents }, conversations ? '' : query).flatMap(
        ({ project, workspaces: list }) => {
          // A search shows what it found, folded or not.
          const isFolded = !searching && folded.includes(project.id)
          let items: Item[]
          let count = list.length
          if (!list.length) items = [{ kind: 'start', project }]
          else if (!conversations) items = list.map((w) => ({ kind: 'workspace', workspace: w }))
          else {
            const q = query.trim().toLowerCase()
            const has = (f: string | undefined) => !!f && f.toLowerCase().includes(q)
            const projectHit = !q || has(project.name) || has(project.rootPath)
            // Those shown: a worktree with no conversation is one left behind (the phone starts none empty).
            const shownList = list.filter((w) => w.kind !== 'worktree' || workspaceConversations(agents, w.id).length)
            const several = shownList.length > 1
            items = []
            count = 0
            const found: { agent: Agent; workspace?: Workspace }[] = []
            const empty: Item[] = []
            for (const w of shownList) {
              const workspaceHit = projectHit || has(w.name) || has(w.branch) || has(w.directory)
              const all = workspaceConversations(agents, w.id)
              const shown = workspaceHit ? all : all.filter((a) => has(conversationTitle(a)))
              count += shown.length
              if (!all.length) {
                // A workspace with no conversation (the project's own folder, its conversations all in
                // worktrees) is a row only when a search names it: else "0 agents", there for nothing.
                if (q && workspaceHit) empty.push({ kind: 'workspace', workspace: w })
                continue
              }
              found.push(...shown.map((agent) => ({ agent, workspace: several ? w : undefined })))
            }
            // The project's conversations newest first, whichever workspace each is in; then those with none found.
            found.sort((a, b) => newestFirst(a.agent, b.agent))
            items = [...found.map((f): Item => ({ kind: 'conversation', ...f })), ...empty]
            if (!items.length) {
              if (q) return []
              // Only worktrees left behind: the project starts a conversation, as one with no workspace.
              items = [{ kind: 'start', project }]
            }
          }
          return [{ key: project.id, project, count, folded: isFolded, data: isFolded ? [] : items }]
        },
      ),
    [projects, workspaces, agents, query, folded, searching, conversations],
  )

  const renderSectionHeader = useCallback(({ section }: { section: Section }) => <GroupHeader section={section} />, [])
  const renderSectionFooter = useCallback(() => <View className="h-2" />, [])
  const renderItem = useCallback(
    ({ item, index, section }: { item: Item; index: number; section: Section }) => {
      const first = index === 0
      const last = index === section.data.length - 1
      if (item.kind === 'start')
        return <StartRow project={item.project} first={first} last={last} onProject={onProject} />
      if (item.kind === 'conversation') {
        const childWorkers = workersByParent.get(item.agent.id) ?? NO_WORKERS
        const status = rowStatusFromWorkers(item.agent, childWorkers)
        const squad = summarizeSquadFromWorkers(item.agent, childWorkers)
        const hasSquad = squad.workers.length > 0 || squad.paused
        const squadText = squad.paused
          ? t('Paused')
          : squad.waitingCount > 0
            ? tf('{} needs you', squad.waitingCount)
            : squad.runningCount > 0
              ? tf('{} running', squad.runningCount)
              : squad.failedCount > 0
                ? t('Failed')
                : squad.workers.length > 0
                  ? tf(squad.workers.length === 1 ? '{} worker' : '{} workers', squad.workers.length)
                  : ''
        const squadTone =
          squad.paused || squad.failedCount > 0
            ? 'font-medium text-destructive'
            : squad.waitingCount > 0
              ? 'font-medium text-warning'
              : squad.runningCount > 0
                ? 'font-medium text-primary'
                : 'text-muted-foreground'
        const w = item.workspace
        return (
          <ConversationRow
            agentId={item.agent.id}
            title={conversationTitle(item.agent)}
            pinned={item.agent.pinned}
            muted={!!item.agent.muted}
            timestamp={item.agent.updatedAt || item.agent.createdAt}
            workspaceLabel={w ? w.name || w.branch || w.projectName : ''}
            workspaceIsBranch={!!w?.branch}
            status={status}
            hasSquad={hasSquad}
            squadText={squadText}
            squadTone={squadTone}
            participantKey={squad.participantProviders.slice(0, 3).join(',')}
            first={first}
            last={last}
            onConversation={onConversation}
          />
        )
      }
      const w = item.workspace
      return (
        <WorkspaceRow
          workspace={w}
          count={workspaceCounts.get(w.id) ?? 0}
          status={workspaceStatus(w, agents)}
          first={first}
          last={last}
          onWorkspace={onWorkspace}
        />
      )
    },
    [agents, workersByParent, workspaceCounts, onConversation, onProject, onWorkspace],
  )

  return (
    <SectionList
      sections={sections}
      keyExtractor={itemKey}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      {...scroll}
      stickySectionHeadersEnabled={false}
      contentInsetAdjustmentBehavior={underBar ? 'automatic' : 'never'}
      contentContainerStyle={{ paddingBottom: bottomInset }}
      windowSize={9}
      maxToRenderPerBatch={12}
      updateCellsBatchingPeriod={40}
      initialNumToRender={16}
      ListHeaderComponent={header}
      renderSectionHeader={renderSectionHeader}
      renderSectionFooter={renderSectionFooter}
      renderItem={renderItem}
      ListEmptyComponent={<ProjectListEmpty searching={searching} />}
    />
  )
}

/** How many conversations each workspace has, as `agentsOfWorkspace` has them (live, top-level), in O(N). */
function countWorkspaceAgents(agents: Record<string, Agent>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const a of Object.values(agents)) {
    if (!a.workspaceId || a.archived || a.parentId) continue
    counts.set(a.workspaceId, (counts.get(a.workspaceId) ?? 0) + 1)
  }
  return counts
}

/**
 * The empty list's words: connecting, or nothing there. The only part that reads the link (its state,
 * its round trip), so the link's updates never re-render a list that has projects in it.
 */
function ProjectListEmpty({ searching }: { searching: boolean }) {
  const link = useLink()
  const loaded = useApp((s) => s.loaded)
  return (
    <View className="items-center gap-3 px-8 pt-20">
      {link.conn.status !== 'open' || !loaded ? (
        <>
          {link.phase !== 'offline' && link.phase !== 'failed' && <WorkingMark size={24} />}
          <Text className="text-center text-sm text-muted-foreground">
            {link.phase === 'open' ? t('Connecting…') : link.label}
          </Text>
          {!!link.detail && (
            <Text className="text-center text-xs text-muted-foreground" numberOfLines={3}>
              {link.detail}
            </Text>
          )}
        </>
      ) : (
        <Text className="text-center text-sm text-muted-foreground">
          {searching ? t('No results') : t('No projects yet')}
        </Text>
      )}
    </View>
  )
}

/** A group's header: its chevron, name and count; pressed, it folds. */
function GroupHeader({ section }: { section: Section }) {
  return (
    <Pressable
      onPress={() => toggleFolded(section.project.id)}
      className="mx-4 h-9 flex-row items-center gap-1.5 px-2 active:opacity-60"
      accessibilityRole="button"
      accessibilityState={{ expanded: !section.folded }}
    >
      <View style={{ transform: [{ rotate: section.folded ? '-90deg' : '0deg' }] }}>
        <Icon sf="chevron.down" md="expand-more" size={12} color="faint" weight="semibold" />
      </View>
      <Text className="flex-1 text-sm font-semibold text-muted-foreground" numberOfLines={1}>
        {section.project.name}
      </Text>
      <Text className="text-sm text-faint">{section.count}</Text>
    </Pressable>
  )
}

const TONE: Record<RowStatus, { fill: string; color: string }> = {
  running: { fill: 'bg-primary/15', color: 'primary' },
  'needs-you': { fill: 'bg-warning/15', color: 'warning' },
  waiting: { fill: 'bg-muted-foreground/10', color: 'muted-foreground' },
  failed: { fill: 'bg-destructive/15', color: 'destructive' },
  done: { fill: 'bg-success/15', color: 'success' },
  idle: { fill: 'bg-muted-foreground/10', color: 'muted-foreground' },
}

/** Grouped rows' corners and dividers, as iOS's inset lists. */
const cardRow = (first: boolean, last: boolean) =>
  `mx-4 bg-card ${first ? 'rounded-t-xl' : ''} ${last ? 'rounded-b-xl' : ''}`

const WorkspaceRow = memo(function WorkspaceRow({
  workspace: w,
  count,
  status,
  first,
  last,
  onWorkspace,
}: {
  workspace: Workspace
  count: number
  status: RowStatus
  first: boolean
  last: boolean
  onWorkspace: (w: Workspace) => void
}) {
  useZh()
  const tone = TONE[status]
  const name = w.name || w.branch || w.projectName
  return (
    <Pressable
      onPress={() => onWorkspace(w)}
      className={`${cardRow(first, last)} flex-row items-center gap-3 pl-4 active:bg-accent`}
    >
      <View className={`size-9 items-center justify-center rounded-full ${tone.fill}`}>
        {w.branch ? (
          <Icon sf="arrow.triangle.branch" md="call-split" size={17} color={tone.color} />
        ) : (
          <Icon sf="folder" md="folder" size={17} color={tone.color} />
        )}
      </View>
      <View
        className={`min-h-[60px] flex-1 flex-row items-center gap-2 py-2.5 pr-4 ${last ? '' : 'border-b border-border'}`}
      >
        <View className="flex-1 gap-0.5">
          <Text className="text-base font-semibold text-foreground" numberOfLines={1}>
            {name}
          </Text>
          <Text className="text-sm text-muted-foreground" numberOfLines={1}>
            {count === 1 ? t('1 agent') : tf('{} agents', count)}
          </Text>
        </View>
        <AgoText at={w.activityAt} className="text-xs text-faint" />
        <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" weight="semibold" />
      </View>
    </Pressable>
  )
})

/**
 * A conversation, one row the whole of which opens it (as Claude's list): its title, under it the workspace it
 * runs in (when its project has more than one) and how long ago; at the right, what it is doing.
 */
const ConversationRow = memo(function ConversationRow({
  agentId,
  title,
  pinned,
  muted,
  timestamp,
  workspaceLabel,
  workspaceIsBranch,
  status,
  hasSquad,
  squadText,
  squadTone,
  participantKey,
  first,
  last,
  onConversation,
}: {
  agentId: string
  title: string
  pinned: boolean
  muted: boolean
  timestamp: string
  workspaceLabel: string
  workspaceIsBranch: boolean
  status: RowStatus
  hasSquad: boolean
  squadText: string
  squadTone: string
  participantKey: string
  first: boolean
  last: boolean
  onConversation: (agentId: string) => void
}) {
  useZh()
  const participantProviders = useMemo(() => (participantKey ? participantKey.split(',') : []), [participantKey])
  const pinLabel = pinned ? t('Unpin') : t('Pin')
  const muteLabel = muted ? t('Unmute notifications') : t('Mute notifications')
  const renameLabel = t('Rename')
  const archiveLabel = t('Archive')
  const menu = useMemo(
    () => [
      { label: pinLabel, run: () => session()?.pinAgent(agentId, !pinned) },
      { label: muteLabel, run: () => session()?.muteAgent(agentId, !muted) },
      {
        label: renameLabel,
        run: () => promptName(renameLabel, title, (name) => void session()?.renameAgent(agentId, name)),
      },
      { label: archiveLabel, destructive: true, run: () => void archiveWithUndo(agentId) },
    ],
    [agentId, pinned, muted, title, pinLabel, muteLabel, renameLabel, archiveLabel],
  )

  return (
    <RowMenu items={menu}>
      <Pressable
        onPress={() => onConversation(agentId)}
        onLongPress={rowLongPress}
        className={`${cardRow(first, last)} pl-4 active:bg-accent`}
      >
        <View
          className={`min-h-[56px] flex-row items-center gap-3 py-2.5 pr-4 ${last ? '' : 'border-b border-border'}`}
        >
          <View className="flex-1 gap-0.5">
            <Text className="text-base text-foreground" numberOfLines={2}>
              {pinned && (
                <>
                  <Icon sf="pin.fill" md="push-pin" size={11} color="muted-foreground" />{' '}
                </>
              )}
              {title}
              {muted && (
                <>
                  {' '}
                  <Icon sf="bell.slash.fill" md="notifications-off" size={11} color="muted-foreground" />
                </>
              )}
            </Text>
            <View className="flex-row items-center gap-1.5">
              {!!workspaceLabel && (
                <>
                  <Icon
                    sf={workspaceIsBranch ? 'arrow.triangle.branch' : 'folder'}
                    md={workspaceIsBranch ? 'call-split' : 'folder'}
                    size={11}
                    color="faint"
                  />
                  <Text className="shrink text-[13px] text-muted-foreground" numberOfLines={1}>
                    {workspaceLabel}
                  </Text>
                  <Text className="text-[13px] text-faint">·</Text>
                </>
              )}
              {hasSquad ? (
                <View className="flex-row items-center gap-1.5">
                  {participantProviders.length > 0 && (
                    <ProviderStack providerIds={participantProviders} size={12} ringClass="border-card" />
                  )}
                  <Text className={`text-[12.5px] ${squadTone}`} numberOfLines={1}>
                    {squadText}
                  </Text>
                </View>
              ) : (
                <AgoText at={timestamp} className="text-[13px] text-faint" />
              )}
            </View>
          </View>
          {status !== 'idle' && <StatusGlyph status={status} />}
        </View>
      </Pressable>
    </RowMenu>
  )
})

const StartRow = memo(function StartRow({
  project,
  first,
  last,
  onProject,
}: {
  project: Project
  first: boolean
  last: boolean
  onProject: (p: Project) => void
}) {
  useZh()
  return (
    <Pressable
      onPress={() => onProject(project)}
      className={`${cardRow(first, last)} flex-row items-center gap-3 pl-4 active:bg-accent`}
      accessibilityLabel={`${t('New conversation')} · ${project.name}`}
    >
      <View className="size-9 items-center justify-center rounded-full bg-primary/15">
        <Icon sf="square.and.pencil" md="edit-square" size={17} color="primary" />
      </View>
      <View className="min-h-[60px] flex-1 flex-row items-center gap-2 py-2.5 pr-4">
        <View className="flex-1 gap-0.5">
          <Text className="text-base font-semibold text-primary" numberOfLines={1}>
            {t('New conversation')}
          </Text>
          <Text className="font-mono text-xs text-muted-foreground" numberOfLines={1} ellipsizeMode="head">
            {project.rootPath}
          </Text>
        </View>
        <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" weight="semibold" />
      </View>
    </Pressable>
  )
})
