import { router } from 'expo-router'
import { memo, useEffect, useMemo } from 'react'
import { Platform, Pressable, Text, View } from 'react-native'
import { type Subagent } from '@aries/core/conversation'
import { cleanModelId } from '@aries/core/mentions'
import { type Agent, isRunning } from '@aries/core/model'
import {
  childNameContext,
  formatChildName,
  nativeSubagentSubtitle,
  selectCollabHeaderChildren,
  summarizeUnifiedChildren,
} from '@aries/core/subagents'
import { Glass } from '@/components/Glass'
import { Icon } from '@/components/Icon'
import { WorkingMark } from '@/components/WorkingMark'
import { useChat } from '@/features/chat/store'
import { useSettings } from '@/features/settings/store'
import { session, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { useElapsed, workerActivitySummary } from './activity'
import { ProviderStack } from './ProviderStack'
import { cachedSupervisedWorkers, resumeCollaboration, summarizeSquadFromWorkers } from './store'

const MAX_LIVE_WATCH = 4
const NO_SUBS: Subagent[] = []

function LivePrimaryText({ worker, lead }: { worker: Agent; lead: string }) {
  useZh()
  const items = useApp((s) => s.timelines[worker.id]?.items)
  const activity = workerActivitySummary(worker, items)
  return (
    <Text className="shrink text-[13px] font-medium text-foreground" numberOfLines={1}>
      {`${lead} · ${activity}`}
    </Text>
  )
}

function FeaturedElapsed({ worker }: { worker: Agent }) {
  const elapsed = useElapsed(isRunning(worker), worker.lastUserMessageAt || worker.createdAt, worker.id)
  if (!elapsed) return null
  return (
    <Text className="text-[11.5px] text-muted-foreground" style={{ fontVariant: ['tabular-nums'] }}>
      {elapsed}
    </Text>
  )
}

export const CollabHeaderBar = memo(function CollabHeaderBar({
  agent,
  topOffset = 0,
  horizontalInset = 16,
  onHeight,
}: {
  agent: Agent
  topOffset?: number
  horizontalInset?: number
  onHeight?: (height: number) => void
}) {
  useZh()
  const workers = useApp((s) => cachedSupervisedWorkers(s.agents, agent.id))
  const subs = useChat((s) => s.subagents[agent.id] ?? NO_SUBS)
  const boardId = agent.lineage?.rootAgentId || agent.id
  const boardCount = useApp((s) => s.boards[boardId]?.items.length ?? 0)
  const providers = useApp((s) => s.providers)
  const showCompleted = useSettings((s) => s.showCompletedSubtasks)
  const sortOrder = useSettings((s) => s.subtaskSortOrder)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)

  const squad = useMemo(() => summarizeSquadFromWorkers(agent, workers), [agent, workers])
  const unified = useMemo(
    () => summarizeUnifiedChildren(agent.id, agent, workers, subs, sortOrder),
    [agent, workers, subs, sortOrder],
  )
  const header = useMemo(() => selectCollabHeaderChildren(unified, showCompleted), [unified, showCompleted])

  const visible = header.children.length > 0 || boardCount > 0 || squad.paused || squad.queuedCount > 0

  useEffect(() => {
    if (!visible) onHeight?.(0)
  }, [visible, onHeight])

  const runningIdsKey = squad.workers
    .filter(isRunning)
    .slice(0, MAX_LIVE_WATCH)
    .map((w) => w.id)
    .join(',')

  useEffect(() => {
    if (!runningIdsKey) return
    const s = session()
    if (!s) return
    const releases = runningIdsKey.split(',').map((id) => s.peekTimeline(id))
    return () => {
      for (const release of releases) release()
    }
  }, [runningIdsKey])

  const featured = header.featured
  const featuredWorker = featured?.kind === 'worker' ? featured.worker : undefined
  const featuredSub = featured?.kind === 'native' ? featured.subagent : undefined

  if (!visible) return null

  const featuredProviderLabel = featured
    ? (providers.find((p) => p.id === featured.provider)?.label ?? featured.provider)
    : ''
  const featuredModelRaw = featuredWorker?.model ?? featuredSub?.model
  const featuredTitle = featured
    ? formatChildName(
        childNameContext(featured, {
          providerLabel: featuredProviderLabel,
          modelLabel: featuredModelRaw ? cleanModelId(featuredModelRaw) : undefined,
        }),
        nameFormat,
        t,
      )
    : ''

  let primaryText: string
  let liveLead: string | null = null
  let secondaryText = ''
  let tone: 'default' | 'warning' | 'destructive' = 'default'

  if (squad.paused) {
    tone = 'destructive'
    primaryText = squad.breakerTripped
      ? t('Worker circuit breaker paused automatic wakeups after repeated failures')
      : t('Worker collaboration paused after stop')
  } else if (unified.waitingCount > 0) {
    tone = 'warning'
    primaryText = featuredTitle || t('Waiting approval')
    secondaryText = unified.waitingCount === 1 ? t('Waiting approval') : tf('{} needs you', unified.waitingCount)
  } else if (unified.runningCount > 0) {
    if (featuredWorker) {
      liveLead =
        unified.runningCount === 1 ? featuredProviderLabel || featuredTitle : tf('{} running', unified.runningCount)
      primaryText = liveLead
    } else if (featuredSub) {
      const detail = nativeSubagentSubtitle(featuredSub)
      primaryText =
        unified.runningCount === 1
          ? detail
            ? `${featuredTitle} · ${detail}`
            : featuredTitle
          : tf('{} running', unified.runningCount)
      if (unified.runningCount > 1 && featuredTitle) secondaryText = featuredTitle
    } else {
      primaryText = tf('{} running', unified.runningCount)
    }
  } else if (header.hasFailed) {
    tone = 'destructive'
    primaryText = featuredTitle || t('Failed')
    secondaryText = t('Failed')
  } else if (header.children.length > 0) {
    primaryText = tf('Sub-agents · {}', header.children.length)
    const parts: string[] = []
    if (squad.additions > 0 || squad.deletions > 0) parts.push(`+${squad.additions} −${squad.deletions}`)
    if (boardCount > 0) parts.push(`${t('Shared notes')} · ${boardCount}`)
    if (squad.queuedCount > 0) parts.push(tf('{} queued', squad.queuedCount))
    secondaryText = parts.join(' · ')
  } else if (boardCount > 0) {
    primaryText = tf('{} · {}', t('Shared notes'), boardCount)
  } else {
    primaryText = tf('{} queued', squad.queuedCount)
  }

  const openOverview = () => router.push({ pathname: '/collab', params: { agentId: agent.id } })

  const content = (
    <Glass
      interactive
      style={{
        borderRadius: 20,
        overflow: 'hidden',
      }}
    >
      <Pressable
        onPress={openOverview}
        accessibilityRole="button"
        accessibilityLabel={t('Collaboration overview')}
        className={`min-h-[38px] flex-row items-center gap-2 px-3 py-1.5 active:opacity-75 ${
          tone === 'destructive' ? 'bg-destructive/10' : tone === 'warning' ? 'bg-warning/10' : ''
        }`}
      >
        {squad.paused ? (
          <Icon sf="exclamationmark.triangle.fill" md="warning" size={14} color="destructive" />
        ) : header.participantProviders.length > 0 ? (
          <ProviderStack providerIds={header.participantProviders} size={15} ringClass="border-card" />
        ) : (
          <Icon sf="doc.text" md="description" size={14} color="primary" />
        )}

        <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
          {liveLead !== null && featuredWorker ? (
            <LivePrimaryText worker={featuredWorker} lead={liveLead} />
          ) : (
            <Text
              className={`shrink text-[13px] font-medium ${
                tone === 'destructive' ? 'text-destructive' : tone === 'warning' ? 'text-warning' : 'text-foreground'
              }`}
              numberOfLines={1}
            >
              {primaryText}
            </Text>
          )}
          {!!secondaryText && (
            <Text
              className={`shrink-0 text-xs ${
                tone === 'warning'
                  ? 'font-semibold text-warning'
                  : tone === 'destructive'
                    ? 'font-medium text-destructive'
                    : 'text-muted-foreground'
              }`}
              numberOfLines={1}
              style={{ fontVariant: ['tabular-nums'] }}
            >
              · {secondaryText}
            </Text>
          )}
        </View>

        {squad.paused ? (
          <Pressable
            onPress={(e) => {
              e.stopPropagation()
              void resumeCollaboration(agent.id)
            }}
            hitSlop={6}
            className="flex-row items-center gap-1 rounded-full bg-primary px-2.5 py-1 active:opacity-75"
          >
            <Icon sf="play.fill" md="play-arrow" size={10} color="primary-foreground" />
            <Text className="text-[11px] font-semibold text-primary-foreground">{t('Resume')}</Text>
          </Pressable>
        ) : unified.waitingCount > 0 ? (
          <View className="rounded-full bg-warning px-1.5 py-0.5">
            <Text className="text-[10.5px] font-bold text-primary-foreground" style={{ fontVariant: ['tabular-nums'] }}>
              {unified.waitingCount}
            </Text>
          </View>
        ) : unified.runningCount > 0 ? (
          <View className="flex-row items-center gap-1.5">
            {!!featuredWorker && <FeaturedElapsed worker={featuredWorker} />}
            <WorkingMark size={12} />
          </View>
        ) : null}

        <Icon sf="chevron.down" md="expand-more" size={12} color="faint" />
      </Pressable>
    </Glass>
  )

  if (Platform.OS === 'ios') {
    return (
      <View
        pointerEvents="box-none"
        onLayout={(e) => onHeight?.(e.nativeEvent.layout.height + 8)}
        style={{
          position: 'absolute',
          top: topOffset,
          left: horizontalInset,
          right: horizontalInset,
          zIndex: 10,
        }}
      >
        {content}
      </View>
    )
  }

  return (
    <View
      onLayout={(e) => onHeight?.(e.nativeEvent.layout.height)}
      style={{ paddingHorizontal: horizontalInset }}
      className="bg-background pt-1.5 pb-1"
    >
      {content}
    </View>
  )
})
