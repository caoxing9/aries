import { Bot, Check, ExternalLink, KeyRound, Pencil, Plus, ShieldCheck, Trash2, Variable } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Badge, Confirm, Empty, ErrorLine, SearchField, Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'
import { client, failed } from '@/store/app'
import { AgentEnvImport, type AgentSource, agentSources } from './AgentEnvImport'
import { accountHint, accountLabel, nameProblem, type OpAccount, type OpStatus } from './onePassword'
import { OnePasswordPicker, opCliStatus, updateOpCli } from './OnePasswordPicker'
import { SBlock, SCard, Seg, Select, SRow, SSection } from './settingsKit'

export interface EnvVar {
  name: string
  secret: boolean
  source: 'value' | '1password'
  value: string | null
  set: boolean
  account?: string | null
  environment?: string | null
  readError?: string | null
}

type Keep = 'restart' | '1d' | '7d' | '30d'

interface ServiceAccount {
  vaults: string[]
}

interface EnvState {
  vars: EnvVar[]
  onePasswordAccount: string | null
  onePasswordKeep: Keep
  onePasswordServiceAccount: ServiceAccount | null
}

const KEEPS: Keep[] = ['restart', '1d', '7d', '30d']

type Kind = 'secrets' | 'variables'

const isReference = (value: string): boolean => value.startsWith('op://') || value.startsWith('op-env://')

export const kindOf = (v: EnvVar): Kind => (v.secret || v.source === '1password' ? 'secrets' : 'variables')

export const matches = (v: EnvVar, query: string): boolean => {
  const q = query.trim().toLowerCase()
  return !q || [v.name, v.value, v.environment].some((text) => text?.toLowerCase().includes(q))
}

const stateOf = (payload: Record<string, unknown>): EnvState => ({
  vars: Array.isArray(payload.vars) ? (payload.vars as unknown as EnvVar[]) : [],
  onePasswordAccount: typeof payload.onePasswordAccount === 'string' ? payload.onePasswordAccount : null,
  onePasswordKeep: KEEPS.includes(payload.onePasswordKeep as Keep) ? (payload.onePasswordKeep as Keep) : '1d',
  onePasswordServiceAccount:
    payload.onePasswordServiceAccount && typeof payload.onePasswordServiceAccount === 'object'
      ? { vaults: ((payload.onePasswordServiceAccount as { vaults?: string[] }).vaults ?? []).map(String) }
      : null,
})

const keepLabel = (keep: Keep): string =>
  ({
    restart: t('Until Aries restarts'),
    '1d': t('1 day'),
    '7d': t('7 days'),
    '30d': t('30 days'),
  })[keep]

function OnePasswordKeepRow({
  keep,
  serviceAccount,
  onSaved,
}: {
  keep: Keep
  serviceAccount: boolean
  onSaved: (s: EnvState) => void
}) {
  const save = (choice: Keep): void =>
    void ask('env/settings', { onePasswordKeep: choice })
      .then(onSaved)
      .catch(failed(t('Could not save the setting')))
  return (
    <SRow
      id="env-1password-keep"
      title={t('Remember values read from 1Password')}
      hint={
        serviceAccount
          ? t(
              'Values are kept this long in your Keychain before the service account reads them again; 1Password limits how often it may read. Changing a variable reads it again.',
            )
          : t(
              'One unlock lasts this long: the values are kept in your Keychain, and agents use them without asking 1Password again. Changing a variable reads it again.',
            )
      }
    >
      <Select
        label={keepLabel(keep)}
        ariaLabel={t('Remember values read from 1Password')}
        groups={[
          {
            items: KEEPS.map((choice) => ({
              id: choice,
              label: keepLabel(choice),
              checked: choice === keep,
              onSelect: () => save(choice),
            })),
          },
        ]}
      />
    </SRow>
  )
}

async function ask(type: string, body: Record<string, unknown> = {}): Promise<EnvState> {
  return stateOf(await client.request(type, body, 60_000))
}

function describe(v: EnvVar): string {
  if (v.source === '1password' && v.value?.startsWith('op-env://'))
    return `${tf('Environment {}', v.environment ?? '')} › ${v.value.split('/').pop() ?? ''}`
  if (v.source === '1password') return v.value ?? ''
  if (v.secret) return v.set ? '••••••••' : t('Not set')
  return v.value ?? ''
}

const EMPTY_FIELD = 'This field is empty in 1Password'

