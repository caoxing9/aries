// A new conversation's run settings, a row each: the agent, its model (a
// model its list lacks, by its ID), the model's thinking level, the mode.

import { useEffect } from 'react'
import { ScrollView } from 'react-native'
import { providerAvailable } from '@aries/core/model'
import { defaultsFor, modelLabel, pickableModels, thinkingOptions } from '@aries/core/models'
import type { NewAgentChoice } from '@aries/core/session'
import { OtherModel } from '@/components/OtherModel'
import { type Setting, SettingRows } from '@/components/SettingRows'
import { session, useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { chooseForDraft, useDraftChoice } from '@/features/projects/store'

export default function NewOptions() {
  useZh()
  const providers = useApp((s) => s.providers)
  const choice = useDraftChoice((s) => s.choice)
  useEffect(() => session()?.freshenModels(), [])
  const usable = providers.filter(providerAvailable)
  const provider = providers.find((p) => p.id === choice.provider)

  const withModel = (modelId: string): NewAgentChoice => {
    const m = provider?.models.find((x) => x.id === modelId)
    return { ...choice, model: modelId, thinkingId: m ? (m.defaultThinking ?? m.thinking[0]?.id) : choice.thinkingId }
  }

  const levels = thinkingOptions(provider, choice.model)
  const modes = provider?.modes ?? []
  const settings: Setting[] = [
    {
      key: 'agent',
      title: 'Agent',
      options: usable.map((p) => ({ id: p.id, label: p.label })),
      current: choice.provider,
      value: provider?.label,
      onPick: (id) => id !== choice.provider && chooseForDraft(defaultsFor(providers.find((p) => p.id === id))),
    },
  ]
  if (provider)
    settings.push({
      key: 'model',
      title: t('Model'),
      // The computer listed none: Claude Code's own names, the model in use (see `pickableModels`).
      options: pickableModels(provider, choice.model).map((m) => ({
        id: m.id,
        label: m.label,
        description: m.description || undefined,
      })),
      current: choice.model,
      value: modelLabel(provider, choice.model),
      onPick: (id) => chooseForDraft(withModel(id)),
      footer: (close) => (
        <OtherModel
          inline
          onUse={(id) => {
            chooseForDraft(withModel(id))
            close()
          }}
        />
      ),
    })
  if (levels.length > 1)
    settings.push({
      key: 'thinking',
      title: t('Thinking'),
      options: levels,
      current: choice.thinkingId,
      onPick: (id) => chooseForDraft({ ...choice, thinkingId: id }),
    })
  if (modes.length > 1)
    settings.push({
      key: 'mode',
      title: t('Mode'),
      options: modes,
      current: choice.modeId,
      onPick: (id) => chooseForDraft({ ...choice, modeId: id }),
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
