import { Uniwind } from 'uniwind'
import { create } from 'zustand'
import { PATH_PREFERENCES, type PathPreference } from '@aries/bridge/host'
import type { SpeechEngine } from '@aries/core/dictation'
import { TURN_DURATION_PLACEMENTS, type TurnDurationPlacement } from '@aries/core/fold'
import {
  DEFAULT_SUBTASK_NAME_FORMAT,
  DEFAULT_SUBTASK_SORT_ORDER,
  normalizeSubtaskNameFormat,
  type SubtaskNameFormat,
  type SubtaskSortOrder,
} from '@aries/core/subagents'
import { setDefaultBehavior } from '@/features/chat/store'
import { type Lang, setLang } from '@/lib/i18n'
import { movedEarlier } from '@/lib/earlier'
import { keep, readKept } from '@/lib/keychain'

export type Appearance = 'system' | 'light' | 'dark'
export type ToolDisplay = 'quiet' | 'stream'
export type SendBehavior = 'steer' | 'interrupt' | 'queue'

export interface PushEvents {
  finished: boolean
  permission: boolean
  attention: boolean
  usage: boolean
  workers: boolean
}

export interface PushPrefs {
  on: boolean
  hide: boolean
  live: boolean
  events: PushEvents
}

export interface Settings {
  lang: Lang
  appearance: Appearance
  textSize: number
  toolDisplay: ToolDisplay
  turnDuration: TurnDurationPlacement
  sendBehavior: SendBehavior
  showCompletedSubtasks: boolean
  subtaskSortOrder: SubtaskSortOrder
  subtaskNameFormat: SubtaskNameFormat
  dictationEngine: SpeechEngine
  sounds: boolean
  connectPrefer: PathPreference
  push: PushPrefs
  quietAsClaude: boolean
}

export const DEFAULT_TEXT_SIZE = 16
export const MIN_TEXT_SIZE = 13
export const MAX_TEXT_SIZE = 22

const DEFAULTS: Settings = {
  lang: 'auto',
  appearance: 'system',
  textSize: DEFAULT_TEXT_SIZE,
  toolDisplay: 'quiet',
  turnDuration: 'bottom-left',
  sendBehavior: 'queue',
  showCompletedSubtasks: true,
  subtaskSortOrder: DEFAULT_SUBTASK_SORT_ORDER,
  subtaskNameFormat: DEFAULT_SUBTASK_NAME_FORMAT,
  dictationEngine: 'sense-voice',
  sounds: true,
  connectPrefer: 'p2p',
  quietAsClaude: true,
  push: {
    on: true,
    hide: false,
    live: true,
    events: { finished: true, permission: true, attention: true, usage: true, workers: false },
  },
}

interface SettingsState extends Settings {
  ready: boolean
}

const KEY = 'aries.settings'

export const useSettings = create<SettingsState>(() => ({ ...DEFAULTS, ready: false }))

export const settings = (): Settings => useSettings.getState()

const oneOf = <T extends string>(v: unknown, choices: readonly T[], fallback: T): T =>
  choices.includes(v as T) ? (v as T) : fallback
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback)
const clampSize = (n: number): number => Math.min(MAX_TEXT_SIZE, Math.max(MIN_TEXT_SIZE, Math.round(n)))

function parse(v: unknown): Settings {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const push = (o.push && typeof o.push === 'object' ? o.push : {}) as Record<string, unknown>
  const events = (push.events && typeof push.events === 'object' ? push.events : {}) as Record<string, unknown>
  const d = DEFAULTS
  return {
    lang: oneOf(o.lang, ['auto', 'en', 'zh'] as const, d.lang),
    appearance: oneOf(o.appearance, ['system', 'light', 'dark'] as const, d.appearance),
    textSize: typeof o.textSize === 'number' && Number.isFinite(o.textSize) ? clampSize(o.textSize) : d.textSize,
    toolDisplay: o.quietAsClaude === true ? oneOf(o.toolDisplay, ['quiet', 'stream'] as const, d.toolDisplay) : 'quiet',
    turnDuration: oneOf(o.turnDuration, TURN_DURATION_PLACEMENTS, d.turnDuration),
    quietAsClaude: true,
    sendBehavior: oneOf(o.sendBehavior, ['steer', 'interrupt', 'queue'] as const, d.sendBehavior),
    showCompletedSubtasks: bool(o.showCompletedSubtasks, d.showCompletedSubtasks),
    subtaskSortOrder: oneOf(o.subtaskSortOrder, ['desc', 'asc'] as const, d.subtaskSortOrder),
    subtaskNameFormat: normalizeSubtaskNameFormat(o.subtaskNameFormat),
    dictationEngine: oneOf(o.dictationEngine, ['sense-voice', 'qwen3-asr', 'cloud'] as const, d.dictationEngine),
    sounds: bool(o.sounds, d.sounds),
    connectPrefer: oneOf(o.connectPrefer, PATH_PREFERENCES, d.connectPrefer),
    push: {
      on: bool(push.on, d.push.on),
      hide: bool(push.hide, d.push.hide),
      live: bool(push.live, d.push.live),
      events: {
        finished: bool(events.finished, d.push.events.finished),
        permission: bool(events.permission, d.push.events.permission),
        attention: bool(events.attention, d.push.events.attention),
        usage: bool(events.usage, d.push.events.usage),
        workers: bool(events.workers, d.push.events.workers),
      },
    },
  }
}

