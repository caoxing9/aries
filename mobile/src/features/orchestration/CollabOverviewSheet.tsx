import { router } from 'expo-router'
import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, Pressable, ScrollView, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { type Subagent } from '@aries/core/conversation'
import { cleanModelId, formatModelDisplay } from '@aries/core/mentions'
import { type Agent, type BoardItem, isRunning, providerFamily } from '@aries/core/model'
import {
  childDistinctBadge,
  childKey,
  childNameContext,
  formatChildName,
  isChildRunning,
  isChildWaiting,
  nativeAsChild,
  nativeOrigin,
  nativeSubagentSubtitle,
  summarizeUnifiedChildren,
  workerAsChild,
} from '@aries/core/subagents'
import { Icon } from '@/components/Icon'
import { ProviderMark } from '@/components/ProviderMark'
import { rowLongPress, SwipeRow } from '@/components/SwipeRow'
import { WorkingMark } from '@/components/WorkingMark'
import { stopBackground, useChat } from '@/features/chat/store'
import { useSettings } from '@/features/settings/store'
import { session, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { useElapsed, workerActivitySummary } from './activity'
import { BoardNoteReader } from './BoardPreviewModal'
import {
  cachedSupervisedWorkers,
  clearBoard,
  deleteBoardItem,
  dismissProblem,
  formatOrchStats,
  resumeCollaboration,
  summarizeSquadFromWorkers,
} from './store'

const NO_SUBS: Subagent[] = []

export function CollabOverviewSheet({ agentId }: { agentId: string }) {
  useZh()
  const insets = useSafeAreaInsets()
  const agent = useApp((s) => s.agents[agentId])
  const workers = useApp((s) => cachedSupervisedWorkers(s.agents, agentId))
  const boardId = agent ? agent.lineage?.rootAgentId || agent.id : agentId
  const board = useApp((s) => s.boards[boardId])
  const subs = useChat((s) => s.subagents[agentId] ?? NO_SUBS)
  const sortOrder = useSettings((s) => s.subtaskSortOrder)
  const [readingItemId, setReadingItemId] = useState<string | null>(null)

  const squad = useMemo(() => (agent ? summarizeSquadFromWorkers(agent, workers) : null), [agent, workers])
  const unified = useMemo(
    () => (agent && squad ? summarizeUnifiedChildren(agent.id, agent, squad.workers, subs, sortOrder) : null),
    [agent, squad, subs, sortOrder],
  )
  const boardItems = useMemo(() => [...(board?.items ?? [])].reverse(), [board])
  const readingItem = useMemo(
    () => (readingItemId ? boardItems.find((it) => it.id === readingItemId) : undefined),
    [boardItems, readingItemId],
  )

  const openWorker = useCallback(
    (workerId: string) => router.replace({ pathname: '/worker', params: { parentId: agentId, workerId } }),
    [agentId],
  )
  const openSubagent = useCallback(
    (id: string) => router.replace({ pathname: '/subagent', params: { parentId: agentId, id } }),
    [agentId],
  )
  const openNote = useCallback((itemId: string) => setReadingItemId(itemId), [])

  const workerIdsKey = squad
    ? squad.workers
        .slice(0, 6)
        .map((w) => w.id)
        .join(',')
    : ''
  useEffect(() => {
    if (!workerIdsKey) return
    const s = session()
    if (!s) return
    const releases = workerIdsKey.split(',').map((id) => s.peekTimeline(id))
    return () => {
      for (const release of releases) release()
    }
  }, [workerIdsKey])

  if (!agent || !squad || !unified) {
    return (
      <View className="flex-1 items-center justify-center bg-grouped px-6">
        <Text className="text-sm text-muted-foreground">{t('No active sub-agents or shared notes')}</Text>
      </View>
    )
  }

  if (readingItem) {
    return (
      <BoardNoteReader
        boardId={boardId}
        item={readingItem}
        onBack={() => setReadingItemId(null)}
        onDeleted={() => setReadingItemId(null)}
      />
    )
  }

  const statsLabel = formatOrchStats(agent.orchStats)
  const activeChildren = unified.all.filter((c) => isChildRunning(c) || isChildWaiting(c))
  const settledChildren = unified.all.filter((c) => !isChildRunning(c) && !isChildWaiting(c))
  const empty = unified.totalCount === 0 && boardItems.length === 0 && !squad.paused && squad.queuedCount === 0

  return (
    <ScrollView
      className="flex-1 bg-grouped"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 28) }}
      contentContainerClassName="gap-5 px-4 pt-5"
    >
      <View className="flex-row items-center justify-between gap-3">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-lg font-bold text-foreground" numberOfLines={1}>
            {t('Collaboration overview')}
          </Text>
          {(!!statsLabel || unified.totalCount > 0 || squad.queuedCount > 0) && (
            <Text className="text-xs text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
              {[
                statsLabel || (unified.totalCount > 0 ? tf('Sub-agents · {}', unified.totalCount) : ''),
                unified.runningCount > 0 && !statsLabel ? tf('{} running', unified.runningCount) : '',
                squad.queuedCount > 0 ? tf('{} queued', squad.queuedCount) : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          )}
        </View>
        <Pressable
          onPress={() => {
            if (router.canGoBack()) router.back()
          }}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('Close')}
          className="size-8 items-center justify-center rounded-full bg-secondary active:opacity-70"
        >
          <Icon sf="xmark" md="close" size={14} color="foreground" />
        </Pressable>
      </View>

      {squad.paused && (
        <View className="gap-2.5 rounded-2xl border border-destructive/30 bg-card p-3.5">
          <View className="flex-row items-start gap-2.5">
            <Icon sf="exclamationmark.triangle.fill" md="warning" size={16} color="destructive" />
            <Text className="min-w-0 flex-1 text-xs leading-[18px] text-foreground">
              {squad.breakerTripped
                ? t('Worker circuit breaker paused automatic wakeups after repeated failures')
                : t('Worker orchestration paused — click Resume to deliver queued results')}
            </Text>
            <Pressable
              onPress={() => {
                if (squad.queuedCount > 0) {
                  Alert.alert(
                    t('Discard queued results?'),
                    tf(
                      squad.queuedCount === 1
                        ? 'Discard {} queued worker result and clear this notice?'
                        : 'Discard {} queued worker results and clear this notice?',
                      squad.queuedCount,
                    ),
                    [
                      { text: t('Cancel'), style: 'cancel' },
                      { text: t('Discard'), style: 'destructive', onPress: () => void dismissProblem(agent.id) },
                    ],
                  )
                } else {
                  void dismissProblem(agent.id)
                }
              }}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={squad.queuedCount > 0 ? t('Dismiss and discard queued results') : t('Dismiss')}
              className="size-7 items-center justify-center rounded-full active:bg-secondary"
            >
              <Icon sf="xmark" md="close" size={13} color="muted-foreground" />
            </Pressable>
          </View>
          <Pressable
            onPress={() => void resumeCollaboration(agent.id)}
            className="h-10 flex-row items-center justify-center gap-1.5 rounded-full bg-primary active:opacity-75"
          >
            <Icon sf="play.fill" md="play-arrow" size={12} color="primary-foreground" />
            <Text className="text-[13px] font-semibold text-primary-foreground">{t('Resume')}</Text>
          </Pressable>
        </View>
      )}

      {empty && (
        <View className="items-center justify-center gap-2 py-12">
          <Icon sf="checkmark.circle" md="check-circle-outline" size={32} color="muted-foreground" />
          <Text className="text-sm text-muted-foreground">{t('No active sub-agents or shared notes')}</Text>
        </View>
      )}

      {activeChildren.length > 0 && (
        <View className="gap-2">
          <View className="flex-row items-center gap-2 px-1">
            <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t('In progress')} · {activeChildren.length}
            </Text>
          </View>
          <View className="overflow-hidden rounded-2xl bg-card">
            {activeChildren.map((child, idx) =>
              child.kind === 'worker' ? (
                <WorkerOverviewRow
                  key={childKey(child)}
                  parentId={agent.id}
                  worker={child.worker}
                  seq={child.seq}
                  parentProvider={agent.provider}
                  bordered={idx > 0}
                  onOpen={openWorker}
                />
              ) : (
                <NativeSubagentOverviewRow
                  key={childKey(child)}
                  sub={child.subagent}
                  seq={child.seq}
                  parent={agent}
                  bordered={idx > 0}
                  onOpen={openSubagent}
                />
              ),
            )}
          </View>
        </View>
      )}

      {settledChildren.length > 0 && (
        <View className="gap-2">
          <View className="flex-row items-center gap-2 px-1">
            <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {activeChildren.length > 0
                ? `${t('Completed')} · ${settledChildren.length}`
                : tf('Sub-agents · {}', settledChildren.length)}
            </Text>
          </View>
          <View className="overflow-hidden rounded-2xl bg-card">
            {settledChildren.map((child, idx) =>
              child.kind === 'worker' ? (
                <WorkerOverviewRow
                  key={childKey(child)}
                  parentId={agent.id}
                  worker={child.worker}
                  seq={child.seq}
                  parentProvider={agent.provider}
                  bordered={idx > 0}
                  onOpen={openWorker}
                />
              ) : (
                <NativeSubagentOverviewRow
                  key={childKey(child)}
                  sub={child.subagent}
                  seq={child.seq}
                  parent={agent}
                  bordered={idx > 0}
                  onOpen={openSubagent}
                />
              ),
            )}
          </View>
        </View>
      )}

      {boardItems.length > 0 && (
        <View className="gap-2">
          <View className="flex-row items-center justify-between px-1">
            <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t('Shared notes')} ({boardItems.length})
            </Text>
            <Pressable
              hitSlop={6}
              onPress={() => {
                Alert.alert(t('Clear'), t('Remove all shared notes for this conversation?'), [
                  { text: t('Cancel'), style: 'cancel' },
                  { text: t('Confirm clear'), style: 'destructive', onPress: () => void clearBoard(boardId) },
                ])
              }}
            >
              <Text className="text-xs font-medium text-destructive">{t('Clear')}</Text>
            </Pressable>
          </View>
          <View className="overflow-hidden rounded-2xl bg-card">
            {boardItems.map((item, idx) => (
              <BoardNoteRow key={item.id} boardId={boardId} item={item} bordered={idx > 0} onOpen={openNote} />
            ))}
          </View>
        </View>
      )}
    </ScrollView>
  )
}

