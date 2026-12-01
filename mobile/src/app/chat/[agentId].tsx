// A conversation: its timeline (the agent's work folded into lines), what
// the agent does in the background, the first pending permission and the
// composer; its header's menu for the rest (switch agent, files, fork,
// rename, pin, stop, archive).

import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, Alert, FlatList, Pressable, Text, View } from 'react-native'
import { KeyboardStickyView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { foldAs, rowKey } from '@sophon/core/fold'
import { type Agent, isRunning } from '@sophon/core/model'
import { agentsOfWorkspace } from '@sophon/core/session'
import { conversationTitle } from '@sophon/core/sidebar'
import type { Item } from '@sophon/core/timeline'
import { Icon } from '@/components/Icon'
import { useToolDisplay } from '@/features/settings/store'
import { Composer } from '@/features/chat/Composer'
import { PermissionCard } from '@/features/chat/Permission'
import { choose, RowView } from '@/features/chat/Rows'
import { fork, loadAgentWork, setDraft, stopBackground, useChat } from '@/features/chat/store'
import { session, useActive, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'

const NO_ITEMS: Item[] = []
const NONE: never[] = []

/** What the agent has going besides the turn: its sub-agents and background work. */
function Tracks({ agent }: { agent: Agent }) {
  const subs = useChat((s) => s.subagents[agent.id] ?? NONE)
  const background = useChat((s) => s.background[agent.id] ?? NONE)
  const working = subs.filter((s) => s.status === 'running')
  if (!subs.length && !background.length) return null
  return (
    <View className="mx-3 mb-2 flex-row flex-wrap gap-2">
      {subs.length > 0 && (
        <Pressable
          onPress={() =>
            choose(
              t('Sub-agents'),
              subs.map((s) => ({ label: s.title || s.subtitle || s.id, run: () => router.push({ pathname: '/subagent', params: { parentId: agent.id, id: s.id } }) })),
            )
          }
          className="h-8 flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3 active:bg-accent"
        >
          <Icon sf="person.2" md="smart-toy" size={13} color="muted-foreground" />
          <Text className="text-xs text-muted-foreground">{working.length ? tf('Sub-agents · {} working', working.length) : tf('Sub-agents · {}', subs.length)}</Text>
        </Pressable>
      )}
      {background.map((b) => (
        <Pressable
          key={b.id}
          onPress={() =>
            b.stopToken &&
            Alert.alert(b.label || t('Background task'), undefined, [
              { text: t('Cancel'), style: 'cancel' },
              { text: t('Stop'), style: 'destructive', onPress: () => stopBackground(agent.id, b.id, b.stopToken!) },
            ])
          }
          className="h-8 max-w-[240px] flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3 active:bg-accent"
        >
          <ActivityIndicator size="small" />
          <Text className="shrink text-xs text-muted-foreground" numberOfLines={1}>
            {b.label || t('Background task')}
          </Text>
        </Pressable>
      ))}
    </View>
  )
}

function menu(agent: Agent, others: Agent[], subCount: number): void {
  const s = session()
  const actions = [
    ...(others.length
      ? [
          {
            label: tf('Switch agent · {}', others.length + 1),
            run: () =>
              choose(
                undefined,
                others.map((a) => ({ label: conversationTitle(a), run: () => router.replace({ pathname: '/chat/[agentId]', params: { agentId: a.id } }) })),
              ),
          },
        ]
      : []),
    ...(agent.workspaceId ? [{ label: t('Browse files'), run: () => router.push({ pathname: '/files/[workspaceId]', params: { workspaceId: agent.workspaceId!, dir: '.' } }) }] : []),
    ...(agent.workspaceId ? [{ label: t('New conversation here'), run: () => router.push({ pathname: '/new', params: { workspaceId: agent.workspaceId! } }) }] : []),
    {
      label: t('Fork into new agent'),
      run: () =>
        void fork(agent).then((key) => {
          if (key && agent.workspaceId) router.push({ pathname: '/new', params: { workspaceId: agent.workspaceId, draft: key } })
        }),
    },
    {
      label: t('Rename'),
      run: () => Alert.prompt(t('Rename'), undefined, (name) => name.trim() && void s?.renameAgent(agent.id, name.trim()), 'plain-text', conversationTitle(agent)),
    },
    { label: agent.pinned ? t('Unpin') : t('Pin'), run: () => s?.pinAgent(agent.id, !agent.pinned) },
    ...(subCount ? [{ label: tf('Sub-agents · {}', subCount), run: () => {} }] : []),
    ...(isRunning(agent) ? [{ label: t('Stop'), run: () => s?.stopAgent(agent.id) }] : []),
    {
      label: t('Archive agent'),
      destructive: true,
      run: () =>
        void s?.archiveAgent(agent.id).then((ok) => {
          if (ok) router.back()
        }),
    },
  ]
  choose(conversationTitle(agent), actions)
}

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
  const agents = useApp((s) => s.agents)
  const timeline = useApp((s) => s.timelines[agentId])
  const subCount = useChat((s) => s.subagents[agentId]?.length ?? 0)
  const items = timeline?.items ?? NO_ITEMS
  const running = agent ? isRunning(agent) : false
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const display = useToolDisplay()

  // On screen: its timeline loaded and kept live, its attention cleared, its sub-agents and background work known.
  useFocusEffect(
    useCallback(() => {
      useActive.setState({ onScreen: agentId })
      session()?.openAgent(agentId)
      loadAgentWork(agentId)
      return () => {
        if (useActive.getState().onScreen === agentId) useActive.setState({ onScreen: null })
      }
    }, [agentId]),
  )

  const rows = useMemo(() => {
    const folded = foldAs(items, running, open, display)
    if (running) folded.push({ kind: 'live' })
    return folded.reverse()
  }, [items, running, open, display])

  if (!agent) {
    return (
      <View className="flex-1 items-center justify-center bg-background">
        <ActivityIndicator />
      </View>
    )
  }
  const others = agent.workspaceId ? agentsOfWorkspace(agents, agent.workspaceId).filter((a) => a.id !== agent.id) : []
  const attach = (text: string) => setDraft(agent.id, `> ${text.trim().split('\n').join('\n> ')}\n\n${useChat.getState().drafts[agent.id] ?? ''}`)

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen
        options={{
          headerTitle: () => (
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
          ),
          headerRight: () => (
            <View className="flex-row items-center gap-1">
              {!!agent.workspaceId && (
                <Pressable hitSlop={6} onPress={() => router.push({ pathname: '/changes/[workspaceId]', params: { workspaceId: agent.workspaceId! } })} className="size-9 items-center justify-center">
                  <Icon sf="plusminus" md="difference" size={18} />
                </Pressable>
              )}
              <Pressable hitSlop={6} onPress={() => menu(agent, others, subCount)} className="size-9 items-center justify-center">
                <Icon sf="ellipsis" md="more-horiz" size={18} />
              </Pressable>
            </View>
          ),
        }}
      />
      {timeline?.loading && items.length === 0 ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator />
        </View>
      ) : (
        <FlatList
          inverted
          data={rows}
          keyExtractor={rowKey}
          keyboardDismissMode="interactive"
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="px-4 pt-3 pb-4"
          onEndReached={() => void session()?.loadOlder(agentId)}
          onEndReachedThreshold={0.6}
          ListFooterComponent={timeline?.loadingOlder ? <ActivityIndicator className="py-4" /> : undefined}
          renderItem={({ item }) => <RowView row={item} items={items} agent={agent} onToggle={(id) => setOpen((o) => ({ ...o, [id]: !o[id] }))} onAttach={attach} />}
        />
      )}
      <KeyboardStickyView offset={{ opened: insets.bottom }}>
        <Tracks agent={agent} />
        {agent.pending[0] && <PermissionCard key={agent.pending[0].id} agentId={agent.id} permission={agent.pending[0]} />}
        <Composer agent={agent} bottom={insets.bottom + 6} />
      </KeyboardStickyView>
    </View>
  )
}
