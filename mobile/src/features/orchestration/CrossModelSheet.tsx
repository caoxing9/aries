// Cross-Model Action Sheet (Expo Router formSheet):
// - Collaborate: explicit provider(s) OR Meta-Router Auto-route
//   (`different_family` / `different_provider` + `preferQuota` + live route preview),
//   Isolation (`Read-only` / `Isolated`), Context (`Clean` / `Brief` / `Attached` / `Diff`),
//   and Delivery (`notifyParent` toggle).
// - Handoff: switch provider in-place OR start a clean conversation with editable brief.

import * as Haptics from 'expo-haptics'
import { router } from 'expo-router'
import { useEffect, useMemo, useState } from 'react'
import { Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { isRunning, providerAvailable, providerFamily } from '@aries/core/model'
import { Icon } from '@/components/Icon'
import { ProviderMark } from '@/components/ProviderMark'
import { WorkingMark } from '@/components/WorkingMark'
import { useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { useColors } from '@/lib/theme'
import {
  closeCrossModelSheet,
  type ContextMode,
  type CrossModelTab,
  defaultOtherProvider,
  fetchRoutePreview,
  handoffAgent,
  prepareHandoffBrief,
  type RoutePreview,
  spawnWorker,
  useMobileOrch,
} from './store'

export function CrossModelSheet() {
  useZh()
  const c = useColors()
  const insets = useSafeAreaInsets()
  const draft = useMobileOrch((s) => s.crossModelDraft)
  const agents = useApp((s) => s.agents)
  const workspaces = useApp((s) => s.workspaces)
  const projects = useApp((s) => s.projects)
  const providers = useApp((s) => s.providers)

  const agent = draft ? agents[draft.agentId] : undefined
  const readyProviders = useMemo(() => providers.filter(providerAvailable), [providers])
  const workspace = agent?.workspaceId ? workspaces[agent.workspaceId] : undefined
  const isGit = !!(workspace && projects[workspace.projectId]?.kind === 'git')

  const [tab, setTab] = useState<CrossModelTab>(draft?.tab ?? 'collaborate')
  // Collaborate state
  const [targetMode, setTargetMode] = useState<'explicit' | 'auto'>(draft?.autoRoute ? 'auto' : 'explicit')
  const initialTargets = useMemo(
    () => draft?.defaultTargets?.filter((x) => readyProviders.some((p) => p.id === x.provider)) ?? [],
    [draft?.defaultTargets, readyProviders],
  )
  const [selectedProviders, setSelectedProviders] = useState<string[]>(() => {
    if (initialTargets.length > 0) return Array.from(new Set(initialTargets.map((x) => x.provider)))
    if (draft?.defaultProviders?.length) return Array.from(new Set(draft.defaultProviders))
    const other = agent ? defaultOtherProvider(providers, agent.provider) : null
    return other ? [other.provider] : readyProviders[0] ? [readyProviders[0].id] : []
  })
  const [pinnedTargets, setPinnedTargets] = useState(() => (initialTargets.length > 0 ? initialTargets : null))
  const [strategy, setStrategy] = useState<'different_family' | 'different_provider'>(
    draft?.autoRouteStrategy ?? 'different_family',
  )
  const [preferQuota, setPreferQuota] = useState(true)
  const [routePreview, setRoutePreview] = useState<RoutePreview | null>(null)
  const [routeLoading, setRouteLoading] = useState(false)
  const [routeError, setRouteError] = useState<string | null>(null)

  const [isolation, setIsolation] = useState<'readonly' | 'isolated'>(draft?.isolation ?? 'readonly')
  const [contextMode, setContextMode] = useState<ContextMode>(
    draft?.contextMode ?? (draft?.attachments?.length ? 'attach' : 'clean'),
  )
  const [notifyParent, setNotifyParent] = useState<boolean>(draft?.notifyParent ?? false)
  const [prompt, setPrompt] = useState(draft?.prompt ?? '')
  const [label, setLabel] = useState(draft?.label ?? '')
  const [showOptions, setShowOptions] = useState(false)
  const [showBrief, setShowBrief] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  // Handoff state
  const [handoffProvider, setHandoffProvider] = useState<string>(() => {
    const other = agent ? defaultOtherProvider(providers, agent.provider) : null
    return other?.provider ?? readyProviders[0]?.id ?? agent?.provider ?? ''
  })
  const [handoffMode, setHandoffMode] = useState<'in_place' | 'new_conversation'>(
    agent && isRunning(agent) ? 'new_conversation' : 'in_place',
  )
  const [brief, setBrief] = useState('')
  const [briefLoading, setBriefLoading] = useState(false)
  const [initialPrompt, setInitialPrompt] = useState('')

  // Dry-run Meta-Router preview whenever auto-route parameters change.
  useEffect(() => {
    if (tab !== 'collaborate' || targetMode !== 'auto' || !agent) return
    let alive = true
    setRouteLoading(true)
    setRouteError(null)
    void fetchRoutePreview(agent, { strategy, preferQuota })
      .then((res) => {
        if (alive) setRoutePreview(res)
      })
      .catch((err: unknown) => {
        if (alive) {
          setRoutePreview(null)
          setRouteError((err as Error).message)
        }
      })
      .finally(() => {
        if (alive) setRouteLoading(false)
      })
    return () => {
      alive = false
    }
  }, [tab, targetMode, agent, strategy, preferQuota])

  // Prepare handoff brief lazily when Handoff tab opens.
  useEffect(() => {
    if (tab !== 'handoff' || !agent || brief.trim()) return
    let alive = true
    setBriefLoading(true)
    void prepareHandoffBrief(agent.id)
      .then((text) => {
        if (alive && text) setBrief(text)
      })
      .catch(() => {})
      .finally(() => {
        if (alive) setBriefLoading(false)
      })
    return () => {
      alive = false
    }
  }, [tab, agent, brief])

  if (!draft || !agent) {
    return (
      <View className="flex-1 items-center justify-center bg-grouped p-6">
        <Text className="text-sm text-muted-foreground">{t('Start a conversation first to delegate a subtask')}</Text>
      </View>
    )
  }

  const attachments = draft.attachments ?? []
  const agentRunning = isRunning(agent)

  const toggleProvider = (id: string) => {
    void Haptics.selectionAsync()
    setPinnedTargets(null)
    setSelectedProviders((prev) =>
      prev.includes(id) ? (prev.length > 1 ? prev.filter((x) => x !== id) : prev) : [...prev, id],
    )
  }

  const canSubmitCollaborate =
    !submitting &&
    !!prompt.trim() &&
    (targetMode === 'auto' ? !!routePreview && !routeLoading : selectedProviders.length > 0)

  const handleSubmitCollaborate = async () => {
    if (!canSubmitCollaborate) return
    setSubmitting(true)
    try {
      const ctx = {
        mode: contextMode,
        ...(contextMode === 'attach' && attachments.length > 0 ? { attachments } : {}),
        ...(contextMode === 'diff' || draft.includeDiff ? { includeDiff: true } : {}),
      }
      const created = await spawnWorker(agent, {
        prompt,
        label: label.trim() || undefined,
        role: draft.role ?? (contextMode === 'diff' && isolation === 'readonly' ? 'reviewer' : 'worker'),
        isolation,
        notifyParent,
        context: ctx,
        ...(targetMode === 'auto'
          ? { route: { strategy, preferQuota } }
          : {
              targets: (
                pinnedTargets ??
                selectedProviders.map((pid) => ({ provider: pid, model: undefined as string | undefined }))
              ).map((target) => {
                const p = providers.find((x) => x.id === target.provider)
                const defModel = p?.models.find((m) => m.isDefault)?.id ?? p?.models[0]?.id
                return { provider: target.provider, model: target.model || defModel }
              }),
            }),
      })
      if (created.length > 0) {
        closeCrossModelSheet()
        router.replace({ pathname: '/worker', params: { parentId: agent.id, workerId: created[0].id } })
      }
    } finally {
      setSubmitting(false)
    }
  }

  const canSubmitHandoff =
    !submitting && !briefLoading && !!handoffProvider && !(handoffMode === 'in_place' && agentRunning)

  const handleSubmitHandoff = async () => {
    if (!canSubmitHandoff) return
    setSubmitting(true)
    try {
      const target = providers.find((p) => p.id === handoffProvider)
      const defModel = target?.models.find((m) => m.isDefault)?.id ?? target?.models[0]?.id
      const updated = await handoffAgent(agent.id, handoffProvider, {
        model: defModel,
        mode: handoffMode,
        brief,
        initialPrompt,
      })
      if (updated) {
        closeCrossModelSheet()
        if (handoffMode === 'new_conversation') {
          router.replace({ pathname: '/chat/[agentId]', params: { agentId: updated.id } })
        } else if (router.canGoBack()) {
          router.back()
        }
      }
    } finally {
      setSubmitting(false)
    }
  }

  const contextOptions: { id: ContextMode; label: string }[] = [
    { id: 'clean', label: t('Clean') },
    { id: 'brief', label: t('Brief') },
    ...(attachments.length > 0 ? [{ id: 'attach' as const, label: t('Attached') }] : []),
    ...(isGit ? [{ id: 'diff' as const, label: t('Changes diff') }] : []),
  ]
  const optionsSummary = [
    isolation === 'readonly' ? t('Read-only') : isGit ? t('Isolated worktree') : t('Isolated folder'),
    contextOptions.find((o) => o.id === contextMode)?.label ?? t('Clean'),
    notifyParent ? t('Return result to main') : t('Pause for my review'),
  ].join(' · ')

  return (
    <ScrollView
      className="flex-1 bg-grouped"
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 28) }}
      contentContainerClassName="gap-4 px-4 pt-5"
    >
      {/* Header */}
      <View className="flex-row items-center justify-between">
        <Text className="text-lg font-bold text-foreground">
          {draft.title || (tab === 'handoff' ? t('Handoff to another model…') : t('Ask another model'))}
        </Text>
        <Pressable
          onPress={() => {
            closeCrossModelSheet()
            if (router.canGoBack()) router.back()
          }}
          hitSlop={8}
          className="size-8 items-center justify-center rounded-full bg-secondary active:opacity-70"
        >
          <Icon sf="xmark" md="close" size={14} color="foreground" />
        </Pressable>
      </View>

      {/* Mode segmented bar */}
      <View className="flex-row rounded-xl bg-secondary p-1">
        <SegmentButton
          active={tab === 'collaborate'}
          label={t('Ask another model')}
          onPress={() => setTab('collaborate')}
        />
        <SegmentButton active={tab === 'handoff'} label={t('Handoff')} onPress={() => setTab('handoff')} />
      </View>

      {tab === 'collaborate' ? (
        <>
          {/* Target selection: explicit providers OR Meta-Router Auto-route */}
          <View className="gap-2.5 rounded-2xl bg-card p-3.5">
            <View className="flex-row items-center justify-between">
              <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('Target')}</Text>
              <View className="flex-row rounded-lg bg-secondary p-0.5">
                <SmallPill
                  active={targetMode === 'explicit'}
                  label={t('Choose')}
                  onPress={() => setTargetMode('explicit')}
                />
                <SmallPill
                  active={targetMode === 'auto'}
                  label={t('Auto-route')}
                  onPress={() => setTargetMode('auto')}
                />
              </View>
            </View>

            {targetMode === 'explicit' ? (
              readyProviders.length === 0 ? (
                <Text className="text-xs text-muted-foreground">{t('No ready providers available')}</Text>
              ) : (
                <View className="flex-row flex-wrap gap-2">
                  {readyProviders.map((p) => {
                    const active = selectedProviders.includes(p.id)
                    const fam = providerFamily(p.id, providers)
                    return (
                      <Pressable
                        key={p.id}
                        onPress={() => toggleProvider(p.id)}
                        className={`flex-row items-center gap-1.5 rounded-xl border px-3 py-2 ${
                          active ? 'border-primary bg-primary/10' : 'border-border bg-secondary'
                        }`}
                      >
                        <ProviderMark family={fam} provider={p.id} size={14} />
                        <Text className={`text-xs font-medium ${active ? 'text-primary' : 'text-foreground'}`}>
                          {p.label}
                        </Text>
                        {active && <Icon sf="checkmark" md="check" size={11} color="primary" />}
                      </Pressable>
                    )
                  })}
                </View>
              )
            ) : (
              <View className="flex-row items-center gap-2 rounded-xl bg-secondary px-3 py-2">
                {routeLoading ? (
                  <>
                    <WorkingMark size={13} />
                    <Text className="text-xs text-muted-foreground">{t('Auto-routing…')}</Text>
                  </>
                ) : routePreview ? (
                  <>
                    <ProviderMark
                      family={routePreview.family || routePreview.provider}
                      provider={routePreview.provider}
                      size={14}
                    />
                    <View className="min-w-0 flex-1">
                      <Text className="text-xs font-semibold text-foreground" numberOfLines={1}>
                        {tf(
                          'Auto-route to {}',
                          routePreview.model ? `${routePreview.label} · ${routePreview.model}` : routePreview.label,
                        )}
                      </Text>
                      {!!routePreview.reason && (
                        <Text className="text-[11px] text-muted-foreground" numberOfLines={1}>
                          {routePreview.reason}
                        </Text>
                      )}
                    </View>
                  </>
                ) : (
                  <Text className="text-xs text-destructive">{routeError || t('No matching provider available')}</Text>
                )}
              </View>
            )}
          </View>

          {/* Prompt */}
          <View className="gap-2.5 rounded-2xl bg-card p-3.5">
            {contextMode === 'attach' && attachments.length > 0 && (
              <Text className="text-[11px] font-medium text-primary">
                {tf(attachments.length === 1 ? '{} attachment' : '{} attachments', attachments.length)}
              </Text>
            )}
            <TextInput
              value={prompt}
              onChangeText={setPrompt}
              placeholder={
                targetMode === 'explicit' && selectedProviders.length > 1
                  ? t('What should these models do?')
                  : t('What should this model help with?')
              }
              placeholderTextColor={c['muted-foreground']}
              multiline
              textAlignVertical="top"
              className="min-h-[124px] rounded-xl bg-secondary px-3.5 py-3 text-sm leading-5 text-foreground"
            />
          </View>

          {/* Progressive disclosure options card */}
          <View className="overflow-hidden rounded-2xl bg-card">
            <Pressable
              onPress={() => setShowOptions((v) => !v)}
              className="flex-row items-center gap-2 px-3.5 py-3 active:bg-accent"
            >
              <Icon sf="slider.horizontal.3" md="tune" size={14} color="primary" />
              <Text className="min-w-0 flex-1 text-xs text-muted-foreground" numberOfLines={1}>
                {optionsSummary}
              </Text>
              <Text className="text-xs font-semibold text-foreground">{t('Adjust')}</Text>
              <Icon
                sf={showOptions ? 'chevron.up' : 'chevron.down'}
                md={showOptions ? 'expand-less' : 'expand-more'}
                size={13}
                color="faint"
              />
            </Pressable>

            {showOptions && (
              <View className="gap-3.5 border-t border-border px-3.5 py-3.5">
                {targetMode === 'auto' && (
                  <View className="gap-2.5">
                    <View className="flex-row gap-2">
                      <ChoiceChip
                        active={strategy === 'different_family'}
                        label={t('Different family')}
                        onPress={() => setStrategy('different_family')}
                      />
                      <ChoiceChip
                        active={strategy === 'different_provider'}
                        label={t('Different provider')}
                        onPress={() => setStrategy('different_provider')}
                      />
                    </View>
                    <View className="flex-row items-center justify-between">
                      <Text className="text-xs text-foreground">{t('Prefer highest quota')}</Text>
                      <Switch value={preferQuota} onValueChange={setPreferQuota} trackColor={{ true: c.primary }} />
                    </View>
                  </View>
                )}

                {/* Isolation */}
                <View className="gap-2">
                  <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('Isolation')}
                  </Text>
                  <View className="flex-row gap-2">
                    <ChoiceChip
                      active={isolation === 'readonly'}
                      label={t('Read-only')}
                      onPress={() => setIsolation('readonly')}
                    />
                    <ChoiceChip
                      active={isolation === 'isolated'}
                      label={t('Isolated')}
                      onPress={() => setIsolation('isolated')}
                    />
                  </View>
                  <Text className="text-[11px] text-muted-foreground">
                    {isolation === 'readonly'
                      ? t('Inspects files without modifying the workspace')
                      : t('Isolated worktree (git) or output folder; apply back when ready')}
                  </Text>
                </View>

                {/* Context */}
                <View className="gap-2">
                  <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                    {t('Context')}
                  </Text>
                  <View className="flex-row flex-wrap gap-2">
                    {contextOptions.map((opt) => (
                      <ChoiceChip
                        key={opt.id}
                        active={contextMode === opt.id}
                        label={opt.label}
                        onPress={() => setContextMode(opt.id)}
                      />
                    ))}
                  </View>
                </View>

                {/* Delivery (`notifyParent`) */}
                <View className="flex-row items-center justify-between gap-3">
                  <View className="min-w-0 flex-1">
                    <Text className="text-sm font-medium text-foreground">
                      {notifyParent ? t('Auto-delivers to main') : t('Pause for my review')}
                    </Text>
                    <Text className="text-[11px] text-muted-foreground">
                      {notifyParent
                        ? t('Return result to main')
                        : t('Runs beside this conversation without interrupting your current thread.')}
                    </Text>
                  </View>
                  <Switch value={notifyParent} onValueChange={setNotifyParent} trackColor={{ true: c.primary }} />
                </View>

                <TextInput
                  value={label}
                  onChangeText={setLabel}
                  placeholder={t('Label (optional)')}
                  placeholderTextColor={c['muted-foreground']}
                  className="h-11 rounded-xl bg-secondary px-3.5 text-sm text-foreground"
                />
              </View>
            )}
          </View>

          <Pressable
            onPress={() => void handleSubmitCollaborate()}
            disabled={!canSubmitCollaborate}
            className={`h-12 items-center justify-center rounded-full bg-primary ${
              canSubmitCollaborate ? 'active:opacity-75' : 'opacity-40'
            }`}
          >
            <Text className="text-sm font-semibold text-primary-foreground">
              {submitting
                ? t('Working…')
                : targetMode === 'auto'
                  ? routePreview
                    ? tf('Delegate to {}', routePreview.label)
                    : t('Auto-route')
                  : selectedProviders.length > 1
                    ? tf('Run in {} models', selectedProviders.length)
                    : tf(
                        'Delegate to {}',
                        providers.find((p) => p.id === selectedProviders[0])?.label ?? selectedProviders[0] ?? '',
                      )}
            </Text>
          </Pressable>
        </>
      ) : (
        <>
          {/* Handoff target provider */}
          <View className="gap-2.5 rounded-2xl bg-card p-3.5">
            <Text className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('Target')}</Text>
            <View className="flex-row flex-wrap gap-2">
              {readyProviders
                .filter((p) => p.id !== agent.provider || readyProviders.length === 1)
                .map((p) => {
                  const active = handoffProvider === p.id
                  const fam = providerFamily(p.id, providers)
                  return (
                    <Pressable
                      key={p.id}
                      onPress={() => setHandoffProvider(p.id)}
                      className={`flex-row items-center gap-1.5 rounded-xl border px-3 py-2 ${
                        active ? 'border-primary bg-primary/10' : 'border-border bg-secondary'
                      }`}
                    >
                      <ProviderMark family={fam} provider={p.id} size={14} />
                      <Text className={`text-xs font-medium ${active ? 'text-primary' : 'text-foreground'}`}>
                        {p.label}
                      </Text>
                    </Pressable>
                  )
                })}
            </View>
          </View>

          {/* Handoff mode */}
          <View className="gap-2 rounded-2xl bg-card p-3.5">
            <View className="flex-row gap-2">
              <ChoiceChip
                active={handoffMode === 'in_place'}
                label={t('Continue here')}
                disabled={agentRunning}
                onPress={() => setHandoffMode('in_place')}
              />
              <ChoiceChip
                active={handoffMode === 'new_conversation'}
                label={t('Clean conversation')}
                onPress={() => setHandoffMode('new_conversation')}
              />
            </View>
            <Text className="text-[11px] text-muted-foreground">
              {handoffMode === 'in_place'
                ? t('Keep this timeline and switch provider in place')
                : t('Start fresh with only this brief (best for Plan → Implement)')}
            </Text>
          </View>

          {/* Next instruction + collapsible Handoff Brief */}
          <View className="gap-2.5 rounded-2xl bg-card p-3.5">
            <TextInput
              value={initialPrompt}
              onChangeText={setInitialPrompt}
              placeholder={t('Next instruction (optional)')}
              placeholderTextColor={c['muted-foreground']}
              className="h-11 rounded-xl bg-secondary px-3.5 text-sm text-foreground"
            />
            <Pressable
              onPress={() => setShowBrief((v) => !v)}
              className="flex-row items-center gap-2 rounded-xl bg-secondary/70 px-3 py-2.5 active:opacity-75"
            >
              {briefLoading ? (
                <WorkingMark size={13} />
              ) : (
                <Icon sf="doc.text" md="description" size={14} color="primary" />
              )}
              <Text className="min-w-0 flex-1 text-xs text-muted-foreground" numberOfLines={1}>
                {briefLoading ? t('Preparing summary…') : t('Handoff summary ready')}
              </Text>
              <Text className="text-xs font-semibold text-foreground">{t('View / edit')}</Text>
              <Icon
                sf={showBrief ? 'chevron.up' : 'chevron.down'}
                md={showBrief ? 'expand-less' : 'expand-more'}
                size={13}
                color="faint"
              />
            </Pressable>
            {showBrief && !briefLoading && (
              <TextInput
                value={brief}
                onChangeText={setBrief}
                placeholder={t('Goal, key decisions, constraints, and next steps…')}
                placeholderTextColor={c['muted-foreground']}
                multiline
                textAlignVertical="top"
                className="min-h-[168px] rounded-xl bg-secondary px-3.5 py-3 text-[13px] leading-5 text-foreground"
              />
            )}
          </View>

          <Pressable
            onPress={() => void handleSubmitHandoff()}
            disabled={!canSubmitHandoff}
            className={`h-12 items-center justify-center rounded-full bg-primary ${
              canSubmitHandoff ? 'active:opacity-75' : 'opacity-40'
            }`}
          >
            <Text className="text-sm font-semibold text-primary-foreground">
              {submitting
                ? t('Working…')
                : handoffMode === 'new_conversation'
                  ? tf('Start in {}', providers.find((p) => p.id === handoffProvider)?.label ?? handoffProvider)
                  : tf('Switch to {}', providers.find((p) => p.id === handoffProvider)?.label ?? handoffProvider)}
            </Text>
          </Pressable>
        </>
      )}
    </ScrollView>
  )
}

function SegmentButton({ active, label, onPress }: { active: boolean; label: string; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      className={`h-10 flex-1 items-center justify-center rounded-lg ${active ? 'bg-card' : ''}`}
    >
      <Text className={`text-[13px] font-semibold ${active ? 'text-foreground' : 'text-muted-foreground'}`}>
        {label}
      </Text>
    </Pressable>
  )
}

function SmallPill({ active, label, onPress }: { active: boolean; label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} className={`rounded-md px-3 py-1.5 ${active ? 'bg-card' : ''}`}>
      <Text className={`text-xs font-semibold ${active ? 'text-primary' : 'text-muted-foreground'}`}>{label}</Text>
    </Pressable>
  )
}

function ChoiceChip({
  active,
  label,
  disabled,
  onPress,
}: {
  active: boolean
  label: string
  disabled?: boolean
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      className={`min-h-[38px] items-center justify-center rounded-xl border px-3.5 py-2 ${
        active ? 'border-primary bg-primary/10' : 'border-border bg-secondary'
      } ${disabled ? 'opacity-40' : 'active:opacity-75'}`}
    >
      <Text className={`text-[13px] font-medium ${active ? 'text-primary' : 'text-foreground'}`}>{label}</Text>
    </Pressable>
  )
}
