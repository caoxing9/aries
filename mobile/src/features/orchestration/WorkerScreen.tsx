import type { SFSymbol } from 'expo-symbols'
import * as Haptics from '@/lib/haptics'
import { router, Stack, useFocusEffect } from 'expo-router'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, FlatList, Modal, Platform, Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native'
import { KeyboardStickyView } from 'react-native-keyboard-controller'
import { MenuView } from '@react-native-menu/menu'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { clearLiveTurnStart, foldAs } from '@aries/core/fold'
import { type Subagent } from '@aries/core/conversation'
import { cleanModelId, formatModelDisplay } from '@aries/core/mentions'
import { type Agent, isRunning, isWorkerActionableForApply, providerFamily } from '@aries/core/model'
import { childNameContext, formatChildName, indexUnifiedChildren, workerAsChild } from '@aries/core/subagents'
import { formatBytes } from '@aries/core/text'
import type { Item } from '@aries/core/timeline'
import { Icon } from '@/components/Icon'
import { Markdown } from '@/components/Markdown'
import { ProviderMark } from '@/components/ProviderMark'
import { WorkingMark } from '@/components/WorkingMark'
import { badgeOf } from '@/features/changes/diff'
import { DiffView, summaryOf } from '@/features/changes/DiffView'
import { PermissionCard } from '@/features/chat/Permission'
import { useOlder } from '@/features/chat/older'
import { RowView } from '@/features/chat/Rows'
import { rowEntryKey, stabilizeTimelineRows, type TimelineRowEntry } from '@/features/chat/timelineRows'
import { useChat } from '@/features/chat/store'
import { markdownChunks } from '@/features/files/markdownChunks'
import { useSettings, useToolDisplay, useTurnDuration } from '@/features/settings/store'
import { useActive, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { useColors } from '@/lib/theme'
import {
  applyWorkerChanges,
  cachedSupervisedWorkers,
  cleanupWorker,
  fetchWorkerArtifacts,
  fetchWorkerDiff,
  lastAssistantReply,
  resolveSelectiveApplyPaths,
  resolveWorkerPrimaryAction,
  sendToWorker,
  sendWorkerReplyToMain,
  stopWorker,
  type WorkerArtifactsPayload,
  type WorkerDiffPayload,
} from './store'

const NO_ITEMS: Item[] = []
const NO_SUBS: Subagent[] = []
const NO_WORKERS: Agent[] = []
const sf = (name: SFSymbol) => ({ type: 'sfSymbol' as const, name })

const WorkerTimeline = memo(function WorkerTimeline({
  worker,
  onAttach,
  onRetry,
}: {
  worker: Agent
  onAttach: (text: string) => void
  onRetry: () => void
}) {
  const workerId = worker.id
  const timeline = useApp((s) => s.timelines[workerId])
  const display = useToolDisplay()
  const turnDuration = useTurnDuration()
  const items = timeline?.items ?? NO_ITEMS
  const running = isRunning(worker)
  const [open, setOpen] = useState<Record<string, boolean>>({})

  useEffect(() => {
    if (!running) clearLiveTurnStart(workerId)
  }, [running, workerId])

  const rows = useMemo(() => {
    const folded = foldAs(items, running, open, display, { dockedTodos: false, turnDuration })
    if (running) folded.push({ kind: 'live' })
    return folded.reverse()
  }, [items, running, open, display, turnDuration])

  const pendingFirst = worker.pending[0]
  const liveRevision = `${worker.pending.length}:${pendingFirst?.id ?? ''}:${pendingFirst?.kind ?? ''}:${pendingFirst?.title ?? ''}:${worker.lastUserMessageAt}`

  const stableRef = useRef<{ workerId: string; byKey: Map<string, TimelineRowEntry>; items: readonly Item[] }>({
    workerId: '',
    byKey: new Map(),
    items: NO_ITEMS,
  })
  const entries = useMemo(() => {
    const prev = stableRef.current
    const prevByKey = prev.workerId === workerId ? prev.byKey : new Map<string, TimelineRowEntry>()
    const prevItems = prev.workerId === workerId ? prev.items : NO_ITEMS
    const next = stabilizeTimelineRows(prevByKey, prevItems, rows, items, running, liveRevision)
    stableRef.current = { workerId, byKey: next.byKey, items }
    return next.entries
  }, [workerId, rows, items, running, liveRevision])

  const handleEndReached = useOlder(workerId, entries.length)
  const handleToggle = useCallback((id: string) => setOpen((o) => ({ ...o, [id]: !o[id] })), [])
  const ctxRef = useRef({ items, worker, running, handleToggle, onAttach, turnDuration })
  ctxRef.current = { items, worker, running, handleToggle, onAttach, turnDuration }
  const renderRow = useCallback(({ item }: { item: TimelineRowEntry }) => {
    const ctx = ctxRef.current
    return (
      <RowView
        row={item.row}
        items={ctx.items}
        agent={ctx.worker}
        streaming={ctx.running}
        onToggle={ctx.handleToggle}
        onAttach={ctx.onAttach}
        turnDuration={ctx.turnDuration}
      />
    )
  }, [])
  const extraData = `${workerId}:${worker.provider}:${turnDuration}`

  if (timeline?.loading && items.length === 0) {
    return (
      <View className="flex-1 items-center justify-center">
        <WorkingMark size={24} />
      </View>
    )
  }
  if (timeline?.error && items.length === 0) {
    return (
      <View className="flex-1 items-center justify-center gap-3 px-8">
        <Icon sf="exclamationmark.circle" md="error-outline" size={32} color="faint" />
        <Text className="text-center text-base text-muted-foreground">{t('Could not load the messages')}</Text>
        <Text className="text-center text-xs text-muted-foreground" numberOfLines={3}>
          {timeline.error}
        </Text>
        <Pressable onPress={onRetry} className="mt-1 rounded-full bg-secondary px-5 py-2.5 active:opacity-70">
          <Text className="text-base font-medium text-foreground">{t('Try again')}</Text>
        </Pressable>
      </View>
    )
  }
  return (
    <FlatList
      inverted
      data={entries}
      extraData={extraData}
      keyExtractor={rowEntryKey}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      windowSize={9}
      maxToRenderPerBatch={8}
      updateCellsBatchingPeriod={40}
      initialNumToRender={16}
      contentContainerClassName="px-4 pt-4 pb-6"
      onEndReached={handleEndReached}
      onEndReachedThreshold={0.6}
      renderItem={renderRow}
    />
  )
})

export function WorkerScreen({ parentId, workerId }: { parentId?: string; workerId: string }) {
  useZh()
  const c = useColors()
  const insets = useSafeAreaInsets()
  const activeSession = useActive((a) => a.session)
  const worker = useApp((s) => s.agents[workerId])
  const resolvedParentId = parentId || worker?.parentId || worker?.lineage?.parentAgentId || ''
  const siblingWorkers = useApp((s) =>
    resolvedParentId ? cachedSupervisedWorkers(s.agents, resolvedParentId) : NO_WORKERS,
  )
  const siblingSubs = useChat((s) => (resolvedParentId ? (s.subagents[resolvedParentId] ?? NO_SUBS) : NO_SUBS))
  const providers = useApp((s) => s.providers)
  const nameFormat = useSettings((s) => s.subtaskNameFormat)
  const seq = useMemo(
    () => (resolvedParentId ? indexUnifiedChildren(siblingWorkers, siblingSubs).get(`worker:${workerId}`) : undefined),
    [resolvedParentId, siblingWorkers, siblingSubs, workerId],
  )
  const hasReply = useApp((s) => {
    const items = s.timelines[workerId]?.items
    if (!items) return false
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'assistant' && it.text.trim().length > 0) return true
    }
    return false
  })

  const running = worker ? isRunning(worker) : false
  const [followUp, setFollowUp] = useState('')
  const [sending, setSending] = useState(false)
  const [showDiff, setShowDiff] = useState(false)
  const [showArtifacts, setShowArtifacts] = useState(false)

  useFocusEffect(
    useCallback(() => {
      useActive.setState({ onScreen: workerId })
      activeSession?.openAgent(workerId)
      return () => {
        if (useActive.getState().onScreen === workerId) useActive.setState({ onScreen: null })
      }
    }, [workerId, activeSession]),
  )

  useEffect(() => {
    if (!activeSession || !workerId) return
    return activeSession.watchTimeline(workerId)
  }, [activeSession, workerId])

  const handleRetryTimeline = useCallback(() => {
    void activeSession?.loadTimeline(workerId)
  }, [activeSession, workerId])

  const handleAttach = useCallback(
    (text: string) => setFollowUp((prev) => (prev ? `${prev}\n> ${text}` : `> ${text}\n\n`)),
    [],
  )

  if (!worker) {
    return (
      <View className="flex-1 items-center justify-center bg-background px-6">
        <Stack.Screen options={{ title: t('Worker') }} />
        <Text className="text-sm text-muted-foreground">{t('Worker no longer exists')}</Text>
      </View>
    )
  }

  const fam = providerFamily(worker.provider, providers)
  const providerLabel = providers.find((p) => p.id === worker.provider)?.label ?? worker.provider
  const isolation = worker.lineage?.isolation
  const diffStat = worker.lineage?.diffStat
  const artifacts = worker.lineage?.artifacts ?? []
  const isWorktree = isolation === 'worktree' && !worker.lineage?.worktreeRemoved
  const isIsoDir = isolation === 'isolated-dir' && !worker.lineage?.worktreeRemoved
  const isolationLabel =
    isolation === 'worktree'
      ? t('Isolated worktree')
      : isolation === 'isolated-dir'
        ? t('Isolated folder')
        : isolation === 'shared-readonly'
          ? t('Read-only')
          : t('Shared')

  const primaryAction = resolveWorkerPrimaryAction(worker, { hasParent: !!resolvedParentId, hasReply })

  const handleSendFollowUp = async () => {
    const trimmed = followUp.trim()
    if (!trimmed || sending) return
    setSending(true)
    setFollowUp('')
    try {
      const ok = await sendToWorker(worker.id, trimmed)
      if (!ok) setFollowUp(trimmed)
    } finally {
      setSending(false)
    }
  }

  const handleSendToMain = () => {
    if (!resolvedParentId) return
    const reply = lastAssistantReply(worker.id)
    if (sendWorkerReplyToMain(resolvedParentId, worker, reply)) {
      if (router.canGoBack()) router.back()
      else router.replace({ pathname: '/chat/[agentId]', params: { agentId: resolvedParentId } })
    }
  }

  const handleArchive = () => {
    Alert.alert(t('Archive worker'), worker.lineage?.label || worker.title, [
      { text: t('Cancel'), style: 'cancel' },
      {
        text: t('Archive'),
        style: 'destructive',
        onPress: () =>
          void cleanupWorker(worker.id).then((ok) => {
            if (ok && router.canGoBack()) router.back()
          }),
      },
    ])
  }

  const menuActions: {
    label: string
    icon: SFSymbol
    destructive?: boolean
    run: () => void
  }[] = [
    ...(isWorktree && primaryAction?.kind !== 'diff'
      ? [{ label: t('Preview diff'), icon: 'doc.text.magnifyingglass' as SFSymbol, run: () => setShowDiff(true) }]
      : []),
    ...(isIsoDir && primaryAction?.kind !== 'artifacts'
      ? [{ label: t('Artifacts'), icon: 'folder' as SFSymbol, run: () => setShowArtifacts(true) }]
      : []),
    ...(resolvedParentId && hasReply && primaryAction?.kind !== 'send-to-main'
      ? [{ label: t('Send to main'), icon: 'arrow.uturn.left' as SFSymbol, run: handleSendToMain }]
      : []),
    ...(running
      ? primaryAction?.kind !== 'stop'
        ? [
            {
              label: t('Stop worker'),
              icon: 'stop.fill' as SFSymbol,
              destructive: true,
              run: () => void stopWorker(worker.id),
            },
          ]
        : []
      : [{ label: t('Archive worker'), icon: 'archivebox' as SFSymbol, destructive: true, run: handleArchive }]),
  ]

  const metaParts = [
    formatModelDisplay(worker.provider, worker.model, providers),
    isolationLabel,
    diffStat && (diffStat.additions > 0 || diffStat.deletions > 0)
      ? `+${diffStat.additions} −${diffStat.deletions}`
      : '',
    isolation === 'isolated-dir' && artifacts.length > 0
      ? tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)
      : '',
  ].filter(Boolean)

  const displayTitle = formatChildName(
    childNameContext(workerAsChild(resolvedParentId, worker, seq), {
      providerLabel,
      modelLabel: worker.model ? cleanModelId(worker.model) : undefined,
    }),
    nameFormat,
    t,
  )

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen
        options={{
          title: displayTitle,
          unstable_headerRightItems: () =>
            menuActions.length > 0
              ? [
                  {
                    type: 'menu' as const,
                    label: t('More'),
                    icon: sf('ellipsis'),
                    menu: {
                      items: menuActions.map((a) => ({
                        type: 'action' as const,
                        label: a.label,
                        icon: sf(a.icon),
                        destructive: a.destructive,
                        onPress: a.run,
                      })) as never,
                    },
                  },
                ]
              : [],
          headerRight:
            Platform.OS === 'ios' || menuActions.length === 0
              ? undefined
              : () => (
                  <MenuView
                    actions={menuActions.map((a, i) => ({
                      id: String(i),
                      title: a.label,
                      attributes: a.destructive ? { destructive: true } : undefined,
                    }))}
                    onPressAction={({ nativeEvent }) => menuActions[Number(nativeEvent.event)]?.run()}
                  >
                    <View accessibilityLabel={t('More')} className="size-9 items-center justify-center">
                      <Icon sf="ellipsis" md="more-vert" size={20} />
                    </View>
                  </MenuView>
                ),
        }}
      />

      <View className="gap-2 border-b border-border bg-card/60 px-4 py-2.5">
        <View className="flex-row items-center gap-2">
          <ProviderMark family={fam} provider={worker.provider} size={15} />
          <Text
            className="min-w-0 flex-1 text-xs text-muted-foreground"
            numberOfLines={1}
            style={{ fontVariant: ['tabular-nums'] }}
          >
            {metaParts.join(' · ')}
          </Text>
          {running ? (
            <WorkingMark size={13} />
          ) : worker.lineage?.appliedAt ? (
            <View className="rounded-full bg-success/15 px-2 py-0.5">
              <Text className="text-[11px] font-semibold text-success">{t('Applied')}</Text>
            </View>
          ) : worker.status === 'error' ? (
            <View className="rounded-full bg-destructive/15 px-2 py-0.5">
              <Text className="text-[11px] font-semibold text-destructive">{t('Failed')}</Text>
            </View>
          ) : null}
        </View>

        {primaryAction && (
          <PrimaryActionButton
            action={primaryAction}
            onStop={() => void stopWorker(worker.id)}
            onDiff={() => setShowDiff(true)}
            onArtifacts={() => setShowArtifacts(true)}
            onSendToMain={handleSendToMain}
          />
        )}
      </View>

      <View className="flex-1">
        <WorkerTimeline worker={worker} onAttach={handleAttach} onRetry={handleRetryTimeline} />
      </View>

      <KeyboardStickyView offset={{ closed: 0, opened: Math.max(insets.bottom - 6, 0) }}>
        {worker.pending[0] && (
          <PermissionCard key={worker.pending[0].id} agentId={worker.id} permission={worker.pending[0]} />
        )}
        <View
          className="flex-row items-end gap-2 border-t border-border bg-background px-3 pt-2"
          style={{ paddingBottom: Math.max(insets.bottom, 10) }}
        >
          <TextInput
            value={followUp}
            onChangeText={setFollowUp}
            placeholder={tf('Follow up with {}…', providerLabel)}
            placeholderTextColor={c['muted-foreground']}
            multiline
            className="max-h-28 min-h-[40px] flex-1 rounded-2xl bg-secondary px-3.5 py-2.5 text-sm text-foreground"
          />
          {running && !followUp.trim() ? (
            <Pressable
              onPress={() => void stopWorker(worker.id)}
              accessibilityRole="button"
              accessibilityLabel={t('Stop worker')}
              className="size-10 items-center justify-center rounded-full bg-destructive active:opacity-75"
            >
              <Icon sf="stop.fill" md="stop" size={14} color="primary-foreground" />
            </Pressable>
          ) : (
            <Pressable
              onPress={() => void handleSendFollowUp()}
              disabled={!followUp.trim() || sending}
              accessibilityRole="button"
              accessibilityLabel={t('Send')}
              className={`size-10 items-center justify-center rounded-full bg-primary ${
                followUp.trim() && !sending ? 'active:opacity-75' : 'opacity-40'
              }`}
            >
              <Icon sf="arrow.up" md="arrow-upward" size={16} color="primary-foreground" />
            </Pressable>
          )}
        </View>
      </KeyboardStickyView>

      {showDiff && <WorkerDiffModal worker={worker} onClose={() => setShowDiff(false)} />}
      {showArtifacts && <WorkerArtifactsModal worker={worker} onClose={() => setShowArtifacts(false)} />}
    </View>
  )
}

