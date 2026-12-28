import { MenuView } from '@react-native-menu/menu'
import * as Clipboard from 'expo-clipboard'
import { router } from 'expo-router'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
} from 'react-native'
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withDelay,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated'
import { isImageName, onlyPictureNames, type RewindMode, rewindModes, sentSegments } from '@aries/core/conversation'
import { nativeOrigin, workerOrigin } from '@aries/core/subagents'
import { isOrchToolFailed } from '@aries/core/turnSubagents'
import {
  describe,
  formatTurnMeta,
  isBottomTurnDuration,
  isOrchestrationTool,
  isTrivialTurn,
  lastTurnStart,
  linesOf,
  liveTurnKey,
  made,
  resolveLiveTurnStart,
  type Row,
  sameSlice,
  sameTurnMeta,
  shortCount,
  shortPath,
  summarize,
  summarizeOrchRun,
  targetShown,
  tokensIn,
  turnArtifacts,
  type TurnDurationPlacement,
  turnHumanStartedAt,
  type TurnMeta,
  turnStartedAt,
  workChanges,
  workTally,
} from '@aries/core/fold'
import type { ArtifactItem } from '@aries/core/fold'
import { shortPullRequestLabel, splitPullRequestLinks } from '@aries/core/github'
import { formatModelDisplay } from '@aries/core/mentions'
import { type Agent, isRunning, isSupervisedWorker, providerFamily } from '@aries/core/model'
import {
  chatTime,
  compactionLabels,
  CONTEXT_MARK,
  elapsed,
  elapsedLive,
  gist,
  type Note,
  type QuotedContext,
  referredNames,
  retryWords,
  splitConversationMentions,
  splitNotes,
  splitQuotes,
  workingLabel,
} from '@aries/core/text'
import { type Compaction, type Item, parseOrchestrationDelivery } from '@aries/core/timeline'
import { nowDoing, toolVerb } from '@aries/core/tools'
import { chipName } from '@/components/ChipInput'
import { Icon, type IconProps } from '@/components/Icon'
import { Image } from 'expo-image'
import { Markdown } from '@/components/Markdown'
import { openFile } from '@/features/files/open'
import { ProviderMark } from '@/components/ProviderMark'
import { WorkingMark } from '@/components/WorkingMark'
import { subscribeTick } from '@/features/orchestration/activity'
import { ProviderStack } from '@/features/orchestration/ProviderStack'
import {
  cachedDeliveryCandidates,
  cachedLatestAgentIdByTitle,
  conciseReplyExcerpt,
  type DeliveryStatus,
  matchDeliveredWorker,
  parseDeliveryMessage,
} from '@/features/orchestration/helpers'
import { useTextScale } from '@/features/settings/store'
import { useMessagePictures } from './pictures'
import { PictureViewer } from '@/components/PictureViewer'
import { session, useApp, useAppActive } from '@/lib/app'
import { useScreenFocused } from '@/lib/focus'
import { isZh, t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { describeOrchestrationTool, orchestrationToolWorkerId } from '@aries/core/orchTool'
import { rewind, useChat } from './store'
import { sameNumbers } from './timelineRows'

type Tool = Extract<Item, { kind: 'tool' }>

const GLYPHS: Record<string, Pick<IconProps, 'sf' | 'md'>> = {
  shell: { sf: 'terminal', md: 'terminal' },
  read: { sf: 'doc.text', md: 'description' },
  edit: { sf: 'pencil', md: 'edit' },
  write: { sf: 'square.and.pencil', md: 'edit-note' },
  search: { sf: 'magnifyingglass', md: 'search' },
  fetch: { sf: 'globe', md: 'public' },
  sub_agent: { sf: 'person.2', md: 'smart-toy' },
  workflow: { sf: 'arrow.triangle.branch', md: 'account-tree' },
  plan: { sf: 'checklist', md: 'checklist' },
  thinking: { sf: 'brain', md: 'psychology' },
  computer: { sf: 'desktopcomputer', md: 'computer' },
}

export function ToolGlyph({ kind, name = '', size = 14 }: { kind: string; name?: string; size?: number }) {
  const g =
    GLYPHS[kind] ?? (name.toLowerCase().includes('todo') ? GLYPHS.plan : { sf: 'wrench.and.screwdriver', md: 'build' })
  return <Icon {...g} size={size} color="faint" />
}

export function Lines({ added, removed }: { added: number; removed: number }) {
  if (added + removed === 0) return null
  return (
    <View className="flex-row gap-1">
      {added > 0 && <Text className="font-mono text-xs text-success">+{added}</Text>}
      {removed > 0 && <Text className="font-mono text-xs text-destructive">−{removed}</Text>}
    </View>
  )
}

export function choose(
  title: string | undefined,
  options: { label: string; destructive?: boolean; run: () => void }[],
): void {
  if (Platform.OS === 'ios') {
    const labels = [...options.map((o) => o.label), t('Cancel')]
    const destructive = options.flatMap((o, i) => (o.destructive ? [i] : []))
    ActionSheetIOS.showActionSheetWithOptions(
      { title, options: labels, cancelButtonIndex: labels.length - 1, destructiveButtonIndex: destructive },
      (i) => options[i]?.run(),
    )
    return
  }
  chooseOnAndroid(title, options)
}

function chooseOnAndroid(title: string | undefined, options: { label: string; run: () => void }[]): void {
  const last = options.length <= 2
  const page = last ? options : options.slice(0, 2)
  Alert.alert(
    title ?? '',
    undefined,
    [
      ...page.map((o) => ({ text: o.label, onPress: o.run })),
      last
        ? { text: t('Cancel'), style: 'cancel' as const }
        : { text: t('More'), onPress: () => chooseOnAndroid(title, options.slice(2)) },
    ],
    { cancelable: true },
  )
}

const REWIND_LABELS: Record<RewindMode, string> = {
  conversation: 'Rewind conversation to here',
  files: 'Rewind files to here',
  both: 'Rewind conversation and files',
}

function deliveryStatusStyle(status?: DeliveryStatus): { label: string; bg: string; text: string } | null {
  if (status === 'completed') return { label: t('Completed'), bg: 'bg-success/15', text: 'text-success' }
  if (status === 'interrupted') return { label: t('Interrupted'), bg: 'bg-warning/15', text: 'text-warning' }
  if (status === 'failed') return { label: t('Failed'), bg: 'bg-destructive/15', text: 'text-destructive' }
  if (status === 'canceled') return { label: t('Stopped'), bg: 'bg-secondary', text: 'text-muted-foreground' }
  return null
}

function DeliveryExcerpt({ workerId }: { workerId: string }) {
  const items = useApp((s) => s.timelines[workerId]?.items)
  const excerpt = useMemo(() => {
    if (!items) return ''
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i]
      if (it.kind === 'assistant' && it.text.trim()) return conciseReplyExcerpt(it.text, 150)
    }
    return ''
  }, [items])
  if (!excerpt) return null
  return (
    <Text className="text-xs leading-[18px] text-muted-foreground" numberOfLines={2}>
      {excerpt}
    </Text>
  )
}

