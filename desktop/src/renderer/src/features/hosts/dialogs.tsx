// The dialogs of phones and hosts: a phone asking to pair (shown wherever
// the app is), adding a computer (nearby ones found on the LAN, or an
// address or pairing link), and confirming what cannot be undone.

import { Check, Loader2, Monitor, RotateCw, Smartphone } from 'lucide-react'
import { Dialog as D } from 'radix-ui'
import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { NearbyComputer } from '../../../../shared/hosts'
import { answerPairing, NO_SPACES, useHosts } from './store'

export function Sheet({
  open,
  onOpenChange,
  title,
  description,
  width = 440,
  children,
  dismissable = true,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: ReactNode
  width?: number
  children: ReactNode
  dismissable?: boolean
}) {
  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="fixed inset-0 z-50 bg-black/25 backdrop-blur-[1px] data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <D.Content
          onEscapeKeyDown={(e) => !dismissable && e.preventDefault()}
          onPointerDownOutside={(e) => !dismissable && e.preventDefault()}
          style={{ width }}
          className="fixed top-[22%] left-1/2 z-50 max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-2xl border bg-popover p-6 shadow-2xl outline-none"
        >
          <D.Title className="text-[16px] font-semibold tracking-[-0.01em]">{title}</D.Title>
          {description ? (
            <D.Description className="mt-1.5 text-[13px] leading-[19px] text-muted-foreground">{description}</D.Description>
          ) : (
            <D.Description className="sr-only">{title}</D.Description>
          )}
          <div className="mt-5">{children}</div>
        </D.Content>
      </D.Portal>
    </D.Root>
  )
}

/** The six digits of a pairing session, large, to compare. */
export function PairingCode({ code }: { code: string }) {
  return (
    <div className="mx-auto w-fit rounded-xl bg-secondary px-6 py-3 font-mono text-[30px] font-medium tracking-[0.08em] tabular-nums select-text">
      {code}
    </div>
  )
}

