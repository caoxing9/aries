// Settings › Environment: picking from 1Password instead of typing a
// reference. The service runs `op` on the Mac and hands back accounts, item
// titles and field labels with their references, never a value
// (`vars.rs`). To import, fields are ticked and named; to pick, one field
// is chosen for the form that opened it.

import { ArrowLeft, ChevronRight, KeyRound } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Badge, ErrorLine, Modal, SearchField, Spinner } from '@/components/blocks'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'
import { client, failed } from '@/store/app'
import {
  accountHint,
  accountLabel,
  initiallyTicked,
  nameProblem,
  type OpAccount,
  type OpField,
  opMissing,
  suggestName,
} from './onePassword'

interface OpItem {
  id: string
  title: string
  category?: string
  vault: { id: string; name: string }
}

export interface Picked {
  reference: string
  name: string
  /** The account it is in: the same vault and item may be in another. */
  account: string | null
}

type Step =
  | { at: 'accounts'; accounts: OpAccount[] }
  | { at: 'items'; items: OpItem[] }
  | { at: 'fields'; item: OpItem; fields: OpField[] }

const WAITING = 'Waiting for 1Password… unlock it if it asks'

export function OnePasswordPicker({
  open,
  onOpenChange,
  mode,
  taken,
  onPicked,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** `import`: tick several fields and add them; `pick`: choose one for a form. */
  mode: 'import' | 'pick'
  /** Names already set: an import over one replaces it. */
  taken: string[]
  onPicked?: (picked: Picked) => void
}) {
  const [step, setStep] = useState<Step | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string>()
  const [account, setAccount] = useState<OpAccount | null>(null)
  const [accounts, setAccounts] = useState<OpAccount[]>([])
  const [query, setQuery] = useState('')
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [names, setNames] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)

  const run = async <T,>(label: string, work: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label)
    setError(undefined)
    try {
      return await work()
    } catch (e) {
      setError((e as Error).message)
      return undefined
    } finally {
      setBusy(null)
    }
  }

  const loadItems = (from: OpAccount | null = account): void => {
    void run(t(WAITING), async () => {
      const p = await client.request('env/op/items', { account: from?.id ?? null }, 90_000)
      setQuery('')
      setStep({ at: 'items', items: (p.items as unknown as OpItem[]) ?? [] })
    })
  }

  const chooseAccount = (chosen: OpAccount): void => {
    void run(t(WAITING), async () => {
      await client.request('env/settings', { onePasswordAccount: chosen.id })
      setAccount(chosen)
      const p = await client.request('env/op/items', { account: chosen.id }, 90_000)
      setQuery('')
      setStep({ at: 'items', items: (p.items as unknown as OpItem[]) ?? [] })
    })
  }

  // Opened: which account first (op signed in to several, none chosen
  // yet, asks), then the items.
  const begin = (): void => {
    setStep(null)
    void run(t('Asking 1Password…'), async () => {
      const p = await client.request('env/op/accounts', { details: true }, 60_000)
      const list = (p.accounts as unknown as OpAccount[]) ?? []
      setAccounts(list)
      const selected = list.find((a) => a.id === p.selected) ?? (list.length === 1 ? list[0] : null)
      setAccount(selected)
      if (list.length > 1 && !selected) setStep({ at: 'accounts', accounts: list })
      else loadItems(selected)
    })
  }
  useEffect(() => {
    if (open) begin()
  }, [open])

  // op not there: the service fetches it from 1Password, signed, then
  // it is asked again.
  const installOp = (): void => {
    void run(t('Installing the 1Password CLI…'), async () => {
      await client.request('env/op/install', {}, 300_000)
      return true
    }).then((installed) => installed && begin())
  }

  const openItem = (item: OpItem): void => {
    void run(t(WAITING), async () => {
      const p = await client.request(
        'env/op/fields',
        { itemId: item.id, vaultId: item.vault.id, account: account?.id ?? null },
        90_000,
      )
      const fields = (p.fields as unknown as OpField[]) ?? []
      setTicked(initiallyTicked(fields))
      setNames(Object.fromEntries(fields.map((f) => [f.id, suggestName(item.title, f)])))
      setStep({ at: 'fields', item, fields })
    })
  }

  const shown = useMemo(() => {
    if (step?.at !== 'items') return []
    const needle = query.trim().toLowerCase()
    if (!needle) return step.items
    return step.items.filter(
      (i) => i.title.toLowerCase().includes(needle) || i.vault.name.toLowerCase().includes(needle),
    )
  }, [step, query])

  const chosen = step?.at === 'fields' ? step.fields.filter((f) => ticked.has(f.id)) : []
  const problems = new Map<string, string>()
  for (const f of chosen) {
    const name = (names[f.id] ?? '').trim()
    const problem =
      nameProblem(name) ??
      (chosen.some((o) => o !== f && (names[o.id] ?? '').trim() === name) ? t('Named twice') : undefined)
    if (problem) problems.set(f.id, problem)
  }

  const importChosen = (): void => {
    if (!chosen.length || problems.size) return
    setSaving(true)
    client
      .request('env/import', {
        vars: chosen.map((f) => ({
          name: (names[f.id] ?? '').trim(),
          value: f.reference,
          secret: true,
          account: account?.id ?? null,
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
        <Button size="xs" variant="ghost" onClick={() => setStep({ at: 'accounts', accounts })}>
          {t('Change')}
        </Button>
      )}
    </div>
  ) : null

  let body
  if (busy) {
    body = (
      <div className="flex items-center gap-2 py-8 text-[13px] text-muted-foreground">
        <Spinner className="size-4" />
        {busy}
      </div>
    )
  } else if (error && opMissing(error)) {
    body = (
      <div className="flex flex-col items-start gap-3 pb-3">
        <p className="text-[12.5px] leading-relaxed text-muted-foreground">
          {t(
            'Aries reads 1Password through its CLI (op), which is not on this Mac yet. Aries can install it from 1Password, then turn on “Integrate with 1Password CLI” in 1Password › Settings › Developer.',
          )}
        </p>
        <Button size="sm" onClick={installOp}>
          {t('Install 1Password CLI')}
        </Button>
      </div>
    )
  } else if (error) {
    body = (
      <div className="flex flex-col gap-3 pb-3">
        <ErrorLine
          message={error}
          onRetry={step?.at === 'fields' ? () => openItem(step.item) : step ? () => loadItems() : begin}
        />
        <p className="text-[12px] leading-relaxed text-muted-foreground">
          {t(
            'Aries reads 1Password through its CLI (op) and the 1Password app: turn on “Integrate with 1Password CLI” in 1Password › Settings › Developer, and unlock 1Password if it asks.',
          )}
        </p>
      </div>
    )
  } else if (step?.at === 'accounts') {
    body = (
      <div className="flex flex-col gap-1 pb-3">
        <p className="pb-1 text-[12.5px] text-muted-foreground">{t('Which 1Password account are the secrets in?')}</p>
        {step.accounts.map((a) => (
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
  } else if (step?.at === 'items') {
    body = (
      <div className="flex flex-col gap-2 pb-3">
        {accountLine}
        <SearchField value={query} onChange={setQuery} placeholder={t('Search 1Password')} autoFocus />
        <div className="flex flex-col">
          {shown.length === 0 ? (
            <div className="py-6 text-center text-[12.5px] text-muted-foreground">{t('No items match')}</div>
          ) : (
            shown.slice(0, 200).map((i) => (
              <button
                key={`${i.vault.id}/${i.id}`}
                type="button"
                onClick={() => openItem(i)}
                className="flex items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent"
              >
                <KeyRound className="size-4 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-[13px]">{i.title}</span>
                <span className="shrink-0 text-[11.5px] text-muted-foreground">{i.vault.name}</span>
                <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
              </button>
            ))
          )}
        </div>
      </div>
    )
  } else if (step?.at === 'fields') {
    body = (
      <div className="flex flex-col gap-2 pb-3">
        <div className="flex items-center gap-2">
          <Button size="xs" variant="ghost" onClick={() => loadItems()} aria-label={t('Back')}>
            <ArrowLeft />
          </Button>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{step.item.title}</span>
          <span className="text-[11.5px] text-muted-foreground">{step.item.vault.name}</span>
        </div>
        {step.fields.length === 0 && (
          <div className="py-6 text-center text-[12.5px] text-muted-foreground">
            {t('This item has no fields to use')}
          </div>
        )}
        {step.fields.map((f) => {
          const name = names[f.id] ?? ''
          const on = ticked.has(f.id)
          const where = [f.section, f.label].filter(Boolean).join(' › ')
          if (mode === 'pick')
            return (
              <button
                key={f.id}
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
            <div key={f.id} className="flex items-center gap-3 rounded-md px-2 py-1.5">
              <Checkbox
                checked={on}
                aria-label={where}
                onCheckedChange={(v) =>
                  setTicked((s) => {
                    const next = new Set(s)
                    if (v === true) next.add(f.id)
                    else next.delete(f.id)
                    return next
                  })
                }
              />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[13px]">{where}</span>
                {on && problems.get(f.id) ? (
                  <span className="text-[11.5px] text-destructive">{problems.get(f.id)}</span>
                ) : on && taken.includes(name.trim()) ? (
                  <span className="text-[11.5px] text-warning">{t('Replaces the one of that name')}</span>
                ) : null}
              </span>
              <Input
                value={name}
                disabled={!on}
                onChange={(e) => setNames((n) => ({ ...n, [f.id]: e.target.value.toUpperCase() }))}
                className="h-7 w-[220px] font-mono text-[12px]"
                aria-label={tf('Name for {}', where)}
                spellCheck={false}
              />
            </div>
          )
        })}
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
          {mode === 'import' && step?.at === 'fields' && (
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
