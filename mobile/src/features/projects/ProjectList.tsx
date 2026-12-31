import { memo, useCallback, useEffect, useMemo, useRef } from 'react'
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
import { createViewabilityTracker, RowMarkVisibility, type ViewabilityTracker } from '@/lib/viewability'
import { loadFolded, projectGroups, toggleFolded, useFolded } from './store'
import { WorkingMark } from '@/components/WorkingMark'
import { StatusGlyph } from '@/components/StatusGlyph'
import { ProviderStack } from '@/features/orchestration/ProviderStack'
import { cachedSupervisedIndex, rowStatusFromWorkers, summarizeSquadFromWorkers } from '@/features/orchestration/store'

const NO_WORKERS: Agent[] = []
const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 1, minimumViewTime: 0 }

type RowItem =
  | {
      kind: 'workspace'
      key: string
      workspace: Workspace
      count: number
      status: RowStatus
      first: boolean
      last: boolean
    }
  | { kind: 'start'; key: string; project: Project; first: boolean; last: boolean }
  | {
      kind: 'conversation'
      key: string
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
    }

const itemKey = (item: RowItem) => item.key

function sameRowItem(a: RowItem | undefined, b: RowItem): boolean {
  if (!a || a.kind !== b.kind || a.first !== b.first || a.last !== b.last) return false
  if (a.kind === 'start' && b.kind === 'start') return a.project === b.project
  if (a.kind === 'workspace' && b.kind === 'workspace') {
    return a.workspace === b.workspace && a.count === b.count && a.status === b.status
  }
  if (a.kind === 'conversation' && b.kind === 'conversation') {
    return (
      a.agentId === b.agentId &&
      a.title === b.title &&
      a.pinned === b.pinned &&
      a.muted === b.muted &&
      a.timestamp === b.timestamp &&
      a.workspaceLabel === b.workspaceLabel &&
      a.workspaceIsBranch === b.workspaceIsBranch &&
      a.status === b.status &&
      a.hasSquad === b.hasSquad &&
      a.squadText === b.squadText &&
      a.squadTone === b.squadTone &&
      a.participantKey === b.participantKey
    )
  }
  return false
}

const newestFirst = (a: Agent, b: Agent) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt)

