import { router } from 'expo-router'
import { memo, useCallback, useEffect, useMemo, useRef, type ComponentProps } from 'react'
import { Pressable, SectionList, Text, View } from 'react-native'
import { KeyboardController } from 'react-native-keyboard-controller'
import { useStore } from 'zustand'
import { placeName } from '@aries/core/attention'
import { conversationTitle, groupOf, type RowStatus } from '@aries/core/sidebar'
import type { Agent } from '@aries/core/model'
import type { Session } from '@aries/core/session'
import type { Listed } from '@aries/core/sessions'
import { AgoText } from '@/components/AgoText'
import { Icon } from '@/components/Icon'
import { StatusGlyph } from '@/components/StatusGlyph'
import { promptName } from '@/components/NamePrompt'
import { rowLongPress, SwipeRow } from '@/components/SwipeRow'
import { WorkingMark } from '@/components/WorkingMark'
import { choose } from '@/features/chat/Rows'
import { archiveWithUndo } from '@/features/chat/store'
import { ProviderStack } from '@/features/orchestration/ProviderStack'
import { cachedSupervisedIndex, rowStatusFromWorkers, summarizeSquadFromWorkers } from '@/features/orchestration/store'
import { sessionOf, useApp, useSessions } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { useLink, useLinkStore } from '@/lib/link'
import { createViewabilityTracker, RowMarkVisibility, type ViewabilityTracker } from '@/lib/viewability'
import { type Chat, chatsOf, moveTo, useComputerNames, useShownLists } from './computers'

const NO_WORKERS: Agent[] = []
const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 1, minimumViewTime: 0 }

export function compose() {
  void KeyboardController.dismiss()
  router.push('/new')
}

interface ChatRowModel {
  key: string
  hostId: string
  computer: string
  grouping: boolean
  agentId: string
  title: string
  timestamp: string
  ownPinned: boolean
  muted: boolean
  pinned: boolean
  workspaceName: string
  status: RowStatus
  hasSquad: boolean
  squadText: string
  squadTone: string
  participantKey: string
  last: boolean
  selected: boolean
}

type Section = { key: string; title: string; own?: boolean; data: ChatRowModel[] }

function sameRowModel(a: ChatRowModel | undefined, b: ChatRowModel): boolean {
  return (
    !!a &&
    a.hostId === b.hostId &&
    a.computer === b.computer &&
    a.grouping === b.grouping &&
    a.agentId === b.agentId &&
    a.title === b.title &&
    a.timestamp === b.timestamp &&
    a.ownPinned === b.ownPinned &&
    a.muted === b.muted &&
    a.pinned === b.pinned &&
    a.workspaceName === b.workspaceName &&
    a.status === b.status &&
    a.hasSquad === b.hasSquad &&
    a.squadText === b.squadText &&
    a.squadTone === b.squadTone &&
    a.participantKey === b.participantKey &&
    a.last === b.last &&
    a.selected === b.selected
  )
}

function buildRowModel(
  chat: Chat,
  listed: Record<string, Listed>,
  names: Record<string, string>,
  workers: Record<string, { get(id: string): Agent[] | undefined }>,
  last: boolean,
  selected: string | undefined,
): ChatRowModel {
  const { hostId, agent: item } = chat
  const { workspaces, projects, sidebarGroups } = listed[hostId].lists
  const childWorkers = workers[hostId]?.get(item.id) ?? NO_WORKERS
  const status = rowStatusFromWorkers(item, childWorkers)
  const squad = summarizeSquadFromWorkers(item, childWorkers)
  const hasSquad = squad.workers.length > 0 || squad.paused

  let squadText = ''
  let squadTone = 'text-muted-foreground'
  if (squad.paused) {
    squadText = t('Paused')
    squadTone = 'font-medium text-destructive'
  } else if (squad.waitingCount > 0) {
    squadText = tf('{} needs you', squad.waitingCount)
    squadTone = 'font-medium text-warning'
  } else if (squad.runningCount > 0) {
    squadText = tf('{} running', squad.runningCount)
    squadTone = 'font-medium text-primary'
  } else if (squad.failedCount > 0) {
    squadText = t('Failed')
    squadTone = 'font-medium text-destructive'
  } else if (squad.workers.length > 0) {
    const countLabel = tf(squad.workers.length === 1 ? '{} worker' : '{} workers', squad.workers.length)
    squadText =
      squad.additions > 0 || squad.deletions > 0
        ? `${countLabel} · +${squad.additions} −${squad.deletions}`
        : countLabel
  }

  return {
    key: chat.key,
    hostId,
    computer: names[hostId] ?? '',
    grouping: sidebarGroups.length > 0,
    agentId: item.id,
    title: conversationTitle(item),
    timestamp: item.updatedAt || item.createdAt,
    ownPinned: item.pinned,
    muted: !!item.muted,
    pinned: !!(item.pinned || (item.workspaceId && workspaces[item.workspaceId]?.pinned)),
    workspaceName:
      item.workspaceId && workspaces[item.workspaceId] ? placeName(workspaces[item.workspaceId], projects) : '',
    status,
    hasSquad,
    squadText,
    squadTone,
    participantKey: squad.participantProviders.slice(0, 3).join(','),
    last,
    selected: item.id === selected,
  }
}