function OrchestrationDeliveryRow({
  item,
  parentAgent,
}: {
  item: Extract<Item, { kind: 'user' }>
  parentAgent: Agent
}) {
  const providers = useApp((s) => s.providers)
  const workers = useApp((s) => cachedDeliveryCandidates(s.agents, parentAgent.id))
  const [expanded, setExpanded] = useState(false)

  const parsed = useMemo(() => {
    const structured = item.orchestration?.workers?.length ? parseOrchestrationDelivery(item) : []
    if (structured.length > 0) {
      const toStatus = (s?: string): DeliveryStatus | undefined =>
        s === 'completed' || s === 'interrupted' || s === 'failed' || s === 'canceled' ? s : undefined
      const entries = structured.map((w) => ({
        workerId: w.workerId || undefined,
        label: w.label,
        provider: w.provider,
        model: w.model,
        status: toStatus(w.status),
      }))
      return {
        kind: entries.length === 1 ? ('single' as const) : ('multi' as const),
        count: entries.length,
        entries,
        extraText: '',
      }
    }
    return parseDeliveryMessage(item.text)
  }, [item])

  const resolveWorker = (entry: { workerId?: string; label: string; provider?: string; model?: string }) => {
    if (entry.workerId) {
      const direct = workers.find((w) => w.id === entry.workerId && !w.archived)
      if (direct) return direct
    }
    return matchDeliveredWorker(entry, workers, item.at)
  }

  const openWorker = (workerId: string) =>
    router.push({ pathname: '/worker', params: { parentId: parentAgent.id, workerId } })

  if (parsed.kind === 'single' && parsed.entries[0]) {
    const entry = parsed.entries[0]
    const matched = resolveWorker(entry)
    const providerId = matched?.provider || entry.provider
    const fam = providerId ? providerFamily(providerId, providers) : ''
    const origin = workerOrigin(
      {
        provider: providerId || '',
        lineage: matched?.lineage,
      },
      parentAgent.provider,
    )
    const badge = deliveryStatusStyle(entry.status)
    const diff = matched?.lineage?.diffStat
    const artifacts = matched?.lineage?.artifacts ?? []
    const metaParts = [
      providerId ? formatModelDisplay(providerId, matched?.model || entry.model, providers) : '',
      diff && (diff.additions > 0 || diff.deletions > 0)
        ? `+${diff.additions} −${diff.deletions}${diff.files.length > 0 ? ` · ${tf(diff.files.length === 1 ? '{} file' : '{} files', diff.files.length)}` : ''}`
        : '',
      matched?.lineage?.isolation === 'isolated-dir' && artifacts.length > 0
        ? tf(artifacts.length === 1 ? '{} file' : '{} files', artifacts.length)
        : '',
      matched?.lineage?.appliedAt ? t('Applied') : '',
    ].filter(Boolean)

    const canExpand = !matched && !!parsed.extraText
    return (
      <View className="my-1.5">
        <Pressable
          onPress={matched ? () => openWorker(matched.id) : canExpand ? () => setExpanded((was) => !was) : undefined}
          className="gap-1.5 rounded-2xl border border-border bg-card px-3.5 py-2.5 active:bg-accent"
        >
          <View className="flex-row items-center gap-2">
            {providerId ? (
              <ProviderMark family={fam} provider={providerId} size={15} />
            ) : (
              <Icon sf="person.2.fill" md="groups" size={14} color="primary" />
            )}
            <Text className="shrink text-[13.5px] font-semibold text-foreground" numberOfLines={1}>
              {entry.label || t('Worker results delivered')}
            </Text>
            {origin.badge && (
              <View className="rounded border border-border px-1.5 py-0.5">
                <Text className="text-[10px] text-muted-foreground">{t(origin.badge)}</Text>
              </View>
            )}
            <View className="flex-1" />
            {badge && (
              <View className={`rounded-full px-2 py-0.5 ${badge.bg}`}>
                <Text className={`text-[10.5px] font-semibold ${badge.text}`}>{badge.label}</Text>
              </View>
            )}
          </View>
          {!!matched && <DeliveryExcerpt workerId={matched.id} />}
          {(metaParts.length > 0 || matched || canExpand) && (
            <View className="flex-row items-center justify-between gap-2 pt-0.5">
              <Text
                className="min-w-0 flex-1 text-[11.5px] text-faint"
                numberOfLines={1}
                style={{ fontVariant: ['tabular-nums'] }}
              >
                {metaParts.join(' · ')}
              </Text>
              {matched ? (
                <View className="flex-row items-center gap-0.5">
                  <Text className="text-xs font-medium text-primary">{t('View details')}</Text>
                  <Icon sf="chevron.right" md="chevron-right" size={11} color="primary" />
                </View>
              ) : canExpand ? (
                <Icon
                  sf={expanded ? 'chevron.down' : 'chevron.right'}
                  md={expanded ? 'expand-more' : 'chevron-right'}
                  size={11}
                  color="faint"
                />
              ) : null}
            </View>
          )}
        </Pressable>
        {expanded && canExpand && (
          <View className="mt-1 rounded-2xl border border-border bg-secondary/60 px-3.5 py-2.5">
            <Markdown text={parsed.extraText} />
          </View>
        )}
      </View>
    )
  }

  if (parsed.kind === 'multi' && parsed.entries.length > 0) {
    const providerIds = parsed.entries.map((e) => e.provider).filter((p): p is string => !!p)
    return (
      <View className="my-1.5 overflow-hidden rounded-2xl border border-border bg-card">
        <View className="flex-row items-center gap-2 px-3.5 py-2.5">
          {providerIds.length > 0 ? (
            <ProviderStack providerIds={providerIds} size={14} ringClass="border-card" />
          ) : (
            <Icon sf="person.2.fill" md="groups" size={14} color="primary" />
          )}
          <Text className="min-w-0 flex-1 text-[13px] font-semibold text-foreground" numberOfLines={1}>
            {tf('{} worker results delivered', parsed.count ?? parsed.entries.length)}
          </Text>
        </View>
        {parsed.entries.map((entry, idx) => {
          const matched = resolveWorker(entry)
          const providerId = matched?.provider || entry.provider
          const fam = providerId ? providerFamily(providerId, providers) : ''
          const badge = deliveryStatusStyle(entry.status)
          const diff = matched?.lineage?.diffStat
          return (
            <Pressable
              key={`${entry.label}:${idx}`}
              onPress={matched ? () => openWorker(matched.id) : undefined}
              disabled={!matched}
              className="flex-row items-center gap-2 border-t border-border px-3.5 py-2 active:bg-accent"
            >
              {providerId && <ProviderMark family={fam} provider={providerId} size={14} />}
              <View className="min-w-0 flex-1">
                <Text className="text-xs font-medium text-foreground" numberOfLines={1}>
                  {entry.label}
                </Text>
                {diff && (diff.additions > 0 || diff.deletions > 0) && (
                  <Text className="text-[11px] text-faint" style={{ fontVariant: ['tabular-nums'] }}>
                    +{diff.additions} −{diff.deletions}
                  </Text>
                )}
              </View>
              {badge && (
                <View className={`rounded-full px-2 py-0.5 ${badge.bg}`}>
                  <Text className={`text-[10px] font-semibold ${badge.text}`}>{badge.label}</Text>
                </View>
              )}
              {matched && <Icon sf="chevron.right" md="chevron-right" size={11} color="faint" />}
            </Pressable>
          )
        })}
      </View>
    )
  }

  const headline = parsed.entries[0]?.label || t('Worker results delivered')
  const hasMore = !!parsed.extraText
  return (
    <View className="my-1.5">
      <Pressable
        onPress={hasMore ? () => setExpanded((was) => !was) : undefined}
        className="flex-row items-center gap-2 rounded-2xl border border-border bg-card px-3.5 py-2.5 active:opacity-80"
      >
        <Icon sf="person.2.fill" md="groups" size={14} color="primary" />
        <Text className="min-w-0 flex-1 text-xs font-medium text-foreground" numberOfLines={1}>
          {headline}
        </Text>
        {hasMore && (
          <Icon
            sf={expanded ? 'chevron.down' : 'chevron.right'}
            md={expanded ? 'expand-more' : 'chevron-right'}
            size={11}
            color="faint"
          />
        )}
      </Pressable>
      {expanded && hasMore && (
        <View className="mt-1 rounded-2xl border border-border bg-secondary/60 px-3.5 py-2.5">
          <Markdown text={parsed.extraText} />
        </View>
      )}
    </View>
  )
}

function SentQuotesMobile({ quotes }: { quotes: readonly QuotedContext[] }) {
  const providers = useApp((s) => s.providers)
  const [open, setOpen] = useState(false)
  useZh()
  if (!quotes.length) return null
  const first = quotes[0]
  const label = quotes.length === 1 ? `${t('Quoted')} · ${first.source}` : tf('{} quotes', quotes.length)
  return (
    <View className="max-w-[85%] items-end gap-1.5">
      <Pressable
        onPress={() => setOpen((v) => !v)}
        className="flex-row items-center gap-1.5 rounded-xl border border-border bg-secondary/70 px-2.5 py-1.5 active:bg-accent"
      >
        {first.provider ? (
          <ProviderMark family={providerFamily(first.provider, providers)} provider={first.provider} size={13} />
        ) : (
          <Icon sf="text.quote" md="format-quote" size={12} color="muted-foreground" />
        )}
        <Text className="shrink text-xs font-medium text-foreground" numberOfLines={1}>
          {label}
        </Text>
        <Icon
          sf={open ? 'chevron.down' : 'chevron.right'}
          md={open ? 'expand-more' : 'chevron-right'}
          size={10}
          color="muted-foreground"
        />
      </Pressable>
      {open && (
        <View className="w-full gap-1.5">
          {quotes.map((q, i) => {
            const modelDisplay = q.provider ? formatModelDisplay(q.provider, q.model, providers) : q.model || ''
            return (
              <View key={`${q.source}-${i}`} className="gap-1 rounded-xl border border-border bg-card px-3 py-2">
                <View className="flex-row items-center gap-1.5">
                  {q.provider ? (
                    <ProviderMark family={providerFamily(q.provider, providers)} provider={q.provider} size={12} />
                  ) : (
                    <Icon sf="text.quote" md="format-quote" size={11} color="muted-foreground" />
                  )}
                  <Text className="shrink text-xs font-medium text-foreground" numberOfLines={1}>
                    {q.source}
                  </Text>
                  {!!modelDisplay && (
                    <Text className="shrink text-[11px] text-muted-foreground" numberOfLines={1}>
                      · {modelDisplay}
                    </Text>
                  )}
                </View>
                <View className="border-l-2 border-border pl-2">
                  <Text className="text-xs leading-[18px] text-muted-foreground">{q.text}</Text>
                </View>
              </View>
            )
          })}
        </View>
      )}
    </View>
  )
}

