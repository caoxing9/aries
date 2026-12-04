// A conversation's run settings, a row each: its agent, the model (a model
// the list lacks, by its ID), thinking level, mode. Another agent picked
// carries the conversation on in it, in place (the service's handoff, as the
// Mac's model menu does): this timeline kept, a brief of it handed over, that
// agent's default model, the permission level carried over.

import { router, useLocalSearchParams } from 'expo-router'
import { Alert, Pressable, ScrollView, Text, View } from 'react-native'
import { isRunning, providerAvailable } from '@aries/core/model'
import { modelLabel, modesOf, pickableModels, thinkingOptions } from '@aries/core/models'
import { Icon, type IconProps } from '@/components/Icon'
import { OtherModel } from '@/components/OtherModel'
import { type Setting, SettingRows } from '@/components/SettingRows'
import { openCrossModelSheet } from '@/features/orchestration/store'
import { session, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'

export default function AgentOptions() {
  useZh()
  const { agentId } = useLocalSearchParams<{ agentId: string }>()
  const agent = useApp((s) => s.agents[agentId])
  const providers = useApp((s) => s.providers)
  const workspace = useApp((s) => (agent?.workspaceId ? s.workspaces[agent.workspaceId] : undefined))
  const isGit = useApp((s) => !!(workspace && s.projects[workspace.projectId]?.kind === 'git'))
  const provider = agent ? providers.find((p) => p.id === agent.provider) : undefined
  if (!agent) return null
  const s = session()
  const patch = (fields: Partial<typeof agent>) => s?.upsertAgent({ ...agent, ...fields })
  const pickModel = (id: string) => {
    patch({ model: id })
    void s?.setAgentModel(agent.id, id)
  }
  const handOff = (id: string) => {
    if (id === agent.provider) return
    if (isRunning(agent)) {
      notify(t('The agent is working: stop it first'), 'error')
      return
    }
    const label = providers.find((p) => p.id === id)?.label ?? id
    Alert.alert(tf('Switch to {}', label), t('Keep this timeline and switch provider in place'), [
      { text: t('Cancel'), style: 'cancel' },
      {
        text: t('Switch'),
        onPress: () =>
          void s?.handoffAgent(agent.id, id).then((ok) => {
            if (!ok) return
            notify(tf('Handed off to {}', label))
            if (router.canGoBack()) router.back()
          }),
      },
    ])
  }
  // The agents ready to take it, and its own (signed out or not).
  const agents = providers.filter((p) => p.id === agent.provider || providerAvailable(p))
  const levels = thinkingOptions(provider, agent.model)
  const modes = modesOf(agent, provider)
  const settings: Setting[] = [
    {
      key: 'agent',
      title: 'Agent',
      options: agents.length
        ? agents.map((p) => ({ id: p.id, label: p.label }))
        : [{ id: agent.provider, label: agent.provider }],
      current: agent.provider,
      value: provider?.label ?? agent.provider,
      onPick: handOff,
    },
    {
      key: 'model',
      title: t('Model'),
      options: pickableModels(provider, agent.model).map((m) => ({
        id: m.id,
        label: m.label || modelLabel(provider, m.id),
        description: m.description || undefined,
      })),
      current: agent.model,
      value: modelLabel(provider, agent.model),
      onPick: pickModel,
      footer: (close) => (
        <OtherModel
          inline
          onUse={(id) => {
            pickModel(id)
            close()
          }}
        />
      ),
    },
  ]
  if (levels.length)
    settings.push({
      key: 'thinking',
      title: t('Thinking'),
      options: levels,
      current: agent.thinkingId,
      onPick: (id) => {
        patch({ thinkingId: id })
        void s?.setAgentThinking(agent.id, id)
      },
    })
  if (modes.length)
    settings.push({
      key: 'mode',
      title: t('Mode'),
      options: modes,
      current: agent.modeId,
      onPick: (id) => {
        patch({ modeId: id })
        void s?.setAgentMode(agent.id, id)
      },
    })
  const launchCrossModel = (opts: Parameters<typeof openCrossModelSheet>[0]) => {
    if (router.canGoBack()) router.back()
    openCrossModelSheet(opts)
  }
  return (
    <ScrollView
      className="flex-1 bg-grouped"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-5 px-4 pt-6 pb-8"
      keyboardShouldPersistTaps="handled"
    >
      <SettingRows settings={settings} />

      <View className="gap-2">
        <Text className="px-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
          {t('Agent orchestration')}
        </Text>
        <View className="overflow-hidden rounded-2xl bg-card">
          <OrchActionRow
            sf="sparkles"
            md="auto-awesome"
            title={t('Ask another model…')}
            subtitle={t('Delegate a parallel subtask')}
            onPress={() => launchCrossModel({ agentId: agent.id, tab: 'collaborate' })}
          />
          {isGit && (
            <OrchActionRow
              bordered
              sf="doc.text.magnifyingglass"
              md="difference"
              title={t('Review changes with…')}
              subtitle={t('Read-only review on current uncommitted changes')}
              onPress={() =>
                launchCrossModel({
                  agentId: agent.id,
                  tab: 'collaborate',
                  title: t('Review changes with…'),
                  role: 'reviewer',
                  isolation: 'readonly',
                  contextMode: 'diff',
                  includeDiff: true,
                  notifyParent: false,
                  prompt:
                    'Review the current uncommitted changes in this workspace. Focus on real bugs, logic regressions, edge cases, and security issues.',
                })
              }
            />
          )}
          <OrchActionRow
            bordered
            sf="arrow.left.arrow.right"
            md="swap-horiz"
            title={t('Handoff to another model…')}
            subtitle={t('Switch model in place or in a clean chat')}
            onPress={() => launchCrossModel({ agentId: agent.id, tab: 'handoff' })}
          />
        </View>
      </View>
    </ScrollView>
  )
}

function OrchActionRow({
  sf,
  md,
  title,
  subtitle,
  bordered,
  onPress,
}: {
  sf: IconProps['sf']
  md: IconProps['md']
  title: string
  subtitle: string
  bordered?: boolean
  onPress: () => void
}) {
  return (
    <Pressable
      onPress={onPress}
      className={`flex-row items-center gap-3 px-4 py-3 active:bg-accent ${bordered ? 'border-t border-border' : ''}`}
    >
      <Icon sf={sf} md={md} size={18} color="primary" />
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="text-sm font-medium text-foreground">{title}</Text>
        <Text className="text-xs text-muted-foreground" numberOfLines={1}>
          {subtitle}
        </Text>
      </View>
      <Icon sf="chevron.right" md="chevron-right" size={13} color="faint" />
    </Pressable>
  )
}
