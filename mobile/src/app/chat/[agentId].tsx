// A conversation: its timeline (the agent's work folded into lines), the
// line of what the agent does outside its turn at its end, the first
// pending permission and the composer. Its header: a new conversation in
// its workspace, its project's pull requests (a git project's) and the menu
// for the rest (switch agent, files, changes, fork, rename, pin,
// sub-agents, archive); stopping is the composer's own button.

import type { SFSymbol } from 'expo-symbols'
import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, FlatList, Platform, Pressable, Text, View } from 'react-native'
import { KeyboardController, KeyboardChatScrollView, KeyboardStickyView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { readingPadding } from '@/lib/layout'
import { type Subagent, sortSubagents } from '@aries/core/conversation'
import { foldAs, rowKey } from '@aries/core/fold'
import { type Agent, bubbledPendingOf, isRunning } from '@aries/core/model'
import { agentsOfWorkspace } from '@aries/core/session'
import { conversationTitle } from '@aries/core/sidebar'
import type { Item } from '@aries/core/timeline'
import { EdgeFade, Glass, GLASS } from '@/components/Glass'
import { Icon } from '@/components/Icon'
import { useHeaderHeight } from 'expo-router/react-navigation'
import { ToLatest } from '@/features/chat/ToLatest'
import { useTapToDismiss } from '@/features/chat/tapToDismiss'
import { newConversationPlace } from '@/features/projects/newPlace'
import { useToolDisplay } from '@/features/settings/store'
import { BackgroundWorkLine } from '@/features/chat/BackgroundWork'
import { Composer, restingBottom } from '@/features/chat/Composer'
import { PermissionCard } from '@/features/chat/Permission'
import { choose, RowView } from '@/features/chat/Rows'
import { TaskDock } from '@/features/chat/TaskDock'
import { CollabBar } from '@/features/orchestration/CollabBar'
import { openCrossModelSheet } from '@/features/orchestration/store'
import { archiveWithUndo, fork, loadAgentWork, setDraft, useChat } from '@/features/chat/store'
import { rememberPlace } from '@/features/projects/store'
import { session, useActive, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { useCSSVariable } from 'uniwind'
import { WorkingMark } from '@/components/WorkingMark'

const NO_ITEMS: Item[] = []
const NO_SUBS: Subagent[] = []

/** What once stood beside the menu in the bar, now at its head: a new conversation here, the project's pull requests, cross-model actions. */
type Firsts = {
  newHere?: () => void
  pulls?: () => void
  askOther?: () => void
  reviewChanges?: () => void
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
    ...(firsts.askOther ? [{ label: t('Ask another model…'), run: firsts.askOther }] : []),
    ...(firsts.reviewChanges ? [{ label: t('Review changes with…'), run: firsts.reviewChanges }] : []),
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
      run: () =>
        Alert.prompt(
          t('Rename'),
          undefined,
          (name) => name.trim() && void s?.renameAgent(agent.id, name.trim()),
          'plain-text',
          conversationTitle(agent),
        ),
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
    ...(firsts.askOther
      ? [
          {
            type: 'action' as const,
            label: t('Ask another model…'),
            icon: sf('sparkles'),
            onPress: firsts.askOther,
          },
        ]
      : []),
    ...(firsts.reviewChanges
      ? [
          {
            type: 'action' as const,
            label: t('Review changes with…'),
            icon: sf('doc.text.magnifyingglass'),
            onPress: firsts.reviewChanges,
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
      onPress: () =>
        Alert.prompt(
          t('Rename'),
          undefined,
          (name) => name.trim() && void s?.renameAgent(agent.id, name.trim()),
          'plain-text',
          conversationTitle(agent),
        ),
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

export default function Chat() {
  useZh()
  const insets = useSafeAreaInsets()
  // `draft`: words to start the message with (GitHub's Fix with agent).
  const { agentId, draft } = useLocalSearchParams<{ agentId: string; draft?: string }>()
  useEffect(() => {
    if (draft) setDraft(agentId, draft)
  }, [agentId, draft])
  const agent = useApp((s) => s.agents[agentId])
  const workspace = useApp((s) => (agent?.workspaceId ? s.workspaces[agent.workspaceId] : undefined))
  // Its project's pull requests, a git project's alone (one with no GitHub remote says so on their page).
  const gitRoot = useApp((s) =>
    workspace && s.projects[workspace.projectId]?.kind === 'git' ? workspace.projectRoot : undefined,
  )
  const agents = useApp((s) => s.agents)
  const timeline = useApp((s) => s.timelines[agentId])
  const subs = useChat((s) => s.subagents[agentId] ?? NO_SUBS)
  const items = timeline?.items ?? NO_ITEMS
  const running = agent ? isRunning(agent) : false
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const list = useRef<FlatList>(null)
  // Scrolled back into the conversation (the list is upside down: its start is the latest): a way back down.
  const [away, setAway] = useState(false)
  const display = useToolDisplay()
  const tapToDismiss = useTapToDismiss()
  const background = useCSSVariable('--color-background')
  // iOS: the bar see-through and the conversation under it, as Messages'; the composer floats over its end.
  const headerHeight = useHeaderHeight()
  const [composerHeight, setComposerHeight] = useState(0)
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

  const rows = useMemo(() => {
    const folded = foldAs(items, running, open, display, { dockedTodos: true })
    if (running) folded.push({ kind: 'live' })
    return folded.reverse()
  }, [items, running, open, display])

  if (!agent) {
    return (
      <View className="flex-1 items-center justify-center bg-background">
        <WorkingMark size={24} />
      </View>
    )
  }
  const others = agent.workspaceId ? agentsOfWorkspace(agents, agent.workspaceId).filter((a) => a.id !== agent.id) : []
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
  const askOther = () => {
    void KeyboardController.dismiss()
    openCrossModelSheet({ agentId: agent.id })
  }
  const reviewChanges = () => {
    void KeyboardController.dismiss()
    openCrossModelSheet({
      agentId: agent.id,
      title: t('Review changes with…'),
      role: 'reviewer',
      isolation: 'readonly',
      contextMode: 'diff',
      includeDiff: true,
      notifyParent: false,
      prompt:
        'Review the current uncommitted changes in this workspace. Focus on real bugs, logic regressions, edge cases, and security issues.',
    })
  }
  const firsts: Firsts = {
    newHere: agent.workspaceId ? newHere : undefined,
    pulls: gitRoot ? pulls : undefined,
    askOther,
    reviewChanges: gitRoot ? reviewChanges : undefined,
  }
  const attach = (text: string) =>
    setDraft(agent.id, `> ${text.trim().split('\n').join('\n> ')}\n\n${useChat.getState().drafts[agent.id] ?? ''}`)
  const askOtherMessage = (text: string) => {
    const clean = text.trim()
    if (!clean) return
    openCrossModelSheet({
      agentId: agent.id,
      title: t('Ask another model'),
      isolation: 'readonly',
      contextMode: 'attach',
      attachments: [{ kind: 'message', text: clean }],
      notifyParent: false,
    })
  }
  const activePending = bubbledPendingOf(agents, agent.id)[0]

  return (
    <View className="flex-1 bg-background" onLayout={(e) => setColumnWidth(e.nativeEvent.layout.width)}>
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
          headerTitle: () => (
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
                    {workspace.name || workspace.projectName}
                  </Text>
                )}
              </View>
            </Glass>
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
          headerRight: () => (
            <Pressable
              hitSlop={6}
              onPress={() => menu(agent, others, subs, firsts)}
              accessibilityLabel={t('More')}
              className="size-9 items-center justify-center"
            >
              <Icon sf="ellipsis" md="more-horiz" size={18} />
            </Pressable>
          ),
        }}
      />
      {/* A tap on the conversation, anywhere above the composer, puts the keyboard away (as Feishu's). */}
      <View className="flex-1" {...tapToDismiss}>
        {timeline?.loading && items.length === 0 ? (
          <View className="flex-1 items-center justify-center">
            <WorkingMark size={24} />
          </View>
        ) : (
          <FlatList
            ref={list}
            inverted
            renderScrollComponent={renderScroll}
            onScroll={(e) => {
              const far = e.nativeEvent.contentOffset.y > 600
              if (far !== away) setAway(far)
            }}
            scrollEventThrottle={64}
            data={rows}
            keyExtractor={rowKey}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            // Upside down: the top padding is at the screen's foot, over the composer; the bottom under the bar.
            contentContainerStyle={{
              paddingTop: composerHeight + 12,
              paddingBottom: (IOS ? headerHeight : 0) + 16,
              paddingHorizontal: side,
            }}
            onEndReached={() => void session()?.loadOlder(agentId)}
            onEndReachedThreshold={0.6}
            ListFooterComponent={
              timeline?.loadingOlder ? (
                <View className="items-center py-4">
                  <WorkingMark size={22} />
                </View>
              ) : undefined
            }
            // At the conversation's end (the list is upside down): what runs outside the turn, as T3 Code's.
            ListHeaderComponent={<BackgroundWorkLine agent={agent} />}
            renderItem={({ item }) => (
              <RowView
                row={item}
                items={items}
                agent={agent}
                onToggle={(id) => setOpen((o) => ({ ...o, [id]: !o[id] }))}
                onAttach={attach}
                onAskOther={askOtherMessage}
              />
            )}
          />
        )}
      </View>
      {IOS && <EdgeFade edge="top" height={headerHeight + 12} />}
      {/* Over the conversation's end, not under it; over the keyboard 6 between (the gap at rest, less those 6). */}
      <KeyboardStickyView
        offset={{ opened: restingBottom(insets.bottom) - 6 }}
        style={{ position: 'absolute', left: 0, right: 0, bottom: 0 }}
        onLayout={(e) => setComposerHeight(e.nativeEvent.layout.height)}
      >
        <EdgeFade edge="bottom" height={composerHeight + 24} />
        <View style={{ paddingHorizontal: side - 16 }}>
          <ToLatest shown={away} onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })} />
          <CollabBar agent={agent} />
          <TaskDock agentId={agent.id} items={items} running={running} />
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
