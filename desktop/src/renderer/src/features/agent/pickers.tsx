// The agent's controls under the composer, as the NSH app's: the model
// picker (with its reasoning and features) and the access mode beside it.

import { useMemo } from 'react'
import { type Agent, type Provider, providerAvailable } from '@/lib/model'
import { type NewAgentChoice, useApp } from '@/store/app'
import { choiceFor, draftTarget, liveTarget, useDraftFeatureList } from '../composer/controls'
import { AccessMode, ModelPicker } from '../composer/ModelPicker'
import { continueIn } from '../composer/handoff'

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
export function DraftPickers({ value, onChange, cwd }: { value: NewAgentChoice; onChange: (value: NewAgentChoice) => void; cwd?: string }) {
  const providers = useApp((s) => s.providers)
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
 * still there, else Claude Code, else the first that can run.
 */
export function initialChoice(providers: Provider[], last: NewAgentChoice | null): NewAgentChoice {
  const usable = providers.filter(providerAvailable)
  if (last && usable.some((p) => p.id === last.provider)) return last
  return choiceFor(usable.find((p) => p.id === 'claude') ?? usable[0])
}
