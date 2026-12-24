// Settings › Computer use: whether the agents may use the apps of the
// computer the service runs on (the service's `computer.rs`, Cua Driver),
// the driver's state, and, on this Mac, Aries's own Accessibility and
// Screen Recording grants, which the driver acts with.

import { Check, Cpu, Trash2 } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { ErrorLine, Spinner, Switch } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'
import { client, failed } from '@/store/app'
import type { ComputerPermissions, SkydiveConfig, SkydiveListed, SkydiveStatus } from '../../../../shared/bridge'
import { SCard, SRow, SSectionAbout, Select } from './settingsKit'
import { isThisMac, loadConfig } from './store'

interface ComputerStatus {
  enabled: boolean
  supported: boolean
  version: string
  installed: boolean
  bundled: boolean
  downloading: boolean
  error: string | null
  embedded: boolean
  /** What web pages go through; absent from a service that cannot choose. */
  browser?: 'cua-driver' | 'openskydive'
  /** Whether OpenSkydive is on, on the service's computer. */
  skydive?: boolean
}

export function ComputerSection() {
  const [status, setStatus] = useState<ComputerStatus | null>(null)
  const [grants, setGrants] = useState<ComputerPermissions | null>(null)
  const [error, setError] = useState<string>()
  const mine = isThisMac() && !!window.aries.computer
  const ask = (type: string, body: Record<string, unknown> = {}): Promise<void> =>
    client
      .request(type, body, 15_000)
      .then((p) => {
        setError(undefined)
        setStatus(p as unknown as ComputerStatus)
      })
      .catch((e: Error) => setError(e.message))
  const checkGrants = (): void => {
    if (mine) void window.aries.computer?.permissions().then(setGrants)
  }
  useEffect(() => {
    void ask('computer/status')
    checkGrants()
    // Grants given in System Settings show when the window is back in front.
    const again = (): void => checkGrants()
    window.addEventListener('focus', again)
    // And as soon as one comes while System Settings is in front (the drag-to-allow bar).
    const off = mine ? window.aries.computer?.onChanged?.(setGrants) : undefined
    // OpenSkydive turned on or off below: whether web pages can go through it.
    const offSkydive = mine ? window.aries.computer?.onSkydiveChanged?.(() => void ask('computer/status')) : undefined
    return () => {
      window.removeEventListener('focus', again)
      off?.()
      offSkydive?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // While the driver downloads, how it goes.
  useEffect(() => {
    if (!status?.downloading) return
    const timer = window.setInterval(() => void ask('computer/status'), 1500)
    return () => window.clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status?.downloading])
  const setEnabled = (on: boolean): void => {
    void ask('computer/set', { enabled: on }).then(() => loadConfig())
  }
  const grant = (which: 'accessibility' | 'screenRecording'): void => {
    void window.aries.computer
      ?.ask(which)
      .then(setGrants)
      .catch(failed(t('Could not open System Settings')))
  }
  const enabled = status?.enabled ?? false
  const showGrants = enabled && mine && grants?.mac && status?.embedded
  // Under OpenSkydive's own switch, which it needs on; that switch is only on
  // this Mac, so for another computer it stays with the driver.
  const browserRow = status && enabled && status.embedded && status.browser && (
    <SRow
      id="computer-browser"
      title={t('Web pages through OpenSkydive')}
      hint={
        status.skydive
          ? t(
              'Agents work in your browser as you would, so Chrome does not ask you to allow debugging. The browser comes to the front while they do. Off: through Cua Driver, in the background.',
            )
          : t('Turn on OpenSkydive first. Until then web pages go through Cua Driver.')
      }
    >
      <Switch
        checked={status.browser === 'openskydive'}
        disabled={!status.skydive && status.browser !== 'openskydive'}
        onCheckedChange={(on) =>
          void ask('computer/set', { browser: on ? 'openskydive' : 'cua-driver' }).then(() => loadConfig())
        }
        aria-label={t('Web pages through OpenSkydive')}
      />
    </SRow>
  )
  return (
    <>
      <SCard>
        <SRow
          id="computer-enabled"
          title={t('Computer use')}
          hint={t(
            'Every agent, Claude Code, Codex, Gemini, Antigravity or Grok, can use the apps on this computer: it sees their windows and clicks and types in them in the background. Each action is approved like any other tool.',
          )}
        >
          <Switch
            checked={enabled}
            disabled={!status || (!status.supported && !enabled)}
            onCheckedChange={setEnabled}
            aria-label={t('Computer use')}
          />
        </SRow>
        {status && enabled && (
          <SRow
            id="computer-driver"
            title={t('Cua Driver')}
            hint={
              status.installed
                ? tf(status.bundled ? 'Version {}, carried by Aries.' : 'Version {}, downloaded.', status.version)
                : status.downloading
                  ? t('Downloading…')
                  : status.supported
                    ? t('Not downloaded yet.')
                    : t('Not available on this computer.')
            }
          >
            {status.installed ? (
              <Check className="size-4 text-(--ok)" />
            ) : status.downloading ? (
              <Spinner />
            ) : status.supported ? (
              <Button size="sm" variant="outline" onClick={() => void ask('computer/install')}>
                {t('Download')}
              </Button>
            ) : null}
          </SRow>
        )}
        {!mine && browserRow}
        {showGrants && grants && (
          <>
            <SRow
              id="computer-accessibility"
              title={t('Accessibility')}
              hint={t('Lets Aries click, type and read the apps’ windows.')}
            >
              {grants.accessibility ? (
                <Check className="size-4 text-(--ok)" />
              ) : (
                <Button size="sm" variant="outline" onClick={() => grant('accessibility')}>
                  {t('Allow')}
                </Button>
              )}
            </SRow>
            <SRow
              id="computer-screen"
              title={t('Screen Recording')}
              hint={t('Lets Aries see the apps’ windows, for screenshots of them.')}
            >
              {grants.screenRecording ? (
                <Check className="size-4 text-(--ok)" />
              ) : (
                <Button size="sm" variant="outline" onClick={() => grant('screenRecording')}>
                  {t('Allow')}
                </Button>
              )}
            </SRow>
          </>
        )}
      </SCard>
      {status?.error && <ErrorLine message={status.error} onRetry={() => void ask('computer/install')} />}
      {error && <ErrorLine message={error} onRetry={() => void ask('computer/status')} />}
      {enabled && (
        <p className="px-1 text-[12px] text-muted-foreground">
          {t('Sessions started from now on have it; a running one gets it when it starts again.')}
        </p>
      )}
      {mine && <SkydiveSection browserRow={browserRow} />}
    </>
  )
}

const SKYDIVE_MODELS: { id: SkydiveConfig['provider']; label: string }[] = [
  { id: 'gemini', label: 'Gemini Live' },
  { id: 'openai', label: 'OpenAI Realtime' },
  { id: 'local', label: 'Local model' },
  { id: 'custom', label: 'OpenAI-compatible server' },
  { id: 'codex', label: 'Codex (ChatGPT account)' },
]

const KEY_PAGES: Record<'gemini' | 'openai', string> = {
  gemini: 'https://aistudio.google.com/apikey',
  openai: 'https://platform.openai.com/api-keys',
}

/** Servers to pick from for the local and the custom model; any other address can be typed. */
const SERVERS: Record<'local' | 'custom', { label: string; url: string; keys?: string; example?: string }[]> = {
  local: [
    { label: 'Ollama', url: 'http://localhost:11434/v1' },
    { label: 'LM Studio', url: 'http://localhost:1234/v1' },
  ],
  custom: [
    {
      label: 'OpenRouter',
      url: 'https://openrouter.ai/api/v1',
      keys: 'https://openrouter.ai/settings/keys',
      example: 'anthropic/claude-sonnet-4.5',
    },
    {
      label: 'DeepSeek',
      url: 'https://api.deepseek.com/v1',
      keys: 'https://platform.deepseek.com/api_keys',
      example: 'deepseek-chat',
    },
    {
      label: 'Anthropic',
      url: 'https://api.anthropic.com/v1',
      keys: 'https://console.anthropic.com/settings/keys',
      example: 'claude-sonnet-4-5',
    },
  ],
}
const LOCAL_SERVER = SERVERS.local[0].url
const LOCAL_MODEL = 'qwen3-vl:30b'
const trimServer = (url: string): string => url.trim().replace(/\/+$/, '')

/**
 * OpenSkydive, the voice capsule (⌃⌥Space, or the sidebar's star). Aries
 * does not carry it: turning it on downloads it. Then the live model it
 * talks to, its key and whether it answers aloud. OpenSkydive keeps them
 * itself (its defaults, the login keychain); here they are read and set
 * through `openskydive config`. `browserRow`: whether the agents' web pages go
 * through it, shown right under its switch.
 */
function SkydiveSection({ browserRow }: { browserRow: ReactNode }) {
  const computer = window.aries.computer
  const [status, setStatus] = useState<SkydiveStatus | null>(null)
  const [config, setConfig] = useState<SkydiveConfig | null>()
  const [key, setKey] = useState('')
  const [error, setError] = useState<string>()
  const enable = (on: boolean): void => {
    setError(undefined)
    void computer
      ?.skydiveEnable?.(on)
      .then(setStatus)
      .catch((e: Error) => {
        setError(e.message)
        void computer?.skydiveStatus?.().then(setStatus)
      })
  }
  useEffect(() => {
    void computer?.skydiveStatus?.().then(setStatus)
    return computer?.onSkydiveChanged?.(setStatus)
  }, [computer])
  const apply = (next: Promise<SkydiveConfig | null> | undefined): void => {
    void next
      ?.then((c) => {
        setError(undefined)
        setConfig(c)
      })
      .catch((e: Error) => setError(e.message))
  }
  const on = status?.enabled && status.installed
  useEffect(() => {
    if (on) apply(computer?.skydiveConfig?.())
    else setConfig(null)
  }, [computer, on])
  // A copy from before servers and models could be chosen: the newest one,
  // once, as soon as these settings show it.
  const [updated, setUpdated] = useState(false)
  const update = (): void => {
    setUpdated(true)
    setError(undefined)
    void computer
      ?.skydiveUpdate?.()
      .then((s) => {
        setStatus(s)
        apply(computer?.skydiveConfig?.())
      })
      .catch((e: Error) => setError(e.message))
  }
  // (Before Codex could be chosen counts as too old as well.)
  const old = !!config && !config.providers?.includes('codex')
  useEffect(() => {
    if (old && !updated && computer?.skydiveUpdate) update()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [old])
  if (!status) return null
  const switchCard = (
    <SCard>
      <SRow
        id="skydive-enabled"
        title="OpenSkydive"
        hint={
          status.downloading
            ? t('Downloading…')
            : status.installed
              ? t('On: the star in the sidebar and ⌃⌥Space bring up the capsule. Off: it does not run.')
              : t('Not part of Aries. Turning it on downloads it from its own page.')
        }
      >
        {status.downloading ? (
          <Spinner />
        ) : (
          <Switch checked={!!status.enabled} onCheckedChange={enable} aria-label="OpenSkydive" />
        )}
      </SRow>
      {browserRow}
    </SCard>
  )
  const about = t('Talk to your Mac: ⌃⌥Space or the star in the sidebar brings up the capsule. Click its mic to speak.')
  if (!config) {
    return (
      <SSectionAbout title="OpenSkydive" about={about}>
        {switchCard}
        {error && <ErrorLine message={error} onRetry={() => enable(true)} />}
      </SSectionAbout>
    )
  }
  const provider = config.provider
  const keyed = provider === 'gemini' || provider === 'openai' || provider === 'custom' ? provider : null
  // An OpenSkydive from before `custom` has neither the server settings nor a model list.
  const servers = !!config.providers
  const turnBased = servers && (provider === 'local' || provider === 'custom') ? provider : null
  const saveKey = (value: string): void => {
    if (!keyed) return
    apply(computer?.skydiveKey?.(keyed, value))
    setKey('')
  }
  const server = turnBased ? (config.endpoints?.[turnBased] ?? '') : ''
  const preset = turnBased
    ? SERVERS[turnBased].find((s) => s.url === (server || (turnBased === 'local' ? LOCAL_SERVER : '')))
    : undefined
  const keyPage = keyed === 'custom' ? preset?.keys : keyed ? KEY_PAGES[keyed] : undefined
  return (
    <SSectionAbout title="OpenSkydive" about={about}>
      {switchCard}
      <SCard>
        <SRow
          id="skydive-model"
          title={t('Live model')}
          hint={t('The model you talk to. It sees the screen and works the apps.')}
        >
          <Select
            icon={<Cpu />}
            label={t(SKYDIVE_MODELS.find((m) => m.id === provider)?.label ?? provider)}
            ariaLabel={t('Live model')}
            groups={[
              {
                items: SKYDIVE_MODELS.filter(
                  (m) => m.id === provider || (config.providers ?? ['gemini', 'openai', 'local']).includes(m.id),
                ).map((m) => ({
                  id: m.id,
                  label: t(m.label),
                  checked: m.id === provider,
                  onSelect: () => apply(computer?.skydiveSet?.('provider', m.id)),
                })),
              },
            ]}
          />
        </SRow>
        {old && (
          <SRow
            id="skydive-update"
            title={t('Server and model')}
            hint={
              status.downloading
                ? t('Updating OpenSkydive to choose them…')
                : t('This OpenSkydive is too old to choose them. Update it.')
            }
          >
            {status.downloading ? (
              <Spinner />
            ) : (
              <Button size="sm" onClick={update}>
                {t('Update')}
              </Button>
            )}
          </SRow>
        )}
        {turnBased && (
          <SkydiveServer
            provider={turnBased}
            server={server}
            preset={preset?.label}
            onSave={(url) => apply(computer?.skydiveSet?.(`endpoint.${turnBased}`, url))}
          />
        )}
        {keyed && (
          <SRow
            id="skydive-key"
            title={t('API key')}
            hint={
              <>
                {config.keys[keyed]
                  ? t('Saved in the login keychain.')
                  : keyed === 'custom'
                    ? t('Most hosted servers need one.')
                    : t('Needed before the capsule can start.')}
                {keyPage && (
                  <>
                    {' '}
                    <a className="underline underline-offset-2" href={keyPage} target="_blank" rel="noreferrer">
                      {t('Get a key')}
                    </a>
                  </>
                )}
              </>
            }
          >
            <div className="flex items-center gap-2">
              <Input
                className="h-8 w-56 font-mono text-[12px]"
                aria-label={t('API key')}
                type="password"
                autoComplete="off"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && key.trim()) saveKey(key.trim())
                }}
                placeholder={
                  config.keys[keyed] ? t('Saved. Type another to replace it') : keyed === 'gemini' ? 'AIza…' : 'sk-…'
                }
                spellCheck={false}
              />
              {key.trim() ? (
                <Button size="sm" onClick={() => saveKey(key.trim())}>
                  {t('Save')}
                </Button>
              ) : (
                config.keys[keyed] && (
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label={t('Remove the key')}
                    title={t('Remove the key')}
                    onClick={() => saveKey('')}
                  >
                    <Trash2 />
                  </Button>
                )
              )}
            </div>
          </SRow>
        )}
        {servers && provider === 'codex' && (
          <SkydiveModel
            provider="codex"
            model={config.models.codex ?? ''}
            example=""
            ask={String(config.codex)}
            onSave={(id) => apply(computer?.skydiveSet?.('model.codex', id))}
          />
        )}
        {turnBased && (
          <SkydiveModel
            provider={turnBased}
            model={config.models[turnBased] ?? ''}
            example={turnBased === 'local' ? LOCAL_MODEL : (preset?.example ?? 'anthropic/claude-sonnet-4.5')}
            // Asked again when the server or its key changes.
            ask={`${server}|${keyed ? !!config.keys[keyed] : ''}`}
            onSave={(id) => apply(computer?.skydiveSet?.(`model.${turnBased}`, id))}
          />
        )}
        <SRow id="skydive-voice" title={t('Spoken replies')} hint={t('Answers aloud as well as in the bubbles.')}>
          <Switch
            checked={config.voice}
            onCheckedChange={(on) => apply(computer?.skydiveSet?.('voice', on ? 'true' : 'false'))}
            aria-label={t('Spoken replies')}
          />
        </SRow>
      </SCard>
      {error && <ErrorLine message={error} onRetry={() => apply(computer?.skydiveConfig?.())} />}
    </SSectionAbout>
  )
}

/** Where the local or the custom model runs: a known server picked, or any address typed. */
function SkydiveServer({
  provider,
  server,
  preset,
  onSave,
}: {
  provider: 'local' | 'custom'
  server: string
  preset?: string
  onSave: (url: string) => void
}) {
  const [draft, setDraft] = useState(server)
  useEffect(() => setDraft(server), [server])
  const save = (): void => {
    const next = trimServer(draft)
    if (next !== server) onSave(next)
  }
  return (
    <SRow
      id="skydive-server"
      title={t('Server')}
      hint={
        provider === 'local'
          ? t('Any OpenAI-compatible server on this Mac. Empty is Ollama.')
          : t('Any OpenAI-compatible server. Hearing and the voice stay on this Mac.')
      }
    >
      <div className="flex items-center gap-2">
        <Select
          label={preset ?? t('Other')}
          ariaLabel={t('Server')}
          groups={[
            {
              items: SERVERS[provider].map((s) => ({
                id: s.url,
                label: s.label,
                hint: s.url,
                checked: s.label === preset,
                onSelect: () => onSave(provider === 'local' && s.url === LOCAL_SERVER ? '' : s.url),
              })),
            },
          ]}
        />
        <Input
          className="h-8 w-56 font-mono text-[12px]"
          aria-label={t('Server address')}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save()
          }}
          placeholder={provider === 'local' ? LOCAL_SERVER : 'https://…/v1'}
          spellCheck={false}
        />
      </div>
    </SRow>
  )
}

