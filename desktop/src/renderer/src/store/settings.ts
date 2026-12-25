// What the user sets for this app (not the service's own config): kept in
// localStorage. Feature modules read and add to it.

import { create } from 'zustand'

import { type AppIconId, DEFAULT_APP_ICON, isAppIconId } from '@aries/core/appIcons'
import { TURN_DURATION_PLACEMENTS, type TurnDurationPlacement } from '@aries/core/fold'
import type { Lang } from '@/i18n'
import { share } from './share'

export type SendBehavior = 'steer' | 'interrupt' | 'queue'

/** Where supervised orchestration child workers are shown: inline inside the conversation or as a sidebar tree. */
export type OrchestrationDisplay = 'inline' | 'sidebar-tree'

/** Default access/permission level for new conversations, mapped to each provider's native mode. */
export type DefaultPermission = 'default' | 'ask' | 'edits' | 'plan' | 'auto' | 'full'

/** Preferred local code editor for quick-opening workspaces. */
export type PreferredEditor = 'cursor' | 'vscode' | 'zed'

/** Where a reply's web links open: beside the conversation, or the default browser. */
export type LinkOpen = 'aries' | 'system'

/** When a finished turn is told: never, only while Aries is not in front, or always. */
export type NotifyWhen = 'never' | 'away' | 'always'
/** How often the app looks for an update. */
export type UpdateEvery = '5m' | 'hour' | 'day' | 'manual'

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
  /**
   * What is heard when an agent waits for you, finishes or fails: Aries's own 8-bit sound, the system notification's
   * sound, or nothing (Settings › Notifications › Sound). One of them, never both at once.
   */
  alertSound: AlertSound
  colorTheme: ColorTheme
  /** Tighter rows and gaps. */
  compact: boolean
  /** How wide the conversation and the composer go. */
  contentWidth: 'standard' | 'wide' | 'full'
  /** Wide's share of the room, in percent (50–100). */
  contentWidthPercent: number
  /** The colour of one's own messages (`#rrggbb`); `null`: the theme's. */
  bubbleColor: string | null
  /** A table's lines in replies: between rows and columns, or rows only. */
  tableLines: 'grid' | 'rows'
  /** Settings › Appearance › Customize: the rest of the look (`features/pages/look.ts`). */
  sidebarTone: 'same' | 'soft' | 'strong'
  linkColor: 'accent' | 'blue' | 'text'
  codeTheme: 'github' | 'dracula' | 'solarized' | 'nord'
  /** The replies' font; `''`: the interface's. */
  readFont: string
  /** The conversation's text, in px (13–19). */
  messageSize: number
  /** Code blocks' text, in px (11–16). */
  codeSize: number
  lineHeight: 'tight' | 'normal' | 'loose'
  paragraph: 'small' | 'normal' | 'large'
  bubbleStyle: 'bubble' | 'line' | 'plain'
  bubbleSide: 'right' | 'left'
  /** One's own messages' corners, in px (4–24). */
  bubbleRadius: number
  tableZebra: boolean
  /** Each agent's plan left this week, at the conversation's top right. */
  usageSummary: boolean
  /** Each message's time, always shown (else under the pointer). */
  timestamps: boolean
  /** Cards', tables' and code blocks' corners, in px (0–16). */
  radius: number
  composerShape: 'round' | 'soft' | 'square'
  /** The sidebar shows the window's material through (macOS). */
  vibrancy: boolean
  motion: 'on' | 'reduced'
  /** What a new conversation starts with (Settings › Agents & models); `null`: the one used last. */
  defaultModel: DefaultModel | null
  /** Default permission mode for new conversations (Settings › Agents & models). */
  defaultPermission: DefaultPermission
  /** The dictation shortcut (Settings › General): `Fn`, macOS's own; a recorded one (`⌥Space`); `null`, none. */
  dictationKey: string | null
  /** What makes the words (Settings › General): macOS's dictation, a model the service runs, or a cloud service set up there. */
  dictationEngine: 'system' | 'sense-voice' | 'qwen3-asr' | 'cloud'
  /** A sound when the service's dictation starts and stops (macOS's own has its own). */
  dictationSound: boolean
  /** `system` follows macOS. */
  appearance: 'system' | 'light' | 'dark'
  /** The Dock's icon while the app runs: the magic circle in one of its colours. */
  appIcon: AppIconId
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
  /** How the conversation shows the agent's work: one line a turn, or each step as it happens. */
  toolCalls: 'quiet' | 'stream'
  /** Where each turn's elapsed duration & trace trigger appear: four corners or hidden (`bottom-left` default). */
  turnDuration: TurnDurationPlacement
  /** Where a reply's web links open: asked the first time, then the browser beside the conversation or the default one. */
  linkOpen: 'ask' | 'aries' | 'system'
  /** Where a page file (HTML) a reply names opens: in the right panel, or in the default browser. */
  htmlOpen: 'aries' | 'system'
  /** This Mac stays awake while its agents run: not, idle sleep held off, or the display on too. */
  keepAwake: 'off' | 'on' | 'display'
  /** …and with its lid closed: not, only while plugged in, or always (it asks for the admin password once). */
  lidAwake: 'off' | 'power' | 'always'
  /** …while its agents run, or the whole time (the phone can reach it). */
  lidWhen: 'running' | 'always'
  /** How often Aries looks for a newer version of itself; `manual`, only when asked. */
  updateEvery: UpdateEvery
  /** ⌘1–⌘9 open the sidebar's first nine rows (their numbers show while ⌘ is held). */
  numberShortcuts: boolean
  /** The sidebar's own groups (a customer, a matter): "By group" in its organize menu and "Move to group" on its rows. */
  customGroups: boolean
  /** The interface's font family (`fontFamily`); empty, the system's. */
  fontFamily: string
  /** The font of code, terminals and numbers (`monoFontFamily`); empty, Menlo. */
  monoFontFamily: string
  /** The interface's base text size in points, 11 to 20 (`fontSize`). */
  fontSize: number
  /** Where supervised child workers appear: inside the conversation or as a tree under their parent in the sidebar. */
  orchestrationDisplay: OrchestrationDisplay
  /** Preferred external code editor for "Open in …". */
  preferredEditor: PreferredEditor
  /** The plans left out of the usage pill at the top right (their ids): they keep a line in its card, to bring back. */
  hiddenUsage: string[]
  /**
   * The agents at the notch (macOS; `src/main/island.ts`): `auto`, shown where the Mac has a notch (else not, its
   * pill under the menu bar standing out more than it helps); `on` or `off`, as turned in Settings › Notch.
   */
  notchIsland: NotchIsland
  /** Aries's mark in the menu bar, pressed for the island's page: `auto`, shown where the Mac has no notch. */
  menuBarIcon: NotchIsland
  /** Which side of that mark its counts go. */
  menuBarSide: MenuBarSide
}