function VarRow({ v, from, onEdit, onRemove }: { v: EnvVar; from?: string; onEdit: () => void; onRemove: () => void }) {
  const [check, setCheck] = useState<'checking' | { ok: boolean; error?: string } | null>(
    v.readError ? { ok: false, error: v.readError } : null,
  )
  const runCheck = (): void => {
    setCheck('checking')
    client
      .request('env/check', { name: v.name }, 60_000)
      .then((p) => setCheck({ ok: p.ok === true, error: typeof p.error === 'string' ? p.error : undefined }))
      .catch((error: Error) => setCheck({ ok: false, error: error.message }))
  }
  const hint =
    check && check !== 'checking' ? (
      check.ok ? (
        <span className="text-success">{t('Read from 1Password')}</span>
      ) : (
        <span className="text-destructive">
          {check.error === EMPTY_FIELD
            ? from
              ? tf('This field is empty in {}: pick it again from the account it is in', from)
              : t(EMPTY_FIELD)
            : (check.error ?? t('Could not be read'))}
        </span>
      )
    ) : (
      <span className="text-xs break-all">
        {from && <span>{from} · </span>}
        <span className="font-mono">{describe(v)}</span>
      </span>
    )
  return (
    <SRow
      title={
        <span className="flex items-center gap-2">
          <span className="font-mono text-sm">{v.name}</span>
          {v.source === '1password' && <Badge tone="primary">1Password</Badge>}
        </span>
      }
      hint={hint}
    >
      {v.source === '1password' && (
        <Button size="sm" variant="ghost" onClick={runCheck} disabled={check === 'checking'}>
          {check === 'checking' ? <Spinner className="size-(--icon-sm)" /> : <Check />}
          {t('Check')}
        </Button>
      )}
      <Button size="icon" variant="ghost" className="size-7" aria-label={t('Edit')} onClick={onEdit}>
        <Pencil className="size-(--icon-sm)" />
      </Button>
      <Button size="icon" variant="ghost" className="size-7" aria-label={t('Remove')} onClick={onRemove}>
        <Trash2 className="size-(--icon-sm)" />
      </Button>
    </SRow>
  )
}

function VarForm({
  kind,
  editing,
  taken,
  onSaved,
  onCancel,
}: {
  kind: Kind
  editing: EnvVar | null
  taken: string[]
  onSaved: (state: EnvState) => void
  onCancel: () => void
}) {
  const secret = kind === 'secrets'
  const [name, setName] = useState(editing?.name ?? '')
  const keepsSecret = !!editing && editing.secret && editing.source === 'value'
  const [value, setValue] = useState(keepsSecret ? '' : (editing?.value ?? ''))
  const [account, setAccount] = useState<string | null>(editing?.account ?? null)
  const [saving, setSaving] = useState(false)
  const [picking, setPicking] = useState(false)
  const trimmed = name.trim()
  const reference = isReference(value.trim())
  const nameIssue =
    nameProblem(trimmed) ??
    (trimmed !== editing?.name && taken.includes(trimmed) ? tf('{} is already set', trimmed) : undefined)
  const problem =
    nameIssue ?? (!secret && reference ? t('A 1Password reference is a secret: add it under Secrets') : undefined)
  const missingValue = !value && !keepsSecret
  const save = (): void => {
    if (problem || missingValue) return
    setSaving(true)
    const body: Record<string, unknown> = { name: trimmed, secret }
    if (editing && editing.name !== trimmed) body.previous = editing.name
    if (value) body.value = reference ? value.trim() : value
    if (value) body.account = reference ? account : null
    ask('env/set', body)
      .then(onSaved)
      .catch(failed(secret ? t('Could not save the secret') : t('Could not save the variable')))
      .finally(() => setSaving(false))
  }
  return (
    <SBlock>
      <div
        className={
          secret
            ? 'grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] gap-2'
            : 'grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2'
        }
      >
        <Input
          autoFocus={!editing}
          value={name}
          onChange={(e) => setName(e.target.value.toUpperCase())}
          placeholder={secret ? 'SIGNOZ_API_KEY' : 'SIGNOZ_URL'}
          className="font-mono"
          spellCheck={false}
          aria-label={t('Name')}
        />
        <Input
          autoFocus={!!editing}
          value={value}
          onChange={(e) => {
            setValue(e.target.value)
            setAccount(e.target.value === editing?.value ? (editing.account ?? null) : null)
          }}
          type={secret && !reference ? 'password' : 'text'}
          placeholder={keepsSecret ? t('Unchanged') : secret ? t('Value, or op://vault/item/field') : t('Value')}
          className="font-mono"
          spellCheck={false}
          autoComplete="off"
          aria-label={t('Value')}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save()
          }}
        />
        {secret && (
          <Button size="sm" variant="secondary" className="h-9" onClick={() => setPicking(true)}>
            <KeyRound />
            {t('Pick…')}
          </Button>
        )}
      </div>
      {secret && (
        <OnePasswordPicker
          open={picking}
          onOpenChange={setPicking}
          mode="pick"
          taken={taken}
          onPicked={(picked) => {
            setValue(picked.reference)
            setAccount(picked.account)
            if (!name.trim()) setName(picked.name)
          }}
        />
      )}
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="flex-1">
          {!secret
            ? t('Shown here as it is')
            : reference
              ? t('Read from 1Password when an agent starts; you may be asked to unlock it once')
              : keepsSecret
                ? t('Leave the value empty to keep it')
                : t('Kept on this Mac and never shown again, here or on your phone')}
        </span>
        {(trimmed || !nameIssue) && problem && <span className="text-destructive">{problem}</span>}
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t('Cancel')}
        </Button>
        <Button size="sm" onClick={save} disabled={saving || !!problem || missingValue}>
          {saving && <Spinner className="size-(--icon-sm)" />}
          {t('Save')}
        </Button>
      </div>
    </SBlock>
  )
}

