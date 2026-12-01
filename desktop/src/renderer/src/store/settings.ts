// What the user sets for this app (not the service's own config): kept in
// localStorage. Feature modules read and add to it.

import { create } from 'zustand'

import type { Lang } from '@/i18n'

export type SendBehavior = 'steer' | 'interrupt' | 'queue'

export interface Settings {
  /** What a message sent while the agent works does: joins the turn, stops it, or waits for it. */
  sendBehavior: SendBehavior
  /** System notifications when an agent finishes or needs you. */
  notifyOnFinish: boolean
  notifyOnAttention: boolean
  /** `system` follows macOS. */
  appearance: 'system' | 'light' | 'dark'
  /** Diffs side by side or in one column. */
  diffLayout: 'split' | 'unified'
  /** The UI's language: the system's, English or Chinese. */
  language: Lang
  /** The models starred in the model picker (`provider:model`). */
  favoriteModels: string[]
  /** Models left out of the picker, by provider. */
  hiddenModels: Record<string, string[]>
  /** A provider's models in the order chosen in Settings. */
  modelOrder: Record<string, string[]>
  /** How the conversation shows the agent's work (the NSH app's `toolCalls`): one line a turn, or each step as it happens. */
  toolCalls: 'quiet' | 'stream'
  /** Where a reply's web links open: asked the first time, then the browser beside the conversation or the default one. */
  linkOpen: 'ask' | 'sophon' | 'system'
  /** This Mac stays awake while its agents run: not, idle sleep held off, or the display on too (`src/awake.rs`). */
  keepAwake: 'off' | 'on' | 'display'
  /** ⌘1–⌘9 open the sidebar's first nine rows (their numbers show while ⌘ is held). */
  numberShortcuts: boolean
  /** The interface's font family (`fontFamily`); empty, the system's. */
  fontFamily: string
  /** The font of code, terminals and numbers (`monoFontFamily`); empty, Menlo. */
  monoFontFamily: string
  /** The interface's base text size in points, 11 to 20 (`fontSize`). */
  fontSize: number
}

const KEY = 'sophon.settings'

export const defaultSettings: Settings = {
  // As the NSH app: a message written while the agent works waits its turn.
  sendBehavior: 'queue',
  notifyOnFinish: true,
  notifyOnAttention: true,
  appearance: 'system',
  // A diff tab opens side by side, as the NSH app's.
  diffLayout: 'split',
  language: 'auto',
  favoriteModels: [],
  hiddenModels: {},
  modelOrder: {},
  toolCalls: 'quiet',
  linkOpen: 'ask',
  keepAwake: 'on',
  numberShortcuts: true,
  fontFamily: '',
  monoFontFamily: '',
  fontSize: 14,
}

function load(): Settings {
  try {
    return { ...defaultSettings, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>) }
  } catch {
    return defaultSettings
  }
}

export const useSettings = create<Settings>(load)

useSettings.subscribe((settings) => localStorage.setItem(KEY, JSON.stringify(settings)))

export function updateSettings(patch: Partial<Settings>): void {
  useSettings.setState(patch)
}
