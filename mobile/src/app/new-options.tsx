// A new conversation's agent and model, thinking level and mode: the
// levels and modes of the model picked, then every agent's models in one
// list (a menu inside a menu did not open on the phone); under the agent
// picked, a model its list lacks, by its ID.

import { Fragment } from 'react'
import { ScrollView } from 'react-native'
import { type Provider, providerAvailable } from '@aries/core/model'
import { defaultsFor, pickableModels, thinkingOptions } from '@aries/core/models'
import type { NewAgentChoice } from '@aries/core/session'
import { OptionSection } from '@/components/OptionSection'
import { OtherModel } from '@/components/OtherModel'
import { useApp } from '@/lib/app'
import { t, useZh } from '@/lib/i18n'
import { chooseForDraft, useDraftChoice } from '@/features/projects/store'

export default function NewOptions() {
  useZh()
  const providers = useApp((s) => s.providers)
  const choice = useDraftChoice((s) => s.choice)
  const usable = providers.filter(providerAvailable)
  const provider = providers.find((p) => p.id === choice.provider)

  const withModel = (p: Provider, modelId: string): NewAgentChoice => {
    const base = p.id === choice.provider ? choice : defaultsFor(p)
    const m = p.models.find((x) => x.id === modelId)
    return {
      ...base,
      provider: p.id,
      model: modelId,
      thinkingId: m ? (m.defaultThinking ?? m.thinking[0]?.id) : base.thinkingId,
    }
  }

  const levels = thinkingOptions(provider, choice.model)
  const modes = provider?.modes ?? []
  return (
    <ScrollView
      className="flex-1 bg-grouped"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-6 p-4"
    >
      {levels.length > 1 && (
        <OptionSection
          title={t('Thinking')}
          current={choice.thinkingId}
          options={levels}
          onPick={(id) => chooseForDraft({ ...choice, thinkingId: id })}
        />
      )}
      {modes.length > 1 && (
        <OptionSection
          title={t('Mode')}
          current={choice.modeId}
          options={modes}
          onPick={(id) => chooseForDraft({ ...choice, modeId: id })}
        />
      )}
      {usable.map((p) => {
        const picked = p.id === choice.provider
        // The computer listed none: Claude Code's own names, the model in use (see `pickableModels`).
        const models = pickableModels(p, picked ? choice.model : undefined)
        return (
          <Fragment key={p.id}>
            {models.length ? (
              <OptionSection
                title={p.label}
                current={picked ? choice.model : undefined}
                options={models.map((m) => ({ id: m.id, label: m.label, description: m.description || undefined }))}
                onPick={(id) => chooseForDraft(withModel(p, id))}
              />
            ) : (
              <OptionSection
                title={p.label}
                current={picked && !choice.model ? p.id : undefined}
                options={[{ id: p.id, label: p.label }]}
                onPick={() => chooseForDraft(defaultsFor(p))}
              />
            )}
            {picked && <OtherModel onUse={(id) => chooseForDraft(withModel(p, id))} />}
          </Fragment>
        )
      })}
    </ScrollView>
  )
}