export type AlertSound = 'chiptune' | 'system' | 'none'

/** Whether the 8-bit sound plays, and whether a system notification comes with its sound. */
export const chiptuneHeard = (a: AlertSound) => a === 'chiptune'
export const systemSoundHeard = (a: AlertSound) => a === 'system'

const KEY = 'aries.settings'
const QUIET_KEY = 'aries.quiet-as-claude'
const SYNTHWAVE_KEY = 'aries.synthwave-default'
const HORNS_KEY = 'aries.horns-default'
const USAGE_ON_KEY = 'aries.usage-summary-default-on'

export const defaultSettings: Settings = {
  // A message written while the agent works waits its turn.
  sendBehavior: 'queue',
  notifyOnFinish: true,
  notifyOnAttention: true,
  notifyFinished: 'away',
  notifyApproval: true,
  alertSound: 'chiptune',
  colorTheme: { preset: '', background: null, accent: null },
  compact: false,
  contentWidth: 'standard',
  contentWidthPercent: 80,
  bubbleColor: null,
  tableLines: 'grid',
  sidebarTone: 'soft',
  linkColor: 'accent',
  codeTheme: 'github',
  readFont: '',
  messageSize: 15,
  codeSize: 13,
  lineHeight: 'normal',
  paragraph: 'normal',
  bubbleStyle: 'bubble',
  bubbleSide: 'right',
  bubbleRadius: 18,
  tableZebra: false,
  usageSummary: true,
  timestamps: false,
  radius: 8,
  composerShape: 'round',
  vibrancy: true,
  motion: 'on',
  defaultModel: null,
  defaultPermission: 'default',
  dictationKey: 'Fn',
  dictationEngine: 'system',
  dictationSound: true,
  appearance: 'system',
  appIcon: DEFAULT_APP_ICON,
  // A diff tab opens side by side.
  diffLayout: 'split',
  language: 'auto',
  favoriteModels: [],
  hiddenModels: {},
  modelOrder: {},
  toolCalls: 'quiet',
  turnDuration: 'bottom-left',
  linkOpen: 'ask',
  htmlOpen: 'aries',
  keepAwake: 'on',
  lidAwake: 'off',
  lidWhen: 'always',
  updateEvery: '5m',
  numberShortcuts: true,
  customGroups: false,
  fontFamily: '',
  monoFontFamily: '',
  fontSize: 14,
  orchestrationDisplay: 'inline',
  preferredEditor: 'cursor',
  hiddenUsage: [],
  notchIsland: 'auto',
  menuBarIcon: 'auto',
  menuBarSide: 'left',
}