function SentNotesMobile({ notes }: { notes: readonly Note[] }) {
  const [open, setOpen] = useState(false)
  useZh()
  if (!notes.length) return null
  const label = notes.length === 1 ? t('1 note') : tf('{} notes', notes.length)
  return (
    <View className="max-w-[85%] items-end gap-1.5">
      <Pressable
        onPress={() => setOpen((v) => !v)}
        className="flex-row items-center gap-1.5 rounded-xl border border-border bg-secondary/70 px-2.5 py-1.5 active:bg-accent"
      >
        <Icon sf="text.bubble" md="comment" size={12} color="muted-foreground" />
        <Text className="shrink text-xs font-medium text-foreground" numberOfLines={1}>
          {label}
        </Text>
        <Icon
          sf={open ? 'chevron.down' : 'chevron.right'}
          md={open ? 'expand-more' : 'chevron-right'}
          size={10}
          color="muted-foreground"
        />
      </Pressable>
      {open && (
        <View className="w-full gap-1.5">
          {notes.map((n, i) => (
            <View key={i} className="gap-1 rounded-xl border border-border bg-card px-3 py-2">
              <View className="border-l-2 border-border pl-2">
                <Text className="text-xs leading-[18px] text-muted-foreground" numberOfLines={3}>
                  {n.quote}
                </Text>
              </View>
              {!!n.comment && <Text className="text-xs leading-[18px] text-foreground">{n.comment}</Text>}
            </View>
          ))}
        </View>
      )}
    </View>
  )
}

function ContinuesAt({ agentId }: { agentId: string }) {
  const at = useApp((s) => s.agents[agentId]?.continueAt)
  if (!at) return null
  return (
    <View className="mb-1 flex-row items-center gap-2 px-3 py-1">
      <Icon sf="clock" md="schedule" size={14} color="muted-foreground" />
      <Text className="flex-1 text-xs text-muted-foreground">
        {tf('Continues by itself at {}', chatTime(at, undefined, isZh()))}
      </Text>
      <Pressable accessibilityRole="button" hitSlop={8} onPress={() => session()?.cancelContinue(agentId)}>
        <Text className="text-xs font-medium text-primary">{t("Don't continue")}</Text>
      </Pressable>
    </View>
  )
}

function PeerMessageCard({
  item,
  agentId,
  onAttach,
}: {
  item: Extract<Item, { kind: 'user' }>
  agentId: string
  onAttach: (text: string) => void
}) {
  const fromId = item.from?.agentId
  const fromAgent = useApp((s) => (fromId ? s.agents[fromId] : undefined))
  const providers = useApp((s) => s.providers)
  const provider = item.from?.provider ?? fromAgent?.provider
  const providerLabel = provider ? (providers.find((p) => p.id === provider)?.label ?? provider) : undefined
  const fam = provider ? providerFamily(provider, providers) : ''
  const senderTitle = item.from?.title || fromAgent?.title || t('another conversation')
  const canOpen = !!fromId && !!fromAgent && !fromAgent.archived
  const contextAt = item.text.indexOf(CONTEXT_MARK)
  const body = (contextAt >= 0 ? item.text.slice(0, contextAt) : item.text).trim()
  const actions: Record<string, () => void> = {
    copy: () => void Clipboard.setStringAsync(body || item.text).then(() => notify('Copied')),
    attach: () => onAttach(body || item.text),
  }
  const menuActions = [
    { id: 'copy', title: t('Copy'), image: 'doc.on.doc' },
    { id: 'attach', title: t('Attach as context'), image: 'text.quote' },
  ]
  const headerInner = (
    <>
      {provider ? (
        <ProviderMark family={fam} provider={provider} size={14} />
      ) : (
        <Icon sf="bubble.left.and.bubble.right" md="forum" size={14} color="primary" />
      )}
      <Text className="min-w-0 flex-1 text-xs font-semibold text-foreground" numberOfLines={1}>
        {tf('Message from {}', senderTitle)}
      </Text>
      {!!providerLabel && (
        <View className="rounded-full border border-border bg-background px-2 py-0.5">
          <Text className="text-[10.5px] font-medium text-muted-foreground">{providerLabel}</Text>
        </View>
      )}
      {canOpen && <Icon sf="chevron.right" md="chevron-right" size={11} color="faint" />}
    </>
  )
  return (
    <View className="my-1.5 overflow-hidden rounded-2xl border border-border bg-card">
      {canOpen ? (
        <Pressable
          onPress={() => router.push({ pathname: '/chat/[agentId]', params: { agentId: fromId } })}
          className="flex-row items-center gap-2 border-b border-border/70 bg-secondary/50 px-3.5 py-2 active:bg-accent"
        >
          {headerInner}
        </Pressable>
      ) : (
        <View className="flex-row items-center gap-2 border-b border-border/70 bg-secondary/50 px-3.5 py-2">
          {headerInner}
        </View>
      )}
      {!!body && (
        <MenuView
          shouldOpenOnLongPress
          actions={menuActions}
          onPressAction={({ nativeEvent }) => actions[nativeEvent.event]?.()}
        >
          <View className="px-3.5 py-2.5">
            <Markdown text={body} agentId={agentId} />
          </View>
        </MenuView>
      )}
    </View>
  )
}

function UserBubble({
  item,
  agent,
  onAttach,
}: {
  item: Extract<Item, { kind: 'user' }>
  agent: Agent
  onAttach: (text: string) => void
}) {
  const pictures = useMessagePictures(agent.id, item.messageId, item.images?.length ?? 0)
  const [shown, setShown] = useState<string | null>(null)
  const [notes, afterNotes] = splitNotes(item.text)
  const [quotes, afterQuotes] = splitQuotes(afterNotes)
  const contextAt = afterQuotes.indexOf(CONTEXT_MARK)
  const plainText = contextAt >= 0 ? afterQuotes.slice(0, contextAt).trimEnd() : afterQuotes
  const referred = referredNames(afterQuotes)
  const words = pictures.length && onlyPictureNames(plainText, item.images ?? []) ? '' : plainText
  const parts = sentSegments(words)
  const named = parts.filter((p) => 'chip' in p && isImageName(p.chip)).length
  const above = pictures.slice(named)
  let picture = 0
  const scale = useTextScale()
  const actions: Record<string, () => void> = {
    copy: () => void Clipboard.setStringAsync(item.text).then(() => notify('Copied')),
    attach: () => onAttach(item.text),
  }
  const modes = item.messageId ? rewindModes(agent.provider) : []
  for (const mode of modes) actions[`rewind:${mode}`] = () => void rewind(agent.id, item.messageId!, mode)
  const menuActions = [
    { id: 'copy', title: t('Copy'), image: 'doc.on.doc' },
    { id: 'attach', title: t('Attach as context'), image: 'text.quote' },
    ...modes.map((mode) => ({
      id: `rewind:${mode}`,
      title: t(REWIND_LABELS[mode]),
      image: 'arrow.uturn.backward',
      attributes: { destructive: true },
    })),
  ]
  const hasBody = !!words.trim()
  const hasMeta = notes.length > 0 || quotes.length > 0
  return (
    <View className="items-end gap-1.5 py-2">
      {item.from && (
        <Text className="max-w-[85%] text-xs text-muted-foreground" numberOfLines={1}>
          {tf('From 《{}》', item.from.title || t('another conversation'))}
        </Text>
      )}
      {hasMeta &&
        (hasBody ? (
          <>
            {notes.length > 0 && <SentNotesMobile notes={notes} />}
            {quotes.length > 0 && <SentQuotesMobile quotes={quotes} />}
          </>
        ) : (
          <MenuView
            shouldOpenOnLongPress
            style={{ maxWidth: '85%' }}
            actions={menuActions}
            onPressAction={({ nativeEvent }) => actions[nativeEvent.event]?.()}
          >
            <View className="items-end gap-1.5">
              {notes.length > 0 && <SentNotesMobile notes={notes} />}
              {quotes.length > 0 && <SentQuotesMobile quotes={quotes} />}
            </View>
          </MenuView>
        ))}
      {above.length > 0 && (
        <View className="max-w-[85%] flex-row flex-wrap justify-end gap-1.5">
          {above.map((uri) => (
            <Pressable key={uri} onPress={() => setShown(uri)} accessibilityRole="imagebutton">
              <Image source={{ uri }} style={{ width: 120, height: 120, borderRadius: 14 }} contentFit="cover" />
            </Pressable>
          ))}
        </View>
      )}
      <PictureViewer uri={shown} onClose={() => setShown(null)} />
      {hasBody && (
        <MenuView
          shouldOpenOnLongPress
          style={{ maxWidth: '85%' }}
          actions={menuActions}
          onPressAction={({ nativeEvent }) => actions[nativeEvent.event]?.()}
        >
          <View className="rounded-[18px] bg-bubble px-4 py-2.5">
            <Text
              className="text-foreground"
              style={{
                fontSize: 16 * scale,
                lineHeight: 24 * scale,
                paddingBottom: 3 * scale,
                marginBottom: -3 * scale,
              }}
            >
              {parts.map((p, i) => {
                if ('text' in p) {
                  return splitPullRequestLinks(p.text).map((part, j) =>
                    'text' in part ? (
                      splitConversationMentions(part.text, referred).map((c, k, pieces) => {
                        if ('text' in c) return c.text
                        const prev = k > 0 ? pieces[k - 1] : j > 0 ? undefined : parts[i - 1]
                        const opens =
                          (k === 0 && j === 0 && !prev) || (!!prev && 'text' in prev && prev.text.endsWith('\n'))
                        return [
                          opens ? '\u200B' : null,
                          <SentConversationChip key={`${i}-${j}-${k}`} name={c.conversation} scale={scale} />,
                        ]
                      })
                    ) : (
                      <Text
                        key={`${i}-${j}`}
                        onPress={() =>
                          router.push({
                            pathname: '/pr',
                            params: {
                              repo: part.pr.repo,
                              number: String(part.pr.number),
                              ...(part.pr.tab ? { tab: part.pr.tab } : {}),
                              url: part.pr.url,
                              agentId: agent.id,
                            },
                          })
                        }
                        className="font-medium text-primary underline"
                      >
                        {shortPullRequestLabel(part.pr.repo, part.pr.number)}
                      </Text>
                    ),
                  )
                }
                const thumb = isImageName(p.chip) ? pictures[picture++] : undefined
                const prev = parts[i - 1]
                const opens = !prev || ('text' in prev && prev.text.endsWith('\n'))
                return [
                  opens ? '\u200B' : null,
                  <SentChip
                    key={i}
                    name={p.chip}
                    thumb={thumb}
                    scale={scale}
                    onOpen={() => thumb && setShown(thumb)}
                  />,
                ]
              })}
            </Text>
          </View>
        </MenuView>
      )}
    </View>
  )
}

