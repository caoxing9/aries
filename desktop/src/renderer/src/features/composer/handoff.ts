// A conversation continued in another agent (a model of another agent
// picked in an open conversation): it is forked, and the new agent's draft
// opens on that agent and model with the conversation attached, as the
// NSH app's `continue_in`.

import type { Agent } from '@sophon/core/model'
import type { NewAgentChoice } from '@/store/app'
import { useApp } from '@/store/app'
import { fork } from '../conversation/store'
import { choiceFor, forbiddenModel } from './controls'

/** The choice a workspace's next draft starts on, once. */
const handoffs = new Map<string, NewAgentChoice>()

export function continueIn(agent: Agent, provider: string, model: string): void {
  if (!agent.workspaceId || forbiddenModel(model, '')) return
  const p = useApp.getState().providers.find((x) => x.id === provider)
  const base = choiceFor(p)
  const m = p?.models.find((x) => x.id === model)
  handoffs.set(agent.workspaceId, { ...base, model: model || base.model, thinkingId: m?.defaultThinking ?? base.thinkingId })
  void fork(agent)
}

/** The choice handed over to workspace `id`'s draft, taken. */
export function takeHandoff(workspaceId: string): NewAgentChoice | undefined {
  const c = handoffs.get(workspaceId)
  handoffs.delete(workspaceId)
  return c
}
