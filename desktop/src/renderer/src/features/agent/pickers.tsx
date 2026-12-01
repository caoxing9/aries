// The agent's controls under the composer, as the NSH app's: the model
// picker (with its reasoning and features) and the access mode beside it.

import { useMemo } from 'react'
import { type Agent, type Provider, providerAvailable } from '@sophon/core/model'
import { type NewAgentChoice, useApp } from '@/store/app'
import { useSettings } from '@/store/settings'
import { choiceFor, draftTarget, liveTarget, localModels, useDraftFeatureList } from '../composer/controls'
import { offeredModels } from '../pages/agentsLib'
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
  // Settings › Agents & models › Default model, when its agent offers it now; else the one used last.
  const d = useSettings.getState().defaultModel
  const dp = d && usable.find((p) => p.id === d.provider)
  const dm = dp ? offeredModels(dp, localModels(dp.id)).find((m) => m.id === d!.model) : undefined
  if (d && dp && dm) {
    const thinking = d.thinking && dm.levels.some(([id]) => id === d.thinking) ? d.thinking : (dm.defaultLevel ?? dm.levels[0]?.[0])
    return { provider: dp.id, model: dm.id, thinkingId: thinking, modeId: dp.defaultMode }
  }
  if (last && usable.some((p) => p.id === last.provider)) return last
  return choiceFor(usable.find((p) => p.id === 'claude') ?? usable[0])
}
