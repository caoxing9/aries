export type SpeechModelId = 'sense-voice' | 'qwen3-asr'
export type SpeechEngine = SpeechModelId | 'cloud'

export interface SpeechModel {
  id: SpeechModelId
  name: string
  bytes: number
  state: 'absent' | 'downloading' | 'unpacking' | 'ready' | 'failed'
  received?: number
  error?: string
}

export interface SpeechCloud {
  baseUrl: string
  model: string
  hasKey: boolean
}

export interface SpeechStatus {
  models?: SpeechModel[]
  cloud?: SpeechCloud
  terms?: string
}

export function spaced(before: string, text: string): string {
  return /[A-Za-z0-9.,!?;:)]$/.test(before) && /^[A-Za-z0-9(]/.test(text) ? ` ${text}` : text
}

export function lacking(
  status: SpeechStatus,
  engine: SpeechEngine,
): { what: 'key' } | { what: 'model'; name: string } | { what: 'engine' } | null {
  if (engine === 'cloud') return status.cloud?.hasKey ? null : { what: 'key' }
  const model = status.models?.find((m) => m.id === engine)
  if (!model) return { what: 'engine' }
  return model.state === 'ready' ? null : { what: 'model', name: model.name }
}