function sectionsOf(
  listed: Record<string, Listed>,
  names: Record<string, string>,
  workers: Record<string, { get(id: string): Agent[] | undefined }>,
  query: string,
  selected: string | undefined,
  prevModels: Map<string, ChatRowModel>,
): { sections: Section[]; models: Map<string, ChatRowModel> } {
  const shown = chatsOf(listed, names, query)
  const isPinned = ({ hostId, agent }: Chat) =>
    !!(agent.pinned || (agent.workspaceId && listed[hostId].lists.workspaces[agent.workspaceId]?.pinned))
  const pinned = shown.filter(isPinned)
  const rest = shown.filter((c) => !isPinned(c))
  const groupNames = [...new Set(Object.values(listed).flatMap(({ lists }) => lists.sidebarGroups.map((g) => g.name)))]
  const rawSections: { key: string; title: string; own?: boolean; data: Chat[] }[] = []
  if (groupNames.length) {
    const by = new Map<string, Chat[]>(groupNames.map((name) => [name, []]))
    const none: Chat[] = []
    for (const c of rest) (by.get(groupOf(listed[c.hostId].lists.sidebarGroups, c.agent)?.name ?? '') ?? none).push(c)
    if (pinned.length) rawSections.push({ key: 'pinned', title: 'Pinned', data: pinned })
    for (const [title, data] of by) {
      if (data.length) rawSections.push({ key: `group:${title}`, title, own: true, data })
    }
    if (none.length) rawSections.push({ key: 'ungrouped', title: 'Ungrouped', data: none })
  } else if (!pinned.length) {
    if (rest.length) rawSections.push({ key: 'recent', title: '', data: rest })
  } else {
    rawSections.push({ key: 'pinned', title: 'Pinned', data: pinned })
    if (rest.length) rawSections.push({ key: 'recent', title: 'Recent', data: rest })
  }

  const models = new Map<string, ChatRowModel>()
  const sections: Section[] = rawSections.map((section) => ({
    key: section.key,
    title: section.title,
    own: section.own,
    data: section.data.map((chat, index) => {
      const next = buildRowModel(chat, listed, names, workers, index === section.data.length - 1, selected)
      const prev = prevModels.get(next.key)
      const stable = sameRowModel(prev, next) ? prev! : next
      models.set(stable.key, stable)
      return stable
    }),
  }))
  return { sections, models }
}

type ListProps = Omit<ComponentProps<typeof SectionList<ChatRowModel, Section>>, 'sections' | 'renderItem'>

