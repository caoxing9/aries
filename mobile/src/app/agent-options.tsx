// A conversation's run settings, a row each: its agent (fixed once it has
// begun), the model (a model the list lacks, by its ID), thinking level, mode.

import { useLocalSearchParams } from 'expo-router'
import { ScrollView } from 'react-native'
import { modelLabel, modesOf, pickableModels, thinkingOptions } from '@aries/core/models'
import { OtherModel } from '@/components/OtherModel'
import { type Setting, SettingRows } from '@/components/SettingRows'
import { session, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'

export default function AgentOptions() {
  useZh()
  const { agentId } = useLocalSearchParams<{ agentId: string }>()
  const agent = useApp((s) => s.agents[agentId])
  const provider = useApp((s) => (agent ? s.providers.find((p) => p.id === agent.provider) : undefined))
  if (!agent) return null
  const s = session()
  const patch = (fields: Partial<typeof agent>) => s?.upsertAgent({ ...agent, ...fields })
  const pickModel = (id: string) => {
    patch({ model: id })
    void s?.setAgentModel(agent.id, id)
  }
  const levels = thinkingOptions(provider, agent.model)
  const modes = modesOf(agent, provider)
  const settings: Setting[] = [
    {
      key: 'agent',
      title: 'Agent',
      options: [{ id: agent.provider, label: provider?.label ?? agent.provider }],
      current: agent.provider,
      onPick: () => {},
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
      contentContainerClassName="px-4 pt-6 pb-4"
      keyboardShouldPersistTaps="handled"
    >
      <SettingRows settings={settings} />
    </ScrollView>
  )
}
