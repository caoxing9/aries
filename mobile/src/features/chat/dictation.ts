// Dictation into a composer: the microphone (`modules/aries-mic`) sent to
// the computer as it is recorded (`speech/start`, then `speech/audio`), which
// writes what is said, by the model chosen in Settings or a cloud service
// set up on the computer. While one speaks the composer's pill is the
// recording (its bars, how long, ✕ and ✓) and the words stand over it: each
// piece as the speaker pauses (`speech/text`), the one being said grey as
// far as it goes (`speech/partial`). ✓ puts them in the draft at the caret;
// ✕ forgets them. The Mac's composer does the same (`composer/speech.ts`).

import * as Haptics from '@/lib/haptics'
import { PermissionsAndroid, Platform } from 'react-native'
import { create } from 'zustand'
import type { ServiceClient } from '@aries/core/client'
import { lacking, spaced, type SpeechStatus } from '@aries/core/dictation'
import { uuid } from '@aries/core/session'
import { settings } from '@/features/settings/store'
import { session } from '@/lib/app'
import { learnHostDictates, useHosts } from '@/lib/hosts'
import { t, tf } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { playSound } from '@/lib/sounds'
import { mic } from '../../../modules/aries-mic'
import { insertSaid } from './store'

/** Whether this build has the microphone (not Expo Go, nor an older binary under an update). */
export const canDictate = !!mic

/**
 * Whether a composer has its microphone: this build has one, and the
 * computer in use dictates, as its Aries last answered (`lib/app.ts` asks
 * each time it is connected to).
 */
export const useCanDictate = (): boolean =>
  useHosts((s) => canDictate && !!s.hosts.find((h) => h.id === s.current)?.dictates)

/** How many twentieths of a second of the voice are kept to show: the widest pill's bars. */
const KEPT = 160

/** The longest a dictation goes on: the service hears ten minutes. */
const LONGEST_MS = 10 * 60_000

interface Dictation {
  /** The composer dictated into, while one is. */
  key: string | null
  /** The microphone being asked for, recorded, or stopped with the last words on their way. */
  phase: 'starting' | 'listening' | 'writing'
  /** How loud each of the last twentieths of a second was, the latest last. */
  levels: number[]
  /** When it began to listen. */
  since: number
  /** What was said so far, piece after piece. */
  said: string
  /** The piece being said, as far as it goes. */
  partial: string
}

const NONE: Dictation = { key: null, phase: 'starting', levels: [], since: 0, said: '', partial: '' }

export const useDictation = create<Dictation>(() => NONE)

/** The dictation going on, with what ends it. */
let live: {
  id: string
  key: string
  client: ServiceClient
  /** Still recorded (not stopped, its last words waited for). */
  recording: boolean
  timer: ReturnType<typeof setTimeout>
  /** Stops the microphone and hearing from the service. */
  close: () => void
} | null = null
/** Asked for and not begun yet: a second press then does nothing. */
let starting = false

const failed = (error: unknown) => notify(tf('Dictation stopped: {}', (error as Error).message), 'error')

/** Why `status`'s service cannot dictate with the engine chosen; nothing when it can. */
function missing(status: SpeechStatus): string | null {
  const lacks = lacking(status, settings().dictationEngine)
  if (!lacks) return null
  if (lacks.what === 'key') return t('The cloud speech service has no API key yet: set it in Aries on the computer')
  return lacks.what === 'model'
    ? tf('{} is not downloaded yet: download it in Settings', lacks.name)
    : tf('Dictation stopped: {}', t('Unknown'))
}

/** Ends the dictation here without its words; the service is told to forget it. */
function drop(): void {
  if (!live) return
  clearTimeout(live.timer)
  live.close()
  live.client.send('speech/abort', { id: live.id })
  live = null
  useDictation.setState(NONE)
}