export function SentConversationChip({ name, scale }: { name: string; scale: number }) {
  const agentId = useApp((s) => cachedLatestAgentIdByTitle(s.agents, name))
  const chip = (
    <View
      className="flex-row items-center rounded-md border border-foreground/15 bg-foreground/[0.06]"
      style={{
        height: 20 * scale,
        gap: 4,
        paddingLeft: 5,
        paddingRight: 7,
        marginHorizontal: 1,
        maxWidth: 240 * scale,
        transform: [{ translateY: 4 * scale }],
      }}
    >
      <Icon sf="bubble.left.and.bubble.right" md="forum" size={11 * scale} color="muted-foreground" />
      <Text className="shrink font-medium text-foreground" style={{ fontSize: 12.5 * scale }} numberOfLines={1}>
        {name}
      </Text>
    </View>
  )
  if (!agentId) return chip
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/chat/[agentId]', params: { agentId } })}
      accessibilityRole="link"
      accessibilityLabel={name}
    >
      {chip}
    </Pressable>
  )
}

export function SentChip({
  name,
  thumb,
  scale,
  onOpen,
}: {
  name: string
  thumb?: string
  scale: number
  onOpen: () => void
}) {
  const chip = (
    <View
      className="flex-row items-center rounded-md border border-primary/35 bg-background"
      style={{
        height: 20 * scale,
        gap: 5,
        paddingLeft: thumb ? 3 : 5,
        paddingRight: 7,
        marginHorizontal: 1,
        transform: [{ translateY: 4 * scale }],
      }}
    >
      {thumb ? (
        <Image
          source={{ uri: thumb }}
          style={{ width: 16 * scale, height: 16 * scale, borderRadius: 3 }}
          contentFit="cover"
        />
      ) : (
        <Icon
          sf={isImageName(name) ? 'photo' : 'doc'}
          md={isImageName(name) ? 'image' : 'description'}
          size={12 * scale}
          color="muted-foreground"
        />
      )}
      <Text className="text-foreground" style={{ fontSize: 12.5 * scale }} numberOfLines={1}>
        {chipName(name)}
      </Text>
    </View>
  )
  if (!thumb) return chip
  return (
    <Pressable onPress={onOpen} accessibilityRole="imagebutton" accessibilityLabel={name}>
      {chip}
    </Pressable>
  )
}

const TRACE_SHOWN = 60

