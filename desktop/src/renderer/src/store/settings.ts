import { create } from 'zustand'

import { type AppIconId, DEFAULT_APP_ICON, isAppIconId } from '@aries/core/appIcons'
import { TURN_DURATION_PLACEMENTS, type TurnDurationPlacement } from '@aries/core/fold'
import {
  clampSidebarTreeMaxVisible,
  DEFAULT_SIDEBAR_TREE_MAX_VISIBLE,
  DEFAULT_SUBTASK_NAME_FORMAT,
  DEFAULT_SUBTASK_SORT_ORDER,
  isSubtaskNameFormat,
  isSubtaskSortOrder,
  type SubtaskNameFormat,
  type SubtaskSortOrder,
} from '@aries/core/subagents'
import type { Lang } from '@/i18n'
import { share } from './share'

export type SendBehavior = 'steer' | 'interrupt' | 'queue'

export type UsageDisplayMode = 'conversation' | 'all'

export type OrchestrationDisplay = 'inline' | 'sidebar-tree'

export type DefaultPermission = 'default' | 'ask' | 'edits' | 'plan' | 'auto' | 'full'

export type PreferredEditor = 'cursor' | 'vscode' | 'zed'

export type NotifyWhen = 'never' | 'away' | 'always'
export type UpdateEvery = '5m' | 'hour' | 'day' | 'manual'

export const USAGE_REFRESH_EVERY = ['manual', '5m', '10m', '30m', 'hour'] as const
export type UsageRefreshEvery = (typeof USAGE_REFRESH_EVERY)[number]

export interface DefaultModel {
  provider: string
  model: string
  thinking?: string
}

export interface ColorTheme {
  preset: string
  background: string | null
  accent: string | null
}

export interface Settings {
  sendBehavior: SendBehavior
  notifyOnFinish: boolean
  notifyOnAttention: boolean
  notifyFinished: NotifyWhen
  notifyApproval: boolean
  alertSound: AlertSound
  colorTheme: ColorTheme
  compact: boolean
  contentWidth: 'standard' | 'wide' | 'full'
  contentWidthPercent: number
  bubbleColor: string | null
  tableLines: 'grid' | 'rows'
  sidebarTone: 'same' | 'soft' | 'strong'
  linkColor: 'accent' | 'blue' | 'text'
  codeTheme: 'github' | 'dracula' | 'solarized' | 'nord'
  readFont: string
  messageSize: number
  codeSize: number
  lineHeight: 'tight' | 'normal' | 'loose'
  paragraph: 'small' | 'normal' | 'large'
  bubbleStyle: 'bubble' | 'line' | 'plain'
  bubbleSide: 'right' | 'left'
  bubbleRadius: number
  tableZebra: boolean
  showDiskUsage: boolean
  usageSummary: boolean
  usageDisplayMode: UsageDisplayMode
  usageRefreshEvery: UsageRefreshEvery
  timestamps: boolean
  radius: number
  composerShape: 'round' | 'soft' | 'square'
  vibrancy: boolean
  motion: 'on' | 'reduced'
  defaultModel: DefaultModel | null
  defaultPermission: DefaultPermission
  dictationKey: string | null
  dictationEngine: 'system' | 'sense-voice' | 'qwen3-asr' | 'cloud'
  dictationSound: boolean
  appearance: 'system' | 'light' | 'dark'
  appIcon: AppIconId
  diffLayout: 'split' | 'unified'
  language: Lang
  favoriteModels: string[]
  hiddenModels: Record<string, string[]>
  modelOrder: Record<string, string[]>
  toolCalls: 'quiet' | 'stream'
  turnDuration: TurnDurationPlacement
  linkOpen: 'ask' | 'aries' | 'system'
  htmlOpen: 'aries' | 'system'
  keepAwake: 'off' | 'on' | 'display'
  lidAwake: 'off' | 'power' | 'always'
  lidWhen: 'running' | 'always'
  updateEvery: UpdateEvery
  numberShortcuts: boolean
  customGroups: boolean
  fontFamily: string
  monoFontFamily: string
  fontSize: number
  orchestrationDisplay: OrchestrationDisplay
  showCompletedSubtasks: boolean
  sidebarTreeMaxVisible: number
  subtaskSortOrder: SubtaskSortOrder
  subtaskNameFormat: SubtaskNameFormat
  preferredEditor: PreferredEditor
  hiddenUsage: string[]
  notchIsland: NotchIsland
  menuBarIcon: NotchIsland
  menuBarSide: MenuBarSide
}

export type AlertSound = 'chiptune' | 'system' | 'none'

export const chiptuneHeard = (a: AlertSound) => a === 'chiptune'
export const systemSoundHeard = (a: AlertSound) => a === 'system'

const KEY = 'aries.settings'
const QUIET_KEY = 'aries.quiet-as-claude'
const SYNTHWAVE_KEY = 'aries.synthwave-default'
const HORNS_KEY = 'aries.horns-default'
const USAGE_ON_KEY = 'aries.usage-summary-default-on'

