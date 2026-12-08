// Settings › Environment: bringing over what an agent was given in its own
// settings (Claude Code's `settings.json` `env`, Codex's `config.toml`,
// the Gemini CLI's `.env`), so every agent has it. The service reads the
// files and hands back names only (`agent_env.rs`); the values go from
// there to the store without coming to this window.

import { useEffect, useState } from 'react'
import { ErrorLine, Modal, Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { t, tf } from '@/i18n'
import { client, failed } from '@/store/app'
import { Seg } from './settingsKit'

export interface AgentVar {
  name: string
  /** Whether it looks like a secret, by its name or a password in an address. */
  secret: boolean
  /** Whether one of that name is set here already. */
  set: boolean
  /** Why it may not be set here, if it may not. */
  refused: string | null
}

export interface AgentSource {
  /** The provider: `claude`, or an account's name. */
  id: string
  label: string
  /** The file it is in, the home folder as `~`. */
  path: string
  vars: AgentVar[]
}

export async function agentSources(): Promise<AgentSource[]> {
  const p = await client.request('env/agents', {}, 30_000)
  return Array.isArray(p.sources) ? (p.sources as unknown as AgentSource[]) : []
}

/** What an import ticks first: what is not set here yet and may be. */
export const firstTicked = (source: AgentSource): Set<string> =>
  new Set(source.vars.filter((v) => !v.set && !v.refused).map((v) => v.name))

export function AgentEnvImport({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImported: () => void
}) {
  const [sources, setSources] = useState<AgentSource[] | null>(null)
  const [error, setError] = useState<string>()
  const [from, setFrom] = useState<string>('')
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [secret, setSecret] = useState<Record<string, boolean>>({})
  const [saving, setSaving] = useState(false)

  const choose = (source: AgentSource | undefined): void => {
    setFrom(source?.id ?? '')
    setTicked(source ? firstTicked(source) : new Set())
    setSecret(source ? Object.fromEntries(source.vars.map((v) => [v.name, v.secret])) : {})
  }

  const load = (): void => {
    setSources(null)
    setError(undefined)
    agentSources()
      .then((found) => {
        setSources(found)
        choose(found[0])
      })
      .catch((e: Error) => setError(e.message))
  }

  useEffect(() => {
    if (open) load()
  }, [open])

  const source = sources?.find((s) => s.id === from)
  const chosen = source?.vars.filter((v) => ticked.has(v.name)) ?? []

  const importChosen = (): void => {
    if (!source || !chosen.length) return
    setSaving(true)
    client
      .request('env/agents/import', {
        from: source.id,
        vars: chosen.map((v) => ({ name: v.name, secret: secret[v.name] === true })),
      })
      .then(() => {
        onImported()
        onOpenChange(false)
      })
      .catch(failed(t('Could not import them')))
      .finally(() => setSaving(false))
  }

  const toggle = (name: string, on: boolean): void =>
    setTicked((s) => {
      const next = new Set(s)
      if (on) next.add(name)
      else next.delete(name)
      return next
    })

  const allowed = source?.vars.filter((v) => !v.refused) ?? []
  const allTicked = allowed.length > 0 && allowed.every((v) => ticked.has(v.name))

  let body
  if (error) {
    body = (
      <div className="pb-3">
        <ErrorLine message={error} onRetry={load} />
      </div>
    )
  } else if (!sources) {
    body = (
      <div className="flex items-center gap-2 py-8 text-[13px] text-muted-foreground">
        <Spinner className="size-4" />
        {t('Reading the agents’ settings…')}
      </div>
    )
  } else if (!source) {
    body = (
      <p className="py-6 text-center text-[12.5px] leading-relaxed text-muted-foreground">
        {t(
          'No variables were found in the agents’ settings: Claude’s settings.json env, Codex’s config.toml shell_environment_policy.set or Gemini’s .env.',
        )}
      </p>
    )
  } else {
    body = (
      <div className="flex flex-col gap-2 pb-3">
        {sources.length > 1 && (
          <Seg<string>
            value={from}
            label={t('Import from')}
            options={sources.map((s) => ({ id: s.id, label: s.label }))}
            onChange={(id) => choose(sources.find((s) => s.id === id))}
          />
        )}
        <div className="flex items-center gap-3 px-2 pt-1">
          <Checkbox
            checked={allTicked}
            aria-label={t('All')}
            onCheckedChange={(v) => setTicked(v === true ? new Set(allowed.map((a) => a.name)) : new Set())}
          />
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted-foreground">{source.path}</span>
        </div>
        <div className="flex flex-col">
          {source.vars.map((v) => {
            const on = ticked.has(v.name)
            const isSecret = secret[v.name] === true
            return (
              <div key={v.name} className="flex items-center gap-3 rounded-md px-2 py-1.5">
                <Checkbox
                  checked={on}
                  disabled={!!v.refused}
                  aria-label={v.name}
                  onCheckedChange={(c) => toggle(v.name, c === true)}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span
                    className={
                      v.refused ? 'truncate font-mono text-[12.5px] opacity-50' : 'truncate font-mono text-[12.5px]'
                    }
                  >
                    {v.name}
                  </span>
                  {v.refused ? (
                    <span className="text-[11.5px] text-muted-foreground">{t(v.refused)}</span>
                  ) : v.set ? (
                    <span className={on ? 'text-[11.5px] text-warning' : 'text-[11.5px] text-muted-foreground'}>
                      {on ? t('Replaces the one of that name') : t('Already set')}
                    </span>
                  ) : null}
                </span>
                {!v.refused && (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="w-[64px] text-muted-foreground"
                    disabled={!on}
                    title={t('Import it as a secret or a variable')}
                    onClick={() => setSecret((s) => ({ ...s, [v.name]: !isSecret }))}
                  >
                    {isSecret ? t('Secret') : t('Variable')}
                  </Button>
                )}
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      width={560}
      title={t('Import from an agent')}
      about={t(
        'Bring over what you gave one agent in its own settings, so every agent has it. Only names come to this window.',
      )}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('Cancel')}
          </Button>
          {source && (
            <Button onClick={importChosen} disabled={saving || !chosen.length}>
              {saving && <Spinner className="size-3.5" />}
              {chosen.length === 0 ? t('Import') : chosen.length === 1 ? t('Import 1') : tf('Import {}', chosen.length)}
            </Button>
          )}
        </>
      }
    >
      {body}
    </Modal>
  )
}