function useOpAccounts(account: string | null | undefined, refresh: number) {
  const [accounts, setAccounts] = useState<OpAccount[] | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  useEffect(() => {
    if (account === undefined) return
    client
      .request('env/op/accounts', {}, 30_000)
      .then((p) => {
        setAccounts((p.accounts as unknown as OpAccount[]) ?? [])
        setSelected(typeof p.selected === 'string' ? p.selected : null)
      })
      .catch(() => setAccounts((known) => known ?? []))
  }, [account, refresh])
  return { accounts, selected }
}

type ReadWith = 'app' | 'serviceAccount'

const SERVICE_ACCOUNT_GUIDE = 'https://developer.1password.com/docs/service-accounts/get-started'

function OnePasswordReadRows({
  serviceAccount,
  asked,
  onSaved,
}: {
  serviceAccount: ServiceAccount | null
  asked: number
  onSaved: (s: EnvState) => void
}) {
  const [choice, setChoice] = useState<ReadWith>(serviceAccount ? 'serviceAccount' : 'app')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [stopping, setStopping] = useState(false)
  const form = useRef<HTMLDivElement>(null)
  const connected = serviceAccount !== null
  useEffect(() => setChoice(connected ? 'serviceAccount' : 'app'), [connected])
  useEffect(() => {
    if (!asked) return
    setChoice('serviceAccount')
    const timer = window.setTimeout(() => form.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 60)
    return () => window.clearTimeout(timer)
  }, [asked])
  const send = (value: string | null): void => {
    setBusy(true)
    setError(undefined)
    ask('env/op/service-account', { token: value })
      .then((next) => {
        setToken('')
        onSaved(next)
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false))
  }
  const choose = (next: ReadWith): void => {
    if (next === 'app' && connected) setStopping(true)
    else setChoice(next)
  }
  return (
    <>
      <SRow
        id="env-1password-read"
        title={t('Read 1Password with')}
        hint={
          choice === 'app'
            ? t('The 1Password app: it asks you to unlock when an agent needs a secret.')
            : t('A service account: it never asks, and reads only the vaults you gave it.')
        }
      >
        <Seg<ReadWith>
          value={choice}
          label={t('Read 1Password with')}
          onChange={choose}
          options={[
            { id: 'app', label: t('1Password app') },
            { id: 'serviceAccount', label: t('Service account') },
          ]}
        />
      </SRow>
      {choice === 'serviceAccount' && serviceAccount && (
        <SRow
          title={
            <span className="flex items-center gap-1.5">
              <ShieldCheck className="size-(--icon-sm) text-success" />
              {t('Service account connected')}
            </span>
          }
          hint={tf('Reads the vaults: {}', serviceAccount.vaults.join(', ') || '—')}
        >
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => setStopping(true)}>
            {t('Disconnect')}
          </Button>
        </SRow>
      )}
      {choice === 'serviceAccount' && !serviceAccount && (
        <SBlock>
          <div ref={form} className="flex flex-col gap-3">
            <ol className="flex list-decimal flex-col gap-1 pl-4 text-sm leading-relaxed text-muted-foreground">
              <li>
                {t(
                  'In 1Password, make a vault for agents, such as “Aries”, and move into it only the secrets they need. A service account cannot read your Private or Employee vault.',
                )}
              </li>
              <li>
                {t('On 1Password.com, open Developer › Service Accounts and create one that can read that vault.')}
              </li>
              <li>
                {t(
                  'Paste its token here. Aries keeps it in your Keychain; agents read with it and 1Password never asks.',
                )}
              </li>
            </ol>
            <div className="flex gap-2">
              <Input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && token.trim() && !busy) send(token.trim())
                }}
                placeholder="ops_…"
                aria-label={t('Service account token')}
                className="flex-1 font-mono text-xs"
                autoComplete="off"
                spellCheck={false}
              />
              <Button size="sm" disabled={busy || !token.trim()} onClick={() => send(token.trim())}>
                {busy && <Spinner className="size-(--icon-sm)" />}
                {t('Connect')}
              </Button>
            </div>
            {error && <ErrorLine message={error} />}
            <span>
              <Button size="xs" variant="ghost" onClick={() => void window.aries.openExternal(SERVICE_ACCOUNT_GUIDE)}>
                <ExternalLink />
                {t('How to make a service account')}
              </Button>
            </span>
          </div>
        </SBlock>
      )}
      <Confirm
        open={stopping}
        onOpenChange={setStopping}
        title={t('Stop using the service account?')}
        about={t('Aries forgets its token and reads 1Password through the app again, asking you to unlock.')}
        confirm={t('Disconnect')}
        onConfirm={() => {
          setStopping(false)
          send(null)
        }}
      />
    </>
  )
}