const NativeSubagentOverviewRow = memo(function NativeSubagentOverviewRow({
  sub,
  seq,
  parent,
  bordered,
  onOpen,
}: {
  sub: Subagent
  seq?: number
  parent: Agent
  bordered: boolean
  onOpen: (id: string) => void
}) {
  const providers = useApp((s) => s.providers)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const modelLabel = formatModelDisplay(parent.provider, parent.model, providers)
  const running = sub.status === 'running'
  const failed = sub.status === 'failed'
  const canceled = sub.status === 'canceled'
  const detail = nativeSubagentSubtitle(sub)
  const origin = nativeOrigin(sub)
  const child = nativeAsChild(parent.id, sub, parent.provider, seq)
  const providerLabel = providers.find((p) => p.id === parent.provider)?.label ?? parent.provider
  const displayName = formatChildName(
    childNameContext(child, {
      providerLabel,
      modelLabel: sub.model ? cleanModelId(sub.model) : undefined,
    }),
    nameFormat,
    t,
  )
  const badge = childDistinctBadge(child, parent.provider, nameFormat)
  const metaParts = [modelLabel, canceled ? t('Stopped') : t('Read-only')].filter(Boolean)

  return (
    <Pressable
      onPress={() => onOpen(sub.id)}
      className={`flex-row items-center gap-3 px-3.5 py-3 active:bg-accent ${bordered ? 'border-t border-border' : ''}`}
    >
      <Icon
        sf={origin.nativeKind === 'swarm' ? 'person.2' : 'cpu'}
        md={origin.nativeKind === 'swarm' ? 'groups' : 'smart-toy'}
        size={17}
        color="muted-foreground"
      />
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row items-center gap-1.5">
          <Text className="shrink text-[14px] font-medium text-foreground" numberOfLines={1}>
            {displayName}
          </Text>
          {badge && (
            <View className="rounded border border-border px-1.5 py-0.5">
              <Text className="text-[10px] text-muted-foreground">{t(badge)}</Text>
            </View>
          )}
        </View>
        {!!detail && (
          <Text
            className={`text-xs ${failed ? 'text-destructive' : running ? 'text-primary' : 'text-muted-foreground'}`}
            numberOfLines={1}
          >
            {detail}
          </Text>
        )}
        {metaParts.length > 0 && (
          <Text className="text-[11px] text-faint" numberOfLines={1}>
            {metaParts.join(' · ')}
          </Text>
        )}
      </View>

      {running && !!sub.stopToken && (
        <Pressable
          hitSlop={8}
          accessibilityLabel={t('Stop sub-agent')}
          onPress={(e) => {
            e.stopPropagation?.()
            stopBackground(parent.id, sub.id, sub.stopToken!)
          }}
          className="rounded-full border border-border px-2.5 py-1 active:bg-accent"
        >
          <Text className="text-[11px] font-medium text-destructive">{t('Stop')}</Text>
        </Pressable>
      )}
      {running ? (
        <WorkingMark size={14} />
      ) : failed ? (
        <Icon sf="exclamationmark.circle.fill" md="error" size={15} color="destructive" />
      ) : canceled ? (
        <Icon sf="minus.circle" md="cancel" size={15} color="muted-foreground" />
      ) : (
        <Icon sf="checkmark.circle" md="check-circle-outline" size={15} color="success" />
      )}
      <Icon sf="chevron.right" md="chevron-right" size={12} color="faint" />
    </Pressable>
  )
})

