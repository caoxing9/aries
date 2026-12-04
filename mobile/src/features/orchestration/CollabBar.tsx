// Compact in-chat orchestration bar docked above the mobile composer when a
// conversation has supervised workers, Shared Board items, paused
// collaboration, or queued inbox results. Zero overhead on plain single-agent
// conversations.

import { router } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'
import { MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import { type Agent, isRunning, providerFamily, supervisedWorkersOf } from '@aries/core/model'
import { Icon } from '@/components/Icon'
import { ProviderMark } from '@/components/ProviderMark'
import { WorkingMark } from '@/components/WorkingMark'
import { useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { formatOrchStats, openBoardPreview, openCrossModelSheet, resumeCollaboration } from './store'

export function CollabBar({ agent }: { agent: Agent }) {
  useZh()
  const agents = useApp((s) => s.agents)
  const boards = useApp((s) => s.boards)
  const providers = useApp((s) => s.providers)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    setOpen(false)
  }, [agent.id])

  const workers = useMemo(() => supervisedWorkersOf(agents, agent.id), [agents, agent.id])
  const boardId = agent.lineage?.rootAgentId || agent.id
  const board = boards[boardId]
  const boardItems = board?.items ?? []
  const breakerTripped = (agent.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
  const paused = !!agent.collaborationStopped || breakerTripped
  const queued = agent.pendingInboxCount ?? 0

  if (workers.length === 0 && boardItems.length === 0 && !paused && queued === 0) {
    return null
  }

  const runningCount = workers.filter(isRunning).length
  const needsApproval = workers.reduce((n, w) => n + w.pending.length, 0)
  const statsLabel = formatOrchStats(agent.orchStats)

  const headline = paused
    ? breakerTripped
      ? t('Worker circuit breaker paused automatic wakeups after repeated failures')
      : t('Worker collaboration paused after stop')
    : workers.length > 0
      ? tf('Workers · {}', workers.length)
      : tf('{} · {}', t('Shared board'), boardItems.length)

  return (
    <View className="mx-3 mb-2 overflow-hidden rounded-2xl border border-border bg-card">
      <Pressable
        onPress={() => setOpen((was) => !was)}
        className="flex-row items-center gap-2 px-3 py-2 active:bg-accent"
      >
        {paused ? (
          <Icon sf="exclamationmark.triangle.fill" md="warning" size={14} color="destructive" />
        ) : runningCount > 0 ? (
          <WorkingMark size={14} />
        ) : (
          <Icon sf="person.2.fill" md="groups" size={14} color="primary" />
        )}

        <View className="min-w-0 flex-1 flex-row flex-wrap items-center gap-x-2 gap-y-0.5">
          <Text
            className={`text-xs font-semibold ${paused ? 'text-destructive' : 'text-foreground'}`}
            numberOfLines={1}
          >
            {headline}
          </Text>
          {!paused && runningCount > 0 && (
            <Text className="text-[11px] font-medium text-primary">{tf('{} running', runningCount)}</Text>
          )}
          {needsApproval > 0 && (
            <View className="rounded-full bg-warning/15 px-1.5 py-0.5">
              <Text className="text-[10.5px] font-semibold text-warning">{tf('{} needs you', needsApproval)}</Text>
            </View>
          )}
          {!paused && queued > 0 && (
            <Text className="text-[11px] text-muted-foreground">{tf('{} queued', queued)}</Text>
          )}
          {!paused && boardItems.length > 0 && workers.length > 0 && (
            <Text className="text-[11px] text-muted-foreground">
              {t('Shared board')} · {boardItems.length}
            </Text>
          )}
          {!paused && !!statsLabel && (
            <Text className="text-[11px] text-faint" style={{ fontVariant: ['tabular-nums'] }}>
              {statsLabel}
            </Text>
          )}
        </View>

        {paused && (
          <Pressable
            onPress={(e) => {
              e.stopPropagation()
              void resumeCollaboration(agent.id)
            }}
            hitSlop={4}
            className="flex-row items-center gap-1 rounded-full bg-primary px-2.5 py-1 active:opacity-75"
          >
            <Icon sf="play.fill" md="play-arrow" size={10} color="primary-foreground" />
            <Text className="text-[11px] font-semibold text-primary-foreground">{t('Resume')}</Text>
          </Pressable>
        )}

        <Icon
          sf={open ? 'chevron.down' : 'chevron.up'}
          md={open ? 'expand-more' : 'expand-less'}
          size={14}
          color="faint"
        />
      </Pressable>

      {open && (
        <ScrollView className="max-h-60 border-t border-border" contentContainerClassName="gap-1 px-3 py-2">
          {workers.map((w) => {
            const fam = providerFamily(w.provider, providers)
            const diff = w.lineage?.diffStat
            const artifacts = w.lineage?.artifacts ?? []
            const working = isRunning(w)
            return (
              <Pressable
                key={w.id}
                onPress={() => router.push({ pathname: '/worker', params: { parentId: agent.id, workerId: w.id } })}
                className="flex-row items-center gap-2.5 rounded-xl px-2 py-2 active:bg-accent"
              >
                <ProviderMark family={fam} size={15} />
                <View className="min-w-0 flex-1">
                  <Text className="text-xs font-medium text-foreground" numberOfLines={1}>
                    {w.lineage?.label || w.title}
                  </Text>
                  <Text className="text-[11px] text-muted-foreground" numberOfLines={1}>
                    {w.model || providers.find((p) => p.id === w.provider)?.label || w.provider}
                    {diff && (diff.additions > 0 || diff.deletions > 0)
                      ? ` · +${diff.additions} −${diff.deletions}`
                      : ''}
                    {w.lineage?.isolation === 'isolated-dir' && artifacts.length > 0
                      ? ` · ${tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)}`
                      : ''}
                    {w.lineage?.appliedAt ? ` · ${t('Applied')}` : ''}
                  </Text>
                </View>
                {w.pending.length > 0 ? (
                  <View className="rounded-full bg-warning/15 px-2 py-0.5">
                    <Text className="text-[10.5px] font-semibold text-warning">{t('Waiting approval')}</Text>
                  </View>
                ) : working ? (
                  <WorkingMark size={13} />
                ) : w.status === 'error' ? (
                  <Icon sf="exclamationmark.circle.fill" md="error" size={14} color="destructive" />
                ) : (
                  <Icon sf="checkmark.circle" md="check-circle-outline" size={14} color="success" />
                )}
                <Icon sf="chevron.right" md="chevron-right" size={12} color="faint" />
              </Pressable>
            )
          })}

          {boardItems.length > 0 && (
            <View className={workers.length > 0 ? 'mt-1.5 border-t border-border pt-1.5' : ''}>
              <Text className="px-2 pb-1 text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">
                {t('Shared board')} ({boardItems.length})
              </Text>
              {boardItems
                .slice(-8)
                .reverse()
                .map((item) => (
                  <Pressable
                    key={item.id}
                    onPress={() => openBoardPreview(boardId, item)}
                    className="flex-row items-center gap-2 rounded-xl px-2 py-1.5 active:bg-accent"
                  >
                    <Icon sf="doc.text" md="description" size={13} color="primary" />
                    <View className="min-w-0 flex-1">
                      <Text className="text-xs font-medium text-foreground" numberOfLines={1}>
                        {item.title}
                      </Text>
                      {!!item.summary && (
                        <Text className="text-[11px] text-muted-foreground" numberOfLines={1}>
                          {item.summary}
                        </Text>
                      )}
                    </View>
                    <Icon sf="chevron.right" md="chevron-right" size={12} color="faint" />
                  </Pressable>
                ))}
            </View>
          )}

          <Pressable
            onPress={() => {
              setOpen(false)
              openCrossModelSheet({ agentId: agent.id })
            }}
            className="mt-1 flex-row items-center justify-center gap-1.5 rounded-xl bg-secondary py-2 active:opacity-75"
          >
            <Icon sf="sparkles" md="auto-awesome" size={13} color="primary" />
            <Text className="text-xs font-semibold text-primary">{t('Ask another model…')}</Text>
          </Pressable>
        </ScrollView>
      )}
    </View>
  )
}
