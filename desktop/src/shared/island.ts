export const OPEN_ARIES = ['Open Aries', '打开 Aries'] as const
export const NEW_CONVERSATION = ['New conversation', '新建会话'] as const

export type IslandStage = 'waiting' | 'question' | 'running' | 'failed' | 'limited' | 'done'

export interface IslandRow {
  id: string
  title: string
  stage: IslandStage
  provider: string
  detail: string
  permissionId?: string
  options?: { id: string; label: string }[]
  at: number
}

export interface IslandState {
  rows: IslandRow[]
  waiting: number
  running: number
  failed: number
  limited: number
  done: number
  zh: boolean
  bump: number
  usage: { id: string; name: string; left: number; count?: number; segments?: number[] }[]
}

export interface IslandPlace {
  notch: boolean
  notchWidth: number
  barHeight: number
  menuBar?: boolean
}

export type IslandAsk =
  | { kind: 'open'; agentId: string }
  | { kind: 'new' }
  | { kind: 'answer'; agentId: string; permissionId: string; allow: boolean; actionId?: string }

export type MenuBarSide = 'left' | 'right'

export interface TrayDraw {
  waiting: number
  running: number
  failed: number
  limited: number
  done: number
  mark: string
  side: MenuBarSide
  key: number
}

export interface IslandBridge {
  onState: (listener: (state: IslandState) => void) => () => void
  onPlace: (listener: (place: IslandPlace) => void) => () => void
  setInteractive: (on: boolean) => void
  ask: (ask: IslandAsk) => void
  openAries: () => void
  ready: () => void
  setSize: (height: number) => void
  onTrayDraw: (listener: (ask: TrayDraw) => void) => () => void
  trayImage: (key: number, dataUrl: string) => void
}