function TurnTraceModal({
  visible,
  onClose,
  items,
  meta,
}: {
  visible: boolean
  onClose: () => void
  items: Item[]
  meta: TurnMeta
}) {
  if (!visible) return null
  const began = turnStartedAt(items, meta.start, meta.end) ?? NaN
  const [tl] = workTally(items, meta.body, meta.end)
  let written = 0
  const kinds: [string, string, number][] = []
  const steps: { kind: string; verb: string; what: string; when: string }[] = []
  const first = (text: string) => gist(text, false, 90)
  for (let i = meta.body; i < meta.end; i++) {
    const item = items[i]
    if (!item) continue
    if (item.kind === 'reasoning') {
      written += tokensIn(item.text)
      steps.push({ kind: 'thinking', verb: t('Thinking'), what: first(item.text), when: '' })
    } else if (item.kind === 'assistant') {
      written += tokensIn(item.text)
      const to = Date.parse(item.at ?? '')
      const s = Number.isFinite(began) && Number.isFinite(to) && to >= began ? Math.floor((to - began) / 1000) : -1
      steps.push({
        kind: 'said',
        verb: i === meta.reply ? t('Replied') : t('Said'),
        what: first(item.text),
        when: s >= 0 ? `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '',
      })
    } else if (item.kind === 'tool') {
      const verb = toolVerb(item.detailType, item.name)
      const had = kinds.find((k) => k[0] === item.detailType)
      if (had) had[2]++
      else kinds.push([item.detailType, verb, 1])
      steps.push({ kind: item.detailType, verb, what: targetShown(item.detailType, item.summary), when: '' })
    } else if (item.kind === 'error') {
      steps.push({ kind: 'failed', verb: t('Failed'), what: '', when: '' })
    }
  }
  const timed = steps.some((s) => s.when)
  const summary = formatTurnMeta(meta, isZh())
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View className="flex-1 justify-end">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('Close')}
          className="absolute inset-0 bg-black/45"
          onPress={onClose}
        />
        <View className="max-h-[75%] rounded-t-3xl border-t border-border bg-card px-4 pt-3.5 pb-7">
          <View className="mb-2.5 flex-row items-center gap-2">
            <Text className="text-sm font-semibold text-foreground">{t('This turn')}</Text>
            <View className="flex-1" />
            {!!summary && <Text className="text-xs text-muted-foreground tabular-nums">{summary}</Text>}
            {written > 0 && <Text className="font-mono text-xs text-faint">↓{shortCount(written)}</Text>}
            <Pressable
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel={t('Close')}
              className="ml-1 rounded-full p-1 active:opacity-60"
            >
              <Icon sf="xmark" md="close" size={14} color="muted-foreground" />
            </Pressable>
          </View>
          {(kinds.length > 0 || tl.failed > 0) && (
            <View className="mb-2.5 flex-row flex-wrap gap-1.5">
              {kinds.map(([kind, verb, n]) => (
                <View key={kind} className="flex-row items-center gap-1 rounded-full bg-secondary px-2 py-0.5">
                  <ToolGlyph kind={kind} />
                  <Text className="text-xs text-muted-foreground">
                    {verb} ×{n}
                  </Text>
                </View>
              ))}
              {tl.failed > 0 && (
                <View className="flex-row items-center px-1 py-0.5">
                  <Text className="text-xs text-faint">{tf('{} failed', tl.failed)}</Text>
                </View>
              )}
            </View>
          )}
          <View className="mb-2 h-px bg-border" />
          <ScrollView className="max-h-96" contentContainerClassName="gap-1.5 pb-2">
            {steps.slice(0, TRACE_SHOWN).map((s, i) => (
              <View key={i} className="flex-row items-center gap-2 py-0.5">
                {timed && <Text className="w-10 font-mono text-xs text-faint tabular-nums">{s.when}</Text>}
                <ToolGlyph kind={s.kind} />
                <Text className="text-xs text-muted-foreground">{s.verb}</Text>
                <Text
                  className={`min-w-0 flex-1 text-xs text-faint ${['shell', 'read', 'edit', 'write'].includes(s.kind) ? 'font-mono' : ''}`}
                  numberOfLines={1}
                >
                  {s.what}
                </Text>
              </View>
            ))}
            {steps.length > TRACE_SHOWN && (
              <Text className="pt-1 text-xs text-faint">{tf('{} more', steps.length - TRACE_SHOWN)}</Text>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
  )
}

function Reply({
  text,
  streaming,
  items,
  turnMeta,
  footer,
  footerAlign = 'left',
  agentId,
  onAttach,
}: {
  text: string
  streaming: boolean
  items: Item[]
  turnMeta?: TurnMeta
  footer?: string
  footerAlign?: 'left' | 'right'
  agentId: string
  onAttach: (text: string) => void
}) {
  const [traceOpen, setTraceOpen] = useState(false)
  const textRef = useRef(text)
  textRef.current = text
  const attachLabel = t('Attach as context')
  const traceMenuLabel =
    turnMeta && (turnMeta.took !== undefined || turnMeta.hasWork)
      ? turnMeta.took !== undefined
        ? `${t('This turn')} · ${elapsed(turnMeta.took)}`
        : t('This turn')
      : ''
  const menu = useMemo(
    () => [
      {
        text: attachLabel,
        icon: 'text.quote',
        onPress: ({ text: picked }: { text: string }) => onAttach(picked.trim() || textRef.current),
      },
      ...(traceMenuLabel
        ? [
            {
              text: traceMenuLabel,
              icon: 'clock',
              onPress: () => setTraceOpen(true),
            },
          ]
        : []),
    ],
    [onAttach, attachLabel, traceMenuLabel],
  )
  return (
    <View className="py-1.5">
      <Markdown text={text} streaming={streaming} menu={menu} agentId={agentId} />
      {!!footer && !streaming && turnMeta && (
        <View className={`mt-1 flex-row ${footerAlign === 'right' ? 'justify-end' : 'justify-start'}`}>
          <Pressable
            onPress={() => setTraceOpen(true)}
            accessibilityRole="button"
            accessibilityLabel={footer}
            className="flex-row items-center gap-1 py-0.5 active:opacity-60"
          >
            <Text className="text-xs text-faint tabular-nums">{footer}</Text>
            <Icon sf="chevron.down" md="expand-more" size={10} color="faint" />
          </Pressable>
        </View>
      )}
      {turnMeta && (
        <TurnTraceModal visible={traceOpen} onClose={() => setTraceOpen(false)} items={items} meta={turnMeta} />
      )}
    </View>
  )
}

function TurnMetaLine({
  clockScope,
  runHint,
  items,
  meta,
  placement,
}: {
  clockScope: string
  runHint?: string
  items: Item[]
  meta: TurnMeta
  placement: TurnDurationPlacement
}) {
  const [traceOpen, setTraceOpen] = useState(false)
  const [, tick] = useState(0)
  useEffect(() => {
    if (!meta.live) return
    return subscribeTick(() => tick((n) => n + 1))
  }, [meta.live])
  const alignRight = placement === 'top-right' || placement === 'bottom-right'
  const now = Date.now()
  const liveSecs = meta.live
    ? Math.max(
        0,
        Math.floor(
          (now -
            resolveLiveTurnStart(
              clockScope,
              liveTurnKey(items, meta.start),
              turnHumanStartedAt(items, meta.start),
              turnStartedAt(items, meta.start, meta.end),
              now,
              runHint,
            )) /
            1000,
        ),
      )
    : 0
  const label = meta.live ? workingLabel(liveSecs, isZh()) : formatTurnMeta(meta, isZh())
  if (!label) return null
  if (meta.live) {
    return <Text className={`py-1 text-xs text-faint tabular-nums ${alignRight ? 'text-right' : ''}`}>{label}</Text>
  }
  return (
    <View className={`flex-row py-1 ${alignRight ? 'justify-end' : 'justify-start'}`}>
      <Pressable
        onPress={() => setTraceOpen(true)}
        accessibilityRole="button"
        accessibilityLabel={label}
        className="flex-row items-center gap-1 active:opacity-60"
      >
        <Text className="text-xs text-faint tabular-nums">{label}</Text>
        <Icon sf="chevron.down" md="expand-more" size={10} color="faint" />
      </Pressable>
      <TurnTraceModal visible={traceOpen} onClose={() => setTraceOpen(false)} items={items} meta={meta} />
    </View>
  )
}

function Thinking({ text, live, grouped }: { text: string; live: boolean; grouped?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <Pressable onPress={() => setOpen(!open)} className={`gap-1 py-1.5 active:opacity-60 ${grouped ? 'pl-6' : ''}`}>
      <View className="flex-row items-center gap-2">
        <ToolGlyph kind="thinking" />
        <Text className={`text-sm ${live ? 'text-foreground' : 'text-muted-foreground'}`}>{t('Thinking')}</Text>
        <Icon
          sf={open ? 'chevron.down' : 'chevron.right'}
          md={open ? 'expand-more' : 'chevron-right'}
          size={11}
          color="faint"
        />
      </View>
      {open && !!text.trim() && <Text className="pl-6 text-sm leading-5 text-muted-foreground">{text.trim()}</Text>}
    </Pressable>
  )
}

function OrchestrationToolCard({
  tool,
  agentId,
  index,
  grouped,
  subId,
}: {
  tool: Tool
  agentId: string
  index: number
  grouped: boolean
  subId?: string
}) {
  const providers = useApp((s) => s.providers)
  const rawWorkerId = useMemo(() => orchestrationToolWorkerId(tool), [tool])
  const targetAgent = useApp((s) => (rawWorkerId ? s.agents[rawWorkerId] : undefined))
  const info = useMemo(
    () => describeOrchestrationTool(tool, providers, targetAgent, t, tf),
    [tool, providers, targetAgent],
  )
  const canOpenWorker = !subId && !!info.workerId && !!targetAgent && !targetAgent.archived
  const fam = info.providerId ? providerFamily(info.providerId, providers) : ''
  const running = tool.status === 'running'
  const failed = isOrchToolFailed(tool)
  const canceled = tool.status === 'canceled'
  const handlePress = () => {
    if (canOpenWorker && info.workerId && targetAgent) {
      if (isSupervisedWorker(targetAgent)) {
        router.push({
          pathname: '/worker',
          params: { parentId: targetAgent.parentId ?? agentId, workerId: info.workerId },
        })
      } else {
        router.push({ pathname: '/chat/[agentId]', params: { agentId: info.workerId } })
      }
      return
    }
    router.push({ pathname: '/tool', params: { agentId, index: String(index), ...(subId ? { subId } : {}) } })
  }
  return (
    <Pressable
      onPress={handlePress}
      className={`my-1 gap-1 rounded-xl border border-border bg-card px-3 py-2 active:bg-accent ${grouped ? 'ml-6' : ''}`}
    >
      <View className="flex-row items-center gap-2">
        {info.providerId ? (
          <ProviderMark family={fam} provider={info.providerId} size={14} />
        ) : (
          <Icon sf="person.2.fill" md="groups" size={14} color="primary" />
        )}
        <Text className="shrink-0 text-xs font-medium text-foreground" numberOfLines={1}>
          {info.label}
        </Text>
        {!!info.summary && (
          <Text className="min-w-0 flex-1 text-xs text-muted-foreground" numberOfLines={1}>
            {info.summary}
          </Text>
        )}
        {!info.summary && <View className="flex-1" />}
        {running ? (
          <WorkingMark size={12} />
        ) : failed ? (
          <Icon sf="exclamationmark.circle.fill" md="error" size={13} color="destructive" />
        ) : canceled ? (
          <Icon sf="minus.circle" md="cancel" size={13} color="muted-foreground" />
        ) : (
          <Icon sf="checkmark.circle" md="check-circle-outline" size={13} color="success" />
        )}
        <Icon sf="chevron.right" md="chevron-right" size={11} color="faint" />
      </View>
      {failed && !!tool.error && (
        <Text className="text-[11px] text-destructive" numberOfLines={2}>
          {tool.error}
        </Text>
      )}
    </Pressable>
  )
}

export function ToolRow({
  tool,
  agentId,
  index,
  grouped,
  subId,
}: {
  tool: Tool
  agentId: string
  index: number
  grouped: boolean
  subId?: string
}) {
  const subs = useChat((s) => (tool.detailType === 'sub_agent' && !subId ? s.subagents[agentId] : undefined))
  const [added, removed] = linesOf(tool)
  const target = tool.summary.trim() ? targetShown(tool.detailType, tool.summary) : ''

  if (tool.detailType === 'sub_agent' && !subId && subs?.length) {
    const prefix = `${tool.callId}:`
    const matches = subs.filter((x) => x.id === tool.callId || x.id.startsWith(prefix))
    if (matches.length > 0) {
      return (
        <View className={`my-1 gap-1 ${grouped ? 'pl-6' : ''}`}>
          {matches.map((sub) => {
            const running = sub.status === 'running'
            const failed = sub.status === 'failed' || tool.status === 'failed'
            const canceled = sub.status === 'canceled'
            const origin = nativeOrigin(sub)
            return (
              <Pressable
                key={sub.id}
                onPress={() => router.push({ pathname: '/subagent', params: { parentId: agentId, id: sub.id } })}
                className="gap-1 rounded-xl border border-border bg-card px-3 py-2 active:bg-accent"
              >
                <View className="flex-row items-center gap-2">
                  <Icon
                    sf={origin.nativeKind === 'swarm' ? 'person.2' : 'cpu'}
                    md={origin.nativeKind === 'swarm' ? 'groups' : 'smart-toy'}
                    size={14}
                    color="muted-foreground"
                  />
                  <Text className="shrink text-xs font-medium text-foreground" numberOfLines={1}>
                    {sub.title}
                  </Text>
                  {origin.badge && (
                    <View className="rounded border border-border px-1.5 py-0.5">
                      <Text className="text-[10px] text-muted-foreground">{t(origin.badge)}</Text>
                    </View>
                  )}
                  <View className="flex-1" />
                  {running ? (
                    <WorkingMark size={12} />
                  ) : failed ? (
                    <Icon sf="exclamationmark.circle.fill" md="error" size={13} color="destructive" />
                  ) : canceled ? (
                    <Icon sf="minus.circle" md="cancel" size={13} color="muted-foreground" />
                  ) : (
                    <Icon sf="checkmark.circle" md="check-circle-outline" size={13} color="success" />
                  )}
                  <Icon sf="chevron.right" md="chevron-right" size={11} color="faint" />
                </View>
                {failed && !!tool.error && (
                  <Text className="text-[11px] text-destructive" numberOfLines={2}>
                    {tool.error}
                  </Text>
                )}
              </Pressable>
            )
          })}
        </View>
      )
    }
  }

  if (isOrchestrationTool(tool)) {
    return <OrchestrationToolCard tool={tool} agentId={agentId} index={index} grouped={grouped} subId={subId} />
  }

  return (
    <Pressable
      onPress={() =>
        router.push({ pathname: '/tool', params: { agentId, index: String(index), ...(subId ? { subId } : {}) } })
      }
      className={`flex-row items-center gap-2 py-1.5 active:opacity-60 ${grouped ? 'pl-6' : ''}`}
    >
      <ToolGlyph kind={tool.detailType} name={tool.name} />
      <Text className="text-sm text-muted-foreground">{toolVerb(tool.detailType, tool.name)}</Text>
      <Text className="flex-1 font-mono text-xs text-faint" numberOfLines={1}>
        {target}
      </Text>
      {tool.status === 'running' ? (
        <Dots />
      ) : isOrchToolFailed(tool) ? (
        <Icon sf="xmark" md="close" size={12} color="destructive" />
      ) : (
        <Lines added={added} removed={removed} />
      )}
    </Pressable>
  )
}

function TodoCard({ item }: { item: Extract<Item, { kind: 'todo' }> }) {
  const done = item.lines.filter((l) => l.done).length
  return (
    <View className="my-1.5 gap-1.5 rounded-2xl border border-border bg-card p-3">
      <Text className="text-xs font-medium text-muted-foreground">{tf('Tasks {} of {}', done, item.lines.length)}</Text>
      {item.lines.map((l, i) => (
        <View key={i} className="flex-row items-start gap-2">
          <Icon
            sf={l.done ? 'checkmark.circle.fill' : 'circle'}
            md={l.done ? 'check-circle' : 'radio-button-unchecked'}
            size={15}
            color={l.done ? 'success' : 'faint'}
          />
          <Text className={`flex-1 text-sm ${l.done ? 'text-faint line-through' : 'text-foreground'}`}>{l.text}</Text>
        </View>
      ))}
    </View>
  )
}

export function Dots() {
  const active = useAppActive()
  const focused = useScreenFocused()
  const still = useReducedMotion()
  const animate = active && focused && !still
  return (
    <View className="flex-row items-center gap-[3px]">
      {[0, 1, 2].map((i) => (
        <Dot key={i} delay={i * 160} animate={animate} still={still} />
      ))}
    </View>
  )
}

function Dot({ delay, animate, still }: { delay: number; animate: boolean; still: boolean }) {
  const o = useSharedValue(0.3)
  useEffect(() => {
    if (!animate) {
      cancelAnimation(o)
      if (still) o.value = 0.6
      return
    }
    o.value = withDelay(
      delay,
      withRepeat(
        withSequence(
          withTiming(1, { duration: 280 }),
          withTiming(0.3, { duration: 280 }),
          withTiming(0.3, { duration: 680 }),
        ),
        -1,
      ),
    )
    return () => cancelAnimation(o)
  }, [o, delay, animate, still])
  const style = useAnimatedStyle(() => ({ opacity: o.value }))
  return <Animated.View style={style} className="size-1 rounded-full bg-primary" />
}

function LiveLine({
  agent,
  clockScope,
  runHint,
  items,
  placement = 'bottom-left',
}: {
  agent: Agent
  clockScope: string
  runHint?: string
  items: Item[]
  placement?: TurnDurationPlacement
}) {
  const showClock = isBottomTurnDuration(placement)
  const clockRight = placement === 'bottom-right'
  const [, tick] = useState(0)
  useEffect(() => {
    if (!showClock) return
    return subscribeTick(() => tick((n) => n + 1))
  }, [showClock])
  const doing = nowDoing(agent, items)
  const now = Date.now()
  const turnStart = lastTurnStart(items)
  const began = resolveLiveTurnStart(
    clockScope,
    liveTurnKey(items, turnStart),
    turnHumanStartedAt(items, turnStart),
    turnStartedAt(items, turnStart, items.length),
    now,
    runHint,
  )
  const secs = Math.max(0, Math.floor((now - began) / 1000))
  const word = !doing.word ? t('Working') : doing.detail.trim() ? `${doing.word} ${doing.detail.trim()}` : doing.word
  return (
    <View className="flex-row items-center gap-2 py-2">
      <WorkingMark />
      <Text
        className={`${clockRight ? 'flex-1' : 'shrink'} text-sm ${agent.pending.length ? 'text-warning' : 'text-muted-foreground'}`}
        numberOfLines={1}
      >
        {word}
      </Text>
      {showClock && <Text className="text-xs text-faint tabular-nums">{elapsedLive(secs)}</Text>}
    </View>
  )
}

function FilesCard({
  title,
  files,
  icon,
  openFrom,
}: {
  title: string
  files: { path: string; added?: number; removed?: number }[]
  icon: Pick<IconProps, 'sf' | 'md'>
  openFrom?: Agent
}) {
  const [open, setOpen] = useState(false)
  const workspaceDir = useApp((s) =>
    openFrom?.workspaceId ? s.workspaces[openFrom.workspaceId]?.directory : undefined,
  )
  const added = files.reduce((n, f) => n + (f.added ?? 0), 0)
  const removed = files.reduce((n, f) => n + (f.removed ?? 0), 0)
  return (
    <View className="my-1.5 overflow-hidden rounded-2xl border border-border bg-card">
      <Pressable
        onPress={() => setOpen((v) => !v)}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        className="flex-row items-center gap-2 px-3 py-2.5 active:bg-accent"
      >
        <Icon {...icon} size={14} color="muted-foreground" />
        <Text className="flex-1 text-xs font-semibold text-foreground" numberOfLines={1}>
          {title}
        </Text>
        <Lines added={added} removed={removed} />
        <Icon
          sf={open ? 'chevron.down' : 'chevron.right'}
          md={open ? 'expand-more' : 'chevron-right'}
          size={11}
          color="faint"
        />
      </Pressable>
      {open &&
        files.map((f) => {
          const line = (
            <>
              <Text className="flex-1 font-mono text-xs text-foreground" numberOfLines={1}>
                {shortPath(f.path)}
              </Text>
              <Lines added={f.added ?? 0} removed={f.removed ?? 0} />
            </>
          )
          if (!openFrom) {
            return (
              <View key={f.path} className="flex-row items-center gap-2 border-t border-border px-3 py-2">
                {line}
              </View>
            )
          }
          return (
            <Pressable
              key={f.path}
              onPress={() =>
                openFile(f.path, {
                  agentId: openFrom.id,
                  workspaceId: openFrom.workspaceId,
                  workspaceDir,
                  cwd: openFrom.cwd,
                })
              }
              accessibilityRole="link"
              accessibilityLabel={f.path}
              className="flex-row items-center gap-2 border-t border-border px-3 py-2 active:bg-accent"
            >
              {line}
              <Icon sf="chevron.right" md="chevron-right" size={11} color="faint" />
            </Pressable>
          )
        })}
    </View>
  )
}

function ArtifactCard({ artifact: a, agent }: { artifact: ArtifactItem; agent: Agent }) {
  const workspaceDir = useApp((s) => (agent.workspaceId ? s.workspaces[agent.workspaceId]?.directory : undefined))
  const name = a.path.split('/').pop() || a.path
  return (
    <Pressable
      onPress={() =>
        openFile(a.path, { agentId: agent.id, workspaceId: agent.workspaceId, workspaceDir, cwd: agent.cwd })
      }
      accessibilityRole="link"
      accessibilityLabel={name}
      className="gap-1.5 rounded-2xl border border-primary/25 bg-primary/5 px-3.5 py-2.5 active:opacity-70"
    >
      <View className="flex-row flex-wrap items-center gap-1.5">
        <Icon sf="sparkles" md="auto-awesome" size={14} color="primary" />
        <Text className="text-sm font-medium text-foreground" numberOfLines={1}>
          {name}
        </Text>
        <View className="rounded-full bg-primary/10 px-2 py-0.5">
          <Text className="text-[10px] font-medium text-primary">{t('Artifact')}</Text>
        </View>
        {a.requestFeedback && (
          <View className="rounded-full bg-primary/15 px-2 py-0.5">
            <Text className="text-[10px] font-semibold text-primary">{t('Feedback requested')}</Text>
          </View>
        )}
      </View>
      {!!a.summary && (
        <Text selectable className="text-xs leading-[18px] text-foreground">
          {a.summary}
        </Text>
      )}
    </Pressable>
  )
}

function CompactionRow({ item }: { item: Compaction }) {
  const [open, setOpen] = useState(false)
  const { title, trigger, change, tokens } = compactionLabels(item)
  const failed = item.status === 'failed'
  const detail = failed ? item.error : change !== tokens ? tokens : ''
  return (
    <View className="my-1 items-center">
      <View className="flex-row items-center gap-2">
        <View className="h-px flex-1 bg-border" />
        <Pressable
          disabled={!detail}
          accessibilityRole={detail ? 'button' : 'text'}
          accessibilityState={detail ? { expanded: open } : undefined}
          hitSlop={6}
          onPress={() => setOpen(!open)}
          className="shrink flex-row flex-wrap items-center justify-center gap-1.5 py-1.5"
        >
          {item.status === 'loading' ? (
            <ActivityIndicator size="small" />
          ) : failed ? (
            <Icon sf="exclamationmark.circle" md="error-outline" size={14} color="destructive" />
          ) : (
            <Icon
              sf="square.stack.3d.up"
              md="layers"
              size={14}
              color={item.status === 'completed' ? 'success' : 'faint'}
            />
          )}
          <Text className={failed ? 'text-xs text-destructive' : 'text-xs font-medium text-muted-foreground'}>
            {title}
          </Text>
          {!!change && <Text className="font-mono text-xs text-foreground">· {change}</Text>}
          {!!trigger && <Text className="text-xs text-faint">· {trigger}</Text>}
          {!!detail && (
            <Icon
              sf={open ? 'chevron.up' : 'chevron.down'}
              md={open ? 'expand-less' : 'expand-more'}
              size={11}
              color="faint"
            />
          )}
        </Pressable>
        <View className="h-px flex-1 bg-border" />
      </View>
      {!!detail && open && (
        <Text selectable className="text-center text-xs text-muted-foreground">
          {detail}
        </Text>
      )}
    </View>
  )
}

function HandoffRow({ item }: { item: Extract<Item, { kind: 'handoff' }> }) {
  const providers = useApp((s) => s.providers)
  return (
    <Text className="py-1.5 text-center text-xs text-muted-foreground">
      {tf(
        'Handed off: {} → {}',
        formatModelDisplay(item.fromProvider, item.fromModel, providers),
        formatModelDisplay(item.toProvider, item.toModel, providers),
      )}
    </Text>
  )
}

interface RowViewProps {
  row: Row
  items: Item[]
  agent: Agent
  streaming?: boolean
  onToggle: (id: string) => void
  onAttach: (text: string) => void
  subId?: string
  turnDuration?: TurnDurationPlacement
}

function areRowPropsEqual(prev: RowViewProps, next: RowViewProps): boolean {
  if (
    prev.row.kind !== next.row.kind ||
    prev.agent.id !== next.agent.id ||
    prev.agent.provider !== next.agent.provider ||
    prev.onToggle !== next.onToggle ||
    prev.onAttach !== next.onAttach ||
    prev.subId !== next.subId ||
    prev.turnDuration !== next.turnDuration
  ) {
    return false
  }
  switch (prev.row.kind) {
    case 'live':
      return false
    case 'time':
      return prev.row.at === (next.row as Extract<Row, { kind: 'time' }>).at
    case 'thought': {
      const n = next.row as Extract<Row, { kind: 'thought' }>
      return (
        prev.row.id === n.id &&
        prev.row.start === n.start &&
        prev.row.end === n.end &&
        prev.row.open === n.open &&
        prev.row.live === n.live
      )
    }
    case 'turn-meta': {
      const n = next.row as Extract<Row, { kind: 'turn-meta' }>
      if (prev.row.position !== n.position || !sameTurnMeta(prev.row.meta, n.meta)) return false
      if (prev.row.meta.live && prev.agent.lastUserMessageAt !== next.agent.lastUserMessageAt) return false
      return sameSlice(prev.items, next.items, prev.row.meta.start, prev.row.meta.end)
    }
    case 'group':
    case 'work': {
      const n = next.row as Extract<Row, { kind: 'group' | 'work' }>
      const pg = prev.row.group
      const ng = n.group
      return (
        pg.id === ng.id &&
        pg.start === ng.start &&
        pg.end === ng.end &&
        pg.live === ng.live &&
        pg.open === ng.open &&
        sameSlice(prev.items, next.items, pg.start, pg.end)
      )
    }
    case 'orch': {
      const n = next.row as Extract<Row, { kind: 'orch' }>
      return (
        prev.row.id === n.id &&
        prev.row.start === n.start &&
        prev.row.end === n.end &&
        prev.row.live === n.live &&
        prev.row.open === n.open &&
        prev.row.workerCount === n.workerCount &&
        prev.row.problemCount === n.problemCount &&
        sameSlice(prev.items, next.items, prev.row.start, prev.row.end)
      )
    }
    case 'subagents': {
      const n = next.row as Extract<Row, { kind: 'subagents' }>
      return (
        prev.row.id === n.id &&
        prev.row.open === n.open &&
        prev.row.start === n.start &&
        prev.row.end === n.end &&
        sameNumbers(prev.row.deliveries, n.deliveries) &&
        sameNumbers(prev.row.orchToolIndices, n.orchToolIndices) &&
        sameNumbers(prev.row.nativeToolIndices, n.nativeToolIndices) &&
        sameSlice(prev.items, next.items, prev.row.start, prev.row.end)
      )
    }
    case 'changes':
    case 'made':
    case 'artifacts': {
      const n = next.row as Extract<Row, { kind: 'changes' | 'made' | 'artifacts' }>
      return (
        prev.row.start === n.start &&
        prev.row.end === n.end &&
        sameSlice(prev.items, next.items, prev.row.start, prev.row.end)
      )
    }
    case 'item': {
      const n = next.row as Extract<Row, { kind: 'item' }>
      if (
        prev.row.index !== n.index ||
        prev.row.grouped !== n.grouped ||
        prev.row.turnEnd !== n.turnEnd ||
        !sameTurnMeta(prev.row.turnMeta, n.turnMeta)
      ) {
        return false
      }
      const prevItem = prev.items[prev.row.index]
      const nextItem = next.items[n.index]
      if (prevItem !== nextItem) return false
      const prevIsLast = prev.row.index === prev.items.length - 1
      const nextIsLast = n.index === next.items.length - 1
      if (prevIsLast !== nextIsLast) return false
      if (prev.row.turnMeta && !sameSlice(prev.items, next.items, prev.row.turnMeta.start, prev.row.turnMeta.end)) {
        return false
      }
      if (
        prevIsLast &&
        (prevItem?.kind === 'assistant' || prevItem?.kind === 'reasoning' || prevItem?.kind === 'retry')
      ) {
        const prevStreaming = prev.streaming ?? isRunning(prev.agent)
        const nextStreaming = next.streaming ?? isRunning(next.agent)
        if (prevStreaming !== nextStreaming) return false
      }
      return true
    }
  }
}

export const RowView = memo(function RowView({
  row,
  items,
  agent,
  streaming,
  onToggle,
  onAttach,
  subId,
  turnDuration = 'bottom-left',
}: RowViewProps) {
  useZh()
  const liveRun = streaming ?? isRunning(agent)
  const clockScope = subId ? `${agent.id}:${subId}` : agent.id
  const runHint = subId ? undefined : agent.lastUserMessageAt || undefined
  switch (row.kind) {
    case 'time': {
      const label = chatTime(row.at, undefined, isZh())
      if (!label) return null
      return <Text className="pt-3 pb-1 text-center text-xs text-faint">{label}</Text>
    }
    case 'live':
      return <LiveLine agent={agent} clockScope={clockScope} runHint={runHint} items={items} placement={turnDuration} />
    case 'thought':
      return (
        <Pressable onPress={() => onToggle(row.id)} className="flex-row items-center gap-1.5 py-1.5 active:opacity-60">
          <Text className="text-sm text-muted-foreground">{row.live ? t('Thinking…') : t('Thought')}</Text>
          <Icon
            sf={row.open ? 'chevron.down' : 'chevron.right'}
            md={row.open ? 'expand-more' : 'chevron-right'}
            size={11}
            color="faint"
          />
        </Pressable>
      )
    case 'turn-meta':
      return (
        <TurnMetaLine
          clockScope={clockScope}
          runHint={runHint}
          items={items}
          meta={row.meta}
          placement={turnDuration}
        />
      )
    case 'work':
    case 'group': {
      const slice = items.slice(row.group.start, row.group.end)
      const summaryWords = describe(summarize(slice)).trim()
      const hasThought = slice.some((i) => i.kind === 'reasoning' && i.text.trim())
      const words = summaryWords || (hasThought ? (row.group.live ? t('Thinking…') : t('Thought')) : '')
      if (!words) return null
      return (
        <Pressable
          onPress={() => onToggle(row.group.id)}
          className="flex-row items-center gap-2 py-1.5 active:opacity-60"
        >
          {row.group.live ? <Dots /> : <Icon sf="checkmark.circle" md="check-circle-outline" size={14} color="faint" />}
          <Text className="shrink text-sm text-muted-foreground" numberOfLines={1}>
            {words}
          </Text>
          <Icon
            sf={row.group.open ? 'chevron.down' : 'chevron.right'}
            md={row.group.open ? 'expand-more' : 'chevron-right'}
            size={11}
            color="faint"
          />
        </Pressable>
      )
    }
    case 'subagents':
      return null
    case 'orch': {
      const summary = summarizeOrchRun(items, row.start, row.end)
      const providerIds = summary.workers.map((w) => w.provider).filter(Boolean)
      const namedPhases = summary.phases.filter((p) => p.label).length
      const meta = [
        namedPhases > 1 ? tf(namedPhases === 1 ? '{} phase' : '{} phases', namedPhases) : '',
        tf(summary.workers.length === 1 ? '{} worker' : '{} workers', summary.workers.length),
      ]
        .filter(Boolean)
        .join(' · ')
      return (
        <Pressable
          onPress={() => onToggle(row.id)}
          className="my-1 flex-row items-center gap-2 rounded-xl border border-border bg-secondary/50 px-3 py-2 active:opacity-70"
        >
          {row.live ? (
            <Dots />
          ) : providerIds.length > 0 ? (
            <ProviderStack providerIds={providerIds} size={13} ringClass="border-secondary" />
          ) : (
            <Icon sf="person.2.fill" md="groups" size={13} color="primary" />
          )}
          <Text className="min-w-0 flex-1 text-xs font-medium text-foreground" numberOfLines={1}>
            {t('Orchestration run')}
            {meta ? ` · ${meta}` : ''}
          </Text>
          {summary.unrecoveredInterruptedCount > 0 && (
            <View className="rounded-full bg-warning/15 px-1.5 py-0.5">
              <Text className="text-[10px] font-semibold text-warning">
                {tf('{} interrupted', summary.unrecoveredInterruptedCount)}
              </Text>
            </View>
          )}
          {summary.unrecoveredInterruptedCount === 0 && summary.recoveredInterruptedCount > 0 && (
            <View className="rounded-full bg-muted px-1.5 py-0.5">
              <Text className="text-[10px] font-medium text-muted-foreground">
                {tf('{} retried', summary.recoveredInterruptedCount)}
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
      )
    }
    case 'changes': {
      const files = workChanges(items.slice(row.start, row.end))
      return (
        <FilesCard
          title={files.length === 1 ? t('Changed 1 file') : tf('Changed {} files', files.length)}
          files={files}
          icon={{ sf: 'doc.badge.plus', md: 'difference' }}
        />
      )
    }
    case 'made': {
      const files = made(items.slice(row.start, row.end)).map((path) => ({ path }))
      return (
        <FilesCard
          title={files.length === 1 ? t('Made 1 file') : tf('Made {} files', files.length)}
          files={files}
          icon={{ sf: 'shippingbox', md: 'inventory-2' }}
          openFrom={agent}
        />
      )
    }
    case 'artifacts': {
      const list = turnArtifacts(items, row.start, row.end, agent.cwd)
      if (!list.length) return null
      return (
        <View className="my-1 gap-2">
          {list.map((a) => (
            <ArtifactCard key={a.path} artifact={a} agent={agent} />
          ))}
        </View>
      )
    }
    case 'item': {
      const item = items[row.index]
      if (!item) return null
      switch (item.kind) {
        case 'user':
          return item.source === 'orchestration' ? (
            <OrchestrationDeliveryRow item={item} parentAgent={agent} />
          ) : item.source === 'limit' ? (
            <Text className="py-1.5 text-center text-xs text-muted-foreground">
              {t('Usage limit lifted · continued by itself')}
            </Text>
          ) : item.source === 'peer' ? (
            <PeerMessageCard item={item} agentId={agent.id} onAttach={onAttach} />
          ) : (
            <UserBubble item={item} agent={agent} onAttach={onAttach} />
          )
        case 'assistant': {
          const isTailStreaming = liveRun && row.index === items.length - 1
          const meta = row.turnEnd && row.turnMeta && !row.turnMeta.live ? row.turnMeta : undefined
          const showFooter = isBottomTurnDuration(turnDuration) && !!meta && !isTrivialTurn(meta)
          const footer = showFooter && meta ? formatTurnMeta(meta, isZh()) : undefined
          return (
            <Reply
              text={item.text}
              streaming={isTailStreaming}
              items={items}
              turnMeta={meta}
              footer={footer || undefined}
              footerAlign={turnDuration === 'bottom-right' ? 'right' : 'left'}
              agentId={agent.id}
              onAttach={onAttach}
            />
          )
        }
        case 'reasoning':
          return <Thinking text={item.text} live={liveRun && row.index === items.length - 1} grouped={row.grouped} />
        case 'tool':
          return <ToolRow tool={item} agentId={agent.id} index={row.index} grouped={row.grouped} subId={subId} />
        case 'todo':
          return <TodoCard item={item} />
        case 'error':
          return (
            <>
              <View className="my-1 flex-row gap-2 rounded-xl bg-destructive/10 px-3 py-2.5">
                <Icon sf="exclamationmark.triangle" md="error-outline" size={14} color="destructive" />
                <Text className="flex-1 text-sm text-destructive">{item.message}</Text>
              </View>
              {row.index === items.length - 1 && !subId && <ContinuesAt agentId={agent.id} />}
            </>
          )
        case 'notice':
          return <Text className="py-1.5 text-center text-xs text-muted-foreground">{t(item.message)}</Text>
        case 'compaction':
          return <CompactionRow item={item} />
        case 'retry':
          return (
            <View className="my-1 flex-row items-center gap-2 rounded-xl bg-warning/10 px-3 py-2">
              <Icon sf="arrow.clockwise" md="refresh" size={14} color="warning" />
              <Text className="flex-1 text-xs text-warning">
                {retryWords(item, liveRun && row.index === items.length - 1)}
              </Text>
            </View>
          )
        case 'handoff':
          return <HandoffRow item={item} />
      }
    }
  }
}, areRowPropsEqual)
