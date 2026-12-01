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
  /** How the conversation shows the agent's work (the NSH app's `toolCalls`): one line a turn, or each step as it happens. */
  toolCalls: 'quiet' | 'stream'
  /** Where a reply's web links open: asked the first time, then the browser beside the conversation or the default one. */
  linkOpen: 'ask' | 'sophon' | 'system'
}

const KEY = 'sophon.settings'

export const defaultSettings: Settings = {
  sendBehavior: 'steer',
  notifyOnFinish: true,
  notifyOnAttention: true,
  appearance: 'system',
  diffLayout: 'unified',
  language: 'auto',
  toolCalls: 'quiet',
  linkOpen: 'ask',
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
