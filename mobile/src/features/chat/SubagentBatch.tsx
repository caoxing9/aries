import { router } from 'expo-router'
import { memo, useEffect, useMemo, useState } from 'react'
import { Pressable, Text, View } from 'react-native'
import type { Row } from '@aries/core/fold'
import { type Provider, providerFamily } from '@aries/core/model'
import { formatChildName, templateIncludesRole } from '@aries/core/subagents'
import {
  type LiveSubagentsProjection,
  sortTurnSubagents,
  type TurnSubagent,
  turnSubagentToNameCtx,
  turnSubagentToOrigin,
} from '@aries/core/turnSubagents'
import { Icon } from '@/components/Icon'
import { ProviderMark } from '@/components/ProviderMark'
import { WorkingMark } from '@/components/WorkingMark'
import { useSettings } from '@/features/settings/store'
import { useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'

const FANOUT_PREVIEW = 4
const MAX_AVATARS = 3

function openTurnSubagent(agentId: string, entry: TurnSubagent): void {
  if (!entry.clickable || !entry.childId) return
  if (entry.kind === 'worker') {
    router.push({ pathname: '/worker', params: { parentId: agentId, workerId: entry.childId } })
    return
  }
  router.push({ pathname: '/subagent', params: { parentId: agentId, id: entry.childId } })
}

function formatEntryTitle(entry: TurnSubagent, providers: readonly Provider[], nameFormat: string): string {
  const ctx = turnSubagentToNameCtx(entry, providers, t('Sub-agent'))
  return formatChildName(ctx, nameFormat, t)
}

function EntryOriginMark({
  entry,
  providers,
  size = 14,
  badge = true,
}: {
  entry: TurnSubagent
  providers: readonly Provider[]
  size?: number
  badge?: boolean
}) {
  const origin = turnSubagentToOrigin(entry)
  if (origin.nativeKind === 'swarm') {
    return <Icon sf="person.2" md="groups" size={size} color="muted-foreground" />
  }
  if (origin.nativeKind) {
    return <Icon sf="cpu" md="smart-toy" size={size} color="muted-foreground" />
  }
  if (entry.provider) {
    return (
      <ProviderMark
        family={providerFamily(entry.provider, providers)}
        provider={entry.provider}
        size={size}
        badge={badge}
      />
    )
  }
  return <Icon sf="person.2.fill" md="groups" size={size} color="primary" />
}

function EntryStatusIcon({ status, muted = false }: { status: TurnSubagent['status']; muted?: boolean }) {
  if (status === 'failed') {
    return <Icon sf="exclamationmark.circle.fill" md="error" size={14} color="destructive" />
  }
  if (status === 'interrupted') {
    return <Icon sf="exclamationmark.triangle.fill" md="warning" size={14} color="warning" />
  }
  if (status === 'canceled') {
    return <Icon sf="minus.circle" md="cancel" size={14} color="muted-foreground" />
  }
  if (status === 'waiting') {
    return <Icon sf="exclamationmark.circle.fill" md="error" size={14} color="warning" />
  }
  if (status === 'running') {
    return <WorkingMark size={13} />
  }
  return <Icon sf="checkmark.circle" md="check-circle-outline" size={14} color={muted ? 'faint' : 'success'} />
}

function EntryAvatarStack({
  entries,
  providers,
}: {
  entries: readonly TurnSubagent[]
  providers: readonly Provider[]
}) {
  const shown = entries.slice(0, MAX_AVATARS)
  if (shown.length === 0) {
    return <Icon sf="person.2.fill" md="groups" size={14} color="primary" />
  }
  if (shown.length === 1) {
    return <EntryOriginMark entry={shown[0]} providers={providers} size={14} badge={false} />
  }
  return (
    <View className="flex-row items-center">
      {shown.map((entry, idx) => (
        <View
          key={entry.key}
          className="size-5 items-center justify-center rounded-full border border-border bg-card"
          style={{ marginLeft: idx > 0 ? -6 : 0, zIndex: shown.length - idx }}
        >
          <EntryOriginMark entry={entry} providers={providers} size={11} badge={false} />
        </View>
      ))}
    </View>
  )
}

function SettledEntryRow({
  agentId,
  entry,
  providers,
  nameFormat,
  bordered,
}: {
  agentId: string
  entry: TurnSubagent
  providers: readonly Provider[]
  nameFormat: string
  bordered: boolean
}) {
  const origin = turnSubagentToOrigin(entry)
  const nameCtx = turnSubagentToNameCtx(entry, providers, t('Sub-agent'))
  const title = formatChildName(nameCtx, nameFormat, t)
  const badge =
    origin.badge && !(templateIncludesRole(nameFormat) && origin.badge === nameCtx.roleKey) ? origin.badge : undefined
  const canOpen = entry.clickable && !!entry.childId
  const additions = entry.additions ?? 0
  const deletions = entry.deletions ?? 0
  const hasDiff = additions > 0 || deletions > 0

  const content = (
    <>
      <EntryStatusIcon status={entry.status} muted={!canOpen} />
      <EntryOriginMark entry={entry} providers={providers} size={14} />
      <View className="min-w-0 flex-1 gap-0.5">
        <View className="flex-row items-center gap-1.5">
          <Text
            className={`shrink text-[13px] font-medium ${canOpen ? 'text-foreground' : 'text-muted-foreground'}`}
            numberOfLines={1}
          >
            {title}
          </Text>
          {badge && (
            <View className="rounded border border-border px-1.5 py-0.5">
              <Text className="text-[10px] text-muted-foreground">{t(badge)}</Text>
            </View>
          )}
        </View>
        {!!entry.detail && (
          <Text
            className={`text-xs ${
              entry.status === 'failed'
                ? 'text-destructive'
                : entry.status === 'interrupted'
                  ? 'text-warning'
                  : 'text-muted-foreground'
            }`}
            numberOfLines={1}
          >
            {entry.detail}
          </Text>
        )}
      </View>
      <View className="flex-row items-center gap-1.5">
        {hasDiff && (
          <View className="flex-row items-center gap-1">
            {additions > 0 && (
              <Text className="font-mono text-[11px] text-success" style={{ fontVariant: ['tabular-nums'] }}>
                +{additions}
              </Text>
            )}
            {deletions > 0 && (
              <Text className="font-mono text-[11px] text-destructive" style={{ fontVariant: ['tabular-nums'] }}>
                −{deletions}
              </Text>
            )}
          </View>
        )}
        {entry.status === 'failed' && <Text className="text-[11px] font-medium text-destructive">{t('Failed')}</Text>}
        {entry.status === 'interrupted' && (
          <Text className="text-[11px] font-medium text-warning">{t('Interrupted')}</Text>
        )}
        {entry.status === 'canceled' && <Text className="text-[11px] text-muted-foreground">{t('Stopped')}</Text>}
        {canOpen && <Icon sf="chevron.right" md="chevron-right" size={11} color="faint" />}
      </View>
    </>
  )

  const rowClass = `flex-row items-center gap-2.5 px-3.5 py-2.5 ${bordered ? 'border-t border-border' : ''}`
  if (!canOpen) {
    return <View className={`${rowClass} opacity-70`}>{content}</View>
  }
  return (
    <Pressable
      onPress={() => openTurnSubagent(agentId, entry)}
      accessibilityRole="button"
      accessibilityLabel={title}
      className={`${rowClass} active:bg-accent`}
    >
      {content}
    </Pressable>
  )
}

export const SettledSubagentBatchRow = memo(function SettledSubagentBatchRow({
  agentId,
  row,
  onToggle,
}: {
  agentId: string
  row: Extract<Row, { kind: 'subagents' }>
  onToggle: (id: string) => void
}) {
  useZh()
  const showCompleted = useSettings((s) => s.showCompletedSubtasks)
  const sortOrder = useSettings((s) => s.subtaskSortOrder)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const providers = useApp((s) => s.providers)
  const [showAll, setShowAll] = useState(false)

  useEffect(() => {
    setShowAll(false)
  }, [agentId, row.id])

  const sorted = useMemo(() => sortTurnSubagents(row.entries, sortOrder), [row.entries, sortOrder])
  if (!showCompleted || sorted.length === 0) return null

  if (sorted.length === 1) {
    return (
      <View className="my-1.5 overflow-hidden rounded-2xl border border-border bg-card">
        <SettledEntryRow
          agentId={agentId}
          entry={sorted[0]}
          providers={providers}
          nameFormat={nameFormat}
          bordered={false}
        />
      </View>
    )
  }

  let failedCount = 0
  let interruptedCount = 0
  let canceledCount = 0
  for (const entry of sorted) {
    if (entry.status === 'failed') failedCount++
    else if (entry.status === 'interrupted') interruptedCount++
    else if (entry.status === 'canceled') canceledCount++
  }

  const isFanout = sorted.length >= 5
  const visibleEntries = isFanout && !showAll ? sorted.slice(0, FANOUT_PREVIEW) : sorted
  const hiddenCount = sorted.length - visibleEntries.length
  const heading = tf('{} sub-agents', sorted.length)

  return (
    <View className="my-1.5 overflow-hidden rounded-2xl border border-border bg-card">
      <Pressable
        onPress={() => onToggle(row.id)}
        accessibilityRole="button"
        accessibilityState={{ expanded: row.open }}
        className="flex-row items-center gap-2 px-3.5 py-2.5 active:bg-accent"
      >
        <EntryAvatarStack entries={sorted} providers={providers} />
        <Text className="min-w-0 flex-1 text-[13px] font-medium text-foreground" numberOfLines={1}>
          {heading}
        </Text>
        {failedCount > 0 && (
          <View className="rounded-full bg-destructive/15 px-2 py-0.5">
            <Text className="text-[10.5px] font-semibold text-destructive">{tf('{} failed', failedCount)}</Text>
          </View>
        )}
        {interruptedCount > 0 && (
          <View className="rounded-full bg-warning/15 px-2 py-0.5">
            <Text className="text-[10.5px] font-semibold text-warning">{tf('{} interrupted', interruptedCount)}</Text>
          </View>
        )}
        {canceledCount > 0 && (
          <View className="rounded-full bg-secondary px-2 py-0.5">
            <Text className="text-[10.5px] font-medium text-muted-foreground">
              {canceledCount === sorted.length ? t('Stopped') : `${t('Stopped')} · ${canceledCount}`}
            </Text>
          </View>
        )}
        <Icon
          sf={row.open ? 'chevron.down' : 'chevron.right'}
          md={row.open ? 'expand-more' : 'chevron-right'}
          size={11}
          color="faint"
        />
      </Pressable>
      {row.open && (
        <>
          {visibleEntries.map((entry) => (
            <SettledEntryRow
              key={entry.key}
              agentId={agentId}
              entry={entry}
              providers={providers}
              nameFormat={nameFormat}
              bordered
            />
          ))}
          {isFanout && (
            <Pressable
              onPress={() => setShowAll((v) => !v)}
              accessibilityRole="button"
              className="flex-row items-center justify-center gap-1.5 border-t border-border px-3.5 py-2 active:bg-accent"
            >
              <Icon
                sf={showAll ? 'chevron.up' : 'chevron.down'}
                md={showAll ? 'expand-less' : 'expand-more'}
                size={11}
                color="muted-foreground"
              />
              <Text className="text-xs font-medium text-muted-foreground">
                {showAll ? t('Show fewer') : tf('Show {} more sub-agents', hiddenCount)}
              </Text>
            </Pressable>
          )}
        </>
      )}
    </View>
  )
})

export const LiveSubagentBanner = memo(function LiveSubagentBanner({
  agentId,
  live,
}: {
  agentId: string
  live?: LiveSubagentsProjection
}) {
  useZh()
  const providers = useApp((s) => s.providers)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)

  if (!live || live.phase === 'hidden' || live.phase === 'settled') return null

  const singleChild = live.active.length === 1 ? live.active[0] : undefined
  const canOpenSingle = !!singleChild && singleChild.clickable && !!singleChild.childId
  const singleTitle = singleChild ? formatEntryTitle(singleChild, providers, nameFormat) : ''
  const total = live.totalActiveCount || live.active.length
  const activeCount = live.runningCount + live.waitingCount
  const waiting = live.waitingCount > 0
  const synthesizing = live.phase === 'synthesizing'

  let failedCount = 0
  let interruptedCount = 0
  for (const entry of live.active) {
    if (entry.status === 'failed') failedCount++
    else if (entry.status === 'interrupted') interruptedCount++
  }

  const waitingEntry = waiting
    ? ((live.waitingChildKey ? live.active.find((e) => e.key === live.waitingChildKey) : undefined) ??
      live.active.find((e) => e.status === 'waiting'))
    : undefined

  let primaryText: string
  let subtitleText = ''
  let badgeText = ''

  if (waiting) {
    primaryText = waitingEntry
      ? tf('{} needs approval', formatEntryTitle(waitingEntry, providers, nameFormat))
      : t('Waiting for approval')
    subtitleText = waitingEntry?.detail ?? ''
    badgeText = live.waitingCount === 1 ? t('Waiting approval') : tf('{} needs you', live.waitingCount)
  } else if (synthesizing) {
    primaryText = total > 0 ? tf('Sub-agents · {} done', total) : t('Working…')
    const parts: string[] = []
    if (singleTitle) parts.push(singleTitle)
    if (failedCount > 0) parts.push(tf('{} failed', failedCount))
    if (interruptedCount > 0) parts.push(tf('{} interrupted', interruptedCount))
    if (parts.length === 0 && total > 0) parts.push(t('Working…'))
    subtitleText = parts.join(' · ')
  } else if (singleChild && singleTitle) {
    primaryText = singleTitle
    subtitleText = singleChild.detail || (live.waitingOnWorkers ? tf('Waiting on {} sub-agent', 1) : '')
  } else if (total > 0) {
    primaryText = live.waitingOnWorkers
      ? tf((activeCount || total) === 1 ? 'Waiting on {} sub-agent' : 'Waiting on {} sub-agents', activeCount || total)
      : tf('Sub-agents · {} running', activeCount || total)
    const parts: string[] = []
    parts.push(
      live.doneInActiveCount > 0
        ? tf('{}/{} done', live.doneInActiveCount, total)
        : tf(total === 1 ? '1 sub-agent' : '{} sub-agents', total),
    )
    if (failedCount > 0) parts.push(tf('{} failed', failedCount))
    if (interruptedCount > 0) parts.push(tf('{} interrupted', interruptedCount))
    subtitleText = parts.join(' · ')
  } else {
    primaryText = t('Waiting on sub-agents…')
  }

  const handlePress = () => {
    if (canOpenSingle && singleChild) {
      openTurnSubagent(agentId, singleChild)
      return
    }
    router.push({ pathname: '/collab', params: { agentId } })
  }

  return (
    <Pressable
      onPress={handlePress}
      accessibilityRole="button"
      accessibilityLabel={primaryText}
      className={`my-1.5 flex-row items-center gap-2.5 rounded-2xl border bg-card px-3.5 py-2.5 active:bg-accent ${
        waiting ? 'border-warning/40' : 'border-border'
      }`}
    >
      {waiting ? (
        <Icon sf="exclamationmark.circle.fill" md="error" size={15} color="warning" />
      ) : (
        <WorkingMark size={14} />
      )}
      {!waiting && singleChild && <EntryOriginMark entry={singleChild} providers={providers} size={14} />}
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className={`text-xs font-medium ${waiting ? 'text-warning' : 'text-foreground'}`} numberOfLines={1}>
          {primaryText}
        </Text>
        {!!subtitleText && (
          <Text
            className="text-[11px] text-muted-foreground"
            numberOfLines={1}
            style={{ fontVariant: ['tabular-nums'] }}
          >
            {subtitleText}
          </Text>
        )}
      </View>
      {!!badgeText && (
        <View className="rounded-full bg-warning/15 px-2 py-0.5">
          <Text className="text-[10.5px] font-semibold text-warning" style={{ fontVariant: ['tabular-nums'] }}>
            {badgeText}
          </Text>
        </View>
      )}
      <Icon sf="chevron.right" md="chevron-right" size={12} color="faint" />
    </Pressable>
  )
})
