// Dictation by the service (`speech/…`: a model on its computer, or a cloud
// service set up there), as the Mac app and the phone app both ask for it:
// what the service says of its models, and how the words it writes go in
// beside what is already there.

export type SpeechModelId = 'sense-voice' | 'qwen3-asr'
/** What makes the text: a model of the service's, or the cloud service. */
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

/** `speech/status`'s answer. */
export interface SpeechStatus {
  models?: SpeechModel[]
  cloud?: SpeechCloud
  terms?: string
}

/**
 * `text` put in after `before`, with a space where it would run into a word
 * (English after English); Chinese after Chinese runs on.
 */
export function spaced(before: string, text: string): string {
  return /[A-Za-z0-9.,!?;:)]$/.test(before) && /^[A-Za-z0-9(]/.test(text) ? ` ${text}` : text
}

/** What `engine` lacks before it can be used, as `status` has it: nothing when it can. */
export function lacking(
  status: SpeechStatus,
  engine: SpeechEngine,
): { what: 'key' } | { what: 'model'; name: string } | { what: 'engine' } | null {
  if (engine === 'cloud') return status.cloud?.hasKey ? null : { what: 'key' }
  const model = status.models?.find((m) => m.id === engine)
  if (!model) return { what: 'engine' }
  return model.state === 'ready' ? null : { what: 'model', name: model.name }
}