function OnePasswordAccountCard({
  account,
  keep,
  serviceAccount,
  askedForServiceAccount,
  accounts,
  selected,
  onSaved,
}: {
  account: string | null
  keep: Keep
  serviceAccount: ServiceAccount | null
  askedForServiceAccount: number
  accounts: OpAccount[] | null
  selected: string | null
  onSaved: (s: EnvState) => void
}) {
  const [text, setText] = useState(account ?? '')
  useEffect(() => setText(account ?? ''), [account])
  const save = (id: string): void =>
    void ask('env/settings', { onePasswordAccount: id })
      .then(onSaved)
      .catch(failed(t('Could not save the setting')))
  const current = accounts?.find((a) => a.id === selected)
  return (
    <SCard>
      <OnePasswordReadRows serviceAccount={serviceAccount} asked={askedForServiceAccount} onSaved={onSaved} />
      {!serviceAccount && (
        <SRow
          id="env-1password-account"
          title={t('Default 1Password account')}
          hint={t(
            'For references typed by hand. One picked from 1Password is read from the account it was picked in, whatever this is.',
          )}
        >
          {accounts && accounts.length > 0 ? (
            <Select
              label={current ? accountLabel(current) : selected ? selected : t('Default')}
              ariaLabel={t('Default 1Password account')}
              groups={[
                {
                  items: [
                    { id: '', label: t('Default'), checked: !selected, onSelect: () => save('') },
                    ...accounts.map((a) => ({
                      id: a.id,
                      label: accountLabel(a),
                      hint: accountHint(a),
                      checked: a.id === selected,
                      onSelect: () => save(a.id),
                    })),
                  ],
                },
              ]}
            />
          ) : (
            <>
              <Input
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="my.1password.com"
                className="w-[220px]"
                spellCheck={false}
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={text.trim() === (account ?? '')}
                onClick={() => save(text.trim())}
              >
                {t('Save')}
              </Button>
            </>
          )}
        </SRow>
      )}
      <OnePasswordKeepRow keep={keep} serviceAccount={serviceAccount !== null} onSaved={onSaved} />
    </SCard>
  )
}

function ImportOffer({ label, count, onClick }: { label: string; count: number; onClick: () => void }) {
  return (
    <span className="mt-3 flex justify-center">
      <Button size="sm" variant="secondary" onClick={onClick}>
        <Bot />
        {tf('Import from {} ({})', label, count)}
      </Button>
    </span>
  )
}

