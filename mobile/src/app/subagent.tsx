import { router, Stack, useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { Alert, FlatList, Pressable, Text, View } from 'react-native'
import { type Subagent } from '@aries/core/conversation'
import { clearLiveTurnStart, foldAs } from '@aries/core/fold'
import { cleanModelId } from '@aries/core/mentions'
import { type Agent } from '@aries/core/model'
import { childNameContext, formatChildName, indexUnifiedChildren, nativeAsChild } from '@aries/core/subagents'
import type { Item } from '@aries/core/timeline'
import { RowView } from '@/features/chat/Rows'
import { rowEntryKey, stabilizeTimelineRows, type TimelineRowEntry } from '@/features/chat/timelineRows'
import {
  deleteSubagent,
  loadSubTimeline,
  stopBackground,
  subTimelineKey,
  useChat,
  watchSubTimeline,
} from '@/features/chat/store'
import { cachedSupervisedWorkers } from '@/features/orchestration/store'
import { useSettings, useTurnDuration } from '@/features/settings/store'
import { useActive, useApp, useAppActive } from '@/lib/app'
import { useScreenFocused } from '@/lib/focus'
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
  const focused = useScreenFocused()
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
  const tlKey = parentId && id ? subTimelineKey(parentId, id) : ''
  const timeline = useChat((s) => (tlKey ? s.subTimelines[tlKey] : undefined))
  const running = sub?.status === 'running'
  useEffect(() => {
    if (!parentId || !id) return
    const unwatch = watchSubTimeline(parentId, id)
    void loadSubTimeline(parentId, id)
    return unwatch
  }, [parentId, id, activeSession])
  useEffect(() => {
    if (!running || !appActive || !focused || !parentId || !id) return
    let inFlight = false
    const poll = () => {
      if (inFlight) return
      inFlight = true
      void loadSubTimeline(parentId, id, true).finally(() => {
        inFlight = false
      })
    }
    const timer = setInterval(poll, 2000)
    return () => clearInterval(timer)
  }, [parentId, id, running, appActive, focused])
  const clockScope = parent && id ? subTimelineKey(parent.id, id) : (id ?? '')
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
  const stableRef = useRef<{ tlKey: string; byKey: Map<string, TimelineRowEntry>; items: readonly Item[] }>({
    tlKey: '',
    byKey: new Map(),
    items: NO_ITEMS,
  })
  const entries = useMemo(() => {
    const prev = stableRef.current
    const prevByKey = prev.tlKey === tlKey ? prev.byKey : new Map<string, TimelineRowEntry>()
    const prevItems = prev.tlKey === tlKey ? prev.items : NO_ITEMS
    const next = stabilizeTimelineRows(prevByKey, prevItems, rows, items, running)
    stableRef.current = { tlKey, byKey: next.byKey, items }
    return next.entries
  }, [tlKey, rows, items, running])
  const subAgent = useMemo(
    () => (parent ? { ...parent, status: running ? 'running' : 'idle', pending: [] } : undefined),
    [parent, running],
  )
  const ctxRef = useRef({ items, subAgent, running, id, turnDuration })
  ctxRef.current = { items, subAgent, running, id, turnDuration }
  const renderItem = useCallback(({ item }: { item: TimelineRowEntry }) => {
    const ctx = ctxRef.current
    return ctx.subAgent ? (
      <RowView
        row={item.row}
        items={ctx.items}
        agent={ctx.subAgent}
        streaming={ctx.running}
        onToggle={NOOP}
        onAttach={NOOP}
        subId={ctx.id}
        turnDuration={ctx.turnDuration}
      />
    ) : null
  }, [])
  if (!subAgent) return null
  const extraData = `${subAgent.id}:${subAgent.provider}:${id}:${turnDuration}`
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
              : !running && sub
                ? () => (
                    <Pressable
                      hitSlop={8}
                      onPress={() => {
                        Alert.alert(t('Remove sub-agent'), sub.title, [
                          { text: t('Cancel'), style: 'cancel' },
                          {
                            text: t('Remove'),
                            style: 'destructive',
                            onPress: () => {
                              void deleteSubagent(parentId, id).then((ok) => {
                                if (ok && router.canGoBack()) router.back()
                              })
                            },
                          },
                        ])
                      }}
                      className="px-2 py-1 active:opacity-60"
                    >
                      <Text className="text-sm font-medium text-destructive">{t('Remove')}</Text>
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
          data={entries}
          extraData={extraData}
          keyExtractor={rowEntryKey}
          contentContainerClassName="px-4 pt-3 pb-8"
          renderItem={renderItem}
        />
      )}
    </View>
  )
}
