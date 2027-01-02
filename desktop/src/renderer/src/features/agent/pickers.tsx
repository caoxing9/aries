import { useEffect, useMemo } from 'react'
import { type Agent, type Provider, providerAvailable } from '@aries/core/model'
import { modeRank } from '@aries/core/orchestration'
import { type NewAgentChoice, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { choiceFor, draftTarget, liveTarget, resolveDefaultMode, useDraftFeatureList } from '../composer/controls'
import { offeredModels } from '../pages/agentsLib'
import { AccessMode, ModelPicker } from '../composer/ModelPicker'
import { continueIn } from '../composer/handoff'
import { ProvidersOf, useProviders } from '../composer/providers'
import { useRemoteHostState } from '../hosts/borrow'
import { followComputers } from '../hosts/store'

export { choiceFor }

export function AgentPickers({ agent }: { agent: Agent }) {
  const localProviders = useProviders()
  const remote = useRemoteHostState(agent.agentHostId ?? null)
  useEffect(() => {
    if (agent.agentHostId) followComputers()
  }, [agent.agentHostId])
  const remoteProvider = useMemo(() => {
    if (!agent.agentHostId) return undefined
    const want = agent.agentHostProvider ?? agent.provider
    return remote.providers.find((p) => p.id === want) ?? remote.providers[0]
  }, [agent.agentHostId, agent.agentHostProvider, agent.provider, remote.providers])
  const mergedProviders = useMemo(() => {
    if (!agent.agentHostId || !remoteProvider) return null
    const mapped: Provider = { ...remoteProvider, id: agent.provider }
    const has = localProviders.some((p) => p.id === agent.provider)
    return has ? localProviders.map((p) => (p.id === agent.provider ? mapped : p)) : [mapped, ...localProviders]
  }, [agent.agentHostId, agent.provider, remoteProvider, localProviders])
  const localProvider = useApp((s) => s.providers.find((p) => p.id === agent.provider))
  const provider = useMemo(() => {
    const base = remoteProvider ? { ...remoteProvider, id: agent.provider } : localProvider
    if (!base || !agent.agentHostId || remote.trusted) return base
    const fam = base.family ?? base.id
    return { ...base, modes: base.modes.filter((m) => modeRank(fam, m.id, base) <= 3) }
  }, [remoteProvider, agent.provider, agent.agentHostId, localProvider, remote.trusted])
  const displayAgent = useMemo(() => {
    if (!agent.agentHostId || remote.trusted) return agent
    const fam = provider?.family ?? agent.provider
    return { ...agent, modes: agent.modes.filter((m) => modeRank(fam, m.id, provider) <= 3) }
  }, [agent, provider, remote.trusted])
  const target = useMemo(
    () => liveTarget(displayAgent, provider, (p, m) => continueIn(agent, p, m)),
    [displayAgent, agent, provider],
  )
  return (
    <ProvidersOf value={mergedProviders}>
      <ModelPicker target={target} />
      <AccessMode target={target} />
    </ProvidersOf>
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
  const dm = offeredModels(provider).find((m) => m.id === d.model)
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
  const offers = (p: Provider) => !!choice.model && offeredModels(p).some((m) => m.id === choice.model)
  const own = usable.find((p) => p.id === choice.provider)
  if (!own || !choice.model || offers(own)) return choice
  const other = usable.find((p) => p.id !== own.id && offers(p))
  if (!other) return choice
  const m = offeredModels(other).find((x) => x.id === choice.model)!
  return {
    provider: other.id,
    model: m.id,
    thinkingId: m.defaultLevel ?? m.levels[0]?.[0],
    modeId: other.defaultMode ?? other.modes[0]?.id,
  }
}
