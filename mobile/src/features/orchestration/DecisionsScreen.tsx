import { router, Stack } from 'expo-router'
import { memo, useCallback, useMemo } from 'react'
import { Alert, Pressable, SectionList, Text, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { type AttentionDecision, isCollaborationPaused, MAX_CONSECUTIVE_WORKER_FAILURES } from '@aries/core/attention'
import {
  type Agent,
  isSupervisedWorker,
  isWorkerActionableForApply,
  providerFamily,
  workerExecutionReason,
  workerOutcome,
} from '@aries/core/model'
import { conversationTitle } from '@aries/core/sidebar'
import { Icon } from '@/components/Icon'
import { ProviderMark } from '@/components/ProviderMark'
import { PermissionCard } from '@/features/chat/Permission'
import { session, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import {
  applyWorkerChanges,
  cachedStableAttentionSummary,
  dismissAllProblems,
  dismissProblem,
  resumeCollaboration,
} from './store'

type DecisionRow =
  | { kind: 'decision'; key: string; decision: AttentionDecision }
  | { kind: 'problem'; key: string; agent: Agent }
  | { kind: 'ready'; key: string; worker: Agent }

interface DecisionSection {
  key: string
  title: string
  count: number
  tone: 'primary' | 'destructive' | 'muted'
  clearIds?: string[]
  clearQueuedTotal?: number
  data: DecisionRow[]
}

const rowKey = (item: DecisionRow) => item.key

function jumpToAgent(agent: Agent, parent?: Agent): void {
  const agents = session()?.store.getState().agents ?? {}
  if (isSupervisedWorker(agent)) {
    let cur = agent
    const seen = new Set<string>([cur.id])
    let topParentId: string | undefined = parent?.id || agent.parentId
    while (isSupervisedWorker(cur)) {
      const nextId = cur.parentId || cur.lineage?.parentAgentId
      if (!nextId || seen.has(nextId)) break
      seen.add(nextId)
      const next = agents[nextId]
      if (!next || next.archived) break
      topParentId = next.id
      cur = next
    }
    if (topParentId && agents[topParentId] && !agents[topParentId].archived) {
      router.push({ pathname: '/worker', params: { parentId: topParentId, workerId: agent.id } })
      return
    }
  }
  const pid = parent?.id || agent.parentId
  if (pid && agents[pid] && !agents[pid].archived) {
    router.push({ pathname: '/worker', params: { parentId: pid, workerId: agent.id } })
  } else {
    router.push({ pathname: '/chat/[agentId]', params: { agentId: agent.id } })
  }
}

function useWorkspaceLabel(workspaceId?: string): string {
  return useApp((s) => {
    if (!workspaceId) return ''
    const w = s.workspaces[workspaceId]
    return w ? w.projectName || w.name : ''
  })
}

const DecisionItem = memo(function DecisionItem({ decision }: { decision: AttentionDecision }) {
  const { agent, parent, permission } = decision
  const providers = useApp((s) => s.providers)
  const ws = useWorkspaceLabel(agent.workspaceId)
  const fam = providerFamily(agent.provider, providers)
  return (
    <View className="gap-1 pb-2.5">
      <View className="flex-row items-center gap-2 px-1">
        <ProviderMark family={fam} provider={agent.provider} size={14} />
        <Text className="min-w-0 flex-1 text-xs font-medium text-foreground" numberOfLines={1}>
          {agent.lineage?.label || conversationTitle(agent)}
          {parent ? ` · ${tf('in {}', conversationTitle(parent))}` : ''}
          {ws ? ` · ${ws}` : ''}
        </Text>
        <Pressable
          onPress={() => jumpToAgent(agent, parent)}
          hitSlop={6}
          className="flex-row items-center gap-0.5 active:opacity-60"
        >
          <Text className="text-xs font-medium text-primary">{t('Open')}</Text>
          <Icon sf="arrow.up.right" md="open-in-new" size={11} color="primary" />
        </Pressable>
      </View>
      <View className="-mx-3">
        <PermissionCard agentId={agent.id} permission={permission} />
      </View>
    </View>
  )
})

const ProblemItem = memo(function ProblemItem({ agent: a }: { agent: Agent }) {
  const parentId = isSupervisedWorker(a) ? a.parentId : undefined
  const parent = useApp((s) => {
    if (!parentId) return undefined
    const p = s.agents[parentId]
    return p && !p.archived ? p : undefined
  })
  const paused = isCollaborationPaused(a)
  const breakerTripped = (a.consecutiveWorkerFailures ?? 0) >= MAX_CONSECUTIVE_WORKER_FAILURES
  const interrupted = !paused && workerOutcome(a) === 'interrupted'
  const pendingInbox = a.pendingInboxCount ?? 0
  const reason = paused
    ? breakerTripped
      ? t('Worker circuit breaker paused automatic wakeups after repeated failures')
      : t('Worker orchestration paused — click Resume to deliver queued results')
    : interrupted
      ? workerExecutionReason(a) || t('Interrupted')
      : t('Last turn failed')
  const handleDismiss = () => {
    if (paused && pendingInbox > 0) {
      Alert.alert(
        t('Discard queued results?'),
        tf(
          pendingInbox === 1
            ? 'Discard {} queued worker result and clear this notice?'
            : 'Discard {} queued worker results and clear this notice?',
          pendingInbox,
        ),
        [
          { text: t('Cancel'), style: 'cancel' },
          { text: t('Discard'), style: 'destructive', onPress: () => void dismissProblem(a.id) },
        ],
      )
    } else {
      void dismissProblem(a.id)
    }
  }
  return (
    <View
      className={`mb-2 gap-2.5 rounded-2xl border bg-card p-3.5 ${
        interrupted ? 'border-warning/40' : 'border-destructive/30'
      }`}
    >
      <View className="flex-row items-start gap-2.5">
        <Icon
          sf="exclamationmark.triangle.fill"
          md="warning"
          size={16}
          color={interrupted ? 'warning' : 'destructive'}
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-sm font-semibold text-foreground" numberOfLines={1}>
            {a.lineage?.label || conversationTitle(a)}
          </Text>
          <Text className="text-xs leading-[18px] text-muted-foreground">
            {parent ? `${tf('in {}', conversationTitle(parent))} · ` : ''}
            {paused && pendingInbox > 0 ? `${tf('{} queued', pendingInbox)} · ` : ''}
            {reason}
          </Text>
        </View>
        <Pressable
          onPress={handleDismiss}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={paused && pendingInbox > 0 ? t('Dismiss and discard queued results') : t('Dismiss')}
          className="size-7 items-center justify-center rounded-full active:bg-secondary"
        >
          <Icon sf="xmark" md="close" size={13} color="muted-foreground" />
        </Pressable>
      </View>
      <View className="flex-row gap-2.5">
        {paused && (
          <Pressable
            onPress={() => void resumeCollaboration(a.id)}
            className="h-10 flex-1 flex-row items-center justify-center gap-1.5 rounded-full bg-primary px-3.5 active:opacity-75"
          >
            <Icon sf="play.fill" md="play-arrow" size={12} color="primary-foreground" />
            <Text className="text-[13px] font-semibold text-primary-foreground">{t('Resume')}</Text>
          </Pressable>
        )}
        <Pressable
          onPress={() => jumpToAgent(a, parent)}
          className="h-10 flex-1 items-center justify-center rounded-full bg-secondary px-3.5 active:opacity-75"
        >
          <Text className="text-[13px] font-semibold text-foreground">{t('Open')}</Text>
        </Pressable>
      </View>
    </View>
  )
})

const ReadyWorkerItem = memo(function ReadyWorkerItem({ worker: w }: { worker: Agent }) {
  const providers = useApp((s) => s.providers)
  const parent = useApp((s) => (w.parentId ? s.agents[w.parentId] : undefined))
  const ws = useWorkspaceLabel(w.workspaceId)
  const fam = providerFamily(w.provider, providers)
  const diff = w.lineage?.diffStat
  const artifacts = w.lineage?.artifacts ?? []
  const isWorktree = w.lineage?.isolation === 'worktree'
  const isIsoDir = w.lineage?.isolation === 'isolated-dir'
  const actionable = isWorkerActionableForApply(w, parent)
  const canApplyWorktree = isWorktree && actionable
  const canCopyArtifacts = isIsoDir && actionable && artifacts.length > 0
  return (
    <View className="mb-2 gap-2.5 rounded-2xl border border-border bg-card p-3.5">
      <View className="flex-row items-start gap-2.5">
        <ProviderMark family={fam} provider={w.provider} size={16} />
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row flex-wrap items-center gap-1.5">
            <Text className="text-sm font-semibold text-foreground" numberOfLines={1}>
              {w.lineage?.label || w.title}
            </Text>
            {isWorktree && (
              <View className="rounded bg-secondary px-1.5 py-0.5">
                <Text className="font-mono text-[10px] text-muted-foreground">{t('Worktree')}</Text>
              </View>
            )}
            {isIsoDir && (
              <View className="rounded bg-secondary px-1.5 py-0.5">
                <Text className="text-[10px] text-muted-foreground">{t('Isolated')}</Text>
              </View>
            )}
          </View>
          <Text className="text-xs text-muted-foreground" numberOfLines={1}>
            {parent ? tf('in {}', conversationTitle(parent)) : ws}
            {diff ? ` · +${diff.additions} −${diff.deletions}` : ''}
            {isIsoDir && artifacts.length > 0
              ? ` · ${tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)}`
              : ''}
          </Text>
        </View>
      </View>
      <View className="flex-row gap-2.5">
        {canApplyWorktree && (
          <Pressable
            onPress={() => void applyWorkerChanges(w)}
            className="h-10 flex-1 flex-row items-center justify-center gap-1.5 rounded-full bg-primary px-3.5 active:opacity-75"
          >
            <Icon sf="checkmark" md="check" size={13} color="primary-foreground" />
            <Text className="text-[13px] font-semibold text-primary-foreground">{t('Apply changes')}</Text>
          </Pressable>
        )}
        {canCopyArtifacts && (
          <Pressable
            onPress={() => void applyWorkerChanges(w)}
            className="h-10 flex-1 flex-row items-center justify-center gap-1.5 rounded-full bg-primary px-3.5 active:opacity-75"
          >
            <Icon sf="doc.on.doc" md="content-copy" size={13} color="primary-foreground" />
            <Text className="text-[13px] font-semibold text-primary-foreground">{t('Copy to workspace')}</Text>
          </Pressable>
        )}
        <Pressable
          onPress={() => jumpToAgent(w, parent)}
          className="h-10 flex-1 items-center justify-center rounded-full bg-secondary px-3.5 active:opacity-75"
        >
          <Text className="text-[13px] font-semibold text-foreground">{t('Inspect')}</Text>
        </Pressable>
      </View>
    </View>
  )
})

export function DecisionsScreen() {
  const zh = useZh()
  const insets = useSafeAreaInsets()
  const summary = useApp((s) => cachedStableAttentionSummary(s.agents))
  const { decisions, problems, readyWorkers, total } = summary

  const sections = useMemo<DecisionSection[]>(() => {
    void zh
    const list: DecisionSection[] = []
    if (decisions.length > 0) {
      list.push({
        key: 'decisions',
        title: t('Decisions'),
        count: decisions.length,
        tone: 'primary',
        data: decisions.map((decision) => ({
          kind: 'decision',
          key: `d:${decision.agent.id}:${decision.permission.id}`,
          decision,
        })),
      })
    }
    if (problems.length > 0) {
      list.push({
        key: 'problems',
        title: t('Problems'),
        count: problems.length,
        tone: 'destructive',
        clearIds: problems.length > 1 ? problems.map((a) => a.id) : undefined,
        clearQueuedTotal:
          problems.length > 1
            ? problems.reduce((n, a) => n + (isCollaborationPaused(a) ? (a.pendingInboxCount ?? 0) : 0), 0)
            : 0,
        data: problems.map((agent) => ({ kind: 'problem', key: `p:${agent.id}`, agent })),
      })
    }
    if (readyWorkers.length > 0) {
      list.push({
        key: 'ready',
        title: t('Ready to review'),
        count: readyWorkers.length,
        tone: 'muted',
        data: readyWorkers.map((worker) => ({ kind: 'ready', key: `r:${worker.id}`, worker })),
      })
    }
    return list
  }, [decisions, problems, readyWorkers, zh])

  const renderSectionHeader = useCallback(({ section }: { section: DecisionSection }) => {
    const clearAction = section.clearIds
      ? {
          label: t('Clear all'),
          onPress: () => {
            const ids = section.clearIds!
            const queuedTotal = section.clearQueuedTotal ?? 0
            if (queuedTotal > 0) {
              Alert.alert(
                t('Discard queued results?'),
                tf(
                  queuedTotal === 1
                    ? 'Discard {} queued worker result and clear this notice?'
                    : 'Discard {} queued worker results and clear this notice?',
                  queuedTotal,
                ),
                [
                  { text: t('Cancel'), style: 'cancel' },
                  { text: t('Discard'), style: 'destructive', onPress: () => void dismissAllProblems(ids) },
                ],
              )
            } else {
              void dismissAllProblems(ids)
            }
          },
        }
      : undefined
    return (
      <View className="pt-3 pb-2">
        <SectionHeader title={section.title} count={section.count} tone={section.tone} action={clearAction} />
      </View>
    )
  }, [])

  const renderItem = useCallback(({ item }: { item: DecisionRow }) => {
    switch (item.kind) {
      case 'decision':
        return <DecisionItem decision={item.decision} />
      case 'problem':
        return <ProblemItem agent={item.agent} />
      case 'ready':
        return <ReadyWorkerItem worker={item.worker} />
    }
  }, [])

  const listEmpty = useMemo(
    () => (
      <View className="items-center justify-center gap-2 px-6 py-20">
        <Icon sf="checkmark.circle" md="check-circle-outline" size={36} color="muted-foreground" />
        <Text className="text-base font-semibold text-foreground">{t('All clear')}</Text>
        <Text className="text-center text-sm text-muted-foreground">
          {t('No pending approvals, blocked workers, or unread reviews across your workspaces.')}
        </Text>
      </View>
    ),
    [],
  )

  return (
    <View className="flex-1 bg-grouped">
      <Stack.Screen
        options={{
          title: total > 0 ? `${t('Needs you')} (${total})` : t('Needs you'),
        }}
      />
      <SectionList
        className="flex-1"
        sections={sections}
        keyExtractor={rowKey}
        stickySectionHeadersEnabled={false}
        contentInsetAdjustmentBehavior="automatic"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 24), paddingHorizontal: 16, paddingTop: 4 }}
        keyboardShouldPersistTaps="handled"
        windowSize={7}
        initialNumToRender={10}
        maxToRenderPerBatch={6}
        renderSectionHeader={renderSectionHeader}
        renderItem={renderItem}
        ListEmptyComponent={listEmpty}
      />
    </View>
  )
}

function SectionHeader({
  title,
  count,
  tone,
  action,
}: {
  title: string
  count: number
  tone: 'primary' | 'destructive' | 'muted'
  action?: { label: string; onPress: () => void }
}) {
  const pill = tone === 'primary' ? 'bg-primary/15' : tone === 'destructive' ? 'bg-destructive/15' : 'bg-secondary'
  const text =
    tone === 'primary' ? 'text-primary' : tone === 'destructive' ? 'text-destructive' : 'text-muted-foreground'
  return (
    <View className="flex-row items-center gap-2 px-1">
      <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{title}</Text>
      <View className={`rounded-full px-2 py-0.5 ${pill}`}>
        <Text className={`text-[11px] font-semibold ${text}`}>{count}</Text>
      </View>
      {action && (
        <Pressable
          onPress={action.onPress}
          hitSlop={8}
          accessibilityRole="button"
          className="ml-auto active:opacity-60"
        >
          <Text className="text-xs font-medium text-muted-foreground">{action.label}</Text>
        </Pressable>
      )}
    </View>
  )
}
