// A conversation: its timeline (the agent's work folded into lines), the
// line of what the agent does outside its turn at its end, the first
// pending permission and the composer. Its header: a new conversation in
// its workspace, its project's pull requests (a git project's) and the menu
// for the rest (switch agent, files, changes, fork, rename, pin,
// sub-agents, archive); stopping is the composer's own button.

import { type MenuAction, MenuView } from '@react-native-menu/menu'
import type { SFSymbol } from 'expo-symbols'
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FlatList, Platform, Pressable, Text, View } from 'react-native'
import { KeyboardController, KeyboardChatScrollView, KeyboardStickyView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { readingPadding } from '@/lib/layout'
import { placeName } from '@aries/core/attention'
import { type Subagent, sortSubagents } from '@aries/core/conversation'
import { clearLiveTurnStart, foldAs, rowKey } from '@aries/core/fold'
import { type Agent, isRunning } from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import type { Item } from '@aries/core/timeline'
import { EdgeFade, Glass, GLASS } from '@/components/Glass'
import { Icon } from '@/components/Icon'
import { useHeaderHeight } from 'expo-router/react-navigation'
import { ToLatest } from '@/features/chat/ToLatest'
import { useTapToDismiss } from '@/features/chat/tapToDismiss'
import { newConversationPlace } from '@/features/projects/newPlace'
import { useToolDisplay, useTurnDuration } from '@/features/settings/store'
import { BackgroundWorkLine } from '@/features/chat/BackgroundWork'
import { Composer, restingBottom } from '@/features/chat/Composer'
import { promptName } from '@/components/NamePrompt'
import { PermissionCard } from '@/features/chat/Permission'
import { choose, RowView } from '@/features/chat/Rows'
import { TaskDock } from '@/features/chat/TaskDock'
import { CollabHeaderBar } from '@/features/orchestration/CollabHeaderBar'
import { cachedBubbledPending, cachedWorkspaceAgents } from '@/features/orchestration/store'
import { archiveWithUndo, fork, loadAgentWork, setDraft, useChat } from '@/features/chat/store'
import { rememberPlace } from '@/features/projects/store'
import { session, useActive, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { useCSSVariable } from 'uniwind'
import { WorkingMark } from '@/components/WorkingMark'

const NO_ITEMS: Item[] = []
const NO_SUBS: Subagent[] = []

/** What once stood beside the menu in the bar, now at its head: a new conversation here, the project's pull requests. */
type Firsts = {
  newHere?: () => void
  pulls?: () => void
}

/** A fork carries on this conversation's work: in its place, its worktree included (New conversation leaves that). */
function forkHere(agent: Agent): void {
  void fork(agent).then((key) => {
    if (key && agent.workspaceId)
      router.replace({ pathname: '/new', params: { workspaceId: agent.workspaceId, draft: key } })
  })
}

function menu(agent: Agent, others: Agent[], subs: Subagent[], firsts: Firsts): void {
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
    ...(subs.length
      ? [
          {
            label: tf('Sub-agents · {}', subs.length),
            run: () =>
              choose(
                t('Sub-agents'),
                sortSubagents(subs).map((s) => ({
                  label: s.title || s.subtitle || s.id,
                  run: () => router.push({ pathname: '/subagent', params: { parentId: agent.id, id: s.id } }),
                })),
              ),
          },
        ]
      : []),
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

/** The same actions as `menu`, as iOS's own pull-down menu from the bar's button: icons, submenus, sections. */
function nativeMenu(agent: Agent, others: Agent[], subs: Subagent[], firsts: Firsts): (MenuItem | SubMenu)[] {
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
    ...(subs.length
      ? [
          {
            type: 'submenu' as const,
            label: tf('Sub-agents · {}', subs.length),
            icon: sf('person.2'),
            items: sortSubagents(subs).map((x) => ({
              type: 'action' as const,
              label: x.title || x.subtitle || x.id,
              onPress: () => router.push({ pathname: '/subagent', params: { parentId: agent.id, id: x.id } }),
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
      label: t('Archive agent'),
      icon: sf('archivebox'),
      destructive: true,
      onPress: () =>
        void archiveWithUndo(agent.id).then((ok) => {
          if (ok) router.back()
        }),
    },
  ]
  // Sections, as UIKit draws them: an inline submenu is a group with a divider over it.
  return [
    ...(head.length ? [{ type: 'submenu' as const, label: '', inline: true, items: head }] : []),
    ...top,
    { type: 'submenu', label: '', inline: true, items: manage },
  ]
}

const IOS = Platform.OS === 'ios'

/**
 * `nativeMenu` as Android's popup menu (`MenuView`) from the bar's overflow button: an alert, which `choose`
 * falls back to there, holds three buttons and drops the rest. The popup draws no sections, so the inline
 * groups' items join the list in their order; a submenu stays one (Android's popup nests a single level, as
 * this has).
 */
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

/**
 * The bar's title and menu, a component of its own: it reads the conversation, its workspace, the other
 * conversations there and its sub-agents, never the timeline, so a streamed reply (every 32 ms) does not
 * rebuild the screen's options nor UIKit's pull-down menu.
 */
const ChatHeader = memo(function ChatHeader({ agentId }: { agentId: string }) {
  useZh()
  const agent = useApp((s) => s.agents[agentId])
  const workspaceId = agent?.workspaceId
  const workspace = useApp((s) => (workspaceId ? s.workspaces[workspaceId] : undefined))
  // Where it runs as the desktop says it: the project (renamed or not), a worktree's branch.
  const place = useApp((s) => (workspace ? placeName(workspace, s.projects) : ''))
  // Its project's pull requests, a git project's alone (one with no GitHub remote says so on their page).
  const gitRoot = useApp((s) =>
    workspace && s.projects[workspace.projectId]?.kind === 'git' ? workspace.projectRoot : undefined,
  )
  // WeakMap-cached by `s.agents` identity so timeline-only stream commits pay O(1)
  // while still reflecting fresh workspace titles immediately.
  const workspaceAgents = useApp((s) => cachedWorkspaceAgents(s.agents, workspaceId))
  const others = useMemo(() => workspaceAgents.filter((a) => a.id !== agentId), [workspaceAgents, agentId])
  const subs = useChat((s) => s.subagents[agentId] ?? NO_SUBS)
  const background = useCSSVariable('--color-background')
  if (!agent) return null
  // A new conversation, at the head of the bar's menu: in this one's workspace, or its project's checkout when
  // that is a worktree (`newConversationPlace`). In this one's place, as switching to another conversation is,
  // so conversations do not pile up under each other.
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
        // iOS: see-through, the conversation under the title and the buttons, softened by the edge's blur below
        // (the inverted list never tells the bar it is scrolled under it, so UIKit's own edge does not come).
        // Elsewhere a bar of its own colour.
        headerTransparent: IOS,
        // UIKit's own edge would take the upside-down list's top for the screen's foot: the blur here instead.
        scrollEdgeEffects: { top: 'hidden', bottom: 'hidden', left: 'hidden', right: 'hidden' },
        headerShadowVisible: false,
        headerStyle: !IOS && typeof background === 'string' ? { backgroundColor: background } : undefined,
        headerTitle: () =>
          IOS ? (
            // On a glass capsule of its own, as Messages' name.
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
            // Android: no glass, whose stand-in (a card with a hairline) would box the title in the bar; the
            // title and its place at the bar's start, as Material's top bar sets them, larger than iOS's.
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
        // iOS: the bar's own button and pull-down menu (UIKit's, with icons and sections).
        unstable_headerRightItems: () => [
          {
            type: 'menu' as const,
            label: t('More'),
            icon: sf('ellipsis'),
            menu: { items: nativeMenu(agent, others, subs, firsts) as never },
          },
        ],
        headerRight: () =>
          IOS ? (
            <Pressable
              hitSlop={6}
              onPress={() => menu(agent, others, subs, firsts)}
              accessibilityLabel={t('More')}
              className="size-9 items-center justify-center"
            >
              <Icon sf="ellipsis" md="more-horiz" size={18} />
            </Pressable>
          ) : (
            <AndroidMenuButton items={nativeMenu(agent, others, subs, firsts)} />
          ),
      }}
    />
  )
})

/** Android's overflow button in the bar: Material's vertical mark, opening `popupMenu`. */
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

/**
 * The conversation's rows: the one part of the screen that reads the timeline, so a streamed reply
 * re-renders this list alone (and, through `RowView`'s memo, only the rows that changed), never the
 * bar, the collaboration pill or the composer.
 */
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

  const handleToggle = useCallback((id: string) => setOpen((o) => ({ ...o, [id]: !o[id] })), [])
  const attach = useCallback(
    (text: string) =>
      setDraft(agentId, `> ${text.trim().split('\n').join('\n> ')}\n\n${useChat.getState().drafts[agentId] ?? ''}`),
    [agentId],
  )
  const handleEndReached = useCallback(() => {
    void session()?.loadOlder(agentId)
  }, [agentId])
  // The latest `items` go to every row as they are: `RowView`'s memo keeps the rows that did not change.
  const renderItem = useCallback(
    ({ item }: { item: (typeof rows)[number] }) => (
      <RowView
        row={item}
        items={items}
        agent={agent}
        onToggle={handleToggle}
        onAttach={attach}
        turnDuration={turnDuration}
      />
    ),
    [items, agent, handleToggle, attach, turnDuration],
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
      data={rows}
      keyExtractor={rowKey}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      windowSize={9}
      maxToRenderPerBatch={8}
      updateCellsBatchingPeriod={40}
      initialNumToRender={16}
      // Upside down: the top padding is at the screen's foot, over the composer; the bottom under the bar.
      contentContainerStyle={contentContainerStyle}
      onEndReached={handleEndReached}
      onEndReachedThreshold={0.6}
      ListFooterComponent={
        timeline?.loadingOlder ? (
          <View className="items-center py-4">
            <WorkingMark size={22} />
          </View>
        ) : undefined
      }
      // At the conversation's end (the list is upside down): what runs outside the turn, as T3 Code's.
      // Before it, while rows kept from before (the phone's cache, the last visit) are brought up to date: the mark,
      // so they do not read as all there is. A running turn's live line already says so.
      ListHeaderComponent={
        <>
          {timeline?.refreshing && !running && (
            <View className="items-start py-2">
              <WorkingMark size={22} />
            </View>
          )}
          <BackgroundWorkLine agentId={agentId} />
        </>
      }
      renderItem={renderItem}
    />
  )
})

export default function Chat() {
  useZh()
  const insets = useSafeAreaInsets()
  // `draft`: words to start the message with (GitHub's Fix with agent).
  const { agentId, draft } = useLocalSearchParams<{ agentId: string; draft?: string }>()
  useEffect(() => {
    if (draft) setDraft(agentId, draft)
  }, [agentId, draft])
  const agent = useApp((s) => s.agents[agentId])
  const activePending = useApp((s) => cachedBubbledPending(s.agents, agentId))
  const running = agent ? isRunning(agent) : false
  const list = useRef<FlatList>(null)
  // Scrolled back into the conversation (the list is upside down: its start is the latest): a way back down.
  const [away, setAway] = useState(false)
  const awayRef = useRef(false)
  const tapToDismiss = useTapToDismiss()
  // iOS: the bar see-through and the conversation under it, as Messages'; the composer floats over its end.
  const headerHeight = useHeaderHeight()
  const [composerHeight, setComposerHeight] = useState(0)
  const [collabHeight, setCollabHeight] = useState(0)
  useEffect(() => {
    setCollabHeight(0)
    awayRef.current = false
    setAway(false)
  }, [agentId])
  // The column's width: wide (an iPad's, beside the sidebar or without it), the conversation keeps a
  // reading width in its middle.
  const [columnWidth, setColumnWidth] = useState(0)
  const side = readingPadding(columnWidth, 16)
  // The list lifts with the keyboard as the composer does (by the keyboard's height less the home indicator's
  // room, the sticky view's offset): the last messages stay above the composer, not under it and the keys.
  const renderScroll = useCallback(
    (props: React.ComponentProps<typeof KeyboardChatScrollView>) => (
      <KeyboardChatScrollView {...props} inverted offset={restingBottom(insets.bottom) - 6} />
    ),
    [insets.bottom],
  )

  // On screen: its timeline loaded and kept live, its attention cleared, its sub-agents and background work known.
  useFocusEffect(
    useCallback(() => {
      useActive.setState({ onScreen: agentId })
      session()?.openAgent(agentId)
      rememberPlace(session()?.store.getState().agents[agentId]?.workspaceId)
      loadAgentWork(agentId)
      return () => {
        if (useActive.getState().onScreen === agentId) useActive.setState({ onScreen: null })
      }
    }, [agentId]),
  )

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
      {/* A tap on the conversation, anywhere above the composer, puts the keyboard away (as Feishu's). */}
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
      {/* Over the conversation's end, not under it; over the keyboard 6 between (the gap at rest, less those 6). */}
      <KeyboardStickyView
        offset={{ opened: restingBottom(insets.bottom) - 6 }}
        style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}
        onLayout={(e) => setComposerHeight(e.nativeEvent.layout.height)}
      >
        <EdgeFade edge="bottom" height={composerHeight + 24} />
        <View style={{ paddingHorizontal: side - 16 }}>
          <ToLatest shown={away} onPress={scrollToLatest} />
          <TaskDock agentId={agent.id} running={running} />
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