function apply(s: Settings): void {
  setLang(s.lang)
  try {
    Uniwind.setTheme(s.appearance)
  } catch (error) {
    console.warn('Could not set the theme', (error as Error).message)
  }
}

function save(): void {
  const { ready: _ready, ...s } = useSettings.getState()
  keep(KEY, JSON.stringify(s)).catch((error: Error) => console.warn('Could not keep the settings', error.message))
}

let loading: Promise<void> | null = null

export function loadSettings(): Promise<void> {
  loading ??= (async () => {
    let saved: Settings = DEFAULTS
    let kept = false
    try {
      await movedEarlier()
      const text = await readKept(KEY)
      if (text) {
        saved = parse(JSON.parse(text))
        kept = true
      }
    } catch {}
    useSettings.setState({ ...saved, ready: true })
    apply(saved)
    if (kept) save()
  })()
  return loading
}

export function updateSettings(patch: Partial<Settings>): void {
  useSettings.setState(patch)
  if ('lang' in patch || 'appearance' in patch) apply(settings())
  save()
}

export const setLanguage = (lang: Lang): void => updateSettings({ lang })
export const setAppearance = (appearance: Appearance): void => updateSettings({ appearance })
export const setTextSize = (points: number): void => updateSettings({ textSize: clampSize(points) })
export const setToolDisplay = (toolDisplay: ToolDisplay): void => updateSettings({ toolDisplay })
export const setTurnDuration = (turnDuration: TurnDurationPlacement): void => updateSettings({ turnDuration })
export const setSendBehavior = (sendBehavior: SendBehavior): void => updateSettings({ sendBehavior })
export const setShowCompletedSubtasks = (showCompletedSubtasks: boolean): void =>
  updateSettings({ showCompletedSubtasks })
export const setSubtaskSortOrder = (subtaskSortOrder: SubtaskSortOrder): void => updateSettings({ subtaskSortOrder })
export const setSubtaskNameFormat = (subtaskNameFormat: SubtaskNameFormat): void =>
  updateSettings({ subtaskNameFormat })
export const setDictationEngine = (dictationEngine: SpeechEngine): void => updateSettings({ dictationEngine })
export const setSounds = (sounds: boolean): void => updateSettings({ sounds })
export const setConnectPrefer = (connectPrefer: PathPreference): void => updateSettings({ connectPrefer })

export function setPush(patch: Partial<Omit<PushPrefs, 'events'>>): void {
  updateSettings({ push: { ...settings().push, ...patch } })
}

export function setPushEvent(event: keyof PushEvents, on: boolean): void {
  const push = settings().push
  updateSettings({ push: { ...push, events: { ...push.events, [event]: on } } })
}

export const useTextScale = (): number => useSettings((s) => s.textSize / DEFAULT_TEXT_SIZE)

export const toolDisplay = (): ToolDisplay => settings().toolDisplay
export const useToolDisplay = (): ToolDisplay => useSettings((s) => s.toolDisplay)

export const turnDuration = (): TurnDurationPlacement => settings().turnDuration
export const useTurnDuration = (): TurnDurationPlacement => useSettings((s) => s.turnDuration)

export const sendBehavior = (): SendBehavior => settings().sendBehavior

export const pushPrefs = (): PushPrefs => settings().push

export function onPushPrefs(listener: (prefs: PushPrefs) => void): () => void {
  return useSettings.subscribe((s, before) => {
    if (s.push !== before.push) listener(s.push)
  })
}

setDefaultBehavior(sendBehavior)

void loadSettings()
