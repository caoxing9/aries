// The dialogs of phones and hosts:
// a phone nearby asking to pair (shown wherever the app is), adding a host
// (computers on this network, or a pairing link or an address), and
// pairing with one nearby as it goes.

import { Check, Copy, Monitor, RotateCw, Server } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { t, tf } from '@/i18n'
import { cn } from '@/lib/utils'
import { Segmented as SharedSegmented } from '@/components/blocks'
import { notify } from '@/store/app'
import type { NearbyComputer, PairUse } from '../../../../shared/hosts'
import { answerPairing, NO_SPACES, useHosts } from './store'

/** A dialog: its title, then what it holds. */
function Sheet({
  open,
  onOpenChange,
  title,
  width = 420,
  children,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  width?: number
  children: ReactNode
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className="flex flex-col gap-4 sm:max-w-none"
        style={{ width: `min(${width}px, 92vw)` }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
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

/** This Mac: a phone nearby asks to pair, into one of its spaces. */
export function PairingRequestDialog() {
  const request = useHosts((s) => s.request)
  const spaces = useHosts((s) => s.state?.spaces ?? NO_SPACES)
  const [space, setSpace] = useState<string | null>(null)
  useEffect(() => setSpace(null), [request?.id])
  return (
    <Sheet
      open={!!request}
      onOpenChange={(open) => !open && void answerPairing(false, null)}
      title={t('Pairing request')}
    >
      {request && (
        <>
          <p className="text-[14px] leading-5 text-muted-foreground">
            {request.use === 'agents'
              ? tf(
                  '“{}” on this network asks to use Claude Code on this Mac for its own folders, with the sign-in and the usage here. It cannot see the files, projects or conversations on this Mac, and its own conversations are not listed here',
                  request.device,
                )
              : tf(
                  '“{}” on this network asks to connect to this Mac. Allowed, it can use your agents here, from anywhere',
                  request.device,
                )}
          </p>
          <PairingCode code={request.code} />
          <p className="self-center text-[12px] text-muted-foreground">
            {t('Allow only if the device shows the same code')}
          </p>
          {spaces.length > 1 && (
            <div className="flex flex-col items-center gap-2">
              <span className="text-[12px] text-muted-foreground">{t('Joins the space')}</span>
              <SharedSegmented
                value={space}
                options={spaces.map((s) => ({ id: s.id, label: s.id === null && !s.named ? t('My space') : s.name }))}
                onChange={setSpace}
              />
            </div>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" onClick={() => void answerPairing(false, null)}>
              {t('Deny')}
            </Button>
            <Button onClick={() => void answerPairing(true, space)}>
              <Check />
              {t('Allow')}
            </Button>
          </div>
        </>
      )}
    </Sheet>
  )
}

/** The computers running Aries on this network: paired ones connected to, others asked to pair. */
function NearbyList({ use, onConnected }: { use: PairUse; onConnected: () => void }) {
  const [nearby, setNearby] = useState<NearbyComputer[] | null>(null)
  const [searching, setSearching] = useState(false)
  const search = () => {
    setSearching(true)
    void window.aries.hosts
      .nearby()
      .then(setNearby)
      .finally(() => setSearching(false))
  }
  useEffect(search, [])
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="flex-1 text-[12px] font-medium text-muted-foreground">{t('On this network')}</span>
        {searching ? (
          <span className="text-[12px] text-muted-foreground/70">{t('Searching…')}</span>
        ) : (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('Search again')}
            title={t('Search again')}
            onClick={search}
          >
            <RotateCw />
          </Button>
        )}
      </div>
      <div className="overflow-hidden rounded-xl border bg-card shadow-sm">
        {(nearby ?? []).length === 0 ? (
          <div className="px-4 py-3 text-[12px] text-muted-foreground">
            {nearby !== null && !searching ? t('No computer running Aries found on this network') : t('Searching…')}
          </div>
        ) : (
          nearby!.map((c) => {
            const paired = !!(use === 'agents' ? c.lenderId : c.hostId)
            return (
              <button
                key={c.key}
                type="button"
                onClick={() => {
                  void window.aries.hosts.pairNearby(c, use)
                  if (paired) onConnected()
                }}
                className="flex h-[52px] w-full items-center gap-3 px-4 text-left hover:bg-accent/60 [&+&]:border-t"
              >
                <Monitor className="size-[18px] text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate text-[14px]">{c.name}</span>
                <span className={cn('text-[12px]', paired ? 'text-muted-foreground' : 'text-primary')}>
                  {paired ? t('Paired') : t('Pair')}
                </span>
              </button>
            )
          })
        )}
      </div>
    </div>
  )
}

/** Another computer: one nearby, or a pairing link, a LAN / Tailscale address or a tunnel URL. */
export function AddHostDialog({
  open,
  onOpenChange,
  initial = 'all',
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** What the pairing is for, to begin with. */
  initial?: PairUse
}) {
  const [use, setUse] = useState<PairUse>(initial)
  const [name, setName] = useState('')
  const [url, setUrl] = useState('')
  const [password, setPassword] = useState('')
  const pairing = useHosts((s) => s.pairing)
  useEffect(() => {
    if (open) {
      setName('')
      setUrl('')
      setPassword('')
      setUse(initial)
    }
  }, [open, initial])

  if (pairing) {
    const close = () => {
      void window.aries.hosts.cancelPairNearby()
      useHosts.setState({ pairing: null })
      if (!pairing.error) onOpenChange(false)
    }
    return (
      <Sheet open={open} onOpenChange={(o) => !o && close()} title={t('Pair with a computer')}>
        {pairing.error ? (
          <p className="text-[14px] text-destructive">{pairing.error}</p>
        ) : pairing.code ? (
          <>
            <p className="text-[14px] leading-5 text-muted-foreground">
              {tf('Allow it on “{}”. The code there must be the same as this one', pairing.name)}
            </p>
            <PairingCode code={pairing.code} />
          </>
        ) : (
          <p className="text-[14px] text-muted-foreground">{tf('Connecting to “{}”…', pairing.name)}</p>
        )}
        <div className="flex justify-end">
          <Button variant="secondary" onClick={close}>
            {pairing.error ? t('Close') : t('Cancel')}
          </Button>
        </div>
      </Sheet>
    )
  }

  const connect = () => {
    if (!url.trim()) return
    // The link says what it opens: one for everything does not do for the agents alone.
    const agents = /[?&]use=agents(?:[&#]|$)/.test(url)
    if (use === 'agents' && !agents) {
      notify(t('This link is not for using the agents only: copy that one on the other computer'), 'error')
      return
    }
    void window.aries.hosts.add(name, url, password, true)
    if (agents) notify(t('Paired'))
    onOpenChange(false)
  }
  const agentsOnly = use === 'agents'
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title={t('Add host')} width={520}>
      <SharedSegmented
        value={use}
        options={[
          { id: 'all', label: t('Remote control') },
          { id: 'agents', label: t('Borrow Claude') },
        ]}
        onChange={setUse}
      />
      <p className="text-[12px] leading-[18px] text-muted-foreground">
        {agentsOnly
          ? t("That computer's Claude works on folders here; what it reads goes there")
          : t('Work on the projects and conversations of that computer')}
      </p>
      {agentsOnly && (
        <p className="text-[12px] leading-[18px] text-warning">
          {t(
            "It is trusted fully: new conversations start in Bypass, where its commands run as you, with all your files and sign-ins, without asking. For someone else's computer, turn that off in Settings → Connections",
          )}
        </p>
      )}
      {open && <NearbyList use={use} onConnected={() => onOpenChange(false)} />}
      <p className="text-[12px] leading-[18px] text-muted-foreground">
        {agentsOnly
          ? t(
              'Or paste a link: on the other computer, Settings → Connections → Pair a device → Only Claude on this Mac',
            )
          : t(
              'Paste a pairing link (Settings → Pair a device on the other machine) to connect from anywhere through the encrypted relay, or a LAN / Tailscale address, or a tunnel URL',
            )}
      </p>
      {!agentsOnly && (
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Name, e.g. Studio Mac')} />
      )}
      <div className="flex items-center gap-2">
        <Input
          className="flex-1 font-mono"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && connect()}
          placeholder={agentsOnly ? t('Pairing link') : t('Address (192.168.1.20:6767) or a pairing link')}
          autoFocus
        />
        <Button
          variant="secondary"
          onClick={() =>
            void navigator.clipboard
              .readText()
              .then((v) => v.trim() && setUrl(v.trim()))
              .catch(() => {})
          }
        >
          <Copy />
          {t('Paste')}
        </Button>
      </div>
      {!agentsOnly && (
        <>
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('Service password')}
          />
          <p className="text-[11px] text-muted-foreground/70">
            {t(
              'On that machine, let the service listen beyond localhost (daemon.listen, e.g. 0.0.0.0:6767) and set a password first',
            )}
          </p>
        </>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => onOpenChange(false)}>
          {t('Cancel')}
        </Button>
        <Button disabled={!url.trim()} onClick={connect}>
          <Server />
          {t('Connect')}
        </Button>
      </div>
    </Sheet>
  )
}
