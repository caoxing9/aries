import { Stack, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo } from 'react'
import { FlatList, Pressable, Text, View } from 'react-native'
import { type Subagent } from '@aries/core/conversation'
import { clearLiveTurnStart, foldAs, rowKey } from '@aries/core/fold'
import { cleanModelId } from '@aries/core/mentions'
import { type Agent } from '@aries/core/model'
import { childNameContext, formatChildName, indexUnifiedChildren, nativeAsChild } from '@aries/core/subagents'
import type { Item } from '@aries/core/timeline'
import { RowView } from '@/features/chat/Rows'
import { loadSubTimeline, stopBackground, useChat, watchSubTimeline } from '@/features/chat/store'
import { cachedSupervisedWorkers } from '@/features/orchestration/store'
import { useSettings, useTurnDuration } from '@/features/settings/store'
import { useActive, useApp, useAppActive } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { WorkingMark } from '@/components/WorkingMark'

const NO_ITEMS: Item[] = []
const NO_SUBS: Subagent[] = []
const NO_WORKERS: Agent[] = []
const NOOP = () => {}

export default function SubagentPage() {
  useZh()
  const { parentId, id } = useLocalSearchParams<{ parentId: string; id: string }>()
  const activeSession = useActive((a) => a.session)
  const appActive = useAppActive()
  const parent = useApp((s) => s.agents[parentId])
  const providers = useApp((s) => s.providers)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const siblingWorkers = useApp((s) => (parentId ? cachedSupervisedWorkers(s.agents, parentId) : NO_WORKERS))
  const siblingSubs = useChat((s) => (parentId ? (s.subagents[parentId] ?? NO_SUBS) : NO_SUBS))
  const sub = siblingSubs.find((x) => x.id === id)
  const seq = useMemo(
    () => (parentId ? indexUnifiedChildren(siblingWorkers, siblingSubs).get(`native:${id}`) : undefined),
    [parentId, siblingWorkers, siblingSubs, id],
  )
  const timeline = useChat((s) => s.subTimelines[id])
  const running = sub?.status === 'running'
  useEffect(() => {
    if (!parentId || !id) return
    const unwatch = watchSubTimeline(id)
    void loadSubTimeline(parentId, id)
    return unwatch
  }, [parentId, id, activeSession])
  useEffect(() => {
    if (!running || !appActive || !parentId || !id) return
    const timer = setInterval(() => void loadSubTimeline(parentId, id, true), 2000)
    return () => clearInterval(timer)
  }, [parentId, id, running, appActive])
  const clockScope = parent && id ? `${parent.id}:${id}` : (id ?? '')
  useEffect(() => {
    if (!running && clockScope) clearLiveTurnStart(clockScope)
  }, [running, clockScope])
  const turnDuration = useTurnDuration()
  const items = timeline?.items ?? NO_ITEMS
  const rows = useMemo(() => {
    const folded = foldAs(items, running, {}, 'stream', { turnDuration })
    if (running) folded.push({ kind: 'live' })
    return folded.reverse()
  }, [items, running, turnDuration])
  const subAgent = useMemo(
    () => (parent ? { ...parent, status: running ? 'running' : 'idle', pending: [] } : undefined),
    [parent, running],
  )
  const renderItem = useCallback(
    ({ item }: { item: (typeof rows)[number] }) =>
      subAgent ? (
        <RowView
          row={item}
          items={items}
          agent={subAgent}
          onToggle={NOOP}
          onAttach={NOOP}
          subId={id}
          turnDuration={turnDuration}
        />
      ) : null,
    [items, subAgent, id, turnDuration],
  )
  if (!subAgent) return null
  return (
    <View className="flex-1 bg-background">
      <Stack.Screen
        options={{
          title: sub
            ? formatChildName(
                childNameContext(nativeAsChild(parentId, sub, parent?.provider ?? '', seq), {
                  providerLabel: providers.find((p) => p.id === parent?.provider)?.label ?? parent?.provider,
                  modelLabel: sub.model ? cleanModelId(sub.model) : undefined,
                }),
                nameFormat,
                t,
              )
            : t('Sub-agent'),
          headerRight:
            running && sub?.stopToken
              ? () => (
                  <Pressable
                    hitSlop={8}
                    onPress={() => stopBackground(parentId, id, sub.stopToken!)}
                    className="px-2 py-1 active:opacity-60"
                  >
                    <Text className="text-sm font-medium text-destructive">{t('Stop')}</Text>
                  </Pressable>
                )
              : undefined,
        }}
      />
      {timeline?.loading && !items.length ? (
        <View className="flex-1 items-center justify-center">
          <WorkingMark size={24} />
        </View>
      ) : (
        <FlatList
          inverted
          data={rows}
          keyExtractor={rowKey}
          contentContainerClassName="px-4 pt-3 pb-8"
          renderItem={renderItem}
        />
      )}
    </View>
  )
}
