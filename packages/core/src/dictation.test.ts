import { describe, expect, it } from 'vitest'
import { lacking, spaced, type SpeechStatus } from './dictation'

describe('what dictation writes', () => {
  it('is spaced from a word before it, and runs on after Chinese', () => {
    expect(spaced('', 'hello')).toBe('hello')
    expect(spaced('fix', 'the test')).toBe(' the test')
    expect(spaced('done.', 'Next')).toBe(' Next')
    expect(spaced('你好', 'world')).toBe('world')
    expect(spaced('ok', '好的')).toBe('好的')
    expect(spaced(' ', 'word')).toBe('word')
  })
})

describe('what an engine lacks', () => {
  const status: SpeechStatus = {
    models: [
      { id: 'sense-voice', name: 'SenseVoice Small', bytes: 1, state: 'ready' },
      { id: 'qwen3-asr', name: 'Qwen3-ASR 0.6B', bytes: 1, state: 'downloading', received: 0 },
    ],
    cloud: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-transcribe', hasKey: false },
  }

  it('is nothing for a model that is there', () => {
    expect(lacking(status, 'sense-voice')).toBeNull()
  })

  it('is the model not downloaded yet, the key not set, or the engine a service does not know', () => {
    expect(lacking(status, 'qwen3-asr')).toEqual({ what: 'model', name: 'Qwen3-ASR 0.6B' })
    expect(lacking(status, 'cloud')).toEqual({ what: 'key' })
    expect(lacking({ ...status, cloud: { ...status.cloud!, hasKey: true } }, 'cloud')).toBeNull()
    expect(lacking({}, 'sense-voice')).toEqual({ what: 'engine' })
  })
})
