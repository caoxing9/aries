import { useMemo } from 'react'
import { type Agent, type Provider, providerAvailable } from '@aries/core/model'
import { type NewAgentChoice, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import {
  choiceFor,
  draftTarget,
  liveTarget,
  localModels,
  resolveDefaultMode,
  useDraftFeatureList,
} from '../composer/controls'
import { offeredModels } from '../pages/agentsLib'
import { AccessMode, ModelPicker } from '../composer/ModelPicker'
import { continueIn } from '../composer/handoff'
import { useProviders } from '../composer/providers'

export { choiceFor }

export function AgentPickers({ agent }: { agent: Agent }) {
  const provider = useApp((s) => s.providers.find((p) => p.id === agent.provider))
  const target = useMemo(() => liveTarget(agent, provider, (p, m) => continueIn(agent, p, m)), [agent, provider])
  return (
    <>
      <ModelPicker target={target} />
      <AccessMode target={target} />
    </>
  )
}

export function DraftPickers({
  value,
  onChange,
  cwd,
}: {
  value: NewAgentChoice
  onChange: (value: NewAgentChoice) => void
  cwd?: string
}) {
  const providers = useProviders()
  const features = useDraftFeatureList(value, cwd)
  const target = draftTarget(value, onChange, providers, features)
  return (
    <>
      <ModelPicker target={target} />
      <AccessMode target={target} />
    </>
  )
}

export function initialChoice(providers: Provider[], last: NewAgentChoice | null, ownMode = false): NewAgentChoice {
  const usable = providers.filter(providerAvailable)
  const { defaultModel: d, defaultPermission } = useSettings.getState()
  const dp = d && usable.find((p) => p.id === d.provider)
  const configured = dp && settingsChoice(dp)
  if (configured) return configured
  if (last && usable.some((p) => p.id === last.provider)) {
    const base = ownAgent(usable, last)
    if (ownMode || defaultPermission !== 'default') {
      const p = usable.find((x) => x.id === base.provider)
      return { ...base, modeId: resolveDefaultMode(p, defaultPermission) }
    }
    return base
  }
  return choiceFor(usable.find((p) => p.id === 'claude') ?? usable[0])
}

export const trustedAgents = (providers: Provider[]): Provider[] =>
  providers.map((p) => ({ ...p, defaultMode: resolveDefaultMode(p, 'full') }))

function settingsChoice(provider: Provider): NewAgentChoice | null {
  const { defaultModel: d, defaultPermission } = useSettings.getState()
  if (d?.provider !== provider.id) return null
  const dm = offeredModels(provider, localModels(provider.id)).find((m) => m.id === d.model)
  if (!dm) return null
  const thinking =
    d.thinking && dm.levels.some(([id]) => id === d.thinking) ? d.thinking : (dm.defaultLevel ?? dm.levels[0]?.[0])
  return {
    provider: provider.id,
    model: dm.id,
    thinkingId: thinking,
    modeId: resolveDefaultMode(provider, defaultPermission),
  }
}

export function importChoice(provider: Provider | undefined): NewAgentChoice {
  return (provider && settingsChoice(provider)) || choiceFor(provider)
}

export function ownAgent(usable: Provider[], choice: NewAgentChoice): NewAgentChoice {
  const offers = (p: Provider) =>
    !!choice.model && offeredModels(p, localModels(p.id)).some((m) => m.id === choice.model)
  const own = usable.find((p) => p.id === choice.provider)
  if (!own || !choice.model || offers(own)) return choice
  const other = usable.find((p) => p.id !== own.id && offers(p))
  if (!other) return choice
  const m = offeredModels(other, localModels(other.id)).find((x) => x.id === choice.model)!
  return {
    provider: other.id,
    model: m.id,
    thinkingId: m.defaultLevel ?? m.levels[0]?.[0],
    modeId: other.defaultMode ?? other.modes[0]?.id,
  }
}
