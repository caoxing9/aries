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

export const canDictate = !!mic

export const useCanDictate = (): boolean =>
  useHosts((s) => canDictate && !!s.hosts.find((h) => h.id === s.current)?.dictates)

const KEPT = 160

const LONGEST_MS = 10 * 60_000

interface Dictation {
  key: string | null
  phase: 'starting' | 'listening' | 'writing'
  levels: number[]
  since: number
  said: string
  partial: string
}

const NONE: Dictation = { key: null, phase: 'starting', levels: [], since: 0, said: '', partial: '' }

export const useDictation = create<Dictation>(() => NONE)

let live: {
  id: string
  key: string
  client: ServiceClient
  recording: boolean
  timer: ReturnType<typeof setTimeout>
  close: () => void
} | null = null
let starting = false

const failed = (error: unknown) => notify(tf('Dictation stopped: {}', (error as Error).message), 'error')

function missing(status: SpeechStatus): string | null {
  const lacks = lacking(status, settings().dictationEngine)
  if (!lacks) return null
  if (lacks.what === 'key') return t('The cloud speech service has no API key yet: set it in Aries on the computer')
  return lacks.what === 'model'
    ? tf('{} is not downloaded yet: download it in Settings', lacks.name)
    : tf('Dictation stopped: {}', t('Unknown'))
}

function drop(): void {
  if (!live) return
  clearTimeout(live.timer)
  live.close()
  live.client.send('speech/abort', { id: live.id })
  live = null
  useDictation.setState(NONE)
}

export async function startDictation(key: string): Promise<void> {
  const client = session()?.client
  const microphone = mic
  if (!microphone || !client || live || starting) return
  starting = true
  useDictation.setState({ ...NONE, key })
  playSound('listening')
  try {
    let status: SpeechStatus
    try {
      status = await client.request('speech/status')
    } catch (error) {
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

export async function finishDictation(): Promise<void> {
  const now = live
  if (!now?.recording) return
  now.recording = false
  clearTimeout(now.timer)
  const seconds = (Date.now() - useDictation.getState().since) / 1000
  useDictation.setState({ phase: 'writing' })
  void Haptics.selectionAsync()
  await new Promise((resolve) => setTimeout(resolve, 150))
  if (live !== now) return
  mic?.stop()
  playSound('heard')
  if (seconds < 0.3) return drop()
  try {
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

export function cancelDictation(): boolean {
  if (!live) return false
  drop()
  playSound('heard')
  return true
}