export function ChatList({
  query,
  selected,
  onOpen = openPushed,
  ...props
}: ListProps & { query: string; selected?: string; onOpen?: (id: string) => void }) {
  const zh = useZh()
  const listed = useShownLists()
  const names = useComputerNames()
  const workers = useMemo(
    () => Object.fromEntries(Object.entries(listed).map(([id, l]) => [id, cachedSupervisedIndex(l.lists.agents)])),
    [listed],
  )
  const prevModelsRef = useRef<Map<string, ChatRowModel>>(new Map())
  const sections = useMemo(() => {
    void zh
    const next = sectionsOf(listed, names, workers, query, selected, prevModelsRef.current)
    prevModelsRef.current = next.models
    return next.sections
  }, [listed, names, workers, query, selected, zh])

  const openRef = useRef(onOpen)
  openRef.current = onOpen
  const open = useCallback((hostId: string, id: string) => {
    moveTo(hostId)
    openRef.current(id)
  }, [])

  const hasItemsRef = useRef(false)
  hasItemsRef.current = sections.some((s) => s.data.length > 0)
  const tracker = useMemo(createViewabilityTracker, [])
  useEffect(() => {
    tracker.reset()
  }, [tracker, query])
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: { isViewable: boolean; index?: number | null; item: ChatRowModel }[] }) => {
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

  const renderSectionHeader = useCallback(
    ({ section }: { section: Section }) =>
      section.title ? (
        <Text className="px-5 pt-4 pb-1 text-sm font-semibold text-muted-foreground" accessibilityRole="header">
          {section.own ? section.title : t(section.title)}
        </Text>
      ) : null,
    [],
  )

  const renderItem = useCallback(
    ({ item }: { item: ChatRowModel }) => (
      <Row
        rowKey={item.key}
        tracker={tracker}
        hostId={item.hostId}
        computer={item.computer}
        grouping={item.grouping}
        agentId={item.agentId}
        title={item.title}
        timestamp={item.timestamp}
        ownPinned={item.ownPinned}
        muted={item.muted}
        pinned={item.pinned}
        workspaceName={item.workspaceName}
        status={item.status}
        hasSquad={item.hasSquad}
        squadText={item.squadText}
        squadTone={item.squadTone}
        participantKey={item.participantKey}
        last={item.last}
        selected={item.selected}
        onOpen={open}
      />
    ),
    [open, tracker],
  )

  const listHeader = useMemo(() => <Away names={names} />, [names])
  const searching = !!query.trim()
  const listEmpty = useMemo(() => <ChatListEmpty searching={searching} />, [searching])

  return (
    <SectionList
      className="flex-1 bg-background"
      sections={sections}
      keyExtractor={keyOf}
      keyboardDismissMode="on-drag"
      stickySectionHeadersEnabled={false}
      contentContainerClassName="pb-8"
      windowSize={9}
      maxToRenderPerBatch={12}
      updateCellsBatchingPeriod={40}
      initialNumToRender={16}
      viewabilityConfig={VIEWABILITY_CONFIG}
      onViewableItemsChanged={onViewableItemsChanged}
      renderSectionHeader={renderSectionHeader}
      renderItem={renderItem}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={listEmpty}
      {...props}
    />
  )
}

function ChatListEmpty({ searching }: { searching: boolean }) {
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
          {searching ? t('No results') : t('No conversations yet')}
        </Text>
      )}
    </View>
  )
}

function Away({ names }: { names: Record<string, string> }) {
  const sessions = useSessions((s) => s.sessions)
  return Object.keys(names).map((id) =>
    sessions[id] ? <AwayLine key={id} session={sessions[id]} name={names[id]} /> : null,
  )
}

function AwayLine({ session: s, name }: { session: Session; name: string }) {
  const away = useStore(
    s.store,
    ({ conn }) => conn.status === 'closed' || (conn.status === 'connecting' && conn.attempt > 1),
  )
  const online = useLinkStore((l) => l.online)
  if (!away || !online) return null
  return (
    <View className="flex-row items-center gap-2 px-5 pt-3">
      <View className="size-2 rounded-full border-[1.5px] border-faint" />
      <Text className="flex-1 text-[13px] text-muted-foreground" numberOfLines={1}>
        {tf('{} can’t be reached, showing what was last seen', name)}
      </Text>
    </View>
  )
}

const keyOf = (c: ChatRowModel) => c.key
const openPushed = (id: string) => router.push({ pathname: '/chat/[agentId]', params: { agentId: id } })

