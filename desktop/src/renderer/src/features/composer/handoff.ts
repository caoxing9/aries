// A conversation continued in another agent (a model of another agent
// picked in an open conversation): opens the structured handoff dialog
// (in-place segment switch or clean conversation with an editable brief).

import type { Agent } from '@aries/core/model'
import { openHandoffDialog } from '../orchestration'
import { forbiddenModel } from './controls'

export function continueIn(agent: Agent, provider: string, model: string): void {
  if (!agent.workspaceId || forbiddenModel(model, '')) return
  openHandoffDialog(agent, provider, model || undefined, 'in_place')
}
