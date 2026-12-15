// The phone's own settings: its language and look, how it sends, which
// notifications it wants. Kept in the Keychain / Keystore (a small JSON),
// read once at launch (`loadSettings`); each change applied at once and
// saved. The computer's own settings are the Mac app's.

import * as SecureStore from 'expo-secure-store'
import { Uniwind } from 'uniwind'
import { create } from 'zustand'
import { PATH_PREFERENCES, type PathPreference } from '@aries/bridge/host'
import type { SpeechEngine } from '@aries/core/dictation'
import { TURN_DURATION_PLACEMENTS, type TurnDurationPlacement } from '@aries/core/fold'
import { setDefaultBehavior } from '@/features/chat/store'
import { type Lang, setLang } from '@/lib/i18n'
import { movedEarlier } from '@/lib/earlier'

export type Appearance = 'system' | 'light' | 'dark'
/** `quiet`: what the agent says in full, each run of steps one line (as Claude's apps); `stream`: each step as it happens. */
export type ToolDisplay = 'quiet' | 'stream'
/** What Send does while the agent runs: into the turn, stopping it first, or held until it ends. */
export type SendBehavior = 'steer' | 'interrupt' | 'queue'

/** Which kinds of news the phone wants pushed (the keys `aries_push_register` sends). */
export interface PushEvents {
  /** An agent finished its turn. */
  finished: boolean
  /** An agent waits for an approval. */
  permission: boolean
  /** An agent asks something, or its turn failed. */
  attention: boolean
  /** A plan's limit passes 80% and 95%. */
  usage: boolean
  /** A subtask finished its turn: off unless turned on. */
  workers: boolean
}

export interface PushPrefs {
  /** The phone wants push notifications at all. */
  on: boolean
  /** They say only that something needs you, not what. */
  hide: boolean
  /** The agents' work on the Lock Screen and in the Dynamic Island (iOS 17.2+). */
  live: boolean
  events: PushEvents
}

export interface Settings {
  lang: Lang
  appearance: Appearance
  /** The body text's size, in points. */
  textSize: number
  toolDisplay: ToolDisplay
  /** Where each turn's elapsed duration appears: four corners or hidden (`bottom-left` default). */
  turnDuration: TurnDurationPlacement
  sendBehavior: SendBehavior
  /** What writes what is dictated: a model on the computer, or the cloud service set up there. */
  dictationEngine: SpeechEngine
  /** A short sound as a message is sent, and as dictation begins and ends. */
  sounds: boolean
  /** Away from the computer's network: peer to peer tried first, or its relay. */
  connectPrefer: PathPreference
  push: PushPrefs
  /** Moved to quiet as it reads now (once). */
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
  /** Read from the Keychain yet. */
  ready: boolean
}

const KEY = 'aries.settings'

export const useSettings = create<SettingsState>(() => ({ ...DEFAULTS, ready: false }))

/** The settings now (outside React). */
export const settings = (): Settings => useSettings.getState()

const oneOf = <T extends string>(v: unknown, choices: readonly T[], fallback: T): T =>
  choices.includes(v as T) ? (v as T) : fallback
const bool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback)
const clampSize = (n: number): number => Math.min(MAX_TEXT_SIZE, Math.max(MIN_TEXT_SIZE, Math.round(n)))

/** Saved settings, read leniently: what is missing or wrong is the default. */
function parse(v: unknown): Settings {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const push = (o.push && typeof o.push === 'object' ? o.push : {}) as Record<string, unknown>
  const events = (push.events && typeof push.events === 'object' ? push.events : {}) as Record<string, unknown>
  const d = DEFAULTS
  return {
    lang: oneOf(o.lang, ['auto', 'en', 'zh'] as const, d.lang),
    appearance: oneOf(o.appearance, ['system', 'light', 'dark'] as const, d.appearance),
    textSize: typeof o.textSize === 'number' && Number.isFinite(o.textSize) ? clampSize(o.textSize) : d.textSize,
    // Quiet came to read as Claude's apps do: everyone starts there, once (`quietAsClaude` kept after).
    toolDisplay: o.quietAsClaude === true ? oneOf(o.toolDisplay, ['quiet', 'stream'] as const, d.toolDisplay) : 'quiet',
    turnDuration: oneOf(o.turnDuration, TURN_DURATION_PLACEMENTS, d.turnDuration),
    quietAsClaude: true,
    sendBehavior: oneOf(o.sendBehavior, ['steer', 'interrupt', 'queue'] as const, d.sendBehavior),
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

/** Puts the language and the look into effect. */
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
  SecureStore.setItemAsync(KEY, JSON.stringify(s)).catch((error: Error) =>
    console.warn('Could not keep the settings', error.message),
  )
}

let loading: Promise<void> | null = null

/** Reads the saved settings and puts them into effect (once; later calls wait for the first). */
export function loadSettings(): Promise<void> {
  loading ??= (async () => {
    let saved: Settings = DEFAULTS
    try {
      await movedEarlier()
      const text = await SecureStore.getItemAsync(KEY)
      if (text) saved = parse(JSON.parse(text))
    } catch {}
    useSettings.setState({ ...saved, ready: true })
    apply(saved)
  })()
  return loading
}

/** Changes some settings: applied, saved. */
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

// ---------------------------------------------------------------------------
// For the rest of the app

export const useTextScale = (): number => useSettings((s) => s.textSize / DEFAULT_TEXT_SIZE)

export const toolDisplay = (): ToolDisplay => settings().toolDisplay
export const useToolDisplay = (): ToolDisplay => useSettings((s) => s.toolDisplay)

export const turnDuration = (): TurnDurationPlacement => settings().turnDuration
export const useTurnDuration = (): TurnDurationPlacement => useSettings((s) => s.turnDuration)

export const sendBehavior = (): SendBehavior => settings().sendBehavior

/** The notification preferences now (push registration reads these). */
export const pushPrefs = (): PushPrefs => settings().push

/** Called whenever the notification preferences change (to register again); returns the way to stop. */
export function onPushPrefs(listener: (prefs: PushPrefs) => void): () => void {
  return useSettings.subscribe((s, before) => {
    if (s.push !== before.push) listener(s.push)
  })
}

// The composer sends as Settings says.
setDefaultBehavior(sendBehavior)

// Read at once: whoever imports this first (the root layout should call
// `loadSettings()` at launch; this covers it until it does).
void loadSettings()
