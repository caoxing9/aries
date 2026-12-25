import { create } from 'zustand'
import {
  lacking,
  spaced,
  type SpeechCloud,
  type SpeechEngine,
  type SpeechModel,
  type SpeechModelId,
  type SpeechStatus,
} from '@aries/core/dictation'
import { t, tf } from '@/i18n'
import { playTune, type Tune } from '@/lib/chiptune'
import { client, notify, onConnected, showPage } from '@/store/app'
import { useSettings } from '@/store/settings'
import { useComposerUi } from './attach'
import { setUnsettled, viewOf } from './editor'
import { base64, loudness, pcm16, RATE, resample } from './pcm'

export type { SpeechCloud, SpeechEngine, SpeechModel, SpeechModelId } from '@aries/core/dictation'

export const useSpeech = create<{
  models: SpeechModel[] | null
  cloud: SpeechCloud | null
  terms: string
  error: string | null
}>(() => ({ models: null, cloud: null, terms: '', error: null }))

const SHOWN = 18

export const useMic = create<{ heard: number[] }>(() => ({ heard: [] }))

const sound = (tune: Tune) => useSettings.getState().dictationSound && playTune(tune)

const LONGEST_MS = 10 * 60_000

let polling: ReturnType<typeof setTimeout> | null = null

function take(payload: SpeechStatus): void {
  const models = payload.models ?? []
  useSpeech.setState({ models, cloud: payload.cloud ?? null, terms: payload.terms ?? '', error: null })
  if (polling) clearTimeout(polling)
  polling = models.some((m) => m.state === 'downloading' || m.state === 'unpacking')
    ? setTimeout(() => void loadSpeech(), 1000)
    : null
}

export async function loadSpeech(): Promise<void> {
  try {
    take(await client.request('speech/status'))
  } catch (e) {
    useSpeech.setState({ models: null, cloud: null, error: (e as Error).message })
  }
}

onConnected(() => {
  if (useSpeech.getState().models || useSettings.getState().dictationEngine !== 'system') void loadSpeech()
})

const ask = (type: string, model: SpeechModelId, what: string) =>
  client.request(type, { model }).then(take, (e: Error) => notify(`${what}: ${e.message}`, 'error'))

export const downloadModel = (model: SpeechModelId) => ask('speech/download', model, t('Could not download the model'))
export const cancelDownload = (model: SpeechModelId) => ask('speech/cancel', model, t('Could not stop the download'))
export const removeModel = (model: SpeechModelId) => ask('speech/remove', model, t('Could not remove the model'))

export const configureSpeech = (patch: {
  baseUrl?: string
  model?: string
  apiKey?: string
  terms?: string
}): Promise<boolean> =>
  client.request('speech/configure', patch).then(
    (status) => {
      take(status)
      return true
    },
    (e: Error) => {
      notify(`${t('Could not save')}: ${e.message}`, 'error')
      return false
    },
  )

class Recording {
  seconds = 0
  private constructor(
    private stream: MediaStream,
    private context: AudioContext,
    private node: ScriptProcessorNode,
    heard: (samples: Float32Array) => void,
  ) {
    node.onaudioprocess = (e) => {
      const samples = resample(new Float32Array(e.inputBuffer.getChannelData(0)), context.sampleRate)
      this.seconds += samples.length / RATE
      heard(samples)
    }
  }

  static async start(heard: (samples: Float32Array) => void): Promise<Recording> {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    })
    const context = new AudioContext({ sampleRate: RATE })
    const source = context.createMediaStreamSource(stream)
    const node = context.createScriptProcessor(1024, 1, 1)
    source.connect(node)
    node.connect(context.destination)
    return new Recording(stream, context, node, heard)
  }

  stop(): void {
    this.node.onaudioprocess = null
    this.node.disconnect()
    for (const track of this.stream.getTracks()) track.stop()
    void this.context.close()
  }
}

let live: {
  id: string
  key: string
  mic: Recording | null
  timer: ReturnType<typeof setTimeout>
} | null = null
let starting = false

function placed(key: string, text: string): string {
  const view = viewOf(key)
  if (!text || !view) return text
  const at = view.state.selection.main.from
  return spaced(view.state.doc.sliceString(Math.max(0, at - 1), at), text)
}