const Row = memo(function Row({
  rowKey,
  tracker,
  hostId,
  computer,
  grouping,
  agentId,
  title,
  timestamp,
  ownPinned,
  muted,
  pinned,
  workspaceName,
  status,
  hasSquad,
  squadText,
  squadTone,
  participantKey,
  last,
  selected,
  onOpen,
}: {
  rowKey: string
  tracker: ViewabilityTracker
  hostId: string
  computer: string
  grouping: boolean
  agentId: string
  title: string
  timestamp: string
  ownPinned: boolean
  muted: boolean
  pinned: boolean
  workspaceName: string
  status: RowStatus
  hasSquad: boolean
  squadText: string
  squadTone: string
  participantKey: string
  last: boolean
  selected: boolean
  onOpen: (hostId: string, id: string) => void
}) {
  useZh()
  const pinLabel = ownPinned ? t('Unpin') : t('Pin')
  const archiveLabel = t('Archive')
  const renameLabel = t('Rename')
  const moveLabel = t('Move to group')
  const muteLabel = muted ? t('Unmute notifications') : t('Mute notifications')
  const participantProviders = useMemo(() => (participantKey ? participantKey.split(',') : []), [participantKey])
  const leading = useMemo(
    () => [
      {
        label: pinLabel,
        icon: ownPinned
          ? { sf: 'pin.slash.fill' as const, md: 'push-pin' as const }
          : { sf: 'pin.fill' as const, md: 'push-pin' as const },
        tone: 'bg-primary',
        run: () => sessionOf(hostId)?.pinAgent(agentId, !ownPinned),
      },
    ],
    [hostId, agentId, ownPinned, pinLabel],
  )
  const trailing = useMemo(
    () => [
      {
        label: archiveLabel,
        icon: { sf: 'archivebox.fill' as const, md: 'archive' as const },
        tone: 'bg-destructive',
        run: () => void archiveWithUndo(agentId, sessionOf(hostId)),
      },
    ],
    [hostId, agentId, archiveLabel],
  )

  const more = useMemo(
    () => [
      {
        label: renameLabel,
        run: () => promptName(renameLabel, title, (name) => void sessionOf(hostId)?.renameAgent(agentId, name)),
      },
      { label: muteLabel, run: () => sessionOf(hostId)?.muteAgent(agentId, !muted) },
      ...(grouping ? [{ label: moveLabel, run: () => moveToGroup(hostId, agentId) }] : []),
    ],
    [hostId, agentId, title, muted, renameLabel, muteLabel, moveLabel, grouping],
  )

  return (
    <SwipeRow leading={leading} more={more} trailing={trailing}>
      <Pressable
        onPress={() => onOpen(hostId, agentId)}
        onLongPress={rowLongPress}
        className="bg-background active:bg-accent"
        accessibilityState={{ selected }}
      >
        <View className={`gap-1 py-2.5 ${selected ? 'mx-2 rounded-xl bg-accent px-3' : 'px-5'}`}>
          <View className="flex-row items-start gap-3">
            <Text className="flex-1 text-base font-medium text-foreground" numberOfLines={2}>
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
            <View className="h-[22px] min-w-5 items-end justify-center">
              {status === 'idle' ? (
                <AgoText at={timestamp} className="text-[13px] text-faint" />
              ) : (
                <RowMarkVisibility tracker={tracker} rowKey={rowKey} active={status === 'running'}>
                  <StatusGlyph status={status} hostId={hostId} />
                </RowMarkVisibility>
              )}
            </View>
          </View>
          {(!!workspaceName || !!computer || hasSquad) && (
            <View className="flex-row items-center gap-1.5">
              {!!computer && (
                <View className="max-w-[45%] shrink-0 flex-row items-center gap-1">
                  <Icon sf="desktopcomputer" md="computer" size={11} color="muted-foreground" />
                  <Text className="shrink text-[13px] text-muted-foreground" numberOfLines={1}>
                    {computer}
                  </Text>
                </View>
              )}
              {!!computer && !!workspaceName && <Text className="text-[13px] text-faint">·</Text>}
              {!!workspaceName && (
                <Text className="shrink text-[13px] text-muted-foreground" numberOfLines={1}>
                  {workspaceName}
                </Text>
              )}
              {(!!workspaceName || !!computer) && hasSquad && <Text className="text-[13px] text-faint">·</Text>}
              {hasSquad && (
                <View className="flex-row items-center gap-1.5">
                  {participantProviders.length > 0 && (
                    <ProviderStack
                      providerIds={participantProviders}
                      size={12}
                      ringClass={selected ? 'border-accent' : 'border-background'}
                    />
                  )}
                  <Text
                    className={`text-[12.5px] ${squadTone}`}
                    numberOfLines={1}
                    style={{ fontVariant: ['tabular-nums'] }}
                  >
                    {squadText}
                  </Text>
                </View>
              )}
            </View>
          )}
        </View>
        {!last && <View className={`ml-5 h-px ${selected ? '' : 'bg-border'}`} />}
      </Pressable>
    </SwipeRow>
  )
})

function moveToGroup(hostId: string, agentId: string): void {
  const s = sessionOf(hostId)
  if (!s) return
  const { sidebarGroups: groups, agents } = s.store.getState()
  const current = agents[agentId]?.group
  choose(t('Move to group'), [
    ...groups.map((g) => ({
      label: g.id === current ? `✓ ${g.name}` : g.name,
      run: () => s.setAgentGroup(agentId, g.id),
    })),
    ...(current ? [{ label: t('No group'), run: () => s.setAgentGroup(agentId, null) }] : []),
    { label: t('New group…'), run: () => promptName(t('New group'), '', (name) => s.addGroupWith(name, agentId)) },
  ])
}
