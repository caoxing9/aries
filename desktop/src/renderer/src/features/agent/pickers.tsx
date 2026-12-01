import { useSettings } from '@/store/settings'
import { Brain, Cpu, Shield, Sparkles } from 'lucide-react'
import { Picker } from '@/components/picker'
import { type Agent, defaultModel, type Provider, providerAvailable } from '@/lib/model'
import { type NewAgentChoice, setAgentMode, setAgentModel, setAgentThinking, useApp } from '@/store/app'

/** The live agent's model, thinking and mode, changed in place. */
export function AgentPickers({ agent }: { agent: Agent }) {
  const provider = useApp((s) => s.providers.find((p) => p.id === agent.provider))
  const model = provider?.models.find((m) => m.id === agent.model)
  const modes = agent.modes.length ? agent.modes : (provider?.modes ?? [])
  return (
    <>
      {provider && provider.models.length > 0 && (
        <Picker
          label="Model"
          icon={<Cpu />}
          value={agent.model}
          placeholder={agent.model ?? 'Model'}
          options={provider.models.map((m) => ({ id: m.id, label: m.label, description: m.description }))}
          onChange={(id) => setAgentModel(agent.id, id)}
        />
      )}
      {model && model.thinking.length > 0 && (
        <Picker
          label="Thinking"
          icon={<Brain />}
          value={agent.thinkingId ?? model.defaultThinking}
          options={model.thinking}
          onChange={(id) => setAgentThinking(agent.id, id)}
        />
      )}
      {modes.length > 0 && (
        <Picker label="Mode" icon={<Shield />} value={agent.modeId} options={modes} onChange={(id) => setAgentMode(agent.id, id)} />
      )}
    </>
  )
}

/** The choices for an agent not started yet: provider, model, thinking, mode. */
export function DraftPickers({ value, onChange }: { value: NewAgentChoice; onChange: (value: NewAgentChoice) => void }) {
  const providers = useApp((s) => s.providers).filter(providerAvailable)
  const provider = providers.find((p) => p.id === value.provider)
  const model = provider?.models.find((m) => m.id === value.model)
  return (
    <>
      {providers.length > 1 && (
        <Picker
          label="Agent"
          icon={<Sparkles />}
          value={value.provider}
          options={providers.map((p) => ({ id: p.id, label: p.label }))}
          onChange={(id) => onChange(choiceFor(providers.find((p) => p.id === id)))}
        />
      )}
      {provider && provider.models.length > 0 && (
        <Picker
          label="Model"
          icon={<Cpu />}
          value={value.model}
          options={provider.models.map((m) => ({ id: m.id, label: m.label, description: m.description }))}
          onChange={(id) => {
            const next = provider.models.find((m) => m.id === id)
            onChange({ ...value, model: id, thinkingId: next?.defaultThinking })
          }}
        />
      )}
      {model && model.thinking.length > 0 && (
        <Picker
          label="Thinking"
          icon={<Brain />}
          value={value.thinkingId}
          options={model.thinking}
          onChange={(id) => onChange({ ...value, thinkingId: id })}
        />
      )}
      {provider && provider.modes.length > 0 && (
        <Picker
          label="Mode"
          icon={<Shield />}
          value={value.modeId}
          options={provider.modes}
          onChange={(id) => onChange({ ...value, modeId: id })}
        />
      )}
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
  const dm = dp?.models.find((m) => m.id === d!.model)
  if (d && dp && dm) {
    const thinking = d.thinking && dm.thinking.some((o) => o.id === d.thinking) ? d.thinking : (dm.defaultThinking ?? dm.thinking[0]?.id)
    return { provider: dp.id, model: dm.id, thinkingId: thinking, modeId: dp.defaultMode }
  }
  if (last && usable.some((p) => p.id === last.provider)) return last
  return choiceFor(usable.find((p) => p.id === 'claude') ?? usable[0])
}

/** A provider's defaults. */
export function choiceFor(provider: Provider | undefined): NewAgentChoice {
  if (!provider) return { provider: '' }
  const model = defaultModel(provider)
  return { provider: provider.id, model: model?.id, thinkingId: model?.defaultThinking, modeId: provider.defaultMode }
}