interface Section {
  key: string
  project: Project
  count: number
  folded: boolean
  data: RowItem[]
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
  onProject: (p: Project) => void
  bottomInset?: number
  underBar?: boolean
  conversations?: boolean
  onConversation?: (agentId: string) => void
  scroll?: ReturnType<typeof usePullToSearch>
}) {
  const zh = useZh()
  const projects = useApp((s) => s.projects)
  const workspaces = useApp((s) => s.workspaces)
  const agents = useApp((s) => s.agents)
  const folded = useFolded((s) => s.folded)
  useEffect(loadFolded, [])
  const searching = !!query.trim()
  const workersByParent = useMemo(() => cachedSupervisedIndex(agents), [agents])
  const workspaceCounts = useMemo(() => countWorkspaceAgents(agents), [agents])

  const prevRowsRef = useRef<Map<string, RowItem>>(new Map())
  const sections = useMemo<Section[]>(() => {
    void zh
    const nextRows = new Map<string, RowItem>()
    const keep = (item: RowItem): RowItem => {
      const prev = prevRowsRef.current.get(item.key)
      const stable = sameRowItem(prev, item) ? prev! : item
      nextRows.set(stable.key, stable)
      return stable
    }
    const built = projectGroups({ projects, workspaces, agents }, conversations ? '' : query).flatMap(
      ({ project, workspaces: list }) => {
        const isFolded = !searching && folded.includes(project.id)
        type RawItem =
          | { kind: 'workspace'; workspace: Workspace }
          | { kind: 'start'; project: Project }
          | { kind: 'conversation'; agent: Agent; workspace?: Workspace }
        let raw: RawItem[]
        let count = list.length
        if (!list.length) raw = [{ kind: 'start', project }]
        else if (!conversations) raw = list.map((w) => ({ kind: 'workspace', workspace: w }))
        else {
          const q = query.trim().toLowerCase()
          const has = (f: string | undefined) => !!f && f.toLowerCase().includes(q)
          const projectHit = !q || has(project.name) || has(project.rootPath)
          const shownList = list.filter((w) => w.kind !== 'worktree' || workspaceConversations(agents, w.id).length)
          const several = shownList.length > 1
          raw = []
          count = 0
          const found: { agent: Agent; workspace?: Workspace }[] = []
          const empty: RawItem[] = []
          for (const w of shownList) {
            const workspaceHit = projectHit || has(w.name) || has(w.branch) || has(w.directory)
            const all = workspaceConversations(agents, w.id)
            const shown = workspaceHit ? all : all.filter((a) => has(conversationTitle(a)))
            count += shown.length
            if (!all.length) {
              if (q && workspaceHit) empty.push({ kind: 'workspace', workspace: w })
              continue
            }
            found.push(...shown.map((agent) => ({ agent, workspace: several ? w : undefined })))
          }
          found.sort((a, b) => newestFirst(a.agent, b.agent))
          raw = [...found.map((f): RawItem => ({ kind: 'conversation', ...f })), ...empty]
          if (!raw.length) {
            if (q) return []
            raw = [{ kind: 'start', project }]
          }
        }
        const data: RowItem[] = isFolded
          ? []
          : raw.map((item, index) => {
              const first = index === 0
              const last = index === raw.length - 1
              if (item.kind === 'start') {
                return keep({ kind: 'start', key: `start:${item.project.id}`, project: item.project, first, last })
              }
              if (item.kind === 'workspace') {
                const w = item.workspace
                return keep({
                  kind: 'workspace',
                  key: w.id,
                  workspace: w,
                  count: workspaceCounts.get(w.id) ?? 0,
                  status: workspaceStatus(w, agents),
                  first,
                  last,
                })
              }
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
              return keep({
                kind: 'conversation',
                key: `agent:${item.agent.id}`,
                agentId: item.agent.id,
                title: conversationTitle(item.agent),
                pinned: item.agent.pinned,
                muted: !!item.agent.muted,
                timestamp: item.agent.updatedAt || item.agent.createdAt,
                workspaceLabel: w ? w.name || w.branch || w.projectName : '',
                workspaceIsBranch: !!w?.branch,
                status,
                hasSquad,
                squadText,
                squadTone,
                participantKey: squad.participantProviders.slice(0, 3).join(','),
                first,
                last,
              })
            })
        return [{ key: project.id, project, count, folded: isFolded, data }]
      },
    )
    prevRowsRef.current = nextRows
    return built
  }, [projects, workspaces, agents, workersByParent, workspaceCounts, query, folded, searching, conversations, zh])

  const handlersRef = useRef({ onWorkspace, onProject, onConversation })
  handlersRef.current = { onWorkspace, onProject, onConversation }
  const handleWorkspace = useCallback((w: Workspace) => handlersRef.current.onWorkspace(w), [])
  const handleProject = useCallback((p: Project) => handlersRef.current.onProject(p), [])
  const handleConversation = useCallback((id: string) => handlersRef.current.onConversation(id), [])

  const hasItemsRef = useRef(false)
  hasItemsRef.current = sections.some((s) => s.data.length > 0)
  const tracker = useMemo(createViewabilityTracker, [])
  useEffect(() => {
    tracker.reset()
  }, [tracker, query, folded, conversations])
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: { isViewable: boolean; index?: number | null; item: RowItem }[] }) => {
      const keys: string[] = []
      for (const token of viewableItems) {
        if (token.isViewable && token.index != null && token.item) keys.push(token.item.key)
      }
      if (keys.length === 0 && hasItemsRef.current) {
        tracker.reset()
        return
      }
      tracker.update(keys)
    },
    [tracker],
  )

  const renderSectionHeader = useCallback(({ section }: { section: Section }) => <GroupHeader section={section} />, [])
  const renderSectionFooter = useCallback(() => <View className="h-2" />, [])
  const renderItem = useCallback(
    ({ item }: { item: RowItem }) => {
      if (item.kind === 'start') {
        return <StartRow project={item.project} first={item.first} last={item.last} onProject={handleProject} />
      }
      if (item.kind === 'conversation') {
        return (
          <ConversationRow
            rowKey={item.key}
            tracker={tracker}
            agentId={item.agentId}
            title={item.title}
            pinned={item.pinned}
            muted={item.muted}
            timestamp={item.timestamp}
            workspaceLabel={item.workspaceLabel}
            workspaceIsBranch={item.workspaceIsBranch}
            status={item.status}
            hasSquad={item.hasSquad}
            squadText={item.squadText}
            squadTone={item.squadTone}
            participantKey={item.participantKey}
            first={item.first}
            last={item.last}
            onConversation={handleConversation}
          />
        )
      }
      return (
        <WorkspaceRow
          workspace={item.workspace}
          count={item.count}
          status={item.status}
          first={item.first}
          last={item.last}
          onWorkspace={handleWorkspace}
        />
      )
    },
    [handleConversation, handleProject, handleWorkspace, tracker],
  )

  const listEmpty = useMemo(() => <ProjectListEmpty searching={searching} />, [searching])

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
      viewabilityConfig={VIEWABILITY_CONFIG}
      onViewableItemsChanged={onViewableItemsChanged}
      ListHeaderComponent={header}
      renderSectionHeader={renderSectionHeader}
      renderSectionFooter={renderSectionFooter}
      renderItem={renderItem}
      ListEmptyComponent={listEmpty}
    />
  )
}

function countWorkspaceAgents(agents: Record<string, Agent>): Map<string, number> {
  const counts = new Map<string, number>()
  for (const a of Object.values(agents)) {
    if (!a.workspaceId || a.archived || a.parentId) continue
    counts.set(a.workspaceId, (counts.get(a.workspaceId) ?? 0) + 1)
  }
  return counts
}

function ProjectListEmpty({ searching }: { searching: boolean }) {
  const link = useLink()
  const loaded = useApp((s) => s.loaded)
  return (
    <View className="items-center gap-3 px-8 pt-20">
      {link.conn.status !== 'open' || !loaded ? (
        <>
          {link.phase !== 'offline' && link.phase !== 'failed' && <WorkingMark size={24} still />}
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

const ConversationRow = memo(function ConversationRow({
  rowKey,
  tracker,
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
  rowKey: string
  tracker: ViewabilityTracker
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
          {status !== 'idle' && (
            <RowMarkVisibility tracker={tracker} rowKey={rowKey} active={status === 'running'}>
              <StatusGlyph status={status} />
            </RowMarkVisibility>
          )}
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
