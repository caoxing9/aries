// A conversation's model, thinking level and mode, each a list to pick in.

import * as Haptics from 'expo-haptics'
import { useLocalSearchParams } from 'expo-router'
import { useState } from 'react'
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native'
import { modelLabel, modesOf, pickableModels, thinkingOptions } from '@aries/core/models'
import { Icon } from '@/components/Icon'
import { session, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'

function Section({
  title,
  options,
  current,
  onPick,
}: {
  title: string
  options: { id: string; label: string; description?: string }[]
  current?: string
  onPick: (id: string) => void
}) {
  if (!options.length) return null
  return (
    <View className="gap-1.5">
      <Text className="px-4 text-xs font-medium text-muted-foreground uppercase">{title}</Text>
      <View className="overflow-hidden rounded-xl bg-card">
        {options.map((o, i) => (
          <Pressable
            key={o.id}
            onPress={() => {
              void Haptics.selectionAsync()
              onPick(o.id)
            }}
            className={`flex-row items-center gap-3 px-4 py-3 active:bg-accent ${i ? 'border-t border-border' : ''}`}
          >
            <View className="flex-1 gap-0.5">
              <Text className="text-base text-foreground">{o.label}</Text>
              {!!o.description && (
                <Text className="text-xs text-muted-foreground" numberOfLines={2}>
                  {o.description}
                </Text>
              )}
            </View>
            {o.id === current && <Icon sf="checkmark" md="check" size={16} color="primary" />}
          </Pressable>
        ))}
      </View>
    </View>
  )
}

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

/** A model the list lacks, by its id: what the agent's CLI takes (`claude-opus-5-5`, `gpt-5.5`). */
function OtherModel({ onUse }: { onUse: (id: string) => void }) {
  const [id, setId] = useState('')
  const use = () => {
    const model = id.trim()
    if (!model) return
    void Haptics.selectionAsync()
    onUse(model)
    setId('')
  }
  return (
    <View className="-mt-4 gap-1.5">
      <View className="flex-row items-center gap-2 rounded-xl bg-card py-1 pr-1.5 pl-4">
        <TextInput
          value={id}
          onChangeText={setId}
          onSubmitEditing={use}
          placeholder={t('Another model, by its ID')}
          placeholderTextColorClassName="accent-faint"
          autoCapitalize="none"
          autoCorrect={false}
          returnKeyType="done"
          className="flex-1 py-2 font-mono text-sm text-foreground"
        />
        <Pressable
          onPress={use}
          disabled={!id.trim()}
          className={`rounded-full bg-secondary px-3 py-1.5 ${id.trim() ? 'active:opacity-60' : 'opacity-40'}`}
        >
          <Text className="text-sm font-medium text-primary">{t('Use')}</Text>
        </Pressable>
      </View>
    </View>
  )
}