function insert(key: string, text: string): void {
  const view = viewOf(key)
  if (!view) return
  const settled = setUnsettled.of('')
  if (!text) return view.dispatch({ effects: settled })
  view.dispatch({ ...view.state.replaceSelection(placed(key, text)), effects: settled, scrollIntoView: true })
}

const unsettled = (key: string, text: string) => viewOf(key)?.dispatch({ effects: setUnsettled.of(placed(key, text)) })

client.onEvent((type, payload) => {
  if (!live || payload.id !== live.id) return
  if (type === 'speech/text') insert(live.key, String(payload.text ?? ''))
  else if (type === 'speech/partial') unsettled(live.key, String(payload.text ?? ''))
  else if (type === 'speech/error') {
    drop()
    notify(tf('Dictation stopped: {}', String(payload.error ?? t('Unknown'))), 'error')
  }
})

function drop(): void {
  if (!live) return
  clearTimeout(live.timer)
  live.mic?.stop()
  client.send('speech/abort', { id: live.id })
  unsettled(live.key, '')
  live = null
  useMic.setState({ heard: [] })
  useComposerUi.setState({ dictating: false, transcribing: false })
}

function missing(engine: SpeechEngine): string | null {
  const { models, cloud, error } = useSpeech.getState()
  if (!models) return tf('Dictation stopped: {}', error ?? t('Unknown'))
  const lacks = lacking({ models, cloud: cloud ?? undefined }, engine)
  if (!lacks) return null
  if (lacks.what === 'key') return t('The cloud speech service has no API key yet')
  return lacks.what === 'model' ? tf('{} is not downloaded yet', lacks.name) : tf('Dictation stopped: {}', t('Unknown'))
}

export async function dictateLocally(key: string, engine: SpeechEngine): Promise<void> {
  if (useComposerUi.getState().transcribing || starting) return
  if (live) return finish()
  starting = true
  try {
    if (!useSpeech.getState().models) await loadSpeech()
    const lacking = missing(engine)
    if (lacking) {
      return notify(
        lacking,
        useSpeech.getState().models ? 'info' : 'error',
        useSpeech.getState().models
          ? { label: t('Settings'), run: () => showPage('settings', { tab: 'general' }) }
          : undefined,
      )
    }
    const id = crypto.randomUUID()
    const started = client.request('speech/start', { id, engine })
    const opening = Recording.start((samples) => {
      client.send('speech/audio', { id, audio: base64(pcm16(samples)) })
      if (live?.id === id && live.mic)
        useMic.setState((s) => ({ heard: [...s.heard, loudness(samples)].slice(-SHOWN) }))
    })
    try {
      await started
    } catch (e) {
      void opening.then(
        (mic) => mic.stop(),
        () => {},
      )
      return notify(tf('Dictation stopped: {}', (e as Error).message), 'error')
    }
    try {
      const mic = await opening
      live = { id, key, mic, timer: setTimeout(() => void finish(), LONGEST_MS) }
      useMic.setState({ heard: Array<number>(SHOWN).fill(0) })
      useComposerUi.setState({ dictating: true })
      sound('listening')
    } catch (e) {
      client.send('speech/abort', { id })
      notify(tf('Could not use the microphone: {}', (e as Error).message), 'error')
    }
  } finally {
    starting = false
  }
}

async function finish(): Promise<void> {
  const now = live
  if (!now?.mic) return
  const mic = now.mic
  now.mic = null
  clearTimeout(now.timer)
  useMic.setState({ heard: [] })
  useComposerUi.setState({ dictating: false, transcribing: true })
  await new Promise((resolve) => setTimeout(resolve, 150))
  if (live !== now) return mic.stop()
  mic.stop()
  sound('heard')
  if (mic.seconds < 0.3) return drop()
  try {
    await client.request('speech/finish', { id: now.id }, 120_000 + mic.seconds * 2_000)
    viewOf(now.key)?.focus()
  } catch (e) {
    if (live === now) notify(tf('Dictation stopped: {}', (e as Error).message), 'error')
  } finally {
    if (live === now) {
      live = null
      unsettled(now.key, '')
      useComposerUi.setState({ transcribing: false })
    }
  }
}

export function cancelDictation(): boolean {
  if (!live?.mic) return false
  drop()
  sound('heard')
  return true
}