function OnePasswordCliCard({ refresh }: { refresh: number }) {
  const [status, setStatus] = useState<OpStatus | null>(null)
  const [updating, setUpdating] = useState(false)
  const [said, setSaid] = useState<string>()
  useEffect(() => {
    opCliStatus()
      .then(setStatus)
      .catch(() => undefined)
  }, [refresh])
  if (!status) return null
  const update = (): void => {
    setUpdating(true)
    setSaid(undefined)
    const before = status.version
    updateOpCli()
      .then((now) => {
        setStatus(now)
        setSaid(now.version === before ? t('Already the newest') : tf('Updated to {}', now.version ?? ''))
      })
      .catch(
        failed(status.installed ? t('Could not update the 1Password CLI') : t('Could not install the 1Password CLI')),
      )
      .finally(() => setUpdating(false))
  }
  const hint = !status.installed
    ? t('Not installed. Aries reads 1Password through it.')
    : [
        tf('Version {}', status.version ?? ''),
        status.environments ? undefined : t('update it to add from 1Password Environments'),
        said,
      ]
        .filter(Boolean)
        .join(' · ')
  return (
    <SCard>
      <SRow id="env-1password-cli" title={t('1Password CLI')} hint={hint}>
        <Button size="sm" variant="secondary" onClick={update} disabled={updating}>
          {updating && <Spinner className="size-(--icon-sm)" />}
          {status.installed ? t('Update') : t('Install')}
        </Button>
      </SRow>
    </SCard>
  )
}

