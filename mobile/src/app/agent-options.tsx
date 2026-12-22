// A conversation's run settings, a row each: its agent, the model (a model
// the list lacks, by its ID), thinking level, mode. Another agent picked
// carries the conversation on in it, in place (the service's handoff, as the
// Mac's model menu does): this timeline kept, a brief of it handed over, that
// agent's default model, the permission level carried over.

import { router, useLocalSearchParams } from 'expo-router'
import { useEffect } from 'react'
import { Alert, ScrollView } from 'react-native'
import { isRunning, providerAvailable } from '@aries/core/model'
import { modelLabel, modesOf, pickableModels, thinkingOptions } from '@aries/core/models'
import { OtherModel } from '@/components/OtherModel'
import { type Setting, SettingRows } from '@/components/SettingRows'
import { session, useApp } from '@/lib/app'
import { t, tf, useZh } from '@/lib/i18n'
import { notify } from '@/lib/notice'

export default function AgentOptions() {
  useZh()
  const { agentId } = useLocalSearchParams<{ agentId: string }>()
  const agent = useApp((s) => s.agents[agentId])
  const providers = useApp((s) => s.providers)
  const provider = agent ? providers.find((p) => p.id === agent.provider) : undefined
  useEffect(() => session()?.freshenModels(), [])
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
  return (
    <ScrollView
      className="flex-1 bg-grouped"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-4 pt-6 pb-8"
      keyboardShouldPersistTaps="handled"
    >
      <SettingRows settings={settings} />
    </ScrollView>
  )
}