export const defaultSettings: Settings = {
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
  showDiskUsage: false,
  usageSummary: true,
  usageDisplayMode: 'conversation',
  usageRefreshEvery: 'manual',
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
  showCompletedSubtasks: true,
  sidebarTreeMaxVisible: DEFAULT_SIDEBAR_TREE_MAX_VISIBLE,
  subtaskSortOrder: DEFAULT_SUBTASK_SORT_ORDER,
  subtaskNameFormat: DEFAULT_SUBTASK_NAME_FORMAT,
  preferredEditor: 'cursor',
  hiddenUsage: [],
  notchIsland: 'auto',
  menuBarIcon: 'auto',
  menuBarSide: 'left',
}

export type NotchIsland = 'auto' | 'on' | 'off'
export type MenuBarSide = 'left' | 'right'

export function notchIslandOn(mode: NotchIsland, hasNotch: boolean): boolean {
  return mode === 'on' || (mode === 'auto' && hasNotch)
}

export function menuBarIconOn(mode: NotchIsland, hasNotch: boolean): boolean {
  return mode === 'on' || (mode === 'auto' && !hasNotch)
}

function load(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>
    if (saved.notifyFinished === undefined && saved.notifyOnFinish === false) saved.notifyFinished = 'never'
    if (localStorage.getItem(QUIET_KEY) !== '1') {
      if (saved.toolCalls && saved.toolCalls !== 'quiet') {
        saved.toolCalls = 'quiet'
        localStorage.setItem(KEY, JSON.stringify(saved))
      }
      localStorage.setItem(QUIET_KEY, '1')
    }
    if (localStorage.getItem(SYNTHWAVE_KEY) !== '1') {
      if (saved.appIcon === 'ember') {
        delete saved.appIcon
        localStorage.setItem(KEY, JSON.stringify(saved))
      }
      localStorage.setItem(SYNTHWAVE_KEY, '1')
    }
    if (localStorage.getItem(HORNS_KEY) !== '1') {
      if (saved.appIcon === 'synthwave') {
        delete saved.appIcon
        localStorage.setItem(KEY, JSON.stringify(saved))
      }
      localStorage.setItem(HORNS_KEY, '1')
    }
    if (localStorage.getItem(USAGE_ON_KEY) !== '1') {
      if (saved.usageSummary === false) {
        delete saved.usageSummary
        localStorage.setItem(KEY, JSON.stringify(saved))
      }
      localStorage.setItem(USAGE_ON_KEY, '1')
    }
    const island = saved.notchIsland as NotchIsland | boolean | undefined
    if (typeof island === 'boolean') saved.notchIsland = island ? 'auto' : 'off'
    const old = saved as { notifySound?: boolean; notchSound?: boolean }
    if (saved.alertSound === undefined && (old.notifySound !== undefined || old.notchSound !== undefined)) {
      const chip = old.notchSound !== false
      const system = old.notifySound !== false
      saved.alertSound = chip ? 'chiptune' : system ? 'system' : 'none'
    }
    delete old.notifySound
    delete old.notchSound
    if ((saved.alertSound as string) === 'both') saved.alertSound = 'chiptune'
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
    if (
      saved.orchestrationDisplay !== undefined &&
      saved.orchestrationDisplay !== 'inline' &&
      saved.orchestrationDisplay !== 'sidebar-tree'
    ) {
      delete saved.orchestrationDisplay
    }
    if (
      saved.usageDisplayMode !== undefined &&
      saved.usageDisplayMode !== 'conversation' &&
      saved.usageDisplayMode !== 'all'
    ) {
      delete saved.usageDisplayMode
    }
    if (saved.usageRefreshEvery !== undefined && !USAGE_REFRESH_EVERY.includes(saved.usageRefreshEvery)) {
      delete saved.usageRefreshEvery
    }
    if (saved.sidebarTreeMaxVisible !== undefined) {
      saved.sidebarTreeMaxVisible = clampSidebarTreeMaxVisible(saved.sidebarTreeMaxVisible)
    }
    if (saved.subtaskSortOrder !== undefined && !isSubtaskSortOrder(saved.subtaskSortOrder)) {
      delete saved.subtaskSortOrder
    }
    if (saved.subtaskNameFormat !== undefined && !isSubtaskNameFormat(saved.subtaskNameFormat)) {
      delete saved.subtaskNameFormat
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
  } catch {}
})

export function updateSettings(patch: Partial<Settings>): void {
  if (patch.notifyFinished) patch = { ...patch, notifyOnFinish: patch.notifyFinished !== 'never' }
  if (patch.sidebarTreeMaxVisible !== undefined) {
    patch = { ...patch, sidebarTreeMaxVisible: clampSidebarTreeMaxVisible(patch.sidebarTreeMaxVisible) }
  }
  useSettings.setState(patch)
}
