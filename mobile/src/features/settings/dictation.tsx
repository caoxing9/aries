// Settings › Dictation: what writes what is said into a composer (a model on
// the computer, or the cloud service set up there), and the computer's
// models, each downloaded there when asked for. The cloud service's address
// and key, and the terms to expect, are set in Aries on the computer.

import { useCallback, useEffect, useState } from 'react'
import type { SpeechEngine, SpeechModel, SpeechModelId, SpeechStatus } from '@aries/core/dictation'
import { fileSize } from '@aries/core/text'
import { canDictate } from '@/features/chat/dictation'
import { session, useApp } from '@/lib/app'
import { t, tf } from '@/lib/i18n'
import { notify } from '@/lib/notice'
import { setDictationEngine, useSettings } from './store'
import { ChoiceRow, Row, RowButton, Section } from './ui'

function hint(model: SpeechModel): string {
  switch (model.state) {
    case 'downloading':
      return tf('Downloading… {} of {}', fileSize(model.received ?? 0), fileSize(model.bytes))
    case 'unpacking':
      return t('Unpacking…')
    case 'failed':
      return tf('The download failed: {}', model.error ?? t('Unknown'))
    case 'ready':
      return t('Downloaded on the computer')
    default:
      return tf('Not on the computer yet · {}', fileSize(model.bytes))
  }
}

export function DictationSection() {
  const engine = useSettings((s) => s.dictationEngine)
  const open = useApp((s) => s.conn.status === 'open')
  const [status, setStatus] = useState<SpeechStatus | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setStatus((await session()?.client.request('speech/status')) ?? null)
      setError(null)
    } catch (e) {
      setStatus(null)
      setError((e as Error).message)
    }
  }, [])
  useEffect(() => {
    if (open && canDictate) void load()
  }, [open, load])
  // While one downloads, how far it is.
  const busy = !!status?.models?.some((m) => m.state === 'downloading' || m.state === 'unpacking')
  useEffect(() => {
    if (!busy) return
    const timer = setInterval(() => void load(), 1000)
    return () => clearInterval(timer)
  }, [busy, load])

  if (!canDictate) return null
  const ask = (type: string, model: SpeechModelId) =>
    session()
      ?.client.request(type, { model })
      .then(setStatus, (e: Error) => notify(tf('Could not download the model: {}', e.message), 'error'))
  const choose = (next: SpeechEngine) => {
    setDictationEngine(next)
    // Chosen, and downloaded at once if it is not there.
    const model = status?.models?.find((m) => m.id === next)
    if (model && (model.state === 'absent' || model.state === 'failed')) void ask('speech/download', model.id)
  }
  return (
    <Section
      title={t('Dictation')}
      footer={t(
        'The microphone in a message box: what you say is written on the computer, by a model downloaded there or by the cloud service set up in Aries on the computer',
      )}
    >
      <ChoiceRow
        title={t('Recognition')}
        value={engine}
        onChange={choose}
        choices={[
          { id: 'sense-voice', label: 'SenseVoice', subtitle: t('Fast. Chinese, English and them mixed') },
          { id: 'qwen3-asr', label: 'Qwen3-ASR', subtitle: t('Better with English amid Chinese, and slower') },
          { id: 'cloud', label: t('Cloud'), subtitle: t('The service set up on the computer, with your own key') },
        ]}
      />
      {status?.models?.map((model) => (
        <Row key={model.id} title={model.name} hint={hint(model)}>
          {model.state === 'downloading' || model.state === 'unpacking' ? (
            <RowButton label={t('Stop')} onPress={() => void ask('speech/cancel', model.id)} />
          ) : model.state !== 'ready' ? (
            <RowButton label={t('Download')} onPress={() => void ask('speech/download', model.id)} />
          ) : null}
        </Row>
      ))}
      {!status && (
        <Row
          title={t('Models')}
          hint={error ? tf("This computer's Aries cannot dictate yet: {}", error) : t('The service is not connected')}
        />
      )}
    </Section>
  )
}