/** A choice of a few, side by side. */
export function Segmented<T extends string | null>({
  value,
  options,
  onChange,
}: {
  value: T
  options: { value: T; label: string }[]
  onChange: (value: T) => void
}) {
  return (
    <div className="inline-flex rounded-lg bg-secondary p-0.5">
      {options.map((o) => (
        <button
          key={String(o.value)}
          type="button"
          onClick={() => onChange(o.value)}
          className={cn(
            'h-7 rounded-md px-3 text-[12.5px] text-muted-foreground transition-colors',
            o.value === value && 'bg-background text-foreground shadow-xs',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** This Mac: a phone nearby asks to pair, into one of its spaces. */
export function PairingRequestDialog() {
  const request = useHosts((s) => s.request)
  const spaces = useHosts((s) => s.state?.spaces ?? NO_SPACES)
  const [space, setSpace] = useState<string | null>(null)
  useEffect(() => setSpace(null), [request?.id])
  const device = request?.device === 'Unknown device' ? 'A device' : `“${request?.device}”`
  return (
    <Sheet
      open={!!request}
      onOpenChange={(open) => !open && void answerPairing(false, null)}
      title="Pairing request"
      description={`${device} on this network asks to connect to this Mac. Allowed, it can use your agents here, from anywhere.`}
      width={420}
    >
      {request && (
        <div className="flex flex-col gap-4">
          <PairingCode code={request.code} />
          <p className="text-center text-[12.5px] text-muted-foreground">Allow only if the device shows the same code</p>
          {spaces.length > 1 && (
            <div className="flex flex-col items-center gap-2">
              <span className="text-[12.5px] text-muted-foreground">Joins the space</span>
              <Segmented value={space} options={spaces.map((s) => ({ value: s.id, label: s.name }))} onChange={setSpace} />
            </div>
          )}
          <div className="mt-1 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => void answerPairing(false, null)}>
              Deny
            </Button>
            <Button variant="ghost" onClick={() => void answerPairing(true, space)}>
              <Check />
              Allow
            </Button>
          </div>
        </div>
      )}
    </Sheet>
  )
}

const field =
  'h-9 w-full rounded-lg border bg-background px-3 text-[13px] outline-none placeholder:text-muted-foreground/70 focus:ring-2 focus:ring-ring/30'

/** Another computer: one nearby (paired already, or asked to pair), or an address or pairing link. */
export function AddHostDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [password, setPassword] = useState('')
  const [nearby, setNearby] = useState<NearbyComputer[] | null>(null)
  const [searching, setSearching] = useState(false)
  const pairing = useHosts((s) => s.pairing)

  const search = () => {
    setSearching(true)
    void window.sophon.hosts
      .nearby()
      .then(setNearby)
      .finally(() => setSearching(false))
  }
  useEffect(() => {
    if (open) {
      setName('')
      setUrl('')
      setPassword('')
      search()
    }
  }, [open])

  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!url.trim()) return
    void window.sophon.hosts.add(name, url, password)
    onOpenChange(false)
  }

  if (pairing) {
    return (
      <Sheet
        open={open}
        onOpenChange={(o) => {
          if (!o) {
            void window.sophon.hosts.cancelPairNearby()
            useHosts.setState({ pairing: null })
          }
          onOpenChange(o)
        }}
        title="Pair with a computer"
        width={420}
      >
        <div className="flex flex-col gap-4">
          {pairing.error ? (
            <p className="text-[13px] text-destructive">{pairing.error}</p>
          ) : pairing.code ? (
            <>
              <p className="text-[13px] leading-[19px] text-muted-foreground">
                Allow it on “{pairing.name}”. The code there must be the same as this one.
              </p>
              <PairingCode code={pairing.code} />
            </>
          ) : (
            <p className="flex items-center gap-2 text-[13px] text-muted-foreground">
              <Loader2 className="size-4 animate-spin" /> Connecting to “{pairing.name}”…
            </p>
          )}
          <div className="flex justify-end">
            <Button
              variant="secondary"
              onClick={() => {
                void window.sophon.hosts.cancelPairNearby()
                useHosts.setState({ pairing: null })
                if (pairing.error) return
                onOpenChange(false)
              }}
            >
              {pairing.error ? 'Back' : 'Cancel'}
            </Button>
          </div>
        </div>
      </Sheet>
    )
  }

  return (
    <Sheet
      open={open}
      onOpenChange={onOpenChange}
      title="Connect to a computer"
      description="Use another computer's agents from here: one on this network, or any you have a pairing link or an address for."
      width={500}
    >
      <div className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-muted-foreground">On this network</span>
            <Button variant="ghost" size="icon-xs" title="Search again" onClick={search} disabled={searching} className="text-muted-foreground">
              <RotateCw className={cn('size-3.5', searching && 'animate-spin')} />
            </Button>
          </div>
          <div className="overflow-hidden rounded-xl border bg-card">
            {(nearby ?? []).length === 0 ? (
              <div className="px-4 py-3 text-[12.5px] text-muted-foreground">
                {searching || nearby === null ? 'Searching…' : 'No computer running Sophon found on this network'}
              </div>
            ) : (
              nearby!.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  onClick={() => {
                    void window.sophon.hosts.pairNearby(c)
                    if (c.hostId) onOpenChange(false)
                  }}
                  className="flex h-12 w-full items-center gap-3 border-b px-4 text-left last:border-b-0 hover:bg-accent/60"
                >
                  <Monitor className="size-4 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-[13px]">{c.name}</span>
                  <span className={cn('text-[12.5px]', c.hostId ? 'text-muted-foreground' : 'text-primary')}>
                    {c.hostId ? 'Paired' : 'Pair'}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>

        <form onSubmit={submit} className="flex flex-col gap-2.5">
          <span className="text-[12px] font-medium text-muted-foreground">Or by address</span>
          <input className={field} value={name} onChange={(e) => setName(e.target.value)} placeholder="Name, e.g. Studio Mac" />
          <input
            className={cn(field, 'font-mono text-[12.5px]')}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="Address (192.168.1.20:6767) or a pairing link"
            autoFocus
          />
          <input
            className={field}
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Service password (for an address)"
          />
          <p className="text-[11.5px] leading-[16px] text-muted-foreground">
            A pairing link comes from Devices & hosts on the other Mac, and reaches it anywhere through the encrypted relay. An address needs that
            service to listen beyond localhost (daemon.listen, e.g. 0.0.0.0:6767) with a password.
          </p>
          <div className="mt-2 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button variant="ghost" type="submit" disabled={!url.trim()}>
              Connect
            </Button>
          </div>
        </form>
      </div>
    </Sheet>
  )
}

/** Asks before something that cannot be undone. */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirm,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  confirm: string
  onConfirm: () => void
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title={title} description={description} width={420}>
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => onOpenChange(false)}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          onClick={() => {
            onConfirm()
            onOpenChange(false)
          }}
        >
          {confirm}
        </Button>
      </div>
    </Sheet>
  )
}

export const PhoneIcon = Smartphone
