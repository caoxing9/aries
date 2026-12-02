// A conversation's model, thinking level and mode, each a list to pick in;
// a model the list lacks, by its ID.

import { useLocalSearchParams } from 'expo-router'
import { ScrollView } from 'react-native'
import { modelLabel, modesOf, pickableModels, thinkingOptions } from '@aries/core/models'
import { OptionSection as Section } from '@/components/OptionSection'
import { OtherModel } from '@/components/OtherModel'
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
  return (
    <ScrollView
      className="flex-1 bg-grouped"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-6 p-4"
    >
      <Section
        title={t('Model')}
        current={agent.model}
        options={pickableModels(provider, agent.model).map((m) => ({
          id: m.id,
          label: m.label || modelLabel(provider, m.id),
        }))}
        onPick={pickModel}
      />
      <OtherModel onUse={pickModel} />
      <Section
        title={t('Thinking')}
        current={agent.thinkingId}
        options={thinkingOptions(provider, agent.model)}
        onPick={(id) => {
          patch({ thinkingId: id })
          void s?.setAgentThinking(agent.id, id)
        }}
      />
      <Section
        title={t('Mode')}
        current={agent.modeId}
        options={modesOf(agent, provider)}
        onPick={(id) => {
          patch({ modeId: id })
          void s?.setAgentMode(agent.id, id)
        }}
      />
    </ScrollView>
  )
}