/**
 * The model on that server: picked from what it offers when it answers,
 * else typed.
 */
function SkydiveModel({
  provider,
  model,
  example,
  ask,
  onSave,
}: {
  provider: SkydiveListed
  model: string
  example: string
  ask: string
  onSave: (id: string) => void
}) {
  const computer = window.aries.computer
  const [models, setModels] = useState<string[] | null>(null)
  const [problem, setProblem] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [draft, setDraft] = useState(model)
  // An id the server's list leaves out (an alias), typed instead.
  const [typing, setTyping] = useState(false)
  useEffect(() => setDraft(model), [model])
  const load = (): void => {
    if (!computer?.skydiveModels) return
    setLoading(true)
    void computer
      .skydiveModels(provider)
      .then((ids) => {
        setModels(ids)
        setProblem(undefined)
      })
      .catch((e: Error) => {
        setModels(null)
        setProblem(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
      })
      .finally(() => setLoading(false))
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [computer, provider, ask])
  const save = (): void => {
    const next = draft.trim()
    setTyping(false)
    if (next !== model) onSave(next)
  }
  const current = model || (provider === 'local' ? LOCAL_MODEL : '')
  const codex = provider === 'codex'
  const hint = loading
    ? codex
      ? t('Asking Codex for the models of your ChatGPT plan…')
      : t('Asking the server for its models…')
    : problem
      ? problem
      : codex
        ? t(
            'Uses the ChatGPT account signed in to Codex on this Mac: no API key. Turn by turn, a second or two a step.',
          )
        : models && models.length === 0
          ? provider === 'local'
            ? tf('The server has no models yet. With Ollama: ollama pull {}', LOCAL_MODEL)
            : t('The server lists no models. Type the id.')
          : provider === 'local'
            ? t('It needs to see images and call tools.')
            : t('It needs to call tools. Without image input it gets the outline alone.')
  return (
    <SRow id="skydive-server-model" title={t('Model')} hint={hint}>
      <div className="flex items-center gap-2">
        {problem && (
          <Button size="sm" variant="ghost" onClick={load}>
            {t('Try again')}
          </Button>
        )}
        {models && models.length > 0 && !typing ? (
          <Select
            icon={<Cpu />}
            label={current || (codex ? t("Codex's default") : t('Pick a model'))}
            ariaLabel={t('Model')}
            groups={[
              ...(codex
                ? [
                    {
                      items: [
                        { id: 'default', label: t("Codex's default"), checked: !model, onSelect: () => onSave('') },
                      ],
                    },
                  ]
                : []),
              {
                items: models.map((id) => ({
                  id,
                  label: id,
                  checked: id === current,
                  onSelect: () => onSave(id),
                })),
              },
              { items: [{ id: 'type', label: t('Type an id…'), onSelect: () => setTyping(true) }] },
            ]}
          />
        ) : (
          <Input
            className="h-8 w-56 font-mono text-[12px]"
            aria-label={t('Model')}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === 'Enter') save()
            }}
            placeholder={example}
            spellCheck={false}
            autoFocus={typing}
          />
        )}
        {loading && <Spinner />}
      </div>
    </SRow>
  )
}
