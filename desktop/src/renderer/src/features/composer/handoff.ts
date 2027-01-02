import type { Agent } from '@aries/core/model'
import { openHandoffDialog } from '../orchestration'
import { forbiddenModel } from './controls'

export function continueIn(agent: Agent, provider: string, model: string): void {
  if (!agent.workspaceId || forbiddenModel(model, '')) return
  openHandoffDialog(agent, provider, model || undefined, 'in_place', undefined, null)
}
