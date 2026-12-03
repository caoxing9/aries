// A conversation continued in another agent (a model of another agent
// picked in an open conversation): opens the structured handoff dialog
// (in-place segment switch or clean conversation with an editable brief).

import type { Agent } from '@aries/core/model'
import type { NewAgentChoice } from '@/store/app'
import { openHandoffDialog } from '../orchestration'
import { forbiddenModel } from './controls'

/** The choice a workspace's next draft starts on, once. */
const handoffs = new Map<string, NewAgentChoice>()

export function continueIn(agent: Agent, provider: string, model: string): void {
  if (!agent.workspaceId || forbiddenModel(model, '')) return
  openHandoffDialog(agent, provider, model || undefined, 'in_place')
}

/** The choice handed over to workspace `id`'s draft, taken. */
export function takeHandoff(workspaceId: string): NewAgentChoice | undefined {
  const c = handoffs.get(workspaceId)
  handoffs.delete(workspaceId)
  return c
}
