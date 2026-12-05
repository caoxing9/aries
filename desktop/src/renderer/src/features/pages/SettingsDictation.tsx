// Settings › General › Dictation: what makes the words (macOS's dictation,
// a model the service runs, or a cloud service of one's own:
// `composer/speech.ts`), the models (downloaded, downloading, or not there
// yet: each is a download of its own, not part of the app), the cloud
// service's address, key and model, and the terms to expect.

import { Download, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { fileSize } from '@aries/core/text'
import { Spinner, Switch } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'
import { playTune } from '@/lib/chiptune'
import { type Settings, updateSettings, useSettings } from '@/store/settings'
import {
  cancelDownload,
  configureSpeech,
  downloadModel,
  loadSpeech,
  removeModel,
  type SpeechCloud,
  type SpeechModel,
  type SpeechModelId,
  useSpeech,
} from '../composer/speech'
import { SBlock, SCard, Seg, SRow } from './settingsKit'

const about = (id: SpeechModelId): string =>
  id === 'sense-voice'
    ? t(
        'Fast. Chinese, English, Japanese, Korean and Cantonese, and them mixed. About 0.6 GB of memory while you dictate',
      )
    : t('Better with English amid Chinese, knows the terms below, and slower. About 1.7 GB of memory while you dictate')

function hint(model: SpeechModel): string {
  switch (model.state) {
    case 'downloading':
      return tf('Downloading… {} of {}', fileSize(model.received ?? 0), fileSize(model.bytes))
    case 'unpacking':
      return t('Unpacking…')
    case 'failed':
      return tf('The download failed: {}', model.error ?? t('Unknown'))
    case 'ready':
      return about(model.id)
    default:
      return `${about(model.id)} · ${fileSize(model.bytes)}`
  }
}

function ModelRow({ model }: { model: SpeechModel }) {
  const busy = model.state === 'downloading' || model.state === 'unpacking'
  return (
    <SRow title={model.name} hint={hint(model)}>
      {model.state === 'downloading' && (
        <span className="text-[12px] text-muted-foreground tabular-nums">
          {Math.floor(((model.received ?? 0) / model.bytes) * 100)}%
        </span>
      )}
      {model.state === 'unpacking' && <Spinner className="size-4" />}
      {busy ? (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('Stop the download')}
          title={t('Stop the download')}
          onClick={() => void cancelDownload(model.id)}
        >
          <X />
        </Button>
      ) : model.state === 'ready' ? (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t('Remove the model')}
          title={t('Remove the model')}
          onClick={() => void removeModel(model.id)}
        >
          <Trash2 />
        </Button>
      ) : (
        <Button size="sm" variant="outline" onClick={() => void downloadModel(model.id)}>
          <Download />
          {t('Download')}
        </Button>
      )}
    </SRow>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="flex items-center gap-3">
      <span className="w-[72px] shrink-0 text-[13px] text-muted-foreground">{label}</span>
      {children}
    </label>
  )
}

