import { create } from 'zustand'

interface CommandDockState {
  agentId: string | null
  stepsOpen: boolean
}

export const useCommandDock = create<CommandDockState>(() => ({
  agentId: null,
  stepsOpen: false,
}))

export function toggleStepsDock(agentId: string): void {
  useCommandDock.setState((s) => {
    if (s.agentId === agentId && s.stepsOpen) return { agentId: null, stepsOpen: false }
    return { agentId, stepsOpen: true }
  })
}

export function closeCommandDock(): void {
  useCommandDock.setState((s) => (!s.stepsOpen ? s : { ...s, stepsOpen: false }))
}
