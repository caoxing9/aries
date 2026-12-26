import { type MenuAction, MenuView } from '@react-native-menu/menu'
import type { SFSymbol } from 'expo-symbols'
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FlatList, Platform, Pressable, Text, View } from 'react-native'
import { KeyboardController, KeyboardChatScrollView, KeyboardStickyView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { readingPadding } from '@/lib/layout'
import { placeName } from '@aries/core/attention'
import { clearLiveTurnStart, foldAs } from '@aries/core/fold'
import { type Agent, isBusyOrWaiting, isRunning, isWaitingOnWorkers } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import type { Item } from '@aries/core/timeline'
import { EdgeFade, Glass, GLASS } from '@/components/Glass'
import { Icon } from '@/components/Icon'
import { useHeaderHeight } from 'expo-router/react-navigation'
import { ToLatest } from '@/features/chat/ToLatest'
import { useOlder } from '@/features/chat/older'
import { useTapToDismiss } from '@/features/chat/tapToDismiss'
import { newConversationPlace } from '@/features/projects/newPlace'
import { useToolDisplay, useTurnDuration } from '@/features/settings/store'
import { BackgroundWorkLine } from '@/features/chat/BackgroundWork'
import { Composer, restingBottom } from '@/features/chat/Composer'
import { promptName } from '@/components/NamePrompt'
import { PermissionCard } from '@/features/chat/Permission'
import { choose, RowView } from '@/features/chat/Rows'
import { TaskDock } from '@/features/chat/TaskDock'
import { rowEntryKey, stabilizeTimelineRows, type TimelineRowEntry } from '@/features/chat/timelineRows'
import { CollabHeaderBar } from '@/features/orchestration/CollabHeaderBar'
import { cachedBubbledPending, cachedWorkspaceAgents } from '@/features/orchestration/store'
import { archiveWithUndo, fork, loadAgentWork, setDraft, useChat } from '@/features/chat/store'
import { rememberPlace } from '@/features/projects/store'
import { session, useActive, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import { WorkingMark } from '@/components/WorkingMark'

const NO_ITEMS: Item[] = []

type Firsts = {
  newHere?: () => void
  pulls?: () => void
}

function forkHere(agent: Agent): void {
  void fork(agent).then((key) => {
    if (key && agent.workspaceId)
      router.replace({ pathname: '/new', params: { workspaceId: agent.workspaceId, draft: key } })
  })
}

function menu(agent: Agent, others: Agent[], firsts: Firsts): void {
  const s = session()
  const actions = [
    ...(firsts.newHere ? [{ label: t('New conversation'), run: firsts.newHere }] : []),
    ...(agent.workspaceId ? [{ label: t('Fork into new agent'), run: () => forkHere(agent) }] : []),
    ...(firsts.pulls ? [{ label: t('Pull requests'), run: firsts.pulls }] : []),
    ...(others.length
      ? [
          {
            label: tf('Switch agent · {}', others.length + 1),
            run: () =>
              choose(
                undefined,
                others.map((a) => ({
                  label: conversationTitle(a),
                  run: () => router.replace({ pathname: '/chat/[agentId]', params: { agentId: a.id } }),
                })),
              ),
          },
        ]
      : []),
    ...(agent.workspaceId
      ? [
          {
            label: t('Browse files'),
            run: () =>
              router.push({ pathname: '/files/[workspaceId]', params: { workspaceId: agent.workspaceId!, dir: '.' } }),
          },
          {
            label: t('Changes'),
            run: () => router.push({ pathname: '/changes/[workspaceId]', params: { workspaceId: agent.workspaceId! } }),
          },
        ]
      : []),
    { label: t('Artifacts'), run: () => router.push({ pathname: '/artifacts', params: { agentId: agent.id } }) },
    {
      label: t('Rename'),
      run: () => promptName(t('Rename'), conversationTitle(agent), (name) => void s?.renameAgent(agent.id, name)),
    },
    { label: agent.pinned ? t('Unpin') : t('Pin'), run: () => s?.pinAgent(agent.id, !agent.pinned) },
    {
      label: agent.muted ? t('Unmute notifications') : t('Mute notifications'),
      run: () => s?.muteAgent(agent.id, !agent.muted),
    },
    {
      label: t('Archive agent'),
      destructive: true,
      run: () =>
        void archiveWithUndo(agent.id).then((ok) => {
          if (ok) router.back()
        }),
    },
  ]
  choose(conversationTitle(agent), actions)
}

type MenuItem = {
  type: 'action'
  label: string
  icon?: { type: 'sfSymbol'; name: SFSymbol }
  destructive?: boolean
  state?: 'on' | 'off'
  onPress: () => void
}
type SubMenu = {
  type: 'submenu'
  label: string
  icon?: { type: 'sfSymbol'; name: SFSymbol }
  items: MenuItem[]
  inline?: boolean
}
const sf = (name: SFSymbol) => ({ type: 'sfSymbol' as const, name })

function nativeMenu(agent: Agent, others: Agent[], firsts: Firsts): (MenuItem | SubMenu)[] {
  const s = session()
  const go = (id: string) => router.replace({ pathname: '/chat/[agentId]', params: { agentId: id } })
  const head: MenuItem[] = [
    ...(firsts.newHere
      ? [
          {
            type: 'action' as const,
            label: t('New conversation'),
            icon: sf('square.and.pencil'),
            onPress: firsts.newHere,
          },
        ]
      : []),
    ...(agent.workspaceId
      ? [
          {
            type: 'action' as const,
            label: t('Fork into new agent'),
            icon: sf('arrow.triangle.branch'),
            onPress: () => forkHere(agent),
          },
        ]
      : []),
    ...(firsts.pulls
      ? [{ type: 'action' as const, label: t('Pull requests'), icon: sf('arrow.triangle.pull'), onPress: firsts.pulls }]
      : []),
  ]
  const top: (MenuItem | SubMenu)[] = [
    ...(others.length
      ? [
          {
            type: 'submenu' as const,
            label: t('Switch agent'),
            icon: sf('arrow.left.arrow.right'),
            items: [agent, ...others].map((a) => ({
              type: 'action' as const,
              label: conversationTitle(a),
              state: a.id === agent.id ? ('on' as const) : ('off' as const),
              onPress: () => a.id !== agent.id && go(a.id),
            })),
          },
        ]
      : []),
    ...(agent.workspaceId
      ? [
          {
            type: 'action' as const,
            label: t('Browse files'),
            icon: sf('folder'),
            onPress: () =>
              router.push({ pathname: '/files/[workspaceId]', params: { workspaceId: agent.workspaceId!, dir: '.' } }),
          },
          {
            type: 'action' as const,
            label: t('Changes'),
            icon: sf('plusminus'),
            onPress: () =>
              router.push({ pathname: '/changes/[workspaceId]', params: { workspaceId: agent.workspaceId! } }),
          },
        ]
      : []),
    {
      type: 'action',
      label: t('Artifacts'),
      icon: sf('square.stack.3d.up'),
      onPress: () => router.push({ pathname: '/artifacts', params: { agentId: agent.id } }),
    },
  ]
  const manage: MenuItem[] = [
    {
      type: 'action',
      label: t('Rename'),
      icon: sf('pencil'),
      onPress: () => promptName(t('Rename'), conversationTitle(agent), (name) => void s?.renameAgent(agent.id, name)),
    },
    {
      type: 'action',
      label: agent.pinned ? t('Unpin') : t('Pin'),
      icon: sf(agent.pinned ? 'pin.slash' : 'pin'),
      onPress: () => s?.pinAgent(agent.id, !agent.pinned),
    },
    {
      type: 'action',
      label: agent.muted ? t('Unmute notifications') : t('Mute notifications'),
      icon: sf(agent.muted ? 'bell' : 'bell.slash'),
      onPress: () => s?.muteAgent(agent.id, !agent.muted),
    },
    {
      type: 'action',
      label: t('Archive agent'),
      icon: sf('archivebox'),
      destructive: true,
      onPress: () =>
        void archiveWithUndo(agent.id).then((ok) => {
          if (ok) router.back()
        }),
    },
  ]
  return [
    ...(head.length ? [{ type: 'submenu' as const, label: '', inline: true, items: head }] : []),
    ...top,
    { type: 'submenu', label: '', inline: true, items: manage },
  ]
}

const IOS = Platform.OS === 'ios'

function popupMenu(items: (MenuItem | SubMenu)[]): { actions: MenuAction[]; run: Record<string, () => void> } {
  const run: Record<string, () => void> = {}
  const action = (item: MenuItem, id: string): MenuAction => {
    run[id] = item.onPress
    return {
      id,
      title: item.label,
      ...(item.state ? { state: item.state } : {}),
      ...(item.destructive ? { attributes: { destructive: true } } : {}),
    }
  }
  const actions = items.flatMap((item, i): MenuAction[] => {
    if (item.type === 'action') return [action(item, `${i}`)]
    if (item.inline) return item.items.map((x, j) => action(x, `${i}.${j}`))
    return [{ id: `${i}`, title: item.label, subactions: item.items.map((x, j) => action(x, `${i}.${j}`)) }]
  })
  return { actions, run }
}

const ChatHeader = memo(function ChatHeader({ agentId }: { agentId: string }) {
  useZh()
  const agent = useApp((s) => s.agents[agentId])
  const workspaceId = agent?.workspaceId
  const workspace = useApp((s) => (workspaceId ? s.workspaces[workspaceId] : undefined))
  const place = useApp((s) => (workspace ? placeName(workspace, s.projects) : ''))
  const gitRoot = useApp((s) =>
    workspace && s.projects[workspace.projectId]?.kind === 'git' ? workspace.projectRoot : undefined,
  )
  const workspaceAgents = useApp((s) => cachedWorkspaceAgents(s.agents, workspaceId))
  const others = useMemo(() => workspaceAgents.filter((a) => a.id !== agentId), [workspaceAgents, agentId])
  const background = useColors().background
  if (!agent) return null
  const newHere = () => {
    void KeyboardController.dismiss()
    const workspaces = session()?.store.getState().workspaces
    const params = workspace && workspaces ? newConversationPlace(workspace, workspaces) : undefined
    router.replace({ pathname: '/new', params: params ?? { workspaceId: agent.workspaceId! } })
  }
  const pulls = () => {
    if (gitRoot) router.push({ pathname: '/inbox', params: { root: gitRoot } })
  }
  const firsts: Firsts = {
    newHere: agent.workspaceId ? newHere : undefined,
    pulls: gitRoot ? pulls : undefined,
  }
  return (
    <Stack.Screen
      options={{
        headerTransparent: IOS,
        scrollEdgeEffects: { top: 'hidden', bottom: 'hidden', left: 'hidden', right: 'hidden' },
        headerShadowVisible: false,
        headerStyle: !IOS ? { backgroundColor: background } : undefined,
        headerTitle: () =>
          IOS ? (
            <Glass
              style={
                GLASS ? { height: 44, borderRadius: 22, justifyContent: 'center', paddingHorizontal: 16 } : undefined
              }
            >
              <View className="max-w-[230px] items-center">
                <Text className="text-[15px] font-semibold text-foreground" numberOfLines={1}>
                  {conversationTitle(agent)}
                </Text>
                {!!workspace && (
                  <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                    {place}
                  </Text>
                )}
              </View>
            </Glass>
          ) : (
            <View className="items-start">
              <Text className="text-lg font-medium text-foreground" numberOfLines={1}>
                {conversationTitle(agent)}
              </Text>
              {!!workspace && (
                <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                  {place}
                </Text>
              )}
            </View>
          ),
        unstable_headerRightItems: () => [
          {
            type: 'menu' as const,
            label: t('More'),
            icon: sf('ellipsis'),
            menu: { items: nativeMenu(agent, others, firsts) as never },
          },
        ],
        headerRight: () =>
          IOS ? (
            <Pressable
              hitSlop={6}
              onPress={() => menu(agent, others, firsts)}
              accessibilityLabel={t('More')}
              className="size-9 items-center justify-center"
            >
              <Icon sf="ellipsis" md="more-horiz" size={18} />
            </Pressable>
          ) : (
            <AndroidMenuButton items={nativeMenu(agent, others, firsts)} />
          ),
      }}
    />
  )
})

function AndroidMenuButton({ items }: { items: (MenuItem | SubMenu)[] }) {
  const { actions, run } = popupMenu(items)
  return (
    <MenuView actions={actions} onPressAction={({ nativeEvent }) => run[nativeEvent.event]?.()}>
      <View accessibilityRole="button" accessibilityLabel={t('More')} className="size-10 items-center justify-center">
        <Icon sf="ellipsis" md="more-vert" size={24} />
      </View>
    </MenuView>
  )
}

type ScrollEvent = { nativeEvent: { contentOffset: { y: number } } }

const ChatTimeline = memo(function ChatTimeline({
  agent,
  listRef,
  renderScroll,
  onScroll,
  contentContainerStyle,
}: {
  agent: Agent
  listRef: React.RefObject<FlatList | null>
  renderScroll: (props: React.ComponentProps<typeof KeyboardChatScrollView>) => React.ReactElement
  onScroll: (e: ScrollEvent) => void
  contentContainerStyle: { paddingTop: number; paddingBottom: number; paddingHorizontal: number }
}) {
  const agentId = agent.id
  const timeline = useApp((s) => s.timelines[agentId])
  const items = timeline?.items ?? NO_ITEMS
  const running = isRunning(agent)
  const waiting = isWaitingOnWorkers(agent)
  const waitingCount = agent.waitingOnWorkers ?? 1
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const display = useToolDisplay()
  const turnDuration = useTurnDuration()
  useEffect(() => {
    if (!running) clearLiveTurnStart(agentId)
  }, [running, agentId])

  const rows = useMemo(() => {
    const folded = foldAs(items, running, open, display, { dockedTodos: true, turnDuration })
    if (running) folded.push({ kind: 'live' })
    return folded.reverse()
  }, [items, running, open, display, turnDuration])

  const pendingFirst = agent.pending[0]
  const liveRevision = `${agent.pending.length}:${pendingFirst?.id ?? ''}:${pendingFirst?.kind ?? ''}:${pendingFirst?.title ?? ''}:${agent.lastUserMessageAt}`

  const stableRef = useRef<{ agentId: string; byKey: Map<string, TimelineRowEntry>; items: readonly Item[] }>({
    agentId: '',
    byKey: new Map(),
    items: NO_ITEMS,
  })
  const entries = useMemo(() => {
    const prev = stableRef.current
    const prevByKey = prev.agentId === agentId ? prev.byKey : new Map<string, TimelineRowEntry>()
    const prevItems = prev.agentId === agentId ? prev.items : NO_ITEMS
    const next = stabilizeTimelineRows(prevByKey, prevItems, rows, items, running, liveRevision)
    stableRef.current = { agentId, byKey: next.byKey, items }
    return next.entries
  }, [agentId, rows, items, running, liveRevision])

  const handleToggle = useCallback((id: string) => setOpen((o) => ({ ...o, [id]: !o[id] })), [])
  const attach = useCallback(
    (text: string) =>
      setDraft(agentId, `> ${text.trim().split('\n').join('\n> ')}\n\n${useChat.getState().drafts[agentId] ?? ''}`),
    [agentId],
  )
  const handleEndReached = useOlder(agentId, entries.length)

  const ctxRef = useRef({ items, agent, running, handleToggle, attach, turnDuration })
  ctxRef.current = { items, agent, running, handleToggle, attach, turnDuration }

  const renderItem = useCallback(({ item }: { item: TimelineRowEntry }) => {
    const ctx = ctxRef.current
    return (
      <RowView
        row={item.row}
        items={ctx.items}
        agent={ctx.agent}
        streaming={ctx.running}
        onToggle={ctx.handleToggle}
        onAttach={ctx.attach}
        turnDuration={ctx.turnDuration}
      />
    )
  }, [])

  const extraData = `${agentId}:${agent.provider}:${turnDuration}`
  const listFooter = useMemo(
    () =>
      timeline?.loadingOlder ? (
        <View className="items-center py-4">
          <WorkingMark size={22} />
        </View>
      ) : undefined,
    [timeline?.loadingOlder],
  )
  const listHeader = useMemo(
    () => (
      <>
        {timeline?.refreshing && !running && (
          <View className="items-start py-2">
            <WorkingMark size={22} />
          </View>
        )}
        {waiting && !running && (
          <Pressable
            onPress={() => router.push({ pathname: '/collab', params: { agentId } })}
            className="my-1.5 flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5 active:bg-accent"
          >
            <WorkingMark size={14} />
            <Text className="flex-1 text-xs font-medium text-foreground" numberOfLines={1}>
              {tf(waitingCount === 1 ? 'Waiting on {} sub-agent' : 'Waiting on {} sub-agents', waitingCount)}
            </Text>
            <Icon sf="chevron.right" md="chevron-right" size={12} color="faint" />
          </Pressable>
        )}
        <BackgroundWorkLine agentId={agentId} />
      </>
    ),
    [timeline?.refreshing, running, waiting, waitingCount, agentId],
  )

  if (timeline?.loading && items.length === 0) {
    return (
      <View className="flex-1 items-center justify-center">
        <WorkingMark size={24} />
      </View>
    )
  }
  return (
    <FlatList
      ref={listRef}
      inverted
      renderScrollComponent={renderScroll}
      onScroll={onScroll}
      scrollEventThrottle={64}
      data={entries}
      extraData={extraData}
      keyExtractor={rowEntryKey}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      windowSize={9}
      maxToRenderPerBatch={8}
      updateCellsBatchingPeriod={40}
      initialNumToRender={16}
      contentContainerStyle={contentContainerStyle}
      onEndReached={handleEndReached}
      onEndReachedThreshold={0.6}
      ListFooterComponent={listFooter}
      ListHeaderComponent={listHeader}
      renderItem={renderItem}
    />
  )
})

export default function Chat() {
  useZh()
  const insets = useSafeAreaInsets()
  const { agentId, draft } = useLocalSearchParams<{ agentId: string; draft?: string }>()
  useEffect(() => {
    if (draft) setDraft(agentId, draft)
  }, [agentId, draft])
  const agent = useApp((s) => s.agents[agentId])
  const activePending = useApp((s) => cachedBubbledPending(s.agents, agentId))
  const active = agent ? isBusyOrWaiting(agent) : false
  const list = useRef<FlatList>(null)
  const [away, setAway] = useState(false)
  const awayRef = useRef(false)
  const tapToDismiss = useTapToDismiss()
  const headerHeight = useHeaderHeight()
  const [composerHeight, setComposerHeight] = useState(0)
  const [collabHeight, setCollabHeight] = useState(0)
  useEffect(() => {
    setCollabHeight(0)
    awayRef.current = false
    setAway(false)
  }, [agentId])
  const [columnWidth, setColumnWidth] = useState(0)
  const side = readingPadding(columnWidth, 16)
  const renderScroll = useCallback(
    (props: React.ComponentProps<typeof KeyboardChatScrollView>) => (
      <KeyboardChatScrollView {...props} inverted offset={restingBottom(insets.bottom) - 6} />
    ),
    [insets.bottom],
  )

  const activeSession = useActive((a) => a.session)

  useFocusEffect(
    useCallback(() => {
      useActive.setState({ onScreen: agentId })
      activeSession?.openAgent(agentId)
      rememberPlace(activeSession?.store.getState().agents[agentId]?.workspaceId)
      loadAgentWork(agentId)
      return () => {
        if (useActive.getState().onScreen === agentId) useActive.setState({ onScreen: null })
      }
    }, [agentId, activeSession]),
  )

  useEffect(() => {
    if (!activeSession || !agentId) return
    return activeSession.watchTimeline(agentId)
  }, [activeSession, agentId])

  const handleScroll = useCallback((e: ScrollEvent) => {
    const far = e.nativeEvent.contentOffset.y > 600
    if (far !== awayRef.current) {
      awayRef.current = far
      setAway(far)
    }
  }, [])
  const scrollToLatest = useCallback(() => {
    list.current?.scrollToOffset({ offset: 0, animated: true })
  }, [])

  const contentContainerStyle = useMemo(
    () => ({
      paddingTop: composerHeight + 12,
      paddingBottom: (IOS ? headerHeight + collabHeight : 0) + 16,
      paddingHorizontal: side,
    }),
    [composerHeight, headerHeight, collabHeight, side],
  )

  if (!agent) {
    return (
      <View className="flex-1 items-center justify-center bg-background">
        <WorkingMark size={24} />
      </View>
    )
  }

  return (
    <View className="flex-1 bg-background" onLayout={(e) => setColumnWidth(e.nativeEvent.layout.width)}>
      <ChatHeader agentId={agentId} />
      {!IOS && <CollabHeaderBar agent={agent} horizontalInset={side} />}
      <View className="flex-1" {...tapToDismiss}>
        <ChatTimeline
          agent={agent}
          listRef={list}
          renderScroll={renderScroll}
          onScroll={handleScroll}
          contentContainerStyle={contentContainerStyle}
        />
      </View>
      {IOS && <EdgeFade edge="top" height={headerHeight + collabHeight + 12} />}
      {IOS && (
        <CollabHeaderBar agent={agent} topOffset={headerHeight + 4} horizontalInset={side} onHeight={setCollabHeight} />
      )}
      <KeyboardStickyView
        offset={{ opened: restingBottom(insets.bottom) - 6 }}
        style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}
        onLayout={(e) => {
          const h = Math.round(e.nativeEvent.layout.height)
          setComposerHeight((prev) => (prev === h ? prev : h))
        }}
      >
        <EdgeFade edge="bottom" height={composerHeight + 24} />
        <View style={{ paddingHorizontal: side - 16 }}>
          <ToLatest shown={away} onPress={scrollToLatest} />
          <TaskDock agentId={agent.id} running={active} />
          {activePending && (
            <View>
              {activePending.fromWorker && (
                <Pressable
                  onPress={() =>
                    router.push({
                      pathname: '/worker',
                      params: { parentId: agent.id, workerId: activePending.agent.id },
                    })
                  }
                  className="mx-4 mb-1 flex-row items-center gap-1.5"
                >
                  <Icon sf="person.2.fill" md="groups" size={12} color="warning" />
                  <Text className="flex-1 text-xs font-medium text-warning" numberOfLines={1}>
                    {tf('Waiting approval: {}', activePending.agent.lineage?.label || activePending.agent.title)}
                  </Text>
                  <Text className="text-xs font-semibold text-primary">{t('Inspect')}</Text>
                </Pressable>
              )}
              <PermissionCard
                key={`${activePending.agent.id}:${activePending.permission.id}`}
                agentId={activePending.agent.id}
                permission={activePending.permission}
              />
            </View>
          )}
          <Composer agent={agent} bottom={restingBottom(insets.bottom)} />
        </View>
      </KeyboardStickyView>
    </View>
  )
}