const WorkerOverviewRow = memo(function WorkerOverviewRow({
  parentId,
  worker,
  seq,
  parentProvider,
  bordered,
  onOpen,
}: {
  parentId: string
  worker: Agent
  seq?: number
  parentProvider?: string
  bordered: boolean
  onOpen: (workerId: string) => void
}) {
  const providers = useApp((s) => s.providers)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const items = useApp((s) => s.timelines[worker.id]?.items)
  const running = isRunning(worker)
  const elapsed = useElapsed(running, worker.lastUserMessageAt || worker.createdAt, worker.id)
  const fam = providerFamily(worker.provider, providers)
  const child = workerAsChild(parentId, worker, seq)
  const providerLabel = providers.find((p) => p.id === worker.provider)?.label ?? worker.provider
  const displayName = formatChildName(
    childNameContext(child, {
      providerLabel,
      modelLabel: worker.model ? cleanModelId(worker.model) : undefined,
    }),
    nameFormat,
    t,
  )
  const badge = childDistinctBadge(child, parentProvider, nameFormat)
  const activity = workerActivitySummary(worker, items)
  const diff = worker.lineage?.diffStat
  const artifacts = worker.lineage?.artifacts ?? []
  const modelLabel = formatModelDisplay(worker.provider, worker.model, providers)
  const metaParts = [
    modelLabel,
    diff && (diff.additions > 0 || diff.deletions > 0) ? `+${diff.additions} −${diff.deletions}` : '',
    worker.lineage?.isolation === 'isolated-dir' && artifacts.length > 0
      ? tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)
      : '',
  ].filter(Boolean)

  return (
    <Pressable
      onPress={() => onOpen(worker.id)}
      className={`flex-row items-center gap-3 px-3.5 py-3 active:bg-accent ${bordered ? 'border-t border-border' : ''}`}
    >
      <ProviderMark family={fam} provider={worker.provider} size={18} />
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row items-center gap-1.5">
          <Text className="shrink text-[14px] font-medium text-foreground" numberOfLines={1}>
            {displayName}
          </Text>
          {badge && (
            <View className="rounded border border-border px-1.5 py-0.5">
              <Text className="text-[10px] text-muted-foreground">{t(badge)}</Text>
            </View>
          )}
          <View className="flex-1" />
          {running && !!elapsed && (
            <Text className="text-[11px] text-faint" style={{ fontVariant: ['tabular-nums'] }}>
              {elapsed}
            </Text>
          )}
        </View>
        <Text
          className={`text-xs ${
            worker.pending.length > 0 ||
            worker.lineage?.outcome === 'interrupted' ||
            worker.attentionReason === 'interrupted'
              ? 'font-medium text-warning'
              : worker.status === 'error'
                ? 'text-destructive'
                : running
                  ? 'text-primary'
                  : 'text-muted-foreground'
          }`}
          numberOfLines={1}
        >
          {activity}
        </Text>
        {metaParts.length > 0 && (
          <Text className="text-[11px] text-faint" numberOfLines={1} style={{ fontVariant: ['tabular-nums'] }}>
            {metaParts.join(' · ')}
          </Text>
        )}
      </View>

      {worker.pending.length > 0 ? (
        <View className="rounded-full bg-warning/15 px-2 py-0.5">
          <Text className="text-[10.5px] font-semibold text-warning">{t('Waiting approval')}</Text>
        </View>
      ) : running ? (
        <WorkingMark size={14} />
      ) : worker.status === 'error' ? (
        <Icon sf="exclamationmark.circle.fill" md="error" size={15} color="destructive" />
      ) : worker.lineage?.outcome === 'interrupted' || worker.attentionReason === 'interrupted' ? (
        <View className="rounded-full bg-warning/15 px-2 py-0.5">
          <Text className="text-[10.5px] font-semibold text-warning">{t('Interrupted')}</Text>
        </View>
      ) : worker.lineage?.appliedAt ? (
        <View className="rounded-full bg-success/15 px-2 py-0.5">
          <Text className="text-[10.5px] font-semibold text-success">{t('Applied')}</Text>
        </View>
      ) : worker.lineage?.settledReason === 'merged' ? (
        <View className="rounded-full bg-secondary px-2 py-0.5">
          <Text className="text-[10.5px] font-semibold text-muted-foreground">{t('Merged')}</Text>
        </View>
      ) : worker.lineage?.outcome === 'canceled' ? (
        <Icon sf="minus.circle" md="cancel" size={15} color="muted-foreground" />
      ) : (
        <Icon sf="checkmark.circle" md="check-circle-outline" size={15} color="success" />
      )}
      <Icon sf="chevron.right" md="chevron-right" size={12} color="faint" />
    </Pressable>
  )
})