function PrimaryActionButton({
  action,
  onStop,
  onDiff,
  onArtifacts,
  onSendToMain,
}: {
  action: NonNullable<ReturnType<typeof resolveWorkerPrimaryAction>>
  onStop: () => void
  onDiff: () => void
  onArtifacts: () => void
  onSendToMain: () => void
}) {
  if (action.kind === 'stop') {
    return (
      <Pressable
        onPress={onStop}
        className="h-9 flex-row items-center justify-center gap-1.5 rounded-full bg-destructive/12 active:opacity-75"
      >
        <Icon sf="stop.fill" md="stop" size={12} color="destructive" />
        <Text className="text-[13px] font-semibold text-destructive">{t('Stop worker')}</Text>
      </Pressable>
    )
  }

  if (action.kind === 'diff') {
    const label = action.emphasized
      ? action.fileCount > 0
        ? tf(action.fileCount === 1 ? 'Preview {} file & apply' : 'Preview {} files & apply', action.fileCount)
        : t('Preview diff & apply')
      : t('Preview diff')
    return (
      <Pressable
        onPress={onDiff}
        className={`h-9 flex-row items-center justify-center gap-1.5 rounded-full active:opacity-75 ${
          action.emphasized ? 'bg-primary' : 'bg-secondary'
        }`}
      >
        <Icon
          sf="doc.text.magnifyingglass"
          md="difference"
          size={13}
          color={action.emphasized ? 'primary-foreground' : 'foreground'}
        />
        <Text
          className={`text-[13px] font-semibold ${action.emphasized ? 'text-primary-foreground' : 'text-foreground'}`}
        >
          {label}
        </Text>
      </Pressable>
    )
  }

  if (action.kind === 'artifacts') {
    const label = tf(action.count === 1 ? 'View {} artifact' : 'View {} artifacts', action.count)
    return (
      <Pressable
        onPress={onArtifacts}
        className={`h-9 flex-row items-center justify-center gap-1.5 rounded-full active:opacity-75 ${
          action.emphasized ? 'bg-primary' : 'bg-secondary'
        }`}
      >
        <Icon sf="folder" md="folder-open" size={13} color={action.emphasized ? 'primary-foreground' : 'foreground'} />
        <Text
          className={`text-[13px] font-semibold ${action.emphasized ? 'text-primary-foreground' : 'text-foreground'}`}
        >
          {label}
        </Text>
      </Pressable>
    )
  }

  return (
    <Pressable
      onPress={onSendToMain}
      className="h-9 flex-row items-center justify-center gap-1.5 rounded-full bg-secondary active:opacity-75"
    >
      <Icon sf="arrow.uturn.left" md="reply" size={13} color="foreground" />
      <Text className="text-[13px] font-semibold text-foreground">{t('Send to main')}</Text>
    </Pressable>
  )
}

