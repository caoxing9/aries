// Settings › Environment: picking from 1Password instead of typing a
// reference. The service runs `op` on the Mac and hands back accounts, item
// titles and field labels with their references, never a value
// (`vars.rs`). To import, items are ticked (found by title, vault or tag),
// their fields asked of op together, then ticked and named, and all added
// at once; or a 1Password Environment is opened, its secrets all ticked.
// To pick, one field is chosen for the form that opened it. An `op` too
// old for Environments, or none, is updated or installed from here.
// Importing through the app, it advises 1Password's own way for agents:
// their secrets in a vault of their own, read by a service account.

import { ArrowLeft, ChevronRight, KeyRound, Layers, ShieldCheck, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Badge, ErrorLine, Modal, SearchField, Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'
import { client, failed } from '@/store/app'
import {
  accountHint,
  accountLabel,
  environmentName,
  initiallyTicked,
  itemKey,
  itemMatches,
  nameProblem,
  type OpAccount,
  type OpField,
  type OpItem,
  type OpStatus,
  opMissing,
  suggestName,
} from './onePassword'
import { Seg } from './settingsKit'

export interface Picked {
  reference: string
  name: string
  /** The account it is in: the same vault and item may be in another. */
  account: string | null
}

interface Group {
  item: OpItem
  fields: OpField[]
  /** An Environment's secrets, not an item's fields: its name is kept with each. */
  environment?: boolean
}

interface OpEnvironment {
  id: string
  name: string
}

type Source = 'items' | 'environments'

/** Installs the newest 1Password CLI, or brings the one here up to it; what it is after. */
export async function updateOpCli(): Promise<OpStatus> {
  const p = await client.request('env/op/update', {}, 15 * 60_000)
  return p as unknown as OpStatus
}

export async function opCliStatus(): Promise<OpStatus> {
  return (await client.request('env/op/status', {}, 30_000)) as unknown as OpStatus
}

type Step = { at: 'accounts' } | { at: 'items' } | { at: 'fields'; groups: Group[] }

/** A field, told apart from one of the same id in another item. */
const fieldKey = (item: OpItem, field: OpField): string => `${itemKey(item)}/${field.id}`

/** How many items are shown at once; a search finds the rest. */
const SHOWN = 200

const WAITING = 'Waiting for 1Password… unlock it if it asks'

/** Where the advice to use a service account is remembered as put away. */
const ADVICE_PUT_AWAY = 'aries.1password.serviceAccountAdvice'

export function OnePasswordPicker({
  open,
  onOpenChange,
  mode,
  taken,
  onPicked,
  onUseServiceAccount,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** `import`: tick items, then fields, and add them; `pick`: choose one for a form. */
  mode: 'import' | 'pick'
  /** Names already set: an import over one replaces it. */
  taken: string[]
  onPicked?: (picked: Picked) => void
  /** The advice taken: the picker closes, and Settings opens the service account's form. */
  onUseServiceAccount?: () => void
}) {
  const [step, setStep] = useState<Step | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<{ message: string; retry: () => void }>()
  const [account, setAccount] = useState<OpAccount | null>(null)
  const [accounts, setAccounts] = useState<OpAccount[]>([])
  const [items, setItems] = useState<OpItem[]>([])
  const [query, setQuery] = useState('')
  /** Items ticked to import, by `itemKey`. */
  const [chosenItems, setChosenItems] = useState<Set<string>>(new Set())
  /** Fields ticked, and their names, by `fieldKey`. */
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [names, setNames] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  /** Where an import is from: items' fields, or an Environment's secrets. */
  const [source, setSource] = useState<Source>('items')
  const [status, setStatus] = useState<OpStatus | null>(null)
  const [environments, setEnvironments] = useState<OpEnvironment[] | null>(null)
  /** Read with a service account: no accounts, only the vaults it was given. */
  const [serviceAccount, setServiceAccount] = useState(false)
  const [advicePutAway, setAdvicePutAway] = useState(() => localStorage.getItem(ADVICE_PUT_AWAY) === '1')

  const run = async <T,>(label: string, work: () => Promise<T>, retry: () => void): Promise<T | undefined> => {
    setBusy(label)
    setError(undefined)
    try {
      return await work()
    } catch (e) {
      setError({ message: (e as Error).message, retry })
      return undefined
    } finally {
      setBusy(null)
    }
  }

  const loadItems = (from: OpAccount | null): void => {
    void run(
      t(WAITING),
      async () => {
        const p = await client.request('env/op/items', { account: from?.id ?? null }, 90_000)
        setItems((p.items as unknown as OpItem[]) ?? [])
        setQuery('')
        setChosenItems(new Set())
        setStep({ at: 'items' })
      },
      () => loadItems(from),
    )
  }

  const chooseAccount = (chosen: OpAccount): void => {
    void run(
      t(WAITING),
      async () => {
        await client.request('env/settings', { onePasswordAccount: chosen.id })
        setAccount(chosen)
        setEnvironments(null)
      },
      () => chooseAccount(chosen),
    ).then(() => loadItems(chosen))
  }

  // Opened: which account first (op signed in to several, none chosen
  // yet, asks), then the items.
  const start = (): void => {
    setStep(null)
    setSource('items')
    setEnvironments(null)
    void run(
      t('Asking 1Password…'),
      async () => {
        const p = await client.request('env/op/accounts', { details: true }, 60_000)
        const list = (p.accounts as unknown as OpAccount[]) ?? []
        setServiceAccount(p.serviceAccount === true)
        setAccounts(list)
        const selected = list.find((a) => a.id === p.selected) ?? (list.length === 1 ? list[0] : null)
        setAccount(selected)
        if (list.length > 1 && !selected) setStep({ at: 'accounts' })
        else loadItems(selected)
      },
      start,
    )
  }
  // Started each time it opens, by the latest `start`.
  const starting = useRef(start)
  starting.current = start
  useEffect(() => {
    if (open) starting.current()
  }, [open])

  /** The fields of `wanted`, asked of op together, each item's suggested ones ticked. */
  const openItems = (wanted: OpItem[]): void => {
    void run(
      t(WAITING),
      async () => {
        const p = await client.request(
          'env/op/fields',
          {
            items: wanted.map((i) => ({ itemId: i.id, vaultId: i.vault.id })),
            account: account?.id ?? null,
          },
          90_000,
        )
        const said = (p.items as unknown as { item: { id: string }; fields: OpField[] }[]) ?? []
        // The items as listed (their tags and all), with what op said of each.
        const groups = said.flatMap((g) => {
          const item = wanted.find((i) => i.id === g.item.id)
          return item ? [{ item, fields: g.fields ?? [] }] : []
        })
        const on = new Set<string>()
        const named: Record<string, string> = {}
        for (const { item, fields } of groups) {
          const first = initiallyTicked(fields)
          for (const f of fields) {
            if (first.has(f.id)) on.add(fieldKey(item, f))
            named[fieldKey(item, f)] = suggestName(item.title, f)
          }
        }
        setTicked(on)
        setNames(named)
        setStep({ at: 'fields', groups })
      },
      () => openItems(wanted),
    )
  }

  /** The Environments of the account, once the CLI here knows them. */
  const environmentsOf = async (from: OpAccount | null): Promise<void> => {
    const now = await opCliStatus()
    setStatus(now)
    if (!now.environments) return
    const p = await client.request('env/op/environments', { account: from?.id ?? null }, 90_000)
    setEnvironments((p.environments as unknown as OpEnvironment[]) ?? [])
  }

  const loadEnvironments = (): void => {
    void run(t(WAITING), () => environmentsOf(account), loadEnvironments)
  }

  const chooseSource = (next: Source): void => {
    setSource(next)
    if (next === 'environments' && environments === null) loadEnvironments()
  }

  /** The CLI installed or brought up to date, then where the picker was. */
  const updateCli = (then: () => void): void => {
    void run(
      t('Updating the 1Password CLI… this may take a minute'),
      async () => {
        const now = await updateOpCli()
        setStatus(now)
        return now
      },
      () => updateCli(then),
    ).then((now) => {
      if (now) then()
    })
  }

  const openEnvironment = (environment: OpEnvironment): void => {
    void run(
      t(WAITING),
      async () => {
        const p = await client.request(
          'env/op/environment',
          { environmentId: environment.id, account: account?.id ?? null },
          90_000,
        )
        const secrets = (p.secrets as unknown as { name: string; concealed: boolean; reference: string }[]) ?? []
        const item: OpItem = {
          id: environment.id,
          title: environment.name,
          vault: { id: 'environment', name: t('1Password Environment') },
        }
        const fields: OpField[] = secrets.map((secret) => ({
          id: secret.name,
          label: secret.name,
          type: secret.concealed ? 'CONCEALED' : 'STRING',
          reference: secret.reference,
        }))
        setTicked(new Set(fields.map((f) => fieldKey(item, f))))
        setNames(Object.fromEntries(fields.map((f) => [fieldKey(item, f), environmentName(f.label)])))
        setStep({ at: 'fields', groups: [{ item, fields, environment: true }] })
      },
      () => openEnvironment(environment),
    )
  }

  const shown = useMemo(() => items.filter((i) => itemMatches(i, query)), [items, query])
  const listed = shown.slice(0, SHOWN)
  const allListedChosen = listed.length > 0 && listed.every((i) => chosenItems.has(itemKey(i)))
  const toggleItem = (item: OpItem, on: boolean): void =>
    setChosenItems((s) => {
      const next = new Set(s)
      if (on) next.add(itemKey(item))
      else next.delete(itemKey(item))
      return next
    })
  const toggleListed = (on: boolean): void =>
    setChosenItems((s) => {
      const next = new Set(s)
      for (const i of listed) {
        if (on) next.add(itemKey(i))
        else next.delete(itemKey(i))
      }
      return next
    })
  const itemsChosen = items.filter((i) => chosenItems.has(itemKey(i)))

  const groups = step?.at === 'fields' ? step.groups : []
  const chosen = groups.flatMap(({ item, fields, environment }) =>
    fields
      .filter((f) => ticked.has(fieldKey(item, f)))
      .map((f) => ({ key: fieldKey(item, f), field: f, environment: environment ? item.title : undefined })),
  )
  const nameOf = (key: string): string => (names[key] ?? '').trim()
  const problems = new Map<string, string>()
  for (const { key } of chosen) {
    const name = nameOf(key)
    const problem =
      nameProblem(name) ?? (chosen.some((o) => o.key !== key && nameOf(o.key) === name) ? t('Named twice') : undefined)
    if (problem) problems.set(key, problem)
  }

  const importChosen = (): void => {
    if (!chosen.length || problems.size) return
    setSaving(true)
    client
      .request('env/import', {
        vars: chosen.map(({ key, field, environment }) => ({
          name: nameOf(key),
          value: field.reference,
          secret: true,
          account: account?.id ?? null,
          environment: environment ?? null,
        })),
      })
      .then(() => onOpenChange(false))
      .catch(failed(t('Could not add the secrets')))
      .finally(() => setSaving(false))
  }

  const accountLine = account ? (
    <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
      <span className="min-w-0 flex-1 truncate">
        {tf('Account: {}', accountLabel(account))} · {accountHint(account)}
      </span>
      {accounts.length > 1 && (
        <Button size="xs" variant="ghost" onClick={() => setStep({ at: 'accounts' })}>
          {t('Change')}
        </Button>
      )}
    </div>
  ) : null

  const itemLine = (i: OpItem) => (
    <>
      <span className="min-w-0 flex-1 truncate text-[13px]">{i.title}</span>
      {(i.tags ?? []).slice(0, 2).map((tag) => (
        <Badge key={tag}>{tag}</Badge>
      ))}
      <span className="shrink-0 text-[11.5px] text-muted-foreground">{i.vault.name}</span>
    </>
  )

  // Read through the app: 1Password's way for agents advised, until put away.
  const advice =
    mode === 'import' && !serviceAccount && !advicePutAway && onUseServiceAccount ? (
      <div className="flex items-start gap-2.5 rounded-lg border bg-muted/40 px-3 py-2.5">
        <ShieldCheck className="mt-0.5 size-4 shrink-0 text-success" />
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className="text-[12.5px] font-medium">
            {t('Recommended: a vault for agents, read by a service account')}
          </span>
          <span className="text-[12px] leading-relaxed text-muted-foreground">
            {t(
              'Move the secrets agents use into a vault of their own and connect a service account to it. Agents then read without unlock prompts, from your phone and automations too, and see nothing else; revoking it takes one click in 1Password.',
            )}
          </span>
          <span>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => {
                onOpenChange(false)
                onUseServiceAccount()
              }}
            >
              {t('Set up a service account')}
            </Button>
          </span>
        </div>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={t('Not now')}
          onClick={() => {
            localStorage.setItem(ADVICE_PUT_AWAY, '1')
            setAdvicePutAway(true)
          }}
        >
          <X />
        </Button>
      </div>
    ) : null

  const sourceSeg =
    mode === 'import' ? (
      <Seg<Source>
        value={source}
        label={t('Add from')}
        onChange={chooseSource}
        options={[
          { id: 'items', label: t('Items') },
          { id: 'environments', label: t('Environments') },
        ]}
      />
    ) : null

  let environmentsView
  if (status && !status.environments) {
    environmentsView = (
      <div className="flex flex-col items-start gap-3 rounded-lg border px-4 py-4">
        <p className="text-[12.5px] leading-relaxed">
          {status.version
            ? tf('1Password Environments need a newer 1Password CLI; this Mac has {}.', status.version)
            : t('1Password Environments need the 1Password CLI.')}{' '}
          <span className="text-muted-foreground">
            {status.via === 'brew'
              ? t('It is updated with Homebrew.')
              : t('Aries fetches it from 1Password, checked to be signed by them.')}
          </span>
        </p>
        <Button size="sm" onClick={() => updateCli(loadEnvironments)}>
          {status.installed ? t('Update the 1Password CLI') : t('Install the 1Password CLI')}
        </Button>
      </div>
    )
  } else if (environments && environments.length === 0) {
    environmentsView = (
      <div className="py-6 text-center text-[12.5px] text-muted-foreground">
        {t('No Environments in this account. Make one in 1Password › Developer › Environments.')}
      </div>
    )
  } else if (environments) {
    environmentsView = (
      <div className="flex flex-col">
        {environments.map((e) => (
          <button
            key={e.id}
            type="button"
            onClick={() => openEnvironment(e)}
            className="flex items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent"
          >
            <Layers className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate text-[13px]">{e.name}</span>
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
          </button>
        ))}
      </div>
    )
  }

  let body
  if (busy) {
    body = (
      <div className="flex items-center gap-2 py-8 text-[13px] text-muted-foreground">
        <Spinner className="size-4" />
        {busy}
      </div>
    )
  } else if (error && opMissing(error.message)) {
    body = (
      <div className="flex flex-col items-start gap-3 pb-3">
        <p className="text-[12.5px] leading-relaxed text-muted-foreground">
          {t(
            'Aries reads 1Password through its CLI (op), which is not on this Mac yet. Aries can install it from 1Password, then turn on “Integrate with 1Password CLI” in 1Password › Settings › Developer.',
          )}
        </p>
        <Button size="sm" onClick={() => updateCli(start)}>
          {t('Install 1Password CLI')}
        </Button>
      </div>
    )
  } else if (error) {
    body = (
      <div className="flex flex-col gap-3 pb-3">
        <ErrorLine message={error.message} onRetry={error.retry} />
        <p className="text-[12px] leading-relaxed text-muted-foreground">
          {serviceAccount
            ? t(
                'Aries reads 1Password with the service account set in Settings › Environment: it reads only the vaults it was given there.',
              )
            : t(
                'Aries reads 1Password through its CLI (op) and the 1Password app: turn on “Integrate with 1Password CLI” in 1Password › Settings › Developer, and unlock 1Password if it asks.',
              )}
        </p>
      </div>
    )
  } else if (step?.at === 'accounts') {
    body = (
      <div className="flex flex-col gap-1 pb-3">
        <p className="pb-1 text-[12.5px] text-muted-foreground">{t('Which 1Password account are the secrets in?')}</p>
        {accounts.map((a) => (
          <button
            key={a.id}
            type="button"
            onClick={() => chooseAccount(a)}
            className="flex items-center gap-3 rounded-lg border px-3 py-2.5 text-left hover:bg-accent"
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[13px]">{accountLabel(a)}</span>
              <span className="truncate text-[11.5px] text-muted-foreground">{accountHint(a)}</span>
            </span>
            <ChevronRight className="size-4 text-muted-foreground" />
          </button>
        ))}
      </div>
    )
  } else if (step?.at === 'items' && source === 'environments') {
    body = (
      <div className="flex flex-col gap-2 pb-3">
        {accountLine}
        {sourceSeg}
        {environmentsView}
      </div>
    )
  } else if (step?.at === 'items') {
    body = (
      <div className="flex flex-col gap-2 pb-3">
        {advice}
        {accountLine}
        {sourceSeg}
        <SearchField value={query} onChange={setQuery} placeholder={t('Search by name, vault or tag')} autoFocus />
        {mode === 'import' && listed.length > 1 && (
          <label className="flex items-center gap-3 px-2 py-1 text-[12px] text-muted-foreground">
            <Checkbox checked={allListedChosen} onCheckedChange={(v) => toggleListed(v === true)} />
            <span className="flex-1">
              {query.trim() ? tf('Tick all {} found', listed.length) : tf('Tick all {}', listed.length)}
            </span>
            {chosenItems.size > 0 && <span>{tf('{} ticked', chosenItems.size)}</span>}
          </label>
        )}
        <div className="flex flex-col">
          {listed.length === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-muted-foreground">{t('No items match')}</div>
          ) : (
            listed.map((i) =>
              mode === 'import' ? (
                <label
                  key={itemKey(i)}
                  className="flex cursor-default items-center gap-3 rounded-md px-2 py-2 hover:bg-accent"
                >
                  <Checkbox
                    checked={chosenItems.has(itemKey(i))}
                    onCheckedChange={(v) => toggleItem(i, v === true)}
                    aria-label={i.title}
                  />
                  {itemLine(i)}
                </label>
              ) : (
                <button
                  key={itemKey(i)}
                  type="button"
                  onClick={() => openItems([i])}
                  className="flex items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent"
                >
                  <KeyRound className="size-4 shrink-0 text-muted-foreground" />
                  {itemLine(i)}
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                </button>
              ),
            )
          )}
          {shown.length > SHOWN && (
            <div className="py-2 text-center text-[11.5px] text-muted-foreground">
              {tf('{} more: search to find them', shown.length - SHOWN)}
            </div>
          )}
        </div>
      </div>
    )
  } else if (step?.at === 'fields') {
    const several = groups.length > 1
    body = (
      <div className="flex flex-col gap-2 pb-3">
        <div className="flex items-center gap-2">
          <Button size="xs" variant="ghost" onClick={() => setStep({ at: 'items' })} aria-label={t('Back')}>
            <ArrowLeft />
          </Button>
          {several ? (
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{tf('{} items', groups.length)}</span>
          ) : groups[0] ? (
            <>
              <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{groups[0].item.title}</span>
              <span className="text-[11.5px] text-muted-foreground">{groups[0].item.vault.name}</span>
            </>
          ) : null}
        </div>
        {groups.every((g) => g.fields.length === 0) && (
          <div className="py-6 text-center text-[12.5px] text-muted-foreground">
            {several ? t('These items have no fields to use') : t('This item has no fields to use')}
          </div>
        )}
        {groups.map(({ item, fields }) => (
          <div key={itemKey(item)} className="flex flex-col">
            {several && fields.length > 0 && (
              <div className="flex items-center gap-2 px-2 pt-2 pb-1 text-[12px] font-medium text-muted-foreground">
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
                <span className="font-normal">{item.vault.name}</span>
              </div>
            )}
            {fields.map((f) => {
              const key = fieldKey(item, f)
              const name = names[key] ?? ''
              const on = ticked.has(key)
              const where = [f.section, f.label].filter(Boolean).join(' › ')
              if (mode === 'pick')
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => {
                      onPicked?.({ reference: f.reference, name, account: account?.id ?? null })
                      onOpenChange(false)
                    }}
                    className="flex items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent"
                  >
                    <span className="min-w-0 flex-1 truncate text-[13px]">{where}</span>
                    {f.type === 'CONCEALED' && <Badge>{t('Secret')}</Badge>}
                    <ChevronRight className="size-3.5 text-muted-foreground" />
                  </button>
                )
              return (
                <div key={key} className="flex items-center gap-3 rounded-md px-2 py-1.5">
                  <Checkbox
                    checked={on}
                    aria-label={several ? `${item.title} › ${where}` : where}
                    onCheckedChange={(v) =>
                      setTicked((s) => {
                        const next = new Set(s)
                        if (v === true) next.add(key)
                        else next.delete(key)
                        return next
                      })
                    }
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[13px]">{where}</span>
                    {on && problems.get(key) ? (
                      <span className="text-[11.5px] text-destructive">{problems.get(key)}</span>
                    ) : on && taken.includes(name.trim()) ? (
                      <span className="text-[11.5px] text-warning">{t('Replaces the one of that name')}</span>
                    ) : null}
                  </span>
                  <Input
                    value={name}
                    disabled={!on}
                    onChange={(e) => setNames((n) => ({ ...n, [key]: e.target.value.toUpperCase() }))}
                    className="h-7 w-[220px] font-mono text-[12px]"
                    aria-label={tf('Name for {}', where)}
                    spellCheck={false}
                  />
                </div>
              )
            })}
          </div>
        ))}
      </div>
    )
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      width={560}
      title={mode === 'import' ? t('Add from 1Password') : t('Pick from 1Password')}
      about={t('Only names and references come to this window; values stay in 1Password until an agent starts.')}
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('Cancel')}
          </Button>
          {mode === 'import' && step?.at === 'items' && source === 'items' && !busy && !error && (
            <Button onClick={() => openItems(itemsChosen)} disabled={!itemsChosen.length}>
              {itemsChosen.length > 1 ? tf('Next: {} items', itemsChosen.length) : t('Next')}
            </Button>
          )}
          {mode === 'import' && step?.at === 'fields' && !busy && !error && (
            <Button onClick={importChosen} disabled={saving || !chosen.length || problems.size > 0}>
              {saving && <Spinner className="size-3.5" />}
              {chosen.length === 1 ? t('Add 1 secret') : tf('Add {} secrets', chosen.length)}
            </Button>
          )}
        </>
      }
    >
      {body}
    </Modal>
  )
}