const BoardNoteRow = memo(function BoardNoteRow({
  boardId,
  item,
  bordered,
  onOpen,
}: {
  boardId: string
  item: BoardItem
  bordered: boolean
  onOpen: (itemId: string) => void
}) {
  const providers = useApp((s) => s.providers)
  const family = item.provider ? providerFamily(item.provider, providers) : ''

  const confirmDelete = () => {
    Alert.alert(t('Remove shared note'), item.title, [
      { text: t('Cancel'), style: 'cancel' },
      { text: t('Remove'), style: 'destructive', onPress: () => void deleteBoardItem(boardId, item.id) },
    ])
  }

  return (
    <SwipeRow
      trailing={[
        {
          label: t('Remove'),
          icon: { sf: 'trash.fill', md: 'delete' },
          tone: 'bg-destructive',
          run: confirmDelete,
        },
      ]}
    >
      <Pressable
        onPress={() => onOpen(item.id)}
        onLongPress={rowLongPress}
        className={`flex-row items-center gap-2.5 bg-card px-3.5 py-2.5 active:bg-accent ${
          bordered ? 'border-t border-border' : ''
        }`}
      >
        {family ? (
          <ProviderMark family={family} provider={item.provider} size={15} />
        ) : (
          <Icon sf="doc.text" md="description" size={15} color="primary" />
        )}
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-[13.5px] font-medium text-foreground" numberOfLines={1}>
            {item.title}
          </Text>
          {!!item.summary && (
            <Text className="text-xs text-muted-foreground" numberOfLines={1}>
              {item.summary}
            </Text>
          )}
        </View>
        <Icon sf="chevron.right" md="chevron-right" size={12} color="faint" />
      </Pressable>
    </SwipeRow>
  )
})
