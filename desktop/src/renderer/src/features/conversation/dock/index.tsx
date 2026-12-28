import type { Agent } from '@aries/core/model'
import { useZh } from '@/i18n'
import { DockCrown } from './DockCrown'
import { DockInterruptStrip } from './DockInterruptStrip'
import { DockPopover } from './DockPopover'
import { useCommandDock } from './store'
import type { CommandDockModel } from './useCommandDockModel'

export { closeCommandDock, toggleStepsDock, useCommandDock } from './store'
export { type CommandDockModel, useCommandDockModel } from './useCommandDockModel'
export { CalmDot, childCalmTone } from './DockProgressRing'
export { LiveSubagentBatchCard, SettledSubagentBatchCard, type SettledBatchEntry } from './SubagentBatchCard'

export function CommandDock({ agent, model }: { agent: Agent; model: CommandDockModel }) {
  useZh()
  const stepsOpen = useCommandDock((s) => s.agentId === agent.id && s.stepsOpen)
  if (!model.visible) return null
  return (
    <div data-testid="command-dock">
      {stepsOpen && model.todos && <DockPopover todos={model.todos} />}
      <DockInterruptStrip agent={agent} model={model} />
      <DockCrown agent={agent} model={model} stepsOpen={stepsOpen} />
    </div>
  )
}
