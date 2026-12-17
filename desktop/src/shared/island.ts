// The island at the notch (`src/main/island.ts`): what the app's page tells
// it to show, and what it asks back. The page works it out from its agents,
// as the phone's Live Activity is worked out by the service.

/** In English and Chinese, said alike on the island and in the menu of Aries's mark in the menu bar. */
export const OPEN_ARIES = ['Open Aries', '打开 Aries'] as const
export const NEW_CONVERSATION = ['New conversation', '新建会话'] as const

/**
 * `waiting` for an approval, `question` for an answer, `running`, `failed`, `limited` (stopped by the usage limit,
 * it goes on by itself once that lifts), `done` (finished, not read).
 */
export type IslandStage = 'waiting' | 'question' | 'running' | 'failed' | 'limited' | 'done'

export interface IslandRow {
  /** The agent's id. */
  id: string
  title: string
  stage: IslandStage
  /** The agent's provider family (`claude`, `codex`…), for its mark. */
  provider: string
  /** What it waits on (the command, the question), or failed of; else empty. */
  detail: string
  /** The approval it waits for, answered from the island. */
  permissionId?: string
  /** That approval's actions other than allow and deny, as buttons (a question's options). */
  options?: { id: string; label: string }[]
  /** When its turn began (running, waiting) or ended (ms); `limited`: when it goes on. */
  at: number
}

export interface IslandState {
  rows: IslandRow[]
  waiting: number
  running: number
  failed: number
  /** Waiting for the usage limit to lift. */
  limited: number
  /** Ended well: those that failed are not among them. */
  done: number
  /** The page's language. */
  zh: boolean
  /** Counts up with each change that is heard (the island gives a little bounce). */
  bump: number
  /** What is left of each provider family's plan (its week, else its 5 hours), in percent. */
  usage: { id: string; name: string; left: number; count?: number; segments?: number[] }[]
}

/** Where the island sits: over the notch, or (no notch) under the menu bar. */
export interface IslandPlace {
  notch: boolean
  /** The notch's width and the menu bar's height, in points. */
  notchWidth: number
  barHeight: number
  /** In the popover under Aries's mark in the menu bar (no notch): open, as wide as its window. */
  menuBar?: boolean
}

/** What the island asks of the app's page. */
export type IslandAsk =
  | { kind: 'open'; agentId: string }
  | { kind: 'new' }
  | { kind: 'answer'; agentId: string; permissionId: string; allow: boolean; actionId?: string }

/** The counts' side of Aries's mark in the menu bar. */
export type MenuBarSide = 'left' | 'right'

/** Main asks the popover's page to draw Aries's mark with the counts beside it (`island/trayImage.ts`). */
export interface TrayDraw {
  waiting: number
  running: number
  failed: number
  limited: number
  done: number
  /** The mark (its template picture at twice its size), as a data URL. */
  mark: string
  /** Which side of the mark the counts go (Settings › Notch and menu bar). */
  side: MenuBarSide
  /** Handed back with the picture, so a late one is let go. */
  key: number
}

/** The island page's bridge (`src/preload/island.ts`). */
export interface IslandBridge {
  onState: (listener: (state: IslandState) => void) => () => void
  onPlace: (listener: (place: IslandPlace) => void) => () => void
  /** The pointer is over the island (it takes clicks) or not (they go through to what is under it). */
  setInteractive: (on: boolean) => void
  ask: (ask: IslandAsk) => void
  /** Aries's window in front, as it was left. */
  openAries: () => void
  /** Listening: the latest state and place, again. */
  ready: () => void
  /** In the menu bar's popover: how tall what it draws is (its window follows). */
  setSize: (height: number) => void
  /** In the menu bar's popover: main asks for the mark's picture with the counts. */
  onTrayDraw: (listener: (ask: TrayDraw) => void) => () => void
  /** That picture, as a PNG data URL at twice its size. */
  trayImage: (key: number, dataUrl: string) => void
}