/** Starts dictating into composer `key`. */
export async function startDictation(key: string): Promise<void> {
  const client = session()?.client
  const microphone = mic
  if (!microphone || !client || live || starting) return
  starting = true
  useDictation.setState({ ...NONE, key })
  // At the press, before the microphone is open to hear it.
  playSound('listening')
  try {
    let status: SpeechStatus
    try {
      status = await client.request('speech/status')
    } catch (error) {
      // A computer whose Aries is older than dictation (put back since it was asked): its microphone goes.
      const host = useHosts.getState().current
      if (host && client.state.status === 'open') learnHostDictates(host, false)
      return notify(tf("This computer's Aries cannot dictate yet: {}", (error as Error).message), 'error')
    }
    const lacks = missing(status)
    if (lacks) return notify(lacks)
    if (Platform.OS === 'android') {
      const asked = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO)
      if (asked !== PermissionsAndroid.RESULTS.GRANTED)
        return notify(t('The microphone is not allowed: turn it on for Aries in Settings'), 'error')
    }
    const id = uuid()
    const heard = microphone.addListener('audio', ({ audio, levels }) => {
      client.send('speech/audio', { id, audio })
      if (live?.id === id && live.recording)
        useDictation.setState((s) => ({ levels: [...s.levels, ...levels].slice(-KEPT) }))
    })
    const told = client.onEvent((type, payload) => {
      if (payload.id !== id || live?.id !== id) return
      const text = String(payload.text ?? '')
      if (type === 'speech/text')
        useDictation.setState((s) => ({ said: s.said + spaced(s.said.slice(-1), text), partial: '' }))
      else if (type === 'speech/partial') useDictation.setState({ partial: text })
      // The model stopped, or another device began to dictate there.
      else if (type === 'speech/error') {
        drop()
        notify(tf('Dictation stopped: {}', String(payload.error ?? t('Unknown'))), 'error')
      }
    })
    const close = () => {
      microphone.stop()
      heard.remove()
      told()
    }
    // Asked first, so that it is there before the audio; the model loads
    // while the microphone opens and the first words are said.
    const started = client.request('speech/start', { id, engine: settings().dictationEngine })
    const opening = microphone.start()
    try {
      await started
    } catch (error) {
      void opening.then(close, close)
      return failed(error)
    }
    try {
      await opening
    } catch (error) {
      close()
      client.send('speech/abort', { id })
      return notify((error as Error).message, 'error')
    }
    live = { id, key, client, recording: true, timer: setTimeout(() => void finishDictation(), LONGEST_MS), close }
    useDictation.setState({ phase: 'listening', since: Date.now() })
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
  } finally {
    starting = false
    if (!live) useDictation.setState(NONE)
  }
}

/** Stops listening, waits for the last words, and puts all that was said in the draft (✓). */
export async function finishDictation(): Promise<void> {
  const now = live
  if (!now?.recording) return
  now.recording = false
  clearTimeout(now.timer)
  const seconds = (Date.now() - useDictation.getState().since) / 1000
  useDictation.setState({ phase: 'writing' })
  void Haptics.selectionAsync()
  // The last syllable is still on its way from the microphone.
  await new Promise((resolve) => setTimeout(resolve, 150))
  if (live !== now) return
  mic?.stop()
  // After the microphone, which would hear it.
  playSound('heard')
  // Too short to have said anything.
  if (seconds < 0.3) return drop()
  try {
    // What was said comes as `speech/text` before this is answered.
    await now.client.request('speech/finish', { id: now.id }, 120_000 + seconds * 2_000)
  } catch (error) {
    if (live === now) failed(error)
  } finally {
    if (live === now) {
      const { said } = useDictation.getState()
      now.close()
      live = null
      useDictation.setState(NONE)
      if (said) insertSaid(now.key, said)
    }
  }
}

/** Stops a dictation and forgets what was said (✕, or its composer gone). True when there was one. */
export function cancelDictation(): boolean {
  if (!live) return false
  drop()
  playSound('heard')
  return true
}