export function EnvironmentSection() {
  const [state, setState] = useState<EnvState | null>(null)
  const [error, setError] = useState<string>()
  const [kind, setKind] = useState<Kind>('secrets')
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState<EnvVar | 'new' | null>(null)
  const [removing, setRemoving] = useState<EnvVar | null>(null)
  const [importing, setImporting] = useState(false)
  const [fromAgents, setFromAgents] = useState(false)
  const [agents, setAgents] = useState<AgentSource[]>([])
  const [pickerClosed, setPickerClosed] = useState(0)
  const [askedForServiceAccount, setAskedForServiceAccount] = useState(0)
  const { accounts, selected } = useOpAccounts(state?.onePasswordAccount, pickerClosed)
  const load = (): void => {
    setError(undefined)
    ask('env/list')
      .then(setState)
      .catch((e: Error) => setError(e.message))
  }
  const loadAgents = (): void => {
    agentSources()
      .then(setAgents)
      .catch(() => setAgents([]))
  }
  useEffect(load, [])
  useEffect(loadAgents, [])
  const list = useRef<HTMLDivElement>(null)
  const known = useRef<number | undefined>(undefined)
  const total = state?.vars.length
  useEffect(() => {
    if (known.current !== undefined && total !== undefined && total > known.current)
      list.current?.scrollTo({ top: list.current.scrollHeight })
    known.current = total
  }, [total])
  const saved = (next: EnvState): void => {
    setState(next)
    setEditing(null)
    setPickerClosed((n) => n + 1)
  }
  if (error) return <ErrorLine message={error} onRetry={load} />
  if (!state)
    return (
      <SCard>
        <div className="flex p-4">
          <Spinner />
        </div>
      </SCard>
    )
  const taken = state.vars.map((v) => v.name)
  const ofKind = state.vars.filter((v) => kindOf(v) === kind)
  const shown = ofKind.filter((v) => matches(v, query) || (editing !== 'new' && editing?.name === v.name))
  const count = (k: Kind): number => state.vars.filter((v) => kindOf(v) === k && matches(v, query)).length
  const tab = (k: Kind, label: string) => (
    <span className="flex items-center gap-1.5">
      {label}
      <span className="text-2xs tabular-nums opacity-60">{count(k)}</span>
    </span>
  )
  const secrets = kind === 'secrets'
  const add = (open: () => void): void => {
    setQuery('')
    open()
  }
  const unset = agents
    .map((a) => ({ a, n: a.vars.filter((v) => !v.set && !v.refused && !taken.includes(v.name)).length }))
    .filter(({ n }) => n > 0)
  const offer = unset[0]
  const readFrom = (v: EnvVar): string | undefined => {
    if (v.source !== '1password' || !accounts || accounts.length < 2) return undefined
    const id = v.account ?? selected
    const known = accounts.find((a) => a.id === id)
    return known ? accountLabel(known) : (id ?? t('Default account'))
  }
  return (
    <>
      <SSection title={t('Secrets and variables')}>
        <div className="flex items-center gap-2">
          <Seg<Kind>
            value={kind}
            label={t('Secrets and variables')}
            options={[
              { id: 'secrets', label: tab('secrets', t('Secrets')) },
              { id: 'variables', label: tab('variables', t('Variables')) },
            ]}
            onChange={(k) => {
              setKind(k)
              setEditing(null)
            }}
          />
          {state.vars.length > 0 && (
            <SearchField
              value={query}
              onChange={setQuery}
              placeholder={t('Search secrets and variables')}
              className="flex-1"
            />
          )}
        </div>
        <SCard id="setting-env-vars">
          {ofKind.length === 0 && editing === null ? (
            <div className="p-4">
              {secrets ? (
                <Empty icon={<KeyRound />} title={t('No secrets yet')}>
                  {t(
                    'Add the tokens and keys your skills and scripts read, typed here or from 1Password, once for every agent',
                  )}
                  {offer && <ImportOffer label={offer.a.label} count={offer.n} onClick={() => setFromAgents(true)} />}
                </Empty>
              ) : (
                <Empty icon={<Variable />} title={t('No variables yet')}>
                  {t('Add the settings that are not secret, such as an address or a region, once for every agent')}
                  {offer && <ImportOffer label={offer.a.label} count={offer.n} onClick={() => setFromAgents(true)} />}
                </Empty>
              )}
            </div>
          ) : null}
          {ofKind.length > 0 &&
            (shown.length === 0 ? (
              <div className="py-8 text-center text-sm text-muted-foreground">{t('Nothing matches')}</div>
            ) : (
              <div key={kind} ref={list} className="scroll-thin max-h-[min(480px,60vh)] overflow-y-auto">
                {shown.map((v) =>
                  editing !== 'new' && editing?.name === v.name ? (
                    <VarForm
                      key={v.name}
                      kind={kind}
                      editing={v}
                      taken={taken}
                      onSaved={saved}
                      onCancel={() => setEditing(null)}
                    />
                  ) : (
                    <VarRow
                      key={`${v.name}\n${v.value ?? ''}`}
                      v={v}
                      from={readFrom(v)}
                      onEdit={() => setEditing(v)}
                      onRemove={() => setRemoving(v)}
                    />
                  ),
                )}
              </div>
            ))}
          <div className={ofKind.length > 0 ? 'border-t' : undefined}>
            {editing === 'new' ? (
              <VarForm kind={kind} editing={null} taken={taken} onSaved={saved} onCancel={() => setEditing(null)} />
            ) : (
              <SBlock>
                <div className="flex gap-2">
                  <Button size="sm" variant="secondary" onClick={() => add(() => setEditing('new'))}>
                    <Plus />
                    {secrets ? t('New secret') : t('New variable')}
                  </Button>
                  {secrets && (
                    <Button size="sm" variant="secondary" onClick={() => add(() => setImporting(true))}>
                      <KeyRound />
                      {t('Add from 1Password')}
                    </Button>
                  )}
                  {agents.length > 0 && (
                    <Button size="sm" variant="secondary" onClick={() => add(() => setFromAgents(true))}>
                      <Bot />
                      {t('Import from an agent')}
                    </Button>
                  )}
                </div>
              </SBlock>
            )}
          </div>
        </SCard>
        <p className="px-1 text-xs text-muted-foreground">
          {secrets
            ? t(
                'Secrets are kept on this Mac, or in 1Password, and never shown again. Every agent, Claude, Codex, Gemini and the rest, has them set and is told their names, never their values. A change reaches a conversation at its next message.',
              )
            : t(
                'Variables are shown as they are, for what is not secret. Every agent, Claude, Codex, Gemini and the rest, has them set. A change reaches a conversation at its next message.',
              )}
        </p>
      </SSection>
      <SSection title="1Password">
        <OnePasswordCliCard refresh={pickerClosed} />
        <OnePasswordAccountCard
          account={state.onePasswordAccount}
          keep={state.onePasswordKeep}
          serviceAccount={state.onePasswordServiceAccount}
          askedForServiceAccount={askedForServiceAccount}
          accounts={accounts}
          selected={selected}
          onSaved={setState}
        />
      </SSection>
      <OnePasswordPicker
        open={importing}
        onOpenChange={(open) => {
          setImporting(open)
          if (!open) {
            load()
            setPickerClosed((n) => n + 1)
          }
        }}
        mode="import"
        taken={taken}
        onUseServiceAccount={() => setAskedForServiceAccount((n) => n + 1)}
      />
      <AgentEnvImport
        open={fromAgents}
        onOpenChange={setFromAgents}
        onImported={() => {
          load()
          loadAgents()
        }}
      />
      <Confirm
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={tf('Remove {}?', removing?.name ?? '')}
        about={t('Conversations will not have it from their next message.')}
        confirm={t('Remove')}
        onConfirm={() => {
          const name = removing?.name
          setRemoving(null)
          if (name)
            void ask('env/remove', { name })
              .then(setState)
              .catch(failed(t('Could not remove it')))
        }}
      />
    </>
  )
}
