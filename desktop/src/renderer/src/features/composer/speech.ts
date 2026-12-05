// Dictation made text by the service (Settings › Dictation: a model on its
// computer, or a cloud service the person set up), not by macOS. The
// microphone is recorded here at 16 kHz and sent as it is recorded
// (`speech/start`, then `speech/audio` sixteen times a second); the service
// answers with what was said, piece by piece as the speaker pauses
// (`speech/text`), each put in at the composer's caret, and the rest when
// dictation stops (`speech/finish`). While a piece is being said, a model
// tells it as far as it goes (`speech/partial`): shown at the caret, grey,
// until the piece itself comes. A cloud service says it all at the end.
//
// The models are the service's, each downloaded when chosen
// (`speech/download`); while one downloads, its progress is asked for every
// second. The cloud service's address, key and model, and the terms to
// expect, are kept by the service too (`speech/configure`): its key is
// never told back.

import { create } from 'zustand'
import { t, tf } from '@/i18n'
import { playTune, type Tune } from '@/lib/chiptune'
import { client, notify, onConnected, showPage } from '@/store/app'
import { useSettings } from '@/store/settings'
import { useComposerUi } from './attach'
import { setUnsettled, viewOf } from './editor'
import { base64, loudness, pcm16, RATE, resample, spaced } from './pcm'

export type SpeechModelId = 'sense-voice' | 'qwen3-asr'
/** What makes the text, other than macOS: a model of the service's, or the cloud service. */
export type SpeechEngine = SpeechModelId | 'cloud'

export interface SpeechModel {
  id: SpeechModelId
  name: string
  /** The download's size. */
  bytes: number
  state: 'absent' | 'downloading' | 'unpacking' | 'ready' | 'failed'
  /** Downloaded so far, while it downloads. */
  received?: number
  error?: string
}

/** The cloud service as the service has it (OpenAI's unless set otherwise). */
export interface SpeechCloud {
  baseUrl: string
  model: string
  hasKey: boolean
}

interface Status {
  models?: SpeechModel[]
  cloud?: SpeechCloud
  terms?: string
}

export const useSpeech = create<{
  models: SpeechModel[] | null
  cloud: SpeechCloud | null
  /** Words to expect, comma-separated: the cloud's prompt, Qwen3-ASR's hotwords. */
  terms: string
  /** Why there are none: the service not connected, or one without dictation (older than this app). */
  error: string | null
}>(() => ({ models: null, cloud: null, terms: '', error: null }))

/** How many sixteenths of a second the composer shows of the voice. */
const SHOWN = 18

/**
 * How loud each of the last sixteenths of a second was, the latest last,
 * while the microphone is recorded here; none when it is not (`DictationStatus`).
 */
export const useMic = create<{ heard: number[] }>(() => ({ heard: [] }))

/** Dictation's sound, where Settings has it on. */
const sound = (tune: Tune) => useSettings.getState().dictationSound && playTune(tune)

/** The longest a dictation goes on: the service hears ten minutes. */
const LONGEST_MS = 10 * 60_000

let polling: ReturnType<typeof setTimeout> | null = null

function take(payload: Status): void {
  const models = payload.models ?? []
  useSpeech.setState({ models, cloud: payload.cloud ?? null, terms: payload.terms ?? '', error: null })
  if (polling) clearTimeout(polling)
  polling = models.some((m) => m.state === 'downloading' || m.state === 'unpacking')
    ? setTimeout(() => void loadSpeech(), 1000)
    : null
}

/** The models and the cloud service as the service has them now. */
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

/** Sets the cloud service or the terms: what is not given stays as it is. Whether it was kept. */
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

/** The microphone, told as 16 kHz mono samples a sixteenth of a second at a time until stopped. */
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
      // The voice as it is, kept level and without what the speakers play;
      // the browser's noise suppression is left off, as it blurs the sounds
      // the model goes by.
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: false, autoGainControl: true },
    })
    // At 16 kHz where the browser converts it; else converted here (`resample`).
    const context = new AudioContext({ sampleRate: RATE })
    const source = context.createMediaStreamSource(stream)
    // A script processor (not a worklet): the page is a file, where a
    // worklet's module may not load. It writes nothing to its output.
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

/** The dictation going on: recorded (`mic`), or stopped and its last words waited for. */
let live: {
  id: string
  key: string
  mic: Recording | null
  timer: ReturnType<typeof setTimeout>
} | null = null
/** The microphone asked for and not given yet: a second press then does nothing. */
let starting = false

/** `text` as it goes at the caret of composer `key`: spaced from what is before it. */
function placed(key: string, text: string): string {
  const view = viewOf(key)
  if (!text || !view) return text
  const at = view.state.selection.main.from
  return spaced(view.state.doc.sliceString(Math.max(0, at - 1), at), text)
}

/** `text` put in at the caret of composer `key`, in place of what was shown of it as it was said. */
function insert(key: string, text: string): void {
  const view = viewOf(key)
  if (!view) return
  const settled = setUnsettled.of('')
  if (!text) return view.dispatch({ effects: settled })
  view.dispatch({ ...view.state.replaceSelection(placed(key, text)), effects: settled, scrollIntoView: true })
}

/** What is being said, as far as it goes, shown at the caret of composer `key`; nothing takes it away. */
const unsettled = (key: string, text: string) => viewOf(key)?.dispatch({ effects: setUnsettled.of(placed(key, text)) })

client.onEvent((type, payload) => {
  if (!live || payload.id !== live.id) return
  if (type === 'speech/text') insert(live.key, String(payload.text ?? ''))
  else if (type === 'speech/partial') unsettled(live.key, String(payload.text ?? ''))
  // The model stopped, or another device began to dictate there.
  else if (type === 'speech/error') {
    drop()
    notify(tf('Dictation stopped: {}', String(payload.error ?? t('Unknown'))), 'error')
  }
})

/** Ends the dictation here without its last words; the service is told to forget it. */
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

/** What is missing before `engine` can be used, said with a way to Settings; nothing when it can. */
function missing(engine: SpeechEngine): string | null {
  const { models, cloud, error } = useSpeech.getState()
  if (!models) return tf('Dictation stopped: {}', error ?? t('Unknown'))
  if (engine === 'cloud') return cloud?.hasKey ? null : t('The cloud speech service has no API key yet')
  const model = models.find((m) => m.id === engine)
  if (!model) return tf('Dictation stopped: {}', t('Unknown'))
  return model.state === 'ready' ? null : tf('{} is not downloaded yet', model.name)
}

/** Starts dictating into composer `key`, or stops and waits for the last words. */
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
    // Asked first, so that it is there before the audio; the model loads
    // while the microphone opens and the first words are said.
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
  // The last syllable is still on its way from the microphone.
  await new Promise((resolve) => setTimeout(resolve, 150))
  if (live !== now) return mic.stop()
  mic.stop()
  // After the microphone, which would hear it.
  sound('heard')
  // Too short to have said anything.
  if (mic.seconds < 0.3) return drop()
  try {
    // What was said comes as `speech/text` before this is answered.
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

/** Stops a dictation being recorded without making text of the rest (Esc). */
export function cancelDictation(): boolean {
  if (!live?.mic) return false
  drop()
  sound('heard')
  return true
}