const modalTop = (top: number): number => (Platform.OS === 'android' ? top : 0)

function WorkerDiffModal({ worker, onClose }: { worker: Agent; onClose: () => void }) {
  useZh()
  const insets = useSafeAreaInsets()
  const parent = useApp((s) => (worker.parentId ? s.agents[worker.parentId] : undefined))
  const canApply = isWorkerActionableForApply(worker, parent)
  const settledLabel = worker.lineage?.appliedAt
    ? t('Applied')
    : worker.lineage?.settledReason === 'merged'
      ? t('Merged')
      : worker.lineage?.settledAt
        ? t('Settled')
        : null
  const [data, setData] = useState<WorkerDiffPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [applying, setApplying] = useState(false)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    void fetchWorkerDiff(worker.id)
      .then((res) => {
        if (!alive) return
        setData(res)
        setSelected(new Set(res.files.map((f) => f.path)))
      })
      .catch((err: unknown) => {
        if (alive) setError((err as Error).message)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [worker.id])

  const allPaths = useMemo(() => (data ? data.files.map((f) => f.path) : []), [data])
  const chosenPaths = useMemo(() => resolveSelectiveApplyPaths(allPaths, selected), [allPaths, selected])
  const visibleFiles = useMemo(() => (data ? data.files.filter((f) => selected.has(f.path)) : []), [data, selected])

  const toggleFile = (path: string) => {
    void Haptics.selectionAsync()
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const handleApply = async () => {
    if (applying || chosenPaths.length === 0) return
    setApplying(true)
    try {
      const res = await applyWorkerChanges(worker, { paths: chosenPaths })
      if (res.ok) onClose()
    } finally {
      setApplying(false)
    }
  }

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View
        className="flex-1 bg-background"
        style={{ paddingTop: modalTop(insets.top), paddingBottom: Math.max(insets.bottom, 12) }}
      >
        <View className="flex-row items-center gap-2 border-b border-border px-4 py-3">
          <View className="min-w-0 flex-1">
            <Text className="text-base font-semibold text-foreground" numberOfLines={1}>
              {t('Preview diff')}
            </Text>
            {data && (
              <Text className="text-xs text-muted-foreground" numberOfLines={1}>
                {summaryOf(data.files.length, data.additions, data.deletions)}
                {data.fromDirty ? ` · ${t('Dirty snapshot baseline')}` : ''}
              </Text>
            )}
          </View>
          <Pressable
            onPress={onClose}
            hitSlop={6}
            className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-70"
          >
            <Icon sf="xmark" md="close" size={15} color="foreground" />
          </Pressable>
        </View>

        {loading ? (
          <View className="flex-1 items-center justify-center">
            <WorkingMark size={24} />
          </View>
        ) : error ? (
          <View className="flex-1 items-center justify-center px-6">
            <Text className="text-center text-sm text-destructive">{error}</Text>
          </View>
        ) : !data || data.files.length === 0 ? (
          <View className="flex-1 items-center justify-center px-6">
            <Text className="text-sm text-muted-foreground">{t('No output yet')}</Text>
          </View>
        ) : (
          <>
            {data.truncated && (
              <View className="border-b border-warning/30 bg-warning/10 px-4 py-2">
                <Text className="text-xs text-warning">{t('Diff truncated to first 200 files')}</Text>
              </View>
            )}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              className="max-h-14 border-b border-border bg-card"
              contentContainerClassName="flex-row items-center gap-2 px-3.5 py-2.5"
            >
              {data.files.map((f) => {
                const on = selected.has(f.path)
                const badge = badgeOf(f)
                return (
                  <Pressable
                    key={f.path}
                    onPress={() => toggleFile(f.path)}
                    className={`flex-row items-center gap-1.5 rounded-full border px-3 py-1.5 ${
                      on ? 'border-primary bg-primary/10' : 'border-border bg-secondary'
                    }`}
                  >
                    <Icon
                      sf={on ? 'checkmark.circle.fill' : 'circle'}
                      md={on ? 'check-circle' : 'radio-button-unchecked'}
                      size={13}
                      color={on ? 'primary' : 'faint'}
                    />
                    <Text className="font-mono text-xs font-semibold text-muted-foreground">{badge}</Text>
                    <Text className="max-w-[220px] font-mono text-xs text-foreground" numberOfLines={1}>
                      {f.path.split('/').pop() || f.path}
                    </Text>
                  </Pressable>
                )
              })}
            </ScrollView>

            <View className="flex-1">
              {visibleFiles.length > 0 ? (
                <DiffView files={visibleFiles} heads />
              ) : (
                <View className="flex-1 items-center justify-center px-6">
                  <Text className="text-sm text-muted-foreground">{t('No files selected')}</Text>
                </View>
              )}
            </View>

            {canApply ? (
              <View className="border-t border-border px-4 pt-3">
                <Pressable
                  onPress={() => void handleApply()}
                  disabled={applying || chosenPaths.length === 0 || isRunning(worker)}
                  className={`h-11 items-center justify-center rounded-full bg-primary ${
                    !applying && chosenPaths.length > 0 && !isRunning(worker) ? 'active:opacity-75' : 'opacity-40'
                  }`}
                >
                  <Text className="text-sm font-semibold text-primary-foreground">
                    {applying
                      ? t('Working…')
                      : tf(chosenPaths.length === 1 ? 'Apply {} file' : 'Apply {} files', chosenPaths.length)}
                  </Text>
                </Pressable>
              </View>
            ) : settledLabel ? (
              <View className="items-center border-t border-border px-4 pt-3">
                <Text className="text-xs font-medium text-muted-foreground">{settledLabel}</Text>
              </View>
            ) : null}
          </>
        )}
      </View>
    </Modal>
  )
}

function WorkerArtifactsModal({ worker, onClose }: { worker: Agent; onClose: () => void }) {
  useZh()
  const c = useColors()
  const insets = useSafeAreaInsets()
  const parent = useApp((s) => (worker.parentId ? s.agents[worker.parentId] : undefined))
  const canCopy = isWorkerActionableForApply(worker, parent)
  const settledLabel = worker.lineage?.appliedAt ? t('Applied') : worker.lineage?.settledAt ? t('Settled') : null
  const [data, setData] = useState<WorkerArtifactsPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [previewPath, setPreviewPath] = useState<string | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [overwrite, setOverwrite] = useState(false)
  const [copying, setCopying] = useState(false)

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    void fetchWorkerArtifacts(worker.id)
      .then((res) => {
        if (!alive) return
        setData(res)
        setSelected(new Set(res.artifacts.map((a) => a.relativePath)))
      })
      .catch((err: unknown) => {
        if (alive) setError((err as Error).message)
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [worker.id])

  const loadPreview = async (relPath: string) => {
    setPreviewPath(relPath)
    setPreviewLoading(true)
    try {
      const res = await fetchWorkerArtifacts(worker.id, relPath)
      setData(res)
    } catch (err) {
      notify((err as Error).message, 'error')
    } finally {
      setPreviewLoading(false)
    }
  }

  const allPaths = useMemo(() => (data ? data.artifacts.map((a) => a.relativePath) : []), [data])
  const chosenPaths = useMemo(() => resolveSelectiveApplyPaths(allPaths, selected), [allPaths, selected])

  const toggleFile = (relPath: string) => {
    void Haptics.selectionAsync()
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(relPath)) next.delete(relPath)
      else next.add(relPath)
      return next
    })
  }

  const handleCopy = async () => {
    if (copying || chosenPaths.length === 0) return
    setCopying(true)
    try {
      const res = await applyWorkerChanges(worker, { paths: chosenPaths, overwrite })
      if (res.ok) onClose()
    } finally {
      setCopying(false)
    }
  }

  const filePreview = data?.file && data.file.relativePath === previewPath ? data.file : undefined
  const mdChunks = useMemo(
    () => (previewPath?.endsWith('.md') && filePreview?.content ? markdownChunks(filePreview.content) : []),
    [previewPath, filePreview?.content],
  )

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View
        className="flex-1 bg-background"
        style={{ paddingTop: modalTop(insets.top), paddingBottom: Math.max(insets.bottom, 12) }}
      >
        <View className="flex-row items-center gap-2 border-b border-border px-4 py-3">
          {previewPath && (
            <Pressable
              onPress={() => setPreviewPath(null)}
              hitSlop={6}
              className="size-8 items-center justify-center rounded-full bg-secondary active:opacity-70"
            >
              <Icon sf="chevron.left" md="chevron-left" size={15} color="foreground" />
            </Pressable>
          )}
          <View className="min-w-0 flex-1">
            <Text className="text-base font-semibold text-foreground" numberOfLines={1}>
              {previewPath || t('Isolated folder')}
            </Text>
            {data && !previewPath && (
              <Text className="text-xs text-muted-foreground">
                {tf(data.artifacts.length === 1 ? 'Produced {} file' : 'Produced {} files', data.artifacts.length)}
              </Text>
            )}
          </View>
          <Pressable
            onPress={onClose}
            hitSlop={6}
            className="size-9 items-center justify-center rounded-full bg-secondary active:opacity-70"
          >
            <Icon sf="xmark" md="close" size={15} color="foreground" />
          </Pressable>
        </View>

        {loading ? (
          <View className="flex-1 items-center justify-center">
            <WorkingMark size={24} />
          </View>
        ) : error ? (
          <View className="flex-1 items-center justify-center px-6">
            <Text className="text-center text-sm text-destructive">{error}</Text>
          </View>
        ) : previewPath ? (
          previewLoading ? (
            <View className="flex-1 items-center justify-center">
              <WorkingMark size={24} />
            </View>
          ) : filePreview?.isBinary ? (
            <View className="flex-1 items-center justify-center px-6">
              <Text className="text-center text-sm text-muted-foreground">
                {t('Binary file cannot be previewed inline')}
              </Text>
            </View>
          ) : previewPath.endsWith('.md') && mdChunks.length > 1 ? (
            <FlatList
              className="flex-1"
              data={mdChunks}
              keyExtractor={(_, i) => String(i)}
              contentContainerClassName="gap-3 px-4 py-4"
              initialNumToRender={2}
              maxToRenderPerBatch={2}
              windowSize={5}
              ListHeaderComponent={
                filePreview?.truncated ? (
                  <View className="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2">
                    <Text className="text-xs text-warning">{t('Preview truncated')}</Text>
                  </View>
                ) : undefined
              }
              renderItem={({ item }) => <Markdown text={item} />}
            />
          ) : (
            <ScrollView className="flex-1" contentContainerClassName="gap-3 px-4 py-4">
              {filePreview?.truncated && (
                <View className="rounded-xl border border-warning/35 bg-warning/10 px-3 py-2">
                  <Text className="text-xs text-warning">{t('Preview truncated')}</Text>
                </View>
              )}
              {filePreview?.content ? (
                previewPath.endsWith('.md') ? (
                  <Markdown text={filePreview.content} />
                ) : (
                  <ScrollView horizontal showsHorizontalScrollIndicator>
                    <Text selectable className="font-mono text-xs leading-[18px] text-foreground">
                      {filePreview.content}
                    </Text>
                  </ScrollView>
                )
              ) : (
                <Text className="text-sm text-muted-foreground">{t('Empty file')}</Text>
              )}
            </ScrollView>
          )
        ) : !data || data.artifacts.length === 0 ? (
          <View className="flex-1 items-center justify-center px-6">
            <Text className="text-sm text-muted-foreground">{t('No output yet')}</Text>
          </View>
        ) : (
          <>
            <ScrollView className="flex-1" contentContainerClassName="gap-2 px-4 py-3">
              {data.artifacts.map((art) => {
                const on = selected.has(art.relativePath)
                return (
                  <View
                    key={art.relativePath}
                    className="flex-row items-center gap-2.5 rounded-2xl border border-border bg-card px-3 py-2.5"
                  >
                    <Pressable onPress={() => toggleFile(art.relativePath)} hitSlop={8}>
                      <Icon
                        sf={on ? 'checkmark.circle.fill' : 'circle'}
                        md={on ? 'check-circle' : 'radio-button-unchecked'}
                        size={18}
                        color={on ? 'primary' : 'faint'}
                      />
                    </Pressable>
                    <Pressable
                      onPress={() => void loadPreview(art.relativePath)}
                      className="min-w-0 flex-1 flex-row items-center gap-2 active:opacity-70"
                    >
                      <View className="min-w-0 flex-1">
                        <Text className="font-mono text-xs font-medium text-foreground" numberOfLines={1}>
                          {art.relativePath}
                        </Text>
                        <Text className="text-[11px] text-muted-foreground">{formatBytes(art.sizeBytes)}</Text>
                      </View>
                      <Icon sf="chevron.right" md="chevron-right" size={12} color="faint" />
                    </Pressable>
                  </View>
                )
              })}
            </ScrollView>

            {canCopy ? (
              <View className="gap-2.5 border-t border-border px-4 pt-3">
                <View className="flex-row items-center justify-between">
                  <Text className="text-xs text-foreground">{t('Overwrite')}</Text>
                  <Switch value={overwrite} onValueChange={setOverwrite} trackColor={{ true: c.primary }} />
                </View>
                <Pressable
                  onPress={() => void handleCopy()}
                  disabled={copying || chosenPaths.length === 0 || isRunning(worker)}
                  className={`h-11 items-center justify-center rounded-full bg-primary ${
                    !copying && chosenPaths.length > 0 && !isRunning(worker) ? 'active:opacity-75' : 'opacity-40'
                  }`}
                >
                  <Text className="text-sm font-semibold text-primary-foreground">
                    {copying
                      ? t('Working…')
                      : tf(chosenPaths.length === 1 ? 'Copy {} file' : 'Copy {} files', chosenPaths.length)}
                  </Text>
                </Pressable>
              </View>
            ) : settledLabel ? (
              <View className="items-center border-t border-border px-4 pt-3">
                <Text className="text-xs font-medium text-muted-foreground">{settledLabel}</Text>
              </View>
            ) : null}
          </>
        )}
      </View>
    </Modal>
  )
}
