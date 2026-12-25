// The agent's controls under the composer: the model
// picker (with its reasoning and features) and the access mode beside it.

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

/** The live agent's model, reasoning, features and mode, changed in place. */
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

/** The choices for an agent not started yet: its agent and model (one picker), reasoning, features and mode. */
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

/**
 * What a new agent starts with: the last choice while its provider is
 * still there, else Claude Code, else the first that can run. `ownMode`:
 * in its provider's default mode, not the last choice's.
 */
export function initialChoice(providers: Provider[], last: NewAgentChoice | null, ownMode = false): NewAgentChoice {
  const usable = providers.filter(providerAvailable)
  const { defaultModel: d, defaultPermission } = useSettings.getState()
  // Settings › Agents & models › Default model, when its agent offers it now; else the one used last.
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

/**
 * The agents of a computer the user trusts fully: one starts in the mode that
 * asks nothing, unless Settings names another as the default permission.
 */
export const trustedAgents = (providers: Provider[]): Provider[] =>
  providers.map((p) => ({ ...p, defaultMode: resolveDefaultMode(p, 'full') }))

/** Settings › Agents & models › Default model with its reasoning and the default permission, when it is `provider`'s and offered now. */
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

/**
 * What a session brought in from `provider`'s CLI is asked to start with: Settings' default model when it is
 * that agent's, else the agent's own default; the default permission. The service keeps the model and effort
 * the session ran on last over these, where its record says them.
 */
export function importChoice(provider: Provider | undefined): NewAgentChoice {
  return (provider && settingsChoice(provider)) || choiceFor(provider)
}

/**
 * `choice` with its model's own agent: a model only another agent offers
 * (GPT under Claude Code, saved by a picker that lost the agent's switch)
 * goes back to that agent, with its defaults.
 */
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