export type NotchIsland = 'auto' | 'on' | 'off'
/** The counts' side of Aries's mark in the menu bar (`src/shared/island.ts` has the same). */
export type MenuBarSide = 'left' | 'right'

/** The island shown: turned on, or left to itself on a Mac with a notch. */
export function notchIslandOn(mode: NotchIsland, hasNotch: boolean): boolean {
  return mode === 'on' || (mode === 'auto' && hasNotch)
}

/** The mark in the menu bar shown: turned on, or left to itself on a Mac without a notch. */
export function menuBarIconOn(mode: NotchIsland, hasNotch: boolean): boolean {
  return mode === 'on' || (mode === 'auto' && !hasNotch)
}

function load(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>
    // Kept before there was a choice of when: off stays off.
    if (saved.notifyFinished === undefined && saved.notifyOnFinish === false) saved.notifyFinished = 'never'
    // Quiet came to read as Claude's apps do (words in full, each run of steps a line): everyone starts there, once.
    if (localStorage.getItem(QUIET_KEY) !== '1') {
      if (saved.toolCalls && saved.toolCalls !== 'quiet') {
        saved.toolCalls = 'quiet'
        localStorage.setItem(KEY, JSON.stringify(saved))
      }
      localStorage.setItem(QUIET_KEY, '1')
    }
    // Synthwave became the app's own icon: Ember, kept as everyone's when it was the default, goes to it, once.
    if (localStorage.getItem(SYNTHWAVE_KEY) !== '1') {
      if (saved.appIcon === 'ember') {
        delete saved.appIcon
        localStorage.setItem(KEY, JSON.stringify(saved))
      }
      localStorage.setItem(SYNTHWAVE_KEY, '1')
    }
    // Then the horns did: Synthwave, kept as everyone's while it was the default, goes to them, once.
    if (localStorage.getItem(HORNS_KEY) !== '1') {
      if (saved.appIcon === 'synthwave') {
        delete saved.appIcon
        localStorage.setItem(KEY, JSON.stringify(saved))
      }
      localStorage.setItem(HORNS_KEY, '1')
    }
    // The usage chip was off by default for a while, and every save then kept that off: it comes back, once.
    if (localStorage.getItem(USAGE_ON_KEY) !== '1') {
      if (saved.usageSummary === false) {
        delete saved.usageSummary
        localStorage.setItem(KEY, JSON.stringify(saved))
      }
      localStorage.setItem(USAGE_ON_KEY, '1')
    }
    // The island was on or off before it followed the notch: on was only the default (then on without a notch too),
    // so it follows the notch now; off stays off.
    const island = saved.notchIsland as NotchIsland | boolean | undefined
    if (typeof island === 'boolean') saved.notchIsland = island ? 'auto' : 'off'
    // Two switches before one choice (the system's sound, the notch's 8-bit one): both on was heard twice, so the
    // 8-bit one alone; else whichever was on.
    const old = saved as { notifySound?: boolean; notchSound?: boolean }
    if (saved.alertSound === undefined && (old.notifySound !== undefined || old.notchSound !== undefined)) {
      const chip = old.notchSound !== false
      const system = old.notifySound !== false
      saved.alertSound = chip ? 'chiptune' : system ? 'system' : 'none'
    }
    delete old.notifySound
    delete old.notchSound
    // A choice since taken out (both at once): the 8-bit one.
    if ((saved.alertSound as string) === 'both') saved.alertSound = 'chiptune'
    // An icon since taken out of the picker: back to the app's own.
    if (saved.appIcon !== undefined && !isAppIconId(saved.appIcon)) delete saved.appIcon
    if (
      saved.turnDuration !== undefined &&
      !(TURN_DURATION_PLACEMENTS as readonly string[]).includes(saved.turnDuration)
    ) {
      delete saved.turnDuration
    }
    if (saved.menuBarSide !== undefined && saved.menuBarSide !== 'left' && saved.menuBarSide !== 'right') {
      delete saved.menuBarSide
    }
    return { ...defaultSettings, ...saved }
  } catch {
    return defaultSettings
  }
}

export const useSettings = create<Settings>(load)

share('settings', useSettings)

useSettings.subscribe((settings) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(settings))
  } catch {
    // Ignore when localStorage is unavailable (e.g. unit tests or private mode).
  }
})

export function updateSettings(patch: Partial<Settings>): void {
  if (patch.notifyFinished) patch = { ...patch, notifyOnFinish: patch.notifyFinished !== 'never' }
  useSettings.setState(patch)
}