/** The cloud service: its address, key and model, saved together. The key is shown to no one once saved. */
function CloudForm({ cloud }: { cloud: SpeechCloud }) {
  const [baseUrl, setBaseUrl] = useState(cloud.baseUrl)
  const [model, setModel] = useState(cloud.model)
  const [apiKey, setApiKey] = useState('')
  const [saving, setSaving] = useState(false)
  // As the service has them now (saved here, or on another device).
  useEffect(() => {
    setBaseUrl(cloud.baseUrl)
    setModel(cloud.model)
  }, [cloud.baseUrl, cloud.model])
  const changed = baseUrl.trim() !== cloud.baseUrl || model.trim() !== cloud.model || apiKey.trim() !== ''
  const save = async () => {
    if (!changed || saving) return
    setSaving(true)
    const kept = await configureSpeech({
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    })
    setSaving(false)
    if (kept) setApiKey('')
  }
  const onKeyDown = (e: React.KeyboardEvent) => e.key === 'Enter' && void save()
  return (
    <SBlock>
      <div className="flex flex-col gap-0.5">
        <div className="text-[14px] text-foreground">{t('Cloud speech service')}</div>
        <div className="text-[12px] leading-snug text-muted-foreground">
          {t(
            "One that answers as OpenAI's /audio/transcriptions does: OpenAI, Groq and the like, with your own key. The key is kept by the service on its computer",
          )}
        </div>
      </div>
      <Field label={t('Address')}>
        <Input
          className="h-8 flex-1 font-mono text-[12px]"
          aria-label={t('Address')}
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="https://api.openai.com/v1"
          spellCheck={false}
        />
      </Field>
      <Field label={t('API key')}>
        <Input
          className="h-8 flex-1 font-mono text-[12px]"
          aria-label={t('API key')}
          type="password"
          autoComplete="off"
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={cloud.hasKey ? t('Saved. Type another to replace it') : 'sk-…'}
        />
        {cloud.hasKey && !apiKey && (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('Remove the key')}
            title={t('Remove the key')}
            onClick={() => void configureSpeech({ apiKey: '' })}
          >
            <Trash2 />
          </Button>
        )}
      </Field>
      <Field label={t('Model')}>
        <Input
          className="h-8 flex-1 font-mono text-[12px]"
          aria-label={t('Model')}
          value={model}
          onChange={(e) => setModel(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder="gpt-4o-mini-transcribe"
          spellCheck={false}
        />
      </Field>
      {changed && (
        <div className="flex justify-end">
          <Button size="sm" variant="secondary" disabled={saving} onClick={() => void save()}>
            {t('Save')}
          </Button>
        </div>
      )}
    </SBlock>
  )
}

/** Words to expect: names and commands no model would guess. */
function TermsField({ terms }: { terms: string }) {
  const [typed, setTyped] = useState(terms)
  useEffect(() => setTyped(terms), [terms])
  const changed = typed.trim() !== terms
  const save = () => changed && void configureSpeech({ terms: typed.trim() })
  return (
    <SBlock>
      <div className="flex flex-col gap-0.5">
        <div className="text-[14px] text-foreground">{t('Terms')}</div>
        <div className="text-[12px] leading-snug text-muted-foreground">
          {t('Names and commands to expect, separated by commas. Qwen3-ASR and the cloud service are told them')}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Input
          className="h-8 flex-1"
          aria-label={t('Terms')}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && save()}
          placeholder="oxfmt, useComposerUi, cargo test"
          spellCheck={false}
        />
        {changed && (
          <Button size="sm" variant="secondary" onClick={save}>
            {t('Save')}
          </Button>
        )}
      </div>
    </SBlock>
  )
}

export function DictationEngineCard() {
  const engine = useSettings((s) => s.dictationEngine)
  const key = useSettings((s) => s.dictationKey)
  const sound = useSettings((s) => s.dictationSound)
  const { models, cloud, terms, error } = useSpeech()
  useEffect(() => {
    void loadSpeech()
  }, [])
  const choose = (dictationEngine: Settings['dictationEngine']) => {
    updateSettings({ dictationEngine })
    // Chosen, and downloaded at once if it is not there.
    const model = models?.find((m) => m.id === dictationEngine)
    if (model && (model.state === 'absent' || model.state === 'failed')) void downloadModel(model.id)
  }
  const how =
    engine === 'system'
      ? t("macOS's own dictation: the words appear as you speak")
      : engine === 'cloud'
        ? t('A cloud service of your choosing: the recording is sent to it when you stop, and the words appear then')
        : t(
            'A model on the computer the service runs on: the words appear as you speak, and the recording goes nowhere else',
          )
  // Fn is macOS's key: the app never sees it pressed.
  const fn = engine !== 'system' && key === 'Fn' ? t("Fn still starts macOS's dictation: record another key below") : ''
  return (
    <SCard>
      <SRow
        title={t('Recognition')}
        hint={
          <>
            {how}
            {fn && <span className="block">{fn}</span>}
          </>
        }
      >
        <Seg<Settings['dictationEngine']>
          label={t('Recognition')}
          value={engine}
          onChange={choose}
          options={[
            { id: 'system', label: 'macOS' },
            { id: 'sense-voice', label: 'SenseVoice' },
            { id: 'qwen3-asr', label: 'Qwen3-ASR' },
            { id: 'cloud', label: t('Cloud') },
          ]}
        />
      </SRow>
      {engine !== 'system' && (
        <SRow title={t('Sounds')} hint={t('A soft sound when dictation starts and when it stops')}>
          <Switch
            checked={sound}
            onCheckedChange={(dictationSound) => {
              updateSettings({ dictationSound })
              // Turned on: what it sounds like.
              if (dictationSound) playTune('listening')
            }}
            aria-label={t('Sounds')}
          />
        </SRow>
      )}
      {models === null ? (
        <SRow title={t('Models')} hint={error ?? t('The service is not connected')} />
      ) : (
        <>
          {models.map((model) => (
            <ModelRow key={model.id} model={model} />
          ))}
          {engine === 'cloud' && cloud && <CloudForm cloud={cloud} />}
          {(engine === 'cloud' || engine === 'qwen3-asr') && <TermsField terms={terms} />}
        </>
      )}
    </SCard>
  )
}
