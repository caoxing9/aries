// Supervised Worker detail screen on mobile: live timeline, pending permission
// card, follow-up input, metadata badges (provider/model, isolation, routeReason,
// diffStat / artifacts), visual git worktree Diff + selective Apply modal
// (reusing mobile's DiffView), non-git isolated-dir Artifacts + preview +
// selective Copy modal, Send to main, Forward to another model, Publish to
// board, and Stop / Archive.

import * as Haptics from 'expo-haptics'
import { router, Stack, useFocusEffect } from 'expo-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Alert, FlatList, Modal, Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native'
import { KeyboardStickyView } from 'react-native-keyboard-controller'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { foldAs, rowKey } from '@aries/core/fold'
import { type Agent, isRunning, providerFamily } from '@aries/core/model'
import type { Item } from '@aries/core/timeline'
import { Icon } from '@/components/Icon'
import { Markdown } from '@/components/Markdown'
import { ProviderMark } from '@/components/ProviderMark'
import { WorkingMark } from '@/components/WorkingMark'
import { badgeOf } from '@/features/changes/diff'
import { DiffView, summaryOf } from '@/features/changes/DiffView'
import { PermissionCard } from '@/features/chat/Permission'
import { RowView } from '@/features/chat/Rows'
import { useToolDisplay } from '@/features/settings/store'
import { session, useActive, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { useColors } from '@/lib/theme'
import {
  applyWorkerChanges,
  buildForwardAttachments,
  cleanupWorker,
  defaultOtherProvider,
  fetchWorkerArtifacts,
  fetchWorkerDiff,
  formatBytes,
  lastAssistantReply,
  openCrossModelSheet,
  publishBoardItem,
  resolveSelectiveApplyPaths,
  sendToWorker,
  sendWorkerReplyToMain,
  stopWorker,
  type WorkerArtifactsPayload,
  type WorkerDiffPayload,
} from './store'

const NO_ITEMS: Item[] = []

export function WorkerScreen({ parentId, workerId }: { parentId?: string; workerId: string }) {
  useZh()
  const c = useColors()
  const insets = useSafeAreaInsets()
  const worker = useApp((s) => s.agents[workerId])
  const providers = useApp((s) => s.providers)
  const timeline = useApp((s) => s.timelines[workerId])
  const display = useToolDisplay()

  const items = timeline?.items ?? NO_ITEMS
  const running = worker ? isRunning(worker) : false
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [followUp, setFollowUp] = useState('')
  const [sending, setSending] = useState(false)
  const [publishing, setPublishing] = useState(false)
  const [showDiff, setShowDiff] = useState(false)
  const [showArtifacts, setShowArtifacts] = useState(false)

  useFocusEffect(
    useCallback(() => {
      useActive.setState({ onScreen: workerId })
      session()?.openAgent(workerId)
      return () => {
        if (useActive.getState().onScreen === workerId) useActive.setState({ onScreen: null })
      }
    }, [workerId]),
  )

  const rows = useMemo(() => {
    const folded = foldAs(items, running, open, display, { dockedTodos: false })
    if (running) folded.push({ kind: 'live' })
    return folded.reverse()
  }, [items, running, open, display])

  if (!worker) {
    return (
      <View className="flex-1 items-center justify-center bg-background px-6">
        <Stack.Screen options={{ title: t('Worker') }} />
        <Text className="text-sm text-muted-foreground">{t('Worker no longer exists')}</Text>
      </View>
    )
  }

  const resolvedParentId = parentId || worker.parentId || worker.lineage?.parentAgentId || ''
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

  const handleForward = () => {
    if (!resolvedParentId) return
    const reply = lastAssistantReply(worker.id)
    const attachments = buildForwardAttachments(worker, reply, providerLabel)
    const other = defaultOtherProvider(providers, worker.provider)
    openCrossModelSheet({
      agentId: resolvedParentId,
      tab: 'collaborate',
      title: t('Forward to another model'),
      isolation: 'readonly',
      contextMode: attachments.length > 0 ? 'attach' : 'clean',
      attachments,
      notifyParent: false,
      defaultProviders: other ? [other.provider] : undefined,
      sourceWorkerId: worker.id,
    })
  }

  const handlePublish = async () => {
    if (publishing) return
    const reply = lastAssistantReply(worker.id)
    if (!reply) {
      notify(t('No reply from this worker yet'))
      return
    }
    setPublishing(true)
    try {
      await publishBoardItem(worker, {
        title: worker.lineage?.label || worker.title,
        kind: worker.lineage?.role === 'reviewer' ? 'verdict' : 'note',
        content: reply,
      })
    } finally {
      setPublishing(false)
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

  return (
    <View className="flex-1 bg-background">
      <Stack.Screen
        options={{
          title: worker.lineage?.label || worker.title,
        }}
      />

      {/* Metadata strip + horizontal 1-tap action bar */}
      <View className="border-b border-border bg-card/60 px-3 pt-2 pb-2.5">
        <View className="flex-row flex-wrap items-center gap-1.5">
          <View className="flex-row items-center gap-1 rounded-full bg-secondary px-2 py-0.5">
            <ProviderMark family={fam} size={12} />
            <Text className="text-[11px] font-medium text-foreground">{worker.model || providerLabel}</Text>
          </View>
          <View className="rounded-full bg-secondary px-2 py-0.5">
            <Text className="text-[11px] text-muted-foreground">{isolationLabel}</Text>
          </View>
          {worker.lineage?.appliedAt && (
            <View className="rounded-full bg-success/15 px-2 py-0.5">
              <Text className="text-[11px] font-semibold text-success">{t('Applied')}</Text>
            </View>
          )}
          {diffStat && (diffStat.additions > 0 || diffStat.deletions > 0 || diffStat.files.length > 0) && (
            <View className="rounded-full bg-secondary px-2 py-0.5">
              <Text className="font-mono text-[11px] text-muted-foreground">
                +{diffStat.additions} −{diffStat.deletions} · {diffStat.files.length}
              </Text>
            </View>
          )}
          {isolation === 'isolated-dir' && artifacts.length > 0 && (
            <View className="rounded-full bg-secondary px-2 py-0.5">
              <Text className="text-[11px] text-muted-foreground">
                {tf(artifacts.length === 1 ? 'Produced {} file' : 'Produced {} files', artifacts.length)}
              </Text>
            </View>
          )}
          {!!worker.lineage?.routeReason && (
            <View className="rounded-full bg-primary/10 px-2 py-0.5">
              <Text className="text-[10.5px] font-medium text-primary" numberOfLines={1}>
                {worker.lineage.routeReason}
              </Text>
            </View>
          )}
        </View>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          className="mt-2"
          contentContainerClassName="flex-row items-center gap-1.5"
        >
          {isWorktree && (
            <ActionChip
              primary={!worker.lineage?.appliedAt}
              sf="doc.text.magnifyingglass"
              md="difference"
              label={t('Preview diff')}
              onPress={() => setShowDiff(true)}
            />
          )}
          {isIsoDir && (
            <ActionChip
              primary={!worker.lineage?.appliedAt && artifacts.length > 0}
              sf="folder"
              md="folder-open"
              label={artifacts.length > 0 ? `${t('Artifacts')} (${artifacts.length})` : t('Artifacts')}
              onPress={() => setShowArtifacts(true)}
            />
          )}
          {!!resolvedParentId && (
            <ActionChip sf="arrow.uturn.left" md="reply" label={t('Send to main')} onPress={handleSendToMain} />
          )}
          {!!resolvedParentId && (
            <ActionChip sf="arrowshape.turn.up.right" md="forward" label={t('Forward…')} onPress={handleForward} />
          )}
          <ActionChip
            sf="pin"
            md="push-pin"
            label={publishing ? t('Working…') : t('Publish to board')}
            disabled={publishing}
            onPress={() => void handlePublish()}
          />
          {running ? (
            <ActionChip
              destructive
              sf="stop.fill"
              md="stop"
              label={t('Stop')}
              onPress={() => void stopWorker(worker.id)}
            />
          ) : (
            <ActionChip destructive sf="archivebox" md="archive" label={t('Archive')} onPress={handleArchive} />
          )}
        </ScrollView>
      </View>

      {/* Live timeline */}
      <View className="flex-1">
        {timeline?.loading && items.length === 0 ? (
          <View className="flex-1 items-center justify-center">
            <WorkingMark size={24} />
          </View>
        ) : (
          <FlatList
            inverted
            data={rows}
            keyExtractor={rowKey}
            keyboardDismissMode="interactive"
            keyboardShouldPersistTaps="handled"
            contentContainerClassName="px-4 pt-4 pb-6"
            renderItem={({ item }) => (
              <RowView
                row={item}
                items={items}
                agent={worker}
                onToggle={(id) => setOpen((o) => ({ ...o, [id]: !o[id] }))}
                onAttach={(text) => setFollowUp((prev) => (prev ? `${prev}\n> ${text}` : `> ${text}\n\n`))}
              />
            )}
          />
        )}
      </View>

      {/* Pending permission + follow-up bar */}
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

function ActionChip({
  sf,
  md,
  label,
  primary,
  destructive,
  disabled,
  onPress,
}: {
  sf: Parameters<typeof Icon>[0]['sf']
  md: Parameters<typeof Icon>[0]['md']
  label: string
  primary?: boolean
  destructive?: boolean
  disabled?: boolean
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      className={`flex-row items-center gap-1.5 rounded-full px-3.5 py-2 ${
        primary ? 'bg-primary' : destructive ? 'bg-destructive/12' : 'bg-secondary'
      } ${disabled ? 'opacity-40' : 'active:opacity-75'}`}
    >
      <Icon
        sf={sf}
        md={md}
        size={13}
        color={primary ? 'primary-foreground' : destructive ? 'destructive' : 'foreground'}
      />
      <Text
        className={`text-[13px] font-medium ${
          primary ? 'text-primary-foreground' : destructive ? 'text-destructive' : 'text-foreground'
        }`}
      >
        {label}
      </Text>
    </Pressable>
  )
}

/** Git worktree visual diff modal reusing mobile's `DiffView` with per-file selection & selective Apply. */
function WorkerDiffModal({ worker, onClose }: { worker: Agent; onClose: () => void }) {
  useZh()
  const insets = useSafeAreaInsets()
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
      <View className="flex-1 bg-background" style={{ paddingBottom: Math.max(insets.bottom, 12) }}>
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
            {/* Per-file selection strip */}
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
          </>
        )}
      </View>
    </Modal>
  )
}

/** Non-git `isolated-dir` artifacts browser + inline text preview + selective Copy modal. */
function WorkerArtifactsModal({ worker, onClose }: { worker: Agent; onClose: () => void }) {
  useZh()
  const c = useColors()
  const insets = useSafeAreaInsets()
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

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View className="flex-1 bg-background" style={{ paddingBottom: Math.max(insets.bottom, 12) }}>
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
          </>
        )}
      </View>
    </Modal>
  )
}
