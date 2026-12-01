// What the user sets for this app (not the service's own config): kept in
// localStorage. Feature modules read and add to it.

import { create } from 'zustand'

import type { Lang } from '@/i18n'

export type SendBehavior = 'steer' | 'interrupt' | 'queue'

/** Where a reply's web links open: beside the conversation, or the default browser. */
export type LinkOpen = 'sophon' | 'system'

/** When a finished turn is told: never, only while Sophon is not in front, or always. */
export type NotifyWhen = 'never' | 'away' | 'always'

/** What a new conversation starts with (Settings › Agents & models); `null`: the one used last. */
export interface DefaultModel {
  provider: string
  model: string
  thinking?: string
}

/** The colour theme: a preset (`''`: Ivory & Clay), or a background and an accent of one's own (`#rrggbb`). */
export interface ColorTheme {
  preset: string
  background: string | null
  accent: string | null
}

export interface Settings {
  /** What a message sent while the agent works does: joins the turn, stops it, or waits for it. */
  sendBehavior: SendBehavior
  /** System notifications when an agent finishes or needs you (`notifyOnFinish`: `notifyFinished` is not `never`). */
  notifyOnFinish: boolean
  /** Questions and errors. */
  notifyOnAttention: boolean
  /** A finished turn: when it is told. */
  notifyFinished: NotifyWhen
  /** An agent waiting for an approval. */
  notifyApproval: boolean
  /** The system's sound with them. */
  notifySound: boolean
  /** How the conversation shows tool calls: each step, or folded into one line. */
  toolDisplay: 'stream' | 'quiet'
  /** ⌘1–9 switch conversations. */
  numberShortcuts: boolean
  /** Keeps this Mac (or its screen too) awake while agents run. */
  keepAwake: 'off' | 'on' | 'display'
  colorTheme: ColorTheme
  /** The interface's font, and the code font (`null`: the defaults). */
  fontFamily: string | null
  monoFontFamily: string | null
  /** The interface's text size, in points (11–20, by halves). */
  fontSize: number
  /** Tighter rows and gaps. */
  compact: boolean
  /** How wide the conversation and the composer go. */
  contentWidth: 'standard' | 'wide' | 'full'
  defaultModel: DefaultModel | null
  /** Starred models, `provider:model`. */
  favoriteModels: string[]
  /** Models kept out of the picker, by provider. */
  hiddenModels: Record<string, string[]>
  /** The order of a provider's models, as moved in Settings. */
  modelOrder: Record<string, string[]>
  /** `system` follows macOS. */
  appearance: 'system' | 'light' | 'dark'
  /** Diffs side by side or in one column. */
  diffLayout: 'split' | 'unified'
  /** The UI's language: the system's, English or Chinese. */
  language: Lang
  /** Where links in replies open; `null`: asked the first time (Settings › General). */
  linkOpen: LinkOpen | null
}

const KEY = 'sophon.settings'

export const defaultSettings: Settings = {
  sendBehavior: 'steer',
  notifyOnFinish: true,
  notifyOnAttention: true,
  notifyFinished: 'away',
  notifyApproval: true,
  notifySound: true,
  toolDisplay: 'stream',
  numberShortcuts: true,
  keepAwake: 'on',
  colorTheme: { preset: '', background: null, accent: null },
  fontFamily: null,
  monoFontFamily: null,
  fontSize: 14,
  compact: false,
  contentWidth: 'standard',
  defaultModel: null,
  favoriteModels: [],
  hiddenModels: {},
  modelOrder: {},
  appearance: 'system',
  diffLayout: 'unified',
  language: 'auto',
  linkOpen: null,
}

function load(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>
    // Kept before there was a choice of when: off stays off.
    if (saved.notifyFinished === undefined && saved.notifyOnFinish === false) saved.notifyFinished = 'never'
    return { ...defaultSettings, ...saved }
  } catch {
    return defaultSettings
  }
}

/** A text size as set: within what the layout holds, in half points. */
export const fontSizeOf = (points: number): number => Math.round(Math.min(20, Math.max(11, points)) * 2) / 2

export const useSettings = create<Settings>(load)

useSettings.subscribe((settings) => localStorage.setItem(KEY, JSON.stringify(settings)))

export function updateSettings(patch: Partial<Settings>): void {
  if (patch.notifyFinished) patch = { ...patch, notifyOnFinish: patch.notifyFinished !== 'never' }
  useSettings.setState(patch)
}
